import type { Env } from "./config";

export type Mail = { to: string; subject: string; text: string; html?: string };
export interface Mailer { send(mail: Mail): Promise<boolean>; }

export const SENDER_NAME = "ElimuTecH";

/** Collects messages in memory. Used by tests and local development only. */
export class MemoryMailer implements Mailer {
  outbox: Mail[] = [];
  async send(m: Mail) { this.outbox.push(m); return true; }
  last(to: string) { return [...this.outbox].reverse().find((m) => m.to === to); }
}

export class ResendMailer implements Mailer {
  constructor(private key: string, private fromEmail: string) {}
  async send(m: Mail) {
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST", headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: `${SENDER_NAME} <${this.fromEmail}>`, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
      });
      if (!r.ok) console.error("email delivery failed", { status: r.status });
      return r.ok;
    } catch (e) { console.error("email request failed", (e as Error).name); return false; }
  }
}

export function mailerFrom(env: Env): Mailer {
  if (env.MAIL_DRIVER === "memory") return new MemoryMailer();
  if (env.RESEND_API_KEY && env.EMAIL_FROM) return new ResendMailer(env.RESEND_API_KEY, env.EMAIL_FROM);
  console.warn("No email provider configured: messages are only logged without their codes.");
  return { async send(m) { console.log(`[mail not sent] to=${m.to.replace(/^(.).*(@.*)$/, "$1***$2")} subject=${m.subject}`); return false; } };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
export const wrapMail = (title: string, lines: string[]) => ({
  text: `${lines.join("\n\n")}\n\n— ${SENDER_NAME}`,
  html: `<div style="font-family:system-ui,sans-serif;max-width:520px"><h2>${esc(title)}</h2>${lines.map((l) => `<p>${esc(l)}</p>`).join("")}<p style="color:#555">— ${SENDER_NAME}</p></div>`,
});
