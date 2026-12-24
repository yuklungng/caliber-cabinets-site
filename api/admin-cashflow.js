/* global process */
import { createClient } from '@supabase/supabase-js';
import { batchGetDealStages, createDealNote, getAllPipelineDeals, updateDealProperties } from './_lib/hubspot.js';
import { checkAuth } from './_lib/auth.js';
import { startConnect, completeConnect, getConnectionStatus, disconnect as qbDisconnect, qbQuery, qbGetInvoice, qbGetEstimate, qbGetInvoicesForCustomer, qbGetPaymentsForCustomer, isRefundedInvoiceNumber } from './_lib/quickbooks.js';
import { AMOUNT_CONFIRMED_FIELD, confirmedByDeal, confirmationFor } from './_lib/amount-choice.js';
import { syncLedger, readLedger, reportCheck, liveCustomerBalances } from './_lib/qbo-ledger.js';

// QuickBooks connection actions (qb-status/qb-connect/qb-disconnect) and the
// OAuth callback (?qbcallback=1) live in this file rather than their own
// api/admin-quickbooks*.js files — Vercel Hobby caps a deployment at 12
// Serverless Functions, and this project is already at that ceiling. Folding
// QuickBooks in here follows the same pattern as admin-backup.js already
// combining JSON snapshots and git/SQL dumps into one function. It also fits
// thematically: QuickBooks exists to reconcile against this file's own
// payment_schedule data.

// ─── Financial Management: 3-stage payment schedule for Closed Won deals ──────
// Deliberately independent of admin-leads.js: reads from `leads` and HubSpot
// read-only. The one exception is resolve-amount, which sets a deal's Quote
// Amount when staff confirm the QuickBooks estimate is right. Schedule rows live in their own
// table (`payment_schedule`, keyed by hubspot_deal_id + stage, no FK
// constraint) so nothing here can affect the Leads pipeline, stage sync, or
// HubSpot deal data.
//
// Stage terms mirror the Master Cabinetry Construction Agreement (Section
// 7.2–7.3): Initial Deposit 50%, Production Payment 45%, Final Payment 5%.
// Default percentages and estimated-date offsets are configurable in
// Settings > Financial (admin_settings key `payment_schedule_defaults`).
// Once a stage row exists for a deal, defaults are never applied again —
// est_date/amount become fully user-editable from that point on.

function supabaseClient() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

// QBO's query language embeds string literals directly in the query string
// (no parameterization), so single quotes must be doubled per SQL convention.
function qbEscape(s) {
  return String(s).replace(/'/g, "''");
}

// Brianna's mental model: one QuickBooks invoice per deal, or per room/split
// once a deal has been split — never one invoice per stage. So every action
// below operates on the whole group of stage rows sharing a
// (hubspot_deal_id, room) pair, not a single row id.
function scopeToRoomGroup(query, room) {
  return room ? query.eq('room', room) : query.is('room', null);
}

const CLOSED_WON_STAGE_ID = 'closedwon';

const STAGE_ORDER = ['initial_deposit', 'production_payment', 'final_payment'];
const STAGE_LABELS = {
  initial_deposit: 'Initial Deposit',
  production_payment: 'Production Payment',
  final_payment: 'Final Payment',
};

const DEFAULT_SCHEDULE_SETTINGS = {
  initialDepositPct: 50,
  productionPaymentPct: 45,
  finalPaymentPct: 5,
  initialDepositDaysAfterClose: 3,
  productionPaymentWeeksAfterDeposit: 8,
  finalPaymentWeeksAfterProduction: 2,
};

function addDays(dateInput, days) {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) d.setTime(Date.now());
  d.setDate(d.getDate() + (Number(days) || 0));
  return d.toISOString().slice(0, 10);
}

// Calendar-date math that doesn't depend on the server's time zone (dates are plain YYYY-MM-DD strings).
function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function shiftDate(value, days) {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function formatNoteDate(dateStr) {
  if (!dateStr) return null;
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  if (!y) return null;
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/** Compute the display label for a schedule row from its stage + optional room split. */
function stageLabel(stage, room) {
  const base = STAGE_LABELS[stage] ?? stage;
  return room ? `${room} — ${base}` : base;
}

/** Build a HubSpot deal note summarizing an invoice_date/paid_date change on a schedule row. Returns null if neither changed. */
function buildScheduleActivityNote(oldRow, newRow) {
  const lines = [];
  const label = newRow.label ?? stageLabel(newRow.stage, newRow.room);
  const amountStr = `$${(Number(newRow.amount) || 0).toLocaleString('en-US')}`;
  if (oldRow.invoice_date !== newRow.invoice_date) {
    lines.push(newRow.invoice_date
      ? `🧾 ${label} (${amountStr}) invoiced on ${formatNoteDate(newRow.invoice_date)}.`
      : `🧾 ${label} invoice date cleared.`);
  }
  if (oldRow.paid_date !== newRow.paid_date) {
    lines.push(newRow.paid_date
      ? `✅ ${label} (${amountStr}) marked paid on ${formatNoteDate(newRow.paid_date)}.`
      : `✅ ${label} paid date cleared.`);
  }
  return lines.length > 0 ? `Financial Management update:\n${lines.join('\n')}` : null;
}

/**
 * QBO is the source of truth once a deal/room group is linked to an invoice.
 * Pulls the invoice's total + date and every Payment applied against it, then
 * writes amount/invoice_date/paid_date back onto the group's stage rows.
 *
 * Amounts are rescaled proportionally so the stages still sum exactly to the
 * real invoice total, while preserving whatever split ratio was already set
 * (default 50/45/5, or a manual override) — or falling back to the
 * configured default percentages if the group has never been priced at all.
 *
 * Payments are allocated to stages in order (deposit → production → final)
 * via a running-threshold waterfall: a single invoice doesn't tell us which
 * specific stage a given payment was "for," but Brianna's actual billing
 * model is one invoice per split, paid down against those three milestones
 * in sequence (the customer can pay ahead of schedule, which this still
 * handles correctly — an early lump payment just clears multiple stages at
 * once, dated to whichever payment crossed each threshold).
 *
 * Throws on failure — callers decide whether that should surface to the user
 * (link/refresh) or just get logged and skipped (page-load auto-sync).
 */
const STAGE_PAID_TOLERANCE = 1;

/**
 * Spread the payments on ONE invoice over its stages, in stage order.
 * `payments` must be oldest first. Returns { paidDates, paidAmounts } per stage.
 */
function allocatePayments(newAmounts, payments) {
  // Waterfall: cumulative payments against each stage's running threshold —
  // this decides paid_date (the stage is only "Paid" once fully covered).
  let cumulativeThreshold = 0;
  const paidDates = newAmounts.map((amt) => {
    cumulativeThreshold += amt;
    let running = 0;
    for (const p of payments) {
      running += p.amount;
      // $1 tolerance: stage amounts are rounded splits of the invoice, so a customer who pays exactly
      // what was billed for a stage can land a few cents under the portal's threshold.
      if (running >= cumulativeThreshold - STAGE_PAID_TOLERANCE) return p.date;
    }
    return null;
  });

  // Separately, allocate the REAL total received across stages in the same
  // nominal-amount order to get qb_paid_amount per stage — how much of THIS
  // stage's nominal amount has actually been collected. This agrees with
  // paid_date when payments land stage-by-stage, but diverges on an
  // overpayment: e.g. a deposit payment bigger than the deposit's nominal
  // amount. Without this, that overpayment was invisible (not credited
  // anywhere) until the NEXT stage's full threshold was ALSO crossed —
  // understating "Received" and overstating the forecast in the meantime.
  const totalReceived = payments.reduce((sum, p) => sum + p.amount, 0);
  let remainingReceived = totalReceived;
  const paidAmounts = newAmounts.map((amt) => {
    const covered = Math.max(0, Math.min(amt, remainingReceived));
    remainingReceived -= covered;
    return Math.round(covered * 100) / 100;
  });
  return { paidDates, paidAmounts };
}

/** `total` split by the stages' percentages; the last stage absorbs the rounding so it sums exactly. */
function splitByPct(total, stages, pctByStage) {
  const amounts = stages.map((stage) => Math.round(total * (Number(pctByStage[stage]) || 0)) / 100);
  const others = amounts.slice(0, -1).reduce((sum, a) => sum + a, 0);
  amounts[amounts.length - 1] = Math.round((total - others) * 100) / 100;
  return amounts;
}

// Change orders and upgrades are billed 100% at once, so their single invoice stays one payment.
const isChangeOrder = (room) => /change\s*order|upgrade/i.test(room ?? '');

async function syncRoomGroupFromQbo(supabase, { hubspot_deal_id, room, qb_invoice_id }, ctx = null) {
  const invoice = await qbGetInvoice(qb_invoice_id);
  if (!invoice) throw new Error('QuickBooks invoice not found — it may have been deleted.');

  const customerId = invoice.CustomerRef?.value;
  const payments = [];
  if (customerId) {
    // Several rooms/splits often share one customer: when syncing a batch, look their payments up once.
    let allPayments;
    if (ctx?.payments) {
      if (!ctx.payments.has(customerId)) ctx.payments.set(customerId, qbGetPaymentsForCustomer(customerId));
      allPayments = await ctx.payments.get(customerId);
    } else {
      allPayments = await qbGetPaymentsForCustomer(customerId);
    }
    for (const p of allPayments) {
      const matchingLines = (p.Line ?? []).filter((line) =>
        (line.LinkedTxn ?? []).some((lt) => lt.TxnId === invoice.Id && lt.TxnType === 'Invoice')
      );
      if (matchingLines.length === 0) continue;
      const amount = matchingLines.reduce((sum, l) => sum + (Number(l.Amount) || 0), 0);
      if (amount > 0) payments.push({ date: p.TxnDate, amount });
    }
    payments.sort((a, b) => new Date(a.date) - new Date(b.date));
  }

  const { data: rows, error: rowsErr } = await scopeToRoomGroup(
    supabase.from('payment_schedule').select('*').eq('hubspot_deal_id', hubspot_deal_id),
    room,
  );
  if (rowsErr) throw rowsErr;
  const orderedRows = (rows ?? []).slice().sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage));
  if (orderedRows.length === 0) throw new Error('No payment schedule rows found for that deal/room.');

  const qbTotal = Number(invoice.TotalAmt) || 0;
  const currentTotal = orderedRows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

  // A group whose whole amount sits on ONE stage (e.g. 100/0/0 — left behind by an
  // earlier link/unlink or a manual edit) isn't a deliberate split: on a 3-stage
  // invoice it makes the deposit stage need 100% of the invoice before it can be
  // "Paid", so a customer who has paid the 50% deposit shows "Partially Paid".
  // Treat that as unpriced and re-split using the default percentages.
  const nonZeroStages = orderedRows.filter((r) => (Number(r.amount) || 0) > 0).length;
  const isDegenerateSplit = orderedRows.length > 1 && nonZeroStages <= 1;

  let newAmounts;
  if (currentTotal > 0 && !isDegenerateSplit) {
    const ratio = qbTotal / currentTotal;
    newAmounts = orderedRows.map((r) => Math.round((Number(r.amount) || 0) * ratio * 100) / 100);
  } else {
    const { data: settingsRows } = await supabase
      .from('admin_settings')
      .select('value')
      .eq('key', 'payment_schedule_defaults')
      .limit(1);
    const s = { ...DEFAULT_SCHEDULE_SETTINGS, ...(settingsRows?.[0]?.value ?? {}) };
    const pctByStage = {
      initial_deposit: s.initialDepositPct,
      production_payment: s.productionPaymentPct,
      final_payment: s.finalPaymentPct,
    };
    newAmounts = orderedRows.map((r) => Math.round(qbTotal * (Number(pctByStage[r.stage]) || 0)) / 100);
  }
  // Force the last row to absorb the rounding remainder so the stages still
  // sum to exactly qbTotal rather than drifting a cent or two.
  const roundedSum = newAmounts.slice(0, -1).reduce((sum, a) => sum + a, 0);
  newAmounts[newAmounts.length - 1] = Math.round((qbTotal - roundedSum) * 100) / 100;

  const { paidDates, paidAmounts } = allocatePayments(newAmounts, payments);

  const invoiceDate = invoice.TxnDate ?? null;
  const syncedAt = new Date().toISOString();
  const updates = orderedRows.map((r, i) => ({
    id: r.id,
    amount: newAmounts[i],
    invoice_date: invoiceDate,
    paid_date: paidDates[i],
    qb_paid_amount: paidAmounts[i],
    qb_invoice_number: invoice.DocNumber ?? null,
    qb_total: qbTotal,
    qb_balance: Number(invoice.Balance) || 0,
    qb_synced_at: syncedAt,
  }));

  const results = await Promise.all(
    updates.map(({ id, ...patch }) =>
      supabase.from('payment_schedule').update(patch).eq('id', id).select().single()
    )
  );
  const failed = results.find((r) => r.error);
  if (failed) throw failed.error;
  return results.map((r) => r.data);
}

/**
 * Estimate-linked (progressive invoicing) counterpart to syncRoomGroupFromQbo.
 *
 * Here the QuickBooks ESTIMATE is the contract and each invoice created from it
 * (typically 50% / 45% / 5%) is one payment stage. Invoices are matched to
 * stages in the order they were created (Initial Deposit, Production, Final);
 * each invoiced stage takes its own amount, date, balance and payments from
 * its own invoice. Stages with no invoice yet keep a PLANNED amount: what is
 * left of the contract total, split by the default stage percentages.
 *
 * Exception: a job billed on one invoice for the full amount is split across
 * all stages, like a section linked to a single invoice.
 *
 * Contract total = the lead's Quote Amount when this is the deal's only
 * split, otherwise the estimate's own total. The estimate total is stored so
 * the UI can ask which one is right when they differ (resolve-amount).
 *
 * Returns { rows, warnings }. Throws on QuickBooks/DB failure.
 */
async function syncRoomGroupFromEstimate(supabase, { hubspot_deal_id, room, qb_estimate_id }) {
  const estimate = await qbGetEstimate(qb_estimate_id);
  if (!estimate) throw new Error('QuickBooks estimate not found — it may have been deleted.');
  const estimateTotal = Number(estimate.TotalAmt) || 0;
  const customerId = estimate.CustomerRef?.value;
  const money = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // Invoices created from this estimate: listed on the estimate itself, plus
  // any customer invoice whose LinkedTxn points back at it (belt and braces
  // in case one side of the link lags).
  const linkedIds = (estimate.LinkedTxn ?? []).filter((t) => t.TxnType === 'Invoice').map((t) => t.TxnId);
  const invoicesById = new Map();
  let payments = [];
  let customerInvoices = [];
  if (customerId) {
    const [allInvoices, allPayments] = await Promise.all([
      qbGetInvoicesForCustomer(customerId),
      qbGetPaymentsForCustomer(customerId),
    ]);
    customerInvoices = allInvoices ?? [];
    for (const inv of customerInvoices) {
      const fromEstimate = (inv.LinkedTxn ?? []).some((t) => t.TxnType === 'Estimate' && t.TxnId === estimate.Id);
      if (fromEstimate || linkedIds.includes(inv.Id)) invoicesById.set(inv.Id, inv);
    }
    payments = allPayments;
  }
  for (const id of linkedIds) {
    if (!invoicesById.has(id)) invoicesById.set(id, await qbGetInvoice(id));
  }
  const { data: dealRows, error: dealRowsErr } = await supabase
    .from('payment_schedule').select('*').eq('hubspot_deal_id', hubspot_deal_id);
  if (dealRowsErr) throw dealRowsErr;

  // A refunded invoice (renamed "Refund #…") is backed out. Its replacement is usually typed in by hand
  // with no link to the estimate: take the customer's unlinked invoice for the same amount instead.
  const usedElsewhere = new Set((dealRows ?? []).filter((r) => (r.room ?? null) !== (room ?? null)).map((r) => r.qb_invoice_id).filter(Boolean));
  for (const old of [...invoicesById.values()]) {
    if (!old || !isRefundedInvoiceNumber(old.DocNumber)) continue;
    invoicesById.delete(old.Id);
    const replacement = customerInvoices.find((inv) => !invoicesById.has(inv.Id) && !usedElsewhere.has(inv.Id)
      && !isRefundedInvoiceNumber(inv.DocNumber)
      && !(inv.LinkedTxn ?? []).some((t) => t.TxnType === 'Estimate')
      && String(inv.TxnDate) >= String(old.TxnDate)
      && Math.abs(Number(inv.TotalAmt) - Number(old.TotalAmt)) < 0.01);
    if (replacement) invoicesById.set(replacement.Id, replacement);
  }
  // Voided invoices come back with a zero total; they aren't a billing stage.
  const invoices = [...invoicesById.values()]
    .filter((inv) => inv && (Number(inv.TotalAmt) || 0) > 0)
    .sort((a, b) => String(a.TxnDate ?? '').localeCompare(String(b.TxnDate ?? '')) || Number(a.Id) - Number(b.Id));

  const rows = (dealRows ?? [])
    .filter((r) => (r.room ?? null) === (room ?? null))
    .sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage));
  if (rows.length === 0) throw new Error('No payment schedule rows found for that deal/room.');
  const groupCount = new Set((dealRows ?? []).map((r) => r.room ?? '')).size;

  const { data: lead } = await supabase.from('leads').select('fields').eq('hubspot_deal_id', hubspot_deal_id).maybeSingle();
  // Staff may have confirmed that the Quote Amount is right and the estimate is not (resolve-amount).
  const { data: choiceRows } = await supabase.from('financial_audit_log').select('*')
    .eq('hubspot_deal_id', hubspot_deal_id).eq('field', AMOUNT_CONFIRMED_FIELD).order('at', { ascending: false }).limit(1);
  const choice = confirmedByDeal(choiceRows).get(String(hubspot_deal_id)) ?? null;
  // A deal that lives only in HubSpot has no lead row here, so a confirmed amount stands in for it.
  const quote = Number(lead?.fields?.quote_amount) || (choice && Math.abs(choice.estimate - estimateTotal) < 0.01 ? choice.quote : 0);
  const quoteConfirmed = !!confirmationFor(choice, estimateTotal, quote);
  const quoteGoverns = groupCount === 1 && quote > 0;
  const contractTotal = quoteGoverns ? quote : estimateTotal;

  const { data: settingsRows } = await supabase
    .from('admin_settings').select('value').eq('key', 'payment_schedule_defaults').limit(1);
  const defaults = { ...DEFAULT_SCHEDULE_SETTINGS, ...(settingsRows?.[0]?.value ?? {}) };
  const pctByStage = {
    initial_deposit: Number(defaults.initialDepositPct) || 0,
    production_payment: Number(defaults.productionPaymentPct) || 0,
    final_payment: Number(defaults.finalPaymentPct) || 0,
  };

  const warnings = [];
  if (invoices.length > rows.length) {
    warnings.push(`${invoices.length} invoices exist for this estimate but there are only ${rows.length} payment stages here. The extra ${invoices.length - rows.length} aren't tracked.`);
  }

  // Payments applied to ONE invoice; paid_date is when it became fully covered.
  const appliedTo = (invoiceId) => payments
    .map((p) => ({
      date: p.TxnDate,
      amount: (p.Line ?? [])
        .filter((line) => (line.LinkedTxn ?? []).some((lt) => lt.TxnId === invoiceId && lt.TxnType === 'Invoice'))
        .reduce((sum, l) => sum + (Number(l.Amount) || 0), 0),
    }))
    .filter((p) => p.amount > 0)
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  // One invoice for the whole job (not one per stage): split it over the stages and let its payments fill
  // them in order. Otherwise the full amount lands on the deposit, which then looks unpaid until 100% is in.
  if (invoices.length === 1 && rows.length > 1 && !isChangeOrder(room)
    && Number(invoices[0].TotalAmt) >= contractTotal * 0.99) {
    const inv = invoices[0];
    const total = Number(inv.TotalAmt);
    if (total - contractTotal > 0.01) warnings.push(`Invoice #${inv.DocNumber ?? inv.Id} (${money(total)}) is more than the contract total (${money(contractTotal)}).`);
    const amounts = splitByPct(total, rows.map((r) => r.stage), pctByStage);
    const { paidDates, paidAmounts } = allocatePayments(amounts, appliedTo(inv.Id));
    const saved = await Promise.all(rows.map((r, i) => supabase.from('payment_schedule').update({
      amount: amounts[i],
      invoice_date: inv.TxnDate ?? null,
      paid_date: paidDates[i],
      qb_paid_amount: paidAmounts[i],
      qb_invoice_id: inv.Id,
      qb_invoice_number: inv.DocNumber ?? null,
      qb_total: total,
      qb_balance: Number(inv.Balance) || 0,
      qb_estimate_id: estimate.Id,
      qb_estimate_number: estimate.DocNumber ?? null,
      qb_estimate_total: estimateTotal,
      qb_synced_at: new Date().toISOString(),
    }).eq('id', r.id).select().single()));
    const saveErr = saved.find((r) => r.error);
    if (saveErr) throw saveErr.error;
    return { rows: saved.map((r) => r.data), warnings, invoiceNumbers: [inv.DocNumber ?? inv.Id] };
  }

  const invoicedFor = rows.map((_, i) => invoices[i] ?? null);
  const invoicedSum = invoicedFor.reduce((sum, inv) => sum + (inv ? Number(inv.TotalAmt) : 0), 0);

  // Planned amounts for stages that don't have an invoice yet.
  const openIdx = invoicedFor.map((inv, i) => (inv ? -1 : i)).filter((i) => i !== -1);
  const remaining = Math.round((contractTotal - invoicedSum) * 100) / 100;
  const planned = new Map();
  if (openIdx.length > 0) {
    const pool = Math.max(0, remaining);
    const weights = openIdx.map((i) => pctByStage[rows[i].stage] || 0);
    const weightSum = weights.reduce((a, b) => a + b, 0);
    let given = 0;
    openIdx.forEach((rowIdx, k) => {
      const isLast = k === openIdx.length - 1;
      const share = weightSum > 0 ? weights[k] / weightSum : 1 / openIdx.length;
      const amt = isLast ? Math.round((pool - given) * 100) / 100 : Math.round(pool * share * 100) / 100;
      given += amt;
      planned.set(rowIdx, amt);
    });
    if (remaining < -0.01) warnings.push(`Invoices already total more (${money(invoicedSum)}) than the contract total (${money(contractTotal)}).`);
  } else if (Math.abs(invoicedSum - contractTotal) > 0.05) {
    warnings.push(`All stages are invoiced (${money(invoicedSum)}) but the contract total is ${money(contractTotal)}.`);
  }

  invoicedFor.forEach((inv, i) => {
    const base = quoteConfirmed ? quote : estimateTotal;
    if (!inv || base <= 0) return;
    const pct = (Number(inv.TotalAmt) / base) * 100;
    const expected = pctByStage[rows[i].stage];
    if (expected && Math.abs(pct - expected) > 2) {
      warnings.push(`Invoice #${inv.DocNumber ?? inv.Id} is ${Math.round(pct * 10) / 10}% of the ${quoteConfirmed ? 'contract' : 'estimate'}; ${STAGE_LABELS[rows[i].stage]} is normally ${expected}%.`);
    }
  });

  const syncedAt = new Date().toISOString();
  const updates = rows.map((r, i) => {
    const inv = invoicedFor[i];
    const base = {
      qb_estimate_id: estimate.Id,
      qb_estimate_number: estimate.DocNumber ?? null,
      qb_estimate_total: estimateTotal,
      qb_synced_at: syncedAt,
    };
    if (!inv) {
      // Not invoiced yet: planned amount. Only wipe dates if this row used to
      // carry an invoice that has since been deleted or voided in QuickBooks.
      return {
        id: r.id,
        patch: {
          ...base,
          amount: planned.get(i) ?? 0,
          ...(r.qb_invoice_id ? { invoice_date: null, paid_date: null } : {}),
          qb_invoice_id: null, qb_invoice_number: null, qb_total: null, qb_balance: null, qb_paid_amount: null,
        },
      };
    }
    const total = Number(inv.TotalAmt) || 0;
    let running = 0;
    let paidDate = null;
    for (const p of appliedTo(inv.Id)) {
      running += p.amount;
      if (paidDate === null && running >= total - 0.01) paidDate = p.date;
    }
    return {
      id: r.id,
      patch: {
        ...base,
        amount: total,
        invoice_date: inv.TxnDate ?? null,
        paid_date: paidDate,
        qb_paid_amount: Math.round(Math.min(total, running) * 100) / 100,
        qb_invoice_id: inv.Id,
        qb_invoice_number: inv.DocNumber ?? null,
        qb_total: total,
        qb_balance: Number(inv.Balance) || 0,
      },
    };
  });

  const results = await Promise.all(
    updates.map(({ id, patch }) => supabase.from('payment_schedule').update(patch).eq('id', id).select().single())
  );
  const failed = results.find((r) => r.error);
  if (failed) throw failed.error;
  return { rows: results.map((r) => r.data), warnings, invoiceNumbers: invoices.map((inv) => inv.DocNumber ?? inv.Id) };
}

function dealDisplayName(lead) {
  const f = lead.fields ?? {};
  const contactName = [f.firstName, f.lastName].filter(Boolean).join(' ');
  const clientName  = [f.clientFirstName, f.clientLastName].filter(Boolean).join(' ');
  if (lead.form_type === 'trade-estimate' && clientName) return `${clientName} (${contactName || 'Unknown'})`;
  return contactName || f.dealName || '(no name)';
}

/** Compute the 3 default stage rows for a deal given its close date, contract amount, and settings.
 *  Initial Deposit is always invoiced the day the deal closes — Caliber sends that invoice
 *  immediately on signing, there's no separate "send invoice" step for it like the other two stages. */
function computeDefaultStages(closedAt, contractAmount, s) {
  const closedDateStr  = addDays(closedAt, 0); // normalize whatever closedAt format to YYYY-MM-DD
  const depositDate    = addDays(closedAt, s.initialDepositDaysAfterClose);
  const productionDate = addDays(depositDate, (Number(s.productionPaymentWeeksAfterDeposit) || 0) * 7);
  const finalDate      = addDays(productionDate, (Number(s.finalPaymentWeeksAfterProduction) || 0) * 7);
  const pctAmount = (pct) => Math.round((Number(contractAmount) || 0) * (Number(pct) || 0)) / 100;
  return {
    initial_deposit:    { est_date: depositDate,    amount: pctAmount(s.initialDepositPct),    invoice_date: closedDateStr },
    production_payment: { est_date: productionDate, amount: pctAmount(s.productionPaymentPct), invoice_date: null },
    final_payment:      { est_date: finalDate,      amount: pctAmount(s.finalPaymentPct),      invoice_date: null },
  };
}

/** Convert an array of flat objects to a CSV string. */
function toCSV(rows) {
  if (!rows || rows.length === 0) return '';
  const headers = Object.keys(rows[0]);
  const escape = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  return [headers.join(','), ...rows.map((row) => headers.map((h) => escape(row[h])).join(','))].join('\n');
}

/** Build the full Closed Won deal list with each deal's 3-stage payment schedule, auto-creating any missing rows. */
async function getDealsWithSchedule(supabase, { syncQbo = false, force = false, diag = null } = {}) {
  // 1. All Supabase leads linked to a HubSpot deal. hs_stage_id/label are the
  //    only stage columns Supabase actually has, and they're only refreshed
  //    when someone loads the Leads view — so they can be stale. We treat them
  //    as a fallback only; live HubSpot stage (fetched below) is authoritative.
  const { data: supabaseLeads, error } = await supabase
    .from('leads')
    .select('id, created_at, form_type, fields, hubspot_deal_id, hs_stage_id')
    .not('hubspot_deal_id', 'is', null);
  if (error) throw error;

  // 2. Live stage/date/URL for those deals straight from HubSpot (same helper
  //    admin-leads.js uses) — this is what actually determines Closed Won status.
  let hsStages = {};
  if (process.env.HUBSPOT_ACCESS_TOKEN && (supabaseLeads ?? []).length > 0) {
    try {
      const dealIds = (supabaseLeads ?? []).map((l) => l.hubspot_deal_id).filter(Boolean);
      hsStages = await batchGetDealStages(dealIds);
    } catch (hsErr) {
      console.error('[admin-cashflow] batchGetDealStages error (non-fatal):', hsErr.message);
    }
  }

  const closedWonSupabaseLeads = (supabaseLeads ?? []).filter((l) => {
    const liveStageId = hsStages[l.hubspot_deal_id]?.stageId ?? l.hs_stage_id;
    return liveStageId === CLOSED_WON_STAGE_ID;
  });

  // 3. HubSpot-only deals (no Supabase row at all) — reuses the existing, already-tested helper
  let hsOnlyDeals = [];
  if (process.env.HUBSPOT_ACCESS_TOKEN) {
    try {
      const allHsDeals = await getAllPipelineDeals();
      const supabaseDealIds = new Set((supabaseLeads ?? []).map((l) => l.hubspot_deal_id).filter(Boolean));
      hsOnlyDeals = allHsDeals.filter((d) => d.hs_stage_id === CLOSED_WON_STAGE_ID && !supabaseDealIds.has(d.hubspot_deal_id));
    } catch (hsErr) {
      console.error('[admin-cashflow] HubSpot fetch error (non-fatal):', hsErr.message);
    }
  }

  const deals = [
    ...closedWonSupabaseLeads.map((l) => {
      const hs = hsStages[l.hubspot_deal_id] ?? null;
      return {
        hubspot_deal_id: l.hubspot_deal_id,
        name: dealDisplayName(l),
        contract_amount: Number(l.fields?.quote_amount) || 0,
        closed_at: hs?.dateEnteredClosedWon ?? hs?.stageDate ?? l.created_at,
        hs_deal_url: hs?.dealUrl ?? null,
      };
    }),
    ...hsOnlyDeals.map((d) => ({
      hubspot_deal_id: d.hubspot_deal_id,
      name: dealDisplayName(d),
      contract_amount: Number(d.fields?.quote_amount) || 0,
      closed_at: d.hs_date_entered_closed_won ?? d.hs_stage_date ?? d.created_at,
      hs_deal_url: d.hs_deal_url ?? null,
    })),
  ];

  if (deals.length === 0) return [];

  // 4. Default settings for auto-generating missing stage rows
  const { data: settingsRows } = await supabase
    .from('admin_settings')
    .select('value')
    .eq('key', 'payment_schedule_defaults')
    .limit(1);
  const scheduleDefaults = { ...DEFAULT_SCHEDULE_SETTINGS, ...(settingsRows?.[0]?.value ?? {}) };

  // 5. Existing schedule rows for these deals
  const dealIds = deals.map((d) => d.hubspot_deal_id);
  const { data: existingRows, error: schedErr } = await supabase
    .from('payment_schedule')
    .select('*')
    .in('hubspot_deal_id', dealIds);
  if (schedErr) throw schedErr;

  // A deal can now have more than 3 rows (e.g. a room-by-room split), so this
  // groups by deal only — rowsByDeal[dealId] is an array, not one row per stage.
  const rowsByDeal = {};
  for (const row of existingRows ?? []) {
    (rowsByDeal[row.hubspot_deal_id] ??= []).push(row);
  }

  // 6. Auto-create the 3 default stage rows, but only for a deal that has NO
  //    schedule rows at all yet. This intentionally moved from a per-stage
  //    check to a per-deal one: once any row exists — whether auto-generated
  //    or a manually added room split — we never re-seed, so deleting a
  //    default row (e.g. to replace it with per-room rows) sticks.
  const toInsert = [];
  for (const d of deals) {
    if ((rowsByDeal[d.hubspot_deal_id] ?? []).length > 0) continue;
    const defaults = computeDefaultStages(d.closed_at, d.contract_amount, scheduleDefaults);
    STAGE_ORDER.forEach((stage, i) => {
      toInsert.push({
        hubspot_deal_id: d.hubspot_deal_id,
        stage,
        room: null,
        label: STAGE_LABELS[stage],
        sort_order: i,
        amount: defaults[stage].amount,
        est_date: defaults[stage].est_date,
        invoice_date: defaults[stage].invoice_date,
      });
    });
  }
  if (toInsert.length > 0) {
    const { data: inserted, error: insErr } = await supabase
      .from('payment_schedule')
      .insert(toInsert)
      .select();
    if (insErr) {
      console.error('[admin-cashflow] Failed to auto-create schedule rows (non-fatal):', insErr.message);
    } else {
      for (const row of inserted ?? []) {
        (rowsByDeal[row.hubspot_deal_id] ??= []).push(row);
      }
    }
  }

  // 6.5. Backfill invoice_date on any Initial Deposit row(s) created before this
  //      rule existed — the deposit is always invoiced the day the deal closes.
  //      Handles every initial_deposit row per deal now (a room split could mean
  //      more than one). Never touches production_payment/final_payment (those
  //      really are invoiced manually) or any row that already has an invoice_date.
  const depositFixes = [];
  for (const d of deals) {
    const depositRows = (rowsByDeal[d.hubspot_deal_id] ?? []).filter((r) => r.stage === 'initial_deposit' && !r.invoice_date);
    for (const depositRow of depositRows) {
      const invoiceDate = addDays(d.closed_at, 0);
      depositFixes.push({ id: depositRow.id, invoice_date: invoiceDate });
      depositRow.invoice_date = invoiceDate; // keep in-memory copy in sync for step 7
    }
  }
  if (depositFixes.length > 0) {
    const results = await Promise.allSettled(
      depositFixes.map((fix) =>
        supabase.from('payment_schedule').update({ invoice_date: fix.invoice_date }).eq('id', fix.id)
      )
    );
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) console.error(`[admin-cashflow] ${failed} deposit invoice_date backfill(s) failed (non-fatal)`);
  }

  // 6.75. Auto-refresh every QBO-linked room group from QuickBooks. Mike and
  //       Brianna should never be looking at stale invoice data just because
  //       nobody clicked Refresh — visiting the Financial Management page IS
  //       the refresh trigger (still page-visit-triggered/"on-demand", not a
  //       background poller, matching what was disclosed to Intuit's App
  //       Assessment Questionnaire).
  //
  //       Two throttles keep this from burning Vercel's Hobby-tier Active CPU
  //       budget (a 60s window let every page load re-hit QBO for every
  //       linked invoice, which ran the project over its monthly CPU
  //       allowance within days of going live):
  //         - `syncQbo` — only the Financial Management page passes this;
  //           the Performance dashboard also calls this endpoint but doesn't
  //           need invoice-level freshness, so it just reads whatever's
  //           already stored.
  //         - STALE_MS — a group only re-syncs once per 24h regardless of
  //           how many times the page is visited that day.
  //       Never let one group's failure (expired token, deleted invoice,
  //       etc.) block the page — it just falls back to the last-known values.
  if (syncQbo && process.env.QUICKBOOKS_CLIENT_ID) {
    const groups = new Map();
    for (const rowsForDeal of Object.values(rowsByDeal)) {
      for (const row of rowsForDeal) {
        if (!row.qb_invoice_id && !row.qb_estimate_id) continue;
        const key = `${row.hubspot_deal_id} ${row.room ?? ''}`;
        if (!groups.has(key)) {
          groups.set(key, { hubspot_deal_id: row.hubspot_deal_id, room: row.room ?? null, qb_invoice_id: row.qb_invoice_id, qb_estimate_id: row.qb_estimate_id ?? null, qb_synced_at: row.qb_synced_at });
        }
        if (row.qb_estimate_id && !row.qb_invoice_id) groups.get(key).awaitingInvoice = true;
      }
    }
    // `force` (the "Refresh all from QuickBooks" button) skips the throttle for one explicit request.
    const STALE_MS = force ? 0 : 24 * 60 * 60 * 1000; // one auto-sync per group per day
    const AWAITING_STALE_MS = force ? 0 : 15 * 60 * 1000; // estimate sections still waiting on an invoice: every 15 min
    const now = Date.now();
    const toSync = [...groups.values()].filter((g) => !g.qb_synced_at || (now - new Date(g.qb_synced_at).getTime()) > (g.awaitingInvoice ? AWAITING_STALE_MS : STALE_MS));
    if (toSync.length > 0) {
      // Syncing every group at once made QuickBooks answer 429 (ThrottleExceeded) for most of them, so
      // the page kept showing old numbers. Work through them a few at a time instead, share each
      // customer's payment lookup across their rooms, and stop starting new groups once the time
      // budget is used (the rest are reported as pending; the next load or Refresh all picks them up).
      const SYNC_BUDGET_MS = 8000;
      const startedAt = Date.now();
      const ctx = { payments: new Map() };
      const results = new Array(toSync.length);
      let nextIndex = 0;
      const worker = async () => {
        while (nextIndex < toSync.length) {
          const i = nextIndex;
          nextIndex += 1;
          if (Date.now() - startedAt > SYNC_BUDGET_MS) { results[i] = { status: 'skipped' }; continue; }
          const g = toSync[i];
          try {
            const value = g.qb_estimate_id
              ? await syncRoomGroupFromEstimate(supabase, g).then((r) => r.rows)
              : await syncRoomGroupFromQbo(supabase, g, ctx);
            results[i] = { status: 'fulfilled', value };
          } catch (reason) {
            results[i] = { status: 'rejected', reason };
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') {
          for (const updatedRow of r.value) {
            const list = rowsByDeal[updatedRow.hubspot_deal_id] ?? [];
            const idx = list.findIndex((x) => x.id === updatedRow.id);
            if (idx !== -1) list[idx] = updatedRow;
          }
        } else if (r.status === 'skipped') {
          if (diag) diag.syncPending += 1;
        } else {
          const raw = String(r.reason?.message ?? 'Unknown error');
          console.error(`[admin-cashflow] QBO auto-sync failed for deal ${toSync[i].hubspot_deal_id} room ${toSync[i].room ?? '(default)'} (non-fatal):`, raw);
          // Surface it to the page too, so a failed sync is visible instead of silently showing old numbers.
          diag?.syncErrors.push({
            hubspot_deal_id: toSync[i].hubspot_deal_id,
            room: toSync[i].room ?? null,
            busy: /\b429\b|ThrottleExceeded/i.test(raw),
            message: raw.slice(0, 300),
          });
        }
      });
    }
  }

  // Which deals had their Quote Amount confirmed as the right one (see resolve-amount).
  const { data: choiceRows, error: choiceErr } = await supabase.from('financial_audit_log').select('*')
    .eq('field', AMOUNT_CONFIRMED_FIELD).order('at', { ascending: false }).limit(500);
  if (choiceErr) console.error('[admin-cashflow] amount choices read failed (non-fatal):', choiceErr.message);
  const choices = confirmedByDeal(choiceRows);

  // 7. Assemble result — rows ordered by stage (deposit → production → final),
  //    then alphabetically by room within the same stage.
  return deals.map((d) => {
    const rows = (rowsByDeal[d.hubspot_deal_id] ?? []).slice()
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || (a.room ?? '').localeCompare(b.room ?? ''));
    const stages = rows.map((row) => ({
      id: row.id,
      stage: row.stage,
      room: row.room ?? null,
      label: row.label ?? stageLabel(row.stage, row.room),
      amount: Number(row.amount) || 0,
      est_date: row.est_date ?? null,
      invoice_date: row.invoice_date ?? null,
      paid_date: row.paid_date ?? null,
      note: row.note ?? '',
      // One QBO invoice per deal/room group — identical across every stage
      // row in that group (see the migration note on payment_schedule).
      qb_invoice_id: row.qb_invoice_id ?? null,
      qb_invoice_number: row.qb_invoice_number ?? null,
      qb_total: row.qb_total != null ? Number(row.qb_total) : null,
      qb_balance: row.qb_balance != null ? Number(row.qb_balance) : null,
      qb_paid_amount: row.qb_paid_amount != null ? Number(row.qb_paid_amount) : null,
      qb_synced_at: row.qb_synced_at ?? null,
      qb_estimate_id: row.qb_estimate_id ?? null,
      qb_estimate_number: row.qb_estimate_number ?? null,
      qb_estimate_total: row.qb_estimate_total != null ? Number(row.qb_estimate_total) : null,
      delivery_date: row.delivery_date ?? null,
      install_date: row.install_date ?? null,
      completion_date: row.completion_date ?? null,
      completion_signed: row.completion_signed === true,
      completion_signed_date: row.completion_signed_date ?? null,
    }));
    const invoiced = stages.filter((s) => s.invoice_date).reduce((sum, s) => sum + s.amount, 0);
    // Credit qb_paid_amount (the real, waterfall-allocated received portion)
    // when present — falls back to the old paid_date/nominal-amount logic
    // for rows never synced from QBO, where `amount` already IS the real
    // amount (manually typed in when marking the row paid).
    const received = stages.reduce((sum, s) => {
      if (s.qb_paid_amount != null) return sum + s.qb_paid_amount;
      return sum + (s.paid_date ? s.amount : 0);
    }, 0);
    return {
      ...d,
      amount_confirmed: choices.get(String(d.hubspot_deal_id)) ?? null,
      stages,
      invoiced,
      received,
      balance: d.contract_amount - received,
    };
  }).sort((a, b) => new Date(b.closed_at) - new Date(a.closed_at));
}

export default async function handler(req, res) {
  // ── QuickBooks OAuth callback — Intuit redirects the admin's browser here
  // directly after consent, so this can't carry our Bearer session token.
  // Must run before checkAuth. CSRF protection comes from the `state` param
  // (generated + persisted by qb-connect below, verified inside
  // completeConnect) rather than our normal session auth.
  if (req.method === 'GET' && req.query?.qbcallback === '1') {
    const { code, state, realmId, error } = req.query;
    const adminUrl = `${process.env.SITE_URL}/admin`;
    if (error) {
      return res.redirect(302, `${adminUrl}?qb=error&msg=${encodeURIComponent(error)}`);
    }
    if (!code || !state || !realmId) {
      return res.redirect(302, `${adminUrl}?qb=error&msg=${encodeURIComponent('Missing code/state/realmId from QuickBooks redirect.')}`);
    }
    try {
      await completeConnect({ code, state, realmId });
      return res.redirect(302, `${adminUrl}?qb=connected`);
    } catch (err) {
      return res.redirect(302, `${adminUrl}?qb=error&msg=${encodeURIComponent(err.message)}`);
    }
  }

  const auth = await checkAuth(req);
  if (!auth.ok) return res.status(401).json({ error: 'Unauthorized' });
  // No role check here on purpose — Financial is the one view every role
  // (staff, bookkeeper, super admin) is allowed to see.

  const supabase = supabaseClient();
  const action = req.query?.action;

  // ── QuickBooks connection management — super-admin only, since connecting/
  // disconnecting is an account-level action ──────────────────────────────
  if (req.method === 'GET' && action === 'qb-status') {
    if (!auth.isSuperAdmin) return res.status(403).json({ error: 'Super admin required' });
    try {
      return res.status(200).json(await getConnectionStatus());
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
  if (req.method === 'POST' && action === 'qb-connect') {
    if (!auth.isSuperAdmin) return res.status(403).json({ error: 'Super admin required' });
    try {
      const authorizeUrl = await startConnect();
      return res.status(200).json({ authorizeUrl });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
  if (req.method === 'POST' && action === 'qb-disconnect') {
    if (!auth.isSuperAdmin) return res.status(403).json({ error: 'Super admin required' });
    try {
      await qbDisconnect();
      return res.status(200).json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── QuickBooks invoice linking — open to every Financial-view role (not just
  // super admin), since this is Brianna's day-to-day bookkeeping task, not an
  // account-level connection change. One invoice per deal/room group; see
  // scopeToRoomGroup above. ──────────────────────────────────────────────────
  // ── QuickBooks ESTIMATE linking (progressive invoicing) — open to every
  // Financial-view role like invoice linking. The estimate is the contract;
  // each invoice created from it becomes one payment stage. See
  // syncRoomGroupFromEstimate. ───────────────────────────────────────────────
  if (req.method === 'GET' && action === 'qb-search-estimates') {
    const q = (req.query?.q ?? '').trim();
    if (!q) return res.status(400).json({ error: 'Missing search query' });
    try {
      const esc = qbEscape(q);
      const [byDocNumber, matchingCustomers] = await Promise.all([
        qbQuery(`SELECT * FROM Estimate WHERE DocNumber LIKE '%${esc}%' ORDERBY TxnDate DESC MAXRESULTS 20`, 'Estimate'),
        qbQuery(`SELECT * FROM Customer WHERE DisplayName LIKE '%${esc}%' MAXRESULTS 10`, 'Customer'),
      ]);
      let byCustomer = [];
      if (matchingCustomers.length > 0) {
        const perCustomer = await Promise.all(
          matchingCustomers.map((c) =>
            qbQuery(`SELECT * FROM Estimate WHERE CustomerRef = '${c.Id}' ORDERBY TxnDate DESC MAXRESULTS 20`, 'Estimate')
          )
        );
        byCustomer = perCustomer.flat();
      }
      const merged = new Map();
      for (const est of [...byDocNumber, ...byCustomer]) merged.set(est.Id, est);
      const estimates = [...merged.values()]
        .sort((a, b) => new Date(b.TxnDate || 0) - new Date(a.TxnDate || 0))
        .slice(0, 25)
        .map((est) => ({
          id: est.Id,
          docNumber: est.DocNumber ?? null,
          customerName: est.CustomerRef?.name ?? null,
          txnDate: est.TxnDate ?? null,
          totalAmt: est.TotalAmt ?? 0,
          status: est.TxnStatus ?? null,
        }));
      return res.status(200).json({ estimates });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'POST' && action === 'link-estimate') {
    const { hubspot_deal_id, room, qb_estimate_id } = req.body ?? {};
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    if (!qb_estimate_id) return res.status(400).json({ error: 'Missing qb_estimate_id' });
    try {
      const { data: groupRows, error: groupErr } = await scopeToRoomGroup(
        supabase.from('payment_schedule').select('id, amount, invoice_date, paid_date, qb_invoice_id, qb_estimate_id').eq('hubspot_deal_id', hubspot_deal_id),
        room,
      );
      if (groupErr) throw groupErr;
      if (!groupRows?.length) return res.status(400).json({ error: 'No payment schedule rows found for that deal/room.' });
      if (groupRows.some((r) => r.qb_invoice_id && !r.qb_estimate_id)) {
        return res.status(400).json({ error: 'This section is linked to a single QuickBooks invoice. Unlink it first, then link the estimate.' });
      }

      // Same safety net as link-invoice: remember what was typed in by hand so
      // Unlink can put it back. Rows already linked to an estimate keep their
      // original snapshot (re-linking to a different estimate).
      const stampResults = await Promise.all(groupRows.map((r) =>
        supabase.from('payment_schedule').update(
          r.qb_estimate_id
            ? { qb_estimate_id }
            : { pre_qb_amount: r.amount, pre_qb_invoice_date: r.invoice_date, pre_qb_paid_date: r.paid_date, qb_estimate_id },
        ).eq('id', r.id)
      ));
      const stampErr = stampResults.find((r) => r.error)?.error;
      if (stampErr) throw stampErr;

      const { rows, warnings, invoiceNumbers } = await syncRoomGroupFromEstimate(supabase, { hubspot_deal_id, room, qb_estimate_id });
      return res.status(200).json({ rows, warnings, invoiceNumbers });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'GET' && action === 'qb-search-invoices') {
    const q = (req.query?.q ?? '').trim();
    if (!q) return res.status(400).json({ error: 'Missing search query' });
    try {
      const esc = qbEscape(q);
      const [byDocNumber, matchingCustomers] = await Promise.all([
        qbQuery(`SELECT * FROM Invoice WHERE DocNumber LIKE '%${esc}%' ORDERBY TxnDate DESC MAXRESULTS 20`, 'Invoice'),
        qbQuery(`SELECT * FROM Customer WHERE DisplayName LIKE '%${esc}%' MAXRESULTS 10`, 'Customer'),
      ]);
      let byCustomer = [];
      if (matchingCustomers.length > 0) {
        const perCustomer = await Promise.all(
          matchingCustomers.map((c) =>
            qbQuery(`SELECT * FROM Invoice WHERE CustomerRef = '${c.Id}' ORDERBY TxnDate DESC MAXRESULTS 20`, 'Invoice')
          )
        );
        byCustomer = perCustomer.flat();
      }
      const merged = new Map();
      for (const inv of [...byDocNumber, ...byCustomer]) merged.set(inv.Id, inv);
      const invoices = [...merged.values()]
        .sort((a, b) => new Date(b.TxnDate || 0) - new Date(a.TxnDate || 0))
        .slice(0, 25)
        .map((inv) => ({
          id: inv.Id,
          docNumber: inv.DocNumber ?? null,
          customerName: inv.CustomerRef?.name ?? null,
          txnDate: inv.TxnDate ?? null,
          totalAmt: inv.TotalAmt ?? 0,
          balance: inv.Balance ?? 0,
        }));
      return res.status(200).json({ invoices });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'POST' && action === 'link-invoice') {
    const { hubspot_deal_id, room, qb_invoice_id } = req.body ?? {};
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    if (!qb_invoice_id) return res.status(400).json({ error: 'Missing qb_invoice_id' });
    try {
      const { data: guardRows, error: guardErr } = await scopeToRoomGroup(
        supabase.from('payment_schedule').select('qb_estimate_id').eq('hubspot_deal_id', hubspot_deal_id),
        room,
      );
      if (guardErr) throw guardErr;
      if ((guardRows ?? []).some((r) => r.qb_estimate_id)) {
        return res.status(400).json({ error: 'This section is linked to a QuickBooks estimate. Unlink it first to link a single invoice instead.' });
      }

      // Snapshot each row's current amount/invoice_date/paid_date into
      // pre_qb_* columns BEFORE the sync below overwrites them, so
      // unlink-invoice can restore exactly what was there rather than
      // guessing or blanking to zero. Also stamps qb_invoice_id in this same
      // per-row write so the group is marked "linked" even if the fuller
      // sync below throws partway through (e.g. a transient QBO error) —
      // the user can retry via Refresh instead of losing the link entirely.
      const { data: preLinkRows, error: preLinkErr } = await scopeToRoomGroup(
        supabase.from('payment_schedule').select('id, amount, invoice_date, paid_date').eq('hubspot_deal_id', hubspot_deal_id),
        room,
      );
      if (preLinkErr) throw preLinkErr;
      const stampResults = await Promise.all((preLinkRows ?? []).map((r) =>
        supabase.from('payment_schedule').update({
          pre_qb_amount: r.amount,
          pre_qb_invoice_date: r.invoice_date,
          pre_qb_paid_date: r.paid_date,
          qb_invoice_id,
        }).eq('id', r.id)
      ));
      const stampErr = stampResults.find((r) => r.error)?.error;
      if (stampErr) throw stampErr;

      const rows = await syncRoomGroupFromQbo(supabase, { hubspot_deal_id, room, qb_invoice_id });
      return res.status(200).json({ rows });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'POST' && action === 'unlink-invoice') {
    const { hubspot_deal_id, room } = req.body ?? {};
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    try {
      // Restore each row's pre-link snapshot (captured in link-invoice)
      // instead of blanking to 0/null — those fields were overwritten from
      // QBO while linked (that's the whole point of the lock), so leaving
      // them in place after unlinking (e.g. linked to the wrong invoice by
      // mistake) would silently keep wrong numbers around as regular,
      // now-editable values. Falls back to 0/null only for rows linked
      // before this snapshot existed (no pre_qb_* data to restore from).
      const { data: rowsToRestore, error: lookupErr } = await scopeToRoomGroup(
        supabase.from('payment_schedule').select('id, pre_qb_amount, pre_qb_invoice_date, pre_qb_paid_date').eq('hubspot_deal_id', hubspot_deal_id),
        room,
      );
      if (lookupErr) throw lookupErr;

      const restored = await Promise.all((rowsToRestore ?? []).map(async (r) => {
        const { data, error } = await supabase.from('payment_schedule').update({
          qb_invoice_id: null, qb_invoice_number: null, qb_total: null, qb_balance: null, qb_synced_at: null,
          qb_paid_amount: null, qb_estimate_id: null, qb_estimate_number: null, qb_estimate_total: null,
          amount: r.pre_qb_amount ?? 0,
          invoice_date: r.pre_qb_invoice_date ?? null,
          paid_date: r.pre_qb_paid_date ?? null,
          pre_qb_amount: null, pre_qb_invoice_date: null, pre_qb_paid_date: null,
        }).eq('id', r.id).select().single();
        if (error) throw error;
        return data;
      }));
      return res.status(200).json({ rows: restored });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── POST ?action=resolve-amount — the QuickBooks estimate and the Quote Amount differ; staff picked the right one.
  //    use='estimate': the Quote Amount becomes the estimate total (portal + HubSpot).
  //    use='quote': the Quote Amount stays and the warning stops, until either number changes again.
  //    QuickBooks is never written to: a wrong estimate is corrected there by the bookkeeper. ──
  if (req.method === 'POST' && action === 'resolve-amount') {
    const { hubspot_deal_id, room, use, estimate_total, quote_amount } = req.body ?? {};
    const quote = Number(quote_amount);
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    if (!['estimate', 'quote'].includes(use) || !(quote > 0)) return res.status(400).json({ error: 'Choose the estimate or the quote amount.' });
    try {
      const { data: allRows, error: rowsErr } = await supabase
        .from('payment_schedule').select('room, qb_estimate_id, qb_estimate_total').eq('hubspot_deal_id', hubspot_deal_id);
      if (rowsErr) throw rowsErr;
      if (new Set((allRows ?? []).map((r) => r.room ?? '')).size > 1) {
        return res.status(400).json({ error: 'This deal has several rooms/splits, so one estimate is not the whole contract.' });
      }
      const linkedRow = (allRows ?? []).find((r) => r.qb_estimate_id);
      const estimateTotal = Number(linkedRow?.qb_estimate_total) || 0;
      if (!linkedRow || estimateTotal <= 0) return res.status(400).json({ error: 'No QuickBooks estimate is linked here.' });
      const { data: lead, error: leadErr } = await supabase.from('leads').select('id, fields').eq('hubspot_deal_id', hubspot_deal_id).maybeSingle();
      if (leadErr) throw leadErr;
      // Never apply a choice made against numbers that have since changed.
      if (Math.abs(Number(estimate_total) - estimateTotal) > 0.01 || (lead && Math.abs((Number(lead.fields?.quote_amount) || 0) - quote) > 0.01)) {
        return res.status(409).json({ error: 'One of these amounts has changed since the page loaded. Reload the page and choose again.' });
      }

      const actor = auth.user?.name ?? auth.user?.email ?? 'Admin';
      const log = { actor, actor_id: auth.user?.id != null ? String(auth.user.id) : null, hubspot_deal_id, room: room || null };
      if (use === 'estimate') {
        // HubSpot first: it is the record for the deal amount, so if it refuses, nothing changes here either.
        if (process.env.HUBSPOT_ACCESS_TOKEN) await updateDealProperties(hubspot_deal_id, { amount: String(estimateTotal) });
        if (lead) {
          const { error } = await supabase.from('leads').update({
            fields: { ...lead.fields, quote_amount: estimateTotal },
            last_modified_by: actor,
            last_modified_at: new Date().toISOString(),
          }).eq('id', lead.id);
          if (error) throw error;
        }
        const { error: auditErr } = await supabase.from('financial_audit_log').insert({ ...log, field: 'quote_amount', old_value: String(quote), new_value: String(estimateTotal) });
        if (auditErr) console.error('[admin-cashflow] audit log insert failed (non-fatal):', auditErr.message);
        try {
          await createDealNote(hubspot_deal_id, `Quote amount set to $${estimateTotal.toLocaleString('en-US')} by ${actor}, to match the QuickBooks estimate`);
        } catch (err) {
          console.error('[admin-cashflow] HubSpot note failed (non-fatal):', err.message);
        }
      } else {
        // This row IS the stored choice, so here a failed insert is an error.
        const { error } = await supabase.from('financial_audit_log').insert({ ...log, field: AMOUNT_CONFIRMED_FIELD, old_value: String(estimateTotal), new_value: String(quote) });
        if (error) throw error;
      }

      // The choice is saved; re-planning the unbilled stages needs QuickBooks and can be retried with Refresh.
      const saved = use === 'estimate'
        ? { contract_amount: estimateTotal }
        : { amount_confirmed: { estimate: estimateTotal, quote, by: actor, at: new Date().toISOString() } };
      try {
        const { rows } = await syncRoomGroupFromEstimate(supabase, { hubspot_deal_id, room, qb_estimate_id: linkedRow.qb_estimate_id });
        return res.status(200).json({ ...saved, rows });
      } catch (err) {
        console.error('[admin-cashflow] re-plan after resolve-amount failed:', err.message);
        return res.status(200).json({ ...saved, rows: [], notice: 'Your choice is saved, but QuickBooks could not be reached to update the payment stages. Click “Refresh from QuickBooks” to finish.' });
      }
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'POST' && action === 'qb-refresh-invoice') {
    const { hubspot_deal_id, room } = req.body ?? {};
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    try {
      const { data: groupRows, error: lookupErr } = await scopeToRoomGroup(
        supabase.from('payment_schedule').select('qb_invoice_id, qb_estimate_id').eq('hubspot_deal_id', hubspot_deal_id),
        room,
      );
      if (lookupErr) throw lookupErr;

      // Estimate-linked section: re-pull the estimate and all its invoices.
      const estimateId = (groupRows ?? []).find((r) => r.qb_estimate_id)?.qb_estimate_id;
      if (estimateId) {
        const { rows, warnings, invoiceNumbers } = await syncRoomGroupFromEstimate(supabase, { hubspot_deal_id, room, qb_estimate_id: estimateId });
        return res.status(200).json({ rows, warnings, invoiceNumbers });
      }

      const invoiceId = (groupRows ?? []).find((r) => r.qb_invoice_id)?.qb_invoice_id;
      if (!invoiceId) return res.status(400).json({ error: 'No linked invoice to refresh' });
      const rows = await syncRoomGroupFromQbo(supabase, { hubspot_deal_id, room, qb_invoice_id: invoiceId });
      return res.status(200).json({ rows });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── GET ?action=ledger — the QuickBooks mirror (see api/_lib/qbo-ledger.js) for period totals, jobs,
  //    reconciliation and A/R aging. Refreshes it first if due (every 15 min; force=1 now; full=1 rebuilds). ──
  if (req.method === 'GET' && action === 'ledger') {
    try {
      const status = await getConnectionStatus();
      if (!status.connected) return res.status(200).json({ connected: false });
      const sync = await syncLedger(supabase, { force: req.query?.force === '1', full: req.query?.full === '1' && auth.isSuperAdmin });
      const ledger = await readLedger(supabase);
      return res.status(200).json({ connected: true, syncedAt: sync?.last_cdc ?? null, syncError: sync?.last_error ?? null, pending: !!sync?.pending, progressStep: sync?.full_sync_progress?.step ?? null, ...ledger });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── GET ?action=qb-report-check&from=&to= — QuickBooks' own report totals for the period, to compare. ──
  if (req.method === 'GET' && action === 'qb-report-check') {
    const { from, to } = req.query ?? {};
    if (!isValidDateString(from) || !isValidDateString(to)) return res.status(400).json({ error: 'from and to must be YYYY-MM-DD' });
    try {
      return res.status(200).json(await reportCheck(from, to));
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── GET ?action=reconcile-live — live customer balances from QuickBooks for the reconciliation view.
  //    Admin and bookkeeper only. ──
  if (req.method === 'GET' && action === 'reconcile-live') {
    if (!(auth.isSuperAdmin || auth.user?.role === 'bookkeeper')) return res.status(403).json({ error: 'Admin or bookkeeper only' });
    try {
      return res.status(200).json({ customers: await liveCustomerBalances(), at: new Date().toISOString() });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── GET ?action=audit-log&hubspot_deal_id= — who changed the milestone fields, newest first. ──
  if (req.method === 'GET' && action === 'audit-log') {
    const dealId = req.query?.hubspot_deal_id;
    if (!dealId) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    const { data, error } = await supabase.from('financial_audit_log').select('*').eq('hubspot_deal_id', dealId).order('at', { ascending: false }).limit(50);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ entries: data ?? [] });
  }

  // ── GET ?action=export-csv — one row per stage, across all Closed Won deals ──
  if (req.method === 'GET' && action === 'export-csv') {
    try {
      const deals = await getDealsWithSchedule(supabase);
      const rows = [];
      for (const d of deals) {
        for (const s of d.stages) {
          rows.push({
            deal_name: d.name,
            contract_amount: d.contract_amount,
            closed_date: d.closed_at ? String(d.closed_at).slice(0, 10) : '',
            stage: s.label,
            amount: s.amount,
            paid_amount: s.qb_paid_amount ?? (s.paid_date ? s.amount : ''),
            est_date: s.est_date ?? '',
            invoice_date: s.invoice_date ?? '',
            paid_date: s.paid_date ?? '',
            delivery_date: s.delivery_date ?? '',
            install_date: s.install_date ?? '',
            completion_date: s.completion_date ?? '',
            status: s.paid_date ? 'Paid' : (s.qb_paid_amount > 0 ? 'Partially Paid' : (s.invoice_date ? 'Invoiced' : 'Pending')),
          });
        }
      }
      const csv = toCSV(rows);
      const date = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="caliber-financial-${date}.csv"`);
      return res.status(200).send(csv);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── GET — list Closed Won deals with their 3-stage payment schedule ────────
  if (req.method === 'GET') {
    try {
      // Only the Financial Management page (?syncQbo=1) triggers the QBO
      // auto-refresh — see the 6.75 comment in getDealsWithSchedule for why.
      const diag = { syncErrors: [], syncPending: 0 };
      const result = await getDealsWithSchedule(supabase, {
        syncQbo: req.query?.syncQbo === '1',
        force: req.query?.force === '1',
        diag,
      });
      return res.status(200).json({ deals: result, syncErrors: diag.syncErrors, syncPending: diag.syncPending });
    } catch (err) {
      console.error('[admin-cashflow] GET error:', err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── POST ?action=add-room — split a deal's schedule with a whole new
  //    room/segment: its own Initial Deposit + Production Payment + Final
  //    Payment set, so Caliber can invoice a kitchen/bathroom/office etc.
  //    separately with its own timing. This is the primary way splits get
  //    created now — add-row below still exists for adding a single stray
  //    stage row, but the UI drives everything through add-room. ─────────
  // ── POST ?action=set-milestones — delivery / installation / substantial-completion dates for one deal/room section.
  // Contract 7.3: the Production Payment (45%) is due three weeks before scheduled delivery, and the Final Payment (5%) is due
  // at Substantial Completion (the signed acceptance form, 7.4). So these dates also move the expected payment dates, which
  // drive the Action Items reminders and the cash forecast. They can still be overridden by editing a stage's Est. Date.
  // Stored on the rows that use them: delivery_date on the Production row; install_date and completion_date on the Final row.
  if (req.method === 'POST' && action === 'set-milestones') {
    // These dates come from the shop's production and installation schedule, which Mike oversees. An admin or the
    // bookkeeper (who keeps the Financial tab current) may set them; other staff see them read-only.
    const canSetMilestones = auth.isSuperAdmin || auth.user?.role === 'bookkeeper';
    if (!canSetMilestones) return res.status(403).json({ error: 'Only an admin or the bookkeeper can set delivery and installation dates.' });
    const { hubspot_deal_id, room } = req.body ?? {};
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    const changes = {};
    for (const field of ['delivery_date', 'install_date', 'completion_date']) {
      const value = req.body?.[field];
      if (value === undefined) continue;
      if (value !== null && value !== '' && !isValidDateString(value)) {
        return res.status(400).json({ error: `${field.replace('_', ' ')} must be a valid date (YYYY-MM-DD)` });
      }
      changes[field] = value || null;
    }
    // Signed completion paperwork (the installer brings it back): triggers the Final 5% invoice for the bookkeeper.
    if (req.body?.completion_signed !== undefined) {
      changes.completion_signed = req.body.completion_signed === true;
      const signedDate = req.body?.completion_signed_date;
      if (signedDate && !isValidDateString(signedDate)) return res.status(400).json({ error: 'completion signed date must be a valid date (YYYY-MM-DD)' });
      changes.completion_signed_date = changes.completion_signed
        ? (signedDate || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }))
        : null;
    } else if (req.body?.completion_signed_date !== undefined) {
      const signedDate = req.body.completion_signed_date;
      if (signedDate && !isValidDateString(signedDate)) return res.status(400).json({ error: 'completion signed date must be a valid date (YYYY-MM-DD)' });
      changes.completion_signed_date = signedDate || null;
    }
    if (Object.keys(changes).length === 0) return res.status(400).json({ error: 'Nothing to update' });
    try {
      const { data: rows, error } = await scopeToRoomGroup(
        supabase.from('payment_schedule').select('*').eq('hubspot_deal_id', hubspot_deal_id),
        room,
      );
      if (error) throw error;
      const production = (rows ?? []).find((r) => r.stage === 'production_payment');
      const final = (rows ?? []).find((r) => r.stage === 'final_payment');
      if ('delivery_date' in changes && !production) {
        return res.status(400).json({ error: 'This section has no Production Payment row to hold the delivery date.' });
      }
      if (('install_date' in changes || 'completion_date' in changes || 'completion_signed' in changes || 'completion_signed_date' in changes) && !final) {
        return res.status(400).json({ error: 'This section has no Final Payment row to hold the installation dates.' });
      }

      const now = new Date().toISOString();
      const saves = [];
      if ('delivery_date' in changes) {
        const patch = { delivery_date: changes.delivery_date, updated_at: now };
        if (changes.delivery_date) patch.est_date = shiftDate(changes.delivery_date, -21);
        saves.push(supabase.from('payment_schedule').update(patch).eq('id', production.id).select().single());
      }
      if ('install_date' in changes || 'completion_date' in changes || 'completion_signed' in changes || 'completion_signed_date' in changes) {
        const patch = { updated_at: now };
        if ('completion_signed' in changes) patch.completion_signed = changes.completion_signed;
        if ('completion_signed_date' in changes) patch.completion_signed_date = changes.completion_signed_date;
        if ('install_date' in changes) patch.install_date = changes.install_date;
        if ('completion_date' in changes) patch.completion_date = changes.completion_date;
        // Final is due at Substantial Completion; until that is signed, the install date is the best estimate.
        const dueDate = ('completion_date' in changes ? changes.completion_date : final.completion_date)
          || ('install_date' in changes ? changes.install_date : final.install_date);
        if (dueDate) patch.est_date = dueDate;
        saves.push(supabase.from('payment_schedule').update(patch).eq('id', final.id).select().single());
      }
      const results = await Promise.all(saves);
      const failed = results.find((r) => r.error);
      if (failed) throw failed.error;

      // Who changed what: one audit row per field that actually changed.
      const actor = auth.user?.name ?? auth.user?.email ?? 'Admin';
      const before = { delivery_date: production?.delivery_date, install_date: final?.install_date, completion_date: final?.completion_date, completion_signed: final?.completion_signed === true, completion_signed_date: final?.completion_signed_date };
      const audit = Object.entries(changes)
        .filter(([field, value]) => String(before[field] ?? '') !== String(value ?? ''))
        .map(([field, value]) => ({ actor, actor_id: auth.user?.id != null ? String(auth.user.id) : null, hubspot_deal_id, room: room || null, field, old_value: before[field] == null ? null : String(before[field]), new_value: value == null ? null : String(value) }));
      if (audit.length > 0) {
        const { error: auditErr } = await supabase.from('financial_audit_log').insert(audit);
        if (auditErr) console.error('[admin-cashflow] audit log insert failed (non-fatal):', auditErr.message);
      }
      return res.status(200).json({ rows: results.map((r) => r.data), audit });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'POST' && action === 'add-room') {
    const { hubspot_deal_id, room } = req.body ?? {};
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    if (!room || !room.trim()) return res.status(400).json({ error: 'Room/split name is required' });
    try {
      const rows = STAGE_ORDER.map((stage, i) => ({
        hubspot_deal_id,
        stage,
        room: room.trim(),
        label: stageLabel(stage, room.trim()),
        sort_order: i,
        amount: 0,
        est_date: null,
      }));
      const { data, error } = await supabase.from('payment_schedule').insert(rows).select();
      if (error) throw error;
      return res.status(200).json({ rows: data });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── POST ?action=add-row — split a deal's schedule with an extra invoice row
  //    (e.g. a second Initial Deposit/Production/Final set for a specific room) ──
  if (req.method === 'POST' && action === 'add-row') {
    const { hubspot_deal_id, stage, room, amount, est_date } = req.body ?? {};
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    if (!STAGE_ORDER.includes(stage)) return res.status(400).json({ error: `stage must be one of ${STAGE_ORDER.join(', ')}` });
    try {
      const { data, error } = await supabase
        .from('payment_schedule')
        .insert({
          hubspot_deal_id,
          stage,
          room: room || null,
          label: stageLabel(stage, room || null),
          sort_order: STAGE_ORDER.indexOf(stage),
          amount: Number(amount) || 0,
          est_date: est_date || null,
        })
        .select()
        .single();
      if (error) throw error;
      return res.status(200).json({ row: data });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── POST ?action=delete-row — remove a single invoice row from a deal's schedule ──
  if (req.method === 'POST' && action === 'delete-row') {
    const { id } = req.body ?? {};
    if (!id) return res.status(400).json({ error: 'Missing id' });
    try {
      const { error } = await supabase.from('payment_schedule').delete().eq('id', id);
      if (error) throw error;
      return res.status(200).json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── POST ?action=delete-room — remove every row in a room/split at once.
  //    add-room creates all 3 stage rows in one step; this is the matching
  //    bulk delete so undoing a split doesn't mean deleting each row by hand. ──
  if (req.method === 'POST' && action === 'delete-room') {
    const { hubspot_deal_id, room } = req.body ?? {};
    if (!hubspot_deal_id) return res.status(400).json({ error: 'Missing hubspot_deal_id' });
    try {
      const { data, error } = await scopeToRoomGroup(
        supabase.from('payment_schedule').delete().eq('hubspot_deal_id', hubspot_deal_id),
        room,
      ).select('id');
      if (error) throw error;
      return res.status(200).json({ ok: true, deletedIds: (data ?? []).map((r) => r.id) });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // ── PATCH — edit one stage row (amount, est_date, invoice_date, paid_date, note, room) ──
  if (req.method === 'PATCH') {
    const { id, amount, est_date, invoice_date, paid_date, note, room } = req.body ?? {};
    if (!id) return res.status(400).json({ error: 'Missing id' });
    try {
      // Fetch the pre-update row first — needed both to guard fields that are
      // now synced from QuickBooks, and (below) to tell whether
      // invoice_date/paid_date actually changed (not just resubmitted)
      // before logging a HubSpot note, and so a room-only edit can recompute
      // label from the row's own stage.
      const { data: before, error: beforeErr } = await supabase
        .from('payment_schedule')
        .select('*')
        .eq('id', id)
        .single();
      if (beforeErr) throw beforeErr;

      // Once a deal/room group is linked to a QuickBooks invoice, QBO owns
      // amount/invoice_date/paid_date — locked in the UI, and guarded here
      // too rather than relying on the UI alone.
      if (before?.qb_invoice_id && (amount !== undefined || invoice_date !== undefined || paid_date !== undefined)) {
        return res.status(400).json({ error: 'Amount, Invoice Date, and Paid Date are synced from QuickBooks for this row — unlink the invoice first to edit them manually.' });
      }

      const update = { updated_at: new Date().toISOString() };
      if (amount !== undefined) {
        if (amount !== null && (Number.isNaN(Number(amount)) || Number(amount) < 0)) {
          return res.status(400).json({ error: 'Amount must be a non-negative number' });
        }
        update.amount = amount === null ? 0 : Number(amount);
      }
      if (est_date !== undefined)     update.est_date     = est_date || null;
      if (invoice_date !== undefined) update.invoice_date = invoice_date || null;
      if (paid_date !== undefined)    update.paid_date    = paid_date || null;
      if (note !== undefined)         update.note         = note || null;
      if (room !== undefined) {
        update.room = room || null;
        update.label = stageLabel(before?.stage, room || null);
      }

      const { data, error } = await supabase
        .from('payment_schedule')
        .update(update)
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;

      // Log a note on the HubSpot deal when invoice/paid date changed — this is
      // the one thing in Financial Management that's worth surfacing on the deal
      // itself, so sales/ops can see payment status without opening this panel.
      if (before && process.env.HUBSPOT_ACCESS_TOKEN && data.hubspot_deal_id) {
        const noteBody = buildScheduleActivityNote(before, data);
        if (noteBody) {
          try {
            await createDealNote(data.hubspot_deal_id, noteBody);
          } catch (noteErr) {
            console.error('[admin-cashflow] createDealNote error (non-fatal):', noteErr.message);
          }
        }
      }

      return res.status(200).json({ row: data });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
