import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp, makeDeps } from "./app";
import { validateConfig, type Env } from "./config";
import { createDb } from "./db";
import { mailerFrom } from "./mailer";
import { storeFrom } from "./storage";
import { bootstrapAdmin } from "./bootstrap";

async function main() {
  const env = process.env as Env;
  const problems = validateConfig(env);
  if (problems.length) { console.error("Configuration problems:\n - " + problems.join("\n - ")); process.exit(1); }
  const db = createDb(env.DATABASE_URL!);
  await bootstrapAdmin(db, env).catch((e) => console.error("admin bootstrap failed:", e.message));
  const app = createApp(makeDeps({ env, db, mailer: mailerFrom(env), store: storeFrom(env) }));
  const server = serve({ fetch: app.fetch, port: Number(env.PORT || 10000), hostname: "0.0.0.0" }, (i) => console.log(`ElimuTecH API listening on ${i.address}:${i.port}`));
  let stopping = false;
  const stop = async (sig: string) => { if (stopping) return; stopping = true; console.log(`${sig} received`); server.close(); setTimeout(() => process.exit(0), 10_000).unref(); await db.close(); process.exit(0); };
  process.on("SIGTERM", () => void stop("SIGTERM")); process.on("SIGINT", () => void stop("SIGINT"));
  process.on("unhandledRejection", (r) => console.error("unhandled rejection:", (r as Error)?.message || r));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main();
