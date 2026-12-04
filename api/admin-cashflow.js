/* global process */
import './_lib/readonly.js';
import { createClient } from '@supabase/supabase-js';
import { batchGetDealStages, createDealNote, getAllPipelineDeals } from './_lib/hubspot.js';
import { checkAuth } from './_lib/auth.js';
import { isReadOnlyPreview } from './_lib/readonly.js';
import { startConnect, completeConnect, getConnectionStatus, disconnect as qbDisconnect, qbFetch, qbQuery, qbGetInvoice, qbGetEstimate, qbGetInvoicesForCustomer, qbGetPaymentsForCustomer } from './_lib/quickbooks.js';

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
// read-only, never writes back to either. Schedule rows live in their own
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

  // Waterfall: cumulative payments against each stage's running threshold —
  // this decides paid_date (the stage is only "Paid" once fully covered).
  let cumulativeThreshold = 0;
  const paidDates = newAmounts.map((amt) => {
    cumulativeThreshold += amt;
    let running = 0;
    for (const p of payments) {
      running += p.amount;
      if (running >= cumulativeThreshold - 0.01) return p.date; // epsilon for float rounding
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
 * Contract total = the lead's Quote Amount when this is the deal's only
 * split, otherwise the estimate's own total. Mismatches come back as warnings
 * (and the estimate total is stored so the UI can flag it later too).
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
  if (customerId) {
    const [customerInvoices, allPayments] = await Promise.all([
      qbGetInvoicesForCustomer(customerId),
      qbGetPaymentsForCustomer(customerId),
    ]);
    for (const inv of customerInvoices) {
      const fromEstimate = (inv.LinkedTxn ?? []).some((t) => t.TxnType === 'Estimate' && t.TxnId === estimate.Id);
      if (fromEstimate || linkedIds.includes(inv.Id)) invoicesById.set(inv.Id, inv);
    }
    payments = allPayments;
  }
  for (const id of linkedIds) {
    if (!invoicesById.has(id)) invoicesById.set(id, await qbGetInvoice(id));
  }
  // Voided invoices come back with a zero total; they aren't a billing stage.
  const invoices = [...invoicesById.values()]
    .filter((inv) => inv && (Number(inv.TotalAmt) || 0) > 0)
    .sort((a, b) => String(a.TxnDate ?? '').localeCompare(String(b.TxnDate ?? '')) || Number(a.Id) - Number(b.Id));

  const { data: dealRows, error: dealRowsErr } = await supabase
    .from('payment_schedule').select('*').eq('hubspot_deal_id', hubspot_deal_id);
  if (dealRowsErr) throw dealRowsErr;
  const rows = (dealRows ?? [])
    .filter((r) => (r.room ?? null) === (room ?? null))
    .sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage));
  if (rows.length === 0) throw new Error('No payment schedule rows found for that deal/room.');
  const groupCount = new Set((dealRows ?? []).map((r) => r.room ?? '')).size;

  const { data: lead } = await supabase.from('leads').select('fields').eq('hubspot_deal_id', hubspot_deal_id).maybeSingle();
  const quote = Number(lead?.fields?.quote_amount) || 0;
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
  if (quoteGoverns && Math.abs(estimateTotal - quote) > 0.01) {
    warnings.push(`The QuickBooks estimate total (${money(estimateTotal)}) doesn't match this lead's Quote Amount (${money(quote)}). Update whichever is out of date. Planned amounts use the Quote Amount.`);
  }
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
    if (!inv || estimateTotal <= 0) return;
    const pct = (Number(inv.TotalAmt) / estimateTotal) * 100;
    const expected = pctByStage[rows[i].stage];
    if (expected && Math.abs(pct - expected) > 2) {
      warnings.push(`Invoice #${inv.DocNumber ?? inv.Id} is ${Math.round(pct * 10) / 10}% of the estimate; ${STAGE_LABELS[rows[i].stage]} is normally ${expected}%.`);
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
  // TEMPORARY, read-only, preview only: QuickBooks reports and SELECT queries
  // for a one-off multi-year review. Both return 404 unless READ_ONLY_PREVIEW=1,
  // so they never run on the live site even if this branch merges. Remove once
  // the review is recorded.
  if (req.method === 'GET' && (action === 'qb-report' || action === 'qb-query')) {
    if (!isReadOnlyPreview()) return res.status(404).json({ error: 'Not found' });
    if (!auth.isSuperAdmin) return res.status(403).json({ error: 'Super admin required' });
    const q = req.query ?? {};
    try {
      if (action === 'qb-report') {
        const REPORTS = new Set(['ProfitAndLoss', 'BalanceSheet', 'CashFlow', 'CustomerSales', 'VendorExpenses', 'AgedReceivables', 'AgedPayables']);
        if (!REPORTS.has(q.report)) return res.status(400).json({ error: 'Unknown report' });
        const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
        const params = new URLSearchParams();
        for (const k of ['start_date', 'end_date']) {
          if (q[k] == null) continue;
          if (!isDate(q[k])) return res.status(400).json({ error: `Bad ${k}` });
          params.set(k, q[k]);
        }
        if (q.summarize_column_by != null) {
          if (!['Total', 'Year', 'Quarter', 'Month', 'Customers', 'Vendors', 'Classes'].includes(q.summarize_column_by)) return res.status(400).json({ error: 'Bad summarize_column_by' });
          params.set('summarize_column_by', q.summarize_column_by);
        }
        if (q.accounting_method != null) {
          if (!['Accrual', 'Cash'].includes(q.accounting_method)) return res.status(400).json({ error: 'Bad accounting_method' });
          params.set('accounting_method', q.accounting_method);
        }
        params.set('minorversion', '65');
        const r = await qbFetch(`/reports/${q.report}?${params}`);
        if (!r.ok) return res.status(r.status).json({ error: `QuickBooks report ${r.status}: ${await r.text()}` });
        return res.status(200).json(await r.json());
      }
      const sql = String(q.q ?? '').trim();
      const ENTITIES = ['Invoice', 'Bill', 'Purchase', 'Payment', 'Deposit', 'SalesReceipt', 'JournalEntry', 'Customer', 'Vendor', 'Account'];
      const m = /^select\s.+?\sfrom\s+([a-z]+)\b/is.exec(sql);
      if (!m || sql.includes(';') || !ENTITIES.includes(m[1])) return res.status(400).json({ error: 'Only SELECT on allowlisted entities' });
      const r = await qbFetch(`/query?query=${encodeURIComponent(sql)}&minorversion=65`);
      if (!r.ok) return res.status(r.status).json({ error: `QuickBooks query ${r.status}: ${await r.text()}` });
      const data = await r.json();
      return res.status(200).json(data?.QueryResponse ?? {});
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
  // TEMPORARY, read-only: job-cost report from QuickBooks. For each customer
  // with an invoice in the window it adds up what was billed and what bills and
  // expenses were assigned to that customer, then reports margin before labor.
  // Job numbers only (no customer names). Remove once the answer is recorded.
  if (req.method === 'GET' && action === 'qb-job-cost') {
    if (!auth.isSuperAdmin) return res.status(403).json({ error: 'Super admin required' });
    try {
      const months = 18;
      const since = new Date(Date.now() - months * 30.4 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const paged = async (entity) => {
        const out = [];
        for (let start = 1; ; start += 1000) {
          const rows = await qbQuery(`SELECT * FROM ${entity} WHERE TxnDate >= '${since}' ORDERBY Id STARTPOSITION ${start} MAXRESULTS 1000`, entity);
          out.push(...rows);
          if (rows.length < 1000) break;
        }
        return out;
      };
      const [invoices, bills, purchases] = await Promise.all([paged('Invoice'), paged('Bill'), paged('Purchase')]);

      const jobs = new Map();
      for (const inv of invoices) {
        const cid = inv.CustomerRef?.value;
        if (!cid) continue;
        const j = jobs.get(cid) ?? { docs: [], revenue: 0, open: 0, type: null, bills: 0, expenses: 0 };
        j.docs.push(Number(inv.DocNumber) || inv.DocNumber);
        j.revenue += (inv.TotalAmt ?? 0) - (inv.TxnTaxDetail?.TotalTax ?? 0);
        j.open += inv.Balance ?? 0;
        j.type = (inv.CustomField ?? []).find((f) => f.Name === 'Sales Type')?.StringValue || j.type;
        jobs.set(cid, j);
      }

      const vendors = new Map();
      const accounts = new Map();
      let assigned = 0;
      let unassigned = 0;
      const addLines = (txn, kind, vendorName, sign) => {
        for (const l of txn.Line ?? []) {
          const d = l.AccountBasedExpenseLineDetail ?? l.ItemBasedExpenseLineDetail;
          if (!d) continue;
          const amt = (l.Amount ?? 0) * sign;
          const cid = d.CustomerRef?.value;
          if (cid) {
            assigned += amt;
            vendors.set(vendorName, (vendors.get(vendorName) ?? 0) + amt);
            const acct = d.AccountRef?.name ?? d.ItemRef?.name ?? 'Unknown';
            accounts.set(acct, (accounts.get(acct) ?? 0) + amt);
            const j = jobs.get(cid);
            if (j) j[kind] += amt;
          } else {
            unassigned += amt;
          }
        }
      };
      for (const b of bills) addLines(b, 'bills', b.VendorRef?.name ?? 'Unknown', 1);
      for (const p of purchases) addLines(p, 'expenses', p.EntityRef?.name ?? 'Unknown', p.Credit ? -1 : 1);

      const r0 = (n) => Math.round(n);
      const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);
      const rows = [...jobs.values()].map((j) => {
        const cost = j.bills + j.expenses;
        const nums = j.docs.filter((d) => typeof d === 'number');
        return {
          job: nums.length ? Math.min(...nums) : 0,
          invoices: j.docs.length,
          type: j.type,
          complete: j.open < 1,
          revenue: r0(j.revenue),
          cost: r0(cost),
          marginPct: pct(j.revenue - cost, j.revenue),
        };
      }).sort((a, b) => b.job - a.job);

      const done = rows.filter((r) => r.complete && r.cost > 0);
      const margins = done.map((r) => r.marginPct).filter((m) => m !== null).sort((a, b) => a - b);
      const q = (p) => (margins.length ? margins[Math.min(margins.length - 1, Math.floor(p * margins.length))] : null);
      const byType = {};
      for (const r of done) {
        const t = r.type ?? '(none)';
        byType[t] ??= { jobs: 0, revenue: 0, cost: 0 };
        byType[t].jobs += 1; byType[t].revenue += r.revenue; byType[t].cost += r.cost;
      }
      for (const t of Object.values(byType)) t.marginPct = pct(t.revenue - t.cost, t.revenue);
      const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, r0(v)]);

      return res.status(200).json({
        window: { since, months },
        counts: { invoices: invoices.length, bills: bills.length, expenses: purchases.length, jobs: rows.length, completeJobsWithCost: done.length, completeJobsNoCost: rows.filter((r) => r.complete && r.cost === 0).length },
        spend: { assignedToJobs: r0(assigned), notAssigned: r0(unassigned), assignedSharePct: pct(assigned, assigned + unassigned) },
        completeJobs: {
          revenue: r0(done.reduce((s, r) => s + r.revenue, 0)),
          cost: r0(done.reduce((s, r) => s + r.cost, 0)),
          weightedMarginPct: pct(done.reduce((s, r) => s + r.revenue - r.cost, 0), done.reduce((s, r) => s + r.revenue, 0)),
          marginP25: q(0.25), marginMedian: q(0.5), marginP75: q(0.75),
          byType,
        },
        topVendors: top(vendors, 15),
        topAccounts: top(accounts, 12),
        jobs: rows.slice(0, 150),
      });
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
      if (('install_date' in changes || 'completion_date' in changes) && !final) {
        return res.status(400).json({ error: 'This section has no Final Payment row to hold the installation dates.' });
      }

      const now = new Date().toISOString();
      const saves = [];
      if ('delivery_date' in changes) {
        const patch = { delivery_date: changes.delivery_date, updated_at: now };
        if (changes.delivery_date) patch.est_date = shiftDate(changes.delivery_date, -21);
        saves.push(supabase.from('payment_schedule').update(patch).eq('id', production.id).select().single());
      }
      if ('install_date' in changes || 'completion_date' in changes) {
        const patch = { updated_at: now };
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
      return res.status(200).json({ rows: results.map((r) => r.data) });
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
