// Checks jobs kept in the portal (db/production/014) on made-up rows and a made-up database. Run: node scripts/test-production-portal.mjs
import assert from 'node:assert/strict';
import {
  PORTAL_STEPS, applyPortal, applyStage, arrivedChange, cleanChanges, handlePortal, isMissingTable, looseVisits, maybeSameJob, orderLine,
  portalJobRow, punchFrom, readPortal, readyDeals, seedOrder, shopToday, splitContact, withPortalLinks, withoutDoubles,
} from '../api/_lib/productionPortal.js';
import { buildJobList, shapeForShop } from '../api/_lib/productionJobs.js';
import { writeNormalized } from '../api/_lib/productionNormalize.js';
import { shopMayCall } from '../api/_lib/auth.js';
import { SHOP_ACTIONS } from '../api/_lib/production.js';
import { activeJobs, dueInfo, jobNeeds, jobStations, orderState, stepBlocked } from '../src/components/production/shopStages.js';
import { missingOf, officeSections, shortDealName } from '../src/components/production/jobRules.js';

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
        if (name === 'dev_production_jobs' && rows.some((r) => t.some((x) => x.deal_id === r.deal_id && !x.removed_at))) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        t.push(...rows.map((r) => ({ removed_at: null, id: r.id ?? t.length + 1, ...r }))); out = rows;
      } else if (q.op === 'upsert') {
        const keys = q.opt.onConflict.split(',');
        out = [q.rows].flat().map((r) => {
          const old = t.find((x) => keys.every((k) => x[k] === r[k]));
          if (old) return q.opt.ignoreDuplicates ? old : Object.assign(old, r);
          const made = { removed_at: null, done: false, ...r }; t.push(made); return made;
        });
      } else if (q.op === 'update') { out = hit(); out.forEach((r) => Object.assign(r, q.rows)); } else out = hit();
      return { data: q.one ? structuredClone(out[0] ?? null) : structuredClone(out), error: null };
    };
    const api = {
      select: () => api, order: () => api, limit: () => api,
      range: (a) => { q.page = a; return api; },
      eq: (c, v) => { q.filters.push((r) => r[c] === v); return api; }, is: (c, v) => { q.filters.push((r) => (r[c] ?? null) === v); return api; },
      in: (c, v) => { q.filters.push((r) => v.includes(r[c])); return api; },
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
  dev_job_details: [], dev_job_orders: [], dev_job_visits: [], dev_job_items: [], dev_job_changes: [],
  payment_schedule: deal('11', '7001', { delivery_date: '2027-02-01' }), qb_txn: [{ txn_type: 'Invoice', doc_number: '7001', customer_id: 'c1' }], qb_customer: [{ id: 'c1', display_name: 'Sample Person' }], ...over,
});
async function call(db, action, body, { method = body ? 'POST' : 'GET', mode = 'dev' } = {}) {
  const r = { code: 0, body: null };
  const res = { setHeader() {}, status(c) { r.code = c; return res; }, json(b) { r.body = b; return res; } };
  await handlePortal({ method, query: { action }, body }, res, { user: { name: 'Tester' } }, { tbl: (n) => `dev_${n}`, tableMode: () => mode, db });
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
  assert.equal(maybeSameJob({ name: 'Someone Else' }, { jobs: old(false), matched: new Map(), customerNumbers: ['6900', '7001'] }).jobRef, '#6900');
  const noNumber = [{ id: 1, isTemp: true, inShop: true, jobRef: 'T27-X', name: '#   - Ann Sampleton ( Bath )' }];
  assert.equal(maybeSameJob({ name: 'Bob Sampleton' }, { jobs: noNumber, matched: new Map() }).jobRef, 'T27-X');
  assert.equal(maybeSameJob({ name: 'Bob Other' }, { jobs: noNumber, matched: new Map() }), null);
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
  assert.equal(stepBlocked({ ...job, punch: punch.map((i) => ({ ...i, done: true })) }, 'Punch list done', true), null);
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
  assert.equal((await call(db, 'visit-save', { id: uid(60), changes: { done: true } })).body.visit.doneBy, 'Tester');
});

await check('the shop sign-in may say "here" and tick punch items, and nothing else of this', () => {
  assert.deepEqual(SHOP_ACTIONS, ['shop-jobs', 'step-set', 'order-arrived', 'item-tick']);
  const may = (method, action) => shopMayCall({ method, url: '/api/admin-settings?x', query: { resource: 'production', action } });
  for (const a of ['order-arrived', 'item-tick']) { assert.equal(may('POST', a), true); assert.equal(may('GET', a), false); }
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

await check('small ones', () => {
  assert.equal(shortDealName('Design Consultation – Sample Person'), 'Sample Person');
  assert.equal(shopToday(new Date('2027-01-11T03:00:00Z')), '2027-01-10');
  const jobs = [{ jobRef: '#1', dealId: '5' }, { jobRef: '#2', dealId: '6' }];
  assert.deepEqual(withPortalLinks([{ system: 'hubspot_deal', job_ref: '#2', external_id: '6', status: 'rejected' }], jobs).map((l) => [l.job_ref, l.status]), [['#2', 'rejected'], ['#1', 'confirmed']]);
});

if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log('ALL PASSED');
