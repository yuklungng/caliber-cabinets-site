import { useEffect, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { showDay } from './jobRules.js';

/**
 * What someone changed in a Google Sheet after the portal took over, line by line (api/_lib/productionCompare.js). A person says for
 * every line that it is dealt with; the sheets themselves are never changed. Only where the server is connected to the sheets.
 */
const SHEETS = [['production_status', 'Production status'], ['install_schedule', 'Install schedule'], ['hardware_orders', 'Hardware orders'], ['punch_list', 'Punch list']];
const KIND = { new: 'New line', gone: 'Line deleted', comment: 'New comment', heading: 'Only a name' };
const authHeaders = () => ({ Authorization: `Bearer ${sessionStorage.getItem('admin_token') ?? ''}` });
const PART = 20; // lines sent at a time

async function call(action, { sheet, lines } = {}) {
  const r = await fetch(`/api/admin-settings?resource=production&action=${action}${sheet && !lines ? `&sheet=${sheet}` : ''}`, {
    method: lines ? 'POST' : 'GET', headers: { ...authHeaders(), ...(lines ? { 'Content-Type': 'application/json' } : {}) }, ...(lines ? { body: JSON.stringify({ sheet, lines }) } : {}),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error ?? `Status ${r.status}`);
  return d;
}

const show = (value, box) => (box ? (/^true$/i.test(value) ? 'Ticked' : 'Not ticked') : /^\d{4}-\d{2}-\d{2}$/.test(value) ? showDay(value) : value || 'Empty');
const asks = (line) => line.fields.some((f) => f.answer === 'decide');
/**
 * Nothing to look at: every change comes in, or is here already. Never for a deleted line, a column with no place here, or a visit
 * whose work reads differently: that may be other work typed over an old row.
 */
const isPlain = (line) => !['gone', 'comment', 'heading'].includes(line.kind) && line.fields.every((f) => !(line.kind === 'changed' && f.column === 'What to do') && (f.answer === 'bring' || f.answer === 'same'));

function answerOf(f) {
  if (f.answer === 'bring') return 'Comes into the portal';
  if (f.answer === 'same') return 'The portal says the same';
  if (f.answer === 'unused') return 'The portal has no place for this';
  return `The portal keeps its own: ${show(String(f.portal ?? ''), f.box && /^(true)?$/i.test(String(f.portal ?? '')))}${f.from ? ` (${f.from})` : ''}`;
}

function goneNote(sheet) {
  if (sheet === 'production_status') return 'The job stays in the portal. Open it to finish it or change it.';
  if (sheet === 'punch_list') return 'The return visit stays in the portal. Take it off there if it is not needed.';
  return 'It goes away in the portal too.';
}

function Line({ sheet, line, busy, onTake, onOpen }) {
  const comes = line.fields.some((f) => f.answer === 'bring');
  const label = line.kind === 'gone' && !['production_status', 'punch_list'].includes(sheet) ? 'Take off here too' : asks(line) ? (comes ? 'I looked, bring in the rest' : 'I looked at it') : comes ? 'Bring in' : 'Seen';
  return (
    <article className="oj-box oj-sheetline">
      <div className="oj-row" style={{ justifyContent: 'space-between' }}>
        <h3>{line.name || 'No name on the sheet'}</h3>
        <span className={`oj-chip${asks(line) ? ' late' : ''}`}>{asks(line) ? '? Look at this' : KIND[line.kind] ?? 'Changed'}</span>
      </div>
      {line.kind === 'gone' && <p className="oj-note">{goneNote(sheet)}</p>}
      {line.kind === 'heading' && <p className="oj-note">A heading, or a job someone started to type. If it is a job, add it in the portal.</p>}
      {line.fields.length > 0 && <ul>
        {line.fields.map((f) => (
          <li key={f.column} className={f.answer}>
            <strong>{f.column}</strong>
            <span className="oj-change">{line.kind !== 'new' && line.kind !== 'comment' && <><span>{show(f.before, f.box)}</span><ArrowRight size={16} aria-label="is now" /></>}<b>{show(f.after, f.box)}</b></span>
            {line.kind !== 'comment' && <small>{answerOf(f)}</small>}
          </li>
        ))}
      </ul>}
      <div className="oj-row">
        <button type="button" className={`oj-btn${asks(line) ? '' : ' go'}`} disabled={busy} onClick={onTake} aria-label={`${label}: ${line.name}`}>{label}</button>
        {line.inPortal && <button type="button" className="oj-btn plain" onClick={() => onOpen(line.inPortal.rowId)}>Open the job</button>}
      </div>
    </article>
  );
}

// Kept while a job is open on its own page, so coming back does not mean checking again.
let last = null;

export default function SheetCheck({ onChanged, onOpen }) {
  const [on, setOn] = useState(false);
  const [found, setFoundState] = useState(last); // { sheet key: { lines, modifiedTime } | { error } }
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const setFound = (fn) => setFoundState((f) => { last = fn(f); return last; });
  useEffect(() => { let here = true; call('status').then((d) => here && setOn(d.sheetCheck === true)).catch(() => {}); return () => { here = false; }; }, []);
  if (!on) return null;

  const look = async (key) => {
    let r;
    try { r = await call('sheet-check', { sheet: key }); } catch (e) { r = { error: e.message }; }
    setFound((f) => ({ ...f, [key]: r }));
  };
  async function run() {
    setBusy('Reading the sheets…'); setNote(''); setFound(() => ({}));
    for (const [key, label] of SHEETS) { setBusy(`Reading ${label.toLowerCase()}…`); await look(key); }
    setBusy('');
  }
  async function take(key, lines) {
    setBusy('Saving…'); setNote('');
    let left = 0;
    try {
      for (let i = 0; i < lines.length; i += PART) {
        const r = await call('sheet-check', { sheet: key, lines: lines.slice(i, i + PART).map((l) => ({ id: l.id, seen: l.seen })) });
        left += r.notTaken.length;
      }
      setNote(left ? `${left === 1 ? 'One line' : `${left} lines`} changed in the meantime. Look again.` : 'Saved');
    } catch (e) { setNote(`Not saved: ${e.message}`); }
    // Read again in every case: after a lost answer this shows what was saved.
    await look(key);
    setBusy('');
    await onChanged();
  }

  const done = found && SHEETS.every(([k]) => found[k]);
  const total = SHEETS.reduce((n, [k]) => n + (found?.[k]?.lines?.length ?? 0), 0);
  const failed = SHEETS.some(([k]) => found?.[k]?.error);
  return (
    <section style={{ display: 'grid', gap: '12px' }}>
      <div className="oj-row">
        <button type="button" className="oj-btn" disabled={Boolean(busy)} onClick={run}>{done ? 'Check the Google Sheets again' : 'Check the Google Sheets for changes'}</button>
        <span className="oj-note" role="status">{busy || note || (done && !total && !failed ? 'Nobody changed anything in the sheets.' : '')}</span>
      </div>
      {found && SHEETS.map(([key, label]) => {
        const f = found[key];
        if (!f || (!f.error && !f.lines.length)) return null;
        const plain = f.error ? [] : f.lines.filter(isPlain);
        return (
          <div key={key} style={{ display: 'grid', gap: '10px' }}>
            <div className="oj-row"><h3>{label}</h3>{!f.error && <span className="oj-note">{f.lines.length === 1 ? '1 line changed' : `${f.lines.length} lines changed`}</span>}
              {plain.length > 1 && <button type="button" className="oj-btn" disabled={Boolean(busy)} onClick={() => take(key, plain)}>Bring in the {plain.length} with nothing to decide</button>}</div>
            {f.error && <div className="oj-alarm" role="alert"><span>! Not checked: {f.error}</span></div>}
            {f.lines?.map((l) => <Line key={l.id} sheet={key} line={l} busy={Boolean(busy)} onTake={() => take(key, [l])} onOpen={onOpen} />)}
          </div>
        );
      })}
    </section>
  );
}
