// How a handwritten parts list is read into lines (rules from the Smartsheet migration's OCR scripts).
// Pure functions with no model or image code, so they can be tested on their own.

/** Groups recognised words into lines by vertical centre (group_lines() in the migration script). */
export function groupLineObjects(words) {
  const ws = words.map((w) => ({ ...w, x1: w.box[0], cy: (w.box[1] + w.box[3]) / 2, height: Math.max(1, w.box[3] - w.box[1]) }));
  if (!ws.length) return [];
  const hs = ws.map((w) => w.height).sort((a, b) => a - b);
  const median = hs.length % 2 ? hs[(hs.length - 1) / 2] : (hs[hs.length / 2 - 1] + hs[hs.length / 2]) / 2;
  const tol = Math.max(14, median * 0.55);
  const lines = [];
  for (const w of [...ws].sort((a, b) => a.cy - b.cy || a.x1 - b.x1)) {
    let best = null, bd = null;
    for (const l of lines) { const d = Math.abs(w.cy - l.cy); if (d <= tol && (bd === null || d < bd)) { best = l; bd = d; } }
    if (!best) lines.push({ cy: w.cy, words: [w] });
    else { best.words.push(w); best.cy = best.words.reduce((s, x) => s + x.cy, 0) / best.words.length; }
  }
  return lines.sort((a, b) => a.cy - b.cy).map((l) => {
    const lw = l.words.sort((a, b) => a.x1 - b.x1);
    return {
      text: lw.map((w) => w.text).join(' '), words: lw,
      box: [Math.min(...lw.map((w) => w.box[0])), Math.min(...lw.map((w) => w.box[1])), Math.max(...lw.map((w) => w.box[2])), Math.max(...lw.map((w) => w.box[3]))],
      score: lw.reduce((s, w) => s + w.score, 0) / lw.length,
    };
  });
}

// "18) 21" Grass Guides", "(6) 24" ...", "7)21" ...": a number of 1 to 3 digits closed by ")" (or "]") is a quantity.
const CLEAR_QTY = /^[([]?\s*(\d{1,3})\s*[)\]]\s*(.*)$/;
export function parseQty(text) {
  const m = String(text ?? '').match(CLEAR_QTY);
  return m ? { qty: Number(m[1]), rest: m[2].trim() } : null;
}

// The migration's deterministic repairs. They give a "likely" quantity: prefilled and highlighted, never treated as read.
const DIMENSIONS = ['36', '30', '27', '24', '21', '18', '15', '12', '9'];
const SKU_PREFIXES = ['541', '448', '447', '4W', '4S', '4K', '5PS', '5WB', '372', '556'];
const CONFUSABLE = new Set('23579');
const looksLikeProduct = (t) => /^(?:9|12|15|18|21|24|27|30|36)\s*["”]/.test(t.trimStart()) || SKU_PREFIXES.some((p) => t.toUpperCase().replace(/ /g, '').startsWith(p));
export function likelyQty(text) {
  const v = String(text ?? '').trim();
  let m = v.match(/^(\d{1,3})\.\)\s*(.*)$/);
  if (m) return { qty: Number(m[1]), rest: m[2].trim(), why: 'dot-paren' };
  m = v.match(/^[Dd](?=\s|\d)\s*(.*)$/);
  if (m) return { qty: 1, rest: m[1].trim(), why: 'D as 1)' };
  m = v.match(/^(\d{2,6})(.*)$/);
  if (m) {
    const [, digits, remainder] = m;
    for (const d of DIMENSIONS) {
      if (digits.endsWith(d) && digits.length > d.length) {
        const q = digits.slice(0, -d.length);
        if (q.length <= 3 && /^\s*["”]/.test(remainder)) return { qty: Number(q), rest: (d + remainder).trim(), why: 'split size' };
      }
    }
    for (let i = 1; i < Math.min(4, digits.length); i++) {
      const product = digits.slice(i) + remainder;
      if (SKU_PREFIXES.some((p) => product.toUpperCase().replace(/ /g, '').startsWith(p))) return { qty: Number(digits.slice(0, i)), rest: product.trim(), why: 'split part number' };
    }
  }
  m = v.match(/^(\d{1,3})\s+(.+)$/);
  if (m) {
    const [, token, remainder] = m;
    if (token.length >= 2 && CONFUSABLE.has(token.at(-1)) && looksLikeProduct(remainder)) return null; // "12 18"": 1) or 12)?
    return { qty: Number(token), rest: remainder.trim(), why: 'number without )' };
  }
  return null;
}

/** The job number on the first line ("#6340-Piekarczyk", "6291 Smith"): 4 or 5 digits. */
export function jobNumberOf(line) {
  const s = String(line ?? '');
  const m = s.match(/#\s*(\d{4,5})(?!\d)/) ?? s.match(/^\s*(\d{4,5})(?!\d)/);
  return m ? m[1] : null;
}

/**
 * Finds the job line among the grouped lines. The first line is the job unless it carries a clear quantity (the
 * migration's rule); but when the first line is neither a job number nor a part and a later line has "#NNNN" and the first line has no job number, that later line is the
 * job and every line above it is something else in the photo (a calendar, a screen). Returns { index, jobLine } or
 * { index: -1 } when no job line was found.
 */
export function findJobLine(texts) {
  if (!texts.length) return { index: -1 };
  if (jobNumberOf(texts[0])) return { index: 0 };
  if (parseQty(texts[0])) return { index: -1 }; // the list starts with a part: keep every line
  const k = texts.findIndex((t, i) => i > 0 && /#\s*\d{4,5}(?!\d)/.test(t));
  return { index: k > 0 ? k : 0 };
}

/**
 * Why a line read from the photo is not a parts line, or null when it may be one. Catches what the 12/9 test photos
 * picked up from around the sheet: text in other scripts (the model reads noise as Chinese or Japanese), very unsure
 * reads, a bare date (a bare number stays: it can be a part number). A line with a clear "N)" quantity is always kept.
 */
export function junkReason(text, score) {
  const t = String(text ?? '').trim();
  if (!t) return 'empty';
  if (parseQty(t)) return null;
  const chars = t.replace(/\s/g, '');
  const foreign = [...chars].filter((ch) => !/[\x21-\x7E°½¼¾‘’“”′″•×]/.test(ch)).length;
  if (foreign / chars.length > 0.15) return 'not English text';
  if (score < 0.4) return 'unclear';
  if (/^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(t)) return 'a date';
  return null;
}

/** Whether an enlarged re-read of a line's left edge may settle its quantity: same text after the quantity. */
export function acceptRetry(original, retryText) {
  const q2 = parseQty(retryText);
  if (!q2) return null;
  const tail = String(original).replace(/^[([]?\s*\d{1,3}\s*[)\]]?\s*/, '');
  const norm = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const head = norm(q2.rest).slice(0, 4);
  return head.length >= 2 && norm(tail).startsWith(head) ? { qty: q2.qty, rest: tail } : null;
}

// ---- Matching a line to a vendor catalog part ----

const norm = (s) => String(s ?? '').toLowerCase().replace(/[“”″]/g, '"').replace(/[‘’′]/g, "'");
const compact = (s) => norm(s).replace(/[^a-z0-9]/g, '');
const tokens = (s) => norm(s).split(/[^a-z0-9"']+/).map((t) => t.replace(/["']/g, '')).filter((t) => t.length >= 2 || /^\d$/.test(t));

/**
 * Suggests a catalog part for a line: an item number that appears in the line (3+ characters, ignoring spaces and
 * punctuation) wins; otherwise a part whose name's words all appear in the line. Only a single clear winner is
 * returned, so an unclear match stays "no catalog match" for Mike to pick.
 * parts: [{ id, item_number, name, vendor_id }]. Returns { partId, how } or null.
 */
export function matchPart(text, parts) {
  const line = compact(text);
  if (!line) return null;
  const byNumber = parts.filter((p) => { const n = compact(p.item_number); return n.length >= 3 && line.includes(n); });
  if (byNumber.length) {
    const longest = Math.max(...byNumber.map((p) => compact(p.item_number).length));
    const top = byNumber.filter((p) => compact(p.item_number).length === longest);
    if (top.length === 1) return { partId: top[0].id, how: 'item_number' };
    return null;
  }
  const lineTokens = new Set(tokens(text));
  const byName = parts.filter((p) => { const t = tokens(p.name); return t.length >= 2 && t.every((x) => lineTokens.has(x)); });
  if (!byName.length) return null;
  const most = Math.max(...byName.map((p) => tokens(p.name).length));
  const top = byName.filter((p) => tokens(p.name).length === most);
  return top.length === 1 ? { partId: top[0].id, how: 'name' } : null;
}
