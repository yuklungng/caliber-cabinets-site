import { useContext, useEffect, useRef, useState } from 'react';
import { unsavedWork } from '../../lib/unsavedWork.js';
import { dueInfo, hardwareParts, jobStations, orderLines, orderState, readyTarget } from './shopStages.js';
import { TEST_DEAL_ID } from './testDeal.js';
import { ORDER_LABELS, isByHand, isInstalled, missingOf, nameParts, notSavedText, openInstall, showDay, stationOf } from './jobRules.js';
import { FactIcon, StationIcon } from './shopIcons.jsx';
import { todayIso } from './weekSchedule.js';
import { Unsaved, saveKeys, signedIn, wanted } from './usePortalJobs.js';
import { typedDay, waitingValue } from './saveQueue.js';
import './officeJobs.css';

// One job on one page: dates, colors, what to order, people, punch list and return visits. Each field saves itself when it is
// left; there is no Save button. Delivery and install dates are shown only: they are set in Financial. A job typed in by hand that
// has no deal is not in Financial, so its days are set here.

/** Saving / Saved / Not saved, always in the same place. */
export function SaveState({ saver }) {
  if (saver.failed.length) return null; // the yellow bar says it
  if (saver.pending) return <span className="oj-saved" role="status">Saving…</span>;
  return <span className="oj-saved ok" role="status">{saver.saved ? '✓ Saved' : ''}</span>;
}

export function NotSavedBar({ saver, nameOf }) {
  if (!saver.failed.length) return null;
  // Pressing a button would leave the field first, and leaving it saves it: the bar would be gone before the button counts.
  const stay = (e) => e.preventDefault();
  return (
    <div className="oj oj-notsaved"><div className="oj-alarm" role="alert">
      <span>! {notSavedText(saver.failed, nameOf)}</span>
      <button type="button" className="oj-btn" onMouseDown={stay} onClick={saver.retry}>Try again</button>
      <button type="button" className="oj-btn" onMouseDown={stay} onClick={saver.dismiss}>{saver.failed.length > 1 ? `Undo ${saver.failed.length} changes` : 'Undo my change'}</button>
    </div></div>
  );
}

/**
 * A text or date field that saves when it is left. draft: what is being typed. After that the change is among the unsaved ones
 * (onSave.key), which the field shows until it is saved, also when the page was left and opened again in between.
 * fixed: the day comes from elsewhere, so there is no "Clear". onClear: told when a day is taken away. onUndo: saves it when it is put back, instead of onSave.
 */
export function Field({ label, value, onSave, type = 'text', lines, today, max = 300, className = '', placeholder, fixed, onClear, onUndo }) {
  const { unsaved, undone, resets } = useContext(Unsaved);
  const waiting = unsaved.find((u) => u.key === onSave.key);
  const [draft, setDraft] = useState(null);
  const [note, setNote] = useState(''); // why a day was not taken
  const [seen, setSeen] = useState(resets);
  if (seen !== resets) { setSeen(resets); if (undone.includes(onSave.key)) setDraft(null); } // "Undo" was for this field
  const saved = waitingValue(waiting) ?? value ?? ''; // the newest change counts, so typing the old value again is a change too
  const keyed = useRef(false); // the day is being typed, not picked
  const dirty = draft !== null && draft !== saved;
  useEffect(() => { // closing the page or signing out asks first
    if (!dirty) return undefined;
    unsavedWork.drafts += 1;
    return () => { unsavedWork.drafts -= 1; };
  }, [dirty]);
  const picked = useRef(null); // the timer of a day picked in the calendar
  const unsent = useRef(null); // sends what is still in the field
  const [by] = useState(signedIn);
  const [cleared, setCleared] = useState(''); // the day that "Clear" took away, for "Undo"
  const send = (v, out = onSave) => { clearTimeout(picked.current); if (v) setCleared(''); unsent.current = null; setDraft(null); setNote(''); out(type === 'date' ? v || null : v); };
  const tidy = (v) => (type === 'date' ? typedDay(v) : lines ? v.trim() : v.replace(/\s+/g, ' ').trim()); // null: not a day
  useEffect(() => {
    unsent.current = dirty ? () => { const v = tidy(draft); if (v !== null && v !== saved && wanted(onSave.key, resets, by)) send(v); } : null;
  });
  // The field can go away without being left first, such as on a phone. What was typed is saved then too.
  useEffect(() => () => { clearTimeout(picked.current); unsent.current?.(); }, []);
  const change = (v) => {
    setDraft(v); setNote('');
    clearTimeout(picked.current);
    // A day picked in the calendar is saved after a second, so that looking for it with the arrow keys saves only the last. While one is typed over another, every part makes a day that nobody chose,
    // and so does turning the wheels on a phone: those wait until the field is left.
    if (type === 'date' && !keyed.current && !globalThis.matchMedia?.('(pointer: coarse)').matches && typedDay(v) === v && v !== saved) picked.current = setTimeout(() => unsent.current?.(), 1000);
  };
  const leaveDay = (input) => {
    // The browser gives an unfinished day as an empty one. That must not take the saved day away.
    if (input.validity.badInput) { input.value = saved; clearTimeout(picked.current); setDraft(null); setNote(saved ? 'That day was not complete. The old one is still here.' : 'That day was not complete. Type it again.'); return; }
    if (draft === null || draft === saved) { setDraft(null); return; }
    const v = draft && typedDay(draft);
    if (v === null) setNote('Not saved. Check the year.'); else if (v === saved) setDraft(null); else send(v);
  };
  const shown = draft ?? saved;
  const clear = () => {
    clearTimeout(picked.current); keyed.current = false;
    setCleared(typedDay(shown) ?? saved); onClear?.();
    if (saved) send(''); else { unsent.current = null; setDraft(null); setNote(''); }
  };
  const leave = (e) => {
    if (type === 'date') { keyed.current = false; leaveDay(e.target); return; }
    if (draft === null) return;
    const v = tidy(draft);
    if (v === saved) setDraft(null); else send(v);
  };
  const props = { value: shown, placeholder, onChange: (e) => change(e.target.value), onBlur: leave };
  return (
    <label className={`oj-field ${className}${waiting?.failed || note ? ' bad' : ''}${dirty ? ' typing' : ''}`}>
      <span>{label}</span>
      <span className="oj-with">
        {lines ? <textarea maxLength={max} {...props} /> : <input type={type} maxLength={type === 'date' ? undefined : max} {...props} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); else if (/^(\d|Backspace|Delete|ArrowUp|ArrowDown|Unidentified)$/.test(e.key)) keyed.current = true; }} />}
        {/* Each has its own key: leaving the field can change the button under the finger, and the tap must not count for the new one. */}
        {type === 'date' && (shown || saved
          ? !fixed && <button key="clear" type="button" className="oj-btn plain" aria-label={`Clear: ${label}`} onClick={clear}>Clear</button>
          : cleared ? <button key="undo" type="button" className="oj-btn plain" aria-label={`Undo clearing: ${label}`} onClick={() => send(cleared, onUndo)}>Undo</button>
            : today && <button key="today" type="button" className="oj-btn" onClick={() => send(todayIso())}>Today</button>)}
      </span>
      {note && <span className="oj-why" role="alert">! {note}</span>}
    </label>
  );
}

/** A tick box. It shows what was tapped at once, also while that is not saved yet (onChange.key, as in Field). */
export function Check({ on: saved, onChange, children, disabled }) {
  const waiting = useContext(Unsaved).unsaved.find((u) => u.key === onChange.key);
  const on = Boolean(waiting ? waitingValue(waiting) : saved);
  return <button type="button" className={`oj-check${waiting?.failed ? ' bad' : ''}`} aria-pressed={on} disabled={disabled && !waiting} onClick={() => onChange(!on)}><i>{on && <FactIcon name="check" size={20} color="currentColor" />}</i><span>{children}</span></button>;
}

const STATE_WORDS = { none: 'None needed', here: 'Here', short: 'Something missing', late: 'Late', coming: 'Coming', unordered: 'Not ordered' };
const ICON = { materials: 'materials', hardware: 'hardware', doors: 'door' };

function OrderLine({ job, line, ops, today }) {
  // Something on it is not saved: keep it in sight, also when none is needed.
  const stuck = useContext(Unsaved).unsaved.some((u) => u.key.startsWith(saveKeys.order(job.rowId, line.kind, '')) && u.key !== saveKeys.order(job.rowId, line.kind, 'notNeeded'));
  const here = line.here && !line.byTick;
  const state = orderState(line, today);
  const parts = line.kind === 'hardware' && state === 'short' && line.here && line.counted?.note ? hardwareParts(job, line).filter((p) => p.came < p.need) : [];
  const label = ORDER_LABELS[line.kind];
  const save = (field, name) => Object.assign((v) => ops.order(job, line.kind, { [field]: v }, `${label}, ${name}`), { key: saveKeys.order(job.rowId, line.kind, field) });
  return (
    <div className="oj-order">
      <header>
        <FactIcon name={ICON[line.kind]} size={34} />
        <strong>{label}</strong><span className={`oj-chip${state === 'late' || state === 'short' ? ' late' : state === 'here' ? ' good' : ''}`}>{state === 'here' ? '✓ ' : state === 'late' || state === 'short' ? '! ' : ''}{STATE_WORDS[state]}</span>
        {line.byTick && <span className="oj-note">Ticked in the shop: Wood here</span>}
        {!line.here && <Check on={line.notNeeded} onChange={save('notNeeded', 'none needed')}>None needed</Check>}
      </header>
      {(!line.notNeeded || stuck) && (
        <div className="three">
          <Field type="date" label={line.orderedFromList ? 'Ordered (hardware list)' : 'Ordered'} value={line.orderedOn} onSave={save('orderedOn', 'ordered')} today fixed={line.orderedFromList} />
          <Field type="date" label={line.dueText ? `Expected (sheet: ${line.dueText})` : 'Expected'} value={line.dueOn} onSave={save('dueOn', 'expected')} />
          <Field type="date" label="Came in" value={line.arrivedOn} onSave={save('arrivedOn', 'came in')} today />
        </div>
      )}
      {parts.length > 0 && <ul className="oj-note oj-lack" aria-label="Counted in the shop">{parts.map((p) => <li key={p.id}><strong>{p.qty > 0 ? `${p.came} of ${p.need} here` : 'Not here'}</strong> {p.name}</li>)}</ul>}
      {(here || line.shortNote || line.kind === 'materials') && (!line.notNeeded || stuck) && <div className="oj-row">
        <Field label="Something missing?" value={line.shortNote} onSave={save('shortNote', 'what is missing')} max={200} />
        {line.shortNote && here && <Check on={Boolean(line.shortArrivedOn)} onChange={Object.assign((v) => save('shortArrivedOn', 'the rest came in')(v ? today : null), { key: saveKeys.order(job.rowId, line.kind, 'shortArrivedOn') })}>The rest came in</Check>}
      </div>}
    </div>
  );
}

function AddLine({ label, placeholder, onAdd, max = 300 }) {
  const [text, setText] = useState('');
  const add = (e) => { e.preventDefault(); if (!text.trim()) return; onAdd(text.trim()); setText(''); };
  return (
    <form className={`oj-field${text.trim() ? ' typing' : ''}`} onSubmit={add}>
      <span className="oj-with"><input type="text" aria-label={label} placeholder={placeholder} maxLength={max} value={text} onChange={(e) => setText(e.target.value)} /><button type="submit" className="oj-btn" disabled={!text.trim()}>Add</button></span>
    </form>
  );
}

/** New lines or visits that are not saved yet, so that nobody adds them a second time. "Try again" and "Undo" are in the yellow bar. */
export function Waiting({ list }) {
  return list.map((u) => <div key={u.key} className={`oj-wait${u.failed ? ' bad' : ''}`}>{u.failed ? '! Not saved' : 'Saving…'}: {u.who ?? u.label}</div>);
}

/** Punch items of a job, or of a visit to a job that is not listed. place: { rowId } or { visitId }. visits: the ones of the job. */
export function Items({ place, visits = [], items, ops }) {
  const mine = (u) => (u.visitId ? u.visitId === place.visitId || visits.some((v) => v.id === u.visitId) : u.rowId === place.rowId);
  const adding = useContext(Unsaved).unsaved.filter((u) => u.add && u.key.startsWith('item ') && mine(u) && !items.some((i) => `item ${i.id}` === u.key));
  return (
    <>
      {items.map((i) => (
        <div key={i.id} className="oj-item">
          <Check on={i.done} onChange={Object.assign((v) => ops.tick(place, i, v), { key: saveKeys.tick(i.id) })}>{i.text}{i.done && i.doneBy ? ` · ${i.doneBy}` : ''}</Check>
          <button type="button" className="oj-x" aria-label={`Take off the list: ${i.text}`} title="Take off the list" onClick={() => ops.removeItem(place, i)}>×</button>
        </div>
      ))}
      <Waiting list={adding} />
      <AddLine label="Add to the punch list" placeholder="What is to fix or bring" onAdd={(text) => ops.item({ ...place, text })} />
    </>
  );
}

export function Visit({ visit, rowId = null, ops, children }) {
  const [removing, setRemoving] = useState(false);
  const { unsaved } = useContext(Unsaved);
  // Taking the day away takes "Customer confirmed" away too. "Undo" brings back both in one save, but only for the day the customer said yes to.
  const confirmedDay = useRef(null);
  const save = (field, name) => Object.assign((v) => ops.visit({ rowId, id: visit.id, changes: { [field]: v }, label: `Return visit, ${name}` }), { key: saveKeys.visit(visit.id, field) });
  const dayCleared = () => {
    const confirmed = waitingValue(unsaved.find((u) => u.key === saveKeys.visit(visit.id, 'confirmed'))) ?? visit.confirmed;
    if (visit.on) confirmedDay.current = confirmed ? visit.on : null;
  };
  const dayBack = (on) => (on === confirmedDay.current ? ops.visit({ rowId, id: visit.id, changes: { on, confirmed: true }, label: 'Return visit, day' }) : save('on', 'day')(on));
  const left = visit.done ? 0 : (visit.items ?? []).filter((i) => !i.done).length; // its own list; a job's list stays on the job
  return (
    <div className="oj-visit">
      {visit.label && (rowId ? <div className="oj-row"><strong>{visit.label}</strong><button type="button" className="oj-btn" onClick={() => ops.tie(visit, rowId, false)}>Not this job</button></div> : <strong>{visit.label}</strong>)}
      <div className="oj-fields">
        <Field type="date" label="Day" value={visit.on} onSave={save('on', 'day')} onClear={dayCleared} onUndo={dayBack} />
        <Field label="Time" value={visit.time} onSave={save('time', 'time')} max={60} />
        <Field label="Who goes" value={visit.who} onSave={save('who', 'who goes')} max={120} />
        <Field label="Phone to call" value={visit.phone} onSave={save('phone', 'phone')} max={60} type="tel" />
      </div>
      <div className="oj-row">
        <Check on={visit.confirmed} onChange={save('confirmed', 'confirmed')}>Customer confirmed</Check>
        <Check on={visit.partsReady} onChange={save('partsReady', 'parts ready')}>Parts ready</Check>
        <Check on={visit.done} disabled={left > 0} onChange={save('done', 'visit done')}>Visit done</Check>
        {left > 0 && <span className="oj-note">{left} still to do</span>}
        {!removing && <button type="button" className="oj-btn plain" onClick={() => setRemoving(true)}>Remove visit</button>}
      </div>
      {removing && <div className="oj-row" role="group" aria-label="Remove this visit?">
        <strong>{visit.items?.length ? 'Remove this visit and its list?' : 'Remove this visit?'}</strong>
        <button type="button" className="oj-btn" onClick={() => setRemoving(false)}>Keep it</button>
        <button type="button" className="oj-btn go" onClick={() => ops.removeVisit(rowId, visit.id)}>Remove</button>
      </div>}
      {children}
    </div>
  );
}

export function Missing({ list }) {
  return <div className="oj-chips">{list.map((m) => <span key={m.key} className={`oj-chip${m.late ? ' late' : ''}`}>{m.late ? '! ' : ''}{m.text}</span>)}</div>;
}

/** Unusual, so it is asked, but it can be right. */
export const DayOrder = ({ delivery, install }) => (delivery && install && install < delivery ? <p className="oj-note" role="status">The install day is before the delivery day. Is that right?</p> : null);

/** Takes a job typed in by hand off again. What is still open on it is said first, by the server, which knows best. */
function TakeOff({ job, takeOff, onGone }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  if (!asking) return <div><button type="button" className="oj-btn plain" onClick={() => setAsking(true)}>Take this job off</button></div>;
  const go = async () => {
    setBusy(true);
    const r = await takeOff(job, problem?.open);
    if (!r) { onGone(); return; }
    setBusy(false); setProblem(r);
  };
  return (
    <div className="oj-box" role="group" aria-label="Take this job off?">
      <strong>Take this job off? It goes away here and on the touchscreen.</strong>
      {problem && <div className="oj-alarm" role="alert"><span>! {problem.error}.</span></div>}
      <div className="oj-row">
        <button type="button" className="oj-btn" disabled={busy} onClick={() => { setAsking(false); setProblem(null); }}>Keep it</button>
        <button type="button" className="oj-btn go" disabled={busy} onClick={go}>{busy ? 'One moment…' : problem?.open ? 'Take it off anyway' : 'Take it off'}</button>
      </div>
    </div>
  );
}

const Fact = ({ label, children }) => (children ? <p><span className="oj-note">{label}: </span>{children}</p> : null);

/** current: the job is being worked on. An old job is shown to read; only its punch list and visits can be added to. */
export default function JobPage({ job, current, ops, saver, takeOff, nameOf, datesKnown, onBack, children }) {
  const today = todayIso();
  const { who, rooms, number } = nameParts(job);
  const at = stationOf(job);
  const visit = openInstall(job);
  const missing = current && !job.gone ? missingOf(job, today, { datesKnown }) : [];
  const date = (on, text) => (on ? showDay(on) : text || '');
  const [delivery, install] = [date(visit?.deliveryOn, visit?.deliveryText), date(visit?.installOn, visit?.installText)];
  const due = dueInfo(job, today);
  const ready = current && due?.on === (visit?.deliveryOn ?? visit?.installOn) ? readyTarget(job, due) : null;
  const save = (field, label) => Object.assign((v) => ops.details(job, { [field]: v }, label), { key: saveKeys.details(job.rowId, field) });
  const byHand = isByHand(job) && !job.gone;
  const saveDay = (field, label) => Object.assign((v) => ops.day(job, field, v, label), { key: saveKeys.day(job.rowId, field) });
  const typed = visit?.typed ?? {}; // days typed here, while the deal has days in Financial
  const replaced = [['delivery', 'deliveryOn'], ['install', 'installOn']].filter(([, k]) => typed[k] && visit.finance?.[k] && visit.finance[k] !== typed[k]);
  const here = (k) => (typed[k] && !visit.finance?.[k] ? <span className="oj-note"> typed here</span> : null);
  // Taking the delivery day away takes "Customer confirmed" away too. "Undo" brings back both, but only for the day the customer said yes to.
  const confirmedDay = useRef(null);
  const dayCleared = () => { confirmedDay.current = job.confirmed === true ? visit?.deliveryOn : null; };
  const dayBack = (v) => (v && v === confirmedDay.current ? ops.day(job, 'deliveryOn', v, 'Delivery day', true) : saveDay('deliveryOn', 'Delivery day')(v));
  const visits = job.visits ?? [];
  const back = isInstalled(job);
  const bySelf = jobStations({ ...job, visit: null, punch: [{ done: true }] }).current === null;
  const adding = saver.unsaved.filter((u) => u.add && u.key.startsWith('visit ') && u.rowId === job.rowId && !visits.some((v) => v.id === u.visitId));
  const showPunch = !current || job.gone || back || at?.key === 'out' || job.punch.length > 0 || visits.length > 0;
  // Always at the same place in the tree, so what is being typed stays when the job turns into one that is going back.
  const punch = (
    <section className="oj-box wide" style={back ? { order: -1 } : undefined}>
      <h3>Punch list and going back</h3>
      <Items place={{ rowId: job.rowId }} visits={visits} items={job.punch} ops={ops} />
      {visits.some((v) => !v.done) && job.punch.some((i) => !i.done) && <p className="oj-note">Ticking the last line, here or on the touchscreen, closes the return visit.</p>}
      {visits.map((v) => <Visit key={v.id} visit={v} rowId={job.rowId} ops={ops} />)}
      <Waiting list={adding} />
      <div><button type="button" className="oj-btn" disabled={saver.pending > 0 || adding.length > 0} onClick={() => ops.visit({ rowId: job.rowId })}>+ Return visit</button></div>
    </section>
  );
  return (
    <div className="oj">
      <div className="oj-stick">
        <div className="oj-top"><button type="button" className="oj-btn" onClick={onBack}>‹ Back</button><SaveState saver={saver} /></div>
        <NotSavedBar saver={saver} nameOf={nameOf} />
      </div>
      {job.gone && <p className="oj-gone">This job is no longer on the sheet. What was kept here for it is below.</p>}
      <div className="oj-title">
        <div><h2>{who}</h2><small>{[rooms, number && `#\u00a0${number}`].filter(Boolean).join(' · ')}</small></div>
        <div className="oj-row">
          {job.stage === 'ready' ? <><span className="oj-at">Ready to start</span><button type="button" className="oj-btn go" onClick={() => save('stage', 'Put in the shop')('shop')}>Put in the shop</button></>
            : job.gone ? <span className="oj-at">Not on the sheet</span>
              : current && at ? <span className="oj-at"><StationIcon station={at.key} size={32} /> {back ? 'Installed, going back' : `In the shop: ${at.label}`}</span> : <span className="oj-at">✓ Finished</span>}
        </div>
        {missing.length > 0 && <div><p className="oj-note" style={{ marginBottom: '4px' }}>Still missing</p><Missing list={missing} /></div>}
      </div>
      <div className="oj-grid">
        {!(current && back) && <section className="oj-box">
          <h3>Dates</h3>
          {byHand && current && <div className="oj-fields">
            <Field type="date" label="Delivery" value={visit?.own ? visit.deliveryOn : null} onSave={saveDay('deliveryOn', 'Delivery day')} onClear={dayCleared} onUndo={dayBack} />
            <Field type="date" label="Install" value={visit?.own ? visit.installOn : null} onSave={saveDay('installOn', 'Install day')} />
          </div>}
          {visit?.own && byHand && current && <DayOrder delivery={visit.deliveryOn} install={visit.installOn} />}
          {byHand && current && (visit?.own || !(delivery || install)) ? null : delivery || install ? <div className="oj-dates"><div><span className="oj-note">Delivery</span><strong>{delivery || 'Not set'}</strong>{here('deliveryOn')}</div><div><span className="oj-note">Install</span><strong>{install || 'Not set'}</strong>{here('installOn')}</div></div>
            : <p>{datesKnown ? 'No date yet.' : 'The dates could not be read just now.'}</p>}
          {ready && <p>Ready in the shop by <strong>{showDay(ready)}</strong></p>}
          {replaced.length > 0 && <p className="oj-note">Typed here before: {replaced.map(([label, k]) => `${label} ${showDay(typed[k])}`).join('; ')}. Financial counts now.</p>}
          <p className="oj-note">{byHand && current ? (visit && !visit.own && (delivery || install) ? 'From the schedule sheet. Set a day above to replace it.' : 'If a deal is linked below, its dates in Financial count.') : visit?.own ? (job.hasDeal ? 'Set here before the deal was linked. Set the date in Financial to replace it.' : '') : (delivery || install) && !visit?.fromFinance ? 'From the schedule sheet. Set the date in Financial to replace it.' : job.hasDeal === false ? 'Link the deal below, then set the date in Financial.' : visit?.fromFinance ? 'Change dates in Financial.' : 'Set the date in Financial.'}</p>
        </section>}
        <section className="oj-box">
          <h3>Colors</h3>
          {current ? <>
            <Field label="Paint or stain" value={job.paintColor} onSave={save('paintColor', 'Paint color')} max={200} />
            <Field label="Edge band" value={job.pvcTapeColor} onSave={save('pvcTapeColor', 'Edge band color')} max={200} />
          </> : <><Fact label="Paint or stain">{job.paintColor || 'Not written down'}</Fact><Fact label="Edge band">{job.pvcTapeColor || 'Not written down'}</Fact></>}
        </section>
        {current && (!back || job.gone) && (
          <section className="oj-box wide">
            <h3>What has to come in</h3>
            {orderLines(job).map((o) => <OrderLine key={o.kind} job={job} line={o} ops={ops} today={today} />)}
          </section>
        )}
        <section className="oj-box wide">
          <h3>Address and people</h3>
          {current ? (
            <div className="oj-fields">
              <Field label="Address" value={job.address} onSave={save('address', 'Address')} className="full" />
              {!job.address && job.visit?.address && <p className="oj-note full">On the return visit: {job.visit.address}</p>}
              <Field label="Contact name" value={job.contactName} onSave={save('contactName', 'Contact name')} max={120} />
              <Field label="Phone" value={job.contactPhone} onSave={save('contactPhone', 'Phone')} type="tel" max={60} />
              <Field label="Installer" value={job.installer} onSave={save('installer', 'Installer')} max={120} />
              <Field label="Delivery time" value={job.deliveryTime} onSave={save('deliveryTime', 'Delivery time')} max={60} />
              <div className="full"><Check on={job.confirmed === true} onChange={save('confirmed', 'Confirmed')}>Customer confirmed the delivery</Check></div>
              <Field label="Note" value={job.note} onSave={save('note', 'Note')} lines max={1000} className="full" />
            </div>
          ) : <><Fact label="Address">{job.address || job.visit?.address || 'Not written down'}</Fact><Fact label="Contact">{job.contact}</Fact><Fact label="Installer">{job.installer}</Fact><Fact label="Note">{job.note}</Fact></>}
        </section>
        {showPunch && punch}
        {children}
        {!job.gone && (job.stage === 'finished' || (current && job.stage !== 'ready')) && (
          <details className="oj-more" style={{ gridColumn: '1 / -1' }}>
            <summary>Move this job</summary>
            <div className="oj-row">
              {job.stage === 'finished' ? <button type="button" className="oj-btn" onClick={() => save('stage', 'Put back in the shop')('shop')}>Put back in the shop</button> : <>
                <button type="button" className="oj-btn" onClick={() => save('stage', 'Back to ready')('ready')}>Not in the shop yet</button>
                <button type="button" className="oj-btn" onClick={() => save('stage', 'Finished')('finished')}>Finished</button>
                <span className="oj-note">{bySelf ? 'It finishes by itself when its punch list and return visits are done.' : 'The shop finishes it by ticking “Punch list” on the touchscreen.'}</span></>}
            </div>
          </details>
        )}
        {(byHand || (job.dealId === TEST_DEAL_ID && !job.gone)) && <div style={{ gridColumn: '1 / -1' }}><TakeOff job={job} takeOff={takeOff} onGone={onBack} /></div>}
      </div>
    </div>
  );
}
