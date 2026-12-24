// Which amount is right when a QuickBooks estimate and the deal's Quote Amount differ.
// "The Quote Amount is right" is kept as a financial_audit_log row (old_value = estimate total, new_value =
// quote amount), so it carries who and when, and stops applying as soon as either number changes.
export const AMOUNT_CONFIRMED_FIELD = 'quote_confirmed';

/** Latest confirmation per deal. Rows must come newest first. */
export function confirmedByDeal(rows) {
  const map = new Map();
  for (const r of rows ?? []) {
    const id = String(r.hubspot_deal_id);
    if (!map.has(id)) map.set(id, { estimate: Number(r.old_value), quote: Number(r.new_value), by: r.actor, at: r.at });
  }
  return map;
}

/** The confirmation, if it was made for exactly these two amounts. */
export function confirmationFor(choice, estimateTotal, quote) {
  if (!choice) return null;
  return Math.abs(choice.estimate - estimateTotal) < 0.01 && Math.abs(choice.quote - quote) < 0.01 ? choice : null;
}
