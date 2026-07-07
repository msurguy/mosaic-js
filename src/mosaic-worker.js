// Mosaic matching worker — port of the selection logic in mosaick.py.
// Matching happens in luminance space (doodle tiles are monochrome), which is
// equivalent to the original RGB SSD for grayscale tiles and 3x less work.
//
// Input message: { drawings, bitmap, params }
//   drawings: array of stroke lists (from quickdraw.js)
//   bitmap:   ImageBitmap of the target picture
//   params:   { maxTiles, reso, minDupeDist, doflops, dupesOK, invert, quality }
// Output: progress messages, then
//   { type: 'done', hcells, vcells, reso, cells: [{ x, y, img, flop }] }

import { rasterizeAll } from './rasterize.js';
import { makeAdjustLUT } from './adjust.js';

function haeberli(r, g, b) {
  return 0.3086 * r + 0.6094 * g + 0.082 * b;
}

// Downscale the target to w x h and return per-pixel luminance bytes,
// mapped through the tone-adjustment LUT.
// Progressive halving gives proper area averaging for big downscales.
function toLumGrid(bitmap, w, h, lut) {
  let sw = bitmap.width;
  let sh = bitmap.height;
  let cur = new OffscreenCanvas(sw, sh);
  cur.getContext('2d').drawImage(bitmap, 0, 0);
  while (sw >= w * 2 && sh >= h * 2) {
    const nw = Math.max(w, Math.floor(sw / 2));
    const nh = Math.max(h, Math.floor(sh / 2));
    const next = new OffscreenCanvas(nw, nh);
    const nctx = next.getContext('2d');
    nctx.imageSmoothingEnabled = true;
    nctx.imageSmoothingQuality = 'high';
    nctx.drawImage(cur, 0, 0, sw, sh, 0, 0, nw, nh);
    cur = next;
    sw = nw;
    sh = nh;
  }
  const out = new OffscreenCanvas(w, h);
  const octx = out.getContext('2d', { willReadFrequently: true });
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(cur, 0, 0, sw, sh, 0, 0, w, h);
  const data = octx.getImageData(0, 0, w, h).data;
  const lum = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = lut[Math.round(haeberli(data[p], data[p + 1], data[p + 2]))];
  }
  return lum;
}

// Sum of squared differences with early exit (cumDiff in mosaick.py).
function cumDiff(a, aBase, b, bBase, len, upperBound) {
  let esum = 0;
  for (let i = 0; i < len; i++) {
    const d = a[aBase + i] - b[bBase + i];
    esum += d * d;
    if (upperBound > 0 && esum > upperBound) return esum;
  }
  return esum;
}

// Neighbor contrast of a cell (getEdginess in mosaick.py) — sort key only.
function edginess(pix, base, reso) {
  let cum = 0;
  const reso2 = reso * reso;
  for (let i = 0; i < reso2; i++) {
    const x = i % reso;
    const y = (i / reso) | 0;
    const v = pix[base + i];
    if (y > 0) cum += (pix[base + i - reso] - v) ** 2;
    if (y < reso - 1) cum += (pix[base + i + reso] - v) ** 2;
    if (x > 0) cum += (pix[base + i - 1] - v) ** 2;
    if (x < reso - 1) cum += (pix[base + i + 1] - v) ** 2;
  }
  return cum;
}

// Faithful port of getMinDupeDist2, including the rule that a repeat in the
// same row or column counts as distance 0.
function minDupeDist2(coords, x, y) {
  let mind = Infinity;
  for (let i = 0; i < coords.length; i += 2) {
    const dx = (coords[i] - x) ** 2;
    const dy = (coords[i + 1] - y) ** 2;
    if (dx === 0) mind = 0;
    if (dy === 0) mind = 0;
    if (dx + dy < mind) mind = dx + dy;
  }
  return mind;
}

function buildMosaic({ drawings, bitmap, params }, post) {
  const { maxTiles, minDupeDist, doflops, dupesOK, invert, quality } = params;
  const n = drawings.length;
  if (n === 0) throw new Error('No drawings loaded');

  // ---- grid geometry (setupCells in mosaick.py, square tiles) ----
  const w = bitmap.width;
  const h = bitmap.height;
  const aspect = h / w;
  const hcF = Math.sqrt(maxTiles / aspect);
  const vcF = hcF * aspect;
  let hcells = Math.floor(hcF + 0.5);
  let vcells = Math.floor(vcF + 0.5);
  if (hcells * vcells > maxTiles) {
    hcells = Math.floor(hcF);
    vcells = Math.floor(vcF);
  }
  hcells = Math.max(1, hcells);
  vcells = Math.max(1, vcells);
  let reso = params.reso;
  if (reso * hcells > w) reso = Math.max(1, Math.floor(w / hcells));
  else if (reso * vcells > h) reso = Math.max(1, Math.floor(h / vcells));
  const reso2 = reso * reso;

  // ---- rasterize doodles into matching tiles ----
  post({ type: 'stage', stage: 'raster', total: n });
  const { pix: imgPix, lum: imgLum } = rasterizeAll(drawings, reso, invert, (p) =>
    post({ type: 'progress', stage: 'raster', ...p })
  );

  // ---- sample target cells ----
  post({ type: 'stage', stage: 'cells' });
  const lut = makeAdjustLUT(params.adjust);
  const cellAvg = toLumGrid(bitmap, hcells, vcells, lut); // per-cell luminance (bpixels)
  const grid = toLumGrid(bitmap, hcells * reso, vcells * reso, lut);
  const gw = hcells * reso;

  const numCells = hcells * vcells;
  const cellPix = new Uint8Array(numCells * reso2);
  const cellFpix = new Uint8Array(numCells * reso2);
  const cellL = new Float32Array(numCells);
  for (let cy = 0; cy < vcells; cy++) {
    for (let cx = 0; cx < hcells; cx++) {
      const ci = cy * hcells + cx;
      const base = ci * reso2;
      for (let sy = 0; sy < reso; sy++) {
        for (let sx = 0; sx < reso; sx++) {
          const v = grid[(cy * reso + sy) * gw + cx * reso + sx];
          cellPix[base + sy * reso + sx] = v;
          cellFpix[base + sy * reso + (reso - 1 - sx)] = v;
        }
      }
      cellL[ci] = cellAvg[ci] / 255;
    }
  }

  // high-contrast cells (eyes, edges) get first pick of the tiles
  const cellOrder = Array.from({ length: numCells }, (_, i) => i);
  const edges = new Float64Array(numCells);
  for (let i = 0; i < numCells; i++) edges[i] = edginess(cellPix, i * reso2, reso);
  cellOrder.sort((a, b) => edges[b] - edges[a]);

  // ---- luminance index over images (buildLumIndex) ----
  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((a, b) => imgLum[a] - imgLum[b]);
  const iIndex = new Int32Array(256);
  {
    let lIdx = -1;
    let fill = 0;
    for (let j = 0; j < n; j++) {
      const lb = Math.floor(imgLum[order[j]] * 255);
      if (lb !== lIdx) {
        lIdx = lb;
        while (fill <= lIdx && fill < 256) iIndex[fill++] = j;
      }
    }
    while (fill < 256) iIndex[fill++] = n - 1;
  }

  // ---- selection pass (selectTiles) ----
  post({ type: 'stage', stage: 'match', total: numCells });
  const lErrBase = quality === 'draft' ? 5 : quality === 'accurate' ? 40 : 20;
  const minDupeDistSq = minDupeDist * minDupeDist;
  const lastImageIdx = n - 1;

  const excluded = new Uint8Array(n); // 'xx' flag: image used up (when !dupesOK)
  const placedCoords = Array.from({ length: n }, () => []); // flat [x,y,...] per image
  const cellImg = new Int32Array(numCells).fill(-1);
  const cellFlop = new Uint8Array(numCells);

  for (let c = 0; c < numCells; c++) {
    const ci = cellOrder[c];
    const cBase = ci * reso2;
    const x = ci % hcells;
    const y = (ci / hcells) | 0;
    const ii = Math.floor(cellL[ci] * 255);

    let lErr = lErrBase;
    let minDiff = -1;
    let best = -1;
    let bestFlop = false;
    let relaxDupes = false;

    while (best === -1) {
      let mini = iIndex[Math.max(0, ii - lErr)];
      let maxi = iIndex[Math.min(255, ii + lErr)];
      if (maxi - mini < 256) {
        mini -= 128;
        maxi += 128;
      }
      mini = Math.max(0, mini);
      if (maxi > lastImageIdx || ii + lErr >= 255) maxi = lastImageIdx;
      const windowFull = mini === 0 && maxi === lastImageIdx;

      for (let j = mini; j <= maxi; j++) {
        const img = order[j];
        if (excluded[img]) continue;
        if (!relaxDupes && minDupeDist2(placedCoords[img], x, y) < minDupeDistSq) continue;

        const iBase = img * reso2;
        let diff = cumDiff(imgPix, iBase, cellPix, cBase, reso2, minDiff);
        if (diff < minDiff || minDiff === -1) {
          minDiff = diff;
          best = img;
          bestFlop = false;
        }
        if (doflops) {
          diff = cumDiff(imgPix, iBase, cellFpix, cBase, reso2, minDiff);
          if (diff < minDiff || minDiff === -1) {
            minDiff = diff;
            best = img;
            bestFlop = true;
          }
        }
      }

      if (best === -1 && windowFull) {
        // Every candidate in the full range was blocked. First retry ignoring
        // the dupe-distance rule; if still nothing, every image is used up
        // (!dupesOK with more cells than images) — reuse the closest one.
        if (!relaxDupes) {
          relaxDupes = true;
        } else {
          for (let j = 0; j <= lastImageIdx; j++) {
            const img = order[j];
            const diff = cumDiff(imgPix, img * reso2, cellPix, cBase, reso2, minDiff);
            if (diff < minDiff || minDiff === -1) {
              minDiff = diff;
              best = img;
              bestFlop = false;
            }
          }
        }
      }
      lErr += 5;
    }

    cellImg[ci] = best;
    cellFlop[ci] = bestFlop ? 1 : 0;
    if (!dupesOK) excluded[best] = 1;
    placedCoords[best].push(x, y);

    if ((c + 1) % 25 === 0 || c === numCells - 1) {
      post({ type: 'progress', stage: 'match', done: c + 1, total: numCells });
    }
  }

  const cells = [];
  for (let ci = 0; ci < numCells; ci++) {
    // l is the (adjusted) target tone of the cell — used for pen-layer splits
    cells.push({ x: ci % hcells, y: (ci / hcells) | 0, img: cellImg[ci], flop: !!cellFlop[ci], l: cellL[ci] });
  }
  return { hcells, vcells, reso, invert, cells };
}

self.onmessage = (e) => {
  try {
    const result = buildMosaic(e.data, (m) => self.postMessage(m));
    self.postMessage({ type: 'done', ...result });
  } catch (err) {
    self.postMessage({ type: 'error', message: err?.message || String(err) });
  } finally {
    e.data.bitmap?.close?.();
  }
};
