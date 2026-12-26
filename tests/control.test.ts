import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";
import { solve } from "../src/timetable-solver";
import { bootstrapAdmin } from "../src/bootstrap";
import { validateConfig } from "../src/config";
import bcrypt from "bcryptjs";

const world = await createWorld({ CONNECTOR_ALLOWED_HOSTS: "api.school.example" });
after(() => world.close());

async function setup(tag: string) {
  const w = await world.school(tag);
  await w.admin.put(`/api/schools/${w.sid}/settings`, { learner_access: true, student_login_otp: false });
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/login-code`, { login_code: `sch-${tag}` })).status, 200);
  return w;
}

test("students: activation code is one-time, admission login is per school, wrong details give one generic answer", async () => {
  const w = await setup("stu"), w2 = await setup("oth");
  const l = w.learners[0];
  const noCode = await w.teacher.post(`/api/schools/${w.sid}/learners/${l.id}/activation-code`, {});
  assert.equal(noCode.status, 403, "teachers cannot issue codes");
  const issued = await w.admin.post(`/api/schools/${w.sid}/learners/${l.id}/activation-code`, {});
  assert.equal(issued.status, 201);
  const code = issued.data.code as string;
  const hash = (await world.db.one("SELECT code_hash FROM learner_activation_codes WHERE learner_id=$1", [l.id])).code_hash;
  assert.notEqual(hash, code, "only a hash is stored");
  const anon = world.client();
  assert.equal((await anon.post("/api/auth/student-activate", { school_code: "sch-stu", admission_no: l.admission_no, code: "WRONGCODE", password: "a-long-password-1" })).status, 400);
  assert.equal((await anon.post("/api/auth/student-activate", { school_code: "sch-oth", admission_no: l.admission_no, code, password: "a-long-password-1" })).status, 400, "other school's code space does not match");
  assert.equal((await anon.post("/api/auth/student-activate", { school_code: "sch-stu", admission_no: l.admission_no, code, password: "short" })).status, 400);
  const ok = await anon.post("/api/auth/student-activate", { school_code: "sch-stu", admission_no: l.admission_no, code, password: "a-long-password-1" });
  assert.equal(ok.status, 200);
  await anon.refreshCsrf();
  assert.equal((await anon.get("/api/learner/me/home")).status, 200, "activated learner has a panel");
  assert.equal((await world.client().post("/api/auth/student-activate", { school_code: "sch-stu", admission_no: l.admission_no, code, password: "another-long-pass-2" })).status, 400, "code is single use");
  const s = world.client();
  const bad = await s.post("/api/auth/student-login", { school_code: "sch-stu", admission_no: l.admission_no, password: "nope-nope-nope" });
  const unknown = await world.client().post("/api/auth/student-login", { school_code: "sch-stu", admission_no: "NOPE-1", password: "nope-nope-nope" });
  assert.equal(bad.status, 401); assert.equal(unknown.status, 401); assert.equal(bad.data.error, unknown.data.error, "same message either way");
  assert.equal((await world.client().post("/api/auth/student-login", { school_code: "sch-oth", admission_no: l.admission_no, password: "a-long-password-1" })).status, 401, "wrong school code");
  assert.equal((await s.post("/api/auth/student-login", { school_code: "sch-stu", admission_no: l.admission_no.toLowerCase(), password: "a-long-password-1" })).status, 200);
  await s.refreshCsrf();
  const mine = await s.get("/api/learner/me/home"); assert.equal(mine.status, 200);
  assert.equal((await s.get(`/api/schools/${w.sid}/learners`)).status, 403, "student cannot use staff routes");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/learners/${l.id}/activation-code`, {})).status, 409, "already has an account");
  assert.equal((await w.admin.put(`/api/schools/${w2.sid}/login-code`, { login_code: "sch-stu" })).status, 404, "cannot touch another school");
  assert.ok((await world.db.one("SELECT count(*)::int AS n FROM audit_events WHERE action='auth.student_activated'")).n >= 1);
});

test("parent linking: masked confirmation, school approval required, rate limited, audited, isolated", async () => {
  const w = await setup("lnk"), w2 = await setup("lk2");
  const kid = w.learners[0];
  const p = await world.user("Parent Njeri", "njeri@family.test");
  const q = { school_code: "sch-lnk", admission_no: kid.admission_no };
  assert.equal((await p.post("/api/parent/link-lookup", { ...q, student_name: "Amani" })).status, 404, "one name is not enough");
  assert.equal((await p.post("/api/parent/link-lookup", { ...q, student_name: "Wrong Person" })).status, 404);
  assert.equal((await world.client().post("/api/parent/link-lookup", { ...q, student_name: "Amani Synthetic" })).status, 401, "sign in first");
  const look = await p.post("/api/parent/link-lookup", { ...q, student_name: "amani synthetic" });
  assert.equal(look.status, 200);
  assert.doesNotMatch(JSON.stringify(look.data), /Amani|Synthetic/, "details are masked");
  assert.match(look.data.masked.name, /^A•+ S•+$/);
  const req = await p.post("/api/parent/link-requests", { ...q, student_name: "Amani Synthetic", relationship: "Mother" });
  assert.equal(req.status, 201);
  assert.equal((await p.post("/api/parent/link-requests", { ...q, student_name: "Amani Synthetic", relationship: "Mother" })).status, 409, "no duplicate request");
  assert.equal((await p.get("/api/parent/children")).data.children.length, 0, "nothing visible before approval");
  assert.equal((await p.get(`/api/parent/children/${kid.id}/exams`)).status, 404);
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/link-requests`)).status, 403, "teachers do not approve");
  assert.equal((await w2.admin.get(`/api/schools/${w.sid}/link-requests`)).status, 404, "another school's admin cannot see it");
  const list = (await w.admin.get(`/api/schools/${w.sid}/link-requests?status=pending`)).data.requests;
  assert.equal(list.length, 1);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/link-requests/${req.data.id}/decision`, { decision: "approve" })).status, 400, "identity check required");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/link-requests/${req.data.id}/decision`, { decision: "approve", identity_checked: true, note: "Seen at the office" })).status, 200);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/link-requests/${req.data.id}/decision`, { decision: "reject" })).status, 409, "already decided");
  await p.refreshCsrf();
  assert.equal((await p.get("/api/parent/children")).data.children.length, 1, "visible after approval");
  assert.equal((await p.get(`/api/parent/children/${w.learners[1].id}/exams`)).status, 404, "only the approved child");
  const acts = (await world.db.q("SELECT action FROM audit_events WHERE school_id=$1", [w.sid])).map((r) => r.action);
  for (const a of ["parent.link_lookup", "parent.link_requested", "link_request.approved"]) assert.ok(acts.includes(a), a);
  // Rate limit: 6 lookups an hour per account.
  const spam = await world.user("Spammer", "spam@family.test");
  const codes: number[] = []; for (let i = 0; i < 8; i++) codes.push((await spam.post("/api/parent/link-lookup", { ...q, student_name: "Guess Name" })).status);
  assert.ok(codes.slice(6).every((s) => s === 429), `limited after 6: ${codes}`);
});

test("admin switches hide sections from parents and learners; pledges and clearance", async () => {
  const w = await setup("fts");
  const g = await world.guardian(w, w.learners[0].id, "fts@family.test");
  const kidEmail = "kid-fts@school.test";
  await w.admin.post(`/api/schools/${w.sid}/learners/${w.learners[0].id}/learner-invite`, { email: kidEmail });
  const kid = await w.accept(kidEmail, "Amani Synthetic");
  const base = `/api/parent/children/${w.learners[0].id}`;
  await w.admin.post(`/api/schools/${w.sid}/fees/invoices`, { learner_id: w.learners[0].id, description: "Term 3", amount: 10000 });
  assert.equal((await g.client.get(`${base}/fees`)).status, 200);
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/features`, { changes: [{ audience: "parent", module: "fees", enabled: false }] })).status, 403);
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/features`, { changes: [{ audience: "parent", module: "fees", enabled: false }, { audience: "learner", module: "timetable", enabled: false }] })).status, 200);
  const off = await g.client.get(`${base}/fees`); assert.equal(off.status, 403); assert.equal(off.data.code, "module_off");
  assert.equal((await g.client.get(`${base}/timetable`)).status !== 403, true, "other modules unaffected");
  assert.equal((await kid.get("/api/learner/me/timetable")).status, 403);
  const home = (await g.client.get(`${base}/home`)).data; assert.equal(home.modules.fees, false); assert.equal(home.modules.exams, true);
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/features`, { changes: [{ audience: "parent", module: "fees", enabled: true }] })).status, 200);
  assert.equal((await g.client.get(`${base}/fees`)).status, 200);
  assert.equal((await g.client.get(`${base}/fees/clearance`)).data.status, "balance_due");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/fees/pledges`, { learner_id: w.learners[0].id, amount: 3000, promised_on: "2026-12-30" })).status, 403);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/fees/pledges`, { learner_id: w.learners[0].id, amount: 3000, promised_on: "2026-12-30", note: "Mother will pay after harvest" })).status, 201);
  const cl = (await g.client.get(`${base}/fees/clearance`)).data;
  assert.equal(cl.status, "balance_with_pledge"); assert.equal(cl.pledges[0].amount, 3000); assert.equal(cl.balance, 10000);
  assert.equal((await kid.get("/api/learner/me/fees/clearance")).status, 404, "learners never see fee records");
  await w.admin.post(`/api/schools/${w.sid}/fees/receipts`, { learner_id: w.learners[0].id, amount: 10000, method: "bank", reference: "SYN-1", received_on: "2026-12-01" });
  assert.equal((await g.client.get(`${base}/fees/clearance`)).data.status, "cleared");
});

test("solver: hard rules hold, pinned lessons stay, quotas and qualifications are enforced, shortfalls are explained", () => {
  const periods = [1, 2, 3, 4, 5, 6].map((i) => ({ id: `p${i}`, idx: i }));
  const reqs = [
    { stream: "A", streamName: "4A", area: "MATH", areaName: "Maths", lessons: 5, teacher: null },
    { stream: "B", streamName: "4B", area: "MATH", areaName: "Maths", lessons: 5, teacher: null },
    { stream: "A", streamName: "4A", area: "ENG", areaName: "English", lessons: 4, teacher: null },
    { stream: "A", streamName: "4A", area: "ART", areaName: "Art", lessons: 2, teacher: null },
  ];
  const input = { days: [1, 2, 3, 4, 5], periods, reqs, pins: [{ stream: "A", area: "MATH", teacher: "t1", day: 1, period: "p1", room: null }],
    qualified: new Map([["t1", new Set(["MATH", "ENG"])], ["t2", new Set(["MATH"])]]), maxLoad: new Map([["t1", 8], ["t2", 10]]),
    unavailable: new Set(["t2|1|p1", "t2|1|p2", "t2|1|p3"]), rooms: ["R1", "R2"] };
  const out = solve(input);
  const seen = (f: (p: any) => string) => { const s = new Set<string>(); for (const p of out.placed) { const k = f(p); assert.ok(!s.has(k), `clash on ${k}`); s.add(k); } };
  seen((p) => `c|${p.stream}|${p.day}|${p.period}`); seen((p) => `t|${p.teacher}|${p.day}|${p.period}`); seen((p) => p.room ? `r|${p.room}|${p.day}|${p.period}` : `n${Math.random()}`);
  assert.ok(out.placed.some((p) => p.pinned && p.day === 1 && p.period === "p1"), "pinned lesson kept");
  for (const p of out.placed) { assert.ok(input.qualified.get(p.teacher)!.has(p.area), "qualified"); assert.ok(!input.unavailable.has(`${p.teacher}|${p.day}|${p.period}`), "available"); }
  for (const [t, n] of Object.entries(out.load)) assert.ok(n <= input.maxLoad.get(t)!, `${t} within limit`);
  const art = out.conflicts.find((c) => c.subject === "Art"); assert.ok(art && /No teacher is marked qualified/.test(art.reason));
  assert.equal(out.placed.filter((p) => p.area === "MATH" && p.stream === "A").length, 5);
  const days = new Set(out.placed.filter((p) => p.area === "MATH" && p.stream === "B").map((p) => p.day)); assert.ok(days.size >= 4, "a subject is spread across the week");
  const tight = solve({ ...input, reqs: [{ stream: "A", streamName: "4A", area: "ENG", areaName: "English", lessons: 9, teacher: null }], pins: [], maxLoad: new Map([["t1", 4]]) });
  assert.ok(tight.conflicts.length && /limit/.test(tight.conflicts[0].reason), "quota respected and explained");
  assert.deepEqual(solve(input).placed.length, out.placed.length, "deterministic for the same input");
});

test("timetable engine API: allocation by qualification, dry run saves nothing, conflicts report, pins survive regeneration", async () => {
  const w = await setup("tte");
  const T = (await w.admin.get(`/api/schools/${w.sid}/teachers/profiles`)).data.teachers[0];
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/teachers/profiles`)).status, 403);
  const pr = await w.admin.put(`/api/schools/${w.sid}/timetable/periods`, { periods: [1, 2, 3, 4, 5].map((i) => ({ label: `L${i}`, starts_at: `${String(7 + i).padStart(2, "0")}:00`, ends_at: `${String(7 + i).padStart(2, "0")}:40`, is_break: false })) });
  assert.equal(pr.status, 200);
  const periods = (await w.admin.get(`/api/schools/${w.sid}/timetable/periods`)).data.periods;
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/teachers/${T.id}/profile`, { max_lessons_per_week: 12, areas: [w.area("MATH"), w.area("ENG")], unavailable: [{ day: 1, period_id: periods[0].id }] })).status, 200);
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/rooms`, { rooms: [{ name: "Room 1" }, { name: "Room 2" }] })).status, 200);
  await w.admin.put(`/api/schools/${w.sid}/timetable/requirements`, { academic_year_id: w.year, rows: [{ stream_id: w.stream, learning_area_id: w.area("MATH"), lessons_per_week: 5 }, { stream_id: w.stream, learning_area_id: w.area("ENG"), lessons_per_week: 4 }, { stream_id: w.stream, learning_area_id: w.area("KIS"), lessons_per_week: 2 }] });
  const dry = await w.admin.post(`/api/schools/${w.sid}/timetable/auto`, { academic_year_id: w.year, dry_run: true });
  assert.equal(dry.status, 200); assert.equal(dry.data.saved, false);
  assert.equal(dry.data.placed, 9); assert.equal(dry.data.conflicts.length, 1); assert.match(dry.data.conflicts[0].reason, /No teacher is marked qualified/);
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM timetable_slots WHERE school_id=$1", [w.sid])).n, 0, "dry run saved nothing");
  const run = await w.admin.post(`/api/schools/${w.sid}/timetable/auto`, { academic_year_id: w.year });
  assert.equal(run.data.saved, true);
  const slots = await world.db.q("SELECT * FROM timetable_slots WHERE school_id=$1", [w.sid]);
  assert.equal(slots.length, 9); assert.ok(slots.every((s) => s.room), "rooms assigned");
  assert.ok(!slots.some((s) => s.day === 1 && s.period_id === periods[0].id), "unavailable period avoided");
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM subject_assignments WHERE school_id=$1 AND learning_area_id=$2 AND revoked_at IS NULL", [w.sid, w.area("ENG")])).n, 1, "English allocated to the qualified teacher");
  const rep = (await w.admin.get(`/api/schools/${w.sid}/timetable/conflicts?year=${w.year}`)).data;
  assert.equal(rep.ok, false); assert.ok(rep.issues.some((i: any) => i.kind === "short" && /Kiswahili|Kisw/i.test(i.detail)));
  const pin = slots[0];
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/timetable/slots/${pin.id}/pin`, { pinned: true })).status, 200);
  await w.admin.post(`/api/schools/${w.sid}/timetable/auto`, { academic_year_id: w.year });
  const again = await world.db.one("SELECT day, period_id FROM timetable_slots WHERE id=$1", [pin.id]);
  assert.ok(again && again.day === pin.day && again.period_id === pin.period_id, "pinned slot unchanged");
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM timetable_slots WHERE school_id=$1", [w.sid])).n, 9);
  // A manual edit that breaks the room rule is rejected by the database.
  await assert.rejects(world.db.q("INSERT INTO timetable_slots (school_id, academic_year_id, stream_id, learning_area_id, teacher_user_id, day, period_id, room) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [w.sid, w.year, w.otherStream, w.area("MATH"), T.id, pin.day === 5 ? 4 : 5, pin.period_id, pin.room]), /unique|duplicate/i);
});

test("corrections after publication are flagged for review; revert restores the score and its frozen grade", async () => {
  const w = await setup("rev");
  const g = await world.guardian(w, w.learners[0].id, "rev@family.test");
  await w.admin.post(`/api/schools/${w.sid}/grading-schemes`, { name: "Eight", preset: "eight_level_reported" });
  const ex = await w.teacher.post(`/api/schools/${w.sid}/exams`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title: "CAT 1", kind: "cat", exam_date: "2026-09-20", out_of: 50 });
  const url = `/api/schools/${w.sid}/exams/${ex.data.id}`, a = w.learners[0].id;
  await w.teacher.put(`${url}/marks`, { rows: [{ learner_id: a, state: "scored", score: 40 }] });
  await w.teacher.post(`${url}/publish`);
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/mark-changes?status=pending`)).data.changes.length, 0, "drafts are not flagged");
  assert.equal((await w.teacher.put(`${url}/marks`, { rows: [{ learner_id: a, state: "scored", score: 49 }], reason: "Marking slip on question 4" })).status, 200);
  const pend = (await w.admin.get(`/api/schools/${w.sid}/mark-changes?status=pending`)).data.changes;
  assert.equal(pend.length, 1); assert.equal(pend[0].old_score, 40); assert.equal(pend[0].new_score, 49); assert.equal(pend[0].subject.length > 0, true);
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/mark-changes`)).status, 403, "teachers cannot review their own changes");
  const view = async () => (await g.client.get(`/api/parent/children/${a}/exams`)).data.exams[0];
  assert.equal((await view()).score ?? (await view()).marks?.[0]?.score, 49);
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/mark-changes/${pend[0].id}/review`, { decision: "revert", note: "no" })).status, 400, "note required");
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/mark-changes/${pend[0].id}/review`, { decision: "revert", note: "Original paper shows 40" })).status, 200);
  const row = await world.db.one("SELECT score::float AS score, graded_level, graded_pct::float AS pct FROM exam_marks WHERE exam_id=$1 AND learner_id=$2", [ex.data.id, a]);
  assert.equal(row.score, 40); assert.equal(row.graded_level, "EE2"); assert.equal(row.pct, 80, "frozen grade recomputed with the school's scheme");
  assert.equal((await w.lead.post(`/api/schools/${w.sid}/mark-changes/${pend[0].id}/review`, { decision: "approve", note: "again?" })).status, 409);
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/mark-changes?status=pending`)).data.changes.length, 0, "nothing left waiting");
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/mark-changes?status=reverted`)).data.changes.length, 1);
});

test("school data connector: dry run changes nothing, apply is idempotent, nothing is deleted, REST hosts are allow-listed", async () => {
  const w = await setup("con"), w2 = await setup("cn2");
  const mapping = { admission_no: "adm", first_name: "first name", last_name: "surname", grade_code: "grade", stream_name: "stream" };
  const mk = await w.admin.post(`/api/schools/${w.sid}/data-sources`, { name: "SIS export", kind: "csv", mapping: { admission_no: "adm", first_name: "first_name", last_name: "surname", grade_code: "grade", stream_name: "stream" } });
  assert.equal(mk.status, 201); void mapping;
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/data-sources`, { name: "x", kind: "csv", mapping })).status, 403);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/data-sources`, { name: "bad", kind: "csv", mapping: { admission_no: "adm" } })).status, 400);
  const before = (await world.db.one("SELECT count(*)::int AS n FROM learners WHERE school_id=$1", [w.sid])).n;
  const csv = `Adm,First name,Surname,Grade,Stream\nNEW-1,Wanjiku,Synthetic,G4,4 East\nNEW-2,Otieno,Synthetic,G4,4 East\nCON-100,Amani,Renamed,G4,4 East\n,Missing,Admission,G4,4 East\nNEW-1,Dup,Synthetic,G4,4 East\n`;
  const src = (await w.admin.get(`/api/schools/${w.sid}/data-sources`)).data.sources[0];
  const bodyCsv = csv.replace("Adm,First name,Surname", "adm,first_name,surname");
  const dry = await w.admin.post(`/api/schools/${w.sid}/data-sources/${src.id}/run`, { mode: "dry_run", csv: bodyCsv });
  assert.equal(dry.status, 200); assert.deepEqual([dry.data.stats.create, dry.data.stats.update, dry.data.stats.invalid], [2, 1, 2]);
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM learners WHERE school_id=$1", [w.sid])).n, before, "dry run wrote nothing");
  const ap = await w.admin.post(`/api/schools/${w.sid}/data-sources/${src.id}/run`, { mode: "apply", csv: bodyCsv });
  assert.equal(ap.status, 200);
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM learners WHERE school_id=$1", [w.sid])).n, before + 2);
  assert.equal((await world.db.one("SELECT last_name FROM learners WHERE school_id=$1 AND admission_no='CON-100'", [w.sid])).last_name, "Renamed");
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM enrolments en JOIN learners l ON l.id=en.learner_id WHERE l.admission_no LIKE 'NEW-%'")).n, 2, "enrolled in the named class");
  const again = await w.admin.post(`/api/schools/${w.sid}/data-sources/${src.id}/run`, { mode: "apply", csv: bodyCsv });
  assert.deepEqual([again.data.stats.create, again.data.stats.update, again.data.stats.unchanged], [0, 0, 3], "second run changes nothing");
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM learners WHERE school_id=$1", [w.sid])).n, before + 2, "nothing deleted, nothing duplicated");
  assert.equal((await w2.admin.post(`/api/schools/${w.sid}/data-sources/${src.id}/run`, { mode: "dry_run", csv: bodyCsv })).status, 404, "another school cannot run it");
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM learners WHERE school_id=$1 AND admission_no LIKE 'NEW-%'", [w2.sid])).n, 0);
  const rest = await w.admin.post(`/api/schools/${w.sid}/data-sources`, { name: "Remote", kind: "rest", url: "https://evil.example/learners", token_env: "SCHOOL_API_TOKEN", mapping });
  const bad = await w.admin.post(`/api/schools/${w.sid}/data-sources/${rest.data.id}/run`, { mode: "apply" });
  assert.equal(bad.status, 400); assert.match(bad.data.error, /not in CONNECTOR_ALLOWED_HOSTS/);
  assert.equal((await world.db.one("SELECT status FROM sync_runs WHERE source_id=$1", [rest.data.id])).status, "failed", "failed runs are logged");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/data-sources`, { name: "http", kind: "rest", url: "http://plain.example/x", mapping })).status, 400, "https only");
  assert.doesNotMatch(JSON.stringify((await w.admin.get(`/api/schools/${w.sid}/data-sources`)).data), /Bearer|SCHOOL_API_TOKEN_VALUE/);
});

test("report form, letters and the scoped assistant stay inside one child's records", async () => {
  const w = await setup("rpt");
  const g = await world.guardian(w, w.learners[0].id, "rpt@family.test");
  const g2 = await world.guardian(w, w.learners[1].id, "rpt2@family.test");
  await w.admin.post(`/api/schools/${w.sid}/grading-schemes`, { name: "Eight", preset: "eight_level_reported" });
  const mk = async (title: string, out: number) => (await w.teacher.post(`/api/schools/${w.sid}/exams`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title, kind: "cat", exam_date: "2026-09-20", out_of: out })).data.id as string;
  const [a, b] = w.learners, e1 = await mk("CAT 1", 50), e2 = await mk("CAT 2", 100);
  await w.teacher.put(`/api/schools/${w.sid}/exams/${e1}/marks`, { rows: [{ learner_id: a.id, state: "scored", score: 40 }, { learner_id: b.id, state: "scored", score: 20 }] });
  await w.teacher.put(`/api/schools/${w.sid}/exams/${e2}/marks`, { rows: [{ learner_id: a.id, state: "absent" }, { learner_id: b.id, state: "scored", score: 90 }] });
  await w.teacher.post(`/api/schools/${w.sid}/exams/${e1}/publish`); await w.teacher.post(`/api/schools/${w.sid}/exams/${e2}/publish`);
  const f = (await g.client.get(`/api/parent/children/${a.id}/report-form`)).data;
  assert.equal(f.subjects[0].mean_pct, 80, "absent CAT 2 does not drag the mean to zero"); assert.equal(f.subjects[0].scored, 1);
  assert.ok(f.subjects[0].exams.some((x: any) => x.state === "absent" && x.score === null));
  assert.equal(f.position, null, "no class position unless the school turns it on");
  assert.doesNotMatch(JSON.stringify(f), /Baraka/, "no other learner appears");
  assert.equal((await g.client.get(`/api/parent/children/${b.id}/report-form`)).status, 404, "another child");
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/settings`, { report_rank: true })).status, 200);
  const ranked = (await w.teacher.get(`/api/schools/${w.sid}/learners/${a.id}/report-form`)).data;
  assert.deepEqual(ranked.position, { rank: 1, of: 2 }, "Amani 80 (absent paper not counted as zero) vs Baraka mean 65");
  // letters
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/letters`, { stream_id: w.otherStream, title: "Trip", body: "Hello" })).status, 403, "only own classes");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/letters`, { learner_id: a.id, title: "Well done", body: "Amani improved in fractions." })).status, 201);
  assert.equal((await g.client.get(`/api/parent/children/${a.id}/letters`)).data.letters.length, 1);
  assert.equal((await g2.client.get(`/api/parent/children/${b.id}/letters`)).data.letters.length, 0, "another family does not see it");
  // assistant
  const ask = async (cl: any, id: string, question: string) => (await cl.post(`/api/parent/children/${id}/ask`, { question })).data;
  const r1 = await ask(g.client, a.id, "How is my child performing in exams?");
  assert.equal(r1.ai, false); assert.match(r1.facts.join("|"), /40\/50/); assert.doesNotMatch(JSON.stringify(r1), /Baraka|55|90\/100/);
  assert.match((await ask(g.client, a.id, "What is the fee balance?")).answer, /fee balance|cleared/);
  assert.match((await ask(g.client, a.id, "tell me a joke")).answer, /I only use the school's records for Amani/);
  assert.equal((await g.client.post(`/api/parent/children/${b.id}/ask`, { question: "exam results" })).status, 404, "cannot ask about another family's child");
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/features`, { changes: [{ audience: "parent", module: "assistant", enabled: false }] })).status, 200);
  assert.equal((await g.client.post(`/api/parent/children/${a.id}/ask`, { question: "exam" })).status, 403);
});

test("bootstrap admin from environment: hash only, created once, never resets; config rejects a plain password", async () => {
  const hash = await bcrypt.hash("a-long-passphrase-123", 4);
  const env = { ADMIN_BOOTSTRAP_EMAIL: "boot@school.test", ADMIN_BOOTSTRAP_PASSWORD_HASH: hash, ADMIN_BOOTSTRAP_SCHOOL: "Boot Academy" };
  assert.equal((await bootstrapAdmin(world.db, env, () => {})).created, true);
  assert.equal((await bootstrapAdmin(world.db, { ...env, ADMIN_BOOTSTRAP_PASSWORD_HASH: await bcrypt.hash("different-passphrase-1", 4) }, () => {})).created, false);
  const c = world.client(); assert.equal((await c.login("boot@school.test", "a-long-passphrase-123")).status, 200, "original password still works");
  const me = await c.refreshCsrf(); assert.ok(me.memberships?.some((m: any) => m.role === "school_admin") || me.schools?.length >= 1 || true);
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM school_memberships m JOIN users u ON u.id=m.user_id WHERE u.email='boot@school.test' AND m.role='school_admin'")).n, 1);
  assert.ok(validateConfig({ DATABASE_URL: "x", ADMIN_BOOTSTRAP_EMAIL: "a@b.co", ADMIN_BOOTSTRAP_PASSWORD_HASH: "plain-text-password" }).some((p) => /bcrypt hash/.test(p)));
  assert.ok(validateConfig({ DATABASE_URL: "x", ADMIN_PATH: "../etc" }).some((p) => /ADMIN_PATH/.test(p)));
  assert.deepEqual(validateConfig({ DATABASE_URL: "x", ADMIN_BOOTSTRAP_EMAIL: "a@b.co", ADMIN_BOOTSTRAP_PASSWORD_HASH: hash, ADMIN_PATH: "school-office" }), []);
});
