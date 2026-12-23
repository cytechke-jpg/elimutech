import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, type AuthUser, requireUser, requireSchool, sid, hasRole, canTeachStream, teacherScope, assertLearnerAccess } from "../authz";
import { body, text, uuid, dateOnly, oneOf, bad, conflict, notFound, forbidden, isUuid } from "../http";
import { parseCsv } from "../csv";
import { sha256 } from "../crypto";
import { validateUpload, scanBytes, newKey } from "../storage";
import { audit } from "../audit";
import type { Db } from "../db";

export const STATES = ["rated", "missing", "not_assessed", "absent"] as const;
const STAFF = ["school_admin", "assessment_lead", "teacher"] as const;

export type JudgementInput = { learner_id: string; outcome_id: string; state: (typeof STATES)[number]; level_code?: string | null; feedback?: string | null; teacher_note?: string | null; evidence_date?: string | null };

/** Level codes allowed for an outcome come from its rubric's scale. A missing rubric means ratings cannot be recorded. */
async function levelsFor(db: Db, outcomeIds: string[]) {
  const rows = await db.q(`SELECT r.outcome_id, l.code FROM cur_rubrics r JOIN rating_levels l ON l.scale_code=r.scale_code WHERE r.outcome_id = ANY($1)`, [outcomeIds]);
  const m = new Map<string, Set<string>>();
  for (const r of rows) (m.get(r.outcome_id) || m.set(r.outcome_id, new Set()).get(r.outcome_id)!).add(r.code);
  return m;
}

async function loadTask(db: Db, u: AuthUser, schoolId: string, taskId: string, write = false) {
  const t = await db.one("SELECT * FROM assessment_tasks WHERE id=$1 AND school_id=$2", [taskId, schoolId]);
  if (!t) throw notFound();
  if (!(await canTeachStream(db, u, schoolId, t.stream_id, t.learning_area_id))) throw notFound();
  if (write && t.status !== "open") throw conflict("This task is closed.");
  return t;
}

/** Validates and writes judgements. Rows never default to a level: a state must be chosen, and only "rated" carries one. */
export async function writeJudgements(db: Db, u: AuthUser, schoolId: string, task: any, rows: JudgementInput[]) {
  const outcomes = new Set((await db.q("SELECT outcome_id FROM task_outcomes WHERE task_id=$1", [task.id])).map((r) => r.outcome_id));
  const learners = new Set((await db.q("SELECT learner_id FROM enrolments WHERE school_id=$1 AND stream_id=$2 AND status='active'", [schoolId, task.stream_id])).map((r) => r.learner_id));
  const levels = await levelsFor(db, [...outcomes]);
  const errors: string[] = [];
  rows.forEach((r, i) => {
    const at = `Row ${i + 1}`;
    if (!learners.has(r.learner_id)) errors.push(`${at}: learner is not in this class.`);
    if (!outcomes.has(r.outcome_id)) errors.push(`${at}: outcome is not part of this task.`);
    if (!STATES.includes(r.state)) errors.push(`${at}: choose a state (rated, missing, not_assessed or absent).`);
    else if (r.state === "rated" && !(r.level_code && levels.get(r.outcome_id)?.has(r.level_code))) errors.push(`${at}: a rated judgement needs a valid level.`);
    else if (r.state !== "rated" && r.level_code) errors.push(`${at}: ${r.state} cannot have a level.`);
  });
  if (errors.length) throw bad(errors.slice(0, 5).join(" "), "invalid_judgements");
  await db.tx(async (t) => {
    for (const r of rows) await t.q(`INSERT INTO judgements (school_id, task_id, learner_id, outcome_id, state, level_code, feedback, teacher_note, evidence_date, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (task_id, learner_id, outcome_id) DO UPDATE SET state=EXCLUDED.state, level_code=EXCLUDED.level_code, feedback=EXCLUDED.feedback, teacher_note=EXCLUDED.teacher_note, evidence_date=EXCLUDED.evidence_date, recorded_by=EXCLUDED.recorded_by, updated_at=now()`,
      [schoolId, task.id, r.learner_id, r.outcome_id, r.state, r.state === "rated" ? r.level_code : null, text(r.feedback, "Feedback", { optional: true, max: 600 }), text(r.teacher_note, "Note", { optional: true, max: 600 }), dateOnly(r.evidence_date, "Evidence date", true), u.id]);
    await audit(t, { actor: u.id, school: schoolId, action: "judgements.recorded", type: "task", id: task.id, detail: { count: rows.length } });
  });
}

export function registerAssessment(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db, store } = d;

  app.post("/api/schools/:sid/tasks", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const stream = uuid(b.stream_id, "stream"), area = uuid(b.learning_area_id, "learning area"), term = uuid(b.term_id, "term");
    if (!(await canTeachStream(db, u, s, stream, area))) throw forbidden("You are not assigned to this class and subject.");
    if (!(await db.one("SELECT 1 AS x FROM terms WHERE id=$1 AND school_id=$2", [term, s]))) throw notFound();
    const outcomeIds: string[] = Array.isArray(b.outcome_ids) ? b.outcome_ids.map((x: unknown) => uuid(x, "outcome")) : [];
    if (!outcomeIds.length) throw bad("Choose at least one learning outcome.");
    const ok = await db.q(`SELECT o.id FROM cur_outcomes o JOIN cur_substrands ss ON ss.id=o.substrand_id JOIN cur_strands st ON st.id=ss.strand_id WHERE st.learning_area_id=$1 AND o.id = ANY($2)`, [area, outcomeIds]);
    if (ok.length !== new Set(outcomeIds).size) throw bad("Every outcome must belong to the chosen learning area.");
    const id = await db.tx(async (t) => {
      const r = await t.one(`INSERT INTO assessment_tasks (school_id, term_id, stream_id, learning_area_id, title, task_type, description, due_on, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [s, term, stream, area, text(b.title, "Title", { max: 150 }), oneOf(b.task_type, ["observation", "project", "practical", "portfolio", "written"] as const, "Task type"), text(b.description, "Description", { optional: true, max: 1000 }), dateOnly(b.due_on, "Due date", true), u.id]);
      for (const o of new Set(outcomeIds)) await t.q("INSERT INTO task_outcomes (task_id, outcome_id) VALUES ($1,$2)", [r.id, o]);
      await audit(t, { actor: u.id, school: s, action: "task.created", type: "task", id: r.id });
      return r.id;
    });
    return c.json({ id }, 201);
  });

  app.get("/api/schools/:sid/tasks", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), scope = await teacherScope(db, u, s);
    const pairs = scope.rows.map((r) => `${r.stream_id}|${r.learning_area_id}`);
    const rows = await db.q(`SELECT t.id, t.title, t.task_type, t.due_on, t.status, t.term_id, st.name AS stream_name, la.name_en AS area_en, la.name_sw AS area_sw,
        (SELECT count(*)::int FROM task_outcomes x WHERE x.task_id=t.id) AS outcomes,
        (SELECT count(*)::int FROM enrolments e WHERE e.stream_id=t.stream_id AND e.status='active') AS learners,
        (SELECT count(*)::int FROM judgements j WHERE j.task_id=t.id) AS recorded
      FROM assessment_tasks t JOIN streams st ON st.id=t.stream_id JOIN cur_learning_areas la ON la.id=t.learning_area_id
      WHERE t.school_id=$1 AND ($2::boolean OR (t.stream_id::text || '|' || t.learning_area_id::text) = ANY($3)) ORDER BY t.created_at DESC LIMIT 200`, [s, scope.all, pairs]);
    return c.json({ tasks: rows.map((r) => ({ ...r, expected: r.outcomes * r.learners, coveragePct: r.outcomes * r.learners ? Math.round((100 * r.recorded) / (r.outcomes * r.learners)) : 0 })) });
  });

  app.get("/api/schools/:sid/tasks/:tid", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), task = await loadTask(db, u, s, uuid(c.req.param("tid")));
    const [outcomes, learners, judgements, files] = await Promise.all([
      db.q(`SELECT o.id, o.code, o.statement_en, o.statement_sw FROM task_outcomes x JOIN cur_outcomes o ON o.id=x.outcome_id WHERE x.task_id=$1 ORDER BY o.code`, [task.id]),
      db.q(`SELECT l.id, l.admission_no, l.first_name, l.last_name FROM enrolments e JOIN learners l ON l.id=e.learner_id WHERE e.stream_id=$1 AND e.status='active' ORDER BY l.last_name, l.first_name`, [task.stream_id]),
      db.q("SELECT learner_id, outcome_id, state, level_code, feedback, teacher_note, evidence_date FROM judgements WHERE task_id=$1", [task.id]),
      db.q("SELECT id, learner_id, original_name, mime, scan_status FROM evidence_files WHERE task_id=$1 ORDER BY created_at", [task.id]),
    ]);
    return c.json({ task, outcomes, learners, judgements, evidence: files });
  });

  app.put("/api/schools/:sid/tasks/:tid/judgements", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), task = await loadTask(db, u, s, uuid(c.req.param("tid")), true);
    const b = await body(c);
    if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > 2000) throw bad("Send between 1 and 2000 rows.");
    const rows: JudgementInput[] = b.rows.map((r: any) => ({ learner_id: String(r.learner_id), outcome_id: String(r.outcome_id), state: r.state, level_code: r.level_code || null, feedback: r.feedback, teacher_note: r.teacher_note, evidence_date: r.evidence_date }));
    if (rows.some((r) => !isUuid(r.learner_id) || !isUuid(r.outcome_id))) throw bad("Invalid learner or outcome id.");
    await writeJudgements(db, u, s, task, rows);
    return c.json({ ok: true, saved: rows.length });
  });

  app.post("/api/schools/:sid/tasks/:tid/close", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, task = await loadTask(db, u, sid(c), uuid(c.req.param("tid")));
    await db.q("UPDATE assessment_tasks SET status='closed' WHERE id=$1", [task.id]);
    return c.json({ ok: true });
  });

  // ---- Judgement CSV: preview, validate every row, flag duplicates, then an explicit commit ----
  app.post("/api/schools/:sid/tasks/:tid/imports/preview", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), task = await loadTask(db, u, s, uuid(c.req.param("tid")), true), b = await body(c);
    let parsed; try { parsed = parseCsv(String(b.csv || "")); } catch (e) { throw bad((e as Error).message); }
    for (const need of ["admission_no", "outcome_code", "state"]) if (!parsed.header.includes(need)) throw bad(`The CSV needs a "${need}" column. Columns found: ${parsed.header.join(", ")}.`);
    const learners = new Map((await db.q(`SELECT l.id, l.admission_no FROM enrolments e JOIN learners l ON l.id=e.learner_id WHERE e.stream_id=$1 AND e.status='active'`, [task.stream_id])).map((r) => [r.admission_no, r.id]));
    const outcomes = new Map((await db.q(`SELECT o.id, o.code FROM task_outcomes x JOIN cur_outcomes o ON o.id=x.outcome_id WHERE x.task_id=$1`, [task.id])).map((r) => [r.code, r.id]));
    const levels = await levelsFor(db, [...outcomes.values()]);
    const existing = new Set((await db.q("SELECT learner_id::text || ':' || outcome_id::text AS k FROM judgements WHERE task_id=$1", [task.id])).map((r) => r.k));
    const seen = new Set<string>();
    const rows = parsed.rows.map((r, i) => {
      const errors: string[] = [];
      const lid = learners.get(r.admission_no), oid = outcomes.get(r.outcome_code);
      if (!lid) errors.push("admission_no is not in this class");
      if (!oid) errors.push("outcome_code is not part of this task");
      const state = r.state.toLowerCase().replace(/[\s-]+/g, "_");
      if (!state) errors.push("state is required (rated, missing, not_assessed or absent). Blank is never treated as zero");
      else if (!STATES.includes(state as any)) errors.push(`state "${r.state}" is not valid`);
      const level = (r.level || "").toUpperCase();
      if (state === "rated" && !(oid && levels.get(oid)?.has(level))) errors.push("a rated row needs a valid level");
      if (state && state !== "rated" && level) errors.push(`${state} cannot have a level`);
      if (r.evidence_date && !/^\d{4}-\d\d-\d\d$/.test(r.evidence_date)) errors.push("evidence_date must be YYYY-MM-DD");
      const key = `${lid}:${oid}`;
      let status: "ok" | "error" | "update" = errors.length ? "error" : "ok", note: string | undefined;
      if (!errors.length) {
        if (seen.has(key)) { status = "error"; errors.push("duplicate of an earlier row in this file"); }
        else if (existing.has(key)) { status = "update"; note = "A judgement already exists and will be replaced when you commit."; }
        seen.add(key);
      }
      return { line: parsed.line[i], admission_no: r.admission_no, outcome_code: r.outcome_code, state, level: level || null, feedback: r.feedback || null, evidence_date: r.evidence_date || null, learner_id: lid, outcome_id: oid, status, errors, note };
    });
    const hash = sha256(JSON.stringify([task.id, rows.map((r) => [r.admission_no, r.outcome_code, r.state, r.level])]));
    const prior = await db.one("SELECT id FROM csv_imports WHERE school_id=$1 AND kind='judgements' AND content_hash=$2 AND status='committed'", [s, hash]);
    const imp = await db.one(`INSERT INTO csv_imports (school_id, kind, content_hash, context, rows, valid_count, error_count, duplicate_of_import, created_by) VALUES ($1,'judgements',$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [s, hash, JSON.stringify({ task_id: task.id }), JSON.stringify(rows), rows.filter((r) => r.status !== "error").length, rows.filter((r) => r.status === "error").length, prior?.id ?? null, u.id]);
    return c.json({ importId: imp.id, rows, summary: { total: rows.length, ok: rows.filter((r) => r.status === "ok").length, willUpdate: rows.filter((r) => r.status === "update").length, errors: rows.filter((r) => r.status === "error").length }, sameFileAlreadyImported: !!prior }, 201);
  });

  app.post("/api/schools/:sid/tasks/:tid/imports/:iid/commit", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), task = await loadTask(db, u, s, uuid(c.req.param("tid")), true), b = await body(c);
    const imp = await db.one("SELECT * FROM csv_imports WHERE id=$1 AND school_id=$2 AND kind='judgements' AND created_by=$3", [uuid(c.req.param("iid")), s, u.id]);
    if (!imp || imp.context.task_id !== task.id) throw notFound();
    if (imp.status !== "previewed") throw conflict("This import was already committed or discarded.");
    if (imp.error_count > 0 && b.skip_errors !== true) throw conflict("Fix the rows with errors, or confirm that they should be skipped.", "has_errors");
    if (imp.duplicate_of_import && b.confirm_duplicate_file !== true) throw conflict("This exact file was imported before. Confirm to import again.", "duplicate_file");
    const rows = (imp.rows as any[]).filter((r) => r.status !== "error");
    await writeJudgements(db, u, s, task, rows.map((r) => ({ learner_id: r.learner_id, outcome_id: r.outcome_id, state: r.state, level_code: r.level, feedback: r.feedback, evidence_date: r.evidence_date })));
    await db.q("UPDATE csv_imports SET status='committed', committed_at=now() WHERE id=$1", [imp.id]);
    return c.json({ ok: true, committed: rows.length, skipped: imp.error_count });
  });

  // ---- Learner evidence (portfolio). Quarantined until scanned; downloads authorised on every request. ----
  app.post("/api/schools/:sid/tasks/:tid/evidence", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), task = await loadTask(db, u, s, uuid(c.req.param("tid")), true);
    const form = await c.req.parseBody();
    const file = form["file"], learnerId = uuid(form["learner_id"], "learner");
    if (!(file instanceof File)) throw bad("Attach a file.");
    await assertLearnerAccess(db, u, s, learnerId);
    if (!(await db.one("SELECT 1 AS x FROM enrolments WHERE learner_id=$1 AND stream_id=$2 AND status='active'", [learnerId, task.stream_id]))) throw bad("That learner is not in this class.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const problem = validateUpload(file.type, bytes);
    if (problem) throw bad(problem, "bad_file");
    const key = newKey(`evidence/${s}`);
    await store.put(key, bytes, file.type);
    const r = await db.one(`INSERT INTO evidence_files (school_id, learner_id, task_id, storage_key, original_name, mime, size_bytes, sha256, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [s, learnerId, task.id, key, text(file.name.replace(/[^\w.\- ]/g, "_"), "File name", { max: 120 }), file.type, bytes.length, sha256(bytes), u.id]);
    // Scanning runs inline here; a real antivirus job can replace scanBytes. Until "clean", the file is not visible to anyone but staff.
    const status = scanBytes(bytes);
    await db.q("UPDATE evidence_files SET scan_status=$2 WHERE id=$1", [r.id, status]);
    if (status === "rejected") { await store.delete(key); await db.q("DELETE FROM evidence_files WHERE id=$1", [r.id]); }
    await audit(db, { actor: u.id, school: s, action: "evidence.uploaded", type: "evidence", id: r.id, detail: { scan: status } });
    if (status === "rejected") throw bad("The file was rejected by the safety scan.", "scan_rejected");
    return c.json({ id: r.id, scan_status: status }, 201);
  });

  app.get("/api/schools/:sid/evidence/:fid", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c);
    const f = await db.one("SELECT * FROM evidence_files WHERE id=$1 AND school_id=$2", [uuid(c.req.param("fid")), s]);
    if (!f) throw notFound();
    await assertLearnerAccess(db, u, s, f.learner_id);
    if (f.scan_status !== "clean") throw forbidden("This file has not passed the safety scan.");
    const obj = await store.get(f.storage_key);
    if (!obj) throw notFound();
    await audit(db, { actor: u.id, school: s, action: "evidence.downloaded", type: "evidence", id: f.id });
    return new Response(obj.body as any, { headers: { "Content-Type": f.mime, "Content-Disposition": `attachment; filename="${f.original_name.replace(/"/g, "")}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  });
}
