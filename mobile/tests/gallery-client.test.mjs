// import/gallery.js against tests/fakes/gallery.mjs, the Android shell without Android: the permission, the index, the
// EXIF scan, and photos going from the Gallery into an album with the real ingest.js (only the canvas decode is faked).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as formats from '../app/core/formats.js';
import * as layout from '../app/core/layout.js';
import * as realDecode from '../app/import/decode.js';
import {
  GalleryError, access, available, inAlbum, loadIndex, loadState, onAccess, openPhotosApp, openSettings, previewUrl,
  freeSpace, requestAccess, saveState, source, thumbUrl, watchMeta,
} from '../app/import/gallery.js';
import { ingest, photoId, useDeps } from '../app/import/ingest.js';
import { createProject, loadProject, useLayout } from '../app/store/project.js';
import { freshStorage } from './fakes/env.mjs';
import { createFakeGallery, fakePhoto, samplePhotos } from './fakes/gallery.mjs';

process.env.TZ = 'UTC';
formats.load(JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')));
useLayout(layout);
const FMT = formats.withCapacity(formats.preset('pockets-10x15-2h'), 100);
const TODAY = [2026, 12, 23];
const NOW = Date.UTC(2026, 11, 20, 12);

useDeps({
  decode: {
    ...realDecode,
    async makeImages(f, { kind, size }) {
      if (kind === 'heic') throw new realDecode.DecodeError('heic', 'no HEVC decoder');
      const s = size || { w: 100, h: 100 };
      return { master: f, thumb: new Blob(['t']), w: s.w, h: s.h, srcW: s.w, srcH: s.h, dhash: photoId(f.name, f.size, 0).slice(1), kept: true };
    },
  },
});

/** A test with its own gallery installed, console noise off. */
function gtest(name, options, fn) {
  test(name, async () => {
    const g = createFakeGallery(options());
    const restore = g.install();
    const saved = [console.error, console.warn];
    console.error = () => {};
    console.warn = () => {};
    try {
      await fn(g);
    } finally {
      [console.error, console.warn] = saved;
      restore();
    }
  });
}
const code = (c) => (err) => err instanceof GalleryError && err.code === c;
const three = () => [1, 2, 3].map((id) => fakePhoto({ id, when: [2025, 7, id, 10, 0, 0], gps: [45.64, 25.58], place: 1 }));

test('without the shell there is no gallery, and nothing throws', () => {
  assert.equal(available(), false);
  assert.deepEqual(access(), { access: 'denied', location: false, ask: 'dialog', photosApp: false, sdk: 0 });
  assert.equal(openPhotosApp(), false);
  assert.equal(freeSpace(), null);
  requestAccess();
  openSettings();
  globalThis.AlbumistAndroid = { sharedFiles: () => '[]' };      // an APK from before the Gallery
  try {
    assert.equal(available(), false);
  } finally {
    delete globalThis.AlbumistAndroid;
  }
});

gtest('the permission: read, asked for, answered by an event', () => ({ access: 'denied', photosApp: false }), async (g) => {
  assert.equal(available(), true);
  assert.deepEqual(access(), { access: 'denied', location: true, ask: 'dialog', photosApp: false, sdk: 36 });
  g.answers.push('partial');
  const seen = [];
  const answer = new Promise((resolve) => {
    const stop = onAccess((a) => { seen.push(a); stop(); resolve(); });
  });
  requestAccess();
  assert.equal(access().access, 'denied', 'requestAccess returns before the user answers');
  await answer;
  assert.deepEqual(seen, [{ access: 'partial', location: true, ask: 'all', photosApp: false, sdk: 36 }]);
  g.resume();
  assert.equal(seen.length, 1, 'unsubscribed');
  openSettings();
  assert.equal(g.settingsOpened, 1);
  assert.equal(openPhotosApp(), false, 'Google Photos is not installed');
  assert.equal(freeSpace(), null, 'not told');
  g.freeSpace = 5e9;
  assert.equal(freeSpace(), 5e9);
  g.bridge.galleryAccess = () => '{broken';
  assert.equal(access().access, 'denied');
});

gtest('loadIndex gives the same object until something changes', () => ({ photos: three() }), async (g) => {
  const index = await loadIndex({ today: TODAY });
  assert.deepEqual(index.photos.map((p) => p.id), [3, 2, 1]);
  assert.equal(index.access, 'full');
  assert.equal(await loadIndex({ today: TODAY }), index);
  g.photos.push(fakePhoto({ id: 4, when: [2025, 7, 4, 10, 0, 0] }));
  const next = await loadIndex({ today: TODAY });
  assert.notEqual(next, index);
  assert.equal(next.photos.length, 4);
});

gtest('partial access lists only the allowed photos; none is "denied"', () => ({ photos: [...three(), { id: 9, allowed: false }], access: 'partial' }), async (g) => {
  assert.deepEqual((await loadIndex({ today: TODAY })).photos.map((p) => p.id), [3, 2, 1]);
  g.setAccess({ access: 'denied' });
  await assert.rejects(loadIndex(), code('denied'));
});

gtest('a busy shell is asked once more, other failures are not', () => ({ photos: three() }), async (g) => {
  g.fail('index', 503, 1);
  assert.equal((await loadIndex({ today: TODAY })).photos.length, 3);
  assert.deepEqual(g.log, ['index', 'index']);
  g.fail('index', 503);
  await assert.rejects(loadIndex(), code('busy'));
  g.log.length = 0;
  g.fail('index', 500);
  await assert.rejects(loadIndex(), code('failed'));
  assert.equal(g.log.length, 1);
});

gtest('watchMeta follows the scan to its end and fills dates and places', () => ({ photos: samplePhotos({ now: NOW }), scanPerCall: 60 }), async (g) => {
  const index = await loadIndex({ today: TODAY });
  const batches = [];
  await watchMeta(index, { onBatch: (b) => batches.push(b) });
  const total = g.photos.length;
  assert.deepEqual(batches.map((b) => b.done), [60, 120, total]);
  assert.ok(batches.every((b) => b.total === total && b.changed > 0));
  const trip = index.photos.find((p) => p.name.startsWith('IMG_20250712'));
  assert.deepEqual([trip.src, trip.place, index.places.get(trip.place).ro], ['exif', 1, 'Brașov']);
  const asked = g.log.length;
  batches.length = 0;
  await watchMeta(index, { onBatch: (b) => batches.push(b) });
  assert.deepEqual(batches, [{ done: total, total, changed: 0 }], 'a finished scan is not read again');
  assert.equal(g.log.length, asked);
});

gtest('watchMeta waits while the scan has nothing new, and stops when the screen closes', () => ({ photos: three(), scanPerCall: 0 }), async (g) => {
  const index = await loadIndex({ today: TODAY });
  const stop = new AbortController();
  const batches = [];
  const done = watchMeta(index, { onBatch: (b) => batches.push(b), signal: stop.signal });
  await new Promise((r) => { setTimeout(r, 60); });
  assert.deepEqual(g.log.filter((p) => p.startsWith('meta/')), [`meta/${index.gen}/0`], 'one question, then a pause');
  stop.abort();
  await done;
  assert.deepEqual(batches, []);
});

gtest('a changed index makes the scan stale, and loadIndex reads the new one', () => ({ photos: three(), scanPerCall: 0 }), async (g) => {
  const index = await loadIndex({ today: TODAY });
  g.fail(`meta/${index.gen}/0`, 410);
  await assert.rejects(watchMeta(index), code('stale'));
  g.photos.pop();
  g.scanPerCall = Infinity;
  const fresh = await loadIndex({ today: TODAY });
  assert.notEqual(fresh.gen, index.gen);
  await watchMeta(fresh);
  assert.ok(fresh.photos.every((p) => p.src === 'exif'));
  await assert.rejects(watchMeta(index), code('stale'), 'the old index stays stale');
});

gtest('a photo url holds its parameters in the path', () => ({ photos: three() }), async (g) => {
  const [p] = (await loadIndex({ today: TODAY })).photos;
  assert.equal(thumbUrl(p), `/gallery/thumb/3?v=${p.mtime}`);
  assert.equal(previewUrl(p), '/gallery/jpeg/3/1600');
  for (const url of [thumbUrl(p), previewUrl(p)]) assert.equal((await g.fetch(url)).headers.get('Content-Type'), 'image/jpeg');
});

gtest('source: the original with its MediaStore name and date; gone, short and undecodable ones reject', () => ({ photos: three() }), async (g) => {
  const index = await loadIndex({ today: TODAY });
  const [p] = index.photos;
  const src = source(p);
  assert.deepEqual([src.name, src.size, src.lastModified], [p.name, p.size, p.mtime]);
  const file = await src.open();
  assert.deepEqual([file.name, file.size, file.lastModified, file.type], [p.name, p.size, p.mtime, 'image/jpeg']);
  const jpeg = await src.openJpeg();
  assert.deepEqual([jpeg.name, jpeg.type], [p.name, 'image/jpeg']);
  assert.equal(g.log.at(-1), 'jpeg/3/3000');
  g.truncate(3);
  await assert.rejects(src.open(), code('failed'));
  g.fail('jpeg/3/3000', 415);
  await assert.rejects(src.openJpeg(), code('failed'));
  g.photos.splice(0, 1);                                          // deleted since the index was read
  await assert.rejects(source(index.byId.get(1)).open(), code('gone'));
  g.setAccess({ access: 'denied' });
  await assert.rejects(source(index.byId.get(2)).open(), code('denied'));
});

gtest('from the Gallery into an album: same dates, HEIC as a real photo, then known and skipped', () => ({
  photos: [...three(), { id: 20, type: 'image/heic', name: 'IMG_20250705_101112.heic', w: 4032, h: 3024 }, { id: 21, when: [2025, 7, 6, 9, 0, 0] }, { id: 22, when: [2025, 7, 7, 9, 0, 0] }],
}), async (g) => {
  freshStorage();
  const project = await createProject({ name: 'Vara', format: FMT });
  const index = await loadIndex({ today: TODAY });
  await watchMeta(index);
  g.truncate(21);
  g.fail('full/22', 404);
  assert.deepEqual([...inAlbum(index, project)], []);
  const res = await ingest(index.photos.map(source), project, null, { today: TODAY });
  assert.deepEqual([res.added, res.undecodable, res.skipped], [4, 0, 2]);
  assert.deepEqual(res.problems.map((p) => p.reason).sort(), ['failed', 'gone'], 'cut short, and deleted since');
  assert.equal(res.failed.length, 2, 'both are worth another try');
  assert.deepEqual([...inAlbum(index, project)].sort((a, b) => a - b), [1, 2, 3, 20]);

  const saved = await loadProject(project.id);
  for (const p of index.photos.filter((x) => x.src === 'exif' && x.id < 20)) {
    const entry = saved.photos[photoId(p.name, p.size, p.mtime)];
    assert.equal(Date.parse(`${entry.taken}Z`), p.t, 'the group and the album agree on the date');
    assert.equal(entry.date_source, 'exif');
  }
  const heic = Object.values(saved.photos).find((p) => p.name.endsWith('.heic'));
  assert.deepEqual([heic.kind, heic.undecodable, heic.taken], ['heic', undefined, '2025-07-05T10:11:12']);

  assert.deepEqual([...inAlbum(index, project, new Set([heic.id]))].sort((a, b) => a - b), [1, 2, 3], 'one whose stored copy is lost can be chosen again');

  g.log.length = 0;
  g.fail('full/22', 200, 0);
  const again = await ingest(index.photos.map(source), project, null, { today: TODAY });
  assert.equal(again.duplicates, 4);
  assert.deepEqual(g.log.filter((p) => p.startsWith('full/')).sort(), ['full/21', 'full/22'], 'photos in the album are not opened');
});

gtest('a HEIC that came through Share as a placeholder can be chosen in the Gallery, and is then a real photo', () => ({
  photos: [{ id: 40, type: 'image/heic', name: 'IMG_20250705_101112.heic', when: [2025, 7, 5, 10, 11, 12], w: 4032, h: 3024 }],
}), async () => {
  freshStorage();
  const project = await createProject({ name: 'Vara', format: FMT });
  const index = await loadIndex({ today: TODAY });
  const { openJpeg, taken, ...shared } = source(index.photos[0]);
  await ingest([shared], project, null, { today: TODAY });
  assert.deepEqual(Object.values(project.photos).map((p) => p.undecodable), ['heic']);
  assert.deepEqual([...inAlbum(index, project)], []);
  const res = await ingest(index.photos.map(source), project, null, { today: TODAY });
  assert.equal(res.restored, 1);
  assert.deepEqual(Object.values(project.photos).map((p) => p.undecodable), [undefined]);
  assert.deepEqual([...inAlbum(index, project)], [40]);
});

gtest('a date only MediaStore knows is the album\'s date too', () => ({
  photos: [
    // edited copies without EXIF; the second one's name has a date of its own, which MediaStore's goes before
    { id: 31, name: 'poza-editata.jpg', exif: false, takenMs: Date.UTC(2025, 5, 1, 8, 30, 5), mtimeMs: Date.UTC(2026, 10, 3) },
    { id: 32, name: 'IMG_20250602_050000.jpg', exif: false, takenMs: Date.UTC(2025, 5, 2, 8, 0, 0), mtimeMs: Date.UTC(2026, 10, 3) },
    { id: 33, name: 'IMG_20250603_070000.jpg', exif: false, takenMs: 0, mtimeMs: Date.UTC(2026, 10, 3) },
  ],
}), async () => {
  freshStorage();
  const project = await createProject({ name: 'Vara', format: FMT });
  const index = await loadIndex({ today: TODAY });
  await watchMeta(index);
  await ingest(index.photos.map(source), project, null, { today: TODAY });
  const saved = await loadProject(project.id);
  const dated = index.photos.map((p) => { const e = saved.photos[photoId(p.name, p.size, p.mtime)]; return [p.id, e.taken, e.date_source, Date.parse(`${e.taken}Z`) === p.t]; });
  assert.deepEqual(dated.sort((a, b) => a[0] - b[0]), [
    [31, '2025-06-01T08:30:05', 'sidecar', true], [32, '2025-06-02T08:00:00', 'sidecar', true], [33, '2025-06-03T07:00:00', 'filename', true],
  ]);
});

test('the state of the screen is kept per album, with defaults', async () => {
  freshStorage();
  const defaults = { ids: [], view: 'events', hideClutter: true, range: null };
  assert.deepEqual(await loadState('aaaaaaaaaaaa'), defaults);
  await saveState('aaaaaaaaaaaa', { ids: new Set([3, 1]), view: 'places', hideClutter: false, range: { from: 5, to: null } });
  assert.deepEqual(await loadState('aaaaaaaaaaaa'), { ids: [3, 1], view: 'places', hideClutter: false, range: { from: 5, to: null } });
  assert.deepEqual(await loadState('bbbbbbbbbbbb'), defaults);
});
