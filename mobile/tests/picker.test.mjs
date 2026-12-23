// import/picker.js: the two inputs and the Android share handoff (service worker cache, WebView shell bridge), with
// fake browser globals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FILES_ACCEPT, GALLERY_ACCEPT, SHARED_CACHE, countShared, fileFromResponse, makeInput, pickFiles, shellList,
  takeSharedFiles,
} from '../app/import/picker.js';

const ORIGIN = 'https://negrutlaurentiu.github.io';

function fakeCaches(entries) {
  const store = new Map(Object.entries(entries).map(([name, list]) => [name, list]));
  return {
    store,
    async keys() { return [...store.keys()]; },
    async open(name) {
      const list = store.get(name) || [];
      return {
        async keys() { return list.map((e) => ({ url: e.url })); },
        async match(req) {
          const e = list.find((x) => x.url === req.url);
          return e ? new Response(e.body, { headers: e.headers }) : undefined;
        },
      };
    },
    async delete(name) { return store.delete(name); },
  };
}

function withGlobals(globals, fn) {
  const saved = {};
  for (const k of Object.keys(globals)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: globals[k], configurable: true, writable: true });
  }
  const restore = () => {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

const quiet = async (fn) => {
  const saved = [console.error, console.warn];
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    [console.error, console.warn] = saved;
  }
};

test('makeInput builds the gallery and files inputs', () => {
  const doc = { createElement: (tag) => ({ tag }) };
  assert.deepEqual(makeInput('gallery', doc), { tag: 'input', type: 'file', multiple: true, accept: GALLERY_ACCEPT });
  assert.deepEqual(makeInput('files', doc), { tag: 'input', type: 'file', multiple: true, accept: FILES_ACCEPT });
  assert.equal(GALLERY_ACCEPT, 'image/*');
  assert.match(FILES_ACCEPT, /\.heic/);
});

test('pickFiles resolves with the picked files, or [] when the picker is cancelled', async () => {
  const mk = (behaviour) => {
    const listeners = {};
    const input = {
      style: {}, files: null, removed: false,
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      remove() { this.removed = true; },
      click() { behaviour(this, listeners); },
    };
    return { doc: { createElement: () => input, body: { append() {} } }, input };
  };
  const picked = [new File(['a'], 'a.jpg')];
  const a = mk((inp, l) => { inp.files = picked; setTimeout(() => l.change(), 0); });
  assert.deepEqual(await pickFiles('gallery', a.doc), picked);
  assert.equal(a.input.removed, true);
  const b = mk((inp, l) => setTimeout(() => l.cancel(), 0));
  assert.deepEqual(await pickFiles('files', b.doc), []);
});

test('shellList keeps only same-origin files and fills in missing fields', async () => {
  const raw = JSON.stringify([
    { url: '/shared/1', name: 'IMG_1.jpg', type: 'image/jpeg', lastModified: 1700000000000 },
    { url: `${ORIGIN}/shared/2` },
    { url: 'https://evil.example/x.jpg', name: 'x.jpg' },
    { url: 'http://[bad' },
    { name: 'no url' },
    null,
  ]);
  const before = Date.now();
  const list = await quiet(() => shellList(raw, ORIGIN));
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { url: `${ORIGIN}/shared/1`, name: 'IMG_1.jpg', type: 'image/jpeg', lastModified: 1700000000000 });
  assert.equal(list[1].name, '2');
  assert.ok(list[1].lastModified >= before);
  assert.deepEqual(await quiet(() => shellList('{not json', ORIGIN)), []);
  assert.deepEqual(shellList('{"a":1}', ORIGIN), []);
  assert.deepEqual(shellList('', ORIGIN), []);
});

test('fileFromResponse takes the name and date from the worker headers, else from the url', async () => {
  const a = await fileFromResponse(`${ORIGIN}/albumist/app/shared/1`, new Response('abc', {
    headers: { 'Content-Type': 'image/jpeg', 'X-Albumist-Name': encodeURIComponent('Poză ș.jpg'), 'X-Albumist-Last-Modified': '1700000000000' },
  }));
  assert.deepEqual([a.name, a.type, a.lastModified, await a.text()], ['Poză ș.jpg', 'image/jpeg', 1700000000000, 'abc']);
  const b = await fileFromResponse(`${ORIGIN}/albumist/app/shared/IMG%20(2).jpg`, new Response('x'));
  assert.equal(b.name, 'IMG (2).jpg');
  assert.ok(b.lastModified > 0);
  const c = await quiet(() => fileFromResponse(`${ORIGIN}/shared/`, new Response('x', { headers: { 'X-Albumist-Name': '%E0%A4%A' } })));
  assert.equal(c.name, 'photo.jpg');
});

test('shared files from the service worker are counted, taken in order and cleared', async () => {
  const caches = fakeCaches({
    [SHARED_CACHE]: [
      { url: `${ORIGIN}/albumist/app/shared/0`, body: 'one', headers: { 'X-Albumist-Name': 'a.jpg', 'Content-Type': 'image/jpeg' } },
      { url: `${ORIGIN}/albumist/app/shared/1`, body: 'two', headers: { 'X-Albumist-Name': 'b.jpg' } },
    ],
    [`${SHARED_CACHE}-2`]: [{ url: `${ORIGIN}/albumist/app/shared/9`, body: 'three', headers: {} }],
    'albumist-shell-v1': [{ url: `${ORIGIN}/albumist/app/index.html`, body: '<html>', headers: {} }],
  });
  await withGlobals({ caches, location: { origin: ORIGIN } }, async () => {
    assert.equal(await countShared(), 3);
    const files = await takeSharedFiles();
    assert.deepEqual(files.map((f) => f.name), ['a.jpg', 'b.jpg', '9']);
    assert.deepEqual(await Promise.all(files.map((f) => f.text())), ['one', 'two', 'three']);
    assert.equal(await countShared(), 0);
    assert.deepEqual([...caches.store.keys()], ['albumist-shell-v1'], 'the app shell cache is left alone');
  });
});

test('shared files from the Android shell are fetched from the app origin and cleared', async () => {
  let cleared = 0;
  const fetched = [];
  const AlbumistAndroid = {
    list: [
      { url: '/shared/a', name: 'WA1.jpg', type: 'image/jpeg', lastModified: 1600000000000 },
      { url: '/shared/missing', name: 'gone.jpg' },
      { url: 'https://evil.example/steal', name: 'x.jpg' },
    ],
    sharedFiles() { return JSON.stringify(this.list); },
    clearShared() { cleared += 1; this.list = []; },
  };
  const fetch = async (url) => {
    fetched.push(url);
    return url.endsWith('/missing') ? new Response('', { status: 404 }) : new Response('bytes', { headers: { 'Content-Type': 'image/jpeg' } });
  };
  await withGlobals({ AlbumistAndroid, fetch, location: { origin: ORIGIN }, caches: fakeCaches({}) }, async () => {
    assert.equal(await quiet(() => countShared()), 2);
    const files = await quiet(() => takeSharedFiles());
    assert.deepEqual(files.map((f) => [f.name, f.lastModified, f.type]), [['WA1.jpg', 1600000000000, 'image/jpeg']]);
    assert.deepEqual(fetched, [`${ORIGIN}/shared/a`, `${ORIGIN}/shared/missing`]);
    assert.equal(cleared, 1);
    assert.equal(await countShared(), 0);
  });
});

test('no share source at all counts 0 and takes nothing', async () => {
  await withGlobals({ caches: undefined, AlbumistAndroid: undefined }, async () => {
    assert.equal(await countShared(), 0);
    assert.deepEqual(await takeSharedFiles(), []);
  });
});
