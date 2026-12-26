/* Synthetic demo school. Refuses to run in production. Every name, email and admission number is invented.
   Accounts use the *.demo.test domain and a published demo password: NEVER use this against real data. */
import "dotenv/config";
import { createApp, makeDeps } from "../src/app";
import { createDb } from "../src/db";
import { MemoryMailer } from "../src/mailer";
import { LocalStore } from "../src/storage";
import { seedReference } from "../src/seed";
import bcrypt from "bcryptjs";
import path from "node:path";

if (process.env.NODE_ENV === "production") { console.error("seed:demo refuses to run when NODE_ENV=production."); process.exit(1); }
const url = process.env.DATABASE_URL; if (!url) { console.error("DATABASE_URL is not set."); process.exit(1); }
const ORIGIN = process.env.PUBLIC_ORIGIN || "http://localhost:5173";
const PASSWORD = process.env.DEMO_PASSWORD || "demo-password-123";
const db = createDb(url);
const mailer = new MemoryMailer();
const deps = makeDeps({ env: { NODE_ENV: "development", PUBLIC_ORIGIN: ORIGIN, MAIL_DRIVER: "memory", TRUSTED_PROXY_HOPS: "0" } as any, db, mailer, store: new LocalStore(path.resolve(process.env.LOCAL_STORAGE_DIR || ".data/files")) });
(deps as any).limit.auth = { take: () => true }; (deps as any).limit.api = { take: () => true };
const app = createApp(deps);

class C { cookie = ""; csrf = "";
  async call(method: string, u: string, json?: any) {
    const headers: Record<string, string> = { origin: ORIGIN, "x-forwarded-for": "10.9.9.9" }; if (this.cookie) headers.cookie = this.cookie; if (method !== "GET") headers["x-csrf-token"] = this.csrf;
    if (json !== undefined) headers["content-type"] = "application/json";
    const res = await app.request(u, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
    const set = res.headers.get("set-cookie"); if (set) { const m = set.match(/^([^=]+)=([^;]*)/); if (m) this.cookie = `${m[1]}=${m[2]}`; }
    const data: any = res.headers.get("content-type")?.includes("json") ? await res.json() : {};
    if (res.status >= 400) throw new Error(`${method} ${u} -> ${res.status} ${JSON.stringify(data)}`);
    if (u === "/api/auth/login") this.csrf = (await this.call("GET", "/api/auth/me")).csrfToken || "";
    return data; }
  get = (u: string) => this.call("GET", u); post = (u: string, b: any = {}) => this.call("POST", u, b); put = (u: string, b: any) => this.call("PUT", u, b);
}
const link = (to: string) => mailer.last(to)!.text.match(/token=([\w-]+)/)![1];

(async () => {
  await seedReference(db);
  if (await db.one("SELECT 1 AS x FROM users WHERE email='operator@demo.test'")) { console.log("Demo data already present; nothing changed."); return db.close(); }
  await db.q("INSERT INTO users (email, name, password_hash, email_verified_at, is_platform_operator) VALUES ('operator@demo.test','Demo Operator',$1,now(),true)", [await bcrypt.hash(PASSWORD, 10)]);
  const op = new C(); await op.post("/api/auth/login", { email: "operator@demo.test", password: PASSWORD });
  const sid = (await op.post("/api/operator/schools", { name: "Mwangaza Demo Primary (synthetic)", county: "Nairobi", admin_email: "admin@demo.test" })).school.id;
  const accept = async (email: string, name: string) => { const c = new C(); await c.post("/api/invitations/accept", { token: link(email), name, password: PASSWORD }); await c.post("/api/auth/login", { email, password: PASSWORD }); return c; };
  const admin = await accept("admin@demo.test", "Wanjiru Admin");
  for (const [email, role] of [["teacher@demo.test", "teacher"], ["lead@demo.test", "assessment_lead"]]) await admin.post(`/api/schools/${sid}/invitations`, { email, role });
  const teacher = await accept("teacher@demo.test", "Otieno Teacher"), lead = await accept("lead@demo.test", "Achieng Lead");
  const year = (await admin.post(`/api/schools/${sid}/years`, { label: "2026", starts_on: "2026-01-05", ends_on: "2026-11-27" })).id;
  const term = (await admin.post(`/api/schools/${sid}/terms`, { academic_year_id: year, name: "Term 3", starts_on: "2026-08-24", ends_on: "2026-10-23" })).id;
  const grade = (await admin.post(`/api/schools/${sid}/grades`, { grade_code: "G4", name: "Grade 4" })).id;
  const stream = (await admin.post(`/api/schools/${sid}/streams`, { grade_id: grade, name: "4 East" })).id;
  const st = await admin.get(`/api/schools/${sid}/structure`); const area = (c: string) => st.learningAreas.find((a: any) => a.code === c).id;
  const tid = (await db.one("SELECT id FROM users WHERE email='teacher@demo.test'")).id;
  for (const [code, enrol] of [["MATH", true], ["ENG", false], ["KISW", false]] as const) { const a = st.learningAreas.find((x: any) => x.code === code); if (a) await admin.post(`/api/schools/${sid}/assignments`, { teacher_user_id: tid, stream_id: stream, learning_area_id: a.id, academic_year_id: year, can_enrol: enrol }); }
  const kids = [["Amani", "Synthetic"], ["Baraka", "Synthetic"], ["Neema", "Synthetic"], ["Zawadi", "Synthetic"]]; const ids: string[] = [];
  for (const [i, [f, l]] of kids.entries()) ids.push((await teacher.post(`/api/schools/${sid}/learners`, { admission_no: `DEMO-${100 + i}`, first_name: f, last_name: l, stream_id: stream, academic_year_id: year })).id);
  const p = await teacher.post(`/api/schools/${sid}/learners/${ids[0]}/guardian-links`, { guardian_email: "parent@demo.test", relationship: "Mother" });
  await admin.post(`/api/schools/${sid}/guardian-links/${p.id}/verify`, { identity_checked: true });
  await accept("parent@demo.test", "Mama Amani (demo)");
  await teacher.post(`/api/schools/${sid}/learners/${ids[1]}/guardian-links`, { guardian_email: "pending-parent@demo.test", relationship: "Father" }); // left pending so the admin card has something to show
  await admin.post(`/api/schools/${sid}/content/approve`, { kind: "template", all: true }); await admin.post(`/api/schools/${sid}/content/approve`, { kind: "home_activity", all: true });
  const outs = (await new C().get("/api/curriculum/outcomes?area=MATH")).outcomes as any[];
  const task = await teacher.post(`/api/schools/${sid}/tasks`, { term_id: term, stream_id: stream, learning_area_id: area("MATH"), title: "Fractions practical", task_type: "practical", outcome_ids: outs.map((o) => o.id), due_on: "2026-09-30" });
  const rows = outs.flatMap((o, i) => [{ learner_id: ids[0], outcome_id: o.id, state: i === 0 ? "rated" : i === 1 ? "rated" : "not_assessed", level_code: i === 0 ? "AE" : i === 1 ? "ME" : null, feedback: i < 2 ? "Showed this clearly while working with drawings." : undefined, evidence_date: i < 2 ? "2026-09-10" : undefined }]);
  await teacher.put(`/api/schools/${sid}/tasks/${task.id}/judgements`, { rows });
  const gen = await teacher.post(`/api/schools/${sid}/reports/generate`, { learner_id: ids[0], term_id: term });
  await teacher.put(`/api/schools/${sid}/report-versions/${gen.versionId}`, { teacher_summary: "Amani is working confidently with halves and quarters. Keep practising comparing fractions." });
  await teacher.post(`/api/schools/${sid}/report-versions/${gen.versionId}/submit`);
  await lead.post(`/api/schools/${sid}/report-versions/${gen.versionId}/review`, { decision: "approve" });
  await lead.post(`/api/schools/${sid}/report-versions/${gen.versionId}/publish`, {});
  await teacher.post("/api/resources", { school_id: sid, kind: "lesson_plan", origin: "teacher_created", licence: "school_owned", title: "Fractions with chapati (synthetic example)", description: "Share a chapati into halves and quarters.", body: "1. Fold. 2. Cut. 3. Name the parts.", language: "en" });
  // ---- school life: grading, exams, class work, timetable, attendance, notices, fees, pathways, learner account ----
  await admin.put(`/api/schools/${sid}/settings`, { learner_access: true, digest_enabled: true });
  await admin.post(`/api/schools/${sid}/grading-schemes`, { name: "Eight level (reported, verify)", preset: "eight_level_reported" });
  const exam = await teacher.post(`/api/schools/${sid}/exams`, { term_id: term, stream_id: stream, learning_area_id: area("MATH"), title: "Opener exam", kind: "opener", exam_date: "2026-09-02", out_of: 50 });
  await teacher.put(`/api/schools/${sid}/exams/${exam.id}/marks`, { rows: [{ learner_id: ids[0], state: "scored", score: 41, remark: "Clear working in the fractions questions." }, { learner_id: ids[1], state: "scored", score: 27 }, { learner_id: ids[2], state: "absent" }] });
  await teacher.post(`/api/schools/${sid}/exams/${exam.id}/publish`);
  const note = await teacher.post(`/api/schools/${sid}/materials`, { kind: "note", title: "Halves and quarters: summary notes", body: "A half is 1 of 2 equal parts. A quarter is 1 of 4 equal parts.", stream_id: stream, learning_area_id: area("MATH") });
  await teacher.post(`/api/schools/${sid}/materials/${note.id}/publish`);
  const hw = await teacher.post(`/api/schools/${sid}/materials`, { kind: "assignment", title: "Fractions at home", body: "Share a chapati or fruit into equal parts. Draw it and label each part.", stream_id: stream, learning_area_id: area("MATH"), due_on: "2027-01-15", max_score: 10 });
  await teacher.post(`/api/schools/${sid}/materials/${hw.id}/publish`);
  await admin.put(`/api/schools/${sid}/timetable/periods`, { periods: [{ label: "Lesson 1", starts_at: "08:00", ends_at: "08:40" }, { label: "Lesson 2", starts_at: "08:40", ends_at: "09:20" }, { label: "Break", starts_at: "09:20", ends_at: "09:40", is_break: true }, { label: "Lesson 3", starts_at: "09:40", ends_at: "10:20" }, { label: "Lesson 4", starts_at: "10:20", ends_at: "11:00" }] });
  await admin.put(`/api/schools/${sid}/timetable/requirements`, { academic_year_id: year, rows: ["MATH", "ENG", "KISW"].filter((c) => st.learningAreas.some((a: any) => a.code === c)).map((c) => ({ stream_id: stream, learning_area_id: area(c), lessons_per_week: c === "MATH" ? 5 : 4 })) });
  await admin.post(`/api/schools/${sid}/timetable/generate`, { academic_year_id: year }); await admin.post(`/api/schools/${sid}/timetable/publish`, { academic_year_id: year });
  await teacher.put(`/api/schools/${sid}/attendance`, { stream_id: stream, date: new Date().toISOString().slice(0, 10), rows: ids.map((id, i) => ({ learner_id: id, status: i === 1 ? "late" : "present" })) });
  await admin.post(`/api/schools/${sid}/announcements`, { audience: "all", title: "Parents' meeting", body: "Term 3 parents' meeting is on Friday. Class teachers will share progress in person." });
  await admin.post(`/api/schools/${sid}/fees/invoices`, { learner_id: ids[0], term_id: term, description: "Term 3 tuition (synthetic)", amount: 12000 });
  await admin.post(`/api/schools/${sid}/fees/receipts`, { learner_id: ids[0], amount: 5000, method: "bank", reference: "SYN-DEMO-1", received_on: "2026-09-05" });
  await admin.put(`/api/schools/${sid}/pathways`, { pathways: [{ pathway_code: "STEM", offered: true }, { pathway_code: "SOCIAL_SCIENCES", offered: true }, { pathway_code: "ARTS_SPORTS", offered: false, note: "Not offered yet" }] });
  await admin.post(`/api/schools/${sid}/learners/${ids[0]}/learner-invite`, { email: "learner@demo.test" }); const kid = await accept("learner@demo.test", "Amani (learner demo)");
  // Control-centre demo: student admission login, a parent link request, a pledge, a letter, teacher profile and rooms.
  await admin.put(`/api/schools/${sid}/login-code`, { login_code: "mwangaza-demo" });
  const act = await admin.post(`/api/schools/${sid}/learners/${ids[2]}/activation-code`, {});
  await admin.post(`/api/schools/${sid}/fees/pledges`, { learner_id: ids[0], amount: 3000, promised_on: "2026-12-30", note: "Synthetic pledge" });
  await teacher.post(`/api/schools/${sid}/letters`, { learner_id: ids[0], title: "Well done on fractions", body: "Amani has shown real care with equal parts this term. Please keep practising at home with food you share." });
  const profiles = await admin.get(`/api/schools/${sid}/teachers/profiles`);
  const areasAll = st.learningAreas.filter((x: any) => ["MATH", "ENG", "KISW"].includes(x.code)).map((x: any) => x.id);
  for (const tch of profiles.teachers) await admin.put(`/api/schools/${sid}/teachers/${tch.id}/profile`, { max_lessons_per_week: 25, areas: areasAll, unavailable: [] });
  await admin.put(`/api/schools/${sid}/rooms`, { rooms: [{ name: "Room 4E", capacity: 40 }, { name: "Room 4W", capacity: 40 }] });
  // Campus demo: family contacts for one-time codes, boarders, exam seating, stock, clubs, community, portfolio.
  for (const [i, e] of [[2, "family-102@demo.test"], [3, "family-103@demo.test"]] as const) await admin.post(`/api/schools/${sid}/learners/${ids[i]}/contacts`, { kind: "email", value: e, label: "Demo family" });
  await admin.post(`/api/schools/${sid}/learners/${ids[2]}/contacts`, { kind: "phone", value: "0712345678", label: "Demo family phone" });
  await admin.put(`/api/schools/${sid}/learners/${ids[0]}/boarding`, { boarding: true }); await admin.put(`/api/schools/${sid}/learners/${ids[1]}/boarding`, { boarding: true });
  const nextTue = new Date(Date.now() + 14 * 86400000); while (nextTue.getUTCDay() !== 2) nextTue.setUTCDate(nextTue.getUTCDate() + 1); const pd = nextTue.toISOString().slice(0, 10);
  for (const [title, a, s0, e0] of [["End of term Maths", "MATH", "08:00", "09:30"], ["End of term English", "ENG", "10:00", "11:30"]] as const) await admin.post(`/api/schools/${sid}/exam-papers`, { term_id: term, title, stream_id: stream, learning_area_id: area(a), paper_date: pd, starts_at: s0, ends_at: e0 });
  await admin.post(`/api/schools/${sid}/exam-plan/generate`, { term_id: term }); await admin.post(`/api/schools/${sid}/exam-plan/publish`, { term_id: term });
  const bk = await admin.post(`/api/schools/${sid}/inventory/items`, { kind: "textbook", title: "Mathematics Grade 4 (synthetic)", total_qty: 40 });
  await teacher.post(`/api/schools/${sid}/inventory/loans`, { item_id: bk.id, learner_id: ids[1], qty: 1 });
  await admin.post(`/api/schools/${sid}/clubs`, { name: "Environment Club", kind: "club", meets: "Thursdays 4pm" });
  await admin.post(`/api/schools/${sid}/community/ensure`, {});
  await kid.post("/api/learner/me/portfolio", { kind: "csl_project", title: "Tree planting at school (synthetic)", body: "We planted ten seedlings near the field and agreed who waters them.", competency: "Citizenship" });
  console.log(`  Student sign-in: school code mwangaza-demo, admission ${`DEMO-${102}`}, one-time activation code ${act.code} (open #/student or #/activate)\n  Parent link demo: school code mwangaza-demo, admission DEMO-103, full name as the school has it`);
  console.log(`Demo ready. Password for every demo account: ${PASSWORD}\n  operator@demo.test  admin@demo.test  lead@demo.test  teacher@demo.test  parent@demo.test  learner@demo.test`);
  await db.close();
})().catch(async (e) => { console.error(String(e.message).replace(/postgres(ql)?:\/\/\S+/g, "[redacted]")); await db.close(); process.exit(1); });
