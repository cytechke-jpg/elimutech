import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import pg from "pg";
import { createWorld, freshDatabase, PG_BASE, MIGRATIONS } from "./support/harness";
import { migrate, pendingMigrations } from "../src/migrate";
import { runDigest } from "../src/digest";
import { validateConfig } from "../src/config";

const world = await createWorld();
after(() => world.close());
const ROOT = path.resolve(MIGRATIONS, "../..");

test("health and readiness: ok with a migrated database, 503 when the database is gone", async () => {
  const c = world.client();
  assert.equal((await c.get("/livez")).status, 200);
  assert.deepEqual((await c.get("/readyz")).data, { status: "ok", database: "ok", migrations: "ok" });
  const empty = await freshDatabase("ready");
  try {
    const { createApp, makeDeps } = await import("../src/app");
    const { createDb } = await import("../src/db");
    const db = createDb(empty.url);
    const app = createApp(makeDeps({ env: world.env, db, mailer: world.mailer, store: world.store }));
    const r = await app.request("/readyz");
    assert.equal(r.status, 503); assert.equal((await r.json()).migrations, "missing");
    await db.close();
    const down = createDb("postgres://postgres@127.0.0.1:1/none");
    const app2 = createApp(makeDeps({ env: world.env, db: down, mailer: world.mailer, store: world.store }));
    assert.equal((await app2.request("/healthz")).status, 503);
    const api = await app2.request("/api/guide/faq");
    assert.equal(api.status, 503, "an outage is reported as unavailable, never as empty data");
    await down.close();
  } finally { await empty.drop(); }
});

test("migrations: idempotent, checksummed, and a failing migration aborts (nothing half-applied)", async () => {
  const d = await freshDatabase("mig");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-"));
  try {
    fs.writeFileSync(path.join(dir, "0001_a.sql"), "CREATE TABLE a (id int);");
    assert.deepEqual((await migrate(d.url, dir)).applied, ["0001_a.sql"]);
    assert.deepEqual((await migrate(d.url, dir)).applied, [], "second run applies nothing");
    fs.writeFileSync(path.join(dir, "0001_a.sql"), "CREATE TABLE a (id int, extra int);");
    await assert.rejects(migrate(d.url, dir), /changed after it was applied/);
    fs.writeFileSync(path.join(dir, "0001_a.sql"), "CREATE TABLE a (id int);");
    fs.writeFileSync(path.join(dir, "0002_bad.sql"), "CREATE TABLE b (id int); SELECT * FROM does_not_exist;");
    assert.deepEqual(await pendingMigrations(d.url, dir), ["0002_bad.sql"]);
    await assert.rejects(migrate(d.url, dir), /0002_bad.sql failed/);
    const c = new pg.Client({ connectionString: d.url }); await c.connect();
    assert.equal((await c.query("SELECT to_regclass('b') AS t")).rows[0].t, null, "table b was rolled back");
    await c.end();
  } finally { await d.drop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("start script refuses to start the API when a migration fails", () => {
  const r = spawnSync(process.execPath, ["scripts/start.mjs"], { cwd: path.join(ROOT, "backend"), env: { ...process.env, DATABASE_URL: "postgres://postgres@127.0.0.1:1/none", DIRECT_DATABASE_URL: "postgres://postgres@127.0.0.1:1/none", PORT: "0" }, encoding: "utf8", timeout: 60000 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /refusing to start the API/);
  assert.doesNotMatch(r.stdout, /listening/);
});

test("production config refuses unsafe settings", () => {
  const bad = validateConfig({ NODE_ENV: "production", DATABASE_URL: "postgres://x@dingasoko.neon.tech/db", MAIL_DRIVER: "memory", EMAIL_FROM_NAME: "Other" });
  assert.ok(bad.some((p) => /PUBLIC_ORIGIN/.test(p)) && bad.some((p) => /REQUIRE_STAFF_MFA/.test(p)) && bad.some((p) => /DingaSoko/.test(p)) && bad.some((p) => /ElimuTecH/.test(p)) && bad.some((p) => /STORAGE_DRIVER/.test(p)));
  assert.deepEqual(validateConfig({ NODE_ENV: "production", DATABASE_URL: "postgres://x@ep-1-pooler.neon.tech/elimutech", PUBLIC_ORIGIN: "https://elimutech.example", RESEND_API_KEY: "k", EMAIL_FROM: "no-reply@elimutech.example", EMAIL_FROM_NAME: "ElimuTecH", STORAGE_DRIVER: "s3", S3_BUCKET: "b", S3_ACCESS_KEY_ID: "a", S3_SECRET_ACCESS_KEY: "s", REQUIRE_STAFF_MFA: "true" }), []);
});

test("weekly digest respects school policy and guardian choice, and never contains marks or names", async () => {
  const w = await world.school("dg");
  await world.publishedReport(w, w.learners[0].id, { first: "BE" });
  const g = await world.guardian(w, w.learners[0].id, "g-dg@family.test");
  const run = () => w.admin.post(`/api/schools/${w.sid}/digest/run`);
  assert.equal((await run()).data.reason, "school_policy_off");
  await w.admin.put(`/api/schools/${w.sid}/settings`, { digest_enabled: true });
  assert.equal((await run()).data.sent, 0, "guardian has not opted in");
  await g.client.put("/api/parent/preferences", { school_id: w.sid, digest_enabled: true, channel: "email" });
  world.mailer.outbox.length = 0;
  assert.equal((await run()).data.sent, 1);
  const m = world.mailer.last("g-dg@family.test")!;
  assert.match(m.text, /secure update is available/);
  assert.doesNotMatch(m.text + m.subject + (m.html || ""), /Amani|Synthetic|Below|Approaching|Meeting|Exceeding|\bBE\b|\bAE\b|fraction|marks/i);
  assert.equal((await run()).data.sent, 0, "nothing new since the last digest");
  await g.client.put("/api/parent/preferences", { school_id: w.sid, digest_enabled: true, channel: "sms" });
  assert.equal(world.mailer.outbox.filter((x) => x.to === "g-dg@family.test").length, 1);
});

test("data requests and support: scoped to the requester and the school", async () => {
  const w = await world.school("dr");
  const g = await world.guardian(w, w.learners[0].id, "g-dr@family.test");
  const r = await g.client.post(`/api/schools/${w.sid}/data-requests`, { kind: "correction", details: "The spelling of my child's name is wrong." });
  assert.equal(r.status, 201);
  assert.equal((await g.client.get(`/api/schools/${w.sid}/data-requests`)).status, 403);
  assert.equal((await w.admin.get(`/api/schools/${w.sid}/data-requests`)).data.requests.length, 1);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/data-requests/${r.data.id}/resolve`, { status: "completed", resolution: "Corrected on the roll." })).status, 200);
  const t = await g.client.post("/api/support", { subject: "Help", body: "I cannot find my report." });
  assert.equal((await w.op.get("/api/operator/tickets")).data.tickets.length >= 1, true);
  assert.equal((await w.admin.get("/api/operator/tickets")).status, 403);
});

test("feature flags: later-phase follow-ups are off by default", async () => {
  const w = await world.school("ff2");
  assert.equal((await world.client().get("/api/config")).data.features.followups, false);
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/followups`, { learner_id: w.learners[0].id, description: "Check in", check_in_on: "2026-12-01" })).status, 404);
  const on = await createWorld({ FEATURES: "followups" });
  try {
    const w2 = await on.school("ff3");
    const f = await w2.teacher.post(`/api/schools/${w2.sid}/followups`, { learner_id: w2.learners[0].id, description: "Check in on fractions practice", check_in_on: "2026-12-01" });
    assert.equal(f.status, 201);
    assert.equal((await w2.teacher.post(`/api/schools/${w2.sid}/followups/${f.data.id}/complete`, { completion_note: "Practised twice a week." })).status, 200);
  } finally { await on.close(); }
});

test("backup and isolated restore drill (pg_dump -> empty database -> identical counts), refuses unsafe targets", async () => {
  const w = await world.school("bk");
  await world.publishedReport(w, w.learners[0].id);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
  const files = fs.mkdtempSync(path.join(os.tmpdir(), "bkfiles-"));
  fs.writeFileSync(path.join(files, "a.bin"), "private-file");
  const target = await freshDatabase("restore");
  const env = { ...process.env, PATH: `/usr/lib/postgresql/16/bin:${process.env.PATH}`, SOURCE_DATABASE_URL: world.dbUrl, FILES_DIR: files, RESTORE_DATABASE_URL: target.url };
  try {
    const dest = execFileSync(path.join(ROOT, "ops/backup.sh"), [out], { env, encoding: "utf8" }).trim().split("\n").pop()!;
    assert.ok(fs.existsSync(path.join(dest, "db.dump")) && fs.existsSync(path.join(dest, "files.tar.gz")));
    const refuse = (e: Record<string, string>) => spawnSync(path.join(ROOT, "ops/restore-drill.sh"), [dest], { env: { ...env, ...e }, encoding: "utf8" });
    assert.equal(refuse({ RESTORE_DATABASE_URL: world.dbUrl }).status, 2, "restoring over the source is refused");
    assert.equal(refuse({ RESTORE_DATABASE_URL: world.dbUrl.replace(/\/[^/]+$/, "/elimutech_production") }).status, 2, "production-looking target refused");
    assert.equal(refuse({ RESTORE_DATABASE_URL: world.dbUrl, SOURCE_DATABASE_URL: "x" }).status, 4, "non-empty target refused");
    const restoredFiles = fs.mkdtempSync(path.join(os.tmpdir(), "bkrest-"));
    const ok = spawnSync(path.join(ROOT, "ops/restore-drill.sh"), [dest, restoredFiles], { env, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /DRILL OK/);
    assert.equal(fs.readFileSync(path.join(restoredFiles, "a.bin"), "utf8"), "private-file");
    // tampered backup is refused
    fs.appendFileSync(path.join(dest, "db.dump"), "x");
    assert.equal(refuse({ RESTORE_DATABASE_URL: (await freshDatabase("restore2")).url }).status, 3);
  } finally { await target.drop(); fs.rmSync(out, { recursive: true, force: true }); fs.rmSync(files, { recursive: true, force: true }); }
});
