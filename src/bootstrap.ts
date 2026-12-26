// First-run administrator from environment variables. The password HASH (never the password) lives in the environment.
// It only creates the account when it does not exist: changing the variable later never silently resets a password.
import type { Db } from "./db";
import type { Env } from "./config";
import { normaliseEmail } from "./config";
import { audit } from "./audit";

export async function bootstrapAdmin(db: Db, env: Env, log: (m: string) => void = console.log) {
  const email = normaliseEmail(env.ADMIN_BOOTSTRAP_EMAIL), hash = env.ADMIN_BOOTSTRAP_PASSWORD_HASH;
  if (!email || !hash) return { created: false };
  if (await db.one("SELECT 1 AS x FROM users WHERE lower(email)=lower($1)", [email])) return { created: false };
  await db.tx(async (t) => {
    const u = await t.one("INSERT INTO users (email, name, password_hash, email_verified_at) VALUES ($1,$2,$3, now()) RETURNING id", [email, (env.ADMIN_BOOTSTRAP_NAME || "School administrator").slice(0, 80), hash]);
    const schoolName = (env.ADMIN_BOOTSTRAP_SCHOOL || "").trim().slice(0, 120);
    if (schoolName) {
      const existing = await t.one("SELECT id FROM schools WHERE lower(name)=lower($1)", [schoolName]);
      const sid = existing?.id ?? (await t.one("INSERT INTO schools (name) VALUES ($1) RETURNING id", [schoolName])).id;
      await t.q("INSERT INTO school_memberships (school_id, user_id, role, granted_by) VALUES ($1,$2,'school_admin',$2)", [sid, u.id]);
    }
    await audit(t, { actor: u.id, action: "admin.bootstrap_created" });
  });
  log("Bootstrap administrator created from environment variables. Set up two-step verification at first sign-in.");
  return { created: true };
}
