/**
 * Reads one of the shop's Google Sheets as records. Only reads (googleSheets.js has no way to write).
 * In test the module opens files named DEV COPY only. On the live tables it is the other way round: the sheets the shop really
 * uses, never a copy or an archived one. Exactly one file has to fit; with none or several, nothing is read.
 */
import { listSharedSpreadsheets, listTabs, readAllRows, readColumnLinks } from './googleSheets.js';
import { SHEETS, addLinkColumn, buildCommentRecords, buildRecords } from './productionSync.js';

const isDevCopy = (f) => /dev copy/i.test(f.name);
const isOld = (f) => /\b(copy|archived?|backup|old)\b/i.test(f.name);

/** The file for a sheet, or an Error that says what was found. */
export function pickSheet(files, sheetKey, mode) {
  const fits = files.filter((f) => SHEETS[sheetKey].spreadsheet.test(f.name) && (mode === 'live' ? !isDevCopy(f) && !isOld(f) : isDevCopy(f)));
  if (fits.length === 1) return fits[0];
  const what = mode === 'live' ? 'sheet' : 'DEV COPY sheet';
  throw Object.assign(new Error(`expected one ${what} for ${sheetKey}, found ${fits.length}`), { status: 404 });
}

export const findSheet = async (sheetKey, mode) => pickSheet(await listSharedSpreadsheets(), sheetKey, mode);

/** { records, stats, headings, comments } of the file, as productionSync.js builds them. */
export async function readSheet(file, sheetKey) {
  const cfg = SHEETS[sheetKey];
  const tabs = await listTabs(file.id);
  const main = tabs.find((t) => t.title === cfg.tab);
  if (!main) throw Object.assign(new Error('tab not found: ' + cfg.tab), { status: 404 });
  const rows = await readAllRows(file.id, main.title, main.rows);
  // The photo cells show only a label; the Drive link behind each one is saved beside it.
  if (sheetKey === 'hardware_orders') {
    const idx = (rows[0] ?? []).findIndex((h) => String(h).trim() === 'Cell Image Link');
    if (idx >= 0) addLinkColumn(rows, 'Cell Image URL', (await readColumnLinks(file.id, main.title, idx, main.rows)).map((c) => c.link));
  }
  const { records, stats, headings } = buildRecords(sheetKey, rows);
  const commentsTab = tabs.find((t) => t.title === 'Comments');
  const commentRows = commentsTab ? await readAllRows(file.id, commentsTab.title, commentsTab.rows) : [];
  return { records, stats, headings, comments: buildCommentRecords(sheetKey, commentRows, records) };
}
