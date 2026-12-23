// Writes the print resolution into a JPEG made by canvas.toBlob, as the desktop's Pillow export does with
// dpi=(300, 300). A canvas JPEG carries no usable density (Chrome writes a JFIF "aspect ratio only" header, Safari
// 72 dpi), and some print labs and photobook editors size a photo from that tag.
//
// Only the header changes: the JFIF APP0 density is set to `dpi` pixels per inch (a JFIF segment is inserted right
// after SOI when the file has none), and an Exif APP1's IFD0 XResolution / YResolution / ResolutionUnit, when they
// are present, are set to the same value in place. The image data is not read or copied: the patched header and the
// untouched rest of the Blob become a new Blob.

const SOI = 0xd8;
const SOS = 0xda;
const EOI = 0xd9;
const APP0 = 0xe0;
const APP1 = 0xe1;
const HEAD_BYTES = 128 * 1024; // more than any header a canvas writes; a longer header is read in full

/** JFIF APP0 for `dpi` pixels per inch: version 1.01, no thumbnail. */
export function jfifSegment(dpi) {
  return new Uint8Array([
    0xff, APP0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01,
    dpi >> 8, dpi & 0xff, dpi >> 8, dpi & 0xff, 0x00, 0x00,
  ]);
}

function checkDpi(dpi) {
  if (!Number.isInteger(dpi) || dpi < 1 || dpi > 0xffff) throw new RangeError(`dpi: must be a whole number 1..65535, got ${dpi}`);
}

/**
 * The marker segments before the image data: {segments: [{marker, start, length}], end} where start is the 0xFF
 * byte, length counts the whole segment (marker + length field + payload) and end is where SOS (or EOI) starts.
 * Throws on a file that is not a JPEG, or (RangeError) whose header is cut off inside `bytes`; with headerOnly,
 * bytes that end between two segments are a complete header (patchJpegDpi's output).
 */
export function jpegSegments(bytes, { headerOnly = false } = {}) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== SOI) throw new Error('jpeg: not a JPEG (no SOI)');
  const segments = [];
  let i = 2;
  for (;;) {
    if (headerOnly && i === bytes.length) return { segments, end: i };
    if (i >= bytes.length) throw new RangeError('jpeg: header goes past the bytes read');
    if (bytes[i] !== 0xff) throw new Error(`jpeg: no marker at byte ${i}`);
    let m = i + 1;
    while (m < bytes.length && bytes[m] === 0xff) m++; // fill bytes
    if (m >= bytes.length) throw new RangeError('jpeg: header goes past the bytes read');
    const marker = bytes[m];
    const start = m - 1;
    if (marker === SOS || marker === EOI) return { segments, end: start };
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { // stand-alone markers carry no length
      i = m + 1;
      continue;
    }
    if (m + 2 >= bytes.length) throw new RangeError('jpeg: header goes past the bytes read');
    const len = (bytes[m + 1] << 8) | bytes[m + 2];
    if (len < 2) throw new Error(`jpeg: bad segment length at byte ${start}`);
    const length = 2 + len;
    if (start + length > bytes.length) throw new RangeError('jpeg: header goes past the bytes read');
    segments.push({ marker, start, length });
    i = start + length;
  }
}

const isJfif = (b, s) => s.marker === APP0 && s.length >= 18
  && b[s.start + 4] === 0x4a && b[s.start + 5] === 0x46 && b[s.start + 6] === 0x49 && b[s.start + 7] === 0x46
  && b[s.start + 8] === 0x00;
const isExif = (b, s) => s.marker === APP1 && s.length >= 18
  && b[s.start + 4] === 0x45 && b[s.start + 5] === 0x78 && b[s.start + 6] === 0x69 && b[s.start + 7] === 0x66
  && b[s.start + 8] === 0x00 && b[s.start + 9] === 0x00;

/** Sets IFD0's XResolution/YResolution (dpi/1) and ResolutionUnit (2 = inch) in place; tags it lacks stay absent. */
function patchExif(b, seg, dpi) {
  const tiff = seg.start + 10;
  const end = seg.start + seg.length;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const order = view.getUint16(tiff);
  if (order !== 0x4949 && order !== 0x4d4d) return false;
  const le = order === 0x4949;
  if (view.getUint16(tiff + 2, le) !== 42) return false;
  const ifd = tiff + view.getUint32(tiff + 4, le);
  if (ifd + 2 > end) return false;
  const n = view.getUint16(ifd, le);
  if (ifd + 2 + n * 12 > end) return false;
  let changed = false;
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    const tag = view.getUint16(e, le);
    const type = view.getUint16(e + 2, le);
    const count = view.getUint32(e + 4, le);
    if ((tag === 0x011a || tag === 0x011b) && type === 5 && count === 1) { // RATIONAL, stored at an offset
      const at = tiff + view.getUint32(e + 8, le);
      if (at + 8 > end) continue;
      view.setUint32(at, dpi, le);
      view.setUint32(at + 4, 1, le);
      changed = true;
    } else if (tag === 0x0128 && type === 3 && count === 1) { // SHORT, stored in the entry
      view.setUint16(e + 8, 2, le);
      changed = true;
    }
  }
  return changed;
}

/**
 * The patched header: `head` holds at least every segment before SOS (see jpegSegments). Returns
 * {bytes, consumed}: write `bytes`, then the original file from offset `consumed` on.
 */
export function patchJpegDpi(head, dpi) {
  checkDpi(dpi);
  const { segments, end } = jpegSegments(head);
  const b = head.slice(0, end); // a copy: the caller's bytes stay as they were
  let jfif = false;
  for (const s of segments) {
    if (isJfif(b, s)) {
      b[s.start + 11] = 1; // units: dots per inch
      b[s.start + 12] = dpi >> 8;
      b[s.start + 13] = dpi & 0xff;
      b[s.start + 14] = dpi >> 8;
      b[s.start + 15] = dpi & 0xff;
      jfif = true;
    } else if (isExif(b, s)) {
      patchExif(b, s, dpi);
    }
  }
  if (jfif) return { bytes: b, consumed: end };
  const out = new Uint8Array(end + 18); // JFIF goes right after SOI
  out.set(b.subarray(0, 2), 0);
  out.set(jfifSegment(dpi), 2);
  out.set(b.subarray(2), 20);
  return { bytes: out, consumed: end };
}

/**
 * What a JPEG header (or a whole file) says about its resolution: {jfif: {units, x, y} | null,
 * exif: {x, y, unit} | null}; an Exif value that points outside its segment reads as null.
 */
export function readJpegDpi(bytes) {
  const { segments } = jpegSegments(bytes, { headerOnly: true });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let jfif = null;
  let exif = null;
  for (const s of segments) {
    if (!jfif && isJfif(bytes, s)) {
      jfif = { units: bytes[s.start + 11], x: view.getUint16(s.start + 12), y: view.getUint16(s.start + 14) };
    } else if (!exif && isExif(bytes, s)) {
      exif = readExifResolution(view, s);
    }
  }
  return { jfif, exif };
}

function readExifResolution(view, seg) {
  const tiff = seg.start + 10;
  const end = seg.start + seg.length;
  const out = { x: null, y: null, unit: null };
  const order = view.getUint16(tiff);
  if (order !== 0x4949 && order !== 0x4d4d) return out;
  const le = order === 0x4949;
  const ifd = tiff + view.getUint32(tiff + 4, le);
  if (ifd + 2 > end) return out;
  const n = view.getUint16(ifd, le);
  for (let k = 0; k < n && ifd + 2 + (k + 1) * 12 <= end; k++) {
    const e = ifd + 2 + k * 12;
    const tag = view.getUint16(e, le);
    if (tag === 0x011a || tag === 0x011b) {
      const at = tiff + view.getUint32(e + 8, le);
      if (at + 8 <= end) out[tag === 0x011a ? 'x' : 'y'] = view.getUint32(at, le) / view.getUint32(at + 4, le);
    } else if (tag === 0x0128) out.unit = view.getUint16(e + 8, le);
  }
  return out;
}

/** A copy of the JPEG Blob that says `dpi` pixels per inch. Resolves to a Blob of type image/jpeg. */
export async function setJpegDpi(blob, dpi) {
  checkDpi(dpi);
  let n = Math.min(blob.size, HEAD_BYTES);
  for (;;) {
    const head = new Uint8Array(await blob.slice(0, n).arrayBuffer());
    try {
      const { bytes, consumed } = patchJpegDpi(head, dpi);
      return new Blob([bytes, blob.slice(consumed)], { type: 'image/jpeg' });
    } catch (err) {
      // a header longer than the first read (a large Exif or ICC block): read more, up to the whole file
      if (!(err instanceof RangeError) || n >= blob.size) throw err;
      n = Math.min(blob.size, n * 4);
    }
  }
}
