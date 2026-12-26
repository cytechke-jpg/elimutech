import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import bcrypt from "bcryptjs";
import { createApp, makeDeps } from "../../src/app";
import { createDb, type Db } from "../../src/db";
import { migrate } from "../../src/migrate";
import { seedReference } from "../../src/seed";
import { MemoryMailer } from "../../src/mailer";
import { LocalStore } from "../../src/storage";
import { totp } from "../../src/crypto";

export const PG_BASE = process.env.TEST_PG_URL || "postgres://postgres@127.0.0.1:55432";
const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS = path.resolve(here, "../../migrations");
export const ORIGIN = "https://elimutech.test";

export async function freshDatabase(prefix = "t"): Promise<{ url: string; drop(): Promise<void> }> {
  const name = `${prefix}_${crypto.randomBytes(5).toString("hex")}`;
  const admin = new pg.Client({ connectionString: `${PG_BASE}/postgres` });
  await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  return { url: `${PG_BASE}/${name}`, async drop() { const a = new pg.Client({ connectionString: `${PG_BASE}/postgres` }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end(); } };
}

export class Client {
  cookie = ""; csrf = "";
  constructor(private app: ReturnType<typeof createApp>, public ip = "10.0.0." + Math.floor(Math.random() * 250)) {}
  async raw(method: string, url: string, opt: { json?: any; form?: FormData; headers?: Record<string, string>; noCsrf?: boolean; origin?: string | null } = {}) {
    const headers: Record<string, string> = { "x-forwarded-for": this.ip, ...(opt.headers || {}) };
    if (this.cookie) headers.cookie = this.cookie;
    if (method !== "GET" && opt.origin !== null) headers.origin = opt.origin ?? ORIGIN;
    if (this.csrf && !opt.noCsrf && method !== "GET") headers["x-csrf-token"] = this.csrf;
    let body: any;
    if (opt.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opt.json); } else if (opt.form) body = opt.form;
    const res = await this.app.request(url, { method, headers, body });
    const set = res.headers.get("set-cookie");
    if (set) { const m = set.match(/^([^=]+)=([^;]*)/); if (m) this.cookie = m[2] ? `${m[1]}=${m[2]}` : ""; }
    return res;
  }
  async call(method: string, url: string, opt: Parameters<Client["raw"]>[2] = {}) {
    const res = await this.raw(method, url, opt);
    const ct = res.headers.get("content-type") || "";
    const data: any = ct.includes("json") ? await res.json() : await res.text();
    return { status: res.status, data, headers: res.headers };
  }
  get = (u: string) => this.call("GET", u);
  post = (u: string, json: any = {}) => this.call("POST", u, { json });
  put = (u: string, json: any = {}) => this.call("PUT", u, { json });
  delete = (u: string) => this.call("DELETE", u);
  async refreshCsrf() { const r = await this.get("/api/auth/me"); this.csrf = r.data.csrfToken || ""; return r.data; }
  async login(email: string, password: string, totpSecret?: string) {
    const r = await this.post("/api/auth/login", { email, password, ...(totpSecret ? { totp: totp(totpSecret) } : {}) });
    if (r.status === 200) await this.refreshCsrf();
    return r;
  }
  upload(url: string, file: { name: string; type: string; bytes: Uint8Array | string }, fields: Record<string, string> = {}) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    form.set("file", new File([file.bytes as any], file.name, { type: file.type }));
    return this.call("POST", url, { form });
  }
}

export type World = Awaited<ReturnType<typeof createWorld>>;

export async function createWorld(env: Record<string, string> = {}) {
  const dbInfo = await freshDatabase();
  await migrate(dbInfo.url, MIGRATIONS);
  const db: Db = createDb(dbInfo.url);
  await seedReference(db);
  const mailer = new MemoryMailer();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "elimutech-test-"));
  const store = new LocalStore(storeDir);
  const fullEnv = { NODE_ENV: "test", PUBLIC_ORIGIN: ORIGIN, TRUSTED_PROXY_HOPS: "1", MAIL_DRIVER: "memory", SMS_DRIVER: "memory", ...env };
  const deps = makeDeps({ env: fullEnv, db, mailer, store });
  (deps as any).limit.auth = { take: () => true };   // limiter has its own tests; keep other tests deterministic
  (deps as any).limit.api = { take: () => true };
  (deps as any).limit.guide = { take: () => true };
  (deps as any).limit.public = { take: () => true };
  const app = createApp(deps);
  const client = () => new Client(app);
  const PASSWORD = "correct-horse-battery";

  /** Create a verified user directly in the database (test shortcut), then sign in through the real login route. */
  async function user(name: string, email: string, opts: { operator?: boolean } = {}) {
    await db.q("INSERT INTO users (email, name, password_hash, email_verified_at, is_platform_operator) VALUES ($1,$2,$3, now(), $4)", [email, name, await bcrypt.hash(PASSWORD, 4), !!opts.operator]);
    const c = client(); const r = await c.login(email, PASSWORD);
    if (r.status !== 200) throw new Error(`login failed for ${email}: ${JSON.stringify(r.data)}`);
    return c;
  }
  const idOf = async (email: string) => (await db.one("SELECT id FROM users WHERE lower(email)=lower($1)", [email])).id as string;
  const lastLink = (to: string) => { const m = mailer.last(to); const t = m?.text.match(/token=([\w-]+)/); if (!t) throw new Error(`no invitation link sent to ${to}`); return t[1]; };

  /** A full pilot school, assembled through the public API: operator -> admin -> teachers -> learners -> guardian. */
  async function school(tag: string, o: { learners?: string[] } = {}) {
    const op = await user("Operator", `op-${tag}@platform.test`, { operator: true });
    const created = await op.post("/api/operator/schools", { name: `School ${tag}`, county: "Nairobi", admin_email: `admin-${tag}@school.test` });
    if (created.status !== 201) throw new Error(JSON.stringify(created.data));
    const sid = created.data.school.id as string;
    const accept = async (email: string, name: string) => { const c = client(); const r = await c.post("/api/invitations/accept", { token: lastLink(email), name, password: PASSWORD }); if (r.status !== 200) throw new Error(JSON.stringify(r.data)); await c.refreshCsrf(); return c; };
    const admin = await accept(`admin-${tag}@school.test`, "Admin Wanjiru");
    const invite = async (email: string, role: string, name: string) => { const r = await admin.post(`/api/schools/${sid}/invitations`, { email, role }); if (r.status !== 201) throw new Error(JSON.stringify(r.data)); return accept(email, name); };
    const teacher = await invite(`teacher-${tag}@school.test`, "teacher", "Teacher Otieno");
    const lead = await invite(`lead-${tag}@school.test`, "assessment_lead", "Lead Achieng");
    const year = (await admin.post(`/api/schools/${sid}/years`, { label: "2026", starts_on: "2026-01-05", ends_on: "2026-11-27" })).data.id as string;
    const term = (await admin.post(`/api/schools/${sid}/terms`, { academic_year_id: year, name: "Term 3", starts_on: "2026-08-24", ends_on: "2026-10-23" })).data.id as string;
    const grade = (await admin.post(`/api/schools/${sid}/grades`, { grade_code: "G4", name: "Grade 4" })).data.id as string;
    const stream = (await admin.post(`/api/schools/${sid}/streams`, { grade_id: grade, name: "4 East" })).data.id as string;
    const otherStream = (await admin.post(`/api/schools/${sid}/streams`, { grade_id: grade, name: "4 West" })).data.id as string;
    const structure = (await admin.get(`/api/schools/${sid}/structure`)).data;
    const area = (code: string) => structure.learningAreas.find((a: any) => a.code === code).id as string;
    const teacherId = await idOf(`teacher-${tag}@school.test`);
    const assign = async (streamId: string, areaCode: string, can_enrol: boolean) => (await admin.post(`/api/schools/${sid}/assignments`, { teacher_user_id: teacherId, stream_id: streamId, learning_area_id: area(areaCode), academic_year_id: year, can_enrol })).data.id;
    await assign(stream, "MATH", true);
    const names = o.learners ?? ["Amani", "Baraka"];
    const learners: { id: string; admission_no: string }[] = [];
    for (const [i, n] of names.entries()) {
      const r = await teacher.post(`/api/schools/${sid}/learners`, { admission_no: `${tag.toUpperCase()}-${100 + i}`, first_name: n, last_name: "Synthetic", stream_id: stream, academic_year_id: year });
      if (r.status !== 201) throw new Error(JSON.stringify(r.data));
      learners.push({ id: r.data.id, admission_no: `${tag.toUpperCase()}-${100 + i}` });
    }
    const outcomes = (await client().get("/api/curriculum/outcomes?area=MATH")).data.outcomes as any[];
    return { op, admin, teacher, lead, sid, year, term, grade, stream, otherStream, area, assign, learners, outcomes, accept, invite, tag };
  }

  /** Guardian link through the real flow: teacher proposes, admin verifies, guardian accepts the emailed invitation. */
  async function guardian(w: Awaited<ReturnType<typeof school>>, learnerId: string, email: string, name = "Guardian Mwangi") {
    const p = await w.teacher.post(`/api/schools/${w.sid}/learners/${learnerId}/guardian-links`, { guardian_email: email, relationship: "Mother" });
    if (p.status !== 201) throw new Error(JSON.stringify(p.data));
    const v = await w.admin.post(`/api/schools/${w.sid}/guardian-links/${p.data.id}/verify`, { identity_checked: true });
    if (v.status !== 200) throw new Error(JSON.stringify(v.data));
    const g = await w.accept(email, name);
    return { client: g, linkId: p.data.id as string };
  }

  /** Task + judgements + draft -> review -> publish. Returns ids. */
  async function publishedReport(w: Awaited<ReturnType<typeof school>>, learnerId: string, levels: Record<string, string> = {}) {
    const mathOutcomes = w.outcomes.filter((o) => o.area_code === "MATH");
    const task = await w.teacher.post(`/api/schools/${w.sid}/tasks`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title: "Fractions practical", task_type: "practical", outcome_ids: mathOutcomes.map((o) => o.id), due_on: "2026-09-30" });
    if (task.status !== 201) throw new Error(JSON.stringify(task.data));
    const rows = mathOutcomes.map((o, i) => i === 0 ? { learner_id: learnerId, outcome_id: o.id, state: "rated", level_code: levels.first ?? "AE", feedback: "Compared halves and quarters with a drawing.", evidence_date: "2026-09-10" }
      : i === 1 ? { learner_id: learnerId, outcome_id: o.id, state: "rated", level_code: "ME", feedback: "Measured the desk correctly.", evidence_date: "2026-09-12" }
      : { learner_id: learnerId, outcome_id: o.id, state: "not_assessed" });
    const j = await w.teacher.put(`/api/schools/${w.sid}/tasks/${task.data.id}/judgements`, { rows });
    if (j.status !== 200) throw new Error(JSON.stringify(j.data));
    const gen = await w.teacher.post(`/api/schools/${w.sid}/reports/generate`, { learner_id: learnerId, term_id: w.term });
    if (gen.status !== 201) throw new Error(JSON.stringify(gen.data));
    await w.teacher.put(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}`, { teacher_summary: "Steady progress this term." });
    await w.teacher.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/submit`);
    await w.lead.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/review`, { decision: "approve" });
    const pub = await w.lead.post(`/api/schools/${w.sid}/report-versions/${gen.data.versionId}/publish`, {});
    if (pub.status !== 200) throw new Error(JSON.stringify(pub.data));
    return { taskId: task.data.id as string, reportId: gen.data.reportId as string, versionId: gen.data.versionId as string };
  }

  return { db, app, client, mailer, sms: (deps as any).sms, store, storeDir, user, idOf, lastLink, school, guardian, publishedReport, PASSWORD, env: fullEnv, dbUrl: dbInfo.url,
    async close() { await db.close(); await dbInfo.drop(); fs.rmSync(storeDir, { recursive: true, force: true }); } };
}
