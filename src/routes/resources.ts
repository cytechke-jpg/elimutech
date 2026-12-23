import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, type AuthUser, type C, requireUser, requireSchool, requireOperator, sid, hasRole, canTeachStream, STAFF_ROLES } from "../authz";
import { body, text, uuid, oneOf, bad, conflict, notFound, forbidden, HttpError, isUuid } from "../http";
import { normaliseEmail } from "../config";
import { validateUpload, scanBytes, newKey, ALLOWED_TYPES } from "../storage";
import { sha256 } from "../crypto";
import { audit } from "../audit";

const KINDS = ["lesson_plan", "worksheet", "project", "rubric", "research_note", "reference_link"] as const;
const ORIGINS = ["teacher_created", "licensed_third_party"] as const;
const LICENCES = ["school_owned", "cc_by", "cc_by_sa", "cc_by_nc", "permission_granted", "official_link_only", "all_rights_reserved_link_only"] as const;
const LINK_ONLY = ["official_link_only", "all_rights_reserved_link_only"];
const REVIEW_ROLES = ["school_admin", "assessment_lead"] as const;

export function registerResources(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db, store } = d;
  const staffSchools = (u: AuthUser) => [...new Set(u.memberships.filter((m) => STAFF_ROLES.includes(m.role)).map((m) => m.school_id))];
  const reviewSchools = (u: AuthUser) => [...new Set(u.memberships.filter((m) => (REVIEW_ROLES as readonly string[]).includes(m.role)).map((m) => m.school_id))];
  const staffOnly = (u: AuthUser) => { if (!staffSchools(u).length) throw forbidden("The resource library is for school staff."); };

  const visible = (u: AuthUser) => ({
    sql: `(r.state='published' AND (r.school_id IS NULL OR r.school_id = ANY($V1))) OR r.owner_user_id = $V2 OR (r.state IN ('submitted','approved') AND r.school_id = ANY($V3))`,
    params: [staffSchools(u), u.id, reviewSchools(u)],
  });
  async function loadVisible(u: AuthUser, id: string) {
    const v = visible(u);
    const r = await db.one(`SELECT r.* FROM resources r WHERE r.id=$1 AND (${v.sql.replace("$V1", "$2").replace("$V2", "$3").replace("$V3", "$4")})`, [id, ...v.params]);
    if (!r) throw notFound();
    return r;
  }
  const isOwner = (u: AuthUser, r: any) => r.owner_user_id === u.id;
  const isReviewer = (u: AuthUser, r: any) => !!r.school_id && hasRole(u, r.school_id, ...REVIEW_ROLES);

  app.get("/api/resources", requireUser(), async (c) => {
    const u = c.get("user")!; staffOnly(u);
    const q = (c.req.query("q") || "").trim().slice(0, 100), v = visible(u);
    const f = (k: string) => c.req.query(k) || null;
    const scope = c.req.query("scope") === "mine" ? "mine" : "library";
    const params: unknown[] = [...v.params, q];
    const rows = await db.q(`SELECT r.id, r.kind, r.origin, r.title, r.description, r.language, r.licence, r.state, r.source_url, r.grade_code, r.version_no, r.school_id, r.owner_user_id = $2 AS mine,
          la.name_en AS area_en, o.code AS outcome_code, ($4 <> '' ) AND true AS searched
        FROM resources r LEFT JOIN cur_learning_areas la ON la.id=r.learning_area_id LEFT JOIN cur_outcomes o ON o.id=r.outcome_id
       WHERE (${v.sql.replace("$V1", "$1").replace("$V2", "$2").replace("$V3", "$3")})
         AND ($5 = 'mine' AND r.owner_user_id=$2 OR $5 = 'library' AND r.state='published')
         AND ($4 = '' OR r.tsv @@ websearch_to_tsquery('simple', $4))
         AND ($6::text IS NULL OR r.grade_code=$6) AND ($7::uuid IS NULL OR r.learning_area_id=$7) AND ($8::uuid IS NULL OR r.strand_id=$8) AND ($9::uuid IS NULL OR r.outcome_id=$9)
         AND ($10::text IS NULL OR r.language=$10 OR r.language='both') AND ($11::text IS NULL OR r.kind=$11) AND ($12::text IS NULL OR r.licence=$12) AND ($13::text IS NULL OR r.origin=$13)
       ORDER BY CASE WHEN $4 <> '' THEN ts_rank(r.tsv, websearch_to_tsquery('simple', $4)) END DESC NULLS LAST, r.title LIMIT 100`,
      [...params, scope, f("grade"), f("area"), f("strand"), f("outcome"), f("language"), f("kind"), f("licence"), f("origin")].map((x) => (x === "" ? "" : x)));
    return c.json({ resources: rows });
  });

  app.get("/api/resources/:id", requireUser(), async (c) => {
    const u = c.get("user")!; staffOnly(u);
    const r = await loadVisible(u, uuid(c.req.param("id")));
    const privileged = isOwner(u, r) || isReviewer(u, r);
    const files = await db.q(`SELECT id, original_name, mime, size_bytes, scan_status FROM resource_files WHERE resource_id=$1 ${privileged ? "" : "AND scan_status='clean'"} ORDER BY created_at`, [r.id]);
    const out: any = { resource: { ...r, tsv: undefined }, files, canEdit: isOwner(u, r), canReview: isReviewer(u, r) && !isOwner(u, r) };
    if (privileged) {
      out.reviews = await db.q("SELECT rr.decision, rr.feedback, rr.version_no, rr.created_at, u.name AS reviewer FROM resource_reviews rr JOIN users u ON u.id=rr.reviewer_id WHERE rr.resource_id=$1 ORDER BY rr.created_at", [r.id]);
      out.versions = await db.q("SELECT version_no, change_note, created_at FROM resource_versions WHERE resource_id=$1 ORDER BY version_no", [r.id]);
    }
    return c.json(out);
  });

  const fields = async (b: any, schoolId: string) => {
    const kind = oneOf(b.kind, KINDS, "Kind"), origin = oneOf(b.origin ?? "teacher_created", ORIGINS, "Origin"), licence = oneOf(b.licence, LICENCES, "Licence");
    const source_url = text(b.source_url, "Source link", { optional: true, max: 500 });
    if (source_url && !/^https?:\/\//i.test(source_url)) throw bad("The source link must start with http:// or https://.");
    if (kind === "reference_link" && !source_url) throw bad("A reference link needs a source link.");
    if (origin === "licensed_third_party" && !(b.rights_confirmed === true && text(b.rights_notes, "Rights notes", { optional: true }))) throw bad("Third-party material needs confirmed rights and a note saying where the permission or licence comes from.", "rights_required");
    if (licence === "school_owned" && origin !== "teacher_created") throw bad("Only teacher-created material can be school-owned.");
    const body_ = text(b.body, "Body", { optional: true, max: 20000 }) ?? "";
    if (LINK_ONLY.includes(licence) && body_.length > 600) throw bad("This licence is link-only: do not copy the content. Add a short note and the link.", "link_only");
    return { kind, origin, licence, source_url, body: body_, title: text(b.title, "Title", { max: 150 }), description: text(b.description, "Description", { optional: true, max: 800 }) ?? "", language: oneOf(b.language ?? "en", ["en", "sw", "both"] as const, "Language"),
      rights_confirmed: b.rights_confirmed === true, rights_notes: text(b.rights_notes, "Rights notes", { optional: true, max: 500 }),
      grade_code: b.grade_code ? oneOf(b.grade_code, ["PP1", "PP2", ...Array.from({ length: 12 }, (_, i) => `G${i + 1}`)] as const, "Grade") : null,
      learning_area_id: b.learning_area_id ? uuid(b.learning_area_id) : null, strand_id: b.strand_id ? uuid(b.strand_id) : null, outcome_id: b.outcome_id ? uuid(b.outcome_id) : null };
  };

  app.post("/api/resources", requireUser(), async (c) => {
    const u = c.get("user")!, b = await body(c), school = uuid(b.school_id, "school");
    if (!hasRole(u, school, "teacher", "assessment_lead", "school_admin")) throw forbidden();
    const f = await fields(b, school);
    const r = await db.one(`INSERT INTO resources (school_id, owner_user_id, kind, origin, title, description, body, language, licence, rights_confirmed, rights_notes, source_url, grade_code, learning_area_id, strand_id, outcome_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`, [school, u.id, f.kind, f.origin, f.title, f.description, f.body, f.language, f.licence, f.rights_confirmed, f.rights_notes, f.source_url, f.grade_code, f.learning_area_id, f.strand_id, f.outcome_id]);
    await audit(db, { actor: u.id, school, action: "resource.created", type: "resource", id: r.id });
    return c.json({ id: r.id }, 201);
  });

  app.put("/api/resources/:id", requireUser(), async (c) => {
    const u = c.get("user")!, r = await loadVisible(u, uuid(c.req.param("id")));
    if (!isOwner(u, r)) throw forbidden();
    if (r.state !== "draft") throw conflict("Only a draft can be edited. Use Revise to start a new version.");
    const f = await fields(await body(c), r.school_id);
    await db.q(`UPDATE resources SET kind=$2, origin=$3, title=$4, description=$5, body=$6, language=$7, licence=$8, rights_confirmed=$9, rights_notes=$10, source_url=$11, grade_code=$12, learning_area_id=$13, strand_id=$14, outcome_id=$15, updated_at=now() WHERE id=$1`,
      [r.id, f.kind, f.origin, f.title, f.description, f.body, f.language, f.licence, f.rights_confirmed, f.rights_notes, f.source_url, f.grade_code, f.learning_area_id, f.strand_id, f.outcome_id]);
    return c.json({ ok: true });
  });

  app.post("/api/resources/:id/files", requireUser(), async (c) => {
    const u = c.get("user")!, r = await loadVisible(u, uuid(c.req.param("id")));
    if (!isOwner(u, r)) throw forbidden();
    if (r.state !== "draft") throw conflict("Files can only be added to a draft.");
    if (LINK_ONLY.includes(r.licence)) throw bad("This resource is link-only. Files cannot be uploaded for it.", "link_only");
    if (r.origin === "licensed_third_party" && !r.rights_confirmed) throw bad("Confirm the rights before uploading third-party files.", "rights_required");
    const file = (await c.req.parseBody())["file"];
    if (!(file instanceof File)) throw bad("Attach a file.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const problem = validateUpload(file.type, bytes);
    if (problem) throw bad(problem, "bad_file");
    const key = newKey(`resources/${r.school_id}`);
    await store.put(key, bytes, file.type);
    const row = await db.one(`INSERT INTO resource_files (resource_id, storage_key, original_name, mime, size_bytes, sha256, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [r.id, key, text(file.name.replace(/[^\w.\- ]/g, "_"), "File name", { max: 120 }), file.type, bytes.length, sha256(bytes), u.id]);
    // Quarantined by default; the built-in scan runs immediately. Only "clean" files can ever be downloaded by others.
    const status = scanBytes(bytes);
    await db.q("UPDATE resource_files SET scan_status=$2 WHERE id=$1", [row.id, status]);
    if (status === "rejected") { await store.delete(key); await db.q("DELETE FROM resource_files WHERE id=$1", [row.id]); }
    await audit(db, { actor: u.id, school: r.school_id, action: "resource.file_uploaded", type: "resource", id: r.id, detail: { scan: status } });
    if (status === "rejected") throw bad("The file was rejected by the safety scan.", "scan_rejected");
    return c.json({ id: row.id, scan_status: status }, 201);
  });

  app.get("/api/resource-files/:fid", requireUser(), async (c) => {
    const u = c.get("user")!; staffOnly(u);
    const f = await db.one("SELECT * FROM resource_files WHERE id=$1", [uuid(c.req.param("fid"))]);
    if (!f) throw notFound();
    const r = await loadVisible(u, f.resource_id); // authorisation happens now, not at upload time
    if (r.state === "withdrawn") throw notFound();
    if (f.scan_status !== "clean") throw forbidden("This file has not passed the safety scan.");
    if (r.state !== "published" && !isOwner(u, r) && !isReviewer(u, r)) throw notFound();
    const obj = await store.get(f.storage_key);
    if (!obj) throw notFound();
    return new Response(obj.body as any, { headers: { "Content-Type": f.mime, "Content-Disposition": `attachment; filename="${f.original_name.replace(/"/g, "")}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  });

  app.post("/api/resources/:id/submit", requireUser(), async (c) => {
    const u = c.get("user")!, r = await loadVisible(u, uuid(c.req.param("id")));
    if (!isOwner(u, r)) throw forbidden();
    if (r.state !== "draft") throw conflict("Only a draft can be submitted.");
    if (r.origin === "licensed_third_party" && !r.rights_confirmed) throw bad("Confirm the rights before submitting.", "rights_required");
    if (await db.one("SELECT 1 AS x FROM resource_files WHERE resource_id=$1 AND scan_status='quarantined'", [r.id])) throw conflict("Wait for the safety scan to finish.");
    const b = await body(c);
    await db.tx(async (t) => {
      await t.q("INSERT INTO resource_versions (resource_id, version_no, snapshot, change_note, created_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (resource_id, version_no) DO UPDATE SET snapshot=EXCLUDED.snapshot, change_note=EXCLUDED.change_note",
        [r.id, r.version_no, JSON.stringify({ ...r, tsv: undefined }), text(b.change_note, "Change note", { optional: true, max: 300 }), u.id]);
      await t.q("UPDATE resources SET state='submitted', updated_at=now() WHERE id=$1", [r.id]);
      await audit(t, { actor: u.id, school: r.school_id, action: "resource.submitted", type: "resource", id: r.id });
    });
    return c.json({ ok: true, state: "submitted" });
  });

  app.post("/api/resources/:id/review", requireUser(), async (c) => {
    const u = c.get("user")!, r = await loadVisible(u, uuid(c.req.param("id"))), b = await body(c);
    if (!isReviewer(u, r)) throw forbidden();
    if (isOwner(u, r)) throw forbidden("You cannot review your own resource.", "self_review");
    if (r.state !== "submitted") throw conflict("This resource is not waiting for review.");
    const decision = oneOf(b.decision, ["approve", "request_changes", "reject"] as const, "Decision");
    const feedback = text(b.feedback, "Feedback", { optional: decision === "approve", max: 600 });
    if (decision === "approve" && !(r.origin === "teacher_created" || r.rights_confirmed)) throw bad("Rights are not confirmed.", "rights_required");
    const next = decision === "approve" ? "approved" : decision === "reject" ? "withdrawn" : "draft";
    await db.tx(async (t) => {
      await t.q("INSERT INTO resource_reviews (resource_id, version_no, reviewer_id, decision, feedback) VALUES ($1,$2,$3,$4,$5)", [r.id, r.version_no, u.id, decision, feedback]);
      await t.q("UPDATE resources SET state=$2, updated_at=now() WHERE id=$1", [r.id, next]);
      await audit(t, { actor: u.id, school: r.school_id, action: `resource.${decision}`, type: "resource", id: r.id });
    });
    return c.json({ ok: true, state: next });
  });

  app.post("/api/resources/:id/publish", requireUser(), async (c) => {
    const u = c.get("user")!, r = await loadVisible(u, uuid(c.req.param("id")));
    if (!isReviewer(u, r)) throw forbidden();
    if (r.state !== "approved") throw conflict("Only an approved resource can be published.");
    if (await db.one("SELECT 1 AS x FROM resource_files WHERE resource_id=$1 AND scan_status <> 'clean'", [r.id])) throw conflict("Every file must pass the safety scan first.");
    await db.q("UPDATE resources SET state='published', updated_at=now() WHERE id=$1", [r.id]);
    await audit(db, { actor: u.id, school: r.school_id, action: "resource.published", type: "resource", id: r.id });
    return c.json({ ok: true, state: "published" });
  });

  app.post("/api/resources/:id/withdraw", requireUser(), async (c) => {
    const u = c.get("user")!, r = await loadVisible(u, uuid(c.req.param("id")));
    if (!isOwner(u, r) && !isReviewer(u, r)) throw forbidden();
    await db.q("UPDATE resources SET state='withdrawn', updated_at=now() WHERE id=$1 AND state <> 'withdrawn'", [r.id]);
    await audit(db, { actor: u.id, school: r.school_id, action: "resource.withdrawn", type: "resource", id: r.id });
    return c.json({ ok: true });
  });
  // A new version of a published or withdrawn resource starts as a private draft; the old text stays in version history.
  app.post("/api/resources/:id/revise", requireUser(), async (c) => {
    const u = c.get("user")!, r = await loadVisible(u, uuid(c.req.param("id")));
    if (!isOwner(u, r)) throw forbidden();
    if (!["published", "withdrawn"].includes(r.state)) throw conflict("Only a published or withdrawn resource can be revised.");
    await db.q("UPDATE resources SET state='draft', version_no=version_no+1, updated_at=now() WHERE id=$1", [r.id]);
    return c.json({ ok: true, version: r.version_no + 1 });
  });

  // ---- Copyright / takedown ----
  app.post("/api/takedowns", async (c) => {
    if (!d.limit.public.take(d.ip(c))) throw new HttpError(429, "Too many requests. Please wait a few minutes.");
    const b = await body(c), email = normaliseEmail(b.requester_email);
    if (!email) throw bad("Enter a valid email address.");
    const rid = uuid(b.resource_id, "resource");
    if (!(await db.one("SELECT 1 AS x FROM resources WHERE id=$1 AND state='published'", [rid]))) throw notFound();
    const t = await db.one("INSERT INTO takedown_requests (resource_id, requester_name, requester_email, claim) VALUES ($1,$2,$3,$4) RETURNING id", [rid, text(b.requester_name, "Name", { max: 100 }), email, text(b.claim, "Claim", { min: 20, max: 1500 })]);
    return c.json({ id: t.id, message: "Thank you. The school's reviewers have been told and will respond." }, 201);
  });
  app.get("/api/schools/:sid/takedowns", requireUser(), requireSchool(...REVIEW_ROLES), async (c) =>
    c.json({ takedowns: await db.q(`SELECT t.id, t.requester_name, t.requester_email, t.claim, t.status, t.created_at, r.id AS resource_id, r.title FROM takedown_requests t JOIN resources r ON r.id=t.resource_id WHERE r.school_id=$1 ORDER BY t.created_at DESC LIMIT 100`, [sid(c)]) }));
  app.post("/api/schools/:sid/takedowns/:id/resolve", requireUser(), requireSchool(...REVIEW_ROLES), async (c) => {
    const u = c.get("user")!, b = await body(c), decision = oneOf(b.decision, ["uphold", "dismiss"] as const, "Decision");
    const t = await db.one("SELECT t.id, t.resource_id FROM takedown_requests t JOIN resources r ON r.id=t.resource_id WHERE t.id=$1 AND r.school_id=$2 AND t.status='open'", [uuid(c.req.param("id")), sid(c)]);
    if (!t) throw notFound();
    await db.tx(async (tx) => {
      await tx.q("UPDATE takedown_requests SET status=$2, resolved_by=$3, resolved_at=now(), resolution_note=$4 WHERE id=$1", [t.id, decision === "uphold" ? "upheld" : "dismissed", u.id, text(b.note, "Note", { optional: true, max: 500 })]);
      if (decision === "uphold") await tx.q("UPDATE resources SET state='withdrawn', updated_at=now() WHERE id=$1", [t.resource_id]);
      await audit(tx, { actor: u.id, school: sid(c), action: `takedown.${decision}`, type: "resource", id: t.resource_id });
    });
    return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/resources/queue", requireUser(), requireSchool(...REVIEW_ROLES), async (c) =>
    c.json({ queue: await db.q(`SELECT r.id, r.title, r.kind, r.origin, r.licence, r.version_no, u.name AS owner, r.updated_at FROM resources r JOIN users u ON u.id=r.owner_user_id WHERE r.school_id=$1 AND r.state IN ('submitted','approved') ORDER BY r.updated_at`, [sid(c)]) }));

  // ---- Private collections with annotations ----
  app.post("/api/collections", requireUser(), async (c) => {
    const u = c.get("user")!; staffOnly(u);
    const r = await db.one("INSERT INTO collections (owner_user_id, school_id, name) VALUES ($1,$2,$3) RETURNING id", [u.id, staffSchools(u)[0], text((await body(c)).name, "Name", { max: 100 })]);
    return c.json({ id: r.id }, 201);
  });
  app.get("/api/collections", requireUser(), async (c) =>
    c.json({ collections: await db.q("SELECT c.id, c.name, (SELECT count(*)::int FROM collection_items i WHERE i.collection_id=c.id) AS items FROM collections c WHERE c.owner_user_id=$1 ORDER BY c.created_at DESC", [c.get("user")!.id]) }));
  const ownCollection = async (c: C) => { const r = await db.one("SELECT * FROM collections WHERE id=$1 AND owner_user_id=$2", [uuid(c.req.param("id")), c.get("user")!.id]); if (!r) throw notFound(); return r; };
  app.get("/api/collections/:id", requireUser(), async (c) => {
    const col = await ownCollection(c), u = c.get("user")!, v = visible(u);
    return c.json({ collection: col, items: await db.q(`SELECT r.id, r.title, r.kind, r.state, i.annotation FROM collection_items i JOIN resources r ON r.id=i.resource_id WHERE i.collection_id=$1 AND r.state <> 'withdrawn' AND (${v.sql.replace("$V1", "$2").replace("$V2", "$3").replace("$V3", "$4")})`, [col.id, ...v.params]) });
  });
  app.put("/api/collections/:id/items/:rid", requireUser(), async (c) => {
    const col = await ownCollection(c), u = c.get("user")!, r = await loadVisible(u, uuid(c.req.param("rid")));
    await db.q(`INSERT INTO collection_items (collection_id, resource_id, annotation) VALUES ($1,$2,$3) ON CONFLICT (collection_id, resource_id) DO UPDATE SET annotation=EXCLUDED.annotation`, [col.id, r.id, text((await body(c)).annotation, "Annotation", { optional: true, max: 1000 }) ?? ""]);
    return c.json({ ok: true });
  });
  app.delete("/api/collections/:id/items/:rid", requireUser(), async (c) => {
    const col = await ownCollection(c);
    await db.q("DELETE FROM collection_items WHERE collection_id=$1 AND resource_id=$2", [col.id, uuid(c.req.param("rid"))]);
    return c.json({ ok: true });
  });

  // Associate a visible resource with an assessment task the teacher may work on.
  app.post("/api/schools/:sid/tasks/:tid/resources", requireUser(), requireSchool("school_admin", "assessment_lead", "teacher"), async (c) => {
    const u = c.get("user")!, task = await db.one("SELECT * FROM assessment_tasks WHERE id=$1 AND school_id=$2", [uuid(c.req.param("tid")), sid(c)]);
    if (!task || !(await canTeachStream(db, u, sid(c), task.stream_id, task.learning_area_id))) throw notFound();
    const r = await loadVisible(u, uuid((await body(c)).resource_id, "resource"));
    if (r.state !== "published") throw bad("Only published resources can be linked to a task.");
    await db.q("INSERT INTO task_resources (task_id, resource_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [task.id, r.id]);
    return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/tasks/:tid/resources", requireUser(), requireSchool("school_admin", "assessment_lead", "teacher"), async (c) =>
    c.json({ resources: await db.q(`SELECT r.id, r.title, r.kind FROM task_resources x JOIN resources r ON r.id=x.resource_id JOIN assessment_tasks t ON t.id=x.task_id WHERE x.task_id=$1 AND t.school_id=$2 AND r.state='published'`, [uuid(c.req.param("tid")), sid(c)]) }));
}
