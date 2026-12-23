import type { Db } from "./db";

export async function audit(db: Db, a: { actor?: string | null; school?: string | null; action: string; type?: string; id?: string; detail?: Record<string, unknown> }) {
  await db.q("INSERT INTO audit_events (actor_user_id, school_id, action, target_type, target_id, detail) VALUES ($1,$2,$3,$4,$5,$6)",
    [a.actor ?? null, a.school ?? null, a.action, a.type ?? null, a.id ?? null, JSON.stringify(a.detail ?? {})]);
}
