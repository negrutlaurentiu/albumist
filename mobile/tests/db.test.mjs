// store/db.js over the in-memory IndexedDB: one transaction per read-modify-write, rollback on any error, a full disk
// reported as StoreError("storage_full"), settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STORE, StoreError, getOne, getSetting, keyRange, openDb, setSetting, storeError, transact, useIndexedDB,
} from '../app/store/db.js';
import { freshStorage } from './fakes/env.mjs';

test('openDb creates the four stores once and shares the connection', async () => {
  const { idb } = freshStorage();
  const a = await openDb();
  const b = await openDb();
  assert.equal(a, b);
  for (const s of Object.values(STORE)) assert.ok(a.objectStoreNames.contains(s), s);
  assert.equal(idb.databases.get('albumist').version, 1);
});

test('transact commits what the function wrote and resolves with its result', async () => {
  freshStorage();
  const out = await transact([STORE.projects], 'readwrite', async (t) => {
    await t.put(STORE.projects, { id: 'aaaaaaaaaaaa', name: 'A' });
    await t.put(STORE.projects, { id: 'bbbbbbbbbbbb', name: 'B' });
    return (await t.getAll(STORE.projects)).length;
  });
  assert.equal(out, 2);
  assert.equal((await getOne(STORE.projects, 'bbbbbbbbbbbb')).name, 'B');
});

test('an error inside a transaction rolls back every write it made', async () => {
  freshStorage();
  await transact([STORE.projects], 'readwrite', (t) => t.put(STORE.projects, { id: 'aaaaaaaaaaaa', n: 1 }));
  const cases = [
    ['a thrown error', async (t) => {
      await t.put(STORE.projects, { id: 'aaaaaaaaaaaa', n: 2 });
      throw new StoreError('bad_args', 'refused');
    }, (err) => err instanceof StoreError && err.key === 'bad_args'],
    ['a failing request', async (t) => {
      await t.put(STORE.projects, { id: 'aaaaaaaaaaaa', n: 3 });
      await t.put(STORE.projects, { name: 'no key' });
    }, (err) => err.name === 'DataError'],
  ];
  for (const [name, fn, check] of cases) {
    await assert.rejects(transact([STORE.projects], 'readwrite', fn), check, name);
    assert.equal((await getOne(STORE.projects, 'aaaaaaaaaaaa')).n, 1, name);
  }
});

test('a quota error becomes StoreError("storage_full") and keeps the old data', async () => {
  const { idb } = freshStorage();
  await setSetting('x', 1);
  idb.indexedDB.failPut = (store) => store === STORE.settings;
  await assert.rejects(setSetting('x', 2), (err) => err instanceof StoreError && err.key === 'storage_full');
  idb.indexedDB.failPut = null;
  assert.equal(await getSetting('x'), 1);
});

test('awaiting non-IndexedDB work inside a transaction rejects instead of passing silently', async () => {
  freshStorage();
  const warn = console.warn;
  console.warn = () => {}; // "could not be aborted": the transaction had already committed
  try {
    await assert.rejects(transact([STORE.settings], 'readwrite', async (t) => {
      await t.put(STORE.settings, 1, 'a');
      await new Promise((r) => setTimeout(r, 5)); // the browser commits the transaction meanwhile
      await t.put(STORE.settings, 2, 'b');
    }), (err) => err.name === 'TransactionInactiveError');
  } finally {
    console.warn = warn;
  }
  assert.equal(await getSetting('b'), null);
});

test('array keys and key ranges select one album\'s records', async () => {
  freshStorage();
  await transact([STORE.history], 'readwrite', async (t) => {
    for (const k of [['p1', 'u', 2], ['p1', 'u', 10], ['p1', 'r', 1], ['p2', 'u', 1], ['p1', 'u', 1]]) await t.put(STORE.history, k.join(), k);
  });
  const keys = await transact([STORE.history], 'readonly', (t) => t.getAllKeys(STORE.history, keyRange(['p1', 'u', 0], ['p1', 'u', Infinity])));
  assert.deepEqual(keys, [['p1', 'u', 1], ['p1', 'u', 2], ['p1', 'u', 10]]);
  await transact([STORE.history], 'readwrite', (t) => t.del(STORE.history, keyRange(['p1'], ['p1', []])));
  assert.deepEqual(await transact([STORE.history], 'readonly', (t) => t.getAllKeys(STORE.history)), [['p2', 'u', 1]]);
});

test('settings default when unset and keep any cloneable value', async () => {
  freshStorage();
  assert.equal(await getSetting('lang', 'ro'), 'ro');
  await setSetting('lang', 'en');
  await setSetting('seen', { tips: [1, 2] });
  assert.equal(await getSetting('lang', 'ro'), 'en');
  assert.deepEqual(await getSetting('seen'), { tips: [1, 2] });
});

test('no IndexedDB, or one that will not open, is StoreError("no_storage")', async () => {
  useIndexedDB(null, null);
  const saved = globalThis.indexedDB;
  delete globalThis.indexedDB;
  await assert.rejects(openDb(), (err) => err instanceof StoreError && err.key === 'no_storage');
  globalThis.indexedDB = saved;
  const { idb } = freshStorage();
  idb.indexedDB.failOpen = true;
  const original = console.error;
  console.error = () => {};
  try {
    await assert.rejects(openDb(), (err) => err instanceof StoreError && err.key === 'no_storage');
  } finally {
    console.error = original;
  }
  idb.indexedDB.failOpen = false;
  await openDb(); // a later call tries again
});

test('storeError maps quota errors and keeps everything else', () => {
  const q = storeError(new DOMException('full', 'QuotaExceededError'));
  assert.equal(q.key, 'storage_full');
  const other = new TypeError('x');
  assert.equal(storeError(other), other);
  const se = new StoreError('k');
  assert.equal(storeError(se), se);
  assert.ok(storeError('text') instanceof Error);
});
