// Server-side authorisation. Every route calls one of these; the UI is never trusted.
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Db } from "./db";
import type { Deps } from "./app";
import { sha256, safeEqual } from "./crypto";
import { HttpError, forbidden, notFound, isUuid } from "./http";

export const ROLES = ["school_admin", "assessment_lead", "teacher", "guardian", "learner"] as const;
export type Role = (typeof ROLES)[number];
export const STAFF_ROLES: Role[] = ["school_admin", "assessment_lead", "teacher"];

export type Membership = { id: string; school_id: string; role: Role };
export type AuthUser = {
  id: string; email: string; name: string; locale: string; is_platform_operator: boolean; totp_enabled: boolean;
  session_id: string; csrf: string; mfa_verified: boolean; memberships: Membership[];
};
export type Vars = { user: AuthUser | null; deps: Deps };
export type C = Context<{ Variables: Vars }>;

export const cookieName = (env: Deps["env"]) => (env.NODE_ENV === "production" ? "__Host-et_session" : "et_session");

export async function loadUser(c: C): Promise<AuthUser | null> {
  const { db, env } = c.get("deps");
  const raw = getCookie(c, cookieName(env));
  if (!raw) return null;
  const row = await db.one(
    `SELECT s.id AS session_id, s.csrf_token, s.mfa_verified, u.id, u.email, u.name, u.locale, u.is_platform_operator, (u.totp_enabled_at IS NOT NULL) AS totp_enabled
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'`, [sha256(raw)]);
  if (!row) return null;
  const memberships = await db.q<Membership>(
    `SELECT m.id, m.school_id, m.role FROM school_memberships m JOIN schools sc ON sc.id = m.school_id
      WHERE m.user_id = $1 AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > now()) AND sc.status = 'active'`, [row.id]);
  return { id: row.id, email: row.email, name: row.name, locale: row.locale, is_platform_operator: row.is_platform_operator, totp_enabled: row.totp_enabled,
    session_id: row.session_id, csrf: row.csrf_token, mfa_verified: row.mfa_verified, memberships };
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const isStaff = (u: AuthUser) => u.is_platform_operator || u.memberships.some((m) => STAFF_ROLES.includes(m.role));
export const needsMfa = (c: C, u: AuthUser) => c.get("deps").env.REQUIRE_STAFF_MFA === "true" && isStaff(u) && !u.mfa_verified;

/** Sign-in required. Checks the CSRF token on every state-changing request and enforces staff MFA. */
export const requireUser = (opts: { allowWithoutMfa?: boolean } = {}): MiddlewareHandler<{ Variables: Vars }> => async (c, next) => {
  const u = await loadUser(c);
  if (!u) throw new HttpError(401, "Please sign in to continue.", "unauthenticated");
  if (MUTATING.has(c.req.method)) {
    const sent = c.req.header("x-csrf-token") || "";
    if (!sent || !safeEqual(sent, u.csrf)) throw forbidden("Request blocked (security token missing or wrong). Reload the page and try again.", "csrf");
  }
  if (!opts.allowWithoutMfa && needsMfa(c, u)) throw forbidden("Two-step verification is required for staff accounts. Set it up to continue.", "mfa_required");
  c.set("user", u);
  await next();
};

export const rolesIn = (u: AuthUser, schoolId: string): Role[] => u.memberships.filter((m) => m.school_id === schoolId).map((m) => m.role);

/**
 * School-scoped guard. :sid must be a school the user belongs to. A person with no membership gets 404 so the existence
 * of other schools is not revealed; a member with the wrong role gets 403.
 */
export const requireSchool = (...allowed: Role[]): MiddlewareHandler<{ Variables: Vars }> => async (c, next) => {
  const u = c.get("user")!;
  const sid = c.req.param("sid");
  if (!isUuid(sid)) throw notFound();
  const mine = rolesIn(u, sid);
  if (!mine.length) throw notFound();
  if (allowed.length && !mine.some((r) => allowed.includes(r))) throw forbidden();
  await next();
};
export const sid = (c: C) => c.req.param("sid")!.toLowerCase();
export const hasRole = (u: AuthUser, schoolId: string, ...r: Role[]) => rolesIn(u, schoolId).some((x) => r.includes(x));

export const requireOperator = (): MiddlewareHandler<{ Variables: Vars }> => async (c, next) => {
  if (!c.get("user")!.is_platform_operator) throw forbidden();
  await next();
};

/** Streams (and learning areas) a teacher is assigned to this year. Admins and assessment leads see all streams of the school. */
export async function teacherScope(db: Db, u: AuthUser, schoolId: string) {
  if (hasRole(u, schoolId, "school_admin", "assessment_lead")) return { all: true as const, rows: [] as { stream_id: string; learning_area_id: string; can_enrol: boolean }[] };
  if (!hasRole(u, schoolId, "teacher")) return { all: false as const, rows: [] };
  const rows = await db.q(`SELECT stream_id, learning_area_id, can_enrol FROM subject_assignments WHERE school_id=$1 AND teacher_user_id=$2 AND revoked_at IS NULL`, [schoolId, u.id]);
  return { all: false as const, rows };
}
export async function canTeachStream(db: Db, u: AuthUser, schoolId: string, streamId: string, learningAreaId?: string, enrolOnly = false) {
  const s = await teacherScope(db, u, schoolId);
  if (s.all) return true;
  return s.rows.some((r) => r.stream_id === streamId && (!learningAreaId || r.learning_area_id === learningAreaId) && (!enrolOnly || r.can_enrol));
}
/** Learner ids in this school that a staff member may work with: all for admin/lead, otherwise only learners in assigned streams. */
export async function accessibleLearnerIds(db: Db, u: AuthUser, schoolId: string): Promise<string[] | "all"> {
  const s = await teacherScope(db, u, schoolId);
  if (s.all) return "all";
  if (!s.rows.length) return [];
  const streams = [...new Set(s.rows.map((r) => r.stream_id))];
  return (await db.q(`SELECT learner_id FROM enrolments WHERE school_id=$1 AND stream_id = ANY($2) AND status='active'`, [schoolId, streams])).map((r) => r.learner_id);
}
export async function assertLearnerAccess(db: Db, u: AuthUser, schoolId: string, learnerId: string) {
  const ids = await accessibleLearnerIds(db, u, schoolId);
  if (ids !== "all" && !ids.includes(learnerId)) throw notFound();
  const l = await db.one("SELECT id FROM learners WHERE id=$1 AND school_id=$2", [learnerId, schoolId]);
  if (!l) throw notFound();
}

/** Learners a guardian may see: only verified, unexpired, unrevoked links attached to their own account. */
export const guardianLinkWhere = `gl.status = 'verified' AND gl.guardian_user_id = $1 AND (gl.expires_at IS NULL OR gl.expires_at > now())
  AND EXISTS (SELECT 1 FROM school_memberships m WHERE m.user_id = gl.guardian_user_id AND m.school_id = gl.school_id AND m.role = 'guardian' AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at > now()))`;
export async function guardianChild(db: Db, userId: string, learnerId: string) {
  return db.one(`SELECT gl.id AS link_id, gl.school_id, l.id, l.first_name, l.last_name FROM guardian_links gl JOIN learners l ON l.id = gl.learner_id WHERE ${guardianLinkWhere} AND gl.learner_id = $2`, [userId, learnerId]);
}
