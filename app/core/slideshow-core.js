// The slideshow's pure layer: the hand port of the desktop's app/albumist/video.py settings, captions, Ken Burns
// rectangles, timeline and frame maths (what Renderer.frame(t) shows), so the phone's MP4 shows the same clips, at the
// same times, with the same crops, captions and transitions as the computer's. No DOM, no I/O.
// tests/parity/run.mjs replays tests/golden/slideshow.json (Python's own results) against it.
//
// Timing (video.py's docstring): segment k (the title card, then one clip per photo) lasts d_k whole milliseconds; the
// transition into segment k+1 lasts T_k = min(transition_seconds, d_k / 2, d_k+1 / 2) and segment k+1 starts at
// end_k - T_k. A clip's crop moves from `from` to `to` with ease-in-out-sine over its whole span. Rectangles are
// [x, y, w, h] in the photo's pixels AFTER the album cell's clockwise turn (`rot`).
//
// The constants (resolutions, ranges, months, Ken Burns anchors, the drawing shares) come from data/formats.json's
// "video" block, written from video.py by tools/gen_mobile_data.py, through core/formats.js's load().
//
// Hazards handled through core/pyrt.js: round(v, 2)/round(v, 3) on the exact binary value (pyRound), int(round(x))
// ties to even, f"{lo:g}" in messages (pyFormatG), str.split() on Python's whitespace, len() in code points.
// Deliberate differences: `taken` is read by pyrt.parseIso (the forms Albumist writes; no time zone, fractions
// dropped) where Python's datetime.fromisoformat also takes ISO basic forms and offsets.

import { PyFloat, parseIso, pyCompare, pyFormatG, pyLen, pyRound, pySplit } from './pyrt.js';
import { sha1Hex } from './sha1.js';
import { ValueError, data } from './formats.js';
import { sortIds } from './layout.js';

export { ValueError };

// ---------------------------------------------------------------- constants (data/formats.json "video")

let loadedJson = null;
let C = null;

/** video.py's constants, derived once per loaded formats.json. */
export function constants() {
  const json = data();
  if (json === loadedJson && C) return C;
  const v = json.video;
  if (!isDict(v)) throw new TypeError('formats.json: missing "video"');
  for (const key of ['resolutions', 'resolution_order', 'orders', 'transitions', 'motions', 'fits', 'fps_choices',
    'captions', 'seconds_range', 'transition_range', 'title_seconds_range', 'title_max_chars', 'max_ids', 'defaults',
    'photo_id_pattern', 'invisible', 'months', 'date_precisions', 'ken_burns_zoom', 'ken_burns_anchors',
    'zoom_transition_from', 'placeholder_rgb', 'title_bg_rgb', 'blur_factor', 'blur_bg_scale', 'blur_bg_brightness',
    'title_bg_brightness', 'caption_size', 'caption_left', 'caption_bottom', 'caption_opacity', 'shadow_opacity']) {
    if (!(key in v)) throw new TypeError(`formats.json: missing "video.${key}"`);
  }
  C = {
    ...v,
    resolutions: new Map(v.resolution_order.map((k) => [k, v.resolutions[k]])),
    photoIdRe: new RegExp(v.photo_id_pattern),
    invisible: new Set(v.invisible),
  };
  loadedJson = json;
  return C;
}

/** RESOLUTIONS as [[key, [w, h]], ...] in the picker's order (the screens people use most first). */
export function resolutions() {
  return [...constants().resolutions];
}

// ---------------------------------------------------------------- Python helpers

function isDict(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || v instanceof Map) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** dict.get(k, dflt) on a plain object or a Map. */
function get(o, k, dflt) {
  if (o instanceof Map) return o.has(k) ? o.get(k) : dflt;
  return isDict(o) && has(o, k) ? o[k] : dflt;
}

/** Python's truthiness for JSON-like values. */
function truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map) return v.size > 0;
  if (isDict(v)) return Object.keys(v).length > 0;
  return true;
}

/** str(v) for JSON-like scalars: None -> "None", True -> "True", 5 -> "5". */
function pyStr(v) {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (v instanceof PyFloat) return String(v.value);
  return String(v);
}

/** re.match(pattern, s) where the pattern ends in "$": Python's "$" also matches before one trailing newline. */
function pyMatches(re, s) {
  return re.test(s) || (s.endsWith('\n') && re.test(s.slice(0, -1)));
}

const num = (v) => (v instanceof PyFloat ? v.value : v);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** A photo index as a Map (the parity cases pass a Map; the phone's project record holds a plain object). */
export function photosIndex(photos) {
  if (photos instanceof Map) return photos;
  return isDict(photos) ? new Map(Object.entries(photos)) : new Map();
}

// ---------------------------------------------------------------- settings

/** ease(p): ease-in-out-sine on 0..1. */
export function ease(p) {
  return -(Math.cos(Math.PI * p) - 1) / 2;
}

const CONTROL_LIKE = /^[\p{Cc}\p{Cs}\p{Co}]$/u;

/** clean_text: control and invisible formatting characters removed, whitespace runs collapsed to one space. */
export function cleanText(text) {
  if (typeof text !== 'string') throw new TypeError('cleanText: a string is required');
  const { invisible } = constants();
  let out = '';
  for (const ch of text) out += invisible.has(ch.codePointAt(0)) || CONTROL_LIKE.test(ch) ? ' ' : ch;
  return pySplit(out).join(' ');
}

function number(field, value, lo, hi) {
  const v = num(value);
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ValueError(`${field}: must be a number`);
  if (!(lo <= v && v <= hi)) throw new ValueError(`${field}: must be between ${pyFormatG(lo)} and ${pyFormatG(hi)}`);
  return pyRound(v, 3);
}

function choice(field, value, options) {
  if (typeof value !== 'string' || !options.includes(value)) {
    throw new ValueError(`${field}: must be one of ${options.join(', ')}`);
  }
  return value;
}

function photoIds(field, value) {
  const K = constants();
  if (!Array.isArray(value)) throw new ValueError(`${field}: must be a list of photo ids`);
  if (value.length > K.max_ids) throw new ValueError(`${field}: too many photo ids`);
  for (const pid of value) {
    if (typeof pid !== 'string' || !pyMatches(K.photoIdRe, pid)) throw new ValueError(`${field}: not a photo id`);
  }
  return [...new Set(value)];
}

/**
 * validate_settings: the full, normalised slideshow settings. null/undefined or missing keys take the defaults;
 * anything out of range, of the wrong type or unknown throws ValueError("<field>: <reason>").
 */
export function validateSettings(settings) {
  const K = constants();
  const D = K.defaults;
  if (settings === null || settings === undefined) settings = {};
  if (!isDict(settings)) throw new ValueError('settings: must be an object');
  for (const key of Object.keys(settings)) if (!has(D, key)) throw new ValueError(`${key}: unknown setting`);
  const s = { ...D, ...settings };
  const out = {
    order: choice('order', s.order, K.orders),
    seconds: number('seconds', s.seconds, ...K.seconds_range),
    transition: choice('transition', s.transition, K.transitions),
    transition_seconds: number('transition_seconds', s.transition_seconds, ...K.transition_range),
    motion: choice('motion', s.motion, K.motions),
    fit: choice('fit', s.fit, K.fits),
    resolution: choice('resolution', s.resolution, K.resolution_order),
    captions: choice('captions', s.captions, K.captions),
  };
  const fps = num(s.fps);
  if (typeof fps !== 'number' || !K.fps_choices.includes(fps)) {
    throw new ValueError(`fps: must be one of ${K.fps_choices.join(', ')}`);
  }
  out.fps = fps;
  if (out.transition_seconds >= out.seconds) throw new ValueError('transition_seconds: must be shorter than seconds');

  let title = s.title;
  if (!isDict(title)) throw new ValueError('title: must be an object');
  for (const key of Object.keys(title)) if (!has(D.title, key)) throw new ValueError(`title.${key}: unknown setting`);
  title = { ...D.title, ...title };
  if (typeof title.show !== 'boolean') throw new ValueError('title.show: must be true or false');
  if (typeof title.text !== 'string') throw new ValueError('title.text: must be text');
  const text = cleanText(title.text);
  if (pyLen(text) > K.title_max_chars) throw new ValueError(`title.text: at most ${K.title_max_chars} characters`);
  out.title = { show: title.show, text, seconds: number('title.seconds', title.seconds, ...K.title_seconds_range) };

  out.skip = photoIds('skip', s.skip);
  const durations = s.durations;
  if (!isDict(durations)) throw new ValueError('durations: must be an object');
  const entries = Object.entries(durations);
  if (entries.length > K.max_ids) throw new ValueError('durations: too many photo ids');
  out.durations = {};
  for (const [pid, value] of entries) {
    if (!pyMatches(K.photoIdRe, pid)) throw new ValueError('durations: not a photo id');
    out.durations[pid] = number(`durations.${pid}`, value, ...K.seconds_range);
  }
  return out;
}

const side = (w, h) => (w > h) - (w < h); // 1 landscape, -1 portrait, 0 square

/**
 * resolution_for: the video size for a screen album (format unit "px"): the size with the page's exact pixels, else
 * the closest in shape on the same side of square, a tie going to the closest pixel count, then to the table's
 * order. null for a print album (mm) or a format without a usable page size.
 */
export function resolutionFor(fmt) {
  if (!isDict(fmt) || fmt.unit !== 'px' || !isDict(fmt.page)) return null;
  const w = num(fmt.page.w);
  const h = num(fmt.page.h);
  if ([w, h].some((v) => typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) return null;
  let bestKey = null;
  let best = null;
  for (const [key, [rw, rh]] of constants().resolutions) {
    if (rw === w && rh === h) return key;
    if (side(rw, rh) !== side(w, h)) continue;
    const shape = Math.abs(Math.log((w * rh) / (h * rw)));
    const size = Math.abs(Math.log((w * h) / (rw * rh)));
    if (best === null || shape < best[0] - 1e-9 || (shape <= best[0] + 1e-9 && size < best[1] - 1e-9)) {
      bestKey = key;
      best = [shape, size];
    }
  }
  return bestKey;
}

/** default_settings: the defaults, except that a screen album's movie is sized for its own screen. */
export function defaultSettings(project) {
  const fmt = isDict(project) ? get(project, 'format', null) : null;
  const resolution = resolutionFor(fmt);
  return validateSettings(resolution ? { resolution } : {});
}

// ---------------------------------------------------------------- dates in captions

function langOf(lang) {
  return typeof lang === 'string' && has(constants().months, lang) ? lang : 'ro';
}

/** [y, mo, d, h, mi, s] of a photo's `taken`, or null. */
function parseTaken(taken) {
  if (typeof taken !== 'string' || !taken) return null;
  return parseIso(taken);
}

function precision(dt, source, prec) {
  if (constants().date_precisions.includes(prec)) return prec;
  if (source === 'folder' && dt[3] === 12 && dt[4] === 0 && dt[5] === 0) {
    if (dt[2] === 15) return 'month';
    if (dt[1] === 7 && dt[2] === 1) return 'year';
  }
  return 'day';
}

/**
 * format_date: "14 iulie 2024" / "14 July 2024"; "iulie 2019" or "2019" when the date only knows the month or year
 * (`prec`, the photo's date_prec from v0.4 on, or the folder placeholder rule for an older index).
 */
export function formatDate(taken, source, lang, prec = null) {
  const dt = parseTaken(taken);
  if (!dt) return null;
  const month = constants().months[langOf(lang)][dt[1] - 1];
  const p = precision(dt, source, prec);
  if (p === 'year') return String(dt[0]);
  if (p === 'month') return `${month} ${dt[0]}`;
  return `${dt[2]} ${month} ${dt[0]}`;
}

/** format_range: the title card's span, from two [y, mo, d, h, mi, s] tuples. */
export function formatRange(first, last, lang) {
  const months = constants().months[langOf(lang)];
  const [fy, fm, fd] = first;
  const [ly, lm, ld] = last;
  if (fy === ly && fm === lm && fd === ld) return `${fd} ${months[fm - 1]} ${fy}`;
  if (fy === ly && fm === lm) return `${months[fm - 1]} ${fy}`;
  if (fy === ly) return `${months[fm - 1]} – ${months[lm - 1]} ${fy}`;
  return `${months[fm - 1]} ${fy} – ${months[lm - 1]} ${ly}`;
}

/** os.path.basename(path.rstrip("/\\")) or path, as on the computers the goldens come from ("/" separates). */
function baseName(path) {
  const trimmed = path.replace(/[/\\]+$/, '');
  const base = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  return base || path;
}

/** _library_names: library key -> the name of its folder (the desktop's libraries; a phone album has none). */
export function libraryNames(project) {
  const names = new Map();
  const libs = get(project, 'libraries', null);
  if (Array.isArray(libs)) {
    for (const lib of libs) {
      if (isDict(lib) && typeof lib.path === 'string') names.set(pyStr(get(lib, 'key', '')), baseName(lib.path));
    }
  } else if (typeof get(project, 'library', null) === 'string') {
    names.set('', baseName(project.library));
  }
  return names;
}

function folderName(photo, libNames) {
  const raw = get(photo, 'folder', null);
  const folder = (truthy(raw) ? pyStr(raw) : '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (folder) return folder.slice(folder.lastIndexOf('/') + 1);
  return get(libNames, pyStr(get(photo, 'lib', '')), '');
}

/** caption_for: the clip's caption for mode none / date / date_folder, or null. */
export function captionFor(photo, mode, lang, libNames) {
  if (mode === 'none') return null;
  const parts = [];
  const date = formatDate(get(photo, 'taken', null), get(photo, 'date_source', null), lang, get(photo, 'date_prec', null));
  if (date) parts.push(date);
  if (mode === 'date_folder') {
    const folder = cleanText(folderName(photo, libNames));
    if (folder) parts.push(folder);
  }
  return parts.join(' · ') || null;
}

// ---------------------------------------------------------------- the timeline

/** _norm_rot: 0/90/180/270 from whatever a cell holds (a bad value is 0, like the print export). */
export function normRot(rot) {
  if (typeof rot === 'boolean') return 0;
  let value = num(rot);
  if (typeof value === 'string') {
    const s = value.trim().replace(/_/g, '');
    value = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s) ? Number(s) : NaN;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const q = pyRound(value / 90);
  return ((((q * 90) % 360) + 360) % 360) + 0;
}

/** photo id -> the clockwise turn of the album cell it sits in (first placement wins). */
export function rotations(project) {
  const out = new Map();
  for (const page of get(project, 'pages', null) || []) {
    const slots = isDict(page) ? page.slots : null;
    for (const cell of Array.isArray(slots) ? slots : []) {
      if (!isDict(cell) || !Array.isArray(cell.photos)) continue;
      const rot = get(cell, 'rot', 0);
      cell.photos.forEach((pid, i) => {
        if (typeof pid === 'string' && !out.has(pid)) {
          out.set(pid, normRot(Array.isArray(rot) ? (i < rot.length ? rot[i] : 0) : rot));
        }
      });
    }
  }
  return out;
}

function orderedIds(project, photos, order) {
  const ids = [];
  for (const page of get(project, 'pages', null) || []) {
    const slots = isDict(page) ? page.slots : null;
    for (const cell of Array.isArray(slots) ? slots : []) {
      if (isDict(cell) && Array.isArray(cell.photos)) ids.push(...cell.photos.filter((p) => typeof p === 'string'));
    }
  }
  const unique = [...new Set(ids)];
  return order === 'date' ? sortIds(photos, unique) : unique;
}

function dims(photo) {
  if (!isDict(photo)) return null;
  const w = num(photo.w);
  const h = num(photo.h);
  if (typeof w !== 'number' || typeof h !== 'number') return null;
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) return null;
  return [w, h];
}

const r2 = (v) => pyRound(v, 2);

/**
 * ken_burns: [from, to] crop rectangles [x, y, w, h] in the photo's upright (turned) pixels. fill: the largest
 * centred rectangle with the frame's aspect; fit_blur / fit_black: the whole photo. Ken Burns ends on that
 * rectangle shrunk by KEN_BURNS_ZOOM, pushed towards the anchor the photo id's SHA-1 picks.
 */
export function kenBurns(photoId, w, h, frameW, frameH, fit, motion) {
  const K = constants();
  let bw;
  let bh;
  if (fit === 'fill') {
    const aspect = frameW / frameH;
    if (w / h > aspect) [bw, bh] = [h * aspect, h];
    else [bw, bh] = [w, w / aspect];
  } else [bw, bh] = [w, h];
  const bx = (w - bw) / 2;
  const by = (h - bh) / 2;
  const start = [r2(bx), r2(by), r2(bw), r2(bh)];
  if (motion !== 'kenburns') return [start, [...start]];
  const anchors = K.ken_burns_anchors;
  const [ax, ay] = anchors[parseInt(sha1Hex(photoId).slice(0, 8), 16) % anchors.length];
  const tw = bw / K.ken_burns_zoom;
  const th = bh / K.ken_burns_zoom;
  return [start, [r2(bx + (bw - tw) * ax), r2(by + (bh - th) * ay), r2(tw), r2(th)]];
}

const ms = (seconds) => pyRound(seconds * 1000);

/**
 * timeline: the whole video as plain data. `photos` is the album's photo index (a Map, or the project record's plain
 * object); settings null = the album's defaults (defaultSettings). Returns {width, height, fps, duration, fit,
 * clips: [{photo, start, end, from, to, caption, w, h, rot}], transitions: [{at, seconds, type, out, in}], title}.
 */
export function timeline(project, photos, settings = null, lang = null) {
  const s = settings !== null && settings !== undefined ? validateSettings(settings) : defaultSettings(project);
  const l = langOf(truthy(lang) ? lang : get(project, 'lang_names', null));
  const [width, height] = constants().resolutions.get(s.resolution);
  const P = photosIndex(photos);
  const skip = new Set(s.skip);
  const ids = orderedIds(project, P, s.order).filter((i) => !skip.has(i) && dims(P.get(i)));
  const libNames = libraryNames(project);
  const rots = rotations(project);

  const segments = []; // [photo id or null for the title, duration ms]
  const showTitle = s.title.show && ids.length > 0;
  if (showTitle) segments.push([null, ms(s.title.seconds)]);
  for (const i of ids) segments.push([i, ms(has(s.durations, i) ? s.durations[i] : s.seconds)]);
  const transMs = s.transition !== 'none' ? ms(s.transition_seconds) : 0;
  const offset = showTitle ? 1 : 0;

  const clips = [];
  const transitions = [];
  let start = 0;
  let end = 0;
  segments.forEach(([pid, dur], k) => {
    if (k) {
      const overlap = Math.min(transMs, Math.floor(segments[k - 1][1] / 2), Math.floor(dur / 2));
      start = end - overlap;
      if (overlap > 0) {
        transitions.push({ at: start / 1000, seconds: overlap / 1000, type: s.transition, out: k - 1 - offset, in: k - offset });
      }
    }
    end = start + dur;
    if (pid === null) return;
    const photo = P.get(pid);
    let [w, h] = dims(photo);
    const rot = rots.has(pid) ? rots.get(pid) : 0;
    if (rot % 180) [w, h] = [h, w]; // the photo as the album shows it: turned first, then cropped
    const [from, to] = kenBurns(pid, w, h, width, height, s.fit, s.motion);
    clips.push({ photo: pid, start: start / 1000, end: end / 1000, from, to,
      caption: captionFor(photo, s.captions, l, libNames), w, h, rot });
  });

  let title = null;
  if (showTitle) {
    const dated = ids.map((i) => parseTaken(get(P.get(i), 'taken', null))).filter(Boolean);
    const first = dated.reduce((a, b) => (pyCompare(b, a) < 0 ? b : a), dated[0]);
    const last = dated.reduce((a, b) => (pyCompare(b, a) > 0 ? b : a), dated[0]);
    const subtitle = dated.length ? formatRange(first, last, l) : '';
    const name = get(project, 'name', null);
    const text = s.title.text || cleanText(truthy(name) ? pyStr(name) : '');
    title = { text, subtitle, start: 0.0, end: segments[0][1] / 1000, photo: ids[0], rot: rots.has(ids[0]) ? rots.get(ids[0]) : 0 };
  }
  return { width, height, fps: s.fps, duration: end / 1000, fit: s.fit, clips, transitions, title };
}

/** frame_count: the number of frames of the timeline at its fps. */
export function frameCount(tl) {
  const duration = Number(num(tl.duration)) || 0;
  const fps = Math.trunc(Number(num(tl.fps)) || 0);
  return Math.max(0, pyRound(duration * fps));
}

// ---------------------------------------------------------------- what a frame shows (video.Renderer.frame)

const PREPARED = new WeakMap();

/**
 * The timeline's segments in drawing order (title card first, then the clips), their starts, and the transition into
 * each segment, as video.Renderer builds them. Cached per timeline object: treat a timeline as immutable.
 */
export function segmentsOf(tl) {
  let prep = PREPARED.get(tl);
  if (prep) return prep;
  const segments = [];
  if (isDict(tl.title)) {
    segments.push({ kind: 'title', index: 0, start: Number(num(tl.title.start)), end: Number(num(tl.title.end)), title: tl.title });
  }
  const offset = segments.length;
  for (const clip of tl.clips || []) {
    segments.push({ kind: 'clip', index: segments.length, start: Number(num(clip.start)), end: Number(num(clip.end)), clip });
  }
  const into = new Map();
  for (const tr of tl.transitions || []) {
    let seg = tr.in;
    if (typeof seg === 'number' && Number.isInteger(seg)) seg += offset;
    else { // a timeline without "in": the segment that starts at the transition
      seg = segments.findIndex((x) => Math.abs(x.start - Number(num(tr.at))) < 1e-6);
      if (seg < 0) seg = null;
    }
    if (seg !== null && seg > 0 && seg < segments.length) into.set(seg, tr);
  }
  prep = { segments, starts: segments.map((x) => x.start), into, duration: Number(num(tl.duration)) || 0 };
  PREPARED.set(tl, prep);
  return prep;
}

/** Renderer.active: the indexes of the (at most two) segments showing at t. */
export function activeAt(tl, t) {
  const { segments, starts } = segmentsOf(tl);
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) { // bisect_right
    const mid = (lo + hi) >> 1;
    if (t < starts[mid]) hi = mid;
    else lo = mid + 1;
  }
  const i = lo - 1;
  return [i - 1, i].filter((k) => k >= 0 && segments[k].start <= t && t < segments[k].end);
}

/** The time Renderer.frame draws for t: clamped to [0, duration - 1 µs]. */
export function clampTime(tl, t) {
  const { duration } = segmentsOf(tl);
  return Math.min(Math.max(0, Number(t)), Math.max(0, duration - 1e-6));
}

/**
 * What the frame at t shows, as Renderer.frame composes it: {t, layers, transition, q}. `layers` are drawn over black,
 * bottom first; a layer is {item, alpha, dx, scale}: item is a segment ({kind: "title"|"clip", index, start, end,
 * clip | title}), dx shifts it by that many frame widths (slide), scale zooms it about the frame's centre (zoom).
 */
export function frameState(tl, t) {
  const { segments, into } = segmentsOf(tl);
  if (!segments.length) return { t: 0, layers: [], transition: null, q: 0 };
  const tc = clampTime(tl, t);
  const ks = activeAt(tl, tc);
  const L = (k, alpha, dx = 0, scale = 1) => ({ item: segments[k], alpha, dx, scale });
  if (!ks.length) return { t: tc, layers: [], transition: null, q: 0 };
  if (ks.length === 1) return { t: tc, layers: [L(ks[0], 1)], transition: null, q: 0 };
  const [a, b] = ks;
  const tr = into.get(b);
  const seconds = tr ? Number(num(tr.seconds)) : 0;
  if (!tr || !(seconds > 0)) return { t: tc, layers: [L(b, 1)], transition: null, q: 0 };
  const q = clamp01((tc - Number(num(tr.at))) / seconds);
  const type = tr.type;
  let layers;
  if (type === 'fade_black') layers = q < 0.5 ? [L(a, 1 - 2 * q)] : [L(b, 2 * q - 1)];
  else if (type === 'slide') {
    const e = ease(q);
    layers = [L(a, 1, -e), L(b, 1, 1 - e)];
  } else if (type === 'zoom') {
    const z = constants().zoom_transition_from;
    layers = [L(a, 1), L(b, q, 0, z - (z - 1) * ease(q))];
  } else layers = [L(a, 1), L(b, q)]; // crossfade
  return { t: tc, layers, transition: type, q };
}

/** The crop rectangle of a clip at time t: from -> to, eased over the clip's whole span (overlaps included). */
export function clipRectAt(clip, t) {
  const start = Number(num(clip.start));
  const span = Number(num(clip.end)) - start;
  const e = ease(span > 0 ? clamp01((t - start) / span) : 0);
  return clip.from.map((a, i) => Number(num(a)) + (Number(num(clip.to[i])) - Number(num(a))) * e);
}

// ---------------------------------------------------------------- drawing geometry (video.Renderer._build_clip)

/** Where a clip's photo goes in a W x H frame, [x, y, w, h]: the whole frame (fill) or contained and centred. */
export function photoBox(fit, W, H, pw, ph) {
  if (fit === 'fill') return [0, 0, W, H];
  const scale = Math.min(W / pw, H / ph);
  const bw = Math.max(1, pyRound(pw * scale));
  const bh = Math.max(1, pyRound(ph * scale));
  return [Math.floor((W - bw) / 2), Math.floor((H - bh) / 2), bw, bh];
}

/**
 * The part of the turned photo a clip ever shows and the detail it needs (output px per photo px at the most zoomed
 * moment): {union: [x0, y0, x1, y1], need, maxSide}. maxSide is the long edge the photo is worth decoding at.
 */
export function sourcePlan(clip, box) {
  const pw = Number(num(clip.w));
  const ph = Number(num(clip.h));
  const fr = clip.from.map((v) => Number(num(v)));
  const to = clip.to.map((v) => Number(num(v)));
  let ux0 = Math.max(0, Math.min(fr[0], to[0]));
  let uy0 = Math.max(0, Math.min(fr[1], to[1]));
  let ux1 = Math.min(pw, Math.max(fr[0] + fr[2], to[0] + to[2]));
  let uy1 = Math.min(ph, Math.max(fr[1] + fr[3], to[1] + to[3]));
  if (ux1 - ux0 < 1 || uy1 - uy0 < 1) [ux0, uy0, ux1, uy1] = [0, 0, pw, ph];
  const need = Math.max(box[2] / Math.max(1e-6, Math.min(fr[2], to[2])), box[3] / Math.max(1e-6, Math.min(fr[3], to[3])));
  return { union: [ux0, uy0, ux1, uy1], need, maxSide: Math.ceil(Math.max(pw, ph) * Math.min(1, need)) + 2 };
}

/**
 * How the prepared source is cut from the decoded, turned photo (iw x ih px for a pw x ph photo): the crop box in
 * decoded px, the source size, whether it is resampled (else cut at whole pixels), and the photo px -> source px map
 * [cx, cy, ax, ay, kx, ky] (X = x * ax - cx * kx).
 */
export function sourceCut(plan, pw, ph, iw, ih) {
  const [ux0, uy0, ux1, uy1] = plan.union;
  const sx = iw / pw;
  const sy = ih / ph;
  let crop = [ux0 * sx, uy0 * sy, Math.min(iw, ux1 * sx), Math.min(ih, uy1 * sy)];
  let tw = Math.max(1, Math.ceil((ux1 - ux0) * plan.need));
  let th = Math.max(1, Math.ceil((uy1 - uy0) * plan.need));
  const resample = tw < (crop[2] - crop[0]) * 0.98;
  if (!resample) {
    crop = [Math.floor(crop[0]), Math.floor(crop[1]), Math.ceil(crop[2]), Math.ceil(crop[3])];
    [tw, th] = [crop[2] - crop[0], crop[3] - crop[1]];
  }
  const kx = tw / (crop[2] - crop[0]);
  const ky = th / (crop[3] - crop[1]);
  return { crop, width: tw, height: th, resample, map: [crop[0], crop[1], sx * kx, sy * ky, kx, ky] };
}

/** Renderer._draw_clip: the source rectangle [x0, y0, x1, y1] that shows `rect` (photo px), clamped to the source. */
export function sourceRect(rect, map, srcW, srcH) {
  const [cx, cy, ax, ay, kx, ky] = map;
  const x0 = Math.min(Math.max(0, rect[0] * ax - cx * kx), srcW - 1);
  const y0 = Math.min(Math.max(0, rect[1] * ay - cy * ky), srcH - 1);
  const x1 = Math.min(srcW, Math.max(x0 + 1, (rect[0] + rect[2]) * ax - cx * kx));
  const y1 = Math.min(srcH, Math.max(y0 + 1, (rect[1] + rect[3]) * ay - cy * ky));
  return [x0, y0, x1, y1];
}

/** video._cover_box: the centred region [x, y, w, h] of a w x h image that covers a frame of `aspect`, shrunk. */
export function coverBox(w, h, aspect, enlarge = 1) {
  let bw;
  let bh;
  if (w / h > aspect) [bw, bh] = [h * aspect, h];
  else [bw, bh] = [w, w / aspect];
  bw /= enlarge;
  bh /= enlarge;
  return [(w - bw) / 2, (h - bh) / 2, bw, bh];
}

/** The slide transition's offset in whole pixels: round(W * e), as Renderer.frame crops and pastes. */
export function slidePixels(W, dx) {
  return pyRound(W * Math.abs(dx));
}
