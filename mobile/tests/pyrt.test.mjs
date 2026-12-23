// Unit tests for app/core/pyrt.js: the Python behaviours the ports depend on, with hand-picked synthetic cases.
// tests/parity/run.mjs replays the larger tables measured on Python itself (tests/golden/pyrt.json).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as py from '../app/core/pyrt.js';
import { sha1Hex } from '../app/core/sha1.js';

const same = (got, want, msg) => assert.ok(Object.is(got, want) || got === want, `${msg}: got ${got}, want ${want}`);

test('pyRound: ties to even, on the exact binary value', () => {
  const cases = [
    // [v, ndigits, Python's result]
    [0.5, undefined, 0], [1.5, undefined, 2], [2.5, undefined, 2], [-0.5, undefined, 0], [-1.5, undefined, -2],
    [3.4999999999999996, undefined, 3], [4503599627370495.5, undefined, 4503599627370496],
    [0.125, 2, 0.12], [0.375, 2, 0.38], [2.675, 2, 2.67], [1.0005, 3, 1.0], [0.285, 2, 0.28], [1.005, 2, 1.0],
    [155, -1, 160], [145, -1, 140], [1234.5678, -2, 1200], [-0.0001, 3, -0], [0.1 + 0.2, 3, 0.3],
    [5e-324, 3, 0], [1.7976931348623157e308, 2, 1.7976931348623157e308], [0, 3, 0], [-2.5, 0, -2],
  ];
  for (const [v, nd, want] of cases) same(py.pyRound(v, nd), want, `round(${v}, ${nd})`);
  same(py.pyRound(-0.4), 0, 'round(-0.4) is int 0, never -0');
});

test('pyRound: errors where Python raises', () => {
  assert.throws(() => py.pyRound(NaN), RangeError);
  assert.throws(() => py.pyRound(Infinity), RangeError);
  assert.throws(() => py.pyRound(1.5, 1.5), TypeError);
  assert.throws(() => py.pyRound('1.5'), TypeError);
  same(py.pyRound(NaN, 2), NaN, 'round(nan, 2) is nan');
});

test('pyFloorHalf, pyMod, pyFloorDiv', () => {
  for (const [v, want] of [[0.5, 1], [1.5, 2], [-0.5, 0], [-1.5, -1], [1181.5, 1182], [2.4999, 2]]) {
    same(py.pyFloorHalf(v), want, `floor(${v} + 0.5)`);
  }
  for (const [a, b, want] of [[-90, 360, 270], [450, 360, 90], [7, -3, -2], [-7, -3, -1], [0, 5, 0], [-0.5, 2, 1.5]]) {
    same(py.pyMod(a, b), want, `${a} % ${b}`);
  }
  for (const [a, b, want] of [[-7, 2, -4], [7, 2, 3], [-1, 3, -1], [1281, 2, 640]]) same(py.pyFloorDiv(a, b), want, `${a} // ${b}`);
  assert.throws(() => py.pyMod(1, 0), RangeError);
  assert.throws(() => py.pyFloorDiv(1, 0), RangeError);
});

test('pyFloatRepr and pyFormatG print numbers as Python does', () => {
  const reprs = [[150, '150.0'], [0.1, '0.1'], [1e-5, '1e-05'], [1.5e16, '1.5e+16'], [1e16, '1e+16'], [1e15, '1000000000000000.0'],
    [0.0001, '0.0001'], [1.5e-7, '1.5e-07'], [1e22, '1e+22'], [-0, '-0.0'], [Infinity, 'inf'], [NaN, 'nan'], [-2.5, '-2.5']];
  for (const [v, want] of reprs) assert.equal(py.pyFloatRepr(v), want, `repr(${v})`);
  const gs = [[225, '225'], [22.5, '22.5'], [123456.5, '123456'], [999999.5, '1e+06'], [1e6, '1e+06'], [1234567, '1.23457e+06'],
    [0.0001, '0.0001'], [0.00001234, '1.234e-05'], [-0, '-0'], [0, '0'], [209.99999999999997, '210'], [2 / 3, '0.666667'],
    [1280, '1280'], [600.0001, '600'], [Infinity, 'inf']];
  for (const [v, want] of gs) assert.equal(py.pyFormatG(v), want, `format(${v}, 'g')`);
  assert.throws(() => py.pyFormatG('5'), TypeError);
});

test('pyJsonDumps reproduces formats._digest ids', () => {
  const params = ['pockets', 'print-10x15', py.pyFloat(100), py.pyFloat(150), '1', py.pyFloat(0), py.pyFloat(0), false, 300, 0];
  const text = py.pyJsonDumps(params);
  assert.equal(text, '["pockets", "print-10x15", 100.0, 150.0, "1", 0.0, 0.0, false, 300, 0]');
  assert.equal('std-' + sha1Hex(text).slice(0, 8), 'std-391860a2'); // formats.from_standard('pockets', 'print-10x15', ...)
  const cases = [
    [{ a: [1, 2.5], b: null, 'ț': 'ă"\\\n' }, '{"a": [1, 2.5], "b": null, "\\u021b": "\\u0103\\"\\\\\\n"}'],
    [new Map([['k', true]]), '{"k": true}'], [[], '[]'], [{}, '{}'], ['😀\x7f', '"\\ud83d\\ude00\\u007f"'],
    [[NaN, -Infinity, 10n ** 30n], '[NaN, -Infinity, 1000000000000000000000000000000]'], [1e21, '1000000000000000000000'],
  ];
  for (const [v, want] of cases) assert.equal(py.pyJsonDumps(v), want);
  assert.throws(() => py.pyJsonDumps(undefined), TypeError);
  assert.throws(() => py.pyJsonDumps({ f() {} }), TypeError);
});

test('strings compare by code point; tuples element by element', () => {
  assert.equal(py.cmpStr('！', '😀'), -1); // JS's < says the opposite (UTF-16 units)
  assert.equal(py.cmpStr('😀', ''), 1);
  assert.equal(py.cmpStr('ab', 'abc'), -1);
  assert.equal(py.cmpStr('b', 'b'), 0);
  assert.equal(py.pyCompare([1, 'a'], [1, 'b']), -1);
  assert.equal(py.pyCompare([2n, 'z'], [10, 'a']), -1);
  assert.equal(py.pyCompare([1, 2], [1, 2, 0]), -1);
  assert.throws(() => py.pyCompare('a', 1), TypeError);
  assert.throws(() => py.pyCompare(null, 1), TypeError);
  assert.deepEqual(py.pySorted([3, 1, 2], (x) => -x), [3, 2, 1]);
});

test('natKey: natural order, case folded (ß is ss), Unicode digits, exact text last', () => {
  const sorted = (names) => py.pySorted(names, py.natKey);
  assert.deepEqual(sorted(['IMG_10.jpg', 'IMG_2.jpg', 'img_1.jpg']), ['img_1.jpg', 'IMG_2.jpg', 'IMG_10.jpg']);
  assert.deepEqual(sorted(['STRASSE 10', 'Straße 2', 'strasse 3']), ['Straße 2', 'strasse 3', 'STRASSE 10']);
  assert.deepEqual(sorted(['a10', 'a٣', 'a2']), ['a2', 'a٣', 'a10']);
  assert.deepEqual(sorted(['IMG_2', 'IMG_02', 'img_2']), ['IMG_02', 'IMG_2', 'img_2']);
  assert.deepEqual(sorted(['123456789012345678901234567891', '123456789012345678901234567890']),
    ['123456789012345678901234567890', '123456789012345678901234567891']);
  assert.deepEqual(py.natKey(''), [[''], '']);
  assert.deepEqual(py.natKey(null), [[''], '']);
  assert.equal(py.natCompare('2024', '2024 Vara'), -1);
});

test('casefold, fold and foldMapped', () => {
  for (const [s, want] of [['Straße', 'strasse'], ['ΣΑΣ', 'σασ'], ['ﬁle', 'file'], ['ſ', 's'], ['µm', 'μm'], ['ẞ', 'ss'], ['ABC', 'abc']]) {
    assert.equal(py.casefold(s), want, `casefold(${s})`);
  }
  assert.equal(py.fold('Vară'.normalize('NFD')), 'vara');
  assert.equal(py.fold('ȘȚĂÎÂ'), 'staia');
  assert.equal(py.fold('ΟΔΟΣ'), 'οδος'); // final sigma, as Python's str.lower()
  assert.equal(py.fold('²'), '2');
  const m = py.foldMapped('Ăa😀b');
  assert.equal(m.text, 'aa😀b');
  assert.deepEqual(m.where, [0, 1, 2, 2, 4]); // UTF-16 index of each folded unit's source character
  assert.match(py.UNICODE_VERSION, /^\d+\.\d+\.\d+$/);
});

test('Unicode digits, whitespace and code-point slicing', () => {
  assert.equal(py.pyInt('٢٠٢٤'), 2024);
  assert.equal(py.pyInt('２０２４'), 2024);
  assert.equal(py.pyIntBig('007'), 7n);
  assert.equal(py.digitValue('𝟙'), 1);
  assert.equal(py.digitValue('x'), -1);
  assert.throws(() => py.pyInt('12a'), RangeError);
  assert.throws(() => py.pyInt(''), RangeError);
  assert.equal(py.pyStrip('\x85x\x85'), 'x');
  assert.equal(py.pyStrip('﻿x﻿'), '﻿x﻿'); // not whitespace to Python, unlike String.trim
  assert.equal(py.pyStrip('..a..', '.'), 'a');
  assert.deepEqual(py.pySplit(' a\x85b　c '), ['a', 'b', 'c']);
  assert.ok(py.pyIsSpace('\x1c'));
  assert.ok(!py.pyIsSpace('﻿'));
  assert.ok(!py.pyIsSpace(''));
  assert.equal(py.pySlice('a😀bc', 0, 2), 'a😀');
  assert.equal(py.pySlice('😀😀😀', -1), '😀');
  assert.equal(py.pyLen('a😀'), 2);
  assert.ok(new RegExp(`^${py.RE_DIGIT}+$`, 'u').test('٢٠'));
  assert.ok(new RegExp(`^${py.RE_WORD}+$`, 'u').test('ăb_1'));
  assert.ok(!new RegExp(`^${py.RE_WORD}$`, 'u').test('́'));
  assert.ok(new RegExp(`^${py.RE_SPACE}$`, 'u').test('\x85'));
});

test('dates as tuples: datetime(), ordinals, isoformat', () => {
  assert.deepEqual(py.dateTime(2024, 2, 29), [2024, 2, 29, 0, 0, 0]);
  for (const bad of [[2023, 2, 29], [2024, 6, 31], [2024, 1, 1, 24], [0, 1, 1], [2024, 13, 1], [2024, 1, 1.5]]) {
    assert.equal(py.dateTime(...bad), null, `datetime(${bad})`);
  }
  assert.equal(py.daysInMonth(1900, 2), 28);
  assert.equal(py.daysInMonth(2000, 2), 29);
  assert.equal(py.toOrdinal([1, 1, 1]), 1);
  assert.equal(py.toOrdinal([1970, 1, 1]), 719163);
  for (const d of [[1, 1, 1], [2000, 2, 29], [2024, 12, 31], [9999, 12, 31], [1900, 3, 1]]) {
    assert.deepEqual(py.fromOrdinal(py.toOrdinal(d)), d);
  }
  assert.deepEqual(py.addDays([2024, 2, 28], 1), [2024, 2, 29]);
  assert.deepEqual(py.addDays([2024, 12, 31, 12, 0, 0], 1), [2025, 1, 1, 12, 0, 0]);
  assert.equal(py.isoDateTime([2024, 7, 14, 10, 22, 31]), '2024-07-14T10:22:31');
  assert.equal(py.isoDateTime([999, 1, 2]), '0999-01-02');
  assert.equal(py.isoDateTime(null), null);
  assert.deepEqual(py.parseIso('2024-07-14T10:22:31'), [2024, 7, 14, 10, 22, 31]);
  assert.deepEqual(py.parseIso('2024-07-14 10:22'), [2024, 7, 14, 10, 22, 0]);
  assert.deepEqual(py.parseIso('2024-07-14T10:22:31.123456'), [2024, 7, 14, 10, 22, 31]);
  for (const bad of ['2024-02-30', '2024-7-14', 'x', '', null, 5]) assert.equal(py.parseIso(bad), null);
});
