// Client calls for the phone capture (admin-settings.js ?resource=production, api/_lib/productionCapture.js), shared by CaptureView and the job cards.

const API = '/api/admin-settings?resource=production&action=';
const authHeaders = () => ({ Authorization: `Bearer ${sessionStorage.getItem('admin_token') ?? ''}` });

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

