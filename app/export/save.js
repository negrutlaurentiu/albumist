// Getting the exported files off the phone, with nothing uploaded anywhere:
//
// - ZipParts packs the files into ZIPs of at most 300 MB each ("Album.zip", or "Album-1.zip", "Album-2.zip", ...);
// - saveBlob / saveZip download a file (<a download> in the browser, the native bridge in the Android app);
// - shareFiles hands files to the system share sheet (Photos, Files, WhatsApp, Drive): navigator.share({files}) in
//   the browser, the native bridge in the Android app. Sharing needs a tap: call it from a click handler, one group
//   at a time (shareGroups makes groups of 20);
// - acquireWakeLock / withWakeLock keep the screen on during an export (a phone that locks pauses the page, and iOS
//   may close it).
//
// The Android app (mobile/android) loads these files from inside the APK in a WebView, where neither <a download>
// of a blob nor navigator.share works. It exposes a JavaScript interface, window.AlbumistAndroid, that receives a
// file in base64 chunks:
//   saveBegin(name: string, mime: string, size: number, target: "downloads" | "share") -> token ("" = refused)
//   saveChunk(token: string, base64: string) -> boolean
//   saveEnd(token: string) -> "ok" | "error:<reason>"
//   shareStaged(title: string) -> "ok" | "error:<reason>"   (opens the share sheet with every file sent with
//                                                            target "share" since the last call)
// Errors from this module carry a `code` for the UI's RO/EN text: share_unsupported, native_failed.

import { safeName } from '../core/geometry.js';
import { ZipWriter } from './zip.js';

export const MAX_PART_BYTES = 300 * 1024 * 1024;
export const SHARE_GROUP = 20;
const REVOKE_AFTER_MS = 60_000; // a download that starts from an object URL must not lose it while it starts
const NATIVE_CHUNK = 512 * 1024; // bytes per bridge call (base64 makes them a third larger)

function codedError(code, message, cause) {
  const err = new Error(message, cause ? { cause } : undefined);
  err.code = code;
  return err;
}

// ---------------------------------------------------------------- ZIP parts

/** The archive's base name: the album's name made file-name safe ("Albumist" when it has none). */
export function zipBaseName(albumName) {
  const name = typeof albumName === 'string' ? albumName.trim() : '';
  return safeName(name || 'Albumist');
}

/** "Album.zip" for a single part, "Album-2.zip" for the second of several. */
export function partName(base, index, count) {
  return count > 1 ? `${base}-${index}.zip` : `${base}.zip`;
}

/**
 * Packs files into ZIPs of at most maxBytes each, in the order they are added: a file that would push the current
 * part over the limit starts the next one (a single file larger than the limit gets a part of its own).
 *   const parts = new ZipParts();
 *   await parts.add(name, blob);          // as each file is rendered
 *   const zips = parts.finish('Album');   // [{name, blob, files}]
 */
export class ZipParts {
  constructor({ maxBytes = MAX_PART_BYTES, date = new Date() } = {}) {
    this.maxBytes = maxBytes;
    this.date = date;
    this.done = []; // [{blob, files}]
    this.current = null;
  }

  async add(name, data, { signal } = {}) {
    const size = data instanceof Blob ? data.size : typeof data === 'string' ? new TextEncoder().encode(data).length
      : data.byteLength;
    if (this.current && this.current.count > 0 && this.current.projectedSize(name, size) > this.maxBytes) {
      this.close();
    }
    if (!this.current) this.current = new ZipWriter({ date: this.date });
    await this.current.add(name, data, { signal });
  }

  close() {
    if (this.current && this.current.count > 0) this.done.push({ files: this.current.count, blob: this.current.finish() });
    this.current = null;
  }

  /** Every part as {name, blob, files}; names follow partName. */
  finish(baseName = 'Albumist') {
    this.close();
    const parts = this.done;
    this.done = [];
    return parts.map((p, i) => ({ name: partName(baseName, i + 1, parts.length), blob: p.blob, files: p.files }));
  }
}

// ---------------------------------------------------------------- groups

/** Splits files into groups of at most `count` files and `bytes` total (a file larger than `bytes` goes alone). */
export function groupFiles(files, { count = SHARE_GROUP, bytes = Infinity } = {}) {
  const groups = [];
  let cur = [];
  let total = 0;
  for (const f of files) {
    const size = (f.blob || f).size || 0;
    if (cur.length && (cur.length >= count || total + size > bytes)) {
      groups.push(cur);
      cur = [];
      total = 0;
    }
    cur.push(f);
    total += size;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/** The groups the share sheet gets, one tap each: 20 files at most. */
export function shareGroups(files, size = SHARE_GROUP) {
  return groupFiles(files, { count: size });
}

/** {name, blob} (or a File) -> a File, which navigator.share needs. */
export function asFile(f) {
  if (typeof File !== 'undefined' && f instanceof File) return f;
  const blob = f.blob || f;
  return new File([blob], f.name, { type: blob.type || 'application/octet-stream' });
}

// ---------------------------------------------------------------- native bridge (Android app)

let bridgeOverride;

/** The Android app's bridge, or null in a browser. setNativeBridge(x) replaces it (tests; null turns it off). */
export function nativeBridge() {
  if (bridgeOverride !== undefined) return bridgeOverride;
  const b = globalThis.AlbumistAndroid;
  return b && typeof b.saveBegin === 'function' ? b : null;
}

export function setNativeBridge(bridge) {
  bridgeOverride = bridge;
}

function base64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Sends one file through the bridge in base64 chunks. */
export async function sendNative(bridge, blob, name, target) {
  const token = bridge.saveBegin(name, blob.type || 'application/octet-stream', blob.size, target);
  if (!token) throw codedError('native_failed', `native: ${name} refused`);
  for (let off = 0; off < blob.size; off += NATIVE_CHUNK) {
    const bytes = new Uint8Array(await blob.slice(off, off + NATIVE_CHUNK).arrayBuffer());
    if (!bridge.saveChunk(token, base64(bytes))) {
      bridge.saveEnd(token);
      throw codedError('native_failed', `native: writing ${name} failed`);
    }
  }
  const res = String(bridge.saveEnd(token));
  if (res !== 'ok') throw codedError('native_failed', `native: ${name}: ${res}`);
}

// ---------------------------------------------------------------- save and share

/**
 * Saves a file to the phone: Downloads through the Android app's bridge, else an <a download> click (Android
 * Chrome saves to Downloads; iOS Safari asks first, so prefer shareFiles there). Resolves to "native" or "download".
 */
export async function saveBlob(blob, name, { bridge = nativeBridge() } = {}) {
  if (bridge) {
    await sendNative(bridge, blob, name, 'downloads');
    return 'native';
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  return 'download';
}

/** Saves one ZIP part (see ZipParts). */
export function saveZip(blob, name, opts) {
  return saveBlob(blob, name, opts);
}

/** True when this phone can hand these files to the share sheet (false: offer the download instead). */
export function canShareFiles(files, { bridge = nativeBridge() } = {}) {
  if (bridge) return typeof bridge.shareStaged === 'function';
  const nav = globalThis.navigator;
  if (!nav || typeof nav.share !== 'function' || typeof nav.canShare !== 'function') return false;
  try {
    return nav.canShare({ files: files.map(asFile) });
  } catch (err) {
    if (err && err.name === 'TypeError') return false; // a browser that cannot share files at all
    throw err;
  }
}

/**
 * Opens the share sheet with these files ({name, blob} or File). Call it from a tap: browsers allow a share only
 * right after one. Resolves to "shared", or "cancelled" when the person closes the sheet.
 */
export async function shareFiles(files, { title = '', bridge = nativeBridge() } = {}) {
  if (bridge) {
    if (typeof bridge.shareStaged !== 'function') throw codedError('share_unsupported', 'native: no share');
    for (const f of files) await sendNative(bridge, f.blob || f, f.name, 'share');
    const res = String(bridge.shareStaged(title));
    if (res === 'cancelled') return 'cancelled';
    if (res !== 'ok') throw codedError('native_failed', `native share: ${res}`);
    return 'shared';
  }
  const list = files.map(asFile);
  if (!canShareFiles(list, { bridge: null })) throw codedError('share_unsupported', 'this browser cannot share files');
  try {
    await globalThis.navigator.share(title ? { files: list, title } : { files: list });
    return 'shared';
  } catch (err) {
    if (err && err.name === 'AbortError') return 'cancelled';
    throw err;
  }
}

// ---------------------------------------------------------------- wake lock

/**
 * Keeps the screen on until release(): takes a screen wake lock and takes it again whenever the page comes back
 * into view (the system drops it when the page is hidden). Without the API, or when the system refuses (battery
 * saver), the handle says active: false and the export goes on; the UI shows its "keep the screen on" note anyway.
 */
export async function acquireWakeLock() {
  const nav = globalThis.navigator;
  const doc = globalThis.document;
  let sentinel = null;
  let released = false;
  const handle = {
    error: null,
    get active() {
      return !!sentinel && !sentinel.released && !released;
    },
    async release() {
      released = true;
      if (doc) doc.removeEventListener('visibilitychange', onVisible);
      const s = sentinel;
      sentinel = null;
      if (s && !s.released) await s.release();
    },
  };
  async function request() {
    if (!nav || !nav.wakeLock || (doc && doc.visibilityState !== 'visible')) return;
    try {
      const s = await nav.wakeLock.request('screen');
      if (released) await s.release();
      else sentinel = s;
    } catch (err) {
      handle.error = err; // refused (battery saver, page hidden): the export runs without it
    }
  }
  function onVisible() {
    if (!released && doc.visibilityState === 'visible' && (!sentinel || sentinel.released)) request();
  }
  await request();
  if (doc) doc.addEventListener('visibilitychange', onVisible);
  return handle;
}

/** Runs fn() with the screen kept on. */
export async function withWakeLock(fn) {
  const lock = await acquireWakeLock();
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}
