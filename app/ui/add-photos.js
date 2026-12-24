// Add photos (#/album/<id>/add): the ways in and the import itself, with its progress and what came of it. The ways in
// are the Gallery (ui/gallery.js, the Android app only: the phone's photos in groups), the phone's own picker, the files
// picker and Share from another app (Android). The import runs through
// import/ingest.js in batches of 50; it keeps going if the user leaves this screen, and coming back shows it again.
// The store and import modules are loaded when needed, so the helpers below can be tested without a browser.
import { t } from '../i18n.js';
import {
  el, add, icon, appBar, button, stepper, loadingBlock, stateBlock, errorText, progressBar, setProgress, toast, need,
  sharedCount,
} from '../app.js';
import { albumSummary } from './home.js';
import { freeSpace } from '../import/gallery.js';
import './gallery-strings.js';       // the words of the Gallery's entry

// The gallery input opens the system photo picker (Android: Google Photos cloud items too; iOS: iCloud Photos).
export const GALLERY_ACCEPT = 'image/*';
// An extension list makes Android open the document picker (Drive, OneDrive, Downloads, the WhatsApp folder).
// The desktop's library.SUPPORTED_EXT; what the phone cannot decode is counted by ingest as undecodable.
export const FILES_ACCEPT = '.jpg,.jpeg,.png,.heic,.heif,.webp,.tif,.tiff';
const BIG_PICK = 150;                // above this, say the import takes a little longer (the UI suggests ~100)

export const IMPORTED_EVENT = 'albumist:imported';   // on window, {detail: {id}}: an import into this album is over

let running = null;                  // the import in progress (one at a time), kept across screens

/** A count from ingest's result: a number or a list of photos. */
export function countOf(v) {
  if (Array.isArray(v)) return v.length;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** ingest() -> {added, duplicates, undecodable, restored}, each a count or a list (spec §6). */
export function importSummary(result) {
  const r = result && typeof result === 'object' ? result : {};
  return { added: countOf(r.added), duplicates: countOf(r.duplicates), undecodable: countOf(r.undecodable), restored: countOf(r.restored) };
}

// Reasons ingest gives for a file it did not add (the HEIC/unsupported ones stay in the album as placeholders).
const NOT_ADDED = new Set(['corrupt', 'not_image', 'failed', 'gone']);
const PROBLEMS_SHOWN = 5;

/** The files ingest left out, [{name, reason}], from its result's `problems`. */
export function notAdded(result) {
  const list = result && Array.isArray(result.problems) ? result.problems : [];
  return list.filter((p) => p && typeof p.name === 'string' && NOT_ADDED.has(p.reason)).map((p) => ({ name: p.name, reason: p.reason }));
}

/**
 * How many files were left out: ingest names at most a few hundred, `skipped` counts them all (without the album's own
 * photos that could not be read again, which are only named).
 */
export function leftOutCount(result) {
  return Math.max(notAdded(result).length, countOf(result && result.skipped));
}

/** Which of `files` another try may still bring in, from the places ingest gives in `failed`. */
export function failedOf(files, result) {
  const at = result && Array.isArray(result.failed) ? result.failed : [];
  return at.filter((i) => i in files).map((i) => files[i]);
}

/** ingest's onProgress may send ({done, total}) or (done, total); total falls back to the files picked. */
export function progressOf(a, b, fallbackTotal) {
  const done = a && typeof a === 'object' ? Number(a.done) : Number(a);
  const total = a && typeof a === 'object' ? Number(a.total) : Number(b);
  const tot = Number.isFinite(total) && total > 0 ? total : fallbackTotal;
  return { done: Math.max(0, Math.min(tot, Number.isFinite(done) ? done : 0)), total: tot };
}

export function isAndroid(ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '') {
  return /Android/i.test(ua);
}

/** Installed on the home screen (PWA) or running inside the Android APK (a WebView shell that bundles the app and
 *  receives shares itself): only then is Albumist a share target. `env` is the window; tests pass a stand-in. */
export function isInstalled(env = globalThis) {
  if (env.AlbumistAndroid || (env.location && env.location.hostname === 'appassets.androidplatform.net')) return true;
  try {
    return env.matchMedia('(display-mode: standalone)').matches;
  } catch (err) {
    console.warn('[albumist] display mode unknown', err);
    return false;
  }
}

async function requestPersist() {
  try {
    if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch (err) {
    console.warn('[albumist] persistent storage not granted', err);
  }
}

/** Keep the screen on while the import runs (a locked phone can stop the page); taken again after a return. */
function wakeLockFor(job) {
  let lock = null;
  const take = async () => {
    if (job.finished || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try { lock = await navigator.wakeLock.request('screen'); } catch (err) { console.info('[albumist] no wake lock', err && err.message); }
  };
  const onVis = () => { if (document.visibilityState === 'visible') take(); };
  document.addEventListener('visibilitychange', onVis);
  take();
  return () => {
    document.removeEventListener('visibilitychange', onVis);
    if (lock) lock.release().catch((err) => console.info('[albumist] wake lock release', err && err.message));
  };
}

function notify(job) { for (const fn of job.listeners) fn(job); }

/**
 * Start importing `files` (Files, or the PhotoSources of the Gallery and of Share) into the album; returns the job, or
 * null while another import runs. `onDone(job)` is called once when it is over, before any screen shows the result;
 * job.error is null when the import went through. Single photos may still have been left out: job.failed has those of
 * `files` worth another try, so whoever offered them must go on offering them.
 */
export function startImport(project, files, { onDone = null } = {}) {
  if (running && !running.finished) return null;
  const wasEmpty = albumSummary(project).photos === 0;
  const job = {
    id: String(project.id), name: String(project.name || ''), done: 0, total: files.length,
    finished: false, result: null, error: null, notAdded: [], leftOut: 0, failed: [], listeners: new Set(),
  };
  running = job;
  const release = wakeLockFor(job);
  const guard = (e) => { e.preventDefault(); };
  window.addEventListener('beforeunload', guard);
  job.promise = (async () => {
    try {
      const ingest = need(await import('../import/ingest.js'), 'ingest', 'import/ingest.js');
      const res = await ingest(files, project, (a, b) => {
        const p = progressOf(a, b, job.total);
        job.done = p.done;
        job.total = p.total;
        notify(job);
      }, { room: freeSpace });
      job.result = importSummary(res);
      job.notAdded = notAdded(res);
      job.leftOut = leftOutCount(res);
      job.failed = failedOf(files, res);
      if (wasEmpty && job.result.added > 0) await requestPersist();
    } catch (err) {
      console.error('[albumist] import failed', job.id, err);
      job.error = err;
    } finally {
      job.finished = true;
      release();
      window.removeEventListener('beforeunload', guard);
      if (onDone) {
        try { onDone(job); } catch (err) { console.error('[albumist] after the import', err); }
      }
      window.dispatchEvent(new CustomEvent(IMPORTED_EVENT, { detail: { id: job.id } }));
      if (job.listeners.size) {
        notify(job);
      } else {
        // nobody is looking at the screen: say it in a toast. When photos were left out the job is kept, so the next
        // visit to the screen shows which ones and why; otherwise it is forgotten.
        const done = job.error ? t('add.error') : t('add.done_toast', { n: job.result.added, name: job.name });
        toast(job.leftOut ? `${done} ${t('add.left_toast', { n: job.leftOut })}` : done, job.error || job.leftOut ? 'error' : 'ok');
        if (running === job && !job.leftOut) running = null;
      }
    }
  })();
  return job;
}

export async function mount(root, ctx) {
  const id = ctx.params.id;
  const main = el('main', 'content add');
  const bar = appBar({ title: t('add.title'), back: () => ctx.goBack('#/') });
  add(root, bar, main);
  main.append(loadingBlock());

  let project, shared, grouped;
  try {
    const store = await import('../store/project.js');
    [project, shared, grouped] = await Promise.all([need(store, 'loadProject', 'store/project.js')(id), sharedCount(), hasGallery()]);
  } catch (err) {
    console.error('[albumist] album not loaded', id, err);
    if (!ctx.alive()) return undefined;
    main.textContent = '';
    main.append(stateBlock({
      iconName: 'alert', tone: 'error', title: t('add.load_error'), text: errorText(err),
      actions: [{ label: t('common.retry'), kind: 'primary', iconName: 'refresh', fn: ctx.retry }],
    }));
    return undefined;
  }
  if (!ctx.alive()) return undefined;
  main.textContent = '';
  if (!project) {
    main.append(stateBlock({
      iconName: 'info', title: t('add.not_found'), text: t('add.not_found_text'),
      actions: [{ label: t('route.home'), kind: 'primary', fn: () => ctx.go('#/', { replace: true }) }],
    }));
    return undefined;
  }

  const albumHash = '#/album/' + encodeURIComponent(id);
  const first = albumSummary(project).photos === 0;
  bar.replaceWith(appBar({ title: project.name || t('add.title'), back: () => ctx.goBack(first ? '#/' : albumHash) }));

  let watching = null;
  const unwatch = () => { if (watching) { watching.listeners.delete(onJob); watching = null; } };
  function onJob(job) {
    if (!ctx.alive()) return;
    if (job.finished) showResult(job); else updateProgress(job);
  }
  function watch(job) {
    unwatch();
    watching = job;
    job.listeners.add(onJob);
    showProgress(job);
  }

  let prog = null;
  function showProgress(job) {
    main.textContent = '';
    const bar2 = progressBar(job.total ? job.done / job.total : 0, t('add.importing'));
    const count = el('p', 'import-count', t('add.progress', { done: job.done, total: job.total }));
    const box = el('section', 'import');
    add(box, el('h1', 'screen-title', t('add.importing')), bar2, count,
      job.total > BIG_PICK ? el('p', 'screen-lead', t('add.big_pick', { n: job.total })) : null,
      el('p', 'import-note', t('add.keep_on')));
    main.append(box);
    prog = { bar: bar2, count };
  }
  function updateProgress(job) {
    if (!prog) return;
    setProgress(prog.bar, job.total ? job.done / job.total : 0);
    prog.count.textContent = t('add.progress', { done: job.done, total: job.total });
  }

  function showResult(job) {
    prog = null;
    unwatch();
    if (running === job) running = null;
    main.textContent = '';
    const open = { label: t('add.open'), kind: 'primary', iconName: 'book', fn: () => ctx.go(albumHash, { replace: true }) };
    const more = { label: t('add.more'), kind: 'secondary', iconName: 'imagePlus', fn: ctx.retry };
    if (job.error) {
      main.append(stateBlock({
        iconName: 'alert', tone: 'error', title: t('add.error'), text: errorText(job.error) + ' ' + t('add.error_partial'),
        actions: [more, open],
      }));
      return;
    }
    const r = job.result;
    const box = stateBlock({ iconName: r.added ? 'check' : 'info', tone: r.added ? 'ok' : '', title: t('add.done_title', { n: r.added }) });
    const lines = el('div', 'result-lines');
    if (r.restored) lines.append(el('p', 'state-text', t('add.restored', { n: r.restored })));
    if (r.duplicates) lines.append(el('p', 'state-text', t('add.dups', { n: r.duplicates })));
    if (r.undecodable) {
      lines.append(el('p', 'state-text warn', t('add.undecodable', { n: r.undecodable })));
      lines.append(el('p', 'state-text subtle', t('add.undecodable_hint')));
    }
    if (job.leftOut) {
      const named = job.notAdded.slice(0, PROBLEMS_SHOWN), more = job.leftOut - named.length;
      lines.append(el('p', 'state-text warn', t('add.not_added', { n: job.leftOut })));
      const list = el('ul', 'result-problems');
      for (const p of named) list.append(el('li', 'state-text subtle', `${p.name}: ${t('ingest.reason.' + p.reason)}`));
      if (more > 0) list.append(el('li', 'state-text subtle', t('add.not_added_more', { n: more })));
      lines.append(list);
    }
    if (lines.childNodes.length) box.append(lines);
    const row = el('div', 'state-actions');
    const acts = r.added || !first ? [open, more] : [more];
    for (const a of acts) row.append(button(a.label, { kind: a.kind, iconName: a.iconName, onClick: a.fn }));
    box.append(row);
    main.append(box);
  }

  /** Another album's import is still running: say so. */
  function busyElsewhere() {
    if (!running || running.finished || running.id === String(project.id)) return false;
    toast(t('add.busy', { name: running.name }), 'error');
    return true;
  }

  function begin(files, opts) {
    if (!files.length || busyElsewhere()) return;
    let job;
    try {
      job = startImport(project, files, opts);
    } catch (err) {
      console.error('[albumist] import not started', err);
      toast(t('add.error') + '. ' + errorText(err), 'error');
      return;
    }
    if (job) watch(job);
    else if (running) watch(running);
  }

  if (running && running.id === String(project.id)) {
    if (running.finished) showResult(running); else watch(running);
    return unwatch;
  }

  // ---- the ways in
  if (first) main.append(stepper(3));
  add(main, el('h1', 'screen-title', t('add.title')), el('p', 'screen-lead', t(first ? 'add.lead_first' : 'add.lead')));

  if (shared > 0) {
    const banner = el('section', 'banner');
    const ic = el('div', 'banner-icon');
    ic.append(icon('share', 22));
    const text = el('div', 'banner-text');
    text.append(el('p', 'banner-title', t('add.shared_banner', { n: shared })));
    const take = button(t('add.shared_add', { n: shared }), {
      kind: 'primary',
      onClick: async () => {
        if (busyElsewhere()) return;         // before taking them: what the service worker hands over is given once
        take.disabled = true;
        try {
          const picker = await import('../import/picker.js');
          const files = await need(picker, 'takeSharedFiles', 'import/picker.js')();
          // the Android app keeps offering the photos until every one of them had its chance: after an error, or when
          // some could not be read, it still has them, and the next import skips those already in the album
          begin(files, { onDone: (job) => { if (!job.error && !job.failed.length) picker.releaseSharedFiles(files); } });
        } catch (err) {
          console.error('[albumist] shared photos not read', err);
          take.disabled = false;
          toast(errorText(err), 'error');
        }
      },
    });
    text.append(take);
    add(banner, ic, text);
    main.append(banner);
  }

  const list = el('ul', 'entries');
  if (grouped) list.append(galleryEntry(() => ctx.go(albumHash + '/gallery')));
  const gallery = entry('image', t('add.gallery'), t(grouped ? 'add.gallery_sub_apk' : 'add.gallery_sub'), GALLERY_ACCEPT);
  const files = entry('folder', t('add.files'), t('add.files_sub'), FILES_ACCEPT);
  for (const input of [gallery.input, files.input]) {
    input.addEventListener('change', () => {
      const picked = Array.from(input.files || []);
      input.value = '';           // picking the same photos again must fire "change" again
      begin(picked);
    });
  }
  add(list, gallery.li, files.li);
  if (isAndroid()) {
    const li = el('li');
    const box = el('div', 'entry info');
    const ic = el('span', 'entry-icon');
    ic.append(icon('share', 26));
    const text2 = el('span', 'entry-text');
    add(text2, el('span', 'entry-title', t('add.share')), el('span', 'entry-sub', isInstalled() ? t('add.share_sub') : t('add.share_install')));
    add(box, ic, text2);
    li.append(box);
    list.append(li);
  }
  main.append(list);
  main.append(el('p', 'hint', t(grouped ? 'add.batch_hint_apk' : 'add.batch_hint')));
  const note = el('p', 'privacy-note');
  add(note, icon('info', 18), el('span', '', t(grouped ? 'add.quality_note_apk' : 'add.quality_note')));
  main.append(note);
  return unwatch;
}

/** Whether this is the Android app with a Gallery. Without it, or when it cannot tell, the pickers do the job. */
async function hasGallery() {
  try {
    return (await import('../import/gallery.js')).available();
  } catch (err) {
    console.warn('[albumist] the gallery could not be loaded', err);
    return false;
  }
}

/** The way in through the Gallery: a button that looks like the other entries, first in the list. */
function galleryEntry(open) {
  const li = el('li');
  const b = el('button', 'entry');
  b.type = 'button';
  b.dataset.key = 'gallery';
  const ic = el('span', 'entry-icon');
  ic.append(icon('book', 26));
  const text = el('span', 'entry-text');
  add(text, el('span', 'entry-title', t('gal.entry')), el('span', 'entry-sub', t('gal.entry_sub')));
  const go = el('span', 'entry-go');
  go.append(icon('chevronRight', 20));
  add(b, ic, text, go);
  b.addEventListener('click', open);
  li.append(b);
  return li;
}

/** One way in: a whole-row label around a visually hidden file input, so a tap opens the picker on every phone. */
function entry(iconName, title, sub, accept) {
  const li = el('li');
  const label = el('label', 'entry');
  const input = el('input', 'visually-hidden');
  input.type = 'file';
  input.multiple = true;
  input.accept = accept;
  const ic = el('span', 'entry-icon');
  ic.append(icon(iconName, 26));
  const text = el('span', 'entry-text');
  add(text, el('span', 'entry-title', title), el('span', 'entry-sub', sub));
  const go = el('span', 'entry-go');
  go.append(icon('chevronRight', 20));
  add(label, input, ic, text, go);
  li.append(label);
  return { li, input };
}
