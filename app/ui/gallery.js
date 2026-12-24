// The Gallery (#/album/<id>/gallery and .../gallery/<group key>), Android app only: the photos on the phone grouped by
// event, place, date and folder, so a whole trip is chosen with one tap. The list shows the groups; a group opens as
// a grid of its photos by day (ui/gallery-grid.js). The import itself runs on the Add photos screen.
//
// Every route change mounts the screen again, so what must survive lives in this module: the phone's index and its
// scan (one for all albums) and, per album, the chosen photos, the view, the filters and where the lists stood. The
// choice is kept as photo ids, never as groups: groups change while the phone is still reading dates and places.
import { t, getLang, nf } from '../i18n.js';
import {
  el, add, icon, svgEl, appBar, bottomBar, button, setBusy, loadingBlock, stateBlock, errorText, progressBar, setProgress,
  toast, need, openSheet, confirmSheet, capacityOf,
} from '../app.js';
import { IMPORTED_EVENT, startImport } from './add-photos.js';
import { albumSummary } from './home.js';
import { mountGrid, checkButton, paintCheck } from './gallery-grid.js';
import './gallery-strings.js';

export const VIEWS = ['events', 'places', 'dates', 'folders'];
const CARD_KINDS = new Set(['recent', 'trip', 'holiday', 'day', 'days']);   // drawn with a mosaic; the others are rows
const PER_PHOTO = 40 * 1024;           // what a photo takes in the album: its thumbnail (the original stays where it is)
const SAVE_MS = 500;
const LIVE_MS = 500;
const SCAN_GRACE_MS = 1500;            // the scan outlives the short gap between two screens of the Gallery
const RESTORE_MS = 4000;               // the longest a restored group waits for the dates and places read before
const SETTLE_MS = 160;                 // how long the list must be still before it may be regrouped

// ---------------------------------------------------------------- pure

/** How many of a group's photos can be chosen and how many are: {total, inAlbum, free, chosen}. */
export function groupCounts(ids, selected, inAlbum) {
  let already = 0, chosen = 0;
  for (const id of ids) {
    if (inAlbum.has(id)) already += 1;
    else if (selected.has(id)) chosen += 1;
  }
  return { total: ids.length, inAlbum: already, free: ids.length - already, chosen };
}

/** 'none' | 'some' | 'all'. Photos already in the album do not count: "all" means all that can still be added. */
export function groupState(ids, selected, inAlbum) {
  const c = groupCounts(ids, selected, inAlbum);
  return c.chosen === 0 ? 'none' : c.chosen < c.free ? 'some' : 'all';
}

/** What the bottom bar says about the free places: a tone, the string and its number. Over is a warning, not a stop. */
export function barState(nSelected, free) {
  if (nSelected <= 0) return { tone: 'hidden', key: '', n: 0 };
  if (nSelected < free) return { tone: 'ok', key: 'gal.bar_free', n: free - nSelected };
  if (nSelected === free) return { tone: 'full', key: 'gal.bar_full', n: 0 };
  return { tone: 'over', key: 'gal.bar_over', n: nSelected - free };
}

const p2 = (n) => String(n).padStart(2, '0');
const isoDay = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;

/** The one-tap periods: [{key, from, to}], both days included. "Last summer" is the latest one that has ended. */
export function quickRanges(now = new Date()) {
  const y = now.getFullYear();
  const summer = now.getMonth() >= 8 ? y : y - 1;
  return [
    { key: 'gal.range_30', from: isoDay(new Date(y, now.getMonth(), now.getDate() - 29)), to: isoDay(now) },
    { key: 'gal.range_last_summer', from: `${summer}-06-01`, to: `${summer}-08-31` },
    { key: 'gal.range_this_year', from: `${y}-01-01`, to: `${y}-12-31` },
    { key: 'gal.range_last_year', from: `${y - 1}-01-01`, to: `${y - 1}-12-31` },
  ];
}

/** {from, to} with at least one real day, or null (no filter). */
export function cleanRange(range) {
  const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : '');
  const from = day(range && range.from), to = day(range && range.to);
  return from || to ? { from, to } : null;
}

/**
 * Dates and places already read, carried from the last index into a newer one. After a download only a few photos are
 * new: the groups on the screen should not fall apart until the phone has sent everything again.
 */
export function carryMeta(old, fresh) {
  if (!old || old.location !== fresh.location) return 0;
  for (const [i, place] of old.places) if (!fresh.places.has(i)) fresh.places.set(i, place);
  let n = 0;
  for (const p of fresh.photos) {
    const q = old.byId.get(p.id);
    if (!q || q.size !== p.size || q.mtime !== p.mtime) continue;
    if (q.src === 'exif') { p.t = q.t; p.src = q.src; }
    ({ lat: p.lat, lng: p.lng, place: p.place } = q);
    n += 1;
  }
  return n;
}

// ---------------------------------------------------------------- what outlives the screen

const lib = {
  index: null,             // the phone's photos (core/gallery-index.js)
  stale: false,            // the app was away: photos may have come or gone
  version: 0,              // goes up when the scan changed a photo
  scanned: false,          // the scan has read everything
  progress: null,          // {done, total} while it runs
  abort: null,             // stops it
  mounts: 0,
  listeners: new Set(),    // the mounted screen: fn('progress' | 'done')
  heard: false,            // the permission/return event is followed from the first visit on
};
const sessions = new Map();  // album id -> its choice, filters and places in the lists

function newSession(pid) {
  return {
    pid, selected: new Set(), view: 'events', hideClutter: true, range: null,
    places: {},                        // view -> where its list stood
    groups: new Map(),                 // group key -> {at, extra}: where its photos stood, the chat photos opened or not
    fetching: null,                    // the photos on the phone when Google Photos was opened from here
    views: null, viewsKey: '', viewsGen: '', hinted: false, saveTimer: 0, inAlbumFor: null, inAlbum: new Set(),
  };
}

const tell = (what) => { for (const fn of [...lib.listeners]) fn(what); };

let modules = null;
/** The parts loaded when the screen first opens: {client, views, index, store, opfs, pictures}. */
function load() {
  if (!modules) {
    modules = (async () => {
      const [client, views, index, events, store, opfs, picker, pictures] = await Promise.all([
        import('../import/gallery.js'), import('../core/gallery-views.js'), import('../core/gallery-index.js'),
        import('../core/events.js'), import('../store/project.js'), import('../store/opfs.js'), import('../import/picker.js'),
        import('../store/photos.js'),
      ]);
      return { client, views, index, events, store, opfs, picker, pictures };
    })();
    modules.catch(() => { modules = null; });
  }
  return modules;
}

function todayTuple(d = new Date()) { return [d.getFullYear(), d.getMonth() + 1, d.getDate()]; }

/** Bring the index up to date. True when the photos are not the ones shown before. */
async function syncIndex(client) {
  lib.stale = false;
  const fresh = await client.loadIndex({ today: todayTuple() });
  if (lib.index && lib.index.gen === fresh.gen) return false;
  stopScan();
  carryMeta(lib.index, fresh);
  lib.index = fresh;
  lib.version += 1;
  lib.scanned = false;
  for (const s of sessions.values()) prune(s);
  return true;
}

/** Chosen photos that are no longer on the phone leave the choice. */
function prune(session) {
  for (const id of session.selected) if (!lib.index.byId.has(id)) session.selected.delete(id);
}

function startScan(client) {
  if (lib.scanned || lib.abort || !lib.index || !lib.index.photos.length) return;
  const index = lib.index, stop = new AbortController();
  lib.abort = stop;
  (async () => {
    try {
      await client.watchMeta(index, {
        signal: stop.signal,
        onBatch: ({ done, total, changed }) => {
          if (stop.signal.aborted) return;
          lib.progress = { done, total };
          if (changed) lib.version += 1;
          tell('progress');
        },
      });
      if (stop.signal.aborted) return;
      lib.scanned = true;
    } catch (err) {
      if (stop.signal.aborted) return;
      if (err && err.code === 'stale') lib.stale = true;      // photos changed under the scan: read the list again
      else console.warn('[albumist] the gallery scan stopped', err);
    } finally {
      if (lib.abort === stop) { lib.abort = null; lib.progress = null; tell('done'); }
    }
  })();
}

function stopScan() {
  if (lib.abort) lib.abort.abort();
  lib.abort = null;
  lib.progress = null;
}

// ---------------------------------------------------------------- words

const formats = {};
/** "12 iulie 2025, 10:22". A date from the file name may have no hour (it stands at noon then), so it shows none. */
function whenText(p) {
  if (p.t === null || p.src === 'file') return t('gal.no_date');
  const lang = getLang();
  if (!formats[lang]) {
    const locale = lang === 'en' ? 'en-GB' : 'ro-RO';
    // the clock of `t` is already local (core/gallery-index.js), so it is read as UTC
    formats[lang] = {
      day: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }),
      hour: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }),
    };
  }
  const f = formats[lang];
  return p.src === 'name' ? f.day.format(p.t) : `${f.day.format(p.t)}, ${f.hour.format(p.t)}`;
}

function countText(c) {
  if (c.inAlbum && c.inAlbum === c.total) return t('gal.photos_all_in', { n: c.total });
  if (c.inAlbum) return t('gal.photos_some_in', { n: c.total, k: c.inAlbum });
  return t('gal.photos', { n: c.total });
}

/** "159 de poze alese" for a whole group, "96 din 159 alese" for a part of it, '' for none. */
function chosenText(c) {
  if (!c.chosen) return '';
  return c.chosen === c.free ? t('gal.bar_n', { n: c.chosen }) : t('gal.chosen_of', { n: c.free, k: c.chosen });
}

function sizeText(bytes) {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return nf(Math.round(gb * 10) / 10) + ' GB';
  return nf(Math.max(1, Math.round(bytes / 1024 ** 2))) + ' MB';
}

const ICONS = {
  calendar: ['M4.5 6.5A1.5 1.5 0 0 1 6 5h12a1.5 1.5 0 0 1 1.5 1.5V19a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 19z', 'M4.5 10h15', 'M8.5 3v4', 'M15.5 3v4'],
  down: ['M7 10l5 5 5-5'],
  cloud: ['M7 18.5a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 11a3.8 3.8 0 0 1-.5 7.5z'],
};
function galIcon(name, size) {
  const s = svgEl('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'ico', 'aria-hidden': 'true', focusable: 'false' });
  for (const d of ICONS[name]) s.append(svgEl('path', { d }));
  return s;
}

// ---------------------------------------------------------------- the screen

export async function mount(root, ctx) {
  const pid = ctx.params.id, key = ctx.params.key || '';
  const albumHash = '#/album/' + encodeURIComponent(pid);
  const galleryHash = albumHash + '/gallery';
  const addHash = albumHash + '/add';
  root.classList.add('gal-view');
  const back = () => ctx.goBack(key ? galleryHash : addHash);
  let bar = appBar({ title: t('gal.title'), back });
  let main = el('main', 'gal-scroll');
  add(root, bar, main);
  main.append(loadingBlock());

  /** A new, empty scroll area: nothing of the last one (listeners, position) stays behind. */
  function freshMain(cls = '') {
    const next = el('main', 'gal-scroll' + (cls ? ' ' + cls : ''));
    main.replaceWith(next);
    main = next;
    return next;
  }
  function setBar(title, sub = '', actions = []) {
    const next = appBar({ title, sub, back, actions });
    bar.replaceWith(next);
    bar = next;
  }
  /** A whole-screen message instead of the photos. */
  function showState(opts) {
    leaveBody();
    setBar(t('gal.title'));
    const box = el('div', 'content');
    box.append(stateBlock(opts));
    freshMain().append(box);
    paintBar();
  }

  let m, project;
  try {
    m = await load();
    project = await need(m.store, 'loadProject', 'store/project.js')(pid);
  } catch (err) {
    console.error('[albumist] gallery not opened', pid, err);
    if (ctx.alive()) showFailure(err);
    return undefined;
  }
  if (!ctx.alive()) return undefined;
  if (!project) {
    showState({ title: t('add.not_found'), text: t('add.not_found_text'), actions: [{ label: t('route.home'), kind: 'primary', fn: () => ctx.go('#/', { replace: true }) }] });
    return undefined;
  }
  const { client } = m;
  if (!client.available()) {
    showState({ title: t('gal.not_here'), text: t('gal.not_here_text'), actions: [{ label: t('add.title'), kind: 'primary', fn: () => ctx.go(addHash, { replace: true }) }] });
    return undefined;
  }

  const session = await openSession();
  let lost = await lostPhotos(project);
  if (!ctx.alive()) return undefined;
  const { selected } = session;
  const freePlaces = () => Math.max(0, capacityOf(project.format) - albumSummary(project).photos);
  let free = freePlaces();

  let access = client.access();
  let asked = false;                   // this visit already asked for the permission
  let body = null;                     // {kind: 'list' | 'group', refresh(), leave()}: what is on the screen
  let adding = false;
  let fingers = 0, stillAt = 0, regroupTimer = 0;
  let restoring = 0, restored = false; // a group opened by a page that has just been loaded waits for the scan
  let focusAt = null;                  // the button of the list that had the focus when the list was taken down

  // ---- the parts that stay: the bottom bar and what a screen reader hears
  const live = el('p', 'visually-hidden');
  live.setAttribute('role', 'status');
  const barN = el('strong', 'gal-bar-n');
  const barFreeText = el('span');
  const barFree = add(el('span', 'gal-bar-free'), icon('alert', 16), barFreeText);
  const barHint = el('p', 'gal-bar-hint', t('gal.bar_over_hint'));
  const seeBtn = button(t('gal.see_chosen'), { kind: 'secondary', onClick: () => ctx.go(galleryHash + '/selected') });
  const addBtn = button(t('gal.add_n', { n: 1 }), { kind: 'primary', onClick: () => addChosen() });
  const bottom = bottomBar(add(el('div', 'gal-bar-info'), barN, barFree), barHint, add(el('div', 'gal-bar-actions'), key === 'selected' ? null : seeBtn, addBtn));
  bottom.classList.add('gal-bar');
  bottom.hidden = true;
  add(root, bottom, live);

  let liveTimer = 0;
  function paintBar() {
    const n = body ? selected.size : 0;
    const st = barState(n, free);
    bottom.hidden = n === 0;
    if (n) {
      barN.textContent = t('gal.bar_n', { n });
      barFreeText.textContent = t(st.key, { n: st.n });
      barHint.hidden = st.tone !== 'over';
      bottom.classList.toggle('over', st.tone === 'over');
      if (!adding) addBtn.querySelector('.btn-label').textContent = t('gal.add_n', { n });
    }
  }

  function saveNow() {
    clearTimeout(session.saveTimer);
    session.saveTimer = 0;
    Promise.resolve(client.saveState(pid, {
      ids: [...selected], view: session.view, hideClutter: session.hideClutter, range: session.range,
    })).catch((err) => console.warn('[albumist] gallery choice not saved', err));
  }
  function save() {
    clearTimeout(session.saveTimer);
    session.saveTimer = setTimeout(saveNow, SAVE_MS);
  }

  /** The choice changed: everything that shows it follows. */
  function changed() {
    if (body) body.refresh();
    paintBar();
    save();
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { live.textContent = t('gal.live', { n: selected.size }); }, LIVE_MS);
  }

  const inAlbum = () => {
    if (session.inAlbumFor !== lib.index) {
      session.inAlbum = client.inAlbum(lib.index, project, lost);
      session.inAlbumFor = lib.index;
      for (const id of session.inAlbum) selected.delete(id);
    }
    return session.inAlbum;
  };

  /** Choose every photo of a group that can still be added or, when they all are, none of them. */
  function toggleIds(ids) {
    const have = inAlbum();
    const clear = groupState(ids, selected, have) === 'all';
    for (const id of ids) if (clear) selected.delete(id); else if (!have.has(id)) selected.add(id);
    changed();
  }

  /** The album's photos without a picture (store/photos.js): they can be chosen again, and the import brings them back. */
  async function lostPhotos(album) {
    try {
      return new Set((await m.pictures.checkPhotos(album)).missing);
    } catch (err) {
      console.warn('[albumist] the album photos could not be checked', err);
      return new Set();
    }
  }

  /** An import into this album ended while its Gallery is open: what it brought is in the album now. */
  async function onImported(e) {
    if (e.detail.id !== String(pid)) return;
    try {
      const album = await m.store.loadProject(pid);
      if (!album || !ctx.alive()) return;
      lost = await lostPhotos(album);
      if (!ctx.alive()) return;
      project = album;
      free = freePlaces();
      session.inAlbumFor = null;
      if (!body) return;
      inAlbum();                       // takes them out of the choice too
      body.refresh();
      paintBar();
      save();
    } catch (err) {
      console.warn('[albumist] the album was not read again after the import', err);
    }
  }

  async function openSession() {
    let s = sessions.get(pid);
    if (!s) {
      s = newSession(pid);
      try {
        const saved = await client.loadState(pid);
        if (saved) {
          s.selected = new Set(Array.isArray(saved.ids) ? saved.ids : []);
          if (VIEWS.includes(saved.view)) s.view = saved.view;
          s.hideClutter = saved.hideClutter !== false;
          s.range = cleanRange(saved.range);
        }
      } catch (err) {
        console.warn('[albumist] saved gallery choice unreadable', err);
      }
      if (sessions.has(pid)) return sessions.get(pid);
      sessions.set(pid, s);
      if (lib.index) prune(s);
    }
    s.inAlbumFor = null;               // the album may have changed since the last visit
    return s;
  }

  // ---- groups

  /** Screenshots and chat photos are hidden, but never the few photos the user picked for Albumist by hand. */
  const hiding = () => session.hideClutter && access.access !== 'partial';
  const viewsKey = () => JSON.stringify([lib.index.gen, lib.version, getLang(), hiding(), session.range, todayTuple()]);
  const outdated = () => session.viewsKey !== viewsKey();
  function views() {
    if (!session.views || outdated()) {
      session.views = m.views.buildViews(lib.index, { lang: getLang(), hideClutter: hiding(), range: session.range, now: Date.now() });
      session.viewsKey = viewsKey();
      session.viewsGen = lib.index.gen;
    }
    return session.views;
  }

  // ---- access and loading

  function showAccess() {
    const blocked = access.ask === 'settings';
    const intro = !blocked && !asked;
    const ask = blocked
      ? { label: t('gal.open_settings'), kind: 'primary', fn: () => client.openSettings() }
      : { label: t(intro ? 'common.continue' : 'common.retry'), kind: 'primary', fn: () => { asked = true; client.requestAccess(); } };
    showState({
      iconName: intro ? 'image' : 'info',
      title: t(intro ? 'gal.intro_title' : 'gal.denied_title'),
      text: t(intro ? 'gal.intro_text' : blocked ? 'gal.blocked_text' : 'gal.denied_text'),
      actions: [ask, { label: t('gal.one_by_one'), kind: 'ghost', fn: pickOneByOne }],
    });
    // "Allow all" is a button of Android 14 and newer; before that the question is a plain Allow / Don't allow
    if (!blocked) main.querySelector('.state-text').after(el('p', 'gal-ask-hint', t(access.sdk >= 34 ? 'gal.intro_hint' : 'gal.intro_hint_allow')));
  }

  function showFailure(err) {
    leaveBody();
    setBar(t('gal.title'));
    const box = el('div', 'content');
    box.append(stateBlock({
      iconName: 'alert', tone: 'error', title: t('gal.error_title'), text: errorText(err),
      actions: [{ label: t('common.retry'), kind: 'primary', iconName: 'refresh', fn: ctx.retry }],
    }));
    freshMain().append(box);
  }

  async function refresh() {
    try {
      const news = await syncIndex(client);
      if (!ctx.alive()) return;
      if (news || !body) show();
      else body.access();
      startScan(client);
    } catch (err) {
      if (!ctx.alive()) return;
      if (err && err.code === 'denied') { access = { ...access, access: 'denied' }; showAccess(); return; }
      console.error('[albumist] gallery not read', err);
      if (body) lib.stale = true;      // what is shown still works; the next return tries again
      else showFailure(err);
    }
  }

  function onAccess(next) {
    if (!ctx.alive()) return;
    access = next || client.access();
    if (access.access === 'denied') { stopScan(); showAccess(); } else refresh();
  }

  function leaveBody() {
    clearTimeout(regroupTimer);
    // a photo open large walks the photos of the screen below it
    for (const d of document.querySelectorAll('dialog.gal-preview')) d.close();
    if (body) { body.leave(); body = null; }
  }

  function show() {
    leaveBody();
    if (!lib.index.photos.length) { showEmpty(); return; }
    if (key && needsScan()) restoreGroup(); else if (key) showGroup(); else showList();
    paintBar();
  }

  /**
   * Android ended the app (or it was dark at sunset) and the page came back on a group: until the phone has sent the
   * dates and places again, the group has no name yet or is not there at all. They come from its cache, in a moment.
   */
  const needsScan = () => key !== 'selected' && !session.views && !lib.scanned && !restored;
  function restoreGroup() {
    if (restoring) return;
    setBar(t('gal.title'));
    freshMain().append(loadingBlock());
    restoring = setTimeout(groupReady, RESTORE_MS);
  }
  function groupReady() {
    clearTimeout(restoring);
    restoring = 0;
    restored = true;
    if (ctx.alive() && access.access !== 'denied') show();
  }

  function showEmpty() {
    const partial = access.access === 'partial';
    showState({
      iconName: 'image', title: partial ? t('gal.partial', { n: 0 }) : t('gal.empty_title'), text: partial ? '' : t('gal.empty_text'),
      actions: partial ? partialActions() : [{ label: t('gal.cloud_how'), kind: 'primary', fn: cloudSheet }],
    });
  }

  /** "Finding places… 3,000 of 8,400" over a thin bar, with a button; paint() shows it only while the phone reads. */
  function scanLine(action, onClick) {
    const box = el('div', 'gal-scan');
    const words = el('span', 'gal-line-text');
    const link = button(t(action), { kind: 'ghost', cls: 'gal-link', onClick });
    const track = progressBar(0, t('gal.scan_label'));
    track.classList.add('thin');
    add(box, add(el('div', 'gal-line'), words, link), track);
    box.hidden = true;
    return {
      box, words, link, track,
      paint() {
        const p = lib.progress;
        const on = Boolean(p && p.total && p.done < p.total && lib.index.location);
        box.hidden = !on;
        track.hidden = !on;
        if (on) {
          words.textContent = t('gal.scanning', { done: p.done, total: p.total });
          setProgress(track, p.done / p.total);
        }
        return on;
      },
    };
  }

  // ---- the list of groups

  function showList() {
    // with partial access the banner says how many it sees; that is not what the phone has
    setBar(t('gal.title'), access.access === 'partial' ? '' : t('gal.on_phone', { n: lib.index.photos.length }));
    freshMain();
    root.classList.add('has-tabs');
    const tabs = el('div', 'seg');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', t('gal.views'));
    const tabsRow = add(el('div', 'gal-tabs'), tabs);
    for (const v of VIEWS) {
      const b = button(t('gal.view_' + v), {
        kind: 'seg-btn',
        onClick: () => {
          if (session.view === v) { main.scrollTo({ top: 0, behavior: 'smooth' }); return; }
          keepPlace();
          session.view = v;
          save();
          paintTabs();
          draw();
        },
      });
      b.dataset.view = v;
      tabs.append(b);
    }
    main.before(tabsRow);

    let list = null, cards = [], scan = null;

    function paintTabs() {
      for (const b of tabs.children) {
        const on = b.dataset.view === session.view;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        if (on) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });   // with large letters the row scrolls
      }
    }

    // Where the list stands is kept as "this card, this far down": heights above it may change with the groups.
    function keepPlace() {
      const top = main.getBoundingClientRect().top;
      const card = main.scrollTop > 0 && cards.find((c) => c.box.getBoundingClientRect().bottom > top);
      session.places[session.view] = card
        ? { key: card.group.key, id: card.group.covers[0], dy: card.box.getBoundingClientRect().top - top, top: main.scrollTop } : null;
    }
    function returnToPlace() {
      const at = session.places[session.view];
      if (!at) { main.scrollTop = 0; return; }
      const card = cards.find((c) => c.group.key === at.key) || cards.find((c) => c.group.ids.includes(at.id));
      main.scrollTop = at.top;
      if (!card) return;
      // twice: cards that were never on the screen have an estimated height until they are
      for (let i = 0; i < 2; i += 1) main.scrollTop += card.box.getBoundingClientRect().top - main.getBoundingClientRect().top - at.dy;
    }

    // A new list replaces the button that has the focus, and a screen reader would start again from the top of the page:
    // the same button of the new list gets it, or else the heading.
    function focusPlace() {
      const at = document.activeElement;
      if (at === main || !main.contains(at)) return null;
      const card = cards.find((c) => c.open === at || c.check === at);
      return card ? { key: card.group.key, id: card.group.covers[0], part: card.open === at ? 'open' : 'check' } : { part: at.dataset.part || '' };
    }
    function returnFocus(at) {
      if (!at) return;
      const card = at.key && (cards.find((c) => c.group.key === at.key) || cards.find((c) => c.group.ids.includes(at.id)));
      const same = card ? card[at.part] || card.check : [...list.querySelectorAll('[data-part]')].find((b) => b.dataset.part === at.part);
      (same && !same.closest('[hidden]') ? same : list.querySelector('h1')).focus({ preventScroll: true });
    }

    /**
     * Whether the photos fetched from Google Photos have come to "Recently added"; true once. Without a count: the ones
     * whose date the phone has yet to read get there a moment later.
     */
    function fetched(v) {
      const recent = session.fetching && m.views.findGroup(v, 'recent');
      if (!recent || recent.ids.every((id) => session.fetching.has(id))) return false;
      session.fetching = null;
      return true;
    }

    function draw() {
      const v = views();
      const focus = focusAt || focusPlace();
      focusAt = null;
      if (fetched(v)) {
        // where the instructions said they are: at the top of the events, not where the list stood before
        session.view = 'events';
        session.places.events = null;
        paintTabs();
        toast(t('gal.recent_new'), 'ok');
      }
      const sections = v[session.view];
      cards = [];
      scan = null;
      list = el('div', 'gal-list');
      const h1 = el('h1', 'visually-hidden', `${t('gal.title')}, ${t('gal.view_' + session.view)}`);
      h1.tabIndex = -1;
      list.append(h1);
      if (access.access === 'partial') list.append(partialBanner());
      list.append(filterRow(v));
      if (session.view === 'events' || session.view === 'places') {
        scan = scanLine('gal.scan_update', () => { keepPlace(); draw(); });
        scan.link.dataset.part = 'scan';
        list.append(scan.box);
        paintScan();
      }
      if (session.view === 'places') placesNote(sections);
      for (const s of sections) list.append(sectionBox(s, sections.length));
      if (session.range && sections.every((s) => s.key === 'recent')) list.append(emptyRange());
      if (session.view === 'places' && sections.some((s) => s.key !== 'noplace')) list.append(el('p', 'gal-credit', t('gal.places_credit')));
      list.append(cloudRow());
      main.replaceChildren(list);
      paintCards();
      returnToPlace();
      returnFocus(focus);
    }

    function placesNote(sections) {
      if (!lib.index.location) list.append(el('p', 'gal-note', t('gal.no_location')));
      else if (!lib.scanned && !sections.some((s) => s.key !== 'noplace')) list.append(el('p', 'gal-note', t('gal.places_wait')));
    }

    function paintScan() {
      if (scan && scan.paint()) scan.link.hidden = !outdated();
    }

    function filterRow(v) {
      const row = el('div', 'gal-filters');
      const chip = button(rangeLabel(), { kind: 'chip' + (session.range ? ' on' : ''), cls: 'gal-range', onClick: rangeSheet });
      chip.prepend(galIcon('calendar', 18));
      chip.append(galIcon('down', 16));
      chip.dataset.part = 'range';
      // most photos of many people are only in the cloud: the way to them must not wait at the end of a long list
      const help = button(t('gal.cloud'), { kind: 'ghost', cls: 'gal-link', onClick: cloudSheet });
      help.dataset.part = 'cloud';
      row.append(add(el('div', 'gal-filter-top'), chip, help));
      // the folders always show everything, so they say nothing about hidden photos
      if (session.view !== 'folders' && access.access !== 'partial' && (v.hidden || !session.hideClutter)) {
        const flip = button(t(session.hideClutter ? 'gal.show' : 'gal.hide'), {
          kind: 'ghost', cls: 'gal-link',
          onClick: () => { session.hideClutter = !session.hideClutter; save(); keepPlace(); draw(); },
        });
        flip.dataset.part = 'clutter';
        row.append(add(el('div', 'gal-line'), el('span', 'gal-line-text', session.hideClutter ? t('gal.hidden', { n: v.hidden }) : t('gal.hidden_shown')), flip));
      }
      return row;
    }

    function emptyRange() {
      return stateBlock({
        iconName: 'info', title: t('gal.range_empty'), text: t('gal.range_empty_text'),
        actions: [{ label: t('gal.range_clear'), kind: 'secondary', fn: () => setRange(null) }],
      });
    }

    function sectionBox(section, count) {
      const box = el('section', 'gal-section');
      const year = section.key.startsWith('y-');
      if (section.title && !(section.key === 'folders' && count === 1)) {
        const head = add(el('div', 'gal-section-head'), el('h2', 'gal-section-title', section.title));
        if (year) {
          // a whole year is one tap too
          const ids = section.groups.flatMap((g) => g.ids);
          const check = checkButton(() => toggleIds(ids));
          head.append(check);
          cards.push({ group: { key: section.key, title: section.title, ids, covers: [] }, box: head, check, line: null });
        }
        box.append(head);
      }
      const ul = el('ul', 'gal-groups');
      const names = new Map();
      for (const g of section.groups) names.set(g.title, (names.get(g.title) || 0) + 1);
      for (const g of section.groups) {
        // said already: the month by the heading, the path of a folder by a name no other folder has
        const plain = g.kind === 'rest' || (g.kind === 'folder' && names.get(g.title) === 1);
        ul.append(groupBox(g, plain ? '' : g.subtitle));
      }
      box.append(ul);
      return box;
    }

    /** A group: a large button that opens it and, beside it, the round button that chooses it whole. */
    function groupBox(g, subtitle) {
      const wide = CARD_KINDS.has(g.kind);
      const li = el('li', wide ? 'gal-card' : 'gal-row');
      const open = el('button', 'gal-open');
      open.type = 'button';
      const pics = el('span', 'gal-pics n' + (wide ? Math.min(3, g.covers.length) : 1));
      for (const id of wide ? g.covers : g.covers.slice(0, 1)) {
        const p = lib.index.byId.get(id);
        if (p) pics.append(cover(p));
      }
      const text = el('span', 'gal-text');
      const line = el('span', 'gal-count');
      add(text, el('span', 'gal-name', g.title || t('gal.unnamed')), subtitle ? el('span', 'gal-sub', subtitle) : null, line);
      add(open, pics, text);
      open.addEventListener('click', () => ctx.go(galleryHash + '/' + g.key));
      const check = checkButton(() => toggleIds(g.ids));
      add(li, open, check);
      cards.push({ group: g, box: li, open, check, line });
      return li;
    }

    function cover(p) {
      const img = el('img', 'gal-cover');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.draggable = false;
      let again = true;
      img.addEventListener('error', () => {
        const src = img.getAttribute('src');
        img.removeAttribute('src');
        if (again && src) setTimeout(() => { img.src = src; }, 300);      // the phone was busy: once more
        again = false;
      });
      img.src = client.thumbUrl(p);
      return img;
    }

    function paintCards() {
      const have = inAlbum();
      for (const c of cards) {
        const n = groupCounts(c.group.ids, selected, have);
        const state = groupState(c.group.ids, selected, have);
        const count = countText(n);
        const title = [c.group.title || t('gal.unnamed'), c.group.subtitle].filter(Boolean).join(', ');
        paintCheck(c.check, state, t('gal.pick_group', { title, count }), n.free === 0);
        c.box.classList.toggle('on', state !== 'none');
        if (!c.line) continue;
        c.line.textContent = chosenText(n) || count;
        c.open.setAttribute('aria-label', t('gal.open_group', { title, count }));
      }
    }

    /** New groups once the scan is through, but never under a finger or while the list is moving. */
    function regroup() {
      clearTimeout(regroupTimer);
      if (!outdated()) { paintScan(); return; }
      if (fingers > 0 || performance.now() - stillAt < SETTLE_MS) {
        regroupTimer = setTimeout(regroup, SETTLE_MS);
        return;
      }
      keepPlace();
      draw();
    }

    main.addEventListener('scroll', () => { stillAt = performance.now(); }, { passive: true });
    body = {
      kind: 'list',
      refresh: paintCards,
      access: () => { keepPlace(); draw(); },
      scan: (what) => {
        paintScan();
        // the Places view fills in by itself only while it is still empty; later the user asks, or the scan ends
        const empty = session.view === 'places' && session.views && session.views.places.every((s) => s.key === 'noplace');
        if (what === 'done' || (empty && outdated())) regroup();
      },
      redraw: () => { session.places = {}; draw(); },
      leave: () => { keepPlace(); focusAt = focusPlace(); tabsRow.remove(); root.classList.remove('has-tabs'); },
    };
    paintTabs();
    draw();
  }

  function partialActions() {
    const all = access.ask === 'all';
    return [
      { label: t('gal.partial_more'), kind: 'primary', fn: () => client.requestAccess() },
      { label: t('gal.partial_all'), kind: 'secondary', fn: () => (all ? client.requestAccess() : client.openSettings()) },
    ];
  }

  function partialBanner() {
    const box = el('section', 'gal-partial');
    box.append(el('p', 'gal-partial-title', t('gal.partial', { n: lib.index.photos.length })));
    if (access.ask !== 'all') box.append(el('p', 'gal-partial-text', t('gal.partial_settings')));
    const row = el('div', 'gal-partial-actions');
    partialActions().forEach((a, i) => {
      const b = button(a.label, { kind: 'secondary', onClick: a.fn });
      b.dataset.part = 'partial' + i;
      row.append(b);
    });
    box.append(row);
    return box;
  }

  function cloudRow() {
    const b = el('button', 'gal-cloud');
    b.type = 'button';
    b.dataset.part = 'cloud-end';
    const text = add(el('span', 'gal-cloud-text'), el('span', 'gal-cloud-title', t('gal.cloud')), el('span', 'gal-cloud-sub', t('gal.cloud_sub')));
    add(b, galIcon('cloud', 24), text, icon('chevronRight', 20));
    b.addEventListener('click', cloudSheet);
    return b;
  }

  // ---- one group, or everything chosen

  function showGroup() {
    // the group as it was in the list that was tapped: the scan may have regrouped since, and its key be gone
    const known = session.views && session.viewsGen === lib.index.gen ? m.views.findGroup(session.views, key) : null;
    const found = key === 'selected' ? null : known || m.views.findGroup(views(), key);
    // the photos stay on the screen while it is open, even when they are taken out of the choice: a slip can be undone
    const ids = key === 'selected' ? [...selected] : found ? found.ids : [];
    if (!ids.length) { ctx.go(galleryHash, { replace: true }); return; }
    const title = key === 'selected' ? t('gal.chosen_title') : found.title || t('gal.unnamed');
    const kept = session.groups.get(key) || { at: null, extra: false };
    session.groups.set(key, kept);
    const extra = found ? found.extra.filter((id) => !ids.includes(id)) : [];
    let shown = kept.extra ? ids.concat(extra) : ids;

    const check = checkButton(() => toggleIds(shown));
    setBar(title, ' ', [check]);
    const sub = bar.querySelector('.appbar-sub');
    const host = freshMain('gal-grid-host');
    const h1 = el('h1', 'visually-hidden', title);
    host.append(h1);

    const days = m.views.byDay(lib.index, ids, getLang());
    const withExtra = () => [...days, { key: 'extra', title: t('gal.extra_title'), ids: extra }];
    let footer = null;
    if (extra.length && !kept.extra) {
      footer = el('div', 'gal-extra');
      add(footer, el('p', 'gal-extra-text', t('gal.extra', { n: extra.length })), button(t('gal.show'), {
        kind: 'secondary',
        onClick: () => {
          kept.extra = true;
          shown = shown.concat(extra);
          // the footer goes last: without it the page is shorter, and would jump before the new photos are there
          grid.update(withExtra());
          footer.hidden = true;
          grid.reveal('extra');
          paintHead();
        },
      }));
    }

    const grid = mountGrid(host, {
      sections: kept.extra && extra.length ? withExtra() : days,
      at: kept.at,
      photo: (id) => lib.index.byId.get(id),
      thumbUrl: client.thumbUrl,
      isSelected: (id) => selected.has(id),
      isInAlbum: (id) => inAlbum().has(id),
      sectionState: (day) => {
        const n = groupCounts(day.ids, selected, inAlbum());
        return { state: groupState(day.ids, selected, inAlbum()), disabled: n.free === 0, label: t('gal.pick_group', { title: day.title, count: countText(n) }) };
      },
      tileLabel: (p, i, n) => t('gal.photo_label', { i, n, when: whenText(p) }),
      onToggle: (id) => {
        toggleOne(id);
        // once, when it is of use: the first photo picked by hand in a group
        if (!session.hinted && selected.has(id) && shown.length > 3) { session.hinted = true; toast(t('gal.range_hint')); }
      },
      onToggleSection: (section) => toggleIds(section.ids),
      onRange: (range) => {
        const have = inAlbum();
        for (const id of range) if (!have.has(id)) selected.add(id);
        changed();
      },
      onPreview: (id) => preview(id, grid.order, client, {
        photo: (x) => lib.index.byId.get(x), isSelected: (x) => selected.has(x), isInAlbum: (x) => inAlbum().has(x), toggle: toggleOne, place: placeOf,
      }),
      footer,
    });

    function toggleOne(id) {
      if (!lib.index.byId.has(id)) return;             // deleted from the phone since
      if (inAlbum().has(id)) { toast(t('gal.already_in')); return; }
      if (selected.has(id)) selected.delete(id); else selected.add(id);
      changed();
    }

    function paintHead() {
      const n = groupCounts(shown, selected, inAlbum());
      const count = countText(n);
      const state = groupState(shown, selected, inAlbum());
      sub.textContent = chosenText(n) || count;
      paintCheck(check, state, t('gal.pick_group', { title, count }), n.free === 0);
    }

    // A place opened while the phone still reads places has only a part of its photos: say so, and offer the others when
    // it is done. They do not come in by themselves, under a finger.
    let place = null, whole = null;
    if (found && found.kind === 'place') {
      place = scanLine('gal.show', () => {
        shown = whole;
        grid.update(m.views.byDay(lib.index, shown, getLang()));
        paintHead();
        paintPlace();
      });
      place.box.classList.add('under-bar');
      main.before(place.box);
    }
    function paintPlace() {
      if (!place) return;
      place.link.hidden = place.paint();
      if (!place.box.hidden || !lib.scanned) return;
      const now = m.views.findGroup(views(), key);
      const have = new Set(shown);
      const n = now ? now.ids.filter((id) => !have.has(id)).length : 0;
      if (!n) return;
      whole = now.ids;
      place.words.textContent = t('gal.place_more', { n });
      place.box.hidden = false;
    }

    body = {
      kind: 'group',
      refresh: () => { grid.refresh(); paintHead(); },
      access: () => {},
      scan: paintPlace,
      redraw: () => {},
      leave: () => {
        kept.at = grid.place();
        grid.destroy();
        if (place) place.box.remove();
      },
    };
    paintHead();
    paintPlace();
  }

  function placeOf(p) { return p.place >= 0 ? m.index.placeLabel(lib.index.places.get(p.place), getLang(), { county: true }) : ''; }

  // ---- sheets

  function rangeLabel() {
    const r = session.range;
    if (!r) return t('gal.any_date');
    const day = (iso) => Date.parse(iso) / 86400000;
    const text = (a, b) => m.events.rangeText(day(a), day(b), getLang());
    const quick = quickRanges().find((q) => q.from === r.from && q.to === r.to);
    if (quick) return t(quick.key);
    if (!r.from) return t('gal.range_until', { to: text(r.to, r.to) });
    if (!r.to) return t('gal.range_since', { from: text(r.from, r.from) });
    return text(r.from, r.to);
  }

  function setRange(range) {
    session.range = cleanRange(range);
    save();
    if (body) body.redraw();
  }

  function rangeSheet() {
    const s = openSheet({ title: t('gal.range_title') });
    const chips = el('div', 'chips');
    const from = el('input', 'input'), to = el('input', 'input');
    const fields = el('div', 'gal-range-fields');
    for (const [input, label, value] of [[from, 'gal.range_from', session.range && session.range.from], [to, 'gal.range_to', session.range && session.range.to]]) {
      input.type = 'date';
      input.value = value || '';
      input.addEventListener('input', paint);
      fields.append(add(el('label', 'field'), el('span', 'field-label', t(label)), input));
    }
    const quick = quickRanges().map((q) => {
      const b = button(t(q.key), { kind: 'chip', onClick: () => { from.value = q.from; to.value = q.to; paint(); } });
      chips.append(b);
      return { q, b };
    });
    const note = el('p', 'gal-range-note');
    note.setAttribute('role', 'status');
    const apply = button(t('gal.range_show'), { kind: 'primary', onClick: () => { s.close(); setRange({ from: from.value, to: to.value }); } });
    const clear = button(t('gal.range_clear'), { kind: 'secondary', onClick: () => { s.close(); setRange(null); } });
    add(s.body, chips, fields, note, apply, session.range ? clear : null);

    function paint() {
      const wrong = Boolean(from.value && to.value && from.value > to.value);
      const range = wrong ? null : cleanRange({ from: from.value, to: to.value });
      let n = 0;
      if (range) {
        const a = range.from ? Date.parse(range.from) / 86400000 : -Infinity, b = range.to ? Date.parse(range.to) / 86400000 : Infinity;
        for (const p of lib.index.photos) {
          if (p.t === null || (hiding() && m.index.isClutter(p))) continue;
          const d = m.events.dayOf(p.t);
          if (d >= a && d <= b) n += 1;
        }
      }
      for (const { q, b } of quick) {
        const on = q.from === from.value && q.to === to.value;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      note.textContent = wrong ? t('gal.range_bad') : !range ? '' : n ? t('gal.on_phone', { n }) : t('gal.range_empty');
      note.classList.toggle('error', wrong);
      apply.disabled = !range || n === 0;
    }
    paint();
  }

  function cloudSheet() {
    const s = openSheet({ title: t('gal.cloud_title'), text: t('gal.cloud_text') });
    const steps = el('ol', 'gal-steps');
    for (const k of ['gal.cloud_step1', 'gal.cloud_step2']) steps.append(el('li', 'gal-step', t(k)));
    s.body.append(steps, el('p', 'gal-steps-or', t('gal.cloud_step3')));
    if (access.photosApp !== false) {
      s.body.append(button(t('gal.cloud_open'), {
        kind: 'primary',
        onClick: () => {
          if (!client.openPhotosApp()) { toast(t('gal.cloud_missing'), 'error'); return; }
          session.fetching = new Set(lib.index.byId.keys());
          s.close();
        },
      }));
    }
    s.body.append(button(t('gal.cloud_picker'), { kind: 'secondary', onClick: () => { s.close(); pickOneByOne(); } }),
      el('p', 'gal-steps-note', t('gal.cloud_picker_note')));
  }

  // ---- adding

  /** Hand photos to the Add photos screen's import, and go there. One import runs at a time. */
  function startAdding(sources, onDone = null) {
    if (startImport(project, sources, { onDone })) ctx.goUp(addHash);
    else toast(t('gal.busy'), 'error');
  }

  async function pickOneByOne() {
    try {
      const files = await m.picker.pickFiles('gallery');
      if (files.length && ctx.alive()) startAdding(files);
    } catch (err) {
      console.error('[albumist] photos not picked', err);
      toast(errorText(err), 'error');
    }
  }

  async function addChosen() {
    if (adding || !selected.size) return;
    adding = true;
    setBusy(addBtn, true);
    try {
      const have = inAlbum();
      const photos = [...selected].map((id) => lib.index.byId.get(id)).filter((p) => p && !have.has(p.id));
      photos.sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.id - b.id);
      const { quota, usage } = await m.opfs.storageInfo();
      const bytes = PER_PHOTO * photos.length;
      const room = Math.min(quota === null || usage === null ? Infinity : quota - usage, client.freeSpace() ?? Infinity);
      if (room < bytes && ctx.alive()) {
        const ok = await confirmSheet({ title: t('gal.space_title'), text: t('gal.space_text', { need: sizeText(bytes), free: sizeText(Math.max(0, room)) }), ok: t('gal.space_ok') });
        if (!ok) return;
      }
      if (!ctx.alive() || !photos.length) return;
      const sources = photos.map((p) => client.source(p));
      startAdding(sources, (job) => {
        // after an error the choice stays: "Add" again goes on, because photos already in the album are skipped
        if (job.error) return;
        // and so do single photos that could not be read this time
        const again = new Set(job.failed);
        photos.forEach((p, i) => { if (!again.has(sources[i])) selected.delete(p.id); });
        saveNow();
      });
    } catch (err) {
      console.error('[albumist] import not started', err);
      toast(errorText(err), 'error');
    } finally {
      adding = false;
      if (ctx.alive()) { setBusy(addBtn, false); paintBar(); }
    }
  }

  // ---- life of the screen

  const onTouch = (e) => { fingers = e.touches.length; stillAt = performance.now(); };
  const onHide = () => { if (document.visibilityState === 'hidden' && session.saveTimer) saveNow(); };
  const onLib = (what) => {
    if (!ctx.alive()) return;
    if (what === 'done' && lib.stale) refresh();
    else if (what === 'done' && restoring) groupReady();
    else if (body) body.scan(what);
  };
  for (const e of ['touchstart', 'touchend', 'touchcancel']) root.addEventListener(e, onTouch, { passive: true });
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener(IMPORTED_EVENT, onImported);
  lib.listeners.add(onLib);
  lib.mounts += 1;
  if (!lib.heard) {
    // for the time between two visits: whatever happens to the photos meanwhile, the next visit reads them again
    lib.heard = true;
    client.onAccess(() => { if (!lib.mounts) lib.stale = true; });
  }
  const off = client.onAccess(onAccess);

  if (access.access === 'denied') showAccess();
  else if (lib.index && !lib.stale && lib.index.access === access.access) { show(); startScan(client); } else {
    main.replaceChildren(add(el('div', 'loading'), el('span', 'spinner'), el('span', '', t('gal.loading'))));
    refresh();
  }

  return () => {
    leaveBody();
    clearTimeout(restoring);
    off();
    lib.listeners.delete(onLib);
    lib.mounts -= 1;
    setTimeout(() => { if (!lib.mounts) stopScan(); }, SCAN_GRACE_MS);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener(IMPORTED_EVENT, onImported);
    clearTimeout(liveTimer);
    if (session.saveTimer) saveNow();
  };
}

// ---------------------------------------------------------------- one photo, large

/** The photo `id` over the whole screen, with the ones before and after it in `order`. A <dialog>: Back closes it. */
function preview(id, order, client, { photo, isSelected, isInAlbum, toggle, place }) {
  const dialog = el('dialog', 'gal-preview');
  dialog.setAttribute('aria-label', t('gal.preview'));
  let at = order.indexOf(id);
  let turn = 0;
  const where = el('p', 'gal-preview-where');
  const when = el('p', 'gal-preview-when');
  const close = button(t('common.close'), { kind: 'icon', iconName: 'x', onClick: () => dialog.close() });
  const stage = el('div', 'gal-preview-stage');
  const problem = el('p', 'gal-preview-problem', t('gal.preview_failed'));
  const prev = button(t('gal.prev'), { kind: 'icon', iconName: 'back', onClick: () => step(-1) });
  const next = button(t('gal.next'), { kind: 'icon', iconName: 'chevronRight', onClick: () => step(1) });
  const pick = button(t('gal.choose_this'), { kind: 'secondary', cls: 'gal-preview-pick', iconName: 'check', onClick: () => { toggle(order[at]); paintPick(); } });
  add(dialog, add(el('div', 'gal-preview-top'), close, add(el('div', 'gal-preview-text'), when, where)), stage, problem,
    add(el('div', 'gal-preview-bottom'), prev, pick, next));

  function paintPick() {
    const have = isInAlbum(order[at]), on = !have && isSelected(order[at]);
    pick.classList.toggle('on', on);
    pick.disabled = have;
    pick.setAttribute('aria-pressed', on ? 'true' : 'false');
    pick.querySelector('.btn-label').textContent = t(have ? 'gal.in_album' : on ? 'gal.chosen_this' : 'gal.choose_this');
  }
  function step(d) {
    if (at + d < 0 || at + d >= order.length) return;
    at += d;
    paint();
  }
  function paint() {
    const p = photo(order[at]);
    const mine = ++turn;
    when.textContent = whenText(p);
    where.textContent = place(p);
    prev.disabled = at === 0;
    next.disabled = at === order.length - 1;
    problem.hidden = true;
    paintPick();
    // the small picture is there at once; the large one takes its place when it has arrived
    const small = el('img', 'gal-preview-img soft'), large = el('img', 'gal-preview-img');
    small.alt = '';
    small.addEventListener('error', () => small.remove());   // a damaged file: the words below say it, not a torn picture
    small.src = client.thumbUrl(p);
    large.alt = `${whenText(p)} ${place(p)}`.trim();
    stage.replaceChildren(small);
    let again = true;
    large.addEventListener('load', () => { if (mine === turn) stage.replaceChildren(large); });
    large.addEventListener('error', () => {
      if (mine !== turn) return;
      if (again) { again = false; setTimeout(() => { if (mine === turn) large.src = client.previewUrl(p); }, 300); return; }
      problem.hidden = false;
    });
    large.src = client.previewUrl(p);
  }

  // a sideways swipe turns the page
  let from = null;
  stage.addEventListener('pointerdown', (e) => { from = { x: e.clientX, y: e.clientY }; });
  stage.addEventListener('pointerup', (e) => {
    if (!from) return;
    const dx = e.clientX - from.x, dy = e.clientY - from.y;
    from = null;
    if (Math.abs(dx) > 48 && Math.abs(dx) > 2 * Math.abs(dy)) step(dx < 0 ? 1 : -1);
  });
  stage.addEventListener('pointercancel', () => { from = null; });
  dialog.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft') step(-1); else if (e.key === 'ArrowRight') step(1); });
  dialog.addEventListener('close', () => { turn += 1; dialog.remove(); });
  document.body.append(dialog);
  dialog.showModal();
  paint();
}
