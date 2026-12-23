import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld, Client, ORIGIN } from "./support/harness";
import { totp, newTotpSecret, verifyTotp, base32Decode } from "../src/crypto";

const world = await createWorld();
after(() => world.close());

test("registration requires email verification before sign-in", async () => {
  const c = world.client();
  const r = await c.post("/api/auth/register", { name: "Parent One", email: "p1@family.test", password: "long-enough-pass", locale: "sw" });
  assert.equal(r.status, 202);
  assert.equal((await c.get("/api/auth/me")).data.user, null, "registration does not sign anyone in");
  assert.equal((await c.post("/api/auth/login", { email: "p1@family.test", password: "long-enough-pass" })).data.code, "email_unverified");
  const code = world.mailer.last("p1@family.test")!.text.match(/code is (\d{6})/)![1];
  assert.equal((await c.post("/api/auth/verify-email", { email: "p1@family.test", code: "000000" })).status, 400);
  assert.equal((await c.post("/api/auth/verify-email", { email: "p1@family.test", code })).status, 200);
  assert.equal((await c.login("p1@family.test", "long-enough-pass")).status, 200);
  assert.equal((await world.client().post("/api/auth/verify-email", { email: "p1@family.test", code })).status, 400, "a code works once");
});

test("registering an existing address gives the same answer (no account discovery)", async () => {
  const a = await world.client().post("/api/auth/register", { name: "Parent One", email: "p1@family.test", password: "long-enough-pass" });
  const b = await world.client().post("/api/auth/register", { name: "Someone", email: "new-unique@family.test", password: "long-enough-pass" });
  assert.deepEqual(a.data, b.data);
  assert.equal(a.status, b.status);
});

test("five wrong codes burn the verification code", async () => {
  const c = world.client();
  await c.post("/api/auth/register", { name: "Parent Two", email: "p2@family.test", password: "long-enough-pass" });
  const code = world.mailer.last("p2@family.test")!.text.match(/code is (\d{6})/)![1];
  for (let i = 0; i < 5; i++) await c.post("/api/auth/verify-email", { email: "p2@family.test", code: "111111" === code ? "222222" : "111111" });
  assert.equal((await c.post("/api/auth/verify-email", { email: "p2@family.test", code })).status, 400);
});

test("CSRF token and origin are enforced on state-changing requests", async () => {
  const u = await world.user("Csrf User", "csrf@family.test");
  const noToken = await u.call("POST", "/api/support", { json: { subject: "Hi", body: "Hello there" }, noCsrf: true });
  assert.equal(noToken.status, 403); assert.equal(noToken.data.code, "csrf");
  const wrongOrigin = await u.call("POST", "/api/support", { json: { subject: "Hi", body: "Hello there" }, origin: "https://evil.example" });
  assert.equal(wrongOrigin.data.code, "origin");
  assert.equal((await u.post("/api/support", { subject: "Hi", body: "Hello there" })).status, 201);
});

test("logout revokes the session on the server", async () => {
  const u = await world.user("Out User", "out@family.test");
  const stolen = world.client(); stolen.cookie = u.cookie;
  assert.ok((await stolen.get("/api/auth/me")).data.user);
  await u.post("/api/auth/logout");
  assert.equal((await stolen.get("/api/auth/me")).data.user, null, "the copied cookie no longer works");
});

test("password reset signs out every device and the old password stops working", async () => {
  const u = await world.user("Reset User", "reset@family.test");
  const other = world.client(); await other.login("reset@family.test", world.PASSWORD);
  const f = world.client(); await f.post("/api/auth/forgot-password", { email: "reset@family.test" });
  const code = world.mailer.last("reset@family.test")!.text.match(/code is (\d{6})/)![1];
  assert.equal((await f.post("/api/auth/reset-password", { email: "reset@family.test", code, password: "brand-new-password" })).status, 200);
  assert.equal((await other.get("/api/auth/me")).data.user, null);
  assert.equal((await world.client().login("reset@family.test", world.PASSWORD)).status, 401);
  assert.equal((await world.client().login("reset@family.test", "brand-new-password")).status, 200);
});

test("lockout after five wrong passwords", async () => {
  await world.user("Lock User", "lock@family.test");
  const c = world.client();
  for (let i = 0; i < 5; i++) assert.equal((await c.login("lock@family.test", "wrong-password-x")).status, 401);
  assert.equal((await c.login("lock@family.test", world.PASSWORD)).status, 429);
});

test("TOTP matches the RFC 6238 SHA-1 test vector", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // ASCII "12345678901234567890"
  assert.equal(Buffer.from(base32Decode(secret)).toString(), "12345678901234567890");
  assert.equal(totp(secret, 59_000), "287082");
  assert.ok(verifyTotp(secret, totp(secret)));
  assert.ok(!verifyTotp(secret, "000000"));
});

test("staff MFA is enforced when REQUIRE_STAFF_MFA=true", async () => {
  const w2 = await createWorld({ REQUIRE_STAFF_MFA: "true" });
  try {
    const w = await w2.school("mfa").catch(async (e) => { throw e; });
  } catch { /* school() uses staff accounts without MFA; expected to be blocked at the first staff call */ }
  // Direct check with a staff-role user:
  const { db } = w2;
  const op = await w2.user("Op", "op-mfa2@platform.test", { operator: true });
  const blocked = await op.post("/api/operator/schools", { name: "X", admin_email: "a@b.test" });
  assert.equal(blocked.status, 403); assert.equal(blocked.data.code, "mfa_required");
  const me = (await op.get("/api/auth/me")).data.user; assert.equal(me.mfaRequiredNow, true);
  const setup = await op.post("/api/auth/mfa/setup"); assert.equal(setup.status, 200);
  assert.equal((await op.post("/api/auth/mfa/enable", { code: "000000" })).status, 400);
  assert.equal((await op.post("/api/auth/mfa/enable", { code: totp(setup.data.secret) })).status, 200);
  assert.equal((await op.post("/api/operator/schools", { name: "X", county: "Nairobi", admin_email: "a@b.test" })).status, 201);
  // a fresh sign-in now needs the code
  const again = w2.client();
  assert.equal((await again.login("op-mfa2@platform.test", w2.PASSWORD)).data.code, "mfa_code_required");
  assert.equal((await again.login("op-mfa2@platform.test", w2.PASSWORD, setup.data.secret)).status, 200);
  await w2.close();
});

test("invitation for an existing account cannot be accepted by someone else", async () => {
  const w = await world.school("inv");
  await world.user("Existing", "existing@school.test");
  await w.admin.post(`/api/schools/${w.sid}/invitations`, { email: "existing@school.test", role: "teacher" });
  const token = world.lastLink("existing@school.test");
  const anon = world.client();
  assert.equal((await anon.post("/api/invitations/accept", { token })).data.code, "signin_required");
  const other = await world.user("Other", "other@school.test");
  assert.equal((await other.post("/api/invitations/accept", { token })).data.code, "signin_required");
  const right = world.client(); await right.login("existing@school.test", world.PASSWORD);
  assert.equal((await right.post("/api/invitations/accept", { token })).status, 200);
  assert.equal((await world.client().post("/api/invitations/accept", { token })).status, 404, "single use");
});
