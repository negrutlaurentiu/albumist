// Album formats: the hand port of the desktop's app/albumist/formats.py (presets, capacity, validation, custom and
// standard formats). The data (presets, standard sizes, page templates as exact fractions, limits) is never copied
// by hand: load(json) takes data/formats.json, which tools/gen_mobile_data.py writes from formats.py, and every other
// function reads it from there. tests/parity/run.mjs replays tests/golden/formats.json (Python's own results).
//
// Same names as formats.py, camelCased, with option bags for the two long signatures:
//   custom({kind, pageW, pageH, rows, cols, slotW, slotH, margin, gap, sides, allowTwo?, dpi?, bleed?})
//   fromStandard({kind, sizeId, orientation, template, margin, gap, capacity, allowTwo?, dpi?, bleed?})
// null means Python's None (use the default); a key left out (undefined) means the same. Errors: a ValueError whose
// message is Python's exactly ("<field>: <reason>"); an unknown preset or size id throws a KeyError.
//
// Python semantics kept on purpose: the format ids hash json.dumps of Python floats ("std-" / "custom-" + 8 hex),
// lengths in mm are floats and in px whole numbers, `{v:g}` in messages, and an id that ends in one "\n" passes the
// id pattern (Python's `$` matches before a final newline).

import { PyFloat, pyFloat, pyFloatRepr, pyFloorDiv, pyFloorHalf, pyFormatG, pyJsonDumps, pyRound, pySlice,
  pySorted, pyStrip, digitValue } from './pyrt.js';
import { sha1Hex } from './sha1.js';

/** formats.py's ValueError: the message is "<field>: <reason>", as the desktop raises it. */
export class ValueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValueError';
  }
}

/** Python's KeyError: an unknown preset or standard size id. */
export class KeyError extends Error {
  constructor(key) {
    super(`'${key}'`);
    this.name = 'KeyError';
    this.key = key;
  }
}

// ---------------------------------------------------------------- the loaded data

let S = null; // everything load() derives from formats.json

/**
 * Takes data/formats.json (the object JSON.parse returns) and makes every other function use it. Throws when a key
 * the port needs is missing, so a stale or truncated file fails at start-up, not in the middle of an edit.
 */
export function load(json) {
  if (!isDict(json)) throw new TypeError('formats.json: must be an object');
  for (const key of ['presets', 'standard_sizes', 'template_defs', 'limits', 'default_spacing', 'default_capacity',
    'kind_names', 'orient_words', 'layout']) {
    if (!(key in json)) throw new TypeError(`formats.json: missing "${key}"`);
  }
  const L = json.limits;
  for (const key of ['kinds', 'units', 'first_sides', 'orientations', 'slot_orients', 'by_unit', 'fields',
    'standard_fields', 'id_pattern', 'control_pattern', 'max_slots', 'min_sides', 'max_sides', 'dpi_min', 'dpi_max',
    'bleed_min', 'bleed_max', 'name_max', 'eps']) {
    if (!(key in L)) throw new TypeError(`formats.json: missing "limits.${key}"`);
  }
  const templates = new Map();
  for (const [id, t] of Object.entries(json.template_defs)) {
    const rects = (list) => list.map((rect) => rect.map(([n, d]) => frac(n, d)));
    templates.set(id, { name: t.name, portrait: rects(t.portrait), landscape: rects(t.landscape) });
  }
  S = {
    json,
    L,
    presets: new Map(json.presets.map((p) => [p.id, clone(p)])),
    sizes: new Map(json.standard_sizes.map((s) => [s.id, clone(s)])),
    templates,
    idRe: new RegExp(L.id_pattern),
    ctrlRe: new RegExp(L.control_pattern, 'g'),
  };
}

/** The loaded formats.json (the layout, render, video and dates constants live in it too). */
export function data() {
  return need().json;
}

function need() {
  if (!S) throw new Error('formats.js: load(data/formats.json) has not run');
  return S;
}

// ---------------------------------------------------------------- Python helpers

function isDict(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** A key a dict has: a JS property set to undefined counts as absent (Python has no undefined). */
function has(o, k) {
  return Object.hasOwn(o, k) && o[k] !== undefined;
}

function keysOf(o) {
  return Object.keys(o).filter((k) => o[k] !== undefined);
}

/** dict.get(k, default). */
function get(o, k, dflt) {
  return has(o, k) ? o[k] : dflt;
}

function isNone(v) {
  return v === null || v === undefined;
}

/** copy.deepcopy for JSON-like data. */
function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (v instanceof Map) return new Map([...v].map(([k, x]) => [k, clone(x)]));
  if (v && typeof v === 'object' && !(v instanceof PyFloat)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = clone(v[k]);
    return out;
  }
  return v;
}

/** str(v) for the scalars formats.py prints. */
function pyStr(v) {
  if (isNone(v)) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'string') return v;
  if (v instanceof PyFloat) return pyFloatRepr(v.value);
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) return pyFloatRepr(v);
    return Math.abs(v) < 1e21 ? String(v + 0) : BigInt(v).toString();
  }
  return String(v);
}

const g = (v) => pyFormatG(v); // f"{v:g}"

const FLOAT_RE = /^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;
const SPECIAL_RE = /^[+-]?(?:inf|infinity|nan)$/i;

/** float(text): Python's whitespace stripped, any Unicode decimal digit, '_' between digits, inf/nan; or null. */
function floatOfText(text) {
  let s = '';
  for (const ch of pyStrip(text)) {
    const d = digitValue(ch);
    s += d >= 0 ? String(d) : ch;
  }
  if (SPECIAL_RE.test(s)) {
    if (/nan/i.test(s)) return NaN;
    return s.startsWith('-') ? -Infinity : Infinity;
  }
  return FLOAT_RE.test(s) ? Number(s.replace(/_/g, '')) : null;
}

// exact fractions [num, den] (den > 0, reduced), the template rectangles of formats._TEMPLATE_DEFS

function gcd(a, b) {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

function frac(n, d) {
  if (d < 0) [n, d] = [-n, -d];
  const k = gcd(n, d) || 1;
  return [n / k, d / k];
}

const F0 = [0, 1];
const F1 = [1, 1];
const fadd = (a, b) => frac(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
const fsub = (a, b) => frac(a[0] * b[1] - b[0] * a[1], a[1] * b[1]);
const fcmp = (a, b) => Math.sign(a[0] * b[1] - b[0] * a[1]);
const fmin = (a, b) => (fcmp(b, a) < 0 ? b : a);
const fmax = (a, b) => (fcmp(b, a) > 0 ? b : a);
const fkey = (a) => `${a[0]}/${a[1]}`;
const ffloat = (a) => a[0] / a[1]; // Fraction.__float__: n / d, correctly rounded

// ---------------------------------------------------------------- small helpers

function sidesFor(nPhotos, nSlots) {
  const sides = Math.ceil(nPhotos / nSlots);
  return sides + (sides % 2);
}

function orient(w, h) {
  w = Number(w);
  h = Number(h);
  if (h > w * 1.05) return 'portrait';
  if (w > h * 1.05) return 'landscape';
  return 'square';
}

function mmSlot(x, y, w, h) {
  return { x: Number(x), y: Number(y), w: Number(w), h: Number(h) };
}

function pxSlot(x, y, w, h) {
  return { x: Math.trunc(x) + 0, y: Math.trunc(y) + 0, w: Math.trunc(w) + 0, h: Math.trunc(h) + 0 };
}

/** slot_orient(slot): "portrait", "landscape" or "square" (5 % either way is square). */
export function slotOrient(slot) {
  return orient(slot.w, slot.h);
}

/** True for a screen album (sizes in pixels; dpi and bleed unused). */
export function isPx(fmt) {
  return get(fmt, 'unit') === 'px' || get(fmt, 'kind') === 'screen';
}

/** True when each print takes its photo's orientation (one-slot pockets formats, "slot_orient": "follow_photo"). */
export function followsPhoto(fmt) {
  return get(fmt, 'slot_orient') === 'follow_photo';
}

/** The slot turned a quarter around its centre (w and h swapped). */
function turned(slot) {
  const [x, y, w, h] = ['x', 'y', 'w', 'h'].map((k) => Number(slot[k]));
  return mmSlot(x + (w - h) / 2, y + (h - w) / 2, h, w);
}

/**
 * Where a photo of photoW x photoH (as it lies in the slot, after its rot) is printed: the slot itself, unless the
 * format follows each photo and the photo has the other orientation; then the slot turned a quarter around its
 * centre. A square photo, a square slot or a photo of unknown size keeps the slot as it is.
 */
export function slotForPhoto(fmt, slot, photoW, photoH) {
  if (!followsPhoto(fmt)) return slot;
  const w = Number(photoW || 0);
  const h = Number(photoH || 0);
  if (!(w > 0) || !(h > 0)) return slot;
  const po = orient(w, h);
  const so = slotOrient(slot);
  if (po === 'square' || so === 'square' || po === so) return slot;
  return turned(slot);
}

/** Photos the album holds: sides x slots. */
export function capacity(fmt) {
  return Math.trunc(Number(fmt.sides)) * fmt.slots.length;
}

/** The format's name in `lang`, else English, else Romanian, else its id. */
export function displayName(fmt, lang) {
  const name = get(fmt, 'name');
  if (typeof name === 'string') return name;
  if (isDict(name)) {
    for (const key of [lang, 'en', 'ro']) {
      if (typeof key === 'string' && typeof get(name, key) === 'string' && name[key]) return name[key];
    }
  }
  return pyStr(get(fmt, 'id', ''));
}

/** A deep copy of a preset, optionally resized to hold `capacity` photos. KeyError for an unknown id. */
export function preset(presetId, capacity) {
  const p = typeof presetId === 'string' ? need().presets.get(presetId) : undefined;
  if (!p) throw new KeyError(presetId);
  const fmt = clone(p);
  return isNone(capacity) ? fmt : withCapacity(fmt, capacity);
}

/** A deep copy of a standard size. KeyError for an unknown id. */
export function standardSize(sizeId) {
  const s = typeof sizeId === 'string' ? need().sizes.get(sizeId) : undefined;
  if (!s) throw new KeyError(sizeId);
  return clone(s);
}

/** A copy of `fmt` with enough sides for n photos: ceil(n / slots), rounded up to an even number. */
export function withCapacity(fmt, n) {
  const { L } = need();
  n = int('capacity', n, 1, null);
  const out = clone(fmt);
  const sides = sidesFor(n, out.slots.length);
  if (sides > L.max_sides) {
    throw new ValueError(`capacity: ${n} photos need ${sides} sides; this format allows at most `
      + `${L.max_sides * out.slots.length} photos`);
  }
  out.sides = sides;
  return out;
}

// ---------------------------------------------------------------- validation

/** formats._num: a finite number in [lo, hi] (either bound null = open); text is read as Python's float() does. */
function num(field, value, lo, hi) {
  if (value instanceof PyFloat) value = value.value;
  let v;
  if (typeof value === 'number') v = value;
  else if (typeof value === 'bigint') v = Number(value);
  else if (typeof value === 'string') v = floatOfText(value);
  else v = null; // bool, None, list, dict: not a number
  if (v === null) throw new ValueError(`${field}: must be a number`);
  if (!Number.isFinite(v)) throw new ValueError(`${field}: must be a finite number`);
  if ((lo !== null && v < lo) || (hi !== null && v > hi)) {
    throw new ValueError(hi !== null ? `${field}: must be between ${g(lo)} and ${g(hi)}`
      : `${field}: must be at least ${g(lo)}`);
  }
  return v;
}

/** formats._int: a whole number in [lo, hi]. */
function int(field, value, lo, hi) {
  const v = num(field, value, null, null);
  if (!Number.isInteger(v)) throw new ValueError(`${field}: must be a whole number`);
  if ((lo !== null && v < lo) || (hi !== null && v > hi)) {
    throw new ValueError(hi !== null ? `${field}: must be between ${pyStr(lo)} and ${pyStr(hi)}`
      : `${field}: must be at least ${pyStr(lo)}`);
  }
  return v + 0;
}

/** formats._px: a length in whole pixels (screen albums). */
function px(field, value, lo, hi) {
  const v = num(field, value, lo, hi);
  if (!Number.isInteger(v)) throw new ValueError(`${field}: must be a whole number of pixels`);
  return v + 0;
}

/** The parser for a length in `unit`: millimetres, or whole pixels. */
function measure(unit) {
  return unit === 'px' ? px : num;
}

function limitsOf(unit) {
  const lim = need().L.by_unit[unit];
  return { page: lim.page, slot: lim.slot, spacing: lim.spacing };
}

function text(field, value) {
  const { L, ctrlRe } = need();
  if (typeof value !== 'string') throw new ValueError(`${field}: must be text`);
  const v = pySlice(pyStrip(value.replace(ctrlRe, '')), 0, L.name_max);
  if (!v) throw new ValueError(`${field}: must not be empty`);
  return v;
}

function nameOf(value) {
  if (typeof value === 'string') {
    const v = text('name', value);
    return { ro: v, en: v };
  }
  if (!isDict(value)) throw new ValueError("name: must be an object with 'ro' and/or 'en'");
  const unknown = keysOf(value).filter((k) => k !== 'ro' && k !== 'en');
  if (unknown.length) throw new ValueError(`name.${pySorted(unknown)[0]}: unknown language`);
  const out = {};
  for (const k of ['ro', 'en']) if (has(value, k)) out[k] = text(`name.${k}`, value[k]);
  if (!('ro' in out) && !('en' in out)) throw new ValueError("name: must have 'ro' or 'en'");
  return { ro: out.ro ?? out.en, en: out.en ?? out.ro };
}

function overlap(a, b) {
  const { eps } = need().L;
  return Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > eps
    && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > eps;
}

function checkKind(kind) {
  const { kinds } = need().L;
  if (!kinds.includes(kind)) throw new ValueError(`kind: must be one of ${kinds.join(', ')}`);
  return kind;
}

function unitOf(kind) {
  return kind === 'screen' ? 'px' : 'mm';
}

/** formats._ID_RE.match: the pattern is anchored with ^...$, and Python's $ also matches before a final "\n". */
function idMatches(fid) {
  const { idRe } = need();
  return idRe.test(fid) || (fid.endsWith('\n') && idRe.test(fid.slice(0, -1)));
}

/**
 * A clean copy of `fmt`, or ValueError("<field>: <reason>"). Unknown fields are refused, not dropped. `unit`
 * defaults to "px" for a screen album and "mm" otherwise, and must match the kind. A px format holds whole pixels;
 * its dpi and bleed_mm are validated and kept but unused.
 */
export function validate(fmt) {
  const { L } = need();
  if (!isDict(fmt)) throw new ValueError('format: must be an object');
  const unknown = keysOf(fmt).filter((k) => !L.fields.includes(k));
  if (unknown.length) throw new ValueError(`${pySorted(unknown)[0]}: unknown field`);
  for (const req of ['id', 'name', 'kind', 'page', 'slots', 'sides']) {
    if (!has(fmt, req)) throw new ValueError(`${req}: required`);
  }

  const fid = fmt.id;
  if (typeof fid !== 'string' || !idMatches(fid)) {
    throw new ValueError("id: must be lower-case letters, digits and '-' (max 64)");
  }
  const kind = checkKind(fmt.kind);
  const unit = get(fmt, 'unit', unitOf(kind));
  if (!L.units.includes(unit)) throw new ValueError("unit: must be 'mm' or 'px'");
  if (unit !== unitOf(kind)) throw new ValueError('unit: a screen album is measured in px, a printed album in mm');
  const lim = limitsOf(unit);
  const measureFn = measure(unit);

  const page = fmt.page;
  if (!isDict(page) || !sameKeys(page, ['w', 'h'])) throw new ValueError('page: must be {w, h}');
  const pw = measureFn('page.w', page.w, ...lim.page);
  const ph = measureFn('page.h', page.h, ...lim.page);

  const rawSlots = fmt.slots;
  if (!Array.isArray(rawSlots) || !rawSlots.length) throw new ValueError('slots: must be a non-empty list');
  if (rawSlots.length > L.max_slots) throw new ValueError(`slots: at most ${L.max_slots} per side`);
  const slots = [];
  rawSlots.forEach((s, i) => {
    const f = `slots[${i}]`;
    if (!isDict(s) || !sameKeys(s, ['x', 'y', 'w', 'h'])) throw new ValueError(`${f}: must be {x, y, w, h}`);
    const slot = {
      x: measureFn(`${f}.x`, s.x, 0, lim.page[1]),
      y: measureFn(`${f}.y`, s.y, 0, lim.page[1]),
      w: measureFn(`${f}.w`, s.w, ...lim.slot),
      h: measureFn(`${f}.h`, s.h, ...lim.slot),
    };
    if (slot.x + slot.w > pw + L.eps || slot.y + slot.h > ph + L.eps) {
      throw new ValueError(`${f}: does not fit inside the page`);
    }
    slots.forEach((other, j) => {
      if (overlap(slot, other)) throw new ValueError(`${f}: overlaps slots[${j}]`);
    });
    slots.push(slot);
  });

  const firstSide = get(fmt, 'first_side', 'right');
  if (!L.first_sides.includes(firstSide)) throw new ValueError("first_side: must be 'right' or 'left'");
  const allowTwo = get(fmt, 'allow_two', false);
  if (typeof allowTwo !== 'boolean') throw new ValueError('allow_two: must be true or false');

  // one property at a time, in Python's order: a bad name is reported before bad sides, dpi or bleed
  const out = {
    id: fid,
    name: nameOf(fmt.name),
    kind,
    unit,
    page: { w: pw, h: ph },
    slots,
    sides: int('sides', fmt.sides, L.min_sides, L.max_sides),
    first_side: firstSide,
    allow_two: allowTwo,
    dpi: int('dpi', get(fmt, 'dpi', 300), L.dpi_min, L.dpi_max),
    bleed_mm: num('bleed_mm', get(fmt, 'bleed_mm', 0), L.bleed_min, L.bleed_max),
  };
  if (has(fmt, 'slot_orient')) { // absent = "fixed", so every format saved before it existed stays as it was
    out.slot_orient = slotOrientMode(fmt.slot_orient, kind, slots, allowTwo, pw, ph);
  }
  if (has(fmt, 'standard')) out.standard = standardOf(fmt.standard, kind, unit);
  return out;
}

function sameKeys(o, want) {
  const ks = keysOf(o);
  return ks.length === want.length && want.every((k) => has(o, k));
}

function slotOrientMode(value, kind, slots, allowTwo, pw, ph) {
  const { L } = need();
  if (!L.slot_orients.includes(value)) throw new ValueError("slot_orient: must be 'fixed' or 'follow_photo'");
  if (value === 'follow_photo') {
    if (kind !== 'pockets' || slots.length !== 1 || allowTwo) {
      throw new ValueError('slot_orient: only a pockets album with one slot per side and allow_two off can follow '
        + "each photo's orientation");
    }
    const t = turned(slots[0]);
    if (t.x < -L.eps || t.y < -L.eps || t.x + t.w > pw + L.eps || t.y + t.h > ph + L.eps) {
      throw new ValueError('slot_orient: the slot turned a quarter does not fit inside the page');
    }
  }
  return value;
}

/** The fromStandard() choices a format was made from: a record only, the geometry is the slots. */
function standardOf(value, kind, unit) {
  const { L, sizes, templates } = need();
  if (!isDict(value) || !sameKeys(value, L.standard_fields)) {
    throw new ValueError(`standard: must be {${L.standard_fields.join(', ')}}`);
  }
  const size = typeof value.size_id === 'string' ? sizes.get(value.size_id) : undefined;
  if (!size || !size.kinds.includes(kind)) {
    throw new ValueError(`standard.size_id: not a standard size for a ${kind} album`);
  }
  if (value.orientation !== null && !L.orientations.includes(value.orientation)) {
    throw new ValueError("standard.orientation: must be 'portrait', 'landscape' or null");
  }
  if (typeof value.template !== 'string' || !templates.has(value.template)) {
    throw new ValueError('standard.template: unknown page template');
  }
  const lim = limitsOf(unit);
  const measureFn = measure(unit);
  return {
    size_id: value.size_id, orientation: value.orientation, template: value.template,
    margin: measureFn('standard.margin', value.margin, 0, lim.spacing),
    gap: measureFn('standard.gap', value.gap, 0, lim.spacing),
  };
}

// ---------------------------------------------------------------- custom formats

/** hashlib.sha1(json.dumps(params)).hexdigest()[:8]; wrap the values Python holds as floats in pyFloat(). */
function digest(params) {
  return sha1Hex(pyJsonDumps(params)).slice(0, 8);
}

/**
 * A rows x cols grid of equal slots, centred on the page, at least `margin` from every edge and `gap` apart.
 * Returns a validated format with id "custom-<8 hex>" (the same geometry always gets the same id). A screen album
 * takes every length in whole pixels (its dpi and bleed are unused).
 */
export function custom(opts) {
  const o = opts || {};
  const { L } = need();
  const kind = checkKind(o.kind);
  const unit = unitOf(kind);
  const lim = limitsOf(unit);
  const measureFn = measure(unit);
  const pw = measureFn('page.w', o.pageW, ...lim.page);
  const ph = measureFn('page.h', o.pageH, ...lim.page);
  const rows = int('rows', o.rows, 1, L.max_slots);
  const cols = int('cols', o.cols, 1, L.max_slots);
  if (rows * cols > L.max_slots) {
    throw new ValueError(`slots: at most ${L.max_slots} per side (rows × cols = ${rows * cols})`);
  }
  const sw = measureFn('slot.w', o.slotW, ...lim.slot);
  const sh = measureFn('slot.h', o.slotH, ...lim.slot);
  const margin = measureFn('margin', o.margin, 0, lim.spacing);
  const gap = measureFn('gap', o.gap, 0, lim.spacing);
  const allowTwo = o.allowTwo === undefined ? false : o.allowTwo;
  if (typeof allowTwo !== 'boolean') throw new ValueError('allow_two: must be true or false');
  const dpi = o.dpi === undefined ? 300 : o.dpi;
  const bleed = o.bleed === undefined ? 0 : o.bleed;

  const gridW = cols * sw + (cols - 1) * gap;
  const gridH = rows * sh + (rows - 1) * gap;
  if (gridW + 2 * margin > pw + L.eps) {
    throw new ValueError(`slots: ${cols} × ${g(sw)} ${unit} plus gaps and margins is ${g(gridW + 2 * margin)} ${unit}, `
      + `wider than the page (${g(pw)} ${unit})`);
  }
  if (gridH + 2 * margin > ph + L.eps) {
    throw new ValueError(`slots: ${rows} × ${g(sh)} ${unit} plus gaps and margins is ${g(gridH + 2 * margin)} ${unit}, `
      + `taller than the page (${g(ph)} ${unit})`);
  }
  const slots = [];
  if (unit === 'px') { // whole pixels: an odd leftover pixel goes to the right / bottom edge
    const x0 = pyFloorDiv(pw - gridW, 2);
    const y0 = pyFloorDiv(ph - gridH, 2);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) slots.push(pxSlot(x0 + c * (sw + gap), y0 + r * (sh + gap), sw, sh));
    }
  } else {
    const x0 = (pw - gridW) / 2;
    const y0 = (ph - gridH) / 2;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        slots.push(mmSlot(pyRound(x0 + c * (sw + gap), 3), pyRound(y0 + r * (sh + gap), 3), sw, sh));
      }
    }
  }

  const n = rows * cols;
  const F = unit === 'mm' ? pyFloat : (v) => v;
  const fmt = {
    id: `custom-${digest([kind, F(pw), F(ph), rows, cols, F(sw), F(sh), F(margin), F(gap), allowTwo, dpi, bleed])}`,
    name: {
      ro: `Personalizat ${g(pw)}×${g(ph)} ${unit} — ${n} ${n === 1 ? 'poză' : 'poze'} pe pagină`,
      en: `Custom ${g(pw)}×${g(ph)} ${unit} — ${n} ${n === 1 ? 'photo' : 'photos'} per page`,
    },
    kind,
    unit,
    page: { w: pw, h: ph },
    slots,
    sides: o.sides,
    first_side: 'right',
    allow_two: allowTwo,
    dpi,
    bleed_mm: bleed,
  };
  return validate(fmt);
}

// ---------------------------------------------------------------- standard formats (size + template)

/**
 * The inner lines along one axis (0 = x, 1 = y) where one slot ends and another begins, each taking one gap,
 * counted among the slots that share `own`'s column (axis y) or row (axis x).
 */
function boundaries(rects, axis, own) {
  const other = 1 - axis;
  const lo = own[other];
  const hi = fadd(own[other], own[other + 2]);
  const near = rects.filter((r) => fcmp(fsub(fmin(hi, fadd(r[other], r[other + 2])), fmax(lo, r[other])), F0) > 0);
  const starts = new Map(near.map((r) => [fkey(r[axis]), r[axis]]));
  const ends = new Set(near.map((r) => fkey(fadd(r[axis], r[axis + 2]))));
  return [...starts].filter(([k]) => ends.has(k)).map(([, v]) => v)
    .filter((v) => fcmp(F0, v) < 0 && fcmp(v, F1) < 0)
    .sort(fcmp);
}

/** Where relative position v lands on the page: the gaps come out of the area first, the rest is shared. */
function edge(v, bounds, start, size, margin, gap) {
  const passed = bounds.filter((b) => (start ? fcmp(b, v) <= 0 : fcmp(b, v) < 0)).length;
  return margin + ffloat(v) * (size - 2 * margin - bounds.length * gap) + passed * gap;
}

/** Template rects -> slots on the page, `gap` apart where two slots meet; edges rounded to 0.001 mm or 1 px. */
function placeTemplate(rects, pageW, pageH, margin, gap, unit) {
  return rects.map((rect) => {
    const [x, y, w, h] = rect;
    const bx = boundaries(rects, 0, rect);
    const by = boundaries(rects, 1, rect);
    const left = edge(x, bx, true, pageW, margin, gap);
    const top = edge(y, by, true, pageH, margin, gap);
    const right = edge(fadd(x, w), bx, false, pageW, margin, gap);
    const bottom = edge(fadd(y, h), by, false, pageH, margin, gap);
    if (unit === 'px') {
      const [a, b, c, d] = [left, top, right, bottom].map(pyFloorHalf);
      return pxSlot(a, b, c - a, d - b);
    }
    const [a, b, c, d] = [left, top, right, bottom].map((v) => pyRound(v, 3));
    return mmSlot(a, b, pyRound(c - a, 3), pyRound(d - b, 3));
  });
}

/**
 * A validated format from a standard size and a page template, or ValueError("<field>: <reason>"). orientation
 * "portrait" / "landscape" turns the size; null or "" keeps it as stored. margin / gap: mm (px for a screen album),
 * null = the kind's default spacing. capacity: photos the album holds (null = the default capacity). The id is
 * "std-<8 hex>": the same choices always get the same id, whatever the capacity. The format records the choices as
 * "standard" with the defaults filled in.
 */
export function fromStandard(opts) {
  const o = opts || {};
  const { L, json, sizes, templates } = need();
  const kind = checkKind(o.kind);
  const sizeId = o.sizeId;
  const size = typeof sizeId === 'string' ? sizes.get(sizeId) : undefined;
  if (!size) throw new ValueError('size_id: unknown standard size');
  if (!size.kinds.includes(kind)) throw new ValueError(`size_id: ${sizeId} is not a size for a ${kind} album`);
  let orientation = o.orientation;
  if (isNone(orientation) || orientation === '') orientation = null;
  else if (!L.orientations.includes(orientation)) throw new ValueError("orientation: must be 'portrait' or 'landscape'");
  const template = o.template;
  const tdef = typeof template === 'string' ? templates.get(template) : undefined;
  if (!tdef) throw new ValueError('template: unknown page template');
  const unit = size.unit;
  const lim = limitsOf(unit);
  const measureFn = measure(unit);
  const defaults = json.default_spacing[kind];
  const margin = measureFn('margin', isNone(o.margin) ? defaults.margin : o.margin, 0, lim.spacing);
  const gap = measureFn('gap', isNone(o.gap) ? defaults.gap : o.gap, 0, lim.spacing);
  const allowTwo = o.allowTwo === undefined ? false : o.allowTwo;
  if (typeof allowTwo !== 'boolean') throw new ValueError('allow_two: must be true or false');
  const dpi = o.dpi === undefined ? 300 : o.dpi;
  const bleed = o.bleed === undefined ? 0 : o.bleed;
  const cap = isNone(o.capacity) ? json.default_capacity : o.capacity;

  let w = size.w;
  let h = size.h;
  if ((orientation === 'portrait' && w > h) || (orientation === 'landscape' && h > w)) [w, h] = [h, w];
  const smallest = lim.slot[0];
  if (Math.min(w, h) - 2 * margin < smallest) {
    throw new ValueError(`margin: ${g(margin)} ${unit} on every edge leaves no room for a photo on `
      + `${g(w)}×${g(h)} ${unit}`);
  }
  const slots = placeTemplate(tdef[w >= h ? 'landscape' : 'portrait'], w, h, margin, gap, unit);
  if (Math.min(...slots.map((s) => Math.min(s.w, s.h))) < smallest - L.eps) {
    const what = `the photos of template ${template} would be smaller than ${g(smallest)} ${unit} on `
      + `${g(w)}×${g(h)} ${unit}`;
    if (gap > 0) throw new ValueError(`gap: with a ${g(gap)} ${unit} gap ${what}`);
    if (margin > 0) throw new ValueError(`margin: with a ${g(margin)} ${unit} margin ${what}`);
    throw new ValueError(`template: ${what}`);
  }

  const shape = orient(w, h);
  const name = {};
  for (const lang of ['ro', 'en']) {
    let label = size.name[lang];
    if (unit === 'px') label += ` ${pyStr(w)}×${pyStr(h)}`;
    else if (shape !== 'square') label += `, ${json.orient_words[shape][lang]}`;
    name[lang] = `${json.kind_names[kind][lang]} · ${label} — ${tdef.name[lang]}`;
  }
  const F = unit === 'mm' ? pyFloat : (v) => v;
  const fmt = {
    id: `std-${digest([kind, sizeId, F(w), F(h), template, F(margin), F(gap), allowTwo, dpi, bleed])}`,
    name,
    kind,
    unit,
    page: { w, h },
    slots,
    sides: 2,
    first_side: 'right',
    allow_two: allowTwo,
    dpi,
    bleed_mm: bleed,
    standard: {
      size_id: sizeId, orientation: shape === 'square' ? null : (w >= h ? 'landscape' : 'portrait'),
      template, margin, gap,
    },
  };
  return validate(withCapacity(fmt, cap));
}
