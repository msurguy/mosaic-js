// Render the finished mosaic onto a canvas (replaces the JPG render in
// mosaick.py makeMosaic). Doodles are drawn from vector strokes, so the
// preview stays crisp at any cellsize.

import { DRAW_SPACE, PEN_WIDTH, traceDoodle } from './rasterize.js';

export function renderPreview(canvas, result, drawings, cellsize) {
  const { hcells, vcells, cells, invert } = result;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = hcells * cellsize * dpr;
  canvas.height = vcells * cellsize * dpr;
  canvas.style.width = `${hcells * cellsize}px`;
  canvas.style.height = `${vcells * cellsize}px`;

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = invert ? '#000' : '#fff';
  ctx.fillRect(0, 0, hcells * cellsize, vcells * cellsize);
  ctx.strokeStyle = invert ? '#fff' : '#000';
  ctx.lineWidth = PEN_WIDTH;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const sc = cellsize / DRAW_SPACE;
  for (const cell of cells) {
    if (cell.img < 0) continue;
    ctx.setTransform(sc * dpr, 0, 0, sc * dpr, cell.x * cellsize * dpr, cell.y * cellsize * dpr);
    traceDoodle(ctx, drawings[cell.img], cell.flop);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}
