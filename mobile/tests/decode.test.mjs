// import/decode.js: the pure parts (format sniffing, header sizes, orientation, scaling, the difference hash, the
// failure reasons). makeImages needs a browser canvas and is checked in headless Chrome, not here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  dhashFromRgba, fitWithin, headerSize, reasonFor, sniffKind, uprightSize, HEAD_BYTES,
} from '../app/import/decode.js';

const FIX = new URL('./fixtures/exif/', import.meta.url);
const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? Array.from(p, (c) => c.charCodeAt(0)) : Array.from(p))));
const be16 = (n) => [(n >> 8) & 255, n & 255];
const le16 = (n) => [n & 255, (n >> 8) & 255];
const le24 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
const be32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

/** A JPEG header: SOI, an APPn segment of `appLen` bytes, then SOF<sof> for w x h. */
function jpegHead(w, h, { sof = 0xc0, appLen = 16, fill = false } = {}) {
  const app = [0xff, 0xe1, ...be16(appLen), ...new Array(appLen - 2).fill(0x41)];
  return bytes([0xff, 0xd8], app, fill ? [0xff] : [], [0xff, 0xc4, 0, 4, 0, 0], [0xff, sof, 0, 17, 8, ...be16(h), ...be16(w), 3]);
}

function ftyp(major, ...compat) {
  const body = bytes(major, [0, 0, 0, 0], ...compat);
  return bytes(be32(8 + body.length), 'ftyp', body);
}

test('sniffKind names the format from the first bytes', () => {
  const cases = [
    [jpegHead(10, 10), 'jpeg'],
    [bytes([0x89], 'PNG', [13, 10, 26, 10]), 'png'],
    [bytes('GIF89a'), 'gif'],
    [bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '), 'webp'],
    [bytes('II', [42, 0]), 'tiff'],
    [bytes('MM', [0, 42]), 'tiff'],
    [ftyp('heic', 'mif1', 'heic'), 'heic'],
    [ftyp('mif1', 'mif1', 'heic'), 'heic'],
    [ftyp('mif1', 'mif1', 'avif'), 'avif'],
    [ftyp('avif', 'mif1'), 'avif'],
    [ftyp('isom', 'mp41'), 'unknown'],            // an MP4 video
    [bytes('BM', [0, 0, 0, 0]), 'bmp'],
    [bytes('%PDF-1.7'), 'unknown'],
    [bytes([0xff, 0xd8]), 'unknown'],               // too short to tell
    [new Uint8Array(0), 'unknown'],
  ];
  for (const [b, want] of cases) assert.equal(sniffKind(b), want, `${Array.from(b.slice(0, 12))}`);
});

test('headerSize reads the stored size from the header', () => {
  const vp8x = bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8X', le32(10), [0, 0, 0, 0], le24(1199), le24(799));
  const vp8 = bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8 ', le32(10), [0, 0, 0], [0x9d, 0x01, 0x2a], le16(640), le16(480 | 0x4000));
  const bits = (320 - 1) | ((200 - 1) << 14);
  const vp8l = bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8L', le32(10), [0x2f], le32(bits), [0, 0, 0, 0, 0]);
  const png = bytes([0x89], 'PNG', [13, 10, 26, 10], be32(13), 'IHDR', be32(1080), be32(2340), [8, 2, 0, 0, 0]);
  const gif = bytes('GIF89a', le16(300), le16(150));
  const bmp = bytes('BM', new Array(16).fill(0), le32(64), le32(-48 >>> 0));
  const cases = [
    ['jpeg baseline after APP1 and DHT', jpegHead(4000, 3000), { w: 4000, h: 3000 }],
    ['jpeg progressive (SOF2)', jpegHead(1600, 1200, { sof: 0xc2 }), { w: 1600, h: 1200 }],
    ['jpeg with a fill byte', jpegHead(320, 240, { fill: true }), { w: 320, h: 240 }],
    ['jpeg cut before the frame header', jpegHead(4000, 3000, { appLen: 60000 }).slice(0, 2000), null],
    ['png', png, { w: 1080, h: 2340 }],
    ['gif', gif, { w: 300, h: 150 }],
    ['bmp, top-down (negative height)', bmp, { w: 64, h: 48 }],
    ['webp VP8X', vp8x, { w: 1200, h: 800 }],
    ['webp VP8 (scale bits masked)', vp8, { w: 640, h: 480 }],
    ['webp VP8L', vp8l, { w: 320, h: 200 }],
    ['heic: not parsed here', ftyp('heic', 'mif1'), null],
    ['garbage', bytes('hello world, not an image'), null],
  ];
  for (const [name, b, want] of cases) assert.deepEqual(headerSize(b), want, name);
});

test('headerSize, sniffKind and uprightSize agree with Pillow on the EXIF fixtures', () => {
  const { fixtures } = JSON.parse(readFileSync(new URL('expected.json', FIX), 'utf8'));
  assert.ok(fixtures.length > 10);
  for (const f of fixtures) {
    const b = new Uint8Array(readFileSync(new URL(f.file, FIX))).subarray(0, HEAD_BYTES);
    assert.equal(sniffKind(b), f.kind, f.file);
    if (f.kind !== 'jpeg') continue;
    const size = headerSize(b);
    if (f.beyond_256k && size === null) continue; // the frame header lies past the bytes read: the decode finds it
    assert.deepEqual(size, { w: f.stored[0], h: f.stored[1] }, f.file);
    assert.deepEqual(uprightSize(size, f.orientation), { w: f.upright[0], h: f.upright[1] }, f.file);
  }
});

test('uprightSize swaps for the quarter-turn orientations only', () => {
  for (let o = 0; o <= 9; o++) {
    const want = o >= 5 && o <= 8 ? { w: 30, h: 40 } : { w: 40, h: 30 };
    assert.deepEqual(uprightSize({ w: 40, h: 30 }, o), want, `orientation ${o}`);
  }
  assert.deepEqual(uprightSize({ w: 40, h: 30 }, undefined), { w: 40, h: 30 });
  assert.equal(uprightSize(null, 6), null);
});

test('fitWithin scales the long edge down to the limit, never up', () => {
  const cases = [
    [[4000, 3000, 3000], { w: 3000, h: 2250, scale: 0.75 }],
    [[3000, 4000, 3000], { w: 2250, h: 3000, scale: 0.75 }],
    [[3000, 2000, 3000], { w: 3000, h: 2000, scale: 1 }],
    [[1200, 900, 3000], { w: 1200, h: 900, scale: 1 }],
    [[3001, 3001, 400], { w: 400, h: 400, scale: 400 / 3001 }],
    [[12000, 10, 400], { w: 400, h: 1, scale: 400 / 12000 }],   // never 0 px
    [[1080, 2340, 400], { w: 185, h: 400, scale: 400 / 2340 }],
  ];
  for (const [args, want] of cases) assert.deepEqual(fitWithin(...args), want, String(args));
});

test('dhashFromRgba sets a bit where a pixel is brighter than its right neighbour', () => {
  const img = (fn) => {
    const a = new Uint8ClampedArray(9 * 8 * 4);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 9; x++) {
        const v = fn(x, y), i = (y * 9 + x) * 4;
        a[i] = a[i + 1] = a[i + 2] = v;
        a[i + 3] = 255;
      }
    }
    return a;
  };
  assert.equal(dhashFromRgba(img((x) => 255 - x * 20)), 'ffffffffffffffff'); // darker to the right everywhere
  assert.equal(dhashFromRgba(img((x) => x * 20)), '0000000000000000');
  assert.equal(dhashFromRgba(img(() => 128)), '0000000000000000');        // flat: no bit
  assert.equal(dhashFromRgba(img((x, y) => (y === 0 && x === 0 ? 200 : 100))), '8000000000000000');
  // colour weights: pure red (76) is darker than pure green (150)
  const rg = new Uint8ClampedArray(9 * 8 * 4);
  for (let i = 0; i < 72; i++) {
    rg[i * 4 + (i % 2 ? 1 : 0)] = 255;
    rg[i * 4 + 3] = 255;
  }
  assert.match(dhashFromRgba(rg), /^[0-9a-f]{16}$/);
  assert.throws(() => dhashFromRgba(new Uint8Array(10)), TypeError);
});

test('reasonFor says why a file of each format did not decode', () => {
  const cases = { heic: 'heic', tiff: 'unsupported', avif: 'unsupported', bmp: 'unsupported', jpeg: 'corrupt', png: 'corrupt', webp: 'corrupt', gif: 'corrupt', unknown: 'not_image' };
  for (const [kind, want] of Object.entries(cases)) assert.equal(reasonFor(kind), want, kind);
});
