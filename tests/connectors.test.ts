import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";
import { SqlConnector, SftpConnector, type SftpLike } from "../src/connector";

const world = await createWorld();
after(() => world.close());
const env = { SCHOOL_DB_URL: world.dbUrl, CONNECTOR_ALLOWED_DB_HOSTS: "127.0.0.1,localhost", CONNECTOR_ALLOWED_SFTP_HOSTS: "sftp.school.test", SFTP_PASS: "pw" } as Record<string, string>;

test("SQL connector: reads rows from a real database, normalises columns, one SELECT only", async () => {
  const rows = await new SqlConnector({ dsn_env: "SCHOOL_DB_URL", query: "SELECT 'A-1' AS Adm, 'Amani' AS first_name, NULL::text AS stream, date '2015-03-02' AS dob;" }, env).fetchRows();
  assert.deepEqual(rows, [{ adm: "A-1", first_name: "Amani", stream: "", dob: "2015-03-02" }]);
  for (const q of ["DELETE FROM users", "SELECT 1; DROP TABLE users", "SELECT 1 -- hi", "WITH x AS (DELETE FROM users RETURNING 1) SELECT * FROM x", "UPDATE users SET name='x'", "SET ROLE postgres"])
    await assert.rejects(new SqlConnector({ dsn_env: "SCHOOL_DB_URL", query: q }, env).fetchRows(), (e: Error) => /query|statement|Comments|read/.test(e.message), q);
});
test("SQL connector: host allowlist, missing variable, and read-only transaction are enforced", async () => {
  await assert.rejects(new SqlConnector({ dsn_env: "SCHOOL_DB_URL", query: "SELECT 1" }, { ...env, CONNECTOR_ALLOWED_DB_HOSTS: "" }).fetchRows(), /not in CONNECTOR_ALLOWED_DB_HOSTS/);
  await assert.rejects(new SqlConnector({ dsn_env: "NOPE_VAR", query: "SELECT 1" }, env).fetchRows(), /not set/);
  await assert.rejects(new SqlConnector({ dsn_env: "bad name", query: "SELECT 1" }, env).fetchRows(), /environment variable name/);
  // A function that writes is stopped by the READ ONLY transaction even though the text looks like a SELECT.
  await world.db.q("CREATE TABLE IF NOT EXISTS connector_probe (n int)");
  await world.db.q("CREATE OR REPLACE FUNCTION connector_probe_write() RETURNS int LANGUAGE sql AS 'INSERT INTO connector_probe VALUES (1) RETURNING n'");
  await assert.rejects(new SqlConnector({ dsn_env: "SCHOOL_DB_URL", query: "SELECT connector_probe_write() AS n" }, env).fetchRows(), /read-only/i);
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM connector_probe")).n, 0);
  await world.db.q("DROP FUNCTION connector_probe_write()"); await world.db.q("DROP TABLE connector_probe");
});
test("SFTP connector: allowlist, path rules, secret from environment, CSV parsed (fake client; live SFTP unverified)", async () => {
  const calls: any[] = [], fake: SftpLike = { connect: async (o) => { calls.push(o); }, get: async () => Buffer.from("adm,first\nA-1,Amani\nA-2,Baraka\n"), end: async () => {} };
  const cfg = { host: "sftp.school.test", username: "elimu", path: "/export/learners.csv", secret_env: "SFTP_PASS" };
  const rows = await new SftpConnector(cfg, env, () => fake).fetchRows(); assert.equal(rows.length, 2); assert.equal(rows[1].first, "Baraka"); assert.equal(calls[0].password, "pw"); assert.equal(calls[0].host, "sftp.school.test");
  await assert.rejects(new SftpConnector({ ...cfg, host: "evil.test" }, env, () => fake).fetchRows(), /not in CONNECTOR_ALLOWED_SFTP_HOSTS/);
  await assert.rejects(new SftpConnector({ ...cfg, path: "/etc/passwd" }, env, () => fake).fetchRows(), /\.csv/);
  await assert.rejects(new SftpConnector({ ...cfg, path: "/a/../b.csv" }, env, () => fake).fetchRows(), /\.csv/);
  await assert.rejects(new SftpConnector({ ...cfg, secret_env: "MISSING_ONE" }, env, () => fake).fetchRows(), /not set/);
});
test("data source API accepts sql and sftp kinds, rejects raw secrets and writes, and keeps config free of secrets", async () => {
  const w = await world.school("cnx"), base = `/api/schools/${w.sid}/data-sources`, mapping = { admission_no: "adm", first_name: "first_name", last_name: "last_name" };
  assert.equal((await w.admin.post(base, { name: "School DB", kind: "sql", dsn_env: "postgres://user:pw@host/db", query: "SELECT 1", mapping })).status, 400, "a connection string is not an env name");
  assert.equal((await w.admin.post(base, { name: "School DB", kind: "sql", dsn_env: "SCHOOL_DB_URL", query: "DELETE FROM learners", mapping })).status, 400);
  const ok = await w.admin.post(base, { name: "School DB", kind: "sql", dsn_env: "SCHOOL_DB_URL", query: "SELECT adm, first_name, last_name FROM students", mapping }); assert.equal(ok.status, 201);
  assert.equal((await w.admin.post(base, { name: "Nightly file", kind: "sftp", host: "sftp.school.test", username: "elimu", path: "/x/learners.txt", secret_env: "SFTP_PASS", mapping })).status, 400);
  assert.equal((await w.admin.post(base, { name: "Nightly file", kind: "sftp", host: "sftp.school.test", username: "elimu", path: "/x/learners.csv", secret_env: "SFTP_PASS", mapping })).status, 201);
  assert.equal((await w.teacher.post(base, { name: "x", kind: "sql", dsn_env: "SCHOOL_DB_URL", query: "SELECT 1", mapping })).status, 403);
  const run = await w.admin.post(`${base}/${ok.data.id}/run`, { mode: "dry_run" }); assert.equal(run.status >= 400 || run.data.status === "failed" || !!run.data.error, true, "no database host is allowed in the test environment, so the run fails safely");
  assert.equal((await world.db.one("SELECT count(*)::int AS n FROM learners WHERE school_id=$1", [w.sid])).n, w.learners.length, "a failed run changes nothing");
});
