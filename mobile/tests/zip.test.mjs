// export/zip.js and the 300 MB parts of export/save.js: CRC-32 against zlib, every header field read back by an
// independent reader, UTF-8 names, and the archive opened by Python's zipfile (CI has Python; PYTHON=... picks one).
//
//   node --test mobile/tests/zip.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';

import { crc32, crc32Blob, dosDateTime, entryNameBytes, ZipWriter, zipStore } from '../app/export/zip.js';
import { ZipParts, partName, zipBaseName } from '../app/export/save.js';

/** Deterministic synthetic bytes (xorshift), so a failure is reproducible. */
function bytes(n, seed = 1) {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** Reads a ZIP the long way: end record -> central directory -> each local header and its data. */
function readZip(buf) {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const eocd = buf.length - 22;
  assert.equal(v.getUint32(eocd, true), 0x06054b50, 'end of central directory');
  const count = v.getUint16(eocd + 10, true);
  assert.equal(v.getUint16(eocd + 8, true), count);
  const cdSize = v.getUint32(eocd + 12, true);
  const cdOff = v.getUint32(eocd + 16, true);
  assert.equal(cdOff + cdSize, eocd, 'central directory ends where the end record starts');
  const out = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    assert.equal(v.getUint32(p, true), 0x02014b50);
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const csize = v.getUint32(p + 20, true);
    const usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true);
    const elen = v.getUint16(p + 30, true);
    const clen = v.getUint16(p + 32, true);
    const mode = v.getUint32(p + 38, true) >>> 16;
    const off = v.getUint32(p + 42, true);
    const name = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(p + 46, p + 46 + nlen));
    assert.equal(v.getUint32(off, true), 0x04034b50, `${name}: local header`);
    assert.equal(v.getUint16(off + 6, true), flags);
    assert.equal(v.getUint32(off + 14, true), crc);
    const lnlen = v.getUint16(off + 26, true);
    const lelen = v.getUint16(off + 28, true);
    assert.equal(new TextDecoder().decode(buf.subarray(off + 30, off + 30 + lnlen)), name);
    const data = buf.subarray(off + 30 + lnlen + lelen, off + 30 + lnlen + lelen + csize);
    out.push({ name, flags, method, crc, csize, usize, mode, data, time: v.getUint16(p + 12, true), date: v.getUint16(p + 14, true) });
    p += 46 + nlen + elen + clen;
  }
  assert.equal(p, cdOff + cdSize);
  return out;
}

test('crc32 matches zlib, in one call or continued over chunks', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926); // the CRC-32 check value
  assert.equal(crc32(new Uint8Array(0)), 0);
  for (const n of [1, 7, 8, 9, 63, 64, 65, 1000, 100003]) {
    const b = bytes(n, n);
    assert.equal(crc32(b), zlib.crc32(b), `n=${n}`);
    const cut = Math.floor(n / 3);
    assert.equal(crc32(b.subarray(cut), crc32(b.subarray(0, cut))), zlib.crc32(b), `n=${n} continued`);
  }
});

test('crc32Blob reads a large Blob in chunks', async () => {
  const b = bytes(9 * 1024 * 1024 + 5, 9);
  assert.equal(await crc32Blob(new Blob([b])), zlib.crc32(b));
});

test('dosDateTime: local time, two-second steps, clamped to the DOS range', () => {
  const t = dosDateTime(new Date(2026, 11, 23, 17, 45, 59));
  assert.equal(t.date, ((2026 - 1980) << 9) | (12 << 5) | 23);
  assert.equal(t.time, (17 << 11) | (45 << 5) | 29);
  assert.deepEqual(dosDateTime(new Date(1970, 0, 1)), { time: 0, date: 33 });
  assert.equal(dosDateTime(new Date(2200, 0, 1)).date >> 9, 127);
});

test('a STORE archive with UTF-8 names reads back byte for byte', async () => {
  const entries = [
    { name: 'Pagina 001 - loc 1 - Vacanță la mare ț.jpg', blob: new Blob([bytes(5000, 3)]) },
    { name: 'Page 002 - slot 2 - 😀 + Straße.jpg', blob: new Blob([bytes(70001, 4)]) },
    { name: 'empty.jpg', blob: new Blob([]) },
    { name: 'album.txt', data: 'Albumist — Vacanța\n' },
    { name: 'sub/dir/x.bin', data: bytes(3, 5) },
  ];
  const date = new Date(2026, 5, 15, 12, 30, 10);
  const zip = await zipStore(entries, { date });
  assert.equal(zip.type, 'application/zip');
  const got = readZip(new Uint8Array(await zip.arrayBuffer()));
  assert.deepEqual(got.map((e) => e.name), entries.map((e) => e.name));
  for (const [i, e] of got.entries()) {
    const want = entries[i].blob ? new Uint8Array(await entries[i].blob.arrayBuffer())
      : typeof entries[i].data === 'string' ? new TextEncoder().encode(entries[i].data) : entries[i].data;
    assert.equal(e.method, 0, 'stored');
    assert.equal(e.flags & 0x0800, 0x0800, 'UTF-8 flag');
    assert.equal(e.csize, want.length);
    assert.equal(e.usize, want.length);
    assert.equal(e.crc, zlib.crc32(want));
    assert.equal(e.mode, 0o100644);
    assert.deepEqual(e.data, want, e.name);
    assert.deepEqual({ time: e.time, date: e.date }, dosDateTime(date));
  }
});

test('ZipWriter: size and projectedSize are exact; names are checked', async () => {
  const zip = new ZipWriter();
  assert.equal(zip.size, 22);
  const predicted = zip.projectedSize('ț.jpg', 1234);
  await zip.add('ț.jpg', bytes(1234));
  assert.equal(zip.size, predicted);
  assert.equal(zip.count, 1);
  await assert.rejects(zip.add('ț.jpg', bytes(1)), /duplicate/);
  for (const bad of ['', '/abs.jpg', '../up.jpg', 'a/../b.jpg', 'a\\b.jpg', 'C:x.jpg', 'tab\t.jpg', 'dir/', './x.jpg']) {
    assert.throws(() => entryNameBytes(bad), /entry/, JSON.stringify(bad));
  }
  const blob = zip.finish();
  assert.equal(blob.size, predicted);
  assert.throws(() => zip.finish(), /already finished/);
  await assert.rejects(zip.add('late.jpg', bytes(1)), /already finished/);
  await assert.rejects(new ZipWriter().add('x.jpg', 42), TypeError);
});

test('ZipParts: parts of at most maxBytes, in order, named after the album', async () => {
  const parts = new ZipParts({ maxBytes: 10_000 });
  const files = Array.from({ length: 7 }, (_, i) => ({ name: `Page ${String(i + 1).padStart(3, '0')}.jpg`, data: bytes(3000, i + 1) }));
  for (const f of files) await parts.add(f.name, new Blob([f.data]));
  await parts.add('big.jpg', new Blob([bytes(25_000, 99)])); // larger than a part: alone in its own
  await parts.add('album.txt', 'x\n');
  const zips = parts.finish(zipBaseName('Vacanța / 2024'));
  assert.deepEqual(zips.map((z) => z.name), ['Vacanța _ 2024-1.zip', 'Vacanța _ 2024-2.zip', 'Vacanța _ 2024-3.zip', 'Vacanța _ 2024-4.zip', 'Vacanța _ 2024-5.zip']);
  assert.deepEqual(zips.map((z) => z.files), [3, 3, 1, 1, 1]);
  const names = [];
  for (const z of zips) {
    if (z.files > 1) assert.ok(z.blob.size <= 10_000, `${z.name}: ${z.blob.size} bytes`);
    for (const e of readZip(new Uint8Array(await z.blob.arrayBuffer()))) names.push(e.name);
  }
  assert.deepEqual(names, [...files.map((f) => f.name), 'big.jpg', 'album.txt']);
  assert.deepEqual(new ZipParts().finish('A'), []);
  assert.equal(partName('A', 1, 1), 'A.zip');
  assert.equal(zipBaseName('  '), 'Albumist');
});

const PYTHON = process.env.PYTHON || 'python3';
const hasPython = spawnSync(PYTHON, ['-c', 'import zipfile'], { stdio: 'ignore' }).status === 0;

test('Python zipfile opens the archive, checks every CRC and reads the UTF-8 names', { skip: !hasPython && `no ${PYTHON}` }, async () => {
  const entries = [
    { name: 'Pagina 001 - loc 1 - Vacanță la mare ț.jpg', blob: new Blob([bytes(40000, 7)]) },
    { name: 'Ecran 002.jpg', blob: new Blob([bytes(123, 8)]) },
    { name: 'album.txt', data: 'Sărite:\n' },
  ];
  const dir = mkdtempSync(join(tmpdir(), 'albumist-zip-'));
  try {
    const path = join(dir, 'a.zip');
    writeFileSync(path, new Uint8Array(await (await zipStore(entries)).arrayBuffer()));
    const script = [
      'import json, sys, zipfile, zlib',
      'z = zipfile.ZipFile(sys.argv[1])',
      'assert z.testzip() is None',
      'print(json.dumps([[i.filename, i.compress_type, i.file_size, zlib.crc32(z.read(i))] for i in z.infolist()]))',
    ].join('\n');
    const r = spawnSync(PYTHON, ['-c', script, path], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const want = [];
    for (const e of entries) {
      const b = e.blob ? new Uint8Array(await e.blob.arrayBuffer()) : new TextEncoder().encode(e.data);
      want.push([e.name, 0, b.length, zlib.crc32(b)]);
    }
    assert.deepEqual(JSON.parse(r.stdout), want);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
