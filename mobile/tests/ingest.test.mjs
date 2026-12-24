// import/ingest.js with the real core/exif.js, core/dates.js and core/layout.js over the in-memory storage; only the
// canvas decode is faked (node has no image decoder): it makes tiny stand-in images, refuses HEIC as Chrome on
// Android does, and refuses files named "broken*" as damaged. Synthetic photos only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as formats from '../app/core/formats.js';
import * as layout from '../app/core/layout.js';
import * as realDecode from '../app/import/decode.js';
import {
  BATCH, MAX_PROBLEMS, STRINGS, cleanFileName, folderOf, ingest, isoOf, markDuplicates, photoId, photoOrient, useDeps,
} from '../app/import/ingest.js';
import { presentIds } from '../app/store/opfs.js';
import { checkPhotos } from '../app/store/photos.js';
import { createProject, historyCounts, loadProject, photosMap, useLayout } from '../app/store/project.js';
import { freshStorage } from './fakes/env.mjs';

process.env.TZ = 'UTC';
formats.load(JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')));
useLayout(layout);

const FIX = new URL('./fixtures/exif/', import.meta.url);
const FMT = formats.withCapacity(formats.preset('pockets-10x15-2h'), 8);
const TODAY = [2026, 12, 23];
const T0 = Date.UTC(2026, 0, 2);

// ---------------------------------------------------------------- synthetic files

/** A minimal baseline JPEG header (SOI, a comment that makes the bytes unique, SOF0 w x h, EOI). */
function jpegBytes(w, h, tag) {
  const com = Array.from(new TextEncoder().encode(tag));
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xfe, ((com.length + 2) >> 8) & 255, (com.length + 2) & 255, ...com,
    0xff, 0xc0, 0, 17, 8, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    0xff, 0xd9,
  ]);
}

const file = (bytes, name, lastModified = T0, type = 'image/jpeg') => new File([bytes], name, { type, lastModified });
/** IMG_2024MMDD_HHMMSS.jpg: dated by its name (to the second). */
const named = (mo, d, h, { w = 4000, hgt = 3000, lm = T0 } = {}) => {
  const n = `IMG_2024${String(mo).padStart(2, '0')}${String(d).padStart(2, '0')}_${String(h).padStart(2, '0')}0000.jpg`;
  return file(jpegBytes(w, hgt, n), n, lm);
};
const fixture = (name, as = name, lm = T0) => file(readFileSync(new URL(name, FIX)), as, lm, name.endsWith('.heic') ? 'image/heic' : 'image/jpeg');
const idOf = (f) => photoId(f.name, f.size, f.lastModified);

const fakeDecode = {
  ...realDecode,
  calls: 0,
  async makeImages(f, { kind, size }) {
    fakeDecode.calls += 1;
    if (kind === 'heic') throw new realDecode.DecodeError('heic', 'no HEVC decoder');
    if (f.name.startsWith('broken')) throw new realDecode.DecodeError(realDecode.reasonFor(kind), 'damaged');
    const bytes = new Uint8Array(await f.arrayBuffer());
    const digest = createHash('sha1').update(bytes).digest('hex');
    const s = size || { w: 100, h: 100 };
    const m = realDecode.fitWithin(s.w, s.h, realDecode.MASTER_EDGE);
    return {
      master: new Blob([`M ${digest}`]), thumb: new Blob([`T ${digest}`]), w: m.w, h: m.h, srcW: s.w, srcH: s.h,
      dhash: digest.slice(0, 16), kept: m.scale === 1,
    };
  },
};
useDeps({ decode: fakeDecode });

async function album() {
  return createProject({ name: 'Vara', format: FMT });
}
const placed = (p) => p.pages.flatMap((pg) => pg.slots.flatMap((c) => (c ? c.photos : [])));
const quiet = async (fn) => {
  const saved = [console.error, console.warn];
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    [console.error, console.warn] = saved;
  }
};

// ---------------------------------------------------------------- pure helpers

test('photoId is the desktop shape: "p" + 11 hex of sha1(name|size|lastModified)', () => {
  const cases = [['IMG_1234.jpg', 2345678, 1720950000000], ['Poză de vară ș.jpg', 1, 0], ['a|b.jpg', 10, 1]];
  for (const [n, s, lm] of cases) {
    const want = 'p' + createHash('sha1').update(`${n}|${s}|${lm}`, 'utf8').digest('hex').slice(0, 11);
    assert.equal(photoId(n, s, lm), want);
  }
});

test('isoOf, cleanFileName, folderOf and photoOrient', () => {
  const iso = [[[2024, 7, 14, 10, 22, 31], '2024-07-14T10:22:31'], [[999, 1, 2, 3, 4, 5], '0999-01-02T03:04:05'], [[2024, 7, 14], '2024-07-14T00:00:00'], [null, null], [[2024], null]];
  for (const [t, want] of iso) assert.equal(isoOf(t), want, JSON.stringify(t));
  const names = [['IMG_1.jpg', 'IMG_1.jpg'], ['DCIM/Camera/IMG_2.jpg', 'IMG_2.jpg'], ['C:\\x\\y.jpg', 'y.jpg'], ['a\u0000b\n.jpg', 'ab.jpg'], ['', 'photo.jpg'], ['ș'.repeat(300), 'ș'.repeat(255)]];
  for (const [n, want] of names) assert.equal(cleanFileName(n), want, n);
  assert.equal(folderOf({ webkitRelativePath: 'Poze/2019 Vara/IMG_1.jpg' }), 'Poze/2019 Vara');
  assert.equal(folderOf({ webkitRelativePath: '' }), '');
  assert.equal(folderOf({}), '');
  const orient = [[3000, 4000, 'portrait'], [4000, 3000, 'landscape'], [100, 104, 'square'], [104, 100, 'square'], [0, 0, 'square']];
  for (const [w, h, want] of orient) {
    assert.equal(photoOrient(w, h), want);
    assert.equal(layout.photoOrient(w, h), want, 'same rule as the layout port');
  }
});

test('markDuplicates groups like library.mark_duplicates', () => {
  const P = (id, o) => ({ id, name: `${id}.jpg`, folder: '', w: 4000, h: 3000, taken: '2024-07-14T10:00:00', date_source: 'exif', size: 100, dhash: null, dup_of: 'stale', ...o });
  const precise = (p) => p.date_source === 'exif';
  const cases = [
    ['same precise second and size', { a: P('a'), b: P('b') }, [], { a: null, b: 'a' }],
    ['same second, other size', { a: P('a'), b: P('b', { w: 1600, h: 1200 }) }, [], { a: null, b: null }],
    ['the original size decides, not the master', { a: P('a', { src_w: 6000, src_h: 4000 }), b: P('b', { w: 4000, h: 3000 }) }, [], { a: null, b: null }],
    ['imprecise dates never group', { a: P('a', { date_source: 'file' }), b: P('b', { date_source: 'file' }) }, [], { a: null, b: null }],
    ['same fingerprint, size and pixel size', { a: P('a', { taken: null, dhash: 'f0' }), b: P('b', { taken: null, dhash: 'f0' }) }, [], { a: null, b: 'a' }],
    ['same fingerprint, other byte size', { a: P('a', { taken: null, dhash: 'f0' }), b: P('b', { taken: null, dhash: 'f0', size: 99 }) }, [], { a: null, b: null }],
    ['the earliest in date order stays', { b: P('b', { taken: '2024-07-14T10:00:00' }), a: P('a', { taken: '2024-07-14T10:00:00' }) }, [], { a: null, b: 'a' }],
    ['a photo the album has stays', { a: P('a'), b: P('b') }, ['b'], { a: 'b', b: null }],
    ['two photos the album has both stay', { a: P('a'), b: P('b'), c: P('c') }, ['b', 'c'], { a: 'b', b: null, c: null }],
    ['chains join (second, then fingerprint)', { a: P('a', { dhash: 'x' }), b: P('b', { dhash: 'y' }), c: P('c', { taken: null, dhash: 'y' }) }, [], { a: null, b: 'a', c: 'a' }],
  ];
  for (const [name, photos, prefer, want] of cases) {
    markDuplicates(photos, { sortIds: layout.sortIds, isPrecise: precise, prefer: new Set(prefer) });
    assert.deepEqual(Object.fromEntries(Object.entries(photos).map(([k, p]) => [k, p.dup_of])), want, name);
  }
});

test('the per-file messages exist in Romanian and English', () => {
  assert.deepEqual(Object.keys(STRINGS.ro).sort(), Object.keys(STRINGS.en).sort());
  for (const r of ['heic', 'unsupported', 'corrupt', 'not_image', 'failed']) assert.ok(STRINGS.ro[`ingest.reason.${r}`] && STRINGS.en[`ingest.reason.${r}`], r);
});

// ---------------------------------------------------------------- the import

function firstPick() {
  return [
    named(7, 3, 9), named(7, 1, 10), named(7, 2, 11, { w: 3000, hgt: 4000 }), named(7, 5, 12), named(7, 4, 8),
    fixture('le-full.jpg', 'DSC_0001.jpg'),           // EXIF 2024-07-14 10:22:31, Apple iPhone 12, orientation 6
    fixture('heic-o6.heic', 'IMG_0007.HEIC'),           // a HEIC: indexed, not decodable here
    file(new TextEncoder().encode('not a photo'), 'notes.txt', T0, 'text/plain'),
    file(jpegBytes(40, 30, 'x'), 'broken.jpg'),
  ];
}

test('a first import indexes, stores images, skips what it must and auto-arranges by date', async () => {
  const { fs } = freshStorage();
  const p = await album();
  const files = firstPick();
  const progress = [];
  const res = await quiet(() => ingest(files, p, (x) => progress.push(x), { today: TODAY }));
  assert.deepEqual({ ...res, problems: undefined, project: undefined },
    { added: 6, duplicates: 0, undecodable: 1, restored: 0, skipped: 2, problems: undefined, failed: [], project: undefined });
  assert.deepEqual(res.problems, [
    { name: 'IMG_0007.HEIC', reason: 'heic' }, { name: 'notes.txt', reason: 'not_image' }, { name: 'broken.jpg', reason: 'corrupt' },
  ]);
  assert.deepEqual(progress[0], { done: 0, total: 9 });
  assert.deepEqual(progress.at(-1), { done: 9, total: 9 });
  assert.equal(progress.length, 10);

  const saved = await loadProject(p.id);
  assert.equal(p.version, saved.version, 'the project passed in is updated in place');
  assert.equal(Object.keys(saved.photos).length, 7);
  const exif = saved.photos[idOf(files[5])];
  assert.deepEqual(
    { name: exif.name, taken: exif.taken, src: exif.date_source, cam: exif.camera, make: exif.camera_make, phone: exif.phone, w: exif.w, h: exif.h, orient: exif.orient, kind: exif.kind },
    { name: 'DSC_0001.jpg', taken: '2024-07-14T10:22:31', src: 'exif', cam: 'Apple iPhone 12', make: 'Apple', phone: true, w: 30, h: 40, orient: 'portrait', kind: 'jpeg' },
  );
  const byName = saved.photos[idOf(files[2])];
  assert.deepEqual([byName.taken, byName.date_source, byName.orient, byName.size, byName.mtime], ['2024-07-02T11:00:00', 'filename', 'portrait', files[2].size, T0 / 1000]);
  const heic = saved.photos[idOf(files[6])];
  assert.equal(heic.undecodable, 'heic');
  assert.ok(heic.w > 0 && heic.h > 0, 'its size comes from the HEIF boxes');

  // placed exactly as the layout port arranges the eligible photos (the HEIC placeholder included)
  const photos = photosMap(saved);
  const eligible = layout.sortIds(photos, Object.keys(saved.photos));
  const [pages, unplaced] = layout.autoArrange(photos, FMT, eligible);
  assert.deepEqual([saved.pages, saved.unplaced], [pages, unplaced]);
  assert.deepEqual(new Set(placed(saved)), new Set(Object.keys(saved.photos)), 'all 7 fit the 8 slots');
  assert.deepEqual(await historyCounts(p.id), { undo: 0, redo: 0 });

  // images: a master and a thumbnail per decodable photo, none for the HEIC
  const ids = await presentIds(p.id);
  assert.equal(ids.masters.size, 6);
  assert.equal(ids.thumbs.size, 6);
  assert.ok(!ids.masters.has(heic.id));
  assert.equal(fs.paths().length, 12);
});

test('picking the same files again adds nothing; a copy of a photo is a duplicate, not placed', async () => {
  freshStorage();
  const p = await album();
  const files = firstPick();
  await quiet(() => ingest(files, p, null, { today: TODAY }));
  const v = (await loadProject(p.id)).version;
  const again = await quiet(() => ingest(firstPick(), p.id, null, { today: TODAY }));
  assert.deepEqual([again.added, again.duplicates, again.undecodable, again.skipped], [0, 7, 0, 2]);
  assert.equal((await loadProject(p.id)).version, v, 'nothing written');

  const copy = fixture('le-full.jpg', 'IMG-20240714-WA0001.jpg', T0 + 5000); // same EXIF second and size
  const flat = file(jpegBytes(500, 500, 'same'), 'scan-a.jpg', T0);             // no date: same bytes = same fingerprint
  const flat2 = file(jpegBytes(500, 500, 'same'), 'scan-b.jpg', T0 + 1);
  const res = await quiet(() => ingest([copy, flat, flat2, flat2], p.id, null, { today: TODAY }));
  assert.deepEqual([res.added, res.duplicates], [1, 3], 'scan-b and its second pick, and the WhatsApp copy');
  const saved = await loadProject(p.id);
  assert.equal(saved.photos[idOf(copy)].dup_of, idOf(files[5]));
  assert.equal(saved.photos[idOf(flat2)].dup_of, idOf(flat));
  const listed = new Set([...placed(saved), ...saved.unplaced]);
  assert.ok(!listed.has(idOf(copy)) && !listed.has(idOf(flat2)) && listed.has(idOf(flat)));
});

test('photos whose images the browser evicted are restored by picking them again', async () => {
  const { fs } = freshStorage();
  const p = await album();
  await quiet(() => ingest(firstPick(), p, null, { today: TODAY }));
  fs.evict();
  const check = await checkPhotos(await loadProject(p.id));
  assert.equal(check.evicted, true);
  assert.equal(check.missing.length, 6);
  const res = await quiet(() => ingest(firstPick(), p, null, { today: TODAY }));
  assert.deepEqual([res.added, res.restored, res.duplicates], [0, 6, 1]);
  assert.deepEqual(await checkPhotos(await loadProject(p.id)), { missing: [], why: {}, expected: 6, evicted: false });
});

test('a later import goes in by date as one undo step; big picks are committed in batches', async () => {
  freshStorage();
  const p = await album();
  await quiet(() => ingest([named(7, 1, 10), named(7, 3, 10)], p, null, { today: TODAY }));
  const v1 = (await loadProject(p.id)).version;
  const res = await ingest([named(7, 2, 10)], p, null, { today: TODAY });
  assert.equal(res.added, 1);
  assert.deepEqual(placed(res.project), [named(7, 1, 10), named(7, 2, 10), named(7, 3, 10)].map(idOf));
  assert.deepEqual(await historyCounts(p.id), { undo: 1, redo: 0 });
  assert.equal(res.project.version, v1 + 2, 'one commit for the batch, one for the placement');

  const many = Array.from({ length: BATCH * 2 + 20 }, (_, i) => named(8, 1 + (i % 28), i % 24, { lm: T0 + i }));
  const big = await ingest(many, p, null, { today: TODAY });
  assert.equal(big.added, many.length);
  assert.equal(big.project.version, v1 + 2 + 3 + 1, 'three batch commits, then the placement');
  assert.equal(Object.keys(big.project.photos).length, many.length + 3);
});

test('a full disk stops the import and keeps the photos read before it', async () => {
  freshStorage({ quota: 260 }); // room for the images of about two photos
  const p = await album();
  const files = [named(7, 1, 10), named(7, 2, 10), named(7, 3, 10), named(7, 4, 10)];
  let err;
  await quiet(async () => {
    try {
      await ingest(files, p, null, { today: TODAY });
    } catch (e) {
      err = e;
    }
  });
  assert.equal(err && err.key, 'storage_full');
  assert.ok(err.result.added >= 1 && err.result.added < 4, JSON.stringify(err.result.added));
  const saved = await loadProject(p.id);
  assert.equal(placed(saved).length, err.result.added, 'what was read is placed');
});

test('an import stops before the phone is full', async () => {
  freshStorage();
  const p = await album();
  const left = [2, 1, 0];
  await quiet(() => assert.rejects(
    ingest([named(7, 1, 10), named(7, 2, 10), named(7, 3, 10)], p, null, { today: TODAY, room: () => left.shift() }),
    (e) => e.key === 'storage_full' && e.result.added === 2,
  ));
  const res = await ingest([named(7, 1, 10), named(7, 3, 10)], p, null, { today: TODAY, room: () => null });
  assert.deepEqual([res.duplicates, res.added], [1, 1], 'the same choice again goes on where it stopped');
});

test('a file that cannot be read is reported and the others are imported', async () => {
  freshStorage();
  const p = await album();
  const gone = {
    name: 'cloud-only.jpg', size: 1000, lastModified: T0, type: 'image/jpeg',
    slice: () => ({ arrayBuffer: async () => { throw new DOMException('not downloadable', 'NotReadableError'); } }),
  };
  const res = await quiet(() => ingest([named(7, 1, 10), gone, named(7, 2, 10)], p, null, { today: TODAY }));
  assert.deepEqual([res.added, res.skipped], [2, 1]);
  assert.deepEqual(res.problems, [{ name: 'cloud-only.jpg', reason: 'failed' }]);
  assert.deepEqual(res.failed, [1]);
});

test('one import at a time per album; an unknown album is refused', async () => {
  freshStorage();
  const p = await album();
  const first = ingest([named(7, 1, 10)], p, null, { today: TODAY });
  await assert.rejects(ingest([named(7, 2, 10)], p, null, { today: TODAY }), (e) => e.key === 'import_running');
  await first;
  await ingest([named(7, 2, 10)], p, null, { today: TODAY });
  await assert.rejects(ingest([named(7, 3, 10)], '000000000000', null, { today: TODAY }), (e) => e.key === 'project_not_found');
});

// ---------------------------------------------------------------- photo sources (the Gallery, Share)

/** `f` as a PhotoSource that counts: `log` gets every name opened; at most one is open at a time (see the test). */
function sourceFrom(f, log = [], { jpeg = null, open = async () => f } = {}) {
  return {
    name: f.name, size: f.size, lastModified: f.lastModified,
    async open() { log.push(f.name); return open(); },
    ...(jpeg ? { async openJpeg() { log.push(`${f.name} as jpeg`); return jpeg(); } } : {}),
  };
}

test('sources give the same album as the files, one open at a time over 500, known ones never opened', async () => {
  freshStorage();
  const files = Array.from({ length: 500 }, (_, i) => named(1 + (i % 12), 1 + (i % 28), i % 24, { lm: T0 + i * 1000, w: 3000 + i }));
  const p = await album();
  const log = [];
  let open = 0, most = 0;
  const { makeImages } = fakeDecode;
  const tracked = files.map((f) => sourceFrom(f, log, { open: async () => { open += 1; most = Math.max(most, open); return f; } }));
  useDeps({ decode: { ...fakeDecode, async makeImages(...args) { try { return await makeImages(...args); } finally { open -= 1; } } } });
  let res;
  try {
    res = await ingest(tracked, p, null, { today: TODAY });
  } finally {
    useDeps({ decode: fakeDecode });
  }
  assert.deepEqual([res.added, most, log.length], [500, 1, 500]);

  const plain = await album();
  await ingest(files, plain, null, { today: TODAY });
  const strip = (photos) => Object.values(photos).map(({ added, ...rest }) => rest);
  assert.deepEqual(strip((await loadProject(p.id)).photos), strip((await loadProject(plain.id)).photos));

  log.length = 0;
  const again = await ingest(tracked, p, null, { today: TODAY });
  assert.deepEqual([again.added, again.duplicates, log.length], [0, 500, 0]);
});

test('a source that cannot be opened is reported and the rest go in', async () => {
  freshStorage();
  const p = await album();
  const bad = sourceFrom(named(7, 2, 10), [], { open: async () => { throw new Error('gone'); } });
  const res = await quiet(() => ingest([named(7, 1, 10), bad, sourceFrom(named(7, 3, 10))], p, null, { today: TODAY }));
  assert.deepEqual([res.added, res.skipped, res.problems], [2, 1, [{ name: bad.name, reason: 'failed' }]]);
});

test('evicted photos are restored through open(), only those', async () => {
  const { fs } = freshStorage();
  const p = await album();
  const files = [named(7, 1, 10), named(7, 2, 10)];
  await ingest(files.map((f) => sourceFrom(f)), p, null, { today: TODAY });
  fs.evict();
  const log = [];
  const res = await ingest([...files, named(7, 3, 10)].map((f) => sourceFrom(f, log)), p, null, { today: TODAY });
  assert.deepEqual([res.restored, res.added, log.length], [2, 1, 3]);
  assert.deepEqual((await checkPhotos(await loadProject(p.id))).missing, []);
});

test('a HEIC is decoded through openJpeg, with its own date and size; without a usable JPEG it stays a placeholder', async () => {
  const { fs } = freshStorage();
  const p = await album();
  const heic = fixture('heic-o6.heic', 'IMG_0007.HEIC');
  const log = [];
  const portrait = file(jpegBytes(75, 100, 'made by the phone'), 'IMG_0007.HEIC', T0);
  const res = await ingest([sourceFrom(heic, log, { jpeg: async () => portrait })], p, null, { today: TODAY });
  assert.deepEqual([res.added, res.undecodable, res.problems], [1, 0, []]);
  assert.deepEqual(log, ['IMG_0007.HEIC', 'IMG_0007.HEIC as jpeg']);
  const entry = (await loadProject(p.id)).photos[idOf(heic)];

  const q = await album();
  const failed = await quiet(() => ingest([sourceFrom(heic, [], { jpeg: async () => { throw new Error('415'); } })], q, null, { today: TODAY }));
  assert.deepEqual([failed.undecodable, failed.problems], [1, [{ name: 'IMG_0007.HEIC', reason: 'heic' }]]);
  const placeholder = (await loadProject(q.id)).photos[idOf(heic)];
  assert.equal(placeholder.undecodable, 'heic');
  for (const k of ['taken', 'date_source', 'camera', 'kind', 'size', 'mtime']) assert.deepEqual(entry[k], placeholder[k], k);
  assert.deepEqual([entry.w, entry.h, entry.undecodable], [75, 100, undefined], 'the size of the master');
  assert.deepEqual([entry.src_w, entry.src_h].sort((a, b) => a - b), [placeholder.src_w, placeholder.src_h].sort((a, b) => a - b));
  assert.equal(entry.src_h > entry.src_w, true, 'turned like the photo');

  fs.evict();
  log.length = 0;
  const back = await ingest([sourceFrom(heic, log, { jpeg: async () => portrait })], p, null, { today: TODAY });
  assert.deepEqual([back.restored, log.length], [1, 2], 'an evicted HEIC comes back the same way');
});

test('failed has every photo worth another try, beyond the named ones, and no hopeless one', async () => {
  freshStorage();
  const p = await album();
  const files = Array.from({ length: MAX_PROBLEMS + 60 }, (_, i) => named(1 + (i % 12), 1 + (i % 28), i % 24, { lm: T0 + i * 1000, w: 3000 + i }));
  const flaky = files.map((f, i) => sourceFrom(f, [], i % 50 === 7 ? {} : { open: async () => { throw new Error('HTTP 503'); } }));
  flaky[3] = sourceFrom(file(jpegBytes(40, 30, 'x'), 'broken.jpg'));
  const res = await quiet(() => ingest(flaky, p, null, { today: TODAY }));
  assert.equal(res.problems.length, MAX_PROBLEMS);
  assert.deepEqual(res.failed, files.map((_, i) => i).filter((i) => i % 50 !== 7 && i !== 3));
  assert.equal(res.skipped, res.failed.length + 1);
});

test('a photo shared as a placeholder becomes a real one when a source can give its JPEG', async () => {
  freshStorage();
  const p = await album();
  const heic = fixture('heic-o6.heic', 'IMG_0007.HEIC');
  const jpeg = async () => file(jpegBytes(75, 100, 'made by the phone'), 'IMG_0007.HEIC', T0);
  await quiet(() => ingest([sourceFrom(heic), named(7, 1, 10)], p, null, { today: TODAY }));
  const before = await loadProject(p.id);
  const id = idOf(heic);
  assert.equal(before.photos[id].undecodable, 'heic');

  const shared = await quiet(() => ingest([sourceFrom(heic)], p, null, { today: TODAY }));
  assert.deepEqual([shared.duplicates, shared.restored], [1, 0], 'nothing to gain from the same source');
  const busy = await quiet(() => ingest([sourceFrom(heic, [], { jpeg: async () => { throw new Error('503'); } })], p, null, { today: TODAY }));
  assert.deepEqual([busy.undecodable, busy.restored, busy.added], [1, 0, 0]);
  assert.equal((await loadProject(p.id)).photos[id].undecodable, 'heic');

  const res = await ingest([sourceFrom(heic, [], { jpeg })], p, null, { today: TODAY });
  assert.deepEqual([res.restored, res.added, res.duplicates, res.undecodable], [1, 0, 0, 0]);
  const after = await loadProject(p.id);
  const entry = after.photos[id];
  assert.deepEqual([entry.undecodable, entry.w, entry.h, entry.orient, entry.dup_of], [undefined, 75, 100, 'portrait', null]);
  assert.ok(entry.dhash && entry.src_h > entry.src_w);
  assert.equal(entry.added, before.photos[id].added);
  assert.deepEqual(after.pages, before.pages, 'it stays where it is');
  assert.deepEqual(await checkPhotos(after), { missing: [], why: {}, expected: 2, evicted: false });
});

test('one second in the phone\'s own date does not make two pictures one', async () => {
  freshStorage();
  const p = await album();
  const at = [2025, 6, 1, 12, 0, 0];
  const pictures = ['a', 'bb', 'ccc'].map((tag) => ({ ...sourceFrom(file(jpegBytes(1200, 900, tag), `poza-${tag}.jpg`)), taken: at }));
  const res = await ingest(pictures, p, null, { today: TODAY });
  assert.deepEqual([res.added, res.duplicates], [3, 0]);
  // the same bytes under another name still are one photo
  const copy = { ...sourceFrom(file(jpegBytes(1200, 900, 'a'), 'copie.jpg')), taken: at };
  assert.deepEqual([(await ingest([copy], p, null, { today: TODAY })).duplicates], [1]);
});

test('a source with no size is opened once, and gets the id of its real size', async () => {
  freshStorage();
  const p = await album();
  const f = named(7, 1, 10);
  const log = [];
  const res = await ingest([{ ...sourceFrom(f, log), size: 0 }], p, null, { today: TODAY });
  assert.deepEqual([res.added, log.length], [1, 1]);
  assert.equal((await loadProject(p.id)).photos[idOf(f)].size, f.size);
});
