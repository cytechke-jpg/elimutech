// SMS delivery. "memory" is for tests and local development; "africastalking" is written against its public HTTP API
// but has NOT been run against the live service from this project (see docs/UNVERIFIED.md).
import type { Env } from "./config";
export interface SmsSender { send(to: string, text: string): Promise<boolean> }
export class MemorySms implements SmsSender { outbox: { to: string; text: string }[] = []; async send(to: string, text: string) { this.outbox.push({ to, text }); return true; } last(to: string) { return [...this.outbox].reverse().find((m) => m.to === to); } }
export class AfricasTalkingSms implements SmsSender {
  constructor(private key: string, private username: string, private sender?: string) {}
  async send(to: string, text: string) {
    try {
      const body = new URLSearchParams({ username: this.username, to, message: text, ...(this.sender ? { from: this.sender } : {}) });
      const r = await fetch("https://api.africastalking.com/version1/messaging", { method: "POST", headers: { apiKey: this.key, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) console.error("sms delivery failed", { status: r.status });
      return r.ok;
    } catch (e) { console.error("sms request failed", (e as Error).name); return false; }
  }
}
export function smsFrom(env: Env): SmsSender {
  if (env.SMS_DRIVER === "memory") return new MemorySms();
  if (env.SMS_DRIVER === "africastalking" && env.AT_API_KEY && env.AT_USERNAME) return new AfricasTalkingSms(env.AT_API_KEY, env.AT_USERNAME, env.AT_SENDER_ID);
  return { async send(to) { console.log(`[sms not sent: no SMS provider configured] to=${to.slice(0, 6)}***`); return false; } };
}
/** Kenyan mobile numbers only: 07xx / 01xx / 254… / +254… → +2547xxxxxxxx. Returns null if it does not look valid. */
export function normalisePhone(v: string): string | null {
  const d = String(v).replace(/[\s()-]/g, "");
  const m = d.match(/^(?:\+?254|0)([17]\d{8})$/);
  return m ? `+254${m[1]}` : null;
}
