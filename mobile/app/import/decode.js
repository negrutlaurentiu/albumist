// Turning one picked image file into what the phone keeps (spec §4): a master (the original bytes when its long edge
// is MASTER_EDGE px or less and this browser decodes it, else a JPEG at q 0.92 scaled to MASTER_EDGE), a THUMB_EDGE
// thumbnail and a 64-bit difference hash for duplicate detection.
//
// Memory: a 50 MP photo decodes to 200 MB, so the decode asks the browser for the scaled size directly
// (createImageBitmap resizeWidth, applied after the EXIF orientation in Chrome); a browser that ignores the option
// returns the full image, which is then scaled on a canvas. One photo at a time; bitmaps closed and canvases emptied
// after each one (iOS frees canvas memory only when its size is set to 0).
//
// HEIC: Safari decodes it, Chrome on Android does not. A file this browser cannot decode throws DecodeError with a
// reason ("heic", "unsupported", "corrupt", "not_image"), which ingest turns into a message for that file.

export const MASTER_EDGE = 3000;
export const THUMB_EDGE = 400;
export const MASTER_QUALITY = 0.92;
export const THUMB_QUALITY = 0.82;
export const HEAD_BYTES = 256 * 1024;     // what header parsing reads (the EXIF reader reads the same span)
const MAX_CANVAS_PIXELS = 16000000;       // under iOS Safari's 16,777,216 px canvas limit

// Formats whose original bytes are kept as the master when small enough: what every phone browser that decoded it
// once decodes again at export.
const KEEP_KINDS = new Set(['jpeg', 'png', 'webp', 'heic', 'avif']);
// Formats a photo can arrive in from a phone, a camera or a messenger (the desktop's SUPPORTED_EXT, plus what a
// picker may hand over). A file of one of these that does not decode is "undecodable", not "not an image".
export const IMAGE_KINDS = new Set(['jpeg', 'png', 'webp', 'heic', 'avif', 'tiff', 'gif', 'bmp']);

export class DecodeError extends Error {
  constructor(reason, detail = '') {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = 'DecodeError';
    this.reason = reason;
  }
}

const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));

/** The image format from the first bytes of a file: jpeg png webp gif bmp tiff heic avif, else "unknown". */
export function sniffKind(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG') return 'png';
  if (b.length >= 6 && ascii(b, 0, 4) === 'GIF8') return 'gif';
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'webp';
  if (b.length >= 4 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0)
      || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a))) return 'tiff';
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') {
    const size = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    const end = Math.min(b.length, Math.max(16, size));
    const brands = [ascii(b, 8, 4)];
    for (let i = 16; i + 4 <= end; i += 4) brands.push(ascii(b, i, 4));
    if (brands.some((x) => x === 'avif' || x === 'avis')) return 'avif';
    if (brands.some((x) => ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(x))) return 'heic';
    return 'unknown';
  }
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  return 'unknown';
}

/**
 * The stored pixel size {w, h} from a file's first bytes (before any EXIF orientation), or null when the header does
 * not say within the bytes given. JPEG (SOF marker), PNG, GIF, WebP (VP8, VP8L, VP8X) and BMP.
 */
export function headerSize(bytes, kind = sniffKind(bytes)) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const u16be = (i) => (b[i] << 8) | b[i + 1];
  const u16le = (i) => b[i] | (b[i + 1] << 8);
  const u24le = (i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
  const u32be = (i) => (((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0);
  const ok = (w, h) => (w > 0 && h > 0 ? { w, h } : null);
  if (kind === 'jpeg') {
    let i = 2;
    while (i + 4 <= b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m === 0xff) { i += 1; continue; }                 // fill byte
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m === 0xd9 || m === 0xda) return null;            // end of image / start of scan before any frame
      const len = u16be(i + 2);
      if (len < 2) return null;
      // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC)
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        if (i + 9 > b.length) return null;
        return ok(u16be(i + 7), u16be(i + 5));
      }
      i += 2 + len;
    }
    return null;
  }
  if (kind === 'png') return b.length >= 24 && ascii(b, 12, 4) === 'IHDR' ? ok(u32be(16), u32be(20)) : null;
  if (kind === 'gif') return b.length >= 10 ? ok(u16le(6), u16le(8)) : null;
  if (kind === 'bmp') {
    if (b.length < 26) return null;
    const w = (b[18] | (b[19] << 8) | (b[20] << 16) | (b[21] << 24));
    const h = (b[22] | (b[23] << 8) | (b[24] << 16) | (b[25] << 24));
    return ok(Math.abs(w), Math.abs(h));
  }
  if (kind === 'webp') {
    if (b.length < 30) return null;
    const chunk = ascii(b, 12, 4);
    if (chunk === 'VP8X') return ok(u24le(24) + 1, u24le(27) + 1);
    if (chunk === 'VP8 ') return b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a ? ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff) : null;
    if (chunk === 'VP8L') {
      if (b[20] !== 0x2f) return null;
      const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
      return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
  }
  return null;
}

/** The size once EXIF orientation is applied: orientations 5..8 turn the photo a quarter, swapping w and h. */
export function uprightSize(size, orientation) {
  if (!size) return null;
  const o = Number(orientation) || 1;
  return o >= 5 && o <= 8 ? { w: size.h, h: size.w } : { w: size.w, h: size.h };
}

/** The size that fits `edge` on its long side, never larger than the input: {w, h, scale}. */
export function fitWithin(w, h, edge) {
  const long = Math.max(w, h);
  if (!(long > edge)) return { w, h, scale: 1 };
  const scale = edge / long;
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)), scale };
}

/**
 * The 64-bit difference hash (16 hex) of a 9x8 RGBA image, as the desktop's library._dhash computes it on a 9x8
 * grey image: bit = (pixel > its right neighbour), rows top to bottom. Grey uses Pillow's "L" weights.
 */
export function dhashFromRgba(rgba) {
  if (!rgba || rgba.length < 9 * 8 * 4) throw new TypeError('dhash needs 9x8 RGBA pixels');
  const grey = new Array(72);
  for (let i = 0; i < 72; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    grey[i] = Math.floor((r * 299 + g * 587 + b * 114 + 500) / 1000);
  }
  let hex = '';
  for (let row = 0; row < 8; row++) {
    let byte = 0;
    for (let col = 0; col < 8; col++) byte = (byte << 1) | (grey[row * 9 + col] > grey[row * 9 + col + 1] ? 1 : 0);
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Why a file of this format did not decode. */
export function reasonFor(kind) {
  if (kind === 'heic') return 'heic';
  if (kind === 'tiff' || kind === 'avif' || kind === 'bmp') return 'unsupported';
  if (IMAGE_KINDS.has(kind)) return 'corrupt';
  return 'not_image';
}

// ---------------------------------------------------------------- browser part

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') {
    const c = new OffscreenCanvas(w, h);
    if (c.getContext('2d')) return c;
  }
  if (typeof document === 'undefined') throw new DecodeError('unsupported', 'no canvas in this context');
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function freeCanvas(c) {
  if (c) {
    c.width = 0;
    c.height = 0;
  }
}

function toBlob(canvas, quality) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: 'image/jpeg', quality });
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new DecodeError('corrupt', 'the canvas gave no JPEG'))), 'image/jpeg', quality);
  });
}

/** Draw `src` scaled to w x h onto a new canvas, halving in steps so a big reduction stays smooth. */
function drawScaled(src, sw, sh, w, h) {
  let cur = src, cw = sw, ch = sh, tmp = null;
  while (cw / 2 >= w * 1.0001 && ch / 2 >= h * 1.0001) {
    let nw = Math.max(w, Math.round(cw / 2)), nh = Math.max(h, Math.round(ch / 2));
    if (nw * nh > MAX_CANVAS_PIXELS) { // iOS draws nothing on a canvas over 16.7 MP
      const k = Math.sqrt(MAX_CANVAS_PIXELS / (nw * nh));
      nw = Math.max(w, Math.floor(nw * k));
      nh = Math.max(h, Math.floor(nh * k));
    }
    const c = makeCanvas(nw, nh);
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
    freeCanvas(tmp);
    tmp = c;
    cur = c;
    cw = nw;
    ch = nh;
  }
  const out = makeCanvas(w, h);
  const g = out.getContext('2d');
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.fillStyle = '#ffffff'; // a transparent PNG becomes a photo on white, as it prints
  g.fillRect(0, 0, w, h);
  g.drawImage(cur, 0, 0, cw, ch, 0, 0, w, h);
  freeCanvas(tmp);
  return out;
}

/** Decode with an <img> where createImageBitmap is missing (old Safari). */
async function decodeWithImg(blob) {
  if (typeof Image === 'undefined' || typeof URL === 'undefined') throw new DecodeError('unsupported', 'no image decoder here');
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  try {
    await img.decode();
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
  return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
}

async function decodeBitmap(blob, resizeWidth) {
  if (typeof createImageBitmap !== 'function') return decodeWithImg(blob);
  const opts = resizeWidth ? { resizeWidth, resizeQuality: 'high', imageOrientation: 'from-image' } : { imageOrientation: 'from-image' };
  let bmp;
  try {
    bmp = await createImageBitmap(blob, opts);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    bmp = await createImageBitmap(blob); // an engine that rejects the options dictionary
  }
  return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
}

/**
 * Decode one picked file and make its master, thumbnail and hash.
 * `kind` is sniffKind of its first bytes; `size` the upright pixel size when the header told it (else null).
 * Resolves with {master: Blob, thumb: Blob, w, h (the master's upright size), srcW, srcH (the original's), dhash,
 * kept (the master is the original bytes)}. `encode: false` leaves the master out (null) and saves its compression: for a
 * photo whose original stays within reach. The rest is the same. Rejects with DecodeError when this browser cannot decode the file.
 */
export async function makeImages(file, {
  kind = 'unknown', size = null, masterEdge = MASTER_EDGE, thumbEdge = THUMB_EDGE, encode = true,
} = {}) {
  const target = size ? fitWithin(size.w, size.h, masterEdge) : null;
  const resizeWidth = target && target.scale < 1 ? target.w : 0;
  let dec;
  try {
    dec = await decodeBitmap(file, resizeWidth);
  } catch (err) {
    throw new DecodeError(reasonFor(kind), err && err.message);
  }
  const canvases = [];
  try {
    if (!(dec.width > 0 && dec.height > 0)) throw new DecodeError(reasonFor(kind), 'decoded to an empty image');
    const m = fitWithin(dec.width, dec.height, masterEdge);
    const kept = !resizeWidth && m.scale === 1 && KEEP_KINDS.has(kind);
    let master = null;
    let base = dec.source, bw = dec.width, bh = dec.height;   // what the thumbnail is drawn from
    if (kept) {
      if (encode) master = file.slice(0, file.size, file.type || 'image/jpeg');
    } else {
      const mc = drawScaled(dec.source, dec.width, dec.height, m.w, m.h);
      canvases.push(mc);
      if (encode) master = await toBlob(mc, MASTER_QUALITY);
      base = mc;
      bw = m.w;
      bh = m.h;
    }
    const tsz = fitWithin(m.w, m.h, thumbEdge);
    const tc = drawScaled(base, bw, bh, tsz.w, tsz.h);
    canvases.push(tc);
    const thumb = await toBlob(tc, THUMB_QUALITY);
    const hc = makeCanvas(9, 8);
    canvases.push(hc);
    const hg = hc.getContext('2d', { willReadFrequently: true });
    hg.imageSmoothingEnabled = true;
    hg.imageSmoothingQuality = 'high';
    hg.drawImage(tc, 0, 0, tsz.w, tsz.h, 0, 0, 9, 8);
    const dhash = dhashFromRgba(hg.getImageData(0, 0, 9, 8).data);
    let src = { w: dec.width, h: dec.height };
    if (size && resizeWidth) {
      // decoded at a reduced size: the original's size is the header's, turned like the decoded image
      src = (dec.width >= dec.height) === (size.w >= size.h) ? size : { w: size.h, h: size.w };
    }
    return { master, thumb, w: m.w, h: m.h, srcW: src.w, srcH: src.h, dhash, kept };
  } finally {
    dec.close();
    for (const c of canvases) freeCanvas(c);
  }
}
