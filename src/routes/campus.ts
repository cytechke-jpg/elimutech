// Campus life: boarding roll call and exeat, exam seating and invigilation, inventory and clearance, clubs and duty roster,
// moderated communities, competency/CSL portfolio. Viewer routes (parent / learner) are mounted through the shared helpers of school-life.
import type { Hono } from "hono";
import type { Deps } from "../app";
import { type Vars, type C, requireUser, requireSchool, sid, hasRole, assertLearnerAccess, canTeachStream } from "../authz";
import { body, text, uuid, dateOnly, oneOf, bad, conflict, notFound, forbidden, memoryLimiter, HttpError } from "../http";
import { audit } from "../audit";
import { planSeating, checkPlan, planDuty, type Paper } from "../seating";

const ADMINS = ["school_admin"] as const, LEADS = ["school_admin", "assessment_lead"] as const, STAFF = ["school_admin", "assessment_lead", "teacher"] as const;
type V = { both: (suffix: string, fn: (c: C, x: any) => Promise<Response>, o?: { guardianOnly?: boolean }) => void; guardianCtx: (c: C) => Promise<any>; learnerCtx: (c: C) => Promise<any>; gate: (suffix: string, x: any) => Promise<void> };
const timeOk = (v: unknown, what: string) => { if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw bad(`${what} must be a time like 08:30.`); return v; };
const dt = (v: unknown, w: string) => dateOnly(v, w)!;
// Schools run on Kenyan time: "today" is the Nairobi calendar date, not the UTC date (they differ between 00:00 and 03:00 EAT).
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });

export function registerCampus(app: Hono<{ Variables: Vars }>, d: Deps, v: V) {
  const { db } = d;
  const postLimit = memoryLimiter(10, 60);

  /* ================= boarding roll call and exeat ================= */
  app.put("/api/schools/:sid/learners/:lid/boarding", requireUser(), requireSchool(...ADMINS), async (c) => {
    const r = await db.one("UPDATE learners SET boarding=$3 WHERE id=$1 AND school_id=$2 RETURNING id", [uuid(c.req.param("lid")), sid(c), (await body(c)).boarding === true]);
    if (!r) throw notFound(); await audit(db, { actor: c.get("user")!.id, school: sid(c), action: "learner.boarding_set", type: "learner", id: r.id }); return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/roll-call", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), stream = uuid(c.req.query("stream_id"), "class"), on = c.req.query("date") ? dt(c.req.query("date"), "Date") : today(), session = oneOf(c.req.query("session") ?? "evening", ["morning", "evening", "night"] as const, "Session");
    if (!(await canTeachStream(db, u, s, stream)) && !hasRole(u, s, ...LEADS)) throw forbidden("You can only open the roll call for your own classes.");
    return c.json({ date: on, session, rows: await db.q(`SELECT l.id AS learner_id, l.admission_no, l.first_name, l.last_name, rc.status, rc.note,
        (SELECT status FROM exeat_requests x WHERE x.learner_id=l.id AND x.status IN ('approved','departed') AND $2::date BETWEEN x.leave_on AND x.return_by LIMIT 1) AS exeat
      FROM learners l JOIN enrolments e ON e.learner_id=l.id AND e.stream_id=$1 AND e.status='active' LEFT JOIN roll_calls rc ON rc.learner_id=l.id AND rc.on_date=$2 AND rc.session=$3
      WHERE l.boarding AND l.school_id=$4 AND l.status='active' ORDER BY l.admission_no`, [stream, on, session, s]) });
  });
  app.put("/api/schools/:sid/roll-call", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), on = dt(b.on_date, "Date"), session = oneOf(b.session, ["morning", "evening", "night"] as const, "Session"), stream = uuid(b.stream_id, "class");
    if (!(await canTeachStream(db, u, s, stream)) && !hasRole(u, s, ...LEADS)) throw forbidden("You can only record the roll call for your own classes.");
    if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > 300) throw bad("Send between 1 and 300 rows.");
    if (on > today()) throw bad("The roll call cannot be recorded for a future date.");
    await db.tx(async (t) => {
      for (const r of b.rows) {
        const ok = await t.one("SELECT 1 AS x FROM learners l JOIN enrolments e ON e.learner_id=l.id AND e.stream_id=$3 AND e.status='active' WHERE l.id=$1 AND l.school_id=$2 AND l.boarding", [uuid(r.learner_id, "learner"), s, stream]);
        if (!ok) throw bad("A learner in the list is not a boarder in that class.");
        await t.q(`INSERT INTO roll_calls (school_id, learner_id, on_date, session, status, note, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT (learner_id, on_date, session) DO UPDATE SET status=$5, note=$6, recorded_by=$7, recorded_at=now()`, [s, r.learner_id, on, session, oneOf(r.status, ["present", "absent", "sick_bay", "exeat"] as const, "Status"), text(r.note, "Note", { optional: true, max: 200 }), u.id]);
      }
      await audit(t, { actor: u.id, school: s, action: "roll_call.recorded", type: "stream", id: stream, detail: { on, session, n: b.rows.length } });
    });
    return c.json({ ok: true });
  });
  // Parent asks for an exeat; the school decides; staff mark departure and return.
  app.post("/api/parent/children/:lid/exeat", requireUser(), async (c) => {
    const x = await v.guardianCtx(c); await v.gate("/boarding", x); const b = await body(c);
    if (!(await db.one("SELECT 1 AS x FROM learners WHERE id=$1 AND boarding", [x.learnerId]))) throw bad("Exeat requests are for boarding learners only.", "not_boarder");
    const leave = dt(b.leave_on, "Leave date"), ret = dt(b.return_by, "Return date"); if (ret < leave) throw bad("The return date cannot be before the leave date."); if (leave < today()) throw bad("The leave date cannot be in the past.");
    const r = await db.one("INSERT INTO exeat_requests (school_id, learner_id, requested_by, kind, leave_on, return_by, reason, destination) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id", [x.schoolId, x.learnerId, c.get("user")!.id, oneOf(b.kind ?? "exeat", ["exeat", "sick_leave", "other"] as const, "Kind"), leave, ret, text(b.reason, "Reason", { min: 3, max: 300 }), text(b.destination, "Destination", { optional: true, max: 120 })]);
    await audit(db, { actor: c.get("user")!.id, school: x.schoolId, action: "exeat.requested", type: "exeat", id: r.id }); return c.json({ id: r.id }, 201);
  });
  v.both("/boarding", async (c, x) => {
    const l = await db.one("SELECT boarding FROM learners WHERE id=$1", [x.learnerId]);
    const exeats = await db.q("SELECT id, kind, leave_on, return_by, reason, destination, status, decision_note FROM exeat_requests WHERE learner_id=$1 ORDER BY created_at DESC LIMIT 20", [x.learnerId]);
    const calls = await db.q("SELECT on_date, session, status, note FROM roll_calls WHERE learner_id=$1 AND on_date >= current_date - 14 ORDER BY on_date DESC, session LIMIT 60", [x.learnerId]);
    const alerts: string[] = [];
    for (const r of calls.filter((r) => r.status === "absent" && String(r.on_date).slice(0, 10) === today())) alerts.push(`Marked absent at the ${r.session} roll call today.`);
    for (const e of exeats.filter((e) => ["approved", "departed"].includes(e.status) && String(e.return_by).slice(0, 10) < today())) alerts.push(`Exeat was due back on ${String(e.return_by).slice(0, 10)} and the return has not been recorded.`);
    for (const r of calls.filter((r) => r.status === "sick_bay")) if (String(r.on_date).slice(0, 10) === today()) alerts.push("Recorded in the sick bay today.");
    return c.json({ boarding: !!l?.boarding, exeats, calls, alerts });
  });
  app.get("/api/schools/:sid/exeat", requireUser(), requireSchool(...LEADS), async (c) => c.json({ requests: await db.q(
    `SELECT x.id, x.kind, x.leave_on, x.return_by, x.reason, x.destination, x.status, x.decision_note, l.first_name, l.last_name, l.admission_no, u.name AS requested_by
       FROM exeat_requests x JOIN learners l ON l.id=x.learner_id JOIN users u ON u.id=x.requested_by WHERE x.school_id=$1 AND ($2::text IS NULL OR x.status=$2) ORDER BY x.created_at DESC LIMIT 200`, [sid(c), c.req.query("status") || null]) }));
  app.post("/api/schools/:sid/exeat/:id/:action", requireUser(), requireSchool(...LEADS), async (c) => {
    const u = c.get("user")!, s = sid(c), action = oneOf(c.req.param("action"), ["approve", "reject", "depart", "return"] as const, "Action"), b = await body(c);
    const from: Record<string, string[]> = { approve: ["pending"], reject: ["pending"], depart: ["approved"], return: ["departed", "approved"] };
    const to = { approve: "approved", reject: "rejected", depart: "departed", return: "returned" }[action];
    const r = await db.one(`UPDATE exeat_requests SET status=$4, decided_by=CASE WHEN $5 IN ('approve','reject') THEN $6::uuid ELSE decided_by END, decided_at=CASE WHEN $5 IN ('approve','reject') THEN now() ELSE decided_at END,
        decision_note=COALESCE($7, decision_note), departed_at=CASE WHEN $5='depart' THEN now() ELSE departed_at END, returned_at=CASE WHEN $5='return' THEN now() ELSE returned_at END
      WHERE id=$1 AND school_id=$2 AND status = ANY($3) RETURNING id`, [uuid(c.req.param("id")), s, from[action], to, action, u.id, text(b.note, "Note", { optional: true, max: 300 })]);
    if (!r) throw conflict("That request is not in a state that allows this."); await audit(db, { actor: u.id, school: s, action: `exeat.${action}`, type: "exeat", id: r.id }); return c.json({ ok: true });
  });

  /* ================= exam seating and invigilation ================= */
  app.post("/api/schools/:sid/exam-papers", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), b = await body(c), start = timeOk(b.starts_at, "Start"), end = timeOk(b.ends_at, "End"); if (end <= start) throw bad("The paper must end after it starts.");
    if (!(await db.one("SELECT 1 AS x FROM streams WHERE id=$1 AND school_id=$2", [uuid(b.stream_id, "class"), s]))) throw notFound();
    const r = await db.one("INSERT INTO exam_papers (school_id, term_id, title, stream_id, learning_area_id, paper_date, starts_at, ends_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id", [s, uuid(b.term_id, "term"), text(b.title, "Title", { min: 2, max: 100 }), b.stream_id, uuid(b.learning_area_id, "subject"), dt(b.paper_date, "Date"), start, end]);
    await db.q("UPDATE exam_plans SET published_at=NULL WHERE school_id=$1 AND term_id=$2", [s, b.term_id]); await audit(db, { actor: c.get("user")!.id, school: s, action: "exam_paper.created", type: "exam_paper", id: r.id }); return c.json({ id: r.id }, 201);
  });
  app.delete("/api/schools/:sid/exam-papers/:id", requireUser(), requireSchool(...ADMINS), async (c) => { const r = await db.one("DELETE FROM exam_papers WHERE id=$1 AND school_id=$2 RETURNING id", [uuid(c.req.param("id")), sid(c)]); if (!r) throw notFound(); return c.json({ ok: true }); });
  const loadPapers = async (s: string, term: string): Promise<Paper[]> => {
    const ps = await db.q(`SELECT p.id, p.title, p.paper_date::text AS date, to_char(p.starts_at,'HH24:MI') AS start, to_char(p.ends_at,'HH24:MI') AS "end", st.name AS "streamName", p.learning_area_id AS "areaId", p.stream_id AS "streamId"
      FROM exam_papers p JOIN streams st ON st.id=p.stream_id WHERE p.school_id=$1 AND p.term_id=$2`, [s, term]);
    for (const p of ps) p.learners = (await db.q("SELECT l.id, l.admission_no AS adm FROM learners l JOIN enrolments e ON e.learner_id=l.id AND e.stream_id=$1 AND e.status='active' WHERE l.status='active'", [p.streamId]));
    return ps as Paper[];
  };
  app.get("/api/schools/:sid/exam-plan", requireUser(), requireSchool(...LEADS), async (c) => {
    const s = sid(c), term = uuid(c.req.query("term_id"), "term");
    const papers = await db.q(`SELECT p.id, p.title, p.paper_date, to_char(p.starts_at,'HH24:MI') AS starts_at, to_char(p.ends_at,'HH24:MI') AS ends_at, st.name AS stream, la.name_en AS subject,
        (SELECT json_agg(json_build_object('room', r.name, 'seats', n, 'invigilators', COALESCE(inv, '[]'::json)) ORDER BY r.name) FROM (SELECT room_id, count(*)::int AS n FROM exam_seats WHERE paper_id=p.id GROUP BY room_id) z JOIN rooms r ON r.id=z.room_id
          LEFT JOIN LATERAL (SELECT json_agg(u.name) AS inv FROM exam_invigilators i JOIN users u ON u.id=i.teacher_user_id WHERE i.paper_id=p.id AND i.room_id=z.room_id) q ON true) AS rooms
      FROM exam_papers p JOIN streams st ON st.id=p.stream_id JOIN cur_learning_areas la ON la.id=p.learning_area_id WHERE p.school_id=$1 AND p.term_id=$2 ORDER BY p.paper_date, p.starts_at`, [s, term]);
    return c.json({ papers, plan: await db.one("SELECT generated_at, conflicts, published_at FROM exam_plans WHERE school_id=$1 AND term_id=$2", [s, term]) });
  });
  app.post("/api/schools/:sid/exam-plan/generate", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), term = uuid(b.term_id, "term"), dry = b.dry_run === true;
    const papers = await loadPapers(s, term); if (!papers.length) throw bad("Add exam papers first.");
    const rooms = (await db.q("SELECT id, name, capacity FROM rooms WHERE school_id=$1 AND capacity IS NOT NULL", [s])) as any[]; if (!rooms.length) throw bad("Add rooms with a capacity first (Admin > Teachers & auto-timetable).");
    const teachers = (await db.q("SELECT DISTINCT u.id, u.name FROM school_memberships m JOIN users u ON u.id=m.user_id WHERE m.school_id=$1 AND m.role='teacher' AND m.status='active'", [s])) as any[]; if (!teachers.length) throw bad("There are no teachers to invigilate.");
    const teach = new Set((await db.q("SELECT teacher_user_id, stream_id, learning_area_id FROM subject_assignments WHERE school_id=$1 AND revoked_at IS NULL", [s])).map((r) => `${r.teacher_user_id}|${r.stream_id}|${r.learning_area_id}`));
    const plan = planSeating(papers, rooms, teachers, { teachesSubject: (t, st, a) => teach.has(`${t}|${st}|${a}`) });
    const result = { seats: plan.seats.length, invigilations: plan.invigilators.length, conflicts: plan.conflicts, load: Object.entries(plan.load).map(([id, n]) => ({ name: teachers.find((t) => t.id === id)?.name, duties: n })), saved: false };
    if (dry) return c.json(result);
    await db.tx(async (t) => {
      await t.q("DELETE FROM exam_seats WHERE paper_id IN (SELECT id FROM exam_papers WHERE school_id=$1 AND term_id=$2)", [s, term]);
      await t.q("DELETE FROM exam_invigilators WHERE paper_id IN (SELECT id FROM exam_papers WHERE school_id=$1 AND term_id=$2)", [s, term]);
      for (const x of plan.seats) await t.q("INSERT INTO exam_seats (paper_id, learner_id, room_id, seat_no) VALUES ($1,$2,$3,$4)", [x.paper, x.learner, x.room, x.seat]);
      for (const x of plan.invigilators) await t.q("INSERT INTO exam_invigilators (paper_id, room_id, teacher_user_id) VALUES ($1,$2,$3)", [x.paper, x.room, x.teacher]);
      await t.q("INSERT INTO exam_plans (school_id, term_id, generated_by, conflicts) VALUES ($1,$2,$3,$4) ON CONFLICT (school_id, term_id) DO UPDATE SET generated_at=now(), generated_by=$3, conflicts=$4, published_at=NULL", [s, term, u.id, JSON.stringify(plan.conflicts)]);
      await audit(t, { actor: u.id, school: s, action: "exam_plan.generated", detail: { seats: plan.seats.length, conflicts: plan.conflicts.length } });
    });
    return c.json({ ...result, saved: true });
  });
  app.get("/api/schools/:sid/exam-plan/check", requireUser(), requireSchool(...LEADS), async (c) => {
    const s = sid(c), term = uuid(c.req.query("term_id"), "term"), papers = await loadPapers(s, term);
    const rooms = (await db.q("SELECT id, name, capacity FROM rooms WHERE school_id=$1", [s])) as any[];
    const seats = (await db.q("SELECT paper_id AS paper, learner_id AS learner, room_id AS room, seat_no AS seat FROM exam_seats WHERE paper_id IN (SELECT id FROM exam_papers WHERE school_id=$1 AND term_id=$2)", [s, term])) as any[];
    const inv = (await db.q("SELECT paper_id AS paper, room_id AS room, teacher_user_id AS teacher FROM exam_invigilators WHERE paper_id IN (SELECT id FROM exam_papers WHERE school_id=$1 AND term_id=$2)", [s, term])) as any[];
    const issues = checkPlan(papers, rooms, seats, inv); return c.json({ ok: issues.length === 0, issues });
  });
  app.post("/api/schools/:sid/exam-plan/publish", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), term = uuid((await body(c)).term_id, "term"), papers = await loadPapers(s, term);
    const seats = (await db.q("SELECT paper_id AS paper, learner_id AS learner, room_id AS room, seat_no AS seat FROM exam_seats WHERE paper_id IN (SELECT id FROM exam_papers WHERE school_id=$1 AND term_id=$2)", [s, term])) as any[];
    const inv = (await db.q("SELECT paper_id AS paper, room_id AS room, teacher_user_id AS teacher FROM exam_invigilators WHERE paper_id IN (SELECT id FROM exam_papers WHERE school_id=$1 AND term_id=$2)", [s, term])) as any[];
    const issues = checkPlan(papers, (await db.q("SELECT id, name, capacity FROM rooms WHERE school_id=$1", [s])) as any[], seats, inv);
    if (issues.length) throw conflict(`Fix these first: ${issues.slice(0, 3).join(" ")}`);
    if (!(await db.one("UPDATE exam_plans SET published_at=now() WHERE school_id=$1 AND term_id=$2 RETURNING 1 AS x", [s, term]))) throw bad("Generate the plan first.");
    await audit(db, { actor: c.get("user")!.id, school: s, action: "exam_plan.published" }); return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/invigilation/mine", requireUser(), requireSchool(...STAFF), async (c) => c.json({ duties: await db.q(
    `SELECT p.title, p.paper_date, to_char(p.starts_at,'HH24:MI') AS starts_at, to_char(p.ends_at,'HH24:MI') AS ends_at, r.name AS room, st.name AS stream FROM exam_invigilators i JOIN exam_papers p ON p.id=i.paper_id JOIN rooms r ON r.id=i.room_id JOIN streams st ON st.id=p.stream_id
      JOIN exam_plans ep ON ep.school_id=p.school_id AND ep.term_id=p.term_id AND ep.published_at IS NOT NULL WHERE p.school_id=$1 AND i.teacher_user_id=$2 ORDER BY p.paper_date, p.starts_at`, [sid(c), c.get("user")!.id]) }));
  v.both("/seating", async (c, x) => c.json({ papers: await db.q(
    `SELECT p.title, p.paper_date, to_char(p.starts_at,'HH24:MI') AS starts_at, to_char(p.ends_at,'HH24:MI') AS ends_at, la.name_en AS subject, r.name AS room, s.seat_no FROM exam_seats s JOIN exam_papers p ON p.id=s.paper_id JOIN rooms r ON r.id=s.room_id JOIN cur_learning_areas la ON la.id=p.learning_area_id
      JOIN exam_plans ep ON ep.school_id=p.school_id AND ep.term_id=p.term_id AND ep.published_at IS NOT NULL WHERE s.learner_id=$1 AND p.school_id=$2 AND p.paper_date >= current_date - 1 ORDER BY p.paper_date, p.starts_at`, [x.learnerId, x.schoolId]) }));

  /* ================= inventory and clearance ================= */
  app.post("/api/schools/:sid/inventory/items", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), b = await body(c), qty = Number(b.total_qty); if (!Number.isInteger(qty) || qty < 0 || qty > 100000) throw bad("Quantity must be a whole number.");
    try { const r = await db.one("INSERT INTO inventory_items (school_id, kind, title, code, total_qty, replacement_cents) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [s, oneOf(b.kind, ["textbook", "lab", "library", "other"] as const, "Kind"), text(b.title, "Title", { min: 2, max: 120 }), text(b.code, "Code", { optional: true, max: 40 }), qty, b.replacement ? Math.round(Number(b.replacement) * 100) : null]); await audit(db, { actor: c.get("user")!.id, school: s, action: "inventory.item_added", type: "inventory_item", id: r.id }); return c.json({ id: r.id }, 201); }
    catch (e: any) { if (e?.code === "23505") throw conflict("An item with that title already exists."); throw e; }
  });
  app.get("/api/schools/:sid/inventory/items", requireUser(), requireSchool(...STAFF), async (c) => c.json({ items: await db.q(
    `SELECT i.id, i.kind, i.title, i.code, i.total_qty, i.total_qty - COALESCE(sum(l.qty) FILTER (WHERE l.returned_on IS NULL), 0)::int AS available FROM inventory_items i LEFT JOIN inventory_loans l ON l.item_id=i.id WHERE i.school_id=$1 GROUP BY i.id ORDER BY i.kind, i.title`, [sid(c)]) }));
  app.post("/api/schools/:sid/inventory/loans", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), lid = uuid(b.learner_id, "learner"), qty = Number(b.qty ?? 1); if (!Number.isInteger(qty) || qty < 1 || qty > 50) throw bad("Quantity must be 1 to 50.");
    if (!(await db.one("SELECT 1 AS x FROM learners WHERE id=$1 AND school_id=$2 AND status='active'", [lid, s]))) throw notFound();
    const id = await db.tx(async (t) => {
      const it = await t.one("SELECT id, total_qty FROM inventory_items WHERE id=$1 AND school_id=$2 FOR UPDATE", [uuid(b.item_id, "item"), s]); if (!it) throw notFound();
      const out = (await t.one("SELECT COALESCE(sum(qty),0)::int AS n FROM inventory_loans WHERE item_id=$1 AND returned_on IS NULL", [it.id])).n;
      if (out + qty > it.total_qty) throw conflict(`Only ${it.total_qty - out} left in stock.`);
      const r = await t.one("INSERT INTO inventory_loans (school_id, item_id, learner_id, qty, issued_on, due_on, issued_by) VALUES ($1,$2,$3,$4, current_date, $5, $6) RETURNING id", [s, it.id, lid, qty, b.due_on ? dt(b.due_on, "Due date") : null, u.id]);
      await audit(t, { actor: u.id, school: s, action: "inventory.issued", type: "learner", id: lid, detail: { item: it.id, qty } }); return r.id;
    });
    return c.json({ id }, 201);
  });
  app.post("/api/schools/:sid/inventory/loans/:id/return", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, r = await db.one("UPDATE inventory_loans SET returned_on=current_date, received_by=$3, condition_note=$4 WHERE id=$1 AND school_id=$2 AND returned_on IS NULL RETURNING id, learner_id", [uuid(c.req.param("id")), sid(c), u.id, text((await body(c)).condition_note, "Condition", { optional: true, max: 200 })]);
    if (!r) throw conflict("That loan is already returned or does not exist."); await audit(db, { actor: u.id, school: sid(c), action: "inventory.returned", type: "learner", id: r.learner_id }); return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/inventory/loans", requireUser(), requireSchool(...STAFF), async (c) => c.json({ loans: await db.q(
    `SELECT l.id, l.qty, l.issued_on, l.due_on, l.returned_on, i.title, i.kind, n.first_name, n.last_name, n.admission_no FROM inventory_loans l JOIN inventory_items i ON i.id=l.item_id JOIN learners n ON n.id=l.learner_id
      WHERE l.school_id=$1 AND ($2::boolean IS NOT TRUE OR l.returned_on IS NULL) ORDER BY l.issued_on DESC LIMIT 300`, [sid(c), c.req.query("open") === "1"]) }));
  const learnerClearance = async (schoolId: string, learnerId: string, withFees: boolean) => {
    const loans = await db.q("SELECT i.title, l.qty, l.due_on FROM inventory_loans l JOIN inventory_items i ON i.id=l.item_id WHERE l.learner_id=$1 AND l.returned_on IS NULL ORDER BY l.issued_on", [learnerId]);
    let balance: number | null = null;
    if (withFees) balance = Number((await db.one("SELECT (COALESCE((SELECT sum(amount_cents) FROM fee_invoices WHERE learner_id=$1),0) - COALESCE((SELECT sum(amount_cents) FROM fee_receipts WHERE learner_id=$1),0))::bigint AS b", [learnerId])).b) / 100;
    return { cleared: loans.length === 0 && (balance === null || balance <= 0), open_loans: loans, fee_balance: balance };
  };
  v.both("/clearance", async (c, x) => c.json(await learnerClearance(x.schoolId, x.learnerId, x.viewer === "guardian")));
  app.get("/api/schools/:sid/clearance", requireUser(), requireSchool(...LEADS), async (c) => {
    const s = sid(c), stream = uuid(c.req.query("stream_id"), "class"), out = [];
    for (const l of await db.q("SELECT l.id, l.admission_no, l.first_name, l.last_name FROM learners l JOIN enrolments e ON e.learner_id=l.id AND e.stream_id=$1 AND e.status='active' WHERE l.school_id=$2 AND l.status='active' ORDER BY l.admission_no", [stream, s])) out.push({ ...l, ...(await learnerClearance(s, l.id, true)) });
    return c.json({ learners: out });
  });

  /* ================= clubs and duty roster ================= */
  app.post("/api/schools/:sid/clubs", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c), b = await body(c);
    try { const r = await db.one("INSERT INTO clubs (school_id, name, kind, patron_user_id, meets) VALUES ($1,$2,$3,$4,$5) RETURNING id", [s, text(b.name, "Name", { min: 2, max: 80 }), oneOf(b.kind ?? "club", ["club", "sport", "house", "other"] as const, "Kind"), b.patron_user_id ? uuid(b.patron_user_id, "patron") : null, text(b.meets, "Meets", { optional: true, max: 120 })]); await audit(db, { actor: c.get("user")!.id, school: s, action: "club.created", type: "club", id: r.id }); return c.json({ id: r.id }, 201); }
    catch (e: any) { if (e?.code === "23505") throw conflict("A club with that name exists."); throw e; }
  });
  app.get("/api/schools/:sid/clubs", requireUser(), requireSchool(...STAFF), async (c) => c.json({ clubs: await db.q(`SELECT c.id, c.name, c.kind, c.meets, u.name AS patron, (SELECT count(*)::int FROM club_members m WHERE m.club_id=c.id) AS members FROM clubs c LEFT JOIN users u ON u.id=c.patron_user_id WHERE c.school_id=$1 ORDER BY c.name`, [sid(c)]) }));
  app.get("/api/schools/:sid/clubs/:id/members", requireUser(), requireSchool(...STAFF), async (c) => c.json({ members: await db.q("SELECT l.id AS learner_id, l.admission_no, l.first_name, l.last_name, m.role FROM club_members m JOIN clubs cl ON cl.id=m.club_id AND cl.school_id=$2 JOIN learners l ON l.id=m.learner_id WHERE m.club_id=$1 ORDER BY l.first_name", [uuid(c.req.param("id")), sid(c)]) }));
  app.put("/api/schools/:sid/clubs/:id/members", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), club = await db.one("SELECT id, patron_user_id FROM clubs WHERE id=$1 AND school_id=$2", [uuid(c.req.param("id")), s]); if (!club) throw notFound();
    if (!hasRole(u, s, ...ADMINS) && club.patron_user_id !== u.id) throw forbidden("Only the patron or an administrator can change the members.");
    if (!Array.isArray(b.add ?? []) || !Array.isArray(b.remove ?? [])) throw bad("add and remove must be lists.");
    await db.tx(async (t) => {
      for (const l of b.add ?? []) { if (!(await t.one("SELECT 1 AS x FROM learners WHERE id=$1 AND school_id=$2", [uuid(l.learner_id, "learner"), s]))) throw notFound(); await t.q("INSERT INTO club_members (club_id, learner_id, role) VALUES ($1,$2,$3) ON CONFLICT (club_id, learner_id) DO UPDATE SET role=$3", [club.id, l.learner_id, text(l.role ?? "member", "Role", { max: 30 })]); }
      for (const id of b.remove ?? []) await t.q("DELETE FROM club_members WHERE club_id=$1 AND learner_id=$2", [club.id, uuid(id, "learner")]);
      await audit(t, { actor: u.id, school: s, action: "club.members_changed", type: "club", id: club.id });
    });
    return c.json({ ok: true });
  });
  v.both("/clubs", async (c, x) => c.json({ clubs: await db.q("SELECT cl.name, cl.kind, cl.meets, m.role, u.name AS patron FROM club_members m JOIN clubs cl ON cl.id=m.club_id LEFT JOIN users u ON u.id=cl.patron_user_id WHERE m.learner_id=$1 AND cl.school_id=$2 ORDER BY cl.name", [x.learnerId, x.schoolId]) }));
  app.post("/api/schools/:sid/duty-roster/generate", requireUser(), requireSchool(...ADMINS), async (c) => {
    const u = c.get("user")!, s = sid(c), b = await body(c), from = dt(b.from, "From"), to = dt(b.to, "To");
    const duties: string[] = (Array.isArray(b.duties) ? b.duties : []).map((x: unknown) => text(x, "Duty", { min: 2, max: 60 })!); if (!duties.length || duties.length > 10) throw bad("Give between 1 and 10 duties.");
    if (to < from || (new Date(to).getTime() - new Date(from).getTime()) / 86400000 > 120) throw bad("Choose a range of up to 120 days.");
    const dates: string[] = []; for (let t = new Date(from + "T00:00:00Z"); t <= new Date(to + "T00:00:00Z"); t = new Date(t.getTime() + 86400000)) dates.push(t.toISOString().slice(0, 10));
    const teachers = (await db.q("SELECT DISTINCT u.id, u.name FROM school_memberships m JOIN users u ON u.id=m.user_id WHERE m.school_id=$1 AND m.role='teacher' AND m.status='active'", [s])) as any[]; if (!teachers.length) throw bad("There are no teachers.");
    const existing = (await db.q("SELECT duty_date::text AS date, duty, teacher_user_id AS teacher FROM duty_roster WHERE school_id=$1 AND duty_date BETWEEN $2 AND $3", [s, from, to])) as any[];
    const plan = planDuty(dates, duties, teachers, existing);
    if (b.dry_run !== true) await db.tx(async (t) => { for (const a of plan.assignments) await t.q("INSERT INTO duty_roster (school_id, duty_date, duty, teacher_user_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [s, a.date, a.duty, a.teacher]); await audit(t, { actor: u.id, school: s, action: "duty_roster.generated", detail: { added: plan.assignments.length } }); });
    return c.json({ added: plan.assignments.length, conflicts: plan.conflicts, load: Object.entries(plan.load).map(([id, n]) => ({ name: teachers.find((t) => t.id === id)?.name, duties: n })), saved: b.dry_run !== true });
  });
  app.get("/api/schools/:sid/duty-roster", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), mine = c.req.query("mine") === "1" || !hasRole(u, s, ...LEADS);
    return c.json({ duties: await db.q(`SELECT r.id, r.duty_date, r.duty, r.note, u.name AS teacher FROM duty_roster r JOIN users u ON u.id=r.teacher_user_id WHERE r.school_id=$1 AND r.duty_date >= current_date - 1 AND ($2::boolean IS NOT TRUE OR r.teacher_user_id=$3) ORDER BY r.duty_date, r.duty LIMIT 300`, [s, mine, u.id]) });
  });
  app.delete("/api/schools/:sid/duty-roster/:id", requireUser(), requireSchool(...ADMINS), async (c) => { const r = await db.one("DELETE FROM duty_roster WHERE id=$1 AND school_id=$2 RETURNING id", [uuid(c.req.param("id")), sid(c)]); if (!r) throw notFound(); return c.json({ ok: true }); });

  /* ================= moderated communities ================= */
  // Class space: parents with a verified link to a learner in the class, that class's teachers, and administrators. Teachers space: school staff.
  const access = async (userId: string, spaceId: string) => {
    const sp = await db.one("SELECT * FROM community_spaces WHERE id=$1", [spaceId]); if (!sp) return null;
    const roles = (await db.q("SELECT role FROM school_memberships WHERE school_id=$1 AND user_id=$2 AND status='active'", [sp.school_id, userId])).map((r) => r.role as string);
    const mod = roles.includes("school_admin");
    if (sp.kind === "teachers") return roles.some((r) => ["school_admin", "assessment_lead", "teacher"].includes(r)) ? { sp, role: mod ? "moderator" : "member", label: null as string | null } : null;
    const teaches = roles.includes("teacher") && !!(await db.one("SELECT 1 AS x FROM subject_assignments WHERE school_id=$1 AND teacher_user_id=$2 AND stream_id=$3 AND revoked_at IS NULL", [sp.school_id, userId, sp.stream_id]));
    const parent = !!(await db.one("SELECT 1 AS x FROM guardian_links g JOIN enrolments e ON e.learner_id=g.learner_id AND e.stream_id=$3 AND e.status='active' WHERE g.school_id=$1 AND g.guardian_user_id=$2 AND g.status='verified'", [sp.school_id, userId, sp.stream_id]));
    if (mod) return { sp, role: "moderator", label: null }; if (teaches) return { sp, role: "moderator", label: null }; if (parent) return { sp, role: "member", label: null }; return null;
  };
  app.post("/api/schools/:sid/community/ensure", requireUser(), requireSchool(...ADMINS), async (c) => {
    const s = sid(c);
    await db.q(`INSERT INTO community_spaces (school_id, kind, stream_id, name) SELECT $1,'class_parents', st.id, 'Parents of ' || g.name || ' ' || st.name FROM streams st JOIN grades g ON g.id=st.grade_id WHERE st.school_id=$1 ON CONFLICT (stream_id) WHERE stream_id IS NOT NULL DO NOTHING`, [s]);
    await db.q("INSERT INTO community_spaces (school_id, kind, name) VALUES ($1,'teachers','Teachers') ON CONFLICT (school_id) WHERE kind='teachers' DO NOTHING", [s]);
    await audit(db, { actor: c.get("user")!.id, school: s, action: "community.ensured" }); return c.json({ ok: true });
  });
  app.get("/api/community/spaces", requireUser(), async (c) => {
    const u = c.get("user")!, all = await db.q("SELECT s.id, s.name, s.kind, s.locked, s.school_id FROM community_spaces s WHERE s.school_id IN (SELECT school_id FROM school_memberships WHERE user_id=$1 AND status='active') ORDER BY s.kind DESC, s.name", [u.id]), out = [];
    for (const sp of all) { const a = await access(u.id, sp.id); if (a) out.push({ id: sp.id, name: sp.name, kind: sp.kind, locked: sp.locked, role: a.role }); }
    return c.json({ spaces: out });
  });
  const displayName = (r: any) => (r.role === "school_admin" ? `${r.name} (administrator)` : r.role === "teacher" || r.role === "assessment_lead" ? `${r.name} (teacher)` : "Parent");
  app.get("/api/community/spaces/:id/posts", requireUser(), async (c) => {
    const u = c.get("user")!, a = await access(u.id, uuid(c.req.param("id"))); if (!a) throw notFound();
    const rows = await db.q(`SELECT p.id, p.body, p.status, p.created_at, p.author_user_id, p.hidden_reason, u.name, COALESCE((SELECT m.role FROM school_memberships m WHERE m.user_id=u.id AND m.school_id=$2 AND m.status='active' ORDER BY (m.role='school_admin') DESC, (m.role IN ('teacher','assessment_lead')) DESC LIMIT 1),'guardian') AS role
      FROM community_posts p JOIN users u ON u.id=p.author_user_id WHERE p.space_id=$1 ORDER BY p.created_at DESC LIMIT 100`, [a.sp.id, a.sp.school_id]);
    return c.json({ space: { id: a.sp.id, name: a.sp.name, locked: a.sp.locked, role: a.role, rules: "Be kind. No phone numbers, emails or photos of other people's children. Reports go to the school." }, posts: rows.map((r) => ({ id: r.id, mine: r.author_user_id === u.id, author: displayName(r), at: r.created_at, status: r.status, body: r.status === "hidden" && a.role !== "moderator" ? null : r.body, hidden_reason: a.role === "moderator" ? r.hidden_reason : undefined })) });
  });
  app.post("/api/community/spaces/:id/posts", requireUser(), async (c) => {
    const u = c.get("user")!, a = await access(u.id, uuid(c.req.param("id"))); if (!a) throw notFound();
    if (!postLimit.take(`u:${u.id}`)) throw new HttpError(429, "You are posting too quickly. Please wait a minute.");
    if (a.sp.locked && a.role !== "moderator") throw forbidden("This space is locked by the school.");
    const mute = await db.one("SELECT until FROM community_mutes WHERE space_id=$1 AND user_id=$2 AND until > now()", [a.sp.id, u.id]); if (mute) throw forbidden("You cannot post here until the school lifts the pause.");
    const bodyText = text((await body(c)).body, "Message", { min: 1, max: 1000 })!;
    if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(bodyText) || /(?:\+?254|0)[\s-]?[17](?:[\s-]?\d){8}/.test(bodyText)) throw bad("Please do not share phone numbers or email addresses here.", "contact_details");
    if (/https?:\/\//i.test(bodyText)) throw bad("Links are not allowed in this space.", "links");
    const r = await db.one("INSERT INTO community_posts (space_id, author_user_id, body) VALUES ($1,$2,$3) RETURNING id", [a.sp.id, u.id, bodyText]); return c.json({ id: r.id }, 201);
  });
  app.post("/api/community/posts/:id/report", requireUser(), async (c) => {
    const u = c.get("user")!, p = await db.one("SELECT id, space_id FROM community_posts WHERE id=$1", [uuid(c.req.param("id"))]); if (!p || !(await access(u.id, p.space_id))) throw notFound();
    try { await db.q("INSERT INTO community_reports (post_id, reporter_user_id, reason) VALUES ($1,$2,$3)", [p.id, u.id, text((await body(c)).reason, "Reason", { min: 3, max: 200 })]); } catch (e: any) { if (e?.code === "23505") throw conflict("You already reported this."); throw e; }
    return c.json({ ok: true }, 201);
  });
  const modOf = async (c: C, postId: string) => { const u = c.get("user")!, p = await db.one("SELECT p.id, p.space_id, p.author_user_id FROM community_posts p WHERE p.id=$1", [postId]); const a = p && (await access(u.id, p.space_id)); if (!p || !a || a.role !== "moderator") throw notFound(); return { u, p, a }; };
  app.get("/api/schools/:sid/community/reports", requireUser(), requireSchool(...ADMINS), async (c) => c.json({ reports: await db.q(`SELECT r.id, r.reason, r.created_at, p.id AS post_id, p.body, p.status, sp.name AS space FROM community_reports r JOIN community_posts p ON p.id=r.post_id JOIN community_spaces sp ON sp.id=p.space_id WHERE sp.school_id=$1 AND r.status='open' ORDER BY r.created_at`, [sid(c)]) }));
  app.post("/api/community/posts/:id/hide", requireUser(), async (c) => { const { u, p } = await modOf(c, uuid(c.req.param("id"))); const reason = text((await body(c)).reason, "Reason", { min: 3, max: 200 }); await db.q("UPDATE community_posts SET status='hidden', hidden_by=$2, hidden_reason=$3 WHERE id=$1", [p.id, u.id, reason]); await db.q("UPDATE community_reports SET status='resolved' WHERE post_id=$1", [p.id]); await audit(db, { actor: u.id, action: "community.post_hidden", type: "post", id: p.id }); return c.json({ ok: true }); });
  app.post("/api/community/posts/:id/restore", requireUser(), async (c) => { const { u, p } = await modOf(c, uuid(c.req.param("id"))); await db.q("UPDATE community_posts SET status='visible', hidden_by=NULL, hidden_reason=NULL WHERE id=$1", [p.id]); await db.q("UPDATE community_reports SET status='resolved' WHERE post_id=$1", [p.id]); await audit(db, { actor: u.id, action: "community.post_restored", type: "post", id: p.id }); return c.json({ ok: true }); });
  app.post("/api/community/spaces/:id/lock", requireUser(), async (c) => { const u = c.get("user")!, a = await access(u.id, uuid(c.req.param("id"))); if (!a || a.role !== "moderator") throw notFound(); const lock = (await body(c)).locked === true; await db.q("UPDATE community_spaces SET locked=$2 WHERE id=$1", [a.sp.id, lock]); await audit(db, { actor: u.id, school: a.sp.school_id, action: lock ? "community.locked" : "community.unlocked", type: "space", id: a.sp.id }); return c.json({ ok: true }); });
  app.post("/api/community/posts/:id/mute-author", requireUser(), async (c) => { const { u, p } = await modOf(c, uuid(c.req.param("id"))), b = await body(c), hours = Math.min(Math.max(Number(b.hours) || 24, 1), 24 * 30); if (p.author_user_id === u.id) throw bad("You cannot pause yourself."); await db.q("INSERT INTO community_mutes (space_id, user_id, until, reason, muted_by) VALUES ($1,$2, now() + make_interval(hours => $3), $4, $5) ON CONFLICT (space_id, user_id) DO UPDATE SET until=EXCLUDED.until, reason=EXCLUDED.reason, muted_by=EXCLUDED.muted_by", [p.space_id, p.author_user_id, hours, text(b.reason, "Reason", { optional: true, max: 200 }), u.id]); await audit(db, { actor: u.id, action: "community.author_paused", type: "user", id: p.author_user_id, detail: { hours } }); return c.json({ ok: true }); });

  /* ================= competency / CSL portfolio ================= */
  const KINDS = ["csl_project", "competency_evidence", "reflection"] as const;
  v.both("/portfolio", async (c, x) => c.json({ entries: await db.q(`SELECT e.id, e.kind, e.title, e.body, e.competency, e.status, e.teacher_feedback, e.updated_at, la.name_en AS subject FROM portfolio_entries e LEFT JOIN cur_learning_areas la ON la.id=e.learning_area_id
      WHERE e.learner_id=$1 AND ($2::boolean OR e.status <> 'draft') ORDER BY e.updated_at DESC LIMIT 100`, [x.learnerId, x.viewer === "learner"]) }));
  app.post("/api/learner/me/portfolio", requireUser(), async (c) => {
    const x = await v.learnerCtx(c); await v.gate("/portfolio", x); const b = await body(c);
    const r = await db.one("INSERT INTO portfolio_entries (school_id, learner_id, kind, title, body, learning_area_id, competency) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id", [x.schoolId, x.learnerId, oneOf(b.kind, KINDS, "Kind"), text(b.title, "Title", { min: 2, max: 120 }), text(b.body, "Text", { optional: true, max: 6000 }) ?? "", b.learning_area_id ? uuid(b.learning_area_id, "subject") : null, text(b.competency, "Competency", { optional: true, max: 60 })]);
    return c.json({ id: r.id }, 201);
  });
  app.put("/api/learner/me/portfolio/:id", requireUser(), async (c) => {
    const x = await v.learnerCtx(c), b = await body(c);
    const r = await db.one("UPDATE portfolio_entries SET title=COALESCE($3,title), body=COALESCE($4,body), competency=COALESCE($5,competency), updated_at=now() WHERE id=$1 AND learner_id=$2 AND status='draft' RETURNING id", [uuid(c.req.param("id")), x.learnerId, b.title ? text(b.title, "Title", { min: 2, max: 120 }) : null, typeof b.body === "string" ? text(b.body, "Text", { max: 6000 }) ?? "" : null, b.competency ? text(b.competency, "Competency", { max: 60 }) : null]);
    if (!r) throw conflict("Only a draft can be edited."); return c.json({ ok: true });
  });
  app.post("/api/learner/me/portfolio/:id/submit", requireUser(), async (c) => {
    const x = await v.learnerCtx(c), r = await db.one("UPDATE portfolio_entries SET status='submitted', updated_at=now() WHERE id=$1 AND learner_id=$2 AND status='draft' AND length(body) > 0 RETURNING id", [uuid(c.req.param("id")), x.learnerId]);
    if (!r) throw conflict("Write something first, and only drafts can be submitted."); await audit(db, { actor: c.get("user")!.id, school: x.schoolId, action: "portfolio.submitted", type: "portfolio", id: r.id }); return c.json({ ok: true });
  });
  app.get("/api/schools/:sid/portfolio", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), rows = await db.q(`SELECT e.id, e.kind, e.title, e.body, e.competency, e.status, e.teacher_feedback, e.updated_at, l.id AS learner_id, l.first_name, l.last_name, la.name_en AS subject,
        (SELECT stream_id FROM enrolments en WHERE en.learner_id=l.id AND en.status='active' LIMIT 1) AS stream_id FROM portfolio_entries e JOIN learners l ON l.id=e.learner_id LEFT JOIN cur_learning_areas la ON la.id=e.learning_area_id
      WHERE e.school_id=$1 AND e.status = ANY($2) ORDER BY e.updated_at DESC LIMIT 200`, [s, c.req.query("status") === "reviewed" ? ["reviewed"] : ["submitted"]]);
    const out = []; for (const r of rows) if (hasRole(u, s, ...LEADS) || (r.stream_id && (await canTeachStream(db, u, s, r.stream_id)))) out.push(r);
    return c.json({ entries: out });
  });
  app.post("/api/schools/:sid/portfolio/:id/review", requireUser(), requireSchool(...STAFF), async (c) => {
    const u = c.get("user")!, s = sid(c), e = await db.one("SELECT e.id, e.learner_id FROM portfolio_entries e WHERE e.id=$1 AND e.school_id=$2 AND e.status='submitted'", [uuid(c.req.param("id")), s]); if (!e) throw notFound();
    await assertLearnerAccess(db, u, s, e.learner_id);
    await db.q("UPDATE portfolio_entries SET status='reviewed', teacher_feedback=$2, reviewed_by=$3, reviewed_at=now() WHERE id=$1", [e.id, text((await body(c)).feedback, "Feedback", { min: 3, max: 1000 }), u.id]);
    await audit(db, { actor: u.id, school: s, action: "portfolio.reviewed", type: "portfolio", id: e.id }); return c.json({ ok: true });
  });
}
