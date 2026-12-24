// Financial tab: period filter, QuickBooks job model, A/R aging and reconciliation.
// Pure functions over the QuickBooks mirror returned by /api/admin-cashflow?action=ledger
// (see api/_lib/qbo-ledger.js) and the Closed Won deals from /api/admin-cashflow.
// Read-only: nothing here creates or changes anything in QuickBooks.

import { expectedDate } from './actionItems.js';

export const PORTAL_START = '2026-07-01';
export const TARGET_JOB_SIZE = 25000;
export const PERIOD_STORAGE_KEY = 'caliber.financial.period';

export const PERIOD_OPTIONS = [
  { key: 'this-month', label: 'This month' },
  { key: 'last-month', label: 'Last month' },
  { key: 'this-quarter', label: 'This quarter' },
  { key: 'ytd', label: 'Year to date' },
  { key: 'last-year', label: 'Last year' },
  { key: 'custom', label: 'Custom' },
  { key: 'all', label: 'All since 7/1' },
];

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
};

/** Today in Livermore (Pacific), as YYYY-MM-DD. */
export function todayPacific() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

/** { from, to } (inclusive YYYY-MM-DD) for a period choice. */
export function periodRange(key, custom = {}, today = todayPacific()) {
  const [y, m] = today.split('-').map(Number);
  switch (key) {
    case 'last-month': return { from: ymd(y, m - 1, 1), to: ymd(y, m, 0) };
    case 'this-quarter': {
      const q = Math.floor((m - 1) / 3) * 3 + 1;
      return { from: ymd(y, q, 1), to: ymd(y, q + 3, 0) };
    }
    case 'ytd': return { from: ymd(y, 1, 1), to: today };
    case 'last-year': return { from: ymd(y - 1, 1, 1), to: ymd(y - 1, 12, 31) };
    case 'custom': {
      const from = custom.from || ymd(y, m, 1);
      const to = custom.to || today;
      return from <= to ? { from, to } : { from: to, to: from };
    }
    case 'all': return { from: PORTAL_START, to: today };
    case 'this-month':
    default: return { from: ymd(y, m, 1), to: ymd(y, m + 1, 0) };
  }
}

export function loadPeriodChoice() {
  try {
    const saved = JSON.parse(localStorage.getItem(PERIOD_STORAGE_KEY) ?? 'null');
    if (saved && PERIOD_OPTIONS.some((o) => o.key === saved.key)) return { key: saved.key, custom: saved.custom ?? {} };
  } catch { /* private mode or bad JSON: fall back to the default */ }
  return { key: 'this-month', custom: {} };
}

export function savePeriodChoice(choice) {
  try { localStorage.setItem(PERIOD_STORAGE_KEY, JSON.stringify(choice)); } catch { /* ignore */ }
}

export function formatRangeLabel({ from, to }) {
  const f = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };
  return `${f(from)} to ${f(to)}`;
}

export const inRange = (date, range) => !!date && date.slice(0, 10) >= range.from && date.slice(0, 10) <= range.to;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Period totals straight from QuickBooks transaction dates. */
export function periodTotals(ledger, range) {
  const allInvoices = (ledger?.invoices ?? []).filter((i) => !i.voided && inRange(i.txnDate, range));
  // An invoice whose payment was refunded and billed again would count the same money twice.
  const invoices = allInvoices.filter((i) => !i.refunded);
  const payments = (ledger?.payments ?? []).filter((p) => inRange(p.txnDate, range));
  const receipts = (ledger?.salesReceipts ?? []).filter((r) => inRange(r.txnDate, range));
  const credits = (ledger?.creditMemos ?? []).filter((c) => inRange(c.txnDate, range));
  const refunds = (ledger?.refunds ?? []).filter((r) => inRange(r.txnDate, range));
  const estimates = (ledger?.estimates ?? []).filter((e) => inRange(e.txnDate, range));
  const sum = (list, f = (x) => x.total) => round2(list.reduce((s, x) => s + (Number(f(x)) || 0), 0));
  return {
    invoiced: sum(invoices),
    invoicedTax: sum(invoices, (i) => i.tax),
    invoiceCount: invoices.length,
    salesReceipts: sum(receipts),
    creditMemos: sum(credits),
    refunds: sum(refunds),
    refundedInvoices: sum(allInvoices.filter((i) => i.refunded)),
    collected: round2(sum(payments) - sum(refunds)), // money refunded is not money collected
    paymentCount: payments.length,
    estimated: sum(estimates),
    estimateCount: estimates.length,
    invoiceList: invoices,
    paymentList: payments,
  };
}

/**
 * Money in per month ("YYYY-MM"), for the Cash Inflow chart.
 * received: every QuickBooks customer payment by payment date, less refunds, so a month matches the
 *   Collected tile. Not limited to won deals in the portal. Without QuickBooks: the portal's own paid stages.
 * expected: what won deals still owe, by Est. Date or, without one, the job's own dates (expectedDate). A date already past can't bring money into a past month,
 *   so it counts in the current month, marked late.
 */
export function monthlyCashInflow(ledger, deals, today = todayPacific()) {
  const months = new Map();
  const add = (date, field, item) => {
    const key = String(date ?? '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(key)) return;
    if (!months.has(key)) months.set(key, { received: 0, expected: 0, receivedItems: [], expectedItems: [] });
    const m = months.get(key);
    m[field] = round2(m[field] + item.amount);
    m[`${field}Items`].push(item);
  };
  const fromQuickBooks = !!ledger?.payments;
  if (fromQuickBooks) {
    for (const p of ledger.payments) if (p.total) add(p.txnDate, 'received', { name: p.customerName ?? 'Unknown customer', amount: Number(p.total) });
    for (const r of ledger.refunds ?? []) if (r.total) add(r.txnDate, 'received', { name: r.customerName ?? 'Unknown customer', amount: -Number(r.total), refund: true });
  }
  const thisMonth = today.slice(0, 7);
  for (const deal of deals ?? []) {
    for (const s of deal.stages ?? []) {
      const amount = Number(s.amount) || 0;
      const paid = s.paid_date ? amount : Math.max(0, Number(s.qb_paid_amount) || 0);
      if (!fromQuickBooks && paid > 0) add(s.paid_date ?? s.qb_synced_at, 'received', { name: deal.name, stage: s.stage, amount: paid });
      const owed = round2(amount - paid);
      if (s.paid_date || owed < 1) continue;
      const due = expectedDate(deal, s);
      if (!due) continue;
      const late = due.slice(0, 7) < thisMonth;
      add(late ? thisMonth : due, 'expected', { name: deal.name, stage: s.stage, amount: owed, late });
    }
  }
  for (const m of months.values()) for (const k of ['receivedItems', 'expectedItems']) m[k].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  return { months, fromQuickBooks };
}

/** Open A/R as of today from QuickBooks invoice balances. */
export function openReceivables(ledger) {
  const open = (ledger?.invoices ?? []).filter((i) => !i.voided && i.balance > 0.005);
  return { total: round2(open.reduce((s, i) => s + i.balance, 0)), invoices: open };
}

// ─── Customers: roll sub-customers / QuickBooks Projects up to their parent ──
export function customerIndex(ledger) {
  const byId = new Map((ledger?.customers ?? []).map((c) => [c.id, c]));
  const rootCache = new Map();
  const root = (id) => {
    if (!id) return null;
    if (rootCache.has(id)) return rootCache.get(id);
    let cur = byId.get(id);
    let guard = 0;
    while (cur?.parentId && byId.has(cur.parentId) && guard < 10) { cur = byId.get(cur.parentId); guard += 1; }
    const r = cur?.id ?? id;
    rootCache.set(id, r);
    return r;
  };
  const name = (id) => byId.get(id)?.name ?? null;
  return { byId, root, name };
}

// ─── A/R aging by due date (item 5) ──────────────────────────────────────────
export const AGING_BUCKETS = [
  { key: 'current', label: 'Current' },
  { key: '1-30', label: '1–30 days' },
  { key: '31-60', label: '31–60 days' },
  { key: '61-90', label: '61–90 days' },
  { key: '90+', label: '90+ days' },
];

export function daysBetween(fromYmd, toYmd) {
  const [a, b] = [fromYmd, toYmd].map((s) => { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d); });
  return Math.round((b - a) / 86400000);
}

export function agingBuckets(ledger, today = todayPacific()) {
  const buckets = Object.fromEntries(AGING_BUCKETS.map((b) => [b.key, { total: 0, invoices: [] }]));
  for (const inv of openReceivables(ledger).invoices) {
    const late = daysBetween(inv.dueDate || inv.txnDate, today);
    const key = late <= 0 ? 'current' : late <= 30 ? '1-30' : late <= 60 ? '31-60' : late <= 90 ? '61-90' : '90+';
    buckets[key].total = round2(buckets[key].total + inv.balance);
    buckets[key].invoices.push({ ...inv, daysLate: Math.max(0, late) });
  }
  for (const b of Object.values(buckets)) b.invoices.sort((x, y) => y.daysLate - x.daysLate);
  return buckets;
}

// ─── Jobs: one accepted estimate, several invoices (item 3) ──────────────────
const STAGE_PCTS = [0.5, 0.45, 0.05, 1];
// QuickBooks estimate statuses: Pending, Accepted, Closed, Converted (fully progress-invoiced), Rejected.
const ACCEPTED = new Set(['Accepted', 'Closed', 'Converted']);
const DONE_STATUSES = new Set(['Closed', 'Converted']);
// An accepted estimate with nothing invoiced for this long is left over from years of QuickBooks history, not an open job.
export const STALE_ACCEPTED_DAYS = 180;

/**
 * Build jobs from QuickBooks. A job is an estimate (keyed estimate ID + customer ID)
 * with the invoices linked to it through LinkedTxn. Invoices with no link are matched
 * to an estimate of the same (parent) customer whose total × 50/45/5/100% equals the
 * invoice, marked inferred; anything still unmatched is an invoice-only job (the
 * older one-invoice-per-room jobs). Later, smaller estimates billed in one invoice are
 * grouped under the customer's main job as change orders (inferred).
 */
export function buildJobs(ledger, deals = [], today = todayPacific()) {
  if (!ledger?.invoices) return { jobs: [], declined: [], pending: [], stale: [] };
  const cust = customerIndex(ledger);
  const invById = new Map(ledger.invoices.filter((i) => !i.voided && !i.refunded).map((i) => [i.id, i]));

  // Portal links: QuickBooks invoice / estimate → HubSpot deal (and its milestone dates).
  const dealByInvoice = new Map();
  const dealByEstimate = new Map();
  for (const d of deals) {
    for (const s of d.stages ?? []) {
      if (s.qb_invoice_id) dealByInvoice.set(String(s.qb_invoice_id), d);
      if (s.qb_estimate_id) dealByEstimate.set(String(s.qb_estimate_id), d);
    }
  }

  const estimates = (ledger.estimates ?? []).filter((e) => e.total > 0);
  const claimed = new Map(); // invoice id → { estimateId, inferred }
  for (const e of estimates) {
    for (const id of e.invoiceIds) if (invById.has(id)) claimed.set(id, { estimateId: e.id, inferred: false });
  }
  for (const inv of invById.values()) {
    for (const eid of inv.estimateIds) if (!claimed.has(inv.id)) claimed.set(inv.id, { estimateId: eid, inferred: false });
  }
  // Fallback: same parent customer + amount = a stage percentage of the estimate.
  const estimatesByRoot = new Map();
  for (const e of estimates) {
    const r = cust.root(e.customerId);
    if (!estimatesByRoot.has(r)) estimatesByRoot.set(r, []);
    estimatesByRoot.get(r).push(e);
  }
  for (const inv of invById.values()) {
    if (claimed.has(inv.id)) continue;
    const candidates = (estimatesByRoot.get(cust.root(inv.customerId)) ?? []).filter((e) => e.status !== 'Rejected' && (!inv.txnDate || !e.txnDate || e.txnDate <= inv.txnDate));
    const hit = candidates.find((e) => STAGE_PCTS.some((p) => Math.abs(e.total * p - inv.total) <= 1));
    if (hit) claimed.set(inv.id, { estimateId: hit.id, inferred: true });
  }

  const paymentsByInvoice = new Map();
  for (const p of ledger.payments ?? []) {
    for (const a of p.applied) {
      if (!paymentsByInvoice.has(a.invoiceId)) paymentsByInvoice.set(a.invoiceId, []);
      paymentsByInvoice.get(a.invoiceId).push({ date: p.txnDate, amount: a.amount });
    }
  }

  const makeJob = (key, estimate, invoices, inferredInvoices) => {
    const customerId = estimate?.customerId ?? invoices[0]?.customerId ?? null;
    const rootId = cust.root(customerId);
    const deal = (estimate && dealByEstimate.get(estimate.id)) ?? invoices.map((i) => dealByInvoice.get(i.id)).find(Boolean) ?? null;
    const sorted = invoices.slice().sort((a, b) => String(a.txnDate).localeCompare(String(b.txnDate)) || Number(a.id) - Number(b.id));
    return {
      key,
      estimate,
      estimateNumber: estimate?.doc ?? null,
      customerId,
      rootCustomerId: rootId,
      customerName: cust.name(rootId) ?? estimate?.customerName ?? invoices[0]?.customerName ?? '(unknown customer)',
      subCustomerName: customerId !== rootId ? cust.name(customerId) : null,
      deal,
      invoices: sorted.map((i) => ({ ...i, inferred: inferredInvoices.has(i.id), payments: paymentsByInvoice.get(i.id) ?? [] })),
      changeOrders: [],
      inferredChangeOrder: false,
    };
  };

  const jobsByEstimate = new Map();
  const declined = [];
  const pending = [];
  const stale = [];
  const invoicesByEstimate = new Map();
  for (const [id, c] of claimed) {
    if (!invoicesByEstimate.has(c.estimateId)) invoicesByEstimate.set(c.estimateId, []);
    invoicesByEstimate.get(c.estimateId).push(id);
  }
  for (const e of estimates) {
    const invIds = invoicesByEstimate.get(e.id) ?? [];
    const inferred = new Set(invIds.filter((id) => claimed.get(id).inferred));
    const job = makeJob(`est:${e.id}`, e, invIds.map((id) => invById.get(id)), inferred);
    if (e.status === 'Rejected') declined.push(job);
    else if (invIds.length === 0 && ACCEPTED.has(e.status) && daysBetween(e.txnDate, today) > STALE_ACCEPTED_DAYS) stale.push(job);
    else if (ACCEPTED.has(e.status) || invIds.length > 0) jobsByEstimate.set(e.id, job);
    else pending.push(job);
  }

  // Change orders: a later, smaller estimate of the same parent customer billed as one invoice.
  const byRoot = new Map();
  for (const j of jobsByEstimate.values()) {
    if (!byRoot.has(j.rootCustomerId)) byRoot.set(j.rootCustomerId, []);
    byRoot.get(j.rootCustomerId).push(j);
  }
  for (const list of byRoot.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => String(a.estimate.txnDate).localeCompare(String(b.estimate.txnDate)));
    const parent = list.reduce((best, j) => (j.estimate.total > best.estimate.total ? j : best), list[0]);
    for (const j of list) {
      if (j === parent) continue;
      const singleFull = j.invoices.length <= 1 && (j.invoices.length === 0 || Math.abs(j.invoices[0].total - j.estimate.total) <= 1);
      // Same-day estimates are the job's other rooms, not change orders.
      if (j.estimate.txnDate > parent.estimate.txnDate && j.estimate.total < parent.estimate.total && singleFull) {
        j.inferredChangeOrder = true;
        parent.changeOrders.push(j);
        jobsByEstimate.delete(j.estimate.id);
      }
    }
  }

  const jobs = [...jobsByEstimate.values()];
  for (const inv of invById.values()) {
    if (!claimed.has(inv.id)) jobs.push(makeJob(`inv:${inv.id}`, null, [inv], new Set()));
  }

  for (const j of [...jobs, ...declined, ...pending, ...stale]) {
    for (const co of j.changeOrders) Object.assign(co, jobMetrics(co, today));
    Object.assign(j, jobMetrics(j, today));
  }
  jobs.sort((a, b) => String(b.startDate).localeCompare(String(a.startDate)));
  return { jobs, declined, pending, stale };
}

function jobMetrics(job, today) {
  const all = [job, ...job.changeOrders];
  const baseTotal = job.estimate ? job.estimate.total : job.invoices.reduce((s, i) => s + i.total, 0);
  const coTotal = job.changeOrders.reduce((s, c) => s + c.estimate.total, 0);
  const total = round2(baseTotal + coTotal);
  const allInvoices = all.flatMap((j) => j.invoices);
  const invoiced = round2(allInvoices.reduce((s, i) => s + i.total, 0));
  const open = round2(allInvoices.reduce((s, i) => s + i.balance, 0));
  const paid = round2(invoiced - open);
  const baseInvoiced = job.invoices.reduce((s, i) => s + i.total, 0);
  const basePct = baseTotal > 0 ? baseInvoiced / baseTotal : 1;
  let nextStep = null;
  // Closed / Converted in QuickBooks means billing on that estimate is finished, whatever was linked.
  if (job.estimate && !DONE_STATUSES.has(job.estimate.status)) {
    if (basePct < 0.49) nextStep = '50% deposit';
    else if (basePct < 0.94) nextStep = '45% before delivery';
    else if (basePct < 0.995) nextStep = '5% final';
  }
  const unbilledCO = job.changeOrders.filter((c) => c.invoices.length === 0);
  if (!nextStep && unbilledCO.length) nextStep = `Change order${unbilledCO.length > 1 ? 's' : ''} (100%)`;
  // Closed / Converted estimates often invoice a little under the estimate (tax, discount lines): nothing owed = done.
  const billingDone = (job.estimate && DONE_STATUSES.has(job.estimate.status)) || invoiced >= total - 1;
  const complete = !nextStep && billingDone && open <= 0.01;
  const oldestOpen = allInvoices.filter((i) => i.balance > 0.005).sort((a, b) => String(a.txnDate).localeCompare(String(b.txnDate)))[0];
  return {
    total,
    invoiced,
    invoicedPct: total > 0 ? invoiced / total : 0,
    paid,
    open,
    nextStep,
    complete,
    startDate: job.estimate?.txnDate ?? job.invoices[0]?.txnDate ?? null,
    hasUnpaidInvoice: allInvoices.some((i) => i.balance > 0.005 && i.balance >= i.total - 0.005),
    daysOutstanding: oldestOpen ? Math.max(0, daysBetween(oldestOpen.txnDate, today)) : 0,
  };
}

/**
 * Backlog tiles (item 6), counted per customer the way the office counts jobs: a customer's room
 * estimates (sub-customers and projects rolled up) are one job. Open = invoiced and not yet fully
 * billed and paid; as of today. Average job size follows the period (jobs whose first estimate is in it).
 */
function groupByCustomer(jobs) {
  const map = new Map();
  for (const j of jobs) {
    const g = map.get(j.rootCustomerId) ?? { customerId: j.rootCustomerId, name: j.deal?.name ?? j.customerName, jobs: [], total: 0, paid: 0, open: 0, startDate: j.startDate };
    g.jobs.push(j);
    g.total += j.total;
    g.paid += j.paid;
    g.open += j.open;
    if (j.startDate && (!g.startDate || j.startDate < g.startDate)) g.startDate = j.startDate;
    map.set(j.rootCustomerId, g);
  }
  return [...map.values()];
}

export function backlogTiles(jobs, range) {
  const openJobs = jobs.filter((j) => !j.complete);
  const openInvoiced = groupByCustomer(openJobs.filter((j) => j.invoices.length > 0));
  const notYetInvoiced = groupByCustomer(openJobs.filter((j) => j.invoices.length === 0)).filter((g) => !openInvoiced.some((o) => o.customerId === g.customerId));
  const started = groupByCustomer(jobs).filter((g) => inRange(g.startDate, range));
  return {
    openJobs: openInvoiced.length,
    acceptedNotInvoiced: notYetInvoiced.length,
    openOverTarget: openInvoiced.filter((g) => g.total > TARGET_JOB_SIZE).length,
    invoicedUnpaid: openInvoiced.filter((g) => g.paid <= 0.01).length,
    avgJobSize: started.length ? round2(started.reduce((s, g) => s + g.total, 0) / started.length) : null,
    startedCount: started.length,
    openValue: round2(openInvoiced.reduce((s, g) => s + (g.total - g.paid), 0)),
  };
}

/** Sent estimates 20–30 days old, not yet accepted (contract holds prices 30 days). */
export function priceHoldReminders(pendingJobs, today = todayPacific()) {
  return pendingJobs
    .map((j) => ({ ...j, ageDays: daysBetween(j.estimate.txnDate, today) }))
    .filter((j) => j.estimate.status === 'Pending' && j.ageDays >= 20 && j.ageDays <= 30)
    .sort((a, b) => b.ageDays - a.ageDays);
}

// ─── Reconciliation: portal open balance vs QuickBooks (item 2) ──────────────
const normName = (s) => String(s ?? '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1);

function matchCustomerByName(name, customers) {
  const words = normName(name);
  return customers.find((c) => { const cw = normName(c.name); return words.length > 0 && words.every((w) => cw.includes(w)); })
    ?? customers.find((c) => { const cw = normName(c.name); return words.length > 1 && words.filter((w) => cw.includes(w)).length >= 2; })
    ?? null;
}

/**
 * Invoice numbers to show beside each deal's name: Map(dealId → [{ id, doc, linked }]).
 * Linked invoices come from the payment schedule. A deal with an unlinked room also lists that
 * customer's other QuickBooks invoices dated from 30 days before the deal closed, as not linked.
 */
export function dealInvoiceNumbers(ledger, deals) {
  const out = new Map();
  const taken = new Set();
  for (const d of deals ?? []) {
    const list = new Map();
    for (const s of d.stages ?? []) {
      if (!s.qb_invoice_id) continue;
      const id = String(s.qb_invoice_id);
      taken.add(id);
      list.set(id, { id, doc: String(s.qb_invoice_number ?? id), linked: true });
    }
    out.set(d.hubspot_deal_id, [...list.values()]);
  }
  if (!ledger?.invoices) return out;
  const cust = customerIndex(ledger);
  const customers = (ledger.customers ?? []).filter((c) => !c.parentId);
  for (const d of deals ?? []) {
    if (!d.closed_at || !(d.stages ?? []).some((s) => !s.qb_invoice_id && !s.qb_estimate_id)) continue;
    const hit = matchCustomerByName(d.name, customers);
    if (!hit) continue;
    for (const inv of ledger.invoices) {
      if (inv.voided || inv.refunded || taken.has(inv.id) || !inv.txnDate || cust.root(inv.customerId) !== hit.id) continue;
      if (daysBetween(inv.txnDate, String(d.closed_at)) > 30) continue;
      out.get(d.hubspot_deal_id).push({ id: inv.id, doc: String(inv.doc ?? inv.id), linked: false });
    }
  }
  return out;
}

/**
 * One row per QuickBooks parent customer (sub-customers and Projects rolled up), joined to the
 * Closed Won deals linked to that customer. Deals linked to nothing are matched by name (inferred)
 * or listed on their own. `live` is optional { [customerId]: balance } from QuickBooks.
 */
export function reconcile(ledger, deals, live = null) {
  const cust = customerIndex(ledger);
  const rows = new Map();
  const row = (rootId) => {
    if (!rows.has(rootId)) {
      rows.set(rootId, { key: rootId, customerId: rootId, customerName: cust.name(rootId) ?? '(no QuickBooks customer)', deals: [], portalOpen: 0, qbOpenInvoices: 0, qbUnapplied: 0, qbCredits: 0, qbLive: null, reasons: [], inferred: false });
    }
    return rows.get(rootId);
  };

  for (const inv of ledger?.invoices ?? []) {
    if (inv.voided || inv.balance <= 0.005) continue;
    const r = row(cust.root(inv.customerId));
    r.qbOpenInvoices += inv.balance;
    if (!cust.name(r.customerId) && inv.customerName) r.customerName = inv.customerName;
  }
  for (const p of ledger?.payments ?? []) if (p.unapplied > 0.005) row(cust.root(p.customerId)).qbUnapplied += p.unapplied;
  for (const c of ledger?.creditMemos ?? []) if (c.remaining > 0.005) row(cust.root(c.customerId)).qbCredits += c.remaining;

  const invCustomer = new Map((ledger?.invoices ?? []).map((i) => [i.id, i.customerId]));
  const estCustomer = new Map((ledger?.estimates ?? []).map((e) => [e.id, e.customerId]));
  const customers = (ledger?.customers ?? []).filter((c) => !c.parentId);
  for (const d of deals) {
    const linked = new Set();
    for (const s of d.stages ?? []) {
      const c = (s.qb_estimate_id && estCustomer.get(String(s.qb_estimate_id))) || (s.qb_invoice_id && invCustomer.get(String(s.qb_invoice_id)));
      if (c) linked.add(cust.root(c));
    }
    let rootId = [...linked][0] ?? null;
    let inferred = false;
    if (!rootId) {
      const hit = matchCustomerByName(d.name, customers);
      if (hit) { rootId = hit.id; inferred = true; }
    }
    const r = row(rootId ?? `deal:${d.hubspot_deal_id}`);
    if (!rootId) r.customerName = d.name;
    r.inferred = r.inferred || inferred;
    const unlinkedRooms = new Set((d.stages ?? []).filter((s) => !s.qb_invoice_id && !s.qb_estimate_id).map((s) => s.room ?? '')).size;
    r.deals.push({ id: d.hubspot_deal_id, name: d.name, balance: d.balance, contract: d.contract_amount, unlinkedRooms, multiCustomer: linked.size > 1 });
    // Compare like with like: what the portal shows as billed but not yet received (A/R), not the un-billed contract.
    r.portalOpen += (Number(d.invoiced) || 0) - (Number(d.received) || 0);
  }

  // QuickBooks items the portal can't see: open invoices of a deal's customer not linked to any room,
  // and credit memos applied to invoices (the portal counts those as received, though no cash came in).
  const linkedInvoices = new Set(deals.flatMap((d) => (d.stages ?? []).map((s) => String(s.qb_invoice_id ?? ''))).filter(Boolean));
  for (const inv of ledger?.invoices ?? []) {
    if (inv.voided || inv.balance <= 0.005 || linkedInvoices.has(inv.id)) continue;
    const r = rows.get(cust.root(inv.customerId));
    if (r?.deals.length) r.reasons.push(`QuickBooks invoice #${inv.doc ?? inv.id} (${inv.balance.toFixed(2)} open) is not linked to a room in the portal`);
  }
  for (const c of ledger?.creditMemos ?? []) {
    const used = round2((Number(c.total) || 0) - (Number(c.remaining) || 0));
    const r = rows.get(cust.root(c.customerId));
    if (used > 0.005 && r?.deals.length && c.txnDate >= PORTAL_START) r.reasons.push(`Credit memo #${c.doc ?? c.id} (${used.toFixed(2)}) was applied to invoices: the portal counts it as received, but it is not a cash payment`);
  }

  if (live) for (const r of rows.values()) if (live[r.customerId] != null) r.qbLive = live[r.customerId];

  for (const r of rows.values()) {
    r.qbOpen = round2(r.qbOpenInvoices - r.qbUnapplied - r.qbCredits);
    r.portalOpen = round2(r.portalOpen);
    r.diff = round2(r.portalOpen - (r.qbLive ?? r.qbOpen));
    if (r.deals.length === 0) r.reasons.push('No Closed Won deal in the portal for this customer');
    if (r.customerId.startsWith('deal:')) r.reasons.push('Deal not linked to QuickBooks and no customer with a matching name');
    if (r.inferred) r.reasons.push('Matched to the QuickBooks customer by name only (inferred)');
    const unlinked = r.deals.reduce((s, d) => s + d.unlinkedRooms, 0);
    if (unlinked) r.reasons.push(`${unlinked} room${unlinked > 1 ? 's' : ''} not linked to a QuickBooks invoice or estimate (portal uses hand-entered amounts)`);
    if (r.deals.some((d) => d.multiCustomer)) r.reasons.push('One deal is linked to invoices of more than one QuickBooks customer');
    if (r.qbUnapplied > 0.005) r.reasons.push(`Unapplied payment of ${r.qbUnapplied.toFixed(2)} in QuickBooks`);
    if (r.qbCredits > 0.005) r.reasons.push(`Open credit memo of ${r.qbCredits.toFixed(2)} in QuickBooks`);
    if (r.deals.length > 0 && Math.abs(r.diff) > 0.5 && r.reasons.length === 0) r.reasons.push('Linked, but the portal copy differs from QuickBooks: refresh this deal from QuickBooks, or a stage was invoiced/paid by hand.');
  }
  return [...rows.values()].sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
}
