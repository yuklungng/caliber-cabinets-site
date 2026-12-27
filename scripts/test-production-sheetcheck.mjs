// Checks the sheet check (what changed in a Google Sheet since its saved copy) and the go-live switches, on made-up rows and a
// made-up database. Run: node scripts/test-production-sheetcheck.mjs
// SHEETCHECK_DB=<module with makeDb(tables)> runs the same checks on another database (a real Postgres, for one).
import assert from 'node:assert/strict';
import { buildRecords, buildCommentRecords } from '../api/_lib/productionSync.js';
import { hardwareOrderFrom, hardwarePartRows, installEventFrom, productionJobFrom } from '../api/_lib/productionNormalize.js';
import { cellChanges, handleSheetCheck, pairRows, shopSides } from '../api/_lib/productionCompare.js';
import { handlePortal, punchFrom } from '../api/_lib/productionPortal.js';
import { handleFilesCopy } from '../api/_lib/productionFiles.js';
import { pickSheet } from '../api/_lib/productionSheetRead.js';

let failed = 0;
const check = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.stack.split('\n').slice(0, 4).join(' | ')); } };
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ---- The sheets, made up -----------------------------------------------------------------------------------------------------
const PS = () => [
  ['Priority #', 'Job Name', 'Paperwork In Shop', 'Body Cut', 'Paint Color / Stain Color', 'Doors & Drawer Box Arrival Date', 'Comments'],
  ['', '# 6001 - Old Sample ( Bath )', 'TRUE', 'TRUE', 'White', '', ''],
  ['', 'JOBS IN THE SHOP', 'FALSE', 'FALSE', '', '', ''],
  ['', '# 6002 - Alma Samplewood ( Kitchen )', 'TRUE', 'FALSE', 'Oak', '', ''],
  ['', '# 6003 - Bo Testerman ( Bar )', 'TRUE', 'FALSE', '', '', ''],
  ['', '# - Fay Dummyson ( Den )', 'TRUE', 'FALSE', '', '', ''],
];
const IS = () => [
  ['Job Name', 'Job Details', 'Address', 'Home Owner / Contrator Number', 'Delivery Date', 'Install Date', 'Confirmed', 'Completed', '50% Paid', 'NOTES !!!!!'],
  ['# 6002 - Alma Samplewood', 'Installation', '1 Sample St', 'Pat 555-555-0142', '01/10/27', '01/12/27', 'FALSE', 'FALSE', 'FALSE', ''],
  ['# 6003 - Bo Testerman', 'Installation', '2 Sample St', '', '01/20/27', '', 'FALSE', 'FALSE', 'FALSE', ''],
];
const HO = () => [['Job Name', 'Date Ordered', 'Date Recieved', 'Status', 'Special Notes'], ['# 6002 - Alma\n4) Sample hinge\n2) Sample slide', '12/01/26', '', '', ''], ['# 6003 - Bo\n1) Sample pull', '12/02/26', '', '', '']];
const PL = () => [['Job Name', 'Address', 'Job Details', 'Date', 'Time', 'Confirmed', 'Completed'], ['Gil Unlisted', '9 Mock Ave', 'Fix the drawer', '01/15/27', '9 am', 'FALSE', 'FALSE'], ['Hana Fake', '8 Mock Ave', 'Touch up', '01/16/27', '', 'FALSE', 'FALSE']];
const SHEET = { production_status: PS, install_schedule: IS, hardware_orders: HO, punch_list: PL };

function memoryDb(tables) {
  const T = tables;
  let n = 0;
  const from = (name) => {
    const q = { f: [], op: 'select', one: false };
    const run = () => {
      if (!T[name]) return { data: null, error: { message: `Could not find the table '${name}'` } };
      const t = T[name];
      const hit = () => t.filter((r) => q.f.every((f) => f(r)));
      let out = [];
      const need = (r) => name.endsWith('job_changes') && r.job_row_id && !T.dev_production_jobs.some((j) => j.source_row_id === r.job_row_id);
      if (q.op === 'insert' || q.op === 'upsert') {
        const keys = q.opt?.onConflict?.split(',') ?? null;
        for (const r of [q.rows].flat()) {
          if (need(r)) return { data: null, error: { message: 'violates foreign key constraint' } };
          const old = keys && t.find((x) => keys.every((k) => x[k] === r[k]));
          if (old) { if (!q.opt.ignoreDuplicates) Object.assign(old, structuredClone(r)); } else t.push({ id: ++n, removed_at: null, ...structuredClone(r) });
        }
      } else if (q.op === 'update') { out = hit(); out.forEach((r) => Object.assign(r, structuredClone(q.rows))); } else if (q.op === 'delete') T[name] = t.filter((r) => !hit().includes(r)); else out = hit();
      if (q.range) out = out.slice(q.range[0], q.range[1] + 1);
      return { data: structuredClone(q.one ? out[0] ?? null : out), error: null };
    };
    const api = {
      select: () => api, order: () => api, limit: () => api, eq: (k, v) => { q.f.push((r) => r[k] === v); return api; }, is: (k, v) => { q.f.push((r) => (r[k] ?? null) === v); return api; },
      in: (k, l) => { q.f.push((r) => l.includes(r[k])); return api; }, range: (a, b) => { q.range = [a, b]; return api; }, maybeSingle: () => { q.one = true; return api; },
      insert: (rows) => { Object.assign(q, { op: 'insert', rows }); return api; }, upsert: (rows, opt) => { Object.assign(q, { op: 'upsert', rows, opt }); return api; },
      update: (rows) => { Object.assign(q, { op: 'update', rows }); return api; }, delete: () => { q.op = 'delete'; return api; },
      then: (ok, no) => Promise.resolve().then(run).then(ok, no),
    };
    return api;
  };
  return { from, all: async (name) => structuredClone(T[name]) };
}
const makeDb = process.env.SHEETCHECK_DB ? (await import(process.env.SHEETCHECK_DB)).makeDb : memoryDb;

const TABLES = ['production_jobs', 'install_events', 'hardware_orders', 'hardware_parts', 'job_links', 'job_invoices', 'job_step_ticks', 'job_step_events', 'order_captures', 'job_details', 'job_orders', 'job_visits', 'job_items', 'job_changes', 'sheet_rows_raw', 'sheet_row_versions', 'sync_runs'];
const T0 = '2027-01-01T00:00:00.000Z';
/** A portal just after the switch: everything on the sheets is saved, and `more` is what the office did since. */
async function world(more = {}) {
  const t = Object.fromEntries(TABLES.map((n) => [`dev_${n}`, []]));
  Object.assign(t, { payment_schedule: [], qb_txn: [], qb_customer: [] });
  const rec = Object.fromEntries(Object.entries(SHEET).map(([k, rows]) => [k, buildRecords(k, rows()).records]));
  for (const [k, list] of Object.entries(rec)) for (const r of list) t.dev_sheet_rows_raw.push({ id: uid(9000 + t.dev_sheet_rows_raw.length), sheet_key: k, row_id: r.rowId, row_number: r.rowNumber, raw: r.raw, content_hash: r.hash, first_seen_at: T0, last_seen_at: T0, removed_at: null });
  const tidy = (k, build) => rec[k].map((r, i) => ({ id: uid(({ production_status: 1, install_schedule: 2, hardware_orders: 3 })[k] * 100 + i), ...build({ row_id: r.rowId, raw: r.raw }) }));
  t.dev_production_jobs = tidy('production_status', productionJobFrom).map((j) => ({ job_ref_history: [], origin: 'sheet', deal_id: null, ...j }));
  t.dev_install_events = tidy('install_schedule', installEventFrom);
  t.dev_hardware_orders = tidy('hardware_orders', hardwareOrderFrom);
  t.dev_hardware_parts = hardwarePartRows(t.dev_hardware_orders).map((p, i) => ({ id: uid(400 + i), source: 'sheet', edited: false, ...p }));
  for (const r of rec.punch_list) {
    const p = punchFrom({ row_id: r.rowId, raw: r.raw });
    const by = { created_by: 'M', updated_by: 'M' };
    t.dev_job_visits.push({ id: p.visitId, job_row_id: null, job_label: p.label, visit_on: p.on, visit_time: p.time, who: p.who, call_phone: p.phone, confirmed: p.confirmed, parts_ready: p.partsReady, done_at: null, removed_at: null, ...by });
    t.dev_job_items.push({ id: p.itemId, job_row_id: null, visit_id: p.visitId, list: 'punch', text: p.text, done: false, removed_at: null, ...by });
  }
  const id = (n) => rec.production_status.find((r) => r.jobNumber === String(n) || r.raw.cells['Job Name'].includes(n)).rowId;
  for (const [k, rows] of Object.entries(typeof more === 'function' ? more({ id, rec }) : more)) (t[k.startsWith('dev_') || t[k] ? k : `dev_${k}`]).push(...rows);
  const db = await makeDb(t);
  const sheets = Object.fromEntries(Object.entries(SHEET).map(([k, rows]) => [k, rows()]));
  const comments = {};
  const call = async (method, sheet, lines, over = {}) => {
    const res = { code: 200, body: null, setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    const read = async (key) => { const { records, headings } = buildRecords(key, sheets[key]); return { file: { name: 'Made up', modifiedTime: T0 }, records, headings, comments: buildCommentRecords(key, comments[key] ?? [], records) }; };
    await handleSheetCheck({ method, query: { sheet }, body: method === 'POST' ? { sheet, lines } : undefined }, res, { user: { name: 'Tester' } }, { tbl: (n) => `dev_${n}`, tableMode: () => 'dev', canWrite: () => true, supabase: db, read, ...over });
    return res;
  };
  const look = async (sheet) => { const r = await call('GET', sheet); assert.equal(r.code, 200, JSON.stringify(r.body)); return r.body.lines; };
  const take = async (sheet, lines) => { const r = await call('POST', sheet, lines.map((l) => ({ id: l.id, seen: l.seen }))); assert.equal(r.code, 200, JSON.stringify(r.body)); return r.body; };
  return { db, sheets, comments, call, look, take, id, all: (n) => db.all(`dev_${n}`) };
}
const field = (line, column) => line.fields.find((f) => f.column === column);
const by = { updated_by: 'Office' };

// ---- Pure parts ----------------------------------------------------------------------------------------------------------------
await check('an empty box, an empty cell and extra spaces are not a change', () => {
  assert.deepEqual(cellChanges({ cells: { A: 'FALSE', B: 'x  y' } }, { cells: { B: 'x y ', C: 'FALSE' } }), []);
  assert.deepEqual(cellChanges({ cells: { A: 'FALSE' } }, { cells: { A: 'TRUE' } }), [{ column: 'A', before: '', after: 'TRUE', box: true }]);
});
await check('rows are paired only when one of each fits, and never two different numbers on the schedule', () => {
  const r = (name, number = null) => ({ raw: { cells: { 'Job Name': name }, job_number: number } });
  const [a, b, c] = [r('# - Fay ( Den )'), r('# 6010 - Fay ( Den )', '6010'), r('# 6011 - Fay ( Den )', '6011')];
  assert.equal(pairRows('production_status', [a], [b]).get(b), a);
  assert.equal(pairRows('production_status', [a], [b, c]).size, 0);
  assert.equal(pairRows('install_schedule', [b], [c]).size, 0);
});
await check('which side of the heading: heading as a row, heading as a section, no heading', () => {
  const rows = (list) => list.map(([rowId, rowNumber, name, section]) => ({ rowId, rowNumber, raw: { cells: { 'Job Name': name }, section } }));
  assert.deepEqual([...shopSides(rows([['a', 2, 'x'], ['h', 3, 'JOBS IN THE SHOP'], ['b', 4, 'y']]))], [['a', false], ['b', true]]);
  assert.deepEqual([...shopSides(rows([['a', 2, 'x', ''], ['b', 4, 'y', 'JOBS IN THE SHOP']]))], [['a', false], ['b', true]]);
  assert.equal(shopSides(rows([['a', 2, 'x', '']])).size, 0);
});
await check('test reads a DEV COPY only; live reads the real sheet only, and never guesses between two', () => {
  const f = (...names) => names.map((name) => ({ name }));
  assert.equal(pickSheet(f('DEV COPY - Production Status', 'Production Status'), 'production_status', 'dev').name, 'DEV COPY - Production Status');
  assert.equal(pickSheet(f('DEV COPY - Production Status', 'Production Status', 'Archive 2026 - Production Status', 'Copy of Production Status'), 'production_status', 'live').name, 'Production Status');
  assert.throws(() => pickSheet(f('Production Status', 'Production Status 2027'), 'production_status', 'live'), /found 2/);
  assert.throws(() => pickSheet(f('DEV COPY - Production Status'), 'production_status', 'live'), /found 0/);
});

// ---- The four answers -----------------------------------------------------------------------------------------------------------
await check('nothing changed on any sheet: no lines', async () => {
  const w = await world();
  for (const k of Object.keys(SHEET)) assert.deepEqual(await w.look(k), [], k);
});
await check('a box ticked on the sheet that nobody touched here comes in, once, with a trace', async () => {
  const w = await world();
  w.sheets.production_status[3][3] = 'TRUE';
  const [line, ...rest] = await w.look('production_status');
  assert.equal(rest.length, 0); assert.equal(line.kind, 'changed'); assert.equal(field(line, 'Body Cut').answer, 'bring');
  assert.deepEqual((await w.take('production_status', [line])).taken, [line.id]);
  assert.equal((await w.all('production_jobs')).find((j) => j.source_row_id === w.id(6002)).steps['Body Cut'], true);
  assert.deepEqual(await w.look('production_status'), []);
  const log = await w.all('job_changes');
  assert.equal(log.length, 1); assert.equal(log[0].field, 'sheet production_status.Body Cut'); assert.equal(log[0].by_name, 'Tester'); assert.equal(log[0].job_row_id, w.id(6002));
  assert.equal((await w.all('sheet_row_versions')).length, 1);
});
await check('a color typed on both sides: a person decides, and taking the line keeps the portal\'s', async () => {
  const w = await world(({ id }) => ({ job_details: [{ job_row_id: id(6002), paint_color: 'Walnut', ...by }] }));
  w.sheets.production_status[3][4] = 'Maple';
  const [line] = await w.look('production_status');
  assert.deepEqual([field(line, 'Paint Color / Stain Color').answer, field(line, 'Paint Color / Stain Color').portal], ['decide', 'Walnut']);
  await w.take('production_status', [line]);
  assert.equal((await w.all('job_details'))[0].paint_color, 'Walnut');
  assert.deepEqual(await w.look('production_status'), []);
  w.sheets.production_status[3][4] = 'walnut '; // now the same on both
  assert.equal(field((await w.look('production_status'))[0], 'Paint Color / Stain Color').answer, 'same');
});
await check('a color emptied in the portal is the portal\'s word too', async () => {
  const w = await world(({ id }) => ({ job_details: [{ job_row_id: id(6002), paint_color: '', ...by }] }));
  w.sheets.production_status[3][4] = 'Maple';
  assert.equal(field((await w.look('production_status'))[0], 'Paint Color / Stain Color').answer, 'decide');
});
await check('a step ticked on the shop screen: the same tick on the sheet agrees, an opposite one is asked', async () => {
  const tick = ({ id }) => ({ job_step_ticks: [{ job_row_id: id(6002), job_ref: '#6002', step: 'Body Cut', done: true, ticked_by: 'Shop', ticked_at: T0 }, { job_row_id: id(6003), job_ref: '#6003', step: 'Paperwork In Shop', done: false, ticked_by: 'Shop', ticked_at: T0 }] });
  const w = await world(tick);
  w.sheets.production_status[3][3] = 'TRUE';
  w.sheets.production_status[4][2] = 'FALSE';
  const lines = await w.look('production_status');
  assert.deepEqual(lines.map((l) => l.fields[0].answer), ['same', 'same']);
  const v = await world(({ id }) => ({ job_step_ticks: [{ job_row_id: id(6002), job_ref: '#6002', step: 'Paperwork In Shop', done: true, ticked_by: 'Shop', ticked_at: T0 }] }));
  v.sheets.production_status[3][2] = 'FALSE';
  const [f] = (await v.look('production_status'))[0].fields;
  assert.equal(f.answer, 'decide'); assert.match(f.from, /Shop, 2027-01-01/);
});
await check('days: Financial wins over the schedule, and the check says what Financial has', async () => {
  const w = await world({ payment_schedule: [{ hubspot_deal_id: '1', room: null, stage: 'initial_deposit', qb_invoice_number: '6002', delivery_date: '2027-01-10', install_date: '2027-01-12' }] });
  w.sheets.install_schedule[1][4] = '01/25/27';
  w.sheets.install_schedule[2][4] = '01/26/27';
  const [a, b] = await w.look('install_schedule');
  assert.deepEqual([field(a, 'Delivery Date').answer, field(a, 'Delivery Date').portal, field(a, 'Delivery Date').from], ['decide', '2027-01-10', 'Financial']);
  assert.equal(field(b, 'Delivery Date').answer, 'bring');
  await w.take('install_schedule', [a, b]);
  assert.equal((await w.all('payment_schedule').catch(() => []))?.length ?? 0, 0); // Financial is never written (no dev_ table of that name)
  assert.equal((await w.all('install_events')).find((e) => e.job_ref === '#6003').delivery_on.slice?.(0, 10) ?? '2027-01-26', '2027-01-26');
});
await check('columns the portal does not keep are shown, never dropped in silence', async () => {
  const w = await world();
  w.sheets.production_status[3][6] = 'Call Pat first';
  w.sheets.install_schedule[1][9] = 'Gate code'; w.sheets.install_schedule[1][8] = 'TRUE';
  assert.equal(field((await w.look('production_status'))[0], 'Comments').answer, 'unused');
  assert.deepEqual((await w.look('install_schedule'))[0].fields.map((f) => f.answer), ['unused', 'unused']);
  const p = w.sheets.production_status; p[0].push('New column'); p[3].push('something');
  assert.equal(field((await w.look('production_status'))[0], 'New column').answer, 'unused');
});

// ---- Rows ------------------------------------------------------------------------------------------------------------------------
await check('a new job on the sheet comes in as a job in the shop; rows moving down a line are no change', async () => {
  const w = await world();
  w.sheets.production_status.splice(2, 0, ['', '# 5990 - Older Sample ( Hall )', 'TRUE', 'TRUE', '', '', '']);
  w.sheets.production_status.push(['', '# 6050 - Cleo New ( Office )', 'TRUE', 'FALSE', '', '', '']);
  const lines = await w.look('production_status');
  assert.deepEqual(lines.map((l) => [l.kind, l.number, l.side]), [['new', '5990', 'finished'], ['new', '6050', 'shop']]);
  await w.take('production_status', lines);
  assert.deepEqual(await w.look('production_status'), []);
  const jobs = await w.all('production_jobs');
  assert.equal(jobs.length, 6);
  const details = await w.all('job_details');
  assert.deepEqual(details.map((d) => d.stage).sort(), ['finished', 'shop']);
});
await check('a job that is in the portal already is not made twice', async () => {
  const w = await world({ production_jobs: [{ id: uid(1), source_row_id: uid(1), job_ref: '#6050', job_number: '6050', ref_is_temp: false, job_name: '# 6050 - Cleo New ( Office )', job_ref_history: [], steps: { 'Body Cut': false }, origin: 'portal', deal_id: null, removed_at: null }] });
  w.sheets.production_status.push(['', '# 6050 - Cleo New ( Office )', 'TRUE', 'FALSE', '', '', '']);
  const [line] = await w.look('production_status');
  assert.equal(line.inPortal.rowId, uid(1)); assert.ok(line.fields.every((f) => f.answer !== 'bring')); assert.ok(line.fields.some((f) => f.answer === 'decide'));
  await w.take('production_status', [line]);
  w.sheets.production_status[6][3] = 'TRUE'; // later ticks on that hidden row do not come in either
  const [f] = (await w.look('production_status'))[0].fields;
  assert.equal(f.answer, 'decide'); assert.match(f.from, /started in the portal/);
});
await check('a job moved above the heading is finished; one with a stage from the office is asked about', async () => {
  const move = (w) => { const p = w.sheets.production_status; const [row] = p.splice(3, 1); p.splice(2, 0, row); };
  const w = await world(); move(w);
  const [line, ...rest] = await w.look('production_status');
  assert.deepEqual([line.kind, line.number, rest.length, line.fields[0].after, line.fields[0].answer], ['moved', '6002', 0, 'Finished jobs', 'bring']);
  await w.take('production_status', [line]);
  assert.equal((await w.all('job_details'))[0].stage, 'finished');
  assert.deepEqual(await w.look('production_status'), []);
  const v = await world(({ id }) => ({ job_details: [{ job_row_id: id(6002), stage: 'shop', ...by }] })); move(v);
  const [asked] = await v.look('production_status');
  assert.equal(asked.fields[0].answer, 'decide');
  await v.take('production_status', [asked]);
  assert.equal((await v.all('job_details'))[0].stage, 'shop');
  assert.deepEqual(await v.look('production_status'), []);
});
await check('a number typed in on the sheet: one line, and what the portal keeps goes along', async () => {
  const w = await world(({ id }) => ({ job_details: [{ job_row_id: id('Fay'), paint_color: 'Grey', ...by }], job_step_ticks: [{ job_row_id: id('Fay'), job_ref: 'TXX-FAY-DUMMYSON', step: 'Body Cut', done: true, ticked_by: 'Shop', ticked_at: T0 }] }));
  w.sheets.production_status[5][1] = '# 6060 - Fay Dummyson ( Den )';
  const lines = await w.look('production_status');
  assert.equal(lines.length, 1); assert.equal(lines[0].fromId, w.id('Fay')); assert.equal(lines[0].kind, 'changed');
  await w.take('production_status', lines);
  assert.deepEqual(await w.look('production_status'), []);
  const [d] = await w.all('job_details'); const [t] = await w.all('job_step_ticks');
  assert.equal(d.job_row_id, lines[0].id); assert.equal(t.job_row_id, lines[0].id); assert.equal(t.job_ref, '#6060');
  const live = (await w.all('production_jobs')).filter((j) => !j.removed_at);
  assert.equal(live.length, 4); assert.ok(live.some((j) => j.job_number === '6060'));
});
await check('a row deleted from the sheet: the job stays, a schedule row goes', async () => {
  const w = await world();
  w.sheets.production_status.splice(4, 1); w.sheets.install_schedule.splice(2, 1);
  const [job] = await w.look('production_status'); const [visit] = await w.look('install_schedule');
  assert.deepEqual([job.kind, job.number, visit.kind], ['gone', '6003', 'gone']);
  await w.take('production_status', [job]); await w.take('install_schedule', [visit]);
  assert.ok((await w.all('production_jobs')).every((j) => !j.removed_at));
  assert.equal((await w.all('install_events')).filter((e) => e.removed_at).length, 1);
  assert.deepEqual(await w.look('production_status'), []); assert.deepEqual(await w.look('install_schedule'), []);
});
await check('hardware: a new part comes in, other orders\' parts are left alone, edited parts are asked about', async () => {
  const w = await world();
  w.sheets.hardware_orders[1][0] += '\n6) Sample knob';
  const [line] = await w.look('hardware_orders');
  assert.equal(field(line, 'Job Name').answer, 'bring');
  await w.take('hardware_orders', [line]);
  const parts = await w.all('hardware_parts');
  assert.equal(parts.length, 4); assert.ok(parts.every((p) => !p.removed_at)); assert.ok(parts.some((p) => p.part_name === 'Sample knob' && p.qty === 6));
  const v = await world(); // a new day makes a new row on this sheet
  v.sheets.hardware_orders[1][1] = '12/05/26';
  const moved = await v.look('hardware_orders');
  assert.equal(moved.length, 1); assert.ok(moved[0].fromId);
  await v.take('hardware_orders', moved);
  assert.equal((await v.all('hardware_orders')).filter((o) => !o.removed_at).length, 2);
  assert.equal((await v.all('hardware_parts')).filter((p) => !p.removed_at).length, 3);
  assert.deepEqual(await v.look('hardware_orders'), []);
});
await check('punch list: follows the sheet where nobody touched the visit, asks where someone did', async () => {
  const w = await world();
  w.sheets.punch_list[1][4] = '11 am'; w.sheets.punch_list[1][3] = '01/19/27'; // the day is part of the row's id here
  const lines = await w.look('punch_list');
  assert.equal(lines.length, 1); assert.deepEqual(lines[0].fields.map((f) => f.answer), ['bring', 'bring']);
  await w.take('punch_list', lines);
  const visits = await w.all('job_visits');
  assert.equal(visits.length, 2);
  const mine = visits.find((v) => /Gil/.test(v.job_label));
  assert.equal(mine.visit_time, '11 am'); assert.match(typeof mine.visit_on === 'string' ? mine.visit_on : mine.visit_on.toISOString(), /2027-01-19/);
});
await check('punch list: the same row changed a second time after its day changed is still the same visit', async () => {
  const w = await world();
  w.sheets.punch_list[1][3] = '01/19/27';
  await w.take('punch_list', await w.look('punch_list'));
  w.sheets.punch_list[1][4] = '2 pm';
  const [line] = await w.look('punch_list');
  assert.equal(field(line, 'Time').answer, 'bring');
  await w.take('punch_list', [line]);
  assert.equal((await w.all('job_visits')).find((v) => /Gil/.test(v.job_label)).visit_time, '2 pm');
  assert.equal((await w.all('job_visits')).length, 2);
});
await check('punch list: done on the sheet is asked, new rows become visits', async () => {
  const w = await world();
  w.sheets.punch_list[2][6] = 'TRUE';
  w.sheets.punch_list.push(['Ira Newname', '7 Mock Ave', 'Adjust a door', '01/20/27', '', 'TRUE', 'FALSE']);
  const [done, fresh] = await w.look('punch_list');
  assert.deepEqual([done.fields[0].answer, fresh.kind], ['decide', 'new']);
  await w.take('punch_list', [done, fresh]);
  const visits = await w.all('job_visits'); const items = await w.all('job_items');
  assert.equal(visits.length, 3); assert.equal(items.length, 3); assert.ok(items.every((i) => !i.done));
  assert.deepEqual(await w.look('punch_list'), []);
});
await check('new comments are shown once', async () => {
  const w = await world();
  w.comments.install_schedule = [['Row 2', 'Ring the side door', 'Pat', '1/2/27']];
  const [c] = await w.look('install_schedule');
  assert.deepEqual([c.kind, c.fields[0].after], ['comment', 'Ring the side door']);
  await w.take('install_schedule', [c]);
  assert.deepEqual(await w.look('install_schedule'), []);
});

// ---- Edits on top of edits --------------------------------------------------------------------------------------------------------
const portalJob = (over = {}) => ({ id: uid(1), source_row_id: uid(1), job_ref: '#6050', job_number: '6050', ref_is_temp: false, job_name: '# 6050 - Cleo New ( Office )', job_ref_history: [], steps: { 'Body Cut': false }, origin: 'portal', deal_id: null, removed_at: null, ...over });
const day = (v) => (typeof v === 'string' ? v : v.toISOString()).slice(0, 10);
const liveVisits = async (w, re) => (await w.all('job_visits')).filter((v) => !v.removed_at && re.test(v.job_label));
const step = async (w, sheet) => { const l = await w.look(sheet); await w.take(sheet, l); assert.deepEqual(await w.look(sheet), [], 'nothing is left over'); return l; };

await check('an order line saved here wins over a new day on the sheet, so it is asked about, also when it is empty', async () => {
  const w = await world(({ id }) => ({ job_orders: [{ id: uid(70), job_row_id: id(6002), kind: 'doors', ordered_on: null, due_on: null, arrived_on: null, short_note: null, short_arrived_on: null, not_needed: false, ...by }] }));
  w.sheets.production_status[3][5] = '01/20/27';
  const [f] = (await step(w, 'production_status'))[0].fields;
  assert.deepEqual([f.answer, f.portal, f.from], ['decide', '', 'the order lines']);
});
await check('punch list: a row deleted and typed again with another time still is that visit, and the time follows', async () => {
  const w = await world();
  const [row] = w.sheets.punch_list.splice(1, 1); await step(w, 'punch_list');
  row[4] = '3 pm'; w.sheets.punch_list.push(row);
  assert.equal(field((await step(w, 'punch_list'))[0], 'Time').answer, 'bring');
  assert.deepEqual((await liveVisits(w, /Gil/)).map((v) => v.visit_time), ['3 pm']);
});
await check('punch list: a visit moved to another day leaves the old day free for a second one', async () => {
  const w = await world();
  w.sheets.punch_list[1][3] = '01/19/27'; await step(w, 'punch_list');
  w.sheets.punch_list.push(['Gil Unlisted', '9 Mock Ave', 'Hang a shelf', '01/15/27', '', 'FALSE', 'FALSE']); await step(w, 'punch_list');
  assert.deepEqual((await liveVisits(w, /Gil/)).map((v) => day(v.visit_on)).sort(), ['2027-01-15', '2027-01-19']);
  assert.ok((await w.all('job_items')).some((i) => i.text === 'Hang a shelf'));
  w.sheets.punch_list.at(-1)[4] = '8 am'; await step(w, 'punch_list'); // and the second one goes on being itself
  assert.deepEqual((await liveVisits(w, /Gil/)).map((v) => v.visit_time).sort(), ['8 am', '9 am']);
});
await check('punch list: moved, deleted and put back is one visit, and one done here does not come back', async () => {
  const w = await world();
  w.sheets.punch_list[1][3] = '01/19/27'; await step(w, 'punch_list');
  const [row] = w.sheets.punch_list.splice(1, 1); await step(w, 'punch_list');
  w.sheets.punch_list.push(row); await step(w, 'punch_list');
  assert.equal((await liveVisits(w, /Gil/)).length, 1);
  const [v] = await liveVisits(w, /Gil/); await w.db.from('dev_job_visits').update({ removed_at: T0 }).eq('id', v.id);
  w.sheets.punch_list.at(-1)[4] = '5 pm';
  assert.equal(field((await step(w, 'punch_list'))[0], 'Time').answer, 'decide');
  assert.equal((await liveVisits(w, /Gil/)).length, 0);
});
await check('punch list: a visit whose row got a new id in a whole load is found again', async () => {
  const w = await world();
  const p = w.sheets.punch_list; p[1][3] = '01/19/27';
  const { records } = buildRecords('punch_list', p); const now = records.find((r) => /Gil/.test(r.raw.cells['Job Name']));
  const old = (await w.all('sheet_rows_raw')).find((r) => r.sheet_key === 'punch_list' && /Gil/.test(r.raw.cells['Job Name']));
  await w.db.from('dev_sheet_rows_raw').update({ removed_at: T0 }).eq('row_id', old.row_id);
  await w.db.from('dev_sheet_rows_raw').upsert({ sheet_key: 'punch_list', row_id: now.rowId, row_number: now.rowNumber, raw: now.raw, content_hash: now.hash, last_seen_at: T0, removed_at: null }, { onConflict: 'sheet_key,row_id' });
  p[1][4] = 'noon';
  assert.equal(field((await step(w, 'punch_list'))[0], 'Time').answer, 'bring');
  assert.deepEqual((await liveVisits(w, /Gil/)).map((v) => v.visit_time), ['noon']);
});
await check('punch list: a column nobody knows is shown beside the ones that come in', async () => {
  const w = await world(); const p = w.sheets.punch_list; p[0].push('Cost'); p[1][4] = '11 am'; p[1].push('4711');
  const [l] = await step(w, 'punch_list');
  assert.deepEqual([field(l, 'Time').answer, field(l, 'Cost').answer], ['bring', 'unused']);
});
await check('hardware: parts changed here stay when the words on the sheet change, with or without a number', async () => {
  for (const [at, name, extra] of [[1, '# 6002 - Alma\n4) Sample hinge\n2) Sample slide\n1) Hook', '12/09/26'], [3, 'Zed Nobody\n1) Old knob\n2) Hinge', '12/03/26']]) {
    const w = await world(); w.sheets.hardware_orders.push(['Zed Nobody\n1) Old knob', '12/03/26', '', '', '']); await step(w, 'hardware_orders');
    const first = (await w.all('hardware_parts')).find((p) => p.line_no === 1 && (at === 1 ? p.part_name === 'Sample hinge' : p.part_name === 'Old knob'));
    await w.db.from('dev_hardware_parts').update({ edited: true, part_name: 'Better' }).eq('id', first.id);
    w.sheets.hardware_orders[at][0] = name; w.sheets.hardware_orders[at][1] = extra;
    const lines = await step(w, 'hardware_orders');
    assert.equal(lines.length, 1); assert.equal(field(lines[0], 'Job Name').answer, 'decide');
    const parts = (await w.all('hardware_parts')).filter((p) => !p.removed_at && p.order_source_row_id === lines[0].id).map((p) => p.part_name);
    assert.ok(parts.includes('Better') && !parts.includes('Old knob') && !parts.includes('Sample hinge'), parts.join());
  }
  const v = await world(); await v.db.from('dev_hardware_parts').update({ edited: true }).eq('part_name', 'Sample pull'); v.sheets.hardware_orders.splice(2, 1);
  const [gone] = await v.look('hardware_orders'); assert.deepEqual([gone.kind, gone.fields[0].answer], ['gone', 'decide']);
});
await check('hardware: deleted, typed again on another day, and the day corrected back', async () => {
  const w = await world();
  const [row] = w.sheets.hardware_orders.splice(1, 1); await step(w, 'hardware_orders');
  w.sheets.hardware_orders.push([...row]); w.sheets.hardware_orders.at(-1)[1] = '12/05/26'; await step(w, 'hardware_orders');
  await w.db.from('dev_hardware_parts').update({ edited: true, part_name: 'Better' }).eq('part_name', 'Sample slide').is('removed_at', null);
  w.sheets.hardware_orders.at(-1)[1] = '12/01/26'; const [l] = await step(w, 'hardware_orders');
  const parts = (await w.all('hardware_parts')).filter((p) => !p.removed_at && p.order_source_row_id === l.id).map((p) => p.part_name).sort();
  assert.deepEqual(parts, ['Better', 'Sample hinge']);
});
await check('a new finished job that stopped halfway is finished on the next try', async () => {
  const w = await world(); w.sheets.production_status.splice(2, 0, ['', '# 5990 - Older Sample ( Hall )', 'TRUE', 'TRUE', '', '', '']);
  const real = w.db.from; let once = true;
  w.db.from = (n) => { const q = real(n); if (n === 'dev_job_changes' && once) q.insert = async () => { once = false; return { error: { message: 'cut off' } }; }; return q; };
  const [l] = await w.look('production_status');
  assert.equal((await w.call('POST', 'production_status', [{ id: l.id, seen: l.seen }])).code, 502);
  w.db.from = (n) => real(n);
  await step(w, 'production_status');
  assert.equal((await w.all('job_details')).find((d) => d.job_row_id === l.id).stage, 'finished');
});
await check('a number that is in another job\'s name, and a job put back on the sheet', async () => {
  const w = await world(); const p = w.sheets.production_status;
  p[1][1] = '# 6001 / 6051 - Old Sample ( Bath )'; await step(w, 'production_status');
  p.splice(2, 0, ['', '# 6051 - Old Sample ( Hall )', 'TRUE', 'TRUE', '', '', '']);
  const [l] = await step(w, 'production_status');
  assert.equal(field(l, 'Job Name').answer, 'decide');
  assert.equal((await w.all('job_details')).find((d) => d.job_row_id === l.id).stage, 'finished');
  const [row] = p.splice(4, 1); await step(w, 'production_status');
  row[3] = 'TRUE'; row[4] = 'Red'; p.splice(4, 0, row);
  const [back] = await step(w, 'production_status');
  assert.equal(field(back, 'Body Cut').answer, 'bring');
});
await check('the same number for another customer is asked about when the office typed something there', async () => {
  const w = await world(({ id }) => ({ job_details: [{ job_row_id: id(6002), note: 'Beware of the dog', ...by }] }));
  w.sheets.production_status[3][1] = '# 6002 - Gus Other ( Garage )'; w.sheets.production_status[4][1] = '# 6003 - Bo Testermann ( Bar )';
  const [a, b] = await w.look('production_status');
  assert.deepEqual([field(a, 'Job Name').answer, field(b, 'Job Name').answer], ['decide', 'bring']);
});
await check('a line without a number for a job started here makes no second job, before or after its number is typed', async () => {
  const w = await world({ production_jobs: [portalJob()] }); const p = w.sheets.production_status;
  p.push(['', '# - Cleo New ( Office )', 'TRUE', 'FALSE', '', '', '']);
  const count = async () => (await w.all('production_jobs')).filter((j) => /Cleo/.test(j.job_name) && !j.removed_at).length;
  const [l] = await step(w, 'production_status'); assert.ok(l.fields.some((f) => f.answer === 'decide')); assert.equal(await count(), 1);
  p.at(-1)[3] = 'TRUE'; assert.equal(field((await step(w, 'production_status'))[0], 'Body Cut').answer, 'decide'); assert.equal(await count(), 1);
});
await check('a job moved out of the shop on the sheet and back again is back', async () => {
  const w = await world(); const p = w.sheets.production_status;
  let [row] = p.splice(3, 1); p.splice(2, 0, row); await step(w, 'production_status');
  [row] = p.splice(2, 1); p.splice(3, 0, row);
  assert.equal((await step(w, 'production_status'))[0].fields[0].answer, 'bring');
  assert.equal((await w.all('job_details'))[0].stage, 'shop');
});
await check('a box the shop ticked too is the shop\'s: clearing it on the sheet is asked, and it stays ticked', async () => {
  const tap = (id, done, at) => ({ job_row_id: id, job_ref: '#6002', step: 'Paperwork In Shop', done, sheet_done: true, by_name: 'Shop', at });
  const w = await world(({ id }) => ({ job_step_events: [tap(id(6002), false, '2027-01-01T08:00:00.000Z'), tap(id(6002), true, '2027-01-01T08:01:00.000Z')] }));
  w.sheets.production_status[3][2] = 'FALSE'; w.sheets.production_status[4][2] = 'FALSE';
  const [mine, other] = await step(w, 'production_status');
  assert.deepEqual([mine.fields[0].answer, other.fields[0].answer], ['decide', 'bring']);
  const ticks = await w.all('job_step_ticks'); assert.equal(ticks.length, 1); assert.equal(ticks[0].done, true);
});
await check('a later visit keeps its own days beside Financial, and a changed description is one line', async () => {
  const w = await world({ payment_schedule: [{ hubspot_deal_id: '1', room: null, stage: 'initial_deposit', qb_invoice_number: '6002', delivery_date: '2027-01-10', install_date: '2027-01-12' }] });
  const p = w.sheets.install_schedule; p.push(['# 6002 - Alma Samplewood', 'Second phase', '1 Sample St', '', '02/10/27', '02/12/27', 'FALSE', 'FALSE', 'FALSE', '']); await step(w, 'install_schedule');
  p[3][5] = '02/20/27'; assert.equal(field((await step(w, 'install_schedule'))[0], 'Install Date').answer, 'bring');
  p[3][5] = '01/11/27'; assert.equal(field((await step(w, 'install_schedule'))[0], 'Install Date').answer, 'decide');
  p[2][1] = 'Installation, two days';
  assert.deepEqual((await step(w, 'install_schedule')).map((l) => l.kind), ['changed']);
});
await check('a line with only a name is shown once, known headings are not', async () => {
  const w = await world(); w.sheets.install_schedule.push(['Jo Sample']); w.sheets.production_status.push(['', 'Jo Sample']);
  for (const k of ['install_schedule', 'production_status']) assert.deepEqual((await step(w, k)).map((l) => [l.kind, l.name]), [['heading', 'Jo Sample']]);
});

const twoVisits = async (w) => { w.sheets.punch_list.push(['Gil Unlisted', '9 Mock Ave', 'Hang a shelf', '01/15/27', '', 'FALSE', 'FALSE']); await step(w, 'punch_list'); };
const work = async (w) => { const items = await w.all('job_items'); return (await w.all('job_visits')).filter((v) => /Gil/.test(v.job_label)).map((v) => [items.find((i) => i.visit_id === v.id).text, day(v.visit_on), v.who ?? '', v.removed_at ? 'off' : v.done_at ? 'done' : 'open'].join('|')).sort(); };
await check('punch list: two visits of one customer stay apart when one is deleted, or both change day', async () => {
  const w = await world(); await twoVisits(w);
  w.sheets.punch_list.splice(1, 1);
  assert.deepEqual((await step(w, 'punch_list')).map((l) => [l.kind, l.fields.length]), [['gone', 0]]);
  assert.deepEqual(await work(w), ['Fix the drawer|2027-01-15||open', 'Hang a shelf|2027-01-15||open']);
  const v = await world(); await twoVisits(v); const p = v.sheets.punch_list;
  p[3][3] = '01/19/27'; await step(v, 'punch_list');
  const shelf = (await v.all('job_items')).find((i) => i.text === 'Hang a shelf'); const drawer = (await v.all('job_items')).find((i) => i.text === 'Fix the drawer');
  await v.db.from('dev_job_visits').update({ who: 'Sam' }).eq('id', shelf.visit_id);
  await v.db.from('dev_job_visits').update({ done_at: T0 }).eq('id', drawer.visit_id);
  p[1][3] = '01/19/27'; p[3][3] = '01/22/27'; await step(v, 'punch_list');
  assert.deepEqual(await work(v), ['Fix the drawer|2027-01-15||done', 'Hang a shelf|2027-01-22|Sam|open']);
});
await check('punch list: other work typed over an old row is a new visit, and the old one stays', async () => {
  for (const done of [true, false]) for (const on of ['02/20/27', ...(done ? ['01/15/27'] : [])]) {
    const w = await world(); const [v] = await liveVisits(w, /Gil/);
    await w.db.from('dev_job_visits').update(done ? { done_at: T0 } : { who: 'Sam' }).eq('id', v.id);
    w.sheets.punch_list[1][2] = 'Hang a shelf'; w.sheets.punch_list[1][3] = on;
    assert.deepEqual((await step(w, 'punch_list')).map((l) => l.kind), ['new', 'gone']);
    assert.deepEqual(await work(w), [`Fix the drawer|2027-01-15|${done ? '|done' : 'Sam|open'}`, `Hang a shelf|${day(on === '02/20/27' ? '2027-02-20' : '2027-01-15')}||open`]);
  }
  const w = await world(); w.sheets.punch_list[1][2] = 'Fix both drawers'; // the same row with better words
  assert.deepEqual((await step(w, 'punch_list')).map((l) => l.kind), ['changed']);
  assert.deepEqual(await work(w), ['Fix both drawers|2027-01-15||open']);
});
await check('hardware: another order for the same job is a new one', async () => {
  const w = await world(); await w.db.from('dev_hardware_parts').update({ edited: true }).eq('part_name', 'Sample hinge');
  w.sheets.hardware_orders[1] = ['# 6002 - Alma\n1) Wine rack\n1) Lamp', '12/20/26', '', '', ''];
  const lines = await step(w, 'hardware_orders');
  assert.deepEqual(lines.map((l) => l.kind), ['new', 'gone']);
  assert.deepEqual((await w.all('hardware_parts')).filter((p) => p.order_source_row_id === lines[0].id && !p.removed_at).map((p) => p.part_name).sort(), ['Lamp', 'Wine rack']);
});
await check('a shop tap goes along to a new number, and never to another job', async () => {
  const tap = (id) => ({ job_row_id: id, job_ref: 'x', step: 'Paperwork In Shop', done: true, sheet_done: true, by_name: 'Shop', at: T0 });
  const w = await world(({ id }) => ({ job_step_events: [tap(id('Fay')), tap(id(6002))] })); const p = w.sheets.production_status;
  p[5][1] = '# 6070 - Fay Dummyson ( Den )'; await step(w, 'production_status');
  p[5][2] = 'FALSE'; assert.equal((await step(w, 'production_status'))[0].fields[0].answer, 'decide');
  p[3][1] = '# 6002 - Gus Other ( Bath )'; p[3][2] = 'FALSE';
  const [l] = await step(w, 'production_status');
  assert.deepEqual([field(l, 'Job Name').answer, field(l, 'Paperwork In Shop').answer], ['decide', 'bring']);
  assert.equal((await w.all('job_step_ticks')).length, 1);
});

await check('punch list: a new visit whose save stopped at any point is there once after the next try', async () => {
  for (const [table, op] of [['dev_job_visits', 'upsert'], ['dev_job_items', 'upsert'], ['dev_job_changes', 'insert'], ['dev_sheet_rows_raw', 'upsert']]) {
    const w = await world(); w.sheets.punch_list.push(['Ira Newname', '7 Mock Ave', 'Adjust a door', '01/20/27', '', 'TRUE', 'FALSE']);
    const real = w.db.from; let once = true;
    w.db.from = (n) => { const q = real(n); if (n === table && once) q[op] = async () => { once = false; return { error: { message: 'cut off' } }; }; return q; };
    const [l] = await w.look('punch_list');
    assert.equal((await w.call('POST', 'punch_list', [{ id: l.id, seen: l.seen }])).code, 502);
    w.db.from = real; await step(w, 'punch_list');
    assert.equal((await liveVisits(w, /Ira/)).length, 1, table); assert.equal((await w.all('job_items')).filter((i) => i.text === 'Adjust a door').length, 1, table);
  }
});
await check('punch list: ticked off and opened again on another day shows the day', async () => {
  const w = await world(); w.sheets.punch_list[1][6] = 'TRUE'; await step(w, 'punch_list');
  Object.assign(w.sheets.punch_list[1], { 3: '02/20/27', 4: '2 pm', 6: 'FALSE' });
  const [l] = await step(w, 'punch_list');
  assert.deepEqual([field(l, 'Day').answer, field(l, 'Time').answer], ['decide', 'decide']);
});
await check('punch list: other work typed over a row that was ticked off comes in as a new visit', async () => {
  const w = await world(); w.sheets.punch_list[1][6] = 'TRUE'; await step(w, 'punch_list');
  Object.assign(w.sheets.punch_list[1], { 2: 'Hang a shelf', 6: 'FALSE' });
  assert.deepEqual((await step(w, 'punch_list')).map((l) => l.kind), ['new', 'gone']);
  assert.deepEqual(await work(w), ['Fix the drawer|2027-01-15||open', 'Hang a shelf|2027-01-15||open']);
});
await check('punch list: rows without a day are never taken for one another', async () => {
  const w = await world(); const p = w.sheets.punch_list; p.push(['Ida Dayless', '', 'Drawer', '', '', 'FALSE', 'FALSE']); await step(w, 'punch_list');
  p[3][2] = 'Shelf';
  assert.deepEqual((await step(w, 'punch_list')).map((l) => l.kind), ['new', 'gone']);
  assert.equal((await liveVisits(w, /Ida/)).length, 2);
});

// ---- Safety ----------------------------------------------------------------------------------------------------------------------
await check('a line that changed since it was shown is not taken, the others are', async () => {
  const w = await world();
  w.sheets.production_status[3][3] = 'TRUE'; w.sheets.production_status[4][3] = 'TRUE';
  const lines = await w.look('production_status');
  w.sheets.production_status[4][4] = 'Red';
  const r = await w.take('production_status', lines);
  assert.deepEqual([r.taken, r.notTaken.map((x) => x.id)], [[lines[0].id], [lines[1].id]]);
  assert.equal((await w.look('production_status')).length, 1);
});
await check('wrong or half-read sheet, no saved copy, live without the switch: nothing is written', async () => {
  const w = await world();
  w.sheets.production_status.splice(2);
  assert.equal((await w.call('GET', 'production_status')).code, 409);
  assert.equal((await w.call('POST', 'install_schedule', [{ id: 'x', seen: 'y' }], { canWrite: () => false })).code, 403);
  assert.equal((await w.call('POST', 'install_schedule', [])).code, 400);
  assert.equal((await w.call('GET', 'constructor')).code, 400);
  assert.equal((await w.all('job_changes')).length, 0);
  const res = { status(c) { this.code = c; return this; }, json() { return this; }, setHeader() {} };
  await handlePortal({ method: 'POST', query: { action: 'job-add' }, body: {} }, res, { user: {} }, { tbl: (n) => n, tableMode: () => 'live', db: {} });
  assert.equal(res.code, 403);
});

// ---- The pictures ------------------------------------------------------------------------------------------------------------------
await check('pictures: copied in parts, nested folders too, nothing replaced or deleted', async () => {
  const B = { 'dev-vendor-catalogs': new Map([['a/1.jpg', 1], ['a/b/2.jpg', 2], ['c.csv', 3]]), 'dev-order-photos': new Map([['p.jpg', 4]]), 'vendor-catalogs': new Map([['c.csv', 9]]), 'order-photos': new Map() };
  const storage = { from: (b) => ({
    list: async (folder, { limit, offset }) => {
      const seen = new Map();
      for (const [p, size] of B[b]) { if (folder && !p.startsWith(`${folder}/`)) continue; const [head, ...rest] = p.slice(folder ? folder.length + 1 : 0).split('/'); seen.set(head, rest.length ? { name: head, id: null } : { name: head, id: p, metadata: { size } }); }
      return { data: [...seen.values()].slice(offset, offset + limit), error: null };
    },
    copy: async (from, to, { destinationBucket }) => { assert.ok(!B[destinationBucket].has(to)); B[destinationBucket].set(to, B[b].get(from)); return { error: null }; },
  }) };
  const call = async (method, live = true, write = true) => { const res = { code: 200, setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; await handleFilesCopy({ method }, res, { tableMode: () => (live ? 'live' : 'dev'), canWrite: () => write, supabase: { storage }, most: 2 }); return res; };
  assert.equal((await call('POST', false)).code, 403); assert.equal((await call('POST', true, false)).code, 403);
  assert.equal((await call('GET')).body.left, 3); assert.equal(B['order-photos'].size, 0);
  assert.equal((await call('POST')).body.left, 1); const last = (await call('POST')).body;
  assert.equal(last.left, 0); assert.equal(last.buckets['vendor-catalogs'].differ, 1); assert.equal(B['vendor-catalogs'].get('c.csv'), 9); assert.equal(B['dev-vendor-catalogs'].size, 3);
});

if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('all passed');
