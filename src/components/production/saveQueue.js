import { applyItem } from './shopStages.js';
import { goingBack } from './jobRules.js';

// The saves of the office's job screens, without React, so that scripts/test-production-portal.mjs can check them.

/**
 * One save at a time, in order. For each thing (job.key) only the newest change counts: it is in `unsaved` from the moment it is
 * made until it is saved, and an older one that fails late never comes back. state: { pending, unsaved: [{ ...job, failed, error }], saved, resets }.
 * job: { key, label, changes, rowId, visitId, who, run, clears }. clears(entry): what is no longer needed once this is saved.
 */
export function createQueue() {
  let state = { pending: 0, unsaved: [], saved: false, resets: 0 };
  let chain = Promise.resolve();
  let count = 0;
  let owner;
  const listeners = new Set();
  const set = (patch) => { state = { ...state, ...patch }; listeners.forEach((l) => l(state)); };

  function save(job) {
    count += 1;
    const entry = { ...job, failed: false, error: null };
    set({ pending: state.pending + 1, unsaved: [...state.unsaved.filter((u) => u.key !== job.key), entry] });
    const turn = chain.then(async () => {
      let error = null;
      try { await job.run(); } catch (e) { error = e.message || 'Not saved'; }
      set(error
        ? { pending: state.pending - 1, unsaved: state.unsaved.map((u) => (u === entry ? { ...entry, failed: true, error } : u)) }
        : { pending: state.pending - 1, saved: true, unsaved: state.unsaved.filter((u) => u !== entry && !job.clears?.(u)) });
      return !error;
    });
    chain = turn;
    return turn;
  }

  return {
    save,
    get: () => state,
    /** Calls listener now and after every change. Returns how to stop. */
    subscribe: (listener) => { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    count: () => count,
    idle: () => chain,
    retry: () => state.unsaved.filter((u) => u.failed).forEach(save),
    /** Gives up on what failed: the fields go back to what is saved. */
    dismiss: () => set({ unsaved: state.unsaved.filter((u) => !u.failed), saved: false, resets: state.resets + 1 }),
    /** Someone else signed in: what the one before could not save is not theirs. */
    forUser: (user) => { if (owner !== undefined && owner !== user) set({ unsaved: [], saved: false, resets: state.resets + 1 }); owner = user; },
  };
}

/** What a field shows until it is saved, or undefined when nothing is waiting. */
export const waitingValue = (entry) => (entry ? Object.values(entry.changes ?? {})[0] ?? '' : undefined);

// A visit can go to a job, or back, while something on it is not saved yet. So an answer is put where the visit is now.
const put = (list, row) => (list.some((x) => x.id === row.id) ? list.map((x) => (x.id === row.id ? { ...x, ...row } : x)) : [...list, row]);
const withVisits = (job, visits) => ({ ...job, visits, visit: goingBack(visits) });
const has = (list, id) => (list ?? []).some((x) => x.id === id);
const onJobs = (data, test, fn) => ({ ...data, jobs: data.jobs.map((j) => (test(j) ? fn(j) : j)) });

/** data with a saved visit in it. rowId: the job a new one was made on, or null. */
export function placeVisit(data, visit, rowId) {
  const loose = data.looseVisits ?? [];
  if (has(loose, visit.id)) return { ...data, looseVisits: put(loose, visit) };
  const at = data.jobs.find((j) => has(j.visits, visit.id))?.rowId ?? rowId;
  if (!at) return { ...data, looseVisits: [...loose, { ...visit, items: [] }] };
  return onJobs(data, (j) => j.rowId === at, (j) => withVisits(j, put(j.visits ?? [], visit)));
}

export function dropVisit(data, id) {
  return { ...onJobs(data, (j) => has(j.visits, id), (j) => withVisits(j, j.visits.filter((v) => v.id !== id))), looseVisits: (data.looseVisits ?? []).filter((v) => v.id !== id) };
}

/** data with a saved line of a punch list in it. place: { rowId } or { visitId }, where a new one was written. */
export function placeItem(data, item, { rowId, visitId }) {
  const loose = data.looseVisits ?? [];
  const on = loose.find((v) => has(v.items, item.id)) ?? (data.jobs.some((j) => has(j.punch, item.id)) ? null : loose.find((v) => v.id === visitId));
  if (on) return { ...data, looseVisits: loose.map((v) => (v === on ? { ...v, items: put(v.items ?? [], item) } : v)) };
  const at = data.jobs.find((j) => has(j.punch, item.id))?.rowId ?? data.jobs.find((j) => visitId && has(j.visits, visitId))?.rowId ?? rowId;
  return onJobs(data, (j) => at && j.rowId === at, (j) => (has(j.punch, item.id) ? applyItem(j, item) : { ...j, punch: [...(j.punch ?? []), item] }));
}

export function dropItem(data, id) {
  return {
    ...onJobs(data, (j) => has(j.punch, id), (j) => ({ ...j, punch: j.punch.filter((i) => i.id !== id) })),
    looseVisits: (data.looseVisits ?? []).map((v) => (has(v.items, id) ? { ...v, items: v.items.filter((i) => i.id !== id) } : v)),
  };
}

/** The customer a change belongs to: where its visit is now, else its job, else the name it was made with. */
export function whoseChange(data, { rowId, visitId, who }, nameOfJob) {
  const loose = visitId && data?.looseVisits?.find((v) => v.id === visitId);
  if (loose) return loose.label;
  const job = data?.jobs.find((j) => (visitId && has(j.visits, visitId))) ?? data?.jobs.find((j) => rowId && j.rowId === rowId);
  return job ? nameOfJob(job) : who;
}
