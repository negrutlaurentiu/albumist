// Port of the pure parts of app/albumist/render.py: millimetres to pixels, the split of a two-photo slot, the crop
// box, the page and screen rectangles, the print slot of a "follow the photo" format, the export file names and
// album.txt. export/render.js draws the pixels with a canvas; everything that decides WHERE pixels go and what a file
// is called lives here, so it can be checked against Python (tests/golden/geometry.json, replayed by
// tests/parity/run.mjs).
//
// Python semantics come from pyrt.js: round() is banker's rounding, % and // follow the divisor's sign, strings are
// sliced and measured by code point, and str.strip() uses Python's whitespace.

import { pyRound, pyMod, pyFloorDiv, pyLen, pySlice, pyStrip, pyRstrip } from './pyrt.js';
import { isPx, followsPhoto, slotForPhoto } from './formats.js';

/**
 * render.py's constants, as tools/gen_mobile_data.py writes them to data/formats.json ("render").
 * tests/geometry.test.mjs fails when this copy and the generated file differ, and gen_mobile_data.py --check fails
 * when the generated file and render.py differ, so neither side can drift silently.
 */
export const RENDER = Object.freeze({
  mm_per_inch: 25.4,
  gap_mm: 2.0,
  low_dpi: 150,
  low_factor: 0.8,
  screen_dpi: 72,
  jpeg_quality: 92,
  positions: Object.freeze(['center', 'start', 'end']),
  words: Object.freeze({
    ro: Object.freeze({
      page: 'Pagina', slot: 'loc', file: 'Fișier original', date: 'Data', slot_col: 'Loc', format: 'Format',
      exported: 'Exportat', skipped: 'Sărite', low_res: 'Rezoluție mică', missing: 'lipsește',
      unreadable: 'nu poate fi citită', uncertain: '(dată incertă)', corrected: '(corectată)', screen: 'Ecran',
      screen_px: 'din pixelii locului de pe ecran',
    }),
    en: Object.freeze({
      page: 'Page', slot: 'slot', file: 'Original file', date: 'Date', slot_col: 'Slot', format: 'Format',
      exported: 'Exported', skipped: 'Skipped', low_res: 'Low resolution', missing: 'missing',
      unreadable: 'unreadable', uncertain: '(uncertain date)', corrected: '(corrected)', screen: 'Screen',
      screen_px: "of the screen slot's pixels",
    }),
  }),
  unsafe_chars: '"*/:<>?\\|',
  max_stem: 180,
  max_stem_bytes: 240,
  bleed_edge_mm: 0.01,
  max_photo_pixels: 500000000,
});

const UNSAFE = new Set(Array.from(RENDER.unsafe_chars));

// ---------------------------------------------------------------- Python values

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** A dict in Python's sense: a plain object (not null, not an array, not a Map). */
function isDict(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Map);
}

/** Python's truth value: empty strings, lists and dicts are false, as are 0, None and False. */
function truthy(v) {
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map) return v.size > 0;
  if (isDict(v)) return Object.keys(v).length > 0;
  return Boolean(v);
}

/** d.get(key, dflt). */
function get(d, key, dflt = null) {
  return isDict(d) && hasOwn(d, key) ? d[key] : dflt;
}

/** photos_by_id.get(pid): the photo index is a Map (Python's insertion order) or a plain object. */
export function photoById(photos, id) {
  if (photos instanceof Map) return photos.has(id) ? photos.get(id) : null;
  return isDict(photos) && hasOwn(photos, id) ? photos[id] : null;
}

const DIGITS = '(?:[0-9](?:_?[0-9])*)';
const FLOAT_TEXT = new RegExp(`^[+-]?(?:(?:${DIGITS}(?:\\.${DIGITS}?)?|\\.${DIGITS})(?:[eE][+-]?${DIGITS})?)$`);
const FLOAT_WORD = /^([+-]?)(inf|infinity|nan)$/i;

/**
 * Python's float(v) for the values a project file can hold: numbers, booleans and numeric text (surrounding
 * whitespace and digit-group underscores allowed). Anything else throws, as Python raises TypeError / ValueError.
 * Python also reads non-ASCII digits ("٣"); a project never stores those, so they throw here.
 */
export function pyFloatOf(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const s = pyStrip(v);
    if (FLOAT_TEXT.test(s)) return Number(s.replace(/_/g, ''));
    const m = FLOAT_WORD.exec(s);
    if (m) return m[2].toLowerCase() === 'nan' ? NaN : (m[1] === '-' ? -Infinity : Infinity);
    throw new Error(`could not convert string to float: '${v}'`);
  }
  throw new TypeError('float() argument must be a string or a real number');
}

/** f"{n:03d}" */
function pad3(n) {
  return n < 0 ? '-' + String(-n).padStart(2, '0') : String(n).padStart(3, '0');
}

/** len(s.encode("utf-8", "surrogatepass")): a lone surrogate takes 3 bytes, like any other BMP code point. */
function utf8Bytes(s) {
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/** posixpath.basename */
function basename(p) {
  return p.slice(p.lastIndexOf('/') + 1);
}

/** posixpath.splitext(p)[0]: leading dots of the last component are not an extension (".hidden" stays). */
function splitextRoot(p) {
  const sep = p.lastIndexOf('/');
  const dot = p.lastIndexOf('.');
  if (dot > sep) {
    for (let i = sep + 1; i < dot; i++) if (p[i] !== '.') return p.slice(0, dot);
  }
  return p;
}

// ---------------------------------------------------------------- geometry

/** mm_to_px: millimetres -> whole pixels at dpi, rounded half up. The one rounding rule for every size and edge. */
export function mmToPx(mm, dpi) {
  return Math.floor((mm * dpi) / RENDER.mm_per_inch + 0.5) + 0;
}

/** render._px: a pixel length or position (screen albums) -> whole pixels, rounded half up. */
function px(v) {
  return Math.floor(pyFloatOf(v) + 0.5) + 0;
}

/**
 * split_rects: a w x h rectangle cut into n equal parts along its long side (side by side when w >= h, stacked
 * otherwise) with gap pixels between them, as [left, top, right, bottom] boxes that tile it exactly.
 */
export function splitRects(w, h, n, gap) {
  if (n <= 1) return [[0, 0, w, h]];
  const across = w >= h;
  const total = (across ? w : h) - (n - 1) * gap;
  const rects = [];
  for (let i = 0; i < n; i++) {
    const a = pyFloorDiv(i * total, n) + i * gap;
    const b = pyFloorDiv((i + 1) * total, n) + i * gap;
    rects.push(across ? [a, 0, b, h] : [0, a, w, b]);
  }
  return rects;
}

/** crop_box: the largest box of a w x h image with the aspect of tw x th, kept at its start, centre or end. */
export function cropBox(w, h, tw, th, pos) {
  if (th === 0 || h === 0) throw new RangeError('division by zero');
  const target = tw / th;
  if (w / h > target) { // too wide: cut left/right
    const cw = h * target;
    const x = pos === 'start' ? 0 : pos === 'end' ? w - cw : (w - cw) / 2;
    return [x, 0, x + cw, h];
  }
  if (target === 0) throw new RangeError('division by zero');
  const ch = w / target; // too tall (or exact): cut top/bottom
  const y = pos === 'start' ? 0 : pos === 'end' ? h - ch : (h - ch) / 2;
  return [0, y, w, y + ch];
}

/** render._norm_rot: the nearest quarter turn, 0..270; a value that is not a number gives 0. */
export function normRot(rot) {
  let f;
  try {
    f = pyFloatOf(rot);
  } catch {
    return 0; // Python: TypeError / ValueError -> 0
  }
  if (!Number.isFinite(f)) return 0; // Python: nan -> ValueError -> 0 (inf raises OverflowError there; 0 here)
  const q = pyRound(f / 90.0);
  if (Math.abs(q) > Number.MAX_SAFE_INTEGER / 90) { // exact like Python's int arithmetic
    const r = (BigInt(q) * 90n) % 360n;
    return Number(r < 0n ? r + 360n : r);
  }
  return pyMod(q * 90, 360);
}

/** render._norm_pos */
export function normPos(pos) {
  return RENDER.positions.includes(pos) ? pos : 'center';
}

/** render._per_photo: `pos`/`rot` are one value per slot; a list (one per photo) is accepted too. */
export function perPhoto(value, i) {
  if (Array.isArray(value)) return i < value.length ? value[i] : null;
  return value;
}

// ---------------------------------------------------------------- names

/** render._safe: path separators, reserved and control characters become "_"; no trailing dots or spaces. */
export function safeName(text) {
  let out = '';
  for (const c of text) {
    const cp = c.codePointAt(0);
    out += UNSAFE.has(c) || cp < 32 || cp === 127 ? '_' : c;
  }
  out = pyRstrip(pyStrip(out), '. '); // Windows drops trailing dots/spaces
  return out || '_';
}

/** render._stem(photo, fallback): the photo's file name without its extension. */
export function stem(photo, fallback) {
  if (!truthy(photo)) return fallback;
  let name = get(photo, 'name');
  if (!truthy(name)) {
    const rel = get(photo, 'rel');
    name = basename(truthy(rel) ? pyStr(rel) : '');
  }
  if (!truthy(name)) name = fallback;
  return splitextRoot(String(name)) || fallback;
}

function words(lang) {
  if (!hasOwn(RENDER.words, lang)) throw new Error(`KeyError: '${lang}'`);
  return RENDER.words[lang];
}

/**
 * slot_file_name: "Pagina 001 - loc 2 - IMG_1234.jpg" (ro) / "Page 001 - slot 2 - IMG_1234.jpg" (en), the photo
 * names cut so the name fits maxStem characters and every file system's 255-byte limit.
 */
export function slotFileName(lang, pageNo, slotNo, stems, maxStem = RENDER.max_stem) {
  const w = words(lang);
  let s = pySlice(safeName(`${w.page} ${pad3(pageNo)} - ${w.slot} ${slotNo} - ${stems.join(' + ')}`), 0, maxStem);
  while (utf8Bytes(s) > RENDER.max_stem_bytes) s = pySlice(s, 0, -1);
  return pyRstrip(s, '. ') + '.jpg';
}

/** page_file_name: "Pagina 001.jpg" / "Page 001.jpg" */
export function pageFileName(lang, pageNo) {
  return `${words(lang).page} ${pad3(pageNo)}.jpg`;
}

/** screen_file_name: "Ecran 001.jpg" / "Screen 001.jpg" */
export function screenFileName(lang, pageNo) {
  return `${words(lang).screen} ${pad3(pageNo)}.jpg`;
}

/**
 * render._txt_date: the photo's date as album.txt prints it, "2010-07-14 09:12:40", or only "2010-07" / "2010" when
 * the date knows no more than the month or the year (date_prec), so no day is invented.
 */
export function txtDate(photo) {
  const raw = get(photo, 'taken');
  const taken = truthy(raw) ? raw : '';
  if (typeof taken !== 'string') return '';
  const prec = get(photo, 'date_prec');
  if (prec === 'year' && pyLen(taken) >= 4) return pySlice(taken, 0, 4);
  if (prec === 'month' && pyLen(taken) >= 7) return pySlice(taken, 0, 7);
  return taken.replaceAll('T', ' ');
}

// ---------------------------------------------------------------- page and slot rectangles

/** render._photobook_rects: the page canvas (page + 2 x bleed at dpi) and every slot's pixel box on it. */
export function photobookRects(fmt, dpi, bleed) {
  const pageW = pyFloatOf(fmt.page.w);
  const pageH = pyFloatOf(fmt.page.h);
  const cw = mmToPx(pageW + 2 * bleed, dpi);
  const ch = mmToPx(pageH + 2 * bleed, dpi);
  const eps = RENDER.bleed_edge_mm;
  const rects = [];
  for (const s of truthy(fmt.slots) ? fmt.slots : []) {
    const x = pyFloatOf(s.x), y = pyFloatOf(s.y), w = pyFloatOf(s.w), h = pyFloatOf(s.h);
    // edges are rounded (not sizes), so neighbouring slots never overlap or open a hairline; a slot that touches the
    // page edge runs on into the bleed so it prints edge to edge after trimming
    const left = x <= eps ? 0 : mmToPx(x + bleed, dpi);
    const top = y <= eps ? 0 : mmToPx(y + bleed, dpi);
    const right = x + w >= pageW - eps ? cw : mmToPx(x + w + bleed, dpi);
    const bottom = y + h >= pageH - eps ? ch : mmToPx(y + h + bleed, dpi);
    rects.push([left, top, right, bottom]);
  }
  return [[cw, ch], rects];
}

/** render._screen_rects: a screen side is exactly the page's pixels; slot edges are rounded and kept on it. */
export function screenRects(fmt) {
  const cw = Math.max(1, px(fmt.page.w));
  const ch = Math.max(1, px(fmt.page.h));
  const rects = [];
  for (const s of truthy(fmt.slots) ? fmt.slots : []) {
    const x = pyFloatOf(s.x), y = pyFloatOf(s.y);
    const left = Math.min(Math.max(px(x), 0), cw);
    const top = Math.min(Math.max(px(y), 0), ch);
    const right = Math.min(Math.max(px(x + pyFloatOf(s.w)), left), cw);
    const bottom = Math.min(Math.max(px(y + pyFloatOf(s.h)), top), ch);
    rects.push([left, top, right, bottom]);
  }
  return [[cw, ch], rects];
}

/** The ids of a cell's photos (only text entries count, as in render.py). */
function cellIds(cell) {
  const photos = get(cell, 'photos');
  return Array.isArray(photos) ? photos.filter((p) => typeof p === 'string') : [];
}

/**
 * render._print_slot: the slot a pockets cell is printed at. A format that follows each photo's orientation turns it
 * to the photo as it lies in the slot (its index size turned by rot), as layout.stats and the editor do.
 */
export function printSlot(fmt, slot, cell, photos) {
  if (!followsPhoto(fmt)) return slot;
  const ids = cellIds(cell);
  const photo = ids.length ? photoById(photos, ids[0]) : null;
  if (!isDict(photo)) return slot;
  let w, h;
  try {
    const pw = get(photo, 'w');
    const ph = get(photo, 'h');
    w = pyFloatOf(truthy(pw) ? pw : 0);
    h = pyFloatOf(truthy(ph) ? ph : 0);
  } catch {
    return slot; // Python: TypeError / ValueError -> the slot as it is
  }
  if (normRot(perPhoto(get(cell, 'rot', 0), 0)) % 180 === 90) [w, h] = [h, w];
  return slotForPhoto(fmt, slot, w, h);
}

// ---------------------------------------------------------------- the export's files

/** render._cells: [pageIndex, slotIndex, cell] for every slot holding at least one photo id. */
export function cells(project, fmt) {
  const nSlots = (truthy(get(fmt, 'slots')) ? fmt.slots : []).length;
  const out = [];
  const pages = get(project, 'pages');
  (truthy(pages) ? pages : []).forEach((page, pi) => {
    const slots = get(truthy(page) ? page : {}, 'slots');
    (truthy(slots) ? slots : []).slice(0, nSlots).forEach((cell, si) => {
      if (isDict(cell) && cellIds(cell).length) out.push([pi, si, cell]);
    });
  });
  return out;
}

/** The parts of render.export_project that do not depend on the photos' pixels: dpi, bleed, gap, kind. */
export function exportSettings(fmt) {
  const screen = isPx(fmt);
  const dpi = Math.trunc(pyFloatOf(truthy(get(fmt, 'dpi')) ? fmt.dpi : 300));
  const bleed = pyFloatOf(truthy(get(fmt, 'bleed_mm')) ? fmt.bleed_mm : 0);
  return {
    px: screen,
    kind: get(fmt, 'kind', 'pockets'),
    dpi,
    bleed,
    // two photos sharing a slot: 2 mm apart in print; 2 px on a screen (as the editor draws it, layout.cell_boxes)
    gap: screen ? Math.max(1, pyRound(RENDER.gap_mm)) : mmToPx(RENDER.gap_mm, dpi),
  };
}

/**
 * Every file render.export_project would write, before any photo is opened, in its order:
 *   {kind: 'side', page, file, size: [w, h], dpi, draws}   photobook page or screen (one file per side)
 *   {kind: 'slot', page, slot, size: [w, h], dpi, draws}   pockets print (one file per slot; the name depends on
 *                                                          which photos are drawn: slotFileName)
 * draws: {photo, stem, slot, rect: [l, t, r, b], rot, pos} for each photo with a box of at least 1 x 1 px, or
 * {photo, stem, slot, skipped: 'missing'} when the id is not in the photo index. page and slot are 0-based; dpi is the tag
 * the file is written with (screen: 72). A side job without any drawable photo writes no file.
 */
export function exportJobs(project, photos, lang) {
  const fmt = get(project, 'format') || {};
  const { px: screen, kind, dpi, bleed, gap } = exportSettings(fmt);
  const slots = truthy(get(fmt, 'slots')) ? fmt.slots : [];
  const all = cells(project, fmt);
  const l = lang === 'en' ? 'en' : 'ro';

  const draws = (rect, cell, si) => {
    const [left, top, right, bottom] = rect;
    const ids = cellIds(cell);
    const parts = splitRects(right - left, bottom - top, ids.length, gap);
    const out = [];
    ids.forEach((pid, i) => {
      const [a, b, c, d] = parts[i];
      if (c - a < 1 || d - b < 1) return;
      const photo = photoById(photos, pid);
      if (photo === null || photo === undefined) {
        out.push({ photo: pid, stem: pid, slot: si, skipped: 'missing' });
        return;
      }
      out.push({
        photo: pid, stem: stem(photo, pid), slot: si, rect: [left + a, top + b, left + c, top + d],
        rot: normRot(perPhoto(get(cell, 'rot', 0), i)), pos: normPos(perPhoto(get(cell, 'pos', 'center'), i)),
      });
    });
    return out;
  };

  const jobs = [];
  if (screen || kind === 'photobook') {
    const [size, rects] = screen ? screenRects(fmt) : photobookRects(fmt, dpi, bleed);
    const pages = [...new Set(all.map(([pi]) => pi))].sort((a, b) => a - b);
    for (const pi of pages) {
      const ds = all.filter(([p2]) => p2 === pi).flatMap(([, si, cell]) => draws(rects[si], cell, si));
      jobs.push({
        kind: 'side', page: pi, file: screen ? screenFileName(l, pi + 1) : pageFileName(l, pi + 1),
        size: [...size], dpi: screen ? RENDER.screen_dpi : dpi, draws: ds,
      });
    }
  } else {
    for (const [pi, si, cell] of all) {
      const slot = printSlot(fmt, slots[si], cell, photos);
      const w = mmToPx(pyFloatOf(slot.w) + 2 * bleed, dpi);
      const h = mmToPx(pyFloatOf(slot.h) + 2 * bleed, dpi);
      jobs.push({ kind: 'slot', page: pi, slot: si, size: [w, h], dpi, draws: draws([0, 0, w, h], cell, si) });
    }
  }
  return jobs;
}

/** The low-resolution note render.py makes for a photo whose crop is srcW source pixels across a tw-pixel box. */
export function lowRes(srcW, tw, dpi, screen) {
  const factor = srcW / tw; // source pixels per output pixel (the crop has the box's aspect, so one axis tells)
  if (screen) return factor < RENDER.low_factor ? { factor: pyRound(factor, 2) } : null;
  return factor * dpi < RENDER.low_dpi ? { dpi: pyRound(factor * dpi) } : null;
}

/**
 * export_project without the pixels (the golden's export_plan): every file it writes, its size and dpi, and where
 * each photo goes, with the crop box on the photo's index size turned by rot, assuming every photo loads.
 */
export function exportPlan(project, photos, lang) {
  const l = lang === 'en' ? 'en' : 'ro';
  const { px: screen } = exportSettings(get(project, 'format') || {});
  const out = [];
  for (const job of exportJobs(project, photos, l)) {
    const draws = job.draws.map((d) => {
      if (d.skipped) return { photo: d.photo, skipped: d.skipped };
      const photo = photoById(photos, d.photo);
      let w = photo.w, h = photo.h;
      if (d.rot === 90 || d.rot === 270) [w, h] = [h, w];
      const [left, top, right, bottom] = d.rect;
      const tw = right - left, th = bottom - top;
      const box = cropBox(w, h, tw, th, d.pos);
      return {
        photo: d.photo, stem: d.stem, rect: d.rect, rot: d.rot, pos: d.pos, crop: box,
        low_res: lowRes(box[2] - box[0], tw, job.dpi, screen),
      };
    });
    const drawn = draws.filter((d) => d.rect);
    if (!drawn.length) continue;
    const file = job.kind === 'side' ? job.file : slotFileName(l, job.page + 1, job.slot + 1, drawn.map((d) => d.stem));
    out.push({ file, size: job.size, dpi: job.dpi, draws });
  }
  return out;
}

// ---------------------------------------------------------------- album.txt

/** datetime.now().strftime('%Y-%m-%d %H:%M') of a Date (local time) or of [y, mo, d, h, mi]. */
function stamp(now) {
  const p2 = (n) => String(n).padStart(2, '0');
  if (Array.isArray(now)) {
    const [y, mo, d, h = 0, mi = 0] = now;
    return `${String(y).padStart(4, '0')}-${p2(mo)}-${p2(d)} ${p2(h)}:${p2(mi)}`;
  }
  return `${String(now.getFullYear()).padStart(4, '0')}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} `
    + `${p2(now.getHours())}:${p2(now.getMinutes())}`;
}

/** str(v) for the values album.txt prints. */
function pyStr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  return String(v);
}

/**
 * render._album_txt: the list that goes next to the exported files.
 *   result: {listing: [[pageNo, slotNo, photo]], skipped: [{page, slot, name, reason}],
 *            low_res: [{page, slot, name, dpi | factor}], px}
 * page/slot numbers are 1-based. now: a Date (local time) or [y, mo, d, h, mi].
 */
export function albumTxt(project, fmt, lang, result, now = new Date()) {
  const l = lang === 'en' ? 'en' : 'ro';
  const w = words(l);
  const name = get(fmt, 'name');
  let fmtName;
  if (isDict(name)) fmtName = get(name, l) || get(name, 'ro') || get(name, 'en');
  else fmtName = truthy(name) ? name : '';
  const page = get(fmt, 'page') || {};
  const detail = result.px
    ? `${px(get(page, 'w', 0))}×${px(get(page, 'h', 0))} px`
    : `${pyStr(get(fmt, 'dpi', 300))} dpi`;
  const projectName = get(project, 'name');
  const lines = [
    pyRstrip(`Albumist — ${truthy(projectName) ? projectName : ''}`),
    `${w.format}: ${truthy(fmtName) ? fmtName : pyStr(get(fmt, 'id', ''))} · ${detail}`,
    `${w.exported}: ${stamp(now)}`,
    '',
    [w.page, w.slot_col, w.file, w.date].join('\t'),
  ];
  for (const [pageNo, slotNo, photo] of result.listing || []) {
    let taken = txtDate(photo);
    const source = get(photo, 'date_source');
    if (taken && (source === 'folder' || source === 'file')) taken += ' ' + w.uncertain;
    else if (taken && (source === 'user' || source === 'user_folder' || source === 'user_shift')) {
      taken += ' ' + w.corrected;
    }
    const rel = get(photo, 'rel');
    const pname = get(photo, 'name');
    const file = truthy(rel) ? rel : truthy(pname) ? pname : '';
    lines.push(`${pad3(pageNo)}\t${slotNo}\t${file}\t${taken || '-'}`);
  }
  const skipped = result.skipped || [];
  if (skipped.length) {
    lines.push('', `${w.skipped}:`);
    for (const s of skipped) lines.push(`${pad3(s.page)}\t${s.slot}\t${s.name}\t${w[s.reason]}`);
  }
  const low = result.low_res || [];
  if (low.length && result.px) {
    lines.push('', `${w.low_res} (< ${pyRound(RENDER.low_factor * 100)}% ${w.screen_px}):`);
    for (const s of low) lines.push(`${pad3(s.page)}\t${s.slot}\t${s.name}\t${pyRound(s.factor * 100)}%`);
  } else if (low.length) {
    lines.push('', `${w.low_res} (< ${RENDER.low_dpi} dpi):`);
    for (const s of low) lines.push(`${pad3(s.page)}\t${s.slot}\t${s.name}\t${s.dpi} dpi`);
  }
  return lines.join('\n') + '\n';
}
