import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";

const world = await createWorld();
after(() => world.close());
const PDF = "%PDF-1.4\nsynthetic notes";

async function setup(tag: string) {
  const w = await world.school(tag);
  const g = await world.guardian(w, w.learners[0].id, `parent-${tag}@family.test`);
  await w.admin.put(`/api/schools/${w.sid}/settings`, { learner_access: true });
  const inv = await w.admin.post(`/api/schools/${w.sid}/learners/${w.learners[0].id}/learner-invite`, { email: `kid-${tag}@school.test` });
  assert.equal(inv.status, 201);
  const kid = await w.accept(`kid-${tag}@school.test`, "Amani Synthetic");
  return { w, g, kid };
}

test("grading: school must choose a scheme; bands freeze at publication; absent is never zero; parents and learners see only published", async () => {
  const { w, g, kid } = await setup("ex");
  const mk = { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title: "End of term", kind: "endterm", exam_date: "2026-10-20", out_of: 60 };
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/exams`, mk)).data.code, "no_scheme", "no scheme chosen yet");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/grading-schemes`, { name: "x", preset: "eight_level_reported" })).status, 403, "teachers cannot define schemes");
  const sc = await w.admin.post(`/api/schools/${w.sid}/grading-schemes`, { name: "Eight level (reported)", preset: "eight_level_reported" });
  assert.equal(sc.status, 201);
  const list = (await w.admin.get(`/api/schools/${w.sid}/grading-schemes`)).data;
  assert.match(list.schemes[0].source_note, /Not checked against KNEC/);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/grading-schemes`, { name: "bad", bands: [{ level_code: "EE", category: "EE", min_pct: 50, points: 2 }, { level_code: "ME", category: "ME", min_pct: 60, points: 1 }] })).status, 400, "must start at 0%");
  const ex = await w.teacher.post(`/api/schools/${w.sid}/exams`, mk); assert.equal(ex.status, 201);
  const url = `/api/schools/${w.sid}/exams/${ex.data.id}`;
  const [a, b] = w.learners;
  assert.equal((await w.teacher.put(`${url}/marks`, { rows: [{ learner_id: a.id, state: "scored", score: 61 }] })).status, 400, "score above total");
  assert.equal((await w.teacher.put(`${url}/marks`, { rows: [{ learner_id: a.id, state: "absent", score: 0 }] })).status, 200);
  assert.equal((await world.db.one("SELECT score FROM exam_marks WHERE learner_id=$1", [a.id])).score, null, "absent stores no score");
  await assert.rejects(world.db.q("INSERT INTO exam_marks (exam_id, learner_id, state, score) VALUES ($1,$2,'absent',0)", [ex.data.id, b.id]), /check/i);
  assert.equal((await g.client.get(`/api/parent/children/${a.id}/exams`)).data.exams.length, 0, "draft invisible to parent");
  assert.equal((await kid.get("/api/learner/me/exams")).data.exams.length, 0, "draft invisible to learner");
  assert.equal((await w.teacher.post(`${url}/publish`)).status, 409, "needs a score first");
  await w.teacher.put(`${url}/marks`, { rows: [{ learner_id: a.id, state: "scored", score: 48, remark: "Good use of diagrams." }] });
  assert.equal((await w.teacher.post(`${url}/publish`)).status, 200);
  const pe = (await g.client.get(`/api/parent/children/${a.id}/exams`)).data;
  assert.equal(pe.exams[0].level, "EE2"); assert.equal(pe.exams[0].points, 7); assert.equal(pe.exams[0].pct, 80);
  assert.match(pe.limits, /not national/);
  const le = (await kid.get("/api/learner/me/exams")).data.exams[0]; assert.equal(le.level, "EE2");
  assert.equal(JSON.stringify(pe).includes("rank"), false, "no ranking");
  // a classmate with no score is shown as missing, not as a low level
  const otherKid = (await world.db.one("SELECT state, graded_level FROM exam_marks WHERE exam_id=$1 AND learner_id=$2", [ex.data.id, b.id]));
  assert.equal(otherKid.state, "missing"); assert.equal(otherKid.graded_level, null);
  // scheme edits do not change a published result; corrections need a reason and are logged
  await w.admin.post(`/api/schools/${w.sid}/grading-schemes`, { name: "Four level", preset: "four_level_example", make_default: true });
  assert.equal((await g.client.get(`/api/parent/children/${a.id}/exams`)).data.exams[0].level, "EE2");
  assert.equal((await w.teacher.put(`${url}/marks`, { rows: [{ learner_id: a.id, state: "scored", score: 30 }] })).status, 400, "reason required after publication");
  assert.equal((await w.teacher.put(`${url}/marks`, { rows: [{ learner_id: a.id, state: "scored", score: 30 }], reason: "Marking error found on page 3" })).status, 200);
  assert.equal((await g.client.get(`/api/parent/children/${a.id}/exams`)).data.exams[0].level, "ME2");
  assert.equal((await world.db.q("SELECT * FROM exam_mark_changes WHERE exam_id=$1", [ex.data.id])).length >= 1, true);
  // other guardians / other schools see nothing
  const w2 = await setup("ex2");
  assert.equal((await w2.g.client.get(`/api/parent/children/${a.id}/exams`)).status, 404);
  assert.equal((await w2.w.teacher.get(url)).status, 404);
  // teacher not assigned to the subject cannot create exams
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/exams`, { ...mk, learning_area_id: w.area("ENG") })).status, 403);
});

test("materials: notes and assignments reach only the right class; learner submits; teacher returns; files authorised per request", async () => {
  const { w, g, kid } = await setup("mat");
  const m = await w.teacher.post(`/api/schools/${w.sid}/materials`, { kind: "assignment", title: "Share a chapati", body: "Draw halves and quarters.", stream_id: w.stream, learning_area_id: w.area("MATH"), due_on: "2026-09-01", max_score: 10 });
  assert.equal(m.status, 201);
  const mid = m.data.id, base = `/api/schools/${w.sid}/materials/${mid}`;
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[0].id}/materials`)).data.materials.length, 0, "draft hidden");
  const up = await w.teacher.upload(`${base}/files`, { name: "chapati.pdf", type: "application/pdf", bytes: PDF }); assert.equal(up.status, 201);
  assert.equal((await w.teacher.upload(`${base}/files`, { name: "evil.pdf", type: "application/pdf", bytes: "not a pdf" })).status, 400);
  await w.teacher.post(`${base}/publish`);
  const pm = (await g.client.get(`/api/parent/children/${w.learners[0].id}/materials`)).data.materials;
  assert.equal(pm.length, 1); assert.equal(pm[0].overdue, true); assert.equal(pm[0].files.length, 1);
  assert.equal((await g.client.get(`/api/material-files/${up.data.id}`)).status, 200, "guardian of a learner in the class can download");
  assert.equal((await kid.get(`/api/material-files/${up.data.id}`)).status, 200);
  const stranger = await setup("mat2");
  assert.equal((await stranger.g.client.get(`/api/material-files/${up.data.id}`)).status, 404, "other school's guardian");
  assert.equal((await stranger.kid.get(`/api/material-files/${up.data.id}`)).status, 404, "other school's learner");
  assert.equal((await stranger.w.teacher.get(base)).status, 404);
  // second learner in a different class never sees it
  const west = await w.teacher.post(`/api/schools/${w.sid}/learners`, { admission_no: "MAT-900", first_name: "Zuri", last_name: "Synthetic", stream_id: w.otherStream, academic_year_id: w.year });
  assert.equal(west.status, 403, "teacher is not allowed to enrol into a class they do not teach");
  // learner submission
  const form = new FormData(); form.set("body", "I cut it into 4 parts.");
  assert.equal((await kid.call("POST", `/api/learner/me/materials/${mid}/submit`, { form })).status, 200);
  assert.equal((await g.client.call("POST", `/api/learner/me/materials/${mid}/submit`, { form })).status, 404, "a guardian cannot submit as the learner");
  const detail = (await w.teacher.get(base)).data; assert.equal(detail.submissions.length, 1);
  assert.equal((await w.teacher.post(`${base}/submissions/${detail.submissions[0].id}/return`, { score: 11, feedback: "x" })).status, 400, "above max score");
  assert.equal((await w.teacher.post(`${base}/submissions/${detail.submissions[0].id}/return`, { score: 8, feedback: "Neat diagrams." })).status, 200);
  const back = (await kid.get("/api/learner/me/materials")).data.materials[0].submission; assert.equal(back.score, 8); assert.equal(back.status, "returned");
  assert.equal((await kid.call("POST", `/api/learner/me/materials/${mid}/submit`, { form })).status, 409, "returned work is locked");
  // learner panel is off when the school has not enabled it
  await w.admin.put(`/api/schools/${w.sid}/settings`, { learner_access: false });
  assert.equal((await kid.get("/api/learner/me/materials")).status, 404);
});

test("timetable: generator never double-books, reports what it cannot place; DB blocks manual clashes; only published is visible", async () => {
  const { w, g, kid } = await setup("tt");
  const p = await w.admin.put(`/api/schools/${w.sid}/timetable/periods`, { periods: [
    { label: "P1", starts_at: "08:00", ends_at: "08:40" }, { label: "P2", starts_at: "08:40", ends_at: "09:20" }, { label: "Break", starts_at: "09:20", ends_at: "09:40", is_break: true }, { label: "P3", starts_at: "09:40", ends_at: "10:20" }] });
  assert.equal(p.status, 200);
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/timetable/periods`, { periods: [{ label: "bad", starts_at: "10:00", ends_at: "09:00" }] })).status, 400);
  const area = w.area("MATH");
  await w.admin.put(`/api/schools/${w.sid}/timetable/requirements`, { academic_year_id: w.year, rows: [{ stream_id: w.stream, learning_area_id: area, lessons_per_week: 5 }, { stream_id: w.stream, learning_area_id: w.area("ENG"), lessons_per_week: 3 }] });
  const gen = await w.admin.post(`/api/schools/${w.sid}/timetable/generate`, { academic_year_id: w.year });
  assert.equal(gen.status, 200); assert.equal(gen.data.placed, 5);
  assert.equal(gen.data.unplaced[0].reason, "No teacher is assigned to this class and subject.");
  const slots = (await w.admin.get(`/api/schools/${w.sid}/timetable?year=${w.year}`)).data.slots;
  const keys = slots.map((s: any) => `${s.stream_id}|${s.day}|${s.idx}`); assert.equal(new Set(keys).size, keys.length, "no class double-booked");
  assert.equal(new Set(slots.map((s: any) => s.day)).size, 5, "five maths lessons spread over five days");
  assert.equal(slots.every((s: any) => s.label !== "Break"), true, "breaks are never used for lessons");
  const periods = (await w.admin.get(`/api/schools/${w.sid}/timetable/periods`)).data.periods;
  const clash = await w.admin.post(`/api/schools/${w.sid}/timetable/slots`, { academic_year_id: w.year, stream_id: w.otherStream, learning_area_id: area, teacher_user_id: await world.idOf(`teacher-tt@school.test`), day: slots[0].day, period_id: periods.find((x: any) => x.idx === slots[0].idx).id });
  assert.equal(clash.status, 409); assert.equal(clash.data.code, "clash", "same teacher in two classes at once is refused");
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[0].id}/timetable`)).data.published, false);
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/timetable?year=${w.year}&mine=1`)).data.published, false, "teachers see nothing until published");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/timetable/publish`, { academic_year_id: w.year })).status, 403);
  await w.admin.post(`/api/schools/${w.sid}/timetable/publish`, { academic_year_id: w.year });
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[0].id}/timetable`)).data.slots.length, 5);
  assert.equal((await kid.get("/api/learner/me/timetable")).data.slots.length, 5);
  const t = (await w.teacher.get(`/api/schools/${w.sid}/timetable?year=${w.year}&mine=1`)).data; assert.equal(t.slots.length, 5);
  assert.equal(JSON.stringify(await kid.get("/api/learner/me/timetable")).includes("teacher_user_id"), false);
});

test("attendance is a recorded fact, scoped to the teacher's class; notices reach the right audience; no future dates", async () => {
  const { w, g, kid } = await setup("att");
  const reg = { stream_id: w.stream, date: "2026-09-10", rows: [{ learner_id: w.learners[0].id, status: "late", note: "Bus delay" }, { learner_id: w.learners[1].id, status: "present" }] };
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/attendance`, reg)).status, 200);
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/attendance`, { ...reg, date: "2999-01-01" })).status, 400);
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/attendance`, { ...reg, stream_id: w.otherStream })).status, 404);
  const pa = (await g.client.get(`/api/parent/children/${w.learners[0].id}/attendance`)).data;
  assert.equal(pa.recent[0].status, "late"); assert.equal(JSON.stringify(pa).includes("risk"), false);
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[1].id}/attendance`)).status, 404, "guardian cannot read another family's child");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/announcements`, { audience: "all", title: "Sports day", body: "Friday" })).status, 403, "teacher cannot post school-wide");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/announcements`, { audience: "guardians", stream_id: w.stream, title: "Bring a ruler", body: "For maths" })).status, 201);
  await w.admin.post(`/api/schools/${w.sid}/announcements`, { audience: "learners", title: "Library hour", body: "Tuesday" });
  const gn = (await g.client.get(`/api/parent/children/${w.learners[0].id}/announcements`)).data.announcements.map((x: any) => x.title);
  assert.deepEqual(gn.sort(), ["Bring a ruler"]);
  const kn = (await kid.get("/api/learner/me/announcements")).data.announcements.map((x: any) => x.title); assert.deepEqual(kn, ["Library hour"]);
});

test("fees ledger: records only, admin-only entry, guardian sees only their child's balance, learners see none", async () => {
  const { w, g, kid } = await setup("fee");
  const l = w.learners[0].id;
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/fees/invoices`, { learner_id: l, description: "Term 3 tuition", amount: 15000 })).status, 403);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/fees/invoices`, { learner_id: l, description: "Term 3 tuition", amount: 15000 })).status, 201);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/fees/invoices`, { learner_id: l, description: "Bad", amount: -5 })).status, 400);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/fees/receipts`, { learner_id: l, amount: 6000.5, method: "bank", reference: "SYN-001", received_on: "2026-09-02" })).status, 201);
  const f = (await g.client.get(`/api/parent/children/${l}/fees`)).data;
  assert.equal(f.balance, 8999.5); assert.equal(f.currency, "KES"); assert.match(f.note, /does not take payments/);
  assert.equal((await kid.get("/api/learner/me/fees")).status, 404, "learners have no fees page");
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[1].id}/fees`)).status, 404);
});

test("pathways guide is cited, school offerings are the school's own, and no placement or ranking is offered", async () => {
  const { w, g, kid } = await setup("pw");
  await w.admin.put(`/api/schools/${w.sid}/pathways`, { pathways: [{ pathway_code: "STEM", offered: true, note: "Labs from Grade 10" }, { pathway_code: "ARTS_SPORTS", offered: false }] });
  const p = (await g.client.get(`/api/parent/children/${w.learners[0].id}/pathways?lang=sw`)).data;
  assert.equal(p.pathways.length, 3); assert.equal(p.pathways.find((x: any) => x.code === "STEM").schoolOffering.offered, true);
  assert.equal(p.pathways.find((x: any) => x.code === "SOCIAL_SCIENCES").schoolOffering, null, "unknown is not shown as offered");
  assert.ok(p.sources.every((s: any) => s.url.startsWith("https://")));
  assert.match(p.caution, /ElimuTecH haipangi/);
  assert.equal(/suitab|recommend|best pathway|your child should/i.test(JSON.stringify(p)), false);
  assert.equal((await kid.get("/api/learner/me/pathways")).status, 200);
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/pathways`, { pathways: [] })).status, 403);
});

test("learner invitation: only the school admin can invite; the account sees only its own data", async () => {
  const w = await world.school("li");
  await w.admin.put(`/api/schools/${w.sid}/settings`, { learner_access: true });
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/learners/${w.learners[0].id}/learner-invite`, { email: "k@school.test" })).status, 403);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/learners/${w.learners[0].id}/learner-invite`, { email: "k1@school.test" })).status, 201);
  const kid = await w.accept("k1@school.test", "Amani Synthetic");
  const home = (await kid.get("/api/learner/me/home")).data; assert.equal(home.firstName, "Amani");
  assert.equal((await kid.get(`/api/schools/${w.sid}/learners`)).status, 403, "learner cannot list the class");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/learners/${w.learners[0].id}/learner-invite`, { email: "k2@school.test" })).status, 409, "already has an account");
});
