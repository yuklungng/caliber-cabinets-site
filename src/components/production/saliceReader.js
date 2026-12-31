/**
 * Reads Salice's drawer guide catalogs (Progressa, Futura) in the browser. Not its hinge and kitchen catalogs, where
 * how a hinge closes and is fastened is shown only by small icons.
 *
 * Guides are rows of a "Part number" table under a photo. The number itself says what the guide is (the catalogs print
 * the key), so the name comes from the number and the sizes from the row. Clips, sockets, screws and tools are listed
 * one by one with a photo; ACCESSORIES names the ones to take. These catalogs print no prices.
 */
import { openCatalog, pictureBoxes, pageText, canvasBlob, PAGE_JPEG, PART_JPEG, PICTURE_DPI } from './catalogReader.js';

const PROGRESSA = /^G([57])U([69])([SP])(\d{3})([XC])XF(\d)$/; // G5U6S533XXF6
const SHELF = /^G7E6([RQ])(\d{3})XXF(\d)$/; // G7E6R350XXF6
const FUTURA = /^(A7955|A7555|A7557|A755)\/(\d{3}) CP\d$/; // A7555/533 CP6
const FUTURA_KINDS = {
  A7555: 'Futura Smove slide, soft close, for 5/8" sides',
  A7955: 'Futura Smove slide, soft close, for 3/4" sides',
  A7557: 'Futura Push slide, push to open, for 5/8" sides',
  A755: 'Futura slide, self-closing, for 5/8" sides',
};

const LOCKING = 'Front locking devices', SOCKETS = 'Rear sockets', TEMPLATES = 'Drilling templates', SCREWS = 'Screws', TOOLS = 'Tools', EXTRAS = 'Accessories';
const ACCESSORIES = {
  AFCGXX3B: ['Front locking device, standard mount, side and depth adjustment – Progressa', LOCKING],
  AFCGX43B: ['Front locking device, vertical mount, side and depth adjustment – Progressa', LOCKING],
  AFCEX56B: ['Front locking device, standard mount, front and side fixing – Progressa', LOCKING],
  AFCEX43B: ['Front locking device for narrow drawers – Progressa', LOCKING],
  'A750.010': ['Front clip, standard mount, 6-way adjustment – Futura', LOCKING],
  'A754.010': ['Front clip, vertical mount, 6-way adjustment – Futura', LOCKING],
  'A710.610': ['Front clip, standard, height adjustment – Futura', LOCKING],
  'A720.610': ['Front clip for narrow drawers, height adjustment – Futura', LOCKING],
  AGSK7C5B: ['Rear socket, metal, standard – Progressa', SOCKETS],
  AGSK7R5B: ['Rear socket, metal, narrow – Progressa', SOCKETS],
  ASOG5G7AJYD: ['Rear socket, plastic, plug in – Progressa', SOCKETS],
  ASOG5G7AJND: ['Rear socket, plastic, screw on – Progressa', SOCKETS],
  ASO755AJYD: ['Rear socket, plastic, plug in – Futura', SOCKETS],
  ASO755AJND: ['Rear socket, plastic, screw on – Futura', SOCKETS],
  ASO755NAND9: ['Rear socket, plastic, screw on, for 9" slides – Progressa and Futura', SOCKETS],
  AGSKXC5: ['Rear socket, steel, standard – Futura', SOCKETS],
  AGSKXR5: ['Rear socket, steel, narrow – Futura', SOCKETS],
  APKF7X51150: ['Push synchronizer, single kit – Progressa+', EXTRAS],
  APKFGT51150: ['Push synchronizer, single kit – Futura', EXTRAS],
  APKIGT51150: ['Push synchronizer, bulk pack of 100 kits – Futura', EXTRAS],
  AGLRXX3F: ['Tilt adjustment lever – Progressa', EXTRAS],
  ASPACERFUT: ['Side spacer – Progressa and Futura', EXTRAS],
  AFSFXXB: ['Spacer for 1/2" drawer sub-fronts – Progressa', EXTRAS],
  AROSXXY: ['Rear-fixed bracket and magnet, holds the shelf open – Progressa+ Shelf', EXTRAS],
  AGAPXXYI: ['Rear hook bracket – Progressa+ Shelf', EXTRAS],
  6869400000202: ['Drawer stabilizer, bag of 2 – Futura', EXTRAS],
  6869400000200: ['Drawer stabilizer, box of 300 – Futura', EXTRAS],
  ASGD704U3XA: ['Drilling template for AFCGXX3B, AFCGX43B and AFCEX43B – Progressa', TEMPLATES],
  ASGD504U6XA: ['Drilling template for AFCEX56B – Progressa', TEMPLATES],
  A199800755010: ['Drilling template for the 6-way clip A750.010 – Futura', TEMPLATES],
  A199800755009: ['Drilling template for the standard clip A710.610 – Futura', TEMPLATES],
  V234X164I: ['Wood screw #6 x 5/8" (16 mm)', SCREWS],
  V136X114I: ['Euro screw #6 x 7/16" (11 mm)', SCREWS],
  V136X154I: ['Euro screw #6 x 9/16" (14.5 mm)', SCREWS],
  D2A7XCXCP: ['Pozi driver', TOOLS],
  TDB7406R: ['Drill bit for rear hook, 6 mm', TOOLS],
  TLKEY332: ['Hex key for the 6 mm drill bit stop collar', TOOLS],
  TSC06MM: ['Drill bit stop collar, 6 mm', TOOLS],
};

/** What a guide's number says: { kind, short, box }, or null when it is not a guide. */
export function saliceGuide(number) {
  let m = number.match(PROGRESSA);
  if (m) {
    return {
      kind: `Progressa${m[1] === '7' ? '+' : ''} slide, ${m[3] === 'S' ? 'soft close' : 'push to open'}, for ${m[2] === '6' ? '5/8"' : '3/4"'} sides`,
      short: m[5] === 'C', box: `${m[6]} pairs`,
    };
  }
  m = number.match(SHELF);
  if (m) return { kind: `Progressa+ Shelf slide, ${m[1] === 'R' ? 'soft close' : 'push to open'}`, short: false, box: `${m[3]} pairs` };
  m = number.match(FUTURA);
  return m && { kind: FUTURA_KINDS[m[1]], short: false, box: null };
}

/** The load printed on a page of features ("120 Lbs Static load", "100 lbs static/75 lbs dynamic"), or null. */
export function saliceLoad(words) {
  for (const w of words) {
    const m = w.text.match(/(\d+) lbs static\/(\d+) lbs dynamic/i);
    if (m) return `${m[1]} lb static, ${m[2]} lb dynamic`;
    const s = w.text.match(/(\d+) lbs static load/i);
    if (s) return `${s[1]} lb static`;
  }
  return null;
}

const inside = (b, x) => x >= b.x0 - 5 && x <= b.x1;

function guides(words, boxes, load) {
  const rows = words.map((w) => ({ w, guide: saliceGuide(w.text) })).filter((r) => r.guide).sort((a, b) => a.w.top - b.w.top);
  const parts = [];
  let start = null; // the first row of the table this row is in
  let last = null;
  for (const { w, guide } of rows) {
    if (!last || w.top - last.top > 20) start = w;
    last = w;
    // Hidden text left over from the drawings lies on top of some rows: take only sizes.
    const cells = words.filter((c) => Math.abs(c.top - w.top) < 4 && c.x0 > w.x1 && /^\d{3} mm( \(.+\))?$/.test(c.text)).sort((a, b) => a.x0 - b.x0);
    if (cells.length < 2) continue; // the packaging lists
    const heads = words.filter((h) => h.top < start.top - 8 && h.top > start.top - 72 && !/range/i.test(h.text));
    const headOf = (c) => heads.filter((h) => h.x0 <= (c.x0 + c.x1) / 2 && h.x1 >= (c.x0 + c.x1) / 2).map((h) => h.text).join(' ');
    const shelf = SHELF.test(w.text);
    const options = cells.map((c, i) => {
      if (i === 0) return `${shelf ? 'Runner' : 'Drawer'} length: ${c.text}`;
      if (i === 1 && !shelf) return `Runner length: ${c.text}`;
      const head = headOf(c);
      const mm = c.text.slice(0, 6); // Futura misprints some of the inches after it
      const socket = /metal\/plastic/i.test(head) ? '' : /plastic/i.test(head) ? ', plastic socket' : /metal/i.test(head) ? ', metal socket' : '';
      return /maximum|metal\/plastic/i.test(head) ? `Max inside cabinet depth, with socket: ${mm}` : `Min inside cabinet depth${socket}: ${mm}`;
    });
    if (load) options.push(`Load: ${load}`);
    // The Progressa tables with socket columns advise against rear sockets above this load.
    if (/^G[57]U.*XXF/.test(w.text)) options.push('Load with rear sockets: up to 75 lb');
    if (guide.box) options.push(`Box: ${guide.box}`);
    const length = cells[0].text.match(/\((.+?)[”"]\)/)?.[1];
    // Its photo: the large one nearest above the table.
    const rect = boxes.filter((b) => b.x1 - b.x0 > 150 && b.y1 < start.top && inside(b, start.x0)).sort((a, b) => b.y1 - a.y1)[0] ?? null;
    parts.push({
      itemNumber: w.text, name: `${guide.kind} – ${length ? `${length}"` : cells[0].text}${guide.short ? ', short cabinet member' : ''}`,
      options: options.join('\n'), category: guide.kind, rect,
    });
  }
  return parts;
}

/** The photo of an accessory whose number is printed at w: left of it, right of it, or under it, in that order. */
function photoOf(w, boxes, underOnly) {
  const big = boxes.filter((b) => b.x1 - b.x0 >= 80 && b.x0 > 0);
  const beside = big.filter((b) => Math.abs(b.y0 - w.top) < 40 || (w.top > b.y0 && w.top < b.y1));
  // A drawing beside the photo can reach under the number too (its cut-off part counts), but only with its right end.
  const below = big.filter((b) => b.y0 >= w.top && b.y0 - w.top < 260 && inside(b, w.x0) && w.x0 - b.x0 < 0.6 * (b.x1 - b.x0))
    .sort((a, b) => a.y0 - b.y0)[0];
  if (underOnly) return below ?? null;
  const left = beside.filter((b) => b.x1 <= w.x0 + 5).sort((a, b) => a.x0 - b.x0)[0];
  const right = beside.filter((b) => b.x0 >= w.x1).sort((a, b) => a.x0 - b.x0 || (b.x1 - b.x0) - (a.x1 - a.x0))[0];
  return left ?? right ?? below ?? null;
}

function accessories(words, boxes) {
  const parts = [];
  for (const w of words) {
    const itemNumber = w.text.replace(/^clip part number:\s*/i, '');
    if (!Object.hasOwn(ACCESSORIES, itemNumber) || w.turned) continue;
    let rect = null;
    // Progressa locking devices: a right and a left one, small, under the number on every guide page. Their own pages
    // show only a drawing.
    if (/^AFC/.test(itemNumber)) {
      const two = boxes.filter((b) => Math.abs(b.x0 - w.x0) < 5 && b.y0 > w.top && b.y0 < w.top + 75).sort((a, b) => a.y0 - b.y0);
      if (two.length === 2) rect = { x0: two[0].x0, y0: two[0].y0, x1: two[0].x1, y1: two[1].y1 };
    } else if (/^A7\d\d\./.test(itemNumber)) {
      // Futura clips: "Clip part number: A750.010" above the photo, beside a drawing. Elsewhere they are only mentioned.
      const labelled = itemNumber !== w.text || words.some((l) => /^clip part number/i.test(l.text) && Math.abs(l.top - w.top) < 3 && l.x1 <= w.x0 + 2 && w.x0 - l.x1 < 15);
      if (labelled && w.size < 9.5) rect = photoOf(w, boxes, true);
    } else if (w.size > 9.5) rect = photoOf(w, boxes);
    // No photo: a number mentioned in passing. The part is taken from the page that shows it.
    if (rect) parts.push({ itemNumber, name: ACCESSORIES[itemNumber][0], options: null, category: ACCESSORIES[itemNumber][1], rect });
  }
  return parts;
}

/** The parts on one page: [{ itemNumber, name, options, category, rect }]. load: from saliceLoad for the page before. */
export function salicePage(words, boxes, load = null) {
  return [...guides(words, boxes, load), ...accessories(words, boxes)];
}

/** Reads a catalog. Same arguments and result as readHafele. Parts that share a picture share one Blob. */
export async function readSalice(file, { onProgress, signal, from = 1, to = Infinity } = {}) {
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
    let load = null;
    // A guide's load is printed on the page before its table.
    if (first > 1 && first <= last) {
      const page = await doc.getPage(first - 1);
      load = saliceLoad(await pageText(pdfjs, page, page.getViewport({ scale: 1 }), { overlaps: true }));
      page.cleanup();
    }
    for (let p = first; p <= last; p++) {
      if (signal?.aborted) throw new Error('Stopped');
      const page = await doc.getPage(p);
      const at1 = page.getViewport({ scale: 1 });
      const [boxes, words] = await Promise.all([pictureBoxes(pdfjs, page, at1), pageText(pdfjs, page, at1, { overlaps: true })]);
      // Clips and sockets are listed again for every guide: the first listing is kept.
      const fresh = salicePage(words, boxes, load).filter((x) => !seen.has(x.itemNumber) && seen.add(x.itemNumber));
      load = saliceLoad(words);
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
