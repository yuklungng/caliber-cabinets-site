import { lazy, Suspense, useEffect, useState } from 'react';
import { portalSessionGone } from '../lib/signedOut.js';
import { Link, Navigate, Route, Routes } from 'react-router-dom';
import { MOBILE_TOKEN_KEY, MOBILE_USER_KEY, captureCall } from '../components/production/captureLib.js';

// The phone version of the Caliber Admin Portal (/mobile). One big button per phone task; each task is its own
// screen (/mobile/<task>). It is a small page of its own, so a phone never loads the desktop admin panel.
// The sign-in is kept on the device (localStorage) until the server session ends (7 days, api/admin-auth.js) or
// "Sign out" is tapped; the desktop portal still keeps its sign-in for the tab only. All data goes through the
// same /api endpoints as the desktop, which check the session and role again on every call.

const CaptureView = lazy(() => import('../components/production/CaptureView.jsx'));

// The phone tasks. A task shows only to the people it allows; the server checks the same rule.
const TASKS = [
  {
    key: 'capture',
    title: 'Capture parts list',
    blurb: 'Photograph a handwritten hardware list. Review it here or later at the desk.',
    allowed: (user, flags) => Boolean(flags.productionModule && user?.is_super_admin),
  },
];

const BROWN = '#78350f';
const page = { maxWidth: '560px', margin: '0 auto', padding: '16px 16px calc(24px + env(safe-area-inset-bottom))', fontFamily: 'system-ui, -apple-system, sans-serif', color: '#111827' };
const field = { width: '100%', padding: '14px', fontSize: '17px', border: '1px solid #d1d5db', borderRadius: '10px', boxSizing: 'border-box' };
const bigBtn = { width: '100%', padding: '16px', fontSize: '18px', fontWeight: '700', borderRadius: '12px', border: 0, background: BROWN, color: '#fff', cursor: 'pointer', minHeight: '56px' };
const smallBtn = { padding: '8px 12px', fontSize: '14px', fontWeight: '600', borderRadius: '8px', border: '1px solid #e5e7eb', background: '#fff', color: '#374151', cursor: 'pointer', minHeight: '40px' };

function readStored() {
  try {
    const token = localStorage.getItem(MOBILE_TOKEN_KEY);
    const user = JSON.parse(localStorage.getItem(MOBILE_USER_KEY) ?? 'null');
    return token && user ? { token, user } : null;
  } catch { return null; }
}
function clearStored() {
  try { localStorage.removeItem(MOBILE_TOKEN_KEY); localStorage.removeItem(MOBILE_USER_KEY); } catch { /* private window */ }
}

// Home Screen install: the icon opens /mobile full screen, named "Caliber". Removed again when leaving /mobile.
function useHomeScreenTags() {
  useEffect(() => {
    const added = [];
    const add = (tag, attrs) => {
      const el = document.createElement(tag);
      Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
      document.head.appendChild(el);
      added.push(el);
    };
    add('link', { rel: 'manifest', href: '/mobile.webmanifest' });
    add('meta', { name: 'apple-mobile-web-app-capable', content: 'yes' });
    add('meta', { name: 'mobile-web-app-capable', content: 'yes' });
    add('meta', { name: 'apple-mobile-web-app-title', content: 'Caliber' });
    add('meta', { name: 'apple-mobile-web-app-status-bar-style', content: 'default' });
    add('meta', { name: 'robots', content: 'noindex, nofollow' });
    const title = document.title;
    document.title = 'Caliber Admin Portal';
    return () => { added.forEach((el) => el.remove()); document.title = title; };
  }, []);
}

function SignIn({ onSignedIn }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      const r = await fetch('/api/admin-auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'login', email, password }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? 'Sign in failed');
      localStorage.setItem(MOBILE_TOKEN_KEY, d.token);
      localStorage.setItem(MOBILE_USER_KEY, JSON.stringify(d.user));
      onSignedIn({ token: d.token, user: d.user });
    } catch (ex) { setError(ex.message); setBusy(false); }
  }

  return (
    <div style={page}>
      <h1 style={{ color: BROWN, fontSize: '24px', margin: '24px 0 4px' }}>Caliber Admin Portal</h1>
      <p style={{ color: '#6b7280', margin: '0 0 20px' }}>Sign in once on this phone. It stays signed in for 7 days.</p>
      <form onSubmit={submit} style={{ display: 'grid', gap: '12px' }}>
        <input type="email" required autoComplete="username" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} style={field} />
        <input type="password" required autoComplete="current-password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} style={field} />
        {error && <p role="alert" style={{ margin: 0, color: '#b91c1c' }}>{error}</p>}
        <button type="submit" disabled={busy} style={{ ...bigBtn, opacity: busy ? 0.6 : 1 }}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <p style={{ fontSize: '14px', color: '#6b7280', marginTop: '16px' }}>
        Forgot your password? Reset it on the <a href="/admin" style={{ color: BROWN }}>full portal</a>.
      </p>
    </div>
  );
}

function TopBar({ user, onSignOut, back }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', margin: '0 0 16px', paddingTop: 'env(safe-area-inset-top)' }}>
      {back
        ? <Link to="/mobile" style={{ ...smallBtn, textDecoration: 'none' }}>‹ Home</Link>
        : <div style={{ fontWeight: '700', color: BROWN, fontSize: '18px' }}>Caliber</div>}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
        <span style={{ fontSize: '13px', color: '#6b7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user?.name}</span>
        <button type="button" onClick={onSignOut} style={smallBtn}>Sign out</button>
      </div>
    </div>
  );
}

function Home({ tasks }) {
  return (
    <>
      <div style={{ display: 'grid', gap: '12px' }}>
        {tasks.map((t) => (
          <Link key={t.key} to={`/mobile/${t.key}`} style={{ display: 'block', textDecoration: 'none', background: '#fff', border: `2px solid ${BROWN}`, borderRadius: '14px', padding: '18px 16px' }}>
            <div style={{ fontSize: '20px', fontWeight: '700', color: BROWN }}>{t.title}</div>
            <div style={{ fontSize: '14px', color: '#4b5563', marginTop: '4px' }}>{t.blurb}</div>
          </Link>
        ))}
      </div>
      {!tasks.length && <p style={{ color: '#4b5563' }}>There is nothing for your account on the phone yet. Use the full portal for everything else.</p>}
      <p style={{ fontSize: '14px', color: '#6b7280', marginTop: '24px' }}>
        Everything else is on the <a href="/admin" style={{ color: BROWN }}>full portal</a>.
        To put this page on your Home Screen, tap Share, then “Add to Home Screen”.
      </p>
    </>
  );
}

function CaptureTask() {
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    captureCall('capture-jobs').then((d) => setJobs(d.jobs)).catch((e) => setError(e.message));
  }, []);
  if (error) return <p style={{ color: '#b91c1c' }}>Could not load the job list: {error}</p>;
  if (!jobs) return <p style={{ color: '#6b7280', fontSize: '17px' }}>Loading…</p>;
  return (
    <Suspense fallback={<p style={{ color: '#6b7280' }}>Loading…</p>}>
      <CaptureView jobs={jobs} background />
    </Suspense>
  );
}

export function MobilePage() {
  useHomeScreenTags();
  const [session, setSession] = useState(readStored);
  const [flags, setFlags] = useState(null);

  // Checks the stored sign-in and loads the feature flags; a sign-in the server no longer knows goes back to Sign in.
  useEffect(() => {
    if (!session) return;
    let gone = false;
    fetch('/api/admin-settings?resource=flags', { headers: { Authorization: `Bearer ${session.token}` } })
      .then(async (r) => {
        if (gone) return;
        if (r.status === 401) { if (await portalSessionGone(r)) { clearStored(); setSession(null); } else window.location.reload(); return; }
        setFlags(r.ok ? await r.json() : {});
      })
      .catch(() => { if (!gone) setFlags({}); });
    return () => { gone = true; };
  }, [session]);

  async function signOut() {
    const token = session?.token;
    clearStored(); setSession(null); setFlags(null);
    if (token) {
      fetch('/api/admin-auth', {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'logout' }),
      }).catch(() => {});
    }
  }

  if (!session) return <SignIn onSignedIn={setSession} />;
  if (!flags) return <div style={page}><p style={{ color: '#6b7280', fontSize: '17px' }}>Loading…</p></div>;

  const tasks = TASKS.filter((t) => t.allowed(session.user, flags));
  const allowed = (key) => tasks.some((t) => t.key === key);

  return (
    <div style={{ minHeight: '100vh', background: '#faf7f2' }}>
      <div style={page}>
        <Routes>
          <Route index element={<><TopBar user={session.user} onSignOut={signOut} /><Home tasks={tasks} /></>} />
          {allowed('capture') && (
            <Route path="capture" element={<><TopBar user={session.user} onSignOut={signOut} back /><CaptureTask /></>} />
          )}
          <Route path="*" element={<Navigate to="/mobile" replace />} />
        </Routes>
      </div>
    </div>
  );
}
