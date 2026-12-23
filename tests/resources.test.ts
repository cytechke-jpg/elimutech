import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";

const world = await createWorld();
after(() => world.close());
const PDF = { name: "plan.pdf", type: "application/pdf", bytes: "%PDF-1.4 synthetic lesson plan" };

async function published(w: any, title: string, extra: any = {}) {
  const r = await w.teacher.post("/api/resources", { school_id: w.sid, kind: "lesson_plan", title, description: "desc", body: "Zanzibar spice trade lesson", language: "en", licence: "school_owned", ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  await w.teacher.upload(`/api/resources/${r.data.id}/files`, PDF);
  await w.teacher.post(`/api/resources/${r.data.id}/submit`, {});
  await w.lead.post(`/api/resources/${r.data.id}/review`, { decision: "approve" });
  await w.lead.post(`/api/resources/${r.data.id}/publish`);
  return r.data.id as string;
}

test("states: draft -> submitted -> approved -> published -> withdrawn, with reviewer feedback and versions", async () => {
  const w = await world.school("rs1");
  const r = await w.teacher.post("/api/resources", { school_id: w.sid, kind: "worksheet", title: "Measuring length", body: "Use a ruler", language: "both", licence: "school_owned" });
  const id = r.data.id;
  assert.equal((await w.lead.post(`/api/resources/${id}/review`, { decision: "approve" })).status, 404, "a reviewer cannot even see a draft");
  assert.equal((await w.lead.post(`/api/resources/${id}/publish`)).status, 404);
  await w.teacher.post(`/api/resources/${id}/submit`, { change_note: "first version" });
  assert.equal((await w.teacher.post(`/api/resources/${id}/review`, { decision: "approve" })).status, 403, "owner cannot review own work");
  const rc = await w.lead.post(`/api/resources/${id}/review`, { decision: "request_changes" });
  assert.equal(rc.status, 400, "feedback required when asking for changes");
  assert.equal((await w.lead.post(`/api/resources/${id}/review`, { decision: "request_changes", feedback: "Add the grade and a Kiswahili title" })).data.state, "draft");
  const detail = (await w.teacher.get(`/api/resources/${id}`)).data;
  assert.equal(detail.reviews[0].feedback, "Add the grade and a Kiswahili title");
  await w.teacher.post(`/api/resources/${id}/submit`, {});
  await w.lead.post(`/api/resources/${id}/review`, { decision: "approve" });
  await w.lead.post(`/api/resources/${id}/publish`);
  assert.equal((await w.teacher.get(`/api/resources/${id}`)).data.resource.state, "published");
  await w.teacher.post(`/api/resources/${id}/withdraw`);
  assert.equal((await w.teacher.get("/api/resources?q=ruler")).data.resources.length, 0, "withdrawn disappears from search");
  await w.teacher.post(`/api/resources/${id}/revise`);
  const v = (await w.teacher.get(`/api/resources/${id}`)).data;
  assert.equal(v.resource.version_no, 2); assert.equal(v.resource.state, "draft"); assert.ok(v.versions.length >= 1);
});

test("rights: third-party needs confirmation and a note; link-only licences cannot carry copied content or files", async () => {
  const w = await world.school("rs2");
  const base = { school_id: w.sid, kind: "worksheet", title: "Borrowed sheet", language: "en", licence: "cc_by", origin: "licensed_third_party" };
  assert.equal((await w.teacher.post("/api/resources", base)).data.code, "rights_required");
  const ok = await w.teacher.post("/api/resources", { ...base, rights_confirmed: true, rights_notes: "CC BY 4.0, see source page", source_url: "https://example.org/sheet" });
  assert.equal(ok.status, 201);
  const link = await w.teacher.post("/api/resources", { school_id: w.sid, kind: "reference_link", title: "Publisher page", language: "en", licence: "all_rights_reserved_link_only", source_url: "https://example.org/book", body: "x".repeat(700) });
  assert.equal(link.data.code, "link_only");
  const l2 = await w.teacher.post("/api/resources", { school_id: w.sid, kind: "reference_link", title: "Publisher page", language: "en", licence: "all_rights_reserved_link_only", source_url: "https://example.org/book" });
  assert.equal((await w.teacher.upload(`/api/resources/${l2.data.id}/files`, PDF)).data.code, "link_only");
  assert.equal((await w.teacher.post("/api/resources", { school_id: w.sid, kind: "worksheet", title: "Mine", language: "en", licence: "school_owned", origin: "official" })).status, 400, "teachers cannot create official content");
});

test("files: quarantine, scan, validation; downloads authorised at access time", async () => {
  const w = await world.school("rs3");
  const r = await w.teacher.post("/api/resources", { school_id: w.sid, kind: "worksheet", title: "File test", language: "en", licence: "school_owned" });
  const id = r.data.id;
  assert.equal((await w.teacher.upload(`/api/resources/${id}/files`, { name: "a.html", type: "text/html", bytes: "<script>1</script>" })).status, 400);
  assert.equal((await w.teacher.upload(`/api/resources/${id}/files`, { name: "p.txt", type: "text/plain", bytes: "<script>alert(1)</script>" })).data.code, "scan_rejected");
  const f = await w.teacher.upload(`/api/resources/${id}/files`, PDF);
  const url = `/api/resource-files/${f.data.id}`;
  assert.equal((await w.teacher.call("GET", url)).status, 200, "owner can read own file");
  const peer = await w.invite(`peer-rs3@school.test`, "teacher", "Peer Teacher");
  assert.equal((await peer.get(url)).status, 404, "draft is private to its owner and reviewers");
  assert.equal((await w.lead.get(url)).status, 404, "reviewers see it only once submitted");
  await world.db.q("UPDATE resource_files SET scan_status='quarantined' WHERE id=$1", [f.data.id]);
  assert.equal((await w.teacher.post(`/api/resources/${id}/submit`, {})).status, 409, "cannot submit while quarantined");
  assert.equal((await w.teacher.get(url)).status, 403, "quarantined files cannot be downloaded");
  await world.db.q("UPDATE resource_files SET scan_status='clean' WHERE id=$1", [f.data.id]);
  await w.teacher.post(`/api/resources/${id}/submit`, {});
  assert.equal((await w.lead.get(url)).status, 200, "reviewer can read a submitted, clean file");
  assert.equal((await peer.get(url)).status, 404, "still not published");
  await w.lead.post(`/api/resources/${id}/review`, { decision: "approve" });
  await w.lead.post(`/api/resources/${id}/publish`);
  assert.equal((await peer.get(url)).status, 200, "published: colleagues at the school can download");
  const other = await world.school("rs3b");
  assert.equal((await other.teacher.get(url)).status, 404, "another school cannot");
  assert.equal((await world.client().get(url)).status, 401);
  await w.lead.post(`/api/resources/${id}/withdraw`);
  assert.equal((await peer.get(url)).status, 404, "withdrawal blocks access immediately");
});

test("search: full-text and filters; school resources are not visible to other schools; guardians cannot use the library", async () => {
  const a = await world.school("rs4"), b = await world.school("rs4b");
  const id = await published(a, "Zanzibar spices lesson", { grade_code: "G4", language: "sw", learning_area_id: a.area("MATH") });
  assert.equal((await a.teacher.get("/api/resources?q=zanzibar")).data.resources.length, 1);
  assert.equal((await a.teacher.get("/api/resources?q=zanzibar&grade=G5")).data.resources.length, 0);
  assert.equal((await a.teacher.get(`/api/resources?q=zanzibar&grade=G4&language=sw&area=${a.area("MATH")}&licence=school_owned&kind=lesson_plan`)).data.resources.length, 1);
  assert.equal((await a.teacher.get("/api/resources?q=zanzibar&language=en")).data.resources.length, 0);
  assert.equal((await b.teacher.get("/api/resources?q=zanzibar")).data.resources.length, 0);
  assert.equal((await b.teacher.get(`/api/resources/${id}`)).status, 404);
  const official = (await b.teacher.get("/api/resources?kind=reference_link")).data.resources;
  assert.ok(official.length >= 3 && official.every((r: any) => r.origin === "official" && r.licence === "official_link_only"));
  const g = await world.guardian(a, a.learners[0].id, "g-rs4@family.test");
  assert.equal((await g.client.get("/api/resources")).status, 403);
});

test("learner evidence never enters the shared library or search", async () => {
  const w = await world.school("rs5");
  const t = await w.teacher.post(`/api/schools/${w.sid}/tasks`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title: "Portfolio", task_type: "portfolio", outcome_ids: [w.outcomes[0].id] });
  await w.teacher.upload(`/api/schools/${w.sid}/tasks/${t.data.id}/evidence`, { name: "my-secret-portfolio.pdf", type: "application/pdf", bytes: "%PDF-1.4 uniqueportfoliotoken" }, { learner_id: w.learners[0].id });
  assert.equal((await w.teacher.get("/api/resources?q=portfolio")).data.resources.filter((r: any) => !r.origin || r.school_id).length, 0);
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM resource_files WHERE original_name='my-secret-portfolio.pdf'")).n, 0);
  const keys = (await world.db.q("SELECT storage_key FROM evidence_files")).map((r) => r.storage_key);
  assert.ok(keys.every((k) => k.startsWith("evidence/")));
});

test("takedown: public request, reviewer decides, upheld request withdraws the resource", async () => {
  const w = await world.school("rs6");
  const id = await published(w, "Contested worksheet");
  const anon = world.client();
  assert.equal((await anon.post("/api/takedowns", { resource_id: id, requester_name: "Publisher Ltd", requester_email: "legal@publisher.test", claim: "short" })).status, 400);
  const t = await anon.post("/api/takedowns", { resource_id: id, requester_name: "Publisher Ltd", requester_email: "legal@publisher.test", claim: "This worksheet copies pages 4-9 of our textbook without permission." });
  assert.equal(t.status, 201);
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/takedowns`)).status, 403);
  assert.equal((await w.lead.get(`/api/schools/${w.sid}/takedowns`)).data.takedowns.length, 1);
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/takedowns/${t.data.id}/resolve`, { decision: "uphold", note: "Removed pending proof of licence" })).status, 200);
  assert.equal((await w.teacher.get("/api/resources?q=zanzibar")).data.resources.length, 0);
  assert.equal((await w.teacher.get(`/api/resources/${id}`)).data.resource.state, "withdrawn");
});

test("collections are private; annotations stay with the owner; resources can be linked to a task", async () => {
  const w = await world.school("rs7");
  const id = await published(w, "Shared lesson");
  const col = await w.teacher.post("/api/collections", { name: "Term 3 fractions" });
  assert.equal((await w.teacher.put(`/api/collections/${col.data.id}/items/${id}`, { annotation: "Use before the practical" })).status, 200);
  assert.equal((await w.teacher.get(`/api/collections/${col.data.id}`)).data.items[0].annotation, "Use before the practical");
  assert.equal((await w.lead.get(`/api/collections/${col.data.id}`)).status, 404);
  const t = await w.teacher.post(`/api/schools/${w.sid}/tasks`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title: "T", task_type: "written", outcome_ids: [w.outcomes[0].id] });
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/tasks/${t.data.id}/resources`, { resource_id: id })).status, 200);
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/tasks/${t.data.id}/resources`)).data.resources.length, 1);
});
