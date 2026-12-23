// Wires store/db.js and store/opfs.js to fresh in-memory fakes for one test.
import { useIndexedDB } from '../../app/store/db.js';
import { useStorageRoot } from '../../app/store/opfs.js';
import { createFakeIndexedDB } from './idb.mjs';
import { createFakeOpfs } from './opfs.mjs';

/**
 * Fresh, empty storage. `opfs: false` runs without the private file system (images in IndexedDB); `quota` and
 * `writable` go to the fake file system.
 */
export function freshStorage({ opfs = true, quota = null, writable = true } = {}) {
  const idb = createFakeIndexedDB();
  useIndexedDB(idb.indexedDB, idb.IDBKeyRange);
  const fs = opfs ? createFakeOpfs({ quota, writable }) : null;
  useStorageRoot(fs ? fs.getDirectory : null);
  return { idb, fs };
}
