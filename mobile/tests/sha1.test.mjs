// Unit tests for app/core/sha1.js: the FIPS 180 vectors, every padding boundary against node:crypto, input types.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sha1, sha1Hex, utf8 } from '../app/core/sha1.js';

test('sha1Hex: published vectors', () => {
  const vectors = [
    ['', 'da39a3ee5e6b4b0d3255bfef95601890afd80709'],
    ['abc', 'a9993e364706816aba3e25717850c26c9cd0d89d'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '84983e441c3bd26ebaae4aa1f95129e5e54670f1'],
    ['The quick brown fox jumps over the lazy dog', '2fd4e1c67a2d28fced849ee1bb76e7391b93eb12'],
    ['a'.repeat(1000000), '34aa973cd4c4daa4f61eeb2bdbad27316534016f'],
    ['ț😀', '4acc0559c9931b8bf5c862e30a970712d5f26c29'], // hashlib.sha1('ț😀'.encode()).hexdigest()
  ];
  for (const [text, want] of vectors) assert.equal(sha1Hex(text), want, `sha1(${text.slice(0, 20)})`);
});

test('sha1: every length around the 64-byte blocks matches node:crypto', () => {
  const bytes = new Uint8Array(300);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 131 + 7) & 0xff;
  for (let n = 0; n <= 200; n++) {
    const part = bytes.subarray(0, n);
    assert.equal(sha1Hex(part), createHash('sha1').update(part).digest('hex'), `length ${n}`);
  }
});

test('sha1: strings are hashed as UTF-8; ArrayBuffer and DataView work; other input is refused', () => {
  assert.equal(sha1Hex('p|123|1700000000000'), createHash('sha1').update('p|123|1700000000000', 'utf8').digest('hex'));
  const buf = utf8('Vară').buffer;
  assert.equal(sha1Hex(buf), sha1Hex('Vară'));
  assert.equal(sha1Hex(new DataView(buf)), sha1Hex('Vară'));
  assert.equal(sha1('abc').length, 20);
  assert.throws(() => sha1(123), TypeError);
  assert.throws(() => sha1(null), TypeError);
});
