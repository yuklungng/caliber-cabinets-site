import { useEffect, useMemo, useRef, useState } from 'react';
import { STATIONS, byInstallDate, dueInfo, jobStations, stationCounts, stuckDays } from './shopStages.js';
import { FactIcon, StationIcon, StepIcon } from './shopIcons.jsx';
import './shopTouch.css';

// The shop touchscreen: a board of the six stations with a card per job, and one job's steps as big pictures.
// Made for gloves, distance and people who would rather look than read: a picture and a color carry every message, the
// words only repeat it. One tap finishes a step; Undo stays on screen for a few seconds, and undoing later asks first.

const IDLE_MS = 90_000; // back to the board when nobody has touched the screen for this long
const UNDO_MS = 8_000;

const fmt = (iso, opts) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', opts); };
const DAY = { weekday: 'short' };
const DATE = { month: 'short', day: 'numeric' };
const dayWord = (n) => (n < 0 ? `${-n} day${n === -1 ? '' : 's'} late` : n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : `${n} days`);

// When the job leaves, as a calendar page plus the days left. The color is the message.
function DueBadge({ due, big }) {
  if (!due) return <span className={`st-due none${big ? ' big' : ''}`}><FactIcon name="clock" size={big ? 34 : 24} color="currentColor" /> No date</span>;
  return (
    <span className={`st-due ${due.level}${big ? ' big' : ''}`}>
      <FactIcon name={due.kind === 'Install' ? 'house' : 'truck'} size={big ? 40 : 28} color="currentColor" />
      <span><b>{fmt(due.on, DAY)} {fmt(due.on, DATE)}</b><i>{dayWord(due.days)}</i></span>
    </span>
  );
}

function JobCard({ job, today, onOpen }) {
  const { stations, current } = jobStations(job);
  const here = stations.find((s) => s.key === current);
  const next = here?.steps.find((s) => !s.done && !s.locked);
  const due = dueInfo(job, today);
  const stuck = stuckDays(job);
  return (
    <button type="button" className={`st-card ${due?.level ?? 'none'}`} onClick={() => onOpen(job.id)}>
      <span className="st-card-name">{job.name || job.jobRef}</span>
      <DueBadge due={due} />
      <span className="st-card-foot">
        {next && <span className="st-next"><StepIcon step={next.name} station={current} size={34} color="currentColor" /> {next.label}</span>}
        <span className="st-pips" aria-label={`${here?.steps.filter((s) => s.done).length ?? 0} of ${here?.steps.length ?? 0} done here`}>
          {here?.steps.map((s) => <i key={s.name} className={s.done ? 'on' : ''} />)}
        </span>
      </span>
      {stuck && <span className="st-stuck"><FactIcon name="clock" size={22} color="currentColor" /> {stuck} days here</span>}
    </button>
  );
}

function Board({ jobs, today, onOpen }) {
  const sorted = useMemo(() => byInstallDate(jobs, today), [jobs, today]);
  const counts = useMemo(() => stationCounts(sorted), [sorted]);
  return (
    <div className="st-board">
      {STATIONS.map((s) => (
        <section key={s.key} className={`st-col st-${s.key}`} aria-label={s.label}>
          <header><StationIcon station={s.key} size={52} color="currentColor" /><span>{s.label}</span><b>{counts[s.key]}</b></header>
          <div className="st-cards">
            {sorted.filter((j) => jobStations(j).current === s.key).map((j) => <JobCard key={j.id} job={j} today={today} onOpen={onOpen} />)}
          </div>
        </section>
      ))}
    </div>
  );
}

function Fact({ icon, label, children }) {
  return <div className="st-fact"><FactIcon name={icon} size={38} /><div><small>{label}</small><strong>{children}</strong></div></div>;
}

function JobScreen({ job, today, onBack, onStep }) {
  const { stations, current } = jobStations(job);
  const [picked, setPicked] = useState(null); // a station looked at by hand; otherwise the one the job is at
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const [last, setLast] = useState(null); // the step just finished, for Undo
  const [asking, setAsking] = useState(null); // a finished step tapped again: undo it?
  const [nudge, setNudge] = useState(null); // a locked step was tapped: point at the one it waits for
  const timers = useRef({});
  useEffect(() => { const t = timers.current; return () => Object.values(t).forEach(clearTimeout); }, []);
  const later = (key, ms, fn) => { clearTimeout(timers.current[key]); timers.current[key] = setTimeout(fn, ms); };

  const station = stations.find((s) => s.key === (picked ?? current)) ?? stations[stations.length - 1];

  async function save(name, label, done) {
    if (busy) return;
    setBusy(name); setError(''); setAsking(null);
    try {
      await onStep(job, name, done);
      setLast(done ? { name, label, station: station.key } : null);
      if (done) later('undo', UNDO_MS, () => setLast(null));
    } catch (e) { setError(`Not saved. Tap again. (${e.message})`); } finally { setBusy(null); }
  }

  function tap(st) {
    if (st.locked) { setNudge(st.waitingFor); later('nudge', 2500, () => setNudge(null)); return; }
    if (!st.done) { save(st.name, st.label, true); return; }
    if (st.passed || !st.canUndo) return;
    setAsking({ name: st.na?.on ? st.na.name : st.name, label: st.label });
  }

  const due = dueInfo(job, today);
  const distinct = (k) => [...new Set((job.installs ?? []).map((e) => e[k]).filter(Boolean))];
  const date = (d) => (d?.on ? `${fmt(d.on, DAY)} ${fmt(d.on, DATE)}` : d?.text);
  const hardware = job.hardware ?? [];

  return (
    <div className="st-job">
      <header className="st-job-head">
        <button type="button" className="st-back" onClick={onBack} aria-label="Back to all jobs"><FactIcon name="back" size={44} color="currentColor" /></button>
        <h1>{job.name || job.jobRef}</h1>
        <DueBadge due={due} big />
      </header>
      <nav className="st-line" aria-label="Stations">
        {stations.map((s) => (
          <button key={s.key} type="button" className={`st-stop st-${s.key} ${s.state}${s.key === station.key ? ' open' : ''}`} onClick={() => setPicked(s.key)} aria-pressed={s.key === station.key}>
            <span className="st-disc"><StationIcon station={s.key} size={46} color="currentColor" />{s.state === 'done' && <em>✓</em>}</span>
            {s.label}
          </button>
        ))}
      </nav>
      <div className="st-job-body">
        <div className={`st-tiles st-${station.key}`}>
          {station.steps.map((st) => {
            const naOn = Boolean(st.na?.on);
            const state = st.done ? 'done' : st.locked ? 'locked' : 'ready';
            return (
              <div key={st.name} className="st-tile-wrap">
                <button type="button" className={`st-tile ${state}${busy === st.name ? ' busy' : ''}${nudge === st.label ? ' nudge' : ''}`} disabled={!job.rowId} aria-pressed={st.done} onClick={() => tap(st)}>
                  <StepIcon step={st.name} station={station.key} size={110} color="currentColor" />
                  <span>{st.label}</span>
                  {st.done && <em className="st-check">{naOn ? '–' : '✓'}</em>}
                  {state === 'locked' && <em className="st-lock"><FactIcon name="lock" size={30} color="currentColor" /></em>}
                </button>
                {st.na && state === 'ready' && <button type="button" className="st-none" onClick={() => save(st.na.name, st.label, true)}>None on this job</button>}
              </div>
            );
          })}
        </div>
        <aside className="st-facts">
          {distinct('address').map((v) => <Fact key={v} icon="pin" label="Address">{v}</Fact>)}
          {distinct('contact').map((v) => <Fact key={v} icon="phone" label="Contact">{v}</Fact>)}
          {job.paintColor && <Fact icon="paint" label="Paint / stain">{job.paintColor}</Fact>}
          {job.pvcTapeColor && <Fact icon="tape" label="Edge band">{job.pvcTapeColor}</Fact>}
          {date(job.paintArrives) && <Fact icon="paint" label="Paint arrives">{date(job.paintArrives)}</Fact>}
          {date(job.doorsArrive) && <Fact icon="door" label="Doors arrive">{date(job.doorsArrive)}</Fact>}
          {hardware.length > 0 && (
            <div className="st-hardware">
              <h2><FactIcon name="hardware" size={34} /> Hardware</h2>
              {hardware.map((o, i) => (
                <div key={o.id ?? i}>
                  {(o.receivedOn || o.receivedText || /^\s*received/i.test(o.status ?? '')) && <p className="st-in">✓ Received</p>}
                  {o.parts.map((p, k) => <p key={p.id ?? k}><b>{p.qty ?? '–'}</b>{p.name}</p>)}
                  {o.notes && <p className="st-note">{o.notes}</p>}
                </div>
              ))}
            </div>
          )}
        </aside>
      </div>
      {error && <div className="st-bar bad" role="alert">{error}</div>}
      {!error && last && (
        <div className="st-bar good" role="status"><span>✓ {last.label}</span><button type="button" onClick={() => save(last.name, last.label, false)}><FactIcon name="undo" size={34} color="currentColor" /> Undo</button></div>
      )}
      {asking && (
        <div className="st-ask" role="dialog" aria-modal="true" aria-label={`Undo ${asking.label}?`}>
          <div>
            <StepIcon step={asking.name} station={station.key} size={110} />
            <h2>Not finished?<br />{asking.label}</h2>
            <button type="button" className="yes" onClick={() => save(asking.name, asking.label, false)}><FactIcon name="undo" size={40} color="currentColor" /> Undo it</button>
            <button type="button" onClick={() => setAsking(null)}>✓ Keep it</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function ShopTouch({ jobs, today, loadedAt, offline, onStep, onRetry }) {
  const [openId, setOpenId] = useState(null);
  const open = openId && jobs?.find((j) => j.id === openId);

  // A job left open goes back to the board, so the next person never ticks someone else's job by mistake.
  useEffect(() => {
    if (!openId) return;
    let t = setTimeout(() => setOpenId(null), IDLE_MS);
    const again = () => { clearTimeout(t); t = setTimeout(() => setOpenId(null), IDLE_MS); };
    window.addEventListener('pointerdown', again);
    return () => { clearTimeout(t); window.removeEventListener('pointerdown', again); };
  }, [openId]);

  return (
    <div className="st">
      {offline && <button type="button" className="st-offline" onClick={onRetry}>No connection. {loadedAt ? `Last updated ${loadedAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.` : ''} Tap to try again.</button>}
      {!jobs && !offline && <p className="st-wait">Loading…</p>}
      {jobs && (open
        ? <JobScreen key={open.id} job={open} today={today} onBack={() => setOpenId(null)} onStep={onStep} />
        : <Board jobs={jobs} today={today} onOpen={setOpenId} />)}
    </div>
  );
}
