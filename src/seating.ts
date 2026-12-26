// Exam seating, invigilation and duty-roster planning. Pure functions (no database) so every rule is unit-testable.
// Hard rules: a room holds one paper at a time and never more learners than its capacity; a teacher invigilates at most one
// room at a time; every learner gets exactly one seat. Soft rules: invigilators are shared out evenly, and a teacher avoids
// invigilating the subject they teach that class. Anything that cannot be satisfied is returned as a conflict, never hidden.

export type Paper = { id: string; title: string; date: string; start: string; end: string; streamName: string; areaId: string; streamId: string; learners: { id: string; adm: string }[] };
export type Room = { id: string; name: string; capacity: number };
export type Tch = { id: string; name: string };
export type Plan = {
  seats: { paper: string; learner: string; room: string; seat: number }[];
  invigilators: { paper: string; room: string; teacher: string }[];
  conflicts: { paper: string; detail: string }[];
  load: Record<string, number>;
};
const overlap = (a: Paper, b: Paper) => a.date === b.date && a.start < b.end && b.start < a.end;

export function planSeating(papers: Paper[], rooms: Room[], teachers: Tch[], opts: { teachesSubject: (teacher: string, streamId: string, areaId: string) => boolean; perRoom?: (seats: number) => number }): Plan {
  const plan: Plan = { seats: [], invigilators: [], conflicts: [], load: Object.fromEntries(teachers.map((t) => [t.id, 0])) };
  const need = opts.perRoom ?? ((n) => (n > 40 ? 2 : 1));
  const placed: { paper: Paper; room: string }[] = [];
  const invig: { paper: Paper; teacher: string }[] = [];
  for (const p of [...papers].sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start) || b.learners.length - a.learners.length)) {
    const busyRooms = new Set(placed.filter((x) => overlap(x.paper, p)).map((x) => x.room));
    const free = rooms.filter((r) => !busyRooms.has(r.id)).sort((a, b) => b.capacity - a.capacity);
    const learners = [...p.learners].sort((a, b) => a.adm.localeCompare(b.adm, undefined, { numeric: true }));
    let i = 0; const used: { room: Room; n: number }[] = [];
    for (const r of free) { if (i >= learners.length) break; const n = Math.min(r.capacity, learners.length - i); used.push({ room: r, n }); i += n; }
    if (i < learners.length) { plan.conflicts.push({ paper: p.title, detail: `${p.streamName} ${p.title}: ${learners.length - i} learner(s) have no seat — the free rooms at that time hold ${free.reduce((s, r) => s + r.capacity, 0)} but ${learners.length} are needed.` }); continue; }
    let k = 0;
    for (const u of used) {
      placed.push({ paper: p, room: u.room.id });
      for (let s = 1; s <= u.n; s++) plan.seats.push({ paper: p.id, learner: learners[k++].id, room: u.room.id, seat: s });
      for (let j = 0; j < need(u.n); j++) {
        const busy = new Set(invig.filter((x) => overlap(x.paper, p)).map((x) => x.teacher));
        const taken = new Set(plan.invigilators.filter((x) => x.paper === p.id).map((x) => x.teacher));
        const ok = teachers.filter((t) => !busy.has(t.id) && !taken.has(t.id));
        const pick = (list: Tch[]) => list.sort((a, b) => plan.load[a.id] - plan.load[b.id] || a.name.localeCompare(b.name))[0];
        const t = pick(ok.filter((x) => !opts.teachesSubject(x.id, p.streamId, p.areaId))) ?? pick(ok);
        if (!t) { plan.conflicts.push({ paper: p.title, detail: `${p.streamName} ${p.title}: no free teacher to invigilate ${u.room.name}.` }); continue; }
        if (opts.teachesSubject(t.id, p.streamId, p.areaId)) plan.conflicts.push({ paper: p.title, detail: `${t.name} teaches this subject to ${p.streamName} but was the only teacher free for ${u.room.name}.` });
        invig.push({ paper: p, teacher: t.id }); plan.invigilators.push({ paper: p.id, room: u.room.id, teacher: t.id }); plan.load[t.id]++;
      }
    }
  }
  return plan;
}

/** Re-checks a saved plan against the hard rules. Returns plain-language problems; empty means the plan is sound. */
export function checkPlan(papers: Paper[], rooms: Room[], seats: Plan["seats"], inv: Plan["invigilators"]) {
  const out: string[] = [], byId = new Map(papers.map((p) => [p.id, p])), cap = new Map(rooms.map((r) => [r.id, r]));
  const perRoom = new Map<string, number>(); const perPaper = new Map<string, Set<string>>();
  for (const s of seats) { perRoom.set(`${s.paper}|${s.room}`, (perRoom.get(`${s.paper}|${s.room}`) || 0) + 1); (perPaper.get(s.paper) ?? perPaper.set(s.paper, new Set()).get(s.paper)!).add(s.learner); }
  for (const [k, n] of perRoom) { const [pid, rid] = k.split("|"); if (n > (cap.get(rid)?.capacity ?? 0)) out.push(`${byId.get(pid)?.title}: ${cap.get(rid)?.name} has ${n} seats used but holds ${cap.get(rid)?.capacity}.`); }
  const roomUse = [...new Set(seats.map((s) => `${s.paper}|${s.room}`))].map((k) => ({ p: byId.get(k.split("|")[0])!, r: k.split("|")[1] }));
  for (let i = 0; i < roomUse.length; i++) for (let j = i + 1; j < roomUse.length; j++) if (roomUse[i].r === roomUse[j].r && roomUse[i].p.id !== roomUse[j].p.id && overlap(roomUse[i].p, roomUse[j].p)) out.push(`${cap.get(roomUse[i].r)?.name} is used by two papers at the same time (${roomUse[i].p.title} and ${roomUse[j].p.title}).`);
  for (let i = 0; i < inv.length; i++) for (let j = i + 1; j < inv.length; j++) if (inv[i].teacher === inv[j].teacher && inv[i].paper !== inv[j].paper && overlap(byId.get(inv[i].paper)!, byId.get(inv[j].paper)!)) out.push(`A teacher is invigilating two papers at the same time (${byId.get(inv[i].paper)?.title} and ${byId.get(inv[j].paper)?.title}).`);
  for (const p of papers) if ((perPaper.get(p.id)?.size ?? 0) !== p.learners.length) out.push(`${p.streamName} ${p.title}: ${(perPaper.get(p.id)?.size ?? 0)} of ${p.learners.length} learners have a seat.`);
  return out;
}

/** Fair duty roster: weekdays only, one teacher per duty per day, nobody twice on the same day, least-loaded first. */
export function planDuty(dates: string[], duties: string[], teachers: Tch[], existing: { date: string; duty: string; teacher: string }[] = []) {
  const count: Record<string, number> = Object.fromEntries(teachers.map((t) => [t.id, 0]));
  for (const e of existing) if (e.teacher in count) count[e.teacher]++;
  const out: { date: string; duty: string; teacher: string }[] = [], conflicts: string[] = [];
  for (const date of dates) {
    const dow = new Date(date + "T00:00:00Z").getUTCDay(); if (dow === 0 || dow === 6) continue;
    const today = new Set(existing.filter((e) => e.date === date).map((e) => e.teacher));
    for (const duty of duties) {
      if (existing.some((e) => e.date === date && e.duty === duty)) continue;
      const t = teachers.filter((x) => !today.has(x.id)).sort((a, b) => count[a.id] - count[b.id] || a.name.localeCompare(b.name))[0];
      if (!t) { conflicts.push(`${date} ${duty}: every teacher already has a duty that day.`); continue; }
      today.add(t.id); count[t.id]++; out.push({ date, duty, teacher: t.id });
    }
  }
  return { assignments: out, conflicts, load: count };
}
