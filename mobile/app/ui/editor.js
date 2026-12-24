// The album editor (#/album/<id>): every page side drawn to scale in one vertical list, each slot showing its photo
// cropped as it will print, and the editing a phone needs:
// - tap a photo, then tap another slot: the two swap (an empty slot takes the photo);
// - tap a photo twice, or "Framing": the slot's sheet (ui/cell-sheet.js) to rotate, pick which part stays, put two
//   photos in it, take it out or exclude it;
// - the "Not placed" tray at the bottom: tap a photo there, then a slot (an empty slot takes it, a filled one makes
//   room for it, as the desktop's place does); tap an empty slot first and then the photo; "place by date" for one
//   photo or a selection in the tray sheet, where excluded photos come back too;
// - add or remove an empty page, arrange the whole album again, close the gaps, undo and redo.
// Every edit is one call to store/project.js's mutate (core/layout.js's applyOp, the desktop's op names), so the
// result is the desktop's and each edit is one undo step. Thumbnails come from store/opfs.js as object URLs, loaded
// when a page comes near the screen and revoked when the screen closes.
import { t, registerStrings } from '../i18n.js';
import {
  el, add, appBar, button, loadingBlock, stateBlock, errorText, toast, need, openSheet, confirmSheet, formatName, isScreen,
} from '../app.js';
import { onAccess } from '../import/gallery.js';
import {
  cellInfo, objectPosition, percentBox, rotLayer, edIcon, openCellSheet, cropPct, photoIndex, thresholds,
} from './cell-sheet.js';
import { missingBanners } from './missing-photos.js';

export const STRINGS = {
  ro: {
    'ed.not_found': 'Albumul acesta nu mai există',
    'ed.not_found_text': 'Poate l-ai șters. Pozele din galeria telefonului sunt neatinse.',
    'ed.load_error': 'Nu am putut deschide albumul',
    'ed.undo': 'Anulează',
    'ed.redo': 'Refă',
    'ed.more': 'Mai multe',
    'ed.menu_title': 'Albumul „{name}”',
    'ed.export': 'Exportă',
    'ed.add': 'Adaugă poze',
    'ed.arrange': 'Aranjează din nou',
    'ed.arrange_confirm_title': 'Aranjez din nou tot albumul?',
    'ed.arrange_confirm': 'Pun toate pozele din nou în ordinea datei, de la prima pagină. Mutările, rotirile și încadrările tale se pierd, dar poți apăsa Anulează imediat după.',
    'ed.arranged': 'Am aranjat din nou albumul.',
    'ed.compact': 'Strânge golurile',
    'ed.compacted': 'Am strâns golurile.',
    'ed.video': 'Fă un film (MP4)',
    'ed.excluded_menu': 'Poze excluse ({n})',
    'ed.page': 'Pagina {n}',
    'ed.screen': 'Ecranul {n}',
    'ed.side_empty': 'goală',
    'ed.screen_empty': 'gol',
    'ed.page_actions': 'Pagina {n}',
    'ed.screen_actions': 'Ecranul {n}',
    'ed.page_more': 'Ce faci cu pagina {n}',
    'ed.screen_more': 'Ce faci cu ecranul {n}',
    'ed.insert_before': 'Adaugă o pagină goală înainte',
    'ed.insert_after': 'Adaugă o pagină goală după',
    'ed.insert_before_screen': 'Adaugă un ecran gol înainte',
    'ed.insert_after_screen': 'Adaugă un ecran gol după',
    'ed.insert_end': 'Adaugă o pagină la sfârșit',
    'ed.insert_end_screen': 'Adaugă un ecran la sfârșit',
    'ed.remove_side': 'Șterge pagina goală',
    'ed.remove_screen': 'Șterge ecranul gol',
    'ed.clear_side': 'Scoate pozele de pe pagină',
    'ed.clear_screen': 'Scoate pozele de pe ecran',
    'ed.side_added': 'Am adăugat o pagină goală.',
    'ed.screen_added': 'Am adăugat un ecran gol.',
    'ed.side_removed': 'Am șters pagina.',
    'ed.screen_removed': 'Am șters ecranul.',
    'ed.stats_slots': { one: '{filled} din {n} loc plin', few: '{filled} din {n} locuri pline', other: '{filled} din {n} de locuri pline' },
    'ed.stats_unplaced': { zero: 'toate pozele sunt în album', one: 'o poză nepusă', few: '{n} poze nepuse', other: '{n} de poze nepuse' },
    'ed.chip_crop': { one: 'una tăiată mult', few: '{n} tăiate mult', other: '{n} tăiate mult' },
    'ed.chip_low': { one: 'una cu rezoluție mică', few: '{n} cu rezoluție mică', other: '{n} cu rezoluție mică' },
    'ed.chip_next': 'Arată-mi-le pe rând',
    'ed.empty_title': 'Albumul nu are încă poze',
    'ed.empty_text': 'Adaugă poze din galerie; le așez în ordinea în care s-au întâmplat.',
    'ed.where': 'Pagina {page} · locul {slot}',
    'ed.where_screen': 'Ecranul {page} · locul {slot}',
    'ed.slot_label': '{where}: {name}',
    'ed.slot_empty_label': '{where}: loc gol',
    'ed.badge_crop': 'taie {pct}%',
    'ed.badge_low': 'rez. mică',
    'ed.badge_date': 'dată?',
    'ed.badge_missing': 'lipsă',
    'ed.badge_crop_title': 'Se taie {pct}% din poză.',
    'ed.badge_low_title': 'Rezoluție mică: poza poate ieși neclară.',
    'ed.badge_date_title': 'Dată incertă: luată din numele folderului sau din data fișierului.',
    'ed.unplaced': 'Nepuse',
    'ed.unplaced_open': 'Vezi toate pozele nepuse ({n})',
    'ed.sel_hint': 'Atinge alt loc ca să le schimbi',
    'ed.tray_hint': 'Atinge un loc din album ca s-o pui acolo',
    'ed.target_hint': 'Alege poza pentru acest loc',
    'ed.target_none': 'Nu ai poze nepuse. Adaugă poze sau scoate una din album.',
    'ed.cancel_sel': 'Renunță',
    'ed.rotate': 'Rotește',
    'ed.frame': 'Încadrare',
    'ed.split': 'Două',
    'ed.merge': 'Una',
    'ed.unplace': 'Scoate',
    'ed.exclude': 'Exclude',
    'ed.place_by_date': 'Pune după dată',
    'ed.unplaced_toast': { one: 'Am scos poza; o găsești la Nepuse.', few: 'Am scos {n} poze; le găsești la Nepuse.', other: 'Am scos {n} de poze; le găsești la Nepuse.' },
    'ed.excluded_toast': { one: 'Am exclus poza. O readaugi din „Poze excluse”.', few: 'Am exclus {n} poze. Le readaugi din „Poze excluse”.', other: 'Am exclus {n} de poze. Le readaugi din „Poze excluse”.' },
    'ed.placed_toast': { one: 'Am pus poza în album.', few: 'Am pus {n} poze în album.', other: 'Am pus {n} de poze în album.' },
    'ed.included_toast': { one: 'Poza e din nou la Nepuse.', few: '{n} poze sunt din nou la Nepuse.', other: '{n} de poze sunt din nou la Nepuse.' },
    'ed.overflow_toast': 'Albumul e plin: ce nu a încăput a rămas la Nepuse. Adaugă o pagină sau scoate alte poze.',
    'ed.conflict': 'Albumul s-a schimbat între timp, așa că am încărcat ultima lui variantă. Mai încearcă o dată.',
    'tray.title': 'Pozele din afara albumului',
    'tray.tab_unplaced': 'Nepuse ({n})',
    'tray.tab_excluded': 'Excluse ({n})',
    'tray.hint_unplaced': 'Atinge pozele ca să le alegi, apoi pune-le în album după dată.',
    'tray.hint_excluded': 'Pozele excluse nu apar în album. Alege-le pe cele pe care le vrei înapoi.',
    'tray.select_all': 'Alege tot',
    'tray.select_none': 'Deselectează',
    'tray.selected': { zero: 'Nicio poză aleasă', one: 'O poză aleasă', few: '{n} poze alese', other: '{n} de poze alese' },
    'tray.include': 'Readaugă',
    'tray.empty_unplaced': 'Toate pozele sunt în album.',
    'tray.empty_excluded': 'Nicio poză exclusă. Când excluzi o poză, o găsești aici.',
    'ed.err.unknown_op': 'Operația nu se poate face aici.',
    'ed.err.bad_args': 'Operația nu se poate face aici.',
    'ed.err.bad_state': 'Albumul are o problemă internă. Ieși și deschide-l din nou.',
    'ed.err.bad_index': 'Locul ales nu mai există în album.',
    'ed.err.unknown_photo': 'Poza nu mai e în album.',
    'ed.err.not_unplaced': 'Poza e deja în album.',
    'ed.err.not_excluded': 'Poza nu e exclusă.',
    'ed.err.slot_empty': 'Locul e gol.',
    'ed.err.two_not_allowed': 'Acest format ține o singură poză într-un loc.',
    'ed.err.nothing_to_split': 'Nu există o poză după acest loc pe care s-o aduc aici.',
    'ed.err.side_not_empty': 'Pagina nu e goală; scoate întâi pozele de pe ea.',
    'ed.err.last_side': 'Albumul trebuie să aibă cel puțin o pagină.',
    'ed.err.too_many_sides': 'Albumul a ajuns la numărul maxim de pagini.',
    'ed.err.nothing_to_undo': 'Nu mai e nimic de anulat.',
    'ed.err.nothing_to_redo': 'Nu mai e nimic de refăcut.',
    'ed.err.project_not_found': 'Albumul nu mai există.',
    'ed.err.import_running': 'Încă adaug poze în acest album. Încearcă după ce termin.',
  },
  en: {
    'ed.not_found': 'This album no longer exists',
    'ed.not_found_text': 'It may have been deleted. The photos in your phone\'s gallery are untouched.',
    'ed.load_error': 'Could not open the album',
    'ed.undo': 'Undo',
    'ed.redo': 'Redo',
    'ed.more': 'More',
    'ed.menu_title': 'Album “{name}”',
    'ed.export': 'Export',
    'ed.add': 'Add photos',
    'ed.arrange': 'Arrange again',
    'ed.arrange_confirm_title': 'Arrange the whole album again?',
    'ed.arrange_confirm': 'Every photo goes back in date order, from the first page. Your moves, rotations and framing are lost, but you can press Undo right after.',
    'ed.arranged': 'The album is arranged again.',
    'ed.compact': 'Close the gaps',
    'ed.compacted': 'Gaps closed.',
    'ed.video': 'Make a video (MP4)',
    'ed.excluded_menu': 'Excluded photos ({n})',
    'ed.page': 'Page {n}',
    'ed.screen': 'Screen {n}',
    'ed.side_empty': 'empty',
    'ed.screen_empty': 'empty',
    'ed.page_actions': 'Page {n}',
    'ed.screen_actions': 'Screen {n}',
    'ed.page_more': 'Page {n} options',
    'ed.screen_more': 'Screen {n} options',
    'ed.insert_before': 'Add an empty page before',
    'ed.insert_after': 'Add an empty page after',
    'ed.insert_before_screen': 'Add an empty screen before',
    'ed.insert_after_screen': 'Add an empty screen after',
    'ed.insert_end': 'Add a page at the end',
    'ed.insert_end_screen': 'Add a screen at the end',
    'ed.remove_side': 'Delete this empty page',
    'ed.remove_screen': 'Delete this empty screen',
    'ed.clear_side': 'Take the photos off this page',
    'ed.clear_screen': 'Take the photos off this screen',
    'ed.side_added': 'Added an empty page.',
    'ed.screen_added': 'Added an empty screen.',
    'ed.side_removed': 'Page deleted.',
    'ed.screen_removed': 'Screen deleted.',
    'ed.stats_slots': { one: '{filled} of {n} slot filled', other: '{filled} of {n} slots filled' },
    'ed.stats_unplaced': { zero: 'every photo is in the album', one: '1 photo not placed', other: '{n} photos not placed' },
    'ed.chip_crop': { one: '1 heavily cropped', other: '{n} heavily cropped' },
    'ed.chip_low': { one: '1 low resolution', other: '{n} low resolution' },
    'ed.chip_next': 'Show them one by one',
    'ed.empty_title': 'The album has no photos yet',
    'ed.empty_text': 'Add photos from your gallery; I lay them out in the order they happened.',
    'ed.where': 'Page {page} · slot {slot}',
    'ed.where_screen': 'Screen {page} · slot {slot}',
    'ed.slot_label': '{where}: {name}',
    'ed.slot_empty_label': '{where}: empty slot',
    'ed.badge_crop': 'cut {pct}%',
    'ed.badge_low': 'low res',
    'ed.badge_date': 'date?',
    'ed.badge_missing': 'missing',
    'ed.badge_crop_title': '{pct}% of the photo is cut off.',
    'ed.badge_low_title': 'Low resolution: the photo may come out blurry.',
    'ed.badge_date_title': 'Uncertain date: taken from the folder name or the file date.',
    'ed.unplaced': 'Not placed',
    'ed.unplaced_open': 'See every photo not placed ({n})',
    'ed.sel_hint': 'Tap another slot to swap them',
    'ed.tray_hint': 'Tap a place in the album to put it there',
    'ed.target_hint': 'Pick the photo for this slot',
    'ed.target_none': 'There are no photos left to place. Add photos or take one out of the album.',
    'ed.cancel_sel': 'Cancel',
    'ed.rotate': 'Rotate',
    'ed.frame': 'Framing',
    'ed.split': 'Two',
    'ed.merge': 'One',
    'ed.unplace': 'Take out',
    'ed.exclude': 'Exclude',
    'ed.place_by_date': 'Place by date',
    'ed.unplaced_toast': { one: 'Photo taken out; find it under Not placed.', other: '{n} photos taken out; find them under Not placed.' },
    'ed.excluded_toast': { one: 'Photo excluded. Bring it back from "Excluded photos".', other: '{n} photos excluded. Bring them back from "Excluded photos".' },
    'ed.placed_toast': { one: 'Photo placed in the album.', other: '{n} photos placed in the album.' },
    'ed.included_toast': { one: 'The photo is back under Not placed.', other: '{n} photos are back under Not placed.' },
    'ed.overflow_toast': 'The album is full: what did not fit stays under Not placed. Add a page or take other photos out.',
    'ed.conflict': 'The album changed in the meantime, so I loaded its latest version. Please try once more.',
    'tray.title': 'Photos outside the album',
    'tray.tab_unplaced': 'Not placed ({n})',
    'tray.tab_excluded': 'Excluded ({n})',
    'tray.hint_unplaced': 'Tap photos to select them, then place them in the album by date.',
    'tray.hint_excluded': 'Excluded photos do not show in the album. Select the ones you want back.',
    'tray.select_all': 'Select all',
    'tray.select_none': 'Clear',
    'tray.selected': { zero: 'Nothing selected', one: '1 selected', other: '{n} selected' },
    'tray.include': 'Bring back',
    'tray.empty_unplaced': 'Every photo is in the album.',
    'tray.empty_excluded': 'No excluded photos. When you exclude a photo, you find it here.',
    'ed.err.unknown_op': 'That cannot be done here.',
    'ed.err.bad_args': 'That cannot be done here.',
    'ed.err.bad_state': 'The album has an internal problem. Close it and open it again.',
    'ed.err.bad_index': 'That place no longer exists in the album.',
    'ed.err.unknown_photo': 'That photo is no longer in the album.',
    'ed.err.not_unplaced': 'The photo is already in the album.',
    'ed.err.not_excluded': 'The photo is not excluded.',
    'ed.err.slot_empty': 'The slot is empty.',
    'ed.err.two_not_allowed': 'This format holds one photo per slot.',
    'ed.err.nothing_to_split': 'There is no photo after this slot to bring here.',
    'ed.err.side_not_empty': 'The page is not empty; take its photos off first.',
    'ed.err.last_side': 'The album needs at least one page.',
    'ed.err.too_many_sides': 'The album has reached the largest number of pages.',
    'ed.err.nothing_to_undo': 'Nothing left to undo.',
    'ed.err.nothing_to_redo': 'Nothing left to redo.',
    'ed.err.project_not_found': 'The album no longer exists.',
    'ed.err.import_running': 'Still adding photos to this album. Try again once I finish.',
  },
};
registerStrings(STRINGS);

// ---------------------------------------------------------------- pure helpers (unit-tested)

/** The i18n key for an edit that failed (layout's OpError and the store's StoreError carry `key`), or null. */
export function errorKey(err) {
  const key = err && typeof err.key === 'string' ? err.key : null;
  if (!key) return null;
  if (key === 'stale_version') return 'ed.conflict';
  if (key === 'storage_full') return 'err.storage_full';
  return Object.prototype.hasOwnProperty.call(STRINGS.ro, 'ed.err.' + key) ? 'ed.err.' + key : null;
}

const sameAt = (a, b) => !!a && !!b && a.page === b.page && a.slot === b.slot;

/**
 * What a tap does, given what is selected. `sel` is null, {type: 'slot', page, slot} (a placed photo),
 * {type: 'tray', id} (a photo in "Not placed") or {type: 'target', page, slot} (an empty slot waiting for a photo).
 * `target` is {type: 'slot', page, slot, filled} or {type: 'tray', id}.
 * Returns {op?, args?, open?: 'cell' | 'target-none', next}: the edit to make (layout.applyOp names), a sheet to
 * open, and the selection afterwards.
 */
export function tapAction(sel, target, { unplaced = 1 } = {}) {
  if (!target) return { next: sel };
  if (target.type === 'tray') {
    if (sel && sel.type === 'target') {
      return { op: 'place', args: { photos: [target.id], at: { page: sel.page, slot: sel.slot } }, next: null };
    }
    if (sel && sel.type === 'tray' && sel.id === target.id) return { next: null };
    return { next: { type: 'tray', id: target.id } };
  }
  const at = { page: target.page, slot: target.slot };
  if (sel && sel.type === 'tray') return { op: 'place', args: { photos: [sel.id], at }, next: null };
  if (sel && sel.type === 'slot') {
    if (sameAt(sel, at)) return { open: 'cell', at, next: null };
    return { op: 'swap', args: { a: { page: sel.page, slot: sel.slot }, b: at }, next: null };
  }
  if (target.filled) return { next: { type: 'slot', ...at } };
  if (sel && sel.type === 'target' && sameAt(sel, at)) return { next: null };
  if (unplaced <= 0) return { open: 'target-none', next: null };
  return { next: { type: 'target', ...at } };
}

/** The numbers of the summary line, from layout.stats (as the desktop's chip) plus the excluded count. */
export function summaryOf(layout, project) {
  const st = layout.stats(
    { pages: project.pages || [], unplaced: project.unplaced || [], excluded: project.excluded || [] },
    photoIndex(project.photos), project.format,
  );
  return {
    filled: st.filled, slots: st.slots, unplaced: (project.unplaced || []).length,
    excluded: (project.excluded || []).length, cropped: st.cropped_heavy, low: st.low_res, placed: st.photos_placed,
  };
}

/** Every slot flagged `kind` ("crop": cut by the heavy-crop share or more; "low": low resolution), in album order. */
export function flaggedSlots(layout, project, kind) {
  const fmt = project.format;
  const P = photoIndex(project.photos);
  const heavy = thresholds().heavyCrop;
  const out = [];
  (project.pages || []).forEach((page, i) => {
    (page.slots || []).forEach((cell, s) => {
      if (!cell || !Array.isArray(cell.photos) || !cell.photos.length || s >= fmt.slots.length) return;
      const info = cellInfo(layout, fmt, fmt.slots[s], cell, P);
      const hit = kind === 'crop' ? info.items.some((it) => it.crop >= heavy) : info.low;
      if (hit) out.push({ page: i, slot: s });
    });
  });
  return out;
}

/** True when a page side holds no photo. */
export function sideIsEmpty(page) {
  return !(page && Array.isArray(page.slots) && page.slots.some((c) => c && Array.isArray(c.photos) && c.photos.length));
}

/** What a side's drawing depends on: rebuild it only when this changes. */
export function sideSignature(project, i) {
  const page = project.pages[i];
  const P = photoIndex(project.photos);
  const meta = (page.slots || []).map((c) => (c && Array.isArray(c.photos) ? c.photos.map((id) => {
    const p = P.get(id);
    return p ? [p.w, p.h, p.taken || null, p.date_source || null, !!p.undecodable, p.kind || null, p.name || ''] : 0;
  }) : 0));
  return JSON.stringify([i, page.slots, meta]);
}

/** The ids of a cell's photos that are new in `after` compared with `before`'s unplaced list (what got placed). */
export function placedOf(ids, unplacedAfter) {
  const left = new Set(unplacedAfter || []);
  return ids.filter((id) => !left.has(id));
}

// ---------------------------------------------------------------- the screen

const ID_SLOT = (p, s) => p + ':' + s;

export async function mount(root, ctx) {
  const id = ctx.params.id;
  const bar = appBar({ title: t('app.title'), back: () => ctx.goBack('#/') });
  const main = el('main', 'content ed');
  add(root, bar, main);
  main.append(loadingBlock());

  let store, opfs, pictures, layout, project;
  try {
    [store, opfs, pictures] = await Promise.all([import('../store/project.js'), import('../store/opfs.js'), import('../store/photos.js')]);
    layout = await need(store, 'getLayout', 'store/project.js')();
    project = await need(store, 'loadProject', 'store/project.js')(id);
  } catch (err) {
    console.error('[albumist] album not loaded', id, err);
    if (!ctx.alive()) return undefined;
    main.textContent = '';
    main.append(stateBlock({
      iconName: 'alert', tone: 'error', title: t('ed.load_error'), text: errorText(err),
      actions: [{ label: t('common.retry'), kind: 'primary', iconName: 'refresh', fn: ctx.retry }],
    }));
    return undefined;
  }
  if (!ctx.alive()) return undefined;
  main.textContent = '';
  if (!project) {
    main.append(stateBlock({
      iconName: 'info', title: t('ed.not_found'), text: t('ed.not_found_text'),
      actions: [{ label: t('route.home'), kind: 'primary', fn: () => ctx.go('#/', { replace: true }) }],
    }));
    return undefined;
  }

  const base = '#/album/' + encodeURIComponent(project.id);
  const screen = isScreen(project.format);
  const cleanups = [];
  let sel = null;
  let busy = false;
  let hist = { undo: 0, redo: 0 };
  let P = photoIndex(project.photos);
  const missing = new Set();          // photos whose thumbnail is gone (evicted storage)
  let away = new Set();               // photos that show, but whose original is out of reach (store/photos.js)

  // ---- thumbnails: object URLs made on demand, revoked when the screen closes
  const thumbs = new Map();           // id -> Promise<url | null>
  const ready = new Map();            // id -> url, once known
  function thumbUrl(pid) {
    if (!thumbs.has(pid)) {
      thumbs.set(pid, opfs.readThumb(project.id, pid).then((blob) => {
        const url = blob ? URL.createObjectURL(blob) : null;
        if (url) ready.set(pid, url);
        else missing.add(pid);
        return url;
      }).catch((err) => {
        console.warn('[albumist] thumbnail not read', pid, err);
        thumbs.delete(pid);
        return null;
      }));
    }
    return thumbs.get(pid);
  }
  cleanups.push(() => { for (const url of ready.values()) URL.revokeObjectURL(url); ready.clear(); thumbs.clear(); });

  function fillImages(scope) {
    for (const img of scope.querySelectorAll('img[data-photo]:not([src])')) {
      const pid = img.dataset.photo;
      const known = ready.get(pid);
      if (known) { img.src = known; continue; }
      thumbUrl(pid).then((url) => {
        if (url) img.src = url;
        else {
          const holder = img.closest('.ed-cell, .tray-item, .tray-tile');
          if (holder) holder.classList.add('missing');
        }
      });
    }
  }
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      fillImages(e.target);
    }
  }, { rootMargin: '900px 0px 900px 0px' });
  cleanups.push(() => io.disconnect());

  // ---- the top bar
  const undoBtn = iconButton('undo', t('ed.undo'), () => doHistory('undo'));
  const redoBtn = iconButton('redo', t('ed.redo'), () => doHistory('redo'));
  const moreBtn = iconButton('more', t('ed.more'), () => openMenu());
  const top = appBar({
    title: project.name, sub: formatName(project.format), back: () => ctx.goBack('#/'), actions: [undoBtn, redoBtn, moreBtn],
  });
  bar.replaceWith(top);

  // ---- the body
  const banner = el('div', 'ed-banner-slot');
  const summary = el('section', 'ed-summary');
  summary.setAttribute('aria-live', 'polite');
  const sides = el('ol', 'ed-sides');
  sides.setAttribute('aria-label', project.name);
  const addEnd = button(t(screen ? 'ed.insert_end_screen' : 'ed.insert_end'), { kind: 'ghost', cls: 'ed-add-end' });
  addEnd.prepend(edIcon('pageAdd', 20));
  addEnd.addEventListener('click', () => run('insert_side', { after: project.pages.length - 1 }, {
    after: () => toast(t(screen ? 'ed.screen_added' : 'ed.side_added')),
  }));
  add(main, el('h1', 'visually-hidden', project.name), banner, summary, sides, addEnd);
  const dock = el('div', 'ed-dock');
  root.append(dock);
  // the shell's toasts sit above a bottom bar; this dock is taller, so tell the stylesheet its height
  const docRoot = document.documentElement;
  const ro = new ResizeObserver(() => docRoot.style.setProperty('--ed-dock-h', Math.round(dock.offsetHeight) + 'px'));
  ro.observe(dock);
  cleanups.push(() => { ro.disconnect(); docRoot.style.removeProperty('--ed-dock-h'); });

  if (!Object.keys(project.photos || {}).length) {
    main.textContent = '';
    main.append(stateBlock({
      iconName: 'imagePlus', title: t('ed.empty_title'), text: t('ed.empty_text'),
      actions: [{ label: t('ed.add'), kind: 'primary', iconName: 'imagePlus', fn: () => ctx.go(base + '/add') }],
    }));
    dock.remove();
    undoBtn.disabled = true;
    redoBtn.disabled = true;
    return () => { for (const fn of cleanups) fn(); };
  }

  // ---------------------------------------------------------------- drawing

  const slotEls = new Map();
  let sideEls = [];                   // [{li, sig}]

  function sideLabel(i) { return t(screen ? 'ed.screen' : 'ed.page', { n: i + 1 }); }
  function whereText(at) { return t(screen ? 'ed.where_screen' : 'ed.where', { page: at.page + 1, slot: at.slot + 1 }); }

  function buildSide(i) {
    const fmt = project.format;
    const page = project.pages[i];
    const li = el('li', 'ed-side');
    li.dataset.page = String(i);
    const head = el('div', 'ed-side-head');
    const label = el('span', 'ed-side-label', sideLabel(i));
    head.append(label);
    if (sideIsEmpty(page)) head.append(el('span', 'ed-side-empty', t(screen ? 'ed.screen_empty' : 'ed.side_empty')));
    const more = iconButton('more', t(screen ? 'ed.screen_more' : 'ed.page_more', { n: i + 1 }), () => sideMenu(i));
    more.classList.add('ed-side-more');
    head.append(more);
    const pw = Number(fmt.page.w);
    const ph = Number(fmt.page.h);
    const sheet = el('div', 'ed-page ' + (screen ? 'screen' : fmt.kind === 'photobook' ? 'photobook' : 'pockets'));
    sheet.style.setProperty('--ar', String(pw / ph));
    sheet.style.aspectRatio = pw + ' / ' + ph;
    const pageBox = { x: 0, y: 0, w: pw, h: ph };
    fmt.slots.forEach((slot, s) => {
      const d = buildSlot(i, s, slot, page.slots[s], pageBox);
      sheet.append(d);
      slotEls.set(ID_SLOT(i, s), d);
    });
    add(li, head, sheet);
    return li;
  }

  function buildSlot(i, s, slot, cell, pageBox) {
    const fmt = project.format;
    const d = el('div', 'ed-slot');
    d.dataset.page = String(i);
    d.dataset.slot = String(s);
    d.tabIndex = 0;
    d.setAttribute('role', 'button');
    const at = { page: i, slot: s };
    const filled = cell && Array.isArray(cell.photos) && cell.photos.length > 0;
    if (!filled) {
      setBox(d, percentBox(slot, pageBox));
      d.classList.add('empty');
      d.setAttribute('aria-label', t('ed.slot_empty_label', { where: whereText(at) }));
      const plus = el('span', 'ed-plus');
      plus.append(edIcon('plus', 18));
      d.append(plus);
      return d;
    }
    const info = cellInfo(layout, fmt, slot, cell, P);
    setBox(d, percentBox(info.shown, pageBox));
    if (info.n > 1) d.classList.add('two');
    const names = [];
    for (const item of info.items) {
      const c = el('div', 'ed-cell');
      setBox(c, percentBox(item.box, info.shown));
      if (!item.photo) {
        c.classList.add('missing');
      } else if (item.undecodable) {
        c.classList.add('placeholder');
        const ph = el('span', 'ed-ph');
        add(ph, edIcon('image', 18), el('span', 'ed-ph-kind', String(item.photo.kind || '').toUpperCase()));
        c.append(ph);
      } else {
        const layer = el('div', 'ed-rot');
        setBox(layer, rotLayer(item.box.w, item.box.h, info.rot));
        if (info.rot) layer.style.transform = 'rotate(' + info.rot + 'deg)';
        const img = el('img');
        img.alt = '';
        img.decoding = 'async';
        img.draggable = false;
        img.dataset.photo = item.id;
        img.style.objectPosition = objectPosition(info.rot, info.pos);
        const known = ready.get(item.id);
        if (known) img.src = known;
        layer.append(img);
        c.append(layer);
        if (missing.has(item.id)) c.classList.add('missing');
      }
      if (item.photo) names.push(item.photo.name || '');
      d.append(c);
    }
    const badges = el('div', 'ed-badges');
    const heavy = thresholds().heavyCrop;
    if (info.maxCrop >= heavy) {
      const b = el('span', 'ed-badge crop', t('ed.badge_crop', { pct: cropPct(info.maxCrop) }));
      b.title = t('ed.badge_crop_title', { pct: cropPct(info.maxCrop) });
      badges.append(b);
    }
    if (info.low) {
      const b = el('span', 'ed-badge low', t('ed.badge_low'));
      b.title = t('ed.badge_low_title');
      badges.append(b);
    }
    if (info.uncertain) {
      const b = el('span', 'ed-badge date', t('ed.badge_date'));
      b.title = t('ed.badge_date_title');
      badges.append(b);
    }
    if (badges.childNodes.length) d.append(badges);
    paintAway(d);
    d.setAttribute('aria-label', t('ed.slot_label', { where: whereText(at), name: names.join(' + ') }));
    return d;
  }

  /** The "missing" badge on a slot: its thumbnail shows, but the photo cannot be exported now. */
  function paintAway(d) {
    const old = d.querySelector('.ed-badge.away');
    if (old) old.remove();
    if (![...d.querySelectorAll('img[data-photo]')].some((img) => away.has(img.dataset.photo))) return;
    let badges = d.querySelector('.ed-badges');
    if (!badges) d.append(badges = el('div', 'ed-badges'));
    badges.prepend(el('span', 'ed-badge away', t('ed.badge_missing')));
  }

  function drawSides() {
    const n = project.pages.length;
    const next = [];
    for (let i = 0; i < n; i++) {
      const sig = sideSignature(project, i);
      const old = sideEls[i];
      if (old && old.sig === sig) { next.push(old); continue; }
      if (old) {
        io.unobserve(old.li);
        for (const s of project.format.slots.keys()) slotEls.delete(ID_SLOT(i, s));
      }
      const li = buildSide(i);
      if (old) old.li.replaceWith(li);
      else sides.append(li);
      io.observe(li);
      next.push({ li, sig });
    }
    for (let i = n; i < sideEls.length; i++) {
      io.unobserve(sideEls[i].li);
      sideEls[i].li.remove();
      for (const s of project.format.slots.keys()) slotEls.delete(ID_SLOT(i, s));
    }
    sideEls = next;
    paintSelection();
  }

  function drawSummary() {
    const s = summaryOf(layout, project);
    summary.textContent = '';
    const line = el('p', 'ed-summary-line');
    add(line, el('span', 'ed-sum-main', t('ed.stats_slots', { filled: s.filled, n: s.slots })),
      el('span', 'ed-sum-dot', '·'), el('span', s.unplaced ? 'ed-sum-warn' : 'ed-sum-ok', t('ed.stats_unplaced', { n: s.unplaced })));
    summary.append(line);
    const chips = el('div', 'ed-chips');
    if (s.cropped) chips.append(flagChip('crop', t('ed.chip_crop', { n: s.cropped })));
    if (s.low) chips.append(flagChip('low', t('ed.chip_low', { n: s.low })));
    if (chips.childNodes.length) summary.append(chips);
  }

  const cursor = { crop: -1, low: -1, away: -1 };
  function flagChip(kind, text) {
    const b = button(text, { kind: 'chip', cls: 'ed-flag ' + kind, aria: text + '. ' + t('ed.chip_next') });
    b.addEventListener('click', () => {
      const list = flaggedSlots(layout, project, kind);
      if (!list.length) return;
      cursor[kind] = (cursor[kind] + 1) % list.length;
      const at = list[cursor[kind]];
      const d = slotEls.get(ID_SLOT(at.page, at.slot));
      if (!d) return;
      d.scrollIntoView({ block: 'center', behavior: 'smooth' });
      flash([d]);
    });
    return b;
  }

  let bannerSeq = 0;
  async function drawBanner() {
    const seq = ++bannerSeq;
    let res;
    try {
      res = await need(pictures, 'checkPhotos', 'store/photos.js')(project);
    } catch (err) {
      console.warn('[albumist] stored photos not checked', err);
      return;
    }
    if (!ctx.alive() || seq !== bannerSeq) return;
    away = new Set();
    for (const pid of res.missing) (res.why[pid] === 'copy' ? missing : away).add(pid);
    for (const d of slotEls.values()) {
      for (const img of d.querySelectorAll('img[data-photo]')) if (missing.has(img.dataset.photo)) img.closest('.ed-cell').classList.add('missing');
      paintAway(d);
    }
    const out = new Set(project.excluded || []);
    banner.replaceChildren(...missingBanners(res.why, res.missing.filter((pid) => !out.has(pid)), project.photos, {
      pickAgain: () => ctx.go(base + '/add'), retry: drawBanner, show: showNext,
    }));
  }

  /** Bring the next page slot with one of these photos into view; a photo on no page is under "Not placed". */
  function showNext(ids) {
    const list = [...slotEls.values()].filter((d) => [...d.querySelectorAll('img[data-photo]')].some((img) => ids.includes(img.dataset.photo)));
    if (!list.length) { openTray('unplaced'); return; }
    list.sort((a, b) => a.dataset.page - b.dataset.page || a.dataset.slot - b.dataset.slot);
    cursor.away = (cursor.away + 1) % list.length;
    list[cursor.away].scrollIntoView({ block: 'center', behavior: 'smooth' });
    flash([list[cursor.away]]);
  }

  // ---- selection

  function paintSelection() {
    for (const d of slotEls.values()) d.classList.remove('sel', 'target', 'cand');
    main.classList.toggle('picking', !!sel);
    if (sel && (sel.type === 'slot' || sel.type === 'target')) {
      const d = slotEls.get(ID_SLOT(sel.page, sel.slot));
      if (d) d.classList.add(sel.type === 'slot' ? 'sel' : 'target');
      if (d) d.setAttribute('aria-pressed', 'true');
    }
    for (const d of slotEls.values()) if (!d.classList.contains('sel') && !d.classList.contains('target')) d.removeAttribute('aria-pressed');
  }

  function setSel(next) {
    sel = next;
    paintSelection();
    drawDock();
  }

  function validSel() {
    if (!sel) return;
    if (sel.type === 'tray' && !(project.unplaced || []).includes(sel.id)) sel = null;
    else if (sel.type === 'slot') {
      const c = project.pages[sel.page] && project.pages[sel.page].slots[sel.slot];
      if (!c || !c.photos || !c.photos.length) sel = null;
    } else if (sel.type === 'target') {
      const pg = project.pages[sel.page];
      if (!pg || (pg.slots[sel.slot] && pg.slots[sel.slot].photos)) sel = null;
    }
  }

  function tap(target) {
    if (busy) return;
    const act = tapAction(sel, target, { unplaced: (project.unplaced || []).length });
    if (act.open === 'cell') {
      setSel(null);
      openCell(act.at);
      return;
    }
    if (act.open === 'target-none') {
      setSel(null);
      toast(t('ed.target_none'));
      return;
    }
    if (act.op) {
      const touched = act.op === 'swap' ? [act.args.a, act.args.b] : [act.args.at];
      setSel(null);
      run(act.op, act.args, {
        after: () => {
          if (act.op === 'place') {
            const placed = placedOf(act.args.photos, project.unplaced);
            if (placed.length < act.args.photos.length) toast(t('ed.overflow_toast'));
          }
          flash(touched.map((a) => slotEls.get(ID_SLOT(a.page, a.slot))).filter(Boolean));
        },
      });
      return;
    }
    setSel(act.next);
  }

  sides.addEventListener('click', (e) => {
    const d = e.target.closest('.ed-slot');
    if (!d || !sides.contains(d)) return;
    const page = Number(d.dataset.page);
    const slot = Number(d.dataset.slot);
    tap({ type: 'slot', page, slot, filled: !d.classList.contains('empty') });
  });
  sides.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const d = e.target.closest('.ed-slot');
    if (!d) return;
    e.preventDefault();
    d.click();
  });

  function flash(els) {
    for (const d of els) {
      d.classList.remove('flash');
      void d.offsetWidth; // restart the animation
      d.classList.add('flash');
      setTimeout(() => d.classList.remove('flash'), 700);
    }
  }

  // ---- the dock: the tray, or what the selection can do

  function drawDock() {
    dock.textContent = '';
    dock.className = 'ed-dock';
    const unplaced = project.unplaced || [];
    if (sel && sel.type === 'slot') {
      dock.classList.add('mode-sel');
      dock.append(selectionBar());
      return;
    }
    const head = el('div', 'dock-head');
    if (sel && (sel.type === 'tray' || sel.type === 'target')) {
      const hint = el('p', 'dock-hint');
      if (sel.type === 'target') {
        add(hint, el('strong', '', whereText(sel)), el('span', '', t('ed.target_hint')));
      } else {
        hint.append(el('span', '', t('ed.tray_hint')));
      }
      head.append(hint);
      head.append(button(t('ed.cancel_sel'), { kind: 'ghost', cls: 'dock-cancel', onClick: () => setSel(null) }));
    } else if (unplaced.length) {
      const open = button('', { kind: 'ghost', cls: 'dock-tray-btn', aria: t('ed.unplaced_open', { n: unplaced.length }), onClick: () => openTray('unplaced') });
      add(open, edIcon('grid', 20), el('span', 'btn-label', t('ed.unplaced')), el('span', 'dock-count', String(unplaced.length)));
      head.append(open);
      head.append(button(t('ed.export'), { kind: 'primary', cls: 'dock-export', iconName: 'share', onClick: () => ctx.go(base + '/export') }));
    } else {
      head.append(button(t('ed.add'), { kind: 'ghost', iconName: 'imagePlus', cls: 'dock-add', onClick: () => ctx.go(base + '/add') }));
      head.append(button(t('ed.export'), { kind: 'primary', cls: 'dock-export', iconName: 'share', onClick: () => ctx.go(base + '/export') }));
    }
    dock.append(head);
    if (unplaced.length) {
      const strip = el('ul', 'tray-strip');
      strip.setAttribute('aria-label', t('ed.unplaced'));
      for (const pid of unplaced) strip.append(trayItem(pid));
      dock.append(strip);
      fillImages(strip);
      if (sel && sel.type === 'tray') {
        const on = strip.querySelector('.tray-item.on');
        if (on) on.scrollIntoView({ inline: 'center', block: 'nearest' });
        const row = el('div', 'dock-actions');
        add(row,
          toolButton('calendar', t('ed.place_by_date'), () => {
            const pid = sel.id;
            setSel(null);
            run('place_by_date', { photos: [pid] }, { after: () => placedToast([pid]) });
          }),
          toolButton('exclude', t('ed.exclude'), () => {
            const pid = sel.id;
            setSel(null);
            run('exclude', { photos: [pid] }, { after: () => toast(t('ed.excluded_toast', { n: 1 })) });
          }));
        dock.append(row);
      }
    }
  }

  function trayItem(pid) {
    const li = el('li');
    const b = el('button', 'tray-item');
    b.type = 'button';
    const p = P.get(pid);
    b.setAttribute('aria-label', (p && p.name) || pid);
    if (sel && sel.type === 'tray' && sel.id === pid) {
      b.classList.add('on');
      b.setAttribute('aria-pressed', 'true');
    }
    if (p && p.undecodable) {
      b.classList.add('placeholder');
      b.append(el('span', 'ed-ph-kind', String(p.kind || '').toUpperCase()));
    } else {
      const img = el('img');
      img.alt = '';
      img.draggable = false;
      img.dataset.photo = pid;
      const known = ready.get(pid);
      if (known) img.src = known;
      b.append(img);
      if (missing.has(pid)) b.classList.add('missing');
    }
    b.addEventListener('click', () => tap({ type: 'tray', id: pid }));
    li.append(b);
    return li;
  }

  function selectionBar() {
    const box = el('div', 'dock-sel');
    const cell = project.pages[sel.page].slots[sel.slot];
    const fmt = project.format;
    const row = el('div', 'dock-sel-row');
    const th = el('div', 'dock-thumb');
    const first = cell.photos[0];
    const p = P.get(first);
    if (p && !p.undecodable) {
      const img = el('img');
      img.alt = '';
      img.dataset.photo = first;
      th.append(img);
      fillImages(th);
    }
    const text = el('div', 'dock-sel-text');
    add(text, el('strong', '', whereText(sel)), el('span', '', t('ed.sel_hint')));
    const x = iconButton('x', t('ed.cancel_sel'), () => setSel(null));
    add(row, th, text, x);
    const tools = el('div', 'dock-tools');
    const at = { page: sel.page, slot: sel.slot };
    const rot = Number(cell.rot) || 0;
    tools.append(toolButton('rotate', t('ed.rotate'), () => run('set_cell', { at, rot: (rot + 90) % 360 }, { keepSel: true })));
    tools.append(toolButton('frame', t('ed.frame'), () => { setSel(null); openCell(at); }));
    if (fmt.allow_two) {
      if (cell.photos.length === 1) tools.append(toolButton('split', t('ed.split'), () => run('set_cell', { at, split: true }, { keepSel: true })));
      else tools.append(toolButton('merge', t('ed.merge'), () => run('set_cell', { at, split: false }, { keepSel: true })));
    }
    tools.append(toolButton('unplace', t('ed.unplace'), () => {
      const n = cell.photos.length;
      setSel(null);
      run('unplace', { cells: [at] }, { after: () => toast(t('ed.unplaced_toast', { n })) });
    }));
    tools.append(toolButton('exclude', t('ed.exclude'), () => {
      const ids = [...cell.photos];
      setSel(null);
      run('exclude', { photos: ids }, { after: () => toast(t('ed.excluded_toast', { n: ids.length })) });
    }));
    add(box, row, tools);
    return box;
  }

  function toolButton(ic, label, fn) {
    const b = el('button', 'btn dock-tool');
    b.type = 'button';
    add(b, edIcon(ic, 22), el('span', 'dock-tool-label', label));
    b.addEventListener('click', fn);
    return b;
  }

  function placedToast(ids) {
    const placed = placedOf(ids, project.unplaced);
    if (placed.length < ids.length) toast(t('ed.overflow_toast'));
    else toast(t('ed.placed_toast', { n: placed.length }));
  }

  // ---- edits

  async function run(op, args, { after = null, keepSel = false } = {}) {
    if (busy) return null;
    busy = true;
    main.classList.add('busy');
    try {
      project = await store.mutate(project.id, op, args, { expectVersion: project.version });
      if (!ctx.alive()) return null;
      changed(keepSel);
      if (after) after();
      return project;
    } catch (err) {
      await failed(err);
      return null;
    } finally {
      busy = false;
      main.classList.remove('busy');
    }
  }

  async function doHistory(which) {
    if (busy) return;
    busy = true;
    main.classList.add('busy');
    try {
      project = await store[which](project.id);
      if (!ctx.alive()) return;
      setSel(null);
      changed(false);
    } catch (err) {
      await failed(err);
    } finally {
      busy = false;
      main.classList.remove('busy');
    }
  }

  async function failed(err) {
    const key = errorKey(err);
    if (err && (err.key === 'stale_version' || err.key === 'project_not_found')) {
      try {
        const fresh = await store.loadProject(project.id);
        if (!ctx.alive()) return;
        if (!fresh) { ctx.retry(); return; }
        project = fresh;
        sel = null;
        changed(false);
      } catch (err2) {
        console.error('[albumist] album not reloaded', err2);
      }
    }
    if (key) {
      if (err.name !== 'OpError' && err.name !== 'StoreError') console.error('[albumist] edit failed', err);
      toast(t(key), 'error');
    } else {
      console.error('[albumist] edit failed', err);
      toast(errorText(err), 'error');
    }
  }

  function changed(keepSel) {
    P = photoIndex(project.photos);
    if (!keepSel) sel = null;
    validSel();
    drawSides();
    drawSummary();
    drawDock();
    refreshHistory();
  }

  async function refreshHistory() {
    try {
      hist = await store.historyCounts(project.id);
    } catch (err) {
      console.warn('[albumist] undo history not read', err);
      hist = { undo: 1, redo: 1 };
    }
    if (!ctx.alive()) return;
    undoBtn.disabled = !hist.undo;
    redoBtn.disabled = !hist.redo;
  }

  // ---- sheets and menus

  function openCell(at) {
    openCellSheet({
      at, layout,
      getProject: () => project,
      thumbUrl,
      run: (op, args) => run(op, args),
      onSwap: () => setSel({ type: 'slot', page: at.page, slot: at.slot }),
    });
  }

  function menu(title, items) {
    const s = openSheet({ title });
    for (const it of items) {
      if (!it) continue;
      const b = button(it.label, { kind: 'sheet-item' + (it.danger ? ' danger-text' : '') });
      b.prepend(edIcon(it.ic, 20));
      b.addEventListener('click', () => { s.close(); it.fn(); });
      s.body.append(b);
    }
    s.body.append(button(t('common.cancel'), { kind: 'secondary', onClick: () => s.close() }));
  }

  function openMenu() {
    const excluded = (project.excluded || []).length;
    menu(t('ed.menu_title', { name: project.name }), [
      { label: t('ed.export'), ic: 'share', fn: () => ctx.go(base + '/export') },
      { label: t('ed.add'), ic: 'imagePlus', fn: () => ctx.go(base + '/add') },
      { label: t('ed.arrange'), ic: 'refresh', fn: arrangeAgain },
      { label: t('ed.compact'), ic: 'compact', fn: () => run('compact', {}, { after: () => toast(t('ed.compacted')) }) },
      excluded ? { label: t('ed.excluded_menu', { n: excluded }), ic: 'exclude', fn: () => openTray('excluded') } : null,
      { label: t('ed.video'), ic: 'film', fn: () => ctx.go(base + '/video') },
    ]);
  }

  async function arrangeAgain() {
    const ok = await confirmSheet({ title: t('ed.arrange_confirm_title'), text: t('ed.arrange_confirm'), ok: t('ed.arrange') });
    if (ok) run('arrange', {}, { after: () => toast(t('ed.arranged')) });
  }

  function sideMenu(i) {
    const empty = sideIsEmpty(project.pages[i]);
    const sfx = screen ? '_screen' : '';
    menu(t(screen ? 'ed.screen_actions' : 'ed.page_actions', { n: i + 1 }), [
      { label: t('ed.insert_before' + sfx), ic: 'pageAdd', fn: () => run('insert_side', { after: i - 1 }, { after: () => toast(t(screen ? 'ed.screen_added' : 'ed.side_added')) }) },
      { label: t('ed.insert_after' + sfx), ic: 'pageAdd', fn: () => run('insert_side', { after: i }, { after: () => toast(t(screen ? 'ed.screen_added' : 'ed.side_added')) }) },
      empty
        ? { label: t(screen ? 'ed.remove_screen' : 'ed.remove_side'), ic: 'pageRemove', danger: true, fn: () => run('remove_side', { index: i }, { after: () => toast(t(screen ? 'ed.screen_removed' : 'ed.side_removed')) }) }
        : { label: t(screen ? 'ed.clear_screen' : 'ed.clear_side'), ic: 'unplace', fn: () => clearSide(i) },
    ]);
  }

  function clearSide(i) {
    const cells = [];
    let n = 0;
    project.pages[i].slots.forEach((c, s) => {
      if (c && Array.isArray(c.photos) && c.photos.length) { cells.push({ page: i, slot: s }); n += c.photos.length; }
    });
    if (cells.length) run('unplace', { cells }, { after: () => toast(t('ed.unplaced_toast', { n })) });
  }

  /** The tray sheet: every photo outside the album, to place by date, exclude, or bring back. */
  function openTray(tab) {
    const s = openSheet({ title: t('tray.title') });
    s.dialog.classList.add('tray-sheet');
    let which = tab;
    const picked = new Set();
    function draw() {
      s.body.textContent = '';
      const ids = which === 'excluded' ? (project.excluded || []) : (project.unplaced || []);
      for (const pid of [...picked]) if (!ids.includes(pid)) picked.delete(pid);
      const seg = el('div', 'seg');
      for (const [k, key] of [['unplaced', 'tray.tab_unplaced'], ['excluded', 'tray.tab_excluded']]) {
        const n = (k === 'excluded' ? project.excluded : project.unplaced || []).length;
        const b = button(t(key, { n }), { kind: 'seg-btn' + (which === k ? ' on' : '') });
        b.setAttribute('aria-pressed', which === k ? 'true' : 'false');
        b.addEventListener('click', () => { which = k; picked.clear(); draw(); });
        seg.append(b);
      }
      s.body.append(seg);
      if (!ids.length) {
        s.body.append(el('p', 'tray-empty', t(which === 'excluded' ? 'tray.empty_excluded' : 'tray.empty_unplaced')));
        if (which === 'unplaced') s.body.append(button(t('ed.add'), { kind: 'secondary', iconName: 'imagePlus', onClick: () => { s.close(); ctx.go(base + '/add'); } }));
        s.body.append(button(t('common.close'), { kind: 'secondary', onClick: () => s.close() }));
        return;
      }
      const top = el('div', 'tray-top');
      const count = el('p', 'tray-count', t('tray.selected', { n: picked.size }));
      const all = button(picked.size === ids.length ? t('tray.select_none') : t('tray.select_all'), {
        kind: 'ghost',
        onClick: () => { if (picked.size === ids.length) picked.clear(); else for (const pid of ids) picked.add(pid); draw(); },
      });
      add(top, count, all);
      add(s.body, el('p', 'sheet-text', t(which === 'excluded' ? 'tray.hint_excluded' : 'tray.hint_unplaced')), top);
      const grid = el('ul', 'tray-grid');
      for (const pid of ids) {
        const li = el('li');
        const b = el('button', 'tray-tile' + (picked.has(pid) ? ' on' : ''));
        b.type = 'button';
        const p = P.get(pid);
        b.setAttribute('aria-pressed', picked.has(pid) ? 'true' : 'false');
        b.setAttribute('aria-label', (p && p.name) || pid);
        if (p && p.undecodable) {
          b.classList.add('placeholder');
          b.append(el('span', 'ed-ph-kind', String(p.kind || '').toUpperCase()));
        } else {
          const img = el('img');
          img.alt = '';
          img.dataset.photo = pid;
          const known = ready.get(pid);
          if (known) img.src = known;
          b.append(img);
          if (missing.has(pid)) b.classList.add('missing');
        }
        const check = el('span', 'tray-check');
        check.append(edIcon('check', 16));
        b.append(check);
        b.addEventListener('click', () => {
          if (picked.has(pid)) picked.delete(pid); else picked.add(pid);
          b.classList.toggle('on', picked.has(pid));
          b.setAttribute('aria-pressed', picked.has(pid) ? 'true' : 'false');
          count.textContent = t('tray.selected', { n: picked.size });
          all.querySelector('.btn-label').textContent = picked.size === ids.length ? t('tray.select_none') : t('tray.select_all');
          for (const x of acts.querySelectorAll('button')) x.disabled = picked.size === 0;
        });
        li.append(b);
        grid.append(li);
      }
      s.body.append(grid);
      fillImages(grid);
      const acts = el('div', 'tray-actions');
      const go = (op, done) => async () => {
        const list = ids.filter((pid) => picked.has(pid));
        if (!list.length) return;
        const p = await run(op, { photos: list });
        if (!p) return;
        done(list);
        picked.clear();
        if ((which === 'excluded' ? project.excluded : project.unplaced || []).length) draw(); else s.close();
      };
      if (which === 'excluded') {
        acts.append(button(t('tray.include'), { kind: 'primary', iconName: 'refresh', onClick: go('include', (l) => toast(t('ed.included_toast', { n: l.length }))) }));
      } else {
        acts.append(button(t('ed.place_by_date'), { kind: 'primary', onClick: go('place_by_date', placedToast) }));
        acts.append(button(t('ed.exclude'), { kind: 'secondary', onClick: go('exclude', (l) => toast(t('ed.excluded_toast', { n: l.length }))) }));
      }
      for (const x of acts.querySelectorAll('button')) x.disabled = picked.size === 0;
      s.body.append(acts);
    }
    draw();
  }

  // ---- keyboard (a phone with a keyboard, and the desktop browser)
  const onKey = (e) => {
    if (document.querySelector('dialog[open]')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); doHistory(e.shiftKey ? 'redo' : 'undo'); }
    else if (mod && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); doHistory('redo'); }
    else if (e.key === 'Escape' && sel) setSel(null);
  };
  document.addEventListener('keydown', onKey);
  cleanups.push(() => document.removeEventListener('keydown', onKey));

  // ---- first draw
  drawSides();
  drawSummary();
  drawDock();
  refreshHistory();
  drawBanner();
  // back from the settings or from Google Photos: what was missing may be there now, and the other way round
  cleanups.push(onAccess(drawBanner));
  return () => { for (const fn of cleanups) fn(); };
}

function iconButton(ic, label, fn) {
  const b = button(label, { kind: 'icon', onClick: fn });
  b.append(edIcon(ic, 22));
  return b;
}

function setBox(node, box) {
  node.style.left = box.left.toFixed(4) + '%';
  node.style.top = box.top.toFixed(4) + '%';
  node.style.width = box.width.toFixed(4) + '%';
  node.style.height = box.height.toFixed(4) + '%';
}
