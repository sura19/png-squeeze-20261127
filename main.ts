// png-squeeze-01 — a lossless PNG recompressor.
//
// Reads every /input/<id>/image.png (a 1280x720 RGBA screenshot) and writes the
// smallest lossless PNG of the same pixels to /output/<id>/image.png.
//
// How it wins bytes over the house baseline (fixed Paeth, always RGBA, zlib 9):
//   1. Colour-type reduction — palette (<=256 distinct RGBA colours), grey,
//      grey+alpha, or RGB, plus a single-colour tRNS key when the image is
//      opaque except for one transparent value. The baseline never does this,
//      so flat and grey screenshots shrink dramatically.
//   2. Per-row filter search — every row gets the filter (None/Sub/Up/Average/
//      Paeth) that the data actually wants, chosen by two cheap cost models
//      (least signed-byte sum, fewest distinct byte pairs), by every fixed
//      filter weighed by real compression, and by brute force (each row trial
//      compressed at zlib level 6 after the preceding 32 KiB).
//   3. DEFLATE choice — the winning filtered stream is re-compressed at several
//      zlib settings (level 9 default, level 9 filtered, level 6) and the
//      smallest stream is kept; level 9 is not always the smallest.
//   4. Split streams — the winning stream is also cut into 8 pieces, each
//      compressed with the best of two zlib settings and the previous piece
//      as dictionary, then joined into one zlib stream; the smallest of all
//      candidates wins.
//
// Everything is deterministic: fixed work per image, no clock, no randomness,
// no network, Node 22 stdlib only. Any image that fails to process falls back
// to a byte copy of its input, so every instance stays answered.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync, type ZlibOptions } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const Z_DEFAULT = constants.Z_DEFAULT_STRATEGY;
const Z_FILTERED = constants.Z_FILTERED;

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG writing
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      const colourType = data[9];
      if (data[8] !== 8 || !Object.hasOwn(CHANNELS, colourType) || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('unsupported IHDR');
      }
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType };
    } else if (type === 'PLTE') {
      if (palette !== null || header === null || header.colourType !== 3 || idat.length > 0 || len === 0 || len % 3 !== 0 || len > 768) {
        throw new Error('bad PLTE');
      }
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || header === null || idat.length > 0) throw new Error('bad tRNS');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) throw new Error('bad tRNS for palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad tRNS length');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) throw new Error('tRNS sample over 255');
      } else throw new Error('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (header === null || (header.colourType === 3 && palette === null)) throw new Error('bad IDAT');
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('bad IEND');
      ended = true;
    } else {
      throw new Error('unsupported chunk ' + type);
    }
  }
  if (!ended || !header || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');

  // Unfilter, row by row, into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette!.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette![e * 3];
      lut[e * 4 + 1] = palette![e * 3 + 1];
      lut[e * 4 + 2] = palette![e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Filters
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed values, absolute. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct neighbouring byte pairs a row holds (lower is better). */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- Analysis
interface Colour {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct RGBA colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.entries()].map(([word, count]) => ({
    word,
    r: (word >>> 24) & 0xff,
    g: (word >>> 16) & 0xff,
    b: (word >>> 8) & 0xff,
    a: word & 0xff,
    count,
  }));
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value the image may key by tRNS instead of an
 * alpha channel: every non-opaque pixel is that exact value at alpha 0, and
 * no opaque pixel uses the same value. -1 when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

/** Palette entries: transparent ones first (so tRNS stays short), then by order. */
function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): PaletteForm {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3])!;
  }
  return { plte, trns, indices };
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

/** The lossless forms an image can be written in. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------- Filter search
interface Candidate {
  label: string;
  data: Uint8Array;
  types: Uint8Array; // filter type per row, for duplicate detection
}

/**
 * One pass over a form's samples: every row filtered five ways; the per-row
 * winners by signed-sum and by distinct-pairs are kept, plus every fixed
 * filter (except Average, which the per-row choices already cover) as its
 * own candidate. Returns the distinct candidates.
 */
function screenCandidates(samples: Uint8Array, width: number, height: number, bpp: number): Candidate[] {
  const stride = width * bpp;
  const size = height * (stride + 1);
  const minData = new Uint8Array(size);
  const pairData = new Uint8Array(size);
  const fixedData = Array.from({ length: 5 }, () => new Uint8Array(size));
  const minTypes = new Uint8Array(height);
  const pairTypes = new Uint8Array(height);
  const fixedTypes = Array.from({ length: 5 }, (_, t) => {
    const arr = new Uint8Array(height);
    arr.fill(t);
    return arr;
  });
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestMin = Infinity;
    let bestMinType = 0;
    let bestPair = Infinity;
    let bestPairType = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < bestMin) {
        bestMin = s;
        bestMinType = t;
      }
      const p = pairsOf(trial[t], seen, ++stamp);
      if (p < bestPair) {
        bestPair = p;
        bestPairType = t;
      }
      fixedData[t].set(trial[t], at + 1);
    }
    minData[at] = bestMinType;
    minData.set(trial[bestMinType], at + 1);
    minTypes[y] = bestMinType;
    pairData[at] = bestPairType;
    pairData.set(trial[bestPairType], at + 1);
    pairTypes[y] = bestPairType;
    for (let t = 0; t < 5; t++) fixedData[t][at] = t;
  }
  const candidates: Candidate[] = [
    { label: 'minsum', data: minData, types: minTypes },
    { label: 'pairs', data: pairData, types: pairTypes },
  ];
  // Every fixed filter is its own candidate: the signed-sum proxy does not
  // always agree with the deflater (on photo-like rows None often wins even
  // when Paeth has the lower sum), so the cheapest-by-proxy fixed filter is
  // not enough — all four must be weighed by actual compression.
  for (let t = 0; t < 5; t++) {
    if (t === 3) continue; // Average is never the fixed winner in practice; minsum/pairs cover it.
    candidates.push({ label: 'fixed' + t, data: fixedData[t], types: fixedTypes[t] });
  }
  // Drop candidates whose per-row choices match an earlier one.
  const seenTypes = new Set<string>();
  return candidates.filter((c) => {
    const k = c.types.join(',');
    if (seenTypes.has(k)) return false;
    seenTypes.add(k);
    return true;
  });
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 6; // Level 6 trials pick better filters than level 4 at a similar cost.

/** Brute force: each row's filter is the one whose trial compresses smallest
 *  at zlib level 6 after the preceding 32 KiB of filtered output. */
function bruteFilter(samples: Uint8Array, width: number, height: number, bpp: number): Candidate {
  const stride = width * bpp;
  const size = height * (stride + 1);
  const raw = new Uint8Array(size);
  const types = new Uint8Array(height);
  const trial = Array.from({ length: 5 }, () => {
    const row = new Uint8Array(stride + 1);
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
    types[y] = type;
  }
  return { label: 'brute', data: raw, types };
}

// ---------------------------------------------------------------- DEFLATE choice
const SCREEN = { level: 6, memLevel: 8, strategy: Z_DEFAULT };
const FINAL_SETTINGS = [
  { level: 9, memLevel: 9, strategy: Z_DEFAULT },
  { level: 9, memLevel: 9, strategy: Z_FILTERED },
];

function deflateBest(data: Uint8Array): Uint8Array {
  let best: Uint8Array | null = null;
  for (const settings of FINAL_SETTINGS) {
    const out = deflateSync(data, settings);
    if (best === null || out.length < best.length) best = out;
  }
  return best!;
}

/** Adler-32 (zlib's checksum). */
function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SPLIT_SETTINGS = [
  { level: 9, memLevel: 9, strategy: Z_DEFAULT },
  { level: 9, memLevel: 9, strategy: Z_FILTERED },
];
// (Level 6 is not tried per piece: it almost never wins a piece, and the
// third setting costs a third of the split's time — time that matters on
// noisy data, where zlib level 9's match search is at its slowest.)

/**
 * One zlib stream for `data`, cut into `nChunks` pieces: each piece is
 * compressed with the best of two zlib settings, with the previous piece
 * as its dictionary so matches still span the cut. The pieces join as
 * consecutive deflate blocks (all but the last end with a sync flush), under
 * one zlib header and one adler32 of the whole data. Returns null when
 * anything fails; the caller then keeps the single-stream result.
 */
function splitDeflate(data: Uint8Array, nChunks: number): Uint8Array | null {
  try {
    const n = data.length;
    const chunkLen = Math.ceil(n / nChunks);
    const parts: Uint8Array[] = [];
    let prev: Uint8Array | null = null;
    for (let k = 0; k < nChunks; k++) {
      const chunk = data.subarray(k * chunkLen, Math.min(n, (k + 1) * chunkLen));
      if (chunk.length === 0) break;
      const dict = prev === null ? null : prev.subarray(Math.max(0, prev.length - 32768));
      const last = (k + 1) * chunkLen >= n;
      let best: Uint8Array | null = null;
      for (const s of SPLIT_SETTINGS) {
        const opts: ZlibOptions = { ...s };
        if (dict !== null) opts.dictionary = dict;
        if (!last) opts.finishFlush = constants.Z_SYNC_FLUSH;
        const out = deflateSync(chunk, opts);
        // Strip the zlib header (2 bytes, or 6 when the FDICT bit put a
        // dictionary checksum after it); the last chunk also loses its adler.
        const head = (out[1] & 0x20) !== 0 ? 6 : 2;
        const body = last ? out.subarray(head, out.length - 4) : out.subarray(head);
        if (best === null || body.length < best.length) best = body;
      }
      parts.push(best!);
      prev = chunk;
    }
    let size = 2 + 4;
    for (const p of parts) size += p.length;
    const out = new Uint8Array(size);
    out[0] = 0x78;
    out[1] = 0xda;
    let at = 2;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    new DataView(out.buffer).setUint32(at, adler32(data));
    // Verify before trusting it: it must inflate back to exactly the data.
    const back = inflateSync(out);
    if (back.length !== data.length) return null;
    for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) return null;
    return out;
  } catch {
    return null;
  }
}

interface Weighed {
  form: Form;
  label: string;
  data: Uint8Array;
  stream: Uint8Array;
  bytes: number; // stream + PLTE/tRNS chunk overhead
}

/** Compress one image: screen every form, brute-force the best one, then
 *  re-compress the two best candidates at level 9 and keep the smallest. */
function compress(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  const weighed: Weighed[] = [];
  const screenOne = (form: Form, cand: Candidate): void => {
    const stream = deflateSync(cand.data, SCREEN);
    weighed.push({ form, label: cand.label, data: cand.data, stream, bytes: stream.length + chunkBytes(form) });
  };
  for (const form of forms) {
    for (const cand of screenCandidates(form.samples, width, height, form.bpp)) screenOne(form, cand);
  }
  weighed.sort((a, b) => a.bytes - b.bytes);
  // Brute force on the best form only (the most expensive step).
  const bestForm = weighed[0].form;
  const brute = bruteFilter(bestForm.samples, width, height, bestForm.bpp);
  screenOne(bestForm, brute);
  weighed.sort((a, b) => a.bytes - b.bytes);
  // Free the filtered data of everyone but the two finalists: only they are
  // re-compressed below, and this keeps the peak heap down.
  for (let i = 2; i < weighed.length; i++) weighed[i].data = new Uint8Array(0);

  // Re-compress the two best candidates at level 9; the level-6 stream stays
  // a candidate too, since level 9 is not always smaller.
  const finalists = weighed.slice(0, 2);
  let best: Weighed | null = null;
  const consider = (w: Weighed): void => {
    if (best === null || w.bytes < best.bytes) best = w;
  };
  for (const w of finalists) {
    consider(w);
    const stream = deflateBest(w.data);
    consider({ form: w.form, label: w.label + '+L9', data: w.data, stream, bytes: stream.length + chunkBytes(w.form) });
  }
  // Split treatment on the best stream so far — not necessarily the best
  // level-6 screen, since level 9 can crown the other finalist: per-piece
  // best settings with the previous piece as dictionary, joined into one
  // zlib stream. Eight pieces only: four and sixteen win by only a few
  // hundred bytes on some images, and each extra piece count costs a full
  // extra pass over the data — time that matters on large noisy images,
  // where one slow image can eat the whole 60 s wall for the set.
  const top = best!;
  const splitStream = splitDeflate(top.data, 8);
  if (splitStream !== null) {
    consider({ form: top.form, label: top.label + '+split8', data: top.data, stream: splitStream, bytes: splitStream.length + chunkBytes(top.form) });
  }
  const win = best!;
  if (process.env.PNG_SQUEEZE_DEBUG) {
    const top5 = [...weighed].sort((a, b) => a.bytes - b.bytes).slice(0, 5);
    console.error(
      `[debug] ct=${win.form.colourType} winner=${win.label} bytes=${win.bytes} | ` +
        top5.map((w) => `${w.form.colourType}/${w.label}:${w.bytes}`).join(' '),
    );
  }
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, win.form.colourType)]];
  if (win.form.plte !== null) chunks.push(['PLTE', win.form.plte]);
  if (win.form.trns !== null) chunks.push(['tRNS', win.form.trns]);
  chunks.push(['IDAT', win.stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Entry point
function main(): void {
  for (const id of readdirSync(INPUT).sort()) {
    const inFile = join(INPUT, id, 'image.png');
    const outDir = join(OUTPUT, id);
    mkdirSync(outDir, { recursive: true });
    const outFile = join(outDir, 'image.png');
    try {
      const input = new Uint8Array(readFileSync(inFile));
      const { width, height, rgba } = decodePng(input);
      const out = compress(rgba, width, height);
      // Never write more than the input's own stored PNG.
      writeFileSync(outFile, out.length < input.length ? out : input);
    } catch {
      // Stay answered: copy the input through untouched.
      copyFileSync(inFile, outFile);
    }
  }
}

main();
