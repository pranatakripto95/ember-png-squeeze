// Ember PNG Squeeze — lossless PNG re-encoder for make.fun png-squeeze-01.
// Reads /input/<id>/image.png (1280x720 RGBA screenshots), writes the same
// pixels back as the smallest PNG it can find within a fixed amount of work:
// palette / grey / grey+alpha / RGB / RGBA forms, a tRNS key when the image
// has a single fully-transparent value, per-row filter choice (fixed,
// minimum-sum, fewest-distinct-pairs, and per-row brute force weighed by
// zlib), screened at zlib level 6 and finally re-compressed with an
// optimal-parsing DEFLATE encoder of its own (block-local, zopfli-style),
// falling back per image to the best of several zlib level-9 settings when
// that is smaller. Pure Node builtins, deterministic: no clock, no
// environment, no randomness. Node 22, erasable syntax only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;

// ---------- CRC-32 / chunk writing ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let size = sig.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(sig, 0);
  let at = sig.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoding (to RGBA) ----------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  if (bytes.length < 8 || sig.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG');
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unsupported chunk ' + type);
  }
  if (!ended || idat.length === 0) throw new Error('truncated PNG');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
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
    if (palette === null) throw new Error('palette PNG without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- PNG filtering ----------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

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

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- image analysis ----------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { r: b[0], g: b[1], b: b[2], a: b[3], word: c, count: counts.get(c) as number };
  });
  return { opaque, grey, colours };
}

// The one fully-transparent value the image may key by tRNS: every
// non-opaque pixel is that exact value at alpha 0, and no opaque pixel
// shares the value. Null when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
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

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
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
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
  };
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------- own DEFLATE encoder (optimal parsing, zopfli-style) ----------
// The final squeeze: zlib's greedy parser leaves bytes on the table, so the
// winning filtered data is re-compressed by an optimal parser. Per 120 KB
// block it first collects the Pareto frontier of match options at every
// position (hash chains of 3- and 4-byte sequences, most-recent first, with
// a scan-end pre-check and an early break), then runs a shortest-path DP
// over those options with that block's own Huffman lengths, iterating a
// few times and keeping the best iteration. Everything is integer
// arithmetic, so the result is byte-identical on every run.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCode(len: number): number {
  let c = 0;
  for (let i = 0; i < 29; i++) if (LEN_BASE[i] <= len) c = i;
  else break;
  if (len === 258) c = 28;
  return c;
}

function distCode(dist: number): number {
  let c = 0;
  for (let i = 0; i < 30; i++) if (DIST_BASE[i] <= dist) c = i;
  else break;
  return c;
}

const FIXED_LIT = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

interface HuffNode {
  f: number;
  minSym: number;
  sym: number;
  left: HuffNode | null;
  right: HuffNode | null;
}

function huffmanLengths(freq: Uint32Array): Uint8Array {
  const n = freq.length;
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  const lens = new Uint8Array(n);
  if (used.length === 0) return lens;
  if (used.length === 1) {
    lens[used[0]] = 1;
    return lens;
  }
  let nodes: HuffNode[] = used.map((s) => ({ f: freq[s], minSym: s, sym: s, left: null, right: null }));
  const cmp = (a: HuffNode, b: HuffNode) => a.f - b.f || a.minSym - b.minSym;
  while (nodes.length > 1) {
    nodes.sort(cmp);
    const a = nodes.shift() as HuffNode;
    const b = nodes.shift() as HuffNode;
    nodes.push({ f: a.f + b.f, minSym: Math.min(a.minSym, b.minSym), sym: -1, left: a, right: b });
  }
  const walk = (node: HuffNode, depth: number): void => {
    if (node.sym >= 0) {
      lens[node.sym] = depth;
      return;
    }
    walk(node.left as HuffNode, depth + 1);
    walk(node.right as HuffNode, depth + 1);
  };
  walk(nodes[0], 0);
  return lens;
}

// Length-limited Huffman lengths: plain Huffman, clamped to maxLen, then
// the Kraft sum repaired in units of 2^-maxLen (lengthen the least
// frequent symbols while over-subscribed, shorten the longest while
// under-subscribed), so the result is always a valid prefix code.
function lengthLimitedLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  const out = new Uint8Array(n);
  if (used.length === 0) {
    out[0] = 1;
    if (n > 1) out[1] = 1;
    return out;
  }
  if (used.length === 1) {
    out[used[0]] = 1;
    for (let i = 0; i < n; i++) if (i !== used[0]) {
      out[i] = 1;
      break;
    }
    return out;
  }
  const lens = huffmanLengths(freq);
  for (const s of used) lens[s] = Math.min(lens[s], maxLen);
  const TARGET = 1 << maxLen;
  let kraft = 0;
  for (const s of used) kraft += 1 << (maxLen - lens[s]);
  const byFreqAsc = used.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  while (kraft > TARGET) {
    let done = false;
    for (const s of byFreqAsc) {
      if (lens[s] < maxLen) {
        kraft -= 1 << (maxLen - lens[s] - 1);
        lens[s]++;
        done = true;
        break;
      }
    }
    if (!done) throw new Error('cannot fix over-subscribed code');
  }
  while (kraft < TARGET) {
    const gap = TARGET - kraft;
    let best = -1;
    for (const s of used) if (lens[s] > 1 && (1 << (maxLen - lens[s])) <= gap) {
      if (best < 0 || lens[s] > lens[best]) best = s;
    }
    if (best < 0) throw new Error('cannot fill Kraft gap ' + gap);
    kraft += 1 << (maxLen - lens[best]);
    lens[best]--;
  }
  for (const s of used) out[s] = lens[s];
  return out;
}

function canonicalCodes(lens: Uint8Array): { codes: Uint32Array; maxLen: number } {
  const maxLen = Math.max(0, ...lens);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lens) if (l) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    if (lens[i]) codes[i] = nextCode[lens[i]]++;
  }
  return { codes, maxLen };
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  bytes: number[];
  acc: number;
  nbits: number;
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(code: number, len: number): void {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeReversed(code: number, len: number): void {
    this.write(reverseBits(code, len), len);
  }
  align(): void {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  toBytes(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
  get bitLength(): number {
    return this.bytes.length * 8 + this.nbits;
  }
}

interface Token {
  lit?: number;
  len?: number;
  dist?: number;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function encodeBlockDynamic(bw: BitWriter, tokens: Token[], isFinal: boolean, litLen: Uint8Array, distLen: Uint8Array): void {
  const { codes: litCodes } = canonicalCodes(litLen);
  const { codes: distCodes } = canonicalCodes(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit));
  all.set(distLen.subarray(0, hdist), hlit);
  const clSeq: [number, number][] = [];
  {
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const take = Math.min(r, 138);
          clSeq.push([18, take - 11]);
          r -= take;
        }
        if (r >= 3) {
          clSeq.push([17, r - 3]);
          r = 0;
        }
        while (r > 0) {
          clSeq.push([0, 0]);
          r--;
        }
      } else {
        clSeq.push([v, 0]);
        let r = run - 1;
        while (r >= 3) {
          const take = Math.min(r, 6);
          clSeq.push([16, take - 3]);
          r -= take;
        }
        while (r > 0) {
          clSeq.push([v, 0]);
          r--;
        }
      }
      i += run;
    }
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of clSeq) clFreq[s]++;
  const clLen = lengthLimitedLengths(clFreq, 7);
  const { codes: clCodes } = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
  for (const [s, ex] of clSeq) {
    bw.writeReversed(clCodes[s], clLen[s]);
    if (s === 16) bw.write(ex, 2);
    else if (s === 17) bw.write(ex, 3);
    else if (s === 18) bw.write(ex, 7);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) {
      bw.writeReversed(litCodes[t.lit], litLen[t.lit]);
    } else {
      const lc = lenCode(t.len as number);
      bw.writeReversed(litCodes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc]) bw.write((t.len as number) - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(t.dist as number);
      bw.writeReversed(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) bw.write((t.dist as number) - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.writeReversed(litCodes[256], litLen[256]);
}

function encodeBlockFixed(bw: BitWriter, tokens: Token[], isFinal: boolean): void {
  const { codes: litCodes } = canonicalCodes(FIXED_LIT);
  const { codes: distCodes } = canonicalCodes(FIXED_DIST);
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(1, 2);
  for (const t of tokens) {
    if (t.lit !== undefined) {
      bw.writeReversed(litCodes[t.lit], FIXED_LIT[t.lit]);
    } else {
      const lc = lenCode(t.len as number);
      bw.writeReversed(litCodes[257 + lc], FIXED_LIT[257 + lc]);
      if (LEN_EXTRA[lc]) bw.write((t.len as number) - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(t.dist as number);
      bw.writeReversed(distCodes[dc], FIXED_DIST[dc]);
      if (DIST_EXTRA[dc]) bw.write((t.dist as number) - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.writeReversed(litCodes[256], FIXED_LIT[256]);
}

function tokenFreqs(tokens: Token[]): { lf: Uint32Array; df: Uint32Array } {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(30);
  for (const t of tokens) {
    if (t.lit !== undefined) lf[t.lit]++;
    else {
      lf[257 + lenCode(t.len as number)]++;
      df[distCode(t.dist as number)]++;
    }
  }
  lf[256] = 1;
  return { lf, df };
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const LEN_CODE_OF = new Uint8Array(259);
for (let l = 3; l <= 258; l++) LEN_CODE_OF[l] = lenCode(l);
const DIST_CODE_OF = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_CODE_OF[d] = distCode(d);

function costTables(litLen: Uint8Array, distLen: Uint8Array): { litCost: Uint8Array; costLen: Int32Array; costDist: Int32Array } {
  const litCost = new Uint8Array(256);
  for (let s = 0; s < 256; s++) litCost[s] = Math.max(1, litLen[s]);
  const costLen = new Int32Array(259);
  for (let l = 3; l <= 258; l++) {
    const lc = LEN_CODE_OF[l];
    costLen[l] = litLen[257 + lc] + LEN_EXTRA[lc];
  }
  const costDist = new Int32Array(32769);
  for (let dist = 1; dist <= 32768; dist++) {
    const dc = DIST_CODE_OF[dist];
    costDist[dist] = distLen[dc] + DIST_EXTRA[dc];
  }
  return { litCost, costLen, costDist };
}

class Finder {
  d: Uint8Array;
  n: number;
  maxChain: number;
  cap: number;
  earlyBreak: boolean;
  head3: Int32Array;
  prev3: Int32Array;
  head4: Int32Array;
  prev4: Int32Array;
  run: Uint16Array;
  kbuf: Int32Array;
  constructor(data: Uint8Array, maxChain: number, cap: number, earlyBreak = true) {
    this.d = data;
    this.n = data.length;
    this.maxChain = maxChain;
    this.cap = cap;
    this.earlyBreak = earlyBreak;
    this.head3 = new Int32Array(1 << 15).fill(-1);
    this.prev3 = new Int32Array(this.n).fill(-1);
    this.head4 = new Int32Array(1 << 18).fill(-1);
    this.prev4 = new Int32Array(this.n).fill(-1);
    this.run = new Uint16Array(this.n + 1);
    for (let i = this.n - 1; i >= 0; i--) {
      this.run[i] = data[i] === data[i + 1] ? Math.min(258, this.run[i + 1] + 1) : 1;
    }
    this.kbuf = new Int32Array(64);
  }
  hash3(i: number): number {
    const d = this.d;
    return (Math.imul(((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]), 2654435761) >>> 17);
  }
  hash4(i: number): number {
    const d = this.d;
    return (Math.imul((((d[i] << 24) ^ (d[i + 1] << 16) ^ (d[i + 2] << 8) ^ d[i + 3]) >>> 0), 2654435761) >>> 14);
  }
  insert(i: number): void {
    const d = this.d;
    const n = this.n;
    if (i + 3 <= n) {
      const h = this.hash3(i);
      this.prev3[i] = this.head3[h];
      this.head3[h] = i;
    }
    if (i + 4 <= n) {
      const h = this.hash4(i);
      this.prev4[i] = this.head4[h];
      this.head4[h] = i;
    }
  }
  // Pareto frontier of match options at position i (options must end by
  // blockEnd). Returns the count; packed options are written to kbuf.
  // Each hash chain is walked most-recent-first (distance ascending), so
  // within one chain a candidate is on the frontier iff its length exceeds
  // every length seen so far in that chain — no sort needed. The chains'
  // frontiers are then merged in distance order.
  optionsAt(i: number, blockEnd: number): number {
    const d = this.d;
    const n = this.n;
    const maxLen = Math.min(258, blockEnd - i);
    const limit = Math.max(0, i - 32768);
    const fronts: number[][] = [];
    let bestLenSoFar = 0;
    // Distance-1 run option first (smallest distance). A run merely
    // starting at i is NOT a match: it needs data[i] == data[i-1].
    if (i >= 1 && d[i] === d[i - 1] && this.run[i] >= 3) {
      const len = Math.min(this.run[i], maxLen);
      if (len >= 3) {
        fronts.push([(len << 16) | 1]);
        bestLenSoFar = len;
      }
    }
    // 4-byte chain.
    if (maxLen >= 3 && i + 4 <= n) {
      const f4: number[] = [];
      let f4Best = 0;
      {
        let bestLen = 0;
        let bestDist = 0;
        let lastKeptLen = 0;
        let cur = this.head4[this.hash4(i)];
        let t = 0;
        while (cur >= limit && t < this.maxChain) {
          t++;
          const dist = i - cur;
          if (bestLen > 0 && bestLen < maxLen) {
            if (d[cur + bestLen] !== d[i + bestLen]) {
              if (dist < bestDist) {
                let len = 0;
                while (len < bestLen && d[cur + len] === d[i + len]) len++;
                if (len >= 3 && len > lastKeptLen) {
                  f4.push((len << 16) | dist);
                  lastKeptLen = len;
                }
              }
              cur = this.prev4[cur];
              continue;
            }
          }
          let len = 0;
          while (len < maxLen && d[cur + len] === d[i + len]) len++;
          if (len >= 3) {
            if (len > bestLen) {
              bestLen = len;
              bestDist = dist;
            }
            if (len > lastKeptLen) {
              f4.push((len << 16) | dist);
              lastKeptLen = len;
            }
          }
          if (bestLen === maxLen) break;
          if (this.earlyBreak && bestLen >= 64 && bestDist <= 512) break;
          cur = this.prev4[cur];
        }
        f4Best = bestLen;
      }
      if (f4Best > bestLenSoFar) bestLenSoFar = f4Best;
      if (f4.length) fronts.push(f4);
    }
    // 3-byte chain, only as a fallback when no match of length >= 4 was
    // found yet: walking it at every position costs ~30% of options time
    // for no measurable size gain.
    if (bestLenSoFar < 4 && maxLen >= 3 && i + 3 <= n) {
      const f3: number[] = [];
      let bestLen = 0;
      let bestDist = 0;
      let lastKeptLen = 0;
      let cur = this.head3[this.hash3(i)];
      let t = 0;
      while (cur >= limit && t < 32) {
        t++;
        const dist = i - cur;
        if (bestLen > 0 && bestLen < maxLen) {
          if (d[cur + bestLen] !== d[i + bestLen]) {
            if (dist < bestDist) {
              let len = 0;
              while (len < bestLen && d[cur + len] === d[i + len]) len++;
              if (len >= 3 && len > lastKeptLen) {
                f3.push((len << 16) | dist);
                lastKeptLen = len;
              }
            }
            cur = this.prev3[cur];
            continue;
          }
        }
        let len = 0;
        while (len < maxLen && d[cur + len] === d[i + len]) len++;
        if (len >= 3) {
          if (len > bestLen) {
            bestLen = len;
            bestDist = dist;
          }
          if (len > lastKeptLen) {
            f3.push((len << 16) | dist);
            lastKeptLen = len;
          }
        }
        if (bestLen === maxLen) break;
        cur = this.prev3[cur];
      }
      if (f3.length) fronts.push(f3);
    }
    if (fronts.length === 0) return 0;
    // Merge the per-chain frontiers (each sorted by dist asc, len asc)
    // into one frontier: scan in dist order, keep len > max len so far.
    const idx = new Array(fronts.length).fill(0);
    const kept = this.kbuf;
    let nk = 0;
    let maxLenSoFar = 0;
    for (;;) {
      let bestF = -1;
      let bestDist = Infinity;
      for (let f = 0; f < fronts.length; f++) {
        if (idx[f] < fronts[f].length) {
          const dist = fronts[f][idx[f]] & 0xffff;
          if (dist < bestDist) {
            bestDist = dist;
            bestF = f;
          }
        }
      }
      if (bestF < 0) break;
      const packed = fronts[bestF][idx[bestF]++];
      const len = packed >>> 16;
      if (len > maxLenSoFar) {
        kept[nk++] = packed;
        maxLenSoFar = len;
      }
    }
    return nk;
  }
}

// Option table for block [b0, b1): packed (len<<16)|dist in a flat
// m x cap array, plus per-position counts. Inserts every position of the
// block into the finder as it goes, so later blocks can match into it.
function optionsForBlock(finder: Finder, b0: number, b1: number): { tab: Int32Array; cnt: Uint8Array; cap: number } {
  const m = b1 - b0;
  const cap = finder.cap;
  const tab = new Int32Array(m * cap);
  const cnt = new Uint8Array(m);
  for (let i = 0; i < m; i++) {
    const gi = b0 + i;
    const nk = finder.optionsAt(gi, b1);
    let take = nk;
    if (nk > cap) {
      const sel = new Int32Array(cap);
      sel[0] = finder.kbuf[0];
      sel[cap - 1] = finder.kbuf[nk - 1];
      for (let k = 1; k < cap - 1; k++) sel[k] = finder.kbuf[Math.round((k * (nk - 1)) / (cap - 1))];
      for (let k = 0; k < cap; k++) tab[i * cap + k] = sel[k];
      take = cap;
    } else {
      for (let k = 0; k < nk; k++) tab[i * cap + k] = finder.kbuf[k];
    }
    cnt[i] = take;
    finder.insert(gi);
  }
  return { tab, cnt, cap };
}

function dpBlock(data: Uint8Array, b0: number, b1: number, optTab: Int32Array, optCnt: Uint8Array, cap: number, litLen: Uint8Array, distLen: Uint8Array): { tokens: Token[]; tokPos: number[]; totalCost: number } {
  const m = b1 - b0;
  const { litCost, costLen, costDist } = costTables(litLen, distLen);
  const INF = 1 << 30;
  const cost = new Int32Array(m + 1).fill(INF);
  const choiceLen = new Uint16Array(m + 1);
  const choiceDist = new Uint16Array(m + 1);
  const choicePrev = new Int32Array(m + 1);
  cost[0] = 0;
  for (let i = 0; i < m; i++) {
    const base = cost[i];
    const gi = b0 + i;
    const nc = base + litCost[data[gi]];
    if (nc < cost[i + 1]) {
      cost[i + 1] = nc;
      choiceLen[i + 1] = 0;
      choicePrev[i + 1] = i;
    }
    const row = i * cap;
    const nOpt = optCnt[i];
    for (let k = 0; k < nOpt; k++) {
      const packed = optTab[row + k];
      const len = packed >>> 16;
      const dist = packed & 0xffff;
      if (len < 3) continue;
      const j = i + len;
      const nc2 = base + costLen[len] + costDist[dist];
      if (nc2 < cost[j]) {
        cost[j] = nc2;
        choiceLen[j] = len;
        choiceDist[j] = dist;
        choicePrev[j] = i;
      }
    }
  }
  const tokens: Token[] = [];
  const tokPos: number[] = [];
  let j = m;
  while (j > 0) {
    const prev = choicePrev[j];
    const len = choiceLen[j];
    if (len === 0) {
      tokens.push({ lit: data[b0 + prev] });
      tokPos.push(b0 + prev);
    } else {
      tokens.push({ len, dist: choiceDist[j] });
      tokPos.push(b0 + prev);
    }
    j = prev;
  }
  tokens.reverse();
  tokPos.reverse();
  return { tokens, tokPos, totalCost: cost[m] };
}

// Estimated bit cost of encoding tokens with the given lengths (token
// codes only, excluding the dynamic header, which is nearly constant
// across iterations of the same block). Used to keep the best iteration.
function tokenBits(tokens: Token[], litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = litLen[256];
  for (const t of tokens) {
    if (t.lit !== undefined) bits += litLen[t.lit];
    else {
      const lc = LEN_CODE_OF[t.len as number];
      bits += litLen[257 + lc] + LEN_EXTRA[lc];
      const dc = DIST_CODE_OF[t.dist as number];
      bits += distLen[dc] + DIST_EXTRA[dc];
    }
  }
  return bits;
}

interface DpOptions {
  blockBytes?: number;
  maxChain?: number;
  iterations?: number;
  cap?: number;
  earlyBreak?: boolean;
  keepBest?: boolean;
}

function dp2Deflate(data: Uint8Array, opts: DpOptions = {}): Uint8Array {
  const blockBytes = opts.blockBytes ?? 120000;
  const maxChain = opts.maxChain ?? 256;
  const iterations = opts.iterations ?? 3;
  const cap = opts.cap ?? 4;
  const earlyBreak = opts.earlyBreak ?? true;
  const keepBest = opts.keepBest ?? false;
  const finder = new Finder(data, maxChain, cap, earlyBreak);
  const bw = new BitWriter();
  const n = data.length;
  for (let b0 = 0; b0 < n; b0 += blockBytes) {
    const b1 = Math.min(n, b0 + blockBytes);
    const isFinal = b1 === n;
    const { tab, cnt } = optionsForBlock(finder, b0, b1);
    let litLen = FIXED_LIT;
    let distLen = FIXED_DIST;
    let best: { tokens: Token[]; litLen: Uint8Array; distLen: Uint8Array; bits: number } | null = null;
    for (let it = 0; it < iterations; it++) {
      const parsed = dpBlock(data, b0, b1, tab, cnt, cap, litLen, distLen);
      const { lf, df } = tokenFreqs(parsed.tokens);
      const ll = lengthLimitedLengths(lf, 15);
      const dl = lengthLimitedLengths(df, 15);
      if (keepBest) {
        const bits = tokenBits(parsed.tokens, ll, dl);
        if (!best || bits < best.bits) best = { tokens: parsed.tokens, litLen: ll, distLen: dl, bits };
      }
      litLen = ll;
      distLen = dl;
      if (!keepBest && it === iterations - 1) best = { tokens: parsed.tokens, litLen: ll, distLen: dl, bits: 0 };
    }
    const bt = (best as { tokens: Token[]; litLen: Uint8Array; distLen: Uint8Array }).tokens;
    const ll = (best as { litLen: Uint8Array }).litLen;
    const dl = (best as { distLen: Uint8Array }).distLen;
    const bwDyn = new BitWriter();
    encodeBlockDynamic(bwDyn, bt, isFinal, ll, dl);
    const bwFix = new BitWriter();
    encodeBlockFixed(bwFix, bt, isFinal);
    if (bwDyn.bitLength <= bwFix.bitLength) encodeBlockDynamic(bw, bt, isFinal, ll, dl);
    else encodeBlockFixed(bw, bt, isFinal);
  }
  bw.align();
  const body = bw.toBytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// ---------- encode one image ----------

function encode(rgba: Uint8Array, width: number, height: number): Uint8Array {
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  if (best === null) throw new Error('no form');
  // Re-compress the winner: the own optimal-parsing DEFLATE encoder first,
  // and the best of several zlib level-9 settings as the per-image
  // fallback — whichever stream is smaller wins. The DP stream is only
  // trusted after it inflates back to exactly the filtered data.
  const configs = [
    { level: 9, memLevel: 8, strategy: 0 },
    { level: 9, memLevel: 9, strategy: 0 },
    { level: 9, memLevel: 9, strategy: 1 },
    { level: 9, memLevel: 8, strategy: 1 },
  ];
  let idat: Uint8Array = deflateSync(best.data, configs[0]);
  for (let i = 1; i < configs.length; i++) {
    const z = deflateSync(best.data, configs[i]);
    if (z.length < idat.length) idat = z;
  }
  const dp = dp2Deflate(best.data, { maxChain: 512, iterations: 4, blockBytes: 120000, cap: 4, earlyBreak: true, keepBest: true });
  if (dp.length < idat.length) {
    try {
      const back = inflateSync(dp);
      let same = back.length === best.data.length;
      if (same) {
        for (let i = 0; i < best.data.length; i++) {
          if (back[i] !== best.data[i]) {
            same = false;
            break;
          }
        }
      }
      if (same) idat = dp;
    } catch {
      // Keep the zlib stream.
    }
  }
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main ----------

// A stored PNG of the image (colour type 6, every row unfiltered), used only
// as a fallback when the compressed encoding fails its own round-trip check:
// a valid, exact answer at stored size is worth far more than a broken one.
function storedPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  // zlib stream in stored blocks: header 0x78 0x01, then blocks, then Adler-32.
  let adlerA = 1;
  let adlerB = 0;
  for (let i = 0; i < raw.length; ) {
    const end = Math.min(raw.length, i + 5552);
    for (; i < end; i++) {
      adlerA += raw[i];
      adlerB += adlerA;
    }
    adlerA %= 65521;
    adlerB %= 65521;
  }
  const adler = ((adlerB << 16) | adlerA) >>> 0;
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const zlib = new Uint8Array(2 + raw.length + 5 * blocks + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  let at = 2;
  for (let k = 0; k < blocks; k++) {
    const from = k * 65535;
    const len = Math.min(65535, raw.length - from);
    zlib[at] = k === blocks - 1 ? 1 : 0;
    zlib[at + 1] = len & 0xff;
    zlib[at + 2] = len >>> 8;
    zlib[at + 3] = ~len & 0xff;
    zlib[at + 4] = (~len >>> 8) & 0xff;
    zlib.set(raw.subarray(from, from + len), at + 5);
    at += 5 + len;
  }
  new DataView(zlib.buffer).setUint32(at, adler);
  return pngOf([
    ['IHDR', ihdrOf(width, height, 6)],
    ['IDAT', zlib],
    ['IEND', new Uint8Array(0)],
  ]);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(id + ': unexpected size');
  let out = encode(image.rgba, image.width, image.height);
  // Self-check: the answer must decode back to exactly these pixels. If it
  // ever does not (an encoder bug on an unseen image), fall back to the
  // stored PNG for this instance instead of risking the whole run.
  let ok = false;
  try {
    const back = decodePng(out);
    ok = back.width === W && back.height === H && back.rgba.length === image.rgba.length;
    if (ok) {
      for (let i = 0; i < image.rgba.length; i++) {
        if (back.rgba[i] !== image.rgba[i]) {
          ok = false;
          break;
        }
      }
    }
  } catch {
    ok = false;
  }
  if (!ok || out.length > 4194304) out = storedPng(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
