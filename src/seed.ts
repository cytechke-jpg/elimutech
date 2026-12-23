import type { Db } from "./db";
import { COMPETENCIES, COMPETENCY_SOURCE, SCALE, PILOT_VERSION, PILOT_TREE, KB_SOURCES, KB_CHUNKS, FAQ, TEMPLATES, OFFICIAL_LINKS } from "./reference-data";
import { looksLikeInstruction } from "./guide-core";

/** Idempotent. Loads reference content. Never marks anything official and never touches users or schools. */
export async function seedReference(db: Db) {
  await db.tx(async (t) => {
    for (const [code, en, sw] of COMPETENCIES) await t.q("INSERT INTO core_competencies (code,name_en,name_sw,source_url) VALUES ($1,$2,$3,$4) ON CONFLICT (code) DO NOTHING", [code, en, sw, COMPETENCY_SOURCE]);
    await t.q("INSERT INTO rating_scales (code,name,source_note) VALUES ($1,$2,$3) ON CONFLICT (code) DO NOTHING", [SCALE.code, SCALE.name, SCALE.note]);
    for (const [code, rank, en, sw, pen, psw] of SCALE.levels) await t.q("INSERT INTO rating_levels (scale_code,code,rank,label_en,label_sw,plain_en,plain_sw) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING", [SCALE.code, code, rank, en, sw, pen, psw]);

    let v = await t.one("SELECT id FROM curriculum_versions WHERE code=$1", [PILOT_VERSION.code]);
    if (!v) {
      v = await t.one(`INSERT INTO curriculum_versions (code,title,publisher,source_url,applies_to,status,is_official,notes) VALUES ($1,$2,$3,$4,$5,'draft',false,$6) RETURNING id`,
        [PILOT_VERSION.code, PILOT_VERSION.title, PILOT_VERSION.publisher, PILOT_VERSION.source_url, PILOT_VERSION.applies_to, "Illustrative content written for the pilot. Not verified against KICD designs. An administrator with curriculum authority must verify and record a reviewer before it can be shown as official."]);
      for (const a of PILOT_TREE) {
        const area = await t.one("INSERT INTO cur_learning_areas (version_id,code,name_en,name_sw,stage,grade_codes) VALUES ($1,$2,$3,$4,'upper_primary','{G4}') RETURNING id", [v.id, a.code, a.en, a.sw]);
        for (const s of a.strands) {
          const strand = await t.one("INSERT INTO cur_strands (learning_area_id,code,name_en,name_sw) VALUES ($1,$2,$3,$4) RETURNING id", [area.id, s.code, s.en, s.sw]);
          for (const ss of s.subs) {
            const sub = await t.one("INSERT INTO cur_substrands (strand_id,code,name_en,name_sw) VALUES ($1,$2,$3,$4) RETURNING id", [strand.id, ss.code, ss.en, ss.sw]);
            for (const o of ss.outcomes) {
              const out = await t.one("INSERT INTO cur_outcomes (substrand_id,code,grade_code,statement_en,statement_sw) VALUES ($1,$2,'G4',$3,$4) RETURNING id", [sub.id, o.code, o.en, o.sw]);
              for (const [cc, why] of o.competencies) await t.q("INSERT INTO outcome_competencies (outcome_id,competency_code,rationale) VALUES ($1,$2,$3)", [out.id, cc, why]);
              const rub = await t.one("INSERT INTO cur_rubrics (outcome_id,scale_code,source_url) VALUES ($1,$2,$3) RETURNING id", [out.id, SCALE.code, PILOT_VERSION.source_url]);
              const d: Record<string, [string, string]> = {
                EE: [`The learner ${o.skill_en} accurately and confidently, and applies it to new situations.`, `Mwanafunzi ${o.skill_sw} kwa usahihi na ujasiri, na anaitumia katika hali mpya.`],
                ME: [`The learner ${o.skill_en} correctly in familiar situations.`, `Mwanafunzi ${o.skill_sw} ipasavyo katika hali anazozizoea.`],
                AE: [`The learner ${o.skill_en} with some help or with occasional errors.`, `Mwanafunzi ${o.skill_sw} kwa msaada fulani au kwa makosa ya hapa na pale.`],
                BE: [`The learner needs substantial support to show that they ${o.skill_en.replace(/^(\w+)s /, "$1 ")}.`, `Mwanafunzi anahitaji msaada mwingi kuonyesha kwamba ${o.skill_sw}.`],
              };
              for (const [lv, [en, sw]] of Object.entries(d)) await t.q("INSERT INTO cur_rubric_descriptors (rubric_id,level_code,descriptor_en,descriptor_sw) VALUES ($1,$2,$3,$4)", [rub.id, lv, en, sw]);
              await t.q("INSERT INTO home_activities (outcome_id,text_en,text_sw,materials_en,materials_sw,status,reviewed_by) VALUES ($1,$2,$3,$4,$5,'draft',NULL)", [out.id, o.home_en, o.home_sw, o.mat_en, o.mat_sw]);
            }
          }
        }
      }
    }

    if (!(await t.one("SELECT 1 AS x FROM kb_sources LIMIT 1"))) {
      const ids: Record<string, string> = {};
      for (const s of KB_SOURCES) {
        const r = await t.one("INSERT INTO kb_sources (title,publisher,url,applicability,status,approved_by,approved_on,educator_evaluation) VALUES ($1,$2,$3,$4,$5,$6,$7,'not_evaluated') RETURNING id",
          [s.title, s.publisher, s.url, s.applicability, s.status, s.status === "approved" ? "ElimuTecH pilot seed (not yet evaluated by Kenyan educators)" : null, s.status === "approved" ? new Date().toISOString().slice(0, 10) : null]);
        ids[s.key] = r.id;
      }
      const chunkId: Record<string, Record<string, string>> = {};
      for (const c of KB_CHUNKS) for (const lang of ["en", "sw"] as const) {
        const body = c[lang];
        const r = await t.one("INSERT INTO kb_chunks (source_id,lang,locator,topic,body,flagged) VALUES ($1,$2,NULL,$3,$4,$5) RETURNING id", [ids[c.source], lang, c.topic, body, looksLikeInstruction(body)]);
        (chunkId[c.topic] ||= {})[lang] = r.id;
      }
      for (const f of FAQ) for (const lang of ["en", "sw"] as const) for (const q of f[lang]) {
        const body = KB_CHUNKS.find((c) => c.topic === f.topic)![lang];
        await t.q("INSERT INTO faq_entries (lang,question,answer,chunk_id) VALUES ($1,$2,$3,$4)", [lang, q, body, chunkId[f.topic][lang]]);
      }
    }

    if (!(await t.one("SELECT 1 AS x FROM explain_templates LIMIT 1")))
      for (const tpl of TEMPLATES) await t.q("INSERT INTO explain_templates (kind,level_code,lang,body,status) VALUES ($1,$2,$3,$4,'draft')", [tpl.kind, tpl.level_code, tpl.lang, tpl.body]);

    for (const l of OFFICIAL_LINKS) {
      if (await t.one("SELECT 1 AS x FROM resources WHERE source_url=$1 AND origin='official'", [l.url])) continue;
      await t.q(`INSERT INTO resources (school_id, owner_user_id, kind, origin, title, description, language, licence, rights_confirmed, rights_notes, source_url, state)
        VALUES (NULL, NULL, $1, 'official', $2, $3, 'en', 'official_link_only', true, 'Link only. No content is copied.', $4, 'published')`, [l.kind, l.title, l.description, l.url]);
    }
  });
}
