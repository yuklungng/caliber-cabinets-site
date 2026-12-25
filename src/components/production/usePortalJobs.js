import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { applyItem, applyOrder } from './shopStages.js';
import { goingBack } from './jobRules.js';
import { authHeaders } from './captureLib.js';

// Saving for the office's job screens (api/_lib/productionPortal.js). Every field saves itself when it is changed. What could
// not be saved is kept here, above the pages, so it still shows after someone has gone back to the list.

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
  if (!r.ok) throw new Error(d.error || `Status ${r.status}`);
  return d;
}

/** A new id made here, so that saving the same new line twice cannot add it twice. */
export const newId = () => globalThis.crypto.randomUUID();

/** The name of each save. A newer save of the same thing replaces a failed one, and a field finds its own failed value by it. */
export const saveKeys = {
  details: (rowId, field) => `${rowId}.${field}`,
  order: (rowId, kind, field) => `${rowId}.${kind}.${field}`,
  visit: (id, field) => `visit ${id}.${field}`,
};
/** The saves that failed (saver.failed), for the fields. */
export const Unsaved = createContext([]);

/** One save at a time, in order. state: { pending, failed: [{ key, label, rowId, visitId, who, error, run }], saved, resets }. */
function useSaver() {
  const [state, setState] = useState({ pending: 0, failed: [], saved: false, resets: 0 });
  const chain = useRef(Promise.resolve());
  const count = useRef(0);

  const save = useCallback((job) => {
    count.current += 1;
    // A newer value for the same field takes the place of one that failed.
    setState((s) => ({ ...s, pending: s.pending + 1, failed: s.failed.filter((f) => f.key !== job.key) }));
    const turn = chain.current.then(async () => {
      try {
        await job.run();
        setState((s) => ({ ...s, pending: s.pending - 1, saved: true }));
        return true;
      } catch (e) {
        setState((s) => ({ ...s, pending: s.pending - 1, failed: [...s.failed.filter((f) => f.key !== job.key), { ...job, error: e.message }] }));
        return false;
      }
    });
    chain.current = turn;
    return turn;
  }, []);

  const risky = state.pending > 0 || state.failed.length > 0;
  useEffect(() => {
    if (!risky) return undefined;
    const ask = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [risky]);

  return {
    ...state, save, count,
    idle: useCallback(() => chain.current, []),
    retry: () => state.failed.forEach(save),
    // Gives up on what failed: the fields go back to what is saved.
    dismiss: () => setState((s) => ({ ...s, failed: [], saved: false, resets: s.resets + 1 })),
  };
}

const put = (list, row) => (list.some((x) => x.id === row.id) ? list.map((x) => (x.id === row.id ? { ...x, ...row } : x)) : [...list, row]);

/** data / setData: the answer of the jobs action. reload: reads it again. */
export default function usePortalJobs({ setData, reload, enabled }) {
  const saver = useSaver();
  const { save } = saver;
  const [ready, setReady] = useState({ deals: null, error: '' });
  const [starting, setStarting] = useState(null); // the deal being put in the shop

  const loadReady = useCallback(async () => {
    try { const d = await portalCall('ready'); setReady({ deals: d.deals, error: '' }); } catch (e) { setReady((r) => ({ ...r, error: e.message })); }
  }, []);
  useEffect(() => {
    if (!enabled) return undefined;
    const t = setTimeout(loadReady, 0);
    return () => clearTimeout(t);
  }, [enabled, loadReady]);

  const ops = useMemo(() => {
    const onJob = (rowId, fn) => setData((d) => ({ ...d, jobs: d.jobs.map((j) => (j.rowId === rowId ? fn(j) : j)) }));
    const onLoose = (fn) => setData((d) => ({ ...d, looseVisits: fn(d.looseVisits ?? []) }));
    const visitsOf = (rowId, fn) => (rowId ? onJob(rowId, (j) => { const visits = fn(j.visits); return { ...j, visits, visit: goingBack(visits) }; }) : onLoose(fn));
    const itemsOf = ({ rowId, visitId }, fn) => (rowId ? onJob(rowId, (j) => ({ ...j, punch: fn(j.punch) }))
      : onLoose((l) => l.map((v) => (v.id === visitId ? { ...v, items: fn(v.items) } : v))));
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
      order: (job, kind, changes, label) => save({
        key: saveKeys.order(job.rowId, kind, Object.keys(changes).join()), changes, label, rowId: job.rowId,
        run: async () => { const d = await portalCall('order-save', { rowId: job.rowId, kind, changes }); onJob(job.rowId, (j) => applyOrder(j, d.order)); },
      }),
      visit: ({ rowId = null, jobLabel = null, id = newId(), changes = {}, label = 'Return visit' }) => save({
        key: saveKeys.visit(id, Object.keys(changes).join()), changes, label, rowId, visitId: id, ...(jobLabel ? { who: jobLabel } : {}),
        run: async () => {
          const d = await portalCall('visit-save', { id, ...(rowId ? { rowId } : {}), ...(jobLabel ? { jobLabel } : {}), changes });
          visitsOf(rowId, (l) => put(l, rowId || l.some((v) => v.id === id) ? d.visit : { ...d.visit, items: [] }));
        },
      }),
      // The visit and its own list go to the job, or back to the visits without a job; what was added to the job itself stays there.
      tie: (visit, rowId, tied) => save({
        key: `visit ${visit.id}.job`, label: visit.label,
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
      removeVisit: (rowId, id) => save({ key: `visit ${id}`, label: 'Return visit', rowId, visitId: id, run: async () => { await portalCall('visit-save', { id, remove: true }); visitsOf(rowId, (l) => l.filter((v) => v.id !== id)); } }),
      item: ({ rowId = null, visitId = null, id = newId(), text }) => save({
        key: `item ${id}`, label: text, rowId, visitId,
        run: async () => { const d = await portalCall('item-save', { id, ...(rowId ? { rowId } : { visitId }), text }); itemsOf({ rowId, visitId }, (l) => put(l, d.item)); },
      }),
      tick: (place, item, done) => save({
        key: `tick ${item.id}`, label: item.text, ...place,
        run: async () => { const d = await portalCall('item-tick', { id: item.id, done }); if (place.rowId) onJob(place.rowId, (j) => applyItem(j, d.item)); else itemsOf(place, (l) => put(l, d.item)); },
      }),
      removeItem: (place, item) => save({ key: `item ${item.id}`, label: item.text, ...place, run: async () => { await portalCall('item-save', { id: item.id, remove: true }); itemsOf(place, (l) => l.filter((i) => i.id !== item.id)); } }),
    };
  }, [save, setData]);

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

  /** "It is this job": links the deal to a job that is already here. */
  async function same(deal) {
    if (starting) return;
    setStarting(deal.dealId);
    try {
      await portalCall('link-decide', { jobRef: deal.maybe.jobRef, dealId: deal.dealId, room: null, decision: 'confirm', basis: 'manual' });
      await Promise.all([reload(), loadReady()]);
    } catch (e) { setReady((r) => ({ ...r, error: `The deal was not linked: ${e.message}` })); } finally { setStarting(null); }
  }

  // A save whose answer was lost may have reached the database, so giving up on it means asking what is saved now.
  const dismiss = () => { saver.dismiss(); reload(); };

  return { saver: { ...saver, dismiss }, ops, ready, loadReady, starting, start, same, punchImport: (commit) => portalCall('punch-import', commit ? {} : undefined) };
}
