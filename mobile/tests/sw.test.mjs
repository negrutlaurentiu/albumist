// Unit tests for mobile/app/sw.js (precache, cache-first shell, share target, updates), manifest.webmanifest and
// icons/. The worker runs in a node:vm context with an in-memory Cache Storage and a fake network serving the
// app folder. Synthetic data only. Run: node --test "mobile/tests/**/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';
import vm from 'node:vm';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');
const SW_SRC = readFileSync(join(APP, 'sw.js'), 'utf8');
const ORIGIN = 'https://negrutlaurentiu.github.io';
const SCOPE = ORIGIN + '/albumist/app/';
const SHA = '0123abcd';

// ---------------------------------------------------------------- fakes

class FakeCache {
  constructor(storage) { this.storage = storage; this.map = new Map(); }
  static key(r) { return typeof r === 'string' ? r : r.url; }
  async match(r) {
    const v = this.map.get(FakeCache.key(r));
    return v ? new Response(v.body, { status: v.status, headers: v.headers }) : undefined;
  }
  async put(r, res) {
    if (this.storage.quota !== null && this.storage.stored >= this.storage.quota) {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    }
    this.storage.stored += 1;
    this.map.set(FakeCache.key(r), { body: await res.arrayBuffer(), status: res.status, headers: [...res.headers] });
  }
  async keys() { return [...this.map.keys()].map((u) => new Request(u)); }
  async delete(r) { return this.map.delete(FakeCache.key(r)); }
}

class FakeCaches {
  constructor() { this.byName = new Map(); this.quota = null; this.stored = 0; }
  async open(name) {
    if (!this.byName.has(name)) this.byName.set(name, new FakeCache(this));
    return this.byName.get(name);
  }
  async keys() { return [...this.byName.keys()]; }
  async has(name) { return this.byName.has(name); }
  async delete(name) { return this.byName.delete(name); }
}

const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
  '.html': 'text/html', '.webmanifest': 'application/manifest+json', '.mjs': 'text/javascript' };

/** The network: the app folder under /albumist/app/ on ORIGIN; `overrides` replace a file's body, `missing` 404s. */
function network() {
  const net = { calls: [], offline: false, overrides: new Map(), missing: new Set() };
  net.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    net.calls.push({ url, cache: init.cache || (typeof input === 'object' ? input.cache : undefined) });
    if (net.offline) throw new TypeError('Failed to fetch');
    const u = new URL(url);
    if (u.origin !== ORIGIN || !u.pathname.startsWith('/albumist/app/')) return new Response('not found', { status: 404 });
    const rel = u.pathname.slice('/albumist/app/'.length) || 'index.html';
    if (net.missing.has(rel)) return new Response('not found', { status: 404 });
    const ext = rel.slice(rel.lastIndexOf('.'));
    if (net.overrides.has(rel)) return new Response(net.overrides.get(rel), { headers: { 'Content-Type': MIME[ext] || 'text/plain' } });
    let body;
    try {
      body = readFileSync(join(APP, ...rel.split('/')));
    } catch {
      return new Response('not found', { status: 404 });
    }
    return new Response(body, { headers: { 'Content-Type': MIME[ext] || 'application/octet-stream' } });
  };
  return net;
}

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

/** sw.js in a fresh worker global. `stamp` replaces the build placeholder the way the Pages workflow does;
 * `limits` sets the share caps ({MAX_SHARED, MAX_SHARED_BYTES}) to small numbers. */
function worker({ stamp = SHA, scriptUrl = SCOPE + 'sw.js', caches = new FakeCaches(), net = network(), limits = {} } = {}) {
  const listeners = {};
  const location = new URL(scriptUrl);
  const g = {
    console: quiet, URL, Request, Response, Headers, FormData, File, Blob, DOMException, TextEncoder,
    caches, location, fetch: net.fetch,
    clients: { claim: async () => { g.claimed = true; } },
    skipWaiting: () => { g.skipped = true; return Promise.resolve(); },
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  };
  g.self = g;
  vm.createContext(g);
  let src = stamp === null ? SW_SRC : SW_SRC.replaceAll('__BUILD__', stamp);
  for (const [name, value] of Object.entries(limits)) {
    const re = new RegExp(`^const ${name} = [^;]+;`, 'm');
    assert.match(src, re, name);
    src = src.replace(re, `const ${name} = ${value};`);
  }
  vm.runInContext(src, g, { filename: 'sw.js' });
  const get = (name) => vm.runInContext(name, g);
  async function extendable(type, data) {
    const waits = [];
    for (const fn of listeners[type] || []) fn({ data, waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  }
  /** Dispatch a fetch event; resolves the worker's Response, or null when it let the request through. */
  async function fetchEvent(request) {
    let answer = null;
    for (const fn of listeners.fetch || []) fn({ request, respondWith: (p) => { answer = Promise.resolve(p); } });
    return answer ? await answer : null;
  }
  return { g, get, caches, net, listeners, install: () => extendable('install'), activate: () => extendable('activate'),
    message: (data) => extendable('message', data), fetchEvent };
}

// A navigation cannot be built with new Request() (mode "navigate" is refused), so it is a plain object.
const nav = (url) => ({ url, method: 'GET', mode: 'navigate' });
const get = (url) => new Request(url);

/** Every file under mobile/app as the worker names it: relative, '/'-separated, index.html as './', no sw.js. */
function appFiles(dir = APP) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...appFiles(p));
    else out.push(relative(APP, p).split(sep).join('/'));
  }
  return dir === APP ? out.filter((f) => f !== 'sw.js').map((f) => (f === 'index.html' ? './' : f)).sort() : out;
}

function pngInfo(path) {
  const b = readFileSync(path);
  assert.equal(b.toString('latin1', 1, 4), 'PNG', path);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), colorType: b[25] };
}

// ---------------------------------------------------------------- the file list and the build id

test('the precache list names every app file and nothing else', () => {
  const files = [...worker().get('FILES')];
  const want = appFiles();
  const sorted = [...files].sort();
  assert.deepEqual(files, sorted, 'keep FILES sorted');
  assert.deepEqual(sorted, want,
    'sw.js FILES differs from mobile/app; paste this list:\nconst FILES = [\n' + want.map((f) => `  '${f}',`).join('\n') + '\n];');
});

test('the build placeholder appears once, so stamping it cannot change anything else', () => {
  assert.equal(SW_SRC.split('__BUILD__').length, 2);
  assert.equal(worker().get('APP_CACHE'), 'albumist-app-' + SHA);
  assert.equal(worker().get('DEV'), false);
  assert.equal(worker({ stamp: null }).get('DEV'), true);
});

// ---------------------------------------------------------------- install and activate

test('install stores every app file, bypassing the HTTP cache, in the cache of this build', async () => {
  const w = worker();
  await w.install();
  assert.deepEqual(await w.caches.keys(), ['albumist-app-' + SHA]);
  const cache = await w.caches.open('albumist-app-' + SHA);
  const keys = (await cache.keys()).map((r) => r.url).sort();
  assert.deepEqual(keys, Array.from(w.get('FILES'), (f) => new URL(f, SCOPE).href).sort());
  assert.equal(w.net.calls.length, keys.length);
  assert.ok(w.net.calls.every((c) => c.cache === 'reload'), 'every precache request must bypass the HTTP cache');
  const index = await (await cache.match(SCOPE)).text();
  assert.match(index, /<div id="app"/);
});

test('install fails when one app file cannot be downloaded (the old build stays in charge)', async () => {
  const w = worker();
  w.net.missing.add('core/layout.js');
  await assert.rejects(w.install(), /core\/layout\.js: HTTP 404/);
  const w2 = worker();
  w2.net.offline = true;
  await assert.rejects(w2.install());
});

test('activate drops older builds, keeps shared photos and unrelated caches, and claims the page', async () => {
  const caches = new FakeCaches();
  for (const name of ['albumist-app-old1', 'albumist-app-' + SHA, 'albumist-shared-abc', 'albumist-shared', 'something-else']) {
    await caches.open(name);
  }
  const w = worker({ caches });
  await w.activate();
  assert.deepEqual((await caches.keys()).sort(), ['albumist-app-' + SHA, 'albumist-shared', 'albumist-shared-abc', 'something-else']);
  assert.equal(w.g.claimed, true);
});

test('only a skip-waiting message activates a waiting build', async () => {
  const w = worker();
  await w.message({ type: 'hello' });
  await w.message(null);
  assert.equal(w.g.skipped, undefined);
  await w.message({ type: 'skip-waiting' });
  assert.equal(w.g.skipped, true);
});

// ---------------------------------------------------------------- fetch

test('the app shell answers offline from the cache; everything else is left to the network', async () => {
  const w = worker();
  await w.install();
  w.net.offline = true;
  w.net.calls.length = 0;
  const index = /<div id="app"/;
  const served = [
    [nav(SCOPE), index],
    [nav(SCOPE + '?shared=1'), index],
    [nav(SCOPE + 'index.html'), index],
    [get(SCOPE + 'app.js'), /export function el\(/],
    [get(SCOPE + 'data/formats.json'), /"presets"/],
    [get(SCOPE + 'manifest.webmanifest'), /"share_target"/],
  ];
  for (const [req, body] of served) {
    const res = await w.fetchEvent(req);
    assert.ok(res, `${req.url} should be answered`);
    assert.equal(res.status, 200, req.url);
    assert.match(await res.text(), body, req.url);
  }
  assert.equal(w.net.calls.length, 0, 'nothing may reach the network for app files');
  const passed = [
    get(SCOPE + 'app.js?v=2'),                       // not the cached file
    get(SCOPE + 'photos/IMG_0001.jpg'),              // not an app file: never answered nor stored
    get(SCOPE + 'shared/abc/0'),                     // the share hand-off is read by the page, not served
    get('https://example.com/app.js'),              // another origin
    get(ORIGIN + '/albumist/'),                      // the site, outside the app
    nav(SCOPE + 'somewhere'),                        // a page the app does not have
    nav(ORIGIN + '/albumist/telefon.html'),
    new Request(SCOPE + 'app.js', { method: 'POST', body: 'x' }),
    new Request(SCOPE + 'app.js', { method: 'HEAD' }),
  ];
  for (const req of passed) assert.equal(await w.fetchEvent(req), null, `${req.method} ${req.url} should pass through`);
  assert.deepEqual(await w.caches.keys(), ['albumist-app-' + SHA], 'no other cache appears');
});

test('a stamped build keeps serving its own files even when the server has newer ones', async () => {
  const w = worker();
  await w.install();
  w.net.overrides.set('app.js', '// newer build');
  w.net.calls.length = 0;
  const res = await w.fetchEvent(get(SCOPE + 'app.js'));
  assert.match(await res.text(), /export function el\(/);
  assert.equal(w.net.calls.length, 0);
});

test('a stamped build fetches and re-stores a file its cache lost', async () => {
  const w = worker();
  await w.install();
  const cache = await w.caches.open('albumist-app-' + SHA);
  await cache.delete(SCOPE + 'styles.css');
  const res = await w.fetchEvent(get(SCOPE + 'styles.css'));
  assert.equal(res.status, 200);
  assert.ok(await cache.match(SCOPE + 'styles.css'), 'the file is back in the cache');
  w.net.offline = true;
  assert.equal((await w.fetchEvent(get(SCOPE + 'styles.css'))).status, 200);
});

test('an unstamped (local source) build goes to the network first and falls back to the cache offline', async () => {
  const w = worker({ stamp: null });
  await w.install();
  w.net.overrides.set('app.js', '// edited');
  assert.equal(await (await w.fetchEvent(get(SCOPE + 'app.js'))).text(), '// edited');
  w.net.offline = true;
  assert.equal(await (await w.fetchEvent(get(SCOPE + 'app.js'))).text(), '// edited', 'the last good copy offline');
  assert.match(await (await w.fetchEvent(nav(SCOPE + '?shared=1'))).text(), /<div id="app"/);
  assert.equal(await w.fetchEvent(get(SCOPE + 'photo.jpg')), null, 'still nothing but app files');
});

test('inside the Android app (files served from the APK) the worker stores and answers nothing', async () => {
  const w = worker({ scriptUrl: 'https://appassets.androidplatform.net/assets/app/sw.js' });
  await w.install();
  assert.deepEqual(await w.caches.keys(), []);
  assert.equal(w.net.calls.length, 0);
  assert.equal(await w.fetchEvent(nav('https://appassets.androidplatform.net/assets/app/')), null);
  assert.equal(await w.fetchEvent(get('https://appassets.androidplatform.net/assets/app/app.js')), null);
});

// ---------------------------------------------------------------- share target

function shareRequest(entries) {
  const form = new FormData();
  for (const [field, value] of entries) form.append(field, value);
  return new Request(SCOPE + 'share', { method: 'POST', body: form });
}

const jpeg = (name, opts = {}) => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], name, { type: 'image/jpeg', ...opts });

test('a share is kept, in order, in the hand-off cache import/picker.js reads, then the app opens', async () => {
  const w = worker();
  const before = Date.now();
  const req = shareRequest([
    ['title', 'Vacanța'],                                                         // text fields are not declared: ignored
    ['photos', jpeg('IMG_20240101_101010.jpg', { lastModified: 1704103810000 })],
    ['photos', new File([new Uint8Array([1, 2, 3])], 'PXL_20231224_183000123.heic', { type: '' })],
    ['photos', new File(['not a photo'], 'notes.txt', { type: 'text/plain' })],
    ['photos', new File([], 'empty.jpg', { type: 'image/jpeg' })],
    ['photos', new File([new Uint8Array([9])], 'DCIM/Camera/Sunset\u0007 at sea.png', { type: 'image/png', lastModified: 1 })],
  ]);
  const res = await w.fetchEvent(req);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), SCOPE + '?shared=1');

  const names = await w.caches.keys();
  assert.equal(names.length, 1);
  assert.match(names[0], /^albumist-shared-[a-z0-9]+-[a-z0-9]+$/);
  const cache = await w.caches.open(names[0]);
  const keys = await cache.keys();
  assert.equal(keys.length, 3);
  assert.ok(keys.every((r) => r.url.startsWith(SCOPE + 'shared/')));

  // the page side: import/picker.js reads the same cache
  const saved = { caches: globalThis.caches, location: globalThis.location };
  globalThis.caches = w.caches;
  globalThis.location = { origin: ORIGIN };
  try {
    const picker = await import('../app/import/picker.js');
    assert.equal(picker.SHARED_CACHE, w.get('SHARED_CACHE'));
    assert.equal(picker.MAX_SHARED, w.get('MAX_SHARED'));
    assert.equal(await picker.countShared(), 3);
    const files = await picker.takeSharedFiles();
    assert.deepEqual(files.map((f) => f.name), ['IMG_20240101_101010.jpg', 'PXL_20231224_183000123.heic', 'Sunset at sea.png']);
    assert.deepEqual(files.map((f) => f.type), ['image/jpeg', 'application/octet-stream', 'image/png']);
    // multipart/form-data carries no file date, so a shared file is dated by the share (the uncertain last source,
    // after EXIF and the file name)
    for (const f of files) assert.ok(f.lastModified >= before && f.lastModified <= Date.now(), f.name);
    assert.deepEqual([...new Uint8Array(await files[0].arrayBuffer())], [0xff, 0xd8, 0xff, 0xd9]);
    assert.deepEqual(await w.caches.keys(), [], 'taking the files empties the hand-off');
  } finally {
    globalThis.caches = saved.caches;
    globalThis.location = saved.location;
  }
});

test('a share with nothing usable stores nothing and still opens the app', async () => {
  const cases = [
    [['photos', new File(['x'], 'doc.pdf', { type: 'application/pdf' })]],
    [['text', 'https://example.com/']],
    [],
  ];
  for (const entries of cases) {
    const w = worker();
    const res = await w.fetchEvent(shareRequest(entries));
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('Location'), SCOPE + '?shared=0');
    assert.deepEqual(await w.caches.keys(), []);
  }
  const broken = worker();
  const res = await broken.fetchEvent(new Request(SCOPE + 'share', {
    method: 'POST', body: 'garbage', headers: { 'Content-Type': 'multipart/form-data; boundary=x' },
  }));
  assert.equal(res.headers.get('Location'), SCOPE + '?shared=0');
});

test('a share keeps the photos that fit when storage runs out, and at most MAX_SHARED', async () => {
  const caches = new FakeCaches();
  caches.quota = 2;
  const w = worker({ caches });
  const res = await w.fetchEvent(shareRequest([1, 2, 3, 4].map((i) => ['photos', jpeg(`a${i}.jpg`)])));
  assert.equal(res.headers.get('Location'), SCOPE + '?shared=1');
  const [name] = await caches.keys();
  assert.equal((await (await caches.open(name)).keys()).length, 2);

  const big = worker();
  const max = big.get('MAX_SHARED');
  await big.fetchEvent(shareRequest(Array.from({ length: max + 5 }, (_, i) => ['photos', jpeg(`b${i}.jpg`)])));
  const [bigName] = await big.caches.keys();
  assert.equal((await (await big.caches.open(bigName)).keys()).length, max);
});

test('what waits stays bounded however many shares arrive: the oldest hand-offs make room', async () => {
  // any web page can POST to the share address, so caps per share alone would let posts pile up
  const pic = (name, n = 4) => new File([new Uint8Array(n).fill(0xff)], name, { type: 'image/jpeg' });
  const waiting = async (caches) => {
    const out = [];
    for (const name of (await caches.keys()).sort()) out.push((await (await caches.open(name)).keys()).length);
    return out;
  };
  const cases = [
    // [limits, shares (file counts; 4 bytes each), files left waiting per hand-off, oldest first]
    [{}, [3, 2], [3, 2]],
    [{ MAX_SHARED: 4 }, [3, 3], [3]],
    [{ MAX_SHARED: 4 }, [2, 1, 3], [1, 3]],
    [{ MAX_SHARED: 4 }, [6], [4]],
    [{ MAX_SHARED_BYTES: 10 }, [4], [2]],
    [{ MAX_SHARED_BYTES: 10 }, [2, 1], [1]],
  ];
  for (const [limits, shares, want] of cases) {
    const caches = new FakeCaches();
    const w = worker({ caches, limits });
    let k = 0;
    for (const n of shares) {
      const res = await w.fetchEvent(shareRequest(Array.from({ length: n }, () => ['photos', pic(`p${k++}.jpg`)])));
      assert.equal(res.headers.get('Location'), SCOPE + '?shared=1');
      await new Promise((r) => setTimeout(r, 3)); // hand-off names carry the time
    }
    assert.deepEqual(await waiting(caches), want, JSON.stringify([limits, shares]));
  }
  // a hand-off left by an older build (no size header) is measured from its bytes
  const caches = new FakeCaches();
  const old = await caches.open('albumist-shared-0-old');
  await old.put(SCOPE + 'shared/old/0', new Response(new Uint8Array(8), { headers: { 'Content-Type': 'image/jpeg' } }));
  const w = worker({ caches, limits: { MAX_SHARED_BYTES: 10 } });
  await w.fetchEvent(shareRequest([['photos', pic('new.jpg')]]));
  assert.deepEqual(await waiting(caches), [1]);
  assert.ok(!(await caches.has('albumist-shared-0-old')));
});

test('a GET to the share address is not treated as a share', async () => {
  const w = worker();
  assert.equal(await w.fetchEvent(get(SCOPE + 'share')), null);
});

// ---------------------------------------------------------------- manifest, icons, index.html

const MANIFEST_URL = SCOPE + 'manifest.webmanifest';
const manifest = JSON.parse(readFileSync(join(APP, 'manifest.webmanifest'), 'utf8'));

test('the manifest installs the app at /albumist/app/ as a standalone app', () => {
  const startUrl = new URL(manifest.start_url, MANIFEST_URL).href;
  assert.equal(startUrl, SCOPE);
  assert.equal(new URL(manifest.scope, MANIFEST_URL).href, SCOPE);
  assert.equal(new URL(manifest.id, new URL(startUrl).origin).href, SCOPE, 'id is resolved against the start URL origin');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.name, 'Albumist');
  assert.ok(manifest.short_name && manifest.short_name.length <= 12);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
});

test('every manifest icon exists at its declared size, with 192 and 512 for "any" and "maskable"', () => {
  const seen = new Set();
  for (const ic of manifest.icons) {
    const path = join(APP, ...ic.src.split('/'));
    assert.ok(existsSync(path), ic.src);
    const { w, h, colorType } = pngInfo(path);
    assert.equal(`${w}x${h}`, ic.sizes, ic.src);
    assert.equal(ic.type, 'image/png');
    if (ic.purpose === 'maskable') assert.equal(colorType, 2, `${ic.src}: a maskable icon is opaque (RGB)`);
    seen.add(`${ic.purpose}-${ic.sizes}`);
  }
  for (const want of ['any-192x192', 'any-512x512', 'maskable-192x192', 'maskable-512x512']) assert.ok(seen.has(want), want);
  const apple = pngInfo(join(APP, 'icons', 'apple-touch-icon.png'));
  assert.deepEqual([apple.w, apple.h, apple.colorType], [180, 180, 2], 'iOS needs an opaque 180 px icon');
});

test('the share target posts photos to the address and field the worker handles, with the same accept list', async () => {
  const st = manifest.share_target;
  const w = worker();
  assert.equal(new URL(st.action, MANIFEST_URL).href, w.get('SHARE_URL'));
  assert.ok(new URL(st.action, MANIFEST_URL).href.startsWith(SCOPE), 'the action must be inside the scope');
  assert.equal(st.method, 'POST');
  assert.equal(st.enctype, 'multipart/form-data');
  assert.equal(st.params.files.length, 1);
  assert.equal(st.params.files[0].name, w.get('SHARE_FIELD'));
  const picker = await import('../app/import/picker.js');
  const exts = picker.FILES_ACCEPT.split(',');
  assert.deepEqual(st.params.files[0].accept, ['image/*', ...exts]);
  assert.deepEqual([...w.get('PHOTO_EXT')], exts);
});

test('index.html links the manifest, the icons and install.js this folder provides', () => {
  const html = readFileSync(join(APP, 'index.html'), 'utf8');
  for (const ref of ['manifest.webmanifest', 'icons/icon-192.png', 'icons/apple-touch-icon.png', 'install.js']) {
    assert.ok(html.includes(`"${ref}"`), `index.html should reference ${ref}`);
    assert.ok(existsSync(join(APP, ...ref.split('/'))), ref);
  }
});

test('index.html declares the app CSP: own files only, no plugins, no <base> rewriting', () => {
  const html = readFileSync(join(APP, 'index.html'), 'utf8');
  const metas = [...html.matchAll(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g)];
  assert.equal(metas.length, 1, 'exactly one CSP meta');
  const policy = Object.fromEntries(metas[0][1].split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]));
  assert.deepEqual(policy, {
    'default-src': "'self'", 'img-src': "'self' blob:", 'worker-src': "'self'", 'base-uri': "'none'", 'object-src': "'none'",
  });
});
