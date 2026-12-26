import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, type C, requireUser, requireSchool, sid, hasRole, canTeachStream, teacherScope, accessibleLearnerIds, assertLearnerAccess, guardianChild } from "../authz";
import { body, text, uuid, dateOnly, oneOf, bad, conflict, notFound, forbidden, isUuid } from "../http";
import { validateUpload, scanBytes, newKey } from "../storage";
import { sha256 } from "../crypto";
import { audit } from "../audit";
import { normaliseEmail } from "../config";
import { buildReportForm } from "../report-form";
import { renderReportPdf } from "../report-pdf";
import { registerCampus } from "./campus";
import { STAGES, PATHWAYS, HOME_HABITS, CAUTION, LEVEL_MEANING, SOURCES } from "../pathways-content";

const STAFF = ["school_admin", "assessment_lead", "teacher"] as const;
const LEADS = ["school_admin", "assessment_lead"] as const;
const ADMINS = ["school_admin"] as const;
const KINDS = ["opener", "cat", "midterm", "endterm", "mock", "other"] as const;

export const PRESETS: Record<string, { note: string; bands: { level_code: string; category: string; min_pct: number; points: number }[] }> = {
  four_level_example: {
    note: "Example thresholds supplied by ElimuTecH for demonstration only. They are NOT official. Replace them with your school's own policy.",
    bands: [["EE", 75, 4], ["ME", 50, 3], ["AE", 25, 2], ["BE", 0, 1]].map(([l, m, p]) => ({ level_code: l as string, category: l as string, min_pct: m as number, points: p as number })),
  },
  eight_level_reported: {
    note: "Eight-level bands as reported by news explainers of the 2026 KJSEA (switchmedia.africa, thekenyatimes.com). Not checked against KNEC regulations. They describe national KJSEA reporting and may not apply to a school's own exams. Confirm with KNEC before use.",
    bands: [["EE1", 90, 8], ["EE2", 75, 7], ["ME1", 58, 6], ["ME2", 41, 5], ["AE1", 31, 4], ["AE2", 21, 3], ["BE1", 11, 2], ["BE2", 0, 1]].map(([l, m, p]) => ({ level_code: l as string, category: (l as string).slice(0, 2), min_pct: m as number, points: p as number })),
  },
};
const MARK_LABEL: Record<string, { en: string; sw: string }> = {
  absent: { en: "Absent on the day. No score recorded; this is not a low mark.", sw: "Hakuwepo siku hiyo. Hakuna alama iliyorekodiwa; hii si alama ya chini." },
  not_sat: { en: "Did not sit this exam. No score recorded.", sw: "Hakufanya mtihani huu. Hakuna alama iliyorekodiwa." },
  missing: { en: "No score has been recorded yet. This is not a low mark.", sw: "Bado hakuna alama iliyorekodiwa. Hii si alama ya chini." },
};
const toCents = (v: unknown, what: string) => { const n = Number(v); if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) throw bad(`${what} must be a positive amount in KES.`); return Math.round(n * 100); };
const lang = (c: C) => (c.req.query("lang") === "sw" ? "sw" : "en") as "en" | "sw";
const todayStr = () => new Date().toISOString().slice(0, 10);

export function registerSchoolLife(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db, store } = d;

  /* ---------- who is looking: a guardian of one child, or the learner themself ---------- */
  type Ctx = { learnerId: string; schoolId: string; streamId: string | null; gradeCode: string | null; viewer: "guardian" | "learner"; firstName: string };
  const enrol = async (learnerId: string) => db.one("SELECT e.stream_id, g.grade_code FROM enrolments e JOIN grades g ON g.id=e.grade_id JOIN academic_years ay ON ay.id=e.academic_year_id WHERE e.learner_id=$1 AND e.status='active' ORDER BY ay.starts_on DESC LIMIT 1", [learnerId]);
  const guardianCtx = async (c: C): Promise<Ctx> => {
    const u = c.get("user")!, child = await guardianChild(db, u.id, uuid(c.req.param("lid"), "child"));
    if (!child) throw notFound();
    const e = await enrol(child.id);
    return { learnerId: child.id, schoolId: child.school_id, streamId: e?.stream_id ?? null, gradeCode: e?.grade_code ?? null, viewer: "guardian", firstName: child.first_name };
  };
  const learnerCtx = async (c: C): Promise<Ctx> => {
    const u = c.get("user")!;
    const l = await db.one(`SELECT l.id, l.school_id, l.first_name FROM learners l JOIN school_memberships m ON m.user_id=l.user_id AND m.school_id=l.school_id AND m.role='learner' AND m.status='active' JOIN schools s ON s.id=l.school_id
      WHERE l.user_id=$1 AND (s.settings->>'learner_access')::boolean IS TRUE`, [u.id]);
    if (!l) throw notFound();
    const e = await enrol(l.id);
    return { learnerId: l.id, schoolId: l.school_id, streamId: e?.stream_id ?? null, gradeCode: e?.grade_code ?? null, viewer: "learner", firstName: l.first_name };
  };
  // Admin switches (school_features). A missing row means the module is on.
  const MODULE_OF: [string, string][] = [["/report-form.pdf", "exams"], ["/exams", "exams"], ["/materials", "materials"], ["/timetable", "timetable"], ["/attendance", "attendance"], ["/notices", "notices"], ["/pathways", "pathways"], ["/fees", "fees"], ["/letters", "letters"], ["/report-form", "exams"], ["/ask", "assistant"], ["/boarding", "boarding"], ["/clubs", "clubs"], ["/portfolio", "portfolio"], ["/clearance", "clearance"], ["/seating", "seating"]];
  const audienceOf = (x: Ctx) => (x.viewer === "guardian" ? "parent" : "learner");
  const moduleMap = async (x: Ctx) => {
    const m: Record<string, boolean> = Object.fromEntries(["progress", "exams", "materials", "timetable", "attendance", "notices", "pathways", "fees", "letters", "assistant", "boarding", "clubs", "portfolio", "clearance", "seating"].map((k) => [k, true]));
    for (const r of await db.q("SELECT module, enabled FROM school_features WHERE school_id=$1 AND audience=$2", [x.schoolId, audienceOf(x)])) m[r.module] = r.enabled;
    return m;
  };
  const gate = async (suffix: string, x: Ctx) => {
    const mod = MODULE_OF.find(([k]) => suffix === k || suffix.startsWith(k + "/"))?.[1];
    if (mod && !(await moduleMap(x))[mod]) throw forbidden("Your school has switched this section off.", "module_off");
  };
  const both = (suffix: string, fn: (c: C, x: Ctx) => Promise<Response>, opts: { guardianOnly?: boolean } = {}) => {
    app.get(`/api/parent/children/:lid${suffix}`, requireUser(), async (c) => { const x = await guardianCtx(c); await gate(suffix, x); return fn(c, x); });
    if (!opts.guardianOnly) app.get(`/api/learner/me${suffix}`, requireUser(), async (c) => { const x = await learnerCtx(c); await gate(suffix, x); return fn(c, x); });
  };

  /* ================= grading schemes ================= */
  const loadBands = (schemeId: string) => db.q("SELECT level_code, category, min_pct::float AS min_pct, points FROM grading_bands WHERE scheme_id=$1 ORDER BY min_pct DESC", [schemeId]);
  const gradeOf = (bands: any[], pct: number) => bands.find((b) => pct + 1e-9 >= b.min_pct) ?? bands[bands.length - 1];

  app.get("/api/schools/:sid/grading-schemes", requireUser(), requireSchool(...STAFF), async (c) => {
    const schemes = await db.q("SELECT id, name, preset, source_note, is_default FROM grading_schemes WHERE school_id=$1 ORDER BY created_at", [sid(c)]);
    for (const s of schemes) s.bands = await loadBands(s.id);
    return c.json({ schemes, presets: Object.entries(PRESETS).map(([key, v]) => ({ key, note: v.note, bands: v.bands })) });
  });
  app.post("/api/schools/:sid/grading-schemes", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const name = text(b.name, "Name", { max: 80 })!;
    let bands: any[], note: string, preset: string | null = null;
    if (b.preset) { preset = oneOf(b.preset, Object.keys(PRESETS) as any, "Preset") as string; bands = PRESETS[preset].bands; note = PRESETS[preset].note; }
    else {
      if (!Array.isArray(b.bands) || b.bands.length < 2 || b.bands.length > 12) throw bad("Give between 2 and 12 bands.");
      bands = b.bands.map((x: any) => ({ level_code: text(x.level_code, "Level code", { max: 6 })!, category: oneOf(x.category, ["EE", "ME", "AE", "BE"] as const, "Category"), min_pct: Number(x.min_pct), points: Number(x.points) }));
      note = text(b.source_note, "Source note", { optional: true, max: 300 }) ?? "School-defined thresholds.";
    }
    if (!bands.some((x) => x.min_pct === 0)) throw bad("One band must start at 0%, so every score gets a level.");
    if (new Set(bands.map((x) => x.min_pct)).size !== bands.length || bands.some((x) => !(x.min_pct >= 0 && x.min_pct <= 100) || !Number.isInteger(x.points))) throw bad("Bands need distinct starting percentages between 0 and 100 and whole-number points.");
    const id = await db.tx(async (t) => {
      const makeDefault = b.make_default === true || !(await t.one("SELECT 1 AS x FROM grading_schemes WHERE school_id=$1", [s]));
      if (makeDefault) await t.q("UPDATE grading_schemes SET is_default=false WHERE school_id=$1", [s]);
      const r = await t.one("INSERT INTO grading_schemes (school_id, name, preset, source_note, is_default, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, name, preset, note, makeDefault, u.id]);
      for (const x of bands) await t.q("INSERT INTO grading_bands (scheme_id, level_code, category, min_pct, points) VALUES ($1,$2,$3,$4,$5)", [r.id, x.level_code, x.category, x.min_pct, x.points]);
      await audit(t, { actor: u.id, school: s, action: "grading_scheme.created", type: "grading_scheme", id: r.id, detail: { preset } });
      return r.id;
    }).catch((e) => { if (e?.code === "23505") throw conflict("A scheme with that name already exists."); throw e; });
    return c.json({ id }, 201);
  });
  app.post("/api/schools/:sid/grading-schemes/:id/default", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), id = uuid(c.req.param("id"));
    if (!(await db.one("SELECT 1 AS x FROM grading_schemes WHERE id=$1 AND school_id=$2", [id, s]))) throw notFound();
    await db.tx(async (t) => { await t.q("UPDATE grading_schemes SET is_default=false WHERE school_id=$1", [s]); await t.q("UPDATE grading_schemes SET is_default=true WHERE id=$1", [id]); });
    return c.json({ ok: true });
  });

  /* ================= exams and marks ================= */
  const loadExam = async (u: any, s: string, id: string, write = false) => {
    const e = await db.one("SELECT * FROM exams WHERE id=$1 AND school_id=$2", [id, s]);
    if (!e) throw notFound();
    if (!(await canTeachStream(db, u, s, e.stream_id, write ? e.learning_area_id : undefined))) throw notFound();
    return e;
  };
  app.post("/api/schools/:sid/exams", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const stream = uuid(b.stream_id, "class"), area = uuid(b.learning_area_id, "subject"), term = uuid(b.term_id, "term");
    if (!(await canTeachStream(db, u, s, stream, area))) throw forbidden("You are not assigned to this class and subject.");
    if (!(await db.one("SELECT 1 AS x FROM terms WHERE id=$1 AND school_id=$2", [term, s]))) throw notFound();
    const scheme = b.scheme_id ? await db.one("SELECT id FROM grading_schemes WHERE id=$1 AND school_id=$2", [uuid(b.scheme_id), s]) : await db.one("SELECT id FROM grading_schemes WHERE school_id=$1 AND is_default", [s]);
    if (!scheme) throw conflict("Your school has not chosen a grading scheme yet. Ask the school administrator to set one in Settings.", "no_scheme");
    const outOf = Number(b.out_of); if (!(outOf > 0 && outOf <= 1000)) throw bad("Total marks must be between 1 and 1000.");
    const r = await db.one(`INSERT INTO exams (school_id, term_id, stream_id, learning_area_id, scheme_id, title, kind, exam_date, out_of, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [s, term, stream, area, scheme.id, text(b.title, "Title", { max: 120 }), oneOf(b.kind, KINDS, "Exam type"), dateOnly(b.exam_date, "Date", true), outOf, u.id]);
    await audit(db, { actor: u.id, school: s, action: "exam.created", type: "exam", id: r.id });
    return c.json({ id: r.id }, 201);
  });
  app.get("/api/schools/:sid/exams", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), scope = await teacherScope(db, u, s), pairs = scope.rows.map((r) => `${r.stream_id}|${r.learning_area_id}`);
    const rows = await db.q(`SELECT e.id, e.title, e.kind, e.exam_date, e.out_of::float AS out_of, e.status, st.name AS stream_name, la.name_en AS area_en, la.name_sw AS area_sw, t.name AS term_name,
        (SELECT count(*)::int FROM exam_marks m WHERE m.exam_id=e.id) AS entered, (SELECT count(*)::int FROM enrolments en WHERE en.stream_id=e.stream_id AND en.status='active') AS learners
      FROM exams e JOIN streams st ON st.id=e.stream_id JOIN cur_learning_areas la ON la.id=e.learning_area_id JOIN terms t ON t.id=e.term_id
      WHERE e.school_id=$1 AND ($2::boolean OR (e.stream_id::text || '|' || e.learning_area_id::text) = ANY($3)) ORDER BY e.created_at DESC LIMIT 200`, [s, scope.all, pairs]);
    return c.json({ exams: rows });
  });
  app.get("/api/schools/:sid/exams/:eid", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), e = await loadExam(u, s, uuid(c.req.param("eid")));
    const [learners, marks, bands] = await Promise.all([
      db.q("SELECT l.id, l.admission_no, l.first_name, l.last_name FROM enrolments en JOIN learners l ON l.id=en.learner_id WHERE en.stream_id=$1 AND en.status='active' ORDER BY l.last_name, l.first_name", [e.stream_id]),
      db.q("SELECT learner_id, state, score::float AS score, remark, graded_level, graded_points, graded_pct::float AS graded_pct FROM exam_marks WHERE exam_id=$1", [e.id]),
      loadBands(e.scheme_id),
    ]);
    const scored = marks.filter((m) => m.state === "scored"), dist: Record<string, number> = {};
    for (const m of scored) { const g = gradeOf(bands, (m.score / Number(e.out_of)) * 100).level_code; dist[g] = (dist[g] || 0) + 1; }
    // Aggregate only: the app never lists learners ranked against each other.
    const summary = scored.length ? { count: scored.length, mean_pct: Math.round((scored.reduce((a, m) => a + m.score, 0) / scored.length / Number(e.out_of)) * 1000) / 10, by_level: dist } : null;
    return c.json({ exam: { ...e, out_of: Number(e.out_of) }, learners, marks, bands, summary });
  });
  app.put("/api/schools/:sid/exams/:eid/marks", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), e = await loadExam(u, s, uuid(c.req.param("eid")), true), b = await body(c);
    if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > 500) throw bad("Send between 1 and 500 rows.");
    const reason = text(b.reason, "Reason", { optional: e.status !== "published", min: 10, max: 300 });
    const inClass = new Set((await db.q("SELECT learner_id FROM enrolments WHERE stream_id=$1 AND status='active'", [e.stream_id])).map((r) => r.learner_id));
    const bands = e.status === "published" ? await loadBands(e.scheme_id) : [];
    await db.tx(async (t) => {
      for (const r of b.rows) {
        const lid = uuid(r.learner_id, "learner"); if (!inClass.has(lid)) throw bad("A learner in these marks is not in this class.");
        const state = oneOf(r.state, ["scored", "absent", "not_sat", "missing"] as const, "State");
        const score = state === "scored" ? Number(r.score) : null;
        if (state === "scored" && !(Number.isFinite(score!) && score! >= 0 && score! <= Number(e.out_of))) throw bad(`A score must be between 0 and ${e.out_of}.`);
        const old = await t.one("SELECT state, score::float AS score FROM exam_marks WHERE exam_id=$1 AND learner_id=$2", [e.id, lid]);
        let g: any = { level: null, category: null, points: null, pct: null };
        if (e.status === "published" && state === "scored") { const pct = (score! / Number(e.out_of)) * 100, band = gradeOf(bands, pct); g = { level: band.level_code, category: band.category, points: band.points, pct: Math.round(pct * 100) / 100 }; }
        await t.q(`INSERT INTO exam_marks (exam_id, learner_id, state, score, remark, graded_level, graded_category, graded_points, graded_pct, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
          ON CONFLICT (exam_id, learner_id) DO UPDATE SET state=$3, score=$4, remark=$5, graded_level=$6, graded_category=$7, graded_points=$8, graded_pct=$9, updated_by=$10, updated_at=now()`,
          [e.id, lid, state, score, text(r.remark, "Remark", { optional: true, max: 400 }), g.level, g.category, g.points, g.pct, u.id]);
        if (old && (old.state !== state || old.score !== score)) await t.q("INSERT INTO exam_mark_changes (exam_id, learner_id, old_state, old_score, new_state, new_score, reason, changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [e.id, lid, old.state, old.score, state, score, reason, u.id]);
      }
      await audit(t, { actor: u.id, school: s, action: e.status === "published" ? "exam.marks_corrected" : "exam.marks_saved", type: "exam", id: e.id, detail: { rows: b.rows.length, reason } });
    });
    return c.json({ ok: true, saved: b.rows.length });
  });
  app.post("/api/schools/:sid/exams/:eid/publish", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), e = await loadExam(u, s, uuid(c.req.param("eid")), true);
    if (e.status === "published") throw conflict("These results are already published.");
    const bands = await loadBands(e.scheme_id);
    await db.tx(async (t) => {
      if (!(await t.one("SELECT 1 AS x FROM exam_marks WHERE exam_id=$1 AND state='scored'", [e.id]))) throw conflict("Enter at least one score before publishing.");
      // Every learner in the class gets an explicit row: no score is shown as "missing", never as zero.
      await t.q(`INSERT INTO exam_marks (exam_id, learner_id, state, updated_by) SELECT $1, en.learner_id, 'missing', $2 FROM enrolments en WHERE en.stream_id=$3 AND en.status='active' ON CONFLICT DO NOTHING`, [e.id, u.id, e.stream_id]);
      for (const m of await t.q("SELECT learner_id, score::float AS score FROM exam_marks WHERE exam_id=$1 AND state='scored'", [e.id])) {
        const pct = (m.score / Number(e.out_of)) * 100, band = gradeOf(bands, pct);
        await t.q("UPDATE exam_marks SET graded_level=$3, graded_category=$4, graded_points=$5, graded_pct=$6 WHERE exam_id=$1 AND learner_id=$2", [e.id, m.learner_id, band.level_code, band.category, band.points, Math.round(pct * 100) / 100]);
      }
      await t.q("UPDATE exams SET status='published', published_by=$2, published_at=now() WHERE id=$1", [e.id, u.id]);
      await audit(t, { actor: u.id, school: s, action: "exam.published", type: "exam", id: e.id });
    });
    return c.json({ ok: true });
  });

  const examsFor = async (x: Ctx, l: "en" | "sw") => {
    const rows = await db.q(`SELECT e.id, e.title, e.kind, e.exam_date, e.out_of::float AS out_of, t.name AS term, la.name_en AS area_en, la.name_sw AS area_sw, la.code AS area_code,
        COALESCE(m.state,'missing') AS state, m.score::float AS score, m.remark, m.graded_level, m.graded_category, m.graded_points, m.graded_pct::float AS pct
      FROM exams e JOIN terms t ON t.id=e.term_id JOIN cur_learning_areas la ON la.id=e.learning_area_id LEFT JOIN exam_marks m ON m.exam_id=e.id AND m.learner_id=$1
      WHERE e.school_id=$2 AND e.status='published' AND (e.stream_id=$3 OR m.learner_id IS NOT NULL) ORDER BY e.exam_date NULLS LAST, e.created_at`, [x.learnerId, x.schoolId, x.streamId]);
    return rows.map((r) => ({ id: r.id, title: r.title, kind: r.kind, date: r.exam_date, term: r.term, subject: { en: r.area_en, sw: r.area_sw }, outOf: r.out_of, state: r.state, score: r.score, pct: r.pct, level: r.graded_level, category: r.graded_category, points: r.graded_points, remark: r.remark,
      meaning: r.state === "scored" ? LEVEL_MEANING[r.graded_category]?.[l] ?? null : MARK_LABEL[r.state]?.[l] ?? MARK_LABEL.missing[l] }));
  };
  both("/exams", async (c, x) => c.json({ exams: await examsFor(x, lang(c)), limits: lang(c) === "sw" ? "Haya ni matokeo ya mitihani ya shule yenyewe. Si matokeo ya kitaifa, na hayatabiri njia ya baadaye." : "These are the school's own exam results. They are not national assessment results and do not predict a future pathway." }));

  /* ================= class materials: notes and assignments ================= */
  const loadMaterial = async (u: any, s: string, id: string, write = false) => {
    const m = await db.one("SELECT * FROM materials WHERE id=$1 AND school_id=$2", [id, s]);
    if (!m) throw notFound();
    if (!(await canTeachStream(db, u, s, m.stream_id, write ? m.learning_area_id : undefined))) throw notFound();
    return m;
  };
  app.post("/api/schools/:sid/materials", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    const stream = uuid(b.stream_id, "class"), area = uuid(b.learning_area_id, "subject");
    if (!(await canTeachStream(db, u, s, stream, area))) throw forbidden("You are not assigned to this class and subject.");
    const kind = oneOf(b.kind, ["note", "assignment"] as const, "Type");
    const r = await db.one(`INSERT INTO materials (school_id, stream_id, learning_area_id, kind, title, body, due_on, max_score, outcome_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [s, stream, area, kind, text(b.title, "Title", { max: 150 }), text(b.body, "Instructions or notes", { optional: true, max: 8000 }) ?? "", kind === "assignment" ? dateOnly(b.due_on, "Due date", true) : null, kind === "assignment" && b.max_score ? Number(b.max_score) : null, b.outcome_id ? uuid(b.outcome_id) : null, u.id]);
    await audit(db, { actor: u.id, school: s, action: "material.created", type: "material", id: r.id, detail: { kind } });
    return c.json({ id: r.id }, 201);
  });
  app.post("/api/schools/:sid/materials/:mid/files", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), m = await loadMaterial(u, s, uuid(c.req.param("mid")), true);
    const file = (await c.req.parseBody())["file"];
    if (!(file instanceof File)) throw bad("Attach a file.");
    const bytes = new Uint8Array(await file.arrayBuffer()), problem = validateUpload(file.type, bytes);
    if (problem) throw bad(problem, "bad_file");
    const key = newKey(`materials/${s}`), status = scanBytes(bytes);
    if (status === "rejected") throw bad("This file did not pass the safety scan and was not saved.", "file_rejected");
    await store.put(key, bytes, file.type);
    const r = await db.one(`INSERT INTO material_files (material_id, school_id, storage_key, original_name, mime, size_bytes, sha256, scan_status, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'clean',$8) RETURNING id`, [m.id, s, key, file.name.slice(0, 120), file.type, bytes.length, sha256(bytes), u.id]);
    await audit(db, { actor: u.id, school: s, action: "material.file_added", type: "material", id: m.id });
    return c.json({ id: r.id }, 201);
  });
  for (const [act, to] of [["publish", "published"], ["archive", "archived"]] as const) app.post(`/api/schools/:sid/materials/:mid/${act}`, requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), m = await loadMaterial(u, s, uuid(c.req.param("mid")), true);
    await db.q("UPDATE materials SET status=$2, published_at=CASE WHEN $2='published' THEN COALESCE(published_at, now()) ELSE published_at END WHERE id=$1", [m.id, to]);
    await audit(db, { actor: u.id, school: s, action: `material.${act}`, type: "material", id: m.id });
    return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/materials", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), scope = await teacherScope(db, u, s), pairs = scope.rows.map((r) => `${r.stream_id}|${r.learning_area_id}`);
    return c.json({ materials: await db.q(`SELECT m.id, m.kind, m.title, m.status, m.due_on, m.created_at, st.name AS stream_name, la.name_en AS area_en, la.name_sw AS area_sw,
        (SELECT count(*)::int FROM submissions x WHERE x.material_id=m.id) AS submissions, (SELECT count(*)::int FROM enrolments en WHERE en.stream_id=m.stream_id AND en.status='active') AS learners
      FROM materials m JOIN streams st ON st.id=m.stream_id JOIN cur_learning_areas la ON la.id=m.learning_area_id
      WHERE m.school_id=$1 AND m.status <> 'archived' AND ($2::boolean OR (m.stream_id::text || '|' || m.learning_area_id::text) = ANY($3)) ORDER BY m.created_at DESC LIMIT 200`, [s, scope.all, pairs]) });
  });
  app.get("/api/schools/:sid/materials/:mid", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), m = await loadMaterial(u, s, uuid(c.req.param("mid")));
    const [files, learners, subs] = await Promise.all([
      db.q("SELECT id, original_name, mime FROM material_files WHERE material_id=$1 AND scan_status='clean' ORDER BY created_at", [m.id]),
      db.q("SELECT l.id, l.first_name, l.last_name FROM enrolments en JOIN learners l ON l.id=en.learner_id WHERE en.stream_id=$1 AND en.status='active' ORDER BY l.last_name, l.first_name", [m.stream_id]),
      db.q("SELECT id, learner_id, body, original_name, scan_status, submitted_at, status, score::float AS score, feedback FROM submissions WHERE material_id=$1", [m.id]),
    ]);
    return c.json({ material: { ...m, max_score: m.max_score === null ? null : Number(m.max_score) }, files, learners, submissions: subs });
  });
  app.post("/api/schools/:sid/materials/:mid/submissions/:subid/return", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), m = await loadMaterial(u, s, uuid(c.req.param("mid")), true), b = await body(c);
    const score = b.score === undefined || b.score === null || b.score === "" ? null : Number(b.score);
    if (score !== null && !(score >= 0 && (m.max_score === null || score <= Number(m.max_score)))) throw bad(`Score must be between 0 and ${m.max_score ?? "the maximum"}.`);
    const r = await db.one("UPDATE submissions SET status='returned', score=$3, feedback=$4, returned_by=$5, returned_at=now() WHERE id=$1 AND material_id=$2 RETURNING id", [uuid(c.req.param("subid")), m.id, score, text(b.feedback, "Feedback", { optional: true, max: 800 }), u.id]);
    if (!r) throw notFound();
    await audit(db, { actor: u.id, school: s, action: "submission.returned", type: "submission", id: r.id });
    return c.json({ ok: true });
  });
  // File access is authorised on every request: staff of that class, a verified guardian of a learner in the class, or a learner in the class.
  app.get("/api/material-files/:fid", requireUser(), async (c) => {
    const u = c.get("user")!, f = await db.one(`SELECT f.*, m.stream_id, m.learning_area_id, m.status FROM material_files f JOIN materials m ON m.id=f.material_id WHERE f.id=$1 AND f.scan_status='clean'`, [uuid(c.req.param("fid"))]);
    if (!f) throw notFound();
    let allowed = await canTeachStream(db, u, f.school_id, f.stream_id);
    if (!allowed && f.status === "published") {
      allowed = !!(await db.one(`SELECT 1 AS x FROM enrolments en JOIN guardian_links gl ON gl.learner_id=en.learner_id WHERE en.stream_id=$2 AND en.status='active' AND ${(await import("../authz")).guardianLinkWhere}`, [u.id, f.stream_id]))
        || !!(await db.one(`SELECT 1 AS x FROM learners l JOIN enrolments en ON en.learner_id=l.id AND en.status='active' JOIN school_memberships m ON m.user_id=l.user_id AND m.school_id=l.school_id AND m.role='learner' AND m.status='active' JOIN schools sc ON sc.id=l.school_id
            WHERE l.user_id=$1 AND en.stream_id=$2 AND (sc.settings->>'learner_access')::boolean IS TRUE`, [u.id, f.stream_id]));
    }
    if (!allowed) throw notFound();
    const obj = await store.get(f.storage_key); if (!obj) throw notFound();
    return new Response(obj.body as any, { headers: { "Content-Type": f.mime, "Content-Disposition": `attachment; filename="${f.original_name.replace(/"/g, "")}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  });
  app.get("/api/submission-files/:id", requireUser(), async (c) => {
    const u = c.get("user")!, f = await db.one(`SELECT x.*, m.stream_id, m.learning_area_id FROM submissions x JOIN materials m ON m.id=x.material_id WHERE x.id=$1 AND x.storage_key IS NOT NULL AND x.scan_status='clean'`, [uuid(c.req.param("id"))]);
    if (!f) throw notFound();
    const own = !!(await db.one("SELECT 1 AS x FROM learners WHERE id=$1 AND user_id=$2", [f.learner_id, u.id]));
    if (!own && !(await canTeachStream(db, u, f.school_id, f.stream_id, f.learning_area_id))) throw notFound();
    const obj = await store.get(f.storage_key); if (!obj) throw notFound();
    return new Response(obj.body as any, { headers: { "Content-Type": f.mime, "Content-Disposition": `attachment; filename="${(f.original_name || "work").replace(/"/g, "")}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  });

  const materialsFor = async (x: Ctx) => {
    if (!x.streamId) return [];
    const rows = await db.q(`SELECT m.id, m.kind, m.title, m.body, m.due_on, m.max_score::float AS max_score, m.published_at, la.name_en AS area_en, la.name_sw AS area_sw,
        s.id AS sub_id, s.status AS sub_status, s.submitted_at, s.score::float AS sub_score, s.feedback AS sub_feedback, s.body AS sub_body
      FROM materials m JOIN cur_learning_areas la ON la.id=m.learning_area_id LEFT JOIN submissions s ON s.material_id=m.id AND s.learner_id=$1
      WHERE m.school_id=$2 AND m.stream_id=$3 AND m.status='published' ORDER BY m.published_at DESC LIMIT 100`, [x.learnerId, x.schoolId, x.streamId]);
    for (const r of rows) r.files = await db.q("SELECT id, original_name, mime FROM material_files WHERE material_id=$1 AND scan_status='clean'", [r.id]);
    return rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, dueOn: r.due_on, maxScore: r.max_score, publishedAt: r.published_at, subject: { en: r.area_en, sw: r.area_sw }, files: r.files,
      submission: r.sub_id ? { status: r.sub_status, submittedAt: r.submitted_at, score: r.sub_score, feedback: r.sub_feedback, body: r.sub_body } : null,
      overdue: r.kind === "assignment" && !r.sub_id && r.due_on && r.due_on < todayStr() }));
  };
  both("/materials", async (c, x) => c.json({ materials: await materialsFor(x) }));
  app.post("/api/learner/me/materials/:mid/submit", requireUser(), async (c) => {
    const x = await learnerCtx(c);
    const m = await db.one("SELECT * FROM materials WHERE id=$1 AND school_id=$2 AND stream_id=$3 AND status='published' AND kind='assignment'", [uuid(c.req.param("mid")), x.schoolId, x.streamId]);
    if (!m) throw notFound();
    const prior = await db.one("SELECT status FROM submissions WHERE material_id=$1 AND learner_id=$2", [m.id, x.learnerId]);
    if (prior?.status === "returned") throw conflict("This work has been marked and returned. Ask your teacher if you need to redo it.");
    const form = await c.req.parseBody(), file = form["file"], answer = String(form["body"] ?? "").slice(0, 6000);
    let f: any = { key: null, name: null, mime: null, size: null, sha: null, scan: null };
    if (file instanceof File && file.size > 0) {
      const bytes = new Uint8Array(await file.arrayBuffer()), problem = validateUpload(file.type, bytes);
      if (problem) throw bad(problem, "bad_file");
      if (scanBytes(bytes) === "rejected") throw bad("This file did not pass the safety scan and was not saved.", "file_rejected");
      const key = newKey(`submissions/${x.schoolId}`); await store.put(key, bytes, file.type);
      f = { key, name: file.name.slice(0, 120), mime: file.type, size: bytes.length, sha: sha256(bytes), scan: "clean" };
    }
    if (!answer.trim() && !f.key) throw bad("Write an answer or attach a file.");
    await db.q(`INSERT INTO submissions (school_id, material_id, learner_id, body, storage_key, original_name, mime, size_bytes, sha256, scan_status, submitted_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
      ON CONFLICT (material_id, learner_id) DO UPDATE SET body=$4, storage_key=COALESCE($5, submissions.storage_key), original_name=COALESCE($6, submissions.original_name), mime=COALESCE($7, submissions.mime), size_bytes=COALESCE($8, submissions.size_bytes), sha256=COALESCE($9, submissions.sha256), scan_status=COALESCE($10, submissions.scan_status), submitted_at=now()`,
      [x.schoolId, m.id, x.learnerId, answer, f.key, f.name, f.mime, f.size, f.sha, f.scan]);
    await audit(db, { actor: c.get("user")!.id, school: x.schoolId, action: "submission.submitted", type: "material", id: m.id });
    return c.json({ ok: true });
  });

  /* ================= timetable ================= */
  app.get("/api/schools/:sid/timetable/periods", requireUser(), requireSchool(...STAFF), async (c) =>
    c.json({ periods: await db.q("SELECT id, idx, label, to_char(starts_at,'HH24:MI') AS starts_at, to_char(ends_at,'HH24:MI') AS ends_at, is_break FROM timetable_periods WHERE school_id=$1 ORDER BY idx", [sid(c)]) }));
  app.put("/api/schools/:sid/timetable/periods", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), b = await body(c);
    if (!Array.isArray(b.periods) || !b.periods.length || b.periods.length > 20) throw bad("Give between 1 and 20 periods.");
    if (await db.one("SELECT 1 AS x FROM timetable_slots WHERE school_id=$1", [s])) throw conflict("Clear the timetable before changing the periods.");
    await db.tx(async (t) => {
      await t.q("DELETE FROM timetable_periods WHERE school_id=$1", [s]);
      for (const [i, p] of b.periods.entries()) {
        if (!/^\d{2}:\d{2}$/.test(p.starts_at) || !/^\d{2}:\d{2}$/.test(p.ends_at) || p.ends_at <= p.starts_at) throw bad("Each period needs a start and end time (HH:MM), with the end after the start.");
        await t.q("INSERT INTO timetable_periods (school_id, idx, label, starts_at, ends_at, is_break) VALUES ($1,$2,$3,$4,$5,$6)", [s, i + 1, text(p.label, "Label", { max: 30 }), p.starts_at, p.ends_at, p.is_break === true]);
      }
    });
    return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/timetable/requirements", requireUser(), requireSchool(...LEADS), async (c) =>
    c.json({ requirements: await db.q("SELECT stream_id, learning_area_id, lessons_per_week FROM timetable_requirements WHERE school_id=$1 AND academic_year_id=$2", [sid(c), uuid(c.req.query("year"), "year")]) }));
  app.put("/api/schools/:sid/timetable/requirements", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), b = await body(c), year = uuid(b.academic_year_id, "year");
    if (!Array.isArray(b.rows) || b.rows.length > 300) throw bad("Send up to 300 rows.");
    await db.tx(async (t) => {
      await t.q("DELETE FROM timetable_requirements WHERE school_id=$1 AND academic_year_id=$2", [s, year]);
      for (const r of b.rows) {
        const n = Number(r.lessons_per_week); if (!Number.isInteger(n) || n < 1 || n > 15) throw bad("Lessons per week must be a whole number from 1 to 15.");
        await t.q("INSERT INTO timetable_requirements (school_id, academic_year_id, stream_id, learning_area_id, lessons_per_week) VALUES ($1,$2,$3,$4,$5)", [s, year, uuid(r.stream_id), uuid(r.learning_area_id), n]);
      }
    });
    return c.json({ ok: true });
  });
  /** Greedy generator: spreads each subject across the week and never double-books a class or a teacher. Reports what it could not place. */
  app.post("/api/schools/:sid/timetable/generate", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), year = uuid((await body(c)).academic_year_id, "year");
    const periods = (await db.q("SELECT id, idx FROM timetable_periods WHERE school_id=$1 AND NOT is_break ORDER BY idx", [s]));
    if (!periods.length) throw bad("Set up the school's lesson periods first.");
    const reqs = await db.q(`SELECT r.stream_id, r.learning_area_id, r.lessons_per_week, a.teacher_user_id, st.name AS stream_name, la.name_en AS area_name
      FROM timetable_requirements r JOIN streams st ON st.id=r.stream_id JOIN cur_learning_areas la ON la.id=r.learning_area_id
      LEFT JOIN subject_assignments a ON a.stream_id=r.stream_id AND a.learning_area_id=r.learning_area_id AND a.academic_year_id=r.academic_year_id AND a.revoked_at IS NULL
      WHERE r.school_id=$1 AND r.academic_year_id=$2 ORDER BY r.lessons_per_week DESC, st.name, la.name_en`, [s, year]);
    if (!reqs.length) throw bad("Add the lessons-per-week requirements first.");
    const classBusy = new Set<string>(), teacherBusy = new Set<string>(), sameDay = new Map<string, number>(), teacherDay = new Map<string, number>();
    const placed: any[] = [], unplaced: any[] = [];
    for (const r of reqs) {
      if (!r.teacher_user_id) { unplaced.push({ class: r.stream_name, subject: r.area_name, lessons: r.lessons_per_week, reason: "No teacher is assigned to this class and subject." }); continue; }
      for (let k = 0; k < r.lessons_per_week; k++) {
        let best: { day: number; p: any; score: number } | null = null;
        for (let day = 1; day <= 5; day++) for (const p of periods) {
          if (classBusy.has(`${r.stream_id}|${day}|${p.id}`) || teacherBusy.has(`${r.teacher_user_id}|${day}|${p.id}`)) continue;
          const score = (sameDay.get(`${r.stream_id}|${r.learning_area_id}|${day}`) || 0) * 100 + (teacherDay.get(`${r.teacher_user_id}|${day}`) || 0) * 3 + p.idx * 0.1 + day * 0.01;
          if (!best || score < best.score) best = { day, p, score };
        }
        if (!best) { unplaced.push({ class: r.stream_name, subject: r.area_name, lessons: 1, reason: "No free period where both the class and the teacher are available." }); continue; }
        classBusy.add(`${r.stream_id}|${best.day}|${best.p.id}`); teacherBusy.add(`${r.teacher_user_id}|${best.day}|${best.p.id}`);
        sameDay.set(`${r.stream_id}|${r.learning_area_id}|${best.day}`, (sameDay.get(`${r.stream_id}|${r.learning_area_id}|${best.day}`) || 0) + 1);
        teacherDay.set(`${r.teacher_user_id}|${best.day}`, (teacherDay.get(`${r.teacher_user_id}|${best.day}`) || 0) + 1);
        placed.push({ stream_id: r.stream_id, learning_area_id: r.learning_area_id, teacher_user_id: r.teacher_user_id, day: best.day, period_id: best.p.id });
      }
    }
    await db.tx(async (t) => {
      await t.q("DELETE FROM timetable_slots WHERE school_id=$1 AND academic_year_id=$2", [s, year]);
      await t.q("DELETE FROM timetable_status WHERE school_id=$1 AND academic_year_id=$2", [s, year]);
      for (const p of placed) await t.q("INSERT INTO timetable_slots (school_id, academic_year_id, stream_id, learning_area_id, teacher_user_id, day, period_id) VALUES ($1,$2,$3,$4,$5,$6,$7)", [s, year, p.stream_id, p.learning_area_id, p.teacher_user_id, p.day, p.period_id]);
      await audit(t, { actor: u.id, school: s, action: "timetable.generated", detail: { placed: placed.length, unplaced: unplaced.length } });
    });
    return c.json({ placed: placed.length, unplaced });
  });
  app.post("/api/schools/:sid/timetable/slots", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), b = await body(c);
    try {
      const r = await db.one(`INSERT INTO timetable_slots (school_id, academic_year_id, stream_id, learning_area_id, teacher_user_id, day, period_id, room) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [s, uuid(b.academic_year_id), uuid(b.stream_id), uuid(b.learning_area_id), uuid(b.teacher_user_id), Number(b.day), uuid(b.period_id), text(b.room, "Room", { optional: true, max: 30 })]);
      return c.json({ id: r.id }, 201);
    } catch (e: any) { if (e?.code === "23505") throw conflict("That would double-book the class or the teacher in this period.", "clash"); if (e?.code === "23514" || e?.code === "23503") throw bad("Invalid day, period or class."); throw e; }
  });
  app.delete("/api/schools/:sid/timetable/slots/:id", requireUser(), requireSchool(...ADMINS), async (c) => { await db.q("DELETE FROM timetable_slots WHERE id=$1 AND school_id=$2", [uuid(c.req.param("id")), sid(c)]); return c.json({ ok: true }); });
  app.post("/api/schools/:sid/timetable/publish", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), year = uuid((await body(c)).academic_year_id, "year");
    await db.q(`INSERT INTO timetable_status (school_id, academic_year_id, published_at, published_by) VALUES ($1,$2, now(), $3) ON CONFLICT (school_id, academic_year_id) DO UPDATE SET published_at=now(), published_by=$3`, [s, year, u.id]);
    await audit(db, { actor: u.id, school: s, action: "timetable.published" });
    return c.json({ ok: true });
  });
  const slotSql = `SELECT sl.id, sl.day, sl.room, p.idx, p.label, to_char(p.starts_at,'HH24:MI') AS starts_at, to_char(p.ends_at,'HH24:MI') AS ends_at, st.name AS stream_name, la.name_en AS area_en, la.name_sw AS area_sw, u.name AS teacher_name, sl.stream_id, sl.teacher_user_id, sl.learning_area_id
    FROM timetable_slots sl JOIN timetable_periods p ON p.id=sl.period_id JOIN streams st ON st.id=sl.stream_id JOIN cur_learning_areas la ON la.id=sl.learning_area_id JOIN users u ON u.id=sl.teacher_user_id`;
  app.get("/api/schools/:sid/timetable", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), year = uuid(c.req.query("year"), "year"), isLead = hasRole(u, s, "school_admin", "assessment_lead");
    const st = await db.one("SELECT published_at FROM timetable_status WHERE school_id=$1 AND academic_year_id=$2", [s, year]);
    if (!isLead && !st?.published_at) return c.json({ published: false, slots: [], periods: [] });
    const stream = c.req.query("stream_id");
    const rows = await db.q(`${slotSql} WHERE sl.school_id=$1 AND sl.academic_year_id=$2 AND ($3::uuid IS NULL OR sl.stream_id=$3) AND ($4::boolean OR sl.teacher_user_id=$5) ORDER BY sl.day, p.idx`, [s, year, stream && isUuid(stream) ? stream : null, isLead && c.req.query("mine") !== "1", u.id]);
    const periods = await db.q("SELECT id, idx, label, to_char(starts_at,'HH24:MI') AS starts_at, to_char(ends_at,'HH24:MI') AS ends_at, is_break FROM timetable_periods WHERE school_id=$1 ORDER BY idx", [s]);
    return c.json({ published: !!st?.published_at, slots: rows, periods });
  });
  both("/timetable", async (c, x) => {
    const yr = await db.one("SELECT ay.id FROM academic_years ay JOIN timetable_status ts ON ts.academic_year_id=ay.id AND ts.published_at IS NOT NULL WHERE ay.school_id=$1 ORDER BY ay.starts_on DESC LIMIT 1", [x.schoolId]);
    if (!yr || !x.streamId) return c.json({ published: false, slots: [], periods: [] });
    const slots = await db.q(`${slotSql} WHERE sl.school_id=$1 AND sl.academic_year_id=$2 AND sl.stream_id=$3 ORDER BY sl.day, p.idx`, [x.schoolId, yr.id, x.streamId]);
    const periods = await db.q("SELECT id, idx, label, to_char(starts_at,'HH24:MI') AS starts_at, to_char(ends_at,'HH24:MI') AS ends_at, is_break FROM timetable_periods WHERE school_id=$1 ORDER BY idx", [x.schoolId]);
    return c.json({ published: true, slots: slots.map(({ teacher_user_id, stream_id, learning_area_id, ...r }) => r), periods });
  });

  /* ================= attendance (facts only) ================= */
  app.get("/api/schools/:sid/attendance", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), stream = uuid(c.req.query("stream_id"), "class"), date = dateOnly(c.req.query("date") || todayStr(), "Date")!;
    if (!(await canTeachStream(db, u, s, stream))) throw notFound();
    return c.json({ date, learners: await db.q(`SELECT l.id, l.admission_no, l.first_name, l.last_name, a.status, a.note FROM enrolments en JOIN learners l ON l.id=en.learner_id LEFT JOIN attendance a ON a.learner_id=l.id AND a.on_date=$2 WHERE en.stream_id=$1 AND en.status='active' ORDER BY l.last_name, l.first_name`, [stream, date]) });
  });
  app.put("/api/schools/:sid/attendance", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), stream = uuid(b.stream_id, "class"), date = dateOnly(b.date, "Date")!;
    if (date > todayStr()) throw bad("You cannot record attendance for a future date.");
    if (!(await canTeachStream(db, u, s, stream))) throw notFound();
    if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > 300) throw bad("Send between 1 and 300 rows.");
    const inClass = new Set((await db.q("SELECT learner_id FROM enrolments WHERE stream_id=$1 AND status='active'", [stream])).map((r) => r.learner_id));
    await db.tx(async (t) => {
      for (const r of b.rows) {
        const lid = uuid(r.learner_id); if (!inClass.has(lid)) throw bad("A learner in this register is not in this class.");
        await t.q(`INSERT INTO attendance (school_id, learner_id, on_date, stream_id, status, note, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (learner_id, on_date) DO UPDATE SET status=$5, note=$6, stream_id=$4, recorded_by=$7, recorded_at=now()`,
          [s, lid, date, stream, oneOf(r.status, ["present", "absent", "late", "excused"] as const, "Status"), text(r.note, "Note", { optional: true, max: 200 }), u.id]);
      }
      await audit(t, { actor: u.id, school: s, action: "attendance.recorded", type: "stream", id: stream, detail: { date, rows: b.rows.length } });
    });
    return c.json({ ok: true });
  });
  both("/attendance", async (c, x) => {
    const counts = await db.q("SELECT status, count(*)::int AS n FROM attendance WHERE learner_id=$1 AND on_date >= current_date - 90 GROUP BY status", [x.learnerId]);
    const recent = await db.q("SELECT on_date, status, note FROM attendance WHERE learner_id=$1 ORDER BY on_date DESC LIMIT 30", [x.learnerId]);
    return c.json({ days90: Object.fromEntries(counts.map((r) => [r.status, r.n])), recent, note: lang(c) === "sw" ? "Mahudhurio ni ukweli uliorekodiwa. Hayatumiwi kutabiri chochote kuhusu mtoto." : "Attendance is a recorded fact. It is not used to predict anything about a child." });
  });

  /* ================= notices ================= */
  app.post("/api/schools/:sid/announcements", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), stream = b.stream_id ? uuid(b.stream_id) : null;
    if (!hasRole(u, s, ...LEADS) && !(stream && (await canTeachStream(db, u, s, stream)))) throw forbidden("Teachers can post notices to their own classes. School-wide notices come from an administrator or assessment lead.");
    const r = await db.one("INSERT INTO announcements (school_id, audience, stream_id, title, body, expires_on, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
      [s, oneOf(b.audience ?? "all", ["all", "guardians", "learners", "staff"] as const, "Audience"), stream, text(b.title, "Title", { max: 120 }), text(b.body, "Message", { max: 3000 }), dateOnly(b.expires_on, "Expiry", true), u.id]);
    await audit(db, { actor: u.id, school: s, action: "announcement.posted", type: "announcement", id: r.id });
    return c.json({ id: r.id }, 201);
  });
  app.get("/api/schools/:sid/announcements", requireUser(), requireSchool(...STAFF), async (c) =>
    c.json({ announcements: await db.q(`SELECT a.id, a.audience, a.title, a.body, a.expires_on, a.created_at, st.name AS stream_name FROM announcements a LEFT JOIN streams st ON st.id=a.stream_id WHERE a.school_id=$1 AND a.audience IN ('all','staff') OR (a.school_id=$1 AND a.created_by=$2) ORDER BY a.created_at DESC LIMIT 50`, [sid(c), c.get("user")!.id]) }));
  both("/announcements", async (c, x) => c.json({ announcements: await db.q(`SELECT a.id, a.title, a.body, a.created_at FROM announcements a WHERE a.school_id=$1 AND a.audience IN ('all',$2) AND (a.stream_id IS NULL OR a.stream_id=$3) AND (a.expires_on IS NULL OR a.expires_on >= current_date) ORDER BY a.created_at DESC LIMIT 30`, [x.schoolId, x.viewer === "guardian" ? "guardians" : "learners", x.streamId]) }));

  /* ================= fees ledger (records only) ================= */
  const balance = async (schoolId: string, learnerId: string) => {
    const [inv, rec] = await Promise.all([
      db.q("SELECT i.id, i.description, i.amount_cents::float AS cents, i.created_at, t.name AS term FROM fee_invoices i LEFT JOIN terms t ON t.id=i.term_id WHERE i.school_id=$1 AND i.learner_id=$2 ORDER BY i.created_at", [schoolId, learnerId]),
      db.q("SELECT id, amount_cents::float AS cents, method, reference, received_on FROM fee_receipts WHERE school_id=$1 AND learner_id=$2 ORDER BY received_on, created_at", [schoolId, learnerId]),
    ]);
    const billed = inv.reduce((a, r) => a + r.cents, 0), paid = rec.reduce((a, r) => a + r.cents, 0);
    return { currency: "KES", billed: billed / 100, paid: paid / 100, balance: (billed - paid) / 100, invoices: inv.map((r) => ({ ...r, amount: r.cents / 100, cents: undefined })), receipts: rec.map((r) => ({ ...r, amount: r.cents / 100, cents: undefined })) };
  };
  app.post("/api/schools/:sid/fees/invoices", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), lid = uuid(b.learner_id, "learner"); await assertLearnerAccess(db, u, s, lid);
    const r = await db.one("INSERT INTO fee_invoices (school_id, learner_id, term_id, description, amount_cents, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, lid, b.term_id ? uuid(b.term_id) : null, text(b.description, "Description", { max: 120 }), toCents(b.amount, "Amount"), u.id]);
    await audit(db, { actor: u.id, school: s, action: "fees.invoice_added", type: "learner", id: lid });
    return c.json({ id: r.id }, 201);
  });
  app.post("/api/schools/:sid/fees/receipts", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), lid = uuid(b.learner_id, "learner"); await assertLearnerAccess(db, u, s, lid);
    const r = await db.one("INSERT INTO fee_receipts (school_id, learner_id, amount_cents, method, reference, received_on, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id", [s, lid, toCents(b.amount, "Amount"), oneOf(b.method, ["cash", "bank", "mobile_money", "other"] as const, "Method"), text(b.reference, "Reference", { optional: true, max: 60 }), dateOnly(b.received_on ?? todayStr(), "Date"), u.id]);
    await audit(db, { actor: u.id, school: s, action: "fees.receipt_recorded", type: "learner", id: lid });
    return c.json({ id: r.id }, 201);
  });
  app.get("/api/schools/:sid/fees/learners/:lid", requireUser(), requireSchool(...ADMINS), async (c) => { await assertLearnerAccess(db, c.get("user")!, sid(c), uuid(c.req.param("lid"))); return c.json(await balance(sid(c), uuid(c.req.param("lid")))); });
  app.get("/api/schools/:sid/fees", requireUser(), requireSchool(...ADMINS), async (c) =>
    c.json({ learners: await db.q(`SELECT l.id, l.admission_no, l.first_name, l.last_name,
        (COALESCE((SELECT sum(amount_cents) FROM fee_invoices i WHERE i.learner_id=l.id),0) - COALESCE((SELECT sum(amount_cents) FROM fee_receipts r WHERE r.learner_id=l.id),0))::float / 100 AS balance
      FROM learners l WHERE l.school_id=$1 AND l.status='active' ORDER BY l.last_name, l.first_name LIMIT 500`, [sid(c)]), currency: "KES", note: "Fee records only. ElimuTecH does not take payments." }));
  both("/fees", async (c, x) => c.json({ ...(await balance(x.schoolId, x.learnerId)), note: lang(c) === "sw" ? "Hii ni rekodi ya shule. ElimuTecH haipokei malipo; lipa kwa njia ambazo shule imekuambia." : "This is the school's record. ElimuTecH does not take payments; pay through the channels your school has given you." }), { guardianOnly: true });

  /* ================= pathways ================= */
  app.get("/api/schools/:sid/pathways", requireUser(), requireSchool(...STAFF), async (c) => c.json({ pathways: await db.q("SELECT pathway_code, offered, note FROM school_pathways WHERE school_id=$1", [sid(c)]) }));
  app.put("/api/schools/:sid/pathways", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c);
    if (!Array.isArray(b.pathways)) throw bad("Send a list of pathways.");
    for (const p of b.pathways) await db.q(`INSERT INTO school_pathways (school_id, pathway_code, offered, note, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5, now()) ON CONFLICT (school_id, pathway_code) DO UPDATE SET offered=$3, note=$4, updated_by=$5, updated_at=now()`,
      [s, oneOf(p.pathway_code, ["STEM", "SOCIAL_SCIENCES", "ARTS_SPORTS"] as const, "Pathway"), p.offered === true, text(p.note, "Note", { optional: true, max: 300 }, ), u.id]);
    await audit(db, { actor: u.id, school: s, action: "pathways.updated" });
    return c.json({ ok: true });
  });
  both("/pathways", async (c, x) => {
    const l = lang(c), off = await db.q("SELECT pathway_code, offered, note FROM school_pathways WHERE school_id=$1", [x.schoolId]);
    return c.json({ gradeCode: x.gradeCode, stages: STAGES.map((s) => ({ code: s.code, grades: s.grades, text: s[l] })), pathways: PATHWAYS.map((p) => ({ code: p.code, name: p.name[l], about: p.about[l], schoolOffering: off.find((o) => o.pathway_code === p.code) ? { offered: off.find((o) => o.pathway_code === p.code)!.offered, note: off.find((o) => o.pathway_code === p.code)!.note } : null })),
      habits: HOME_HABITS.map((h) => h[l]), caution: CAUTION[l], offeringNote: l === "sw" ? "Shule haihitaji kutoa njia zote. Uliza shule yako." : "A school does not have to offer every pathway. Ask your school.", sources: Object.values(SOURCES) });
  });

  /* ================= learner panel: invitation and home ================= */
  app.post("/api/schools/:sid/learners/:lid/learner-invite", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), lid = uuid(c.req.param("lid")), b = await body(c), email = normaliseEmail(b.email);
    if (!email) throw bad("Enter a valid email address for the learner (or a parent-supervised address).");
    const l = await db.one("SELECT id, user_id FROM learners WHERE id=$1 AND school_id=$2", [lid, s]);
    if (!l) throw notFound(); if (l.user_id) throw conflict("This learner already has an account.");
    const id = await (d as any).invite(s, email, "learner", u.id, { learner_id: lid });
    await audit(db, { actor: u.id, school: s, action: "learner.invited", type: "learner", id: lid });
    return c.json({ id }, 201);
  });
  const home = async (c: C, x: Ctx) => {
    const l = lang(c), mats = await materialsFor(x), exams = (await examsFor(x, l)).slice(-3).reverse();
    const day = Math.min(Math.max(new Date().getDay(), 1), 5), tt = await (async () => {
      const yr = await db.one("SELECT ay.id FROM academic_years ay JOIN timetable_status ts ON ts.academic_year_id=ay.id AND ts.published_at IS NOT NULL WHERE ay.school_id=$1 ORDER BY ay.starts_on DESC LIMIT 1", [x.schoolId]);
      if (!yr || !x.streamId) return [];
      return db.q(`${slotSql} WHERE sl.school_id=$1 AND sl.academic_year_id=$2 AND sl.stream_id=$3 AND sl.day=$4 ORDER BY p.idx`, [x.schoolId, yr.id, x.streamId, day]);
    })();
    const notices = await db.q(`SELECT a.id, a.title, a.body, a.created_at FROM announcements a WHERE a.school_id=$1 AND a.audience IN ('all',$2) AND (a.stream_id IS NULL OR a.stream_id=$3) AND (a.expires_on IS NULL OR a.expires_on >= current_date) ORDER BY a.created_at DESC LIMIT 3`, [x.schoolId, x.viewer === "guardian" ? "guardians" : "learners", x.streamId]);
    return c.json({ modules: await moduleMap(x), firstName: x.firstName, dueSoon: mats.filter((m) => m.kind === "assignment" && !m.submission).slice(0, 5), newNotes: mats.filter((m) => m.kind === "note").slice(0, 5), latestExams: exams, today: tt.map(({ teacher_user_id, stream_id, learning_area_id, ...r }) => r), notices });
  };

  /* ================= report form, letters, pledges, scoped assistant (guardian or learner) ================= */
  both("/report-form.pdf", async (c, x) => {
    const f = await buildReportForm(db, x.schoolId, x.learnerId, c.req.query("term") ? uuid(c.req.query("term"), "term") : null); if (!f) throw notFound();
    return c.body(new Uint8Array(await renderReportPdf(f)), 200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="report-${f.learner.admission_no}.pdf"`, "Cache-Control": "no-store" });
  });
  both("/report-form", async (c, x) => {
    const f = await buildReportForm(db, x.schoolId, x.learnerId, c.req.query("term") ? uuid(c.req.query("term"), "term") : null);
    if (!f) throw notFound(); return c.json(f);
  });
  both("/terms", async (c, x) => c.json({ terms: await db.q("SELECT t.id, t.name, ay.label AS year FROM terms t JOIN academic_years ay ON ay.id=t.academic_year_id WHERE t.school_id=$1 ORDER BY t.starts_on DESC", [x.schoolId]) }));
  both("/letters", async (c, x) => c.json({ letters: await db.q(`SELECT id, title, body, signed_by, created_at FROM letters WHERE school_id=$1 AND (learner_id=$2 OR stream_id=$3) ORDER BY created_at DESC LIMIT 50`, [x.schoolId, x.learnerId, x.streamId]) }));
  const clearance = async (x: Ctx) => {
    const b = await balance(x.schoolId, x.learnerId);
    const pledges = await db.q("SELECT id, (amount_cents/100.0)::float AS amount, promised_on, note, status FROM fee_pledges WHERE school_id=$1 AND learner_id=$2 ORDER BY promised_on DESC LIMIT 20", [x.schoolId, x.learnerId]);
    return { balance: b.balance, cleared: b.balance <= 0, status: b.balance <= 0 ? "cleared" : pledges.some((p) => p.status === "open") ? "balance_with_pledge" : "balance_due", pledges, note: "A record kept by the school. ElimuTecH does not take payments." };
  };
  both("/fees/clearance", async (c, x) => c.json(await clearance(x)), { guardianOnly: true });

  // The assistant answers only from this one child's school records, with fixed templates. No AI model, no outside service, no other learner.
  const assistant = async (c: C, x: Ctx) => {
    await gate("/ask", x);
    const q = String((await body(c)).question ?? "").toLowerCase().slice(0, 300), has = (...w: string[]) => w.some((k) => q.includes(k));
    const name = x.firstName, facts: string[] = [];
    let answer = "";
    if (has("exeat", "boarding", "dorm", "roll call", "sick leave")) {
      const b = await db.one("SELECT boarding FROM learners WHERE id=$1", [x.learnerId]);
      if (!b?.boarding) answer = `${name} is not registered as a boarder, so there is no boarding record.`;
      else {
        const ex = await db.q("SELECT leave_on, return_by, status FROM exeat_requests WHERE learner_id=$1 ORDER BY created_at DESC LIMIT 3", [x.learnerId]);
        const rc = await db.q("SELECT on_date, status FROM roll_calls WHERE learner_id=$1 AND on_date >= current_date - 7 AND status <> 'present' ORDER BY on_date DESC LIMIT 5", [x.learnerId]);
        for (const r of ex) facts.push(`Exeat ${String(r.leave_on).slice(0, 10)} to ${String(r.return_by).slice(0, 10)}: ${r.status}`); for (const r of rc) facts.push(`Roll call ${String(r.on_date).slice(0, 10)}: ${r.status}`);
        answer = facts.length ? `Here is ${name}'s recent boarding record:` : `${name} has no exeat requests and no missed roll calls in the last 7 days.`;
      }
    } else if (has("fee", "balance", "owe", "pledge", "pay")) {
      if (x.viewer !== "guardian") answer = "Fee information is only shown to parents and guardians.";
      else { const k = await clearance(x); facts.push(`Balance: KES ${k.balance.toFixed(2)}`, ...k.pledges.filter((p) => p.status === "open").map((p) => `Open pledge: KES ${p.amount.toFixed(2)} by ${String(p.promised_on).slice(0, 10)}`)); answer = k.cleared ? `${name}'s fees are cleared on the school's record.` : `${name} has a fee balance of KES ${k.balance.toFixed(2)} on the school's record.`; }
    } else if (has("exam", "mark", "score", "result", "grade", "perform", "progress", "subject")) {
      const rows = await db.q(`SELECT e.title, la.name_en AS area, m.score::float AS score, e.out_of::float AS out_of, m.graded_level AS level, m.state FROM exam_marks m JOIN exams e ON e.id=m.exam_id AND e.status='published'
        JOIN cur_learning_areas la ON la.id=e.learning_area_id WHERE m.learner_id=$1 AND e.school_id=$2 ORDER BY e.exam_date DESC NULLS LAST, e.created_at DESC LIMIT 5`, [x.learnerId, x.schoolId]);
      for (const r of rows) facts.push(r.state === "scored" ? `${r.area} — ${r.title}: ${r.score}/${r.out_of}${r.level ? ` (${r.level})` : ""}` : `${r.area} — ${r.title}: ${r.state === "absent" ? "absent, no score" : "no score recorded"}`);
      answer = rows.length ? `Here are ${name}'s most recent published exam results. These are the school's own results, not national ones.` : `No exam results have been published for ${name} yet.`;
    } else if (has("attend", "absent", "present", "late", "school today")) {
      const a = await db.q("SELECT status, count(*)::int AS n FROM attendance WHERE learner_id=$1 AND on_date >= current_date - 30 GROUP BY status", [x.learnerId]);
      for (const r of a) facts.push(`${r.status}: ${r.n} day(s) in the last 30 days`);
      answer = a.length ? `This is ${name}'s recorded attendance for the last 30 days.` : `No attendance has been recorded for ${name} in the last 30 days.`;
    } else if (has("timetable", "lesson", "today", "tomorrow", "schedule", "class")) {
      const day = Math.min(Math.max(new Date().getDay(), 1), 5), yr = await db.one("SELECT ay.id FROM academic_years ay JOIN timetable_status ts ON ts.academic_year_id=ay.id AND ts.published_at IS NOT NULL WHERE ay.school_id=$1 ORDER BY ay.starts_on DESC LIMIT 1", [x.schoolId]);
      const rows = yr && x.streamId ? await db.q(`SELECT p.label, to_char(p.starts_at,'HH24:MI') AS at, la.name_en AS area FROM timetable_slots sl JOIN timetable_periods p ON p.id=sl.period_id JOIN cur_learning_areas la ON la.id=sl.learning_area_id WHERE sl.academic_year_id=$1 AND sl.stream_id=$2 AND sl.day=$3 ORDER BY p.idx`, [yr.id, x.streamId, day]) : [];
      for (const r of rows) facts.push(`${r.at} ${r.area}`);
      answer = rows.length ? `${name}'s lessons for ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][new Date().getDay()]} (or Monday at weekends):` : "No published timetable is available for this day.";
    } else if (has("assignment", "homework", "due", "note")) {
      const m = (await materialsFor(x)).filter((r) => r.kind === "assignment" && !r.submission).slice(0, 5);
      for (const r of m) facts.push(`${r.title}${r.dueOn ? ` (due ${String(r.dueOn).slice(0, 10)})` : ""}`);
      answer = m.length ? `${name} has these assignments still to hand in:` : `${name} has no assignments waiting.`;
    } else if (has("letter", "notice", "announce", "message")) {
      const n = await db.q("SELECT title FROM announcements WHERE school_id=$1 AND audience IN ('all',$2) AND (expires_on IS NULL OR expires_on >= current_date) ORDER BY created_at DESC LIMIT 3", [x.schoolId, x.viewer === "guardian" ? "guardians" : "learners"]);
      const l = await db.q("SELECT title FROM letters WHERE school_id=$1 AND (learner_id=$2 OR stream_id=$3) ORDER BY created_at DESC LIMIT 3", [x.schoolId, x.learnerId, x.streamId]);
      for (const r of n) facts.push(`Notice: ${r.title}`); for (const r of l) facts.push(`Letter: ${r.title}`);
      answer = facts.length ? "Latest from the school:" : "There are no current notices or letters.";
    } else answer = `I can answer about ${name}'s ${x.viewer === "guardian" ? "fees, " : ""}exam results, attendance, boarding and exeat, today's timetable, assignments, and notices or letters. I only use the school's records for ${name}.`;
    await audit(db, { actor: c.get("user")!.id, school: x.schoolId, action: "assistant.asked", type: "learner", id: x.learnerId });
    return c.json({ answer, facts, source: "school records", ai: false });
  };
  app.post("/api/parent/children/:lid/ask", requireUser(), async (c) => assistant(c, await guardianCtx(c)));
  app.post("/api/learner/me/ask", requireUser(), async (c) => assistant(c, await learnerCtx(c)));
  both("/home", home);
  registerCampus(app, d, { both: both as any, guardianCtx, learnerCtx, gate: gate as any });
}
