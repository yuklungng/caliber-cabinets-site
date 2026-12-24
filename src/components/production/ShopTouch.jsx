import { useEffect, useMemo, useRef, useState } from 'react';
import { STATIONS, byInstallDate, dueInfo, hardwareReceived, jobNeeds, jobStations, justFinished, stationCounts, stuckDays, trafficJam } from './shopStages.js';
import { FactIcon, SignalIcon, StationIcon, StepIcon } from './shopIcons.jsx';
import './shopTouch.css';

// The shop touchscreen: a board of the six stations with a card per job, and one job's steps as big pictures.
// Made for gloves, distance and people who would rather look than read: a picture and a color carry every message, the
// words only repeat it. One tap finishes a step; Undo stays on screen for a few seconds, and undoing later asks first.

const IDLE_MS = 90_000; // back to the board when nobody has touched the screen for this long
const AFTER_TICK_MS = 20_000; // sooner once a step is saved: that is what most people came to do
const UNDO_MS = 8_000;
const HOLD_MS = 2_500;
const HINT_MS = 6_000;
const QUIET_MS = 500;

const fmt = (iso, opts) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', opts); };
const DAY = { weekday: 'short' };
const DATE = { month: 'short', day: 'numeric' };
// The days left, the number apart so it can be printed big.
const dayParts = (n) => (n === 0 ? [null, 'Today'] : n === 1 ? [null, 'Tomorrow'] : [Math.abs(n), `${n === -1 ? 'day' : 'days'}${n < 0 ? ' late' : ''}`]);
const FULL_CARDS = 3; // a column with more than four jobs shows this many as cards and the rest as rows

// Job names on the sheet come as "# 111 / 112 First Last ( Kitchen / Bath )", with the number or the closing bracket often
// missing. Split for display only: people look for the customer, then the rooms; the number is small print.
function nameParts(job) {
  const raw = String(job.name || job.jobRef || '').replace(/\s+/g, ' ').trim();
  const num = /^(?:#\s*[\d\s/,&-]*|\d{3,}[\d\s/,&-]*)/.exec(raw)?.[0] ?? '';
  const rest = raw.slice(num.length).replace(/^[\s–—-]+/, '');
  const at = rest.indexOf('(');
  const who = (at < 0 ? rest : rest.slice(0, at)).trim();
  if (!who) return { who: raw, rooms: '', number: '' };
  return { who, rooms: at < 0 ? '' : rest.slice(at + 1).replace(/\)\s*$/, '').trim(), number: num.replace(/[\s/,&-]+$/, '').replace(/^#\s*/, '') };
}

function JobName({ job, mini }) {
  const { who, rooms, number } = nameParts(job);
  return <>{!mini && number && <span className="st-num"># {number}</span>}<span className="st-who">{who}</span>{!mini && rooms && <span className="st-rooms">{rooms}</span>}</>;
}

// When the job leaves. The outline of the sign and the color of the band both carry the message; the words repeat it.
function DueBadge({ due, big, mini, rooms }) {
  const level = due?.level ?? 'none';
  const [n, word] = !due ? [null, 'No date'] : level === 'ready' ? [null, 'Ready'] : level === 'punch' ? [null, 'Punch list'] : level === 'old' ? [null, 'Old date'] : dayParts(due.days);
  return (
    <span className={`st-due ${level}${big ? ' big' : ''}${mini ? ' mini' : ''}`}>
      <SignalIcon level={level} size={big ? 68 : mini ? 40 : 60} />
      <span className="st-when">
        {!due && rooms ? <><span className="st-rooms">{rooms}</span><span className="st-sr">{word}</span></> : <span className="st-days">{n != null && <b>{n}</b>} {word}</span>}
        {due && level !== 'punch' && !mini && (
          <span className="st-date"><FactIcon name={due.kind === 'Install' ? 'house' : 'truck'} size={28} color="currentColor" /> {fmt(due.on, DAY)} {fmt(due.on, DATE)}</span>
        )}
      </span>
    </span>
  );
}

// What a job is still waiting for, read out by a screen reader; the card shows the picture.
const NEEDS = { doors: 'Doors not here', hardware: 'Hardware not here', paint: 'Paint not here', crown: 'Crown and fillers not done' };
const NEED_ICON = { doors: 'door' };

function JobCard({ job, today, onOpen, mini }) {
  const { stations, current } = jobStations(job);
  const here = stations.find((s) => s.key === current);
  const next = here?.steps.find((s) => !s.done && !s.locked);
  const due = dueInfo(job, today);
  const stuck = stuckDays(job);
  const needs = jobNeeds(job, today);
  if (mini) {
    return (
      <button type="button" className={`st-card mini ${due?.level ?? 'none'}`} onClick={() => onOpen(job.id)}>
        <span className="st-card-name"><JobName job={job} mini /></span>
        <DueBadge due={due} mini rooms={nameParts(job).rooms} />
        {next && <span className="st-next"><StepIcon step={next.name} station={current} size={56} /></span>}
      </button>
    );
  }
  return (
    <button type="button" className={`st-card ${due?.level ?? 'none'}`} onClick={() => onOpen(job.id)}>
      <span className="st-card-name"><JobName job={job} /></span>
      <DueBadge due={due} />
      <span className="st-card-foot">
        {next && <span className="st-next"><StepIcon step={next.name} station={current} size={64} /> {next.label}</span>}
        <span className="st-pips" aria-label={`${here?.steps.filter((s) => s.done).length ?? 0} of ${here?.steps.length ?? 0} done here`}>
          {here?.steps.map((s) => <i key={s.name} className={s.done ? 'on' : ''} />)}
        </span>
      </span>
      {needs.length > 0 && (
        <span className="st-needs">
          {needs.map((n) => <span key={n.kind} className="st-need"><span className="st-sr">{NEEDS[n.kind]}</span><FactIcon name={NEED_ICON[n.kind] ?? n.kind} color="currentColor" /> {n.on ? fmt(n.on, DATE) : n.kind === 'crown' ? '' : '?'}</span>)}
        </span>
      )}
      {stuck && <span className="st-stuck"><FactIcon name="hourglass" size={30} color="currentColor" /> No change for {stuck} days</span>}
    </button>
  );
}

function Board({ jobs, today, onOpen }) {
  const sorted = useMemo(() => byInstallDate(jobs, today), [jobs, today]);
  const counts = useMemo(() => stationCounts(sorted), [sorted]);
  const finished = sorted.filter((j) => justFinished(j));
  const jam = trafficJam(counts);
  // Left alone, a column someone scrolled goes back to its top, where the next job to leave is.
  const board = useRef(null);
  useEffect(() => {
    let t = null;
    const again = () => { clearTimeout(t); t = setTimeout(() => board.current?.querySelectorAll('.st-cards').forEach((c) => c.scrollTo({ top: 0, behavior: 'smooth' })), IDLE_MS); };
    window.addEventListener('pointerdown', again);
    return () => { clearTimeout(t); window.removeEventListener('pointerdown', again); };
  }, []);
  // While most stations are empty, the crowded one takes their room: two cards side by side.
  const most = Math.max(...Object.values(counts));
  const empty = STATIONS.filter((s) => !counts[s.key]).length;
  const wide = most > FULL_CARDS + 1 && empty >= 2 ? STATIONS.find((s) => counts[s.key] === most).key : null;
  const columns = wide ? { gridTemplateColumns: STATIONS.map((s) => `minmax(0, ${s.key === wide ? 2.1 : counts[s.key] ? 1 : 0.82}fr)`).join(' ') } : undefined;
  return (
    <div className="st-board" style={columns} ref={board}>
      {STATIONS.map((s) => {
        const list = sorted.filter((j) => jobStations(j).current === s.key);
        const fits = s.key === wide ? 4 : FULL_CARDS;
        const full = list.length > FULL_CARDS + 1 ? fits : list.length;
        return (
          <section key={s.key} className={`st-col st-${s.key}${s.key === wide ? ' wide' : ''}${wide && !list.length ? ' empty' : ''}`} aria-label={s.label}>
            <header className={s.key === jam ? 'st-jam' : undefined}><StationIcon station={s.key} size={84} /><span>{s.label}</span><b>{counts[s.key]}</b>{s.key === jam && <><FactIcon name="jam" color="currentColor" /><span className="st-sr">Jobs are piling up here</span></>}</header>
            <div className="st-cards">
              {s.key === 'out' && finished.map((j) => <button key={j.id} type="button" className="st-done-card" onClick={() => onOpen(j.id)}><FactIcon name="flag" size={44} color="currentColor" /><span className="st-sr">Finished: </span>{nameParts(j).who}</button>)}
              {list.map((j, i) => <JobCard key={j.id} job={j} today={today} onOpen={onOpen} mini={i >= full} />)}
              {list.length === 0 && !(s.key === 'out' && finished.length > 0) && <div className="st-empty"><StationIcon station={s.key} size={150} /><span>No jobs</span></div>}
            </div>
          </section>
        );
      })}
    </div>
  );
}

// A phone number at the end of the text goes on its own line, so it is never broken in two.
const PHONE = /^(.*?)[\s,:]*(\+?1?[\s.-]*\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}.*)$/;

function Fact({ icon, label, arrives, children }) {
  const phone = icon === 'phone' && PHONE.exec(children);
  return (
    <div className="st-fact">
      <span className="st-fact-pic"><FactIcon name={icon} size={56} />{arrives && <em><FactIcon name="truck" size={26} color="currentColor" /></em>}</span>
      <div><small>{label}</small><strong>{phone ? <>{phone[1]} <span className="st-phone">{phone[2]}</span></> : children}</strong></div>
    </div>
  );
}

function JobScreen({ job, today, onBack, onStep, notSaved }) {
  const { stations, current } = jobStations(job);
  const [picked, setPicked] = useState(null); // a station looked at by hand; otherwise the one the job is at
  const [held, setHeld] = useState(null); // the station of the step just saved, kept in view for a moment so its tick is seen
  const [busy, setBusy] = useState(null);
  const [last, setLast] = useState(null); // the step just finished, for Undo
  const [asking, setAsking] = useState(null); // a question in the middle of the screen: { kind: 'undo' | 'load' | 'finish', name, label }
  const [hint, setHint] = useState(null); // why a tap did nothing: the step to do (or undo) first
  const timers = useRef({});
  const quietUntil = useRef(0);
  useEffect(() => { const t = timers.current; return () => Object.values(t).forEach(clearTimeout); }, []);
  const later = (key, ms, fn) => { clearTimeout(timers.current[key]); timers.current[key] = setTimeout(fn, ms); };

  const station = stations.find((s) => s.key === (picked ?? held ?? current)) ?? stations[stations.length - 1];
  // A second tap of a gloved hand must not land on a tile that has just appeared under it.
  useEffect(() => { quietUntil.current = Date.now() + QUIET_MS; }, [station.key]);

  async function save(name, label, done) {
    if (busy) return;
    const at = STATIONS.find((s) => s.steps.some((d) => d.name === name || d.na === name))?.key ?? station.key;
    setBusy(name); setAsking(null); setHint(null); setLast(null);
    setHeld(at); setPicked(null); clearTimeout(timers.current.held);
    const saved = await onStep(job, name, done, label);
    setBusy(null);
    later('held', saved ? HOLD_MS : 0, () => setHeld(null));
    if (saved && done) { setLast({ name, label, station: at }); later('undo', UNDO_MS, () => setLast(null)); }
  }

  function tap(st) {
    if (busy || Date.now() < quietUntil.current) return;
    const point = (h) => { setLast(null); setHint(h); later('hint', HINT_MS, () => setHint(null)); };
    if (st.locked) { point({ icon: 'lock', name: st.waitingName, label: st.waitingFor, at: st.waitingAt }); return; }
    if (!st.done) {
      const kind = { Loaded: 'load', 'Punch list done': 'finish' }[st.name];
      if (kind) setAsking({ kind, name: st.name, label: st.label }); else save(st.name, st.label, true);
      return;
    }
    if (st.passed) return;
    if (!st.canUndo) { point({ icon: 'undo', name: st.undoFirst.name, label: st.undoFirst.label, at: st.undoFirst.at }); return; }
    setAsking({ kind: 'undo', name: st.na?.on ? st.na.name : st.name, label: st.label });
  }

  function none(st) {
    if (!busy && Date.now() >= quietUntil.current) save(st.na.name, st.label, true);
  }

  const due = dueInfo(job, today);
  const distinct = (k) => [...new Set((job.installs ?? []).map((e) => e[k]).filter(Boolean))];
  const date = (d) => (d?.on ? `${fmt(d.on, DAY)} ${fmt(d.on, DATE)}` : d?.text);
  const hardware = job.hardware ?? [];
  const nextStep = station.steps.find((s) => !s.done && !s.locked)?.name; // the one drawn biggest

  return (
    <div className="st-job">
      <header className="st-job-head">
        <button type="button" className="st-back" onClick={onBack} aria-label="Back to all jobs"><FactIcon name="back" size={60} color="currentColor" /></button>
        <h1><JobName job={job} /></h1>
        <DueBadge due={due} big />
      </header>
      <nav className="st-line" aria-label="Stations">
        {stations.map((s) => (
          <button key={s.key} type="button" className={`st-stop st-${s.key} ${s.state}${s.key === station.key ? ' open' : ''}${hint && s.key !== station.key && s.key === hint.at ? ' nudge' : ''}${last?.station === s.key ? ' just' : ''}`} onClick={() => setPicked(s.key)} aria-pressed={s.key === station.key}>
            <span className="st-disc"><StationIcon station={s.key} size={76} />{s.state === 'done' && <em><FactIcon name="check" size={26} color="currentColor" /></em>}</span>
            <span>{s.label}</span>
          </button>
        ))}
      </nav>
      <div className="st-job-body">
        <div key={station.key} className={`st-tiles st-${station.key}`}>
          {station.steps.map((st) => {
            const naOn = Boolean(st.na?.on);
            const state = st.done ? 'done' : st.locked ? 'locked' : 'ready';
            const canNone = st.na && state === 'ready';
            const cls = ['st-tile', state, st.name === nextStep && 'next', naOn && 'na', st.passed && 'passed', busy === st.name && 'busy', hint?.name === st.name && 'nudge', last?.name === st.name && 'just'];
            return (
              <div key={st.name} className={`st-tile-wrap${st.name === nextStep ? ' next' : ''}${canNone ? ' st-half' : ''}`}>
                <button type="button" className={cls.filter(Boolean).join(' ')} disabled={!job.rowId} aria-pressed={st.done} onClick={() => tap(st)}>
                  <span className="st-pic"><StepIcon step={naOn ? st.na.name : st.name} station={station.key} size={200} /></span>
                  <span className="st-tile-name">{st.label}</span>
                  {state === 'ready' && <span className="st-tap" aria-hidden="true"><FactIcon name="hand" size={44} color="currentColor" /><i /></span>}
                  {st.done && <em className="st-check"><FactIcon name={naOn ? 'minus' : 'check'} size={48} color="currentColor" /></em>}
                  {state === 'locked' && <em className="st-lock"><FactIcon name="lock" size={44} color="currentColor" /></em>}
                </button>
                {canNone && <button type="button" className={`st-none${busy === st.na.name ? ' busy' : ''}`} onClick={() => none(st)}><span className="st-pic"><StepIcon step={st.na.name} station={station.key} size={120} /></span>None on this job</button>}
              </div>
            );
          })}
        </div>
        <aside className="st-facts">
          {distinct('address').map((v) => <Fact key={v} icon="pin" label="Address">{v}</Fact>)}
          {distinct('contact').map((v) => <Fact key={v} icon="phone" label="Contact">{v}</Fact>)}
          {job.paintColor && <Fact icon="paint" label="Paint / stain">{job.paintColor}</Fact>}
          {job.pvcTapeColor && <Fact icon="tape" label="Edge band">{job.pvcTapeColor}</Fact>}
          {date(job.paintArrives) && <Fact icon="paint" label="Paint arrives" arrives>{date(job.paintArrives)}</Fact>}
          {date(job.doorsArrive) && <Fact icon="door" label="Doors arrive" arrives>{date(job.doorsArrive)}</Fact>}
          {hardware.length === 0 && <Fact icon="hardware" label="Hardware">No order</Fact>}
          {hardware.length > 0 && (
            <div className="st-hardware">
              <h2><FactIcon name="hardware" size={48} /> Hardware</h2>
              {hardware.map((o, i) => (
                <div key={o.id ?? i}>
                  {hardwareReceived(o)
                    ? <p className="st-in"><FactIcon name="check" size={32} color="currentColor" /> Here</p>
                    : <p className="st-coming"><FactIcon name="truck" size={32} color="currentColor" /> Coming</p>}
                  {o.parts.map((p, k) => <p key={p.id ?? k}><b>{p.qty ?? '–'}</b>{p.name}</p>)}
                  {o.notes && <p className="st-note">{o.notes}</p>}
                </div>
              ))}
            </div>
          )}
        </aside>
      </div>
      {/* One message at a time in the space under the steps. */}
      {notSaved}
      {!notSaved && hint && (
        <button type="button" className="st-hint" onClick={() => { setPicked(hint.at); setHint(null); }}>
          <FactIcon name={hint.icon} color="currentColor" /><FactIcon name="next" color="currentColor" /><StepIcon step={hint.name} station={hint.at} size={76} /><span>{hint.icon === 'undo' ? 'Undo first: ' : 'First: '}{hint.label}</span>
        </button>
      )}
      {!notSaved && !hint && last && (
        <div className="st-bar good" role="status"><StepIcon step={last.name} station={last.station} size={76} /><span><FactIcon name="check" size={40} color="currentColor" /> {last.label}</span><button type="button" onClick={() => save(last.name, last.label, false)}><FactIcon name="undo" size={48} color="currentColor" /> Undo</button></div>
      )}
      {asking?.kind === 'load' && <LoadCheck onYes={() => save(asking.name, asking.label, true)} onClose={() => setAsking(null)} />}
      {asking?.kind === 'undo' && (
        <Ask title={asking.label} question="Done?" picture={<StepIcon step={asking.name} station={station.key} size={200} />} onClose={() => setAsking(null)}>
          <button type="button" className="yes" onClick={() => save(asking.name, asking.label, false)}><FactIcon name="undo" size={48} color="currentColor" /> Not done</button>
          <button type="button" onClick={() => setAsking(null)}><FactIcon name="check" size={48} color="currentColor" /> Done</button>
        </Ask>
      )}
      {asking?.kind === 'finish' && (
        <Ask title={asking.label} question="Job finished?" picture={<StepIcon step={asking.name} station={station.key} size={200} />} onClose={() => setAsking(null)}>
          <button type="button" className="yes" onClick={() => setAsking(null)}><FactIcon name="back" size={48} color="currentColor" /> Not yet</button>
          <button type="button" onClick={() => save(asking.name, asking.label, true)}><FactIcon name="flag" size={48} color="currentColor" /> Finished</button>
        </Ask>
      )}
    </div>
  );
}

// A box over the screen. Touching beside it, or Escape, closes it and changes nothing.
function Over({ className, label, onClose, children }) {
  const box = useRef(null);
  useEffect(() => {
    box.current?.focus();
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className={className} role="dialog" aria-modal="true" aria-label={label} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={box} tabIndex={-1}>{children}</div>
    </div>
  );
}

function Ask({ title, question, picture, onClose, children }) {
  return <Over className="st-ask" label={`${title}: ${question}`} onClose={onClose}>{picture}<h2>{title}<br />{question}</h2>{children}</Over>;
}

// A look round before the truck leaves. Nothing here is stored; a job without a sink simply leaves the sink alone.
const LOAD = [['cabinets', 'Cabinets'], ['crown', 'Crown and fillers'], ['sink', 'Sink'], ['microwave', 'Microwave']];
function LoadCheck({ onYes, onClose }) {
  const [on, setOn] = useState({});
  return (
    <Over className="st-load" label="Everything on the truck?" onClose={onClose}>
      <h2>Everything on the truck?</h2>
      {LOAD.map(([key, label]) => (
        <button key={key} type="button" aria-pressed={Boolean(on[key])} onClick={() => setOn((o) => ({ ...o, [key]: !o[key] }))}>
          <FactIcon name={key} size={190} />{label}{on[key] && <em><FactIcon name="check" color="currentColor" /></em>}
        </button>
      ))}
      <button type="button" className="go" disabled={!on.cabinets} onClick={onYes}><FactIcon name="truck" size={80} color="currentColor" /> Loaded</button>
    </Over>
  );
}

// Stays up until it is saved or put away, on the board as well: the person may have walked off thinking it was saved.
function NotSaved({ failed, onRetry, onDismiss }) {
  const at = STATIONS.find((s) => s.steps.some((d) => d.name === failed.step || d.na === failed.step))?.key;
  return (
    <div className="st-bar bad" role="alert">
      <StepIcon step={failed.step} station={at} size={76} />
      <span><FactIcon name="wifiOff" size={44} color="currentColor" /> Not saved: {nameParts(failed.job).who}, {failed.label}</span>
      <button type="button" onClick={onRetry}><FactIcon name="retry" size={48} color="currentColor" /> Try again</button>
      <button type="button" className="shut" onClick={onDismiss} aria-label="Close"><FactIcon name="close" size={48} color="currentColor" /></button>
    </div>
  );
}

export default function ShopTouch({ jobs, today, loadedAt, offline, onStep, onRetry, failed, onRetrySave, onDismiss }) {
  const [openId, setOpenId] = useState(null);
  const open = openId && jobs?.find((j) => j.id === openId);
  const idle = useRef(null);
  const homeIn = (ms) => { clearTimeout(idle.current); idle.current = setTimeout(() => setOpenId(null), ms); };

  // A job left open goes back to the board, so the next person never ticks someone else's job by mistake.
  useEffect(() => {
    if (!openId) return;
    const again = () => homeIn(IDLE_MS);
    again();
    window.addEventListener('pointerdown', again);
    return () => { clearTimeout(idle.current); window.removeEventListener('pointerdown', again); };
  }, [openId]);

  async function step(...args) {
    clearTimeout(idle.current); // never leave the job while its tick is being saved
    const saved = await onStep(...args);
    homeIn(saved ? AFTER_TICK_MS : IDLE_MS);
    return saved;
  }

  // The answer may have been lost after the tick was saved; once the fresh list shows it, there is nothing to report.
  const lost = failed && jobs?.find((j) => j.id === failed.job.id);
  const notSaved = lost && (lost.steps[failed.step] === true) !== failed.done
    ? <NotSaved failed={failed} onRetry={onRetrySave} onDismiss={onDismiss} /> : null;

  return (
    <div className="st">
      {offline && <button type="button" className="st-offline" onClick={onRetry}><FactIcon name="wifiOff" size={44} color="currentColor" /><span>No connection. {loadedAt ? `Last updated ${loadedAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.` : ''} Tap to try again.</span><FactIcon name="retry" size={44} color="currentColor" /></button>}
      {!jobs && !offline && <p className="st-wait">Loading…</p>}
      {jobs && (open
        ? <JobScreen key={open.id} job={open} today={today} onBack={() => setOpenId(null)} onStep={step} notSaved={notSaved} />
        : <><Board jobs={jobs} today={today} onOpen={setOpenId} />{notSaved && <div className="st-over-board">{notSaved}</div>}</>)}
    </div>
  );
}
