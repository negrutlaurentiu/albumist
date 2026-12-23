// The print (or screen) files of an album, drawn on the phone with a canvas, as app/albumist/render.py's
// export_project writes them on the computer: the same files, names, pixel sizes, dpi tags, crop boxes, the 2 mm gap
// of a two-photo slot, skipped photos, low-resolution notes and album.txt (core/geometry.js decides all of that and
// is checked against Python). The pixels differ by design: canvas resampling instead of LANCZOS, 4:2:0 JPEG instead
// of 4:4:4, no ICC profile, and the source is the photo's master (at most 3000 px on its long edge, made at import).
//
// Memory, because a phone browser closes a page that takes too much:
// - files are drawn one at a time on ONE canvas, resized per file and shrunk to 0 x 0 at the end (iOS keeps a
//   canvas's memory until then);
// - each photo is decoded right before it is drawn and its ImageBitmap closed right after;
// - a file larger than 16,777,216 pixels (iOS Safari's canvas limit, 4096 x 4096) is drawn at a lower dpi with the
//   same print size (a screen image at fewer pixels), and reported in `reduced`; when the phone still fails to draw
//   or encode a file, it is tried again with half the pixels, down to 1 MP.

import {
  RENDER, exportJobs, exportSettings, cropBox, slotFileName, albumTxt, lowRes, photoById,
} from '../core/geometry.js';
import { setJpegDpi } from './jpegdpi.js';

export const MAX_CANVAS_PIXELS = 16_777_216;
export const MIN_CANVAS_PIXELS = 1_000_000;
export const JPEG_QUALITY = RENDER.jpeg_quality / 100;

/** A photo that cannot be drawn; reason is "missing" or "unreadable", as in render.py. */
export class PhotoError extends Error {
  constructor(reason, message, cause) {
    super(message || reason, cause ? { cause } : undefined);
    this.name = 'PhotoError';
    this.reason = reason;
  }
}

function codedError(code, message, cause) {
  const err = new Error(message, cause ? { cause } : undefined);
  err.code = code;
  return err;
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

const isAbort = (err, signal) => (signal && signal.aborted) || (err && err.name === 'AbortError');

// ---------------------------------------------------------------- decoding

/** Something drawImage takes as it is: an ImageBitmap, an <img>, a canvas (not a Blob). */
function isDrawable(src) {
  return !!src && typeof src === 'object' && !(typeof Blob !== 'undefined' && src instanceof Blob)
    && typeof src.width === 'number' && typeof src.height === 'number';
}

/**
 * Decodes a master (a Blob, or an ImageBitmap the caller hands over) upright, as {image, width, height, close()}.
 * createImageBitmap with the EXIF orientation applied; where that fails, an <img> (which browsers also turn
 * upright). Throws when neither can decode it (a HEIC on Android Chrome).
 */
export async function decodeMaster(src) {
  if (isDrawable(src)) {
    return { image: src, width: src.width, height: src.height, close: () => typeof src.close === 'function' && src.close() };
  }
  if (!(src instanceof Blob)) throw new TypeError('master: a Blob or an ImageBitmap is required');
  let first = null;
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(src, { imageOrientation: 'from-image' });
      return { image: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch (err) {
      first = err; // an engine that refuses the option or the file: the <img> path below decides
    }
  }
  if (typeof Image === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const url = URL.createObjectURL(src);
    const img = new Image();
    try {
      img.src = url;
      await img.decode();
    } catch (err) {
      URL.revokeObjectURL(url);
      throw first || err;
    }
    return {
      image: img, width: img.naturalWidth, height: img.naturalHeight,
      close: () => { URL.revokeObjectURL(url); img.removeAttribute('src'); },
    };
  }
  throw first || new Error('no image decoder');
}

// ---------------------------------------------------------------- the canvas

function newCanvas(w, h) {
  const doc = globalThis.document;
  if (doc && typeof doc.createElement === 'function') return doc.createElement('canvas');
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  throw new Error('no canvas');
}

/** The one canvas an export draws every file on. `given` is a canvas the caller supplies (tests, a worker). */
function createSurface(given) {
  let canvas = given || null;
  return {
    /** Sizes the canvas to w x h, white; returns its 2D context, or null when the phone cannot give one. */
    prepare(w, h) {
      if (!canvas) canvas = newCanvas(w, h);
      canvas.width = w;
      canvas.height = h;
      if (canvas.width !== w || canvas.height !== h) return null;
      const g = canvas.getContext('2d', { alpha: false });
      if (!g) return null;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, w, h);
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      return g;
    },
    encode(quality) {
      if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: 'image/jpeg', quality });
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    },
    release() {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    },
  };
}

/**
 * Draws the photo turned clockwise by rot and cropped to `box` (in the turned photo's pixels) into rect, as
 * render.fill + paste do: the turned photo is never built, the source rectangle is mapped back to the photo instead.
 */
export function drawTile(g, image, w, h, rot, box, rect) {
  const [u0, v0, u1, v1] = box;
  const [left, top, right, bottom] = rect;
  const tw = right - left;
  const th = bottom - top;
  let sx, sy, sw, sh;
  if (rot === 90) [sx, sy, sw, sh] = [v0, h - u1, v1 - v0, u1 - u0];
  else if (rot === 180) [sx, sy, sw, sh] = [w - u1, h - v1, u1 - u0, v1 - v0];
  else if (rot === 270) [sx, sy, sw, sh] = [w - v1, u0, v1 - v0, u1 - u0];
  else [sx, sy, sw, sh] = [u0, v0, u1 - u0, v1 - v0];
  const [dw, dh] = rot === 90 || rot === 270 ? [th, tw] : [tw, th];
  g.save();
  g.translate(left + tw / 2, top + th / 2);
  if (rot) g.rotate((rot * Math.PI) / 180);
  g.drawImage(image, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
  g.restore();
}

// ---------------------------------------------------------------- one file

/** The same album at a lower dpi (print) or scale (screen), so a file fits `budget` pixels. */
function variantFormat(fmt, settings, scale) {
  if (!settings.px) return { ...fmt, dpi: Math.max(1, Math.floor(settings.dpi * scale)) };
  const s = (v) => Number(v) * scale;
  return {
    ...fmt,
    page: { ...fmt.page, w: s(fmt.page.w), h: s(fmt.page.h) },
    slots: (fmt.slots || []).map((sl) => ({ ...sl, x: s(sl.x), y: s(sl.y), w: s(sl.w), h: s(sl.h) })),
  };
}

const sameJob = (a, b) => a.kind === b.kind && a.page === b.page && a.slot === b.slot;

/** `job` itself when it fits `budget` pixels, else the same file from a smaller variant of the album. */
function fitJob(env, job, budget) {
  const [w, h] = job.size;
  if (w * h <= budget) return { job, reduced: null };
  const fmt = env.project.format;
  const settings = exportSettings(fmt);
  let scale = Math.sqrt(budget / (w * h));
  for (let tries = 0; tries < 60; tries++, scale *= 0.97) {
    const variant = variantFormat(fmt, settings, scale);
    const key = settings.px ? `s${scale}` : `d${variant.dpi}`;
    let jobs = env.variants.get(key);
    if (!jobs) {
      jobs = exportJobs({ ...env.project, format: variant }, env.photos, env.lang);
      env.variants.set(key, jobs);
    }
    const smaller = jobs.find((j) => sameJob(j, job));
    if (smaller && smaller.size[0] * smaller.size[1] <= budget) {
      return { job: smaller, reduced: { from: [...job.size], to: [...smaller.size], from_dpi: job.dpi, dpi: smaller.dpi } };
    }
  }
  throw codedError('render_failed', `page ${job.page + 1}: cannot fit ${w} x ${h} px in ${budget} px`);
}

async function loadSource(env, id, photo) {
  let master;
  try {
    master = await env.getMaster(id, photo);
  } catch (err) {
    if (isAbort(err, env.signal)) throw err;
    throw new PhotoError(err && err.reason === 'unreadable' ? 'unreadable' : 'missing', String(err && err.message), err);
  }
  if (!master) throw new PhotoError('missing', `no master for ${id}`);
  try {
    return await env.decode(master);
  } catch (err) {
    throw new PhotoError('unreadable', String(err && err.message), err);
  }
}

/** Draws and encodes one job. {failed: true} when the canvas could not be made or encoded (low memory). */
async function drawJob(env, job) {
  const { signal } = env;
  const [cw, ch] = job.size;
  let g;
  try {
    g = env.surface.prepare(cw, ch);
  } catch (err) {
    return { failed: true, error: err };
  }
  if (!g) return { failed: true };
  const skipped = [];
  const low = [];
  const listing = [];
  const stems = [];
  for (const d of job.draws) {
    checkAbort(signal);
    const pageNo = job.page + 1;
    const slotNo = d.slot + 1;
    if (d.skipped) {
      skipped.push({ page: pageNo, slot: slotNo, name: d.photo, reason: d.skipped });
      continue;
    }
    const photo = photoById(env.photos, d.photo);
    const name = Object.prototype.hasOwnProperty.call(photo, 'name') ? photo.name : d.stem;
    if (photo.undecodable) { // a placeholder the import could not open on this phone (HEIC on Android): no master
      skipped.push({ page: pageNo, slot: slotNo, name, reason: 'unreadable' });
      continue;
    }
    let src;
    try {
      src = await loadSource(env, d.photo, photo);
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      console.warn(`export: skipping ${d.stem} on page ${pageNo} slot ${slotNo}: ${err.reason}`, err.cause || err);
      skipped.push({ page: pageNo, slot: slotNo, name, reason: err.reason || 'unreadable' });
      continue;
    }
    try {
      const [left, top, right, bottom] = d.rect;
      const tw = right - left;
      const th = bottom - top;
      const turned = d.rot === 90 || d.rot === 270;
      const box = cropBox(turned ? src.height : src.width, turned ? src.width : src.height, tw, th, d.pos);
      drawTile(g, src.image, src.width, src.height, d.rot, box, d.rect);
      const note = lowRes(box[2] - box[0], tw, job.dpi, env.px);
      if (note) low.push({ page: pageNo, slot: slotNo, name, ...note });
      listing.push([pageNo, slotNo, photo]);
      stems.push(d.stem);
    } finally {
      src.close();
    }
  }
  if (!stems.length) return { file: null, skipped, low, listing };
  let blob;
  try {
    blob = await env.surface.encode(JPEG_QUALITY);
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    return { failed: true, error: err };
  }
  if (!blob || !blob.size) return { failed: true };
  const fileName = job.kind === 'side' ? job.file : slotFileName(env.lang, job.page + 1, job.slot + 1, stems);
  const file = { name: fileName, blob: await setJpegDpi(blob, job.dpi), size: [cw, ch], dpi: job.dpi, kind: 'image' };
  return { file, skipped, low, listing };
}

/** One job, smaller until the phone manages it. */
async function renderJob(env, job, maxPixels) {
  let budget = maxPixels;
  for (;;) {
    const { job: fitted, reduced } = fitJob(env, job, budget);
    const out = await drawJob(env, fitted);
    if (!out.failed) return { ...out, reduced };
    const pixels = fitted.size[0] * fitted.size[1];
    const next = Math.floor(Math.min(budget, pixels) / 2);
    if (next < MIN_CANVAS_PIXELS) {
      throw codedError('render_failed', `page ${job.page + 1}: the phone could not draw ${pixels} px`, out.error);
    }
    console.warn(`export: page ${job.page + 1} failed at ${fitted.size.join(' x ')} px; trying ${next} px`, out.error);
    budget = next;
  }
}

// ---------------------------------------------------------------- the album

/**
 * Renders every file of the album, one at a time.
 *   project    {name, format, pages, photos}; photos (the index, id -> photo) may also be passed on its own
 *   getMaster  async (photoId, photo) => Blob | ImageBitmap | null: the photo's master (null: missing; a thrown
 *              error with reason "unreadable" marks it unreadable, any other error missing). A photo whose index
 *              entry says `undecodable` (import/ingest.js) is skipped as unreadable without asking for it.
 *   onFile     async ({name, blob, size, dpi, kind}) => void, awaited before the next file is drawn, so the caller
 *              can put each file in the ZIP right away; without it the files come back in `output`
 *   onProgress (done, total) after each file
 *   pages      0-based page indexes to render (default: all); album.txt only comes with a whole album
 * Resolves to {files, total, skipped, low_res, reduced[, output]}, entries as render.export_project reports them
 * (page/slot 1-based); reduced: [{page, slot, name, from: [w, h], to: [w, h], from_dpi, dpi}].
 */
export async function exportAlbum(project, {
  photos = project.photos, lang = 'ro', getMaster, onFile = null, onProgress = null, signal = null,
  maxPixels = MAX_CANVAS_PIXELS, canvas = null, decode = decodeMaster, now = new Date(), pages = null,
} = {}) {
  if (typeof getMaster !== 'function') throw new TypeError('exportAlbum: getMaster(photoId, photo) is required');
  const l = lang === 'en' ? 'en' : 'ro';
  const fmt = project.format || {};
  let jobs = exportJobs(project, photos, l);
  if (pages) jobs = jobs.filter((j) => pages.includes(j.page));
  const env = {
    project, photos, lang: l, getMaster, decode, signal, px: exportSettings(fmt).px,
    surface: createSurface(canvas), variants: new Map(),
  };
  const result = { files: 0, total: jobs.length, skipped: [], low_res: [], reduced: [] };
  const listing = [];
  const output = [];
  const emit = onFile || (async (f) => { output.push(f); });
  try {
    if (onProgress) onProgress(0, jobs.length);
    for (let i = 0; i < jobs.length; i++) {
      checkAbort(signal);
      const out = await renderJob(env, jobs[i], maxPixels);
      result.skipped.push(...out.skipped);
      result.low_res.push(...out.low);
      listing.push(...out.listing);
      if (out.file) {
        if (out.reduced) {
          const slot = jobs[i].kind === 'slot' ? jobs[i].slot + 1 : null;
          result.reduced.push({ page: jobs[i].page + 1, slot, name: out.file.name, ...out.reduced });
        }
        result.files += 1;
        await emit(out.file);
      }
      if (onProgress) onProgress(i + 1, jobs.length);
    }
  } finally {
    env.surface.release();
  }
  if (!pages) {
    const txt = albumTxt(project, fmt, l, { listing, skipped: result.skipped, low_res: result.low_res, px: env.px }, now);
    await emit({ name: 'album.txt', blob: new Blob([txt], { type: 'text/plain;charset=utf-8' }), kind: 'text' });
  }
  if (!onFile) result.output = output;
  return result;
}

/** The files of one page (0-based): a photobook or screen page is one file, a pockets page one file per print. */
export async function renderPage(project, pageIndex, getMaster, opts = {}) {
  const res = await exportAlbum(project, { ...opts, getMaster, onFile: null, pages: [pageIndex] });
  return res.output;
}
