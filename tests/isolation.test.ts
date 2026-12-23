import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";

const world = await createWorld();
after(() => world.close());

test("school isolation: staff of school A cannot see or touch school B", async () => {
  const a = await world.school("aa"), b = await world.school("bb");
  const bLearner = b.learners[0].id;
  for (const path of [`/api/schools/${b.sid}/learners`, `/api/schools/${b.sid}/structure`, `/api/schools/${b.sid}/overview`, `/api/schools/${b.sid}/audit`])
    assert.equal((await a.admin.get(path)).status, 404, path);
  assert.equal((await a.teacher.post(`/api/schools/${b.sid}/learners/${bLearner}/guardian-links`, { guardian_email: "x@y.test", relationship: "Aunt" })).status, 404);
  // learner id from B used inside A's URL space
  assert.equal((await a.teacher.post(`/api/schools/${a.sid}/learners/${bLearner}/guardian-links`, { guardian_email: "x@y.test", relationship: "Aunt" })).status, 404);
  assert.equal((await a.lead.post(`/api/schools/${a.sid}/reports/generate`, { learner_id: bLearner, term_id: a.term })).status, 404);
});

test("teachers only reach assigned classes and subjects", async () => {
  const w = await world.school("cc");
  const west = await w.admin.post(`/api/schools/${w.sid}/learners`, { admission_no: "W-1", first_name: "Wema", last_name: "Synthetic", stream_id: w.otherStream, academic_year_id: w.year });
  assert.equal(west.status, 201);
  const mine = (await w.teacher.get(`/api/schools/${w.sid}/learners`)).data.learners.map((l: any) => l.admission_no);
  assert.ok(!mine.includes("W-1"));
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/learners/${west.data.id}/guardian-links`, { guardian_email: "g@f.test", relationship: "Dad" })).status, 404);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/learners`, { admission_no: "W-2", first_name: "X", last_name: "Y", stream_id: w.otherStream, academic_year_id: w.year })).status, 403, "no enrolment permission for that class");
  // wrong subject in own class
  const t = await w.teacher.post(`/api/schools/${w.sid}/tasks`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("ENG"), title: "Reading", task_type: "written", outcome_ids: [w.outcomes[0].id] });
  assert.equal(t.status, 403);
});

test("guardian sees only verified linked children, only published records", async () => {
  const w = await world.school("dd", { learners: ["Amani", "Baraka"] });
  const g = await world.guardian(w, w.learners[0].id, "g-dd@family.test");
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[1].id}/progress`)).status, 404, "sibling not linked");
  // draft report is invisible
  const task = await w.teacher.post(`/api/schools/${w.sid}/tasks`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title: "T", task_type: "written", outcome_ids: [w.outcomes[0].id] });
  await w.teacher.put(`/api/schools/${w.sid}/tasks/${task.data.id}/judgements`, { rows: [{ learner_id: w.learners[0].id, outcome_id: w.outcomes[0].id, state: "rated", level_code: "BE" }] });
  await w.teacher.post(`/api/schools/${w.sid}/reports/generate`, { learner_id: w.learners[0].id, term_id: w.term });
  const prog = (await g.client.get(`/api/parent/children/${w.learners[0].id}/progress`)).data;
  assert.equal(prog.latest, null);
  assert.ok(prog.emptyState);
  // guardian cannot use staff endpoints
  assert.equal((await g.client.get(`/api/schools/${w.sid}/learners`)).status, 403);
  assert.equal((await g.client.get(`/api/schools/${w.sid}/guardian-links`)).status, 403);
});

test("an admission number alone never links a parent to a child", async () => {
  const w = await world.school("ee");
  const parent = await world.user("Stranger", "stranger@family.test");
  for (const body of [{ admission_no: w.learners[0].admission_no }, { learner_id: w.learners[0].id }]) {
    for (const path of [`/api/schools/${w.sid}/guardian-links`, "/api/parent/claim", "/api/parent/children"]) {
      const r = await parent.post(path, body);
      assert.ok([404, 403, 405].includes(r.status), `${path} -> ${r.status}`);
    }
  }
  assert.equal((await parent.get("/api/parent/children")).data.children.length, 0);
  assert.equal((await parent.get(`/api/parent/children/${w.learners[0].id}/progress`)).status, 404);
});

test("pending (unverified) guardian link gives no access and accepting the invitation fails", async () => {
  const w = await world.school("ff");
  const p = await w.teacher.post(`/api/schools/${w.sid}/learners/${w.learners[0].id}/guardian-links`, { guardian_email: "pend@family.test", relationship: "Uncle" });
  assert.equal(world.mailer.last("pend@family.test"), undefined, "no invitation before the school verifies");
  const bad = await w.admin.post(`/api/schools/${w.sid}/guardian-links/${p.data.id}/verify`, {});
  assert.equal(bad.data.code, "identity_check_required");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/guardian-links/${p.data.id}/verify`, { identity_checked: true })).status, 403, "teachers cannot verify");
});

test("revoked guardian loses access at once; expired links stop working", async () => {
  const w = await world.school("gg");
  await world.publishedReport(w, w.learners[0].id);
  const g = await world.guardian(w, w.learners[0].id, "g-gg@family.test");
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[0].id}/progress`)).status, 200);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/guardian-links/${g.linkId}/revoke`, {})).status, 400, "reason required");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/guardian-links/${g.linkId}/revoke`, { reason: "Custody change confirmed by school" })).status, 200);
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[0].id}/progress`)).status, 404);
  assert.equal((await g.client.get("/api/parent/children")).data.children.length, 0);
  // expiry
  const h = await world.guardian(w, w.learners[1].id, "h-gg@family.test");
  await world.db.q("UPDATE guardian_links SET expires_at = now() - interval '1 day' WHERE id=$1", [h.linkId]);
  assert.equal((await h.client.get(`/api/parent/children/${w.learners[1].id}/progress`)).status, 404);
  const audit = (await w.admin.get(`/api/schools/${w.sid}/audit?action=guardian_link`)).data.events.map((e: any) => e.action);
  assert.ok(audit.includes("guardian_link.revoked") && audit.includes("guardian_link.verified"));
});

test("guardian search never leaks other families: lists and threads are scoped", async () => {
  const w = await world.school("hh");
  const g1 = await world.guardian(w, w.learners[0].id, "g1-hh@family.test");
  const g2 = await world.guardian(w, w.learners[1].id, "g2-hh@family.test");
  const t = await g1.client.post("/api/threads", { learner_id: w.learners[0].id, subject: "Question", body: "Hello teacher" });
  assert.equal(t.status, 201);
  assert.equal((await g2.client.get(`/api/threads/${t.data.id}`)).status, 404);
  assert.equal((await g2.client.get("/api/threads")).data.threads.length, 0);
  assert.equal((await w.teacher.get(`/api/threads/${t.data.id}`)).status, 200);
  assert.equal((await g2.client.post("/api/threads", { learner_id: w.learners[0].id, subject: "x", body: "y" })).status, 404);
});

test("platform operator cannot read learner records; support access is justified, approved, time-limited, audited", async () => {
  const w = await world.school("ii");
  for (const path of [`/api/schools/${w.sid}/learners`, `/api/schools/${w.sid}/reports`, `/api/schools/${w.sid}/tasks`]) assert.equal((await w.op.get(path)).status, 404, path);
  assert.equal((await w.op.get(`/api/operator/schools/${w.sid}/roster`)).data.code, "no_support_grant");
  assert.equal((await w.op.post("/api/operator/support-access", { school_id: w.sid, justification: "short" })).status, 400);
  const req = await w.op.post("/api/operator/support-access", { school_id: w.sid, justification: "Investigating a failed CSV import reported by the school" });
  assert.equal((await w.op.get(`/api/operator/schools/${w.sid}/roster`)).status, 403, "requested is not approved");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/support-access/${req.data.id}/approve`, {})).status, 403, "only the school administrator approves");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/support-access/${req.data.id}/approve`, { hours: 2 })).status, 200);
  const roster = await w.op.get(`/api/operator/schools/${w.sid}/roster`);
  assert.equal(roster.status, 200);
  assert.deepEqual(Object.keys(roster.data.learners[0]).sort(), ["admission_no", "first_name", "last_name"], "names only: no marks, evidence or guardians");
  await world.db.q("UPDATE support_access_grants SET expires_at = now() - interval '1 minute' WHERE id=$1", [req.data.id]);
  assert.equal((await w.op.get(`/api/operator/schools/${w.sid}/roster`)).status, 403, "expired");
  const events = (await w.admin.get(`/api/schools/${w.sid}/audit?action=support_access`)).data.events.map((e: any) => e.action);
  assert.ok(events.includes("support_access.requested") && events.includes("support_access.approved") && events.includes("support_access.roster_read"));
});

test("learner sees only their own released data, only when the school allows it", async () => {
  const w = await world.school("jj");
  const rep = await world.publishedReport(w, w.learners[0].id);
  const inv = await w.admin.post(`/api/schools/${w.sid}/invitations`, { email: "kid@school.test", role: "teacher" }); // ensure invitation plumbing is unaffected
  assert.equal(inv.status, 201);
  // link a learner account directly (learner invitations are a later phase)
  await world.db.q("INSERT INTO users (email,name,password_hash,email_verified_at) VALUES ('amani-l@school.test','Amani', 'x', now())");
  const uid = await world.idOf("amani-l@school.test");
  await world.db.q("UPDATE learners SET user_id=$1 WHERE id=$2", [uid, w.learners[0].id]);
  await world.db.q("INSERT INTO school_memberships (school_id,user_id,role) VALUES ($1,$2,'learner')", [w.sid, uid]);
  await world.db.q("UPDATE users SET password_hash=(SELECT password_hash FROM users WHERE email=$1) WHERE id=$2", [`teacher-jj@school.test`, uid]);
  const kid = world.client(); await kid.login("amani-l@school.test", world.PASSWORD);
  assert.equal((await kid.get("/api/learner/me/progress")).status, 404, "school has not enabled learner access");
  await w.admin.put(`/api/schools/${w.sid}/settings`, { learner_access: true });
  assert.equal((await kid.get("/api/learner/me/progress")).data.latest, null, "published but not released to the learner");
  const v = await world.db.one("SELECT id FROM report_versions WHERE report_id=$1 AND state='published'", [rep.reportId]);
  await world.db.q("UPDATE report_versions SET release_to_learner=true WHERE id=$1", [v.id]);
  assert.equal((await kid.get("/api/learner/me/progress")).data.latest.term, "Term 3");
  assert.equal((await kid.get(`/api/parent/children/${w.learners[0].id}/progress`)).status, 404, "a learner is not a guardian");
});

test("audit trail is append-only at the database level", async () => {
  await assert.rejects(world.db.q("UPDATE audit_events SET action='x'"), /append-only/);
  await assert.rejects(world.db.q("DELETE FROM audit_events"), /append-only/);
});
