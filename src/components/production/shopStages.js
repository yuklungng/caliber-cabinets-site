// Pure helpers for the Shop view: the step boxes grouped into the stations of the shop floor, in the order a cabinet
// goes through them, which step may be ticked next, and where each job is on that line. Read-only.
//
// Stations were agreed with Mike on 2026-11-20 and their steps on 2026-12-22: Paperwork, Cut, Build, Finish, Assemble,
// Install. Ten of the steps are boxes on the Production Status sheet. "Edge Band Ordered" is an ordering note, not a
// shop step: ordering gets its own view, so it is left off the shop floor (the office Jobs view still shows it).
// SHOP_ONLY_STEPS are not on the sheet and exist only as ticks made here; keep the list the same as SHOP_ONLY_STEPS in
// api/_lib/productionJobs.js (the shop test compares them). The final 5% is collected after the punch list.

export const NO_FACE_FRAMES = 'Face Frames N/A';
export const NO_CROWN = 'Crown and Fillers N/A';
export const SHOP_ONLY_STEPS = [
  'Materials Checked', 'CNC', NO_FACE_FRAMES, 'Doors Test Fitted', 'Crown and Fillers', NO_CROWN, 'Quality Check', 'Subtop Cut',
  'Loaded', 'Delivered', 'Installed', 'Punch list done',
];
export const ORDERING_STEPS = ['Edge Band Ordered'];

// A step opens when every station before it is done and the steps listed above it in its own station are done.
//   free: true   can be ticked in any order within its station
//   last: true   waits for every step above it, the free ones included
//   float: { from, before }   work that runs beside the line: it opens once the stations before `from` are done, holds up
//                nothing until the step `before`, and does not keep the job at its station (crown and fillers, which get
//                forgotten; so the reminder comes before loading, not before sanding)
//   skips: […]   earlier steps this one does not wait for; ticking it counts them as done
//   na: '…'      the tick that means "this job has none of these"; it counts as the step being done
//   order: '…'   the order line (see orderState) that says the same thing: once it is here, or not needed, the step is done
//   passed: true if it was never ticked but a step that comes after it was (not a float one), it counts as done. For the steps the sheet
//                does not have, so jobs already on the floor stay where they are; and for face frames, which most jobs
//                do not have and the sheet has no way to say so.
export const STATIONS = [
  { key: 'paperwork', label: 'Paperwork', short: 'Paperwork', detail: 'Job folder in the shop, sheet goods in stock', steps: [
    { name: 'Paperwork In Shop', label: 'Folder here' },
    { name: 'Materials Checked', label: 'Wood here', passed: true, order: 'materials' },
  ] },
  { key: 'cut', label: 'Cut', short: 'Cut', detail: 'Cut, edge band, then CNC for the holes', steps: [
    { name: 'Body Cut', label: 'Cut' },
    { name: 'Edge banded', label: 'Edge band' },
    { name: 'CNC', passed: true },
  ] },
  { key: 'build', label: 'Build', short: 'Build', detail: 'Face frames, boxes, then guides, hinges and doors test-fitted', steps: [
    { name: 'Frames Built', label: 'Face frames', na: NO_FACE_FRAMES, passed: true },
    { name: 'Boxes Built', label: 'Boxes' },
    { name: 'Doors Test Fitted', label: 'Doors fit', passed: true },
    { name: 'Crown and Fillers', label: 'Crown and fillers', na: NO_CROWN, float: { from: 'build', before: 'Loaded' }, passed: true },
  ] },
  { key: 'finish', label: 'Finish', short: 'Finish', detail: 'Sand, then paint or stain', steps: [
    { name: 'Doors and Drawers Sanded', label: 'Sand doors' },
    { name: 'Sealer / Primer', label: 'Primer' },
    { name: 'Final Coat', label: 'Final coat' },
  ] },
  { key: 'assemble', label: 'Assemble', short: 'Assemble', detail: 'Clean hinges in, doors and fronts back on, check, subtop last', steps: [
    { name: 'Doors Hinged', label: 'Doors on', free: true },
    { name: 'Hardware Installed', label: 'Drawer fronts on', free: true },
    { name: 'Quality Check', label: 'Check', last: true, passed: true },
    { name: 'Subtop Cut', label: 'Subtop', last: true, passed: true },
  ] },
  { key: 'out', label: 'Install', short: 'Install', detail: 'Load, deliver, install, punch list', steps: [
    { name: 'Loaded', passed: true },
    { name: 'Delivered', passed: true },
    { name: 'Installed', skips: ['Delivered'] },
    { name: 'Punch list done', label: 'Punch list' },
  ] },
];

export const ORDER_KINDS = ['materials', 'hardware', 'doors'];

/**
 * Where one order line of a job stands: 'none' (this job needs none), 'here', 'short' (something is missing, whether the rest came or not),
 * 'late' (the expected day has passed), 'coming' or 'unordered'. A date from the sheet is never called late: the sheet has no
 * box for "it came".
 */
export function orderState(line, today) {
  if (line.notNeeded) return 'none';
  if (line.shortNote && !line.shortArrivedOn) return 'short';
  if (line.here) return 'here';
  if (line.dueOn && line.dueOn < today && !line.fromSheet && !line.dueFromSheet) return 'late';
  return line.dueOn || line.dueText || line.orderedOn || line.ordered ? 'coming' : 'unordered';
}
const orderIn = (job, kind) => (job?.orders ?? []).some((o) => o.kind === kind && !o.fromSheet && ['here', 'none'].includes(orderState(o, '')));

/** What a screen shows of an order line coming in, sent along with a tap: the server refuses a tap on something older. */
export const orderSeen = (line) => (line.notNeeded ? 'none' : line.shortNote && !line.shortArrivedOn ? `short: ${line.shortNote}` : line.here ? 'here' : 'not here');

export const WOOD = 'Materials Checked';
/**
 * The job's order lines as the screens show them. "Wood here" and the materials line say the same thing: ticking the step makes the line
 * here (byTick), as a line that is here counts as the step (jobStations).
 */
export const orderLines = (job) => (job?.orders ?? []).map((o) => (o.kind === 'materials' && !o.here && !o.notNeeded && job.steps?.[WOOD] === true
  ? { ...o, here: true, byTick: true, fromSheet: false } : o));

/** The woods the touchscreen offers when some are missing (from the shop's own notes); anything else is typed. */
export const WOODS = ['Maple', 'Walnut', 'White oak', 'Cherry', 'Alder', 'Plywood', 'MDF', 'Melamine'];
/** "4 sheets Walnut, blue tape" as { counts: { Walnut: 4 }, other: 'blue tape' }, and back. */
export function readShort(note) {
  const counts = {};
  const other = [];
  for (const part of String(note ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\d{1,2}) sheets? (.+)$/i.exec(part);
    const wood = m && Number(m[1]) > 0 && WOODS.find((w) => w.toLowerCase() === m[2].toLowerCase());
    if (wood && !counts[wood]) counts[wood] = Number(m[1]); else other.push(part);
  }
  return { counts, other: other.join(', ') };
}
export const writeShort = ({ counts, other }) => [
  ...WOODS.filter((w) => counts[w] > 0).map((w) => `${counts[w]} ${counts[w] === 1 ? 'sheet' : 'sheets'} ${w}`), String(other ?? '').trim(),
].filter(Boolean).join(', ');

/** How many things on the job's punch list are still to do. */
export const openPunch = (job) => (job?.punch ?? []).filter((i) => !i.done).length;
const PUNCH_DONE = 'Punch list done';

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

const OVERDUE_DAYS = 14;

/** Days between two ISO dates (b - a). */
const daysBetween = (a, b) => {
  const ms = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((ms(b) - ms(a)) / 86400000);
};

const stationIndex = (key) => STATIONS.findIndex((s) => s.key === key);
const stepPlace = (name) => {
  const si = STATIONS.findIndex((s) => s.steps.some((d) => d.name === name));
  return { si, i: STATIONS[si].steps.findIndex((d) => d.name === name) };
};

/** True when step b (at station bs, position bi) has to wait for step a (at station as, position ai). */
const waitsFor = (b, a) => {
  if (a === b || b.def.skips?.includes(a.def.name)) return false;
  if (b.def.float) return a.si < stationIndex(b.def.float.from);
  if (a.def.float) { const gate = stepPlace(a.def.float.before); return b.si > gate.si || (b.si === gate.si && b.i >= gate.i); }
  return a.si < b.si || (a.si === b.si && a.i < b.i && (b.def.last || (!a.def.free && !b.def.free)));
};

/** True when b being ticked shows that a is behind it: a cannot be undone, and may count as done. */
const comesAfter = (b, a) => waitsFor(b, a) || Boolean(b.def.skips?.includes(a.def.name));

/**
 * Each station for one job: { key, label, short, detail, state: 'done' | 'now' | 'todo', steps }, plus `current` (the key
 * of the first station not done, or null when everything is done) and `other` (step boxes on the sheet that fit no
 * station, so a renamed column still shows up).
 * Each step: { name, label, done, passed, na, locked, canUndo, waitingFor }
 *   passed      counted as done because a later step is ticked, not because anyone ticked it
 *   na          null, or { name, on } for a step that can be marked "not applicable"
 *   locked      not done, and a step before it is not done either; waitingFor is that step's label
 *               (waitingAt is its station and waitingName its name on the sheet)
 *   canUndo     ticked, and nothing after it is ticked yet; undoFirst is the last such later step
 *   float       runs beside the line (see above)
 */
export function jobStations(job) {
  const byName = new Map(Object.entries(job?.steps ?? {}).map(([k, v]) => [norm(k), { name: k, done: v === true }]));
  const used = new Set(ORDERING_STEPS.map(norm));
  const punchLeft = openPunch(job);
  const visit = Boolean(job?.visit); // a return visit that is not done yet
  const left = punchLeft > 0 || visit;
  const back = visit || (job?.punch ?? []).length > 0;
  // Jobs from before the Install ticks existed count as installed when the sheet marks every install completed.
  const installs = job?.installs ?? [];
  // So does an old job someone goes back to: finished here, or above the sheet's "JOBS IN THE SHOP" heading, where the boxes
  // were often left open. A job in the shop (stage 'shop', or below the heading) stays where its boxes say it is.
  const old = job?.stage === 'finished' || (!job?.stage && job?.inShop === false);
  const installed = (installs.length > 0 && installs.every((e) => e.completed)) || (old && back);
  const all = STATIONS.flatMap((s, si) => s.steps.map((def, i) => {
    const hit = byName.get(norm(def.name));
    if (!hit) return null;
    used.add(norm(def.name));
    const naHit = def.na ? byName.get(norm(def.na)) : null;
    if (naHit) used.add(norm(def.na));
    const na = naHit ? { name: naHit.name, on: naHit.done } : null;
    return { si, i, def, name: hit.name, na, ticked: (hit.done || !!na?.on) && !(def.name === PUNCH_DONE && left) };
  })).filter(Boolean);
  for (const a of all) {
    a.passed = !a.ticked && ((!!a.def.passed && all.some((b) => b.ticked && !b.def.float && comesAfter(b, a))) || (!!a.def.order && orderIn(job, a.def.order))
      // Called back to a job that was already installed: only its punch list is left.
      || (installed && back && (!left || a.def.name !== PUNCH_DONE)));
  }
  for (const a of all) a.done = a.ticked || a.passed;
  const tickedAt = (a) => job?.stepTicks?.[a.na?.on ? a.na.name : a.name]?.at ?? null;
  // The later step that holds an undo back. One ticked before this step was (a forgotten step filled in afterwards) does
  // not, so a wrong tap there can be taken back too.
  const heldBy = (b) => all.filter((x) => x.ticked && comesAfter(x, b) && !(tickedAt(b) && (!tickedAt(x) || tickedAt(x) < tickedAt(b)))).pop() ?? null;

  const out = STATIONS.map((s, si) => {
    const list = all.filter((a) => a.si === si);
    const steps = list.map((b) => {
      const before = b.done ? null : all.find((a) => !a.done && waitsFor(b, a));
      const list = !before && !b.done && b.def.name === PUNCH_DONE && left; // every item and return visit comes first
      const undoFirst = b.done ? heldBy(b) : null;
      return {
        name: b.name, label: b.def.label ?? b.def.name, done: b.done, passed: b.passed, na: b.na,
        locked: !!before || list, waitingFor: before ? before.def.label ?? before.def.name : list ? (punchLeft ? `${punchLeft} on the list` : 'Return visit') : null,
        waitingAt: before ? STATIONS[before.si].key : list ? s.key : null, waitingName: before?.name ?? (list ? b.name : null),
        canUndo: b.ticked && !undoFirst,
        undoFirst: undoFirst ? { name: undoFirst.name, label: undoFirst.def.label ?? undoFirst.def.name, at: STATIONS[undoFirst.si].key } : null,
        float: Boolean(b.def.float),
      };
    });
    const line = list.filter((p) => !p.def.float);
    // A station with no boxes at all (blank cells on the sheet) cannot hold a job up.
    let done = (line.length > 0 || (si > 0 && s.key !== 'out')) && line.every((p) => p.done);
    if (s.key === 'out' && !done) done = installed && !left;
    return { key: s.key, label: s.label, short: s.short, detail: s.detail ?? null, steps, done };
  });
  // The shop often leaves step boxes unticked, so a job whose installs are all marked completed is finished
  // whatever its boxes say.
  if (out[out.length - 1].done) for (const s of out) s.done = true;
  const firstOpen = out.findIndex((s) => !s.done);
  const stations = out.map(({ done, ...s }, i) => ({ ...s, state: done ? 'done' : i === firstOpen ? 'now' : 'todo' }));
  const other = [...byName.entries()].filter(([k]) => !used.has(k)).map(([, v]) => v);
  return { stations, current: firstOpen === -1 ? null : out[firstOpen].key, other };
}

/**
 * Why a step may not be set to `done` now, or null when it may. `job` needs its merged `steps` and `stepTicks`. The server asks
 * this too, so two screens open at once cannot tick out of order. Steps that belong to no station are always allowed.
 */
export function stepBlocked(job, name, done) {
  if ((job.steps?.[name] === true) === done) return null;
  const all = jobStations(job).stations.flatMap((s) => s.steps);
  const st = all.find((x) => x.name === name || x.na?.name === name);
  if (!st) return null;
  if (done) return st.locked ? `Waiting for: ${st.waitingFor}` : null;
  return st.canUndo ? null : 'A later step is ticked. Undo that one first.';
}

/** The job after a tick was saved: `tick` is the server's answer to step-set. */
export function applyTick(job, step, tick) {
  const steps = { ...job.steps, [step]: tick.done };
  // cleared: the box is back to what the sheet says, so nothing ticked here remains for this step.
  const stepTicks = { ...(job.stepTicks ?? {}) };
  if (tick.cleared) delete stepTicks[step]; else stepTicks[step] = { by: tick.by, at: tick.at, done: tick.done };
  return {
    ...job, steps, stepTicks,
    // Counts the sheet's own boxes only, as the job list does.
    stepsDone: Object.entries(steps).filter(([k, v]) => v === true && !SHOP_ONLY_STEPS.includes(k)).length,
  };
}

/** Every real date on a job (schedule, paint, doors, hardware). */
function jobDates(job) {
  return [
    ...(job.installs ?? []).flatMap((e) => [e.installOn, e.deliveryOn]),
    job.paintArrives?.on, job.doorsArrive?.on,
    ...(job.hardware ?? []).flatMap((o) => [o.orderedOn, o.receivedOn]),
    ...Object.values(job.stepTicks ?? {}).map((t) => t?.at?.slice(0, 10)),
  ].filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
}

/**
 * The parts of a job's hardware with how many are here: [{ id, name, qty, need, came }]. need is 1 for a line without a
 * number: it came or it did not. Empty when they cannot be counted (lines not saved yet, or db/production/017 not there).
 * An order that is here has all of it and one that is not has none; in between, line.counted says it, when the shop counted.
 * A line added at the top of a sheet order moves every part to the next id, so a count follows its part by name when that is clear.
 */
export function hardwareParts(job, line = job.orders?.find((o) => o.kind === 'hardware')) {
  const all = (job.hardware ?? []).flatMap((o) => o.parts.map((p) => ({ p, o })));
  if (!job.canCount || !line || line.notNeeded || !all.length || all.some(({ p }) => !p.id)) return [];
  const own = new Map((line.counted?.parts ?? []).map((c) => [c.id, c]));
  const exact = (p) => own.get(p.id)?.name === p.name;
  const taken = new Set(all.filter(({ p }) => exact(p)).map(({ p }) => p.id));
  const lost = [...own.values()].filter((c) => !taken.has(c.id));
  const named = (p) => {
    const mine = lost.filter((c) => c.name === p.name);
    return mine.length === 1 && all.filter((x) => x.p.name === p.name && !taken.has(x.p.id)).length === 1 ? mine[0] : null;
  };
  const short = line.counted?.note && line.shortNote && !line.shortArrivedOn;
  return all.map(({ p, o }) => {
    const need = p.qty > 0 ? p.qty : 1;
    const came = (exact(p) ? own.get(p.id) : named(p))?.came;
    return { id: p.id, name: p.name, qty: p.qty, need, came: !line.here ? (hardwareReceived(o) && came !== 0 ? need : 0) : short ? Math.min(came ?? 0, need) : need };
  });
}
/** What the office wrote on a line, without what the count put before it. */
export const ownNote = ({ shortNote, counted }) => {
  const [note, said] = [shortNote ?? '', counted?.note];
  return said && (note === said || note.startsWith(`${said}; `)) ? note.slice(said.length + 2) : note;
};
/** What is missing, for the order line: "2 Sample hinge, Sample shelf". A long list ends in "and 3 more". */
export function missingParts(parts, max = 120) {
  const list = parts.filter((p) => p.came < p.need).map((p) => `${p.qty > 0 ? `${p.need - p.came} ` : ''}${p.name.replace(/\s+/g, ' ').trim()}`);
  let n = list.length;
  const say = () => [list.slice(0, n).join(', '), n < list.length && `${n ? 'and ' : ''}${list.length - n} ${n ? 'more' : list.length === 1 ? 'part' : 'parts'}`].filter(Boolean).join(' ');
  while (n && say().length > max) n -= 1;
  return say();
}

/** The job after an order line or a punch item was saved. */
export const applyOrder = (job, line) => ({ ...job, orders: (job.orders ?? []).map((o) => (o.kind === line.kind ? line : o)) });
export const applyItem = (job, item) => ({ ...job, punch: (job.punch ?? []).map((i) => (i.id === item.id ? { ...i, ...item } : i)) });

/**
 * Jobs still in the shop, never one that is installed and completed. The sheet says which: a job below its "JOBS IN THE
 * SHOP" heading (inShop true) counts, with or without a date; one above it (the office calls it finished)
 * only while it was ticked here in the last two weeks. On a sheet without the heading (inShop null), a job counts with any
 * date within `recentDays` before today or after it, so old rows never closed out are left off.
 * The stage set in the portal (stage 'ready', 'shop' or 'finished') goes ahead of all that, and a job with something
 * left on its punch list is always here.
 */
export function activeJobs(jobs, today, recentDays = 120) {
  return (jobs ?? []).filter((j) => {
    const { current } = jobStations(j);
    if (current === null || j.stage === 'ready' || j.gone) return false;
    if (openPunch(j) || (j.visit && j.punch?.length) || j.stage === 'shop') return true;
    if (j.stage === 'finished') return false;
    if (j.inShop === true) return true;
    if (j.inShop === false) {
      return Object.values(j.stepTicks ?? {}).some((t) => t?.at && daysBetween(t.at.slice(0, 10), today) <= OVERDUE_DAYS);
    }
    return jobDates(j).some((d) => daysBetween(d, today) <= recentDays);
  });
}

/** A job finished here in the last day: it stays on the touchscreen, so a wrong last tap can still be undone. */
export function justFinished(job, now = new Date()) {
  if (jobStations(job).current !== null) return false;
  const last = [...Object.values(job.stepTicks ?? {}), ...(job.punch ?? []).map((i) => ({ at: i.doneAt }))].map((t) => t?.at).filter(Boolean).sort().pop();
  return Boolean(last) && now - new Date(last) < 86400000;
}

/** How many of the given jobs are at each station: { paperwork: n, cut: n, … }. */
export function stationCounts(jobs) {
  const c = Object.fromEntries(STATIONS.map((s) => [s.key, 0]));
  for (const j of jobs) {
    const { current } = jobStations(j);
    if (current) c[current] += 1;
  }
  return c;
}

/**
 * The job's next delivery or install that is not completed: { kind, on, text } or null. With `today`, rows dated more
 * than two weeks ago are passed over when a later one exists: the sheet often leaves old rows open.
 */
export function nextVisit(job, today = null) {
  let first = null;
  for (const e of job?.installs ?? []) {
    if (e.completed) continue;
    const v = e.installOn || e.installText ? { kind: 'Install', on: e.installOn ?? null, text: e.installText ?? null }
      : e.deliveryOn || e.deliveryText ? { kind: 'Delivery', on: e.deliveryOn ?? null, text: e.deliveryText ?? null } : null;
    if (!v) continue;
    if (!today || (v.on && daysBetween(v.on, today) <= OVERDUE_DAYS)) return v;
    first ??= v;
  }
  return first;
}

export const READY_DAYS = 3; // Mike wants a job finished this many days before it leaves (2026-12-22)
export const STUCK_DAYS = 7;

/** The day a job has to be finished in the shop: READY_DAYS before it leaves, and the Friday before when that is a weekend. */
export function readyBy(leavesOn) {
  if (!leavesOn) return null;
  const d = new Date(`${leavesOn}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - READY_DAYS);
  d.setUTCDate(d.getUTCDate() - ({ 6: 1, 0: 2 }[d.getUTCDay()] ?? 0));
  return d.toISOString().slice(0, 10);
}
/** The same for a card: null once it is ready, has left, or its date has passed. due: dueInfo of the job. */
export const readyTarget = (job, due) => (due?.on && ['now', 'soon', 'ok'].includes(due.level) && !['Loaded', 'Delivered'].some((s) => job.steps?.[s] === true) ? readyBy(due.on) : null);

/**
 * How soon a job leaves the shop: { kind, on, days, level }, or null with no usable date. The delivery date counts until
 * "Delivered" is ticked, then the install date.
 *   level  'punch' (installed, only the punch list left) or 'ready' (everything before loading is done and the date has not
 *          passed): neither is a warning. 'old': the date passed over two weeks ago and the sheet never closed it, so the
 *          date itself is in doubt. Otherwise 'late' (the date has passed), 'now' (from the day it has to be ready, readyBy), 'soon' (the week before that), 'ok'
 */
export function dueInfo(job, today) {
  // Somebody is going back: the day of the return visit, when one is set.
  if ((openPunch(job) || job.visit) && jobStations(job).current === 'out' && jobStations(job).stations.at(-1).steps.some((s) => s.name === 'Installed' && s.done)) {
    const on = job.visit?.on ?? null;
    return { kind: 'Visit', on, days: on ? daysBetween(today, on) : null, level: 'punch' };
  }
  const delivered = job?.steps?.Delivered === true;
  const dates = (job?.installs ?? []).filter((e) => !e.completed).map((e) => (
    !delivered && e.deliveryOn ? { kind: 'Delivery', on: e.deliveryOn } : e.installOn ? { kind: 'Install', on: e.installOn } : null
  )).filter(Boolean).sort((a, b) => a.on.localeCompare(b.on));
  if (!dates.length) return null;
  const next = dates.find((d) => daysBetween(d.on, today) <= OVERDUE_DAYS);
  const days = daysBetween(today, (next ?? dates[dates.length - 1]).on);
  const { stations } = jobStations(job);
  const level = (job?.steps?.Installed === true) ? 'punch'
    : days >= 0 && stations.slice(0, -1).every((s) => s.state === 'done') && !stations.some((s) => s.steps.some((x) => x.float && !x.done)) ? 'ready' : null;
  return { ...(next ?? dates[dates.length - 1]), days, level: level ?? (!next ? 'old' : days < 0 ? 'late' : readyBy((next ?? dates[dates.length - 1]).on) <= today ? 'now' : days <= READY_DAYS + 7 ? 'soon' : 'ok') };
}

/** True when a hardware order has come in. Free text counts only when it says so ("back ordered" does not). */
export function hardwareReceived(o) {
  const text = `${o?.receivedText ?? ''} ${o?.status ?? ''}`;
  if (/partial|back.?order|missing|short|not |waiting/i.test(text)) return false;
  return Boolean(o?.receivedOn) || /\b(received|rec'?d|here|arrived)\b/i.test(text);
}

/**
 * What a job still needs to come in, for the stations that will need it: [{ kind: 'materials' | 'doors' | 'hardware' | 'paint' |
 * 'crown', on, state? }], `on` being the date it is expected (null when the sheet has none: was it ordered?). A warning, never a lock,
 * because the sheet's dates can be old. state is 'late' or 'short' (came with something missing). 'crown' is work that was skipped and is due before loading.
 */
export function jobNeeds(job, today) {
  const { stations, current } = jobStations(job);
  const coming = (d) => (d?.on ? d.on > today : !d?.text);
  const out = [];
  const at = (...keys) => keys.includes(current);
  const crown = () => { if (at('assemble', 'out') && stations.some((s) => s.steps.some((x) => x.float && !x.done))) out.push({ kind: 'crown', on: null }); };
  if (job.orders) {
    if (stations.at(-1).steps.some((s) => s.name === 'Installed' && s.done)) return out; // it is in: nothing to wait for
    for (const o of orderLines(job)) {
      const state = orderState(o, today);
      if (state === 'here' || state === 'none') continue;
      const wrong = !o.fromSheet && (state === 'late' || state === 'short'); // said by hand: shown wherever the job is
      if (wrong ? false : o.kind === 'materials' ? !at(...(o.fromSheet ? [] : ['paperwork', 'cut']), 'build', 'finish') : !at('cut', 'build')) continue;
      if (o.kind === 'materials' && !o.fromSheet && state === 'unordered' && !at('paperwork', 'cut')) continue; // it was cut, so it was there
      // The sheet only has the day something is expected; once that day is here it counts as come in, as before.
      if (o.fromSheet && o.kind !== 'hardware' && (o.dueOn ? o.dueOn <= today : o.dueText)) continue;
      out.push({ kind: o.fromSheet && o.kind === 'materials' ? 'paint' : o.kind, on: o.dueOn ?? null, ...(state === 'late' || state === 'short' ? { state } : {}) });
    }
    crown();
    return out;
  }
  if (current === 'cut' || current === 'build') {
    if (coming(job.doorsArrive)) out.push({ kind: 'doors', on: job.doorsArrive?.on ?? null });
    const hw = job.hardware ?? [];
    if (!hw.length || hw.some((o) => !hardwareReceived(o))) out.push({ kind: 'hardware', on: null });
  }
  if ((current === 'build' || current === 'finish') && coming(job.paintArrives)) out.push({ kind: 'paint', on: job.paintArrives?.on ?? null });
  crown();
  return out;
}

/** The station where jobs are piling up: the fullest of Cut to Assemble when it holds three or more, else null. */
export function trafficJam(counts) {
  const [key, n] = ['cut', 'build', 'finish', 'assemble'].map((k) => [k, counts[k] ?? 0]).reduce((a, b) => (b[1] > a[1] ? b : a));
  return n >= 3 ? key : null;
}

/**
 * Days since the last tick made here, when that is more than STUCK_DAYS and the job is on the floor (Cut to Assemble);
 * otherwise null. A job moved only on the sheet has no known time, so it is never called stuck.
 */
export function stuckDays(job, now = new Date()) {
  const { current } = jobStations(job);
  if (!current || current === 'paperwork' || current === 'out') return null;
  const [step, last] = Object.entries(job.stepTicks ?? {}).filter(([, t]) => t?.at).map(([k, t]) => [k, t.at]).sort((a, b) => a[1].localeCompare(b[1])).pop() ?? [];
  if (!last) return null;
  // A later step ticked on the sheet, with no time, means the job has moved since.
  const names = STATIONS.flatMap((s) => s.steps.map((d) => d.name));
  if (names.slice(names.indexOf(step) + 1).some((n) => job.steps?.[n] === true && !job.stepTicks?.[n])) return null;
  const days = Math.floor((now - new Date(last)) / 86400000);
  return days > STUCK_DAYS ? days : null;
}

/**
 * Jobs in the order the shop should finish them: the date they leave (dueInfo, the date the cards show) first, up to two weeks overdue included;
 * then jobs whose date is long past and was never closed out; then jobs with no date. Ties keep the order given.
 */
export function byInstallDate(jobs, today) {
  const key = (j) => {
    const due = dueInfo(j, today);
    if (!due?.on) return due ? '0' : '2'; // going back with no day set yet: at the top, so it is not forgotten
    return daysBetween(due.on, today) > OVERDUE_DAYS ? `1${due.on}` : `0${due.on}`;
  };
  return jobs.map((j) => [key(j), j]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([, j]) => j);
}
