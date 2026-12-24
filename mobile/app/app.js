// Albumist Mobile: the app shell. Hash router, shared DOM helpers, sheets and toasts, the format drawing, and the
// formats data loader. Every screen is an ES module under ui/ that exports
//   mount(root, ctx) -> teardown function | undefined   (may be async)
// where ctx = {params, alive(), go, goBack, goUp, retry()}. Screens are loaded on demand, so one screen that fails to load (or is
// not there yet) shows an error state instead of stopping the whole app.
// The page runs under CSP default-src 'self': DOM is built with createElement/textContent only, styles are set
// through element.style (CSSOM), and every image is a same-origin file or a blob: URL.
import { t, setLang, getLang, LANGS } from './i18n.js';

export const SVG_NS = 'http://www.w3.org/2000/svg';
const LANG_KEY = 'albumist.lang';
const TOAST_MS = 4200;

// ---------------------------------------------------------------- DOM helpers

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

export function add(parent, ...kids) {
  for (const k of kids) if (k) parent.append(k);
  return parent;
}

export function svgEl(tag, attrs = {}) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) e.setAttribute(k, String(v));
  return e;
}

// 24 x 24 stroke icons; the same drawings as the desktop app where both have one.
const ICONS = {
  plus: ['M12 5v14', 'M5 12h14'],
  back: ['M15 5l-7 7 7 7'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  x: ['M6 6l12 12', 'M18 6L6 18'],
  chevronRight: ['M9 6l6 6-6 6'],
  image: ['M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z', 'M4 16l4.5-4.5 4 4 2.5-2.5 5 5', 'M15.5 8.5h.01'],
  folder: ['M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z'],
  share: ['M18 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M6 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M18 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M8.2 13.3l7.6 4.4', 'M15.8 6.3l-7.6 4.4'],
  trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3'],
  book: ['M4 5.5A1.5 1.5 0 0 1 5.5 4H12v16H5.5A1.5 1.5 0 0 1 4 18.5z', 'M12 4h6.5A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H12'],
  imagePlus: ['M21 12v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h7', 'M3 16l5-5 4 4 2-2 4 4', 'M16 5h6', 'M19 2v6'],
  alert: ['M12 3.5L2.5 20h19L12 3.5z', 'M12 10v4', 'M12 17h.01'],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5', 'M12 8h.01'],
  shield: ['M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z', 'M9 12l2 2 4-4'],
  refresh: ['M20 11a8 8 0 0 0-14.9-3', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.9 3', 'M20 20v-4h-4'],
  pockets: ['M5 4h14v16H5z', 'M8 7h8v5H8z', 'M8 14h8v3H8z'],
  tablet: ['M5 4.5A1.5 1.5 0 0 1 6.5 3h11A1.5 1.5 0 0 1 19 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5z', 'M11 18h2'],
};

export function icon(name, size = 22) {
  const s = svgEl('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'ico ico-' + name, 'aria-hidden': 'true', focusable: 'false' });
  for (const d of ICONS[name] || []) s.append(svgEl('path', { d }));
  return s;
}

/** A button. kind: primary | secondary | ghost | danger | icon (a 44 px square that needs a label for screen readers). */
export function button(label, { kind = 'secondary', iconName = null, onClick = null, aria = null, cls = '' } = {}) {
  const b = el('button', 'btn ' + kind + (cls ? ' ' + cls : ''));
  b.type = 'button';
  if (iconName) b.append(icon(iconName, kind === 'icon' ? 24 : 20));
  if (label && kind !== 'icon') b.append(el('span', 'btn-label', label));
  if (aria || (kind === 'icon' && label)) b.setAttribute('aria-label', aria || label);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

/** Put a button into its busy state (spinner, disabled) and back. */
export function setBusy(b, busy, label = null) {
  b.disabled = busy;
  b.classList.toggle('busy', busy);
  b.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (label !== null) {
    const span = b.querySelector('.btn-label');
    if (span) span.textContent = label;
  }
}

/** The top bar of a screen: an optional back button, a title (with an optional second line) and actions. */
export function appBar({ title = '', sub = '', back = null, actions = [], brand = false } = {}) {
  const bar = el('header', 'appbar' + (brand ? ' brand' : ''));
  if (back) bar.append(button(t('common.back'), { kind: 'icon', iconName: 'back', onClick: back, cls: 'appbar-back' }));
  const titles = el('div', 'appbar-titles');
  add(titles, el('p', 'appbar-title', title), sub ? el('p', 'appbar-sub', sub) : null);
  bar.append(titles);
  const acts = el('div', 'appbar-actions');
  for (const a of actions) if (a) acts.append(a);
  bar.append(acts);
  return bar;
}

/** The sticky action bar at the bottom of a screen (thumb reach), above the home indicator. */
export function bottomBar(...kids) {
  return add(el('div', 'bottombar'), ...kids);
}

/** The language switch: shows the other language by its own name. */
export function langButton() {
  const other = LANGS.find((l) => l !== getLang()) || 'ro';
  const b = button(t('lang.switch'), { kind: 'ghost', cls: 'lang-btn', aria: t('lang.switch_label'), onClick: () => setLanguage(other) });
  b.lang = other;
  return b;
}

/** The new-album steps (name, format, photos) as three bars, the current one marked. */
export function stepper(step, total = 3) {
  const ol = el('ol', 'stepper');
  ol.setAttribute('aria-label', t('wiz.step_of', { n: step, total }));
  for (let i = 1; i <= total; i++) {
    const li = el('li', 'stepper-item' + (i === step ? ' on' : i < step ? ' done' : ''));
    li.append(el('span', 'stepper-label', t('wiz.step' + i)));
    if (i === step) li.setAttribute('aria-current', 'step');
    ol.append(li);
  }
  return ol;
}

export function progressBar(fraction, label = '') {
  const bar = el('div', 'progress');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  if (label) bar.setAttribute('aria-label', label);
  const fill = el('div', 'progress-fill');
  bar.append(fill);
  setProgress(bar, fraction);
  return bar;
}

export function setProgress(bar, fraction) {
  const f = Math.max(0, Math.min(1, Number(fraction) || 0));
  bar.firstChild.style.width = (f * 100).toFixed(1) + '%';
  bar.setAttribute('aria-valuenow', String(Math.round(f * 100)));
}

export function loadingBlock() {
  const box = el('div', 'loading');
  box.setAttribute('role', 'status');
  add(box, el('span', 'spinner'), el('span', '', t('app.loading')));
  return box;
}

/** An empty / error / done state: icon, title, text and up to two actions ({label, kind, fn}). */
export function stateBlock({ iconName = 'info', tone = '', title = '', text = '', actions = [] } = {}) {
  const box = el('section', 'state' + (tone ? ' ' + tone : ''));
  const ic = el('div', 'state-icon');
  ic.append(icon(iconName, 28));
  add(box, ic, el('h1', 'state-title', title), text ? el('p', 'state-text', text) : null);
  if (actions.length) {
    const row = el('div', 'state-actions');
    for (const a of actions) row.append(button(a.label, { kind: a.kind || 'secondary', iconName: a.iconName || null, onClick: a.fn }));
    box.append(row);
  }
  return box;
}

/** What to tell the user about an error (the full error goes to the console, never to the screen). */
export function errorText(err) {
  const name = err && err.name;
  const key = err && err.key; // a StoreError (store/db.js)
  if (name === 'QuotaExceededError' || key === 'storage_full') return t('err.storage_full');
  if (name === 'SecurityError' || name === 'InvalidStateError' || key === 'no_storage') return t('err.storage_blocked');
  return t('err.generic');
}

// ---------------------------------------------------------------- toasts and sheets

export function toast(text, tone = '') {
  const host = document.getElementById('toasts');
  if (!host) return;
  const box = el('div', 'toast' + (tone ? ' ' + tone : ''), text);
  host.append(box);
  setTimeout(() => box.remove(), TOAST_MS);
}

/** A bottom sheet (<dialog>, so focus stays inside and Escape / the back gesture close it). */
export function openSheet({ title = '', text = '', label = '' } = {}) {
  const dialog = el('dialog', 'sheet');
  if (title || label) dialog.setAttribute('aria-label', title || label);
  const box = el('div', 'sheet-box');
  box.append(el('div', 'sheet-grip'));
  if (title) box.append(el('h2', 'sheet-title', title));
  if (text) box.append(el('p', 'sheet-text', text));
  const body = el('div', 'sheet-body');
  box.append(body);
  dialog.append(box);
  // a tap on the dimmed area outside the box lands on the dialog itself
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, body, close: () => { if (dialog.open) dialog.close(); } };
}

/** Ask a yes/no question in a sheet. Resolves true only on the confirm button. */
export function confirmSheet({ title, text = '', ok, danger = false }) {
  return new Promise((resolve) => {
    const s = openSheet({ title, text });
    let answer = false;
    const yes = button(ok, { kind: danger ? 'danger' : 'primary', onClick: () => { answer = true; s.close(); } });
    const no = button(t('common.cancel'), { kind: 'secondary', onClick: () => s.close() });
    add(s.body, yes, no);
    s.dialog.addEventListener('close', () => resolve(answer));
    no.focus();
  });
}

/** A list of actions in a sheet: [{label, iconName, danger, fn}]. */
export function actionSheet({ title, items }) {
  const s = openSheet({ title });
  for (const it of items) {
    const b = button(it.label, { kind: 'sheet-item' + (it.danger ? ' danger-text' : ''), iconName: it.iconName || null });
    b.addEventListener('click', () => { s.close(); it.fn(); });
    s.body.append(b);
  }
  s.body.append(button(t('common.cancel'), { kind: 'secondary', onClick: () => s.close() }));
}

// ---------------------------------------------------------------- formats: data and drawing

let formatsPromise = null;

/**
 * The album formats: data/formats.json (generated from the desktop's formats.py) handed to core/formats.js
 * through its load(json). Resolves {data, api}; a failed load is retried on the next call.
 */
export function ensureFormats() {
  if (!formatsPromise) {
    formatsPromise = (async () => {
      const [res, api] = await Promise.all([fetch(new URL('./data/formats.json', import.meta.url)), import('./core/formats.js')]);
      if (!res.ok) throw new Error('data/formats.json: HTTP ' + res.status);
      const data = await res.json();
      if (typeof api.load !== 'function') throw new Error('core/formats.js does not export load()');
      api.load(data);
      return { data, api };
    })();
    formatsPromise.catch(() => { formatsPromise = null; });
  }
  return formatsPromise;
}

export function formatName(fmt, lang = getLang()) {
  const n = fmt && fmt.name;
  if (!n) return (fmt && fmt.id) || '';
  if (typeof n === 'string') return n;
  return n[lang] || n.en || n.ro || fmt.id || '';
}

export function isScreen(fmt) { return !!fmt && (fmt.kind === 'screen' || fmt.unit === 'px'); }
export function followsPhoto(fmt) { return !!fmt && fmt.slot_orient === 'follow_photo'; }
/** The album kind as the picker groups it: "pockets", "photobook" or "screen". */
export function kindOf(fmt) { return isScreen(fmt) ? 'screen' : fmt && fmt.kind === 'photobook' ? 'photobook' : 'pockets'; }
export function kindLabel(fmt) { return followsPhoto(fmt) ? t('fmt.kind_prints') : t('fmt.kind_' + kindOf(fmt)); }

function evenCeil(x) { const c = Math.ceil(x); return c % 2 ? c + 1 : c; }
/** Sides an album needs for `capacity` photos: formats.with_capacity (ceil, rounded up to an even number). */
export function sidesFor(capacity, nSlots) { return Math.max(2, evenCeil(capacity / Math.max(1, nSlots))); }
export function capacityOf(fmt) { return ((fmt && fmt.sides) || 0) * ((fmt && fmt.slots) || []).length; }

/** "10×15 cm" (mm in, cm out, decimal comma in Romanian) or "1920×1080 px". */
export function dimsText(w, h, unit) {
  if (unit === 'px') return Math.round(w) + '×' + Math.round(h) + ' px';
  const cm = (v) => new Intl.NumberFormat(getLang() === 'en' ? 'en-GB' : 'ro-RO', { maximumFractionDigits: 1 }).format(v / 10);
  return cm(w) + '×' + cm(h) + ' cm';
}

/** The print sizes on a side: "2 × 15×10 cm, 10×15 cm". */
export function slotSizesText(fmt) {
  const groups = new Map();
  const unit = isScreen(fmt) ? 'px' : 'mm';
  for (const s of (fmt && fmt.slots) || []) {
    const k = dimsText(s.w, s.h, unit);
    groups.set(k, (groups.get(k) || 0) + 1);
  }
  return [...groups].map(([k, n]) => (n > 1 ? n + ' × ' + k : k)).join(', ');
}

/** "200 de poze, 100 de pagini" */
export function capacityText(photos, sides) {
  return t('fmt.photos', { n: photos }) + ', ' + t('fmt.sides', { n: sides });
}

function turned(s) { return { x: s.x + (s.w - s.h) / 2, y: s.y + (s.h - s.w) / 2, w: s.h, h: s.w }; }

/**
 * One page side drawn to scale inside maxW x maxH px: the page, its slots, and for single prints the same print
 * lying down (dashed). `photos` (optional) is one image URL or null per slot: a filled slot shows that image cropped
 * to the slot, which is how the album list shows each album's first page.
 */
export function formatDrawing(fmt, maxW, maxH, { photos = null, mini = false } = {}) {
  const pw = Number(fmt.page.w), ph = Number(fmt.page.h);
  const screen = isScreen(fmt);
  const b = screen ? Math.max(pw, ph) * 0.035 : 0;   // a screen sits in a thin device bezel
  const k = Math.min(maxW / (pw + 2 * b), maxH / (ph + 2 * b));
  const svg = svgEl('svg', {
    viewBox: `${-b} ${-b} ${pw + 2 * b} ${ph + 2 * b}`,
    width: ((pw + 2 * b) * k).toFixed(1), height: ((ph + 2 * b) * k).toFixed(1),
    class: 'fdraw ' + kindOf(fmt) + (mini ? ' mini' : ''), 'aria-hidden': 'true', focusable: 'false',
  });
  if (screen) svg.append(svgEl('rect', { x: -b, y: -b, width: pw + 2 * b, height: ph + 2 * b, rx: b * 0.9, class: 'fd-bezel' }));
  svg.append(svgEl('rect', { x: 0, y: 0, width: pw, height: ph, rx: screen ? b * 0.15 : Math.min(pw, ph) * 0.025, class: 'fd-page' }));
  if (followsPhoto(fmt) && !mini) {
    for (const s of fmt.slots) {
      const o = turned(s);
      svg.append(svgEl('rect', { x: o.x, y: o.y, width: o.w, height: o.h, class: 'fd-slot-alt' }));
    }
  }
  fmt.slots.forEach((s, i) => {
    const g = svgEl('g', { class: 'fd-slot' });
    const url = photos && photos[i];
    g.append(svgEl('rect', { x: s.x, y: s.y, width: s.w, height: s.h, class: 'fd-slot-bg' }));
    if (url) {
      g.append(svgEl('image', { href: url, x: s.x, y: s.y, width: s.w, height: s.h, preserveAspectRatio: 'xMidYMid slice' }));
    } else if (!mini) {
      const m = Math.min(s.w, s.h);
      g.append(svgEl('circle', { cx: s.x + s.w * 0.7, cy: s.y + s.h * 0.32, r: m * 0.085, class: 'fd-sun' }));
      g.append(svgEl('path', {
        class: 'fd-hill',
        d: `M${s.x} ${s.y + s.h * 0.8}L${s.x + s.w * 0.32} ${s.y + s.h * 0.5}L${s.x + s.w * 0.52} ${s.y + s.h * 0.7}` +
          `L${s.x + s.w * 0.68} ${s.y + s.h * 0.56}L${s.x + s.w} ${s.y + s.h * 0.82}V${s.y + s.h}H${s.x}Z`,
      }));
    }
    g.append(svgEl('rect', { x: s.x, y: s.y, width: s.w, height: s.h, class: 'fd-slot-line' }));
    svg.append(g);
  });
  return svg;
}

// ---------------------------------------------------------------- module seams

/** A function another module must export; a clear error (not "x is not a function") when it does not. */
export function need(mod, name, file) {
  const fn = mod && mod[name];
  if (typeof fn !== 'function') throw new Error(`${file} does not export ${name}()`);
  return fn;
}

/** How many photos another app shared into Albumist and wait for an album (import/picker.js; 0 when unknown). */
export async function sharedCount() {
  try {
    const picker = await import('./import/picker.js');
    return typeof picker.countShared === 'function' ? Number(await picker.countShared()) || 0 : 0;
  } catch (err) {
    console.warn('[albumist] shared photos could not be counted', err);
    return 0;
  }
}

// ---------------------------------------------------------------- router

const ID_RE = '[A-Za-z0-9_-]{1,64}';
const ALBUM_RE = new RegExp(`^/album/(${ID_RE})(?:/(add|export|video|gallery))?$`);
const GALLERY_RE = new RegExp(`^/album/(${ID_RE})/gallery/(${ID_RE})$`);

/**
 * "#/album/p1/add" -> {name: "add", params: {id: "p1"}}; "#/album/p1/gallery/ev-12" also has params.key, the group that
 * is open. An unknown hash is the home screen, flagged `unknown`.
 */
export function parseRoute(hash) {
  const path = String(hash || '').replace(/^#/, '').split('?')[0];
  if (path === '' || path === '/') return { name: 'home', params: {} };
  if (path === '/new') return { name: 'new', params: { step: 'name' } };
  if (path === '/new/format') return { name: 'new', params: { step: 'format' } };
  const m = ALBUM_RE.exec(path);
  if (m) return { name: m[2] || 'editor', params: { id: m[1] } };
  const g = GALLERY_RE.exec(path);
  if (g) return { name: 'gallery', params: { id: g[1], key: g[2] } };
  return { name: 'home', params: {}, unknown: true };
}

// Screen modules by route name. editor/export (mob-ui-editor) and video (mob-video) follow the same mount() contract.
const VIEWS = {
  home: () => import('./ui/home.js'),
  new: () => import('./ui/new-album.js'),
  add: () => import('./ui/add-photos.js'),
  editor: () => import('./ui/editor.js'),
  export: () => import('./ui/export.js'),
  video: () => import('./ui/video.js'),
  gallery: () => import('./ui/gallery.js'),
};

const current = { seq: 0, hash: null, teardown: null, first: true };

function depth() { return (history.state && Number(history.state.albumist)) || 0; }

/** Go to a hash route. Pushes a history entry (the phone's back gesture returns), or replaces the current one. */
export function go(hash, { replace = false } = {}) {
  const state = { albumist: depth() + (replace ? 0 : 1) };
  if (replace) history.replaceState(state, '', hash);
  else history.pushState(state, '', hash);
  render();
}

/** The in-app back button: the previous screen when the app opened it, else `fallback` (a link opened directly). */
export function goBack(fallback = '#/') {
  if (depth() > 0) history.back();
  else go(fallback, { replace: true });
}

/** The history entries this load of the page has shown, by key. */
const shown = new Set();

/**
 * Return to the screen `hash`: back to its history entry when it is behind this one (so Back does not meet it a second
 * time), else in place of the current one. Only an entry that this load of the page has shown will do: after Android
 * closed the app and brought it back, stepping to an older one loads the page again, which would end an import that has
 * just started. (The WebView still calls those entries `sameDocument`, so that flag does not tell.)
 */
export function goUp(hash) {
  const nav = globalThis.navigation;           // the Navigation API, in Chrome and Android's WebView since 102
  const entries = nav && nav.currentEntry ? nav.entries() : [];
  const here = entries.length ? nav.currentEntry.index : 0;
  for (let i = here - 1; i >= 0 && shown.has(entries[i].key); i--) {
    if (new URL(entries[i].url).hash === hash) { history.go(i - here); return; }
  }
  go(hash, { replace: true });
}

function teardownCurrent() {
  const td = current.teardown;
  current.teardown = null;
  if (td) {
    try { td(); } catch (err) { console.error('[albumist] screen teardown failed', err); }
  }
}

function routeError(root, err) {
  console.error('[albumist] screen failed', err);
  root.textContent = '';
  root.append(appBar({ title: t('app.title'), brand: true }), add(el('main', 'content'), stateBlock({
    iconName: 'alert', tone: 'error', title: t('route.error_title'), text: t('route.error_text'),
    actions: [
      { label: t('route.reload'), kind: 'primary', iconName: 'refresh', fn: () => location.reload() },
      { label: t('route.home'), kind: 'secondary', fn: () => go('#/', { replace: true }) },
    ],
  })));
}

/** Show the screen for the current hash. `force` re-mounts it even when the hash did not change (language switch). */
export async function render({ force = false } = {}) {
  const ROOT = document.getElementById('app');
  const hash = location.hash || '#/';
  if (globalThis.navigation?.currentEntry) shown.add(navigation.currentEntry.key);
  if (!force && hash === current.hash) return;
  const route = parseRoute(hash);
  if (route.unknown) {
    current.hash = null;          // the home screen is drawn again even when it is already up
    go('#/', { replace: true });
    return;
  }
  const seq = ++current.seq;
  current.hash = hash;
  teardownCurrent();
  for (const d of document.querySelectorAll('dialog.sheet[open]')) d.close();   // a sheet belongs to its screen
  ROOT.textContent = '';
  ROOT.setAttribute('aria-busy', 'true');
  const view = el('div', 'view view-' + route.name);
  ROOT.append(view);
  const alive = () => seq === current.seq;
  let td;
  try {
    const mod = await VIEWS[route.name]();
    if (!alive()) return;
    if (typeof mod.mount !== 'function') throw new Error(`ui module for "${route.name}" has no mount()`);
    td = await mod.mount(view, { params: route.params, alive, go, goBack, goUp, retry: () => render({ force: true }) });
  } catch (err) {
    if (alive()) routeError(view, err);
    return;
  } finally {
    if (alive()) ROOT.removeAttribute('aria-busy');
  }
  if (!alive()) {
    if (typeof td === 'function') td();
    return;
  }
  current.teardown = typeof td === 'function' ? td : null;
  // install.js (and any other add-on) hears which screen is up, e.g. to fill home's #install-slot
  document.dispatchEvent(new CustomEvent('albumist:screen', { detail: { name: route.name, params: route.params } }));
  if (!current.first && !force) {
    window.scrollTo(0, 0);
    // screen readers start on the new screen's heading, unless the screen focused a field itself
    const h1 = view.querySelector('h1');
    if (h1 && !view.contains(document.activeElement)) { h1.tabIndex = -1; h1.focus({ preventScroll: true }); }
  }
  current.first = false;
}

export function setLanguage(l) {
  setLang(l);
  try { localStorage.setItem(LANG_KEY, getLang()); } catch (err) { console.warn('[albumist] language not saved', err); }
  document.documentElement.lang = getLang();
  document.title = t('app.title');
  render({ force: true });
}

// ---------------------------------------------------------------- boot

function savedLang() {
  try { return localStorage.getItem(LANG_KEY); } catch (err) { console.warn('[albumist] saved language unreadable', err); return null; }
}

function boot() {
  setLang(savedLang() || 'ro');
  document.documentElement.lang = getLang();
  document.title = t('app.title');
  // The service worker answers a share from another app with a redirect to ./?shared=1 (spec §6). The files wait in
  // its cache until a screen takes them; the query is only dropped so a reload does not repeat it.
  const q = new URLSearchParams(location.search);
  if (q.has('shared')) history.replaceState({ albumist: 0 }, '', location.pathname + (location.hash || '#/'));
  window.addEventListener('popstate', () => render());
  window.addEventListener('hashchange', () => render());
  render();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register(new URL('./sw.js', import.meta.url)).catch((err) => {
      console.info('[albumist] service worker not registered', err && err.message);
    });
  }
}

if (typeof document !== 'undefined' && document.getElementById('app')) boot();
