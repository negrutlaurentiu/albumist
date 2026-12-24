// store/photos.js: photos of the Android Gallery are in an album without a copy. The import, the check of what is
// missing and the export run for real against tests/fakes/gallery.mjs (the phone) and the in-memory storage; only the
// canvas is faked, so what is drawn is told by the pixel size in the header of the bytes handed to the decoder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as formats from '../app/core/formats.js';
import * as layout from '../app/core/layout.js';
import { exportAlbum } from '../app/export/render.js';
import { FramePainter } from '../app/export/video.js';
import * as realDecode from '../app/import/decode.js';
import { inAlbum, loadIndex, source } from '../app/import/gallery.js';
import { ingest, photoId, useDeps } from '../app/import/ingest.js';
import { presentIds, readThumb, removePhotos, writeMaster, writeThumb } from '../app/store/opfs.js';
import { checkPhotos, readMaster } from '../app/store/photos.js';
import { createProject, deleteProject, loadProject, mutate, useLayout } from '../app/store/project.js';
import { exportPlanSummary } from '../app/ui/export.js';
import { exportJobs } from '../app/core/geometry.js';
import { setLang } from '../app/i18n.js';
import { REASONS, STRINGS, missingGroups, namesText } from '../app/ui/missing-photos.js';
import { freshStorage } from './fakes/env.mjs';
import { createFakeGallery, fakePhoto } from './fakes/gallery.mjs';

process.env.TZ = 'UTC';
formats.load(JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')));
useLayout(layout);
const FMT = formats.withCapacity(formats.preset('pockets-10x15-2h'), 20);
const TODAY = [2026, 12, 23];
const { HEAD_BYTES, MASTER_EDGE, fitWithin, headerSize } = realDecode;

const THUMB = new Blob([new Uint8Array(40 * 1024)]);
let encoded = [];
useDeps({
  decode: {
    ...realDecode,
    async makeImages(f, { kind, size, encode = true }) {
      if (kind === 'heic') throw new realDecode.DecodeError('heic', 'no HEVC decoder');
      const m = fitWithin(size.w, size.h, MASTER_EDGE);
      encoded.push(encode);
      return {
        master: encode ? f : null, thumb: THUMB, w: m.w, h: m.h, srcW: size.w, srcH: size.h,
        dhash: photoId(f.name, f.size, 0).slice(1).padEnd(16, '0'), kept: m.scale === 1,
      };
    },
  },
});

/** A test with a phone and an empty storage, console noise off. */
function ptest(name, photos, fn) {
  test(name, async () => {
    const g = createFakeGallery({ photos: photos() });
    const restore = g.install();
    const { fs } = freshStorage();
    encoded = [];
    const saved = [console.error, console.warn];
    console.error = () => {};
    console.warn = () => {};
    try {
      await fn(g, fs);
    } finally {
      g.resume();                                                // the next test has another phone
      [console.error, console.warn] = saved;
      restore();
    }
  });
}

const shot = (id, extra = {}) => fakePhoto({ id, when: [2025, 7, id, 10, 0, 0], ...extra });
const small = () => shot(1);                                              // 1600 x 1200: its own bytes
const large = () => shot(2, { w: 4000, h: 3000 });                        // over 3000 px: the phone's JPEG
const heic = () => shot(3, { type: 'image/heic', w: 3024, h: 4032 });
const trio = () => [small(), large(), heic()];

async function albumOf(photos = null) {
  const project = await createProject({ name: 'Vara', format: FMT });
  const index = await loadIndex({ today: TODAY });
  const chosen = photos ? index.photos.filter((p) => photos.includes(p.id)) : index.photos;
  const res = await ingest(chosen.map(source), project, null, { today: TODAY });
  return { project, res, index };
}
const entryOf = (project, p) => Object.values(project.photos).find((e) => e.name === p.name);
const sizeOf = async (blob) => headerSize(new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer()), 'jpeg');

/** The real export over a canvas that draws nothing: {skipped, drawn: [[w, h]]}. */
async function exportOf(project) {
  const drawn = [];
  const nothing = () => {};
  const g = { setTransform: nothing, fillRect: nothing, save: nothing, restore: nothing, translate: nothing, rotate: nothing, drawImage: nothing };
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
  const res = await exportAlbum(project, {
    getMaster: (id) => readMaster(project, id),
    canvas: { width: 0, height: 0, getContext: () => g, toBlob: (cb) => cb(new Blob([jpeg])) },
    decode: async (blob) => { const s = await sizeOf(blob); drawn.push([s.w, s.h]); return { image: {}, width: s.w, height: s.h, close: nothing }; },
  });
  return { ...res, drawn };
}

ptest('a Gallery import stores a thumbnail and the way back to the original, and no master', trio, async (g, fs) => {
  const { project, res } = await albumOf();
  assert.equal(res.added, 3);
  const { masters, thumbs } = await presentIds(project.id);
  assert.deepEqual([masters.size, thumbs.size], [0, 3]);
  assert.ok(fs.paths().every((p) => p.includes('/t/')), fs.paths().join(' '));
  assert.ok(encoded.every((e) => e === false), 'no master is compressed for nothing');
  const saved = await loadProject(project.id);
  for (const [p, as] of [[g.photos[0], 'full'], [g.photos[1], 'jpeg'], [g.photos[2], 'jpeg']]) {
    assert.deepEqual(entryOf(saved, p).ref, { id: p.id, name: p.name, size: p.size, mtime: p.mtimeMs, as });
  }
});

ptest('500 photos take 500 thumbnails, and opening the album asks the phone once', () => Array.from({ length: 500 }, (_, i) => (
  fakePhoto({ id: i + 1, when: [2025, 1 + (i % 12), 1 + (i % 28), i % 24, i % 60, 0], w: 160, h: 120, size: 3e6 % 9000 + 41000 + i }))), async (g, fs) => {
  const { project, res } = await albumOf();
  assert.equal(res.added, 500);
  assert.equal(fs.fs.used(), 500 * THUMB.size);
  g.log.length = 0;
  assert.deepEqual((await checkPhotos(await loadProject(project.id))).missing, []);
  assert.deepEqual(g.log, ['index']);
  g.log.length = 0;
  for (const id of Object.keys(project.photos)) assert.ok(await readThumb(project.id, id));
  assert.deepEqual(g.log, [], 'thumbnails do not need the phone\'s photos');
});

ptest('the export reads the originals, in the size the entry says, and keeps none', trio, async (g, fs) => {
  const { project } = await albumOf();
  g.log.length = 0;
  const before = fs.paths();
  const out = await exportOf(project);
  assert.deepEqual(out.skipped, []);
  assert.deepEqual(out.drawn.sort(), [[1600, 1200], [2250, 3000], [3000, 2250]]);
  assert.deepEqual(g.log.filter((p) => p !== 'index').sort(), ['full/1', 'jpeg/2/3000', 'jpeg/3/3000'], 'a large original is never opened whole');
  assert.equal(g.log.filter((p) => p === 'index').length, 1);
  assert.deepEqual(fs.paths(), before);
  for (const [p, [w, h]] of [[g.photos[0], [1600, 1200]], [g.photos[1], [3000, 2250]], [g.photos[2], [2250, 3000]]]) {
    const e = entryOf(project, p);
    assert.deepEqual([e.w, e.h], [w, h]);
    assert.deepEqual(await sizeOf(await readMaster(project, e.id)), { w, h });
  }
  assert.equal((await readMaster(project, entryOf(project, g.photos[0]).id)).size, g.photos[0].size, 'the bytes of the file itself');
});

ptest('originals are read one at a time', trio, async (g) => {
  const { project } = await albumOf();
  let open = 0, most = 0;
  const { fetch } = globalThis;
  globalThis.fetch = async (...args) => {
    open += 1;
    most = Math.max(most, open);
    try { return await fetch(...args); } finally { open -= 1; }
  };
  const got = await Promise.all(Object.keys(project.photos).map((id) => readMaster(project, id)));
  assert.deepEqual([got.filter(Boolean).length, most], [3, 1]);
  assert.ok(g.log.length);
});

ptest('an id that Android gave to another photo is not printed', trio, async (g) => {
  const { project } = await albumOf();
  const [mine] = g.photos;
  g.photos[0] = fakePhoto({ id: mine.id, name: 'altcineva.jpg', when: [2026, 1, 1, 9], w: 800, h: 600 });
  const { missing, why } = await checkPhotos(project);
  const e = entryOf(project, mine);
  assert.deepEqual([missing, why], [[e.id], { [e.id]: 'gone' }]);
  assert.equal(await readMaster(project, e.id), null);
  const out = await exportOf(project);
  assert.deepEqual(out.skipped.map((s) => [s.name, s.reason]), [[mine.name, 'missing']]);
  assert.ok(!out.drawn.some(([w]) => w === 800));

  // the same name, another file: neither is it the photo
  g.photos.push(fakePhoto({ id: 77, name: mine.name, when: [2025, 7, 1, 10, 0, 0], size: mine.size + 1 }));
  assert.deepEqual((await checkPhotos(project)).missing, [e.id]);
});

ptest('a photo changed after the check is not printed either', trio, async (g) => {
  const { project } = await albumOf();
  const e = entryOf(project, g.photos[0]);
  assert.ok(await readMaster(project, e.id));
  g.photos[0] = fakePhoto({ id: 1, name: 'altcineva.jpg', when: [2026, 1, 1, 9] });
  g.resume();                                                    // the user was in another app
  assert.equal(await readMaster(project, e.id), null);
});

ptest('a photo that moved, or was downloaded again, is found and the album follows it', trio, async (g) => {
  const { project } = await albumOf();
  const version = (await loadProject(project.id)).version;
  const [mine, other] = g.photos;
  g.photos.splice(0, 2,
    fakePhoto({ ...mine, made: false, id: 901, path: 'Download/', mtimeMs: Date.UTC(2026, 11, 20) }),       // from Google Photos
    fakePhoto({ ...other, made: false, id: 902, path: 'Pictures/Vara/' }));                                // moved: the same date
  g.log.length = 0;
  assert.deepEqual((await checkPhotos(project)).missing, []);
  assert.deepEqual(g.log, ['index']);
  const saved = await loadProject(project.id);
  assert.deepEqual([entryOf(saved, mine).ref.id, entryOf(saved, other).ref.id], [901, 902]);
  assert.equal(entryOf(saved, mine).ref.as, 'full');
  assert.equal(saved.version, version, 'an open editor is not told its album changed');
  await mutate(project.id, 'arrange', {}, { expectVersion: project.version });
  assert.deepEqual((await exportOf(project)).skipped, []);

  // it counts as the photo of the album, though its date and so its id would now be another
  const index = await loadIndex({ today: TODAY });
  assert.deepEqual([...inAlbum(index, project)].sort(), [3, 901, 902]);
  const again = await ingest(index.photos.map(source), project, null, { today: TODAY });
  assert.deepEqual([again.added, again.duplicates, Object.keys(project.photos).length], [0, 3, 3]);
});

ptest('of several files with one name and size, the one with the photo\'s date is taken', trio, async (g) => {
  const { project } = await albumOf([1]);
  const [mine] = g.photos;
  const like = (id, when) => fakePhoto({ ...mine, made: false, id, when, mtimeMs: Date.UTC(2026, 11, 20) + id * 1000, takenMs: Date.UTC(when[0], when[1] - 1, when[2], 10) });
  g.photos.splice(0, 1, like(901, [2019, 1, 1]), like(902, [2025, 7, 1]), like(903, [2021, 1, 1]));
  assert.deepEqual((await checkPhotos(project)).missing, []);
  assert.equal(entryOf(project, mine).ref.id, 902);
});

ptest('a photo downloaded in another quality stands in for the lost one once it is chosen again', trio, async (g) => {
  const { project } = await albumOf([1]);
  const [mine] = g.photos;
  const e = entryOf(project, mine);
  const put = async (dhash) => {                                  // what the import makes of the new file
    const copy = fakePhoto({ id: 950, name: 'IMG_1~2.jpg', when: [2025, 7, 1, 10, 0, 0], size: mine.size - 500 });
    g.photos.splice(0, g.photos.length, copy);
    const [p] = (await loadIndex({ today: TODAY })).photos;
    const twin = { ...e, id: photoId(p.name, p.size, p.mtime), name: p.name, dup_of: e.id, dhash, ref: { ...e.ref, id: p.id, name: p.name, size: p.size, mtime: p.mtime } };
    await writeThumb(project.id, twin.id, THUMB);
    return { ...project, photos: { [e.id]: e, [twin.id]: twin } };
  };
  const close = await put(e.dhash.slice(0, -1) + (e.dhash.endsWith('0') ? '1' : '0'));
  assert.deepEqual((await checkPhotos(close)).why, { });
  assert.equal((await readMaster(close, e.id)).size, mine.size - 500);
  const next = await put('ffffffffffffffff');                     // the next shot of a series, in the same second
  assert.equal((await checkPhotos(next)).why[e.id], 'gone');
  assert.equal(await readMaster(next, e.id), null);
});

ptest('missing originals are known before the export, and the album keeps its page and thumbnail', trio, async (g) => {
  const { project } = await albumOf();
  const mine = g.photos.shift();
  const e = entryOf(project, mine);
  const { missing, why, evicted } = await checkPhotos(project);
  assert.deepEqual([missing, why, evicted], [[e.id], { [e.id]: 'gone' }, false]);
  const plan = exportPlanSummary(exportJobs(project, project.photos, 'ro'), project, missing);
  assert.deepEqual([plan.files, plan.missing], [2, 1]);
  assert.ok(await readThumb(project.id, e.id));
  assert.ok((await loadProject(project.id)).pages.some((p) => p.slots.some((c) => c && c.photos.includes(e.id))));
  assert.deepEqual((await exportOf(project)).skipped.map((s) => s.name), [mine.name]);

  const film = new FramePainter({ width: 64, height: 64, clips: [] }, { getSource: (id) => readMaster(project, id), decode: async () => ({ close() {} }), makeCanvas: () => null });
  await film.withPhoto(e.id, (img) => assert.equal(img, null));
  assert.deepEqual([...film.missing], [e.id]);
});

ptest('an export of many deleted photos reads the phone\'s list once', () => Array.from({ length: 18 }, (_, i) => shot(i + 1, { when: [2025, 7, 1 + (i % 28), i % 24, i, 0] })), async (g) => {
  const { project } = await albumOf();
  g.photos.splice(0, 15);
  g.log.length = 0;
  await checkPhotos(project);
  assert.equal((await exportOf(project)).skipped.length, 15);
  assert.equal(g.log.filter((p) => p === 'index').length, 1);
});

ptest('a photo deleted during the export is left out by name, the others are printed', trio, async (g) => {
  const { project } = await albumOf();
  await checkPhotos(project);
  const mine = g.photos.shift();                                 // the list read a moment ago still has it
  const out = await exportOf(project);
  assert.deepEqual([out.skipped.map((s) => [s.name, s.reason]), out.drawn.length], [[[mine.name, 'missing']], 2]);
});

ptest('access withdrawn, reduced to some photos, or a phone that does not answer', () => [...trio(), shot(4, { allowed: false })], async (g) => {
  const { project } = await albumOf();
  const hidden = entryOf(project, g.photos[3]);
  g.setAccess({ access: 'partial', ask: 'all' });
  assert.deepEqual((await checkPhotos(project)).why, { [hidden.id]: 'partial' });
  g.setAccess({ access: 'denied', ask: 'settings' });
  g.log.length = 0;
  const denied = await checkPhotos(project);
  assert.deepEqual([denied.missing.length, new Set(Object.values(denied.why)), denied.evicted], [4, new Set(['denied']), false]);
  assert.deepEqual(g.log, []);
  assert.equal((await exportOf(project)).skipped.length, 4);
  g.setAccess({ access: 'full' });
  assert.deepEqual((await checkPhotos(project)).missing, [], 'allowed again: nothing was lost');
  g.fail('index', 500, 1);
  assert.deepEqual(new Set(Object.values((await checkPhotos(project)).why)), new Set(['failed']));
});

ptest('a busy phone is asked again; a photo it cannot open is unreadable, not missing', trio, async (g) => {
  const { project } = await albumOf();
  g.fail('jpeg/2/3000', 503, 2);
  assert.deepEqual((await exportOf(project)).skipped, []);
  g.fail('full/1', 500);
  assert.deepEqual((await exportOf(project)).skipped.map((s) => [s.name, s.reason]), [[g.photos[0].name, 'unreadable']]);
});

ptest('an album from before has its masters: they are read first, without the phone', trio, async (g) => {
  const project = await createProject({ name: 'Vechi', format: FMT });
  const index = await loadIndex({ today: TODAY });
  await ingest(index.photos.map((p) => { const { ref, ...rest } = source(p); return rest; }), project, null, { today: TODAY });
  assert.ok(Object.values(project.photos).every((p) => !('ref' in p)));
  assert.equal((await presentIds(project.id)).masters.size, 3);
  g.photos.length = 0;
  g.setAccess({ access: 'denied' });
  g.log.length = 0;
  assert.deepEqual((await checkPhotos(project)).missing, []);
  assert.deepEqual([(await exportOf(project)).skipped, g.log], [[], []]);
});

ptest('a stored master goes before the original, and choosing the photo in the Gallery leaves it alone', trio, async (g) => {
  const project = await createProject({ name: 'Partajate', format: FMT });
  const index = await loadIndex({ today: TODAY });
  const { ref, openJpeg, taken, ...shared } = source(index.byId.get(1));
  await ingest([shared], project, null, { today: TODAY });
  const [e] = Object.values(project.photos);
  const res = await ingest([source(index.byId.get(1))], project, null, { today: TODAY });
  assert.deepEqual([res.duplicates, res.restored], [1, 0]);
  assert.equal((await loadProject(project.id)).photos[e.id].ref, undefined);
  assert.equal((await presentIds(project.id)).masters.size, 1);

  // its copies cleared: chosen in the Gallery it comes back without a copy; shared again it would get one
  await removePhotos(project.id, [e.id]);
  assert.deepEqual((await checkPhotos(project)).why, { [e.id]: 'copy' });
  const back = await ingest([source(index.byId.get(1))], project, null, { today: TODAY });
  assert.equal(back.restored, 1);
  assert.equal((await presentIds(project.id)).masters.size, 0);
  assert.equal(project.photos[e.id].ref.as, 'full');
  assert.ok(await readMaster(project, e.id));
  g.photos.length = 0;
  assert.equal((await checkPhotos(project)).why[e.id], 'gone');
  g.photos.push(small());
  await loadIndex({ today: TODAY });
  g.photos.length = 0;
  const file = new File([new Uint8Array(await (await fetchOriginal(g, small())).arrayBuffer())], small().name, { type: 'image/jpeg', lastModified: small().mtimeMs });
  assert.equal((await ingest([file], project, null, { today: TODAY })).restored, 1);
  assert.equal((await readMaster(project, e.id)).size, small().size, 'read from the copy, with nothing on the phone');
});
const fetchOriginal = async (g, p) => {
  const one = createFakeGallery({ photos: [p] });
  await one.fetch('/gallery/index');
  return one.fetch(`/gallery/full/${p.id}`);
};

ptest('removing the album or its pictures sends the phone nothing', trio, async (g) => {
  const { project } = await albumOf();
  const before = g.photos.length;
  g.log.length = 0;
  await writeMaster(project.id, Object.keys(project.photos)[0], new Blob(['m']));
  await removePhotos(project.id, Object.keys(project.photos));
  await deleteProject(project.id);
  assert.deepEqual([g.log, g.photos.length], [[], before]);
});

ptest('a duplicate may lose its original; the photo it repeats may not', () => [small(), shot(2, { when: [2025, 7, 1, 10, 0, 0], name: 'copie.jpg' })], async (g) => {
  const { project } = await albumOf();
  const dup = Object.values(project.photos).find((p) => p.dup_of);
  g.photos.splice(g.photos.findIndex((p) => p.name === dup.name), 1);
  assert.deepEqual((await checkPhotos(project)).missing, []);
  g.photos.length = 0;
  assert.deepEqual((await checkPhotos(project)).missing, [dup.dup_of]);
});

test('what the screens say: one group per reason, names, the same words in both languages', () => {
  assert.deepEqual(missingGroups({ a: 'gone', b: 'denied', c: 'gone', z: 'copy' }, ['a', 'b', 'c', 'c', 'd']),
    [{ reason: 'denied', ids: ['b'] }, { reason: 'gone', ids: ['a', 'c'] }]);
  setLang('ro');
  const photos = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((k) => [k, { name: `${k}.jpg` }]));
  assert.equal(namesText(['a', 'b'], photos), 'a.jpg, b.jpg');
  assert.equal(namesText(Object.keys(photos), photos), 'a.jpg, b.jpg, c.jpg și încă 2');
  assert.deepEqual(Object.keys(STRINGS.ro), Object.keys(STRINGS.en));
  for (const r of REASONS) assert.ok(STRINGS.ro[`miss.${r}_title`] && STRINGS.ro[`miss.${r}_text`], r);
  const holes = (v) => [...new Set((typeof v === 'string' ? [v] : Object.values(v)).flatMap((x) => [...x.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort();
  for (const k of Object.keys(STRINGS.ro)) assert.deepEqual(holes(STRINGS.ro[k]), holes(STRINGS.en[k]), k);
});

ptest('a large original is drawn from the phone, with no Blob of it; one that does not load is read as before', () => [large()], async (g) => {
  const { project } = await albumOf();
  const e = entryOf(project, g.photos[0]);
  const from = [], closed = [];
  let loads = true, width = e.w;
  globalThis.Image = class {
    set src(url) { from.push(url); queueMicrotask(() => (loads ? this.onload() : this.onerror(new Error('no picture')))); }
    removeAttribute() {}
  };
  globalThis.createImageBitmap = async () => ({ width, height: e.h, close() { closed.push(width); } });
  const fetched = () => g.log.filter((p) => p.startsWith('jpeg')).length;
  try {
    const before = fetched();
    assert.equal((await readMaster(project, e.id)).width, e.w);
    assert.deepEqual(from, ['/gallery/jpeg/2/3000']);
    assert.equal(fetched(), before, 'nothing fetched into a Blob');
    loads = false;
    assert.ok(await readMaster(project, e.id) instanceof Blob);
    loads = true;
    width = 10;                                                  // another picture than the album's
    assert.ok(await readMaster(project, e.id) instanceof Blob);
    assert.deepEqual(closed, [10], 'let go');
  } finally {
    delete globalThis.Image;
    delete globalThis.createImageBitmap;
  }
});
