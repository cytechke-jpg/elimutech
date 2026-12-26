import { Hono } from "hono";
import type { Env, Feature } from "./config";
import { featureFlags } from "./config";
import type { Db } from "./db";
import { isDatabaseUnavailable } from "./db";
import type { Mailer } from "./mailer";
import { smsFrom, type SmsSender } from "./sms";
import type { ObjectStore } from "./storage";
import { HttpError, clientIp, memoryLimiter } from "./http";
import type { Vars } from "./authz";
import { registerAuth } from "./routes/auth";
import { registerSchools } from "./routes/schools";
import { registerPeople } from "./routes/people";
import { registerCurriculum } from "./routes/curriculum";
import { registerAssessment } from "./routes/assessment";
import { registerReports } from "./routes/reports";
import { registerParent } from "./routes/parent";
import { registerGuide } from "./routes/guide";
import { registerResources } from "./routes/resources";
import { registerSchoolLife } from "./routes/school-life";
import { registerAdmin } from "./routes/admin";
import { registerControl } from "./routes/control";

export type Deps = {
  env: Env; db: Db; mailer: Mailer; sms: SmsSender; store: ObjectStore; flags: Record<Feature, boolean>;
  limit: { api: ReturnType<typeof memoryLimiter>; auth: ReturnType<typeof memoryLimiter>; guide: ReturnType<typeof memoryLimiter>; public: ReturnType<typeof memoryLimiter> };
  ip: (c: any) => string;
};

export function makeDeps(p: { env: Env; db: Db; mailer: Mailer; store: ObjectStore; sms?: SmsSender }): Omit<Deps, "ip"> {
  return { ...p, sms: p.sms ?? smsFrom(p.env), flags: featureFlags(p.env), limit: { api: memoryLimiter(600, 60), auth: memoryLimiter(20, 60), guide: memoryLimiter(40, 60), public: memoryLimiter(10, 60) } };
}

export function createApp(base: Omit<Deps, "ip">) {
  const hops = Number(base.env.TRUSTED_PROXY_HOPS ?? "1");
  const deps: Deps = { ...base, ip: (c) => clientIp(c.req.header("x-forwarded-for"), hops, "direct") };
  const app = new Hono<{ Variables: Vars }>();
  const allowedOrigins = new Set((base.env.ALLOWED_ORIGINS || base.env.PUBLIC_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean));
  const prod = base.env.NODE_ENV === "production";

  app.use("*", async (c, next) => {
    c.set("deps", deps); c.set("user", null);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    if (prod) c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    if (c.req.path.startsWith("/api/")) {
      if (!deps.limit.api.take(deps.ip(c))) throw new HttpError(429, "Too many requests. Please wait and try again.");
      // Origin check for every state-changing request: a browser always sends Origin on cross-site POSTs.
      if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method)) {
        const origin = c.req.header("origin");
        if (origin && allowedOrigins.size && !allowedOrigins.has(origin)) throw new HttpError(403, "Request blocked (origin not allowed).", "origin");
        if (!origin && prod) throw new HttpError(403, "Request blocked (origin missing).", "origin");
      }
    }
    await next();
    if (c.req.path.startsWith("/api/") && !c.res.headers.get("Cache-Control")) c.header("Cache-Control", "private, no-store");
  });

  app.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: e.message, code: e.code }, e.status as any);
    if (isDatabaseUnavailable(e)) { console.error("database unavailable:", (e as any).code); return c.json({ error: "The service is temporarily unavailable. Please try again shortly." }, 503); }
    const code = (e as any)?.code;
    if (code === "23505") return c.json({ error: "That already exists.", code: "duplicate" }, 409);
    if (code === "23503" || code === "23514" || code === "22P02") return c.json({ error: "The request was not valid.", code: "invalid" }, 400);
    console.error(`unhandled ${c.req.method} ${c.req.path}:`, (e as Error).message);
    return c.json({ error: "Something went wrong on our side. Please try again." }, 500);
  });
  app.notFound((c) => c.json({ error: "Not found." }, 404));

  // Liveness: process is up. Readiness: database answers and migrations are applied.
  app.get("/livez", (c) => c.json({ status: "ok" }, 200, { "Cache-Control": "no-store" }));
  const ready = async (c: any) => {
    const up = await deps.db.ping();
    let migrated = false;
    if (up) { try { migrated = !!(await deps.db.one("SELECT 1 AS ok FROM schema_migrations LIMIT 1")); } catch { migrated = false; } }
    const ok = up && migrated;
    return c.json({ status: ok ? "ok" : "unavailable", database: up ? "ok" : "unavailable", migrations: migrated ? "ok" : "missing" }, ok ? 200 : 503, { "Cache-Control": "no-store" });
  };
  app.get("/healthz", ready); app.get("/readyz", ready);

  app.get("/api/config", (c) => c.json({ product: "ElimuTecH", features: deps.flags, staffMfaRequired: deps.env.REQUIRE_STAFF_MFA === "true", locales: ["en", "sw"], adminPath: deps.env.ADMIN_PATH || "admin" }, 200, { "Cache-Control": "public, max-age=60" }));

  registerAuth(app, deps);
  registerSchools(app, deps);
  registerPeople(app, deps);
  registerCurriculum(app, deps);
  registerAssessment(app, deps);
  registerReports(app, deps);
  registerParent(app, deps);
  registerGuide(app, deps);
  registerResources(app, deps);
  registerSchoolLife(app, deps);
  registerAdmin(app, deps);
  registerControl(app, deps);
  return app;
}
