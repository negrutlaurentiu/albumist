// Albumist slideshow studio (SPEC §11.3, §11.5): settings on the left, a canvas preview in the middle, the clips as a
// filmstrip below, and the MP4 export job. Mounted full-window by the album editor: mountSlideshow(root, ctx) -> teardown.
//
// The preview follows the export's maths: the server's timeline gives every clip its start/end and its crop
// rectangles (`from`/`to`, in the photo's upright pixel space); the canvas interpolates them with ease-in-out-sine and
// composes the same transitions, fit modes, captions and title card as video.py's render_frame. Each drawn frame is
// snapped to the timeline's fps grid, so a paused preview shows exactly the frame the MP4 has at that time.
// DOM is built with createElement/textContent only (CSP default-src 'self', no inline scripts).
import { VIDEO_STRINGS } from './i18n-video.js';

// Same table and order as video.RESOLUTIONS: the picker lists the screens people use most first. Keys are stored in
// project.json, so they are only ever added ("tablet" is the 4:3 iPad size).
const RESOLUTIONS = {
  '1080p': [1920, 1080], 'frame-1280x800': [1280, 800], 'frame-1024x600': [1024, 600],
  'tablet-1920x1200': [1920, 1200], tablet: [2048, 1536], vertical: [1080, 1920],
  'portrait-1080x1350': [1080, 1350], square: [1080, 1080], '720p': [1280, 720], '4k': [3840, 2160],
};
const RES_ORDER = Object.keys(RESOLUTIONS);
const TRANSITIONS = ['crossfade', 'fade_black', 'slide', 'zoom', 'none'];
const FITS = ['fill', 'fit_blur', 'fit_black'];
const FPS_LIST = [24, 25, 30, 60];
const CAPTIONS = ['none', 'date', 'date_folder'];
const DEFAULTS = {
  order: 'album', seconds: 4, transition: 'crossfade', transition_seconds: 0.8, motion: 'kenburns', fit: 'fill',
  resolution: '1080p', fps: 30, captions: 'none', title: { show: true, text: '', seconds: 3 }, skip: [], durations: {},
};
const LIMITS = { seconds: [1, 30], transition: [0, 3], title: [1, 10] };

const SAVE_DEBOUNCE_MS = 350;
const JOB_POLL_MS = 500;
const PRELOAD_BEHIND = 1;
const PRELOAD_AHEAD = 4;
const LOAD_CONCURRENCY = 3;
const CACHE_MAX_BYTES = 200 * 1024 * 1024;   // decoded previews kept in memory (a 1600 px preview is ~7 MB)
const FS_IDLE_MS = 2500;
const STRIP_THUMB_H = 64;

// The export draws with the OS's own fonts (video.py FONT_CANDIDATES: Georgia for the title, Avenir Next on macOS /
// Segoe UI on Windows for the rest); the canvas asks for the same families first.
const FONT_SERIF = 'Georgia, "Times New Roman", serif';
const FONT_SANS = '"Avenir Next", "Segoe UI", "Helvetica Neue", Arial, sans-serif';

// How a frame looks: the same numbers as video.py (keep the two in step). Sizes are shares of the frame, so the
// preview matches at any canvas size; "unit" = min(width, height).
const STYLE = {
  black: '#000000',
  placeholder: 'rgb(34, 32, 30)',   // PLACEHOLDER_RGB: a photo that cannot be read
  titleBg: 'rgb(22, 19, 15)',       // TITLE_BG_RGB: the title card without a photo
  zoomFrom: 1.08,                   // ZOOM_TRANSITION_FROM: the incoming photo scales 1.08 -> 1 (eased) while it fades in
  kenBurnsZoom: 1.12,               // dev fallback only: the server's timeline carries the real rectangles
  blur: { sigma: 0.03, enlarge: 1.1, brightness: 0.55, titleBrightness: 0.35 },   // BLUR_* / TITLE_BG_BRIGHTNESS
  caption: { size: 0.03, left: 0.05, bottom: 0.06, opacity: 0.92, shadow: 0.6, sigma: 0.125, offset: 0.06, weight: 500 },
  title: {
    size: 0.07, floor: 0.035, maxWidth: 0.8, lineHeight: 1.2, weight: 400,
    subSize: 0.026, tracking: 0.18, gap: 0.024, rule: 0.06, ruleAlpha: 140 / 255, subAlpha: 204 / 255,
    shadowSigma: 0.012, shadowAlpha: 0.5,
  },
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  back: ['M19 12H5', 'M12 19l-7-7 7-7'],
  play: ['M8 5.5v13l10.5-6.5z'],
  pause: ['M7 5h3.5v14H7z', 'M13.5 5H17v14h-3.5z'],
  prev: ['M18 6.5v11l-8-5.5z', 'M6.5 6v12'],
  next: ['M6 6.5v11l8-5.5z', 'M17.5 6v12'],
  expand: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
  shrink: ['M9 4v5H4', 'M15 4v5h5', 'M9 20v-5H4', 'M15 20v-5h5'],
  export: ['M12 3v12', 'M7 10l5 5 5-5', 'M5 21h14'],
  eye: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
  eyeOff: ['M3 3l18 18', 'M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 9 6 9 6a15.6 15.6 0 0 1-2.6 3.2', 'M6.6 7.6C4.3 9.2 3 12 3 12s4 6 9 6a8.6 8.6 0 0 0 4-1', 'M9.9 9.9a3 3 0 0 0 4.2 4.2'],
  folder: ['M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  alert: ['M12 3.5L2.5 20h19L12 3.5z', 'M12 10v4', 'M12 17h.01'],
  film: ['M4 5h16v14H4z', 'M8 5v14', 'M16 5v14', 'M4 9h4', 'M4 15h4', 'M16 9h4', 'M16 15h4'],
  copy: ['M9 9h10v11H9z', 'M5 15V4h10'],
  refresh: ['M20 11a8 8 0 0 0-14.9-3', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.9 3', 'M20 20v-4h-4'],
  x: ['M6 6l12 12', 'M18 6L6 18'],
};
const FILLED_ICONS = new Set(['play', 'pause', 'prev', 'next']);

// ================================================================ pure maths (shared with the export: SPEC §11.3)

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);
const round1 = (v) => Math.round(v * 10) / 10;

/** e(p) = -(cos(pi*p) - 1) / 2 */
export function easeInOutSine(p) { return -(Math.cos(Math.PI * p) - 1) / 2; }

function lerpRect(a, b, e) {
  return [a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e, a[2] + (b[2] - a[2]) * e, a[3] + (b[3] - a[3]) * e];
}

/** The crop rectangle of a clip at time t: from -> to, eased over the clip's whole span (overlaps included). */
export function clipRectAt(clip, t) {
  const span = clip.end - clip.start;
  const p = span > 0 ? clamp01((t - clip.start) / span) : 0;
  return lerpRect(clip.from, clip.to, easeInOutSine(p));
}

const ITEMS = new WeakMap();
/** The timeline as one list of shots, title card first: [{kind: 'title'|'clip', start, end, clip?, title?}]. */
function timelineItems(tl) {
  let items = ITEMS.get(tl);
  if (items) return items;
  items = [];
  const ti = titleOf(tl);
  if (ti) items.push(ti);
  for (const clip of tl.clips) items.push({ kind: 'clip', start: clip.start, end: clip.end, clip });
  items.sort((a, b) => a.start - b.start);
  ITEMS.set(tl, items);
  return items;
}

function titleOf(tl) {
  const ti = tl && tl.title;
  if (!ti || typeof ti !== 'object' || ti.show === false) return null;
  const start = Number.isFinite(+ti.start) ? +ti.start : 0;
  const end = Number.isFinite(+ti.end) ? +ti.end : start + (Number.isFinite(+ti.seconds) ? +ti.seconds : 0);
  if (!(end > start) || !String(ti.text || '').trim()) return null;
  return { kind: 'title', start, end, title: ti };
}

/**
 * What one frame shows: the layers to draw over black, bottom first. A layer is {item, alpha, dx, scale}: dx shifts
 * it by that many frame widths (slide), scale zooms it about the frame centre (zoom transition).
 */
export function frameState(tl, t) {
  const items = timelineItems(tl);
  if (!items.length) return { layers: [] };
  const end = items.reduce((m, it) => Math.max(m, it.end), 0);
  if (t >= end) t = Math.max(0, end - 1e-6);   // the very last instant holds the last frame
  const active = items.filter((it) => t >= it.start && t < it.end);
  if (!active.length) return { layers: [] };
  let tr = null;
  for (const x of tl.transitions || []) {
    if (t >= x.at && t < x.at + x.seconds) { tr = x; break; }
  }
  if (active.length >= 2) {
    const a = active[active.length - 2], b = active[active.length - 1];
    if (!tr) return { layers: [{ item: b, alpha: 1 }] };   // overlap without a transition: the newer shot wins
    return { layers: transitionLayers(tr.type, a, b, clamp01((t - tr.at) / tr.seconds)) };
  }
  const only = active[0];
  if (tr && tr.type === 'fade_black') {
    // the outgoing shot darkens over the first half, the incoming one brightens over the second
    const p = clamp01((t - tr.at) / tr.seconds);
    return { layers: [{ item: only, alpha: Math.abs(1 - 2 * p) }] };
  }
  return { layers: [{ item: only, alpha: 1 }] };
}

function transitionLayers(type, a, b, p) {
  switch (type) {
    case 'none':
      return [{ item: b, alpha: 1 }];
    case 'fade_black':
      return p < 0.5 ? [{ item: a, alpha: 1 - 2 * p }] : [{ item: b, alpha: 2 * p - 1 }];
    case 'slide': {
      const e = easeInOutSine(p);   // the next photo pushes the current one out to the left
      return [{ item: a, alpha: 1, dx: -e }, { item: b, alpha: 1, dx: 1 - e }];
    }
    case 'zoom':   // scale eased, alpha linear
      return [{ item: a, alpha: 1 }, { item: b, alpha: p, scale: STYLE.zoomFrom - (STYLE.zoomFrom - 1) * easeInOutSine(p) }];
    default:   // crossfade: linear alpha
      return [{ item: a, alpha: 1 }, { item: b, alpha: p }];
  }
}

export function normSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const pick = (v, list, d) => (list.includes(v) ? v : d);
  const num = (v, d) => (v !== null && v !== '' && v !== undefined && Number.isFinite(+v) ? +v : d);
  const ti = s.title && typeof s.title === 'object' ? s.title : {};
  const out = {
    order: pick(s.order, ['album', 'date'], DEFAULTS.order),
    seconds: clamp(num(s.seconds, DEFAULTS.seconds), ...LIMITS.seconds),
    transition: pick(s.transition, TRANSITIONS, DEFAULTS.transition),
    transition_seconds: clamp(num(s.transition_seconds, DEFAULTS.transition_seconds), ...LIMITS.transition),
    motion: pick(s.motion, ['kenburns', 'none'], DEFAULTS.motion),
    fit: pick(s.fit, FITS, DEFAULTS.fit),
    resolution: pick(s.resolution, RES_ORDER, DEFAULTS.resolution),
    fps: FPS_LIST.includes(+s.fps) ? +s.fps : DEFAULTS.fps,
    captions: pick(s.captions, CAPTIONS, DEFAULTS.captions),
    title: {
      ...ti,
      show: typeof ti.show === 'boolean' ? ti.show : DEFAULTS.title.show,
      text: typeof ti.text === 'string' ? ti.text : '',
      seconds: clamp(num(ti.seconds, DEFAULTS.title.seconds), ...LIMITS.title),
    },
    skip: Array.isArray(s.skip) ? s.skip.filter((x) => typeof x === 'string') : [],
    durations: {},
  };
  if (s.durations && typeof s.durations === 'object') {
    for (const [k, v] of Object.entries(s.durations)) if (Number.isFinite(+v)) out.durations[k] = clamp(+v, ...LIMITS.seconds);
  }
  if (out.transition_seconds >= out.seconds) out.transition_seconds = Math.max(0, round1(out.seconds - 0.1));
  for (const k of Object.keys(s)) if (!(k in out)) out[k] = s[k];   // keep fields this UI does not know about
  return out;
}

/**
 * video.resolution_for: the video size for a screen album (format unit "px"): the page's exact pixels, else the
 * closest shape on the same side of square, a tie going to the closest pixel count, then to RES_ORDER. null for a
 * print album.
 */
function resolutionFor(format) {
  const page = format && format.unit === 'px' && format.page;
  const w = page && page.w, h = page && page.h;
  if (![w, h].every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)) return null;
  const side = (a, b) => Math.sign(a - b);
  let bestKey = null, best = null;
  for (const key of RES_ORDER) {
    const [rw, rh] = RESOLUTIONS[key];
    if (rw === w && rh === h) return key;
    if (side(rw, rh) !== side(w, h)) continue;
    const shape = Math.abs(Math.log((w * rh) / (h * rw))), size = Math.abs(Math.log((w * h) / (rw * rh)));
    if (!best || shape < best[0] - 1e-9 || (shape <= best[0] + 1e-9 && size < best[1] - 1e-9)) {
      bestKey = key;
      best = [shape, size];
    }
  }
  return bestKey;
}

/** The album's settings as the server gives them (video.default_settings when it has none saved). */
function albumSettings(project) {
  const saved = project && project.slideshow;
  if (saved && typeof saved === 'object') return normSettings(saved);
  return normSettings({ resolution: resolutionFor(project && project.format) || DEFAULTS.resolution });
}

function normTimeline(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rect = (r) => Array.isArray(r) && r.length === 4 && r.every((v) => Number.isFinite(+v)) ? r.map(Number) : null;
  const clips = [];
  for (const c of raw.clips || []) {
    const from = rect(c && c.from), to = rect(c && c.to);
    if (!c || typeof c.photo !== 'string' || !from || !to || !(+c.end > +c.start)) continue;
    clips.push({ ...c, start: +c.start, end: +c.end, from, to });
  }
  clips.sort((a, b) => a.start - b.start);
  const transitions = (raw.transitions || [])
    .filter((x) => x && Number.isFinite(+x.at) && +x.seconds > 0)
    .map((x) => ({ at: +x.at, seconds: +x.seconds, type: TRANSITIONS.includes(x.type) ? x.type : 'crossfade' }))
    .sort((a, b) => a.at - b.at);
  const tl = { ...raw, width: +raw.width || 1920, height: +raw.height || 1080, fps: +raw.fps || 30, clips, transitions };
  const ti = titleOf(tl);
  const last = Math.max(ti ? ti.end : 0, ...clips.map((c) => c.end));
  tl.duration = +raw.duration > 0 ? +raw.duration : last;
  return tl;
}

// Same table as video.MONTHS: a caption names the month in the album's language, whatever the system locale says.
const MONTHS = {
  ro: ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie', 'august', 'septembrie', 'octombrie',
    'noiembrie', 'decembrie'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November',
    'December'],
};
const TAKEN_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/;

/** video._precision: the photo's date_prec when it has one (spec 12.8); otherwise the v0.3 rule, where a date read
 *  from a folder name at 12:00:00 is a placeholder: the 15th stands for a month, 1 July for a year. */
function datePrecision(taken, source, prec) {
  if (prec === 'day' || prec === 'month' || prec === 'year') return prec;
  const m = TAKEN_RE.exec(typeof taken === 'string' ? taken : '');
  if (source === 'folder' && m && +(m[4] || 0) === 12 && +(m[5] || 0) === 0 && +(m[6] || 0) === 0) {
    if (+m[3] === 15) return 'month';
    if (+m[2] === 7 && +m[3] === 1) return 'year';
  }
  return 'day';
}

/** video.format_date: '14 iulie 2024' / '14 July 2024'; 'iulie 2010' or '2010' when the date only knows the month or
 *  the year (a caption never prints an invented day). null for a missing or unreadable date. */
function formatDate(taken, source, lang, prec) {
  const m = TAKEN_RE.exec(typeof taken === 'string' ? taken : '');
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  if (+(m[4] || 0) > 23 || +(m[5] || 0) > 59 || +(m[6] || 0) > 59) return null;
  const month = MONTHS[lang === 'en' ? 'en' : 'ro'][mo - 1];
  const p = datePrecision(taken, source, prec);
  if (p === 'year') return String(y);
  if (p === 'month') return month + ' ' + y;
  return d + ' ' + month + ' ' + y;
}

/** Placed photos in album reading order (side, then slot, then both photos of a 2-photo slot), or by date. */
function candidateOrder(project, photosById, order) {
  const seen = new Set(), album = [];
  for (const pg of (project && project.pages) || []) {
    for (const cell of (pg && pg.slots) || []) {
      for (const id of (cell && cell.photos) || []) if (!seen.has(id)) { seen.add(id); album.push(id); }
    }
  }
  if (order !== 'date') return album;
  const idx = new Map(album.map((id, i) => [id, i]));
  return album.slice().sort((a, b) => {
    const ta = (photosById.get(a) || {}).taken || '', tb = (photosById.get(b) || {}).taken || '';
    if (ta && tb && ta !== tb) return ta < tb ? -1 : 1;
    if (!ta !== !tb) return ta ? -1 : 1;
    return idx.get(a) - idx.get(b);
  });
}

// ================================================================ dev fallback (no /slideshow endpoint on the server)
// A stand-in for video.timeline() so the studio can be built and tried against a server without video support.
// It is used ONLY when GET /api/projects/<id>/slideshow answers 404 not_found; the real timeline always wins.

function hashId(id) {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

function devRects(ph, W, H, s, id) {
  const pw = ph.w || W, phh = ph.h || H;
  let base = [0, 0, pw, phh];
  if (s.fit === 'fill') {
    const ar = W / H;
    if (pw / phh > ar) { const w = phh * ar; base = [(pw - w) / 2, 0, w, phh]; }
    else { const h = pw / ar; base = [0, (phh - h) / 2, pw, h]; }
  }
  if (s.motion !== 'kenburns') return [base, base.slice()];
  const h = hashId(id);
  const dirs = [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]];
  const [dx, dy] = dirs[(h >>> 1) % dirs.length];
  const w = base[2] / STYLE.kenBurnsZoom, hh = base[3] / STYLE.kenBurnsZoom;
  const small = [base[0] + (base[2] - w) * (0.5 + 0.5 * dx), base[1] + (base[3] - hh) * (0.5 + 0.5 * dy), w, hh];
  return h & 1 ? [small, base] : [base, small];
}

function devTimeline(project, photosById, s, lang) {
  const [W, H] = RESOLUTIONS[s.resolution] || RESOLUTIONS['1080p'];
  const skip = new Set(s.skip);
  const ids = candidateOrder(project, photosById, s.order).filter((id) => !skip.has(id) && photosById.has(id));
  const T = s.transition === 'none' ? 0 : s.transition_seconds;
  const clips = [], transitions = [];
  let t = 0, title = null;
  if (s.title.show) {
    title = { text: s.title.text.trim() || (project && project.name) || '', start: 0, end: s.title.seconds };
    t = s.title.seconds;
  }
  ids.forEach((id, i) => {
    const ph = photosById.get(id);
    const d = s.durations[id] !== undefined ? s.durations[id] : s.seconds;
    let start = t;
    if ((i > 0 || title) && T > 0) {
      start = t - T;
      transitions.push({ at: start, seconds: T, type: s.transition });
    }
    const [from, to] = devRects(ph, W, H, s, id);
    let caption = null;
    if (s.captions !== 'none' && ph.taken) {
      caption = formatDate(ph.taken, ph.date_source, lang, ph.date_prec);
      if (caption && s.captions === 'date_folder' && ph.folder) caption += ' · ' + ph.folder.split('/').pop();
    }
    clips.push({ photo: id, start, end: start + d, from, to, caption, w: ph.w, h: ph.h });
    t = start + d;
  });
  return { width: W, height: H, fps: s.fps, duration: t, clips, transitions, title, fit: s.fit, dev: true };
}

// ================================================================ image cache (decoded previews, memory-bounded LRU)

class Pics {
  constructor(urlFor, onLoad) {
    this.urlFor = urlFor;
    this.onLoad = onLoad;
    this.entries = new Map();     // 'f:<id>' (1600 px preview) / 't:<id>' (thumbnail) -> entry
    this.queue = [];
    this.active = 0;
    this.bytes = 0;
    this.tick = 0;
    this.dead = false;
  }

  /** The best decoded image for a photo right now: the preview, else its thumbnail, else null. */
  best(id) {
    for (const k of ['f:' + id, 't:' + id]) {
      const e = this.entries.get(k);
      if (e && e.state === 'ready') { e.used = ++this.tick; return e; }
    }
    return null;
  }

  failed(id) {
    const e = this.entries.get('f:' + id);
    return !!e && e.state === 'error';
  }

  /**
   * The decoded photo turned clockwise by the album cell's rot, like video.turn() before any crop: clip w/h and
   * from/to are in the turned photo's pixels. Cached on the entry (counted in the memory bound, freed with it).
   */
  turned(entry, rot) {
    const r = ((Math.round((+rot || 0) / 90) * 90) % 360 + 360) % 360;
    if (!entry || !r) return entry;
    entry.turns = entry.turns || new Map();
    let hit = entry.turns.get(r);
    if (hit) return hit;
    const sideways = r % 180 !== 0;
    const w = sideways ? entry.h : entry.w, h = sideways ? entry.w : entry.h;
    const c = makeCanvas(w, h);
    const g = c.getContext('2d');
    g.translate(w / 2, h / 2);
    g.rotate((r * Math.PI) / 180);
    g.drawImage(entry.img, -entry.w / 2, -entry.h / 2, entry.w, entry.h);
    hit = { img: c, w: c.width, h: c.height, state: 'ready' };
    entry.turns.set(r, hit);
    entry.bytes += hit.w * hit.h * 4;
    this.bytes += hit.w * hit.h * 4;
    return hit;
  }

  want(id, kind, prio) {
    const key = kind + ':' + id;
    let e = this.entries.get(key);
    if (e) {
      e.used = ++this.tick;
      if (e.state === 'queued' && prio < e.prio) e.prio = prio;
      return e;
    }
    e = { key, id, kind, state: 'queued', prio, used: ++this.tick, bytes: 0 };
    this.entries.set(key, e);
    this.queue.push(e);
    this.pump();
    return e;
  }

  /** Forget queued (not yet loading) previews that are no longer near the playhead. */
  cancelExcept(keep) {
    this.queue = this.queue.filter((e) => {
      if (e.kind === 'f' && !keep.has(e.key)) { this.entries.delete(e.key); return false; }
      return true;
    });
  }

  pump() {
    while (!this.dead && this.active < LOAD_CONCURRENCY && this.queue.length) {
      this.queue.sort((a, b) => a.prio - b.prio);
      const e = this.queue.shift();
      if (e.state !== 'queued') continue;
      this.active++;
      this.load(e).finally(() => { this.active--; this.pump(); });
    }
  }

  async load(e) {
    e.state = 'loading';
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = this.urlFor(e.id, e.kind);
      await img.decode();
      let src = img;
      // An ImageBitmap draws faster and can be freed at once; an SVG placeholder (mock server) may refuse, then
      // the <img> itself is the source.
      if (typeof createImageBitmap === 'function') {
        try { src = await createImageBitmap(img); } catch (err) { src = img; }
      }
      if (this.dead || this.entries.get(e.key) !== e) { if (src.close) src.close(); return; }
      e.img = src;
      e.w = src.width || img.naturalWidth;
      e.h = src.height || img.naturalHeight;
      e.bytes = e.w * e.h * 4;
      this.bytes += e.bytes;
      e.state = 'ready';
    } catch (err) {
      if (this.dead) return;
      console.warn('[albumist] slideshow image failed', e.kind, e.id);
      e.state = 'error';
    }
    this.onLoad(e);
  }

  /** Free least-recently-used images over the memory bound; never the ones in `keep`. */
  trim(keep) {
    if (this.bytes <= CACHE_MAX_BYTES) return;
    const list = [...this.entries.values()].filter((e) => e.state === 'ready' && !keep.has(e.key)).sort((a, b) => a.used - b.used);
    while (this.bytes > CACHE_MAX_BYTES && list.length) this.drop(list.shift());
  }

  drop(e) {
    if (e.img && e.img.close) e.img.close();
    this.bytes -= e.bytes || 0;
    this.entries.delete(e.key);
  }

  dispose() {
    this.dead = true;
    for (const e of this.entries.values()) if (e.img && e.img.close) e.img.close();
    this.entries.clear();
    this.queue = [];
    this.bytes = 0;
  }
}

// ================================================================ frame drawing

const FILTER_OK = typeof CanvasRenderingContext2D !== 'undefined' && 'filter' in CanvasRenderingContext2D.prototype;

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/** drawImage with the source rectangle clamped to the image (Safari draws nothing for an out-of-bounds source). */
function drawCrop(g, img, iw, ih, sx, sy, sw, sh, dx, dy, dw, dh) {
  const x0 = Math.max(0, sx), y0 = Math.max(0, sy), x1 = Math.min(iw, sx + sw), y1 = Math.min(ih, sy + sh);
  if (x1 <= x0 || y1 <= y0) return;
  const kx = dw / sw, ky = dh / sh;
  g.drawImage(img, x0, y0, x1 - x0, y1 - y0, dx + (x0 - sx) * kx, dy + (y0 - sy) * ky, (x1 - x0) * kx, (y1 - y0) * ky);
}

/** video._cover_box: the centred region of a w×h image that covers a frame of `aspect`, shrunk by `enlarge`. */
function coverBox(w, h, aspect, enlarge) {
  let bw, bh;
  if (w / h > aspect) { bw = h * aspect; bh = h; } else { bw = w; bh = w / aspect; }
  bw /= enlarge;
  bh /= enlarge;
  return [(w - bw) / 2, (h - bh) / 2, bw, bh];
}

/**
 * video._blurred_cover: the photo covering the frame, enlarged 1.1×, blurred at 1/8 size (gaussian sigma =
 * 0.03 × min(W, H) / 8, edges extended like Pillow's) and darkened; drawn back up to W×H. Cached per size.
 */
function blurredCover(entry, W, H, brightness) {
  const key = W + 'x' + H + '@' + brightness;
  entry.blurs = entry.blurs || new Map();
  const hit = entry.blurs.get(key);
  if (hit) return hit;
  const sw = Math.max(4, Math.ceil(W / 8)), sh = Math.max(4, Math.ceil(H / 8));
  const sigma = (STYLE.blur.sigma * Math.min(W, H)) / 8;
  const box = coverBox(entry.w, entry.h, W / H, STYLE.blur.enlarge);
  const small = makeCanvas(sw, sh);
  const sg = small.getContext('2d');
  sg.imageSmoothingQuality = 'high';
  drawCrop(sg, entry.img, entry.w, entry.h, box[0], box[1], box[2], box[3], 0, 0, sw, sh);
  const pad = Math.ceil(sigma * 3) + 1;
  const work = makeCanvas(sw + 2 * pad, sh + 2 * pad);
  const wg = work.getContext('2d');
  wg.imageSmoothingEnabled = false;
  wg.drawImage(small, pad, pad);
  // replicate the edge pixels into the padding, so the blur reads photo at the borders, not transparency
  wg.drawImage(small, 0, 0, 1, sh, 0, pad, pad, sh);
  wg.drawImage(small, sw - 1, 0, 1, sh, pad + sw, pad, pad, sh);
  wg.drawImage(work, 0, pad, work.width, 1, 0, 0, work.width, pad);
  wg.drawImage(work, 0, pad + sh - 1, work.width, 1, 0, pad + sh, work.width, pad);
  const out = makeCanvas(sw, sh);
  const og = out.getContext('2d');
  if (FILTER_OK) {
    og.filter = 'blur(' + sigma.toFixed(3) + 'px)';
    og.drawImage(work, -pad, -pad);
    og.filter = 'none';
  } else {
    // no canvas filters (older WebKit): shrink hard and let smooth upscaling do the blurring
    const k = Math.max(1, sigma * 1.6);
    const tiny = makeCanvas(Math.max(2, sw / k), Math.max(2, sh / k));
    const tg = tiny.getContext('2d');
    tg.imageSmoothingQuality = 'high';
    tg.drawImage(small, 0, 0, tiny.width, tiny.height);
    og.imageSmoothingQuality = 'high';
    og.drawImage(tiny, 0, 0, sw, sh);
  }
  og.fillStyle = 'rgba(0, 0, 0, ' + (1 - brightness).toFixed(3) + ')';   // Pillow multiplies every channel
  og.fillRect(0, 0, sw, sh);
  if (entry.blurs.size > 6) entry.blurs.clear();
  entry.blurs.set(key, out);
  return out;
}

function ellipsize(g, text, maxW) {
  if (g.measureText(text).width <= maxW) return text;
  let s = text;
  while (s && g.measureText(s.trimEnd() + '…').width > maxW) s = s.slice(0, -1);
  return s ? s.trimEnd() + '…' : '';
}

/** video._caption_text: bottom-left, white at 92 %, a soft shadow 6 % of the size below it. */
function drawCaption(g, text, W, H) {
  const c = STYLE.caption;
  const size = Math.max(6, Math.round(c.size * Math.min(W, H)));
  const left = Math.round(c.left * W);
  const bottom = H - Math.round(c.bottom * H);
  g.save();
  g.font = c.weight + ' ' + size + 'px ' + FONT_SANS;
  const s = ellipsize(g, String(text), W - 2 * left);
  if (s) {
    const m = g.measureText(s);
    const desc = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : size * 0.25;
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';   // Pillow's "ld" anchor: the descender line sits on `bottom`
    g.fillStyle = 'rgba(255, 255, 255, ' + c.opacity + ')';
    g.shadowColor = 'rgba(0, 0, 0, ' + (c.shadow / c.opacity).toFixed(3) + ')';   // canvas multiplies by the fill's alpha
    g.shadowBlur = 2 * c.sigma * size;                                          // shadowBlur = 2 × gaussian sigma
    g.shadowOffsetY = Math.max(1, Math.round(c.offset * size));
    g.fillText(s, left, bottom - desc);
  }
  g.restore();
}

function wrapLines(g, text, maxW) {
  const lines = [];
  let line = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    const next = line ? line + ' ' + w : w;
    if (g.measureText(next).width <= maxW || !line) line = next;
    else { lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  return lines;
}

/** video._title_text: the name in the serif (≤ 2 lines, shrunk to fit), a short rule, the date range in spaced capitals. */
function drawTitleText(g, text, subtitle, W, H) {
  const s = STYLE.title;
  const u = Math.min(W, H);
  const maxW = s.maxWidth * W;
  let size = Math.max(8, Math.round(s.size * u));
  const floor = Math.max(8, Math.round(s.floor * u));
  let lines;
  for (;;) {
    g.font = s.weight + ' ' + size + 'px ' + FONT_SERIF;
    lines = wrapLines(g, text, maxW);
    if ((lines.length <= 2 && lines.every((x) => g.measureText(x).width <= maxW)) || size <= floor) break;
    size = Math.max(floor, Math.floor(size * 0.92));
  }
  if (lines.length > 2) lines = [lines[0], lines.slice(1).join(' ')];
  lines = lines.map((x) => ellipsize(g, x, maxW));
  const lineH = Math.round(size * s.lineHeight);
  const sub = String(subtitle || '').toUpperCase();
  const subSize = Math.max(6, Math.round(s.subSize * u));
  const gap = Math.round(s.gap * u), ruleH = Math.max(1, Math.round(u / 540)), ruleW = Math.round(s.rule * u);
  const blockH = lineH * lines.length + (sub ? 2 * gap + ruleH + Math.round(subSize * 1.2) : 0);
  let y = (H - blockH) / 2;
  g.save();
  g.shadowColor = 'rgba(0, 0, 0, ' + s.shadowAlpha + ')';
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
    g.fillStyle = 'rgba(255, 255, 255, ' + s.ruleAlpha.toFixed(3) + ')';
    g.fillRect(Math.round((W - ruleW) / 2), Math.round(y), ruleW, ruleH);
    y += ruleH + gap;
    g.font = '400 ' + subSize + 'px ' + FONT_SANS;
    const chars = [...sub];
    const adv = chars.map((ch) => g.measureText(ch).width);
    let tracking = s.tracking * subSize;
    let total = adv.reduce((a, b) => a + b, 0) + tracking * (chars.length - 1);
    if (total > 0.9 * W) { tracking = 0; total = adv.reduce((a, b) => a + b, 0); }
    let x = (W - total) / 2;
    const cy = y + Math.round(subSize * 1.2) / 2;
    g.textAlign = 'left';
    g.fillStyle = 'rgba(255, 255, 255, ' + s.subAlpha.toFixed(3) + ')';
    chars.forEach((ch, i) => { g.fillText(ch, x, cy); x += adv[i] + tracking; });
  }
  g.restore();
}

// ================================================================ small DOM helpers

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function add(parent, ...kids) {
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) parent.append(k);
  return parent;
}

function icon(name, size = 18) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', size);
  s.setAttribute('height', size);
  s.setAttribute('class', 'ico ico-' + name + (FILLED_ICONS.has(name) ? ' fill' : ''));
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('focusable', 'false');
  for (const d of ICONS[name] || []) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    s.append(p);
  }
  return s;
}

function button(label, opts = {}) {
  const b = el('button', opts.cls || 'btn');
  b.type = 'button';
  if (opts.icon) b.append(icon(opts.icon, opts.iconSize || 18));
  if (label) b.append(el('span', 'lbl', label));
  if (opts.title) { b.title = opts.title; b.setAttribute('aria-label', opts.title); }
  if (opts.disabled) b.disabled = true;
  if (opts.onClick) b.addEventListener('click', opts.onClick);
  return b;
}

function setIcon(b, name, label) {
  const old = b.querySelector('svg');
  const fresh = icon(name, old ? +old.getAttribute('width') : 18);
  if (old) old.replaceWith(fresh); else b.prepend(fresh);
  if (label) { b.title = label; b.setAttribute('aria-label', label); }
}

let uidSeq = 0;
const uid = (p) => 'ss-' + p + '-' + (++uidSeq);

function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec + 1e-6));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
}

function safeFileName(name) {
  const s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  return (s || 'Album').slice(0, 120);
}

function looksAbsoluteMp4(p) {
  return (/^\//.test(p) || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p)) && /\.mp4$/i.test(p);
}

function basename(p) { return String(p || '').split(/[\\/]/).pop(); }

function trapFocus(e, box) {
  const f = [...box.querySelectorAll('button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter((n) => !n.disabled && n.offsetParent !== null);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// ================================================================ the studio

class Studio {
  constructor(root, ctx) {
    this.root = root;
    this.ctx = ctx;
    this.t = ctx.t;
    this.project = ctx.project || {};
    this.pid = this.project.id;
    this.version = this.project.version;
    this.settings = albumSettings(this.project);
    this.lastGood = normSettings(this.settings);
    this.timeline = null;
    this.photos = new Map();
    this.dev = false;
    this.alive = true;

    this.time = 0;
    this.playing = false;
    this.buffering = false;
    this.lastNow = 0;
    this.raf = 0;
    this.dirty = true;
    this.drawnKey = '';
    this.cur = -2;
    this.shownSecond = -1;

    this.saveTimer = 0;
    this.saving = null;
    this.saveAgain = false;

    this.job = null;
    this.jobTimer = 0;
    this.jobWatch = null;
    this.exp = null;
    this.fsIdleTimer = 0;
    this.controls = [];
    this.stripEls = new Map();
    this.off = [];

    this.pics = new Pics(
      (id, kind) => (kind === 'f' ? ctx.fullUrl(id) : ctx.thumbUrl(id)),
      () => { if (this.alive) { this.dirty = true; this.requestFrame(); } },
    );
  }

  // ---------------------------------------------------------------- lifecycle

  mount() {
    this.build();
    this.root.append(this.el.ss);
    this.listen(this.el.ss, 'keydown', (e) => this.onKey(e));
    // When the focused element was re-rendered away, keys come from <body>: they are still the studio's, and the
    // editor underneath must not get them. A dialog of the album UI over the studio keeps its own keys.
    this.listen(window, 'keydown', (e) => {
      if (e.target !== document.body && e.target !== document.documentElement) return;
      const overlays = document.getElementById('overlays');
      if (overlays && overlays.childElementCount) return;
      this.onKey(e);
    }, true);
    this.listen(this.el.ss, 'pointerdown', (e) => {
      if (!e.target.closest('button, input, select, textarea, label, a, [tabindex]')) this.el.ss.focus({ preventScroll: true });
    });
    this.listen(document, 'visibilitychange', () => { if (document.hidden && this.playing) this.setPlaying(false); });
    this.listen(document, 'fullscreenchange', () => this.onFullscreenChange());
    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this.el.stage);
    this.el.ss.focus({ preventScroll: true });
    this.load();
  }

  listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    this.off.push(() => target.removeEventListener(type, fn, opts));
  }

  destroy() {
    if (!this.alive) return;
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = 0; this.flushSave(); }   // keep the last change
    this.alive = false;
    this.playing = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    clearTimeout(this.jobTimer);
    clearTimeout(this.fsIdleTimer);
    if (this.ro) this.ro.disconnect();
    for (const f of this.off) f();
    this.off = [];
    if (document.fullscreenElement && this.el.ss.contains(document.fullscreenElement)) document.exitFullscreen().catch(() => {});
    this.pics.dispose();
    this.el.ss.remove();
  }

  async close() {
    if (this.saveTimer || this.saving) {
      clearTimeout(this.saveTimer);
      this.saveTimer = 0;
      try { await this.flushSave(); } catch (err) { /* reported by flushSave */ }
    }
    this.ctx.onClose();   // the editor reloads the project (our saves bumped its version)
  }

  // ---------------------------------------------------------------- data

  async load() {
    this.showStage('loading');
    const path = '/api/projects/' + encodeURIComponent(this.pid);
    const photosP = this.ctx.api('GET', path + '/photos').then(
      (r) => { this.photos = new Map(((r && r.photos) || []).map((p) => [p.id, p])); },
      (err) => { console.warn('[albumist] slideshow photos', err); },
    );
    let res = null, err = null;
    try { res = await this.ctx.api('GET', path + '/slideshow'); } catch (e) { err = e; }
    await photosP;
    if (!this.alive) return;
    if (err) {
      if (err.status === 404 && (err.error || err.key) === 'not_found') {
        this.dev = true;   // this server has no video endpoints yet: preview locally
        this.settings = albumSettings(this.project);
        this.lastGood = normSettings(this.settings);
        this.refreshControls();
        this.setTimeline(devTimeline(this.project, this.photos, this.settings, this.ctx.getLang()));
        this.updateTop();
        return;
      }
      this.showStage('error', err);
      return;
    }
    this.applyServer(res, null);
    this.refreshJob();
  }

  /** A GET/POST /slideshow answer: {settings, timeline, version?}. `sent` = the settings that POST carried. */
  applyServer(res, sent) {
    if (!res) return;
    if (Number.isInteger(res.version)) this.version = res.version;
    if (res.settings) {
      const server = normSettings(res.settings);
      this.lastGood = server;
      // a newer local change is still on its way: keep showing it
      const newer = this.saveTimer || this.saveAgain || (sent && JSON.stringify(sent) !== JSON.stringify(this.settings));
      if (!newer) this.settings = server;
      this.refreshControls();
    }
    if (res.timeline) this.setTimeline(res.timeline);
  }

  setTimeline(raw) {
    const tl = normTimeline(raw);
    if (!tl) return;
    // keep the playhead on the same photo, at the same offset into it
    const old = this.timeline;
    let t = this.time;
    if (old && old.clips.length) {
      const i = this.clipIndexAt(this.time);
      const c = old.clips[i];
      if (c) {
        const twin = tl.clips.find((x) => x.photo === c.photo);
        if (twin) t = twin.start + Math.min(this.time - c.start, twin.end - twin.start - 1e-3);
      }
    }
    this.timeline = tl;
    this.time = clamp(t, 0, tl.duration);
    this.cur = -2;
    this.dirty = true;
    this.buildStrip();
    this.updateTop();
    this.buildTicks();
    if (!tl.clips.length) this.showStage(this.candidates().length ? 'all_skipped' : 'empty');
    else this.showStage('player');
    this.layout();
    this.prefetch();
    this.requestFrame();
  }

  candidates() { return candidateOrder(this.project, this.photos, this.settings.order); }

  // ---------------------------------------------------------------- settings changes + saving

  change(mutator) {
    const next = normSettings(JSON.parse(JSON.stringify(this.settings)));
    mutator(next);
    if (next.transition_seconds >= next.seconds) next.transition_seconds = Math.max(0, round1(next.seconds - 0.1));
    const same = JSON.stringify(next) === JSON.stringify(this.settings);
    this.settings = next;
    this.refreshControls();
    if (same) return;   // every save is an undo step: nothing changed, nothing to save
    if (this.dev) {
      this.setTimeline(devTimeline(this.project, this.photos, this.settings, this.ctx.getLang()));
      return;
    }
    this.setSaveState('saving');
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveTimer = 0; this.flushSave(); }, SAVE_DEBOUNCE_MS);
  }

  async flushSave() {
    if (this.dev) return;
    if (this.saving) { this.saveAgain = true; return this.saving; }
    const run = async () => {
      let sent = JSON.parse(JSON.stringify(this.settings));
      const path = '/api/projects/' + encodeURIComponent(this.pid) + '/slideshow';
      try {
        let res;
        try {
          res = await this.ctx.api('POST', path, { version: this.version, settings: sent });
        } catch (err) {
          if ((err.error || err.key) !== 'stale_version') throw err;
          // someone else (undo in another window, a rescan) bumped the version: take the current one and retry once
          const view = await this.ctx.reloadProject();
          if (view) { this.project = view; this.version = view.version; }
          sent = JSON.parse(JSON.stringify(this.settings));
          res = await this.ctx.api('POST', path, { version: this.version, settings: sent });
        }
        if (!this.alive) return;
        if (!Number.isInteger(res && res.version)) {
          // the answer did not say the new version: ask for it, or the next save would be refused as stale
          const view = await this.ctx.reloadProject();
          if (view && Number.isInteger(view.version)) { this.project = view; this.version = view.version; }
        }
        this.applyServer(res, sent);
        if (!this.saveTimer && !this.saveAgain) this.setSaveState('saved');
      } catch (err) {
        if (!this.alive) return;
        console.warn('[albumist] slideshow save', err);
        this.ctx.toast(this.t('video.save_failed') + ': ' + this.errText(err), 'error');
        if (!this.saveTimer && !this.saveAgain) {
          this.settings = normSettings(this.lastGood);
          this.refreshControls();
          this.setSaveState('error');
          if ((err.error || err.key) === 'stale_version') this.load();
        }
      }
    };
    this.saving = run().finally(() => {
      this.saving = null;
      if (this.saveAgain && this.alive) { this.saveAgain = false; this.flushSave(); }
    });
    return this.saving;
  }

  setSaveState(state) {
    const n = this.el.save;
    n.textContent = '';
    n.classList.toggle('err', state === 'error');
    if (state === 'saving') add(n, el('span', 'spinner inline'), el('span', '', this.t('video.saving')));
    else if (state === 'saved') add(n, icon('check', 15), el('span', '', this.t('video.saved')));
    else if (state === 'error') add(n, icon('alert', 15), el('span', '', this.t('video.save_failed')));
  }

  errText(err) {
    const key = (err && (err.error || err.key)) || 'generic';
    if (VIDEO_STRINGS.ro['video.err.' + key]) return this.t('video.err.' + key);
    return this.t('video.err.generic');
  }

  // ---------------------------------------------------------------- DOM

  build() {
    const t = this.t;
    const E = this.el = {};
    E.ss = el('div', 'ss');
    E.ss.tabIndex = -1;
    E.ss.setAttribute('role', 'region');
    E.ss.setAttribute('aria-label', t('video.heading'));

    // top bar
    const top = el('header', 'ss-top');
    const back = button(t('video.back'), { cls: 'btn ghost', icon: 'back', onClick: () => this.close() });
    back.setAttribute('aria-label', t('video.back'));
    const heading = add(el('div', 'ss-heading'), el('span', 'ss-kicker', t('video.heading')), el('span', 'ss-name', this.project.name || ''));
    E.facts = el('div', 'ss-facts');
    E.save = el('span', 'ss-save');
    E.save.setAttribute('role', 'status');
    E.jobChip = button('', { cls: 'ss-fact job', icon: 'film', iconSize: 14, onClick: () => this.openExport() });
    E.jobChip.hidden = true;
    E.exportBtn = button(t('video.export'), { cls: 'btn primary', icon: 'export', onClick: () => this.openExport() });
    add(top, back, heading, E.facts, el('span', 'spacer'), E.save, E.jobChip, E.exportBtn);

    // settings
    E.side = el('aside', 'ss-side');
    E.side.setAttribute('aria-label', t('video.settings'));
    add(E.side, el('h2', 'ss-side-title', t('video.settings')));
    this.buildSettings(E.side);

    // player
    E.main = el('section', 'ss-main');
    E.main.setAttribute('aria-label', t('video.player'));
    E.stage = el('div', 'ss-stage');
    E.screen = el('div', 'ss-screen paused');
    E.canvas = el('canvas', 'ss-canvas');
    E.canvas.setAttribute('role', 'img');
    E.canvas.setAttribute('aria-label', t('video.player'));
    this.g = E.canvas.getContext('2d', { alpha: false });
    E.screenBtn = button('', { cls: 'ss-screen-btn', title: t('video.play'), onClick: () => this.togglePlay() });
    E.screenBtn.addEventListener('dblclick', (e) => { e.preventDefault(); this.toggleFullscreen(); });
    const big = add(el('span', 'ss-bigplay'), icon('play', 34));
    E.screenBtn.append(big);
    E.buffer = add(el('span', 'ss-buffer'), el('span', 'spinner'), el('span', '', t('video.buffering')));
    add(E.screen, E.canvas, E.screenBtn, E.buffer);
    E.stageMsg = el('div', 'ss-stage-msg');
    add(E.stage, E.screen, E.stageMsg);

    const ctl = el('div', 'ss-controls');
    E.prev = button('', { cls: 'ss-ctl', icon: 'prev', title: t('video.prev'), onClick: () => this.step(-1) });
    E.play = button('', { cls: 'ss-ctl play', icon: 'play', iconSize: 20, title: t('video.play'), onClick: () => this.togglePlay() });
    E.next = button('', { cls: 'ss-ctl', icon: 'next', title: t('video.next'), onClick: () => this.step(1) });
    E.timeText = el('span', 'ss-time');
    E.timeText.setAttribute('aria-hidden', 'true');
    const wrap = el('div', 'ss-scrub-wrap');
    E.ticks = el('div', 'ss-ticks');
    E.scrub = el('input', 'ss-scrub');
    E.scrub.type = 'range';
    E.scrub.min = '0';
    E.scrub.step = 'any';
    E.scrub.setAttribute('aria-label', t('video.scrub'));
    E.scrub.addEventListener('input', () => this.seek(+E.scrub.value));
    add(wrap, E.ticks, E.scrub);
    E.fs = button('', { cls: 'ss-ctl', icon: 'expand', title: t('video.fullscreen'), onClick: () => this.toggleFullscreen() });
    add(ctl, E.prev, E.play, E.next, E.timeText, wrap, E.fs);
    add(E.main, E.stage, ctl);
    this.listen(E.main, 'pointermove', () => this.poke());

    // filmstrip
    E.strip = el('section', 'ss-strip');
    E.strip.setAttribute('aria-label', t('video.strip'));
    const head = add(el('div', 'ss-strip-head'), el('span', 'ss-strip-title', t('video.strip')), el('span', '', t('video.strip_hint')));
    E.stripCount = el('span', '');
    head.append(E.stripCount);
    E.stripList = el('ol', 'ss-strip-list');
    add(E.strip, head, E.stripList);

    // export dialog host
    E.dialogHost = el('div', 'ss-dialog-host');

    add(E.ss, top, E.side, E.main, E.strip, E.dialogHost);
    this.updateTop();
  }

  // ---- settings panel

  buildSettings(side) {
    const t = this.t;
    const S = () => this.settings;

    const timing = this.group(t('video.sec_timing'));
    timing.append(
      this.choice({
        label: t('video.order'), kind: 'seg',
        options: [{ value: 'album', label: t('video.order_album') }, { value: 'date', label: t('video.order_date') }],
        get: () => S().order, set: (v) => this.change((s) => { s.order = v; }),
      }),
      this.slider({
        label: t('video.seconds'), min: LIMITS.seconds[0], max: LIMITS.seconds[1], step: 0.5,
        get: () => S().seconds,
        set: (v) => this.change((s) => { s.seconds = v; }),
        fmt: (v) => t('video.sec_value', { n: v }),
      }),
      this.choice({
        label: t('video.transition'),
        options: TRANSITIONS.map((v) => ({
          value: v,
          node: add(el('span', 'ss-mini tr-' + v), el('i', 'a'), el('i', 'b')),
          label: t('video.tr_' + v),
        })),
        get: () => S().transition, set: (v) => this.change((s) => { s.transition = v; }),
      }),
    );
    const trLen = this.slider({
      label: t('video.transition_seconds'), min: 0.2, max: LIMITS.transition[1], step: 0.1,
      get: () => S().transition_seconds,
      set: (v) => this.change((s) => { s.transition_seconds = v; }),
      fmt: (v) => t('video.sec_value', { n: v }),
      hint: t('video.transition_max'),
      refresh: (api) => {
        const s = S();
        api.setDisabled(s.transition === 'none');
        api.setMax(Math.max(0.2, Math.min(LIMITS.transition[1], round1(s.seconds - 0.1))));
      },
    });
    timing.append(trLen);
    side.append(timing);

    const look = this.group(t('video.sec_look'));
    const motion = this.check({
      label: t('video.motion'), hint: t('video.motion_hint'),
      get: () => S().motion === 'kenburns', set: (on) => this.change((s) => { s.motion = on ? 'kenburns' : 'none'; }),
    });
    look.append(
      motion,
      this.choice({
        label: t('video.fit'),
        options: FITS.map((v) => ({
          value: v,
          node: add(el('span', 'ss-mini fit-' + v), v === 'fit_blur' ? el('i', 'bg') : null, el('i', 'a')),
          label: t('video.' + (v === 'fill' ? 'fit_fill' : v)),
          sub: t('video.' + (v === 'fill' ? 'fit_fill' : v) + '_hint'),
        })),
        get: () => S().fit, set: (v) => this.change((s) => { s.fit = v; }),
      }),
    );
    side.append(look);

    const text = this.group(t('video.sec_text'));
    text.append(this.choice({
      label: t('video.captions'), kind: 'seg',
      options: CAPTIONS.map((v) => ({ value: v, label: t('video.cap_' + v) })),
      get: () => S().captions, set: (v) => this.change((s) => { s.captions = v; }),
    }));
    const titleBox = el('div', 'ss-title-fields');
    const titleIn = el('input', 'input');
    titleIn.type = 'text';
    titleIn.maxLength = 120;
    titleIn.id = uid('title');
    titleIn.placeholder = this.project.name || '';
    titleIn.addEventListener('input', () => this.change((s) => { s.title.text = titleIn.value; }));
    const titleLab = el('label', 'ss-label', t('video.title_text'));
    titleLab.htmlFor = titleIn.id;
    add(titleBox, add(el('div', 'ss-field'), titleLab, titleIn));
    titleBox.append(this.slider({
      label: t('video.title_seconds'), min: LIMITS.title[0], max: LIMITS.title[1], step: 0.5,
      get: () => S().title.seconds, set: (v) => this.change((s) => { s.title.seconds = v; }),
      fmt: (v) => t('video.sec_value', { n: v }),
    }));
    text.append(this.check({
      label: t('video.title_show'),
      get: () => S().title.show, set: (on) => this.change((s) => { s.title.show = on; }),
    }), titleBox);
    this.controls.push(() => {
      titleBox.hidden = !S().title.show;
      if (document.activeElement !== titleIn) titleIn.value = S().title.text;
    });
    side.append(text);

    const file = this.group(t('video.sec_file'));
    file.append(
      this.choice({
        label: t('video.resolution'),
        options: RES_ORDER.map((v) => {
          const [w, h] = RESOLUTIONS[v];
          const k = 24 / Math.max(w, h);
          const glyph = el('i');
          glyph.style.width = Math.round(w * k) + 'px';
          glyph.style.height = Math.round(h * k) + 'px';
          return { value: v, node: add(el('span', 'ss-aspect'), glyph), label: t('video.res_' + v), sub: w + '×' + h, mono: true };
        }),
        get: () => S().resolution, set: (v) => this.change((s) => { s.resolution = v; }),
      }),
      this.choice({
        label: t('video.fps'), kind: 'seg', hint: t('video.fps_hint'),
        options: FPS_LIST.map((v) => ({ value: v, label: v === 25 ? t('video.fps_25') : String(v) })),
        get: () => S().fps, set: (v) => this.change((s) => { s.fps = +v; }),
      }),
    );
    side.append(file);
    this.refreshControls();
  }

  group(title) {
    const g = el('section', 'ss-group');
    g.append(el('h3', 'ss-group-title', title));
    return g;
  }

  /** A radiogroup of tiles or segment buttons (arrow keys move the choice, roving tabindex). */
  choice({ label, options, get, set, kind = 'tiles', hint }) {
    const field = el('div', 'ss-field');
    const lab = el('div', 'ss-label');
    lab.id = uid('lab');
    lab.append(el('span', '', label));
    const group = el('div', kind === 'seg' ? 'seg' : 'ss-tiles');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', lab.id);
    const items = options.map((o) => {
      const b = el('button', kind === 'seg' ? 'seg-btn' : 'ss-tile');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      if (o.node) b.append(o.node);
      b.append(el('span', '', o.label));
      if (o.sub) b.append(el('span', 'ss-tile-sub' + (o.mono ? ' mono' : ''), o.sub));
      b.addEventListener('click', () => set(o.value));
      group.append(b);
      return { b, value: o.value };
    });
    group.addEventListener('keydown', (e) => {
      const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      const live = items.filter((x) => !x.b.disabled);
      const i = live.findIndex((x) => x.b === document.activeElement);
      const next = live[(i + d + live.length) % live.length];
      next.b.focus();
      set(next.value);
    });
    add(field, lab, group, hint ? el('div', 'ss-hint', hint) : null);
    this.controls.push(() => {
      const v = String(get());
      for (const x of items) {
        const on = String(x.value) === v;
        x.b.setAttribute('aria-checked', on ? 'true' : 'false');
        x.b.classList.toggle('on', on);
        x.b.tabIndex = on ? 0 : -1;
      }
    });
    return field;
  }

  /** A labelled slider; `refresh(api)` may disable it or lower its max from the other settings. */
  slider({ label, min, max, step, get, set, fmt, hint, refresh }) {
    const field = el('div', 'ss-field');
    const lab = el('label', 'ss-label');
    const input = el('input', 'ss-range');
    input.type = 'range';
    input.id = uid('rng');
    lab.htmlFor = input.id;
    const val = el('span', 'ss-value');
    add(lab, el('span', '', label), val);
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    const hintEl = hint ? el('div', 'ss-hint warn', hint) : null;
    if (hintEl) hintEl.hidden = true;
    let curMax = max;
    const paint = (v) => {
      val.textContent = fmt(v);
      const pct = ((Math.min(v, curMax) - min) / Math.max(1e-9, curMax - min)) * 100;
      input.style.setProperty('--pct', clamp(pct, 0, 100) + '%');
      input.setAttribute('aria-valuetext', fmt(v));
    };
    input.addEventListener('input', () => {
      const v = +input.value;
      paint(v);
      set(v);
    });
    const api = {
      setDisabled(on) { input.disabled = on; field.classList.toggle('disabled', on); },
      setMax(m) {
        curMax = m;
        input.max = String(m);
        if (hintEl) hintEl.hidden = !(get() >= m - 1e-9 && m < max);
      },
    };
    add(field, lab, input, hintEl);
    this.controls.push(() => {
      if (refresh) refresh(api);
      const v = get();
      if (document.activeElement !== input) input.value = String(v);
      paint(v);
    });
    return field;
  }

  check({ label, hint, get, set }) {
    const wrap = el('div', 'ss-field');
    const lab = el('label', 'check');
    const box = el('input');
    box.type = 'checkbox';
    box.addEventListener('change', () => set(box.checked));
    add(lab, box, el('span', '', label));
    add(wrap, lab, hint ? el('div', 'ss-hint', hint) : null);
    this.controls.push(() => { box.checked = !!get(); });
    return wrap;
  }

  refreshControls() { for (const f of this.controls) f(); }

  // ---- top bar facts

  updateTop() {
    const E = this.el;
    if (!E) return;
    const t = this.t;
    const tl = this.timeline;
    E.facts.textContent = '';
    if (this.dev) {
      const d = el('span', 'ss-fact dev', t('video.dev_badge'));
      d.title = t('video.dev_hint');
      E.facts.append(d);
    }
    if (tl) {
      const n = tl.clips.length;
      const skipped = this.settings.skip.filter((id) => this.candidates().includes(id)).length;
      add(E.facts,
        el('span', 'ss-fact', t('video.n_photos', { n }) + (skipped ? ' · ' + t('video.skipped_count', { n: skipped }) : '')),
        el('span', 'ss-fact', fmtClock(tl.duration)),
        el('span', 'ss-fact muted opt', tl.width + '×' + tl.height + ' · ' + tl.fps + ' fps'));
      E.stripCount.textContent = '· ' + t('video.n_photos', { n });
    }
    const running = this.job && this.job.state === 'running';
    E.exportBtn.disabled = !tl || !tl.clips.length || this.dev || running;
    E.exportBtn.title = this.dev ? t('video.dev_hint') : '';
  }

  // ---- stage states

  showStage(kind, err) {
    const E = this.el;
    const t = this.t;
    E.stageMsg.textContent = '';
    const player = kind === 'player';
    E.screen.hidden = !player;
    E.stageMsg.hidden = player;
    for (const b of [E.prev, E.play, E.next, E.scrub, E.fs]) b.disabled = !player;
    if (player) return;
    if (this.playing) this.setPlaying(false);
    if (kind === 'loading') {
      add(E.stageMsg, add(el('div', 'ss-loading'), el('span', 'spinner big'), el('span', '', t('video.loading'))));
      return;
    }
    const box = el('div', 'state-block ss-stage-state' + (kind === 'error' ? ' error' : ''));
    const ic = add(el('div', 'state-icon'), icon(kind === 'error' ? 'alert' : 'film', 28));
    if (kind === 'error') {
      add(box, ic, el('h2', 'state-title', t('video.load_error')), el('p', 'state-text', this.errText(err)),
        add(el('div', 'state-actions'),
          button(t('video.retry'), { cls: 'btn primary', icon: 'refresh', onClick: () => this.load() }),
          button(t('video.back'), { cls: 'btn light', icon: 'back', onClick: () => this.close() })));
    } else if (kind === 'all_skipped') {
      add(box, ic, el('h2', 'state-title', t('video.all_skipped_title')), el('p', 'state-text', t('video.all_skipped_text')));
    } else {
      add(box, ic, el('h2', 'state-title', t('video.empty_title')), el('p', 'state-text', t('video.empty_text')),
        add(el('div', 'state-actions'), button(t('video.back'), { cls: 'btn primary', icon: 'back', onClick: () => this.close() })));
    }
    E.stageMsg.append(box);
  }

  // ---- canvas sizing

  layout() {
    const tl = this.timeline;
    const E = this.el;
    if (!tl || !this.alive) return;
    const cs = getComputedStyle(E.stage);
    const aw = E.stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const ah = E.stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (aw < 10 || ah < 10) return;
    const ar = tl.width / tl.height;
    let w = aw, h = aw / ar;
    if (h > ah) { h = ah; w = ah * ar; }
    w = Math.floor(w);
    h = Math.floor(h);
    E.screen.style.width = w + 'px';
    E.screen.style.height = h + 'px';
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (bw > tl.width) { bw = tl.width; bh = tl.height; }   // never more pixels than the video itself
    if (E.canvas.width !== bw || E.canvas.height !== bh) {
      E.canvas.width = bw;
      E.canvas.height = bh;
      this.layerCanvas = null;
      this.dirty = true;
      this.requestFrame();
    }
  }

  // ---- drawing

  requestFrame() {
    if (!this.raf && this.alive) this.raf = requestAnimationFrame((now) => this.frame(now));
  }

  frame(now) {
    this.raf = 0;
    if (!this.alive) return;
    const tl = this.timeline;
    if (this.playing && tl) {
      const dt = clamp((now - this.lastNow) / 1000, 0, 0.25);
      this.lastNow = now;
      if (!this.buffering) this.time = Math.min(tl.duration, this.time + dt);
      if (this.time >= tl.duration) { this.time = tl.duration; this.setPlaying(false); }
    }
    this.render();
    if (this.playing) this.requestFrame();
  }

  render() {
    const tl = this.timeline;
    if (!tl || this.el.screen.hidden) return;
    const fps = tl.fps || 30;
    const n = Math.floor(this.time * fps + 1e-6);
    const key = n + ':' + this.el.canvas.width + 'x' + this.el.canvas.height;
    if (key !== this.drawnKey || this.dirty) {
      this.dirty = false;
      this.drawnKey = key;
      const missing = this.drawFrame(Math.min(n / fps, tl.duration));
      this.buffering = missing && this.playing;
      this.el.screen.classList.toggle('buffering', this.buffering);
    }
    this.updateTimeUI();
  }

  /** Draws the frame at time t; returns true when a photo it needs is still loading. */
  drawFrame(t) {
    const tl = this.timeline;
    const g = this.g;
    const W = this.el.canvas.width, H = this.el.canvas.height;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.fillStyle = STYLE.black;
    g.fillRect(0, 0, W, H);
    const fs = frameState(tl, t);
    let missing = false;
    for (const L of fs.layers) {
      const id = L.item.kind === 'clip' ? L.item.clip.photo : L.item.title.photo;
      if (!id) continue;
      if (!this.pics.best(id) && !this.pics.failed(id)) {
        missing = true;
        this.pics.want(id, 't', -1);   // the small thumbnail arrives first and stands in meanwhile
        this.pics.want(id, 'f', 0);
      }
    }
    for (const L of fs.layers) this.drawLayer(g, L, t, W, H);
    return missing;
  }

  drawLayer(g, L, t, W, H) {
    const direct = L.alpha >= 0.999;
    let target = g;
    if (!direct) {
      // A fading shot is blended as one flat image (like the export's per-frame blend), not primitive by
      // primitive: otherwise its background would darken its own photo while it fades.
      if (!this.layerCanvas || this.layerCanvas.width !== W || this.layerCanvas.height !== H) {
        this.layerCanvas = makeCanvas(W, H);
        this.layerG = this.layerCanvas.getContext('2d', { alpha: false });
      }
      target = this.layerG;
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalAlpha = 1;
    }
    if (direct) {
      g.save();
      this.transformLayer(g, L, W, H);
      g.beginPath();
      g.rect(0, 0, W, H);
      g.clip();
    }
    if (L.item.kind === 'title') this.drawTitle(target, L.item.title, W, H);
    else this.drawClip(target, L.item.clip, t, W, H);
    if (direct) { g.restore(); return; }
    g.save();
    g.globalAlpha = clamp01(L.alpha);
    this.transformLayer(g, L, W, H);
    g.drawImage(this.layerCanvas, 0, 0);
    g.restore();
  }

  transformLayer(g, L, W, H) {
    if (L.dx) g.translate(L.dx * W, 0);
    if (L.scale && Math.abs(L.scale - 1) > 1e-6) {
      g.translate(W / 2, H / 2);
      g.scale(L.scale, L.scale);
      g.translate(-W / 2, -H / 2);
    }
  }

  /** The title card: the first photo blurred and darkened behind the lettering (a plain dark card without it). */
  drawTitle(g, title, W, H) {
    const src = title.photo ? this.pics.turned(this.pics.best(title.photo), title.rot) : null;
    if (src) {
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(blurredCover(src, W, H, STYLE.blur.titleBrightness), 0, 0, W, H);
    } else {
      g.fillStyle = STYLE.titleBg;
      g.fillRect(0, 0, W, H);
    }
    drawTitleText(g, String(title.text || ''), String(title.subtitle || ''), W, H);
  }

  drawClip(g, clip, t, W, H) {
    const src = this.pics.turned(this.pics.best(clip.photo), clip.rot);
    g.fillStyle = !src && this.pics.failed(clip.photo) ? STYLE.placeholder : STYLE.black;
    g.fillRect(0, 0, W, H);
    if (src) {
      // from/to are in the turned photo's pixels (clip.w × clip.h); the preview is a downscaled copy, turned alike
      const ph = this.photos.get(clip.photo);
      const sideways = Math.round((+clip.rot || 0) / 90) % 2 !== 0;
      const pw = +clip.w || (ph && (sideways ? ph.h : ph.w)) || src.w;
      const phh = +clip.h || (ph && (sideways ? ph.w : ph.h)) || src.h;
      const kx = src.w / pw, ky = src.h / phh;
      const r = clipRectAt(clip, t);
      const s = Math.min(W / r[2], H / r[3]);
      const dw = r[2] * s, dh = r[3] * s;
      const dx = (W - dw) / 2, dy = (H - dh) / 2;
      const fit = this.timeline.fit || this.settings.fit;
      if (fit === 'fit_blur') {
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
        g.drawImage(blurredCover(src, W, H, STYLE.blur.brightness), 0, 0, W, H);
      }
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      drawCrop(g, src.img, src.w, src.h, r[0] * kx, r[1] * ky, r[2] * kx, r[3] * ky, dx, dy, dw, dh);
    }
    if (clip.caption) drawCaption(g, clip.caption, W, H);
  }

  // ---- playback

  clipIndexAt(t) {
    const clips = this.timeline ? this.timeline.clips : [];
    let lo = 0, hi = clips.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (clips[mid].start <= t + 1e-9) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  /** The moment a clip is fully on screen: after the transition that brings it in. */
  clipShowAt(i) {
    const tl = this.timeline;
    const c = tl.clips[i];
    if (!c) return 0;
    for (const x of tl.transitions) {
      if (x.at <= c.start + 1e-6 && x.at + x.seconds > c.start + 1e-6) return Math.min(c.end, x.at + x.seconds);
    }
    return c.start;
  }

  seek(t) {
    if (!this.timeline) return;
    this.time = clamp(t, 0, this.timeline.duration);
    this.dirty = true;
    this.requestFrame();
    this.prefetch();
  }

  step(dir) {
    const tl = this.timeline;
    if (!tl || !tl.clips.length) return;
    const i = this.clipIndexAt(this.time);
    let target;
    if (dir < 0) {
      if (i >= 0 && this.time - this.clipShowAt(i) > 0.6) target = this.clipShowAt(i);
      else target = i > 0 ? this.clipShowAt(i - 1) : 0;
    } else {
      target = i + 1 < tl.clips.length ? this.clipShowAt(i + 1) : tl.duration;
    }
    this.seek(target);
  }

  togglePlay() { this.setPlaying(!this.playing); }

  setPlaying(on) {
    const tl = this.timeline;
    if (on && (!tl || !tl.clips.length || this.el.screen.hidden)) return;
    if (on && this.time >= tl.duration - 1e-3) this.time = 0;
    this.playing = on;
    this.lastNow = performance.now();
    if (!on) { this.buffering = false; this.el.screen.classList.remove('buffering'); }
    const label = this.t(on ? 'video.pause' : 'video.play');
    setIcon(this.el.play, on ? 'pause' : 'play', label);
    this.el.screenBtn.title = label;
    this.el.screenBtn.setAttribute('aria-label', label);
    this.el.screen.classList.toggle('paused', !on);
    this.poke();
    this.dirty = true;
    this.requestFrame();
  }

  prefetch() {
    const tl = this.timeline;
    if (!tl || !tl.clips.length) return;
    const i = Math.max(0, this.clipIndexAt(this.time));
    const keep = new Set();
    for (let k = i - PRELOAD_BEHIND; k <= i + PRELOAD_AHEAD; k++) {
      const c = tl.clips[k];
      if (!c) continue;
      keep.add('f:' + c.photo);
      keep.add('t:' + c.photo);
      this.pics.want(c.photo, 'f', Math.abs(k - i) + (k < i ? 0.5 : 0));
    }
    this.pics.cancelExcept(keep);
    this.pics.trim(keep);
  }

  updateTimeUI() {
    const tl = this.timeline;
    const E = this.el;
    if (!tl) return;
    const max = tl.duration;
    if (+E.scrub.max !== max) E.scrub.max = String(max);
    if (document.activeElement !== E.scrub || this.playing) E.scrub.value = String(this.time);
    E.scrub.style.setProperty('--pct', (max > 0 ? (this.time / max) * 100 : 0) + '%');
    const sec = Math.floor(this.time + 1e-6);
    if (sec !== this.shownSecond || E.timeText.dataset.total !== String(max)) {
      this.shownSecond = sec;
      E.timeText.dataset.total = String(max);
      E.timeText.textContent = '';
      add(E.timeText, el('b', '', fmtClock(this.time)), ' / ' + fmtClock(max));
      E.scrub.setAttribute('aria-valuetext', fmtClock(this.time) + ' / ' + fmtClock(max));
    }
    const i = this.clipIndexAt(this.time);
    if (i !== this.cur) {
      const old = this.stripEls.get(this.cur);
      if (old) old.classList.remove('cur');
      this.cur = i;
      const li = this.stripEls.get(i);
      if (li) {
        li.classList.add('cur');
        if (this.playing || document.activeElement !== li.querySelector('.ss-thumb')) {
          li.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: this.playing ? 'smooth' : 'auto' });
        }
      }
      this.prefetch();
    }
    const li = this.stripEls.get(i);
    const c = tl.clips[i];
    if (li && c) {
      const bar = li.querySelector('.ss-bar');
      if (bar) bar.style.transform = 'scaleX(' + clamp01((this.time - c.start) / (c.end - c.start)).toFixed(4) + ')';
    }
  }

  buildTicks() {
    const tl = this.timeline;
    const E = this.el;
    E.ticks.textContent = '';
    if (!tl || tl.clips.length > 120 || tl.duration <= 0) return;   // ticks only help when they are far apart
    for (const c of tl.clips) {
      const i = el('i');
      i.style.left = ((c.start / tl.duration) * 100).toFixed(3) + '%';
      E.ticks.append(i);
    }
  }

  // ---- full screen

  isFullscreen() { return document.fullscreenElement === this.el.main || this.el.main.classList.contains('fs'); }

  toggleFullscreen() {
    const main = this.el.main;
    if (document.fullscreenElement === main) { document.exitFullscreen().catch(() => {}); return; }
    if (main.classList.contains('fs')) { main.classList.remove('fs'); this.onFullscreenChange(); return; }
    if (document.fullscreenEnabled && main.requestFullscreen) {
      main.requestFullscreen().catch(() => { main.classList.add('fs'); this.onFullscreenChange(); });
    } else {
      main.classList.add('fs');   // the desktop webview may not offer the Fullscreen API: fill the window instead
      this.onFullscreenChange();
    }
  }

  onFullscreenChange() {
    if (!this.alive) return;
    const on = this.isFullscreen();
    setIcon(this.el.fs, on ? 'shrink' : 'expand', this.t(on ? 'video.exit_fullscreen' : 'video.fullscreen'));
    if (!on) this.el.main.classList.remove('idle');
    requestAnimationFrame(() => this.layout());
    this.poke();
  }

  /** In full screen, hide the controls and the pointer after a moment without movement while playing. */
  poke() {
    const main = this.el.main;
    main.classList.remove('idle');
    clearTimeout(this.fsIdleTimer);
    if (this.isFullscreen() && this.playing) {
      this.fsIdleTimer = setTimeout(() => { if (this.playing && this.isFullscreen()) main.classList.add('idle'); }, FS_IDLE_MS);
    }
  }

  // ---- keyboard

  onKey(e) {
    // The album editor's shortcuts (undo, Escape, …) must not act on the hidden album while the studio is open.
    e.stopPropagation();
    if (e.defaultPrevented) return;
    const tgt = e.target;
    const tag = tgt.tagName;
    const typing = (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(tgt.type))
      || tag === 'TEXTAREA' || tag === 'SELECT' || tgt.isContentEditable;
    if (this.exp && this.exp.box) {   // the export dialog is modal: no player shortcuts behind it
      if (e.key === 'Escape') { e.preventDefault(); this.closeExport(); }
      else if (e.key === 'Tab') trapFocus(e, this.exp.box);
      return;
    }
    if (typing) {
      if (e.key === 'Escape') tgt.blur();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) {
      const k = (e.key || '').toLowerCase();
      if (k === 'z' || k === 'y') e.preventDefault();
      return;
    }
    const inSide = this.el.side.contains(tgt);
    switch (e.key) {
      case ' ':
      case 'k':
      case 'K':
        if (inSide && e.key === ' ') return;   // Space keeps activating the settings' own buttons
        e.preventDefault();
        this.togglePlay();
        return;
      case 'ArrowLeft':
      case 'ArrowRight': {
        if (inSide) return;
        e.preventDefault();
        const d = e.key === 'ArrowLeft' ? -1 : 1;
        if (tgt === this.el.scrub) this.seek(this.time + d * (e.shiftKey ? 5 : 1));
        else this.step(d);
        return;
      }
      case 'Home':
        if (inSide) return;
        e.preventDefault();
        this.seek(0);
        return;
      case 'End':
        if (inSide) return;
        e.preventDefault();
        if (this.timeline) this.seek(this.timeline.duration);
        return;
      case 'f':
      case 'F':
        e.preventDefault();
        this.toggleFullscreen();
        return;
      case 'Escape':
        if (this.el.main.classList.contains('fs')) { e.preventDefault(); this.toggleFullscreen(); }
        return;
      default:
    }
  }

  // ---------------------------------------------------------------- filmstrip

  /** The rot of the album cell a photo sits in (a left-out photo has no clip to carry it). */
  cellRot(id) {
    for (const pg of (this.ctx.project && this.ctx.project.pages) || []) {
      for (const cell of (pg && pg.slots) || []) {
        const i = cell && Array.isArray(cell.photos) ? cell.photos.indexOf(id) : -1;
        if (i >= 0) return Array.isArray(cell.rot) ? cell.rot[i] || 0 : cell.rot || 0;
      }
    }
    return 0;
  }

  stripOrder() {
    const tl = this.timeline;
    const order = tl.clips.map((c, i) => ({ id: c.photo, clip: i }));
    const skip = new Set(this.settings.skip);
    if (!skip.size) return order;
    // left-out photos are not in the timeline: show them where they would be, after the photo before them
    const inTl = new Set(order.map((o) => o.id));
    const after = new Map();
    let anchor = null;
    for (const id of this.candidates()) {
      if (skip.has(id)) {
        if (!after.has(anchor)) after.set(anchor, []);
        after.get(anchor).push({ id, clip: -1 });
      } else if (inTl.has(id)) anchor = id;
    }
    const out = [...(after.get(null) || [])];
    for (const o of order) out.push(o, ...(after.get(o.id) || []));
    return out;
  }

  buildStrip() {
    const E = this.el;
    const tl = this.timeline;
    const t = this.t;
    E.stripList.textContent = '';
    this.stripEls.clear();
    if (!tl) return;
    const aspect = tl.width / tl.height;
    const tw = Math.round(clamp(STRIP_THUMB_H * aspect, 38, 116));
    const contain = (tl.fit || this.settings.fit) !== 'fill';
    const ti = titleOf(tl);
    if (ti) {
      const li = el('li', 'ss-item title');
      const b = el('button', 'ss-thumb');
      b.type = 'button';
      b.style.width = tw + 'px';
      b.title = ti.title.text || '';
      b.setAttribute('aria-label', t('video.title_item') + ': ' + (ti.title.text || ''));
      add(b, el('span', '', ti.title.text || t('video.title_item')), el('span', 'ss-bar'));
      b.addEventListener('click', () => this.seek(0));
      add(li, b, add(el('span', 'ss-dur'), t('video.sec_value', { n: round1(ti.end - ti.start) })));
      E.stripList.append(li);
      this.stripEls.set(-1, li);
    }
    const frag = document.createDocumentFragment();
    this.stripOrder().forEach((entry, k) => frag.append(this.stripItem(entry, k + 1, tw, contain)));
    E.stripList.append(frag);
  }

  stripItem(entry, n, tw, contain) {
    const t = this.t;
    const ph = this.photos.get(entry.id);
    const skipped = entry.clip < 0;
    const li = el('li', 'ss-item' + (skipped ? ' skipped' : ''));
    const thumb = el('button', 'ss-thumb' + (contain ? ' contain' : ''));
    thumb.type = 'button';
    thumb.style.width = tw + 'px';
    thumb.setAttribute('aria-label', t('video.photo_n', { n }) + (ph && ph.name ? ', ' + ph.name : ''));
    if (ph) thumb.title = ph.name + (ph.taken ? ' · ' + ph.taken.slice(0, 10) : '');
    const img = el('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    img.src = this.ctx.thumbUrl(entry.id);
    const clip = entry.clip >= 0 ? this.timeline.clips[entry.clip] : null;
    const rot = ((Math.round((+(clip ? clip.rot : this.cellRot(entry.id)) || 0) / 90) * 90) % 360 + 360) % 360;
    if (rot) {
      // the photo as the album shows it: turned about the thumbnail's centre, sides swapped when sideways
      const sideways = rot % 180 !== 0;
      img.style.inset = 'auto';
      img.style.left = '50%';
      img.style.top = '50%';
      img.style.width = (sideways ? STRIP_THUMB_H : tw) + 'px';
      img.style.height = (sideways ? tw : STRIP_THUMB_H) + 'px';
      img.style.transform = 'translate(-50%, -50%) rotate(' + rot + 'deg)';
    }
    add(thumb, img, el('span', 'ss-num', n), el('span', 'ss-bar'), skipped ? el('span', 'ss-skipped-label', t('video.skipped')) : null);
    if (skipped) thumb.disabled = true;
    else thumb.addEventListener('click', () => this.seek(this.clipShowAt(entry.clip)));

    const skip = button('', {
      cls: 'ss-skip', icon: skipped ? 'eyeOff' : 'eye', iconSize: 14,
      title: t(skipped ? 'video.skip_off' : 'video.skip_on', { n }),
    });
    skip.setAttribute('aria-pressed', skipped ? 'true' : 'false');
    skip.addEventListener('click', () => {
      li.classList.toggle('skipped');
      this.change((s) => {
        const set = new Set(s.skip);
        if (set.has(entry.id)) set.delete(entry.id); else set.add(entry.id);
        s.skip = [...set];
      });
    });

    const dur = el('label', 'ss-dur');
    const input = el('input');
    input.type = 'number';
    input.inputMode = 'decimal';
    input.min = String(LIMITS.seconds[0]);
    input.max = String(LIMITS.seconds[1]);
    input.step = '0.5';
    const own = this.settings.durations[entry.id];
    input.placeholder = String(this.settings.seconds);
    if (own !== undefined) { input.value = String(own); dur.classList.add('custom'); dur.title = t('video.dur_custom'); }
    input.setAttribute('aria-label', t('video.dur_edit', { n }));
    input.disabled = skipped;
    input.addEventListener('change', () => this.setDuration(entry.id, input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { input.value = own !== undefined ? String(own) : ''; }
    });
    add(dur, input, 's');
    add(li, thumb, skip, dur);
    if (!skipped) this.stripEls.set(entry.clip, li);
    return li;
  }

  setDuration(id, raw) {
    const v = parseFloat(String(raw).replace(',', '.'));
    this.change((s) => {
      if (!Number.isFinite(v)) { delete s.durations[id]; return; }
      const d = round1(clamp(v, ...LIMITS.seconds));
      if (Math.abs(d - s.seconds) < 1e-9) delete s.durations[id];
      else s.durations[id] = d;
    });
  }

  // ---------------------------------------------------------------- export (MP4 job)

  videoPath(suffix = '') { return '/api/projects/' + encodeURIComponent(this.pid) + '/video' + suffix; }

  async refreshJob() {
    if (this.dev || !this.alive) return;
    let st;
    try { st = await this.ctx.api('GET', this.videoPath()); }
    catch (err) { console.warn('[albumist] video status', err); return; }
    if (!this.alive) return;
    this.onJob(st);
  }

  onJob(st) {
    const prev = this.job;
    this.job = st || null;
    const running = !!st && st.state === 'running';
    if (running) {
      const w = this.jobWatch || (this.jobWatch = { t0: performance.now(), d0: st.done || 0, rate: 0 });
      const now = performance.now();
      if ((st.done || 0) < w.d0) { w.t0 = now; w.d0 = st.done || 0; }
      const dt = (now - w.t0) / 1000;
      if (dt > 1.5 && st.done > w.d0) w.rate = (st.done - w.d0) / dt;
    } else {
      this.jobWatch = null;
    }
    const pct = running && st.total ? Math.floor((st.done / st.total) * 100) : 0;
    this.el.jobChip.hidden = !running;
    if (running) {
      const lbl = this.el.jobChip.querySelector('.lbl') || this.el.jobChip.appendChild(el('span', 'lbl'));
      lbl.textContent = this.t('video.export_chip', { pct });
    }
    this.updateTop();
    if (prev && prev.state === 'running' && st && st.state !== 'running') {
      if (st.state === 'done' && !(this.exp && this.exp.box)) this.ctx.toast(this.t('video.done_toast'), 'ok');
      if (st.state === 'error' && !(this.exp && this.exp.box) && !isCancelled(st)) {
        this.ctx.toast(this.t('video.export_error') + ': ' + this.errText({ error: st.error }), 'error');
      }
    }
    const finished = prev && prev.state === 'running' && st && st.state !== 'running';
    if (finished || running) {
      // also when the dialog is closed: opening it again shows how the export ended
      this.exp = this.exp || {};
      this.exp.view = running ? 'running' : isCancelled(st) ? 'cancelled' : st.state === 'done' ? 'done' : 'error';
    }
    if (this.exp && this.exp.box) this.renderExport();
    clearTimeout(this.jobTimer);
    if (running && this.alive) this.jobTimer = setTimeout(() => this.refreshJob(), JOB_POLL_MS);
  }

  openExport() {
    if (this.exp && this.exp.box) return;
    const t = this.t;
    if (this.playing) this.setPlaying(false);
    const back = el('div', 'modal-back');
    const box = el('div', 'modal');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const title = el('h2', 'modal-title', t('video.export_title'));
    title.id = uid('dlg');
    box.setAttribute('aria-labelledby', title.id);
    const x = button('', { cls: 'icon-btn', icon: 'x', title: t('video.close'), onClick: () => this.closeExport() });
    const head = add(el('div', 'modal-head'), title, x);
    const body = el('div', 'modal-body');
    const foot = el('div', 'modal-foot');
    add(box, head, body, foot);
    back.append(box);
    back.addEventListener('mousedown', (e) => { if (e.target === back) this.closeExport(); });
    const running = this.job && this.job.state === 'running';
    // reopening after a finished export shows its result again; anything else starts at the setup step
    const keep = this.exp && ['done', 'error', 'cancelled'].includes(this.exp.view) ? this.exp.view : 'setup';
    this.exp = {
      back, box, body, foot, prevFocus: document.activeElement,
      view: running ? 'running' : keep,
      dest: (this.exp && this.exp.dest) || null, manual: !!(this.exp && this.exp.manual), error: null,
    };
    this.el.dialogHost.append(back);
    this.renderExport();
    requestAnimationFrame(() => {
      back.classList.add('in');
      const first = box.querySelector('.modal-foot .btn.primary') || box.querySelector('input') || x;
      if (first) first.focus();
    });
  }

  closeExport() {
    const exp = this.exp;
    if (!exp || !exp.box) return;
    exp.back.classList.remove('in');
    setTimeout(() => exp.back.remove(), 180);
    const keep = { dest: exp.dest, manual: exp.manual, view: exp.view };
    this.exp = keep;
    if (exp.prevFocus && exp.prevFocus.focus && this.el.ss.contains(exp.prevFocus)) exp.prevFocus.focus();
    else this.el.ss.focus({ preventScroll: true });
  }

  renderExport() {
    const exp = this.exp;
    if (!exp || !exp.box) return;
    const active = document.activeElement;
    const had = !active || active === document.body || exp.box.contains(active);
    this.fillExport();
    if (had && !exp.box.contains(document.activeElement)) {   // the focused button was rebuilt: keep focus in the dialog
      const next = exp.foot.querySelector('.btn.primary') || exp.box.querySelector('input, button');
      if (next) next.focus({ preventScroll: true });
    }
  }

  fillExport() {
    const exp = this.exp;
    const t = this.t;
    const { body, foot } = exp;
    const tl = this.timeline;
    if (exp.view === 'running' && exp.progress) {   // a poll while running: update the numbers in place
      this.paintProgress(exp.progress);
      return;
    }
    exp.progress = null;
    body.textContent = '';
    foot.textContent = '';
    const wrap = el('div', 'ss-export');
    body.append(wrap);
    const left = el('div', 'modal-foot-left'), right = el('div', 'modal-foot-right');
    add(foot, left, right);

    if (exp.view === 'running') {
      const bar = el('div', 'progress big');
      const fill = el('div', 'progress-fill');
      bar.append(fill);
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      const frames = el('b'), eta = el('span');
      const line = add(el('div', 'ss-export-line'), add(el('span'), frames), eta);
      exp.progress = { bar, fill, frames, eta };
      this.paintProgress(exp.progress);
      add(wrap, add(el('div', 'ss-export-progress'), el('div', 'exp-progress', t('video.exporting')), bar, line),
        el('p', 'ss-hint', t('video.export_bg')));
      const cancel = button(t('video.cancel'), { cls: 'btn secondary', onClick: async () => {
        cancel.disabled = true;
        try { await this.ctx.api('POST', this.videoPath('/cancel'), {}); }
        catch (err) { this.ctx.toast(this.errText(err), 'error'); cancel.disabled = false; return; }
        this.refreshJob();
      } });
      left.append(cancel);
      right.append(button(t('video.close'), { cls: 'btn primary', onClick: () => this.closeExport() }));
      return;
    }

    if (exp.view === 'done') {
      const r = (this.job && this.job.result) || {};
      const meta = [r.size ? this.fmtSize(r.size) : null, Number.isFinite(+r.seconds) ? fmtClock(+r.seconds) : null,
        tl ? tl.width + '×' + tl.height : null].filter(Boolean).join(' · ');
      const path = el('input', 'input mono ss-path-input');
      path.readOnly = true;
      path.value = r.file || '';
      path.setAttribute('aria-label', basename(r.file));
      path.addEventListener('focus', () => path.select());
      const copy = button('', { cls: 'icon-btn', icon: 'copy', title: t('video.copy_path'), onClick: () => this.copyPath(r.file, path) });
      add(wrap, add(el('div', 'ss-export-done'),
        add(el('div', 'ss-done-icon'), icon('check', 28)),
        el('h3', 'exp-done-title', t('video.done_title')),
        el('div', 'ss-done-meta', basename(r.file) + (meta ? ' · ' + meta : '')),
        add(el('div', 'dest-row ss-done-path'), path, copy),
        Array.isArray(r.missing) && r.missing.length
          ? add(el('div', 'fd-warn'), icon('alert', 16), el('span', '', t('video.missing', { n: r.missing.length })))
          : null));
      left.append(button(t('video.export_again'), { cls: 'btn secondary', onClick: () => { exp.view = 'setup'; this.renderExport(); } }));
      right.append(
        button(t('video.reveal'), { cls: 'btn secondary', icon: 'folder', onClick: (e) => this.reveal(e.currentTarget) }),
        button(t('video.close'), { cls: 'btn primary', onClick: () => this.closeExport() }));
      return;
    }

    if (exp.view === 'error' || exp.view === 'cancelled') {
      const st = this.job || {};
      const msg = exp.view === 'cancelled' ? t('video.cancelled') : (exp.error || this.errText({ error: st.error }));
      add(wrap, add(el('div', exp.view === 'cancelled' ? 'ss-hint' : 'ss-export-err'), exp.view === 'cancelled' ? null : icon('alert', 16),
        el('span', '', exp.view === 'cancelled' ? msg : t('video.export_error') + ': ' + msg)));
      left.append(button(t('video.close'), { cls: 'btn secondary', onClick: () => this.closeExport() }));
      right.append(button(t('video.export_again'), { cls: 'btn primary', onClick: () => { exp.view = 'setup'; exp.error = null; this.renderExport(); } }));
      return;
    }

    // setup
    add(wrap, el('p', 'modal-text', t('video.export_lead')));
    if (tl) {
      add(wrap, add(el('div', 'ss-export-facts'),
        el('span', 'ss-fact', t('video.n_photos', { n: tl.clips.length })),
        el('span', 'ss-fact', fmtClock(tl.duration)),
        el('span', 'ss-fact', tl.width + '×' + tl.height),
        el('span', 'ss-fact', tl.fps + ' fps')));
    }
    const dest = el('div', 'dest');
    dest.append(el('div', 'field-label', t('video.export_where')));
    let manualIn = null;
    if (exp.manual) {
      manualIn = el('input', 'input mono ss-path-input');
      manualIn.type = 'text';
      manualIn.spellcheck = false;
      manualIn.value = exp.dest || '';
      manualIn.placeholder = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')
        ? t('video.export_manual_ph_mac') : t('video.export_manual_ph_win');
      manualIn.setAttribute('aria-label', t('video.export_where'));
      manualIn.addEventListener('input', () => { exp.dest = manualIn.value.trim() || null; manualIn.classList.remove('invalid'); });
      manualIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.startExport(manualIn); } });
      add(dest, el('div', 'ss-hint', t('video.export_manual')), manualIn);
    } else {
      const pr = this.ctx.project || this.project;
      const shown = exp.dest || pr.video_default || pr.video_path || null;
      const row = add(el('div', 'dest-row'), add(el('span', 'folder-icon small'), icon('folder', 18)));
      const p = el('span', 'dest-path', shown || t('video.export_default'));
      if (shown) p.title = shown;
      const pick = button(t('video.export_pick'), { cls: 'btn secondary small', onClick: () => this.pickDest(pick) });
      add(row, p, pick);
      dest.append(row);
    }
    wrap.append(dest);
    if (exp.error) add(wrap, add(el('div', 'ss-export-err'), icon('alert', 16), el('span', '', exp.error)));
    left.append(button(t('video.close'), { cls: 'btn secondary', onClick: () => this.closeExport() }));
    const go = button(t('video.export_start'), { cls: 'btn primary', icon: 'export', onClick: () => this.startExport(manualIn, go) });
    if (!tl || !tl.clips.length) go.disabled = true;
    right.append(go);
  }

  paintProgress({ bar, fill, frames, eta }) {
    const t = this.t;
    const st = this.job || { done: 0, total: 0 };
    const frac = st.total ? st.done / st.total : null;
    bar.classList.toggle('indeterminate', frac === null);
    fill.style.width = frac === null ? '' : (frac * 100).toFixed(1) + '%';
    if (frac === null) bar.removeAttribute('aria-valuenow');
    else bar.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
    frames.textContent = st.total ? t('video.export_frames', { done: st.done, total: st.total }) : t('video.exporting');
    const rate = this.jobWatch && this.jobWatch.rate;
    const left = rate > 0 && st.total ? (st.total - st.done) / rate : null;
    eta.textContent = left === null ? t('video.eta_calc') : t('video.eta', { t: this.fmtEta(left) });
  }

  async pickDest(btnEl) {
    const exp = this.exp;
    // the file the server would use anyway (remembered, or its default), else the album's name
    const pr = this.ctx.project || this.project;
    const known = basename(pr.video_path || pr.video_default || '');
    const suggested = /\.mp4$/i.test(known) ? known : safeFileName(pr.name) + '.mp4';
    let r;
    if (btnEl) btnEl.disabled = true;
    try {
      r = typeof this.ctx.pickSaveFile === 'function'
        ? await this.ctx.pickSaveFile(suggested)
        : await this.ctx.api('POST', '/api/pick-save-file', { suggested });
    } catch (err) {
      const key = err && (err.error || err.key);
      if (key === 'unsupported' || key === 'picker_unavailable') r = { unsupported: true };
      else { this.ctx.toast(this.errText(err), 'error'); r = null; }
    }
    if (btnEl) btnEl.disabled = false;
    if (!this.alive || this.exp !== exp || !exp.box) return;
    if (r && typeof r === 'object' && r.unsupported) { exp.manual = true; this.renderExport(); return; }
    const path = typeof r === 'string' ? r : r && r.path;
    if (path) { exp.dest = path; exp.error = null; this.renderExport(); }
  }

  async startExport(manualIn, goBtn) {
    const exp = this.exp;
    const t = this.t;
    let dest = exp.dest || null;
    if (exp.manual) {
      dest = manualIn ? manualIn.value.trim() : dest;
      if (!dest || !looksAbsoluteMp4(dest)) {
        exp.error = t('video.export_bad_path');
        this.renderExport();
        const inp = exp.box.querySelector('.ss-path-input');
        if (inp) { inp.classList.add('invalid'); inp.focus(); }
        return;
      }
    }
    if (goBtn) goBtn.disabled = true;
    // the export renders what the server has saved: make sure the last change got there first
    if (this.saveTimer || this.saving) {
      clearTimeout(this.saveTimer);
      this.saveTimer = 0;
      await this.flushSave();
    }
    try {
      await this.ctx.api('POST', this.videoPath(), { dest });
    } catch (err) {
      if (!this.alive) return;
      if ((err.error || err.key) === 'job_running') {
        let st = null;
        try { st = await this.ctx.api('GET', this.videoPath()); } catch (e) { /* shown below */ }
        if (st && st.state === 'running') {
          this.ctx.toast(t('video.job_running'), 'info');
          exp.view = 'running';
          this.onJob(st);
          return;
        }
      }
      exp.error = this.errText(err);
      this.renderExport();
      return;
    }
    if (!this.alive) return;
    this.jobWatch = null;
    exp.view = 'running';
    exp.error = null;
    this.onJob({ state: 'running', done: 0, total: 0, result: null, error: null });
  }

  async reveal(btnEl) {
    if (btnEl) btnEl.disabled = true;
    try {
      await this.ctx.api('POST', '/api/reveal', { project: this.pid, what: 'video' });
    } catch (err) {
      this.ctx.toast(this.errText(err), 'error');
    }
    if (btnEl) btnEl.disabled = false;
  }

  copyPath(text, input) {
    const done = () => this.ctx.toast(this.t('video.copied'), 'ok');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => { input.focus(); input.select(); });
    } else {
      input.focus();
      input.select();
    }
  }

  fmtEta(sec) {
    if (sec < 60) return this.t('video.sec', { n: Math.max(5, Math.ceil(sec / 5) * 5) });
    return this.t('video.min', { n: Math.ceil(sec / 60) });
  }

  fmtSize(bytes) {
    const loc = this.ctx.getLang() === 'en' ? 'en-GB' : 'ro-RO';
    const nf = new Intl.NumberFormat(loc, { maximumFractionDigits: 1 });
    return bytes >= 1e9 ? nf.format(bytes / 1e9) + ' GB' : nf.format(Math.max(0.1, bytes / 1e6)) + ' MB';
  }
}

function isCancelled(st) {
  return !!st && (st.state === 'cancelled' || st.error === 'cancelled');
}

/** Mounts the slideshow studio full-window inside `root` (SPEC §11.5). Returns the teardown function. */
export function mountSlideshow(root, ctx) {
  const studio = new Studio(root, ctx);
  studio.mount();
  return () => studio.destroy();
}

// Pure helpers, exported for tests only.
export const __test = {
  frameState, clipRectAt, easeInOutSine, normSettings, normTimeline, devTimeline, candidateOrder, resolutionFor, albumSettings,
  datePrecision, formatDate, RESOLUTIONS, FPS_LIST, DEFAULTS, MONTHS,
};
