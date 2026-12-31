/* global process */
/**
 * Jobs kept in the portal instead of the Google Sheets (db/production/014), mounted inside handleProduction.
 * Writes only the dev_ tables named here; payment_schedule, QuickBooks and HubSpot are only read.
 *
 *   ready         GET   deals whose deposit is paid and that are not a job yet. No amounts are sent.
 *   job-start     POST  { dealId }                     the deal becomes a job in the shop; saying it twice makes one job
 *   job-add       POST  { id, customer, work, number, deliveryOn, installOn, isDeal, isNew }   a job typed in by hand (repair, warranty,
 *                                                      rush): no paid deposit needed. The id is made by the screen, so sending it twice
 *                                                      makes one job. isDeal: "yes, it is that deal". isNew: "no, none of those jobs"
 *   job-days      POST  { rowId, changes }             delivery and install day of a job typed in by hand, while it has no deal
 *   job-remove    POST  { rowId, seen }                takes such a job off again; seen: what the person was told is still open on it
 *   job-details   POST  { rowId, changes }             stage, colors, address, people, note
 *   order-save    POST  { rowId, kind, changes }       materials, hardware or doors: ordered, expected, arrived, short, not needed
 *   order-arrived POST  { rowId, kind, done, seen, keep }    "Here" on the touchscreen, and its undo (shop sign-in); seen: how the line
 *                                                      looked there, so an old screen never answers for something newer. keep: an undo that
 *                                                      only brings back what was missing; the rest had come before
 *   order-short   POST  { rowId, note, seen }          what is missing of the materials, from the touchscreen (shop sign-in); '' = nothing
 *   order-count   POST  { rowId, id, parts: [{ id, came, was }], seen } or { rowId, undo: id }   how many of each hardware part came in (shop sign-in)
 *   visit-save    POST  { id, rowId | jobLabel, changes, remove }
 *   visit-job     POST  { id, rowId, tied }         ties a visit and its list to a job, or (tied: false) takes them off it again
 *   item-save     POST  { id, rowId | visitId, text, remove }
 *   item-tick     POST  { id, done, closes }                 a punch item done or not (shop sign-in); the last one closes the return visit
 *   link-decide   POST  { jobRef, dealId, decision, basis }   confirm: this deal is the job's deal, any other one is set aside. reject: "not
 *                                                      this one", so it is not suggested again. unlink: takes a link away. No row is deleted
 *   invoice-edit  POST  { jobRef, op: 'add', numbers, source, isDeal } | { jobRef, op: 'remove' | 'primary', number }   a job's invoices. The
 *                                                      first change writes the job's own number as the primary one, so it is never lost
 *   punch-import  GET   what would come over from the punch list sheet copy; POST brings it over, once
 *
 * What is saved here lies over the sheet's values when jobs are read (applyPortal), as step ticks do. Every change is written
 * to dev_job_changes before it is saved, so nothing changes without a trace.
 */
import { DEAL_SYSTEM, cleanDecision, cleanInvoiceEdit, stageStatus } from './productionLinks.js';
import { buildJobList, readAll } from './productionJobs.js';
import { addFinanceDates, dealsOfJobs, datesOf, jobNumbers, readFinance, scheduleIndex } from './productionDates.js';
import { parseSheetDate, readRawRows } from './productionNormalize.js';
import { stableId } from './productionSync.js';
import { batchGetDealNames } from './hubspot.js';
import { NOT_ON } from './productionMode.js';
import { ORDER_KINDS, SHOP_ONLY_STEPS, STATIONS, hardwareReceived, orderSeen, hardwareParts, missingParts, ownNote } from '../../src/components/production/shopStages.js';
import { ORDER_LABELS, addressOf, goingBack, likeJobs, nameParts, shortDealName, suggestJobs, visitsClosedBy } from '../../src/components/production/jobRules.js';
import { sameJobKey } from './productionFollow.js';
import { TEST_DEAL_ID, TEST_NAME, isTestDeal } from './testLead.js';

const ACTIONS = new Set(['ready', 'job-start', 'job-add', 'job-days', 'job-remove', 'job-details', 'order-save', 'order-arrived', 'order-short', 'order-count', 'visit-save', 'visit-job', 'item-save', 'item-tick', 'punch-import', 'link-decide', 'invoice-edit']);
export const isPortalAction = (action) => ACTIONS.has(action);

// ---- Input ----------------------------------------------------------------------------------------------------------

class BadInput extends Error {}
class Conflict extends Error { constructor(message, more = {}) { super(message); this.more = more; } } // more: sent along with the message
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

/** "#06001" and "6001" are one number. */
const plainNumber = (n) => String(n).replace(/^#?\s*0*/, '');
/** A row of dev_production_jobs as jobNumbers wants it. */
const asJob = (r) => ({ jobRef: r.job_ref, isTemp: r.ref_is_temp, name: r.job_name, origin: r.origin });
const isTypedIn = (row) => row.origin === 'portal' && !row.deal_id;

const DAY_FIELDS = { deliveryOn: day('delivery_on', 'Delivery day'), installOn: day('install_on', 'Install day') };

/** What "Add a job" sends: { id, number, name (as the shop writes its jobs), days }. */
export function cleanNewJob(body) {
  if (!isId(body.id)) bad('id is required');
  const plain = (v, label, max) => cleanText(v ?? null, label, max).replace(/[\s()]+/g, ' ').trim(); // brackets are for the rooms
  const customer = plain(body.customer, 'Customer', 120) || bad('Write the customer');
  if (/^[\s#\d/&,-]*\d{3}/.test(customer)) bad('Start with the customer. The number has its own box');
  const number = plainNumber(cleanText(body.number ?? null, 'Invoice number', 20)) || null;
  if (number && !/^[1-9]\d{2,5}$/.test(number)) bad('The invoice number is 3 to 6 digits');
  const work = plain(body.work, 'Rooms or work', 140);
  return {
    id: body.id.toLowerCase(), customer, number, name: portalJobName({ numbers: number ? [number] : [], name: customer, rooms: work ? [work] : [] }),
    days: { delivery_on: cleanDay(body.deliveryOn ?? null, 'Delivery day'), install_on: cleanDay(body.installOn ?? null, 'Install day') },
  };
}

/** The changes of a request as table columns. An unknown field is refused, so a typo can never look saved. */
export function cleanChanges(kind, changes) {
  const fields = { details: DETAIL_FIELDS, order: ORDER_FIELDS, visit: VISIT_FIELDS, days: DAY_FIELDS }[kind];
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
    const [counted, details, orders, visits, items] = await Promise.all([
      supabase.from(tbl('job_orders')).select('counted').limit(1), // not there before db/production/017
      readAll(supabase, tbl('job_details'), '*', (q) => q.order('job_row_id')),
      readAll(supabase, tbl('job_orders'), '*', (q) => q.order('id')),
      readAll(supabase, tbl('job_visits'), '*', live),
      readAll(supabase, tbl('job_items'), '*', live),
    ]);
    // A visit's own list is always where the visit is, also when tying the two to a job stopped halfway (visit-job).
    const jobOf = new Map(visits.map((v) => [v.id, v.job_row_id ?? null]));
    if (counted.error && !isMissingTable(counted.error) && !/counted/.test(counted.error.message)) throw new Error(counted.error.message);
    return { setup: true, canCount: !counted.error, details, orders, visits, items: items.map((i) => (jobOf.has(i.visit_id) ? { ...i, job_row_id: jobOf.get(i.visit_id) } : i)) };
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
  const counted = row?.counted ? { counted: { ...row.counted, before: undefined } } : {};
  if (!row || same) return { ...sheet, fromSheet: job.origin !== 'portal', ...counted, ...(orderedFromList ? { orderedFromList } : {}) };
  return {
    kind, orderedOn: row.ordered_on ?? (kind === 'hardware' ? sheet.orderedOn : null), ordered: sheet.ordered,
    dueOn: row.due_on ?? null, dueText: row.due_on ? null : sheet.dueText, dueFromSheet: Boolean(row.due_on) && row.due_on === sheet.dueOn,
    arrivedOn: row.arrived_on ?? null, here: Boolean(row.arrived_on), shortNote: row.short_note ?? null, shortArrivedOn: row.short_arrived_on ?? null,
    notNeeded: row.not_needed === true, fromSheet: false, ...counted, ...(orderedFromList ? { orderedFromList } : {}),
  };
}

/** The columns of a first saved row, copied from the sheet, so touching one field never loses the others. */
export const seedOrder = (line, today) => ({
  ordered_on: line.orderedOn, due_on: line.dueOn, arrived_on: line.here ? line.arrivedOn ?? today : null,
  short_note: null, short_arrived_on: null, not_needed: false,
});

/** What a "Here" tap (or its undo) changes, or null when it is already so. `row` is the saved or seeded row; keep: see order-arrived. */
export function arrivedChange(row, done, today, keep = false) {
  const short = Boolean(row.short_note) && !row.short_arrived_on;
  // Missing before any of it was here: "Here" says all of it is.
  if (done) return !row.arrived_on ? { arrived_on: today, ...(short ? { short_arrived_on: today } : {}) } : short ? { short_arrived_on: today } : null;
  if (row.short_note && row.short_arrived_on) return { short_arrived_on: null, ...(!keep && row.arrived_on === row.short_arrived_on ? { arrived_on: null } : {}) };
  if (keep) return null; // what was missing was changed meanwhile
  return row.arrived_on ? { arrived_on: null } : null;
}

/** The counts a request sends, checked. */
function cleanCounts(parts) {
  const whole = (n) => Number.isInteger(n) && n >= 0 && n <= 9999;
  if (!Array.isArray(parts) || !parts.length || parts.length > 300 || new Set(parts.map((p) => p?.id)).size !== parts.length
    || !parts.every((p) => isId(p?.id) && whole(p.came) && whole(p.was))) bad('parts must be a list of id, came and was');
  return parts;
}

/**
 * The hardware line after a count: [{ id, name, need, to }]. All of them here is the same as "Here", none is "Not here", and
 * otherwise what is missing goes in the note, before anything the office wrote there. `counted` keeps it all in one place:
 * { id, at, note (what the count put in the note), parts: [{ id, name, came }], before (the line without the count, for Undo) }.
 */
export function countedChange(row, id, parts, now, today) {
  const text = missingParts(parts.map((p) => ({ ...p, came: p.to }))) || null;
  const none = parts.every((p) => p.to === 0);
  const { before: _, ...old } = row.counted ?? {};
  const counted = {
    id, at: now, note: none ? null : text, parts: parts.map((p) => ({ id: p.id, name: p.name, came: p.to })),
    before: { arrived_on: row.arrived_on ?? null, short_note: row.short_note ?? null, short_arrived_on: row.short_arrived_on ?? null, counted: row.counted ? old : null },
  };
  // All here: what the count put in the note stays there, answered, so the note can still be told apart.
  if (!text) return { ...arrivedChange(row, true, today), counted: { ...counted, note: old.note ?? null } };
  // What came in on an earlier day is done with. Today's may have been a wrong tap.
  const own = ownNote({ shortNote: row.short_arrived_on && row.short_arrived_on !== today ? '' : row.short_note, counted: row.counted });
  const both = !own ? text : own.startsWith(text) ? own : `${text}; ${own}`; // the office may have written the same
  return { arrived_on: none ? null : row.arrived_on ?? today, short_note: none ? own || null : both.length > 200 ? own : both, short_arrived_on: null, counted };
}

/** The line as it was before the last count, or null when anyone has touched it since. */
export function uncounted(row, id) {
  const { counted } = row;
  if (!counted?.before || counted.id !== id || new Date(row.updated_at).getTime() !== new Date(counted.at).getTime()) return null;
  return { ...counted.before, counted: { ...(counted.before.counted ?? {}), undone: id } };
}

/**
 * A part gets a better name: the counts it is in follow. ids: every part id of its order, because a count can still be under the id
 * the part had before the sheet was read again. Counts of other orders are left alone, also when a part there has the same name.
 */
export async function renameCounted(from, table, { id, ids, old, name }) {
  const { data, error } = await from(table).select('id, counted').eq('kind', 'hardware');
  if (error && !isMissingTable(error) && !/counted/.test(error.message)) throw new Error(error.message);
  const fix = (c) => {
    const same = c?.parts?.filter((p) => p.name === old && ids.includes(p.id)) ?? [];
    const it = same.find((p) => p.id === id) ?? (same.length === 1 ? same[0] : null);
    return it ? { ...c, parts: c.parts.map((p) => (p === it ? { ...p, name } : p)) } : c;
  };
  for (const r of data ?? []) {
    if (!r.counted?.parts?.some((p) => p.name === old)) continue;
    const next = fix(r.counted);
    if (next !== r.counted) must(await from(table).update({ counted: { ...next, ...(next.before?.counted ? { before: { ...next.before, counted: fix(next.before.counted) } } : {}) } }).eq('id', r.id));
  }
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
 * dev_production_jobs in, rows out. invoiceRows: numbers given to a job later count too.
 */
export function withoutDoubles(rows, invoiceRows = []) {
  const numbers = new Set(rows.filter((r) => r.origin === 'portal' && !r.removed_at)
    .flatMap((r) => jobNumbers(asJob(r), invoiceRows)));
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
      ...(portal.canCount ? { canCount: true } : {}),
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
 * another one. Built as the jobs are, with gone: true. For the office only. A job typed in by hand and taken off again is not one.
 */
export async function goneJobs(supabase, tbl, list, portal, ticks = []) {
  if (!portal.setup) return [];
  const listed = new Set(list.map((j) => j.rowId));
  const ids = [...new Set([...portal.details, ...portal.orders, ...portal.visits, ...portal.items, ...ticks].map((r) => r.job_row_id))].filter((id) => id && !listed.has(id));
  const rows = [];
  for (const part of chunks(ids)) rows.push(...await readAll(supabase, tbl('production_jobs'), '*', (q) => q.in('source_row_id', part).order('id')));
  return applyStage(buildJobList({ jobs: rows.filter((r) => !(r.origin === 'portal' && r.removed_at)), installs: [], hardware: [], ticks, headings: false }), portal).map((j) => ({ ...j, inShop: false, gone: true }));
}

/** Aliases (see invoiceAliases) plus the other numbers a portal job was started with: "# 7001 / 7002 - Name" is one job. */
export function portalAliases(aliases, rows) {
  const refs = new Set(rows.map((r) => r.job_ref));
  const out = new Map(aliases);
  for (const r of rows.filter((x) => x.origin === 'portal')) {
    for (const n of jobNumbers(asJob(r))) if (!refs.has(`#${n}`) && !out.has(`#${n}`)) out.set(`#${n}`, r.job_ref);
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
 * Jobs already here that may be this deal. First the ones typed in by hand that have no deal, whatever their stage: the same
 * QuickBooks customer, or a name like it. Then one job of the sheet under an old number, or with none: the same QuickBooks
 * customer, or a job in the shop whose name has the customer's last name. Only ever a question for a person, never a decision.
 * more: how many of the first kind are left out.
 */
export function maybeSameJobs(deal, { jobs, matched, customerNumbers = [], invoiceRows = [], links = [] }) {
  const open = jobs.filter((j) => !matched.has(j.id) && !(j.origin === 'portal' && j.dealId));
  const no = new Set(links.filter((l) => l.system === DEAL_SYSTEM && l.status === 'rejected' && l.external_id === deal.dealId).map((l) => l.job_ref));
  const byHand = open.filter((j) => j.origin === 'portal' && !no.has(j.jobRef));
  const known = byHand.filter((j) => jobNumbers(j, invoiceRows).some((n) => customerNumbers.includes(n)));
  const mine = [...new Set([...known, ...suggestJobs(deal.name, byHand, byHand.length)])];
  const free = open.filter((j) => j.origin !== 'portal');
  const last = words(String(deal.name ?? '').split('(')[0]).pop();
  const hit = free.filter((j) => !j.isTemp && customerNumbers.includes(String(j.jobRef).replace(/^#/, ''))).pop()
    ?? (last ? free.find((j) => j.inShop === true && words(String(j.name ?? '').split('(')[0]).includes(last)) : null);
  return { maybe: [...mine.slice(0, 3), ...(hit ? [hit] : [])].map((j) => ({ jobRef: j.jobRef, name: j.name, origin: j.origin })), more: Math.max(0, mine.length - 3) };
}

/** "# 7001 / 7002 - Name ( Kitchen / Bath )", the way the shop has always written its jobs. */
export const portalJobName = ({ numbers, name, rooms }) => `${numbers.length ? `# ${numbers.join(' / ')} - ` : ''}${name}${rooms.length ? ` ( ${rooms.join(' / ')} )` : ''}`.slice(0, 300);

// The steps the crew ticks. "Edge Band Ordered" is left out: ordering is an order line now, so nobody would ever tick it.
export const PORTAL_STEPS = STATIONS.flatMap((s) => s.steps.map((d) => d.name)).filter((n) => !SHOP_ONLY_STEPS.includes(n));

/** The dev_production_jobs row of a job started from a deal, or typed in by hand (no dealId). */
export function portalJobRow(deal, rowId) {
  const number = deal.numbers[0] ?? null;
  return {
    source_row_id: rowId, job_ref: number ? `#${number}` : `P-${deal.dealId ?? rowId.slice(0, 8)}`, job_number: number, ref_is_temp: !number, job_name: portalJobName(deal),
    steps: Object.fromEntries(PORTAL_STEPS.map((k) => [k, false])), origin: 'portal', deal_id: deal.dealId ?? null,
  };
}

// ---- The punch list sheet ------------------------------------------------------------------------------------------------

/** The return visit and the item a punch list row stands for: made from its row id, or kept with the row once those two differ. */
export const punchIds = (rawRow) => rawRow.raw.visit ?? [stableId(`punch-visit|${rawRow.row_id}`), stableId(`punch-item|${rawRow.row_id}`)];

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
    visitId: punchIds(rawRow)[0], itemId: punchIds(rawRow)[1],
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
  if (!deals.length) return { deals, jobs, invoiceRows };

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
  const names = process.env.HUBSPOT_ACCESS_TOKEN ? await batchGetDealNames(deals.map((d) => d.dealId).filter((id) => !isTestDeal(id))).catch(() => ({})) : {};
  for (const d of deals) {
    const customer = d.numbers.map((n) => customerOf.get(n)).find(Boolean);
    d.name = (isTestDeal(d.dealId) && TEST_NAME) || shortDealName(names[d.dealId]) || customerName.get(customer) || (d.numbers[0] ? `Invoice ${d.numbers[0]}` : `Deal ${d.dealId}`);
    Object.assign(d, maybeSameJobs(d, { jobs, matched, customerNumbers: numbersOf.get(customer) ?? [], invoiceRows, links: read.links }));
  }
  return { deals, jobs, invoiceRows };
}

// No real deal or number goes on the test job, and it goes on no other job: that would stay behind when it is taken off.
const TEST_STAYS = 'This is the test job, so its deal and numbers stay as they are';

/** The customer of one deal, for a question. */
async function dealCustomer(supabase, dealId, numbers) {
  if (isTestDeal(dealId)) return TEST_NAME;
  const names = process.env.HUBSPOT_ACCESS_TOKEN ? await batchGetDealNames([dealId]).catch(() => ({})) : {};
  if (shortDealName(names[dealId])) return shortDealName(names[dealId]);
  const [invoice] = await readAll(supabase, 'qb_txn', 'doc_number, customer_id', (q) => q.eq('txn_type', 'Invoice').in('doc_number', numbers));
  const [customer] = invoice?.customer_id ? await readAll(supabase, 'qb_customer', 'id, display_name', (q) => q.in('id', [invoice.customer_id])) : [];
  return customer?.display_name || 'a customer in Financial';
}

/** `db`: a client to use instead of the real one (the tests pass a made-up database). */
export async function handlePortal(req, res, auth, { tbl, tableMode, canWrite = () => tableMode() === 'dev', db = null }) {
  const action = req.query.action;
  const reading = req.method === 'GET' && (action === 'ready' || action === 'punch-import');
  if (!reading && (req.method !== 'POST' || action === 'ready')) return res.status(405).json({ error: 'Method not allowed' });
  if (!reading && !canWrite()) return res.status(403).json({ error: NOT_ON });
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
      if (row.origin === 'portal') throw new Conflict('This job was taken off', { gone: true });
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
    // The return visits a punch item belongs to, with everything on their lists: the job's, or the item's own visit when that has
    // no job. An item is where its visit is (readPortal).
    const visitsOf = async (item) => {
      const own = item.visit_id ? must(await from('job_visits').select('*').eq('id', item.visit_id).maybeSingle()) : null;
      const jobId = own ? own.job_row_id : item.job_row_id;
      const all = jobId ? must(await from('job_visits').select('*').eq('job_row_id', jobId)) : own ? [own] : [];
      const [onJob, onVisit] = await Promise.all([
        jobId ? from('job_items').select('*').eq('job_row_id', jobId).eq('list', 'punch') : { data: [] },
        all.length ? from('job_items').select('*').in('visit_id', all.map((v) => v.id)).eq('list', 'punch') : { data: [] },
      ]).then((r) => r.map(must));
      // A line whose visit was taken off this job, and that has not followed yet, is with its visit.
      const other = [...new Set(onJob.map((i) => i.visit_id).filter((id) => id && !all.some((v) => v.id === id)))];
      const away = new Set(other.length ? must(await from('job_visits').select('id').in('id', other).is('removed_at', null)).map((v) => v.id) : []);
      return { visits: all.filter((v) => !v.removed_at), items: [...new Map([...onJob.filter((i) => !away.has(i.visit_id)), ...onVisit].map((i) => [i.id, i])).values()] };
    };
    const sameTime = (a, b) => Boolean(a && b) && new Date(a).getTime() === new Date(b).getTime();
    const setVisit = async (visit, columns, was) => {
      await log(visit.job_row_id, `visit ${visit.id}.`, visit, columns);
      must(await was(from('job_visits').update({ ...columns, updated_by: who, updated_at: now }).eq('id', visit.id)));
    };
    const live = (items) => items.filter((i) => !i.removed_at).map(shapeItem);
    /** The visits as an answer gives them. The touchscreen is not told who closed one. */
    const answer = (visits) => visits.map((v) => {
      const { id, on, time, address, done, doneAt, doneBy } = shapeVisit(v);
      return { id, on, time, address, done, doneAt, ...(auth.user?.role === 'shop' ? {} : { doneBy }) };
    });
    /**
     * Closes the visits this ticked item was the last one of, at the time of the last tick. Answers how the visits are now.
     * seen: the visits as they were before the tick. When two screens tick the last two lines at once, both close the same
     * visit, not one each. Without it the tick was saved earlier and is asked again after a lost answer: then nothing more is
     * closed when it, or a tick after it, closed one already, and a visit the office changed since is left as it is.
     */
    const visitsAfter = async (item, seen = null) => {
      const { visits, items } = await visitsOf(item);
      if (item.done && (seen || !visits.some((v) => v.done_at && new Date(v.done_at) >= new Date(item.done_at)))) {
        const over = visitsClosedBy((seen ?? visits).map(shapeVisit), live(items), shapeItem(item));
        const same = (v) => seen || !v.updated_at || new Date(v.updated_at) <= new Date(item.done_at);
        for (const v of visits.filter((x) => over.includes(x.id) && !x.done_at && same(x))) {
          // The latest tick on its list, which is another screen's when both came at once.
          const own = items.filter((i) => i.done && i.done_at && !i.removed_at && (!i.visit_id || i.visit_id === v.id));
          const last = own.reduce((a, b) => (new Date(b.done_at) > new Date(a.done_at) ? b : a), item);
          const columns = { done_at: last.done_at, done_by: last.done_by };
          await setVisit(v, columns, (q) => q.is('done_at', null));
          Object.assign(v, columns);
        }
      }
      return answer(visits);
    };
    /** A line is to do again, so a visit that a tick on this list closed (at the time of that tick) is open again. One the office closed stays,
     *  and so does an earlier visit when a later one was closed too: only the last trip is still going on.
     *  Nor does a line ticked after a visit was closed open it: that line was not part of it. */
    const reopenVisits = async (item, skip = []) => { // answers which visits were closed, to skip those the second time
      const { visits, items } = await visitsOf(item);
      const shared = (v, i) => !i.visit_id || i.visit_id === v.id || !items.some((x) => x.visit_id === v.id);
      const closed = visits.filter((x) => x.done_at && !skip.includes(x.id) && !(item.done_at && new Date(item.done_at) > new Date(x.done_at)) && shared(x, item) && items.some((i) => shared(x, i) && sameTime(i.done_at, x.done_at)));
      const last = Math.max(...closed.map((v) => new Date(v.done_at).getTime()));
      for (const v of closed.filter((x) => new Date(x.done_at).getTime() === last)) {
        await setVisit(v, { done_at: null, done_by: null }, (q) => q.eq('done_at', v.done_at));
      }
      return visits.filter((v) => v.done_at).map((v) => v.id);
    };
    const saveDetails = async (rowId, columns) => {
      const before = must(await from('job_details').select('*').eq('job_row_id', rowId).maybeSingle());
      if (await log(rowId, '', before, columns)) must(await from('job_details').upsert({ job_row_id: rowId, ...columns, updated_by: who, updated_at: now }, { onConflict: 'job_row_id' }));
    };

    const nameOf = (row) => { const n = nameParts({ name: row.job_name, origin: row.origin }); return [n.who, n.rooms].filter(Boolean).join(', '); };
    // A job typed in by hand, as long as it has no deal: only then its days are kept here, and it can be taken off again.
    const byHand = async (rowId) => {
      const row = await jobRow(rowId);
      if (!row) throw new Conflict('Job not found');
      if (!isTypedIn(row)) throw new Conflict('This job was not typed in by hand');
      const invoiceRows = must(await from('job_invoices').select('*').eq('job_ref', row.job_ref).is('removed_at', null));
      const [job] = await addFinanceDates(supabase, buildJobList({ jobs: [row], installs: [], hardware: [], headings: false }), { linksTable: tbl('job_links'), invoiceRows });
      return { row, invoiceRows, hasDeal: job.hasDeal };
    };
    // The days of such a job are one row of dev_install_events under the job's own id. No sheet row has that id, so loading the
    // schedule sheet never touches it (writeNormalized only writes the rows it was given).
    const saveDays = async (row, columns) => {
      const saved = must(await from('install_events').select('*').eq('source_row_id', row.source_row_id).maybeSingle());
      const before = saved?.removed_at ? null : saved; // a take-off that failed halfway can leave it removed: typing a day brings it back
      if (!(await log(row.source_row_id, 'day.', before, columns))) return;
      must(await from('install_events').upsert({
        source_row_id: row.source_row_id, job_ref: row.job_ref, job_number: row.job_number, ref_is_temp: row.ref_is_temp, job_name: row.job_name, ...columns, removed_at: null, updated_at: now,
      }, { onConflict: 'source_row_id' }));
    };

    const readNumbers = async () => {
      const live = (q) => q.is('removed_at', null).order('id');
      const [rows, invoiceRows] = await Promise.all([readAll(supabase, tbl('production_jobs'), '*', live), readAll(supabase, tbl('job_invoices'), '*', live)]);
      return { rows, invoiceRows };
    };
    // One number, one job: throws when another job has it, in its own number, its name or its added invoices. Only asked for a
    // number that is being added, so sheet jobs that share one already stay as they are. self: the ref of the job it is for.
    const mustBeFree = async (number, { rows, invoiceRows }, self = null) => {
      const holder = [...withoutDoubles(rows, invoiceRows), ...rows].find((r) => r.job_ref !== self && jobNumbers(asJob(r), invoiceRows).some((n) => plainNumber(n) === number));
      if (holder) throw new Conflict(`#${number} is already on the job ${nameOf(holder)}`, { job: { rowId: holder.source_row_id } });
      const left = invoiceRows.find((r) => plainNumber(r.invoice_number) === number && r.job_ref !== (self ?? `#${number}`));
      if (!left) return;
      const [old] = must(await from('production_jobs').select('*').eq('job_ref', left.job_ref).limit(1));
      throw new Conflict(`#${number} is still on ${old ? nameOf(old) : 'an old job'}, a job that is not in the list any more`);
    };
    // A number that is an invoice of a deal: a person says whether the job typed in by hand is that deal's. Returns the deal
    // they said yes to, or null when there is nothing to ask. row: the job, once there is one. Never an amount.
    const askDeal = async (number, said, { rows, invoiceRows }, row = null) => {
      const { schedule, links } = await readFinance(supabase, [], { linksTable: tbl('job_links') });
      const { dealsOf, byDeal } = scheduleIndex(schedule);
      const [dealId, another] = dealsOf.get(number) ?? [];
      if (!dealId || another || links.some((l) => l.job_ref === row?.job_ref && l.system === DEAL_SYSTEM && l.status === 'confirmed' && l.external_id === dealId)) return null;
      if (isTestDeal(dealId)) throw new Conflict(`#${number} is the test job. Put it in the shop under "Ready to start"`);
      const others = buildJobList({ jobs: rows.filter((r) => r.source_row_id !== row?.source_row_id), installs: [], hardware: [], headings: false });
      const at = [...dealsOfJobs(others, { dealsOf, links, invoiceRows })].find(([, id]) => id === dealId)?.[0];
      const job = at && others.find((j) => j.id === at);
      if (!job && said === dealId) return dealId;
      const name = await dealCustomer(supabase, dealId, [...new Set(byDeal.get(dealId).map((r) => r.qb_invoice_number).filter(Boolean).map(String))]);
      throw job ? new Conflict(`#${number} is an invoice of ${name}, which is already the job ${nameOf({ job_name: job.name, origin: job.origin })}`, { job: { rowId: job.rowId } })
        : new Conflict(`#${number} is an invoice of ${name}`, { deal: { id: dealId, name } });
    };
    // Says which deal a job is, or that it is not this one. A job typed in by hand has it written down like all its changes.
    const setLink = async (row, dealId, status, basis) => {
      const mine = must(await from('job_links').select('*').eq('job_ref', row.job_ref).eq('system', DEAL_SYSTEM));
      const stamp = { decided_by: who, decided_at: now };
      const other = status === 'confirmed' ? mine.filter((l) => l.status === 'confirmed' && l.external_id !== dealId) : [];
      if (isTypedIn(row)) {
        for (const l of other) await log(row.source_row_id, 'deal ', { [l.external_id]: l.status }, { [l.external_id]: 'rejected' });
        await log(row.source_row_id, 'deal ', { [dealId]: mine.find((l) => l.external_id === dealId)?.status }, { [dealId]: status });
      }
      for (const l of other) must(await from('job_links').update({ status: 'rejected', ...stamp }).eq('job_ref', row.job_ref).eq('system', DEAL_SYSTEM).eq('external_id', l.external_id));
      // Links are to the whole deal; which of its invoices are on the job is kept in dev_job_invoices.
      return must(await from('job_links').upsert({ job_ref: row.job_ref, system: DEAL_SYSTEM, external_id: dealId, room: null, status, basis, ...stamp }, { onConflict: 'job_ref,system,external_id' })
        .select('job_ref, external_id, room, status, basis, decided_by, decided_at').single());
    };
    const jobByRef = async (ref) => {
      const rows = must(await from('production_jobs').select('*').eq('job_ref', ref).is('removed_at', null));
      return rows.find((r) => r.origin === 'portal') ?? rows[0] ?? null;
    };
    const tidy = (fn) => { try { return fn(body); } catch (e) { return bad(e.message); } };
    const takeNumberOff = async (row, r) => {
      if (isTypedIn(row)) await log(row.source_row_id, `invoice ${r.invoice_number}.`, r, { removed_at: now });
      must(await from('job_invoices').update({ removed_at: now }).eq('job_ref', row.job_ref).eq('invoice_number', r.invoice_number).is('removed_at', null));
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
      const { deals: [deal], jobs, invoiceRows } = await loadReady(supabase, tbl, dealId);
      if (!deal) return res.status(409).json({ error: 'This deal is a job already, or its deposit is not paid yet. Load the page again.' });
      // Someone said that the job with this number is not this deal, but left the number on it.
      const holder = jobs.find((j) => j.origin === 'portal' && !j.dealId && jobNumbers(j, invoiceRows).some((n) => deal.numbers.includes(n)));
      if (holder) throw new Conflict(`One of its numbers is on the job ${nameOf({ job_name: holder.name, origin: 'portal' })}. Take the number or that job off first`);
      const row = portalJobRow(deal, globalThis.crypto.randomUUID());
      const { error } = await from('production_jobs').insert(row);
      if (error) { // the unique index on deal_id: a second tap got here first
        const other = error.code === '23505' ? await existing() : null;
        if (other) return already(other);
        if (error.code === '23505') throw new Conflict('One of its numbers was just put on another job. Load the page again');
        throw new Error(error.message);
      }
      await saveDetails(row.source_row_id, { stage: 'shop' });
      return res.status(200).json({ rowId: row.source_row_id, created: true });
    }

    if (action === 'job-add') {
      const job = cleanNewJob(body);
      const find = async () => must(await from('production_jobs').select('*').eq('source_row_id', job.id).maybeSingle());
      let row = await find();
      let created = false;
      if (!row) {
        const all = await readNumbers();
        row = all.rows.find((r) => r.source_row_id === job.id); // the same tap, twice
        if (!row && job.number) {
          await mustBeFree(job.number, all);
          await askDeal(job.number, String(body.isDeal ?? ''), all);
        } else if (!row && body.isNew !== true) {
          const [raw, details] = await Promise.all([
            readAll(supabase, tbl('sheet_rows_raw'), 'row_id, row_number', (q) => q.eq('sheet_key', 'production_status').order('row_id')), readAll(supabase, tbl('job_details'), 'job_row_id, stage', (q) => q.order('job_row_id')),
          ]);
          const list = applyStage(buildJobList({ jobs: withoutDoubles(all.rows, all.invoiceRows), installs: [], hardware: [], rowNumbers: new Map(raw.map((r) => [r.row_id, r.row_number])) }), { setup: true, details });
          const like = likeJobs(job.customer, list.filter((j) => j.inShop === true || (j.origin === 'portal' && !j.dealId)));
          if (like.length) throw new Conflict('There is a job with a name like this', { jobs: like.map((j) => ({ rowId: j.rowId, name: j.name, origin: j.origin })) });
        }
        if (!row) {
          row = { ...portalJobRow({ numbers: job.number ? [job.number] : [], rooms: [] }, job.id), job_name: job.name };
          if (all.rows.some((r) => r.job_ref === row.job_ref)) row.job_ref = `P-${job.id}`;
          const { error } = await from('production_jobs').insert(row);
          if (error && error.code !== '23505') throw new Error(error.message);
          created = !error;
          if (error) row = await find();
          if (!row) { // the live tables refuse a second portal job with the number
            await mustBeFree(job.number, await readNumbers());
            throw new Conflict('Someone just added a job with this number. Load the page again');
          }
          // Two people adding one number at the same moment: the first one keeps it.
          const same = job.number ? must(await from('production_jobs').select('*').eq('job_number', job.number).is('removed_at', null)) : [];
          const first = same.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.source_row_id.localeCompare(b.source_row_id))[0];
          if (first && first.source_row_id !== job.id) {
            await log(job.id, '', { removed_at: null }, { removed_at: now });
            must(await from('production_jobs').update({ removed_at: now }).eq('source_row_id', job.id));
            row = { ...row, removed_at: now };
          }
        }
      }
      if (!isTypedIn(row)) bad('id is not a new one');
      if (row.removed_at) { // taken off, or someone else was first with the number
        if (job.number) await mustBeFree(job.number, await readNumbers());
        throw new Conflict('This job was taken off', { gone: true });
      }
      // Sent again after a lost answer: what is there stays, what is missing is made. Not when something else was typed since.
      const days = must(await from('install_events').select('*').eq('source_row_id', job.id).maybeSingle());
      const other = row.job_name !== job.name || (days && Object.keys(job.days).some((k) => (days[k] ?? null) !== job.days[k]));
      if (other) throw new Conflict(`This job was added already, as ${nameOf(row)}. Open it to change it`, { job: { rowId: job.id } });
      if (!days && (job.days.delivery_on || job.days.install_on)) await saveDays(row, job.days);
      if (!must(await from('job_details').select('job_row_id').eq('job_row_id', job.id).maybeSingle())) {
        const dealId = body.isDeal && job.number ? await askDeal(job.number, String(body.isDeal), await readNumbers(), row) : null;
        if (dealId) await setLink(row, dealId, 'confirmed', 'invoice number');
        await log(job.id, '', null, { job_name: row.job_name });
        await saveDetails(job.id, { stage: 'shop' });
      }
      return res.status(200).json({ rowId: job.id, created });
    }

    if (action === 'job-days') {
      const { confirmed, ...changes } = body.changes ?? {}; // confirmed: comes back with "Undo", as on a visit
      const columns = cleanChanges('days', changes);
      let yes = confirmed === undefined ? undefined : cleanBool(confirmed, 'confirmed');
      const { row, hasDeal } = await byHand(body.rowId);
      if (hasDeal) throw new Conflict('This job has a deal now. Set the date in Financial');
      // The customer said yes to the old day.
      if (yes === undefined && columns.delivery_on !== undefined) {
        const [events, details] = [must(await from('install_events').select('*').eq('job_ref', row.job_ref).is('removed_at', null)), must(await from('job_details').select('*').eq('job_row_id', row.source_row_id).maybeSingle())];
        const old = events.find((e) => e.source_row_id === row.source_row_id)?.delivery_on ?? null;
        if (old !== columns.delivery_on && (details?.confirmed ?? events.some((e) => e.confirmed && !e.completed))) yes = false;
      }
      if (yes === false) await saveDetails(row.source_row_id, { confirmed: false });
      await saveDays(row, columns);
      if (yes) await saveDetails(row.source_row_id, { confirmed: true });
      return res.status(200).json({ ok: true, ...(yes === undefined ? {} : { confirmed: yes }) });
    }

    if (action === 'job-remove') {
      if (!isId(body.rowId)) bad('rowId is required');
      const id = body.rowId;
      const gone = must(await from('production_jobs').select('*').eq('source_row_id', id).maybeSingle());
      const test = isTestDeal(gone?.deal_id); // the preview's test lead: taken off, it waits under "Ready to start" again
      if (gone?.removed_at && (test || isTypedIn(gone))) return res.status(200).json({ removed: id }); // the answer was lost
      const { row, hasDeal } = test ? { row: gone, hasDeal: false } : await byHand(id);
      if (hasDeal) throw new Conflict('This job has a deal, so it stays');
      const live = (name) => from(name).select('*').eq('job_row_id', id);
      const [items, visits, orders, ticks, lists, days, numbers, twins] = (await Promise.all([
        live('job_items').eq('list', 'punch').eq('done', false).is('removed_at', null), live('job_visits').is('done_at', null).is('removed_at', null), live('job_orders'),
        live('job_step_ticks').eq('done', true), from('order_captures').select('id').eq('job_ref', row.job_ref).eq('status', 'saved').is('removed_at', null),
        from('install_events').select('*').eq('source_row_id', id).is('removed_at', null), from('job_invoices').select('*').eq('job_ref', row.job_ref).is('removed_at', null),
        from('production_jobs').select('source_row_id').eq('job_ref', row.job_ref).is('removed_at', null),
      ])).map(must);
      const coming = orders.filter((o) => !o.not_needed && ((o.short_note && !o.short_arrived_on) || (!o.arrived_on && (o.ordered_on || o.due_on))));
      const open = [
        items.length && `${items.length} on the punch list`, visits.length && (visits.length > 1 ? `${visits.length} return visits` : 'a return visit'),
        ...ORDER_KINDS.filter((k) => coming.some((o) => o.kind === k)).map((k) => `${ORDER_LABELS[k].toLowerCase()} still to come`),
        lists.length && `${lists.length > 1 ? `${lists.length} parts lists` : 'a parts list'} (kept under Hardware, “No matching job”)`, ticks.length && 'work ticked in the shop',
      ].filter(Boolean).join('; ');
      if (open && body.seen !== open) throw new Conflict(`Still open on this job: ${open}`, { open });
      // First what a later job with this number would get: its days, its other numbers and its parts lists. The job itself goes
      // last, so stopping halfway never leaves any of them behind; when it cannot go, they come back.
      const alone = twins.length < 2;
      const back = [];
      const off = async (field, name, narrow, change, undo) => {
        await log(id, field, undo, change);
        back.push(async () => { await log(id, field, change, undo); must(await narrow(from(name).update(undo))); });
        must(await narrow(from(name).update(change)));
      };
      try {
        const [on, gone_] = [{ removed_at: null }, { removed_at: now }];
        if (days.length) await off('day.', 'install_events', (q) => q.eq('source_row_id', id), gone_, on);
        for (const n of alone ? numbers : []) await off(`invoice ${n.invoice_number}.`, 'job_invoices', (q) => q.eq('id', n.id), gone_, on);
        if (alone && lists.length && row.job_number) {
          const ids = lists.map((l) => l.id);
          const [to, was] = [{ job_ref: `P-${id.slice(0, 8)}` }, { job_ref: row.job_ref }];
          await off('parts of the lists.', 'hardware_parts', (q) => q.in('order_source_row_id', ids), to, was);
          await off('parts lists.', 'order_captures', (q) => q.in('id', ids), to, was);
        }
        await log(id, '', on, gone_);
        const last = from('production_jobs').update({ removed_at: now, updated_at: now }).eq('source_row_id', id);
        must(await (test ? last.eq('deal_id', TEST_DEAL_ID) : last.is('deal_id', null)));
      } catch (e) {
        // Only the answer of the last write may be lost. A job that is really gone must not get its days and numbers back.
        if (must(await from('production_jobs').select('removed_at').eq('source_row_id', id).maybeSingle())?.removed_at) return res.status(200).json({ removed: id });
        for (const undo of back.reverse()) await undo().catch(() => {});
        throw e;
      }
      return res.status(200).json({ removed: id });
    }

    if (action === 'link-decide') {
      const input = tidy(cleanDecision);
      const row = await jobByRef(input.jobRef);
      if (!row) return res.status(404).json({ error: 'Job not found' });
      if (isTestDeal(input.dealId) || isTestDeal(row.deal_id)) throw new Conflict(TEST_STAYS);
      const confirm = input.decision === 'confirm';
      const mine = must(await from('job_links').select('*').eq('job_ref', input.jobRef).eq('system', DEAL_SYSTEM).eq('status', 'confirmed'));
      // Invoices added from a deal belong with that deal: changing the deal or unlinking takes them off the job. Invoices from
      // the sheet or typed in stay, but a job typed in by hand gives back every later number of a deal that is not its own.
      if (input.decision === 'unlink' || (confirm && !mine.some((l) => l.external_id === input.dealId))) {
        must(await from('job_invoices').update({ removed_at: now }).eq('job_ref', input.jobRef).eq('source', 'deal').eq('is_primary', false).is('removed_at', null));
      }
      if (!confirm && isTypedIn(row)) {
        const theirs = new Set((await readAll(supabase, 'payment_schedule', 'hubspot_deal_id, qb_invoice_number', (q) => q.eq('hubspot_deal_id', input.dealId))).map((r) => String(r.qb_invoice_number)));
        const numbers = must(await from('job_invoices').select('*').eq('job_ref', row.job_ref).is('removed_at', null));
        for (const r of numbers.filter((x) => theirs.has(String(x.invoice_number)) && x.invoice_number !== row.job_number)) await takeNumberOff(row, r);
      }
      return res.status(200).json({ link: await setLink(row, input.dealId, confirm ? 'confirmed' : 'rejected', input.basis) });
    }

    if (action === 'invoice-edit') {
      const input = tidy(cleanInvoiceEdit);
      const row = await jobByRef(input.jobRef);
      if (!row) return res.status(404).json({ error: 'Job not found' });
      if (isTestDeal(row.deal_id)) throw new Conflict(TEST_STAYS);
      const own_ = row.ref_is_temp ? null : String(row.job_number);
      let rows = must(await from('job_invoices').select('*').eq('job_ref', input.jobRef).is('removed_at', null));
      // The database keeps a number on one job. When it says no, the reason is said in words.
      const put = async (list) => {
        const { error } = await from('job_invoices').upsert(list.map((r) => ({ job_ref: input.jobRef, added_by: who, added_at: now, removed_at: null, ...r })), { onConflict: 'job_ref,invoice_number' });
        if (!error) return;
        if (error.code !== '23505') throw new Error(error.message);
        const all = await readNumbers();
        for (const r of list) await mustBeFree(plainNumber(r.invoice_number), all, input.jobRef);
        throw new Conflict('That number was just put on another job. Load the page again');
      };
      const has = (n) => (rows.length ? rows.some((r) => String(r.invoice_number) === n) : own_ === n); // its own number can be taken off and put back
      const numbers = input.op === 'add' ? [...new Set(input.numbers.map(plainNumber))].filter((n) => n && !has(n)) : input.numbers;
      let dealId = null;
      if (input.op === 'add') {
        if (!numbers.length && !input.numbers.some((n) => has(plainNumber(n)))) bad('Invoice numbers are digits only, e.g. 1235');
        const all = numbers.length ? await readNumbers() : null;
        for (const n of numbers) await mustBeFree(n, all, input.jobRef);
        if (isTypedIn(row)) for (const n of numbers) dealId = await askDeal(n, String(body.isDeal ?? ''), all, row) ?? dealId;
      }
      if (rows.length === 0 && own_) {
        await put([{ invoice_number: own_, is_primary: true, source: 'sheet' }]);
        rows = [{ invoice_number: own_, is_primary: true }];
      }
      const primary = rows.find((r) => r.is_primary)?.invoice_number ?? null;
      if (input.op === 'add') {
        if (isTypedIn(row)) for (const n of numbers) await log(row.source_row_id, 'invoice ', {}, { [n]: 'added' });
        if (numbers.length) await put(numbers.map((n, i) => ({ invoice_number: n, is_primary: !primary && i === 0, source: input.source })));
        if (dealId) await setLink(row, dealId, 'confirmed', 'invoice number');
        return res.status(200).json({ ok: true, added: numbers });
      }
      const [number] = numbers;
      const at = rows.find((r) => String(r.invoice_number) === number);
      if (!at) return res.status(404).json({ error: `#${number} is not on this job` });
      if (input.op === 'remove') {
        // A job typed in by hand can lose its only number again: it was the wrong one. A deal it brought along goes with it.
        const only = rows.length === 1 && isTypedIn(row) && number !== own_;
        if (String(primary) === number && !only) return res.status(400).json({ error: rows.length > 1 ? 'Make another invoice the primary first' : 'This is the job’s own number, so it stays' });
        if (isTypedIn(row)) {
          const deals = new Set((await readAll(supabase, 'payment_schedule', 'hubspot_deal_id, qb_invoice_number', (q) => q.eq('qb_invoice_number', number))).map((r) => r.hubspot_deal_id));
          const mine = must(await from('job_links').select('*').eq('job_ref', row.job_ref).eq('system', DEAL_SYSTEM).eq('status', 'confirmed'));
          for (const l of mine.filter((x) => x.basis === 'invoice number' && deals.has(x.external_id))) await setLink(row, l.external_id, 'rejected', l.basis);
        }
        await takeNumberOff(row, at);
        return res.status(200).json({ ok: true, removed: number });
      }
      // primary: clear the old one first (an index allows one live primary per job).
      if (String(primary) !== number) {
        must(await from('job_invoices').update({ is_primary: false }).eq('job_ref', input.jobRef).eq('is_primary', true).is('removed_at', null));
        must(await from('job_invoices').update({ is_primary: true }).eq('job_ref', input.jobRef).eq('invoice_number', number).is('removed_at', null));
      }
      return res.status(200).json({ ok: true, primary: number });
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

    if (action === 'order-save' || action === 'order-arrived' || action === 'order-short' || action === 'order-count') {
      const missing = action === 'order-short';
      const undo = action === 'order-count' && body.undo !== undefined;
      const count = action === 'order-count' && !undo ? cleanCounts(body.parts) : null;
      if (action === 'order-count' && !isId(undo ? body.undo : body.id)) bad('id is required');
      if (missing) body.kind = 'materials';
      if (count || undo) body.kind = 'hardware';
      if (!ORDER_KINDS.includes(body.kind)) bad('kind must be materials, hardware or doors');
      if (missing && typeof body.note !== 'string') bad('note is required');
      const columns = missing ? { ...cleanChanges('order', { shortNote: body.note }), short_arrived_on: null } : action === 'order-save' ? cleanChanges('order', body.changes) : null;
      if (!columns && !count && !undo) cleanBool(body.done, 'done');
      if ([columns?.arrived_on, columns?.short_arrived_on, columns?.ordered_on].some((d) => d && d > today)) bad('That day has not come yet');
      const row = await jobRow(body.rowId, { gone: action === 'order-save' });
      if (!row) return res.status(404).json({ error: 'Job not found' });
      const job = {
        origin: row.origin, paintOrdered: row.paint_ordered, paintArrives: { on: row.paint_arrives_on, text: row.paint_arrives_text },
        doorsArrive: { on: row.doors_arrive_on, text: row.doors_arrive_text }, hardware: [],
      };
      if (body.kind === 'hardware') {
        const extra = must(await from('job_invoices').select('*').eq('job_ref', row.job_ref).is('removed_at', null));
        const numbers = row.origin === 'portal' ? jobNumbers({ jobRef: row.job_ref, isTemp: row.ref_is_temp, name: row.job_name }) : [];
        const all = [...new Set([row.job_ref, ...[...extra.map((r) => r.invoice_number), ...numbers].map((n) => `#${n}`)])];
        // A number that is a listed job of its own keeps its orders, as in the list (invoiceAliases).
        const others = all.length > 1 ? must(await from('production_jobs').select('*').in('job_ref', all.slice(1)).is('removed_at', null)) : [];
        const theirs = new Set(withoutDoubles([row, ...others], extra).filter((j) => j.source_row_id !== row.source_row_id).map((j) => j.job_ref));
        const refs = all.filter((r) => r === row.job_ref || !theirs.has(r));
        const [sheet, photos] = await Promise.all([
          from('hardware_orders').select('source_row_id, ordered_on, received_on, received_text, status').in('job_ref', refs).is('removed_at', null),
          from('order_captures').select('id, created_at, saved_at').in('job_ref', refs).eq('status', 'saved').is('removed_at', null),
        ]);
        job.hardware = [...must(sheet).map((o) => ({ id: o.source_row_id, orderedOn: o.ordered_on, receivedOn: o.received_on, receivedText: o.received_text, status: o.status })),
          ...must(photos).map((c) => ({ id: c.id, captured: { at: c.saved_at ?? c.created_at } }))];
        if (count) {
          const rows = job.hardware.length ? must(await from('hardware_parts').select('*').in('order_source_row_id', job.hardware.map((o) => o.id)).is('removed_at', null)) : [];
          for (const o of job.hardware) o.parts = rows.filter((p) => p.order_source_row_id === o.id).map((p) => ({ id: p.id, name: p.part_name, qty: p.qty }));
          job.canCount = true;
        }
      }
      const saved = must(await from('job_orders').select('*').eq('job_row_id', body.rowId).eq('kind', body.kind).maybeSingle());
      const line = orderLine(body.kind, saved, job);
      const before = saved ?? seedOrder(line, today);
      if (action !== 'order-save' && before.not_needed) return res.status(409).json({ error: 'This job needs none' });
      let recount = null;
      if (undo) {
        if (before.counted?.undone === body.undo) return res.status(200).json({ order: line }); // done before, and the answer was lost
        recount = uncounted(before, body.undo);
        if (!recount) return res.status(409).json({ error: 'This was changed. Look again.' });
      } else if (count) {
        if (before.counted?.id === body.id) return res.status(200).json({ order: line });
        const are = new Map(hardwareParts(job, line).map((p) => [p.id, p]));
        // Another list than the one on the screen, or counted on another screen meanwhile.
        if (count.length !== are.size || count.some((c) => are.get(c.id)?.came !== c.was)) return res.status(409).json({ error: 'The parts list was changed. Look again.' });
        recount = countedChange(before, body.id, count.map((c) => ({ ...are.get(c.id), to: Math.min(c.came, are.get(c.id).need) })), now, today);
      }
      const change = columns ?? recount ?? arrivedChange(before, body.done, today, body.keep === true);
      // Something else is missing now, so what came in before does not answer it.
      if (columns?.short_note !== undefined && columns.short_note !== (before.short_note ?? null) && columns.short_arrived_on === undefined) change.short_arrived_on = null;
      const same = missing && (before.short_note ?? null) === columns.short_note && !before.short_arrived_on; // saved before, and the answer was lost
      if (!change || same) return res.status(200).json({ order: line });
      if (action !== 'order-save' && body.seen !== undefined && body.seen !== orderSeen(line)) return res.status(409).json({ error: 'This was changed. Look again.' });
      // Another shortage than the one that was counted, none any more, or the count's own words changed: the office's words count now.
      if (action === 'order-save' && before.counted && columns.short_note !== undefined && (!columns.short_note || !before.short_note || before.short_arrived_on
        || (before.counted.note && ownNote({ shortNote: columns.short_note, counted: before.counted }) === columns.short_note))) change.counted = null;
      // Every number in the change log, as "8/10 hinge".
      if (count) await log(body.rowId, 'hardware.', null, { counted: count.map((c) => { const p = recount.counted.parts.find((x) => x.id === c.id); return `${p.came}/${job.hardware.flatMap((o) => o.parts).find((x) => x.id === c.id).qty ?? 1} ${p.name}`; }).join(', ') });
      if (undo) await log(body.rowId, 'hardware.', null, { counted: 'undone' });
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
          const [started, invoiceRows] = job && !job.removed_at
            ? [must(await from('production_jobs').select('*').eq('origin', 'portal').is('removed_at', null)), await readAll(supabase, tbl('job_invoices'), 'id, job_ref, invoice_number, removed_at', (q) => q.is('removed_at', null).order('id'))] : [[], []];
          if (!job || job.removed_at || !withoutDoubles([...started.filter((r) => r.source_row_id !== to), job], invoiceRows).includes(job)) throw new Conflict('That job is not in the list any more. Pick another one.');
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
      if (tick && before.done === body.done) return res.status(200).json({ item: shapeItem(before), visits: await visitsAfter(before) });
      const columns = tick ? { done: body.done, done_by: body.done ? who : null, done_at: body.done ? now : null }
        : { text: cleanText(body.text ?? null, 'The line', 300) || bad('Write what is to do') };
      const seen = tick && body.done ? await visitsOf(before) : null;
      if (seen && Array.isArray(body.closes)) { // the touchscreen says which visits it asked about; when it is not so any more, it has to look again
        const over = visitsClosedBy(seen.visits.map(shapeVisit), live(seen.items), shapeItem(before));
        if (over.length !== body.closes.length || over.some((id) => !body.closes.includes(id))) throw new Conflict('The list or the visit was changed. Look again.');
      }
      const wasClosed = tick && !body.done ? await reopenVisits(before) : null; // before the line itself: stopping halfway leaves a visit open, never closed too early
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
      if (wasClosed) await reopenVisits(before, wasClosed); // and after it: another screen may have ticked the last line meanwhile
      return res.status(200).json({ item: shapeItem(row), ...(tick ? { visits: await visitsAfter(row, seen?.visits) } : {}) });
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
    if (e instanceof Conflict) return res.status(409).json({ error: e.message, ...e.more });
    if (isMissingTable(e)) return res.status(409).json({ error: 'Setup is needed first (db/production/014)' });
    return res.status(502).json({ error: String(e.message ?? e) });
  }
}
