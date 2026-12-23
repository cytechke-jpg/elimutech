import "dotenv/config";
import { createDb } from "../src/db";
import { mailerFrom } from "../src/mailer";
import { runDigest } from "../src/digest";
const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL is not set."); process.exit(1); }
const db = createDb(url);
const origin = process.env.PUBLIC_ORIGIN || "http://localhost:5173";
(async () => {
  const schools = await db.q("SELECT id FROM schools WHERE status='active'");
  for (const s of schools) console.log(s.id, await runDigest(db, mailerFrom(process.env), s.id, origin));
  await db.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
