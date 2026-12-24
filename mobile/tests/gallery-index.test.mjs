// Unit tests for app/core/gallery-index.js: the phone's index rows as photos with one best date, a class and a place.

// DATE_TAKEN and the file dates are instants, `t` is a wall clock: pin a zone with a summer offset (+3) and a winter
// one (+2), so a UTC slip shows.
process.env.TZ = 'Europe/Bucharest';

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applyMeta, classify, isClutter, parseIndex, placeLabel, wallClock } from '../app/core/gallery-index.js';

const TODAY = [2026, 6, 15];
const COPIED = Date.UTC(2026, 4, 1, 9, 0, 0); // 12:00 in Bucharest

const BUCKETS = [['-1739773001', 'Camera', 'DCIM/Camera/'], ['55', 'Download', 'Download/'], ['7', null, null]];

/** One index row; the file's dates default to the day of the copy. */
const row = (id, name, { size = 3e6, mtime = COPIED, taken = 0, added = COPIED, w = 4000, h = 3000, bucket = 0 } = {}) => (
  [id, name, size, mtime, taken, added, w, h, bucket, 0]);
const parse = (...rows) => parseIndex({
  v: 1, gen: '0123456789abcdef', access: 'full', location: true, types: ['image/jpeg'], buckets: BUCKETS, rows,
}, { today: TODAY });
const when = (p) => [p.t === null ? null : new Date(p.t).toISOString().slice(0, 19), p.src];

test('rows become photos, with numeric ids and the bucket by id', () => {
  const index = parse(row(1000000123, 'IMG_20250712_102231.jpg'), row(12, 'x.jpg', { bucket: 2 }));
  assert.deepEqual(index.photos[0], {
    id: 1000000123, name: 'IMG_20250712_102231.jpg', size: 3e6, mtime: COPIED, added: COPIED, w: 4000, h: 3000,
    type: 'image/jpeg', bucket: '-1739773001', cls: 'camera', t: Date.UTC(2025, 6, 12, 10, 22, 31), src: 'name',
    lat: null, lng: null, place: -1,
  });
  assert.equal(index.byId.get(12), index.photos[1]);
  assert.deepEqual(index.buckets.get('-1739773001'), { id: '-1739773001', name: 'Camera', path: 'DCIM/Camera/' });
  assert.deepEqual(index.buckets.get('7'), { id: '7', name: '', path: '' });
  assert.deepEqual([index.gen, index.access, index.location, index.places.size], ['0123456789abcdef', 'full', true, 0]);
});

test('without EXIF: DATE_TAKEN, then the file name, then the older file date', () => {
  const summer = Date.UTC(2025, 6, 12, 21, 30, 0); // 00:30 on the 13th in Bucharest
  const winter = Date.UTC(2025, 0, 12, 21, 30, 0); // 23:30
  const cases = [
    [row(1, 'IMG_20250101_101010.jpg', { taken: summer }), '2025-07-13T00:30:00', 'taken'],
    [row(1, 'a.jpg', { taken: winter }), '2025-01-12T23:30:00', 'taken'],
    // a DATE_TAKEN copied from the file's date says nothing
    [row(1, 'IMG_20250101_101010.jpg', { taken: COPIED + 2000 }), '2025-01-01T10:10:10', 'name'],
    [row(1, 'a.jpg', { taken: COPIED + 2001 }), '2026-05-01T12:00:02', 'taken'],
    // an implausible one neither
    [row(1, 'IMG_20250101_101010.jpg', { taken: Date.UTC(1980, 0, 1) }), '2025-01-01T10:10:10', 'name'],
    [row(1, 'IMG-20250305-WA0001.jpg'), '2025-03-05T12:00:00', 'name'],
    [row(1, 'a.jpg', { mtime: winter }), '2025-01-12T23:30:00', 'file'],
    [row(1, 'a.jpg', { added: winter }), '2025-01-12T23:30:00', 'file'],
    [row(1, 'a.jpg', { mtime: 0, added: winter }), '2025-01-12T23:30:00', 'file'],
    [row(1, 'a.jpg', { mtime: 0, added: 0 }), null, null],
    [row(1, 'a.jpg', { mtime: Date.UTC(1975, 0, 1) }), null, null],
  ];
  for (const [r, t, src] of cases) assert.deepEqual(when(parse(r).photos[0]), [t, src], JSON.stringify(r));
});

test('without `today` the device\'s date decides what is plausible', () => {
  const next = new Date().getFullYear() + 2;
  const { photos } = parseIndex({ types: [], buckets: [], rows: [row(1, `IMG_${next}0101_101010.jpg`)] });
  assert.notEqual(photos[0].src, 'name');
});

test('applyMeta: the EXIF date wins, positions and places arrive, and only real changes count', () => {
  const taken = Date.UTC(2025, 6, 12, 7, 0, 0);
  const index = parse(row(1, 'a.jpg', { taken }), row(2, 'b.jpg', { taken }), row(3, 'c.jpg', { taken }));
  const batch = {
    v: 1, next: 4, total: 4, done: true,
    rows: [[1, '2024:07:14 10:22:31', 45.65, 25.6, 1234], [2, null, null, null, -1], [3, 'garbage', 0, 0, 1234], [99, null, 1, 1, -1]],
    places: { 1234: ['Brașov', 'Brasov', 'RO', 'Brașov'] },
  };
  assert.equal(applyMeta(index, batch), 1);
  const [a, b, c] = index.photos;
  assert.deepEqual([...when(a), a.lat, a.lng, a.place], ['2024-07-14T10:22:31', 'exif', 45.65, 25.6, 1234]);
  assert.deepEqual([...when(b), b.lat, b.place], ['2025-07-12T10:00:00', 'taken', null, -1]);
  assert.deepEqual([...when(c), c.lat, c.place], ['2025-07-12T10:00:00', 'taken', null, -1]); // 0,0 is not a place
  assert.deepEqual(index.places.get(1234), { ro: 'Brașov', en: 'Brasov', cc: 'RO', county: 'Brașov' });
  assert.equal(applyMeta(index, batch), 0);
});

test('applyMeta: a reset camera clock does not replace a better date', () => {
  const index = parse(row(1, 'IMG_20250101_101010.jpg'));
  assert.equal(applyMeta(index, { rows: [[1, '1980:01:01 00:00:00', null, null, -1]], places: {} }), 0);
  assert.equal(index.photos[0].src, 'name');
});

test('a date without a time stays on its day (a day starts at 04:00)', () => {
  const index = parse(row(1, 'scan.jpg'));
  applyMeta(index, { rows: [[1, '1998:07:14 00:00:00', null, null, -1]] });
  assert.deepEqual(when(index.photos[0]), ['1998-07-14T12:00:00', 'exif']);
});

test('classes come from the folder, then the name and the size', () => {
  const cases = [
    ['DCIM/Camera/', 'IMG_1.jpg', 'camera'],
    ['dcim/camera/2024/', 'IMG_1.jpg', 'camera'],
    ['DCIM/100ANDRO/', 'DSC_1.jpg', 'camera'],
    ['DCIM/101_PANA/', 'P1.jpg', 'camera'],
    ['DCIM/Restored/', 'IMG_1.jpg', 'other'],
    ['Pictures/Old phone/', 'IMG_1.jpg', 'other'],
    ['Pictures/Screenshots/', '1.jpg', 'screenshot'],
    ['DCIM/Screenshots/', '1.jpg', 'screenshot'],
    ['DCIM/Camera/', 'Screenshot_20250101.jpg', 'screenshot'],
    ['Pictures/My screenshots/', '1.jpg', 'other'], // only a folder whose name starts with it
    ['Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/', 'IMG-1.jpg', 'app'],
    ['Pictures/Telegram/', '1.jpg', 'app'],
    ['Download/', '1.jpg', 'download'],
    ['Download/Trip/', '1.jpg', 'download'],
    ['Pictures/Download/', '1.jpg', 'other'],
    ['', '1.jpg', 'other'],
  ];
  for (const [path, name, cls] of cases) assert.equal(classify(path, name, 3e6, 4000, 3000), cls, path + name);
  assert.equal(classify('Pictures/', 'a.jpg', 30 * 1024 - 1, 4000, 3000), 'junk');
  assert.equal(classify('Pictures/', 'a.jpg', 30 * 1024, 4000, 3000), 'other');
  assert.equal(classify('Pictures/', 'a.jpg', 3e6, 399, 399), 'junk');
  assert.equal(classify('Pictures/', 'a.jpg', 3e6, 399, 400), 'other');
  assert.equal(classify('Pictures/', 'a.jpg', 3e6, 0, 0), 'other'); // unknown sides
  assert.equal(classify('DCIM/Camera/', 'a.jpg', 20000, 4000, 3000), 'camera'); // a dark photo is small
});

test('a download is clutter only until it has a date of its own', () => {
  const clutter = (cls, src) => isClutter({ cls, src });
  assert.deepEqual(['exif', 'taken', 'name', 'file', null].map((src) => clutter('download', src)),
    [false, false, true, true, true]);
  assert.deepEqual(['camera', 'other', 'screenshot', 'app', 'junk'].map((cls) => clutter(cls, 'exif')),
    [false, false, true, true, true]);
});

test('place names in both languages, with the county when it adds something', () => {
  const bran = { ro: 'Bran', en: 'Bran', cc: 'RO', county: 'Brașov' };
  const rome = { ro: 'Roma', en: 'Rome', cc: 'IT', county: '' };
  const brasov = { ro: 'Brașov', en: 'Brasov', cc: 'RO', county: 'Brașov' };
  assert.deepEqual([placeLabel(rome, 'ro'), placeLabel(rome, 'en')], ['Roma', 'Rome']);
  assert.deepEqual([bran, rome, brasov].map((p) => placeLabel(p, 'ro', { county: true })), ['Bran, Brașov', 'Roma', 'Brașov']);
  assert.equal(placeLabel(brasov, 'en', { county: true }), 'Brasov');
  assert.equal(placeLabel(bran, 'ro'), 'Bran');
  assert.equal(placeLabel(undefined, 'ro'), '');
});

test('wallClock follows summer time', () => {
  assert.equal(wallClock(Date.UTC(2025, 6, 1, 12)), Date.UTC(2025, 6, 1, 15));
  assert.equal(wallClock(Date.UTC(2025, 0, 1, 12)), Date.UTC(2025, 0, 1, 14));
});
