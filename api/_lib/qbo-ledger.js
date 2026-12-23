import { qbFetch, qbQuery, isRefundedInvoiceNumber } from './quickbooks.js';

/**
 * Read-only mirror of QuickBooks sales transactions in Supabase (tables qb_txn,
 * qb_customer, qb_sync_state). The Financial tab's period totals, job view,
 * reconciliation and A/R aging all read from this one copy, so QuickBooks is
 * asked once for "what changed" instead of once per customer.
 *
 * - First run (or after a 29-day gap, the limit of QuickBooks' change feed):
 *   full pull of every entity below, paged.
 * - After that: one ChangeDataCapture call for everything changed since the
 *   last check, at most every 15 minutes (force skips the wait).
 * Never writes to QuickBooks.
 */

export const TXN_ENTITIES = ['Invoice', 'Payment', 'Estimate', 'CreditMemo', 'SalesReceipt', 'RefundReceipt'];
const CDC_MAX_AGE_MS = 29 * 24 * 60 * 60 * 1000;
const CDC_INTERVAL_MS = 15 * 60 * 1000;
const PAGE = 1000;
// First day of last year: the oldest date any Financial-tab period can ask for.
const LEDGER_FROM = `${new Date().getFullYear() - 1}-01-01`;

// Keep only what the Financial tab reads, so the first pull stays small and fast.
function slimRaw(type, e) {
  const out = { LinkedTxn: e.LinkedTxn ?? [], PrivateNote: e.PrivateNote ?? null, TotalTax: e.TxnTaxDetail?.TotalTax ?? null };
  if (type === 'Estimate') out.AcceptedDate = e.AcceptedDate ?? null;
  if (type === 'Payment') out.Line = (e.Line ?? []).map((l) => ({ Amount: l.Amount, LinkedTxn: l.LinkedTxn ?? [] }));
  return out;
}

function txnRow(type, e) {
  const deleted = e.status === 'Deleted';
  let balance = null;
  if (type === 'Invoice') balance = Number(e.Balance ?? 0);
  else if (type === 'Payment') balance = Number(e.UnappliedAmt ?? 0);
  else if (type === 'CreditMemo') balance = Number(e.RemainingCredit ?? e.Balance ?? 0);
  return {
    txn_type: type,
    id: String(e.Id),
    doc_number: e.DocNumber ?? null,
    customer_id: e.CustomerRef?.value ?? null,
    customer_name: e.CustomerRef?.name ?? null,
    txn_date: e.TxnDate ?? null,
    due_date: (type === 'Estimate' ? e.ExpirationDate : e.DueDate) ?? null,
    total: deleted ? null : Number(e.TotalAmt ?? 0),
    balance: deleted ? null : balance,
    status: type === 'Estimate' ? (e.TxnStatus ?? null) : null,
    deleted,
    raw: deleted ? null : slimRaw(type, e),
    qb_updated_at: e.MetaData?.LastUpdatedTime ?? null,
    synced_at: new Date().toISOString(),
  };
}

function customerRow(c) {
  const deleted = c.status === 'Deleted';
  return {
    id: String(c.Id),
    display_name: c.DisplayName ?? null,
    fully_qualified_name: c.FullyQualifiedName ?? null,
    parent_id: c.ParentRef?.value ?? null,
    is_job: c.Job === true,
    is_project: c.IsProject === true,
    active: c.Active !== false,
    balance: c.Balance != null ? Number(c.Balance) : null,
    balance_with_jobs: c.BalanceWithJobs != null ? Number(c.BalanceWithJobs) : null,
    deleted,
    raw: null,
    synced_at: new Date().toISOString(),
  };
}

async function upsertChunks(supabase, table, rows, onConflict) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from(table).upsert(rows.slice(i, i + 500), { onConflict });
    if (error) throw error;
  }
}

async function queryAll(entity, where = '') {
  const out = [];
  for (let start = 1; ; start += PAGE) {
    const page = await qbQuery(`SELECT * FROM ${entity}${where} STARTPOSITION ${start} MAXRESULTS ${PAGE}`, entity);
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

// The first full pull is too big for one serverless request, so it runs in steps: one page of one
// entity at a time until the time budget is used, saving its place in qb_sync_state.full_sync_progress.
// The page calls ?action=ledger again until it reports done.
const FULL_STEPS = [...TXN_ENTITIES, 'Customer'];
const FULL_PAGE = 500;

async function fullSyncSteps(supabase, progress, deadline) {
  let { step = 0, start = 1, startedAt = new Date().toISOString() } = progress ?? {};
  while (step < FULL_STEPS.length && Date.now() < deadline) {
    const type = FULL_STEPS[step];
    const where = type === 'Customer' ? ' WHERE Active IN (true, false)' : '';
    const page = await qbQuery(`SELECT * FROM ${type}${where} STARTPOSITION ${start} MAXRESULTS ${FULL_PAGE}`, type);
    if (type === 'Customer') await upsertChunks(supabase, 'qb_customer', page.map(customerRow), 'id');
    else await upsertChunks(supabase, 'qb_txn', page.map((e) => txnRow(type, e)), 'txn_type,id');
    if (page.length === FULL_PAGE) { start += FULL_PAGE; continue; }
    // Entity finished: anything not touched in this pull no longer exists in QuickBooks.
    if (type === 'Customer') await supabase.from('qb_customer').update({ deleted: true }).lt('synced_at', startedAt);
    else await supabase.from('qb_txn').update({ deleted: true, raw: null }).eq('txn_type', type).lt('synced_at', startedAt);
    step += 1;
    start = 1;
  }
  return { step, start, startedAt, done: step >= FULL_STEPS.length };
}

async function cdcSync(supabase, since) {
  const startedAt = new Date().toISOString();
  const entities = [...TXN_ENTITIES, 'Customer'].join(',');
  const res = await qbFetch(`/cdc?entities=${entities}&changedSince=${encodeURIComponent(since)}&minorversion=65`);
  if (!res.ok) throw new Error(`QuickBooks change feed ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = await res.json();
  const txns = [];
  const customers = [];
  for (const block of body?.CDCResponse ?? []) {
    for (const qr of block.QueryResponse ?? []) {
      for (const type of TXN_ENTITIES) for (const e of qr[type] ?? []) txns.push(txnRow(type, e));
      for (const c of qr.Customer ?? []) customers.push(customerRow(c));
    }
  }
  await upsertChunks(supabase, 'qb_txn', txns, 'txn_type,id');
  await upsertChunks(supabase, 'qb_customer', customers, 'id');
  return startedAt;
}

/**
 * Bring the mirror up to date if it is due (or `force`). Returns the sync state plus `pending: true`
 * while a first/full pull is still in progress. Never throws for QuickBooks errors.
 */
export async function syncLedger(supabase, { force = false, full = false, budgetMs = 7000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const { data: state } = await supabase.from('qb_sync_state').select('*').eq('id', 1).maybeSingle();
  const now = Date.now();
  const lastCdc = state?.last_cdc ? new Date(state.last_cdc).getTime() : 0;
  const inFull = !!state?.full_sync_progress;
  const needFull = inFull || full || !state?.last_full_sync || now - lastCdc > CDC_MAX_AGE_MS;
  if (!needFull && !force && now - lastCdc < CDC_INTERVAL_MS) return { ...state, ran: false, pending: false };
  try {
    if (needFull) {
      const progress = await fullSyncSteps(supabase, full && !inFull ? null : state?.full_sync_progress, deadline);
      const patch = { id: 1, last_error: null, updated_at: new Date().toISOString() };
      if (progress.done) Object.assign(patch, { full_sync_progress: null, last_full_sync: progress.startedAt, last_cdc: progress.startedAt });
      else patch.full_sync_progress = progress;
      await supabase.from('qb_sync_state').upsert(patch, { onConflict: 'id' });
      return { ...state, ...patch, ran: true, pending: !progress.done };
    }
    const stamp = await cdcSync(supabase, state.last_cdc);
    const patch = { id: 1, last_cdc: stamp, last_error: null, updated_at: new Date().toISOString() };
    await supabase.from('qb_sync_state').upsert(patch, { onConflict: 'id' });
    return { ...state, ...patch, ran: true, pending: false };
  } catch (err) {
    const message = String(err?.message ?? err).slice(0, 500);
    await supabase.from('qb_sync_state').upsert({ id: 1, last_error: message, updated_at: new Date().toISOString() }, { onConflict: 'id' });
    return { ...state, last_error: message, ran: false, pending: inFull };
  }
}

const num = (v) => (v == null ? 0 : Number(v) || 0);
const linkedIds = (e, type) => (e?.LinkedTxn ?? []).filter((t) => t.TxnType === type).map((t) => String(t.TxnId));

/** Compact, UI-ready view of the mirror. Amounts are QuickBooks' own; dates are QuickBooks TxnDates. */
export async function readLedger(supabase) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    // The tab needs last year onward (the "Last year" period) plus anything still open; older history stays in the table only.
    const { data, error } = await supabase.from('qb_txn').select('*').eq('deleted', false)
      .or(`txn_date.gte.${LEDGER_FROM},balance.gt.0`).order('txn_type').order('id').range(from, from + 999);
    if (error) throw error;
    rows.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }
  const custRows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error: custErr } = await supabase.from('qb_customer').select('id, display_name, fully_qualified_name, parent_id, is_job, is_project, active, balance, balance_with_jobs').eq('deleted', false).order('id').range(from, from + 999);
    if (custErr) throw custErr;
    custRows.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }

  const out = { invoices: [], payments: [], estimates: [], creditMemos: [], salesReceipts: [], refunds: [] };
  for (const r of rows) {
    const e = r.raw ?? {};
    const base = { id: r.id, doc: r.doc_number, customerId: r.customer_id, customerName: r.customer_name, txnDate: r.txn_date, total: num(r.total) };
    if (r.txn_type === 'Invoice') {
      const voided = num(r.total) === 0 && /void/i.test(e.PrivateNote ?? '');
      out.invoices.push({ ...base, dueDate: r.due_date, balance: num(r.balance), tax: num(e.TotalTax ?? e.TxnTaxDetail?.TotalTax), voided, refunded: isRefundedInvoiceNumber(r.doc_number), estimateIds: linkedIds(e, 'Estimate') });
    } else if (r.txn_type === 'Payment') {
      const applied = [];
      for (const line of e.Line ?? []) {
        for (const lt of line.LinkedTxn ?? []) {
          if (lt.TxnType === 'Invoice') applied.push({ invoiceId: String(lt.TxnId), amount: num(line.Amount) });
        }
      }
      out.payments.push({ ...base, unapplied: num(r.balance), applied });
    } else if (r.txn_type === 'Estimate') {
      out.estimates.push({ ...base, status: r.status, expirationDate: r.due_date, acceptedDate: e.AcceptedDate ?? null, invoiceIds: linkedIds(e, 'Invoice') });
    } else if (r.txn_type === 'CreditMemo') {
      out.creditMemos.push({ ...base, remaining: num(r.balance) });
    } else if (r.txn_type === 'SalesReceipt') {
      out.salesReceipts.push({ ...base, tax: num(e.TotalTax ?? e.TxnTaxDetail?.TotalTax) });
    } else if (r.txn_type === 'RefundReceipt') {
      out.refunds.push(base);
    }
  }
  out.customers = (custRows ?? []).map((c) => ({
    id: c.id, name: c.display_name, fullName: c.fully_qualified_name, parentId: c.parent_id,
    isJob: c.is_job, isProject: c.is_project, active: c.active, balance: num(c.balance), balanceWithJobs: num(c.balance_with_jobs),
  }));
  return out;
}

function reportGrandTotal(report) {
  const rows = report?.Rows?.Row ?? [];
  const find = (list) => {
    for (const row of list) {
      if (row.group === 'GrandTotal' || row.group === 'Income' || row.group === 'TotalIncome') {
        const cols = row.Summary?.ColData ?? [];
        const v = Number(cols[cols.length - 1]?.value);
        if (Number.isFinite(v)) return v;
      }
    }
    return null;
  };
  return find(rows);
}

/**
 * QuickBooks' own report totals for a period, for the "does this match?" check:
 * Sales by Customer Summary (accrual) and Profit & Loss income on a cash basis.
 */
export async function reportCheck(from, to) {
  const get = async (path) => {
    const res = await qbFetch(`${path}&minorversion=65`);
    if (!res.ok) throw new Error(`QuickBooks report ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };
  const [sales, pnlCash] = await Promise.all([
    get(`/reports/CustomerSales?start_date=${from}&end_date=${to}&accounting_method=Accrual`),
    get(`/reports/ProfitAndLoss?start_date=${from}&end_date=${to}&accounting_method=Cash&summarize_column_by=Total`),
  ]);
  const income = (pnlCash?.Rows?.Row ?? []).find((r) => r.group === 'Income');
  const incomeCols = income?.Summary?.ColData ?? [];
  return {
    from, to,
    salesByCustomer: reportGrandTotal(sales),
    cashBasisIncome: Number(incomeCols[incomeCols.length - 1]?.value) || null,
  };
}

/** Live customer balances straight from QuickBooks (reconciliation view). */
export async function liveCustomerBalances() {
  const list = await queryAll('Customer', ' WHERE Active IN (true, false)');
  return list.map((c) => ({ id: String(c.Id), balance: Number(c.Balance ?? 0), balanceWithJobs: Number(c.BalanceWithJobs ?? 0), parentId: c.ParentRef?.value ?? null }));
}
