import { useEffect, useMemo, useRef, useState } from 'react';
import { STATIONS, WOOD, WOODS, byInstallDate, dueInfo, hardwareParts, hardwareReceived, ownNote, jobNeeds, jobStations, justFinished, openPunch, orderLines, orderSeen, orderState, readShort, readyTarget, stationCounts, stuckDays, trafficJam, writeShort } from './shopStages.js';
import { FactIcon, SignalIcon, StationIcon, StepIcon } from './shopIcons.jsx';
import { nameParts, placesOf, visitsClosedBy } from './jobRules.js';
import { newId } from './usePortalJobs.js';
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

function JobName({ job, mini }) {
  const { who, rooms, number } = nameParts(job);
  return <>{!mini && number && <span className="st-num"># {number}</span>}<span className="st-who">{who}</span>{!mini && rooms && <span className="st-rooms">{rooms}</span>}</>;
}

// When the job leaves. The outline of the sign and the color of the band both carry the message; the words repeat it.
// ready: the day it has to be finished here (readyTarget).
function DueBadge({ due, ready, today, big, mini, rooms }) {
  const level = due?.level ?? 'none';
  const [n, word] = !due ? [null, 'No date'] : level === 'ready' ? [null, 'Ready'] : level === 'punch' ? [null, 'Punch list'] : level === 'old' ? [null, 'Old date'] : dayParts(due.days);
  return (
    <span className={`st-due ${level}${big ? ' big' : ''}${mini ? ' mini' : ''}`}>
      <SignalIcon level={level} size={big ? 68 : mini ? 40 : 60} />
      <span className="st-when">
        {!due && rooms ? <><span className="st-rooms">{rooms}</span><span className="st-sr">{word}</span></> : <span className="st-days">{n != null && <b>{n}</b>} {word}</span>}
        {due?.on && !mini && (
          <span className="st-date"><FactIcon name={due.kind === 'Delivery' ? 'truck' : 'house'} size={28} color="currentColor" /> {fmt(due.on, DAY)} {fmt(due.on, DATE)}</span>
        )}
      </span>
      {ready && <span className="st-date st-ready">{ready < today ? <SignalIcon level="late" size={32} /> : <FactIcon name="flag" size={28} color="currentColor" />} Ready by {fmt(ready, DAY)} {fmt(ready, DATE)}</span>}
    </span>
  );
}

// What a job is still waiting for, read out by a screen reader; the card shows the picture.
const NEEDS = { materials: 'Materials not here', doors: 'Doors not here', hardware: 'Hardware not here', paint: 'Paint not here', crown: 'Crown and fillers not done' };
const NEED_ICON = { doors: 'door' };

function JobCard({ job, today, onOpen, mini }) {
  const { stations, current } = jobStations(job);
  const here = stations.find((s) => s.key === current);
  const next = here?.steps.find((s) => !s.done && !s.locked);
  const due = dueInfo(job, today);
  const stuck = stuckDays(job);
  const needs = jobNeeds(job, today);
  const left = openPunch(job); // while someone has to go back, the punch list is what is next
  const visit = job.visit ?? null;
  const later = left > 0 && Boolean(next || current !== 'out'); // still in the shop, with something on the punch list already
  const nextPic = next ? <StepIcon step={next.name} station={current} size={64} /> : left && current === 'out' ? <StepIcon step="Punch list done" station="out" size={64} /> : null;
  if (mini) {
    return (
      <button type="button" className={`st-card mini ${due?.level ?? 'none'}`} onClick={() => onOpen(job.id)}>
        <span className="st-card-name"><JobName job={job} mini /></span>
        <DueBadge due={due} mini rooms={nameParts(job).rooms} />
        {nextPic && <span className="st-next">{nextPic}</span>}
      </button>
    );
  }
  return (
    <button type="button" className={`st-card ${due?.level ?? 'none'}`} onClick={() => onOpen(job.id)}>
      <span className="st-card-name"><JobName job={job} /></span>
      <DueBadge due={due} ready={readyTarget(job, due)} today={today} />
      <span className="st-card-foot">
        {nextPic && <span className="st-next">{nextPic} {next ? next.label : `${left} to do`}</span>}
        <span className="st-pips" aria-label={`${here?.steps.filter((s) => s.done).length ?? 0} of ${here?.steps.length ?? 0} done here`}>
          {here?.steps.map((s) => <i key={s.name} className={s.done ? 'on' : ''} />)}
        </span>
      </span>
      {(needs.length > 0 || later) && (
        <span className="st-needs">
          {later && <span className="st-need fix"><StepIcon step="Punch list done" station="out" size={40} /><span className="st-sr">Punch list: </span>{left} to do{visit?.on ? ` · ${fmt(visit.on, DATE)}` : ''}</span>}
          {needs.map((n) => <span key={n.kind} className={`st-need${n.state ? ' late' : ''}`}><span className="st-sr">{NEEDS[n.kind]}</span>{n.state && <SignalIcon level="late" size={36} />}<FactIcon name={NEED_ICON[n.kind] ?? n.kind} color="currentColor" /> {n.state === 'short' ? 'Short' : n.on ? fmt(n.on, DATE) : n.kind === 'crown' ? '' : '?'}</span>)}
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

// Materials, hardware and doors: what came in. The whole row is the button.
const ORDERS = { materials: ['materials', 'Materials'], hardware: ['hardware', 'Hardware'], doors: ['door', 'Doors, drawers'] };
function OrderRow({ line, today, busy, just, lacking = '', onTap }) {
  const state = orderState(line, today);
  const [icon, label] = ORDERS[line.kind];
  const on = line.dueOn ? `${fmt(line.dueOn, DAY)} ${fmt(line.dueOn, DATE)}` : line.dueText ?? 'Ordered';
  const words = { none: 'None on this job', here: 'Here', short: lacking || `Missing: ${line.shortNote}`, late: `Late: ${on}`, coming: on, unordered: 'Not ordered' }[state];
  return (
    <button type="button" className={`st-order ${state}${busy ? ' busy' : ''}${just ? ' just' : ''}`} aria-pressed={state === 'here'} disabled={state === 'none'} onClick={() => onTap(line, state)}>
      <span className="st-fact-pic"><FactIcon name={icon} size={56} /></span>
      <span className="st-order-text"><strong>{label}</strong><small>{state === 'coming' && <FactIcon name="truck" size={28} color="currentColor" />}{(state === 'late' || state === 'short') && <SignalIcon level="late" size={32} />}{words}</small></span>
      {state === 'here' ? <em className="st-check"><FactIcon name="check" size={48} color="currentColor" /></em>
        : state === 'none' ? <em className="st-check"><FactIcon name="minus" size={48} color="currentColor" /></em>
          : <span className="st-here"><FactIcon name="hand" size={44} color="currentColor" />Here</span>}
    </button>
  );
}

// What is left to fix, one big line each.
function PunchList({ items, busy, nudge, onTap }) {
  return (
    <section className={`st-punch${nudge ? ' nudge' : ''}`} aria-label="Punch list">
      {items.map((i) => (
        <button key={i.id} type="button" className={`${i.done ? 'done' : ''}${busy === i.id ? ' busy' : ''}`} aria-pressed={i.done} onClick={() => onTap(i)}>
          <i>{i.done && <FactIcon name="check" size={48} color="currentColor" />}</i><span>{i.text}</span>
        </button>
      ))}
    </section>
  );
}

// The punch list of a job that is still at another station, and the day someone goes back. The whole row leads there.
function ToPunch({ left, visit, open, onOpen }) {
  return (
    <button type="button" className="st-order st-to-punch" disabled={open} onClick={onOpen}>
      <span className="st-fact-pic"><StepIcon step="Punch list done" station="out" size={56} /></span>
      <span className="st-order-text"><strong>Punch list</strong><small>{left ? `${left} to do` : 'Going back'}</small>{visit?.on && <small><FactIcon name="house" size={28} color="currentColor" /> {fmt(visit.on, DATE)}</small>}</span>
      {!open && <span className="st-here"><FactIcon name="next" size={44} color="currentColor" /></span>}
    </button>
  );
}

function JobScreen({ job, today, onBack, onStep, onHere, onShort, onCount, onItem, notSaved }) {
  const { stations, current } = jobStations(job);
  const [picked, setPicked] = useState(null); // a station looked at by hand; otherwise the one the job is at
  const [held, setHeld] = useState(null); // the station of the step just saved, kept in view for a moment so its tick is seen
  const [busy, setBusy] = useState(null);
  const [last, setLast] = useState(null); // what was just finished, for Undo: { name, label, station, icon, undo }
  const [asking, setAsking] = useState(null); // a question in the middle of the screen: { kind: 'undo' | 'load' | 'visit' | 'finish' | 'wood' | 'count', name, label, icon, undo }
  const latest = useRef(job); // an Undo is tapped after the job has changed
  useEffect(() => { latest.current = job; }, [job]);
  const [hint, setHint] = useState(null); // why a tap did nothing: the step to do (or undo) first
  const timers = useRef({});
  const quietUntil = useRef(0);
  useEffect(() => { const t = timers.current; return () => Object.values(t).forEach(clearTimeout); }, []);
  const later = (key, ms, fn) => { clearTimeout(timers.current[key]); timers.current[key] = setTimeout(fn, ms); };

  const station = stations.find((s) => s.key === (picked ?? held ?? current)) ?? stations[stations.length - 1];
  // A second tap of a gloved hand must not land on a tile that has just appeared under it.
  useEffect(() => { quietUntil.current = Date.now() + QUIET_MS; }, [station.key]);

  // go(done) saves; the same call the other way round is the Undo.
  async function run({ name, label, station: at, icon, go }, done) {
    if (busy) return;
    setBusy(name); setAsking(null); setHint(null); setLast(null);
    if (at) { setHeld(at); setPicked(null); clearTimeout(timers.current.held); }
    const saved = await go(done);
    setBusy(null);
    if (at) later('held', saved ? HOLD_MS : 0, () => setHeld(null));
    if (saved && done) { setLast({ name, label, station: at, icon, undo: () => run({ name, label, station: at, icon, go }, false) }); later('undo', UNDO_MS, () => setLast(null)); }
  }

  // "Wood here" and the Materials line say the same thing, so taking either back takes back both.
  async function undoWood() {
    const now = latest.current;
    if (now.steps[WOOD] && !(await onStep(now, WOOD, false, 'Wood here'))) return false;
    return !now.orders?.find((o) => o.kind === 'materials')?.here || onHere(now, 'materials', false, 'Materials');
  }

  function save(name, label, done) {
    const at = STATIONS.find((s) => s.steps.some((d) => d.name === name || d.na === name))?.key ?? station.key;
    // Wood that was missing: the materials line says that all of it is here now, and that counts as the step.
    const missing = name === WOOD && Boolean(shortOf(latest.current));
    const came = missing && materialsOf(latest.current).here;
    return run({ name, label, station: at, icon: <StepIcon step={name} station={at} size={200} />, go: (on) => (missing ? onHere(latest.current, 'materials', on, 'Materials', came) : name === WOOD && !on ? undoWood() : onStep(latest.current, name, on, label)) }, done);
  }

  // What wood is missing. Nothing on the list any more puts the line back as it was.
  const askWood = () => setAsking({ kind: 'wood', note: shortOf(latest.current) ?? '', seen: orderSeen(materialsOf(latest.current)) });
  function saveShort(note, { note: old, seen }) {
    if (note === old) { setAsking(null); return; }
    const label = note ? `Missing: ${note}` : 'Nothing missing';
    run({ name: 'short', label, station: station.key, icon: <span className="st-ask-pic"><FactIcon name="materials" size={150} /></span>, go: (on) => { const now = on ? note : old; return onShort(latest.current, now, now ? 'Some missing' : 'Nothing missing', on ? seen : undefined); } }, true);
  }

  // How many of each hardware part came in. Undo sends the counts as they were.
  const askCount = () => { const line = latest.current.orders.find((o) => o.kind === 'hardware'); setAsking({ kind: 'count', parts: hardwareParts(latest.current, line), line, note: orderState(line, today) === 'short' ? ownNote(line) : '' }); };
  function saveCount(counts, { parts, line }) {
    const all = parts.every((p) => counts[p.id] >= p.need);
    const none = parts.every((p) => !counts[p.id]);
    const label = all ? 'Hardware' : none ? 'Hardware not here' : 'Hardware, some missing';
    const id = newId();
    const to = parts.map((p) => ({ id: p.id, came: counts[p.id], was: p.came }));
    run({ name: 'hardware', label, station: station.key, icon: <span className="st-ask-pic"><FactIcon name="hardware" size={150} /></span>, go: (on) => onCount(latest.current, on ? { id, parts: to, seen: orderSeen(line) } : { undo: id }, label) }, true);
  }

  const point = (h) => { setLast(null); setHint(h); later('hint', HINT_MS, () => setHint(null)); };

  function tapOrder(line, state) {
    if (busy || Date.now() < quietUntil.current) return;
    const [pic, label] = ORDERS[line.kind];
    const wood = line.kind === 'materials';
    const held = wood && state === 'here' && stations[0].steps.find((s) => s.name === WOOD)?.undoFirst;
    const parts = line.kind === 'hardware' ? hardwareParts(job, line) : [];
    const it = { name: line.kind, label, station: station.key, icon: <span className="st-ask-pic"><FactIcon name={pic} size={150} /></span>, go: (on) => (wood && !on && state !== 'short' ? undoWood() : !on && parts.length ? onCount(latest.current, { id: newId(), parts: hardwareParts(latest.current).map((p) => ({ id: p.id, came: 0, was: p.came })), seen: orderSeen(line) }, label) : onHere(latest.current, line.kind, on, label, state === 'short' && line.here)) };
    if (parts.length && state !== 'here') { askCount(); return; }
    if (state === 'here') setAsking({ kind: 'undo', name: line.kind, label, icon: it.icon, question: 'Here?', no: 'Not here', yes: 'Here', undo: held ? null : () => run(it, false), some: wood ? askWood : parts.length ? askCount : null });
    else run(it, true);
  }

  function tapItem(item) {
    if (busy || Date.now() < quietUntil.current) return;
    const over = visitsClosedBy(job.visits, job.punch, item);
    const it = { name: item.id, label: item.text, station: 'out', icon: <StepIcon step="Punch list done" station="out" size={200} />, go: (on) => onItem(latest.current, item, on, over) };
    if (item.done) setAsking({ kind: 'undo', name: item.id, label: item.text, icon: it.icon, undo: () => run(it, false) });
    // The last line closes the return visit, so that is asked first: lines are also ticked while the parts are being packed.
    else if (over.length) setAsking({ kind: 'visit', name: item.id, label: item.text, icon: it.icon, go: () => run({ ...it, label: 'Visit done' }, true) });
    else run(it, true);
  }

  function tap(st) {
    if (busy || Date.now() < quietUntil.current) return;
    if (st.locked) { point({ icon: 'lock', name: st.waitingName, label: st.waitingFor, at: st.waitingAt }); return; }
    if (!st.done) {
      const kind = { Loaded: 'load', 'Punch list done': 'finish' }[st.name];
      if (kind) setAsking({ kind, name: st.name, label: st.label }); else save(st.name, st.label, true);
      return;
    }
    const byOrder = st.name === WOOD && st.passed && job.orders?.find((o) => o.kind === 'materials')?.here;
    if (st.passed && !byOrder && st.name === WOOD && job.orders && !materialsOf(job).notNeeded) { askWood(); return; } // cut without a tick here: only what is missing can be said
    if (st.passed && !byOrder) return;
    if (byOrder ? st.undoFirst : !st.canUndo) { point({ icon: 'undo', name: st.undoFirst.name, label: st.undoFirst.label, at: st.undoFirst.at }); return; }
    const name = st.na?.on ? st.na.name : st.name;
    setAsking({ kind: 'undo', name, label: st.label, icon: <StepIcon step={name} station={station.key} size={200} />, undo: () => save(name, st.label, false) });
  }

  function none(st) {
    if (!busy && Date.now() >= quietUntil.current) save(st.na.name, st.label, true);
  }

  const woodShort = shortOf(job);
  const due = dueInfo(job, today);
  const distinct = (k) => [...new Set((job.installs ?? []).map((e) => e[k]).filter(Boolean))];
  // The portal's order lines replace what the sheet said about paint, doors and hardware coming in.
  // Wood that was ticked or cut without an order written down was there: no "Not ordered" about it.
  const woodHere = stations.some((s) => s.steps.some((x) => x.name === 'Materials Checked' && x.done));
  const orders = job.orders && orderLines(job).filter((o) => !(o.kind === 'materials' && woodHere && orderState(o, today) === 'unordered'));
  const installed = stations.at(-1).steps.some((s) => s.name === 'Installed' && s.done); // nothing left to come in
  const punch = station.key === 'out' ? job.punch ?? [] : [];
  const left = openPunch(job);
  const orOne = (list, one) => (list.length ? list : [one].filter(Boolean));
  const date = (d) => (d?.on ? `${fmt(d.on, DAY)} ${fmt(d.on, DATE)}` : d?.text);
  const hardware = job.hardware ?? [];
  const hw = job.orders?.find((o) => o.kind === 'hardware');
  const counts = new Map(hw?.here && hw.counted?.note && orderState(hw, today) === 'short' ? hardwareParts(job, hw).map((p) => [p.id, p]) : []);
  const lost = [...counts.values()].reduce((sum, p) => sum + p.need - p.came, 0);
  // Counted in the shop: how many are missing, as the list below says which, and anything the office wrote.
  const lacking = lost ? [`${lost} missing`, ownNote(hw)].filter(Boolean).join('. ') : '';
  const nextStep = station.steps.find((s) => !s.done && !s.locked)?.name; // the one drawn biggest

  return (
    <div className="st-job">
      <header className="st-job-head">
        <button type="button" className="st-back" onClick={onBack} aria-label="Back to all jobs"><FactIcon name="back" size={60} color="currentColor" /></button>
        <h1><JobName job={job} /></h1>
        <DueBadge due={due} ready={readyTarget(job, due)} today={today} big />
      </header>
      <nav className="st-line" aria-label="Stations">
        {stations.map((s) => (
          <button key={s.key} type="button" className={`st-stop st-${s.key} ${s.state}${s.key === station.key ? ' open' : ''}${hint && s.key !== station.key && s.key === hint.at ? ' nudge' : ''}${last?.station === s.key ? ' just' : ''}`} onClick={() => setPicked(s.key)} aria-pressed={s.key === station.key}>
            <span className="st-disc"><StationIcon station={s.key} size={76} />{s.state === 'done' && <em><FactIcon name="check" size={26} color="currentColor" /></em>}{s.key === 'out' && left > 0 && <b className="st-left">{left}<span className="st-sr"> to do on the punch list</span></b>}</span>
            <span>{s.label}</span>
          </button>
        ))}
      </nav>
      <div className="st-job-body">
        <div key={station.key} className={`st-tiles st-${station.key}${punch.length ? ' with-punch' : ''}`}>
          {punch.length > 0 && <PunchList items={punch} busy={busy} nudge={hint?.name === 'Punch list done'} onTap={tapItem} />}
          {station.steps.map((st) => {
            const naOn = Boolean(st.na?.on);
            const state = st.done ? 'done' : st.locked ? 'locked' : 'ready';
            const canNone = st.na && state === 'ready';
            const some = st.name === WOOD && !st.done && job.orders; // some of the wood is missing: said here, also before the folder is in
            const cls = ['st-tile', state, st.name === nextStep && 'next', naOn && 'na', st.passed && 'passed', busy === st.name && 'busy', hint?.name === st.name && 'nudge', last?.name === st.name && 'just'];
            return (
              <div key={st.name} className={`st-tile-wrap${st.name === nextStep ? ' next' : ''}${canNone || some ? ' st-half' : ''}`}>
                <button type="button" className={cls.filter(Boolean).join(' ')} disabled={!job.rowId} aria-pressed={st.done} onClick={() => tap(st)}>
                  <span className="st-pic"><StepIcon step={naOn ? st.na.name : st.name} station={station.key} size={200} /></span>
                  <span className="st-tile-name">{st.label}</span>
                  {state === 'ready' && <span className="st-tap" aria-hidden="true"><FactIcon name="hand" size={44} color="currentColor" /><i /></span>}
                  {st.done && <em className="st-check"><FactIcon name={naOn ? 'minus' : 'check'} size={48} color="currentColor" /></em>}
                  {state === 'locked' && <em className="st-lock"><FactIcon name="lock" size={44} color="currentColor" /></em>}
                </button>
                {canNone && <button type="button" className={`st-none${busy === st.na.name ? ' busy' : ''}`} onClick={() => none(st)}><span className="st-pic"><StepIcon step={st.na.name} station={station.key} size={120} /></span>None on this job</button>}
                {some && <button type="button" className={`st-none st-some${woodShort ? ' on' : ''}${busy === 'short' ? ' busy' : ''}`} disabled={!job.rowId} onClick={() => { if (!busy && Date.now() >= quietUntil.current) askWood(); }}><span className="st-pic"><SignalIcon level="late" size={100} /></span><span>{woodShort ? `Missing: ${woodShort}` : 'Some missing'}</span></button>}
              </div>
            );
          })}
        </div>
        <aside className="st-facts">
          {!installed && (left > 0 || job.visit) && <ToPunch left={left} visit={job.visit} open={station.key === 'out'} onOpen={() => setPicked('out')} />}
          {!installed && orders?.map((o) => <OrderRow lacking={o.kind === 'hardware' ? lacking : ''} key={o.kind} line={o} today={today} busy={busy === o.kind} just={last?.name === o.kind} onTap={tapOrder} />)}
          {placesOf(job).map((v, i) => <Fact key={v} icon="pin" label={i && v === job.visit?.address ? 'Address, punch list' : 'Address'}>{v}</Fact>)}
          {orOne(distinct('contact'), job.contact).map((v) => <Fact key={v} icon="phone" label="Contact">{v}</Fact>)}
          {job.paintColor && <Fact icon="paint" label="Paint / stain">{job.paintColor}</Fact>}
          {job.pvcTapeColor && <Fact icon="tape" label="Edge band">{job.pvcTapeColor}</Fact>}
          {!orders && date(job.paintArrives) && <Fact icon="paint" label="Paint arrives" arrives>{date(job.paintArrives)}</Fact>}
          {!orders && date(job.doorsArrive) && <Fact icon="door" label="Doors arrive" arrives>{date(job.doorsArrive)}</Fact>}
          {!orders && hardware.length === 0 && <Fact icon="hardware" label="Hardware">No order</Fact>}
          {hardware.length > 0 && (
            <div className="st-hardware">
              <h2><FactIcon name="hardware" size={48} /> Hardware</h2>
              {hardware.map((o, i) => (
                <div key={o.id ?? i}>
                  {!orders && (hardwareReceived(o)
                    ? <p className="st-in"><FactIcon name="check" size={32} color="currentColor" /> Here</p>
                    : <p className="st-coming"><FactIcon name="truck" size={32} color="currentColor" /> Coming</p>)}
                  {o.parts.map((p, k) => {
                    const c = counts.get(p.id);
                    return c && c.came < c.need
                      ? <p key={p.id} className="st-miss"><b><SignalIcon level="late" size={30} /> {c.qty > 0 ? `${c.came} of ${c.need}` : 'Missing'}</b><span>{p.name}</span></p>
                      : <p key={p.id ?? k}><b>{p.qty ?? '–'}</b>{p.name}</p>;
                  })}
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
        <div className="st-bar good" role="status">{last.icon}<span><FactIcon name="check" size={40} color="currentColor" /> {last.label}</span><button type="button" onClick={last.undo}><FactIcon name="undo" size={48} color="currentColor" /> Undo</button></div>
      )}
      {asking?.kind === 'load' && <LoadCheck onYes={() => save(asking.name, asking.label, true)} onClose={() => setAsking(null)} />}
      {asking?.kind === 'undo' && (
        <Ask title={asking.label} question={asking.question ?? 'Done?'} picture={asking.icon} onClose={() => setAsking(null)}>
          {asking.undo && <button type="button" className="yes" onClick={asking.undo}><FactIcon name="undo" size={48} color="currentColor" /> {asking.no ?? 'Not done'}</button>}
          <button type="button" onClick={() => setAsking(null)}><FactIcon name="check" size={48} color="currentColor" /> {asking.yes ?? 'Done'}</button>
          {asking.some && <button type="button" className="some" onClick={asking.some}><SignalIcon level="late" size={48} /> Some missing</button>}
        </Ask>
      )}
      {asking?.kind === 'count' && <PartCount parts={asking.parts} note={asking.note} onSave={(counts) => saveCount(counts, asking)} onClose={() => setAsking(null)} />}
      {asking?.kind === 'wood' && <WoodShort note={asking.note} onSave={(note) => saveShort(note, asking)} onClose={() => setAsking(null)} />}
      {asking?.kind === 'visit' && (
        <Ask title={asking.label} question="Last one. All done at the house?" picture={asking.icon} onClose={() => setAsking(null)}>
          <button type="button" className="yes" onClick={() => setAsking(null)}><FactIcon name="back" size={48} color="currentColor" /> Not yet</button>
          <button type="button" onClick={asking.go}><FactIcon name="check" size={48} color="currentColor" /> Visit done</button>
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

const materialsOf = (job) => job.orders?.find((x) => x.kind === 'materials');
/** What is missing of the materials now, or null. */
const shortOf = (job) => { const o = materialsOf(job); return o && !o.notNeeded && !o.shortArrivedOn ? o.shortNote || null : null; };

// Which sheets are missing: a tap on a wood is one more sheet. The office sees it on the job.
function WoodShort({ note, onSave, onClose }) {
  const [{ counts, other }, set] = useState(() => readShort(note));
  // The second tap of a gloved hand on the button that opened this must not add a sheet.
  const opened = useRef(Infinity);
  useEffect(() => { opened.current = Date.now(); }, []);
  const add = (wood, n) => Date.now() - opened.current >= QUIET_MS && set((s) => ({ ...s, counts: { ...s.counts, [wood]: Math.min(99, Math.max(0, (s.counts[wood] ?? 0) + n)) } }));
  const text = writeShort({ counts, other });
  return (
    <Over className="st-load st-wood" label="What wood is missing?" onClose={onClose}>
      <h2><FactIcon name="materials" size={80} /> How many sheets are missing?</h2>
      {WOODS.map((w) => {
        const n = counts[w] ?? 0;
        return (
          <div key={w} className={n ? 'on' : ''}>
            <button type="button" aria-label={`${w}: one more sheet`} onClick={() => add(w, 1)}><strong>{w}</strong><b aria-live="polite">{n || '+'}</b></button>
            {n > 0 && <button type="button" className="less" aria-label={`${w}: one sheet less`} onClick={() => add(w, -1)}><FactIcon name="minus" size={48} color="currentColor" /></button>}
          </div>
        );
      })}
      <input type="text" aria-label="Something else" placeholder="Something else" maxLength={45} value={other} onChange={(e) => set((s) => ({ ...s, other: e.target.value }))} />
      <button type="button" className="back" onClick={onClose}><FactIcon name="back" size={60} color="currentColor" /> Back</button>
      <button type="button" className="go" disabled={(!text && !note) || text.length > 200} onClick={() => onSave(text)}><FactIcon name="check" size={60} color="currentColor" /> {text.length > 200 ? 'Too long' : text || !note ? 'Save' : 'Nothing missing'}</button>
    </Over>
  );
}

// The hardware that came in, one line each. A tap on a line is all of it; minus and plus are for a few missing. With nothing
// counted yet the one button at the bottom says that everything is here, so a full delivery is one tap.
function PartCount({ parts, note, onSave, onClose }) {
  const [n, set] = useState(() => Object.fromEntries(parts.map((p) => [p.id, p.came])));
  const [touched, setTouched] = useState(false);
  const tapped = useRef({}); // a double tap on a line counts once
  const tapLine = (p) => { if (tapped.current.id === p.id && Date.now() - tapped.current.at < QUIET_MS) return; tapped.current = { id: p.id, at: Date.now() }; put(p, (v) => (v >= p.need ? 0 : p.need)); };
  const opened = useRef(Infinity); // as in WoodShort
  useEffect(() => { opened.current = Date.now(); }, []);
  const put = (p, v) => { if (Date.now() - opened.current < QUIET_MS) return; setTouched(true); set((s) => ({ ...s, [p.id]: Math.min(p.need, Math.max(0, v(s[p.id]))) })); };
  const full = parts.every((p) => n[p.id] >= p.need);
  const none = parts.every((p) => !n[p.id]);
  const wasNone = parts.every((p) => !p.came);
  const all = full || (none && wasNone && !touched);
  const lacking = parts.reduce((sum, p) => sum + p.need - n[p.id], 0);
  return (
    <Over className="st-load st-count" label="What hardware is here?" onClose={onClose}>
      <h2><FactIcon name="hardware" size={80} /> What is here?</h2>
      {note && <p className="st-count-note"><SignalIcon level="late" size={44} /> {note}</p>}
      <div className="st-count-list">
        {parts.map((p) => {
          const c = n[p.id];
          return (
            <div key={p.id} className={c >= p.need ? 'full' : c ? 'some' : ''}>
              <button type="button" className="line" aria-pressed={c >= p.need} onClick={() => tapLine(p)}><i>{c >= p.need && <FactIcon name="check" size={44} color="currentColor" />}</i><span>{p.name}</span></button>
              {p.need > 1 && <>
                <button type="button" className="step" aria-label={`${p.name}: one less`} disabled={!c} onClick={() => put(p, (v) => v - 1)}><FactIcon name="minus" size={44} color="currentColor" /></button>
                <label><input type="text" inputMode="numeric" aria-label={`${p.name}: how many are here`} value={c} onFocus={(e) => e.target.select()} onChange={(e) => { const v = Number(e.target.value.replace(/\D/g, '').slice(0, 4)); put(p, () => v); }} /><small>of {p.need}</small></label>
                <button type="button" className="step" aria-label={`${p.name}: one more`} disabled={c >= p.need} onClick={() => put(p, (v) => v + 1)}>+</button>
              </>}
            </div>
          );
        })}
      </div>
      <button type="button" className="back" onClick={onClose}><FactIcon name="back" size={60} color="currentColor" /> Back</button>
      <button type="button" className={`go${all || none ? '' : ' part'}`} disabled={!all && none && wasNone} onClick={() => { if (Date.now() - opened.current >= QUIET_MS) onSave(all ? Object.fromEntries(parts.map((p) => [p.id, p.need])) : n); }}>
        {all ? <><FactIcon name="check" size={60} color="currentColor" /> {full ? 'All here' : 'Everything came'}</> : none ? 'Nothing here' : <><SignalIcon level="late" size={60} /> Save: {lacking} missing</>}
      </button>
    </Over>
  );
}

// Stays up until it is saved or put away, on the board as well: the person may have walked off thinking it was saved.
function NotSaved({ failed, onDismiss }) {
  const at = STATIONS.find((s) => s.steps.some((d) => d.name === failed.step || d.na === failed.step))?.key;
  return (
    <div className="st-bar bad" role="alert">
      {failed.kind ? <span className="st-ask-pic"><FactIcon name={ORDERS[failed.kind][0]} size={64} /></span> : <StepIcon step={failed.item ? 'Punch list done' : failed.step} station={failed.item ? 'out' : at} size={76} />}
      {failed.changed ? <span><SignalIcon level="late" size={44} /> {failed.label} changed. Look again.</span>
        : <span><FactIcon name="wifiOff" size={44} color="currentColor" /> Not saved: {nameParts(failed.job).who}, {failed.label}</span>}
      {!failed.changed && <button type="button" onClick={failed.again}><FactIcon name="retry" size={48} color="currentColor" /> Try again</button>}
      <button type="button" className="shut" onClick={() => onDismiss(failed.key)} aria-label="Close"><FactIcon name="close" size={48} color="currentColor" /></button>
    </div>
  );
}

/** What a job says now about the thing a failed tap was for. */
const isSaved = (job, f) => (f.count ? countSaved(job, f.count) : f.note !== undefined ? (shortOf(job) ?? '') === f.note : (f.kind ? orderState(orderLines(job).find((o) => o.kind === f.kind) ?? {}, '') === 'here'
  : f.item ? job.punch?.find((i) => i.id === f.item)?.done === true : job.steps[f.step] === true) === f.done);
const countSaved = (job, { id, undo }) => { const c = job.orders?.find((o) => o.kind === 'hardware')?.counted; return undo ? c?.undone === undo : c?.id === id; };

export default function ShopTouch({ jobs, today, loadedAt, offline, onStep, onHere, onShort, onCount, onItem, onRetry, failed = [], onDismiss }) {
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

  const kept = (save) => async (...args) => {
    clearTimeout(idle.current); // never leave the job while its tick is being saved
    const saved = await save(...args);
    homeIn(saved ? AFTER_TICK_MS : IDLE_MS);
    return saved;
  };

  // The answer may have been lost after the tick was saved; once the fresh list shows it, there is nothing to report.
  const lost = failed.filter((f) => { const j = jobs?.find((x) => x.id === f.job.id); return f.changed || !j || !isSaved(j, f); }).pop();
  const notSaved = lost ? <NotSaved failed={lost} onDismiss={onDismiss} /> : null;

  return (
    <div className="st">
      {offline && <button type="button" className="st-offline" onClick={onRetry}><FactIcon name="wifiOff" size={44} color="currentColor" /><span>No connection. {loadedAt ? `Last updated ${loadedAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.` : ''} Tap to try again.</span><FactIcon name="retry" size={44} color="currentColor" /></button>}
      {!jobs && !offline && <p className="st-wait">Loading…</p>}
      {jobs && (open
        ? <JobScreen key={open.id} job={open} today={today} onBack={() => setOpenId(null)} onStep={kept(onStep)} onHere={kept(onHere)} onShort={kept(onShort)} onCount={kept(onCount)} onItem={kept(onItem)} notSaved={notSaved} />
        : <><Board jobs={jobs} today={today} onOpen={setOpenId} />{notSaved && <div className="st-over-board">{notSaved}</div>}</>)}
    </div>
  );
}
