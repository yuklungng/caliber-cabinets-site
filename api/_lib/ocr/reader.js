/* global process, Buffer */
// Server-side reader for parts-list photos: PaddleOCR PP-OCRv6 medium (detection + recognition), converted to ONNX
// (half precision) and run with onnxruntime-node. No AI service and no key; the photo never leaves Supabase and Vercel.
// Ported from the migration's Python pipeline: exif rotate, longest side 1200, autocontrast, sharpen; DB detection;
// CTC recognition; words grouped into lines by vertical centre. Models: Apache 2.0 (PaddlePaddle/PaddleOCR).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ort from 'onnxruntime-node';
import sharp from 'sharp';
import { acceptLikelyRetry, acceptRetry, findJobLine, fixPartNumbers, gapQty, groupLineObjects, jobNumberOf, junkReason, likelyQty, parseQty } from './rules.js';

/** Version of models and rules, stored with each capture so a later change shows in the data. */
export const READER_VERSION = 'pp-ocrv6-medium-fp16@3';

// On Vercel the models are bundled through vercel.json includeFiles at the same path under the function root.
const candidates = [path.join(process.cwd(), 'api/_lib/ocr/models'), path.join(path.dirname(fileURLToPath(import.meta.url)), 'models')];
const MODELS = candidates.find((d) => fs.existsSync(path.join(d, 'det.onnx'))) ?? candidates[0];
let DICT = null;
const dict = () => (DICT ??= [...JSON.parse(fs.readFileSync(path.join(MODELS, 'dict.json'), 'utf8')), ' ']);
const DET = { thresh: 0.3, boxThresh: 0.6, unclip: 1.5, minSize: 3 }; // PaddleOCR pipeline defaults (override the model yml)
const REC = { h: 48, minW: 320, scoreMin: 0.25 };
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];

let sessions = null;
async function load() {
  if (!sessions) {
    const opts = { executionProviders: ['cpu'], graphOptimizationLevel: 'all' };
    const [det, rec] = await Promise.all([
      ort.InferenceSession.create(path.join(MODELS, 'det.onnx'), opts),
      ort.InferenceSession.create(path.join(MODELS, 'rec.onnx'), opts),
    ]);
    sessions = { det, rec };
  }
  return sessions;
}

/** Same preparation as preprocess_image() in extract-job-hardware-ocr.py. Returns raw RGB pixels. */
async function prepare(input, maxSide = 1200) {
  const img = sharp(input).rotate();
  const meta = await img.metadata();
  let w = meta.autoOrient?.width ?? meta.width, h = meta.autoOrient?.height ?? meta.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  let p = img;
  if (scale < 1) { w = Math.round(w * scale); h = Math.round(h * scale); p = p.resize(w, h, { kernel: 'lanczos3' }); }
  const { data, info } = await p.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const out = { data, w: info.width, h: info.height, c: info.channels };
  autocontrast(out, 1);
  sharpness(out, 1.4);
  // The Python script saved the prepared image as JPEG quality 92 and OCR read that file; do the same round trip.
  const jpg = await sharp(out.data, { raw: { width: out.w, height: out.h, channels: out.c } }).jpeg({ quality: 92 }).toBuffer();
  const back = await sharp(jpg).raw().toBuffer({ resolveWithObject: true });
  return { data: back.data, w: back.info.width, h: back.info.height, c: back.info.channels };
}

/** PIL ImageOps.autocontrast(cutoff=1): per channel, clip 1% of pixels at each end of the histogram, stretch to 0-255. */
function autocontrast(img, cutoff) {
  const { data, c } = img, n = img.w * img.h;
  for (let ch = 0; ch < c; ch++) {
    const hist = new Array(256).fill(0);
    for (let i = 0; i < n; i++) hist[data[i * c + ch]]++;
    let cut = Math.floor((n * cutoff) / 100);
    for (let lo = 0; lo < 256 && cut > 0; lo++) { if (cut > hist[lo]) { cut -= hist[lo]; hist[lo] = 0; } else { hist[lo] -= cut; cut = 0; } }
    cut = Math.floor((n * cutoff) / 100);
    for (let hi = 255; hi >= 0 && cut > 0; hi--) { if (cut > hist[hi]) { cut -= hist[hi]; hist[hi] = 0; } else { hist[hi] -= cut; cut = 0; } }
    let lo = 0; while (lo < 256 && !hist[lo]) lo++;
    let hi = 255; while (hi >= 0 && !hist[hi]) hi--;
    const lut = new Uint8Array(256);
    if (hi <= lo) { for (let i = 0; i < 256; i++) lut[i] = i; }
    else {
      const scale = 255 / (hi - lo), offset = -lo * scale;
      for (let i = 0; i < 256; i++) { const v = Math.trunc(i * scale + offset); lut[i] = v < 0 ? 0 : v > 255 ? 255 : v; }
    }
    for (let i = 0; i < n; i++) data[i * c + ch] = lut[data[i * c + ch]];
  }
}

/** PIL ImageEnhance.Sharpness(f): blend with ImageFilter.SMOOTH ([1 1 1;1 5 1;1 1 1]/13, border kept) by factor f. */
function sharpness(img, f) {
  const { data, w, h, c } = img, src = Uint8Array.from(data);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) for (let ch = 0; ch < c; ch++) {
    let s = 0;
    for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) s += src[((y + oy) * w + x + ox) * c + ch] * (ox || oy ? 1 : 5);
    const smooth = Math.round(s / 13), o = src[(y * w + x) * c + ch];
    const v = Math.round(smooth + f * (o - smooth));
    data[(y * w + x) * c + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
}

/** Affine sampling: target pixel (tx,ty) reads src at o + (tx+0.5)*du + (ty+0.5)*dv (bilinear), BGR CHW out. */
function sampleAffine(src, o, du, dv, tw, th, out, outW, norm) {
  const plane = th * outW;
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      const fx = Math.min(src.w - 1, Math.max(0, o[0] + (tx + 0.5) * du[0] + (ty + 0.5) * dv[0] - 0.5));
      const fy = Math.min(src.h - 1, Math.max(0, o[1] + (tx + 0.5) * du[1] + (ty + 0.5) * dv[1] - 0.5));
      const x1 = Math.floor(fx), x2 = Math.min(src.w - 1, x1 + 1), dx = fx - x1;
      const y1 = Math.floor(fy), y2 = Math.min(src.h - 1, y1 + 1), dy = fy - y1;
      for (let c = 0; c < 3; c++) {
        const a = src.data[(y1 * src.w + x1) * src.c + c], b = src.data[(y1 * src.w + x2) * src.c + c];
        const d = src.data[(y2 * src.w + x1) * src.c + c], e = src.data[(y2 * src.w + x2) * src.c + c];
        const v = (a * (1 - dx) + b * dx) * (1 - dy) + (d * (1 - dx) + e * dx) * dy;
        out[(2 - c) * plane + ty * outW + tx] = norm(v, 2 - c);
      }
    }
  }
}

/** cv2.warpPerspective(INTER_CUBIC, BORDER_REPLICATE) for a rectangle: native-size RGB crop, origin o, unit steps du/dv. */
function warpCubic(src, o, du, dv, cw, ch) {
  const out = new Uint8Array(cw * ch * 3), A = -0.75;
  const k = (x) => { x = Math.abs(x); return x <= 1 ? ((A + 2) * x - (A + 3)) * x * x + 1 : x < 2 ? ((A * x - 5 * A) * x + 8 * A) * x - 4 * A : 0; };
  for (let ty = 0; ty < ch; ty++) for (let tx = 0; tx < cw; tx++) {
    const fx = o[0] + tx * du[0] + ty * dv[0], fy = o[1] + tx * du[1] + ty * dv[1];
    const ix = Math.floor(fx), iy = Math.floor(fy), ax = fx - ix, ay = fy - iy;
    const wx = [k(1 + ax), k(ax), k(1 - ax), k(2 - ax)], wy = [k(1 + ay), k(ay), k(1 - ay), k(2 - ay)];
    for (let c = 0; c < 3; c++) {
      let v = 0;
      for (let j = 0; j < 4; j++) {
        const yy = Math.min(src.h - 1, Math.max(0, iy - 1 + j));
        let row = 0;
        for (let i = 0; i < 4; i++) { const xx = Math.min(src.w - 1, Math.max(0, ix - 1 + i)); row += src.data[(yy * src.w + xx) * src.c + c] * wx[i]; }
        v += row * wy[j];
      }
      out[(ty * cw + tx) * 3 + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
    }
  }
  return { data: out, w: cw, h: ch, c: 3 };
}

function hull(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

/** Minimum-area rectangle of a point hull: { c:[x,y], u:[ux,uy] (unit, the more horizontal axis, pointing right), w, h }. */
function minAreaRect(h) {
  if (h.length < 3) return null;
  let best = null;
  for (let i = 0; i < h.length; i++) {
    const a = h[i], b = h[(i + 1) % h.length];
    let ux = b[0] - a[0], uy = b[1] - a[1]; const L = Math.hypot(ux, uy); if (!L) continue; ux /= L; uy /= L;
    let mnU = Infinity, mxU = -Infinity, mnV = Infinity, mxV = -Infinity;
    for (const p of h) { const pu = p[0] * ux + p[1] * uy, pv = -p[0] * uy + p[1] * ux; if (pu < mnU) mnU = pu; if (pu > mxU) mxU = pu; if (pv < mnV) mnV = pv; if (pv > mxV) mxV = pv; }
    const area = (mxU - mnU) * (mxV - mnV);
    if (!best || area < best.area) best = { area, ux, uy, mnU, mxU, mnV, mxV };
  }
  let { ux, uy } = best; const cu = (best.mnU + best.mxU) / 2, cv = (best.mnV + best.mxV) / 2;
  let w = best.mxU - best.mnU, hh = best.mxV - best.mnV;
  const c = [cu * ux - cv * uy, cu * uy + cv * ux];
  if (Math.abs(ux) < Math.abs(uy)) { [ux, uy] = [-uy, ux]; [w, hh] = [hh, w]; } // keep u the more horizontal axis
  if (ux < 0) { ux = -ux; uy = -uy; }
  return { c, u: [ux, uy], w, h: hh };
}

async function detect(img, det) {
  // DetResizeForTest (limit_type min, side 64, max 4000): dims rounded to multiples of 32.
  const W = Math.max(32, Math.round(img.w / 32) * 32), H = Math.max(32, Math.round(img.h / 32) * 32);
  const t = new Float32Array(3 * W * H);
  sampleAffine(img, [0, 0], [img.w / W, 0], [0, img.h / H], W, H, t, W, (v, c) => (v / 255 - MEAN[c]) / STD[c]);
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', t, [1, 3, H, W]) });
  const prob = out[det.outputNames[0]].data;
  // DBPostProcess: 8-connected regions of the bitmap -> min-area rect -> score inside it -> unclip -> scale.
  const seen = new Uint8Array(W * H), rects = [], stack = [];
  for (let i = 0; i < W * H; i++) {
    if (seen[i] || prob[i] <= DET.thresh) continue;
    const rowMin = new Map(), rowMax = new Map();
    stack.push(i); seen[i] = 1;
    while (stack.length) {
      const k = stack.pop(), x = k % W, y = (k - x) / W;
      if (!rowMin.has(y) || x < rowMin.get(y)) rowMin.set(y, x);
      if (!rowMax.has(y) || x > rowMax.get(y)) rowMax.set(y, x);
      for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
        const nx = x + ox, ny = y + oy;
        if ((!ox && !oy) || nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (seen[j] || prob[j] <= DET.thresh) continue;
        seen[j] = 1; stack.push(j);
      }
    }
    const pts = [];
    for (const [y, x] of rowMin) pts.push([x, y]);
    for (const [y, x] of rowMax) pts.push([x, y]);
    const r = minAreaRect(hull(pts));
    if (!r || Math.min(r.w, r.h) < DET.minSize) continue;
    // Score: mean probability inside the rotated rectangle.
    const [ux, uy] = r.u, hw = r.w / 2, hh = r.h / 2;
    const ex = Math.abs(ux) * hw + Math.abs(uy) * hh, ey = Math.abs(uy) * hw + Math.abs(ux) * hh;
    let sum = 0, n = 0;
    for (let yy = Math.max(0, Math.floor(r.c[1] - ey)); yy <= Math.min(H - 1, Math.ceil(r.c[1] + ey)); yy++) {
      for (let xx = Math.max(0, Math.floor(r.c[0] - ex)); xx <= Math.min(W - 1, Math.ceil(r.c[0] + ex)); xx++) {
        const dx = xx - r.c[0], dy = yy - r.c[1];
        if (Math.abs(dx * ux + dy * uy) <= hw + 0.5 && Math.abs(-dx * uy + dy * ux) <= hh + 0.5) { sum += prob[yy * W + xx]; n++; }
      }
    }
    if (!n || sum / n < DET.boxThresh) continue;
    const d = (r.w * r.h * DET.unclip) / (2 * (r.w + r.h));
    const w2 = r.w + 2 * d, h2 = r.h + 2 * d;
    if (Math.min(w2, h2) < DET.minSize + 2) continue;
    const sx = img.w / W, sy = img.h / H;
    rects.push({ c: [(r.c[0] + 0.5) * sx, (r.c[1] + 0.5) * sy], u: r.u, w: w2, h: h2, sx, sy });
  }
  return rects;
}

async function recognise(img, rects, rec) {
  const words = [];
  for (const r of rects) {
    // Rectangle corners in image coordinates (scale x and y separately, as PaddleOCR scales the box points).
    const [ux, uy] = r.u, hw = r.w / 2, hh = r.h / 2;
    const corner = (a, b) => [r.c[0] + (a * hw * ux - b * hh * uy) * r.sx, r.c[1] + (a * hw * uy + b * hh * ux) * r.sy];
    const tl = corner(-1, -1), tr = corner(1, -1), bl = corner(-1, 1);
    let cw = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]), ch = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]);
    let o = tl, du = [(tr[0] - tl[0]), (tr[1] - tl[1])], dv = [(bl[0] - tl[0]), (bl[1] - tl[1])];
    if (ch / cw >= 1.5) { // get_rotate_crop_image rotates tall crops 90° (counter-clockwise)
      o = tr;
      du = [bl[0] - tl[0], bl[1] - tl[1]]; dv = [tl[0] - tr[0], tl[1] - tr[1]];
      [cw, ch] = [ch, cw];
    }
    const nw = Math.max(1, Math.round(cw)), nh = Math.max(1, Math.round(ch));
    const L1 = Math.hypot(du[0], du[1]), L2 = Math.hypot(dv[0], dv[1]);
    const crop = warpCubic(img, o, [du[0] / L1 * (cw / nw), du[1] / L1 * (cw / nw)], [dv[0] / L2 * (ch / nh), dv[1] / L2 * (ch / nh)], nw, nh);
    const tw = Math.min(3200, Math.max(8, Math.ceil(REC.h * nw / nh)));
    const Wt = Math.max(REC.minW, tw);
    const t = new Float32Array(3 * REC.h * Wt);
    sampleAffine(crop, [0, 0], [nw / tw, 0], [0, nh / REC.h], tw, REC.h, t, Wt, (v) => (v / 255 - 0.5) / 0.5);
    const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', t, [1, 3, REC.h, Wt]) });
    const ot = out[rec.outputNames[0]], [, T, C] = ot.dims, p = ot.data;
    let text = '', last = -1, sum = 0, n = 0;
    for (let s = 0; s < T; s++) {
      let best = 0, bv = -Infinity;
      for (let c = 0; c < C; c++) { const v = p[s * C + c]; if (v > bv) { bv = v; best = c; } }
      if (best !== 0 && best !== last) { text += dict()[best - 1] ?? ''; sum += bv; n++; }
      last = best;
    }
    const score = n ? sum / n : 0;
    const cleaned = text.split(/\s+/).filter(Boolean).join(' ');
    const xs = [tl[0], tr[0], bl[0], tr[0] + bl[0] - tl[0]], ys = [tl[1], tr[1], bl[1], tr[1] + bl[1] - tl[1]];
    const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map((v) => Math.max(0, Math.round(v)));
    if (cleaned && score >= REC.scoreMin) words.push({ text: cleaned, score, box });
  }
  return words;
}

async function readRegion(img, box, det, rec) {
  const pad = (box[3] - box[1]);
  const x0 = Math.max(0, box[0] - pad * 0.6), y0 = Math.max(0, box[1] - pad * 0.35);
  const x1 = Math.min(img.w - 1, box[2] + pad * 0.3), y1 = Math.min(img.h - 1, box[3] + pad * 0.35);
  const k = 2; // enlarge, as Codex's retry did
  const crop = warpCubic(img, [x0, y0], [1 / k, 0], [0, 1 / k], Math.max(8, Math.round((x1 - x0) * k)), Math.max(8, Math.round((y1 - y0) * k)));
  const words = await recognise(crop, await detect(crop, det), rec);
  // The crop can catch the lines above and below; keep the one nearest its vertical centre.
  const mid = crop.h / 2;
  const lines = groupLineObjects(words).sort((a, b) => Math.abs((a.box[1] + a.box[3]) / 2 - mid) - Math.abs((b.box[1] + b.box[3]) / 2 - mid));
  return lines[0]?.text ?? '';
}

/** Turns raw pixels a quarter turn: clockwise (cw) or counter-clockwise. */
function rotate90(img, cw) {
  const { data, w, h, c } = img, out = Buffer.alloc(data.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const nx = cw ? h - 1 - y : y, ny = cw ? x : w - 1 - x;
    data.copy(out, (ny * h + nx) * c, (y * w + x) * c, (y * w + x + 1) * c);
  }
  return { data: out, w: h, h: w, c };
}

// Share of the found text (by area) in boxes standing upright: most of it means the sheet was photographed sideways.
function uprightShare(rects) {
  let up = 0, all = 0;
  for (const r of rects) {
    const a = r.w * r.h * r.sx * r.sy;
    all += a;
    const px = Math.hypot(r.u[0] * r.sx, r.u[1] * r.sy) * r.w, py = Math.hypot(r.u[1] * r.sx, r.u[0] * r.sy) * r.h;
    if (py / px >= 1.5) up += a;
  }
  return all ? up / all : 0;
}

// How well a set of words reads as a list: lines with a clear "N)" quantity first, then the mean confidence.
function listScore(words) {
  const lines = groupLineObjects(words);
  const clear = lines.filter((l) => parseQty(l.text)).length;
  const mean = words.length ? words.reduce((s, w) => s + w.score, 0) / words.length : 0;
  return clear + mean;
}

// Reads the strip between the list's left edge and a line's first word as one box, without detection: a tall "1)"
// that runs into the lines above and below is not boxed by the detector but still reads here.
async function readGap(img, x0, y0, x1, y1, rec) {
  const w = x1 - x0, h = y1 - y0;
  if (w < 4 || h < 4) return '';
  const words = await recognise(img, [{ c: [(x0 + x1) / 2, (y0 + y1) / 2], u: [1, 0], w, h, sx: 1, sy: 1 }], rec);
  return words[0]?.text ?? '';
}

/**
 * Reads a handwritten parts list. A sheet photographed sideways is turned upright first (both quarter turns are read
 * and the one that reads more like a list wins). The job line is the first line, or a later line with "#NNNN" when
 * the first has no job number (lines above it are left out). "N)" is a quantity; a line without one is read again
 * from an enlarged crop of its left edge; if that does not settle it, the migration's repairs may give a "likely"
 * quantity (highlighted for Mike), else the quantity is left empty and flagged. Lines that are not parts (other
 * scripts, unclear reads, bare dates) are left out and returned separately so Mike can put them back.
 * Returns { jobLine, jobNumber, items: [{ text, read, qty, qtyClear, qtyLikely?, retried, retryRead?, score, box }],
 * ignored: [{ text, why }], rotated, ms, size }.
 */
export async function readList(input) {
  const t0 = performance.now();
  const { det, rec } = await load();
  let img = await prepare(input);
  let rects = await detect(img, det);
  let words;
  let rotated = 0;
  if (uprightShare(rects) > 0.5) {
    const tries = [];
    for (const cw of [true, false]) {
      const turned = rotate90(img, cw);
      const r = await detect(turned, det);
      const w = await recognise(turned, r, rec);
      tries.push({ img: turned, words: w, score: listScore(w), deg: cw ? 90 : 270 });
    }
    const best = tries[0].score >= tries[1].score ? tries[0] : tries[1];
    ({ img, words } = best);
    rotated = best.deg;
  } else {
    words = await recognise(img, rects, rec);
  }
  const lines = groupLineObjects(words);
  const ignored = [];
  const found = findJobLine(lines.map((l) => l.text));
  let jobLine = null;
  if (found.index >= 0) {
    for (const l of lines.slice(0, found.index)) ignored.push({ text: l.text, why: 'above the job line' });
    jobLine = lines[found.index];
    lines.splice(0, found.index + 1);
  }
  const parts = [];
  for (const l of lines) {
    const why = junkReason(l.text, l.score);
    if (why) ignored.push({ text: l.text, why }); else parts.push(l);
  }
  // The list's left edge: where its quantities are written. A line whose first word starts well right of it may have
  // a quantity mark the detector missed (a "1)" closed up like a "D"), so its retry crop starts at this edge.
  const leftEdge = Math.min(...parts.map((l) => l.box[0]));
  const items = [];
  for (const l of parts) {
    const item = { text: l.text, read: l.text, qty: null, qtyClear: false, retried: false, score: +l.score.toFixed(3), box: l.box };
    let q = parseQty(l.text);
    if (!q) {
      item.retried = true;
      const first = l.words[0], h = first.box[3] - first.box[1];
      const x0 = first.box[0] - leftEdge > h * 0.8 ? leftEdge : first.box[0];
      const again = await readRegion(img, [x0, first.box[1], Math.min(first.box[2], first.box[0] + h * 4), first.box[3]], det, rec);
      item.retryRead = again;
      q = acceptRetry(l.text, again);
      if (!q) {
        const lr = acceptLikelyRetry(l.text, again);
        if (lr) { item.qty = lr.qty; item.qtyLikely = `${lr.why} (re-read)`; item.text = lr.rest; }
      }
    }
    if (q) { item.qty = q.qty; item.qtyClear = true; item.text = q.rest; }
    else if (!item.qtyLikely) {
      const lq = likelyQty(l.text);
      if (lq) { item.qty = lq.qty; item.qtyLikely = lq.why; item.text = lq.rest; }
    }
    // Last resort: the line starts well right of the list's edge and nothing gave a quantity, so read the gap.
    const first = l.words[0], h = first.box[3] - first.box[1];
    if (!q && !item.qtyLikely && first.box[0] - leftEdge > h * 0.8) {
      const gap = await readGap(img, Math.max(0, leftEdge - h * 0.6), first.box[1] - h * 0.25, first.box[0] - 2, first.box[3] + h * 0.25, rec);
      item.gapRead = gap;
      const g = gapQty(gap);
      if (g) { item.qty = g; item.qtyLikely = 'mark left of the line'; }
    }
    item.text = fixPartNumbers(item.text);
    items.push(item);
  }
  return { jobLine: jobLine?.text ?? null, jobNumber: jobNumberOf(jobLine?.text), items, ignored, rotated, ms: Math.round(performance.now() - t0), size: [img.w, img.h] };
}
