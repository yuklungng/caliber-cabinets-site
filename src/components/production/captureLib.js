// Client calls for the phone capture (admin-settings.js ?resource=production, api/_lib/productionCapture.js), shared by CaptureView and the job cards.

const API = '/api/admin-settings?resource=production&action=';
// The desktop portal keeps its sign-in for the tab (sessionStorage); the phone pages (/mobile) keep theirs on the
// device (localStorage, MOBILE_TOKEN_KEY), so Mike signs in once per phone.
export const MOBILE_TOKEN_KEY = 'mobile_token';
export const MOBILE_USER_KEY = 'mobile_user';
const token = () => {
  try { return sessionStorage.getItem('admin_token') || localStorage.getItem(MOBILE_TOKEN_KEY) || ''; } catch { return ''; }
};
export const authHeaders = () => ({ Authorization: `Bearer ${token()}` });

export async function captureCall(action, { params, body } = {}) {
  const qs = params ? '&' + new URLSearchParams(params).toString() : '';
  const r = await fetch(API + action + qs, body
    ? { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { headers: authHeaders() });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Status ${r.status}`);
  return data;
}

/** Opens a saved capture's photo. The tab opens before the signed link arrives, so phones don't block it. */
// A photo opens in its own small browser window, beside the portal, so several can be moved around and compared and
// the portal keeps its place. Each photo has its own window (opening it again brings it forward). A phone opens a tab.
function photoWindow(key) {
  const w = Math.min(900, Math.round(window.screen.availWidth * 0.5));
  const h = Math.round(window.screen.availHeight * 0.85);
  const name = `photo_${String(key).replace(/[^\w]/g, '').slice(-40)}`;
  return window.open('', name, `popup,width=${w},height=${h},left=${window.screen.availWidth - w - 40},top=40`);
}

/** Opens a photo by its address. Use as an onClick handler; falls back to a new tab if the window is blocked. */
export function openPhoto(url, key = url) {
  const w = photoWindow(key);
  if (w) { w.location.href = url; w.focus(); } else window.open(url, '_blank', 'noopener');
}

export async function openCapturePhoto(id) {
  const w = photoWindow(`capture${id}`); // opened during the click, before the photo address is fetched, so it is not blocked
  try {
    const { capture } = await captureCall('capture-get', { params: { id } });
    if (capture.photoUrl && w) { w.location.href = capture.photoUrl; w.focus(); } else w?.close();
  } catch (e) { w?.close(); alert(`Could not open the photo: ${e.message}`); }
}

