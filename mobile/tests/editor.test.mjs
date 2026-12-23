// Unit tests for the pure parts of the phone editor and export screens (app/ui/editor.js, ui/cell-sheet.js,
// ui/export.js): the tap state machine, the cell geometry the editor draws with (crop, resolution, turned single
// prints, two photos in a slot, rotation), the framing drag maths, the summary and flag lists, error keys, and the
// export plan. Synthetic albums only; the screens' DOM is covered by the headless-Chrome walk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as F from '../app/core/formats.js';
import * as L from '../app/core/layout.js';
import { exportJobs } from '../app/core/geometry.js';
import { setLang, t } from '../app/i18n.js';
import {
  tapAction, errorKey, summaryOf, flaggedSlots, sideIsEmpty, sideSignature, placedOf,
} from '../app/ui/editor.js';
import {
  objectPosition, posFromFraction, fractionOfPos, cropFrame, cropAxis, rotLayer, percentBox, lyingSize, normRot,
  photoDateText, cellInfo, shownSlot, cropPct, uncertainDate, thresholds,
} from '../app/ui/cell-sheet.js';
import { exportPlanSummary, groupRanges, sizeText, defaultMode, placedIds, introParams } from '../app/ui/export.js';

F.load(JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')));

const photo = (id, w, h, extra = {}) => ({ id, name: `${id}.jpg`, folder: '', w, h, orient: L.photoOrient(w, h),
  taken: '2024-07-01T10:00:00', date_source: 'exif', dup_of: null, ...extra });
const cell = (photos, extra = {}) => ({ photos, pos: 'center', rot: 0, ...extra });
const close = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

test('tapAction: tap-tap swap, place from the tray, target an empty slot, open the slot sheet', () => {
  const slot = (page, s, filled = true) => ({ type: 'slot', page, slot: s, filled });
  const tray = (id) => ({ type: 'tray', id });
  const cases = [
    ['nothing + filled slot selects it', null, slot(0, 1), { next: { type: 'slot', page: 0, slot: 1 } }],
    ['selected + same slot opens its sheet', { type: 'slot', page: 0, slot: 1 }, slot(0, 1),
      { open: 'cell', at: { page: 0, slot: 1 }, next: null }],
    ['selected + other filled slot swaps', { type: 'slot', page: 0, slot: 1 }, slot(2, 0),
      { op: 'swap', args: { a: { page: 0, slot: 1 }, b: { page: 2, slot: 0 } }, next: null }],
    ['selected + empty slot moves it there (swap with empty)', { type: 'slot', page: 0, slot: 1 }, slot(3, 2, false),
      { op: 'swap', args: { a: { page: 0, slot: 1 }, b: { page: 3, slot: 2 } }, next: null }],
    ['tray photo + filled slot places it there (making room)', tray('p1'), slot(1, 0),
      { op: 'place', args: { photos: ['p1'], at: { page: 1, slot: 0 } }, next: null }],
    ['tray photo + empty slot places it', tray('p1'), slot(1, 1, false),
      { op: 'place', args: { photos: ['p1'], at: { page: 1, slot: 1 } }, next: null }],
    ['nothing + empty slot waits for a photo', null, slot(4, 0, false), { next: { type: 'target', page: 4, slot: 0 } }],
    ['target + tray photo places it in the target', { type: 'target', page: 4, slot: 0 }, tray('p9'),
      { op: 'place', args: { photos: ['p9'], at: { page: 4, slot: 0 } }, next: null }],
    ['target + same empty slot cancels', { type: 'target', page: 4, slot: 0 }, slot(4, 0, false), { next: null }],
    ['target + another empty slot moves the target', { type: 'target', page: 4, slot: 0 }, slot(5, 1, false),
      { next: { type: 'target', page: 5, slot: 1 } }],
    ['target + filled slot selects that photo instead', { type: 'target', page: 4, slot: 0 }, slot(0, 0),
      { next: { type: 'slot', page: 0, slot: 0 } }],
    ['tray photo tapped again unselects it', tray('p1'), tray('p1'), { next: null }],
    ['another tray photo switches the selection', tray('p1'), tray('p2'), { next: { type: 'tray', id: 'p2' } }],
    ['a selected slot + tray photo switches to the tray photo', { type: 'slot', page: 0, slot: 0 }, tray('p2'),
      { next: { type: 'tray', id: 'p2' } }],
  ];
  for (const [name, sel, target, want] of cases) assert.deepEqual(tapAction(sel, target), want, name);
  assert.deepEqual(tapAction(null, slot(0, 0, false), { unplaced: 0 }), { open: 'target-none', next: null },
    'an empty slot with nothing to place says so');
  assert.deepEqual(tapAction({ type: 'slot', page: 1, slot: 1 }, null), { next: { type: 'slot', page: 1, slot: 1 } });
});

test('errorKey maps layout and store errors to strings, and leaves the rest to the generic text', () => {
  const err = (key, name = 'OpError') => Object.assign(new Error(key), { name, key });
  assert.equal(errorKey(err('side_not_empty')), 'ed.err.side_not_empty');
  assert.equal(errorKey(err('nothing_to_undo', 'StoreError')), 'ed.err.nothing_to_undo');
  assert.equal(errorKey(err('stale_version', 'StoreError')), 'ed.conflict');
  assert.equal(errorKey(err('storage_full', 'StoreError')), 'err.storage_full');
  assert.equal(errorKey(err('made_up_key')), null);
  assert.equal(errorKey(new TypeError('x')), null);
  assert.equal(errorKey(null), null);
  // every key layout.js can raise has a string in both languages
  for (const key of F.data().layout.op_error_keys) {
    for (const lang of ['ro', 'en']) {
      setLang(lang);
      assert.notEqual(t('ed.err.' + key), 'ed.err.' + key, `${lang}: ${key}`);
    }
  }
  setLang('ro');
});

test('objectPosition keeps the start/centre/end of the photo as it lies after the rotation', () => {
  const cases = [
    [0, 'start', '0% 0%'], [0, 'center', '50% 50%'], [0, 'end', '100% 100%'],
    [90, 'start', '0% 100%'], [90, 'end', '100% 0%'],
    [180, 'start', '100% 100%'], [180, 'end', '0% 0%'],
    [270, 'start', '100% 0%'], [270, 'end', '0% 100%'], [-90, 'start', '100% 0%'], [450, 'start', '0% 100%'],
  ];
  for (const [rot, pos, want] of cases) assert.equal(objectPosition(rot, pos), want, `${rot} ${pos}`);
});

test('framing drag: fractions snap to the three stored positions and back', () => {
  const cases = [[0, 'start'], [0.2, 'start'], [0.34, 'center'], [0.5, 'center'], [0.66, 'center'], [0.67, 'end'], [1, 'end'],
    [-3, 'start'], [9, 'end'], ['x', 'start']];
  for (const [f, want] of cases) assert.equal(posFromFraction(f), want, String(f));
  assert.deepEqual(['start', 'center', 'end', 'other'].map(fractionOfPos), [0, 0.5, 1, 0.5]);
});

test('cropFrame covers the frame and moves only along the axis that loses pixels', () => {
  // a 3:2 landscape photo in a square frame loses left/right
  const g0 = cropFrame(300, 200, 100, 100, 0);
  assert.equal(g0.axis, 'h');
  assert.ok(close(g0.w, 150) && close(g0.h, 100));
  assert.ok(close(g0.travel, 50));
  assert.deepEqual([g0.x, g0.y], [-0, -0]);
  const g1 = cropFrame(300, 200, 100, 100, 1);
  assert.ok(close(g1.x, -50) && close(g1.y, 0));
  assert.ok(close(cropFrame(300, 200, 100, 100, 0.5).x, -25));
  // a portrait photo in a landscape frame loses top/bottom
  const v = cropFrame(200, 300, 150, 100, 1);
  assert.equal(v.axis, 'v');
  assert.ok(close(v.w, 150) && close(v.h, 225) && close(v.y, -125) && close(v.x, 0));
  // the same shape: nothing to move
  assert.equal(cropFrame(300, 200, 150, 100, 1).travel, 0);
  // unknown size: the frame itself
  assert.deepEqual(cropFrame(0, 0, 80, 60, 1), { w: 80, h: 60, x: 0, y: 0, axis: 'v', travel: 0 });
  assert.equal(cropAxis(300, 200, 100, 100), 'h');
  assert.equal(cropAxis(0, 200, 100, 100), 'v');
});

test('rotLayer, percentBox, lyingSize and normRot place a turned photo inside its box', () => {
  assert.deepEqual(rotLayer(150, 100, 0), { left: 0, top: 0, width: 100, height: 100 });
  const q = rotLayer(150, 100, 90);
  assert.ok(close(q.width, 100 * 100 / 150) && close(q.height, 150) && close(q.left, 50 / 3) && close(q.top, -25));
  assert.deepEqual(rotLayer(150, 100, 180), { left: 0, top: 0, width: 100, height: 100 });
  assert.deepEqual(percentBox({ x: 10, y: 20, w: 50, h: 40 }, { x: 0, y: 0, w: 200, h: 100 }), { left: 5, top: 20, width: 25, height: 40 });
  assert.deepEqual(percentBox({ x: 15, y: 10, w: 5, h: 5 }, { x: 10, y: 10, w: 10, h: 10 }), { left: 50, top: 0, width: 50, height: 50 });
  assert.deepEqual(lyingSize({ w: 4000, h: 3000 }, 90), [3000, 4000]);
  assert.deepEqual(lyingSize({ w: 4000, h: 3000 }, 180), [4000, 3000]);
  assert.deepEqual(lyingSize(null, 0), [0, 0]);
  assert.deepEqual([0, 90, 360, 450, -90, '270', null].map(normRot), [0, 90, 0, 90, 270, 270, 0]);
});

test('cellInfo measures crop and resolution as layout.stats does, and turns single prints to their photo', () => {
  const fmt = F.preset('pockets-10x15-2v3h', 50);
  const P = new Map([
    ['wide', photo('wide', 6000, 2000)],                       // 3:1 in a 3:2 slot: half cut away
    ['small', photo('small', 600, 400)],                       // ~102 dpi on 150 mm: low resolution
    ['ok', photo('ok', 3000, 2000)],
    ['folder', photo('folder', 3000, 2000, { date_source: 'folder' })],
    ['heic', photo('heic', 3000, 2000, { undecodable: 'heic', kind: 'heic' })],
  ]);
  const land = fmt.slots[2];
  const a = cellInfo(L, fmt, land, cell(['wide']), P);
  assert.ok(close(a.maxCrop, 0.5));
  assert.equal(a.axis, 'h');
  assert.equal(a.low, false);
  const b = cellInfo(L, fmt, land, cell(['small']), P);
  assert.equal(b.low, true);
  assert.ok(close(b.items[0].dpi, 25.4 * 4));
  const c = cellInfo(L, fmt, land, cell(['ok']), P);
  assert.ok(c.maxCrop < 1e-9 && !c.low && !c.uncertain);
  assert.equal(cellInfo(L, fmt, land, cell(['folder']), P).uncertain, true);
  assert.equal(cellInfo(L, fmt, land, cell(['heic']), P).undecodable, true);
  // a missing photo id: drawn as missing, not measured
  const m = cellInfo(L, fmt, land, cell(['gone']), P);
  assert.equal(m.items[0].photo, null);
  assert.equal(m.maxCrop, 0);
  // two portraits side by side in a landscape slot, with the 2 mm gap
  const P2 = new Map([['p1', photo('p1', 2000, 3000)], ['p2', photo('p2', 2000, 3000)]]);
  const two = cellInfo(L, fmt, land, cell(['p1', 'p2']), P2);
  assert.equal(two.n, 2);
  assert.ok(close(two.items[0].box.w, 74) && close(two.items[1].box.x, land.x + 76));
  // the stats chip and the per-cell flags agree
  const project = {
    format: fmt, photos: Object.fromEntries(P),
    pages: [{ slots: [null, null, cell(['wide']), cell(['small']), cell(['ok'])] }, ...Array.from({ length: fmt.sides - 1 }, () => ({ slots: fmt.slots.map(() => null) }))],
    unplaced: ['folder'], excluded: ['heic'],
  };
  const s = summaryOf(L, project);
  assert.deepEqual([s.filled, s.unplaced, s.excluded, s.cropped, s.low, s.placed], [3, 1, 1, 1, 1, 3]);
  assert.equal(s.slots, fmt.sides * 5);
  assert.deepEqual(flaggedSlots(L, project, 'crop'), [{ page: 0, slot: 2 }]);
  assert.deepEqual(flaggedSlots(L, project, 'low'), [{ page: 0, slot: 3 }]);
  assert.ok(thresholds().heavyCrop > 0 && thresholds().lowDpi > 0);
});

test('single prints: the slot turns for a photo of the other orientation, also after a rotation', () => {
  const fmt = F.preset('prints-10x15', 50);
  const slot = fmt.slots[0];   // portrait 100 x 150
  const P = new Map([['L', photo('L', 3000, 2000)], ['P', photo('P', 2000, 3000)]]);
  const turned = shownSlot(fmt, slot, cell(['L']), P);
  assert.deepEqual([turned.w, turned.h], [150, 100]);
  assert.ok(close(turned.x + turned.w / 2, slot.x + slot.w / 2) && close(turned.y + turned.h / 2, slot.y + slot.h / 2));
  assert.equal(shownSlot(fmt, slot, cell(['P']), P), slot);
  const rotated = shownSlot(fmt, slot, cell(['P'], { rot: 90 }), P);
  assert.deepEqual([rotated.w, rotated.h], [150, 100]);
  assert.ok(cellInfo(L, fmt, slot, cell(['L']), P).maxCrop < 1e-9, 'a turned print does not crop');
  // a fixed format never turns
  const fixed = F.preset('pockets-10x15-2v3h', 50);
  assert.equal(shownSlot(fixed, fixed.slots[0], cell(['L']), P), fixed.slots[0]);
});

test('screen albums: resolution is a share of the slot\'s pixels', () => {
  const fmt = F.preset('screen-fullhd-1', 50);
  const P = new Map([['hd', photo('hd', 1280, 720)], ['big', photo('big', 4000, 2250)]]);
  const low = cellInfo(L, fmt, fmt.slots[0], cell(['hd']), P);
  assert.equal(low.low, true);
  assert.ok(close(low.items[0].factor, 1280 / 1920));
  assert.equal(low.items[0].dpi, null);
  assert.equal(cellInfo(L, fmt, fmt.slots[0], cell(['big']), P).low, false);
});

test('photoDateText reads the naive date text without a time zone, at its precision', () => {
  const p = (taken, extra = {}) => ({ taken, date_source: 'exif', ...extra });
  const cases = [
    ['ro', p('2024-07-14T10:22:31'), '14 iulie 2024, 10:22'],
    ['en', p('2024-07-14T10:22:31'), '14 July 2024, 10:22'],
    ['ro', p('2024-01-01T00:05:00'), '1 ianuarie 2024, 00:05'],
    ['ro', p('2019-05-24T12:00:00', { date_source: 'folder', date_prec: 'day' }), '24 mai 2019'],
    ['ro', p('2019-07-15T12:00:00', { date_source: 'folder', date_prec: 'month' }), 'iulie 2019'],
    ['en', p('2018-07-01T12:00:00', { date_source: 'folder', date_prec: 'year' }), '2018'],
    ['ro', p('2024-07-14'), '14 iulie 2024'],
    ['ro', p(null), ''],
    ['ro', p('2024-13-01T00:00:00'), ''],
    ['ro', null, ''],
  ];
  for (const [lang, ph, want] of cases) assert.equal(photoDateText(ph, lang), want, JSON.stringify(ph));
  assert.equal(uncertainDate({ taken: '2024-01-01T00:00:00', date_source: 'file' }), true);
  assert.equal(uncertainDate({ taken: null, date_source: null }), true);
  assert.equal(uncertainDate({ taken: '2024-01-01T00:00:00', date_source: 'filename' }), false);
  assert.deepEqual([0.0001, 0.2, 0.344, 0.999].map(cropPct), [1, 20, 34, 100]);
});

test('sideSignature changes with what a side draws; sideIsEmpty and placedOf', () => {
  const P = { a: photo('a', 3000, 2000), b: photo('b', 2000, 3000) };
  const project = { photos: P, pages: [{ slots: [cell(['a']), null] }, { slots: [null, null] }] };
  const s0 = sideSignature(project, 0);
  assert.equal(sideSignature(project, 0), s0, 'stable');
  const rotated = structuredClone(project);
  rotated.pages[0].slots[0].rot = 90;
  assert.notEqual(sideSignature(rotated, 0), s0);
  const redated = structuredClone(project);
  redated.photos.a.date_source = 'file';
  assert.notEqual(sideSignature(redated, 0), s0);
  const moved = structuredClone(project);
  moved.pages.unshift({ slots: [null, null] });
  assert.notEqual(sideSignature(moved, 1), s0, 'the page number is part of the drawing');
  assert.equal(sideSignature(project, 1), sideSignature(structuredClone(project), 1));
  assert.deepEqual(project.pages.map(sideIsEmpty), [false, true]);
  assert.equal(sideIsEmpty({ slots: [{ photos: [] }] }), true);
  assert.equal(sideIsEmpty(null), true);
  assert.deepEqual(placedOf(['a', 'b', 'c'], ['b']), ['a', 'c']);
  assert.deepEqual(placedOf(['a'], undefined), ['a']);
});

test('exportPlanSummary counts the files made and the photos left out', () => {
  const fmt = F.preset('pockets-10x15-2v3h', 50);
  const photos = {
    a: photo('a', 3000, 2000), b: photo('b', 3000, 2000), c: photo('c', 3000, 2000, { undecodable: 'heic', kind: 'heic' }),
    d: photo('d', 3000, 2000), e: photo('e', 3000, 2000),
  };
  const empty = () => ({ slots: fmt.slots.map(() => null) });
  const pages = Array.from({ length: fmt.sides }, empty);
  pages[0].slots[2] = cell(['a']);
  pages[0].slots[3] = cell(['b', 'c']);    // the HEIC is skipped, the file is still made for b
  pages[1].slots[2] = cell(['c']);         // only the HEIC: no file
  pages[1].slots[4] = cell(['d']);         // its stored copy is gone: no file
  const project = { format: fmt, photos, pages, unplaced: ['e'], excluded: [] };
  const jobs = exportJobs(project, photos, 'ro');
  assert.equal(jobs.length, 4);
  assert.deepEqual(exportPlanSummary(jobs, project, ['d']), { files: 2, unplaced: 1, undecodable: 1, missing: 1 });
  assert.deepEqual(exportPlanSummary(jobs, project), { files: 3, unplaced: 1, undecodable: 1, missing: 0 });
  assert.deepEqual(placedIds(project), ['a', 'b', 'c', 'c', 'd']);
  // a photobook page is one file however many photos it holds
  const book = F.preset('photobook-21x21-4', 50);
  const bp = Array.from({ length: book.sides }, () => ({ slots: book.slots.map(() => null) }));
  bp[0].slots = [cell(['a']), cell(['b']), null, null];
  const bproj = { format: book, photos, pages: bp, unplaced: [], excluded: [] };
  assert.equal(exportPlanSummary(exportJobs(bproj, photos, 'en'), bproj).files, 1);
});

test('export helpers: share groups, sizes, the default way out, the intro numbers', () => {
  assert.deepEqual(groupRanges(0), []);
  assert.deepEqual(groupRanges(1), [{ from: 1, to: 1 }]);
  assert.deepEqual(groupRanges(45), [{ from: 1, to: 20 }, { from: 21, to: 40 }, { from: 41, to: 45 }]);
  assert.deepEqual(groupRanges(40, 20).length, 2);
  const cases = [[0, 'ro', '1 KB'], [512 * 1024, 'en', '512 KB'], [1.25 * 1024 * 1024, 'ro', '1,3 MB'],
    [1.25 * 1024 * 1024, 'en', '1.3 MB'], [250 * 1024 * 1024, 'en', '250 MB'], [99.94 * 1024 * 1024, 'en', '99.9 MB']];
  for (const [bytes, lang, want] of cases) assert.equal(sizeText(bytes, lang), want, `${bytes} ${lang}`);
  assert.equal(defaultMode({ canShare: true, native: false, ios: true }), 'share');
  assert.equal(defaultMode({ canShare: false, native: false, ios: true }), 'zip');
  assert.equal(defaultMode({ canShare: true, native: false, ios: false }), 'zip');
  assert.equal(defaultMode({ canShare: true, native: true, ios: false }), 'zip');
  setLang('ro');
  assert.deepEqual(introParams(F.preset('photobook-21x21-4', 50)), { w: '21', h: '21', dpi: 300 });
  assert.deepEqual(introParams(F.preset('screen-fullhd-1', 50)), { w: 1920, h: 1080 });
  setLang('en');
  assert.deepEqual(introParams(F.preset('pockets-10x15-2v3h', 50)), { w: '27', h: '33', dpi: 300 });
  setLang('ro');
});

test('every editor, slot sheet and export string exists in both languages with the same placeholders', async () => {
  const mods = await Promise.all([import('../app/ui/editor.js'), import('../app/ui/cell-sheet.js'), import('../app/ui/export.js')]);
  const holes = (v) => [...new Set(JSON.stringify(v).match(/\{\w+\}/g) || [])].sort();
  for (const { STRINGS } of mods) {
    assert.deepEqual(Object.keys(STRINGS.ro).sort(), Object.keys(STRINGS.en).sort());
    for (const key of Object.keys(STRINGS.ro)) {
      assert.deepEqual(holes(STRINGS.en[key]), holes(STRINGS.ro[key]), key);
      assert.ok(String(JSON.stringify(STRINGS.ro[key])).length > 2, key);
    }
  }
});
