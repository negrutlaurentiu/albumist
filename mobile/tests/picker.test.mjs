// import/picker.js: the two inputs and the Android share handoff (service worker cache, WebView shell bridge), with
// fake browser globals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FILES_ACCEPT, GALLERY_ACCEPT, SHARED_CACHE, countShared, fileFromResponse, makeInput, pickFiles, releaseSharedFiles,
  shellList, takeSharedFiles,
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
    { url: '/shared/1', name: 'IMG_1.jpg', type: 'image/jpeg', size: 1234, lastModified: 1700000000000 },
    { url: `${ORIGIN}/shared/2`, size: -1 },
    { url: 'https://evil.example/x.jpg', name: 'x.jpg' },
    { url: 'http://[bad' },
    { name: 'no url' },
    null,
  ]);
  const list = await quiet(() => shellList(raw, ORIGIN));
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { url: `${ORIGIN}/shared/1`, name: 'IMG_1.jpg', type: 'image/jpeg', size: 1234, lastModified: 1700000000000 });
  assert.equal(list[1].name, '2');
  assert.equal(list[1].size, 0, 'a provider that does not know the size');
  assert.equal(list[1].lastModified, 0, 'never the clock: the photo id is made from it, and must stay the same');
  assert.deepEqual(await quiet(() => shellList(raw, ORIGIN)), list);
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

/** The shell's side of a share: `list` waits, `bodies` answers each url with the next of its bodies (the last repeats). */
function fakeShell(list, bodies = {}) {
  const shell = {
    list, cleared: 0, fetched: [],
    AlbumistAndroid: {
      sharedFiles: () => JSON.stringify(shell.list),
      clearShared() { shell.cleared += 1; shell.list = []; },
    },
    async fetch(url) {
      shell.fetched.push(url);
      const queue = bodies[new URL(url).pathname];
      if (!queue) return new Response('', { status: 404 });
      return new Response(queue.length > 1 ? queue.shift() : queue[0], { headers: { 'Content-Type': 'image/jpeg' } });
    },
  };
  shell.globals = { AlbumistAndroid: shell.AlbumistAndroid, fetch: shell.fetch, location: { origin: ORIGIN }, caches: fakeCaches({}) };
  return shell;
}

test('shared files from the Android shell are sources, opened one by one, from the app origin only', async () => {
  const shell = fakeShell([
    { url: '/shared/a', name: 'WA1.jpg', type: 'image/jpeg', size: 5, lastModified: 1600000000000 },
    { url: '/shared/missing', name: 'gone.jpg', size: 9 },
    { url: 'https://evil.example/steal', name: 'x.jpg' },
  ], { '/shared/a': ['bytes'] });
  await withGlobals(shell.globals, async () => {
    assert.equal(await quiet(() => countShared()), 2);
    const taken = await quiet(() => takeSharedFiles());
    assert.deepEqual(taken.map((f) => [f.name, f.size]), [['WA1.jpg', 5], ['gone.jpg', 9]]);
    assert.deepEqual([shell.fetched, shell.cleared], [[], 0], 'nothing read, nothing forgotten yet');
    const file = await taken[0].open();
    assert.deepEqual([file.name, file.lastModified, file.type, await file.text()], ['WA1.jpg', 1600000000000, 'image/jpeg', 'bytes']);
    await assert.rejects(taken[1].open(), /404/);
    assert.deepEqual(shell.fetched, [`${ORIGIN}/shared/a`, `${ORIGIN}/shared/missing`]);
  });
});

test('a shared file cut short is refused; a size its provider got wrong is not', async () => {
  const list = ['/shared/cut', '/shared/once', '/shared/wrong', '/shared/empty'].map((url) => ({ url, name: url.slice(8), size: 10 }));
  const shell = fakeShell(list, {
    '/shared/cut': ['12345', '1234567'], '/shared/once': ['12345', '1234567890'], '/shared/wrong': ['1234567'], '/shared/empty': [''],
  });
  await withGlobals(shell.globals, () => quiet(async () => {
    const [cut, once, wrong, empty] = await takeSharedFiles();
    await assert.rejects(cut.open(), /cut short/);
    assert.equal((await once.open()).size, 10);
    assert.equal((await wrong.open()).size, 7);
    await assert.rejects(empty.open(), /empty/);
  }));
});

test('the shell forgets shared files only after the import, and only the list that was taken', async () => {
  const item = (n, batch = 'b1') => ({ url: `/shared/${batch}/${n}`, name: `${n}.jpg`, size: 1 });
  const shell = fakeShell([item(0), item(1)]);
  await withGlobals(shell.globals, async () => {
    const taken = await takeSharedFiles();
    shell.list.push(item(2));                                   // shared while the import runs
    assert.equal(releaseSharedFiles(taken), false);
    assert.equal(await countShared(), 3, 'all three still wait');
    shell.list = [item(0, 'b2'), item(1, 'b2')];                // as many, but other photos
    assert.equal(releaseSharedFiles(taken), false);
    shell.list = [item(0), item(1)];
    assert.equal(releaseSharedFiles(taken), true);
    assert.deepEqual([shell.cleared, await countShared()], [1, 0]);
    assert.equal(releaseSharedFiles([new File(['x'], 'picked.jpg')]), false, 'picked files are nothing to forget');
  });
  assert.equal(releaseSharedFiles(undefined), false);
});

test('no share source at all counts 0 and takes nothing', async () => {
  await withGlobals({ caches: undefined, AlbumistAndroid: undefined }, async () => {
    assert.equal(await countShared(), 0);
    assert.deepEqual(await takeSharedFiles(), []);
  });
});
