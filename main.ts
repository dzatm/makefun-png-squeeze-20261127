// png-squeeze entry: re-encode each 1280x720 screenshot as the smallest lossless PNG we can
// produce with Node's built-ins inside the wall budget. For every instance we decode the stored
// RGBA PNG, look at what the image actually holds (opaque? grey? at most 256 colours? one
// transparent key colour?), build the candidate PNG forms that hold it exactly (palette in two
// orders, grey, grey+alpha, RGB, RGBA, each with a tRNS key where one applies), screen the
// filter strategies for each form with zlib (fixed filters, two per-row heuristics, and brute
// force where per-row choice matters), compress the winner with an optimal-parse deflate, and
// write the smallest result. Everything is a pure function of the input bytes: no clock, no
// randomness, fixed candidate order, first wins ties.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ---------------- CRC-32 (PNG's) ---------------- */
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ---------------- PNG decode (to RGBA) ---------------- */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    if (f === 0) {
      out.set(raw.subarray(src, src + stride), dst);
    } else if (f === 1) {
      for (let i = 0; i < stride; i++) out[dst + i] = raw[src + i] + (i >= bpp ? out[dst + i - bpp] : 0);
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) out[dst + i] = raw[src + i] + (y > 0 ? out[up + i] : 0);
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? out[dst + i - bpp] : 0;
        const above = y > 0 ? out[up + i] : 0;
        out[dst + i] = raw[src + i] + ((left + above) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? out[dst + i - bpp] : 0;
        const above = y > 0 ? out[up + i] : 0;
        const upLeft = y > 0 && i >= bpp ? out[up + i - bpp] : 0;
        out[dst + i] = raw[src + i] + paeth(left, above, upLeft);
      }
    }
  }
  return out;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  let at = 8;
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  let total = 0;
  for (const part of idat) total += part.length;
  const joined = new Uint8Array(total);
  let pos = 0;
  for (const part of idat) {
    joined.set(part, pos);
    pos += part.length;
  }
  const bpp = CHANNELS[colourType];
  const samples = unfilter(inflateSync(joined), width, height, bpp);
  const rgba = new Uint8Array(width * height * 4);
  const n = width * height;
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns ? [trns[1], trns[3], trns[5]] : null;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = key && samples[s] === key[0] && samples[s + 1] === key[1] && samples[s + 2] === key[2] ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

/* ---------------- image analysis ---------------- */
function analyse(rgba) {
  const n = rgba.length >> 2;
  let opaque = true;
  let grey = true;
  let many = false;
  const counts = new Map();
  // transparent-key tracking: the RGB values used at alpha 0, and whether any partial alpha exists
  let partial = false;
  let zeroKey = -1;
  let zeroMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) {
      opaque = false;
      if (a === 0) {
        const v = (r << 16) | (g << 8) | b;
        if (zeroKey === -1) zeroKey = v;
        else if (zeroKey !== v) zeroMany = true;
      } else partial = true;
    }
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, c + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      colours.push({ r: key >>> 24, g: (key >>> 16) & 255, b: (key >>> 8) & 255, a: key & 255, key, count });
    }
  }
  // a tRNS key works when every non-opaque pixel is fully transparent with one RGB value
  // that no opaque pixel uses
  let tkey = null;
  if (!opaque && !partial && !zeroMany && zeroKey !== -1) {
    let clash = false;
    if (colours) {
      clash = colours.some((c) => c.a === 255 && ((c.r << 16) | (c.g << 8) | c.b) === zeroKey);
    } else {
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] === 255 && ((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]) === zeroKey) {
          clash = true;
          break;
        }
      }
    }
    if (!clash) tkey = zeroKey;
  }
  return { opaque, grey, colours, tkey };
}

/* ---------------- candidate forms ---------------- */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'lum') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map();
  const plte = new Uint8Array(entries.length * 3);
  let trnsLen = 0;
  entries.forEach((c, i) => {
    index.set(c.key, i);
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) trnsLen = i + 1;
  });
  const trns = trnsLen === 0 ? null : Uint8Array.from(entries.slice(0, trnsLen), (c) => c.a);
  const n = rgba.length >> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, info) {
  const n = rgba.length >> 2;
  let ct;
  let trns = null;
  if (info.grey) {
    ct = info.opaque || info.tkey !== null ? 0 : 4;
    if (info.tkey !== null) trns = Uint8Array.of(0, (info.tkey >> 16) & 255);
  } else {
    ct = info.opaque || info.tkey !== null ? 2 : 6;
    if (info.tkey !== null) {
      trns = Uint8Array.of(0, (info.tkey >> 16) & 255, 0, (info.tkey >> 8) & 255, 0, info.tkey & 255);
    }
  }
  const bpp = CHANNELS[ct];
  if (ct === 6) return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
  const out = new Uint8Array(n * bpp);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += bpp) {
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
  return { colourType: ct, bpp, samples: out, plte: null, trns };
}

function formsOf(rgba, info) {
  const forms = [];
  if (info.colours) {
    forms.push(paletteForm(rgba, info.colours, 'count'));
    forms.push(paletteForm(rgba, info.colours, 'lum'));
    if (!info.grey) return forms;
  }
  forms.push(channelForm(rgba, info));
  return forms;
}

/* ---------------- filtering ---------------- */
function filterInto(type, cur, prev, bpp, out) {
  const len = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < len; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev) for (let i = 0; i < len; i++) out[i] = cur[i] - prev[i];
    else out.set(cur);
  } else if (type === 3) {
    for (let i = 0; i < len; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const above = prev ? prev[i] : 0;
      out[i] = cur[i] - ((left + above) >> 1);
    }
  } else {
    for (let i = 0; i < len; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const above = prev ? prev[i] : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(left, above, upLeft);
    }
  }
}

function signedCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

function pairsCost(row, seen, stamp) {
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

function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      raw[at] = choice;
      filterInto(
        choice,
        samples.subarray(y * stride, (y + 1) * stride),
        y === 0 ? null : samples.subarray((y - 1) * stride, y * stride),
        bpp,
        raw.subarray(at + 1, at + 1 + stride),
      );
    }
    return raw;
  }
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    // Brute force weighs each filter by really compressing the trial row (filter byte
    // included) with the bytes already chosen as its dictionary, so a filter that keeps
    // a repeat of an earlier row scores the match it preserves. The dictionary is the
    // last 32 KiB written, which is all deflate can reach back to anyway.
    const dict = choice === 'brute' && at > 0 ? raw.subarray(Math.max(0, at - 32768), at) : null;
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedCost(trials[t].subarray(1));
      else if (choice === 'brute') {
        cost = deflateSync(trials[t], dict ? { level: 6, memLevel: 8, dictionary: dict } : { level: 6, memLevel: 8 }).length;
      } else cost = pairsCost(trials[t].subarray(1), seen, ++stamp);
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
      }
    }
    raw.set(trials[bestType], at);
  }
  return raw;
}

/* ---------------- PNG encode ---------------- */
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngBytes(width, height, form, idat) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const parts = [SIGNATURE, chunk('IHDR', ihdr)];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/* ---------------- optimal-parse deflate (zopfli-style, written for this entry) ----------------
   A zlib stream whose deflate blocks are parsed by dynamic programming: for every position we
   precompute the longest match and the nearest distance for each short length, then a shortest-
   path parse under the current Huffman costs chooses literals vs matches; frequencies from that
   parse rebuild the Huffman codes and the parse runs again. Each 256 KiB block gets its own
   Huffman tables. Pure function of the input bytes. */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_CANDIDATES = [11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

function lenSymbol(len) {
  let i = 28;
  while (LEN_BASE[i] > len) i--;
  return [i, LEN_EXTRA[i], len - LEN_BASE[i]];
}
function distSymbol(dist) {
  let i = 29;
  while (DIST_BASE[i] > dist) i--;
  return [i, DIST_EXTRA[i], dist - DIST_BASE[i]];
}

/** Length-limited Huffman code lengths by package-merge. */
function huffmanLengths(freq, maxBits) {
  const lengths = new Uint8Array(freq.length);
  const symbols = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) symbols.push(i);
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) {
    lengths[symbols[0]] = 1;
    return lengths;
  }
  let list = symbols.map((s) => ({ w: freq[s], syms: [s] })).sort((a, b) => a.w - b.w);
  for (let level = 1; level < maxBits; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packaged.push({ w: list[i].w + list[i + 1].w, syms: list[i].syms.concat(list[i + 1].syms) });
    }
    const fresh = symbols.map((s) => ({ w: freq[s], syms: [s] })).sort((x, y) => x.w - y.w);
    list = [];
    let a = 0;
    let b = 0;
    while (a < packaged.length || b < fresh.length) {
      if (b >= fresh.length || (a < packaged.length && packaged[a].w <= fresh[b].w)) list.push(packaged[a++]);
      else list.push(fresh[b++]);
    }
  }
  const take = 2 * symbols.length - 2;
  for (let i = 0; i < take && i < list.length; i++) {
    for (const s of list[i].syms) lengths[s]++;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const blCount = new Int32Array(16);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  huff(code, len) {
    this.bits(reverseBits(code, len), len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

const HASH_BITS = 18;
const HASH_SIZE = 1 << HASH_BITS;
function hash3(d, i) {
  const v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
  return Math.imul(v, 2654435761) >>> (32 - HASH_BITS);
}
function hash4(d, i) {
  const v = (d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3];
  return Math.imul(v, 2654435761) >>> (32 - HASH_BITS);
}

/** For every position: the longest match, and the nearest distance achieving each length 3..10.
   rowStride (bytes per filtered row, 0 = none) seeds candidates exactly 1-4 rows above, where
   screenshot repeats live; that recovers most of what a very deep hash chain would find.
   A per-position compare budget caps pathological periodic data where every candidate
   compares hundreds of bytes; a truncated compare still yields a verified prefix length,
   so matches stay correct. */
function computeMatches(data, chainLong, chainShort, rowStride, budgetInit) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const subDist = new Uint16Array(n * 8);
  const head3 = new Int32Array(HASH_SIZE).fill(-1);
  const prev3 = new Int32Array(n).fill(-1);
  const head4 = new Int32Array(HASH_SIZE).fill(-1);
  const prev4 = new Int32Array(n).fill(-1);
  const d = data;
  const same = new Uint16Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    same[i] = i + 1 < n && d[i] === d[i + 1] ? Math.min(same[i + 1] + 1, 258) : 1;
  }
  for (let i = 0; i < n; i++) {
    if (i + 3 <= n) {
      const maxLen = Math.min(258, n - i);
      const subBase = i * 8;
      let bl = 0;
      let bd = 0;
      if (i > 0 && bestLen[i - 1] >= 4) {
        bl = Math.min(bestLen[i - 1] - 1, maxLen);
        bd = bestDist[i - 1];
      }
      const minPos = i - 32768;
      const b0 = d[i];
      const b1 = d[i + 1];
      const b2 = d[i + 2];
      let budget = budgetInit;
      // Short walk on the 3-byte chain: nearest distances for lengths 3..10.
      let cand = head3[hash3(d, i)];
      let chain = chainShort;
      let subFilled = 0;
      while (cand >= 0 && cand >= minPos && chain-- > 0) {
        if (d[cand] === b0 && d[cand + 1] === b1 && d[cand + 2] === b2) {
          let len = Math.min(same[i], same[cand], maxLen);
          if (len < 3) len = 3;
          while (len < maxLen && d[cand + len] === d[i + len]) {
            len++;
            if (--budget <= 0) break;
          }
          const dist = i - cand;
          const cap = Math.min(len, 10);
          for (let L = 3; L <= cap; L++) {
            if (subDist[subBase + L - 3] === 0) {
              subDist[subBase + L - 3] = dist;
              subFilled++;
            }
          }
          if (len > bl) {
            bl = len;
            bd = dist;
          }
          if (subFilled === 8 && bl >= 10) break;
          if (budget <= 0) break;
        }
        cand = prev3[cand];
      }
      // Long walk on the 4-byte chain: the longest match, pruned against the current best.
      if (i + 4 <= n && bl < maxLen && budget > 0) {
        const b3 = d[i + 3];
        cand = head4[hash4(d, i)];
        chain = chainLong;
        while (cand >= 0 && cand >= minPos && chain-- > 0) {
          if (d[cand] === b0 && d[cand + 1] === b1 && d[cand + 2] === b2 && d[cand + 3] === b3) {
            if (bl >= 4 && bl < maxLen && (d[cand + bl] !== d[i + bl] || d[cand + bl - 1] !== d[i + bl - 1])) {
              cand = prev4[cand];
              continue;
            }
            let len = Math.min(same[i], same[cand], maxLen);
            if (len < 4) len = 4;
            while (len < maxLen && d[cand + len] === d[i + len]) {
              len++;
              if (--budget <= 0) break;
            }
            if (len > bl) {
              bl = len;
              bd = i - cand;
              if (len >= maxLen) break;
              if (bl >= 64) chain = Math.min(chain, 128);
            }
            if (budget <= 0) break;
          }
          cand = prev4[cand];
        }
      }
      if (bd !== 0) {
        const cap = Math.min(bl, 10);
        for (let L = 3; L <= cap; L++) {
          if (subDist[subBase + L - 3] === 0) subDist[subBase + L - 3] = bd;
        }
      }
      if (rowStride > 0 && bl < maxLen && budget > 0) {
        for (let k = 1; k <= 4; k++) {
          const dist = rowStride * k;
          if (i < dist) break;
          const cand2 = i - dist;
          if (d[cand2] === b0 && d[cand2 + 1] === b1 && d[cand2 + 2] === b2) {
            let len = Math.min(same[i], same[cand2], maxLen);
            if (len < 3) len = 3;
            while (len < maxLen && d[cand2 + len] === d[i + len]) {
              len++;
              if (--budget <= 0) break;
            }
            const cap = Math.min(len, 10);
            for (let L = 3; L <= cap; L++) {
              if (subDist[subBase + L - 3] === 0) subDist[subBase + L - 3] = dist;
            }
            if (len > bl) {
              bl = len;
              bd = dist;
            }
            if (budget <= 0) break;
          }
        }
      }
      bestLen[i] = bl;
      bestDist[i] = bd;
      const h3 = hash3(d, i);
      prev3[i] = head3[h3];
      head3[h3] = i;
      if (i + 4 <= n) {
        const h4 = hash4(d, i);
        prev4[i] = head4[h4];
        head4[h4] = i;
      }
    }
  }
  return { bestLen, bestDist, subDist };
}

/** Shortest-path parse of data[start, end) under the given per-symbol bit costs. */
function dpBlock(data, start, end, matches, litCost, distCost) {
  const { bestLen, bestDist, subDist } = matches;
  const n = end - start;
  const dp = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  dp[0] = 0;
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const [s, e] = lenSymbol(L);
    lenCost[L] = litCost[257 + s] + e;
  }
  const distCostOf = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const [s, e] = distSymbol(d);
    distCostOf[d] = distCost[s] + e;
  }
  for (let j = 0; j < n; j++) {
    const base = dp[j];
    if (base === Infinity) continue;
    const i = start + j;
    const litTotal = base + litCost[data[i]];
    if (litTotal < dp[j + 1]) {
      dp[j + 1] = litTotal;
      choiceLen[j + 1] = 0;
    }
    const ml = Math.min(bestLen[i], n - j);
    if (ml >= 3) {
      const subBase = i * 8;
      const capSmall = Math.min(ml, 10);
      for (let L = 3; L <= capSmall; L++) {
        const dist = subDist[subBase + L - 3];
        if (dist === 0) continue;
        const total = base + lenCost[L] + distCostOf[dist];
        if (total < dp[j + L]) {
          dp[j + L] = total;
          choiceLen[j + L] = L;
          choiceDist[j + L] = dist;
        }
      }
      if (ml > 10) {
        const dc = distCostOf[bestDist[i]];
        for (let c = 0; c < LEN_CANDIDATES.length; c++) {
          const L = LEN_CANDIDATES[c];
          if (L > ml) break;
          const total = base + lenCost[L] + dc;
          if (total < dp[j + L]) {
            dp[j + L] = total;
            choiceLen[j + L] = L;
            choiceDist[j + L] = bestDist[i];
          }
        }
        if (ml !== 258 && ml > 11) {
          const total = base + lenCost[ml] + dc;
          if (total < dp[j + ml]) {
            dp[j + ml] = total;
            choiceLen[j + ml] = ml;
            choiceDist[j + ml] = bestDist[i];
          }
        }
      }
    }
  }
  const tokLen = [];
  const tokDist = [];
  let j = n;
  while (j > 0) {
    const L = choiceLen[j];
    if (L === 0) {
      tokLen.push(0);
      tokDist.push(0);
      j -= 1;
    } else {
      tokLen.push(L);
      tokDist.push(choiceDist[j]);
      j -= L;
    }
  }
  tokLen.reverse();
  tokDist.reverse();
  return { tokLen, tokDist };
}

function tokenFrequencies(data, start, tokLen, tokDist) {
  const litFreq = new Float64Array(286);
  const distFreq = new Float64Array(30);
  let pos = start;
  for (let t = 0; t < tokLen.length; t++) {
    if (tokLen[t] === 0) {
      litFreq[data[pos]]++;
      pos++;
    } else {
      const [ls] = lenSymbol(tokLen[t]);
      const [ds] = distSymbol(tokDist[t]);
      litFreq[257 + ls]++;
      distFreq[ds]++;
      pos += tokLen[t];
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

function emitBlock(bw, data, start, tokLen, tokDist, litLengths, distLengths, isFinal) {
  if (distLengths.every((v) => v === 0)) distLengths[0] = 1; // one dummy distance code
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(2, 2);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLengths[i]);
  const rle = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push([18, take - 11, 7]);
        left -= take;
      }
      if (left >= 3) {
        rle.push([17, left - 3, 3]);
        left = 0;
      }
      while (left-- > 0) rle.push([0, 0, 0]);
    } else {
      rle.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push([16, take - 3, 2]);
        left -= take;
      }
      while (left-- > 0) rle.push([v, 0, 0]);
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.bits(clLengths[CL_ORDER[k]], 3);
  for (const [s, ev, eb] of rle) {
    bw.huff(clCodes[s], clLengths[s]);
    if (eb) bw.bits(ev, eb);
  }
  let pos = start;
  for (let t = 0; t < tokLen.length; t++) {
    if (tokLen[t] === 0) {
      const b = data[pos++];
      bw.huff(litCodes[b], litLengths[b]);
    } else {
      const [ls, le, lv] = lenSymbol(tokLen[t]);
      const [ds, de, dv] = distSymbol(tokDist[t]);
      bw.huff(litCodes[257 + ls], litLengths[257 + ls]);
      if (le) bw.bits(lv, le);
      bw.huff(distCodes[ds], distLengths[ds]);
      if (de) bw.bits(dv, de);
      pos += tokLen[t];
    }
  }
  bw.huff(litCodes[256], litLengths[256]);
}

function adler32(data) {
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

function deflateOptimal(data, rowStride) {
  // Small filtered data (palette, grey) affords deeper match chains; large data (RGB,
  // RGBA) keeps the shallower search that already finds its matches. The parse/Huffman
  // iteration converges by the fourth round on large data and the fifth on small; the
  // compare budget of 4096 steps recovers long periodic matches a tighter budget
  // truncated. Blocks of 256 KiB beat finer splits on all but one practice image.
  const small = data.length <= 1100000;
  const matches = computeMatches(data, small ? 256 : 96, small ? 64 : 32, rowStride, 4096);
  const rounds = small ? 5 : 4;
  const blockSize = 262144;
  const bw = new BitWriter();
  const n = data.length;
  const blocks = Math.max(1, Math.ceil(n / blockSize));
  for (let blk = 0; blk < blocks; blk++) {
    const start = blk * blockSize;
    const end = Math.min(n, start + blockSize);
    let litCost = new Float64Array(286).fill(8);
    let distCost = new Float64Array(30).fill(5);
    let parsed = null;
    let prevLen = null;
    let prevDist = null;
    for (let r = 0; r < rounds; r++) {
      parsed = dpBlock(data, start, end, matches, litCost, distCost);
      // A repeated parse means the costs have converged: the next round would rebuild
      // the same codes and choose the same tokens, so stop here.
      if (prevLen !== null && prevLen.length === parsed.tokLen.length) {
        let same = true;
        for (let t = 0; t < prevLen.length; t++) {
          if (prevLen[t] !== parsed.tokLen[t] || prevDist[t] !== parsed.tokDist[t]) {
            same = false;
            break;
          }
        }
        if (same) break;
      }
      prevLen = parsed.tokLen;
      prevDist = parsed.tokDist;
      const { litFreq, distFreq } = tokenFrequencies(data, start, parsed.tokLen, parsed.tokDist);
      const ll = huffmanLengths(litFreq, 15);
      const dl = huffmanLengths(distFreq, 15);
      litCost = new Float64Array(286);
      for (let s = 0; s < 286; s++) litCost[s] = ll[s] || 16;
      distCost = new Float64Array(30);
      for (let s = 0; s < 30; s++) distCost[s] = dl[s] || 16;
    }
    const { litFreq, distFreq } = tokenFrequencies(data, start, parsed.tokLen, parsed.tokDist);
    const ll = huffmanLengths(litFreq, 15);
    const dl = huffmanLengths(distFreq, 15);
    emitBlock(bw, data, start, parsed.tokLen, parsed.tokDist, ll, dl, blk === blocks - 1);
  }
  const body = bw.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

/* ---------------- squeeze one image ---------------- */
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS8 = { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function overheadOf(form) {
  return (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}

function squeeze(rgba, width, height) {
  const info = analyse(rgba);
  const forms = formsOf(rgba, info);
  // Screen: every form x its filter choices, weighed at zlib level 6. The two smallest
  // candidates are kept: the level-6 ranking can flip under the optimal parse, so a
  // near-tie on small data gets both parses below.
  let best = null;
  let second = null;
  const consider = (form, data, bytes, streamLen) => {
    const cand = { form, data, bytes, streamLen };
    if (best === null || bytes < best.bytes) {
      second = best;
      best = cand;
    } else if (second === null || bytes < second.bytes) second = cand;
  };
  // Brute-force filtering (each row's filter chosen by compressing it against the rows
  // before it) only pays when per-row choice matters, so it runs only for a channel form
  // whose adaptive heuristics already rival its best fixed filter. When every adaptive
  // choice loses clearly to a fixed filter, the image's repeats live between rows at
  // scattered offsets and brute force's greedy rows break more than they save.
  const bruteForms = [];
  for (const form of forms) {
    const choices = form.colourType === 3 ? [0, 'minsum'] : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    const overhead = overheadOf(form);
    let fixedBest = Infinity;
    let adaptBest = Infinity;
    for (const choice of choices) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      const bytes = stream.length + overhead;
      if (typeof choice === 'number') fixedBest = Math.min(fixedBest, bytes);
      else adaptBest = Math.min(adaptBest, bytes);
      consider(form, data, bytes, stream.length);
    }
    if (form.colourType !== 3 && adaptBest <= fixedBest * 1.02) bruteForms.push(form);
  }
  for (const form of bruteForms) {
    const data = filteredData(form.samples, width, height, form.bpp, 'brute');
    const stream = deflateSync(data, SCREEN_OPTS);
    consider(form, data, stream.length + overheadOf(form), stream.length);
  }
  // Final stream for one candidate: the optimal-parse deflate, verified by inflating it
  // back. zlib level 9 is computed only when the optimal parse did not already beat the
  // screen's level-6 stream by a wide margin (level 9 gains a few percent over level 6
  // at most, so past that margin it cannot win), or when verification failed.
  const finish = (cand) => {
    let stream = null;
    try {
      const mine = deflateOptimal(cand.data, width * cand.form.bpp + 1);
      const back = inflateSync(mine);
      let same = back.length === cand.data.length;
      if (same) {
        for (let i = 0; i < back.length; i++) {
          if (back[i] !== cand.data[i]) {
            same = false;
            break;
          }
        }
      }
      if (same) stream = mine;
    } catch {
      // fall through to the zlib stream
    }
    if (stream === null || stream.length > 0.92 * cand.streamLen) {
      for (const opts of [FINAL_OPTS, FINAL_OPTS8]) {
        const z = deflateSync(cand.data, opts);
        if (stream === null || z.length < stream.length) stream = z;
      }
    }
    return { form: cand.form, stream, total: stream.length + overheadOf(cand.form) };
  };
  let winner = finish(best);
  if (
    second !== null &&
    best.data.length <= 1100000 &&
    second.data.length <= 1100000 &&
    second.bytes <= best.bytes * 1.015
  ) {
    const alt = finish(second);
    if (alt.total < winner.total) winner = alt;
  }
  return pngBytes(width, height, winner.form, winner.stream);
}

/* ---------------- run ---------------- */
for (const id of readdirSync(IN).sort()) {
  const src = join(IN, id, 'image.png');
  const dst = join(OUT, id, 'image.png');
  mkdirSync(join(OUT, id), { recursive: true });
  try {
    const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(src)));
    writeFileSync(dst, squeeze(rgba, width, height));
  } catch {
    // The stored input is itself a valid, exact answer; never leave an instance unanswered.
    copyFileSync(src, dst);
  }
}
