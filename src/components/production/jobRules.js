// Pure rules for the office's job screens: which jobs are current work, and what each one is still missing. Read-only.
import { activeJobs, byInstallDate, jobStations, openPunch, orderLines, orderState } from './shopStages.js';

export const ORDER_LABELS = { materials: 'Materials', hardware: 'Hardware', doors: 'Doors, drawer boxes, fronts' };

/** A deal's customer. HubSpot deal names start with the form they came from ("Design Consultation – …"). */
export const shortDealName = (name) => String(name ?? '').replace(/^(Design Consultation|Trade Estimate|Estimate Request)\s*[–-]\s*/i, '').trim();

// Job names on the sheet come as "# 111 / 112 First Last ( Kitchen / Bath )", with the number or the closing bracket often
// missing. Split for display only: people look for the customer, then the rooms; the number is small print.
export function nameParts(job) {
  const raw = String(job.name || job.jobRef || '').replace(/\s+/g, ' ').trim();
  const num = /^(?:#\s*[\d\s/,&-]*|\d{3,}[\d\s/,&-]*)/.exec(raw)?.[0] ?? '';
  const rest = raw.slice(num.length).replace(/^[\s–—-]+/, '');
  const at = rest.indexOf('(');
  const who = (at < 0 ? rest : rest.slice(0, at)).trim();
  if (!who) return { who: raw, rooms: '', number: '' };
  return { who, rooms: at < 0 ? '' : rest.slice(at + 1).replace(/\)\s*$/, '').trim(), number: num.replace(/[\s/,&-]+$/, '').replace(/^#\s*/, '') };
}

/** "Tue, Jan 12" */
export const showDay = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }); };

/** The visit the job's dates are on: the first one not completed. */
export const openInstall = (job) => (job.installs ?? []).find((e) => !e.completed) ?? null;

export const isInstalled = (job) => {
  const out = jobStations(job).stations.at(-1);
  return out.state === 'done' || out.steps.some((s) => s.name === 'Installed' && s.done);
};

/** The station a job is at, as its key and label; null when it is finished. */
export const stationOf = (job) => { const { current, stations } = jobStations(job); return current && { key: current, label: stations.find((s) => s.key === current).label }; };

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
    out.push({ key: 'date', text: job.hasDeal === false ? 'No date: link the deal first' : 'Set the date in Financial' });
  }
  const onIt = job.steps?.['Doors Hinged'] === true || job.steps?.['Hardware Installed'] === true; // doors and fronts are on
  for (const o of orderLines(job)) {
    if (!until({ materials: 'finish', hardware: 'assemble', doors: 'assemble' }[o.kind])) continue;
    // Once it is cut, the materials were clearly there, written down or not.
    if (o.kind === 'materials' && !until('cut') && !o.orderedOn && !o.dueOn && !o.here) continue;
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
