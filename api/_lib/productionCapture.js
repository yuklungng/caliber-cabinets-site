/* global process, Buffer */
/**
 * Parts lists captured with a phone camera (db/production/013, "Schema Sketch - Parts List Capture from iPhone").
 * Mounted inside handleProduction (?resource=production&action=capture-...). It would be its own function, so only it
 * carries the OCR models, but the preview's Vercel plan allows 12 functions and /api already has 12. The models are
 * imported only when a photo is read, so other admin-settings calls never load them.
 *
 * The phone uploads the photo straight to the private order-photos bucket (dev-order-photos in test) with a one-time link; the server
 * reads it with the PaddleOCR models in ./ocr (no AI service, no key). Nothing reaches a job until Mike reviews
 * the lines and saves them: then they become dev_hardware_parts rows (source 'capture', order_source_row_id = the
 * capture's id) and the job card shows them as one more hardware order. The Google Sheets are never written.
 *
 *   GET  captures                                 open captures (reading, review, failed), newest first
 *   GET  capture-jobs                             a short job list for the job picker (the phone does not load every job)
 *   POST capture-start                            new capture + one-time upload link for its photo
 *   POST capture-read     { id }                  read the photo; lines, catalog matches and a suggested job
 *   GET  capture-get      ?id=                    one capture with a signed photo link
 *   POST capture-save     { id, jobRef, lines }   write the lines to the job (once)
 *   POST capture-discard  { id }                  soft-delete the capture and delete its photo
 *   GET  capture-vendors                          vendors, for "Add as new part"
 *   POST capture-add-part { vendorId | vendorName, itemNumber, name }
 *                                                 add a part Mike confirmed from a line that had no catalog match
 *                                                 (source 'manual', active); a new vendor name adds the vendor too
 */
import { NOT_ON, bucketName } from './productionMode.js';
import { matchPart, vendorKey } from './ocr/rules.js';

export const PHOTO_BUCKET = bucketName('order-photos');
const LINK_SECONDS = 3600;
const MAX_LINES = 200;
const MAX_TEXT = 300;
const MATCH_HOW = new Set(['item_number', 'model', 'name', 'guide', 'manual']);
const ACTIONS = new Set(['captures', 'capture-jobs', 'capture-start', 'capture-read', 'capture-get', 'capture-save', 'capture-discard', 'capture-vendors', 'capture-add-part', 'capture-relink']);
export const isCaptureAction = (action) => ACTIONS.has(action);
const isId = (v) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);
const must = ({ data, error }) => { if (error) throw new Error(error.message); return data; };

async function client() {
  const { createClient } = await import('@supabase/supabase-js');
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/** Active vendor catalog parts, for matching: [{ id, item_number, name, options, vendor_id }] and a lookup with vendor names. */
async function catalog(supabase, tbl) {
  const parts = [];
  for (let from = 0; ; from += 1000) {
    const data = must(await supabase.from(tbl('vendor_parts')).select('id, item_number, name, options, vendor_id')
      .is('removed_at', null).neq('status', 'rejected').range(from, from + 999));
    parts.push(...data);
    if (data.length < 1000) break;
  }
  const vendors = must(await supabase.from(tbl('vendors')).select('id, name'));
  const vendorName = new Map(vendors.map((v) => [v.id, v.name]));
  const byId = new Map(parts.map((p) => [p.id, { id: p.id, itemNumber: p.item_number, name: p.name, vendor: vendorName.get(p.vendor_id) ?? null }]));
  return { parts, byId };
}

// The production sheet files jobs under year headings ("Year 2019", "YEAR 2025"; 2022's reads "92 jobs"), not by
// finished or open. A job counts as recent when its year (from the heading or a temporary ref like "T25-SMITH") is
// this year or last, or when its job number is among the newest. Job numbers run in order, so newest = highest;
// the newest is the highest number with another within 100 below it, so a stray typo (such as #8523) is skipped.
const NEWEST_NUMBERS = 150;
const yearOf = (r) => {
  const t = String(r.job_ref ?? '').match(/^T(\d{2})-/i);
  if (t) return 2000 + Number(t[1]);
  const s = String(r.section ?? '').match(/\b(20\d{2})\b/);
  return s ? Number(s[1]) : null;
};

/**
 * Jobs for the picker: recent jobs first, then older ones; in each group temporary refs (new jobs with no invoice
 * number yet) first, then newest job number first. Rows: production_jobs. Returns [{ id, jobRef, name, recent }].
 */
export function orderJobsForPicker(rows, today = new Date()) {
  const thisYear = today.getFullYear();
  const numbers = rows.map((r) => Number(r.job_number)).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => b - a);
  const top = numbers.find((n, i) => i + 1 < numbers.length && n - numbers[i + 1] <= 100) ?? numbers[0] ?? null;
  const isNew = (n) => top !== null && n > top - NEWEST_NUMBERS && n <= top;
  return rows
    .map((r) => {
      const n = r.job_number ? Number(r.job_number) : null;
      const y = yearOf(r);
      const recent = /^P-/.test(r.job_ref ?? '') || (y !== null && y >= thisYear - 1) || (n !== null && isNew(n));
      return { id: r.id, jobRef: r.job_ref, name: r.job_name, recent, n, y };
    })
    .sort((a, b) => (b.recent - a.recent)
      || ((a.n === null) !== (b.n === null) ? (a.n === null ? -1 : 1) : 0)
      || ((b.n ?? 0) - (a.n ?? 0)) || ((b.y ?? 0) - (a.y ?? 0))
      || String(a.jobRef).localeCompare(String(b.jobRef)))
    .map(({ id, jobRef, name, recent }) => ({ id, jobRef, name, recent }));
}

const shapeCapture = (c, extra = {}) => ({
  id: c.id, status: c.status, jobRef: c.job_ref, firstLine: c.first_line,
  jobNumber: c.read_lines?.jobNumber ?? null, suggestedJobRef: c.read_lines?.suggestedJobRef ?? null,
  lines: c.read_lines?.items ?? [], ignored: c.read_lines?.ignored ?? [], reader: c.reader, readMs: c.read_ms, error: c.error,
  createdBy: c.created_by, createdAt: c.created_at, savedBy: c.saved_by, savedAt: c.saved_at,
  ...extra,
});

/** Checks the lines Mike saves. Returns [{ qty, text, raw, partId, how }] or throws an Error fit to show. */
export function cleanSaveLines(lines) {
  if (!Array.isArray(lines) || !lines.length) throw new Error('There are no lines to save');
  if (lines.length > MAX_LINES) throw new Error(`A list can have up to ${MAX_LINES} lines`);
  return lines.map((l, i) => {
    const text = String(l?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) throw new Error(`Line ${i + 1} has no text`);
    if (text.length > MAX_TEXT) throw new Error(`Line ${i + 1} is too long (${MAX_TEXT} characters at most)`);
    let qty = l?.qty;
    if (qty === '' || qty === undefined) qty = null;
    if (qty !== null) {
      qty = Number(qty);
      if (!Number.isInteger(qty) || qty < 0 || qty > 999) throw new Error(`Line ${i + 1}: quantity must be a whole number from 0 to 999`);
    }
    const partId = l?.partId ?? null;
    if (partId !== null && !isId(partId)) throw new Error(`Line ${i + 1}: the catalog part is invalid`);
    const how = partId ? (MATCH_HOW.has(l?.how) ? l.how : 'manual') : null;
    return { qty, text, raw: String(l?.raw ?? '').slice(0, MAX_TEXT), partId, how };
  });
}

/** Checks a part Mike adds from a captured line. Returns { vendorId, vendorName, itemNumber, name } or throws. */
export function cleanNewPart(b) {
  const one = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const vendorId = b?.vendorId ?? null;
  if (vendorId !== null && !isId(vendorId)) throw new Error('The vendor is invalid');
  const vendorName = one(b?.vendorName, 80);
  if (!vendorId && !vendorName) throw new Error('Pick the vendor or type a new vendor name');
  const itemNumber = one(b?.itemNumber, 60) || null;
  const name = one(b?.name, 200) || itemNumber;
  if (!name) throw new Error('Give the part a number or a description');
  return { vendorId, vendorName, itemNumber, name };
}

export async function handleCapture(req, res, auth, { tbl, tableMode, canWrite = () => tableMode() === 'dev' }) {
  const action = req.query?.action;
  const isPost = req.method === 'POST';
  if (isPost && !canWrite()) return res.status(403).json({ error: NOT_ON });
  const t = tbl('order_captures');
  const who = String(auth.user?.name ?? auth.user?.email ?? 'admin');
  const now = new Date().toISOString();
  const body = req.body ?? {};
  res.setHeader('Cache-Control', 'no-store');

  try {
    const supabase = await client();
    const load = async (id) => must(await supabase.from(t).select('*').eq('id', id).is('removed_at', null).maybeSingle());

    if (action === 'captures' && req.method === 'GET') {
      const rows = must(await supabase.from(t).select('*').is('removed_at', null)
        .in('status', ['reading', 'review', 'failed']).order('created_at', { ascending: false }).limit(30));
      return res.status(200).json({ captures: rows.map((c) => shapeCapture(c, { lines: undefined, lineCount: c.read_lines?.items?.length ?? 0 })) });
    }

    if (action === 'capture-jobs' && req.method === 'GET') {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const data = must(await supabase.from(tbl('production_jobs')).select('id, job_ref, job_name, job_number, section')
          .is('removed_at', null).range(from, from + 999));
        rows.push(...data);
        if (data.length < 1000) break;
      }
      return res.status(200).json({ jobs: orderJobsForPicker(rows) });
    }

    if (action === 'capture-start' && isPost) {
      const id = crypto.randomUUID();
      const path = `${id}/photo.jpg`;
      must(await supabase.from(t).insert({ id, photo_path: path, status: 'reading', created_by: who }));
      const { data: up, error } = await supabase.storage.from(PHOTO_BUCKET).createSignedUploadUrl(path);
      if (error) {
        await supabase.from(t).update({ status: 'failed', error: 'Could not start the upload' }).eq('id', id);
        throw new Error(error.message);
      }
      return res.status(200).json({ capture: { id }, upload: { url: up.signedUrl, path } });
    }

    if (action === 'capture-read' && isPost) {
      if (!isId(body.id)) return res.status(400).json({ error: 'id is required' });
      const cap = await load(body.id);
      if (!cap) return res.status(404).json({ error: 'Capture not found' });
      if (!['reading', 'failed', 'review'].includes(cap.status)) return res.status(409).json({ error: 'This capture is already saved' });
      const { data: blob, error: dlErr } = await supabase.storage.from(PHOTO_BUCKET).download(cap.photo_path);
      if (dlErr || !blob) return res.status(400).json({ error: 'The photo has not been uploaded yet' });
      try {
        const { readList, READER_VERSION } = await import('./ocr/reader.js');
        const read = await readList(Buffer.from(await blob.arrayBuffer()));
        const { parts, byId } = await catalog(supabase, tbl);
        const items = read.items.map((it) => {
          const m = matchPart(it.text, parts);
          return { ...it, match: m ? { ...byId.get(m.partId), how: m.how } : null };
        });
        let suggestedJobRef = null;
        if (read.jobNumber) {
          const job = must(await supabase.from(tbl('production_jobs')).select('job_ref')
            .eq('job_number', read.jobNumber).is('removed_at', null).limit(1).maybeSingle());
          suggestedJobRef = job?.job_ref ?? null;
        }
        const readLines = { jobLine: read.jobLine, jobNumber: read.jobNumber, suggestedJobRef, items, ignored: read.ignored ?? [], rotated: read.rotated ?? 0, size: read.size };
        const row = must(await supabase.from(t).update({
          status: 'review', first_line: read.jobLine, read_lines: readLines, reader: READER_VERSION, read_ms: read.ms,
          error: null, job_ref: cap.job_ref ?? suggestedJobRef,
        }).eq('id', cap.id).select('*').single());
        return res.status(200).json({ capture: shapeCapture(row) });
      } catch (e) {
        await supabase.from(t).update({ status: 'failed', error: String(e.message ?? e).slice(0, 500) }).eq('id', cap.id);
        throw e;
      }
    }

    if (action === 'capture-get' && req.method === 'GET') {
      const id = req.query.id;
      if (!isId(id)) return res.status(400).json({ error: 'id is required' });
      const cap = await load(id);
      if (!cap) return res.status(404).json({ error: 'Capture not found' });
      const { data: link } = await supabase.storage.from(PHOTO_BUCKET).createSignedUrl(cap.photo_path, LINK_SECONDS);
      return res.status(200).json({ capture: shapeCapture(cap, { photoUrl: link?.signedUrl ?? null }) });
    }

    if (action === 'capture-save' && isPost) {
      if (!isId(body.id)) return res.status(400).json({ error: 'id is required' });
      let lines;
      try { lines = cleanSaveLines(body.lines); } catch (e) { return res.status(400).json({ error: e.message }); }
      const jobRef = String(body.jobRef ?? '').trim();
      if (!jobRef) return res.status(400).json({ error: 'Pick the job this list is for' });
      const job = must(await supabase.from(tbl('production_jobs')).select('job_ref').eq('job_ref', jobRef).is('removed_at', null).limit(1).maybeSingle());
      if (!job) return res.status(400).json({ error: `Job ${jobRef} was not found` });
      const partIds = [...new Set(lines.map((l) => l.partId).filter(Boolean))];
      if (partIds.length) {
        const found = must(await supabase.from(tbl('vendor_parts')).select('id').in('id', partIds));
        if (found.length !== partIds.length) return res.status(400).json({ error: 'A catalog part on this list no longer exists' });
      }
      // Claim the capture first, so a second tap (or a second phone) cannot write the lines twice.
      const claimed = must(await supabase.from(t).update({ status: 'saved', job_ref: jobRef, saved_by: who, saved_at: now })
        .eq('id', body.id).eq('status', 'review').is('removed_at', null).select('id'));
      if (!claimed.length) return res.status(409).json({ error: 'This capture was already saved or discarded' });
      const { error } = await supabase.from(tbl('hardware_parts')).insert(lines.map((l, i) => ({
        order_source_row_id: body.id, job_ref: jobRef, line_no: i + 1, qty: l.qty, part_name: l.text, raw_line: l.raw,
        source: 'capture', vendor_part_id: l.partId, match_how: l.how, created_at: now, updated_at: now,
      })));
      if (error) {
        await supabase.from(t).update({ status: 'review', saved_by: null, saved_at: null }).eq('id', body.id);
        throw new Error(error.message);
      }
      return res.status(200).json({ saved: { id: body.id, jobRef, lines: lines.length } });
    }

    // One-off: match saved hardware lines that have no catalog part yet (the sheet's old lines, and captures saved
    // before a vendor's parts were added). POST { commit }: without commit, counts and examples only. Lines a person
    // matched or unmatched by hand ('manual') are left alone.
    if (action === 'capture-relink' && isPost) {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const data = must(await supabase.from(tbl('hardware_parts')).select('id, part_name, match_how')
          .is('removed_at', null).is('vendor_part_id', null).range(from, from + 999));
        rows.push(...data);
        if (data.length < 1000) break;
      }
      const { parts, byId } = await catalog(supabase, tbl);
      const found = [];
      for (const r of rows) {
        if (r.match_how === 'manual' || !r.part_name) continue;
        const m = matchPart(r.part_name, parts);
        if (m) found.push({ id: r.id, text: r.part_name, partId: m.partId, how: m.how });
      }
      const byHow = {}; const byVendor = {};
      for (const f of found) {
        byHow[f.how] = (byHow[f.how] ?? 0) + 1;
        const v = byId.get(f.partId)?.vendor ?? '?';
        byVendor[v] = (byVendor[v] ?? 0) + 1;
      }
      let written = 0;
      if (body.commit === true) {
        const groups = new Map();
        for (const f of found) {
          const k = `${f.partId}|${f.how}`;
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(f.id);
        }
        for (const [k, ids] of groups) {
          const [partId, how] = k.split('|');
          for (let i = 0; i < ids.length; i += 200) {
            const done = must(await supabase.from(tbl('hardware_parts')).update({ vendor_part_id: partId, match_how: how })
              .in('id', ids.slice(i, i + 200)).is('vendor_part_id', null).select('id'));
            written += done.length;
          }
        }
      }
      const examples = found.slice(0, 400).map((f) => ({ text: f.text, how: f.how, part: byId.get(f.partId) ?? null }));
      return res.status(200).json({ unlinked: rows.length, matched: found.length, byHow, byVendor, written, examples });
    }

    if (action === 'capture-discard' && isPost) {
      if (!isId(body.id)) return res.status(400).json({ error: 'id is required' });
      const cap = await load(body.id);
      if (!cap) return res.status(404).json({ error: 'Capture not found' });
      if (cap.status === 'saved') return res.status(409).json({ error: 'A saved list is changed on the job card, not discarded' });
      must(await supabase.from(t).update({ status: 'discarded', removed_at: now }).eq('id', cap.id));
      await supabase.storage.from(PHOTO_BUCKET).remove([cap.photo_path]); // a photo left behind is harmless
      return res.status(200).json({ discarded: cap.id });
    }

    if (action === 'capture-vendors' && req.method === 'GET') {
      const vendors = must(await supabase.from(tbl('vendors')).select('id, name').is('removed_at', null).order('name'));
      return res.status(200).json({ vendors });
    }

    if (action === 'capture-add-part' && isPost) {
      let part;
      try { part = cleanNewPart(body); } catch (e) { return res.status(400).json({ error: e.message }); }
      let vendor;
      if (part.vendorId) {
        vendor = must(await supabase.from(tbl('vendors')).select('id, name').eq('id', part.vendorId).is('removed_at', null).maybeSingle());
        if (!vendor) return res.status(400).json({ error: 'That vendor no longer exists' });
      } else {
        const all = must(await supabase.from(tbl('vendors')).select('id, name').is('removed_at', null));
        vendor = all.find((v) => vendorKey(v.name) === vendorKey(part.vendorName));
        if (!vendor) vendor = must(await supabase.from(tbl('vendors')).insert({ name: part.vendorName, created_by: who }).select('id, name').single());
      }
      // The same number (or, with no number, the same name) from this vendor already in the catalog: use that part.
      const live = must(await supabase.from(tbl('vendor_parts')).select('id, item_number, name, status').eq('vendor_id', vendor.id)
        .is('removed_at', null).neq('status', 'rejected'));
      const key = (p) => String(p.item_number ?? p.itemNumber ?? `~${p.name}`).toLowerCase();
      let row = live.find((p) => key(p) === key(part));
      const existed = Boolean(row);
      if (!row) {
        row = must(await supabase.from(tbl('vendor_parts')).insert({
          vendor_id: vendor.id, kind: 'hardware', item_number: part.itemNumber, name: part.name, status: 'active', source: 'manual',
          created_by: who, created_at: now, reviewed_by: who, reviewed_at: now,
        }).select('id, item_number, name, status').single());
      }
      return res.status(200).json({ part: { id: row.id, itemNumber: row.item_number, name: row.name, vendor: vendor.name, existed } });
    }

    return res.status(400).json({ error: 'Unknown capture action' });
  } catch (e) {
    console.error('[production-capture]', action, e);
    return res.status(500).json({ error: String(e.message ?? e) });
  }
}
