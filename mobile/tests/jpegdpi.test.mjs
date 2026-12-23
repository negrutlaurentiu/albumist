// export/jpegdpi.js: the print dpi written into canvas JPEGs. Each case assembles a synthetic JPEG the way a browser
// writes one (Chrome: JFIF "aspect only"; Safari: JFIF 72 dpi + Exif; none at all), patches it, and reads it back,
// with our reader and, when Python with Pillow is installed (CI), with Pillow: the dpi the desktop export writes.
//
//   node --test mobile/tests/jpegdpi.test.mjs        (PYTHON=/path/to/python to pick the interpreter)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { setJpegDpi, patchJpegDpi, readJpegDpi, jpegSegments, jfifSegment } from '../app/export/jpegdpi.js';

// A 16 x 8 baseline JPEG after its SOI, without any APP segment (Pillow, quality 50, synthetic colours).
const BODY = Buffer.from(
  '/9sAQwAQCwwODAoQDg0OEhEQExgoGhgWFhgxIyUdKDozPTw5Mzg3QEhcTkBEV0U3OFBtUVdfYmdoZz5NcXlwZHhcZWdj/9sAQwEREhIYFRgvGhovY0I4QmNj'
  + 'Y2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2Nj/8AAEQgACAAQAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAAB'
  + 'AgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNE'
  + 'RUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn'
  + '6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRC'
  + 'kaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWm'
  + 'p6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/aAAwDAQACEQMRAD8AyadRRXZmv2Pn+h0ZN9v5fqf/2Q==',
  'base64');
const SOI = [0xff, 0xd8];

function segment(marker, payload) {
  const len = payload.length + 2;
  return [0xff, marker, len >> 8, len & 0xff, ...payload];
}

const jfif = (units, x, y) => segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, units, x >> 8, x & 0xff, y >> 8, y & 0xff, 0, 0]);

/** APP1 Exif whose IFD0 holds XResolution, YResolution (RATIONAL) and ResolutionUnit (SHORT); `bad` points the
 * rationals outside the segment. */
function exif(le, xres, yres, unit, { bad = false } = {}) {
  const tiff = new DataView(new ArrayBuffer(8 + 2 + 3 * 12 + 4 + 16));
  tiff.setUint16(0, le ? 0x4949 : 0x4d4d);
  tiff.setUint16(2, 42, le);
  tiff.setUint32(4, 8, le);
  tiff.setUint16(8, 3, le);
  const data = 8 + 2 + 3 * 12 + 4;
  const entry = (i, tag, type, count, value) => {
    const e = 10 + i * 12;
    tiff.setUint16(e, tag, le);
    tiff.setUint16(e + 2, type, le);
    tiff.setUint32(e + 4, count, le);
    if (type === 3) tiff.setUint16(e + 8, value, le);
    else tiff.setUint32(e + 8, value, le);
  };
  entry(0, 0x011a, 5, 1, bad ? 60000 : data);
  entry(1, 0x011b, 5, 1, bad ? 60008 : data + 8);
  entry(2, 0x0128, 3, 1, unit);
  tiff.setUint32(data - 4, 0, le);
  tiff.setUint32(data, xres, le);
  tiff.setUint32(data + 4, 1, le);
  tiff.setUint32(data + 8, yres, le);
  tiff.setUint32(data + 12, 1, le);
  return segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, ...new Uint8Array(tiff.buffer)]);
}

const jpeg = (...segs) => new Uint8Array([...SOI, ...segs.flat(), ...BODY]);

const CASES = [
  { name: 'Chrome: JFIF with an aspect ratio only', bytes: jpeg(jfif(0, 1, 1)), inserted: false, exif: false },
  { name: 'no JFIF segment', bytes: jpeg(), inserted: true, exif: false },
  { name: 'Safari: JFIF 72 dpi + little-endian Exif', bytes: jpeg(jfif(1, 72, 72), exif(true, 72, 72, 2)), inserted: false, exif: true },
  { name: 'big-endian Exif in centimetres, no JFIF', bytes: jpeg(exif(false, 28, 28, 3)), inserted: true, exif: true },
  { name: 'fill bytes and a comment before JFIF', bytes: new Uint8Array([...SOI, 0xff, ...segment(0xfe, [65, 66]), ...jfif(2, 96, 96), ...BODY]), inserted: false, exif: false },
  { name: 'Exif pointing outside its segment', bytes: jpeg(jfif(0, 1, 1), exif(true, 72, 72, 2, { bad: true })), inserted: false, exif: 'bad' },
  { name: 'a header longer than the first read', bytes: jpeg(jfif(0, 1, 1), ...Array.from({ length: 4 }, () => segment(0xe2, new Array(60000).fill(7)))), inserted: false, exif: false },
];

async function bytesOf(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

test('setJpegDpi writes 300 dpi into every kind of header and leaves the image data alone', async () => {
  for (const c of CASES) {
    const out = await bytesOf(await setJpegDpi(new Blob([c.bytes], { type: 'image/jpeg' }), 300));
    const info = readJpegDpi(out);
    assert.deepEqual(info.jfif, { units: 1, x: 300, y: 300 }, c.name);
    if (c.exif === true) assert.deepEqual(info.exif, { x: 300, y: 300, unit: 2 }, c.name);
    if (c.exif === 'bad') assert.deepEqual(info.exif, { x: null, y: null, unit: 2 }, c.name);
    assert.equal(out.length, c.bytes.length + (c.inserted ? 18 : 0), c.name);
    assert.deepEqual(out.subarray(out.length - BODY.length), new Uint8Array(BODY), `${c.name}: image data`);
    if (c.inserted) assert.deepEqual([...out.subarray(0, 20)], [...SOI, ...jfifSegment(300)], `${c.name}: JFIF first`);
  }
});

test('patchJpegDpi does not change the bytes it was given', () => {
  const src = jpeg(jfif(0, 1, 1));
  const copy = src.slice();
  const { bytes, consumed } = patchJpegDpi(src, 254);
  assert.deepEqual(src, copy);
  assert.equal(consumed, 2 + 18 + (BODY.indexOf(Buffer.from([0xff, 0xda]))));
  assert.deepEqual(readJpegDpi(bytes).jfif, { units: 1, x: 254, y: 254 });
});

test('jpegSegments lists the segments before the image data', () => {
  const { segments } = jpegSegments(jpeg(jfif(0, 1, 1), exif(true, 72, 72, 2)));
  assert.deepEqual(segments.slice(0, 2).map((s) => [s.marker, s.start]), [[0xe0, 2], [0xe1, 20]]);
});

test('errors: not a JPEG, a cut header, a dpi out of range', async () => {
  await assert.rejects(setJpegDpi(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])]), 300), /not a JPEG/);
  await assert.rejects(setJpegDpi(new Blob([new Uint8Array([...SOI, ...jfif(0, 1, 1)])]), 300), RangeError);
  await assert.rejects(setJpegDpi(new Blob([new Uint8Array([...SOI, 0xff, 0xe0, 0x00, 0x01])]), 300), /bad segment length/);
  for (const dpi of [0, -1, 1.5, 70000, NaN]) await assert.rejects(setJpegDpi(new Blob([jpeg()]), dpi), RangeError);
});

const PYTHON = process.env.PYTHON || 'python3';
const hasPillow = spawnSync(PYTHON, ['-c', 'import PIL'], { stdio: 'ignore' }).status === 0;

test('Pillow reads 300 dpi and decodes the image', { skip: !hasPillow && `no Pillow for ${PYTHON}` }, async () => {
  const blobs = [];
  for (const c of CASES) blobs.push(Buffer.from(await bytesOf(await setJpegDpi(new Blob([c.bytes]), 300))).toString('base64'));
  const script = [
    'import base64, io, json, sys',
    'from PIL import Image',
    'out = []',
    'for b in json.load(sys.stdin):',
    '    im = Image.open(io.BytesIO(base64.b64decode(b)))',
    '    im.load()',
    '    out.append([list(im.info.get("dpi", (0, 0))), list(im.size)])',
    'print(json.dumps(out))',
  ].join('\n');
  const r = spawnSync(PYTHON, ['-c', script], { input: JSON.stringify(blobs), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const [i, [dpi, size]] of JSON.parse(r.stdout).entries()) {
    assert.deepEqual(dpi.map(Math.round), [300, 300], CASES[i].name);
    assert.deepEqual(size, [16, 8], CASES[i].name);
  }
});
