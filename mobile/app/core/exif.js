// What the desktop reads from a photo through Pillow / pillow-heif, read on the phone without decoding the image and
// without dependencies: the EXIF dates, Make, Model, GPS presence, OffsetTimeOriginal, the Orientation tag, and the
// pixel size, from JPEG (APP1 "Exif" + SOF) and from HEIF containers (HEIC, HEIF, AVIF: the `meta` box with pitm, iinf,
// iloc, iref, iprp/ipco/ipma: ispe, clap, irot).
//
// It reads the first 256 KB of the file and, only when the EXIF block or the size lies further on, ONE more ranged
// slice (a JPEG's next segments, a HEIC's Exif item, which iloc may put anywhere in mdat). A 50 MB photo costs at
// most about 512 KB of reading, so a pick of 100 photos indexes quickly.
//
// The EXIF values follow Pillow's reading, because dates.js interprets them exactly as the desktop's dates.py does:
// ASCII tags are latin-1 with one trailing NUL dropped; BYTE/UNDEFINED tags come back as a Uint8Array (Python bytes);
// a damaged IFD keeps the entries read before the damage; several EXIF APP1 segments are joined, as Pillow does.
// tests/exif.test.mjs replays tests/fixtures/exif (made by tools/gen_exif_fixtures.py, expected values from Pillow).
//
// Not read here (the desktop reads them through Pillow): EXIF in PNG eXIf and WebP EXIF chunks, and the XMP
// tiff:Orientation fallback. Browsers ignore both when they draw, so the phone's pixels agree with these values.
//
// HEIC decoding: Chrome and the Android WebView cannot decode HEVC-coded HEIF (`codec: 'hevc'`); Safari can. The
// metadata above comes from the boxes, so such a photo still gets its date and size; the import decides what to show.

const HEAD_BYTES = 256 * 1024;
const MAX_META_BOX = 1024 * 1024; // a HEIF meta box is a few KB; refuse absurd sizes from a damaged file
const MAX_EXIF_ITEM = 1024 * 1024;

const TAG = {
  make: 0x010f, model: 0x0110, orientation: 0x0112, dateTime: 0x0132, exifIfd: 0x8769, gpsIfd: 0x8825,
  dateTimeOriginal: 0x9003, dateTimeDigitized: 0x9004, offsetTimeOriginal: 0x9011,
};
// The tag numbers above are dates.py's (data/formats.json "dates.tags"); tests/exif.test.mjs checks them.
export const TAGS = Object.freeze({ ...TAG });

/**
 * @typedef {object} Meta
 * @property {'jpeg'|'heic'|'other'} kind  'heic' is any HEIF container (HEIC, HEIF, AVIF); see `codec`
 * @property {string|null} mime  sniffed from the bytes: image/jpeg, image/heic, image/heif, image/avif, image/png,
 *   image/gif, image/webp, image/tiff, or null when unknown (the File's own type is often empty on Android)
 * @property {string|null} codec  how a HEIF's primary image is coded: 'hevc' (Chrome/Android cannot decode it), 'av1',
 *   'jpeg', another item type, or null; 'jpeg' for a JPEG; null for the rest
 * @property {Array<string|Uint8Array|null>} dates  [DateTimeOriginal (Exif IFD), DateTimeDigitized (Exif IFD),
 *   DateTimeOriginal (IFD0), DateTime (IFD0)]: dates.py's fallback order, raw as Pillow returns them
 * @property {string|Uint8Array|null} make
 * @property {string|Uint8Array|null} model
 * @property {string|Uint8Array|null} offsetTime  OffsetTimeOriginal (Exif IFD)
 * @property {boolean} gps  a GPS IFD with at least one readable entry
 * @property {number|null} orientation  the EXIF Orientation tag as stored (a HEIC's pixels follow irot instead)
 * @property {number|null} irot  HEIF anticlockwise quarter turns (0..3), null when absent or not HEIF
 * @property {number[]|null} clap  HEIF clean-aperture size [w, h], applied in ipma order with irot
 * @property {number[]|null} stored  [w, h] as coded: JPEG SOF, HEIF ispe, PNG/GIF/WebP header
 * @property {number|null} width  upright width: after the EXIF orientation (JPEG) or clap + irot (HEIF); what the
 *   photo index stores; null when the size was not found in the bytes read
 * @property {number|null} height
 * @property {number|null} tiffOffset  file offset of the TIFF header of the EXIF block, null without one
 * @property {number} reads  slices read: 1, or 2 when the ranged slice was needed (0 for an empty file)
 * @property {string|null} error  why parsing stopped early on damaged bytes (the values found before still count)
 */

/**
 * Reads the metadata of a photo File/Blob. Never throws for damaged or unknown bytes (they give kind 'other' or
 * empty values, and `error` says why); a failing read of the Blob itself rejects.
 * @param {Blob} blob
 * @param {{headBytes?: number, sliceBytes?: number}} [opts]  sizes of the first read and of the one ranged slice
 * @returns {Promise<Meta>}
 */
export async function readMeta(blob, { headBytes = HEAD_BYTES, sliceBytes = HEAD_BYTES } = {}) {
  const src = new Source(blob, sliceBytes);
  const meta = emptyMeta();
  await src.load(0, headBytes);
  const head = src.chunks.length ? src.chunks[0].bytes.subarray(0, 256) : new Uint8Array(0);
  const type = sniffType(head);
  meta.mime = type.mime;
  try {
    if (type.kind === 'jpeg') {
      meta.kind = 'jpeg';
      meta.codec = 'jpeg';
      await readJpeg(src, meta);
    } else if (type.kind === 'heic') {
      meta.kind = 'heic';
      await readHeif(src, meta);
    } else if (type.mime) {
      meta.stored = otherSize(type.mime, head);
      if (meta.stored) [meta.width, meta.height] = meta.stored;
    }
  } catch (err) {
    // Damaged bytes past a bounds check: keep what was found, as the desktop keeps a photo whose EXIF is broken.
    if (!(err instanceof RangeError)) throw err;
    meta.error = err.message;
  }
  meta.reads = src.reads;
  return meta;
}

function emptyMeta() {
  return {
    kind: 'other', mime: null, codec: null, dates: [null, null, null, null], make: null, model: null,
    offsetTime: null, gps: false, orientation: null, irot: null, clap: null, stored: null, width: null,
    height: null, tiffOffset: null, reads: 0, error: null,
  };
}

// ---------------------------------------------------------------- reading

/** The Blob read in at most two pieces: the head, then one ranged slice where the parser needs it. */
class Source {
  constructor(blob, sliceBytes) {
    this.blob = blob;
    this.size = blob.size;
    this.sliceBytes = sliceBytes;
    this.chunks = [];
    this.reads = 0;
  }

  async load(start, len) {
    const end = Math.min(this.size, start + len);
    if (end <= start) return;
    const part = this.blob.slice(start, end);
    // Blob.arrayBuffer is missing before iOS 14; Response reads any Blob.
    const buf = typeof part.arrayBuffer === 'function' ? await part.arrayBuffer() : await new Response(part).arrayBuffer();
    this.chunks.push({ start, bytes: new Uint8Array(buf) });
    this.reads += 1;
  }

  /** The bytes [start, start + len) when one loaded piece holds them all, else null. */
  get(start, len) {
    if (!(start >= 0) || !(len >= 0)) return null;
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const c = this.chunks[i];
      if (start >= c.start && start + len <= c.start + c.bytes.length) {
        return c.bytes.subarray(start - c.start, start - c.start + len);
      }
    }
    return null;
  }

  /** Like get(), but reads the ranged slice [start, start + max(len, sliceBytes)) when it is still unread. */
  async need(start, len) {
    const have = this.get(start, len);
    if (have || this.reads >= 2 || !(start >= 0) || start + len > this.size) return have;
    await this.load(start, Math.max(len, this.sliceBytes));
    return this.get(start, len);
  }
}

const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const u16be = (b, at) => (b[at] << 8) | b[at + 1];
const u32be = (b, at) => ((b[at] << 24) >>> 0) + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);

/** A big-endian unsigned integer of n = 0, 1, 2, 4 or 8 bytes (0 bytes = 0), bounds-checked. */
function uint(b, at, n) {
  if (at + n > b.length) throw new RangeError('truncated box');
  if (n === 0) return 0;
  if (n === 1) return b[at];
  if (n === 2) return u16be(b, at);
  if (n === 4) return u32be(b, at);
  if (n === 8) return u32be(b, at) * 2 ** 32 + u32be(b, at + 4);
  throw new RangeError(`field size ${n}`);
}

// ---------------------------------------------------------------- what the file is

const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'mif2', 'msf1',
  'miaf', 'avif', 'avis']);
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs']);

/**
 * What a file is, from its first bytes (256 are enough): {kind: 'jpeg'|'heic'|'other', mime}. The picker's File.type
 * is often empty or generic on Android, so the import can use this instead.
 */
export function sniffType(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'jpeg', mime: 'image/jpeg' };
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') return sniffFtyp(b);
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG') return { kind: 'other', mime: 'image/png' };
  if (b.length >= 6 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a')) return { kind: 'other', mime: 'image/gif' };
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return { kind: 'other', mime: 'image/webp' };
  if (b.length >= 4 && (ascii(b, 0, 4) === 'II*\0' || ascii(b, 0, 4) === 'MM\0*')) return { kind: 'other', mime: 'image/tiff' };
  return { kind: 'other', mime: null };
}

/** kind and mime of an ISO-BMFF file from its ftyp box (major + compatible brands). */
function sniffFtyp(b) {
  const size = u32be(b, 0);
  const end = Math.min(b.length, size >= 16 ? size : 16);
  const major = ascii(b, 8, 4);
  const brands = [major];
  for (let at = 16; at + 4 <= end; at += 4) brands.push(ascii(b, at, 4));
  if (!brands.some((x) => HEIF_BRANDS.has(x))) return { kind: 'other', mime: null };
  let mime = 'image/heif';
  if (major === 'avif' || major === 'avis') mime = 'image/avif';
  else if (HEIC_BRANDS.has(major) || brands.some((x) => x === 'heic' || x === 'heix')) mime = 'image/heic';
  else if (brands.includes('avif')) mime = 'image/avif';
  return { kind: 'heic', mime };
}

/** [w, h] from a PNG IHDR, a GIF screen descriptor or a WebP VP8/VP8L/VP8X header, else null. */
function otherSize(mime, b) {
  if (mime === 'image/png' && b.length >= 24 && ascii(b, 12, 4) === 'IHDR') return [u32be(b, 16), u32be(b, 20)];
  if (mime === 'image/gif' && b.length >= 10) return [b[6] | (b[7] << 8), b[8] | (b[9] << 8)];
  if (mime === 'image/webp' && b.length >= 30) {
    const chunk = ascii(b, 12, 4);
    if (chunk === 'VP8 ') return [(b[26] | (b[27] << 8)) & 0x3fff, (b[28] | (b[29] << 8)) & 0x3fff];
    if (chunk === 'VP8L') {
      return [1 + (b[21] | ((b[22] & 0x3f) << 8)), 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10))];
    }
    if (chunk === 'VP8X') return [1 + (b[24] | (b[25] << 8) | (b[26] << 16)), 1 + (b[27] | (b[28] << 8) | (b[29] << 16))];
  }
  return null;
}

// ---------------------------------------------------------------- TIFF (the EXIF block)

const UNIT = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8 };

/**
 * One IFD as Pillow's ImageFileDirectory_v2.load reads it: tag -> {type, count, data}. An entry of an unknown type
 * or with no data is skipped; an entry cut short, or a value outside the block, ends the IFD and keeps what came
 * before it (Pillow warns "Truncated File Read" and keeps the earlier tags).
 */
function loadIfd(t, off, le) {
  const out = new Map();
  if (!Number.isInteger(off) || off < 0 || off + 2 > t.length) return out;
  const dv = new DataView(t.buffer, t.byteOffset, t.byteLength);
  const n = dv.getUint16(off, le);
  for (let i = 0, pos = off + 2; i < n; i++, pos += 12) {
    if (pos + 12 > t.length) break;
    const type = dv.getUint16(pos + 2, le);
    const unit = UNIT[type];
    if (!unit) continue;
    const size = dv.getUint32(pos + 4, le) * unit;
    let data;
    if (size > 4) {
      const at = dv.getUint32(pos + 8, le);
      if (at + size > t.length) break;
      data = t.subarray(at, at + size);
    } else {
      data = t.subarray(pos + 8, pos + 8 + size);
    }
    if (size === 0) continue;
    out.set(dv.getUint16(pos, le), { type, data });
  }
  return out;
}

/** A text tag as Pillow returns it: ASCII -> latin-1 string without one trailing NUL; BYTE/UNDEFINED -> bytes. */
function textValue(e) {
  if (!e) return null;
  if (e.type === 2) {
    const d = e.data[e.data.length - 1] === 0 ? e.data.subarray(0, -1) : e.data;
    let s = '';
    for (const c of d) s += String.fromCharCode(c);
    return s;
  }
  if (e.type === 1 || e.type === 7) return e.data.slice();
  return null; // a number where text belongs: dates.py reads it as no value
}

/** The first value of an integer tag (Pillow keeps the first of a one-value tag stored with more), else null. */
function intValue(e, le) {
  if (!e) return null;
  const dv = new DataView(e.data.buffer, e.data.byteOffset, e.data.byteLength);
  switch (e.type) {
    case 3: return dv.getUint16(0, le);
    case 8: return dv.getInt16(0, le);
    case 4: case 13: return dv.getUint32(0, le);
    case 9: return dv.getInt32(0, le);
    case 16: return Number(dv.getBigUint64(0, le));
    default: return null;
  }
}

/** Fills meta's EXIF fields from a TIFF block (the bytes after "Exif\0\0"), the way Pillow's getexif() reads it. */
function readTiff(t, meta) {
  if (t.length < 8) return;
  const order = ascii(t, 0, 2);
  const magic = ascii(t, 2, 2);
  if ((order !== 'II' && order !== 'MM') || (magic !== '*\0' && magic !== '\0*')) return; // BigTIFF is not EXIF
  const le = order === 'II';
  const dv = new DataView(t.buffer, t.byteOffset, t.byteLength);
  const ifd0 = loadIfd(t, dv.getUint32(4, le), le);
  if (!ifd0.size) return;
  const sub = loadIfd(t, intValue(ifd0.get(TAG.exifIfd), le), le);
  meta.dates = [textValue(sub.get(TAG.dateTimeOriginal)), textValue(sub.get(TAG.dateTimeDigitized)),
    textValue(ifd0.get(TAG.dateTimeOriginal)), textValue(ifd0.get(TAG.dateTime))];
  meta.make = textValue(ifd0.get(TAG.make));
  meta.model = textValue(ifd0.get(TAG.model));
  meta.offsetTime = textValue(sub.get(TAG.offsetTimeOriginal));
  meta.gps = loadIfd(t, intValue(ifd0.get(TAG.gpsIfd), le), le).size > 0;
  meta.orientation = intValue(ifd0.get(TAG.orientation), le);
}

/** Pillow's Exif.load drops any number of leading "Exif\0\0" headers. Returns [bytes, bytes dropped]. */
function stripExifHeaders(b) {
  let skip = 0;
  while (b.length - skip >= 6 && isExifHeader(b, skip)) skip += 6;
  return [b.subarray(skip), skip];
}

const isExifHeader = (b, at) => b[at] === 0x45 && b[at + 1] === 0x78 && b[at + 2] === 0x69 && b[at + 3] === 0x66
  && b[at + 4] === 0 && b[at + 5] === 0;

// ---------------------------------------------------------------- JPEG

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

async function readJpeg(src, meta) {
  const exif = []; // every EXIF APP1 body in file order: Pillow joins them into one block
  let firstTiff = null;
  let sof = null;
  // The ranged slice is spent only while the frame size is still missing (an EXIF APP1 after SOF is not standard).
  const at = async (pos, n) => src.get(pos, n) || (sof ? null : src.need(pos, n));
  let pos = 2;
  while (pos < src.size) {
    const h = await at(pos, 2);
    if (!h) break;
    if (h[0] !== 0xff) { // junk between segments
      pos += 1;
      continue;
    }
    const marker = h[1];
    if (marker === 0xff) { // fill byte
      pos += 1;
      continue;
    }
    if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // EOI, start of scan: no more headers
    const lh = await at(pos + 2, 2);
    if (!lh) break;
    const len = u16be(lh, 0);
    if (len < 2) break;
    if (marker === 0xe1 && len >= 8) {
      const body = await at(pos + 4, len - 2);
      if (!body) break;
      if (isExifHeader(body, 0)) {
        if (firstTiff === null) firstTiff = pos + 4;
        exif.push(exif.length ? body.subarray(6) : body);
      }
    } else if (SOF.has(marker) && sof === null) {
      const s = await at(pos + 4, 5);
      if (!s) break;
      sof = [u16be(s, 3), u16be(s, 1)];
    }
    pos += 2 + len;
  }
  if (exif.length) {
    const joined = exif.length === 1 ? exif[0] : concat(exif);
    const [tiff, skip] = stripExifHeaders(joined);
    meta.tiffOffset = firstTiff + skip;
    readTiff(tiff, meta);
  }
  if (sof) {
    meta.stored = sof;
    const turned = meta.orientation >= 5 && meta.orientation <= 8; // Pillow's exif_transpose swaps w and h
    [meta.width, meta.height] = turned ? [sof[1], sof[0]] : sof;
  }
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- HEIF (HEIC, AVIF)

/** The child boxes of b[start, end): {type, start, body, end}. A box running past `end` ends the list. */
function children(b, start, end) {
  const out = [];
  let at = start;
  while (at + 8 <= end) {
    let size = u32be(b, at);
    let hdr = 8;
    if (size === 1) {
      if (at + 16 > end) break;
      size = uint(b, at + 8, 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < hdr || at + size > end) break;
    out.push({ type: ascii(b, at + 4, 4), start: at, body: at + hdr, end: at + size });
    at += size;
  }
  return out;
}

/** Finds the top-level meta box: [its bytes] or null. Box headers past the head cost the ranged slice. */
async function findMetaBox(src) {
  let pos = 0;
  while (pos + 8 <= src.size) {
    const h = await src.need(pos, Math.min(16, src.size - pos));
    if (!h || h.length < 8) return null;
    let size = u32be(h, 0);
    let hdr = 8;
    if (size === 1) {
      if (h.length < 16) return null;
      size = uint(h, 8, 8);
      hdr = 16;
    } else if (size === 0) {
      size = src.size - pos;
    }
    if (size < hdr) return null;
    if (ascii(h, 4, 4) === 'meta') {
      if (size > MAX_META_BOX) return null;
      const box = await src.need(pos, size);
      return box && { bytes: box, hdr };
    }
    pos += size;
  }
  return null;
}

/**
 * pitm, iinf, iloc, iref, ipco/ipma and idat of a meta box. A damaged child box is recorded in `error` and the
 * others are still read, so a broken iloc does not lose the size from iprp.
 */
function parseMeta(m, hdr) {
  const out = {
    primary: null, items: new Map(), locs: new Map(), refs: [], props: [], assoc: new Map(), idat: null, error: null,
  };
  for (const box of children(m, hdr + 4, m.length)) { // meta is a FullBox: 4 bytes of version and flags first
    try {
      parseMetaChild(m, box, out);
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      out.error = `${box.type}: ${err.message}`;
    }
  }
  return out;
}

function parseMetaChild(meta, box, out) {
  const m = meta.subarray(0, box.end); // reads past this box throw RangeError instead of reading its neighbour
  const v = uint(m, box.body, 1);
  const p = box.body + 4;
  if (box.type === 'pitm') {
    out.primary = uint(m, p, v === 0 ? 2 : 4);
  } else if (box.type === 'iinf') {
    for (const infe of children(m, p + (v === 0 ? 2 : 4), box.end)) {
      if (infe.type !== 'infe') continue;
      const iv = uint(m, infe.body, 1);
      if (iv < 2) continue; // versions 0 and 1 carry no item type
      const idSize = iv === 2 ? 2 : 4;
      const id = uint(m, infe.body + 4, idSize);
      const at = infe.body + 4 + idSize + 2; // after item_protection_index
      uint(m, at, 4);
      out.items.set(id, { type: ascii(m, at, 4) });
    }
  } else if (box.type === 'iloc') {
    parseIloc(m, box.body, box.end, out.locs);
  } else if (box.type === 'iref') {
    const idSize = v === 0 ? 2 : 4;
    for (const ref of children(m, p, box.end)) {
      const from = uint(m, ref.body, idSize);
      const n = uint(m, ref.body + idSize, 2);
      const to = [];
      for (let i = 0, q = ref.body + idSize + 2; i < n; i++, q += idSize) to.push(uint(m, q, idSize));
      out.refs.push({ type: ref.type, from, to });
    }
  } else if (box.type === 'iprp') {
    for (const part of children(m, box.body, box.end)) {
      if (part.type === 'ipco') out.props = children(m, part.body, part.end);
      else if (part.type === 'ipma') parseIpma(m, part.body, part.end, out.assoc);
    }
  } else if (box.type === 'idat') {
    out.idat = { start: box.body, end: box.end };
  }
}

/** iloc versions 0, 1 and 2: item id -> {method, extents: [[offset, length], ...]} (offsets with the base added). */
function parseIloc(m, start, end, locs) {
  const v = uint(m, start, 1);
  let q = start + 4;
  const sizes = uint(m, q, 2);
  const offSize = sizes >> 12;
  const lenSize = (sizes >> 8) & 15;
  const baseSize = (sizes >> 4) & 15;
  const indexSize = v === 1 || v === 2 ? sizes & 15 : 0;
  q += 2;
  const count = uint(m, q, v < 2 ? 2 : 4);
  q += v < 2 ? 2 : 4;
  for (let i = 0; i < count && q < end; i++) {
    const id = uint(m, q, v < 2 ? 2 : 4);
    q += v < 2 ? 2 : 4;
    let method = 0;
    if (v === 1 || v === 2) {
      method = uint(m, q, 2) & 15;
      q += 2;
    }
    q += 2; // data_reference_index
    const base = uint(m, q, baseSize);
    q += baseSize;
    const n = uint(m, q, 2);
    q += 2;
    const extents = [];
    for (let k = 0; k < n; k++) {
      q += indexSize;
      const off = uint(m, q, offSize);
      const len = uint(m, q + offSize, lenSize);
      q += offSize + lenSize;
      extents.push([base + off, len]);
    }
    locs.set(id, { method, extents });
  }
}

/** ipma: item id -> property indexes in association order (1-based into ipco, 0 = none). */
function parseIpma(m, start, end, assoc) {
  const v = uint(m, start, 1);
  const wide = (uint(m, start + 3, 1) & 1) === 1;
  let q = start + 4;
  const count = uint(m, q, 4);
  q += 4;
  for (let i = 0; i < count && q < end; i++) {
    const id = uint(m, q, v < 1 ? 2 : 4);
    q += v < 1 ? 2 : 4;
    const n = uint(m, q, 1);
    q += 1;
    const list = assoc.get(id) || [];
    for (let k = 0; k < n; k++) {
      list.push(wide ? uint(m, q, 2) & 0x7fff : uint(m, q, 1) & 0x7f);
      q += wide ? 2 : 1;
    }
    assoc.set(id, list);
  }
}

const CODECS = { hvc1: 'hevc', hev1: 'hevc', av01: 'av1', jpeg: 'jpeg' };

async function readHeif(src, meta) {
  const box = await findMetaBox(src);
  if (!box) return;
  const m = box.bytes;
  const info = parseMeta(m, box.hdr);
  meta.error = info.error;
  const primary = info.primary;

  // size: ispe, then the transformative properties (clap, irot) in association order, as libheif applies them
  const props = (info.assoc.get(primary) || []).map((i) => info.props[i - 1]).filter(Boolean);
  let size = null;
  for (const p of props) {
    if (p.type === 'ispe' && p.end - p.body >= 12) size = [u32be(m, p.body + 4), u32be(m, p.body + 8)];
  }
  meta.stored = size && [...size];
  for (const p of props) {
    if (p.type === 'clap' && p.end - p.body >= 16) {
      const wd = u32be(m, p.body + 4);
      const hd = u32be(m, p.body + 12);
      if (wd && hd) {
        meta.clap = [Math.floor(u32be(m, p.body) / wd), Math.floor(u32be(m, p.body + 8) / hd)];
        if (size) size = [...meta.clap];
      }
    } else if (p.type === 'irot' && p.end > p.body) {
      meta.irot = m[p.body] & 3;
      if (size && meta.irot % 2 === 1) size = [size[1], size[0]];
    }
  }
  if (size) [meta.width, meta.height] = size;

  // codec of the primary image (a grid or an overlay: of its first tile)
  let type = info.items.get(primary)?.type ?? null;
  if (type === 'grid' || type === 'iovl' || type === 'iden') {
    const dimg = info.refs.find((r) => r.type === 'dimg' && r.from === primary);
    type = dimg && dimg.to.length ? info.items.get(dimg.to[0])?.type ?? null : null;
  }
  meta.codec = type ? CODECS[type] || type.trim() : null;

  // EXIF: the Exif item that describes the primary image ('cdsc'), as libheif lists it, else any Exif item
  const exifIds = [...info.items].filter(([, it]) => it.type === 'Exif').map(([id]) => id);
  const linked = exifIds.filter((id) => info.refs.some((r) => r.type === 'cdsc' && r.from === id && r.to.includes(primary)));
  for (const id of [...linked, ...exifIds.filter((x) => !linked.includes(x))]) {
    const found = await exifItem(src, m, info, id);
    if (!found) continue;
    meta.tiffOffset = found.offset;
    readTiff(found.tiff, meta);
    break;
  }
}

/** The TIFF block of an Exif item, skipped as pillow-heif does, with its file offset (null inside idat). */
async function exifItem(src, m, info, id) {
  const loc = info.locs.get(id);
  if (!loc || !loc.extents.length || (loc.method !== 0 && loc.method !== 1)) return null;
  const parts = [];
  let fileStart = null;
  for (const [off, len0] of loc.extents) {
    if (loc.method === 1) { // offsets into the meta box's idat
      if (!info.idat) return null;
      const end = len0 ? info.idat.start + off + len0 : info.idat.end;
      if (info.idat.start + off > end || end > info.idat.end) return null;
      parts.push(m.subarray(info.idat.start + off, end));
    } else {
      const len = len0 || src.size - off; // length 0: to the end of the file
      if (len > MAX_EXIF_ITEM) return null;
      const b = await src.need(off, len);
      if (!b) return null;
      if (fileStart === null) fileStart = off;
      parts.push(b);
    }
  }
  const data = parts.length === 1 ? parts[0] : concat(parts);
  if (data.length < 4) return null;
  // pillow-heif: the first 4 bytes give the offset of the TIFF header after them, and an offset that leaves 4 bytes
  // or fewer falls back to 4. (It also keeps an "Exif\0\0" just before the header, which Pillow drops again: the same
  // as dropping the leading headers here.)
  let skip = u32be(data, 0) + 4;
  if (data.length - skip <= 4) skip = 4;
  const [tiff, dropped] = stripExifHeaders(data.subarray(skip));
  if (!tiff.length) return null;
  const single = loc.method === 0 && loc.extents.length === 1;
  return { tiff, offset: single ? fileStart + skip + dropped : null };
}
