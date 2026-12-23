// Albumist web UI: home, new-album wizard, album editor.
// Vanilla ES modules, no build step. DOM is built with createElement/textContent only, and styles are set
// through element.style (the page runs under CSP default-src 'self': no inline style attributes, no data: URIs).
import { t, setLang, getLang, hasKey, STRINGS } from './i18n.js';
import { CLOUD_STRINGS } from './i18n-cloud.js';

const TOKEN = document.querySelector('meta[name="albumist-token"]')?.getAttribute('content') || '';
const ROOT = document.getElementById('app');
const OVERLAYS = document.getElementById('overlays');
const TOASTS = document.getElementById('toasts');
const SVG_NS = 'http://www.w3.org/2000/svg';
const CAPACITIES = [50, 100, 200, 300, 500];   // formats.CAPACITIES (the server's list wins when it sends one)
const SCAN_POLL_MS = 700;
const EXPORT_POLL_MS = 500;
const GAP_MM = 2;               // gap between two photos sharing one slot (spec 3.3 allow_two)
const GAP_PX = 2;               // the same gap on a screen format: render.py and layout.py use 2 px
const CROP_WARN = 0.2;          // red badge from 20 % cut away
const LOW_DPI = 150;            // amber badge under 150 effective dpi
const LOW_PX = 0.8;             // screen formats: amber badge when the photo has < 80 % of the slot's pixels (spec 11.2)
const KINDS = ['pockets', 'photobook', 'screen'];
// Which standard-size groups each album kind offers, in display order (spec 11.2).
const KIND_GROUPS = { pockets: ['print', 'square', 'paper'], photobook: ['square', 'paper', 'print'], screen: ['screen'] };
const KIND_TEMPLATE = { pockets: '1', photobook: '4-grid', screen: '1' };
const KIND_CAPACITY = { pockets: 200, photobook: 100, screen: 100 };
// Margin / gap shown before the user sets them: formats.DEFAULT_SPACING (mm for print kinds, px for screens). Until
// the user types a value the request sends null, so the server's own default applies.
const KIND_SPACING = { pockets: { margin: 0, gap: 0 }, photobook: { margin: 8, gap: 4 }, screen: { margin: 0, gap: 8 } };
const SPACING_LIMITS = { mm: { margin: [0, 100], gap: [0, 100] }, px: { margin: [0, 1024], gap: [0, 1024] } };
const UNCERTAIN = new Set(['folder', 'file', null, undefined, '']);
const ZOOM_STEP = 20;           // editor zoom buttons and the desktop menu's Zoom In / Zoom Out, in percent
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

const S = { app: null, formats: null, openDates: null };   // GET /api/state, GET /api/formats; openDates: album id
                                                            // whose Dates panel opens once its editor has loaded
let current = { name: '', seq: 0, teardown: null, rerender: null };
let W = null;                             // wizard state
let E = null;                             // editor state
const layers = [];                        // open modals / lightbox, top last

// "Add from cloud" (spec 13.5): the dialog's strings (i18n-cloud.js) join the app's, so the buttons that open it
// (editor menu, album settings, wizard) read like every other string, and errText finds the texts of the cloud error
// keys the server answers (cloud.err.<key>).
for (const l of Object.keys(STRINGS)) {
  for (const [k, v] of Object.entries((CLOUD_STRINGS && CLOUD_STRINGS[l]) || {})) if (!(k in STRINGS[l])) STRINGS[l][k] = v;
}

// ---------------------------------------------------------------- DOM helpers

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

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

const ICONS = {
  plus: ['M12 5v14', 'M5 12h14'],
  back: ['M19 12H5', 'M12 19l-7-7 7-7'],
  undo: ['M9 14L4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  redo: ['M15 14l5-5-5-5', 'M20 9H9.5a5.5 5.5 0 0 0 0 11H13'],
  sort: ['M3 6h11', 'M3 12h8', 'M3 18h5', 'M18 5v14', 'M15 16l3 3 3-3'],
  imagePlus: ['M21 12v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h7', 'M3 16l5-5 4 4 2-2 4 4', 'M16 5h6', 'M19 2v6'],
  layout: ['M4 4h7v9H4z', 'M13 4h7v5h-7z', 'M13 11h7v9h-7z', 'M4 15h7v5H4z'],
  export: ['M12 3v12', 'M7 10l5 5 5-5', 'M5 21h14'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  rotate: ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'],
  arrowsV: ['M12 3v18', 'M8 7l4-4 4 4', 'M8 17l4 4 4-4'],
  arrowsH: ['M3 12h18', 'M7 8l-4 4 4 4', 'M17 8l4 4-4 4'],
  x: ['M6 6l12 12', 'M18 6L6 18'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  chevronDown: ['M6 9l6 6 6-6'],
  chevronLeft: ['M15 6l-6 6 6 6'],
  chevronRight: ['M9 6l6 6-6 6'],
  folder: ['M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z'],
  trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3'],
  alert: ['M12 3.5L2.5 20h19L12 3.5z', 'M12 10v4', 'M12 17h.01'],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5', 'M12 8h.01'],
  shield: ['M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z', 'M9 12l2 2 4-4'],
  refresh: ['M20 11a8 8 0 0 0-14.9-3', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.9 3', 'M20 20v-4h-4'],
  compact: ['M4 6h16', 'M4 10h16', 'M4 14h10', 'M4 18h6'],
  split: ['M4 5h16v14H4z', 'M12 5v14'],
  single: ['M4 5h16v14H4z'],
  zoomIn: ['M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z', 'M20 20l-4.8-4.8', 'M8 10.5h5', 'M10.5 8v5'],
  zoomOut: ['M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z', 'M20 20l-4.8-4.8', 'M8 10.5h5'],
  calendar: ['M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v12a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z', 'M4 10h16', 'M8 3v4', 'M16 3v4'],
  image: ['M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z', 'M4 16l4.5-4.5 4 4 2.5-2.5 5 5', 'M15.5 8.5h.01'],
  expand: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
  eyeOff: ['M3 3l18 18', 'M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 9 6 9 6a15.6 15.6 0 0 1-2.6 3.2', 'M6.6 7.6C4.3 9.2 3 12 3 12s4 6 9 6a8.6 8.6 0 0 0 4-1', 'M9.9 9.9a3 3 0 0 0 4.2 4.2'],
  restore: ['M3 12a9 9 0 1 0 3-6.7', 'M3 4v5h5'],
  book: ['M4 5.5A1.5 1.5 0 0 1 5.5 4H12v16H5.5A1.5 1.5 0 0 1 4 18.5z', 'M12 4h6.5A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H12'],
  film: ['M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z', 'M10 9l5 3-5 3z'],
  settings: ['M4 7h9', 'M17 7h3', 'M15 5v4', 'M4 17h3', 'M11 17h9', 'M9 15v4', 'M4 12h5', 'M13 12h7', 'M11 10v4'],
  folderPlus: ['M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z', 'M12 11v5', 'M9.5 13.5h5'],
  pockets: ['M5 4h14v16H5z', 'M8 7h8v5H8z', 'M8 14h8v3H8z'],
  monitor: ['M3 5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 15.5z', 'M9 20h6', 'M12 17v3'],
  tablet: ['M5 4.5A1.5 1.5 0 0 1 6.5 3h11A1.5 1.5 0 0 1 19 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5z', 'M11 18h2'],
  frame: ['M3 5h18v13H3z', 'M6 8h12v7H6z', 'M8 21l2-3', 'M16 21l-2-3'],
  phone: ['M7 3.5A1.5 1.5 0 0 1 8.5 2h7A1.5 1.5 0 0 1 17 3.5v17a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 20.5z', 'M11 19h2'],
  print: ['M6 3h12v18H6z', 'M8.5 6h7v8h-7z'],
  pencil: ['M4 20h4L18.6 9.4a2.1 2.1 0 0 0-3-3L5 17z', 'M13.5 7.5l3 3'],
  cloud: ['M7.5 18.5h9.5a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 9.6 4.5 4.5 0 0 0 7.5 18.5z'],
};

function icon(name, size = 18) {
  const s = svgEl('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'ico ico-' + name, 'aria-hidden': 'true', focusable: 'false' });
  for (const d of ICONS[name] || []) s.append(svgEl('path', { d }));
  return s;
}

/** The app icon (the same image as the macOS/Windows icon, the favicon and the site logo). */
function logo(size = 28) {
  const img = el('img', 'logo');
  img.src = '/web/icon-64.png';
  img.width = size;
  img.height = size;
  img.alt = '';
  img.draggable = false;
  return img;
}

/** A button. opts: { icon, cls, title, onClick, disabled, iconSize } */
function btn(label, opts = {}) {
  const b = el('button', opts.cls || 'btn');
  b.type = 'button';
  if (opts.icon) b.append(icon(opts.icon, opts.iconSize || 18));
  if (label) b.append(el('span', 'lbl', label));
  if (opts.title) { b.title = opts.title; b.setAttribute('aria-label', opts.title); }
  else if (!label && opts.icon) b.setAttribute('aria-label', opts.icon);
  if (opts.disabled) b.disabled = true;
  if (opts.onClick) b.addEventListener('click', opts.onClick);
  return b;
}

function setBusy(button, busy) {
  if (!button) return;
  button.classList.toggle('busy', !!busy);
  button.disabled = !!busy;
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
}

function spinner(cls = '') { const s = el('span', 'spinner ' + cls); s.setAttribute('aria-hidden', 'true'); return s; }

function progressBar(frac) {
  const bar = el('div', 'progress');
  const fill = el('div', 'progress-fill');
  bar.append(fill);
  bar.setAttribute('role', 'progressbar');
  setProgress(bar, frac);
  return bar;
}

function setProgress(bar, frac) {
  const fill = bar.firstChild;
  if (frac === null || frac === undefined || !isFinite(frac)) {
    bar.classList.add('indeterminate');
    fill.style.width = '';
    bar.removeAttribute('aria-valuenow');
    return;
  }
  bar.classList.remove('indeterminate');
  const pct = Math.max(0, Math.min(100, frac * 100));
  fill.style.width = pct.toFixed(1) + '%';
  bar.setAttribute('aria-valuenow', String(Math.round(pct)));
}

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

// ---------------------------------------------------------------- formatting

function locale() { return getLang() === 'en' ? 'en-GB' : 'ro-RO'; }
function nf(n) { return new Intl.NumberFormat(locale()).format(n || 0); }
function nf1(n) { return new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(n); }
function cm(mm) { return nf1(mm / 10); }
function cap1(s) { return s ? s.charAt(0).toLocaleUpperCase(locale()) + s.slice(1) : s; }

function parseTaken(s) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
}

function fmtDate(d, withTime = false) {
  if (!d) return '';
  const o = { day: 'numeric', month: 'long', year: 'numeric' };
  if (withTime) { o.hour = '2-digit'; o.minute = '2-digit'; }
  return new Intl.DateTimeFormat(locale(), o).format(d);
}

function monthKey(taken) { return taken && /^\d{4}-\d{2}/.test(taken) ? taken.slice(0, 7) : 'none'; }

function monthLabel(key) {
  if (key === 'none') return t('drawer.no_date');
  const d = new Date(+key.slice(0, 4), +key.slice(5, 7) - 1, 1);
  return cap1(new Intl.DateTimeFormat(locale(), { month: 'long', year: 'numeric' }).format(d));
}

function relTime(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || isNaN(d)) return '';
  const sec = (d.getTime() - Date.now()) / 1000;
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' });
  const abs = Math.abs(sec);
  if (abs < 60) return rtf.format(0, 'minute');
  if (abs < 3600) return rtf.format(Math.round(sec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(sec / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(sec / 86400), 'day');
  return fmtDate(d);
}

function basename(path) {
  const parts = String(path || '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

// ---------------------------------------------------------------- format + photo math

function fmtName(fmt) {
  const n = fmt && fmt.name;
  if (!n) return (fmt && fmt.id) || '';
  if (typeof n === 'string') return n;
  return n[getLang()] || n.en || n.ro || fmt.id;
}

function orientOf(w, h) { return h > w * 1.05 ? 'portrait' : w > h * 1.05 ? 'landscape' : 'square'; }
/** Single prints: each print stands or lies like its photo (formats "slot_orient": "follow_photo"). */
function followsPhoto(fmt) { return !!fmt && fmt.slot_orient === 'follow_photo'; }
/** The slot turned a quarter around its centre. */
function turnedSlot(s) { return { x: s.x + (s.w - s.h) / 2, y: s.y + (s.h - s.w) / 2, w: s.h, h: s.w }; }
/** Where a photo of w × h (as it lies in the slot, after its rot) is printed: formats.slot_for_photo. */
function slotForPhoto(fmt, slot, w, h) {
  if (!followsPhoto(fmt) || !(w > 0) || !(h > 0)) return slot;
  const po = orientOf(w, h), so = orientOf(slot.w, slot.h);
  return po === 'square' || so === 'square' || po === so ? slot : turnedSlot(slot);
}
function evenCeil(x) { const c = Math.ceil(x); return c % 2 ? c + 1 : c; }
function sidesFor(capacity, nSlots) { return Math.max(2, evenCeil(capacity / Math.max(1, nSlots))); }
function capacityOf(fmt) { return (fmt.sides || 0) * (fmt.slots || []).length; }
/** Same slots on a side (positions and sizes), compared like layout._same_slots on the server. */
function sameSlots(a, b) {
  const key = (f) => JSON.stringify((f.slots || []).map((s) => ['x', 'y', 'w', 'h'].map((k) => Math.round(+s[k] * 1000))));
  return !!a && !!b && key(a) === key(b);
}

/** Which capacity chip a preset's own default matches (null when none does). */
function defaultCapacity(fmt) {
  for (const c of CAPACITIES) if (sidesFor(c, fmt.slots.length) === fmt.sides) return c;
  return null;
}

/** A screen (digital) album: page and slots are in pixels, there is no print and no dpi (spec 11.2). */
function isScreen(fmt) { return !!fmt && (fmt.kind === 'screen' || fmt.unit === 'px'); }
function unitOf(fmt) { return isScreen(fmt) ? 'px' : 'mm'; }
function gapOf(fmt) { return isScreen(fmt) ? GAP_PX : GAP_MM; }

/** "10×15 cm" for millimetres, "1920×1080 px" for pixels. */
function dimsText(w, h, unit) {
  if (unit === 'px') return Math.round(w) + '×' + Math.round(h) + ' px';
  return cm(w) + '×' + cm(h) + ' cm';
}

function kindLabel(kind) {
  return t(kind === 'photobook' ? 'fmt.kind_photobook' : kind === 'screen' ? 'fmt.kind_screen' : 'fmt.kind_pockets');
}
/** What a format makes: its kind, or "single prints" for prints that follow each photo. */
function formatKindLabel(fmt) { return followsPhoto(fmt) ? t('fmt.kind_prints') : kindLabel(presetKind(fmt)); }

function slotSizesText(fmt) {
  const groups = new Map();
  const unit = unitOf(fmt);
  for (const s of fmt.slots) {
    const k = dimsText(s.w, s.h, unit);
    groups.set(k, (groups.get(k) || 0) + 1);
  }
  return [...groups].map(([k, n]) => (n > 1 ? n + ' × ' : '') + k).join(' · ');
}

/** One sentence that says what the album turns into once exported (print per slot, page images, screen images). */
function explainFormat(fmt) {
  // pixel sizes are names ("1920×1080"), not quantities: no thousands separator
  if (isScreen(fmt)) return t('fmt.explain_screen', { w: String(Math.round(fmt.page.w)), h: String(Math.round(fmt.page.h)) });
  if (fmt.kind === 'photobook') return t('fmt.explain_photobook', { w: cm(fmt.page.w), h: cm(fmt.page.h) });
  if (followsPhoto(fmt)) return t('fmt.explain_prints', { size: slotSizesText(fmt) });
  return t('fmt.explain_pockets', { n: fmt.slots.length, sizes: slotSizesText(fmt) });
}

/** Two photos share a slot side by side (landscape/square slot) or stacked (portrait slot). Sizes in format units. */
function cellBoxes(slot, n, gap = GAP_MM) {
  if (n < 2) return { dir: 'row', w: slot.w, h: slot.h };
  if (slot.w >= slot.h) return { dir: 'row', w: (slot.w - gap) / 2, h: slot.h };
  return { dir: 'col', w: slot.w, h: (slot.h - gap) / 2 };
}

/** The area the export stretches a slot's photo over (layout.printed_box): the slot grown by the bleed on every side
 *  of a print of its own, on the page-edge sides of a photobook slot. Crop and dpi badges are measured on it. */
function printedBox(fmt, slot) {
  const b = Number(fmt.bleed_mm) || 0;
  if (b <= 0 || isScreen(fmt)) return slot;
  if (fmt.kind !== 'photobook') return { x: slot.x - b, y: slot.y - b, w: slot.w + 2 * b, h: slot.h + 2 * b };
  const eps = 0.01;
  const left = slot.x <= eps ? slot.x - b : slot.x;
  const top = slot.y <= eps ? slot.y - b : slot.y;
  const right = slot.x + slot.w >= fmt.page.w - eps ? slot.x + slot.w + b : slot.x + slot.w;
  const bottom = slot.y + slot.h >= fmt.page.h - eps ? slot.y + slot.h + b : slot.y + slot.h;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function turned(ph, rot) { return rot % 180 ? [ph.h, ph.w] : [ph.w, ph.h]; }

/** Share of the photo cut away when it covers a cw x ch box after turning by rot (same as layout.crop_ratio). */
function cropRatio(ph, rot, cw, ch) {
  if (!ph || !ph.w || !ph.h || !cw || !ch) return 0;
  const [w, h] = turned(ph, rot);
  const r = w / h, a = cw / ch;
  return 1 - Math.min(r, a) / Math.max(r, a);
}

/** Effective print dpi: cropped source pixels along the box width / box width in inches. */
function effectiveDpi(ph, rot, cw, ch) {
  if (!ph || !ph.w || !ph.h || !cw || !ch) return Infinity;
  const [w, h] = turned(ph, rot);
  const usedW = w / h > cw / ch ? h * (cw / ch) : w;
  return usedW / (cw / 25.4);
}

/** Screen formats: share of the slot's pixels the cropped photo actually has (1 = enough; < 0.8 = low_res). */
function pixelFactor(ph, rot, cw, ch) {
  if (!ph || !ph.w || !ph.h || !cw || !ch) return Infinity;
  const [w, h] = turned(ph, rot);
  const usedW = w / h > cw / ch ? h * (cw / ch) : w;
  return usedW / cw;
}

/** Which axis loses pixels, seen in the slot (after turning): 'v' = top/bottom cut, 'h' = left/right cut. */
function cropAxis(ph, rot, cw, ch) {
  if (!ph || !ph.w || !ph.h) return 'v';
  const [w, h] = turned(ph, rot);
  return w / h > cw / ch ? 'h' : 'v';
}

/** object-position on the unturned image that keeps the start / centre / end of the photo AS IT LIES in the slot. */
function objectPosition(rot, pos) {
  const v = pos === 'start' ? 0 : pos === 'end' ? 100 : 50;
  const r = 100 - v;
  const [x, y] = rot === 90 ? [v, r] : rot === 180 ? [r, r] : rot === 270 ? [r, v] : [v, v];
  return x + '% ' + y + '%';
}

function mm(v) { return 'calc(' + (+v).toFixed(2) + ' * var(--mm))'; }

function formatDrawing(fmt, maxW = 140, maxH = 110, extra = '') {
  const pw = fmt.page.w, ph = fmt.page.h;
  const screen = isScreen(fmt);
  // a screen is drawn inside a thin device bezel, so the page keeps its exact aspect inside it
  const b = screen ? Math.max(pw, ph) * 0.035 : 0;
  const k = Math.min(maxW / (pw + 2 * b), maxH / (ph + 2 * b));
  const svg = svgEl('svg', {
    viewBox: `${-b} ${-b} ${pw + 2 * b} ${ph + 2 * b}`, width: ((pw + 2 * b) * k).toFixed(1), height: ((ph + 2 * b) * k).toFixed(1),
    class: 'fdraw ' + (screen ? 'screen' : fmt.kind === 'photobook' ? 'photobook' : 'pockets') + (extra ? ' ' + extra : ''), 'aria-hidden': 'true',
  });
  if (screen) svg.append(svgEl('rect', { x: -b, y: -b, width: pw + 2 * b, height: ph + 2 * b, rx: b * 0.9, class: 'fd-bezel' }));
  svg.append(svgEl('rect', { x: 0, y: 0, width: pw, height: ph, rx: screen ? b * 0.15 : Math.min(pw, ph) * 0.025, class: 'fd-page' }));
  // single prints: the dashed outline is the same print lying down (it takes each photo's orientation)
  if (followsPhoto(fmt)) for (const s of fmt.slots) {
    const o = turnedSlot(s);
    svg.append(svgEl('rect', { x: o.x, y: o.y, width: o.w, height: o.h, class: 'fd-slot-alt' }));
  }
  for (const s of fmt.slots) {
    const g = svgEl('g', { class: 'fd-slot' });
    const m = Math.min(s.w, s.h);
    g.append(svgEl('rect', { x: s.x, y: s.y, width: s.w, height: s.h, class: 'fd-slot-bg' }));
    g.append(svgEl('circle', { cx: s.x + s.w * 0.7, cy: s.y + s.h * 0.32, r: m * 0.085, class: 'fd-sun' }));
    g.append(svgEl('path', {
      class: 'fd-hill',
      d: `M${s.x} ${s.y + s.h * 0.8}L${s.x + s.w * 0.32} ${s.y + s.h * 0.5}L${s.x + s.w * 0.52} ${s.y + s.h * 0.7}` +
        `L${s.x + s.w * 0.68} ${s.y + s.h * 0.56}L${s.x + s.w} ${s.y + s.h * 0.82}V${s.y + s.h}H${s.x}Z`,
    }));
    g.append(svgEl('rect', { x: s.x, y: s.y, width: s.w, height: s.h, class: 'fd-slot-line' }));
    svg.append(g);
  }
  return svg;
}

function thumbUrl(projectId, photoId) {
  return '/img/thumb/' + encodeURIComponent(projectId) + '/' + encodeURIComponent(photoId) + '?t=' + encodeURIComponent(TOKEN);
}
function fullUrl(projectId, photoId) {
  return '/img/full/' + encodeURIComponent(projectId) + '/' + encodeURIComponent(photoId) + '?t=' + encodeURIComponent(TOKEN);
}

// ---------------------------------------------------------------- API

class ApiError extends Error {
  constructor(key, detail, status, field, data = null) {
    super(detail || key);
    this.key = key;
    this.error = key;            // the slideshow contract (spec 11.5) reads {status, error, detail}
    this.detail = detail || '';
    this.status = status || 0;
    this.field = field || '';
    // which folder of a multi-folder request was refused, when the server says so
    this.index = data && Number.isInteger(data.index) ? data.index : null;
  }
}

async function api(method, path, body) {
  const headers = { 'X-Albumist-Token': TOKEN };
  const init = { method, headers, cache: 'no-store' };
  if (body === undefined && method === 'POST') body = {};  // the server wants a JSON object on every POST
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (e) {
    setOffline(true);
    throw new ApiError('offline', String((e && e.message) || e), 0);
  }
  setOffline(false);
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = null; }
  }
  if (!res.ok) {
    const key = (data && data.error) || (res.status === 409 ? 'stale_version' : 'http_' + res.status);
    const err = new ApiError(key, data && data.detail, res.status, data && typeof data.field === 'string' ? data.field : '', data);
    console.warn('[albumist]', method, path, res.status, key, err.detail);
    throw err;
  }
  return data;
}

function errText(err) {
  if (!err) return t('err.generic');
  const name = typeof err === 'string' ? err : err.key;
  const key = 'err.' + name;
  if (hasKey(key)) return t(key);
  if (hasKey('cloud.err.' + name)) return t('cloud.err.' + name);   // an "Add from cloud" answer (i18n-cloud.js)
  const byStatus = { 403: 'err.forbidden', 405: 'err.method_not_allowed', 413: 'err.body_too_large' }[err.status];
  return t(byStatus || 'err.generic');
}

/** Only a stale version means "someone else changed the album": job_running / dialog_open are also 409. */
function isStale(err) { return !!err && err.key === 'stale_version'; }

let offlineBar = null;
function setOffline(on) {
  if (on && !offlineBar) {
    offlineBar = el('div', 'offline-bar');
    offlineBar.setAttribute('role', 'alert');
    const retry = btn(t('offline.retry'), { cls: 'btn small light', icon: 'refresh' });
    retry.addEventListener('click', async () => {
      setBusy(retry, true);
      try { await api('GET', '/api/state'); route(); }
      catch (e) {
        // a restarted app has a new token: only a reload picks it up (the bar stays up when still offline)
        if (e.status === 403) location.reload();
      }
      setBusy(retry, false);
    });
    add(offlineBar, icon('alert'), el('span', 'offline-text', t('offline.text')), retry);
    document.body.append(offlineBar);
  } else if (!on && offlineBar) {
    offlineBar.remove();
    offlineBar = null;
  }
}

// ---------------------------------------------------------------- toasts, layers, modals, menus

function toast(message, kind = 'info', action = null) {
  const node = el('div', 'toast ' + kind);
  node.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  add(node, icon(kind === 'error' ? 'alert' : kind === 'ok' ? 'check' : 'info', 18), el('span', 'toast-text', message));
  let timer = 0;
  const dismiss = () => {
    clearTimeout(timer);
    node.classList.remove('in');
    setTimeout(() => node.remove(), 220);
  };
  if (action) node.append(btn(action.label, { cls: 'btn-link', onClick: () => { dismiss(); action.fn(); } }));
  node.append(btn('', { icon: 'x', cls: 'icon-btn tiny', title: t('common.close'), iconSize: 14, onClick: dismiss }));
  TOASTS.append(node);
  while (TOASTS.children.length > 4) TOASTS.firstChild.remove();
  requestAnimationFrame(() => node.classList.add('in'));
  timer = setTimeout(dismiss, kind === 'error' ? 8000 : action ? 6500 : 4200);
}

function pushLayer(layer) { layers.push(layer); }
function popLayer(layer) { const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); }

/** A modal dialog. Returns a controller { body, close, setActions, setTitle, setDismissable }. */
function openModal({ title, body = null, actions = [], wide = false, cls = '', onClose = null }) {
  const back = el('div', 'modal-back');
  const box = el('div', 'modal' + (wide ? ' wide' : '') + (cls ? ' ' + cls : ''));
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const head = el('div', 'modal-head');
  const h = el('h2', 'modal-title', title);
  const titleId = 'mt-' + Math.random().toString(36).slice(2, 8);
  h.id = titleId;
  box.setAttribute('aria-labelledby', titleId);
  const x = btn('', { icon: 'x', cls: 'icon-btn', title: t('common.close'), onClick: () => ctl.close() });
  add(head, h, x);
  const content = el('div', 'modal-body');
  if (body) content.append(body);
  const foot = el('div', 'modal-foot');
  add(box, head, content, foot);
  back.append(box);
  const prevFocus = document.activeElement;
  let closed = false;
  const ctl = {
    root: box, body: content, foot, dismissable: true,
    close() {
      if (closed) return;
      closed = true;
      popLayer(layer);
      back.classList.remove('in');
      setTimeout(() => back.remove(), 180);
      if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus();
      if (onClose) onClose();
    },
    setTitle(text) { h.textContent = text; },
    setDismissable(on) { ctl.dismissable = on; x.hidden = !on; },
    setActions(list) {
      foot.textContent = '';
      const left = list.filter((a) => a.left), right = list.filter((a) => !a.left);
      const l = el('div', 'modal-foot-left'), r = el('div', 'modal-foot-right');
      for (const a of left) l.append(actionButton(a));
      for (const a of right) r.append(actionButton(a));
      add(foot, l, r);
      foot.hidden = list.length === 0;
    },
  };
  function actionButton(a) {
    const b = btn(a.label, { cls: 'btn ' + (a.kind || 'secondary'), icon: a.icon, disabled: a.disabled });
    b.addEventListener('click', () => a.fn(ctl, b));
    if (a.ref) a.ref(b);
    return b;
  }
  const layer = {
    close: () => ctl.dismissable && ctl.close(),
    onKey: (e) => {
      if (e.key === 'Tab') trapFocus(e, box);
    },
  };
  back.addEventListener('mousedown', (e) => { if (e.target === back && ctl.dismissable) ctl.close(); });
  ctl.setActions(actions);
  OVERLAYS.append(back);
  pushLayer(layer);
  requestAnimationFrame(() => {
    back.classList.add('in');
    const first = box.querySelector('input:not([type=hidden]), select, textarea') || foot.querySelector('.btn.primary, .btn.danger') || x;
    if (first) first.focus();
  });
  return ctl;
}

function trapFocus(e, box) {
  const f = [...box.querySelectorAll('button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter((n) => !n.disabled && n.offsetParent !== null);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

function confirmBox({ title, text, ok, danger = false, extra = null }) {
  return new Promise((resolve) => {
    let answered = false;
    const body = el('div', 'confirm-body');
    add(body, el('p', 'modal-text', text), extra);
    const m = openModal({ title, body, onClose: () => { if (!answered) resolve(false); } });
    m.setActions([
      { label: t('common.cancel'), kind: 'secondary', fn: () => m.close() },
      { label: ok, kind: danger ? 'danger' : 'primary', fn: () => { answered = true; resolve(true); m.close(); } },
    ]);
  });
}

/** Text-field fallback for when no native dialog can be shown: resolves to the typed path, or null. */
function promptPath({ title, text, placeholder = '', initial = '', ok }) {
  return new Promise((resolve) => {
    let answered = false;
    const body = el('div', 'confirm-body');
    const input = el('input', 'input mono');
    input.type = 'text';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.placeholder = placeholder;
    input.value = initial;
    add(body, el('p', 'modal-text', text), input);
    const m = openModal({ title, body, onClose: () => { if (!answered) resolve(null); } });
    const done = () => {
      const v = input.value.trim();
      if (!v) { input.classList.add('invalid'); input.focus(); return; }
      answered = true;
      resolve(v);
      m.close();
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); done(); } });
    m.setActions([
      { label: t('common.cancel'), kind: 'secondary', fn: () => m.close() },
      { label: ok || t('common.ok'), kind: 'primary', fn: done },
    ]);
  });
}

/**
 * Native folder / save dialogs through the server (spec 4, 11.3). Each resolves to {path, count?}, null when
 * cancelled, or falls back to a typed path when the dialog is unsupported. Errors become a toast and null.
 */
async function pickPath(kind, opts = {}) {
  const route = kind === 'save' ? '/api/pick-save-file' : kind === 'export' ? '/api/pick-export-folder' : '/api/pick-folder';
  // with a project, the save dialog opens in the album's video folder and the export picker nests an album folder
  const body = kind === 'save' ? { suggested: opts.suggested || '', ...(opts.project ? { project: opts.project } : {}) }
    : kind === 'export' ? { project: opts.project || null } : {};
  let r;
  try { r = await api('POST', route, body); }
  catch (err) { if (err.key !== 'offline') toast(errText(err), 'error'); return null; }
  if (r && r.path) return { path: r.path, count: typeof r.count === 'number' ? r.count : null };
  if (!r || !r.unsupported) return null;
  const save = kind === 'save';
  const path = await promptPath({
    title: t(save ? 'path.save_title' : 'path.folder_title'),
    text: t(save ? 'path.save_text' : kind === 'export' ? 'path.export_text' : 'path.folder_text'),
    placeholder: save ? (IS_MAC ? t('path.save_ph_mac') : t('path.save_ph_win')) : (IS_MAC ? t('wiz.path_ph_mac') : t('wiz.path_ph_win')),
    initial: opts.initial || '',
    ok: t('common.ok'),
  });
  return path ? { path, count: null, typed: true } : null;
}

let openMenuEl = null;
function closeMenus() {
  if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; }
}

/** A popover anchored under `anchor`. items: [{label, icon, fn, danger, disabled}] or a ready Node. */
function openPopover(anchor, content, cls = 'menu') {
  const wasOpen = openMenuEl && openMenuEl._anchor === anchor;
  closeMenus();
  if (wasOpen) return null;
  const pop = el('div', cls);
  pop._anchor = anchor;
  if (Array.isArray(content)) {
    pop.setAttribute('role', 'menu');
    for (const it of content) {
      if (it === 'sep') { pop.append(el('div', 'menu-sep')); continue; }
      const b = btn(it.label, { cls: 'menu-item' + (it.danger ? ' danger' : ''), icon: it.icon, disabled: it.disabled });
      b.setAttribute('role', 'menuitem');
      b.addEventListener('click', () => { closeMenus(); it.fn(); });
      pop.append(b);
    }
  } else {
    pop.append(content);
  }
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth, phh = pop.offsetHeight;
  let left = r.right - pw;
  if (left < 8) left = Math.min(r.left, window.innerWidth - pw - 8);
  let top = r.bottom + 6;
  if (top + phh > window.innerHeight - 8) top = Math.max(8, r.top - phh - 6);
  pop.style.left = Math.max(8, left) + 'px';
  pop.style.top = top + 'px';
  openMenuEl = pop;
  const first = pop.querySelector('button:not([disabled])');
  if (first) first.focus();
  return pop;
}

document.addEventListener('mousedown', (e) => {
  if (openMenuEl && !openMenuEl.contains(e.target) && !openMenuEl._anchor.contains(e.target)) closeMenus();
});
window.addEventListener('resize', closeMenus);

function langToggle() {
  const wrap = el('div', 'seg lang-toggle');
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', t('lang.label'));
  for (const l of ['ro', 'en']) {
    const b = el('button', 'seg-btn' + (l === getLang() ? ' on' : ''), l.toUpperCase());
    b.type = 'button';
    b.title = t('lang.' + l);
    b.setAttribute('aria-pressed', l === getLang() ? 'true' : 'false');
    b.addEventListener('click', () => changeLang(l));
    wrap.append(b);
  }
  return wrap;
}

async function changeLang(l) {
  if (l === getLang()) return;
  setLang(l);
  document.documentElement.lang = l;
  document.title = t('app.title');
  if (S.app) S.app.lang = l;
  closeMenus();
  // saved before redrawing: the server words some texts itself (album format names on the home screen, captions)
  try { await api('POST', '/api/settings', { lang: l }); }
  catch (err) { if (err.key !== 'offline') toast(errText(err), 'error'); }
  if (getLang() !== l) return;   // another switch came in meanwhile; it redraws
  if (current.rerender) current.rerender(); else route();
}

function appHeader() {
  const h = el('header', 'app-header');
  const brand = el('a', 'brand');
  brand.href = '#/';
  add(brand, logo(30), el('span', 'brand-name', 'Albumist'));
  add(h, brand, el('div', 'spacer'), langToggle());
  return h;
}

function stateBlock({ iconName = 'info', tone = '', title, text, actions = [] }) {
  const box = el('div', 'state-block ' + tone);
  const ic = el('div', 'state-icon');
  ic.append(icon(iconName, 28));
  add(box, ic, el('h2', 'state-title', title), text ? el('p', 'state-text', text) : null);
  if (actions.length) {
    const row = el('div', 'state-actions');
    for (const a of actions) row.append(btn(a.label, { cls: 'btn ' + (a.kind || 'secondary'), icon: a.icon, onClick: a.fn }));
    box.append(row);
  }
  return box;
}

function loadingBlock(text) {
  const box = el('div', 'loading-block');
  add(box, spinner('big'), el('p', 'loading-text', text || t('common.loading')));
  return box;
}

// ---------------------------------------------------------------- router

function startView(name) {
  if (current.teardown) {
    try { current.teardown(); } catch (e) { console.error('[albumist] teardown', e); }
  }
  current = { name, seq: current.seq + 1, teardown: null, rerender: null };
  closeMenus();
  while (layers.length) {
    const l = layers[layers.length - 1];
    popLayer(l);
    try { l.forceClose ? l.forceClose() : l.close(); } catch (e) { console.error(e); }
  }
  OVERLAYS.textContent = '';
  ROOT.textContent = '';
  document.body.dataset.view = name;
  return current.seq;
}

function alive(seq) { return current.seq === seq; }

function route() {
  const h = location.hash || '#/';
  const m = /^#\/album\/([A-Za-z0-9_-]+)/.exec(h);
  if (m) return viewEditor(m[1]);
  if (h.startsWith('#/new')) return viewWizard();
  return viewHome();
}

document.addEventListener('keydown', (e) => {
  if (openMenuEl && e.key === 'Escape') { e.preventDefault(); closeMenus(); return; }
  if (layers.length) {
    const top = layers[layers.length - 1];
    if (e.key === 'Escape') { e.preventDefault(); top.close(); return; }
    if (top.onKey) top.onKey(e);
    return;
  }
  if (current.name === 'editor' && E) editorKeys(e);
});

// A file dragged in from Finder / Explorer and dropped anywhere the app does not take it would make the web view
// navigate to that file, replacing the whole UI with no way back. The app's own drop zones call preventDefault
// first; everywhere else the drop is refused here.
window.addEventListener('dragover', (e) => {
  if (e.defaultPrevented) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
});
window.addEventListener('drop', (e) => { e.preventDefault(); });
// A new press proves the last drag is over, even when its dragend never reached our listeners (its source left the
// DOM, or it was dropped outside the window): a stale drag state would otherwise feed the next unrelated drop (a
// file from Finder onto a slot) and keep the drawer from catching up. A press never happens during a live drag.
window.addEventListener('pointerdown', () => { if (E && E.drag) cleanupDrag(); }, true);
window.addEventListener('pointerup', () => {
  // the click that follows still finds the card it was pressed on: the waiting rebuild runs after it
  if (E && (E.pressCard || E.pressSlot) && !E.drag) { E.pressCard = E.pressSlot = null; setTimeout(flushDrawer, 0); }
});

// ---------------------------------------------------------------- home

async function viewHome() {
  const seq = startView('home');
  W = null;
  current.rerender = () => viewHome();
  const page = el('div', 'home');
  const main = el('main', 'home-main');
  add(page, appHeader(), main);
  ROOT.append(page);
  main.append(loadingBlock());
  let st;
  try {
    st = await api('GET', '/api/state');
    S.app = st;
  } catch (err) {
    if (!alive(seq)) return;
    main.textContent = '';
    main.append(stateBlock({
      iconName: 'alert', tone: 'error', title: t('home.load_error'), text: errText(err),
      actions: [{ label: t('common.retry'), kind: 'primary', icon: 'refresh', fn: () => viewHome() }],
    }));
    return;
  }
  if (!alive(seq)) return;
  main.textContent = '';
  const projects = (st.projects || []).slice().sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
  if (!projects.length) {
    main.append(homeWelcome());
    return;
  }
  const top = el('div', 'home-top');
  const titles = el('div', 'home-titles');
  add(titles, el('h1', 'home-title', t('home.title')), el('p', 'home-sub', t('home.sub', { n: projects.length })));
  add(top, titles, btn(t('home.new'), { icon: 'plus', cls: 'btn primary', onClick: () => go('#/new') }));
  const grid = el('div', 'album-grid');
  for (const p of projects) grid.append(albumCard(p));
  grid.append(newAlbumCard());
  add(main, top, grid);
}

function homeWelcome() {
  const box = el('section', 'welcome');
  const art = el('div', 'welcome-art');
  for (let i = 0; i < 3; i++) {
    const f = el('div', 'welcome-photo p' + i);
    f.append(icon('image', 34));
    art.append(f);
  }
  const text = el('div', 'welcome-text');
  add(text, el('h1', 'welcome-title', t('home.welcome_title')), el('p', 'welcome-lead', t('home.welcome_lead')));
  const steps = el('ol', 'welcome-steps');
  [['folder', 'home.step1'], ['layout', 'home.step2'], ['export', 'home.step3']].forEach(([ic, key], i) => {
    const li = el('li', 'welcome-step');
    const n = el('span', 'step-num', String(i + 1));
    add(li, n, icon(ic, 20), el('span', '', t(key)));
    steps.append(li);
  });
  const cta = btn(t('home.new_first'), { icon: 'plus', cls: 'btn primary big', onClick: () => go('#/new') });
  const note = el('p', 'welcome-note');
  add(note, icon('shield', 16), el('span', '', t('home.privacy')));
  add(text, steps, cta, note);
  add(box, art, text);
  return box;
}

function albumCard(p) {
  const card = el('article', 'album-card');
  card.tabIndex = 0;
  card.setAttribute('role', 'link');
  card.setAttribute('aria-label', p.name);
  const cover = el('div', 'album-cover');
  const stack = el('div', 'cover-stack');
  if (p.cover) {
    const img = el('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = thumbUrl(p.id, p.cover);
    img.addEventListener('error', () => { img.remove(); stack.append(icon('image', 36)); });
    stack.append(img);
  } else {
    stack.append(icon('image', 36));
  }
  cover.append(stack);
  const body = el('div', 'album-body');
  const total = p.photos || 0, placed = p.placed || 0;
  const bar = progressBar(total ? placed / total : 0);
  bar.classList.add('thin');
  add(body,
    el('h3', 'album-name', p.name),
    el('p', 'album-format', p.format_name || ''),
    bar,
    el('p', 'album-meta', t('home.card_photos', { placed: nf(placed), n: total })),
    el('p', 'album-meta subtle', t('home.card_sides', { n: p.sides || 0 }) + (p.updated ? ' · ' + t('home.updated', { when: relTime(p.updated) }) : '')));
  const more = btn('', { icon: 'more', cls: 'icon-btn card-more', title: t('common.more') });
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    openPopover(more, [
      { label: t('home.open'), icon: 'book', fn: () => go('#/album/' + p.id) },
      'sep',
      { label: t('home.delete'), icon: 'trash', danger: true, fn: () => deleteAlbum(p) },
    ]);
  });
  add(card, cover, body, more);
  card.addEventListener('click', () => go('#/album/' + p.id));
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === card) go('#/album/' + p.id); });
  return card;
}

function newAlbumCard() {
  const card = el('button', 'album-card new-card');
  card.type = 'button';
  const ic = el('div', 'new-icon');
  ic.append(icon('plus', 28));
  add(card, ic, el('span', 'new-label', t('home.new')), el('span', 'new-sub', t('home.new_sub')));
  card.addEventListener('click', () => go('#/new'));
  return card;
}

async function deleteAlbum(p) {
  const ok = await confirmBox({ title: t('home.delete_title'), text: t('home.delete_text', { name: p.name }), ok: t('home.delete_ok'), danger: true });
  if (!ok) return;
  try {
    await api('DELETE', '/api/projects/' + encodeURIComponent(p.id));
    toast(t('home.deleted', { name: p.name }), 'ok');
    if (current.name === 'home') viewHome();
  } catch (err) {
    toast(errText(err), 'error');
  }
}

// ---------------------------------------------------------------- wizard

const CUSTOM_DEFAULTS = {
  kind: 'pockets', page_w: 210, page_h: 297, rows: 2, cols: 1, slot_w: 150, slot_h: 100,
  margin: 10, gap: 10, sides: 40, allow_two: false, dpi: 300, bleed: 0,
};

const CUSTOM_LIMITS = {
  page_w: [50, 600], page_h: [50, 600], rows: [1, 12, true], cols: [1, 12, true], slot_w: [20, 600], slot_h: [20, 600],
  margin: [0, 100], gap: [0, 100], sides: [1, 500, true], dpi: [150, 600, true], bleed: [0, 10],
};

function newWizard() {
  return {
    step: 1, name: '', libs: [], libError: '', picking: false,
    picker: null,        // format picker state (newPickerState), kept across back/next
    creating: false, projectId: null, project: null, photos: null, scanTimer: 0, idlePolls: 0,
    // "Add from cloud" imports into a draft album (server: POST /api/projects {draft: true}) that "Create" finishes;
    // draft is its view, dropped holds the keys of its folders the user took out again
    draft: null, dropped: new Set(), clouding: false,
  };
}

/** The draft's folders still in the wizard's list. */
function draftLibs(w) { return w && w.draft ? libsOf(w.draft).filter((l) => !w.dropped.has(l.key)) : []; }

async function refreshDraft(w) {
  if (!w.draft) return null;
  try {
    w.draft = await api('GET', '/api/projects/' + encodeURIComponent(w.draft.id));
  } catch (err) {
    if (err.status === 404) w.draft = null;   // deleted from the home screen meanwhile
    else throw err;
  }
  return w.draft;
}

async function discardDraft(w) {
  const id = w && w.draft && w.draft.id;
  if (!id) return;
  w.draft = null;
  try { await api('DELETE', '/api/projects/' + encodeURIComponent(id)); }
  catch (err) { console.warn('[albumist] could not remove the draft album', err); }
}

/** Wizard step 1: the cloud dialog. Its first import creates the draft album the photos go into. */
async function wizardCloud(trigger) {
  const w = W;
  if (!w || w.clouding) return;
  w.clouding = true;
  let created = false;
  await openCloud({
    project: () => null,   // no album to show yet: the dialog asks ensureProject when an import starts
    reloadProject: () => refreshDraft(w),
    ensureProject: async () => {
      if (w.draft) return w.draft;
      const r = await api('POST', '/api/projects', { name: (w.name || '').trim() || t('home.new'), draft: true });
      created = true;
      w.draft = { id: r.id, version: r.version, libraries: [] };
      return w.draft;
    },
  }, trigger);
  w.clouding = false;
  try { await refreshDraft(w); } catch (err) { console.warn('[albumist] draft album', err); }
  if (created && w.draft && !libsOf(w.draft).length) await discardDraft(w);   // nothing came in: no empty album
  if (W === w && current.name === 'wizard' && w.step === 1) renderWizard();
}

async function loadFormats() {
  if (!S.formats) S.formats = await api('GET', '/api/formats');
  return S.formats;
}

async function viewWizard() {
  const seq = startView('wizard');
  if (!W) W = newWizard();
  current.rerender = () => renderWizard();
  current.teardown = () => { if (W) { clearTimeout(W.scanTimer); if (W.picker) W.picker.dispose(); } };
  if (!S.formats) {
    ROOT.append(loadingBlock());
    try { await loadFormats(); }
    catch (err) {
      if (!alive(seq)) return;
      ROOT.textContent = '';
      ROOT.append(appHeader(), stateBlock({
        iconName: 'alert', tone: 'error', title: t('wiz.formats_error'), text: errText(err),
        actions: [{ label: t('common.retry'), kind: 'primary', fn: () => viewWizard() }],
      }));
      return;
    }
    if (!alive(seq)) return;
  }
  if (!W.picker) W.picker = newPickerState();
  renderWizard();
}

function renderWizard() {
  if (!W || current.name !== 'wizard') return;
  ROOT.textContent = '';
  const page = el('div', 'wizard');
  const main = el('main', 'wizard-main');
  main.append(stepper(W.step));
  const card = el('section', 'wizard-card step-' + W.step);
  if (W.step === 1) wizardStep1(card);
  else if (W.step === 2) wizardStep2(card);
  else wizardStep3(card);
  main.append(card);
  add(page, appHeader(), main);
  ROOT.append(page);
}

function stepper(step) {
  const ol = el('ol', 'stepper');
  ol.setAttribute('aria-label', t('wiz.step_of', { n: step, total: 3 }));
  ['wiz.step1', 'wiz.step2', 'wiz.step3'].forEach((key, i) => {
    const li = el('li', 'stepper-item' + (i + 1 === step ? ' on' : i + 1 < step ? ' done' : ''));
    const dot = el('span', 'stepper-dot');
    if (i + 1 < step) dot.append(icon('check', 14)); else dot.textContent = String(i + 1);
    add(li, dot, el('span', 'stepper-label', t(key)));
    if (i + 1 === step) li.setAttribute('aria-current', 'step');
    ol.append(li);
  });
  return ol;
}

function field(label, control, hint = null, id = null) {
  const f = el('div', 'field');
  const l = el('label', 'field-label', label);
  if (id) { control.id = id; l.htmlFor = id; }
  add(f, l, control, hint ? el('p', 'field-hint', hint) : null);
  return f;
}

function wizardStep1(card) {
  add(card, el('h1', 'wiz-title', t('wiz.s1_title')), el('p', 'wiz-lead', t('wiz.s1_lead')));
  const nameIn = el('input', 'input big');
  nameIn.type = 'text';
  nameIn.maxLength = 120;
  nameIn.placeholder = t('wiz.name_ph');
  nameIn.value = W.name;
  nameIn.autocomplete = 'off';
  nameIn.addEventListener('input', () => { W.name = nameIn.value; sync(); });
  nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !next.disabled) next.click(); });
  card.append(field(t('wiz.name'), nameIn, null, 'wiz-name'));

  const folderField = el('div', 'field');
  const folderLabel = el('div', 'field-label', t('wiz.folders'));
  folderField.append(folderLabel);
  const box = el('div', 'folder-list');
  folderField.append(box);
  card.append(folderField);

  const note = el('p', 'privacy-note');
  add(note, icon('shield', 16), el('span', '', t('wiz.privacy')));
  card.append(note);

  const foot = el('div', 'wiz-foot');
  const cancel = btn(t('common.cancel'), { cls: 'btn ghost', onClick: () => { const w = W; W = null; discardDraft(w); go('#/'); } });
  const next = btn(t('wiz.next'), { cls: 'btn primary', icon: 'chevronRight' });
  next.classList.add('icon-after');
  next.addEventListener('click', () => {
    if (next.disabled) return;
    W.name = W.name.trim();
    W.step = 2;
    renderWizard();
  });
  add(foot, cancel, el('div', 'spacer'), next);
  card.append(foot);

  function cloudButton() {
    const b = el('button', 'folder-add cloud-add');
    b.type = 'button';
    add(b, icon('cloud', 20), el('span', 'folder-add-title', t('cloud.open')), el('span', 'folder-add-sub', t('cloud.wizard_sub')));
    b.addEventListener('click', () => wizardCloud(b));
    return b;
  }

  function renderFolders() {
    box.textContent = '';
    const fromCloud = draftLibs(W);
    const count = W.libs.length + fromCloud.length;
    folderLabel.textContent = count > 1 ? t('wiz.folders_n', { n: count }) : t('wiz.folders');
    if (!count) {
      const b = el('button', 'folder-pick');
      b.type = 'button';
      const ic = el('div', 'folder-icon');
      ic.append(icon('folder', 30));
      const txt = el('div', 'folder-pick-text');
      add(txt, el('span', 'folder-pick-title', t('wiz.pick')), el('span', 'folder-pick-sub', t('wiz.pick_sub')));
      add(b, ic, txt);
      b.addEventListener('click', pick);
      box.append(b, cloudButton());
    } else {
      W.libs.forEach((lib, i) => box.append(folderRow(lib, {
        onRemove: () => { W.libs.splice(i, 1); W.libError = ''; renderFolders(); sync(); },
        removeTitle: t('wiz.remove_folder'),
      })));
      // folders the cloud dialog added to the draft album: shown like the others, with the photos it found there
      fromCloud.forEach((lib) => box.append(folderRow({ ...lib, count: typeof lib.photos === 'number' ? lib.photos : null }, {
        onRemove: () => { W.dropped.add(lib.key); W.libError = ''; renderFolders(); sync(); },
        removeTitle: t('wiz.remove_folder'),
      })));
      const more = el('button', 'folder-add');
      more.type = 'button';
      add(more, icon('folderPlus', 20), el('span', 'folder-add-title', t('wiz.add_folder')), el('span', 'folder-add-sub', t('wiz.add_folder_sub')));
      more.addEventListener('click', pick);
      box.append(more, cloudButton());
      const known = [...W.libs.filter((l) => typeof l.count === 'number').map((l) => l.count),
        ...fromCloud.filter((l) => typeof l.photos === 'number').map((l) => l.photos)];
      if (count > 1 && known.length) {
        const total = known.reduce((n, c) => n + c, 0);
        box.append(el('p', 'folder-total', t('wiz.total', { n: total, folders: count })));
      }
    }
    if (W.libError) {
      const e = el('p', 'field-error');
      add(e, icon('alert', 14), el('span', '', W.libError));
      box.append(e);
    }
  }

  async function pick(ev) {
    const trigger = ev && ev.currentTarget;
    if (W.picking) return;
    W.picking = true;
    setBusy(trigger, true);
    const r = await pickPath('folder');
    W.picking = false;
    if (trigger && document.contains(trigger)) setBusy(trigger, false);
    if (!W || current.name !== 'wizard' || !r) return;
    const clash = folderClash(r.path, [...W.libs, ...draftLibs(W)].map((l) => l.path));
    if (clash) {
      W.libError = t(clash === 'same' ? 'wiz.folder_dup' : 'err.folder_overlaps');
    } else {
      W.libs.push({ path: r.path, count: r.count, error: '' });
      W.libError = '';
      if (!W.name.trim()) {
        W.name = basename(r.path);
        nameIn.value = W.name;
      }
    }
    renderFolders();
    sync();
  }

  function sync() {
    const counts = [...W.libs.map((l) => l.count), ...draftLibs(W).map((l) => l.photos)];
    const allEmpty = counts.length > 0 && counts.every((c) => c === 0);
    next.disabled = !(W.name.trim() && counts.length && !allEmpty && !W.libs.some((l) => l.error));
  }

  renderFolders();
  sync();
  requestAnimationFrame(() => { if (!W.name) nameIn.focus(); });
}

/** Case-insensitive, separator-agnostic path key (macOS and Windows file systems ignore case by default). */
function pathKey(p) { return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); }

/** 'same' when `path` is already in the list, 'overlap' when one contains the other, else null (spec 11.1). */
function folderClash(path, others) {
  const a = pathKey(path);
  for (const o of others) {
    const b = pathKey(o);
    if (a === b) return 'same';
    if (a.startsWith(b + '/') || b.startsWith(a + '/')) return 'overlap';
  }
  return null;
}

/**
 * One folder in a list: icon, display name, path (end kept visible), photo count (or a note, or an error),
 * optional actions and remove. lib: {path, name?, count?, error?, note?, countKey?}
 */
function folderRow(lib, { onRemove = null, removeTitle = '', actions = [] } = {}) {
  const row = el('div', 'folder-row' + (lib.error ? ' bad' : ''));
  const ic = el('div', 'folder-icon small');
  ic.append(icon('folder', 20));
  const info = el('div', 'folder-info');
  // rtl keeps the END of a long path visible; the LRM marks stop the leading slash from jumping to the end
  const path = el('div', 'folder-path', '\u200e' + lib.path + '\u200e');
  path.title = lib.path;
  info.append(el('div', 'folder-name', lib.name || basename(lib.path) || lib.path), path);
  if (lib.error) {
    const e = el('div', 'folder-count none');
    add(e, icon('alert', 14), el('span', '', lib.error));
    info.append(e);
  } else if (lib.note) {
    const n = el('div', 'folder-count muted');
    add(n, spinner('inline'), el('span', '', lib.note));
    info.append(n);
  } else if (lib.warn) {
    const w = el('div', 'folder-count warn');
    add(w, icon('info', 14), el('span', '', lib.warn));
    info.append(w);
  } else if (typeof lib.count === 'number') {
    const c = el('div', 'folder-count' + (lib.count === 0 ? ' none' : ''));
    add(c, icon(lib.count === 0 ? 'alert' : 'check', 14),
      el('span', '', lib.count === 0 ? t('wiz.count_none_short') : t(lib.countKey || 'wiz.count', { n: lib.count })));
    info.append(c);
  }
  add(row, ic, info);
  for (const a of actions) row.append(a);
  if (onRemove) row.append(btn('', { icon: 'x', cls: 'icon-btn small', title: removeTitle, onClick: onRemove }));
  return row;
}

async function previewFormat(body) {
  const r = await api('POST', '/api/formats/preview', body);
  return r.format;
}

// ---------------------------------------------------------------- format picker (spec 11.2)
//
// kind (pockets / photobook / screen) → standard size → orientation → page template → capacity, with a live
// drawing of the server-validated result. Ready-made presets and the old free-form grid ("Avansat") are the
// other two tabs. The state object outlives re-renders (wizard back/next, language switch).

function standardSizes() { return (S.formats && S.formats.standard_sizes) || []; }
function templatesList() {
  const tp = S.formats && S.formats.templates;
  if (Array.isArray(tp)) return tp;
  if (tp && typeof tp === 'object') return Object.entries(tp).map(([id, v]) => ({ id, ...v }));
  return [];
}
function sizeById(id) { return standardSizes().find((s) => s.id === id) || null; }
function sizeUnit(sz) { return sz && (sz.unit === 'px' || sz.group === 'screen') ? 'px' : 'mm'; }
/** [w, h] of a standard size as stored (tolerates {w,h}, {size:[w,h]}, {mm:[w,h]} / {px:[w,h]}). */
function sizeDims(sz) {
  if (!sz) return [0, 0];
  if (Number.isFinite(sz.w) && Number.isFinite(sz.h)) return [sz.w, sz.h];
  const arr = sz.size || sz.mm || sz.px;
  return Array.isArray(arr) ? [+arr[0], +arr[1]] : [0, 0];
}
function isSquareSize(sz) { const [w, h] = sizeDims(sz); return !!w && Math.abs(w - h) < 0.5; }
/** The size as stored (formats.STANDARD_SIZES: prints and paper portrait, screens as named). */
function naturalOrientation(sz) {
  if (!sz) return 'landscape';
  if (sz.orientation === 'portrait' || sz.orientation === 'landscape') return sz.orientation;
  if (sz.group === 'paper') return 'portrait';
  const [w, h] = sizeDims(sz);
  return h > w ? 'portrait' : 'landscape';
}
/** Where the picker starts: a slip-in print lies landscape (most photos are), everything else as stored. */
function defaultOrientation(sz, kind) {
  if (kind === 'pockets' && sz && sz.group === 'print') return 'landscape';
  return naturalOrientation(sz);
}
/** Standard sizes offered for a kind: the size's own "kinds" list when it has one, else by group. */
function sizesForKind(kind) {
  const groups = KIND_GROUPS[kind];
  return standardSizes().filter((s) => (Array.isArray(s.kinds) ? s.kinds.includes(kind) : true) && groups.includes(s.group));
}
function orientedDims(sz, orientation) {
  const [w, h] = sizeDims(sz);
  if (isSquareSize(sz)) return [w, h];
  const big = Math.max(w, h), small = Math.min(w, h);
  return orientation === 'portrait' ? [small, big] : [big, small];
}

/** Device family of a screen size, for its icon: tablet, frame, tv or phone. */
function screenDevice(sz) {
  const id = String((sz && sz.id) || '').toLowerCase();
  if (/frame|rama/.test(id)) return 'frame';
  if (/ipad|tablet|tableta/.test(id)) return 'tablet';
  if (/phone|insta|vertical|story/.test(id)) return 'phone';
  const [w, h] = sizeDims(sz);
  return h > w || Math.abs(w - h) < 1 ? 'phone' : 'monitor';
}

function newPickerState(fmt = null) {
  const ps = {
    kind: 'pockets', mode: 'standard',
    sizeId: null, orientation: null, template: null, capacity: null,
    margin: null, gap: null, allowTwo: false, dpi: 300, bleed: 0,
    presetId: null, presetCap: null,
    custom: { ...CUSTOM_DEFAULTS }, customState: null,
    fmt: null, busy: false, error: '', seq: 0, timer: 0,
    onChange: null, ui: null,
    dispose() { clearTimeout(ps.timer); ps.onChange = null; ps.ui = null; },
  };
  if (fmt) seedPicker(ps, fmt);
  else pickerDefaults(ps, 'pockets');
  return ps;
}

/** Defaults for a kind: its first standard size (10×15 for prints), the kind's template and capacity. */
function pickerDefaults(ps, kind) {
  ps.kind = kind;
  const sizes = sizesForKind(kind);
  const keep = ps.sizeId && sizes.find((s) => s.id === ps.sizeId);
  // 21×28 is what Romanian labs sell as the "A4" photobook; ISO A4 when the server has no such size
  const preferred = kind === 'pockets' ? sizes.find((s) => /10\s*[x×]\s*15/.test(s.id + ' ' + fmtName(s)))
    : kind === 'photobook' ? sizes.find((s) => s.id === 'paper-21x28') || sizes.find((s) => /a4/i.test(s.id))
      : sizes.find((s) => /ipad|tablet/i.test(s.id));
  const sz = keep || preferred || sizes[0] || null;
  ps.sizeId = sz ? sz.id : null;
  ps.orientation = defaultOrientation(sz, kind);
  ps.template = KIND_TEMPLATE[kind];
  ps.capacity = KIND_CAPACITY[kind];
  ps.margin = null;
  ps.gap = null;
  if (kind === 'screen') ps.bleed = 0;
  if (ps.mode === 'custom' && kind === 'screen') ps.mode = 'standard';
  if (ps.mode === 'preset') {
    const p = ps.presetId && (S.formats.presets || []).find((f) => f.id === ps.presetId);
    if (!p || presetKind(p) !== kind) ps.mode = 'standard';
  }
}

function presetKind(fmt) { return isScreen(fmt) ? 'screen' : fmt.kind === 'photobook' ? 'photobook' : 'pockets'; }

/** Re-open the picker on an existing format: its standard inputs when it has them, else its preset, else defaults. */
function seedPicker(ps, fmt) {
  const kind = presetKind(fmt);
  const std = fmt.standard && typeof fmt.standard === 'object' ? fmt.standard : null;
  pickerDefaults(ps, kind);
  ps.capacity = null;
  const presets = (S.formats && S.formats.presets) || [];
  if (std && sizeById(std.size_id)) {
    // formats.from_standard records {size_id, orientation, template, margin, gap} on the format
    ps.mode = 'standard';
    ps.sizeId = std.size_id;
    ps.orientation = std.orientation || naturalOrientation(sizeById(std.size_id));
    ps.template = std.template || KIND_TEMPLATE[kind];
    const d = KIND_SPACING[kind];
    if (Number.isFinite(std.margin) && std.margin !== d.margin) ps.margin = std.margin;
    if (Number.isFinite(std.gap) && std.gap !== d.gap) ps.gap = std.gap;
    ps.allowTwo = !!fmt.allow_two;
  } else if (presets.some((p) => p.id === fmt.id)) {
    ps.mode = 'preset';
    ps.presetId = fmt.id;
  }
  if (Number.isFinite(fmt.dpi)) ps.dpi = fmt.dpi;
  if (Number.isFinite(fmt.bleed_mm)) ps.bleed = fmt.bleed_mm;
  const cap = capacityOf(fmt);
  ps.capacity = CAPACITIES.includes(cap) ? cap : KIND_CAPACITY[kind];
  ps.presetCap = CAPACITIES.find((c) => sidesFor(c, fmt.slots.length) === fmt.sides) || null;
}

function spacingOf(ps) {
  const d = KIND_SPACING[ps.kind];
  return { margin: Number.isFinite(ps.margin) ? ps.margin : d.margin, gap: Number.isFinite(ps.gap) ? ps.gap : d.gap };
}

/** The request body for POST /api/formats/preview, or null while the choice is incomplete. */
function pickerRequest(ps) {
  if (ps.mode === 'preset') {
    if (!ps.presetId) return null;
    const body = { preset: ps.presetId };
    if (ps.presetCap) body.capacity = ps.presetCap;
    return body;
  }
  if (ps.mode !== 'standard' || !ps.sizeId || !ps.template) return null;
  const sz = sizeById(ps.sizeId);
  const std = {
    kind: ps.kind, size_id: ps.sizeId, orientation: isSquareSize(sz) ? null : (ps.orientation || 'landscape'),
    template: ps.template,
    // null until the user sets them: formats.DEFAULT_SPACING[kind] applies
    margin: Number.isFinite(ps.margin) ? ps.margin : null, gap: Number.isFinite(ps.gap) ? ps.gap : null,
    capacity: ps.capacity || KIND_CAPACITY[ps.kind], allow_two: !!ps.allowTwo,
  };
  if (ps.kind !== 'screen') { std.dpi = ps.dpi || 300; std.bleed = ps.bleed || 0; }
  return { standard: std };
}

/** Ask the server for the format the current choice makes (debounced; stale answers are dropped). */
function pickerRefresh(ps, delay = 160) {
  clearTimeout(ps.timer);
  if (ps.mode === 'custom') return;
  const body = pickerRequest(ps);
  const seq = ++ps.seq;
  if (!body) { ps.fmt = null; ps.busy = false; ps.error = ''; pickerNotify(ps); return; }
  ps.busy = true;
  ps.error = '';
  pickerNotify(ps);
  ps.timer = setTimeout(async () => {
    try {
      const fmt = await previewFormat(body);
      if (seq !== ps.seq) return;
      ps.fmt = fmt;
      ps.error = '';
    } catch (err) {
      if (seq !== ps.seq) return;
      ps.fmt = null;
      // formats.from_standard names the field it refused first ("margin: ...", "gap: ...")
      const fieldName = err.field || String(err.detail || '').split(':')[0].trim();
      ps.error = err.key === 'offline' ? errText(err)
        : err.key === 'bad_format' ? t(fieldName === 'margin' || fieldName === 'gap' ? 'fp.err_spacing' : 'fp.err_format')
          : errText(err);
      console.warn('[albumist] format preview', err.detail || err.key);
    }
    ps.busy = false;
    pickerNotify(ps);
  }, delay);
}

function pickerNotify(ps) {
  if (ps.ui) ps.ui.drawPreview();
  if (ps.onChange) ps.onChange(ps);
}

/**
 * Lay a template's relative slots into a page of pw × ph (format units) with the given margin and gap. The template's
 * slots are {portrait: [...], landscape: [...]} (formats.TEMPLATES; "landscape" for pages with w >= h, square too).
 */
function templateSlots(tpl, pw, ph, margin, gap) {
  const iw = Math.max(1, pw - 2 * margin), ih = Math.max(1, ph - 2 * margin);
  const src = tpl.slots || tpl.by_orientation;
  const rel = Array.isArray(src) ? src : (src && (pw >= ph ? src.landscape : src.portrait)) || [];
  const half = gap / 2;
  return rel.map((s) => {
    const x0 = s.x * iw, y0 = s.y * ih, x1 = (s.x + s.w) * iw, y1 = (s.y + s.h) * ih;
    const l = s.x > 0.001 ? half : 0, tp = s.y > 0.001 ? half : 0;
    const r = s.x + s.w < 0.999 ? half : 0, b = s.y + s.h < 0.999 ? half : 0;
    return { x: margin + x0 + l, y: margin + y0 + tp, w: Math.max(1, x1 - x0 - l - r), h: Math.max(1, y1 - y0 - tp - b) };
  });
}

/** A local stand-in for the server's format (drawing only) while the preview request is in flight. */
function localStandardFormat(ps) {
  const sz = sizeById(ps.sizeId);
  const tpl = templatesList().find((x) => x.id === ps.template);
  if (!sz || !tpl) return null;
  const [pw, ph] = orientedDims(sz, ps.orientation);
  const { margin, gap } = spacingOf(ps);
  return { kind: ps.kind, unit: sizeUnit(sz), page: { w: pw, h: ph }, slots: templateSlots(tpl, pw, ph, margin, gap), sides: 0 };
}

/**
 * The picker UI. Calls ps.onChange(ps) whenever ps.fmt / ps.busy / ps.error change. In "custom" mode ps.fmt is the
 * free-form editor's validated format.
 */
function formatPicker(ps, onChange, { compact = false } = {}) {
  ps.onChange = onChange;
  const root = el('div', 'fp' + (compact ? ' compact' : ''));
  const kinds = el('div', 'fp-kinds');
  kinds.setAttribute('role', 'radiogroup');
  kinds.setAttribute('aria-label', t('fp.kind'));
  const main = el('div', 'fp-main');
  const left = el('div', 'fp-left');
  const right = el('div', 'fp-right');
  const preview = el('div', 'fp-preview');
  preview.setAttribute('aria-live', 'polite');
  right.append(preview);
  add(main, left, right);
  add(root, kinds, main);
  ps.ui = { drawPreview };

  function drawKinds() {
    kinds.textContent = '';
    for (const k of KINDS) {
      const on = ps.kind === k;
      const b = el('button', 'kind-card' + (on ? ' on' : ''));
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      const ic = el('span', 'kind-icon');
      ic.append(icon(k === 'pockets' ? 'pockets' : k === 'photobook' ? 'book' : 'tablet', 24));
      const txt = el('span', 'kind-text');
      add(txt, el('span', 'kind-name', kindLabel(k)), el('span', 'kind-sub', t('fp.kind_sub_' + k)));
      add(b, ic, txt);
      b.addEventListener('click', () => {
        if (ps.kind === k) return;
        pickerDefaults(ps, k);
        if (ps.mode === 'custom') ps.custom = { ...ps.custom, kind: k };
        drawAll();
        pickerRefresh(ps, 0);
      });
      kinds.append(b);
    }
  }

  function drawLeft() {
    left.textContent = '';
    const tabs = el('div', 'seg fp-tabs');
    tabs.setAttribute('role', 'tablist');
    const modes = ['standard', 'preset'].concat(ps.kind === 'screen' ? [] : ['custom']);
    for (const m of modes) {
      const b = el('button', 'seg-btn' + (ps.mode === m ? ' on' : ''), t('fp.tab_' + m));
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', ps.mode === m ? 'true' : 'false');
      b.addEventListener('click', () => {
        if (ps.mode === m) return;
        ps.mode = m;
        if (m === 'preset' && !ps.presetId) {
          const first = (S.formats.presets || []).find((f) => presetKind(f) === ps.kind);
          if (first) { ps.presetId = first.id; ps.presetCap = defaultCapacity(first); }
        }
        if (m === 'custom') { ps.fmt = null; ps.busy = false; ps.error = ''; }
        drawLeft();
        if (m === 'custom') drawPreview(); else pickerRefresh(ps, 0);
      });
      tabs.append(b);
    }
    left.append(tabs);
    if (ps.mode === 'standard') drawStandard();
    else if (ps.mode === 'preset') drawPresets();
    else drawCustom();
  }

  function section(title, hint = '') {
    const s = el('section', 'fp-sec');
    const h = el('div', 'fp-sec-head');
    add(h, el('h3', 'fp-sec-title', title), hint ? el('span', 'fp-sec-hint', hint) : null);
    s.append(h);
    left.append(s);
    return s;
  }

  function drawStandard() {
    const sizes = sizesForKind(ps.kind);
    if (!sizes.length) {
      left.append(el('p', 'field-hint', t('fp.no_sizes')));
      return;
    }
    // 1. size, grouped
    const sec = section(t('fp.size'), ps.kind === 'screen' ? t('fp.size_hint_screen') : t('fp.size_hint_' + ps.kind));
    for (const g of KIND_GROUPS[ps.kind]) {
      const list = sizes.filter((s) => s.group === g);
      if (!list.length) continue;
      const grp = el('div', 'size-group');
      grp.append(el('div', 'size-group-title', t('sizegrp.' + g)));
      const grid = el('div', 'size-grid' + (g === 'screen' ? ' screens' : ''));
      grid.setAttribute('role', 'radiogroup');
      for (const sz of list) grid.append(sizeButton(sz));
      grp.append(grid);
      sec.append(grp);
    }
    const sz = sizeById(ps.sizeId);
    // 2. orientation (not for square sizes)
    if (sz && !isSquareSize(sz)) {
      const os = section(t('fp.orientation'));
      const seg = el('div', 'seg orient-seg');
      for (const o of ['portrait', 'landscape']) {
        const b = el('button', 'seg-btn' + (ps.orientation === o ? ' on' : ''));
        b.type = 'button';
        b.setAttribute('aria-pressed', ps.orientation === o ? 'true' : 'false');
        add(b, el('span', 'orient-ico ' + o), el('span', '', t('fp.or_' + o)));
        b.addEventListener('click', () => { if (ps.orientation !== o) { ps.orientation = o; drawLeft(); pickerRefresh(ps); } });
        seg.append(b);
      }
      os.append(seg);
    }
    // 3. page template, drawn for this size and orientation
    const ts = section(ps.kind === 'pockets' ? t('fp.template_pockets') : t('fp.template'), ps.kind === 'pockets' ? t('fp.template_pockets_hint') : '');
    const tgrid = el('div', 'tpl-grid');
    tgrid.setAttribute('role', 'radiogroup');
    for (const tpl of templatesList()) tgrid.append(templateCard(tpl, sz));
    ts.append(tgrid);
    // 4. capacity
    const cs = section(t('fp.capacity'));
    const chips = el('div', 'chips');
    for (const c of (S.formats.capacities || CAPACITIES)) {
      const chip = el('button', 'chip' + (ps.capacity === c ? ' on' : ''), nf(c));
      chip.type = 'button';
      chip.setAttribute('aria-pressed', ps.capacity === c ? 'true' : 'false');
      chip.addEventListener('click', () => { ps.capacity = c; drawLeft(); pickerRefresh(ps); });
      chips.append(chip);
    }
    cs.append(chips);
    // 5. fine settings
    left.append(fineSettings());
  }

  function sizeButton(sz) {
    const on = ps.sizeId === sz.id;
    const b = el('button', 'size-btn' + (on ? ' on' : ''));
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    const [w, h] = sizeDims(sz);
    const unit = sizeUnit(sz);
    const shape = el('span', 'size-shape');
    const k = 22 / Math.max(w, h, 1);
    shape.style.width = Math.max(8, w * k).toFixed(1) + 'px';
    shape.style.height = Math.max(8, h * k).toFixed(1) + 'px';
    const glyph = el('span', 'size-glyph');
    if (unit === 'px') glyph.append(icon(screenDevice(sz), 22)); else glyph.append(shape);
    const name = fmtName(sz);
    const [nw, nh] = orientedDims(sz, naturalOrientation(sz));
    const dims = dimsText(nw, nh, unit);
    const txt = el('span', 'size-text');
    txt.append(el('span', 'size-name', name));
    // the name of a print size already says its size ("10×15"); papers and screens get the numbers spelled out
    if (!/\d\s*[×x]\s*\d/.test(name)) txt.append(el('span', 'size-dims', dims));
    // a short real-world hint on the button ("poza clasică", "coala de imprimantă"); the server's longer lab note
    // (inch sizes some labs print) goes in the tooltip
    const hintKey = 'size_hint.' + sz.id;
    const hint = hasKey(hintKey) ? t(hintKey) : '';
    if (hint) txt.append(el('span', 'size-hint', hint));
    const note = sz.note && typeof sz.note === 'object' ? (sz.note[getLang()] || sz.note.en || '') : '';
    add(b, glyph, txt);
    b.title = [name, dims, hint, note].filter(Boolean).join(' · ');
    b.addEventListener('click', () => {
      if (ps.sizeId === sz.id) return;
      ps.sizeId = sz.id;
      ps.orientation = defaultOrientation(sz, ps.kind);
      drawLeft();
      pickerRefresh(ps);
    });
    return b;
  }

  function templateCard(tpl, sz) {
    const on = ps.template === tpl.id;
    const b = el('button', 'tpl-card' + (on ? ' on' : ''));
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    const name = fmtName(tpl);
    b.title = name;
    b.setAttribute('aria-label', name);
    if (sz) {
      const [pw, ph] = orientedDims(sz, ps.orientation);
      let { margin, gap } = spacingOf(ps);
      const base = Math.min(pw, ph);
      // the drawings need visible gutters even when the real format has none
      margin = Math.max(margin, base * 0.04);
      gap = Math.max(gap, base * 0.03);
      const f ={ kind: ps.kind, unit: sizeUnit(sz), page: { w: pw, h: ph }, slots: templateSlots(tpl, pw, ph, margin, gap) };
      const d = el('span', 'tpl-draw');
      d.append(formatDrawing(f, 64, 52, 'mini'));
      b.append(d);
    }
    b.append(el('span', 'tpl-name', name));
    b.addEventListener('click', () => { if (ps.template !== tpl.id) { ps.template = tpl.id; drawLeft(); pickerRefresh(ps); } });
    return b;
  }

  function fineSettings() {
    const det = el('details', 'fp-fine');
    det.open = !!ps.fineOpen;
    det.addEventListener('toggle', () => { ps.fineOpen = det.open; });
    const unit = ps.kind === 'screen' ? 'px' : 'mm';
    det.append(el('summary', '', ps.kind === 'screen' ? t('fp.fine_screen') : t('fp.fine')));
    const box = el('div', 'fp-fine-body');
    const sp = spacingOf(ps);
    const limits = SPACING_LIMITS[unit];
    const numIn = (key, value, [min, max], int = false) => {
      const i = el('input', 'input num');
      i.type = 'number';
      i.min = String(min);
      i.max = String(max);
      i.step = int || unit === 'px' ? '1' : '0.5';
      i.value = String(value);
      i.setAttribute('aria-label', t('fp.f_' + key));
      i.addEventListener('input', () => {
        const v = i.value === '' ? NaN : Number(i.value);
        const ok = Number.isFinite(v) && v >= min && v <= max && (!int || Number.isInteger(v));
        i.classList.toggle('invalid', !ok);
        if (!ok) return;
        if (key === 'margin') ps.margin = v; else if (key === 'gap') ps.gap = v;
        else if (key === 'dpi') ps.dpi = v; else if (key === 'bleed') ps.bleed = v;
        pickerRefresh(ps, 320);
      });
      return i;
    };
    const row = (label, controls, hint) => {
      const r = el('div', 'frow');
      r.append(el('div', 'frow-label', label));
      const c = el('div', 'frow-controls');
      add(c, controls);
      r.append(c);
      if (hint) r.append(el('p', 'frow-hint', hint));
      return r;
    };
    box.append(
      row(t('fp.f_margin'), [numIn('margin', sp.margin, limits.margin), el('span', 'unit', unit)], t('fp.margin_hint')),
      row(t('fp.f_gap'), [numIn('gap', sp.gap, limits.gap), el('span', 'unit', unit)]),
    );
    const twoLbl = el('label', 'check');
    const two = el('input');
    two.type = 'checkbox';
    two.checked = !!ps.allowTwo;
    two.addEventListener('change', () => { ps.allowTwo = two.checked; pickerRefresh(ps); });
    add(twoLbl, two, el('span', '', t('custom.allow_two')));
    box.append(row('', [twoLbl]));
    if (ps.kind !== 'screen') {
      box.append(
        row(t('custom.dpi'), [numIn('dpi', ps.dpi || 300, [150, 600], true), el('span', 'unit', 'dpi')], t('custom.dpi_hint')),
        row(t('custom.bleed'), [numIn('bleed', ps.bleed || 0, [0, 10]), el('span', 'unit', 'mm')], t('custom.bleed_hint')),
      );
    }
    det.append(box);
    return det;
  }

  function drawPresets() {
    const groups = presetGroups(ps.kind);
    if (!groups.length) { left.append(el('p', 'field-hint', t('fp.no_presets'))); return; }
    for (const g of groups) {
      const sec = el('section', 'preset-group');
      const grid = el('div', 'format-grid small');
      grid.setAttribute('role', 'radiogroup');
      if (g.title) {
        const head = el('div', 'preset-group-head');
        add(head, el('h3', 'preset-group-title', g.title), g.hint ? el('p', 'preset-group-hint', g.hint) : null);
        sec.append(head);
        grid.setAttribute('aria-label', g.title);
      }
      for (const fmt of g.items) {
        const sel = ps.presetId === fmt.id;
        grid.append(presetCard(fmt, sel, ps.presetCap, (cap) => {
          ps.presetId = fmt.id;
          ps.presetCap = cap;
          drawLeft();
          pickerRefresh(ps, 0);
        }));
      }
      sec.append(grid);
      left.append(sec);
    }
  }

  function drawCustom() {
    const host = el('div', 'custom-host');
    left.append(host);
    host.append(customEditor({ ...ps.custom, kind: ps.kind === 'photobook' ? 'photobook' : 'pockets' }, (cs) => {
      ps.custom = cs.values;
      ps.fmt = cs.fmt;
      ps.customDraft = cs.draft;
      ps.busy = !!cs.checking;
      ps.error = Object.keys(cs.errors || {}).length ? t('custom.fix_errors') : cs.serverError;
      pickerNotify(ps);
    }, { fixedKind: true, noPreview: true }));
  }

  function drawPreview() {
    preview.textContent = '';
    let fmt = ps.fmt;
    let stale = false;
    if (!fmt && ps.mode === 'custom' && ps.customDraft) { fmt = ps.customDraft; stale = ps.busy; }
    if (!fmt && ps.busy && ps.mode === 'standard') { fmt = localStandardFormat(ps); stale = true; }
    if (!fmt && ps.lastFmt && ps.busy && ps.mode !== 'custom') { fmt = ps.lastFmt; stale = true; }
    if (ps.fmt) ps.lastFmt = ps.fmt;
    const stage = el('div', 'fp-stage' + (stale ? ' stale' : ''));
    if (fmt && fmt.page && fmt.slots) {
      try { stage.append(formatDrawing(fmt, compact ? 210 : 250, compact ? 190 : 230, 'big')); } catch (e) { console.warn(e); }
    } else if (ps.mode === 'custom') {
      stage.append(el('p', 'fp-empty', t('fp.custom_preview')));
    }
    preview.append(stage);
    // single prints: the print is the product (the page is only the tray it is drawn on)
    if (fmt && fmt.page) preview.append(el('p', 'fp-dims', followsPhoto(fmt) ? slotSizesText(fmt) : dimsText(fmt.page.w, fmt.page.h, unitOf(fmt))));
    if (ps.error) {
      const e = el('p', 'summary-error');
      add(e, icon('alert', 16), el('span', '', ps.error));
      preview.append(e);
      return;
    }
    if (!ps.fmt) {
      if (ps.busy) preview.append(el('p', 'fp-busy', t('custom.checking')));
      return;
    }
    const f = ps.fmt;
    const facts = el('ul', 'fp-facts');
    const fact = (ic, text) => { const li = el('li'); add(li, icon(ic, 15), el('span', '', text)); facts.append(li); };
    fact(isScreen(f) ? 'monitor' : f.kind === 'photobook' ? 'book' : 'pockets', formatKindLabel(f));
    fact('image', (followsPhoto(f) ? t('fmt.one_print') : t('fmt.per_page', { n: f.slots.length })) + ' · ' + slotSizesText(f));
    if (followsPhoto(f)) fact('rotate', t('fp.follow_photo'));
    fact('layout', t('fmt.capacity', { n: capacityOf(f) }) + ' · ' + (isScreen(f) ? t('fmt.screens', { n: f.sides }) : t('fmt.sides', { n: f.sides })));
    if (f.allow_two) fact('split', t('fp.two_ok'));
    add(preview, el('h3', 'fp-name', fmtName(f)), facts, el('p', 'fp-explain', explainFormat(f)));
    if (ps.busy) preview.querySelector('.fp-name').append(spinner('inline'));
  }

  function drawAll() { drawKinds(); drawLeft(); drawPreview(); }

  drawAll();
  if (ps.mode !== 'custom') {
    if (!ps.fmt) pickerRefresh(ps, 0); else pickerNotify(ps);
  }
  return root;
}

/**
 * The ready-made formats of a kind in the server's picker sections (formats.PRESET_GROUP_LIST / PRESET_GROUPS), each
 * most common first. A kind with a single section shows no section title; a preset in no known section goes last.
 */
function presetGroups(kind) {
  const f = S.formats || {};
  const list = (f.presets || []).filter((p) => presetKind(p) === kind);
  const byId = f.preset_groups || {};
  const out = [];
  for (const g of f.preset_group_list || []) {
    const items = list.filter((p) => g && byId[p.id] === g.id);
    if (!items.length) continue;
    const hintKey = 'presetgrp_hint.' + g.id;
    out.push({ title: presetGroupTitle(g), hint: hasKey(hintKey) ? t(hintKey) : '', items });
  }
  const placed = new Set(out.flatMap((g) => g.items.map((p) => p.id)));
  const rest = list.filter((p) => !placed.has(p.id));
  if (rest.length) out.push({ title: out.length ? t('presetgrp.other') : '', hint: '', items: rest });
  if (out.length === 1) { out[0].title = ''; out[0].hint = ''; }
  return out;
}

function presetGroupTitle(g) {
  const key = 'presetgrp.' + g.id;
  if (hasKey(key)) return t(key);
  return (g.name && (g.name[getLang()] || g.name.en || g.name.ro)) || '';
}

function presetCard(fmt, selected, capacity, onPick) {
  const card = el('div', 'fcard' + (selected ? ' on' : ''));
  card.tabIndex = 0;
  card.setAttribute('role', 'radio');
  card.setAttribute('aria-checked', selected ? 'true' : 'false');
  card.setAttribute('aria-label', fmtName(fmt));
  const draw = el('div', 'fcard-draw');
  draw.append(formatDrawing(fmt, 150, 112));
  const meta = el('p', 'fcard-meta', followsPhoto(fmt) ? t('fp.follow_photo')
    : formatKindLabel(fmt) + ' · ' + t('fmt.per_page', { n: fmt.slots.length }));
  const sizes = el('p', 'fcard-sizes', slotSizesText(fmt));
  const chips = el('div', 'chips');
  const def = defaultCapacity(fmt);
  for (const c of (S.formats && S.formats.capacities) || CAPACITIES) {
    const chip = el('button', 'chip' + (selected && capacity === c ? ' on' : '') + (!selected && c === def ? ' dflt' : ''), nf(c));
    chip.type = 'button';
    chip.title = t('fmt.cap_title', { n: c, sides: sidesFor(c, fmt.slots.length) });
    chip.addEventListener('click', (e) => { e.stopPropagation(); onPick(c); });
    chips.append(chip);
  }
  const check = el('span', 'fcard-check');
  check.append(icon('check', 14));
  add(card, check, draw, el('h3', 'fcard-name', fmtName(fmt)), meta, sizes, chips);
  card.addEventListener('click', () => onPick(selected ? capacity : def));
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(selected ? capacity : def); } });
  return card;
}

function wizardStep2(card) {
  add(card, el('h1', 'wiz-title', t('wiz.s2_title')), el('p', 'wiz-lead', t('wiz.s2_lead')));
  const foot = el('div', 'wiz-foot');
  const back = btn(t('wiz.back'), { cls: 'btn ghost', icon: 'chevronLeft', onClick: () => { W.step = 1; renderWizard(); } });
  const create = btn(t('wiz.create'), { cls: 'btn primary', icon: 'check' });
  create.addEventListener('click', createAlbum);
  add(foot, back, el('div', 'spacer'), create);
  W.ui = { create };
  const sync = (ps) => { create.disabled = ps.busy || !!ps.error || !ps.fmt || W.creating; };
  card.append(formatPicker(W.picker, sync));
  card.append(foot);
  sync(W.picker);
}

/**
 * The custom-format form with a live drawing. Calls onChange({values, fmt, errors, serverError, checking}).
 * `fmt` is the server-validated format (POST /api/formats/preview), or null while invalid/checking.
 */
function customEditor(initial, onChange, { fixedKind = false, noPreview = false } = {}) {
  const values = { ...CUSTOM_DEFAULTS, ...initial };
  const wrap = el('div', 'custom-panel' + (noPreview ? ' bare' : ''));
  const form = el('div', 'custom-form');
  const previewBox = el('div', 'custom-preview');
  const drawHost = el('div', 'custom-draw');
  const capLine = el('p', 'custom-cap');
  const errBox = el('div', 'custom-errors');
  errBox.setAttribute('aria-live', 'polite');
  if (!noPreview) previewBox.append(drawHost);
  add(previewBox, capLine, errBox);
  add(wrap, form, previewBox);
  const inputs = {};
  let timer = 0, reqSeq = 0;
  // draft: a locally computed format to draw while the server check is pending (noPreview hosts draw it)
  const state = { values, fmt: null, draft: null, errors: {}, serverError: '', checking: false };

  if (!fixedKind) {
    const kindSeg = el('div', 'seg wide');
    for (const k of ['pockets', 'photobook']) {
      const b = el('button', 'seg-btn' + (values.kind === k ? ' on' : ''), k === 'pockets' ? t('fmt.kind_pockets') : t('fmt.kind_photobook'));
      b.type = 'button';
      b.addEventListener('click', () => {
        values.kind = k;
        for (const x of kindSeg.children) x.classList.toggle('on', x === b);
        changed();
      });
      kindSeg.append(b);
    }
    form.append(fieldRow(t('custom.kind'), [kindSeg], t('custom.kind_hint')));
  } else {
    form.append(el('p', 'field-hint', t('fp.custom_lead')));
  }

  function num(key) {
    const i = el('input', 'input num');
    i.type = 'number';
    i.inputMode = 'decimal';
    const [min, max, int] = CUSTOM_LIMITS[key];
    i.min = String(min);
    i.max = String(max);
    i.step = int ? '1' : 'any';
    i.value = String(values[key]);
    i.setAttribute('aria-label', t('custom.f_' + key));
    i.addEventListener('input', () => { values[key] = i.value === '' ? NaN : Number(i.value); changed(); });
    inputs[key] = i;
    return i;
  }
  const times = () => el('span', 'times', '×');
  form.append(
    fieldRow(t('custom.page'), [num('page_w'), times(), num('page_h'), el('span', 'unit', 'mm')]),
    fieldRow(t('custom.grid'), [num('rows'), el('span', 'unit', t('custom.rows')), times(), num('cols'), el('span', 'unit', t('custom.cols'))]),
    fieldRow(t('custom.slot'), [num('slot_w'), times(), num('slot_h'), el('span', 'unit', 'mm')], t('custom.slot_hint')),
    fieldRow(t('custom.f_margin'), [num('margin'), el('span', 'unit', 'mm')], t('custom.margin_hint')),
    fieldRow(t('custom.f_gap'), [num('gap'), el('span', 'unit', 'mm')]),
    fieldRow(t('custom.sides'), [num('sides')], t('custom.sides_hint')),
  );
  const twoLbl = el('label', 'check');
  const two = el('input');
  two.type = 'checkbox';
  two.checked = !!values.allow_two;
  two.addEventListener('change', () => { values.allow_two = two.checked; changed(); });
  add(twoLbl, two, el('span', '', t('custom.allow_two')));
  const adv = el('details', 'custom-adv');
  add(adv, el('summary', '', t('custom.advanced')),
    fieldRow(t('custom.dpi'), [num('dpi'), el('span', 'unit', 'dpi')], t('custom.dpi_hint')),
    fieldRow(t('custom.bleed'), [num('bleed'), el('span', 'unit', 'mm')], t('custom.bleed_hint')));
  add(form, fieldRow('', [twoLbl]), adv);

  function fieldRow(label, controls, hint) {
    const row = el('div', 'frow');
    if (label) row.append(el('div', 'frow-label', label));
    const c = el('div', 'frow-controls');
    add(c, controls);
    row.append(c);
    if (hint) row.append(el('p', 'frow-hint', hint));
    return row;
  }

  function localFormat() {
    const v = values;
    const tw = v.cols * v.slot_w + (v.cols - 1) * v.gap;
    const th = v.rows * v.slot_h + (v.rows - 1) * v.gap;
    const x0 = (v.page_w - tw) / 2, y0 = (v.page_h - th) / 2;
    const slots = [];
    for (let r = 0; r < v.rows; r++) for (let c = 0; c < v.cols; c++) {
      slots.push({ x: x0 + c * (v.slot_w + v.gap), y: y0 + r * (v.slot_h + v.gap), w: v.slot_w, h: v.slot_h });
    }
    return { kind: v.kind, page: { w: v.page_w, h: v.page_h }, slots, sides: v.sides };
  }

  function localErrors() {
    const errs = {};
    for (const [k, [min, max, int]] of Object.entries(CUSTOM_LIMITS)) {
      const v = values[k];
      if (!Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) {
        errs[k] = t(int ? 'custom.err_int' : 'custom.err_range', { field: t('custom.f_' + k), min: nf(min), max: nf(max) });
      }
    }
    if (!errs.rows && !errs.cols && values.rows * values.cols > 12) errs.rows = t('custom.err_slots');
    if (!Object.keys(errs).length) {
      const v = values;
      if (v.cols * v.slot_w + (v.cols - 1) * v.gap + 2 * v.margin > v.page_w + 1e-6) errs.slot_w = t('custom.err_fit_w');
      if (v.rows * v.slot_h + (v.rows - 1) * v.gap + 2 * v.margin > v.page_h + 1e-6) errs.slot_h = t('custom.err_fit_h');
    }
    return errs;
  }

  function changed() {
    state.errors = localErrors();
    for (const [k, i] of Object.entries(inputs)) i.classList.toggle('invalid', !!state.errors[k]);
    state.fmt = null;
    state.serverError = '';
    drawPreview();
    clearTimeout(timer);
    if (Object.keys(state.errors).length) {
      state.checking = false;
      renderErrors();
      onChange(state);
      return;
    }
    state.checking = true;
    renderErrors();
    onChange(state);
    timer = setTimeout(check, 280);
  }

  async function check() {
    const seq = ++reqSeq;
    const body = { custom: { ...values, allow_two: !!values.allow_two } };
    try {
      const fmt = await previewFormat(body);
      if (seq !== reqSeq) return;
      state.fmt = fmt;
      state.serverError = '';
    } catch (err) {
      if (seq !== reqSeq) return;
      state.fmt = null;
      // formats.custom names fields "page.w" / "slot.h"; the inputs are page_w / slot_h
      const fieldKey = (err.field || String(err.detail || '').split(':')[0]).trim().replace('.', '_');
      if (inputs[fieldKey]) {
        inputs[fieldKey].classList.add('invalid');
        state.serverError = t('custom.err_server_field', { field: t('custom.f_' + fieldKey) });
      } else {
        state.serverError = err.key === 'offline' ? errText(err) : t('custom.err_server');
      }
      if (err.detail) state.serverDetail = err.detail;
    }
    state.checking = false;
    drawPreview();
    renderErrors();
    onChange(state);
  }

  function drawPreview() {
    drawHost.textContent = '';
    const v = values;
    const ok = ['page_w', 'page_h', 'rows', 'cols', 'slot_w', 'slot_h', 'gap'].every((k) => Number.isFinite(v[k]) && v[k] >= 0)
      && v.page_w > 0 && v.page_h > 0 && v.rows >= 1 && v.cols >= 1 && v.rows * v.cols <= 48;
    state.draft = null;
    if (ok) {
      const f = state.fmt || localFormat();
      state.draft = f;
      if (!noPreview) {
        try { drawHost.append(formatDrawing(f, 220, 200, 'big')); } catch (e) { console.warn(e); }
      }
      const capN = Number.isFinite(values.sides) && Number.isFinite(values.rows) && Number.isFinite(values.cols)
        ? values.sides * values.rows * values.cols : 0;
      capLine.textContent = capN > 0 ? t('custom.cap', { n: capN, sides: values.sides }) : '';
    } else {
      capLine.textContent = '';
    }
  }

  function renderErrors() {
    errBox.textContent = '';
    const msgs = Object.values(state.errors);
    if (state.serverError) msgs.push(state.serverError);
    for (const m of msgs) {
      const p = el('p', 'field-error');
      add(p, icon('alert', 14), el('span', '', m));
      errBox.append(p);
    }
    if (!msgs.length && state.checking) errBox.append(el('p', 'custom-checking', t('custom.checking')));
    if (!msgs.length && !state.checking && state.fmt) {
      const p = el('p', 'custom-ok');
      add(p, icon('check', 14), el('span', '', t('custom.ok')));
      errBox.append(p);
    }
  }

  // first pass after the caller had a chance to append us
  setTimeout(changed, 0);
  return wrap;
}

async function createAlbum() {
  if (!W || W.creating) return;
  const fmt = W.picker && W.picker.fmt;
  if (!fmt || W.picker.busy) return;
  W.creating = true;
  setBusy(W.ui.create, true);
  try {
    const libraries = W.libs.map((l) => l.path.trim());
    const body = { name: W.name.trim(), libraries, format: fmt };
    if (W.draft) Object.assign(body, { draft: W.draft.id, keep: draftLibs(W).map((l) => l.key) });
    const r = await api('POST', '/api/projects', body);
    W.draft = null;
    W.projectId = r.id;
    W.step = 3;
    W.creating = false;
    renderWizard();
  } catch (err) {
    W.creating = false;
    if (!W.ui || !document.contains(W.ui.create)) return;
    setBusy(W.ui.create, false);
    if (/^library|^folder|^path/.test(err.key)) {
      // the server names the refused folder by its index when it can; otherwise the message goes under the list
      const row = err.index !== null && W.libs[err.index] ? W.libs[err.index]
        : W.libs.length === 1 ? W.libs[0] : null;
      if (row) row.error = errText(err); else W.libError = errText(err);
      W.step = 1;
      renderWizard();
    } else {
      toast(errText(err), 'error');
      W.ui.create.disabled = false;
    }
  }
}

function wizardStep3(card) {
  const box = el('div', 'scan-box');
  card.append(box);
  const p = W.project;
  if (!p || !p.scan || p.scan.state === 'running' || (p.scan.state === 'idle' && W.idlePolls < 6)) {
    renderScanning(box, p);
    clearTimeout(W.scanTimer);
    W.scanTimer = setTimeout(pollWizardScan, p ? SCAN_POLL_MS : 50);
    return;
  }
  if (p.scan.state === 'error') {
    box.append(stateBlock({
      iconName: 'alert', tone: 'error', title: t('wiz.scan_error'),
      text: errText(p.scan.error || 'scan_failed'),
      actions: [
        { label: t('wiz.other_folder'), kind: 'secondary', icon: 'folder', fn: abandonAndPickAgain },
        { label: t('common.retry'), kind: 'primary', icon: 'refresh', fn: retryScan },
      ],
    }));
    return;
  }
  if (!W.photos) {
    box.append(loadingBlock(t('wiz.summarising')));
    loadWizardPhotos();
    return;
  }
  const visible = W.photos.filter((ph) => !ph.dup_of);
  if (!visible.length) {
    box.append(stateBlock({
      iconName: 'image', title: t('wiz.none_title'), text: t('wiz.none_text'),
      actions: [{ label: t('wiz.other_folder'), kind: 'primary', icon: 'folder', fn: abandonAndPickAgain }],
    }));
    return;
  }
  box.append(scanSummary(W.photos, p));
}

/** The scan job's phase (server: index, thumbs, arrange) as a sentence; counting before a total is known. */
function scanTitle(scan) {
  const phase = scan && scan.phase;
  if (phase && hasKey('phase.' + phase)) return t('phase.' + phase);
  return scan && scan.total ? t('wiz.scanning') : t('wiz.counting');
}

function renderScanning(box, p) {
  const done = (p && p.scan && p.scan.done) || 0, total = (p && p.scan && p.scan.total) || 0;
  const art = el('div', 'scan-art');
  for (let i = 0; i < 3; i++) {
    const f = el('div', 'scan-photo s' + i);
    f.append(icon('image', 26));
    art.append(f);
  }
  const bar = progressBar(total ? done / total : null);
  bar.classList.add('big');
  const title = el('h1', 'wiz-title center', scanTitle(p && p.scan));
  const count = el('p', 'scan-count', total ? t('wiz.scan_progress', { done: nf(done), total: nf(total) }) : '\u00a0');
  add(box, art, title, bar, count, el('p', 'scan-note', t('wiz.scan_note')));
  W.scanUi = { box, bar, title, count };
}

/** While the scan runs only the numbers change: update them in place so the animation keeps going. */
function updateScanning(p) {
  const ui = W.scanUi;
  if (!ui || !document.contains(ui.box)) return false;
  const done = (p.scan && p.scan.done) || 0, total = (p.scan && p.scan.total) || 0;
  setProgress(ui.bar, total ? done / total : null);
  ui.title.textContent = scanTitle(p.scan);
  ui.count.textContent = total ? t('wiz.scan_progress', { done: nf(done), total: nf(total) }) : '\u00a0';
  return true;
}

async function pollWizardScan() {
  if (!W || current.name !== 'wizard' || W.step !== 3) return;
  try {
    const p = await api('GET', '/api/projects/' + encodeURIComponent(W.projectId));
    if (!W || current.name !== 'wizard') return;
    W.project = p;
    if (p.scan && p.scan.state === 'idle') W.idlePolls++;
    const stillRunning = p.scan && (p.scan.state === 'running' || (p.scan.state === 'idle' && W.idlePolls < 6));
    if (stillRunning && updateScanning(p)) {
      W.scanTimer = setTimeout(pollWizardScan, SCAN_POLL_MS);
      return;
    }
  } catch (err) {
    if (!W || current.name !== 'wizard') return;
    if (err.key !== 'offline') {
      W.project = { scan: { state: 'error', error: err.key } };
    }
  }
  renderWizard();
}

async function loadWizardPhotos() {
  try {
    const r = await api('GET', '/api/projects/' + encodeURIComponent(W.projectId) + '/photos');
    if (!W || current.name !== 'wizard') return;
    W.photos = r.photos || [];
  } catch (err) {
    if (!W || current.name !== 'wizard') return;
    W.photos = [];
    toast(errText(err), 'error');
  }
  renderWizard();
}

async function retryScan() {
  try {
    await api('POST', '/api/projects/' + encodeURIComponent(W.projectId) + '/rescan', {});
    W.project = null;
    W.idlePolls = 0;
    renderWizard();
  } catch (err) {
    toast(errText(err), 'error');
  }
}

async function abandonAndPickAgain() {
  const id = W.projectId;
  try { if (id) await api('DELETE', '/api/projects/' + encodeURIComponent(id)); }
  catch (err) { console.warn('[albumist] could not remove the empty album', err); }
  const { name, picker } = W;
  W = newWizard();
  W.name = name;
  W.picker = picker;
  renderWizard();
}

function scanSummary(photos, project) {
  const wrap = el('div', 'scan-done');
  const ok = el('div', 'done-icon');
  ok.append(icon('check', 30));
  const visible = photos.filter((ph) => !ph.dup_of);
  // the first and last photo, each printed at its own precision ("decembrie 2005", never an invented day)
  const dated = visible.filter((ph) => parseTaken(ph.taken)).sort((a, b) => (a.taken < b.taken ? -1 : a.taken > b.taken ? 1 : 0));
  const noDate = visible.filter((ph) => !ph.taken || ph.date_source === 'file' || !ph.date_source).length;
  const dups = photos.length - visible.length;
  const st = project.stats || {};
  // Every photo found (as the folder count on step 1 said); the duplicates line then says how many of THOSE are hidden.
  add(wrap, ok, el('h1', 'wiz-title center', t('wiz.found', { n: photos.length })));
  if (dated.length) {
    wrap.append(el('p', 'scan-range', t('wiz.range', { from: photoDateText(dated[0]), to: photoDateText(dated[dated.length - 1]) })));
  }
  const facts = el('ul', 'facts');
  const fact = (ic, text, tone = '') => {
    const li = el('li', 'fact ' + tone);
    add(li, icon(ic, 18), el('span', '', text));
    facts.append(li);
  };
  const libs = project.libraries || [];
  if (libs.length > 1) {
    fact('folder', libs.map((l) => (l.name || basename(l.path)) + ': ' + nf(l.photos || 0)).join(' · '));
  }
  fact('book', t('wiz.placed', { n: st.photos_placed || 0, sides: st.sides_used || 0 }));
  if (st.unplaced) fact('imagePlus', t('wiz.unplaced', { n: st.unplaced }), 'warn');
  // v0.4: folders whose dates are missing or look wrong get one line and a way straight to the Dates panel; the older
  // "no date" line would only repeat part of it
  if (datesCount(project)) {
    fact('calendar', datesNotice(project), 'warn dates-fact');
    const review = btn(t('dates.review'), { cls: 'btn-link', onClick: () => {
      const id = W.projectId;
      S.openDates = id;
      W = null;
      go('#/album/' + id);
    } });
    facts.lastChild.append(review);
  } else if (noDate) fact('calendar', t('wiz.no_date', { n: noDate }), 'muted');
  if (dups) fact('eyeOff', t('wiz.dups', { n: dups }), 'muted');
  if (cloudOnlyCount(project)) fact('cloud', t('cloud.done.skipped', { n: cloudOnlyCount(project) }), 'warn');
  wrap.append(facts);
  const open = btn(t('wiz.open'), { cls: 'btn primary big', icon: 'book' });
  open.addEventListener('click', () => {
    const id = W.projectId;
    W = null;
    go('#/album/' + id);
  });
  wrap.append(open);
  requestAnimationFrame(() => open.focus());
  return wrap;
}

// ---------------------------------------------------------------- editor

function loadZoom() {
  try { const z = parseFloat(localStorage.getItem('albumist.zoom')); if (z >= 0.4 && z <= 2.2) return z; }
  catch (e) { /* storage blocked: default zoom */ }
  return 1;
}
function saveZoom(z) {
  try { localStorage.setItem('albumist.zoom', String(z)); } catch (e) { /* storage blocked: not remembered */ }
}

async function viewEditor(id) {
  const seq = startView('editor');
  W = null;
  E = {
    id, seq, project: null, photos: new Map(), order: [], placed: new Map(),
    drawerOpen: false, filter: 'unplaced', target: null, sel: new Set(), anchor: null, folded: new Set(),
    chain: Promise.resolve(), busy: 0, scanTimer: 0, exportTimer: 0, zoom: loadZoom(),
    slotEls: new Map(), slotSigs: new Map(), pageFoots: [], layoutKey: '', drawerKey: '', drawerUi: null,
    drag: null, overEl: null, cardEls: new Map(), drawerList: [],
    libFilter: '', libsKey: null, slideshow: null, settings: null, exportDir: null,
    datesPanel: null, fixesKey: null, lightboxRefresh: null,
  };
  const ed = E;
  current.teardown = () => {
    clearTimeout(ed.scanTimer);
    clearTimeout(ed.exportTimer);
    if (ed.slideshow) ed.slideshow.close(true);
    if (E === ed) E = null;
  };
  current.rerender = () => {
    if (E !== ed || !ed.project) return;
    // rebuilding now would wipe the slideshow's host; do it when the slideshow closes
    if (ed.slideshow) { ed.needsRerender = true; return; }
    renderEditor(true);
  };
  ROOT.append(loadingBlock(t('ed.loading')));
  try {
    const [proj, ph] = await Promise.all([
      api('GET', '/api/projects/' + encodeURIComponent(id)),
      api('GET', '/api/projects/' + encodeURIComponent(id) + '/photos'),
    ]);
    if (E !== ed) return;
    setPhotos(ph.photos || []);
    ed.project = proj;
    ed.libsKey = libsKeyOf(proj);
    ed.fixesKey = fixesKeyOf(proj);
    indexPlaced();
  } catch (err) {
    if (E !== ed) return;
    ROOT.textContent = '';
    const notFound = err.status === 404 || err.key === 'not_found';
    ROOT.append(appHeader(), stateBlock({
      iconName: notFound ? 'book' : 'alert', tone: notFound ? '' : 'error',
      title: notFound ? t('ed.not_found') : t('ed.load_error'), text: notFound ? t('ed.not_found_text') : errText(err),
      actions: [
        { label: t('ed.back'), kind: 'secondary', icon: 'back', fn: () => go('#/') },
        notFound ? null : { label: t('common.retry'), kind: 'primary', icon: 'refresh', fn: () => viewEditor(id) },
      ].filter(Boolean),
    }));
    return;
  }
  renderEditor(false);
  maybePollScan();
  resumeExportWatch();
  if (S.openDates === id) { S.openDates = null; openDatesPanel(); }
}

function setPhotos(list) {
  E.photos = new Map(list.map((p) => [p.id, p]));
  E.order = list.map((p) => p.id);
}

function indexPlaced() {
  const m = new Map();
  const pages = E.project.pages || [];
  for (let p = 0; p < pages.length; p++) {
    const slots = (pages[p] && pages[p].slots) || [];
    for (let s = 0; s < slots.length; s++) {
      const c = slots[s];
      if (c && c.photos) c.photos.forEach((id, index) => m.set(id, { page: p, slot: s, index }));
    }
  }
  E.placed = m;
}

function renderEditor(keepScroll) {
  const scroll = keepScroll && E.scrollEl ? E.scrollEl.scrollTop : 0;
  const drawerScroll = keepScroll && E.drawerUi ? E.drawerUi.body.scrollTop : 0;
  ROOT.textContent = '';
  const root = el('div', 'editor');
  E.top = buildTopBar();
  E.banner = el('div', 'ed-banner');
  E.banner.hidden = true;
  const body = el('div', 'ed-body');
  E.scrollEl = el('main', 'ed-pages');
  E.pagesEl = el('div', 'spreads');
  E.scrollEl.append(E.pagesEl);
  E.drawerEl = el('aside', 'drawer');
  E.drawerEl.setAttribute('aria-label', t('drawer.title'));
  E.drawerUi = null;
  E.zoomEl = buildZoom();
  add(body, E.scrollEl, E.drawerEl, E.zoomEl);
  add(root, E.top.el, E.banner, body);
  ROOT.append(root);
  E.rootEl = root;
  if (topObserver) { topObserver.disconnect(); topObserver.observe(E.top.el); topObserver.observe(E.top.chip); }
  bindPages();
  E.layoutKey = '';
  E.drawerKey = '';
  renderAll();
  if (keepScroll) {
    E.scrollEl.scrollTop = scroll;
    if (E.drawerUi) E.drawerUi.body.scrollTop = drawerScroll;
  }
}

function renderAll() {
  updateTop();
  updateBanner();
  renderPages();
  renderDrawer();
}

function buildTopBar() {
  const bar = el('header', 'ed-top');
  const left = el('div', 'ed-top-left');
  const back = btn('', { icon: 'back', cls: 'icon-btn', title: t('ed.back'), onClick: () => go('#/') });
  const name = el('input', 'ed-name');
  name.type = 'text';
  name.maxLength = 120;
  name.spellcheck = false;
  name.setAttribute('aria-label', t('ed.name_label'));
  name.title = t('ed.name_title');
  name.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); name.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); name.value = E.project.name; name.blur(); }
  });
  name.addEventListener('blur', () => {
    const v = name.value.trim();
    if (!v) { name.value = E.project.name; return; }
    if (v !== E.project.name) mutate('rename', { name: v });
  });
  name.addEventListener('input', () => fitTop());
  const chip = el('button', 'stats-chip');
  chip.type = 'button';
  chip.addEventListener('click', () => statsPopover(chip));
  add(left, back, name, chip);

  const right = el('div', 'ed-top-right');
  const undo = btn('', { icon: 'undo', cls: 'icon-btn', title: t('ed.undo') + ' (' + MOD + 'Z)', onClick: doUndo });
  const redo = btn('', { icon: 'redo', cls: 'icon-btn', title: t('ed.redo') + ' (' + (IS_MAC ? '⇧⌘Z' : 'Ctrl+Y') + ')', onClick: doRedo });
  const hist = el('div', 'btn-group');
  add(hist, undo, redo);
  // every button keeps a title: fitTop may show it as an icon only
  const arrange = btn(t('ed.arrange'), { icon: 'sort', cls: 'btn ghost', title: t('ed.arrange_title'), onClick: doArrange });
  const addPh = btn(t('ed.add'), { icon: 'imagePlus', cls: 'btn ghost', title: t('ed.add'), onClick: () => toggleDrawer() });
  // the amber count = folders whose dates are wrong or missing (spec 12.9); it sits on the button, so it never
  // pushes the toolbar around when it appears
  const dates = btn(t('dates.open'), { icon: 'calendar', cls: 'btn ghost dates-btn', title: t('dates.open_title'), onClick: () => openDatesPanel() });
  const datesDot = el('span', 'dates-count');
  datesDot.setAttribute('aria-hidden', 'true');
  dates.append(datesDot);
  const format = btn(t('ed.format'), { icon: 'layout', cls: 'btn ghost', title: t('ed.format_title'), onClick: openFormatDialog });
  const settings = btn(t('ed.settings'), { icon: 'settings', cls: 'btn ghost', title: t('ed.settings_title'), onClick: () => openSettings() });
  const video = btn(t('ed.video'), { icon: 'film', cls: 'btn ghost', title: t('ed.video_title') });
  video.addEventListener('click', () => openSlideshow(video));
  const exp = btn(t('ed.export'), { icon: 'export', cls: 'btn primary', title: t('ed.export'), onClick: openExportDialog });
  const more = btn('', { icon: 'more', cls: 'icon-btn', title: t('common.more') });
  more.addEventListener('click', () => moreMenu(more));
  add(right, hist, el('span', 'top-sep'), arrange, addPh, dates, format, settings, video, exp, more, langToggle());
  add(bar, left, right);
  return { el: bar, left, back, name, chip, undo, redo, arrange, addPh, dates, datesDot, format, settings, video, exp, more, fold: 0 };
}

// The editor toolbar folds its buttons, step by step, until the album name has room (NAME_ROOM px, or the whole name
// when it is shorter): labels go first, then buttons move into the ⋯ menu. Measured, not set by breakpoints, because
// the labels' and the stats chip's widths change with the language and the album. The right-hand group never shrinks,
// so nothing can overlap; at the last step a name still too long ends in an ellipsis.
const NAME_ROOM = 240;
const TOP_FOLDS = 7;
const topObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => fitTop()) : null;
let measureCtx = null;

function applyFold(top, level) {
  top.fold = level;
  top.arrange.classList.toggle('icon-only', level >= 1);
  top.settings.hidden = level >= 2;               // also in the ⋯ menu
  top.format.classList.toggle('icon-only', level >= 3);
  top.video.classList.toggle('icon-only', level >= 3);
  top.dates.classList.toggle('icon-only', level >= 3);
  top.addPh.classList.toggle('icon-only', level >= 4);
  for (const b of [top.arrange, top.format, top.video]) b.hidden = level >= 5;   // into the ⋯ menu (moreMenu)
  // the Dates button stays as an icon (with its count) longer than the others: it is how a problem gets noticed
  top.dates.hidden = !datesAvailable() || level >= 6;
  top.exp.classList.toggle('icon-only', level >= 6);
  top.chip.classList.toggle('compact', level >= 7);
}

function fitTop() {
  const top = E && E.top;
  if (!top || !top.el.isConnected || !top.el.clientWidth) return;   // not laid out (yet)
  measureCtx = measureCtx || document.createElement('canvas').getContext('2d');
  measureCtx.font = getComputedStyle(top.name).font;
  const pad = top.name.offsetWidth - top.name.clientWidth + 26;   // borders, the input's padding, the caret
  const want = Math.min(Math.ceil(measureCtx.measureText(top.name.value).width) + pad, NAME_ROOM);
  const gap = parseFloat(getComputedStyle(top.left).columnGap) || 0;
  for (let level = 0; level <= TOP_FOLDS; level++) {
    applyFold(top, level);
    if (top.left.clientWidth - top.back.offsetWidth - top.chip.offsetWidth - 2 * gap >= want) return;
  }
}

function scanRunning() { return !!(E && E.project && E.project.scan && E.project.scan.state === 'running'); }

function updateTop() {
  const p = E.project, s = p.stats || {}, top = E.top;
  if (document.activeElement !== top.name) top.name.value = p.name;
  top.undo.disabled = !p.can_undo;
  top.redo.disabled = !p.can_redo;
  top.chip.textContent = '';
  const warn = (s.cropped_heavy || 0) + (s.low_res || 0);
  if (warn) { const dot = el('span', 'chip-dot'); top.chip.append(dot); }
  add(top.chip,
    el('span', 'chip-main', t('ed.stats_slots', { filled: nf(s.filled || 0), slots: nf(s.slots || 0) })),
    el('span', 'chip-sep', '·'),
    el('span', 'chip-unplaced' + (s.unplaced ? ' has' : ''), t('ed.stats_unplaced', { n: s.unplaced || 0 })));
  top.chip.title = t('ed.stats_title');
  top.addPh.classList.toggle('on', E.drawerOpen);
  top.addPh.setAttribute('aria-pressed', E.drawerOpen ? 'true' : 'false');
  const flagged = datesCount(p);
  top.datesDot.textContent = flagged ? nf(flagged) : '';
  top.datesDot.hidden = !flagged;
  top.dates.title = flagged ? t('dates.open_title_n', { n: flagged }) : t('dates.open_title');
  top.dates.setAttribute('aria-label', top.dates.title);
  top.dates.hidden = !datesAvailable() || top.fold >= 6;
  const scanning = scanRunning();
  top.arrange.disabled = scanning;
  top.format.disabled = scanning;
  top.exp.disabled = scanning;
  fitTop();
}

function bannerText(scan) {
  return scanTitle(scan) + (scan.total ? ' ' + t('wiz.scan_progress', { done: nf(scan.done || 0), total: nf(scan.total) }) : '');
}

function updateBanner() {
  const b = E.banner, scan = E.project.scan || {};
  if (scan.state === 'running' && b.dataset.state === 'running' && E.bannerUi) {
    setProgress(E.bannerUi.bar, scan.total ? scan.done / scan.total : null);
    E.bannerUi.text.textContent = bannerText(scan);
    return;
  }
  b.textContent = '';
  b.className = 'ed-banner';
  b.dataset.state = scan.state || '';
  E.bannerUi = null;
  if (scan.state === 'running') {
    b.classList.add('info');
    const bar = progressBar(scan.total ? scan.done / scan.total : null);
    const text = el('span', 'banner-text', bannerText(scan));
    add(b, spinner('inline'), text, bar);
    E.bannerUi = { bar, text };
    b.hidden = false;
  } else if (scan.state === 'error') {
    b.classList.add('error');
    add(b, icon('alert', 18), el('span', 'banner-text', t('ed.scan_error') + ' ' + errText(scan.error || 'scan_failed')),
      btn(t('common.retry'), { cls: 'btn small secondary', icon: 'refresh', onClick: () => doRescan(false) }));
    b.hidden = false;
  } else if (missingKeys().length && E.missingDismissed !== missingKeys().join('|')) {
    // a folder that was not reachable during the last scan (an unplugged drive): its photos stay in the album
    const keys = missingKeys();
    const names = keys.map((k) => libName(k) || k).join(', ');
    b.classList.add('note');
    add(b, icon('info', 18), el('span', 'banner-text', t('ed.missing_folders', { n: keys.length, names })),
      btn(t('ed.rescan'), { cls: 'btn small secondary', icon: 'refresh', onClick: () => doRescan(false) }),
      btn('', { icon: 'x', cls: 'icon-btn small', title: t('common.close'), onClick: () => { E.missingDismissed = keys.join('|'); updateBanner(); } }));
    b.hidden = false;
  } else {
    b.hidden = true;
  }
}

/** Keys of the album's folders the last scan could not reach (scan result "missing", spec 11.1). */
function missingKeys() {
  const res = E && E.project && E.project.scan && E.project.scan.result;
  const keys = res && Array.isArray(res.missing) ? res.missing : [];
  const libs = new Set(libsOf(E.project).map((l) => l.key));
  return keys.filter((k) => libs.has(k));
}

/**
 * Serialises project mutations, sends the current version, and reloads on 409. Resolves to true on success.
 * opts.onError(err) handles a refusal itself (e.g. an inline message) instead of the default toast.
 */
function mutate(path, body = {}, opts = {}) {
  const ed = E;
  const run = async () => {
    if (E !== ed || !ed.project) return false;
    ed.busy++;
    ed.rootEl && ed.rootEl.classList.add('busy');
    try {
      const view = await api('POST', '/api/projects/' + encodeURIComponent(ed.id) + '/' + path, { ...body, version: ed.project.version });
      if (E !== ed) return false;
      applyProject(view);
      return true;
    } catch (err) {
      if (E !== ed) return false;
      if (isStale(err)) {
        await reloadProject();
        toast(t('ed.conflict'), 'info');
      } else if (opts.onError) {
        opts.onError(err);
      } else if (err.key !== 'offline') {
        toast(errText(err), 'error');
      }
      return false;
    } finally {
      ed.busy--;
      if (!ed.busy && ed.rootEl) ed.rootEl.classList.remove('busy');
    }
  };
  ed.chain = ed.chain.then(run, run);
  return ed.chain;
}

async function reloadProject(withPhotos = false) {
  const ed = E;
  try {
    const reqs = [api('GET', '/api/projects/' + encodeURIComponent(ed.id))];
    if (withPhotos) reqs.push(api('GET', '/api/projects/' + encodeURIComponent(ed.id) + '/photos'));
    const [view, ph] = await Promise.all(reqs);
    if (E !== ed) return;
    if (ph) setPhotos(ph.photos || []);
    applyProject(view, { photosFresh: !!ph });
  } catch (err) {
    if (E === ed && err.key !== 'offline') toast(errText(err), 'error');
  }
}

function applyProject(view, opts = {}) {
  if (!E) return;
  const wasScanning = scanRunning();
  E.project = view;
  // the date corrections changed (undo / redo of a fix): the photos' effective dates did too
  const fk = fixesKeyOf(view);
  const fixesChanged = fk !== E.fixesKey;
  E.fixesKey = fk;
  if (fixesChanged) {
    E.drawerKey = '';   // the month groups follow the dates, even when the list of ids stays the same
    if (!opts.photosFresh) reloadPhotos();
  }
  indexPlaced();
  if (E.target && !validAt(E.target)) E.target = null;
  if (E.libFilter && !libsOf(view).some((l) => l.key === E.libFilter)) E.libFilter = '';
  updateTop();
  updateBanner();
  renderPages();
  renderDrawer();
  if (E.settings) E.settings.refresh();
  if (E.datesPanel && (fixesChanged || opts.refreshDates)) E.datesPanel.refresh();
  const key = libsKeyOf(view);
  const libsChanged = key !== E.libsKey;
  E.libsKey = key;
  if (scanRunning()) maybePollScan();
  else if (wasScanning) announceScan(E.photos.size);
  // a folder left the album (or came back with undo): the photo list itself changed
  else if (libsChanged) reloadProject(true);
}

/** The album's photo folders (spec 11.1); a v0.1 view with a single "library" reads as one folder. */
function libsOf(view) {
  if (view && Array.isArray(view.libraries)) return view.libraries;
  if (view && view.library) return [{ key: '', path: view.library, name: basename(view.library), photos: null }];
  return [];
}
function libsKeyOf(view) { return libsOf(view).map((l) => l.key + '=' + l.path).join('|'); }
function libName(key) {
  const l = E && libsOf(E.project).find((x) => x.key === (key || ''));
  return l ? (l.name || basename(l.path)) : '';
}

/** How many photos the last scan left out because they are only in the cloud (scan result "cloud_only"). */
function cloudOnlyCount(view) {
  const per = view && view.scan && view.scan.result && view.scan.result.cloud_only;
  return per && typeof per === 'object' ? Object.values(per).reduce((n, v) => n + (Number(v) || 0), 0) : 0;
}

/** After a scan: reload the photo list too, and say how many photos are new. */
function announceScan(before) {
  const ed = E;
  reloadProject(true).then(() => {
    if (E !== ed) return;
    const diff = E.photos.size - before;
    if (diff > 0) toast(t('ed.scan_new', { n: diff }), 'ok');
    else toast(t('ed.scan_done'), 'ok');
    // photos a sync client keeps only in the cloud are left out until the user agrees to download them (spec 13.2)
    const remote = cloudOnlyCount(E.project);
    if (remote) toast(t('cloud.done.skipped', { n: remote }), 'info', { label: t('cloud.open'), fn: () => openCloudForAlbum() });
    if (E.datesPanel) E.datesPanel.refresh();
    else if (datesCount(E.project)) toast(datesNotice(E.project), 'info', { label: t('dates.review'), fn: () => openDatesPanel() });
  });
}

function validAt(at) {
  const pg = E.project.pages[at.page];
  return !!(pg && at.slot < pg.slots.length);
}

function maybePollScan() {
  if (!E || !scanRunning()) return;
  clearTimeout(E.scanTimer);
  const ed = E;
  ed.scanTimer = setTimeout(async () => {
    if (E !== ed) return;
    try {
      const view = await api('GET', '/api/projects/' + encodeURIComponent(ed.id));
      if (E !== ed) return;
      applyProject(view);
    } catch (err) {
      if (E === ed) ed.scanTimer = setTimeout(maybePollScan, SCAN_POLL_MS * 3);
    }
  }, SCAN_POLL_MS);
}

function doUndo() { if (E && E.project.can_undo) mutate('undo'); }
function doRedo() { if (E && E.project.can_redo) mutate('redo'); }

async function doArrange() {
  const ok = await confirmBox({ title: t('ed.arrange_confirm_title'), text: t('ed.arrange_confirm'), ok: t('ed.arrange_ok') });
  if (ok && await mutate('arrange')) toast(t('ed.arranged'), 'ok', { label: t('ed.undo'), fn: doUndo });
}

async function doRescan(askPlace = true) {
  let place = false;
  if (askPlace) {
    const lbl = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    add(lbl, cb, el('span', '', t('ed.rescan_place')));
    const several = E && libsOf(E.project).length > 1;
    const ok = await confirmBox({ title: t(several ? 'ed.rescan_title_all' : 'ed.rescan_title'), text: t('ed.rescan_text'), ok: t('ed.rescan_ok'), extra: lbl });
    if (!ok) return;
    place = cb.checked;
  }
  const ed = E;
  try {
    const before = ed.photos.size;
    await api('POST', '/api/projects/' + encodeURIComponent(ed.id) + '/rescan', { place });
    if (E !== ed) return;
    await reloadProject();
    // a small folder can finish before the first poll: then there is no running->done edge to announce
    if (E === ed && !scanRunning()) announceScan(before);
  } catch (err) {
    if (E !== ed) return;
    if (err.key !== 'offline') toast(errText(err), 'error');
  }
}

/** Open a folder in Finder / Explorer: the export folder, or one photo folder of the album (by its key). */
async function reveal(what, key) {
  const body = { project: E.id, what };
  if (what === 'library' && typeof key === 'string') body.key = key;
  try { await api('POST', '/api/reveal', body); }
  catch (err) { toast(errText(err), 'error'); }
}

function moreMenu(anchor) {
  const many = libsOf(E.project).length > 1;
  // the toolbar buttons fitTop moved here on a narrow window
  const folded = E.top.fold >= 5 ? [
    { label: t('ed.arrange'), icon: 'sort', fn: doArrange, disabled: scanRunning() },
    E.top.fold >= 6 && datesAvailable() ? { label: t('dates.open'), icon: 'calendar', fn: () => openDatesPanel() } : null,
    { label: t('ed.format'), icon: 'layout', fn: openFormatDialog, disabled: scanRunning() },
    { label: t('ed.video'), icon: 'film', fn: () => openSlideshow(anchor) },
    'sep',
  ].filter(Boolean) : [];
  openPopover(anchor, [
    ...folded,
    { label: t('ed.compact'), icon: 'compact', fn: () => mutate('op', { op: 'compact' }), disabled: scanRunning() },
    { label: many ? t('ed.rescan_all') : t('ed.rescan'), icon: 'refresh', fn: () => doRescan(true), disabled: scanRunning() },
    { label: t('set.add_folder'), icon: 'folderPlus', fn: () => openSettings({ addFolder: true }), disabled: scanRunning() },
    { label: t('cloud.open'), icon: 'cloud', fn: () => openCloudForAlbum(), disabled: scanRunning() },
    many ? { label: t('ed.folders'), icon: 'folder', fn: () => openSettings() }
      : { label: t('ed.reveal_library'), icon: 'folder', fn: () => reveal('library') },
    { label: t('ed.settings_title'), icon: 'settings', fn: () => openSettings() },
    'sep',
    { label: t('ed.home'), icon: 'back', fn: () => go('#/') },
  ]);
}

function statsPopover(anchor) {
  const s = E.project.stats || {}, fmt = E.project.format;
  const box = el('div', 'stats-pop');
  box.append(el('h3', 'pop-title', t('stats.title')));
  const rows = [
    [t('stats.placed'), nf(s.photos_placed || 0)],
    [t('stats.slots'), t('stats.of', { a: nf(s.filled || 0), b: nf(s.slots || 0) })],
    [isScreen(fmt) ? t('stats.screens') : t('stats.sides'), t('stats.of', { a: nf(s.sides_used || 0), b: nf(fmt.sides) })],
    [t('stats.unplaced'), nf(s.unplaced || 0), s.unplaced ? { label: t('stats.see'), fn: () => openDrawer('unplaced') } : null],
    [t('stats.cropped'), nf(s.cropped_heavy || 0), s.cropped_heavy ? { label: t('stats.show'), fn: () => jumpTo('crop') } : null, 'crop'],
    [t('stats.lowres'), nf(s.low_res || 0), s.low_res ? { label: t('stats.show'), fn: () => jumpTo('lowres') } : null, 'lowres'],
  ];
  for (const [label, value, action, tone] of rows) {
    const r = el('div', 'stat-row' + (tone && value !== '0' ? ' ' + tone : ''));
    add(r, el('span', 'stat-label', label), el('span', 'stat-value', value));
    if (action) r.append(btn(action.label, { cls: 'btn-link', onClick: () => { closeMenus(); action.fn(); } }));
    else r.append(el('span', 'stat-gap'));
    box.append(r);
  }
  box.append(el('p', 'pop-note', isScreen(fmt)
    ? t('stats.note_screen', { cut: Math.round(CROP_WARN * 100), pct: Math.round(LOW_PX * 100) })
    : t('stats.note', { cut: Math.round(CROP_WARN * 100), dpi: LOW_DPI })));
  openPopover(anchor, box, 'menu pop');
}

/** Scroll to the next slot (after the current view) carrying the given flag, wrapping around. */
function jumpTo(flag) {
  const els = [...E.pagesEl.querySelectorAll('.slot[data-flags~="' + flag + '"]')];
  if (!els.length) return;
  const mid = E.scrollEl.getBoundingClientRect().top + E.scrollEl.clientHeight / 2;
  const after = els.find((n) => n.getBoundingClientRect().top > mid + 4) || els[0];
  flashSlot(after);
}

function flashSlot(node) {
  if (!node) return;
  node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
  setTimeout(() => node.classList.remove('flash'), 1600);
}

function slotEl(at) { return E.slotEls.get(at.page + ':' + at.slot); }

function buildZoom() {
  const z = el('div', 'zoom');
  const out = btn('', { icon: 'zoomOut', cls: 'icon-btn small', title: t('ed.zoom_out') });
  const range = el('input', 'zoom-range');
  range.type = 'range';
  range.min = '40';
  range.max = '220';
  range.step = '10';
  range.value = String(Math.round(E.zoom * 100));
  range.setAttribute('aria-label', t('ed.zoom'));
  const inn = btn('', { icon: 'zoomIn', cls: 'icon-btn small', title: t('ed.zoom_in') });
  range.addEventListener('input', () => setZoom(+range.value));
  out.addEventListener('click', () => setZoom(Math.round(E.zoom * 100) - ZOOM_STEP));
  inn.addEventListener('click', () => setZoom(Math.round(E.zoom * 100) + ZOOM_STEP));
  add(z, out, range, inn);
  E.zoomRange = range;
  return z;
}

/** Zoom the pages to `percent` (40..220), keeping the reading position; the slider follows. */
function setZoom(percent) {
  const z2 = Math.max(40, Math.min(220, percent)) / 100;
  const ratio = E.scrollEl.scrollHeight > E.scrollEl.clientHeight ? E.scrollEl.scrollTop / (E.scrollEl.scrollHeight - E.scrollEl.clientHeight) : 0;
  E.zoom = z2;
  if (E.zoomRange) E.zoomRange.value = String(Math.round(z2 * 100));
  applyZoom();
  E.scrollEl.scrollTop = ratio * (E.scrollEl.scrollHeight - E.scrollEl.clientHeight);
  saveZoom(z2);
}

function applyZoom() {
  const fmt = E.project.format;
  const screen = isScreen(fmt);
  // --mm is "screen pixels per format unit": millimetres for print kinds, pixels for screen albums
  const base = (screen ? 440 : 330) / Math.max(fmt.page.w, fmt.page.h);
  const pxPerMm = base * E.zoom;
  const perRow = screen ? 1 : 2;
  E.pagesEl.style.setProperty('--mm', pxPerMm.toFixed(4) + 'px');
  E.pagesEl.style.setProperty('--spread-inner', (perRow * fmt.page.w * pxPerMm).toFixed(1) + 'px');
  E.pagesEl.style.setProperty('--spread-w', (perRow * fmt.page.w * pxPerMm + (screen ? 40 : 24)).toFixed(1) + 'px');
  E.pagesEl.style.setProperty('--page-h', (fmt.page.h * pxPerMm).toFixed(1) + 'px');
  E.pagesEl.classList.toggle('tiny', pxPerMm * Math.min(...fmt.slots.map((s) => Math.min(s.w, s.h))) < 70);
  E.pagesEl.classList.toggle('screens', screen);
}

/** Pages side by side as the printed album opens; a screen album has no spreads: one screen per cell. */
function spreadsOf(n, firstSide, screen = false) {
  const out = [];
  if (screen) { for (let i = 0; i < n; i++) out.push([i]); return out; }
  let i = 0;
  if (firstSide !== 'left' && n > 0) { out.push([null, 0]); i = 1; }
  for (; i < n; i += 2) out.push([i, i + 1 < n ? i + 1 : null]);
  return out;
}

function layoutKeyOf(p) {
  const f = p.format;
  return JSON.stringify([f.id, f.kind, f.page, f.slots, f.first_side, !!f.allow_two, f.slot_orient || 'fixed',
    (p.pages || []).length]);
}

function renderPages() {
  const p = E.project;
  applyZoom();
  if (!E.photos.size && !scanRunning()) {
    E.layoutKey = '';
    E.pagesEl.textContent = '';
    E.slotEls.clear();
    E.slotSigs.clear();
    E.pagesEl.classList.add('is-empty');
    E.pagesEl.append(stateBlock({
      iconName: 'image', title: t('ed.empty_title'), text: t('ed.empty_text'),
      actions: [
        { label: t('set.add_folder'), kind: 'secondary', icon: 'folderPlus', fn: () => openSettings({ addFolder: true }) },
        { label: t('ed.rescan'), kind: 'primary', icon: 'refresh', fn: () => doRescan(false) },
      ],
    }));
    return;
  }
  E.pagesEl.classList.remove('is-empty');
  const key = layoutKeyOf(p);
  if (key !== E.layoutKey) {
    fullBuild();
    E.layoutKey = key;
    return;
  }
  const pages = p.pages || [];
  for (let i = 0; i < pages.length; i++) {
    const n = (p.format.slots || []).length;
    for (let s = 0; s < n; s++) {
      const k = i + ':' + s;
      const sig = slotSig(i, s);
      if (E.slotSigs.get(k) === sig) continue;
      const old = E.slotEls.get(k);
      const neu = buildSlot(i, s);
      if (old) old.replaceWith(neu);
      E.slotEls.set(k, neu);
      E.slotSigs.set(k, sig);
    }
    updatePageFoot(i);
  }
}

function fullBuild() {
  const p = E.project, fmt = p.format, pages = p.pages || [];
  E.pagesEl.textContent = '';
  E.slotEls.clear();
  E.slotSigs.clear();
  E.pageFoots = [];
  const frag = document.createDocumentFragment();
  const screen = isScreen(fmt);
  for (const pair of spreadsOf(pages.length, fmt.first_side, screen)) {
    if (screen) {
      const sp = el('div', 'spread single');
      sp.append(buildPage(pair[0], 'screen'));
      frag.append(sp);
      continue;
    }
    const [l, r] = pair;
    const sp = el('div', 'spread');
    sp.append(l === null ? blankPage('left') : buildPage(l, 'left'), r === null ? blankPage('right') : buildPage(r, 'right'));
    frag.append(sp);
  }
  E.pagesEl.append(frag);
  if (E.target) markTarget();
}

function blankPage(side) {
  const wrap = el('div', 'page-wrap blank ' + side);
  const pg = el('div', 'page blank');
  pg.style.width = mm(E.project.format.page.w);
  pg.style.height = mm(E.project.format.page.h);
  wrap.append(pg, el('div', 'page-foot'));
  return wrap;
}

function buildPage(i, side) {
  const fmt = E.project.format;
  const wrap = el('div', 'page-wrap ' + side);
  const pg = el('div', 'page ' + (isScreen(fmt) ? 'screen' : fmt.kind === 'photobook' ? 'photobook' : 'pockets') + ' ' + side);
  pg.style.width = mm(fmt.page.w);
  pg.style.height = mm(fmt.page.h);
  pg.dataset.page = String(i);
  for (let s = 0; s < fmt.slots.length; s++) {
    const se = buildSlot(i, s);
    pg.append(se);
    E.slotEls.set(i + ':' + s, se);
    E.slotSigs.set(i + ':' + s, slotSig(i, s));
  }
  const foot = el('div', 'page-foot');
  const screen = isScreen(fmt);
  const num = el('span', 'page-num', t(screen ? 'ed.screen' : 'ed.page', { n: i + 1 }));
  const acts = el('div', 'page-acts');
  const ins = btn('', { icon: 'plus', cls: 'icon-btn tiny', title: t(screen ? 'ed.insert_screen' : 'ed.insert_side'), iconSize: 14 });
  ins.dataset.action = 'insert-side';
  ins.dataset.page = String(i);
  const del = btn('', { icon: 'trash', cls: 'icon-btn tiny', title: t(screen ? 'ed.remove_screen' : 'ed.remove_side'), iconSize: 14 });
  del.dataset.action = 'remove-side';
  del.dataset.page = String(i);
  add(acts, ins, del);
  add(foot, num, acts);
  E.pageFoots[i] = { del };
  wrap.append(pg, foot);
  updatePageFoot(i);
  return wrap;
}

function pageIsEmpty(i) {
  const pg = E.project.pages[i];
  return !pg || !pg.slots.some((c) => c && c.photos && c.photos.length);
}

function updatePageFoot(i) {
  const f = E.pageFoots[i];
  if (f) f.del.hidden = !pageIsEmpty(i);
}

function cellAt(page, slot) {
  const pg = E.project.pages[page];
  const c = pg && pg.slots[slot];
  return c && c.photos && c.photos.length ? c : null;
}

function slotSig(i, s) {
  const c = cellAt(i, s);
  if (!c) return 'empty';
  const meta = c.photos.map((id) => { const ph = E.photos.get(id); return ph ? [ph.w, ph.h, ph.date_source, ph.taken] : 0; });
  return JSON.stringify([c.photos, c.pos || 'center', c.rot || 0, meta]);
}

/** The slot a cell is drawn at, as render.py prints it: single prints turn to their photo as it lies (after rot). */
function printSlotOf(fmt, slot, cell) {
  if (!followsPhoto(fmt) || !cell) return slot;
  const ph = E.photos.get(cell.photos[0]);
  if (!ph) return slot;
  const [w, h] = turned(ph, cell.rot || 0);
  return slotForPhoto(fmt, slot, w, h);
}

function buildSlot(i, s) {
  const fmt = E.project.format;
  const cell = cellAt(i, s);
  const fs = printSlotOf(fmt, fmt.slots[s], cell);
  const d = el('div', 'slot ' + orientOf(fs.w, fs.h));
  d.dataset.page = String(i);
  d.dataset.slot = String(s);
  d.style.left = mm(fs.x);
  d.style.top = mm(fs.y);
  d.style.width = mm(fs.w);
  d.style.height = mm(fs.h);
  if (!cell) {
    d.classList.add('empty');
    d.tabIndex = 0;
    d.setAttribute('role', 'button');
    d.setAttribute('aria-label', t('slot.empty_label', { page: i + 1, slot: s + 1 }));
    d.title = t('slot.empty_title');
    const plus = el('span', 'slot-plus');
    plus.append(icon('plus', 18));
    d.append(plus);
    if (E.target && E.target.page === i && E.target.slot === s) d.classList.add('target');
    return d;
  }
  d.draggable = true;
  const rot = cell.rot || 0, pos = cell.pos || 'center';
  const n = cell.photos.length;
  const screen = isScreen(fmt);
  const gap = gapOf(fmt);
  const box = cellBoxes(fs, n, gap);
  const printed = cellBoxes(printedBox(fmt, fs), n, gap);  // what the export crops and measures (bleed included)
  const cells = el('div', 'cells ' + box.dir);
  let maxCrop = 0, minDpi = Infinity, minPx = Infinity, uncertain = null, fixed = null, axis = 'v';
  const names = [];
  cell.photos.forEach((id, index) => {
    const ph = E.photos.get(id);
    const c = el('div', 'cell');
    c.dataset.index = String(index);
    c.style.width = mm(box.w);
    c.style.height = mm(box.h);
    const sideways = rot % 180 !== 0;
    const iw = sideways ? box.h : box.w, ih = sideways ? box.w : box.h;
    const inner = el('div', 'rot');
    inner.style.width = mm(iw);
    inner.style.height = mm(ih);
    inner.style.left = mm((box.w - iw) / 2);
    inner.style.top = mm((box.h - ih) / 2);
    if (rot) inner.style.transform = 'rotate(' + rot + 'deg)';
    const img = el('img');
    img.alt = ph ? ph.name : '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    img.src = thumbUrl(E.id, id);
    img.style.objectPosition = objectPosition(rot, pos);
    img.addEventListener('error', () => c.classList.add('broken'), { once: true });
    inner.append(img);
    c.append(inner);
    if (n > 1) {
      const x = el('button', 'cell-x');
      x.type = 'button';
      x.dataset.action = 'remove-one';
      x.title = t('tool.remove_one');
      x.setAttribute('aria-label', t('tool.remove_one'));
      x.append(icon('x', 12));
      c.append(x);
    }
    cells.append(c);
    if (ph) {
      const cr = cropRatio(ph, rot, printed.w, printed.h);
      if (cr > maxCrop) { maxCrop = cr; axis = cropAxis(ph, rot, box.w, box.h); }
      if (screen) minPx = Math.min(minPx, pixelFactor(ph, rot, box.w, box.h));
      else minDpi = Math.min(minDpi, effectiveDpi(ph, rot, printed.w, printed.h));
      if ((UNCERTAIN.has(ph.date_source) || !ph.taken) && !uncertain) uncertain = id;
      if (FIXED_SOURCES.has(ph.date_source) && !fixed) fixed = ph;
      names.push(ph.name);
    }
  });
  d.style.setProperty('--gap', mm(gap));
  d.append(cells);

  const flags = [];
  const badges = el('div', 'badges');
  if (maxCrop >= CROP_WARN) {
    flags.push('crop');
    const b = el('span', 'badge crop', t('badge.crop', { pct: Math.round(maxCrop * 100) }));
    b.title = t('badge.crop_title');
    badges.append(b);
  }
  if (screen ? minPx < LOW_PX : minDpi < LOW_DPI) {
    flags.push('lowres');
    const b = el('span', 'badge lowres', t('badge.lowres'));
    b.title = screen ? t('badge.lowres_screen_title', { pct: Math.round(minPx * 100) })
      : t('badge.lowres_title', { dpi: Math.round(minDpi), min: LOW_DPI });
    badges.append(b);
  }
  if (uncertain) {
    flags.push('date');
    // a press on the badge opens the photo with its date correction (spec 12.9)
    const b = el('span', 'badge date', t('badge.date'));
    b.title = t('badge.date_title') + ' ' + t('dates.fix_one') + '…';
    b.dataset.action = 'fix-date';
    b.dataset.photo = uncertain;
    b.tabIndex = 0;
    b.setAttribute('role', 'button');
    badges.append(b);
  }
  if (fixed) {
    flags.push('fixed');
    const b = el('span', 'badge fixed');
    b.append(icon('pencil', 11));
    b.title = t('dates.was', { date: origDateText(fixed) });
    b.setAttribute('aria-label', b.title);
    badges.append(b);
  }
  if (flags.length) d.append(badges);
  d.dataset.flags = flags.join(' ');
  d.title = names.join(' + ');

  const tools = el('div', 'tools');
  const tool = (action, ic, title, text) => {
    const b = el('button', 'tool');
    b.type = 'button';
    b.dataset.action = action;
    b.title = title;
    b.setAttribute('aria-label', title);
    if (ic) b.append(icon(ic, 15));
    if (text) b.append(el('span', 'tool-text', text));
    tools.append(b);
  };
  tool('rotate', 'rotate', t('tool.rotate'));
  if (maxCrop > 0.005) tool('pos', axis === 'h' ? 'arrowsH' : 'arrowsV', t('tool.pos', { pos: t('pos_' + axis + '.' + pos) }));
  if (fmt.allow_two) {
    if (n === 1) tool('split', null, t('tool.split'), '1|2');
    else tool('merge', null, t('tool.merge'), '2→1');
  }
  tool('remove', 'x', t('tool.remove'));
  d.append(tools);
  return d;
}

function bindPages() {
  const pe = E.pagesEl, sc = E.scrollEl;
  pe.addEventListener('click', (e) => {
    const act = e.target.closest('[data-action]');
    if (act && pe.contains(act)) {
      e.stopPropagation();
      onSlotAction(act);
      return;
    }
    const slot = e.target.closest('.slot');
    if (slot && slot.classList.contains('empty')) openDrawerFor({ page: +slot.dataset.page, slot: +slot.dataset.slot });
  });
  pe.addEventListener('keydown', (e) => {
    const badge = e.target.closest && e.target.closest('[data-action="fix-date"]');
    if (badge && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onSlotAction(badge); return; }
    const slot = e.target.closest && e.target.closest('.slot.empty');
    if (slot && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      openDrawerFor({ page: +slot.dataset.page, slot: +slot.dataset.slot });
    }
  });
  pe.addEventListener('dblclick', (e) => {
    if (e.target.closest('[data-action]')) return;
    const slot = e.target.closest('.slot');
    if (!slot || slot.classList.contains('empty')) return;
    const c = cellAt(+slot.dataset.page, +slot.dataset.slot);
    if (!c) return;
    const cellNode = e.target.closest('.cell');
    const id = c.photos[cellNode ? +cellNode.dataset.index || 0 : 0];
    const list = albumOrder();
    openLightbox(list, Math.max(0, list.indexOf(id)));
  });
  // What the pressed slot held when the button went down: an edit landing before the drag starts can change that
  // slot (the drag would then carry a photo the user never grabbed), so such a drag is refused (see bindDrawer).
  const held = (slot) => slot.dataset.page + ':' + slot.dataset.slot + '=' + JSON.stringify((cellAt(+slot.dataset.page, +slot.dataset.slot) || {}).photos || null);
  pe.addEventListener('pointerdown', (e) => {
    const slot = e.button === 0 && e.target.closest && e.target.closest('.slot');
    E.pressSlot = slot ? held(slot) : null;
  });
  pe.addEventListener('dragstart', (e) => {
    const slot = e.target.closest && e.target.closest('.slot');
    if (!slot || slot.classList.contains('empty')) return;
    if (E.pressSlot && E.pressSlot !== held(slot)) { e.preventDefault(); E.pressSlot = null; return; }
    E.drag = { from: 'slot', page: +slot.dataset.page, slot: +slot.dataset.slot };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'albumist-slot');
    slot.classList.add('dragging');
    document.body.classList.add('is-dragging');
    if (E.drawerOpen) E.drawerEl.classList.add('can-drop');
  });
  pe.addEventListener('dragend', cleanupDrag);
  pe.addEventListener('dragover', (e) => {
    if (!E.drag) return;
    const slot = e.target.closest && e.target.closest('.slot');
    if (!slot) { markOver(null); return; }
    if (E.drag.from === 'slot' && +slot.dataset.page === E.drag.page && +slot.dataset.slot === E.drag.slot) { markOver(null); return; }
    e.preventDefault();
    e.dataTransfer.dropEffect = E.drag.from === 'slot' ? 'move' : 'copy';
    markOver(slot);
  });
  pe.addEventListener('dragleave', (e) => {
    const slot = e.target.closest && e.target.closest('.slot');
    if (slot && slot === E.overEl && !slot.contains(e.relatedTarget)) markOver(null);
  });
  pe.addEventListener('drop', (e) => {
    const slot = e.target.closest && e.target.closest('.slot');
    const d = E.drag;
    cleanupDrag();
    if (!slot || !d) return;
    e.preventDefault();
    const at = { page: +slot.dataset.page, slot: +slot.dataset.slot };
    if (d.from === 'slot') {
      if (d.page === at.page && d.slot === at.slot) return;
      mutate('op', { op: 'swap', a: { page: d.page, slot: d.slot }, b: at });
    } else if (d.from === 'drawer') {
      placeAt(d.photos, at);
    }
  });
  // edge auto-scroll while dragging (WebKit does not always do it inside an overflow container)
  sc.addEventListener('dragover', (e) => {
    if (!E.drag) return;
    const r = sc.getBoundingClientRect();
    const edge = 48;
    if (e.clientY < r.top + edge) sc.scrollTop -= Math.ceil((r.top + edge - e.clientY) / 4);
    else if (e.clientY > r.bottom - edge) sc.scrollTop += Math.ceil((e.clientY - (r.bottom - edge)) / 4);
  });
}

function markOver(node) {
  if (E.overEl === node) return;
  if (E.overEl) E.overEl.classList.remove('over');
  E.overEl = node;
  if (node) node.classList.add('over');
}

function cleanupDrag() {
  if (!E) return;
  E.drag = null;
  E.pressCard = null;
  E.pressSlot = null;
  markOver(null);
  document.body.classList.remove('is-dragging');
  for (const n of document.querySelectorAll('.dragging')) n.classList.remove('dragging');
  if (E.drawerEl) E.drawerEl.classList.remove('can-drop', 'drop-hover');
  flushDrawer();
}

function onSlotAction(btnEl) {
  const a = btnEl.dataset.action;
  if (a === 'insert-side') { mutate('op', { op: 'insert_side', after: +btnEl.dataset.page }); return; }
  if (a === 'remove-side') { mutate('op', { op: 'remove_side', index: +btnEl.dataset.page }); return; }
  if (a === 'fix-date') {
    const list = albumOrder();
    const i = list.indexOf(btnEl.dataset.photo);
    if (i >= 0) openLightbox(list, i, { fix: true });
    return;
  }
  const slot = btnEl.closest('.slot');
  if (!slot) return;
  const at = { page: +slot.dataset.page, slot: +slot.dataset.slot };
  const cell = cellAt(at.page, at.slot);
  if (!cell) return;
  if (a === 'rotate') mutate('op', { op: 'set_cell', at, rot: ((cell.rot || 0) + 90) % 360 });
  else if (a === 'pos') {
    const next = { center: 'start', start: 'end', end: 'center' }[cell.pos || 'center'];
    mutate('op', { op: 'set_cell', at, pos: next });
  } else if (a === 'split') mutate('op', { op: 'set_cell', at, split: true });
  else if (a === 'merge') mutate('op', { op: 'set_cell', at, split: false });
  else if (a === 'remove') removeCells([at]);
  else if (a === 'remove-one') {
    const c = btnEl.closest('.cell');
    removeCells([{ ...at, index: c ? +c.dataset.index : 0 }]);
  }
}

async function removeCells(cells) {
  const ok = await mutate('op', { op: 'unplace', cells });
  if (ok) toast(t('ed.removed', { n: cells.length }), 'info', { label: t('ed.undo'), fn: doUndo });
}

function albumOrder() {
  const out = [];
  for (const pg of E.project.pages || []) for (const c of pg.slots || []) if (c && c.photos) out.push(...c.photos);
  return out;
}

function editorKeys(e) {
  if (E.slideshow) return;   // the slideshow view owns the keyboard while it is open
  const tag = (e.target && e.target.tagName) || '';
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
  const mod = e.metaKey || e.ctrlKey;
  const k = (e.key || '').toLowerCase();
  if (mod && !typing) {
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(); return; }
    if ((k === 'z' && e.shiftKey) || (k === 'y' && !e.shiftKey)) { e.preventDefault(); doRedo(); return; }
    if (k === 'a' && E.drawerOpen) { e.preventDefault(); selectMany(E.drawerList.filter(canSelect), true); return; }
  }
  if (e.key === 'Escape' && !typing) {
    if (E.target) { clearTarget(); return; }
    if (E.sel.size) { clearSelection(); return; }
    if (E.drawerOpen) { closeDrawer(); }
  }
}

// ---------------------------------------------------------------- drawer ("Adaugă poze")

function toggleDrawer() { if (E.drawerOpen) closeDrawer(); else openDrawer(); }

function openDrawer(filter) {
  E.drawerOpen = true;
  if (filter) E.filter = filter;
  updateTop();
  renderDrawer();
}

function closeDrawer() {
  E.drawerOpen = false;
  clearTarget(true);
  updateTop();
  renderDrawer();
}

function openDrawerFor(at) {
  E.target = at;
  E.filter = 'unplaced';
  E.drawerOpen = true;
  markTarget();
  updateTop();
  renderDrawer();
  const near = nearDate(at);
  scrollDrawerToMonth(near ? monthKey(near) : null);
}

function markTarget() {
  for (const n of E.pagesEl.querySelectorAll('.slot.target')) n.classList.remove('target');
  if (E.target) { const n = slotEl(E.target); if (n) n.classList.add('target'); }
}

function clearTarget(silent) {
  E.target = null;
  markTarget();
  if (!silent) renderDrawer();
}

/** Taken date of the nearest placed photo before the slot (else after it), as an ISO string. */
function nearDate(at) {
  const pages = E.project.pages, nSlots = E.project.format.slots.length;
  const flat = at.page * nSlots + at.slot;
  const total = pages.length * nSlots;
  const takenAt = (f) => {
    const c = cellAt(Math.floor(f / nSlots), f % nSlots);
    if (!c) return null;
    const ph = E.photos.get(c.photos[0]);
    return ph && ph.taken ? ph.taken : null;
  };
  for (let f = flat - 1; f >= 0; f--) { const d = takenAt(f); if (d) return d; }
  for (let f = flat + 1; f < total; f++) { const d = takenAt(f); if (d) return d; }
  return null;
}

function canSelect(id) {
  if (E.filter === 'excluded') return true;
  return !!E.photos.get(id);
}

function drawerIds() {
  const p = E.project;
  return drawerIdsFor(E.filter);
}

/** The drawer's list for one filter tab, narrowed to the chosen photo folder when the album has several. */
function drawerIdsFor(filter) {
  const p = E.project;
  const lib = E.libFilter;
  const inLib = (id) => { if (!lib) return true; const ph = E.photos.get(id); return !!ph && (ph.lib || '') === lib; };
  if (filter === 'excluded') return (p.excluded || []).filter((id) => E.photos.has(id) && inLib(id));
  if (filter === 'all') {
    const ex = new Set(p.excluded || []);
    return E.order.filter((id) => { const ph = E.photos.get(id); return ph && !ph.dup_of && !ex.has(id) && inLib(id); });
  }
  return (p.unplaced || []).filter((id) => E.photos.has(id) && inLib(id));
}

function buildDrawerSkeleton() {
  const d = E.drawerEl;
  d.textContent = '';
  const head = el('div', 'drawer-head');
  const titleRow = el('div', 'drawer-title-row');
  add(titleRow, el('h2', 'drawer-title', t('drawer.title')),
    btn('', { icon: 'x', cls: 'icon-btn', title: t('common.close'), onClick: closeDrawer }));
  const seg = el('div', 'seg wide filters');
  seg.setAttribute('role', 'tablist');
  const segBtns = {};
  for (const f of ['unplaced', 'all', 'excluded']) {
    const b = el('button', 'seg-btn');
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.dataset.filter = f;
    add(b, el('span', '', t('drawer.f_' + f)), el('span', 'count', ''));
    b.addEventListener('click', () => {
      if (E.filter === f) return;
      E.filter = f;
      E.sel.clear();
      E.anchor = null;
      renderDrawer();
      E.drawerUi.body.scrollTop = 0;
    });
    seg.append(b);
    segBtns[f] = b;
  }
  // several photo folders: narrow the list to one of them (spec 11.1 "photos spread out")
  const libRow = el('label', 'drawer-lib');
  const libSel = el('select', 'input small');
  libSel.addEventListener('change', () => {
    E.libFilter = libSel.value;
    E.sel.clear();
    E.anchor = null;
    renderDrawer();
    E.drawerUi.body.scrollTop = 0;
  });
  add(libRow, icon('folder', 16), el('span', 'drawer-lib-label', t('drawer.from')), libSel);
  const target = el('div', 'drawer-target');
  const hint = el('p', 'drawer-hint');
  add(head, titleRow, seg, libRow, target, hint);
  const body = el('div', 'drawer-body');
  const drop = el('div', 'drawer-drop');
  add(drop, icon('imagePlus', 26), el('span', '', t('drawer.drop_remove')));
  const foot = el('div', 'drawer-foot');
  add(d, head, body, foot, drop);
  E.drawerUi = { head, seg, segBtns, libRow, libSel, target, hint, body, foot };
  bindDrawer();
}

function updateDrawerLibs() {
  const ui = E.drawerUi;
  const libs = libsOf(E.project);
  ui.libRow.hidden = libs.length < 2;
  if (libs.length < 2) return;
  const key = libs.map((l) => l.key + ':' + (l.photos ?? '')).join('|') + '|' + getLang();
  if (ui.libSel.dataset.key !== key) {
    ui.libSel.textContent = '';
    const all = el('option', '', t('drawer.all_folders'));
    all.value = '';
    ui.libSel.append(all);
    for (const l of libs) {
      const o = el('option', '', (l.name || basename(l.path)) + (typeof l.photos === 'number' ? ' (' + nf(l.photos) + ')' : ''));
      o.value = l.key;
      ui.libSel.append(o);
    }
    ui.libSel.dataset.key = key;
  }
  ui.libSel.value = E.libFilter;
}

function bindDrawer() {
  const { body } = E.drawerUi;
  const d = E.drawerEl;
  body.addEventListener('click', (e) => {
    const head = e.target.closest('.mhead');
    if (head) {
      const key = head.dataset.key;
      if (e.target.closest('.mselect')) { selectMany(E.drawerList.filter((id) => monthKey((E.photos.get(id) || {}).taken) === key && canSelect(id)), true); return; }
      if (E.folded.has(key)) E.folded.delete(key); else E.folded.add(key);
      head.parentElement.classList.toggle('folded', E.folded.has(key));
      head.setAttribute('aria-expanded', E.folded.has(key) ? 'false' : 'true');
      return;
    }
    const card = e.target.closest('.pcard');
    if (!card) return;
    const id = card.dataset.id;
    const act = e.target.closest('[data-action]');
    if (act) {
      e.stopPropagation();
      if (act.dataset.action === 'quick') {
        if (E.target) placeAt([id], E.target); else placeByDate([id]);
      } else if (act.dataset.action === 'include') {
        includePhotos([id]);
      } else if (act.dataset.action === 'show') {
        const loc = E.placed.get(id);
        if (loc) flashSlot(slotEl(loc));
      }
      return;
    }
    if (!canSelect(id)) return;
    if (e.shiftKey && E.anchor && E.anchor !== id) {
      const list = E.drawerList;
      const a = list.indexOf(E.anchor), b = list.indexOf(id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        selectMany(list.slice(lo, hi + 1).filter(canSelect), true);
        return;
      }
    }
    if (E.sel.has(id)) E.sel.delete(id); else E.sel.add(id);
    E.anchor = id;
    refreshCard(id);
    updateDrawerFoot();
  });
  body.addEventListener('dblclick', (e) => {
    const card = e.target.closest('.pcard');
    if (!card || e.target.closest('[data-action]')) return;
    const i = E.drawerList.indexOf(card.dataset.id);
    if (i >= 0) openLightbox(E.drawerList, i);
  });
  // Nothing may move under the user's hand. An edit landing (the previous drop, a "+") removes cards from the list,
  // and a rebuilt grid shifts every later card one place: the press then lands on the neighbour, and Chromium
  // (WebView2) even picks the drag source by hit-testing the press point when the drag starts, so a rebuild between
  // press and drag hands over the card that moved there. While the pointer is over the cards, or a card is pressed
  // or dragged, renderDrawer marks leaving cards in place instead of rebuilding (flushDrawer catches up), and a drag
  // of any other card than the pressed one is refused.
  body.addEventListener('pointerdown', (e) => {
    const card = e.button === 0 && e.target.closest && e.target.closest('.pcard');
    E.pressCard = card || null;
  });
  body.addEventListener('pointerenter', () => { E.pointerInDrawer = true; });
  body.addEventListener('pointerleave', () => { E.pointerInDrawer = false; flushDrawer(); });
  body.addEventListener('dragstart', (e) => {
    const card = e.target.closest && e.target.closest('.pcard');
    if (!card || !card.draggable) return;
    const id = card.dataset.id;
    const unplaced = new Set(E.project.unplaced || []);
    if ((E.pressCard && E.pressCard !== card) || !unplaced.has(id)) {
      e.preventDefault();
      E.pressCard = null;
      flushDrawer();
      return;
    }
    let ids = E.sel.has(id) ? E.drawerList.filter((x) => E.sel.has(x) && unplaced.has(x)) : [id];
    if (!ids.length) ids = [id];
    E.drag = { from: 'drawer', photos: ids };
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData('text/plain', 'albumist-photos');
    document.body.classList.add('is-dragging');
    card.classList.add('dragging');
    if (ids.length > 1) {
      const ghost = el('div', 'drag-ghost', t('drawer.drag_n', { n: ids.length }));
      document.body.append(ghost);
      e.dataTransfer.setDragImage(ghost, 20, 20);
      setTimeout(() => ghost.remove(), 0);
    }
  });
  body.addEventListener('dragend', cleanupDrag);
  // a slot dragged onto the drawer leaves the album
  d.addEventListener('dragover', (e) => {
    if (!E.drag || E.drag.from !== 'slot') return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    d.classList.add('drop-hover');
  });
  d.addEventListener('dragleave', (e) => { if (!d.contains(e.relatedTarget)) d.classList.remove('drop-hover'); });
  d.addEventListener('drop', (e) => {
    const drag = E.drag;
    cleanupDrag();
    if (!drag || drag.from !== 'slot') return;
    e.preventDefault();
    removeCells([{ page: drag.page, slot: drag.slot }]);
  });
}

function renderDrawer() {
  if (!E || !E.drawerEl) return;
  const d = E.drawerEl;
  E.rootEl.classList.toggle('drawer-open', E.drawerOpen);
  d.hidden = !E.drawerOpen;
  if (!E.drawerOpen) return;
  if (!E.drawerUi) buildDrawerSkeleton();
  const ui = E.drawerUi, p = E.project;
  updateDrawerLibs();
  const counts = {
    unplaced: drawerIdsFor('unplaced').length,
    excluded: drawerIdsFor('excluded').length,
    all: drawerIdsFor('all').length,
  };
  for (const [f, b] of Object.entries(ui.segBtns)) {
    b.classList.toggle('on', f === E.filter);
    b.setAttribute('aria-selected', f === E.filter ? 'true' : 'false');
    b.querySelector('.count').textContent = nf(Math.max(0, counts[f]));
  }
  ui.target.textContent = '';
  ui.target.hidden = !E.target;
  if (E.target) {
    add(ui.target, icon('imagePlus', 16),
      el('span', 'target-text', t('drawer.target', { page: E.target.page + 1, slot: E.target.slot + 1 })),
      btn(t('common.cancel'), { cls: 'btn-link', onClick: () => clearTarget() }));
  }
  ui.hint.textContent = E.filter === 'excluded' ? t('drawer.hint_excluded') : E.target ? t('drawer.hint_target') : t('drawer.hint');
  const ids = drawerIds();
  const key = E.filter + '|' + E.libFilter + '|' + (E.filter === 'all' ? p.version + '|' : '') + ids.join(',');
  if (key !== E.drawerKey && drawerHeld(ids)) {
    E.drawerDeferred = true;  // the cards are under the user's hand: rebuilt when it leaves them (flushDrawer)
    settleCards(ids);
  } else if (key !== E.drawerKey) {
    E.drawerDeferred = false;
    const scroll = ui.body.scrollTop;
    E.drawerKey = key;
    E.drawerList = ids;
    const keep = new Set(ids);
    for (const id of [...E.sel]) if (!keep.has(id)) E.sel.delete(id);
    buildDrawerBody(ids);
    ui.body.scrollTop = scroll;
  } else if (E.drawerDeferred) {
    E.drawerDeferred = false;  // back to the list on screen (an undo): unmark the cards that had left it
    settleCards(ids);
  } else {
    for (const id of E.cardEls.keys()) refreshCard(id);
  }
  updateDrawerFoot();
}

/** A drawer card is pressed or being dragged: its DOM must stay put (see the pointerdown note in bindDrawer). */
function drawerHeld(ids) {
  if (!E) return false;
  if (E.pressCard || (E.drag && E.drag.from === 'drawer')) return true;
  // the pointer resting over the cards: hold still while cards only leave (a photo placed); new ones show at once
  return !!E.pointerInDrawer && (!ids || ids.every((id) => E.cardEls.has(id)));
}

/** A waiting rebuild: the shown cards keep their places; one that left the list fades and can no longer be picked. */
function settleCards(ids) {
  const listed = new Set(ids), unplaced = new Set(E.project.unplaced || []);
  for (const [id, c] of E.cardEls) {
    const gone = !listed.has(id);
    c.classList.toggle('gone', gone);
    c.draggable = !gone && E.filter !== 'excluded' && unplaced.has(id);
    if (gone) E.sel.delete(id);
    refreshCard(id);
  }
}

/** Apply a drawer rebuild that waited for the card to be let go. */
function flushDrawer() {
  if (E && E.drawerDeferred && !drawerHeld()) renderDrawer();
}

function buildDrawerBody(ids) {
  const body = E.drawerUi.body;
  body.textContent = '';
  E.cardEls.clear();
  if (!ids.length) {
    const msg = E.filter === 'excluded' ? ['drawer.empty_excluded_title', 'drawer.empty_excluded']
      : E.filter === 'unplaced' ? ['drawer.empty_unplaced_title', 'drawer.empty_unplaced'] : ['drawer.empty_all_title', 'drawer.empty_all'];
    body.append(stateBlock({ iconName: E.filter === 'unplaced' ? 'check' : 'image', title: t(msg[0]), text: t(msg[1]) }));
    return;
  }
  const groups = [];
  let cur = null;
  for (const id of ids) {
    const ph = E.photos.get(id);
    const k = monthKey(ph && ph.taken);
    if (!cur || cur.key !== k) { cur = { key: k, ids: [] }; groups.push(cur); }
    cur.ids.push(id);
  }
  const unplacedSet = new Set(E.project.unplaced || []);
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    const sec = el('section', 'mgroup' + (E.folded.has(g.key) ? ' folded' : ''));
    sec.dataset.key = g.key;
    const head = el('div', 'mhead');
    head.dataset.key = g.key;
    head.tabIndex = 0;
    head.setAttribute('role', 'button');
    head.setAttribute('aria-expanded', E.folded.has(g.key) ? 'false' : 'true');
    const sel = el('button', 'mselect btn-link', t('drawer.select_month'));
    sel.type = 'button';
    add(head, icon('chevronDown', 16), el('span', 'mlabel', monthLabel(g.key)), el('span', 'mcount', nf(g.ids.length)), sel);
    const grid = el('div', 'mgrid');
    for (const id of g.ids) grid.append(drawerCard(id, unplacedSet));
    add(sec, head, grid);
    frag.append(sec);
  }
  body.append(frag);
}

function drawerCard(id, unplacedSet) {
  const ph = E.photos.get(id) || { name: id };
  const unplaced = unplacedSet.has(id);
  const placed = E.placed.get(id);
  const excluded = E.filter === 'excluded';
  const c = el('div', 'pcard ' + (ph.w && ph.h ? orientOf(ph.w, ph.h) : 'square'));
  c.dataset.id = id;
  c.draggable = !excluded && unplaced;
  const img = el('img');
  img.alt = ph.name || '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.draggable = false;
  img.src = thumbUrl(E.id, id);
  img.addEventListener('error', () => c.classList.add('broken'), { once: true });
  const check = el('span', 'pcheck');
  check.append(icon('check', 13));
  const shape = el('span', 'pshape');
  shape.title = t('orient.' + (ph.w && ph.h ? orientOf(ph.w, ph.h) : 'square'));
  add(c, img, check, shape);
  if (placed && !excluded) {
    const tag = el('button', 'ptag in', t('drawer.in_album'));
    tag.type = 'button';
    tag.dataset.action = 'show';
    tag.title = t('drawer.show_in_album', { page: placed.page + 1, slot: placed.slot + 1 });
    c.append(tag);
    c.classList.add('placed');
  }
  if (UNCERTAIN.has(ph.date_source) || !ph.taken) {
    const q = el('span', 'ptag date', '?');
    q.title = t('badge.date_title');
    c.append(q);
  } else if (FIXED_SOURCES.has(ph.date_source)) {
    const q = el('span', 'ptag date fixed');
    q.append(icon('pencil', 11));
    q.title = t('dates.was', { date: origDateText(ph) });
    c.append(q);
  }
  if (excluded) {
    const b = el('button', 'pquick');
    b.type = 'button';
    b.dataset.action = 'include';
    b.title = t('drawer.include_one');
    b.setAttribute('aria-label', t('drawer.include_one'));
    b.append(icon('restore', 15));
    c.append(b);
  } else if (unplaced) {
    const b = el('button', 'pquick');
    b.type = 'button';
    b.dataset.action = 'quick';
    const title = E.target ? t('drawer.quick_here') : t('drawer.quick_date');
    b.title = title;
    b.setAttribute('aria-label', title);
    b.append(icon('plus', 15));
    c.append(b);
  }
  const date = photoDateText(ph);
  const where = photoFolderText(ph);
  c.title = (ph.name || '') + (date ? ' · ' + date : '') + (where ? ' · ' + where : '');
  if (E.sel.has(id)) c.classList.add('sel');
  E.cardEls.set(id, c);
  return c;
}

/** "Vacanta / 2024 Iulie": the photo folder's display name (when the album has several) and the subfolder. */
function photoFolderText(ph) {
  const parts = [];
  if (libsOf(E.project).length > 1) { const n = libName(ph.lib); if (n) parts.push(n); }
  if (ph.folder) parts.push(ph.folder);
  return parts.join(' / ');
}

function refreshCard(id) {
  const c = E.cardEls.get(id);
  if (!c) return;
  c.classList.toggle('sel', E.sel.has(id));
  const q = c.querySelector('[data-action="quick"]');
  if (q) {
    const title = E.target ? t('drawer.quick_here') : t('drawer.quick_date');
    q.title = title;
    q.setAttribute('aria-label', title);
  }
}

function selectMany(ids, on) {
  for (const id of ids) { if (on) E.sel.add(id); else E.sel.delete(id); refreshCard(id); }
  updateDrawerFoot();
}

function clearSelection() {
  const ids = [...E.sel];
  E.sel.clear();
  E.anchor = null;
  for (const id of ids) refreshCard(id);
  updateDrawerFoot();
}

function selectionInOrder() { return E.drawerList.filter((id) => E.sel.has(id)); }

function updateDrawerFoot() {
  if (!E.drawerUi) return;
  const foot = E.drawerUi.foot;
  foot.textContent = '';
  const sel = selectionInOrder();
  const unplacedSet = new Set(E.project.unplaced || []);
  const selUnplaced = sel.filter((id) => unplacedSet.has(id));
  const info = el('div', 'foot-info');
  if (sel.length) {
    add(info, el('strong', '', t('drawer.selected', { n: sel.length })),
      btn(t('drawer.clear'), { cls: 'btn-link', onClick: clearSelection }));
  } else {
    info.append(el('span', 'foot-hint', E.filter === 'excluded' ? t('drawer.sel_hint_excluded') : t('drawer.sel_hint')));
  }
  const acts = el('div', 'foot-acts');
  if (E.filter === 'excluded') {
    acts.append(btn(t('drawer.include'), { cls: 'btn primary', icon: 'restore', disabled: !sel.length, onClick: () => includePhotos(sel) }));
  } else {
    info.append(el('span', 'spacer'), btn(t('drawer.exclude'), { cls: 'btn ghost small', icon: 'eyeOff', disabled: !sel.length, title: t('drawer.exclude_title'), onClick: () => excludePhotos(sel) }));
    if (E.target) acts.append(btn(t('drawer.place_here'), { cls: 'btn secondary', icon: 'imagePlus', disabled: !selUnplaced.length, onClick: () => placeAt(selUnplaced, E.target) }));
    // spec 12.9: "Schimbă data" next to "Pune după dată"; with "Pune aici" also there it keeps only its icon (and title)
    if (datesAvailable()) {
      const fix = btn(t('dates.fix_selection'), { cls: 'btn secondary dates-sel' + (E.target ? ' icon-only' : ''), icon: 'pencil', disabled: !sel.length,
        title: t('dates.fix_selection_title'), onClick: () => openSelectionDates(sel) });
      acts.append(fix);
    }
    acts.append(btn(t('drawer.place_by_date'), { cls: 'btn primary', icon: 'calendar', disabled: !selUnplaced.length, onClick: () => placeByDate(selUnplaced) }));
  }
  add(foot, info, acts);
}

async function placeAt(ids, at) {
  if (!ids.length) return;
  const ok = await mutate('op', { op: 'place', photos: ids, at: { page: at.page, slot: at.slot } });
  if (!ok || !E) return;
  for (const id of ids) E.sel.delete(id);
  if (E.target && E.target.page === at.page && E.target.slot === at.slot) clearTarget(true);
  renderDrawer();
  const loc = E.placed.get(ids[0]);
  if (loc) flashSlot(slotEl(loc));
}

async function placeByDate(ids) {
  if (!ids.length) return;
  const ok = await mutate('op', { op: 'place_by_date', photos: ids });
  if (!ok || !E) return;
  for (const id of ids) E.sel.delete(id);
  renderDrawer();
  const first = ids.map((id) => E.placed.get(id)).find(Boolean);
  const placedN = ids.filter((id) => E.placed.has(id)).length;
  if (placedN) {
    toast(t('drawer.placed_n', { n: placedN }), 'ok', first ? { label: t('drawer.show'), fn: () => flashSlot(slotEl(first)) } : null);
  } else {
    toast(t('drawer.no_room'), 'info');
  }
}

async function excludePhotos(ids) {
  if (!ids.length) return;
  const ok = await mutate('op', { op: 'exclude', photos: ids });
  if (!ok || !E) return;
  for (const id of ids) E.sel.delete(id);
  renderDrawer();
  toast(t('drawer.excluded_n', { n: ids.length }), 'info', { label: t('ed.undo'), fn: doUndo });
}

async function includePhotos(ids) {
  if (!ids.length) return;
  const ok = await mutate('op', { op: 'include', photos: ids });
  if (!ok || !E) return;
  for (const id of ids) E.sel.delete(id);
  renderDrawer();
  toast(t('drawer.included_n', { n: ids.length }), 'ok');
}

function scrollDrawerToMonth(key) {
  if (!E.drawerUi) return;
  const body = E.drawerUi.body;
  const groups = [...body.querySelectorAll('.mgroup')];
  if (!groups.length) return;
  let g = null;
  if (key) g = groups.find((x) => x.dataset.key !== 'none' && x.dataset.key >= key) || groups.filter((x) => x.dataset.key !== 'none').pop();
  g = g || groups[0];
  if (E.folded.has(g.dataset.key)) {
    E.folded.delete(g.dataset.key);
    g.classList.remove('folded');
  }
  body.scrollTop = g.offsetTop - body.offsetTop - 4;
  g.classList.remove('flash');
  void g.offsetWidth;
  g.classList.add('flash');
}

// ---------------------------------------------------------------- lightbox

function openLightbox(list, index, opts = {}) {
  if (!list.length || OVERLAYS.querySelector('.lightbox')) return;
  const ed = E;
  let i = Math.max(0, Math.min(index, list.length - 1));
  const back = el('div', 'lightbox');
  back.setAttribute('role', 'dialog');
  back.setAttribute('aria-modal', 'true');
  back.setAttribute('aria-label', t('lb.title'));
  const stage = el('div', 'lb-stage');
  const img = el('img', 'lb-img');
  img.alt = '';
  const low = el('img', 'lb-low');
  low.alt = '';
  add(stage, low, img);
  const prev = btn('', { icon: 'chevronLeft', cls: 'lb-nav prev', title: t('lb.prev'), iconSize: 28 });
  const next = btn('', { icon: 'chevronRight', cls: 'lb-nav next', title: t('lb.next'), iconSize: 28 });
  const close = btn('', { icon: 'x', cls: 'lb-close', title: t('common.close'), iconSize: 22 });
  const cap = el('div', 'lb-caption');
  add(back, stage, prev, next, close, cap);
  OVERLAYS.append(back);
  document.body.classList.add('lb-open');
  requestAnimationFrame(() => back.classList.add('in'));

  let fixUi = null;      // the "Corectează data" popover, when open
  let fixBtn = null;

  function show() {
    closeFix(true);
    const id = list[i];
    const ph = E.photos.get(id) || { name: id };
    if (img.dataset.id !== id) {
      img.dataset.id = id;
      img.classList.remove('ready');
      low.classList.remove('hide');
      low.src = thumbUrl(E.id, id);
      img.src = fullUrl(E.id, id);
    }
    cap.textContent = '';
    const src = ph.date_source ? t('src.' + ph.date_source) : t('src.none');
    const where = E.placed.get(id);
    // a date set by the user (or for the folder) has no real time of day: photoDateText leaves it out
    const meta = el('div', 'lb-meta');
    meta.append(el('span', '', [photoDateText(ph, true) || t('drawer.no_date'), src, photoFolderText(ph) || null].filter(Boolean).join(' · ')));
    fixBtn = null;
    if (E.photos.has(id) && datesAvailable()) {
      fixBtn = btn(t('dates.fix_one'), { cls: 'btn-link lb-link', icon: 'pencil', iconSize: 13, onClick: () => openFix(id) });
      meta.append(fixBtn);
    }
    add(cap, el('div', 'lb-name', ph.name || ''), meta);
    if (FIXED_SOURCES.has(ph.date_source)) {
      const was = el('div', 'lb-meta lb-was');
      add(was, el('span', '', t('dates.was', { date: origDateText(ph) })),
        btn(t('dates.revert_one'), { cls: 'btn-link lb-link', icon: 'restore', iconSize: 13, onClick: () => revertOne(id) }));
      cap.append(was);
    }
    cap.append(el('div', 'lb-meta', [where ? t('lb.where', { page: where.page + 1, slot: where.slot + 1 }) : (E.project.excluded || []).includes(id) ? t('lb.excluded') : t('lb.unplaced'),
      ph.w ? ph.w + ' × ' + ph.h + ' px' : null, (i + 1) + ' / ' + list.length].filter(Boolean).join(' · ')));
    prev.disabled = i === 0;
    next.disabled = i === list.length - 1;
    for (const j of [i - 1, i + 1]) if (j >= 0 && j < list.length) { const pre = new Image(); pre.src = fullUrl(E.id, list[j]); }
  }

  /**
   * The date correction for the photo on screen (spec 12.9): precision, date and an optional time, and the scope:
   * this photo only (set_photos) or every photo of its camera in the folder by the same amount (shift_rule, with this
   * photo as the anchor). mode 'revert' only offers going back to the original date (clear_photos).
   */
  function openFix(id, mode = 'fix') {
    closeFix(true);
    const ph = E.photos.get(id);
    if (!ph) return;
    const panel = el('div', 'lb-fix');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', t(mode === 'revert' ? 'dates.revert_one' : 'dates.fix_one'));
    const head = el('div', 'lb-fix-head');
    add(head, el('h3', 'lb-fix-title', t(mode === 'revert' ? 'dates.revert_one' : 'dates.fix_one')),
      btn('', { icon: 'x', cls: 'icon-btn small', title: t('common.close'), onClick: () => closeFix() }));
    panel.append(head);
    const done = () => { closeFix(true); show(); if (fixBtn) fixBtn.focus(); };
    let eff;
    if (mode === 'revert') {
      panel.append(el('p', 'lb-fix-text', t('dates.was', { date: origDateText(ph) })));
      eff = effectBox(ed, { getBody: () => ({ action: 'clear_photos', photos: [id] }), onApplied: done, external: true, applyLabel: t('dates.revert_one') });
    } else {
      const st = { scope: 'one', touched: false };
      const fields = dateFields({
        prec: precOf(ph.taken, ph.date_source, ph.date_prec), initial: ph.taken || '', withTime: true,
        time: realTimeOf(ph), onChange: () => { st.touched = true; eff.update(); },
      });
      const scope = el('div', 'dt-choices compact');
      const name = 'lbscope-' + Math.random().toString(36).slice(2, 8);
      const radios = [['one', t('dates.scope_one'), null]];
      // a shift needs the camera's own clock reading of this photo
      if (ph.taken_raw) {
        const raw = clockParts(ph.taken_raw);
        radios.push(['camera', t('dates.scope_camera'), t('dates.camera_says', raw)]);
      }
      if (radios.length > 1) {
        for (const [v, label, sub] of radios) {
          const lbl = el('label', 'radio');
          const r = el('input');
          r.type = 'radio';
          r.name = name;
          r.value = v;
          r.checked = st.scope === v;
          r.addEventListener('change', () => {
            if (!r.checked) return;
            st.scope = v;
            // a shift is whole days from a known day: the precision switch is locked to "Zi"
            fields.setPrec(v === 'camera' ? 'day' : null, v === 'camera');
            eff.update();
          });
          const txt = el('span', 'radio-text');
          add(txt, el('strong', '', label), sub ? el('span', '', sub) : null);
          add(lbl, r, txt);
          scope.append(lbl);
        }
      }
      add(panel, fields.el, radios.length > 1 ? scope : null);
      eff = effectBox(ed, {
        external: true,
        getBody: () => {
          const date = st.touched ? fields.value() : null;
          if (!date) return null;
          if (st.scope === 'camera') {
            return { action: 'shift_rule', lib: ph.lib || '', folder: ph.folder || '', camera: groupKey(ph), anchor: id, date, time: fields.time() };
          }
          return { action: 'set_photos', photos: [id], date, time: fields.time() };
        },
        onApplied: done,
      });
    }
    const foot = el('div', 'lb-fix-foot');
    add(foot, btn(t('common.cancel'), { cls: 'btn secondary', onClick: () => closeFix() }), eff.button);
    add(panel, eff.el, foot);
    back.append(panel);
    const fixLayer = {
      close: () => closeFix(),
      onKey: (e) => { if (e.key === 'Tab') trapFocus(e, panel); },
    };
    pushLayer(fixLayer);
    fixUi = { panel, layer: fixLayer };
    eff.update();
    requestAnimationFrame(() => {
      // the first control on screen (the day select is hidden for a month or a year)
      const first = [...panel.querySelectorAll('select, input, .lb-fix-foot .btn')].find((n) => !n.disabled && n.offsetParent !== null);
      if (first) first.focus();
    });
  }

  function closeFix(silent = false) {
    if (!fixUi) return;
    popLayer(fixUi.layer);
    fixUi.panel.remove();
    fixUi = null;
    if (!silent && fixBtn && document.contains(fixBtn)) fixBtn.focus();
  }

  /** Back to the original date: one photo's own correction here; a folder rule is undone from its card. */
  function revertOne(id) {
    const ph = E.photos.get(id);
    if (!ph) return;
    const own = E.project.date_fixes && E.project.date_fixes.photos && E.project.date_fixes.photos[id];
    if (own) { openFix(id, 'revert'); return; }
    layer.close();
    openDatesPanel({ lib: ph.lib || '', folder: ph.folder || '' });
  }

  img.addEventListener('load', () => { img.classList.add('ready'); low.classList.add('hide'); });
  const step = (dlt) => { const j = i + dlt; if (j >= 0 && j < list.length) { i = j; show(); } };
  prev.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  close.addEventListener('click', () => layer.close());
  back.addEventListener('mousedown', (e) => { if (e.target === back || e.target === stage) layer.close(); });
  const prevFocus = document.activeElement;
  const layer = {
    close() {
      closeFix(true);
      popLayer(layer);
      if (ed && ed.lightboxRefresh === refresh) ed.lightboxRefresh = null;
      document.body.classList.remove('lb-open');
      back.classList.remove('in');
      setTimeout(() => back.remove(), 180);
      if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus();
    },
    onKey(e) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
      else if (e.key === 'Tab') trapFocus(e, back);
    },
  };
  // the photos were re-read (a date fix, its undo): the caption follows; an open popover stays as it is
  const refresh = () => { if (!fixUi && document.contains(back)) show(); };
  if (ed) ed.lightboxRefresh = refresh;
  pushLayer(layer);
  show();
  close.focus();
  if (opts.fix && E.photos.has(list[i]) && datesAvailable()) openFix(list[i]);
}

// ---------------------------------------------------------------- dates (spec 12)
//
// The album's date corrections (project.date_fixes) are an overlay the server applies to every photo it sends; the UI
// only says what to do. GET …/dates lists what looks wrong per folder, POST …/dates/preview says what an action would
// change (nothing is written) and POST …/dates applies it as one undo step. A proposal is accepted by naming its folder
// and group only: the server recomputes the dates (spec 12.1.5). Photo folders on disk are never touched.

const DATE_PRECS = ['day', 'month', 'year'];
const FIXED_SOURCES = new Set(['user', 'user_folder', 'user_shift']);
const ACTIVE_STATUSES = ['wrong', 'undated', 'check', 'fixed'];
const PREVIEW_DELAY_MS = 220;
const FIRST_YEAR = 1990;   // dates are accepted from 1990 to next year (spec 12.2)

/** The server's dates support: the project view carries the summary (spec 12.6). An older server has none. */
function datesAvailable() { return !!(E && E.project && E.project.dates); }
/** Folders that need the user (dates.wrong + dates.undated): the editor's amber count and the scan notice. */
function datesCount(view) { const d = view && view.dates; return d ? (d.wrong || 0) + (d.undated || 0) : 0; }
function datesNotice(view) {
  const d = view.dates || {};
  return t('dates.scan_notice', { n: d.flagged_photos || 0, folders: t('dates.folders_in', { n: datesCount(view) }) });
}
function fixesKeyOf(view) { return JSON.stringify((view && view.date_fixes) || null); }
function datesUrl(ed, tail = '') { return '/api/projects/' + encodeURIComponent(ed.id) + '/dates' + tail; }

/** 'day' | 'month' | 'year': the photo's date_prec when the server sends it, else the v0.3 placeholder rule (a date
 *  from a folder name at 12:00:00 on the 15th stands for a month, on 1 July for a year). Same rule as slideshow.js. */
function precOf(taken, source, prec) {
  if (DATE_PRECS.includes(prec)) return prec;
  const m = /^\d{4}-(\d{2})-(\d{2})T12:00:00/.exec(taken || '');
  if (source === 'folder' && m) {
    if (m[2] === '15') return 'month';
    if (m[1] === '07' && m[2] === '01') return 'year';
  }
  return 'day';
}

/** A date at its precision: '14 iulie 2010', 'iulie 2010' or '2010'; withTime adds the clock to a day. */
function fmtAt(d, prec, withTime = false) {
  if (!d) return '';
  if (prec === 'year') return String(d.getFullYear());
  if (prec === 'month') return new Intl.DateTimeFormat(locale(), { month: 'long', year: 'numeric' }).format(d);
  return fmtDate(d, withTime);
}

/** A photo's date as people should read it: never an invented day, and no time for a date nobody measured. */
function photoDateText(ph, withTime = false) {
  const d = parseTaken(ph && ph.taken);
  if (!d) return '';
  const prec = precOf(ph.taken, ph.date_source, ph.date_prec);
  const measured = !['user', 'user_folder', 'folder'].includes(ph.date_source);
  return fmtAt(d, prec, withTime && prec === 'day' && measured);
}

/** The date a corrected photo had before (taken_orig / source_orig / prec_orig). */
function origDateText(ph) {
  const d = parseTaken(ph && ph.taken_orig);
  if (!d) return t('drawer.no_date');
  return fmtAt(d, precOf(ph.taken_orig, ph.source_orig, ph.prec_orig), ph.source_orig === 'exif');
}

/** The time of day a photo really carries ('HH:MM'), or '' when its time is a placeholder. */
function realTimeOf(ph) {
  if (!ph || !ph.taken || ['user', 'user_folder', 'folder'].includes(ph.date_source)) return '';
  const m = /T(\d{2}:\d{2})/.exec(ph.taken);
  return m ? m[1] : '';
}

function specPrec(s) { return /^\d{4}$/.test(s) ? 'year' : /^\d{4}-\d{2}$/.test(s) ? 'month' : 'day'; }
/** 'YYYY' / 'YYYY-MM' / 'YYYY-MM-DD' (a rule's or a proposal's date) at its own precision. */
function fmtSpec(s) {
  if (!s) return '';
  const [y, m, d] = String(s).split('-').map(Number);
  return fmtAt(new Date(y, (m || 1) - 1, d || 1), specPrec(s));
}

/** A {first, last} range: '1 – 4 ianuarie 2010', 'iulie 2010', '2011 – 2012'. */
function fmtRange(r, prec = 'day') {
  const a = parseTaken(r && r.first), b = parseTaken(r && r.last);
  if (!a) return '';
  const opts = prec === 'year' ? { year: 'numeric' } : prec === 'month' ? { month: 'long', year: 'numeric' } : { day: 'numeric', month: 'long', year: 'numeric' };
  const f = new Intl.DateTimeFormat(locale(), opts);
  if (!b) return f.format(a);
  try { return f.formatRange(a, b); } catch (e) { return f.format(a) === f.format(b) ? f.format(a) : f.format(a) + ' – ' + f.format(b); }
}

/** {date, time} of a camera clock reading, for "Aparatul spune: {date}, {time}". */
function clockParts(iso) {
  const d = parseTaken(iso);
  if (!d) return { date: '', time: '' };
  return { date: fmtDate(d), time: new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit' }).format(d) };
}

/** The photo's group (spec 12.5): the server sends it as `group` on every photo. The fallback (an older /photos) is
 *  datefix.group_key: the camera, else "~" + the letters and underscores the file name starts with, upper-cased, at
 *  most 8 (DSCF0012.JPG → ~DSCF), else "~"; the stem is os.path.splitext's and "letters" are Python's [^\W\d]. */
function groupKey(ph) {
  if (typeof ph.group === 'string' && ph.group) return ph.group;
  const camera = typeof ph.camera === 'string' ? ph.camera.trim() : '';
  if (camera) return camera;
  const name = String(ph.name || '');
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 && !/^\.+$/.test(name.slice(0, dot)) ? name.slice(0, dot) : name;
  const m = /^[\p{L}\p{Nl}\p{No}_]+/u.exec(stem);
  return '~' + (m ? Array.from(m[0].toUpperCase()).slice(0, 8).join('') : '');
}

/** The camera as a sentence names it: "FinePix S2980", or "un aparat necunoscut (fișierele DSCF…)". */
function cameraText(g) {
  const key = g && g.camera;
  if (typeof key === 'string' && key.startsWith('~')) {
    return key.length > 1 ? t('dates.group_files', { prefix: key.slice(1) }) : t('dates.group_unknown');
  }
  return (g && (g.label || key)) || t('dates.group_unknown');
}

function monthNames() {
  const f = new Intl.DateTimeFormat(locale(), { month: 'long' });
  return Array.from({ length: 12 }, (_, k) => cap1(f.format(new Date(2001, k, 1))));
}

function selectEl(label, options, value) {
  const s = el('select', 'input dt-select');
  s.setAttribute('aria-label', label);
  for (const [v, text] of options) {
    const o = el('option', '', text);
    o.value = v;
    s.append(o);
  }
  s.value = value || '';
  return s;
}

/**
 * Date fields at a chosen precision: a Zi / Lună / An switch (hidden when the precision is fixed), then day, month and
 * year as selects, so nothing typed can be malformed; an impossible day (31 February) is marked and gives no value.
 * value() -> 'YYYY' | 'YYYY-MM' | 'YYYY-MM-DD' | null; time() -> 'HH:MM' | null (day precision only).
 */
function dateFields({ prec = 'day', lockPrec = false, initial = '', withTime = false, time = '', onChange = () => {} } = {}) {
  const st = { prec: DATE_PRECS.includes(prec) ? prec : 'day', locked: lockPrec };
  const m0 = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(initial || '') || [];
  const thisYear = new Date().getFullYear();
  const wrap = el('div', 'dt-fields');
  const seg = el('div', 'seg dt-prec');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', t('dates.prec_label'));
  const segBtns = {};
  for (const p of DATE_PRECS) {
    const b = el('button', 'seg-btn', t('dates.prec.' + p));
    b.type = 'button';
    b.addEventListener('click', () => { if (st.prec !== p) { st.prec = p; sync(); onChange(); } });
    segBtns[p] = b;
    seg.append(b);
  }
  const days = [['', t('dates.day')]];
  for (let d = 1; d <= 31; d++) days.push([String(d).padStart(2, '0'), String(d)]);
  const months = [['', t('dates.month')], ...monthNames().map((n, k) => [String(k + 1).padStart(2, '0'), n])];
  const years = [['', t('dates.year')]];
  for (let y = thisYear + 1; y >= FIRST_YEAR; y--) years.push([String(y), String(y)]);
  const inRange = m0[1] && +m0[1] >= FIRST_YEAR && +m0[1] <= thisYear + 1;
  const daySel = selectEl(t('dates.day'), days, inRange ? m0[3] : '');
  const monSel = selectEl(t('dates.month'), months, inRange ? m0[2] : '');
  const yearSel = selectEl(t('dates.year'), years, inRange ? m0[1] : '');
  const row = el('div', 'dt-field-row');
  add(row, daySel, monSel, yearSel);
  const timeIn = el('input', 'input dt-time');
  timeIn.type = 'time';
  timeIn.step = '60';
  timeIn.value = time || '';
  timeIn.setAttribute('aria-label', t('dates.real_time'));
  const timeWrap = el('label', 'dt-time-wrap');
  add(timeWrap, el('span', 'dt-time-label', t('dates.real_time')), timeIn);
  add(wrap, seg, row, withTime ? timeWrap : null);
  for (const s of [daySel, monSel, yearSel, timeIn]) s.addEventListener('change', () => { mark(); onChange(); });
  timeIn.addEventListener('input', () => onChange());

  function dayValid() {
    if (!daySel.value || !monSel.value || !yearSel.value) return true;
    const d = new Date(+yearSel.value, +monSel.value - 1, +daySel.value);
    return d.getMonth() === +monSel.value - 1;
  }
  function mark() { daySel.classList.toggle('invalid', st.prec === 'day' && !dayValid()); }
  function sync() {
    seg.hidden = st.locked;
    for (const [p, b] of Object.entries(segBtns)) {
      b.classList.toggle('on', p === st.prec);
      b.setAttribute('aria-pressed', p === st.prec ? 'true' : 'false');
    }
    daySel.hidden = st.prec !== 'day';
    monSel.hidden = st.prec === 'year';
    timeWrap.hidden = !withTime || st.prec !== 'day';
    mark();
  }
  sync();
  return {
    el: wrap,
    prec: () => st.prec,
    value() {
      const y = yearSel.value, mo = monSel.value, d = daySel.value;
      if (!y) return null;
      if (st.prec === 'year') return y;
      if (!mo) return null;
      if (st.prec === 'month') return y + '-' + mo;
      if (!d || !dayValid()) return null;
      return y + '-' + mo + '-' + d;
    },
    time() { return withTime && st.prec === 'day' && /^\d{2}:\d{2}$/.test(timeIn.value) ? timeIn.value : null; },
    /** p null keeps the precision; locked hides the switch (a shift is always from a known day). */
    setPrec(p, locked = st.locked) {
      if (p && DATE_PRECS.includes(p)) st.prec = p;
      st.locked = locked;
      sync();
    },
  };
}

/** What a preview says will happen, as one sentence (spec 12.9 "effect line"). */
function effectText(r, body) {
  const n = r.changed || 0;
  if (!n) return t('dates.effect_none');
  if (body.action === 'clear_folder' || body.action === 'clear_photos' || body.action === 'clear_rule') return t('dates.effect_revert', { n });
  if (body.action === 'accept' && body.items.length > 1) return t('dates.effect_accept', { n });
  const range = (x) => fmtRange(x, r.prec || 'day');
  if (typeof r.shift_days === 'number') {
    if (r.shift_days === 0) return t('dates.effect_time', { n, from: fmtRange(r.from), to: fmtRange(r.to) });
    return t('dates.effect_shift', { n, days: t('dates.days', { n: Math.abs(r.shift_days) }), from: fmtRange(r.from), to: fmtRange(r.to) });
  }
  return t('dates.effect_set', { n, date: range(r.to) });
}

/**
 * The effect line, the "move them" box and Apply, for any date action. getBody() returns the action body, or null
 * while the choice is incomplete. Each change asks the server for a preview (debounced; a newer answer wins); Apply
 * sends exactly the body the shown line describes. external: the Apply button is placed by the caller (a footer).
 */
function effectBox(ed, { getBody, onApplied = null, applyLabel = null, external = false }) {
  const box = el('div', 'dt-effect');
  const line = el('p', 'dt-effect-line');
  line.setAttribute('aria-live', 'polite');
  const err = el('p', 'field-error');
  err.hidden = true;
  const moveLbl = el('label', 'check dt-move');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = true;
  const moveText = el('strong', '');
  const moveTxt = el('span', 'dt-move-text');
  add(moveTxt, moveText, el('span', 'dt-move-hint', t('dates.move_hint')));
  add(moveLbl, cb, moveTxt);
  moveLbl.hidden = true;
  const apply = btn(applyLabel || t('dates.apply'), { cls: 'btn primary', icon: 'check', disabled: true });
  const texts = el('div', 'dt-effect-texts');
  add(texts, line, err, moveLbl);
  add(box, texts, external ? null : apply);
  let seq = 0, timer = 0, lastKey = null, shown = null, result = null;

  function update() {
    const body = getBody();
    const key = body ? JSON.stringify(body) : '';
    if (key === lastKey) return;
    lastKey = key;
    clearTimeout(timer);
    seq++;
    shown = null;
    result = null;
    apply.disabled = true;
    err.hidden = true;
    box.classList.toggle('empty', !body);
    if (!body) { line.textContent = ''; moveLbl.hidden = true; return; }
    if (body.action === 'set_rule' && body.rule && body.rule.kind === 'keep') {
      // keeping the camera's date changes no date: nothing to preview
      line.textContent = t('dates.effect_keep');
      moveLbl.hidden = true;
      shown = body;
      apply.disabled = false;
      return;
    }
    line.textContent = t('dates.preview_wait');
    line.classList.add('wait');
    const my = seq;
    timer = setTimeout(async () => {
      try {
        const r = await api('POST', datesUrl(ed, '/preview'), body);
        if (my !== seq || !document.contains(box)) return;
        shown = body;
        result = r;
        line.classList.remove('wait');
        line.textContent = effectText(r, body);
        moveLbl.hidden = !(r.placed_changed > 0);
        moveText.textContent = t('dates.move', { n: r.placed_changed || 0 });
        apply.disabled = !(r.changed > 0);
      } catch (e) {
        if (my !== seq || !document.contains(box)) return;
        line.classList.remove('wait');
        line.textContent = '';
        moveLbl.hidden = true;
        err.textContent = errText(e);
        err.hidden = false;
      }
    }, PREVIEW_DELAY_MS);
  }

  apply.addEventListener('click', async () => {
    if (!shown) return;
    const body = shown;
    setBusy(apply, true);
    const move = !!(result && result.placed_changed > 0 && cb.checked);
    const res = await datesWrite({ ...body, move }, { onError: (e) => { err.textContent = errText(e); err.hidden = false; } });
    if (document.contains(apply)) setBusy(apply, false);
    if (!res) { if (document.contains(apply)) apply.disabled = !shown; return; }
    announceDates(res, body);
    if (onApplied) onApplied(res);
  });

  return { el: box, button: apply, update, reset() { lastKey = null; update(); } };
}

/**
 * POST …/dates (one undo step), serialised with the editor's other edits. The photos are re-read before the redraw, so
 * slots, drawer groups and captions show the new dates at once. Resolves to dates_result, or null when refused
 * (opts.onError gets the error; a stale version reloads the album and says so).
 */
function datesWrite(body, opts = {}) {
  const ed = E;
  const run = async () => {
    if (E !== ed || !ed.project) return null;
    ed.busy++;
    if (ed.rootEl) ed.rootEl.classList.add('busy');
    try {
      const view = await api('POST', datesUrl(ed), { ...body, version: ed.project.version });
      if (E !== ed) return null;
      let ph = null;
      try { ph = await api('GET', '/api/projects/' + encodeURIComponent(ed.id) + '/photos'); }
      catch (err) { console.warn('[albumist] photos after a date fix', err); }
      if (E !== ed) return null;
      if (ph) {
        setPhotos(ph.photos || []);
        ed.drawerKey = '';   // the month groups follow the new dates
      }
      applyProject(view, { photosFresh: !!ph, refreshDates: true });
      if (ph && ed.lightboxRefresh) ed.lightboxRefresh();
      return view.dates_result || { changed: 0 };
    } catch (err) {
      if (E !== ed) return null;
      if (isStale(err)) {
        await reloadProject(true);
        toast(t('ed.conflict'), 'info');
      } else if (opts.onError) {
        opts.onError(err);
      } else if (err.key !== 'offline') {
        toast(errText(err), 'error');
      }
      return null;
    } finally {
      ed.busy--;
      if (!ed.busy && ed.rootEl) ed.rootEl.classList.remove('busy');
    }
  };
  ed.chain = ed.chain.then(run, run);
  return ed.chain;
}

/** The photo list again (after an undo / redo of a date fix): pages, drawer and an open lightbox follow. */
async function reloadPhotos() {
  const ed = E;
  if (!ed) return;
  try {
    const ph = await api('GET', '/api/projects/' + encodeURIComponent(ed.id) + '/photos');
    if (E !== ed) return;
    setPhotos(ph.photos || []);
    ed.drawerKey = '';
    renderPages();
    renderDrawer();
    if (ed.lightboxRefresh) ed.lightboxRefresh();
  } catch (err) {
    if (E === ed && err.key !== 'offline') toast(errText(err), 'error');
  }
}

/** The toast after a date fix: what changed with Undo, and the empty slots it left with "Strânge albumul". */
function announceDates(res, body) {
  const n = res.changed || 0;
  const keep = body && body.action === 'set_rule' && body.rule && body.rule.kind === 'keep';
  toast(keep ? t('dates.kept') : n ? t('dates.done', { n }) : t('dates.done_none'), 'ok', { label: t('ed.undo'), fn: doUndo });
  if (res.holes > 0) toast(t('dates.holes', { n: res.holes }), 'info', { label: t('dates.compact'), fn: () => mutate('op', { op: 'compact' }) });
}

function statusChip(status) {
  const c = el('span', 'dt-chip st-' + status, t('dates.st.' + status));
  return c;
}

function thumbImg(id, cls = '') {
  const img = el('img', cls);
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.draggable = false;
  img.src = thumbUrl(E.id, id);
  return img;
}

// photos per folder, built once per photo list (setPhotos makes a new Map): the panel asks for many folders per draw
let folderIndex = { photos: null, map: new Map() };

/** The photos of one folder (optionally of one group), duplicates left out, in the camera's shot order. The list is
 *  shared: callers read it, never change it. */
function folderPhotos(lib, folder, group = null) {
  if (folderIndex.photos !== E.photos) {
    const map = new Map();
    for (const ph of E.photos.values()) {
      if (ph.dup_of) continue;
      const k = (ph.lib || '') + '\u0000' + (ph.folder || '');
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(ph);
    }
    const key = (ph) => ph.taken_raw || ph.taken_orig || ph.taken || '9999';
    for (const list of map.values()) {
      list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : String(a.rel || a.name).localeCompare(String(b.rel || b.name))));
    }
    folderIndex = { photos: E.photos, map };
  }
  const list = folderIndex.map.get(lib + '\u0000' + folder) || [];
  return group === null ? list : list.filter((ph) => groupKey(ph) === group);
}

/**
 * The Dates panel (spec 12.9): one card per folder that needs attention, the "accept all" line, and the folders that
 * are fine folded at the end. It reloads itself (GET …/dates) after every change to the album's corrections, and keeps
 * each card's half-made choice across those reloads. focus {lib, folder} scrolls to (and opens) that folder's card.
 */
function openDatesPanel(focus = null) {
  if (!E || !E.project) return;
  if (E.datesPanel) { E.datesPanel.show(focus); return; }
  const ed = E;
  const st = { model: null, error: null, choices: new Map(), open: new Set(), reverting: new Set(), quietOpen: false, focus, last: null };
  const body = el('div', 'dates');
  const m = openModal({
    title: t('dates.title'), body, wide: true, cls: 'dates-modal',
    onClose: () => { if (ed.datesPanel === ctl) ed.datesPanel = null; },
  });
  m.setActions([{ label: t('common.close'), kind: 'secondary', fn: () => m.close() }]);
  const main = el('div', 'dt-main');
  add(body, el('p', 'modal-text dt-intro', t('dates.intro')), main);
  main.append(loadingBlock(t('dates.loading')));
  let seq = 0;

  async function load() {
    const my = ++seq;
    try {
      const r = await api('GET', datesUrl(ed));
      if (my !== seq || !document.contains(body)) return;
      st.model = r;
      st.error = null;
    } catch (err) {
      if (my !== seq || !document.contains(body)) return;
      st.error = err;
    }
    draw();
  }

  const fkey = (f) => f.lib + '|' + f.folder;
  const gkey = (f, g) => fkey(f) + '|' + (g.camera === null ? '' : g.camera);

  function draw() {
    const scroll = m.body.scrollTop;
    const hadFocus = body.contains(document.activeElement);
    main.textContent = '';
    if (st.error) {
      main.append(stateBlock({ iconName: 'alert', tone: 'error', title: t('dates.load_error'), text: errText(st.error),
        actions: [{ label: t('common.retry'), kind: 'primary', icon: 'refresh', fn: load }] }));
      return;
    }
    const md = st.model;
    if (md.needs_rescan) {
      main.append(stateBlock({ iconName: 'refresh', title: t('dates.rescan_title'), text: t('dates.rescan_text'),
        actions: [{ label: t('dates.rescan'), kind: 'primary', icon: 'refresh', fn: () => { m.close(); doRescan(false); } }] }));
      return;
    }
    const folders = md.folders || [];
    const active = folders.filter((f) => ACTIVE_STATUSES.includes(f.status));
    const quiet = folders.filter((f) => !ACTIVE_STATUSES.includes(f.status));
    const items = [];
    for (const f of active) for (const g of flaggedGroups(f)) if (g.proposal) items.push({ lib: f.lib, folder: f.folder, camera: g.camera });
    if (items.length) main.append(acceptAll(items));
    if (!active.length) main.append(stateBlock({ iconName: 'check', title: t('dates.all_good_title'), text: t('dates.all_good') }));
    for (const f of active) main.append(folderCard(f, false));
    if (quiet.length) main.append(quietList(quiet));
    m.body.scrollTop = scroll;
    if (st.focus) applyFocus();
    else if (st.last) {
      // the card just changed was rebuilt: keep the keyboard there instead of losing it to the page
      const card = main.querySelector('.dt-card[data-key="' + CSS.escape(st.last) + '"]');
      st.last = null;
      if (card && hadFocus) card.focus({ preventScroll: true });
    }
  }

  function applyFocus() {
    const key = st.focus.lib + '|' + st.focus.folder;
    const f = st.model && (st.model.folders || []).find((x) => fkey(x) === key);
    st.focus = null;
    if (!f) return;
    if (!ACTIVE_STATUSES.includes(f.status) && !st.open.has(key)) {
      st.open.add(key);
      st.quietOpen = true;
      draw();
    }
    const card = main.querySelector('.dt-card[data-key="' + CSS.escape(key) + '"]');
    if (!card) return;
    card.scrollIntoView({ block: 'center' });
    card.focus({ preventScroll: true });
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
  }

  /** Groups that still need a decision: flagged (confidence set; a fixed group keeps its raw signals but loses its
   *  confidence) or holding undated photos nothing covers (ask without confidence). A folder of undated photos
   *  without such a group gets one block for the whole folder. */
  function flaggedGroups(f) {
    if (f.rule) return [];
    const gs = (f.groups || []).filter((g) => !g.rule && !g.trusted && (g.confidence || g.ask));
    if (!gs.length && ['wrong', 'undated', 'check'].includes(f.status)) {
      return [{ camera: null, photos: f.photos, clock_photos: 0, signals: ['undated'], ask: 'date', synthetic: true }];
    }
    return gs;
  }

  /** How exactly the folder's dates are known now: the finest precision among its photos (a folder set to "iulie
   *  2010" prints as a month, never as the placeholder 15th). */
  function folderPrec(f) {
    const list = folderPhotos(f.lib, f.folder);
    if (!list.length) return 'day';
    let best = 'year';
    for (const ph of list) {
      const p = precOf(ph.taken, ph.date_source, ph.date_prec);
      if (p === 'day') return 'day';
      if (p === 'month') best = 'month';
    }
    return best;
  }

  /** The one group with camera times in a folder, for "Știu data unei poze" on a folder that has no flagged group. */
  function soleClockGroup(f) {
    const gs = (f.groups || []).filter((g) => g.clock_photos > 0 && !g.trusted);
    return gs.length === 1 ? gs[0] : null;
  }

  function acceptAll(items) {
    const box = el('div', 'dt-accept');
    const head = el('div', 'dt-accept-text');
    head.append(el('span', '', t('dates.accept_all_sub')));
    const eff = effectBox(ed, { getBody: () => ({ action: 'accept', items }), applyLabel: t('dates.accept_all', { n: items.length }),
      onApplied: () => { st.last = null; } });
    add(box, head, eff.el);
    eff.update();
    return box;
  }

  function samplesOf(f) {
    const ids = [];
    const groups = [...flaggedGroups(f), ...(f.groups || [])];
    for (const g of groups) for (const id of g.sample || []) if (!ids.includes(id) && E.photos.has(id)) ids.push(id);
    if (ids.length < 3) for (const ph of folderPhotos(f.lib, f.folder)) { if (ids.length >= 3) break; if (!ids.includes(ph.id)) ids.push(ph.id); }
    return ids.slice(0, 3);
  }

  function folderCard(f, quietCard) {
    const key = fkey(f);
    const card = el('section', 'dt-card st-' + f.status);
    card.dataset.key = key;
    card.tabIndex = -1;
    const head = el('div', 'dt-head');
    const thumbs = el('div', 'dt-thumbs');
    const list = folderPhotos(f.lib, f.folder).map((ph) => ph.id);
    for (const id of samplesOf(f)) {
      const b = el('button', 'dt-thumb');
      b.type = 'button';
      b.title = (E.photos.get(id) || {}).name || '';
      b.setAttribute('aria-label', b.title);
      b.append(thumbImg(id));
      b.addEventListener('click', () => { const i = list.indexOf(id); openLightbox(list.length ? list : [id], Math.max(0, i)); });
      thumbs.append(b);
    }
    const info = el('div', 'dt-info');
    const meta = [t('dates.photos_n', { n: f.photos || 0 }), f.now ? fmtRange(f.now, folderPrec(f)) : null].filter(Boolean).join(' · ');
    add(info, el('h3', 'dt-name', f.name), el('p', 'dt-meta', meta));
    add(head, thumbs, info, statusChip(f.status));
    card.append(head);
    const done = doneLines(f);
    if (done.length) card.append(doneBlock(f, done));
    const flagged = flaggedGroups(f);
    for (const g of flagged) card.append(groupBlock(f, g));
    if (quietCard && !flagged.length) {
      // a folder that is fine (or only dated from its name) opened by hand: date it, or shift its camera
      const sole = soleClockGroup(f);
      card.append(groupBlock(f, { camera: null, photos: f.photos, clock_photos: sole ? sole.clock_photos : 0, signals: [], ask: null, whole: true, anchorGroup: sole }));
    }
    return card;
  }

  function doneLines(f) {
    const say = (r) => r.kind === 'shift' ? t('dates.done_shift', { days: t('dates.days', { n: Math.abs(Math.round((r.seconds || 0) / 86400)) }) })
      : r.kind === 'set' ? t('dates.done_set', { date: fmtSpec(r.date) }) : t('dates.done_keep');
    const out = [];
    if (f.rule) out.push(say(f.rule));
    const many = (f.groups || []).length > 1;
    for (const g of f.groups || []) if (g.rule) out.push((many ? cameraText(g) + ': ' : '') + say(g.rule));
    if (f.overrides) out.push(t('dates.done_photos', { n: f.overrides }));
    return out;
  }

  function doneBlock(f, lines) {
    const key = fkey(f);
    const box = el('div', 'dt-done');
    const ul = el('ul', 'dt-done-list');
    for (const text of lines) { const li = el('li'); add(li, icon('check', 15), el('span', '', text)); ul.append(li); }
    box.append(ul);
    if (!st.reverting.has(key)) {
      const rev = btn(t('dates.revert'), { cls: 'btn ghost small', icon: 'restore', onClick: () => { st.reverting.add(key); draw(); } });
      box.append(rev);
      return box;
    }
    // going back is an apply like any other: the line says what returns, the box offers to move it back
    const eff = effectBox(ed, { getBody: () => ({ action: 'clear_folder', lib: f.lib, folder: f.folder }), applyLabel: t('dates.revert'),
      onApplied: () => { st.reverting.delete(key); st.last = key; } });
    const cancel = btn(t('common.cancel'), { cls: 'btn-link', onClick: () => { st.reverting.delete(key); draw(); } });
    add(box, eff.el, cancel);
    eff.update();
    return box;
  }

  function sentence(f, g) {
    const sig = g.signals || [];
    const camera = cameraText(g);
    const n = g.clock_photos || g.photos || 0;
    const from = fmtRange(g.raw);
    // `undated` = the group's undated photos nothing covers (server); older answers: what has no camera time
    const undated = typeof g.undated === 'number' ? g.undated : Math.max(0, (g.photos || 0) - (g.clock_photos || 0));
    if (!g.clock_photos || sig.includes('undated')) return t('dates.say.undated', { n: undated || g.photos || 0 });
    if (sig.includes('impossible')) return t('dates.say.impossible', { n, camera, from });
    if (sig.includes('reset')) return t('dates.say.reset', { n, camera, from });
    if (sig.includes('outlier')) {
      return g.ref ? t('dates.say.outlier', { n, camera, from, ref: fmtRange(g.ref, 'month') }) : t('dates.say.outlier_noref', { n, camera, from });
    }
    const folder = (f.hint && f.hint.from) || f.name;
    if (sig.includes('year')) return t('dates.say.year', { n, camera, from, folder });
    if (sig.includes('month')) return t('dates.say.month', { n, camera, from, folder });
    if (sig.includes('backwards')) return t('dates.say.backwards', { camera });
    // a group of which only some photos have no date (the server asks for a date without a signal)
    if (g.ask && undated > 0) return t('dates.say.undated', { n: undated });
    return '';
  }

  function firstChoice(g) {
    if (g.proposal) return 'use';
    if (g.ask === 'month') return 'month';
    if (!g.clock_photos || g.whole) return 'tag';
    return null;
  }

  /** The proposal as its radio says it: "Folosește data din numele folderului: iulie 2015". */
  function proposalLabel(p) {
    const date = p.kind === 'set' ? fmtSpec(p.date) : p.to ? fmtRange(p.to) : t('dates.days', { n: Math.abs(Math.round(p.seconds / 86400)) });
    return t(p.why === 'other_photos' ? 'dates.use_others' : 'dates.use_folder', { date });
  }

  /** The hint as a starting value for the date fields: its day, month or year. */
  function hintSpec(f) {
    const h = f.hint;
    if (!h || !h.start) return null;
    if (h.precision === 'day' || h.precision === 'days') return h.start.slice(0, 10);
    if (h.precision === 'month') return h.start.slice(0, 7);
    return h.start.slice(0, 4);
  }

  function groupBlock(f, g) {
    const key = gkey(f, g);
    // A folder that holds dated photos next to the undated ones: a date "for the whole folder" would also overwrite the
    // good ones. The "only the photos without a date" box is then offered, and ticked when this block is about the
    // undated photos (its sentence says "N poze nu au nicio dată").
    const undatedOpen = (f.groups || []).reduce((n, x) => n + (x.undated || 0), 0);
    const mixed = undatedOpen > 0 && undatedOpen < (f.photos || 0);
    const aboutUndated = !g.clock_photos || (g.signals || []).includes('undated');
    let ch = st.choices.get(key);
    if (!ch) { ch = { kind: firstChoice(g), month: null, anchor: null, date: null, time: null, spec: null, only: mixed && aboutUndated && !g.whole }; st.choices.set(key, ch); }
    const box = el('div', 'dt-group');
    const say = sentence(f, g);
    if (say) {
      const p = el('p', 'dt-say');
      add(p, icon(f.status === 'wrong' ? 'alert' : 'info', 17), el('span', '', say));
      box.append(p);
    }
    const sig = g.signals || [];
    const onlyBackwards = sig.length === 1 && sig[0] === 'backwards';
    const anchorGroup = g.whole ? g.anchorGroup : g.camera !== null && g.clock_photos > 0 ? g : null;
    const lib = f.lib, folder = f.folder;
    const year = f.hint && f.hint.start ? f.hint.start.slice(0, 4) : '';
    const options = [];
    if (!onlyBackwards) {
      if (g.proposal) options.push({ kind: 'use', label: proposalLabel(g.proposal) });
      else if (g.ask === 'month' && year) options.push({ kind: 'month', label: t('dates.ask_month'), sub: t('dates.ask_month_sub', { year }), body: monthChips });
      if (anchorGroup) options.push({ kind: 'anchor', label: t('dates.know_one'), sub: t('dates.know_one_sub'), body: anchorStep });
      options.push({ kind: 'tag', label: t('dates.tag_folder'), sub: t('dates.tag_folder_sub'), body: tagFields });
    }
    if (g.camera !== null && g.clock_photos > 0 && !g.whole) options.push({ kind: 'keep', label: t('dates.keep'), sub: t('dates.keep_sub') });
    if (!options.length) return box;

    const eff = effectBox(ed, {
      getBody: () => {
        switch (ch.kind) {
          case 'use': return { action: 'accept', items: [{ lib, folder, camera: g.camera }] };
          case 'month': return ch.month === null ? null : { action: 'set_rule', rule: { lib, folder, camera: g.camera, kind: 'set', date: ch.month ? year + '-' + ch.month : year, only: 'all' } };
          case 'anchor': return ch.anchor && ch.date ? { action: 'shift_rule', lib, folder, camera: anchorGroup.camera, anchor: ch.anchor, date: ch.date, time: ch.time || null } : null;
          case 'tag': return ch.date ? { action: 'set_rule', rule: { lib, folder, camera: null, kind: 'set', date: ch.date, only: ch.only ? 'undated' : 'all' } } : null;
          case 'keep': return { action: 'set_rule', rule: { lib, folder, camera: g.camera, kind: 'keep' } };
          default: return null;
        }
      },
      onApplied: () => { st.choices.delete(key); st.last = fkey(f); },
    });

    const fs = el('fieldset', 'dt-choices');
    fs.append(el('legend', 'dt-legend', t('dates.choose')));
    const name = 'dc-' + Math.random().toString(36).slice(2, 9);
    const rows = [];
    for (const o of options) {
      const wrap = el('div', 'dt-opt');
      const lbl = el('label', 'radio');
      const r = el('input');
      r.type = 'radio';
      r.name = name;
      r.value = o.kind;
      r.checked = ch.kind === o.kind;
      const txt = el('span', 'radio-text');
      add(txt, el('strong', '', o.label), o.sub ? el('span', '', o.sub) : null);
      add(lbl, r, txt);
      const host = el('div', 'dt-opt-body');
      add(wrap, lbl, host);
      r.addEventListener('change', () => { if (r.checked) { ch.kind = o.kind; fill(); eff.update(); } });
      rows.push({ o, wrap, host });
      fs.append(wrap);
    }
    function fill() {
      for (const { o, wrap, host } of rows) {
        const on = ch.kind === o.kind;
        wrap.classList.toggle('on', on);
        if (on && o.body && !host.firstChild) host.append(o.body());
        if (!on) host.textContent = '';
      }
    }
    fill();
    add(box, fs, eff.el);
    eff.update();
    return box;

    // ---- option bodies (closures over f, g, ch and eff)

    function monthChips() {
      const wrap = el('div', 'dt-months');
      const chips = el('div', 'chips');
      const names = monthNames();
      const all = [...names.map((n, k) => [String(k + 1).padStart(2, '0'), n]), ['', t('dates.month_unknown')]];
      for (const [v, label] of all) {
        const c = el('button', 'chip' + (v === '' ? ' dflt' : '') + (ch.month === v ? ' on' : ''), label);
        c.type = 'button';
        c.setAttribute('aria-pressed', ch.month === v ? 'true' : 'false');
        c.addEventListener('click', () => {
          ch.month = v;
          for (const x of chips.children) { const on = x === c; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on ? 'true' : 'false'); }
          eff.update();
        });
        chips.append(c);
      }
      wrap.append(chips);
      return wrap;
    }

    function tagFields() {
      const wrap = el('div', 'dt-tag');
      // start from what the folder name says; with no hint start empty (the dates these photos have now are what is
      // wrong, so offering them would only suggest the wrong answer), at year precision: what people know most often
      const init = ch.spec || hintSpec(f) || '';
      const fields = dateFields({ prec: init ? specPrec(init) : 'year', initial: init, onChange: () => {
        ch.date = fields.value();
        ch.spec = ch.date || ch.spec;
        eff.update();
      } });
      ch.date = fields.value();
      wrap.append(fields.el);
      if (mixed || (f.groups || []).some((x) => x.trusted)) {
        const lbl = el('label', 'check dt-only');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = ch.only;
        cb.addEventListener('change', () => { ch.only = cb.checked; eff.update(); });
        const txt = el('span', 'dt-move-text');
        add(txt, el('strong', '', t('dates.only_undated')), el('span', 'dt-move-hint', t('dates.only_undated_sub')));
        add(lbl, cb, txt);
        wrap.append(lbl);
      }
      return wrap;
    }

    function anchorStep() {
      const wrap = el('div', 'dt-anchor');
      const photos = folderPhotos(lib, folder, anchorGroup.camera).filter((ph) => ph.taken_raw);
      wrap.append(el('p', 'dt-pick', t('dates.pick_photo')));
      const strip = el('div', 'dt-strip');
      strip.setAttribute('role', 'group');
      strip.setAttribute('aria-label', t('dates.pick_photo'));
      const detail = el('div', 'dt-anchor-detail');
      for (const ph of photos) {
        const b = el('button', 'dt-strip-item' + (ch.anchor === ph.id ? ' on' : ''));
        b.type = 'button';
        b.dataset.id = ph.id;
        b.title = ph.name + ' · ' + clockParts(ph.taken_raw).date;
        b.setAttribute('aria-label', b.title);
        b.setAttribute('aria-pressed', ch.anchor === ph.id ? 'true' : 'false');
        b.append(thumbImg(ph.id));
        b.addEventListener('click', () => {
          if (ch.anchor === ph.id) return;
          ch.anchor = ph.id;
          for (const x of strip.children) { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on ? 'true' : 'false'); }
          drawDetail(true);
        });
        strip.append(b);
      }
      add(wrap, strip, detail);
      drawDetail(false);
      return wrap;

      function drawDetail(focusIt) {
        detail.textContent = '';
        const ph = ch.anchor && E.photos.get(ch.anchor);
        if (!ph) { ch.date = null; eff.update(); return; }
        const big = el('div', 'dt-big');
        const img = el('img', 'dt-big-img');
        img.alt = ph.name || '';
        img.decoding = 'async';
        img.src = fullUrl(E.id, ph.id);
        big.append(img);
        const side = el('div', 'dt-big-side');
        const raw = clockParts(ph.taken_raw);
        const says = el('p', 'dt-says');
        add(says, icon('calendar', 16), el('span', '', t('dates.camera_says', raw)));
        // start from what the folder name says (its year, month or day); the user completes the rest
        const fields = dateFields({ prec: 'day', lockPrec: true, initial: ch.date || hintSpec(f) || '', withTime: true, time: ch.time || '',
          onChange: () => { ch.date = fields.value(); ch.time = fields.time(); eff.update(); } });
        ch.date = fields.value();
        ch.time = fields.time();
        add(side, el('div', 'dt-big-name', ph.name || ''), says, el('div', 'field-label', t('dates.real_date')), fields.el);
        add(detail, big, side);
        eff.update();
        if (focusIt) { const s = side.querySelector('select:not([hidden])'); if (s) s.focus(); }
      }
    }
  }

  function quietList(list) {
    const det = el('details', 'dt-quiet');
    det.open = st.quietOpen;
    det.addEventListener('toggle', () => { st.quietOpen = det.open; });
    const sum = el('summary', '');
    add(sum, icon('check', 16), el('span', '', t('dates.ok_folders', { n: list.length })));
    det.append(sum);
    const ul = el('div', 'dt-quiet-list');
    for (const f of list) {
      const key = fkey(f);
      if (st.open.has(key)) { ul.append(folderCard(f, true)); continue; }
      const row = el('div', 'dt-quiet-row');
      const meta = [t('dates.photos_n', { n: f.photos || 0 }), f.now ? fmtRange(f.now, folderPrec(f)) : null].filter(Boolean).join(' · ');
      const txt = el('div', 'dt-quiet-text');
      add(txt, el('span', 'dt-quiet-name', f.name), el('span', 'dt-meta', meta));
      add(row, txt, statusChip(f.status),
        btn(t('dates.change'), { cls: 'btn ghost small', icon: 'pencil', onClick: () => { st.open.add(key); st.focus = { lib: f.lib, folder: f.folder }; draw(); } }));
      ul.append(row);
    }
    det.append(ul);
    return det;
  }

  const ctl = {
    refresh: load,
    show(f) { if (f) { st.focus = f; if (st.model) draw(); } },
    close: () => m.close(),
  };
  ed.datesPanel = ctl;
  load();
}

/**
 * "Schimbă data" for the photos selected in the drawer (spec 12.9): one date for all (set_photos, the shot order kept
 * through the rank seconds) or one shift for all, from the real date of the first selected photo (shift_photos).
 */
function openSelectionDates(ids) {
  if (!E || !ids.length) return;
  const ed = E;
  ids = ids.slice();
  const first = ed.photos.get(ids[0]) || { name: ids[0] };
  const st = { mode: 'same', touched: false };
  const body = el('div', 'dt-sel');
  const m = openModal({ title: t('dates.sel_title', { n: ids.length }), body, cls: 'dates-sel-modal' });
  const fieldsSame = dateFields({ prec: precOf(first.taken, first.date_source, first.date_prec), initial: first.taken || '', withTime: true,
    onChange: () => { st.touched = true; eff.update(); } });
  const fieldsShift = dateFields({ prec: 'day', lockPrec: true, initial: first.taken || '', withTime: true, time: realTimeOf(first),
    onChange: () => { st.touched = true; eff.update(); } });
  const eff = effectBox(ed, {
    external: true,
    getBody: () => {
      if (!st.touched) return null;
      const f = st.mode === 'same' ? fieldsSame : fieldsShift;
      const date = f.value();
      if (!date) return null;
      return st.mode === 'same'
        ? { action: 'set_photos', photos: ids, date, time: f.time() }
        : { action: 'shift_photos', photos: ids, anchor: ids[0], date, time: f.time() };
    },
    onApplied: () => {
      m.close();
      if (E !== ed) return;
      for (const id of ids) ed.sel.delete(id);
      renderDrawer();
    },
  });
  const fs = el('fieldset', 'dt-choices');
  const name = 'selmode-' + Math.random().toString(36).slice(2, 8);
  const modes = [['same', t('dates.mode_same'), t('dates.mode_same_sub')]];
  // one photo: "move them all by the same amount" is the same thing as giving it a date
  if (ids.length > 1) modes.push(['shift', t('dates.mode_shift'), t('dates.mode_shift_sub')]);
  const rows = [];
  for (const [v, label, sub] of modes) {
    const wrap = el('div', 'dt-opt');
    const lbl = el('label', 'radio');
    const r = el('input');
    r.type = 'radio';
    r.name = name;
    r.value = v;
    r.checked = st.mode === v;
    const txt = el('span', 'radio-text');
    add(txt, el('strong', '', label), el('span', '', sub));
    add(lbl, r, txt);
    const host = el('div', 'dt-opt-body');
    if (v === 'same') host.append(fieldsSame.el);
    else {
      const anchor = el('div', 'dt-sel-anchor');
      add(anchor, thumbImg(first.id || ids[0], 'dt-sel-thumb'),
        el('span', '', t('dates.anchor_now', { name: first.name || '', date: photoDateText(first, true) || t('drawer.no_date') })));
      add(host, anchor, el('div', 'field-label', t('dates.real_date')), fieldsShift.el);
    }
    add(wrap, lbl, host);
    r.addEventListener('change', () => { if (r.checked) { st.mode = v; sync(); eff.update(); } });
    rows.push({ v, wrap, host });
    fs.append(wrap);
  }
  function sync() { for (const x of rows) { x.wrap.classList.toggle('on', x.v === st.mode); x.host.hidden = x.v !== st.mode; } }
  sync();
  add(body, fs, eff.el);
  m.setActions([{ label: t('common.cancel'), kind: 'secondary', fn: () => m.close() }]);
  m.foot.querySelector('.modal-foot-right').append(eff.button);
  eff.update();
}

// ---------------------------------------------------------------- format dialog

async function openFormatDialog() {
  if (!E) return;
  const ed = E;
  try { await loadFormats(); }
  catch (err) { toast(errText(err), 'error'); return; }
  if (E !== ed) return;
  const cur = ed.project.format;
  // mode 'current': keep the slots, change only how many pages; mode 'new': a format from the picker
  const st = { mode: 'current', sides: cur.sides, rearrange: false, picker: null };
  const body = el('div', 'fmt-dialog');
  const m = openModal({
    title: t('fd.title'), body, wide: true, cls: 'format-modal',
    onClose: () => { if (st.picker) st.picker.dispose(); },
  });
  let apply = null;

  const curBox = el('div', 'fd-current');
  const capBox = el('div', 'fd-cap');
  const switchRow = el('div', 'fd-switch');
  const pickerHost = el('div', 'fd-picker');
  const rearr = el('label', 'check');
  const rcb = el('input');
  rcb.type = 'checkbox';
  add(rearr, rcb, el('span', '', t('fd.rearrange')));
  const rHint = el('p', 'field-hint', t('fd.rearrange_hint'));
  const warn = el('p', 'fd-warn');
  add(body, curBox, capBox, switchRow, pickerHost, rearr, rHint, warn);
  rcb.addEventListener('change', () => { st.rearrange = rcb.checked; refresh(); });

  function chosenFormat() {
    if (st.mode === 'new') return st.picker && st.picker.fmt;
    return cur;
  }

  function drawCurrent() {
    curBox.textContent = '';
    const d = el('div', 'fd-draw');
    d.append(formatDrawing(cur, 120, 110));
    const info = el('div', 'fd-info');
    add(info, el('div', 'fd-label', t('fd.current')), el('h3', 'fd-name', fmtName(cur)),
      el('p', 'fd-meta', formatKindLabel(cur) + ' · ' + slotSizesText(cur)),
      el('p', 'fd-meta', t('fmt.capacity', { n: capacityOf(cur) }) + ' · ' + (isScreen(cur) ? t('fmt.screens', { n: cur.sides }) : t('fmt.sides', { n: cur.sides }))));
    add(curBox, d, info);
  }

  function drawCap() {
    capBox.textContent = '';
    capBox.hidden = st.mode !== 'current';
    if (st.mode !== 'current') return;
    const n = cur.slots.length;
    const chips = el('div', 'chips');
    for (const c of (S.formats.capacities || CAPACITIES)) {
      const s = sidesFor(c, n);
      const chip = el('button', 'chip' + (s === st.sides ? ' on' : ''), nf(c));
      chip.type = 'button';
      chip.title = t('fmt.cap_title', { n: c, sides: s });
      chip.addEventListener('click', () => { st.sides = s; sidesIn.value = String(s); refresh(); });
      chips.append(chip);
    }
    const sidesIn = el('input', 'input num');
    sidesIn.type = 'number';
    sidesIn.min = '1';
    sidesIn.max = '500';
    sidesIn.step = '1';
    sidesIn.value = String(st.sides);
    sidesIn.setAttribute('aria-label', t('fd.sides'));
    sidesIn.addEventListener('input', () => {
      const v = parseInt(sidesIn.value, 10);
      st.sides = Number.isFinite(v) ? v : NaN;
      for (const ch of chips.children) ch.classList.remove('on');
      refresh(false);
    });
    const row = el('div', 'fd-cap-row');
    add(row, el('span', 'fd-cap-label', t('fd.photos')), chips, el('span', 'fd-or', t('fd.or')), sidesIn,
      el('span', 'unit', isScreen(cur) ? t('fd.screens_unit') : t('fd.sides_unit')));
    const total = Number.isFinite(st.sides) ? st.sides * n : 0;
    add(capBox, row, el('p', 'fd-meta', t('fd.cap_line', { n: total, sides: Number.isFinite(st.sides) ? st.sides : 0 })));
  }

  function drawSwitch() {
    switchRow.textContent = '';
    if (st.mode === 'current') {
      switchRow.append(btn(t('fd.other'), { cls: 'btn secondary', icon: 'layout', onClick: () => {
        st.mode = 'new';
        if (!st.picker) st.picker = newPickerState(cur);
        st.rearrange = !sameSlots(st.picker.fmt || cur, cur);
        rcb.checked = st.rearrange;
        pickerHost.textContent = '';
        pickerHost.append(formatPicker(st.picker, onPick, { compact: true }));
        refresh();
        requestAnimationFrame(() => pickerHost.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
      } }));
      switchRow.append(el('span', 'field-hint', t('fd.other_hint')));
    } else {
      switchRow.append(btn(t('fd.keep_current'), { cls: 'btn-link', onClick: () => {
        st.mode = 'current';
        pickerHost.textContent = '';
        st.rearrange = false;
        rcb.checked = false;
        refresh();
      } }));
    }
  }

  function onPick(ps) {
    // a format with other slots re-flows everything, so rearranging by date is the sensible default
    if (ps.fmt && !st.touchedRearrange) {
      st.rearrange = !sameSlots(ps.fmt, cur);
      rcb.checked = st.rearrange;
    }
    drawWarn();
    syncApply();
  }
  rcb.addEventListener('change', () => { st.touchedRearrange = true; });

  function drawWarn() {
    warn.textContent = '';
    const f = chosenFormat();
    if (!f) return;
    const sides = st.mode === 'new' ? f.sides : (Number.isFinite(st.sides) ? st.sides : 0);
    const capN = sides * f.slots.length;
    const placedN = (ed.project.stats && ed.project.stats.photos_placed) || 0;
    // same slots: the server keeps every page and cuts whole pages from the end (layout.refit), so what moves out
    // is what sits on those pages; other slots re-flow everything, so it is whatever exceeds the capacity
    const lost = sameSlots(f, cur)
      ? (ed.project.pages || []).slice(sides).reduce((n, pg) => n + pg.slots.reduce((k, c) => k + (c && c.photos ? c.photos.length : 0), 0), 0)
      : placedN - capN;
    if (lost > 0 && (!st.rearrange || placedN > capN)) {
      add(warn, icon('alert', 16), el('span', '', t('fd.warn_overflow', { n: st.rearrange ? placedN - capN : lost })));
    }
  }

  function syncApply() {
    if (!apply) return;
    if (st.mode === 'new') apply.disabled = !st.picker || !st.picker.fmt || st.picker.busy;
    else apply.disabled = !(Number.isInteger(st.sides) && st.sides >= 1 && st.sides <= 500) || st.sides === cur.sides;
  }

  function refresh(redrawCap = true) {
    drawCurrent();
    if (redrawCap) drawCap();
    drawSwitch();
    drawWarn();
    syncApply();
  }

  m.setActions([
    { label: t('common.cancel'), kind: 'secondary', fn: () => m.close() },
    { label: t('fd.apply'), kind: 'primary', icon: 'check', ref: (b) => { apply = b; }, fn: async (ctl, b) => {
      const fmt = st.mode === 'new' ? st.picker && st.picker.fmt : { ...cur, sides: st.sides };
      if (!fmt) return;
      setBusy(b, true);
      const ok = await mutate('format', { format: fmt, rearrange: !!st.rearrange });
      if (document.contains(b)) setBusy(b, false);
      if (ok) { m.close(); toast(t('fd.done'), 'ok', { label: t('ed.undo'), fn: doUndo }); }
      else syncApply();
    } },
  ]);
  refresh();
}

// ---------------------------------------------------------------- export dialog

async function openExportDialog() {
  if (!E) return;
  const ed = E;
  const p = ed.project;
  const st = { dest: ed.exportDir || null, timer: 0, saved: false };
  const body = el('div', 'export-dialog');
  const m = openModal({
    title: t('exp.title'), body, cls: 'export-modal',
    onClose: () => { clearTimeout(st.timer); if (st.running) resumeExportWatch(true); },
  });
  let status = null;
  try { status = await api('GET', '/api/projects/' + encodeURIComponent(ed.id) + '/export'); }
  catch (err) { console.warn('[albumist] export status', err); }
  if (status && status.state === 'running') running(status);
  else idle();

  function idle(errorKey) {
    st.running = false;
    m.setDismissable(true);
    body.textContent = '';
    const fmt = p.format;
    const intro = el('p', 'modal-text', isScreen(fmt)
      ? t('exp.intro_screen', { w: String(Math.round(fmt.page.w)), h: String(Math.round(fmt.page.h)) })
      : fmt.kind === 'photobook'
        ? t('exp.intro_photobook', { w: cm(fmt.page.w), h: cm(fmt.page.h), dpi: fmt.dpi || 300 })
        : t('exp.intro_pockets', { dpi: fmt.dpi || 300 }));
    body.append(intro);
    body.append(exportDestBlock(ed, {
      dest: () => st.dest || ed.project.export_dir || ed.project.export_default || null,
      onPicked: (path, saved) => { st.dest = path; st.saved = saved; idle(); },
      saved: st.saved,
    }));
    const s = p.stats || {};
    const notes = el('ul', 'exp-notes');
    if (s.low_res) { const li = el('li', 'warn'); add(li, icon('alert', 16), el('span', '', t('exp.note_lowres', { n: s.low_res }))); notes.append(li); }
    if (s.cropped_heavy) { const li = el('li', 'warn'); add(li, icon('alert', 16), el('span', '', t('exp.note_crop', { n: s.cropped_heavy }))); notes.append(li); }
    if (s.unplaced) { const li = el('li'); add(li, icon('info', 16), el('span', '', t('exp.note_unplaced', { n: s.unplaced }))); notes.append(li); }
    { const li = el('li'); add(li, icon('shield', 16), el('span', '', t('exp.note_safe'))); notes.append(li); }
    body.append(notes);
    if (errorKey) {
      const e = el('p', 'summary-error');
      add(e, icon('alert', 16), el('span', '', t('exp.error') + ' ' + errText(errorKey)));
      body.append(e);
    }
    m.setActions([
      { label: t('common.cancel'), kind: 'secondary', fn: () => m.close() },
      { label: t('exp.start'), kind: 'primary', icon: 'export', disabled: !s.filled, fn: start },
    ]);
  }

  async function start(ctl, b) {
    setBusy(b, true);
    try {
      await api('POST', '/api/projects/' + encodeURIComponent(ed.id) + '/export', { dest: st.dest || null });
      running({ state: 'running', done: 0, total: 0 });
    } catch (err) {
      setBusy(b, false);
      idle(err.key);
    }
  }

  function running(s) {
    st.running = true;
    body.textContent = '';
    const bar = progressBar(s.total ? s.done / s.total : null);
    bar.classList.add('big');
    const line = el('p', 'exp-progress', s.total ? t('exp.progress', { done: nf(s.done), total: nf(s.total) }) : t('exp.preparing'));
    add(body, el('p', 'modal-text', t('exp.running')), bar, line, el('p', 'field-hint', t('exp.can_close')));
    m.setActions([{ label: t('exp.hide'), kind: 'secondary', fn: () => m.close() }]);
    clearTimeout(st.timer);
    const tick = async () => {
      let r;
      try { r = await api('GET', '/api/projects/' + encodeURIComponent(ed.id) + '/export'); }
      catch (err) { st.timer = setTimeout(tick, EXPORT_POLL_MS * 4); return; }
      if (!document.contains(body)) return;
      if (r.state === 'running') {
        setProgress(bar, r.total ? r.done / r.total : null);
        line.textContent = r.total ? t('exp.progress', { done: nf(r.done), total: nf(r.total) }) : t('exp.preparing');
        st.timer = setTimeout(tick, EXPORT_POLL_MS);
      } else if (r.state === 'done' && r.result) {
        st.running = false;
        done(r.result);
      } else {
        st.running = false;
        idle(r.error || 'export_failed');
      }
    };
    st.timer = setTimeout(tick, EXPORT_POLL_MS);
  }

  function done(res) {
    body.textContent = '';
    const ok = el('div', 'done-icon');
    ok.append(icon('check', 30));
    add(body, ok, el('h3', 'exp-done-title', t('exp.done', { n: res.files || 0 })));
    const path = el('div', 'dest-path done', res.dir || '');
    path.title = res.dir || '';
    body.append(path);
    const low = res.low_res || [];
    // page/slot in the export result are the 1-based numbers of the file names (render.py). A screen album reports
    // {factor} (source pixels per screen pixel, e.g. 0.52) instead of a print dpi.
    if (low.length) body.append(issueList(t('exp.lowres_head', { n: low.length }), low.map((x) =>
      Number.isFinite(x.factor)
        ? t('exp.lowres_item_screen', { page: x.page, slot: x.slot, name: x.name || '', pct: Math.round(x.factor * 100) })
        : t('exp.lowres_item', { page: x.page, slot: x.slot, name: x.name || '', dpi: Math.round(x.dpi || 0) })), 'warn'));
    const skipped = res.skipped || [];
    if (skipped.length) body.append(issueList(t('exp.skipped_head', { n: skipped.length }), skipped.map((x) =>
      typeof x === 'string' ? x : t('exp.skipped_item', { page: x.page, slot: x.slot, name: x.name || '' })), 'muted'));
    m.setActions([
      { label: t('common.close'), kind: 'secondary', fn: () => m.close() },
      { label: t('exp.open'), kind: 'primary', icon: 'folder', fn: () => reveal('export') },
    ]);
  }
}

/**
 * Remember an export folder for this album (spec 11.4). Resolves to true when the server stored it, false when it
 * could not (then the folder is still used for this session, and the export saves it when it starts).
 */
async function saveExportDir(ed, path, retry = true) {
  ed.exportDir = path;
  try {
    const view = await api('POST', '/api/projects/' + encodeURIComponent(ed.id) + '/export-dir', { version: ed.project.version, export_dir: path });
    if (E === ed && view && view.id) applyProject(view);
    return true;
  } catch (err) {
    if (err.status === 404 || err.status === 405) return false;   // no such endpoint on this server: keep it local
    if (isStale(err) && retry) { await reloadProject(); return saveExportDir(ed, path, false); }
    ed.exportDir = null;
    throw err;
  }
}

/** Where the files go: the full path, "Alege alt folder…" (native dialog, text fallback), and the no-overwrite note. */
function exportDestBlock(ed, { dest, onPicked, saved = false, label = null }) {
  const box = el('div', 'dest');
  box.append(el('div', 'field-label', label || t('exp.dest')));
  const row = el('div', 'dest-row');
  const ic = el('div', 'folder-icon small');
  ic.append(icon('folder', 20));
  const where = dest();
  const path = el('div', 'dest-path full', where || t('exp.default_dir', { name: ed.project.name }));
  path.title = path.textContent;
  const change = btn(t('exp.change'), { cls: 'btn secondary small', icon: 'folder' });
  const err = el('p', 'field-error');
  err.hidden = true;
  change.addEventListener('click', async () => {
    setBusy(change, true);
    const r = await pickPath('export', { project: ed.id, initial: where || '' });
    if (!r) { if (document.contains(change)) setBusy(change, false); return; }
    try {
      const ok = await saveExportDir(ed, r.path);
      onPicked(r.path, ok);
    } catch (e) {
      if (!document.contains(change)) return;
      setBusy(change, false);
      err.textContent = errText(e);
      err.hidden = false;
    }
  });
  add(row, ic, path);
  const acts = el('div', 'dest-actions');
  add(acts, change);
  add(box, row, acts, err);
  const note = el('p', 'field-hint dest-note');
  note.textContent = t('exp.dest_note', { name: ed.project.name });
  box.append(note);
  if (saved) {
    const ok = el('p', 'dest-saved');
    add(ok, icon('check', 14), el('span', '', t('exp.dest_saved')));
    box.append(ok);
  }
  return box;
}

function issueList(title, items, tone) {
  const box = el('details', 'issues ' + tone);
  box.open = items.length <= 6;
  box.append(el('summary', '', title));
  const ul = el('ul', 'issue-list');
  for (const it of items.slice(0, 60)) ul.append(el('li', '', it));
  if (items.length > 60) ul.append(el('li', 'more', t('exp.and_more', { n: items.length - 60 })));
  box.append(ul);
  return box;
}

/** While an export runs with its dialog closed, poll quietly and announce the result. */
async function resumeExportWatch(already = false) {
  if (!E) return;
  const ed = E;
  clearTimeout(ed.exportTimer);
  const tick = async () => {
    if (E !== ed) return;
    let r;
    try { r = await api('GET', '/api/projects/' + encodeURIComponent(ed.id) + '/export'); }
    catch (err) { ed.exportTimer = setTimeout(tick, EXPORT_POLL_MS * 6); return; }
    if (E !== ed) return;
    const busyNow = r && r.state === 'running';
    ed.top && ed.top.exp.classList.toggle('working', busyNow);
    if (busyNow) { ed.exportTimer = setTimeout(tick, EXPORT_POLL_MS * 2); return; }
    if (!already) return;
    if (layers.length) return;
    if (r && r.state === 'done' && r.result) toast(t('exp.done', { n: r.result.files || 0 }), 'ok', { label: t('exp.open'), fn: () => reveal('export') });
    else if (r && r.state === 'error') toast(t('exp.error') + ' ' + errText(r.error || 'export_failed'), 'error');
  };
  if (already) ed.exportTimer = setTimeout(tick, EXPORT_POLL_MS);
  else tick();
}

// ---------------------------------------------------------------- album settings (spec 11.4)
//
// Rename, the photo folders (add with "by date" / "leave aside", remove with a count and undo, rescan), the format
// and the default export folder. The panel re-renders itself whenever the project view changes (scan progress,
// undo), so the counts it shows are always the server's.

function openSettings(opts = {}) {
  if (!E || E.settings) { if (E && E.settings && opts.addFolder) E.settings.addFolder(); return; }
  const ed = E;
  const st = { pending: null, pendingErr: '', place: 'by_date', adding: false };
  const body = el('div', 'settings');
  const m = openModal({
    title: t('set.title'), body, wide: true, cls: 'settings-modal',
    onClose: () => { if (ed.settings === ctl) ed.settings = null; },
  });
  m.setActions([{ label: t('common.close'), kind: 'secondary', fn: () => m.close() }]);
  const nameSec = el('section', 'set-sec');
  const foldersSec = el('section', 'set-sec');
  const formatSec = el('section', 'set-sec');
  const exportSec = el('section', 'set-sec');
  add(body, nameSec, foldersSec, formatSec, exportSec);

  function head(sec, title, sub) {
    const h = el('div', 'set-head');
    add(h, el('h3', 'set-title', title), sub ? el('p', 'set-sub', sub) : null);
    sec.append(h);
  }

  function drawName() {
    nameSec.textContent = '';
    head(nameSec, t('set.name'));
    const row = el('div', 'set-name-row');
    const input = el('input', 'input');
    input.type = 'text';
    input.maxLength = 120;
    input.value = ed.project.name;
    input.setAttribute('aria-label', t('set.name'));
    const save = btn(t('set.save_name'), { cls: 'btn secondary', disabled: true });
    const commit = async () => {
      const v = input.value.trim();
      if (!v || v === ed.project.name) return;
      setBusy(save, true);
      const ok = await mutate('rename', { name: v });
      if (ok) toast(t('set.renamed'), 'ok');
      if (document.contains(save)) setBusy(save, false);
    };
    input.addEventListener('input', () => { save.disabled = !input.value.trim() || input.value.trim() === ed.project.name; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } });
    save.addEventListener('click', commit);
    add(row, input, save);
    nameSec.append(row);
  }

  function drawFolders() {
    foldersSec.textContent = '';
    const libs = libsOf(ed.project);
    const scanning = scanRunning();
    const missing = new Set(missingKeys());
    head(foldersSec, libs.length > 1 ? t('set.folders_n', { n: libs.length }) : t('set.folders'), t('set.folders_sub'));
    const list = el('div', 'folder-list');
    for (const lib of libs) {
      const actions = [
        btn('', { icon: 'folder', cls: 'icon-btn small', title: t('set.reveal_folder'), onClick: () => reveal('library', lib.key) }),
      ];
      const removeBtn = btn(t('set.remove_folder'), { cls: 'btn ghost small', icon: 'trash', disabled: scanning || libs.length < 2,
        title: libs.length < 2 ? t('set.remove_last') : t('set.remove_folder_title') });
      removeBtn.addEventListener('click', () => removeFolder(lib));
      actions.push(removeBtn);
      // a folder whose photos are still being read shows that, not "no photos here"
      const reading = scanning && !lib.photos;
      const unreachable = !scanning && missing.has(lib.key);
      list.append(folderRow({ ...lib, count: typeof lib.photos === 'number' ? lib.photos : null, countKey: 'set.count',
        note: reading ? t('set.reading') : '', warn: unreachable ? t('set.unreachable', { n: lib.photos || 0 }) : '' }, { actions }));
    }
    foldersSec.append(list);
    if (st.pending) foldersSec.append(pendingCard());
    const acts = el('div', 'set-actions');
    const addBtn = btn(t('set.add_folder'), { cls: 'btn secondary', icon: 'folderPlus', disabled: scanning || !!st.pending, onClick: (e) => addFolder(e.currentTarget) });
    const cloudBtn = btn(t('cloud.open'), { cls: 'btn secondary', icon: 'cloud', disabled: scanning || !!st.pending, onClick: (e) => openCloudForAlbum(e.currentTarget) });
    const rescan = btn(libs.length > 1 ? t('ed.rescan_all') : t('ed.rescan'), { cls: 'btn ghost', icon: 'refresh', disabled: scanning, onClick: () => doRescan(true) });
    add(acts, addBtn, cloudBtn, rescan);
    if (scanning) {
      const s = el('span', 'set-scanning');
      add(s, spinner('inline'), el('span', '', bannerText(ed.project.scan || {})));
      acts.append(s);
    }
    foldersSec.append(acts);
  }

  /** The folder picked but not added yet: where its photos go, then "Adaugă". */
  function pendingCard() {
    const card = el('div', 'pending-folder');
    card.append(folderRow({ path: st.pending.path, count: st.pending.count, error: st.pendingErr }));
    const q = el('fieldset', 'place-choice');
    q.append(el('legend', '', t('set.place_q')));
    for (const v of ['by_date', 'unplaced']) {
      const lbl = el('label', 'radio');
      const r = el('input');
      r.type = 'radio';
      r.name = 'place-new';
      r.value = v;
      r.checked = st.place === v;
      r.addEventListener('change', () => { if (r.checked) st.place = v; });
      const txt = el('span', 'radio-text');
      add(txt, el('strong', '', t('set.place_' + v)), el('span', '', t('set.place_' + v + '_sub')));
      add(lbl, r, txt);
      q.append(lbl);
    }
    const acts = el('div', 'set-actions');
    const ok = btn(t('set.add_ok'), { cls: 'btn primary', icon: 'check', disabled: st.adding });
    ok.addEventListener('click', async () => {
      st.adding = true;
      st.pendingErr = '';
      setBusy(ok, true);
      const done = await mutate('folders', { add: st.pending.path, place: st.place }, {
        onError: (err) => { st.pendingErr = errText(err); },
      });
      st.adding = false;
      if (done) {
        toast(t('set.added', { name: basename(st.pending.path) }), 'ok');
        st.pending = null;
      }
      drawFolders();
    });
    add(acts, btn(t('common.cancel'), { cls: 'btn ghost', onClick: () => { st.pending = null; st.pendingErr = ''; drawFolders(); } }), ok);
    add(card, q, acts);
    return card;
  }

  async function addFolder(trigger) {
    if (st.pending || scanRunning()) return;
    setBusy(trigger, true);
    const r = await pickPath('folder');
    if (trigger && document.contains(trigger)) setBusy(trigger, false);
    if (!r || ed.settings !== ctl) return;
    const clash = folderClash(r.path, libsOf(ed.project).map((l) => l.path));
    st.pending = { path: r.path, count: r.count };
    st.pendingErr = clash ? t(clash === 'same' ? 'set.folder_dup' : 'err.folder_overlaps') : '';
    drawFolders();
    requestAnimationFrame(() => { const c = body.querySelector('.pending-folder'); if (c) c.scrollIntoView({ block: 'nearest' }); });
  }

  async function removeFolder(lib) {
    // in_album: the folder's photos on a page or unplaced, i.e. what leaves the album with it (server view)
    const n = typeof lib.in_album === 'number' ? lib.in_album : typeof lib.photos === 'number' ? lib.photos
      : [...ed.photos.values()].filter((ph) => (ph.lib || '') === lib.key && !ph.dup_of).length;
    const name = lib.name || basename(lib.path);
    const ok = await confirmBox({
      title: t('set.remove_title', { name }), text: t('set.remove_text', { n, name }), ok: t('set.remove_ok'), danger: true,
    });
    if (!ok) return;
    const done = await mutate('folders', { remove: lib.key });
    if (done) toast(t('set.removed', { n, name }), 'info', { label: t('ed.undo'), fn: doUndo });
  }

  function drawFormat() {
    formatSec.textContent = '';
    head(formatSec, t('set.format'));
    const fmt = ed.project.format;
    const row = el('div', 'set-format');
    const d = el('div', 'fd-draw small');
    d.append(formatDrawing(fmt, 80, 70));
    const info = el('div', 'fd-info');
    add(info, el('div', 'fd-name', fmtName(fmt)),
      el('p', 'fd-meta', formatKindLabel(fmt) + ' · ' + t('fmt.capacity', { n: capacityOf(fmt) }) + ' · ' + (isScreen(fmt) ? t('fmt.screens', { n: fmt.sides }) : t('fmt.sides', { n: fmt.sides }))));
    add(row, d, info, btn(t('set.change_format'), { cls: 'btn secondary', icon: 'layout', disabled: scanRunning(), onClick: openFormatDialog }));
    formatSec.append(row);
  }

  function drawExport() {
    exportSec.textContent = '';
    head(exportSec, t('set.export'), t('set.export_sub'));
    exportSec.append(exportDestBlock(ed, {
      dest: () => ed.exportDir || ed.project.export_dir || ed.project.export_default || null,
      onPicked: (path, saved) => { st.exportSaved = saved; drawExport(); },
      saved: !!st.exportSaved,
      label: t('set.export_label'),
    }));
  }

  const ctl = {
    refresh() {
      if (!document.contains(body)) return;
      const scroll = m.body.scrollTop;   // the sections are rebuilt; keep the reader where they were
      drawFolders();
      drawFormat();
      drawExport();
      m.body.scrollTop = scroll;
    },
    addFolder() { const b = body.querySelector('.set-actions .btn.secondary'); addFolder(b); },
  };
  ed.settings = ctl;
  drawName();
  ctl.refresh();
  if (opts.addFolder) requestAnimationFrame(() => ctl.addFolder());
}

// ---------------------------------------------------------------- add from cloud (spec 13.5)
//
// The dialog lives in cloud.js (loaded on first use, like the slideshow). It draws itself in a host of its own over
// the page and resolves with {added} once an import finished, else null. While it is open it counts as a layer, so
// the native menus' editor commands are ignored, and a view change closes it.

let cloudLayer = null;

/**
 * Open the "Add from cloud" dialog. opts: project() -> the album view to import into (null in the wizard),
 * reloadProject() -> the fresh view, ensureProject() (wizard only) -> {id, version} of the album to import into.
 */
async function openCloud(opts, trigger = null) {
  if (cloudLayer) return null;
  if (trigger) setBusy(trigger, true);
  let mod;
  try {
    mod = await import('./cloud.js');
  } catch (err) {
    console.error('[albumist] cloud module', err);
    mod = null;
  }
  if (trigger && document.contains(trigger)) setBusy(trigger, false);
  if (!mod || typeof mod.mountCloudDialog !== 'function') {
    toast(t('err.cloud_failed'), 'error');
    return null;
  }
  if (cloudLayer) return null;
  closeMenus();
  return new Promise((resolve) => {
    const host = el('div', 'cl-host');
    document.body.append(host);
    let teardown = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      popLayer(layer);
      if (cloudLayer === layer) cloudLayer = null;
      try { if (typeof teardown === 'function') teardown(); } catch (e) { console.error('[albumist] cloud teardown', e); }
      host.remove();
      resolve(result || null);
    };
    // the dialog handles its own keys and Escape (it listens on window first); a view change force-closes it
    const layer = { close: () => {}, forceClose: () => finish(null) };
    const ctx = {
      api: (method, path, body) => api(method, path, body),
      get project() { return opts.project ? opts.project() : null; },
      reloadProject: () => (opts.reloadProject ? opts.reloadProject() : Promise.resolve(null)),
      t, getLang, hasKey,
      toast: (message, kind = 'info') => toast(message, kind),
      pickFolder: async () => { const r = await pickPath('folder'); return r ? r.path : null; },
      onClose: (result) => finish(result),
    };
    if (opts.ensureProject) ctx.ensureProject = opts.ensureProject;
    pushLayer(layer);
    cloudLayer = layer;
    try {
      teardown = mod.mountCloudDialog(host, ctx);
    } catch (err) {
      console.error('[albumist] mountCloudDialog', err);
      finish(null);
      toast(t('err.cloud_failed'), 'error');
    }
  });
}

/** Editor: the album's menu and the settings' folder list. The import adds one folder, as "Add a folder" does. */
async function openCloudForAlbum(trigger = null) {
  if (!E || !E.project || scanRunning()) return;
  const ed = E;
  const result = await openCloud({
    project: () => ed.project,
    reloadProject: async () => { if (E === ed) await reloadProject(true); return ed.project; },
  }, trigger);
  if (E !== ed || !result) return;
  await reloadProject(true);
  if (E === ed && !E.datesPanel && datesCount(E.project)) {
    toast(datesNotice(E.project), 'info', { label: t('dates.review'), fn: () => openDatesPanel() });
  }
}

// ---------------------------------------------------------------- slideshow / video (spec 11.5)
//
// The video UI lives in slideshow.js (another module, loaded on first use). It gets a full-window host and the
// ctx below; the editor stays in the DOM, hidden, and comes back as it was when the slideshow closes.

async function openSlideshow(trigger) {
  if (!E || E.slideshow) return;
  const ed = E;
  setBusy(trigger, true);
  let mod;
  try {
    mod = await import('./slideshow.js');
  } catch (err) {
    console.error('[albumist] slideshow module', err);
    if (document.contains(trigger)) setBusy(trigger, false);
    toast(t('ed.video_unavailable'), 'error');
    return;
  }
  if (document.contains(trigger)) setBusy(trigger, false);
  if (E !== ed || ed.slideshow || typeof mod.mountSlideshow !== 'function') {
    if (typeof mod.mountSlideshow !== 'function') toast(t('ed.video_unavailable'), 'error');
    return;
  }
  closeMenus();
  const host = el('div', 'slideshow-host');
  const ss = { host, teardown: null, closed: false, close: null };
  ss.close = (fromEditorTeardown = false) => {
    if (ss.closed) return;
    ss.closed = true;
    try { if (typeof ss.teardown === 'function') ss.teardown(); } catch (e) { console.error('[albumist] slideshow teardown', e); }
    host.remove();
    document.body.classList.remove('slideshow-open');
    if (ed.slideshow === ss) ed.slideshow = null;
    if (fromEditorTeardown || E !== ed) return;
    ed.rootEl.hidden = false;
    if (ed.needsRerender) { ed.needsRerender = false; renderEditor(true); }
    // the slideshow saves its settings as album edits (version bump, undo): pick those up
    reloadProject().then(() => { if (E === ed && ed.top && document.contains(ed.top.video)) ed.top.video.focus(); });
  };
  const ctx = {
    api: (method, path, body) => api(method, path, body),
    get project() { return ed.project; },
    reloadProject: async () => { await reloadProject(); return ed.project; },
    t, getLang,
    thumbUrl: (photoId) => thumbUrl(ed.id, photoId),
    fullUrl: (photoId) => fullUrl(ed.id, photoId),
    toast: (message, kind = 'info') => toast(message, kind),
    pickSaveFile: async (suggestedName) => {
      const r = await pickPath('save', { suggested: suggestedName || ((ed.project.name || 'Album') + '.mp4'), project: ed.id });
      return r ? r.path : null;
    },
    pickFolder: async () => { const r = await pickPath('folder'); return r ? r.path : null; },
    onClose: () => ss.close(),
  };
  ed.slideshow = ss;
  if (ed.drawerOpen) clearTarget(true);
  ed.rootEl.hidden = true;
  document.body.classList.add('slideshow-open');
  ROOT.append(host);
  try {
    ss.teardown = mod.mountSlideshow(host, ctx);
  } catch (err) {
    console.error('[albumist] mountSlideshow', err);
    ss.close();
    toast(t('ed.video_unavailable'), 'error');
  }
}

// ---------------------------------------------------------------- desktop shell commands

// The desktop window's native menus (__main__.py / shell*.py) call window.albumistCommand(name) through
// pywebview's evaluate_js. Each command does what the matching button or shortcut does; one that makes no sense on
// the screen shown (Undo on the home screen, Export behind an open dialog, zoom in the video studio) is ignored.
// Returns true when the command ran, false when it was ignored.

let aboutOpen = false;

function openAbout() {
  if (aboutOpen) return;
  aboutOpen = true;
  const body = el('div', 'about');
  const head = el('div', 'about-head');
  const version = (S.app && S.app.version) || '';
  add(head, logo(44), add(el('div', 'about-id'), el('div', 'about-name', 'Albumist'),
    version ? el('div', 'about-version', t('about.version', { v: version })) : null));
  add(body, head,
    el('p', 'about-private', t('about.private')),
    el('p', 'about-licences', t('about.licences')));
  const m = openModal({ title: t('about.title'), body, cls: 'about-modal', onClose: () => { aboutOpen = false; } });
  m.setActions([{ label: t('common.close'), kind: 'primary', fn: () => m.close() }]);
}

/** A native-menu Undo/Redo while typing in a text field undoes the typing, as it would in any other app. */
function editingText() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.isContentEditable || a.tagName === 'TEXTAREA') return true;
  return a.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'submit', 'file', 'color'].includes(a.type);
}

/** The editor's own commands run only on the editor itself: no dialog over it and the video studio closed. */
function editorReady() {
  return current.name === 'editor' && !!E && !!E.project && !!E.top && !E.slideshow && !layers.length;
}

async function relabelSlideshow(ed) {
  // the studio draws its labels once: reopen it in the new language (its teardown keeps the last change)
  if (!ed.slideshow) return;
  ed.slideshow.close();
  await reloadProject().catch(() => {});
  if (E === ed && !ed.slideshow && ed.top && !layers.length) openSlideshow(ed.top.video);
}

const SHELL_COMMANDS = {
  'home': () => {
    if (current.name === 'home' && !layers.length) return false;
    go('#/');
    return true;
  },
  'new-album': () => {
    if (current.name === 'wizard') return false;
    go('#/new');
    return true;
  },
  'about': () => { if (aboutOpen) return false; openAbout(); return true; },
  'lang-ro': () => setLangCommand('ro'),
  'lang-en': () => setLangCommand('en'),
  'undo': () => {
    if (editingText()) return document.execCommand('undo');
    if (!editorReady() || !E.project.can_undo) return false;
    doUndo();
    return true;
  },
  'redo': () => {
    if (editingText()) return document.execCommand('redo');
    if (!editorReady() || !E.project.can_redo) return false;
    doRedo();
    return true;
  },
  'album-settings': () => { if (!editorReady()) return false; openSettings(); return true; },
  'export': () => {
    if (!editorReady() || E.top.exp.disabled) return false;
    openExportDialog();
    return true;
  },
  'video': () => { if (!editorReady()) return false; openSlideshow(E.top.video); return true; },
  'add-photos': () => {
    if (!editorReady()) return false;
    if (!E.drawerOpen) openDrawer();
    return true;
  },
  'zoom-in': () => { if (!editorReady()) return false; setZoom(Math.round(E.zoom * 100) + ZOOM_STEP); return true; },
  'zoom-out': () => { if (!editorReady()) return false; setZoom(Math.round(E.zoom * 100) - ZOOM_STEP); return true; },
  'zoom-reset': () => { if (!editorReady()) return false; setZoom(100); return true; },
};

function setLangCommand(l) {
  if (l === getLang()) return false;
  const ed = current.name === 'editor' && E && E.slideshow ? E : null;
  changeLang(l).then(() => { if (ed && E === ed && getLang() === l) relabelSlideshow(ed); });
  return true;
}

window.albumistCommand = (name) => {
  const run = Object.prototype.hasOwnProperty.call(SHELL_COMMANDS, name) ? SHELL_COMMANDS[name] : null;
  if (!run) {
    console.warn('[albumist] unknown shell command', name);
    return false;
  }
  closeMenus();
  try { return !!run(); }
  catch (err) {
    console.error('[albumist] shell command', name, err);
    return false;
  }
};

// ---------------------------------------------------------------- boot

async function boot() {
  try {
    const st = await api('GET', '/api/state');
    S.app = st;
    setLang(st.lang === 'en' ? 'en' : 'ro');
  } catch (err) {
    console.warn('[albumist] state', err);
  }
  document.documentElement.lang = getLang();
  document.title = t('app.title');
  window.addEventListener('hashchange', route);
  route();
}

boot();
