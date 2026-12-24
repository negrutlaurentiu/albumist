// The page's side of the Android app's Gallery: the photo permission, the index of the photos on the phone, what the
// EXIF scan finds, and each photo as something ingest.js can import. Only the Android shell has it; everywhere else
// available() is false and the pickers do the job.
//
// The shell (mobile/android) answers on two channels:
//   window.AlbumistAndroid   galleryAccess(), galleryRequest(), gallerySettings(), galleryOpenPhotos(), freeSpace().
//                            Bridge calls block the page, so they carry no photos. The answer to the permission comes
//                            later, as the window event 'albumist:gallery-access', which is also sent every time the
//                            app returns.
//   GET /gallery/...         on the app's own origin: index, meta/<gen>/<from>, thumb/<id>, full/<id>, jpeg/<id>/<edge>.
//                            Real parameters are in the path: the shell never sees a query string (?v= is a cache key).
// Nothing here leaves the phone; tests/fakes/gallery.mjs plays the shell in the tests.

import { applyMeta, parseIndex } from '../core/gallery-index.js';
import { getSetting, setSetting } from '../store/db.js';
import { photoId } from './ingest.js';

const ROOT = '/gallery/';
const ACCESS_EVENT = 'albumist:gallery-access';
const JPEG_EDGE = 3000;          // decode.js's MASTER_EDGE: the most an album uses of a photo
const PREVIEW_EDGE = 1600;
const BUSY_MS = 300;             // the shell makes a few thumbnails and one JPEG at a time, and says 503 beyond that
const IDLE_MS = 1000;            // between two questions while the scan has nothing new
const SHORT_MS = 250;            // after a small batch: the scan is at work, asking at once would only bring crumbs
const FULL_BATCH = 500;

const NO_ACCESS = Object.freeze({ access: 'denied', location: false, ask: 'dialog', photosApp: false, sdk: 0 });

/**
 * Why the shell did not answer: 'denied' (no photo access), 'gone' (the photo is no longer on the phone), 'stale' (the
 * index changed: call loadIndex() again), 'busy', or 'failed' (the rest: a photo that could not be read or decoded).
 */
export class GalleryError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'GalleryError';
    this.code = code;
  }
}

const CODES = { 403: 'denied', 404: 'gone', 410: 'stale', 503: 'busy' };

// ---------------------------------------------------------------- the bridge

function bridge() {
  const b = globalThis.AlbumistAndroid;
  return b && typeof b.galleryAccess === 'function' ? b : null;
}

/** Whether this is the Android app with a Gallery (an older APK has the bridge without it). */
export const available = () => bridge() !== null;

function accessOf(value) {
  const v = value && typeof value === 'object' ? value : {};
  return {
    access: ['full', 'partial'].includes(v.access) ? v.access : 'denied',
    location: v.location === true,
    ask: ['all', 'picker', 'settings'].includes(v.ask) ? v.ask : 'dialog',
    photosApp: v.photosApp === true,
    sdk: Number.isInteger(v.sdk) ? v.sdk : 0,
  };
}

/**
 * The photo permission now: {access: 'full'|'partial'|'denied', location, ask, photosApp, sdk}. `ask` is what the user
 * meets next: 'dialog', 'all' (the dialog can still allow everything), 'picker' (it no longer can: use openSettings()
 * for "allow all") or 'settings' (Android asks no more). `sdk` is Android's level (34 = Android 14), 0 when unknown.
 */
export function access() {
  const b = bridge();
  if (!b) return { ...NO_ACCESS };
  try {
    return accessOf(JSON.parse(b.galleryAccess()));
  } catch (err) {
    console.error('[albumist] the photo permission could not be read', err);
    return { ...NO_ACCESS };
  }
}

/** Ask for the permission. Returns at once; the answer comes through onAccess(). */
export function requestAccess() {
  const b = bridge();
  if (b) b.galleryRequest();
}

/** Open Albumist's page in the phone's Settings. */
export function openSettings() {
  const b = bridge();
  if (b) b.gallerySettings();
}

/** Open Google Photos; false when it is not installed. */
export function openPhotosApp() {
  const b = bridge();
  return b ? b.galleryOpenPhotos() === true : false;
}

/**
 * `fn(access)` after every permission answer and every return to the app, also when nothing changed: with partial
 * access the user may have picked other photos. Returns the function that stops it.
 */
export function onAccess(fn) {
  const listener = (e) => fn(accessOf(e.detail));
  globalThis.addEventListener(ACCESS_EVENT, listener);
  return () => globalThis.removeEventListener(ACCESS_EVENT, listener);
}

/** Bytes the albums can still take, or null without the shell. The browser's own estimate ignores a full disk. */
export function freeSpace() {
  const b = bridge();
  const n = b && typeof b.freeSpace === 'function' ? Number(b.freeSpace()) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// ---------------------------------------------------------------- requests

/** Wait `ms`, or less when `signal` aborts. */
function wait(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(); return; }
    const stop = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', stop);
      resolve();
    };
    const timer = setTimeout(stop, ms);
    if (signal) signal.addEventListener('abort', stop);
  });
}

async function get(path, signal = null) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(ROOT + path, signal ? { signal } : {});
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new GalleryError('failed', `${path}: ${err && err.message}`);
    }
    if (res.ok) return res;
    if (res.status !== 503 || attempt > 0) throw new GalleryError(CODES[res.status] || 'failed', `${path}: HTTP ${res.status}`);
    await wait(BUSY_MS, signal);
  }
}

async function getJson(path, signal) {
  const res = await get(path, signal);
  try {
    return await res.json();
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new GalleryError('failed', `${path}: ${err && err.message}`);
  }
}

// ---------------------------------------------------------------- the index

let last = null;                 // {gen, access, location, index}: the newest index this page read
const scanned = new WeakSet();   // the indexes whose EXIF scan was read to the end

/**
 * The photos on the phone (core/gallery-index.js). When nothing changed since the last call it is the same object, with
 * the dates and places already found, so a caller compares with === and keeps its groups.
 */
export async function loadIndex({ today } = {}) {
  const json = await getJson('index');
  if (last && last.gen === json.gen && last.access === json.access && last.location === json.location) return last.index;
  let index;
  try {
    index = parseIndex(json, { today });
  } catch (err) {
    throw new GalleryError('failed', `index: ${err && err.message}`);
  }
  last = { gen: json.gen, access: json.access, location: json.location, index };
  return index;
}

/**
 * Follow the shell's EXIF scan and write what it finds into `index` (dates and places). `onBatch({done, total,
 * changed})` after every answer that brought something: photos read so far, all of them, photos changed. Resolves when
 * the scan is over or `signal` aborts; the scan itself goes on in the shell. Rejects with GalleryError: after 'stale',
 * call loadIndex() and watch the index it gives.
 */
export async function watchMeta(index, { onBatch, signal = null } = {}) {
  const report = (batch) => { if (typeof onBatch === 'function') onBatch(batch); };
  if (scanned.has(index)) {
    report({ done: index.photos.length, total: index.photos.length, changed: 0 });
    return;
  }
  let from = 0;
  try {
    while (!(signal && signal.aborted)) {
      const json = await getJson(`meta/${index.gen}/${from}`, signal);
      if (signal && signal.aborted) return;
      const n = Array.isArray(json.rows) ? json.rows.length : 0;
      if (n) from = json.next;
      if (json.done) scanned.add(index);
      if (n || json.done) report({ done: from, total: json.total, changed: n ? applyMeta(index, json) : 0 });
      if (json.done) return;
      // before the first row too: on every visit but the first the shell only has to open its cache
      if (n < FULL_BATCH) await wait(n || !from ? SHORT_MS : IDLE_MS, signal);
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    if (err instanceof GalleryError && err.code === 'stale' && last && last.index === index) last = null;
    throw err;
  }
}

// ---------------------------------------------------------------- one photo

/** For <img src>: small, upright, cached by the WebView until the file changes. */
export const thumbUrl = (photo) => `${ROOT}thumb/${photo.id}?v=${photo.mtime}`;

/** For a full-screen look: an upright JPEG, whatever the photo's own format. */
export const previewUrl = (photo) => `${ROOT}jpeg/${photo.id}/${PREVIEW_EDGE}`;

async function readFile(path, photo, { type = '', atLeast = 1 } = {}) {
  const res = await get(path);
  let blob;
  try {
    blob = await res.blob();
  } catch (err) {
    throw new GalleryError('failed', `${path}: ${err && err.message}`);
  }
  // a photo cut in the middle still decodes, half grey: it must not reach the album
  if (blob.size < atLeast) throw new GalleryError('failed', `${path}: ${blob.size} of ${atLeast} bytes`);
  return new File([blob], photo.name, { type: type || blob.type || photo.type || '', lastModified: photo.mtime });
}

/**
 * openJpeg()'s picture as an ImageBitmap, or null when it does not load (openJpeg() then tells why). A Blob of it would
 * stay in a temporary file until the browser collects garbage, which it seldom does: an export of a large album filled
 * the phone with copies, and past the browser's limit for them the photos no longer opened.
 */
async function jpegBitmap(photo) {
  if (typeof Image !== 'function' || typeof createImageBitmap !== 'function') return null;
  const img = new Image();
  try {
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = `${ROOT}jpeg/${photo.id}/${JPEG_EDGE}`;
    });
    return await createImageBitmap(img);
  } catch {
    return null;
  } finally {
    img.removeAttribute('src');
  }
}

/** The `t` of core/gallery-index.js (a wall clock written as UTC) as [y, mo, d, h, mi, s]. */
function clockOf(t) {
  const d = new Date(t);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
}

/**
 * The photo for ingest(): its metadata now, its bytes only when ingest opens it. A date the phone read from the photo or
 * keeps in MediaStore goes along (`taken`), for a photo in which ingest finds none: the album then dates it as the
 * Gallery did. `ref` tells it where the photo is: the album then keeps no copy of it (store/photos.js).
 */
export function source(photo) {
  return {
    name: photo.name,
    size: photo.size,
    lastModified: photo.mtime,
    taken: photo.src === 'exif' || photo.src === 'taken' ? clockOf(photo.t) : null,
    ref: { id: photo.id, name: photo.name, size: photo.size, mtime: photo.mtime },
    open: () => readFile(`full/${photo.id}`, photo, { atLeast: photo.size }),
    openJpeg: () => readFile(`jpeg/${photo.id}/${JPEG_EDGE}`, photo, { type: 'image/jpeg' }),
    jpegBitmap: () => jpegBitmap(photo),
  };
}

/**
 * The media ids of the photos the album already has. The id costs a hash, so it is computed only for the photos whose
 * byte size is one of the album's: a few, in a library of tens of thousands. The album photos in `lost` (a Set of photo
 * ids) do not count: their pictures are missing, and importing them again brings them back. An album photo whose original
 * was moved or downloaded again is known by where it is now. Neither do the
 * placeholders of photos the page could not open (a shared HEIC): from here they come with a JPEG made by the phone.
 */
export function inAlbum(index, project, lost = new Set()) {
  const known = (project && project.photos) || {};
  const place = (id, size, mtime) => `${id}|${size}|${mtime}`;
  const refs = new Set(Object.values(known).filter((p) => p.ref && !lost.has(p.id)).map(({ ref }) => place(ref.id, ref.size, ref.mtime)));
  const sizes = new Set(Object.values(known).map((p) => p.size));
  const out = new Set();
  if (!sizes.size) return out;
  for (const p of index.photos) {
    if (!sizes.has(p.size)) continue;
    if (refs.has(place(p.id, p.size, p.mtime))) { out.add(p.id); continue; }
    const id = photoId(p.name, p.size, p.mtime);
    if (known[id] && !known[id].undecodable && !lost.has(id)) out.add(p.id);
  }
  return out;
}

// ---------------------------------------------------------------- the screen's state, per album

const stateKey = (pid) => `gallery:${pid}`;

/** What saveState() kept for this album: {ids: media ids, view, hideClutter, range}, with defaults for the rest. */
export async function loadState(pid) {
  const s = await getSetting(stateKey(pid));
  const v = s && typeof s === 'object' ? s : {};
  const range = v.range && typeof v.range === 'object' ? v.range : null;
  return {
    ids: Array.isArray(v.ids) ? v.ids.filter(Number.isSafeInteger) : [],
    view: typeof v.view === 'string' && v.view ? v.view : 'events',
    hideClutter: v.hideClutter !== false,
    range: range && { from: range.from ?? null, to: range.to ?? null },
  };
}

/** Keep the selection and the view, so a page Android closed comes back with them. `ids` is any iterable. */
export function saveState(pid, { ids = [], view = 'events', hideClutter = true, range = null } = {}) {
  return setSetting(stateKey(pid), { ids: [...ids], view, hideClutter, range: range && { from: range.from ?? null, to: range.to ?? null } });
}
