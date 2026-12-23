import "dotenv/config";
import { createDb } from "../src/db";
import { seedReference } from "../src/seed";
const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL is not set."); process.exit(1); }
const db = createDb(url);
seedReference(db).then(() => { console.log("Reference data seeded (working copy, not marked official)."); return db.close(); }).catch((e) => { console.error(String(e.message).replace(/postgres(ql)?:\/\/\S+/g, "[redacted]")); process.exit(1); });
