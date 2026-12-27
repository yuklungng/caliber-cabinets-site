/**
 * Delivery and install dates the office sets in Financial Management (payment_schedule), brought onto the Production jobs.
 * They win over the dates on the Install Schedule sheet. Everything here only reads.
 *
 * Which deal a job belongs to, first hit wins:
 *   1. the deal someone confirmed for the job (dev_job_links), or the deal it was started from in the portal
 *   2. a deal holding one of the job's invoice numbers, the job's own number first
 *   3. for a job in the shop now: the deal of the same QuickBooks customer, when that customer has exactly one. An invoice
 *      that was voided and billed again keeps its old number on the sheet.
 * A deal someone marked "not this one" is never used. Rule 3 is not for a job typed in by hand: a repair for an old customer is
 * not that customer's one deal, and taking it for that would hide the deal from "Ready to start".
 *
 * A job typed in by hand has its own days (dev_install_events under the job's id). They win over the schedule sheet too, and
 * Financial wins over them, each day by itself.
 */
import { DEAL_SYSTEM } from './productionLinks.js';
import { readAll } from './productionJobs.js';
import { withTestSchedule } from './testLead.js';

export const DATE_COLS = 'hubspot_deal_id, room, qb_invoice_number, delivery_date, install_date';

/** The numbers a job is known by: its own first, then the others in its name ("# 7001 / 7002 - Name") and those added to it. */
export function jobNumbers(job, invoiceRows = []) {
  const own = job.isTemp ? [] : [String(job.jobRef).replace(/^#/, '')];
  // The portal writes "# 7001 / 7002 - Name", and the name may start with a number itself.
  const head = (job.origin === 'portal' ? /^# ?[\d /]+(?= - )/ : /^[\s#\d/&,-]+/).exec(job.name ?? '')?.[0] ?? '';
  const added = invoiceRows.filter((r) => r.job_ref === job.jobRef && !r.removed_at).map((r) => String(r.invoice_number));
  return [...new Set([...own, ...added, ...(head.match(/\d{3,6}/g) ?? [])])];
}

/** payment_schedule rows by deal, and the deals each invoice number is on. */
export function scheduleIndex(schedule) {
  const byDeal = new Map();
  const dealsOf = new Map();
  for (const r of schedule) {
    if (!r.hubspot_deal_id) continue;
    if (!byDeal.has(r.hubspot_deal_id)) byDeal.set(r.hubspot_deal_id, []);
    byDeal.get(r.hubspot_deal_id).push(r);
    if (!r.qb_invoice_number) continue;
    const n = String(r.qb_invoice_number);
    if (!dealsOf.has(n)) dealsOf.set(n, new Set());
    dealsOf.get(n).add(r.hubspot_deal_id);
  }
  return { byDeal, dealsOf };
}

/** Map job id -> its deal, by the rules at the top of this file. Jobs with no deal are left out. */
export function dealsOfJobs(jobs, { dealsOf, links = [], invoiceRows = [], customerInvoices = new Map() }) {
  const out = new Map();
  for (const job of jobs) {
    const mine = links.filter((l) => l.system === DEAL_SYSTEM && l.job_ref === job.jobRef);
    const refused = new Set(mine.filter((l) => l.status === 'rejected').map((l) => l.external_id));
    const only = (numbers) => {
      const deals = new Set(numbers.flatMap((n) => [...(dealsOf.get(n) ?? [])]).filter((d) => !refused.has(d)));
      return deals.size === 1 ? [...deals][0] : null;
    };
    const numbers = jobNumbers(job, invoiceRows);
    let deal = mine.filter((l) => l.status === 'confirmed')
      .sort((a, b) => String(b.decided_at ?? '').localeCompare(String(a.decided_at ?? '')))[0]?.external_id ?? null;
    if (!deal && job.dealId && !refused.has(job.dealId)) deal = job.dealId;
    for (const n of deal ? [] : numbers) { deal = only([n]); if (deal) break; }
    if (!deal && job.inShop === true && !job.isTemp && job.origin !== 'portal') deal = only(customerInvoices.get(numbers[0]) ?? []);
    if (deal) out.set(job.id ?? job.jobRef, deal);
  }
  return out;
}

/** Dates for the rooms a job covers. Rooms with none use the latest set on the deal's other rooms, as Financial does. */
export function datesOf(rows, numbers) {
  const rooms = new Set(rows.filter((r) => numbers.includes(String(r.qb_invoice_number))).map((r) => r.room ?? ''));
  const pick = (key) => {
    const all = rows.filter((r) => r[key]);
    const own = all.filter((r) => rooms.has(r.room ?? ''));
    // Several of the job's own rooms: the first one to leave the shop is the one that counts.
    return own.length ? own.map((r) => r[key]).sort()[0] : all.map((r) => r[key]).sort().pop() ?? null;
  };
  return { deliveryOn: pick('delivery_date'), installOn: pick('install_date') };
}

/**
 * Map jobRef -> { deliveryOn, installOn } for the jobs with a date in Financial.
 * customerInvoices: Map invoice number -> every invoice number of that customer.
 */
export function financeDates(jobs, { schedule, links = [], invoiceRows = [], customerInvoices = new Map() }) {
  const { byDeal, dealsOf } = scheduleIndex(schedule);
  const deals = dealsOfJobs(jobs, { dealsOf, links, invoiceRows, customerInvoices });
  const out = new Map();
  for (const job of jobs) {
    const deal = deals.get(job.id ?? job.jobRef);
    const d = deal ? datesOf(byDeal.get(deal) ?? [], jobNumbers(job, invoiceRows)) : null;
    if (d?.deliveryOn || d?.installOn) out.set(job.jobRef, d);
  }
  return out;
}

/**
 * The jobs with those dates on their next open visit. Other open rows keep a date only when it is later: a phased job still
 * shows its next visit, and a date the office has replaced does not come back. A job whose visits are all completed is left alone,
 * but not one typed in by hand that is not finished: there the completed row is of earlier work under the same number.
 * finance and typed: where each day comes from, when both a day in Financial and one typed on the job page are known.
 */
export function withFinanceDates(jobs, dates) {
  return jobs.map((job) => {
    const own = job.installs.find((e) => e.own);
    const typed = own?.deliveryOn || own?.installOn ? { deliveryOn: own.deliveryOn, installOn: own.installOn } : null;
    const set = dates.get(job.jobRef);
    const installs = own ? job.installs.filter((e) => !e.own) : job.installs;
    const open = installs.filter((e) => !e.completed);
    const over = installs.length > 0 && !open.length;
    const goesOn = over && job.origin === 'portal' && !job.dealId && job.stage !== 'finished';
    if (over ? !goesOn : !set && !typed) return own ? { ...job, installs } : job;
    const d = { deliveryOn: set?.deliveryOn ?? typed?.deliveryOn ?? null, installOn: set?.installOn ?? typed?.installOn ?? null };
    const blank = { details: null, address: null, contact: null, confirmed: false, completed: false };
    const first = { ...(open[0] ?? blank), deliveryOn: d.deliveryOn, deliveryText: null, installOn: d.installOn, installText: null, ...(set ? { fromFinance: true, ...(typed ? { finance: set, typed } : {}) } : { own: true }) };
    const until = d.installOn ?? d.deliveryOn;
    const rest = open.slice(1).map((e) => ((e.installOn ?? e.deliveryOn ?? '') > until ? e
      : { ...e, deliveryOn: null, deliveryText: null, installOn: null, installText: null }));
    return { ...job, installs: [...installs.filter((e) => e.completed), first, ...rest] };
  });
}

/** Reads what the matching needs: the schedule, the links, and the customer's invoices for jobs whose number is on no deal. */
export async function readFinance(supabase, jobs, { linksTable, cols = DATE_COLS }) {
  const [schedule, links] = await Promise.all([
    readAll(supabase, 'payment_schedule', cols),
    readAll(supabase, linksTable, 'job_ref, system, external_id, status, decided_at'),
  ]);
  const known = new Set(schedule.map((r) => String(r.qb_invoice_number ?? '')));
  const missing = jobs.filter((j) => j.inShop === true && !j.isTemp).map((j) => jobNumbers(j)[0]).filter((n) => !known.has(n));
  const customerInvoices = new Map();
  if (missing.length) {
    const invoices = (q) => q.eq('txn_type', 'Invoice');
    const own = await readAll(supabase, 'qb_txn', 'doc_number, customer_id', (q) => invoices(q).in('doc_number', missing));
    const ids = [...new Set(own.map((r) => r.customer_id).filter(Boolean))];
    const all = ids.length ? await readAll(supabase, 'qb_txn', 'doc_number, customer_id', (q) => invoices(q).in('customer_id', ids)) : [];
    for (const r of own) customerInvoices.set(String(r.doc_number), all.filter((x) => x.customer_id === r.customer_id && x.doc_number).map((x) => String(x.doc_number)));
  }
  return { schedule: withTestSchedule(schedule), links, customerInvoices };
}

/** The jobs with their dates from Financial. hasDeal says whether the job's deal is known, so a date can be set there. */
export async function addFinanceDates(supabase, jobs, { linksTable, invoiceRows = [] }) {
  const read = { ...(await readFinance(supabase, jobs, { linksTable })), invoiceRows };
  const deals = dealsOfJobs(jobs, { ...read, dealsOf: scheduleIndex(read.schedule).dealsOf });
  return withFinanceDates(jobs, financeDates(jobs, read)).map((j) => ({ ...j, hasDeal: deals.has(j.id ?? j.jobRef) }));
}
