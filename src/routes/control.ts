// Control centre: parent linking, admin switches, fee pledges, teacher allocation + timetable engine, mark-change review,
// school data connector, letters, report forms. All additive: existing routes are untouched.
import type { Hono } from "hono";
import crypto from "node:crypto";
import type { Deps } from "../app";
import { type Vars, type C, requireUser, requireSchool, sid, hasRole, assertLearnerAccess, canTeachStream } from "../authz";
import { body, text, uuid, dateOnly, oneOf, bad, conflict, notFound, forbidden, memoryLimiter, HttpError } from "../http";
import { sha256 } from "../crypto";
import { audit } from "../audit";
import { solve, type Input } from "../timetable-solver";
import { CsvConnector, RestConnector, SqlConnector, SftpConnector, mapRows, TARGET_FIELDS, type Mapping } from "../connector";
import { buildReportForm } from "../report-form";
import { renderReportPdf } from "../report-pdf";
import { issueOtp, verifyOtp, maskEmail, maskPhone } from "../otp";
import { normalisePhone } from "../sms";
import { normaliseEmail } from "../config";

const STAFF = ["school_admin", "assessment_lead", "teacher"] as const;
const LEADS = ["school_admin", "assessment_lead"] as const;
const ADMINS = ["school_admin"] as const;
export const MODULES = ["progress", "exams", "materials", "timetable", "attendance", "notices", "pathways", "fees", "letters", "assistant", "boarding", "clubs", "community", "portfolio", "clearance", "seating"] as const;
const AUDIENCES = ["parent", "learner", "teacher"] as const;

const mask = (s: string) => (s ? s[0].toUpperCase() + "•".repeat(Math.min(5, Math.max(2, s.length - 1))) : "");
const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z\s'-]/g, " ").split(/\s+/).filter(Boolean);
const cents = (v: unknown, what: string) => { const n = Number(v); if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) throw bad(`${what} must be a positive amount in KES.`); return Math.round(n * 100); };

export function registerControl(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db } = d;
  const linkLimit = memoryLimiter(6, 3600), adminWrite = memoryLimiter(180, 60);

  // Extra throttle on every admin/staff write, per client address.
  app.use("/api/schools/*", async (c, next) => { if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method) && !adminWrite.take(d.ip(c))) throw new HttpError(429, "Too many changes in a short time. Please wait a minute."); await next(); });

  /* ================= family contacts (where one-time codes go) ================= */
  const CONTACT_ROLES = ["school_admin", "assessment_lead", "teacher"] as const;
  app.get("/api/schools/:sid/learners/:lid/contacts", requireUser(), requireSchool(...CONTACT_ROLES), async (c) => {
    const u = c.get("user")!, s = sid(c), lid = uuid(c.req.param("lid"), "learner"); await assertLearnerAccess(db, u, s, lid);
    return c.json({ contacts: (await db.q("SELECT id, kind, value, label FROM learner_contacts WHERE learner_id=$1 AND school_id=$2 ORDER BY created_at", [lid, s])).map((x) => ({ id: x.id, kind: x.kind, label: x.label, shown: x.kind === "email" ? maskEmail(x.value) : maskPhone(x.value) })) });
  });
  app.post("/api/schools/:sid/learners/:lid/contacts", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), lid = uuid(c.req.param("lid"), "learner"), b = await body(c), kind = oneOf(b.kind, ["email", "phone"] as const, "Kind");
    if (!(await db.one("SELECT 1 AS x FROM learners WHERE id=$1 AND school_id=$2", [lid, s]))) throw notFound();
    const value = kind === "email" ? normaliseEmail(b.value) : normalisePhone(String(b.value ?? ""));
    if (!value) throw bad(kind === "email" ? "Enter a valid email address." : "Enter a Kenyan mobile number such as 0712 345 678.");
    if ((await db.one("SELECT count(*)::int AS n FROM learner_contacts WHERE learner_id=$1", [lid])).n >= 5) throw bad("At most 5 contacts per learner.");
    try { const r = await db.one("INSERT INTO learner_contacts (school_id, learner_id, kind, value, label, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, lid, kind, value, text(b.label, "Label", { optional: true, max: 40 }), u.id]); await audit(db, { actor: u.id, school: s, action: "contact.added", type: "learner", id: lid, detail: { kind } }); return c.json({ id: r.id }, 201); }
    catch (e: any) { if (e?.code === "23505") throw conflict("That contact is already on file."); throw e; }
  });
  app.delete("/api/schools/:sid/learners/:lid/contacts/:cid", requireUser(), requireSchool(...ADMINS), async (c) => {
    const r = await db.one("DELETE FROM learner_contacts WHERE id=$1 AND learner_id=$2 AND school_id=$3 RETURNING id", [uuid(c.req.param("cid")), uuid(c.req.param("lid")), sid(c)]);
    if (!r) throw notFound(); await audit(db, { actor: c.get("user")!.id, school: sid(c), action: "contact.removed", type: "learner", id: c.req.param("lid") }); return c.json({ ok: true });
  });
  /** School-issued reset for a student who already has an account: a one-time code to hand over in person. */
  app.post("/api/schools/:sid/learners/:lid/reset-student-password", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), l = await db.one("SELECT id, user_id FROM learners WHERE id=$1 AND school_id=$2 AND status='active'", [uuid(c.req.param("lid")), s]);
    if (!l) throw notFound(); if (!l.user_id) throw bad("This learner has no account yet. Issue an activation code instead.");
    const code = Array.from(crypto.randomBytes(8), (x) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[x % 31]).join("");
    await db.q("UPDATE learner_activation_codes SET used_at=now() WHERE learner_id=$1 AND used_at IS NULL", [l.id]);
    await db.q("INSERT INTO learner_activation_codes (school_id, learner_id, code_hash, kind, expires_at, created_by) VALUES ($1,$2,$3,'reset', now() + interval '2 days', $4)", [s, l.id, sha256(`${l.id}:${code}`), u.id]);
    await audit(db, { actor: u.id, school: s, action: "learner.reset_code_issued", type: "learner", id: l.id });
    return c.json({ code, expires_in_days: 2, note: "Shown once. Give it to the learner in person; they use the Activate page to choose a new password." }, 201);
  });
  // Development only: read what the in-memory mailer and SMS sender "sent". Never registered in production.
  if (d.env.NODE_ENV === "development" && d.env.MAIL_DRIVER === "memory") app.get("/api/dev/outbox", async (c) => c.json({ mail: ((d.mailer as any).outbox ?? []).slice(-20), sms: ((d.sms as any).outbox ?? []).slice(-20) }));

  /* ================= school login code + student activation ================= */
  app.put("/api/schools/:sid/login-code", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), code = String((await body(c)).login_code ?? "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(code)) throw bad("Use 2-31 lowercase letters, digits or dashes.");
    try { await db.q("UPDATE schools SET login_code=$2 WHERE id=$1", [s, code]); } catch (e: any) { if (e?.code === "23505") throw conflict("Another school already uses that code."); throw e; }
    await audit(db, { actor: c.get("user")!.id, school: s, action: "school.login_code_set", detail: { code } });
    return c.json({ ok: true, login_code: code });
  });
  app.get("/api/schools/:sid/login-code", requireUser(), requireSchool(...ADMINS), async (c) => c.json({ login_code: (await db.one("SELECT login_code FROM schools WHERE id=$1", [sid(c)])).login_code }));
  app.post("/api/schools/:sid/learners/:lid/activation-code", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), l = await db.one("SELECT id, user_id FROM learners WHERE id=$1 AND school_id=$2 AND status='active'", [uuid(c.req.param("lid")), s]);
    if (!l) throw notFound();
    if (l.user_id) throw conflict("This learner already has an account.");
    if (!(await db.one("SELECT 1 AS x FROM schools WHERE id=$1 AND login_code IS NOT NULL", [s]))) throw bad("Set the school's student login code first.", "login_code_required");
    const code = Array.from(crypto.randomBytes(8), (b) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[b % 31]).join("");
    await db.q("UPDATE learner_activation_codes SET used_at=now() WHERE learner_id=$1 AND used_at IS NULL", [l.id]);
    await db.q("INSERT INTO learner_activation_codes (school_id, learner_id, code_hash, expires_at, created_by) VALUES ($1,$2,$3, now() + interval '7 days', $4)", [s, l.id, sha256(`${l.id}:${code}`), u.id]);
    await audit(db, { actor: u.id, school: s, action: "learner.activation_code_issued", type: "learner", id: l.id });
    return c.json({ code, expires_in_days: 7, note: "Shown once. Give it to the learner in person." }, 201);
  });

  /* ================= parent: masked lookup, request, admin approval ================= */
  async function match(schoolCode: unknown, admission: unknown, name: unknown) {
    const l = await db.one(`SELECT l.id, l.school_id, l.first_name, l.last_name, s.name AS school_name FROM learners l JOIN schools s ON s.id=l.school_id
      WHERE s.login_code = lower($1) AND lower(l.admission_no) = lower($2) AND l.status='active' AND s.status='active'`, [String(schoolCode ?? "").trim(), String(admission ?? "").trim()]);
    if (!l) return null;
    const given = norm(String(name ?? "")), first = norm(l.first_name), last = norm(l.last_name);
    const ok = given.length >= 2 && given.every((t) => first.includes(t) || last.includes(t)) && given.some((t) => first.includes(t)) && given.some((t) => last.includes(t));
    return ok ? l : null;
  }
  const lookupFail = () => notFound("We could not match those details. Check the school code, admission number and the child's full name as the school has it.");
  app.post("/api/parent/link-lookup", requireUser(), async (c) => {
    const u = c.get("user")!, b = await body(c);
    if (!linkLimit.take(`u:${u.id}`) || !linkLimit.take(`ip:${d.ip(c)}`)) throw new HttpError(429, "Too many lookups. Please wait an hour or ask the school office to link you.");
    const l = await match(b.school_code, b.admission_no, b.student_name);
    await audit(db, { actor: u.id, school: l?.school_id ?? null, action: "parent.link_lookup", detail: { found: !!l } });
    if (!l) throw lookupFail();
    const e = await db.one("SELECT g.name AS grade, st.name AS stream FROM enrolments e JOIN grades g ON g.id=e.grade_id JOIN streams st ON st.id=e.stream_id JOIN academic_years ay ON ay.id=e.academic_year_id WHERE e.learner_id=$1 ORDER BY ay.starts_on DESC LIMIT 1", [l.id]);
    const contacts = await db.q("SELECT kind, value FROM learner_contacts WHERE learner_id=$1", [l.id]);
    return c.json({ school: l.school_name, otp_available: contacts.length > 0, otp_to: contacts.map((x) => (x.kind === "email" ? maskEmail(x.value) : maskPhone(x.value))), masked: { name: `${mask(l.first_name)} ${mask(l.last_name)}`, grade: e?.grade ?? null, stream: e?.stream ?? null }, next: contacts.length ? "We can send a one-time code to the contact the school holds for this child." : "The school has no family contact on file for this child, so the school office must approve your request." });
  });
  app.post("/api/parent/link-requests", requireUser(), async (c) => {
    const u = c.get("user")!, b = await body(c);
    if (!linkLimit.take(`u:${u.id}`) || !linkLimit.take(`ip:${d.ip(c)}`)) throw new HttpError(429, "Too many attempts. Please wait an hour or ask the school office to link you.");
    const relationship = text(b.relationship, "Relationship", { min: 2, max: 40 })!, l = await match(b.school_code, b.admission_no, b.student_name);
    if (!l) { await audit(db, { actor: u.id, action: "parent.link_request_nomatch" }); throw lookupFail(); }
    if (await db.one("SELECT 1 AS x FROM guardian_links WHERE learner_id=$1 AND guardian_user_id=$2 AND status='verified'", [l.id, u.id])) throw conflict("You are already linked to this child.");
    try {
      const r = await db.one("INSERT INTO link_requests (school_id, learner_id, guardian_user_id, relationship) VALUES ($1,$2,$3,$4) RETURNING id", [l.school_id, l.id, u.id, relationship]);
      await audit(db, { actor: u.id, school: l.school_id, action: "parent.link_requested", type: "link_request", id: r.id });
      return c.json({ id: r.id, status: "pending", message: "Sent to the school office. You will see your child here after they approve." }, 201);
    } catch (e: any) { if (e?.code === "23505") throw conflict("You already have a request waiting for this child."); throw e; }
  });
  async function makeVerifiedLink(t: any, s: string, learnerId: string, guardianId: string, relationship: string, via: "admin" | "otp", verifier: string) {
    const gu = await t.one("SELECT id, email FROM users WHERE id=$1", [guardianId]);
    if (!(await t.one("SELECT 1 AS x FROM school_memberships WHERE school_id=$1 AND user_id=$2 AND role='guardian' AND status='active'", [s, gu.id]))) await t.q("INSERT INTO school_memberships (school_id, user_id, role, granted_by) VALUES ($1,$2,'guardian',$3)", [s, gu.id, verifier]);
    const open = await t.one("SELECT id FROM guardian_links WHERE learner_id=$1 AND lower(guardian_email)=lower($2) AND status IN ('pending_verification','verified')", [learnerId, gu.email]);
    if (open) await t.q("UPDATE guardian_links SET status='verified', guardian_user_id=$2, verified_by=$3, verified_at=now(), accepted_at=now(), verified_via=$4 WHERE id=$1", [open.id, gu.id, verifier, via]);
    else await t.q("INSERT INTO guardian_links (school_id, learner_id, guardian_email, guardian_user_id, relationship, status, proposed_by, verified_by, verified_at, accepted_at, verified_via) VALUES ($1,$2,$3,$4,$5,'verified',$4,$6, now(), now(), $7)", [s, learnerId, gu.email, gu.id, relationship, verifier, via]);
  }
  // One-time code to the contact the SCHOOL holds. Matching a child by admission number and name is not enough on its own.
  app.post("/api/parent/link-otp/send", requireUser(), async (c) => {
    const u = c.get("user")!, b = await body(c);
    if (!linkLimit.take(`u:${u.id}`) || !linkLimit.take(`ip:${d.ip(c)}`)) throw new HttpError(429, "Too many attempts. Please wait an hour or ask the school office to link you.");
    const l = await match(b.school_code, b.admission_no, b.student_name);
    if (!l) { await audit(db, { actor: u.id, action: "parent.link_otp_nomatch" }); throw lookupFail(); }
    if (await db.one("SELECT 1 AS x FROM guardian_links WHERE learner_id=$1 AND guardian_user_id=$2 AND status='verified'", [l.id, u.id])) throw conflict("You are already linked to this child.");
    const o = await issueOtp(d, { purpose: "parent_link", schoolId: l.school_id, learnerId: l.id, userId: u.id });
    if (!o) throw new HttpError(409, "The school has no family contact on file for this child. Send a request to the school office instead.", "no_contact");
    await audit(db, { actor: u.id, school: l.school_id, action: "parent.link_otp_sent", type: "learner", id: l.id });
    return c.json(o);
  });
  app.post("/api/parent/link-otp/verify", requireUser(), async (c) => {
    const u = c.get("user")!, b = await body(c), relationship = text(b.relationship, "Relationship", { min: 2, max: 40 })!;
    const ch = await verifyOtp(d, "parent_link", b.challenge_id, b.code, u.id);
    await db.tx(async (t) => {
      await makeVerifiedLink(t, ch.school_id, ch.learner_id, u.id, relationship, "otp", u.id);
      await t.q("UPDATE link_requests SET status='withdrawn', decision_note='Linked by one-time code' WHERE learner_id=$1 AND guardian_user_id=$2 AND status='pending'", [ch.learner_id, u.id]);
      await audit(t, { actor: u.id, school: ch.school_id, action: "parent.linked_by_otp", type: "learner", id: ch.learner_id });
    });
    return c.json({ ok: true, linked: true });
  });
  app.get("/api/parent/link-requests", requireUser(), async (c) => c.json({ requests: await db.q(
    `SELECT r.id, r.status, r.relationship, r.created_at, r.decided_at, s.name AS school_name FROM link_requests r JOIN schools s ON s.id=r.school_id WHERE r.guardian_user_id=$1 ORDER BY r.created_at DESC LIMIT 20`, [c.get("user")!.id]) }));
  app.get("/api/schools/:sid/link-requests", requireUser(), requireSchool(...ADMINS), async (c) => c.json({ requests: await db.q(
    `SELECT r.id, r.status, r.relationship, r.created_at, l.admission_no, l.first_name, l.last_name, u.name AS parent_name, u.email AS parent_email, r.decision_note
       FROM link_requests r JOIN learners l ON l.id=r.learner_id JOIN users u ON u.id=r.guardian_user_id WHERE r.school_id=$1 AND ($2::text IS NULL OR r.status=$2) ORDER BY r.created_at DESC LIMIT 200`, [sid(c), c.req.query("status") || null]) }));
  app.post("/api/schools/:sid/link-requests/:id/decision", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), decision = oneOf(b.decision, ["approve", "reject"] as const, "Decision");
    if (decision === "approve" && b.identity_checked !== true) throw bad("Confirm that the school has checked the parent's identity and relationship.", "identity_check_required");
    const note = text(b.note, "Note", { optional: true, max: 300 });
    await db.tx(async (t) => {
      const r = await t.one("SELECT * FROM link_requests WHERE id=$1 AND school_id=$2 FOR UPDATE", [uuid(c.req.param("id")), s]);
      if (!r) throw notFound();
      if (r.status !== "pending") throw conflict("This request was already decided.");
      if (decision === "approve") await makeVerifiedLink(t, s, r.learner_id, r.guardian_user_id, r.relationship, "admin", u.id);
      await t.q("UPDATE link_requests SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1", [r.id, decision === "approve" ? "approved" : "rejected", u.id, note]);
      await audit(t, { actor: u.id, school: s, action: `link_request.${decision}d`, type: "link_request", id: r.id, detail: { learner: r.learner_id } });
    });
    return c.json({ ok: true });
  });

  /* ================= dashboard modules ================= */
  const featureMap = async (s: string) => {
    const m: Record<string, Record<string, boolean>> = Object.fromEntries(AUDIENCES.map((a) => [a, Object.fromEntries(MODULES.map((x) => [x, true]))]));
    for (const r of await db.q("SELECT audience, module, enabled FROM school_features WHERE school_id=$1", [s])) m[r.audience][r.module] = r.enabled;
    return m;
  };
  app.get("/api/schools/:sid/features", requireUser(), requireSchool(), async (c) => c.json({ features: await featureMap(sid(c)), modules: MODULES, audiences: AUDIENCES }));
  app.put("/api/schools/:sid/features", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    if (!Array.isArray(b.changes) || !b.changes.length || b.changes.length > 60) throw bad("Send between 1 and 60 changes.");
    await db.tx(async (t) => {
      for (const ch of b.changes) {
        if (typeof ch.enabled !== "boolean") throw bad("enabled must be true or false.");
        await t.q(`INSERT INTO school_features (school_id, audience, module, enabled, updated_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (school_id, audience, module) DO UPDATE SET enabled=$4, updated_by=$5, updated_at=now()`,
          [s, oneOf(ch.audience, AUDIENCES, "Audience"), oneOf(ch.module, MODULES, "Module"), ch.enabled, u.id]);
      }
      await audit(t, { actor: u.id, school: s, action: "features.updated", detail: { changes: b.changes } });
    });
    return c.json({ features: await featureMap(s) });
  });

  /* ================= fee pledges ================= */
  app.post("/api/schools/:sid/fees/pledges", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), lid = uuid(b.learner_id, "learner");
    if (!(await db.one("SELECT 1 AS x FROM learners WHERE id=$1 AND school_id=$2", [lid, s]))) throw notFound();
    const r = await db.one("INSERT INTO fee_pledges (school_id, learner_id, amount_cents, promised_on, note, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, lid, cents(b.amount, "Amount"), dateOnly(b.promised_on, "Promise date"), text(b.note, "Note", { optional: true, max: 300 }), u.id]);
    await audit(db, { actor: u.id, school: s, action: "fees.pledge_recorded", type: "fee_pledge", id: r.id });
    return c.json({ id: r.id }, 201);
  });
  app.get("/api/schools/:sid/fees/pledges", requireUser(), requireSchool(...ADMINS), async (c) => c.json({ pledges: await db.q(
    `SELECT p.id, p.learner_id, l.first_name, l.last_name, l.admission_no, (p.amount_cents/100.0)::float AS amount, p.promised_on, p.note, p.status FROM fee_pledges p JOIN learners l ON l.id=p.learner_id WHERE p.school_id=$1 ORDER BY p.promised_on DESC LIMIT 300`, [sid(c)]) }));
  app.post("/api/schools/:sid/fees/pledges/:id/status", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), st = oneOf((await body(c)).status, ["open", "kept", "missed", "cancelled"] as const, "Status");
    const r = await db.one("UPDATE fee_pledges SET status=$3 WHERE id=$1 AND school_id=$2 RETURNING id", [uuid(c.req.param("id")), s, st]);
    if (!r) throw notFound();
    await audit(db, { actor: u.id, school: s, action: "fees.pledge_status", type: "fee_pledge", id: r.id, detail: { status: st } });
    return c.json({ ok: true });
  });

  /* ================= teachers, qualifications, rooms, timetable engine ================= */
  app.get("/api/schools/:sid/teachers/profiles", requireUser(), requireSchool(...LEADS), async (c) => {
    const s = sid(c);
    const teachers = await db.q(`SELECT DISTINCT u.id, u.name, u.email, COALESCE(tp.max_lessons_per_week, 30) AS max_lessons_per_week FROM school_memberships m JOIN users u ON u.id=m.user_id
      LEFT JOIN teacher_profiles tp ON tp.school_id=m.school_id AND tp.user_id=u.id WHERE m.school_id=$1 AND m.role='teacher' AND m.status='active' ORDER BY u.name`, [s]);
    const q = await db.q("SELECT teacher_user_id, learning_area_id FROM teacher_qualifications WHERE school_id=$1", [s]);
    const un = await db.q("SELECT teacher_user_id, day, period_id FROM teacher_unavailable WHERE school_id=$1", [s]);
    return c.json({ teachers: teachers.map((t) => ({ ...t, areas: q.filter((x) => x.teacher_user_id === t.id).map((x) => x.learning_area_id), unavailable: un.filter((x) => x.teacher_user_id === t.id).map((x) => ({ day: x.day, period_id: x.period_id })) })) });
  });
  app.put("/api/schools/:sid/teachers/:tid/profile", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), tid = uuid(c.req.param("tid"), "teacher"), b = await body(c);
    if (!(await db.one("SELECT 1 AS x FROM school_memberships WHERE school_id=$1 AND user_id=$2 AND role='teacher' AND status='active'", [s, tid]))) throw notFound();
    const max = Number(b.max_lessons_per_week ?? 30); if (!Number.isInteger(max) || max < 1 || max > 60) throw bad("Weekly lesson limit must be 1 to 60.");
    const areas: string[] = Array.isArray(b.areas) ? b.areas.map((a: unknown) => uuid(a, "learning area")) : [], un = Array.isArray(b.unavailable) ? b.unavailable : [];
    if (areas.length > 60 || un.length > 100) throw bad("Too many entries.");
    await db.tx(async (t) => {
      await t.q("INSERT INTO teacher_profiles (school_id, user_id, max_lessons_per_week) VALUES ($1,$2,$3) ON CONFLICT (school_id, user_id) DO UPDATE SET max_lessons_per_week=$3", [s, tid, max]);
      await t.q("DELETE FROM teacher_qualifications WHERE school_id=$1 AND teacher_user_id=$2", [s, tid]);
      for (const a of areas) await t.q("INSERT INTO teacher_qualifications (school_id, teacher_user_id, learning_area_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [s, tid, a]);
      await t.q("DELETE FROM teacher_unavailable WHERE school_id=$1 AND teacher_user_id=$2", [s, tid]);
      for (const x of un) { const day = Number(x.day); if (!Number.isInteger(day) || day < 1 || day > 5) throw bad("Day must be 1 (Mon) to 5 (Fri)."); await t.q("INSERT INTO teacher_unavailable (school_id, teacher_user_id, day, period_id) SELECT $1,$2,$3,id FROM timetable_periods WHERE id=$4 AND school_id=$1 ON CONFLICT DO NOTHING", [s, tid, day, uuid(x.period_id, "period")]); }
      await audit(t, { actor: u.id, school: s, action: "teacher.profile_updated", type: "user", id: tid, detail: { max, areas: areas.length, unavailable: un.length } });
    });
    return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/rooms", requireUser(), requireSchool(...LEADS), async (c) => c.json({ rooms: await db.q("SELECT id, name, capacity FROM rooms WHERE school_id=$1 ORDER BY name", [sid(c)]) }));
  app.put("/api/schools/:sid/rooms", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), b = await body(c);
    if (!Array.isArray(b.rooms) || b.rooms.length > 60) throw bad("Send up to 60 rooms.");
    const names = b.rooms.map((r: any) => text(r.name, "Room name", { max: 30 })!);
    if (new Set(names.map((n: string) => n.toLowerCase())).size !== names.length) throw bad("Room names must be different.");
    await db.tx(async (t) => {
      await t.q("DELETE FROM rooms WHERE school_id=$1", [s]);
      for (const [i, r] of b.rooms.entries()) await t.q("INSERT INTO rooms (school_id, name, capacity) VALUES ($1,$2,$3)", [s, names[i], r.capacity ? Number(r.capacity) : null]);
    });
    return c.json({ ok: true });
  });
  app.post("/api/schools/:sid/timetable/slots/:id/pin", requireUser(), requireSchool(...ADMINS), async (c) => {
    const r = await db.one("UPDATE timetable_slots SET pinned=$3 WHERE id=$1 AND school_id=$2 RETURNING id", [uuid(c.req.param("id")), sid(c), (await body(c)).pinned === true]);
    if (!r) throw notFound(); return c.json({ ok: true });
  });

  async function engineInput(s: string, year: string, restarts?: number): Promise<{ input: Input; names: Map<string, string> }> {
    const periods = await db.q("SELECT id, idx FROM timetable_periods WHERE school_id=$1 AND NOT is_break ORDER BY idx", [s]);
    if (!periods.length) throw bad("Set up the school's lesson periods first.");
    const reqs = await db.q(`SELECT r.stream_id AS stream, st.name AS "streamName", r.learning_area_id AS area, la.name_en AS "areaName", r.lessons_per_week AS lessons,
        (SELECT a.teacher_user_id FROM subject_assignments a WHERE a.stream_id=r.stream_id AND a.learning_area_id=r.learning_area_id AND a.academic_year_id=r.academic_year_id AND a.revoked_at IS NULL LIMIT 1) AS teacher
      FROM timetable_requirements r JOIN streams st ON st.id=r.stream_id JOIN cur_learning_areas la ON la.id=r.learning_area_id WHERE r.school_id=$1 AND r.academic_year_id=$2`, [s, year]);
    if (!reqs.length) throw bad("Add the lessons-per-week requirements first.");
    const qualified = new Map<string, Set<string>>();
    for (const q of await db.q("SELECT teacher_user_id, learning_area_id FROM teacher_qualifications WHERE school_id=$1", [s])) { if (!qualified.has(q.teacher_user_id)) qualified.set(q.teacher_user_id, new Set()); qualified.get(q.teacher_user_id)!.add(q.learning_area_id); }
    // A teacher the school already assigned to a subject counts as qualified for it.
    for (const r of reqs) if (r.teacher) { if (!qualified.has(r.teacher)) qualified.set(r.teacher, new Set()); qualified.get(r.teacher)!.add(r.area); }
    const maxLoad = new Map((await db.q("SELECT user_id, max_lessons_per_week FROM teacher_profiles WHERE school_id=$1", [s])).map((r) => [r.user_id, r.max_lessons_per_week]));
    const unavailable = new Set((await db.q("SELECT teacher_user_id, day, period_id FROM teacher_unavailable WHERE school_id=$1", [s])).map((r) => `${r.teacher_user_id}|${r.day}|${r.period_id}`));
    const pins = (await db.q("SELECT stream_id AS stream, learning_area_id AS area, teacher_user_id AS teacher, day, period_id AS period, room FROM timetable_slots WHERE school_id=$1 AND academic_year_id=$2 AND pinned", [s, year]));
    const rooms = (await db.q("SELECT name FROM rooms WHERE school_id=$1 ORDER BY name", [s])).map((r) => r.name);
    const names = new Map((await db.q("SELECT id, name FROM users WHERE id IN (SELECT user_id FROM school_memberships WHERE school_id=$1)", [s])).map((u) => [u.id, u.name]));
    return { input: { days: [1, 2, 3, 4, 5], periods, reqs, pins, qualified, maxLoad, unavailable, rooms, restarts }, names };
  }
  /** Allocate teachers and build a clash-free timetable. dry_run returns the proposal without saving anything. */
  app.post("/api/schools/:sid/timetable/auto", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), year = uuid(b.academic_year_id, "year"), dry = b.dry_run === true, autoAssign = b.auto_assign !== false;
    const { input, names } = await engineInput(s, year, Math.min(Number(b.restarts) || 40, 200));
    if (!autoAssign) for (const r of input.reqs) if (!r.teacher) { /* unassigned subjects stay unplaced and are reported */ r.teacher = null; }
    const out = solve(autoAssign ? input : { ...input, qualified: new Map([...input.qualified].map(([t, a]) => [t, a])) , reqs: input.reqs });
    const result = { placed: out.placed.filter((p) => !p.pinned).length, pinned_kept: out.placed.filter((p) => p.pinned).length, conflicts: out.conflicts, assignments: out.assignments.map((a) => ({ ...a, teacher_name: names.get(a.teacher) })), load: Object.entries(out.load).map(([t, n]) => ({ teacher_id: t, name: names.get(t), lessons: n })), restarts: out.restartsTried, saved: false };
    if (dry) return c.json(result);
    await db.tx(async (t) => {
      await t.q("DELETE FROM timetable_slots WHERE school_id=$1 AND academic_year_id=$2 AND NOT pinned", [s, year]);
      await t.q("DELETE FROM timetable_status WHERE school_id=$1 AND academic_year_id=$2", [s, year]);
      for (const a of out.assignments) await t.q("INSERT INTO subject_assignments (school_id, teacher_user_id, stream_id, learning_area_id, academic_year_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [s, a.teacher, a.stream, a.area, year]);
      for (const p of out.placed) if (!p.pinned) await t.q("INSERT INTO timetable_slots (school_id, academic_year_id, stream_id, learning_area_id, teacher_user_id, day, period_id, room) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [s, year, p.stream, p.area, p.teacher, p.day, p.period, p.room]);
      await audit(t, { actor: u.id, school: s, action: "timetable.auto_generated", detail: { placed: result.placed, conflicts: out.conflicts.length, assigned: out.assignments.length } });
    });
    return c.json({ ...result, saved: true });
  });
  /** Re-checks the saved timetable against every hard rule and the lesson requirements. */
  app.get("/api/schools/:sid/timetable/conflicts", requireUser(), requireSchool(...LEADS), async (c) => {
    const s = sid(c), year = uuid(c.req.query("year"), "year"), issues: { kind: string; detail: string }[] = [];
    for (const r of await db.q(`SELECT st.name AS stream, la.name_en AS area, r.lessons_per_week AS want, (SELECT count(*)::int FROM timetable_slots sl WHERE sl.stream_id=r.stream_id AND sl.learning_area_id=r.learning_area_id AND sl.academic_year_id=r.academic_year_id) AS have
        FROM timetable_requirements r JOIN streams st ON st.id=r.stream_id JOIN cur_learning_areas la ON la.id=r.learning_area_id WHERE r.school_id=$1 AND r.academic_year_id=$2`, [s, year])) if (r.have < r.want) issues.push({ kind: "short", detail: `${r.stream} ${r.area}: ${r.have} of ${r.want} lessons placed.` });
    for (const r of await db.q(`SELECT u.name, st.name AS stream, sl.day, p.label FROM timetable_slots sl JOIN teacher_unavailable tu ON tu.teacher_user_id=sl.teacher_user_id AND tu.day=sl.day AND tu.period_id=sl.period_id
        JOIN users u ON u.id=sl.teacher_user_id JOIN streams st ON st.id=sl.stream_id JOIN timetable_periods p ON p.id=sl.period_id WHERE sl.school_id=$1 AND sl.academic_year_id=$2`, [s, year])) issues.push({ kind: "unavailable", detail: `${r.name} is marked unavailable on day ${r.day} (${r.label}) but teaches ${r.stream}.` });
    for (const r of await db.q(`SELECT u.name, la.name_en AS area, st.name AS stream FROM timetable_slots sl JOIN users u ON u.id=sl.teacher_user_id JOIN cur_learning_areas la ON la.id=sl.learning_area_id JOIN streams st ON st.id=sl.stream_id
        WHERE sl.school_id=$1 AND sl.academic_year_id=$2 AND EXISTS (SELECT 1 FROM teacher_qualifications q WHERE q.teacher_user_id=sl.teacher_user_id AND q.school_id=sl.school_id)
          AND NOT EXISTS (SELECT 1 FROM teacher_qualifications q WHERE q.teacher_user_id=sl.teacher_user_id AND q.learning_area_id=sl.learning_area_id) GROUP BY 1,2,3`, [s, year])) issues.push({ kind: "unqualified", detail: `${r.name} teaches ${r.area} to ${r.stream} but is not marked qualified.` });
    for (const r of await db.q(`SELECT u.name, count(*)::int AS n, COALESCE(tp.max_lessons_per_week,30) AS max FROM timetable_slots sl JOIN users u ON u.id=sl.teacher_user_id LEFT JOIN teacher_profiles tp ON tp.user_id=sl.teacher_user_id AND tp.school_id=sl.school_id
        WHERE sl.school_id=$1 AND sl.academic_year_id=$2 GROUP BY u.name, tp.max_lessons_per_week HAVING count(*) > COALESCE(tp.max_lessons_per_week,30)`, [s, year])) issues.push({ kind: "overload", detail: `${r.name} has ${r.n} lessons; the limit is ${r.max}.` });
    return c.json({ ok: issues.length === 0, issues });
  });

  /* ================= review of corrections after publication ================= */
  app.get("/api/schools/:sid/mark-changes", requireUser(), requireSchool(...LEADS), async (c) => c.json({ changes: await db.q(
    `SELECT ch.id, ch.review_status, ch.old_state, ch.old_score::float AS old_score, ch.new_state, ch.new_score::float AS new_score, ch.reason, ch.at, ch.review_note, e.title AS exam, e.out_of::float AS out_of,
        l.first_name, l.last_name, l.admission_no, u.name AS changed_by_name, la.name_en AS subject
       FROM exam_mark_changes ch JOIN exams e ON e.id=ch.exam_id AND e.school_id=$1 AND e.status='published' AND ch.at > e.published_at
       JOIN learners l ON l.id=ch.learner_id JOIN cur_learning_areas la ON la.id=e.learning_area_id LEFT JOIN users u ON u.id=ch.changed_by
      WHERE ($2::text IS NULL OR ch.review_status=$2) ORDER BY ch.at DESC LIMIT 200`, [sid(c), c.req.query("status") || null]) }));
  app.post("/api/schools/:sid/mark-changes/:id/review", requireUser(), requireSchool(...LEADS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), decision = oneOf(b.decision, ["approve", "revert"] as const, "Decision"), note = text(b.note, "Note", { min: 5, max: 300 })!;
    await db.tx(async (t) => {
      const ch = await t.one(`SELECT ch.*, e.out_of::float AS out_of, e.scheme_id, e.school_id FROM exam_mark_changes ch JOIN exams e ON e.id=ch.exam_id WHERE ch.id=$1 AND e.school_id=$2 AND e.status='published' FOR UPDATE OF ch`, [Number(c.req.param("id")), s]);
      if (!ch) throw notFound();
      if (ch.review_status !== "pending") throw conflict("This change was already reviewed.");
      if (decision === "revert") {
        let g: any = [null, null, null, null];
        if (ch.old_state === "scored") {
          const bands = await t.q("SELECT level_code, category, min_pct::float AS min_pct, points FROM grading_bands WHERE scheme_id=$1 ORDER BY min_pct DESC", [ch.scheme_id]);
          const pct = (Number(ch.old_score) / ch.out_of) * 100, band = bands.find((x) => pct + 1e-9 >= x.min_pct) ?? bands[bands.length - 1];
          g = [band.level_code, band.category, band.points, Math.round(pct * 100) / 100];
        }
        await t.q("UPDATE exam_marks SET state=$3, score=$4, graded_level=$5, graded_category=$6, graded_points=$7, graded_pct=$8, updated_by=$9, updated_at=now() WHERE exam_id=$1 AND learner_id=$2", [ch.exam_id, ch.learner_id, ch.old_state, ch.old_score, ...g, u.id]);
        await t.q("INSERT INTO exam_mark_changes (exam_id, learner_id, old_state, old_score, new_state, new_score, reason, changed_by, review_status, reviewed_by, reviewed_at, review_note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'approved',$8, now(), 'Restore entry')",
          [ch.exam_id, ch.learner_id, ch.new_state, ch.new_score, ch.old_state, ch.old_score, `Reverted by administrator: ${note}`, u.id]);
      }
      await t.q("UPDATE exam_mark_changes SET review_status=$2, reviewed_by=$3, reviewed_at=now(), review_note=$4 WHERE id=$1", [ch.id, decision === "approve" ? "approved" : "reverted", u.id, note]);
      await audit(t, { actor: u.id, school: s, action: `mark_change.${decision}`, type: "exam", id: ch.exam_id, detail: { change: ch.id } });
    });
    return c.json({ ok: true });
  });

  /* ================= school data connector ================= */
  app.get("/api/schools/:sid/data-sources", requireUser(), requireSchool(...ADMINS), async (c) => c.json({
    sources: await db.q("SELECT id, name, kind, mapping, config->>'url' AS url FROM data_sources WHERE school_id=$1 ORDER BY name", [sid(c)]),
    runs: await db.q("SELECT r.id, r.mode, r.status, r.stats, r.error, r.started_at, ds.name AS source FROM sync_runs r LEFT JOIN data_sources ds ON ds.id=r.source_id WHERE r.school_id=$1 ORDER BY r.started_at DESC LIMIT 30", [sid(c)]),
    targets: TARGET_FIELDS, rest_hosts_allowed: (d.env.CONNECTOR_ALLOWED_HOSTS || "").split(",").map((x) => x.trim()).filter(Boolean) }));
  app.post("/api/schools/:sid/data-sources", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), kind = oneOf(b.kind, ["csv", "rest", "sql", "sftp"] as const, "Kind");
    const mapping: Mapping = {}; for (const f of TARGET_FIELDS) if (b.mapping?.[f]) mapping[f] = text(b.mapping[f], f, { max: 60 })!;
    if (!mapping.admission_no || !mapping.first_name || !mapping.last_name) throw bad("Map at least admission number, first name and last name.");
    const config: Record<string, string> = {};
    if (kind === "rest") { try { if (new URL(String(b.url)).protocol !== "https:") throw 0; } catch { throw bad("A REST source needs an https URL."); } config.url = String(b.url); if (b.token_env) { if (!/^[A-Z][A-Z0-9_]{2,50}$/.test(b.token_env)) throw bad("token_env must be an environment variable name like SCHOOL_API_TOKEN."); config.token_env = b.token_env; } }
    const envName = (v: unknown, w: string) => { if (!/^[A-Z][A-Z0-9_]{2,50}$/.test(String(v))) throw bad(`${w} must be an environment variable name like SCHOOL_DB_URL.`); return String(v); };
    if (kind === "sql") { config.dsn_env = envName(b.dsn_env, "dsn_env"); try { config.query = SqlConnector.checkQuery(String(b.query ?? "")); } catch (e: any) { throw bad(e.message); } }
    if (kind === "sftp") { config.host = text(b.host, "Host", { min: 3, max: 120 })!; config.username = text(b.username, "Username", { min: 1, max: 60 })!; config.path = text(b.path, "Path", { min: 5, max: 200 })!; config.secret_env = envName(b.secret_env, "secret_env"); if (b.port) config.port = String(Number(b.port)); if (b.secret_kind === "key") config.secret_kind = "key"; if (!/\.csv$/i.test(config.path)) throw bad("The path must point to a .csv file."); }
    const r = await db.one("INSERT INTO data_sources (school_id, name, kind, mapping, config, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, text(b.name, "Name", { min: 2, max: 60 }), kind, JSON.stringify(mapping), JSON.stringify(config), u.id]);
    await audit(db, { actor: u.id, school: s, action: "connector.source_created", type: "data_source", id: r.id, detail: { kind } });
    return c.json({ id: r.id }, 201);
  });
  /** dry_run shows the diff and changes nothing. apply upserts by admission number: it never deletes, never moves an existing enrolment, never touches marks. */
  app.post("/api/schools/:sid/data-sources/:id/run", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), mode = oneOf(b.mode ?? "dry_run", ["dry_run", "apply"] as const, "Mode");
    const src = await db.one("SELECT * FROM data_sources WHERE id=$1 AND school_id=$2", [uuid(c.req.param("id")), s]);
    if (!src) throw notFound();
    const run = await db.one("INSERT INTO sync_runs (school_id, source_id, mode, status, started_by) VALUES ($1,$2,$3,'failed',$4) RETURNING id", [s, src.id, mode, u.id]);
    try {
      const rows = await (src.kind === "csv" ? new CsvConnector(String(b.csv ?? "")) : src.kind === "sql" ? new SqlConnector(src.config, d.env) : src.kind === "sftp" ? new SftpConnector({ ...src.config, port: src.config.port ? Number(src.config.port) : undefined }, d.env) : new RestConnector(src.config, d.env)).fetchRows();
      if (src.kind === "csv" && !rows.length) throw new Error("The CSV has no data rows.");
      const mapped = mapRows(rows, src.mapping), year = await db.one("SELECT id FROM academic_years WHERE school_id=$1 ORDER BY starts_on DESC LIMIT 1", [s]);
      const grades = new Map((await db.q("SELECT id, grade_code FROM grades WHERE school_id=$1", [s])).map((g) => [g.grade_code.toLowerCase(), g.id]));
      const streams = await db.q("SELECT id, grade_id, lower(name) AS name FROM streams WHERE school_id=$1", [s]);
      const stats = { rows: mapped.length, create: 0, update: 0, unchanged: 0, invalid: 0, enrol: 0, enrolment_differs: 0 }, sample: any[] = [], invalid: any[] = [];
      await db.tx(async (t) => {
        for (const m of mapped) {
          if (m.errors.length) { stats.invalid++; if (invalid.length < 30) invalid.push({ line: m.line, problems: m.errors }); continue; }
          const v = m.v, cur = await t.one("SELECT id, first_name, last_name, date_of_birth FROM learners WHERE school_id=$1 AND lower(admission_no)=lower($2)", [s, v.admission_no]);
          const gid = v.grade_code ? grades.get(v.grade_code.toLowerCase()) : null, st = gid && v.stream_name ? streams.find((x) => x.grade_id === gid && x.name === v.stream_name.toLowerCase()) : null;
          let lid = cur?.id as string | undefined;
          if (!cur) { stats.create++; if (sample.length < 30) sample.push({ action: "create", admission_no: v.admission_no, name: `${v.first_name} ${v.last_name}` }); if (mode === "apply") lid = (await t.one("INSERT INTO learners (school_id, admission_no, first_name, last_name, date_of_birth, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, v.admission_no, v.first_name, v.last_name, v.date_of_birth || null, u.id])).id; }
          else if (cur.first_name !== v.first_name || cur.last_name !== v.last_name || (v.date_of_birth && String(cur.date_of_birth ?? "") !== v.date_of_birth)) { stats.update++; if (sample.length < 30) sample.push({ action: "update", admission_no: v.admission_no, from: `${cur.first_name} ${cur.last_name}`, to: `${v.first_name} ${v.last_name}` }); if (mode === "apply") await t.q("UPDATE learners SET first_name=$2, last_name=$3, date_of_birth=COALESCE($4, date_of_birth) WHERE id=$1", [cur.id, v.first_name, v.last_name, v.date_of_birth || null]); }
          else stats.unchanged++;
          if (st && year) {
            const en = lid ? await t.one("SELECT stream_id FROM enrolments WHERE learner_id=$1 AND academic_year_id=$2", [lid, year.id]) : null;
            if (!en) { stats.enrol++; if (mode === "apply" && lid) await t.q("INSERT INTO enrolments (school_id, learner_id, academic_year_id, grade_id, stream_id) VALUES ($1,$2,$3,$4,$5)", [s, lid, year.id, gid, st.id]); }
            else if (en.stream_id !== st.id) stats.enrolment_differs++;
          }
        }
        await t.q("UPDATE sync_runs SET status='ok', stats=$2, finished_at=now() WHERE id=$1", [run.id, JSON.stringify(stats)]);
        await audit(t, { actor: u.id, school: s, action: `connector.${mode}`, type: "data_source", id: src.id, detail: stats });
      });
      const final = await db.one("SELECT stats FROM sync_runs WHERE id=$1", [run.id]);
      return c.json({ run_id: run.id, mode, stats: final.stats, sample, invalid });
    } catch (e: any) {
      await db.q("UPDATE sync_runs SET status='failed', error=$2, finished_at=now() WHERE id=$1", [run.id, String(e.message).slice(0, 300)]);
      if (e?.status) throw e; throw bad(String(e.message).slice(0, 300), "sync_failed");
    }
  });

  /* ================= letters ================= */
  app.post("/api/schools/:sid/letters", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    let learner: string | null = null, stream: string | null = null;
    if (b.learner_id) { learner = uuid(b.learner_id, "learner"); await assertLearnerAccess(db, u, s, learner); }
    else { stream = uuid(b.stream_id, "class"); if (!(await canTeachStream(db, u, s, stream))) throw forbidden("You can only write to your own classes."); }
    const r = await db.one("INSERT INTO letters (school_id, learner_id, stream_id, title, body, signed_by, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id", [s, learner, stream, text(b.title, "Title", { min: 3, max: 120 }), text(b.body, "Letter", { min: 3, max: 4000 }), u.name, u.id]);
    await audit(db, { actor: u.id, school: s, action: "letter.sent", type: "letter", id: r.id });
    return c.json({ id: r.id }, 201);
  });
  app.get("/api/schools/:sid/letters", requireUser(), requireSchool(...STAFF), async (c) => c.json({ letters: await db.q(
    `SELECT ts.id, ts.title, ts.created_at, ts.signed_by, st.name AS stream_name, l.first_name, l.last_name FROM letters ts LEFT JOIN streams st ON st.id=ts.stream_id LEFT JOIN learners l ON l.id=ts.learner_id WHERE ts.school_id=$1 AND ($2::boolean OR ts.created_by=$3) ORDER BY ts.created_at DESC LIMIT 100`,
    [sid(c), hasRole(c.get("user")!, sid(c), "school_admin", "assessment_lead"), c.get("user")!.id]) }));

  /* ================= report form (staff view; parents and learners use /report-form on their own paths) ================= */
  app.get("/api/schools/:sid/learners/:lid/report-form.pdf", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), lid = uuid(c.req.param("lid"), "learner");
    await assertLearnerAccess(db, u, s, lid);
    const f = await buildReportForm(db, s, lid, c.req.query("term") ? uuid(c.req.query("term"), "term") : null); if (!f) throw notFound();
    await audit(db, { actor: u.id, school: s, action: "report_form.pdf", type: "learner", id: lid });
    return c.body(new Uint8Array(await renderReportPdf(f)), 200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="report-${f.learner.admission_no}.pdf"`, "Cache-Control": "no-store" });
  });
  app.get("/api/schools/:sid/learners/:lid/report-form", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), lid = uuid(c.req.param("lid"), "learner");
    await assertLearnerAccess(db, u, s, lid);
    const f = await buildReportForm(db, s, lid, c.req.query("term") ? uuid(c.req.query("term"), "term") : null);
    if (!f) throw notFound();
    await audit(db, { actor: u.id, school: s, action: "report_form.viewed", type: "learner", id: lid });
    return c.json(f);
  });
  app.get("/api/schools/:sid/terms", requireUser(), requireSchool(...STAFF), async (c) => c.json({ terms: await db.q("SELECT t.id, t.name, ay.label AS year, t.starts_on, t.ends_on FROM terms t JOIN academic_years ay ON ay.id=t.academic_year_id WHERE t.school_id=$1 ORDER BY t.starts_on DESC", [sid(c)]) }));
}
