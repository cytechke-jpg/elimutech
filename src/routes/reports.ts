import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, requireUser, requireSchool, sid, hasRole, accessibleLearnerIds, assertLearnerAccess } from "../authz";
import { body, text, uuid, oneOf, bad, conflict, notFound, forbidden } from "../http";
import { buildSnapshot } from "../report-content";
import { audit } from "../audit";

const STAFF = ["school_admin", "assessment_lead", "teacher"] as const;
const REVIEWERS = ["school_admin", "assessment_lead"] as const;

export function registerReports(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db } = d;

  // Draft: built from judgements recorded so far. Re-generating while a draft exists refreshes the snapshot.
  app.post("/api/schools/:sid/reports/generate", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const learner = uuid(b.learner_id, "learner"), term = uuid(b.term_id, "term");
    await assertLearnerAccess(db, u, s, learner);
    if (!(await db.one("SELECT 1 AS x FROM terms WHERE id=$1 AND school_id=$2", [term, s]))) throw notFound();
    const snap = await buildSnapshot(db, s, learner, term);
    if (!snap.items.length) throw bad("There is no assessment evidence for this learner in this term yet.", "no_evidence");
    const out = await db.tx(async (t) => {
      const rep = (await t.one("SELECT id FROM reports WHERE learner_id=$1 AND term_id=$2", [learner, term])) ?? (await t.one("INSERT INTO reports (school_id, learner_id, term_id) VALUES ($1,$2,$3) RETURNING id", [s, learner, term]));
      const open = await t.one("SELECT id, state FROM report_versions WHERE report_id=$1 AND state IN ('draft','in_review') FOR UPDATE", [rep.id]);
      if (open) {
        if (open.state !== "draft") throw conflict("A version is already in review.");
        await t.q("UPDATE report_versions SET content=$2 WHERE id=$1", [open.id, JSON.stringify(snap)]);
        return { reportId: rep.id, versionId: open.id };
      }
      if (await t.one("SELECT 1 AS x FROM report_versions WHERE report_id=$1", [rep.id])) throw conflict("A report already exists. Use a correction to change a published report.", "use_correction");
      const v = await t.one("INSERT INTO report_versions (report_id, school_id, version_no, state, content, created_by) VALUES ($1,$2,1,'draft',$3,$4) RETURNING id", [rep.id, s, JSON.stringify(snap), u.id]);
      await audit(t, { actor: u.id, school: s, action: "report.draft_created", type: "report_version", id: v.id });
      return { reportId: rep.id, versionId: v.id };
    });
    return c.json(out, 201);
  });

  const loadVersion = async (c: any, versionId: string) => {
    const u = c.get("user")!, s = sid(c);
    const v = await db.one(`SELECT v.*, r.learner_id, r.term_id FROM report_versions v JOIN reports r ON r.id=v.report_id WHERE v.id=$1 AND v.school_id=$2`, [versionId, s]);
    if (!v) throw notFound();
    await assertLearnerAccess(db, u, s, v.learner_id);
    return v;
  };

  app.put("/api/schools/:sid/report-versions/:vid", requireUser(), requireSchool(...STAFF), async (c) => {
    const v = await loadVersion(c, uuid(c.req.param("vid"))), b = await body(c);
    if (v.state !== "draft") throw conflict("Only a draft can be edited.");
    await db.q("UPDATE report_versions SET teacher_summary=$2 WHERE id=$1", [v.id, text(b.teacher_summary, "Summary", { optional: true, max: 1200 })]);
    return c.json({ ok: true });
  });

  app.post("/api/schools/:sid/report-versions/:vid/submit", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, v = await loadVersion(c, uuid(c.req.param("vid")));
    const r = await db.one("UPDATE report_versions SET state='in_review', submitted_by=$2, reviewed_by=NULL, review_note=NULL WHERE id=$1 AND state='draft' RETURNING id", [v.id, u.id]);
    if (!r) throw conflict("Only a draft can be sent for review.");
    await audit(db, { actor: u.id, school: sid(c), action: "report.submitted", type: "report_version", id: v.id });
    return c.json({ ok: true, state: "in_review" });
  });

  // Reviewer must be a different person from the author and submitter.
  app.post("/api/schools/:sid/report-versions/:vid/review", requireUser(), requireSchool(...REVIEWERS), async (c) => {
    const u = c.get("user")!, v = await loadVersion(c, uuid(c.req.param("vid"))), b = await body(c);
    const decision = oneOf(b.decision, ["approve", "request_changes"] as const, "Decision");
    if (v.state !== "in_review") throw conflict("This version is not waiting for review.");
    if (v.created_by === u.id || v.submitted_by === u.id) throw forbidden("A report must be reviewed by someone other than its author.", "self_review");
    const note = text(b.note, "Note", { optional: decision === "approve", max: 500 });
    if (decision === "approve") await db.q("UPDATE report_versions SET reviewed_by=$2, review_note=$3 WHERE id=$1", [v.id, u.id, note]);
    else await db.q("UPDATE report_versions SET state='draft', review_note=$2, reviewed_by=NULL WHERE id=$1", [v.id, note]);
    await audit(db, { actor: u.id, school: sid(c), action: `report.review_${decision}`, type: "report_version", id: v.id });
    return c.json({ ok: true, state: decision === "approve" ? "in_review" : "draft", approved: decision === "approve" });
  });

  app.post("/api/schools/:sid/report-versions/:vid/publish", requireUser(), requireSchool(...REVIEWERS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const out = await db.tx(async (t) => {
      const v = await t.one(`SELECT v.*, r.learner_id FROM report_versions v JOIN reports r ON r.id=v.report_id WHERE v.id=$1 AND v.school_id=$2 FOR UPDATE OF v`, [uuid(c.req.param("vid")), s]);
      if (!v) throw notFound();
      if (v.state !== "in_review" || !v.reviewed_by) throw conflict("Only a reviewed version can be published.", "not_reviewed");
      if (v.created_by === u.id) throw forbidden("The author cannot publish their own report.", "self_publish");
      await t.q("UPDATE report_versions SET state='superseded' WHERE report_id=$1 AND state='published'", [v.report_id]);
      await t.q("UPDATE report_versions SET state='published', published_by=$2, published_at=now(), release_to_learner=$3 WHERE id=$1", [v.id, u.id, b.release_to_learner === true]);
      await audit(t, { actor: u.id, school: s, action: v.version_no > 1 ? "report.correction_published" : "report.published", type: "report_version", id: v.id, detail: { version: v.version_no, reason: v.correction_reason } });
      return { reportId: v.report_id, versionId: v.id, version: v.version_no };
    });
    return c.json({ ok: true, ...out, explainAvailable: true });
  });

  app.post("/api/schools/:sid/reports/:rid/corrections", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), reason = text(b.reason, "Reason for the correction", { min: 10, max: 500 })!;
    const rep = await db.one("SELECT * FROM reports WHERE id=$1 AND school_id=$2", [uuid(c.req.param("rid")), s]);
    if (!rep) throw notFound();
    await assertLearnerAccess(db, u, s, rep.learner_id);
    const out = await db.tx(async (t) => {
      const pub = await t.one("SELECT * FROM report_versions WHERE report_id=$1 AND state='published' FOR UPDATE", [rep.id]);
      if (!pub) throw conflict("Only a published report can be corrected.");
      if (await t.one("SELECT 1 AS x FROM report_versions WHERE report_id=$1 AND state IN ('draft','in_review')", [rep.id])) throw conflict("A correction is already in progress.");
      const content = b.regenerate === true ? await buildSnapshot(t, s, rep.learner_id, rep.term_id) : pub.content;
      const no = (await t.one("SELECT max(version_no)::int AS n FROM report_versions WHERE report_id=$1", [rep.id])).n + 1;
      const v = await t.one(`INSERT INTO report_versions (report_id, school_id, version_no, state, content, teacher_summary, correction_reason, created_by) VALUES ($1,$2,$3,'draft',$4,$5,$6,$7) RETURNING id`, [rep.id, s, no, JSON.stringify(content), pub.teacher_summary, reason, u.id]);
      await audit(t, { actor: u.id, school: s, action: "report.correction_started", type: "report_version", id: v.id, detail: { reason, version: no } });
      return { versionId: v.id, version: no };
    });
    return c.json(out, 201);
  });

  app.get("/api/schools/:sid/reports", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), ids = await accessibleLearnerIds(db, u, s);
    const state = ["draft", "in_review", "published"].includes(c.req.query("state") || "") ? c.req.query("state") : null;
    return c.json({ reports: await db.q(`SELECT v.id AS version_id, v.report_id, v.version_no, v.state, v.created_by, v.submitted_by, v.published_at, v.correction_reason, l.id AS learner_id, l.first_name, l.last_name, l.admission_no, t.name AS term
        FROM report_versions v JOIN reports r ON r.id=v.report_id JOIN learners l ON l.id=r.learner_id JOIN terms t ON t.id=r.term_id
       WHERE v.school_id=$1 AND v.state <> 'superseded' AND ($2::uuid[] IS NULL OR r.learner_id = ANY($2)) AND ($3::text IS NULL OR v.state=$3) ORDER BY v.created_at DESC LIMIT 200`, [s, ids === "all" ? null : ids, state]) });
  });
  app.get("/api/schools/:sid/report-versions/:vid", requireUser(), requireSchool(...STAFF), async (c) => {
    const v = await loadVersion(c, uuid(c.req.param("vid")));
    const history = await db.q("SELECT id, version_no, state, correction_reason, published_at FROM report_versions WHERE report_id=$1 ORDER BY version_no", [v.report_id]);
    return c.json({ version: { id: v.id, report_id: v.report_id, version_no: v.version_no, state: v.state, content: v.content, teacher_summary: v.teacher_summary, correction_reason: v.correction_reason, review_note: v.review_note, reviewed: !!v.reviewed_by, created_by: v.created_by }, history });
  });
}
