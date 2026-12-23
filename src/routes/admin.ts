import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, requireUser, requireSchool, requireOperator, sid, hasRole } from "../authz";
import { body, text, uuid, oneOf, notFound, conflict } from "../http";
import { runDigest } from "../digest";
import { csvCell } from "../csv";
import { audit } from "../audit";

export function registerAdmin(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db, mailer, env } = d;
  const ADMINS = ["school_admin"] as const, LEADS = ["school_admin", "assessment_lead"] as const;

  // The first admin screen: work that needs attention. Every card carries the route that resolves it.
  app.get("/api/schools/:sid/overview", requireUser(), requireSchool(...LEADS), async (c) => {
    const s = sid(c);
    const n = async (sql: string) => (await db.one(sql, [s])).n as number;
    const [links, drafts, inReview, coverage, resources, takedowns, grants, dataReq] = await Promise.all([
      n("SELECT count(*)::int AS n FROM guardian_links WHERE school_id=$1 AND status='pending_verification'"),
      n("SELECT count(*)::int AS n FROM report_versions WHERE school_id=$1 AND state='draft'"),
      n("SELECT count(*)::int AS n FROM report_versions WHERE school_id=$1 AND state='in_review'"),
      n(`SELECT count(*)::int AS n FROM (SELECT t.id FROM assessment_tasks t WHERE t.school_id=$1 AND t.status='open'
          AND (SELECT count(*) FROM judgements j WHERE j.task_id=t.id) < (SELECT count(*) FROM task_outcomes o WHERE o.task_id=t.id) * (SELECT count(*) FROM enrolments e WHERE e.stream_id=t.stream_id AND e.status='active')) x`),
      n("SELECT count(*)::int AS n FROM resources WHERE school_id=$1 AND state IN ('submitted','approved')"),
      n("SELECT count(*)::int AS n FROM takedown_requests t JOIN resources r ON r.id=t.resource_id WHERE r.school_id=$1 AND t.status='open'"),
      n("SELECT count(*)::int AS n FROM support_access_grants WHERE school_id=$1 AND status='requested'"),
      n("SELECT count(*)::int AS n FROM data_requests WHERE school_id=$1 AND status IN ('open','in_progress')"),
    ]);
    const card = (key: string, title: string, count: number, route: string, hint: string) => ({ key, title, count, route, hint });
    return c.json({ cards: [
      card("guardian_links", "Guardian links to verify", links, "#/admin/people", "Confirm identity before a parent can see a child's reports."),
      card("unpublished_reports", "Reports not yet published", drafts + inReview, "#/admin/assessment-review", `${inReview} waiting for review, ${drafts} still in draft.`),
      card("coverage", "Tasks with incomplete coverage", coverage, "#/admin/reports", "Some learners have no judgement recorded yet. Not recorded is not the same as low."),
      card("resources", "Resources awaiting review", resources, "#/admin/moderation", "Teacher materials waiting for approval or publication."),
      card("takedowns", "Copyright takedown requests", takedowns, "#/admin/moderation", "Open requests about published resources."),
      card("support_access", "Support access requests", grants, "#/admin/settings", "Platform staff asked for time-limited access."),
      card("data_requests", "Data requests", dataReq, "#/admin/settings", "Access, correction or deletion requests from families."),
    ] });
  });

  app.get("/api/schools/:sid/audit", requireUser(), requireSchool(...ADMINS), async (c) => {
    const action = c.req.query("action") || "";
    const rows = await db.q(`SELECT a.id, a.at, a.action, a.target_type, a.target_id, a.detail, u.name AS actor FROM audit_events a LEFT JOIN users u ON u.id=a.actor_user_id
      WHERE a.school_id=$1 AND ($2 = '' OR a.action LIKE $3) ORDER BY a.id DESC LIMIT 200`, [sid(c), action, `${action.replace(/[\\%_]/g, "\\$&")}%`]);
    return c.json({ events: rows });
  });
  app.get("/api/schools/:sid/audit.csv", requireUser(), requireSchool(...ADMINS), async (c) => {
    const rows = await db.q("SELECT a.at, a.action, a.target_type, a.target_id, u.name AS actor FROM audit_events a LEFT JOIN users u ON u.id=a.actor_user_id WHERE a.school_id=$1 ORDER BY a.id DESC LIMIT 5000", [sid(c)]);
    const csv = ["at,action,target_type,target_id,actor", ...rows.map((r) => [r.at.toISOString(), r.action, r.target_type, r.target_id, r.actor].map(csvCell).join(","))].join("\n");
    return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="audit.csv"', "Cache-Control": "private, no-store" } });
  });

  app.post("/api/schools/:sid/digest/run", requireUser(), requireSchool(...ADMINS), async (c) =>
    c.json(await runDigest(db, mailer, sid(c), env.PUBLIC_ORIGIN || "http://localhost:5173")));

  // School approval of wording and home activities shown to its own guardians.
  app.get("/api/schools/:sid/content", requireUser(), requireSchool(...LEADS), async (c) => {
    const s = sid(c);
    return c.json({
      templates: await db.q(`SELECT t.id, t.kind, t.level_code, t.lang, t.body, (a.content_id IS NOT NULL) AS approved FROM explain_templates t LEFT JOIN content_approvals a ON a.content_id=t.id AND a.school_id=$1 AND a.kind='template' ORDER BY t.kind, t.level_code, t.lang`, [s]),
      activities: await db.q(`SELECT h.id, o.code AS outcome_code, h.text_en, h.text_sw, (a.content_id IS NOT NULL) AS approved FROM home_activities h JOIN cur_outcomes o ON o.id=h.outcome_id LEFT JOIN content_approvals a ON a.content_id=h.id AND a.school_id=$1 AND a.kind='home_activity' ORDER BY o.code`, [s]),
    });
  });
  app.post("/api/schools/:sid/content/approve", requireUser(), requireSchool(...LEADS), async (c) => {
    const u = c.get("user")!, b = await body(c), kind = oneOf(b.kind, ["template", "home_activity"] as const, "Kind");
    const ids: string[] = b.all === true ? (await db.q(kind === "template" ? "SELECT id FROM explain_templates" : "SELECT id FROM home_activities")).map((r) => r.id) : [uuid(b.id)];
    for (const id of ids) await db.q("INSERT INTO content_approvals (school_id, kind, content_id, approved_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [sid(c), kind, id, u.id]);
    await audit(db, { actor: u.id, school: sid(c), action: "content.approved", detail: { kind, count: ids.length } });
    return c.json({ ok: true, approved: ids.length });
  });
  app.post("/api/schools/:sid/content/unapprove", requireUser(), requireSchool(...LEADS), async (c) => {
    const b = await body(c);
    await db.q("DELETE FROM content_approvals WHERE school_id=$1 AND kind=$2 AND content_id=$3", [sid(c), oneOf(b.kind, ["template", "home_activity"] as const, "Kind"), uuid(b.id)]);
    return c.json({ ok: true });
  });

  // ---- Data protection requests (access, correction, deletion, objection) ----
  app.post("/api/schools/:sid/data-requests", requireUser(), requireSchool("guardian", "learner", "teacher", "assessment_lead", "school_admin"), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const r = await db.one("INSERT INTO data_requests (school_id, requester_user_id, kind, learner_id, details) VALUES ($1,$2,$3,$4,$5) RETURNING id", [sid(c), u.id, oneOf(b.kind, ["access", "correction", "deletion", "objection"] as const, "Kind"), b.learner_id ? uuid(b.learner_id) : null, text(b.details, "Details", { min: 10, max: 1500 })]);
    await audit(db, { actor: u.id, school: sid(c), action: "data_request.created", type: "data_request", id: r.id });
    return c.json({ id: r.id }, 201);
  });
  app.get("/api/schools/:sid/data-requests", requireUser(), requireSchool(...ADMINS), async (c) =>
    c.json({ requests: await db.q("SELECT q.id, q.kind, q.details, q.status, q.resolution, q.created_at, u.name AS requester FROM data_requests q JOIN users u ON u.id=q.requester_user_id WHERE q.school_id=$1 ORDER BY q.created_at DESC LIMIT 100", [sid(c)]) }));
  app.post("/api/schools/:sid/data-requests/:id/resolve", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const r = await db.one("UPDATE data_requests SET status=$3, resolution=$4, resolved_by=$5, resolved_at=now() WHERE id=$1 AND school_id=$2 AND status IN ('open','in_progress') RETURNING id",
      [uuid(c.req.param("id")), sid(c), oneOf(b.status, ["in_progress", "completed", "declined"] as const, "Status"), text(b.resolution, "Resolution", { max: 800 }), u.id]);
    if (!r) throw conflict("That request is already closed.");
    await audit(db, { actor: u.id, school: sid(c), action: "data_request.resolved", type: "data_request", id: r.id });
    return c.json({ ok: true });
  });

  // ---- Operator support inbox (no learner data) ----
  app.get("/api/operator/tickets", requireUser(), requireOperator(), async (c) =>
    c.json({ tickets: await db.q("SELECT t.id, t.subject, t.body, t.status, t.created_at, u.name FROM support_tickets t JOIN users u ON u.id=t.user_id ORDER BY t.created_at DESC LIMIT 100") }));
  app.post("/api/operator/tickets/:id/reply", requireUser(), requireOperator(), async (c) => {
    const r = await db.one("UPDATE support_tickets SET reply=$2, status='answered', replied_by=$3 WHERE id=$1 RETURNING id", [uuid(c.req.param("id")), text((await body(c)).reply, "Reply", { max: 2000 }), c.get("user")!.id]);
    if (!r) throw notFound();
    return c.json({ ok: true });
  });

  // ---- Later-phase feature, behind a flag: teacher follow-up actions with a check-in date and completion note ----
  const flagged = async (c: any, next: any) => { if (!d.flags.followups) return c.json({ error: "This feature is not enabled." }, 404); await next(); };
  app.post("/api/schools/:sid/followups", flagged, requireUser(), requireSchool("teacher", "assessment_lead", "school_admin"), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const l = await db.one("SELECT id FROM learners WHERE id=$1 AND school_id=$2", [uuid(b.learner_id), sid(c)]);
    if (!l) throw notFound();
    const r = await db.one("INSERT INTO follow_up_actions (school_id, learner_id, description, check_in_on, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id", [sid(c), l.id, text(b.description, "Description", { max: 500 }), b.check_in_on, u.id]);
    return c.json({ id: r.id }, 201);
  });
  app.post("/api/schools/:sid/followups/:id/complete", flagged, requireUser(), requireSchool("teacher", "assessment_lead", "school_admin"), async (c) => {
    const r = await db.one("UPDATE follow_up_actions SET completed_at=now(), completion_note=$3 WHERE id=$1 AND school_id=$2 AND completed_at IS NULL RETURNING id", [uuid(c.req.param("id")), sid(c), text((await body(c)).completion_note, "Completion note", { max: 500 })]);
    if (!r) throw notFound();
    return c.json({ ok: true });
  });
}
