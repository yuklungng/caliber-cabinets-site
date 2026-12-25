/* global process */
/**
 * Jobs kept in the portal instead of the Google Sheets (db/production/014), mounted inside handleProduction.
 * Writes only the dev_ tables named here; payment_schedule, QuickBooks and HubSpot are only read.
 *
 *   ready         GET   deals whose deposit is paid and that are not a job yet. No amounts are sent.
 *   job-start     POST  { dealId }                     the deal becomes a job in the shop; saying it twice makes one job
 *   job-details   POST  { rowId, changes }             stage, colors, address, people, note
 *   order-save    POST  { rowId, kind, changes }       materials, hardware or doors: ordered, expected, arrived, short, not needed
 *   order-arrived POST  { rowId, kind, done, seen }    "Here" on the touchscreen, and its undo (shop sign-in); seen: how the line
 *                                                      looked there, so an old screen never answers for something newer
 *   visit-save    POST  { id, rowId | jobLabel, changes, remove }
 *   visit-job     POST  { id, rowId, tied }         ties a visit and its list to a job, or (tied: false) takes them off it again
 *   item-save     POST  { id, rowId | visitId, text, remove }
 *   item-tick     POST  { id, done }                   a punch item done or not (shop sign-in)
 *   punch-import  GET   what would come over from the punch list sheet copy; POST brings it over, once
 *
 * What is saved here lies over the sheet's values when jobs are read (applyPortal), as step ticks do. Every change is written
 * to dev_job_changes before it is saved, so nothing changes without a trace.
 */
import { DEAL_SYSTEM, stageStatus } from './productionLinks.js';
import { buildJobList, readAll } from './productionJobs.js';
import { dealsOfJobs, datesOf, jobNumbers, readFinance, scheduleIndex } from './productionDates.js';
import { parseSheetDate, readRawRows } from './productionNormalize.js';
import { stableId } from './productionSync.js';
import { batchGetDealNames } from './hubspot.js';
import { ORDER_KINDS, SHOP_ONLY_STEPS, STATIONS, hardwareReceived, orderSeen } from '../../src/components/production/shopStages.js';
import { addressOf, goingBack, shortDealName } from '../../src/components/production/jobRules.js';
import { sameJobKey } from './productionFollow.js';

const ACTIONS = new Set(['ready', 'job-start', 'job-details', 'order-save', 'order-arrived', 'visit-save', 'visit-job', 'item-save', 'item-tick', 'punch-import']);
export const isPortalAction = (action) => ACTIONS.has(action);

// ---- Input ----------------------------------------------------------------------------------------------------------

class BadInput extends Error {}
class Conflict extends Error {}
const bad = (message) => { throw new BadInput(message); };
const isId = (v) => typeof v === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function cleanText(value, label, max, { lines = false } = {}) {
  if (value === null) return '';
  if (typeof value !== 'string') bad(`${label} must be text`);
  // eslint-disable-next-line no-control-regex
  const text = (lines ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ') : value.replace(/[\s\u0000-\u001f]+/g, ' ')).trim();
  if (text.length > max) bad(`${label} is too long (${max} characters at most)`);
  return text;
}
function cleanDay(value, label) {
  if (value === null || value === '') return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value || value < '2020' || value > '2041') bad(`${label} is not a date`);
  return value;
}
const cleanBool = (value, label) => (typeof value === 'boolean' ? value : bad(`${label} must be true or false`));
const text = (col, label, max, opt) => [col, (v) => cleanText(v, label, max, opt)];
const day = (col, label) => [col, (v) => cleanDay(v, label)];
const bool = (col, label) => [col, (v) => cleanBool(v, label)];

const DETAIL_FIELDS = {
  stage: ['stage', (v) => (['ready', 'shop', 'finished'].includes(v) ? v : bad('stage must be ready, shop or finished'))],
  address: text('address', 'Address', 300), contactName: text('contact_name', 'Name', 120), contactPhone: text('contact_phone', 'Phone', 60),
  installer: text('installer', 'Installer', 120), deliveryTime: text('delivery_time', 'Delivery time', 60),
  confirmed: ['confirmed', (v) => cleanBool(v, 'Confirmed')],
  paintColor: text('paint_color', 'Paint color', 200), pvcTapeColor: text('edge_color', 'Edge band color', 200),
  note: text('note', 'Note', 1000, { lines: true }),
};
const orNull = ([col, fn]) => [col, (v) => fn(v) || null];
const ORDER_FIELDS = {
  orderedOn: day('ordered_on', 'Ordered'), dueOn: day('due_on', 'Expected'), arrivedOn: day('arrived_on', 'Arrived'),
  shortNote: orNull(text('short_note', 'What is short', 200)), shortArrivedOn: day('short_arrived_on', 'The rest arrived'), notNeeded: bool('not_needed', 'Not needed'),
};
const VISIT_FIELDS = {
  on: day('visit_on', 'Day'), time: orNull(text('visit_time', 'Time', 60)), who: orNull(text('who', 'Who goes', 120)), phone: orNull(text('call_phone', 'Phone', 60)),
  confirmed: bool('confirmed', 'Confirmed'), partsReady: bool('parts_ready', 'Parts ready'), done: ['done', (v) => cleanBool(v, 'Done')],
};

/** The changes of a request as table columns. An unknown field is refused, so a typo can never look saved. */
export function cleanChanges(kind, changes) {
  const fields = { details: DETAIL_FIELDS, order: ORDER_FIELDS, visit: VISIT_FIELDS }[kind];
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) bad('Nothing to save');
  return Object.fromEntries(Object.entries(changes).map(([k, v]) => {
    if (!own(fields, k)) bad(`Unknown field: ${k.slice(0, 40)}`);
    const [col, fn] = fields[k];
    return [col, fn(v)];
  }));
}

// ---- Reading: the portal's values over the sheet's ----------------------------------------------------------------------

/**
 * True only when the database says a table is not there (014 not applied yet). Anything else, a schema cache that is still
 * loading included, is a failure to read and must not look like "no data".
 */
export const isMissingTable = (e) => /could not find the table|relation "?[\w.]+"? does not exist/i.test(String(e?.message ?? e));

/** Everything kept in the portal, or { setup: false } while its tables do not exist. Throws when they cannot be read. */
export async function readPortal(supabase, tbl) {
  const live = (q) => q.is('removed_at', null).order('id');
  try {
    const [details, orders, visits, items] = await Promise.all([
      readAll(supabase, tbl('job_details'), '*', (q) => q.order('job_row_id')),
      readAll(supabase, tbl('job_orders'), '*', (q) => q.order('id')),
      readAll(supabase, tbl('job_visits'), '*', live),
      readAll(supabase, tbl('job_items'), '*', live),
    ]);
    // A visit's own list is always where the visit is, also when tying the two to a job stopped halfway (visit-job).
    const jobOf = new Map(visits.map((v) => [v.id, v.job_row_id ?? null]));
    return { setup: true, details, orders, visits, items: items.map((i) => (jobOf.has(i.visit_id) ? { ...i, job_row_id: jobOf.get(i.visit_id) } : i)) };
  } catch (e) {
    if (isMissingTable(e)) return { setup: false, details: [], orders: [], visits: [], items: [] };
    throw e;
  }
}

/** What the sheet (or a hardware photo) says about one order line. */
export function sheetLine(kind, job) {
  const line = { kind, orderedOn: null, ordered: false, dueOn: null, dueText: null, arrivedOn: null, here: false, shortNote: null, shortArrivedOn: null, notNeeded: false };
  if (kind === 'materials') return { ...line, ordered: job.paintOrdered === true, dueOn: job.paintArrives?.on ?? null, dueText: job.paintArrives?.text ?? null };
  if (kind === 'doors') return { ...line, dueOn: job.doorsArrive?.on ?? null, dueText: job.doorsArrive?.text ?? null };
  const orders = job.hardware ?? [];
  const last = (list) => list.filter(Boolean).sort().pop() ?? null;
  const here = orders.length > 0 && orders.every(hardwareReceived);
  return { ...line, ordered: orders.length > 0, orderedOn: last(orders.map((o) => o.orderedOn ?? (o.captured?.at ? shopToday(new Date(o.captured.at)) : null))), here, arrivedOn: here ? last(orders.map((o) => o.receivedOn)) : null };
}

/**
 * One order line as the screens get it. A saved row wins whole; a hardware photo still says when it was ordered, and the sheet's
 * "ordered" box stays. A row that says no more than the sheet does ("Here", then undone) is the sheet's line again.
 */
export function orderLine(kind, row, job) {
  const sheet = sheetLine(kind, job);
  const same = row && !row.arrived_on && !sheet.here && !row.short_note && row.not_needed !== true
    && (row.ordered_on ?? null) === sheet.orderedOn && (row.due_on ?? null) === sheet.dueOn;
  // The hardware list says when it was ordered. That day cannot be taken away here, only another one typed over it.
  const orderedFromList = kind === 'hardware' && Boolean(sheet.orderedOn) && (row?.ordered_on ?? sheet.orderedOn) === sheet.orderedOn;
  if (!row || same) return { ...sheet, fromSheet: job.origin !== 'portal', ...(orderedFromList ? { orderedFromList } : {}) };
  return {
    kind, orderedOn: row.ordered_on ?? (kind === 'hardware' ? sheet.orderedOn : null), ordered: sheet.ordered,
    dueOn: row.due_on ?? null, dueText: row.due_on ? null : sheet.dueText, dueFromSheet: Boolean(row.due_on) && row.due_on === sheet.dueOn,
    arrivedOn: row.arrived_on ?? null, here: Boolean(row.arrived_on), shortNote: row.short_note ?? null, shortArrivedOn: row.short_arrived_on ?? null,
    notNeeded: row.not_needed === true, fromSheet: false, ...(orderedFromList ? { orderedFromList } : {}),
  };
}

/** The columns of a first saved row, copied from the sheet, so touching one field never loses the others. */
export const seedOrder = (line, today) => ({
  ordered_on: line.orderedOn, due_on: line.dueOn, arrived_on: line.here ? line.arrivedOn ?? today : null,
  short_note: null, short_arrived_on: null, not_needed: false,
});

/** What a "Here" tap (or its undo) changes, or null when it is already so. `row` is the saved or seeded row. */
export function arrivedChange(row, done, today) {
  const short = Boolean(row.short_note) && !row.short_arrived_on;
  if (done) return !row.arrived_on ? { arrived_on: today } : short ? { short_arrived_on: today } : null;
  if (row.short_note && row.short_arrived_on) return { short_arrived_on: null };
  return row.arrived_on ? { arrived_on: null } : null;
}

export const shapeVisit = (v) => ({
  id: v.id, rowId: v.job_row_id ?? null, label: v.job_label ?? null, address: addressOf(v.job_label), on: v.visit_on ?? null, time: v.visit_time ?? null, who: v.who ?? null,
  phone: v.call_phone ?? null, confirmed: v.confirmed === true, partsReady: v.parts_ready === true, done: Boolean(v.done_at), doneAt: v.done_at ?? null, doneBy: v.done_by ?? null,
});
export const shapeItem = (i) => ({ id: i.id, visitId: i.visit_id ?? null, text: i.text, done: i.done === true, doneAt: i.done_at ?? null, doneBy: i.done_by ?? null });

// The sheet keeps the name and the phone in one cell.
const PHONE = /(\+?1?[\s.-]*\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}\b.*)$/;
export function splitContact(cell) {
  const all = String(cell ?? '').replace(/\s+/g, ' ').trim();
  const phone = PHONE.exec(all)?.[1].trim() ?? null;
  return { name: (phone ? all.slice(0, all.lastIndexOf(phone)) : all).replace(/[\s,:;-]+$/, '') || null, phone };
}

/**
 * Sheet rows for a job that was already started in the portal are left out: typed on both, it is one job. Rows of
 * dev_production_jobs in, rows out.
 */
export function withoutDoubles(rows) {
  const numbers = new Set(rows.filter((r) => r.origin === 'portal' && !r.removed_at)
    .flatMap((r) => jobNumbers({ jobRef: r.job_ref, isTemp: r.ref_is_temp, name: r.job_name })));
  return numbers.size ? rows.filter((r) => r.origin === 'portal' || !numbers.has(String(r.job_number))) : rows;
}

/** The stage first: matching a job to its deal asks whether it is in the shop. */
export function applyStage(list, portal) {
  if (!portal.setup) return list;
  const by = new Map(portal.details.map((d) => [d.job_row_id, d]));
  return list.map((j) => {
    const stage = by.get(j.rowId)?.stage ?? (j.origin === 'portal' ? 'shop' : null);
    return { ...j, stage, inShop: stage ? stage === 'shop' : j.inShop };
  });
}

const group = (rows, key) => rows.reduce((m, r) => { const k = key(r); if (k) m.set(k, [...(m.get(k) ?? []), r]); return m; }, new Map());

/** The jobs with the portal's values over the sheet's. Without the tables, the list as it was. */
export function applyPortal(list, portal) {
  if (!portal.setup) return list;
  const details = new Map(portal.details.map((d) => [d.job_row_id, d]));
  const orders = new Map(portal.orders.map((o) => [`${o.job_row_id}|${o.kind}`, o]));
  const visits = group(portal.visits, (v) => v.job_row_id);
  const items = group(portal.items.filter((i) => i.list === 'punch'), (i) => i.job_row_id);
  return list.map((j) => {
    const d = details.get(j.rowId) ?? {};
    const over = (value, sheet) => (value === null || value === undefined ? sheet ?? null : value || null);
    const next = j.installs.find((e) => !e.completed) ?? null;
    const from = (key) => next?.[key] ?? [...j.installs].reverse().find((e) => e[key])?.[key] ?? null;
    const sheetContact = splitContact(from('contact'));
    const address = over(d.address, from('address'));
    const contactName = over(d.contact_name, sheetContact.name);
    const contactPhone = over(d.contact_phone, sheetContact.phone);
    const contact = [contactName, contactPhone].filter(Boolean).join(' ') || null;
    const edited = (v) => v !== null && v !== undefined;
    const own_ = {
      ...(edited(d.address) ? { address } : {}),
      ...(edited(d.contact_name) || edited(d.contact_phone) ? { contact } : {}),
    };
    const mine = (visits.get(j.rowId) ?? []).map(shapeVisit).sort((a, b) => Number(a.done) - Number(b.done) || (a.on ?? '9999').localeCompare(b.on ?? '9999'));
    return {
      ...j,
      installs: j.installs.map((e) => ({ ...e, ...own_, ...(e === next && edited(d.confirmed) ? { confirmed: d.confirmed } : {}) })),
      paintColor: over(d.paint_color, j.paintColor), pvcTapeColor: over(d.edge_color, j.pvcTapeColor),
      address, contact, contactName, contactPhone, installer: d.installer || null,
      deliveryTime: over(d.delivery_time, next?.deliveryTime), confirmed: d.confirmed ?? next?.confirmed === true, note: d.note || null,
      orders: ORDER_KINDS.map((k) => orderLine(k, orders.get(`${j.rowId}|${k}`), j)),
      visits: mine, visit: goingBack(mine),
      punch: (items.get(j.rowId) ?? []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).map(shapeItem),
    };
  });
}

/**
 * Jobs that are not in `list` any more but still have something kept here: the row was taken off the sheet, or is hidden behind
 * another one. Built as the jobs are, with gone: true. For the office only.
 */
export async function goneJobs(supabase, tbl, list, portal, ticks = []) {
  if (!portal.setup) return [];
  const listed = new Set(list.map((j) => j.rowId));
  const ids = [...new Set([...portal.details, ...portal.orders, ...portal.visits, ...portal.items, ...ticks].map((r) => r.job_row_id))].filter((id) => id && !listed.has(id));
  const rows = [];
  for (const part of chunks(ids)) rows.push(...await readAll(supabase, tbl('production_jobs'), '*', (q) => q.in('source_row_id', part).order('id')));
  return applyStage(buildJobList({ jobs: rows, installs: [], hardware: [], ticks, headings: false }), portal).map((j) => ({ ...j, inShop: false, gone: true }));
}

/** Aliases (see invoiceAliases) plus the other numbers a portal job was started with: "# 7001 / 7002 - Name" is one job. */
export function portalAliases(aliases, rows) {
  const refs = new Set(rows.map((r) => r.job_ref));
  const out = new Map(aliases);
  for (const r of rows.filter((x) => x.origin === 'portal')) {
    for (const n of jobNumbers({ jobRef: r.job_ref, isTemp: r.ref_is_temp, name: r.job_name })) if (!refs.has(`#${n}`) && !out.has(`#${n}`)) out.set(`#${n}`, r.job_ref);
  }
  return out;
}

/** Return visits to jobs that are not listed, each with its own items. */
export function looseVisits(portal) {
  const items = group(portal.items, (i) => (i.job_row_id ? null : i.visit_id));
  return portal.visits.filter((v) => !v.job_row_id).map((v) => ({ ...shapeVisit(v), items: (items.get(v.id) ?? []).map(shapeItem) }))
    .sort((a, b) => Number(a.done) - Number(b.done) || (a.on ?? '9999').localeCompare(b.on ?? '9999'));
}

/** dev_job_links rows, plus the deal a portal job was started from when nobody has said anything about its link. */
export function withPortalLinks(links, jobs) {
  const said = new Set(links.filter((l) => l.system === DEAL_SYSTEM).map((l) => l.job_ref));
  return [...links, ...jobs.filter((j) => j.dealId && !said.has(j.jobRef))
    .map((j) => ({ job_ref: j.jobRef, system: DEAL_SYSTEM, external_id: j.dealId, room: null, status: 'confirmed', basis: 'portal', decided_by: null, decided_at: null }))];
}

// ---- Ready to start ----------------------------------------------------------------------------------------------------

/**
 * Deals that may become a job: a deposit is paid, not everything is, and no job has the deal yet. Stages with nothing to
 * collect do not count as open. Returns [{ dealId, numbers, rooms, deliveryOn, installOn }]; never an amount.
 */
export function readyDeals({ jobs, schedule, links = [], invoiceRows = [], customerInvoices }) {
  const { byDeal, dealsOf } = scheduleIndex(schedule);
  const taken = new Set([...dealsOfJobs(jobs, { dealsOf, links, invoiceRows, customerInvoices }).values(), ...jobs.map((j) => j.dealId).filter(Boolean)]);
  const out = [];
  for (const [dealId, rows] of byDeal) {
    if (taken.has(dealId)) continue;
    const due = rows.filter((r) => r.amount === null || r.amount === undefined || Number(r.amount) > 0);
    if (!due.some((r) => r.stage === 'initial_deposit' && stageStatus(r) === 'Paid') || due.every((r) => stageStatus(r) === 'Paid')) continue;
    const numbers = [...new Set(rows.map((r) => r.qb_invoice_number).filter(Boolean).map(String))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    out.push({ dealId, numbers, rooms: [...new Set(rows.map((r) => r.room).filter(Boolean))], ...datesOf(rows, numbers) });
  }
  return out;
}

const words = (s) => String(s ?? '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4);
/**
 * A job already here that may be this deal under an old number, or with none: the same QuickBooks customer, or a job in the
 * shop with no deal whose name has the customer's last name. Only ever a question for a person, never a decision.
 */
export function maybeSameJob(deal, { jobs, matched, customerNumbers = [] }) {
  const free = jobs.filter((j) => !matched.has(j.id) && j.origin !== 'portal');
  const last = words(String(deal.name ?? '').split('(')[0]).pop();
  const hit = free.filter((j) => !j.isTemp && customerNumbers.includes(String(j.jobRef).replace(/^#/, ''))).pop()
    ?? (last ? free.find((j) => j.inShop === true && words(String(j.name ?? '').split('(')[0]).includes(last)) : null);
  return hit ? { jobRef: hit.jobRef, name: hit.name } : null;
}

/** "# 7001 / 7002 - Name ( Kitchen / Bath )", the way the shop has always written its jobs. */
export const portalJobName = ({ numbers, name, rooms }) => `${numbers.length ? `# ${numbers.join(' / ')} - ` : ''}${name}${rooms.length ? ` ( ${rooms.join(' / ')} )` : ''}`.slice(0, 300);

// The steps the crew ticks. "Edge Band Ordered" is left out: ordering is an order line now, so nobody would ever tick it.
export const PORTAL_STEPS = STATIONS.flatMap((s) => s.steps.map((d) => d.name)).filter((n) => !SHOP_ONLY_STEPS.includes(n));

/** The dev_production_jobs row of a job started from a deal. */
export function portalJobRow(deal, rowId) {
  const number = deal.numbers[0] ?? null;
  return {
    source_row_id: rowId, job_ref: number ? `#${number}` : `P-${deal.dealId}`, job_number: number, ref_is_temp: !number, job_name: portalJobName(deal),
    steps: Object.fromEntries(PORTAL_STEPS.map((k) => [k, false])), origin: 'portal', deal_id: deal.dealId,
  };
}

// ---- The punch list sheet ------------------------------------------------------------------------------------------------

/**
 * One raw row of the punch list sheet as a return visit and one item. That sheet has many leftover columns, so columns are
 * found by what their heading says; what is not understood is listed by name in the dry run, never dropped in silence.
 * null for a row that is ticked off.
 */
export function punchFrom(rawRow) {
  const used = new Set(['Job Name']);
  const cells = Object.entries(rawRow.raw.cells ?? {}).filter(([, v]) => !/^(false)?$/i.test(String(v ?? '').trim()));
  const take = (re, ok = () => true) => {
    const hit = cells.find(([k, v]) => !used.has(k) && re.test(k) && ok(String(v)));
    if (hit) used.add(hit[0]);
    return hit ? String(hit[1]).trim() : null;
  };
  if (cells.some(([k, v]) => /^(completed?|done|finished)$/i.test(k.trim()) && /^true$/i.test(String(v)))) return null;
  const on = parseSheetDate(take(/^date\b|visit date|service date/i, (v) => parseSheetDate(v).on));
  const time = take(/time|arriv/i, (v) => !parseSheetDate(v).on);
  const who = take(/personnel|assigned|installer|who/i);
  const phone = take(/phone|number|contact/i, (v) => /\d{3}.*\d{4}/.test(v));
  // Its own column, or a status column that says "Confirmed" / "Not Confirmed".
  const confirmed = take(/confirm/i) ?? take(/status/i, (v) => /confirm/i.test(v)) ?? '';
  const address = take(/address/i)?.replace(/\s+/g, ' ') ?? null;
  const status = take(/part|status/i, (v) => /ready|order/i.test(v) && v.length < 40) ?? '';
  const what = [];
  for (const [k, v] of cells) if (!used.has(k) && /detail|descri|item|note|comment|missing|punch|reason/i.test(k) && !/^true$/i.test(v)) { what.push(String(v).replace(/\s+/g, ' ').trim()); used.add(k); }
  const label = String(rawRow.raw.cells?.['Job Name'] ?? '').replace(/\s+/g, ' ').trim();
  const cut = (s, n) => (s ? s.slice(0, n) : null);
  return {
    visitId: stableId(`punch-visit|${rawRow.row_id}`), itemId: stableId(`punch-item|${rawRow.row_id}`),
    number: rawRow.raw.job_number ? String(rawRow.raw.job_number) : null, label: cut([label || 'No name on the sheet', address].filter(Boolean).join(', '), 200),
    on: on.on, time: cut(time, 60), who: cut(who, 120), phone: cut(phone, 60),
    confirmed: /^(true|yes|confirmed)/i.test(confirmed), partsReady: /ready/i.test(status) && !/not\s+ready/i.test(status),
    text: cut(what.join('. ') || (status && !/ready/i.test(status) ? status : ''), 300) || 'What to do was not written down',
    unread: cells.map(([k]) => k).filter((k) => !used.has(k)),
  };
}

/**
 * The open rows of the copy that are still on the sheet, without the ones that came over before under another id: a row's id is made from
 * its name and date (productionSync.js), so a new date or a number typed in makes a new row of the same work. The same customer
 * and the same words, with the old row gone, is that; when there are more new rows than old ones, none is held back.
 */
export function withoutMoved(copy, haveVisit) {
  const last = copy.reduce((m, r) => (r.last_seen_at > m ? r.last_seen_at : m), '');
  const read = copy.flatMap((r) => {
    const p = punchFrom(r);
    const name = sameJobKey(r.raw.cells?.['Job Name']);
    return p ? [{ p, removed: Boolean(r.removed_at), gone: Boolean(r.removed_at) || (r.last_seen_at ?? last) < last, key: name && `${name}|${p.text.toLowerCase()}` }] : [];
  });
  const alike = group(read, (r) => r.key);
  return read.filter((r) => {
    if (r.removed) return false;
    if (haveVisit.has(r.p.visitId) || !r.key) return true;
    const others = alike.get(r.key);
    if (r.gone) return !others.some((x) => !x.gone); // its new row is brought over
    return others.filter((x) => !x.gone && !haveVisit.has(x.p.visitId)).length > others.filter((x) => x.gone && haveVisit.has(x.p.visitId)).length;
  }).map((r) => r.p);
}

// ---- Handler --------------------------------------------------------------------------------------------------------------

/** Today in the shop. The server's own clock is on UTC, where the evening is already tomorrow. */
export const shopToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

const must = ({ data, error }) => { if (error) throw Object.assign(new Error(error.message), { code: error.code }); return data; };
const chunks = (list, n = 100) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

/** The deals ready to start, with names and "is it this job?". Only `dealId` when given. */
async function loadReady(supabase, tbl, dealId = null) {
  const live = (q) => q.is('removed_at', null);
  const [rows, raw, invoiceRows] = await Promise.all([
    readAll(supabase, tbl('production_jobs'), '*', (q) => live(q).order('id')),
    readAll(supabase, tbl('sheet_rows_raw'), 'row_id, row_number', (q) => q.eq('sheet_key', 'production_status').order('row_id')),
    readAll(supabase, tbl('job_invoices'), 'job_ref, invoice_number, is_primary, source, added_by, added_at', live),
  ]);
  const jobs = buildJobList({ jobs: rows, installs: [], hardware: [], rowNumbers: new Map(raw.map((r) => [r.row_id, r.row_number])) });
  const read = await readFinance(supabase, jobs, { linksTable: tbl('job_links'), cols: 'hubspot_deal_id, room, stage, amount, qb_invoice_number, invoice_date, paid_date, qb_paid_amount, delivery_date, install_date' });
  const deals = readyDeals({ jobs, invoiceRows, ...read }).filter((d) => !dealId || d.dealId === dealId);
  if (!deals.length) return { deals, jobs };

  const matched = new Set(dealsOfJobs(jobs, { ...read, invoiceRows, dealsOf: scheduleIndex(read.schedule).dealsOf }).keys());
  const invoices = (q) => q.eq('txn_type', 'Invoice');
  const customerOf = new Map();
  for (const part of chunks([...new Set(deals.flatMap((d) => d.numbers))])) {
    for (const r of await readAll(supabase, 'qb_txn', 'doc_number, customer_id', (q) => invoices(q).in('doc_number', part))) customerOf.set(String(r.doc_number), r.customer_id);
  }
  const ids = [...new Set([...customerOf.values()].filter(Boolean))];
  const numbersOf = new Map();
  const customerName = new Map();
  for (const part of chunks(ids)) {
    for (const r of await readAll(supabase, 'qb_txn', 'doc_number, customer_id', (q) => invoices(q).in('customer_id', part))) numbersOf.set(r.customer_id, [...(numbersOf.get(r.customer_id) ?? []), String(r.doc_number)]);
    for (const r of await readAll(supabase, 'qb_customer', 'id, display_name', (q) => q.in('id', part))) customerName.set(r.id, r.display_name);
  }
  // A name HubSpot does not give is taken from QuickBooks.
  const names = process.env.HUBSPOT_ACCESS_TOKEN ? await batchGetDealNames(deals.map((d) => d.dealId)).catch(() => ({})) : {};
  for (const d of deals) {
    const customer = d.numbers.map((n) => customerOf.get(n)).find(Boolean);
    d.name = shortDealName(names[d.dealId]) || customerName.get(customer) || (d.numbers[0] ? `Invoice ${d.numbers[0]}` : `Deal ${d.dealId}`);
    d.maybe = maybeSameJob(d, { jobs, matched, customerNumbers: numbersOf.get(customer) ?? [] });
  }
  return { deals, jobs };
}

/** `db`: a client to use instead of the real one (the tests pass a made-up database). */
export async function handlePortal(req, res, auth, { tbl, tableMode, db = null }) {
  const action = req.query.action;
  const reading = req.method === 'GET' && (action === 'ready' || action === 'punch-import');
  if (!reading && (req.method !== 'POST' || action === 'ready')) return res.status(405).json({ error: 'Method not allowed' });
  if (!reading && tableMode() !== 'dev') return res.status(403).json({ error: 'Jobs are saved only to dev_ tables for now' });
  const body = req.body ?? {};
  const who = String(auth.user?.name ?? auth.user?.email ?? 'admin');
  const now = new Date().toISOString();
  const today = shopToday();
  res.setHeader('Cache-Control', 'no-store');

  try {
    const supabase = db ?? (await import('@supabase/supabase-js')).createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const from = (name) => supabase.from(tbl(name));
    // A job whose sheet row is gone can still be finished off by the office, unless its data went along to a new row.
    const jobRow = async (rowId, { gone = true } = {}) => {
      if (!isId(rowId)) bad('rowId is required');
      const row = must(await from('production_jobs').select('*').eq('source_row_id', rowId).maybeSingle());
      if (!row?.removed_at) return row;
      if (!gone) return null;
      const on = must(await from('job_changes').select('new_value').eq('job_row_id', rowId).eq('field', 'moved_to').limit(1));
      if (on.length) throw new Conflict('This job has a new line on the sheet. Load the page again.');
      return row;
    };
    // One line per field that really changes; nothing is saved when the lines cannot be.
    const log = async (rowId, prefix, before, after) => {
      const str = (v) => (v === null || v === undefined ? null : String(v));
      const lines = Object.keys(after).filter((k) => str(before?.[k]) !== str(after[k]))
        .map((k) => ({ job_row_id: rowId, field: prefix + k, old_value: str(before?.[k]), new_value: str(after[k]), by_name: who }));
      if (lines.length) must(await from('job_changes').insert(lines));
      return lines.length > 0;
    };
    const saveDetails = async (rowId, columns) => {
      const before = must(await from('job_details').select('*').eq('job_row_id', rowId).maybeSingle());
      if (await log(rowId, '', before, columns)) must(await from('job_details').upsert({ job_row_id: rowId, ...columns, updated_by: who, updated_at: now }, { onConflict: 'job_row_id' }));
    };

    if (action === 'ready') {
      const { deals } = await loadReady(supabase, tbl);
      return res.status(200).json({ deals });
    }

    if (action === 'job-start') {
      const dealId = String(body.dealId ?? '');
      if (!/^\d{1,20}$/.test(dealId)) bad('dealId is required');
      const existing = async () => must(await from('production_jobs').select('source_row_id').eq('deal_id', dealId).is('removed_at', null).maybeSingle());
      const already = async (job) => {
        // Put back to "ready" earlier: this tap brings it in again. In any other stage it stays where it is.
        const saved = must(await from('job_details').select('stage').eq('job_row_id', job.source_row_id).maybeSingle());
        if (saved?.stage === 'ready') await saveDetails(job.source_row_id, { stage: 'shop' });
        return res.status(200).json({ rowId: job.source_row_id, created: false });
      };
      const had = await existing();
      if (had) return already(had);
      const deal = (await loadReady(supabase, tbl, dealId)).deals[0];
      if (!deal) return res.status(409).json({ error: 'This deal is a job already, or its deposit is not paid yet. Load the page again.' });
      const row = portalJobRow(deal, globalThis.crypto.randomUUID());
      const { error } = await from('production_jobs').insert(row);
      if (error) { // the unique index on deal_id: a second tap got here first
        const other = error.code === '23505' ? await existing() : null;
        if (other) return already(other);
        throw new Error(error.message);
      }
      await saveDetails(row.source_row_id, { stage: 'shop' });
      return res.status(200).json({ rowId: row.source_row_id, created: true });
    }

    if (action === 'job-details') {
      const columns = cleanChanges('details', body.changes);
      const job = await jobRow(body.rowId);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      if (columns.stage === 'finished') {
        const open = must(await from('job_items').select('id').eq('job_row_id', body.rowId).eq('list', 'punch').eq('done', false).is('removed_at', null));
        if (open.length) return res.status(409).json({ error: `${open.length} on the punch list still to do` });
        const visits = must(await from('job_visits').select('id').eq('job_row_id', body.rowId).is('done_at', null).is('removed_at', null));
        if (visits.length) return res.status(409).json({ error: 'A return visit is still open' });
      }
      await saveDetails(body.rowId, columns);
      return res.status(200).json({ ok: true });
    }

    if (action === 'order-save' || action === 'order-arrived') {
      if (!ORDER_KINDS.includes(body.kind)) bad('kind must be materials, hardware or doors');
      const columns = action === 'order-save' ? cleanChanges('order', body.changes) : null;
      if (!columns) cleanBool(body.done, 'done');
      if ([columns?.arrived_on, columns?.short_arrived_on, columns?.ordered_on].some((d) => d && d > today)) bad('That day has not come yet');
      const row = await jobRow(body.rowId, { gone: action === 'order-save' });
      if (!row) return res.status(404).json({ error: 'Job not found' });
      const job = {
        origin: row.origin, paintOrdered: row.paint_ordered, paintArrives: { on: row.paint_arrives_on, text: row.paint_arrives_text },
        doorsArrive: { on: row.doors_arrive_on, text: row.doors_arrive_text }, hardware: [],
      };
      if (body.kind === 'hardware') {
        const extra = must(await from('job_invoices').select('invoice_number').eq('job_ref', row.job_ref).is('removed_at', null));
        const numbers = row.origin === 'portal' ? jobNumbers({ jobRef: row.job_ref, isTemp: row.ref_is_temp, name: row.job_name }) : [];
        const refs = [...new Set([row.job_ref, ...[...extra.map((r) => r.invoice_number), ...numbers].map((n) => `#${n}`)])];
        const [sheet, photos] = await Promise.all([
          from('hardware_orders').select('ordered_on, received_on, received_text, status').in('job_ref', refs).is('removed_at', null),
          from('order_captures').select('created_at, saved_at').in('job_ref', refs).eq('status', 'saved').is('removed_at', null),
        ]);
        job.hardware = [...must(sheet).map((o) => ({ orderedOn: o.ordered_on, receivedOn: o.received_on, receivedText: o.received_text, status: o.status })),
          ...must(photos).map((c) => ({ captured: { at: c.saved_at ?? c.created_at } }))];
      }
      const saved = must(await from('job_orders').select('*').eq('job_row_id', body.rowId).eq('kind', body.kind).maybeSingle());
      const line = orderLine(body.kind, saved, job);
      const before = saved ?? seedOrder(line, today);
      if (!columns && before.not_needed) return res.status(409).json({ error: 'This job needs none' });
      const change = columns ?? arrivedChange(before, body.done, today);
      if (!change) return res.status(200).json({ order: line });
      if (!columns && body.seen !== undefined && body.seen !== orderSeen(line)) return res.status(409).json({ error: 'This was changed. Look again.' });
      const after = { ...before, ...change };
      if (!after.short_note) after.short_arrived_on = null;
      const keys = ['ordered_on', 'due_on', 'arrived_on', 'short_note', 'short_arrived_on', 'not_needed'];
      const next = Object.fromEntries(keys.map((k) => [k, after[k] ?? (k === 'not_needed' ? false : null)]));
      await log(body.rowId, `${body.kind}.`, before, next);
      // The first save makes the row as the sheet has it, unless someone just did; then only what changed is written, so two
      // people never undo each other.
      const mine = { job_row_id: body.rowId, kind: body.kind };
      const stamp = { updated_by: who, updated_at: now };
      if (!saved) must(await from('job_orders').upsert({ ...mine, ...before, ...stamp }, { onConflict: 'job_row_id,kind', ignoreDuplicates: true }));
      const out = must(await from('job_orders').update({ ...change, ...(after.short_note ? {} : { short_arrived_on: null }), ...stamp })
        .eq('job_row_id', body.rowId).eq('kind', body.kind).select('*').single());
      return res.status(200).json({ order: orderLine(body.kind, out, job) });
    }

    if (action === 'visit-save') {
      if (!isId(body.id)) bad('id is required');
      const before = must(await from('job_visits').select('*').eq('id', body.id).maybeSingle());
      if (body.remove === true) {
        if (before && !before.removed_at) {
          await log(before.job_row_id, `visit ${body.id}.`, before, { removed_at: now });
          must(await from('job_visits').update({ removed_at: now, updated_by: who, updated_at: now }).eq('id', body.id));
        }
        return res.status(200).json({ removed: body.id });
      }
      if (before?.removed_at) return res.status(404).json({ error: 'That visit was removed' });
      const { done, ...columns } = Object.keys(body.changes ?? {}).length ? cleanChanges('visit', body.changes) : {};
      if (done !== undefined && done !== Boolean(before?.done_at)) Object.assign(columns, { done_at: done ? now : null, done_by: done ? who : null });
      if (done && before && !before.job_row_id) { // its list shows nowhere else
        const open = must(await from('job_items').select('id').eq('visit_id', body.id).eq('done', false).is('removed_at', null));
        if (open.length) return res.status(409).json({ error: `${open.length} on its list still to do` });
      }
      // The customer said yes to the old day.
      if (before?.confirmed && columns.visit_on !== undefined && columns.visit_on !== before.visit_on && columns.confirmed === undefined) columns.confirmed = false;
      const label = body.rowId ? null : cleanText(body.jobLabel ?? null, 'Job', 200) || null;
      if (before && !before.job_row_id && label && label !== before.job_label) columns.job_label = label;
      // Added before, and the answer was lost.
      if (before && !Object.keys(columns).length) return res.status(200).json({ visit: shapeVisit(before) });
      if (!before) {
        if (body.rowId ? !(await jobRow(body.rowId)) : !label) return body.rowId ? res.status(404).json({ error: 'Job not found' }) : bad('Which job is it?');
        Object.assign(columns, { job_row_id: body.rowId ?? null, job_label: label });
      }
      await log(before ? before.job_row_id : body.rowId ?? null, `visit ${body.id}.`, before, columns);
      const write = { ...columns, updated_by: who, updated_at: now };
      const row = must(before
        ? await from('job_visits').update(write).eq('id', body.id).select('*').single()
        : await from('job_visits').upsert({ id: body.id, created_by: who, ...write }, { onConflict: 'id' }).select('*').single());
      return res.status(200).json({ visit: shapeVisit(row) });
    }

    if (action === 'visit-job') {
      if (!isId(body.id)) bad('id is required');
      if (!isId(body.rowId)) bad('rowId is required');
      const tie = cleanBool(body.tied, 'tied');
      const read = async () => must(await from('job_visits').select('*').eq('id', body.id).maybeSingle());
      const to = tie ? body.rowId : null;
      const moved = () => { throw new Conflict(tie ? 'Someone else tied this visit to another job. Load the page again.' : 'This visit is on another job now. Load the page again.'); };
      let visit = await read();
      if (!visit || visit.removed_at) return res.status(404).json({ error: 'That visit was removed' });
      if (!tie && !visit.job_label) return res.status(409).json({ error: 'This visit was made on the job, so it stays there' });
      if ((visit.job_row_id ?? null) !== to) {
        if ((visit.job_row_id ?? null) !== (tie ? null : body.rowId)) moved();
        if (tie) {
          const job = must(await from('production_jobs').select('*').eq('source_row_id', to).maybeSingle());
          const started = job && !job.removed_at ? must(await from('production_jobs').select('*').eq('origin', 'portal').is('removed_at', null)) : [];
          if (!job || job.removed_at || !withoutDoubles([...started.filter((r) => r.source_row_id !== to), job]).includes(job)) throw new Conflict('That job is not in the list any more. Pick another one.');
        }
        await log(body.rowId, `visit ${body.id}.`, visit, { job_row_id: to });
        // The visit goes first, and only from where it was seen: its list is read as being where the visit is (readPortal), so
        // stopping after this loses nothing, and saying it again finishes it.
        const change = from('job_visits').update({ job_row_id: to, updated_by: who, updated_at: now }).eq('id', body.id);
        const [done] = must(await (tie ? change.is('job_row_id', null) : change.eq('job_row_id', body.rowId)).select('*'));
        visit = done ?? await read();
        if ((visit?.job_row_id ?? null) !== to) moved();
      }
      // Lines taken off the list go along too. What was added to the job itself has no visit_id and stays with the job.
      const items = must(await from('job_items').update({ job_row_id: to, updated_by: who, updated_at: now }).eq('visit_id', body.id).select('*'));
      return res.status(200).json({ visit: shapeVisit(visit), items: items.filter((i) => !i.removed_at).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).map(shapeItem) });
    }

    if (action === 'item-save' || action === 'item-tick') {
      if (!isId(body.id)) bad('id is required');
      const tick = action === 'item-tick';
      if (tick) cleanBool(body.done, 'done');
      const before = must(await from('job_items').select('*').eq('id', body.id).maybeSingle());
      const gone = before && (before.removed_at || (tick && before.list !== 'punch'));
      if (!tick && body.remove === true) {
        if (before && !before.removed_at) {
          await log(before.job_row_id, `item ${body.id}.`, before, { removed_at: now });
          must(await from('job_items').update({ removed_at: now, updated_by: who, updated_at: now }).eq('id', body.id));
        }
        return res.status(200).json({ removed: body.id });
      }
      if (gone || (tick && !before)) return res.status(404).json({ error: 'That line was removed' });
      if (tick && before.done === body.done) return res.status(200).json({ item: shapeItem(before) });
      const columns = tick ? { done: body.done, done_by: body.done ? who : null, done_at: body.done ? now : null }
        : { text: cleanText(body.text ?? null, 'The line', 300) || bad('Write what is to do') };
      let jobId = before?.job_row_id ?? null;
      if (!before) {
        const visit = body.visitId ? (isId(body.visitId) ? must(await from('job_visits').select('id, job_row_id').eq('id', body.visitId).is('removed_at', null).maybeSingle()) : bad('visitId is invalid')) : null;
        if (body.visitId && !visit) return res.status(404).json({ error: 'That visit was removed' });
        jobId = visit?.job_row_id ?? body.rowId ?? null;
        if (jobId ? !(await jobRow(jobId)) : !visit) return res.status(404).json({ error: 'Job not found' });
        Object.assign(columns, { job_row_id: jobId, visit_id: visit?.id ?? null });
      }
      await log(jobId, `item ${body.id}.`, before, columns);
      const write = { ...columns, updated_by: who, updated_at: now };
      const row = must(before
        ? await from('job_items').update(write).eq('id', body.id).select('*').single()
        : await from('job_items').upsert({ id: body.id, list: 'punch', created_by: who, ...write }, { onConflict: 'id' }).select('*').single());
      return res.status(200).json({ item: shapeItem(row) });
    }

    // punch-import. The ids come from the sheet row, so doing it twice adds nothing, and what was removed here stays removed.
    const copy = await readRawRows(supabase, tbl('sheet_rows_raw'), 'punch_list');
    const raw = copy.filter((r) => !r.removed_at);
    const [jobs, visits, items] = await Promise.all([
      readAll(supabase, tbl('production_jobs'), 'source_row_id, job_number', (q) => q.is('removed_at', null).order('id')),
      readAll(supabase, tbl('job_visits'), 'id, job_row_id', (q) => q.order('id')), readAll(supabase, tbl('job_items'), 'id', (q) => q.order('id')),
    ]);
    const haveVisit = new Map(visits.map((v) => [v.id, v.job_row_id ?? null]));
    const rows = withoutMoved(copy, haveVisit);
    const haveItem = new Set(items.map((i) => i.id));
    const jobOf = (r) => { if (haveVisit.has(r.visitId)) return haveVisit.get(r.visitId); const hits = r.number ? jobs.filter((j) => String(j.job_number) === r.number) : []; return hits.length === 1 ? hits[0].source_row_id : null; };
    const todo = rows.filter((r) => !haveVisit.has(r.visitId) || !haveItem.has(r.itemId));
    const out = {
      onSheet: raw.length, tickedOff: raw.length - rows.length, hereAlready: rows.length - todo.length, toAdd: todo.length, withJob: todo.filter(jobOf).length,
      rows: todo.map((r) => ({ label: r.label, on: r.on, text: r.text, listed: Boolean(jobOf(r)) })),
      columnsNotRead: [...new Set(todo.flatMap((r) => r.unread))],
    };
    if (reading) return res.status(200).json(out);
    const stamp = { created_by: who, updated_by: who };
    if (todo.length) {
      must(await from('job_changes').insert(todo.map((r) => ({ job_row_id: jobOf(r), field: `visit ${r.visitId}.from_sheet`, new_value: r.text, by_name: who }))));
      const skip = { onConflict: 'id', ignoreDuplicates: true };
      must(await from('job_visits').upsert(todo.map((r) => ({
        id: r.visitId, job_row_id: jobOf(r), job_label: r.label, visit_on: r.on, visit_time: r.time, who: r.who, call_phone: r.phone,
        confirmed: r.confirmed, parts_ready: r.partsReady, ...stamp,
      })), skip));
      must(await from('job_items').upsert(todo.map((r) => ({ id: r.itemId, job_row_id: jobOf(r), visit_id: r.visitId, list: 'punch', text: r.text, ...stamp })), skip));
    }
    return res.status(200).json({ ...out, added: todo.length });
  } catch (e) {
    if (e instanceof BadInput) return res.status(400).json({ error: e.message });
    if (e instanceof Conflict) return res.status(409).json({ error: e.message });
    if (isMissingTable(e)) return res.status(409).json({ error: 'Setup is needed first (db/production/014)' });
    return res.status(502).json({ error: String(e.message ?? e) });
  }
}
