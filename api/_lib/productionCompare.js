/**
 * sheet-check: what someone changed in a Google Sheet after the portal took over (the transition period).
 *
 * The saved copy of the sheet (sheet_rows_raw) is what the sheet said when it was last agreed on. The sheet is read again and
 * compared with it, row by row and cell by cell. For every cell that changed, the portal's own value is looked up too, because
 * a value kept in the portal lies over the sheet's and Financial's days win over the schedule's: without this check such a
 * change would be missed. Each cell gets one answer:
 *   bring   the portal has nothing of its own here: taking the line brings the sheet's value in
 *   same    the portal says the same already
 *   decide  the portal says something else, and keeps saying it. A person looks which one is right and changes the portal if needed
 *   unused  the portal does not keep this column
 *
 *   GET   ?action=sheet-check&sheet=<key>                         the lines, nothing written
 *   POST  ?action=sheet-check  { sheet, lines: [{ id, seen }] }   takes those lines: `seen` is the line as it was shown, and a line
 *                                                                 that looks different by now is not taken
 * A line that was taken is off the list until the sheet changes there again. The sheet itself is never written to. What was taken
 * is in job_changes (field `sheet <sheet>.<column>`), and the row as it was is in sheet_row_versions.
 */
import crypto from 'crypto';
import { applyAliases, buildJobList, readAll } from './productionJobs.js';
import { addFinanceDates, jobNumbers } from './productionDates.js';
import { invoiceAliases } from './productionLinks.js';
import { NORMALIZERS, hardwarePartRows, matchOrdersToJobs, parseSheetDate, writeHardwareParts, writeNormalized } from './productionNormalize.js';
import { applyPortal, applyStage, portalAliases, punchFrom, punchIds, readPortal, withoutDoubles } from './productionPortal.js';
import { movePortalData, sameJobKey } from './productionFollow.js';
import { SHEETS, stableId } from './productionSync.js';
import { findSheet, readSheet } from './productionSheetRead.js';
import { NOT_ON } from './productionMode.js';

const HEADING = /^\W*jobs in (the )?shop\W*$/i; // the same heading buildJobList goes by
const nameOf = (raw) => String(raw?.cells?.['Job Name'] ?? '').trim();
const isHeading = (raw) => !raw?.job_number && HEADING.test(nameOf(raw));
const squash = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
/** A cell as it counts: an empty box and an empty cell are the same thing. */
const cellOf = (raw, k) => { const v = squash(raw?.cells?.[k]); return /^false$/i.test(v) ? '' : v; };
const isBox = (raw, k) => /^(true|false)$/i.test(squash(raw?.cells?.[k]));
const alike = (a, b) => squash(a).toLowerCase() === squash(b).toLowerCase();
const digest = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);

/** The columns that say something else in b than in a: [{ column, before, after, box }]. */
export function cellChanges(a, b) {
  return [...new Set([...Object.keys(a?.cells ?? {}), ...Object.keys(b?.cells ?? {})])]
    .filter((k) => cellOf(a, k) !== cellOf(b, k))
    .map((column) => ({ column, before: cellOf(a, column), after: cellOf(b, column), box: isBox(a, column) || isBox(b, column) }));
}

/** row id -> true below the "JOBS IN THE SHOP" heading, false above it. Empty when the sheet has no such heading. */
export function shopSides(rows) {
  const heading = rows.find((r) => isHeading(r.raw));
  if (heading) return new Map(rows.filter((r) => r !== heading).map((r) => [r.rowId, r.rowNumber > heading.rowNumber]));
  if (!rows.some((r) => HEADING.test(r.raw.section ?? ''))) return new Map();
  return new Map(rows.map((r) => [r.rowId, HEADING.test(r.raw.section ?? '')]));
}

/**
 * Rows that are gone and rows that are new, put together when they are clearly the same line: a row's id is made from its number,
 * its name and on some sheets its day, so changing one of those makes a new row. Only one of each may fit.
 */
export function pairRows(sheetKey, gone, fresh) {
  const same = sheetKey === 'hardware_orders' ? (r) => `|${squash(r.raw.cells?.['Job Name']).toLowerCase()}`
    : sheetKey === 'install_schedule' ? (r) => `|${squash(r.raw.cells?.['Job Details']).toLowerCase()}` : () => '';
  const byNumber = (more) => (r) => (r.raw.job_number ? `#${r.raw.job_number}${more(r)}` : null);
  const byName = (more) => (r) => { const k = sameJobKey(nameOf(r.raw).split('\n')[0]); return k ? `${k}${more(r)}` : null; };
  // First with the words beside it (what was ordered, what the visit is for), then without: those may be what was changed.
  const keys = [byNumber(same), byName(same), byNumber(() => ''), byName(() => '')];
  // Another order for the same job is not this one: some of what was ordered, or the day, has to be the same.
  const things = (r) => String(r.raw.cells?.['Job Name'] ?? '').split('\n').slice(1).map((l) => squash(l.replace(/^\s*\d+\s*\)/, '')).toLowerCase()).filter(Boolean);
  const alikeOrder = (a, b) => (cellOf(a.raw, 'Date Ordered') !== '' && cellOf(a.raw, 'Date Ordered') === cellOf(b.raw, 'Date Ordered')) || things(a).some((t) => things(b).includes(t));
  const pairs = new Map(); // new row -> gone row
  const used = new Set();
  for (const key of keys) {
    const by = (list, taken) => list.reduce((m, r) => { const k = taken(r) ? null : key(r); if (k) m.set(k, [...(m.get(k) ?? []), r]); return m; }, new Map());
    const [olds, news] = [by(gone, (r) => used.has(r)), by(fresh, (r) => pairs.has(r))];
    for (const [k, list] of news) {
      const old = olds.get(k);
      // Two different numbers are two jobs, whatever the names say.
      if (list.length !== 1 || old?.length !== 1 || (sheetKey !== 'production_status' && list[0].raw.job_number && old[0].raw.job_number && list[0].raw.job_number !== old[0].raw.job_number)) continue;
      if (sheetKey === 'hardware_orders' && !alikeOrder(old[0], list[0])) continue;
      pairs.set(list[0], old[0]); used.add(old[0]);
    }
  }
  return pairs;
}

// ---- What the portal says --------------------------------------------------------------------------------------------------

const DAY_COLUMNS = { 'Delivery Date': 'deliveryOn', 'Install Date': 'installOn' };
const UNUSED = {
  production_status: ['Priority #', 'Comments', 'Attachment Links'],
  install_schedule: ['50% Paid', '45% Paid', '5% Paid', 'NOTES !!!!!', 'Installation Time'],
  hardware_orders: ['Attachment Links'],
};
// Columns the tidy tables read. Anything else is said to be unused, never brought over in silence.
const USED = {
  production_status: ['Job Name', 'Paint Ordered', 'Paint Color / Stain Color', 'PVC Tape Color', 'Paint Arrives', 'Doors & Drawer Box Arrival Date'],
  install_schedule: ['Job Name', 'Job Details', 'Address', 'Home Owner / Contrator Number', 'Delivery Date', 'Delivery Time', 'Install Date', 'Confirmed', 'Completed'],
  hardware_orders: ['Job Name', 'Date Ordered', 'Date Recieved', 'Status', 'Special Notes', 'Cell Image Link', 'Cell Image URL'],
};

const day = (text) => parseSheetDate(text).on ?? squash(text);
const kept = (v) => v !== null && v !== undefined;

/** The portal's own value for a cell: { value, from } or null when it has none. ctx: loadContext. job: the job on the list. */
function ownValue(sheetKey, column, { ctx, job, rowId, row, sameName }) {
  if (sheetKey === 'hardware_orders' && (column === 'Job Name' || column === 'Special Notes')) return ctx.editedOrders.has(rowId) ? { value: 'Parts edited in the portal stay as they are there', from: 'the parts list' } : null;
  if (!job) return null;
  const d = ctx.details.get(job.rowId) ?? {};
  const detail = (key, from = 'the job page') => (kept(d[key]) ? { value: d[key], from } : null);
  const order = (kind, key) => {
    // Any saved line counts, also one that says what the sheet said so far: once the sheet says something else, the saved line wins.
    const line = ctx.orderRows.get(`${job.rowId}|${kind}`);
    if (!line || (kind === 'hardware' && key === 'ordered_on' && !line.ordered_on)) return null; // there the list's day is shown
    return { value: line.not_needed ? 'Not needed' : line[key] ?? '', from: 'the order lines' };
  };
  if (sheetKey === 'production_status') {
    const tick = job.stepTicks?.[column];
    // The job was started in the portal: its row on the sheet is not shown any more, so nothing typed there can come in.
    if (job.origin === 'portal' && !tick) {
      const line = (kind) => (job.orders ?? []).find((o) => o.kind === kind)?.dueOn;
      const value = { 'Job Name': job.name, 'Paint Color / Stain Color': job.paintColor, 'PVC Tape Color': job.pvcTapeColor, 'Paint Arrives': line('materials'), 'Doors & Drawer Box Arrival Date': line('doors') }[column];
      return { value: value ?? (job.steps?.[column] === true ? 'TRUE' : ''), from: 'the job, which was started in the portal' };
    }
    if (tick) return { value: tick.done ? 'TRUE' : '', from: [tick.by, String(tick.at ?? '').slice(0, 10)].filter(Boolean).join(', ') || 'the shop screen' };
    // A tick made on the shop screen that says what the sheet says is not kept as a tick, only as a tap. It is the shop's word all the
    // same: `keep` makes it a tick again before the sheet's box changes under it.
    const tap = sameName ? ctx.lastTap.get(`${job.rowId}|${column}`) : null; // not when the row is another job's by now
    if (tap && (job.steps?.[column] === true) === tap.done) return { value: tap.done ? 'TRUE' : '', from: [tap.by_name, String(tap.at ?? '').slice(0, 10)].filter(Boolean).join(', '), keep: { done: tap.done, by: tap.by_name, at: tap.at } };
    if (column === 'Paint Color / Stain Color') return detail('paint_color');
    if (column === 'PVC Tape Color') return detail('edge_color');
    if (column === 'Paint Arrives') return order('materials', 'due_on');
    if (column === 'Doors & Drawer Box Arrival Date') return order('doors', 'due_on');
    return null;
  }
  if (sheetKey === 'install_schedule') {
    if (DAY_COLUMNS[column]) {
      if (row.completed === true) return null; // a visit that is over keeps the sheet's own day
      const set = job.installs.find((e) => e.fromFinance || e.own);
      // A later visit of the same job keeps its own days, but only while they are after the next visit's.
      const until = set && (set.installOn ?? set.deliveryOn ?? '');
      if (set?.rowId && set.rowId !== rowId && (row.install_on ?? row.delivery_on ?? '') > until) return null;
      return set ? { value: set[DAY_COLUMNS[column]] ?? '', from: set.fromFinance ? 'Financial' : 'the job page' } : null;
    }
    if (column === 'Delivery Time') return detail('delivery_time');
    if (column === 'Confirmed') return kept(d.confirmed) ? { value: d.confirmed ? 'TRUE' : '', from: 'the job page' } : null;
    if (column === 'Address') return detail('address');
    if (column === 'Home Owner / Contrator Number') return kept(d.contact_name) || kept(d.contact_phone) ? { value: job.contact ?? '', from: 'the job page' } : null;
    return null;
  }
  if (sheetKey === 'hardware_orders') {
    if (column === 'Date Ordered') return order('hardware', 'ordered_on');
    if (column === 'Date Recieved') return order('hardware', 'arrived_on');
  }
  return null;
}

const agrees = (column, sheet, portal) => alike(sheet, portal) || alike(day(sheet), portal)
  || (column === 'Home Owner / Contrator Number' && squash(portal) !== '' && alike(squash(sheet).replace(/[^a-z0-9]/gi, ''), squash(portal).replace(/[^a-z0-9]/gi, '')));

const PUNCH = { on: ['visit_on', 'Day'], time: ['visit_time', 'Time'], who: ['who', 'Who goes'], phone: ['call_phone', 'Phone'], confirmed: ['confirmed', 'Confirmed'], partsReady: ['parts_ready', 'Parts ready'], text: ['text', 'What to do'] };

/**
 * A punch list row that is in the portal as a return visit. Three sides here: the sheet before, the sheet now and the
 * visit. What nobody touched in the portal can follow the sheet.
 */
const isDone = (visit, item) => Boolean(visit.removed_at || visit.done_at || item?.removed_at || item?.done === true);

function punchFields(old, now, visit, item) {
  const [a, b] = [punchFrom(old), punchFrom(now)];
  const over = isDone(visit, item);
  if (!b) return [{ column: 'Completed', before: '', after: 'TRUE', box: true, answer: over ? 'same' : 'decide', portal: over ? 'TRUE' : '', from: over ? 'the return visit' : 'the return visit, still open' }];
  const say = (v) => (v === true ? 'TRUE' : v === false || v === null || v === undefined ? '' : String(v));
  const own = Object.fromEntries(Object.entries(PUNCH).map(([k, [col]]) => [k, say((k === 'text' ? item : visit)?.[col])]));
  const was = a ?? own; // a row that was ticked off said nothing more: what differs from the visit now is shown
  const out = Object.entries(PUNCH).filter(([k]) => say(was[k]) !== say(b[k]) || (k === 'text' && !item)).map(([k, [, column]]) => {
    const missing = k === 'text' && !item; // a visit that was saved without its item: a line that stopped halfway
    const answer = missing ? 'bring' : alike(own[k], say(b[k])) ? 'same' : !over && a && alike(own[k], say(was[k])) ? 'bring' : 'decide';
    return { column, before: say(was[k]), after: say(b[k]), box: typeof b[k] === 'boolean', answer, ...(answer === 'bring' ? { set: k } : { portal: over ? `${own[k] || 'Empty'} (taken off or done)` : own[k], from: 'the return visit' }) };
  });
  if (!a) out.push({ column: 'Completed', before: 'TRUE', after: '', box: true, answer: over ? 'decide' : 'same', portal: over ? 'TRUE' : '', from: 'the return visit' });
  const label = a ? a.label : visit.job_label ?? b.label;
  if (label !== b.label) out.push({ column: 'Name and address', before: label, after: b.label, box: false, answer: alike(visit.job_label, b.label) ? 'same' : 'decide', portal: visit.job_label ?? 'Tied to a job', from: 'the return visit' });
  return out;
}

/** Customer and work of a punch list row, also of one that is ticked off. Null when either is missing. */
function workOf(raw) {
  const cells = Object.fromEntries(Object.entries(raw.cells ?? {}).filter(([k]) => !/^(completed?|done|finished)$/i.test(k.trim())));
  const [who, text] = [sameJobKey(nameOf(raw)), punchFrom({ row_id: '', raw: { ...raw, cells } }).text.toLowerCase()];
  return who ? { who, both: `${who}|${text}`, number: raw.job_number ? `#${raw.job_number}|${text}` : null } : null;
}

/**
 * Which saved row every punch list row is. The id made for a row holds its day and its place among rows of the same day, so it goes
 * over to other work when rows are moved or deleted. Here customer and work decide, and a saved row keeps its own id, and with it its
 * visit, for as long as it is on the sheet. Gives { matched: Map record -> saved row, gone: [saved row], idFor(record), visitOf(row) }.
 */
function matchPunch(saved, records, visits, items) {
  const [visitById, itemById] = [visits, items].map((l) => new Map(l.map((x) => [x.id, x])));
  const live = saved.filter((r) => !r.removed_at);
  const ids = new Map(saved.map((r) => [r, punchIds(r)]));
  const claimed = new Set(live.map((r) => ids.get(r)[0]).filter((v) => visitById.has(v)));
  // A whole load can have given a row a new id, while the visit stayed under the old one: same customer, same work.
  for (const r of live.filter((x) => !visitById.has(ids.get(x)[0]))) {
    const work = workOf(r.raw)?.both;
    const hits = work ? saved.filter((x) => x.removed_at && visitById.has(ids.get(x)[0]) && !claimed.has(ids.get(x)[0]) && workOf(x.raw)?.both === work) : [];
    if (hits.length === 1) { ids.set(r, ids.get(hits[0])); claimed.add(ids.get(r)[0]); }
  }
  const visitOf = (row) => { const [v, i] = ids.get(row); return { ids: [v, i], visit: visitById.get(v) ?? null, item: itemById.get(i) ?? null }; };
  const isOver = (row) => { const { visit, item } = visitOf(row); return Boolean(visit && (visit.removed_at || visit.done_at || item?.removed_at || item?.done === true)); };
  const dayOf = (raw) => cellOf(raw, Object.keys(raw.cells ?? {}).find((k) => /^date\b|visit date|service date/i.test(k)) ?? '');

  const matched = new Map();
  const used = new Set();
  const pair = (pool, key, ok = () => true) => {
    const by = (list) => list.reduce((m, x) => { const k = key(x.raw); if (k) m.set(k, [...(m.get(k) ?? []), x]); return m; }, new Map());
    const olds = by(pool.filter((x) => !used.has(x)));
    for (const [k, list] of by(records.filter((x) => !matched.has(x)))) {
      const old = olds.get(k) ?? [];
      if (list.length === 1 && old.length === 1 && ok(old[0], list[0])) { matched.set(list[0], old[0]); used.add(old[0]); }
    }
  };
  const work = (k) => (raw) => workOf(raw)?.[k] ?? null;
  const placeAndWork = (raw) => (raw.key && workOf(raw) ? `${raw.key}|${workOf(raw).both}` : null);
  const sameDay = (a, b) => dayOf(a.raw) !== '' && dayOf(a.raw) === dayOf(b.raw);
  pair(live, placeAndWork);
  pair(live, work('both'));
  pair(live, work('number'));
  // Other words: the same work only when the day did not change and it is not done, here or on the sheet. Otherwise it is a new visit in an old row.
  const goesOn = (a, b) => sameDay(a, b) && !isOver(a) && punchFrom(a) !== null;
  pair(live, (raw) => raw.key ?? null, goesOn);
  pair(live, work('who'), goesOn);
  // A row that was deleted and is back.
  const removed = saved.filter((r) => r.removed_at && !claimed.has(ids.get(r)[0]));
  pair(removed, placeAndWork);
  pair(removed, work('both'), (a) => !isOver(a));
  const taken = new Set(saved.map((r) => r.row_id));
  // An id is free when no row has its visit. A visit with these very words and no row is this one: a try that stopped halfway.
  const held = new Set([...ids.values()].map(([v]) => v));
  const isBusy = (id, rec) => { const [v, i] = punchIds({ row_id: id, raw: {} }); const item = itemById.get(i); return held.has(v) || Boolean(item && item.text !== punchFrom({ row_id: id, raw: rec.raw })?.text); };
  const idFor = (rec) => { let id = rec.rowId; for (let n = 2; taken.has(id) || isBusy(id, rec); n++) id = stableId(`${rec.rowId}|${n}`); taken.add(id); return id; };
  return { matched, gone: live.filter((r) => !used.has(r)), idFor, visitOf };
}

function comparePunch({ saved, records, ctx }) {
  const m = matchPunch(saved, records, ctx.visits, ctx.items);
  const lines = [];
  const add = (r, line) => { const l = { name: nameOf(r.raw).split('\n')[0], number: r.raw.job_number ?? null, side: null, ...line }; lines.push({ ...l, seen: digest(l) }); };
  const portalJob = (visit, raw) => { const job = ctx.byRow.get(visit?.job_row_id) ?? ctx.byNumber(raw.job_number); return job ? { rowId: job.rowId, name: job.name } : null; };
  for (const now of records) {
    const old = m.matched.get(now) ?? null;
    const back = Boolean(old?.removed_at);
    const at = { row_id: now.rowId, raw: now.raw };
    const changes = old ? cellChanges(old.raw, now.raw) : [];
    if (old && !back && !changes.length) continue;
    if (!old && !nameOf(now.raw) && !punchFrom(at)) continue;
    const id = old?.row_id ?? m.idFor(now);
    const { ids, visit, item } = old ? m.visitOf(old) : { ids: punchIds({ row_id: id, raw: {} }), visit: null, item: null };
    const unread = new Set([old, at].flatMap((r) => (r && punchFrom(r)?.unread) ?? []));
    let fields;
    if (visit) {
      fields = punchFields(old, at, visit, item);
      const shown = changes.filter((c) => unread.has(c.column) || !fields.length).map((c) => ({ ...c, answer: 'unused' }));
      fields = [...fields, ...shown];
      if (back && isDone(visit, item)) fields.push({ column: 'On the sheet again', before: '', after: 'TRUE', box: true, answer: 'decide', portal: 'Taken off or done', from: 'the return visit' });
      if (!fields.length) fields = shownCells(now.raw).map((f) => ({ ...f, answer: 'same' }));
    } else {
      const open = Boolean(punchFrom(at));
      fields = (old && !back ? changes : shownCells(now.raw)).map((c) => ({ ...c, answer: open && !unread.has(c.column) ? 'bring' : 'unused' }));
    }
    add(now, { id, key: now.raw.key, kind: old && !back ? 'changed' : 'new', rowNumber: now.rowNumber, inPortal: portalJob(visit, now.raw), visit: ids, fields });
  }
  for (const old of m.gone) { const { ids, visit } = m.visitOf(old); add(old, { id: old.row_id, kind: 'gone', rowNumber: old.row_number, inPortal: portalJob(visit, old.raw), visit: ids, fields: [] }); }
  return lines;
}

const shownCells = (raw) => Object.keys(raw.cells ?? {}).filter((k) => cellOf(raw, k) !== '').map((column) => ({ column, before: '', after: cellOf(raw, column), box: isBox(raw, column) }));
const isUsed = (sheetKey, column, ...raws) => USED[sheetKey].includes(column)
  || (sheetKey === 'production_status' && !UNUSED.production_status.includes(column) && raws.some((r) => isBox(r, column)));

/**
 * The lines of one sheet. saved: sheet_rows_raw rows of it, records: the sheet now (buildRecords). Pure.
 * A line: { id, key, kind: 'changed' | 'new' | 'gone' | 'moved', visit, name, number, rowNumber, inPortal, fields, seen }
 */
export function compareSheet(sheetKey, { saved, records, ctx }) {
  if (sheetKey === 'punch_list') return comparePunch({ saved, records, ctx });
  const was = saved.filter((r) => !r.removed_at).map((r) => ({ rowId: r.row_id, rowNumber: r.row_number, raw: r.raw, hash: r.content_hash }));
  const wasById = new Map(was.map((r) => [r.rowId, r]));
  const isById = new Map(records.map((r) => [r.rowId, r]));
  const fresh = records.filter((r) => !wasById.has(r.rowId) && !isHeading(r.raw));
  const gone = was.filter((r) => !isById.has(r.rowId) && !isHeading(r.raw));
  const pairs = pairRows(sheetKey, gone, fresh);
  const paired = new Set(pairs.values());
  const sides = sheetKey === 'production_status' ? { before: shopSides(was), now: shopSides(records) } : null;
  // `side` is written down when a line is taken: the row numbers of the saved copy stay as they were.
  const sideOf = (old) => old.raw.side ?? (sides.before.has(old.rowId) ? (sides.before.get(old.rowId) ? 'shop' : 'finished') : null);
  const production = sheetKey === 'production_status';
  const lines = [];
  const add = (line) => { lines.push({ ...line, seen: digest(line) }); };
  const base = (r) => ({ id: r.rowId, name: nameOf(r.raw).split('\n')[0], number: r.raw.job_number ?? null, rowNumber: r.rowNumber });
  const portalJob = (job) => (job ? { rowId: job.rowId, name: job.name } : null);
  const names = { shop: 'In the shop', finished: 'Finished jobs', ready: 'Ready to start' };
  // The cells that changed, with what the portal has for each.
  const answers = (cells, { now, rowId, job, raws, sameName = true }) => {
    const row = NORMALIZERS[sheetKey].build({ row_id: now.rowId, raw: now.raw, removed_at: null });
    return cells.map((c) => {
      if (!isUsed(sheetKey, c.column, ...raws)) return { ...c, answer: 'unused' };
      const own = ownValue(sheetKey, c.column, { ctx, job, rowId, row, sameName });
      if (!own) return { ...c, answer: 'bring' };
      const answer = agrees(c.column, c.after, own.value) ? 'same' : 'decide';
      return { ...c, answer, portal: own.value, from: own.from, ...(answer === 'decide' && own.keep ? { keep: own.keep } : {}) };
    });
  };
  // The job a production row is about. One without a number can still be a job that was started in the portal.
  const jobOfRow = (r) => ctx.byRow.get(r.rowId) ?? ctx.byNumber(r.raw.job_number)
    ?? (r.raw.job_number ? null : ctx.list.find((j) => j.origin === 'portal' && sameJobKey(j.name) && sameJobKey(j.name) === sameJobKey(nameOf(r.raw))) ?? null);

  for (const now of records) {
    if (isHeading(now.raw)) continue;
    const from = pairs.get(now) ?? null;
    const old = wasById.get(now.rowId) ?? from;
    const side = sides?.now.has(now.rowId) ? (sides.now.get(now.rowId) ? 'shop' : 'finished') : null;
    const placeField = (job, before) => {
      const d = job ? ctx.details.get(job.rowId) : null;
      // A place the check itself wrote down from the sheet is the sheet's word, not the office's.
      const stage = job?.origin === 'portal' ? d?.stage ?? job.stage : d?.stage && d.stage !== old?.raw.placed ? d.stage : null;
      return { column: 'Place on the sheet', before, after: names[side], box: false, ...(stage ? { answer: stage === side ? 'same' : 'decide', portal: names[stage], from: 'the job page' } : { answer: 'bring' }) };
    };
    if (!old) {
      const job = production ? jobOfRow(now) : ctx.jobOf(sheetKey, now);
      // Another job on the list has this number or this name. Taking the line still makes the new one, so it is asked about.
      const alikeJob = !production || job?.rowId === now.rowId || job?.origin === 'portal' ? null
        : job ?? ctx.list.find((j) => sameJobKey(j.name) && sameJobKey(j.name) === sameJobKey(nameOf(now.raw))) ?? null;
      const mine = alikeJob ? null : job;
      const fields = answers(shownCells(now.raw), { now, rowId: now.rowId, job: mine, raws: [now.raw] })
        .map((f) => (alikeJob && f.column === 'Job Name' ? { ...f, answer: 'decide', portal: alikeJob.name, from: 'a job that is here already; this one comes in beside it' } : f));
      if (production && mine?.origin === 'portal' && !fields.some((f) => f.answer === 'decide')) fields.push({ column: 'Job', before: '', after: 'On the sheet too', box: false, answer: 'decide', portal: mine.name, from: 'started in the portal' });
      if (side) fields.push(placeField(mine, ''));
      add({ ...base(now), kind: 'new', inPortal: portalJob(job), side, fields });
      continue;
    }
    const job = production ? jobOfRow(old) ?? jobOfRow(now) : ctx.jobOf(sheetKey, old);
    let fields = answers(cellChanges(old.raw, now.raw), { now, rowId: old.rowId, job, raws: [old.raw, now.raw], sameName: !production || sameJobKey(nameOf(old.raw)) === sameJobKey(nameOf(now.raw)) });
    // The same number, another customer: what the office filed under this row would now be with the wrong job.
    if (production && ctx.holds.has(old.rowId) && sameJobKey(nameOf(old.raw)) !== sameJobKey(nameOf(now.raw))) {
      fields = fields.map((f) => (f.column === 'Job Name' && f.answer === 'bring' ? { ...f, answer: 'decide', portal: `What was typed here for ${nameOf(old.raw)} stays with this line`, from: 'check the job page' } : f));
    }
    const place = sides && side && sideOf(old) && side !== sideOf(old);
    if (place) fields.push(placeField(job, names[sideOf(old)]));
    if (!fields.length && !from) continue;
    add({ ...base(now), kind: place && fields.length === 1 ? 'moved' : 'changed', ...(from ? { fromId: from.rowId } : {}), inPortal: portalJob(job), side, fields });
  }
  for (const old of gone.filter((r) => !paired.has(r))) {
    const job = production ? ctx.byRow.get(old.rowId) : ctx.jobOf(sheetKey, old);
    const fields = sheetKey === 'hardware_orders' && ctx.editedOrders.has(old.rowId)
      ? [{ column: 'Parts', before: 'On the sheet', after: 'Deleted', box: false, answer: 'decide', portal: 'Parts of this order were changed in the portal', from: 'they go away with it' }] : [];
    add({ ...base(old), kind: 'gone', inPortal: portalJob(job), side: null, fields });
  }
  return lines;
}

// ---- Reading and writing -------------------------------------------------------------------------------------------------------

/** The jobs as the office sees them, and what is kept in the portal, looked up the ways compareSheet needs. */
export async function loadContext(supabase, tbl) {
  const live = (q) => q.is('removed_at', null).order('id');
  const [jobRows, installs0, hardware, raw, parts, ticks, invoiceRows, portal, allVisits, allItems, taps, moves] = await Promise.all([
    readAll(supabase, tbl('production_jobs'), '*', live), readAll(supabase, tbl('install_events'), '*', live),
    readAll(supabase, tbl('hardware_orders'), 'source_row_id, job_ref, job_name, order_text, ordered_on, ordered_text, received_on, received_text, status, notes', live),
    readAll(supabase, tbl('sheet_rows_raw'), 'row_id, row_number', (q) => q.eq('sheet_key', 'production_status').order('row_id')),
    readAll(supabase, tbl('hardware_parts'), 'id, order_source_row_id, source, edited', (q) => q.order('id')),
    readAll(supabase, tbl('job_step_ticks'), 'job_row_id, step, done, ticked_by, ticked_at', (q) => q.order('job_row_id').order('step')),
    readAll(supabase, tbl('job_invoices'), 'job_ref, invoice_number, is_primary, source, added_by, added_at', live),
    readPortal(supabase, tbl),
    readAll(supabase, tbl('job_visits'), '*', (q) => q.order('id')), readAll(supabase, tbl('job_items'), '*', (q) => q.order('id')),
    readAll(supabase, tbl('job_step_events'), 'id, job_row_id, step, done, by_name, at', (q) => q.order('id')),
    readAll(supabase, tbl('job_changes'), 'job_row_id, new_value', (q) => q.eq('field', 'moved_to').order('id')),
  ]);
  const jobs = withoutDoubles(jobRows, invoiceRows);
  const aliases = portalAliases(invoiceAliases(invoiceRows, new Set(jobs.map((j) => j.job_ref))), jobs);
  const list0 = applyStage(buildJobList({ jobs, installs: applyAliases(installs0, aliases), hardware: applyAliases(hardware, aliases), rowNumbers: new Map(raw.map((r) => [r.row_id, r.row_number])), ticks }), portal);
  const list = applyPortal(await addFinanceDates(supabase, list0, { linksTable: tbl('job_links'), invoiceRows }), portal);
  const byRef = new Map(list.map((j) => [j.jobRef, j]));
  const refOf = new Map([...installs0, ...hardware].map((r) => [r.source_row_id, r.job_ref]));
  const byNumber = (n) => (n ? list.find((j) => jobNumbers(j, invoiceRows).includes(String(n))) ?? null : null);
  // Taps are a history and stay with the row they were made on; the job may have a new row since (productionFollow.js).
  const rowNow = (id) => moves.reduce((at, m) => (m.job_row_id === at ? m.new_value : at), id);
  const lastTap = new Map(taps.map((e) => [`${rowNow(e.job_row_id)}|${e.step}`, e])); // the later one stays
  const typed = portal.details.filter((d) => ['stage', 'confirmed', 'address', 'contact_name', 'contact_phone', 'installer', 'delivery_time', 'paint_color', 'edge_color', 'note'].some((k) => kept(d[k])));
  return {
    list, jobRows, byRow: new Map(list.map((j) => [j.rowId, j])), byNumber, details: new Map(portal.details.map((d) => [d.job_row_id, d])),
    orderRows: new Map(portal.orders.map((o) => [`${o.job_row_id}|${o.kind}`, o])), lastTap,
    holds: new Set([...typed, ...portal.orders, ...ticks, ...taps.map((e) => ({ job_row_id: rowNow(e.job_row_id) })), ...allVisits.filter((v) => !v.removed_at), ...allItems.filter((i) => !i.removed_at)].map((r) => r.job_row_id)),
    editedOrders: new Set(parts.filter((p) => p.edited || p.source === 'manual').map((p) => p.order_source_row_id)),
    // Schedule and hardware rows go by the job's number or label, as on the job list.
    jobOf: (sheetKey, r) => {
      const ref = refOf.get(r.rowId) ?? NORMALIZERS[sheetKey].build({ row_id: r.rowId, raw: r.raw }).job_ref;
      return byRef.get(aliases.get(ref) ?? ref) ?? byNumber(r.raw.job_number);
    },
    visits: allVisits, items: allItems,
  };
}

const must = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
const savedRows = (supabase, tbl, sheetKey) => readAll(supabase, tbl('sheet_rows_raw'), '*', (q) => q.eq('sheet_key', sheetKey).order('row_id'));

/** Comments that are new on the sheet. They are only shown: the portal has no place for them. */
export const newComments = (saved, comments) => {
  const had = new Set(saved.filter((r) => !r.removed_at).map((r) => r.row_id));
  return comments.filter((c) => !had.has(c.rowId)).map((c) => {
    const line = { id: c.rowId, kind: 'comment', name: `Comment on row ${c.raw.anchor_row ?? '?'}`, number: c.raw.linked_job_number, rowNumber: c.rowNumber, inPortal: null, side: null, fields: [{ column: squash(c.raw.author) || 'Comment', before: '', after: squash(c.raw.text), box: false, answer: 'unused' }] };
    return { ...line, seen: digest(line) };
  });
};

/**
 * Lines with a name and nothing else: a heading, or a job someone began to type. Those over saved rows are known; any other is shown
 * once. The portal cannot tell them apart, so a person looks.
 */
export function newHeadings(sheetKey, saved, savedHeadings, headings) {
  const known = new Set([...saved.map((r) => r.raw.section), ...savedHeadings.map((r) => r.raw.text)].map((t) => squash(t).toLowerCase()));
  return [...new Map(headings.filter((h) => !HEADING.test(h.text) && !known.has(squash(h.text).toLowerCase())).map((h) => [squash(h.text).toLowerCase(), h])).values()].map((h) => {
    const line = { id: stableId(`${sheetKey}_headings|${squash(h.text).toLowerCase()}`), kind: 'heading', name: h.text, number: null, rowNumber: h.rowNumber, inPortal: null, side: null, fields: [] };
    return { ...line, seen: digest(line) };
  });
}

/** Takes one line. Every step can be done again, and the saved copy is written last: a line that stopped halfway stays on the list. */
async function takeLine({ supabase, tbl, sheetKey, line, record, saved, ctx, who, now }) {
  const from = (name) => supabase.from(tbl(name));
  const old = saved.find((r) => r.row_id === (line.fromId ?? line.id)) ?? null;
  const setRaw = (rowId, values) => from('sheet_rows_raw').update(values).eq('sheet_key', sheetKey).eq('row_id', rowId);
  const job = line.inPortal?.rowId ?? null;
  const log = async (rowId) => {
    const lines = (line.kind === 'gone' ? [{ column: 'row', before: line.name, after: '' }] : line.fields)
      .map((f) => ({ job_row_id: rowId, field: `sheet ${sheetKey}.${f.column}`.slice(0, 200), old_value: f.before || null, new_value: f.after || null, by_name: who }));
    if (lines.length) must(await from('job_changes').insert(lines));
  };
  const keepOld = async () => { if (old) must(await from('sheet_row_versions').insert({ sheet_key: sheetKey, row_id: old.row_id, raw: old.raw })); };

  if (line.kind === 'gone') {
    // A schedule or hardware row goes as it came. A job or a return visit stays: only a person takes work off the portal.
    if (sheetKey === 'install_schedule' || sheetKey === 'hardware_orders') must(await from(NORMALIZERS[sheetKey].table).update({ removed_at: now, updated_at: now }).eq('source_row_id', line.id));
    await log(job);
    await keepOld();
    must(await setRaw(line.id, { removed_at: now }));
    return;
  }

  // Before the sheet's box changes: the shop's own word on it is a tick again.
  for (const f of line.fields.filter((x) => x.keep)) {
    const was = ctx.jobRows.find((j) => j.source_row_id === job);
    must(await from('job_step_ticks').upsert({ job_row_id: job, job_ref: was.job_ref, step: f.column, done: f.keep.done, ticked_by: f.keep.by, ticked_at: f.keep.at }, { onConflict: 'job_row_id,step' }));
  }
  // The job was started in the portal and this row has no number: as a job of its own it would be there twice.
  const twice = sheetKey === 'production_status' && !record.raw.job_number && job !== null && job !== record.rowId && ctx.byRow.get(job)?.origin === 'portal';
  let logTo = job;
  let placed = old?.raw.placed ?? null;
  if (sheetKey === 'punch_list') {
    await takePunch({ from, line, record, ctx, who, now });
  } else if (!twice) {
    let row = NORMALIZERS[sheetKey].build({ row_id: record.rowId, raw: record.raw, removed_at: null });
    if (sheetKey === 'hardware_orders') ({ rows: [row] } = matchOrdersToJobs([row], new Set(ctx.jobRows.map((j) => String(j.job_number)).filter((n) => n !== 'null'))));
    if (line.fromId && sheetKey === 'hardware_orders') await moveParts({ supabase, tbl, from: line.fromId, to: record.rowId, jobRef: row.job_ref, now });
    await writeNormalized({ supabase, table: tbl(NORMALIZERS[sheetKey].table), rows: [row] });
    if (sheetKey === 'hardware_orders') await writeHardwareParts({ supabase, table: tbl('hardware_parts'), rows: hardwarePartRows([row]), only: new Set([record.rowId]) });
    if (line.fromId) must(await from(NORMALIZERS[sheetKey].table).update({ removed_at: now, updated_at: now }).eq('source_row_id', line.fromId));
    if (sheetKey === 'production_status') {
      logTo = record.rowId;
      if (line.fromId) { // what the portal keeps goes along to the new row, as on a full load
        const moves = await readAll(supabase, tbl('job_changes'), 'job_row_id, new_value', (q) => q.eq('field', 'moved_to').order('id'));
        const was = ctx.jobRows.find((j) => j.source_row_id === line.fromId) ?? must(await from('production_jobs').select('*').eq('source_row_id', line.fromId).maybeSingle());
        if (was) await movePortalData({ supabase, tbl, pairs: [{ from: line.fromId, to: record.rowId }], moves, jobs: new Map([[line.fromId, was], [record.rowId, row]]), who });
      }
      // Where the row stands on the sheet, in words: the row numbers of the saved copy are not those of the sheet any more.
      const place = line.fields.find((f) => f.column === 'Place on the sheet');
      if (place?.answer === 'bring') {
        const d = must(await from('job_details').select('stage').eq('job_row_id', record.rowId).maybeSingle());
        if (!d?.stage || d.stage === placed) {
          must(await from('job_changes').insert({ job_row_id: record.rowId, field: 'stage', old_value: d?.stage ?? null, new_value: line.side, by_name: who }));
          must(await from('job_details').upsert({ job_row_id: record.rowId, stage: line.side, updated_by: who, updated_at: now }, { onConflict: 'job_row_id' }));
          placed = line.side;
        }
      }
    }
  }
  await log(logTo);
  await keepOld();
  const rowId = line.key ? line.id : record.rowId; // a punch list row keeps the id it was saved with
  const last = saved.reduce((n, r) => Math.max(n, r.row_number), 0);
  const raw = { ...record.raw, ...(line.side ? { side: line.side } : {}), ...(placed ? { placed } : {}), ...(line.visit ? { visit: line.visit } : {}) };
  const rowNumber = old?.row_number ?? (sheetKey === 'production_status' ? last + 1 : record.rowNumber);
  must(await from('sheet_rows_raw').upsert({ sheet_key: sheetKey, row_id: rowId, row_number: rowNumber, raw, content_hash: record.hash, last_seen_at: now, removed_at: null }, { onConflict: 'sheet_key,row_id' }));
  if (!old) saved.push({ sheet_key: sheetKey, row_id: rowId, row_number: rowNumber, raw, content_hash: record.hash, removed_at: null }); // so the next new one goes below it
  if (line.fromId) must(await setRaw(line.fromId, { removed_at: now }));
}

/**
 * The parts of an order that got a new row id. The new one may have been on the sheet before, with parts of its own still filed
 * under it: a line both have is taken over by what the office changed, and otherwise left to the sheet.
 */
async function moveParts({ supabase, tbl, from, to, jobRef, now }) {
  const table = tbl('hardware_parts');
  const of = async (id) => readAll(supabase, table, '*', (q) => q.eq('order_source_row_id', id).order('line_no'));
  const [mine, there] = [await of(from), new Map((await of(to)).map((p) => [p.line_no, p]))];
  for (const p of mine) {
    const other = there.get(p.line_no);
    if (!other) { must(await supabase.from(table).update({ order_source_row_id: to, job_ref: jobRef }).eq('id', p.id)); continue; }
    if (p.edited || p.source !== 'sheet') {
      const { id: _id, created_at: _at, order_source_row_id: _order, ...values } = p;
      must(await supabase.from(table).update({ ...values, job_ref: jobRef, updated_at: now }).eq('id', other.id));
    }
    if (!p.removed_at) must(await supabase.from(table).update({ removed_at: now, updated_at: now }).eq('id', p.id));
  }
}

async function takePunch({ from, line, record, ctx, who, now }) {
  const p = punchFrom({ row_id: record.rowId, raw: { ...record.raw, visit: line.visit } });
  if (!p) return;
  const stamp = { updated_by: who, updated_at: now };
  const [visit, item] = [ctx.visits.find((v) => v.id === p.visitId), ctx.items.find((i) => i.id === p.itemId)];
  const job = visit ? visit.job_row_id : line.inPortal?.rowId ?? null;
  if (!visit) must(await from('job_visits').upsert({ id: p.visitId, job_row_id: job, job_label: p.label, visit_on: p.on, visit_time: p.time, who: p.who, call_phone: p.phone, confirmed: p.confirmed, parts_ready: p.partsReady, created_by: who, ...stamp }, { onConflict: 'id', ignoreDuplicates: true }));
  if (!item) must(await from('job_items').upsert({ id: p.itemId, job_row_id: job, visit_id: p.visitId, list: 'punch', text: p.text, created_by: who, ...stamp }, { onConflict: 'id', ignoreDuplicates: true }));
  const set = line.fields.filter((f) => f.set).map((f) => f.set);
  const columns = Object.fromEntries(set.filter((k) => k !== 'text').map((k) => [PUNCH[k][0], p[k]]));
  if (visit && Object.keys(columns).length) must(await from('job_visits').update({ ...columns, ...stamp }).eq('id', visit.id));
  if (item && set.includes('text')) must(await from('job_items').update({ text: p.text, ...stamp }).eq('id', item.id));
}

const MOST = 25; // lines per call

/** read: gives { file, records, comments } of a sheet; the tests pass made-up ones. */
export async function handleSheetCheck(req, res, auth, { tbl, tableMode, canWrite, supabase, read = readNow }) {
  const taking = req.method === 'POST';
  if (!taking && req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (taking && !canWrite()) return res.status(403).json({ error: NOT_ON });
  const sheetKey = String((taking ? req.body?.sheet : req.query?.sheet) ?? '');
  if (!Object.prototype.hasOwnProperty.call(SHEETS, sheetKey)) return res.status(400).json({ error: 'sheet must be one of ' + Object.keys(SHEETS).join(', ') });
  const asked = taking ? req.body?.lines : [];
  if (!Array.isArray(asked) || (taking && (!asked.length || asked.length > MOST || asked.some((l) => typeof l?.id !== 'string' || typeof l?.seen !== 'string')))) return res.status(400).json({ error: `lines: 1 to ${MOST} of { id, seen }` });
  res.setHeader('Cache-Control', 'no-store');
  const who = String(auth.user?.name ?? auth.user?.email ?? 'admin');
  try {
    const [{ file, records, comments, headings = [] }, saved, savedComments, savedHeadings, ctx] = await Promise.all([
      read(sheetKey, tableMode()), savedRows(supabase, tbl, sheetKey), savedRows(supabase, tbl, `${sheetKey}_comments`), savedRows(supabase, tbl, `${sheetKey}_headings`), loadContext(supabase, tbl),
    ]);
    // Without an agreed copy every row would look new, and a sheet that comes back nearly empty was not read right.
    const known = saved.filter((r) => !r.removed_at).length;
    if (!known) return res.status(409).json({ error: 'There is no saved copy of this sheet to compare with' });
    // The punch list is short, and half of it can be done in a day.
    if (!records.length || (records.length < known / 2 && !(sheetKey === 'punch_list' && known <= 30))) return res.status(409).json({ error: `The sheet has ${records.length} rows and the saved copy ${known}. Nothing was compared: check that it is the right sheet` });
    const lines = [...compareSheet(sheetKey, { saved, records, ctx }), ...newHeadings(sheetKey, saved, savedHeadings, headings), ...newComments(savedComments, comments)];
    if (!taking) return res.status(200).json({ sheet: sheetKey, file: file?.name ?? null, modifiedTime: file?.modifiedTime ?? null, rows: records.length, lines });

    const now = new Date().toISOString();
    const taken = [];
    const notTaken = [];
    for (const want of asked) {
      const line = lines.find((l) => l.id === want.id);
      if (!line || line.seen !== want.seen) { notTaken.push({ id: want.id, why: line ? 'It changed in the meantime' : 'It is not on the list any more' }); continue; }
      if (line.kind === 'comment') {
        const c = comments.find((x) => x.rowId === line.id);
        must(await supabase.from(tbl('sheet_rows_raw')).upsert({ sheet_key: `${sheetKey}_comments`, row_id: c.rowId, row_number: c.rowNumber, raw: c.raw, content_hash: c.hash, last_seen_at: now, removed_at: null }, { onConflict: 'sheet_key,row_id' }));
      } else if (line.kind === 'heading') {
        must(await supabase.from(tbl('sheet_rows_raw')).upsert({ sheet_key: `${sheetKey}_headings`, row_id: line.id, row_number: line.rowNumber, raw: { text: line.name }, content_hash: line.seen, last_seen_at: now, removed_at: null }, { onConflict: 'sheet_key,row_id' }));
      } else await takeLine({ supabase, tbl, sheetKey, line, record: records.find((r) => (line.key ? r.raw.key === line.key : r.rowId === line.id)), saved, ctx, who, now });
      taken.push(line.id);
    }
    return res.status(200).json({ sheet: sheetKey, taken, notTaken });
  } catch (e) {
    return res.status(e.status ?? 502).json({ error: String(e.message ?? e) });
  }
}

async function readNow(sheetKey, mode) {
  const file = await findSheet(sheetKey, mode);
  return { file, ...(await readSheet(file, sheetKey)) };
}
