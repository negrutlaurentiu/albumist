// The full picture of an album's photo, wherever it is, and which photos have none. Everything that draws a photo
// larger than its thumbnail (the export, the film) reads it here, and every screen asks here what is missing.
//
// A photo that came through Share or a picker has a stored master (store/opfs.js): that access ends with the import.
// A photo chosen in the Android app's Gallery has only a thumbnail and, on its entry, the way back to the original:
//
//   ref  {id, name, size, mtime, as}   the MediaStore id and what the file was then; as: "full" reads the original's own
//                                      bytes, "jpeg" the phone's JPEG of at most 3000 px (import/ingest.js: the same
//                                      choice it makes for a master, so w and h of the entry are those of the picture)
//
// Copying them would fill the phone: the photos are on it already. A media id alone proves nothing, because Android
// gives ids again: the size and the date must agree too. When they do not, the photo is looked for by name and size (it
// was moved to another folder, or downloaded again from Google Photos), and the entry follows it.
//
// An album from before this has masters, and they are always read first.

import { HEAD_BYTES, headerSize, makeImages } from '../import/decode.js';
import { presentIds, readMaster as readStored } from './opfs.js';
import { saveRefs } from './project.js';

const INDEX_AGE_MS = 60000;      // how long an export trusts the list of photos it has read
const RETRY_MS = 1000;           // the phone was busy, or short of memory
const DAY_MS = 86400000;
const SAME_PICTURE_BITS = 3;     // of the 64 of a dhash: a copy compressed again, not the next shot of a series

// loaded when it is needed: import/gallery.js uses the import, which uses this module
const gallery = () => import('../import/gallery.js');

// ---------------------------------------------------------------- the original on the phone

const byNameAndSize = new WeakMap();   // index -> Map("size|name" -> photos), made for the first photo that moved

function namesakes(index, { name, size }) {
  let map = byNameAndSize.get(index);
  if (!map) {
    map = new Map();
    for (const p of index.photos) {
      const key = `${p.size}|${p.name}`;
      if (map.has(key)) map.get(key).push(p);
      else map.set(key, [p]);
    }
    byNameAndSize.set(index, map);
  }
  return map.get(`${size}|${name}`) || [];
}

/** The photo of the phone's index that `entry.ref` stands for, or null when it is not there. */
export function locate(index, entry) {
  const { ref } = entry;
  const own = index.byId.get(ref.id);
  if (own && own.size === ref.size && own.mtime === ref.mtime) return own;
  const taken = Date.parse(`${entry.taken}Z`);
  // MediaStore knows some sizes only unturned, and some not at all
  const shape = (p) => !(p.w > 0 && p.h > 0 && entry.src_w > 0 && entry.src_h > 0)
    || (Math.max(p.w, p.h) === Math.max(entry.src_w, entry.src_h) && Math.min(p.w, p.h) === Math.min(entry.src_w, entry.src_h));
  // both dates read from the file itself, by the same code: another date is another photo
  const otherDate = (p) => p.src === 'exif' && entry.date_source === 'exif' && Math.abs(p.t - taken) > DAY_MS;
  const rank = (p) => (p.mtime === ref.mtime ? 4 : 0) + (Math.abs(p.t - taken) < 2000 ? 2 : 0) + (p.id === ref.id ? 1 : 0);
  return namesakes(index, ref).filter((p) => shape(p) && !otherDate(p)).sort((a, b) => rank(b) - rank(a))[0] || null;
}

const movedTo = (ref, p) => (p.id === ref.id && p.name === ref.name && p.mtime === ref.mtime ? null
  : { ...ref, id: p.id, name: p.name, size: p.size, mtime: p.mtime });

/** How many bits two dhashes (16 hex) differ in; 64 when one is unknown. */
function bitsApart(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`), n = 0;
  for (; x; x &= x - 1n) n += 1;
  return n;
}

/**
 * The entries that can give this photo's picture: itself, then its copies in the album (duplicates that look the same).
 * A photo downloaded again in another quality is such a copy, and so is one that was shared as well.
 */
function family(photos, id) {
  const own = photos[id];
  const twins = Object.keys(photos).filter((k) => photos[k].dup_of === id && !photos[k].undecodable
    && bitsApart(photos[k].dhash, own && own.dhash) <= SAME_PICTURE_BITS);
  return [id, ...twins];
}

let seen = null;                 // {index, at, sure, stop}: the list the reads below go by

/** The phone's list of photos. The app coming back to the screen ends its life: photos may have come or gone. */
async function phoneIndex({ fresh = false } = {}) {
  if (!fresh && seen && Date.now() - seen.at < INDEX_AGE_MS) return seen.index;
  const { access, loadIndex, onAccess, GalleryError } = await gallery();
  if (access().access === 'denied') throw new GalleryError('denied', 'no access to the photos');
  const index = await loadIndex();
  if (seen) seen.stop();
  const mine = { index, at: Date.now(), sure: fresh, stop: onAccess(() => { mine.stop(); if (seen === mine) seen = null; }) };
  seen = mine;
  return index;
}

// ---------------------------------------------------------------- reading one

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const near = (a, b) => Math.abs(a - b) <= b * 0.01;

async function openOriginal(photo, entry) {
  const src = (await gallery()).source(photo);
  if (entry.ref.as === 'full') return src.open();
  const bmp = await src.jpegBitmap();
  if (bmp) {
    if (near(bmp.width, entry.w) && near(bmp.height, entry.h)) return bmp;
    bmp.close();
  }
  try {
    const jpeg = await src.openJpeg();
    const size = headerSize(new Uint8Array(await jpeg.slice(0, HEAD_BYTES).arrayBuffer()), 'jpeg');
    if (size && near(size.w, entry.w) && near(size.h, entry.h)) return jpeg;
    console.warn('[albumist] the phone turned or cut a photo differently', entry.id, size);
  } catch (err) {
    if (err.code !== 'failed') throw err;
    console.warn('[albumist] the phone gave no JPEG of a photo', entry.id, err);
  }
  // as the import saw it: decoded here, at the reduced size
  const size = entry.src_w > 0 && entry.src_h > 0 ? { w: entry.src_w, h: entry.src_h } : null;
  return (await makeImages(await src.open(), { kind: entry.kind, size })).master;
}

async function readOriginal(photos, ids) {
  for (let again = false; ; again = true) {
    const index = await phoneIndex({ fresh: again });
    let entry = null, photo = null;
    for (const id of ids) {
      photo = locate(index, photos[id]);
      if (photo) { entry = photos[id]; break; }
    }
    if (!photo) {
      // it may have come back since the list was read; asked once, not for each of 200 deleted photos
      if (again || (seen && seen.sure)) return null;
      continue;
    }
    try {
      return await openOriginal(photo, entry);
    } catch (err) {
      if (err.code === 'denied') throw err;
      if (again) {
        if (err.code !== 'gone') err.reason = 'unreadable';   // it is there, and does not open
        throw err;
      }
      if (err.code !== 'gone') await wait(RETRY_MS);
    }
  }
}

let turn = Promise.resolve();    // one original at a time: it is the largest thing in memory

/**
 * The picture of a photo of `project`: the stored master, else the original on the phone, read now and kept by nobody.
 * A Blob, or an ImageBitmap the caller closes (what decodeMaster of export/render.js takes). Null when there is none; rejects when the phone refuses (err.reason "unreadable": the photo does not open).
 */
export async function readMaster(project, photoId) {
  const photos = project.photos || {};
  const ids = family(photos, photoId);
  for (const id of ids) {
    const stored = await readStored(project.id, id);
    if (stored) return stored;
  }
  const refs = ids.filter((id) => photos[id] && photos[id].ref);
  if (!refs.length) return null;
  const read = turn.then(() => readOriginal(photos, refs));
  turn = read.catch(() => {});
  return read;
}

// ---------------------------------------------------------------- what is missing

/** The phone's photos now, or why they cannot be known: {index} or {why: 'denied' | 'failed'}. */
async function phoneNow() {
  try {
    return { index: await phoneIndex({ fresh: true }) };
  } catch (err) {
    if (err && err.code === 'denied') return { why: 'denied' };
    console.warn('[albumist] the photos on the phone could not be listed', err);
    return { why: 'failed' };
  }
}

/**
 * Which photos of an album have no picture to print: {missing: [id], why: {id: reason}, expected, evicted}. Reasons:
 *   'copy'     the stored copies are gone (the browser cleared them): choosing the photo again brings them back
 *   'gone'     the original is no longer on the phone, or was changed
 *   'partial'  the same, but the user lets Albumist see only some photos: it may be one of the others
 *   'denied'   no access to the photos at all; 'failed': the phone did not answer
 * All originals are looked up in one list, and entries whose original moved follow it (in `project` and in the store).
 * Photos the phone could never open (`undecodable`) are not counted; `evicted`: every photo lost its copies. A duplicate
 * may lose its original: it is on no page.
 */
export async function checkPhotos(project) {
  const photos = project.photos && typeof project.photos === 'object' ? project.photos : {};
  const { masters, thumbs } = await presentIds(project.id);
  const why = {}, onPhone = [];
  let expected = 0;
  for (const [id, p] of Object.entries(photos)) {
    if (!p || p.undecodable) continue;
    expected += 1;
    if (!thumbs.has(id)) { why[id] = 'copy'; continue; }
    if (masters.has(id) || (p.ref && p.dup_of)) continue;
    const ids = family(photos, id);
    if (ids.some((k) => masters.has(k))) continue;
    const refs = ids.filter((k) => photos[k].ref);
    if (refs.length) onPhone.push([id, refs]);
    else why[id] = 'copy';
  }
  if (onPhone.length) {
    const phone = await phoneNow();
    const moved = {};
    for (const [id, refs] of onPhone) {
      let found = null;
      for (const k of phone.index ? refs : []) {
        found = locate(phone.index, photos[k]);
        if (!found) continue;
        const ref = movedTo(photos[k].ref, found);
        if (ref) { photos[k].ref = ref; moved[k] = ref; }
        break;
      }
      if (!found) why[id] = phone.why || (phone.index.access === 'partial' ? 'partial' : 'gone');
    }
    if (Object.keys(moved).length) {
      try {
        await saveRefs(project.id, moved);
      } catch (err) {              // found again at the next look
        console.warn('[albumist] the new places of some photos were not saved', err);
      }
    }
  }
  const missing = Object.keys(photos).filter((id) => why[id]);
  return { missing, why, expected, evicted: expected > 0 && missing.filter((id) => why[id] === 'copy').length === expected };
}
