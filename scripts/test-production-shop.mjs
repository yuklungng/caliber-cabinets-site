// Checks the Shop view station helpers. Run: node scripts/test-production-shop.mjs
import assert from 'node:assert/strict';
import { SHOP_ONLY_STEPS as API_STEPS, buildJobList, mergeStepTicks } from '../api/_lib/productionJobs.js';
import { SHOP_ONLY_STEPS, STATIONS, activeJobs, byInstallDate, jobStations, nextVisit, stationCounts } from '../src/components/production/shopStages.js';

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
};

const ALL = ['Paperwork In Shop', 'Body Cut', 'Edge Band Ordered', 'Edge banded', 'Boxes Built', 'Frames Built', 'Doors and Drawers Sanded', 'Sealer / Primer', 'Final Coat', 'Doors Hinged', 'Hardware Installed'];
const steps = (doneUpTo) => Object.fromEntries(ALL.map((k, i) => [k, i < doneUpTo]));

check('a new job sits at Paperwork', () => {
  const r = jobStations({ steps: steps(0), installs: [] });
  assert.equal(r.current, 'paperwork');
  assert.deepEqual(r.stations.map((s) => s.state), ['now', 'todo', 'todo', 'todo', 'todo', 'todo']);
});

check('Edge Band Ordered left unticked does not hold a job at Cut', () => {
  const s = { ...steps(11), 'Edge Band Ordered': false, 'Boxes Built': false, 'Frames Built': false };
  assert.equal(jobStations({ steps: s }).current, 'build');
});

check('all boxes ticked but not installed waits at Install; installed and completed is done', () => {
  assert.equal(jobStations({ steps: steps(11), installs: [{ installOn: '2026-11-20', completed: false }] }).current, 'out');
  assert.equal(jobStations({ steps: steps(11), installs: [{ installOn: '2026-11-20', completed: true }] }).current, null);
});

check('a completed install finishes the job even when its step boxes were never ticked', () => {
  const r = jobStations({ steps: steps(1), installs: [{ installOn: '2026-10-13', completed: true }] });
  assert.equal(r.current, null);
  assert.ok(r.stations.every((s) => s.state === 'done'));
});

check('a step box with an unknown name is kept as "other"', () => {
  const r = jobStations({ steps: { ...steps(1), 'Crown Molding': true } });
  assert.deepEqual(r.other.map((o) => o.name), ['Crown Molding']);
});

check('old unfinished rows with no recent date are left off the shop floor', () => {
  const today = '2026-11-17';
  const jobs = [
    { id: 1, steps: steps(3), installs: [{ installOn: '2026-12-02' }] },
    { id: 2, steps: steps(3), installs: [{ installOn: '2021-04-01' }] },
    { id: 3, steps: steps(11), installs: [{ installOn: '2026-11-10', completed: true }] },
    { id: 4, steps: mergeStepTicks(steps(5)).steps, installs: [], hardware: [{ orderedOn: '2026-10-01' }] },
  ];
  assert.deepEqual(activeJobs(jobs, today).map((j) => j.id), [1, 4]);
  const c = stationCounts(activeJobs(jobs, today));
  assert.equal(c.cut, 1);
  assert.equal(c.build, 1);
});

check('nextVisit skips completed rows and prefers the install date', () => {
  const j = { installs: [{ installOn: '2026-10-01', completed: true }, { deliveryOn: '2026-11-20', installOn: '2026-11-21' }] };
  assert.deepEqual(nextVisit(j), { kind: 'Install', on: '2026-11-21', text: null });
  assert.equal(nextVisit({ installs: [] }), null);
});

check('a tick made on the Shop view wins over the sheet box, and only for steps the sheet has', () => {
  const r = mergeStepTicks({ 'Body Cut': false, 'Final Coat': true }, [
    { step: 'Body Cut', done: true, ticked_by: 'A', ticked_at: '2026-11-17T10:00:00Z' },
    { step: 'Final Coat', done: false, ticked_by: 'B', ticked_at: '2026-11-17T11:00:00Z' },
    { step: 'Made Up', done: true, ticked_by: 'C', ticked_at: '2026-11-17T12:00:00Z' },
  ]);
  // The install steps are always there, unticked until ticked on the Shop view.
  assert.deepEqual(r.steps, { 'Body Cut': true, 'Final Coat': false, ...Object.fromEntries(API_STEPS.map((s) => [s, false])) });
  assert.equal(r.tickedBy['Body Cut'].by, 'A');
  assert.equal(r.tickedBy['Made Up'], undefined);
});

check('ticks follow the sheet row, so two jobs sharing a number are ticked separately', () => {
  const job = (row, ref) => ({ id: row, source_row_id: row, job_ref: ref, ref_is_temp: false, job_name: row, steps: { 'Body Cut': false } });
  const list = buildJobList({ jobs: [job('r1', '#5971'), job('r2', '#5971')], installs: [], hardware: [], ticks: [{ job_row_id: 'r2', step: 'Body Cut', done: true, ticked_by: 'A', ticked_at: '2026-11-17T10:00:00Z' }] });
  const by = Object.fromEntries(list.map((j) => [j.id, j]));
  assert.equal(by.r1.steps['Body Cut'], false);
  assert.equal(by.r2.steps['Body Cut'], true);
  assert.equal(by.r2.stepsDone, 1);
  assert.equal(by.r2.rowId, 'r2');
});

// A job as the API sends it: the sheet's boxes plus the shop-only steps.
const live = (sheet = {}, shop = {}) => ({ steps: { ...steps(0), ...Object.fromEntries(API_STEPS.map((k) => [k, false])), ...sheet, ...shop }, installs: [] });
const step = (job, name) => jobStations(job).stations.flatMap((s) => s.steps).find((s) => s.name === name);
const on = (...names) => Object.fromEntries(names.map((n) => [n, true]));

check('the screen and the API have the same shop-only steps, and every one is on a station', () => {
  assert.deepEqual(SHOP_ONLY_STEPS, API_STEPS);
  const placed = STATIONS.flatMap((s) => s.steps.flatMap((d) => [d.name, d.na].filter(Boolean)));
  for (const s of SHOP_ONLY_STEPS) assert.ok(placed.includes(s), s);
});

check('the whole line can be ticked in order, one step at a time, and ends finished', () => {
  const job = live();
  const order = STATIONS.flatMap((s) => s.steps.map((d) => d.name));
  for (const n of order) {
    assert.equal(step(job, n).locked, false, `${n} should be open`);
    job.steps[n] = true;
  }
  assert.equal(jobStations(job).current, null);
});

check('a station stays locked until the one before it is done, and says what it waits for', () => {
  const job = live(on('Paperwork In Shop', 'Body Cut', 'Edge banded'), on('Materials Checked'));
  assert.equal(jobStations(job).current, 'cut');
  assert.equal(step(job, 'CNC').locked, false);
  assert.equal(step(job, 'Frames Built').locked, true);
  assert.equal(step(job, 'Boxes Built').waitingFor, 'CNC');
});

check('a job already past Cut on the sheet does not fall back for steps the sheet never had', () => {
  const job = live(on('Paperwork In Shop', 'Body Cut', 'Edge banded', 'Boxes Built', 'Doors and Drawers Sanded'));
  assert.equal(jobStations(job).current, 'finish');
  for (const n of ['Materials Checked', 'CNC', 'Frames Built', 'Doors Test Fitted', 'Crown and Fillers']) {
    assert.equal(step(job, n).passed, true, n);
    assert.equal(step(job, n).canUndo, false, n);
  }
  assert.equal(step(job, 'Sealer / Primer').locked, false);
});

check('a box the sheet does have is not assumed done', () => {
  const job = live(on('Paperwork In Shop', 'Boxes Built'));
  assert.equal(jobStations(job).current, 'cut');
});

check('face frames marked N/A open the boxes', () => {
  const cut = on('Paperwork In Shop', 'Body Cut', 'Edge banded');
  assert.equal(step(live(cut, on('Materials Checked', 'CNC')), 'Boxes Built').locked, true);
  const job = live(cut, on('Materials Checked', 'CNC', 'Face Frames N/A'));
  assert.equal(step(job, 'Boxes Built').locked, false);
  assert.deepEqual(step(job, 'Frames Built').na, { name: 'Face Frames N/A', on: true });
  assert.equal(step(job, 'Frames Built').canUndo, true);
  assert.deepEqual(jobStations(job).other, []);
});

check('Assemble steps go in any order, with the quality check and then the subtop last', () => {
  const upTo = { ...steps(9), 'Edge Band Ordered': false };
  const job = live(upTo);
  assert.equal(jobStations(job).current, 'assemble');
  assert.equal(step(job, 'Hardware Installed').locked, false);
  assert.equal(step(job, 'Doors Hinged').locked, false);
  assert.equal(step(job, 'Quality Check').locked, true);
  job.steps['Doors Hinged'] = true; job.steps['Hardware Installed'] = true;
  assert.equal(step(job, 'Quality Check').locked, false);
  assert.equal(step(job, 'Subtop Cut').waitingFor, 'Quality check');
});

check('a tick can be undone only while nothing after it is ticked', () => {
  const job = live(on('Paperwork In Shop', 'Body Cut', 'Edge banded'), on('Materials Checked'));
  assert.equal(step(job, 'Body Cut').canUndo, false);
  assert.equal(step(job, 'Edge banded').canUndo, true);
});

check('jobs sort by nearest install; no date, then long past, go last', () => {
  const at = (id, ...dates) => ({ id, installs: dates.map((d) => ({ installOn: d })) });
  const jobs = [at('none'), at('far', '2027-02-01'), at('stale', '2026-10-01'), at('near', '2026-12-28'), at('late', '2026-12-20'), at('reopened', '2026-10-01', '2027-01-05')];
  assert.deepEqual(byInstallDate(jobs, '2026-12-23').map((j) => j.id), ['late', 'near', 'reopened', 'far', 'none', 'stale']);
  assert.equal(nextVisit(jobs[5], '2026-12-23').on, '2027-01-05');
});

check('the delivery address and contact reach the Shop view', () => {
  const [j] = buildJobList({ jobs: [{ id: 1, source_row_id: 'r', job_ref: '#1', job_name: 'x', steps: {} }], installs: [{ job_ref: '#1', address: '1 Main St', contact: 'A 555-555-0100' }], hardware: [] });
  assert.equal(j.installs[0].address, '1 Main St');
  assert.equal(j.installs[0].contact, 'A 555-555-0100');
});

if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('all passed');
