import { useContext, useState } from 'react';
import { jobStations, orderLines, orderState } from './shopStages.js';
import { ORDER_LABELS, isInstalled, missingOf, nameParts, notSavedText, openInstall, showDay, stationOf } from './jobRules.js';
import { FactIcon, StationIcon } from './shopIcons.jsx';
import { todayIso } from './weekSchedule.js';
import { Unsaved, newId, saveKeys } from './usePortalJobs.js';
import './officeJobs.css';

// One job on one page: dates, colors, what to order, people, punch list and return visits. Each field saves itself when it is
// left; there is no Save button. Delivery and install dates are shown only: they are set in Financial.

/** Saving / Saved / Not saved, always in the same place. */
export function SaveState({ saver }) {
  if (saver.failed.length) return null; // the yellow bar says it
  if (saver.pending) return <span className="oj-saved" role="status">Saving…</span>;
  return <span className="oj-saved ok" role="status">{saver.saved ? '✓ Saved' : ''}</span>;
}

export function NotSavedBar({ saver, nameOf }) {
  if (!saver.failed.length) return null;
  return (
    <div className="oj oj-notsaved"><div className="oj-alarm" role="alert">
      <span>! {notSavedText(saver.failed, nameOf)}</span>
      <button type="button" className="oj-btn" onClick={saver.retry}>Try again</button>
      <button type="button" className="oj-btn" onClick={saver.dismiss}>{saver.failed.length > 1 ? `Undo ${saver.failed.length} changes` : 'Undo my change'}</button>
    </div></div>
  );
}

/**
 * A text or date field that saves when it is left. What was typed stays in the field until it is saved, also when the page was
 * left and opened again in between (onSave.key finds it among the saves that failed).
 */
export function Field({ label, value, onSave, type = 'text', lines, today, max = 300, className = '', placeholder }) {
  const lost = useContext(Unsaved).find((f) => f.key === onSave.key);
  const [draft, setDraft] = useState(() => (lost ? Object.values(lost.changes)[0] ?? '' : null));
  const [failed, setFailed] = useState(Boolean(lost));
  const saved = value ?? '';
  if (failed && (draft === null || draft === saved)) { setFailed(false); setDraft(null); } // "Try again" saved it
  const send = async (v) => {
    const ok = await onSave(type === 'date' ? v || null : v);
    setFailed(!ok);
    if (ok) setDraft((d) => (d === v ? null : d)); // typed on while it was saving: keep that
  };
  const change = (v) => {
    setDraft(v);
    // A picked day is complete at once; a cleared or half-typed one waits until the field is left.
    if (type === 'date' && /^20[2-4]\d-/.test(v) && v !== saved) send(v);
  };
  const leave = () => {
    if (draft === null || (type === 'date' && draft === saved)) { setDraft(null); return; }
    const v = lines ? draft.trim() : draft.replace(/\s+/g, ' ').trim();
    if (v === saved) setDraft(null); else if (type !== 'date' || v === '') { setDraft(v); send(v); }
  };
  const props = { value: draft ?? saved, placeholder, onChange: (e) => change(e.target.value), onBlur: leave };
  return (
    <label className={`oj-field ${className}${failed && draft !== null ? ' bad' : ''}`}>
      <span>{label}</span>
      <span className="oj-with">
        {lines ? <textarea maxLength={max} {...props} /> : <input type={type} maxLength={type === 'date' ? undefined : max} {...props} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />}
        {today && !(draft ?? saved) && <button type="button" className="oj-btn" onClick={() => { const t = todayIso(); setDraft(t); send(t); }}>Today</button>}
      </span>
    </label>
  );
}

export function Check({ on, onChange, children, disabled }) {
  return <button type="button" className="oj-check" aria-pressed={on} disabled={disabled} onClick={() => onChange(!on)}><i>{on && <FactIcon name="check" size={20} color="currentColor" />}</i><span>{children}</span></button>;
}

const STATE_WORDS = { none: 'None needed', here: 'Here', short: 'Something missing', late: 'Late', coming: 'Coming', unordered: 'Not ordered' };
const ICON = { materials: 'materials', hardware: 'hardware', doors: 'door' };

function OrderLine({ job, line, ops, today }) {
  const here = line.here && !line.byTick;
  const state = orderState(line, today);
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
      {!line.notNeeded && (
        <div className="three">
          <Field type="date" label="Ordered" value={line.orderedOn} onSave={save('orderedOn', 'ordered')} today />
          <Field type="date" label={line.dueText ? `Expected (sheet: ${line.dueText})` : 'Expected'} value={line.dueOn} onSave={save('dueOn', 'expected')} />
          <Field type="date" label="Came in" value={line.arrivedOn} onSave={save('arrivedOn', 'came in')} today />
        </div>
      )}
      {here && !line.notNeeded && <div className="oj-row">
        <Field label="Something missing?" value={line.shortNote} onSave={save('shortNote', 'what is missing')} max={200} />
        {line.shortNote && <Check on={Boolean(line.shortArrivedOn)} onChange={(v) => save('shortArrivedOn', 'the rest came in')(v ? today : null)}>The rest came in</Check>}
      </div>}
    </div>
  );
}

// A line keeps its id until it is saved, so adding it again after a failure can never make two of it. has(id): it is saved.
function AddLine({ label, placeholder, has, onAdd, max = 300 }) {
  const [draft, setDraft] = useState(() => ({ id: newId(), text: '', sent: null }));
  const { id, text } = draft;
  const setText = (v) => setDraft((d) => ({ ...d, text: v }));
  if (has(id)) setDraft({ id: newId(), text: text.trim() === draft.sent ? '' : text, sent: null }); // "Try again" saved it
  async function add(e) {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    setDraft({ id: newId(), text: '', sent: null }); // the next line can be typed while this one is saved
    if (!(await onAdd(t, id))) setDraft((now) => (now.text ? now : { id, text: t, sent: t }));
  }
  return (
    <form className="oj-field" onSubmit={add}>
      <span className="oj-with"><input type="text" aria-label={label} placeholder={placeholder} maxLength={max} value={text} onChange={(e) => setText(e.target.value)} /><button type="submit" className="oj-btn" disabled={!text.trim()}>Add</button></span>
    </form>
  );
}

/** Punch items of a job, or of a visit to a job that is not listed. place: { rowId } or { visitId }. */
export function Items({ place, items, ops }) {
  return (
    <>
      {items.map((i) => (
        <div key={i.id} className="oj-item">
          <Check on={i.done} onChange={(v) => ops.tick(place, i, v)}>{i.text}{i.done && i.doneBy ? ` · ${i.doneBy}` : ''}</Check>
          <button type="button" className="oj-x" aria-label={`Take off the list: ${i.text}`} title="Take off the list" onClick={() => ops.removeItem(place, i)}>×</button>
        </div>
      ))}
      <AddLine label="Add to the punch list" placeholder="What is to fix or bring" has={(id) => items.some((i) => i.id === id)} onAdd={(text, id) => ops.item({ ...place, id, text })} />
    </>
  );
}

export function Visit({ visit, rowId = null, ops, children }) {
  const [removing, setRemoving] = useState(false);
  const save = (field, name) => Object.assign((v) => ops.visit({ rowId, id: visit.id, changes: { [field]: v }, label: `Return visit, ${name}` }), { key: saveKeys.visit(visit.id, field) });
  const left = visit.done ? 0 : (visit.items ?? []).filter((i) => !i.done).length; // its own list; a job's list stays on the job
  return (
    <div className="oj-visit">
      {visit.label && (rowId ? <div className="oj-row"><strong>{visit.label}</strong><button type="button" className="oj-btn" onClick={() => ops.tie(visit, rowId, false)}>Not this job</button></div> : <strong>{visit.label}</strong>)}
      <div className="oj-fields">
        <Field type="date" label="Day" value={visit.on} onSave={save('on', 'day')} />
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

const Fact = ({ label, children }) => (children ? <p><span className="oj-note">{label}: </span>{children}</p> : null);

/** current: the job is being worked on. An old job is shown to read; only its punch list and visits can be added to. */
export default function JobPage({ job, current, ops, saver, nameOf, datesKnown, onBack, children }) {
  const today = todayIso();
  const { who, rooms, number } = nameParts(job);
  const at = stationOf(job);
  const visit = openInstall(job);
  const missing = current && !job.gone ? missingOf(job, today, { datesKnown }) : [];
  const date = (on, text) => (on ? showDay(on) : text || '');
  const [delivery, install] = [date(visit?.deliveryOn, visit?.deliveryText), date(visit?.installOn, visit?.installText)];
  const save = (field, label) => Object.assign((v) => ops.details(job, { [field]: v }, label), { key: saveKeys.details(job.rowId, field) });
  const visits = job.visits ?? [];
  const back = isInstalled(job);
  const bySelf = jobStations({ ...job, visit: null, punch: [{ done: true }] }).current === null;
  const [visitId, setVisitId] = useState(newId); // of the next return visit: the same one until it is saved
  if (visits.some((v) => v.id === visitId)) setVisitId(newId());
  const showPunch = !current || job.gone || back || at?.key === 'out' || job.punch.length > 0 || visits.length > 0;
  // Always at the same place in the tree, so what is being typed stays when the job turns into one that is going back.
  const punch = (
    <section className="oj-box wide" style={back ? { order: -1 } : undefined}>
      <h3>Punch list and going back</h3>
      <Items place={{ rowId: job.rowId }} items={job.punch} ops={ops} />
      {visits.map((v) => <Visit key={v.id} visit={v} rowId={job.rowId} ops={ops} />)}
      <div><button type="button" className="oj-btn" disabled={saver.pending > 0} onClick={() => ops.visit({ rowId: job.rowId, id: visitId })}>+ Return visit</button></div>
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
      <div className="oj-grid" key={saver.resets}>
        {!(current && back) && <section className="oj-box">
          <h3>Dates</h3>
          {delivery || install ? <div className="oj-dates"><div><span className="oj-note">Delivery</span><strong>{delivery || 'Not set'}</strong></div><div><span className="oj-note">Install</span><strong>{install || 'Not set'}</strong></div></div>
            : <p>{datesKnown ? 'No date yet.' : 'The dates could not be read just now.'}</p>}
          <p className="oj-note">{(delivery || install) && !visit?.fromFinance ? 'From the schedule sheet. Set the date in Financial to replace it.' : job.hasDeal === false ? 'Link the deal below, then set the date in Financial.' : visit?.fromFinance ? 'Change dates in Financial.' : 'Set the date in Financial.'}</p>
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
      </div>
    </div>
  );
}
