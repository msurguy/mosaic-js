// Plotter SVG output — evolved from render_mosaic_svg.py.
// Geometry is now in real-world millimetres: pick a paper size, the mosaic is
// scaled to fit inside the margins and centered. Output can be split into
// Inkscape-style pen layers (by target tone quantiles, or by source category)
// that vpype / AxiDraw tooling understands. Plot ordering within each layer
// keeps the original conventions: the four corner cells first (to catch a
// skewed sheet), then serpentine rows.

import { strokeBBox } from './rasterize.js';

export const PAPERS = {
  a3: { label: 'A3', w: 297, h: 420 },
  a4: { label: 'A4', w: 210, h: 297 },
  a5: { label: 'A5', w: 148, h: 210 },
  letter: { label: 'Letter', w: 215.9, h: 279.4 },
  custom: { label: 'Custom', w: 0, h: 0 },
};

// distinct on-screen colors so layers are easy to tell apart in a viewer;
// the actual pen colors are the plotter operator's business
const LAYER_COLORS = ['#000000', '#d2451e', '#2b4acb', '#2c6b3f'];
const PEN_STROKE_MM = 0.35;

// Fit the mosaic grid on the paper. Returns sizes in mm.
export function computeLayout(result, { paperW, paperH, orientation = 'auto', marginMM = 15 }) {
  const mosaicAR = result.hcells / result.vcells;
  let pw = Math.min(paperW, paperH);
  let ph = Math.max(paperW, paperH);
  if (orientation === 'landscape' || (orientation === 'auto' && mosaicAR > 1)) [pw, ph] = [ph, pw];
  const tile = Math.min((pw - 2 * marginMM) / result.hcells, (ph - 2 * marginMM) / result.vcells);
  const w = tile * result.hcells;
  const h = tile * result.vcells;
  return { pw, ph, tile, w, h, ox: (pw - w) / 2, oy: (ph - h) / 2 };
}

// Split cells into pen layers. mode: 'single' | '2' | '3' | 'category'.
// Returns [{ label, cellIdxs }] in plot order (darkest pen first).
export function assignLayers(result, mode, setRanges = []) {
  const cells = result.cells;
  if (mode === 'category' && setRanges.length > 1) {
    const layers = setRanges.map((r) => ({ label: r.name, cellIdxs: [] }));
    cells.forEach((cell, ci) => {
      const li = setRanges.findIndex((r) => cell.img >= r.start && cell.img < r.end);
      layers[li === -1 ? 0 : li].cellIdxs.push(ci);
    });
    return layers.filter((l) => l.cellIdxs.length > 0);
  }

  const n = mode === '2' ? 2 : mode === '3' ? 3 : 1;
  if (n === 1) return [{ label: 'mosaic', cellIdxs: cells.map((_, i) => i) }];

  // equal-count quantiles over the (adjusted) target tone, darkest first
  const labels = n === 2 ? ['dark tones', 'light tones'] : ['dark tones', 'mid tones', 'light tones'];
  const order = cells.map((_, i) => i).sort((a, b) => cells[a].l - cells[b].l);
  const layers = labels.map((label) => ({ label, cellIdxs: [] }));
  order.forEach((ci, rank) => {
    layers[Math.min(n - 1, Math.floor((rank * n) / order.length))].cellIdxs.push(ci);
  });
  return layers;
}

function cellPaths(cell, strokes, tile, ox, oy) {
  const px = ox + cell.x * tile;
  const py = oy + cell.y * tile;
  const { minx, maxx, miny, maxy } = strokeBBox(strokes);
  const w = 1 + maxx - minx;
  const h = 1 + maxy - miny;
  const cx = (256 - w) / 2 - minx;
  const cy = (256 - h) / 2 - miny;
  const sc = tile / 256;

  const paths = [];
  for (const s of strokes) {
    let d = '';
    for (let i = 0; i < s.x.length; i++) {
      const sx = cell.flop ? minx + maxx - s.x[i] : s.x[i];
      const x = (px + (cx + sx) * sc).toFixed(2);
      const y = (py + (cy + s.y[i]) * sc).toFixed(2);
      if (i === 0) d = `M${x},${y}`;
      else if (i === 1) d += ` L${x},${y}`;
      else d += `, ${x},${y}`;
    }
    paths.push(`<path d="${d}" />`);
  }
  return `<g>${paths.join('')}</g>`;
}

// Corner cells first, then serpentine rows — as global cell indices.
function plotOrder(hcells, vcells) {
  const corners = [0, hcells - 1, (vcells - 1) * hcells, (vcells - 1) * hcells + hcells - 1];
  const seen = new Set(corners);
  const order = [...seen]; // Set dedupes degenerate 1-row/1-col grids
  for (let y = 0; y < vcells; y++) {
    const rev = y % 2 !== 0;
    for (let x = 0; x < hcells; x++) {
      const addr = y * hcells + (rev ? hcells - (x + 1) : x);
      if (!seen.has(addr)) order.push(addr);
    }
  }
  return order;
}

function fmt(v) {
  return Number(v.toFixed(2)).toString();
}

export function buildSVG(result, drawings, { layout, layers }) {
  if (layout.tile <= 0) throw new Error('margins leave no room on the paper — reduce them or pick a larger sheet');
  const { hcells, vcells } = result;

  const groups = result.cells.map((cell) => cellPaths(cell, drawings[cell.img], layout.tile, layout.ox, layout.oy));
  const order = plotOrder(hcells, vcells);
  const rank = new Int32Array(hcells * vcells);
  order.forEach((ci, i) => (rank[ci] = i));

  const layerSVGs = layers.map((layer, li) => {
    const ordered = [...layer.cellIdxs].sort((a, b) => rank[a] - rank[b]);
    const color = LAYER_COLORS[li % LAYER_COLORS.length];
    return (
      `<g inkscape:groupmode="layer" inkscape:label="${li + 1} ${layer.label}" id="pen${li + 1}" ` +
      `fill="none" stroke="${color}" stroke-width="${PEN_STROKE_MM}" stroke-linecap="round" stroke-linejoin="round">` +
      ordered.map((ci) => groups[ci]).join('') +
      `</g>`
    );
  });

  return (
    `<?xml version="1.0" encoding="utf-8" ?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" ` +
    `width="${fmt(layout.pw)}mm" height="${fmt(layout.ph)}mm" viewBox="0 0 ${fmt(layout.pw)} ${fmt(layout.ph)}">` +
    layerSVGs.join('') +
    `</svg>\n`
  );
}

export function downloadSVG(svgText, filename) {
  const blob = new Blob([svgText], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
