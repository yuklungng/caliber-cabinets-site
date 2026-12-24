// Action Items on the Financial tab: one reminder per unpaid stage.
//
// What counts as OVERDUE (Mike, 2026-12-23) follows the job's own dates, not the invoice date:
//  - Initial Deposit: unpaid more than 14 days after its invoice (or its invoice was never sent by the
//    Est. Date). Caliber does not start a project until the deposit is paid.
//  - Production Payment: not paid by the installation date.
//  - Final Payment: still unpaid after the substantial completion date.
// With no installation / completion date set, those two are never overdue; the reminder asks for the date instead.
// The Est. Date (3 weeks before delivery for Production) or, for a stage with its own invoice,
// invoice date + 14 days only decides when a stage moves from Upcoming to Due Soon.
// A stage with no QuickBooks link can't see payments, so it is never called overdue: past its deadline it
// becomes "Not linked" (check QuickBooks) instead.
const DAY = 86400000;
const FOLLOW_UP_DAYS = 14;
const SOON_DAYS = 7;

export function parseLocalDate(s) {
  if (!s) return null;
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
  return y ? new Date(y, m - 1, d) : null;
}
const addDays = (date, n) => (date ? new Date(date.getFullYear(), date.getMonth(), date.getDate() + n) : null);
const short = (d, today) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Dates for one room. A room with no date of its own uses the latest one set on the deal's other rooms. */
export function roomDates(deal, room) {
  const pick = (key) => {
    const all = (deal.stages ?? []).filter((s) => s[key]);
    const own = all.filter((s) => (s.room ?? '') === room);
    return parseLocalDate((own.length ? own : all).map((s) => s[key]).sort().at(-1));
  };
  return { delivery: pick('delivery_date'), install: pick('install_date'), completion: pick('completion_date') };
}

/**
 * When a stage's money is expected ("YYYY-MM-DD"): its Est. Date, else worked out from the job's dates
 * (a room with none uses the deal's other rooms): Production 3 weeks before delivery, Final at substantial
 * completion or installation, a deposit 14 days after its invoice. Null when nothing is known.
 */
export function expectedDate(deal, stage) {
  if (stage.est_date) return String(stage.est_date).slice(0, 10);
  const { delivery, install, completion } = roomDates(deal, stage.room ?? '');
  const d = stage.stage === 'final_payment' ? (completion ?? install)
    : stage.stage === 'production_payment' ? addDays(delivery, -21)
      : addDays(parseLocalDate(stage.invoice_date), FOLLOW_UP_DAYS);
  return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : null;
}

export function computeActionItems(deals, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysTo = (d) => Math.round((d - today) / DAY);
  const items = [];

  for (const deal of deals ?? []) {
    for (const stage of deal.stages ?? []) {
      if (stage.paid_date) continue;
      const amount = Math.max(0, (Number(stage.amount) || 0) - (Number(stage.qb_paid_amount) || 0));
      if (amount < 1) continue; // nothing to collect, e.g. the empty stages of a change order billed all at once

      const isFinal = stage.stage === 'final_payment';
      const isDeposit = stage.stage === 'initial_deposit';
      const { delivery, install, completion } = roomDates(deal, stage.room ?? '');
      const invoicedOn = parseLocalDate(stage.invoice_date);
      const deadline = isFinal ? completion
        : isDeposit ? (invoicedOn ? addDays(invoicedOn, FOLLOW_UP_DAYS) : parseLocalDate(stage.est_date))
          : install;
      const overdue = !!deadline && (stage.stage === 'production_payment' ? daysTo(deadline) <= 0 : daysTo(deadline) < 0);

      // One QuickBooks invoice shared by all three stages: its date says nothing about this stage.
      const sharedInvoice = !!stage.qb_invoice_id && (!stage.qb_estimate_id
        || deal.stages.some((s) => s !== stage && s.qb_invoice_id === stage.qb_invoice_id));
      const ownInvoiceDate = !sharedInvoice || isDeposit ? invoicedOn : null;
      const derived = isFinal ? (completion ?? install) : isDeposit ? null : addDays(delivery, -21);
      const remindOn = ownInvoiceDate ? addDays(ownInvoiceDate, FOLLOW_UP_DAYS) : (parseLocalDate(stage.est_date) ?? derived ?? deadline);
      if (!remindOn) continue;

      const days = daysTo(remindOn);
      const unlinked = !stage.qb_invoice_id && !stage.qb_estimate_id;
      const urgency = overdue ? (unlinked ? 'unlinked' : 'overdue')
        : days <= SOON_DAYS || (deadline && daysTo(deadline) <= SOON_DAYS) ? 'dueSoon' : 'upcoming';

      const billed = !!stage.invoice_date;
      let message;
      if (overdue && isDeposit) {
        message = billed ? `Deposit unpaid ${plural(-daysTo(invoicedOn), 'day')} after invoicing, project on hold until paid` : `Deposit invoice was due ${short(deadline, today)}`;
      } else if (overdue) message = isFinal ? `Not paid by substantial completion (${short(deadline, today)})` : `Not paid before installation (${short(deadline, today)})`;
      else if (ownInvoiceDate) {
        const since = -daysTo(ownInvoiceDate);
        message = since <= 0 ? 'Invoiced today, awaiting payment' : `Invoiced ${plural(since, 'day')} ago, awaiting payment`;
      } else if (days < 0) message = billed ? `Payment expected since ${short(remindOn, today)}` : `Ready to invoice since ${short(remindOn, today)}`;
      else if (days === 0) message = billed ? 'Payment due today' : 'Invoice due today';
      else message = `${billed ? 'Payment' : 'Invoice'} due in ${plural(days, 'day')}`;

      if (overdue && unlinked) {
        const was = isDeposit ? `deposit was due ${short(deadline, today)}` : `${isFinal ? 'substantial completion' : 'installation'} was ${short(deadline, today)}`;
        message = `Not linked to QuickBooks, may already be paid · ${was}`;
      }

      let note = null;
      if (!overdue && !isDeposit) {
        if (deadline) note = `${isFinal ? 'substantial completion' : 'installation'} ${short(deadline, today)}`;
        else note = isFinal ? 'no completion date set' : 'no installation date set';
      }

      items.push({
        key: `${stage.id ?? `${deal.hubspot_deal_id}-${stage.stage}`}-${billed ? 'followup' : 'invoice'}`,
        dealId: deal.hubspot_deal_id,
        dealName: deal.name,
        invoiceNumber: stage.qb_invoice_number ?? null,
        stageLabel: stage.label,
        amount,
        urgency,
        action: urgency === 'unlinked' ? 'Check QuickBooks' : billed ? 'Follow up on payment' : 'Send invoice',
        message,
        note,
        sortDate: overdue ? deadline : remindOn,
      });
    }
  }

  const order = { overdue: 0, unlinked: 1, dueSoon: 2, upcoming: 3 };
  return items.sort((a, b) => order[a.urgency] - order[b.urgency] || a.sortDate - b.sortDate);
}

/** The delivery / install date a deal sorts by: its next upcoming one, else its most recent past one. */
export function dealMilestoneDate(deal, key, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dates = (deal.stages ?? []).map((s) => parseLocalDate(s[key])).filter(Boolean).sort((a, b) => a - b);
  return dates.find((d) => d >= today) ?? dates.at(-1) ?? null;
}

/** Soonest first: upcoming jobs in date order, then past ones (latest first), then jobs with no date. */
export function compareByMilestone(a, b, key, latestFirst = false, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const da = dealMilestoneDate(a, key, now);
  const db = dealMilestoneDate(b, key, now);
  if (!da || !db) return (da ? 0 : 1) - (db ? 0 : 1);
  if (latestFirst) return db - da;
  const pa = da < today, pb = db < today;
  if (pa !== pb) return pa ? 1 : -1;
  return pa ? db - da : da - db;
}
