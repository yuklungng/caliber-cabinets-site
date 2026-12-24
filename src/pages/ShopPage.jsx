import { useCallback, useEffect, useRef, useState } from 'react';
import ShopTouch from '../components/production/ShopTouch.jsx';
import { applyTick } from '../components/production/shopStages.js';
import { todayIso } from '../components/production/weekSchedule.js';
import { portalSessionGone, restorePreviewSignIn } from '../lib/signedOut.js';

// The touchscreen in the shop (/shop). It loads the jobs on the floor, keeps them fresh, and saves step ticks.
// Meant for its own sign-in (role 'shop'), which can do nothing else; an admin can use it too. The sign-in is kept on
// the device under its own key, so a shop tablet is never signed in to the office portal or the phone pages.

const TOKEN_KEY = 'shop_token';
const API = '/api/admin-settings?resource=production&action=';
const REFRESH_MS = 2 * 60_000;
const NEW_VERSION_MS = 12 * 3600_000; // an idle screen reloads itself twice a day, to pick up new versions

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
      const r = await fetch(`${API}shop-jobs&today=${day}`, { headers: { Authorization: `Bearer ${token}` } });
      if (r.status === 401) { if (await portalSessionGone(r)) signOut(); else window.location.reload(); return; }
      if (r.status === 403 || r.status === 404) { setDenied('This sign-in cannot open the shop screen.'); return; }
      if (!r.ok) throw new Error(`Status ${r.status}`);
      const d = await r.json();
      if (before !== saves.current || saving.current) return;
      setJobs(d.jobs); setToday(day); setLoadedAt(new Date()); setOffline(false); setDenied('');
    } catch { setOffline(true); }
  }, [token, signOut]);

  useEffect(() => {
    const opened = Date.now();
    const touched = () => { lastTouch.current = Date.now(); };
    const tick = () => {
      if (document.hidden) return;
      if (Date.now() - opened > NEW_VERSION_MS && Date.now() - lastTouch.current > 5 * 60_000 && navigator.onLine) { window.location.reload(); return; }
      load();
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

  const onStep = useCallback(async (job, step, done) => {
    saving.current += 1; saves.current += 1;
    let stale = false;
    try {
      const r = await fetch(`${API}step-set`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ rowId: job.rowId, step, done }),
      });
      if (r.status === 401 && await portalSessionGone(r)) { signOut(); return; }
      const d = await r.json().catch(() => ({}));
      stale = r.status === 409; // another screen moved this job on
      if (!r.ok) throw new Error(d.error || `Status ${r.status}`);
      setJobs((list) => list?.map((j) => (j.id === job.id ? applyTick(j, step, d.tick) : j)) ?? list);
    } finally {
      saving.current -= 1;
      if (stale) load();
    }
  }, [token, signOut, load]);

  if (!token) return <SignIn onSignedIn={setToken} />;
  if (denied) return <div style={{ padding: '40px', fontSize: '22px', fontFamily: 'system-ui, sans-serif' }}><p>{denied}</p><button type="button" onClick={signOut} style={{ fontSize: '20px', padding: '14px 22px' }}>Sign in again</button></div>;
  return <ShopTouch jobs={jobs} today={today} loadedAt={loadedAt} offline={offline} onStep={onStep} onRetry={load} />;
}
