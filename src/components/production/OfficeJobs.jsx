import { useState } from 'react';
import { openPunch } from './shopStages.js';
import { isInstalled, missingOf, nameParts, openInstall, showDay, stationOf } from './jobRules.js';
import { StationIcon } from './shopIcons.jsx';
import { todayIso } from './weekSchedule.js';
import { Items, Missing, NotSavedBar, SaveState, Visit } from './JobPage.jsx';
import './officeJobs.css';

// What the office opens on: the jobs being worked on, in three groups, each saying only what it still misses. Old jobs are
// found with the search box above.

function Name({ who, rooms, number }) {
  return <span className="oj-name"><strong>{who}</strong><small>{[rooms, number && `# ${number}`].filter(Boolean).join(' · ')}</small></span>;
}

const Leaves = ({ delivery, install }) => {
  const on = delivery ?? install;
  return on ? <span><small>{delivery ? 'Delivery' : 'Install'}</small><b>{showDay(on)}</b></span> : null;
};

function JobRow({ job, today, datesKnown, onOpen }) {
  const at = stationOf(job);
  const v = openInstall(job);
  const back = isInstalled(job);
  const missing = missingOf(job, today, { datesKnown });
  const going = job.visits.find((x) => !x.done);
  const left = openPunch(job);
  return (
    <button type="button" className="oj-card" onClick={() => onOpen(job.id)}>
      <Name {...nameParts(job)} />
      <span className="oj-side">
        {back ? (going?.on && <span><small>Going back</small><b>{showDay(going.on)}{going.time ? `, ${going.time}` : ''}</b></span>) : <Leaves delivery={v?.deliveryOn} install={v?.installOn} />}
        {at && !back && job.stage !== 'ready' && <span className="oj-at"><StationIcon station={at.key} size={26} /> {at.label}</span>}
      </span>
      {back || going ? (
        <span className="oj-chips">
          <span className="oj-chip">{left ? `${left} to do` : 'Nothing on the list'}</span>
          {going && !going.on && <span className="oj-chip">No day set</span>}
          {going?.on < today && <span className="oj-chip late">! Day has passed</span>}
          {going && (going.confirmed ? <span className="oj-chip good">✓ Confirmed</span> : <span className="oj-chip">Not confirmed</span>)}
          {going && (going.partsReady ? <span className="oj-chip good">✓ Parts ready</span> : <span className="oj-chip">Parts not ready</span>)}
        </span>
      ) : missing.length ? <Missing list={missing} /> : <span className="oj-chips"><span className="oj-chip good">✓ Nothing missing</span></span>}
    </button>
  );
}

function DealRow({ deal, portal, datesKnown, onStarted }) {
  const busy = portal.starting === deal.dealId;
  const old = deal.maybe && nameParts(deal.maybe);
  return (
    <div className="oj-card">
      <Name who={deal.name} rooms={deal.rooms.join(' / ')} number={deal.numbers.join(' / ')} />
      <span className="oj-side"><Leaves delivery={deal.deliveryOn} install={deal.installOn} /></span>
      <div className="oj-chips" style={{ alignItems: 'center' }}>
        {datesKnown && !deal.deliveryOn && !deal.installOn && <span className="oj-chip">Set the date in Financial</span>}
        {deal.maybe && <span className="oj-note">Is it the job already here: {[old.who, old.rooms].filter(Boolean).join(', ')}?</span>}
        {deal.maybe && <button type="button" className="oj-btn" disabled={Boolean(portal.starting)} onClick={() => portal.same(deal)}>Yes, same job</button>}
        <button type="button" className={`oj-btn${deal.maybe ? '' : ' go'}`} disabled={Boolean(portal.starting)} onClick={async () => { const rowId = await portal.start(deal); if (rowId) onStarted(rowId); }}>
          {busy ? 'One moment…' : deal.maybe ? 'No, a new job' : 'Put in the shop'}
        </button>
      </div>
    </div>
  );
}

function Group({ title, count, children }) {
  return <section className="oj-group"><header><h2>{title}</h2><span>{count}</span></header><div className="oj-cards">{children}</div></section>;
}

function LooseVisit({ visit, ops }) {
  const [open, setOpen] = useState(false);
  const left = visit.items.filter((i) => !i.done).length;
  if (open) return <Visit visit={visit} ops={ops}><Items place={{ visitId: visit.id }} items={visit.items} ops={ops} /><div><button type="button" className="oj-btn" onClick={() => setOpen(false)}>Close</button></div></Visit>;
  return (
    <button type="button" className="oj-card" onClick={() => setOpen(true)}>
      <span className="oj-name"><strong>{visit.label}</strong><small>Not in the job list</small></span>
      <span className="oj-side">{visit.on && <span><small>Going back</small><b>{showDay(visit.on)}</b></span>}</span>
      <span className="oj-chips"><span className="oj-chip">{left} to do</span>{!visit.on && <span className="oj-chip">No day set</span>}</span>
    </button>
  );
}

function AddVisit({ ops }) {
  const [name, setName] = useState(null);
  if (name === null) return <div><button type="button" className="oj-btn" onClick={() => setName('')}>+ Visit to a job that is not listed</button></div>;
  return (
    <form className="oj-field" onSubmit={async (e) => { e.preventDefault(); if (name.trim() && await ops.visit({ jobLabel: name.trim() })) setName(null); }}>
      <span>Customer</span>
      <span className="oj-with"><input type="text" autoFocus maxLength={200} aria-label="Customer" value={name} onChange={(e) => setName(e.target.value)} /><button type="submit" className="oj-btn go" disabled={!name.trim()}>Add</button><button type="button" className="oj-btn" onClick={() => setName(null)}>Cancel</button></span>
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

export default function OfficeJobs({ sections, looseVisits, portal, datesKnown, onOpen, onStarted }) {
  const today = todayIso();
  const { deals, error } = portal.ready;
  const { ready, shop, back } = sections;
  const loose = looseVisits.filter((v) => !v.done);
  const row = (j) => <JobRow key={j.id} job={j} today={today} datesKnown={datesKnown} onOpen={onOpen} />;
  return (
    <div className="oj">
      <NotSavedBar saver={portal.saver} />
      <SaveState saver={portal.saver} />
      <Group title="Ready to start" count={deals ? deals.length + ready.length : ready.length || '…'}>
        {error && <div className="oj-alarm" role="alert"><span>! {deals ? error : `New jobs could not be checked: ${error}`}</span><button type="button" className="oj-btn" onClick={portal.loadReady}>Check again</button></div>}
        {deals?.map((d) => <DealRow key={d.dealId} deal={d} portal={portal} datesKnown={datesKnown} onStarted={onStarted} />)}
        {ready.map(row)}
        {deals && !deals.length && !ready.length && !error && <p className="oj-empty">Nothing waiting. A job shows up here when its deposit is paid.</p>}
        {!deals && !error && <p className="oj-empty">Checking for new jobs…</p>}
      </Group>
      <Group title="In the shop" count={shop.length}>
        {shop.length ? shop.map(row) : <p className="oj-empty">No jobs in the shop.</p>}
      </Group>
      <Group title="Going back" count={back.length + loose.length}>
        {back.map(row)}
        {loose.map((v) => <LooseVisit key={v.id} visit={v} ops={portal.ops} />)}
        {!back.length && !loose.length && <p className="oj-empty">No return visits.</p>}
        <AddVisit ops={portal.ops} />
      </Group>
    </div>
  );
}
