// Unit tests for app/core/formats.js with synthetic inputs: loading, presets and capacity, validation, custom and
// standard formats, and the Python behaviours the port keeps on purpose (float ids, Python's float() and `$`).
// tests/parity/run.mjs replays the larger tables measured on Python itself (tests/golden/formats.json).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as F from '../app/core/formats.js';

const DATA = JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8'));
F.load(DATA);

const sha8 = (text) => createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 8);
const valueError = (message) => (err) => err instanceof F.ValueError && err.message === message;

test('load: refuses data without the keys the port needs; nothing works before it ran', async () => {
  const fresh = await import('../app/core/formats.js?before-load');
  assert.throws(() => fresh.preset('prints-10x15'), /load\(data\/formats\.json\) has not run/);
  assert.throws(() => fresh.validate({}), /has not run/);
  assert.equal(fresh.isPx({ unit: 'px' }), true, 'helpers that need no data work at once');
  const without = (o, key) => {
    const copy = { ...o };
    delete copy[key];
    return copy;
  };
  const cases = [
    [null, /must be an object/],
    [[], /must be an object/],
    [without(DATA, 'template_defs'), /missing "template_defs"/],
    [without(DATA, 'layout'), /missing "layout"/],
    [{ ...DATA, limits: without(DATA.limits, 'id_pattern') }, /missing "limits.id_pattern"/],
  ];
  for (const [json, want] of cases) assert.throws(() => fresh.load(json), want);
  fresh.load(DATA);
  assert.equal(fresh.data(), DATA);
  assert.equal(fresh.preset('prints-10x15').id, 'prints-10x15');
});

test('preset: a deep copy, resized on request; an unknown id is a KeyError', () => {
  const a = F.preset('pockets-10x15-2h-memo');
  a.slots[0].x = -1;
  a.name.ro = 'changed';
  assert.equal(F.preset('pockets-10x15-2h-memo').slots[0].x, 67, 'the copy is deep');
  assert.equal(F.preset('pockets-10x15-2h-memo').name.ro, DATA.presets[0].name.ro);
  assert.equal(F.preset('pockets-10x15-2h-memo', 30).sides, 16, '30 photos / 2 slots = 15 sides, made even');
  assert.equal(F.preset('pockets-10x15-2h-memo', null).sides, 100, 'null capacity keeps the preset');
  for (const id of ['no-such', 'constructor', '__proto__', 'toString', 5, null]) {
    assert.throws(() => F.preset(id), F.KeyError, `preset(${String(id)})`);
  }
  assert.throws(() => F.standardSize('hasOwnProperty'), F.KeyError);
  assert.equal(F.standardSize('print-10x15').w, 100);
});

test('withCapacity: ceil(n / slots) sides, rounded up to an even number, at most the side limit', () => {
  const two = F.preset('pockets-10x15-2h');      // 2 slots a side
  const five = F.preset('pockets-10x15-2v3h');   // 5 slots a side
  const cases = [
    // [format, n, sides]
    [two, 1, 2], [two, 4, 2], [two, 5, 4], [five, 11, 4], [five, 2500, 500], [two, 999, 500],
  ];
  for (const [fmt, n, sides] of cases) assert.equal(F.withCapacity(fmt, n).sides, sides, `${fmt.id} x ${n}`);
  assert.equal(two.sides, 100, 'the input is not changed');
  assert.throws(() => F.withCapacity(five, 2501),
    valueError('capacity: 2501 photos need 502 sides; this format allows at most 2500 photos'));
  for (const [bad, message] of [[0, 'capacity: must be at least 1'], [2.5, 'capacity: must be a whole number'],
    [true, 'capacity: must be a number'], [null, 'capacity: must be a number'], [NaN, 'capacity: must be a finite number']]) {
    assert.throws(() => F.withCapacity(two, bad), valueError(message), `capacity ${bad}`);
  }
});

test('validate: every preset is already clean, and validates to itself', () => {
  for (const p of DATA.presets) assert.deepEqual(F.validate(F.preset(p.id)), F.preset(p.id), p.id);
});

test('validate: refuses with the desktop message, field first', () => {
  const base = F.preset('pockets-13x18-1v');
  const cases = [
    // [changes, message]
    [{ extra: 1, another: 2 }, 'another: unknown field'],
    [{ id: 'Bad' }, "id: must be lower-case letters, digits and '-' (max 64)"],
    [{ id: 'ok-1\n\n' }, "id: must be lower-case letters, digits and '-' (max 64)"],
    [{ kind: 'scrapbook' }, 'kind: must be one of pockets, photobook, screen'],
    [{ unit: 'px' }, 'unit: a screen album is measured in px, a printed album in mm'],
    [{ page: { w: 145 } }, 'page: must be {w, h}'],
    [{ page: { w: 145, h: 700 } }, 'page.h: must be between 50 and 600'],
    [{ slots: [{ x: 0, y: 0, w: 60, h: 60 }, { x: 59, y: 59, w: 60, h: 60 }] }, 'slots[1]: overlaps slots[0]'],
    [{ slots: [{ x: 100, y: 0, w: 50, h: 50 }] }, 'slots[0]: does not fit inside the page'],
    [{ name: { ro: 'A', de: 'B' } }, 'name.de: unknown language'],
    [{ name: '\u0001\u0085  ' }, 'name: must not be empty'],
    [{ name: 'Fine', sides: 0 }, 'sides: must be between 1 and 500'],
    [{ name: 7, sides: 0 }, "name: must be an object with 'ro' and/or 'en'"], // the name is checked before the sides
    [{ sides: 'abc' }, 'sides: must be a number'],
    [{ sides: 'nan' }, 'sides: must be a finite number'],
    [{ dpi: 72 }, 'dpi: must be between 150 and 600'],
    [{ bleed_mm: null }, 'bleed_mm: must be a number'],
    [{ slot_orient: 'follow_photo' }, "slot_orient: only a pockets album with one slot per side and allow_two off can follow each photo's orientation"],
    [{ standard: { size_id: 'print-10x15' } }, 'standard: must be {size_id, orientation, template, margin, gap}'],
  ];
  for (const [changes, message] of cases) {
    assert.throws(() => F.validate({ ...base, ...changes }), valueError(message), JSON.stringify(changes));
  }
  assert.throws(() => F.validate('format'), valueError('format: must be an object'));
  assert.throws(() => F.validate([base]), valueError('format: must be an object'));
});

test("validate: Python's quirks the desktop accepts are accepted here too", () => {
  const base = F.preset('pockets-13x18-1v');
  // re.match with ^...$: Python's $ also matches before one final newline
  assert.equal(F.validate({ ...base, id: 'ok-1\n' }).id, 'ok-1\n');
  // float() on text: whitespace, '_' between digits and any Unicode decimal digit
  assert.deepEqual(F.validate({ ...base, page: { w: ' 1_45 ', h: '١٩٥' } }).page, { w: 145, h: 195 });
  // the name is cut to 120 code points (an emoji is one), control characters dropped, Python's whitespace stripped
  const long = F.validate({ ...base, name: '　' + '😀'.repeat(130) + '\u0007' }).name.ro;
  assert.equal(Array.from(long).length, 120);
  assert.equal(F.validate({ ...base, name: { en: 'Only en' } }).name.ro, 'Only en');
  // a JS property set to undefined is absent, as if Python never had the key
  const v = F.validate({ ...base, slot_orient: undefined, dpi: undefined });
  assert.equal('slot_orient' in v, false);
  assert.equal(v.dpi, 300);
});

test('custom: the id hashes json.dumps of Python floats (mm) or ints (px), the same geometry the same id', () => {
  const mm = F.custom({ kind: 'pockets', pageW: 100, pageH: 100, rows: 1, cols: 1, slotW: 50, slotH: 50, margin: 0,
    gap: 0, sides: 2 });
  assert.equal(mm.id, 'custom-' + sha8('["pockets", 100.0, 100.0, 1, 1, 50.0, 50.0, 0.0, 0.0, false, 300, 0]'));
  assert.deepEqual(mm.slots, [{ x: 25, y: 25, w: 50, h: 50 }]);
  assert.equal(mm.name.en, 'Custom 100×100 mm — 1 photo per page');
  const same = F.custom({ kind: 'pockets', pageW: 100, pageH: 100, rows: 1, cols: 1, slotW: 50, slotH: 50, margin: 0,
    gap: 0, sides: 40, allowTwo: false, dpi: 300, bleed: 0 });
  assert.equal(same.id, mm.id, 'the sides and the spelled-out defaults do not change the id');

  // whole pixels: the odd leftover pixel goes to the right and bottom edges
  const px = F.custom({ kind: 'screen', pageW: 1921, pageH: 1081, rows: 2, cols: 2, slotW: 952, slotH: 532, margin: 0,
    gap: 8, sides: 2 });
  assert.equal(px.id, 'custom-' + sha8('["screen", 1921, 1081, 2, 2, 952, 532, 0, 8, false, 300, 0]'));
  assert.deepEqual(px.slots.map((s) => [s.x, s.y]), [[4, 4], [964, 4], [4, 544], [964, 544]]);
  assert.equal(px.name.ro, 'Personalizat 1921×1081 px — 4 poze pe pagină');
});

test('custom: refuses a grid that does not fit, and every bad field, with the desktop message', () => {
  const ok = { kind: 'pockets', pageW: 210, pageH: 297, rows: 2, cols: 2, slotW: 95, slotH: 130, margin: 5, gap: 4,
    sides: 2 };
  assert.equal(F.custom(ok).slots.length, 4);
  const cases = [
    [{ cols: 3 }, 'slots: 3 × 95 mm plus gaps and margins is 303 mm, wider than the page (210 mm)'],
    [{ slotH: 150.5 }, 'slots: 2 × 150.5 mm plus gaps and margins is 315 mm, taller than the page (297 mm)'],
    [{ rows: 4, cols: 4 }, 'slots: at most 12 per side (rows × cols = 16)'],
    [{ rows: 1.5 }, 'rows: must be a whole number'],
    [{ kind: 'screen', pageW: 1920.5 }, 'page.w: must be a whole number of pixels'],
    [{ gap: -1 }, 'gap: must be between 0 and 100'],
    [{ allowTwo: 'yes' }, 'allow_two: must be true or false'],
    [{ sides: 501 }, 'sides: must be between 1 and 500'],
    [{ dpi: 100 }, 'dpi: must be between 150 and 600'],
  ];
  for (const [changes, message] of cases) {
    assert.throws(() => F.custom({ ...ok, ...changes }), valueError(message), JSON.stringify(changes));
  }
});

test('fromStandard: defaults filled in, recorded, and the record gives the same format back', () => {
  const fmt = F.fromStandard({ kind: 'photobook', sizeId: 'paper-a4', orientation: null, template: '2-side',
    margin: null, gap: null, capacity: null });
  assert.equal(fmt.id, 'std-' + sha8('["photobook", "paper-a4", 210.0, 297.0, "2-side", 8.0, 4.0, false, 300, 0]'));
  assert.deepEqual(fmt.standard, { size_id: 'paper-a4', orientation: 'portrait', template: '2-side', margin: 8, gap: 4 });
  assert.deepEqual(fmt.slots, [{ x: 8, y: 8, w: 95, h: 281 }, { x: 107, y: 8, w: 95, h: 281 }]);
  assert.equal(fmt.sides, 50, 'the default capacity of 100 photos');
  const s = fmt.standard;
  const again = F.fromStandard({ kind: fmt.kind, sizeId: s.size_id, orientation: s.orientation, template: s.template,
    margin: s.margin, gap: s.gap, capacity: 100 });
  assert.deepEqual(again, fmt);
  const blank = F.fromStandard({ kind: 'photobook', sizeId: 'paper-a4', orientation: '', template: '2-side' });
  assert.equal(blank.id, fmt.id, '"" and a missing key both mean None');

  const square = F.fromStandard({ kind: 'pockets', sizeId: 'square-20', orientation: 'portrait', template: '4-grid',
    margin: null, gap: null, capacity: 50 });
  assert.equal(square.standard.orientation, null, 'a square page has no orientation');
  assert.equal(square.name.en, 'Album of prints · 20×20 cm — 4 photos (2×2)');
  assert.equal(square.sides, 14);

  const screen = F.fromStandard({ kind: 'screen', sizeId: 'screen-hd', orientation: 'portrait', template: '1',
    margin: null, gap: null, capacity: 10 });
  assert.deepEqual(screen.page, { w: 720, h: 1280 }, 'turned to portrait');
  assert.equal(screen.name.ro, 'Album digital · HD 720×1280 — O poză');
  assert.deepEqual(screen.standard, { size_id: 'screen-hd', orientation: 'portrait', template: '1', margin: 0, gap: 8 });
});

test('fromStandard: refuses with the desktop message', () => {
  const ok = { kind: 'pockets', sizeId: 'print-9x13', orientation: null, template: '9-grid', margin: 0, gap: 0,
    capacity: null };
  const cases = [
    [{ sizeId: 'print-1x1' }, 'size_id: unknown standard size'],
    [{ sizeId: 'constructor' }, 'size_id: unknown standard size'],
    [{ kind: 'screen' }, 'size_id: print-9x13 is not a size for a screen album'],
    [{ orientation: 'diagonal' }, "orientation: must be 'portrait' or 'landscape'"],
    [{ template: '13-grid' }, 'template: unknown page template'],
    [{ margin: 60 }, 'margin: 60 mm on every edge leaves no room for a photo on 90×130 mm'],
    [{ gap: 30 }, 'gap: with a 30 mm gap the photos of template 9-grid would be smaller than 20 mm on 90×130 mm'],
    [{ margin: 20 }, 'margin: with a 20 mm margin the photos of template 9-grid would be smaller than 20 mm on 90×130 mm'],
    [{ capacity: 0 }, 'capacity: must be at least 1'],
    [{ dpi: 700 }, 'dpi: must be between 150 and 600'],
  ];
  for (const [changes, message] of cases) {
    assert.throws(() => F.fromStandard({ ...ok, ...changes }), valueError(message), JSON.stringify(changes));
  }
});

test('slotForPhoto: a print that follows its photo is turned to it; anything else keeps the slot', () => {
  const prints = F.preset('prints-10x15');   // one 100x150 slot, slot_orient follow_photo
  const fixed = F.preset('pockets-10x15-1v');
  const slot = prints.slots[0];
  const turned = { x: 5, y: 30, w: 150, h: 100 };
  const cases = [
    // [format, photo w, photo h, expected]
    [prints, 6000, 4000, turned], [prints, 4000, 6000, slot], [prints, 3000, 3000, slot],
    [prints, 0, 0, slot], [prints, null, 100, slot], [prints, 104, 100, slot], [fixed, 6000, 4000, fixed.slots[0]],
  ];
  for (const [fmt, w, h, want] of cases) assert.deepEqual(F.slotForPhoto(fmt, fmt.slots[0], w, h), want, `${fmt.id} ${w}x${h}`);
});

test('small helpers: orientation, unit, capacity and display names', () => {
  const rows = [
    [F.slotOrient({ w: 100, h: 105 }), 'square'], [F.slotOrient({ w: 100, h: 105.01 }), 'portrait'],
    [F.slotOrient({ w: 105.01, h: 100 }), 'landscape'],
    [F.isPx({ kind: 'screen' }), true], [F.isPx({ unit: 'px' }), true], [F.isPx({}), false],
    [F.followsPhoto(F.preset('prints-9x13')), true], [F.followsPhoto({ slot_orient: 'fixed' }), false],
    [F.capacity(F.preset('pockets-10x15-2v3h')), 500],
    [F.displayName({ id: 'x', name: { ro: 'R', en: 'E' } }, 'ro'), 'R'],
    [F.displayName({ id: 'x', name: { ro: '', en: 'E' } }, 'ro'), 'E'],
    [F.displayName({ id: 'x', name: { ro: 'R' } }, 'de'), 'R'],
    [F.displayName({ id: 'x', name: 'Plain' }, 'en'), 'Plain'],
    [F.displayName({ id: 7, name: 5 }, 'en'), '7'],
    [F.displayName({}, 'en'), ''],
  ];
  rows.forEach(([got, want], i) => assert.equal(got, want, `row ${i}`));
});
