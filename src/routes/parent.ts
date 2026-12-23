import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, type C, requireUser, requireSchool, sid, hasRole, guardianLinkWhere, guardianChild, accessibleLearnerIds } from "../authz";
import { body, text, uuid, oneOf, bad, notFound, forbidden } from "../http";
import { buildExplanation, type Snapshot } from "../report-content";

const STAFF = ["school_admin", "assessment_lead", "teacher"] as const;

export function registerParent(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db, store } = d;

  app.get("/api/parent/children", requireUser(), async (c) => {
    const u = c.get("user")!;
    const rows = await db.q(`SELECT l.id, l.first_name, l.last_name, s.id AS school_id, s.name AS school_name, g.name AS grade, st.name AS stream,
        (SELECT count(*)::int FROM report_versions v JOIN reports r ON r.id=v.report_id WHERE r.learner_id=l.id AND v.state='published') AS published_reports
      FROM guardian_links gl JOIN learners l ON l.id=gl.learner_id JOIN schools s ON s.id=gl.school_id
      LEFT JOIN enrolments e ON e.learner_id=l.id AND e.status='active' LEFT JOIN grades g ON g.id=e.grade_id LEFT JOIN streams st ON st.id=e.stream_id
     WHERE ${guardianLinkWhere} ORDER BY l.first_name`, [u.id]);
    return c.json({ children: rows });
  });

  const publishedFor = (learnerId: string) => db.q(`SELECT v.id, v.report_id, v.version_no, v.published_at, v.correction_reason, v.teacher_summary, v.content, t.name AS term, t.starts_on
      FROM report_versions v JOIN reports r ON r.id=v.report_id JOIN terms t ON t.id=r.term_id WHERE r.learner_id=$1 AND v.state='published' ORDER BY t.starts_on DESC`, [learnerId]);

  const lang = (c: C) => (c.req.query("lang") === "sw" ? "sw" : "en") as "en" | "sw";

  async function progress(schoolId: string, rows: any[], language: "en" | "sw", lite: boolean) {
    const settings = (await db.one("SELECT settings FROM schools WHERE id=$1", [schoolId])).settings;
    const timeline = rows.map((r) => ({ reportId: r.report_id, term: r.term, publishedAt: r.published_at, version: r.version_no, corrected: r.version_no > 1, correctionReason: r.correction_reason ?? undefined }));
    const latest = rows[0];
    if (!latest) return { timeline, latest: null, emptyState: { en: "No report has been published yet. Your school will publish it after the teacher's review.", sw: "Bado hakuna ripoti iliyochapishwa. Shule yako itaichapisha baada ya mapitio ya mwalimu." }[language] };
    const ex = await buildExplanation(db, schoolId, latest.content as Snapshot, language);
    const strip = (it: any) => lite ? { outcome: it.outcome, level: it.level, meaning: { levelPlain: it.meaning?.levelPlain }, did: it.did?.map((x: any) => ({ task: x.task, date: x.date, teacherNote: x.teacherNote })), next: it.next } : it;
    const snap = latest.content as Snapshot;
    return {
      timeline, explainEnabled: settings.explain_enabled !== false,
      latest: { reportId: latest.report_id, term: latest.term, publishedAt: latest.published_at, version: latest.version_no, teacherSummary: latest.teacher_summary,
        strengths: ex.strengths.map(strip), toPractise: ex.toPractise.map(strip),
        // These are kept apart from performance: no evidence is not low performance.
        notYetEvidenced: ex.notYetEvidenced.map((n: any) => ({ outcome: n.outcome, learningArea: n.learningArea, reasons: [...new Set(n.why)] })),
        counts: snap.counts, limits: ex.limits, evidenceRange: ex.evidenceRange, evidenceCount: ex.evidenceCount, caution: ex.caution,
        competencies: lite ? undefined : [...new Set([...ex.strengths, ...ex.toPractise].flatMap((x: any) => x.competencies))] },
      lite,
    };
  }

  app.get("/api/parent/children/:lid/progress", requireUser(), async (c) => {
    const u = c.get("user")!, ch = await guardianChild(db, u.id, uuid(c.req.param("lid")));
    if (!ch) throw notFound();
    return c.json({ child: { id: ch.id, firstName: ch.first_name, lastName: ch.last_name }, ...(await progress(ch.school_id, await publishedFor(ch.id), lang(c), c.req.query("lite") === "1")) });
  });

  // "Explain this report": deterministic, school-reviewed wording, no AI provider involved.
  app.get("/api/parent/children/:lid/reports/:rid/explain", requireUser(), async (c) => {
    const u = c.get("user")!, ch = await guardianChild(db, u.id, uuid(c.req.param("lid")));
    if (!ch) throw notFound();
    const school = await db.one("SELECT settings FROM schools WHERE id=$1", [ch.school_id]);
    if (school.settings.explain_enabled === false) throw forbidden("This school has not turned on report explanations.", "explain_disabled");
    const v = (await publishedFor(ch.id)).find((r) => r.report_id === c.req.param("rid"));
    if (!v) throw notFound();
    return c.json({ explanation: await buildExplanation(db, ch.school_id, v.content as Snapshot, lang(c)), teacherSummary: v.teacher_summary, version: v.version_no });
  });

  // Evidence attachment: only files that are clean AND part of the published snapshot the guardian can already see.
  app.get("/api/parent/children/:lid/evidence/:fid", requireUser(), async (c) => {
    const u = c.get("user")!, ch = await guardianChild(db, u.id, uuid(c.req.param("lid"))), fid = uuid(c.req.param("fid"));
    if (!ch) throw notFound();
    const visible = (await publishedFor(ch.id)).some((v) => (v.content as Snapshot).items.some((i) => i.entries.some((e) => e.evidence_file_ids.includes(fid))));
    const f = visible && (await db.one("SELECT * FROM evidence_files WHERE id=$1 AND learner_id=$2 AND scan_status='clean'", [fid, ch.id]));
    if (!f) throw notFound();
    const obj = await store.get(f.storage_key);
    if (!obj) throw notFound();
    return new Response(obj.body as any, { headers: { "Content-Type": f.mime, "Content-Disposition": `attachment; filename="${f.original_name.replace(/"/g, "")}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  });

  app.get("/api/learner/me/progress", requireUser(), async (c) => {
    const u = c.get("user")!;
    const l = await db.one(`SELECT l.id, l.school_id FROM learners l JOIN school_memberships m ON m.user_id=l.user_id AND m.school_id=l.school_id AND m.role='learner' AND m.status='active' JOIN schools s ON s.id=l.school_id
      WHERE l.user_id=$1 AND (s.settings->>'learner_access')::boolean IS TRUE`, [u.id]);
    if (!l) throw notFound();
    const rows = (await publishedFor(l.id)).filter((r) => r.release_to_learner !== false);
    const released = await db.q("SELECT v.report_id FROM report_versions v JOIN reports r ON r.id=v.report_id WHERE r.learner_id=$1 AND v.state='published' AND v.release_to_learner", [l.id]);
    const ok = new Set(released.map((r) => r.report_id));
    return c.json(await progress(l.school_id, rows.filter((r) => ok.has(r.report_id)), lang(c), false));
  });

  app.put("/api/parent/preferences", requireUser(), async (c) => {
    const u = c.get("user")!, b = await body(c), school = uuid(b.school_id, "school");
    if (!u.memberships.some((m) => m.school_id === school && m.role === "guardian")) throw notFound();
    await db.q(`INSERT INTO guardian_preferences (user_id, school_id, digest_enabled, channel) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, school_id) DO UPDATE SET digest_enabled=EXCLUDED.digest_enabled, channel=EXCLUDED.channel`,
      [u.id, school, b.digest_enabled === true, oneOf(b.channel ?? "email", ["email", "sms"] as const, "Channel")]);
    return c.json({ ok: true });
  });
  app.get("/api/parent/preferences", requireUser(), async (c) => c.json({ preferences: await db.q("SELECT school_id, digest_enabled, channel FROM guardian_preferences WHERE user_id=$1", [c.get("user")!.id]) }));

  // ---- Messages: a thread belongs to one learner. Participants are that learner's verified guardians and staff who may access the learner. ----
  async function threadAccess(u: any, threadId: string) {
    const t = await db.one("SELECT * FROM message_threads WHERE id=$1", [threadId]);
    if (!t) throw notFound();
    if (await guardianChild(db, u.id, t.learner_id)) return { t, as: "guardian" as const };
    if (hasRole(u, t.school_id, ...STAFF)) { const ids = await accessibleLearnerIds(db, u, t.school_id); if (ids === "all" || ids.includes(t.learner_id)) return { t, as: "staff" as const }; }
    throw notFound();
  }
  app.post("/api/threads", requireUser(), async (c) => {
    const u = c.get("user")!, b = await body(c), learner = uuid(b.learner_id, "learner");
    const ch = await guardianChild(db, u.id, learner);
    if (!ch) throw notFound();
    const t = await db.tx(async (tx) => {
      const th = await tx.one("INSERT INTO message_threads (school_id, learner_id, subject, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [ch.school_id, learner, text(b.subject, "Subject", { max: 120 }), u.id]);
      await tx.q("INSERT INTO messages (thread_id, sender_user_id, body) VALUES ($1,$2,$3)", [th.id, u.id, text(b.body, "Message", { max: 2000 })]);
      return th;
    });
    return c.json({ id: t.id }, 201);
  });
  app.get("/api/threads", requireUser(), async (c) => {
    const u = c.get("user")!, mine: any[] = [];
    const kids = await db.q(`SELECT gl.learner_id FROM guardian_links gl WHERE ${guardianLinkWhere}`, [u.id]);
    if (kids.length) mine.push(...(await db.q(`SELECT t.id, t.subject, t.created_at, l.first_name, (SELECT max(created_at) FROM messages m WHERE m.thread_id=t.id) AS last_at FROM message_threads t JOIN learners l ON l.id=t.learner_id WHERE t.learner_id = ANY($1) ORDER BY last_at DESC`, [kids.map((k) => k.learner_id)])));
    for (const schoolId of new Set(u.memberships.filter((m) => (STAFF as readonly string[]).includes(m.role)).map((m) => m.school_id))) {
      const ids = await accessibleLearnerIds(db, u, schoolId);
      mine.push(...(await db.q(`SELECT t.id, t.subject, t.created_at, l.first_name, l.last_name, (SELECT max(created_at) FROM messages m WHERE m.thread_id=t.id) AS last_at FROM message_threads t JOIN learners l ON l.id=t.learner_id WHERE t.school_id=$1 AND ($2::uuid[] IS NULL OR t.learner_id = ANY($2)) ORDER BY last_at DESC LIMIT 100`, [schoolId, ids === "all" ? null : ids])));
    }
    return c.json({ threads: [...new Map(mine.map((t) => [t.id, t])).values()] });
  });
  app.get("/api/threads/:id", requireUser(), async (c) => {
    const { t } = await threadAccess(c.get("user")!, uuid(c.req.param("id")));
    return c.json({ thread: { id: t.id, subject: t.subject }, messages: await db.q("SELECT m.id, m.body, m.created_at, u.name AS sender, m.sender_user_id FROM messages m JOIN users u ON u.id=m.sender_user_id WHERE m.thread_id=$1 ORDER BY m.created_at", [t.id]) });
  });
  app.post("/api/threads/:id/messages", requireUser(), async (c) => {
    const u = c.get("user")!, { t } = await threadAccess(u, uuid(c.req.param("id")));
    const r = await db.one("INSERT INTO messages (thread_id, sender_user_id, body) VALUES ($1,$2,$3) RETURNING id", [t.id, u.id, text((await body(c)).body, "Message", { max: 2000 })]);
    return c.json({ id: r.id }, 201);
  });
}
