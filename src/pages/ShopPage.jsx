import { useCallback, useEffect, useRef, useState } from 'react';
import ShopTouch from '../components/production/ShopTouch.jsx';
import { applyVisits } from '../components/production/jobRules.js';
import { applyItem, applyOrder, applyTick, orderSeen } from '../components/production/shopStages.js';
import { todayIso } from '../components/production/weekSchedule.js';
import { restorePreviewSignIn } from '../lib/signedOut.js';

// The touchscreen in the shop (/shop). It loads the jobs on the floor, keeps them fresh, and saves step ticks.
// Meant for its own sign-in (role 'shop'), which can do nothing else; an admin can use it too. The sign-in is kept on
// the device under its own key, so a shop tablet is never signed in to the office portal or the phone pages.

const TOKEN_KEY = 'shop_token';
const API = '/api/admin-settings?resource=production&action=';
const REFRESH_MS = 2 * 60_000;
const TIMEOUT_MS = 12_000; // a stalled Wi-Fi must not leave a tap hanging
const CHANGED_MS = 12_000; // "Changed. Look again." goes away by itself
const NEW_VERSION_MS = 12 * 3600_000; // an idle screen reloads itself twice a day, to pick up new versions

/** fetch that gives up after TIMEOUT_MS. */
async function timedFetch(url, opts = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), TIMEOUT_MS);
  try { return await fetch(url, { ...opts, signal: c.signal }); } finally { clearTimeout(t); }
}

/** True only when the portal itself says the sign-in is over. Vercel's own 401 page never signs the shop screen out. */
async function signInOver(r) {
  if (r.status !== 401) return false;
  try { return (await r.clone().json())?.error === 'Unauthorized'; } catch { return false; }
}

function storedToken() {
  try {
    restorePreviewSignIn();
    return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem('admin_token') || null;
  } catch { return null; }
}

function SignIn({ onSignedIn }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const r = await fetch('/api/admin-auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'login', email, password }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? 'Sign in failed');
      try { localStorage.setItem(TOKEN_KEY, d.token); } catch { /* storage blocked: signed in until the page closes */ }
      onSignedIn(d.token);
    } catch (ex) { setError(ex.message); setBusy(false); }
  }
  const field = { padding: '18px', fontSize: '20px', border: '2px solid #d6d3d1', borderRadius: '14px' };
  return (
    <form onSubmit={submit} style={{ maxWidth: '440px', margin: '12vh auto 0', padding: '16px', display: 'grid', gap: '14px', fontFamily: 'system-ui, sans-serif' }}>
      <h1 style={{ margin: 0, color: '#78350f', fontSize: '32px' }}>Caliber shop</h1>
      <input type="email" required autoComplete="username" aria-label="Email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} style={field} />
      <input type="password" required autoComplete="current-password" aria-label="Password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} style={field} />
      {error && <p role="alert" style={{ margin: 0, color: '#b91c1c', fontSize: '18px' }}>{error}</p>}
      <button type="submit" disabled={busy} style={{ ...field, border: 0, background: '#78350f', color: '#fff', fontWeight: 700 }}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
  );
}

export function ShopPage() {
  const [token, setToken] = useState(storedToken);
  const [jobs, setJobs] = useState(null);
  const [today, setToday] = useState(todayIso);
  const [loadedAt, setLoadedAt] = useState(null);
  const [offline, setOffline] = useState(false);
  const [denied, setDenied] = useState('');
  // Taps that were not saved, each until it is saved or put away: { key, job, step | kind | item, label, done, again }, or changed:
  // true for one that was refused because the job had changed (said for a moment only).
  const [failed, setFailed] = useState([]);
  const drop = useCallback((key) => setFailed((list) => list.filter((f) => f.key !== key)), []);
  const saves = useRef(0); // goes up with every save, so a list asked for before a save never overwrites it
  const saving = useRef(0);
  const lastTouch = useRef(0);

  const signOut = useCallback(() => {
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* storage blocked */ }
    setToken(null); setJobs(null); setDenied('');
  }, []);

  const load = useCallback(async () => {
    if (!token || saving.current) return;
    const before = saves.current;
    const day = todayIso();
    try {
      const r = await timedFetch(`${API}shop-jobs&today=${day}`, { headers: { Authorization: `Bearer ${token}` } });
      if (await signInOver(r)) { signOut(); return; }
      if (r.status === 401) { // Vercel's preview check ran out: loading the page again renews it, at most every 10 minutes
        let last = 0;
        try { last = Number(localStorage.getItem('shop_reloaded') ?? 0); localStorage.setItem('shop_reloaded', String(Date.now())); } catch { last = Date.now(); }
        if (Date.now() - last > 10 * 60_000) { window.location.reload(); return; }
      }
      if (r.status === 403 || r.status === 404) { setDenied('This sign-in cannot open the shop screen.'); return; }
      if (!r.ok) throw new Error(`Status ${r.status}`);
      const d = await r.json();
      if (before !== saves.current || saving.current) return;
      setJobs(d.jobs); setToday(day); setLoadedAt(new Date()); setOffline(false); setDenied('');
      return true;
    } catch { setOffline(true); }
  }, [token, signOut]);

  useEffect(() => {
    const opened = Date.now();
    const touched = () => { lastTouch.current = Date.now(); };
    const tick = async () => {
      if (document.hidden) return;
      // Reload for a new version only when the server just answered, never into a dead connection.
      const ok = await load();
      if (ok && Date.now() - opened > NEW_VERSION_MS && Date.now() - lastTouch.current > 5 * 60_000) window.location.reload();
    };
    const first = setTimeout(load, 0);
    const timer = setInterval(tick, REFRESH_MS);
    window.addEventListener('pointerdown', touched);
    window.addEventListener('online', load);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearTimeout(first); clearInterval(timer);
      window.removeEventListener('pointerdown', touched); window.removeEventListener('online', load); document.removeEventListener('visibilitychange', tick);
    };
  }, [load]);

  // Page setup for a wall screen: keep it awake where the browser allows, and out of search engines.
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'robots'; meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    const title = document.title;
    document.title = 'Caliber shop';
    let lock = null;
    const awake = () => { if (!document.hidden) navigator.wakeLock?.request('screen').then((l) => { lock = l; }).catch(() => {}); };
    awake();
    document.addEventListener('visibilitychange', awake);
    return () => { meta.remove(); document.title = title; document.removeEventListener('visibilitychange', awake); lock?.release().catch(() => {}); };
  }, []);

  // Saves one tap: a step, an order that is here, or a punch item. Resolves to true when saved. A failure is kept here, not
  // on the job's screen, so it still shows after someone has gone back to the board. `apply` puts the answer on the job.
  const send = useCallback(async (action, what, body, apply) => {
    const { job } = what;
    const key = `${job.rowId}|${what.step ?? what.kind ?? what.item}`;
    const report = (f) => setFailed((list) => [...list.filter((x) => x.key !== key), { ...what, key, ...f }]);
    saving.current += 1; saves.current += 1; drop(key);
    let reload = false;
    try {
      const r = await timedFetch(API + action, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (await signInOver(r)) { signOut(); return false; }
      const d = await r.json().catch(() => ({}));
      if (r.status === 409 || r.status === 404) { // changed on another screen: say so, and show how it is now
        const mark = Symbol(key);
        report({ changed: mark }); reload = true;
        setTimeout(() => setFailed((list) => list.filter((f) => f.changed !== mark)), CHANGED_MS);
        return false;
      }
      if (!r.ok || !(d.tick || d.order || d.item)) throw new Error(d.error || `Status ${r.status}`);
      setJobs((list) => list?.map((j) => (j.id === job.id ? apply(j, d) : j)) ?? list);
      return true;
    } catch {
      // It may have reached the server before the answer was lost, so the list is read again.
      report({ again: () => send(action, what, body, apply) }); reload = true;
      return false;
    } finally {
      saving.current -= 1;
      if (reload) load();
    }
  }, [token, signOut, load, drop]);
  const onStep = (job, step, done, label = step) => send('step-set', { job, step, done, label }, { rowId: job.rowId, step, done }, (j, d) => applyTick(j, step, d.tick));
  const onHere = (job, kind, done, label, keep) => send('order-arrived', { job, kind, done, label }, { rowId: job.rowId, kind, done, ...(keep ? { keep } : {}), seen: orderSeen(job.orders.find((o) => o.kind === kind)) }, (j, d) => applyOrder(j, d.order));
  // seen: the materials line as it was when the box was opened, so a note made on another screen meanwhile is never written over.
  const onShort = (job, note, label, seen = orderSeen(job.orders.find((o) => o.kind === 'materials'))) => send('order-short', { job, kind: 'materials', note, label }, { rowId: job.rowId, note, seen }, (j, d) => applyOrder(j, d.order));
  // count: { id, parts, seen }, or { undo: id } to take that count back. The server gives the line back only when nobody changed it since.
  const onCount = (job, count, label) => send('order-count', { job, kind: 'hardware', count, label }, { rowId: job.rowId, ...count }, (j, d) => applyOrder(j, d.order));
  // closes: the return visits the crew was asked about. The server saves nothing when the tick would close other ones.
  const onItem = (job, item, done, closes = []) => send('item-tick', { job, item: item.id, done, label: item.text }, { id: item.id, done, ...(done ? { closes } : {}) }, (j, d) => applyVisits(applyItem(j, d.item), d.visits));

  if (!token) return <SignIn onSignedIn={setToken} />;
  if (denied) return <div style={{ padding: '40px', fontSize: '22px', fontFamily: 'system-ui, sans-serif' }}><p>{denied}</p><button type="button" onClick={signOut} style={{ fontSize: '20px', padding: '14px 22px' }}>Sign in again</button></div>;
  return <ShopTouch jobs={jobs} today={today} loadedAt={loadedAt} offline={offline} onStep={onStep} onHere={onHere} onShort={onShort} onCount={onCount} onItem={onItem} onRetry={load}
    failed={failed} onDismiss={drop} />;
}
