import crypto from "node:crypto";
import type { Hono } from "hono";
import { setCookie, deleteCookie } from "hono/cookie";
import bcrypt from "bcryptjs";
import type { Deps } from "../app";
import { type Vars, type C, requireUser, cookieName, loadUser } from "../authz";
import { HttpError, body, text, oneOf, bad, forbidden } from "../http";
import { normaliseEmail } from "../config";
import { randomToken, sha256, sixDigits, newTotpSecret, verifyTotp, safeEqual } from "../crypto";
import { wrapMail } from "../mailer";
import { issueOtp, verifyOtp } from "../otp";
import { audit } from "../audit";

const STAFF = ["school_admin", "assessment_lead", "teacher"];
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);

export function registerAuth(app: Hono<{ Variables: Vars }>, d: Deps) {
  const { db, mailer, env } = d;
  const origin = env.PUBLIC_ORIGIN || "http://localhost:5173";

  const guardAuth = (c: C, key: string) => { if (!d.limit.auth.take(`${d.ip(c)}:${key}`)) throw new HttpError(429, "Too many attempts. Please wait a few minutes and try again."); };

  async function startSession(c: C, userId: string, mfaVerified: boolean, staff: boolean) {
    const raw = randomToken(32), csrf = randomToken(24);
    const hours = staff ? 8 : 24 * 14;
    await db.q(`INSERT INTO sessions (user_id, token_hash, csrf_token, mfa_verified, expires_at) VALUES ($1,$2,$3,$4, now() + ($5 || ' hours')::interval)`, [userId, sha256(raw), csrf, mfaVerified, String(hours)]);
    // __Host- prefix in production: Secure, Path=/, no Domain, so the cookie belongs to exactly one host (the site users visit).
    setCookie(c, cookieName(env), raw, { httpOnly: true, sameSite: "Lax", secure: env.NODE_ENV === "production", path: "/", maxAge: hours * 3600 });
  }
  const isStaffUser = async (userId: string, op: boolean) => op || !!(await db.one(`SELECT 1 AS x FROM school_memberships WHERE user_id=$1 AND status='active' AND role = ANY($2)`, [userId, STAFF]));

  async function issueCode(userId: string, purpose: "verify_email" | "reset_password", minutes: number) {
    const code = sixDigits();
    await db.q(`UPDATE email_tokens SET used_at = now() WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL`, [userId, purpose]);
    await db.q(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' minutes')::interval)`, [userId, purpose, sha256(`${userId}:${code}`), String(minutes)]);
    return code;
  }
  async function useCode(userId: string, purpose: string, code: string) {
    const t = await db.one(`SELECT id, token_hash, attempts FROM email_tokens WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1`, [userId, purpose]);
    if (!t) return false;
    if (t.attempts >= 5) return false;
    if (!safeEqual(t.token_hash, sha256(`${userId}:${code}`))) { await db.q("UPDATE email_tokens SET attempts = attempts + 1 WHERE id=$1", [t.id]); return false; }
    await db.q("UPDATE email_tokens SET used_at = now() WHERE id=$1", [t.id]);
    return true;
  }
  const sendVerification = async (user: { id: string; email: string }) => {
    const code = await issueCode(user.id, "verify_email", 15);
    const m = wrapMail("Confirm your email", [`Your ElimuTecH verification code is ${code}.`, "It expires in 15 minutes. If you did not create an account, ignore this email."]);
    await mailer.send({ to: user.email, subject: "Your ElimuTecH verification code", ...m });
  };

  app.post("/api/auth/register", async (c) => {
    guardAuth(c, "register");
    const b = await body(c);
    const email = normaliseEmail(b.email), name = text(b.name, "Name", { min: 2, max: 80 })!;
    if (!email) throw bad("Enter a valid email address.");
    const password = String(b.password || "");
    if (password.length < 10) throw bad("Password must have at least 10 characters.");
    const locale = oneOf(b.locale ?? "en", ["en", "sw"] as const, "Language");
    const existing = await db.one("SELECT id, email_verified_at FROM users WHERE lower(email)=lower($1)", [email]);
    // Same answer whether or not the address is registered, so the form cannot be used to discover accounts.
    if (existing) { if (!existing.email_verified_at) await sendVerification({ id: existing.id, email }); }
    else {
      const u = await db.one("INSERT INTO users (email, name, password_hash, locale) VALUES ($1,$2,$3,$4) RETURNING id", [email, name, await bcrypt.hash(password, 12), locale]);
      await sendVerification({ id: u.id, email });
    }
    return c.json({ ok: true, verification_required: true }, 202);
  });

  app.post("/api/auth/verify-email", async (c) => {
    guardAuth(c, "verify");
    const b = await body(c);
    const email = normaliseEmail(b.email);
    const u = email && (await db.one("SELECT id FROM users WHERE lower(email)=lower($1)", [email]));
    if (!u || !(await useCode(u.id, "verify_email", String(b.code || "").trim()))) throw bad("That code is not correct or has expired.", "bad_code");
    await db.q("UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id=$1", [u.id]);
    return c.json({ ok: true });
  });

  app.post("/api/auth/resend-verification", async (c) => {
    guardAuth(c, "resend");
    const email = normaliseEmail((await body(c)).email);
    const u = email && (await db.one("SELECT id FROM users WHERE lower(email)=lower($1) AND email_verified_at IS NULL", [email]));
    if (u) await sendVerification({ id: u.id, email: email! });
    return c.json({ ok: true });
  });

  app.post("/api/auth/login", async (c) => {
    guardAuth(c, "login");
    const b = await body(c);
    const email = normaliseEmail(b.email), generic = new HttpError(401, "Email or password is not correct.", "bad_credentials");
    if (!email) throw generic;
    const u = await db.one("SELECT * FROM users WHERE lower(email)=lower($1)", [email]);
    if (!u) { await bcrypt.compare(String(b.password || ""), DUMMY_HASH); throw generic; }
    if (u.locked_until && new Date(u.locked_until) > new Date()) throw new HttpError(429, "Too many wrong passwords. Try again in 15 minutes.", "locked");
    if (!(await bcrypt.compare(String(b.password || ""), u.password_hash))) {
      const failed = u.failed_attempts + 1;
      if (failed >= 5) await db.q("UPDATE users SET failed_attempts=0, locked_until = now() + interval '15 minutes' WHERE id=$1", [u.id]);
      else await db.q("UPDATE users SET failed_attempts=$2 WHERE id=$1", [u.id, failed]);
      throw generic;
    }
    if (u.status !== "active") throw forbidden("This account is suspended. Contact your school or support.");
    if (!u.email_verified_at) throw new HttpError(403, "Confirm your email address first. Check your inbox for the code.", "email_unverified");
    let mfa = false;
    if (u.totp_enabled_at) {
      if (!b.totp) throw new HttpError(401, "Enter the 6-digit code from your authenticator app.", "mfa_code_required");
      if (!verifyTotp(u.totp_secret, String(b.totp).trim())) throw new HttpError(401, "That verification code is not correct.", "bad_totp");
      mfa = true;
    }
    await db.q("UPDATE users SET failed_attempts=0, locked_until=NULL WHERE id=$1", [u.id]);
    await startSession(c, u.id, mfa, await isStaffUser(u.id, u.is_platform_operator));
    await audit(db, { actor: u.id, action: "auth.login" });
    return c.json({ ok: true });
  });

  app.post("/api/auth/logout", async (c) => {
    const u = await loadUser(c);
    if (u) await db.q("UPDATE sessions SET revoked_at = now() WHERE id=$1", [u.session_id]);
    deleteCookie(c, cookieName(env), { path: "/", secure: env.NODE_ENV === "production" });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", async (c) => {
    const u = await loadUser(c);
    if (!u) return c.json({ user: null });
    const schools = u.memberships.length ? await db.q("SELECT id, name FROM schools WHERE id = ANY($1)", [[...new Set(u.memberships.map((m) => m.school_id))]]) : [];
    const needsMfa = env.REQUIRE_STAFF_MFA === "true" && (u.is_platform_operator || u.memberships.some((m) => STAFF.includes(m.role))) && !u.mfa_verified;
    return c.json({ user: { id: u.id, name: u.name, email: u.email, locale: u.locale, isPlatformOperator: u.is_platform_operator, mfaEnabled: u.totp_enabled, mfaRequiredNow: needsMfa,
      memberships: u.memberships.map((m) => ({ schoolId: m.school_id, role: m.role })), schools }, csrfToken: u.csrf });
  });

  app.post("/api/auth/forgot-password", async (c) => {
    guardAuth(c, "forgot");
    const email = normaliseEmail((await body(c)).email);
    const u = email && (await db.one("SELECT id FROM users WHERE lower(email)=lower($1) AND status='active'", [email]));
    if (u) {
      const code = await issueCode(u.id, "reset_password", 10);
      const m = wrapMail("Reset your password", [`Your ElimuTecH password reset code is ${code}.`, "It expires in 10 minutes. If you did not ask for this, ignore this email."]);
      await mailer.send({ to: email!, subject: "Your ElimuTecH password reset code", ...m });
    }
    return c.json({ ok: true });
  });

  app.post("/api/auth/reset-password", async (c) => {
    guardAuth(c, "reset");
    const b = await body(c);
    const email = normaliseEmail(b.email);
    const password = String(b.password || "");
    if (password.length < 10) throw bad("Password must have at least 10 characters.");
    const u = email && (await db.one("SELECT id FROM users WHERE lower(email)=lower($1)", [email]));
    if (!u || !(await useCode(u.id, "reset_password", String(b.code || "").trim()))) throw bad("That code is not correct or has expired.", "bad_code");
    await db.q("UPDATE users SET password_hash=$2, failed_attempts=0, locked_until=NULL, email_verified_at = COALESCE(email_verified_at, now()) WHERE id=$1", [u.id, await bcrypt.hash(password, 12)]);
    await db.q("UPDATE sessions SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL", [u.id]); // every device signs out
    await audit(db, { actor: u.id, action: "auth.password_reset" });
    return c.json({ ok: true });
  });

  // ---- Staff multi-factor sign-in (TOTP) ----
  app.post("/api/auth/mfa/setup", requireUser({ allowWithoutMfa: true }), async (c) => {
    const u = c.get("user")!;
    if (u.totp_enabled) throw bad("Two-step verification is already on.");
    const secret = newTotpSecret();
    await db.q("UPDATE users SET totp_secret=$2 WHERE id=$1", [u.id, secret]);
    return c.json({ secret, otpauth: `otpauth://totp/ElimuTecH:${encodeURIComponent(u.email)}?secret=${secret}&issuer=ElimuTecH` });
  });
  app.post("/api/auth/mfa/enable", requireUser({ allowWithoutMfa: true }), async (c) => {
    const u = c.get("user")!;
    const row = await db.one("SELECT totp_secret FROM users WHERE id=$1", [u.id]);
    if (!row?.totp_secret || !verifyTotp(row.totp_secret, String((await body(c)).code || "").trim())) throw bad("That code is not correct.", "bad_totp");
    await db.q("UPDATE users SET totp_enabled_at = now() WHERE id=$1", [u.id]);
    await db.q("UPDATE sessions SET mfa_verified = true WHERE id=$1", [u.session_id]);
    await audit(db, { actor: u.id, action: "auth.mfa_enabled" });
    return c.json({ ok: true });
  });

  // ---- Invitations (staff, guardians, learners). The emailed token proves control of the mailbox. ----
  app.get("/api/invitations/preview", async (c) => {
    guardAuth(c, "invite-preview");
    const token = c.req.query("token") || "";
    const inv = await db.one(`SELECT i.email, i.role, s.name AS school_name, (SELECT 1 FROM users u WHERE lower(u.email)=lower(i.email)) AS has_account
      FROM invitations i JOIN schools s ON s.id=i.school_id WHERE i.token_hash=$1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()`, [sha256(token)]);
    if (!inv) throw new HttpError(404, "This invitation is not valid or has expired. Ask the school to send a new one.");
    return c.json({ schoolName: inv.school_name, role: inv.role, email: inv.email, hasAccount: !!inv.has_account });
  });

  app.post("/api/invitations/accept", async (c) => {
    guardAuth(c, "invite-accept");
    const b = await body(c);
    const inv = await db.one(`SELECT * FROM invitations WHERE token_hash=$1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`, [sha256(String(b.token || ""))]);
    if (!inv) throw new HttpError(404, "This invitation is not valid or has expired. Ask the school to send a new one.");
    let user = await db.one("SELECT id, status FROM users WHERE lower(email)=lower($1)", [inv.email]);
    let signedIn = await loadUser(c);
    if (user) {
      // An existing account must sign in first: an invitation link alone never attaches a role to someone else's account.
      if (!signedIn || signedIn.id !== user.id) throw new HttpError(401, "Sign in with the invited email address to accept.", "signin_required");
    } else {
      const password = String(b.password || "");
      if (password.length < 10) throw bad("Choose a password of at least 10 characters.");
      user = await db.one("INSERT INTO users (email, name, password_hash, email_verified_at) VALUES ($1,$2,$3, now()) RETURNING id, status", [inv.email, text(b.name, "Name", { min: 2, max: 80 }), await bcrypt.hash(password, 12)]);
    }
    await db.tx(async (t) => {
      if (inv.guardian_link_id) {
        const link = await t.one("SELECT id, status, school_id FROM guardian_links WHERE id=$1 FOR UPDATE", [inv.guardian_link_id]);
        if (!link || link.status !== "verified" || link.school_id !== inv.school_id) throw new HttpError(409, "The school has not verified this link, or it was withdrawn. Contact the school.", "link_not_verified");
        await t.q("UPDATE guardian_links SET guardian_user_id=$2, accepted_at=now() WHERE id=$1", [link.id, user!.id]);
      }
      if (inv.learner_id) await t.q("UPDATE learners SET user_id=$2 WHERE id=$1 AND school_id=$3 AND user_id IS NULL", [inv.learner_id, user!.id, inv.school_id]);
      await t.q(`INSERT INTO school_memberships (school_id, user_id, role, granted_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [inv.school_id, user!.id, inv.role, inv.invited_by]);
      await t.q("UPDATE invitations SET accepted_at=now(), accepted_by=$2 WHERE id=$1", [inv.id, user!.id]);
      await audit(t, { actor: user!.id, school: inv.school_id, action: "invitation.accepted", type: "invitation", id: inv.id, detail: { role: inv.role } });
    });
    if (!signedIn) await startSession(c, user!.id, false, STAFF.includes(inv.role));
    return c.json({ ok: true, schoolId: inv.school_id, role: inv.role });
  });

  // ---- Students: school code + admission number + password; first-time activation with a one-time code from the school ----
  const findLearner = (schoolCode: unknown, admission: unknown) => db.one(
    `SELECT l.id, l.school_id, l.user_id, l.first_name, l.last_name FROM learners l JOIN schools s ON s.id=l.school_id
      WHERE s.login_code = lower($1) AND lower(l.admission_no) = lower($2) AND l.status='active' AND s.status='active'`, [String(schoolCode ?? "").trim(), String(admission ?? "").trim()]);

  app.post("/api/auth/student-login", async (c) => {
    guardAuth(c, "student-login");
    const b = await body(c), generic = new HttpError(401, "School code, admission number or password is not correct.", "bad_credentials");
    const l = await findLearner(b.school_code, b.admission_no);
    const u = l?.user_id ? await db.one("SELECT * FROM users WHERE id=$1", [l.user_id]) : null;
    if (!l || !u) { await bcrypt.compare(String(b.password || ""), DUMMY_HASH); throw generic; }
    if (u.locked_until && new Date(u.locked_until) > new Date()) throw new HttpError(429, "Too many wrong passwords. Try again in 15 minutes.", "locked");
    if (!(await bcrypt.compare(String(b.password || ""), u.password_hash))) {
      const failed = u.failed_attempts + 1;
      if (failed >= 5) await db.q("UPDATE users SET failed_attempts=0, locked_until = now() + interval '15 minutes' WHERE id=$1", [u.id]);
      else await db.q("UPDATE users SET failed_attempts=$2 WHERE id=$1", [u.id, failed]);
      throw generic;
    }
    if (u.status !== "active") throw forbidden("This account is suspended. Contact your school.");
    await db.q("UPDATE users SET failed_attempts=0, locked_until=NULL WHERE id=$1", [u.id]);
    const sch = await db.one("SELECT settings FROM schools WHERE id=$1", [l.school_id]);
    if (sch.settings?.student_login_otp !== false) {
      // Second step: a one-time code goes to the family contact the school holds. No session exists until it is entered.
      const o = await issueOtp(d, { purpose: "student_login", schoolId: l.school_id, learnerId: l.id, userId: u.id });
      if (!o) throw new HttpError(409, "Your school has no family phone or email on file for you, so a sign-in code cannot be sent. Please ask the school office.", "no_contact");
      await audit(db, { actor: u.id, school: l.school_id, action: "auth.student_otp_sent" });
      return c.json({ otp_required: true, challenge_id: o.challenge_id, sent_to: o.sent_to });
    }
    await startSession(c, u.id, false, false);
    await audit(db, { actor: u.id, school: l.school_id, action: "auth.student_login" });
    return c.json({ ok: true });
  });
  app.post("/api/auth/student-login/verify", async (c) => {
    guardAuth(c, "student-otp");
    const b = await body(c), ch = await verifyOtp(d, "student_login", b.challenge_id, b.code);
    if (!ch.user_id) throw new HttpError(400, "That code is not correct or has expired.", "bad_otp");
    const u = await db.one("SELECT id, status FROM users WHERE id=$1", [ch.user_id]);
    if (!u || u.status !== "active") throw forbidden("This account is suspended. Contact your school.");
    await startSession(c, u.id, false, false);
    await audit(db, { actor: u.id, school: ch.school_id, action: "auth.student_login" });
    return c.json({ ok: true });
  });
  // Forgotten student password: a code to the family contact, then a new password. The answer never reveals whether the learner exists.
  app.post("/api/auth/student-forgot", async (c) => {
    guardAuth(c, "student-forgot");
    const b = await body(c), l = await findLearner(b.school_code, b.admission_no);
    const fake = { challenge_id: crypto.randomUUID(), sent_to: [] as string[] };
    if (!l || !l.user_id) return c.json({ ok: true, ...fake });
    const o = await issueOtp(d, { purpose: "student_reset", schoolId: l.school_id, learnerId: l.id, userId: l.user_id }).catch((e) => { if (e?.status === 429) throw e; return null; });
    await audit(db, { actor: l.user_id, school: l.school_id, action: "auth.student_reset_requested", detail: { sent: !!o } });
    return c.json({ ok: true, ...(o ?? fake) });
  });
  app.post("/api/auth/student-reset", async (c) => {
    guardAuth(c, "student-reset");
    const b = await body(c), password = String(b.password || "");
    if (password.length < 10) throw bad("Password must have at least 10 characters.");
    const ch = await verifyOtp(d, "student_reset", b.challenge_id, b.code);
    if (!ch.user_id) throw new HttpError(400, "That code is not correct or has expired.", "bad_otp");
    await db.q("UPDATE users SET password_hash=$2, failed_attempts=0, locked_until=NULL WHERE id=$1", [ch.user_id, await bcrypt.hash(password, 12)]);
    await db.q("UPDATE sessions SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL", [ch.user_id]);
    await audit(db, { actor: ch.user_id, school: ch.school_id, action: "auth.student_password_reset" });
    return c.json({ ok: true });
  });

  app.post("/api/auth/student-activate", async (c) => {
    guardAuth(c, "student-activate");
    const b = await body(c), bad_ = new HttpError(400, "That activation code is not correct or has expired. Ask your school for a new one.", "bad_code");
    const password = String(b.password || "");
    if (password.length < 10) throw bad("Password must have at least 10 characters.");
    const l = await findLearner(b.school_code, b.admission_no);
    if (!l) { await bcrypt.compare("x", DUMMY_HASH); throw bad_; }
    const row = await db.one("SELECT id, code_hash, attempts, kind FROM learner_activation_codes WHERE learner_id=$1 AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1", [l.id]);
    if (!row || row.attempts >= 5 || (l.user_id ? row.kind !== "reset" : row.kind !== "activate")) throw bad_;
    if (!safeEqual(row.code_hash, sha256(`${l.id}:${String(b.code || "").trim().toUpperCase()}`))) { await db.q("UPDATE learner_activation_codes SET attempts=attempts+1 WHERE id=$1", [row.id]); throw bad_; }
    const hash = await bcrypt.hash(password, 12);
    if (l.user_id) { // school-issued reset code for an existing student account
      await db.tx(async (t) => { await t.q("UPDATE users SET password_hash=$2, failed_attempts=0, locked_until=NULL WHERE id=$1", [l.user_id, hash]); await t.q("UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [l.user_id]); await t.q("UPDATE learner_activation_codes SET used_at=now() WHERE id=$1", [row.id]); await audit(t, { actor: l.user_id, school: l.school_id, action: "auth.student_password_reset_by_school" }); });
      return c.json({ ok: true, reset: true });
    }
    const userId = await db.tx(async (t) => {
      // The address is a placeholder that cannot receive mail; students sign in with the school code and admission number.
      const u = await t.one("INSERT INTO users (email, name, password_hash, email_verified_at) VALUES ($1,$2,$3, now()) RETURNING id", [`learner-${l.id}@students.invalid`, `${l.first_name} ${l.last_name}`.slice(0, 80), hash]);
      await t.q("UPDATE learners SET user_id=$2 WHERE id=$1 AND user_id IS NULL", [l.id, u.id]);
      await t.q("INSERT INTO school_memberships (school_id, user_id, role, granted_by) VALUES ($1,$2,'learner',$2)", [l.school_id, u.id]);
      await t.q("UPDATE learner_activation_codes SET used_at=now() WHERE id=$1", [row.id]);
      await audit(t, { actor: u.id, school: l.school_id, action: "auth.student_activated", type: "learner", id: l.id });
      return u.id;
    });
    await startSession(c, userId, false, false);
    return c.json({ ok: true });
  });

  // ---- Support (simple, no learner data requested) ----
  app.post("/api/support", requireUser(), async (c) => {
    const u = c.get("user")!, b = await body(c);
    const t = await db.one("INSERT INTO support_tickets (user_id, school_id, subject, body) VALUES ($1,$2,$3,$4) RETURNING id", [u.id, u.memberships[0]?.school_id ?? null, text(b.subject, "Subject", { max: 120 }), text(b.body, "Message", { max: 2000 })]);
    return c.json({ id: t.id }, 201);
  });
  app.get("/api/support/mine", requireUser(), async (c) => c.json({ tickets: await db.q("SELECT id, subject, status, reply, created_at FROM support_tickets WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50", [c.get("user")!.id]) }));
}
