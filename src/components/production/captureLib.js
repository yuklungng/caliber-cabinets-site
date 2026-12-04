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
export async function openCapturePhoto(id) {
  const w = window.open('', '_blank');
  try {
    const { capture } = await captureCall('capture-get', { params: { id } });
    if (capture.photoUrl && w) w.location.href = capture.photoUrl; else w?.close();
  } catch (e) { w?.close(); alert(`Could not open the photo: ${e.message}`); }
}

