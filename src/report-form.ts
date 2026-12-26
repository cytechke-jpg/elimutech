// Printable report form data. Built only from PUBLISHED exam results, attendance records and the school's own settings.
// Missing / absent / not-sat results are listed as such and never enter an average as zero.
import type { Db } from "./db";

export async function buildReportForm(db: Db, schoolId: string, learnerId: string, termId: string | null) {
  const school = await db.one("SELECT name, county, settings FROM schools WHERE id=$1", [schoolId]);
  const learner = await db.one("SELECT id, admission_no, first_name, last_name FROM learners WHERE id=$1 AND school_id=$2", [learnerId, schoolId]);
  const term = termId
    ? await db.one("SELECT t.id, t.name, t.starts_on, t.ends_on, ay.label AS year FROM terms t JOIN academic_years ay ON ay.id=t.academic_year_id WHERE t.id=$1 AND t.school_id=$2", [termId, schoolId])
    : await db.one("SELECT t.id, t.name, t.starts_on, t.ends_on, ay.label AS year FROM terms t JOIN academic_years ay ON ay.id=t.academic_year_id WHERE t.school_id=$1 ORDER BY (t.starts_on <= current_date) DESC, t.starts_on DESC LIMIT 1", [schoolId]);
  if (!learner || !term) return null;
  const enr = await db.one(`SELECT g.name AS grade, st.name AS stream, st.id AS stream_id FROM enrolments e JOIN grades g ON g.id=e.grade_id JOIN streams st ON st.id=e.stream_id JOIN academic_years ay ON ay.id=e.academic_year_id
    WHERE e.learner_id=$1 ORDER BY ay.starts_on DESC LIMIT 1`, [learnerId]);
  const scheme = await db.one("SELECT id, name FROM grading_schemes WHERE school_id=$1 AND is_default", [schoolId]);
  const bands = scheme ? await db.q("SELECT level_code, category, min_pct::float AS min_pct, points FROM grading_bands WHERE scheme_id=$1 ORDER BY min_pct DESC", [scheme.id]) : [];
  const gradeOf = (pct: number) => bands.find((b) => pct + 1e-9 >= b.min_pct) ?? bands[bands.length - 1] ?? null;

  const rows = await db.q(`SELECT e.id AS exam_id, e.title, e.exam_date, e.out_of::float AS out_of, la.id AS area_id, la.name_en AS area_en, la.name_sw AS area_sw,
      m.state, m.score::float AS score, m.graded_level, m.graded_pct::float AS graded_pct, m.remark
    FROM exams e JOIN cur_learning_areas la ON la.id=e.learning_area_id JOIN exam_marks m ON m.exam_id=e.id AND m.learner_id=$2
    WHERE e.school_id=$1 AND e.term_id=$3 AND e.status='published' ORDER BY la.name_en, e.exam_date NULLS LAST, e.title`, [schoolId, learnerId, term.id]);
  const byArea = new Map<string, any>();
  for (const r of rows) {
    const a = byArea.get(r.area_id) ?? { area_en: r.area_en, area_sw: r.area_sw, exams: [], pcts: [] };
    a.exams.push({ title: r.title, date: r.exam_date, out_of: r.out_of, state: r.state, score: r.score, level: r.graded_level, remark: r.remark });
    if (r.state === "scored") a.pcts.push((r.score / r.out_of) * 100);
    byArea.set(r.area_id, a);
  }
  const subjects = [...byArea.values()].map((a) => {
    const mean = a.pcts.length ? Math.round((a.pcts.reduce((x: number, y: number) => x + y, 0) / a.pcts.length) * 10) / 10 : null;
    const b = mean === null ? null : gradeOf(mean);
    return { area_en: a.area_en, area_sw: a.area_sw, exams: a.exams, scored: a.pcts.length, mean_pct: mean, level: b?.level_code ?? null, points: b?.points ?? null };
  });
  const att = await db.q("SELECT status, count(*)::int AS n FROM attendance WHERE learner_id=$1 AND on_date BETWEEN $2 AND $3 GROUP BY status", [learnerId, term.starts_on, term.ends_on]);
  const attendance = Object.fromEntries(att.map((a) => [a.status, a.n])) as Record<string, number>;
  const rep = await db.one(`SELECT v.teacher_summary FROM report_versions v JOIN reports r ON r.id=v.report_id WHERE r.learner_id=$1 AND r.term_id=$2 AND v.state='published' ORDER BY v.version_no DESC LIMIT 1`, [learnerId, term.id]);

  // Class position is OFF unless the school turns it on in settings. It is computed only from learners who have scored results.
  let position: { rank: number; of: number } | null = null;
  if (school.settings?.report_rank === true && enr) {
    const all = await db.q(`SELECT m.learner_id, avg(m.score / e.out_of * 100)::float AS pct FROM exams e JOIN exam_marks m ON m.exam_id=e.id AND m.state='scored'
      JOIN enrolments en ON en.learner_id=m.learner_id AND en.stream_id=$2 AND en.status='active' WHERE e.school_id=$1 AND e.term_id=$3 AND e.status='published' GROUP BY m.learner_id`, [schoolId, enr.stream_id, term.id]);
    const mine = all.find((x) => x.learner_id === learnerId);
    if (mine) position = { rank: 1 + all.filter((x) => x.pct > mine.pct + 1e-9).length, of: all.length };
  }
  return {
    school: { name: school.name, county: school.county }, learner: { admission_no: learner.admission_no, first_name: learner.first_name, last_name: learner.last_name },
    class: enr ? { grade: enr.grade, stream: enr.stream } : null, term: { id: term.id, name: term.name, year: term.year, starts_on: term.starts_on, ends_on: term.ends_on },
    scheme: scheme ? { name: scheme.name } : null, subjects, attendance, teacher_summary: rep?.teacher_summary ?? null, position,
    notes: [
      "This is the school's own progress record. It is not a national (KNEC) assessment result.",
      "A subject level is calculated from the average of the scored exams in this term. Exams a learner was absent for, did not sit, or has no recorded score for are shown as such and are not counted as zero.",
      ...(position ? ["Class position is shown because the school has turned it on."] : []),
    ],
    signoff: ["Class teacher", "Principal / Head teacher", "Parent / Guardian"],
  };
}
