// The phone's photo index for the Gallery screen, as plain data: what /gallery/index and /gallery/meta send (see
// import/gallery.js), turned into one object per photo with one best date, a class and, once it is read, a place.
// Pure functions, no I/O: core/events.js and core/gallery-views.js group these objects.
//
// A photo's date `t` is the local wall clock at the place it was taken, encoded as if it were UTC, in ms: grouping
// then never touches a time zone, and a photo from a trip abroad stays on the day the traveller saw. `src` says where
// it comes from, best first:
//
//   'exif'   the date in the photo. The phone sends the raw text and dates.js parses it, as it does at import, so a
//            group and the album cannot disagree
//   'taken'  MediaStore's DATE_TAKEN. It is ignored when it equals the file's date: older Android versions fill it
//            from there, and that is often the day the photo was copied
//   'name'   a date in the file name (WhatsApp, screenshots, most cameras)
//   'file'   the file's own date, uncertain
//   null     no plausible date at all; `t` is null too

import { parseExifDatetime, plausible, takenFromName } from './dates.js';

const MINUTE = 60000;

const TAKEN_IS_FILE_MS = 2000; // DATE_TAKEN this close to the file's date was copied from it
const JUNK_BYTES = 30 * 1024; // stickers, icons, previews
const JUNK_SIDE = 400;

const CAMERA_PATH = /^dcim\/(?:camera|\d{3}[a-z_]+)\//i; // DCIM/Camera/, DCIM/100ANDRO/
const SCREENSHOT_PATH = /(?:^|\/)screenshot/i; // Pictures/Screenshots/, DCIM/Screenshots/
const SCREENSHOT_NAME = /^screenshot/i;
const APP_PATH = /whatsapp|telegram|viber|signal|messenger|facebook|instagram/i;
const DOWNLOAD_PATH = /^download\//i;

// ---------------------------------------------------------------- dates

/** The wall clock of an instant in the phone's time zone, as [y, mo, d, h, mi, s]; null when it is not a time. */
function clockOf(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
}

/**
 * A dates.js datetime as `t`. Midnight sharp is a date without a time (scanners, retouching programs), so it becomes
 * noon: a day starts at 04:00 in the Gallery, and 00:00 would put the photo on the day before. A real photo of that
 * very second lands on its own calendar day, which is harmless.
 */
function encode([y, mo, d, h, mi, s]) {
  const noTime = h === 0 && mi === 0 && s === 0;
  return Date.UTC(y, mo - 1, d, noTime ? 12 : h, mi, s);
}

/** An instant (epoch ms) in the encoding of `t`, so the two can be compared. */
export function wallClock(ms) {
  return ms - new Date(ms).getTimezoneOffset() * MINUTE;
}

/** The best date without opening the photo: [t, src]. */
function dateOf(name, taken, mtime, added, today) {
  const known = Math.abs(taken - mtime) > TAKEN_IS_FILE_MS ? clockOf(taken) : null;
  if (known && plausible(known, today)) return [encode(known), 'taken'];
  const [named] = takenFromName(name, today);
  if (named) return [encode(named), 'name'];
  // The older of the two: a copy keeps the original's date in one of them more often than not.
  const file = clockOf(mtime > 0 && added > 0 ? Math.min(mtime, added) : Math.max(mtime, added));
  return file && plausible(file, today) ? [encode(file), 'file'] : [null, null];
}

// ---------------------------------------------------------------- classes

/**
 * What a file is, from its folder (RELATIVE_PATH, '/'-terminated), name, size in bytes and sides in px (0 = unknown):
 * 'camera', 'screenshot', 'app' (messaging and social apps), 'download', 'junk' (too small to print) or 'other'.
 * A camera folder is trusted before the size: a dark photo can be a very small file.
 */
export function classify(path, name, size, w, h) {
  if (SCREENSHOT_PATH.test(path) || SCREENSHOT_NAME.test(name)) return 'screenshot';
  if (APP_PATH.test(path)) return 'app';
  if (CAMERA_PATH.test(path)) return 'camera';
  if (size < JUNK_BYTES || (w > 0 && h > 0 && w < JUNK_SIDE && h < JUNK_SIDE)) return 'junk';
  return DOWNLOAD_PATH.test(path) ? 'download' : 'other';
}

/**
 * True for what the Gallery hides until asked. A download counts only without a date of its own (EXIF, DATE_TAKEN):
 * some phones save the photos fetched from Google Photos in Download/, and those must stay visible.
 */
export function isClutter(photo) {
  if (photo.cls === 'download') return photo.src !== 'exif' && photo.src !== 'taken';
  return photo.cls === 'screenshot' || photo.cls === 'app' || photo.cls === 'junk';
}

// ---------------------------------------------------------------- the index

/**
 * The answer of /gallery/index as an Index: {gen, access, location, photos, byId, buckets, places, today}. A photo is
 * {id, name, size, mtime, added, w, h, type, bucket, cls, t, src, lat, lng, place}; place is an index into `places`,
 * -1 for none. `today` ([y, m, d], default the device's date) is dates.js's plausibility clock; applyMeta reuses it.
 */
export function parseIndex(json, { today } = {}) {
  const clock = today || clockOf(Date.now()).slice(0, 3);
  const folders = json.buckets.map(([id, name, path]) => ({ id: String(id), name: name || '', path: path || '' }));
  const nowhere = { id: '', name: '', path: '' };
  const photos = json.rows.map(([id, name, size, mtime, taken, added, w, h, bucketIdx, typeIdx]) => {
    const bucket = folders[bucketIdx] || nowhere;
    const [t, src] = dateOf(name, taken, mtime, added, clock);
    return {
      id, name, size, mtime, added, w, h, type: json.types[typeIdx] || '', bucket: bucket.id,
      cls: classify(bucket.path, name, size, w, h), t, src, lat: null, lng: null, place: -1,
    };
  });
  return {
    gen: json.gen,
    access: json.access,
    location: Boolean(json.location),
    photos,
    byId: new Map(photos.map((p) => [p.id, p])),
    buckets: new Map(folders.map((b) => [b.id, b])),
    places: new Map(),
    today: clock,
  };
}

/** A real position: 0,0 is what a camera writes when it has none. */
function onEarth(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    && !(lat === 0 && lng === 0);
}

/**
 * Adds one answer of /gallery/meta (EXIF dates, positions and place names) to the index, in place. Returns how many
 * photos changed, so the screen regroups only when there is something new.
 */
export function applyMeta(index, json) {
  for (const [key, [ro, en, cc, county]] of Object.entries(json.places || {})) {
    index.places.set(Number(key), { ro, en, cc, county });
  }
  let changed = 0;
  for (const [id, text, lat, lng, place] of json.rows) {
    const p = index.byId.get(id);
    if (!p) continue; // deleted since, or not a photo the index lists
    const exif = text ? parseExifDatetime(text, index.today) : null;
    const located = onEarth(lat, lng);
    const next = {
      t: exif ? encode(exif) : p.t,
      src: exif ? 'exif' : p.src,
      lat: located ? lat : null,
      lng: located ? lng : null,
      place: located && place >= 0 ? place : -1,
    };
    if (Object.keys(next).every((k) => p[k] === next[k])) continue;
    Object.assign(p, next);
    changed += 1;
  }
  return changed;
}

/** A place's name in `lang`, '' without a place. `county` adds the Romanian county: 4,700 villages share a name. */
export function placeLabel(place, lang, { county = false } = {}) {
  if (!place) return '';
  const name = (lang === 'ro' ? place.ro || place.en : place.en || place.ro) || '';
  return county && place.county && place.county !== place.ro ? `${name}, ${place.county}` : name;
}
