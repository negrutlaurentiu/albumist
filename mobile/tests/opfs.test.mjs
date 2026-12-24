// store/opfs.js over the in-memory OPFS and IndexedDB: the two backends, reads that look in both, eviction
// detection (store/photos.js), removal, refused ids, a full disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  backend, presentIds, readImage, readMaster, readThumb, removePhotos, removeProject, requestPersist,
  storageInfo, useStorageRoot, writeMaster, writeThumb,
} from '../app/store/opfs.js';
import { checkPhotos } from '../app/store/photos.js';
import { StoreError } from '../app/store/db.js';
import { createFakeOpfs } from './fakes/opfs.mjs';
import { freshStorage } from './fakes/env.mjs';

const PID = '0123456789ab';
const OTHER = 'ba9876543210';
const ID = (n) => 'p' + n.toString(16).padStart(11, '0');
const blob = (s) => new Blob([s], { type: 'image/jpeg' });
const text = async (b) => (b ? b.text() : null);

for (const mode of [
  { name: 'OPFS', opts: {}, want: 'opfs' },
  { name: 'IndexedDB (no createWritable)', opts: { writable: false }, want: 'idb' },
  { name: 'IndexedDB (no OPFS at all)', opts: { opfs: false }, want: 'idb' },
]) {
  test(`${mode.name}: images are written, read back, listed and removed`, async () => {
    freshStorage(mode.opts);
    assert.equal(await backend(), mode.want);
    await writeMaster(PID, ID(1), blob('m1'));
    await writeThumb(PID, ID(1), blob('t1'));
    await writeMaster(PID, ID(2), blob('m2'));
    await writeThumb(OTHER, ID(1), blob('other'));
    await writeMaster(PID, ID(1), blob('m1 again')); // replaces
    assert.equal(await text(await readMaster(PID, ID(1))), 'm1 again');
    assert.equal(await text(await readThumb(PID, ID(1))), 't1');
    assert.equal(await readThumb(PID, ID(2)), null);
    assert.equal(await readMaster(PID, ID(3)), null);
    assert.equal(await text(await readThumb(OTHER, ID(1))), 'other');
    let ids = await presentIds(PID);
    assert.deepEqual([...ids.masters].sort(), [ID(1), ID(2)]);
    assert.deepEqual([...ids.thumbs], [ID(1)]);
    await removePhotos(PID, [ID(1), ID(9)]);
    ids = await presentIds(PID);
    assert.deepEqual([...ids.masters], [ID(2)]);
    assert.deepEqual([...ids.thumbs], []);
    await removeProject(PID);
    ids = await presentIds(PID);
    assert.equal(ids.masters.size + ids.thumbs.size, 0);
    assert.equal(await text(await readThumb(OTHER, ID(1))), 'other', 'another album keeps its images');
    await removeProject(PID); // removing again is fine
  });
}

test('the paths follow the spec: /p/<project>/m|t/<photo>.jpg', async () => {
  const { fs } = freshStorage();
  await writeMaster(PID, ID(7), blob('m'));
  await writeThumb(PID, ID(7), blob('t'));
  assert.deepEqual(fs.paths(), [`p/${PID}/m/${ID(7)}.jpg`, `p/${PID}/t/${ID(7)}.jpg`]);
});

test('a read finds images the other backend wrote (a browser update switched backends)', async () => {
  const { fs } = freshStorage({ writable: false }); // this browser could not write OPFS files: images in IndexedDB
  await writeMaster(PID, ID(1), blob('in idb'));
  assert.deepEqual(fs.paths(), []);
  fs.fs.writable = true;                              // after the update the same OPFS writes from the page
  useStorageRoot(fs.getDirectory);
  assert.equal(await backend(), 'opfs');
  await writeMaster(PID, ID(2), blob('in opfs'));
  assert.equal(await text(await readMaster(PID, ID(1))), 'in idb');
  assert.equal(await text(await readMaster(PID, ID(2))), 'in opfs');
  assert.deepEqual([...(await presentIds(PID)).masters].sort(), [ID(1), ID(2)]);
});

test('checkPhotos finds photos whose images are gone, and a whole eviction', async () => {
  const { fs } = freshStorage();
  const project = {
    id: PID,
    photos: { [ID(1)]: { id: ID(1) }, [ID(2)]: { id: ID(2) }, [ID(3)]: { id: ID(3), undecodable: 'heic' } },
  };
  assert.deepEqual(await checkPhotos(project), { missing: [ID(1), ID(2)], why: { [ID(1)]: 'copy', [ID(2)]: 'copy' }, expected: 2, evicted: true });
  for (const n of [1, 2]) {
    await writeMaster(PID, ID(n), blob('m'));
    await writeThumb(PID, ID(n), blob('t'));
  }
  assert.deepEqual(await checkPhotos(project), { missing: [], why: {}, expected: 2, evicted: false });
  await removePhotos(PID, [ID(2)]);
  assert.deepEqual(await checkPhotos(project), { missing: [ID(2)], why: { [ID(2)]: 'copy' }, expected: 2, evicted: false });
  fs.evict();
  assert.deepEqual(await checkPhotos(project), { missing: [ID(1), ID(2)], why: { [ID(1)]: 'copy', [ID(2)]: 'copy' }, expected: 2, evicted: true });
  assert.deepEqual(await checkPhotos({ id: PID, photos: {} }), { missing: [], why: {}, expected: 0, evicted: false });
});

test('ids that are not an album or photo id are refused before any path is built', async () => {
  freshStorage();
  const bad = [
    () => writeMaster('../etc', ID(1), blob('x')),
    () => writeMaster(PID, '../x', blob('x')),
    () => readThumb(PID, 'p123'),
    () => readThumb('ABCDEF012345', ID(1)),
    () => removeProject(''),
    () => readImage(PID, 'original', ID(1)),
    () => writeMaster(PID, ID(1), 'not a blob'),
  ];
  for (const fn of bad) await assert.rejects(fn(), StoreError);
});

test('a full disk is StoreError("storage_full") and keeps the earlier copy', async () => {
  const { fs } = freshStorage({ quota: 10 });
  await writeMaster(PID, ID(1), blob('12345'));
  await assert.rejects(writeMaster(PID, ID(1), blob('0123456789ABC')), (err) => err.key === 'storage_full');
  assert.equal(await text(await readMaster(PID, ID(1))), '12345');
  assert.equal(fs.fs.writes, 1);
});

test('storageInfo and requestPersist report what the browser says', async () => {
  freshStorage();
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let asked = 0;
  const storage = {
    persisted: async () => false,
    persist: async () => { asked += 1; return true; },
    estimate: async () => ({ usage: 5, quota: 100 }),
  };
  Object.defineProperty(globalThis, 'navigator', { value: { storage }, configurable: true });
  try {
    assert.deepEqual(await storageInfo(), { backend: 'opfs', persisted: false, usage: 5, quota: 100 });
    assert.equal(await requestPersist(), true);
    assert.equal(asked, 1);
    storage.persisted = async () => true;
    assert.equal(await requestPersist(), true);
    assert.equal(asked, 1, 'not asked again once granted');
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    assert.equal(await requestPersist(), false);
  } finally {
    if (nav) Object.defineProperty(globalThis, 'navigator', nav);
    else delete globalThis.navigator;
  }
});

test('a broken file system falls back to IndexedDB', async () => {
  freshStorage();
  const warn = console.warn;
  console.warn = () => {};
  try {
    useStorageRoot(async () => { throw new DOMException('denied', 'SecurityError'); }); // e.g. private browsing
    assert.equal(await backend(), 'idb');
    await writeMaster(PID, ID(1), blob('kept in idb'));
    assert.equal(await text(await readMaster(PID, ID(1))), 'kept in idb');
    assert.deepEqual([...(await presentIds(PID)).masters], [ID(1)]);
    await removeProject(PID);
    assert.equal(await readMaster(PID, ID(1)), null);
  } finally {
    console.warn = warn;
  }
  useStorageRoot(createFakeOpfs().getDirectory);
  assert.equal(await backend(), 'opfs');
});
