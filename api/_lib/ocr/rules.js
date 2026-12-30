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
  return q2 ? sameLine(original, q2) : null;
}

/**
 * Like acceptRetry, for a re-read that only gives a likely quantity: "D" for a "1)" written closed up, or "N.)".
 * Returns { qty, rest, why } or null. (When the first read missed the mark altogether, the line starts at the part.)
 */
export function acceptLikelyRetry(original, retryText) {
  const t = String(retryText ?? '').trim();
  // A stray mark from the line above can sit in front ("TD448-…"): also try without the first character.
  for (const cand of [t, t.length > 3 ? t.slice(1).trim() : null]) {
    const lq = cand && likelyQty(cand);
    if (!lq || !['D as 1)', 'dot-paren'].includes(lq.why)) continue;
    const same = sameLine(original, lq);
    if (same) return { ...same, why: lq.why };
  }
  return null;
}

/** A quantity read on its own left of a line: "3)", "(12)", or a "1)" written closed up ("D", "I)", "|)"). */
export function gapQty(text) {
  const t = String(text ?? '').replace(/\s/g, '');
  const m = t.match(/^[([]?(\d{1,3})[)\]]$/);
  if (m) return Number(m[1]);
  return /^(?:D|[1Il|]\))$/.test(t) ? 1 : null; // not a bare "1" or "I": a stroke beside a line is often not a quantity
}

// The re-read's text after its quantity must start like the original line (with or without the original's own
// leading number, which may be a misread quantity or the start of a part number such as 448-BCSC).
function sameLine(original, q) {
  const norm = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const head = norm(q.rest).slice(0, 4);
  if (head.length < 2) return null;
  const whole = String(original).trim();
  if (norm(whole).startsWith(head)) return { qty: q.qty, rest: whole };
  const tail = whole.replace(/^[([]?\s*\d{1,3}\s*[)\]]?\s*/, '');
  return norm(tail).startsWith(head) ? { qty: q.qty, rest: tail } : null;
}

// Letters the reader mistakes for digits, fixed only inside a part number made of digits and . or - (541.0b.158).
const DIGIT_FOR = { b: '6', O: '0', o: '0', D: '0', l: '1', I: '1', '|': '1', S: '5', s: '5', Z: '2', z: '2', B: '8', g: '9', q: '9' };
/**
 * Fixes "541.0b.158" to "541.06.158": in a word of 5+ characters with . or -, at least 4 digits and at most 2 letters,
 * a look-alike letter between digits, dots or dashes (not at either end, next to a digit) becomes that digit.
 */
export function fixPartNumbers(text) {
  return String(text ?? '').split(' ').map((w) => {
    const letters = (w.match(/[A-Za-z|]/g) ?? []).length, digits = (w.match(/\d/g) ?? []).length;
    if (w.length < 5 || digits < 4 || letters === 0 || letters > 2 || !/[.-]/.test(w) || /[^\w.|-]/.test(w)) return w;
    const chars = [...w];
    return chars.map((ch, i) => {
      const fix = DIGIT_FOR[ch];
      if (!fix) return ch;
      const ok = (c) => c !== undefined && /[\d.-]/.test(c); // never the first or last character
      return ok(chars[i - 1]) && ok(chars[i + 1]) && (/\d/.test(chars[i - 1] ?? '') || /\d/.test(chars[i + 1] ?? '')) ? fix : ch;
    }).join('');
  }).join(' ');
}

// ---- Matching a line to a vendor catalog part ----

const norm = (s) => String(s ?? '').toLowerCase().replace(/[“”″]/g, '"').replace(/[‘’′]/g, "'").replace(/[‐-―]/g, '-');
const compact = (s) => norm(s).replace(/[^a-z0-9]/g, '');
const tokens = (s) => norm(s).split(/[^a-z0-9"']+/).map((t) => t.replace(/["']/g, '')).filter((t) => t.length >= 2 || /^\d$/.test(t));

// Letters and digits that look alike in handwriting ("4SD1-24" for 4SDI-24, "448-BCSC-SC" for 448-BCSC-5C).
const lookAlike = (s) => s.replace(/[il]/g, '1').replace(/o/g, '0').replace(/s/g, '5').replace(/b/g, '8').replace(/z/g, '2');

/**
 * How to find a part's number in a line, or null when it is too short. Usually its letters and digits, wherever they
 * sit in the line's own. Two kinds must stand on their own instead: a short number made only of digits (563-32 is not
 * in 356.33.215) or ending in a letter (563-32C is not in "563-32 clear"), and one with stars, which stand for a colour code Mike may write or leave out ("3471-24-**-52").
 */
function numberKey(number) {
  const n = compact(number);
  if (n.length < 3) return null;
  const digits = /^\d{1,7}$/.test(n);
  const loose = !/\d/.test(n) || (n.length <= 6 && /[a-z]$/.test(n));
  if (!digits && !loose && !String(number).includes('*')) return { n, re: null };
  const bits = [...norm(number).matchAll(/\*+|[a-z0-9]/g)].map(([c]) => c);
  // Stars at the end need nothing: the colour simply follows ("5373-10MP").
  const open = bits.at(-1)[0] === '*';
  if (open) bits.pop();
  const body = bits.map((c) => (c[0] === '*' ? `(?:[\\s.-]?[a-z0-9]{${c.length}}(?=[\\s.-]))?` : c)).join('\\s?[.-]?\\s?');
  return { n, re: new RegExp(`(?<![a-z0-9])(?<!\\d\\d\\.)${body}${open ? '(?![0-9])' : '(?=x\\d|[^a-z0-9]|$)'}`) };
}

// What matching needs of each part, worked out once per catalog (a relink checks every old line against every part).
// Pass a new array when the catalog changes; one changed in place keeps its old answers.
const prepared = new WeakMap();
function prepare(parts) {
  let list = prepared.get(parts);
  if (!list || list.length !== parts.length) {
    list = parts.map((p) => {
      const key = numberKey(p.item_number);
      return { p, key, look: key && key.n.length >= 5 && /[a-z]/.test(key.n) ? lookAlike(key.n) : null, models: modelCodes(p.options), guide: guideKey(p.name), words: tokens(p.name) };
    });
    prepared.set(parts, list);
  }
  return list;
}
// A name needs a real word to match on: "5 ft" is in far too many lines.
const UNITS = new Set(['inch', 'feet', 'pair', 'each', 'pcs', 'set']);
const realWord = (w) => /^[a-z]{3,}$/.test(w) && !UNITS.has(w);

/**
 * Suggests a catalog part for a line: an item number that appears in the line (3+ characters, ignoring spaces and
 * punctuation) wins; otherwise a part whose name's words all appear in the line. Only a single clear winner is
 * returned, so an unclear match stays "no catalog match" for Mike to pick.
 * Drawer guides match by brand, length and heavy duty (guideKey), since Mike never writes their part numbers.
 * parts: [{ id, item_number, name, vendor_id }]. Returns { partId, how } or null.
 */
export function matchPart(text, parts) {
  const line = compact(text);
  if (!line) return null;
  const all = prepare(parts);
  const written = norm(text);
  let byNumber = all.filter(({ key }) => key && (key.re ? key.re.test(written) : line.includes(key.n)));
  if (!byNumber.length) {
    // The whole number as written (in one word or two), never a piece of a longer one, and not a number with its size
    // left out ("448-BCSC"), which only looks like a finished one.
    const words = written.split(/\s+/).map((w) => compact(w.replace(/^[([]?\d{1,3}[)\]]/, ''))).filter(Boolean);
    const seen = new Set(words.flatMap((w, i) => [w, w + (words[i + 1] ?? '')])
      .filter((w) => w.length >= 5 && !all.some(({ key }) => key && key.n.startsWith(w))).map(lookAlike));
    byNumber = all.filter(({ look }) => look && seen.has(look));
  }
  if (byNumber.length) {
    const longest = Math.max(...byNumber.map((x) => x.key.n.length));
    const top = byNumber.filter((x) => x.key.n.length === longest);
    return top.length === 1 ? { partId: top[0].p.id, how: 'item_number' } : null;
  }
  // A maker's own model code from the part's details ("Model: 1514-238W", Docking Drawer parts sold under Häfele numbers).
  const byModel = all.filter(({ models }) => models.some((m) => line.includes(m)));
  if (byModel.length === 1) return { partId: byModel[0].p.id, how: 'model' };
  if (byModel.length > 1) return null;
  // Drawer guides are written by length and brand only ("21" Grass guides", "18 Salice gudes heavy duty").
  const g = guideKey(text);
  if (g) {
    const same = all.filter(({ guide }) => guide === g);
    if (same.length === 1) return { partId: same[0].p.id, how: 'guide' };
    if (same.length > 1) return null;
  }
  const lineTokens = new Set(tokens(text));
  const byName = all.filter(({ words }) => words.length >= 2 && words.some(realWord) && words.every((x) => lineTokens.has(x)));
  if (!byName.length) return null;
  const most = Math.max(...byName.map(({ words }) => words.length));
  const top = byName.filter(({ words }) => words.length === most).map(({ p }) => p);
  return top.length === 1 ? { partId: top[0].id, how: 'name' } : null;
}

/** Model codes in a part's details ("Model: 1514-110B"), compacted. Only codes shaped like 1514-110B or 0290-6120B67:
 *  a plain "Model: 60" would match far too many lines. */
export function modelCodes(options) {
  const out = [];
  for (const m of String(options ?? '').matchAll(/^model:\s*(.+)$/gim)) {
    for (const code of m[1].split(/[,;/]/)) if (/\d{3,}\s*-\s*\d{2,}/.test(code)) out.push(compact(code));
  }
  return out.filter((c) => c.length >= 6);
}

// Brand words as Mike writes them, misspellings included: Grass (Geass, Gorass, Greass, arass), Salice (Salxe, Selice).
const GUIDE_BRANDS = [
  ['grass', (w) => /^[a-z]{0,3}r?[a-z]?as{2,3}$/.test(w) && w.length >= 4 && !['glass', 'class', 'brass', 'pass', 'mass', 'bass'].includes(w)],
  ['salice', (w) => /^s[ae]l[a-z0-9]{1,3}e$/.test(w)],
];
const GUIDE_WORD = /^[gq][a-z]{2,7}$/; // guides, goides, gudes, gordes, quides, guwes, gubes, gnides...

/**
 * "grass|21|hd" for a drawer guide line: brand, length in inches (8-30) and heavy duty. Needs the brand word with a
 * guide word up to 3 words away (Salice alone is enough), and a length written before them or with an inch mark.
 * Null for anything else.
 */
// Accuride slides are written by length and model ("18" 3832 Accuride guides", "24" 3832 PUSH TO OPEN GUIDE").
function accurideKey(words, text) {
  const acc = words.findIndex((w) => /^383[24]$/.test(w));
  if (acc < 0) return null;
  const nums = words.map((w, i) => ({ w, i })).filter(({ w, i }) => i !== acc && /^\d{1,2}$/.test(w) && +w >= 8 && +w <= 30);
  const len = (nums.find(({ i }) => words[i + 1] === '"') ?? nums.filter(({ i }) => i < acc).pop())?.w;
  if (!len) return null;
  const push = /\b(push|touch)\b/.test(norm(text));
  return `accuride${words[acc]}|${len}|${push ? 'push' : 'std'}`;
}

export function guideKey(text) {
  const words = norm(text).replace(/(\d)\s*("|''|in\b|n\b)/g, '$1 " ').split(/[^a-z0-9"]+/).filter(Boolean);
  let brand = null;
  let at = -1;
  for (let i = 0; i < words.length; i++) {
    const b = GUIDE_BRANDS.find(([, test]) => test(words[i]));
    const near = words.slice(Math.max(0, i - 3), i + 4).some((w, k) => k !== Math.min(3, i) && GUIDE_WORD.test(w) && !/^(grass|glass)$/.test(w));
    if (b && (near || b[0] === 'salice')) { brand = b[0]; at = i; break; }
  }
  if (!brand) return accurideKey(words, text);
  const nums = words.map((w, i) => ({ w, i })).filter(({ w }) => /^\d{1,2}$/.test(w) && +w >= 8 && +w <= 30);
  const marked = nums.find(({ i }) => words[i + 1] === '"');
  const before = nums.filter(({ i }) => i < at).pop();
  const len = (marked ?? before)?.w;
  if (!len) return null;
  const heavy = /\b(h[uv]y|heavy|hvy|hd)\b/.test(norm(text)) && /\b(duty|puty|dty|du[a-z]y)\b|\bhd\b/.test(norm(text));
  return `${brand}|${len}|${heavy ? 'hd' : 'std'}`;
}

// ---- Adding a part from a captured line ----

/**
 * Splits a line into a part number and a description, for "Add as new part". The part number is the first word
 * when it has a digit, is 4+ characters, and looks like a code (digits with . or -, or letters and digits mixed):
 * "541.06.158 Rev shelf" -> { itemNumber: '541.06.158', name: 'Rev shelf' }. Otherwise there is no number and the
 * whole line is the name. Words with no letters or digits are dropped.
 */
export function splitPart(text) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim().split(' ').filter((w) => /[a-z0-9]/i.test(w));
  const first = words[0] ?? '';
  const code = first.length >= 4 && /\d/.test(first) && (/[.-]/.test(first) || /[a-z]/i.test(first) || /^\d{5,}$/.test(first));
  if (!code) return { itemNumber: null, name: words.join(' ') };
  return { itemNumber: first.replace(/[.,;:]+$/, '').toUpperCase(), name: words.slice(1).join(' ') };
}

// Part-number shapes of vendors whose catalogs are not in the portal yet. Only a hint: Mike confirms the vendor.
const VENDOR_PATTERNS = [
  ['Häfele', /^\d{3}\.\d{2}\.\d{3}$/],
  ['Rev-A-Shelf', /^(4[A-Z]{2,}|5WB|5LB|44[1-9][A-Z]{0,3}-|432-|LD-|5349|5373|VIB-)/i],
];

/** A likely vendor name for a part number, or null. */
export function guessVendor(itemNumber) {
  const n = String(itemNumber ?? '').trim();
  if (!n) return null;
  return VENDOR_PATTERNS.find(([, re]) => re.test(n))?.[0] ?? null;
}

/** Vendor names compared without case, accents, spaces or punctuation ("Hafele America Co." ~ "Häfele"). */
export const vendorKey = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
