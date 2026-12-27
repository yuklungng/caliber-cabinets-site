/**
 * files-copy: the pictures and price lists of the test buckets into the live ones, once, at go-live (db/production/016 brings the
 * rows). Nothing is ever deleted or replaced. A call copies up to `most` files and says how many are left, so it is pressed or
 * called again until none are. GET only counts.
 */
import { BUCKET_NAMES, NOT_ON } from './productionMode.js';

const PAGE = 1000;

/** Every file of a bucket: Map path -> size. The storage list goes one folder at a time; a folder is an entry with no id. */
export async function listBucket(supabase, bucket) {
  const out = new Map();
  let folders = [''];
  while (folders.length) {
    const next = [];
    await inTurns(folders, 8, async (folder) => {
      for (let offset = 0; ; offset += PAGE) {
        const { data, error } = await supabase.storage.from(bucket).list(folder, { limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } });
        if (error) throw new Error(`${bucket}: ${error.message}`);
        for (const f of data) {
          const path = folder ? `${folder}/${f.name}` : f.name;
          if (f.id) out.set(path, f.metadata?.size ?? null); else next.push(path);
        }
        if (data.length < PAGE) break;
      }
    });
    folders = next;
  }
  return out;
}

/** Runs `work` over the list, `n` at a time. The first failure stops it. */
async function inTurns(list, n, work) {
  let at = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (at < list.length) await work(list[at++]); }));
}

export async function handleFilesCopy(req, res, { tableMode, canWrite, supabase, most = 300 }) {
  if (tableMode() !== 'live') return res.status(403).json({ error: 'Only with the live tables' });
  const commit = req.method === 'POST';
  if (!commit && req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (commit && !canWrite()) return res.status(403).json({ error: NOT_ON });
  res.setHeader('Cache-Control', 'no-store');
  try {
    const out = {};
    let room = most;
    for (const name of BUCKET_NAMES) {
      const [src, dst] = await Promise.all([listBucket(supabase, `dev-${name}`), listBucket(supabase, name)]);
      const missing = [...src.keys()].filter((p) => !dst.has(p));
      const now = commit ? missing.slice(0, room) : [];
      room -= now.length;
      await inTurns(now, 8, async (path) => {
        const { error } = await supabase.storage.from(`dev-${name}`).copy(path, path, { destinationBucket: name });
        if (error && !/already exists/i.test(error.message)) throw new Error(`${name}: ${error.message}`);
      });
      out[name] = {
        files: src.size, copied: now.length, left: missing.length - now.length,
        differ: [...src].filter(([p, size]) => dst.has(p) && dst.get(p) !== size).length, // there, but not the same size: look at it by hand
      };
    }
    return res.status(200).json({ buckets: out, left: Object.values(out).reduce((n, b) => n + b.left, 0) });
  } catch (e) {
    return res.status(502).json({ error: String(e.message ?? e) });
  }
}
