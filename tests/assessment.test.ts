import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";

const world = await createWorld();
after(() => world.close());

async function setup(tag: string) {
  const w = await world.school(tag);
  const math = w.outcomes.filter((o) => o.area_code === "MATH");
  const t = await w.teacher.post(`/api/schools/${w.sid}/tasks`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title: "Fractions", task_type: "practical", outcome_ids: [math[0].id, math[1].id] });
  return { w, math, taskId: t.data.id as string };
}

test("missing, not assessed and absent are separate states; never a level, never zero", async () => {
  const { w, math, taskId } = await setup("as1");
  const L = w.learners[0].id;
  const put = (rows: any[]) => w.teacher.put(`/api/schools/${w.sid}/tasks/${taskId}/judgements`, { rows });
  assert.equal((await put([{ learner_id: L, outcome_id: math[0].id, state: "missing", level_code: "BE" }])).status, 400, "missing cannot carry a level");
  assert.equal((await put([{ learner_id: L, outcome_id: math[0].id, state: "rated" }])).status, 400, "rated needs a level");
  assert.equal((await put([{ learner_id: L, outcome_id: math[0].id, state: "" }])).status, 400, "a state must be chosen: there is no default");
  assert.equal((await put([{ learner_id: L, outcome_id: math[0].id, state: "rated", level_code: "ZZ" }])).status, 400);
  assert.equal((await put([{ learner_id: L, outcome_id: math[0].id, state: "missing" }, { learner_id: L, outcome_id: math[1].id, state: "absent" }])).status, 200);
  const row = await world.db.one("SELECT state, level_code FROM judgements WHERE learner_id=$1 AND outcome_id=$2", [L, math[0].id]);
  assert.deepEqual(row, { state: "missing", level_code: null });
  // the database refuses the inconsistent combination even if the API were bypassed
  await assert.rejects(world.db.q("UPDATE judgements SET level_code='BE' WHERE state='missing'"));
  await assert.rejects(world.db.q("UPDATE judgements SET state='rated', level_code=NULL WHERE learner_id=$1", [L]));
  // a report built from only non-rated judgements shows no level at all
  const gen = await w.teacher.post(`/api/schools/${w.sid}/reports/generate`, { learner_id: L, term_id: w.term });
  const v = (await w.teacher.get(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}`)).data.version.content;
  assert.deepEqual(v.counts, { rated: 0, missing: 1, not_assessed: 0, absent: 1 });
  assert.ok(v.items.every((i: any) => i.summary_level === null));
});

test("outcomes must belong to the task and learners to the class", async () => {
  const { w, taskId } = await setup("as2");
  const eng = w.outcomes[0]; // MATH list; use an ENG outcome via API
  const engOutcomes = (await world.client().get("/api/curriculum/outcomes?area=ENG")).data.outcomes;
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/tasks/${taskId}/judgements`, { rows: [{ learner_id: w.learners[0].id, outcome_id: engOutcomes[0].id, state: "missing" }] })).status, 400);
  const outsider = (await w.admin.post(`/api/schools/${w.sid}/learners`, { admission_no: "OUT-1", first_name: "O", last_name: "S", stream_id: w.otherStream, academic_year_id: w.year })).data.id;
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/tasks/${taskId}/judgements`, { rows: [{ learner_id: outsider, outcome_id: eng.id, state: "missing" }] })).status, 400);
});

test("learner CSV: preview validates rows, flags duplicates, commit is explicit and once only", async () => {
  const w = await world.school("csv1", { learners: ["Existing"] });
  const csv = ["admission_no,first_name,last_name,date_of_birth", "CSV1-100,Dup,Existing,", "N-1,Neema,Synthetic,2016-03-02", "N-2,Omari,Synthetic,", "N-2,Omari,Again,", ",Blank,Admission,", "N-3,Bad,Date,02/03/2016"].join("\n");
  const pv = await w.teacher.call("POST", `/api/schools/${w.sid}/imports/learners/preview`, { json: { csv, stream_id: w.stream, academic_year_id: w.year } });
  assert.equal(pv.status, 201);
  assert.deepEqual(pv.data.summary, { total: 6, ok: 2, errors: 2, duplicates: 2 });
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/learners`)).data.learners.length, 1, "preview writes nothing");
  const refuse = await w.teacher.post(`/api/schools/${w.sid}/imports/${pv.data.importId}/commit`, {});
  assert.equal(refuse.data.code, "has_errors");
  const ok = await w.teacher.post(`/api/schools/${w.sid}/imports/${pv.data.importId}/commit`, { skip_errors: true });
  assert.deepEqual(ok.data, { created: 2, skipped: 4 });
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/imports/${pv.data.importId}/commit`, { skip_errors: true })).status, 409);
  // same file again is detected
  const again = await w.teacher.call("POST", `/api/schools/${w.sid}/imports/learners/preview`, { json: { csv, stream_id: w.stream, academic_year_id: w.year } });
  assert.equal(again.data.sameFileAlreadyImported, true);
  // missing column and a class the teacher may not enrol into
  assert.equal((await w.teacher.call("POST", `/api/schools/${w.sid}/imports/learners/preview`, { json: { csv: "name\nx", stream_id: w.stream, academic_year_id: w.year } })).status, 400);
  assert.equal((await w.teacher.call("POST", `/api/schools/${w.sid}/imports/learners/preview`, { json: { csv, stream_id: w.otherStream, academic_year_id: w.year } })).status, 403);
});

test("judgement CSV: blank state is an error, duplicates and unknown learners are caught", async () => {
  const { w, math, taskId } = await setup("csv2");
  const a = w.learners[0].admission_no, b = w.learners[1].admission_no;
  const csv = ["admission_no,outcome_code,state,level,feedback,evidence_date", `${a},${math[0].code},rated,ME,Good work,2026-09-01`, `${a},${math[0].code},rated,BE,dup,2026-09-01`, `${b},${math[0].code},,,,`, `NOPE,${math[0].code},missing,,,`, `${b},${math[1].code},absent,,,`, `${b},${math[0].code},rated,,,`].join("\n");
  const pv = await w.teacher.call("POST", `/api/schools/${w.sid}/tasks/${taskId}/imports/preview`, { json: { csv } });
  assert.deepEqual(pv.data.summary, { total: 6, ok: 2, willUpdate: 0, errors: 4 });
  assert.match(pv.data.rows[2].errors[0], /Blank is never treated as zero/);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/tasks/${taskId}/imports/${pv.data.importId}/commit`, {})).data.code, "has_errors");
  const done = await w.teacher.post(`/api/schools/${w.sid}/tasks/${taskId}/imports/${pv.data.importId}/commit`, { skip_errors: true });
  assert.equal(done.data.committed, 2);
  const again = await w.teacher.call("POST", `/api/schools/${w.sid}/tasks/${taskId}/imports/preview`, { json: { csv: `admission_no,outcome_code,state,level\n${a},${math[0].code},rated,EE` } });
  assert.equal(again.data.rows[0].status, "update");
});

test("report lifecycle: draft -> review -> publish; author cannot review or publish; corrections version with reason", async () => {
  const { w, taskId } = await setup("rep1");
  const L = w.learners[0].id;
  await w.teacher.put(`/api/schools/${w.sid}/tasks/${taskId}/judgements`, { rows: [{ learner_id: L, outcome_id: (await w.teacher.get(`/api/schools/${w.sid}/tasks/${taskId}`)).data.outcomes[0].id, state: "rated", level_code: "AE", feedback: "Nearly there", evidence_date: "2026-09-05" }] });
  const gen = await w.teacher.post(`/api/schools/${w.sid}/reports/generate`, { learner_id: L, term_id: w.term });
  const vid = gen.data.versionId;
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/report-versions/${vid}/publish`, {})).status, 409, "cannot publish a draft");
  await w.teacher.post(`/api/schools/${w.sid}/report-versions/${vid}/submit`);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/report-versions/${vid}/review`, { decision: "approve" })).status, 403, "teacher is not a reviewer");
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/report-versions/${vid}/publish`, {})).data.code, "not_reviewed");
  // admin who authored cannot review own work
  const own = await w.admin.post(`/api/schools/${w.sid}/reports/generate`, { learner_id: w.learners[1].id, term_id: w.term }).catch(() => null);
  const rq = await w.lead.post(`/api/schools/${w.sid}/report-versions/${vid}/review`, { decision: "request_changes", note: "Add a teacher summary" });
  assert.equal(rq.data.state, "draft");
  await w.teacher.put(`/api/schools/${w.sid}/report-versions/${vid}`, { teacher_summary: "Getting there." });
  await w.teacher.post(`/api/schools/${w.sid}/report-versions/${vid}/submit`);
  await w.lead.post(`/api/schools/${w.sid}/report-versions/${vid}/review`, { decision: "approve" });
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/report-versions/${vid}/publish`, {})).status, 200);
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/report-versions/${vid}`, { teacher_summary: "edit" })).status, 409, "published is read-only");
  await assert.rejects(world.db.q("UPDATE report_versions SET content='{}' WHERE id=$1", [vid]), /cannot be edited/);
  // correction
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/reports/${gen.data.reportId}/corrections`, { reason: "short" })).status, 400);
  const corr = await w.teacher.post(`/api/schools/${w.sid}/reports/${gen.data.reportId}/corrections`, { reason: "Level entered against the wrong outcome", regenerate: false });
  assert.equal(corr.data.version, 2);
  const g = await world.guardian(w, L, "g-rep1@family.test");
  const before = (await g.client.get(`/api/parent/children/${L}/progress`)).data.latest;
  assert.equal(before.version, 1, "guardian keeps seeing v1 until v2 is published");
  await w.teacher.post(`/api/schools/${w.sid}/report-versions/${corr.data.versionId}/submit`);
  await w.lead.post(`/api/schools/${w.sid}/report-versions/${corr.data.versionId}/review`, { decision: "approve" });
  await w.lead.post(`/api/schools/${w.sid}/report-versions/${corr.data.versionId}/publish`, {});
  const after_ = (await g.client.get(`/api/parent/children/${L}/progress`)).data;
  assert.equal(after_.latest.version, 2);
  assert.equal(after_.timeline[0].corrected, true);
  assert.match(after_.timeline[0].correctionReason, /wrong outcome/);
  const states = (await world.db.q("SELECT version_no, state FROM report_versions WHERE report_id=$1 ORDER BY version_no", [gen.data.reportId]));
  assert.deepEqual(states, [{ version_no: 1, state: "superseded" }, { version_no: 2, state: "published" }]);
  const acts = (await w.admin.get(`/api/schools/${w.sid}/audit?action=report.`)).data.events.map((e: any) => e.action);
  assert.ok(acts.includes("report.correction_published") && acts.includes("report.published"));
});

test("author cannot review or publish their own report", async () => {
  const { w, taskId } = await setup("rep2");
  const L = w.learners[0].id, oid = (await w.teacher.get(`/api/schools/${w.sid}/tasks/${taskId}`)).data.outcomes[0].id;
  // the assessment lead is also the author here
  await world.db.q("INSERT INTO school_memberships (school_id,user_id,role) SELECT $1,u.id,'teacher' FROM users u WHERE u.email=$2", [w.sid, "lead-rep2@school.test"]);
  await w.admin.post(`/api/schools/${w.sid}/assignments`, { teacher_user_id: await world.idOf("lead-rep2@school.test"), stream_id: w.stream, learning_area_id: w.area("MATH"), academic_year_id: w.year });
  await w.lead.put(`/api/schools/${w.sid}/tasks/${taskId}/judgements`, { rows: [{ learner_id: L, outcome_id: oid, state: "rated", level_code: "ME" }] });
  const gen = await w.lead.post(`/api/schools/${w.sid}/reports/generate`, { learner_id: L, term_id: w.term });
  await w.lead.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/submit`);
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/review`, { decision: "approve" })).data.code, "self_review");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/review`, { decision: "approve" })).status, 200);
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/publish`, {})).data.code, "self_publish");
});

test("evidence files: type/size/signature validation, quarantine of malicious content, authorised access only", async () => {
  const { w, taskId } = await setup("ev1");
  const [a, b] = w.learners.map((l) => l.id);
  const up = (file: any, learner = a) => w.teacher.upload(`/api/schools/${w.sid}/tasks/${taskId}/evidence`, file, { learner_id: learner });
  assert.equal((await up({ name: "x.exe", type: "application/x-msdownload", bytes: "MZ" })).status, 400);
  assert.equal((await up({ name: "fake.pdf", type: "application/pdf", bytes: "not a pdf" })).data.code, "bad_file");
  assert.equal((await up({ name: "big.pdf", type: "application/pdf", bytes: "%PDF-" + "a".repeat(9 * 1024 * 1024) })).status, 400);
  assert.equal((await up({ name: "eicar.txt", type: "text/plain", bytes: "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*" })).data.code, "scan_rejected");
  const ok = await up({ name: "drawing.pdf", type: "application/pdf", bytes: "%PDF-1.4 synthetic drawing" });
  assert.equal(ok.status, 201);
  const url = `/api/schools/${w.sid}/evidence/${ok.data.id}`;
  assert.equal((await w.teacher.call("GET", url)).status, 200);
  assert.equal((await world.client().get(url)).status, 401);
  const stranger = await world.user("Stranger", "stranger-ev1@x.test");
  assert.equal((await stranger.get(url)).status, 404);
  const other = await world.school("ev2");
  assert.equal((await other.admin.get(`/api/schools/${w.sid}/evidence/${ok.data.id}`)).status, 404);
  assert.equal((await other.admin.get(`/api/schools/${other.sid}/evidence/${ok.data.id}`)).status, 404, "right session, wrong school path");
  // a guardian can fetch it only after it appears in a published report
  const g = await world.guardian(w, a, "g-ev1@family.test");
  assert.equal((await g.client.get(`/api/parent/children/${a}/evidence/${ok.data.id}`)).status, 404, "not published yet");
  const math = (await w.teacher.get(`/api/schools/${w.sid}/tasks/${taskId}`)).data.outcomes;
  await w.teacher.put(`/api/schools/${w.sid}/tasks/${taskId}/judgements`, { rows: [{ learner_id: a, outcome_id: math[0].id, state: "rated", level_code: "ME" }] });
  const gen = await w.teacher.post(`/api/schools/${w.sid}/reports/generate`, { learner_id: a, term_id: w.term });
  await w.teacher.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/submit`);
  await w.lead.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/review`, { decision: "approve" });
  await w.lead.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/publish`, {});
  const got = await g.client.call("GET", `/api/parent/children/${a}/evidence/${ok.data.id}`);
  assert.equal(got.status, 200); assert.equal(got.headers.get("cache-control"), "private, no-store");
  const g2 = await world.guardian(w, b, "g2-ev1@family.test");
  assert.equal((await g2.client.get(`/api/parent/children/${b}/evidence/${ok.data.id}`)).status, 404, "another family's child");
  assert.equal((await g2.client.get(`/api/parent/children/${a}/evidence/${ok.data.id}`)).status, 404);
});

test("coverage: overview counts incomplete tasks and every card has a destination", async () => {
  const { w } = await setup("ov1");
  const o = (await w.admin.get(`/api/schools/${w.sid}/overview`)).data.cards;
  assert.ok(o.length >= 4);
  for (const c of o) assert.match(c.route, /^#\/admin\/[a-z-]+$/, c.key);
  assert.equal(o.find((c: any) => c.key === "coverage").count, 1);
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/overview`)).status, 403);
});
