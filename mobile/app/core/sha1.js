// Synchronous SHA-1 (FIPS 180-4). WebCrypto's digest is async-only, and the ids the desktop hashes are needed inline:
// formats.py's "std-<8 hex>" / "custom-<8 hex>" format ids (sha1 of a json.dumps text), the photo ids
// ("p" + 11 hex) and video.py's Ken Burns direction (sha1 of the photo id). Not for anything secret.

const ENC = new TextEncoder();

/** UTF-8 bytes of a string (lone surrogates become U+FFFD). */
export function utf8(s) {
  return ENC.encode(s);
}

function toBytes(data) {
  if (typeof data === 'string') return ENC.encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError('sha1: a string, ArrayBuffer or typed array is required');
}

/** The 20-byte SHA-1 digest of a string (hashed as UTF-8) or of bytes. */
export function sha1(data) {
  const msg = toBytes(data);
  const n = msg.length;
  const blocks = ((n + 8) >>> 6) + 1; // 64-byte blocks after the 0x80 byte and the 64-bit length
  const buf = new Uint8Array(blocks * 64);
  buf.set(msg);
  buf[n] = 0x80;
  const view = new DataView(buf.buffer);
  const bits = n * 8; // exact up to 2^53 bits
  view.setUint32(buf.length - 8, Math.floor(bits / 0x100000000));
  view.setUint32(buf.length - 4, bits >>> 0);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let off = 0; off < buf.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f;
      let k;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = t;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((h, i) => ov.setUint32(i * 4, h));
  return out;
}

/** hashlib.sha1(data).hexdigest(): 40 lower-case hex digits. */
export function sha1Hex(data) {
  let s = '';
  for (const byte of sha1(data)) s += byte.toString(16).padStart(2, '0');
  return s;
}
