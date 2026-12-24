// Importing picked photos into an album (spec §3.3, §4): for each file its id, EXIF and date, a master and a
// thumbnail in store/opfs.js, and an index entry in the album (a photo of the Gallery gets no master, see `ref` below); at the end the new photos are placed like the desktop's
// _merge_scan (a fresh album is auto-arranged, otherwise they go in by date).
//
// Files are read one at a time and committed in batches of BATCH, so a page closed mid-import keeps what was read
// (loadProject places those photos the next time the album opens). A file whose id the album already has is a
// duplicate, unless its stored images were evicted: then they are made again ("restored"), so picking the same
// photos again repairs an album the browser cleared. Two different files of the same photo (the same EXIF second
// and size, or the same size, pixel size and fingerprint) are duplicates as on the desktop (library.mark_duplicates).
//
// Photos come as Files (the pickers) or as PhotoSources (the phone's Gallery, Share in the Android app):
//   { name, size, lastModified, taken?: [y, mo, d, h, mi, s], ref?, open(): Promise<File>, openJpeg?(): Promise<File> }
// The id needs only the metadata, so a photo the album has is never opened, and one source is open at a time: hundreds
// of originals do not fit in memory together. openJpeg gives the photo as a JPEG made by the phone, used for a format
// this browser cannot decode. taken is the date the phone has for it: it is used when no EXIF date is found here, before
// the name, and counts as a record kept beside the photo (date_source "sidecar", as Takeout's on the desktop).
// ref says where the original stays on the phone (the Gallery's photos only): it goes on the entry, and the album keeps
// just the thumbnail. The original is still read once here, for the same dates, sizes and fingerprint as any other file.
//
// A file this phone cannot decode (usually HEIC on Android, when there is no openJpeg) is still indexed with its date
// and shown as a placeholder, left out of the export (`undecodable` on its entry). When it comes again from a source with
// openJpeg (shared first, then chosen in the Gallery), its images are made then and it becomes a normal photo. A file
// that is not an image, or is damaged, is skipped (the desktop skips unreadable photos too). Each such file is listed in
// the result's `problems` with a reason the UI shows through the strings registered below.

import { sha1Hex } from '../core/sha1.js';
import { registerStrings } from '../i18n.js';
import { StoreError } from '../store/db.js';
import { writeMaster, writeThumb } from '../store/opfs.js';
import { checkPhotos } from '../store/photos.js';
import { addPhotos, getLayout, isImporting, loadProject, saveRefs, setImporting, settleImport } from '../store/project.js';
import * as decoder from './decode.js';

export const BATCH = 50;
export const NAME_MAX = 255;
export const MAX_PROBLEMS = 200;
// decode reasons whose file is kept as a placeholder (in the album with its date, left out of the export)
const PLACEHOLDER_REASONS = new Set(['heic', 'unsupported']);

export const STRINGS = {
  ro: {
    'ingest.reason.heic': 'HEIC: telefonul acesta nu o poate deschide. Apare în album cu data ei, dar nu intră la export.',
    'ingest.reason.unsupported': 'Un format pe care telefonul acesta nu îl poate deschide. Apare în album cu data ei, dar nu intră la export.',
    'ingest.reason.corrupt': 'Fișierul pare deteriorat și nu se poate deschide; nu l-am adăugat.',
    'ingest.reason.not_image': 'Nu este o poză; nu am adăugat-o.',
    'ingest.reason.failed': 'Nu am putut citi poza (poate telefonul a rămas fără memorie). Încearc-o din nou, cu mai puține poze odată.',
    'ingest.reason.gone': 'Poza nu mai e pe telefon.',
    'ingest.storage_full': 'Telefonul nu mai are loc pentru poze. Pozele citite până aici au rămas în album; fă loc și alege-le din nou pe celelalte.',
    'ingest.busy': 'Încă adaug poze în acest album.',
  },
  en: {
    'ingest.reason.heic': 'HEIC: this phone cannot open it. It shows in the album with its date but is left out of the export.',
    'ingest.reason.unsupported': 'A format this phone cannot open. It shows in the album with its date but is left out of the export.',
    'ingest.reason.corrupt': 'The file looks damaged and cannot be opened; it was not added.',
    'ingest.reason.not_image': 'Not a photo; it was not added.',
    'ingest.reason.failed': 'Could not read the photo (the phone may have run short of memory). Try it again with fewer photos at a time.',
    'ingest.reason.gone': 'The photo is no longer on the phone.',
    'ingest.storage_full': 'The phone has no room left for photos. The photos read so far stay in the album; free some space and pick the others again.',
    'ingest.busy': 'Still adding photos to this album.',
  },
};
registerStrings(STRINGS);

/** The string key of a problem reason (STRINGS above). */
export const problemKey = (reason) => `ingest.reason.${reason}`;

// ---------------------------------------------------------------- the ports this module uses

let injected = null;

/** Use other EXIF/date/decode implementations (tests), or null to load core/exif.js, core/dates.js, decode.js. */
export function useDeps(deps) {
  injected = deps || null;
}

async function deps() {
  const d = injected || {};
  const [exif, dates] = await Promise.all([
    d.exif || import('../core/exif.js'),
    d.dates || import('../core/dates.js'),
  ]);
  return { exif, dates, decode: d.decode || decoder, layout: await getLayout() };
}

/** A port result that Python returns as a tuple: an array, or an object with the tuple's names. */
function pair(out, a, b) {
  if (Array.isArray(out)) return [out[0], out[1]];
  if (out && typeof out === 'object') return [out[a], out[b]];
  return [null, null];
}

// ---------------------------------------------------------------- pure helpers

/** The photo id, the desktop's shape: "p" + 11 hex of sha1(name + "|" + size + "|" + lastModified) (spec §4). */
export function photoId(name, size, lastModified) {
  return 'p' + sha1Hex(`${name}|${size}|${lastModified}`).slice(0, 11);
}

/** A date tuple [y, mo, d, h, mi, s] as the desktop's naive ISO text ("2024-07-14T10:22:31"), or null. */
export function isoOf(t) {
  if (!Array.isArray(t) || t.length < 3) return null;
  const [y, mo, d, h = 0, mi = 0, s = 0] = t.map(Number);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${String(y).padStart(4, '0')}-${p2(mo)}-${p2(d)}T${p2(h)}:${p2(mi)}:${p2(s)}`;
}

/** Today as the [y, m, d] tuple the date port takes (local calendar). */
export function todayTuple(d = new Date()) {
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()];
}

/** The file name shown and stored: the last path part, control characters out, at most NAME_MAX characters. */
export function cleanFileName(name) {
  const last = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const cut = Array.from(last).slice(0, NAME_MAX).join('');
  return cut || 'photo.jpg';
}

/** The folder part of a picked file's relative path ("" for the phone pickers, which give none). */
export function folderOf(file) {
  const rel = typeof file.webkitRelativePath === 'string' ? file.webkitRelativePath : '';
  const i = rel.lastIndexOf('/');
  return i > 0 ? rel.slice(0, i).replace(/[\u0000-\u001f\u007f]/g, '') : '';
}

/** "portrait" (h > w * 1.05), "landscape" (w > h * 1.05), else "square" (layout.py's photo_orient). */
export function photoOrient(w, h) {
  w = Number(w) || 0;
  h = Number(h) || 0;
  if (h > w * 1.05) return 'portrait';
  if (w > h * 1.05) return 'landscape';
  return 'square';
}

/**
 * library.mark_duplicates on the album's photo index (object, changed in place): two photos are duplicates when they
 * share a precise taken second AND the original's pixel size, or the byte size, pixel size AND fingerprint. In each
 * group the photo first in date order stays, unless the group holds photos the album already has (`prefer`): then
 * the first of those stays, so a copy imported later never pushes a placed photo out. None of those is ever marked: a
 * photo on a page that counts as a duplicate would be in the album and not in it. Recomputed from scratch.
 */
export function markDuplicates(photos, { sortIds, isPrecise, prefer = new Set() }) {
  const ids = Object.keys(photos);
  const parent = new Map(ids.map((i) => [i, i]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const groups = new Map();
  const add = (key, id) => {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(id);
  };
  for (const id of ids) {
    const p = photos[id];
    p.dup_of = null;
    const w = p.src_w || p.w, h = p.src_h || p.h;
    if (p.taken && isPrecise(p)) add(JSON.stringify(['t', p.taken, w, h]), id);
    if (p.dhash) add(JSON.stringify(['d', p.size, w, h, p.dhash]), id);
  }
  for (const g of groups.values()) {
    for (const other of g.slice(1)) {
      const a = find(g[0]), b = find(other);
      if (a !== b) parent.set(b, a);
    }
  }
  const members = new Map();
  for (const id of ids) {
    const r = find(id);
    if (!members.has(r)) members.set(r, []);
    members.get(r).push(id);
  }
  const map = new Map(Object.entries(photos));
  for (const group of members.values()) {
    if (group.length < 2) continue;
    const ordered = sortIds(map, group);
    const keep = ordered.find((i) => prefer.has(i)) || ordered[0];
    for (const id of group) if (id !== keep && !prefer.has(id)) photos[id].dup_of = keep;
  }
}

// ---------------------------------------------------------------- one file

/** A picked File or a PhotoSource, in the one shape the import works with. */
function sourceOf(item) {
  const src = { name: item.name, size: item.size, lastModified: item.lastModified, taken: item.taken || null, ref: item.ref || null, open: async () => item };
  if (typeof item.open === 'function') src.open = () => item.open();
  if (typeof item.openJpeg === 'function') src.openJpeg = () => item.openJpeg();
  return src;
}

/** `size` turned like a w x h image: a quarter turn the header did not tell shows as swapped sides. */
const turnedLike = (size, w, h) => ((w >= h) === (size.w >= size.h) ? size : { w: size.h, h: size.w });

/**
 * decode.makeImages, with the phone's own JPEG for a format this browser cannot decode. srcW and srcH stay the
 * original's when they are known (`size`). When that JPEG fails too, the original's DecodeError is thrown.
 */
async function imagesOf(decode, src, file, { kind, size }) {
  const encode = !src.ref;
  try {
    return await decode.makeImages(file, { kind, size, encode });
  } catch (err) {
    const other = err && err.name === 'DecodeError' && PLACEHOLDER_REASONS.has(err.reason) && src.openJpeg;
    if (!other) throw err;
    try {
      const jpeg = await src.openJpeg();
      const head = new Uint8Array(await jpeg.slice(0, decode.HEAD_BYTES).arrayBuffer());
      // its own size: already within MASTER_EDGE, its bytes are then kept as the master, not compressed again
      const made = await decode.makeImages(jpeg, { kind: 'jpeg', size: decode.headerSize(head, 'jpeg'), encode });
      const images = { ...made, kept: false };   // not the original's bytes
      if (!size) return images;
      const { w, h } = turnedLike(size, images.srcW, images.srcH);
      return { ...images, srcW: w, srcH: h };
    } catch (jpegErr) {
      console.error('[albumist] the phone gave no usable JPEG either', cleanFileName(src.name), jpegErr);
      throw err;
    }
  }
}

/**
 * Store what the album keeps of a photo. For one that stays within reach (src.ref) that is the thumbnail; resolves with
 * the entry's `ref`, which says how the picture is read later: as a master would have been made. Else null.
 */
async function store(pid, id, src, images) {
  if (!src.ref) await writeMaster(pid, id, images.master);
  await writeThumb(pid, id, images.thumb);
  return src.ref ? { ...src.ref, as: images.kept ? 'full' : 'jpeg' } : null;
}

/** Why a photo could not be opened: deleted since it was chosen (import/gallery.js says so), or this try failed. */
const unreadReason = (err) => (err && err.code === 'gone' ? 'gone' : 'failed');

async function readMeta(exif, file) {
  try {
    return (await exif.readMeta(file)) || null;
  } catch (err) {
    console.warn('[albumist] EXIF unreadable, the date comes from the name or the file', cleanFileName(file.name), err);
    return null;
  }
}

function dateFields(dates, meta, src, folder, today) {
  const { name, lastModified } = src;
  let r = dates.resolve({ exif: meta, name, folder, rootName: '', lastModified, today }) || {};
  if (src.taken && r.source !== 'exif') r = { taken: src.taken, source: 'sidecar', prec: 'day' };
  let info = { raw: null, camera: '', make: '', phone: false };
  try {
    info = dates.exifInfo(meta) || info;
  } catch (err) {
    console.warn('[albumist] camera details unreadable', name, err);
  }
  return {
    taken: isoOf(r.taken),
    date_source: r.taken ? (r.source || null) : null,
    date_prec: r.taken ? (r.prec || 'day') : null,
    taken_raw: isoOf(info.raw),
    camera: info.camera || '',
    camera_make: info.make || '',
    phone: Boolean(info.phone),
  };
}

/**
 * Read one new photo (`file` is what `src` opened): its index entry, and its images written to storage. Resolves
 * {entry} (entry.undecodable set when the phone cannot open it) or {problem} for a file that is not added. Storage failures reject.
 */
async function readOne(src, file, id, pid, ctx) {
  const { exif, dates, decode } = ctx.mods;
  const name = cleanFileName(src.name);
  const head = new Uint8Array(await file.slice(0, decode.HEAD_BYTES).arrayBuffer());
  const kind = decode.sniffKind(head);
  if (kind === 'unknown') return { problem: { name, reason: 'not_image' } };
  const meta = await readMeta(exif, file);
  // the upright pixel size: readMeta's (after the EXIF orientation, or a HEIF's clap + irot), else the header's
  const size = meta && meta.width > 0 && meta.height > 0
    ? { w: meta.width, h: meta.height }
    : decode.uprightSize(decode.headerSize(head, kind), (meta && meta.orientation) || 1);
  const folder = folderOf(file);
  const entry = {
    id,
    rel: folder ? `${folder}/${name}` : name,
    name,
    folder,
    w: size ? size.w : 0,
    h: size ? size.h : 0,
    orient: 'square',
    ...dateFields(dates, meta, src, folder, ctx.today),
    size: src.size,
    mtime: src.lastModified / 1000,
    dup_of: null,
    dhash: null,
    src_w: size ? size.w : 0,
    src_h: size ? size.h : 0,
    kind,
    added: new Date().toISOString(),
  };
  let images;
  try {
    images = await imagesOf(decode, src, file, { kind, size });
  } catch (err) {
    if (err && err.name === 'DecodeError') {
      // a damaged or unknown file is skipped, as the desktop skips unreadable photos; a sound photo in a format this
      // phone cannot open (HEIC on Android) stays in the album as a placeholder
      if (!PLACEHOLDER_REASONS.has(err.reason)) return { problem: { name, reason: err.reason } };
      entry.undecodable = err.reason;
      entry.orient = photoOrient(entry.w, entry.h);
      return { entry, problem: { name, reason: err.reason } };
    }
    console.error('[albumist] photo not read', name, err);
    return { problem: { name, reason: 'failed' } };
  }
  const ref = await store(pid, id, src, images);
  if (ref) entry.ref = ref;
  Object.assign(entry, {
    w: images.w, h: images.h, src_w: images.srcW, src_h: images.srcH, dhash: images.dhash,
    orient: photoOrient(images.w, images.h),
  });
  return { entry };
}

/** Bring back the picture of a photo the album already has (the browser evicted it, or its original was gone). */
async function restoreOne(src, file, id, pid, known, ctx) {
  const { decode } = ctx.mods;
  const head = new Uint8Array(await file.slice(0, decode.HEAD_BYTES).arrayBuffer());
  const kind = decode.sniffKind(head);
  const size = known.src_w > 0 && known.src_h > 0 ? { w: known.src_w, h: known.src_h } : null;
  const images = await imagesOf(decode, src, file, { kind, size });
  const ref = await store(pid, id, src, images);
  if (ref) await saveRefs(pid, { [id]: ref });
}

// ---------------------------------------------------------------- the import

/**
 * Import `files` (File[], a FileList or PhotoSource[], see the top) into the album `project` (the stored album or its
 * id).
 * `onProgress({done, total})` is called after every file. Resolves with
 *   {added, duplicates, undecodable, restored, skipped, problems: [{name, reason}], failed: [index], project}
 * where added counts the new photos in the album, duplicates the files it already had (picked again, or another copy
 * of a photo it has), undecodable the photos this phone cannot open (in the album as placeholders), restored the
 * photos of the album whose images were made again (evicted ones, placeholders that open now), skipped the files not
 * added. `problems` stops at MAX_PROBLEMS; `failed` has the place in `files` of every photo that another try may still
 * bring in, so the caller can keep offering exactly those. A `project` object passed in is updated in place with the
 * saved album. A full disk stops the import: the photos read so far are kept and placed, then it rejects with
 * StoreError("storage_full"). `opts.room()` gives the bytes left for photos (null: unknown); at 0 the import stops the
 * same way, before a write that would find the disk full.
 */
export async function ingest(files, project, onProgress, opts = {}) {
  const list = Array.from(files || []);
  const pid = project && typeof project === 'object' ? project.id : project;
  const total = list.length;
  const report = (done) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({ done, total });
    } catch (err) {
      console.warn('[albumist] import progress listener failed', err);
    }
  };
  if (isImporting(pid)) throw new StoreError('import_running', 'Photos are already being added to this album.');
  setImporting(pid, true); // before the first await, so a second call made meanwhile is refused
  const today = opts.today || todayTuple();
  const result = { added: 0, duplicates: 0, undecodable: 0, restored: 0, skipped: 0, problems: [], failed: [], project: null };
  const note = (problem, at) => {
    if (result.problems.length < MAX_PROBLEMS) result.problems.push(problem);
    if (problem.reason === 'failed' || problem.reason === 'gone') result.failed.push(at);
  };
  const checkRoom = () => {
    const left = opts.room ? opts.room() : null;
    if (left !== null && left <= 0) throw new StoreError('storage_full', 'The phone has no room left for photos.');
  };
  const newIds = [];
  let repicked = 0;
  let failure = null;
  try {
    const mods = await deps();
    const ctx = { mods, today };
    // Only a time found in the file itself tells two shots apart to the second. The phone's own date ("sidecar") does
    // not: apps write one second, or a bare day, on a whole series of different pictures.
    const isPrecise = (p) => {
      const src = p.date_source;
      if (src === 'exif') return true;
      return src === 'filename' && pair(mods.dates.takenFromName(p.name, today), 'taken', 'hasTime')[1] === true;
    };
    const prepare = (photos, assigned) => markDuplicates(photos, { sortIds: mods.layout.sortIds, isPrecise, prefer: assigned });
    const album = await loadProject(pid);
    if (!album) throw new StoreError('project_not_found', 'No such album.');
    const known = album.photos || {};
    const lost = new Set((await checkPhotos(album)).missing);
    const place = (r) => `${r.id}|${r.size}|${r.mtime}`;
    const at = new Map(Object.values(known).filter((p) => p.ref).map((p) => [place(p.ref), p.id]));
    const seen = new Set();
    report(0);
    let done = 0;
    for (let start = 0; start < total && !failure; start += BATCH) {
      const entries = [];
      for (const [i, item] of list.slice(start, start + BATCH).entries()) {
        const src = sourceOf(item);
        try {
          let file = null;
          if (!(src.size > 0)) { // the sending app gave no size, and the id needs one
            file = await src.open();
            src.size = file.size;
          }
          // a photo that moved or was downloaded again has another date now, but its entry knows where it is
          const id = (src.ref && at.get(place(src.ref))) || photoId(src.name, src.size, src.lastModified);
          if (seen.has(id)) {
            repicked += 1;
          } else if (known[id] && !(known[id].undecodable && src.openJpeg)) {
            seen.add(id);
            const k = known[id];
            if (k.undecodable || !lost.has(id)) {
              repicked += 1;
            } else {
              checkRoom();
              try {
                await restoreOne(src, file || await src.open(), id, pid, k, ctx);
                result.restored += 1;
              } catch (err) {
                if (err instanceof StoreError) throw err;
                console.error('[albumist] evicted photo not restored', cleanFileName(src.name), err);
                // its format opened once, so a refusal in spite of the phone's JPEG is only this try's
                const lasting = err && err.reason && !(src.openJpeg && PLACEHOLDER_REASONS.has(err.reason));
                note({ name: cleanFileName(src.name), reason: lasting ? err.reason : unreadReason(err) }, start + i);
              }
            }
          } else {
            // a new photo, or a placeholder of the album that the phone can now give as a JPEG
            const placeholder = known[id];
            seen.add(id);
            checkRoom();
            const r = await readOne(src, file || await src.open(), id, pid, ctx);
            if (r.problem) note(r.problem, start + i);
            if (!r.entry) {
              result.skipped += 1;
            } else if (!placeholder) {
              entries.push(r.entry);
              newIds.push(id);
            } else if (r.entry.undecodable) {
              result.undecodable += 1;
            } else {
              entries.push({ ...r.entry, added: placeholder.added });
              result.restored += 1;
            }
          }
        } catch (err) {
          if (err instanceof StoreError) { // the disk is full or storage failed: no later file would fare better
            failure = err;
            break;
          }
          // this file only (a cloud file that could not be downloaded, a read error): report it, go on
          console.error('[albumist] photo not imported', cleanFileName(src.name), err);
          note({ name: cleanFileName(src.name), reason: unreadReason(err) }, start + i);
          result.skipped += 1;
        }
        done += 1;
        report(done);
      }
      if (entries.length) await addPhotos(pid, entries, prepare);
    }
    const settled = await settleImport(pid);
    result.project = settled.project;
  } finally {
    setImporting(pid, false);
  }
  const photos = (result.project && result.project.photos) || {};
  for (const id of newIds) {
    const p = photos[id];
    if (!p) continue;
    if (p.dup_of) result.duplicates += 1;
    else if (p.undecodable) result.undecodable += 1;
    else result.added += 1;
  }
  result.duplicates += repicked;
  if (project && typeof project === 'object' && result.project) Object.assign(project, result.project);
  if (failure) {
    console.error('[albumist] import stopped', pid, failure);
    failure.result = result; // what was imported before it stopped
    throw failure;
  }
  return result;
}
