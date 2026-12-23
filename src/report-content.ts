import type { Db } from "./db";

export type Entry = { task_id: string; task_title: string; task_type: string; state: string; level_code: string | null; feedback: string | null; evidence_date: string | null; evidence_file_ids: string[] };
export type Item = { outcome_id: string; outcome_code: string; statement_en: string; statement_sw: string; area_en: string; area_sw: string; strand_en: string; strand_sw: string;
  competencies: { code: string; name_en: string; name_sw: string }[]; entries: Entry[]; summary_level: string | null };
export type Snapshot = { generated_at: string; term: { id: string; name: string; starts_on: string; ends_on: string }; scale_code: string;
  curriculum: { version_code: string; is_official: boolean; status: string; source_url: string | null }[]; items: Item[];
  counts: { rated: number; missing: number; not_assessed: number; absent: number }; evidence_from: string | null; evidence_to: string | null };

const d10 = (v: any) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);

/**
 * Snapshot of one learner's judgements for one term. Summary level per outcome = the most recent RATED evidence.
 * missing / not_assessed / absent are kept as their own states and never contribute a level or a count of low performance.
 */
export async function buildSnapshot(db: Db, schoolId: string, learnerId: string, termId: string): Promise<Snapshot> {
  const term = await db.one("SELECT id, name, starts_on, ends_on FROM terms WHERE id=$1 AND school_id=$2", [termId, schoolId]);
  const rows = await db.q(`SELECT j.*, t.title AS task_title, t.task_type, o.code AS outcome_code, o.statement_en, o.statement_sw, st.name_en AS strand_en, st.name_sw AS strand_sw, la.name_en AS area_en, la.name_sw AS area_sw,
        v.code AS version_code, v.is_official, v.status AS version_status, v.source_url,
        COALESCE((SELECT json_agg(json_build_object('code', cc.code, 'name_en', cc.name_en, 'name_sw', cc.name_sw)) FROM outcome_competencies oc JOIN core_competencies cc ON cc.code=oc.competency_code WHERE oc.outcome_id=o.id), '[]') AS competencies,
        COALESCE((SELECT json_agg(e.id) FROM evidence_files e WHERE e.task_id=t.id AND e.learner_id=j.learner_id AND e.scan_status='clean'), '[]') AS evidence_ids
      FROM judgements j JOIN assessment_tasks t ON t.id=j.task_id JOIN cur_outcomes o ON o.id=j.outcome_id JOIN cur_substrands ss ON ss.id=o.substrand_id JOIN cur_strands st ON st.id=ss.strand_id
      JOIN cur_learning_areas la ON la.id=st.learning_area_id JOIN curriculum_versions v ON v.id=la.version_id
     WHERE j.school_id=$1 AND j.learner_id=$2 AND t.term_id=$3 ORDER BY o.code, j.evidence_date NULLS FIRST, t.created_at`, [schoolId, learnerId, termId]);
  const items = new Map<string, Item>(); const versions = new Map<string, any>();
  const counts = { rated: 0, missing: 0, not_assessed: 0, absent: 0 };
  let from: string | null = null, to: string | null = null;
  for (const r of rows) {
    versions.set(r.version_code, { version_code: r.version_code, is_official: r.is_official, status: r.version_status, source_url: r.source_url });
    const it = items.get(r.outcome_id) || { outcome_id: r.outcome_id, outcome_code: r.outcome_code, statement_en: r.statement_en, statement_sw: r.statement_sw, area_en: r.area_en, area_sw: r.area_sw, strand_en: r.strand_en, strand_sw: r.strand_sw, competencies: r.competencies, entries: [] as Entry[], summary_level: null as string | null };
    it.entries.push({ task_id: r.task_id, task_title: r.task_title, task_type: r.task_type, state: r.state, level_code: r.level_code, feedback: r.feedback, evidence_date: d10(r.evidence_date), evidence_file_ids: r.evidence_ids });
    if (r.state === "rated") { it.summary_level = r.level_code; counts.rated++; const dt = d10(r.evidence_date); if (dt) { if (!from || dt < from) from = dt; if (!to || dt > to) to = dt; } }
    else counts[r.state as "missing" | "not_assessed" | "absent"]++;
    items.set(r.outcome_id, it);
  }
  return { generated_at: new Date().toISOString(), term: { id: term.id, name: term.name, starts_on: d10(term.starts_on)!, ends_on: d10(term.ends_on)! }, scale_code: "FOUR_LEVEL_PILOT",
    curriculum: [...versions.values()], items: [...items.values()], counts, evidence_from: from, evidence_to: to };
}

/** Deterministic explanation. All wording comes from the curriculum registry or from templates and activities this school has approved. */
export async function buildExplanation(db: Db, schoolId: string, snap: Snapshot, lang: "en" | "sw") {
  const approved = async (kind: "template" | "home_activity") => new Set((await db.q("SELECT content_id FROM content_approvals WHERE school_id=$1 AND kind=$2", [schoolId, kind])).map((r) => r.content_id));
  const [apT, apA] = [await approved("template"), await approved("home_activity")];
  const templates = (await db.q("SELECT id, kind, level_code, body FROM explain_templates WHERE lang=$1", [lang])).filter((t) => apT.has(t.id));
  const tpl = (kind: string, lv?: string | null) => templates.find((t) => t.kind === kind && (t.level_code ?? null) === (lv ?? null))?.body ?? null;
  const levels = new Map((await db.q("SELECT code, rank, label_en, label_sw, plain_en, plain_sw FROM rating_levels WHERE scale_code=$1", [snap.scale_code])).map((r) => [r.code, r]));
  const ids = snap.items.map((i) => i.outcome_id);
  const desc = await db.q(`SELECT r.outcome_id, d.level_code, d.descriptor_en, d.descriptor_sw FROM cur_rubrics r JOIN cur_rubric_descriptors d ON d.rubric_id=r.id WHERE r.outcome_id = ANY($1)`, [ids]);
  const acts = (await db.q("SELECT id, outcome_id, text_en, text_sw, materials_en, materials_sw FROM home_activities WHERE outcome_id = ANY($1)", [ids])).filter((a) => apA.has(a.id));
  const L = (a: any, k: string) => a[`${k}_${lang}`];

  const rated: any[] = [], notYet: any[] = [];
  for (const it of snap.items) {
    const lv = it.summary_level ? levels.get(it.summary_level) : null;
    const base = { outcome: it[`statement_${lang}` as "statement_en"], outcomeCode: it.outcome_code, learningArea: L(it, "area"), strand: L(it, "strand"), competencies: it.competencies.map((c) => L(c, "name")) };
    const did = it.entries.map((e) => ({ task: e.task_title, type: e.task_type, date: e.evidence_date, state: e.state, level: e.level_code ? L(levels.get(e.level_code), "label") : null, teacherNote: e.feedback, evidenceFileIds: e.evidence_file_ids }));
    if (!lv) { notYet.push({ ...base, did, why: it.entries.map((e) => e.state) }); continue; }
    const d = desc.find((x) => x.outcome_id === it.outcome_id && x.level_code === it.summary_level);
    const act = acts.find((a) => a.outcome_id === it.outcome_id);
    rated.push({ ...base, level: { code: lv.code, label: L(lv, "label") }, meaning: { levelPlain: L(lv, "plain"), descriptor: d ? L(d, "descriptor") : null },
      did, next: { guidance: tpl("next", lv.code), activity: act ? { text: L(act, "text"), materials: L(act, "materials") } : null },
      speakToTeacher: lv.rank <= 2 });
  }
  const n = snap.counts.rated;
  const limitsTpl = tpl("limits");
  const limits = limitsTpl ? limitsTpl.replace("{n}", String(n)).replace("{from}", snap.evidence_from ?? "—").replace("{to}", snap.evidence_to ?? "—") : null;
  return {
    lang, term: snap.term.name,
    strengths: rated.filter((r) => ["EE", "ME"].includes(r.level.code)), toPractise: rated.filter((r) => ["AE", "BE"].includes(r.level.code)),
    notYetEvidenced: notYet,
    limits, evidenceCount: n, evidenceRange: { from: snap.evidence_from, to: snap.evidence_to },
    teacherQuestions: (tpl("teacher_questions") || "").split("|").filter(Boolean),
    wordingReviewedBySchool: !!limitsTpl,
    curriculum: snap.curriculum.map((c) => ({ version: c.version_code, official: c.is_official, status: c.status, sourceUrl: c.source_url })),
    caution: snap.curriculum.some((c) => !c.is_official) ? { en: "The curriculum references used here are not yet verified as official. Treat them as the school's working copy.", sw: "Marejeo ya mtaala yaliyotumika hapa bado hayajathibitishwa kuwa rasmi. Yachukulie kama nakala ya kazi ya shule." }[lang] : null,
  };
}
