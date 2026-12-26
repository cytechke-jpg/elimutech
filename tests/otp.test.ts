import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./support/harness";
import { normalisePhone } from "../src/sms";

const world = await createWorld();
after(() => world.close());
const codeFrom = (text: string) => text.match(/(?:Code: |code: )(\d{6})/)![1];

async function setup(tag: string, otp = true) {
  const w = await world.school(tag);
  await w.admin.put(`/api/schools/${w.sid}/settings`, { learner_access: true, student_login_otp: otp });
  await w.admin.put(`/api/schools/${w.sid}/login-code`, { login_code: `otp-${tag}` });
  return w;
}
const addContacts = async (w: any, lid: string, email: string, phone = "0712345678") => {
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/learners/${lid}/contacts`, { kind: "email", value: email, label: "Mother" })).status, 201);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/learners/${lid}/contacts`, { kind: "phone", value: phone, label: "Father" })).status, 201);
};

test("phone numbers are normalised to Kenyan mobile format", () => {
  assert.equal(normalisePhone("0712 345 678"), "+254712345678"); assert.equal(normalisePhone("+254112345678"), "+254112345678"); assert.equal(normalisePhone("254722000111"), "+254722000111");
  assert.equal(normalisePhone("12345"), null); assert.equal(normalisePhone("0212345678"), null);
});

test("family contacts: admin manages, others cannot, values are masked, isolated per school", async () => {
  const w = await setup("ctc"), w2 = await setup("ct2"), l = w.learners[0].id;
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/learners/${l}/contacts`, { kind: "email", value: "x@y.test" })).status, 403);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/learners/${l}/contacts`, { kind: "phone", value: "12345" })).status, 400);
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/learners/${l}/contacts`, { kind: "email", value: "not-an-email" })).status, 400);
  await addContacts(w, l, "mother@home.test");
  assert.equal((await w.admin.post(`/api/schools/${w.sid}/learners/${l}/contacts`, { kind: "email", value: "MOTHER@home.test" })).status, 409, "no duplicates");
  const list = (await w.teacher.get(`/api/schools/${w.sid}/learners/${l}/contacts`)).data.contacts;
  assert.equal(list.length, 2); assert.doesNotMatch(JSON.stringify(list), /mother@home|712345678/, "teachers see masked values only");
  assert.equal((await w2.admin.get(`/api/schools/${w.sid}/learners/${l}/contacts`)).status, 404);
  assert.equal((await w.admin.delete(`/api/schools/${w.sid}/learners/${l}/contacts/${list[1].id}`)).status, 200);
});

test("parent link by one-time code: sent only to the school's contact, limited tries, links without admin approval", async () => {
  const w = await setup("plk"), kid = w.learners[0], q = { school_code: "otp-plk", admission_no: kid.admission_no, student_name: "Amani Synthetic" };
  const parent = await world.user("Parent Wairimu", "wairimu@mine.test");
  const none = await parent.post("/api/parent/link-otp/send", q); assert.equal(none.status, 409); assert.equal(none.data.code, "no_contact");
  assert.equal((await parent.post("/api/parent/link-lookup", q)).data.otp_available, false);
  await addContacts(w, kid.id, "family@home.test", "0722111222");
  const look = (await parent.post("/api/parent/link-lookup", q)).data; assert.equal(look.otp_available, true); assert.doesNotMatch(JSON.stringify(look), /family@home|722111222/, "contacts masked in the lookup");
  assert.equal((await parent.post("/api/parent/link-otp/send", { ...q, student_name: "Wrong Person" })).status, 404);
  const sent = await parent.post("/api/parent/link-otp/send", q); assert.equal(sent.status, 200); assert.equal(sent.data.sent_to.length, 2);
  assert.equal(world.mailer.last("wairimu@mine.test"), undefined, "the code is NOT emailed to the person typing");
  const code = codeFrom(world.mailer.last("family@home.test")!.text); assert.equal(codeFrom(world.sms.last("+254722111222")!.text), code, "same code by email and SMS");
  const hash = (await world.db.one("SELECT code_hash FROM otp_challenges WHERE id=$1", [sent.data.challenge_id])).code_hash; assert.notEqual(hash, code);
  const thief = await world.user("Other Parent", "thief@mine.test");
  assert.equal((await thief.post("/api/parent/link-otp/verify", { challenge_id: sent.data.challenge_id, code, relationship: "Aunt" })).status, 400, "another account cannot use my challenge");
  assert.equal((await parent.get("/api/parent/children")).data.children.length, 0);
  assert.equal((await parent.post("/api/parent/link-otp/verify", { challenge_id: sent.data.challenge_id, code: code === "000000" ? "111111" : "000000", relationship: "Mother" })).status, 400);
  assert.equal((await parent.post("/api/parent/link-otp/verify", { challenge_id: sent.data.challenge_id, code, relationship: "Mother" })).status, 200);
  assert.equal((await parent.get("/api/parent/children")).data.children.length, 1, "linked with no admin step");
  assert.equal((await world.db.one("SELECT verified_via FROM guardian_links WHERE guardian_user_id=(SELECT id FROM users WHERE email='wairimu@mine.test')")).verified_via, "otp");
  assert.equal((await parent.post("/api/parent/link-otp/verify", { challenge_id: sent.data.challenge_id, code, relationship: "Mother" })).status, 400, "single use");
  // five wrong tries burn the challenge, even if the right code follows
  const p2 = await world.user("Parent Two", "two@mine.test"), q2 = { ...q, admission_no: w.learners[1].admission_no, student_name: "Baraka Synthetic" };
  await addContacts(w, w.learners[1].id, "two@home.test", "0733000111");
  const s2 = (await p2.post("/api/parent/link-otp/send", q2)).data, right = codeFrom(world.mailer.last("two@home.test")!.text);
  for (let i = 0; i < 5; i++) await p2.post("/api/parent/link-otp/verify", { challenge_id: s2.challenge_id, code: "999999", relationship: "Father" });
  assert.equal((await p2.post("/api/parent/link-otp/verify", { challenge_id: s2.challenge_id, code: right, relationship: "Father" })).status, 400, "locked after 5 wrong tries");
  const acts = (await world.db.q("SELECT action FROM audit_events WHERE school_id=$1", [w.sid])).map((r) => r.action);
  for (const a of ["parent.link_otp_sent", "parent.linked_by_otp", "contact.added"]) assert.ok(acts.includes(a), a);
});

test("student sign-in needs a code from the family contact; no session before it; password errors send nothing", async () => {
  const w = await setup("sot"), l = w.learners[0], base = { school_code: "otp-sot", admission_no: l.admission_no };
  const issued = await w.admin.post(`/api/schools/${w.sid}/learners/${l.id}/activation-code`, {});
  const act = world.client(); assert.equal((await act.post("/api/auth/student-activate", { ...base, code: issued.data.code, password: "student-pass-12345" })).status, 200);
  const s = world.client();
  const nc = await s.post("/api/auth/student-login", { ...base, password: "student-pass-12345" }); assert.equal(nc.status, 409); assert.equal(nc.data.code, "no_contact");
  await addContacts(w, l.id, "parent@sot.test", "0744555666");
  const before = world.mailer.outbox.length + world.sms.outbox.length;
  assert.equal((await s.post("/api/auth/student-login", { ...base, password: "wrong-password-1" })).status, 401);
  assert.equal(world.mailer.outbox.length + world.sms.outbox.length, before, "wrong password sends no code");
  const r = await s.post("/api/auth/student-login", { ...base, password: "student-pass-12345" });
  assert.equal(r.status, 200); assert.equal(r.data.otp_required, true); assert.equal(r.data.sent_to.length, 2);
  assert.equal((await s.get("/api/learner/me/home")).status, 401, "no session before the code");
  const code = codeFrom(world.mailer.last("parent@sot.test")!.text);
  assert.equal((await s.post("/api/auth/student-login/verify", { challenge_id: r.data.challenge_id, code: "000001" })).status, 400);
  assert.equal((await s.post("/api/auth/student-login/verify", { challenge_id: r.data.challenge_id, code })).status, 200);
  await s.refreshCsrf(); assert.equal((await s.get("/api/learner/me/home")).status, 200);
  assert.equal((await world.client().post("/api/auth/student-login/verify", { challenge_id: r.data.challenge_id, code })).status, 400, "code is single use");
  // the school can switch the second step off
  await w.admin.put(`/api/schools/${w.sid}/settings`, { student_login_otp: false });
  const direct = await world.client().post("/api/auth/student-login", { ...base, password: "student-pass-12345" }); assert.equal(direct.data.ok, true);
});

test("student forgot-password: code to the family contact, answer never reveals who exists; school reset code also works", async () => {
  const w = await setup("sfg"), l = w.learners[0], base = { school_code: "otp-sfg", admission_no: l.admission_no };
  const issued = await w.admin.post(`/api/schools/${w.sid}/learners/${l.id}/activation-code`, {});
  await world.client().post("/api/auth/student-activate", { ...base, code: issued.data.code, password: "student-pass-12345" });
  await addContacts(w, l.id, "fam@sfg.test");
  const unknown = await world.client().post("/api/auth/student-forgot", { ...base, admission_no: "NOPE-9" }), known = await world.client().post("/api/auth/student-forgot", base);
  assert.deepEqual(Object.keys(unknown.data).sort(), Object.keys(known.data).sort(), "same shape either way"); assert.equal(unknown.status, 200);
  const code = codeFrom(world.mailer.last("fam@sfg.test")!.text);
  assert.equal((await world.client().post("/api/auth/student-reset", { challenge_id: known.data.challenge_id, code, password: "short" })).status, 400);
  assert.equal((await world.client().post("/api/auth/student-reset", { challenge_id: known.data.challenge_id, code: "123456", password: "brand-new-pass-1" })).status, 400);
  assert.equal((await world.client().post("/api/auth/student-reset", { challenge_id: known.data.challenge_id, code, password: "brand-new-pass-1" })).status, 200);
  assert.equal((await world.client().post("/api/auth/student-reset", { challenge_id: known.data.challenge_id, code, password: "another-new-pass-1" })).status, 400, "single use");
  await w.admin.put(`/api/schools/${w.sid}/settings`, { student_login_otp: false });
  assert.equal((await world.client().post("/api/auth/student-login", { ...base, password: "student-pass-12345" })).status, 401, "old password no longer works");
  assert.equal((await world.client().post("/api/auth/student-login", { ...base, password: "brand-new-pass-1" })).status, 200);
  // school-issued reset
  assert.equal((await w.teacher.post(`/api/schools/${w.sid}/learners/${l.id}/reset-student-password`, {})).status, 403);
  const rs = await w.admin.post(`/api/schools/${w.sid}/learners/${l.id}/reset-student-password`, {}); assert.equal(rs.status, 201);
  assert.equal((await world.client().post("/api/auth/student-activate", { ...base, code: rs.data.code, password: "school-reset-pass-1" })).data.reset, true);
  assert.equal((await world.client().post("/api/auth/student-login", { ...base, password: "school-reset-pass-1" })).status, 200);
  assert.equal((await world.client().post("/api/auth/student-activate", { ...base, code: rs.data.code, password: "yet-another-pass-1" })).status, 400, "reset code is single use");
});
