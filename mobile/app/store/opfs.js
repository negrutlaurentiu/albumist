// The image bytes of every album, kept on the phone: a master per photo (the original when its long edge is 3000 px
// or less, else a 3000 px JPEG; import/decode.js) and a 400 px thumbnail.
//
//   Origin Private File System  /p/<project id>/m/<photo id>.jpg   master
//                               /p/<project id>/t/<photo id>.jpg   thumbnail
//
// A picked File does not survive a restart, so these copies are what the album is drawn and exported from. A browser
// that cannot write OPFS files from a page (no createWritable: Safari before 26, some WebViews) keeps the same paths
// in the IndexedDB "files" store instead. Reads look in both, so photos written before a browser update are found.
//
// The browser may evict an origin's storage when the phone runs short of space (unless navigator.storage.persist()
// was granted). `checkPhotos` tells which photos lost their copies; picking the same photos again restores them under
// the same id (import/ingest.js).

import { STORE, StoreError, keyRange, storeError, transact } from './db.js';

const PROJECT_ID_RE = /^[0-9a-f]{12}$/;
const PHOTO_ID_RE = /^p[0-9a-f]{11}$/;
export const KIND_DIR = Object.freeze({ master: 'm', thumb: 't' });

let rootGetter;          // undefined: navigator.storage.getDirectory; null: no OPFS (tests); else a function
let backendPromise = null;

/** Use another OPFS root (the tests' in-memory one), or null to run without OPFS (IndexedDB only). */
export function useStorageRoot(getter) {
  rootGetter = getter;
  backendPromise = null;
}

function checkIds(pid, photoId) {
  if (typeof pid !== 'string' || !PROJECT_ID_RE.test(pid)) throw new StoreError('bad_project_id', 'Unknown album id.');
  if (photoId !== undefined && (typeof photoId !== 'string' || !PHOTO_ID_RE.test(photoId))) {
    throw new StoreError('bad_photo_id', 'Unknown photo id.');
  }
}

function kindDir(kind) {
  const d = KIND_DIR[kind];
  if (!d) throw new StoreError('bad_args', `unknown image kind ${String(kind).slice(0, 20)}`);
  return d;
}

const filePath = (pid, kind, photoId) => `p/${pid}/${kindDir(kind)}/${photoId}.jpg`;

let rootWarned = false;

/** The OPFS root, or null where there is none or it refuses access (private browsing, a WebView without it). */
async function opfsRoot() {
  if (rootGetter === null) return null;
  try {
    if (typeof rootGetter === 'function') return await rootGetter();
    const storage = globalThis.navigator && globalThis.navigator.storage;
    if (!storage || typeof storage.getDirectory !== 'function') return null;
    return await storage.getDirectory();
  } catch (err) {
    if (!rootWarned) console.warn('[albumist] the private file system is not available here, images go to IndexedDB', err);
    rootWarned = true;
    return null;
  }
}

/**
 * "opfs" when this browser can write OPFS files from the page, else "idb". Decided once per page load by writing
 * and removing a probe file.
 */
export function backend() {
  if (!backendPromise) {
    backendPromise = (async () => {
      try {
        const root = await opfsRoot();
        if (!root) return 'idb';
        const probe = await root.getFileHandle('.probe', { create: true });
        const ok = typeof probe.createWritable === 'function';
        await root.removeEntry('.probe');
        return ok ? 'opfs' : 'idb';
      } catch (err) {
        console.warn('[albumist] the private file system is not usable here, images go to IndexedDB', err);
        return 'idb';
      }
    })();
  }
  return backendPromise;
}

const isNotFound = (err) => err && (err.name === 'NotFoundError' || err.name === 'TypeMismatchError');

async function dirFor(root, parts, create) {
  let dir = root;
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create });
  return dir;
}

async function opfsWrite(pid, kind, photoId, blob) {
  const root = await opfsRoot();
  const dir = await dirFor(root, ['p', pid, kindDir(kind)], true);
  const handle = await dir.getFileHandle(`${photoId}.jpg`, { create: true });
  const w = await handle.createWritable(); // writes go to a swap file: the old copy stays until close()
  try {
    await w.write(blob);
    await w.close();
  } catch (err) {
    try {
      await w.abort();
    } catch (abortErr) {
      console.warn('[albumist] could not abort an unfinished image write', abortErr);
    }
    throw err;
  }
}

async function opfsRead(pid, kind, photoId) {
  const root = await opfsRoot();
  if (!root) return null;
  try {
    const dir = await dirFor(root, ['p', pid, kindDir(kind)], false);
    const handle = await dir.getFileHandle(`${photoId}.jpg`);
    return await handle.getFile();
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Store one image of a photo ("master" or "thumb"). A full disk throws StoreError("storage_full"). */
export async function writeImage(pid, kind, photoId, blob) {
  checkIds(pid, photoId);
  if (!(blob instanceof Blob)) throw new StoreError('bad_args', 'an image must be a Blob');
  try {
    if ((await backend()) === 'opfs') {
      await opfsWrite(pid, kind, photoId, blob);
    } else {
      const path = filePath(pid, kind, photoId);
      await transact([STORE.files], 'readwrite', (t) => t.put(STORE.files, blob, path));
    }
  } catch (err) {
    throw storeError(err);
  }
}

/** One image of a photo as a Blob, or null when it is not stored (never imported, or evicted). */
export async function readImage(pid, kind, photoId) {
  checkIds(pid, photoId);
  const first = await backend();
  const fromIdb = async () => {
    const v = await transact([STORE.files], 'readonly', (t) => t.get(STORE.files, filePath(pid, kind, photoId)));
    return v instanceof Blob ? v : null;
  };
  if (first === 'opfs') return (await opfsRead(pid, kind, photoId)) || fromIdb();
  return (await fromIdb()) || opfsRead(pid, kind, photoId);
}

export const writeMaster = (pid, photoId, blob) => writeImage(pid, 'master', photoId, blob);
export const writeThumb = (pid, photoId, blob) => writeImage(pid, 'thumb', photoId, blob);
export const readMaster = (pid, photoId) => readImage(pid, 'master', photoId);
export const readThumb = (pid, photoId) => readImage(pid, 'thumb', photoId);

async function opfsNames(pid, kind) {
  const out = new Set();
  const root = await opfsRoot();
  if (!root) return out;
  let dir;
  try {
    dir = await dirFor(root, ['p', pid, kindDir(kind)], false);
  } catch (err) {
    if (isNotFound(err)) return out;
    throw err;
  }
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === 'file' && name.endsWith('.jpg')) out.add(name.slice(0, -4));
  }
  return out;
}

async function idbNames(pid, kind) {
  const prefix = `p/${pid}/${kindDir(kind)}/`;
  const keys = await transact([STORE.files], 'readonly', (t) => t.getAllKeys(STORE.files, keyRange(prefix, prefix + '￿')));
  return new Set(keys.map((k) => String(k).slice(prefix.length, -4)));
}

/** The photo ids of an album that have a stored master and a stored thumbnail: {masters: Set, thumbs: Set}. */
export async function presentIds(pid) {
  checkIds(pid);
  const [om, ot, im, it] = await Promise.all([
    opfsNames(pid, 'master'), opfsNames(pid, 'thumb'), idbNames(pid, 'master'), idbNames(pid, 'thumb'),
  ]);
  return { masters: new Set([...om, ...im]), thumbs: new Set([...ot, ...it]) };
}

/**
 * Which photos of an album lost their stored images. Photos the phone could never open (`undecodable`) have none
 * and are not counted. `evicted` is true when every photo that should have images has none: the browser cleared the
 * album's files (the album itself, in IndexedDB, survived).
 */
export async function checkPhotos(project) {
  const pid = project && project.id;
  checkIds(pid);
  const photos = project.photos && typeof project.photos === 'object' ? project.photos : {};
  const { masters, thumbs } = await presentIds(pid);
  const missing = [];
  let expected = 0;
  for (const [id, p] of Object.entries(photos)) {
    if (!p || p.undecodable) continue;
    expected += 1;
    if (!masters.has(id) || !thumbs.has(id)) missing.push(id);
  }
  return { missing, expected, evicted: expected > 0 && missing.length === expected };
}

/** Remove the stored images of some photos of an album (ids without images are ignored). */
export async function removePhotos(pid, ids) {
  checkIds(pid);
  const list = [...ids];
  for (const id of list) checkIds(pid, id);
  const root = await opfsRoot();
  if (root) {
    for (const kind of Object.keys(KIND_DIR)) {
      let dir;
      try {
        dir = await dirFor(root, ['p', pid, kindDir(kind)], false);
      } catch (err) {
        if (isNotFound(err)) continue;
        throw err;
      }
      for (const id of list) {
        try {
          await dir.removeEntry(`${id}.jpg`);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
      }
    }
  }
  await transact([STORE.files], 'readwrite', async (t) => {
    for (const id of list) {
      for (const kind of Object.keys(KIND_DIR)) await t.del(STORE.files, filePath(pid, kind, id));
    }
  });
}

/** Remove every stored image of an album. */
export async function removeProject(pid) {
  checkIds(pid);
  const root = await opfsRoot();
  if (root) {
    try {
      const p = await root.getDirectoryHandle('p');
      await p.removeEntry(pid, { recursive: true });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }
  const prefix = `p/${pid}/`;
  await transact([STORE.files], 'readwrite', (t) => t.del(STORE.files, keyRange(prefix, prefix + '￿')));
}

/** Where the images go and how much room is left: {backend, persisted, usage, quota} (null when unknown). */
export async function storageInfo() {
  const storage = globalThis.navigator && globalThis.navigator.storage;
  let persisted = null, usage = null, quota = null;
  try {
    if (storage && storage.persisted) persisted = await storage.persisted();
    if (storage && storage.estimate) ({ usage = null, quota = null } = await storage.estimate());
  } catch (err) {
    console.warn('[albumist] storage estimate unavailable', err);
  }
  return { backend: await backend(), persisted, usage, quota };
}

/**
 * Ask the browser not to evict Albumist's storage (spec §4: after the first import). Chrome answers from its own
 * heuristics (an installed app usually gets it), Safari may grant it to a home-screen app. Returns the outcome.
 */
export async function requestPersist() {
  const storage = globalThis.navigator && globalThis.navigator.storage;
  if (!storage || typeof storage.persist !== 'function') return false;
  try {
    if (storage.persisted && (await storage.persisted())) return true;
    return Boolean(await storage.persist());
  } catch (err) {
    console.warn('[albumist] persistent storage request failed', err);
    return false;
  }
}
