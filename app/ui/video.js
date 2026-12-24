// The slideshow film (#/album/<id>/video): the album's photos as an MP4 made on the phone, with a still preview and
// a scrub bar, the desktop's settings (screen, time per photo, transition, motion, fit, captions, title, order, fps)
// and the export (export/video.js: WebCodecs H.264 + Mediabunny). Shown only when this phone can encode H.264 at 1080p
// or 720p; any other phone is told to make the film in Albumist on the computer.
//
// While the film is made the screen stays still (one progress bar, updated a few times a second): a page that
// redraws slows the phone's encoder. Leaving the screen stops the export; nothing half-made is kept.
// Settings are kept per album in the settings store ("slideshow:<album id>"), in the desktop's "slideshow" shape.
import { t, registerStrings, getLang, nf } from '../i18n.js';
import {
  el, add, appBar, button, bottomBar, loadingBlock, stateBlock, errorText, progressBar, setProgress, toast,
  ensureFormats, need,
} from '../app.js';
import { onAccess } from '../import/gallery.js';
import { missingBanners } from './missing-photos.js';

export const SECONDS_CHOICES = [2, 3, 4, 5, 6, 8, 10];
export const SETTINGS_KEY_PREFIX = 'slideshow:';
const PROGRESS_EVERY_MS = 250;
const PREVIEW_MAX_W = 720;

registerStrings({
  ro: {
    'video.title': 'Film din album',
    'video.loading': 'Pregătesc filmul…',
    'video.not_found': 'Albumul nu mai există',
    'video.not_found_text': 'Poate a fost șters. Întoarce-te la lista de albume.',
    'video.home': 'La albume',
    'video.back_album': 'Înapoi la album',
    'video.unsupported_title': 'Filmul se face pe calculator',
    'video.unsupported_text': 'Telefonul acesta nu poate face filme MP4 în browser. Deschide albumul în Albumist pe calculator: acolo filmul are aceleași poze, treceri și texte.',
    'video.empty_title': 'Albumul nu are încă poze așezate',
    'video.empty_text': 'Filmul se face din pozele de pe paginile albumului. Așază câteva poze, apoi revino aici.',
    'video.preview': 'Previzualizarea filmului',
    'video.scrub': 'Poziția în film',
    'video.n_photos': { one: '1 poză', few: '{n} poze', other: '{n} de poze' },
    'video.summary': '{photos} · {length} · până la {size}',
    'video.sec_look': 'Aspect',
    'video.sec_timing': 'Timp',
    'video.sec_text': 'Text',
    'video.sec_file': 'Fișier',
    'video.resolution': 'Pentru ce ecran',
    'video.res_1080p': 'Televizor, laptop',
    'video.res_frame-1280x800': 'Ramă foto 10″',
    'video.res_frame-1024x600': 'Ramă foto 7″',
    'video.res_tablet-1920x1200': 'Tabletă Android',
    'video.res_tablet': 'Tabletă 4:3 (iPad)',
    'video.res_vertical': 'Telefon (vertical)',
    'video.res_portrait-1080x1350': 'Instagram 4:5',
    'video.res_square': 'Pătrat',
    'video.res_720p': 'HD',
    'video.res_4k': 'Televizor 4K',
    'video.motion': 'Mișcare lentă (Ken Burns)',
    'video.motion_on': 'Cu mișcare',
    'video.motion_off': 'Fără mișcare',
    'video.fit': 'Cum intră poza în cadru',
    'video.fit_fill': 'Umple cadrul (taie marginile)',
    'video.fit_fit_blur': 'Întreagă, fundal estompat',
    'video.fit_fit_black': 'Întreagă, fundal negru',
    'video.seconds': 'Cât stă fiecare poză',
    'video.sec_value': '{n} s',
    'video.transition': 'Trecerea la poza următoare',
    'video.tr_crossfade': 'Se topește',
    'video.tr_none': 'Tăietură',
    'video.tr_fade_black': 'Prin negru',
    'video.tr_slide': 'Alunecă',
    'video.tr_zoom': 'Zoom',
    'video.order': 'Ordinea pozelor',
    'video.order_album': 'Ca în album',
    'video.order_date': 'După dată',
    'video.title_show': 'Titlu la început',
    'video.yes': 'Da',
    'video.no': 'Nu',
    'video.title_text': 'Textul titlului',
    'video.captions': 'Text pe fiecare poză',
    'video.cap_none': 'Fără',
    'video.cap_date': 'Data',
    'video.cap_date_folder': 'Data și folderul',
    'video.fps': 'Cadre pe secundă',
    'video.fps_25': '25 (TV în România)',
    'video.fps_hint': '30 merge peste tot. 60 e mai fin, dar filmul se face de două ori mai greu.',
    'video.keep_open': 'Cât se face filmul, ține telefonul deblocat și Albumist deschis pe ecranul acesta.',
    'video.make': 'Fă filmul MP4',
    'video.exporting': 'Fac filmul…',
    'video.frames': 'Cadrul {done} din {total}',
    'video.eta': 'mai durează cam {t}',
    'video.eta_calc': 'estimez cât mai durează…',
    'video.cancel': 'Oprește',
    'video.cancelled': 'Am oprit filmul. Nu a rămas niciun fișier pe jumătate.',
    'video.done_title': 'Filmul e gata',
    'video.done_text': '{length} · {size}',
    'video.save': 'Salvează pe telefon',
    'video.share': 'Trimite sau salvează…',
    'video.saved': 'Filmul e în Descărcări.',
    'video.again': 'Fă alt film',
    'video.missing': { one: 'O poză nu s-a putut citi: în film apare un cadru gol în locul ei.', few: '{n} poze nu s-au putut citi: în film apar cadre goale în locul lor.', other: '{n} de poze nu s-au putut citi: în film apar cadre goale în locul lor.' },
    'video.error_title': 'Filmul nu s-a putut face',
    'video.err.no_encoder': 'Telefonul nu poate face filmul la mărimea aceasta. Alege HD (720p) sau 30 de cadre pe secundă, ori fă filmul pe calculator.',
    'video.err.no_photos': 'Nu e nicio poză în film.',
    'video.err.encode_failed': 'Telefonul s-a oprit din făcut filmul. Încearcă din nou, cu Albumist deschis până la capăt, sau alege HD (720p).',
    'video.err.no_canvas': 'Telefonul nu are destulă memorie pentru filmul acesta. Închide alte aplicații sau alege HD (720p).',
    'video.min': '{n} min',
    'video.sec': '{n} s',
  },
  en: {
    'video.title': 'Album film',
    'video.loading': 'Preparing the film…',
    'video.not_found': 'This album no longer exists',
    'video.not_found_text': 'It may have been deleted. Go back to the album list.',
    'video.home': 'To the albums',
    'video.back_album': 'Back to the album',
    'video.unsupported_title': 'Make the film on the computer',
    'video.unsupported_text': 'This phone cannot make MP4 films in the browser. Open the album in Albumist on the computer: the film there has the same photos, transitions and captions.',
    'video.empty_title': 'No photos placed yet',
    'video.empty_text': 'The film is made from the photos on the album pages. Place a few photos, then come back.',
    'video.preview': 'Film preview',
    'video.scrub': 'Position in the film',
    'video.n_photos': { one: '1 photo', other: '{n} photos' },
    'video.summary': '{photos} · {length} · up to {size}',
    'video.sec_look': 'Look',
    'video.sec_timing': 'Timing',
    'video.sec_text': 'Text',
    'video.sec_file': 'File',
    'video.resolution': 'For which screen',
    'video.res_1080p': 'TV, laptop',
    'video.res_frame-1280x800': 'Photo frame 10″',
    'video.res_frame-1024x600': 'Photo frame 7″',
    'video.res_tablet-1920x1200': 'Android tablet',
    'video.res_tablet': 'Tablet 4:3 (iPad)',
    'video.res_vertical': 'Phone (vertical)',
    'video.res_portrait-1080x1350': 'Instagram 4:5',
    'video.res_square': 'Square',
    'video.res_720p': 'HD',
    'video.res_4k': '4K TV',
    'video.motion': 'Slow motion (Ken Burns)',
    'video.motion_on': 'Moving',
    'video.motion_off': 'Still',
    'video.fit': 'How a photo fits the frame',
    'video.fit_fill': 'Fill the frame (crops the edges)',
    'video.fit_fit_blur': 'Whole photo, blurred background',
    'video.fit_fit_black': 'Whole photo, black background',
    'video.seconds': 'Time per photo',
    'video.sec_value': '{n} s',
    'video.transition': 'Change to the next photo',
    'video.tr_crossfade': 'Crossfade',
    'video.tr_none': 'Cut',
    'video.tr_fade_black': 'Through black',
    'video.tr_slide': 'Slide',
    'video.tr_zoom': 'Zoom',
    'video.order': 'Photo order',
    'video.order_album': 'As in the album',
    'video.order_date': 'By date',
    'video.title_show': 'Title at the start',
    'video.yes': 'Yes',
    'video.no': 'No',
    'video.title_text': 'Title text',
    'video.captions': 'Text on each photo',
    'video.cap_none': 'None',
    'video.cap_date': 'Date',
    'video.cap_date_folder': 'Date and folder',
    'video.fps': 'Frames per second',
    'video.fps_25': '25 (TV in Romania)',
    'video.fps_hint': '30 plays everywhere. 60 is smoother, but the film takes twice as long to make.',
    'video.keep_open': 'While the film is made, keep the phone unlocked and Albumist open on this screen.',
    'video.make': 'Make the MP4 film',
    'video.exporting': 'Making the film…',
    'video.frames': 'Frame {done} of {total}',
    'video.eta': 'about {t} left',
    'video.eta_calc': 'estimating the time left…',
    'video.cancel': 'Stop',
    'video.cancelled': 'The film was stopped. No half-made file was kept.',
    'video.done_title': 'The film is ready',
    'video.done_text': '{length} · {size}',
    'video.save': 'Save to the phone',
    'video.share': 'Send or save…',
    'video.saved': 'The film is in Downloads.',
    'video.again': 'Make another film',
    'video.missing': { one: 'One photo could not be read: the film shows a blank frame in its place.', other: '{n} photos could not be read: the film shows blank frames in their place.' },
    'video.error_title': 'The film could not be made',
    'video.err.no_encoder': 'This phone cannot make the film at this size. Choose HD (720p) or 30 frames per second, or make the film on the computer.',
    'video.err.no_photos': 'There are no photos in the film.',
    'video.err.encode_failed': 'The phone stopped making the film. Try again with Albumist open until the end, or choose HD (720p).',
    'video.err.no_canvas': 'The phone does not have enough memory for this film. Close other apps or choose HD (720p).',
    'video.min': '{n} min',
    'video.sec': '{n} s',
  },
});

// ---------------------------------------------------------------- pure helpers (tested in tests/slideshow.test.mjs)

/** "m:ss" for a length in seconds. */
export function clockText(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** "190 MB" / "850 KB" in the app's language. */
export function sizeText(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1024 * 1024) return `${nf(Math.max(1, Math.round(b / (1024 * 1024))))} MB`;
  return `${nf(Math.max(1, Math.round(b / 1024)))} KB`;
}

/** Seconds left from the pace so far, or null until there is enough to go on (2 % of the frames and 3 seconds). */
export function etaSeconds(done, total, elapsedMs) {
  if (!(total > 0) || !(done > 0) || done < total * 0.02 || elapsedMs < 3000) return null;
  return Math.max(0, ((total - done) * elapsedMs) / done / 1000);
}

/** "3 min" / "40 s" for a time left. */
export function etaText(seconds) {
  if (seconds >= 90) return t('video.min', { n: Math.round(seconds / 60) });
  return t('video.sec', { n: Math.max(5, Math.ceil(seconds / 5) * 5) });
}

/** The resolution to use: the album's own when this phone encodes it, else 1080p, else 720p, else the first that works. */
export function pickResolution(wanted, options) {
  const keys = options.map((o) => o.key);
  for (const k of [wanted, '1080p', '720p']) if (keys.includes(k)) return k;
  return keys[0] || null;
}

/**
 * Settings after a change, valid for validateSettings: a time per photo shorter than the transition shortens the
 * transition (to half the time, one decimal) instead of being refused, as the desktop picker does.
 */
export function changed(core, settings, patch) {
  const next = { ...settings, ...patch, title: { ...settings.title, ...(patch.title || {}) } };
  if (next.transition_seconds >= next.seconds) next.transition_seconds = Math.round((next.seconds / 2) * 10) / 10;
  return core.validateSettings(next);
}

/** The album's saved settings, validated; anything unusable gives the album's defaults (logged, never thrown). */
export function settingsFrom(core, saved, project) {
  if (saved && typeof saved === 'object') {
    try {
      return core.validateSettings(saved);
    } catch (err) {
      console.warn('[albumist] saved slideshow settings ignored', err && err.message);
    }
  }
  return core.defaultSettings(project);
}

/** How many photos the film shows and how long it runs, for the summary line. */
export function filmFacts(core, tl) {
  return { photos: tl.clips.length, seconds: core.frameCount(tl) / tl.fps };
}

// ---------------------------------------------------------------- the screen

function section(box, title, hint = '') {
  const s = el('section', 'pick-sec');
  add(s, el('h2', 'pick-sec-title', title), hint ? el('p', 'pick-sec-hint', hint) : null);
  box.append(s);
  return s;
}

function segmented(options, current, onPick, label) {
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'group');
  if (label) seg.setAttribute('aria-label', label);
  for (const [value, text] of options) {
    const on = value === current;
    const b = button(text, { kind: 'seg-btn' + (on ? ' on' : '') });
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.addEventListener('click', () => { if (!on) onPick(value); });
    seg.append(b);
  }
  return seg;
}

function selectField(options, current, onPick, label) {
  const select = el('select', 'input select');
  select.setAttribute('aria-label', label);
  for (const [value, text] of options) {
    const o = el('option', '', text);
    o.value = String(value);
    if (value === current) o.selected = true;
    select.append(o);
  }
  select.addEventListener('change', () => {
    const hit = options.find(([v]) => String(v) === select.value);
    if (hit) onPick(hit[0]);
  });
  return add(el('div', 'select-wrap'), select);
}

function chips(values, current, onPick, label) {
  const row = el('div', 'chips');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', label);
  const list = values.includes(current) ? values : [...values, current].sort((a, b) => a - b);
  for (const v of list) {
    const on = v === current;
    const b = button(t('video.sec_value', { n: nf(v) }), { kind: 'chip' + (on ? ' on' : '') });
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.addEventListener('click', () => { if (!on) onPick(v); });
    row.append(b);
  }
  return row;
}

function errorMessage(err) {
  const code = err && err.code;
  if (code && ['no_encoder', 'no_photos', 'encode_failed', 'no_canvas'].includes(code)) return t('video.err.' + code);
  if (err && (err.name === 'QuotaExceededError' || err.name === 'NotReadableError')) return t('video.err.no_canvas');
  return errorText(err);
}

/** Mounts the film screen; returns the teardown (which stops an export in progress). */
export async function mount(root, ctx) {
  const id = ctx.params.id;
  const albumHash = `#/album/${id}`;
  const backToAlbum = () => ctx.goBack(albumHash);
  root.append(appBar({ title: t('video.title'), back: backToAlbum }), loadingBlock());

  const [, core, video, store, db, pictures, save] = await Promise.all([
    ensureFormats(), import('../core/slideshow-core.js'), import('../export/video.js'), import('../store/project.js'),
    import('../store/db.js'), import('../store/photos.js'), import('../export/save.js'),
  ]);
  const project = await need(store, 'loadProject', 'store/project.js')(id);
  if (!ctx.alive()) return undefined;

  let disposed = false;
  let painter = null;
  let abort = null;
  const cleanups = [];
  const teardown = () => {
    disposed = true;
    if (abort) abort.abort();
    if (painter) painter.close();
    painter = null;
    for (const fn of cleanups.splice(0)) fn();
  };

  function show(...kids) {
    root.textContent = '';
    root.append(...kids);
  }

  if (!project) {
    show(appBar({ title: t('video.title'), back: backToAlbum }), add(el('main', 'content'), stateBlock({
      iconName: 'alert', tone: 'error', title: t('video.not_found'), text: t('video.not_found_text'),
      actions: [{ label: t('video.home'), kind: 'primary', fn: () => ctx.go('#/', { replace: true }) }],
    })));
    return teardown;
  }

  const sub = project.name || '';
  const support = await video.videoSupport({ fps: 30 });
  if (!ctx.alive()) return undefined;
  if (!support.ok) {
    show(appBar({ title: t('video.title'), sub, back: backToAlbum }), add(el('main', 'content'), stateBlock({
      iconName: 'info', title: t('video.unsupported_title'), text: t('video.unsupported_text'),
      actions: [{ label: t('video.back_album'), kind: 'primary', fn: backToAlbum }],
    })));
    return teardown;
  }

  const photos = core.photosIndex(project.photos);
  const getSource = async (photoId) => {
    const p = photos.get(photoId);
    if (p && p.undecodable) return null; // this phone cannot open it: a placeholder frame, as on the desktop
    return pictures.readMaster(project, photoId);
  };
  const settingsKey = SETTINGS_KEY_PREFIX + project.id;
  let saved = null;
  try {
    saved = await db.getSetting(settingsKey, null);
  } catch (err) {
    console.warn('[albumist] slideshow settings unreadable', err);
  }
  let settings = settingsFrom(core, saved || project.slideshow || null, project);
  const resolution = pickResolution(settings.resolution, support.options);
  if (resolution !== settings.resolution) settings = changed(core, settings, { resolution });
  if (!ctx.alive()) return undefined;

  let tl = null;
  let previewT = 0;

  let why = {};                        // photos without a picture now (store/photos.js)
  /** Check them again. True when one went missing since the last time. */
  async function checkMissing() {
    const before = why;
    try {
      ({ why } = await pictures.checkPhotos(project));
    } catch (err) {
      console.warn('[albumist] stored photos not checked', err);
    }
    return Object.keys(why).some((pid) => !before[pid]);
  }
  await checkMissing();
  if (!ctx.alive()) return undefined;
  let settingsShown = false;
  /** The app is back on the screen (the settings, Google Photos), or the user asks again. */
  async function refresh() {
    if (!settingsShown) return;
    const before = JSON.stringify(why);
    await checkMissing();
    if (!disposed && settingsShown && JSON.stringify(why) !== before) drawSettings();
  }
  cleanups.push(onAccess(refresh));

  function persist() {
    db.setSetting(settingsKey, settings).catch((err) => {
      console.error('[albumist] slideshow settings not saved', err);
      toast(errorText(err), 'error');
    });
  }

  function rebuild() {
    tl = core.timeline(project, photos, settings, project.lang_names || getLang());
    if (painter) painter.close();
    painter = null;
  }

  // ---- the settings screen

  function drawSettings() {
    settingsShown = true;
    rebuild();
    const main = el('main', 'content');
    if (!tl.clips.length) {
      show(appBar({ title: t('video.title'), sub, back: backToAlbum }), add(main, stateBlock({
        iconName: 'image', title: t('video.empty_title'), text: t('video.empty_text'),
        actions: [{ label: t('video.back_album'), kind: 'primary', fn: backToAlbum }],
      })));
      return;
    }

    main.append(...missingBanners(why, tl.clips.map((c) => c.photo), project.photos, {
      pickAgain: () => ctx.go(albumHash + '/add'), retry: refresh,
    }));

    // preview: one still frame at the scrub bar's time, drawn small
    const fig = el('figure', 'video-preview');
    fig.style.margin = '0 0 8px';
    const canvas = el('canvas');
    const cssW = Math.min(PREVIEW_MAX_W, Math.max(240, (root.clientWidth || 360) - 32));
    const pw = Math.min(tl.width, Math.round(cssW * Math.min(2, globalThis.devicePixelRatio || 1)));
    canvas.width = pw;
    canvas.height = Math.max(16, Math.round((pw * tl.height) / tl.width));
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', t('video.preview'));
    Object.assign(canvas.style, {
      display: 'block', width: '100%', height: 'auto', borderRadius: '12px', background: '#000',
      aspectRatio: `${tl.width} / ${tl.height}`, maxHeight: '60vh', objectFit: 'contain',
    });
    const scrub = el('input');
    scrub.type = 'range';
    scrub.min = '0';
    scrub.max = String(tl.duration);
    scrub.step = String(1 / tl.fps);
    const firstClip = tl.clips[0];
    previewT = Math.min(previewT || (firstClip.start + firstClip.end) / 2, Math.max(0, tl.duration - 1e-3));
    scrub.value = String(previewT);
    scrub.setAttribute('aria-label', t('video.scrub'));
    Object.assign(scrub.style, { width: '100%', minHeight: '44px', accentColor: 'var(--accent)' });
    const clock = el('p', 'pick-sec-hint', `${clockText(previewT)} / ${clockText(tl.duration)}`);
    add(fig, canvas, scrub, clock);
    main.append(fig);

    painter = new video.FramePainter(tl, { getSource, width: canvas.width });
    const g = canvas.getContext('2d', { alpha: false });
    // one at a time, then the newest place of the bar: a photo of the Gallery is read from the phone at each stop
    let drawing = false, again = false;
    const drawPreview = async () => {
      again = drawing;
      if (drawing) return;
      drawing = true;
      const p = painter;
      try {
        do {
          again = false;
          const at = previewT;
          await p.prepare(at);
          if (disposed || p !== painter) return;
          p.paint(g, at);
          p.retain(at);
        } while (again);
      } catch (err) {
        console.error('[albumist] slideshow preview failed', err);
      } finally {
        drawing = false;
      }
    };
    let frameReq = 0;
    scrub.addEventListener('input', () => {
      previewT = Number(scrub.value);
      clock.textContent = `${clockText(previewT)} / ${clockText(tl.duration)}`;
      if (!frameReq) frameReq = requestAnimationFrame(() => { frameReq = 0; drawPreview(); });
    });
    cleanups.push(() => cancelAnimationFrame(frameReq));
    drawPreview();

    const set = (patch) => {
      settings = changed(core, settings, patch);
      persist();
      drawSettings();
    };

    // look
    const look = section(main, t('video.sec_look'));
    const resLabel = (o) => `${t('video.res_' + o.key)} · ${o.width}×${o.height}`;
    add(look,
      el('p', 'field-label', t('video.resolution')),
      selectField(support.options.map((o) => [o.key, resLabel(o)]), settings.resolution, (v) => set({ resolution: v }), t('video.resolution')),
      el('p', 'field-label', t('video.motion')),
      segmented([['kenburns', t('video.motion_on')], ['none', t('video.motion_off')]], settings.motion, (v) => set({ motion: v }), t('video.motion')),
      el('p', 'field-label', t('video.fit')),
      selectField(['fill', 'fit_blur', 'fit_black'].map((f) => [f, t('video.fit_' + f)]), settings.fit, (v) => set({ fit: v }), t('video.fit')));

    // timing
    const timing = section(main, t('video.sec_timing'));
    add(timing,
      el('p', 'field-label', t('video.seconds')),
      chips(SECONDS_CHOICES, settings.seconds, (v) => set({ seconds: v }), t('video.seconds')),
      el('p', 'field-label', t('video.transition')),
      selectField(['crossfade', 'fade_black', 'slide', 'zoom', 'none'].map((x) => [x, t('video.tr_' + x)]), settings.transition,
        (v) => set({ transition: v }), t('video.transition')),
      el('p', 'field-label', t('video.order')),
      segmented([['album', t('video.order_album')], ['date', t('video.order_date')]], settings.order, (v) => set({ order: v }), t('video.order')));

    // text
    const text = section(main, t('video.sec_text'));
    add(text,
      el('p', 'field-label', t('video.title_show')),
      segmented([[true, t('video.yes')], [false, t('video.no')]], settings.title.show, (v) => set({ title: { show: v } }), t('video.title_show')));
    if (settings.title.show) {
      const input = el('input', 'input');
      input.type = 'text';
      input.maxLength = 120;
      input.value = settings.title.text;
      input.placeholder = core.cleanText(String(project.name || ''));
      input.setAttribute('aria-label', t('video.title_text'));
      input.addEventListener('change', () => {
        try {
          set({ title: { text: input.value } });
        } catch (err) { // too long after cleaning: keep the old text
          console.warn('[albumist] slideshow title refused', err && err.message);
          input.value = settings.title.text;
        }
      });
      add(text, add(el('label', 'field'), el('span', 'field-label', t('video.title_text')), input));
    }
    add(text,
      el('p', 'field-label', t('video.captions')),
      selectField(['none', 'date', 'date_folder'].map((c) => [c, t('video.cap_' + c)]), settings.captions, (v) => set({ captions: v }), t('video.captions')));

    // file
    const file = section(main, t('video.sec_file'));
    add(file,
      el('p', 'field-label', t('video.fps')),
      selectField([24, 25, 30, 60].map((f) => [f, f === 25 ? t('video.fps_25') : String(f)]), settings.fps,
        (v) => set({ fps: v }), t('video.fps')),
      el('p', 'pick-sec-hint', t('video.fps_hint')));
    main.append(add(el('p', 'privacy-note'), el('span', '', t('video.keep_open'))));

    const facts = filmFacts(core, tl);
    const summary = el('p', 'bottombar-summary', t('video.summary', {
      photos: t('video.n_photos', { n: facts.photos }), length: clockText(facts.seconds),
      size: sizeText(video.estimateBytes(tl.width, tl.height, tl.fps, facts.seconds)),
    }));
    const make = button(t('video.make'), { kind: 'primary', cls: 'wide big', onClick: () => start() });
    make.disabled = tl.clips.every((c) => why[c.photo]);
    show(appBar({ title: t('video.title'), sub, back: backToAlbum }), main, bottomBar(summary, make));
  }

  // ---- the export

  /** Photos deleted since the settings were drawn: say so before minutes of work, not after. */
  async function start() {
    if (await checkMissing()) {
      if (!disposed) drawSettings();
    } else if (!disposed && settingsShown) {
      runExport();
    }
  }

  async function runExport() {
    settingsShown = false;
    if (painter) painter.close(); // the preview's photos are not needed while the film is made
    painter = null;
    const film = tl;
    const main = el('main', 'content');
    const box = el('section', 'state');
    const bar = progressBar(0, t('video.exporting'));
    bar.style.width = '100%';
    const frames = el('p', 'state-text', t('video.frames', { done: nf(0), total: nf(core.frameCount(film)) }));
    const eta = el('p', 'state-text subtle', t('video.eta_calc'));
    const ac = new AbortController();
    abort = ac;
    const stop = button(t('video.cancel'), { kind: 'secondary', onClick: () => ac.abort() });
    add(box, el('h1', 'state-title', t('video.exporting')), bar, frames, eta, el('p', 'state-text subtle', t('video.keep_open')),
      add(el('div', 'state-actions'), stop));
    show(appBar({ title: t('video.title'), sub }), add(main, box));

    const started = Date.now();
    let last = 0;
    let lock = null;
    try {
      lock = await save.acquireWakeLock();
      const result = await video.exportVideo(film, {
        getSource,
        signal: ac.signal,
        onProgress: (done, total) => {
          const now = Date.now();
          if (done !== total && now - last < PROGRESS_EVERY_MS) return;
          last = now;
          setProgress(bar, total ? done / total : 0);
          frames.textContent = t('video.frames', { done: nf(done), total: nf(total) });
          const left = etaSeconds(done, total, now - started);
          eta.textContent = left === null ? t('video.eta_calc') : t('video.eta', { t: etaText(left) });
        },
      });
      if (!disposed) drawDone(result);
    } catch (err) {
      if (disposed) return;
      if (err && err.name === 'AbortError') {
        toast(t('video.cancelled'));
        drawSettings();
        return;
      }
      console.error('[albumist] slideshow export failed', err);
      drawError(err);
    } finally {
      abort = null;
      if (lock) {
        try {
          await lock.release();
        } catch (err) {
          console.warn('[albumist] wake lock not released', err && err.message);
        }
      }
    }
  }

  function drawDone(result) {
    const name = video.videoFileName(project.name);
    const file = { name, blob: result.blob };
    const canShare = save.canShareFiles([file]);
    const doSave = async () => {
      try {
        const how = await save.saveBlob(result.blob, name);
        if (how === 'native') toast(t('video.saved'));
      } catch (err) {
        console.error('[albumist] film not saved', err);
        toast(errorText(err), 'error');
      }
    };
    const doShare = async () => {
      try {
        await save.shareFiles([file], { title: name });
      } catch (err) {
        console.error('[albumist] film not shared', err);
        toast(errorText(err), 'error');
      }
    };
    const actions = canShare
      ? [{ label: t('video.share'), kind: 'primary', iconName: 'share', fn: doShare }, { label: t('video.save'), kind: 'secondary', fn: doSave }]
      : [{ label: t('video.save'), kind: 'primary', fn: doSave }];
    actions.push({ label: t('video.again'), kind: 'ghost', fn: () => drawSettings() });
    const block = stateBlock({
      iconName: 'check', tone: 'ok', title: t('video.done_title'),
      text: t('video.done_text', { length: clockText(result.seconds), size: sizeText(result.size) }), actions,
    });
    if (result.missing.length) {
      const note = el('p', 'state-text warn', t('video.missing', { n: result.missing.length }));
      block.insertBefore(note, block.querySelector('.state-actions'));
    }
    show(appBar({ title: t('video.title'), sub, back: backToAlbum }), add(el('main', 'content'), block));
  }

  function drawError(err) {
    show(appBar({ title: t('video.title'), sub, back: backToAlbum }), add(el('main', 'content'), stateBlock({
      iconName: 'alert', tone: 'error', title: t('video.error_title'), text: errorMessage(err),
      actions: [
        { label: t('common.retry'), kind: 'primary', iconName: 'refresh', fn: () => runExport() },
        { label: t('common.back'), kind: 'secondary', fn: () => drawSettings() },
      ],
    })));
  }

  drawSettings();
  return teardown;
}
