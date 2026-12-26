import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";
import { planSeating, checkPlan, planDuty, type Paper } from "../src/seating";

const world = await createWorld();
after(() => world.close());
async function setup(tag: string) { const w = await world.school(tag); await w.admin.put(`/api/schools/${w.sid}/settings`, { learner_access: true, student_login_otp: false }); return w; }
async function kidOf(w: any, i: number, email: string) { await w.admin.post(`/api/schools/${w.sid}/learners/${w.learners[i].id}/learner-invite`, { email }); return w.accept(email, "Kid"); }
const T = (id: string) => ({ id, name: id });

test("seating planner: capacity and clash rules hold, invigilators are spread and avoid their own subject, shortfalls are reported", () => {
  const mk = (id: string, start: string, end: string, n: number, area = "MATH", stream = "S1"): Paper => ({ id, title: id, date: "2026-11-02", start, end, streamName: stream, streamId: stream, areaId: area, learners: Array.from({ length: n }, (_, i) => ({ id: `${id}-l${i}`, adm: `A${i + 1}` })) });
  const papers = [mk("P1", "08:00", "10:00", 25), mk("P2", "09:00", "11:00", 10, "ENG", "S2"), mk("P3", "11:00", "12:00", 5, "SCI", "S1")];
  const rooms = [{ id: "R1", name: "Hall", capacity: 20 }, { id: "R2", name: "R2", capacity: 20 }, { id: "R3", name: "R3", capacity: 12 }];
  const teachers = [T("t1"), T("t2"), T("t3"), T("t4"), T("t5")];
  const plan = planSeating(papers, rooms, teachers, { teachesSubject: (t, s, a) => t === "t1" && a === "MATH" });
  assert.deepEqual(checkPlan(papers, rooms, plan.seats, plan.invigilators), [], "plan passes the hard-rule check");
  assert.equal(plan.seats.filter((s) => s.paper === "P1").length, 25);
  assert.ok(!plan.invigilators.some((i) => i.paper === "P1" && i.teacher === "t1"), "maths teacher does not invigilate maths");
  const p1Rooms = new Set(plan.seats.filter((s) => s.paper === "P1").map((s) => s.room)), p2Rooms = new Set(plan.seats.filter((s) => s.paper === "P2").map((s) => s.room));
  assert.ok([...p1Rooms].every((r) => !p2Rooms.has(r)), "overlapping papers never share a room");
  assert.ok(Math.max(...Object.values(plan.load)) - Math.min(...Object.values(plan.load)) <= 2, "duties are shared out");
  const small = planSeating(papers, [{ id: "R1", name: "Hall", capacity: 10 }], teachers, { teachesSubject: () => false });
  assert.ok(small.conflicts.some((c) => /have no seat/.test(c.detail)), "not enough room is reported, not hidden");
  const bad = checkPlan(papers, rooms, [{ paper: "P1", learner: "x", room: "R3", seat: 1 }, ...Array.from({ length: 12 }, (_, i) => ({ paper: "P1", learner: `y${i}`, room: "R3", seat: i + 2 }))], []);
  assert.ok(bad.some((m) => /holds 12/.test(m)), "over capacity detected");
});

test("duty roster planner: weekdays only, nobody twice a day, evenly shared", () => {
  const dates = ["2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"], r = planDuty(dates, ["Gate", "Dining"], [T("a"), T("b"), T("c")]);
  assert.ok(!r.assignments.some((x) => ["2026-11-07", "2026-11-08"].includes(x.date)), "weekend skipped");
  for (const d of dates) { const day = r.assignments.filter((x) => x.date === d).map((x) => x.teacher); assert.equal(new Set(day).size, day.length); }
  assert.ok(Math.max(...Object.values(r.load)) - Math.min(...Object.values(r.load)) <= 1);
  assert.ok(planDuty(["2026-11-09"], ["A", "B", "C"], [T("a"), T("b")]).conflicts.length === 1, "too many duties for the staff is reported");
});

test("boarding roll call and exeat: only boarders, teachers only their classes, parent alerts, full approval path", async () => {
  const w = await setup("brd"), g = await world.guardian(w, w.learners[0].id, "brd@family.test"), g2 = await world.guardian(w, w.learners[1].id, "brd2@family.test");
  const l = w.learners[0].id, base = `/api/parent/children/${l}`, tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10), later = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10), td = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
  assert.equal((await g.client.post(`${base}/exeat`, { leave_on: tomorrow, return_by: later, reason: "Family event" })).status, 400, "day scholars cannot request");
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/learners/${l}/boarding`, { boarding: true })).status, 403);
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/learners/${l}/boarding`, { boarding: true })).status, 200);
  const rc = (rows: any[], date = td) => w.teacher.put(`/api/schools/${w.sid}/roll-call`, { on_date: date, session: "evening", stream_id: w.stream, rows });
  assert.equal((await rc([{ learner_id: w.learners[1].id, status: "present" }])).status, 400, "not a boarder");
  assert.equal((await rc([{ learner_id: l, status: "present" }], "2099-01-01")).status, 400, "future date");
  assert.equal((await rc([{ learner_id: l, status: "absent", note: "Not in dorm" }])).status, 200);
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/roll-call`, { on_date: td, session: "evening", stream_id: w.otherStream, rows: [{ learner_id: l, status: "present" }] })).status, 403, "not their class");
  assert.equal((await g.client.get(`${base}/boarding`)).data.alerts.length >= 1, true, "parent alerted to absence");
  assert.equal((await g2.client.get(`/api/parent/children/${l}/boarding`)).status, 404, "another family");
  const rq = await g.client.post(`${base}/exeat`, { leave_on: tomorrow, return_by: later, reason: "Family wedding", destination: "Nakuru" }); assert.equal(rq.status, 201);
  assert.equal((await g.client.post(`${base}/exeat`, { leave_on: later, return_by: tomorrow, reason: "Backwards" })).status, 400);
  const X = (a: string, body: any = {}) => w.admin.post(`/api/schools/${w.sid}/exeat/${rq.data.id}/${a}`, body);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/exeat/${rq.data.id}/approve`, {})).status, 403);
  assert.equal((await X("depart")).status, 409, "cannot depart before approval"); assert.equal((await X("approve", { note: "Go well" })).status, 200); assert.equal((await X("approve")).status, 409);
  assert.equal((await X("depart")).status, 200); await world.db.q("UPDATE exeat_requests SET leave_on = (now() AT TIME ZONE 'Africa/Nairobi')::date - 5, return_by = (now() AT TIME ZONE 'Africa/Nairobi')::date - 1 WHERE id=$1", [rq.data.id]);
  assert.ok((await g.client.get(`${base}/boarding`)).data.alerts.some((a: string) => /not been recorded/.test(a)), "overdue return flagged");
  assert.equal((await X("return")).status, 200); assert.equal((await g.client.get(`${base}/boarding`)).data.exeats[0].status, "returned");
});

test("exam seating API: generate, dry run saves nothing, check, publish gates what learners see, invigilators see their duties", async () => {
  const w = await setup("sea"), g = await world.guardian(w, w.learners[0].id, "sea@family.test"), g2 = await world.guardian(w, w.learners[1].id, "sea2@family.test");
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/rooms`, { rooms: [{ name: "Hall", capacity: 50 }] })).status, 200);
  const mkp = (title: string, start: string, end: string, area: string) => w.admin.post(`/api/schools/${w.sid}/exam-papers`, { term_id: w.term, title, stream_id: w.stream, learning_area_id: w.area(area), paper_date: "2027-03-02", starts_at: start, ends_at: end });
  assert.equal((await mkp("Maths", "08:00", "10:00", "MATH")).status, 201); assert.equal((await mkp("English", "10:30", "12:00", "ENG")).status, 201);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/exam-papers`, { term_id: w.term, title: "Bad", stream_id: w.stream, learning_area_id: w.area("MATH"), paper_date: "2027-03-02", starts_at: "10:00", ends_at: "09:00" })).status, 400);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/exam-plan/generate`, { term_id: w.term })).status, 403);
  const dry = await w.admin.post(`/api/schools/${w.sid}/exam-plan/generate`, { term_id: w.term, dry_run: true }); assert.equal(dry.status, 200); assert.equal(dry.data.saved, false); assert.equal((await world.db.one("SELECT count(*)::int AS n FROM exam_seats")).n, 0);
  const run = await w.admin.post(`/api/schools/${w.sid}/exam-plan/generate`, { term_id: w.term }); assert.equal(run.data.saved, true); assert.equal(run.data.seats, w.learners.length * 2);
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/exam-plan/check?term_id=${w.term}`)).data.ok, true);
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[0].id}/seating`)).data.papers.length, 0, "nothing visible before publishing");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/exam-plan/publish`, { term_id: w.term })).status, 200);
  const seat = (await g.client.get(`/api/parent/children/${w.learners[0].id}/seating`)).data.papers; assert.equal(seat.length, 2); assert.equal(seat[0].room, "Hall"); assert.ok(seat[0].seat_no >= 1);
  assert.equal((await g2.client.get(`/api/parent/children/${w.learners[0].id}/seating`)).status, 404, "another family");
  assert.ok((await w.teacher.get(`/api/schools/${w.sid}/invigilation/mine`)).data.duties.length >= 1);
  await world.db.q("UPDATE exam_seats SET seat_no = seat_no + 100 WHERE paper_id IN (SELECT id FROM exam_papers WHERE school_id=$1) AND seat_no = 1", [w.sid]);
  await world.db.q("UPDATE rooms SET capacity=1 WHERE school_id=$1", [w.sid]);
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/exam-plan/check?term_id=${w.term}`)).data.ok, false, "a hand-edited plan that breaks capacity is caught");
});

test("inventory and clearance: stock limits, loans, term-end clearance for parents and learners", async () => {
  const w = await setup("inv"), g = await world.guardian(w, w.learners[0].id, "inv@family.test"), kid = await kidOf(w, 0, "inv-kid@school.test");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/inventory/items`, { kind: "textbook", title: "Maths Bk 4", total_qty: 2 })).status, 403);
  const it = await w.admin.post(`/api/schools/${w.sid}/inventory/items`, { kind: "textbook", title: "Maths Bk 4", total_qty: 2 }); assert.equal(it.status, 201);
  const loan = await w.teacher.post(`/api/schools/${w.sid}/inventory/loans`, { item_id: it.data.id, learner_id: w.learners[0].id, qty: 1, due_on: "2026-11-20" }); assert.equal(loan.status, 201);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/inventory/loans`, { item_id: it.data.id, learner_id: w.learners[1].id, qty: 2 })).status, 409, "only 1 left");
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/inventory/items`)).data.items[0].available, 1);
  const base = `/api/parent/children/${w.learners[0].id}/clearance`, c1 = (await g.client.get(base)).data;
  assert.equal(c1.cleared, false); assert.equal(c1.open_loans[0].title, "Maths Bk 4"); assert.equal(c1.fee_balance, 0);
  const k1 = (await kid.get("/api/learner/me/clearance")).data; assert.equal(k1.fee_balance, null, "learners never see fee figures"); assert.equal(k1.cleared, false);
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/clearance?stream_id=${w.stream}`)).data.learners.find((l: any) => l.id === w.learners[0].id).cleared, false);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/inventory/loans/${loan.data.id}/return`, { condition_note: "Good" })).status, 200);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/inventory/loans/${loan.data.id}/return`, {})).status, 409);
  assert.equal((await g.client.get(base)).data.cleared, true);
  await w.admin.post(`/api/schools/${w.sid}/fees/invoices`, { learner_id: w.learners[0].id, description: "T3", amount: 500 });
  assert.equal((await g.client.get(base)).data.cleared, false, "unpaid fees also block clearance for the parent view");
});

test("clubs and duty roster: patron controls members, learners see their clubs, duty roster is fair and dry-run saves nothing", async () => {
  const w = await setup("clb"), kid = await kidOf(w, 0, "clb-kid@school.test");
  const club = await w.admin.post(`/api/schools/${w.sid}/clubs`, { name: "Science Club", kind: "club", patron_user_id: await world.idOf("teacher@" + "clb.test").catch(() => null), meets: "Thursdays 4pm" }); assert.equal(club.status, 201);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/clubs`, { name: "Science Club" })).status, 409);
  assert.equal((await w.teacher.put(`/api/schools/${w.sid}/clubs/${club.data.id}/members`, { add: [{ learner_id: w.learners[0].id }] })).status, 403, "not the patron");
  assert.equal((await w.admin.put(`/api/schools/${w.sid}/clubs/${club.data.id}/members`, { add: [{ learner_id: w.learners[0].id, role: "Secretary" }] })).status, 200);
  assert.equal((await kid.get("/api/learner/me/clubs")).data.clubs[0].role, "Secretary");
  assert.equal((await w.teacher.get(`/api/schools/${w.sid}/clubs/${club.data.id}/members`)).data.members.length, 1);
  const dry = await w.admin.post(`/api/schools/${w.sid}/duty-roster/generate`, { from: "2026-11-02", to: "2026-11-08", duties: ["Gate", "Dining"], dry_run: true }); assert.equal(dry.status, 200); assert.equal(dry.data.saved, false);
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM duty_roster")).n, 0);
  const run = await w.admin.post(`/api/schools/${w.sid}/duty-roster/generate`, { from: "2026-11-02", to: "2026-11-08", duties: ["Gate", "Dining"] });
  assert.ok(run.data.added >= 5 && run.data.saved, JSON.stringify(run.data)); assert.equal((await w.admin.post(`/api/schools/${w.sid}/duty-roster/generate`, { from: "2026-11-02", to: "2026-11-08", duties: ["Gate", "Dining"] })).data.added, 0, "idempotent");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/duty-roster/generate`, { from: "2026-11-02", to: "2027-06-08", duties: ["Gate"] })).status, 400);
});

test("communities: only the right people, no contact details, moderation, pauses, locks, rate limit", async () => {
  const w = await setup("com"), w2 = await setup("cm2"), g = await world.guardian(w, w.learners[0].id, "com@family.test"), stranger = await world.user("Out Sider", "outsider@family.test");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/community/ensure`, {})).status, 403);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/community/ensure`, {})).status, 200); await w2.admin.post(`/api/schools/${w2.sid}/community/ensure`, {});
  const mine = (await g.client.get("/api/community/spaces")).data.spaces; assert.equal(mine.length, 1); assert.equal(mine[0].kind, "class_parents"); const sp = mine[0].id;
  assert.equal((await stranger.get("/api/community/spaces")).data.spaces.length, 0); assert.equal((await stranger.get(`/api/community/spaces/${sp}/posts`)).status, 404);
  const other = (await w2.admin.get("/api/community/spaces")).data.spaces[0].id; assert.equal((await g.client.get(`/api/community/spaces/${other}/posts`)).status, 404, "another school's space");
  assert.equal((await g.client.post(`/api/community/spaces/${sp}/posts`, { body: "Call me on 0712 345 678" })).status, 400); assert.equal((await g.client.post(`/api/community/spaces/${sp}/posts`, { body: "mail me a@b.co" })).status, 400); assert.equal((await g.client.post(`/api/community/spaces/${sp}/posts`, { body: "see https://x.example" })).status, 400);
  const post = await g.client.post(`/api/community/spaces/${sp}/posts`, { body: "Is there a trip this term?" }); assert.equal(post.status, 201);
  const view = (await w.admin.get(`/api/community/spaces/${sp}/posts`)).data; assert.equal(view.posts[0].author, "Parent"); assert.doesNotMatch(JSON.stringify(view), /Amani|com@family/, "no child or contact details");
  assert.equal(view.space.role, "moderator");
  assert.equal((await g.client.post(`/api/community/posts/${post.data.id}/hide`, { reason: "I changed my mind" })).status, 404, "parents cannot moderate");
  assert.equal((await g.client.post(`/api/community/posts/${post.data.id}/report`, { reason: "Test report" })).status, 201); assert.equal((await g.client.post(`/api/community/posts/${post.data.id}/report`, { reason: "Again" })).status, 409);
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/community/reports`)).data.reports.length, 1);
  assert.equal((await w.admin.post(`/api/community/posts/${post.data.id}/hide`, { reason: "Off topic" })).status, 200);
  assert.equal((await g.client.get(`/api/community/spaces/${sp}/posts`)).data.posts[0].body, null, "hidden text is withheld from members");
  assert.equal((await w.admin.post(`/api/community/posts/${post.data.id}/restore`, {})).status, 200);
  assert.equal((await w.admin.post(`/api/community/posts/${post.data.id}/mute-author`, { hours: 2, reason: "Cooling off" })).status, 200);
  assert.equal((await g.client.post(`/api/community/spaces/${sp}/posts`, { body: "hello" })).status, 403, "paused");
  await world.db.q("DELETE FROM community_mutes"); assert.equal((await w.admin.post(`/api/community/spaces/${sp}/lock`, { locked: true })).status, 200);
  assert.equal((await g.client.post(`/api/community/spaces/${sp}/posts`, { body: "hello" })).status, 403, "locked"); await w.admin.post(`/api/community/spaces/${sp}/lock`, { locked: false });
  const codes: number[] = []; for (let i = 0; i < 12; i++) codes.push((await g.client.post(`/api/community/spaces/${sp}/posts`, { body: `msg ${i}` })).status);
  assert.ok(codes.includes(429), `rate limited: ${codes}`);
  const t = (await w.teacher.get("/api/community/spaces")).data.spaces; assert.ok(t.some((x: any) => x.kind === "teachers"));
});

test("portfolio: learner drafts and submits, parent sees only submitted work, teacher feedback, locked after submit", async () => {
  const w = await setup("prt"), g = await world.guardian(w, w.learners[0].id, "prt@family.test"), kid = await kidOf(w, 0, "prt-kid@school.test");
  const e = await kid.post("/api/learner/me/portfolio", { kind: "csl_project", title: "Tree planting", body: "", competency: "Citizenship" }); assert.equal(e.status, 201);
  assert.equal((await kid.post(`/api/learner/me/portfolio/${e.data.id}/submit`)).status, 409, "empty draft cannot be submitted");
  assert.equal((await kid.put(`/api/learner/me/portfolio/${e.data.id}`, { body: "We planted 20 trees at school." })).status, 200);
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[0].id}/portfolio`)).data.entries.length, 0, "drafts are private to the learner");
  assert.equal((await kid.post(`/api/learner/me/portfolio/${e.data.id}/submit`)).status, 200);
  assert.equal((await kid.put(`/api/learner/me/portfolio/${e.data.id}`, { body: "edit" })).status, 409, "locked after submitting");
  assert.equal((await g.client.get(`/api/parent/children/${w.learners[0].id}/portfolio`)).data.entries.length, 1);
  const q = (await w.teacher.get(`/api/schools/${w.sid}/portfolio`)).data.entries; assert.equal(q.length, 1);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/portfolio/${e.data.id}/review`, { feedback: "Great teamwork. Add what you learned." })).status, 200);
  assert.equal((await kid.get("/api/learner/me/portfolio")).data.entries[0].teacher_feedback, "Great teamwork. Add what you learned.");
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/portfolio/${e.data.id}/review`, { feedback: "again" })).status, 404, "already reviewed");
});
