/**
 * What the office keeps in the portal is filed under the sheet row's id, and that id is made from the job's number, or from its
 * name and section while it has none (productionSync.js). So typing the number in, or moving the row, makes a new row and leaves
 * the old one behind. Here the portal's data goes along to the new row, but only when a load shows exactly one row gone and one
 * row new for the same customer and rooms. Anything less clear is left where it is, and the office sees it under "No longer on
 * the sheet" (goneJobs in productionPortal.js).
 *
 * Runs at the end of every load of the production status sheet, and may stop anywhere: what was not moved yet is moved by the
 * next load. A `moved_to` line in dev_job_changes closes a move. dev_job_step_events is a history and is never touched.
 */
import { readAll } from './productionJobs.js';

const plain = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Customer and rooms of a Job Name without its numbers, or null when there is no customer to go by. */
export function sameJobKey(name) {
  const text = String(name ?? '').replace(/#\s*[\d\s/,&-]*/g, ' ').trim().replace(/^\d{3,}[\d\s/,&-]*/, '');
  const at = text.indexOf('(');
  const who = plain(at < 0 ? text : text.slice(0, at));
  return who ? `${who}|${at < 0 ? '' : plain(text.slice(at))}` : null;
}

/** True when the last word on this pair is that the move is finished. moves: the `moved_to` lines, oldest first. */
const finished = (moves, from, to) => moves.findLastIndex((m) => m.job_row_id === from && m.new_value === to)
  > moves.findLastIndex((m) => m.job_row_id === to && m.new_value === from);

/**
 * [{ from, to }] row ids: `from` is gone and `to` is its new row. rawRows need row_id, raw, first_seen_at and last_seen_at; runs
 * are the sheet's dev_sync_runs. A run that did not finish says nothing about what is gone.
 */
export function followPairs(rawRows, runs, moves = []) {
  const all = [...runs].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
  // The run a time belongs to. Two clocks write these times, so a second or two either way is the same moment.
  const runOf = (time) => all.findLastIndex((r) => Date.parse(r.started_at) <= Date.parse(time) + 2000);
  const last = all.findLastIndex((r) => r.finished_at);
  const byKey = new Map();
  for (const r of rawRows) {
    const key = sameJobKey(r.raw.cells?.['Job Name']);
    if (key) byKey.set(key, [...(byKey.get(key) ?? []), { id: r.row_id, first: runOf(r.first_seen_at), seen: runOf(r.last_seen_at) }]);
  }
  // b came in on the first whole load that a was missing from. Rows that were ever on the sheet together are two jobs.
  const follows = (a, b) => b.first > a.seen && !all.slice(a.seen + 1, b.first).some((r) => r.finished_at);
  const out = [];
  for (const rows of byKey.values()) {
    for (const a of rows.filter((r) => r.seen < last)) {
      const next = rows.filter((b) => follows(a, b));
      if (next.length === 1 && rows.filter((x) => follows(x, next[0])).length === 1) out.push({ from: a.id, to: next[0].id, order: next[0].first });
      if (next.length) continue;
      // The change was taken back: the row it came from is on the sheet again.
      const back = rows.find((b) => b.seen > a.seen && moves.some((m) => m.job_row_id === b.id && m.new_value === a.id));
      if (back) out.push({ from: a.id, to: back.id, order: back.seen });
    }
  }
  return out.sort((a, b) => a.order - b.order).map(({ from, to }) => ({ from, to }));
}

const must = ({ data, error }) => { if (error) throw new Error(error.message); return data; };

/**
 * Moves the portal's data of every pair that is not closed yet. Nothing on the new row is replaced: where both have a value, the
 * old one stays where it is. jobs: Map row id -> { job_ref, job_number }. Returns how many rows had something to move.
 */
export async function movePortalData({ supabase, tbl, pairs, moves, jobs, who }) {
  const open = pairs.filter((p) => !finished(moves, p.from, p.to));
  if (!open.length) return 0;
  const all = (name, cols, order = 'id') => readAll(supabase, tbl(name), cols, (q) => q.order(order));
  const [details, orders, visits, items, ticks, links, invoices, captures, live] = await Promise.all([
    all('job_details', 'job_row_id', 'job_row_id'), all('job_orders', 'id, job_row_id, kind'), all('job_visits', 'id, job_row_id'), all('job_items', 'id, job_row_id'),
    readAll(supabase, tbl('job_step_ticks'), 'job_row_id, step', (q) => q.order('job_row_id').order('step')),
    all('job_links', 'id, job_ref, system, external_id, status'), all('job_invoices', 'id, job_ref, invoice_number, is_primary, source, removed_at'),
    all('order_captures', 'id, job_ref'),
    readAll(supabase, tbl('production_jobs'), 'source_row_id, job_ref', (q) => q.is('removed_at', null).order('source_row_id')),
  ]);
  const from = (name) => supabase.from(tbl(name));
  const set = async (name, rows, values) => {
    if (!rows.length) return;
    must(await from(name).update(values).in('id', rows.map((r) => r.id)));
    rows.forEach((r) => Object.assign(r, values)); // the next pair may carry it on
  };
  let moved = 0;
  const closed = [];
  for (const { from: a, to: b } of open) {
    const of = (list, id) => list.filter((r) => r.job_row_id === id);
    const [oldJob, newJob] = [jobs.get(a), jobs.get(b)];
    if (!oldJob || !newJob) continue;
    const taken = new Set(of(orders, b).map((o) => o.kind));
    const freeOrders = of(orders, a).filter((o) => !taken.has(o.kind));
    const freeDetails = of(details, b).length ? [] : of(details, a);
    const [myVisits, myItems, myTicks] = [of(visits, a), of(items, a), of(ticks, a)];
    // What is filed under the job's number or label follows too, unless another job still goes by it.
    const refs = oldJob.job_ref !== newJob.job_ref && !live.some((j) => j.job_ref === oldJob.job_ref && j.source_row_id !== a);
    const at = (list, ref) => (refs ? list.filter((r) => r.job_ref === ref) : []);
    const newLinks = at(links, newJob.job_ref);
    const myLinks = at(links, oldJob.job_ref).filter((l) => !newLinks.some((n) => n.system === l.system && (n.external_id === l.external_id || (n.status === 'confirmed' && l.status === 'confirmed'))));
    const myInvoices = at(invoices, oldJob.job_ref).filter((i) => !i.removed_at);
    const myCaptures = at(captures, oldJob.job_ref);
    const parts = [[freeDetails, 'details'], [freeOrders, 'orders'], [myVisits, 'visits'], [myItems, 'items'], [myTicks, 'ticks'], [myLinks, 'links'], [myInvoices, 'invoices'], [myCaptures, 'photos']]
      .filter(([list]) => list.length).map(([list, name]) => `${list.length} ${name}`);
    if (parts.length) {
      moved += 1;
      must(await from('job_changes').insert([{ job_row_id: b, field: 'moved_from', old_value: a, new_value: parts.join(', '), by_name: who }]));
      if (freeDetails.length) { must(await from('job_details').update({ job_row_id: b }).eq('job_row_id', a)); freeDetails[0].job_row_id = b; }
      await set('job_orders', freeOrders, { job_row_id: b });
      await set('job_visits', myVisits, { job_row_id: b });
      await set('job_items', myItems, { job_row_id: b });
      if (myTicks.length) {
        const there = new Set(of(ticks, b).map((t) => t.step));
        const free = myTicks.filter((t) => !there.has(t.step));
        if (free.length) must(await from('job_step_ticks').update({ job_row_id: b, job_ref: newJob.job_ref }).eq('job_row_id', a).in('step', free.map((t) => t.step)));
        // Ticked on both: the newer row's tick counts. Every tap is still in dev_job_step_events.
        if (free.length < myTicks.length) must(await from('job_step_ticks').delete().eq('job_row_id', a));
        myTicks.forEach((t) => { t.job_row_id = free.includes(t) ? b : null; });
      }
      await set('job_links', myLinks, { job_ref: newJob.job_ref });
      // The parts first: a photo still under the old label is what brings the next load back to them.
      if (myCaptures.length) must(await from('hardware_parts').update({ job_ref: newJob.job_ref }).in('order_source_row_id', myCaptures.map((c) => c.id)));
      await set('order_captures', myCaptures, { job_ref: newJob.job_ref });
      await moveInvoices({ from, invoices, mine: myInvoices, oldJob, newJob, who });
    }
    closed.push({ job_row_id: a, field: 'moved_to', old_value: null, new_value: b, by_name: who });
    if (parts.length) must(await from('job_changes').insert([closed.pop()]));
  }
  if (closed.length) must(await from('job_changes').insert(closed));
  return moved;
}

/** The job's list of invoices goes along. The number the sheet gave it becomes the one the sheet gives it now. */
async function moveInvoices({ from, invoices, mine, oldJob, newJob, who }) {
  if (!mine.length) return;
  const own = newJob.job_number ? String(newJob.job_number) : null;
  const there = () => invoices.filter((i) => i.job_ref === newJob.job_ref);
  const free = own && !invoices.some((i) => String(i.invoice_number) === own && (!i.removed_at || i.job_ref === newJob.job_ref));
  const renumber = free ? mine.find((i) => i.source === 'sheet' && String(i.invoice_number) === String(oldJob.job_number)) : null;
  if (free && !renumber) { // first, so that stopping after it leaves the others to be found again
    const row = { job_ref: newJob.job_ref, invoice_number: own, is_primary: ![...mine, ...there()].some((i) => i.is_primary && !i.removed_at), source: 'sheet', added_by: who };
    must(await from('job_invoices').insert(row));
    invoices.push({ ...row, removed_at: null });
  }
  for (const i of mine) {
    const number = i === renumber ? own : String(i.invoice_number);
    if (there().some((x) => String(x.invoice_number) === number)) continue;
    const next = { job_ref: newJob.job_ref, invoice_number: number, is_primary: i.is_primary === true && !there().some((x) => x.is_primary && !x.removed_at) };
    must(await from('job_invoices').update(next).eq('id', i.id));
    Object.assign(i, next);
  }
}
