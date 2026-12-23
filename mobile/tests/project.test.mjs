// store/project.js with the real core/layout.js port over the in-memory IndexedDB/OPFS: albums, edits through
// applyOp with undo/redo, the import merge (the desktop's _merge_scan), orphans of an interrupted import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as formats from '../app/core/formats.js';
import * as layout from '../app/core/layout.js';
import {
  HISTORY_DEPTH, StoreError, addPhotos, cleanName, createProject, deleteProject, historyCounts, listProjects,
  loadProject, mutate, photosMap, redo, setImporting, settleImport, undo, useLayout,
} from '../app/store/project.js';
import { presentIds, writeMaster, writeThumb } from '../app/store/opfs.js';
import { freshStorage } from './fakes/env.mjs';

formats.load(JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')));
useLayout(layout);

/** 2 slots per side, 4 sides (withCapacity rounds a pocket album up to whole leaves): room for 8 photos. */
const FMT = formats.withCapacity(formats.preset('pockets-10x15-2h'), 8);
const SIDES = FMT.sides;

/** A synthetic photo entry: landscape unless `portrait`, taken on day `d` of July 2024 at hour `h`. */
function photo(n, { d = n, h = 10, portrait = false, dup = null } = {}) {
  const id = 'p' + n.toString(16).padStart(11, '0');
  return {
    id, name: `IMG_${n}.jpg`, rel: `IMG_${n}.jpg`, folder: '', w: portrait ? 3000 : 4000, h: portrait ? 4000 : 3000,
    orient: portrait ? 'portrait' : 'landscape', taken: `2024-07-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00`,
    date_source: 'exif', date_prec: 'day', size: 1000 + n, mtime: 1720000000 + n, dup_of: dup, dhash: null,
  };
}
const ids = (...ns) => ns.map((n) => photo(n).id);
const placed = (p) => p.pages.flatMap((pg) => pg.slots.flatMap((c) => (c ? c.photos : [])));

async function albumWith(...ns) {
  const p = await createProject({ name: 'Vacanța', format: FMT });
  await addPhotos(p.id, ns.map((n) => photo(n)));
  return (await settleImport(p.id)).project;
}

test('createProject stores an empty album in the desktop shape', async () => {
  freshStorage();
  const p = await createProject({ name: '  Vară\t2024  la   mare ', format: FMT, lang: 'en' });
  assert.match(p.id, /^[0-9a-f]{12}$/);
  assert.equal(p.name, 'Vară 2024 la mare');
  assert.equal(p.version, 1);
  assert.equal(p.lang_names, 'en');
  assert.equal(SIDES, 4);
  assert.deepEqual(p.pages, Array.from({ length: SIDES }, () => ({ slots: [null, null] })));
  assert.deepEqual([p.unplaced, p.excluded, p.photos], [[], [], {}]);
  assert.deepEqual(await loadProject(p.id), p);
});

test('createProject refuses a bad name or format', async () => {
  freshStorage();
  const cases = [
    [{ name: '   ', format: FMT }, 'bad_name'],
    [{ name: 42, format: FMT }, 'bad_name'],
    [{ name: 'A', format: { ...FMT, slots: [] } }, 'bad_format'],
    [{ name: 'A', format: { ...FMT, sides: 0 } }, 'bad_format'],
    [{ name: 'A' }, 'bad_format'],
  ];
  for (const [args, key] of cases) {
    await assert.rejects(createProject(args), (e) => e instanceof StoreError && e.key === key, JSON.stringify(args).slice(0, 60));
  }
  assert.deepEqual(await listProjects(), []);
});

test('cleanName matches the desktop: control characters out, 100 characters at most', () => {
  assert.equal(cleanName('a\u0000b\nc'), 'a b c');
  assert.equal(cleanName('ș'.repeat(150)), 'ș'.repeat(100));
  assert.equal(cleanName('x'.repeat(99) + ' y'), 'x'.repeat(99));
});

test('listProjects is newest first; loadProject returns null for unknown or malformed ids', async () => {
  freshStorage();
  const a = await createProject({ name: 'A', format: FMT });
  const b = await createProject({ name: 'B', format: FMT });
  await mutate(a.id, 'insert_side', { after: 0 });
  assert.deepEqual((await listProjects()).map((p) => p.name), ['A', 'B']);
  assert.equal(await loadProject('000000000000'), null);
  assert.equal(await loadProject('../x'), null);
  assert.equal(await loadProject(undefined), null);
  assert.equal((await loadProject(b.id)).name, 'B');
});

test('the first import auto-arranges like layout.autoArrange, without an undo step', async () => {
  freshStorage();
  const p = await createProject({ name: 'A', format: FMT });
  const entries = [photo(3), photo(1, { portrait: true }), photo(2), photo(4, { dup: photo(2).id })];
  const added = await addPhotos(p.id, entries);
  assert.deepEqual(placed(added), [], 'addPhotos only indexes');
  const { project, placed: n, arranged } = await settleImport(p.id);
  assert.equal(arranged, true);
  assert.equal(n, 3, 'the duplicate is not placed');
  const photos = photosMap(project);
  const [pages, unplaced] = layout.autoArrange(photos, FMT, layout.sortIds(photos, ids(1, 2, 3)));
  assert.deepEqual([project.pages, project.unplaced], [pages, unplaced]);
  assert.deepEqual(await historyCounts(p.id), { undo: 0, redo: 0 });
});

test('a later import places the new photos by date in one undoable step', async () => {
  freshStorage();
  const p = await albumWith(1, 3, 5);
  const before = { pages: p.pages, unplaced: p.unplaced };
  await addPhotos(p.id, [photo(2), photo(4)]);
  const { project, placed: n, arranged } = await settleImport(p.id);
  assert.deepEqual([n, arranged], [2, false]);
  const photos = photosMap(project);
  const [want] = layout.applyOp('place_by_date', { pages: before.pages, unplaced: layout.sortIds(photos, [...before.unplaced, ...ids(2, 4)]), excluded: [] }, FMT, photos, { photos: ids(2, 4) });
  assert.deepEqual(project.pages, want.pages);
  assert.deepEqual(placed(project), ids(1, 2, 3, 4, 5));
  assert.deepEqual(await historyCounts(p.id), { undo: 1, redo: 0 });
  // undoing the import keeps the photos in the album, unplaced (the desktop's _undo_fixer)
  const u = await undo(p.id);
  assert.deepEqual(u.pages, before.pages);
  assert.deepEqual(u.unplaced, ids(2, 4));
  assert.equal((await settleImport(p.id)).placed, 0, 'nothing left to place');
});

test('edits go through applyOp; undo and redo restore them exactly', async () => {
  freshStorage();
  const p0 = await albumWith(1, 2, 3, 4);
  const p1 = await mutate(p0.id, 'swap', { a: { page: 0, slot: 0 }, b: { page: 1, slot: 1 } });
  assert.equal(p1.version, p0.version + 1);
  assert.deepEqual(placed(p1), ids(4, 2, 3, 1));
  const p2 = await mutate(p1, { op: 'set_cell', args: { at: { page: 0, slot: 1 }, rot: 90, pos: 'start' } });
  assert.deepEqual(p2.pages[0].slots[1], { photos: ids(2), pos: 'start', rot: 90 });
  const p3 = await mutate(p2.id, { op: 'unplace', cells: [{ page: 1, slot: 0 }] }); // desktop /op body style
  assert.deepEqual(p3.unplaced, ids(3));
  assert.deepEqual(await historyCounts(p0.id), { undo: 3, redo: 0 });
  const u1 = await undo(p0.id);
  assert.deepEqual([u1.pages, u1.unplaced], [p2.pages, p2.unplaced]);
  const u2 = await undo(p0.id);
  assert.deepEqual(u2.pages, p1.pages);
  assert.deepEqual(await historyCounts(p0.id), { undo: 1, redo: 2 });
  const r1 = await redo(p0.id);
  assert.deepEqual(r1.pages, p2.pages);
  await mutate(p0.id, 'compact', {});
  assert.deepEqual(await historyCounts(p0.id), { undo: 3, redo: 0 }, 'a new edit clears redo');
  await assert.rejects(redo(p0.id), (e) => e.key === 'nothing_to_redo');
});

test('an invalid edit rejects with the layout OpError key and changes nothing', async () => {
  freshStorage();
  const p = await albumWith(1, 2);
  const cases = [
    ['swap', { a: { page: 9, slot: 0 }, b: { page: 0, slot: 0 } }, 'bad_index'],
    ['remove_side', { index: 0 }, 'side_not_empty'],
    ['explode', {}, 'unknown_op'],
    ['place', { photos: ['p00000000999'], at: { page: 0, slot: 0 } }, 'unknown_photo'],
  ];
  for (const [op, args, key] of cases) {
    await assert.rejects(mutate(p.id, op, args), (e) => e.key === key, op);
  }
  const after = await loadProject(p.id);
  assert.equal(after.version, p.version);
  assert.deepEqual(await historyCounts(p.id), { undo: 0, redo: 0 });
  await assert.rejects(undo(p.id), (e) => e instanceof StoreError && e.key === 'nothing_to_undo');
});

test('insert_side and remove_side change the format; undo restores the side count', async () => {
  freshStorage();
  const p = await albumWith(1, 2);
  const a = await mutate(p.id, 'insert_side', { after: SIDES - 1 });
  assert.equal(a.format.sides, SIDES + 1);
  assert.equal(a.pages.length, SIDES + 1);
  const b = await mutate(p.id, 'remove_side', { index: SIDES });
  assert.equal(b.format.sides, SIDES);
  const u = await undo(p.id);
  assert.deepEqual([u.format.sides, u.pages.length], [SIDES + 1, SIDES + 1]);
});

test('"arrange" re-runs auto-arrange over every photo that belongs in the album', async () => {
  freshStorage();
  const p = await albumWith(1, 2, 3);
  await mutate(p.id, 'swap', { a: { page: 0, slot: 0 }, b: { page: 1, slot: 0 } });
  await mutate(p.id, 'exclude', { photos: ids(2) });
  const r = await mutate(p.id, 'arrange');
  assert.deepEqual(placed(r), ids(1, 3));
  assert.deepEqual(r.excluded, ids(2));
});

test('history keeps the newest HISTORY_DEPTH steps', async () => {
  freshStorage();
  const p = await albumWith(1, 2);
  const rots = [];
  for (let i = 0; i < HISTORY_DEPTH + 5; i++) {
    rots.push(i % 2 ? 90 : 180); // every step changes the cell, so every step is recorded
    await mutate(p.id, 'set_cell', { at: { page: 0, slot: 0 }, rot: rots[i] });
  }
  assert.deepEqual(await historyCounts(p.id), { undo: HISTORY_DEPTH, redo: 0 });
  let last;
  for (let i = 0; i < HISTORY_DEPTH; i++) last = await undo(p.id);
  // the oldest kept step is the state after the 5th edit (the first 5 fell off)
  assert.equal(last.pages[0].slots[0].rot, rots[4]);
  await assert.rejects(undo(p.id), (e) => e.key === 'nothing_to_undo');
  // an edit that changes nothing records no step
  await mutate(p.id, 'set_cell', { at: { page: 0, slot: 0 }, rot: rots[4] });
  assert.equal((await historyCounts(p.id)).undo, 0);
});

test('expectVersion refuses an edit made on an outdated copy', async () => {
  freshStorage();
  const p = await albumWith(1, 2);
  await mutate(p.id, 'compact');
  await assert.rejects(mutate(p.id, 'compact', {}, { expectVersion: p.version }), (e) => e.key === 'stale_version');
  await mutate(p.id, 'compact', {}, { expectVersion: p.version + 1 });
});

test('loadProject places the photos of an import cut short, unless an import is running', async () => {
  freshStorage();
  const p = await albumWith(1, 2);
  await addPhotos(p.id, [photo(3)]); // the page was closed before the import placed it
  setImporting(p.id, true);
  assert.deepEqual(placed(await loadProject(p.id)), ids(1, 2), 'not while an import runs');
  setImporting(p.id, false);
  assert.deepEqual(placed(await loadProject(p.id)), ids(1, 2, 3));
  // a fresh album whose only import was cut short is auto-arranged
  const q = await createProject({ name: 'B', format: FMT });
  await addPhotos(q.id, [photo(5), photo(4)]);
  assert.deepEqual(placed(await loadProject(q.id)), ids(4, 5));
  assert.deepEqual(await historyCounts(q.id), { undo: 0, redo: 0 });
});

test('deleteProject removes the album, its history and its images', async () => {
  freshStorage();
  const p = await albumWith(1, 2);
  const keep = await albumWith(3);
  await mutate(p.id, 'compact');
  await mutate(p.id, 'swap', { a: { page: 0, slot: 0 }, b: { page: 0, slot: 1 } });
  for (const id of ids(1, 2)) {
    await writeMaster(p.id, id, new Blob(['m']));
    await writeThumb(p.id, id, new Blob(['t']));
  }
  await writeThumb(keep.id, photo(3).id, new Blob(['t']));
  await deleteProject(p);
  assert.equal(await loadProject(p.id), null);
  assert.deepEqual(await historyCounts(p.id), { undo: 0, redo: 0 });
  assert.equal((await presentIds(p.id)).masters.size, 0);
  assert.equal((await presentIds(keep.id)).thumbs.size, 1);
  assert.deepEqual((await listProjects()).map((x) => x.id), [keep.id]);
  await assert.rejects(deleteProject(p.id), (e) => e.key === 'project_not_found');
});
