// Environment validation. Production refuses to start on unsafe configuration.
export type Env = Record<string, string | undefined>;

export const FEATURES = ["followups", "moderation_examples", "pathway_explorer", "shared_collections"] as const;
export type Feature = (typeof FEATURES)[number];

export function featureFlags(env: Env): Record<Feature, boolean> {
  const on = new Set((env.FEATURES || "").split(",").map((s) => s.trim()).filter(Boolean));
  return Object.fromEntries(FEATURES.map((f) => [f, on.has(f)])) as Record<Feature, boolean>;
}

export function validateConfig(env: Env): string[] {
  const p: string[] = [];
  const prod = env.NODE_ENV === "production";
  if (!env.DATABASE_URL) p.push("DATABASE_URL is required.");
  if (prod) {
    if (!env.PUBLIC_ORIGIN || !/^https:\/\//.test(env.PUBLIC_ORIGIN)) p.push("PUBLIC_ORIGIN must be the https origin users visit (the Vercel domain).");
    if (!env.RESEND_API_KEY || !env.EMAIL_FROM) p.push("RESEND_API_KEY and EMAIL_FROM are required in production (email verification must work).");
    if (env.EMAIL_FROM_NAME && env.EMAIL_FROM_NAME !== "ElimuTecH") p.push("EMAIL_FROM_NAME must be exactly ElimuTecH.");
    if (env.STORAGE_DRIVER !== "s3") p.push("STORAGE_DRIVER=s3 (private bucket) is required in production.");
    if (env.STORAGE_DRIVER === "s3" && !(env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY)) p.push("S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required.");
    if (env.REQUIRE_STAFF_MFA !== "true") p.push("REQUIRE_STAFF_MFA=true is a production launch requirement.");
    if (env.MAIL_DRIVER === "memory") p.push("MAIL_DRIVER=memory is not allowed in production.");
    if (/dingasoko|shamba/i.test(`${env.DATABASE_URL} ${env.S3_BUCKET || ""}`)) p.push("DATABASE_URL/S3_BUCKET look like the DingaSoko marketplace. ElimuTecH needs its own database and bucket.");
  }
  return p;
}

export const normaliseEmail = (v: unknown): string | null => {
  const e = String(v ?? "").trim().toLowerCase().slice(0, 254);
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : null;
};
export const clean = (v: unknown, max = 500) =>
  String(v ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);
