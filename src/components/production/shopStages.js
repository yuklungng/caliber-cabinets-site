// Pure helpers for the Shop view: the step boxes grouped into the stations of the shop floor, in the order a cabinet
// goes through them, which step may be ticked next, and where each job is on that line. Read-only.
//
// Stations were agreed with Mike on 2026-11-20 and their steps on 2026-12-22: Paperwork, Cut, Build, Finish, Assemble,
// Install. Ten of the steps are boxes on the Production Status sheet. "Edge Band Ordered" is an ordering note, not a
// shop step: ordering gets its own view, so it is left off the shop floor (the office Jobs view still shows it).
// SHOP_ONLY_STEPS are not on the sheet and exist only as ticks made here; keep the list the same as SHOP_ONLY_STEPS in
// api/_lib/productionJobs.js (the shop test compares them). The final 5% is collected after the punch list.

export const NO_FACE_FRAMES = 'Face Frames N/A';
export const SHOP_ONLY_STEPS = [
  'Materials Checked', 'CNC', NO_FACE_FRAMES, 'Doors Test Fitted', 'Crown and Fillers', 'Quality Check', 'Subtop Cut',
  'Loaded', 'Delivered', 'Installed', 'Punch list done',
];
export const ORDERING_STEPS = ['Edge Band Ordered'];

// A step opens when every station before it is done and the steps listed above it in its own station are done.
//   free: true   can be ticked in any order within its station
//   last: true   waits for every step above it, the free ones included
//   na: '…'      the tick that means "this job has none of these"; it counts as the step being done
//   passed: true if it was never ticked but a step that comes after it was, it counts as done. For the steps the sheet
//                does not have, so jobs already on the floor stay where they are; and for face frames, which most jobs
//                do not have and the sheet has no way to say so.
export const STATIONS = [
  { key: 'paperwork', label: 'Paperwork', short: 'Paperwork', detail: 'Job folder in the shop, sheet goods in stock', steps: [
    { name: 'Paperwork In Shop' },
    { name: 'Materials Checked', label: 'Materials checked', passed: true },
  ] },
  { key: 'cut', label: 'Cut', short: 'Cut', detail: 'Cut, edge band, then CNC for the holes', steps: [
    { name: 'Body Cut', label: 'Body cut' },
    { name: 'Edge banded', label: 'Edge banded' },
    { name: 'CNC', passed: true },
  ] },
  { key: 'build', label: 'Build', short: 'Build', detail: 'Face frames, boxes, then guides, hinges and doors test-fitted', steps: [
    { name: 'Frames Built', label: 'Face frames built', na: NO_FACE_FRAMES, passed: true },
    { name: 'Boxes Built', label: 'Boxes built' },
    { name: 'Doors Test Fitted', label: 'Doors and drawers test-fitted', passed: true },
    { name: 'Crown and Fillers', label: 'Crown and fillers made', free: true, passed: true },
  ] },
  { key: 'finish', label: 'Finish', short: 'Finish', detail: 'Sand, then paint or stain', steps: [
    { name: 'Doors and Drawers Sanded', label: 'Doors and drawers sanded' },
    { name: 'Sealer / Primer', label: 'Sealer / primer' },
    { name: 'Final Coat', label: 'Final coat' },
  ] },
  { key: 'assemble', label: 'Assemble', short: 'Assemble', detail: 'Clean hinges in, doors and fronts back on, check, subtop last', steps: [
    { name: 'Doors Hinged', label: 'Doors rehung', free: true },
    { name: 'Hardware Installed', label: 'Hardware installed', free: true },
    { name: 'Quality Check', label: 'Quality check', last: true, passed: true },
    { name: 'Subtop Cut', label: 'Subtop cut', last: true, passed: true },
  ] },
  { key: 'out', label: 'Install', short: 'Install', detail: 'Load, deliver, install, punch list', steps: [
    { name: 'Loaded', passed: true },
    { name: 'Delivered' },
    { name: 'Installed' },
    { name: 'Punch list done' },
  ] },
];

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Days between two ISO dates (b - a). */
const daysBetween = (a, b) => {
  const ms = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((ms(b) - ms(a)) / 86400000);
};

/** True when step b (at station bs, position bi) has to wait for step a (at station as, position ai). */
const waitsFor = (b, a) => a.si < b.si || (a.si === b.si && a.i < b.i && (b.def.last || (!a.def.free && !b.def.free)));

/**
 * Each station for one job: { key, label, short, detail, state: 'done' | 'now' | 'todo', steps }, plus `current` (the key
 * of the first station not done, or null when everything is done) and `other` (step boxes on the sheet that fit no
 * station, so a renamed column still shows up).
 * Each step: { name, label, done, passed, na, locked, canUndo, waitingFor }
 *   passed      counted as done because a later step is ticked, not because anyone ticked it
 *   na          null, or { name, on } for a step that can be marked "not applicable"
 *   locked      not done, and a step before it is not done either; waitingFor is that step's label
 *   canUndo     ticked, and nothing after it is ticked yet
 */
export function jobStations(job) {
  const byName = new Map(Object.entries(job?.steps ?? {}).map(([k, v]) => [norm(k), { name: k, done: v === true }]));
  const used = new Set(ORDERING_STEPS.map(norm));
  const all = STATIONS.flatMap((s, si) => s.steps.map((def, i) => {
    const hit = byName.get(norm(def.name));
    if (!hit) return null;
    used.add(norm(def.name));
    const naHit = def.na ? byName.get(norm(def.na)) : null;
    if (naHit) used.add(norm(def.na));
    const na = naHit ? { name: naHit.name, on: naHit.done } : null;
    return { si, i, def, name: hit.name, na, ticked: hit.done || !!na?.on };
  })).filter(Boolean);
  for (const a of all) a.passed = !a.ticked && !!a.def.passed && all.some((b) => b.ticked && waitsFor(b, a));
  for (const a of all) a.done = a.ticked || a.passed;

  const out = STATIONS.map((s, si) => {
    const list = all.filter((a) => a.si === si);
    const steps = list.map((b) => {
      const before = b.done ? null : all.find((a) => !a.done && waitsFor(b, a));
      return {
        name: b.name, label: b.def.label ?? b.def.name, done: b.done, passed: b.passed, na: b.na,
        locked: !!before, waitingFor: before ? before.def.label ?? before.def.name : null,
        canUndo: b.ticked && !all.some((x) => x.ticked && waitsFor(x, b)),
      };
    });
    let done = list.length > 0 && list.every((p) => p.done);
    if (s.key === 'out' && !done) {
      // Jobs from before the Install ticks existed count as installed when the sheet marks every install completed.
      const installs = job?.installs ?? [];
      done = installs.length > 0 && installs.every((e) => e.completed);
    }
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

/** Every real date on a job (schedule, paint, doors, hardware). */
function jobDates(job) {
  return [
    ...(job.installs ?? []).flatMap((e) => [e.installOn, e.deliveryOn]),
    job.paintArrives?.on, job.doorsArrive?.on,
    ...(job.hardware ?? []).flatMap((o) => [o.orderedOn, o.receivedOn]),
  ].filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
}

/**
 * Jobs still in the shop: not installed and completed, and with some date within `recentDays` before today or any
 * date after it. Old rows the sheet never closed out (no date in months) are left off the shop floor.
 */
export function activeJobs(jobs, today, recentDays = 120) {
  return (jobs ?? []).filter((j) => {
    const { current } = jobStations(j);
    if (current === null) return false;
    return jobDates(j).some((d) => daysBetween(d, today) <= recentDays);
  });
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

const OVERDUE_DAYS = 14;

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

/**
 * Jobs in the order the shop should finish them: nearest install (or delivery) first, up to two weeks overdue included;
 * then jobs with no date; then jobs whose date is long past and was never closed out. Ties keep the order given.
 */
export function byInstallDate(jobs, today) {
  const key = (j) => {
    const on = nextVisit(j, today)?.on;
    if (!on) return '1';
    return daysBetween(on, today) > OVERDUE_DAYS ? '2' : `0${on}`;
  };
  return jobs.map((j) => [key(j), j]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([, j]) => j);
}
