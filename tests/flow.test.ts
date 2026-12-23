// The complete pilot flow, end to end, through the real HTTP routes against a real PostgreSQL database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";

const world = await createWorld();
after(() => world.close());

test("complete flow: invite -> enrol -> verify guardian -> assess -> publish -> read & ask -> resource approved", async () => {
  const w = await world.school("flow");
  const [amani] = w.learners;

  // 1. school admin invited the teacher (done in setup); teacher enrolled learners with permission (done in setup)
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/learners`)).data.learners.length, 2);

  // 2. school verifies a guardian link: before verification the guardian has no access
  const p = await w.teacher.post(`/api/schools/${w.sid}/learners/${amani.id}/guardian-links`, { guardian_email: "mama@family.test", relationship: "Mother" });
  assert.equal(p.status, 201);
  const v = await w.admin.post(`/api/schools/${w.sid}/guardian-links/${p.data.id}/verify`, { identity_checked: true });
  assert.equal(v.status, 200);
  const g = await w.accept("mama@family.test", "Mama Amani");
  assert.equal((await g.get("/api/parent/children")).data.children.length, 1);

  // 3. teacher records evidence, reviewer publishes
  const rep = await world.publishedReport(w, amani.id);

  // 4. guardian reads the published report and the explanation
  const prog = (await g.get(`/api/parent/children/${amani.id}/progress`)).data;
  assert.equal(prog.latest.term, "Term 3");
  assert.equal(prog.latest.toPractise.length, 1);
  assert.equal(prog.latest.strengths.length, 1);
  assert.equal(prog.latest.notYetEvidenced.length, 1, "not_assessed is shown separately, not as low performance");
  const ex = (await g.get(`/api/parent/children/${amani.id}/reports/${rep.reportId}/explain`)).data.explanation;
  assert.equal(ex.wordingReviewedBySchool, false, "wording is not shown as reviewed until the school approves it");
  await w.lead.post(`/api/schools/${w.sid}/content/approve`, { kind: "template", all: true });
  await w.lead.post(`/api/schools/${w.sid}/content/approve`, { kind: "home_activity", all: true });
  const ex2 = (await g.get(`/api/parent/children/${amani.id}/reports/${rep.reportId}/explain`)).data.explanation;
  assert.equal(ex2.wordingReviewedBySchool, true);
  assert.ok(ex2.toPractise[0].next.activity.text.length > 10);
  assert.match(ex2.limits, /not a national assessment result/);

  // 5. guardian asks a curriculum question and gets a cited answer
  const ask = await g.post("/api/guide/ask", { question: "What are the seven core competencies?", lang: "en" });
  assert.equal(ask.data.kind, "answer");
  assert.ok(ask.data.answers[0].citation.url.startsWith("https://kicd.ac.ke/"));

  // 6. teacher uploads a resource, an authorised reviewer approves and publishes it
  const res = await w.teacher.post("/api/resources", { school_id: w.sid, kind: "worksheet", title: "Fractions with chapati", description: "Halves and quarters", body: "Cut a chapati.", language: "en", licence: "school_owned", grade_code: "G4" });
  assert.equal(res.status, 201);
  const up = await w.teacher.upload(`/api/resources/${res.data.id}/files`, { name: "worksheet.pdf", type: "application/pdf", bytes: "%PDF-1.4 synthetic" });
  assert.equal(up.status, 201);
  assert.equal((await w.teacher.post(`/api/resources/${res.data.id}/submit`, {})).status, 200);
  assert.equal((await w.lead.post(`/api/resources/${res.data.id}/review`, { decision: "approve" })).data.state, "approved");
  assert.equal((await w.lead.post(`/api/resources/${res.data.id}/publish`)).status, 200);
  const found = await w.teacher.get(`/api/resources?q=chapati`);
  assert.ok(found.data.resources.some((r: any) => r.id === res.data.id));
});
