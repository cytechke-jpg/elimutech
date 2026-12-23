import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, requireUser, requireOperator } from "../authz";
import { HttpError, body, text, oneOf, uuid, dateOnly, notFound, conflict } from "../http";
import { classifyIntent, scrubQuestion, queryTerms, tsQueryOf, looksLikeInstruction, buildProviderPrompt, type GuideAi } from "../guide-core";
import { audit } from "../audit";

const REFERRAL = {
  en: "Please ask your child's school, or check the official KICD, KNEC or Ministry of Education pages.",
  sw: "Tafadhali uliza shule ya mtoto wako, au angalia kurasa rasmi za KICD, KNEC au Wizara ya Elimu.",
};
const MESSAGES = {
  abstain: { en: "I could not find this in the approved sources, so I will not guess. ", sw: "Sikupata jibu hili kwenye vyanzo vilivyoidhinishwa, kwa hiyo sitakisia. " },
  write: { en: "The guide is read-only. It cannot change marks, publish reports or message learners. Those are done by your child's school.", sw: "Mwongozo huu ni wa kusoma tu. Hauwezi kubadilisha alama, kuchapisha ripoti au kutuma ujumbe kwa wanafunzi. Hayo hufanywa na shule ya mtoto wako." },
  placement: { en: "The guide does not recommend or decide pathways for any child. I can explain what the pathways are and where to verify current guidance.", sw: "Mwongozo huu haupendekezi wala kuamua njia kwa mtoto yeyote. Naweza kueleza njia ni zipi na mahali pa kuthibitisha mwongozo wa sasa." },
  learner: { en: "The guide does not have access to any child's records, and I will not ask for names or numbers. Open your child's report in ElimuTecH and choose Explain this report for an explanation of that report.", sw: "Mwongozo huu hauna ufikiaji wa kumbukumbu za mtoto yeyote, na sitaomba majina wala namba. Fungua ripoti ya mtoto wako ndani ya ElimuTecH kisha uchague Eleza ripoti hii kupata maelezo ya ripoti hiyo." },
};
const EVAL_NOTICE = {
  en: "Pilot guidance: these answers have not yet been evaluated with Kenyan educators. Confirm important points with the school.",
  sw: "Mwongozo wa majaribio: majibu haya bado hayajatathminiwa na walimu wa Kenya. Thibitisha mambo muhimu na shule.",
};
const YEARS_STALE = 4;

export function registerGuide(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db } = d;
  const ai: GuideAi | undefined = (d as any).guideAi;
  const log = (lang: string, outcome: string, source?: string | null) => db.q("INSERT INTO guide_log (lang, outcome, source_id) VALUES ($1,$2,$3)", [lang, outcome, source ?? null]).catch(() => {});

  const cite = (r: any) => ({
    title: r.source_title, publisher: r.publisher, url: r.url, section: r.locator || null, publishedOn: r.published_on, applicability: r.applicability,
    note: r.locator ? undefined : "Section or page not specified.",
    mayBeOutdated: r.published_on ? Date.now() - new Date(r.published_on).getTime() > YEARS_STALE * 365 * 864e5 : false,
  });

  app.post("/api/guide/ask", async (c) => {
    if (!d.limit.guide.take(d.ip(c))) throw new HttpError(429, "Too many questions. Please wait a minute.");
    const b = await body(c);
    const lang = oneOf(b.lang ?? "en", ["en", "sw"] as const, "Language");
    const question = String(b.question ?? "").trim().slice(0, 300);
    if (question.length < 3) throw new HttpError(400, "Type a question of at least a few words.");
    const intent = classifyIntent(question);
    if (intent !== "ask") {
      await log(lang, "refused");
      const key = intent === "refuse_write" ? "write" : intent === "refuse_placement" ? "placement" : "learner";
      return c.json({ kind: "refusal", message: MESSAGES[key][lang], referral: REFERRAL[lang], answers: [] });
    }
    const terms = queryTerms(scrubQuestion(question).replace(/\[(email|number|id)\]/g, " "));
    const tsq = tsQueryOf(terms);
    const abstain = async (why: string) => { await log(lang, "abstained"); return c.json({ kind: "abstain", message: MESSAGES.abstain[lang] + REFERRAL[lang], reason: why, answers: [] }); };
    if (!tsq) return abstain("no_search_terms");

    const search = async (l: string) => db.q(`SELECT k.id, k.topic, k.body, k.locator, k.lang, s.id AS source_id, s.title AS source_title, s.publisher, s.url, s.published_on, s.applicability, ts_rank(k.tsv, q) AS rank
        FROM kb_chunks k JOIN kb_sources s ON s.id = k.source_id, to_tsquery('simple', $2) q
       WHERE k.lang=$1 AND k.flagged = false AND s.status='approved' AND k.tsv @@ q ORDER BY rank DESC LIMIT 4`, [l, tsq]);
    let rows = await search(lang), languageFallback = false;
    if (!rows.length) { rows = await search(lang === "en" ? "sw" : "en"); languageFallback = rows.length > 0; }
    // Require real overlap, not a single incidental word, before answering.
    const need = Math.min(2, terms.length);
    const matched = (r: any) => terms.filter((t) => new RegExp(`(^|[^\\p{L}])${t.replace(/[^\p{L}\p{N}]/gu, "")}`, "iu").test(`${r.topic} ${r.body}`)).length;
    // At least two terms AND at least half of them must match, so one incidental word ("school", "term") cannot trigger an answer.
    rows = rows.filter((r) => matched(r) >= need && matched(r) >= terms.length / 2);
    if (!rows.length) return abstain("no_approved_source_matches");
    const top = rows.slice(0, 2);

    let answers = top.map((r) => ({ text: r.body, citation: cite(r), lang: r.lang }));
    const conflicting = new Set(top.map((r) => r.source_id)).size > 1;
    if (ai) {
      try {
        const out = await ai(buildProviderPrompt(question, top.map((r) => ({ id: r.id, title: r.source_title, body: r.body }))));
        const ids = new Set(top.map((r) => r.id));
        // The model may only cite what was retrieved. Anything else is discarded and the extractive answer stands.
        if (out.answer && out.cited.length && out.cited.every((x) => ids.has(x))) answers = [{ text: out.answer, citation: cite(top.find((r) => r.id === out.cited[0])), lang }, ...answers.slice(1)] as any;
      } catch { /* the AI service being down never blocks the answer */ }
    }
    await log(lang, "answered", top[0].source_id);
    return c.json({
      kind: "answer", answers, languageFallback,
      notice: EVAL_NOTICE[lang], mode: ai ? "assisted" : "extractive",
      caution: conflicting ? { en: "These points come from more than one source. If they seem to differ, ask the school.", sw: "Mambo haya yanatoka kwenye zaidi ya chanzo kimoja. Yakionekana kutofautiana, uliza shule." }[lang] : undefined,
      referral: REFERRAL[lang],
    }, 200, { "Cache-Control": "private, no-store" });
  });

  const faqQuery = async (lang: string, q: string) => {
    const tsq = tsQueryOf(queryTerms(q));
    return db.q(`SELECT f.id, f.question, f.answer, k.locator, s.title AS source_title, s.publisher, s.url, s.published_on, s.applicability
        FROM faq_entries f JOIN kb_chunks k ON k.id=f.chunk_id JOIN kb_sources s ON s.id=k.source_id
       WHERE f.lang=$1 AND k.flagged=false AND s.status='approved' AND ($2 = '' OR f.tsv @@ to_tsquery('simple', $2)) ORDER BY f.question LIMIT 30`, [lang, tsq]);
  };
  // No-AI fallback: always available, cacheable (identical for everyone, approved public guidance only).
  app.get("/api/guide/faq", async (c) => {
    if (!d.limit.guide.take(d.ip(c))) throw new HttpError(429, "Too many requests.");
    const lang = oneOf(c.req.query("lang") || "en", ["en", "sw"] as const, "Language");
    const rows = await faqQuery(lang, (c.req.query("q") || "").slice(0, 100));
    return c.json({ lang, notice: EVAL_NOTICE[lang], entries: rows.map((r) => ({ id: r.id, question: r.question, answer: r.answer, citation: cite(r) })) }, 200, { "Cache-Control": "public, max-age=300" });
  });
  app.get("/api/guide/sources", async (c) =>
    c.json({ sources: await db.q("SELECT id, title, publisher, url, published_on, applicability, educator_evaluation FROM kb_sources WHERE status='approved' ORDER BY publisher, title") }, 200, { "Cache-Control": "public, max-age=300" }));

  // ---- Knowledge base administration (platform operator; content only, no learner data) ----
  app.post("/api/operator/kb/sources", requireUser(), requireOperator(), async (c) => {
    const b = await body(c);
    const r = await db.one("INSERT INTO kb_sources (title, publisher, url, published_on, applicability) VALUES ($1,$2,$3,$4,$5) RETURNING id",
      [text(b.title, "Title", { max: 200 }), oneOf(b.publisher, ["KICD", "KNEC", "Ministry of Education"] as const, "Publisher"), text(b.url, "URL", { max: 500 }), dateOnly(b.published_on, "Published on", true), text(b.applicability, "Applicability", { max: 300 })]);
    return c.json({ id: r.id, status: "pending" }, 201);
  });
  app.post("/api/operator/kb/sources/:id/chunks", requireUser(), requireOperator(), async (c) => {
    const b = await body(c), t = text(b.body, "Text", { max: 2000 })!;
    const flagged = looksLikeInstruction(t);
    const r = await db.one("INSERT INTO kb_chunks (source_id, lang, locator, topic, body, flagged) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [uuid(c.req.param("id")), oneOf(b.lang, ["en", "sw"] as const, "Language"), text(b.locator, "Locator", { optional: true, max: 100 }), text(b.topic, "Topic", { max: 120 }), t, flagged]);
    return c.json({ id: r.id, flagged }, 201);
  });
  app.post("/api/operator/kb/sources/:id/status", requireUser(), requireOperator(), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const status = oneOf(b.status, ["approved", "retired", "pending"] as const, "Status");
    const ev = b.educator_evaluation ? oneOf(b.educator_evaluation, ["not_evaluated", "in_progress", "passed"] as const, "Evaluation") : null;
    const r = await db.one(`UPDATE kb_sources SET status=$2, educator_evaluation=COALESCE($3, educator_evaluation), approved_by = CASE WHEN $2='approved' THEN $4 ELSE approved_by END, approved_on = CASE WHEN $2='approved' THEN current_date ELSE approved_on END WHERE id=$1 RETURNING id`,
      [uuid(c.req.param("id")), status, ev, u.name]);
    if (!r) throw notFound();
    await audit(db, { actor: u.id, action: "kb.source_status", type: "kb_source", id: r.id, detail: { status, ev } });
    return c.json({ ok: true });
  });
  app.get("/api/operator/guide-stats", requireUser(), requireOperator(), async (c) =>
    c.json({ stats: await db.q("SELECT lang, outcome, count(*)::int AS n FROM guide_log WHERE at > now() - interval '30 days' GROUP BY lang, outcome ORDER BY lang, outcome") }));
}
