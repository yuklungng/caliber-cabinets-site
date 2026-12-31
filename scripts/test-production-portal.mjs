// Checks jobs kept in the portal (db/production/014) on made-up rows and a made-up database. Run: node scripts/test-production-portal.mjs
import assert from 'node:assert/strict';
import {
  PORTAL_STEPS, applyPortal, applyStage, arrivedChange, cleanChanges, goneJobs, handlePortal, isMissingTable, looseVisits, maybeSameJobs, orderLine,
  portalAliases, portalJobRow, punchFrom, readPortal, readyDeals, seedOrder, sheetLine, shopToday, splitContact, withPortalLinks, withoutDoubles, renameCounted } from '../api/_lib/productionPortal.js';
import { addFinanceDates, jobNumbers } from '../api/_lib/productionDates.js';
import { orderJobsForPicker } from '../api/_lib/productionCapture.js';
import { invoiceAliases, resolveLinks, scheduleGroups } from '../api/_lib/productionLinks.js';
import { buildJobList, shapeForShop } from '../api/_lib/productionJobs.js';
import { installEventFrom, productionJobFrom, writeNormalized } from '../api/_lib/productionNormalize.js';
import { followPairs, movePortalData, sameJobKey } from '../api/_lib/productionFollow.js';
import { buildRecords } from '../api/_lib/productionSync.js';
import { shopMayCall } from '../api/_lib/auth.js';
import { SHOP_ACTIONS } from '../api/_lib/production.js';
import { WOOD, activeJobs, dueInfo, hardwareParts, jobNeeds, jobStations, missingParts, orderLines, orderSeen, orderState, stepBlocked } from '../src/components/production/shopStages.js';
import { addressOf, applyVisits, findJobs, isByHand, isInstalled, missingOf, nameParts, notSavedText, officeSections, placesOf, shortDealName, suggestJobs, visitsClosedBy, withOwnDay } from '../src/components/production/jobRules.js';
import { createAddForm } from '../src/components/production/addJobForm.js';
import { createQueue, dropVisit, placeItem, placeTick, placeVisit, typedDay, waitingValue, whoseChange } from '../src/components/production/saveQueue.js';

delete process.env.HUBSPOT_ACCESS_TOKEN;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
};
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TODAY = '2027-01-10';
const pay = (deal, stage, over) => ({ hubspot_deal_id: deal, room: null, stage, amount: 1, qb_invoice_number: '7001', invoice_date: null, paid_date: null, qb_paid_amount: null, delivery_date: null, install_date: null, ...over });
const deal = (id, number, over = {}) => [pay(id, 'initial_deposit', { qb_invoice_number: number, paid_date: '2027-01-02', ...over }), pay(id, 'production_payment', { qb_invoice_number: number }), pay(id, 'final_payment', { qb_invoice_number: number })];
const row = (n, over) => ({ id: uid(n), source_row_id: uid(n), job_ref: `#${n}`, job_number: String(n), ref_is_temp: false, job_name: `# ${n} - Sample Person ( Kitchen )`, steps: Object.fromEntries(PORTAL_STEPS.map((k) => [k, false])), origin: 'sheet', deal_id: null, removed_at: null, ...over });
const EMPTY = { setup: true, details: [], orders: [], visits: [], items: [] };
const listOf = (rows, portal = EMPTY, more = {}) => applyPortal(applyStage(buildJobList({ jobs: rows, installs: [], hardware: [], ...more }), portal), portal);

let clock = 1;
// A small database with the calls the handler makes. Tables left out do not exist.
function database(tables) {
  const from = (name) => {
    const q = { filters: [], op: 'select', one: null };
    const run = () => {
      if (tables[name] instanceof Error) return { data: null, error: { message: tables[name].message } };
      if (!tables[name]) return { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${name}' in the schema cache` } };
      const t = tables[name];
      const hit = () => t.filter((r) => q.filters.every((f) => f(r)));
      let out;
      if (q.op === 'insert') {
        const rows = [q.rows].flat();
        if (name === 'dev_production_jobs' && rows.some((r) => t.some((x) => x.source_row_id === r.source_row_id || (r.deal_id && x.deal_id === r.deal_id && !x.removed_at)))) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        if (name === 'dev_production_jobs' || name === 'dev_install_events') rows.forEach((r) => assert.equal(r.ref_is_temp, !r.job_number, 'the check of the table'));
        t.push(...rows.map((r) => ({ removed_at: null, created_at: String(clock++).padStart(9, '0'), id: r.id ?? t.length + 1, ...r }))); out = rows;
      } else if (q.op === 'upsert') {
        const keys = q.opt.onConflict.split(',');
        out = [q.rows].flat().flatMap((r) => {
          const old = t.find((x) => keys.every((k) => x[k] === r[k]));
          if (old) return q.opt.ignoreDuplicates ? [] : Object.assign(old, r); // as the real one: nothing comes back for a row left alone
          const made = { ...(name === 'dev_job_orders' ? { id: t.length + 1 } : {}), removed_at: null, done: false, ...r }; t.push(made); return made;
        });
      } else if (q.op === 'delete') { out = hit(); tables[name] = t.filter((r) => !out.includes(r)); } else if (q.op === 'update') { out = hit(); out.forEach((r) => Object.assign(r, q.rows)); } else out = hit();
      return { data: q.one ? structuredClone(out[0] ?? null) : structuredClone(out), error: null };
    };
    const api = {
      select: () => api, order: () => api, limit: () => api,
      range: (a) => { q.page = a; return api; },
      eq: (c, v) => { q.filters.push((r) => r[c] === v); return api; }, is: (c, v) => { q.filters.push((r) => (r[c] ?? null) === v); return api; },
      in: (c, v) => { q.filters.push((r) => v.includes(r[c])); return api; },
      delete: () => { q.op = 'delete'; return api; },
      insert: (rows) => { Object.assign(q, { op: 'insert', rows }); return api; }, update: (rows) => { Object.assign(q, { op: 'update', rows }); return api; },
      upsert: (rows, opt) => { Object.assign(q, { op: 'upsert', rows, opt }); return api; },
      maybeSingle: () => { q.one = true; return api; }, single: () => { q.one = true; return api; },
      then: (ok, no) => Promise.resolve().then(run).then(ok, no),
    };
    return api;
  };
  return { from, tables };
}
const fresh = (over = {}) => database({
  dev_production_jobs: [], dev_sheet_rows_raw: [], dev_job_invoices: [], dev_job_links: [], dev_hardware_orders: [], dev_order_captures: [],
  dev_job_details: [], dev_job_orders: [], dev_job_visits: [], dev_job_items: [], dev_job_changes: [], dev_install_events: [], dev_job_step_ticks: [],
  payment_schedule: deal('11', '7001', { delivery_date: '2027-02-01' }), qb_txn: [{ txn_type: 'Invoice', doc_number: '7001', customer_id: 'c1' }], qb_customer: [{ id: 'c1', display_name: 'Sample Person' }], ...over,
});
async function call(db, action, body, { method = body ? 'POST' : 'GET', mode = 'dev', role } = {}) {
  const r = { code: 0, body: null };
  const res = { setHeader() {}, status(c) { r.code = c; return res; }, json(b) { r.body = b; return res; } };
  await handlePortal({ method, query: { action }, body }, res, { user: { name: 'Tester', role } }, { tbl: (n) => `dev_${n}`, tableMode: () => mode, db });
  return r;
}

await check('ready: deposit paid, not all paid, not a job yet, and nothing about money', () => {
  const schedule = [...deal('11', '7001'), ...deal('12', '7002', { paid_date: null }), ...deal('13', '7003').map((r) => ({ ...r, paid_date: 'x' })), ...deal('14', '7004'), ...deal('15', '7005')];
  const jobs = buildJobList({ jobs: [row(7004), row(9, { job_ref: '#7005', job_number: '7005', origin: 'portal', deal_id: '15' })], installs: [], hardware: [] });
  const out = readyDeals({ jobs, schedule });
  assert.deepEqual(out.map((d) => d.dealId), ['11']);
  assert.doesNotMatch(JSON.stringify(out), /amount|paid/i);
  // A stage with nothing to collect does not keep a deal open.
  const single = [pay('16', 'initial_deposit', { paid_date: 'x' }), pay('16', 'production_payment', { amount: 0 }), pay('16', 'final_payment', { amount: 0 })];
  assert.deepEqual(readyDeals({ jobs: [], schedule: single }), []);
});

await check('ready: a deal under an old number is taken through its customer in the shop, and a question otherwise', () => {
  const old = (inShop) => buildJobList({ jobs: [row(6900)], installs: [], hardware: [] }).map((j) => ({ ...j, inShop }));
  const more = { schedule: deal('11', '7001'), customerInvoices: new Map([['6900', ['6900', '7001']]]) };
  assert.equal(readyDeals({ jobs: old(true), ...more }).length, 0);
  assert.equal(readyDeals({ jobs: old(false), ...more }).length, 1);
  assert.equal(maybeSameJobs({ name: 'Someone Else' }, { jobs: old(false), matched: new Map(), customerNumbers: ['6900', '7001'] }).maybe[0].jobRef, '#6900');
  const noNumber = [{ id: 1, isTemp: true, inShop: true, jobRef: 'T27-X', name: '#   - Ann Sampleton ( Bath )' }];
  assert.equal(maybeSameJobs({ name: 'Bob Sampleton' }, { jobs: noNumber, matched: new Map() }).maybe[0].jobRef, 'T27-X');
  assert.deepEqual(maybeSameJobs({ name: 'Bob Other' }, { jobs: noNumber, matched: new Map() }).maybe, []);
});

await check('starting a job: twice in a row, or at the same time, makes one job', async () => {
  const db = fresh();
  const ready = await call(db, 'ready');
  assert.deepEqual(ready.body.deals.map((d) => [d.dealId, d.name, d.deliveryOn]), [['11', 'Sample Person', '2027-02-01']]);
  const [a, b] = await Promise.all([call(db, 'job-start', { dealId: '11' }), call(db, 'job-start', { dealId: '11' })]);
  assert.equal(a.code, 200); assert.equal(b.code, 200);
  assert.equal(a.body.rowId, b.body.rowId);
  assert.equal((await call(db, 'job-start', { dealId: '11' })).body.created, false);
  assert.equal(db.tables.dev_production_jobs.length, 1);
  const made = db.tables.dev_production_jobs[0];
  assert.equal(made.job_name, '# 7001 - Sample Person'); assert.equal(made.job_ref, '#7001');
  assert.ok(Object.values(made.steps).every((v) => v === false)); assert.equal(Object.keys(made.steps).length, 10);
  assert.equal((await call(db, 'ready')).body.deals.length, 0);
  assert.equal(db.tables.payment_schedule.length, 3);
});

await check('starting a job: refused for an unpaid deal, one that is a job on the sheet, or a bad id', async () => {
  assert.equal((await call(fresh({ payment_schedule: deal('11', '7001', { paid_date: null }) }), 'job-start', { dealId: '11' })).code, 409);
  assert.equal((await call(fresh({ dev_production_jobs: [row(7001)] }), 'job-start', { dealId: '11' })).code, 409);
  assert.equal((await call(fresh(), 'job-start', { dealId: '1 or 1' })).code, 400);
  assert.equal((await call(fresh(), 'job-start', { dealId: '11' }, { mode: 'live' })).code, 403);
});

await check('a stale tap does not reopen a finished job; one put back to ready comes in again', async () => {
  const db = fresh();
  const { rowId } = (await call(db, 'job-start', { dealId: '11' })).body;
  const stage = () => db.tables.dev_job_details[0].stage;
  await call(db, 'job-details', { rowId, changes: { stage: 'finished' } }); await call(db, 'job-start', { dealId: '11' });
  assert.equal(stage(), 'finished');
  await call(db, 'job-details', { rowId, changes: { stage: 'ready' } }); await call(db, 'job-start', { dealId: '11' });
  assert.equal(stage(), 'shop');
});

await check('a portal job is a full job: on the board at Paperwork, named, and never taken for a heading', () => {
  const portal = portalJobRow({ dealId: '11', numbers: [], name: 'Sample Person', rooms: ['Kitchen', 'Bath'] }, uid(1));
  assert.equal(portal.job_name, 'Sample Person ( Kitchen / Bath )'); assert.equal(portal.ref_is_temp, true);
  const heading = { ...row(2), job_ref: 'T2', job_number: null, ref_is_temp: true, job_name: 'JOBS IN THE SHOP' };
  const list = listOf([row(1), heading, { ...portal, id: 'p' }], EMPTY, { rowNumbers: new Map([[uid(1), 1], [uid(2), 2]]) });
  assert.deepEqual(activeJobs(list, TODAY).map((j) => j.id), ['p']);
  assert.equal(jobStations(list[1]).current, 'paperwork');
  assert.equal(list[1].orders.every((o) => orderState(o, TODAY) === 'unordered'), true);
});

await check("the portal's values lie over the sheet's; '' clears, null leaves the sheet's", () => {
  const installs = [{ job_ref: '#1', address: '1 Main St', contact: 'Ann 555-555-0100', install_on: '2027-02-01', completed: false }];
  const one = (d) => listOf([row(1, { paint_color: 'White', pvc_tape_color: 'Oak' })], { ...EMPTY, details: d ? [{ job_row_id: uid(1), ...d }] : [] }, { installs })[0];
  assert.deepEqual([one().paintColor, one().address, one().contactName, one().contactPhone], ['White', '1 Main St', 'Ann', '555-555-0100']);
  const j = one({ paint_color: 'Blue', edge_color: '', address: '2 Oak St', contact_phone: '555-555-0199' });
  assert.deepEqual([j.paintColor, j.pvcTapeColor, j.address, j.contact], ['Blue', null, '2 Oak St', 'Ann 555-555-0199']);
  assert.equal(j.installs[0].address, '2 Oak St'); assert.equal(j.installs[0].installOn, '2027-02-01');
  assert.deepEqual(splitContact('Ann'), { name: 'Ann', phone: null });
});

await check('loading a sheet copy leaves portal jobs and their values alone', async () => {
  const mine = row(5, { origin: 'portal', deal_id: '11' });
  const db = database({ dev_production_jobs: [mine] });
  const { origin: _o, deal_id: _d, id: _i, ...sheet } = row(6);
  const w = await writeNormalized({ supabase: db, table: 'dev_production_jobs', rows: [sheet] });
  assert.deepEqual([w.inserted, w.updated], [1, 0]);
  assert.deepEqual(db.tables.dev_production_jobs[0], mine);
  assert.equal('origin' in db.tables.dev_production_jobs[1], false, 'left to the column default');
});

await check('a job typed on the sheet as well shows once', () => {
  const portal = row(1, { job_ref: '#7001', job_number: '7001', job_name: '# 7001 / 7002 - Sample', origin: 'portal' });
  assert.deepEqual(withoutDoubles([portal, row(7002), row(7003)]).map((r) => r.job_ref), ['#7001', '#7003']);
});

await check('the stage decides whether a job is on the board, and open punch items bring it back', () => {
  const at = (stage, items = [], over = {}) => activeJobs(listOf([row(1, over)], { ...EMPTY, details: [{ job_row_id: uid(1), stage }], items }, {}), TODAY).length;
  const item = { id: 'i', job_row_id: uid(1), list: 'punch', text: 'x', done: false };
  assert.deepEqual([at('ready'), at('shop'), at('finished')], [0, 1, 0]);
  assert.equal(at('finished', [item]), 1); assert.equal(at('finished', [{ ...item, done: true }]), 0);
  assert.equal(at('finished', [{ ...item, list: 'load' }]), 0);
});

await check('punch list done waits for every item, and an installed job called back shows only its list', () => {
  const steps = Object.fromEntries([...PORTAL_STEPS, 'Loaded', 'Installed', 'Crown and Fillers', 'Subtop Cut'].map((k) => [k, true]));
  const punch = [{ id: 1, text: 'door', done: true }, { id: 2, text: 'pull', done: false }];
  const job = { steps: { ...steps, 'Punch list done': false }, installs: [], punch, visit: { on: '2027-01-12' } };
  assert.match(stepBlocked(job, 'Punch list done', true), /1 on the list/);
  const allDone = { ...job, punch: punch.map((i) => ({ ...i, done: true })) };
  assert.match(stepBlocked(allDone, 'Punch list done', true), /Return visit/, 'a visit still open holds it up like an item does');
  assert.equal(stepBlocked({ ...allDone, visit: null }, 'Punch list done', true), null);
  assert.deepEqual(dueInfo(job, TODAY), { kind: 'Visit', on: '2027-01-12', days: 2, level: 'punch' });
  const old = { steps: Object.fromEntries(Object.keys(steps).concat('Punch list done').map((k) => [k, false])), installs: [{ completed: true }], punch };
  assert.equal(jobStations(old).current, 'out');
  assert.equal(jobStations({ ...old, punch: [] }).current, null);
  assert.equal(jobStations({ ...job, steps: { ...job.steps, 'Punch list done': true } }).current, 'out', 'a new item reopens a finished list');
});

await check('order lines: what the sheet knows, then the saved row, and every state', () => {
  const sheetJob = { origin: 'sheet', paintArrives: { on: '2027-01-05' }, doorsArrive: { text: 'TBD' }, hardware: [{ orderedOn: '2027-01-02' }] };
  const state = (kind, r, job = sheetJob) => orderState(orderLine(kind, r, job), TODAY);
  assert.deepEqual(['materials', 'doors', 'hardware'].map((k) => state(k)), ['coming', 'coming', 'coming']);
  assert.equal(state('hardware', null, { origin: 'sheet', hardware: [{ receivedOn: '2027-01-03' }] }), 'here');
  assert.equal(state('doors', { due_on: '2027-01-09' }), 'late');
  assert.equal(state('doors', { due_on: '2027-01-10' }), 'coming');
  assert.equal(state('doors', { arrived_on: '2027-01-09', short_note: 'two doors' }), 'short');
  assert.equal(state('doors', { arrived_on: '2027-01-09', short_note: 'two doors', short_arrived_on: '2027-01-10' }), 'here');
  assert.equal(state('doors', { not_needed: true }), 'none');
  assert.equal(seedOrder(orderLine('materials', null, sheetJob), TODAY).due_on, '2027-01-05');
});

await check('needs on the board come from the order lines', () => {
  const job = (orders, ...done) => listOf([row(1, { origin: 'portal', steps: { ...row(1).steps, ...Object.fromEntries(done.map((d) => [d, true])) } })], { ...EMPTY, orders: orders.map((o) => ({ job_row_id: uid(1), ...o })) })[0];
  assert.deepEqual(jobNeeds(job([]), TODAY), [{ kind: 'materials', on: null }]);
  const cut = job([{ kind: 'doors', due_on: '2027-01-02' }, { kind: 'hardware', arrived_on: '2027-01-02' }, { kind: 'materials', arrived_on: '2027-01-02' }], 'Paperwork In Shop');
  assert.equal(jobStations(cut).current, 'cut', 'materials here means the wood is here');
  assert.deepEqual(jobNeeds(cut, TODAY), [{ kind: 'doors', on: '2027-01-02', state: 'late' }]);
});

await check('Here and its undo, also for the part that was missing', async () => {
  assert.deepEqual(arrivedChange({ arrived_on: null }, true, TODAY), { arrived_on: TODAY });
  assert.equal(arrivedChange({ arrived_on: 'x' }, true, TODAY), null);
  assert.deepEqual(arrivedChange({ arrived_on: 'x', short_note: 'n' }, true, TODAY), { short_arrived_on: TODAY });
  assert.deepEqual(arrivedChange({ arrived_on: 'x', short_note: 'n', short_arrived_on: 'y' }, false, TODAY), { short_arrived_on: null });
  const db = fresh({ dev_production_jobs: [row(1, { doors_arrive_on: '2027-01-09' })] });
  const tap = (done) => call(db, 'order-arrived', { rowId: uid(1), kind: 'doors', done });
  const a = await tap(true); await tap(true);
  assert.equal(a.body.order.here, true); assert.equal(a.body.order.dueOn, '2027-01-09', "the sheet's date is kept");
  assert.equal(db.tables.dev_job_changes.length, 1);
  assert.equal((await tap(false)).body.order.here, false);
  assert.equal(db.tables.dev_job_orders.length, 1);
  assert.equal((await call(db, 'order-arrived', { rowId: uid(2), kind: 'doors', done: true })).code, 404);
  assert.equal((await call(db, 'order-arrived', { rowId: uid(1), kind: 'glue', done: true })).code, 400);
  assert.equal((await call(db, 'order-save', { rowId: uid(1), kind: 'doors', changes: { arrivedOn: '2040-01-01' } })).code, 400);
});

await check('details: only known fields, checked for length, logged once per real change', async () => {
  assert.throws(() => cleanChanges('details', { paid: true }), /Unknown field/);
  assert.throws(() => cleanChanges('details', { address: 'x'.repeat(301) }), /too long/);
  assert.throws(() => cleanChanges('details', { stage: 'gone' }));
  assert.throws(() => cleanChanges('details', {}));
  assert.throws(() => cleanChanges('details', JSON.parse('{"__proto__":1}')));
  assert.throws(() => cleanChanges('order', { dueOn: '2027-02-30' }), /not a date/);
  assert.deepEqual(cleanChanges('details', { address: ' 1  Main\nSt ', note: ' a\r\nb ' }), { address: '1 Main St', note: 'a\nb' });
  const db = fresh({ dev_production_jobs: [row(1)] });
  const save = (changes) => call(db, 'job-details', { rowId: uid(1), changes });
  assert.equal((await save({ paintColor: 'White' })).code, 200); await save({ paintColor: 'White' }); await save({ paintColor: 'Blue' });
  assert.deepEqual(db.tables.dev_job_changes.map((c) => [c.field, c.old_value, c.new_value, c.by_name]), [['paint_color', null, 'White', 'Tester'], ['paint_color', 'White', 'Blue', 'Tester']]);
  db.tables.dev_job_changes = new Error('offline');
  assert.equal((await save({ paintColor: 'Red' })).code, 502);
  assert.equal(db.tables.dev_job_details[0].paint_color, 'Blue', 'a change that cannot be recorded is not saved');
});

await check('visits and items: add once, tick, take off the list, and never delete', async () => {
  const db = fresh({ dev_production_jobs: [row(1)] });
  const add = () => call(db, 'item-save', { id: uid(50), rowId: uid(1), text: 'Replace a door' });
  await add(); assert.equal((await add()).code, 200);
  assert.equal(db.tables.dev_job_items.length, 1);
  assert.equal((await call(db, 'job-details', { rowId: uid(1), changes: { stage: 'finished' } })).code, 409);
  assert.equal((await call(db, 'item-tick', { id: uid(50), done: true })).body.item.doneBy, 'Tester');
  assert.equal((await call(db, 'job-details', { rowId: uid(1), changes: { stage: 'finished' } })).code, 200);
  await call(db, 'item-save', { id: uid(50), remove: true });
  assert.ok(db.tables.dev_job_items[0].removed_at);
  assert.equal((await call(db, 'item-tick', { id: uid(50), done: false })).code, 404);
  assert.equal((await call(db, 'item-save', { id: uid(51), rowId: uid(1), text: ' ' })).code, 400);
  // A visit to a job that is not listed, with its own item.
  assert.equal((await call(db, 'visit-save', { id: uid(60), changes: { on: '2027-01-12' } })).code, 400);
  assert.equal((await call(db, 'visit-save', { id: uid(60), jobLabel: 'Old sample job', changes: { on: '2027-01-12', confirmed: true } })).body.visit.label, 'Old sample job');
  assert.equal((await call(db, 'item-save', { id: uid(61), visitId: uid(60), text: 'Hinge' })).code, 200);
  const loose = looseVisits({ visits: db.tables.dev_job_visits, items: db.tables.dev_job_items.filter((i) => !i.removed_at) });
  assert.deepEqual(loose.map((v) => [v.label, v.items.length]), [['Old sample job', 1]]);
  const visitDone = (done) => call(db, 'visit-save', { id: uid(60), changes: { done } });
  assert.equal((await visitDone(true)).code, 409, 'its list shows nowhere else, so it stays while something is open');
  await call(db, 'item-tick', { id: uid(61), done: true });
  assert.equal((await visitDone(true)).body.visit.doneBy, 'Tester'); assert.equal((await visitDone(false)).body.visit.done, false);
});

// ---- The crew closes a return visit by ticking everything on its list ---------------------------------------------------------

await check('last tick: which visits are over', () => {
  const v = (id, on, done = false) => ({ id, on, done });
  const i = (id, visitId = null, done = false) => ({ id, visitId, done });
  const over = (visits, punch, id) => visitsClosedBy(visits, punch, punch.find((x) => x.id === id));
  assert.deepEqual(over([v('a')], [i(1), i(2)], 1), [], 'one still to do');
  assert.deepEqual(over([v('a')], [i(1, null, true), i(2)], 2), ['a']);
  assert.deepEqual(over([], [i(1)], 1), []); assert.deepEqual(over(undefined, [i(1)], 1), []);
  assert.deepEqual(over([v('a', null, true)], [i(1)], 1), [], 'done already');
  assert.deepEqual(over([v('later', '2027-02-01'), v('next', '2027-01-12')], [i(1)], 1), ['next'], 'a later day stays planned');
  assert.deepEqual(over([v('a'), v('b')], [i(1, 'a'), i(2, 'b')], 1), ['a'], 'each has its own list');
  assert.deepEqual(over([v('a'), v('b')], [i(1, 'a', true), i(2, 'b')], 2), ['b'], 'one the office opened again is left alone');
  assert.deepEqual(over([v('a')], [i(1, 'a'), i(2)], 1), [], 'what was added to the job counts too');
  assert.deepEqual(over([v('a'), v('c')], [i(1, 'a'), i(2, null, true)], 1), ['a'], 'a visit with no list was not this one');
});

const visiting = (over = {}) => fresh({ dev_production_jobs: [row(1)], dev_job_details: [{ job_row_id: uid(1), stage: 'finished' }],
  dev_job_visits: [{ id: uid(60), job_row_id: uid(1), job_label: null, visit_on: '2027-01-12', who: 'Person', call_phone: '555', done_at: null, removed_at: null }],
  dev_job_items: [50, 51].map((n) => ({ id: uid(n), job_row_id: uid(1), visit_id: null, list: 'punch', text: `line ${n}`, done: false, done_at: null, removed_at: null })), ...over });
const tickItem = (db, n, done = true) => call(db, 'item-tick', { id: uid(n), done });
const pause = () => new Promise((r) => setTimeout(r, 5));

await check('last tick: closes the visit, says who, and undo opens it again', async () => {
  const db = visiting();
  const [v] = db.tables.dev_job_visits;
  assert.equal((await tickItem(db, 50)).body.visits[0].done, false); await pause();
  const last = (await tickItem(db, 51)).body;
  assert.equal(last.visits[0].done, true); assert.equal(v.done_by, 'Tester'); assert.equal(v.done_at, last.item.doneAt);
  assert.doesNotMatch(JSON.stringify(last.visits), /Person|555/, 'the touchscreen gets no people');
  assert.ok(db.tables.dev_job_changes.some((c) => c.field === `visit ${uid(60)}.done_at`));
  const [j] = listOf([row(1)], await readPortal(db, (n) => `dev_${n}`)); assert.equal(jobStations(j).current, null, 'nothing left: the job is finished again');
  // Any line, not only the one ticked last.
  assert.equal((await tickItem(db, 50, false)).body.visits[0].done, false); assert.equal(v.done_at, null);
  await tickItem(db, 50); assert.ok(v.done_at);
});

await check('last tick: a visit the office closed or opened is left as it is', async () => {
  const db = visiting();
  await call(db, 'visit-save', { id: uid(60), changes: { done: true } }); await pause();
  await tickItem(db, 50); await pause(); await tickItem(db, 50, false);
  assert.ok(db.tables.dev_job_visits[0].done_at, 'closed by the office');
  await call(db, 'visit-save', { id: uid(60), changes: { done: false } }); await pause();
  await tickItem(db, 50); await pause(); await tickItem(db, 51); await pause();
  await call(db, 'visit-save', { id: uid(60), changes: { done: false } });
  assert.equal((await tickItem(db, 51)).body.visits[0].done, false, 'an old screen ticks what is ticked already');
});

await check('last tick: an answer that failed halfway is finished by trying again', async () => {
  const db = visiting({ dev_job_items: [{ id: uid(50), job_row_id: uid(1), visit_id: null, list: 'punch', text: 'x', done: false, removed_at: null }] });
  // The line was saved and the visit was not.
  Object.assign(db.tables.dev_job_items[0], { done: true, done_at: new Date().toISOString(), done_by: 'Tester' }); await pause();
  assert.equal((await tickItem(db, 50)).body.visits[0].done, true);
});

await check('last tick: only the last trip opens again', async () => {
  const db = visiting();
  await tickItem(db, 50); await tickItem(db, 51); await pause();
  db.tables.dev_job_visits.push({ id: uid(61), job_row_id: uid(1), visit_on: '2027-02-01', done_at: null, removed_at: null });
  await call(db, 'item-save', { id: uid(52), rowId: uid(1), text: 'more' }); await tickItem(db, 52);
  assert.ok(db.tables.dev_job_visits.every((v) => v.done_at));
  await tickItem(db, 50, false);
  assert.deepEqual(db.tables.dev_job_visits.map((v) => Boolean(v.done_at)), [true, false]);
});

await check('last tick: sent twice, or two at once, never closes the next visit too', async () => {
  const two = () => { const db = visiting(); db.tables.dev_job_visits.push({ id: uid(61), job_row_id: uid(1), visit_on: '2027-02-01', done_at: null, removed_at: null }); return db; };
  const open = (db) => db.tables.dev_job_visits.map((v) => !v.done_at);
  const db = two(); await tickItem(db, 50); await pause(); await tickItem(db, 51); await pause(); await tickItem(db, 51); await tickItem(db, 50);
  assert.deepEqual(open(db), [false, true]);
  for (let k = 0; k < 40; k++) { const at_ = two(); await Promise.all([tickItem(at_, 50), new Promise((r) => setTimeout(r, k % 4)).then(() => tickItem(at_, 51))]); assert.deepEqual(open(at_), [false, true]); }
});

await check('last tick: the screen and the server mean the same visit', async () => {
  const [a, b] = [{ id: uid(60), done: false }, { id: uid(61), done: false }];
  for (const l of [[a, b], [b, a]]) assert.deepEqual(visitsClosedBy(l, [{ id: 1, visitId: null, done: false }], { id: 1, visitId: null }), [uid(60)]);
  // Taking a visit off the job stopped before its lines followed: they do not count here.
  const db = visiting(); db.tables.dev_job_visits.push({ id: uid(62), job_row_id: null, job_label: 'x', done_at: null, removed_at: null });
  db.tables.dev_job_items[0].visit_id = uid(62);
  assert.equal((await call(db, 'item-tick', { id: uid(51), done: true, closes: [uid(60)] })).body.visits[0].done, true);
  assert.equal(db.tables.dev_job_visits[1].done_at, null);
});

await check('last tick: after two at once, undo and a repeat of the later one still work', async () => {
  const [t1, t2] = [1, 2].map((d) => `2027-01-0${d}T12:00:00.000Z`);
  const both = () => { const db = visiting(); const [x, y] = db.tables.dev_job_items; Object.assign(x, { done: true, done_at: t1, done_by: 'One' }); Object.assign(y, { done: true, done_at: t2, done_by: 'Two' }); return db; };
  const db = both(); db.tables.dev_job_visits.push({ id: uid(61), job_row_id: uid(1), visit_on: '2027-02-01', done_at: null, removed_at: null });
  await tickItem(db, 50); const [v, next] = db.tables.dev_job_visits;
  assert.deepEqual([v.done_at, v.done_by], [t2, 'Two']);
  await tickItem(db, 51); assert.equal(next.done_at, null);
  await tickItem(db, 51, false); assert.equal(v.done_at, null);
});

await check('last tick: a repeat after the office opened the visit again closes no other one', async () => {
  const db = visiting(); db.tables.dev_job_visits.push({ id: uid(61), job_row_id: uid(1), visit_on: '2027-02-01', done_at: null, removed_at: null, updated_at: '2020-01-01T00:00:00Z' });
  await tickItem(db, 50); await pause(); await tickItem(db, 51); await pause();
  await call(db, 'visit-save', { id: uid(60), changes: { done: false } }); await tickItem(db, 51);
  assert.deepEqual(db.tables.dev_job_visits.map((v) => Boolean(v.done_at)), [false, false]);
});

await check('last tick: the touchscreen has to have asked, and gets no name', async () => {
  const db = visiting(); const shopTick = (n, closes) => call(db, 'item-tick', { id: uid(n), done: true, closes }, { role: 'shop' });
  assert.equal((await shopTick(50, [uid(60)])).code, 409, 'the office added a line meanwhile');
  assert.equal((await shopTick(50, [])).code, 200);
  assert.equal((await shopTick(51, [])).code, 409, 'another screen ticked the rest meanwhile'); assert.equal(db.tables.dev_job_items[1].done, false);
  const { visits } = (await shopTick(51, [uid(60)])).body; assert.equal(visits[0].done, true); assert.equal('doneBy' in visits[0], false);
  assert.equal((await shopTick(51, [uid(60)])).code, 200, 'again after a lost answer');
});

await check('last tick: undoing a newer line leaves an earlier visit closed; an undo and a last tick at once leave it open', async () => {
  const db = visiting(); await tickItem(db, 50); await tickItem(db, 51); await pause();
  await call(db, 'item-save', { id: uid(52), rowId: uid(1), text: 'more' }); await tickItem(db, 52); await tickItem(db, 52, false);
  assert.ok(db.tables.dev_job_visits[0].done_at);
  for (let k = 0; k < 40; k++) {
    const at_ = visiting(); await tickItem(at_, 50); await pause();
    await Promise.all([tickItem(at_, 50, false), (async () => { for (let i = 0; i < k; i++) await null; return tickItem(at_, 51); })()]);
    assert.equal(at_.tables.dev_job_visits[0].done_at, null, `overlap ${k}`);
  }
});

await check('last tick: both screens show it at once', () => {
  const visits = [{ id: 'v', on: null, who: 'Person', done: false }];
  const job = { id: 1, rowId: 'r', punch: [{ id: 'i', done: false }], visits, visit: { on: null } };
  const saved = [{ id: 'v', on: null, done: true }];
  assert.deepEqual([applyVisits(job, saved).visit, applyVisits(job, saved).visits[0].who], [null, 'Person']);
  assert.equal(applyVisits({ id: 2 }, saved).visits, undefined);
  const data = { jobs: [job], looseVisits: [{ id: 'w', done: false, items: [{ id: 'k', done: false }] }] };
  const a = placeTick(data, { item: { id: 'i', done: true }, visits: saved }, { rowId: 'r' });
  assert.deepEqual([a.jobs[0].punch[0].done, a.jobs[0].visits[0].done, a.looseVisits[0].done], [true, true, false]);
  const b = placeTick(data, { item: { id: 'k', done: true }, visits: [{ id: 'w', done: true }] }, { visitId: 'w' });
  assert.deepEqual([b.looseVisits[0].done, b.looseVisits[0].items[0].done, b.jobs[0]], [true, true, job]);
});

await check('the shop sign-in may say "here" and tick punch items, and nothing else of this', () => {
  assert.deepEqual(SHOP_ACTIONS, ['shop-jobs', 'step-set', 'order-arrived', 'order-short', 'order-count', 'item-tick']);
  const may = (method, action) => shopMayCall({ method, url: '/api/admin-settings?x', query: { resource: 'production', action } });
  for (const a of ['order-arrived', 'order-short', 'order-count', 'item-tick']) { assert.equal(may('POST', a), true); assert.equal(may('GET', a), false); }
  for (const a of ['ready', 'job-start', 'job-details', 'order-save', 'visit-save', 'item-save', 'punch-import']) for (const m of ['GET', 'POST']) assert.equal(may(m, a), false, a);
});

await check('the touchscreen gets no deal, people other than the contact, or who ticked what', () => {
  const portal = { ...EMPTY, details: [{ job_row_id: uid(1), installer: 'Inst', note: 'private note', contact_name: 'Ann' }], items: [{ id: 'i', job_row_id: uid(1), list: 'punch', text: 'x', done: true, done_by: 'Bob' }] };
  const out = JSON.stringify(shapeForShop(listOf([row(1, { origin: 'portal', deal_id: '99887' })], portal)[0]));
  assert.doesNotMatch(out, /99887|private note|Inst"|Bob|deal/i); assert.match(out, /"punch"/);
});

await check('tables not there yet: setup is false and jobs stay as they were; any other failure is an error', async () => {
  const none = await readPortal(database({}), (n) => `dev_${n}`);
  assert.equal(none.setup, false);
  const list = buildJobList({ jobs: [row(1)], installs: [], hardware: [] });
  assert.equal(applyPortal(applyStage(list, none), none), list);
  assert.equal('orders' in shapeForShop(list[0]), false);
  await assert.rejects(readPortal(database({ dev_job_details: new Error('timeout') }), (n) => `dev_${n}`));
  assert.equal(isMissingTable({ message: 'Could not query the database for the schema cache. Retrying.' }), false);
  assert.equal(isMissingTable({ message: 'relation "public.dev_job_items" does not exist' }), true);
  assert.equal(isMissingTable({ message: 'column dev_job_items.x does not exist' }), false);
  const db = fresh(); delete db.tables.dev_job_visits;
  assert.equal((await call(db, 'visit-save', { id: uid(1), jobLabel: 'x', changes: { on: null } })).code, 409);
  assert.equal((await call(fresh({ payment_schedule: new Error('timeout') }), 'ready')).code, 502);
});

await check('the punch list sheet comes over once, counted first, and nothing is dropped in silence', async () => {
  const raw = (n, cells, over) => ({ sheet_key: 'punch_list', row_id: uid(n), row_number: n, raw: { cells, job_number: null, ...over }, removed_at: null });
  const cells = { 'Job Name': '# 1 - Sample', Date: '1/12/27', 'Arrival Time': '9 am', Personnel: 'Pat', 'Part Status': 'Parts Ready', Confirmed: 'Confirmed', Description: 'Missing  pull', Leftover: 'abc' };
  const p = punchFrom(raw(1, cells, { job_number: '1' }));
  assert.deepEqual([p.on, p.time, p.who, p.partsReady, p.confirmed, p.text, p.unread], ['2027-01-12', '9 am', 'Pat', true, true, 'Missing pull', ['Leftover']]);
  assert.equal(punchFrom(raw(2, { ...cells, 'Part Status': 'Not Ready' })).partsReady, false);
  assert.equal(punchFrom(raw(3, { ...cells, Completed: 'TRUE' })), null);
  // The headings the real sheet uses.
  const real = { 'Job Name': 'Sample ', Date: '1/7/27', Status: 'Confirmed', Address: '1 Test St\nSampletown', Personnel: 'Pat', 'Job Details': 'Hang door', 'Arrival Time': '1:30PM', 'Parts Status': 'Not Ready', 'Number To Call Night Before Appointment': '555-010-0199' };
  const q = punchFrom(raw(4, real));
  assert.deepEqual([q.label, q.on, q.time, q.who, q.phone, q.confirmed, q.partsReady, q.text, q.unread], ['Sample, 1 Test St Sampletown', '2027-01-07', '1:30PM', 'Pat', '555-010-0199', true, false, 'Hang door', []]);
  assert.equal(punchFrom(raw(5, { ...real, Status: 'not Confirmed' })).confirmed, false);
  const db = fresh({ dev_production_jobs: [row(1)], dev_sheet_rows_raw: [raw(1, cells, { job_number: '1' }), raw(2, { 'Job Name': 'Old one' }), raw(3, { ...cells, Completed: 'TRUE' })] });
  const dry = await call(db, 'punch-import');
  assert.deepEqual([dry.body.onSheet, dry.body.tickedOff, dry.body.toAdd, dry.body.withJob, dry.body.columnsNotRead], [3, 1, 2, 1, ['Leftover']]);
  assert.equal(db.tables.dev_job_visits.length, 0);
  assert.equal((await call(db, 'punch-import', {})).body.added, 2);
  db.tables.dev_job_items[0].removed_at = 'x';
  assert.equal((await call(db, 'punch-import', {})).body.added, 0);
  assert.deepEqual([db.tables.dev_job_visits.length, db.tables.dev_job_items.length], [2, 2]);
});

await check('office: three groups, and each job says only what is missing', () => {
  const steps = (...n) => ({ ...row(1).steps, ...Object.fromEntries(n.map((k) => [k, true])) });
  const portal = { ...EMPTY, details: [1, 2, 3].map((n) => ({ job_row_id: uid(n), stage: ['ready', 'shop', 'finished'][n - 1], ...(n === 2 ? { address: 'a', paint_color: 'b' } : {}) })), visits: [{ id: 'v', job_row_id: uid(3), visit_on: '2027-01-12' }], orders: [{ job_row_id: uid(2), kind: 'doors', due_on: '2027-01-01' }, { job_row_id: uid(2), kind: 'hardware', not_needed: true }] };
  const list = listOf([row(1), row(2, { steps: steps('Paperwork In Shop', 'Body Cut', 'Edge banded', 'Boxes Built') }), row(3), row(4)], portal).map((j) => ({ ...j, inShop: j.stage === 'shop', hasDeal: true }));
  const s = officeSections(list.filter((j) => j.id !== uid(4)), TODAY);
  assert.deepEqual([s.ready, s.shop, s.back].map((l) => l.map((j) => j.jobRef)), [['#1'], ['#2'], ['#3']]);
  assert.deepEqual(missingOf(s.shop[0], TODAY).map((m) => m.text), ['Doors late', 'Set the date in Financial']);
  assert.equal(missingOf(s.shop[0], TODAY, { datesKnown: false }).some((m) => m.key === 'date'), false);
});

await check('an old job with open boxes that someone goes back to shows only its punch list', () => {
  const [job] = listOf([row(1, { steps: { ...row(1).steps, 'Body Cut': true } })]);
  const item = { id: 'a', text: 'Replace a pull', done: false, doneAt: null };
  for (const over of [{ stage: null, inShop: false }, { stage: 'finished' }]) {
    const old = { ...job, ...over, punch: [item] };
    assert.equal(jobStations(old).current, 'out');
    assert.equal(officeSections([old], TODAY).back.length, 1);
    assert.equal(jobStations({ ...old, punch: [{ ...item, done: true }] }).current, null);
    assert.equal(activeJobs([{ ...old, punch: [] }], TODAY).length, 0);
  }
  assert.equal(jobStations({ ...job, stage: 'shop', punch: [item] }).current, 'paperwork');
});

await check('an order known to be late or short is said at every station', () => {
  const [job] = listOf([row(1, { steps: Object.fromEntries(PORTAL_STEPS.map((k) => [k, true])) })]);
  const orders = job.orders.map((o) => (o.kind === 'hardware' ? { ...o, here: true, shortNote: 'Two hinges', fromSheet: false } : o));
  assert.deepEqual(jobNeeds({ ...job, stage: 'shop', orders }, TODAY).filter((n) => n.kind === 'hardware').map((n) => n.state), ['short']);
});

// ---- A sheet row that gets a new id ----------------------------------------------------------------------------------------

const at = (day) => `2027-01-${String(day).padStart(2, '0')}T12:00:00.000Z`;
/** Loads of the sheet, one a day, each a list of job names; `stopped` days did not finish. The raw rows and runs they leave. */
function loads(days, stopped = []) {
  const raw = new Map();
  days.forEach((names, i) => buildRecords('production_status', [['Job Name', 'Body Cut'], ...names.map((n) => [n, 'TRUE'])]).records.forEach((r) => {
    raw.set(r.rowId, { first_seen_at: at(i + 1), removed_at: null, ...raw.get(r.rowId), row_id: r.rowId, raw: r.raw, last_seen_at: at(i + 1) });
  }));
  return { raw: [...raw.values()], runs: days.map((_, i) => ({ started_at: at(i + 1), finished_at: stopped.includes(i + 1) ? null : at(i + 1) })) };
}
const nameOf = (raw, id) => raw.find((r) => r.row_id === id).raw.cells['Job Name'];
const named = ({ raw, runs }, moves) => followPairs(raw, runs, moves).map((p) => [nameOf(raw, p.from), nameOf(raw, p.to)]);
const [NONE, SIX, SEVEN] = ['#   - Fay Dummyson ( Bar )', '# 6104 - Fay  Dummyson (Bar)', '# 6107 - Fay Dummyson ( Bar )'];

await check('a renamed sheet row: only one gone and one new for the same customer and rooms is a pair', () => {
  assert.equal(sameJobKey(NONE), sameJobKey(SIX)); assert.equal(sameJobKey('# 6001 / 6002 - Ann ( Bar )'), 'ann|bar'); assert.equal(sameJobKey('#  - ( Bar )'), null);
  assert.deepEqual(named(loads([[NONE], [SIX]])), [[NONE, SIX]]);
  assert.deepEqual(named(loads([[NONE], [SIX], [SIX]])), [[NONE, SIX]], 'still so on later loads');
  assert.deepEqual(named(loads([[NONE], [SIX], [SEVEN]])), [[NONE, SIX], [SIX, SEVEN]]);
  assert.deepEqual(named(loads([[NONE, SIX], [SIX]])), [], 'on the sheet together: two jobs');
  assert.deepEqual(named(loads([[NONE], [SIX, SEVEN]])), [], 'two new ones');
  assert.deepEqual(named(loads([[NONE], [SIX, SEVEN], [SIX]])), [], 'and it does not become clear later');
  assert.deepEqual(named(loads([[SIX, SEVEN], [NONE]])), [], 'two gone');
  assert.deepEqual(named(loads([[NONE], [], [SIX]])), [], 'gone first, new later');
  assert.deepEqual(named(loads([[NONE], ['# 6104 - Fay Dummyson ( Bar / Bath )']])), [], 'other rooms');
  assert.deepEqual(named(loads([[NONE], [SIX]], [2])), [], 'a load that did not finish says nothing');
  assert.deepEqual(named(loads([[NONE], [SIX], [SIX]], [2])), [[NONE, SIX]]);
  // Taken back: the first row returns, and with it what went along.
  const back = loads([[NONE], [SIX], [NONE]]);
  const [none, six] = [NONE, SIX].map((n) => back.raw.find((r) => r.raw.cells['Job Name'] === n).row_id);
  assert.deepEqual(named(back), []); assert.deepEqual(named(back, [{ job_row_id: none, new_value: six }]), [[SIX, NONE]]);
  assert.deepEqual(named(back, [{ job_row_id: none, new_value: six }, { job_row_id: six, new_value: none }]), [[SIX, NONE]], 'and the row it left stays off the list');
});

/** A database after the load, with everything the portal can keep on the first row. */
function renamedDb(over = {}) {
  const { raw, runs } = loads([[NONE], [SIX]]);
  const pairs = followPairs(raw, runs);
  const [{ from, to }] = pairs;
  const rows = raw.map(productionJobFrom).map((r) => ({ id: r.source_row_id, origin: 'sheet', deal_id: null, ...r, ...(r.source_row_id === from ? { removed_at: at(1) } : {}) }));
  const [oldRef, newRef] = [from, to].map((id) => rows.find((r) => r.source_row_id === id).job_ref);
  const db = fresh({
    dev_production_jobs: rows, dev_job_step_ticks: [{ job_row_id: from, job_ref: oldRef, step: 'CNC', done: true }], dev_job_step_events: [{ job_row_id: from }], dev_hardware_parts: [{ id: 1, order_source_row_id: 'c1', job_ref: oldRef }],
    dev_job_details: [{ job_row_id: from, paint_color: 'Blue' }], dev_job_orders: [{ id: 'o1', job_row_id: from, kind: 'doors', due_on: '2027-02-01' }, { id: 'o2', job_row_id: from, kind: 'materials', arrived_on: '2027-01-03' }],
    dev_job_visits: [{ id: 'v1', job_row_id: from, removed_at: null }], dev_job_items: [{ id: 'i1', job_row_id: from, list: 'punch', text: 'x', done: false, removed_at: null }],
    dev_job_links: [{ id: 'l1', job_ref: oldRef, system: 'hubspot_deal', external_id: '11', status: 'confirmed' }], dev_order_captures: [{ id: 'c1', job_ref: oldRef }],
    dev_job_invoices: [{ id: 'n1', job_ref: oldRef, invoice_number: '6199', is_primary: true, source: 'manual', removed_at: null }], ...over,
  });
  const follow = async (d = db) => {
    const moves = db.tables.dev_job_changes.filter((c) => c.field === 'moved_to');
    return movePortalData({ supabase: d, tbl: (n) => `dev_${n}`, pairs: followPairs(raw, runs, moves), moves, jobs: new Map(rows.map((r) => [r.source_row_id, r])), who: 'Tester' });
  };
  return { db, from, to, oldRef, newRef, follow, rows };
}
const KEPT = ['details', 'orders', 'visits', 'items', 'step_ticks'];

await check("a renamed sheet row: everything kept here goes along once, in writing, and the history stays", async () => {
  const { db, from, to, newRef, follow } = renamedDb();
  assert.equal(await follow(), 1);
  for (const t of KEPT) assert.ok(db.tables[`dev_job_${t}`].every((r) => r.job_row_id === to), t);
  for (const t of ['job_links', 'order_captures', 'hardware_parts', 'job_invoices', 'job_step_ticks']) assert.ok(db.tables[`dev_${t}`].every((r) => r.job_ref === newRef), t);
  assert.deepEqual(db.tables.dev_job_invoices.map((i) => [i.invoice_number, i.is_primary, i.source]), [['6199', true, 'manual'], ['6104', false, 'sheet']]);
  assert.equal(db.tables.dev_job_step_events[0].job_row_id, from);
  assert.deepEqual(db.tables.dev_job_changes.map((c) => [c.job_row_id, c.field, c.old_value ?? c.new_value]), [[to, 'moved_from', from], [from, 'moved_to', to]]);
  const before = structuredClone(db.tables);
  assert.equal(await follow(), 0); assert.deepEqual(db.tables, before);
  const late = await call(db, 'job-details', { rowId: from, changes: { note: 'x' } });
  assert.equal(late.code, 409); assert.match(late.body.error, /Load the page again/);
});

await check('a renamed sheet row: a move that stops anywhere is finished by the next load', async () => {
  for (let stop = 1; stop < 20; stop++) {
    const { db, to, newRef, follow } = renamedDb();
    let writes = 0;
    const dying = { from: (name) => { const q = db.from(name); for (const op of ['insert', 'update', 'delete', 'upsert']) { const real = q[op]; q[op] = (...a) => { if (++writes >= stop) throw new Error('stopped'); return real(...a); }; } return q; } };
    const ended = await follow(dying).then(() => true, () => false);
    await follow();
    for (const t of KEPT) assert.ok(db.tables[`dev_job_${t}`].every((r) => r.job_row_id === to), `${t} after ${stop}`);
    assert.deepEqual(db.tables.dev_job_invoices.map((i) => [i.job_ref, i.invoice_number]), [[newRef, '6199'], [newRef, '6104']], `after ${stop}`);
    assert.ok(db.tables.dev_hardware_parts.every((p) => p.job_ref === newRef), `parts after ${stop}`);
    if (ended) { assert.ok(stop > 8); return; }
  }
  assert.fail('never got to the end');
});

await check('a renamed sheet row: nothing on the new row is replaced, and what stays behind is listed', async () => {
  const { db, from, to, follow, rows } = renamedDb();
  db.tables.dev_job_details.push({ job_row_id: to, paint_color: 'Red' });
  db.tables.dev_job_orders.push({ id: 'o3', job_row_id: to, kind: 'doors', due_on: '2027-03-01' });
  await follow();
  assert.deepEqual(db.tables.dev_job_details.map((d) => [d.job_row_id === to, d.paint_color]), [[false, 'Blue'], [true, 'Red']]);
  assert.deepEqual(db.tables.dev_job_orders.map((o) => [o.id, o.job_row_id === to]), [['o1', false], ['o2', true], ['o3', true]]);
  const portal = await readPortal(db, (n) => `dev_${n}`);
  const live = listOf(rows.filter((r) => !r.removed_at), portal);
  const gone = await goneJobs(db, (n) => `dev_${n}`, live, portal);
  assert.deepEqual(gone.map((j) => [j.rowId, j.gone]), [[from, true]]);
});

await check('a renamed sheet row: a label another job still goes by keeps its links', async () => {
  const { db, oldRef, follow } = renamedDb();
  db.tables.dev_production_jobs.push({ source_row_id: uid(9), job_ref: oldRef, removed_at: null });
  await follow();
  assert.equal(db.tables.dev_job_links[0].job_ref, oldRef);
});

await check('a job taken off the sheet stays with the office, with its open work, and can be finished off', async () => {
  const db = fresh({ dev_production_jobs: [row(1), row(2, { removed_at: at(2) }), row(3, { removed_at: at(2) })], dev_job_details: [{ job_row_id: uid(2), stage: 'shop' }], dev_job_items: [{ id: uid(70), job_row_id: uid(2), list: 'punch', text: 'x', done: false, removed_at: null }] });
  const portal = await readPortal(db, (n) => `dev_${n}`);
  const live = listOf([row(1)], portal);
  const list = applyPortal([...live, ...await goneJobs(db, (n) => `dev_${n}`, live, portal)], portal);
  const s = officeSections(list, TODAY);
  assert.deepEqual([s.gone, s.shop, s.back].map((l) => l.map((j) => j.jobRef)), [['#2'], [], []]);
  assert.equal(s.gone[0].punch.length, 1); assert.equal(activeJobs(list, TODAY).some((j) => j.gone), false);
  assert.equal((await call(db, 'item-tick', { id: uid(70), done: true })).code, 200);
  assert.equal((await call(db, 'job-details', { rowId: uid(2), changes: { note: 'kept' } })).code, 200);
  assert.equal((await call(db, 'order-arrived', { rowId: uid(2), kind: 'doors', done: true })).code, 404);
});

// ---- "Which job is this?" on a visit with no job ----------------------------------------------------------------------------

const LOOSE = { id: uid(80), job_row_id: null, job_label: 'Fay Dummison, 12 Sample St, Sampletown', visit_on: '2027-01-12', done_at: null, removed_at: null };
const lineOf = (n, over) => ({ id: uid(n), job_row_id: null, visit_id: uid(80), list: 'punch', text: `line ${n}`, done: false, created_at: `2027-01-01T00:00:${n - 80}Z`, removed_at: null, ...over });
const tying = (over = {}) => fresh({ dev_production_jobs: [row(1), row(2), row(3, { removed_at: at(2) })], dev_job_visits: [{ ...LOOSE }], dev_job_items: [lineOf(81), lineOf(82, { removed_at: 'x' }), lineOf(83, { visit_id: null, job_row_id: uid(1) })], ...over });
const tie = (db, rowId, tied = true) => call(db, 'visit-job', { id: uid(80), rowId, tied });
const places = (db) => [db.tables.dev_job_visits[0].job_row_id, ...db.tables.dev_job_items.map((i) => i.job_row_id)];
/** What the screens get: [lines on job 1, lines on the visit without a job]. */
const seen = async (db) => { const p = await readPortal(db, (n) => `dev_${n}`); return [listOf([row(1)], p)[0].punch.map((i) => i.id), looseVisits(p).flatMap((v) => v.items.map((i) => i.id))]; };

await check('which job: the visit and its whole list go to the job and back, in writing, and saying it twice changes nothing', async () => {
  const db = tying();
  const first = await tie(db, uid(1));
  assert.deepEqual([first.code, first.body.visit.rowId, first.body.visit.address, first.body.items.map((i) => i.id)], [200, uid(1), '12 Sample St, Sampletown', [uid(81)]]);
  assert.deepEqual(places(db), [uid(1), uid(1), uid(1), uid(1)], 'lines taken off the list as well');
  assert.equal((await tie(db, uid(1))).code, 200);
  assert.deepEqual(db.tables.dev_job_changes.map((c) => [c.job_row_id, c.field, c.old_value, c.new_value, c.by_name]), [[uid(1), `visit ${uid(80)}.job_row_id`, null, uid(1), 'Tester']]);
  assert.equal((await tie(db, uid(1), false)).body.items.length, 1); assert.equal((await tie(db, uid(1), false)).code, 200);
  assert.deepEqual(places(db), [null, null, null, uid(1)], 'what was added to the job itself stays with it');
  assert.equal(db.tables.dev_job_changes.length, 2);
  assert.equal(db.tables.dev_job_visits[0].job_label, LOOSE.job_label);
});

await check('which job: a job that is gone, another job meanwhile, and a visit made on the job are refused in plain words', async () => {
  const db = tying();
  const gone = await tie(db, uid(3)); assert.equal(gone.code, 409); assert.match(gone.body.error, /not in the list any more/);
  assert.equal((await tie(db, uid(99))).code, 409);
  db.tables.dev_production_jobs.push(portalJobRow({ dealId: '11', numbers: ['2'], name: 'Sample Person', rooms: [] }, uid(9)));
  assert.equal((await tie(db, uid(2))).code, 409, 'a sheet row hidden behind a job started here');
  assert.deepEqual(places(db)[0], null);
  await tie(db, uid(1)); db.tables.dev_production_jobs.pop();
  const other = await tie(db, uid(2)); assert.equal(other.code, 409); assert.match(other.body.error, /another job/);
  assert.equal((await tie(db, uid(2), false)).code, 409);
  assert.equal(db.tables.dev_job_visits[0].job_row_id, uid(1));
  const own = tying({ dev_job_visits: [{ ...LOOSE, job_label: null, job_row_id: uid(1) }] });
  assert.equal((await tie(own, uid(1), false)).code, 409);
  assert.equal((await tie(tying({ dev_job_visits: [{ ...LOOSE, removed_at: 'x' }] }), uid(1))).code, 404);
  for (const body of [{ id: 'x', rowId: uid(1), tied: true }, { id: uid(80), tied: true }, { id: uid(80), rowId: uid(1) }]) assert.equal((await call(db, 'visit-job', body)).code, 400);
  assert.equal((await call(db, 'visit-job', { id: uid(80), rowId: uid(1), tied: true }, { mode: 'live' })).code, 403);
  for (const m of ['GET', 'POST']) assert.equal(shopMayCall({ method: m, url: '/api/admin-settings?x', query: { resource: 'production', action: 'visit-job' } }), false);
});

await check('which job: two people at the same moment get one job, and the other one is told', async () => {
  const db = tying();
  const codes = (await Promise.all([tie(db, uid(1)), tie(db, uid(2))])).map((r) => r.code).sort();
  assert.deepEqual(codes, [200, 409]);
  assert.equal(new Set(places(db).slice(0, 3)).size, 1);
});

await check('which job: stopped anywhere, no line is lost from view, and trying again finishes it', async () => {
  for (const back of [false, true]) for (let stop = 1; stop <= 4; stop++) {
    const db = tying();
    if (back) await tie(db, uid(1));
    let writes = 0;
    const dying = { from: (name) => { const q = db.from(name); for (const op of ['insert', 'update']) { const real = q[op]; q[op] = (...a) => { if (++writes >= stop) throw new Error('stopped'); return real(...a); }; } return q; } };
    const r = await tie(dying, uid(1), !back);
    assert.equal(r.code, stop < 4 ? 502 : 200, `stop ${stop}`);
    const [onJob, onVisit] = await seen(db);
    assert.deepEqual([...onJob, ...onVisit].sort(), [uid(81), uid(83)], `after ${stop}`);
    assert.ok(onJob.includes(uid(83)));
    assert.equal((await tie(db, uid(1), !back)).code, 200);
    assert.deepEqual(places(db), back ? [null, null, null, uid(1)] : [uid(1), uid(1), uid(1), uid(1)]);
  }
});

await check('last tick: a visit without a job closes on its own list', async () => {
  const db = tying(); await tickItem(db, 81);
  assert.ok(db.tables.dev_job_visits[0].done_at); assert.equal(db.tables.dev_job_items.find((i) => i.id === uid(83)).done, false);
});

await check('which job: a finished job shows at Install with only its punch list, until every visit and line is done', async () => {
  const db = tying({ dev_job_details: [{ job_row_id: uid(1), stage: 'finished' }] });
  db.tables.dev_job_visits.push({ ...LOOSE, id: uid(90), job_label: 'Fay Dummyson', visit_on: '2027-01-11' });
  db.tables.dev_job_items = [lineOf(81), lineOf(91, { visit_id: uid(90) })];
  const shop = async () => { const [j] = listOf([row(1)], await readPortal(db, (n) => `dev_${n}`)); return { j, on: activeJobs([j], TODAY).length, at: jobStations(j).current }; };
  assert.equal((await shop()).on, 0);
  await tie(db, uid(1)); await call(db, 'visit-job', { id: uid(90), rowId: uid(1), tied: true });
  const { j, on, at: where } = await shop();
  assert.deepEqual([on, where, j.punch.length, j.visits.length], [1, 'out', 2, 2]);
  assert.deepEqual(shapeForShop(j).visit, { on: '2027-01-11', time: null, address: '12 Sample St, Sampletown' }, 'the next day, and where to go');
  assert.equal(j.address, null, "the visit's address is not written on the job");
  assert.deepEqual(jobNeeds(j, TODAY), []);
  await call(db, 'item-tick', { id: uid(81), done: true }); assert.equal((await shop()).on, 1);
  await call(db, 'item-tick', { id: uid(91), done: true }); assert.deepEqual([(await shop()).on, (await shop()).at], [0, null]);
});

await check('which job: a job still in the shop keeps its station and what it is missing', () => {
  const portal = { ...EMPTY, details: [{ job_row_id: uid(1), stage: 'shop', address: '9 Own Rd' }], visits: [{ ...LOOSE, job_row_id: uid(1) }], items: [lineOf(81, { job_row_id: uid(1) })] };
  const list = listOf([row(1, { steps: { ...row(1).steps, 'Paperwork In Shop': true, 'Body Cut': true } })], portal);
  const plain = listOf([row(1, { steps: { ...row(1).steps, 'Paperwork In Shop': true, 'Body Cut': true } })], { ...portal, visits: [], items: [] });
  assert.equal(jobStations(list[0]).current, jobStations(plain[0]).current); assert.notEqual(jobStations(list[0]).current, 'out');
  assert.deepEqual(officeSections(list, TODAY).shop.length, 1); assert.deepEqual(missingOf(list[0], TODAY), missingOf(plain[0], TODAY));
  assert.deepEqual([list[0].address, shapeForShop(list[0]).punch.length], ['9 Own Rd', 1]);
});

await check('which job: a name spelled a little differently is suggested, the best first, and nothing else', () => {
  const job = (n, name, over) => ({ id: n, jobRef: `#${n}`, name: `# ${n} - ${name}`, ...over });
  const jobs = [job(6001, 'Fay Dummyson ( Kitchen )'), job(6050, 'Fay Dummyson ( Bath )'), job(6002, 'Rob Dummyson'), job(6003, 'Fay Mockley'), job(6004, 'Lee Ng'), job(6005, 'Lea Ng'), job(6006, 'Bo & Ann Testerman ( Bar )'), job(6007, 'Fay Dummyson', { gone: true })];
  const ids = (label) => suggestJobs(label, jobs).map((j) => j.id);
  assert.deepEqual(ids('Fay Dummison, 12 Sample St'), [6050, 6001, 6002]);
  assert.deepEqual(ids('Dummyson, Fay, 12 Sample St'), [6050, 6001]);
  assert.deepEqual(ids('Ann Testreman'), [6006]); assert.deepEqual(ids('Lee Ng, 3 Oak Rd'), [6004]);
  assert.deepEqual(ids('# 6003 - Someone'), [6003]); assert.deepEqual(ids('Gil Unlisted, 6001 Sample St'), [], 'a house number is not a job number');
  assert.deepEqual(ids(''), []); assert.deepEqual(ids('12 Sample St'), []);
  const find = (q) => findJobs(q, jobs).map((j) => j.id);
  assert.deepEqual(find('dummy'), [6050, 6002, 6001]); assert.deepEqual(find('#6003'), [6003]); assert.deepEqual(find('fay dumyson'), [6050, 6001]); assert.deepEqual(find('zzz'), []);
  const places = (address, own) => placesOf({ installs: own ? [{ address: own }] : [], address: null, visit: { address } });
  assert.deepEqual([places('1 A St', null), places('1 A St, Town', '1 A Street'), places('1 A St', '7 B St'), places(null, '7 B St')], [['1 A St'], ['1 A Street'], ['7 B St', '1 A St'], ['7 B St']]);
  assert.deepEqual(['Name, 1 A St, Town', 'Name, Unit 5 A St', 'Name', 'Name, 555-010-0199', 'Last, First, 7 B St', null].map(addressOf), ['1 A St, Town', 'Unit 5 A St', null, null, '7 B St', null]);
});

await check('which job: bringing the punch list over again adds no doubles and leaves a tied visit where it is', async () => {
  const raw = (n, cells, over) => ({ sheet_key: 'punch_list', row_id: uid(n), row_number: n, raw: { cells, job_number: null }, last_seen_at: at(1), removed_at: null, ...over });
  const cells = { 'Job Name': 'Fay Dummison', Date: '1/12/27', Address: '12 Sample St', Description: 'Hang door' };
  const db = tying({ dev_job_visits: [], dev_job_items: [], dev_sheet_rows_raw: [raw(1, cells)] });
  const run = async () => (await call(db, 'punch-import', {})).body.added;
  const count = () => [db.tables.dev_job_visits.length, db.tables.dev_job_items.length];
  assert.equal(await run(), 1);
  const { id } = db.tables.dev_job_visits[0];
  await call(db, 'visit-job', { id, rowId: uid(1), tied: true });
  assert.equal(await run(), 0); assert.equal(db.tables.dev_job_visits[0].job_row_id, uid(1));
  // The import stopped between the two tables: the line goes where its visit is by now.
  const [line] = db.tables.dev_job_items.splice(0); assert.equal(await run(), 1);
  assert.deepEqual(db.tables.dev_job_items.map((i) => [i.id, i.job_row_id]), [[line.id, uid(1)]]);
  // A new day or a number typed in on the sheet makes a new row there, seen a load before the old one is called gone.
  db.tables.dev_sheet_rows_raw.push(raw(2, { ...cells, Date: '1/19/27' }, { last_seen_at: at(2) }));
  assert.equal(await run(), 0); db.tables.dev_sheet_rows_raw[0].removed_at = at(3); assert.equal(await run(), 0); assert.deepEqual(count(), [1, 1]);
  // Other work for the same customer does come over, and so does the same words twice.
  db.tables.dev_sheet_rows_raw.push(raw(3, { ...cells, Description: 'Paint a door' }, { last_seen_at: at(2) })); assert.equal(await run(), 1);
  db.tables.dev_sheet_rows_raw.push(raw(4, { ...cells, Date: '2/2/27' }, { last_seen_at: at(2) })); assert.equal(await run(), 2);
});

await check('which job: a tied visit goes along when the sheet row of its job changes, also when tying it had stopped halfway', async () => {
  const { db, from, to, follow } = renamedDb();
  db.tables.dev_job_visits = [{ ...LOOSE }]; db.tables.dev_job_items = [lineOf(81)];
  db.tables.dev_production_jobs.forEach((r) => { r.removed_at = null; });
  await tie(db, from); db.tables.dev_job_items[0].job_row_id = null;
  await follow();
  const portal = await readPortal(db, (n) => `dev_${n}`);
  assert.deepEqual([portal.visits[0].job_row_id, portal.items[0].job_row_id], [to, to]);
  assert.equal((await tie(db, from, false)).code, 409, 'asked from an old screen');
  assert.equal((await tie(db, to, false)).code, 200); assert.deepEqual(places(db), [null, null]);
});

// ---- Found by the tester, 2026-12-24 ----------------------------------------------------------------------------------------

await check('a visit added again after a lost answer is the same visit', async () => {
  const db = fresh({ dev_production_jobs: [row(1)] });
  for (const body of [{ id: uid(60), rowId: uid(1), changes: {} }, { id: uid(61), jobLabel: 'Old sample', changes: {} }]) {
    await call(db, 'visit-save', body);
    const again = await call(db, 'visit-save', body);
    assert.equal(again.code, 200); assert.equal(again.body.visit.id, body.id);
  }
  assert.equal(db.tables.dev_job_visits.length, 2);
  assert.equal((await call(db, 'visit-save', { id: uid(61), jobLabel: 'Old sample, Oak St', changes: {} })).body.visit.label, 'Old sample, Oak St');
});

await check('an old or finished job with a return visit or a punch item is only its punch list, whatever was ticked before', () => {
  const [job] = listOf([row(1, { steps: { ...row(1).steps, 'Body Cut': true } })]);
  const stepTicks = { 'Edge banded': { at: '2026-12-01T10:00:00Z', done: true } };
  const punch = [{ id: 'a', text: 'x', done: false }];
  for (const over of [{ inShop: false }, { stage: 'finished' }]) for (const work of [{ punch }, { visit: { on: null } }, { punch: [{ ...punch[0], done: true }], visit: { on: null } }]) {
    const j = { ...job, stage: null, stepTicks, ...over, ...work };
    assert.equal(jobStations(j).current, 'out');
    assert.equal(jobStations(j).stations.slice(0, -1).every((s) => s.state === 'done'), true);
    assert.deepEqual(jobNeeds(j, TODAY), []); assert.deepEqual(missingOf(j, TODAY), []);
  }
  // Really in the shop, with ticks: stays where it is.
  for (const over of [{ stage: 'shop', inShop: true }, { stage: null, inShop: true }, { stage: null, inShop: null }]) assert.equal(jobStations({ ...job, stepTicks, ...over, punch, visit: { on: null } }).current, 'paperwork');
});

await check('finished is refused while a return visit is open', async () => {
  const db = fresh({ dev_production_jobs: [row(1)] });
  const finish = () => call(db, 'job-details', { rowId: uid(1), changes: { stage: 'finished' } });
  await call(db, 'visit-save', { id: uid(60), rowId: uid(1), changes: {} });
  assert.equal((await finish()).code, 409);
  await call(db, 'visit-save', { id: uid(60), changes: { done: true } });
  assert.equal((await finish()).code, 200);
});

await check('"Wood here" and the materials line agree both ways', () => {
  const make = (steps, order) => listOf([row(1, { steps: { ...row(1).steps, 'Paperwork In Shop': true, ...steps } })], { ...EMPTY, orders: order ? [{ job_row_id: uid(1), kind: 'materials', ...order }] : [] })[0];
  const late = { due_on: '2027-01-02' };
  const says = (j) => [jobNeeds(j, TODAY).some((n) => n.kind === 'materials'), missingOf(j, TODAY).some((m) => m.key === 'materials')];
  assert.deepEqual(says(make({}, late)), [true, true]);
  assert.deepEqual(says(make({ [WOOD]: true }, late)), [false, false]);
  assert.deepEqual(says(make({ [WOOD]: true })), [false, false]);
  assert.equal(orderLines(make({ [WOOD]: true }, late))[0].byTick, true);
  assert.equal(orderState(orderLines(make({ [WOOD]: true }, { arrived_on: '2027-01-02', short_note: 'two sheets' }))[0], TODAY), 'short', 'a shortage is never hidden by the tick');
  assert.equal(jobStations(make({}, { arrived_on: '2027-01-02' })).current, 'cut');
});

await check('"Here" and Undo leave a sheet job as the sheet has it, also when its date has passed', async () => {
  const db = fresh({ dev_production_jobs: [row(1, { paint_ordered: true, doors_arrive_on: '2026-01-05' })] });
  const line = async (kind) => { const p = await readPortal(db, (n) => `dev_${n}`); return listOf(db.tables.dev_production_jobs, p)[0].orders.find((o) => o.kind === kind); };
  for (const kind of ['materials', 'doors', 'hardware']) {
    const before = await line(kind);
    for (const done of [true, false]) assert.equal((await call(db, 'order-arrived', { rowId: uid(1), kind, done })).code, 200);
    assert.deepEqual(await line(kind), before, kind);
  }
  await call(db, 'order-save', { rowId: uid(1), kind: 'doors', changes: { orderedOn: '2025-12-20' } });
  assert.equal(orderState(await line('doors'), TODAY), 'coming', "the sheet's date is not called late because another field was filled in");
  await call(db, 'order-save', { rowId: uid(1), kind: 'doors', changes: { dueOn: '2026-01-06' } });
  assert.equal(orderState(await line('doors'), TODAY), 'late');
});

await check('"Here" from an old screen never clears a shortage it did not show', async () => {
  const db = fresh({ dev_production_jobs: [row(1)] });
  const tap = (done, seen) => call(db, 'order-arrived', { rowId: uid(1), kind: 'doors', done, seen });
  assert.equal((await tap(true, 'not here')).code, 200); assert.equal((await tap(true, 'not here')).code, 200, 'a repeat after a lost answer');
  await call(db, 'order-save', { rowId: uid(1), kind: 'doors', changes: { shortNote: 'Two doors' } });
  for (const done of [true, false]) assert.equal((await tap(done, 'here')).code, 409);
  assert.equal(db.tables.dev_job_orders[0].short_arrived_on, null);
  const now = orderLine('doors', db.tables.dev_job_orders[0], {});
  assert.equal((await tap(true, orderSeen(now))).body.order.shortArrivedOn !== null, true);
});

await check('some wood is missing: said before any of it is here, holds Cut back, and "Here" ends it', async () => {
  const db = fresh({ dev_production_jobs: [row(1, { steps: { ...row(1).steps, 'Paperwork In Shop': true } })] });
  const say = (note, seen) => call(db, 'order-short', { rowId: uid(1), note, seen });
  const here = (done) => call(db, 'order-arrived', { rowId: uid(1), kind: 'materials', done });
  const job = async () => listOf(db.tables.dev_production_jobs, await readPortal(db, (n) => `dev_${n}`))[0];
  const a = await say('4 sheets Walnut', 'not here');
  assert.equal(a.code, 200); assert.equal(a.body.order.here, false); assert.equal(orderState(a.body.order, TODAY), 'short');
  let j = await job();
  assert.equal(jobStations(j).current, 'paperwork'); assert.equal(jobNeeds(j, TODAY)[0].state, 'short');
  assert.match(missingOf(j, TODAY).find((m) => m.key === 'materials').text, /short: 4 sheets Walnut/);
  const logged = db.tables.dev_job_changes.length;
  assert.equal((await say('4 sheets Walnut', 'not here')).code, 200, 'a repeat after a lost answer');
  assert.equal(db.tables.dev_job_changes.length, logged);
  assert.equal((await say('2 sheets Maple', 'not here')).code, 409, 'an old screen');
  const b = (await here(true)).body.order;
  assert.deepEqual([b.here, orderState(b, TODAY)], [true, 'here']); assert.equal(jobStations(await job()).current, 'cut');
  const c = (await here(false)).body.order;
  assert.deepEqual([c.here, orderState(c, TODAY)], [false, 'short'], 'Undo brings the shortage back');
  await here(true);
  assert.equal(orderState((await say('1 sheet MDF', 'here')).body.order, TODAY), 'short', 'found out later');
  await say('', 'short: 1 sheet MDF');
  assert.equal(orderState((await job()).orders[0], TODAY), 'here');
  assert.equal((await say('x'.repeat(201))).code, 400); assert.equal((await say(undefined)).code, 400); assert.equal((await say(null)).code, 400);
  await call(db, 'order-save', { rowId: uid(1), kind: 'materials', changes: { notNeeded: true } });
  assert.equal((await say('1 sheet MDF')).code, 409);
  assert.equal(db.tables.dev_job_orders.length, 1);
});

await check('missing wood: Undo keeps what came before, a new note is open again, and it is never lost from the lists', async () => {
  const half = { arrived_on: TODAY, short_note: 'n', short_arrived_on: TODAY };
  assert.deepEqual(arrivedChange(half, false, TODAY, true), { short_arrived_on: null });
  assert.equal(arrivedChange({ arrived_on: 'x' }, false, TODAY, true), null);
  assert.deepEqual(arrivedChange(half, false, TODAY), { short_arrived_on: null, arrived_on: null });
  const db = fresh({ dev_production_jobs: [row(1, { steps: { ...row(1).steps, 'Paperwork In Shop': true } })] });
  await call(db, 'order-short', { rowId: uid(1), note: '4 sheets Walnut' });
  await call(db, 'order-arrived', { rowId: uid(1), kind: 'materials', done: true });
  const o = (await call(db, 'order-save', { rowId: uid(1), kind: 'materials', changes: { shortNote: '1 sheet MDF' } })).body.order;
  assert.equal(orderState(o, TODAY), 'short');
  const cut = { ...row(1).steps, 'Paperwork In Shop': true, 'Body Cut': true, 'Edge banded': true, CNC: true };
  const j = listOf([row(1, { steps: cut })], { ...EMPTY, orders: [{ job_row_id: uid(1), kind: 'materials', short_note: '4 sheets Walnut' }] })[0];
  assert.ok(missingOf(j, TODAY).some((m) => m.key === 'materials'), 'also after Cut');
});

// A job with a hardware order of three lines: 10 slides, 24 hinges and a shelf without a number.
const HW = uid(900);
const partRow = (n, qty, part_name, over) => ({ id: uid(901 + n), order_source_row_id: HW, job_ref: '#1', line_no: n + 1, qty, part_name, source: 'sheet', edited: false, removed_at: null, ...over });
const withParts = (more = {}) => fresh({
  dev_production_jobs: [row(1, { steps: { ...row(1).steps, 'Paperwork In Shop': true, 'Body Cut': true } })], dev_hardware_orders: [{ source_row_id: HW, job_ref: '#1', order_text: 'x', ordered_on: '2025-12-20' }],
  dev_hardware_parts: [partRow(0, 10, 'slide'), partRow(1, 24, 'hinge'), partRow(2, null, 'shelf')], ...more,
});
const partJob = async (db, n = 1) => listOf(db.tables.dev_production_jobs, await readPortal(db, (t) => `dev_${t}`), { hardware: db.tables.dev_hardware_orders, parts: db.tables.dev_hardware_parts }).find((j) => j.rowId === uid(n));
const cameOf = async (db, n) => hardwareParts(await partJob(db, n)).map((p) => p.came);
const hwLine = async (db, n) => (await partJob(db, n)).orders.find((o) => o.kind === 'hardware');
let countId = 5000;
const count = async (db, to, { was, seen, id = uid(countId += 1), n = 1 } = {}) => {
  const parts = hardwareParts(await partJob(db, n)).map((p, i) => ({ id: p.id, came: to[i], was: was?.[i] ?? p.came }));
  return { ...(await call(db, 'order-count', { rowId: uid(n), id, parts, seen })), id };
};
const uncount = (db, id, n = 1) => call(db, 'order-count', { rowId: uid(n), undo: id });
const shown = ({ counted, ...line }) => ({ ...line, note: counted?.note ?? null }); // without what Undo leaves behind

await check('counting hardware: some missing, the rest, all, and none', async () => {
  const db = withParts();
  assert.deepEqual(await cameOf(db), [0, 0, 0]);
  const a = await count(db, [8, 24, 0], { seen: 'not here' });
  assert.equal(a.code, 200); assert.equal(orderState(a.body.order, TODAY), 'short'); assert.equal(a.body.order.shortNote, '2 slide, shelf'); assert.equal(a.body.order.counted.before, undefined);
  assert.deepEqual(await cameOf(db), [8, 24, 0]); assert.equal(jobNeeds(await partJob(db), TODAY).find((n) => n.kind === 'hardware').state, 'short');
  const logged = db.tables.dev_job_changes.length;
  assert.equal(db.tables.dev_job_changes.find((c) => c.field === 'hardware.counted').new_value, '8/10 slide, 24/24 hinge, 0/1 shelf');
  assert.equal((await count(db, [8, 24, 0], { was: [0, 0, 0], seen: 'not here', id: a.id })).code, 200, 'a repeat after a lost answer');
  assert.equal(db.tables.dev_job_changes.length, logged);
  assert.equal((await count(db, [10, 0, 0], { was: [0, 0, 0] })).code, 409, 'counted on another screen meanwhile');
  assert.equal((await count(db, [9, 24, 1])).body.order.shortNote, '1 slide');
  assert.equal(orderState((await count(db, [99, 24, 1])).body.order, TODAY), 'here'); assert.deepEqual(await cameOf(db), [10, 24, 1], 'more than ordered is all of it');
  const none = (await count(db, [0, 0, 0])).body.order;
  assert.deepEqual([none.here, none.shortNote, orderState(none, TODAY)], [false, null, 'coming']);
});

await check('counting hardware keeps what the office wrote, and a later shortage starts clean', async () => {
  const db = withParts();
  db.tables.dev_hardware_parts[0].part_name = 'slide  21in'; // two spaces, as the photo reader leaves them
  const office = (changes) => call(db, 'order-save', { rowId: uid(1), kind: 'hardware', changes });
  await count(db, [8, 24, 1]);
  await office({ shortNote: '2 slide 21in; hinge box is wet' });
  assert.equal((await count(db, [9, 24, 1])).body.order.shortNote, '1 slide 21in; hinge box is wet');
  await office({ shortNote: '1 slide 21in' }); assert.equal((await count(db, [9, 24, 1])).body.order.shortNote, '1 slide 21in', 'not said twice');
  await office({ shortNote: 'Only one slide now' }); assert.equal((await hwLine(db)).counted, undefined);
  assert.equal((await count(db, [9, 24, 1])).body.order.shortNote, '1 slide 21in; Only one slide now'); await office({ shortNote: '1 slide 21in; hinge box is wet' });
  await count(db, [10, 24, 1]);
  assert.equal((await count(db, [9, 24, 1])).body.order.shortNote, '1 slide 21in; hinge box is wet', 'a wrong tap put right the same day');
  assert.equal((await office({ shortArrivedOn: db.tables.dev_job_orders[0].arrived_on })).code, 200);
  await office({ shortNote: 'One shelf is broken' });
  assert.equal((await hwLine(db)).counted, undefined); assert.deepEqual(await cameOf(db), [10, 24, 1]);
  assert.equal((await count(db, [9, 24, 1])).body.order.shortNote, '1 slide 21in; One shelf is broken');
});

await check('counting hardware: a changed list is refused, and bad requests too', async () => {
  const db = withParts();
  const old = hardwareParts(await partJob(db)).map((p) => ({ id: p.id, came: p.need, was: 0 }));
  db.tables.dev_hardware_parts.push(partRow(3, 2, 'pull'));
  const send = (over) => call(db, 'order-count', { rowId: uid(1), id: uid(77), parts: old, ...over });
  assert.equal((await send()).code, 409, 'a line was added meanwhile'); assert.equal(db.tables.dev_job_orders.length, 0);
  assert.equal((await send({ id: 'x' })).code, 400); assert.equal((await uncount(db, 5)).code, 400);
  for (const parts of [undefined, [], [{ id: uid(901), came: -1, was: 0 }], [{ id: uid(901), came: 1.5, was: 0 }], [{ id: 'x', came: 1, was: 0 }], [{ id: uid(901), came: 1 }], [1, 2].map(() => ({ id: uid(901), came: 1, was: 0 }))]) {
    assert.equal((await send({ parts })).code, 400, JSON.stringify(parts));
  }
});

await check('counting hardware: Undo brings the line back as it was, whatever that was', async () => {
  const office = (db, changes) => call(db, 'order-save', { rowId: uid(1), kind: 'hardware', changes });
  const roundTrip = async (db, to) => {
    const [line, old] = [shown(await hwLine(db)), await cameOf(db)];
    const c = await count(db, to); assert.equal(c.code, 200);
    for (const again of [false, true]) {
      assert.equal((await uncount(db, c.id)).code, 200, again ? 'a repeat after a lost answer' : ''); assert.deepEqual([shown(await hwLine(db)), await cameOf(db)], [line, old]);
    }
  };
  for (const to of [[9, 24, 1], [10, 24, 1], [0, 0, 1]]) await roundTrip(withParts(), to);
  const db = withParts();
  await roundTrip(db, [9, 24, 1]); await count(db, [8, 24, 0]); await roundTrip(db, [9, 24, 1]); await roundTrip(db, [10, 24, 1]); await roundTrip(db, [0, 0, 0]);
  await count(db, [10, 24, 1]); await roundTrip(db, [9, 24, 1]); await roundTrip(db, [0, 0, 0]);
  const day = db.tables.dev_job_orders[0].arrived_on;
  await office(db, { shortNote: 'One shelf is broken' }); await roundTrip(db, [9, 24, 1]); await roundTrip(db, [0, 0, 0]); await roundTrip(db, [10, 24, 1]);
  for (const d of ['2026-01-05', day]) { db.tables.dev_job_orders[0].short_arrived_on = d; await roundTrip(db, [9, 24, 1]); }
  const c = await count(db, [9, 24, 1]); await new Promise((ok) => setTimeout(ok, 5)); await office(db, { shortNote: 'Something else' });
  assert.equal((await uncount(db, c.id)).code, 409, 'someone changed the line meanwhile'); assert.equal((await hwLine(db)).shortNote, 'Something else');
  const a = await count(db, [8, 24, 1]); await count(db, [7, 24, 1]);
  assert.equal((await uncount(db, a.id)).code, 409, 'counted again on another screen');
});

await check('counting hardware: an order received on the sheet, also with a day that has not come', async () => {
  const db = withParts();
  db.tables.dev_hardware_orders.push({ source_row_id: uid(910), job_ref: '#1', order_text: 'y', ordered_on: '2025-12-19', received_on: '2025-12-28' });
  db.tables.dev_hardware_parts.push(partRow(3, 2, 'pull', { order_source_row_id: uid(910) }));
  const old = await cameOf(db); assert.deepEqual([...old].sort(), [0, 0, 0, 2]);
  const at = old.indexOf(2);
  const c = await count(db, old.map((v, i) => (i === at ? v : 1))); await uncount(db, c.id); assert.deepEqual(await cameOf(db), old);
  await count(db, [0, 0, 0, 0]); assert.deepEqual(await cameOf(db), [0, 0, 0, 0], 'said not here');
  const late = withParts(); late.tables.dev_hardware_orders[0].received_on = '2099-01-01';
  const d = await count(late, [9, 24, 1]); assert.equal(d.code, 200); assert.equal((await uncount(late, d.id)).code, 200); assert.deepEqual(await cameOf(late), [10, 24, 1]);
  const then = withParts(); await uncount(then, (await count(then, [4, 0, 0])).id); then.tables.dev_hardware_orders[0].received_text = 'received'; assert.deepEqual(await cameOf(then), [10, 24, 1], 'nothing of the count is left after Undo');
});

await check('counting hardware: a sheet read again, a better name, two jobs with one number, and an extra number', async () => {
  const db = withParts();
  await count(db, [8, 24, 0]);
  // Another job has a hinge too.
  db.tables.dev_production_jobs.push(row(3)); db.tables.dev_hardware_orders.push({ source_row_id: uid(930), job_ref: '#3', order_text: 'y' });
  db.tables.dev_hardware_parts.push(partRow(30, 24, 'hinge', { order_source_row_id: uid(930), job_ref: '#3' })); await count(db, [20], { n: 3 });
  const rename = (from) => renameCounted(from, 'dev_job_orders', { id: uid(902), ids: [901, 902, 903].map(uid), old: 'hinge', name: 'Hinge 110' });
  await assert.rejects(rename((n) => { const q = db.from(n); q.update = () => ({ eq: async () => ({ data: null, error: { message: 'gone' } }) }); return q; }), 'a failure is not hidden');
  await rename(() => ({ select: () => ({ eq: async () => ({ data: null, error: { message: 'column dev_job_orders.counted does not exist' } }) }) }));
  await rename(db.from); db.tables.dev_hardware_parts[1].part_name = 'Hinge 110';
  assert.deepEqual([await cameOf(db), await cameOf(db, 3)], [[8, 24, 0], [20]]);
  db.tables.dev_hardware_parts = [partRow(0, 5, 'new pull'), partRow(1, 10, 'slide'), partRow(2, 24, 'Hinge 110'), partRow(3, null, 'shelf')]; // a line added at the top
  assert.deepEqual(await cameOf(db), [0, 8, 24, 0]);
  db.tables.dev_hardware_parts = [partRow(0, 10, 'drill bit'), partRow(1, 24, 'Hinge 110'), partRow(2, 1, 'x'), partRow(3, 1, 'x')];
  assert.deepEqual(await cameOf(db), [0, 24, 0, 0], 'never on another part');
  // Two rows of one number share the order, and each keeps its own line and count.
  const rooms = withParts(); rooms.tables.dev_production_jobs.push(row(2, { job_ref: '#1', job_number: '1' }));
  await count(rooms, [8, 24, 0]); assert.equal((await count(rooms, [10, 24, 1], { n: 2 })).code, 200);
  assert.deepEqual([await cameOf(rooms), await cameOf(rooms, 2)], [[8, 24, 0], [10, 24, 1]]);
  // #2 is an extra number of #1 and a job of its own: its order stays there.
  const two = withParts({ dev_job_invoices: [{ job_ref: '#1', invoice_number: '1', is_primary: true }, { job_ref: '#1', invoice_number: '2' }] });
  two.tables.dev_production_jobs.push(row(2));
  two.tables.dev_hardware_orders.push({ source_row_id: uid(910), job_ref: '#2', order_text: 'y' }); two.tables.dev_hardware_parts.push(partRow(4, 1, 'z', { order_source_row_id: uid(910) }));
  assert.equal((await count(two, [10, 24, 1])).code, 200);
});

await check('without the column for the counts everything works as before', async () => {
  const db = withParts();
  const old = { ...db, from: (name) => { const q = db.from(name); const select = q.select; q.select = (c) => (c === 'counted' ? { limit: async () => ({ data: null, error: { message: 'column dev_job_orders.counted does not exist' } }) } : select(c)); return q; } };
  const line = async () => { const j = listOf(old.tables.dev_production_jobs, await readPortal(old, (t) => `dev_${t}`), { hardware: old.tables.dev_hardware_orders, parts: old.tables.dev_hardware_parts })[0]; assert.deepEqual(hardwareParts(j), []); return j.orders.find((o) => o.kind === 'hardware'); };
  await line();
  assert.equal((await call(old, 'order-arrived', { rowId: uid(1), kind: 'hardware', done: true })).code, 200);
  assert.equal((await call(old, 'order-save', { rowId: uid(1), kind: 'hardware', changes: { shortNote: 'Two hinges' } })).code, 200);
  assert.equal((await line()).shortNote, 'Two hinges'); assert.ok(!('counted' in old.tables.dev_job_orders[0]));
});

await check('a long list of missing parts stays short', () => {
  const many = Array.from({ length: 19 }, (_, i) => ({ id: i, qty: 4, need: 4, came: 1, name: `Sample part number ${i}` }));
  assert.ok(missingParts(many).length <= 120); assert.match(missingParts(many), /^3 Sample part number 0, .* and \d+ more$/);
  assert.equal(missingParts([{ qty: 2, need: 2, came: 0, name: 'x'.repeat(130) }]), '1 part');
});

await check('two first saves on one order line both stay', async () => {
  const db = fresh({ dev_production_jobs: [row(1)] });
  const save = (changes) => call(db, 'order-save', { rowId: uid(1), kind: 'doors', changes });
  await Promise.all([save({ orderedOn: '2026-01-02' }), save({ dueOn: '2027-02-02' })]);
  assert.deepEqual(db.tables.dev_job_orders.map((o) => [o.ordered_on, o.due_on]), [['2026-01-02', '2027-02-02']]);
});

await check("a visit's new day asks the customer again", async () => {
  const db = fresh({ dev_production_jobs: [row(1)] });
  const save = async (changes) => (await call(db, 'visit-save', { id: uid(60), rowId: uid(1), changes })).body.visit.confirmed;
  assert.equal(await save({ on: '2027-01-12', confirmed: true }), true);
  assert.equal(await save({ time: '9 am' }), true); assert.equal(await save({ on: '2027-01-12' }), true);
  assert.equal(await save({ on: '2027-01-14' }), false);
  assert.equal(await save({ on: '2027-01-15', confirmed: true }), true);
});

await check('hardware: the shop\'s day for an evening photo, a second number, and nothing "not ordered" that is on the job', async () => {
  assert.equal(sheetLine('hardware', { hardware: [{ captured: { at: '2027-01-11T03:00:00Z' } }] }).orderedOn, '2027-01-10');
  const mine = row(1, { origin: 'portal', job_ref: '#7001', job_number: '7001', job_name: '# 7001 / 7002 - Sample' });
  assert.equal(portalAliases(new Map(), [mine]).get('#7002'), '#7001');
  assert.equal(portalAliases(new Map(), [mine, row(7002)]).has('#7002'), false, 'a job of its own');
  const db = fresh({ dev_production_jobs: [mine], dev_order_captures: [{ id: 'c', job_ref: '#7002', status: 'saved', created_at: '2027-01-11T03:00:00Z', saved_at: null, removed_at: null }] });
  assert.equal((await call(db, 'order-save', { rowId: uid(1), kind: 'hardware', changes: { dueOn: '2027-02-02' } })).body.order.orderedOn, '2027-01-10');
  // The list's day cannot be cleared, so the screen offers no "Clear" for it. Another day typed over it can.
  const day = async (orderedOn) => { const r = await call(db, 'order-save', { rowId: uid(1), kind: 'hardware', changes: { orderedOn } }); const { order } = r.body; return [order.orderedOn, order.orderedFromList ?? false]; };
  assert.deepEqual(await day(null), ['2027-01-10', true]);
  assert.deepEqual(await day('2025-12-20'), ['2025-12-20', false]);
  assert.deepEqual(await day(null), ['2027-01-10', true]);
  const [job] = listOf([row(1, { steps: { ...row(1).steps, 'Doors Hinged': true } })]);
  assert.equal(missingOf(job, TODAY).some((m) => ['hardware', 'doors'].includes(m.key)), false);
  assert.equal(missingOf({ ...job, steps: { ...job.steps, 'Doors Hinged': false } }, TODAY).some((m) => m.key === 'doors'), true);
});

await check('saves: only the newest change of a field counts', async () => {
  const db = {};
  let user = 'a';
  const q = createQueue(() => user);
  const gate = () => { let open; const shut = new Promise((ok) => { open = ok; }); return { open, shut }; };
  const change = (key, value, { fail = false, wait = null, ...more } = {}) => ({ key, label: key, changes: { [key]: value }, run: async () => { await wait; if (fail) throw new Error('No connection'); db[key] = value; }, ...more });
  const failed = () => q.get().unsaved.filter((u) => u.failed).map((u) => u.key);
  // OLD is slow and fails after NEW was typed; NEW is saved. Trying again must not bring OLD back.
  const slow = gate();
  const old = q.save(change('address', 'OLD', { fail: true, wait: slow.shut }));
  const next = q.save(change('address', 'NEW'));
  assert.equal(waitingValue(q.get().unsaved[0]), 'NEW');
  slow.open();
  assert.deepEqual([await old, await next], [false, true]);
  assert.deepEqual([q.get().unsaved, q.get().pending], [[], 0]);
  q.retry(); await q.idle();
  assert.equal(db.address, 'NEW');
  // A change that failed, and then the saved value again: that is the newest one.
  await q.save(change('address', 'WRONG', { fail: true }));
  assert.deepEqual([failed(), waitingValue(q.get().unsaved[0])], [['address'], 'WRONG']);
  await q.save(change('address', 'NEW'));
  assert.deepEqual([failed(), db.address], [[], 'NEW']);
  // Giving up keeps what is still being saved. A cleared date shows as empty.
  await q.save(change('phone', '1', { fail: true }));
  const busy = gate();
  const on = q.save(change('day', null, { wait: busy.shut }));
  q.dismiss();
  assert.deepEqual(q.get().unsaved.map((u) => [u.key, waitingValue(u)]), [['day', '']]);
  busy.open(); await on;
  assert.deepEqual([q.get().unsaved, db.day], [[], null]);
  // Removing a visit also drops what could not be saved on it; another person starts with nothing.
  await q.save(change('visit 1.who', 'x', { fail: true, visitId: '1' }));
  await q.save(change('phone', '2', { fail: true }));
  await q.save({ key: 'visit 1', label: 'v', run: async () => {}, clears: (u) => u.visitId === '1' });
  assert.deepEqual(failed(), ['phone']);
  q.forUser(); assert.deepEqual(failed(), ['phone']);
  const before = q.get().resets;
  q.dismiss(); assert.deepEqual(q.get().undone, ['phone']);
  // A field that goes away together with "Undo" must not send what was undone; other fields still may.
  assert.deepEqual([q.wanted('phone', before, 'a'), q.wanted('day', before, 'a'), q.wanted('phone', q.get().resets, 'a'), q.wanted('day', before, 'b')], [false, true, true, false]);
  await q.save(change('phone', '3', { fail: true }));
  // What was still waiting is never sent for the next person.
  const late = gate();
  const first = q.save(change('one', 1, { wait: late.shut }));
  const second = q.save(change('two', 2));
  await Promise.resolve(); await Promise.resolve();
  user = 'b'; q.forUser(); assert.deepEqual(q.get().unsaved, []);
  late.open(); await first;
  assert.deepEqual([await second, db.two, q.get().pending], [false, undefined, 0]);
  await q.save(change('two', 3)); assert.equal(db.two, 3);
});

await check('typed days: a short year, and one that cannot be right', () => {
  assert.deepEqual(['2027-01-15', '0027-01-15', '0020-02-01', '2040-12-31'].map(typedDay), ['2027-01-15', '2027-01-15', '2020-02-01', '2040-12-31']);
  assert.deepEqual(['0202-01-15', '2041-01-01', '1999-01-01', '0099-01-01', '', null].map(typedDay), [null, null, null, null, null, null]);
});

await check('saves: an answer goes where the visit is now', () => {
  const visit = { id: 'v', label: 'Dov', who: null, items: [] };
  const job = (over) => ({ rowId: 'j', jobName: 'Fay', visits: [], punch: [], ...over });
  const tied = { jobs: [job({ visits: [visit], punch: [{ id: 'i', visitId: 'v', text: 'a', done: false }] })], looseVisits: [] };
  const free = { jobs: [job()], looseVisits: [visit] };
  const a = placeVisit(tied, { id: 'v', who: 'Sam' }, null); // made when it had no job
  assert.deepEqual([a.jobs[0].visits[0].who, a.looseVisits.length], ['Sam', 0]);
  const b = placeVisit(free, { id: 'v', who: 'Sam' }, 'j'); // made when it was on the job
  assert.deepEqual([b.looseVisits[0].who, b.jobs[0].visits.length], ['Sam', 0]);
  assert.equal(placeVisit(free, { id: 'w' }, 'j').jobs[0].visits.length, 1);
  assert.deepEqual(placeVisit(free, { id: 'w' }, null).looseVisits[1].items, []);
  assert.deepEqual(placeItem(tied, { id: 'n', text: 'b' }, { visitId: 'v' }).jobs[0].punch.map((i) => i.id), ['i', 'n']);
  assert.equal(placeItem(tied, { id: 'i', done: true }, { visitId: 'v' }).jobs[0].punch[0].done, true);
  assert.deepEqual(placeItem(free, { id: 'n', text: 'b' }, { visitId: 'v' }).looseVisits[0].items.map((i) => i.id), ['n']);
  assert.deepEqual([dropVisit(tied, 'v').jobs[0].visits, dropVisit(free, 'v').looseVisits], [[], []]);
  const who = (data) => whoseChange(data, { visitId: 'v' }, (j) => j.jobName);
  assert.deepEqual([who(tied), who(free), whoseChange(null, { who: 'Gil' })], ['Fay', 'Dov', 'Gil']);
});

await check('what was not saved: whose it is, and each reason once', () => {
  const f = (who, label, error = 'No connection') => ({ who, label, error });
  const text = (list) => notSavedText(list, (x) => x.who);
  assert.equal(text([f('Dov', 'Address')]), 'Not saved. Dov: Address. No connection.');
  assert.equal(text([f('Dov', 'Address'), f('Fay', 'Phone')]), 'Not saved. Fay: Phone; Dov: Address. No connection.', 'the newest first');
  assert.equal(text([1, 2, 3, 4, 5, 6].map((n) => f('Dov', `Field ${n}`))), 'Not saved. Dov: 6 changes. No connection.');
  assert.equal(text([f('A', 'x'), f('B', 'x'), f('C', 'x'), f(undefined, 'x')]), 'Not saved. x; C: x and 2 more customers. No connection.');
  assert.equal(text([f('Dov', 'New hinge.'), f('Dov', 'Address')]), 'Not saved. Dov: New hinge, Address. No connection.');
});

// ---- Add a job ----
const NEW = { id: uid(901), customer: 'Mia Mockworth', work: 'Repair drawer', number: '7100', deliveryOn: '2027-02-10', installOn: null };
const NO_DEALS = { payment_schedule: [], qb_txn: [], qb_customer: [] };
const jobsIn = (db) => db.tables.dev_production_jobs.filter((r) => !r.removed_at);
const fieldsOf = (db) => db.tables.dev_job_changes.map((c) => c.field);
/** The list as the jobs action builds it. */
async function listFrom(db) {
  const t = db.tables;
  const live = (rows) => structuredClone(rows.filter((r) => !r.removed_at));
  const portal = await readPortal(db, (n) => `dev_${n}`);
  const jobs = withoutDoubles(live(t.dev_production_jobs), t.dev_job_invoices);
  const list = applyStage(buildJobList({ jobs, installs: live(t.dev_install_events), hardware: [] }), portal);
  const dated = await addFinanceDates(db, list, { linksTable: 'dev_job_links', invoiceRows: live(t.dev_job_invoices) });
  return applyPortal([...dated, ...await goneJobs(db, (n) => `dev_${n}`, dated, portal, t.dev_job_step_ticks)], portal);
}
const link = (jobRef, dealId, status = 'confirmed') => ({ id: `${jobRef}${dealId}`, job_ref: jobRef, system: 'hubspot_deal', external_id: dealId, status, decided_at: '2027-01-01' });

await check('add a job: sent twice, at once or later, it is one job, in the shop with its day, and all is written down', async () => {
  const db = fresh(NO_DEALS);
  const [a, b] = await Promise.all([call(db, 'job-add', NEW), call(db, 'job-add', NEW)]);
  assert.deepEqual([a.code, b.code, a.body.rowId, b.body.rowId], [200, 200, NEW.id, NEW.id]);
  const logged = db.tables.dev_job_changes.length;
  assert.deepEqual((await call(db, 'job-add', NEW)).body, { rowId: NEW.id, created: false });
  assert.equal(db.tables.dev_job_changes.length, logged, 'the third time writes nothing');
  assert.deepEqual([jobsIn(db).length, db.tables.dev_install_events.length], [1, 1]);
  const [made] = jobsIn(db);
  assert.deepEqual([made.job_ref, made.job_number, made.ref_is_temp, made.job_name, made.origin, made.deal_id], ['#7100', '7100', false, '# 7100 - Mia Mockworth ( Repair drawer )', 'portal', null]);
  for (const f of ['job_name', 'stage', 'day.delivery_on']) assert.ok(fieldsOf(db).includes(f), f);
  const [job] = await listFrom(db);
  assert.deepEqual([job.stage, job.inShop, job.hasDeal, isByHand(job)], ['shop', true, false, true]);
  assert.deepEqual(dueInfo(job, TODAY).on, '2027-02-10');
  assert.equal(activeJobs([shapeForShop(job)], TODAY).length, 1);
});

await check('add a job: stopping anywhere and trying again finishes it', async () => {
  for (const broken of ['dev_job_changes', 'dev_install_events', 'dev_job_details']) {
    const db = fresh(NO_DEALS);
    db.tables[broken] = new Error('down');
    assert.equal((await call(db, 'job-add', NEW)).code, 502, broken);
    db.tables[broken] = [];
    assert.equal((await call(db, 'job-add', NEW)).code, 200, broken);
    assert.deepEqual([jobsIn(db).length, db.tables.dev_install_events[0].delivery_on, db.tables.dev_job_details[0].stage], [1, '2027-02-10', 'shop'], broken);
    assert.ok(['job_name', 'stage', 'day.delivery_on'].every((f) => fieldsOf(db).includes(f)), broken);
  }
  // Saved, the answer lost, then something else typed: never said to be saved as typed.
  const db = fresh(NO_DEALS);
  await call(db, 'job-add', NEW);
  for (const over of [{ customer: 'Mia Other' }, { deliveryOn: '2027-02-11' }]) {
    const r = await call(db, 'job-add', { ...NEW, ...over });
    assert.deepEqual([r.code, r.body.job.rowId], [409, NEW.id]); assert.match(r.body.error, /added already, as Mia Mockworth, Repair drawer/);
  }
  // A late retry does not put a finished job back.
  await call(db, 'job-details', { rowId: NEW.id, changes: { stage: 'finished' } }); await call(db, 'job-add', NEW);
  assert.equal(db.tables.dev_job_details[0].stage, 'finished');
});

await check('add a job: a number that is on a job already is refused, with the job that has it', async () => {
  const extra = { id: 1, job_ref: '#6900', invoice_number: '7100', is_primary: false, removed_at: null };
  const cases = [
    [{ dev_production_jobs: [row(7100)] }, uid(7100)],
    [{ dev_production_jobs: [row(6900)], dev_job_invoices: [extra] }, uid(6900)],
    [{ dev_production_jobs: [row(6900, { job_name: '# 6900 / 7100 - Sample Person' })] }, uid(6900)],
  ];
  for (const [over, holder] of cases) {
    const db = fresh({ ...NO_DEALS, ...over });
    const r = await call(db, 'job-add', NEW);
    assert.deepEqual([r.code, r.body.job.rowId, jobsIn(db).length, db.tables.dev_job_changes.length], [409, holder, 1, 0]);
    assert.match(r.body.error, /#7100 is already on the job Sample Person/);
  }
  assert.equal((await call(fresh({ ...NO_DEALS, dev_production_jobs: [row(7100, { removed_at: 'x' })] }), 'job-add', NEW)).code, 200, 'one that is gone does not hold the number');
  // Two people at the same moment.
  const db = fresh(NO_DEALS);
  const both = await Promise.all([call(db, 'job-add', NEW), call(db, 'job-add', { ...NEW, id: uid(900) })]);
  assert.deepEqual(both.map((r) => r.code).sort(), [200, 409]);
  assert.equal(jobsIn(db).length, 1);
  assert.equal((await listFrom(db)).length, 1, 'and nothing under "No longer on the sheet"');
});

await check('add a job without a number: its own label, and everything that reads labels copes', async () => {
  const db = fresh(NO_DEALS);
  const ids = ['aaaaaaaa-0000-4000-8000-000000000001', 'bbbb1234-0000-4000-8000-000000000001', 'bbbb1234-0000-4000-8000-000000000002'];
  for (const [i, id] of ids.entries()) assert.equal((await call(db, 'job-add', { id, customer: `Mia Mock${'abc'[i]}orth`, isNew: true })).code, 200);
  const refs = jobsIn(db).map((r) => r.job_ref);
  assert.deepEqual(refs.slice(0, 2), ['P-aaaaaaaa', 'P-bbbb1234']); assert.equal(new Set(refs).size, 3);
  assert.ok(jobsIn(db).every((r) => r.ref_is_temp && r.job_number === null));
  const list = await listFrom(db);
  assert.equal(activeJobs(list, TODAY).length, 3);
  assert.deepEqual(findJobs('1234', [{ ...list[1], jobRef: 'P-x' }]), []); assert.deepEqual(suggestJobs('1234', list), [], 'digits of a label are no number');
  assert.equal(orderJobsForPicker([{ id: 1, job_ref: refs[0], job_name: 'x', job_number: null }])[0].recent, true);
  // The number is given later (invoice-edit): the deal, the sheet's own row and its schedule find the job by it.
  db.tables.dev_job_invoices.push({ id: 1, job_ref: refs[0], invoice_number: '7001', is_primary: true, source: 'manual', removed_at: null });
  db.tables.payment_schedule = deal('11', '7001', { delivery_date: '2027-03-01' });
  assert.equal((await call(db, 'ready')).body.deals.length, 0);
  assert.equal((await listFrom(db)).find((j) => j.jobRef === refs[0]).installs[0].deliveryOn, '2027-03-01');
  db.tables.dev_production_jobs.push(row(7001));
  assert.equal((await listFrom(db)).length, 3, 'typed on the sheet as well: once');
  assert.equal(invoiceAliases(db.tables.dev_job_invoices, new Set(refs)).get('#7001'), refs[0]);
  assert.equal((await call(db, 'job-add', { ...NEW, number: '7001' })).code, 409);
  assert.equal(nameParts({ name: 'Mia Mockworth', primaryInvoice: '7001' }).number, '7001');
});

await check('add a job: what is not right is refused, and the shop sign-in never may', async () => {
  const db = fresh(NO_DEALS);
  const code = async (over) => (await call(db, 'job-add', { ...NEW, ...over })).code;
  for (const over of [{ id: 'x' }, { customer: ' ' }, { customer: '# 7001 Mia' }, { number: '12' }, { number: '7100a' }, { number: 7100 }, { deliveryOn: '2027-02-31' }, { installOn: 'soon' }]) assert.equal(await code(over), 400, JSON.stringify(over));
  assert.equal(jobsIn(db).length, 0);
  for (const action of ['job-add', 'job-days', 'job-remove']) {
    assert.equal(SHOP_ACTIONS.includes(action), false);
    assert.equal(shopMayCall({ method: 'POST', url: '/api/admin-settings', query: { resource: 'production', action } }), false);
    assert.equal((await call(db, action, null, { method: 'GET' })).code, 405);
    assert.equal((await call(db, action, NEW, { mode: 'live' })).code, 403);
  }
  assert.equal(await code({ number: ' #7100 ', customer: 'Mia (Mock) Worth' }), 200);
  assert.equal(jobsIn(db)[0].job_name, '# 7100 - Mia Mock Worth ( Repair drawer )');
});

await check('the deposit is paid later: by number it is the same job, and Financial decides the days', async () => {
  const db = fresh();
  const deals = db.tables.payment_schedule; db.tables.payment_schedule = [];
  assert.equal((await call(db, 'job-add', { ...NEW, number: '7001' })).code, 200);
  db.tables.payment_schedule = deals;
  assert.equal((await call(db, 'ready')).body.deals.length, 0);
  assert.equal((await call(db, 'job-start', { dealId: '11' })).code, 409);
  const [job] = await listFrom(db);
  assert.deepEqual([job.hasDeal, job.installs.length, job.installs[0].deliveryOn, job.installs[0].fromFinance], [true, 1, '2027-02-01', true]);
  assert.equal((await call(db, 'job-days', { rowId: NEW.id, changes: { installOn: '2027-02-12' } })).code, 409);
  assert.equal((await call(db, 'job-remove', { rowId: NEW.id })).code, 409, 'a job with a deal stays');
});

await check('the deposit is paid later, no number: it is asked, and after "same" Financial decides the days', async () => {
  const db = fresh({ dev_production_jobs: [row(6900)], qb_txn: [{ txn_type: 'Invoice', doc_number: '7001', customer_id: 'c1' }, { txn_type: 'Invoice', doc_number: '6900', customer_id: 'c1' }] });
  await call(db, 'job-add', { ...NEW, customer: 'Sampel Person', number: '' });
  const ask = async () => (await call(db, 'ready')).body.deals.map((d) => d.maybe.map((m) => m.jobRef));
  const ref = jobsIn(db)[1].job_ref;
  assert.deepEqual(await ask(), [[ref, '#6900']], 'an old job of the customer does not push it out');
  await call(db, 'job-details', { rowId: NEW.id, changes: { stage: 'finished' } });
  assert.deepEqual(await ask(), [[ref, '#6900']], 'also when the job is finished before the deposit is paid');
  db.tables.dev_job_links.push(link(ref, '11'));
  assert.deepEqual(await ask(), []);
  const mine = async () => (await listFrom(db)).find((j) => j.rowId === NEW.id);
  assert.deepEqual([(await mine()).installs.map((e) => [e.deliveryOn, e.fromFinance])], [[['2027-02-01', true]]]);
  db.tables.payment_schedule.forEach((r) => { r.delivery_date = null; });
  assert.equal((await mine()).installs[0].deliveryOn, '2027-02-10', 'no date there yet: the one typed stays in sight');
  assert.equal(missingOf({ ...(await mine()), hasDeal: true, stage: 'shop' }, TODAY).some((m) => m.key === 'date'), false);
});

await check('a deal is never offered a job that has its own, and a repair does not swallow the customer\'s deal', async () => {
  const db = fresh({ dev_production_jobs: [row(6999, { origin: 'portal', deal_id: '99' })], qb_txn: ['7001', '7100', '6999'].map((n) => ({ txn_type: 'Invoice', doc_number: n, customer_id: 'c1' })) });
  await call(db, 'job-add', { ...NEW, customer: 'Other Name' });
  const { deals } = (await call(db, 'ready')).body;
  assert.deepEqual(deals.map((d) => [d.dealId, d.maybe.map((m) => m.jobRef)]), [['11', ['#7100']]]);
  assert.equal((await listFrom(db)).find((j) => j.jobRef === '#7100').hasDeal, false);
});

await check('days on the job page: set, changed, cleared, and loading the sheets leaves them and the job alone', async () => {
  const db = fresh(NO_DEALS);
  await call(db, 'job-add', { ...NEW, deliveryOn: null });
  assert.equal(db.tables.dev_install_events.length, 0);
  const days = async (changes) => { assert.equal((await call(db, 'job-days', { rowId: NEW.id, changes })).code, 200); const [j] = await listFrom(db); return [j.installs[0]?.deliveryOn ?? null, j.installs[0]?.installOn ?? null]; };
  assert.deepEqual(await days({ deliveryOn: '2027-02-10' }), ['2027-02-10', null]);
  assert.deepEqual(await days({ installOn: '2027-02-12' }), ['2027-02-10', '2027-02-12']);
  assert.deepEqual(await days({ deliveryOn: null }), [null, '2027-02-12']);
  const before = structuredClone([db.tables.dev_production_jobs[0], db.tables.dev_install_events[0]]);
  // A whole load of both sheets, with other jobs, one of them with a schedule row under the same number.
  const { origin: _o, deal_id: _d, id: _i, ...sheetJob } = row(6);
  await writeNormalized({ supabase: db, table: 'dev_production_jobs', rows: [sheetJob] });
  const event = installEventFrom({ row_id: uid(77), raw: { cells: { 'Job Name': '# 7100 - Mia Mockworth', 'Install Date': '01/20/2027' }, job_number: '7100' }, removed_at: null });
  const w = await writeNormalized({ supabase: db, table: 'dev_install_events', rows: [event] });
  assert.equal(w.inserted, 1);
  assert.deepEqual([db.tables.dev_production_jobs[0], db.tables.dev_install_events[0]], before);
  db.tables.dev_install_events[1].install_on = '2027-01-20';
  assert.deepEqual((await listFrom(db)).find((j) => j.rowId === NEW.id).installs.map((e) => e.installOn), ['2027-02-12'], 'the day typed here wins over the schedule sheet');
  db.tables.dev_install_events.pop();
  assert.deepEqual(await days({ installOn: null }), [null, null]);
  assert.deepEqual(missingOf((await listFrom(db)).find((j) => j.rowId === NEW.id), TODAY).filter((m) => m.key === 'date').map((m) => m.text), ['Set the day']);
  assert.equal(fieldsOf(db).filter((f) => f.startsWith('day.')).length, 4);
  assert.equal((await call(fresh({ ...NO_DEALS, dev_production_jobs: [row(1)] }), 'job-days', { rowId: uid(1), changes: { installOn: '2027-02-12' } })).code, 409, 'not for a job of the sheet');
  // What the page shows before the list is read again.
  const j = withOwnDay({ installs: [] }, { deliveryOn: '2027-02-10' });
  assert.deepEqual(withOwnDay(j, { installOn: '2027-02-12' }).installs.map((e) => [e.own, e.deliveryOn, e.installOn]), [[true, '2027-02-10', '2027-02-12']]);
});

await check('take a job off: says what is open, then it is gone everywhere, and its number is free again', async () => {
  const db = fresh(NO_DEALS);
  await call(db, 'job-add', NEW);
  db.tables.dev_job_invoices.push({ id: 1, job_ref: '#7100', invoice_number: '7101', is_primary: false, removed_at: null });
  await call(db, 'item-save', { id: uid(1), rowId: NEW.id, text: 'pull' }); await call(db, 'visit-save', { id: uid(2), rowId: NEW.id });
  await call(db, 'order-save', { rowId: NEW.id, kind: 'hardware', changes: { orderedOn: '2026-01-02' } });
  const off = (seen) => call(db, 'job-remove', { rowId: NEW.id, seen });
  const first = await off();
  assert.deepEqual([first.code, first.body.open], [409, '1 on the punch list; a return visit; hardware still to come']);
  await call(db, 'item-save', { id: uid(3), rowId: NEW.id, text: 'door' });
  assert.equal((await off(first.body.open)).code, 409, 'something came in since: it is said again');
  assert.equal(jobsIn(db).length, 1);
  assert.equal((await off('2 on the punch list; a return visit; hardware still to come')).code, 200);
  assert.deepEqual([jobsIn(db).length, (await listFrom(db)).length, looseVisits(await readPortal(db, (n) => `dev_${n}`)).length], [0, 0, 0]);
  for (const f of ['removed_at', 'day.removed_at', 'invoice 7101.removed_at']) assert.ok(fieldsOf(db).includes(f), f);
  const logged = fieldsOf(db).length;
  assert.equal((await off()).code, 200); assert.equal(fieldsOf(db).length, logged, 'saying it twice is fine');
  for (const [action, body] of [['job-add', NEW], ['job-details', { rowId: NEW.id, changes: { note: 'x' } }], ['job-days', { rowId: NEW.id, changes: { installOn: null } }], ['order-arrived', { rowId: NEW.id, kind: 'doors', done: true }]]) {
    const r = await call(db, action, body); assert.deepEqual([r.code, r.body.error], [409, 'This job was taken off'], action);
  }
  assert.equal((await call(db, 'job-add', { ...NEW, id: uid(902), deliveryOn: null })).code, 200);
  assert.deepEqual((await listFrom(db)).map((j) => [j.rowId, j.installs.length]), [[uid(902), 0]]);
});

await check('take a job off: never one of the sheet or of a deal, and stopping halfway is finished the next time', async () => {
  const db = fresh({ ...NO_DEALS, dev_production_jobs: [row(1), row(2, { origin: 'portal', deal_id: '5' })] });
  assert.equal((await call(db, 'job-remove', { rowId: uid(1) })).code, 409); assert.equal((await call(db, 'job-remove', { rowId: uid(2) })).code, 409);
  assert.equal(jobsIn(db).length, 2);
  await call(db, 'job-add', NEW);
  const real = db.from; // the write to the days fails once
  db.from = (n) => { const api = real(n); if (n === 'dev_install_events') { const u = api.update; api.update = (r) => { u(r); api.then = (ok) => ok({ data: null, error: { message: 'down' } }); return api; }; } return api; };
  assert.equal((await call(db, 'job-remove', { rowId: NEW.id })).code, 502);
  db.from = real;
  assert.equal((await call(db, 'job-remove', { rowId: NEW.id })).code, 200);
  assert.ok(db.tables.dev_install_events[0].removed_at);
});

const REF = 'P-aaaaaaaa';
const NONUM = { id: 'aaaaaaaa-0000-4000-8000-000000000001', customer: 'Mia Mockworth', work: 'Repair' };
const edit = (db, body) => call(db, 'invoice-edit', { jobRef: REF, source: 'manual', ...body });
const numbersOn = (db, ref) => db.tables.dev_job_invoices.filter((r) => r.job_ref === ref && !r.removed_at).map((r) => r.invoice_number);

await check('invoices box: a number in the name or ref of another job is refused, zeros in front or not; jobs that share one already stay', async () => {
  const db = fresh({ ...NO_DEALS, dev_production_jobs: [row(6001), row(6103, { job_name: '# 6103 / 6104 - Sample Person' }), row(6200)] });
  const add = (n) => call(db, 'invoice-edit', { jobRef: '#6200', op: 'add', numbers: [n], source: 'manual' });
  for (const n of ['6001', '06001', '#6001', '6104']) { const r = await add(n); assert.equal(r.code, 409, n); assert.match(r.body.error, /is already on the job Sample Person/); }
  assert.deepEqual(numbersOn(db, '#6200'), [], 'nothing half written');
  assert.equal((await call(db, 'job-add', { ...NEW, number: '06001' })).code, 409, 'the same check in "Add a job"');
  assert.equal((await add('06300')).code, 200); assert.deepEqual(numbersOn(db, '#6200'), ['6200', '6300']);
  const shared = fresh({ ...NO_DEALS, dev_production_jobs: [row(6001), row(6002, { job_name: '# 6002 / 6001 - Sample Person' })] });
  assert.equal((await call(shared, 'invoice-edit', { jobRef: '#6002', op: 'add', numbers: ['6005'], source: 'manual' })).code, 200);
  assert.equal((await listFrom(shared)).length, 2);
});

await check('a number of a deal is asked before a job typed in by hand takes it, also with no deposit paid, and never with an amount', async () => {
  for (const paid of [true, false]) {
    const db = fresh({ dev_production_jobs: [], qb_txn: [{ txn_type: 'Invoice', doc_number: '7001', customer_id: 'c1', total_amt: 4321 }], qb_customer: [{ id: 'c1', display_name: 'Dee Samplesen' }] });
    if (!paid) db.tables.payment_schedule.forEach((r) => { r.status = 'Pending'; r.paid_date = null; r.qb_paid_amount = 0; });
    const asked = await call(db, 'job-add', { ...NEW, number: '7001' });
    assert.deepEqual([asked.code, Object.keys(asked.body).sort(), asked.body.deal.id, jobsIn(db).length], [409, ['deal', 'error'], '11', 0]);
    assert.match(asked.body.error, new RegExp(`#7001 is an invoice of ${asked.body.deal.name}`)); assert.equal(JSON.stringify(asked.body).includes('4321'), false);
    assert.equal((await call(db, 'job-add', { ...NEW, number: '7001', isDeal: '99' })).code, 409, 'yes to another deal is no yes');
    assert.equal((await call(db, 'job-add', { ...NEW, number: '7001', isDeal: '11' })).code, 200);
    assert.deepEqual(db.tables.dev_job_links.map((l) => [l.external_id, l.status]), [['11', 'confirmed']]);
    assert.equal((await listFrom(db))[0].hasDeal, true);
    assert.equal((await call(db, 'job-add', { ...NEW, number: '7001', isDeal: '11' })).code, 200, 'sent twice');
  }
  const db = fresh({ dev_production_jobs: [] });
  await call(db, 'job-add', NONUM);
  const asked = await edit(db, { op: 'add', numbers: ['7001'] });
  assert.deepEqual([asked.code, asked.body.deal.id, numbersOn(db, REF)], [409, '11', []]);
  assert.equal((await edit(db, { op: 'add', numbers: ['7001'], isDeal: '11' })).code, 200);
  assert.deepEqual([numbersOn(db, REF), (await call(db, 'ready')).body.deals.length], [['7001'], 0]);
  assert.ok(fieldsOf(db).some((f) => f.startsWith('deal ')) && fieldsOf(db).some((f) => f.startsWith('invoice ')), 'written down');
});

await check('a wrong number can be taken off a job typed in by hand, or its deal said no to: the days and "take off" are back, and so is the deal', async () => {
  for (const way of ['remove', 'reject', 'unlink']) {
    const db = fresh({ dev_production_jobs: [] });
    await call(db, 'job-add', { ...NONUM, deliveryOn: '2027-02-10' });
    await edit(db, { op: 'add', numbers: ['7001'], isDeal: '11' });
    assert.equal((await call(db, 'job-remove', { rowId: NONUM.id })).code, 409);
    const r = way === 'remove' ? await edit(db, { op: 'remove', number: '7001' }) : await call(db, 'link-decide', { jobRef: REF, dealId: '11', decision: way, basis: 'invoice number' });
    assert.equal(r.code, 200, way);
    const [job] = await listFrom(db);
    assert.deepEqual([job.hasDeal, numbersOn(db, REF), job.installs[0].deliveryOn], [false, [], '2027-02-10'], way);
    const { deals } = (await call(db, 'ready')).body;
    assert.deepEqual([deals.map((d) => d.dealId), deals[0].maybe], [['11'], []], way);
    assert.equal((await call(db, 'job-days', { rowId: NONUM.id, changes: { deliveryOn: '2027-02-11' } })).code, 200);
    assert.equal((await call(db, 'job-remove', { rowId: NONUM.id })).code, 200);
  }
  const db = fresh({ ...NO_DEALS, dev_production_jobs: [row(6200)] });
  await call(db, 'invoice-edit', { jobRef: '#6200', op: 'primary', number: '6200' });
  assert.equal((await call(db, 'invoice-edit', { jobRef: '#6200', op: 'remove', number: '6200' })).code, 400, 'a job of the sheet keeps its own');
  // The page shows the deal that came with a later number, so that it can be said no to.
  const groups = scheduleGroups(deal('11', '7001'));
  const invoiceRows = [{ job_ref: REF, invoice_number: '7001', is_primary: true, removed_at: null }];
  const at = (job, links = []) => resolveLinks([{ jobRef: REF, isTemp: true, ...job }], { links, groups, invoiceRows }).get(REF);
  assert.deepEqual([at({ origin: 'portal' }).state, at({ origin: 'portal' }).dealId, at({}).state, at({ origin: 'portal' }, [link(REF, '11', 'rejected')]).state], ['suggested', '11', 'unlinked', 'unlinked']);
});

await check('typed days never vanish: not behind a completed row of the schedule sheet, and Financial wins each day by itself', async () => {
  const db = fresh(NO_DEALS);
  await call(db, 'job-add', { ...NEW, installOn: '2027-02-12' });
  db.tables.dev_install_events.push({ id: 99, source_row_id: uid(77), job_ref: '#7100', job_name: 'x', details: 'Installation', delivery_on: null, install_on: '2026-03-01', completed: true, removed_at: null });
  const mine = async () => (await listFrom(db)).find((j) => j.rowId === NEW.id);
  const open = async () => (await mine()).installs.filter((e) => !e.completed).map((e) => [e.deliveryOn, e.installOn]);
  assert.deepEqual([await open(), isInstalled(await mine())], [[['2027-02-10', '2027-02-12']], false]);
  await call(db, 'job-days', { rowId: NEW.id, changes: { deliveryOn: null, installOn: null } });
  assert.equal(isInstalled(await mine()), false, 'also with no day typed');
  db.tables.dev_install_events.pop();
  await call(db, 'job-days', { rowId: NEW.id, changes: { deliveryOn: '2027-02-10', installOn: '2027-02-12' } });
  db.tables.payment_schedule = deal('11', '7100', { delivery_date: '2027-02-01', install_date: null });
  const [e] = (await mine()).installs;
  assert.deepEqual([e.deliveryOn, e.installOn, e.finance.installOn, e.typed], ['2027-02-01', '2027-02-12', null, { deliveryOn: '2027-02-10', installOn: '2027-02-12' }]);
});

await check('add a job with no number: a name like one in the shop or typed in is asked, at most 3, and "a new job" is the answer', async () => {
  const db = fresh({ ...NO_DEALS, dev_production_jobs: [row(6001, { job_name: '# 6001 - Mia Mockworth ( Kitchen )' })], dev_job_details: [{ job_row_id: uid(6001), stage: 'shop' }] });
  const asked = await call(db, 'job-add', NONUM);
  assert.deepEqual([asked.code, asked.body.jobs.map((j) => j.rowId), jobsIn(db).length], [409, [uid(6001)], 1]);
  for (let i = 1; i <= 4; i += 1) assert.equal((await call(db, 'job-add', { ...NONUM, id: `aaaaaaa${i}-0000-4000-8000-000000000001`, isNew: true })).code, 200);
  assert.equal((await call(db, 'job-add', NONUM)).body.jobs.length, 3);
  assert.equal((await call(db, 'job-add', { ...NONUM, customer: 'Zed Unlike' })).code, 200);
});

await check('a new or cleared delivery day asks the customer again', async () => {
  const db = fresh(NO_DEALS);
  await call(db, 'job-add', NEW);
  const says = () => db.tables.dev_job_details[0].confirmed;
  const day = async (changes) => (await call(db, 'job-days', { rowId: NEW.id, changes })).body.confirmed;
  const yes = () => call(db, 'job-details', { rowId: NEW.id, changes: { confirmed: true } });
  await yes();
  assert.deepEqual([await day({ installOn: '2027-02-20' }), says()], [undefined, true]);
  assert.deepEqual([await day({ deliveryOn: '2027-02-10' }), says()], [undefined, true], 'the same day again');
  assert.deepEqual([await day({ deliveryOn: '2027-02-11' }), says()], [false, false]);
  await yes();
  assert.deepEqual([await day({ deliveryOn: null }), says()], [false, false]);
  assert.deepEqual([await day({ deliveryOn: '2027-02-11', confirmed: true }), says()], [true, true], '"Undo" brings both back');
  assert.ok(db.tables.dev_job_changes.filter((c) => c.field === 'confirmed').length >= 4);
});

await check('a job taken off keeps its parts lists, and a later job with the number does not get them', async () => {
  const db = fresh(NO_DEALS);
  await call(db, 'job-add', NEW);
  db.tables.dev_order_captures = [{ id: uid(50), job_ref: '#7100', status: 'saved', removed_at: null }];
  db.tables.dev_hardware_parts = [{ id: 1, order_source_row_id: uid(50), job_ref: '#7100', line_no: 1, part_name: 'hinge', removed_at: null }];
  const first = await call(db, 'job-remove', { rowId: NEW.id });
  assert.match(first.body.open, /a parts list/);
  assert.equal((await call(db, 'job-remove', { rowId: NEW.id, seen: first.body.open })).code, 200);
  await call(db, 'job-add', { ...NEW, id: uid(902) });
  const [list] = db.tables.dev_order_captures; const [part] = db.tables.dev_hardware_parts;
  assert.deepEqual([list.removed_at, list.job_ref === part.job_ref, jobsIn(db).some((j) => j.job_ref === list.job_ref)], [null, true, false]);
});

await check('names: a customer starting with a number next to an invoice number; names of the sheet read as before', () => {
  const mine = (name, over) => { const n = nameParts({ name, origin: 'portal', ...over }); return [n.who, n.rooms, n.number]; };
  assert.deepEqual(mine('# 7100 - 12 Oaks ( Repair )'), ['12 Oaks', 'Repair', '7100']);
  assert.deepEqual(mine('# 7100 / 7101 - 3-Day Blinds'), ['3-Day Blinds', '', '7100 / 7101']);
  assert.deepEqual(mine('12 Oaks', { primaryInvoice: '7100' }), ['12 Oaks', '', '7100']);
  assert.equal(nameParts({ jobRef: REF }).who, 'No number');
  const oaks = { jobRef: '#7100', isTemp: false, origin: 'portal', name: '# 7100 - 123 Oaks' };
  assert.deepEqual(jobNumbers(oaks), ['7100']);
});

await check('the number went to someone else: a retry says who has it; a number left on a job that is gone is said in words', async () => {
  const db = fresh(NO_DEALS);
  const both = await Promise.all([call(db, 'job-add', NEW), call(db, 'job-add', { ...NEW, id: uid(900), customer: 'Lou Laterman' })]);
  const lost = both[0].code === 409 ? NEW : { ...NEW, id: uid(900), customer: 'Lou Laterman' };
  const again = await call(db, 'job-add', lost);
  assert.equal(again.code, 409); assert.match(again.body.error, /#7100 is already on the job (Mia Mockworth|Lou Laterman)/);
  const left = fresh({ ...NO_DEALS, dev_production_jobs: [row(6200), row(6900, { removed_at: 'x' })], dev_job_invoices: [{ id: 1, job_ref: '#6900', invoice_number: '7800', is_primary: false, removed_at: null }] });
  for (const r of [await call(left, 'invoice-edit', { jobRef: '#6200', op: 'add', numbers: ['7800'], source: 'manual' }), await call(left, 'job-add', { ...NEW, number: '7800' })]) {
    assert.equal(r.code, 409); assert.match(r.body.error, /#7800 is still on Sample Person.*not in the list any more/);
  }
});

await check('a deal with more than 3 jobs it could be says how many more', () => {
  const jobs = [1, 2, 3, 4, 5].map((n) => ({ id: n, jobRef: `P-${n}`, isTemp: true, origin: 'portal', name: 'Bob Sampleton', inShop: true }));
  const r = maybeSameJobs({ name: 'Bob Sampleton' }, { jobs, matched: new Map() });
  assert.deepEqual([r.maybe.length, r.more], [3, 2]);
});

await check('the form of "Add a job": kept while the page is away, one id until it is added, and gone for someone else', async () => {
  let user = 'a'; let n = 0; const sent = []; const answers = [];
  const form = createAddForm({ user: () => user, newId: () => `id${n += 1}`, send: (job) => { sent.push(job); return new Promise((ok) => { answers.push(ok); }); } });
  form.open(); assert.equal(form.typed(), false); form.change('customer', 'Mia Mock'); form.change('number', '7001'); assert.equal(form.typed(), true);
  let done = form.submit(); assert.equal(form.get().sending, true); assert.equal(await form.submit(), null, 'one at a time');
  answers.shift()({ error: 'No connection', lost: true }); await done;
  assert.deepEqual([form.get().form.customer, form.get().problem.lost, form.get().id], ['Mia Mock', true, 'id1']);
  done = form.submit(); answers.shift()({ error: '#7001 is an invoice of X', deal: { id: '11', name: 'X' } }); await done;
  done = form.submit({ isDeal: '11' }); answers.shift()({ error: 'No connection', lost: true }); await done;
  done = form.submit(); answers.shift()({ rowId: 'id1' });
  assert.equal(await done, 'id1'); assert.deepEqual(sent.map((s) => [s.id, s.isDeal]), [['id1', undefined], ['id1', undefined], ['id1', '11'], ['id1', '11']]);
  assert.deepEqual([form.get().form, form.get().added.name, form.typed()], [null, 'Mia Mock', false]);
  form.open(); form.change('customer', 'B'); done = form.submit(); answers.shift()({ error: 'taken', job: { rowId: 'x' } }); await done;
  assert.equal(form.get().id, 'id3', 'a new one after "it is on that job"');
  form.change('number', '1'); user = 'b'; form.forUser(); assert.equal(form.get().form, null);
});

await check('saves of a job that was taken off are dropped, waiting, failed or sent later', async () => {
  const q = createQueue(); const ran = [];
  const add = (key, over, fail) => q.save({ key, label: key, ...over, run: async () => { ran.push(key); if (fail) throw new Error('no'); } });
  await add('a', { rowId: 'j1' }, true); await add('b', { visitId: 'v1' }, true); await add('c', { rowId: 'j2' }, true);
  const waiting = add('d', { rowId: 'j1' }); q.drop(['j1', 'v1']); await waiting; await add('e', { rowId: 'j1' });
  assert.deepEqual([q.get().unsaved.map((u) => u.key), q.get().pending, ran], [['c'], 0, ['a', 'b', 'c']]);
});

await check('invoices box: the own number of a sheet job can be taken off and put back', async () => {
  const db = fresh({ ...NO_DEALS, dev_production_jobs: [row(6001)] });
  const go = async (op, n) => { const r = await call(db, 'invoice-edit', { jobRef: '#6001', op, source: 'manual', ...(op === 'add' ? { numbers: [n] } : { number: n }) }); assert.equal(r.code, 200, `${op} ${n}: ${r.body.error}`); };
  await go('add', '7101'); await go('primary', '7101'); await go('remove', '6001');
  assert.deepEqual(numbersOn(db, '#6001'), ['7101']);
  await go('add', '6001');
  assert.deepEqual(numbersOn(db, '#6001').sort(), ['6001', '7101']);
});

await check('take a job off: the last answer lost, nothing comes back for the next job; a day typed after a half-done one shows', async () => {
  const db = fresh(NO_DEALS);
  await call(db, 'job-add', { ...NEW, deliveryOn: '2027-02-03' });
  const real = db.from; // saved, but the answer is an error
  db.from = (n) => { const api = real(n); if (n === 'dev_production_jobs') { const u = api.update; api.update = (r) => { u(r); const { then } = api; api.then = (ok, no) => then(() => ok({ data: null, error: { message: 'lost' } }), no); return api; }; } return api; };
  assert.equal((await call(db, 'job-remove', { rowId: NEW.id })).code, 200);
  db.from = real;
  assert.ok(db.tables.dev_install_events[0].removed_at); assert.equal(jobsIn(db).length, 0);

  const half = fresh(NO_DEALS);
  await call(half, 'job-add', { ...NEW, deliveryOn: '2027-02-03' });
  half.tables.dev_install_events[0].removed_at = 'x'; // the putting back failed
  assert.equal((await call(half, 'job-days', { rowId: NEW.id, changes: { deliveryOn: '2027-02-03' } })).code, 200);
  assert.deepEqual([half.tables.dev_install_events[0].removed_at, half.tables.dev_install_events[0].delivery_on], [null, '2027-02-03']);
});

await check('the test lead: only on the preview, startable, removable, and back again; real deals stay', async () => {
  const id = '990000099001';
  const db = fresh({ payment_schedule: deal('11', '7001') });
  assert.deepEqual((await call(db, 'ready')).body.deals.map((d) => d.dealId), ['11']); // the live site
  assert.equal((await call(db, 'job-start', { dealId: id })).code, 409);
  process.env.READ_ONLY_PREVIEW = '1';
  try {
    const waiting = async () => (await call(db, 'ready')).body.deals.map((d) => d.dealId).sort();
    assert.deepEqual(await waiting(), ['11', id]);
    for (let i = 0; i < 2; i++) {
      const { rowId, created } = (await call(db, 'job-start', { dealId: id })).body;
      assert.equal(created, true);
      assert.deepEqual(await waiting(), ['11']);
      assert.equal((await call(db, 'link-decide', { jobRef: '#99001', dealId: '11', room: null, decision: 'confirm', basis: 'manual' })).code, 409);
      assert.equal((await call(db, 'job-remove', { rowId })).code, 200);
      assert.deepEqual(await waiting(), ['11', id]);
    }
    assert.equal((await call(db, 'job-add', { ...NEW, number: '99001', isDeal: id })).code, 409); // no other job becomes the test lead's
    const real = (await call(db, 'job-start', { dealId: '11' })).body.rowId;
    assert.equal((await call(db, 'job-remove', { rowId: real })).code, 409);
  } finally { delete process.env.READ_ONLY_PREVIEW; }
});

await check('small ones', () => {
  assert.equal(shortDealName('Design Consultation – Sample Person'), 'Sample Person');
  assert.equal(shopToday(new Date('2027-01-11T03:00:00Z')), '2027-01-10');
  const jobs = [{ jobRef: '#1', dealId: '5' }, { jobRef: '#2', dealId: '6' }];
  assert.deepEqual(withPortalLinks([{ system: 'hubspot_deal', job_ref: '#2', external_id: '6', status: 'rejected' }], jobs).map((l) => [l.job_ref, l.status]), [['#2', 'rejected'], ['#1', 'confirmed']]);
});

if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log('ALL PASSED');
