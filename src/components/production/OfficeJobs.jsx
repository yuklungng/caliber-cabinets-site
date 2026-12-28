import { useEffect, useRef, useState } from 'react';
import { dueInfo, openPunch, readyTarget } from './shopStages.js';
import { findJobs, isInstalled, missingOf, nameParts, openInstall, showDay, stationOf, suggestJobs } from './jobRules.js';
import { StationIcon } from './shopIcons.jsx';
import { todayIso } from './weekSchedule.js';
import { DayOrder, Items, Missing, SaveState, Visit, Waiting } from './JobPage.jsx';
import { addForm, useAddForm } from './usePortalJobs.js';
import { typedDay } from './saveQueue.js';
import './officeJobs.css';

// What the office opens on: the jobs being worked on, in three groups, each saying only what it still misses. Old jobs are
// found with the search box above.

function Name({ who, rooms, number }) {
  return <span className="oj-name"><strong>{who}</strong><small>{[rooms, number && `#\u00a0${number}`].filter(Boolean).join(' · ')}</small></span>;
}

const Leaves = ({ delivery, install, ready }) => {
  const on = delivery ?? install;
  return on ? <span><small>{delivery ? 'Delivery' : 'Install'}</small><b>{showDay(on)}</b>{ready && <small>Ready by {showDay(ready)}</small>}</span> : null;
};

function JobRow({ job, today, datesKnown, onOpen }) {
  const at = stationOf(job);
  const v = openInstall(job);
  const back = isInstalled(job);
  const missing = missingOf(job, today, { datesKnown });
  const due = dueInfo(job, today);
  const going = job.visits.find((x) => !x.done);
  const left = openPunch(job);
  return (
    <button type="button" className="oj-card" onClick={() => onOpen(job.id)}>
      <Name {...nameParts(job)} />
      <span className="oj-side">
        {back ? (going?.on && <span><small>Going back</small><b>{showDay(going.on)}{going.time ? `, ${going.time}` : ''}</b></span>) : <Leaves delivery={v?.deliveryOn} install={v?.installOn} ready={due?.on === (v?.deliveryOn ?? v?.installOn) ? readyTarget(job, due) : null} />}
        {at && !back && job.stage !== 'ready' && <span className="oj-at"><StationIcon station={at.key} size={26} /> {at.label}</span>}
      </span>
      {back || going ? (
        <span className="oj-chips">
          <span className="oj-chip">{left ? `${left} to do` : 'Nothing on the list'}</span>
          {!back && going?.on && <span className="oj-chip">Going back {showDay(going.on)}</span>}
          {going && !going.on && <span className="oj-chip">No day set</span>}
          {going?.on < today && <span className="oj-chip late">! Day has passed</span>}
          {going && (going.confirmed ? <span className="oj-chip good">✓ Confirmed</span> : <span className="oj-chip">Not confirmed</span>)}
          {going && (going.partsReady ? <span className="oj-chip good">✓ Parts ready</span> : <span className="oj-chip">Parts not ready</span>)}
        </span>
      ) : null}
      {back ? null : missing.length ? <Missing list={missing} /> : <span className="oj-chips"><span className="oj-chip good">✓ Nothing missing</span></span>}
    </button>
  );
}

function DealRow({ deal, portal, datesKnown, onStarted }) {
  const busy = portal.starting === deal.dealId;
  const maybe = deal.maybe ?? [];
  const old = maybe.map((j) => { const n = nameParts(j); return { job: j, text: [n.who, n.rooms, n.number && `#\u00a0${n.number}`].filter(Boolean).join(', ') }; });
  return (
    <div className="oj-card">
      <Name who={deal.name} rooms={deal.rooms.join(' / ')} number={deal.numbers.join(' / ')} />
      <span className="oj-side"><Leaves delivery={deal.deliveryOn} install={deal.installOn} /></span>
      <div className="oj-chips" style={{ alignItems: 'center' }}>
        {datesKnown && !deal.deliveryOn && !deal.installOn && <span className="oj-chip">Set the date in Financial</span>}
        {old.length === 1 && <span className="oj-note">Is it the job already here: {old[0].text}?</span>}
        {old.length > 1 && <span className="oj-note">Is it one of the jobs already here?</span>}
        {old.map(({ job, text }) => <button key={job.jobRef} type="button" className="oj-btn" disabled={Boolean(portal.starting)} onClick={() => portal.same(deal, job)}>{old.length > 1 ? `Yes, it is ${text}` : 'Yes, same job'}</button>)}
        {deal.more > 0 && <span className="oj-note">{deal.more} more could be it. Search above to see them, then link the deal on the job’s page.</span>}
        <button type="button" className={`oj-btn${old.length ? '' : ' go'}`} disabled={Boolean(portal.starting)} onClick={async () => { const rowId = await portal.start(deal); if (rowId) onStarted(rowId); }}>
          {busy ? 'One moment…' : old.length ? 'No, a new job' : 'Put in the shop'}
        </button>
      </div>
    </div>
  );
}

function Group({ title, count, children }) {
  return <section className="oj-group"><header><h2>{title}</h2><span>{count}</span></header><div className="oj-cards">{children}</div></section>;
}

// A job that left the sheet with something still kept here for it.
function GoneRow({ job, onOpen }) {
  const left = openPunch(job);
  const going = job.visits.find((x) => !x.done);
  return (
    <button type="button" className="oj-card" onClick={() => onOpen(job.id)}>
      <Name {...nameParts(job)} />
      <span className="oj-side">{going?.on && <span><small>Going back</small><b>{showDay(going.on)}</b></span>}</span>
      <span className="oj-chips">{left > 0 && <span className="oj-chip">{left} to do</span>}{going && !going.on && <span className="oj-chip">Return visit, no day set</span>}{!left && !going && <span className="oj-chip">Nothing left to do</span>}</span>
    </button>
  );
}

const MOST = 8;
/** One job to pick: who, rooms and number, and where it is, so two jobs of one customer can be told apart. */
function PickRow({ job, where, onPick, disabled }) {
  return <button type="button" className="oj-card oj-pick" disabled={disabled} onClick={() => onPick(job)}><Name {...nameParts(job)} number={nameParts(job).number || (job.isTemp ? '' : String(job.jobRef ?? '').replace(/^#/, ''))} /><span className="oj-side"><span className="oj-chip">{where(job)}</span><span className="oj-btn go">This job</span></span></button>;
}

// Which job a visit is about. Jobs with a name like it come first; a person always picks, and nobody has to.
function PickJob({ visit, jobs, where, onPick }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  if (!open) return <div><button type="button" className="oj-btn" onClick={() => setOpen(true)}>Which job is this?</button></div>;
  const pick = async (job) => { setBusy(true); await onPick(job); setBusy(false); };
  const maybe = suggestJobs(visit.label, jobs);
  const found = findJobs(typed, jobs);
  const rows = (list) => list.map((j) => <PickRow key={j.id} job={j} where={where} onPick={pick} disabled={busy} />);
  return (
    <div className="oj-which" role="group" aria-label="Which job is this?">
      <header><h3>Which job is this?</h3><button type="button" className="oj-btn" onClick={() => { setOpen(false); setTyped(''); }}>Close</button></header>
      {maybe.length > 0 ? <><p className="oj-note">Maybe one of these. Tap “This job”.</p>{rows(maybe)}</> : <p className="oj-note">No job with a name like this.</p>}
      <label className="oj-field"><span>Search all jobs, old ones too</span><input type="search" placeholder="Customer or number" value={typed} onChange={(e) => setTyped(e.target.value)} /></label>
      {rows(found.slice(0, MOST))}
      {found.length > MOST && <p className="oj-note">{found.length - MOST} more. Type more of the name.</p>}
      {typed.trim() && !found.length && <p className="oj-note">No job found.</p>}
    </div>
  );
}

function LooseVisit({ visit, ops, children }) {
  const [open, setOpen] = useState(false);
  const left = visit.items.filter((i) => !i.done).length;
  if (open) return <Visit visit={visit} ops={ops}><Items place={{ visitId: visit.id }} items={visit.items} ops={ops} />{children}<div><button type="button" className="oj-btn" onClick={() => setOpen(false)}>Close</button></div></Visit>;
  return (
    <div className="oj-loose"><button type="button" className="oj-card" onClick={() => setOpen(true)}>
      <span className="oj-name"><strong>{visit.label}</strong><small>No job chosen</small></span>
      <span className="oj-side">{visit.on && <span><small>Going back</small><b>{showDay(visit.on)}</b></span>}</span>
      <span className="oj-chips">{visit.done && <span className="oj-chip good">✓ Done</span>}<span className="oj-chip">{left} to do</span>{!visit.on && <span className="oj-chip">No day set</span>}</span>
    </button>{children}</div>
  );
}

function AddVisit({ ops }) {
  const [name, setName] = useState(null);
  if (name === null) return <div><button type="button" className="oj-btn" onClick={() => setName('')}>+ Visit to a job that is not listed</button></div>;
  return (
    <form className="oj-field" onSubmit={(e) => { e.preventDefault(); if (!name.trim()) return; ops.visit({ jobLabel: name.trim() }); setName(null); }}>
      <span>Customer</span>
      <span className="oj-with"><input type="text" autoFocus maxLength={200} aria-label="Customer" value={name} onChange={(e) => setName(e.target.value)} /><button type="submit" className="oj-btn go" disabled={!name.trim()}>Add</button><button type="button" className="oj-btn" onClick={() => setName(null)}>Cancel</button></span>
    </form>
  );
}

/** A job typed in by hand. What was typed stays until it is really added; the id goes with it, so trying again never makes a second job. */
function AddJob({ portal, jobs, onOpen, onAdded }) {
  const { form, sending: busy, problem, added } = useAddForm();
  const [opened, setOpened] = useState(false); // opened just now, not found again after coming back
  const here = useRef(false);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const find = (rowId) => jobs.find((j) => j.rowId === rowId);
  const submit = async (said) => {
    const rowId = await addForm.submit(said);
    if (rowId && here.current) { addForm.close(); onAdded(rowId); } // who went on to something else stays there
  };
  if (!form) return (
    <>
      {added && <div className="oj-tied" role="status">
        <span>✓ Added: {added.name}</span>
        {find(added.rowId) && <button type="button" className="oj-btn" onClick={() => { addForm.close(); onOpen(find(added.rowId).id); }}>Open the job</button>}
      </div>}
      <div className="oj-rare"><span className="oj-note">Repair, warranty or rush job with no deposit?</span> <button type="button" className="oj-btn plain" onClick={() => { setOpened(true); addForm.open(); }}>+ Add a job</button></div>
    </>
  );
  const field = (name, label, props = {}) => (
    <label className="oj-field"><span>{label}</span><input type="text" autoComplete="off" disabled={busy} value={form[name]} onChange={(e) => addForm.change(name, e.target.value)} {...props} /></label>
  );
  const day = (name, label) => field(name, label, { type: 'date', min: '2020-01-01', max: '2040-12-31', onBlur: (e) => { const v = typedDay(e.target.value); if (v && v !== e.target.value) addForm.change(name, v); } });
  const other = problem?.job && find(problem.job.rowId);
  const text = (j) => { const n = nameParts(j); return [n.who, n.rooms, n.number && `#\u00a0${n.number}`].filter(Boolean).join(', '); };
  const yes = (label, said) => <button type="button" className="oj-btn go" onClick={() => submit(said)}>{label}</button>;
  return (
    <form className="oj-box" aria-label="Add a job" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h3>Add a job</h3>
      <p className="oj-note">For a repair, warranty or rush job. A job with a paid deposit comes in by itself.</p>
      <div className="oj-fields">
        {field('customer', 'Customer', { autoFocus: opened, required: true, maxLength: 120 })}
        {field('work', 'Rooms or work (if you like)', { maxLength: 140 })}
        {field('number', 'Invoice number (if there is one)', { inputMode: 'numeric', pattern: '\\s*#?\\s*0*[1-9][0-9]{2,5}\\s*', title: '3 to 6 digits', maxLength: 10 })}
        <span className="oj-gap" />
        {day('deliveryOn', 'Delivery day (if known)')}
        {day('installOn', 'Install day (if known)')}
      </div>
      <DayOrder delivery={form.deliveryOn} install={form.installOn} />
      {problem?.deal ? <div className="oj-alarm" role="alert">
        <span>{problem.error}. Is this that job?</span>
        {yes('Yes, that job', { isDeal: problem.deal.id })}
        <button type="button" className="oj-btn" onClick={addForm.notThatDeal}>No</button>
      </div> : problem?.jobs ? <div className="oj-alarm" role="alert">
        <span>Is it {problem.jobs.length > 1 ? 'one of these' : 'this one'}?</span>
        {problem.jobs.map((j) => <span key={j.rowId} className="oj-row"><strong>{text(find(j.rowId) ?? j)}</strong>{find(j.rowId) && <button type="button" className="oj-btn" onClick={() => onOpen(find(j.rowId).id)}>Open that job</button>}</span>)}
        {yes('No, a new job', { isNew: true })}
      </div> : problem && <div className="oj-alarm" role="alert">
        <span>! {problem.lost ? `${problem.error}. Try again: it will not be added twice` : `Not added. ${problem.error}`}.</span>
        {other && <button type="button" className="oj-btn" onClick={() => { addForm.close(); onOpen(other.id); }}>Open that job</button>}
      </div>}
      <div className="oj-row">
        {!problem?.deal && !problem?.jobs && <button type="submit" className="oj-btn go" disabled={busy || !form.customer.trim()}>{busy ? 'One moment…' : problem && !problem.job ? 'Try again' : 'Add'}</button>}
        <button type="button" className="oj-btn" disabled={busy} onClick={() => { if (problem) portal.reload(); addForm.close(); }}>Cancel</button>
      </div>
    </form>
  );
}

/** Brings the open rows of the punch list sheet over, once: first what would come, then a button to do it. */
export function PunchImport({ portal, onDone }) {
  const [found, setFound] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  async function run(commit) {
    setBusy(true); setNote('');
    try {
      const d = await portal.punchImport(commit);
      if (commit) { setFound(null); setNote(`${d.added} brought over.`); await onDone(); } else { setFound(d); if (!d.toAdd) setNote(d.onSheet ? 'Everything open on the punch list sheet is already here.' : 'The punch list sheet copy is empty. Load the sheet copies first.'); }
    } catch (e) { setNote(`Not done: ${e.message}`); } finally { setBusy(false); }
  }
  return (
    <div style={{ display: 'grid', gap: '8px' }}>
      <div className="oj-row"><button type="button" className="oj-btn" disabled={busy} onClick={() => run(false)}>{busy ? 'One moment…' : 'Look at the punch list sheet'}</button><span className="oj-note" role="status">{note}</span></div>
      {found?.toAdd > 0 && <>
        {found.rows.map((r, i) => <p key={i} className="oj-note">{[r.label, r.on && showDay(r.on), r.text, !r.listed && 'not in the job list'].filter(Boolean).join(' · ')}</p>)}
        {found.columnsNotRead.length > 0 && <p className="oj-note">Columns that will not come over: {found.columnsNotRead.join(', ')}</p>}
        <div><button type="button" className="oj-btn go" disabled={busy} onClick={() => run(true)}>Bring {found.toAdd} over</button></div>
      </>}
    </div>
  );
}

export default function OfficeJobs({ jobs, sections, looseVisits, portal, datesKnown, onOpen, onStarted }) {
  const today = todayIso();
  const { deals, error } = portal.ready;
  const { ready, shop, back, gone } = sections;
  const isLeft = (v) => !v.done || v.items.some((i) => !i.done);
  const loose = looseVisits.filter(isLeft);
  const past = looseVisits.filter((v) => !isLeft(v));
  const [tied, setTied] = useState(null); // the visit just given a job: where it went, and the way back
  const [inShop, goingBack] = [shop, back].map((l) => new Set(l.map((j) => j.id)));
  const where = (j) => (j.stage === 'ready' ? 'Not in the shop yet' : inShop.has(j.id) ? `In the shop: ${stationOf(j)?.label ?? ''}` : goingBack.has(j.id) ? 'Installed, going back' : 'Finished');
  const visitRow = (v) => <LooseVisit key={v.id} visit={v} ops={portal.ops}>
    <PickJob visit={v} jobs={jobs} where={where} onPick={async (job) => { if (await portal.ops.tie(v, job.rowId, true)) setTied({ visit: v, job }); }} />
  </LooseVisit>;
  const isTied = tied && jobs.some((j) => j.rowId === tied.job.rowId && j.visits.some((v) => v.id === tied.visit.id));
  const row = (j) => <JobRow key={j.id} job={j} today={today} datesKnown={datesKnown} onOpen={onOpen} />;
  return (
    <div className="oj">
      <SaveState saver={portal.saver} />
      <Group title="Ready to start" count={deals ? deals.length + ready.length : ready.length || '…'}>
        <p className="oj-note">A Closed Won lead shows up here by itself when its deposit is paid.</p>
        {error && <div className="oj-alarm" role="alert"><span>! {deals ? error : `New jobs could not be checked: ${error}`}</span><button type="button" className="oj-btn" onClick={portal.loadReady}>Check again</button></div>}
        {deals?.map((d) => <DealRow key={d.dealId} deal={d} portal={portal} datesKnown={datesKnown} onStarted={onStarted} />)}
        {ready.map(row)}
        {deals && !deals.length && !ready.length && !error && <p className="oj-empty">Nothing waiting.</p>}
        {!deals && !error && <p className="oj-empty">Checking for new jobs…</p>}
        <AddJob portal={portal} jobs={jobs} onOpen={onOpen} onAdded={onStarted} />
      </Group>
      <Group title="In the shop" count={shop.length}>
        {shop.length ? shop.map(row) : <p className="oj-empty">No jobs in the shop.</p>}
      </Group>
      <Group title="Going back" count={back.length + loose.length}>
        {isTied && <div className="oj-tied" role="status">
          <span>✓ {tied.visit.label}: now on the job {nameParts(tied.job).who}{nameParts(tied.job).number && `, #\u00a0${nameParts(tied.job).number}`}</span>
          <button type="button" className="oj-btn" onClick={() => onOpen(tied.job.id)}>Open the job</button>
          <button type="button" className="oj-btn" onClick={() => portal.ops.tie(tied.visit, tied.job.rowId, false)}>Not this job</button>
        </div>}
        {back.map(row)}
        {loose.map(visitRow)}
        {!back.length && !loose.length && <p className="oj-empty">No return visits.</p>}
        <Waiting list={portal.saver.unsaved.filter((u) => u.add && u.who && u.key.startsWith('visit ') && !looseVisits.some((v) => v.id === u.visitId))} />
        <AddVisit ops={portal.ops} />
        {past.length > 0 && <details className="oj-more"><summary>Visits done, no job chosen ({past.length})</summary><div>{past.map(visitRow)}</div></details>}
      </Group>
      {gone.length > 0 && <Group title="No longer on the sheet" count={gone.length}>
        <p className="oj-note">Their line was taken off the sheet or changed. What was kept here for them is still here.</p>
        {gone.map((j) => <GoneRow key={j.id} job={j} onOpen={onOpen} />)}
      </Group>}
    </div>
  );
}
