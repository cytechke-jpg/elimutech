// One-time codes. A code goes ONLY to a contact the school registered for the learner, never to the person typing,
// so possession of the code is evidence that the school's own contact agreed. 6 digits, 10 minutes, 5 tries, sent at most 5 times an hour.
import crypto from "node:crypto";
import type { Deps } from "./app";
import { sixDigits, sha256, safeEqual } from "./crypto";
import { wrapMail } from "./mailer";
import { HttpError } from "./http";

export type Purpose = "parent_link" | "student_login" | "student_reset";
export const maskEmail = (e: string) => e.replace(/^(.).*(@.)(.*)$/, (_m, a, b, c) => `${a}${"•".repeat(4)}${b}${c}`);
export const maskPhone = (p: string) => `${p.slice(0, 4)}${"•".repeat(Math.max(3, p.length - 7))}${p.slice(-3)}`;

const WORDS: Record<Purpose, (school: string, code: string) => string> = {
  parent_link: (s, c) => `Someone asked to link a parent account to a learner at ${s}. Code: ${c}. Share it only if you are that learner's parent or guardian.`,
  student_login: (s, c) => `A student sign-in at ${s} needs this code: ${c}. Give it to your child only if it is them signing in.`,
  student_reset: (s, c) => `Someone asked to reset a student password at ${s}. Code: ${c}. Share it only if you asked for this.`,
};

export async function issueOtp(d: Deps, p: { purpose: Purpose; schoolId: string; learnerId: string; userId?: string | null }) {
  const contacts = await d.db.q("SELECT kind, value FROM learner_contacts WHERE learner_id=$1 AND school_id=$2 ORDER BY created_at LIMIT 5", [p.learnerId, p.schoolId]);
  if (!contacts.length) return null;
  const recent = await d.db.one("SELECT count(*)::int AS n FROM otp_challenges WHERE learner_id=$1 AND purpose=$2 AND created_at > now() - interval '1 hour'", [p.learnerId, p.purpose]);
  if (recent.n >= 5) throw new HttpError(429, "Too many codes were requested. Please wait an hour or ask the school office.", "otp_limit");
  const school = await d.db.one("SELECT name FROM schools WHERE id=$1", [p.schoolId]);
  const id = crypto.randomUUID(), code = sixDigits(), text = WORDS[p.purpose](school.name, code);
  let delivered = 0; const masked: string[] = [];
  for (const c of contacts) {
    const ok = c.kind === "email" ? await d.mailer.send({ to: c.value, subject: "Your ElimuTecH code", ...wrapMail("Your ElimuTecH code", [text, "It expires in 10 minutes."]) }) : await d.sms.send(c.value, `ElimuTecH: ${text} Expires in 10 minutes.`);
    if (ok) { delivered++; masked.push(c.kind === "email" ? maskEmail(c.value) : maskPhone(c.value)); }
  }
  if (!delivered) throw new HttpError(503, "We could not send the code. Please try again, or ask the school office.", "otp_send_failed");
  await d.db.q("INSERT INTO otp_challenges (id, purpose, school_id, learner_id, user_id, code_hash, sent_to, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '10 minutes')", [id, p.purpose, p.schoolId, p.learnerId, p.userId ?? null, sha256(`${id}:${code}`), masked]);
  return { challenge_id: id, sent_to: masked };
}

/** Consumes the challenge on success. Wrong, expired, reused and over-tried codes all give the same answer. */
export async function verifyOtp(d: Deps, purpose: Purpose, challengeId: unknown, code: unknown, onlyUser?: string) {
  const fail = new HttpError(400, "That code is not correct or has expired.", "bad_otp");
  if (typeof challengeId !== "string" || !/^[0-9a-f-]{36}$/i.test(challengeId)) throw fail;
  // The wrong-guess counter must be committed even though the attempt fails, so it is NOT inside the throwing transaction.
  const out = await d.db.tx(async (t) => {
    const row = await t.one("SELECT * FROM otp_challenges WHERE id=$1 AND purpose=$2 AND used_at IS NULL AND expires_at > now() FOR UPDATE", [challengeId, purpose]);
    if (!row || row.attempts >= 5) return null;
    if (onlyUser && row.user_id !== onlyUser) return null; // someone else's challenge: never consumed, never counted
    if (!safeEqual(row.code_hash, sha256(`${row.id}:${String(code ?? "").trim()}`))) { await t.q("UPDATE otp_challenges SET attempts=attempts+1 WHERE id=$1", [row.id]); return null; }
    await t.q("UPDATE otp_challenges SET used_at=now() WHERE id=$1", [row.id]);
    return row as { id: string; school_id: string; learner_id: string; user_id: string | null };
  });
  if (!out) throw fail;
  return out;
}
