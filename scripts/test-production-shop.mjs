// Checks the Shop view station helpers. Run: node scripts/test-production-shop.mjs
import assert from 'node:assert/strict';
import { SHOP_ONLY_STEPS as API_STEPS, buildJobList, mergeStepTicks, shapeForShop } from '../api/_lib/productionJobs.js';
import { SHOP_ONLY_STEPS, STATIONS, activeJobs, applyTick, byInstallDate, dueInfo, hardwareReceived, jobNeeds, jobStations, justFinished, nextVisit, readShort, readyBy, readyTarget, stationCounts, stepBlocked, stuckDays, trafficJam, writeShort } from '../src/components/production/shopStages.js';
import { buildRecords } from '../api/_lib/productionSync.js';
import { productionJobFrom } from '../api/_lib/productionNormalize.js';
import { shopMayCall } from '../api/_lib/auth.js';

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
  for (const n of ['Materials Checked', 'CNC', 'Frames Built', 'Doors Test Fitted']) {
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
  assert.equal(step(job, 'Subtop Cut').waitingFor, 'Check');
});

check('a tick can be undone only while nothing after it is ticked', () => {
  const job = live(on('Paperwork In Shop', 'Body Cut', 'Edge banded'), on('Materials Checked'));
  assert.equal(step(job, 'Body Cut').canUndo, false);
  assert.equal(step(job, 'Edge banded').canUndo, true);
});

check('jobs sort by the date they leave; long past, then no date, go last', () => {
  const at = (id, ...dates) => ({ id, installs: dates.map((d) => ({ installOn: d })) });
  const jobs = [at('none'), at('far', '2027-02-01'), at('stale', '2026-10-01'), at('near', '2026-12-28'), at('late', '2026-12-20'), at('reopened', '2026-10-01', '2027-01-05')];
  assert.deepEqual(byInstallDate(jobs, '2026-12-23').map((j) => j.id), ['late', 'near', 'reopened', 'far', 'stale', 'none']);
  assert.equal(nextVisit(jobs[5], '2026-12-23').on, '2027-01-05');
});

check('the delivery address and contact reach the Shop view', () => {
  const [j] = buildJobList({ jobs: [{ id: 1, source_row_id: 'r', job_ref: '#1', job_name: 'x', steps: {} }], installs: [{ job_ref: '#1', address: '1 Main St', contact: 'A 555-555-0100' }], hardware: [] });
  assert.equal(j.installs[0].address, '1 Main St');
  assert.equal(j.installs[0].contact, 'A 555-555-0100');
});

check('the server refuses a step out of order, as the screen does', () => {
  const at = live(on('Paperwork In Shop', 'Body Cut', 'Edge banded'), on('Materials Checked'));
  assert.equal(stepBlocked(at, 'CNC', true), null);
  assert.match(stepBlocked(at, 'Boxes Built', true), /Waiting for/);
  assert.match(stepBlocked(at, 'Body Cut', false), /later step/);
  assert.equal(stepBlocked(at, 'Edge banded', false), null);
  assert.equal(stepBlocked(at, 'Edge banded', true), null, 'saying the same thing twice is harmless');
  assert.match(stepBlocked(at, 'Face Frames N/A', true), /Waiting for/);
});

check('a saved tick updates the job, and a cleared one leaves no trace', () => {
  const job = live(on('Paperwork In Shop'));
  const a = applyTick(job, 'CNC', { done: true, by: 'x', at: '2026-12-24T00:00:00Z' });
  assert.equal(a.steps.CNC, true);
  assert.equal(a.stepTicks.CNC.by, 'x');
  assert.equal(applyTick(a, 'CNC', { done: false, cleared: true }).stepTicks.CNC, undefined);
});

check('due: the delivery date until Delivered is ticked, then the install', () => {
  const job = { ...live(on('Paperwork In Shop')), installs: [{ deliveryOn: '2026-12-26', installOn: '2026-12-30' }] };
  assert.deepEqual(dueInfo(job, '2026-12-24'), { kind: 'Delivery', on: '2026-12-26', days: 2, level: 'now' });
  assert.deepEqual(dueInfo({ ...job, steps: { ...job.steps, Delivered: true } }, '2026-12-24').on, '2026-12-30');
  assert.equal(dueInfo(job, '2027-02-01').level, 'old');
  assert.equal(dueInfo(job, '2026-12-28').level, 'late');
  assert.equal(dueInfo({ installs: [] }, '2026-12-24'), null);
});

check('ready by: 3 days before it leaves, never on a weekend, and gone once it is ready or left', () => {
  assert.equal(readyBy('2027-01-07'), '2027-01-04'); // Thursday: Monday
  assert.equal(readyBy('2027-01-05'), '2027-01-01'); assert.equal(readyBy('2027-01-06'), '2027-01-01'); // Saturday and Sunday: the Friday before
  assert.equal(readyBy(null), null);
  const job = { ...live(on('Paperwork In Shop')), installs: [{ deliveryOn: '2027-01-05' }] };
  const at = (today, j = job) => { const d = dueInfo(j, today); return [d.level, readyTarget(j, d)]; };
  assert.deepEqual(at('2026-12-31'), ['soon', '2027-01-01']); assert.deepEqual(at('2027-01-01'), ['now', '2027-01-01']);
  assert.deepEqual(at('2027-01-06'), ['late', null]);
  assert.equal(at('2027-01-01', { ...job, installs: [{ deliveryOn: '2027-01-05', installOn: '2027-01-06' }], steps: { ...job.steps, Delivered: true } })[1], null);
  assert.equal(readyTarget(job, null), null);
});

check('missing wood is written and read back the same, with anything typed kept', () => {
  assert.equal(writeShort({ counts: { Walnut: 4, MDF: 1, Maple: 0 }, other: ' blue tape ' }), '4 sheets Walnut, 1 sheet MDF, blue tape');
  for (const t of ['4 sheets Walnut, 1 sheet MDF, blue tape', 'two sheets of 4x8 walnut', '']) assert.equal(writeShort(readShort(t)), t);
  assert.deepEqual(readShort(null), { counts: {}, other: '' });
});

check('stuck: more than 7 days since the last tick, on the floor only', () => {
  const now = new Date('2026-12-24T12:00:00Z');
  const job = (at) => ({ ...live(on('Paperwork In Shop', 'Body Cut')), stepTicks: { 'Body Cut': { at, done: true } } });
  assert.equal(stuckDays(job('2026-12-10T12:00:00Z'), now), 14);
  assert.equal(stuckDays(job('2026-12-20T12:00:00Z'), now), null);
  assert.equal(stuckDays({ ...job(), stepTicks: {} }, now), null);
});

check('the shop sign-in reaches the job list and the ticks, and nothing else', () => {
  const call = (method, url) => shopMayCall({ method, url, query: Object.fromEntries(new URL(url, 'http://x').searchParams) });
  const s = '/api/admin-settings';
  assert.equal(call('GET', `${s}?resource=production&action=shop-jobs`), true);
  assert.equal(call('POST', `${s}?resource=production&action=step-set`), true);
  assert.equal(call('POST', `${s}?resource=production&action=order-arrived`), true);
  assert.equal(call('POST', `${s}?resource=production&action=item-tick`), true);
  assert.equal(call('POST', `${s}?resource=production&action=order-short`), true);
  assert.equal(call('POST', `${s}?resource=production&action=order-count`), true);
  for (const a of ['ready', 'job-start', 'job-details', 'order-save', 'visit-save', 'item-save', 'punch-import']) for (const m of ['GET', 'POST']) assert.equal(call(m, `${s}?resource=production&action=${a}`), false, `${m} ${a}`);
  for (const a of ['order-arrived', 'item-tick']) assert.equal(call('GET', `${s}?resource=production&action=${a}`), false);
  for (const [m, u] of [['GET', s], ['PUT', s], ['GET', `${s}?resource=production&action=jobs`], ['POST', `${s}?resource=production&action=part-save`],
    ['GET', '/api/admin-leads'], ['GET', '/api/admin-cashflow?resource=production&action=shop-jobs'], ['GET', '/api/admin-users']]) assert.equal(call(m, u), false, `${m} ${u}`);
  assert.equal(shopMayCall({ method: 'GET', url: `${s}?x`, query: { resource: 'production', action: ['shop-jobs', 'jobs'] } }), false);
});

check('the touchscreen list leaves out invoices, deals, photos and who edited what', () => {
  const [j] = buildJobList({ jobs: [{ id: 1, source_row_id: 'r', job_ref: '#1', job_name: 'x', steps: {} }], installs: [], hardware: [{ source_row_id: 'h', job_ref: '#1', order_text: 'x\n2) hinge', photo_url: 'http://p' }] });
  const out = JSON.stringify(shapeForShop({ ...j, invoices: [{ number: 1 }], payment: ['z'], link: { dealId: 9 } }));
  assert.doesNotMatch(out, /invoice|payment|deal|photo/i);
});

check('crown and fillers run beside the line: open once Cut is done, no gate for sanding, needed before loading', () => {
  const job = live(on('Paperwork In Shop'), on('Materials Checked'));
  assert.equal(step(job, 'Crown and Fillers').locked, true);
  assert.equal(step(job, 'Crown and Fillers').waitingName, 'Body Cut');
  assert.ok(stepBlocked(job, 'Crown and Fillers', true));
  const cut = live(on('Paperwork In Shop', 'Body Cut', 'Edge banded'), on('Materials Checked', 'CNC'));
  assert.equal(step(cut, 'Crown and Fillers').locked, false);
  assert.equal(stepBlocked(cut, 'Crown and Fillers', true), null);
  // Ticked before the rule changed: it does not make CNC count as done.
  for (const early of ['Crown and Fillers', 'Crown and Fillers N/A']) {
    const old = live(on('Paperwork In Shop', 'Body Cut', 'Edge banded'), on('Materials Checked', early));
    assert.equal(jobStations(old).current, 'cut');
    assert.equal(step(old, 'CNC').done, false);
  }
  const built = live(on('Paperwork In Shop', 'Body Cut', 'Edge banded', 'Boxes Built'), on('CNC', 'Doors Test Fitted'));
  assert.equal(jobStations(built).current, 'finish');
  assert.equal(step(built, 'Doors and Drawers Sanded').locked, false);
  const packed = live({ ...steps(11), 'Edge Band Ordered': false }, on('Quality Check', 'Subtop Cut'));
  assert.equal(jobStations(packed).current, 'out');
  assert.equal(step(packed, 'Loaded').waitingName, 'Crown and Fillers');
  assert.equal(step(packed, 'Loaded').waitingAt, 'build');
  assert.deepEqual(jobNeeds(packed, '2026-12-24').map((n) => n.kind), ['crown']);
  packed.steps['Crown and Fillers N/A'] = true;
  assert.equal(step(packed, 'Loaded').locked, false);
});

check('Installed does not wait for Delivered, and counts it as done', () => {
  const job = live({ ...steps(11), 'Edge Band Ordered': false }, on('Subtop Cut', 'Crown and Fillers', 'Loaded'));
  assert.equal(step(job, 'Installed').locked, false);
  job.steps.Installed = true;
  assert.equal(step(job, 'Delivered').passed, true);
  assert.equal(step(job, 'Punch list done').locked, false);
});

check('a finished job is a check mark, not an alarm, and an installed one is on its punch list', () => {
  const job = { ...live({ ...steps(11), 'Edge Band Ordered': false }, on('Subtop Cut', 'Crown and Fillers')), installs: [{ deliveryOn: '2026-12-26' }] };
  assert.equal(dueInfo(job, '2026-12-24').level, 'ready');
  assert.equal(dueInfo(job, '2026-12-28').level, 'late');
  job.steps.Loaded = true; job.steps.Installed = true;
  assert.equal(dueInfo(job, '2027-01-20').level, 'punch');
});

check('missing doors, hardware and paint show only where they are needed next', () => {
  const at = (sheet, extra = {}) => ({ ...live(sheet), ...extra });
  const cut = on('Paperwork In Shop', 'Materials Checked');
  assert.deepEqual(jobNeeds(at(cut), '2026-12-24'), [{ kind: 'doors', on: null }, { kind: 'hardware', on: null }]);
  assert.deepEqual(jobNeeds(at(cut, { doorsArrive: { on: '2026-12-20' }, hardware: [{ receivedOn: '2026-12-20' }] }), '2026-12-24'), []);
  assert.deepEqual(jobNeeds(at(cut, { doorsArrive: { on: '2026-12-28' }, hardware: [{ receivedText: 'back ordered' }] }), '2026-12-24'), [{ kind: 'doors', on: '2026-12-28' }, { kind: 'hardware', on: null }]);
  assert.deepEqual(jobNeeds(at({}), '2026-12-24'), []);
  assert.equal(hardwareReceived({ status: 'Received' }), true);
});

check('traffic jam: the fullest floor station with three or more', () => {
  assert.equal(trafficJam({ paperwork: 9, cut: 3, build: 4, finish: 1, assemble: 0 }), 'build');
  assert.equal(trafficJam({ cut: 2, build: 2 }), null);
});

check('a job ticked lately stays on the board without a date, and a finished one for a day', () => {
  const now = new Date('2026-12-24T12:00:00Z');
  const job = { ...live(on('Paperwork In Shop')), stepTicks: { 'Body Cut': { at: '2026-12-23T18:00:00Z' } } };
  assert.equal(activeJobs([job], '2026-12-24').length, 1);
  const all = Object.fromEntries(Object.keys(job.steps).map((k) => [k, true]));
  assert.equal(justFinished({ ...job, steps: all }, now), true);
  assert.equal(justFinished({ ...job, steps: all }, new Date('2026-12-26T12:00:00Z')), false);
  assert.equal(justFinished(job, now), false);
});

check('a forgotten step filled in after later ones can be taken back; an older one cannot', () => {
  const job = live(on('Body Cut', 'Edge banded', 'Boxes Built', 'Paperwork In Shop'), on('CNC'));
  const at = (t) => ({ at: t, done: true });
  assert.equal(step(job, 'Paperwork In Shop').canUndo, false);
  assert.equal(step({ ...job, stepTicks: { 'Paperwork In Shop': at('2026-12-24T10:00:00Z') } }, 'Paperwork In Shop').canUndo, true);
  const older = { ...job, stepTicks: { 'Paperwork In Shop': at('2026-12-20T10:00:00Z'), CNC: at('2026-12-22T10:00:00Z') } };
  assert.equal(step(older, 'Paperwork In Shop').canUndo, false);
  assert.equal(step(older, 'Paperwork In Shop').undoFirst.name, 'CNC');
});

check('a job moved on the sheet since the last tick here is not called stuck', () => {
  const job = { ...live(on('Paperwork In Shop', 'Body Cut', 'Edge banded')), stepTicks: { 'Body Cut': { at: '2026-12-01T12:00:00Z', done: true } } };
  assert.equal(stuckDays(job, new Date('2026-12-24T12:00:00Z')), null);
});

check('the sheet\'s "JOBS IN THE SHOP" heading decides which jobs are on the board', () => {
  const row = (n, name, extra = {}) => ({ id: n, source_row_id: `r${n}`, job_ref: extra.temp ? `T${n}` : `#${n}`, ref_is_temp: Boolean(extra.temp), job_name: name, steps: steps(1), ...extra.job });
  const jobs = [row(1, 'finished'), row(2, 'finished, ticked here lately'), row(3, 'JOBS IN THE SHOP', { temp: true, job: { steps: steps(0) } }), row(4, 'no date yet')];
  const list = buildJobList({ jobs, hardware: [], installs: [{ job_ref: '#1', install_on: '2026-11-20' }, { job_ref: '#2', install_on: '2026-12-22' }], ticks: [{ job_row_id: 'r2', step: 'Installed', done: true, ticked_at: '2026-12-22T10:00:00Z' }], rowNumbers: new Map(jobs.map((j) => [j.source_row_id, j.id])) });
  assert.deepEqual(list.map((j) => j.inShop), [false, false, true]);
  assert.deepEqual(activeJobs(list, '2026-12-24').map((j) => j.id), [2, 4]);
});

check('a job typed without a number or a tick is still a job, and finds its schedule row by name', () => {
  const names = ['# 10 - Aaa ( Bath )', 'JOBS IN THE SHOP', '#     -  Bbb ( Kitchen )', '#     -     (    )', 'Ccc ( Kitchen )'];
  const { records } = buildRecords('production_status', [['Job Name', 'Paperwork In Shop'], ...names.map((n) => [n, 'FALSE'])]);
  const jobs = records.map((r) => ({ id: r.rowNumber, ...productionJobFrom({ row_id: r.rowId, raw: r.raw }) }));
  const installs = [{ job_ref: 'T27-CCC-KITCHEN', install_on: '2027-01-19', completed: false }, { job_ref: 'T19-BBB-KITCHEN', install_on: '2019-01-19', completed: true }];
  const list = buildJobList({ jobs, installs, hardware: [], rowNumbers: new Map(records.map((r) => [r.rowId, r.rowNumber])) });
  const shop = activeJobs(list, '2026-12-24');
  assert.deepEqual(shop.map((j) => j.name), ['#     -  Bbb ( Kitchen )', 'Ccc ( Kitchen )']);
  assert.deepEqual(shop.map((j) => j.installs.length), [0, 1]);
});

if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('all passed');
