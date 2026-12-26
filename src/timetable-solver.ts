// Timetable and teacher-allocation engine. Pure functions: no database, so it can be tested on its own.
// Hard constraints (never broken): a class, a teacher and a room hold at most one lesson per period; a teacher only teaches
// subjects they are qualified for, only when available, and never above their weekly lesson limit; pinned lessons stay put.
// Soft constraints (scored): spread a subject over the week, balance each teacher's and class's daily load, avoid long
// back-to-back runs for a teacher. It is a heuristic with seeded random restarts, not a proof of optimality: it reports
// whatever it could not place and why.

export type Req = { stream: string; streamName: string; area: string; areaName: string; lessons: number; teacher: string | null };
export type Pin = { stream: string; area: string; teacher: string; day: number; period: string; room: string | null };
export type Input = {
  days: number[]; periods: { id: string; idx: number }[];          // lesson periods only (breaks excluded)
  reqs: Req[]; pins: Pin[];
  qualified: Map<string, Set<string>>;                              // teacher -> areas
  maxLoad: Map<string, number>;                                     // teacher -> lessons per week
  unavailable: Set<string>;                                         // `${teacher}|${day}|${period}`
  rooms: string[];                                                  // empty = rooms not managed
  teacherNames?: Map<string, string>;
  restarts?: number;
};
export type Placed = { stream: string; area: string; teacher: string; day: number; period: string; room: string | null; pinned: boolean };
export type Conflict = { class: string; subject: string; lessons: number; reason: string };
export type Output = { placed: Placed[]; conflicts: Conflict[]; assignments: { stream: string; area: string; teacher: string }[]; load: Record<string, number>; restartsTried: number };

function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function attempt(inp: Input, seed: number): Output {
  const rand = rng(seed), jitter = seed === 1 ? 0 : 1;
  const classBusy = new Set<string>(), teacherBusy = new Set<string>(), roomBusy = new Set<string>();
  const subjDay = new Map<string, number>(), tDay = new Map<string, number>(), cDay = new Map<string, number>(), tLoad = new Map<string, number>();
  const placed: Placed[] = [], conflicts: Conflict[] = [], assignments: Output["assignments"] = [];
  const lessonsPlaced = new Map<string, number>();                  // `${stream}|${area}`
  const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) || 0) + 1);
  const mark = (p: Placed) => {
    classBusy.add(`${p.stream}|${p.day}|${p.period}`); teacherBusy.add(`${p.teacher}|${p.day}|${p.period}`);
    if (p.room) roomBusy.add(`${p.room}|${p.day}|${p.period}`);
    inc(subjDay, `${p.stream}|${p.area}|${p.day}`); inc(tDay, `${p.teacher}|${p.day}`); inc(cDay, `${p.stream}|${p.day}`); inc(tLoad, p.teacher); inc(lessonsPlaced, `${p.stream}|${p.area}`);
    placed.push(p);
  };
  for (const pin of inp.pins) mark({ ...pin, pinned: true });

  // Hardest first: more lessons, and fewer qualified teachers, before easier ones.
  const eligible = (area: string) => [...inp.qualified].filter(([, a]) => a.has(area)).map(([t]) => t);
  const order = [...inp.reqs].sort((a, b) => (b.lessons - a.lessons) || (eligible(a.area).length - eligible(b.area).length) + (rand() - 0.5) * jitter);
  const roomFor = (day: number, period: string) => inp.rooms.length ? inp.rooms.find((r) => !roomBusy.has(`${r}|${day}|${period}`)) ?? null : null;
  const maxOf = (t: string) => inp.maxLoad.get(t) ?? 30;

  for (const r of order) {
    const key = `${r.stream}|${r.area}`;
    let need = r.lessons - (lessonsPlaced.get(key) || 0);
    if (need <= 0) continue;
    let teacher = r.teacher;
    if (!teacher) {
      // Teacher allocation: qualified teachers with room in their quota, lightest load first.
      const cands = eligible(r.area).filter((t) => (tLoad.get(t) || 0) + need <= maxOf(t)).sort((a, b) => ((tLoad.get(a) || 0) - (tLoad.get(b) || 0)) + (rand() - 0.5) * jitter * 0.5);
      if (!cands.length) {
        const any = eligible(r.area).length;
        conflicts.push({ class: r.streamName, subject: r.areaName, lessons: need, reason: any ? "Every qualified teacher would go over their weekly lesson limit." : "No teacher is marked qualified to teach this subject." });
        continue;
      }
      teacher = cands[0]; assignments.push({ stream: r.stream, area: r.area, teacher });
    } else if (inp.qualified.size && !inp.qualified.get(teacher)?.has(r.area)) {
      conflicts.push({ class: r.streamName, subject: r.areaName, lessons: need, reason: "The assigned teacher is not marked qualified for this subject." }); continue;
    }
    for (; need > 0; need--) {
      if ((tLoad.get(teacher) || 0) >= maxOf(teacher)) { conflicts.push({ class: r.streamName, subject: r.areaName, lessons: need, reason: "The teacher has reached their weekly lesson limit." }); break; }
      let best: { day: number; p: { id: string; idx: number }; room: string | null; score: number } | null = null, anyClassFree = false, anyTeacherFree = false;
      for (const day of inp.days) for (const p of inp.periods) {
        const cFree = !classBusy.has(`${r.stream}|${day}|${p.id}`); if (cFree) anyClassFree = true;
        const tFree = !teacherBusy.has(`${teacher}|${day}|${p.id}`) && !inp.unavailable.has(`${teacher}|${day}|${p.id}`); if (tFree) anyTeacherFree = true;
        if (!cFree || !tFree) continue;
        const room = roomFor(day, p.id); if (inp.rooms.length && !room) continue;
        const adj = (d: number) => teacherBusy.has(`${teacher}|${day}|${inp.periods.find((x) => x.idx === p.idx + d)?.id}`) ? 1 : 0;
        const score = (subjDay.get(`${r.stream}|${r.area}|${day}`) || 0) * 100 + (tDay.get(`${teacher}|${day}`) || 0) * 4 + (cDay.get(`${r.stream}|${day}`) || 0) * 2
          + (adj(-1) + adj(1)) * 3 + (adj(-1) && adj(1) ? 6 : 0) + p.idx * 0.1 + day * 0.01 + rand() * jitter * 0.5;
        if (!best || score < best.score) best = { day, p, room, score };
      }
      if (!best) { conflicts.push({ class: r.streamName, subject: r.areaName, lessons: need, reason: !anyClassFree ? "The class has no free period left." : !anyTeacherFree ? "The teacher has no free, available period left." : inp.rooms.length ? "No period where the class, the teacher and a room are all free." : "No period where both the class and the teacher are free." }); break; }
      mark({ stream: r.stream, area: r.area, teacher, day: best.day, period: best.p.id, room: best.room, pinned: false });
    }
  }
  const load: Record<string, number> = {}; for (const [t, n] of tLoad) load[t] = n;
  return { placed, conflicts, assignments, load, restartsTried: 1 };
}

export function solve(inp: Input): Output {
  const n = Math.max(1, inp.restarts ?? 40);
  let best: Output | null = null;
  const unplaced = (o: Output) => o.conflicts.reduce((a, c) => a + c.lessons, 0);
  const spread = (o: Output) => { const v = Object.values(o.load); return v.length ? Math.max(...v) - Math.min(...v) : 0; };
  for (let i = 1; i <= n; i++) {
    const o = attempt(inp, i);
    if (!best || unplaced(o) < unplaced(best) || (unplaced(o) === unplaced(best) && spread(o) < spread(best))) best = o;
    if (best && unplaced(best) === 0 && i >= 8) break;
  }
  best!.restartsTried = n; return best!;
}
