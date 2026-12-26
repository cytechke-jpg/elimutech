import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorld } from "./support/harness";

const world = await createWorld();
after(() => world.close());
const text = (buf: Buffer) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pdf-")), "r.pdf"); fs.writeFileSync(f, buf); return execFileSync("pdftotext", ["-layout", f, "-"]).toString(); };

test("server PDF report form: same data as the screen, missing results never become zero, no other learner, switches and access respected", async () => {
  const w = await world.school("pdf"); await w.admin.put(`/api/schools/${w.sid}/settings`, { learner_access: true });
  const g = await world.guardian(w, w.learners[0].id, "pdf@family.test"), g2 = await world.guardian(w, w.learners[1].id, "pdf2@family.test");
  await w.admin.post(`/api/schools/${w.sid}/grading-schemes`, { name: "Eight", preset: "eight_level_reported" });
  const mk = async (title: string) => (await w.teacher.post(`/api/schools/${w.sid}/exams`, { term_id: w.term, stream_id: w.stream, learning_area_id: w.area("MATH"), title, kind: "cat", exam_date: "2026-09-10", out_of: 50 })).data.id;
  const e1 = await mk("CAT 1"), e2 = await mk("CAT 2"), [a, b] = w.learners;
  await w.teacher.put(`/api/schools/${w.sid}/exams/${e1}/marks`, { rows: [{ learner_id: a.id, state: "scored", score: 40 }, { learner_id: b.id, state: "scored", score: 20 }] });
  await w.teacher.put(`/api/schools/${w.sid}/exams/${e2}/marks`, { rows: [{ learner_id: a.id, state: "absent" }, { learner_id: b.id, state: "scored", score: 45 }] });
  await w.teacher.post(`/api/schools/${w.sid}/exams/${e1}/publish`); await w.teacher.post(`/api/schools/${w.sid}/exams/${e2}/publish`);
  const res = await g.client.raw("GET", `/api/parent/children/${a.id}/report-form.pdf`);
  assert.equal(res.status, 200); assert.equal(res.headers.get("content-type"), "application/pdf"); assert.equal(res.headers.get("cache-control"), "no-store");
  const buf = Buffer.from(await res.arrayBuffer()); assert.equal(buf.subarray(0, 4).toString(), "%PDF");
  const t = text(buf).replace(/\s+/g, " "); assert.match(t, /Amani Synthetic/); assert.match(t, /80/); assert.match(t, /absent/i); assert.match(t, /not a national \(KNEC\) assessment/); assert.doesNotMatch(t, /Baraka/);
  assert.equal((await g2.client.raw("GET", `/api/parent/children/${a.id}/report-form.pdf`)).status, 404, "another family cannot fetch it");
  assert.equal((await w.teacher.raw("GET", `/api/schools/${w.sid}/learners/${a.id}/report-form.pdf`)).status, 200, "teacher of the class can");
  await w.admin.put(`/api/schools/${w.sid}/features`, { changes: [{ audience: "parent", module: "exams", enabled: false }] });
  assert.equal((await g.client.raw("GET", `/api/parent/children/${a.id}/report-form.pdf`)).status, 403, "switched-off module blocks the PDF too");
});
