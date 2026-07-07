// Quick Draw binary format loading & parsing.
//
// Record layout (little-endian), same as unpack_drawing in the Python scripts:
//   uint64  key_id
//   char[2] countrycode
//   int8    recognized
//   uint32  timestamp
//   uint16  n_strokes
//   then per stroke: uint16 n_points, n_points x uint8 x, n_points x uint8 y

const HEADER_BYTES = 17;
const CACHE_NAME = 'qd-bins-v1';

export function binUrl(category) {
  // The plain bucket URL has no CORS headers; the GCS JSON API endpoint does.
  return (
    'https://storage.googleapis.com/storage/v1/b/quickdraw_dataset/o/' +
    encodeURIComponent(`full/binary/${category}.bin`) +
    '?alt=media'
  );
}

// Parse one drawing starting at `offset`. Returns { strokes, recognized, next }
// or null if the buffer doesn't yet contain the complete record.
function tryParseDrawing(bytes, view, offset) {
  if (offset + HEADER_BYTES > bytes.length) return null;
  const recognized = view.getInt8(offset + 10) !== 0;
  const nStrokes = view.getUint16(offset + 15, true);
  let p = offset + HEADER_BYTES;
  const strokes = [];
  for (let s = 0; s < nStrokes; s++) {
    if (p + 2 > bytes.length) return null;
    const nPoints = view.getUint16(p, true);
    p += 2;
    if (p + nPoints * 2 > bytes.length) return null;
    strokes.push({
      x: bytes.slice(p, p + nPoints),
      y: bytes.slice(p + nPoints, p + nPoints * 2),
    });
    p += nPoints * 2;
  }
  return { strokes, recognized, next: p };
}

// Parse up to maxDrawings from a complete (or truncated) buffer.
// A trailing partial record is silently ignored, like the Python
// generator stopping on struct.error. With recognizedOnly, drawings
// Google's classifier couldn't identify are skipped (they don't count
// toward maxDrawings).
export function parseDrawings(bytes, maxDrawings = Infinity, recognizedOnly = false) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const drawings = [];
  let offset = 0;
  while (drawings.length < maxDrawings) {
    const rec = tryParseDrawing(bytes, view, offset);
    if (!rec) break;
    if (!recognizedOnly || rec.recognized) drawings.push(rec.strokes);
    offset = rec.next;
  }
  return drawings;
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function openCache() {
  try {
    if (typeof caches === 'undefined') return null;
    return await caches.open(CACHE_NAME);
  } catch {
    return null; // Cache API unavailable (e.g. some private modes)
  }
}

async function readCache(cache, category) {
  if (!cache) return null;
  const hit = await cache.match(`/qd-bin/${encodeURIComponent(category)}`);
  if (!hit) return null;
  return {
    bytes: new Uint8Array(await hit.arrayBuffer()),
    complete: hit.headers.get('x-complete') === '1',
  };
}

async function writeCache(cache, category, bytes, complete) {
  if (!cache) return;
  try {
    await cache.put(
      `/qd-bin/${encodeURIComponent(category)}`,
      new Response(bytes, { headers: { 'x-complete': complete ? '1' : '0' } })
    );
  } catch {
    // quota exceeded etc. — caching is best-effort
  }
}

// Fetch `count` drawings for a category, streaming the bin file and aborting
// once enough records have arrived. Previously downloaded bytes are cached.
// onProgress({ receivedBytes, totalBytes, drawings })
export async function fetchDrawings(category, count, onProgress = () => {}, { recognizedOnly = false } = {}) {
  const cache = await openCache();
  const cached = await readCache(cache, category);
  if (cached) {
    const drawings = parseDrawings(cached.bytes, count, recognizedOnly);
    if (drawings.length >= count || cached.complete) {
      onProgress({ receivedBytes: cached.bytes.length, totalBytes: cached.bytes.length, drawings: drawings.length });
      return drawings;
    }
  }

  const controller = new AbortController();
  const res = await fetch(binUrl(category), { signal: controller.signal });
  if (!res.ok) throw new Error(`Download failed for "${category}" (HTTP ${res.status})`);
  const totalBytes = Number(res.headers.get('Content-Length')) || 0;

  const reader = res.body.getReader();
  const drawings = [];
  const received = []; // all chunks, for caching
  let receivedBytes = 0;
  let tail = new Uint8Array(0); // unparsed remainder across chunk boundaries
  let complete = false;

  while (true) {
    let done, value;
    try {
      ({ done, value } = await reader.read());
    } catch (err) {
      if (controller.signal.aborted) break; // our own early abort
      throw err;
    }
    if (done) {
      complete = true;
      break;
    }
    received.push(value);
    receivedBytes += value.length;

    const buf = concatBytes(tail, value);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let offset = 0;
    while (drawings.length < count) {
      const rec = tryParseDrawing(buf, view, offset);
      if (!rec) break;
      if (!recognizedOnly || rec.recognized) drawings.push(rec.strokes);
      offset = rec.next;
    }
    tail = buf.slice(offset);
    onProgress({ receivedBytes, totalBytes, drawings: drawings.length });

    if (drawings.length >= count) {
      controller.abort();
      break;
    }
  }

  const allBytes = new Uint8Array(receivedBytes);
  let pos = 0;
  for (const chunk of received) {
    allBytes.set(chunk, pos);
    pos += chunk.length;
  }
  if (!cached || allBytes.length > cached.bytes.length) {
    await writeCache(cache, category, allBytes, complete);
  }
  return drawings;
}

// Parse a locally supplied .bin file (drag & drop / file input).
export async function parseLocalFile(file, count, recognizedOnly = false) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return parseDrawings(bytes, count, recognizedOnly);
}

export async function clearBinCache() {
  try {
    if (typeof caches !== 'undefined') await caches.delete(CACHE_NAME);
  } catch {
    // ignore
  }
}
