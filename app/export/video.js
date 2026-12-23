// The slideshow as an MP4 made on the phone: core/slideshow-core.js says what every frame shows (checked against the
// desktop's video.py), this module draws those frames on a canvas, encodes them with WebCodecs (H.264, no audio) and
// muxes them with the vendored Mediabunny (vendor/mediabunny.min.mjs, MPL-2.0, unmodified). Nothing leaves the phone.
//
// - Support: videoSupport() asks VideoEncoder.isConfigSupported for every resolution through a codec ladder (High,
//   Main, Baseline at the level the size and fps need). The feature is shown only when 1080p or 720p passes; phones
//   that fail are told to make the video in Albumist on the computer. No MediaRecorder fallback.
// - Before the real run, the chosen codec encodes one frame (a listed encoder can still fail to open), like the
//   desktop's _encoder_works; the next rung of the ladder is tried when it does not.
// - Frames are deterministic: frame n is drawn from frameState(timeline, n / fps) only, on one reused canvas.
// - Memory: each photo is decoded once (one decode at a time), cut to the part its clip ever shows at the detail the
//   most zoomed moment needs (video.Renderer._build_clip), and its full decode closed at once; at most MAX_LAYERS
//   prepared photos are kept (the two a transition shows and the next one). The MP4 is written with Mediabunny's
//   "reserve" fast start into a list of Blob parts (BlobSink), not one growing ArrayBuffer, so the browser can keep
//   the finished parts out of the page's memory.
// - The bit rate is the desktop's 0.2 bits per pixel per frame, capped at 5 Mbps (a 5-minute 1080p film is ~190 MB).
//
// Pixels differ from the desktop's by design (canvas resampling and blur, the phone's fonts); geometry, timing and
// what each frame shows do not.

import {
  activeAt, clampTime, clipRectAt, constants, coverBox, frameCount, frameState, normRot, photoBox, segmentsOf,
  slidePixels, sourceCut, sourcePlan, sourceRect,
} from '../core/slideshow-core.js';
import { pyRound } from '../core/pyrt.js';
import { safeName } from '../core/geometry.js';
import { decodeMaster, drawTile } from './render.js';

export const MAX_BITRATE = 5_000_000;
export const MIN_BITRATE = 1_000_000;
export const BITS_PER_PIXEL = 0.2;      // video._bit_rate
export const KEYFRAME_SECONDS = 2;      // the desktop's gop_size = fps * 2
export const MAX_LAYERS = 3;            // prepared photos kept at once
export const PREFETCH_SECONDS = 1;      // start preparing the photos that show this much later
export const MIN_FILE_BYTES = 1024;     // an encoder that failed after flush() can leave a near-empty file
export const SUPPORT_KEYS = Object.freeze(['1080p', '720p']); // the feature shows when one of these encodes
const ENCODE_QUEUE_MAX = 3;
const MUX_QUEUE_MAX = 8;
const SINK_CHUNK = 4 * 1024 * 1024;
const MEDIABUNNY_URL = new URL('../vendor/mediabunny.min.mjs', import.meta.url).href;

// The phone's fonts in the desktop's order (video.py FONT_CANDIDATES: Georgia for the title, Avenir Next / Segoe UI
// for the rest); nothing is downloaded.
const FONT_SERIF = 'Georgia, "Noto Serif", "Times New Roman", serif';
const FONT_SANS = '"Avenir Next", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
// video.py's _caption_text / _title_text numbers that are local there (so not in formats.json); keep them in step.
const CAPTION = { sigma: 0.125, offset: 0.06, weight: 500 };
const TITLE = {
  size: 0.07, floor: 0.035, maxWidth: 0.8, lineHeight: 1.2, subSize: 0.026, tracking: 0.18, gap: 0.024, rule: 0.06,
  ruleAlpha: 140 / 255, subAlpha: 204 / 255, shadowSigma: 0.012, shadowAlpha: 0.5,
};

function codedError(code, message, cause) {
  const err = new Error(message, cause ? { cause } : undefined);
  err.code = code;
  return err;
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

const isAbort = (err) => !!err && err.name === 'AbortError';
const rgb = (c) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;

// ---------------------------------------------------------------- codecs

// H.264 levels (Table A-1): [level_idc, max macroblocks per second, max frame size in macroblocks].
const AVC_LEVELS = [
  [0x1e, 40500, 1620], [0x1f, 108000, 3600], [0x20, 216000, 5120], [0x28, 245760, 8192], [0x2a, 522240, 8704],
  [0x32, 589824, 22080], [0x33, 983040, 36864], [0x34, 2073600, 36864], [0x3c, 4177920, 139264],
  [0x3d, 8355840, 139264], [0x3e, 16711680, 139264],
];

/** The lowest H.264 level_idc that allows w x h at fps (3.0 or higher), or null when none does. */
export function avcLevel(w, h, fps) {
  const mw = Math.ceil(w / 16);
  const mh = Math.ceil(h / 16);
  const frame = mw * mh;
  for (const [idc, maxRate, maxFrame] of AVC_LEVELS) {
    const maxSide = Math.sqrt(maxFrame * 8);
    if (frame <= maxFrame && frame * fps <= maxRate && mw <= maxSide && mh <= maxSide) return idc;
  }
  return null;
}

/** The codec strings to try, best first: High, Main, Baseline, at the level the size needs. */
export function codecLadder(w, h, fps) {
  const level = avcLevel(w, h, fps);
  if (level === null) return [];
  const ll = level.toString(16).padStart(2, '0');
  return [`avc1.6400${ll}`, `avc1.4d00${ll}`, `avc1.4200${ll}`];
}

/** video._bit_rate (~0.2 bits per pixel per frame), at least 1 Mbps and at most 5 Mbps on a phone. */
export function bitrateFor(w, h, fps) {
  return Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, w * h * fps * BITS_PER_PIXEL)));
}

/** The VideoEncoder configuration for a codec string. hardwareAcceleration stays "no-preference": "prefer-hardware"
 * would turn off the browser's own fallback to a software encoder. */
export function encoderConfig(codec, w, h, fps) {
  return {
    codec, width: w, height: h, bitrate: bitrateFor(w, h, fps), bitrateMode: 'variable', framerate: fps,
    hardwareAcceleration: 'no-preference', latencyMode: 'quality', avc: { format: 'avc' },
  };
}

/** The approximate file size in bytes of a film of `seconds` at this size (the bit rate is a ceiling). */
export function estimateBytes(w, h, fps, seconds) {
  return Math.round((bitrateFor(w, h, fps) * Math.max(0, seconds)) / 8);
}

/** "<album name>.mp4", file-name safe ("Albumist.mp4" when the album has no name). */
export function videoFileName(albumName) {
  const name = typeof albumName === 'string' ? albumName.trim() : '';
  return `${safeName(name || 'Albumist')}.mp4`;
}

function hasWebCodecs(api) {
  return !!api && typeof api.VideoEncoder === 'function' && typeof api.VideoFrame === 'function'
    && typeof api.VideoEncoder.isConfigSupported === 'function';
}

async function configSupported(api, config) {
  try {
    const res = await api.VideoEncoder.isConfigSupported(config);
    return !!(res && res.supported);
  } catch (err) { // a TypeError for a config this browser cannot even parse: not supported
    console.info('[albumist] video config refused', config.codec, config.width, config.height, err && err.message);
    return false;
  }
}

/** The first codec of the ladder that this phone says it can encode at w x h and fps, or null. */
export async function supportedCodec(w, h, fps, { api = globalThis } = {}) {
  if (!hasWebCodecs(api)) return null;
  for (const codec of codecLadder(w, h, fps)) {
    if (await configSupported(api, encoderConfig(codec, w, h, fps))) return codec;
  }
  return null;
}

const supportCache = new Map();

/**
 * What this phone can encode: {ok, reason, options: [{key, width, height, codec}]} over every slideshow resolution,
 * in the picker's order. ok is true when 1080p or 720p passes; reason is "no_webcodecs" or "no_h264" when not.
 * Cached per fps (and per api object).
 */
export function videoSupport({ fps = 30, api = globalThis } = {}) {
  let perApi = supportCache.get(api);
  if (!perApi) {
    perApi = new Map();
    supportCache.set(api, perApi);
  }
  if (!perApi.has(fps)) {
    const job = (async () => {
      if (!hasWebCodecs(api)) return { ok: false, reason: 'no_webcodecs', options: [] };
      const options = [];
      for (const [key, [w, h]] of constants().resolutions) {
        const codec = await supportedCodec(w, h, fps, { api });
        if (codec) options.push({ key, width: w, height: h, codec });
      }
      const ok = options.some((o) => SUPPORT_KEYS.includes(o.key));
      return { ok, reason: ok ? null : 'no_h264', options };
    })();
    job.catch(() => perApi.delete(fps));
    perApi.set(fps, job);
  }
  return perApi.get(fps);
}

/** Forget the cached probe (tests; a settings change that needs another fps is cached separately anyway). */
export function resetVideoSupport() {
  supportCache.clear();
}

/** Encodes one black frame with `config`: true when the encoder opens, encodes and describes its stream. */
async function encodesOneFrame(api, config, canvas) {
  let chunks = 0;
  let described = false;
  let failure = null;
  const enc = new api.VideoEncoder({
    output: (chunk, meta) => {
      chunks += 1;
      if (meta && meta.decoderConfig) described = true;
    },
    error: (err) => { failure = failure || err; },
  });
  try {
    enc.configure(config);
    const frame = new api.VideoFrame(canvas, { timestamp: 0, duration: Math.round(1e6 / config.framerate) });
    try {
      enc.encode(frame, { keyFrame: true });
    } finally {
      frame.close();
    }
    await enc.flush();
  } catch (err) {
    failure = failure || err;
  } finally {
    if (enc.state !== 'closed') enc.close();
  }
  if (failure) console.info('[albumist] video encoder did not open', config.codec, failure && failure.message);
  return !failure && chunks > 0 && described;
}

/** The configuration the export will use: the first rung of the ladder that is supported AND encodes a frame. */
export async function workingConfig(w, h, fps, { api = globalThis, canvas } = {}) {
  for (const codec of codecLadder(w, h, fps)) {
    const config = encoderConfig(codec, w, h, fps);
    if (!(await configSupported(api, config))) continue;
    if (await encodesOneFrame(api, config, canvas)) return config;
  }
  return null;
}

// ---------------------------------------------------------------- the file (Mediabunny StreamTarget sink)

/**
 * The bytes Mediabunny writes, kept as Blob parts in file order. Writes come at a position: appending is the common
 * case; "reserve" fast start and the mdat size later overwrite a few bytes near the start, which splits the parts
 * they touch (Blob.slice does not copy).
 */
export class BlobSink {
  constructor() {
    this.parts = []; // [{start, end, blob}], sorted, no overlaps, no gaps
    this.size = 0;
    this.writable = new WritableStream({ write: (chunk) => this.write(chunk.position, chunk.data) });
  }

  write(position, data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!bytes.byteLength) return;
    if (!Number.isInteger(position) || position < 0) throw new RangeError(`BlobSink: bad position ${position}`);
    const blob = new Blob([bytes]); // copies: Mediabunny may reuse its buffer
    const end = position + bytes.byteLength;
    if (position >= this.size) {
      if (position > this.size) {
        this.parts.push({ start: this.size, end: position, blob: new Blob([new Uint8Array(position - this.size)]) });
      }
      this.parts.push({ start: position, end, blob });
      this.size = end;
      return;
    }
    const next = [];
    for (const p of this.parts) {
      if (p.end <= position || p.start >= end) {
        next.push(p);
        continue;
      }
      if (p.start < position) next.push({ start: p.start, end: position, blob: p.blob.slice(0, position - p.start) });
      if (p.end > end) next.push({ start: end, end: p.end, blob: p.blob.slice(end - p.start) });
    }
    next.push({ start: position, end, blob });
    next.sort((a, b) => a.start - b.start);
    this.parts = next;
    this.size = Math.max(this.size, end);
  }

  toBlob(type = 'video/mp4') {
    return new Blob(this.parts.map((p) => p.blob), { type });
  }
}

// ---------------------------------------------------------------- drawing a frame

function defaultCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  const doc = globalThis.document;
  if (!doc) throw new Error('no canvas');
  const c = doc.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function release(canvasLike) {
  if (!canvasLike) return;
  if (typeof canvasLike.close === 'function') canvasLike.close(); // an ImageBitmap
  else if ('width' in canvasLike) {
    canvasLike.width = 0; // iOS keeps a canvas's memory until it is shrunk
    canvasLike.height = 0;
  }
}

function ellipsize(g, text, maxW) {
  if (g.measureText(text).width <= maxW) return text;
  let s = text;
  while (s && g.measureText(s.trimEnd() + '…').width > maxW) s = s.slice(0, -1);
  return s ? s.trimEnd() + '…' : '';
}

function wrapLines(g, text, maxW) {
  const lines = [];
  let line = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    const next = line ? line + ' ' + w : w;
    if (g.measureText(next).width <= maxW || !line) line = next;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** video._title_text: the name in the serif (at most two lines, shrunk to fit), a short rule, the date range. */
function drawTitleText(g, text, subtitle, W, H) {
  const s = TITLE;
  const u = Math.min(W, H);
  const maxW = s.maxWidth * W;
  let size = Math.max(8, pyRound(s.size * u));
  const floor = Math.max(8, pyRound(s.floor * u));
  let lines;
  for (;;) {
    g.font = `400 ${size}px ${FONT_SERIF}`;
    lines = wrapLines(g, text, maxW);
    if ((lines.length <= 2 && lines.every((x) => g.measureText(x).width <= maxW)) || size <= floor) break;
    size = Math.max(floor, Math.floor(size * 0.92));
  }
  if (lines.length > 2) lines = [lines[0], lines.slice(1).join(' ')];
  lines = lines.map((x) => ellipsize(g, x, maxW));
  const lineH = pyRound(size * s.lineHeight);
  const sub = String(subtitle || '').toUpperCase();
  const subSize = Math.max(6, pyRound(s.subSize * u));
  const gap = pyRound(s.gap * u);
  const ruleH = Math.max(1, pyRound(u / 540));
  const ruleW = pyRound(s.rule * u);
  const blockH = lineH * lines.length + (sub ? 2 * gap + ruleH + pyRound(subSize * 1.2) : 0);
  let y = (H - blockH) / 2;
  g.save();
  g.shadowColor = `rgba(0, 0, 0, ${s.shadowAlpha})`;
  g.shadowBlur = 2 * s.shadowSigma * u;
  g.fillStyle = '#ffffff';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (const ln of lines) {
    g.fillText(ln, W / 2, y + lineH / 2);
    y += lineH;
  }
  if (sub) {
    y += gap;
    g.fillStyle = `rgba(255, 255, 255, ${s.ruleAlpha.toFixed(3)})`;
    g.fillRect(pyRound((W - ruleW) / 2), pyRound(y), ruleW, ruleH);
    y += ruleH + gap;
    g.font = `400 ${subSize}px ${FONT_SANS}`;
    const chars = [...sub];
    const adv = chars.map((ch) => g.measureText(ch).width);
    let tracking = s.tracking * subSize;
    let total = adv.reduce((a, b) => a + b, 0) + tracking * (chars.length - 1);
    if (total > 0.9 * W) { // a long range on a narrow (vertical) frame: drop the tracking
      tracking = 0;
      total = adv.reduce((a, b) => a + b, 0);
    }
    let x = (W - total) / 2;
    const cy = y + pyRound(subSize * 1.2) / 2;
    g.textAlign = 'left';
    g.fillStyle = `rgba(255, 255, 255, ${s.subAlpha.toFixed(3)})`;
    chars.forEach((ch, i) => {
      g.fillText(ch, x, cy);
      x += adv[i] + tracking;
    });
  }
  g.restore();
}

/**
 * Draws one timeline's frames on a canvas, as video.Renderer does with Pillow. `getSource(photoId)` resolves to the
 * photo's master (a Blob, or anything decodeMaster takes) or null; a photo that cannot be read shows as a dark
 * placeholder and is listed in `missing`. `width` draws a smaller copy (a preview), the aspect kept, sides even.
 *
 *   await painter.prepare(t);  painter.paint(g, t);  painter.retain(t);   // per frame, t in seconds
 */
export class FramePainter {
  constructor(tl, { getSource, width = null, decode = decodeMaster, makeCanvas = defaultCanvas, maxLayers = MAX_LAYERS } = {}) {
    if (typeof getSource !== 'function') throw new TypeError('FramePainter: getSource(photoId) is required');
    this.tl = tl;
    let W = Math.trunc(Number(tl.width));
    let H = Math.trunc(Number(tl.height));
    if (width && Math.trunc(width) < W) {
      const w2 = Math.max(16, Math.floor(Math.trunc(width) / 2) * 2);
      H = Math.max(16, pyRound((w2 * H) / W / 2) * 2);
      W = w2;
    }
    this.W = W;
    this.H = H;
    this.fit = tl.fit || 'fill';
    this.getSource = getSource;
    this.decode = decode;
    this.makeCanvas = makeCanvas;
    this.maxLayers = maxLayers;
    this.K = constants();
    this.layers = new Map(); // segment index -> {promise, layer, dropped}
    this.missing = new Set();
    this.scratch = null;
    this.decoding = Promise.resolve(); // one decode at a time: a full master is the largest thing in memory
    this.closed = false;
  }

  canvas(w, h) {
    const c = this.makeCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
    const g = c.getContext('2d', { alpha: false });
    if (!g) throw codedError('no_canvas', 'the phone could not give a canvas');
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    return { c, g };
  }

  /** Runs fn(decoded photo or null) with the photo decoded upright; the decode is closed right after. */
  withPhoto(photoId, fn) {
    const run = async () => {
      let img = null;
      try {
        const src = await this.getSource(photoId);
        if (src) img = await this.decode(src);
      } catch (err) {
        console.warn('[albumist] video: photo could not be read', photoId, err && err.message);
        img = null;
      }
      if (!img) this.missing.add(photoId);
      try {
        return await fn(img);
      } finally {
        if (img) img.close();
      }
    };
    const job = this.decoding.then(run, run);
    this.decoding = job.catch(() => {});
    return job;
  }

  /** video._blurred_cover: the turned photo covering the frame, enlarged, blurred at 1/8 size and darkened. */
  blurredCover(img, rot, brightness) {
    const { W, H, K } = this;
    const sw = Math.max(4, Math.ceil(W / 8));
    const sh = Math.max(4, Math.ceil(H / 8));
    const sigma = (K.blur_factor * Math.min(W, H)) / 8;
    const [iw, ih] = rot % 180 ? [img.height, img.width] : [img.width, img.height];
    const [x, y, w, h] = coverBox(iw, ih, W / H, K.blur_bg_scale);
    const small = this.canvas(sw, sh);
    drawTile(small.g, img.image, img.width, img.height, rot, [x, y, x + w, y + h], [0, 0, sw, sh]);
    const pad = Math.ceil(sigma * 3) + 1;
    const work = this.canvas(sw + 2 * pad, sh + 2 * pad);
    const wg = work.g;
    wg.imageSmoothingEnabled = false;
    wg.drawImage(small.c, pad, pad);
    // the edge pixels repeated into the padding, so the blur reads photo at the borders (Pillow extends edges)
    wg.drawImage(small.c, 0, 0, 1, sh, 0, pad, pad, sh);
    wg.drawImage(small.c, sw - 1, 0, 1, sh, pad + sw, pad, pad, sh);
    wg.drawImage(work.c, 0, pad, work.c.width, 1, 0, 0, work.c.width, pad);
    wg.drawImage(work.c, 0, pad + sh - 1, work.c.width, 1, 0, pad + sh, work.c.width, pad);
    const out = this.canvas(sw, sh);
    if ('filter' in out.g) {
      out.g.filter = `blur(${sigma.toFixed(3)}px)`;
      out.g.drawImage(work.c, -pad, -pad);
      out.g.filter = 'none';
    } else { // no canvas filters (older WebKit): shrink hard and let smooth scaling blur it
      const k = Math.max(1, sigma * 1.6);
      const tiny = this.canvas(Math.max(2, sw / k), Math.max(2, sh / k));
      tiny.g.drawImage(small.c, 0, 0, tiny.c.width, tiny.c.height);
      out.g.drawImage(tiny.c, 0, 0, sw, sh);
      release(tiny.c);
    }
    out.g.fillStyle = `rgba(0, 0, 0, ${(1 - brightness).toFixed(3)})`; // Pillow multiplies every channel
    out.g.fillRect(0, 0, sw, sh);
    release(small.c);
    release(work.c);
    return out.c;
  }

  /** video._caption_text: bottom-left, white at 92 %, a soft shadow below; drawn once per clip. */
  captionImage(text) {
    const { W, H, K } = this;
    const size = Math.max(6, pyRound(K.caption_size * Math.min(W, H)));
    const left = pyRound(K.caption_left * W);
    const bottom = H - pyRound(K.caption_bottom * H);
    const measure = this.canvas(1, 1);
    measure.g.font = `${CAPTION.weight} ${size}px ${FONT_SANS}`;
    const s = ellipsize(measure.g, String(text), W - 2 * left);
    if (!s) {
      release(measure.c);
      return null;
    }
    const m = measure.g.measureText(s);
    release(measure.c);
    const desc = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : size * 0.25;
    const asc = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : size;
    const sigma = CAPTION.sigma * size;
    const offset = Math.max(1, pyRound(CAPTION.offset * size));
    const pad = Math.ceil(3 * sigma) + offset;
    const x0 = Math.max(0, left - pad);
    const x1 = Math.min(W, left + Math.ceil(m.width) + pad);
    const y0 = Math.max(0, Math.floor(bottom - desc - asc) - pad);
    const y1 = Math.min(H, bottom + pad);
    if (x1 <= x0 || y1 <= y0) return null;
    const c = this.makeCanvas(x1 - x0, y1 - y0);
    const g = c.getContext('2d'); // transparent: drawn over the photo every frame
    g.font = `${CAPTION.weight} ${size}px ${FONT_SANS}`;
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic'; // Pillow's "ld" anchor: the descender line sits on `bottom`
    g.fillStyle = `rgba(255, 255, 255, ${K.caption_opacity})`;
    g.shadowColor = `rgba(0, 0, 0, ${(K.shadow_opacity / K.caption_opacity).toFixed(3)})`; // scaled by the fill's alpha
    g.shadowBlur = 2 * sigma;
    g.shadowOffsetY = offset;
    g.fillText(s, left - x0, bottom - desc - y0);
    return { image: c, x: x0, y: y0 };
  }

  async buildTitle(title) {
    const { W, H, K } = this;
    const frame = this.canvas(W, H);
    const draw = (img) => {
      frame.g.fillStyle = rgb(K.title_bg_rgb);
      frame.g.fillRect(0, 0, W, H);
      if (img) {
        const bg = this.blurredCover(img, normRot(title.rot), K.title_bg_brightness);
        frame.g.drawImage(bg, 0, 0, W, H);
        release(bg);
      }
    };
    if (title.photo) await this.withPhoto(String(title.photo), draw);
    else draw(null);
    drawTitleText(frame.g, String(title.text || ''), String(title.subtitle || ''), W, H);
    return { static: frame.c };
  }

  async buildClip(clip) {
    const { W, H, K } = this;
    const pw = Number(clip.w);
    const ph = Number(clip.h);
    const rot = normRot(clip.rot);
    const layer = { source: null, map: null, box: photoBox(this.fit, W, H, pw, ph), background: null, caption: null, static: null };
    if (clip.caption) layer.caption = this.captionImage(String(clip.caption));
    const plan = sourcePlan(clip, layer.box);
    const ok = await this.withPhoto(String(clip.photo), (img) => {
      if (!img) return false;
      const [iw, ih] = rot % 180 ? [img.height, img.width] : [img.width, img.height];
      const cut = sourceCut(plan, pw, ph, iw, ih);
      const source = this.canvas(cut.width, cut.height);
      drawTile(source.g, img.image, img.width, img.height, rot, cut.crop, [0, 0, cut.width, cut.height]);
      layer.source = source.c;
      layer.map = cut.map;
      if (this.fit === 'fit_blur') layer.background = this.blurredCover(img, rot, K.blur_bg_brightness);
      else if (this.fit === 'fit_black') layer.background = 'black';
      return true;
    });
    if (!ok) { // unreadable or missing: a placeholder with the caption, the film goes on
      const frame = this.canvas(W, H);
      frame.g.fillStyle = rgb(K.placeholder_rgb);
      frame.g.fillRect(0, 0, W, H);
      if (layer.caption) frame.g.drawImage(layer.caption.image, layer.caption.x, layer.caption.y);
      release(layer.caption && layer.caption.image);
      return { static: frame.c };
    }
    const still = clip.from.every((v, i) => Number(v) === Number(clip.to[i]));
    if (still) { // no motion: the clip is one picture
      const frame = this.canvas(W, H);
      this.drawMoving(frame.g, layer, clip.from.map(Number));
      this.releaseLayer(layer);
      return { static: frame.c };
    }
    return layer;
  }

  build(k) {
    const seg = segmentsOf(this.tl).segments[k];
    return seg.kind === 'title' ? this.buildTitle(seg.title) : this.buildClip(seg.clip);
  }

  /** Starts preparing segment k (no-op when it is ready or on its way); resolves with its layer. */
  ensure(k) {
    let entry = this.layers.get(k);
    if (entry) return entry.promise;
    entry = { layer: null, dropped: false, promise: null };
    entry.promise = this.build(k).then((layer) => {
      if (entry.dropped || this.closed) this.releaseLayer(layer);
      else entry.layer = layer;
      return layer;
    });
    this.layers.set(k, entry);
    return entry.promise;
  }

  /** Makes sure every segment showing at t is prepared, and starts on the ones that show PREFETCH_SECONDS later. */
  async prepare(t) {
    const tc = clampTime(this.tl, t);
    await Promise.all(activeAt(this.tl, tc).map((k) => this.ensure(k)));
    for (const k of activeAt(this.tl, clampTime(this.tl, tc + PREFETCH_SECONDS))) {
      if (!this.layers.has(k) && this.layers.size < this.maxLayers) {
        this.ensure(k).catch((err) => console.warn('[albumist] video: preparing a photo failed', k, err && err.message));
      }
    }
  }

  /** Drops every prepared segment that is not needed at t or in the next PREFETCH_SECONDS. */
  retain(t) {
    const tc = clampTime(this.tl, t);
    const keep = new Set([...activeAt(this.tl, tc), ...activeAt(this.tl, clampTime(this.tl, tc + PREFETCH_SECONDS))]);
    for (const [k, entry] of this.layers) {
      if (keep.has(k)) continue;
      entry.dropped = true;
      if (entry.layer) this.releaseLayer(entry.layer);
      entry.layer = null;
      this.layers.delete(k);
    }
  }

  releaseLayer(layer) {
    if (!layer) return;
    release(layer.static);
    release(layer.source);
    if (layer.background && layer.background !== 'black') release(layer.background);
    if (layer.caption) release(layer.caption.image);
    layer.static = layer.source = layer.background = layer.caption = null;
  }

  drawMoving(g, layer, rect) {
    const { W, H } = this;
    if (layer.background === 'black') {
      g.fillStyle = '#000000';
      g.fillRect(0, 0, W, H);
    } else if (layer.background) {
      g.drawImage(layer.background, 0, 0, W, H);
    }
    const src = layer.source;
    const [x0, y0, x1, y1] = sourceRect(rect, layer.map, src.width, src.height);
    const [bx, by, bw, bh] = layer.box;
    g.drawImage(src, x0, y0, x1 - x0, y1 - y0, bx, by, bw, bh);
    if (layer.caption) g.drawImage(layer.caption.image, layer.caption.x, layer.caption.y);
  }

  /** Segment `item` alone at time t, drawn over the whole of g (every layer is opaque). */
  drawLayer(g, item, t) {
    const entry = this.layers.get(item.index);
    const layer = entry && entry.layer;
    if (!layer) { // not prepared (a preview that jumped ahead): the placeholder colour
      g.fillStyle = rgb(this.K.placeholder_rgb);
      g.fillRect(0, 0, this.W, this.H);
      return;
    }
    if (layer.static) g.drawImage(layer.static, 0, 0, this.W, this.H);
    else this.drawMoving(g, layer, clipRectAt(item.clip, t));
  }

  /** The layer as one opaque picture, for drawing with alpha or zoom (a static layer is one already). */
  picture(item, t) {
    const entry = this.layers.get(item.index);
    if (entry && entry.layer && entry.layer.static) return entry.layer.static;
    if (!this.scratch) this.scratch = this.canvas(this.W, this.H);
    this.scratch.g.imageSmoothingQuality = 'low';
    this.drawLayer(this.scratch.g, item, t);
    return this.scratch.c;
  }

  /** Draws the frame at t (seconds) on g, as video.Renderer.frame composes it. prepare(t) first. */
  paint(g, t) {
    const { W, H } = this;
    const st = frameState(this.tl, t);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'low'; // one bilinear resize per frame, like Renderer._draw_clip
    g.fillStyle = '#000000';
    g.fillRect(0, 0, W, H);
    const { layers } = st;
    if (st.transition === 'slide' && layers.length === 2) {
      const dx = slidePixels(W, layers[0].dx); // the next photo pushes the current one out to the left
      if (dx < W) {
        g.save();
        g.beginPath();
        g.rect(0, 0, W - dx, H);
        g.clip();
        g.translate(-dx, 0);
        this.drawLayer(g, layers[0].item, st.t);
        g.restore();
      }
      if (dx > 0) {
        g.save();
        g.beginPath();
        g.rect(W - dx, 0, dx, H);
        g.clip();
        g.translate(W - dx, 0);
        this.drawLayer(g, layers[1].item, st.t);
        g.restore();
      }
      return st;
    }
    for (const L of layers) {
      if (L.alpha <= 0) continue;
      if (L.alpha >= 1 && L.scale === 1) {
        this.drawLayer(g, L.item, st.t);
        continue;
      }
      const pic = this.picture(L.item, st.t);
      g.globalAlpha = Math.min(1, L.alpha);
      if (L.scale !== 1) { // zoom: the incoming picture's centre region, scaled up to the frame
        const hw = W / (2 * L.scale);
        const hh = H / (2 * L.scale);
        g.drawImage(pic, W / 2 - hw, H / 2 - hh, 2 * hw, 2 * hh, 0, 0, W, H);
      } else g.drawImage(pic, 0, 0, W, H);
      g.globalAlpha = 1;
    }
    return st;
  }

  close() {
    this.closed = true;
    for (const entry of this.layers.values()) {
      entry.dropped = true;
      if (entry.layer) this.releaseLayer(entry.layer);
    }
    this.layers.clear();
    if (this.scratch) release(this.scratch.c);
    this.scratch = null;
  }
}

// ---------------------------------------------------------------- the export

function nextTick(encoder) {
  return new Promise((resolve) => {
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      if (typeof encoder.removeEventListener === 'function') encoder.removeEventListener('dequeue', done);
      resolve();
    };
    timer = setTimeout(done, 20); // encodeQueueSize is not always reliable: never wait on it alone
    if (typeof encoder.addEventListener === 'function') encoder.addEventListener('dequeue', done, { once: true });
  });
}

/**
 * Renders the timeline (slideshow-core.timeline) to an H.264 MP4, no audio. Options: getSource(photoId) -> master
 * Blob or null (required), onProgress(done, total) after each frame, signal (AbortSignal). Resolves
 * {blob, size, frames, seconds, width, height, fps, codec, bitrate, missing: [photo ids shown as placeholders]}.
 * Errors carry a `code`: no_webcodecs, no_photos, no_encoder, encode_failed (an AbortError when cancelled).
 */
export async function exportVideo(tl, {
  getSource, onProgress = null, signal = null, api = globalThis, mediabunny = null, decode = decodeMaster,
  makeCanvas = defaultCanvas,
} = {}) {
  if (!hasWebCodecs(api)) throw codedError('no_webcodecs', 'this browser has no WebCodecs video encoder');
  if (!tl || !Array.isArray(tl.clips) || !tl.clips.length) throw codedError('no_photos', 'the slideshow has no photos');
  const width = Math.floor(Number(tl.width) / 2) * 2;
  const height = Math.floor(Number(tl.height) / 2) * 2;
  const fps = Math.trunc(Number(tl.fps));
  const total = frameCount(tl);
  if (total <= 0 || width < 16 || height < 16 || fps <= 0) throw codedError('no_photos', 'the slideshow is empty');
  checkAbort(signal);
  const mb = mediabunny || (await import(MEDIABUNNY_URL));
  const frameTl = { ...tl, width, height };

  const canvas = makeCanvas(width, height);
  const g = canvas.getContext('2d', { alpha: false });
  if (!g) throw codedError('no_canvas', 'the phone could not give a canvas');
  g.fillStyle = '#000000';
  g.fillRect(0, 0, width, height);
  const config = await workingConfig(width, height, fps, { api, canvas });
  if (!config) {
    release(canvas);
    throw codedError('no_encoder', `no H.264 encoder for ${width}x${height} at ${fps} fps`);
  }
  checkAbort(signal);

  const painter = new FramePainter(frameTl, { getSource, decode, makeCanvas });
  const sink = new BlobSink();
  const output = new mb.Output({
    format: new mb.Mp4OutputFormat({ fastStart: 'reserve' }),
    target: new mb.StreamTarget(sink.writable, { chunked: true, chunkSize: SINK_CHUNK }),
  });
  const source = new mb.EncodedVideoPacketSource('avc');
  output.addVideoTrack(source, { frameRate: fps, maximumPacketCount: total });

  let encodeError = null;
  let muxError = null;
  let packets = 0;
  let pendingMux = 0;
  let mux = Promise.resolve();
  const encoder = new api.VideoEncoder({
    output: (chunk, meta) => {
      packets += 1;
      pendingMux += 1;
      const packet = mb.EncodedPacket.fromEncodedChunk(chunk);
      mux = mux.then(() => (muxError ? null : source.add(packet, meta))).then(
        () => { pendingMux -= 1; },
        (err) => { pendingMux -= 1; muxError = muxError || err; },
      );
    },
    error: (err) => { encodeError = encodeError || err; },
  });
  const fail = () => {
    if (encodeError) throw codedError('encode_failed', `encoder: ${encodeError.message || encodeError}`, encodeError);
    if (muxError) throw codedError('encode_failed', `muxer: ${muxError.message || muxError}`, muxError);
  };

  let finished = false;
  try {
    await output.start();
    encoder.configure(config);
    const usPerFrame = 1e6 / fps;
    const keyEvery = Math.max(1, Math.round(fps * KEYFRAME_SECONDS));
    if (onProgress) onProgress(0, total);
    for (let n = 0; n < total; n++) {
      checkAbort(signal);
      fail();
      const t = n / fps;
      await painter.prepare(t);
      checkAbort(signal);
      fail(); // the encoder reports errors asynchronously: never feed a frame to one that has failed
      painter.paint(g, t);
      const frame = new api.VideoFrame(canvas, { timestamp: Math.round(n * usPerFrame), duration: Math.round(usPerFrame) });
      try {
        encoder.encode(frame, { keyFrame: n % keyEvery === 0 });
      } finally {
        frame.close();
      }
      painter.retain(t);
      while ((encoder.encodeQueueSize > ENCODE_QUEUE_MAX || pendingMux > MUX_QUEUE_MAX) && !encodeError && !muxError) {
        checkAbort(signal);
        await nextTick(encoder);
      }
      if (onProgress) onProgress(n + 1, total);
    }
    await encoder.flush();
    await mux;
    fail();
    if (packets !== total) throw codedError('encode_failed', `${packets} of ${total} frames were encoded`);
    source.close();
    await output.finalize();
    const blob = sink.toBlob('video/mp4');
    if (blob.size < MIN_FILE_BYTES) throw codedError('encode_failed', `the file is ${blob.size} bytes`);
    finished = true;
    return {
      blob, size: blob.size, frames: total, seconds: total / fps, width, height, fps, codec: config.codec,
      bitrate: config.bitrate, missing: [...painter.missing].sort(),
    };
  } catch (err) {
    if (isAbort(err) || err.code) throw err;
    throw codedError('encode_failed', String((err && err.message) || err), err);
  } finally {
    if (encoder.state !== 'closed') {
      try {
        encoder.close();
      } catch (err) {
        console.warn('[albumist] video encoder did not close', err && err.message);
      }
    }
    if (!finished) {
      try {
        await output.cancel();
      } catch (err) {
        console.warn('[albumist] the unfinished video could not be cancelled cleanly', err && err.message);
      }
    }
    painter.close();
    release(canvas);
  }
}
