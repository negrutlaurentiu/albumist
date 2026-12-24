// Albumist Mobile: the service worker (a classic script; app.js registers it). It makes the app work offline after
// the first visit and receives photos shared from other Android apps. Nothing here talks to any server but the one
// that serves the app's own files.
//
// - install: every app file (FILES) is downloaded into the cache of this build, bypassing the HTTP cache. A file
//   that fails makes the whole install fail, so a half-cached build never takes over.
// - fetch: the app's own files are answered from that cache (cache first). Every other request goes to the network
//   untouched and is never stored: photos are never cached here (they live in OPFS/IndexedDB, see store/).
// - share: the manifest's share_target POSTs the shared files here. They are kept in a cache of their own, read
//   and emptied by import/picker.js (takeSharedFiles), and the app is opened on ./?shared=1. Any web page can POST
//   here too (a worker cannot tell who sent a navigation), so what waits is bounded across every hand-off:
//   MAX_SHARED files and MAX_SHARED_BYTES in all, the oldest hand-offs dropped first to make room for a new one.
// - update: a new build waits until every window of the old one is closed, so one window never mixes the files of
//   two builds. install.js offers "Update" and then sends {type: 'skip-waiting'}.
//
// The build id is stamped by the Pages workflow (the commit SHA). Left unstamped (a local copy of the source), the
// app's files are fetched network first and the cache is only the offline fallback, so edits show on reload.
// Inside the Android app (WebViewAssetLoader origin) the files already come from the APK: this worker does nothing.
'use strict';

const BUILD = 'ba0efafa5a50ff85af9cf5de8c4c5381f7a6bdee';
const DEV = BUILD.startsWith('__');
const APP_CACHE_PREFIX = 'albumist-app-';
const APP_CACHE = APP_CACHE_PREFIX + BUILD;
// import/picker.js reads every cache named SHARED_CACHE or starting with SHARED_CACHE + '-' (SHARED_CACHE there).
const SHARED_CACHE = 'albumist-shared';
const SHARE_FIELD = 'photos';            // manifest.webmanifest share_target.params.files[0].name
const MAX_SHARED = 1000;                 // import/picker.js MAX_SHARED; files waiting across all hand-offs
const MAX_SHARED_BYTES = 4 * 1024 ** 3;  // bytes waiting across all hand-offs (1000 phone photos of ~4 MB)
const SIZE_HEADER = 'X-Albumist-Size';
const NAME_MAX = 255;
// The desktop's library.SUPPORTED_EXT, as in the manifest's accept list and import/picker.js FILES_ACCEPT.
const PHOTO_EXT = ['.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp', '.tif', '.tiff'];
const IN_ANDROID_APP = self.location.hostname === 'appassets.androidplatform.net';

// Every file of the app, relative to this script, except the script itself ('./' is index.html).
// mobile/tests/sw.test.mjs fails when this list and the folder differ, and prints the list to paste here.
const FILES = [
  './',
  'app.js',
  'core/dates.js',
  'core/events.js',
  'core/exif.js',
  'core/formats.js',
  'core/gallery-index.js',
  'core/gallery-views.js',
  'core/geometry.js',
  'core/layout.js',
  'core/pyrt.js',
  'core/sha1.js',
  'core/slideshow-core.js',
  'data/formats.json',
  'export/jpegdpi.js',
  'export/render.js',
  'export/save.js',
  'export/video.js',
  'export/zip.js',
  'i18n.js',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-192.png',
  'icons/maskable-512.png',
  'import/decode.js',
  'import/gallery.js',
  'import/ingest.js',
  'import/picker.js',
  'install.js',
  'manifest.webmanifest',
  'store/db.js',
  'store/opfs.js',
  'store/photos.js',
  'store/project.js',
  'styles.css',
  'ui/add-photos.js',
  'ui/cell-sheet.js',
  'ui/editor.css',
  'ui/editor.js',
  'ui/export.js',
  'ui/gallery-grid.js',
  'ui/gallery-strings.js',
  'ui/gallery.css',
  'ui/gallery.js',
  'ui/home.js',
  'ui/missing-photos.js',
  'ui/new-album.js',
  'ui/video.js',
  'vendor/mediabunny.LICENSE.txt',
  'vendor/mediabunny.min.mjs',
];

const SCOPE = new URL('./', self.location.href).href;
const INDEX = SCOPE;
const INDEX_FILE = new URL('index.html', SCOPE).href;
const SHARE_URL = new URL('share', SCOPE).href;
const APP_URLS = new Set(FILES.map((f) => new URL(f, SCOPE).href));

// ---------------------------------------------------------------- install and activate

async function precache() {
  const cache = await caches.open(APP_CACHE);
  await Promise.all(FILES.map(async (f) => {
    const url = new URL(f, SCOPE).href;
    const res = await fetch(new Request(url, { cache: 'reload', credentials: 'same-origin' }));
    if (!res.ok) throw new Error(`precache ${f}: HTTP ${res.status}`);
    await cache.put(url, await plain(res));
  }));
}

/** A redirected response cannot answer a navigation; keep its body and headers only. */
async function plain(res) {
  if (!res.redirected) return res;
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}

async function dropOldBuilds() {
  for (const name of await caches.keys()) {
    if (name.startsWith(APP_CACHE_PREFIX) && name !== APP_CACHE) await caches.delete(name);
  }
}

self.addEventListener('install', (event) => {
  if (IN_ANDROID_APP) return;
  event.waitUntil(precache().catch((err) => {
    console.error('[albumist] offline copy not saved, this version is not installed', err);
    throw err;
  }));
});

self.addEventListener('activate', (event) => {
  // claim: on the very first visit the open window starts using the offline copy at once (there is no older build
  // it could be mixed with; an update only activates once the old build's windows are gone or on "Update")
  event.waitUntil(dropOldBuilds().then(() => self.clients.claim()));
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'skip-waiting') self.skipWaiting();
});

// ---------------------------------------------------------------- fetch

/** The cache key of an app file, or null when the request is not for one (then it is left to the network). */
function appKey(request, url) {
  if (request.mode === 'navigate') {
    const page = url.origin + url.pathname;
    return page === INDEX || page === INDEX_FILE ? INDEX : null;
  }
  if (url.search) return null;
  return APP_URLS.has(url.href) ? url.href : null;
}

async function cacheFirst(key, request) {
  const cache = await caches.open(APP_CACHE);
  const hit = await cache.match(key);
  if (hit) return hit;
  // the offline copy lost this file (storage cleared under the worker): the network, and keep it again
  const res = await fetch(request);
  if (res.ok) {
    try {
      await cache.put(key, await plain(res.clone()));
    } catch (err) {
      console.warn('[albumist] app file not saved for offline use', key, err);
    }
  }
  return res;
}

async function networkFirst(key, request) {
  const cache = await caches.open(APP_CACHE);
  try {
    const res = await fetch(request, { cache: 'no-cache' });
    if (res.ok) await cache.put(key, await plain(res.clone()));
    return res;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  if (IN_ANDROID_APP) return;
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.method === 'POST' && url.origin + url.pathname === SHARE_URL) {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== 'GET') return;
  const key = appKey(request, url);
  if (!key) return;
  event.respondWith(DEV ? networkFirst(key, request) : cacheFirst(key, request));
});

// ---------------------------------------------------------------- share target (Android)

function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

/** A shared file the app can use: a non-empty image by type or by the desktop's photo extensions. */
function isPhoto(f) {
  return !!f && typeof f === 'object' && typeof f.arrayBuffer === 'function' && f.size > 0
    && (String(f.type || '').startsWith('image/') || PHOTO_EXT.includes(extOf(String(f.name || ''))));
}

/** The shared name without folders or control characters (it names the photo and dates it, as on the desktop). */
function cleanName(name) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return base.slice(0, NAME_MAX) || 'photo.jpg';
}

function isSharedCache(name) {
  return name === SHARED_CACHE || name.startsWith(SHARED_CACHE + '-');
}

/** The hand-offs waiting for the page, oldest first: [{name, files, bytes}]. */
async function waitingShares() {
  const out = [];
  for (const name of await caches.keys()) {
    if (!isSharedCache(name)) continue;
    const cache = await caches.open(name);
    let files = 0;
    let bytes = 0;
    for (const req of await cache.keys()) {
      const res = await cache.match(req);
      if (!res) continue;
      const header = res.headers.get(SIZE_HEADER);   // absent on a hand-off an older build left
      const size = header === null ? NaN : Number(header);
      files += 1;
      bytes += Number.isFinite(size) && size >= 0 ? size : (await res.blob()).size;
    }
    const at = parseInt(name.slice(SHARED_CACHE.length + 1).split('-')[0], 36);
    out.push({ name, files, bytes, at: Number.isFinite(at) ? at : 0 });
  }
  return out.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : 1));
}

/** Drops the oldest hand-offs until `files` more files of `bytes` fit under the caps. */
async function makeRoom(files, bytes) {
  const waiting = await waitingShares();
  let n = waiting.reduce((sum, w) => sum + w.files, 0);
  let b = waiting.reduce((sum, w) => sum + w.bytes, 0);
  for (const w of waiting) {
    if (n + files <= MAX_SHARED && b + bytes <= MAX_SHARED_BYTES) break;
    await caches.delete(w.name);
    n -= w.files;
    b -= w.bytes;
    console.warn('[albumist] older shared photos dropped to make room for a new share:', w.files);
  }
}

async function receiveShare(request) {
  let stored = 0;
  try {
    const form = await request.formData();
    const all = form.getAll(SHARE_FIELD);
    const files = [];
    let bytes = 0;
    for (const f of all) {
      if (!isPhoto(f)) continue;
      if (files.length >= MAX_SHARED || bytes + f.size > MAX_SHARED_BYTES) break;
      files.push(f);
      bytes += f.size;
    }
    if (files.length < all.length) console.warn('[albumist] shared items left out (not photos, or over the limit):', all.length - files.length);
    if (files.length) {
      await makeRoom(files.length, bytes);
      const stamp = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      const name = SHARED_CACHE + '-' + stamp;
      const cache = await caches.open(name);
      const now = Date.now();
      for (const [i, f] of files.entries()) {
        const headers = new Headers({
          'Content-Type': f.type || 'application/octet-stream',
          'X-Albumist-Name': encodeURIComponent(cleanName(f.name)),
          'X-Albumist-Last-Modified': String(f.lastModified > 0 ? f.lastModified : now),
          [SIZE_HEADER]: String(f.size),
        });
        try {
          await cache.put(new URL(`shared/${stamp}/${i}`, SCOPE).href, new Response(f, { headers }));
          stored += 1;
        } catch (err) {
          // storage full: keep the files that fit, in order
          console.error('[albumist] shared photos kept:', stored, 'of', files.length, err);
          break;
        }
      }
      if (!stored) await caches.delete(name);
    }
  } catch (err) {
    console.error('[albumist] shared photos not received', err);
  }
  return Response.redirect(new URL('./?shared=' + (stored ? 1 : 0), SCOPE).href, 303);
}
