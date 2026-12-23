// Pages: the hand port of the desktop's app/albumist/layout.py, the automatic arrangement and every edit operation.
// Pure functions on plain data, no I/O. tests/parity/run.mjs replays tests/golden/layout.json (Python's own results
// on seeded synthetic albums) against it.
//
// A layout state is {pages: [...], unplaced: [ids], excluded: [ids]}; a page is {slots: [cell | null]} with one
// entry per format slot; a cell is {photos: [1 or 2 ids], pos: "center"|"start"|"end", rot: 0|90|180|270}.
// `photos`, the photo index (id -> {name, folder, w, h, orient, taken, dup_of, ...}), is a Map in the desktop's
// insertion order; a plain object is accepted too. Python tuples are arrays: autoArrange returns [pages, unplaced]
// and applyOp returns [state, fmt]. Inputs are never mutated.
//
// The one fill rule (fill) is shared by autoArrange and every re-flow: slots are filled in album order from a queue
// of units (a unit is a cell to place); each slot takes the earliest unit within LOOKAHEAD whose orientation fits
// it, and a unit is passed over at most LOOKAHEAD - 1 times. When nothing fits, two NEW single photos of the opposite
// shape share the slot (allow_two), else the next unit goes in and is cropped. Photos the user places by hand are
// pinned: shifted content re-flows around them but never goes ahead of them. A format that prints each photo in its
// own orientation (formats.followsPhoto, the single-prints presets) has no slot shape to match: every photo fits,
// and stats measure each photo against its slot turned to it (formats.slotForPhoto), as the export prints it.
//
// The constants (LOOKAHEAD, positions, rotations, the 2 mm gap, the low-resolution and heavy-crop thresholds, the
// per-op id limit, the side limit) come from data/formats.json's "layout" block through formats.load().

import { PyFloat, natKey, pyFloatRepr, pyMod, pyRound, pySlice, pySorted } from './pyrt.js';
import { ValueError, data, followsPhoto, isPx, slotForPhoto, slotOrient } from './formats.js';

const MM_PER_INCH = 25.4;

let K = null;
let kFrom = null;

/** The layout constants of the loaded formats.json. */
function consts() {
  const d = data();
  if (kFrom !== d) {
    const l = d.layout;
    K = {
      lookahead: l.lookahead, positions: l.positions, rotations: l.rotations, gapMm: l.gap_mm,
      heavyCrop: l.heavy_crop, lowDpi: l.low_dpi, lowFactor: l.low_factor, maxIds: l.max_ids_per_op,
      bleedEdge: l.bleed_edge_mm, maxSides: d.limits.max_sides,
    };
    kFrom = d;
  }
  return K;
}

/**
 * An edit that cannot be applied. `key` is a stable message key the UI translates: unknown_op, bad_args, bad_state,
 * bad_index, unknown_photo, not_unplaced, not_excluded, slot_empty, two_not_allowed, nothing_to_split,
 * side_not_empty, last_side, too_many_sides. The message is "<key>: <detail>", as the desktop's.
 */
export class OpError extends ValueError {
  constructor(key, detail = '') {
    super(detail ? `${key}: ${detail}` : key);
    this.name = 'OpError';
    this.key = key;
    this.detail = detail || key;
  }
}

// ---------------------------------------------------------------- Python helpers

function isDict(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** dict.get(k, default); a property set to undefined counts as absent. */
function get(o, k, dflt) {
  const v = Object.hasOwn(o, k) ? o[k] : undefined;
  return v === undefined ? dflt : v;
}

function isNone(v) {
  return v === null || v === undefined;
}

/** Python's truth value: None, False, 0, "" and empty lists or dicts are false. */
function truthy(v) {
  if (isNone(v) || v === false || v === 0 || v === '' || v === 0n) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map || v instanceof Set) return v.size > 0;
  if (v instanceof PyFloat) return v.value !== 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/** float(v) for the numbers a photo or a slot holds. */
function fl(v) {
  if (v instanceof PyFloat) return v.value;
  return Number(v);
}

/** isinstance(v, int) and not a bool (a whole JS number: 90 and 90.0 are the same number). */
function isInt(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

/** copy.deepcopy for JSON-like data. */
function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object' && !(v instanceof PyFloat) && !(v instanceof Map)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = clone(v[k]);
    return out;
  }
  return v;
}

/** list(dict.fromkeys(items)): the first of each, in order. */
function unique(items) {
  return [...new Set(items)];
}

function pyStr(v) {
  if (isNone(v)) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v + 0) : pyFloatRepr(v);
  return String(v);
}

/** The photo index as a Map (a plain object is accepted too). */
function index(photos) {
  if (photos instanceof Map) return photos;
  if (isNone(photos)) return new Map();
  if (isDict(photos)) return new Map(Object.entries(photos));
  throw new TypeError('photos must be a Map of id -> photo');
}

const OPPOSITE = { portrait: 'landscape', landscape: 'portrait' };
const opposite = (o, dflt) => (o === 'portrait' || o === 'landscape' ? OPPOSITE[o] : dflt);

// ---------------------------------------------------------------- geometry

/** "portrait", "landscape" or "square" (within 5 %); an unknown size is square. */
export function photoOrient(w, h) {
  w = fl(w || 0);
  h = fl(h || 0);
  if (h > w * 1.05) return 'portrait';
  if (w > h * 1.05) return 'landscape';
  return 'square';
}

function dims(photo, rot) {
  if (!truthy(photo)) return [0, 0];
  const w = fl(get(photo, 'w') || 0);
  const h = fl(get(photo, 'h') || 0);
  return pyMod(rot, 180) === 90 ? [h, w] : [w, h];
}

function orientOf(P, pid, rot = 0) {
  const p = P.get(pid);
  if (!truthy(p)) return 'square';
  const [w, h] = dims(p, rot);
  if (w > 0 && h > 0) return photoOrient(w, h);
  const o = get(p, 'orient', 'square');
  return pyMod(rot, 180) === 90 ? opposite(o, o) : o;
}

/**
 * The area a slot's photo is stretched over in the export file, which is what its crop and its effective dpi are
 * measured on: the slot grown by the bleed on every side for a print of its own (pockets), on the sides that touch
 * the page edge for a photobook page; a screen album, or no bleed, is the slot itself.
 */
export function printedBox(fmt, slot) {
  const bleed = fl(get(fmt, 'bleed_mm') || 0);
  if (bleed <= 0 || isPx(fmt)) return slot;
  const [x, y, w, h] = ['x', 'y', 'w', 'h'].map((k) => fl(slot[k]));
  if (get(fmt, 'kind') !== 'photobook') return { x: x - bleed, y: y - bleed, w: w + 2 * bleed, h: h + 2 * bleed };
  const edge = consts().bleedEdge;
  const pw = fl(fmt.page.w);
  const ph = fl(fmt.page.h);
  const left = x <= edge ? x - bleed : x;
  const top = y <= edge ? y - bleed : y;
  const right = x + w >= pw - edge ? x + w + bleed : x + w;
  const bottom = y + h >= ph - edge ? y + h + bleed : y + h;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/**
 * Where each photo of a cell sits inside its slot: one photo fills it; two are split along the long side (side by
 * side in a landscape or square slot, stacked in a portrait one) with the 2 mm gap between them.
 */
export function cellBoxes(slot, n) {
  const [x, y, w, h] = ['x', 'y', 'w', 'h'].map((k) => fl(get(slot, k, 0)));
  if (n <= 1) return [{ x, y, w, h }];
  const gap = consts().gapMm;
  if (w >= h) {
    const cw = (w - gap) / 2;
    return [{ x, y, w: cw, h }, { x: x + cw + gap, y, w: cw, h }];
  }
  const ch = (h - gap) / 2;
  return [{ x, y, w, h: ch }, { x, y: y + ch + gap, w, h: ch }];
}

/** Share of the photo (turned by rot) cut away when it fills a slotW x slotH box: 0 = none, 0.5 = half. */
export function cropRatio(photoW, photoH, rot, slotW, slotH) {
  let pw = fl(photoW || 0);
  let ph = fl(photoH || 0);
  const sw = fl(slotW || 0);
  const sh = fl(slotH || 0);
  if (Math.min(pw, ph, sw, sh) <= 0) return 0;
  if (pyMod(Math.trunc(fl(rot || 0)), 180) === 90) [pw, ph] = [ph, pw];
  const r = pw / ph;
  const a = sw / sh;
  return 1 - Math.min(r, a) / Math.max(r, a);
}

/**
 * Source pixels per slot unit once the photo is cropped to fill its box (the first box when it shares the slot):
 * per mm for a printed album, per screen pixel for a screen album (under 1: the photo is enlarged). 0 = unknown.
 */
export function pixelFactor(photo, rot, slot, nInSlot) {
  const [pw, ph] = dims(photo, Math.trunc(fl(rot || 0)));
  const box = cellBoxes(slot, nInSlot)[0];
  if (Math.min(pw, ph, box.w, box.h) <= 0) return 0;
  return Math.min(pw / box.w, ph / box.h);
}

/** Source pixels per inch once the photo is cropped to fill its box (printed albums). */
export function effectiveDpi(photo, rot, slot, nInSlot) {
  return MM_PER_INCH * pixelFactor(photo, rot, slot, nInSlot);
}

/**
 * True when the photo is too small for its place: under the low-dpi limit in print, or (screen album) fewer source
 * pixels per screen pixel than the low factor. A photo of unknown size is not flagged.
 */
export function isLowRes(photo, rot, slot, nInSlot, fmt) {
  const factor = pixelFactor(photo, rot, slot, nInSlot);
  if (factor <= 0) return false;
  const c = consts();
  return isPx(fmt) ? factor < c.lowFactor : MM_PER_INCH * factor < c.lowDpi;
}

// ---------------------------------------------------------------- order

/**
 * The album's date order. Dated photos by taken time (then folder, name, id, folders and names in natural order).
 * An undated photo follows the dated photo that precedes it in its own folder; with none before it, it goes at the
 * end. Unknown ids are dropped; duplicates in `ids` are kept once.
 */
export function sortIds(photos, ids) {
  const P = index(photos);
  const known = unique(ids).filter((i) => P.has(i));
  const fkey = (i) => {
    const p = P.get(i);
    return [natKey(get(p, 'folder', '')), natKey(get(p, 'name', '')), i];
  };
  const dated = pySorted(known.filter((i) => truthy(get(P.get(i), 'taken'))), (i) => [P.get(i).taken, fkey(i)]);
  const undated = known.filter((i) => !truthy(get(P.get(i), 'taken')));
  if (!undated.length) return dated;
  const byFolder = new Map();
  for (const i of known) {
    const folder = get(P.get(i), 'folder', '');
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(i);
  }
  const after = new Map();
  const tail = [];
  for (const folder of pySorted([...byFolder.keys()], natKey)) {
    let last = null;
    for (const i of pySorted(byFolder.get(folder), fkey)) {
      if (truthy(get(P.get(i), 'taken'))) last = i;
      else if (last !== null) {
        if (!after.has(last)) after.set(last, []);
        after.get(last).push(i);
      } else tail.push(i);
    }
  }
  const out = []; // pushed one by one: a spread of thousands of undated photos can exceed an engine's argument limit
  for (const i of dated) {
    out.push(i);
    for (const j of after.get(i) || []) out.push(j);
  }
  for (const j of tail) out.push(j);
  return out;
}

/** sortIds, but ids the index no longer knows are kept (at the end) instead of silently dropped. */
function sortedKeep(P, ids) {
  ids = unique(ids);
  return sortIds(P, ids).concat(ids.filter((i) => !P.has(i)));
}

// ---------------------------------------------------------------- the fill rule

/**
 * A cell waiting for a slot. fresh: a new single photo (may share a slot with the next fresh one). pinned: photos
 * the user just placed; nothing that was already in the album may go ahead of them.
 */
function unit(cell, fresh, P, pinned = false) {
  const ids = cell.photos;
  const rot = get(cell, 'rot', 0);
  let orient;
  if (ids.length === 1) orient = orientOf(P, ids[0], rot);
  else { // two portraits side by side read as a landscape, two landscapes stacked as a portrait
    const shapes = new Set(ids.map((i) => orientOf(P, i, rot)));
    orient = shapes.size === 1 ? opposite([...shapes][0], 'square') : 'square';
  }
  return { cell, fresh, pinned, orient, skips: 0 };
}

function newCell(ids) {
  return { photos: [...ids], pos: 'center', rot: 0 };
}

function fits(unitOrient, slotO) {
  return unitOrient === 'square' || slotO === 'square' || unitOrient === slotO;
}

/**
 * Fill `slots` (geometry, album order) from the `units` queue: [cells per slot, units left over]. follow: the
 * format prints each photo in its own orientation, so every photo fits every slot.
 */
function fill(units, slots, allowTwo, follow = false) {
  const { lookahead } = consts();
  const q = units.slice(); // a queue: q[head] is its front; picks are always within the first `lookahead`
  let head = 0;
  const size = () => q.length - head;
  const take = (j) => { // del q[j] (counted from the front), shifting the few units ahead of it
    const u = q[head + j];
    for (let k = head + j; k > head; k--) q[k] = q[k - 1];
    head += 1;
    return u;
  };
  const out = [];
  for (const slot of slots) {
    if (!size()) {
      out.push(null);
      continue;
    }
    const so = follow ? 'square' : slotOrient(slot);
    let window = q[head].skips >= lookahead - 1 ? 1 : Math.min(lookahead, size());
    if (q[head].pinned) {
      let j = 0;
      while (j < window && q[head + j].pinned) j++;
      window = j;
    }
    let pick = -1;
    for (let j = 0; j < window; j++) {
      if (fits(q[head + j].orient, so)) {
        pick = j;
        break;
      }
    }
    if (pick < 0) {
      const opp = opposite(so, null);
      if (allowTwo && opp && size() >= 2
          && [q[head], q[head + 1]].every((u) => u.fresh && u.cell.photos.length === 1 && u.orient === opp)) {
        const a = take(0);
        const b = take(0);
        out.push(newCell(a.cell.photos.concat(b.cell.photos)));
        continue;
      }
      pick = 0;
    }
    for (let k = 0; k < pick; k++) q[head + k].skips += 1;
    out.push(take(pick).cell);
  }
  return [out, q.slice(head)];
}

function chunk(cells, n) {
  const pages = [];
  for (let i = 0; i < cells.length; i += n) pages.push({ slots: cells.slice(i, i + n) });
  return pages;
}

/** Every slot of the album in order: the format's slots, side after side. */
function albumSlots(fmt, sides) {
  const out = [];
  for (let s = 0; s < sides; s++) out.push(...fmt.slots);
  return out;
}

const photosOf = (units) => units.flatMap((u) => u.cell.photos);

/**
 * [pages, unplaced]: `ids` (default: every photo that is not a duplicate) in date order, filled side by side; what
 * does not fit the album's capacity goes to unplaced. Deterministic.
 */
export function autoArrange(photos, fmt, ids) {
  const P = index(photos);
  if (isNone(ids)) ids = [...P].filter(([, p]) => !truthy(get(p, 'dup_of'))).map(([i]) => i);
  const units = sortIds(P, ids).map((i) => unit(newCell([i]), true, P));
  const [cells, rest] = fill(units, albumSlots(fmt, Math.trunc(fl(fmt.sides))), truthy(get(fmt, 'allow_two')),
    followsPhoto(fmt));
  return [chunk(cells, fmt.slots.length), photosOf(rest)];
}

/** True when two formats have the same slots on a side (same count, positions and sizes, to 0.001). */
function sameSlots(a, b) {
  if (!truthy(a)) return false;
  const key = (f) => f.slots.map((s) => ['x', 'y', 'w', 'h'].map((k) => pyRound(fl(s[k]), 3)));
  const ka = key(a);
  const kb = key(b);
  return ka.length === kb.length && ka.every((s, i) => s.every((v, j) => v === kb[i][j]));
}

const hasPhotos = (c) => truthy(c) && truthy(get(c, 'photos'));

/**
 * The state re-flowed into another format WITHOUT re-sorting: every placed cell keeps its album order (and its
 * pos/rot), two-photo cells are split when the new format does not allow two, overflow goes to unplaced. When
 * `oldFmt` has the same slots (a capacity change), the pages stay exactly as they are: sides are added empty at the
 * end or cut from the end (their photos go to unplaced).
 */
export function refit(state, fmt, photos, oldFmt) {
  const P = index(photos);
  const allowTwo = truthy(get(fmt, 'allow_two'));
  const oldPages = get(state, 'pages', []);
  const n = fmt.slots.length;
  const slotsOf = (pg) => get(pg, 'slots', []);
  if (sameSlots(oldFmt, fmt) && oldPages.every((pg) => slotsOf(pg).length === n)
      && (allowTwo || oldPages.every((pg) => slotsOf(pg).every((c) => !hasPhotos(c) || c.photos.length <= 1)))) {
    const sides = Math.trunc(fl(fmt.sides));
    const pages = oldPages.slice(0, sides).map((pg) => ({ slots: pg.slots.map((c) => (hasPhotos(c) ? clone(c) : null)) }));
    while (pages.length < sides) pages.push({ slots: new Array(n).fill(null) });
    const cut = oldPages.slice(sides).flatMap((pg) => slotsOf(pg).filter(truthy).flatMap((c) => get(c, 'photos', [])));
    return {
      pages,
      unplaced: sortedKeep(P, [...get(state, 'unplaced', []), ...cut]),
      excluded: [...get(state, 'excluded', [])],
    };
  }
  const cells = oldPages.flatMap((pg) => slotsOf(pg).filter(hasPhotos).map(clone));
  const units = [];
  for (const c of cells) {
    if (c.photos.length > 1 && !allowTwo) units.push(...c.photos.map((pid) => unit({ ...c, photos: [pid] }, false, P)));
    else units.push(unit(c, false, P));
  }
  const [out, rest] = fill(units, albumSlots(fmt, Math.trunc(fl(fmt.sides))), allowTwo, followsPhoto(fmt));
  return {
    pages: chunk(out, n),
    unplaced: sortedKeep(P, [...get(state, 'unplaced', []), ...photosOf(rest)]),
    excluded: [...get(state, 'excluded', [])],
  };
}

// ---------------------------------------------------------------- state checks

/** A deep, checked copy: the caller's state is never mutated, and a malformed one is refused, not repaired. */
function copyState(state, fmt) {
  const { positions, rotations } = consts();
  if (!isDict(state)) throw new OpError('bad_state', 'state must be an object');
  const n = fmt.slots.length;
  const pages = get(state, 'pages');
  if (!Array.isArray(pages) || pages.length !== Math.trunc(fl(fmt.sides))) {
    throw new OpError('bad_state', 'pages must have one entry per side');
  }
  const outPages = pages.map((page, i) => {
    const slots = isDict(page) ? get(page, 'slots') : null;
    if (!Array.isArray(slots) || slots.length !== n) throw new OpError('bad_state', `page ${i} must have ${n} slots`);
    const cells = [];
    for (const cell of slots) {
      if (isNone(cell) || (isDict(cell) && !truthy(get(cell, 'photos')))) {
        cells.push(null);
        continue;
      }
      if (!isDict(cell) || !Array.isArray(cell.photos) || cell.photos.length > 2
          || !cell.photos.every((p) => typeof p === 'string')) {
        throw new OpError('bad_state', `page ${i} has a malformed slot`);
      }
      const pos = get(cell, 'pos', 'center');
      const rot = get(cell, 'rot', 0);
      cells.push({ photos: [...cell.photos], pos: positions.includes(pos) ? pos : 'center',
        rot: rotations.includes(rot) && isInt(rot) ? rot : 0 });
    }
    return { slots: cells };
  });
  const lists = {};
  for (const key of ['unplaced', 'excluded']) {
    const v = get(state, key, []);
    if (!Array.isArray(v) || !v.every((p) => typeof p === 'string')) {
      throw new OpError('bad_state', `${key} must be a list of ids`);
    }
    lists[key] = [...v];
  }
  return { pages: outPages, ...lists };
}

function loc(args, key, st, fmt) {
  const at = get(args, key);
  if (!isDict(at) || !isInt(get(at, 'page')) || !isInt(get(at, 'slot'))) {
    throw new OpError('bad_args', `${key} must be {page, slot} with whole numbers`);
  }
  const p = at.page;
  const s = at.slot;
  if (!(p >= 0 && p < st.pages.length && s >= 0 && s < fmt.slots.length)) {
    throw new OpError('bad_index', `${key} is outside the album`);
  }
  return [p, s];
}

function idsArg(args, key, P) {
  const ids = get(args, key);
  if (!Array.isArray(ids) || !ids.length || ids.length > consts().maxIds || !ids.every((i) => typeof i === 'string')) {
    throw new OpError('bad_args', `${key} must be a non-empty list of photo ids`);
  }
  const missing = ids.filter((i) => !P.has(i));
  if (missing.length) throw new OpError('unknown_photo', `unknown photo ${pySlice(missing[0], 0, 24)}`);
  return unique(ids);
}

function flat(st) {
  return st.pages.flatMap((pg) => pg.slots);
}

function setFlat(st, cells, n) {
  st.pages = chunk(cells, n);
}

// ---------------------------------------------------------------- re-flow from an insertion point

/**
 * Insert NEW photos before flat slot f0. Contents from f0 on move forward, re-flowed with the fill rule, up to the
 * first page that has room for everything; slots before f0 never change; album overflow goes to unplaced.
 */
function insertAt(st, fmt, P, ids, f0) {
  const n = fmt.slots.length;
  const cells = flat(st);
  const total = cells.length;
  if (f0 >= total) return st; // no slot left after the photo's place: it stays unplaced
  const taken = new Set(ids);
  st.unplaced = st.unplaced.filter((i) => !taken.has(i));
  if (cells[f0] === null && ids.length === 1) {
    cells[f0] = newCell(ids);
    setFlat(st, cells, n);
    return st;
  }
  const newUnits = sortIds(P, ids).map((i) => unit(newCell([i]), true, P, true));
  const existing = [];
  let k = f0;
  let end = (Math.floor(f0 / n) + 1) * n;
  for (;;) {
    existing.push(...cells.slice(k, end).filter((c) => c !== null));
    if (end - f0 >= newUnits.length + existing.length || end >= total) break;
    k = end;
    end += n;
  }
  const units = newUnits.concat(existing.map((c) => unit(c, false, P)));
  const geoms = [];
  for (let f = f0; f < end; f++) geoms.push(fmt.slots[f % n]);
  const [placed, rest] = fill(units, geoms, truthy(get(fmt, 'allow_two')), followsPhoto(fmt));
  cells.splice(f0, end - f0, ...placed);
  setFlat(st, cells, n);
  const overflow = photosOf(rest);
  if (overflow.length) st.unplaced = sortedKeep(P, st.unplaced.concat(overflow));
  return st;
}

// ---------------------------------------------------------------- operations

function opSwap(st, fmt, P, args) {
  const [pa, sa] = loc(args, 'a', st, fmt);
  const [pb, sb] = loc(args, 'b', st, fmt);
  const a = st.pages[pa].slots;
  const b = st.pages[pb].slots;
  [a[sa], b[sb]] = [b[sb], a[sa]];
  return [st, fmt];
}

function requireUnplaced(st, ids) {
  const pool = new Set(st.unplaced);
  const bad = ids.filter((i) => !pool.has(i));
  if (bad.length) throw new OpError('not_unplaced', `photo ${pySlice(bad[0], 0, 24)} is not in the unplaced list`);
}

function opPlace(st, fmt, P, args) {
  const ids = idsArg(args, 'photos', P);
  requireUnplaced(st, ids);
  const [p, s] = loc(args, 'at', st, fmt);
  return [insertAt(st, fmt, P, ids, p * fmt.slots.length + s), fmt];
}

function opPlaceByDate(st, fmt, P, args) {
  const ids = idsArg(args, 'photos', P);
  requireUnplaced(st, ids);
  const placed = flat(st).filter(truthy).flatMap((c) => c.photos);
  const rank = new Map(sortIds(P, placed.concat(ids)).map((pid, r) => [pid, r]));
  const rankOf = (pid) => (rank.has(pid) ? rank.get(pid) : -1);
  for (const pid of sortIds(P, ids)) {
    const r = rank.get(pid);
    const cells = flat(st);
    let target = cells.findIndex((c) => truthy(c) && c.photos.some((x) => rankOf(x) > r));
    if (target < 0) {
      let last = -1;
      cells.forEach((c, f) => { if (truthy(c)) last = f; });
      target = last + 1;
    }
    while (target > 0 && cells[target - 1] === null) target -= 1; // an empty slot right before its place: take it
    st = insertAt(st, fmt, P, [pid], target);
  }
  return [st, fmt];
}

const CELLS_ARGS = 'cells must be a non-empty list of {page, slot, index?}';

function opUnplace(st, fmt, P, args) {
  const cells = get(args, 'cells');
  if (!Array.isArray(cells) || !cells.length || cells.length > consts().maxIds) throw new OpError('bad_args', CELLS_ARGS);
  const drop = new Map(); // "p,s" -> {p, s, idxs: Set of indexes, or null for the whole cell}, in first-seen order
  for (const c of cells) {
    if (!isDict(c)) throw new OpError('bad_args', CELLS_ARGS);
    const [p, s] = loc({ at: c }, 'at', st, fmt);
    const cell = st.pages[p].slots[s];
    if (cell === null) throw new OpError('slot_empty', 'nothing to remove there');
    const key = `${p},${s}`;
    if (isNone(get(c, 'index'))) {
      if (drop.has(key)) drop.get(key).idxs = null;
      else drop.set(key, { p, s, idxs: null });
      continue;
    }
    const idx = c.index;
    if (!isInt(idx)) throw new OpError('bad_args', 'index must be a whole number');
    if (!(idx >= 0 && idx < cell.photos.length)) throw new OpError('bad_index', 'index is outside the slot');
    if (!drop.has(key)) drop.set(key, { p, s, idxs: new Set([idx]) });
    else if (drop.get(key).idxs !== null) drop.get(key).idxs.add(idx);
  }
  const removed = [];
  for (const { p, s, idxs } of drop.values()) {
    const cell = st.pages[p].slots[s];
    const keep = idxs === null ? [] : cell.photos.filter((pid, k) => !idxs.has(k));
    removed.push(...cell.photos.filter((pid) => !keep.includes(pid)));
    st.pages[p].slots[s] = keep.length ? { ...cell, photos: keep } : null;
  }
  st.unplaced = sortedKeep(P, st.unplaced.concat(removed));
  return [st, fmt];
}

function opExclude(st, fmt, P, args) {
  const ids = idsArg(args, 'photos', P);
  const gone = new Set(ids);
  for (const page of st.pages) {
    page.slots.forEach((cell, j) => {
      if (truthy(cell) && cell.photos.some((pid) => gone.has(pid))) {
        const keep = cell.photos.filter((pid) => !gone.has(pid));
        page.slots[j] = keep.length ? { ...cell, photos: keep } : null;
      }
    });
  }
  st.unplaced = st.unplaced.filter((i) => !gone.has(i));
  st.excluded = sortedKeep(P, st.excluded.concat(ids));
  return [st, fmt];
}

function opInclude(st, fmt, P, args) {
  const ids = idsArg(args, 'photos', P);
  const pool = new Set(st.excluded);
  const bad = ids.filter((i) => !pool.has(i));
  if (bad.length) throw new OpError('not_excluded', `photo ${pySlice(bad[0], 0, 24)} is not excluded`);
  const back = new Set(ids);
  st.excluded = st.excluded.filter((i) => !back.has(i));
  st.unplaced = sortedKeep(P, st.unplaced.concat(ids));
  return [st, fmt];
}

function opCompact(st, fmt, P) {
  const n = fmt.slots.length;
  const units = flat(st).filter(truthy).map((c) => unit(c, false, P));
  const [cells, rest] = fill(units, albumSlots(fmt, st.pages.length), truthy(get(fmt, 'allow_two')), followsPhoto(fmt));
  setFlat(st, cells, n);
  if (rest.length) st.unplaced = sortedKeep(P, st.unplaced.concat(photosOf(rest))); // never more cells than slots
  return [st, fmt];
}

function opSetCell(st, fmt, P, args) {
  const { positions, rotations } = consts();
  const [p, s] = loc(args, 'at', st, fmt);
  let cell = st.pages[p].slots[s];
  if (cell === null) throw new OpError('slot_empty', 'the slot is empty');
  const pos = get(args, 'pos');
  const rot = get(args, 'rot');
  const split = get(args, 'split');
  if (!isNone(pos) && !positions.includes(pos)) throw new OpError('bad_args', 'pos must be center, start or end');
  if (!isNone(rot) && !(isInt(rot) && rotations.includes(rot))) {
    throw new OpError('bad_args', 'rot must be 0, 90, 180 or 270');
  }
  if (!isNone(split) && typeof split !== 'boolean') throw new OpError('bad_args', 'split must be true or false');
  if (split === true && cell.photos.length === 1) {
    if (!truthy(get(fmt, 'allow_two'))) throw new OpError('two_not_allowed', 'this format holds one photo per slot');
    const n = fmt.slots.length;
    const cells = flat(st);
    const f = p * n + s;
    let gi = -1;
    for (let k = f + 1; k < cells.length; k++) {
      if (truthy(cells[k])) {
        gi = k;
        break;
      }
    }
    if (gi < 0) throw new OpError('nothing_to_split', 'no placed photo after this slot');
    const donor = cells[gi];
    cell.photos.push(donor.photos[0]);
    const rest = donor.photos.slice(1);
    cells[gi] = rest.length ? { ...donor, photos: rest } : null;
    setFlat(st, cells, n);
    cell = st.pages[p].slots[s];
  } else if (split === false && cell.photos.length === 2) {
    st.unplaced = sortedKeep(P, st.unplaced.concat([cell.photos.pop()]));
  }
  if (!isNone(pos)) cell.pos = pos;
  if (!isNone(rot)) cell.rot = rot;
  return [st, fmt];
}

function opInsertSide(st, fmt, P, args) {
  const after = get(args, 'after');
  if (!isInt(after)) throw new OpError('bad_args', 'after must be a whole number');
  if (!(after >= -1 && after < st.pages.length)) throw new OpError('bad_index', 'after is outside the album');
  const { maxSides } = consts();
  if (st.pages.length + 1 > maxSides) throw new OpError('too_many_sides', `an album has at most ${maxSides} sides`);
  st.pages.splice(after + 1, 0, { slots: new Array(fmt.slots.length).fill(null) });
  return [st, { ...fmt, sides: st.pages.length }];
}

function opRemoveSide(st, fmt, P, args) {
  const idx = get(args, 'index');
  if (!isInt(idx)) throw new OpError('bad_args', 'index must be a whole number');
  if (!(idx >= 0 && idx < st.pages.length)) throw new OpError('bad_index', 'index is outside the album');
  if (st.pages[idx].slots.some(truthy)) throw new OpError('side_not_empty', 'only an empty side can be removed');
  if (st.pages.length === 1) throw new OpError('last_side', 'an album keeps at least one side');
  st.pages.splice(idx, 1);
  return [st, { ...fmt, sides: st.pages.length }];
}

const OPS = new Map([
  ['swap', opSwap],
  ['place', opPlace],
  ['place_by_date', opPlaceByDate],
  ['unplace', opUnplace],
  ['exclude', opExclude],
  ['include', opInclude],
  ['compact', opCompact],
  ['set_cell', opSetCell],
  ['insert_side', opInsertSide],
  ['remove_side', opRemoveSide],
]);

/**
 * The state with the placed photos of `ids` moved to where their (new) dates put them: each is taken out of its
 * cell (a two-photo cell keeps its other photo; an emptied slot stays empty), then all are placed again with the
 * place_by_date rule. Overflow goes to unplaced; ids that are not placed are ignored.
 */
export function moveByDate(state, fmt, photos, ids) {
  const P = index(photos);
  let st = copyState(state, fmt);
  const moving = new Set(ids.filter((i) => P.has(i))); // an id without a date entry could not be placed again
  let removed = [];
  for (const page of st.pages) {
    page.slots.forEach((cell, j) => {
      if (truthy(cell) && cell.photos.some((pid) => moving.has(pid))) {
        removed.push(...cell.photos.filter((pid) => moving.has(pid)));
        const keep = cell.photos.filter((pid) => !moving.has(pid));
        page.slots[j] = keep.length ? { ...cell, photos: keep } : null;
      }
    });
  }
  removed = unique(removed);
  if (!removed.length) return st;
  const gone = new Set(removed);
  st.unplaced = st.unplaced.filter((i) => !gone.has(i)).concat(removed);
  [st] = opPlaceByDate(st, fmt, P, { photos: removed });
  st.unplaced = sortedKeep(P, st.unplaced);
  return st;
}

/**
 * [newState, newFmt] after one edit; inputs are never mutated. newFmt differs from fmt only in "sides", and only for
 * insert_side / remove_side. Throws an OpError for anything invalid. Ops and their args:
 * swap {a, b}, place {photos, at}, place_by_date {photos}, unplace {cells: [{page, slot, index?}]},
 * exclude {photos}, include {photos}, compact {}, set_cell {at, pos?, rot?, split?}, insert_side {after},
 * remove_side {index}; a place is {page, slot}.
 */
export function applyOp(op, state, fmt, photos, args) {
  const fn = typeof op === 'string' ? OPS.get(op) : undefined;
  if (!fn) throw new OpError('unknown_op', `unknown operation ${pySlice(pyStr(op), 0, 32)}`);
  if (isNone(args)) args = {};
  if (!isDict(args)) throw new OpError('bad_args', 'arguments must be an object');
  const P = index(photos);
  const st = copyState(state, fmt);
  return fn(st, clone(fmt), P, args);
}

// ---------------------------------------------------------------- numbers for the UI

/** Counts for the editor's chip. sides_used = sides holding at least one photo. */
export function stats(state, photos, fmt) {
  const P = index(photos);
  const { heavyCrop } = consts();
  const slots = fmt.slots;
  const pages = get(state, 'pages', []);
  let filled = 0;
  let placed = 0;
  let heavy = 0;
  let low = 0;
  let sidesUsed = 0;
  for (const page of pages) {
    let used = false;
    get(page, 'slots', []).forEach((cell, j) => {
      if (!truthy(cell) || !truthy(get(cell, 'photos')) || j >= slots.length) return;
      filled += 1;
      used = true;
      const ids = cell.photos;
      const rot = get(cell, 'rot', 0) || 0;
      ids.forEach((pid, k) => {
        placed += 1;
        const ph = P.get(pid);
        const [pw, phh] = dims(ph, rot);
        if (pw <= 0 || phh <= 0) return;
        // a print that follows its photo is turned to it; the photo also covers the bleed it prints into
        const slot = printedBox(fmt, slotForPhoto(fmt, slots[j], pw, phh));
        const boxes = cellBoxes(slot, ids.length);
        const box = boxes[Math.min(k, boxes.length - 1)];
        if (cropRatio(get(ph, 'w'), get(ph, 'h'), rot, box.w, box.h) >= heavyCrop) heavy += 1;
        if (isLowRes(ph, rot, slot, ids.length, fmt)) low += 1;
      });
    });
    if (used) sidesUsed += 1;
  }
  return {
    slots: pages.length * slots.length,
    filled,
    photos_placed: placed,
    unplaced: get(state, 'unplaced', []).length,
    excluded: get(state, 'excluded', []).length,
    cropped_heavy: heavy,
    low_res: low,
    sides_used: sidesUsed,
  };
}
