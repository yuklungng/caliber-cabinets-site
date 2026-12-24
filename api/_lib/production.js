/* global process */
import { isReadOnlyPreview } from './readonly.js';
import { isSheetsConfigured, listSharedSpreadsheets, listTabs, readAllRows, readColumnLinks, readTopRows, serviceAccountEmail } from './googleSheets.js';
import { SHEETS, addLinkColumn, buildRecords, buildCommentRecords, lastSourceModified, purgeOldVersions, removalsWaiting, sheetUnchanged, summarize, writeRecords } from './productionSync.js';
import { MANUAL_LINE_BASE, NORMALIZERS, cleanPartInput, hardwarePartRows, matchOrdersToJobs, readRawRows, summarizeNormalized, writeHardwareParts, writeNormalized } from './productionNormalize.js';
import { SHOP_ONLY_STEPS, applyAliases, buildJobList, mergeStepTicks, orphanOrders, readAll, shapeForShop } from './productionJobs.js';
import { activeJobs, justFinished, stepBlocked } from '../../src/components/production/shopStages.js';
import { DEAL_SYSTEM, candidateOptions, cleanDecision, cleanInvoiceEdit, dealIdsToName, invoiceAliases, resolveInvoices, resolveLinks, scheduleGroups } from './productionLinks.js';
import { addFinanceDates } from './productionDates.js';
import { batchGetDealNames, getAllPipelineDeals } from './hubspot.js';
import { handleVendors, isVendorAction } from './productionVendorsApi.js';
import { handlePriceBooks, isPriceBookAction } from './productionPriceBooksApi.js';
import { handleCapture, isCaptureAction } from './productionCapture.js';
import { applyPortal, applyStage, goneJobs, handlePortal, isMissingTable, isPortalAction, looseVisits, orderLine, portalAliases, readPortal, shapeItem, shapeVisit, withPortalLinks, withoutDoubles } from './productionPortal.js';
import { followPairs, movePortalData } from './productionFollow.js';

// A saved phone capture in the shape of a dev_hardware_orders row, for the job list.
const captureAsOrder = (c) => ({
  source_row_id: c.id, job_ref: c.job_ref, job_name: null, order_text: '', ordered_on: null, ordered_text: null,
  received_on: null, received_text: null, status: null, notes: null, photo_url: null,
  captured: { by: c.saved_by ?? c.created_by, at: c.saved_at ?? c.created_at },
});

const SCHEDULE_COLS = 'hubspot_deal_id, room, stage, label, qb_invoice_number, invoice_date, paid_date, qb_paid_amount';

// Display name for a deal, the way Financial Management shows it: the contact's name, else the deal name.
const dealName = (d) => {
  const f = d.fields ?? {};
  return [f.firstName, f.lastName].filter(Boolean).join(' ') || f.dealName || '(no name)';
};

/**
 * Production module: feature flags, table names and the status endpoint.
 *
 * Everything the module adds is behind PRODUCTION_MODULE_ENABLED (default off),
 * so pieces can merge to main without showing anything on Mike's site. The
 * module's tables are new tables named dev_<name> until go-live. Setting
 * PRODUCTION_DB_MODE=live drops the prefix (after the tables are renamed).
 *
 * Mounted through admin-settings.js (?resource=production) so this adds no
 * serverless function; move it to its own api file once the function cap on
 * Mike's plan is confirmed.
 */

const TABLES = [
  'sheet_rows_raw',
  'sheet_row_versions',
  'sync_runs',
  'sync_exceptions',
  'production_jobs',
  'install_events',
  'hardware_orders',
  'hardware_parts',
  'job_links',
  'job_step_ticks',
  'job_step_events',
  'job_invoices',
  'vendors',
  'vendor_files',
  'vendor_parts',
  'vendor_prices',
  'price_tables',
  'price_cells',
  'price_adders',
  'part_price_links',
  'order_captures',
  'job_details',
  'job_orders',
  'job_visits',
  'job_items',
  'job_changes',
];

export const SHOP_ACTIONS = ['shop-jobs', 'step-set', 'order-arrived', 'item-tick'];

export const isProductionModuleEnabled = () => process.env.PRODUCTION_MODULE_ENABLED === '1';
export const isProductionSyncEnabled = () => process.env.PRODUCTION_SYNC_ENABLED === '1';

export const tableMode = () => (process.env.PRODUCTION_DB_MODE === 'live' ? 'live' : 'dev');
export const tablePrefix = () => (tableMode() === 'live' ? '' : 'dev_');

/** Table name for a module table. Throws on a name the module does not own, so a typo can never reach an existing table. */
export function tbl(name) {
  if (!TABLES.includes(name)) throw new Error(`Unknown production table: ${name}`);
  return `${tablePrefix()}${name}`;
}

/** Flags the admin UI needs, safe to show to any signed-in admin. */
export function publicFlags() {
  return { productionModule: isProductionModuleEnabled() };
}

/**
 * Handler for ?resource=production. The caller has already authenticated.
 * With the flag off it answers 404, as if the endpoint did not exist.
 */
/** Adds catalog: { id, vendor, itemNumber, name } to each hardware line that is matched to a vendor part. */
async function attachCatalog(supabase, parts) {
  const ids = [...new Set(parts.map((p) => p.vendor_part_id).filter(Boolean))];
  if (!ids.length) return;
  const found = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase.from(tbl('vendor_parts')).select('id, vendor_id, item_number, name').in('id', ids.slice(i, i + 200)).is('removed_at', null);
    if (error) throw new Error(error.message);
    found.push(...data);
  }
  const { data: vendors, error } = await supabase.from(tbl('vendors')).select('id, name');
  if (error) throw new Error(error.message);
  const vendorName = new Map(vendors.map((v) => [v.id, v.name]));
  const byId = new Map(found.map((v) => [v.id, { id: v.id, vendor: vendorName.get(v.vendor_id) ?? null, itemNumber: v.item_number, name: v.name }]));
  for (const p of parts) if (p.vendor_part_id) p.catalog = byId.get(p.vendor_part_id) ?? null;
}

export async function handleProduction(req, res, auth) {
  if (!isProductionModuleEnabled()) return res.status(404).json({ error: 'Not found' });
  // The shop sign-in (role 'shop', api/_lib/auth.js) may only list the shop's jobs, tick their steps and punch items, and say that an order is here.
  const shopCall = SHOP_ACTIONS.includes(req.query?.action);
  if (!auth?.isSuperAdmin && !(shopCall && auth?.user?.role === 'shop')) return res.status(403).json({ error: 'Super admin required' });

  // Vendors, catalogs, parts and prices (db/production/009): productionVendorsApi.js.
  if (isVendorAction(req.query?.action)) return handleVendors(req, res, auth, { tbl, tableMode });
  if (isPriceBookAction(req.query?.action)) return handlePriceBooks(req, res, auth, { tbl, tableMode });
  // Parts lists captured with a phone camera (db/production/013): productionCapture.js. The OCR models load only on capture-read.
  if (isCaptureAction(req.query?.action)) return handleCapture(req, res, auth, { tbl, tableMode });
  // Jobs kept in the portal: starting one, its orders, people, visits and punch list (db/production/014): productionPortal.js.
  if (isPortalAction(req.query?.action)) return handlePortal(req, res, auth, { tbl, tableMode });

  if (req.method === 'GET' && req.query?.action === 'status') {
    return res.status(200).json({
      enabled: true,
      syncEnabled: isProductionSyncEnabled(),
      mode: tableMode(),
      prefix: tablePrefix(),
      readOnlyPreview: isReadOnlyPreview(),
      tables: TABLES.map(tbl),
    });
  }

  // Lists the DEV COPY spreadsheets shared with the module's service account and their tabs.
  // Read-only. Anything shared that is not named DEV COPY is reported so it can be unshared:
  // the module must only ever see copies, never Mike's originals.
  if (req.method === 'GET' && req.query?.action === 'sheets-status') {
    if (!isSheetsConfigured()) {
      return res.status(200).json({ configured: false, note: 'GOOGLE_SHEETS_SA_JSON is not set or is not valid JSON' });
    }
    try {
      const files = await listSharedSpreadsheets();
      const isCopy = (f) => /dev copy/i.test(f.name);
      const copies = [];
      for (const f of files.filter(isCopy)) {
        copies.push({ name: f.name, id: f.id, modifiedTime: f.modifiedTime, tabs: await listTabs(f.id) });
      }
      const others = files.filter((f) => !isCopy(f)).map((f) => f.name);
      return res.status(200).json({
        configured: true,
        serviceAccount: serviceAccountEmail(),
        copies,
        notCopies: others,
        warning: others.length ? 'Spreadsheets not named DEV COPY are shared with the service account. Unshare them.' : null,
      });
    } catch (e) {
      return res.status(502).json({ configured: true, error: String(e.message ?? e) });
    }
  }

  // Top rows of every tab of the DEV COPY sheets, so the header row and the shape of the data can be
  // checked before the sync is written. Read-only; only DEV COPY spreadsheets are ever opened.
  if (req.method === 'GET' && req.query?.action === 'sheets-headers') {
    if (!isSheetsConfigured()) return res.status(200).json({ configured: false });
    try {
      const rows = Math.min(Number(req.query.rows) || 6, 12);
      const files = (await listSharedSpreadsheets()).filter((f) => /dev copy/i.test(f.name));
      const out = {};
      for (const f of files) {
        out[f.name] = {};
        for (const t of await listTabs(f.id)) out[f.name][t.title] = await readTopRows(f.id, t.title, rows);
      }
      return res.status(200).json(out);
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // Shape of the links behind the photo cells of the hardware sheet (host and the start of the path only).
  // Read-only; shows whether the links can be saved. ?rows=N (default 8, max 25) rows from the top.
  if (req.method === 'GET' && req.query?.action === 'sheet-links') {
    if (!isSheetsConfigured()) return res.status(200).json({ configured: false });
    try {
      const cfg = SHEETS.hardware_orders;
      const files = (await listSharedSpreadsheets()).filter((f) => /dev copy/i.test(f.name) && cfg.spreadsheet.test(f.name));
      if (files.length !== 1) return res.status(404).json({ error: `expected one DEV COPY sheet, found ${files.length}` });
      const header = (await readTopRows(files[0].id, cfg.tab, 1, 80))[0] ?? [];
      const rows = Math.min(Number(req.query.rows) || 8, 25);
      const out = {};
      for (const name of ['Cell Image Link', 'Attachment Links']) {
        const idx = header.findIndex((h) => String(h).trim() === name);
        if (idx < 0) { out[name] = 'column not found'; continue; }
        const cells = await readColumnLinks(files[0].id, cfg.tab, idx, rows + 1);
        out[name] = cells.map((c) => {
          if (!c.link) return { text: c.text, link: false };
          let u = null;
          try { u = new URL(c.link); } catch { /* not a URL */ }
          return { text: c.text, link: true, host: u?.host ?? null, path: u ? u.pathname.slice(0, 40) : c.link.slice(0, 40), length: c.link.length };
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(out);
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // One sheet at a time (?sheet=production_status|install_schedule|hardware_orders).
  // GET = dry run: reads the DEV COPY sheet and reports what a sync would do, no names, no writes.
  // POST with commit=1 writes the dev_ raw tables. That needs PRODUCTION_SYNC_ENABLED=1 and dev table mode.
  if (req.query?.action === 'sync') {
    const sheetKey = String(req.query.sheet ?? '');
    const cfg = SHEETS[sheetKey];
    if (!cfg) return res.status(400).json({ error: 'sheet must be one of ' + Object.keys(SHEETS).join(', ') });
    if (!isSheetsConfigured()) return res.status(200).json({ configured: false });
    const commit = req.method === 'POST' && req.query.commit === '1';
    if (commit && !isProductionSyncEnabled()) return res.status(403).json({ error: 'PRODUCTION_SYNC_ENABLED is not set' });
    if (commit && tableMode() !== 'dev') return res.status(403).json({ error: 'Sync writes only to dev_ tables for now' });
    try {
      const files = (await listSharedSpreadsheets()).filter((f) => /dev copy/i.test(f.name) && cfg.spreadsheet.test(f.name));
      if (files.length !== 1) return res.status(404).json({ error: `expected one DEV COPY sheet for ${sheetKey}, found ${files.length}` });
      const modifiedTime = files[0].modifiedTime ?? null;
      let supabase = null;
      let t = null;
      let versionsPurged = 0;
      if (commit) {
        const { createClient } = await import('@supabase/supabase-js');
        supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
        t = { raw: tbl('sheet_rows_raw'), versions: tbl('sheet_row_versions'), runs: tbl('sync_runs'), exceptions: tbl('sync_exceptions') };
        // Previous raw values are kept for 30 days (docs/production-sync-design.md); older ones go on every sync.
        versionsPurged = await purgeOldVersions(supabase, t.versions);
        // A sheet whose file has not changed since the last finished run is not read again (?force=1 reads it anyway).
        if (req.query.force !== '1' && sheetUnchanged(await lastSourceModified(supabase, t.runs, sheetKey), modifiedTime)
          && !(await removalsWaiting(supabase, t, sheetKey))) {
          return res.status(200).json({ sheet: sheetKey, mode: 'commit', skipped: 'unchanged since the last sync', modifiedTime, versionsPurged });
        }
      }
      const tabs = await listTabs(files[0].id);
      const main = tabs.find((t) => t.title === cfg.tab);
      if (!main) return res.status(404).json({ error: 'tab not found: ' + cfg.tab });
      const rows = await readAllRows(files[0].id, main.title, main.rows);
      // The photo cells show only a label; the Drive link behind each one is saved beside it.
      if (sheetKey === 'hardware_orders') {
        const idx = (rows[0] ?? []).findIndex((h) => String(h).trim() === 'Cell Image Link');
        if (idx >= 0) addLinkColumn(rows, 'Cell Image URL', (await readColumnLinks(files[0].id, main.title, idx, main.rows)).map((c) => c.link));
      }
      const { records, stats } = buildRecords(sheetKey, rows);
      const commentsTab = tabs.find((t) => t.title === 'Comments');
      const commentRows = commentsTab ? await readAllRows(files[0].id, commentsTab.title, commentsTab.rows) : [];
      const comments = buildCommentRecords(sheetKey, commentRows, records);
      const out = { sheet: sheetKey, mode: commit ? 'commit' : 'dry-run', jobs: summarize(records, stats), comments: summarize(comments, {}) };
      if (commit) {
        out.modifiedTime = modifiedTime;
        out.versionsPurged = versionsPurged;
        out.written = {
          jobs: await writeRecords({ supabase, t, sheetKey, records, sourceModifiedAt: modifiedTime }),
          comments: await writeRecords({ supabase, t, sheetKey: sheetKey + '_comments', records: comments, sourceModifiedAt: modifiedTime }),
        };
      }
      return res.status(200).json(out);
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // Read-only job list for the Production screen, built from the tidy tables. Never writes.
  // The touchscreen's list (/shop): the jobs on the floor only, with nothing about money, deals or invoices, and no
  // HubSpot call, so it can be asked for every couple of minutes.
  if (req.method === 'GET' && req.query?.action === 'shop-jobs') {
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const live = (q) => q.is('removed_at', null);
      const today = /^\d{4}-\d{2}-\d{2}$/.test(req.query.today ?? '') ? req.query.today : new Date().toISOString().slice(0, 10);
      // Unlike the office list, a table that cannot be read fails the call: the screen keeps its last good list
      // instead of showing ticked steps as open.
      const [jobRows, installs0, hardwareSheet, raw, parts, ticks, invoiceRows, captures, portal] = await Promise.all([
        readAll(supabase, tbl('production_jobs'), '*', live),
        readAll(supabase, tbl('install_events'), '*', live),
        readAll(supabase, tbl('hardware_orders'), 'source_row_id, job_ref, job_name, order_text, ordered_on, ordered_text, received_on, received_text, status, notes', live),
        readAll(supabase, tbl('sheet_rows_raw'), 'row_id, row_number', (q) => q.eq('sheet_key', 'production_status')),
        readAll(supabase, tbl('hardware_parts'), 'id, order_source_row_id, line_no, qty, part_name, source, edited, removed_at'),
        readAll(supabase, tbl('job_step_ticks'), 'job_row_id, step, done, ticked_by, ticked_at', (q) => q.order('job_row_id').order('step')),
        readAll(supabase, tbl('job_invoices'), 'job_ref, invoice_number, is_primary, source, added_by, added_at', live),
        readAll(supabase, tbl('order_captures'), 'id, job_ref, created_by, created_at, saved_by, saved_at', (q) => live(q).eq('status', 'saved')),
        readPortal(supabase, tbl),
      ]);
      const jobs = withoutDoubles(jobRows);
      const aliases = portalAliases(invoiceAliases(invoiceRows, new Set(jobs.map((j) => j.job_ref))), jobs);
      const sheetList = buildJobList({
        jobs, installs: applyAliases(installs0, aliases), hardware: applyAliases([...hardwareSheet, ...captures.map(captureAsOrder)], aliases),
        rowNumbers: new Map(raw.map((r) => [r.row_id, r.row_number])), parts, ticks,
      });
      // The office's dates; if they cannot be read the call fails too, rather than show the sheet's older ones.
      const list = applyPortal(await addFinanceDates(supabase, applyStage(sheetList, portal), { linksTable: tbl('job_links'), invoiceRows }), portal);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ jobs: [...activeJobs(list, today), ...list.filter((j) => justFinished(j))].map(shapeForShop) });
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  if (req.method === 'GET' && req.query?.action === 'jobs') {
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const live = (q) => q.is('removed_at', null);
      const [jobRows, installs0, hardwareSheet, raw, parts, ticks, invoiceRows, captures, portal] = await Promise.all([
        readAll(supabase, tbl('production_jobs'), '*', live),
        readAll(supabase, tbl('install_events'), '*', live),
        readAll(supabase, tbl('hardware_orders'), 'source_row_id, job_ref, job_name, order_text, ordered_on, ordered_text, received_on, received_text, status, notes, photo_url', live),
        readAll(supabase, tbl('sheet_rows_raw'), 'row_id, row_number', (q) => q.eq('sheet_key', 'production_status')),
        readAll(supabase, tbl('hardware_parts'), 'id, order_source_row_id, line_no, qty, part_name, source, edited, removed_at, vendor_part_id'),
        readAll(supabase, tbl('job_step_ticks'), 'job_row_id, step, done, ticked_by, ticked_at', (q) => q.order('job_row_id').order('step')),
        // A job's extra invoices (db/production/008). If they cannot be read, each job has its own number only.
        readAll(supabase, tbl('job_invoices'), 'job_ref, invoice_number, is_primary, source, added_by, added_at', live).catch(() => []),
        // Parts lists saved from the phone (db/production/013). If they cannot be read, the sheet's orders still show.
        readAll(supabase, tbl('order_captures'), 'id, job_ref, created_by, created_at, saved_by, saved_at', (q) => live(q).eq('status', 'saved')).catch(() => []),
        // What the office keeps here (db/production/014). Missing tables are fine; tables that cannot be read fail the call, like
        // the step ticks: a job shown without its orders or punch list would look like one that has none.
        readPortal(supabase, tbl),
      ]);
      const jobs = withoutDoubles(jobRows);
      // A saved capture is shown as one more hardware order on its job, with its parts in dev_hardware_parts.
      const hardware0 = [...hardwareSheet, ...captures.map(captureAsOrder)];
      // Rows the sheets file under a job's secondary invoice number (e.g. #1235) show on that job (#1234).
      const aliases = portalAliases(invoiceAliases(invoiceRows, new Set(jobs.map((j) => j.job_ref))), jobs);
      const installs = applyAliases(installs0, aliases);
      const hardware = applyAliases(hardware0, aliases);
      const rowNumbers = new Map(raw.map((r) => [r.row_id, r.row_number]));
      // The catalog part each saved line is matched to (vendor, item number, name), for the job card. If it cannot be read,
      // the lines still show, without the link.
      await attachCatalog(supabase, parts).catch(() => {});
      let list = applyStage(buildJobList({ jobs, installs, hardware, rowNumbers, parts, ticks }), portal);

      // Deal links. payment_schedule is a live table, read only here; links are in dev_job_links.
      // A failure here never hides the jobs: they load with no link info and a note.
      let linkMap = new Map();
      let invoiceMap = new Map();
      let linkError = null;
      try {
        list = await addFinanceDates(supabase, list, { linksTable: tbl('job_links'), invoiceRows });
        const [links0, schedule] = await Promise.all([
          readAll(supabase, tbl('job_links'), 'job_ref, system, external_id, room, status, basis, decided_by, decided_at'),
          readAll(supabase, 'payment_schedule', SCHEDULE_COLS),
        ]);
        const groups = scheduleGroups(schedule);
        const links = withPortalLinks(links0, list);
        linkMap = resolveLinks(list, { links, groups });
        invoiceMap = resolveInvoices(list, { invoiceRows, linkMap, groups });
        const ids = dealIdsToName(linkMap);
        if (ids.length && process.env.HUBSPOT_ACCESS_TOKEN) {
          const names = await batchGetDealNames(ids);
          for (const l of linkMap.values()) if (l.dealId) l.name = names[l.dealId] ?? null;
        }
      } catch (e) {
        linkError = String(e.message ?? e);
        // Without the payment schedule the invoices still list, with no stages.
        invoiceMap = resolveInvoices(list, { invoiceRows, linkMap });
      }
      // What is kept here for a job that is no longer on the sheet is never dropped in silence.
      list = applyPortal([...list, ...await goneJobs(supabase, tbl, list, portal, ticks)], portal);

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        mode: tableMode(),
        setup: portal.setup, // false until db/production/014 is applied: the screens hide what needs it
        looseVisits: looseVisits(portal),
        linkError,
        jobs: list.map((j) => {
          const inv = invoiceMap.get(j.jobRef) ?? { primary: null, invoices: [], payment: [], suggestions: [] };
          return {
            ...j, link: linkMap.get(j.jobRef) ?? { state: 'unlinked' },
            primaryInvoice: inv.primary, invoices: inv.invoices, payment: inv.payment, invoiceSuggestions: inv.suggestions,
          };
        }),
        // Hardware orders that match no job, for the Parts tab's "No matching job" list.
        orphanOrders: orphanOrders({ list, hardware, parts }),
      });
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // Deals a job can be linked to: closed-won deals in HubSpot, one option per room group (invoice) that
  // Financial Management knows about. Read-only; loaded only when someone opens the picker.
  if (req.method === 'GET' && req.query?.action === 'link-candidates') {
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      if (!process.env.HUBSPOT_ACCESS_TOKEN) return res.status(200).json({ options: [], note: 'HubSpot is not connected' });
      const [deals, schedule] = await Promise.all([
        getAllPipelineDeals(),
        readAll(supabase, 'payment_schedule', SCHEDULE_COLS),
      ]);
      const won = deals.filter((d) => d.hs_stage_id === 'closedwon').map((d) => ({
        hubspot_deal_id: d.hubspot_deal_id,
        name: dealName(d),
        closed_at: d.hs_date_entered_closed_won ?? d.created_at ?? null,
      }));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ options: candidateOptions(won, scheduleGroups(schedule)) });
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // Confirm, reject or remove a job's deal link. Writes only dev_job_links; never deletes a row.
  //   POST { jobRef, dealId, room, decision: 'confirm' | 'reject' | 'unlink', basis }
  // confirm: this deal (and room) is the job's deal; any other confirmed deal for the job is set aside.
  // reject:  "not this one" for a suggestion, so it is not suggested again.
  // unlink:  removes a confirmed link (kept as rejected, with who and when).
  if (req.method === 'POST' && req.query?.action === 'link-decide') {
    if (tableMode() !== 'dev') return res.status(403).json({ error: 'Linking writes only to dev_ tables for now' });
    let input;
    try { input = cleanDecision(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
    const who = String(auth.user?.name ?? auth.user?.email ?? 'admin');
    const now = new Date().toISOString();
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const links = tbl('job_links');
      const { data: job, error: jobErr } = await supabase.from(tbl('production_jobs'))
        .select('job_ref').eq('job_ref', input.jobRef).is('removed_at', null).limit(1);
      if (jobErr) throw new Error(jobErr.message);
      if (!job?.length) return res.status(404).json({ error: 'Job not found' });

      // Invoices added from a deal belong with that deal: changing the deal or unlinking takes them off the job
      // (kept with removed_at). Invoices from the sheet or typed in stay.
      if (input.decision === 'confirm' || input.decision === 'unlink') {
        let sameDeal = false;
        if (input.decision === 'confirm') {
          const { data: same, error: sameErr } = await supabase.from(links).select('external_id')
            .eq('job_ref', input.jobRef).eq('system', DEAL_SYSTEM).eq('status', 'confirmed').eq('external_id', input.dealId).limit(1);
          if (sameErr) throw new Error(sameErr.message);
          sameDeal = !!same?.length;
        }
        if (!sameDeal) {
          const { error: invErr } = await supabase.from(tbl('job_invoices')).update({ removed_at: now })
            .eq('job_ref', input.jobRef).eq('source', 'deal').eq('is_primary', false).is('removed_at', null);
          // Before db/production/008 is applied the table is missing; the link change still goes through.
          if (invErr && !/does not exist|schema cache/i.test(invErr.message)) throw new Error(invErr.message);
        }
      }
      if (input.decision === 'confirm') {
        const { error: offErr } = await supabase.from(links)
          .update({ status: 'rejected', decided_by: who, decided_at: now })
          .eq('job_ref', input.jobRef).eq('system', DEAL_SYSTEM).eq('status', 'confirmed').neq('external_id', input.dealId);
        if (offErr) throw new Error(offErr.message);
      }
      const { data, error } = await supabase.from(links).upsert({
        // Links are to the whole deal; which of its invoices are on the job is kept in dev_job_invoices.
        job_ref: input.jobRef, system: DEAL_SYSTEM, external_id: input.dealId, room: null,
        status: input.decision === 'confirm' ? 'confirmed' : 'rejected',
        basis: input.basis, decided_by: who, decided_at: now,
      }, { onConflict: 'job_ref,system,external_id' }).select('job_ref, external_id, room, status, basis, decided_by, decided_at').single();
      if (error) throw new Error(error.message);
      return res.status(200).json({ link: data });
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // A job's invoices. Writes only dev_job_invoices; never QuickBooks, a sheet or Financial Management.
  //   invoice-edit POST { jobRef, op: 'add', numbers: ['1235', ...], source: 'deal' | 'manual' }
  //                POST { jobRef, op: 'remove', number }   not the primary; kept with removed_at
  //                POST { jobRef, op: 'primary', number }  the number the job is shown by; the sheet row keeps its ref
  // The first change to a job writes its own sheet number as the primary, so the job never loses it.
  if (req.method === 'POST' && req.query?.action === 'invoice-edit') {
    if (tableMode() !== 'dev') return res.status(403).json({ error: 'Invoice changes write only to dev_ tables for now' });
    let input;
    try { input = cleanInvoiceEdit(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
    const who = String(auth.user?.name ?? auth.user?.email ?? 'admin');
    const now = new Date().toISOString();
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const inv = tbl('job_invoices');
      const { data: jobRows, error: jobErr } = await supabase.from(tbl('production_jobs'))
        .select('job_ref, job_number, ref_is_temp').eq('job_ref', input.jobRef).is('removed_at', null).limit(1);
      if (jobErr) throw new Error(jobErr.message);
      const job = jobRows?.[0];
      if (!job) return res.status(404).json({ error: 'Job not found' });
      const own = job.ref_is_temp ? null : String(job.job_number);

      const { data: current, error: curErr } = await supabase.from(inv)
        .select('invoice_number, is_primary').eq('job_ref', input.jobRef).is('removed_at', null);
      if (curErr) throw new Error(curErr.message);
      let rows = current ?? [];
      if (rows.length === 0 && own) {
        const { error } = await supabase.from(inv).upsert(
          { job_ref: input.jobRef, invoice_number: own, is_primary: true, source: 'sheet', added_by: who, added_at: now, removed_at: null },
          { onConflict: 'job_ref,invoice_number' },
        );
        if (error) throw new Error(error.message);
        rows = [{ invoice_number: own, is_primary: true }];
      }
      const onJob = new Set(rows.map((r) => String(r.invoice_number)));
      const primary = rows.find((r) => r.is_primary)?.invoice_number ?? null;

      if (input.op === 'add') {
        const numbers = input.numbers.filter((n) => !onJob.has(n));
        if (numbers.length) {
          // A number that is another live sheet row is its own job; one already on another job stays there.
          const [{ data: otherJobs, error: e1 }, { data: elsewhere, error: e2 }] = await Promise.all([
            supabase.from(tbl('production_jobs')).select('job_ref, job_number').in('job_number', numbers).is('removed_at', null).neq('job_ref', input.jobRef),
            supabase.from(inv).select('job_ref, invoice_number').in('invoice_number', numbers).is('removed_at', null).neq('job_ref', input.jobRef),
          ]);
          if (e1 || e2) throw new Error((e1 ?? e2).message);
          const clash = [
            ...(otherJobs ?? []).map((r) => `#${r.job_number} is its own job on the sheet`),
            ...(elsewhere ?? []).map((r) => `#${r.invoice_number} is already on job ${r.job_ref}`),
          ];
          if (clash.length) return res.status(409).json({ error: clash.join('; ') });
          const { error } = await supabase.from(inv).upsert(numbers.map((n, i) => ({
            job_ref: input.jobRef, invoice_number: n, is_primary: !primary && i === 0,
            source: input.source, added_by: who, added_at: now, removed_at: null,
          })), { onConflict: 'job_ref,invoice_number' });
          if (error) throw new Error(error.message);
        }
        return res.status(200).json({ ok: true, added: numbers });
      }

      const number = input.numbers[0];
      if (!onJob.has(number)) return res.status(404).json({ error: `#${number} is not on this job` });
      if (input.op === 'remove') {
        if (String(primary) === number) return res.status(400).json({ error: 'Make another invoice the primary first' });
        const { error } = await supabase.from(inv).update({ removed_at: now })
          .eq('job_ref', input.jobRef).eq('invoice_number', number).is('removed_at', null);
        if (error) throw new Error(error.message);
        return res.status(200).json({ ok: true, removed: number });
      }
      // primary: clear the old one first (an index allows one live primary per job).
      if (String(primary) !== number) {
        const { error: offErr } = await supabase.from(inv).update({ is_primary: false })
          .eq('job_ref', input.jobRef).eq('is_primary', true).is('removed_at', null);
        if (offErr) throw new Error(offErr.message);
        const { error } = await supabase.from(inv).update({ is_primary: true })
          .eq('job_ref', input.jobRef).eq('invoice_number', number).is('removed_at', null);
        if (error) throw new Error(error.message);
      }
      return res.status(200).json({ ok: true, primary: number });
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // Ticking a step box on the Shop view. Writes only dev_job_step_ticks and dev_job_step_events; the sheet is never changed.
  //   step-set  POST { rowId, step, done }   rowId = the job's source_row_id; step must be one of its step boxes
  // A tap that puts a box back to what the sheet says deletes the tick row instead of storing it, so a later
  // tick on the sheet is not hidden by a tick made and undone here.
  if (req.method === 'POST' && req.query?.action === 'step-set') {
    if (tableMode() !== 'dev') return res.status(403).json({ error: 'Ticking steps writes only to dev_ tables for now' });
    const body = req.body ?? {};
    const rowId = typeof body.rowId === 'string' && /^[0-9a-f-]{36}$/i.test(body.rowId) ? body.rowId : '';
    const step = typeof body.step === 'string' ? body.step : '';
    if (!rowId || !step || step.length > 200 || typeof body.done !== 'boolean') {
      return res.status(400).json({ error: 'rowId, step and done (true or false) are required' });
    }
    const who = String(auth.user?.name ?? auth.user?.email ?? 'admin');
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const { data: job, error: jobErr } = await supabase.from(tbl('production_jobs'))
        .select('source_row_id, job_ref, steps').eq('source_row_id', rowId).is('removed_at', null).maybeSingle();
      if (jobErr) throw new Error(jobErr.message);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      const onJob = Object.prototype.hasOwnProperty.call(job.steps ?? {}, step) || SHOP_ONLY_STEPS.includes(step);
      if (!onJob) return res.status(400).json({ error: 'That step is not on this job' });
      const ticks = tbl('job_step_ticks');
      // The same order rule as the screen, checked against what is saved now: another screen may have moved the job on.
      const { data: saved, error: savedErr } = await supabase.from(ticks).select('step, done, ticked_by, ticked_at').eq('job_row_id', job.source_row_id);
      if (savedErr) throw new Error(savedErr.message);
      const now = mergeStepTicks(job.steps, saved);
      // Already so (a second screen, or a retry after a lost answer): keep the first tick and its time.
      if ((now.steps[step] === true) === body.done) {
        const t = now.tickedBy[step];
        return res.status(200).json({ tick: { step, done: body.done, by: t?.by ?? null, at: t?.at ?? null, ...(t ? {} : { cleared: true }) } });
      }
      // The punch list and the materials line decide about steps too (no tables yet = none).
      const [items, orders, visits] = await Promise.all([
        supabase.from(tbl('job_items')).select('id, text, done').eq('job_row_id', job.source_row_id).eq('list', 'punch').is('removed_at', null),
        supabase.from(tbl('job_orders')).select('*').eq('job_row_id', job.source_row_id),
        supabase.from(tbl('job_visits')).select('*').eq('job_row_id', job.source_row_id).is('done_at', null).is('removed_at', null),
      ]);
      for (const r of [items, orders, visits]) if (r.error && !isMissingTable(r.error)) throw new Error(r.error.message);
      const blocked = stepBlocked({
        steps: now.steps, stepTicks: now.tickedBy, punch: (items.data ?? []).map(shapeItem), orders: (orders.data ?? []).map((o) => orderLine(o.kind, o, {})),
        visit: (visits.data ?? []).map(shapeVisit)[0] ?? null,
      }, step, body.done);
      if (blocked) return res.status(409).json({ error: blocked });
      const sheetDone = job.steps?.[step] === true;
      // Every tap is kept as a dated event (dev_job_step_events), including one that undoes a tick, so the time a
      // job spends at each step can be worked out later. Written first: a tap that can't be recorded isn't saved.
      const { error: evErr } = await supabase.from(tbl('job_step_events'))
        .insert({ job_row_id: job.source_row_id, job_ref: job.job_ref, step, done: body.done, sheet_done: sheetDone, by_name: who });
      if (evErr) throw new Error(evErr.message);
      if (body.done === sheetDone) {
        const { error: delErr } = await supabase.from(ticks).delete().eq('job_row_id', job.source_row_id).eq('step', step);
        if (delErr) throw new Error(delErr.message);
        return res.status(200).json({ tick: { step, done: body.done, by: null, at: null, cleared: true } });
      }
      const { data, error } = await supabase.from(ticks)
        .upsert({ job_row_id: job.source_row_id, job_ref: job.job_ref, step, done: body.done, ticked_by: who, ticked_at: new Date().toISOString() }, { onConflict: 'job_row_id,step' })
        .select('step, done, ticked_by, ticked_at').single();
      if (error) throw new Error(error.message);
      return res.status(200).json({ tick: { step: data.step, done: data.done, by: data.ticked_by, at: data.ticked_at } });
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // Editing a hardware order's part list. The only writes the screen can make, and only to dev_hardware_parts.
  //   part-save   POST { id, qty, name, catalogId? }        change a part (catalogId: the catalog part, null = none)
  //               POST { orderId, qty, name }               add a part to an order (orderId = dev_hardware_orders.source_row_id)
  //   part-remove POST { id }                               remove a part (kept in the table with removed_at)
  // A changed or removed part is flagged edited, so re-reading the sheet never overwrites it.
  if (req.method === 'POST' && (req.query?.action === 'part-save' || req.query?.action === 'part-remove')) {
    if (tableMode() !== 'dev') return res.status(403).json({ error: 'Part editing writes only to dev_ tables for now' });
    const body = req.body ?? {};
    const who = String(auth.user?.name ?? auth.user?.email ?? 'admin');
    const now = new Date().toISOString();
    const shape = (p) => ({
      id: p.id, qty: p.qty, name: p.part_name,
      fromNotes: p.line_no >= 1000 && p.line_no < 2000, manual: p.source === 'manual', edited: !!p.edited,
      ...(p.catalog ? { catalog: p.catalog } : {}),
    });
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const parts = tbl('hardware_parts');
      const isId = (v) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

      if (req.query.action === 'part-remove') {
        if (!isId(body.id)) return res.status(400).json({ error: 'id is required' });
        const { data, error } = await supabase.from(parts)
          .update({ removed_at: now, edited: true, edited_by: who, edited_at: now, updated_at: now })
          .eq('id', body.id).select('id').maybeSingle();
        if (error) throw new Error(error.message);
        if (!data) return res.status(404).json({ error: 'Part not found' });
        return res.status(200).json({ removed: data.id });
      }

      let input;
      try { input = cleanPartInput(body); } catch (e) { return res.status(400).json({ error: e.message }); }
      // The catalog part, picked by hand. Left out = unchanged. A hand choice (or "none") is never replaced by
      // automatic matching later (capture-relink skips match_how 'manual').
      let link = {};
      if (Object.prototype.hasOwnProperty.call(body, 'catalogId')) {
        if (body.catalogId !== null && !isId(body.catalogId)) return res.status(400).json({ error: 'catalogId is invalid' });
        if (body.catalogId) {
          const { data: vp, error: vpErr } = await supabase.from(tbl('vendor_parts')).select('id').eq('id', body.catalogId).is('removed_at', null).maybeSingle();
          if (vpErr) throw new Error(vpErr.message);
          if (!vp) return res.status(400).json({ error: 'That catalog part is not in the catalog any more' });
        }
        link = { vendor_part_id: body.catalogId, match_how: 'manual' };
      }
      const reply = async (row) => {
        await attachCatalog(supabase, [row]).catch(() => {});
        return res.status(200).json({ part: shape(row) });
      };

      if (body.id !== undefined && body.id !== null) {
        if (!isId(body.id)) return res.status(400).json({ error: 'id is invalid' });
        const { data, error } = await supabase.from(parts)
          .update({ qty: input.qty, part_name: input.name, ...link, edited: true, edited_by: who, edited_at: now, updated_at: now })
          .eq('id', body.id).is('removed_at', null).select('*').maybeSingle();
        if (error) throw new Error(error.message);
        if (!data) return res.status(404).json({ error: 'Part not found' });
        return reply(data);
      }

      if (!isId(body.orderId)) return res.status(400).json({ error: 'id or orderId is required' });
      let { data: order, error: orderErr } = await supabase.from(tbl('hardware_orders'))
        .select('source_row_id, job_ref').eq('source_row_id', body.orderId).maybeSingle();
      if (orderErr) throw new Error(orderErr.message);
      if (!order) { // a parts list saved from the phone is an order too
        const { data: cap, error: capErr } = await supabase.from(tbl('order_captures'))
          .select('id, job_ref').eq('id', body.orderId).eq('status', 'saved').is('removed_at', null).maybeSingle();
        if (capErr) throw new Error(capErr.message);
        if (cap) order = { source_row_id: cap.id, job_ref: cap.job_ref };
      }
      if (!order) return res.status(404).json({ error: 'Hardware order not found' });
      const { data: last, error: lastErr } = await supabase.from(parts)
        .select('line_no').eq('order_source_row_id', order.source_row_id).order('line_no', { ascending: false }).limit(1);
      if (lastErr) throw new Error(lastErr.message);
      const lineNo = Math.max(MANUAL_LINE_BASE - 1, last?.[0]?.line_no ?? 0) + 1;
      const { data, error } = await supabase.from(parts).insert({
        order_source_row_id: order.source_row_id, job_ref: order.job_ref, line_no: lineNo,
        qty: input.qty, part_name: input.name, raw_line: '', source: 'manual', ...link,
        edited: true, edited_by: who, edited_at: now,
      }).select('*').single();
      if (error) throw new Error(error.message);
      return reply(data);
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  // Builds the tidy tables from the raw sheet copy already in the database (no Google call).
  // GET = dry run: counts only, nothing written. POST with commit=1 writes the dev_ tables and needs
  // PRODUCTION_SYNC_ENABLED=1 and dev table mode, like the sheet sync.
  if (req.query?.action === 'normalize') {
    const sheetKey = String(req.query.sheet ?? '');
    const norm = NORMALIZERS[sheetKey];
    if (!norm) return res.status(400).json({ error: 'sheet must be one of ' + Object.keys(NORMALIZERS).join(', ') });
    const commit = req.method === 'POST' && req.query.commit === '1';
    if (commit && !isProductionSyncEnabled()) return res.status(403).json({ error: 'PRODUCTION_SYNC_ENABLED is not set' });
    if (commit && tableMode() !== 'dev') return res.status(403).json({ error: 'Normalize writes only to dev_ tables for now' });
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const rawRows = await readRawRows(supabase, tbl('sheet_rows_raw'), sheetKey);
      let rows = rawRows.map(norm.build);
      let matchedByNumber = null;
      if (sheetKey === 'hardware_orders') {
        // Re-attach orders whose job number the photo reader garbled, checked against the real job list.
        const jobRows = await readAll(supabase, tbl('production_jobs'), 'job_number', (q) => q.is('removed_at', null).not('job_number', 'is', null));
        ({ rows, matched: matchedByNumber } = matchOrdersToJobs(rows, new Set(jobRows.map((j) => String(j.job_number)))));
      }
      // A job whose sheet row got a new id: its old row is off the lists at once, and what the portal keeps goes along below.
      let pairs = [];
      let moves = null; // stays null while db/production/014 is not applied: nothing to move yet
      if (sheetKey === 'production_status') {
        const runs = await readAll(supabase, tbl('sync_runs'), 'started_at, finished_at', (q) => q.eq('sheet_key', sheetKey).order('started_at'));
        moves = await readAll(supabase, tbl('job_changes'), 'job_row_id, new_value', (q) => q.eq('field', 'moved_to').order('id')).catch((e) => { if (isMissingTable(e)) return null; throw e; });
        pairs = followPairs(rawRows, runs, moves ?? []);
        const lastSeen = new Map(rawRows.map((r) => [r.row_id, r.last_seen_at]));
        const old = new Set(pairs.map((p) => p.from));
        rows = rows.map((r) => (old.has(r.source_row_id) && !r.removed_at ? { ...r, removed_at: lastSeen.get(r.source_row_id) } : r));
      }
      const out = { sheet: sheetKey, mode: commit ? 'commit' : 'dry-run', table: tbl(norm.table), summary: summarizeNormalized(rows), renamed: pairs.length };
      if (matchedByNumber !== null) out.matchedByNumber = matchedByNumber;
      if (commit) out.written = await writeNormalized({ supabase, table: tbl(norm.table), rows });
      // Stopping in the middle is fine: the next load goes on with it.
      if (commit && moves) {
        out.followed = await movePortalData({
          supabase, tbl, pairs, moves, jobs: new Map(rows.map((r) => [r.source_row_id, r])), who: String(auth.user?.name ?? auth.user?.email ?? 'admin'),
        });
      }
      if (sheetKey === 'hardware_orders') {
        const parts = hardwarePartRows(rows);
        out.parts = { rows: parts.length, withQty: parts.filter((p) => p.qty !== null).length };
        if (commit) {
          // Needs db/production/004; report instead of failing the order write that already succeeded.
          try { out.parts.written = await writeHardwareParts({ supabase, table: tbl('hardware_parts'), rows: parts }); }
          catch (e) { out.parts.error = String(e.message ?? e); }
        }
      }
      return res.status(200).json(out);
    } catch (e) {
      return res.status(502).json({ error: String(e.message ?? e) });
    }
  }

  return res.status(404).json({ error: 'Not found' });
}
