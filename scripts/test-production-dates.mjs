// Checks that dates set in Financial reach the right Production job, on made-up rows. Run: node scripts/test-production-dates.mjs
import assert from 'node:assert/strict';
import { addFinanceDates, financeDates, jobNumbers, withFinanceDates } from '../api/_lib/productionDates.js';

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
};
const s = (deal, over) => ({ hubspot_deal_id: deal, room: null, qb_invoice_number: null, delivery_date: null, install_date: null, ...over });
const visit = (over) => ({ details: null, address: 'A St', deliveryOn: null, installOn: null, completed: false, ...over });
const job = (ref, over) => ({ jobRef: ref, isTemp: false, name: `${ref} - Test`, inShop: true, installs: [visit()], ...over });
const schedule = [
  s('1', { qb_invoice_number: '7001' }), s('1', { delivery_date: '2027-01-18' }), s('1', { install_date: '2027-01-19' }),
  s('2', { room: 'Kitchen', qb_invoice_number: '7002' }), s('2', { room: 'Bath', qb_invoice_number: '7003', delivery_date: '2027-02-10' }),
  s('3', { room: 'Kitchen', qb_invoice_number: '7004', delivery_date: '2027-03-01' }), s('3', { room: 'Bath', qb_invoice_number: '7005', delivery_date: '2027-03-09' }),
];
const link = (over) => ({ job_ref: '#7001', system: 'hubspot_deal', external_id: '2', status: 'confirmed', ...over });
const get = (j, o = {}) => financeDates([j], { schedule, ...o }).get(j.jobRef);

await check('by invoice number, with the dates kept on other stages of the deal', () => {
  assert.deepEqual(get(job('#7001')), { deliveryOn: '2027-01-18', installOn: '2027-01-19' });
  assert.equal(get(job('#7999')), undefined);
});
await check('a room with no date uses the other rooms; a job over two rooms uses the first to leave', () => {
  assert.equal(get(job('#7002')).deliveryOn, '2027-02-10');
  assert.equal(get(job('#7005')).deliveryOn, '2027-03-09');
  assert.equal(get(job('#7005', { name: '# 7005 / 7004 - Test' })).deliveryOn, '2027-03-01');
});
await check("the job's own number is tried before the others in its name", () => {
  assert.deepEqual(jobNumbers(job('#7001', { name: '# 7001 / 7003 - Test 2nd (1234)' })), ['7001', '7003']);
  assert.equal(get(job('#7001', { name: '# 7001 / 7003 - Test' })).deliveryOn, '2027-01-18');
});
await check('a confirmed deal wins; a refused deal is never used', () => {
  assert.equal(get(job('#7001'), { links: [link()] }).deliveryOn, '2027-02-10');
  assert.equal(get(job('#7001'), { links: [link({ external_id: '1', status: 'rejected' })] }), undefined);
});
await check('an old invoice number finds the deal through the customer, only in the shop and only when there is one deal', () => {
  const one = { customerInvoices: new Map([['6900', ['6900', '7001']]]) };
  assert.equal(get(job('#6900'), one).deliveryOn, '2027-01-18');
  assert.equal(get(job('#6900', { inShop: false }), one), undefined);
  assert.equal(get(job('#6900'), { customerInvoices: new Map([['6900', ['7001', '7002']]]) }), undefined);
});
await check('Financial replaces the sheet date, keeps the address, and leaves finished jobs alone', () => {
  const d = new Map([['#7001', { deliveryOn: '2027-01-18', installOn: null }]]);
  const [a] = withFinanceDates([job('#7001', { installs: [visit({ installOn: '2027-01-28' }), visit({ installOn: '2026-12-01' }), visit({ installOn: '2027-04-01' })] })], d);
  assert.deepEqual(a.installs.map((e) => [e.deliveryOn, e.installOn]), [['2027-01-18', null], [null, null], [null, '2027-04-01']]);
  assert.equal(a.installs[0].address, 'A St');
  assert.equal(withFinanceDates([job('#7001', { installs: [] })], d)[0].installs[0].deliveryOn, '2027-01-18');
  const done = job('#7001', { installs: [visit({ completed: true, installOn: '2026-01-01' })] });
  assert.equal(withFinanceDates([done], d)[0], done);
});
await check('the reads join up, and a table that cannot be read is an error', async () => {
  const tables = { payment_schedule: schedule, links: [], qb_txn: [{ doc_number: '6900', customer_id: 'c' }, { doc_number: '7001', customer_id: 'c' }] };
  const db = (t) => ({ from: (name) => {
    const f = [];
    const q = new Proxy({}, { get: (_, k) => {
      if (k === 'then') return (ok) => ok(t[name] ? { data: t[name].filter((r) => f.every(([c, v]) => v.includes(r[c]))), error: null } : { data: null, error: { message: 'gone' } });
      return (...a) => { if (k === 'in') f.push(a); return q; };
    } });
    return q;
  } });
  const [a] = await addFinanceDates(db(tables), [job('#6900')], { linksTable: 'links' });
  assert.equal(a.installs[0].installOn, '2027-01-19');
  await assert.rejects(addFinanceDates(db({ ...tables, payment_schedule: null }), [job('#6900')], { linksTable: 'links' }));
});

if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log('ALL PASSED');
