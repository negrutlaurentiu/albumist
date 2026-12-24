// Export (#/album/<id>/export): the album's print files (or screen images) made on the phone, as the desktop makes
// them (export/render.js on core/geometry.js), and handed over as one ZIP (saved to Downloads, split at 300 MB) or
// through the share sheet (Photos, Files, WhatsApp, Drive; 20 files per tap, as browsers allow).
//
// Before: how many files, what is left out (photos not placed, photos this phone cannot open, copies the browser
// evicted) and what may print badly (low resolution, heavy crops), plus how the phone's export compares with the
// computer's. During: progress, the screen kept on (wake lock), a Stop button. After: the files to save or share,
// and the low-resolution, skipped and reduced lists. The export keeps running when the person leaves this screen;
// coming back shows it again, as the import does.
import { t, getLang, registerStrings, nf } from '../i18n.js';
import {
  el, add, appBar, button, bottomBar, loadingBlock, stateBlock, errorText, progressBar, setProgress, toast, need, isScreen,
  formatName,
} from '../app.js';
import { onAccess } from '../import/gallery.js';
import { edIcon } from './cell-sheet.js';
import { missingBanners } from './missing-photos.js';

export const STRINGS = {
  ro: {
    'exp.title': 'Exportă pentru tipar',
    'exp.title_screen': 'Exportă imaginile',
    'exp.intro_pockets': 'Fac câte un fișier JPEG pentru fiecare poză tipărită, la mărimea ei și la {dpi} dpi, decupată exact cum o vezi în album. Le duci la tipografie așa cum sunt.',
    'exp.intro_photobook': 'Fac câte un fișier JPEG pentru fiecare pagină ({w}×{h} cm, {dpi} dpi), cu pozele așezate pe ea.',
    'exp.intro_screen': 'Fac câte o imagine JPEG pentru fiecare ecran, exact {w}×{h} px, cu pozele așezate cum le vezi.',
    'exp.files': { one: 'un fișier', few: '{n} fișiere', other: '{n} de fișiere' },
    'exp.files_big': { one: 'fișier', few: 'fișiere', other: 'de fișiere' },
    'exp.note_unplaced': { one: 'O poză nepusă nu se exportă.', few: '{n} poze nepuse nu se exportă.', other: '{n} de poze nepuse nu se exportă.' },
    'exp.note_lowres': { one: 'O poză are rezoluție mică și poate ieși neclară.', few: '{n} poze au rezoluție mică și pot ieși neclare.', other: '{n} de poze au rezoluție mică și pot ieși neclare.' },
    'exp.note_crop': { one: 'Dintr-o poză se taie mult (peste 20%).', few: 'Din {n} poze se taie mult (peste 20%).', other: 'Din {n} de poze se taie mult (peste 20%).' },
    'exp.note_undecodable': { one: 'O poză nu se poate deschide pe acest telefon (de obicei HEIC) și rămâne pe dinafară.', few: '{n} poze nu se pot deschide pe acest telefon (de obicei HEIC) și rămân pe dinafară.', other: '{n} de poze nu se pot deschide pe acest telefon (de obicei HEIC) și rămân pe dinafară.' },
    'exp.note_ok': 'Toate pozele din album sunt gata de tipar.',
    'exp.nothing_title': 'Nu am ce exporta încă',
    'exp.nothing_text': 'Albumul nu are nicio poză pusă pe pagini.',
    'exp.back': 'Înapoi la album',
    'exp.how': 'Cum iei fișierele',
    'exp.mode_zip': 'Un fișier ZIP',
    'exp.mode_zip_sub': 'Se salvează în Descărcări, gata de dus la tipografie sau de trimis mai departe.',
    'exp.mode_share': 'Trimite cu Partajează',
    'exp.mode_share_sub': 'Pozele merg direct în Fotografii, Fișiere, WhatsApp sau Drive, câte 20 odată.',
    'exp.quality_title': 'Calitatea, față de calculator',
    'exp.quality': 'Pe telefon, exportul folosește cel mult 3000 de pixeli pe latura lungă a fiecărei poze. Pozele ies clare la tipar până la 20×30 cm. Pentru pagini de fotocarte mai mari, Albumist pe calculator folosește pozele originale și păstrează mai multe detalii.',
    'exp.start': 'Exportă {files}',
    'exp.running': 'Pregătesc fișierele…',
    'exp.progress': '{done} din {total}',
    'exp.keep_on': 'Ține ecranul aprins și Albumist deschis până termin.',
    'exp.stop': 'Oprește',
    'exp.stopped_title': 'Am oprit exportul',
    'exp.stopped_text': 'Nu am păstrat nimic din ce făcusem până aici. Poți începe din nou oricând.',
    'exp.again': 'Exportă din nou',
    'exp.done': { one: 'Gata! Am făcut un fișier.', few: 'Gata! Am făcut {n} fișiere.', other: 'Gata! Am făcut {n} de fișiere.' },
    'exp.saved_auto': 'Am salvat arhiva în Descărcări. Dacă telefonul n-a salvat-o, apasă butonul de mai jos.',
    'exp.parts_note': { one: 'Arhiva e gata.', few: 'Albumul are peste 300 MB, așa că l-am împărțit în {n} arhive ZIP. Salvează-le pe toate.', other: 'Albumul are peste 300 MB, așa că l-am împărțit în {n} de arhive ZIP. Salvează-le pe toate.' },
    'exp.save_part': 'Salvează {name}',
    'exp.saved_mark': 'salvat',
    'exp.save_failed': 'Nu am putut salva fișierul. Încearcă din nou.',
    'exp.share_note': { one: 'Atinge butonul și alege unde merg.', few: 'Telefonul trimite cel mult 20 de poze odată, așa că sunt {n} grupuri. Atinge-le pe rând.', other: 'Telefonul trimite cel mult 20 de poze odată, așa că sunt {n} de grupuri. Atinge-le pe rând.' },
    'exp.share_group': 'Trimite pozele {from}–{to}',
    'exp.share_one': 'Trimite poza',
    'exp.share_group_one': 'Trimite poza {from}',
    'exp.shared_mark': 'trimise',
    'exp.share_failed': 'Partajarea nu a mers. Încearcă din nou sau salvează un ZIP.',
    'exp.share_unsupported': 'Telefonul acesta nu poate trimite fișiere cu Partajează. Salvează un ZIP.',
    'exp.as_zip': 'Salvează totul ca ZIP',
    'exp.lowres_head': { one: 'O poză cu rezoluție mică', few: '{n} poze cu rezoluție mică', other: '{n} de poze cu rezoluție mică' },
    'exp.lowres_item': 'Pagina {page}, locul {slot}: {name} ({dpi} dpi)',
    'exp.lowres_item_screen': 'Ecranul {page}, locul {slot}: {name} ({pct}% din pixeli)',
    'exp.skipped_head': { one: 'O poză lăsată pe dinafară', few: '{n} poze lăsate pe dinafară', other: '{n} de poze lăsate pe dinafară' },
    'exp.skipped_item': 'Pagina {page}, locul {slot}: {name} ({why})',
    'exp.why_missing': 'lipsește de pe telefon',
    'exp.why_unreadable': 'nu se deschide pe acest telefon',
    'exp.reduced_head': { one: 'Un fișier făcut mai mic', few: '{n} fișiere făcute mai mici', other: '{n} de fișiere făcute mai mici' },
    'exp.reduced_note': 'Telefonul nu poate desena fișiere atât de mari, așa că le-am făcut la o rezoluție mai mică (aceeași mărime la tipar).',
    'exp.reduced_item': '{name}: {to} dpi în loc de {from}',
    'exp.reduced_item_screen': '{name}: {w}×{h} px',
    'exp.and_more': 'și încă {n}',
    'exp.error': 'Exportul nu a mers',
    'exp.error_text': 'Poate telefonul a rămas fără memorie sau fără loc. Închide alte aplicații și încearcă din nou.',
    'exp.busy_other': 'Încă export albumul „{name}”. Așteaptă să termin, apoi încearcă din nou.',
    'exp.done_toast': 'Exportul albumului „{name}” e gata.',
    'exp.failed_toast': 'Exportul albumului „{name}” nu a mers.',
  },
  en: {
    'exp.title': 'Export for print',
    'exp.title_screen': 'Export the images',
    'exp.intro_pockets': 'I make one JPEG for each printed photo, at its size and {dpi} dpi, cropped exactly as you see it in the album. Take them to the printer as they are.',
    'exp.intro_photobook': 'I make one JPEG for each page ({w}×{h} cm, {dpi} dpi) with the photos placed on it.',
    'exp.intro_screen': 'I make one JPEG for each screen, exactly {w}×{h} px, with the photos placed as you see them.',
    'exp.files': { one: '1 file', other: '{n} files' },
    'exp.files_big': { one: 'file', other: 'files' },
    'exp.note_unplaced': { one: '1 photo not placed is not exported.', other: '{n} photos not placed are not exported.' },
    'exp.note_lowres': { one: '1 photo has a low resolution and may come out blurry.', other: '{n} photos have a low resolution and may come out blurry.' },
    'exp.note_crop': { one: '1 photo is heavily cropped (over 20%).', other: '{n} photos are heavily cropped (over 20%).' },
    'exp.note_undecodable': { one: '1 photo cannot be opened on this phone (usually HEIC) and is left out.', other: '{n} photos cannot be opened on this phone (usually HEIC) and are left out.' },
    'exp.note_ok': 'Every photo in the album is ready to print.',
    'exp.nothing_title': 'Nothing to export yet',
    'exp.nothing_text': 'The album has no photos on its pages yet.',
    'exp.back': 'Back to the album',
    'exp.how': 'How you get the files',
    'exp.mode_zip': 'One ZIP file',
    'exp.mode_zip_sub': 'Saved to Downloads, ready for the printer or to send on.',
    'exp.mode_share': 'Send with Share',
    'exp.mode_share_sub': 'The images go straight to Photos, Files, WhatsApp or Drive, 20 at a time.',
    'exp.quality_title': 'Quality, compared with the computer',
    'exp.quality': 'On the phone, the export uses at most 3000 pixels on the long side of each photo. Prints up to 20×30 cm come out sharp. For larger photobook pages, Albumist on the computer uses the original photos and keeps more detail.',
    'exp.start': 'Export {files}',
    'exp.running': 'Preparing the files…',
    'exp.progress': '{done} of {total}',
    'exp.keep_on': 'Keep the screen on and Albumist open until I finish.',
    'exp.stop': 'Stop',
    'exp.stopped_title': 'Export stopped',
    'exp.stopped_text': 'Nothing made so far was kept. You can start again at any time.',
    'exp.again': 'Export again',
    'exp.done': { one: 'Done! I made 1 file.', other: 'Done! I made {n} files.' },
    'exp.saved_auto': 'I saved the archive to Downloads. If the phone did not save it, tap the button below.',
    'exp.parts_note': { one: 'The archive is ready.', other: 'The album is over 300 MB, so I split it into {n} ZIP archives. Save all of them.' },
    'exp.save_part': 'Save {name}',
    'exp.saved_mark': 'saved',
    'exp.save_failed': 'Could not save the file. Try again.',
    'exp.share_note': { one: 'Tap the button and choose where they go.', other: 'The phone sends at most 20 images at a time, so there are {n} groups. Tap them one by one.' },
    'exp.share_group': 'Send images {from}–{to}',
    'exp.share_one': 'Send the image',
    'exp.share_group_one': 'Send image {from}',
    'exp.shared_mark': 'sent',
    'exp.share_failed': 'Sharing did not work. Try again or save a ZIP.',
    'exp.share_unsupported': 'This phone cannot send files with Share. Save a ZIP instead.',
    'exp.as_zip': 'Save everything as a ZIP',
    'exp.lowres_head': { one: '1 low-resolution photo', other: '{n} low-resolution photos' },
    'exp.lowres_item': 'Page {page}, slot {slot}: {name} ({dpi} dpi)',
    'exp.lowres_item_screen': 'Screen {page}, slot {slot}: {name} ({pct}% of the pixels)',
    'exp.skipped_head': { one: '1 photo left out', other: '{n} photos left out' },
    'exp.skipped_item': 'Page {page}, slot {slot}: {name} ({why})',
    'exp.why_missing': 'missing from the phone',
    'exp.why_unreadable': 'cannot be opened on this phone',
    'exp.reduced_head': { one: '1 file made smaller', other: '{n} files made smaller' },
    'exp.reduced_note': 'The phone cannot draw files this large, so I made them at a lower resolution (the same print size).',
    'exp.reduced_item': '{name}: {to} dpi instead of {from}',
    'exp.reduced_item_screen': '{name}: {w}×{h} px',
    'exp.and_more': 'and {n} more',
    'exp.error': 'The export failed',
    'exp.error_text': 'The phone may have run short of memory or room. Close other apps and try again.',
    'exp.busy_other': 'Still exporting “{name}”. Wait until I finish, then try again.',
    'exp.done_toast': 'The export of “{name}” is ready.',
    'exp.failed_toast': 'The export of “{name}” failed.',
  },
};
registerStrings(STRINGS);

const LIST_MAX = 6;   // rows of a report list shown before "and N more"

// ---------------------------------------------------------------- pure helpers (unit-tested)

/** Ids on the album's pages, in album order. */
export function placedIds(project) {
  const out = [];
  for (const page of (project && project.pages) || []) {
    for (const cell of (page && page.slots) || []) if (cell && Array.isArray(cell.photos)) out.push(...cell.photos);
  }
  return out;
}

/**
 * What the export will make and leave out, before any photo is drawn:
 *   {files, unplaced, undecodable, missing}
 * files counts the files of exportJobs (geometry.js) that keep at least one photo the phone can draw; undecodable
 * and missing count placed photos that will be skipped (this phone cannot open them / their picture is gone, store/photos.js).
 */
export function exportPlanSummary(jobs, project, missingIds = []) {
  const photos = (project && project.photos) || {};
  const gone = new Set(missingIds);
  const bad = (id) => {
    const p = photos[id];
    return !p || p.undecodable || gone.has(id);
  };
  let files = 0;
  for (const job of jobs) if (job.draws.some((d) => !d.skipped && !bad(d.photo))) files += 1;
  let undecodable = 0;
  let missing = 0;
  for (const id of new Set(placedIds(project))) {
    const p = photos[id];
    if (!p) missing += 1;
    else if (p.undecodable) undecodable += 1;
    else if (gone.has(id)) missing += 1;
  }
  return { files, unplaced: ((project && project.unplaced) || []).length, undecodable, missing };
}

/** The share-sheet groups as labels: [{from, to}], 1-based, `size` files each. */
export function groupRanges(count, size = 20) {
  const out = [];
  for (let i = 0; i < count; i += size) out.push({ from: i + 1, to: Math.min(count, i + size) });
  return out;
}

/** "12,5 MB" / "12.5 MB": one decimal under 100, whole above; KB below 1 MB. */
export function sizeText(bytes, lang = getLang()) {
  const nfmt = (v, d) => new Intl.NumberFormat(lang === 'en' ? 'en-GB' : 'ro-RO', { maximumFractionDigits: d }).format(v);
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024 * 1024) return nfmt(Math.max(1, Math.round(b / 1024)), 0) + ' KB';
  const mb = b / (1024 * 1024);
  return nfmt(mb, mb < 100 ? 1 : 0) + ' MB';
}

/** The intro sentence's numbers for a format: print size in cm or screen px, and dpi. */
export function introParams(fmt) {
  const cm = (mm) => new Intl.NumberFormat(getLang() === 'en' ? 'en-GB' : 'ro-RO', { maximumFractionDigits: 1 }).format(Number(mm) / 10);
  if (isScreen(fmt)) return { w: Math.round(Number(fmt.page.w)), h: Math.round(Number(fmt.page.h)) };
  return { w: cm(fmt.page.w), h: cm(fmt.page.h), dpi: Number(fmt.dpi) || 300 };
}

/** Which way to offer first: the Android app and phones without a usable download (iOS) share; others ZIP. */
export function defaultMode({ canShare, native, ios }) {
  if (native) return 'zip';
  if (ios && canShare) return 'share';
  return 'zip';
}

// ---------------------------------------------------------------- the export job (kept across screens)

let running = null;

function notify(job) { for (const fn of job.listeners) fn(job); }

async function startExport({ project, mode, mods }) {
  const { render, save, pictures } = mods;
  const job = {
    id: String(project.id), name: String(project.name || ''), mode, phase: 'render', done: 0, total: 0,
    result: null, zips: [], files: [], error: null, saved: new Set(), shared: new Set(), autoSaved: false,
    controller: new AbortController(), listeners: new Set(),
  };
  running = job;
  const guard = (e) => { e.preventDefault(); };
  window.addEventListener('beforeunload', guard);
  job.promise = (async () => {
    let lock = null;
    try {
      lock = await save.acquireWakeLock();
      const parts = mode === 'zip' ? new save.ZipParts() : null;
      const signal = job.controller.signal;
      job.result = await render.exportAlbum(project, {
        lang: getLang(),
        signal,
        getMaster: (pid) => pictures.readMaster(project, pid),
        onFile: async (f) => {
          if (parts) await parts.add(f.name, f.blob, { signal });
          else if (f.kind !== 'text') job.files.push({ name: f.name, blob: f.blob });
        },
        onProgress: (done, total) => {
          job.done = done;
          job.total = total;
          notify(job);
        },
      });
      if (parts) job.zips = parts.finish(save.zipBaseName(project.name));
      job.phase = 'done';
    } catch (err) {
      if (job.controller.signal.aborted || (err && err.name === 'AbortError')) {
        job.phase = 'stopped';
      } else {
        console.error('[albumist] export failed', job.id, err);
        job.phase = 'error';
        job.error = err;
      }
      job.files = [];
      job.zips = [];
    } finally {
      if (lock) {
        try { await lock.release(); } catch (err) { console.info('[albumist] wake lock release', err && err.message); }
      }
      window.removeEventListener('beforeunload', guard);
    }
    // a single archive is saved right away (a download needs no tap); several wait for a tap each
    if (job.phase === 'done' && job.zips.length === 1) {
      try {
        await save.saveZip(job.zips[0].blob, job.zips[0].name);
        job.saved.add(0);
        job.autoSaved = true;
      } catch (err) {
        console.warn('[albumist] archive not saved automatically', err);
      }
    }
    if (job.listeners.size) notify(job);
    else {
      toast(t(job.phase === 'done' ? 'exp.done_toast' : 'exp.failed_toast', { name: job.name }), job.phase === 'done' ? 'ok' : 'error');
    }
  })();
  return job;
}

// ---------------------------------------------------------------- the screen

export async function mount(root, ctx) {
  const id = ctx.params.id;
  const base = '#/album/' + encodeURIComponent(id);
  const bar = appBar({ title: t('exp.title'), back: () => ctx.goBack(base) });
  const main = el('main', 'content xp');
  add(root, bar, main);
  main.append(loadingBlock());

  let mods, project, layout, plan, stats, why = {};
  try {
    const [store, pictures, render, save, geometry] = await Promise.all([
      import('../store/project.js'), import('../store/photos.js'), import('../export/render.js'),
      import('../export/save.js'), import('../core/geometry.js'),
    ]);
    mods = { store, pictures, render, save, geometry };
    layout = await need(store, 'getLayout', 'store/project.js')();
    project = await need(store, 'loadProject', 'store/project.js')(id);
    if (project) {
      await checkMissing();
      stats = layout.stats(
        { pages: project.pages, unplaced: project.unplaced || [], excluded: project.excluded || [] },
        new Map(Object.entries(project.photos || {})), project.format,
      );
    }
  } catch (err) {
    console.error('[albumist] export screen not loaded', id, err);
    if (!ctx.alive()) return undefined;
    main.textContent = '';
    main.append(stateBlock({
      iconName: 'alert', tone: 'error', title: t('exp.error'), text: errorText(err),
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
  const fmt = project.format;
  const screen = isScreen(fmt);
  bar.replaceWith(appBar({ title: project.name, sub: formatName(fmt), back: () => ctx.goBack(base) }));

  let footer = null;
  const setFooter = (node) => {
    if (footer) footer.remove();
    footer = node;
    if (node) root.append(node);
  };

  let watching = null;
  const unwatch = () => { if (watching) { watching.listeners.delete(onJob); watching = null; } };
  function onJob(job) {
    if (!ctx.alive()) return;
    if (job.phase === 'render') updateProgress(job); else showResult(job);
  }
  function watch(job) {
    unwatch();
    watching = job;
    job.listeners.add(onJob);
    if (job.phase === 'render') showProgress(job); else showResult(job);
  }

  /** Which photos have a picture right now, and what the export makes of it. True when a photo went missing since. */
  async function checkMissing() {
    const before = why;
    try {
      ({ why } = await mods.pictures.checkPhotos(project));
    } catch (err) {
      console.warn('[albumist] stored photos not checked', err);
    }
    plan = exportPlanSummary(mods.geometry.exportJobs(project, project.photos, getLang()), project, Object.keys(why));
    return Object.keys(why).some((pid) => !before[pid]);
  }

  // ---- before
  let setupShown = false;
  function showSetup() {
    setupShown = true;
    main.textContent = '';
    setFooter(null);
    if (!plan.files && !plan.missing) {
      main.append(stateBlock({
        iconName: 'info', title: t('exp.nothing_title'), text: t('exp.nothing_text'),
        actions: [{ label: t('exp.back'), kind: 'primary', fn: () => ctx.go(base, { replace: true }) }],
      }));
      return;
    }
    const kind = screen ? 'screen' : fmt.kind === 'photobook' ? 'photobook' : 'pockets';
    add(main, el('h1', 'screen-title', t(screen ? 'exp.title_screen' : 'exp.title')),
      el('p', 'screen-lead', t('exp.intro_' + kind, introParams(fmt))));

    // what comes out
    const card = el('section', 'xp-card');
    const big = el('div', 'xp-big');
    add(big, el('span', 'xp-num', nf(plan.files)), el('span', 'xp-unit', t('exp.files_big', { n: plan.files })));
    card.append(big);
    const notes = el('ul', 'xp-notes');
    const note = (tone, text) => {
      const li = el('li', 'xp-note ' + tone);
      li.append(edIcon(tone === 'ok' ? 'check' : tone === 'info' ? 'info' : 'alert', 18));
      const body = el('div', 'xp-note-body');
      body.append(el('span', '', text));
      li.append(body);
      notes.append(li);
    };
    if (plan.undecodable) note('warn', t('exp.note_undecodable', { n: plan.undecodable }));
    if (stats.low_res) note('warn', t('exp.note_lowres', { n: stats.low_res }));
    if (stats.cropped_heavy) note('info', t('exp.note_crop', { n: stats.cropped_heavy }));
    if (plan.unplaced) note('info', t('exp.note_unplaced', { n: plan.unplaced }));
    if (!notes.childNodes.length && !plan.missing) note('ok', t('exp.note_ok'));
    if (notes.childNodes.length) card.append(notes);
    main.append(...missingBanners(why, placedIds(project), project.photos, { pickAgain: () => ctx.go(base + '/add'), retry: refresh }), card);

    // how
    let canShare = false;
    try {
      canShare = mods.save.canShareFiles([{ name: 'a.jpg', blob: new Blob([new Uint8Array(4)], { type: 'image/jpeg' }) }]);
    } catch (err) {
      console.info('[albumist] share probe failed', err && err.message);
    }
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    let mode = defaultMode({ canShare, native: !!mods.save.nativeBridge(), ios });
    const how = el('section', 'xp-how');
    how.append(el('h2', 'xp-h2', t('exp.how')));
    const opts = el('div', 'xp-modes');
    opts.setAttribute('role', 'radiogroup');
    opts.setAttribute('aria-label', t('exp.how'));
    const choice = (value, ic, title, sub) => {
      const b = el('button', 'xp-mode');
      b.type = 'button';
      b.dataset.mode = value;
      b.setAttribute('role', 'radio');
      const ico = el('span', 'xp-mode-icon');
      ico.append(edIcon(ic, 24));
      const text = el('span', 'xp-mode-text');
      add(text, el('span', 'xp-mode-title', title), el('span', 'xp-mode-sub', sub));
      const dot = el('span', 'xp-mode-dot');
      add(b, ico, text, dot);
      b.addEventListener('click', () => { mode = value; paint(); });
      opts.append(b);
      return b;
    };
    choice('zip', 'download', t('exp.mode_zip'), t('exp.mode_zip_sub'));
    if (canShare) choice('share', 'share', t('exp.mode_share'), t('exp.mode_share_sub'));
    function paint() {
      for (const b of opts.children) {
        const on = b.dataset.mode === mode;
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      }
    }
    paint();
    how.append(opts);
    main.append(how);

    const q = el('section', 'privacy-note xp-quality');
    const qt = el('div');
    add(qt, el('p', 'xp-quality-title', t('exp.quality_title')), el('p', '', t('exp.quality')));
    add(q, edIcon('info', 18), qt);
    main.append(q);

    const go = button(t('exp.start', { files: t('exp.files', { n: plan.files }) }), {
      kind: 'primary', cls: 'wide big', iconName: 'check',
      onClick: async () => {
        if (running && running.phase === 'render') {
          if (running.id !== String(project.id)) { toast(t('exp.busy_other', { name: running.name }), 'error'); return; }
          watch(running);
          return;
        }
        go.disabled = true;
        // photos deleted since this screen was drawn: say so before minutes of work, not after
        if (await checkMissing()) { if (ctx.alive()) showSetup(); return; }
        if (!ctx.alive()) return;
        const job = await startExport({ project, mode, mods });
        if (ctx.alive()) watch(job);
      },
    });
    go.disabled = !plan.files;
    setFooter(bottomBar(go));
  }
  /** The app is back on the screen (the settings, Google Photos), or the user asks again. */
  async function refresh() {
    if (!setupShown) return;
    const before = JSON.stringify(why);
    await checkMissing();
    if (ctx.alive() && setupShown && JSON.stringify(why) !== before) showSetup();
  }

  // ---- during
  let prog = null;
  function showProgress(job) {
    setupShown = false;
    main.textContent = '';
    const pb = progressBar(job.total ? job.done / job.total : 0, t('exp.running'));
    const count = el('p', 'import-count', t('exp.progress', { done: job.done, total: job.total || plan.files }));
    const box = el('section', 'import xp-running');
    add(box, el('h1', 'screen-title', t('exp.running')), pb, count, el('p', 'import-note', t('exp.keep_on')));
    main.append(box);
    const stop = button(t('exp.stop'), { kind: 'secondary', cls: 'wide', onClick: () => { stop.disabled = true; job.controller.abort(); } });
    setFooter(bottomBar(stop));
    prog = { pb, count };
  }
  function updateProgress(job) {
    if (!prog) { showProgress(job); return; }
    setProgress(prog.pb, job.total ? job.done / job.total : 0);
    prog.count.textContent = t('exp.progress', { done: job.done, total: job.total });
  }

  // ---- after
  function showResult(job) {
    prog = null;
    setupShown = false;
    main.textContent = '';
    setFooter(null);
    const again = { label: t('exp.again'), kind: 'secondary', iconName: 'refresh', fn: () => { forget(job); showSetup(); } };
    const back = { label: t('exp.back'), kind: 'secondary', fn: () => ctx.go(base, { replace: true }) };
    if (job.phase === 'stopped') {
      main.append(stateBlock({ iconName: 'info', title: t('exp.stopped_title'), text: t('exp.stopped_text'), actions: [{ ...again, kind: 'primary' }, back] }));
      return;
    }
    if (job.phase === 'error') {
      main.append(stateBlock({
        iconName: 'alert', tone: 'error', title: t('exp.error'),
        text: job.error && job.error.key === 'storage_full' ? t('err.storage_full') : t('exp.error_text'),
        actions: [{ ...again, kind: 'primary' }, back],
      }));
      return;
    }
    const r = job.result;
    const box = stateBlock({ iconName: 'check', tone: 'ok', title: t('exp.done', { n: r.files }) });
    main.append(box);
    const out = el('section', 'xp-out');
    if (job.mode === 'zip') {
      out.append(el('p', 'xp-out-note', job.zips.length > 1 ? t('exp.parts_note', { n: job.zips.length }) : job.autoSaved ? t('exp.saved_auto') : t('exp.parts_note', { n: 1 })));
      job.zips.forEach((z, i) => out.append(saveRow(job, z, i)));
    } else {
      const groups = mods.save.shareGroups(job.files);
      const ranges = groupRanges(job.files.length);
      out.append(el('p', 'xp-out-note', t('exp.share_note', { n: groups.length })));
      groups.forEach((g, i) => out.append(shareRow(job, g, i, ranges[i], job.files.length === 1)));
      const zipAll = button(t('exp.as_zip'), { kind: 'ghost', iconName: 'download', cls: 'xp-as-zip' });
      zipAll.replaceChildren(edIcon('download', 20), el('span', 'btn-label', t('exp.as_zip')));
      zipAll.addEventListener('click', () => saveFilesAsZip(job, zipAll));
      out.append(zipAll);
    }
    main.append(out);
    main.append(reports(r));
    const row = el('div', 'state-actions xp-after');
    row.append(button(t('exp.back'), { kind: 'primary', onClick: () => { forget(job); ctx.go(base, { replace: true }); } }));
    row.append(button(again.label, { kind: 'secondary', iconName: again.iconName, onClick: again.fn }));
    main.append(row);
  }

  function saveRow(job, z, i) {
    const b = button('', { kind: job.saved.has(i) ? 'secondary' : 'primary', cls: 'wide xp-save' });
    const label = el('span', 'btn-label', z.name);
    const size = el('span', 'xp-size', sizeText(z.blob.size));
    b.replaceChildren(edIcon(job.saved.has(i) ? 'check' : 'download', 20), label, size);
    b.setAttribute('aria-label', t('exp.save_part', { name: z.name }) + ', ' + sizeText(z.blob.size));
    if (job.saved.has(i)) b.append(el('span', 'xp-mark', t('exp.saved_mark')));
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await mods.save.saveZip(z.blob, z.name);
        job.saved.add(i);
        if (ctx.alive()) b.replaceWith(saveRow(job, z, i));
      } catch (err) {
        console.error('[albumist] archive not saved', err);
        toast(t('exp.save_failed'), 'error');
        b.disabled = false;
      }
    });
    return b;
  }

  function shareRow(job, group, i, range, single) {
    const done = job.shared.has(i);
    const b = button('', { kind: done ? 'secondary' : 'primary', cls: 'wide xp-save' });
    b.replaceChildren(edIcon(done ? 'check' : 'share', 20),
      el('span', 'btn-label', single ? t('exp.share_one') : range.from === range.to ? t('exp.share_group_one', range) : t('exp.share_group', range)));
    if (done) b.append(el('span', 'xp-mark', t('exp.shared_mark')));
    b.addEventListener('click', async () => {
      // the share sheet needs this tap: nothing may be awaited before navigator.share is called
      try {
        const res = await mods.save.shareFiles(group, { title: job.name });
        if (res === 'shared') {
          job.shared.add(i);
          if (ctx.alive()) b.replaceWith(shareRow(job, group, i, range, single));
        }
      } catch (err) {
        console.error('[albumist] share failed', err);
        toast(t(err && err.code === 'share_unsupported' ? 'exp.share_unsupported' : 'exp.share_failed'), 'error');
      }
    });
    return b;
  }

  async function saveFilesAsZip(job, btn) {
    btn.disabled = true;
    try {
      const parts = new mods.save.ZipParts();
      for (const f of job.files) await parts.add(f.name, f.blob);
      const zips = parts.finish(mods.save.zipBaseName(job.name));
      for (const z of zips) await mods.save.saveZip(z.blob, z.name);
      toast(t('exp.saved_auto'));
    } catch (err) {
      console.error('[albumist] archive not saved', err);
      toast(t('exp.save_failed'), 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function reports(r) {
    const box = el('div', 'xp-reports');
    const list = (head, items, fmtItem, extra = null) => {
      if (!items.length) return;
      const sec = el('details', 'xp-report');
      const sum = el('summary', '', head);
      sec.append(sum);
      if (extra) sec.append(el('p', 'xp-report-note', extra));
      const ul = el('ul');
      for (const it of items.slice(0, LIST_MAX)) ul.append(el('li', '', fmtItem(it)));
      if (items.length > LIST_MAX) ul.append(el('li', 'more', t('exp.and_more', { n: items.length - LIST_MAX })));
      sec.append(ul);
      box.append(sec);
    };
    list(t('exp.skipped_head', { n: r.skipped.length }), r.skipped, (it) => t('exp.skipped_item', {
      page: it.page, slot: it.slot, name: it.name, why: t(it.reason === 'missing' ? 'exp.why_missing' : 'exp.why_unreadable'),
    }));
    list(t('exp.lowres_head', { n: r.low_res.length }), r.low_res, (it) => (screen
      ? t('exp.lowres_item_screen', { page: it.page, slot: it.slot, name: it.name, pct: Math.round((it.factor || 0) * 100) })
      : t('exp.lowres_item', { page: it.page, slot: it.slot, name: it.name, dpi: it.dpi })));
    list(t('exp.reduced_head', { n: r.reduced.length }), r.reduced, (it) => (screen
      ? t('exp.reduced_item_screen', { name: it.name, w: it.to[0], h: it.to[1] })
      : t('exp.reduced_item', { name: it.name, to: it.dpi, from: it.from_dpi })), t('exp.reduced_note'));
    return box;
  }

  function forget(job) {
    unwatch();
    if (running === job) running = null;
  }

  if (running && running.id === String(project.id)) watch(running);
  else showSetup();
  const off = onAccess(refresh);
  return () => { off(); unwatch(); if (footer) footer.remove(); };
}
