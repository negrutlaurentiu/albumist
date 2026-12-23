// IndexedDB "albumist": the albums and everything the phone keeps about them, except the image bytes (store/opfs.js).
//
//   projects  keyPath "id"      one album in the desktop project shape (format, pages, unplaced, excluded, photos, ...)
//   history   key [pid, k, n]   one undo ("u") or redo ("r") snapshot per record, n counting up (store/project.js)
//   settings  key = name        small app settings
//   files     key = path        image bytes when this browser cannot write to the Origin Private File System
//
// Every read-modify-write runs inside ONE transaction (`transact`), so two tabs never lose each other's edits, and a
// failed step (an invalid edit, a full disk) leaves nothing half-written. Inside a transaction only IndexedDB requests
// may be awaited: awaiting anything else lets the browser commit the transaction early.

export const DB_NAME = 'albumist';
export const DB_VERSION = 1;
export const STORE = Object.freeze({ projects: 'projects', history: 'history', settings: 'settings', files: 'files' });

/** A request the store refuses or cannot carry out. `key` is a stable message key the UI translates. */
export class StoreError extends Error {
  constructor(key, detail = '') {
    super(detail ? `${key}: ${detail}` : key);
    this.name = 'StoreError';
    this.key = key;
    this.detail = detail || key;
  }
}

/** The error to throw for a browser storage failure: a full disk or quota becomes StoreError("storage_full"). */
export function storeError(err) {
  if (err instanceof StoreError) return err;
  const name = err && err.name;
  if (name === 'QuotaExceededError' || (err && err.code === 22)) {
    const e = new StoreError('storage_full', 'The phone has no room left for Albumist.');
    e.cause = err;
    return e;
  }
  return err instanceof Error ? err : new Error(String(err && err.message ? err.message : err));
}

let factory = null;   // IDBFactory (window.indexedDB, or a fake in the tests)
let KeyRange = null;  // IDBKeyRange
let opening = null;   // Promise<IDBDatabase>, shared by every caller

/** Use another IndexedDB implementation (the tests' in-memory one). Closes the current connection. */
export function useIndexedDB(idbFactory, keyRangeClass) {
  closeDb();
  factory = idbFactory || null;
  KeyRange = keyRangeClass || null;
}

function env() {
  const f = factory || globalThis.indexedDB;
  const kr = KeyRange || globalThis.IDBKeyRange;
  if (!f || !kr) throw new StoreError('no_storage', 'This browser keeps no data for web apps (IndexedDB is missing).');
  return { f, kr };
}

function upgrade(db, oldVersion) {
  if (oldVersion < 1) {
    db.createObjectStore(STORE.projects, { keyPath: 'id' });
    db.createObjectStore(STORE.history);
    db.createObjectStore(STORE.settings);
    db.createObjectStore(STORE.files);
  }
}

/** The open database (opened and upgraded once, then shared). */
export function openDb() {
  if (opening) return opening;
  let f;
  try {
    ({ f } = env());
  } catch (err) {
    return Promise.reject(err);
  }
  const attempt = new Promise((resolve, reject) => {
    let req;
    try {
      req = f.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(new StoreError('no_storage', `IndexedDB refused to open: ${err && err.message}`));
      return;
    }
    req.onupgradeneeded = (ev) => upgrade(req.result, ev.oldVersion || 0);
    req.onsuccess = () => {
      const db = req.result;
      // another tab (a newer app version) wants to upgrade: let it, and reopen on the next call
      db.onversionchange = () => {
        db.close();
        if (opening === attempt) opening = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      if (opening === attempt) opening = null;
      const err = req.error;
      console.error('[albumist] IndexedDB did not open', err);
      reject(new StoreError('no_storage', `IndexedDB did not open: ${err && err.message}`));
    };
    req.onblocked = () => console.warn('[albumist] the database upgrade waits for another Albumist tab to close');
  });
  opening = attempt;
  return attempt;
}

/** Close the connection (tests; a version change). The next call opens it again. */
export function closeDb() {
  const was = opening;
  opening = null;
  if (was) {
    was.then((db) => db.close(), () => {});
  }
}

/** IDBKeyRange.bound(lower, upper): every key from lower to upper, both included. */
export function keyRange(lower, upper) {
  return env().kr.bound(lower, upper);
}

function request(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(storeError(r.error));
  });
}

/**
 * Run `fn(t)` inside one transaction over `stores` and resolve with what it returned once the transaction committed.
 * `t` has get/put/del/getAll/getAllKeys(store, ...) returning promises of the request results. If `fn` throws (or a
 * request fails), the transaction is aborted and nothing it wrote is kept.
 */
export async function transact(stores, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(stores, mode);
    } catch (err) {
      reject(storeError(err));
      return;
    }
    const os = (s) => tx.objectStore(s);
    const t = {
      get: (s, key) => request(os(s).get(key)),
      put: (s, value, key) => request(key === undefined ? os(s).put(value) : os(s).put(value, key)),
      del: (s, keyOrRange) => request(os(s).delete(keyOrRange)),
      getAll: (s, query) => request(query === undefined ? os(s).getAll() : os(s).getAll(query)),
      getAllKeys: (s, query) => request(query === undefined ? os(s).getAllKeys() : os(s).getAllKeys(query)),
      range: keyRange,
    };
    let failed = null;
    let work;
    try {
      work = Promise.resolve(fn(t));
    } catch (err) {
      work = Promise.reject(err);
    }
    work.catch((err) => {
      failed = err;
      try {
        tx.abort();
      } catch (abortErr) { // already committed or aborted: the rejection below still reports `err`
        console.warn('[albumist] transaction could not be aborted after an error', abortErr);
      }
    });
    tx.oncomplete = () => work.then(resolve, (err) => reject(storeError(err)));
    tx.onabort = () => reject(storeError(failed || tx.error || new Error('transaction aborted')));
  });
}

/** One read of one record (undefined when absent). */
export function getOne(store, key) {
  return transact([store], 'readonly', (t) => t.get(store, key));
}

/** A setting (`fallback` when it was never set). */
export async function getSetting(key, fallback = null) {
  const v = await getOne(STORE.settings, key);
  return v === undefined ? fallback : v;
}

/** Store a setting (any structured-cloneable value). */
export function setSetting(key, value) {
  return transact([STORE.settings], 'readwrite', (t) => t.put(STORE.settings, value, key));
}
