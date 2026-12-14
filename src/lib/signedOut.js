/**
 * What to do with a 401. The portal's own API answers { error: 'Unauthorized' } (JSON) when the session is gone; on a
 * preview, Vercel's deployment protection also answers 401 (an HTML page) once its own sign-in cookie runs out. Only
 * the first one should sign the user out: for the second, reloading lets Vercel sign the browser in again and the
 * portal session (still valid on the server) is kept.
 *
 * Returns true when the portal session is gone. A second non-portal 401 within a minute also counts, so a reload can
 * never loop.
 */
const KEY = 'reloaded_for_401';

export async function portalSessionGone(response) {
  let portal = false;
  try {
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('application/json')) portal = (await response.clone().json())?.error === 'Unauthorized';
  } catch { portal = false; }
  if (portal) return true;
  const last = Number(sessionStorage.getItem(KEY) ?? 0);
  if (Date.now() - last < 60_000) { sessionStorage.removeItem(KEY); return true; }
  sessionStorage.setItem(KEY, String(Date.now()));
  return false;
}

// Preview builds sit behind Vercel's own sign-in. When its check expires (about hourly), Vercel sends the tab
// through its login and back, and the tab comes back without its sessionStorage, so the portal sign-in was lost
// although the server session (7 days) was still good. On preview hosts only, a copy of the sign-in is kept in
// localStorage and put back on load; signing out, or the server rejecting the token, removes it. Production keeps
// the sign-in for the tab only, as before.
const COPY = 'preview_admin_signin';
const onPreview = () => { try { return location.hostname.endsWith('.vercel.app'); } catch { return false; } };

export function keepPreviewSignIn() {
  if (!onPreview()) return;
  try {
    const token = sessionStorage.getItem('admin_token'); const user = sessionStorage.getItem('admin_user');
    if (token && user) localStorage.setItem(COPY, JSON.stringify({ token, user }));
  } catch { /* storage blocked */ }
}

export function restorePreviewSignIn() {
  if (!onPreview()) return;
  try {
    if (sessionStorage.getItem('admin_token')) return;
    const saved = JSON.parse(localStorage.getItem(COPY) ?? 'null');
    if (saved?.token && saved?.user) { sessionStorage.setItem('admin_token', saved.token); sessionStorage.setItem('admin_user', saved.user); }
  } catch { /* storage blocked or bad copy */ }
}

export function forgetPreviewSignIn() {
  try { localStorage.removeItem(COPY); } catch { /* storage blocked */ }
}
