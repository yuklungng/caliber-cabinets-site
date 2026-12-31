/**
 * Reads Grass slide catalogs (Dynapro, Elite Plus) in the browser. Every product is a row of a table with an
 * "Item No." and a "PU" (pack) column, under a green bar with the section's name. Pictures stand left of the table;
 * where a section has several, a numbered badge ties each to its rows ("1a" and "1b" to the two number columns).
 * These catalogs print no prices.
 */
import { openCatalog, pictureBoxes, pageText, canvasBlob, PAGE_JPEG, PART_JPEG, PICTURE_DPI } from './catalogReader.js';

// F130135013604, F130135014204U, 13365-03, 00004, 7950.VE300, 499.360.61.1015
const ITEM = /^(F\d{12}U?|\d{5}(-\d{2})?|\d{4}\.VE\d{3}|\d{3}\.\d{3}\.\d{2}\.\d{4})$/;
const BADGE = /^\d{1,2}[ab]?$/;
const FOOTER = 730; // web address and page number, in points on a letter page
// Listed in both catalogs under different names; the last catalog uploaded would rename them.
const SHARED = { '02511-01': 'Drilling jig, Dynapro and Elite Plus', '7950.VE300': 'Rear mounting bracket, universal' };
const FIRST_COLUMN = /^(description|drawer length|length|type of plug|ø)/i;

/** Text runs of one cell as one string: runs that touch belong together ("F130" "135" "013" "604", `21` `"` `)`). */
function join(ws) {
  let out = '';
  let end = null;
  for (const w of [...ws].sort((a, b) => a.x0 - b.x0)) {
    out += (end !== null && w.x0 - end > 1.5 ? ' ' : '') + w.text;
    end = w.x1;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * The page's name (its large green first line and the line under it) and product line. before: the page before's; its
 * name is kept when this page has none, and its line when the name does not say ("Front Locking Devices and Accessories").
 */
export function grassTitle(words, before = { title: '', sub: '', line: null }) {
  const big = words.filter((w) => w.size >= 14 && !w.turned && w.top < 70);
  if (!big.length) return before;
  const top = Math.min(...big.map((w) => w.top));
  const title = join(big.filter((w) => w.top < top + 8));
  const sub = join(big.filter((w) => w.top >= top + 8));
  const line = `${title} ${sub}`.match(/sensomatic|elite plus|dynapro/i)?.[0] ?? before.line;
  return { title, sub, line };
}

/** Section bars: text at the page's left edge, or beside a number box ("3 | Frame Connector"). */
function sectionBars(words) {
  return words.filter((w) => w.size < 14 && !BADGE.test(w.text) && /[a-z]{2}/i.test(w.text) && !/^www\.|^subject to/i.test(w.text)
    && ((w.x0 >= 25 && w.x0 <= 29) || (w.x0 >= 66 && w.x0 <= 70)
      || words.some((n) => BADGE.test(n.text) && Math.abs(n.top - w.top) < 2 && w.x0 - n.x0 > 15 && w.x0 - n.x0 < 19)));
}

function tablesOf(words, bars) {
  const heads = words.filter((w) => /\bitem no\b/i.test(w.text)).sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const tables = [];
  for (const h of heads) {
    const row = words.filter((w) => Math.abs(w.top - h.top) < 3);
    const pack = row.filter((w) => w.text === 'PU' && w.x0 > h.x1).sort((a, b) => a.x0 - b.x0)[0];
    if (!pack || tables.some((t) => t.pack === pack)) continue; // the second number column of the same table
    const from = Math.max(0, ...row.filter((w) => w.text === 'PU' && w.x1 < h.x0).map((w) => w.x1 + 6));
    const first = row.filter((w) => w.x0 >= from && w.x0 < h.x0 && FIRST_COLUMN.test(w.text)).sort((a, b) => a.x0 - b.x0)[0] ?? null;
    const columns = row.filter((w) => w.x0 >= (first ?? h).x0 && w.x0 <= pack.x0).sort((a, b) => a.x0 - b.x0);
    const bar = bars.filter((b) => b.top < h.top - 8 && b.x0 >= from && b.x0 < h.x0).sort((a, b) => b.top - a.top)[0] ?? null;
    tables.push({ top: h.top, from, first, columns, pack, right: pack.x1 + 8, bar });
  }
  for (const t of tables) {
    t.bottom = Math.min(Infinity, ...tables.filter((o) => o.top > t.top + 3 && o.from < t.right && t.from < o.right).map((o) => o.top));
    // Pictures of this section stand between its bar and the next bar over the same part of the page.
    t.end = Math.min(Infinity, ...bars.filter((b) => b.top > t.top && b.x0 >= t.from && b.x0 < t.right).map((b) => b.top));
  }
  return tables;
}

const inches = (s) => s.match(/\((\d[^)]*")\s*\)/)?.[1] ?? null;
const tidy = (s) => s.replace(/\*+/g, '').replace(/\s+,/g, ',').replace(/\s+/g, ' ').trim();

/** What a row's part is called, from the page, its section and its first cell. */
function nameOf({ text, header, section, title, sub, line, number, flanged, cells }) {
  let name;
  if (/^drawer length/i.test(header)) {
    const slide = /slide/i.test(title) ? title : /slide/i.test(section) ? section : `${title} ${sub.match(/^.*?\bslide\b/i)?.[0] ?? 'slide'}`;
    const hand = text.match(/\b(LH|RH)\b/)?.[1];
    name = `${slide} – ${inches(text) ?? text}${hand ? `, ${hand === 'LH' ? 'left' : 'right'}` : ''}`;
  } else if (/^length/i.test(header)) name = `${section}, ${text}`;
  else if (/^for /i.test(text)) name = `${section} ${text.replace(/^For/, 'for')}${sub ? `, ${sub.charAt(0).toLowerCase()}${sub.slice(1)}` : ''}`;
  else if (/^front gap/i.test(text)) name = `${section}, ${text.toLowerCase()}`;
  else if (/^#/.test(text)) name = `${section.split(',')[0]} ${text}`;
  else name = text;
  if (flanged && /locking/i.test(name)) name += ', flanged';
  if (cells.Diameter && cells.Height) name += `, ${cells.Diameter} x ${cells.Height}`;
  // Numbers starting with F belong to one product line; say which, since "Front locking device, left" does not.
  if (line && /^F/.test(number) && !/dynapro|sensomatic|tipmatic/i.test(name)) name += ` – ${line}`;
  return tidy(name);
}

const around = (list) => ({
  x0: Math.min(...list.map((b) => b.x0)), y0: Math.min(...list.map((b) => b.y0)),
  x1: Math.max(...list.map((b) => b.x1)), y1: Math.max(...list.map((b) => b.y1)),
});

/** The picture for a badge ("2", or "2a" with column a), or for the whole section when it has no badges. */
function pictureOf(table, key, words, boxes) {
  if (!table.bar) return null;
  const edge = (table.first ?? table.columns[0]).x0;
  const mine = boxes.filter((b) => b.x0 >= table.from - 4 && b.x1 <= edge + 2 && b.y0 >= table.bar.top - 2 && b.y0 < table.end - 2);
  if (!mine.length) return null;
  const badges = words.filter((w) => BADGE.test(w.text) && w.x0 >= table.from && w.x1 < edge - 14 && w.top > table.bar.top + 4 && w.top < table.end);
  if (!key || !badges.length) return around([[...mine].sort((a, b) => a.x0 - b.x0)[0]]);
  const at = key && (badges.find((w) => w.text === key) ?? badges.find((w) => w.text === key.replace(/[ab]$/, '')));
  if (!at) return null;
  const best = [...mine].sort((a, b) => Math.abs(a.y0 - at.top) - Math.abs(b.y0 - at.top))[0];
  if (Math.abs(best.y0 - at.top) > 55) return null;
  // A left and a right bracket, or the pieces of a set, are sometimes two pictures that overlap well.
  const group = mine.filter((b) => Math.min(b.y1, best.y1) - Math.max(b.y0, best.y0) > 0.4 * Math.min(b.y1 - b.y0, best.y1 - best.y0));
  const rect = around(group);
  // The pictures above and below overlap it a little: cut halfway.
  for (const o of mine.filter((b) => !group.includes(b))) {
    if (o.y0 < rect.y0 && o.y1 > rect.y0) rect.y0 = (rect.y0 + o.y1) / 2;
    else if (o.y0 > rect.y0 && o.y0 < rect.y1) rect.y1 = (rect.y1 + o.y0) / 2;
  }
  return rect;
}

/**
 * The parts on one page: [{ itemNumber, name, options, category, rect }]. rect: its picture on the page, or null.
 * The third argument is what grassTitle returned for this page.
 */
export function grassPage(allWords, boxes, { title = '', sub = '', line = null } = {}) {
  const words = allWords.filter((w) => !w.turned && w.top < FOOTER);
  const parts = [];
  for (const t of tablesOf(words, sectionBars(words))) {
    const section = tidy(t.bar?.text ?? title).replace(/,?\s*\d+ lb\b.*$/i, '');
    const numberColumns = t.columns.filter((c) => /item no/i.test(c.text));
    const inColumn = (w) => t.columns.filter((c) => w.x0 >= c.x0 - 6).at(-1) ?? null;
    const below = words.filter((w) => w.top > t.top + 6 && w.top < t.bottom - 3 && w.x0 >= t.from && w.x0 < t.right);
    const tops = [];
    for (const w of below.filter((x) => numberColumns.includes(inColumn(x))).sort((a, b) => a.top - b.top)) {
      if (!tops.length || w.top - tops.at(-1) > 4) tops.push(w.top);
    }
    const edge = t.first?.x0 ?? numberColumns[0].x0;
    const badges = below.filter((w) => BADGE.test(w.text) && t.first && w.x0 < edge - 2 && w.x0 > edge - 14);
    for (const top of tops) {
      const row = below.filter((w) => Math.abs(w.top - top) < 4);
      const cells = {};
      for (const c of t.columns) cells[c.text] = join(row.filter((w) => w.x0 >= edge - 2 && inColumn(w) === c));
      // A table whose first column has no heading: the text nearest to the number.
      const text = t.first ? cells[t.first.text]
        : row.filter((w) => w.x1 < edge && /[a-z]{2}/i.test(w.text)).sort((a, b) => b.x0 - a.x0)[0]?.text ?? '';
      const badge = badges.filter((b) => b.top < top + 5).sort((a, b) => b.top - a.top)[0]?.text ?? null;
      for (const c of numberColumns) {
        const itemNumber = cells[c.text];
        if (!ITEM.test(itemNumber) || !text) continue;
        const side = c.text.match(/\(([ab])\)/)?.[1] ?? '';
        const name = SHARED[itemNumber] ?? nameOf({ text, header: t.first?.text ?? '', section, title, sub, line, number: itemNumber, flanged: /^flanged/i.test(c.text), cells });
        const pack = /^\d+$/.test(cells.PU) ? cells.PU : null;
        const options = t.columns.filter((x) => x !== t.first && !numberColumns.includes(x) && x.text !== 'PU' && cells[x.text])
          .map((x) => `${x.text}: ${cells[x.text]}`);
        if (/^drawer length/i.test(t.first?.text ?? '')) options.unshift(`Drawer Length: ${tidy(text)}`);
        if (pack) options.push(`Pack: ${pack}`);
        parts.push({ itemNumber, name, pack, options: options.join('\n') || null, category: /^drawer length/i.test(t.first?.text ?? '') ? tidy(name.split(' – ')[0]) : section, rect: pictureOf(t, badge && badge + side, words, boxes) });
      }
    }
  }
  // The same product in a small and a bulk pack has two numbers: the name says which.
  const count = new Map();
  for (const p of parts) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  return parts.map(({ pack, ...p }) => ({ ...p, name: count.get(p.name) > 1 && pack ? `${p.name}, pack of ${pack}` : p.name }));
}

/** Reads a catalog. Same arguments and result as readHafele. Parts that share a picture share one Blob. */
export async function readGrass(file, { onProgress, signal, from = 1, to = Infinity } = {}) {
  const { pdfjs, doc, close } = await openCatalog(file);
  try {
    const first = Math.max(1, from);
    const last = Math.min(doc.numPages, to);
    const scale = PICTURE_DPI / 72;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const parts = [];
    const seen = new Set();
    const pageImages = new Map();
    let title;
    // Names use the product line of the pages before, so a range that starts later reads those pages' titles too.
    for (let p = 1; p < Math.min(first, last + 1); p++) {
      const page = await doc.getPage(p);
      title = grassTitle(await pageText(pdfjs, page, page.getViewport({ scale: 1 })), title);
      page.cleanup();
    }
    for (let p = first; p <= last; p++) {
      if (signal?.aborted) throw new Error('Stopped');
      const page = await doc.getPage(p);
      const at1 = page.getViewport({ scale: 1 });
      const [boxes, words] = await Promise.all([pictureBoxes(pdfjs, page, at1), pageText(pdfjs, page, at1)]);
      title = grassTitle(words, title);
      // The locking devices are listed again for every slide: the first listing is kept.
      const fresh = grassPage(words, boxes, title).filter((x) => !seen.has(x.itemNumber) && seen.add(x.itemNumber));
      if (fresh.length) {
        const vp = page.getViewport({ scale });
        canvas.width = Math.ceil(vp.width);
        canvas.height = Math.ceil(vp.height);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, canvasContext: ctx, viewport: vp, intent: 'print' }).promise; // see revashelfReader.js
        pageImages.set(p, await canvasBlob(canvas, PAGE_JPEG));
        const crops = new Map();
        for (const { rect, ...x } of fresh) {
          const key = rect && Object.values(rect).map(Math.round).join();
          if (key && !crops.has(key)) {
            const left = Math.max(0, Math.floor(rect.x0 * scale)), top = Math.max(0, Math.floor(rect.y0 * scale));
            const w = Math.min(canvas.width, Math.ceil(rect.x1 * scale)) - left;
            const h = Math.min(canvas.height, Math.ceil(rect.y1 * scale)) - top;
            const crop = document.createElement('canvas');
            crop.width = w; crop.height = h;
            crop.getContext('2d').drawImage(canvas, left, top, w, h, 0, 0, w, h);
            crops.set(key, w > 10 && h > 10 ? await canvasBlob(crop, PART_JPEG) : null);
          }
          parts.push({ ...x, page: p, kind: 'hardware', description: null, blob: key ? crops.get(key) : null });
        }
      }
      page.cleanup();
      onProgress?.({ page: p - first + 1, pages: last - first + 1 });
    }
    return { pages: doc.numPages, sections: [], parts, pageImages };
  } finally {
    close();
  }
}
