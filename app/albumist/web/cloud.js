// Albumist "Add from cloud" dialog (SPEC §13.5). One dialog with a card per source; every card ends in a folder that
// joins the album through the multi-folder path, so dates, duplicates, arrange, undo and export work unchanged.
//
//   mountCloudDialog(root, ctx) -> teardown()     the dialog is drawn inside `root` (a host element the caller owns)
//   openCloudDialog(ctx) -> Promise<{added}|null>  same dialog on its own host under <body>; resolves when it closes
//
// ctx (the slideshow ctx of SPEC §11.5, plus a few optional hooks):
//   api(method, path, body) -> Promise<json>   adds the token; throws {status, error, detail}
//   project                                    current project view ({id, version, …}); null in the new-album wizard
//   reloadProject() -> Promise<view>           picks up the folder the import added
//   t, getLang, toast(message, kind)
//   pickFolder() -> Promise<path|null>         used only by the "export from Photos, then pick the folder" guide
//   pickFiles?() -> Promise<pick-archives json> optional override of POST /api/cloud/pick-archives
//   ensureProject?() -> Promise<view|id>       wizard only: creates the album when the first import starts
//   addFolder?(path, place) -> Promise         optional override of POST /api/projects/<id>/folders for a picked folder
//   openLink?(key) -> Promise                  optional override of POST /api/cloud/open-link {link: key}
//   onClose(result)                            {added} after at least one import finished, else null
//
// Safety (SPEC §13.2): the browser never sends a filesystem path for a cloud source. Detected sources and picked
// archives are addressed by the server's ids (s-…, t-…). Downloads from the cloud happen only after the explicit
// "Download these N photos (X GB)" confirmation, which is the one place `download: true` is sent for a folder.
// Links never navigate this window: a key goes to the server, which opens its own fixed URL in the system browser.
// DOM is built with createElement/textContent only; colours live in cloud.css as custom properties.

import { CLOUD_STRINGS } from './i18n-cloud.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const JOB_POLL_MS = 700;
const COUNT_POLL_MS = 400;
const COUNT_GIVE_UP_MS = 30000;
const JOB_POLL_FAILS = 5;
const MAC_FILTER_FROM = 9;   // a search box above the Photos albums once the list is this long
const FOLDER_KINDS = new Set(['onedrive', 'icloud_photos_win', 'icloud_drive', 'dropbox', 'gdrive', 'whatsapp']);
const KEEP_TIP_KINDS = new Set(['onedrive', 'icloud_photos_win', 'icloud_drive']);
const PHASES = new Set(['copy', 'download', 'scan']);
// What a link button shows. The server maps the same keys to fixed URLs; no URL is sent from the page.
const LINK_TEXT = { takeout: 'takeout.google.com', icloud: 'icloud.com/photos' };
const SETTINGS_LINKS = new Set(['mac_privacy_photos', 'mac_privacy_files']);

const ARCHIVE_CARDS = [
  { kind: 'takeout', title: 'cloud.card.takeout', sub: 'cloud.card.takeout_sub', many: true,
    steps: ['cloud.guide.takeout.1', 'cloud.guide.takeout.2', 'cloud.guide.takeout.3'], link: 'takeout' },
  { kind: 'icloud_zip', title: 'cloud.card.icloud_zip', sub: 'cloud.card.icloud_zip_sub', many: false,
    steps: ['cloud.guide.icloud.1', 'cloud.guide.icloud.2', 'cloud.guide.icloud.3'], link: 'icloud' },
  { kind: 'zip', title: 'cloud.card.zip', sub: 'cloud.card.zip_sub', many: true,
    steps: ['cloud.guide.zip.1', 'cloud.guide.zip.2', 'cloud.guide.zip.3'], link: null },
];

const ICONS = {
  cloud: ['M7.5 18.5h9.5a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 9.6 4.5 4.5 0 0 0 7.5 18.5z'],
  folder: ['M3.5 7A1.5 1.5 0 0 1 5 5.5h4l2 2h8A1.5 1.5 0 0 1 20.5 9v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z'],
  archive: ['M4.5 8.5h15v9.5a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18z', 'M3.5 4.5h17v4h-17z', 'M10 12h4'],
  image: ['M4.5 5.5h15v13h-15z', 'M4.5 15.5l4.5-4.5 3.5 3.5 2.5-2.5 4.5 4.5', 'M16.5 8.8a1.3 1.3 0 1 1-2.6 0a1.3 1.3 0 1 1 2.6 0'],
  phone: ['M8.5 3.5h7a1.5 1.5 0 0 1 1.5 1.5v14a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 19V5a1.5 1.5 0 0 1 1.5-1.5z', 'M11 17.5h2'],
  browser: ['M4 5.5h16v13H4z', 'M4 9h16', 'M7 7.25h.01', 'M9.5 7.25h.01'],
  external: ['M13.5 4.5h6v6', 'M19.5 4.5l-8 8', 'M18 14v4.5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1H10'],
  download: ['M12 4.5v10', 'M7.5 10.5l4.5 4.5 4.5-4.5', 'M5 19.5h14'],
  alert: ['M12 4l8.5 15h-17z', 'M12 10v4', 'M12 16.8v.2'],
  info: ['M12 3.5a8.5 8.5 0 1 1 0 17a8.5 8.5 0 1 1 0-17z', 'M12 11v5', 'M12 7.8v.2'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  x: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  back: ['M14.5 5.5L8 12l6.5 6.5'],
  chevron: ['M9.5 5.5L16 12l-6.5 6.5'],
  refresh: ['M19.5 11.5a7.5 7.5 0 1 0-2.2 5.3', 'M19.5 5v6.5H13'],
  search: ['M10.5 4.5a6 6 0 1 1 0 12a6 6 0 1 1 0-12z', 'M15 15l4.5 4.5'],
  stop: ['M7 7h10v10H7z'],
  lock: ['M6.5 10.5h11v9h-11z', 'M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5'],
};

const KIND_ICON = { whatsapp: 'phone', takeout: 'archive', icloud_zip: 'archive', photos_mac: 'image' };
// Found in Downloads as archives (source.parts): imported like a picked archive, never used in place or counted.
const FOUND_ARCHIVE_KINDS = new Set(['takeout', 'icloud_zip']);

// ---------------------------------------------------------------- small DOM helpers

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

function add(parent, ...kids) {
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) parent.append(k);
  return parent;
}

function icon(name, size = 18) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', String(size));
  s.setAttribute('height', String(size));
  s.setAttribute('class', 'cl-ico');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('focusable', 'false');
  for (const d of ICONS[name] || ICONS.cloud) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    s.append(p);
  }
  return s;
}

function button(label, { cls = 'btn secondary', iconName = null, fk = '', disabled = false, busy = false, title = '', onClick = null } = {}) {
  const b = el('button', cls + (busy ? ' busy' : ''));
  b.type = 'button';
  if (iconName) b.append(icon(iconName, 17));
  if (label) b.append(el('span', 'lbl', label));
  if (fk) b.dataset.fk = fk;
  if (title) { b.title = title; b.setAttribute('aria-label', title); }
  if (disabled || busy) b.disabled = true;
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

/** "Open {link}, then …": the text around a placeholder stays text, the placeholder becomes the given node. */
function rich(text, nodes) {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(/\{(\w+)\}/g)) {
    if (!nodes[m[1]]) continue;
    if (m.index > last) frag.append(text.slice(last, m.index));
    frag.append(nodes[m[1]]);
    last = m.index + m[0].length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

let uidSeq = 0;
const uid = (p) => 'cl-' + p + '-' + (++uidSeq);

/** The stylesheet travels with the module, so the dialog looks right even before index.html links it. */
function ensureStyles() {
  const href = new URL('./cloud.css', import.meta.url).href;
  for (const l of document.querySelectorAll('link[rel="stylesheet"]')) {
    if (l.href === href) return Promise.resolve();
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  return new Promise((resolve) => {
    const done = () => resolve();
    link.addEventListener('load', done, { once: true });
    link.addEventListener('error', done, { once: true });
    setTimeout(done, 1500);
    document.head.append(link);
  });
}

// ---------------------------------------------------------------- strings

function translator(ctx) {
  const lang = () => {
    const l = typeof ctx.getLang === 'function' ? ctx.getLang() : 'ro';
    return CLOUD_STRINGS[l] ? l : 'ro';
  };
  const locale = () => (lang() === 'en' ? 'en-GB' : 'ro-RO');
  const pluralForm = (n) => {
    if (lang() === 'ro') {
      if (n === 1) return 'one';
      const m = Math.abs(n) % 100;
      return n === 0 || (m >= 1 && m <= 19) ? 'few' : 'other';
    }
    return n === 1 ? 'one' : 'other';
  };
  const fmt = (v) => (typeof v === 'number' && Number.isFinite(v)
    ? new Intl.NumberFormat(locale()).format(v) : (v === null || v === undefined ? '' : String(v)));
  const has = (key) => key in CLOUD_STRINGS[lang()] || key in CLOUD_STRINGS.ro;
  function tr(key, params = {}) {
    let s = CLOUD_STRINGS[lang()][key];
    if (s === undefined) s = CLOUD_STRINGS.ro[key];
    if (s === undefined) return typeof ctx.t === 'function' ? ctx.t(key, params) : key;
    if (typeof s === 'object') {
      const n = Number(params.n);
      s = (n === 0 && s.zero) || s[pluralForm(n)] || s.other || s.few || s.one;
    }
    return s.replace(/\{(\w+)\}/g, (m, k) => (k in params ? fmt(params[k]) : m));
  }
  function bytes(b) {
    let v = Math.max(0, Number(b) || 0);
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
    const digits = i >= 2 && v < 10 ? 1 : 0;
    return new Intl.NumberFormat(locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v) + ' ' + units[i];
  }
  return { tr, has, bytes };
}

// ---------------------------------------------------------------- public entry points

export function mountCloudDialog(root, ctx) {
  if (!root || !ctx || typeof ctx.api !== 'function') throw new TypeError('mountCloudDialog(root, ctx): ctx.api is required');
  return createDialog(root, ctx).destroy;
}

export function openCloudDialog(ctx) {
  return new Promise((resolve) => {
    const host = el('div', 'cl-host');
    document.body.append(host);
    let teardown = null;
    let settled = false;
    const own = Object.create(ctx, {
      onClose: {
        value: (result) => {
          if (settled) return;
          settled = true;
          try { if (typeof ctx.onClose === 'function') ctx.onClose(result); } finally {
            if (teardown) teardown();
            host.remove();
            resolve(result || null);
          }
        },
      },
    });
    teardown = mountCloudDialog(host, own);
  });
}

// ---------------------------------------------------------------- the dialog

function createDialog(root, ctx) {
  const { tr, has, bytes } = translator(ctx);
  const isMac = /mac/i.test(navigator.platform || '') || /Macintosh/.test(navigator.userAgent || '');
  const inEditor = !!(ctx.project && ctx.project.id);   // the wizard has no album yet: no "where do they go" choice

  const st = {
    view: 'loading',          // loading | list | detail | progress | result
    sources: [], google: false, photosMac: false, importRoot: '', loadError: '',
    counts: new Map(),        // source id -> {state: counting|done|error, local, cloudOnly, cloudBytes, truncated}
    countGen: 0,
    card: null,               // the open card: {key, type: folder|found_takeout|archive|mac|google, id?, kind?}
    confirm: false,           // the explicit "download these N photos" step is showing
    place: 'by_date',
    busy: false, picking: false, formError: '',
    picked: null,             // the /api/cloud/pick-archives answer for the open archive card
    mac: null,                // {loading, auth, collections, selected, download, filter, error}
    job: null, pid: null, via: '', cancelRequested: false,
    result: null,             // {kind: done|folder|cancelled|error, added, skipped, warnings, message}
    imported: false, totalAdded: 0,
  };
  let alive = true;
  let lastView = '';
  const timers = new Set();
  const countEls = new Map();  // source id -> the count line of its card in the list
  const prog = {};             // live nodes of the progress view
  const prevFocus = document.activeElement;

  const later = (fn, ms) => {
    const id = setTimeout(() => { timers.delete(id); if (alive) fn(); }, ms);
    timers.add(id);
  };
  const sleep = (ms) => new Promise((resolve) => later(resolve, ms));

  // ---- skeleton
  const back = el('div', 'cl-back');
  back.hidden = true;
  const box = el('div', 'cl');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const head = el('div', 'cl-head');
  const backBtn = button('', { cls: 'cl-icon-btn', iconName: 'back', fk: 'head-back', title: tr('cloud.back'), onClick: () => goBack() });
  const title = el('h2', 'cl-title');
  title.id = uid('title');
  title.tabIndex = -1;
  box.setAttribute('aria-labelledby', title.id);
  const closeBtn = button('', { cls: 'cl-icon-btn', iconName: 'x', fk: 'head-close', title: tr('cloud.close'), onClick: () => close() });
  add(head, backBtn, title, closeBtn);
  const body = el('div', 'cl-body');
  const foot = el('div', 'cl-foot');
  add(box, head, body, foot);
  back.append(box);
  root.append(back);

  // Capture on window: while the dialog is open every key is its own, so the editor behind it never undoes,
  // moves pages or closes a drawer, even when focus has fallen out of the dialog.
  window.addEventListener('keydown', onKey, true);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });

  ensureStyles().then(() => {
    if (!alive) return;
    back.hidden = false;
    requestAnimationFrame(() => { if (alive) { back.classList.add('in'); focusView(); } });
  });
  loadSources();

  // ---------------------------------------------------------------- lifecycle

  function destroy() {
    if (!alive) return;
    alive = false;
    for (const id of timers) clearTimeout(id);
    timers.clear();
    window.removeEventListener('keydown', onKey, true);
    back.remove();
    if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) prevFocus.focus();
  }

  function close() {
    if (!alive || st.view === 'progress' || st.busy) return;
    const result = st.imported ? { added: st.totalAdded } : null;
    destroy();
    if (typeof ctx.onClose === 'function') ctx.onClose(result);
  }

  function onKey(e) {
    if (!alive) return;
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (st.confirm && !st.busy) { st.confirm = false; render(); } else close();
    } else if (e.key === 'Tab') {
      const items = [...box.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])')]
        .filter((n) => !n.disabled && n.getClientRects().length);
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      const inside = box.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first || document.activeElement === title)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
    }
  }

  // ---------------------------------------------------------------- rendering

  function render() {
    if (!alive) return;
    const focusKey = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.fk : '';
    const sameView = lastView === st.view + ':' + (st.card ? st.card.key : '');
    const scroll = sameView ? body.scrollTop : 0;
    body.textContent = '';
    foot.textContent = '';
    countEls.clear();
    for (const k of Object.keys(prog)) delete prog[k];
    box.dataset.view = st.view;
    backBtn.hidden = st.view !== 'detail';
    closeBtn.hidden = st.view === 'progress';
    if (st.view === 'loading') viewLoading();
    else if (st.view === 'list') viewList();
    else if (st.view === 'detail') viewDetail();
    else if (st.view === 'progress') viewProgress();
    else viewResult();
    foot.hidden = !foot.childElementCount;
    body.scrollTop = scroll;
    lastView = st.view + ':' + (st.card ? st.card.key : '');
    if (sameView && focusKey) {
      const again = box.querySelector(`[data-fk="${CSS.escape(focusKey)}"]`);
      if (again && !again.disabled) again.focus({ preventScroll: true });
    }
    if (!sameView || !box.contains(document.activeElement)) focusView();
  }

  /** A new view: focus its first offered action, else the title (so a screen reader reads where we are). */
  function focusView() {
    if (!alive || back.hidden) return;
    const target = box.querySelector('[data-autofocus]:not(:disabled)') || title;
    target.focus({ preventScroll: true });
  }

  function setFoot(left, right) {
    const l = el('div', 'cl-foot-left'), r = el('div', 'cl-foot-right');
    add(l, left);
    add(r, right);
    add(foot, l, r);
  }

  function notice(tone, iconName, heading, text, extra = null) {
    const n = el('div', 'cl-notice ' + tone);
    const c = el('div', 'cl-notice-text');
    add(c, heading ? el('strong', '', heading) : null, text ? el('span', '', text) : null, extra);
    add(n, add(el('span', 'cl-notice-ico'), icon(iconName, 18)), c);
    return n;
  }

  function spinnerLine(text) {
    return add(el('div', 'cl-wait'), el('span', 'cl-spinner'), el('span', '', text));
  }

  function formError() {
    if (!st.formError) return null;
    const n = notice('danger', 'alert', null, st.formError);
    n.setAttribute('role', 'alert');
    return n;
  }

  function section(heading, action = null) {
    const s = el('section', 'cl-section');
    const h = el('div', 'cl-section-head');
    add(h, el('h3', 'cl-section-title', heading), action);
    s.append(h);
    return s;
  }

  function chip(iconName, tone = '') {
    return add(el('span', 'cl-chip' + (tone ? ' ' + tone : '')), icon(iconName, 22));
  }

  function card({ key, iconName, heading, sub, meta = null, badge = null, onOpen }) {
    const c = button('', { cls: 'cl-card', fk: 'card-' + key, onClick: onOpen });
    const text = el('span', 'cl-card-text');
    const row = meta || badge
      ? add(el('span', 'cl-card-row'), badge ? el('span', 'cl-badge ' + (badge.tone || ''), badge.text) : null, meta) : null;
    add(text, el('span', 'cl-card-title', heading), sub ? el('span', 'cl-card-sub', sub) : null, row);
    add(c, chip(iconName), text, add(el('span', 'cl-card-go'), icon('chevron', 16)));
    return c;
  }

  function linkButton(key) {
    const b = button('', { cls: 'cl-link', onClick: () => openLink(key) });
    add(b, el('span', '', LINK_TEXT[key] || key), icon('external', 13));
    return b;
  }

  function guide(heading, steps, linkKey, params = {}) {
    const g = el('div', 'cl-guide');
    if (heading) g.append(el('h3', 'cl-guide-title', heading));
    const ol = el('ol', 'cl-steps');
    for (const key of steps) {
      const li = el('li', 'cl-step');
      li.append(rich(tr(key, params), linkKey ? { link: linkButton(linkKey) } : {}));
      ol.append(li);
    }
    g.append(ol);
    return g;
  }

  function placeChoice() {
    if (!inEditor) return null;
    const f = el('fieldset', 'cl-place');
    f.append(el('legend', '', tr('cloud.place_q')));
    const name = uid('place');
    for (const v of ['by_date', 'unplaced']) {
      const lbl = el('label', 'cl-radio');
      const r = el('input');
      r.type = 'radio';
      r.name = name;
      r.value = v;
      r.checked = st.place === v;
      r.dataset.fk = 'place-' + v;
      r.addEventListener('change', () => { if (r.checked) st.place = v; });
      add(lbl, r, add(el('span', 'cl-radio-text'), el('strong', '', tr('cloud.place_' + v)), el('span', '', tr('cloud.place_' + v + '_sub'))));
      f.append(lbl);
    }
    return f;
  }

  function detailHead(iconName, heading, sub) {
    const h = el('div', 'cl-detail-head');
    const text = el('div', 'cl-detail-id');
    add(text, el('div', 'cl-detail-name', heading), sub ? el('div', 'cl-detail-sub', sub) : null);
    add(h, chip(iconName), text);
    return h;
  }

  // ---------------------------------------------------------------- views

  function viewLoading() {
    title.textContent = tr('cloud.title');
    body.append(add(el('div', 'cl-loading'), el('span', 'cl-spinner big'), el('p', '', tr('cloud.loading'))));
  }

  function viewList() {
    title.textContent = tr('cloud.title');
    const w = el('div', 'cl-list');
    w.append(el('p', 'cl-intro', tr('cloud.intro')));
    if (st.loadError) {
      w.append(notice('warn', 'alert', null, st.loadError,
        button(tr('cloud.retry'), { cls: 'cl-text-btn', fk: 'load-retry', onClick: () => loadSources() })));
    }

    const found = foundSources();
    const sFound = section(tr('cloud.sec_found'),
      button(tr('cloud.rescan'), { cls: 'cl-text-btn', iconName: 'refresh', fk: 'rescan', onClick: () => loadSources() }));
    if (found.length) {
      const grid = el('div', 'cl-grid');
      for (const s of found) grid.append(foundCard(s));
      sFound.append(grid);
    } else {
      sFound.append(el('p', 'cl-muted', tr('cloud.none_found')));
    }
    w.append(sFound);

    const direct = [];
    if (showMacCard()) {
      direct.push(card({
        key: 'mac', iconName: 'image', heading: tr('cloud.card.mac'),
        sub: st.photosMac ? tr('cloud.card.mac_sub') : tr('cloud.card.mac_sub_guide'),
        badge: st.photosMac ? null : { text: tr('cloud.card.see_steps'), tone: 'muted' },
        onOpen: () => openCard({ key: 'mac', type: 'mac' }),
      }));
    }
    if (st.google) {
      direct.push(card({
        key: 'google', iconName: 'browser', heading: tr('cloud.card.google'), sub: tr('cloud.card.google_sub'),
        onOpen: () => openCard({ key: 'google', type: 'google' }),
      }));
    }
    if (direct.length) w.append(add(section(tr('cloud.sec_direct')), add(el('div', 'cl-grid'), direct)));

    const archives = add(el('div', 'cl-grid'), ARCHIVE_CARDS.map((a) => card({
      key: 'archive-' + a.kind, iconName: 'archive', heading: tr(a.title), sub: tr(a.sub),
      onOpen: () => openCard({ key: 'archive-' + a.kind, type: 'archive', kind: a.kind }),
    })));
    w.append(add(section(tr('cloud.sec_archives')), archives));

    const other = el('div', 'cl-aside');
    add(other, el('strong', '', tr('cloud.other_title')), el('span', '', tr('cloud.other_text')));
    w.append(other);
    if (st.importRoot) w.append(add(el('p', 'cl-root'), icon('lock', 14), el('span', '', tr('cloud.import_root', { path: st.importRoot }))));
    body.append(w);
  }

  function foundCard(s) {
    if (FOUND_ARCHIVE_KINDS.has(s.kind)) {
      const f = foundArchive(s);
      return card({
        key: s.id, iconName: 'archive', heading: f.heading, sub: f.sub,
        onOpen: () => openCard({ key: s.id, type: 'found_takeout', id: s.id }),
      });
    }
    let badge = null;
    if (s.state === 'needs_permission') badge = { text: tr('cloud.state.needs_permission'), tone: 'warn' };
    else if (s.state === 'may_download') badge = { text: tr('cloud.state.may_download'), tone: 'warn' };
    else if (s.state === 'guide') badge = { text: tr('cloud.state.guide'), tone: 'muted' };
    const meta = countable(s) ? el('span', 'cl-card-meta') : null;
    if (meta) { countEls.set(s.id, meta); paintCountLine(meta, s.id); }
    return card({
      key: s.id, iconName: kindIcon(s.kind), heading: kindName(s.kind), sub: s.label, meta, badge,
      onOpen: () => openCard({ key: s.id, type: 'folder', id: s.id }),
    });
  }

  function paintCountLine(node, id) {
    node.textContent = '';
    const c = st.counts.get(id);
    if (!c || c.state === 'counting') {
      add(node, el('span', 'cl-spinner small'), el('span', 'cl-dim', tr('cloud.card.counting')));
    } else if (c.state === 'error') {
      node.append(el('span', 'cl-dim', tr('cloud.card.count_failed')));
    } else {
      node.append(el('span', '', tr(c.truncated ? 'cloud.n_photos_over' : 'cloud.n_photos', { n: c.local })));
      if (c.cloudOnly) add(node, el('span', 'cl-dot', '·'), el('span', 'cl-cloud-only', tr('cloud.n_cloud_only', { n: c.cloudOnly })));
    }
  }

  function viewDetail() {
    const c = st.card;
    if (c.type === 'folder' || c.type === 'found_takeout') {
      const s = sourceById(c.id);
      if (!s) { st.view = 'list'; st.card = null; viewList(); return; }
      if (c.type === 'folder') viewFolder(s); else viewFoundTakeout(s);
    } else if (c.type === 'archive') viewArchive(ARCHIVE_CARDS.find((a) => a.kind === c.kind) || ARCHIVE_CARDS[2]);
    else if (c.type === 'mac') viewMac();
    else viewGoogle();
  }

  function viewFolder(s) {
    const name = kindName(s.kind);
    title.textContent = tr('cloud.title');
    const w = el('div', 'cl-detail');
    w.append(detailHead(kindIcon(s.kind), name, s.label));

    if (s.state === 'needs_permission' || s.state === 'guide') {
      if (s.state === 'needs_permission' && isMac) {
        add(w, guide(tr('cloud.perm.title'), ['cloud.perm.mac.1', 'cloud.perm.mac.2', 'cloud.perm.mac.3'], null, { kind: name }),
          button(tr('cloud.perm.open_settings'), { cls: 'btn small secondary cl-inline-btn', iconName: 'external', fk: 'settings', onClick: () => openLink('mac_privacy_files') }));
      } else if (s.state === 'needs_permission') {
        w.append(notice('warn', 'lock', tr('cloud.perm.title'), tr('cloud.perm.win', { kind: name })));
      } else {
        w.append(notice('info', 'info', tr('cloud.guide_state.title'), tr('cloud.guide_state.text', { kind: name })));
      }
      body.append(w);
      const again = button(tr('cloud.rescan'), { cls: 'btn primary', iconName: 'refresh', fk: 'rescan-detail', onClick: () => loadSources() });
      again.dataset.autofocus = '';
      setFoot(null, again);
      return;
    }

    const c = st.counts.get(s.id);
    const mayDownload = s.state === 'may_download';
    if (!c || c.state === 'counting') {
      w.append(spinnerLine(tr('cloud.folder.counting')));
    } else if (c.state === 'error') {
      w.append(notice('warn', 'alert', null, tr('cloud.folder.count_failed')));
    } else {
      w.append(add(el('p', 'cl-stat'), icon('check', 18),
        el('span', '', c.truncated ? tr('cloud.n_photos_over', { n: c.local }) : tr('cloud.folder.local', { n: c.local }))));
      if (c.truncated) w.append(el('p', 'cl-note', tr('cloud.folder.truncated')));
      if (c.cloudOnly && !mayDownload) {
        w.append(notice('warn', 'cloud', tr('cloud.folder.cloud_only_title', { n: c.cloudOnly }),
          tr('cloud.folder.cloud_only_text', { size: bytes(c.cloudBytes), kind: name }),
          KEEP_TIP_KINDS.has(s.kind) ? el('span', 'cl-tip', tr('cloud.folder.keep_tip')) : null));
      }
    }
    if (mayDownload) {
      w.append(notice('warn', 'cloud', tr('cloud.folder.may_download_title'), tr('cloud.folder.may_download_text', { kind: name })));
    }
    w.append(add(el('p', 'cl-note with-ico'), icon('folder', 15), el('span', '', tr('cloud.folder.in_place'))));
    add(w, st.confirm ? null : placeChoice(), formError());

    const counted = c && c.state === 'done';
    const local = counted ? c.local : 0;
    const cloudOnly = counted ? c.cloudOnly : 0;
    if (st.confirm) {
      const known = !mayDownload && counted && cloudOnly ? { n: cloudOnly, size: bytes(c.cloudBytes) } : null;
      w.append(confirmPanel(name, known));
      body.append(w);
      const go = button(known ? tr('cloud.confirm.go', known) : tr('cloud.confirm.go_unknown'),
        { cls: 'btn primary', iconName: 'download', fk: 'confirm-go', busy: st.busy, onClick: () => addFolderSource(s, true) });
      go.dataset.autofocus = '';
      setFoot(null, [button(tr('cloud.confirm.cancel'), { cls: 'btn ghost', fk: 'confirm-no', disabled: st.busy, onClick: () => { st.confirm = false; render(); } }), go]);
      return;
    }
    body.append(w);

    if (mayDownload) {
      const b = button(tr('cloud.folder.add_anyway'), { cls: 'btn primary', fk: 'ask-download', onClick: () => askDownload() });
      b.dataset.autofocus = '';
      setFoot(null, b);
      return;
    }
    const right = [];
    if (counted && cloudOnly) {
      right.push(button(tr(local ? 'cloud.folder.also_download' : 'cloud.folder.download_all', { n: cloudOnly }),
        { cls: local ? 'btn secondary' : 'btn primary', iconName: 'download', fk: 'ask-download', disabled: st.busy, onClick: () => askDownload() }));
    }
    if (!counted || local || !cloudOnly) {
      const addBtn = button(counted && local ? tr('cloud.folder.add_local', { n: local }) : tr('cloud.folder.add'),
        { cls: 'btn primary', iconName: 'check', fk: 'add-local', busy: st.busy, onClick: () => addFolderSource(s, false) });
      addBtn.dataset.autofocus = '';
      right.push(addBtn);
    } else {
      right[0].dataset.autofocus = '';
    }
    setFoot(null, right);
  }

  function confirmPanel(name, known) {
    const p = el('div', 'cl-confirm');
    p.setAttribute('role', 'group');
    add(p, add(el('div', 'cl-confirm-head'), icon('download', 20), el('strong', '', tr('cloud.confirm.title'))),
      el('p', '', known ? tr('cloud.confirm.text', { kind: name, size: known.size }) : tr('cloud.confirm.text_unknown', { kind: name })));
    return p;
  }

  /** The heading, the sub-line and the lead of a Takeout (archive parts, or a folder already unpacked) or of the
   *  icloud.com zips found in Downloads. */
  function foundArchive(s) {
    const parts = num(s.parts);
    if (s.kind === 'icloud_zip') {
      return { parts, heading: tr('cloud.card.found_icloud_zip'),
        sub: tr('cloud.n_archives', { n: parts }) + ' · ' + tr('cloud.card.in_downloads'),
        lead: tr('cloud.found_icloud_zip.text', { n: parts }) };
    }
    if (!parts) return { parts, heading: tr('cloud.card.found_takeout_folder'), sub: s.label, lead: tr('cloud.found_takeout.folder') };
    return { parts, heading: tr('cloud.card.found_takeout'),
      sub: tr('cloud.n_parts', { n: parts }) + ' · ' + tr('cloud.card.in_downloads'),
      lead: tr('cloud.found_takeout.text', { n: parts }) };
  }

  function viewFoundTakeout(s) {
    const { parts, heading, sub, lead } = foundArchive(s);
    title.textContent = tr('cloud.title');
    const w = el('div', 'cl-detail');
    w.append(detailHead('archive', heading, sub));
    w.append(el('p', 'cl-lead', lead));
    if (parts && st.importRoot) w.append(add(el('p', 'cl-note with-ico'), icon('lock', 15), el('span', '', tr('cloud.picked.dest', { path: st.importRoot }))));
    add(w, placeChoice(), formError());
    body.append(w);
    const go = button(parts ? tr('cloud.found_takeout.go') : tr('cloud.folder.add'), {
      cls: 'btn primary', iconName: parts ? 'download' : 'check', fk: 'go', busy: st.busy,
      onClick: () => startImport(parts ? { via: 'archive', source: s.id, download: false } : { via: 'folder', source: s.id, download: false }),
    });
    go.dataset.autofocus = '';
    setFoot(null, go);
  }

  function viewArchive(a) {
    title.textContent = tr('cloud.title');
    const w = el('div', 'cl-detail');
    w.append(detailHead('archive', tr(a.title), tr(a.sub)));
    const p = st.picked;
    if (!p) {
      w.append(guide(tr('cloud.guide.title'), a.steps, a.link));
      if (a.kind === 'takeout') {
        w.append(el('p', 'cl-note', tr('cloud.guide.takeout.note')));
        if (!st.google) w.append(el('p', 'cl-note', tr('cloud.guide.google_off')));
      }
    } else {
      w.append(pickedBlock(p));
      if (p.missing.length) {
        const list = el('ul', 'cl-missing');
        for (const name of p.missing) list.append(el('li', '', name));
        w.append(notice('warn', 'alert', tr('cloud.picked.missing', { n: p.missing.length }), tr('cloud.picked.missing_text'), list));
      }
      if (!p.photos) w.append(notice('warn', 'alert', null, tr('cloud.picked.none')));
      if (st.importRoot) w.append(add(el('p', 'cl-note with-ico'), icon('lock', 15), el('span', '', tr('cloud.picked.dest', { path: st.importRoot }))));
      add(w, placeChoice());
    }
    add(w, formError());
    body.append(w);
    if (!p) {
      const pick = button(tr(a.many ? 'cloud.pick.many' : 'cloud.pick.one'), {
        cls: 'btn primary', iconName: 'archive', fk: 'pick', busy: st.picking, onClick: () => pickArchives(a),
      });
      pick.dataset.autofocus = '';
      setFoot(null, pick);
      return;
    }
    const go = button(tr('cloud.import_n', { n: p.photos }), {
      cls: 'btn primary', iconName: 'download', fk: 'import', busy: st.busy, disabled: !p.photos,
      onClick: () => startImport({ via: 'archive', ticket: p.ticket, download: false }),
    });
    go.dataset.autofocus = '';
    setFoot(button(tr('cloud.pick.again'), { cls: 'btn ghost', fk: 'pick-again', busy: st.picking, disabled: st.busy, onClick: () => pickArchives(a) }), go);
  }

  function pickedBlock(p) {
    const b = el('div', 'cl-picked');
    const headRow = el('div', 'cl-picked-head');
    add(headRow, el('span', 'cl-picked-label', tr('cloud.picked.title')),
      el('span', 'cl-badge muted', tr(p.kind === 'takeout' ? 'cloud.picked.kind_takeout' : 'cloud.picked.kind_zip')));
    b.append(headRow);
    const list = el('ul', 'cl-files');
    for (const f of p.files) {
      add(list, add(el('li', 'cl-file'), icon('archive', 16), el('span', 'cl-file-name', f.name), el('span', 'cl-file-size', bytes(f.size))));
    }
    b.append(list);
    b.append(add(el('div', 'cl-picked-sum'), el('strong', '', tr('cloud.n_photos', { n: p.photos })), el('span', 'cl-dot', '·'), el('span', '', bytes(p.bytes))));
    return b;
  }

  function viewMac() {
    title.textContent = tr('cloud.title');
    const w = el('div', 'cl-detail');
    w.append(detailHead('image', tr('cloud.card.mac'), st.photosMac ? tr('cloud.card.mac_sub') : tr('cloud.card.mac_sub_guide')));
    if (!st.photosMac) {
      add(w, notice('info', 'info', null, tr('cloud.mac.unpackaged')),
        guide(null, ['cloud.guide.mac.1', 'cloud.guide.mac.2', 'cloud.guide.mac.3'], null), placeChoice(), formError());
      body.append(w);
      const pick = button(tr('cloud.mac.pick_folder'), { cls: 'btn primary', iconName: 'folder', fk: 'mac-folder', busy: st.busy, onClick: () => addExportedFolder() });
      pick.dataset.autofocus = '';
      setFoot(null, pick);
      return;
    }
    const m = st.mac || {};
    if (m.loading) {
      w.append(spinnerLine(tr('cloud.mac.waiting')));
      body.append(w);
      return;
    }
    if (m.error) {
      w.append(notice('danger', 'alert', null, m.error));
      body.append(w);
      setFoot(null, button(tr('cloud.retry'), { cls: 'btn primary', iconName: 'refresh', fk: 'mac-retry', onClick: () => loadMac() }));
      return;
    }
    if (m.auth === 'denied') {
      add(w, guide(tr('cloud.mac.denied_title'), ['cloud.mac.denied.1', 'cloud.mac.denied.2', 'cloud.mac.denied.3'], null),
        button(tr('cloud.perm.open_settings'), { cls: 'btn small secondary cl-inline-btn', iconName: 'external', fk: 'settings', onClick: () => openLink('mac_privacy_photos') }),
        el('p', 'cl-note', tr('cloud.mac.update_note')));
      body.append(w);
      const retry = button(tr('cloud.retry'), { cls: 'btn primary', iconName: 'refresh', fk: 'mac-retry', onClick: () => loadMac() });
      retry.dataset.autofocus = '';
      setFoot(null, retry);
      return;
    }
    if (m.auth === 'limited') w.append(notice('info', 'info', null, tr('cloud.mac.limited')));
    if (!m.collections.length) {
      w.append(el('p', 'cl-muted', tr('cloud.mac.empty')));
      body.append(w);
      return;
    }
    if (m.collections.length >= MAC_FILTER_FROM) {
      const box2 = el('label', 'cl-search');
      const input = el('input');
      input.type = 'search';
      input.placeholder = tr('cloud.mac.search');
      input.setAttribute('aria-label', tr('cloud.mac.search'));
      input.value = m.filter;
      input.dataset.fk = 'mac-filter';
      input.addEventListener('input', () => { m.filter = input.value; fillMacList(listBox); });
      add(box2, icon('search', 16), input);
      w.append(box2);
    }
    const listBox = el('div', 'cl-collections');
    fillMacList(listBox);
    w.append(listBox);

    const dl = el('label', 'cl-check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = m.download;
    cb.dataset.fk = 'mac-download';
    cb.addEventListener('change', () => { m.download = cb.checked; });
    add(dl, cb, add(el('span', 'cl-radio-text'), el('strong', '', tr('cloud.mac.download')), el('span', '', tr('cloud.mac.download_sub'))));
    w.append(dl);
    if (st.importRoot) w.append(add(el('p', 'cl-note with-ico'), icon('lock', 15), el('span', '', tr('cloud.mac.dest', { path: st.importRoot }))));
    add(w, el('p', 'cl-note', tr('cloud.mac.update_note')), placeChoice(), formError());
    body.append(w);
    prog.macGo = button('', { cls: 'btn primary', iconName: 'download', fk: 'mac-go', busy: st.busy, onClick: () => {
      if (m.selected) startImport({ via: 'mac', collection: m.selected, download: m.download === true });
    } });
    setFoot(null, prog.macGo);
    updateMacGo();
  }

  function fillMacList(listBox) {
    const m = st.mac;
    listBox.textContent = '';
    const q = fold(m.filter).trim();
    const groupName = uid('mac');
    let shown = 0;
    for (const [kind, label] of [['album', tr('cloud.mac.albums')], ['year', tr('cloud.mac.years')]]) {
      const items = m.collections.filter((c) => c.kind === kind && (!q || fold(c.title).includes(q)));
      if (!items.length) continue;
      const g = el('div', 'cl-coll-group');
      g.setAttribute('role', 'radiogroup');
      g.setAttribute('aria-label', label);
      g.append(el('div', 'cl-coll-label', label));
      for (const c of items) {
        const row = el('label', 'cl-coll');
        const r = el('input');
        r.type = 'radio';
        r.name = groupName;
        r.value = c.id;
        r.checked = m.selected === c.id;
        r.dataset.fk = 'mac-' + c.id;
        r.addEventListener('change', () => { if (r.checked) { m.selected = c.id; updateMacGo(); } });
        add(row, r, el('span', 'cl-coll-title', c.title), el('span', 'cl-coll-count', tr('cloud.n_photos', { n: c.count })));
        g.append(row);
        shown++;
      }
      listBox.append(g);
    }
    if (!shown) listBox.append(el('p', 'cl-muted', tr('cloud.mac.no_match')));
  }

  function updateMacGo() {
    const b = prog.macGo;
    if (!b || !st.mac) return;
    const sel = st.mac.collections.find((c) => c.id === st.mac.selected);
    const lbl = b.querySelector('.lbl') || b.appendChild(el('span', 'lbl'));
    lbl.textContent = sel ? tr('cloud.import_n', { n: sel.count }) : tr('cloud.mac.choose');
    b.disabled = !sel || st.busy;
  }

  function viewGoogle() {
    title.textContent = tr('cloud.title');
    const w = el('div', 'cl-detail');
    w.append(detailHead('browser', tr('cloud.card.google'), tr('cloud.card.google_sub')));
    w.append(el('p', 'cl-lead', tr('cloud.google.how')));
    const facts = el('ul', 'cl-facts');
    for (const k of ['cloud.google.limit', 'cloud.google.albums', 'cloud.google.gps', 'cloud.google.videos', 'cloud.google.private']) {
      facts.append(el('li', '', tr(k)));
    }
    add(w, facts, placeChoice(), formError());
    body.append(w);
    const go = button(tr('cloud.google.go'), { cls: 'btn primary', iconName: 'external', fk: 'google-go', busy: st.busy,
      onClick: () => startImport({ via: 'google', download: false }) });
    go.dataset.autofocus = '';
    setFoot(null, go);
  }

  function viewProgress() {
    title.textContent = tr('cloud.progress.title');
    const w = el('div', 'cl-progress');
    const ico = st.via === 'google' ? 'browser' : st.via === 'folder' ? 'folder' : st.via === 'mac' ? 'image' : 'archive';
    prog.phase = el('div', 'cl-phase');
    prog.phase.setAttribute('aria-live', 'polite');
    prog.bar = el('div', 'cl-bar');
    prog.bar.setAttribute('role', 'progressbar');
    prog.bar.setAttribute('aria-valuemin', '0');
    prog.bar.setAttribute('aria-valuemax', '100');
    prog.fill = el('div', 'cl-bar-fill');
    prog.bar.append(prog.fill);
    prog.count = el('div', 'cl-count');
    prog.hints = el('ul', 'cl-facts compact');
    for (const k of ['cloud.google.limit', 'cloud.google.albums']) prog.hints.append(el('li', '', tr(k)));
    add(w, add(el('div', 'cl-progress-ico'), icon(ico, 28)), prog.phase, prog.bar, prog.count, prog.hints,
      el('p', 'cl-note', tr('cloud.progress.keep_open')));
    body.append(w);
    prog.cancel = button(tr('cloud.cancel'), { cls: 'btn secondary', iconName: 'stop', fk: 'cancel', onClick: () => cancelJob() });
    prog.cancel.dataset.autofocus = '';
    setFoot(null, prog.cancel);
    updateProgress();
  }

  function updateProgress() {
    if (st.view !== 'progress' || !prog.phase) return;
    const j = st.job || {};
    const total = num(j.total);
    const done = Math.min(num(j.done), total);
    let phase = PHASES.has(j.phase) ? j.phase : 'start';
    const picking = st.via === 'google' && phase !== 'scan' && total === 0;
    if (picking) phase = 'pick';
    prog.phase.textContent = st.cancelRequested ? tr('cloud.cancelling') : tr('cloud.phase.' + phase);
    if (total > 0 && !st.cancelRequested) {
      const pct = Math.round((done / total) * 100);
      prog.bar.classList.remove('indeterminate');
      prog.fill.style.width = pct + '%';
      prog.bar.setAttribute('aria-valuenow', String(pct));
      prog.count.textContent = tr('cloud.progress.count', { done, total });
    } else {
      prog.bar.classList.add('indeterminate');
      prog.fill.style.width = '';
      prog.bar.removeAttribute('aria-valuenow');
      prog.count.textContent = '';
    }
    prog.hints.hidden = !picking || st.cancelRequested;
    prog.cancel.disabled = st.cancelRequested;
    prog.cancel.querySelector('.lbl').textContent = st.cancelRequested ? tr('cloud.cancelling') : tr('cloud.cancel');
  }

  function viewResult() {
    const r = st.result || { kind: 'error', message: tr('cloud.err.generic') };
    const w = el('div', 'cl-result ' + r.kind);
    const iconName = r.kind === 'done' || r.kind === 'folder' ? 'check' : r.kind === 'cancelled' ? 'stop' : 'alert';
    w.append(add(el('div', 'cl-result-ico'), icon(iconName, 30)));
    if (r.kind === 'done' || r.kind === 'folder') {
      title.textContent = tr('cloud.done.title');
      w.append(el('p', 'cl-result-main', r.kind === 'folder' ? tr('cloud.done.folder_added') : tr('cloud.done.added', { n: r.added })));
      if (r.skipped) w.append(notice('warn', 'cloud', null, tr('cloud.done.skipped', { n: r.skipped })));
      if (r.warnings.includes('takeout_part_missing')) w.append(notice('warn', 'alert', null, tr('cloud.done.part_missing')));
      body.append(w);
      const ok = button(tr('cloud.done.close'), { cls: 'btn primary', iconName: 'check', fk: 'done', onClick: () => close() });
      ok.dataset.autofocus = '';
      setFoot(button(tr('cloud.done.more'), { cls: 'btn ghost', fk: 'more', onClick: () => toList() }), ok);
      return;
    }
    if (r.kind === 'cancelled') {
      title.textContent = tr('cloud.cancelled.title');
      w.append(el('p', 'cl-result-main', tr('cloud.cancelled.text')));
    } else {
      title.textContent = tr('cloud.error.title');
      const p = el('p', 'cl-result-main', r.message);
      p.setAttribute('role', 'alert');
      w.append(p);
    }
    body.append(w);
    const closeB = button(tr('cloud.close'), { cls: 'btn secondary', fk: 'result-close', onClick: () => close() });
    const backB = r.kind === 'error' && st.card
      ? button(tr('cloud.back'), { cls: 'btn primary', iconName: 'back', fk: 'result-back', onClick: () => { st.view = 'detail'; render(); } })
      : button(tr('cloud.to_sources'), { cls: 'btn primary', iconName: 'back', fk: 'result-back', onClick: () => toList() });
    backB.dataset.autofocus = '';
    setFoot(null, [closeB, backB]);
  }

  // ---------------------------------------------------------------- navigation

  function openCard(c) {
    st.card = c;
    st.confirm = false;
    st.picked = null;
    st.formError = '';
    st.view = 'detail';
    if (c.type === 'folder') {
      const s = sourceById(c.id);
      if (s && countable(s) && !st.counts.has(s.id)) runCount(s.id, st.countGen);
    }
    if (c.type === 'mac' && st.photosMac) loadMac();
    else render();
  }

  function goBack() {
    if (st.busy || st.picking) return;
    if (st.confirm) { st.confirm = false; render(); return; }
    const key = st.card ? st.card.key : '';
    toList();
    const again = key && box.querySelector(`[data-fk="${CSS.escape('card-' + key)}"]`);
    if (again) again.focus();
  }

  function toList() {
    st.view = 'list';
    st.card = null;
    st.confirm = false;
    st.picked = null;
    st.formError = '';
    st.result = null;
    render();
  }

  function askDownload() {
    st.confirm = true;
    st.formError = '';
    render();
  }

  // ---------------------------------------------------------------- server calls

  async function loadSources() {
    if (st.busy) return;
    st.view = 'loading';
    st.card = null;
    st.confirm = false;
    st.formError = '';
    st.loadError = '';
    st.counts.clear();
    const gen = ++st.countGen;
    render();
    let r = null;
    try {
      r = await ctx.api('GET', '/api/cloud/sources');
    } catch (err) {
      console.warn('[albumist] cloud sources', err);
      if (!alive || gen !== st.countGen) return;
      st.loadError = tr(err && err.error === 'offline' ? 'cloud.err.offline' : 'cloud.load_error');
    }
    if (!alive || gen !== st.countGen) return;
    const list = r && Array.isArray(r.sources) ? r.sources : [];
    st.sources = list.filter((s) => s && typeof s.id === 'string' && typeof s.kind === 'string').map((s) => ({
      id: s.id, kind: s.kind, label: typeof s.label === 'string' ? s.label : '',
      state: typeof s.state === 'string' ? s.state : 'ready', parts: num(s.parts),
    }));
    st.google = !!(r && r.google === true);
    st.photosMac = !!(r && r.photos_mac === true);
    st.importRoot = r && typeof r.import_root === 'string' ? r.import_root : '';
    st.view = 'list';
    render();
    countAll(gen);
  }

  /** Counts run one after another (metadata only, capped server-side), so the list fills in without a burst. */
  async function countAll(gen) {
    for (const s of foundSources()) {
      if (!alive || gen !== st.countGen) return;
      if (countable(s) && !st.counts.has(s.id)) await runCount(s.id, gen);
    }
  }

  async function runCount(id, gen) {
    st.counts.set(id, { state: 'counting' });
    paintCount(id);
    let result = { state: 'error' };
    try {
      await ctx.api('POST', '/api/cloud/count', { source: id });
      const t0 = Date.now();
      while (alive && gen === st.countGen) {
        await sleep(COUNT_POLL_MS);
        if (!alive || gen !== st.countGen) return;
        const r = await ctx.api('GET', '/api/cloud/count?source=' + encodeURIComponent(id));
        if (r && r.state === 'done') {
          result = { state: 'done', local: num(r.local), cloudOnly: num(r.cloud_only), cloudBytes: num(r.cloud_only_bytes), truncated: r.truncated === true };
          break;
        }
        if (r && r.state !== 'running' && r.state !== 'idle') break;
        if (Date.now() - t0 > COUNT_GIVE_UP_MS) break;
      }
    } catch (err) {
      console.warn('[albumist] cloud count', err);
    }
    if (!alive || gen !== st.countGen) return;
    st.counts.set(id, result);
    paintCount(id);
  }

  function paintCount(id) {
    if (st.view === 'list') {
      const node = countEls.get(id);
      if (node) paintCountLine(node, id);
    } else if (st.view === 'detail' && st.card && st.card.id === id && !st.busy) {
      render();
    }
  }

  async function loadMac() {
    st.mac = { loading: true, auth: null, collections: [], selected: null, download: false, filter: '', error: '' };
    render();
    const m = st.mac;
    try {
      const r = await ctx.api('GET', '/api/cloud/mac/collections');
      m.auth = r && typeof r.auth === 'string' ? r.auth : 'denied';
      m.collections = (r && Array.isArray(r.collections) ? r.collections : [])
        .filter((c) => c && (typeof c.id === 'string' || typeof c.id === 'number'))
        .map((c) => ({ id: String(c.id), title: typeof c.title === 'string' ? c.title : String(c.id), count: num(c.count), kind: c.kind === 'year' ? 'year' : 'album' }));
    } catch (err) {
      console.warn('[albumist] photos collections', err);
      if (err && err.error === 'photos_denied') m.auth = 'denied';
      else m.error = errText(err);
    }
    m.loading = false;
    if (alive && st.mac === m) render();
  }

  async function pickArchives(a) {
    if (st.picking || st.busy) return;
    st.picking = true;
    st.formError = '';
    render();
    try {
      const r = typeof ctx.pickFiles === 'function'
        ? await ctx.pickFiles({ kind: a.kind, multiple: a.many })
        : await ctx.api('POST', '/api/cloud/pick-archives', {});
      if (r && r.unsupported) st.formError = tr('cloud.err.pick_unsupported');
      else if (r && !r.cancelled && typeof r.ticket === 'string') {
        st.picked = {
          ticket: r.ticket,
          kind: r.kind === 'takeout' ? 'takeout' : 'zip',
          files: (Array.isArray(r.files) ? r.files : []).map((f) => ({ name: String((f && f.name) || ''), size: num(f && f.size) })),
          photos: num(r.photos),
          bytes: num(r.bytes),
          missing: (Array.isArray(r.missing_parts) ? r.missing_parts : []).map(String),
        };
      }
    } catch (err) {
      console.warn('[albumist] pick archives', err);
      st.formError = errText(err);
    }
    st.picking = false;
    render();
  }

  /** The album to import into: the open one, or (wizard) the one ensureProject() creates. */
  async function target() {
    const p = ctx.project;
    if (p && p.id) return { id: p.id, version: p.version };
    if (typeof ctx.ensureProject === 'function') {
      const r = await ctx.ensureProject();
      if (r && typeof r === 'object' && r.id) return { id: r.id, version: r.version };
      if (typeof r === 'string' && r) return { id: r, version: ctx.project ? ctx.project.version : undefined };
    }
    throw { error: 'no_project' };
  }

  /** POST with the album version; a stale version (someone else edited) is refreshed once and retried. */
  async function postVersioned(path, payload) {
    const tg = await target();
    try {
      await ctx.api('POST', path(tg.id), { ...payload, version: tg.version });
    } catch (err) {
      if (!(err && err.status === 409 && err.error === 'stale_version' && typeof ctx.reloadProject === 'function')) throw err;
      const view = await ctx.reloadProject();
      const version = view && view.version !== undefined ? view.version : (ctx.project && ctx.project.version);
      await ctx.api('POST', path(tg.id), { ...payload, version });
    }
    return tg.id;
  }

  const cloudPath = (pid) => '/api/projects/' + encodeURIComponent(pid) + '/cloud';

  function addFolderSource(s, download) {
    startImport({ via: 'folder', source: s.id, download: download === true });
  }

  async function startImport(payload) {
    if (st.busy) return;
    st.busy = true;
    st.formError = '';
    render();
    try {
      const body = { ...payload, place: inEditor ? st.place : 'by_date' };
      st.pid = await postVersioned(cloudPath, body);
      st.busy = false;
      st.via = payload.via;
      st.job = { state: 'running', phase: '', done: 0, total: 0 };
      st.cancelRequested = false;
      st.confirm = false;
      st.view = 'progress';
      render();
      pollJob();
    } catch (err) {
      console.warn('[albumist] cloud import', err);
      st.busy = false;
      if (err && err.error === 'photos_denied' && st.mac) st.mac.auth = 'denied';
      else st.formError = errText(err);
      st.confirm = false;
      render();
    }
  }

  async function pollJob() {
    let fails = 0;
    let idle = 0;
    while (alive && st.view === 'progress') {
      await sleep(JOB_POLL_MS);
      if (!alive) return;
      let r;
      try {
        r = await ctx.api('GET', cloudPath(st.pid));
        fails = 0;
      } catch (err) {
        if (++fails < JOB_POLL_FAILS) continue;
        finish({ kind: 'error', message: errText(err) });
        return;
      }
      if (!r || r.state === 'running') {
        st.job = r || st.job;
        updateProgress();
        continue;
      }
      if (r.state === 'idle' && ++idle < 4 && !st.cancelRequested) continue;
      if (r.state === 'done') {
        const res = r.result && typeof r.result === 'object' ? r.result : {};
        const warnings = Array.isArray(res.warnings) ? res.warnings.map(String) : (typeof res.warning === 'string' ? [res.warning] : []);
        if (r.error === 'takeout_part_missing') warnings.push('takeout_part_missing');
        st.imported = true;
        st.totalAdded += num(res.added);
        finish({ kind: 'done', added: num(res.added), skipped: num(res.skipped_cloud_only), warnings });
        reload();
        return;
      }
      if (st.cancelRequested || r.error === 'cancelled' || r.state === 'cancelled') { finish({ kind: 'cancelled' }); return; }
      finish({ kind: 'error', message: errText({ error: r.error || 'generic' }) });
      return;
    }
  }

  function finish(result) {
    st.result = { added: 0, skipped: 0, warnings: [], ...result };
    st.view = 'result';
    render();
  }

  function reload() {
    if (typeof ctx.reloadProject !== 'function') return;
    Promise.resolve().then(() => ctx.reloadProject()).catch((err) => console.warn('[albumist] reload after cloud import', err));
  }

  async function cancelJob() {
    if (st.cancelRequested || !st.pid) return;
    st.cancelRequested = true;
    updateProgress();
    try {
      await ctx.api('POST', cloudPath(st.pid) + '/cancel', {});
    } catch (err) {
      // the job may have just finished; the next poll shows whichever state it ended in
      console.warn('[albumist] cloud cancel', err);
    }
  }

  /** The "export from Photos" guide ends with the user's own folder: the plain multi-folder add (SPEC §11.1). */
  async function addExportedFolder() {
    if (st.busy) return;
    if (typeof ctx.pickFolder !== 'function') { st.formError = tr('cloud.err.pick_unsupported'); render(); return; }
    st.formError = '';
    let path = null;
    try {
      path = await ctx.pickFolder();
    } catch (err) {
      console.warn('[albumist] pick folder', err);
      st.formError = errText(err);
      render();
      return;
    }
    if (!alive || !path) return;
    st.busy = true;
    render();
    const place = inEditor ? st.place : 'by_date';
    try {
      if (typeof ctx.addFolder === 'function') await ctx.addFolder(path, place);
      else await postVersioned((pid) => '/api/projects/' + encodeURIComponent(pid) + '/folders', { add: path, place });
      st.busy = false;
      st.imported = true;
      finish({ kind: 'folder' });
      reload();
    } catch (err) {
      console.warn('[albumist] add exported folder', err);
      st.busy = false;
      st.formError = errText(err);
      render();
    }
  }

  async function openLink(key) {
    try {
      if (typeof ctx.openLink === 'function') await ctx.openLink(key);
      else await ctx.api('POST', '/api/cloud/open-link', { link: key });
    } catch (err) {
      console.warn('[albumist] open link', key, err);
      const msg = SETTINGS_LINKS.has(key) ? tr('cloud.err.settings_failed') : tr('cloud.err.link_failed', { url: LINK_TEXT[key] || '' });
      if (typeof ctx.toast === 'function') ctx.toast(msg, 'error');
      else { st.formError = msg; render(); }
    }
  }

  // ---------------------------------------------------------------- lookups

  function errText(err, fallbackKey = 'cloud.err.generic') {
    const key = (err && (err.error || err.key)) || '';
    if (key && has('cloud.err.' + key)) return tr('cloud.err.' + key);
    if (key && typeof ctx.t === 'function') {
      const known = typeof ctx.hasKey === 'function' ? ctx.hasKey('err.' + key) : true;
      if (known) {
        const s = ctx.t('err.' + key);
        if (s && s !== 'err.' + key) return s;
      }
    }
    return tr(fallbackKey);
  }

  function sourceById(id) { return st.sources.find((s) => s.id === id) || null; }
  function foundSources() { return st.sources.filter((s) => s.kind !== 'photos_mac'); }
  function countable(s) { return !FOUND_ARCHIVE_KINDS.has(s.kind) && (s.state === 'ready' || s.state === 'may_download'); }
  function kindName(kind) { return has('cloud.kind.' + kind) ? tr('cloud.kind.' + kind) : tr('cloud.kind.other'); }
  function kindIcon(kind) { return KIND_ICON[kind] || (FOLDER_KINDS.has(kind) ? 'cloud' : 'folder'); }
  function showMacCard() { return st.photosMac || isMac || st.sources.some((s) => s.kind === 'photos_mac'); }

  return { destroy };
}
