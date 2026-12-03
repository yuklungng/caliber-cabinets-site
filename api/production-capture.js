import './_lib/readonly.js';
import { checkAuth } from './_lib/auth.js';
import { isProductionModuleEnabled, tableMode, tbl } from './_lib/production.js';
import { handleCapture } from './_lib/productionCapture.js';

// Parts lists captured with a phone camera. Its own function because the OCR models make it large (see vercel.json).
// Same access as the rest of the production module: flag on, super admin only.
export default async function handler(req, res) {
  const auth = await checkAuth(req);
  if (!auth.ok) return res.status(401).json({ error: 'Unauthorized' });
  if (!isProductionModuleEnabled()) return res.status(404).json({ error: 'Not found' });
  if (!auth.isSuperAdmin) return res.status(403).json({ error: 'Super admin required' });
  return handleCapture(req, res, auth, { tbl, tableMode });
}
