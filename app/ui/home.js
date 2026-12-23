// Home: the albums stored on this phone, newest first, each drawn as its own first page; or, with none yet, a
// welcome that leads to the first album. Photos shared in from another app (Android) wait here for an album.
// The store modules are loaded when the screen mounts, so the helpers below can be tested without a browser.
import { t, relTime } from '../i18n.js';
import {
  el, add, svgEl, icon, appBar, bottomBar, button, langButton, loadingBlock, stateBlock, errorText, progressBar,
  formatDrawing, formatName, actionSheet, confirmSheet, toast, need, sharedCount,
} from '../app.js';

const COVER_W = 84, COVER_H = 84;

function photoEntries(photos) {
  if (photos instanceof Map) return [...photos];
  return photos && typeof photos === 'object' ? Object.entries(photos) : [];
}

/** The photo ids on the first page side, one per slot (the first of two sharing a slot), null for an empty slot. */
export function firstPagePhotos(project) {
  const page = Array.isArray(project && project.pages) ? project.pages[0] : null;
  const cells = (page && Array.isArray(page.slots)) ? page.slots : [];
  return cells.map((c) => (c && Array.isArray(c.photos) && typeof c.photos[0] === 'string' ? c.photos[0] : null));
}

/**
 * What the album list shows of a stored project (the desktop project shape, spec §4): photos counts the album's
 * own photos (not excluded, not duplicates), placed counts those on a page.
 */
export function albumSummary(project) {
  const p = project || {};
  const excluded = new Set(Array.isArray(p.excluded) ? p.excluded : []);
  let photos = 0;
  for (const [id, ph] of photoEntries(p.photos)) if (!excluded.has(id) && !(ph && ph.dup_of)) photos += 1;
  let placed = 0;
  for (const page of Array.isArray(p.pages) ? p.pages : []) {
    for (const cell of (page && Array.isArray(page.slots)) ? page.slots : []) {
      if (cell && Array.isArray(cell.photos)) placed += cell.photos.length;
    }
  }
  return {
    id: String(p.id || ''),
    name: String(p.name || ''),
    format: p.format && Array.isArray(p.format.slots) && p.format.page ? p.format : null,
    photos,
    placed,
    updated: p.updated || p.created || '',
    firstPage: firstPagePhotos(p),
  };
}

function stamp(v) {
  const ms = Date.parse(String(v || ''));
  return Number.isFinite(ms) ? ms : 0;
}

/** Newest edit first; ties by name, so the order is stable. */
export function sortAlbums(list) {
  return list.slice().sort((a, b) => (stamp(b.updated) - stamp(a.updated)) || a.name.localeCompare(b.name));
}

export async function mount(root, ctx) {
  const urls = [];
  const main = el('main', 'content home');
  add(root, appBar({ title: t('app.title'), brand: true, actions: [langButton()] }), main);
  main.append(loadingBlock());

  let projects, shared;
  try {
    const store = await import('../store/project.js');
    [projects, shared] = await Promise.all([need(store, 'listProjects', 'store/project.js')(), sharedCount()]);
  } catch (err) {
    console.error('[albumist] albums not loaded', err);
    if (!ctx.alive()) return undefined;
    main.textContent = '';
    main.append(stateBlock({
      iconName: 'alert', tone: 'error', title: t('home.load_error'), text: errorText(err),
      actions: [{ label: t('common.retry'), kind: 'primary', iconName: 'refresh', fn: ctx.retry }],
    }));
    return undefined;
  }
  if (!ctx.alive()) return undefined;
  main.textContent = '';
  const albums = sortAlbums((Array.isArray(projects) ? projects : []).map(albumSummary).filter((a) => a.id));
  if (shared > 0) main.append(sharedBanner(shared));

  if (!albums.length) {
    main.append(welcome(ctx));
  } else {
    const head = el('div', 'screen-head');
    add(head, el('h1', 'screen-title', t('home.title')), el('p', 'screen-sub', t('home.count', { n: albums.length })));
    const list = el('ul', 'album-list');
    for (const a of albums) list.append(albumRow(a, ctx, shared > 0, urls));
    add(main, head, list);
    root.append(bottomBar(button(t('home.new'), { kind: 'primary', iconName: 'plus', cls: 'wide', onClick: () => ctx.go('#/new') })));
  }
  const slot = el('div', 'install-slot');
  slot.id = 'install-slot';     // install.js puts its "Install" button / Add to Home Screen guide here
  main.append(slot);
  return () => { for (const u of urls) URL.revokeObjectURL(u); };
}

function sharedBanner(n) {
  const box = el('section', 'banner');
  box.setAttribute('role', 'status');
  const ic = el('div', 'banner-icon');
  ic.append(icon('share', 22));
  const text = el('div', 'banner-text');
  add(text, el('p', 'banner-title', t('home.shared_title', { n })), el('p', 'banner-sub', t('home.shared_text', { n })));
  return add(box, ic, text);
}

/** An open album: two pages and a few photo slots (an illustration, not one of the formats). */
function welcomeArt() {
  const svg = svgEl('svg', { viewBox: '0 0 240 150', class: 'welcome-art', 'aria-hidden': 'true', focusable: 'false' });
  svg.append(svgEl('rect', { x: 8, y: 10, width: 112, height: 130, rx: 4, class: 'wa-page' }));
  svg.append(svgEl('rect', { x: 120, y: 10, width: 112, height: 130, rx: 4, class: 'wa-page' }));
  svg.append(svgEl('rect', { x: 114, y: 10, width: 12, height: 130, class: 'wa-spine' }));
  const slots = [[20, 22, 88, 50], [20, 78, 88, 50], [140, 22, 72, 106]];
  slots.forEach(([x, y, w, h], i) => {
    svg.append(svgEl('rect', { x, y, width: w, height: h, class: 'wa-slot' }));
    svg.append(svgEl('circle', { cx: x + w * 0.72, cy: y + h * 0.3, r: Math.min(w, h) * 0.09, class: 'wa-sun' }));
    svg.append(svgEl('path', {
      class: 'wa-hill' + (i === 2 ? ' strong' : ''),
      d: `M${x} ${y + h * 0.8}L${x + w * 0.35} ${y + h * 0.5}L${x + w * 0.55} ${y + h * 0.68}L${x + w * 0.72} ${y + h * 0.56}L${x + w} ${y + h * 0.8}V${y + h}H${x}Z`,
    }));
  });
  return svg;
}

function welcome(ctx) {
  const box = el('section', 'welcome');
  const steps = el('ol', 'welcome-steps');
  for (const key of ['home.step1', 'home.step2', 'home.step3']) steps.append(el('li', 'welcome-step', t(key)));
  const note = el('p', 'privacy-note');
  add(note, icon('shield', 18), el('span', '', t('home.privacy')));
  add(box,
    welcomeArt(),
    el('h1', 'welcome-title', t('home.welcome_title')),
    el('p', 'welcome-lead', t('home.welcome_lead')),
    steps,
    button(t('home.new_first'), { kind: 'primary', iconName: 'plus', cls: 'wide big', onClick: () => ctx.go('#/new') }),
    note);
  return box;
}

function albumRow(a, ctx, sharedWaiting, urls) {
  const li = el('li', 'album-row');
  // an album without photos (or with shared photos waiting) opens on "Add photos"; the rest open the editor
  const target = '#/album/' + encodeURIComponent(a.id) + (sharedWaiting || a.photos === 0 ? '/add' : '');
  const link = el('a', 'album-link');
  link.href = target;
  link.addEventListener('click', (e) => { e.preventDefault(); ctx.go(target); });

  const cover = el('div', 'album-cover');
  if (a.format) cover.append(formatDrawing(a.format, COVER_W, COVER_H, { mini: true }));
  else cover.append(icon('book', 32));

  const body = el('div', 'album-body');
  add(body, el('h2', 'album-name', a.name), a.format ? el('p', 'album-format', formatName(a.format)) : null);
  if (a.photos > 0) {
    const bar = progressBar(a.placed / a.photos, t('home.card_photos', { placed: a.placed, n: a.photos }));
    bar.classList.add('thin');
    add(body, bar, el('p', 'album-meta', t('home.card_photos', { placed: a.placed, n: a.photos })));
  } else {
    body.append(el('p', 'album-meta', t('home.card_empty')));
  }
  const when = relTime(a.updated);
  if (when) body.append(el('p', 'album-meta subtle', t('home.updated', { when })));
  add(link, cover, body);

  const more = button(t('common.more'), {
    kind: 'icon', iconName: 'more', cls: 'album-more', aria: t('home.actions', { name: a.name }),
    onClick: () => albumActions(a, ctx),
  });
  add(li, link, more);
  if (a.format && a.firstPage.some(Boolean)) loadCover(a, cover, urls, ctx);
  return li;
}

/** Redraw the cover with the album's first page photos once their thumbnails are read (after the list is shown). */
async function loadCover(a, cover, urls, ctx) {
  let opfs;
  try {
    opfs = await import('../store/opfs.js');
  } catch (err) {
    console.warn('[albumist] store/opfs.js not loaded; album covers stay drawn', err);
    return;
  }
  if (typeof opfs.readThumb !== 'function') {
    console.warn('[albumist] store/opfs.js does not export readThumb(); album covers stay drawn');
    return;
  }
  const photos = await Promise.all(a.firstPage.map(async (id) => {
    if (!id) return null;
    try {
      const blob = await opfs.readThumb(a.id, id);
      return blob instanceof Blob ? URL.createObjectURL(blob) : null;
    } catch (err) {
      console.warn('[albumist] cover thumbnail unreadable', a.id, id, err);
      return null;
    }
  }));
  const made = photos.filter(Boolean);
  if (!ctx.alive()) {               // the screen is gone (its teardown already ran): free them here
    for (const u of made) URL.revokeObjectURL(u);
    return;
  }
  urls.push(...made);
  if (!made.length) return;
  cover.textContent = '';
  cover.append(formatDrawing(a.format, COVER_W, COVER_H, { mini: true, photos }));
}

function albumActions(a, ctx) {
  const base = '#/album/' + encodeURIComponent(a.id);
  actionSheet({
    title: a.name,
    items: [
      { label: t('home.open'), iconName: 'book', fn: () => ctx.go(base) },
      { label: t('home.add'), iconName: 'imagePlus', fn: () => ctx.go(base + '/add') },
      { label: t('home.delete'), iconName: 'trash', danger: true, fn: () => deleteAlbum(a, ctx) },
    ],
  });
}

async function deleteAlbum(a, ctx) {
  const ok = await confirmSheet({
    title: t('home.delete_title'), text: t('home.delete_text', { name: a.name }), ok: t('home.delete_ok'), danger: true,
  });
  if (!ok) return;
  try {
    const store = await import('../store/project.js');
    await need(store, 'deleteProject', 'store/project.js')(a.id);
    toast(t('home.deleted', { name: a.name }), 'ok');
  } catch (err) {
    console.error('[albumist] album not deleted', a.id, err);
    toast(errorText(err), 'error');
  }
  if (ctx.alive()) ctx.retry();
}
