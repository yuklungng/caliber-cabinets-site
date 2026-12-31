// Pure rules for the office's job screens: which jobs are current work, and what each one is still missing. Read-only.
import { activeJobs, byInstallDate, jobStations, openPunch, orderLines, orderState } from './shopStages.js';

export const ORDER_LABELS = { materials: 'Materials', hardware: 'Hardware', doors: 'Doors, drawer boxes, fronts' };

/** A deal's customer. HubSpot deal names start with the form they came from ("Design Consultation – …"). */
export const shortDealName = (name) => String(name ?? '').replace(/^(Design Consultation|Trade Estimate|Estimate Request)\s*[–-]\s*/i, '').trim();

/** A job's label as people read it: the made-up one of a job without a number says nothing to them. */
export const refText = (ref) => (/^P-/.test(ref ?? '') ? 'No number' : String(ref ?? ''));

// Job names on the sheet come as "# 111 / 112 First Last ( Kitchen / Bath )", with the number or the closing bracket often
// missing. Split for display only: people look for the customer, then the rooms; the number is small print.
// The portal's own jobs are always "# 7001 / 7002 - Name ( Rooms )", and there the name may start with a number ("12 Oaks").
export function nameParts(job) {
  const raw = String(job.name || refText(job.jobRef)).replace(/\s+/g, ' ').trim();
  if (job.origin === 'portal' && job.name) {
    const [, number = '', rest] = /^(?:# ?(\d[\d /]*) - )?(.*)$/.exec(raw);
    const at = rest.indexOf('(');
    return { who: (at < 0 ? rest : rest.slice(0, at)).trim() || raw, rooms: at < 0 ? '' : rest.slice(at + 1).replace(/\)\s*$/, '').trim(), number: number.trim() || (job.primaryInvoice ?? '') };
  }
  const num = /^(?:#\s*[\d\s/,&-]*|\d{3,}[\d\s/,&-]*)/.exec(raw)?.[0] ?? '';
  const rest = raw.slice(num.length).replace(/^[\s–—-]+/, '');
  const at = rest.indexOf('(');
  const who = (at < 0 ? rest : rest.slice(0, at)).trim();
  if (!who) return { who: raw, rooms: '', number: '' };
  const own = num.replace(/[\s/,&-]+$/, '').replace(/^#\s*/, '');
  return { who, rooms: at < 0 ? '' : rest.slice(at + 1).replace(/\)\s*$/, '').trim(), number: own || (job.primaryInvoice ?? '') }; // one given later is not in the name
}

/** "Tue, Jan 12" */
export const showDay = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }); };

/** The visit the job's dates are on: the first one not completed. */
export const openInstall = (job) => (job.installs ?? []).find((e) => !e.completed) ?? null;

/** Typed in by hand and without a deal: its days are set on its own page, and it can be taken off again. */
export const isByHand = (job) => job.origin === 'portal' && !job.dealId && job.hasDeal === false;

/** The job with a day set on its own page ({ deliveryOn } or { installOn }), as the server will give it. */
export function withOwnDay(job, change) {
  const open = openInstall(job);
  const blank = { details: null, address: job.address ?? null, contact: job.contact ?? null, confirmed: job.confirmed === true, completed: false };
  const days = open?.own ? open : { deliveryOn: null, installOn: null };
  const next = { ...(open ?? blank), deliveryOn: days.deliveryOn, installOn: days.installOn, deliveryText: null, installText: null, own: true, ...change };
  return { ...job, installs: open ? job.installs.map((e) => (e === open ? next : e)) : [...(job.installs ?? []), next] };
}

export const isInstalled = (job) => {
  const out = jobStations(job).stations.at(-1);
  return out.state === 'done' || out.steps.some((s) => s.name === 'Installed' && s.done);
};

/** The station a job is at, as its key and label; null when it is finished. */
export const stationOf = (job) => { const { current, stations } = jobStations(job); return current && { key: current, label: stations.find((s) => s.key === current).label }; };

// A phone number, not a house number.
const PHONE = /^\+?1?[\s.-]*\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}\b/;
/** The label of a visit with no job, "Name, address", in its two parts. Without a number in it, there is no address. */
function labelParts(label) {
  const text = String(label ?? '').replace(/\s+/g, ' ').trim();
  const at = /^(.*?),\s*(\d.*)$/.exec(text) ?? /^(.*?),\s*(.*\d.*)$/.exec(text);
  return at && !PHONE.test(at[2]) ? { name: at[1], address: at[2] } : { name: at ? at[1] : text, address: null };
}
export const addressOf = (label) => labelParts(label).address;

/** Where someone goes back to next: the first open visit's day and time, and an address one of the open visits has. */
export const goingBack = (visits) => {
  const open = (visits ?? []).filter((v) => !v.done).sort((a, b) => (a.on ?? '9999').localeCompare(b.on ?? '9999'));
  return open.length ? { on: open[0].on, time: open[0].time, address: open.map((v) => v.address).find(Boolean) ?? null } : null;
};

/**
 * The return visits that are over once `item` is ticked, as ids: the crew closes a visit by ticking everything on its list.
 * A visit that came with its own lines is over when those are done, and one without when the whole list is. What was added to
 * the job itself counts for every visit. Of several visits without lines of their own only the next one is over: a later day
 * was planned for something else. Asked by the touchscreen (to say so first) and by the server (to do it).
 */
export function visitsClosedBy(visits, punch, item) {
  const items = punch.map((i) => (i.id === item.id ? { ...i, done: true } : i));
  if (items.some((i) => !i.done && !i.visitId)) return [];
  // By id on the same day, so that the screen and the server always mean the same visit.
  const open = (visits ?? []).filter((v) => !v.done).sort((a, b) => (a.on ?? '9999').localeCompare(b.on ?? '9999') || String(a.id).localeCompare(String(b.id)));
  const own = (v) => items.filter((i) => i.visitId === v.id);
  const over = open.filter((v) => own(v).length && own(v).every((i) => i.done) && (!item.visitId || item.visitId === v.id));
  if (over.length || items.some((i) => !i.done)) return over.map((v) => v.id);
  return open.filter((v) => !own(v).length).slice(0, 1).map((v) => v.id);
}

/** The job after its visits were saved with a tick. Only visits it already shows change. */
export const applyVisits = (job, saved) => {
  if (!job.visits || !saved?.length) return job;
  const visits = job.visits.map((v) => ({ ...v, ...saved.find((x) => x.id === v.id) }));
  return { ...job, visits, visit: goingBack(visits) };
};

/**
 * The addresses a job shows: its own, and the return visit's when the job has none or the visit is at another house. The same place
 * is often written in two ways, so the house number decides.
 */
export function placesOf(job) {
  const own = [...new Set((job.installs ?? []).map((e) => e.address).filter(Boolean))];
  const list = own.length ? own : [job.address].filter(Boolean);
  const there = job.visit?.address;
  const house = /\d+/.exec(there ?? '')?.[0];
  return there && !list.some((a) => (a.match(/\d+/g) ?? []).includes(house)) ? [...list, there] : list;
}

const nameWords = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/'/g, '').split(/[^a-z]+/).filter((w) => w.length > 1 && w !== 'and');
const jobNumbersOf = (job) => [...new Set(`${job.name ?? ''} ${job.isTemp ? '' : job.jobRef ?? ''} ${(job.invoices ?? []).map((i) => i.number).join(' ')}`.match(/\d{3,}/g) ?? [])];

/** One wrong, missing, extra or swapped letter; two in a long word. Short words have to be the same. */
function sameWord(a, b) {
  if (a === b) return 1;
  const most = Math.min(a.length, b.length) < 4 ? 0 : Math.min(a.length, b.length) < 8 ? 1 : 2;
  if (Math.abs(a.length - b.length) > most || !most) return 0;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length] <= most ? 0.8 : 0;
}
const newestFirst = (a, b) => (Number(jobNumbersOf(b)[0]) || 0) - (Number(jobNumbersOf(a)[0]) || 0);

/**
 * Jobs a visit's label may be about, best first: the number in it, the whole name, then the last name alone. A small
 * misspelling still counts. Only ever a suggestion: a person picks.
 */
export function suggestJobs(label, jobs, most = 4) {
  const { name } = labelParts(label);
  const numbers = name.match(/\d{3,}/g) ?? [];
  const mine = nameWords(name.split('(')[0]);
  const score = (job) => {
    if (jobNumbersOf(job).some((n) => numbers.includes(n))) return 4;
    const theirs = nameWords(nameParts(job).who);
    if (!mine.length || !theirs.length) return 0;
    const [few, many] = mine.length <= theirs.length ? [mine, theirs] : [theirs, mine];
    const hits = few.map((w) => Math.max(...many.map((x) => sameWord(w, x))));
    if (hits.every(Boolean)) return 2 + hits.reduce((a, b) => a + b, 0) / hits.length - 1 / (few.length + 1);
    const [a, b] = [mine.at(-1), theirs.at(-1)];
    return a.length > 3 && b.length > 3 ? sameWord(a, b) : 0;
  };
  return jobs.filter((j) => !j.gone).map((j) => [score(j), j]).filter(([s]) => s).sort((a, b) => b[0] - a[0] || newestFirst(a[1], b[1])).slice(0, most).map(([, j]) => j);
}

/** Jobs that may be the one being typed in: the very same customer first, then a name like it. */
export function likeJobs(customer, jobs, most = 3) {
  const plain = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();
  return [...new Set([...jobs.filter((j) => plain(nameParts(j).who) === plain(customer)), ...suggestJobs(customer, jobs, most)])].slice(0, most);
}

/** Every job, old ones too, whose name or number has all the typed words; a small misspelling counts when nothing else does. */
export function findJobs(query, jobs) {
  const typed = String(query ?? '').toLowerCase().split(/[\s#,/()]+/).filter(Boolean);
  if (!typed.length) return [];
  const live = jobs.filter((j) => !j.gone).sort(newestFirst);
  const text = (j) => `${j.name ?? ''} ${refText(j.jobRef)} ${jobNumbersOf(j).join(' ')}`.toLowerCase();
  const exact = live.filter((j) => { const t = text(j); return typed.every((w) => t.includes(w)); });
  return exact.length ? exact : live.filter((j) => { const words = nameWords(j.name); return typed.every((w) => words.some((x) => sameWord(w, x))); });
}

const openVisits = (job) => (job.visits ?? []).filter((v) => !v.done);

/**
 * The jobs being worked on: { ready, shop, back }. ready: taken in but not in the shop yet. back: installed, and someone has
 * to go back. gone: no longer on the sheet, with something still kept here. Everything else is history and is found by searching.
 */
export function officeSections(all, today) {
  const jobs = all.filter((j) => !j.gone);
  const isOpen = (j) => Number(Boolean(openPunch(j) || openVisits(j).length));
  const active = new Set(activeJobs(jobs, today).map((j) => j.id));
  const back = jobs.filter((j) => j.stage !== 'ready' && (openPunch(j) || openVisits(j).length) && (isInstalled(j) || !active.has(j.id)));
  const backIds = new Set(back.map((j) => j.id));
  const day = (j) => openVisits(j).map((v) => v.on).filter(Boolean).sort()[0] ?? '9999';
  return {
    ready: jobs.filter((j) => j.stage === 'ready'),
    shop: byInstallDate(jobs.filter((j) => active.has(j.id) && !backIds.has(j.id)), today),
    back: back.sort((a, b) => day(a).localeCompare(day(b))),
    gone: all.filter((j) => j.gone).sort((a, b) => isOpen(b) - isOpen(a) || day(a).localeCompare(day(b))),
  };
}

const STOPS = ['paperwork', 'cut', 'build', 'finish', 'assemble', 'out'];

/**
 * What a job is missing, as [{ key, text, late }], most urgent first; only what matters at the station it is at.
 * datesKnown: false when Financial could not be read, so a missing date is not claimed.
 */
export function missingOf(job, today, { datesKnown = true } = {}) {
  const at = STOPS.indexOf(jobStations(job).current ?? 'out');
  const until = (key) => at <= STOPS.indexOf(key);
  const out = [];
  const visit = openInstall(job);
  if (isInstalled(job)) return out;
  if (datesKnown && !(visit?.deliveryOn || visit?.installOn || visit?.deliveryText || visit?.installText)) {
    out.push({ key: 'date', text: isByHand(job) ? 'Set the day' : job.hasDeal === false ? 'No date: link the deal first' : 'Set the date in Financial' });
  }
  const onIt = job.steps?.['Doors Hinged'] === true || job.steps?.['Hardware Installed'] === true; // doors and fronts are on
  for (const o of orderLines(job)) {
    if (!until({ materials: 'finish', hardware: 'assemble', doors: 'assemble' }[o.kind])) continue;
    // Once it is cut, the materials were clearly there, written down or not.
    if (o.kind === 'materials' && !until('cut') && !o.orderedOn && !o.dueOn && !o.here && !o.shortNote) continue;
    const name = { materials: 'Materials', hardware: 'Hardware', doors: 'Doors' }[o.kind];
    const state = orderState(o, today);
    if (state === 'late') out.push({ key: o.kind, text: `${name} late`, late: true });
    if (state === 'short') out.push({ key: o.kind, text: `${name} short: ${o.shortNote}`, late: true });
    if (state === 'unordered' && !(onIt && o.kind !== 'materials')) out.push({ key: o.kind, text: `${name} not ordered` });
  }
  if (!job.paintColor && until('finish')) out.push({ key: 'paint', text: 'Paint color' });
  if (!job.pvcTapeColor && until('cut')) out.push({ key: 'edge', text: 'Edge band color' });
  if (!job.address) out.push({ key: 'address', text: 'Address' });
  return out.sort((a, b) => Number(Boolean(b.late)) - Number(Boolean(a.late)));
}

/** What could not be saved, in one short line: whose it is (the newest first), what it was, and each reason once. nameOf(f) gives the customer. */
export function notSavedText(failed, nameOf) {
  const short = (t) => { const x = String(t).trim().replace(/\.+$/, ''); return x.length > 40 ? `${x.slice(0, 39).trim()}…` : x; };
  const byName = new Map();
  for (const f of [...failed].reverse()) { const who = nameOf(f) || ''; byName.set(who, [f.label, ...(byName.get(who) ?? [])]); }
  const groups = [...byName].map(([who, labels]) => `${who ? `${short(who)}: ` : ''}${labels.length > 2 ? `${labels.length} changes` : labels.map(short).join(', ')}`);
  const rest = groups.length - 2;
  const more = rest > 0 ? ` and ${rest} more customer${rest > 1 ? 's' : ''}` : '';
  return `Not saved. ${groups.slice(0, 2).join('; ')}${more}. ${[...new Set(failed.map((f) => String(f.error).replace(/\.$/, '')))].slice(0, 2).join('. ')}.`;
}
