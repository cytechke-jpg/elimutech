import type { Db } from "./db";
import type { Mailer } from "./mailer";
import { wrapMail } from "./mailer";
import { audit } from "./audit";

/**
 * Weekly digest. Sent only when the SCHOOL has enabled it AND the guardian opted in. The message says that a secure update is
 * available; it never contains marks, levels, names of children or evidence. SMS delivery is not integrated (recorded as skipped).
 */
export async function runDigest(db: Db, mailer: Mailer, schoolId: string, origin: string) {
  const school = await db.one("SELECT settings FROM schools WHERE id=$1", [schoolId]);
  if (!school?.settings?.digest_enabled) return { sent: 0, skipped: 0, reason: "school_policy_off" };
  const guardians = await db.q(`SELECT DISTINCT u.id, u.email, u.locale, p.channel FROM guardian_preferences p JOIN users u ON u.id=p.user_id
     WHERE p.school_id=$1 AND p.digest_enabled AND u.status='active'
       AND EXISTS (SELECT 1 FROM guardian_links gl WHERE gl.guardian_user_id=u.id AND gl.school_id=$1 AND gl.status='verified' AND (gl.expires_at IS NULL OR gl.expires_at > now()))`, [schoolId]);
  let sent = 0, skipped = 0;
  for (const g of guardians) {
    // Only something new since the last digest is worth a message.
    const fresh = await db.one(`SELECT 1 AS x FROM report_versions v JOIN reports r ON r.id=v.report_id JOIN guardian_links gl ON gl.learner_id=r.learner_id
        WHERE gl.guardian_user_id=$1 AND gl.status='verified' AND v.state='published' AND v.published_at > COALESCE((SELECT max(created_at) FROM notifications WHERE user_id=$1 AND school_id=$2 AND kind='weekly_digest' AND status='sent'), 'epoch') LIMIT 1`, [g.id, schoolId]);
    if (!fresh) { skipped++; continue; }
    if (g.channel === "sms") { await db.q("INSERT INTO notifications (user_id, school_id, kind, channel, status, reason) VALUES ($1,$2,'weekly_digest','sms','skipped','sms provider not integrated')", [g.id, schoolId]); skipped++; continue; }
    const en = g.locale !== "sw";
    const m = wrapMail(en ? "A secure update is available" : "Taarifa mpya salama inapatikana", [en ? "A secure update is available in ElimuTecH. Sign in to view it." : "Taarifa mpya salama inapatikana ndani ya ElimuTecH. Ingia ili kuiona.", `${origin}/#/signin`]);
    const ok = await mailer.send({ to: g.email, subject: en ? "ElimuTecH: a secure update is available" : "ElimuTecH: taarifa mpya salama inapatikana", ...m });
    await db.q("INSERT INTO notifications (user_id, school_id, kind, channel, status) VALUES ($1,$2,'weekly_digest','email',$3)", [g.id, schoolId, ok ? "sent" : "failed"]);
    ok ? sent++ : skipped++;
  }
  await audit(db, { school: schoolId, action: "digest.run", detail: { sent, skipped } });
  return { sent, skipped };
}
