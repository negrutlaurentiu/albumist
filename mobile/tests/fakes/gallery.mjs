// The Android shell's Gallery without Android: a bridge like `window.AlbumistAndroid` and answers for /gallery/*, with
// synthetic photos only. Contract: mobile/android J/GalleryHandler.java, J/GalleryAccess.java and app/import/gallery.js.
//
// In Node (unit tests):
//   const g = createFakeGallery({ photos: samplePhotos() });
//   const restore = g.install();        // globalThis.AlbumistAndroid, fetch and window events; call restore() at the end
//
// In a browser (the walk, or looking at the screen by hand) the state stays on the server, so the page and the walk see
// the same Gallery:
//   server:  const r = g.respond(url.pathname);  if (r) { res.writeHead(r.status, r.headers); res.end(r.body); }
//   page:    run bridgeScript() before the app's own scripts (CDP Page.addScriptToEvaluateOnNewDocument)
//   walk:    g.setAccess({access: 'partial'}), then evaluate `albumistFakeResume()` in the page: what onResume sends
//
// The "originals" are real, decodable JPEGs (a mosaic of 9x8 colours made from the id, so no two photos look alike)
// with their EXIF date and GPS, padded to the size the index gives.

const PAGE_ROWS = 2000;            // rows per /gallery/meta answer
const CONTROL = '/gallery-fake/';  // the bridge's own calls, made by bridgeScript() in a browser
const NO_STORE = { 'Cache-Control': 'no-store' };

const p2 = (n) => String(n).padStart(2, '0');

// ---------------------------------------------------------------- photos

/**
 * One photo as MediaStore would describe it; everything has a default but `id`.
 *   when   [y, mo, d, h, mi, s] wall clock; writes the EXIF date unless exif is false
 *   gps    [lat, lng], place: an index into the gallery's `places` (-1 none)
 *   takenMs (0 = null in MediaStore), mtimeMs, addedMs; bytes: the file itself instead of a made one
 *   allowed: false hides it while the access is partial
 */
export function fakePhoto(spec) {
  if (spec.made) return spec;
  const id = spec.id;
  const when = spec.when || null;
  const wall = when ? new Date(when[0], when[1] - 1, when[2], when[3] || 0, when[4] || 0, when[5] || 0).getTime() : 0;
  const w = spec.w ?? 1600, h = spec.h ?? 1200;
  const type = spec.type || 'image/jpeg';
  const mtimeMs = Math.floor((spec.mtimeMs ?? (wall ? wall + 2000 : Date.UTC(2026, 0, 2))) / 1000) * 1000;
  return {
    made: true,
    id,
    name: spec.name || `IMG_${id}.${type === 'image/heic' ? 'heic' : 'jpg'}`,
    path: spec.path ?? 'DCIM/Camera/',
    type, w, h,
    size: spec.size ?? (spec.bytes ? spec.bytes.length : Math.max(40000, Math.ceil(((w + 7) >> 3) * ((h + 7) >> 3) * 0.8) + 4000) + (id % 9973)),
    mtimeMs,
    takenMs: spec.takenMs ?? wall,
    addedMs: Math.floor((spec.addedMs ?? mtimeMs + 3000) / 1000) * 1000,   // MediaStore keeps whole seconds
    exif: when && spec.exif !== false
      ? `${String(when[0]).padStart(4, '0')}:${p2(when[1])}:${p2(when[2])} ${p2(when[3] || 0)}:${p2(when[4] || 0)}:${p2(when[5] || 0)}` : null,
    gps: spec.gps || null,
    place: spec.place ?? -1,
    bytes: spec.bytes || null,
    allowed: spec.allowed !== false,
  };
}

// [nameRo, nameEn, countryCode, countyRo], as /gallery/meta sends them
export const SAMPLE_PLACES = [
  ['București', 'Bucharest', 'RO', 'București'], ['Brașov', 'Brașov', 'RO', 'Brașov'],
  ['Sinaia', 'Sinaia', 'RO', 'Prahova'], ['Roma', 'Rome', 'IT', ''],
];

/**
 * A small library with one of each case the screen meets: a home city over the year, a mountain trip, a trip abroad,
 * Christmas, WhatsApp, screenshots, an old scan with no date, a HEIC and photos just downloaded from Google Photos.
 * `now` (ms) anchors the dates; the default is the device's clock, so "recently added" is never empty.
 */
export function samplePhotos({ now = Date.now(), perDay = 12 } = {}) {
  const today = new Date(now);
  const Y = today.getFullYear() - 1;      // a whole past year, so nothing is in the future
  const out = [];
  let id = 1000;
  const shoot = (n, [y, mo, d, h], gps, place, extra = {}) => {
    for (let i = 0; i < n; i++) {
      const when = [y, mo, d, h + Math.floor(i / 6), (i % 6) * 8, (i * 7) % 60];
      const name = `IMG_${y}${p2(mo)}${p2(d)}_${p2(when[3])}${p2(when[4])}${p2(when[5])}.jpg`;
      const portrait = i % 3 === 1;
      out.push(fakePhoto({
        id: (id += 1), name, when, place, gps: gps && [gps[0] + i * 0.0005, gps[1] - i * 0.0004],
        w: portrait ? 1200 : 1600, h: portrait ? 1600 : 1200, ...(typeof extra === 'function' ? extra(i, when) : extra),
      }));
    }
  };
  for (let m = 1; m <= 12; m++) shoot(3, [Y, m, 9, 17], [44.4268, 26.1025], 0);
  for (const d of [12, 13, 14]) shoot(perDay, [Y, 7, d, 10], [45.6427, 25.5887], 1);
  shoot(perDay / 2, [Y, 7, 13, 16], [45.35, 25.5514], 2);
  for (const d of [3, 4, 5, 6]) shoot(perDay, [Y, 9, d, 9], [41.9028, 12.4964], 3);
  shoot(perDay, [Y, 12, 25, 12], [44.4268, 26.1025], 0);
  shoot(8, [Y, 7, 13, 20], null, -1, (i) => ({
    name: `IMG-${Y}0713-WA${String(i).padStart(4, '0')}.jpg`, path: 'Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/',
    exif: false, takenMs: 0, w: 1200, h: 1600,
  }));
  shoot(5, [Y, 10, 2, 8], null, -1, (i, w) => ({
    name: `Screenshot_${w[0]}${p2(w[1])}${p2(w[2])}-${p2(w[3])}${p2(w[4])}${p2(w[5])}.jpg`, path: 'Pictures/Screenshots/', exif: false, w: 720, h: 1600,
  }));
  for (let i = 0; i < 4; i++) {
    out.push(fakePhoto({ id: (id += 1), name: `scan-${i + 1}.jpg`, path: 'Pictures/Scan/', takenMs: 0, mtimeMs: Date.UTC(Y, 4, 3, 10, 0, i) }));
  }
  shoot(1, [Y, 9, 4, 13], [41.9, 12.49], 3, { name: `IMG_${Y}0904_130000.heic`, type: 'image/heic' });
  shoot(6, [Y - 2, 8, 15, 11], [45.6427, 25.5887], 1, () => ({ path: 'Download/', mtimeMs: now - 3600e3, addedMs: now - 3600e3 }));
  return out;
}

// ---------------------------------------------------------------- the image files

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The EXIF block (little endian): camera, date and place, or null when there is nothing to say. */
function exifSegment({ exif, gps }) {
  if (!exif && !gps) return null;
  const text = (s) => [...s].map((c) => c.charCodeAt(0)).concat(0);
  const u16 = (n) => [n & 255, (n >> 8) & 255];
  const u32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
  const degrees = (v) => {
    const a = Math.abs(v), d = Math.floor(a), m = Math.floor((a - d) * 60);
    return [d, 1, m, 1, Math.round((a - d - m / 60) * 3600 * 10000), 10000].flatMap(u32);
  };
  // each entry: [tag, type (2 ascii, 4 long, 5 rational), count, bytes]
  const ifd = (entries, at) => {
    let data = at + 2 + entries.length * 12 + 4;
    const head = [...u16(entries.length)], tail = [];
    for (const [tag, type, count, bytes] of entries) {
      head.push(...u16(tag), ...u16(type), ...u32(count));
      if (bytes.length <= 4) {
        head.push(...bytes, ...Array(4 - bytes.length).fill(0));
      } else {
        head.push(...u32(data));
        tail.push(...bytes, ...(bytes.length % 2 ? [0] : []));
        data += bytes.length + (bytes.length % 2);
      }
    }
    return [...head, 0, 0, 0, 0, ...tail];
  };
  const ascii = (tag, s) => [tag, 2, s.length + 1, text(s)];
  const sub = exif ? [ascii(0x9003, exif)] : [];
  const place = gps ? [
    ascii(1, gps[0] < 0 ? 'S' : 'N'), [2, 5, 3, degrees(gps[0])], ascii(3, gps[1] < 0 ? 'W' : 'E'), [4, 5, 3, degrees(gps[1])],
  ] : [];
  const ifd0 = (a, b) => ifd([
    ascii(0x010f, 'Fake'), ascii(0x0110, 'Fake Phone'),
    ...(exif ? [[0x8769, 4, 1, u32(a)]] : []), ...(gps ? [[0x8825, 4, 1, u32(b)]] : []),
  ], 8);
  const subAt = 8 + ifd0(0, 0).length;
  const subBytes = exif ? ifd(sub, subAt) : [];
  const gpsAt = subAt + subBytes.length;
  const tiff = [0x49, 0x49, 42, 0, 8, 0, 0, 0, ...ifd0(subAt, gpsAt), ...subBytes, ...(gps ? ifd(place, gpsAt) : [])];
  const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  return [0xff, 0xe1, ((body.length + 2) >> 8) & 255, (body.length + 2) & 255, ...body];
}

/**
 * A baseline JPEG of w x h pixels showing 9x8 flat colours made from `seed`: every 8x8 block has only its DC value, so
 * a megapixel costs about 12 KB and no encoder is needed. `meta` {exif, gps} adds the EXIF block; `size` pads the
 * file (readers stop at the end-of-image marker).
 */
export function mosaicJpeg(w, h, seed, { meta = {}, size = 0 } = {}) {
  const rnd = mulberry32(seed * 2654435761);
  const hue = [100 + rnd() * 56, 100 + rnd() * 56];
  const tiles = Array.from({ length: 72 }, () => [60 + rnd() * 150, hue[0] + rnd() * 16 - 8, hue[1] + rnd() * 16 - 8].map((v) => Math.round(v) - 128));
  const out = [0xff, 0xd8, ...(exifSegment(meta) || [])];
  const seg = (marker, body) => out.push(0xff, marker, ((body.length + 2) >> 8) & 255, (body.length + 2) & 255, ...body);
  seg(0xdb, [0, ...Array(64).fill(8)]);                                                  // DC step 8 = one grey level
  seg(0xc0, [8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]);
  seg(0xc4, [0x00, 1, 0, 0, 7, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]); // DC sizes 0..8
  seg(0xc4, [0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00]);                // AC: end of block only
  seg(0xda, [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]);
  let acc = 0, bits = 0;
  const put = (value, n) => {
    acc = (acc << n) | value;
    bits += n;
    while (bits >= 8) {
      const b = (acc >> (bits - 8)) & 255;
      out.push(b);
      if (b === 0xff) out.push(0);   // byte stuffing
      bits -= 8;
      acc &= (1 << bits) - 1;
    }
  };
  const bw = (w + 7) >> 3, bh = (h + 7) >> 3;
  const last = [0, 0, 0];
  for (let y = 0; y < bh; y++) {
    const row = Math.floor((y * 8) / bh) * 9;
    for (let x = 0; x < bw; x++) {
      const tile = tiles[row + Math.floor((x * 9) / bw)];
      for (let c = 0; c < 3; c++) {
        const diff = tile[c] - last[c];
        last[c] = tile[c];
        const cat = diff === 0 ? 0 : 32 - Math.clz32(Math.abs(diff));
        if (cat === 0) put(0, 1);
        else if (cat === 8) put(0b11110, 5);
        else put(7 + cat, 4);        // 1000 .. 1110
        if (cat) put(diff > 0 ? diff : diff + (1 << cat) - 1, cat);
        put(0, 1);                   // end of block
      }
    }
  }
  if (bits) put((1 << (8 - bits)) - 1, 8 - bits);
  out.push(0xff, 0xd9);
  if (size && out.length > size) throw new Error(`fake photo ${seed}: ${out.length} bytes do not fit the declared size ${size}`);
  const bytes = new Uint8Array(Math.max(size, out.length));
  bytes.set(out);
  return bytes;
}

/** A file with a HEIC header and nothing to decode: what Chrome makes of any HEIC. */
function heicBytes(size) {
  const bytes = new Uint8Array(Math.max(size, 32));
  bytes.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63]);
  return bytes;
}

const fit = (w, h, edge) => {
  const k = Math.min(1, edge / Math.max(w, h));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
};

// ---------------------------------------------------------------- the gallery

function hash16(text) {
  let a = 0x811c9dc5, b = 0x1000193;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b) + i;
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/**
 * A Gallery over `photos` (fakePhoto specs or results). What a test can turn, at any time:
 *   setAccess({access, ask, location, photosApp, sdk})   the permission, without telling the page
 *   answers.push('partial' | {access, ask, ...})    what the next galleryRequest() ends in (default: full access)
 *   resume()                                        the event every onResume sends (Node; see bridgeScript in a browser)
 *   photos                                          push(fakePhoto(...)) or splice: the next /gallery/index has a new gen
 *   scan(n), scanPerCall                            how many files the EXIF scan has read; Infinity = all (default)
 *   fail(path, status, times)                       this path ("full/12", "index") answers `status`, `times` times
 *   truncate(id)                                    /gallery/full/<id> stops half way
 *   shared                                          [{url, name, ...}] for sharedFiles()
 *   log                                             every answered path, in order; settingsOpened, photosOpened: counts
 */
export function createFakeGallery({ photos = [], places = SAMPLE_PLACES, access = 'full', ask = 'dialog', location = true, photosApp = true, sdk = 36, scanPerCall = Infinity } = {}) {
  const state = { access, location, ask, photosApp, sdk };
  const failures = new Map();
  const cut = new Set();
  let built = null;                 // what the last /gallery/index described: {gen, byId, order}
  let scanned = 0;

  const g = {
    photos: photos.map((p) => fakePhoto(p)),
    places, scanPerCall, answers: [], shared: [], log: [], settingsOpened: 0, photosOpened: 0, cleared: 0,
    access: () => ({ ...state }),
    setAccess(patch) { Object.assign(state, patch); },
    fail(path, status, times = Infinity) { failures.set(path, { status, times }); },
    truncate(id) { cut.add(id); },
    scan(n) { scanned += n; },
    request() {
      const next = g.answers.length ? g.answers.shift() : 'full';
      const patch = typeof next === 'string' ? { access: next } : next;
      const guess = patch.access === 'partial' ? 'all' : patch.access === 'denied' ? 'settings' : state.ask;
      Object.assign(state, { ask: guess }, patch);
      return g.access();
    },
    respond,
    bridge: {
      galleryAccess: () => JSON.stringify(state),
      galleryRequest() { setTimeout(() => { g.request(); g.resume(); }, 0); }, // returns at once, like the shell's
      gallerySettings() { g.settingsOpened += 1; },
      galleryOpenPhotos() { g.photosOpened += 1; return state.photosApp; },
      freeSpace: () => g.freeSpace,
      sharedFiles: () => JSON.stringify(g.shared),
      clearShared() { g.cleared += 1; g.shared = []; },
    },
    /** fetch() for the app's own /gallery/ urls; anything else rejects, as a request leaving the phone would. */
    async fetch(url, init = {}) {
      const path = new URL(String(url && url.url ? url.url : url), 'https://appassets.androidplatform.net').pathname;
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      if (init.signal && init.signal.aborted) throw new DOMException('aborted', 'AbortError');
      const r = respond(path);
      if (!r) throw new TypeError(`Failed to fetch ${path}`);
      return new Response(r.body, { status: r.status, headers: r.headers });
    },
    resume() {
      if (typeof globalThis.dispatchEvent !== 'function') return;
      globalThis.dispatchEvent(new CustomEvent('albumist:gallery-access', { detail: g.access() }));
    },
    install,
  };

  function visible() {
    if (state.access === 'denied') return [];
    return g.photos.filter((p) => state.access === 'full' || p.allowed).sort((a, b) => b.id - a.id);
  }

  function index() {
    const list = visible();
    const types = [], buckets = [], bucketAt = new Map();
    const rows = list.map((p) => {
      if (!types.includes(p.type)) types.push(p.type);
      if (!bucketAt.has(p.path)) {
        bucketAt.set(p.path, buckets.length);
        // a bucket id is a signed 32-bit hash of the folder path, sent as text
        buckets.push([String(parseInt(hash16(p.path).slice(0, 8), 16) | 0), p.path.replace(/\/$/, '').split('/').pop() || '0', p.path]);
      }
      return [p.id, p.name, p.size, p.mtimeMs, p.takenMs, p.addedMs, p.w, p.h, bucketAt.get(p.path), types.indexOf(p.type)];
    });
    const gen = hash16(JSON.stringify([state.access, state.location, rows]));
    if (!built || built.gen !== gen) scanned = 0;
    // files without a MediaStore date first, then the newest: the order the scanner reads them in
    built = { gen, byId: new Map(list.map((p) => [p.id, p])), order: [...list.filter((p) => !p.takenMs), ...list.filter((p) => p.takenMs)] };
    return { v: 1, gen, access: state.access, location: state.location, types, buckets, rows };
  }

  function meta(gen, from) {
    if (!built || gen !== built.gen) return null;
    scanned += g.scanPerCall;
    const total = built.order.length;
    const ready = Math.min(total, scanned);
    const batch = built.order.slice(from, Math.min(ready, from + PAGE_ROWS));
    const named = {};
    const rows = batch.map((p) => {
      const gps = state.location ? p.gps : null;
      const place = gps && p.place >= 0 ? p.place : -1;
      if (place >= 0) named[place] = g.places[place];
      return [p.id, p.exif, gps ? gps[0] : null, gps ? gps[1] : null, place];
    });
    const next = from + batch.length;
    return { v: 1, next, total, done: next >= total, rows, places: named };
  }

  const answer = (status, headers = {}, body = null) => ({ status, headers, body });
  const json = (value) => answer(200, { 'Content-Type': 'application/json', ...NO_STORE }, JSON.stringify(value));

  function originalOf(p) {
    if (p.bytes) return p.bytes;
    return p.type === 'image/heic' ? heicBytes(p.size) : mosaicJpeg(p.w, p.h, p.id, { meta: p, size: p.size });
  }

  /** {status, headers, body} for a /gallery/ path (or the browser bridge's own calls), null for any other path. */
  function respond(pathname) {
    if (pathname.startsWith(CONTROL)) return control(pathname.slice(CONTROL.length));
    if (!pathname.startsWith('/gallery/')) return null;
    const path = pathname.slice('/gallery/'.length);
    g.log.push(path);
    const failure = failures.get(path);
    if (failure && failure.times > 0) {
      failure.times -= 1;
      return answer(failure.status);
    }
    if (state.access === 'denied') return answer(403);
    if (path === 'index') return json(index());
    let m = /^meta\/([0-9a-f]{16})\/(\d{1,9})$/.exec(path);
    if (m) {
      const body = meta(m[1], Number(m[2]));
      return body ? json(body) : answer(410);
    }
    m = /^(thumb|full)\/(\d{1,19})$/.exec(path) || /^(jpeg)\/(\d{1,19})\/(1600|3000)$/.exec(path);
    const p = m && built && built.byId.get(Number(m[2]));
    if (!p || !g.photos.includes(p)) return answer(404);     // not in the index, or deleted since
    if (m[1] === 'full') {
      const bytes = originalOf(p);
      return answer(200, { 'Content-Type': p.type, ...NO_STORE }, cut.has(p.id) ? bytes.slice(0, bytes.length >> 1) : bytes);
    }
    const [w, h] = fit(p.w || 1600, p.h || 1200, m[1] === 'thumb' ? 320 : Number(m[3]));
    const cache = m[1] === 'thumb' ? { 'Cache-Control': 'private, max-age=86400, immutable' } : NO_STORE;
    return answer(200, { 'Content-Type': 'image/jpeg', ...cache }, mosaicJpeg(w, h, p.id));
  }

  function control(call) {
    if (call === 'access') return json(g.access());
    if (call === 'request') return json(g.request());
    if (call === 'settings') { g.settingsOpened += 1; return json(null); }
    if (call === 'photos') { g.photosOpened += 1; return json(state.photosApp); }
    if (call === 'shared') return json(g.shared);
    if (call === 'clear') { g.bridge.clearShared(); return json(null); }
    return answer(404);
  }

  /** Put the bridge, fetch and window's event methods on `target`; returns the function that takes them off again. */
  function install(target = globalThis) {
    const events = new EventTarget();
    const mine = {
      AlbumistAndroid: g.bridge, fetch: g.fetch,
      ...(typeof target.addEventListener === 'function' ? {} : {
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        dispatchEvent: events.dispatchEvent.bind(events),
      }),
    };
    const saved = Object.keys(mine).map((k) => [k, Object.getOwnPropertyDescriptor(target, k)]);
    for (const [k, value] of Object.entries(mine)) Object.defineProperty(target, k, { value, configurable: true, writable: true });
    return () => {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(target, k, d);
        else delete target[k];
      }
    };
  }

  return g;
}

/**
 * The bridge for a page whose server answers with respond(): a script to run before the app's. Its calls are
 * synchronous requests, as the shell's bridge calls are. It adds to an existing window.AlbumistAndroid.
 */
export function bridgeScript() {
  return `(() => {
  const call = (name) => {
    const x = new XMLHttpRequest();
    x.open('GET', '${CONTROL}' + name, false);
    x.send();
    return x.responseText;
  };
  const tell = (detail) => window.dispatchEvent(new CustomEvent('albumist:gallery-access', { detail }));
  window.albumistFakeResume = () => tell(JSON.parse(call('access')));
  window.AlbumistAndroid = Object.assign(window.AlbumistAndroid || {}, {
    sharedFiles: () => call('shared'),
    clearShared() { call('clear'); },
    galleryAccess: () => call('access'),
    galleryRequest() { setTimeout(() => tell(JSON.parse(call('request'))), 50); },
    gallerySettings() { call('settings'); },
    galleryOpenPhotos: () => call('photos') === 'true',
  });
})();`;
}
