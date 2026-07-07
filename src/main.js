import { CATEGORIES } from './categories.js';
import { fetchDrawings, parseLocalFile } from './quickdraw.js';
import { renderPreview } from './preview.js';
import { buildSVG, downloadSVG, computeLayout, assignLayers, PAPERS } from './svg.js';
import { makeAdjustLUT } from './adjust.js';
import { traceDoodle, DRAW_SPACE, PEN_WIDTH } from './rasterize.js';

const $ = (id) => document.getElementById(id);

const state = {
  selected: new Map(),          // set name -> requested drawing count
  localSets: new Set(),         // names that came from local .bin files
  drawings: new Map(),          // set name -> array of stroke lists
  loadedKey: new Map(),         // set name -> "count|recognizedOnly" it was loaded with
  peekCache: new Map(),         // category -> sample drawings for hover preview
  targetFile: null,
  targetName: 'target',
  thumbBase: null,              // unadjusted ImageData of the target thumbnail
  result: null,                 // worker output for the last build
  buildDrawings: null,          // drawings snapshot the last build used
  buildRanges: null,            // [{name, start, end}] into buildDrawings
  building: false,
  loading: false,
};

function defaultCount() {
  return Math.max(1, Number($('perCat').value) || 2000);
}

function wantedKey(count) {
  return `${count}|${$('recognizedOnly').checked ? 1 : 0}`;
}

// ---------- category modal ----------

let atlas = null; // { tile, cols, names, index: Map } — pre-generated previews
const cardByName = new Map();

async function initCatGrid() {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}category-atlas.json`);
    if (res.ok) {
      const m = await res.json();
      atlas = { ...m, index: new Map(m.names.map((n, i) => [n, i])) };
    }
  } catch {
    // previews are optional — cards fall back to initials
  }

  const frag = document.createDocumentFragment();
  for (const name of CATEGORIES) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'cat-card';
    card.setAttribute('role', 'option');

    const thumb = document.createElement('div');
    const i = atlas?.index.get(name);
    if (i !== undefined) {
      const cols = atlas.cols;
      const rows = Math.ceil(atlas.names.length / cols);
      thumb.className = 'thumb';
      thumb.style.backgroundImage = `url('${import.meta.env.BASE_URL}category-atlas.png')`;
      thumb.style.backgroundSize = `${cols * 100}% auto`;
      thumb.style.backgroundPosition = `${((i % cols) / (cols - 1)) * 100}% ${(Math.floor(i / cols) / (rows - 1)) * 100}%`;
    } else {
      thumb.className = 'thumb blank';
      thumb.textContent = name[0].toUpperCase();
    }
    card.append(thumb);

    const nom = document.createElement('span');
    nom.className = 'nom';
    nom.textContent = name;
    nom.title = name;
    card.append(nom);

    card.addEventListener('click', () => {
      state.selected.has(name) ? deselect(name) : state.selected.set(name, defaultCount());
      refresh();
    });
    card.addEventListener('mouseenter', () => schedulePeek(name));
    card.addEventListener('mouseleave', cancelPeek);
    cardByName.set(name, card);
    frag.append(card);
  }
  $('catGrid').append(frag);
  syncCatCards();
}

function syncCatCards() {
  for (const [name, card] of cardByName) {
    const on = state.selected.has(name);
    card.classList.toggle('on', on);
    card.setAttribute('aria-selected', String(on));
  }
  $('modalCount').textContent = state.selected.size ? `${state.selected.size} selected` : '';
  $('catBrowse').textContent = state.selected.size
    ? `Categories… (${state.selected.size} selected)`
    : 'Browse categories…';
}

function filterCatGrid() {
  const q = $('modalSearch').value.trim().toLowerCase();
  for (const [name, card] of cardByName) card.hidden = q !== '' && !name.includes(q);
}

function openCatModal() {
  $('catModal').hidden = false;
  document.body.style.overflow = 'hidden';
  $('modalSearch').value = '';
  filterCatGrid();
  $('modalSearch').focus();
}

function closeCatModal() {
  $('catModal').hidden = true;
  document.body.style.overflow = '';
  $('catPeek').hidden = true;
  $('peekHint').hidden = false;
  cancelPeek();
}

function deselect(name) {
  state.selected.delete(name);
  state.drawings.delete(name);
  state.loadedKey.delete(name);
  state.localSets.delete(name);
}

function renderChips() {
  $('catChips').replaceChildren(
    ...[...state.selected.keys()].map((name) => {
      const chip = document.createElement('div');
      chip.className = 'chip';
      const isLocal = state.localSets.has(name);
      const loaded = state.drawings.get(name);
      const upToDate = isLocal || state.loadedKey.get(name) === wantedKey(state.selected.get(name));
      if (loaded && upToDate) chip.classList.add('loaded');

      const nom = document.createElement('span');
      nom.className = 'nom';
      nom.textContent = name;
      nom.title = loaded ? `${loaded.length.toLocaleString()} drawings loaded` : 'not loaded yet';
      chip.append(nom);

      if (isLocal) {
        const fixed = document.createElement('span');
        fixed.className = 'fixed';
        fixed.textContent = loaded ? loaded.length.toLocaleString() : '';
        chip.append(fixed);
      } else {
        const count = document.createElement('input');
        count.type = 'number';
        count.min = 100;
        count.max = 50000;
        count.step = 100;
        count.value = state.selected.get(name);
        count.title = 'drawings to use from this category';
        count.addEventListener('change', () => {
          state.selected.set(name, Math.max(1, Number(count.value) || defaultCount()));
          refresh();
        });
        chip.append(count);
      }

      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'x';
      x.textContent = '×';
      x.title = 'remove';
      x.addEventListener('click', () => {
        deselect(name);
        refresh();
      });
      chip.append(x);
      return chip;
    })
  );
}

// ---------- category hover peek ----------

const PEEK_COUNT = 12;
const PEEK_COLS = 12; // single row along the modal footer
let peekTimer = 0;

function schedulePeek(name) {
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => showPeek(name), 250);
}

function cancelPeek() {
  clearTimeout(peekTimer);
}

async function showPeek(name) {
  try {
    let sample = state.peekCache.get(name);
    if (!sample) {
      sample = await fetchDrawings(name, PEEK_COUNT);
      state.peekCache.set(name, sample);
    }
    const canvas = $('peekCanvas');
    const cell = 44;
    const rows = Math.ceil(sample.length / PEEK_COLS);
    canvas.width = PEEK_COLS * cell;
    canvas.height = rows * cell;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#000';
    ctx.lineWidth = PEN_WIDTH;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const sc = cell / DRAW_SPACE;
    sample.forEach((strokes, i) => {
      ctx.setTransform(sc, 0, 0, sc, (i % PEEK_COLS) * cell, Math.floor(i / PEEK_COLS) * cell);
      traceDoodle(ctx, strokes);
    });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    $('peekLabel').textContent = `${name} — first ${sample.length} doodles`;
    $('catPeek').hidden = false;
    $('peekHint').hidden = true;
  } catch {
    // preview is best-effort; stay quiet on network hiccups
  }
}

// ---------- status / progress ----------

function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('err', isError);
}

function showProgress(label, frac) {
  $('progressWrap').hidden = false;
  $('progressLabel').textContent = label;
  $('progressBar').style.width = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`;
}

function hideProgress() {
  $('progressWrap').hidden = true;
}

// ---------- loading drawings ----------

function staleSets() {
  return [...state.selected.entries()].filter(
    ([name, count]) => !state.localSets.has(name) && state.loadedKey.get(name) !== wantedKey(count)
  );
}

async function loadSelected() {
  const recognizedOnly = $('recognizedOnly').checked;
  state.loading = true;
  refresh();
  try {
    for (const [cat, count] of staleSets()) {
      setStatus($('loadStatus'), `fetching ${cat}…`);
      const drawings = await fetchDrawings(
        cat,
        count,
        ({ receivedBytes, drawings: got }) => {
          showProgress(`${cat} — ${got.toLocaleString()} drawings (${(receivedBytes / 1024).toFixed(0)} KB)`, got / count);
        },
        { recognizedOnly }
      );
      state.drawings.set(cat, drawings);
      state.loadedKey.set(cat, wantedKey(count));
      if (drawings.length < count) {
        setStatus($('loadStatus'), `${cat}: only ${drawings.length.toLocaleString()} ${recognizedOnly ? 'recognized ' : ''}drawings available`);
      }
      renderChips();
    }
    const total = totalDrawings();
    setStatus($('loadStatus'), `${total.toLocaleString()} drawings ready across ${state.drawings.size} set${state.drawings.size === 1 ? '' : 's'}`);
  } catch (err) {
    setStatus($('loadStatus'), `error: ${err.message}`, true);
  } finally {
    state.loading = false;
    hideProgress();
    refresh();
  }
}

async function loadLocalFiles(files) {
  const recognizedOnly = $('recognizedOnly').checked;
  for (const file of files) {
    const name = file.name.replace(/\.bin$/i, '');
    try {
      const drawings = await parseLocalFile(file, defaultCount(), recognizedOnly);
      if (!drawings.length) throw new Error('no drawings parsed — is this a Quick Draw .bin file?');
      state.drawings.set(name, drawings);
      state.selected.set(name, drawings.length);
      state.localSets.add(name);
      state.loadedKey.set(name, 'local');
    } catch (err) {
      setStatus($('loadStatus'), `error in ${file.name}: ${err.message}`, true);
      refresh();
      return;
    }
  }
  setStatus($('loadStatus'), `${totalDrawings().toLocaleString()} drawings ready across ${state.drawings.size} set${state.drawings.size === 1 ? '' : 's'}`);
  refresh();
}

function totalDrawings() {
  let n = 0;
  for (const d of state.drawings.values()) n += d.length;
  return n;
}

// ---------- target picture & adjustments ----------

function currentAdjust() {
  return {
    brightness: Number($('brightness').value) / 100,
    contrast: Number($('contrast').value) / 100,
    gamma: Number($('gamma').value) / 100,
  };
}

async function setTarget(file) {
  if (!file || !file.type.startsWith('image/')) return;
  state.targetFile = file;
  state.targetName = file.name.replace(/\.\w+$/, '');

  const bmp = await createImageBitmap(file);
  const maxW = 246;
  const scale = Math.min(1, maxW / bmp.width, 200 / bmp.height);
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = $('targetThumb');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  state.thumbBase = ctx.getImageData(0, 0, w, h);
  canvas.hidden = false;
  $('targetHint').hidden = true;
  $('targetAdjust').hidden = false;
  applyThumbAdjust();
  refresh();
}

// The thumbnail shows exactly what the matcher will see (same LUT), applied
// per channel so the picture stays recognizable.
function applyThumbAdjust() {
  if (!state.thumbBase) return;
  const adj = currentAdjust();
  $('brightnessVal').textContent = String(Math.round(adj.brightness * 100));
  $('contrastVal').textContent = adj.contrast.toFixed(1);
  $('gammaVal').textContent = adj.gamma.toFixed(1);

  const lut = makeAdjustLUT(adj);
  const src = state.thumbBase.data;
  const out = new ImageData(state.thumbBase.width, state.thumbBase.height);
  for (let p = 0; p < src.length; p += 4) {
    out.data[p] = lut[src[p]];
    out.data[p + 1] = lut[src[p + 1]];
    out.data[p + 2] = lut[src[p + 2]];
    out.data[p + 3] = src[p + 3];
  }
  $('targetThumb').getContext('2d').putImageData(out, 0, 0);
}

// ---------- building ----------

const STAGE_LABELS = {
  raster: 'inking thumbnails',
  cells: 'sampling target',
  match: 'placing tiles',
};

async function build() {
  const drawings = [];
  const ranges = [];
  for (const [name, set] of state.drawings) {
    ranges.push({ name, start: drawings.length, end: drawings.length + set.length });
    drawings.push(...set);
  }
  if (!drawings.length || !state.targetFile) return;

  state.building = true;
  state.result = null;
  refresh();
  setStatus($('buildStatus'), '');

  let worker;
  try {
    const bitmap = await createImageBitmap(state.targetFile);
    const params = {
      maxTiles: Math.max(4, Number($('maxTiles').value) || 800),
      reso: Math.min(16, Math.max(2, Number($('reso').value) || 7)),
      minDupeDist: Math.max(0, Number($('minDupe').value) || 0),
      doflops: $('doflops').checked,
      dupesOK: $('dupesOK').checked,
      invert: $('invert').checked,
      quality: $('quality').value,
      adjust: currentAdjust(),
    };

    worker = new Worker(new URL('./mosaic-worker.js', import.meta.url), { type: 'module' });
    const started = performance.now();

    const result = await new Promise((resolve, reject) => {
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'stage') showProgress(STAGE_LABELS[m.stage] ?? m.stage, 0);
        else if (m.type === 'progress') showProgress(`${STAGE_LABELS[m.stage] ?? m.stage} — ${m.done.toLocaleString()} / ${m.total.toLocaleString()}`, m.done / m.total);
        else if (m.type === 'done') resolve(m);
        else if (m.type === 'error') reject(new Error(m.message));
      };
      worker.onerror = (e) => reject(new Error(e.message || 'worker failed'));
      worker.postMessage({ drawings, bitmap, params }, [bitmap]);
    });

    state.result = result;
    state.buildDrawings = drawings;
    state.buildRanges = ranges;
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    setStatus(
      $('buildStatus'),
      `${result.hcells} × ${result.vcells} tiles · ${(result.hcells * result.vcells).toLocaleString()} doodles placed · match reso ${result.reso}×${result.reso} · ${secs}s`
    );
    redrawPreview();
  } catch (err) {
    setStatus($('buildStatus'), `error: ${err.message}`, true);
  } finally {
    worker?.terminate();
    state.building = false;
    hideProgress();
    refresh();
  }
}

function redrawPreview() {
  if (!state.result) return;
  const cellsize = Math.max(4, Number($('cellsize').value) || 20);
  renderPreview($('preview'), state.result, state.buildDrawings, cellsize);
  $('sheet').hidden = false;
  $('emptyState').hidden = true;
}

// ---------- plot / SVG export ----------

function plotOpts() {
  const key = $('paper').value;
  const paper = PAPERS[key];
  const paperW = key === 'custom' ? Math.max(20, Number($('paperW').value) || 210) : paper.w;
  const paperH = key === 'custom' ? Math.max(20, Number($('paperH').value) || 297) : paper.h;
  return {
    paperW,
    paperH,
    orientation: $('orientation').value,
    marginMM: Math.max(0, Number($('marginMM').value) || 0),
  };
}

function updatePlotInfo() {
  $('customPaper').hidden = $('paper').value !== 'custom';
  if (!state.result) {
    setStatus($('plotInfo'), '');
    return;
  }
  const layout = computeLayout(state.result, plotOpts());
  if (layout.tile <= 0) {
    setStatus($('plotInfo'), 'margins leave no room on this paper', true);
    return;
  }
  const layers = assignLayers(state.result, $('penLayers').value, state.buildRanges ?? []);
  setStatus(
    $('plotInfo'),
    `tile ${layout.tile.toFixed(2)} mm · mosaic ${layout.w.toFixed(0)} × ${layout.h.toFixed(0)} mm on ` +
      `${layout.pw.toFixed(0)} × ${layout.ph.toFixed(0)} mm` +
      (layers.length > 1 ? ` · ${layers.map((l) => `${l.label} ${l.cellIdxs.length}`).join(' / ')}` : '')
  );
}

function exportSVG() {
  if (!state.result) return;
  try {
    const layout = computeLayout(state.result, plotOpts());
    const layers = assignLayers(state.result, $('penLayers').value, state.buildRanges ?? []);
    const svg = buildSVG(state.result, state.buildDrawings, { layout, layers });
    const sets = [...state.drawings.keys()].join('_').replaceAll(' ', '-') || 'mosaic';
    downloadSVG(svg, `${sets}_${state.targetName}_${state.result.hcells}x${state.result.vcells}.svg`);
  } catch (err) {
    setStatus($('plotInfo'), `error: ${err.message}`, true);
  }
}

// ---------- wiring ----------

function refresh() {
  syncCatCards();
  renderChips();
  $('loadBtn').disabled = state.loading || state.building || staleSets().length === 0;
  $('buildBtn').disabled = state.building || state.loading || state.drawings.size === 0 || !state.targetFile;
  $('svgBtn').disabled = !state.result || state.building;
  updatePlotInfo();
}

$('catBrowse').addEventListener('click', openCatModal);
$('modalDone').addEventListener('click', closeCatModal);
$('modalSearch').addEventListener('input', filterCatGrid);
$('catModal').addEventListener('click', (e) => {
  if (e.target === $('catModal')) closeCatModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('catModal').hidden) closeCatModal();
});
$('catGrid').addEventListener('mouseleave', cancelPeek);
$('loadBtn').addEventListener('click', loadSelected);
$('recognizedOnly').addEventListener('change', refresh);
$('binFile').addEventListener('change', (e) => loadLocalFiles([...e.target.files]));
$('targetFile').addEventListener('change', (e) => setTarget(e.target.files[0]));
$('buildBtn').addEventListener('click', build);
$('svgBtn').addEventListener('click', exportSVG);
$('cellsize').addEventListener('change', redrawPreview);

for (const id of ['brightness', 'contrast', 'gamma']) {
  $(id).addEventListener('input', applyThumbAdjust);
}
$('adjustReset').addEventListener('click', () => {
  $('brightness').value = 0;
  $('contrast').value = 100;
  $('gamma').value = 100;
  applyThumbAdjust();
});

for (const id of ['paper', 'orientation', 'marginMM', 'paperW', 'paperH', 'penLayers']) {
  $(id).addEventListener('change', updatePlotInfo);
}

const dropTargets = [$('targetDrop'), $('bed')];
for (const el of dropTargets) {
  el.addEventListener('dragover', (e) => {
    e.preventDefault();
    $('targetDrop').classList.add('over');
  });
  el.addEventListener('dragleave', () => $('targetDrop').classList.remove('over'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    $('targetDrop').classList.remove('over');
    const files = [...(e.dataTransfer?.files ?? [])];
    const bins = files.filter((f) => /\.bin$/i.test(f.name));
    if (bins.length) loadLocalFiles(bins);
    const image = files.find((f) => f.type.startsWith('image/'));
    if (image) setTarget(image);
  });
}

initCatGrid();
refresh();

// exposed for debugging / testing in the console
window.__qd = state;
