// export/save.js with stand-ins for the browser (document, navigator.share, wake lock) and for the Android app's
// bridge. ZipParts is covered with the ZIP writer in zip.test.mjs.
//
//   node --test mobile/tests/save.test.mjs

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  groupFiles, shareGroups, asFile, saveBlob, saveZip, shareFiles, canShareFiles, sendNative, setNativeBridge,
  nativeBridge, acquireWakeLock, withWakeLock, SHARE_GROUP,
} from '../app/export/save.js';

const saved = {};
function stub(name, value) {
  if (!(name in saved)) saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
afterEach(() => {
  for (const [name, desc] of Object.entries(saved)) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else delete globalThis[name];
    delete saved[name];
  }
  setNativeBridge(undefined);
});

const file = (name, size) => ({ name, blob: new Blob([new Uint8Array(size)], { type: 'image/jpeg' }) });

test('groupFiles: by count and by bytes, order kept, an oversized file alone', () => {
  const files = Array.from({ length: 45 }, (_, i) => file(`f${i}.jpg`, 10));
  assert.deepEqual(shareGroups(files).map((g) => g.length), [20, 20, 5]);
  assert.equal(SHARE_GROUP, 20);
  const sized = [file('a', 40), file('b', 40), file('c', 100), file('d', 10), file('e', 10)];
  assert.deepEqual(groupFiles(sized, { count: 10, bytes: 90 }).map((g) => g.map((f) => f.name).join('')), ['ab', 'c', 'de']);
  assert.deepEqual(groupFiles([]), []);
});

test('asFile turns {name, blob} into a File with its type', () => {
  const f = asFile(file('Pagina 001.jpg', 3));
  assert.ok(f instanceof File);
  assert.equal(f.name, 'Pagina 001.jpg');
  assert.equal(f.type, 'image/jpeg');
  assert.equal(f.size, 3);
  assert.equal(asFile(f), f);
});

test('saveBlob clicks a hidden <a download> and frees the URL later', async () => {
  const clicked = [];
  const body = { append: (a) => { a.parent = body; } };
  stub('document', {
    body,
    createElement: (tag) => ({ tag, click() { clicked.push({ href: this.href, download: this.download, hidden: this.hidden }); }, remove() { this.parent = null; } }),
  });
  const revoked = [];
  const realRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (u) => revoked.push(u);
  const timers = [];
  stub('setTimeout', (fn, ms) => { timers.push(ms); fn(); });
  try {
    assert.equal(await saveZip(new Blob(['x']), 'Album.zip', { bridge: null }), 'download');
  } finally {
    URL.revokeObjectURL = realRevoke;
  }
  assert.equal(clicked.length, 1);
  assert.equal(clicked[0].download, 'Album.zip');
  assert.equal(clicked[0].hidden, true);
  assert.match(clicked[0].href, /^blob:/);
  assert.deepEqual(revoked, [clicked[0].href]);
  assert.ok(timers[0] >= 10_000, 'the URL lives long enough for the download to start');
});

/** The Android app's bridge as a fake: collects what it is sent. */
function fakeBridge({ refuse = false, failChunk = false, share = 'ok' } = {}) {
  const b = {
    files: {}, staged: [], downloads: [], ended: [], titles: [],
    saveBegin(name, mime, size, target) {
      if (refuse) return '';
      const token = `t${Object.keys(b.files).length + 1}`;
      b.files[token] = { name, mime, size, target, chunks: [] };
      return token;
    },
    saveChunk(token, data) {
      if (failChunk) return false;
      b.files[token].chunks.push(data);
      return true;
    },
    saveEnd(token) {
      b.ended.push(token);
      const f = b.files[token];
      const bytes = Buffer.concat(f.chunks.map((c) => Buffer.from(c, 'base64')));
      if (bytes.length !== f.size) return 'error:size';
      (f.target === 'share' ? b.staged : b.downloads).push({ name: f.name, mime: f.mime, bytes });
      return 'ok';
    },
    shareStaged(title) {
      b.titles.push(title);
      return share;
    },
  };
  return b;
}

test('the Android bridge gets the file in base64 chunks, whole', async () => {
  const bridge = fakeBridge();
  const big = new Uint8Array(1_300_000).map((_, i) => (i * 7) & 0xff);
  assert.equal(await saveBlob(new Blob([big], { type: 'application/zip' }), 'Album.zip', { bridge }), 'native');
  assert.equal(bridge.files.t1.chunks.length, 3, '512 KB per call');
  assert.deepEqual(bridge.downloads.map((d) => [d.name, d.mime]), [['Album.zip', 'application/zip']]);
  assert.deepEqual(new Uint8Array(bridge.downloads[0].bytes), big);
});

test('the Android bridge: refusals and failures become native_failed errors', async () => {
  await assert.rejects(sendNative(fakeBridge({ refuse: true }), new Blob(['x']), 'a.zip', 'downloads'), { code: 'native_failed' });
  const failing = fakeBridge({ failChunk: true });
  await assert.rejects(sendNative(failing, new Blob(['x']), 'a.zip', 'downloads'), { code: 'native_failed' });
  assert.deepEqual(failing.ended, ['t1'], 'a failed transfer is closed');
});

test('shareFiles through the bridge stages every file, then opens one share sheet', async () => {
  const bridge = fakeBridge();
  const res = await shareFiles([file('a.jpg', 3), file('b.jpg', 4)], { title: 'Vară', bridge });
  assert.equal(res, 'shared');
  assert.deepEqual(bridge.staged.map((f) => f.name), ['a.jpg', 'b.jpg']);
  assert.deepEqual(bridge.titles, ['Vară']);
  assert.equal(await shareFiles([file('c.jpg', 1)], { bridge: fakeBridge({ share: 'cancelled' }) }), 'cancelled');
  await assert.rejects(shareFiles([file('c.jpg', 1)], { bridge: fakeBridge({ share: 'error:busy' }) }), { code: 'native_failed' });
});

test('nativeBridge finds window.AlbumistAndroid only when it has the methods', () => {
  stub('AlbumistAndroid', { saveBegin() {} });
  assert.equal(nativeBridge(), globalThis.AlbumistAndroid);
  stub('AlbumistAndroid', { something: 1 });
  assert.equal(nativeBridge(), null);
  setNativeBridge(null);
  stub('AlbumistAndroid', { saveBegin() {} });
  assert.equal(nativeBridge(), null, 'an override wins');
});

test('shareFiles in a browser: navigator.share with Files; a closed sheet is "cancelled"', async () => {
  const shared = [];
  let outcome = null;
  stub('navigator', {
    canShare: ({ files }) => files.every((f) => f instanceof File),
    share: async (data) => { shared.push(data); if (outcome) throw outcome; },
  });
  assert.equal(canShareFiles([file('a.jpg', 1)], { bridge: null }), true);
  assert.equal(await shareFiles([file('a.jpg', 1), file('b.jpg', 2)], { bridge: null }), 'shared');
  assert.deepEqual(shared[0].files.map((f) => f.name), ['a.jpg', 'b.jpg']);
  assert.equal('title' in shared[0], false);
  outcome = new DOMException('closed', 'AbortError');
  assert.equal(await shareFiles([file('a.jpg', 1)], { bridge: null }), 'cancelled');
  outcome = new DOMException('no gesture', 'NotAllowedError');
  await assert.rejects(shareFiles([file('a.jpg', 1)], { bridge: null }), { name: 'NotAllowedError' });
});

test('shareFiles without the API: share_unsupported', async () => {
  stub('navigator', { userAgent: 'x' });
  assert.equal(canShareFiles([file('a.jpg', 1)], { bridge: null }), false);
  await assert.rejects(shareFiles([file('a.jpg', 1)], { bridge: null }), { code: 'share_unsupported' });
});

/** A page with a wake lock the system can drop (as it does when the page is hidden). */
function wakeLockPage({ refuse = false } = {}) {
  const listeners = new Set();
  const page = { requests: 0, sentinels: [] };
  stub('document', {
    visibilityState: 'visible',
    addEventListener: (t, fn) => t === 'visibilitychange' && listeners.add(fn),
    removeEventListener: (t, fn) => listeners.delete(fn),
  });
  stub('navigator', {
    wakeLock: {
      async request(type) {
        assert.equal(type, 'screen');
        page.requests += 1;
        if (refuse) throw new DOMException('battery saver', 'NotAllowedError');
        const s = { released: false, async release() { s.released = true; } };
        page.sentinels.push(s);
        return s;
      },
    },
  });
  page.hide = () => {
    globalThis.document.visibilityState = 'hidden';
    for (const s of page.sentinels) s.released = true;
    for (const fn of listeners) fn();
  };
  page.show = () => {
    globalThis.document.visibilityState = 'visible';
    for (const fn of listeners) fn();
  };
  page.listeners = listeners;
  return page;
}

test('wake lock: held, taken again when the page comes back, released at the end', async () => {
  const page = wakeLockPage();
  const lock = await acquireWakeLock();
  assert.equal(lock.active, true);
  page.hide();
  assert.equal(lock.active, false);
  page.show();
  await new Promise((r) => setImmediate(r));
  assert.equal(page.requests, 2);
  assert.equal(lock.active, true);
  await lock.release();
  assert.equal(lock.active, false);
  assert.equal(page.sentinels.every((s) => s.released), true);
  assert.equal(page.listeners.size, 0);
});

test('wake lock refused or missing: the work runs anyway', async () => {
  wakeLockPage({ refuse: true });
  const out = await withWakeLock(async (lock) => {
    assert.equal(lock.active, false);
    assert.equal(lock.error.name, 'NotAllowedError');
    return 42;
  });
  assert.equal(out, 42);
  stub('navigator', {});
  assert.equal(await withWakeLock(async (lock) => lock.active), false);
});
