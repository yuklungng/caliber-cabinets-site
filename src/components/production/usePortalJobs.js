import { createContext, useCallback, useEffect, useMemo, useState } from 'react';
import { applyOrder } from './shopStages.js';
import { goingBack, withOwnDay } from './jobRules.js';
import { authHeaders } from './captureLib.js';
import { unsavedWork } from '../../lib/unsavedWork.js';
import { createAddForm } from './addJobForm.js';
import { createQueue, dropItem, dropVisit, placeItem, placeTick, placeVisit } from './saveQueue.js';

// Saving for the office's job screens (api/_lib/productionPortal.js). Every field saves itself when it is changed. What could
// not be saved is kept outside the pages (saveQueue.js), so it is still there after going back to the list, or to another part
// of the admin panel and back.

const API = '/api/admin-settings?resource=production&action=';
const TIMEOUT_MS = 20_000;

async function portalCall(action, body) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), TIMEOUT_MS);
  let r;
  try {
    r = await fetch(API + action, { signal: c.signal, headers: { ...authHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  } catch { throw new Error('No connection'); } finally { clearTimeout(t); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || `Status ${r.status}`), { status: r.status, job: d.job, jobs: d.jobs, deal: d.deal, gone: d.gone, open: d.open });
  return d;
}

/** A new id made here, so that saving the same new line twice cannot add it twice. */
export const newId = () => globalThis.crypto.randomUUID();

/** The name of each save. A newer save of the same thing replaces a failed one, and a field finds its own failed value by it. */
export const saveKeys = {
  details: (rowId, field) => `${rowId}.${field}`,
  day: (rowId, field) => `${rowId}.day.${field}`,
  order: (rowId, kind, field) => `${rowId}.${kind}.${field}`,
  visit: (id, field) => `visit ${id}.${field}`,
  tick: (id) => `tick ${id}`,
};
/** The state of the queue, for the fields and ticks: what is not saved yet, and what was given up on. */
export const Unsaved = createContext({ unsaved: [], undone: [], resets: 0 });

export const signedIn = () => sessionStorage.getItem('admin_user');
const queue = createQueue(signedIn);
// Closing the page would lose what is not saved, also from another part of the admin panel.
globalThis.addEventListener?.('beforeunload', (e) => { if (unsavedWork.any || unsavedWork.drafts) { e.preventDefault(); e.returnValue = ''; } });
queue.subscribe(({ unsaved }) => { unsavedWork.any = unsaved.length > 0; });
const { save } = queue;
export const { wanted } = queue;
// The page that is open now. A save can finish, or be tried again, after the page it was made on was closed.
const screen = { set: null, refresh: null };
const setData = (fn) => screen.set?.((d) => (d ? fn(d) : d));

// "Add a job" is kept here too, for the same reason.
export const addForm = createAddForm({
  user: signedIn, newId,
  send: async (job) => {
    let answer;
    try { answer = { rowId: (await portalCall('job-add', job)).rowId }; } catch (e) {
      const lost = !e.status || e.status >= 500; // it may have been added all the same
      if (!lost && !e.job && !e.jobs) return { error: e.message, deal: e.deal, gone: e.gone };
      answer = { error: e.message, job: e.job, jobs: e.jobs, lost };
    }
    await screen.refresh?.();
    return answer;
  },
});
let isDraft = false;
addForm.subscribe(() => { if (addForm.typed() !== isDraft) { isDraft = !isDraft; unsavedWork.drafts += isDraft ? 1 : -1; } });

export function useAddForm() {
  const [state, setState] = useState(addForm.get);
  useEffect(() => { addForm.forUser(); return addForm.subscribe(setState); }, []);
  return state;
}

function useSaver() {
  const [state, setState] = useState(queue.get);
  useEffect(() => { queue.forUser(); return queue.subscribe(setState); }, []);
  const failed = useMemo(() => state.unsaved.filter((u) => u.failed), [state.unsaved]);
  return { ...state, failed, save, count: queue.count, idle: queue.idle, retry: queue.retry, dismiss: queue.dismiss, drop: queue.drop };
}

/** data / setData: the answer of the jobs action. reload: reads it again. */
export default function usePortalJobs({ setData: setHere, reload, enabled }) {
  const saver = useSaver();
  useEffect(() => { screen.set = setHere; return () => { if (screen.set === setHere) screen.set = null; }; }, [setHere]);
  const [ready, setReady] = useState({ deals: null, error: '' });
  const [starting, setStarting] = useState(null); // the deal being put in the shop

  const loadReady = useCallback(async () => {
    try { const d = await portalCall('ready'); setReady({ deals: d.deals, error: '' }); } catch (e) { setReady((r) => ({ ...r, error: e.message })); }
  }, []);
  useEffect(() => {
    const refresh = () => Promise.all([reload(), loadReady()]);
    screen.refresh = refresh;
    return () => { if (screen.refresh === refresh) screen.refresh = null; };
  });
  useEffect(() => {
    if (!enabled) return undefined;
    const t = setTimeout(loadReady, 0);
    return () => clearTimeout(t);
  }, [enabled, loadReady]);

  const ops = useMemo(() => {
    const onJob = (rowId, fn) => setData((d) => ({ ...d, jobs: d.jobs.map((j) => (j.rowId === rowId ? fn(j) : j)) }));
    return {
      details: (job, changes, label) => save({
        key: saveKeys.details(job.rowId, Object.keys(changes).join()), changes, label, rowId: job.rowId,
        run: async () => {
          await portalCall('job-details', { rowId: job.rowId, changes });
          const patch = Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v === '' ? null : v]));
          onJob(job.rowId, (j) => {
            const next = { ...j, ...patch, ...(patch.stage ? { inShop: patch.stage === 'shop' } : {}) };
            return { ...next, contact: [next.contactName, next.contactPhone].filter(Boolean).join(' ') || null };
          });
        },
      }),
      // Delivery or install day of a job typed in by hand, while it has no deal.
      // A new delivery day takes "Customer confirmed" away (the answer says so); confirmed: true brings it back, for "Undo".
      day: (job, field, value, label, confirmed) => save({
        key: saveKeys.day(job.rowId, field), changes: { [field]: value }, label, rowId: job.rowId,
        run: async () => {
          const d = await portalCall('job-days', { rowId: job.rowId, changes: { [field]: value, ...(confirmed ? { confirmed } : {}) } });
          onJob(job.rowId, (j) => ({ ...withOwnDay(j, { [field]: value }), ...(d.confirmed === undefined ? {} : { confirmed: d.confirmed }) }));
        },
      }),
      order: (job, kind, changes, label) => save({
        key: saveKeys.order(job.rowId, kind, Object.keys(changes).join()), changes, label, rowId: job.rowId,
        run: async () => { const d = await portalCall('order-save', { rowId: job.rowId, kind, changes }); onJob(job.rowId, (j) => applyOrder(j, d.order)); },
      }),
      visit: ({ rowId = null, jobLabel = null, id = newId(), changes = {}, label = 'Return visit' }) => save({
        key: saveKeys.visit(id, Object.keys(changes)[0] ?? ''), changes, label, rowId, visitId: id, add: !Object.keys(changes).length, ...(jobLabel ? { who: jobLabel } : {}),
        run: async () => {
          const d = await portalCall('visit-save', { id, ...(rowId ? { rowId } : {}), ...(jobLabel ? { jobLabel } : {}), changes });
          setData((all) => placeVisit(all, d.visit, rowId));
        },
      }),
      // The visit and its own list go to the job, or back to the visits without a job; what was added to the job itself stays there.
      tie: (visit, rowId, tied) => save({
        key: `visit ${visit.id}.job`, label: visit.label, to: rowId,
        run: async () => {
          const d = await portalCall('visit-job', { id: visit.id, rowId, tied });
          setData((all) => {
            const off = (all.looseVisits ?? []).filter((v) => v.id !== visit.id);
            return {
              ...all, looseVisits: tied ? off : [...off, { ...d.visit, items: d.items }],
              jobs: all.jobs.map((j) => {
                if (j.rowId !== rowId) return j;
                const visits = [...j.visits.filter((v) => v.id !== visit.id), ...(tied ? [d.visit] : [])];
                return { ...j, visits, visit: goingBack(visits), punch: [...j.punch.filter((i) => i.visitId !== visit.id), ...(tied ? d.items : [])] };
              }),
            };
          });
        },
      }),
      removeVisit: (rowId, id) => save({
        key: `visit ${id}`, label: 'Return visit', rowId, visitId: id, clears: (u) => u.visitId === id || u.key.startsWith(`visit ${id}`),
        run: async () => { await portalCall('visit-save', { id, remove: true }); setData((all) => dropVisit(all, id)); },
      }),
      item: ({ rowId = null, visitId = null, id = newId(), text }) => save({
        key: `item ${id}`, label: text, rowId, visitId, add: true,
        run: async () => { const d = await portalCall('item-save', { id, ...(rowId ? { rowId } : { visitId }), text }); setData((all) => placeItem(all, d.item, { rowId, visitId })); },
      }),
      tick: (place, item, done) => save({
        key: saveKeys.tick(item.id), changes: { done }, label: item.text, ...place,
        run: async () => { const d = await portalCall('item-tick', { id: item.id, done }); setData((all) => placeTick(all, d, place)); },
      }),
      removeItem: (place, item) => save({
        key: `item ${item.id}`, label: item.text, ...place, clears: (u) => u.key === saveKeys.tick(item.id),
        run: async () => { await portalCall('item-save', { id: item.id, remove: true }); setData((all) => dropItem(all, item.id)); },
      }),
    };
  }, []);

  /** Puts a deal in the shop. Resolves to the new job's rowId, or null when it could not (the reason is in `ready.error`). */
  async function start(deal) {
    if (starting) return null;
    setStarting(deal.dealId);
    try {
      const { rowId } = await portalCall('job-start', { dealId: deal.dealId });
      await reload();
      setReady((r) => ({ deals: r.deals?.filter((d) => d.dealId !== deal.dealId) ?? null, error: '' }));
      return rowId;
    } catch (e) { setReady((r) => ({ ...r, error: `${deal.name} was not put in the shop: ${e.message}` })); return null; } finally { setStarting(null); }
  }

  /** Takes a job typed in by hand off again. seen: what the person was told is still open. Resolves to null, or { error, open }. */
  async function takeOff({ rowId, visits = [] }, seen) {
    const visitIds = visits.map((v) => v.id);
    await saver.idle();
    try { await portalCall('job-remove', { rowId, seen }); } catch (e) { return { error: e.message, open: e.open }; }
    saver.drop([rowId, ...visitIds]);
    setData((d) => ({ ...d, jobs: d.jobs.filter((j) => j.rowId !== rowId) }));
    reload();
    loadReady(); // the preview's test lead waits there again
    return null;
  }

  /** "It is this job": links the deal to a job that is already here. */
  async function same(deal, job) {
    if (starting) return;
    setStarting(deal.dealId);
    try {
      await portalCall('link-decide', { jobRef: job.jobRef, dealId: deal.dealId, room: null, decision: 'confirm', basis: 'manual' });
      await Promise.all([reload(), loadReady()]);
    } catch (e) { setReady((r) => ({ ...r, error: `The deal was not linked: ${e.message}` })); } finally { setStarting(null); }
  }

  // A save whose answer was lost may have reached the database, so giving up on it means asking what is saved now.
  const dismiss = () => { saver.dismiss(); reload(); };

  return { saver: { ...saver, dismiss }, ops, ready, loadReady, starting, start, same, takeOff, reload, punchImport: (commit) => portalCall('punch-import', commit ? {} : undefined) };
}
