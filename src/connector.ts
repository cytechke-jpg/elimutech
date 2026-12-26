// School data connector. One interface, several sources. Every run is a dry-run diff first; applying is idempotent
// (upsert by admission number), and nothing is ever deleted by a sync. Secrets are never stored in the database:
// a REST source names an environment variable that holds its token.
import pg from "pg";
import { parseCsv } from "./csv";

export type SourceRow = Record<string, string>;
export interface SchoolDbConnector { readonly kind: "csv" | "rest" | "sql" | "sftp"; fetchRows(): Promise<SourceRow[]> }

export const TARGET_FIELDS = ["admission_no", "first_name", "last_name", "date_of_birth", "grade_code", "stream_name"] as const;
export type Mapping = Partial<Record<(typeof TARGET_FIELDS)[number], string>>;

export class CsvConnector implements SchoolDbConnector {
  readonly kind = "csv" as const;
  constructor(private csv: string) {}
  /** Column names are normalised like the rest of ElimuTecH's CSV import: lower case, spaces become underscores. */
  async fetchRows() { return parseCsv(this.csv).rows; }
}

/** Pulls JSON (an array, or {data: [...]}) over https from an allow-listed host. Not exercised against a live system. */
export class RestConnector implements SchoolDbConnector {
  readonly kind = "rest" as const;
  constructor(private cfg: { url: string; token_env?: string }, private env: Record<string, string | undefined>, private f: typeof fetch = fetch) {}
  async fetchRows() {
    const u = new URL(this.cfg.url);
    const allowed = (this.env.CONNECTOR_ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (u.protocol !== "https:") throw new Error("Only https sources are allowed.");
    if (!allowed.includes(u.hostname.toLowerCase())) throw new Error("This host is not in CONNECTOR_ALLOWED_HOSTS.");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.cfg.token_env) { const t = this.env[this.cfg.token_env]; if (!t) throw new Error(`Environment variable ${this.cfg.token_env} is not set.`); headers.Authorization = `Bearer ${t}`; }
    const res = await this.f(u, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Source answered ${res.status}.`);
    const j: any = await res.json();
    const arr = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : null;
    if (!arr || arr.length > 20_000) throw new Error("Expected a JSON array of up to 20,000 rows.");
    return arr.map((o: any) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, v == null ? "" : String(v).trim()])));
  }
}

const hostAllowed = (list: string | undefined, host: string) => (list || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).includes(host.toLowerCase());
const ENV_NAME = /^[A-Z][A-Z0-9_]{2,50}$/;

/** Read-only pull from the school's own Postgres database. The connection string lives in a named environment variable (never in the
 *  database), the host must be in CONNECTOR_ALLOWED_DB_HOSTS, the query must be one SELECT, and it runs inside a READ ONLY transaction
 *  with a timeout and a row cap. Tested against a local Postgres only; no school system has been connected. */
export class SqlConnector implements SchoolDbConnector {
  readonly kind = "sql" as const;
  constructor(private cfg: { dsn_env: string; query: string }, private env: Record<string, string | undefined>, private connect: (dsn: string) => Promise<pg.Client> = async (dsn) => { const c = new pg.Client({ connectionString: dsn, connectionTimeoutMillis: 8000, statement_timeout: 15000 }); await c.connect(); return c; }) {}
  static checkQuery(q: string) {
    const t = q.trim().replace(/;+\s*$/, "");
    if (!/^(select|with)\b/i.test(t)) throw new Error("The query must start with SELECT (or WITH).");
    if (t.includes(";")) throw new Error("Only one statement is allowed.");
    if (/--|\/\*/.test(t)) throw new Error("Comments are not allowed in the query.");
    if (/\b(insert|update|delete|drop|alter|truncate|grant|revoke|create|copy|call|do|vacuum|merge|lock|set|reset|listen|notify)\b/i.test(t)) throw new Error("The query may only read data.");
    return t;
  }
  async fetchRows() {
    if (!ENV_NAME.test(this.cfg.dsn_env)) throw new Error("dsn_env must be an environment variable name.");
    const dsn = this.env[this.cfg.dsn_env]; if (!dsn) throw new Error(`Environment variable ${this.cfg.dsn_env} is not set.`);
    const host = new URL(dsn).hostname; if (!hostAllowed(this.env.CONNECTOR_ALLOWED_DB_HOSTS, host)) throw new Error("This database host is not in CONNECTOR_ALLOWED_DB_HOSTS.");
    const q = SqlConnector.checkQuery(this.cfg.query), c = await this.connect(dsn);
    try {
      await c.query("BEGIN READ ONLY"); await c.query("SET LOCAL statement_timeout = 15000");
      const r = await c.query(`SELECT * FROM (${q}) AS src LIMIT 20001`); await c.query("ROLLBACK");
      if (r.rows.length > 20000) throw new Error("More than 20,000 rows. Narrow the query.");
      return r.rows.map((o: any) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v == null ? "" : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).trim()])));
    } finally { await c.end().catch(() => {}); }
  }
}

export interface SftpLike { connect(o: any): Promise<unknown>; get(path: string): Promise<unknown>; end(): Promise<unknown> }
/** Downloads one CSV file over SFTP from an allow-listed host (CONNECTOR_ALLOWED_SFTP_HOSTS). The password or private key comes from a
 *  named environment variable. Written against the ssh2-sftp-client API; never run against a real SFTP server, so treat it as unverified. */
export class SftpConnector implements SchoolDbConnector {
  readonly kind = "sftp" as const;
  constructor(private cfg: { host: string; port?: number; username: string; path: string; secret_env: string; secret_kind?: "password" | "key" }, private env: Record<string, string | undefined>, private make: () => SftpLike | Promise<SftpLike> = async () => new ((await import("ssh2-sftp-client")).default as any)()) {}
  async fetchRows() {
    if (!hostAllowed(this.env.CONNECTOR_ALLOWED_SFTP_HOSTS, this.cfg.host)) throw new Error("This SFTP host is not in CONNECTOR_ALLOWED_SFTP_HOSTS.");
    if (!ENV_NAME.test(this.cfg.secret_env)) throw new Error("secret_env must be an environment variable name.");
    const secret = this.env[this.cfg.secret_env]; if (!secret) throw new Error(`Environment variable ${this.cfg.secret_env} is not set.`);
    if (!/^\/?[\w./-]{1,200}\.csv$/i.test(this.cfg.path) || this.cfg.path.includes("..")) throw new Error("The path must point to a .csv file.");
    const cl = await this.make();
    try {
      await cl.connect({ host: this.cfg.host, port: this.cfg.port ?? 22, username: this.cfg.username, readyTimeout: 10000, ...(this.cfg.secret_kind === "key" ? { privateKey: secret } : { password: secret }) });
      const buf = await cl.get(this.cfg.path); const text = Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf);
      if (text.length > 8_000_000) throw new Error("The file is larger than 8 MB.");
      return parseCsv(text).rows;
    } finally { await cl.end().catch(() => {}); }
  }
}

export function mapRows(rows: SourceRow[], mapping: Mapping) {
  const out: { line: number; v: Record<string, string>; errors: string[] }[] = [];
  const seen = new Set<string>();
  rows.forEach((r, i) => {
    const v: Record<string, string> = {}, errors: string[] = [];
    for (const f of TARGET_FIELDS) v[f] = mapping[f] ? (r[mapping[f]!] ?? "") : "";
    if (!v.admission_no) errors.push("admission number is missing");
    else if (seen.has(v.admission_no.toLowerCase())) errors.push("admission number appears twice in this file");
    seen.add((v.admission_no || "").toLowerCase());
    if (!v.first_name || !v.last_name) errors.push("first and last name are required");
    if (v.date_of_birth && !/^\d{4}-\d\d-\d\d$/.test(v.date_of_birth)) errors.push("date of birth must be YYYY-MM-DD");
    out.push({ line: i + 2, v, errors });
  });
  return out;
}
