// Checksummed SQL migrations. Applied files are never edited (a changed checksum aborts), each runs in a transaction,
// and a Postgres advisory lock stops two deploys migrating at once. Any failure throws: callers must not continue.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pg from "pg";

export type MigrationResult = { applied: string[]; already: string[] };

export async function migrate(url: string, dir: string, log: (m: string) => void = () => {}): Promise<MigrationResult> {
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const client = new pg.Client({ connectionString: url, ssl: /@(localhost|127\.0\.0\.1)/.test(url) || /sslmode=disable/.test(url) ? undefined : { rejectUnauthorized: true } });
  await client.connect();
  const applied: string[] = [], already: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(7340002)");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map((await client.query("SELECT name, checksum FROM schema_migrations")).rows.map((r) => [r.name, r.checksum]));
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), "utf8");
      const sum = crypto.createHash("sha256").update(sql).digest("hex");
      if (done.has(f)) {
        if (done.get(f) !== sum) throw new Error(`Migration ${f} was changed after it was applied. Add a new migration instead.`);
        already.push(f); continue;
      }
      log(`applying ${f}`);
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1,$2)", [f, sum]);
        await client.query("COMMIT");
      } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw new Error(`Migration ${f} failed: ${(e as Error).message}`); }
      applied.push(f);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(7340002)").catch(() => {});
    await client.end().catch(() => {});
  }
  return { applied, already };
}

export async function pendingMigrations(url: string, dir: string): Promise<string[]> {
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const c = new pg.Client({ connectionString: url, ssl: /@(localhost|127\.0\.0\.1)/.test(url) ? undefined : { rejectUnauthorized: true } });
  await c.connect();
  try {
    const t = await c.query("SELECT to_regclass('schema_migrations') AS t");
    if (!t.rows[0].t) return files;
    const done = new Set((await c.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    return files.filter((f) => !done.has(f));
  } finally { await c.end(); }
}
