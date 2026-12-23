import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, requireUser, requireOperator, requireSchool, sid } from "../authz";
import { body, text, uuid, dateOnly, oneOf, notFound, bad } from "../http";
import { audit } from "../audit";

export function registerCurriculum(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db } = d;

  app.get("/api/curriculum/versions", async (c) => c.json({
    versions: await db.q("SELECT id, code, title, publisher, source_url, published_on, effective_from, effective_to, applies_to, status, is_official, reviewer, reviewed_on FROM curriculum_versions ORDER BY code"),
    competencies: await db.q("SELECT code, name_en, name_sw, source_url FROM core_competencies ORDER BY code"),
    levels: await db.q("SELECT scale_code, code, rank, label_en, label_sw, plain_en, plain_sw FROM rating_levels ORDER BY scale_code, rank DESC"),
    scales: await db.q("SELECT code, name, source_note FROM rating_scales"),
  }, 200, { "Cache-Control": "public, max-age=300" }));

  // Outcomes with their competencies and rubric. Grade and area filters are optional.
  app.get("/api/curriculum/outcomes", async (c) => {
    const grade = c.req.query("grade") || null, area = c.req.query("area") || null, version = c.req.query("version") || null;
    const rows = await db.q(`SELECT o.id, o.code, o.grade_code, o.statement_en, o.statement_sw, ss.name_en AS substrand_en, ss.name_sw AS substrand_sw, st.id AS strand_id, st.name_en AS strand_en, st.name_sw AS strand_sw,
        la.id AS learning_area_id, la.code AS area_code, la.name_en AS area_en, la.name_sw AS area_sw, v.code AS version_code, v.is_official, v.status AS version_status, v.source_url,
        COALESCE((SELECT json_agg(json_build_object('code', cc.code, 'name_en', cc.name_en, 'name_sw', cc.name_sw, 'rationale', oc.rationale)) FROM outcome_competencies oc JOIN core_competencies cc ON cc.code=oc.competency_code WHERE oc.outcome_id=o.id), '[]') AS competencies
      FROM cur_outcomes o JOIN cur_substrands ss ON ss.id=o.substrand_id JOIN cur_strands st ON st.id=ss.strand_id JOIN cur_learning_areas la ON la.id=st.learning_area_id JOIN curriculum_versions v ON v.id=la.version_id
      WHERE v.status <> 'retired' AND ($1::text IS NULL OR o.grade_code=$1) AND ($2::text IS NULL OR la.code=$2) AND ($3::text IS NULL OR v.code=$3) ORDER BY la.code, o.code`, [grade, area, version]);
    return c.json({ outcomes: rows });
  });
  app.get("/api/curriculum/outcomes/:id/rubric", async (c) => {
    const r = await db.one("SELECT r.id, r.scale_code, r.source_url FROM cur_rubrics r WHERE r.outcome_id=$1", [uuid(c.req.param("id"))]);
    if (!r) throw notFound();
    const descriptors = await db.q(`SELECT d.level_code, d.descriptor_en, d.descriptor_sw, l.rank, l.label_en, l.label_sw, l.plain_en, l.plain_sw FROM cur_rubric_descriptors d JOIN rating_levels l ON l.scale_code=$2 AND l.code=d.level_code WHERE d.rubric_id=$1 ORDER BY l.rank DESC`, [r.id, r.scale_code]);
    return c.json({ rubric: r, descriptors });
  });

  // A school's assessment lead can record that the school has reviewed a version. That never makes it "official".
  app.post("/api/schools/:sid/curriculum/:vid/school-review", requireUser(), requireSchool("assessment_lead", "school_admin"), async (c) => {
    const u = c.get("user")!, v = await db.one("SELECT id, status FROM curriculum_versions WHERE id=$1", [uuid(c.req.param("vid"))]);
    if (!v || v.status === "retired") throw notFound();
    if (v.status === "draft") await db.q("UPDATE curriculum_versions SET status='school_reviewed', reviewer=$2, reviewed_on=current_date WHERE id=$1", [v.id, u.name]);
    await audit(db, { actor: u.id, school: sid(c), action: "curriculum.school_reviewed", type: "curriculum_version", id: v.id });
    return c.json({ ok: true });
  });
  // Only a named reviewer who has checked the source may mark a version official. The database enforces the required fields.
  app.post("/api/operator/curriculum/:vid/verify", requireUser(), requireOperator(), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const sourceUrl = text(b.source_url, "Source URL", { max: 500 })!;
    if (!/^https:\/\/([a-z0-9-]+\.)*(kicd\.ac\.ke|knec\.ac\.ke|education\.go\.ke)\//i.test(sourceUrl)) throw bad("The source must be an official KICD, KNEC or Ministry of Education https address.");
    const r = await db.one(`UPDATE curriculum_versions SET status='verified', is_official=true, source_url=$2, published_on=$3, effective_from=$4, effective_to=$5, reviewer=$6, reviewed_on=current_date
      WHERE id=$1 AND status <> 'retired' RETURNING id`, [uuid(c.req.param("vid")), sourceUrl, dateOnly(b.published_on, "Publication date"), dateOnly(b.effective_from, "Effective from", true), dateOnly(b.effective_to, "Effective to", true), text(b.reviewer, "Reviewer", { max: 100 })]);
    if (!r) throw notFound();
    await audit(db, { actor: u.id, action: "curriculum.verified", type: "curriculum_version", id: r.id, detail: { sourceUrl } });
    return c.json({ ok: true });
  });
}
