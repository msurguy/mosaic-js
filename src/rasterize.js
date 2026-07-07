// Rasterize Quick Draw stroke data into small grayscale tiles for matching.
// Port of make_thumbs.py draw_thumb: strokes are drawn in a 262x262 space
// (256 coordinate range + pen margin) with pen width 15 and round caps/joints,
// centered by bounding box. Instead of saving 100x100 PNGs and blurring, we
// draw each doodle supersampled and box-average straight down to reso x reso.

export const DRAW_SPACE = 262; // matches (pw, ph) in make_thumbs.py
export const PEN_WIDTH = 15;   // thumb_pen_width in mosaic_constants.py

export function strokeBBox(strokes) {
  let minx = 255, maxx = 0, miny = 255, maxy = 0;
  for (const s of strokes) {
    for (let i = 0; i < s.x.length; i++) {
      if (s.x[i] < minx) minx = s.x[i];
      if (s.x[i] > maxx) maxx = s.x[i];
      if (s.y[i] < miny) miny = s.y[i];
      if (s.y[i] > maxy) maxy = s.y[i];
    }
  }
  return { minx, maxx, miny, maxy };
}

// Draw one doodle onto ctx. The current transform must map the 262-space
// square onto the destination cell; stroke style/width must be preset.
export function traceDoodle(ctx, strokes, flop = false) {
  const { minx, maxx, miny, maxy } = strokeBBox(strokes);
  const w = 1 + maxx - minx;
  const h = 1 + maxy - miny;
  const ox = (DRAW_SPACE - w) / 2 - minx; // centers the bbox like the Python
  const oy = (DRAW_SPACE - h) / 2 - miny;
  ctx.beginPath();
  for (const s of strokes) {
    for (let i = 0; i < s.x.length; i++) {
      const x = ox + (flop ? minx + maxx - s.x[i] : s.x[i]);
      const y = oy + s.y[i];
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    // single-point strokes: nudge so round caps still leave a dot
    if (s.x.length === 1) ctx.lineTo(ox + s.x[0] + 0.01, oy + s.y[0]);
  }
  ctx.stroke();
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

// Rasterize all drawings into a packed Uint8Array of reso*reso grayscale
// tiles plus a per-image luminance (0..1). Batches doodles into an atlas
// canvas so getImageData is called once per ~1000 doodles, not per doodle.
// Returns { pix: Uint8Array(n*reso*reso), lum: Float32Array(n) }.
export function rasterizeAll(drawings, reso, invert, onProgress = () => {}) {
  const K = Math.max(4, Math.round(64 / reso)); // supersample factor per subpixel
  const S = reso * K;                            // rendered doodle size in px
  const cols = Math.max(1, Math.floor(2048 / S));
  const rows = Math.max(1, Math.floor(2048 / S));
  const perBatch = cols * rows;

  const canvas = makeCanvas(cols * S, rows * S);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const n = drawings.length;
  const reso2 = reso * reso;
  const pix = new Uint8Array(n * reso2);
  const lum = new Float32Array(n);

  const bg = invert ? '#000' : '#fff';
  const ink = invert ? '#fff' : '#000';

  for (let start = 0; start < n; start += perBatch) {
    const batch = Math.min(perBatch, n - start);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = ink;
    ctx.lineWidth = PEN_WIDTH;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (let b = 0; b < batch; b++) {
      const cx = (b % cols) * S;
      const cy = Math.floor(b / cols) * S;
      const sc = S / DRAW_SPACE;
      ctx.setTransform(sc, 0, 0, sc, cx, cy);
      traceDoodle(ctx, drawings[start + b]);
    }

    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const rowStride = canvas.width * 4;

    for (let b = 0; b < batch; b++) {
      const cx = (b % cols) * S;
      const cy = Math.floor(b / cols) * S;
      const base = (start + b) * reso2;
      let total = 0;
      for (let sy = 0; sy < reso; sy++) {
        for (let sx = 0; sx < reso; sx++) {
          // box-average the K x K block (red channel; the image is grayscale)
          let sum = 0;
          for (let py = 0; py < K; py++) {
            let p = (cy + sy * K + py) * rowStride + (cx + sx * K) * 4;
            for (let px = 0; px < K; px++, p += 4) sum += data[p];
          }
          const v = Math.round(sum / (K * K));
          pix[base + sy * reso + sx] = v;
          total += v;
        }
      }
      lum[start + b] = total / (reso2 * 255);
    }
    onProgress({ done: Math.min(start + batch, n), total: n });
  }

  return { pix, lum };
}
