import { useEffect, useMemo, useRef, useState } from 'react';
import { uploadTo } from './vendorLib.js';
import { captureCall } from './captureLib.js';
import { PartWindow } from './vendorUi.jsx';
// Pure helpers shared with the server's reader (no imports, no Node APIs).
import { splitPart, guessVendor, vendorKey } from '../../../api/_lib/ocr/rules.js';

// Parts list capture (db/production/013). Mike photographs a handwritten parts list on his phone; the photo is
// shrunk here, uploaded straight to storage, and read on the server (api/_lib/productionCapture.js, PaddleOCR models,
// no AI service). He checks every line, picks the job, and saves: only then do the lines reach the job card.
// A line whose quantity could not be read clearly is marked "Check quantity" and blocks Save until it has one or
// is removed. A "likely" quantity (one of the migration's repairs) is prefilled and highlighted.
// With background (the phone page, /mobile/capture) a photo is read while Mike takes the next one: he reviews each
// list when it is ready, on the phone or later in Production on the desktop.

// Longest side 1600 px, JPEG. Also turns an iPhone HEIC into JPEG, which the server can read.
async function shrink(file, maxSide = 1600) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw new Error('This photo could not be opened here. Take a new photo, or pick a JPEG.'); }
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close?.();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  if (!blob) throw new Error('The photo could not be prepared for upload');
  return new File([blob], 'photo.jpg', { type: 'image/jpeg' });
}

let keySeq = 0;
const toRows = (lines) => (lines ?? []).map((it) => ({
  key: ++keySeq,
  qty: it.qty === null || it.qty === undefined ? '' : String(it.qty),
  text: it.text ?? '', raw: it.read ?? '',
  needsQty: !it.qtyClear && (it.qty === null || it.qty === undefined),
  likely: !it.qtyClear && it.qtyLikely ? it.qtyLikely : null,
  match: it.match ?? null,
}));

const big = { width: '100%', padding: '16px', fontSize: '18px', fontWeight: '700', borderRadius: '10px', border: 0, cursor: 'pointer', minHeight: '56px' };
const btn = { padding: '8px 14px', border: '1px solid #e5e7eb', borderRadius: '8px', background: '#fff', color: '#374151', fontSize: '14px', fontWeight: '600', cursor: 'pointer', minHeight: '40px' };
const input = { padding: '8px', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '16px', boxSizing: 'border-box', minHeight: '40px' };
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

const compactNum = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

// "Add as new part" on a line with no catalog match: Mike confirms the vendor, part number and description, and the
// part joins the vendor catalog (productionCapture.js capture-add-part), so later lists match it on their own.
function AddPartForm({ text, vendors, onAdded, onCancel }) {
  const start = useMemo(() => {
    const { itemNumber, name } = splitPart(text);
    const guess = guessVendor(itemNumber);
    const known = guess && vendors.find((v) => vendorKey(v.name).startsWith(vendorKey(guess)) || vendorKey(guess).startsWith(vendorKey(v.name)));
    return { itemNumber: itemNumber ?? '', name, vendorId: known?.id ?? (guess ? 'new' : ''), newVendor: known ? '' : (guess ?? '') };
  }, [text, vendors]);
  const [f, setF] = useState(start);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (patch) => setF((x) => ({ ...x, ...patch }));
  const ready = !busy && ((f.vendorId && f.vendorId !== 'new') || (f.vendorId === 'new' && f.newVendor.trim())) && (f.itemNumber.trim() || f.name.trim());

  async function add() {
    setBusy(true); setErr('');
    try {
      const body = { itemNumber: f.itemNumber, name: f.name, ...(f.vendorId === 'new' ? { vendorName: f.newVendor } : { vendorId: f.vendorId }) };
      const { part } = await captureCall('capture-add-part', { body });
      onAdded(part);
    } catch (ex) { setErr(ex.message); setBusy(false); }
  }

  const label = { display: 'block', fontSize: '12px', fontWeight: '600', color: '#374151', margin: '6px 0 2px' };
  return (
    <div style={{ borderTop: '1px dashed #e5e7eb', marginTop: '8px', paddingTop: '6px' }}>
      <label style={label}>Vendor</label>
      <select value={f.vendorId} onChange={(e) => set({ vendorId: e.target.value })} style={{ ...input, width: '100%' }}>
        <option value="">Pick the vendor…</option>
        {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        <option value="new">New vendor…</option>
      </select>
      {f.vendorId === 'new' && <input value={f.newVendor} onChange={(e) => set({ newVendor: e.target.value })} placeholder="Vendor name" aria-label="New vendor name" style={{ ...input, width: '100%', marginTop: '6px' }} />}
      <label style={label}>Part number</label>
      <input value={f.itemNumber} onChange={(e) => set({ itemNumber: e.target.value })} placeholder="None" style={{ ...input, width: '100%' }} />
      <label style={label}>Description</label>
      <input value={f.name} onChange={(e) => set({ name: e.target.value })} style={{ ...input, width: '100%' }} />
      {err && <div style={{ color: '#b91c1c', fontSize: '13px', marginTop: '6px' }}>{err}</div>}
      <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
        <button type="button" disabled={!ready} onClick={add} style={{ ...btn, flex: 1, background: ready ? '#78350f' : '#d1d5db', color: '#fff', border: 0 }}>{busy ? 'Adding…' : 'Add to catalog'}</button>
        <button type="button" onClick={onCancel} style={{ ...btn, flex: 1 }}>Cancel</button>
      </div>
      <div style={{ fontSize: '12px', color: '#6b7280', marginTop: '4px' }}>Fix the number and description if the reading is off. Later lists with this number match it on their own.</div>
    </div>
  );
}

// jobs: [{ id, jobRef, name, recent? }]. With a recent flag (capture-jobs) the order is kept and grouped.
export default function CaptureView({ jobs, onClose, onSaved, closeLabel = 'Back to jobs', background = false }) {
  const [stage, setStage] = useState('home'); // home | working | review
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(null); // captures waiting for review
  const [cap, setCap] = useState(null);
  const [photo, setPhoto] = useState(null);
  const [rows, setRows] = useState([]);
  const [jobRef, setJobRef] = useState('');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState('');
  const [reading, setReading] = useState(() => new Set()); // captures being read in the background on this page
  const camRef = useRef(null), libRef = useRef(null);
  const [left, setLeft] = useState([]); // lines the reader left out (not parts); Mike can put one back
  const [adding, setAdding] = useState(null); // key of the line whose "Add as new part" form is open
  const [vendors, setVendors] = useState(null);
  const [showPart, setShowPart] = useState(null); // the matched part whose details are open: { id, vendor }

  const grouped = jobs.some((j) => 'recent' in j);
  const jobOptions = useMemo(() => (grouped ? jobs : [...jobs].sort((a, b) => String(b.jobRef).localeCompare(String(a.jobRef), undefined, { numeric: true }))), [jobs, grouped]);
  const jobOption = (j) => <option key={j.id} value={j.jobRef}>{j.jobRef}{j.name ? ` – ${j.name}` : ''}</option>;

  async function loadOpen() {
    try { setOpen((await captureCall('captures')).captures); } catch (e) { setErr(e.message); }
  }
  useEffect(() => { loadOpen(); }, []);

  function showReview(c, photoUrl) {
    setCap(c); setAdding(null); setRows(toRows(c.lines)); setLeft((c.ignored ?? []).map((x) => ({ ...x, key: ++keySeq }))); setJobRef(c.jobRef ?? c.suggestedJobRef ?? '');
    if (photoUrl) setPhoto(photoUrl);
    setStage('review');
  }

  async function read(id) {
    setStatus('Reading the list… this takes a few seconds');
    const { capture } = await captureCall('capture-read', { body: { id } });
    return capture;
  }

  async function onFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErr(''); setDone(''); setStage('working');
    try {
      setStatus('Preparing the photo…');
      const small = await shrink(file);
      setPhoto(URL.createObjectURL(small));
      const { capture, upload } = await captureCall('capture-start', { body: {} });
      setStatus('Uploading…');
      await uploadTo(upload.url, small, (p) => setStatus(`Uploading… ${Math.round(p * 100)}%`));
      if (background) {
        const id = capture.id;
        setReading((s) => new Set(s).add(id));
        setStage('home');
        setDone('Got it. The list is being read: take another photo, or review it below when it is ready.');
        loadOpen();
        captureCall('capture-read', { body: { id } })
          .catch(() => {}) // a failed read is marked on the capture ("could not be read")
          .finally(() => { setReading((s) => { const n = new Set(s); n.delete(id); return n; }); loadOpen(); });
        return;
      }
      showReview(await read(capture.id));
    } catch (ex) { setErr(ex.message); setStage('home'); loadOpen(); }
  }

  async function resume(c) {
    setErr(''); setDone(''); setStage('working'); setStatus('Opening…');
    try {
      const { capture } = await captureCall('capture-get', { params: { id: c.id } });
      setPhoto(capture.photoUrl);
      showReview(capture.status === 'review' ? capture : await read(capture.id));
    } catch (ex) { setErr(ex.message); setStage('home'); loadOpen(); }
  }

  async function discard(id) {
    if (!window.confirm('Discard this photo and its lines?')) return;
    setErr('');
    try { await captureCall('capture-discard', { body: { id } }); } catch (ex) { setErr(ex.message); }
    if (cap?.id === id) { setCap(null); setStage('home'); }
    loadOpen();
  }

  async function openAdd(key) {
    setErr('');
    if (!vendors) {
      try { setVendors((await captureCall('capture-vendors')).vendors); } catch (ex) { setErr(ex.message); return; }
    }
    setAdding(key);
  }

  // The new part matches its own line, and any other unmatched line on this list with the same part number.
  function partAdded(key, part) {
    const match = { id: part.id, itemNumber: part.itemNumber, name: part.name, vendor: part.vendor, how: 'manual' };
    const num = compactNum(part.itemNumber);
    setRows((rs) => rs.map((r) => (r.key === key || (!r.match && num.length >= 3 && compactNum(r.text).includes(num)) ? { ...r, match } : r)));
    if (part.vendor && !vendors?.some((v) => v.name === part.vendor)) setVendors(null); // reload next time: a vendor was added
    setAdding(null);
  }

  const setRow = (key, patch) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const blocked = rows.filter((r) => r.needsQty && r.qty.trim() === '').length;
  const badQty = rows.some((r) => r.qty.trim() !== '' && !/^\d{1,3}$/.test(r.qty.trim()));
  const empty = rows.some((r) => !r.text.trim());
  const canSave = !saving && rows.length > 0 && !blocked && !badQty && !empty && jobRef;

  async function save() {
    setSaving(true); setErr('');
    try {
      const lines = rows.map((r) => ({ qty: r.qty.trim() === '' ? null : Number(r.qty), text: r.text, raw: r.raw, partId: r.match?.id ?? null, how: r.match?.how ?? null }));
      const { saved } = await captureCall('capture-save', { body: { id: cap.id, jobRef, lines } });
      setDone(`Saved ${saved.lines} line${saved.lines === 1 ? '' : 's'} to ${saved.jobRef}.`);
      setCap(null); setRows([]); setStage('home'); loadOpen(); onSaved?.();
    } catch (ex) { setErr(ex.message); } finally { setSaving(false); }
  }

  const header = (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '0 0 12px' }}>
      <h3 style={{ margin: 0, color: '#78350f' }}>Capture parts list</h3>
      {onClose && <button type="button" onClick={onClose} style={btn}>{closeLabel}</button>}
    </div>
  );

  if (stage === 'working') {
    return (
      <div>{header}
        {photo && <img src={photo} alt="Parts list" style={{ width: '100%', maxHeight: '40vh', objectFit: 'contain', borderRadius: '8px', background: '#f9fafb' }} />}
        <p style={{ fontSize: '17px', color: '#374151' }} role="status">{status}</p>
      </div>
    );
  }

  if (stage === 'review' && cap) {
    const suggestedMissing = cap.jobNumber && !cap.suggestedJobRef;
    return (
      <div>{header}
        {photo && <a href={photo} target="_blank" rel="noopener noreferrer"><img src={photo} alt="Parts list (tap to zoom)" style={{ width: '100%', maxHeight: '45vh', objectFit: 'contain', borderRadius: '8px', background: '#f9fafb' }} /></a>}
        <div style={{ margin: '10px 0' }}>
          <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#374151', marginBottom: '4px' }}>Job</label>
          <select value={jobRef} onChange={(e) => setJobRef(e.target.value)} style={{ ...input, width: '100%' }}>
            <option value="">Pick the job…</option>
            {grouped
              ? (<>
                <optgroup label="Recent jobs">{jobOptions.filter((j) => j.recent).map(jobOption)}</optgroup>
                <optgroup label="Older jobs">{jobOptions.filter((j) => !j.recent).map(jobOption)}</optgroup>
              </>)
              : jobOptions.map(jobOption)}
          </select>
          <div style={{ fontSize: '12px', color: '#6b7280', marginTop: '4px' }}>
            Job line read as “{cap.firstLine ?? 'nothing'}”.
            {cap.suggestedJobRef && ` Job ${cap.suggestedJobRef} filled in from it.`}
            {suggestedMissing && <span style={{ color: '#b45309' }}> Job #{cap.jobNumber} is not in the job list; pick the job.</span>}
          </div>
        </div>
        <div style={{ fontSize: '13px', color: '#6b7280', margin: '0 0 6px' }}>{rows.length} line{rows.length === 1 ? '' : 's'} · check each one against the photo</div>
        {rows.map((r) => {
          const flag = r.needsQty && r.qty.trim() === '';
          return (
            <div key={r.key} style={{ border: `1px solid ${flag ? '#fca5a5' : '#e5e7eb'}`, background: flag ? '#fef2f2' : '#fff', borderRadius: '8px', padding: '8px', marginBottom: '8px' }}>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                <input value={r.qty} onChange={(e) => setRow(r.key, { qty: e.target.value, likely: null })} inputMode="numeric" aria-label="Quantity" placeholder="Qty"
                  style={{ ...input, width: '64px', textAlign: 'center', background: r.likely ? '#fef3c7' : '#fff' }} />
                <input value={r.text} onChange={(e) => setRow(r.key, { text: e.target.value })} aria-label="Part" style={{ ...input, flex: 1, minWidth: 0 }} />
                <button type="button" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} aria-label="Remove line" style={{ ...btn, padding: '6px 10px', color: '#b91c1c' }}>✕</button>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px', fontSize: '12px', marginTop: '4px', color: '#9ca3af' }}>
                {r.raw && <span>Read: {r.raw}</span>}
                {flag && <span style={{ color: '#b91c1c', fontWeight: '600' }}>Check quantity</span>}
                {r.likely && <span style={{ color: '#b45309' }}>Quantity likely, check it</span>}
                {r.match
                  ? <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', color: '#166534' }}>
                      <button type="button" onClick={() => setShowPart({ id: r.match.id, vendor: r.match.vendor })} title="Show the part"
                        style={{ border: 0, background: 'none', padding: '4px 0', color: '#166534', textDecoration: 'underline', textAlign: 'left', cursor: 'pointer', fontSize: '12px' }}>
                        Catalog: {[r.match.vendor, r.match.itemNumber, r.match.name].filter(Boolean).join(' · ')}
                      </button>
                      <button type="button" onClick={() => setRow(r.key, { match: null })} title="This is not the right part"
                        style={{ border: '1px solid #fca5a5', background: '#fef2f2', color: '#b91c1c', borderRadius: '999px', padding: '3px 10px', fontSize: '12px', fontWeight: '600', cursor: 'pointer', minHeight: '26px' }}>
                        Not this part ✕
                      </button>
                    </span>
                  : <span style={{ color: '#b45309' }}>No catalog match {adding !== r.key && <button type="button" onClick={() => openAdd(r.key)} style={{ border: 0, background: 'none', color: '#78350f', fontWeight: '600', textDecoration: 'underline', cursor: 'pointer', fontSize: '12px', padding: '4px' }}>Add as new part</button>}</span>}
              </div>
              {adding === r.key && !r.match && vendors && <AddPartForm text={r.text} vendors={vendors} onAdded={(p) => partAdded(r.key, p)} onCancel={() => setAdding(null)} />}
            </div>
          );
        })}
        {showPart && <PartDetail id={showPart.id} vendor={showPart.vendor} onClose={() => setShowPart(null)} />}
        <button type="button" onClick={() => setRows((rs) => [...rs, { key: ++keySeq, qty: '', text: '', raw: '', needsQty: false, likely: null, match: null }])} style={{ ...btn, width: '100%', marginBottom: '12px' }}>+ Add a line</button>
        {left.length > 0 && (
          <details style={{ fontSize: '13px', color: '#6b7280', margin: '0 0 12px' }}>
            <summary style={{ cursor: 'pointer' }}>Left out {left.length} line{left.length === 1 ? '' : 's'} that did not look like parts</summary>
            {left.map((x) => (
              <div key={x.key} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 0', borderBottom: '1px solid #f3f4f6' }}>
                <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>“{x.text}” <span style={{ color: '#9ca3af' }}>({x.why})</span></span>
                <button type="button" style={{ ...btn, padding: '4px 10px' }} onClick={() => {
                  setRows((rs) => [...rs, ...toRows([{ text: x.text, read: x.text }])]);
                  setLeft((ls) => ls.filter((y) => y.key !== x.key));
                }}>Put back</button>
              </div>
            ))}
          </details>
        )}
        {err && <p style={{ color: '#b91c1c' }}>{err}</p>}
        <div style={{ position: 'sticky', bottom: 0, background: '#fff', padding: '8px 0', display: 'grid', gap: '8px' }}>
          {!jobRef && <div style={{ fontSize: '13px', color: '#b45309' }}>Pick the job to save.</div>}
          {blocked > 0 && <div style={{ fontSize: '13px', color: '#b91c1c' }}>{blocked} line{blocked === 1 ? ' needs' : 's need'} a quantity (or remove {blocked === 1 ? 'it' : 'them'}).</div>}
          {badQty && <div style={{ fontSize: '13px', color: '#b91c1c' }}>Quantities must be whole numbers up to 999.</div>}
          {empty && <div style={{ fontSize: '13px', color: '#b91c1c' }}>A line has no text: fill it in or remove it.</div>}
          <button type="button" disabled={!canSave} onClick={save} style={{ ...big, background: canSave ? '#78350f' : '#d1d5db', color: '#fff' }}>{saving ? 'Saving…' : `Save to ${jobRef || 'job'}`}</button>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" onClick={() => { setStage('home'); setCap(null); loadOpen(); }} style={{ ...btn, flex: 1 }}>Finish later</button>
            <button type="button" onClick={async () => {
              const id = cap.id;
              setErr(''); setStage('working');
              try { showReview(await read(id)); } catch (ex) { setErr(ex.message); setStage('review'); }
            }} style={{ ...btn, flex: 1 }}>Read again</button>
            <button type="button" onClick={() => discard(cap.id)} style={{ ...btn, flex: 1, color: '#b91c1c' }}>Discard</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div>{header}
      <input ref={camRef} type="file" accept="image/*" capture="environment" onChange={onFile} style={{ display: 'none' }} />
      <input ref={libRef} type="file" accept="image/*" onChange={onFile} style={{ display: 'none' }} />
      <div style={{ display: 'grid', gap: '10px', marginBottom: '16px' }}>
        <button type="button" onClick={() => camRef.current?.click()} style={{ ...big, background: '#78350f', color: '#fff' }}>Take a photo of the list</button>
        <button type="button" onClick={() => libRef.current?.click()} style={{ ...big, background: '#fff', color: '#78350f', border: '2px solid #78350f' }}>Choose from photos</button>
      </div>
      <p style={{ fontSize: '13px', color: '#6b7280', margin: '0 0 12px' }}>
        Lay the sheet flat in good light and fill the frame with the sheet, so no calendar or screen shows around it. Upright or sideways both work. The list is read on Caliber's server (no AI service), and nothing reaches a job until you check the lines and tap Save. Keep using the Google Sheet as usual during the trial.
      </p>
      {done && <p style={{ color: '#166534', fontWeight: '600' }}>{done}</p>}
      {err && <p style={{ color: '#b91c1c' }}>{err}</p>}
      {open?.length > 0 && (
        <div>
          <div style={{ fontSize: '14px', fontWeight: '600', color: '#374151', margin: '0 0 6px' }}>Waiting for review ({open.length})</div>
          {open.map((c) => (
            <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '8px 10px', marginBottom: '6px' }}>
              <div style={{ flex: 1, minWidth: 0, fontSize: '13px', color: '#374151' }}>
                <div style={{ fontWeight: '600', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.firstLine || c.jobRef || 'Not read yet'}</div>
                <div style={{ color: '#6b7280', fontSize: '12px' }}>
                  {when(c.createdAt)} · {c.createdBy}
                  {c.status === 'review' && ` · ${c.lineCount} lines`}
                  {c.status === 'reading' && !reading.has(c.id) && ' · not read yet'}
                  {c.status === 'failed' && <span style={{ color: '#b91c1c' }}> · could not be read</span>}
                </div>
              </div>
              {reading.has(c.id)
                ? <span role="status" style={{ fontSize: '13px', color: '#6b7280', padding: '0 6px' }}>Reading…</span>
                : <button type="button" onClick={() => resume(c)} style={btn}>{c.status === 'review' ? 'Review' : 'Read again'}</button>}
              <button type="button" onClick={() => discard(c.id)} aria-label="Discard" style={{ ...btn, color: '#b91c1c' }}>✕</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// A matched catalog part: its picture, number, name and details, so Mike can see it is the right one.
function PartDetail({ id, vendor, onClose }) {
  const [p, setP] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let gone = false;
    captureCall('vendor-part', { params: { id } }).then((d) => { if (!gone) setP(d.part); }).catch((e) => { if (!gone) setErr(e.message); });
    return () => { gone = true; };
  }, [id]);
  const price = p?.price?.price != null ? `$${Number(p.price.price).toFixed(2)}${p.price.unit ? ` / ${p.price.unit}` : ''}` : null;
  return (
    <PartWindow onClose={onClose}>
      <div style={{ padding: '14px 16px', display: 'grid', gap: '10px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', alignItems: 'flex-start' }}>
          <div>
            <div style={{ fontSize: '12px', color: '#6b7280' }}>{[vendor, p?.category].filter(Boolean).join(' · ')}</div>
            <div style={{ fontSize: '16px', fontWeight: '700', color: '#111827' }}>{p?.name ?? (err ? 'Part' : 'Loading…')}</div>
            {p?.itemNumber && <div style={{ fontSize: '14px', color: '#374151', fontFamily: 'ui-monospace, monospace' }}>{p.itemNumber}</div>}
          </div>
          <button type="button" onClick={onClose} style={btn}>Close</button>
        </div>
        {err && <div style={{ color: '#b91c1c', fontSize: '13px' }}>Could not load the part: {err}</div>}
        {p && (p.image
          ? <img src={p.image} alt={p.name} style={{ width: '100%', maxHeight: '55vh', objectFit: 'contain', background: '#f9fafb', borderRadius: '8px' }} />
          : <div style={{ padding: '24px', textAlign: 'center', color: '#9ca3af', background: '#f9fafb', borderRadius: '8px', fontSize: '13px' }}>No picture for this part</div>)}
        {p?.options && <div style={{ whiteSpace: 'pre-line', fontSize: '13px', color: '#374151' }}>{p.options}</div>}
        {p?.description && <div style={{ whiteSpace: 'pre-line', fontSize: '13px', color: '#6b7280' }}>{p.description}</div>}
        {p && (price || p.page) && (
          <div style={{ fontSize: '12px', color: '#6b7280' }}>{[price && `Last price ${price}`, p.page && `Catalog page ${p.page}`].filter(Boolean).join(' · ')}</div>
        )}
      </div>
    </PartWindow>
  );
}
