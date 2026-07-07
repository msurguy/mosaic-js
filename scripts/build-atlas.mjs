#!/usr/bin/env node
// Build a category-preview atlas for the frontend: one representative doodle
// per Quick Draw category, packed into a single grayscale PNG plus a JSON
// manifest. Dependency-free: fetches a small byte range per category, picks a
// recognized doodle, rasterizes strokes with round-cap stamping, and encodes
// the PNG by hand (zlib is built into node).
//
// Usage: node scripts/build-atlas.mjs
// Writes: public/category-atlas.png, public/category-atlas.json

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { CATEGORIES } from '../src/categories.js';
import { parseDrawings, binUrl } from '../src/quickdraw.js';

const TILE = 64;
const COLS = 20;
const RANGE_BYTES = 16384; // holds dozens of drawings for any category
const CONCURRENCY = 12;
const DRAW_SPACE = 262; // same coordinate space as make_thumbs.py / rasterize.js
const PEN_R = ((15 * TILE) / DRAW_SPACE) / 2; // pen width 15 in 262-space

const rows = Math.ceil(CATEGORIES.length / COLS);
const W = COLS * TILE;
const H = rows * TILE;
const atlas = new Uint8Array(W * H).fill(255);

// ---- stroke rasterizer: stamp soft-edged discs along each segment ----

function stampDisc(cx, cy, r, ox, oy) {
  const x0 = Math.max(0, Math.floor(cx - r - 1));
  const x1 = Math.min(TILE - 1, Math.ceil(cx + r + 1));
  const y0 = Math.max(0, Math.floor(cy - r - 1));
  const y1 = Math.min(TILE - 1, Math.ceil(cy + r + 1));
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const d = Math.hypot(px - cx, py - cy);
      const cov = Math.min(1, Math.max(0, r + 0.5 - d));
      if (cov > 0) {
        const i = (oy + py) * W + ox + px;
        const v = Math.round(255 * (1 - cov));
        if (v < atlas[i]) atlas[i] = v;
      }
    }
  }
}

function drawDoodle(strokes, ox, oy) {
  let minx = 255, maxx = 0, miny = 255, maxy = 0;
  for (const s of strokes) {
    for (let i = 0; i < s.x.length; i++) {
      minx = Math.min(minx, s.x[i]); maxx = Math.max(maxx, s.x[i]);
      miny = Math.min(miny, s.y[i]); maxy = Math.max(maxy, s.y[i]);
    }
  }
  const w = 1 + maxx - minx;
  const h = 1 + maxy - miny;
  const cx0 = (DRAW_SPACE - w) / 2 - minx;
  const cy0 = (DRAW_SPACE - h) / 2 - miny;
  const sc = TILE / DRAW_SPACE;

  for (const s of strokes) {
    let px = (cx0 + s.x[0]) * sc;
    let py = (cy0 + s.y[0]) * sc;
    stampDisc(px, py, PEN_R, ox, oy);
    for (let i = 1; i < s.x.length; i++) {
      const nx = (cx0 + s.x[i]) * sc;
      const ny = (cy0 + s.y[i]) * sc;
      const dist = Math.hypot(nx - px, ny - py);
      const steps = Math.max(1, Math.ceil(dist / 0.5));
      for (let t = 1; t <= steps; t++) {
        stampDisc(px + ((nx - px) * t) / steps, py + ((ny - py) * t) / steps, PEN_R, ox, oy);
      }
      px = nx;
      py = ny;
    }
  }
}

// ---- minimal grayscale PNG encoder ----

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePNG(pixels, w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 0;  // grayscale
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0; // filter: none
    raw.set(pixels.subarray(y * w, (y + 1) * w), y * (w + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- fetch one category and draw its preview ----

async function fetchSample(name, attempt = 0) {
  try {
    const res = await fetch(binUrl(name), { headers: { Range: `bytes=0-${RANGE_BYTES - 1}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    // fullest doodle among the first few recognized ones reads best at 64px
    let pool = parseDrawings(bytes, 6, true);
    if (!pool.length) pool = parseDrawings(bytes, 6);
    if (!pool.length) throw new Error('no drawings parsed');
    const points = (d) => d.reduce((n, s) => n + s.x.length, 0);
    return pool.reduce((a, b) => (points(b) > points(a) ? b : a));
  } catch (err) {
    if (attempt < 2) return fetchSample(name, attempt + 1);
    throw new Error(`${name}: ${err.message}`);
  }
}

let done = 0;
async function worker(queue) {
  for (;;) {
    const i = queue.shift();
    if (i === undefined) return;
    const name = CATEGORIES[i];
    const doodle = await fetchSample(name);
    drawDoodle(doodle, (i % COLS) * TILE, Math.floor(i / COLS) * TILE);
    if (++done % 50 === 0) console.log(`${done}/${CATEGORIES.length}`);
  }
}

const queue = CATEGORIES.map((_, i) => i);
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(queue)));

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'category-atlas.png'), encodePNG(atlas, W, H));
writeFileSync(
  join(outDir, 'category-atlas.json'),
  JSON.stringify({ tile: TILE, cols: COLS, names: CATEGORIES })
);
console.log(`wrote public/category-atlas.png (${W}x${H}, ${CATEGORIES.length} categories) + manifest`);
