import pg from "pg";

// Calendar dates (DATE columns) stay as "YYYY-MM-DD" strings. Parsing them as JS Dates shifts them by a day in some time zones.
pg.types.setTypeParser(1082, (v: string) => v);

export type Db = {
  pool: pg.Pool;
  q<T extends pg.QueryResultRow = any>(text: string, params?: unknown[]): Promise<T[]>;
  one<T extends pg.QueryResultRow = any>(text: string, params?: unknown[]): Promise<T | null>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
};

function wrap(pool: pg.Pool, client?: pg.PoolClient): Db {
  const exec = (t: string, p?: unknown[]) => (client ?? pool).query(t, p as any[]);
  const self: Db = {
    pool,
    async q(t, p) { return (await exec(t, p)).rows as any; },
    async one(t, p) { return ((await exec(t, p)).rows[0] as any) ?? null; },
    async tx(fn) {
      if (client) return fn(self); // already inside a transaction
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const r = await fn(wrap(pool, c));
        await c.query("COMMIT");
        return r;
      } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
      finally { c.release(); }
    },
    async ping() { try { await Promise.race([pool.query("SELECT 1"), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000))]); return true; } catch { return false; } },
    async close() { await pool.end().catch(() => {}); },
  };
  return self;
}

export function createDb(url: string): Db {
  const local = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url) || /sslmode=disable/.test(url);
  const pool = new pg.Pool({
    connectionString: url, max: Number(process.env.DB_POOL_MAX || 8), idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000, statement_timeout: 30_000,
    ssl: local ? undefined : { rejectUnauthorized: true },
  });
  pool.on("error", (e) => console.error("database pool error:", (e as any).code || e.name));
  return wrap(pool);
}

const UNAVAILABLE = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE", "57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006"]);
export const isDatabaseUnavailable = (e: any) => UNAVAILABLE.has(e?.code) || /Connection terminated|connection timeout|timeout exceeded when trying to connect/i.test(String(e?.message || ""));
