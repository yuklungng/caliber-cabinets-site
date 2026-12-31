import { applyItem } from './shopStages.js';
import { applyVisits, goingBack } from './jobRules.js';

// The saves of the office's job screens, without React, so that scripts/test-production-portal.mjs can check them.

/**
 * One save at a time, in order. For each thing (job.key) only the newest change counts: it is in `unsaved` from the moment it is
 * made until it is saved, and an older one that fails late never comes back. state: { pending, unsaved: [{ ...job, failed, error }], saved, undone, resets }.
 * undone: the keys given up on last, resets: how often that was done.
 * job: { key, label, changes, rowId, visitId, who, add, run, clears }. add: a new line or visit. clears(entry): what is no longer
 * needed once this is saved. to: the job a visit is put on. user(): who is signed in; a change is only ever sent for the person who made it.
 */
export function createQueue(user = () => null) {
  let state = { pending: 0, unsaved: [], saved: false, undone: [], resets: 0 };
  let chain = Promise.resolve();
  let count = 0;
  const gone = new Set(); // jobs that were taken off, with their visits
  const isGone = (u) => [u.rowId, u.visitId, u.to].some((id) => gone.has(id));
  const listeners = new Set();
  const set = (patch) => { state = { ...state, ...patch }; listeners.forEach((l) => l(state)); };

  function save(job) {
    if (isGone(job)) return Promise.resolve(true);
    count += 1;
    const entry = { ...job, failed: false, error: null, by: user() };
    set({ pending: state.pending + 1, unsaved: [...state.unsaved.filter((u) => u.key !== job.key), entry] });
    const turn = chain.then(async () => {
      if (user() !== entry.by || isGone(entry)) { set({ pending: state.pending - 1, unsaved: state.unsaved.filter((u) => u !== entry) }); return false; }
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
    dismiss: () => set({ unsaved: state.unsaved.filter((u) => !u.failed), undone: state.unsaved.filter((u) => u.failed).map((u) => u.key), saved: false, resets: state.resets + 1 }),
    /** A job was taken off: what was still to be saved on it, or is sent later, is not wanted any more. ids: the job and its visits. */
    drop: (ids) => { ids.forEach((id) => gone.add(id)); set({ unsaved: state.unsaved.filter((u) => !isGone(u)) }); },
    /** Whether what is typed in a field may still be sent: not after "Undo" was for it (resets: as the field last saw it), nor for someone else. */
    wanted: (key, resets, by) => user() === by && (state.resets === resets || !state.undone.includes(key)),
    /** Someone else signed in: what the one before could not save is not theirs. */
    forUser: () => { if (state.unsaved.some((u) => u.by !== user())) set({ unsaved: state.unsaved.filter((u) => u.by === user()), saved: false }); },
  };
}

/** What a field shows until it is saved, or undefined when nothing is waiting. */
export const waitingValue = (entry) => (entry ? Object.values(entry.changes ?? {})[0] ?? '' : undefined);

/**
 * A typed day as it is saved, or null when the year cannot be right. "27" for the year arrives here as 0027.
 * The years are the ones the server takes (cleanDay in api/_lib/productionPortal.js).
 */
export function typedDay(value) {
  const m = /^(\d{4})(-\d{2}-\d{2})$/.exec(value ?? '');
  const year = m && (Number(m[1]) < 100 ? 2000 + Number(m[1]) : Number(m[1]));
  return year >= 2020 && year <= 2040 ? `${year}${m[2]}` : null;
}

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

/** data with a ticked line in it, and the visits as that tick left them: the last one closes a visit. */
export function placeTick(data, { item, visits = [] }, place) {
  const next = placeItem(data, item, place);
  return {
    ...next, jobs: next.jobs.map((j) => ((j.visits ?? []).some((v) => has(visits, v.id)) ? applyVisits(j, visits) : j)),
    looseVisits: (next.looseVisits ?? []).map((v) => ({ ...v, ...visits.find((x) => x.id === v.id) })),
  };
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
