// One album slot, up close (the editor's "Framing" sheet), and the cell geometry the editor draws every slot with.
//
// The pure helpers (cellInfo, objectPosition, cropAxis, posFromFraction, cropFrame, photoDateText) mirror what the
// desktop editor shows and what the export prints: a single print turns to its photo (formats.slotForPhoto), the
// crop and the effective resolution are measured on the printed box with its bleed (layout.printedBox, as
// layout.stats does), and `pos` keeps the start / centre / end of the photo AS IT LIES in the slot, after its `rot`
// (render.py rotates first, then crops). They take the loaded core/layout.js as an argument and touch no DOM, so the
// tests run them in Node.
//
// The sheet: the photo inside its slot's frame, the cut-away part dimmed around it; dragging the photo along the
// axis that loses pixels picks which part stays (snapped to the three positions the album format stores), plus
// rotate, one/two photos in the slot, take out to "Not placed", and exclude. Each change is one undoable edit,
// made through the editor's run(op, args); the sheet redraws from the album it gets back.
import { t, getLang, registerStrings } from '../i18n.js';
import { el, add, svgEl, icon, button, openSheet } from '../app.js';
import { data as formatsData, followsPhoto, isPx, slotForPhoto } from '../core/formats.js';

export const STRINGS = {
  ro: {
    'cell.where': 'Pagina {page} · locul {slot}',
    'cell.where_screen': 'Ecranul {page} · locul {slot}',
    'cell.photo_n': 'Poza {n}',
    'cell.pos_label': 'Ce parte a pozei rămâne',
    'cell.drag_h': 'Trage poza la stânga sau la dreapta ca să alegi ce parte rămâne.',
    'cell.drag_v': 'Trage poza în sus sau în jos ca să alegi ce parte rămâne.',
    'cell.no_crop': 'Poza încape întreagă: nu se taie nimic din ea.',
    'cell.pos_h.start': 'Stânga',
    'cell.pos_h.center': 'Mijloc',
    'cell.pos_h.end': 'Dreapta',
    'cell.pos_v.start': 'Sus',
    'cell.pos_v.center': 'Mijloc',
    'cell.pos_v.end': 'Jos',
    'cell.crop': 'Se taie {pct}% din poză.',
    'cell.crop_heavy': 'Se taie mult ({pct}%). Rotește poza sau pune-o într-un loc de altă formă.',
    'cell.low_print': 'Rezoluție mică: cam {dpi} dpi la tipar (recomandat cel puțin {min}). Poza poate ieși neclară.',
    'cell.low_screen': 'Rezoluție mică: poza are cam {pct}% din pixelii locului ei. Pe ecran poate arăta neclară.',
    'cell.taken': 'Făcută {date}',
    'cell.no_date': 'Fără dată',
    'cell.uncertain': 'Dată incertă: am luat-o din numele folderului sau din data fișierului.',
    'cell.undecodable': 'Telefonul acesta nu poate deschide poza (de obicei HEIC). Rămâne în album cu data ei, dar nu intră la export.',
    'cell.missing': 'Copia pozei s-a pierdut. Alege poza din nou la „Adaugă poze” și o refac.',
    'cell.rotate': 'Rotește 90°',
    'cell.split': 'Pune două poze în acest loc',
    'cell.merge': 'Lasă o singură poză aici',
    'cell.unplace': 'Scoate din album (la Nepuse)',
    'cell.unplace_one': 'Scoate doar poza {n}',
    'cell.exclude': 'Exclude din album',
    'cell.exclude_one': 'Exclude doar poza {n}',
    'cell.swap': 'Schimbă cu alt loc',
    'cell.done': 'Gata',
    'cell.gone': 'Locul acesta s-a golit.',
  },
  en: {
    'cell.where': 'Page {page} · slot {slot}',
    'cell.where_screen': 'Screen {page} · slot {slot}',
    'cell.photo_n': 'Photo {n}',
    'cell.pos_label': 'Which part of the photo stays',
    'cell.drag_h': 'Drag the photo left or right to choose which part stays.',
    'cell.drag_v': 'Drag the photo up or down to choose which part stays.',
    'cell.no_crop': 'The whole photo fits: nothing is cut off.',
    'cell.pos_h.start': 'Left',
    'cell.pos_h.center': 'Middle',
    'cell.pos_h.end': 'Right',
    'cell.pos_v.start': 'Top',
    'cell.pos_v.center': 'Middle',
    'cell.pos_v.end': 'Bottom',
    'cell.crop': '{pct}% of the photo is cut off.',
    'cell.crop_heavy': 'A lot is cut off ({pct}%). Rotate the photo or put it in a slot of another shape.',
    'cell.low_print': 'Low resolution: about {dpi} dpi in print (at least {min} recommended). It may come out blurry.',
    'cell.low_screen': 'Low resolution: the photo has about {pct}% of its slot\'s pixels. It may look blurry on screen.',
    'cell.taken': 'Taken {date}',
    'cell.no_date': 'No date',
    'cell.uncertain': 'Uncertain date: taken from the folder name or the file date.',
    'cell.undecodable': 'This phone cannot open the photo (usually HEIC). It stays in the album with its date but is left out of the export.',
    'cell.missing': 'The photo\'s copy was lost. Pick the photo again in "Add photos" and I will make it again.',
    'cell.rotate': 'Rotate 90°',
    'cell.split': 'Put two photos in this slot',
    'cell.merge': 'Keep one photo here',
    'cell.unplace': 'Take out of the album (to Not placed)',
    'cell.unplace_one': 'Take out only photo {n}',
    'cell.exclude': 'Exclude from the album',
    'cell.exclude_one': 'Exclude only photo {n}',
    'cell.swap': 'Swap with another slot',
    'cell.done': 'Done',
    'cell.gone': 'This slot is empty now.',
  },
};
registerStrings(STRINGS);

export const POSITIONS = Object.freeze(['start', 'center', 'end']);
// a crop smaller than this is no crop at all (rounding of mm sizes): no framing control is offered
export const CROP_EPS = 0.005;
// dates the editor marks "uncertain", as the desktop does (SPEC §3.2: folder name or file time)
const UNCERTAIN = new Set(['folder', 'file']);

// ---------------------------------------------------------------- icons the shell does not have

const ICONS = {
  undo: ['M9 14L4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  redo: ['M15 14l5-5-5-5', 'M20 9H9.5a5.5 5.5 0 0 0 0 11H13'],
  rotate: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 4v7h-7'],
  frame: ['M7 3v4H3', 'M17 3v4h4', 'M7 21v-4H3', 'M17 21v-4h4', 'M9.5 12h5'],
  split: ['M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z', 'M12 4v16'],
  merge: ['M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z'],
  unplace: ['M12 4v11', 'M7.5 10.5L12 15l4.5-4.5', 'M5 20h14'],
  exclude: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M5.6 5.6l12.8 12.8'],
  swap: ['M7 4L3.5 7.5 7 11', 'M3.5 7.5H18', 'M17 13l3.5 3.5L17 20', 'M20.5 16.5H6'],
  download: ['M12 4v11', 'M7.5 10.5L12 15l4.5-4.5', 'M5 19.5h14'],
  film: ['M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z', 'M8 4v16', 'M16 4v16', 'M4 9h4', 'M4 15h4', 'M16 9h4', 'M16 15h4'],
  compact: ['M4 6h16', 'M4 12h10', 'M4 18h6'],
  pageAdd: ['M6 3.5h8l4 4v13H6z', 'M12 10.5v6', 'M9 13.5h6'],
  pageRemove: ['M6 3.5h8l4 4v13H6z', 'M9 13.5h6'],
  grid: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
  calendar: ['M4.5 6.5A1.5 1.5 0 0 1 6 5h12a1.5 1.5 0 0 1 1.5 1.5V19a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 19z', 'M4.5 10h15', 'M8.5 3v4', 'M15.5 3v4'],
  restore: ['M4 12a8 8 0 1 0 2.3-5.7', 'M4 4v5h5'],
};

/** A 24 x 24 stroke icon drawn like the shell's (same classes, so the same CSS applies); else the shell's own icon. */
export function edIcon(name, size = 22) {
  if (!ICONS[name]) return icon(name, size);
  const s = svgEl('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'ico ico-' + name, 'aria-hidden': 'true', focusable: 'false' });
  for (const d of ICONS[name] || []) s.append(svgEl('path', { d }));
  return s;
}

// ---------------------------------------------------------------- pure geometry

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** The rotation of a cell as one of 0/90/180/270. */
export function normRot(rot) {
  const r = Math.trunc(num(rot)) % 360;
  return r < 0 ? r + 360 : r;
}

/** The photo's size as it lies in its slot, after turning by rot: [w, h] (0 when unknown). */
export function lyingSize(photo, rot) {
  const w = num(photo && photo.w);
  const h = num(photo && photo.h);
  return normRot(rot) % 180 === 90 ? [h, w] : [w, h];
}

/**
 * object-position on the UNTURNED image (an <img> that is then rotated by rot) that keeps the start / centre / end
 * of the photo as it lies in the slot. Same mapping as the desktop editor's.
 */
export function objectPosition(rot, pos) {
  const v = pos === 'start' ? 0 : pos === 'end' ? 100 : 50;
  const r = 100 - v;
  const k = normRot(rot);
  const [x, y] = k === 90 ? [v, r] : k === 180 ? [r, r] : k === 270 ? [r, v] : [v, v];
  return x + '% ' + y + '%';
}

/** Which axis loses pixels when a lyingW x lyingH photo covers a boxW x boxH box: "h" (left/right) or "v". */
export function cropAxis(lyingW, lyingH, boxW, boxH) {
  if (!(lyingW > 0 && lyingH > 0 && boxW > 0 && boxH > 0)) return 'v';
  return lyingW / lyingH > boxW / boxH ? 'h' : 'v';
}

/** The stored position for a drag that ends at `fraction` of the way from start (0) to end (1). */
export function posFromFraction(fraction) {
  const f = num(fraction);
  if (f < 1 / 3) return 'start';
  if (f > 2 / 3) return 'end';
  return 'center';
}

/** Where along the crop axis a stored position sits: start 0, center 0.5, end 1. */
export function fractionOfPos(pos) {
  return pos === 'start' ? 0 : pos === 'end' ? 1 : 0.5;
}

/**
 * The photo (as it lies) scaled to cover a frameW x frameH frame, and placed so that `fraction` of its overflow is
 * cut from the start side: {w, h, x, y, axis, travel}, x/y relative to the frame's top-left; travel = the overflow
 * in px along the axis (0: the photo fits exactly).
 */
export function cropFrame(lyingW, lyingH, frameW, frameH, fraction) {
  if (!(lyingW > 0 && lyingH > 0 && frameW > 0 && frameH > 0)) {
    return { w: frameW, h: frameH, x: 0, y: 0, axis: 'v', travel: 0 };
  }
  const s = Math.max(frameW / lyingW, frameH / lyingH);
  const w = lyingW * s;
  const h = lyingH * s;
  const axis = cropAxis(lyingW, lyingH, frameW, frameH);
  const f = Math.max(0, Math.min(1, num(fraction)));
  const ox = w - frameW;
  const oy = h - frameH;
  return {
    w, h, axis,
    x: axis === 'h' ? -ox * f : -ox / 2,
    y: axis === 'v' ? -oy * f : -oy / 2,
    travel: axis === 'h' ? ox : oy,
  };
}

/** A box `inner` (in page units) as percentages of `outer`: {left, top, width, height} numbers 0..100. */
export function percentBox(inner, outer) {
  const ow = num(outer.w) || 1;
  const oh = num(outer.h) || 1;
  return {
    left: ((num(inner.x) - num(outer.x)) / ow) * 100,
    top: ((num(inner.y) - num(outer.y)) / oh) * 100,
    width: (num(inner.w) / ow) * 100,
    height: (num(inner.h) / oh) * 100,
  };
}

/**
 * The box of the rotating layer inside a cell of cellW x cellH: a quarter turn swaps the layer's sides, and it is
 * centred so that, once rotated, it covers the cell exactly. Percentages of the cell.
 */
export function rotLayer(cellW, cellH, rot) {
  if (normRot(rot) % 180 !== 90 || !(cellW > 0 && cellH > 0)) return { left: 0, top: 0, width: 100, height: 100 };
  return {
    width: (cellH / cellW) * 100,
    height: (cellW / cellH) * 100,
    left: ((cellW - cellH) / 2 / cellW) * 100,
    top: ((cellH - cellW) / 2 / cellH) * 100,
  };
}

/** A photo index as a Map (the album stores a plain object in import order). */
export function photoIndex(photos) {
  if (photos instanceof Map) return photos;
  return new Map(Object.entries(photos && typeof photos === 'object' ? photos : {}));
}

/** The slot a cell is drawn at: a single print turns to its photo as it lies (the export prints it so). */
export function shownSlot(fmt, slot, cell, photos) {
  if (!followsPhoto(fmt) || !cell || !Array.isArray(cell.photos) || !cell.photos.length) return slot;
  const ph = photoIndex(photos).get(cell.photos[0]);
  if (!ph) return slot;
  const [w, h] = lyingSize(ph, cell.rot);
  return w > 0 && h > 0 ? slotForPhoto(fmt, slot, w, h) : slot;
}

/** True when the photo's date came from the folder name or the file time, or it has none. */
export function uncertainDate(photo) {
  return !!photo && (!photo.taken || UNCERTAIN.has(photo.date_source));
}

/**
 * Everything the editor draws for one filled slot, measured as layout.stats and the export measure it:
 *   {shown, rot, pos, n, items: [{id, photo, box, crop, axis, low, dpi, factor, uncertain, undecodable}],
 *    maxCrop, axis, low, uncertain, undecodable}
 * `shown` is the slot as drawn (page units); each item's `box` is its part of the slot (page units); crop is the
 * share cut away (0..1), dpi (print) or factor (screen) the effective resolution, low the layout.isLowRes flag.
 * `layout` is the loaded core/layout.js (its constants come from formats.json).
 */
export function cellInfo(layout, fmt, slot, cell, photos) {
  const P = photoIndex(photos);
  const ids = cell && Array.isArray(cell.photos) ? cell.photos : [];
  const rot = normRot(cell && cell.rot);
  const pos = POSITIONS.includes(cell && cell.pos) ? cell.pos : 'center';
  const shown = shownSlot(fmt, slot, cell, P);
  const n = ids.length;
  const boxes = layout.cellBoxes(shown, n);
  const printed = layout.printedBox(fmt, shown);
  const pboxes = layout.cellBoxes(printed, n);
  const screen = isPx(fmt);
  let maxCrop = 0;
  let axis = 'v';
  const items = ids.map((id, k) => {
    const photo = P.get(id) || null;
    const box = boxes[Math.min(k, boxes.length - 1)];
    const pb = pboxes[Math.min(k, pboxes.length - 1)];
    const item = { id, photo, box, crop: 0, axis: 'v', low: false, dpi: null, factor: null, uncertain: false, undecodable: false };
    if (!photo) return item;
    const [lw, lh] = lyingSize(photo, rot);
    item.uncertain = uncertainDate(photo);
    item.undecodable = !!photo.undecodable;
    if (lw > 0 && lh > 0) {
      item.crop = layout.cropRatio(photo.w, photo.h, rot, pb.w, pb.h);
      item.axis = cropAxis(lw, lh, box.w, box.h);
      // as layout.stats: the resolution is judged on the first box of the printed slot
      item.low = layout.isLowRes(photo, rot, printed, n, fmt);
      const factor = layout.pixelFactor(photo, rot, printed, n);
      if (screen) item.factor = factor;
      else item.dpi = layout.effectiveDpi(photo, rot, printed, n);
    }
    if (item.crop > maxCrop) {
      maxCrop = item.crop;
      axis = item.axis;
    }
    return item;
  });
  return {
    shown, rot, pos, n, items, maxCrop, axis,
    low: items.some((i) => i.low),
    uncertain: items.some((i) => i.uncertain),
    undecodable: items.some((i) => i.undecodable),
  };
}

const MONTHS = {
  ro: ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie', 'august', 'septembrie', 'octombrie', 'noiembrie', 'decembrie'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};

/**
 * A photo's naive local date ("2024-07-14T10:22:31") as text, read from its digits (never through Date, whose
 * parsing would apply a time zone): "14 iulie 2024, 10:22"; a month or a year only when date_prec says so.
 */
export function photoDateText(photo, lang = getLang()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String((photo && photo.taken) || ''));
  if (!m) return '';
  const l = lang === 'en' ? 'en' : 'ro';
  const y = m[1];
  const mo = MONTHS[l][Number(m[2]) - 1];
  if (!mo) return '';
  const prec = photo.date_prec;
  if (prec === 'year') return y;
  if (prec === 'month') return `${mo} ${y}`;
  const day = `${Number(m[3])} ${mo} ${y}`;
  const timed = m[4] !== undefined && photo.date_source !== 'folder';
  return timed ? `${day}, ${m[4]}:${m[5]}` : day;
}

/** Whole percent, never 0 for a real crop. */
export function cropPct(crop) {
  return Math.max(1, Math.round(num(crop) * 100));
}

// ---------------------------------------------------------------- the sheet

/**
 * Opens the framing sheet for the slot at {page, slot}.
 *   getProject()          the album as it is now
 *   layout                the loaded core/layout.js
 *   thumbUrl(id)          Promise<string|null>: an object URL of the photo's thumbnail (null: missing)
 *   run(op, args)         Promise<project|null>: one undoable edit through the editor (null when it failed)
 *   onSwap()              the "swap with another slot" choice: the editor keeps the slot selected
 * Returns {close}.
 */
export function openCellSheet({ getProject, layout, thumbUrl, run, onSwap, at }) {
  const project0 = getProject();
  const screen = isPx(project0.format);
  const where = t(screen ? 'cell.where_screen' : 'cell.where', { page: at.page + 1, slot: at.slot + 1 });
  const sheet = openSheet({ title: where });
  sheet.dialog.classList.add('cs-sheet');
  let index = 0;        // which photo of a two-photo slot the preview shows
  let busy = false;

  async function act(op, args, { close = false } = {}) {
    if (busy) return;
    busy = true;
    sheet.body.classList.add('busy');
    try {
      const p = await run(op, args);
      if (!p) return;
      if (close) sheet.close();
      else draw();
    } finally {
      busy = false;
      sheet.body.classList.remove('busy');
    }
  }

  function draw() {
    const project = getProject();
    const fmt = project.format;
    const page = project.pages[at.page];
    const cell = page && page.slots[at.slot];
    sheet.body.textContent = '';
    if (!cell || !Array.isArray(cell.photos) || !cell.photos.length) {
      add(sheet.body, el('p', 'sheet-text', t('cell.gone')), button(t('cell.done'), { kind: 'secondary', onClick: () => sheet.close() }));
      return;
    }
    const info = cellInfo(layout, fmt, fmt.slots[at.slot], cell, project.photos);
    if (index >= info.n) index = 0;
    const item = info.items[index];

    if (info.n > 1) {
      const seg = el('div', 'seg cs-tabs');
      seg.setAttribute('role', 'tablist');
      info.items.forEach((it, k) => {
        const b = button(t('cell.photo_n', { n: k + 1 }), { kind: 'seg-btn' + (k === index ? ' on' : '') });
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', k === index ? 'true' : 'false');
        b.addEventListener('click', () => { index = k; draw(); });
        seg.append(b);
      });
      sheet.body.append(seg);
    }

    sheet.body.append(preview(info, item));
    sheet.body.append(facts(info, item, fmt));

    // the actions
    const acts = el('div', 'cs-actions');
    const item2 = (label, iconName, fn, cls = '') => {
      const b = button(label, { kind: 'sheet-item' + (cls ? ' ' + cls : '') });
      b.prepend(edIcon(iconName, 20));
      b.addEventListener('click', fn);
      acts.append(b);
      return b;
    };
    const atArg = { page: at.page, slot: at.slot };
    item2(t('cell.rotate'), 'rotate', () => act('set_cell', { at: atArg, rot: (info.rot + 90) % 360 }));
    if (fmt.allow_two) {
      if (info.n === 1) item2(t('cell.split'), 'split', () => act('set_cell', { at: atArg, split: true }));
      else item2(t('cell.merge'), 'merge', () => act('set_cell', { at: atArg, split: false }));
    }
    item2(t('cell.swap'), 'swap', () => { sheet.close(); if (onSwap) onSwap(); });
    if (info.n > 1) {
      item2(t('cell.unplace_one', { n: index + 1 }), 'unplace', () => act('unplace', { cells: [{ ...atArg, index }] }));
    }
    item2(t('cell.unplace'), 'unplace', () => act('unplace', { cells: [atArg] }, { close: true }));
    const exclLabel = info.n > 1 ? t('cell.exclude_one', { n: index + 1 }) : t('cell.exclude');
    item2(exclLabel, 'exclude', () => act('exclude', { photos: info.n > 1 ? [item.id] : [...cell.photos] }, { close: info.n === 1 }), 'danger-text');
    sheet.body.append(acts);
    sheet.body.append(button(t('cell.done'), { kind: 'primary', onClick: () => sheet.close() }));
  }

  /** The photo in its frame, the cut-away part dimmed, draggable along the crop axis. */
  function preview(info, item) {
    const wrap = el('div', 'cs-preview');
    const st = el('div', 'cs-stage');
    wrap.append(st);
    const photo = item.photo;
    const [lw, lh] = photo ? lyingSize(photo, info.rot) : [0, 0];
    const box = item.box;
    const crops = item.crop > CROP_EPS && lw > 0 && lh > 0;
    const help = el('p', 'cs-help');
    const segWrap = el('div', 'cs-pos');

    if (!photo || item.undecodable) {
      st.classList.add('placeholder');
      const ph = el('div', 'cs-placeholder');
      add(ph, edIcon('exclude', 28), el('span', '', photo ? String(photo.kind || '').toUpperCase() || photo.name : ''));
      st.append(ph);
      help.textContent = photo ? t('cell.undecodable') : '';
      add(wrap, help);
      return wrap;
    }

    // the frame: the box's aspect, as large as the stage allows, leaving room to see what is cut away
    const STAGE_W = sheet.body.clientWidth || Math.min(window.innerWidth - 32, 520);
    const STAGE_H = Math.round(Math.min(window.innerHeight * 0.36, 320));
    st.style.height = STAGE_H + 'px';
    const room = crops ? 0.72 : 0.92;
    const k = Math.min((STAGE_W * room) / box.w, (STAGE_H * room) / box.h);
    const fw = box.w * k;
    const fh = box.h * k;
    const fx = (STAGE_W - fw) / 2;
    const fy = (STAGE_H - fh) / 2;
    let fraction = fractionOfPos(info.pos);
    let g = cropFrame(lw, lh, fw, fh, fraction);

    const ghost = el('div', 'cs-ghost');     // the whole photo, dimmed
    const frame = el('div', 'cs-frame');     // the part that is printed
    frame.style.left = fx + 'px';
    frame.style.top = fy + 'px';
    frame.style.width = fw + 'px';
    frame.style.height = fh + 'px';
    const inFrame = el('div', 'cs-inframe');
    frame.append(inFrame);
    const imgs = [mkImg(), mkImg()];
    ghost.append(imgs[0]);
    inFrame.append(imgs[1]);
    add(st, ghost, frame);
    thumbUrl(item.id).then((url) => {
      if (url) for (const i of imgs) i.src = url;
      else { st.classList.add('missing'); help.textContent = t('cell.missing'); }
    }).catch((err) => console.warn('[albumist] thumbnail not read', err));

    function mkImg() {
      const i = el('img', 'cs-img');
      i.alt = '';
      i.draggable = false;
      if (info.rot) i.style.transform = 'rotate(' + info.rot + 'deg)';
      return i;
    }
    function place() {
      // the lying photo's box relative to the stage, then the <img> (unturned) centred on it and rotated
      const lx = fx + g.x;
      const ly = fy + g.y;
      const turned = info.rot % 180 === 90;
      const iw = turned ? g.h : g.w;
      const ih = turned ? g.w : g.h;
      const cx = lx + g.w / 2;
      const cy = ly + g.h / 2;
      const set = (img, ox, oy) => {
        img.style.width = iw + 'px';
        img.style.height = ih + 'px';
        img.style.left = (cx - iw / 2 - ox) + 'px';
        img.style.top = (cy - ih / 2 - oy) + 'px';
      };
      set(imgs[0], 0, 0);
      set(imgs[1], fx, fy);
    }
    place();

    if (!crops) {
      help.textContent = t('cell.no_crop');
      add(wrap, help);
      return wrap;
    }

    const axis = g.axis;
    help.textContent = t(axis === 'h' ? 'cell.drag_h' : 'cell.drag_v');
    st.classList.add('drag-' + axis);
    st.setAttribute('role', 'img');
    st.setAttribute('aria-label', t('cell.pos_label') + ': ' + t('cell.pos_' + axis + '.' + info.pos));

    // the three positions as buttons too (and for screen readers)
    const seg = el('div', 'seg');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', t('cell.pos_label'));
    for (const p of POSITIONS) {
      const b = button(t('cell.pos_' + axis + '.' + p), { kind: 'seg-btn' + (p === info.pos ? ' on' : '') });
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', p === info.pos ? 'true' : 'false');
      b.dataset.pos = p;
      b.addEventListener('click', () => { if (p !== info.pos) act('set_cell', { at: { page: at.page, slot: at.slot }, pos: p }); });
      seg.append(b);
    }
    segWrap.append(seg);

    // drag: the photo follows the finger along the axis, then snaps to the nearest of the three positions
    let drag = null;
    st.addEventListener('pointerdown', (e) => {
      if (busy || g.travel <= 0) return;
      drag = { id: e.pointerId, start: axis === 'h' ? e.clientX : e.clientY, from: fraction };
      st.setPointerCapture(e.pointerId);
      st.classList.add('dragging');
    });
    st.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = (axis === 'h' ? e.clientX : e.clientY) - drag.start;
      // moving the photo right shows more of its left side: the fraction cut from the start goes down
      fraction = Math.max(0, Math.min(1, drag.from - d / g.travel));
      g = cropFrame(lw, lh, fw, fh, fraction);
      place();
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      st.classList.remove('dragging');
      const p = posFromFraction(fraction);
      fraction = fractionOfPos(p);
      g = cropFrame(lw, lh, fw, fh, fraction);
      st.classList.add('snapping');
      place();
      setTimeout(() => st.classList.remove('snapping'), 220);
      if (p !== info.pos) act('set_cell', { at: { page: at.page, slot: at.slot }, pos: p });
    };
    st.addEventListener('pointerup', end);
    st.addEventListener('pointercancel', end);
    add(wrap, segWrap, help);
    return wrap;
  }

  function facts(info, item, fmt) {
    const box = el('div', 'cs-facts');
    const photo = item.photo;
    if (!photo) return box;
    const name = el('p', 'cs-name', photo.name || '');
    const date = photoDateText(photo);
    const when = el('p', 'cs-date', date ? t('cell.taken', { date }) : t('cell.no_date'));
    add(box, name, when);
    if (item.uncertain) box.append(el('p', 'cs-flag date', t('cell.uncertain')));
    if (item.crop > CROP_EPS) {
      const heavy = item.crop >= thresholds().heavyCrop;
      box.append(el('p', 'cs-flag' + (heavy ? ' crop' : ' subtle'), t(heavy ? 'cell.crop_heavy' : 'cell.crop', { pct: cropPct(item.crop) })));
    }
    if (item.low) {
      const text = isPx(fmt)
        ? t('cell.low_screen', { pct: Math.round((item.factor || 0) * 100) })
        : t('cell.low_print', { dpi: Math.round(item.dpi || 0), min: thresholds().lowDpi });
      box.append(el('p', 'cs-flag low', text));
    }
    return box;
  }

  draw();
  return { close: sheet.close, redraw: draw };
}

/** The flag thresholds of the loaded formats.json (layout.py's): heavy crop share, low print dpi, low screen factor. */
export function thresholds() {
  const l = formatsData().layout;
  return { heavyCrop: l.heavy_crop, lowDpi: l.low_dpi, lowFactor: l.low_factor };
}
