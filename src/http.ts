import type { Context } from "hono";

export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}
export const bad = (m: string, code?: string) => new HttpError(400, m, code);
export const forbidden = (m = "You do not have access to this.", code?: string) => new HttpError(403, m, code);
export const notFound = (m = "Not found.") => new HttpError(404, m);
export const conflict = (m: string, code?: string) => new HttpError(409, m, code);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
export const uuid = (v: unknown, what = "id") => { if (!isUuid(v)) throw bad(`Invalid ${what}.`); return v.toLowerCase(); };
export const text = (v: unknown, what: string, o: { min?: number; max?: number; optional?: boolean } = {}) => {
  const s = String(v ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
  if (!s && o.optional) return null;
  if (s.length < (o.min ?? 1)) throw bad(`${what} is required.`);
  if (s.length > (o.max ?? 500)) throw bad(`${what} is too long.`);
  return s;
};
export const oneOf = <T extends string>(v: unknown, list: readonly T[], what: string): T => {
  if (!list.includes(v as T)) throw bad(`${what} must be one of: ${list.join(", ")}.`);
  return v as T;
};
export const dateOnly = (v: unknown, what: string, optional = false) => {
  if ((v === undefined || v === null || v === "") && optional) return null;
  const s = String(v ?? "");
  if (!/^\d{4}-\d\d-\d\d$/.test(s) || Number.isNaN(Date.parse(s))) throw bad(`${what} must be a date (YYYY-MM-DD).`);
  return s;
};
export const body = async (c: Context): Promise<Record<string, any>> => {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object" || Array.isArray(b)) throw bad("Send a JSON object.");
  return b;
};

export function memoryLimiter(limit: number, periodSeconds: number, maxKeys = 50_000) {
  const hits = new Map<string, { count: number; reset: number }>();
  return {
    take(key: string): boolean {
      const t = Date.now();
      if (hits.size > maxKeys) { for (const [k, v] of hits) if (v.reset <= t) hits.delete(k); if (hits.size > maxKeys) hits.clear(); }
      const e = hits.get(key);
      if (!e || e.reset <= t) { hits.set(key, { count: 1, reset: t + periodSeconds * 1000 }); return true; }
      return ++e.count <= limit;
    },
  };
}

/** Client address from the right of X-Forwarded-For, skipping the trusted proxy hops (Vercel + Render = 2). */
export function clientIp(xff: string | null | undefined, hops: number, socket?: string) {
  if (hops <= 0 || !xff) return socket || "unknown";
  const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
  const cand = parts[parts.length - hops] ?? parts[0];
  return /^[0-9a-fA-F:.]{3,45}$/.test(cand || "") ? cand : socket || "unknown";
}
