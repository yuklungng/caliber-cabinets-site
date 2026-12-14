/**
 * Reads a Häfele catalog (Kitchen Solutions, The Complete Häfele: Furniture and Cabinetry Hardware) in the browser.
 * Häfele prints products as blocks: a heading ("Shelf Sets"), a few "> ..." bullet lines, then a table whose rows hold
 * the variant's values (model, size, hand) and whose item-number columns are headed by a finish ("maple/chrome") or
 * just "Item No.". The family name (LEMANS II) is printed large above the blocks, and the section (CORNER SPACES) at
 * the top of the page. Every item number becomes one part; the parts of a block share the block's picture.
 *
 * The layout rules are pure (hafelePageParts), so they can be checked against a real catalog without a browser.
 */

import { openCatalog, pictureBoxes, pageText, joinTiles } from './catalogReader.js';

const PICTURE_DPI = 110;
const PAGE_JPEG = 0.7;
const PART_JPEG = 0.82;

// A star after the number points to a footnote on the page ("543.34.944*").
export const HAFELE_ITEM = /^\d{3}\.\d{2}\.\d{3}\*?$/;
const isItem = (t) => HAFELE_ITEM.test(t.text);
const isBullet = (t) => /^>/.test(t.text);
const LEADER = /^\.{2,}$|^(\. ?){2,}\.?$/;

/** Splits text runs into words, spreading each run's width over its letters. */
function splitWords(items) {
  const out = [];
  for (const t of items) {
    let pos = 0;
    const n = t.text.length || 1;
    for (const part of t.text.split(/(\s+)/)) {
      if (part.trim()) out.push({ ...t, text: part, x0: t.x0 + ((t.x1 - t.x0) * pos) / n, x1: t.x0 + ((t.x1 - t.x0) * (pos + part.length)) / n });
      pos += part.length;
    }
  }
  return out;
}

/** Words on (about) one baseline, as rows sorted top to bottom, each sorted left to right. */
function toRows(words) {
  const sorted = [...words].sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const rows = [];
  for (const w of sorted) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(w.top - r.top) <= 2.5) r.words.push(w);
    else rows.push({ top: w.top, words: [w] });
  }
  for (const r of rows) r.words.sort((a, b) => a.x0 - b.x0);
  return rows;
}

/** Words close together (a normal word gap) joined into cells; an item number is always a cell of its own. */
function toCells(words, gap = 4.5) {
  const cells = [];
  for (const w of words) {
    const c = cells[cells.length - 1];
    if (c && !isItem(w) && !c.item && w.x0 - c.x1 <= gap) { c.text += ` ${w.text}`; c.x1 = w.x1; c.size = Math.max(c.size, w.size); }
    else cells.push({ text: w.text, x0: w.x0, x1: w.x1, top: w.top, size: w.size, item: isItem(w) });
  }
  return cells;
}

/** Lines: cells of a row that run on with small gaps, so the two columns of a page stay apart. */
function toLines(rows) {
  const lines = [];
  // Big type has wide word gaps ("LEMANS  II"), so the gap that splits columns grows with the type size.
  for (const r of rows) {
    let cur = null;
    for (const w of r.words) {
      if (cur && !isItem(w) && !cur.item && w.x0 - cur.x1 <= Math.max(14, Math.min(w.size, cur.size) * 0.9)) { cur.text += ` ${w.text}`; cur.x1 = w.x1; cur.size = Math.max(cur.size, w.size); }
      else { cur = { text: w.text, x0: w.x0, x1: w.x1, top: w.top, size: w.size, item: isItem(w) }; lines.push(cur); }
    }
  }
  return lines;
}

// The main catalog marks things with arrows and page codes ("→ Face Mount", "4.33F TAG Symphony"): not part of a name.
const tidy = (s) => String(s ?? '').replace(/^[→>]\s*/, '').replace(/^\d{1,2}\.\d{1,3}[A-Z]?\b\s*/, '').replace(/\s+/g, ' ').trim();
const NOISE = /^(new|item no\.?|example|item numbers|→)$/i;
const titleCase = (s) => s.split(' ').map((w) => (/^(I|II|III|IV|V|VI|LED|USA|XL|XXL|[A-Z]?\d.*)$/.test(w) || w.length <= 1 ? w : w[0] + w.slice(1).toLowerCase())).join(' ');
const isCaps = (s) => /[A-Z]/.test(s) && s === s.toUpperCase();
const joinHeader = (parts) => parts.reduce((s, p) => (!s ? p : /[/-]$/.test(s) ? s + p : `${s} ${p}`), '');
const NO_LABEL = /^(item\s*no\.?|art\.?\s*no\.?|item)$/i;
// Columns that describe the part but would only clutter its name.
// A product name, not a sentence, a size or a run-on fragment: starts with a capital, short, at most one comma,
// no full stop at the end ("Docking Drawer Blade 15 Amp Series", not "Airbnb properties, senior care, etc." or "(31/32")").
const titleLike = (t) => !!t && /^[A-Z]/.test(t) && t.length <= 60 && !/[.:]$/.test(t) && (t.match(/,/g) ?? []).length <= 1 && /[A-Za-z]{3}/.test(t);
// Column headers and notes that sit above a table but never name the product.
const COLUMN_WORD = /^(notes?|colou?r|finish|material|model|version|cabinet\b.*|upper face|lower face|w x d.*|width|height|depth|[WHD])$/i;
// Badges printed in large type next to products ("UL Listed").
const BADGE = /^(ul\s*)?listed$|^new$/i;
const NOT_IN_NAME = /capacity|weight|load|packing|pack(ed)?\b|qty|quantity|pcs|\bunit\b/i;

/**
 * The parts on one page. words: pageText items (page points, from the top left); boxes: picture boxes; width/height:
 * page size; carry: { family, section } from earlier pages (a spread prints them once).
 * Returns { blocks: [{ rect, parts: [{ itemNumber, name, description, options, category }] }], family, section, index }.
 */
export function hafelePageParts(words, boxes, width, height, carry = {}) {
  const all = splitWords(words);
  const rows = toRows(all);
  // The index at the back lists item numbers with dot leaders and page numbers: nothing to read there.
  const itemRows = rows.filter((r) => r.words.some(isItem));
  const leaderRows = itemRows.filter((r) => r.words.some((w) => LEADER.test(w.text)) || r.words.filter((w) => w.text === '.').length >= 3);
  if (itemRows.length && leaderRows.length >= itemRows.length * 0.3) return { blocks: [], family: carry.family ?? null, section: carry.section ?? null, index: true };

  const lines = toLines(rows);
  // The section is printed at the top of left-hand pages only, so it carries over to the next page.
  const section = lines.filter((l) => l.top < 45 && l.size >= 8.5 && !isItem(l)).map((l) => l.text).find((t) => /[A-Za-z]{3}/.test(t)) ?? carry.section ?? null;
  // Family titles: large type below the running head. The largest on the page names its products.
  // A long line in large type is a tagline ("Slides to optimize your storage space"), not a name.
  // The section is also printed down the page edge; it is not a family.
  const titles = lines.filter((l) => l.top >= 45 && l.size >= 9.5 && /[A-Za-z]/.test(l.text) && !l.item && l.text.split(' ').length <= 4
    && !BADGE.test(l.text) && l.text.toLowerCase() !== (section ?? '').toLowerCase());
  const big = titles.filter((l) => l.size >= 14).sort((a, b) => a.top - b.top);
  let family = carry.family ?? null;

  // 1. Table segments: within a row, cells up to and including item numbers; a value after an item number starts
  //    the next table (two tables side by side).
  const segs = [];
  for (const r of itemRows) {
    const cells = toCells(r.words);
    let cur = [];
    const close = () => { if (cur.some((c) => c.item)) segs.push({ top: r.top, cells: cur, x0: cur[0].x0, x1: cur[cur.length - 1].x1 }); cur = []; };
    for (const c of cells) {
      const prev = cur[cur.length - 1];
      if (prev && prev.item && !c.item) close();
      cur.push(c);
    }
    close();
  }
  // 2. Tables: segments stacked closely with overlapping widths.
  const tables = [];
  for (const s of segs.sort((a, b) => a.top - b.top || a.x0 - b.x0)) {
    const t = tables.find((x) => s.top - x.bottom > 0 && s.top - x.bottom <= 18 && Math.min(x.x1, s.x1) - Math.max(x.x0, s.x0) > 0);
    if (t) { t.segs.push(s); t.bottom = s.top; t.x0 = Math.min(t.x0, s.x0); t.x1 = Math.max(t.x1, s.x1); }
    else tables.push({ segs: [s], top: s.top, bottom: s.top, x0: s.x0, x1: s.x1 });
  }

  const blocks = [];
  const usedHeadings = [];
  for (const t of tables) {
    // 3. Columns by left edge.
    const cols = [];
    for (const s of t.segs) for (const c of s.cells) {
      const col = cols.find((k) => Math.abs(k.x0 - c.x0) <= 8);
      if (col) { col.n++; col.item ||= c.item; } else cols.push({ x0: c.x0, n: 1, item: c.item, label: '' });
    }
    cols.sort((a, b) => a.x0 - b.x0);
    const colOf = (c) => cols.reduce((best, k) => (Math.abs(k.x0 - c.x0) < Math.abs(best.x0 - c.x0) ? k : best), cols[0]);

    // 4. Header: the rows just above the table (no bullets), labels per column.
    const above = rows.filter((r) => r.top < t.top - 1 && r.top >= t.top - 34).sort((a, b) => b.top - a.top);
    const headerRows = [];
    let lastTop = t.top;
    for (const r of above) {
      const ws = r.words.filter((w) => w.x0 >= t.x0 - 8 && w.x0 <= t.x1 + 8);
      if (!ws.length) continue;
      if (lastTop - r.top > (headerRows.length ? 12 : 17) || ws.some(isBullet) || ws.some(isItem)) break;
      headerRows.unshift({ top: r.top, cells: toCells(ws) });
      lastTop = r.top;
    }
    for (const hr of headerRows) for (const c of hr.cells) {
      const k = cols.find((x) => Math.abs(x.x0 - c.x0) <= 12) ?? cols.find((x) => c.x0 >= x.x0 - 4 && c.x0 <= x.x0 + 40);
      if (k) k.label = joinHeader([k.label, c.text].filter(Boolean));
    }
    const headTop = headerRows.length ? headerRows[0].top : t.top;

    // 5. Block heading and bullets: walk up the column from the header.
    const left = t.x0;
    const colLines = lines.filter((l) => l.top < headTop - 1 && l.top >= headTop - 260 && l.x0 >= left - 20 && l.x0 <= Math.max(t.x1, left + 200) && l.size < 9.5)
      .sort((a, b) => b.top - a.top);
    const bullets = [];
    let heading = null;
    for (const l of colLines) {
      if (isBullet(l)) { bullets.unshift(l.text.replace(/^>\s*/, '')); continue; }
      if (l.x0 > left + 10) { if (bullets.length) bullets[0] = `${bullets[0]} ${l.text}`; else bullets.unshift(l.text); continue; } // a bullet's run-on line
      if (/^supplied with$/i.test(l.text) || /^\d/.test(l.text) || l.item || tables.some((o) => o !== t && Math.abs(o.bottom - l.top) < 3)) break;
      if (COLUMN_WORD.test(tidy(l.text))) break; // another table's column header or a note: no heading here
      if (!titleLike(tidy(l.text)) || BADGE.test(l.text)) continue; // a sentence or fragment: keep looking up
      heading = l;
      break;
    }
    if (!heading) {
      // A second table under the same heading.
      const prev = usedHeadings.filter((h) => h.top < t.top && Math.abs(h.x0 - left) <= 25).sort((a, b) => b.top - a.top)[0];
      heading = prev?.heading ?? null;
    } else usedHeadings.push({ top: t.top, x0: left, heading });
    if (!heading) {
      // One product heading over the whole page (Docking Drawer pages): the nearest heading-size line above the table.
      heading = lines.filter((l) => l.top >= 45 && l.top < headTop && l.size >= 8.8 && l.size < 9.5 && !l.item && !isBullet(l) && titleLike(tidy(l.text)) && !BADGE.test(l.text))
        .sort((a, b) => b.top - a.top)[0] ?? null;
    }

    // 6. Family: the largest title above this table (or the page's / an earlier page's).
    const fam = titles.filter((l) => l.top < (heading?.top ?? headTop)).sort((a, b) => b.size - a.size || b.top - a.top)[0];
    let blockFamily = family;
    if (fam && (fam.size >= 14 || !family || fam.top > (big[big.length - 1]?.top ?? -1))) blockFamily = fam.text;
    if (big.length) family = big[big.length - 1].text;

    // 7. Supplied-with lines under the table.
    const supplied = [];
    const sw = lines.find((l) => /^supplied with$/i.test(l.text) && l.top > t.bottom && l.top - t.bottom < 24 && Math.abs(l.x0 - left) <= 25);
    if (sw) {
      let prevTop = sw.top;
      for (const l of lines.filter((x) => x.top > sw.top && x.top - sw.top < 60 && Math.abs(x.x0 - sw.x0) <= 8).sort((a, b) => a.top - b.top)) {
        if (l.top - prevTop > 12 || /^note\b/i.test(l.text) || /^\d+$/.test(l.text)) break;
        supplied.push(l.text);
        prevTop = l.top;
      }
    }

    // 8. One part per item number.
    const famText = tidy(blockFamily);
    const famName = famText && !NOISE.test(famText) ? (isCaps(famText) ? titleCase(famText) : famText) : null;
    const headText = tidy(heading?.text);
    const head = headText && !NOISE.test(headText) ? headText : null;
    const base = [famName, head].filter(Boolean).filter((x, i, a) => !(i === 1 && a[0] && x.toLowerCase().includes(a[0].toLowerCase()))).join(' ');
    const parts = [];
    for (const s of t.segs) {
      const values = s.cells.filter((c) => !c.item).map((c) => ({ label: tidy(colOf(c).label), text: tidy(c.text) })).filter((v) => v.text && !NOISE.test(v.text));
      for (const c of s.cells.filter((x) => x.item)) {
        const label = tidy(colOf(c).label);
        const finish = label && !NO_LABEL.test(label) && !NOISE.test(label) ? label : null;
        const nameBits = [...values.filter((v) => !NOT_IN_NAME.test(v.label)).map((v) => v.text), finish].filter(Boolean);
        const name = ([base || c.text, nameBits.join(', ')].filter(Boolean).join(' – ')).slice(0, 200);
        const options = [...values.map((v) => (v.label ? `${v.label}: ${v.text}` : v.text)), finish ? `Finish: ${finish}` : null,
          supplied.length ? `Supplied with: ${supplied.join(', ')}` : null].filter(Boolean).join('\n');
        const starred = c.text.endsWith('*');
        const opts = [options, starred ? 'Marked * in the catalog: see the note on its page' : null].filter(Boolean).join('\n');
        parts.push({ itemNumber: c.text.replace(/\*$/, ''), name, description: bullets.join('\n').slice(0, 2000) || null, options: opts || null, category: section ? titleCase(section) : null });
      }
    }

    // 9. The block's picture: a large picture near the block, overlapping its width.
    const blockTop = heading?.top ?? headTop;
    const pics = joinTiles(boxes, width, height).filter((r) => r.x1 - r.x0 >= 40 && r.y1 - r.y0 >= 40 && !((r.x1 - r.x0) > width * 0.9 && (r.y1 - r.y0) > height * 0.9));
    let rect = null;
    let best = Infinity;
    for (const r of pics) {
      if (r.y0 > t.bottom + 20) continue;
      const overlapX = Math.min(r.x1, Math.max(t.x1, left + 200)) - Math.max(r.x0, left - 20);
      const dy = r.y1 < blockTop ? blockTop - r.y1 : r.y0 > t.bottom ? r.y0 - t.bottom : 0;
      const score = dy + (overlapX > 0 ? 0 : 250) - Math.sqrt((r.x1 - r.x0) * (r.y1 - r.y0)) * 0.5;
      if (score < best && dy < 420) { best = score; rect = { x0: Math.max(0, r.x0), y0: Math.max(0, r.y0), x1: Math.min(width, r.x1), y1: Math.min(height, r.y1) }; }
    }
    blocks.push({ rect, parts });
  }
  return { blocks, family, section, index: false };
}

function canvasBlob(canvas, quality) {
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not make a picture'))), 'image/jpeg', quality));
}

/**
 * Reads a Häfele catalog. from/to: page range (default: all). onProgress({ page, pages }); signal stops it.
 * Returns { pages, sections: [], parts: [{ page, kind, category, name, itemNumber, description, options, blob }], pageImages }.
 * Parts of one block share one picture Blob (uploaded once).
 */
export async function readHafele(file, { onProgress, signal, from = 1, to = Infinity } = {}) {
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
    let carry = {};
    for (let p = first; p <= last; p++) {
      if (signal?.aborted) throw new Error('Stopped');
      const page = await doc.getPage(p);
      const at1 = page.getViewport({ scale: 1 });
      const [boxes, words] = await Promise.all([pictureBoxes(pdfjs, page, at1), pageText(pdfjs, page, at1)]);
      const found = hafelePageParts(words, boxes, at1.width, at1.height, carry);
      carry = { family: found.family, section: found.section };
      if (found.blocks.some((b) => b.parts.length)) {
        const vp = page.getViewport({ scale });
        canvas.width = Math.ceil(vp.width);
        canvas.height = Math.ceil(vp.height);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
        pageImages.set(p, await canvasBlob(canvas, PAGE_JPEG));
        for (const b of found.blocks) {
          let blob = null;
          if (b.rect) {
            const x = Math.floor(b.rect.x0 * scale), y = Math.floor(b.rect.y0 * scale);
            const w = Math.min(canvas.width - x, Math.ceil((b.rect.x1 - b.rect.x0) * scale));
            const h = Math.min(canvas.height - y, Math.ceil((b.rect.y1 - b.rect.y0) * scale));
            if (w >= 10 && h >= 10) {
              const crop = document.createElement('canvas');
              crop.width = w; crop.height = h;
              crop.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h);
              blob = await canvasBlob(crop, PART_JPEG);
            }
          }
          for (const part of b.parts) {
            if (seen.has(part.itemNumber)) continue; // printed again on a later page (an overview, a "see also")
            seen.add(part.itemNumber);
            parts.push({ ...part, page: p, kind: 'hardware', blob });
          }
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
