// A STORE-only ZIP writer (no compression: the entries are JPEGs, which do not compress) with CRC-32 and UTF-8
// file names ("Pagina 001 - loc 2 - Vacanță.jpg"). The archive is a Blob made of parts: each local header, then
// the entry's own Blob (not copied), then the central directory. The browser can keep those parts on disk, so a
// 300 MB album never has to sit in the JavaScript heap; only the CRC pass reads each entry, in chunks.
//
// Classic ZIP only (no ZIP64): an archive stays under 4 GiB and 65,535 entries, which the 300 MB parts of
// export/save.js never reach; going past either throws instead of writing a broken file.

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const VERSION = 20; // 2.0: stored entries
const MADE_BY = (3 << 8) | VERSION; // Unix, so the external attributes below give rw-r--r-- files
const FLAG_UTF8 = 0x0800; // bit 11: the name is UTF-8
const FILE_MODE = (0o100644 << 16) >>> 0;
const LOCAL_FIXED = 30;
const CENTRAL_FIXED = 46;
const END_FIXED = 22;
const MAX_U32 = 0xffffffff;
const MAX_ENTRIES = 0xffff;
const READ_CHUNK = 4 * 1024 * 1024;

// ---------------------------------------------------------------- CRC-32 (IEEE 802.3, as zlib), slicing by 8

const TABLES = (() => {
  const t = new Int32Array(256 * 8);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  for (let n = 0; n < 256; n++) {
    let c = t[n];
    for (let k = 1; k < 8; k++) {
      c = t[c & 0xff] ^ (c >>> 8);
      t[k * 256 + n] = c;
    }
  }
  return t;
})();

/** CRC-32 of `bytes` (a Uint8Array), continuing from `crc` (the value returned for the bytes before). */
export function crc32(bytes, crc = 0) {
  const t = TABLES;
  let c = ~crc;
  let i = 0;
  const n = bytes.length;
  const end8 = n - (n % 8);
  for (; i < end8; i += 8) {
    const lo = c ^ (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24));
    c = t[1792 + (lo & 0xff)] ^ t[1536 + ((lo >>> 8) & 0xff)] ^ t[1280 + ((lo >>> 16) & 0xff)] ^ t[1024 + (lo >>> 24)]
      ^ t[768 + bytes[i + 4]] ^ t[512 + bytes[i + 5]] ^ t[256 + bytes[i + 6]] ^ t[bytes[i + 7]];
  }
  for (; i < n; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** CRC-32 of a Blob, read in chunks so a large entry is never held whole. */
export async function crc32Blob(blob, { signal } = {}) {
  let crc = 0;
  for (let off = 0; off < blob.size; off += READ_CHUNK) {
    if (signal && signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    crc = crc32(new Uint8Array(await blob.slice(off, off + READ_CHUNK).arrayBuffer()), crc);
  }
  return crc;
}

// ---------------------------------------------------------------- headers

/** A Date (local time, as the phone shows it) as MS-DOS {time, date}; clamped to 1980..2107. */
export function dosDateTime(d) {
  let y = d.getFullYear();
  if (y < 1980) return { time: 0, date: (1 << 5) | 1 }; // 1980-01-01 00:00
  if (y > 2107) y = 2107;
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const utf8 = new TextEncoder();

/**
 * An entry name a ZIP reader will not put outside its folder: relative, "/"-separated, no "." or ".." part, no
 * backslash, colon or control character, at most 65,535 UTF-8 bytes. Returns the UTF-8 bytes.
 */
export function entryNameBytes(name) {
  if (typeof name !== 'string' || !name) throw new Error('zip: an entry needs a name');
  if (/[\\:\u0000-\u001f\u007f]/.test(name) || name.startsWith('/')) throw new Error(`zip: unsafe entry name ${JSON.stringify(name)}`);
  if (name.split('/').some((p) => p === '.' || p === '..' || p === '')) throw new Error(`zip: unsafe entry name ${JSON.stringify(name)}`);
  const bytes = utf8.encode(name);
  if (bytes.length > 0xffff) throw new Error('zip: entry name too long');
  return bytes;
}

function toBlob(data) {
  if (data instanceof Blob) return data;
  if (typeof data === 'string') return new Blob([utf8.encode(data)]);
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return new Blob([data]);
  throw new TypeError('zip: entry data must be a Blob, bytes or text');
}

function localHeader(nameBytes, crc, size, dos) {
  const b = new Uint8Array(LOCAL_FIXED + nameBytes.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, LOCAL_SIG, true);
  v.setUint16(4, VERSION, true);
  v.setUint16(6, FLAG_UTF8, true);
  v.setUint16(8, 0, true); // method: stored
  v.setUint16(10, dos.time, true);
  v.setUint16(12, dos.date, true);
  v.setUint32(14, crc, true);
  v.setUint32(18, size, true); // compressed size
  v.setUint32(22, size, true); // uncompressed size
  v.setUint16(26, nameBytes.length, true);
  v.setUint16(28, 0, true); // extra field length
  b.set(nameBytes, LOCAL_FIXED);
  return b;
}

function centralHeader(e) {
  const b = new Uint8Array(CENTRAL_FIXED + e.name.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, CENTRAL_SIG, true);
  v.setUint16(4, MADE_BY, true);
  v.setUint16(6, VERSION, true);
  v.setUint16(8, FLAG_UTF8, true);
  v.setUint16(10, 0, true);
  v.setUint16(12, e.dos.time, true);
  v.setUint16(14, e.dos.date, true);
  v.setUint32(16, e.crc, true);
  v.setUint32(20, e.size, true);
  v.setUint32(24, e.size, true);
  v.setUint16(28, e.name.length, true);
  // extra length, comment length, disk number start, internal attributes: 0
  v.setUint32(38, FILE_MODE, true);
  v.setUint32(42, e.offset, true);
  b.set(e.name, CENTRAL_FIXED);
  return b;
}

function endRecord(count, cdSize, cdOffset) {
  const b = new Uint8Array(END_FIXED);
  const v = new DataView(b.buffer);
  v.setUint32(0, END_SIG, true);
  v.setUint16(8, count, true);
  v.setUint16(10, count, true);
  v.setUint32(12, cdSize, true);
  v.setUint32(16, cdOffset, true);
  return b;
}

// ---------------------------------------------------------------- writer

/**
 * Builds one ZIP from entries added one at a time:
 *   const zip = new ZipWriter();
 *   await zip.add('Pagina 001.jpg', jpegBlob);
 *   const blob = zip.finish();
 * `projectedSize(name, bytes)` is the archive's size if such an entry were added next (export/save.js uses it to cut
 * parts at 300 MB). Names must be unique.
 */
export class ZipWriter {
  constructor({ date = new Date() } = {}) {
    this.dos = dosDateTime(date);
    this.parts = [];
    this.entries = [];
    this.names = new Set();
    this.offset = 0; // bytes of local headers + data so far
    this.centralSize = 0;
    this.finished = false;
  }

  get count() {
    return this.entries.length;
  }

  /** The finished archive's size with what was added so far. */
  get size() {
    return this.offset + this.centralSize + END_FIXED;
  }

  projectedSize(name, bytes) {
    const n = utf8.encode(name).length;
    return this.size + LOCAL_FIXED + n + bytes + CENTRAL_FIXED + n;
  }

  /** Adds an entry: data is a Blob, a Uint8Array/ArrayBuffer or text (UTF-8). Resolves once its CRC is known. */
  async add(name, data, { signal } = {}) {
    if (this.finished) throw new Error('zip: already finished');
    const nameBytes = entryNameBytes(name);
    if (this.names.has(name)) throw new Error(`zip: duplicate entry name ${JSON.stringify(name)}`);
    if (this.entries.length >= MAX_ENTRIES) throw new RangeError('zip: more than 65,535 entries');
    const blob = toBlob(data);
    if (this.projectedSize(name, blob.size) > MAX_U32) throw new RangeError('zip: archive would pass 4 GiB');
    const crc = await crc32Blob(blob, { signal });
    if (this.finished) throw new Error('zip: already finished');
    const entry = { name: nameBytes, crc, size: blob.size, offset: this.offset, dos: this.dos };
    const header = localHeader(nameBytes, crc, blob.size, this.dos);
    this.parts.push(header, blob);
    this.offset += header.length + blob.size;
    this.centralSize += CENTRAL_FIXED + nameBytes.length;
    this.entries.push(entry);
    this.names.add(name);
  }

  /** The archive as a Blob (application/zip). The writer cannot be used after this. */
  finish() {
    if (this.finished) throw new Error('zip: already finished');
    this.finished = true;
    const central = this.entries.map(centralHeader);
    const end = endRecord(this.entries.length, this.centralSize, this.offset);
    const blob = new Blob([...this.parts, ...central, end], { type: 'application/zip' });
    this.parts = [];
    return blob;
  }
}

/** One ZIP of [{name, blob | data}] in order. */
export async function zipStore(entries, { date, signal } = {}) {
  const zip = new ZipWriter({ date });
  for (const e of entries) await zip.add(e.name, e.blob ?? e.data, { signal });
  return zip.finish();
}
