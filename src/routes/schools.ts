import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, requireUser, requireSchool, requireOperator, sid, hasRole } from "../authz";
import { body, text, oneOf, dateOnly, uuid, bad, conflict, notFound, forbidden } from "../http";
import { normaliseEmail } from "../config";
import { randomToken, sha256 } from "../crypto";
import { wrapMail } from "../mailer";
import { audit } from "../audit";

export function registerSchools(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db, mailer, env } = d;
  const origin = env.PUBLIC_ORIGIN || "http://localhost:5173";

  async function invite(schoolId: string, email: string, role: string, by: string, extra: { guardian_link_id?: string; learner_id?: string } = {}) {
    const token = randomToken(32);
    const row = await db.one(`INSERT INTO invitations (school_id, email, role, token_hash, invited_by, guardian_link_id, learner_id, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '7 days') RETURNING id`, [schoolId, email, role, sha256(token), by, extra.guardian_link_id ?? null, extra.learner_id ?? null]);
    const school = await db.one("SELECT name FROM schools WHERE id=$1", [schoolId]);
    const m = wrapMail("You have been invited to ElimuTecH", [`${school.name} has invited you to ElimuTecH.`, `Open this link to accept: ${origin}/#/invite?token=${token}`, "The link works once and expires in 7 days."]);
    await mailer.send({ to: email, subject: "Your ElimuTecH invitation", ...m });
    return row.id as string;
  }
  (d as any).invite = invite; // shared with the people routes

  // ---- Platform operator: create schools, never read learner data ----
  app.post("/api/operator/schools", requireUser(), requireOperator(), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const adminEmail = normaliseEmail(b.admin_email);
    if (!adminEmail) throw bad("Enter the school administrator's email address.");
    const school = await db.one("INSERT INTO schools (name, county) VALUES ($1,$2) RETURNING id, name", [text(b.name, "School name", { max: 120 }), text(b.county, "County", { optional: true, max: 60 })]);
    await invite(school.id, adminEmail, "school_admin", u.id);
    await audit(db, { actor: u.id, school: school.id, action: "school.created", type: "school", id: school.id });
    return c.json({ school }, 201);
  });
  app.get("/api/operator/schools", requireUser(), requireOperator(), async (c) =>
    c.json({ schools: await db.q("SELECT id, name, county, status, created_at FROM schools ORDER BY created_at DESC LIMIT 200") }));

  // Exceptional, time-limited support access. Needs a written reason and approval by the school's own administrator.
  app.post("/api/operator/support-access", requireUser(), requireOperator(), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const schoolId = uuid(b.school_id, "school");
    if (!(await db.one("SELECT 1 AS x FROM schools WHERE id=$1", [schoolId]))) throw notFound();
    const g = await db.one("INSERT INTO support_access_grants (school_id, operator_user_id, justification) VALUES ($1,$2,$3) RETURNING id", [schoolId, u.id, text(b.justification, "Justification", { min: 20, max: 1000 })]);
    await audit(db, { actor: u.id, school: schoolId, action: "support_access.requested", type: "grant", id: g.id });
    return c.json({ id: g.id }, 201);
  });
  app.get("/api/operator/schools/:sid/roster", requireUser(), requireOperator(), async (c) => {
    const u = c.get("user")!, schoolId = c.req.param("sid").toLowerCase();
    const grant = await db.one(`SELECT id FROM support_access_grants WHERE school_id=$1 AND operator_user_id=$2 AND status='approved' AND expires_at > now()`, [schoolId, u.id]);
    if (!grant) throw forbidden("No approved, unexpired support access for this school.", "no_support_grant");
    await audit(db, { actor: u.id, school: schoolId, action: "support_access.roster_read", type: "grant", id: grant.id });
    return c.json({ learners: await db.q("SELECT admission_no, first_name, last_name FROM learners WHERE school_id=$1 ORDER BY admission_no LIMIT 500", [schoolId]) }); // names only: no marks, evidence or guardian data
  });

  app.get("/api/schools/:sid/support-access", requireUser(), requireSchool("school_admin"), async (c) =>
    c.json({ grants: await db.q(`SELECT g.id, g.justification, g.status, g.expires_at, g.created_at, u.name AS operator_name FROM support_access_grants g JOIN users u ON u.id=g.operator_user_id WHERE g.school_id=$1 ORDER BY g.created_at DESC LIMIT 50`, [sid(c)]) }));
  app.post("/api/schools/:sid/support-access/:gid/:action", requireUser(), requireSchool("school_admin"), async (c) => {
    const u = c.get("user")!, action = oneOf(c.req.param("action"), ["approve", "deny", "revoke"] as const, "Action");
    const b = await body(c), gid = uuid(c.req.param("gid"));
    const hours = Math.min(Math.max(Number(b.hours) || 4, 1), 24);
    const next = action === "approve" ? "approved" : action === "deny" ? "denied" : "revoked";
    const from = action === "revoke" ? ["approved"] : ["requested"];
    const r = await db.one(`UPDATE support_access_grants SET status=$3, approved_by=$4, approved_at=now(), expires_at = CASE WHEN $3='approved' THEN now() + ($5 || ' hours')::interval ELSE expires_at END
      WHERE id=$1 AND school_id=$2 AND status = ANY($6) RETURNING id`, [gid, sid(c), next, u.id, String(hours), from]);
    if (!r) throw conflict("That request is no longer in a state that allows this action.");
    await audit(db, { actor: u.id, school: sid(c), action: `support_access.${next}`, type: "grant", id: gid });
    return c.json({ ok: true });
  });

  // ---- School structure ----
  app.get("/api/schools/:sid/structure", requireUser(), requireSchool("school_admin", "assessment_lead", "teacher"), async (c) => {
    const s = sid(c);
    const [school, years, terms, grades, streams, areas] = await Promise.all([
      db.one("SELECT id, name, county, settings FROM schools WHERE id=$1", [s]),
      db.q("SELECT id, label, starts_on, ends_on FROM academic_years WHERE school_id=$1 ORDER BY starts_on", [s]),
      db.q("SELECT id, academic_year_id, name, starts_on, ends_on FROM terms WHERE school_id=$1 ORDER BY starts_on", [s]),
      db.q("SELECT id, name, grade_code, stage FROM grades WHERE school_id=$1 ORDER BY grade_code", [s]),
      db.q("SELECT id, grade_id, name, pathway_code FROM streams WHERE school_id=$1 ORDER BY name", [s]),
      db.q(`SELECT la.id, la.code, la.name_en, la.name_sw, la.grade_codes, la.stage FROM cur_learning_areas la JOIN curriculum_versions v ON v.id=la.version_id WHERE v.status <> 'retired' ORDER BY la.name_en`),
    ]);
    return c.json({ school, years, terms, grades, streams, learningAreas: areas });
  });
  app.post("/api/schools/:sid/years", requireUser(), requireSchool("school_admin"), async (c) => {
    const b = await body(c);
    const r = await db.one("INSERT INTO academic_years (school_id, label, starts_on, ends_on) VALUES ($1,$2,$3,$4) RETURNING id", [sid(c), text(b.label, "Label", { max: 40 }), dateOnly(b.starts_on, "Start"), dateOnly(b.ends_on, "End")]);
    return c.json({ id: r.id }, 201);
  });
  app.post("/api/schools/:sid/terms", requireUser(), requireSchool("school_admin"), async (c) => {
    const b = await body(c), year = uuid(b.academic_year_id, "academic year");
    if (!(await db.one("SELECT 1 AS x FROM academic_years WHERE id=$1 AND school_id=$2", [year, sid(c)]))) throw notFound();
    const r = await db.one("INSERT INTO terms (school_id, academic_year_id, name, starts_on, ends_on) VALUES ($1,$2,$3,$4,$5) RETURNING id", [sid(c), year, text(b.name, "Name", { max: 40 }), dateOnly(b.starts_on, "Start"), dateOnly(b.ends_on, "End")]);
    return c.json({ id: r.id }, 201);
  });
  const STAGE: Record<string, string> = { PP1: "pre_primary", PP2: "pre_primary", G1: "lower_primary", G2: "lower_primary", G3: "lower_primary", G4: "upper_primary", G5: "upper_primary", G6: "upper_primary", G7: "junior_school", G8: "junior_school", G9: "junior_school", G10: "senior_school", G11: "senior_school", G12: "senior_school" };
  app.post("/api/schools/:sid/grades", requireUser(), requireSchool("school_admin"), async (c) => {
    const b = await body(c), code = oneOf(b.grade_code, Object.keys(STAGE) as any, "Grade code") as string;
    const r = await db.one("INSERT INTO grades (school_id, name, grade_code, stage) VALUES ($1,$2,$3,$4) RETURNING id", [sid(c), text(b.name ?? code, "Name", { max: 40 }), code, STAGE[code]]);
    return c.json({ id: r.id }, 201);
  });
  const PATHWAYS = ["STEM", "SOCIAL_SCIENCES", "ARTS_SPORTS"] as const;
  app.post("/api/schools/:sid/streams", requireUser(), requireSchool("school_admin"), async (c) => {
    const b = await body(c), grade = uuid(b.grade_id, "grade");
    const g = await db.one("SELECT stage FROM grades WHERE id=$1 AND school_id=$2", [grade, sid(c)]);
    if (!g) throw notFound();
    const pathway = b.pathway_code ? oneOf(b.pathway_code, PATHWAYS, "Pathway") : null;
    if (pathway && g.stage !== "senior_school") throw bad("Pathways apply only to Senior School grades.");
    const r = await db.one("INSERT INTO streams (school_id, grade_id, name, pathway_code) VALUES ($1,$2,$3,$4) RETURNING id", [sid(c), grade, text(b.name, "Name", { max: 40 }), pathway]);
    return c.json({ id: r.id }, 201);
  });
  app.get("/api/schools/:sid/assignments", requireUser(), requireSchool("school_admin", "assessment_lead", "teacher"), async (c) => {
    const u = c.get("user")!, s = sid(c), mine = !hasRole(u, s, "school_admin", "assessment_lead");
    return c.json({ assignments: await db.q(`SELECT a.id, a.stream_id, a.learning_area_id, a.can_enrol, a.academic_year_id, a.teacher_user_id, t.name AS teacher_name, st.name AS stream_name, la.name_en AS learning_area
      FROM subject_assignments a JOIN users t ON t.id=a.teacher_user_id JOIN streams st ON st.id=a.stream_id JOIN cur_learning_areas la ON la.id=a.learning_area_id
      WHERE a.school_id=$1 AND a.revoked_at IS NULL ${mine ? "AND a.teacher_user_id=$2" : ""} ORDER BY st.name`, mine ? [s, u.id] : [s]) });
  });
  app.post("/api/schools/:sid/assignments", requireUser(), requireSchool("school_admin"), async (c) => {
    const u = c.get("user")!, b = await body(c), s = sid(c);
    const teacher = uuid(b.teacher_user_id, "teacher"), stream = uuid(b.stream_id, "stream"), area = uuid(b.learning_area_id, "learning area"), year = uuid(b.academic_year_id, "academic year");
    if (!(await db.one("SELECT 1 AS x FROM school_memberships WHERE school_id=$1 AND user_id=$2 AND role='teacher' AND status='active'", [s, teacher]))) throw bad("That person is not an active teacher at this school.");
    if (!(await db.one("SELECT 1 AS x FROM streams WHERE id=$1 AND school_id=$2", [stream, s])) || !(await db.one("SELECT 1 AS x FROM academic_years WHERE id=$1 AND school_id=$2", [year, s]))) throw notFound();
    const r = await db.one("INSERT INTO subject_assignments (school_id, teacher_user_id, stream_id, learning_area_id, academic_year_id, can_enrol) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, teacher, stream, area, year, !!b.can_enrol]);
    await audit(db, { actor: u.id, school: s, action: "assignment.created", type: "assignment", id: r.id, detail: { teacher, stream, area } });
    return c.json({ id: r.id }, 201);
  });
  app.post("/api/schools/:sid/assignments/:aid/revoke", requireUser(), requireSchool("school_admin"), async (c) => {
    const r = await db.one("UPDATE subject_assignments SET revoked_at=now() WHERE id=$1 AND school_id=$2 AND revoked_at IS NULL RETURNING id", [uuid(c.req.param("aid")), sid(c)]);
    if (!r) throw notFound();
    await audit(db, { actor: c.get("user")!.id, school: sid(c), action: "assignment.revoked", type: "assignment", id: r.id });
    return c.json({ ok: true });
  });

  // ---- Staff invitations and memberships ----
  app.post("/api/schools/:sid/invitations", requireUser(), requireSchool("school_admin"), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const email = normaliseEmail(b.email); if (!email) throw bad("Enter a valid email address.");
    const role = oneOf(b.role, ["school_admin", "assessment_lead", "teacher"] as const, "Role");
    const id = await invite(sid(c), email, role, u.id);
    await audit(db, { actor: u.id, school: sid(c), action: "invitation.sent", type: "invitation", id, detail: { role } });
    return c.json({ id }, 201);
  });
  app.get("/api/schools/:sid/invitations", requireUser(), requireSchool("school_admin"), async (c) =>
    c.json({ invitations: await db.q(`SELECT id, email, role, expires_at, accepted_at, revoked_at, created_at FROM invitations WHERE school_id=$1 ORDER BY created_at DESC LIMIT 100`, [sid(c)]) }));
  app.post("/api/schools/:sid/invitations/:iid/revoke", requireUser(), requireSchool("school_admin"), async (c) => {
    const r = await db.one("UPDATE invitations SET revoked_at=now() WHERE id=$1 AND school_id=$2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id", [uuid(c.req.param("iid")), sid(c)]);
    if (!r) throw notFound();
    await audit(db, { actor: c.get("user")!.id, school: sid(c), action: "invitation.revoked", type: "invitation", id: r.id });
    return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/people", requireUser(), requireSchool("school_admin"), async (c) =>
    c.json({ people: await db.q(`SELECT m.id AS membership_id, m.role, m.status, m.expires_at, u.id AS user_id, u.name, u.email, (u.totp_enabled_at IS NOT NULL) AS mfa_enabled
      FROM school_memberships m JOIN users u ON u.id=m.user_id WHERE m.school_id=$1 AND m.role <> 'guardian' ORDER BY m.role, u.name LIMIT 500`, [sid(c)]) }));
  app.post("/api/schools/:sid/memberships/:mid/revoke", requireUser(), requireSchool("school_admin"), async (c) => {
    const u = c.get("user")!, b = await body(c), mid = uuid(c.req.param("mid"));
    const m = await db.one("SELECT user_id, role FROM school_memberships WHERE id=$1 AND school_id=$2 AND status='active'", [mid, sid(c)]);
    if (!m) throw notFound();
    if (m.user_id === u.id && m.role === "school_admin" && (await db.one("SELECT count(*)::int AS n FROM school_memberships WHERE school_id=$1 AND role='school_admin' AND status='active'", [sid(c)])).n <= 1) throw conflict("A school needs at least one administrator.");
    await db.tx(async (t) => {
      await t.q("UPDATE school_memberships SET status='revoked', revoked_at=now(), revoked_reason=$2 WHERE id=$1", [mid, text(b.reason, "Reason", { max: 300 })]);
      if (m.role === "teacher") await t.q("UPDATE subject_assignments SET revoked_at=now() WHERE school_id=$1 AND teacher_user_id=$2 AND revoked_at IS NULL", [sid(c), m.user_id]);
      await audit(t, { actor: u.id, school: sid(c), action: "membership.revoked", type: "membership", id: mid, detail: { role: m.role } });
    });
    return c.json({ ok: true });
  });

  app.get("/api/schools/:sid/settings", requireUser(), requireSchool("school_admin"), async (c) => c.json({ settings: (await db.one("SELECT settings FROM schools WHERE id=$1", [sid(c)])).settings }));
  app.put("/api/schools/:sid/settings", requireUser(), requireSchool("school_admin"), async (c) => {
    const b = await body(c), cur = (await db.one("SELECT settings FROM schools WHERE id=$1", [sid(c)])).settings;
    const next = { ...cur, ...Object.fromEntries(["digest_enabled", "explain_enabled", "learner_access", "report_rank", "student_login_otp"].filter((k) => typeof b[k] === "boolean").map((k) => [k, b[k]])) };
    await db.q("UPDATE schools SET settings=$2 WHERE id=$1", [sid(c), JSON.stringify(next)]);
    await audit(db, { actor: c.get("user")!.id, school: sid(c), action: "settings.updated", detail: next });
    return c.json({ settings: next });
  });
}
