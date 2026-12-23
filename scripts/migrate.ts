import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "../src/migrate";

// Migrations use the DIRECT (non-pooled) Neon URL. The pooled host runs PgBouncer, which breaks advisory locks.
const url = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
if (!url) { console.error("DIRECT_DATABASE_URL (or DATABASE_URL) is not set."); process.exit(1); }
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
migrate(url, dir, (m) => console.log(m)).then((r) => { console.log(`migrations: ${r.applied.length} applied, ${r.already.length} already up to date`); }).catch((e) => { console.error(String(e.message).replace(/postgres(ql)?:\/\/\S+/g, "[redacted]")); process.exit(1); });
