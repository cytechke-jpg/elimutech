import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, type C, requireUser, requireSchool, sid, hasRole, canTeachStream, accessibleLearnerIds, assertLearnerAccess } from "../authz";
import { body, text, uuid, dateOnly, bad, conflict, notFound, forbidden, HttpError } from "../http";
import { normaliseEmail } from "../config";
import { sha256 } from "../crypto";
import { parseCsv } from "../csv";
import { audit } from "../audit";

export function registerPeople(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db } = d;
  const invite = (...a: any[]) => (d as any).invite(...a) as Promise<string>;
  const STAFF = ["school_admin", "assessment_lead", "teacher"] as const;

  async function streamInfo(schoolId: string, streamId: string, yearId: string) {
    const s = await db.one("SELECT st.id, st.grade_id FROM streams st WHERE st.id=$1 AND st.school_id=$2", [streamId, schoolId]);
    const y = await db.one("SELECT id FROM academic_years WHERE id=$1 AND school_id=$2", [yearId, schoolId]);
    if (!s || !y) throw notFound();
    return s as { id: string; grade_id: string };
  }

  // ---- Learners ----
  app.get("/api/schools/:sid/learners", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), ids = await accessibleLearnerIds(db, u, s);
    const q = (c.req.query("q") || "").trim().slice(0, 60), stream = c.req.query("stream_id");
    const rows = await db.q(`SELECT l.id, l.admission_no, l.first_name, l.last_name, e.stream_id, st.name AS stream_name FROM learners l
      LEFT JOIN enrolments e ON e.learner_id=l.id AND e.status='active' LEFT JOIN streams st ON st.id=e.stream_id
      WHERE l.school_id=$1 AND ($2::uuid[] IS NULL OR l.id = ANY($2)) AND ($3 = '' OR l.admission_no ILIKE $4 OR l.first_name ILIKE $4 OR l.last_name ILIKE $4) AND ($5::uuid IS NULL OR e.stream_id=$5)
      ORDER BY st.name, l.last_name, l.first_name LIMIT 300`, [s, ids === "all" ? null : ids, q, `%${q.replace(/[%_]/g, "")}%`, stream && /^[0-9a-f-]{36}$/i.test(stream) ? stream : null]);
    return c.json({ learners: rows });
  });

  app.post("/api/schools/:sid/learners", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const stream = uuid(b.stream_id, "stream"), year = uuid(b.academic_year_id, "academic year");
    // Teachers may enrol only into streams where an administrator gave them enrolment permission.
    if (!(await canTeachStream(db, u, s, stream, undefined, true))) throw forbidden("You do not have permission to enrol learners in this class.");
    const st = await streamInfo(s, stream, year);
    const out = await db.tx(async (t) => {
      const l = await t.one("INSERT INTO learners (school_id, admission_no, first_name, last_name, date_of_birth, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, text(b.admission_no, "Admission number", { max: 30 }), text(b.first_name, "First name", { max: 60 }), text(b.last_name, "Last name", { max: 60 }), dateOnly(b.date_of_birth, "Date of birth", true), u.id]);
      await t.q("INSERT INTO enrolments (school_id, learner_id, academic_year_id, grade_id, stream_id) VALUES ($1,$2,$3,$4,$5)", [s, l.id, year, st.grade_id, stream]);
      await audit(t, { actor: u.id, school: s, action: "learner.enrolled", type: "learner", id: l.id });
      return l;
    });
    return c.json({ id: out.id }, 201);
  });

  // ---- CSV import with preview, row validation, duplicate detection and an explicit commit ----
  app.post("/api/schools/:sid/imports/learners/preview", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const stream = uuid(b.stream_id, "stream"), year = uuid(b.academic_year_id, "academic year");
    if (!(await canTeachStream(db, u, s, stream, undefined, true))) throw forbidden("You do not have permission to import learners into this class.");
    await streamInfo(s, stream, year);
    let parsed; try { parsed = parseCsv(String(b.csv || "")); } catch (e) { throw bad((e as Error).message); }
    for (const need of ["admission_no", "first_name", "last_name"]) if (!parsed.header.includes(need)) throw bad(`The CSV needs a "${need}" column. Columns found: ${parsed.header.join(", ")}.`);
    const existing = new Set((await db.q("SELECT admission_no FROM learners WHERE school_id=$1", [s])).map((r) => r.admission_no));
    const seen = new Set<string>();
    const rows = parsed.rows.map((r, i) => {
      const errors: string[] = [];
      if (!r.admission_no) errors.push("admission_no is required");
      else if (r.admission_no.length > 30) errors.push("admission_no is too long");
      if (!r.first_name) errors.push("first_name is required");
      if (!r.last_name) errors.push("last_name is required");
      if (r.date_of_birth && (!/^\d{4}-\d\d-\d\d$/.test(r.date_of_birth) || Number.isNaN(Date.parse(r.date_of_birth)))) errors.push("date_of_birth must be YYYY-MM-DD");
      let status: "ok" | "error" | "duplicate" = errors.length ? "error" : "ok";
      let note: string | undefined;
      if (!errors.length) {
        if (existing.has(r.admission_no)) { status = "duplicate"; note = "A learner with this admission number already exists; this row will be skipped."; }
        else if (seen.has(r.admission_no)) { status = "duplicate"; note = "Repeated earlier in this file; this row will be skipped."; }
        seen.add(r.admission_no);
      }
      return { line: parsed.line[i], admission_no: r.admission_no, first_name: r.first_name, last_name: r.last_name, date_of_birth: r.date_of_birth || null, status, errors, note };
    });
    const hash = sha256(JSON.stringify([s, stream, rows.map((r) => [r.admission_no, r.first_name, r.last_name])]));
    const prior = await db.one("SELECT id FROM csv_imports WHERE school_id=$1 AND kind='learners' AND content_hash=$2 AND status='committed'", [s, hash]);
    const imp = await db.one(`INSERT INTO csv_imports (school_id, kind, content_hash, context, rows, valid_count, error_count, duplicate_of_import, created_by) VALUES ($1,'learners',$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [s, hash, JSON.stringify({ stream_id: stream, academic_year_id: year }), JSON.stringify(rows), rows.filter((r) => r.status === "ok").length, rows.filter((r) => r.status === "error").length, prior?.id ?? null, u.id]);
    return c.json({ importId: imp.id, rows, summary: { total: rows.length, ok: rows.filter((r) => r.status === "ok").length, errors: rows.filter((r) => r.status === "error").length, duplicates: rows.filter((r) => r.status === "duplicate").length }, sameFileAlreadyImported: !!prior }, 201);
  });

  app.post("/api/schools/:sid/imports/:iid/commit", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const out = await db.tx(async (t) => {
      const imp = await t.one("SELECT * FROM csv_imports WHERE id=$1 AND school_id=$2 AND created_by=$3 FOR UPDATE", [uuid(c.req.param("iid")), s, u.id]);
      if (!imp) throw notFound();
      if (imp.status !== "previewed") throw conflict("This import was already committed or discarded.");
      if (imp.kind !== "learners") throw bad("Use the assessment import commit for judgement files.");
      if (imp.error_count > 0 && b.skip_errors !== true) throw conflict("Fix the rows with errors, or confirm that they should be skipped.", "has_errors");
      if (imp.duplicate_of_import && b.confirm_duplicate_file !== true) throw conflict("This exact file was imported before. Confirm to import again.", "duplicate_file");
      const ctx = imp.context, st = await streamInfo(s, ctx.stream_id, ctx.academic_year_id);
      if (!(await canTeachStream(t, u, s, ctx.stream_id, undefined, true))) throw forbidden();
      let created = 0, skipped = 0;
      for (const r of imp.rows as any[]) {
        if (r.status !== "ok") { skipped++; continue; }
        const l = await t.one("INSERT INTO learners (school_id, admission_no, first_name, last_name, date_of_birth, created_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (school_id, admission_no) DO NOTHING RETURNING id", [s, r.admission_no, r.first_name, r.last_name, r.date_of_birth, u.id]);
        if (!l) { skipped++; continue; }
        await t.q("INSERT INTO enrolments (school_id, learner_id, academic_year_id, grade_id, stream_id) VALUES ($1,$2,$3,$4,$5)", [s, l.id, ctx.academic_year_id, st.grade_id, ctx.stream_id]);
        created++;
      }
      await t.q("UPDATE csv_imports SET status='committed', committed_at=now() WHERE id=$1", [imp.id]);
      await audit(t, { actor: u.id, school: s, action: "import.learners_committed", type: "import", id: imp.id, detail: { created, skipped } });
      return { created, skipped };
    });
    return c.json(out);
  });

  // ---- Guardian links: proposed by the school, verified by a school administrator, accepted by the guardian ----
  const linkSelect = `SELECT gl.id, gl.learner_id, gl.guardian_email, gl.relationship, gl.status, gl.expires_at, gl.created_at, gl.verified_at, gl.accepted_at, gl.revoke_reason, l.admission_no, l.first_name, l.last_name, pu.name AS proposed_by_name
    FROM guardian_links gl JOIN learners l ON l.id=gl.learner_id JOIN users pu ON pu.id=gl.proposed_by`;

  app.post("/api/schools/:sid/learners/:lid/guardian-links", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), lid = uuid(c.req.param("lid"), "learner");
    await assertLearnerAccess(db, u, s, lid);
    const email = normaliseEmail(b.guardian_email); if (!email) throw bad("Enter the guardian's email address.");
    const r = await db.one("INSERT INTO guardian_links (school_id, learner_id, guardian_email, relationship, proposed_by) VALUES ($1,$2,$3,$4,$5) RETURNING id", [s, lid, email, text(b.relationship, "Relationship", { max: 40 }), u.id]);
    await audit(db, { actor: u.id, school: s, action: "guardian_link.proposed", type: "guardian_link", id: r.id, detail: { learner_id: lid } });
    return c.json({ id: r.id, status: "pending_verification" }, 201);
  });

  app.get("/api/schools/:sid/guardian-links", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), ids = await accessibleLearnerIds(db, u, s);
    const status = ["pending_verification", "verified", "rejected", "revoked"].includes(c.req.query("status") || "") ? c.req.query("status") : null;
    return c.json({ links: await db.q(`${linkSelect} WHERE gl.school_id=$1 AND ($2::uuid[] IS NULL OR gl.learner_id = ANY($2)) AND ($3::text IS NULL OR gl.status=$3) ORDER BY gl.created_at DESC LIMIT 200`, [s, ids === "all" ? null : ids, status]) });
  });

  app.post("/api/schools/:sid/guardian-links/:id/verify", requireUser(), requireSchool("school_admin"), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    if (b.identity_checked !== true) throw bad("Confirm that the school has checked the guardian's identity and relationship.", "identity_check_required");
    const expires = dateOnly(b.expires_on, "Expiry date", true);
    const link = await db.tx(async (t) => {
      const l = await t.one("SELECT * FROM guardian_links WHERE id=$1 AND school_id=$2 FOR UPDATE", [uuid(c.req.param("id")), s]);
      if (!l) throw notFound();
      if (l.status !== "pending_verification") throw conflict("This link is not waiting for verification.");
      await t.q("UPDATE guardian_links SET status='verified', verified_by=$2, verified_at=now(), expires_at=$3 WHERE id=$1", [l.id, u.id, expires]);
      await audit(t, { actor: u.id, school: s, action: "guardian_link.verified", type: "guardian_link", id: l.id, detail: { self_verified: l.proposed_by === u.id } });
      return l;
    });
    await invite(s, link.guardian_email, "guardian", u.id, { guardian_link_id: link.id });
    return c.json({ ok: true, status: "verified", invitationSent: true });
  });

  for (const action of ["reject", "revoke"] as const) {
    app.post(`/api/schools/:sid/guardian-links/:id/${action}`, requireUser(), requireSchool("school_admin"), async (c) => {
      const u = c.get("user")!, s = sid(c), b = await body(c), reason = text(b.reason, "Reason", { max: 300 });
      await db.tx(async (t) => {
        const l = await t.one("SELECT * FROM guardian_links WHERE id=$1 AND school_id=$2 FOR UPDATE", [uuid(c.req.param("id")), s]);
        if (!l) throw notFound();
        const from = action === "reject" ? ["pending_verification"] : ["verified", "pending_verification"];
        if (!from.includes(l.status)) throw conflict("This link cannot be changed in its current state.");
        await t.q(`UPDATE guardian_links SET status=$2, revoked_by=$3, revoked_at=now(), revoke_reason=$4 WHERE id=$1`, [l.id, action === "reject" ? "rejected" : "revoked", u.id, reason]);
        await t.q("UPDATE invitations SET revoked_at=now() WHERE guardian_link_id=$1 AND accepted_at IS NULL AND revoked_at IS NULL", [l.id]);
        // Drop the guardian's role at this school only when no other verified link remains for them.
        if (l.guardian_user_id && !(await t.one("SELECT 1 AS x FROM guardian_links WHERE school_id=$1 AND guardian_user_id=$2 AND status='verified' AND id<>$3", [s, l.guardian_user_id, l.id])))
          await t.q("UPDATE school_memberships SET status='revoked', revoked_at=now(), revoked_reason='guardian link ended' WHERE school_id=$1 AND user_id=$2 AND role='guardian' AND status='active'", [s, l.guardian_user_id]);
        await audit(t, { actor: u.id, school: s, action: `guardian_link.${action === "reject" ? "rejected" : "revoked"}`, type: "guardian_link", id: l.id, detail: { reason } });
      });
      return c.json({ ok: true });
    });
  }
}
