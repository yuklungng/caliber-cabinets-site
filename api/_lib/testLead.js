/**
 * One made-up Closed Won lead with a paid deposit, to show how a job goes from the sale to the shop.
 *
 * It exists only on a deployment with READ_ONLY_PREVIEW=1. It is added to what is read there and is stored nowhere: not in
 * the leads, not in HubSpot, not in QuickBooks. On the live site every function here gives the list back as it was.
 * Putting it in the shop makes a normal job in the dev_ tables. "Take this job off" on its page works for this job, and then
 * the lead waits under "Ready to start" again, so it can be shown as often as needed.
 */
import { TEST_DEAL_ID } from '../../src/components/production/testDeal.js';
import { isReadOnlyPreview } from './readonly.js';

export { TEST_DEAL_ID };
export const TEST_NAME = 'Nora Sampleton';
const NUMBER = '99001';
const SIGNED = '2026-12-21T18:00:00.000Z';
const SENT = '2026-12-14T18:00:00.000Z';
const TOTAL = 40000;

export const isTestDeal = (id) => isReadOnlyPreview() && String(id ?? '') === TEST_DEAL_ID;

const lead = () => ({
  id: `hs-${TEST_DEAL_ID}`, // "hs-" leads have no row in the leads table, so nothing tries to change one
  created_at: '2026-12-01T18:00:00.000Z', form_type: 'homeowner-consultation', status: 'new', activities: {},
  fields: {
    firstName: 'Nora', lastName: 'Sampleton', email: 'nora@example.com', phone: '555-555-0142', city: 'Sampletown', state: 'CA', projectType: 'Kitchen',
    projectAddress: '12 Sample St, Sampletown', quote_amount: TOTAL, leadSource: 'Test', description: 'Test lead for the walkthrough. Not a real customer.',
  },
  hubspot_deal_id: TEST_DEAL_ID, hubspot_contact_id: null, hs_deal_url: null,
  hs_stage_id: 'closedwon', hs_stage_label: 'Closed Won', hs_stage_date: SIGNED, hs_last_activity_date: SIGNED,
  hs_date_entered_new_request: '2026-12-01T18:00:00.000Z', hs_date_entered_quote_sent: SENT, hs_date_entered_contract_sent: SENT, hs_date_entered_closed_won: SIGNED,
});

const row = (stage, i, amount, rest) => ({
  id: `test-${stage}`, hubspot_deal_id: TEST_DEAL_ID, stage, room: 'Kitchen', label: null, sort_order: i, amount, invoice_date: '2026-12-21', paid_date: null, note: '',
  qb_invoice_id: 'test-99001', qb_invoice_number: NUMBER, qb_total: TOTAL, qb_balance: TOTAL / 2, qb_paid_amount: 0, qb_synced_at: '2026-12-26T18:00:00.000Z', delivery_date: '2027-01-26', install_date: '2027-01-27', ...rest,
});
const rows = () => [
  row('initial_deposit', 0, TOTAL * 0.5, { est_date: '2026-12-21', paid_date: '2026-12-26', qb_paid_amount: TOTAL * 0.5 }),
  row('production_payment', 1, TOTAL * 0.45, { est_date: '2027-01-05' }),
  row('final_payment', 2, TOTAL * 0.05, { est_date: '2027-01-27' }),
];

export const withTestLead = (leads) => (isReadOnlyPreview() ? [...leads, lead()] : leads);
export const withTestSchedule = (schedule) => (isReadOnlyPreview() ? [...schedule, ...rows()] : schedule);
export const testDeals = () => (isReadOnlyPreview() ? [{ hubspot_deal_id: TEST_DEAL_ID, name: TEST_NAME, contract_amount: TOTAL, closed_at: SIGNED, hs_deal_url: null }] : []);
