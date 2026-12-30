/**
 * Reads a Rev-A-Shelf Specification Guide in the browser.
 * Every price table has the same shape: a title in bold, a header row that starts with PRODUCT and ends with SLP
 * (suggested list price), then one row per product number. Pictures sit elsewhere on the page, or on the page before,
 * with the product number printed as a caption above or below them.
 *
 * The list price is left out on purpose, and painted over in the page pictures: catalog parts are seen by everyone in
 * the office, prices only by the admin and the bookkeeper.
 *
 * The layout rules are pure (revashelfPage, revashelfChapters, pictureFor), so they can be checked without a browser.
 */

import { openCatalog, pictureBoxes, pageText, joinTiles, canvasBlob } from './catalogReader.js';

const PICTURE_DPI = 110;
const PAGE_JPEG = 0.7;
const PART_JPEG = 0.82;

// "448-BCSC-8C", "5373-10-**", "R7301S30SMB1MUF2", "RV-12KD-17C S": capitals and digits, at least one digit, 4+ long.
const CODE = /^(?=.*\d)[A-Z0-9][A-Z0-9*./-]{3,}$/;
const DOTS = /\.{4,}/;
const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').replace(/\s+([®™,])/g, '$1').trim();
const codeOf = (text) => tidy(text).replace(/\s*\(.*$/, '').replace(/[.,]+$/, '');
const isCode = (text) => CODE.test(codeOf(text));
// Without a table around it, a short word like "FLFHB9" is a cabinet size, not a product.
const isProduct = (text) => isCode(text) && /[A-Z]/.test(text) && (text.includes('-') || text.length >= 8);

// What the short column headings mean, for someone who has not read the guide's key.
const LABELS = {
  DIMS: 'Size', CAB: 'Cabinet', MCO: 'Smallest opening', MCOFL: 'Smallest opening, frameless', MCOFF: 'Smallest opening, face frame',
  FINISH: 'Finish', FIN: 'Finish', 'MIN TRIM': 'Trims down to', SPECIES: 'Wood',
};
const labelOf = (head) => LABELS[head] ?? (head ? head[0] + head.slice(1).toLowerCase() : '');

const isPrice = (text) => /\$\s?\.?\d/.test(text);
const noPrice = (s) => s.replace(/\$\s?[\d,.]+(\s*(ea|pr|e)\b[.,]?)?/gi, '');
// Words that say what kind of thing a number is, but nothing about it.
const EMPTY_HEADING = /^(model|part|product|item) ?(number|no\.?|#)$|PART #|^PRODUCT/i;

/** Text runs on one line, joined left to right, without prices. */
const joinRun = (ws) => tidy([...ws].filter((w) => !isPrice(w.text)).sort((a, b) => a.x0 - b.x0).map((w) => w.text).join(' '));

/** The runs of a line from `start` on that belong together: a wide gap means another table's text. */
function lineFrom(words, start, right) {
  const line = words.filter((w) => Math.abs(w.top - start.top) <= 2.5 && w.x0 >= start.x0 - 1 && w.x0 <= right && w.size <= start.size + 1).sort((a, b) => a.x0 - b.x0);
  const out = [];
  for (const w of line) { if (out.length && w.x0 - out[out.length - 1].x1 > 20) break; out.push(w); }
  return joinRun(out);
}

/** Chapters from the contents page: [{ title, from }] in page order, or [] when the page is not a contents page. */
export function revashelfChapters(words) {
  const found = [];
  for (const dots of words.filter((w) => /^\.{6,}$/.test(w.text.replace(/\s/g, '')))) {
    const row = words.filter((w) => w !== dots && Math.abs(w.top - dots.top) <= 3);
    const title = row.filter((w) => w.x1 <= dots.x0 + 6).sort((a, b) => b.x1 - a.x1)[0];
    const page = row.filter((w) => w.x0 >= dots.x1 - 6 && /^\d{1,3}$/.test(w.text)).sort((a, b) => a.x0 - b.x0)[0];
    if (title && page) found.push({ title: tidy(title.text), from: Number(page.text) });
  }
  return found.length >= 5 ? found.sort((a, b) => a.from - b.from) : [];
}

/**
 * One page. words: pageText items (page points from the top left); boxes: picture boxes.
 * Returns { index, parts: [{ itemNumber, name, options }], captions: [{ code, rect, series? }], prices: [rect] }.
 */
export function revashelfPage(allWords, boxes, width, height) {
  const words = allWords.filter((w) => !w.turned); // the section tabs down the page edge
  // The index at the back lists product numbers with dot leaders.
  if (words.filter((w) => DOTS.test(w.text)).length >= 15) return { index: true, parts: [], captions: [], prices: [] };

  const parts = [];
  const tables = [];
  for (const head of words.filter((w) => w.text === 'PRODUCT' && w.size < 6.6)) {
    // Header cells on this line, in this table: same type size, up to its SLP.
    const line = words.filter((w) => Math.abs(w.top - head.top) <= 2.5 && Math.abs(w.size - head.size) <= 0.6 && w.x0 >= head.x0).sort((a, b) => a.x0 - b.x0);
    const next = line.findIndex((w, i) => i > 0 && w.text === 'PRODUCT');
    const cells = next > 0 ? line.slice(0, next) : line;
    const last = cells.findLastIndex((w) => /^SLP\b/.test(w.text));
    if (last < 1) continue; // a size chart, or a sample table without prices
    tables.push({ head, cols: cells.slice(0, last + 1).filter((w) => w.text !== '-'), x0: head.x0, right: cells[last].x1 + 40 });
  }
  for (const t of tables) {
    const { head, cols } = t;
    // The table ends where the next one below it starts, or at the page's foot.
    const below = tables.filter((o) => o !== t && o.head.top > head.top + 4 && o.x0 < t.right && o.right > t.x0).map((o) => o.head.top);
    const end = Math.min(height - 28, ...below);
    const body = words.filter((w) => w.top > head.top + 3 && w.top < end && w.x0 >= t.x0 - 4 && w.x0 <= t.right && w.size <= head.size + 1.3 && w.size >= head.size - 1.5);
    // Some numbers have a space or no digit ("HRV-1215 S", "RAS-ML-HDSC"): beside a price they are still products.
    const priced = (w) => /^[A-Z0-9][A-Za-z0-9*./ -]{3,21}$/.test(codeOf(w.text)) && /[A-Z]{2}|\d/.test(w.text)
      && body.some((o) => isPrice(o.text) && Math.abs(o.top - w.top) <= 3 && o.x0 > w.x1);
    const first = body.filter((w) => w.x0 < cols[1].x0 - 3 && Math.abs(w.x0 - t.x0) <= 6 && (isCode(w.text) || priced(w))).sort((a, b) => a.top - b.top);
    // A gap in the numbers means something else follows the table (a drawing with its own labels).
    const rows = [];
    for (const w of first) { const prev = rows[rows.length - 1]; if (w.top - (prev?.top ?? head.top) > 60) break; rows.push(w); }
    if (!rows.length) continue;

    const above = (top, back) => words.filter((w) => w.top < top - 3 && w.top >= top - back && w.size >= 6.4 && w.size <= 13 && w.x0 >= t.x0 - 6 && w.x0 <= t.right);
    const titleStart = above(head.top, 26).filter((w) => Math.abs(w.x0 - t.x0) <= 6 && !isCode(w.text)).sort((a, b) => b.top - a.top)[0];
    let title = titleStart ? lineFrom(words, titleStart, t.right) : '';
    rows.forEach((row, i) => {
      const from = row.top - 5; // a cell of two lines starts a little above its row's number
      const to = rows[i + 1] ? rows[i + 1].top - 5 : Math.min(end, row.top + 16);
      const values = cols.map(() => []);
      // Past the price is another table, printed beside this one.
      const price = Math.min(Infinity, ...body.filter((w) => isPrice(w.text) && Math.abs(w.top - row.top) <= 3 && w.x0 > row.x0).map((w) => w.x0));
      for (const w of body) {
        if (w === row || w.top < from || w.top >= to || w.x0 >= price - 1) continue;
        let k = 0;
        cols.forEach((c, j) => { if (w.x0 >= c.x0 - 4) k = j; });
        if (k > 0) values[k].push(w);
      }
      const text = values.map((ws) => tidy([...ws].sort((a, b) => (Math.abs(a.top - b.top) <= 2.5 ? a.x0 - b.x0 : a.top - b.top)).map((w) => w.text).join(' ')));
      const get = (re) => cols.map((c, j) => (re.test(c.text) ? text[j] : '')).find(Boolean) ?? '';
      const desc = get(/^DESCRIPTION/);
      const finish = get(/^(FINISH|FIN|SPECIES)$/);
      const name = [title, [desc, finish].filter(Boolean).join(', ')].filter(Boolean).join(' – ') || codeOf(row.text);
      const options = cols.map((c, j) => (j === 0 || /^(DESCRIPTION|SLP)/.test(c.text) || !text[j] ? null : `${labelOf(c.text)}: ${text[j]}`)).filter(Boolean);
      parts.push({ itemNumber: codeOf(row.text), name: name.slice(0, 200), options });
      // A sub-title between two rows ("Accessories") names the rows after it.
      const sub = words.filter((w) => w.top > row.top + 4 && w.top < to - 1 && w.size >= 6.6 && w.size <= 9.5 && Math.abs(w.x0 - t.x0) <= 3 && !isCode(w.text) && /^[A-Z(\d]/.test(w.text))[0];
      if (sub && rows[i + 1]) title = lineFrom(words, sub, t.right);
    });
  }
  // Priced rows outside those tables (lighting, hood chimneys): a number, what it is, its price, on one line.
  const taken = new Set(parts.map((p) => p.itemNumber));
  const biggest = words.filter((w) => w.top < 130 && w.size >= 13 && !isCode(w.text)).sort((a, b) => b.size - a.size)[0];
  const pageTitle = biggest ? lineFrom(words, biggest, width) : '';
  for (const w of words) {
    if (w.size < 5.4 || w.size > 9 || !isProduct(w.text) || taken.has(codeOf(w.text))) continue;
    const line = words.filter((o) => o !== w && Math.abs(o.top - w.top) <= 3 && o.x0 > w.x0).sort((a, b) => a.x0 - b.x0);
    const at = line.findIndex((o) => isPrice(o.text));
    const before = words.filter((o) => Math.abs(o.top - w.top) <= 3 && o.x0 < w.x0 && (isCode(o.text) || isPrice(o.text))).sort((a, b) => b.x0 - a.x0);
    if (before.length && !isPrice(before[0].text)) continue; // a cabinet size ("SB42") in another product's row
    const lead = before.filter((o) => isCode(o.text)).at(-1) ?? w; // the line's first product stands under the heading
    if (at < 0 || line.slice(0, at).some((o) => isProduct(o.text))) continue;
    const last = line.findLastIndex((o) => isPrice(o.text));
    const next = line.findIndex((o, i) => i > at && isCode(o.text)); // another product on the line
    const said = joinRun([...line.slice(0, at), ...line.slice(next < 0 ? at + 1 : last + 1)]);
    const heading = words.filter((o) => o.top < w.top - 3 && o.top > w.top - 170 && Math.abs(o.x0 - lead.x0) <= 8 && o.size >= w.size - 0.2 && o.size <= 13 && !isCode(o.text) && !EMPTY_HEADING.test(o.text)
      && !words.some((q) => isPrice(q.text) && Math.abs(q.top - o.top) <= 3 && q.x0 > o.x0)) // that is another product's line
      .sort((a, b) => b.top - a.top)[0];
    taken.add(codeOf(w.text));
    parts.push({ itemNumber: codeOf(w.text), name: ([heading ? lineFrom(words, heading, width) : pageTitle, said].filter(Boolean).join(' – ') || codeOf(w.text)).slice(0, 200), options: [] });
  }
  // What ** stands for is printed as a note on the page.
  const note = words.find((w) => /^\*{2}\s*(insert|denotes)/i.test(w.text) || (/\*\*/.test(w.text) && /insert/i.test(w.text)));
  for (const p of parts) if (note && p.itemNumber.includes('**')) p.options.push(tidy(note.text));
  for (const p of parts) { p.name = tidy(noPrice(p.name)); p.options = noPrice(p.options.join('\n')) || null; }
  const prices = words.filter((w) => isPrice(w.text)).map((w) => ({ x0: w.x0 - 2, y0: w.top - 2, x1: w.x1 + 2, y1: w.top + w.size + 3 }));

  // Captions: a product number in caption type, with a real picture close above, below or beside it.
  // Numbers in a table are not captions, nor are those in a small size chart under "PRODUCT #".
  const charts = words.filter((w) => /^PRODUCT #/.test(w.text)).map((h) => {
    let foot = h.top;
    for (const w of words.filter((o) => o.top > h.top && isCode(o.text) && Math.abs((o.x0 + o.x1) / 2 - (h.x0 + h.x1) / 2) <= 30).sort((a, b) => a.top - b.top)) { if (w.top - foot > 30) break; foot = w.top; }
    return { x0: h.x0 - 30, x1: h.x1 + 30, y0: h.top, y1: foot + 1 };
  });
  const inTable = (w) => tables.some((t) => w.top > t.head.top && w.x0 >= t.x0 - 6 && w.x0 <= t.right && w.size <= t.head.size + 1.3)
    || charts.some((c) => w.top > c.y0 && w.top <= c.y1 && w.x0 >= c.x0 && w.x1 <= c.x1);
  const area = (r) => (r.x1 - r.x0) * (r.y1 - r.y0);
  // A picture over half the page is the kitchen, not the product.
  const pics = joinTiles(boxes, width, height).filter((r) => r.x1 - r.x0 >= 60 && r.y1 - r.y0 >= 55 && area(r) < width * height * 0.5);
  const inside = (r) => ({ x0: Math.max(0, r.x0), y0: Math.max(0, r.y0), x1: Math.min(width, r.x1), y1: Math.min(height, r.y1) });
  const found = [];
  for (const w of words) {
    if (w.size < 4.8 || w.size > 11 || !isCode(w.text) || /^\d+$/.test(w.text) || inTable(w)) continue;
    const mid = (w.x0 + w.x1) / 2;
    // The caption's own lines under the number: what it is, "(8" version shown)".
    let foot = w.top + w.size;
    for (const l of words.filter((o) => o.top > w.top && o.top < w.top + 45 && Math.abs((o.x0 + o.x1) / 2 - mid) <= 14).sort((a, b) => a.top - b.top)) {
      if (l.top - foot > 6) break;
      foot = Math.max(foot, l.top + l.size);
    }
    let best = null;
    for (const r of pics) {
      const under = mid >= r.x0 - 4 && mid <= r.x1 + 4;
      const beside = w.top > r.y0 && w.top < r.y1 ? Math.max(r.x0 - w.x1, w.x0 - r.x1) : -1;
      const gap = !under ? (beside >= 0 && beside <= 35 ? beside + 40 : Infinity) // beside only when nothing is above or below
        : r.y1 <= w.top + 18 ? Math.max(0, w.top - r.y1)
          : r.y0 >= foot - 10 ? Math.max(0, r.y0 - foot) + 20 : Infinity; // names are nearly always under their picture
      // Of two pictures equally near, the larger is the product.
      if (gap <= (!under ? 75 : r.y1 <= w.top + 18 ? 40 : 60) && (!best || gap < best.gap - 3 || (Math.abs(gap - best.gap) <= 3 && area(r) > area(best.r)))) best = { gap, r };
    }
    if (best) found.push({ w, mid, ...best });
  }
  const captions = [];
  for (const c of found) {
    // Several products side by side in one picture, each named under it: cut between the names.
    const row = found.filter((o) => o.r === c.r && Math.abs(o.w.top - c.w.top) <= 4).sort((a, b) => a.mid - b.mid);
    // Named under a picture that another name sits closer to: that picture is the other one's.
    if (found.some((o) => o.r === c.r && !row.includes(o) && o.gap < c.gap - 3)) continue;
    const at = row.indexOf(c);
    const cut = { ...c.r };
    if (at > 0) cut.x0 = Math.max(cut.x0, (row[at - 1].mid + c.mid) / 2);
    if (at < row.length - 1) cut.x1 = Math.min(cut.x1, (row[at + 1].mid + c.mid) / 2);
    if (cut.x1 - cut.x0 >= 40) captions.push({ code: codeOf(c.w.text), rect: inside(cut) });
  }
  // "4WDKB Series" names the main photo under it, down to the next series on the page. A number alone ("448 Series")
  // covers too many products.
  const titles = words.filter((w) => w.size >= 14 && /^\S+ Series$/i.test(w.text)).sort((a, b) => a.top - b.top);
  titles.forEach((title, i) => {
    if (!/\d[A-Z]{2,}/.test(title.text)) return;
    const below = titles[i + 1]?.top ?? height;
    const main = pics.filter((r) => r.y0 >= title.top - 10 && r.y0 < below && r.y1 <= below + 10).sort((a, b) => area(b) - area(a))[0];
    if (main && area(main) > width * height * 0.08) captions.push({ code: title.text.split(' ')[0], series: true, rect: inside(main) });
  });
  return { index: false, parts, captions, prices };
}

const bare = (code) => code.replace(/[^A-Z0-9]/g, '');
/**
 * A number with its sizes and colour taken out: "448-BCSC-8C" and "448-BCSC-11C" are both "448-BCSC-#". The bin count
 * of a waste unit stays (4WCBM-18DM-2 is a double, 4WCBM-15DM-1 a single). Null when nothing but sizes follows a
 * maker's prefix ("LD-24-04-5"): that says too little.
 */
function familyOf(code) {
  const seg = code.split('-');
  const bins = code.match(/DM-?(\d)/)?.[1] ?? (/^5LB-/.test(code) ? code.match(/-(\d)\d\d$/)?.[1] : null) ?? '';
  const rest = seg.slice(1).map((s) => s.replace(/\*+/g, '#').replace(/\d+/g, '#').replace(/(?:GR|MP|FOG|CR|SN|ORB|MB|C)$/, '#').replace(/#+/g, '#'));
  if (rest.every((s) => s === '#') && !/\d/.test(seg[0])) return null;
  return `${[seg[0], ...rest].join('-').replace(/(-#)+$/, '-#')}|${bins}`;
}
const EXTRA = /accessor|component|\bkits?\b|bulk|replacement|hardware|template|bracket|liner|\bpegs?\b/i;

/**
 * The picture for a product number: its own caption if there is one, else another size or colour of the same product
 * near its page (the guide shows one size of each), else the main photo of its series ("4WDKB Series"), but not for
 * spare parts and kits. A 448-BCSC-8C stands in for a 448-BCSC-5C but never for a 448KB-BCSC-8C.
 * pictures: [{ code, page, series?, ... }]. Returns the picture, or null: no picture is better than a wrong one.
 */
export function pictureFor({ itemNumber, name, page }, pictures) {
  const nearest = (list) => list.sort((a, b) => Math.abs(a.page - page) - Math.abs(b.page - page))[0] ?? null;
  const own = pictures.filter((c) => !c.series && bare(c.code) === bare(itemNumber));
  if (own.length) return nearest(own);
  const near = pictures.filter((c) => Math.abs(c.page - page) <= 3);
  const family = familyOf(itemNumber);
  const same = family && nearest(near.filter((c) => !c.series && c.code.includes('-') && familyOf(c.code) === family));
  if (same || EXTRA.test(name ?? '') || /KIT/.test(itemNumber)) return same || null;
  return nearest(near.filter((c) => c.series && itemNumber.startsWith(`${c.code}-`)));
}

/**
 * Reads a guide. from/to: page range (default: all). onProgress({ page, pages }); signal stops it.
 * Returns the same shape as readHafele. Parts of one series share one picture Blob (uploaded once).
 */
export async function readRevashelf(file, { onProgress, signal, from = 1, to = Infinity } = {}) {
  const { pdfjs, doc, close } = await openCatalog(file);
  try {
    let chapters = [];
    for (let p = 1; p <= Math.min(6, doc.numPages) && !chapters.length; p++) {
      const page = await doc.getPage(p);
      chapters = revashelfChapters(await pageText(pdfjs, page, page.getViewport({ scale: 1 })));
    }
    const first = Math.max(1, from);
    const last = Math.min(doc.numPages, to);
    const scale = PICTURE_DPI / 72;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const parts = [];
    const pictures = [];
    const seen = new Set();
    const pageImages = new Map();
    for (let p = first; p <= last; p++) {
      if (signal?.aborted) throw new Error('Stopped');
      const page = await doc.getPage(p);
      const at1 = page.getViewport({ scale: 1 });
      const [boxes, words] = await Promise.all([pictureBoxes(pdfjs, page, at1), pageText(pdfjs, page, at1)]);
      const found = revashelfPage(words, boxes, at1.width, at1.height);
      const category = chapterOf(chapters, p);
      const fresh = (isOpening(category) ? [] : found.parts).filter((x) => !seen.has(x.itemNumber) && seen.add(x.itemNumber));
      if (fresh.length || found.captions.length) {
        const vp = page.getViewport({ scale });
        canvas.width = Math.ceil(vp.width);
        canvas.height = Math.ceil(vp.height);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        // Drawn as for printing: on-screen drawing slows to a crawl when the browser window is behind another.
        await page.render({ canvas, canvasContext: ctx, viewport: vp, intent: 'print' }).promise;
        // The page picture is for everyone in the office, so its prices are painted over.
        ctx.fillStyle = '#fff';
        for (const b of found.prices) ctx.fillRect(b.x0 * scale, b.y0 * scale, (b.x1 - b.x0) * scale, (b.y1 - b.y0) * scale);
        if (fresh.length) pageImages.set(p, await canvasBlob(canvas, PAGE_JPEG));
        for (const c of picturesOn(category, found.captions)) {
          const x = Math.floor(c.rect.x0 * scale), y = Math.floor(c.rect.y0 * scale);
          const w = Math.min(canvas.width - x, Math.ceil((c.rect.x1 - c.rect.x0) * scale));
          const h = Math.min(canvas.height - y, Math.ceil((c.rect.y1 - c.rect.y0) * scale));
          if (w < 10 || h < 10) continue;
          const crop = document.createElement('canvas');
          crop.width = w; crop.height = h;
          crop.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h);
          pictures.push({ code: c.code, series: c.series, page: p, blob: await canvasBlob(crop, PART_JPEG) });
        }
      }
      for (const x of fresh) parts.push({ ...x, page: p, kind: 'hardware', category, description: null });
      page.cleanup();
      onProgress?.({ page: p - first + 1, pages: last - first + 1 });
    }
    // Pictures are matched at the end: a table's pictures can be on the page after it.
    for (const part of parts) part.blob = pictureFor(part, pictures)?.blob ?? null;
    return { pages: doc.numPages, sections: [], parts, pageImages };
  } finally {
    close();
  }
}

/** The lighting pages print several fittings in one strip, so their pictures cannot be told apart. */
export const picturesOn = (chapter, captions) => (/lighting/i.test(chapter ?? '') ? [] : captions);

/** The opening pages repeat a few products as examples, with old details. */
export const isOpening = (chapter) => /^(introduction|contents|american made|how-to|new products)/i.test(chapter ?? '');

/** The chapter a page is in. The index is told by its look: the 2026 guide's contents page gives the wrong page for it. */
export function chapterOf(chapters, page) {
  return chapters.filter((c) => c.from <= page && !/^(index|warranty|homes for)/i.test(c.title)).at(-1)?.title ?? null;
}
