// Unit tests for app/core/exif.js. The fixtures in tests/fixtures/exif are written by tools/gen_exif_fixtures.py with
// the values Pillow and pillow-heif read from them; the synthetic JPEGs built below cover the rest of Pillow's
// reading rules (their expected values were read with Pillow 13.0 from these same bytes). dates.js turns the result
// into the desktop's taken date and camera info, so those are checked here too.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { TAGS, readMeta, sniffType } from '../app/core/exif.js';
import { exifInfo, takenFromExif } from '../app/core/dates.js';

const FIX = new URL('fixtures/exif/', import.meta.url);
const KB256 = 256 * 1024;
const latin1 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const hex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const text = (v) => (v instanceof Uint8Array ? `bytes:${String.fromCharCode(...v)}` : v);

/** A Blob that records every slice read from it. */
function counted(data) {
  const blob = new Blob([data]);
  const reads = [];
  return { reads, size: blob.size, slice: (a, b) => { reads.push([a, b]); return blob.slice(a, b); } };
}

const expected = existsSync(new URL('expected.json', FIX))
  ? JSON.parse(readFileSync(new URL('expected.json', FIX), 'utf8'))
  : null;
const noFixtures = expected ? false : 'no tests/fixtures/exif: run python tools/gen_exif_fixtures.py';

// ---------------------------------------------------------------- the fixtures

test('every fixture reads as Pillow / pillow-heif read it, and dates.js gives the desktop\'s date', { skip: noFixtures }, async () => {
  for (const f of expected.fixtures) {
    const data = readFileSync(new URL(f.file, FIX));
    const m = await readMeta(new Blob([data]));
    const got = {
      kind: m.kind, stored: m.stored, upright: m.width === null ? null : [m.width, m.height],
      orientation: m.orientation, irot: m.irot, clap: m.clap,
      exif: { dates: m.dates.map(text), make: text(m.make), model: text(m.model), gps: m.gps, offsetTime: text(m.offsetTime) },
      tiff_offset: m.tiffOffset, taken: takenFromExif(m, expected.today), info: exifInfo(m),
    };
    const want = {
      kind: f.kind, stored: f.stored, upright: f.upright, orientation: f.orientation, irot: f.irot, clap: f.clap,
      exif: f.exif, tiff_offset: f.tiff_offset, taken: f.taken, info: f.info,
    };
    assert.deepEqual(got, want, `${f.file}: ${f.note}`);
    assert.equal(m.reads, f.beyond_256k ? 2 : 1, `${f.file}: slices read`);
    assert.equal(m.error, null, `${f.file}: error`);
    assert.equal(m.mime, f.kind === 'jpeg' ? 'image/jpeg' : 'image/heic', f.file);
    // HEVC-coded HEIC: what Chrome and the Android WebView cannot decode, so the import shows a placeholder
    assert.equal(m.codec, f.kind === 'jpeg' ? 'jpeg' : 'hevc', f.file);
  }
});

test('reads at most 256 KB, plus one ranged slice only where the EXIF lies further on', { skip: noFixtures }, async () => {
  for (const f of expected.fixtures) {
    const src = counted(readFileSync(new URL(f.file, FIX)));
    await readMeta(src);
    assert.deepEqual(src.reads[0], [0, Math.min(KB256, src.size)], f.file);
    assert.equal(src.reads.length, f.beyond_256k ? 2 : 1, f.file);
    if (f.beyond_256k) {
      const [a, b] = src.reads[1];
      assert.ok(a >= KB256 - 65536 && a <= f.tiff_offset && b - a <= KB256, `${f.file}: slice [${a}, ${b})`);
    }
  }
});

test('with a small first read, the one ranged slice is all it spends', { skip: noFixtures }, async () => {
  const data = readFileSync(new URL('le-full.jpg', FIX)); // EXIF APP1 right after SOI, the frame header after it
  const whole = await readMeta(new Blob([data]), { headBytes: 64, sliceBytes: 4096 });
  assert.deepEqual([whole.reads, whole.width, whole.height, whole.dates[0]], [2, 30, 40, '2024:07:14 10:22:31']);
  // a slice too short to reach the frame header: the EXIF is read, the size stays unknown, no third read
  const src = counted(data);
  const part = await readMeta(src, { headBytes: 64, sliceBytes: 64 });
  assert.equal(src.reads.length, 2);
  assert.deepEqual([part.dates[0], part.orientation, part.width, part.stored], ['2024:07:14 10:22:31', 6, null, null]);
  // heic-o6.heic: ftyp, meta [28, 484), mdat with the Exif item at 521. A head holding meta: the slice fetches the Exif.
  const heicBytes = readFileSync(new URL('heic-o6.heic', FIX));
  const heic = await readMeta(new Blob([heicBytes]), { headBytes: 500, sliceBytes: 64 });
  assert.deepEqual([heic.reads, heic.width, heic.height, heic.dates[0]], [2, 48, 64, '2023:06:01 12:00:00']);
  // a head that cuts meta: the slice goes to meta (the size is read), the Exif item is out of reach
  const cut = await readMeta(new Blob([heicBytes]), { headBytes: 300, sliceBytes: 64 });
  assert.deepEqual([cut.reads, cut.width, cut.height, cut.dates[0]], [2, 48, 64, null]);
});

test('a HEIC Exif item with a bogus header offset falls back as pillow-heif does', { skip: noFixtures }, async () => {
  const f = expected.fixtures.find((x) => x.file === 'heic-o1.heic');
  const data = Uint8Array.from(readFileSync(new URL(f.file, FIX)));
  put(data, f.tiff_offset - 10, 0xfffffff0, 4, false); // the item starts with the offset field, then "Exif\0\0"
  const m = await readMeta(new Blob([data]));
  // pillow-heif reads this file with the same values as the intact one
  assert.deepEqual([m.dates, m.make, m.gps, m.tiffOffset], [f.exif.dates, f.exif.make, true, f.tiff_offset]);
});

test('damaged, cut or flipped bytes never throw: they give fewer values', { skip: noFixtures }, async () => {
  let seed = 20261223;
  const rand = () => { // mulberry32: the same damage on every run
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (const f of expected.fixtures) {
    const data = readFileSync(new URL(f.file, FIX));
    const variants = [];
    for (let k = 1; k <= 24; k++) variants.push(data.subarray(0, Math.floor((data.length * k) / 25)));
    for (let k = 0; k < 24; k++) {
      const copy = Uint8Array.from(data);
      for (let n = 0; n < 1 + k % 4; n++) copy[Math.floor(rand() * Math.min(copy.length, 2048))] = Math.floor(rand() * 256);
      variants.push(copy);
    }
    for (const v of variants) {
      const m = await readMeta(new Blob([v]));
      assert.ok(['jpeg', 'heic', 'other'].includes(m.kind), f.file);
      assert.equal(m.dates.length, 4, f.file);
      assert.ok(m.reads <= 2, f.file);
    }
  }
});

// ---------------------------------------------------------------- Pillow's reading rules, on synthetic EXIF

function put(out, at, v, n, le) {
  for (let i = 0; i < n; i++) out[at + (le ? i : n - 1 - i)] = Math.floor(v / 2 ** (8 * i)) & 0xff;
}
const UNIT = { 1: 1, 2: 1, 3: 2, 4: 4, 7: 1, 99: 1 };
const ascii = (tag, s) => ({ tag, type: 2, bytes: latin1(`${s}\0`) });
const short = (tag, ...v) => ({ tag, type: 3, shorts: v });

/**
 * A TIFF block: IFD0 at 8, then the Exif and GPS IFDs (their pointers added to IFD0), then the values longer than 4
 * bytes. An entry is {tag, type, bytes | shorts | at (a value offset to write as is), count?}.
 */
function tiff({ le = true, magic = null, ifd0 = [], exif = null, gps = null }) {
  const lists = [[...ifd0]];
  if (exif) lists[0].push({ tag: TAGS.exifIfd, type: 4, count: 1, ptr: lists.push(exif) - 1 });
  if (gps) lists[0].push({ tag: TAGS.gpsIfd, type: 4, count: 1, ptr: lists.push(gps) - 1 });
  const value = (e) => {
    if (e.bytes) return e.bytes;
    if (!e.shorts) return null;
    const b = new Uint8Array(2 * e.shorts.length);
    e.shorts.forEach((v, i) => put(b, 2 * i, v, 2, le));
    return b;
  };
  const offs = [];
  let at = 8;
  for (const l of lists) {
    offs.push(at);
    at += 6 + 12 * l.length;
  }
  const size = lists.flat().reduce((n, e) => n + (value(e)?.length > 4 ? value(e).length : 0), at);
  const out = new Uint8Array(size);
  out.set(latin1(le ? 'II' : 'MM'));
  out.set(latin1(magic || (le ? '*\0' : '\0*')), 2);
  put(out, 4, 8, 4, le);
  let data = at;
  lists.forEach((l, k) => {
    let p = offs[k];
    put(out, p, l.length, 2, le);
    p += 2;
    for (const e of l) {
      const b = value(e);
      put(out, p, e.tag, 2, le);
      put(out, p + 2, e.type, 2, le);
      put(out, p + 4, e.count ?? (b ? b.length / UNIT[e.type] : 1), 4, le);
      if (e.ptr !== undefined) put(out, p + 8, offs[e.ptr], 4, le);
      else if (e.at !== undefined) put(out, p + 8, e.at, 4, le);
      else if (b.length > 4) {
        out.set(b, data);
        put(out, p + 8, data, 4, le);
        data += b.length;
      } else out.set(b, p + 8);
      p += 12;
    }
  });
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
const EXIF = latin1('Exif\0\0');
function segment(marker, body) {
  const s = new Uint8Array(4 + body.length);
  s.set([0xff, marker]);
  put(s, 2, body.length + 2, 2, false);
  s.set(body, 4);
  return s;
}
/** no-exif.jpg (a 40x30 JPEG) with the given APP1 bodies right after SOI. */
function jpeg(...app1) {
  const base = readFileSync(new URL('no-exif.jpg', FIX));
  return concat(base.subarray(0, 2), ...app1.map((b) => segment(0xe1, b)), base.subarray(2));
}

test('EXIF read by Pillow\'s rules: joined APP1s, damaged IFDs, value types, one-value tags', { skip: noFixtures }, async () => {
  const none = [null, null, null, null];
  const cases = [ // name, JPEG bytes, expected {dates, make, model, gps, orientation, upright}
    ['two EXIF APP1s are joined: a value offset may point into the second',
      jpeg(concat(EXIF, tiff({ ifd0: [{ tag: TAGS.dateTime, type: 2, count: 20, at: 26 }] })),
        concat(EXIF, latin1('2021:03:04 05:06:07\0'))),
      { dates: [null, null, null, '2021:03:04 05:06:07'], upright: [40, 30] }],
    ['an Orientation stored with two values keeps the first',
      jpeg(concat(EXIF, tiff({ ifd0: [short(TAGS.orientation, 6, 1)] }))), { orientation: 6, upright: [30, 40] }],
    ['an Orientation stored as BYTE is no orientation',
      jpeg(concat(EXIF, tiff({ ifd0: [{ tag: TAGS.orientation, type: 1, bytes: Uint8Array.of(6) }] }))),
      { orientation: null, upright: [40, 30] }],
    ['an UNDEFINED-typed date comes back as bytes',
      jpeg(concat(EXIF, tiff({ ifd0: [ascii(TAGS.make, 'Canon')],
        exif: [{ tag: TAGS.dateTimeOriginal, type: 7, bytes: latin1('2019:05:06 07:08:09\0') }] }))),
      { dates: ['bytes:2019:05:06 07:08:09\0', null, null, null], make: 'Canon', taken: [2019, 5, 6, 7, 8, 9] }],
    ['a number where text belongs is no value',
      jpeg(concat(EXIF, tiff({ ifd0: [short(TAGS.make, 7), ascii(TAGS.model, 'X')] }))),
      { make: null, model: 'X', info: { raw: null, camera: 'X', make: '', phone: false } }],
    ['a value outside the block ends IFD0 there: the tags before it are kept',
      jpeg(concat(EXIF, tiff({ le: false, ifd0: [ascii(TAGS.make, 'Canon'), { tag: TAGS.model, type: 2, count: 30, at: 5000 },
        ascii(TAGS.dateTime, '2015:01:01 00:00:00')] }))),
      { dates: none, make: 'Canon', model: null }],
    ['an entry of an unknown type is skipped, the next one read',
      jpeg(concat(EXIF, tiff({ ifd0: [{ tag: TAGS.make, type: 99, bytes: latin1('ABCDEFGH') },
        ascii(TAGS.dateTime, '2016:02:03 04:05:06')] }))),
      { dates: [null, null, null, '2016:02:03 04:05:06'], make: null }],
    ['an empty GPS IFD is no GPS', jpeg(concat(EXIF, tiff({ ifd0: [ascii(TAGS.make, 'Apple')], gps: [] }))), { gps: false }],
    ['a GPS IFD with only unknown types is no GPS',
      jpeg(concat(EXIF, tiff({ ifd0: [ascii(TAGS.make, 'Apple')], gps: [{ tag: 1, type: 99, bytes: latin1('N\0') }] }))),
      { gps: false }],
    ['a GPS IFD with one entry is GPS',
      jpeg(concat(EXIF, tiff({ ifd0: [ascii(TAGS.make, 'Apple')], gps: [{ tag: 0, type: 1, bytes: Uint8Array.of(2, 3, 0, 0) }] }))),
      { gps: true, info: { raw: null, camera: 'Apple', make: '', phone: true } }],
    ['"MM*\\0" (the magic byte-swapped) is still read big-endian',
      jpeg(concat(EXIF, tiff({ le: false, magic: '*\0', ifd0: [ascii(TAGS.dateTime, '2017:03:04 05:06:07'), short(TAGS.orientation, 8)] }))),
      { dates: [null, null, null, '2017:03:04 05:06:07'], orientation: 8, upright: [30, 40] }],
    ['one trailing NUL is dropped, a second one kept',
      jpeg(concat(EXIF, tiff({ ifd0: [ascii(TAGS.dateTime, '2020:01:02 03:04:05\0')] }))),
      { dates: [null, null, null, '2020:01:02 03:04:05\0'], taken: [2020, 1, 2, 3, 4, 5] }],
    ['repeated "Exif\\0\\0" headers are dropped',
      jpeg(concat(EXIF, EXIF, tiff({ ifd0: [ascii(TAGS.dateTime, '2018:01:01 00:00:00')] }))),
      { dates: [null, null, null, '2018:01:01 00:00:00'], tiffOffset: 18 }],
    ['an APP1 that is not EXIF, and a TIFF header that is not TIFF, give nothing',
      jpeg(latin1('http://ns.adobe.com/xap/1.0/\0<x/>'), concat(EXIF, latin1('XX*\0\x08\0\0\0'))),
      { dates: none, make: null, orientation: null, upright: [40, 30] }],
  ];
  for (const [name, data, want] of cases) {
    const m = await readMeta(new Blob([data]));
    const got = {
      dates: m.dates.map(text), make: text(m.make), model: text(m.model), gps: m.gps, orientation: m.orientation,
      upright: [m.width, m.height], taken: takenFromExif(m, [2026, 6, 15]), info: exifInfo(m), tiffOffset: m.tiffOffset,
    };
    for (const [k, v] of Object.entries(want)) assert.deepEqual(got[k], v, `${name}: ${k}`);
  }
});

// ---------------------------------------------------------------- what the file is

test('sniffType and the sizes of the other formats', async () => {
  const ftyp = (major, ...compat) => {
    const b = new Uint8Array(16 + 4 * compat.length);
    put(b, 0, b.length, 4, false);
    b.set(latin1(`ftyp${major}\0\0\0\0${compat.join('')}`), 4);
    return b;
  };
  const cases = [ // bytes, kind, mime, size (bytes taken from files Pillow wrote, 37x21)
    [hex('ffd8ffe000104a464946'), 'jpeg', 'image/jpeg', null],
    [ftyp('heic', 'mif1', 'heic'), 'heic', 'image/heic', null],
    [ftyp('mif1', 'mif1', 'heic'), 'heic', 'image/heic', null],
    [ftyp('mif1', 'mif1', 'miaf'), 'heic', 'image/heif', null],
    [ftyp('avif', 'mif1', 'avif', 'miaf'), 'heic', 'image/avif', null],
    [ftyp('isom', 'isom', 'mp41'), 'other', null, null], // a video, not a photo
    [hex('89504e470d0a1a0a0000000d494844520000002500000015'), 'other', 'image/png', [37, 21]],
    [hex('47494638376125001500'), 'other', 'image/gif', [37, 21]],
    [hex('5249464634000000574542505650382028000000f002009d012a25001500'), 'other', 'image/webp', [37, 21]],
    [hex('5249464620000000574542505650384c140000002f240005000750815408'), 'other', 'image/webp', [37, 21]],
    [hex('524946467400000057454250565038580a00000018000000240000140000'), 'other', 'image/webp', [37, 21]],
    [latin1('II*\0\x08\0\0\0'), 'other', 'image/tiff', null],
    [latin1('not a photo at all'), 'other', null, null],
    [new Uint8Array(0), 'other', null, null],
  ];
  for (const [b, kind, mime, size] of cases) {
    assert.deepEqual(sniffType(b), { kind, mime }, mime || kind);
    const m = await readMeta(new Blob([b]));
    assert.deepEqual([m.kind, m.mime, m.stored, m.dates], [kind, mime, size, [null, null, null, null]], mime || kind);
  }
});

test('a HEIF with only an ftyp, or a meta box past the end, has no values and no error thrown', async () => {
  const b = new Uint8Array(40);
  b.set([0, 0, 0, 16], 0);
  b.set(latin1('ftypheic\0\0\0\0'), 4);
  b.set([0, 0, 0, 200], 16); // a meta box that claims more bytes than the file has
  b.set(latin1('meta'), 20);
  const m = await readMeta(new Blob([b]));
  assert.deepEqual([m.kind, m.mime, m.width, m.codec, m.dates[0]], ['heic', 'image/heic', null, null, null]);
});

test('a failing read of the file rejects instead of passing for a photo without EXIF', async () => {
  const broken = { size: 1000, slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) };
  await assert.rejects(readMeta(broken), /NotReadableError/);
});

test('the EXIF tag numbers are dates.py\'s (data/formats.json dates.tags)', () => {
  const data = JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')).dates.tags;
  assert.deepEqual(
    [TAGS.exifIfd, TAGS.gpsIfd, TAGS.dateTimeOriginal, TAGS.dateTimeDigitized, TAGS.offsetTimeOriginal, TAGS.dateTime, TAGS.make, TAGS.model],
    [data.exif_ifd, data.gps_ifd, data.datetime_original, data.datetime_digitized, data.offset_time_original, data.datetime, data.make, data.model],
  );
});
