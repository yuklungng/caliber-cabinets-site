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
