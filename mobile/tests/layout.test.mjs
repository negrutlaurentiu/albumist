// Unit tests for app/core/layout.js with small synthetic albums: the date order, the fill rule (lookahead, two
// photos in one slot, single prints in their own orientation), every edit operation and its errors, refit,
// moveByDate and stats. tests/parity/run.mjs replays the larger random tables measured on Python itself
// (tests/golden/layout.json).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as F from '../app/core/formats.js';
import * as L from '../app/core/layout.js';

F.load(JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')));

/** A pockets album with two landscape 150x100 slots a side. */
function landscapeAlbum(sides, allowTwo = false) {
  return F.custom({ kind: 'pockets', pageW: 200, pageH: 300, rows: 2, cols: 1, slotW: 150, slotH: 100, margin: 10,
    gap: 10, sides, allowTwo });
}

const SIZES = { L: [6000, 4000], P: [4000, 6000], S: [3000, 3000], small: [600, 400], hd: [1280, 720] };

/** The photo index: [id, shape, taken minute (null = undated), extra fields] -> Map in the given order. */
function index(rows) {
  return new Map(rows.map(([id, shape, minute, extra = {}]) => {
    const [w, h] = SIZES[shape];
    const taken = minute === null ? null : `2024-05-01T10:${String(minute).padStart(2, '0')}:00`;
    return [id, { name: `${id}.jpg`, folder: '', w, h, orient: L.photoOrient(w, h), taken, dup_of: null, ...extra }];
  }));
}

const cell = (...photos) => ({ photos, pos: 'center', rot: 0 });
const ids = (pages) => pages.map((pg) => pg.slots.map((c) => (c ? c.photos.join('+') : null)));
const state = (pages, unplaced = [], excluded = []) => ({ pages: pages.map((slots) => ({ slots })), unplaced, excluded });

test('sortIds: date order; an undated photo follows the dated one before it in its folder', () => {
  const photos = index([
    ['a', 'L', 5, { folder: 'Trip', name: 'IMG_10.jpg' }],
    ['b', 'L', 5, { folder: 'Trip', name: 'IMG_2.jpg' }],   // same minute: IMG_2 before IMG_10 (natural order)
    ['c', 'L', null, { folder: 'Trip', name: 'IMG_3.jpg' }], // undated, after IMG_2 in its folder
    ['d', 'L', null, { folder: 'Beach', name: 'x.jpg' }],    // undated, nothing dated before it: the end
    ['e', 'L', null, { folder: 'Trip', name: 'IMG_1.jpg' }], // undated, first of its folder: the end
    ['f', 'L', 1, { folder: 'Trip', name: 'IMG_20.jpg' }],
  ]);
  const want = ['f', 'b', 'c', 'a', 'd', 'e'];
  assert.deepEqual(L.sortIds(photos, ['a', 'b', 'c', 'd', 'e', 'f']), want);
  assert.deepEqual(L.sortIds(photos, ['zz', 'e', 'a', 'a', 'f', 'd', 'c', 'b']), want, 'unknown dropped, duplicates once');
  assert.deepEqual(L.sortIds(Object.fromEntries(photos), ['a', 'b', 'c', 'd', 'e', 'f']), want, 'a plain object works');
  assert.deepEqual(L.sortIds(photos, []), []);
});

test('autoArrange: the lookahead passes a portrait over at most 3 times, then crops it', () => {
  const photos = index([['P1', 'P', 1], ['L1', 'L', 2], ['L2', 'L', 3], ['L3', 'L', 4], ['L4', 'L', 5]]);
  const [pages, unplaced] = L.autoArrange(photos, landscapeAlbum(2));
  assert.deepEqual(ids(pages), [['L1', 'L2'], ['L3', 'P1']]);
  assert.deepEqual(unplaced, ['L4']);
  assert.deepEqual(pages[0].slots[0], cell('L1'));
});

test('autoArrange: two portraits share a landscape slot when the format allows two', () => {
  const photos = index([['P1', 'P', 1], ['P2', 'P', 2], ['L1', 'L', 3]]);
  assert.deepEqual(ids(L.autoArrange(photos, landscapeAlbum(1, true))[0]), [['L1', 'P1+P2']]);
  assert.deepEqual(ids(L.autoArrange(photos, landscapeAlbum(1, false))[0]), [['L1', 'P1']], 'one per slot otherwise');
});

test('autoArrange: single prints follow each photo, so the date order is kept exactly', () => {
  const photos = index([['L1', 'L', 1], ['P1', 'P', 2], ['L2', 'L', 3], ['P2', 'P', 4]]);
  const [pages, unplaced] = L.autoArrange(photos, F.preset('prints-10x15', 4));
  assert.deepEqual(ids(pages), [['L1'], ['P1'], ['L2'], ['P2']]);
  assert.deepEqual(unplaced, []);
});

test('autoArrange: duplicates stay out unless named; unknown ids are dropped; inputs are not changed', () => {
  const photos = index([['L1', 'L', 1], ['L2', 'L', 2, { dup_of: 'L1' }], ['L3', 'L', 3]]);
  const fmt = landscapeAlbum(2);
  const before = JSON.stringify([...photos]) + JSON.stringify(fmt);
  assert.deepEqual(ids(L.autoArrange(photos, fmt)[0]), [['L1', 'L3'], [null, null]]);
  assert.deepEqual(ids(L.autoArrange(photos, fmt, ['L2', 'zz', 'L1'])[0]), [['L1', 'L2'], [null, null]]);
  assert.equal(JSON.stringify([...photos]) + JSON.stringify(fmt), before);
});

/** Five landscape photos in a 4-slot album: L1..L4 placed, L5 unplaced. */
function fiveInFour() {
  const photos = index([['L1', 'L', 1], ['L2', 'L', 2], ['L3', 'L', 3], ['L4', 'L', 4], ['L5', 'L', 5]]);
  const fmt = landscapeAlbum(2);
  const [pages, unplaced] = L.autoArrange(photos, fmt);
  return { photos, fmt, st: { pages, unplaced, excluded: [] } };
}

test('applyOp: each edit on a small album, without touching its inputs', () => {
  const { photos, fmt, st } = fiveInFour();
  const frozen = JSON.stringify(st) + JSON.stringify(fmt);
  const cases = [
    // [op, args, pages after, unplaced after, excluded after]
    ['swap', { a: { page: 0, slot: 0 }, b: { page: 1, slot: 1 } }, [['L4', 'L2'], ['L3', 'L1']], ['L5'], []],
    // a placed photo lands where it was dropped; what follows moves on, overflow goes to unplaced
    ['place', { photos: ['L5'], at: { page: 0, slot: 0 } }, [['L5', 'L1'], ['L2', 'L3']], ['L4'], []],
    ['unplace', { cells: [{ page: 0, slot: 1 }] }, [['L1', null], ['L3', 'L4']], ['L2', 'L5'], []],
    ['exclude', { photos: ['L3', 'L5'] }, [['L1', 'L2'], [null, 'L4']], [], ['L3', 'L5']],
    ['set_cell', { at: { page: 1, slot: 0 }, rot: 90, pos: 'start' }, [['L1', 'L2'], ['L3', 'L4']], ['L5'], []],
    ['insert_side', { after: 0 }, [['L1', 'L2'], [null, null], ['L3', 'L4']], ['L5'], []],
  ];
  for (const [op, args, pages, unplaced, excluded] of cases) {
    const [out, newFmt] = L.applyOp(op, st, fmt, photos, args);
    assert.deepEqual(ids(out.pages), pages, op);
    assert.deepEqual(out.unplaced, unplaced, `${op}: unplaced`);
    assert.deepEqual(out.excluded, excluded, `${op}: excluded`);
    assert.equal(newFmt.sides, out.pages.length, `${op}: the format follows the sides`);
    assert.equal(JSON.stringify(st) + JSON.stringify(fmt), frozen, `${op} changed its input`);
  }
  const [turned] = L.applyOp('set_cell', st, fmt, photos, { at: { page: 1, slot: 0 }, rot: 90, pos: 'start' });
  assert.deepEqual(turned.pages[1].slots[0], { photos: ['L3'], pos: 'start', rot: 90 });
});

test('applyOp: place_by_date takes the empty slot before its place; compact closes the gaps', () => {
  const photos = index([['L1', 'L', 1], ['L2', 'L', 2], ['L3', 'L', 3], ['L4', 'L', 4], ['L5', 'L', 5]]);
  const fmt = landscapeAlbum(2);
  const st = state([[cell('L1'), cell('L2')], [cell('L4'), null]], ['L3', 'L5']);
  const [byDate] = L.applyOp('place_by_date', st, fmt, photos, { photos: ['L3'] });
  assert.deepEqual(ids(byDate.pages), [['L1', 'L2'], ['L3', 'L4']]);
  assert.deepEqual(byDate.unplaced, ['L5']);
  const gaps = state([[null, cell('L2')], [null, cell('L4')]], ['L1']);
  const [compact] = L.applyOp('compact', gaps, fmt, photos, {});
  assert.deepEqual(ids(compact.pages), [['L2', 'L4'], [null, null]]);
});

test('applyOp: set_cell splits a slot with the next photo and gives one back', () => {
  const photos = index([['P1', 'P', 1], ['P2', 'P', 2], ['L1', 'L', 3]]);
  const fmt = landscapeAlbum(2, true);
  const st = state([[cell('P1'), cell('P2')], [cell('L1'), null]]);
  const [split] = L.applyOp('set_cell', st, fmt, photos, { at: { page: 0, slot: 0 }, split: true });
  assert.deepEqual(ids(split.pages), [['P1+P2', null], ['L1', null]]);
  const [back] = L.applyOp('set_cell', split, fmt, photos, { at: { page: 0, slot: 0 }, split: false });
  assert.deepEqual(ids(back.pages), [['P1', null], ['L1', null]]);
  assert.deepEqual(back.unplaced, ['P2']);
  const [one] = L.applyOp('unplace', split, fmt, photos, { cells: [{ page: 0, slot: 0, index: 0 }] });
  assert.deepEqual(ids(one.pages), [['P2', null], ['L1', null]]);
  assert.deepEqual(one.unplaced, ['P1']);
});

test('applyOp: every refusal is an OpError with its key and the desktop message', () => {
  const { photos, fmt, st } = fiveInFour();
  const twoPages = state([[cell('L1'), null], [null, null]], ['L2'], ['L3']);
  const cases = [
    // [op, state, args, key, message]
    ['flip', st, {}, 'unknown_op', 'unknown_op: unknown operation flip'],
    [42, st, {}, 'unknown_op', 'unknown_op: unknown operation 42'],
    ['swap', st, [], 'bad_args', 'bad_args: arguments must be an object'],
    ['swap', { pages: [] }, {}, 'bad_state', 'bad_state: pages must have one entry per side'],
    ['compact', state([[cell('L1')], [null, null]]), {}, 'bad_state', 'bad_state: page 0 must have 2 slots'],
    ['compact', state([[{ photos: 'L1' }, null], [null, null]]), {}, 'bad_state', 'bad_state: page 0 has a malformed slot'],
    ['compact', { ...st, excluded: [1] }, {}, 'bad_state', 'bad_state: excluded must be a list of ids'],
    ['swap', st, { a: { page: 0, slot: 1.5 }, b: { page: 0, slot: 0 } }, 'bad_args', 'bad_args: a must be {page, slot} with whole numbers'],
    ['swap', st, { a: { page: 0, slot: 0 }, b: { page: 9, slot: 0 } }, 'bad_index', 'bad_index: b is outside the album'],
    ['place', st, { photos: ['nope'], at: { page: 0, slot: 0 } }, 'unknown_photo', 'unknown_photo: unknown photo nope'],
    ['place', st, { photos: ['L1'], at: { page: 0, slot: 0 } }, 'not_unplaced', 'not_unplaced: photo L1 is not in the unplaced list'],
    ['include', st, { photos: ['L1'] }, 'not_excluded', 'not_excluded: photo L1 is not excluded'],
    ['unplace', twoPages, { cells: [{ page: 1, slot: 0 }] }, 'slot_empty', 'slot_empty: nothing to remove there'],
    ['unplace', twoPages, { cells: [{ page: 0, slot: 0, index: 1 }] }, 'bad_index', 'bad_index: index is outside the slot'],
    ['set_cell', twoPages, { at: { page: 0, slot: 1 } }, 'slot_empty', 'slot_empty: the slot is empty'],
    ['set_cell', twoPages, { at: { page: 0, slot: 0 }, rot: 45 }, 'bad_args', 'bad_args: rot must be 0, 90, 180 or 270'],
    ['set_cell', twoPages, { at: { page: 0, slot: 0 }, split: true }, 'two_not_allowed', 'two_not_allowed: this format holds one photo per slot'],
    ['remove_side', twoPages, { index: 0 }, 'side_not_empty', 'side_not_empty: only an empty side can be removed'],
    ['insert_side', st, { after: 2 }, 'bad_index', 'bad_index: after is outside the album'],
  ];
  for (const [op, s, args, key, message] of cases) {
    assert.throws(() => L.applyOp(op, s, fmt, photos, args), (err) => err instanceof L.OpError
      && err instanceof F.ValueError && err.key === key && err.message === message, `${op} ${JSON.stringify(args)}`);
  }
  const allowTwo = landscapeAlbum(2, true);
  assert.throws(() => L.applyOp('set_cell', twoPages, allowTwo, photos, { at: { page: 0, slot: 0 }, split: true }),
    (err) => err.key === 'nothing_to_split');
  const one = landscapeAlbum(1);
  assert.throws(() => L.applyOp('remove_side', state([[null, null]]), one, photos, { index: 0 }),
    (err) => err.key === 'last_side');
  const full = F.withCapacity(one, 1000); // 500 sides: the limit
  const empty = { pages: Array.from({ length: 500 }, () => ({ slots: [null, null] })), unplaced: [], excluded: [] };
  assert.throws(() => L.applyOp('insert_side', empty, full, photos, { after: 0 }), (err) => err.key === 'too_many_sides');
});

test('applyOp: a malformed cell is cleaned the way the desktop cleans it, Python truth values included', () => {
  const { photos, fmt } = fiveInFour();
  const st = state([[{ photos: ['L1'], pos: 'top', rot: 45, extra: 1 }, {}], [{ photos: [] }, undefined]], ['L2']);
  const [out] = L.applyOp('swap', st, fmt, photos, { a: { page: 0, slot: 0 }, b: { page: 0, slot: 0 } });
  assert.deepEqual(out.pages, [{ slots: [cell('L1'), null] }, { slots: [null, null] }]);
  const [same] = L.applyOp('compact', st, fmt, photos, null);
  assert.deepEqual(ids(same.pages), [['L1', null], [null, null]], 'args null is {}');
});

test('refit: a capacity change keeps the pages; another format re-flows them', () => {
  const photos = index([['P1', 'P', 1], ['P2', 'P', 2], ['L1', 'L', 3], ['L2', 'L', 4]]);
  const two = landscapeAlbum(2, true);
  const st = state([[cell('P1', 'P2'), null], [cell('L1'), cell('L2')]], [], ['L9']);
  const grown = L.refit(st, F.withCapacity(two, 8), photos, two);
  assert.deepEqual(ids(grown.pages), [['P1+P2', null], ['L1', 'L2'], [null, null], [null, null]], 'the gap stays');
  const cut = L.refit(st, F.withCapacity(two, 1), photos, two);
  assert.equal(cut.pages.length, 2, 'one photo still needs two sides (always even)');
  const shrunk = L.refit(state([[cell('P1'), null], [cell('L1'), cell('L2')], [cell('P2'), null], [null, null]]),
    F.withCapacity(two, 4), photos, F.withCapacity(two, 8));
  assert.deepEqual(ids(shrunk.pages), [['P1', null], ['L1', 'L2']]);
  assert.deepEqual(shrunk.unplaced, ['P2'], 'photos on the cut sides go to unplaced');
  // into a format without two photos a slot: the pair is split, and the fill rule's lookahead lets the landscapes
  // take the landscape slots before the two portraits, which are passed over twice and then cropped
  const single = L.refit(st, landscapeAlbum(2, false), photos, null);
  assert.deepEqual(ids(single.pages), [['L1', 'L2'], ['P1', 'P2']]);
  assert.deepEqual(single.excluded, ['L9']);
  assert.deepEqual(st.pages[0].slots[0].photos, ['P1', 'P2'], 'the input is not changed');
});

test('moveByDate: a photo with a new date moves to it; others stay where they are', () => {
  const photos = index([['L1', 'L', 1], ['L2', 'L', 2], ['L3', 'L', 3], ['L4', 'L', 5]]);
  const fmt = landscapeAlbum(3);
  const st = state([[cell('L1'), cell('L2')], [cell('L3'), cell('L4')], [null, null]]);
  const redated = new Map(photos);
  redated.set('L2', { ...photos.get('L2'), taken: '2024-05-01T10:04:00' }); // now between L3 and L4
  const out = L.moveByDate(st, fmt, redated, ['L2']);
  assert.deepEqual(ids(out.pages), [['L1', null], ['L3', 'L2'], ['L4', null]]);
  assert.deepEqual(out.unplaced, []);
  const untouched = L.moveByDate(st, fmt, redated, ['zz']);
  assert.deepEqual(untouched, st, 'an id that is not placed is ignored');
  assert.notEqual(untouched, st, 'a copy all the same');
});

test('stats: counts, heavy crops and low resolution, with single prints turned to their photo', () => {
  const photos = index([['L1', 'L', 1], ['P1', 'P', 2], ['tiny', 'small', 3], ['T1', 'hd', 4]]);
  const rows = [
    // [format, pages of ids, expected counts]
    [F.preset('prints-10x15', 2), [['L1'], ['P1']], { cropped_heavy: 0, low_res: 0 }],     // each print turned
    [F.preset('pockets-10x15-1v', 2), [['L1'], ['P1']], { cropped_heavy: 1, low_res: 0 }], // a fixed portrait slot
    [F.preset('prints-10x15', 2), [['tiny'], [null]], { cropped_heavy: 0, low_res: 1 }],   // 101.6 dpi
    [F.preset('screen-fullhd-1', 2), [['T1'], [null]], { cropped_heavy: 0, low_res: 1 }],  // 0.67 px per screen px
  ];
  for (const [fmt, pages, want] of rows) {
    const st = state(pages.map((pg) => pg.map((id) => (id ? cell(id) : null))));
    const got = L.stats(st, photos, fmt);
    assert.equal(got.cropped_heavy, want.cropped_heavy, `${fmt.id}: cropped_heavy`);
    assert.equal(got.low_res, want.low_res, `${fmt.id}: low_res`);
  }
  const fmt = landscapeAlbum(3, true);
  const st = state([[cell('L1'), cell('P1', 'tiny')], [{}, null], [null, null]], ['T1'], ['zz', 'yy']);
  assert.deepEqual(L.stats(st, photos, fmt), {
    slots: 6, filled: 2, photos_placed: 3, unplaced: 1, excluded: 2, cropped_heavy: 1, low_res: 1, sides_used: 1,
  });
  assert.deepEqual(L.stats({}, photos, fmt), {
    slots: 0, filled: 0, photos_placed: 0, unplaced: 0, excluded: 0, cropped_heavy: 0, low_res: 0, sides_used: 0,
  });
});

test('geometry: orientation, crop, cell boxes, printed box and effective dpi', () => {
  const rows = [
    [L.photoOrient(100, 105), 'square'], [L.photoOrient(100, 105.01), 'portrait'], [L.photoOrient(null, 5), 'portrait'],
    [L.photoOrient(0, 0), 'square'],
    [L.cropRatio(6000, 4000, 0, 150, 100), 0], [L.cropRatio(6000, 4000, 90, 100, 150), 0],
    [L.cropRatio(4000, 4000, 0, 150, 100), 1 - 1 / 1.5], [L.cropRatio(0, 4000, 0, 150, 100), 0],
    [L.effectiveDpi({ w: 1500, h: 1000 }, 0, { x: 0, y: 0, w: 150, h: 100 }, 1), 254],
    [L.pixelFactor(null, 0, { x: 0, y: 0, w: 150, h: 100 }, 1), 0],
    [L.isLowRes({ w: 0, h: 0 }, 0, { x: 0, y: 0, w: 150, h: 100 }, 1, {}), false],
  ];
  rows.forEach(([got, want], i) => assert.ok(Math.abs(got - want) < 1e-12 || got === want, `row ${i}: ${got} vs ${want}`));
  assert.deepEqual(L.cellBoxes({ x: 0, y: 0, w: 150, h: 100 }, 2),
    [{ x: 0, y: 0, w: 74, h: 100 }, { x: 76, y: 0, w: 74, h: 100 }], 'side by side, 2 mm apart');
  assert.deepEqual(L.cellBoxes({ x: 0, y: 0, w: 100, h: 150 }, 2),
    [{ x: 0, y: 0, w: 100, h: 74 }, { x: 0, y: 76, w: 100, h: 74 }], 'stacked in a portrait slot');
  const book = F.preset('photobook-28x21-1'); // a full-page photo with a 5 mm bleed
  assert.deepEqual(L.printedBox(book, book.slots[0]), { x: -5, y: -5, w: 290, h: 220 });
  const slot = { x: 10, y: 10, w: 100, h: 100 };
  assert.deepEqual(L.printedBox({ kind: 'pockets', bleed_mm: 2 }, slot), { x: 8, y: 8, w: 104, h: 104 });
  assert.equal(L.printedBox({ kind: 'screen', unit: 'px', bleed_mm: 2 }, slot), slot, 'a screen has no bleed');
});
