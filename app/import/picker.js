// The ways photos reach the app (spec §3.3), all on the phone, nothing uploaded:
//
// 1. The gallery input (`accept="image/*"`): Android's system photo picker (Google Photos cloud items included) or
//    iOS Photos (iCloud included).
// 2. The files input (an extension list): Android's document picker (Drive, OneDrive, Downloads, WhatsApp).
// 3. Share from another app (Android only), handed over by one of:
//    - the service worker (installed PWA): the manifest's share_target POSTs the files to the worker, which keeps
//      them in a Cache Storage cache named SHARED_CACHE (or starting with it), one entry per file, in share order:
//        request  <app scope>shared/<n>            (same origin; any path)
//        response the file's bytes, headers Content-Type, X-Albumist-Name (encodeURIComponent of the file name)
//                 and X-Albumist-Last-Modified (milliseconds; the share time when the app gave none)
//      then redirects to ./?shared=1 (app.js clears that flag).
//    - the Android app's WebView shell: a JavaScript interface `window.AlbumistAndroid` with
//        sharedFiles(): string   JSON [{url, name, type, size, lastModified}] of the files shared into the app,
//                                each url served by the shell on the app's own origin (WebViewAssetLoader);
//                                lastModified is the time of the share when the sending app gave no date
//        clearShared(): void     forget them once the page has imported them
// takeSharedFiles() gives the shell's files as sources that ingest opens one at a time (hundreds of originals do not
// fit in memory together) and the worker's as Files. The shell keeps its list until releaseSharedFiles(), so an app
// that dies during the import still has the photos to offer; the worker's cache is emptied at once, as its Files hold
// the bytes.

export const GALLERY_ACCEPT = 'image/*';
// The desktop's library.SUPPORTED_EXT. An extension list makes Android open the document picker, not the gallery.
export const FILES_ACCEPT = '.jpg,.jpeg,.png,.heic,.heif,.webp,.tif,.tiff';
export const SHARED_CACHE = 'albumist-shared';
export const MAX_SHARED = 1000;
const NAME_HEADER = 'X-Albumist-Name';
const MODIFIED_HEADER = 'X-Albumist-Last-Modified';

/** A hidden multi-file input for "gallery" or "files". The caller puts it in the page (a label around it works). */
export function makeInput(kind, doc = globalThis.document) {
  const input = doc.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.accept = kind === 'files' ? FILES_ACCEPT : GALLERY_ACCEPT;
  return input;
}

/**
 * Open the gallery or files picker from a tap handler and resolve with the picked files ([] when the user cancels).
 * Must run inside the user's tap (browsers open pickers only from a user gesture).
 */
export function pickFiles(kind, doc = globalThis.document) {
  const input = makeInput(kind, doc);
  input.style.display = 'none';
  doc.body.append(input);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (files) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish(Array.from(input.files || [])));
    input.addEventListener('cancel', () => finish([]));
    input.click();
  });
}

// ---------------------------------------------------------------- shared files: the Android shell

function shell() {
  const s = globalThis.AlbumistAndroid;
  return s && typeof s.sharedFiles === 'function' ? s : null;
}

/** The shell's list, kept to entries whose url is on this app's own origin (the app fetches nothing else). */
export function shellList(raw, origin = globalThis.location && globalThis.location.origin) {
  let list;
  try {
    list = JSON.parse(raw || '[]');
  } catch (err) {
    console.error('[albumist] the Android shell sent an unreadable shared-files list', err);
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, MAX_SHARED)) {
    if (!item || typeof item.url !== 'string') continue;
    let url;
    try {
      url = new URL(item.url, origin);
    } catch (err) {
      console.warn('[albumist] shared file with a bad url left out', err);
      continue;
    }
    if (url.origin !== origin) {
      console.warn('[albumist] shared file on another origin left out', url.origin);
      continue;
    }
    out.push({
      url: url.href,
      name: typeof item.name === 'string' && item.name ? item.name : url.pathname.split('/').pop() || 'photo.jpg',
      type: typeof item.type === 'string' ? item.type : '',
      size: Number(item.size) > 0 ? Number(item.size) : 0,   // 0: the sending app did not say; ingest then opens it
      // Never "now": the photo's id is made from it, and a photo shared once must be the same photo at the next import.
      // The shell always gives a date; 0 (no date) only stands in for a broken one.
      lastModified: Number.isFinite(Number(item.lastModified)) && Number(item.lastModified) > 0 ? Number(item.lastModified) : 0,
    });
  }
  return out;
}

async function readShared(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  if (!blob.size) throw new Error('the shared file is empty');
  return blob;
}

/** One shared file as ingest's PhotoSource: nothing is read before open(). */
function sharedSource(item) {
  return {
    name: item.name,
    size: item.size,
    lastModified: item.lastModified,
    async open() {
      let blob = await readShared(item.url);
      if (blob.size < item.size) {
        // cut short, or the sending app gave a wrong size: a second read tells which (a photo cut in the middle would
        // still decode, half grey, so it must not go in unnoticed)
        const again = await readShared(item.url);
        if (again.size !== blob.size && again.size < item.size) {
          throw new Error(`the shared file was cut short: ${again.size} of ${item.size} bytes`);
        }
        console.warn('[albumist] shared file shorter than announced', item.name, again.size, item.size);
        blob = again;
      }
      return new File([blob], item.name, { type: item.type || blob.type, lastModified: item.lastModified });
    },
  };
}

const shellUrls = new WeakMap();   // a source takeSharedFiles gave -> its url in the shell's list

function takeFromShell(s) {
  return shellList(s.sharedFiles()).map((item) => {
    const source = sharedSource(item);
    shellUrls.set(source, item.url);
    return source;
  });
}

// ---------------------------------------------------------------- shared files: the service worker

async function sharedCaches() {
  if (typeof caches === 'undefined') return [];
  const names = await caches.keys();
  return names.filter((n) => n === SHARED_CACHE || n.startsWith(SHARED_CACHE + '-'));
}

/** A File from one cached share entry (its name and date from the worker's headers, else the url). */
export async function fileFromResponse(url, res) {
  const blob = await res.blob();
  let name = '';
  const header = res.headers.get(NAME_HEADER);
  if (header) {
    try {
      name = decodeURIComponent(header);
    } catch (err) {
      console.warn('[albumist] shared file name header unreadable', err);
    }
  }
  if (!name) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    } catch (err) {
      console.warn('[albumist] shared file name unreadable from its url', err);
    }
  }
  const lm = Number(res.headers.get(MODIFIED_HEADER));
  return new File([blob], name || 'photo.jpg', {
    type: res.headers.get('Content-Type') || blob.type,
    lastModified: Number.isFinite(lm) && lm > 0 ? lm : Date.now(),
  });
}

async function takeFromWorker() {
  const files = [];
  const origin = globalThis.location && globalThis.location.origin;
  for (const name of await sharedCaches()) {
    const cache = await caches.open(name);
    for (const req of (await cache.keys()).slice(0, MAX_SHARED - files.length)) {
      if (origin && new URL(req.url).origin !== origin) continue;
      const res = await cache.match(req);
      if (!res) continue;
      try {
        files.push(await fileFromResponse(req.url, res));
      } catch (err) {
        console.error('[albumist] a shared file could not be read', req.url, err);
      }
    }
    await caches.delete(name);
  }
  return files;
}

// ---------------------------------------------------------------- public

/** How many shared files wait for an album (0 when none, or when nothing could be counted). */
export async function countShared() {
  let n = 0;
  const s = shell();
  if (s) n += shellList(s.sharedFiles()).length;
  try {
    for (const name of await sharedCaches()) n += (await (await caches.open(name)).keys()).length;
  } catch (err) {
    console.warn('[albumist] shared files in the cache could not be counted', err);
  }
  return Math.min(n, MAX_SHARED);
}

/**
 * Every waiting shared file, in share order: a PhotoSource (ingest.js) from the Android shell, a File from the service
 * worker, whose cache is emptied here. Call releaseSharedFiles() with this list once it is imported.
 */
export async function takeSharedFiles() {
  const files = [];
  const s = shell();
  if (s) files.push(...takeFromShell(s));
  files.push(...(await takeFromWorker()));
  return files.slice(0, MAX_SHARED);
}

/**
 * After the import: let the shell forget the files `taken` (takeSharedFiles' list). It can only forget all of them, so
 * nothing is cleared when its list is no longer the one taken: photos shared during the import wait for the next one,
 * where those already in the album are skipped. Returns whether the list was cleared.
 */
export function releaseSharedFiles(taken) {
  const urls = Array.from(taken || []).map((f) => shellUrls.get(f)).filter(Boolean);
  const s = shell();
  if (!s || !urls.length) return false;
  try {
    const now = shellList(s.sharedFiles());
    if (now.length !== urls.length || now.some((item, i) => item.url !== urls[i])) return false;
    s.clearShared();
    return true;
  } catch (err) {
    console.error('[albumist] the Android shell did not clear its shared files', err);
    return false;
  }
}
