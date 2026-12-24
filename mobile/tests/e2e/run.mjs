// End-to-end walk of the phone app in a private headless Chrome with phone emulation (390 x 844, DPR 3, touch,
// Android user agent), against a local stand-in for GitHub Pages that serves the published layout (site at
// /albumist/, app at /albumist/app/). Synthetic photos only (make_photos.py). No window, tab or system dialog opens:
// the browser is headless, files are handed to the picker inputs over CDP, the share sheet is a recording stand-in
// and downloads land in the run's own folder.
//
//   node mobile/tests/e2e/run.mjs            PYTHON (Pillow, pillow-heif, PyAV) defaults to .venv/bin/python
//                                            E2E_OUT keeps the run folder (screenshots, downloads); CHROME the browser
//
// Walk: the site offers an Android phone the APK and the browser app -> first run with nothing installed -> new album through the wizard ->
// import JPEG (EXIF, rotations, a 12 MP photo), PNG, WhatsApp name, a HEIC this browser cannot decode, a duplicate
// and a damaged file -> auto-arranged by date -> swap, rotate, exclude, undo/redo -> export ZIP (names, pixel
// sizes, dpi and album.txt checked with Python against the desktop's own render module) -> MP4 slideshow when the
// browser can encode H.264 (checked with PyAV) -> the Android app's Gallery over a fake phone library: permission, one
// tap selects a trip, one more adds it, a photo with lost copies chosen again, photos shared into the app -> server
// stopped and network off: reload, albums and photos still
// there, a new import works -> stored copies evicted: the album says so and picking the same photos restores them.
// Prints a JSON report; exit code 1 when a check fails.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { pagesServer } from './serve.mjs';
import { bridgeScript, createFakeGallery, fakePhoto, samplePhotos } from '../fakes/gallery.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const PY = process.env.PYTHON || join(REPO, '.venv', 'bin', 'python');
const OUT = process.env.E2E_OUT ? resolve(process.env.E2E_OUT) : mkdtempSync(join(tmpdir(), 'albumist-e2e-'));
const PHOTOS = join(OUT, 'photos');
const SHOTS = join(OUT, 'shots');
const DL = join(OUT, 'downloads');
for (const d of [PHOTOS, SHOTS, DL]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const PRESET = 'photobook-21x21-4';

const manifest = JSON.parse(execFileSync(PY, ['-I', join(HERE, 'make_photos.py'), PHOTOS]).toString());
const byName = Object.fromEntries(manifest.map((m) => [m.name, m]));
const files = readdirSync(PHOTOS).sort().map((f) => join(PHOTOS, f));

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail: typeof detail === 'string' ? detail.slice(0, 400) : JSON.stringify(detail).slice(0, 400) });
};
const py = (code, ...args) => JSON.parse(execFileSync(PY, ['-I', '-c', code, ...args], { maxBuffer: 64 << 20 }).toString());

// the phone's own photos, as the Android app sees them (section 7); no permission yet
const phone = createFakeGallery({ photos: samplePhotos(), access: 'denied' });
const pages = pagesServer(REPO, { gallery: phone });
await pages.start();
const APP = `${pages.origin}/albumist/app/`;
const cdp = await launch(OUT);
const consoleMsgs = [];
const requests = [];
const watchdog = setTimeout(() => {
  console.log(JSON.stringify({ total: results.length, failed: -1, error: 'watchdog: the walk took over 10 minutes', results }, null, 1));
  cdp.close().finally(() => pages.stop()).finally(() => process.exit(3));
}, 600000);

try {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  cdp.on('Runtime.consoleAPICalled', (p) => consoleMsgs.push(p.type + ': ' + p.args.map((a) => a.value ?? a.description ?? '').join(' ')));
  cdp.on('Runtime.exceptionThrown', (p) => consoleMsgs.push('EXCEPTION: ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text)));
  cdp.on('Log.entryAdded', (p) => consoleMsgs.push('log/' + p.entry.level + ': ' + p.entry.text + ' ' + (p.entry.url || '')));
  cdp.on('Network.requestWillBeSent', (p) => requests.push(p.request.url));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Network.setUserAgentOverride', { userAgent: UA, platform: 'Android' });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL, eventsEnabled: true });
  // CSP watch on every page, and a share sheet stand-in that records what it was given (no system UI may open)
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__csp=[];document.addEventListener('securitypolicyviolation',e=>window.__csp.push(location.pathname+' '+e.violatedDirective+' '+e.blockedURI));
      window.__shared=[];
      Object.defineProperty(navigator,'canShare',{configurable:true,value:(d)=>!!(d&&d.files&&d.files.length)});
      Object.defineProperty(navigator,'share',{configurable:true,value:async(d)=>{window.__shared.push(d.files.map(f=>f.name+'|'+f.size));}});`,
  });
  const cspSeen = [];
  const collectCsp = async () => { try { cspSeen.push(...(await cdp.eval('window.__csp || []'))); } catch { /* navigating */ } };

  const nav = async (url) => { await collectCsp(); await cdp.send('Page.navigate', { url }); await sleep(500); };
  const text = (sel) => cdp.eval(`(document.querySelector(${JSON.stringify(sel)})||{}).textContent||''`);
  const count = (sel) => cdp.eval(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
  const shot = (n) => cdp.shot(join(SHOTS, n + '.png'));
  async function tapAt(p) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: p.x, y: p.y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(300);
  }
  async function tap(sel, idx = 0) {
    const p = await cdp.eval(`(() => { const e = document.querySelectorAll(${JSON.stringify(sel)})[${idx}]; if (!e) return null;
      e.scrollIntoView({block:'center', inline:'center', behavior:'instant'}); const b = e.getBoundingClientRect(); return {x: b.left + b.width/2, y: b.top + b.height/2}; })()`);
    if (!p) throw new Error('nothing to tap: ' + sel);
    await sleep(120);
    await tapAt(await cdp.eval(`(() => { const b = document.querySelectorAll(${JSON.stringify(sel)})[${idx}].getBoundingClientRect(); return {x: b.left + b.width/2, y: b.top + b.height/2}; })()`));
  }
  async function tapText(label, sel = 'button') {
    const idx = await cdp.eval(`[...document.querySelectorAll(${JSON.stringify(sel)})].findIndex(x=>x.offsetParent!==null&&x.textContent.includes(${JSON.stringify(label)}))`);
    if (idx < 0) throw new Error('no button: ' + label);
    await tap(sel, idx);
  }
  const idle = async () => { await cdp.waitFor("!document.querySelector('.ed.busy')", 10000); await sleep(200); };
  async function pick(selector, paths) {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error('no file input ' + selector);
    await cdp.send('DOM.setFileInputFiles', { nodeId, files: paths });
  }
  let PID = null;
  const proj = (id = PID) => cdp.eval(`(async () => (await import('./store/project.js')).loadProject(${JSON.stringify(id)}))()`);
  const cellIds = (p, pg, s) => { const c = p.pages[pg].slots[s]; return c ? c.photos.join('+') : null; };
  const photoNamed = (p, name) => Object.values(p.photos).find((x) => x.name === name);
  const waitDownload = async (ext, before) => {
    for (let k = 0; k < 120; k++) {
      const got = readdirSync(DL).filter((f) => f.endsWith(ext) && !before.includes(f));
      if (got.length) { await sleep(300); return got; }
      await sleep(250);
    }
    return [];
  };

  // ---------------------------------------------------------------- 1. the site sends a phone to the app
  await nav(`${pages.origin}/albumist/`);
  await cdp.waitFor("document.querySelector('a[data-role=\"open-app\"]:not([hidden])')", 8000).catch(() => {});
  const cta = await cdp.eval(`(() => { const a = document.querySelector('a[data-role="open-app"]'); return a && !a.hidden ? {href: a.href, text: a.textContent.trim()} : null; })()`);
  check('site: an Android phone gets the APK first', cta && cta.href.endsWith('/Albumist-android.apk'), JSON.stringify(cta));
  await shot('01-site-phone');
  await tap('.platforms-list a[href="app/"]');                      // the browser app, one tap away
  await cdp.waitFor(`location.href.startsWith(${JSON.stringify(APP)}) && document.querySelector('.view-home')`, 10000);
  check('first run: the app opens from the site with nothing installed', true);
  const welcome = await text('.view-home');
  check('first run: welcome screen, no albums yet', /Fă primul album/.test(welcome), welcome.slice(0, 120));
  await cdp.waitFor('navigator.serviceWorker && navigator.serviceWorker.controller', 15000)
    .then(() => check('offline copy: the service worker controls the page after the first visit', true))
    .catch(() => check('offline copy: the service worker controls the page after the first visit', false));
  const cached = await cdp.eval(`caches.keys()`);
  check('offline copy: the cache of this build only', JSON.stringify(cached) === '["albumist-app-e2e1"]', JSON.stringify(cached));
  await shot('02-first-run');

  // ---------------------------------------------------------------- 2. a new album through the wizard
  await tapText('Fă primul album');
  await cdp.waitFor("document.querySelector('.view-new input')", 6000);
  await tap('.view-new input');
  await cdp.send('Input.insertText', { text: 'Vacanța la mare 2024' });
  await sleep(150);
  await tap('.bottombar .btn.primary');
  await cdp.waitFor("location.hash === '#/new/format' && document.querySelector('[data-key^=\"group-\"]')", 10000);
  const group = await cdp.eval(`fetch('data/formats.json').then(r => r.json()).then(d => d.preset_groups[${JSON.stringify(PRESET)}])`);
  if (await count('[data-key="mode-preset"]:not(.on)')) await tap('[data-key="mode-preset"]');
  await tap(`[data-key="group-${group}"]`);
  await tap(`[data-key="preset-${PRESET}"]`);
  await sleep(300);
  await shot('03-wizard-format');
  await tap('.bottombar .btn.primary');
  await cdp.waitFor("/^#\\/album\\/[0-9a-f]{12}\\/add$/.test(location.hash) && document.querySelector('.entries input')", 10000);
  PID = await cdp.eval(`location.hash.split('/')[2]`);
  let p = await proj();
  check('wizard: album created with the chosen preset', p && p.name === 'Vacanța la mare 2024' && p.format.kind === 'photobook' && p.format.slots.length === 4,
    p && `${p.name} ${p.format.kind} ${p.format.slots.length} slots, ${p.format.sides} sides`);

  // ---------------------------------------------------------------- 3. import
  await pick('.entries input[accept="image/*"]', files);
  await cdp.waitFor("document.querySelector('.state') && !document.querySelector('.import')", 90000);
  await shot('04-import-done');
  const title = await text('.state-title');
  const lines = await text('.result-lines');
  const decodable = manifest.filter((m) => (m.kind === 'jpeg' || m.kind === 'png') && !m.duplicate_of).length;
  check('import: title counts the photos added', title.includes(String(decodable)), `${title} | want ${decodable}`);
  check('import: the duplicate and the HEIC are reported', /era deja în album/.test(lines) && /nu se poate deschide/i.test(lines), lines);
  check('import: the damaged file is reported too', /deteriorat|nu am putut citi|stricat|damaged|nu e o poză/i.test(lines), lines);
  p = await proj();
  const names = Object.values(p.photos).map((x) => x.name);
  check('import: the damaged file is not in the album', !names.includes('IMG_20240719_080000.jpg'));
  const twins = [photoNamed(p, 'IMG_20240701_091500.jpg'), photoNamed(p, 'IMG_20240701_091500 (1).jpg')];
  const dup = twins.find((x) => x && x.dup_of);
  const kept = twins.find((x) => x && !x.dup_of);
  check('import: one of two identical files is marked a duplicate of the other (as on the desktop)', dup && kept && dup.dup_of === kept.id,
    JSON.stringify(twins.map((x) => x && [x.name, x.dup_of])));
  const heic = photoNamed(p, 'IMG_20240718_120000.heic');
  check('import: the HEIC stays as a placeholder, dated from its EXIF', heic && heic.undecodable && String(heic.taken).startsWith('2024-07-18T12:00'), JSON.stringify(heic));
  const dated = [];
  for (const m of manifest.filter((x) => x.taken || x.taken_day)) {
    const ph = photoNamed(p, m.name);
    const ok = ph && (m.taken ? String(ph.taken).startsWith(m.taken) : String(ph.taken).startsWith(m.taken_day)) && (!m.source || ph.date_source === m.source);
    if (!ok) dated.push(`${m.name}: ${ph && ph.taken} ${ph && ph.date_source}`);
  }
  check('dates: EXIF, then the file name (WhatsApp, screenshot), as on the desktop', dated.length === 0, dated.join('; '));
  const undated = photoNamed(p, 'harta drumului.png');
  check('dates: a name without a date falls back to the file time, marked uncertain', undated && undated.date_source === 'file', JSON.stringify(undated));
  const sizes = [];
  for (const m of manifest.filter((x) => x.upright)) {
    const ph = photoNamed(p, m.name);
    if (!ph || ph.w !== m.upright[0] || ph.h !== m.upright[1]) sizes.push(`${m.name}: ${ph && ph.w}x${ph && ph.h} want ${m.upright.join('x')}`);
  }
  check('sizes: every photo upright (EXIF rotation applied), the 12 MP one at 3000 px', sizes.length === 0, sizes.join('; '));
  // the stored copies (these photos were picked, so there are some): decoded as the export will, the white corner mark must sit top-left (upright)
  const upright = await cdp.eval(`(async () => {
    const op = await import('./store/opfs.js'); const st = await import('./store/project.js');
    const p = await st.loadProject(${JSON.stringify(PID)}); const out = [];
    for (const n of ${JSON.stringify(manifest.filter((m) => m.orientation && m.orientation !== 1).map((m) => m.name))}) {
      const ph = Object.values(p.photos).find((x) => x.name === n); const blob = await op.readMaster(p.id, ph.id);
      const bm = await createImageBitmap(blob); const c = new OffscreenCanvas(bm.width, bm.height); const g = c.getContext('2d'); g.drawImage(bm, 0, 0);
      const px = (x, y) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)];
      const tl = px(Math.round(bm.width * 0.05), Math.round(bm.height * 0.03)), br = px(Math.round(bm.width * 0.95), Math.round(bm.height * 0.03));
      out.push({ n, w: bm.width, h: bm.height, white: tl.every((v) => v > 235), other: !br.every((v) => v > 235) }); bm.close(); }
    return out; })()`);
  check('stored copies: rotated photos decode upright (mark top-left)', upright.every((u) => u.white && u.other), JSON.stringify(upright));
  const big = upright.find((u) => u.n === 'IMG_20240712_190000.jpg');
  check('stored copies: the 12 MP photo is kept at a 3000 px long edge', big && big.w === 2250 && big.h === 3000, JSON.stringify(big));

  // ---------------------------------------------------------------- 4. arranged by date, then edited
  await tapText('Deschide albumul');
  await cdp.waitFor("document.querySelector('.ed-side')", 10000);
  await sleep(600);
  p = await proj();
  const placed = p.pages.flatMap((pg) => pg.slots).filter(Boolean).flatMap((c) => c.photos);
  const own = Object.values(p.photos).filter((x) => !x.dup_of);
  check('arrange: every photo placed once, the duplicate left out', placed.length === own.length && !p.unplaced.length && !placed.includes(dup && dup.id),
    `${placed.length} placed of ${own.length}, unplaced ${p.unplaced.length}`);
  const takenOrder = placed.map((id) => p.photos[id].taken || '');
  const sortedOrder = [...takenOrder].sort();
  check('arrange: pages follow the dates', JSON.stringify(takenOrder) === JSON.stringify(sortedOrder), takenOrder.slice(0, 6).join(' '));
  check('editor: one side drawn per format side', (await count('.ed-side')) === p.format.sides, `${await count('.ed-side')} / ${p.format.sides}`);
  await shot('05-editor');
  const slot = (pg, s) => `.ed-slot[data-page="${pg}"][data-slot="${s}"]`;
  const a0 = cellIds(p, 0, 0), b0 = cellIds(p, 0, 1);
  await tap(slot(0, 0));
  await tap(slot(0, 1));
  await idle();
  p = await proj();
  check('edit: tap two photos to swap them', cellIds(p, 0, 0) === b0 && cellIds(p, 0, 1) === a0);
  await tap(slot(0, 2));
  await tapText('Rotește', '.dock-tool');
  await idle();
  p = await proj();
  check('edit: rotate', p.pages[0].slots[2].rot === 90, String(p.pages[0].slots[2].rot));
  await tapText('Exclude', '.dock-tool');
  await idle();
  p = await proj();
  const excluded = p.excluded.slice();
  check('edit: exclude', excluded.length === 1 && p.pages[0].slots[2] === null, JSON.stringify(excluded));
  await tap('.appbar .btn.icon[aria-label="Anulează"]');
  await idle();
  p = await proj();
  check('edit: undo brings the photo back', !p.excluded.length && p.pages[0].slots[2] && p.pages[0].slots[2].rot === 90);
  await tap('.appbar .btn.icon[aria-label="Refă"]');
  await idle();
  await tap('.appbar .btn.icon[aria-label="Anulează"]');
  await idle();
  p = await proj();
  check('edit: redo then undo again', !p.excluded.length);
  if (await count('.ed-dock .dock-sel-row .btn.icon')) await tap('.ed-dock .dock-sel-row .btn.icon');
  await shot('06-edited');

  // ---------------------------------------------------------------- 5. export ZIP, checked against the desktop
  await nav(APP + '#/album/' + PID + '/export');
  await cdp.waitFor("document.querySelector('.xp-card')", 8000);
  check('export: ZIP is the default on Android', await cdp.eval("document.querySelector('.xp-mode.on').dataset.mode === 'zip'"));
  await shot('07-export-setup');
  const beforeZip = readdirSync(DL);
  await tap('.bottombar .btn.primary');
  await cdp.waitFor("document.querySelector('.xp-out')", 180000);
  await shot('08-export-done');
  const zips = await waitDownload('.zip', beforeZip);
  check('export: one ZIP saved', zips.length === 1, readdirSync(DL).join(','));
  p = await proj();
  if (zips.length) {
    const projFile = join(OUT, 'project.json');
    writeFileSync(projFile, JSON.stringify(p));
    const z = py(`import io, json, sys, zipfile
sys.path.insert(0, ${JSON.stringify(join(REPO, 'app'))})
from PIL import Image, ImageStat
from albumist import render
p = json.load(open(sys.argv[2], encoding='utf-8')); fmt = p['format']
(cw, ch), rects = render._photobook_rects(fmt, int(fmt.get('dpi') or 300), float(fmt.get('bleed_mm') or 0))
want = []
for i, pg in enumerate(p['pages']):
    ids = [x for c in pg['slots'] if c for x in c['photos'] if not p['photos'][x].get('undecodable')]
    if ids: want.append(render.page_file_name('ro', i + 1))
z = zipfile.ZipFile(sys.argv[1]); bad = z.testzip(); names = z.namelist(); out = {'bad': bad, 'names': names, 'want': want, 'canvas': [cw, ch], 'wrong': [], 'blank': []}
for n in names:
    if not n.endswith('.jpg'): continue
    im = Image.open(io.BytesIO(z.read(n)))
    if list(im.size) != [cw, ch] or round((im.info.get('dpi') or (0, 0))[0]) != 300: out['wrong'].append([n, im.size, im.info.get('dpi')])
    if max(ImageStat.Stat(im.convert('L')).stddev) < 8: out['blank'].append(n)
out['album_txt'] = z.read('album.txt').decode('utf-8') if 'album.txt' in names else None
print(json.dumps(out))`, join(DL, zips[0]), projFile);
    const jpgs = z.names.filter((n) => n.endsWith('.jpg'));
    check('ZIP: CRCs good', z.bad === null, String(z.bad));
    check('ZIP: one JPEG per page with photos, desktop file names', JSON.stringify(jpgs) === JSON.stringify(z.want), `${jpgs.join(',')} | want ${z.want.join(',')}`);
    check('ZIP: every page at the desktop pixel size and 300 dpi', z.wrong.length === 0 && jpgs.length > 0, `${z.canvas.join('x')} ${JSON.stringify(z.wrong)}`);
    check('ZIP: no blank pages', z.blank.length === 0, z.blank.join(','));
    check('ZIP: album.txt lists the album and the HEIC left out', z.album_txt && z.album_txt.includes('Vacanța la mare 2024') && z.album_txt.includes('IMG_20240718_120000.heic'), (z.album_txt || '').slice(0, 300));
  }
  const reports = await text('.xp-reports');
  check('export report: the HEIC left out with a hint', /lăsat|nu se deschide/.test(reports), reports);

  // ---------------------------------------------------------------- 6. MP4 slideshow, when this browser encodes H.264
  await nav(APP + '#/album/' + PID + '/video');
  await cdp.waitFor("document.querySelector('.view-video') || document.querySelector('.state')", 10000);
  const support = await cdp.eval(`import('./export/video.js').then((v) => v.videoSupport()).then((s) => JSON.parse(JSON.stringify(s)))`);
  check('video: support probed (WebCodecs H.264)', support && typeof support === 'object', JSON.stringify(support));
  if (support && support.ok) {
    await cdp.waitFor("document.querySelector('.bottombar .btn.primary')", 10000);
    await shot('09-video-settings');
    await tap('.bottombar .btn.primary');
    await cdp.waitFor("document.querySelector('.state .state-actions') && /gata|Gata|Filmul/.test(document.querySelector('.state').textContent) && !/Oprește/.test(document.querySelector('.state').textContent)", 300000);
    await shot('10-video-done');
    const beforeMp4 = readdirSync(DL);
    await tapText('Salvează', '.state-actions button');
    const mp4s = await waitDownload('.mp4', beforeMp4);
    check('video: one MP4 saved', mp4s.length === 1, readdirSync(DL).join(','));
    if (mp4s.length) {
      const v = py(`import json, struct, sys, av
data = open(sys.argv[1], 'rb').read(); pos, boxes = 0, []
while pos + 8 <= len(data):
    size, typ = struct.unpack('>I4s', data[pos:pos + 8])
    if size == 1: size = struct.unpack('>Q', data[pos + 8:pos + 16])[0]
    if size < 8: break
    boxes.append(typ.decode('latin-1')); pos += size
with av.open(sys.argv[1]) as c:
    s = c.streams.video[0]; n = sum(1 for _ in c.decode(s))
    print(json.dumps({'codec': s.codec_context.name, 'w': s.codec_context.width, 'h': s.codec_context.height, 'frames': n, 'boxes': boxes, 'audio': len(c.streams.audio)}))`, join(DL, mp4s[0]));
      check('MP4: H.264, no audio, fast start (moov before mdat)', v.codec === 'h264' && v.audio === 0 && v.boxes.indexOf('moov') < v.boxes.indexOf('mdat'), JSON.stringify(v));
      check('MP4: a 16:9 film with frames', v.frames > 30 && Math.abs(v.w / v.h - 16 / 9) < 0.02, `${v.w}x${v.h}, ${v.frames} frames`);
    }
  } else {
    const msg = await text('.view-video, .state');
    check('video: an unsupported browser is sent to the computer app', /calculator|computer/i.test(msg), msg.slice(0, 160));
  }

  // ---------------------------------------------------------------- 7. the Android app's Gallery, over a fake library
  const bridge = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: bridgeScript() });
  const PID3 = await cdp.eval(`(async () => { const fm = await import('./core/formats.js'); const st = await import('./store/project.js');
    try { fm.data(); } catch { fm.load(await (await fetch('./data/formats.json')).json()); }
    return (await st.createProject({ name: 'Din Galerie', format: fm.withCapacity(fm.preset('prints-10x15'), 100) })).id; })()`);
  const base = '#/album/' + PID3;
  await nav(APP + '?gallery=1' + base);
  await cdp.waitFor("document.querySelector('.view-editor')", 10000);
  await cdp.eval(`import('./app.js').then((a) => a.go('${base}/add'))`);
  await cdp.waitFor("document.querySelector('.entries input')", 8000);
  check('gallery: the Android app offers it first, and has asked for nothing yet',
    (await cdp.eval(`document.querySelector('.entries li .entry').dataset.key`)) === 'gallery' && !phone.log.length, phone.log.join(' '));
  await shot('20-add-android');
  await tap('.entry[data-key="gallery"]');
  await cdp.waitFor("document.querySelector('.gal-view .state')", 8000);
  check('gallery: it explains why before Android asks', /nu are acces la internet/.test(await text('.gal-view .state')) && !phone.log.length, await text('.gal-view .state'));
  await shot('21-gallery-intro');
  await tapText('Continuă');
  const cardOf = (name) => `[...document.querySelectorAll('.gal-card, .gal-row')].find((c) => c.querySelector('.gal-name').textContent.includes(${JSON.stringify(name)}))`;
  await cdp.waitFor(`!!(${cardOf('Roma')})`, 15000);
  await shot('22-gallery-events');
  const checkAt = (name) => cdp.eval(`[...document.querySelectorAll('.gal-view [role="checkbox"]')].indexOf(${cardOf(name)}.querySelector('[role="checkbox"]'))`);
  const trip = phone.photos.filter((x) => x.place === 3);          // everything taken in Rome, the HEIC too
  await tap('.gal-view [role="checkbox"]', await checkAt('Roma'));
  const chosen = await text('.gal-bar-n');
  check('gallery: one tap selects the whole trip', chosen.startsWith(String(trip.length)), `${chosen} | want ${trip.length}`);
  await shot('23-gallery-trip-selected');
  for (const v of ['places', 'dates', 'folders', 'events']) { await tap(`.gal-tabs [data-view="${v}"]`); await sleep(150); if (v !== 'events') await shot('24-gallery-' + v); }
  check('gallery: the selection stays when the view changes', (await text('.gal-bar-n')) === chosen, await text('.gal-bar-n'));
  await sleep(700);                                                 // the choice is written half a second after the tap
  await cdp.send('Page.reload');
  await cdp.waitFor(`!!(${cardOf('Roma')}) && document.querySelector('.gal-bar-n')`, 15000);
  check('gallery: the selection survives a page Android closed', (await text('.gal-bar-n')) === chosen, await text('.gal-bar-n'));
  // the history entries from before the reload belong to a page that is gone: stepping back to one could load it again
  const step = await cdp.eval(`(async () => { const app = await import('./app.js'); const at = navigation.currentEntry.index;
    app.goUp(${JSON.stringify(base + '/add')}); await new Promise((r) => setTimeout(r, 400)); return { moved: navigation.currentEntry.index - at, hash: location.hash }; })()`);
  check('gallery: after such a restart the way back to Add replaces the screen', step.moved === 0 && step.hash === base + '/add', JSON.stringify(step));
  // in again the usual way: album, Add, Gallery; the choice is still there
  await cdp.eval(`import('./app.js').then((app) => app.go(${JSON.stringify(base)}))`);
  await cdp.waitFor("document.querySelector('.view-editor h1')", 10000);
  await cdp.eval(`import('./app.js').then((app) => app.go(${JSON.stringify(base + '/add')}))`);
  await cdp.waitFor("document.querySelector('.entry[data-key=\"gallery\"]')", 8000);
  await tap('.entry[data-key="gallery"]');
  await cdp.waitFor(`!!(${cardOf('Roma')}) && document.querySelector('.gal-bar-n')`, 15000);
  await cdp.eval(`${cardOf('Roma')}.querySelector('.gal-open').click()`);
  await cdp.waitFor("document.querySelector('.gal-grid-host img[src]')", 8000);
  await sleep(500);
  await shot('25-gallery-trip');
  await tap('.gal-bar .btn.primary');                               // "Add", from inside the trip
  await cdp.waitFor("document.querySelector('.view-add .state') && !document.querySelector('.import')", 90000);
  await shot('26-gallery-added');
  const added = await text('.view-add .state-title');
  check('gallery: one more tap adds it', added.includes(String(trip.length)) && !(await text('.view-add .result-lines')), `${added} ${await text('.view-add .result-lines')}`);
  const pg = await proj(PID3);
  const got = Object.values(pg.photos);
  // the fake HEIC has no EXIF inside, so its date is the one the phone gave
  const wrong = trip.filter((x) => {
    const e = got.find((y) => y.name === x.name);
    return !e || e.undecodable || e.date_source !== (x.type === 'image/heic' ? 'sidecar' : 'exif') || e.taken.replace('T', ' ') !== x.exif.replace(':', '-').replace(':', '-');
  });
  check('gallery: the album has exactly the trip, each photo with its own date, the HEIC as a real photo',
    got.length === trip.length && !wrong.length, `${got.length} photos; wrong: ${wrong.map((x) => x.name).join(', ')}`);
  const order = pg.pages.flatMap((x) => x.slots).filter(Boolean).flatMap((c) => c.photos).map((id) => pg.photos[id].taken);
  check('gallery: the trip is laid out in order', order.length === trip.length && order.every((v, i) => !i || order[i - 1] <= v), `${order.length} placed`);
  check('gallery: photos are opened one by one, and only the chosen ones', phone.log.filter((x) => x.startsWith('full/')).length === trip.length,
    `${phone.log.filter((x) => x.startsWith('full/')).length} originals read`);
  const kept3 = await cdp.eval(`(async () => { const op = await import('./store/opfs.js'); const st = await import('./store/project.js');
    const p = await st.loadProject(${JSON.stringify(PID3)}); const { masters, thumbs } = await op.presentIds(p.id); let bytes = 0;
    for (const id of thumbs) bytes += (await op.readThumb(p.id, id)).size;
    return { masters: masters.size, thumbs: thumbs.size, bytes, refs: Object.values(p.photos).filter((x) => x.ref).length }; })()`);
  check('gallery: the album keeps a thumbnail of each photo and no copy', kept3.masters === 0 && kept3.thumbs === trip.length && kept3.refs === trip.length, JSON.stringify(kept3));
  await cdp.eval('history.back()');
  await cdp.waitFor("document.querySelector('.view-editor .ed-side')", 10000).catch(() => {});
  check('gallery: Back from the result leads to the album, not through the Gallery again', (await cdp.eval('location.hash')) === base, await cdp.eval('location.hash'));
  // the originals: two deleted, one downloaded again under another id and date, then no access at all
  await sleep(800);
  check('originals: an album with all of them on the phone has nothing to say', !(await count('.view-editor .banner.warn')));
  const deleted = trip.slice(0, 2);
  const moved = trip[2];
  const asBefore = phone.photos.slice();
  phone.photos.splice(0, phone.photos.length, ...asBefore.filter((x) => !deleted.includes(x) && x !== moved),
    fakePhoto({ ...moved, made: false, id: 9100, path: 'Download/', mtimeMs: Date.now() - 86400e3 }));
  await cdp.eval('albumistFakeResume()');
  await cdp.waitFor("document.querySelector('.view-editor .banner.warn')", 8000).catch(() => {});
  const goneText = await text('.view-editor .banner.warn');
  check('originals: the album names the deleted photos, with their pages and thumbnails in place', /^2 poze din album nu mai sunt pe telefon/.test(goneText)
    && deleted.every((x) => goneText.includes(x.name)) && !(await count('.ed-cell.missing')) && (await cdp.eval("!!document.querySelector('.ed-badge.away')")), goneText);
  check('originals: the downloaded one was found', photoNamed(await proj(PID3), moved.name).ref.id === 9100);
  await shot('26b-originals-gone');
  await cdp.eval(`import('./app.js').then((app) => app.go(${JSON.stringify(base + '/export')}))`);
  await cdp.waitFor("document.querySelector('.xp-card')", 8000);
  await shot('26c-originals-export');
  const willMake = parseInt(await text('.xp-num'), 10);
  check('originals: the export says so before it starts', /nu mai sunt pe telefon/.test(await text('.view-export .banner.warn, .banner.warn')) && willMake === trip.length - 2, `${willMake} of ${trip.length}`);
  // one more goes while the screen is open: the first tap shows it, the second one exports
  const late = trip[3];
  phone.photos.splice(phone.photos.indexOf(late), 1);
  await tap('.bottombar .btn.primary');
  await cdp.waitFor("/^3 poze/.test((document.querySelector('.banner.warn')||{}).textContent||'')", 8000).catch(() => {});
  check('originals: one deleted meanwhile stops the start, not the end', /^3 poze/.test(await text('.banner.warn')) && !(await count('.xp-out')), await text('.banner.warn'));
  const beforeOrig = readdirSync(DL);
  await tap('.bottombar .btn.primary');
  await cdp.waitFor("document.querySelector('.xp-out')", 180000);
  const [origZip] = await waitDownload('.zip', beforeOrig);
  const left = await text('.xp-reports');
  check('originals: the report names what was left out', [...deleted, late].every((x) => left.includes(x.name)), left.slice(0, 300));
  const oz = py(`import io, json, sys, zipfile
from PIL import Image, ImageStat
z = zipfile.ZipFile(sys.argv[1]); out = []
for n in z.namelist():
    if n.endswith('.jpg'):
        im = Image.open(io.BytesIO(z.read(n))); out.append([n, im.size, max(ImageStat.Stat(im.convert('RGB')).stddev)])
print(json.dumps(out))`, join(DL, origZip));
  check('originals: every other photo is printed, none blank', oz.length === trip.length - 3 && oz.every((x) => x[2] > 8), `${oz.length} files, ${JSON.stringify(oz[0])}`);
  phone.setAccess({ access: 'denied', ask: 'settings' });
  await nav(APP + '?gallery=1b' + base);
  await cdp.waitFor("document.querySelector('.view-editor .banner.warn')", 10000).catch(() => {});
  check('originals: without access the album opens and offers the permission', /nu mai are acces la poze/.test(await text('.banner.warn')) && /Permite accesul/.test(await text('.banner.warn'))
    && (await cdp.eval("[...document.querySelectorAll('.ed-side[data-page=\"0\"] img')].every((i) => i.complete && i.naturalWidth > 0)")), await text('.banner.warn'));
  await shot('26d-originals-denied');
  if (support && support.ok) {
    await cdp.eval(`import('./app.js').then((app) => app.go(${JSON.stringify(base + '/video')}))`);
    await cdp.waitFor("document.querySelector('.view-video .banner.warn')", 10000).catch(() => {});
    check('originals: the film screen says it too, before the film', /nu mai are acces la poze/.test(await text('.view-video .banner.warn'))
      && (await cdp.eval("document.querySelector('.bottombar .btn.primary').disabled")), await text('.view-video .banner.warn'));
    await shot('26e-originals-video');
    await cdp.eval('history.back()');
    await cdp.waitFor("document.querySelector('.view-editor .banner.warn')", 10000).catch(() => {});
  }
  phone.photos.splice(0, phone.photos.length, ...asBefore);
  phone.setAccess({ access: 'full' });
  await cdp.eval('albumistFakeResume()');
  await cdp.waitFor("!document.querySelector('.banner.warn')", 8000).catch(() => {});
  check('originals: allowed again, and the photos back: nothing is missing', !(await count('.banner.warn')) && !(await count('.ed-badge.away')), await text('.banner.warn'));

  // a photo whose stored picture Android cleared can be chosen again; the rest of the trip is already in
  const lost = await cdp.eval(`(async () => { const st = await import('./store/project.js'); const op = await import('./store/opfs.js');
    const p = await st.loadProject(${JSON.stringify(PID3)}); const id = Object.keys(p.photos)[0]; await op.removePhotos(p.id, [id]); return p.photos[id].name; })()`);
  await nav(APP + '?gallery=2' + base + '/gallery');
  await cdp.waitFor(`!!(${cardOf('Roma')})`, 15000);
  await tap('.gal-view [role="checkbox"]', await checkAt('Roma'));
  check('gallery: photos already in the album are left out, one with a lost copy is not', /^o poză/i.test(await text('.gal-bar-n')), await text('.gal-bar-n'));
  await tap('.gal-bar .btn.primary');
  await cdp.waitFor("document.querySelector('.view-add .state') && !document.querySelector('.import')", 30000);
  const restored = await cdp.eval(`(async () => { const st = await import('./store/project.js'); const op = await import('./store/photos.js');
    const p = await st.loadProject(${JSON.stringify(PID3)}); return { n: Object.keys(p.photos).length, missing: (await op.checkPhotos(p)).missing.length }; })()`);
  check('gallery: importing it again brings its picture back', restored.missing === 0 && restored.n === trip.length, `${lost} ${JSON.stringify(restored)}`);
  // an open group stays where it was scrolled to, and a photo open large does not outlive the list under it
  await nav(APP + '?gallery=2b' + base + '/gallery');
  await cdp.waitFor(`!!(${cardOf('Brașov')})`, 15000);
  await cdp.eval("(() => { const b = document.querySelector('[data-part=\"clutter\"]'); b.focus(); b.click(); })()");
  const focused = await cdp.eval('document.activeElement.textContent');
  await cdp.eval("document.activeElement.click()");
  check('gallery: a redrawn list keeps the focus on the same button', focused === 'Ascunde' && (await cdp.eval('document.activeElement.textContent')) === 'Arată', focused);
  // to Google Photos from far down the list and back with a download that has no date: the list goes to it
  await cdp.eval("document.querySelector('.gal-scroll').scrollTop = 1200");
  await cdp.eval("document.querySelector('.gal-filter-top [data-part=\"cloud\"]').click()");
  await tapText('Deschide Google Photos');
  phone.photos.push(fakePhoto({ id: 9003, name: 'poza bunica.jpg', path: 'Download/', takenMs: 0, mtimeMs: Date.now() - 5000, addedMs: Date.now() - 5000 }));
  await cdp.eval('albumistFakeResume()');
  await cdp.waitFor("document.querySelector('.toast')", 8000).catch(() => {});
  check('gallery: back from Google Photos the list shows the downloaded photos', phone.photosOpened === 1
    && (await cdp.eval("document.querySelector('.gal-scroll').scrollTop")) === 0 && /Adăugate recent.*7 poze/.test(await text('.gal-card')), await text('.gal-card'));
  await tap('.gal-tabs [data-view="folders"]');
  await cdp.waitFor(`!!(${cardOf('Camera')})`, 8000);
  await cdp.eval(`${cardOf('Camera')}.querySelector('.gal-open').click()`);
  await cdp.waitFor("document.querySelector('.gal-grid-host .gg-tile')", 8000);
  const top = () => cdp.eval("document.querySelector('.gal-scroll').scrollTop");
  await cdp.eval("document.querySelector('.gal-scroll').scrollTop = 1500");
  await sleep(300);
  await cdp.eval(`[...document.querySelectorAll('.gg-cell:not(.in-album) .gg-tile')][0].click()`);
  await cdp.waitFor("document.querySelector('.gal-bar:not([hidden])')", 5000);
  await tap('.gal-bar .btn.secondary');
  await cdp.waitFor("document.querySelector('.gal-scroll').scrollTop === 0 && document.querySelectorAll('.gg-tile').length === 1", 8000);
  await cdp.eval('history.back()');
  await cdp.waitFor("document.querySelectorAll('.gg-tile').length > 1", 8000);
  check('gallery: a group opens again where it was left', Math.abs((await top()) - 1500) < 2, String(await top()));
  await cdp.eval("document.querySelector('.gg-cell .gg-zoom').click()");
  await cdp.waitFor("document.querySelector('dialog.gal-preview[open]')", 5000);
  phone.photos.push(fakePhoto({ id: 9001, name: 'altceva.jpg', path: 'Pictures/Altele/', takenMs: 0 }));   // the phone's list changed
  await cdp.eval('albumistFakeResume()');
  await cdp.waitFor("!document.querySelector('dialog.gal-preview')", 8000).catch(() => {});
  check('gallery: a photo open large is closed when the photos under it change', !(await count('dialog.gal-preview')) && Math.abs((await top()) - 1500) < 200, String(await top()));
  await cdp.eval("[...document.querySelectorAll('.gg-cell.on .gg-tile')].forEach((b) => b.click())");
  await sleep(700);

  // photos shared into the app: offered until they are in an album
  const outside = phone.photos.filter((x) => x.place === 2);
  phone.shared = outside.map((x) => ({ url: `/gallery/full/${x.id}`, name: x.name, type: x.type, size: x.size, lastModified: x.mtimeMs }));
  await nav(APP + '?gallery=3' + base + '/add');
  await cdp.waitFor("document.querySelector('.banner .btn')", 8000);
  await tap('.banner .btn');
  await cdp.waitFor("document.querySelector('.view-add .state') && !document.querySelector('.import')", 30000);
  const viaShare = await text('.view-add .state-title');
  check('share: the photos are added, then the app forgets them', viaShare.includes(String(outside.length)) && phone.cleared === 1 && !phone.shared.length, `${viaShare}, cleared ${phone.cleared}`);
  await tapText('Adaugă mai multe');
  await cdp.waitFor("document.querySelector('.entries input')", 8000);
  check('share: they are not offered again', !(await count('.banner')));

  // an import that ends while its Gallery is open, with one photo the phone could not give
  const hill = phone.photos.filter((x) => x.place === 1 && x.path === 'DCIM/Camera/');
  phone.fail(`full/${hill[0].id}`, 503);
  await nav(APP + '?gallery=2c' + base + '/gallery');
  await cdp.waitFor(`!!(${cardOf('Camera')})`, 15000);
  await tap('.gal-tabs [data-view="events"]');
  await cdp.waitFor(`!!(${cardOf('Brașov')})`, 8000);
  await tap('.gal-view [role="checkbox"]', await checkAt('Brașov'));
  const more = parseInt(await text('.gal-bar-n'), 10);
  await tap('.gal-bar .btn.primary');
  await cdp.waitFor("document.querySelector('.import')", 8000);
  await cdp.eval(`import('./app.js').then((app) => app.go(${JSON.stringify(base + '/gallery')}))`);
  await cdp.waitFor("document.querySelector('.gal-list')", 8000);
  await cdp.waitFor("document.querySelector('.toast.error')", 60000);
  const said = await text('.toast.error');
  check('gallery: an import nobody watches says what was left out', said.includes(String(more - 1)) && /Una nu a putut fi adăugată/.test(said), said);
  await cdp.waitFor("/^o poză aleasă/i.test(document.querySelector('.gal-bar-n').textContent)", 5000).catch(() => {});
  const card = await cdp.eval(`${cardOf('Brașov')}.querySelector('[role="checkbox"]').getAttribute('aria-label')`);
  check('gallery: the open Gallery knows the new photos are in the album, and only the failed one stays chosen',
    /^o poză aleasă/i.test(await text('.gal-bar-n')) && /deja în album/.test(card), `${await text('.gal-bar-n')} | ${card}`);
  await cdp.eval(`import('./app.js').then((app) => app.go(${JSON.stringify(base + '/add')}))`);
  await cdp.waitFor("document.querySelector('.view-add .result-problems')", 8000).catch(() => {});
  check('gallery: the next visit to Add shows which photo it was', (await text('.view-add .result-problems')).includes(hill[0].name), await text('.view-add .result-lines'));
  phone.fail(`full/${hill[0].id}`, 503, 0);

  // a place opened while the phone still reads places: it says so, then offers the photos found since
  phone.photos.push(fakePhoto({ id: 9002, name: 'altceva2.jpg', path: 'Pictures/Altele/', takenMs: 0 }));   // a new list, read again
  phone.scanPerCall = 24;
  await nav(APP + '?gallery=2d' + base + '/gallery');
  await cdp.waitFor("document.querySelector('.gal-tabs [data-view=\"places\"]')", 15000);
  await tap('.gal-tabs [data-view="places"]');
  await cdp.waitFor(`!!(${cardOf('Brașov')})`, 15000);
  phone.scanPerCall = 0;
  await cdp.eval(`${cardOf('Brașov')}.querySelector('.gal-open').click()`);
  await cdp.waitFor("document.querySelector('.gal-grid-host .gg-tile')", 8000);
  const reading = await text('.gal-scan.under-bar');
  const inHead = () => cdp.eval("Number(/(\\d+)( de)? poze/.exec(document.querySelector('.gal-view .appbar .gal-check').getAttribute('aria-label'))[1])");
  const part = await inHead();
  await shot('27-gallery-place-part');
  phone.scanPerCall = Infinity;
  await cdp.waitFor("document.querySelector('.gal-scan.under-bar .gal-link:not([hidden])')", 8000).catch(() => {});
  const offer = await text('.gal-scan.under-bar');
  await tap('.gal-scan.under-bar .gal-link');
  const inPlace = phone.photos.filter((x) => x.place === 1).length;
  const full = await inHead();
  check('gallery: a place opened during the scan says it is not complete, then offers the rest',
    /Caut locurile/.test(reading) && part < inPlace && offer.includes(String(inPlace - part)) && full === inPlace, `${reading} | ${part} | ${offer} | ${full} of ${inPlace}`);

  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: bridge.identifier });
  await nav(APP + '?gallery=4' + base + '/add');
  await cdp.waitFor("document.querySelector('.entries input')", 8000);
  check('gallery: outside the Android app there is no such entry', !(await count('.entry[data-key="gallery"]')) && (await count('.entries input')) === 2);

  // ---------------------------------------------------------------- 8. offline: server stopped, network off
  const servedBefore = pages.log.length;
  await pages.stop();
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await nav(APP + '?offline=1#/');
  await cdp.waitFor("document.querySelector('.view-home')", 10000);
  const home = await text('.view-home');
  check('offline: the app reloads and lists the album', home.includes('Vacanța la mare 2024'), home.slice(0, 160));
  await shot('11-offline-home');
  await nav(APP + '?offline=2#/album/' + PID);
  await cdp.waitFor("document.querySelector('.ed-side')", 10000);
  await cdp.waitFor(`(() => { const im = [...document.querySelectorAll('.ed-side[data-page="0"] img')]; return im.length && im.every(i => i.complete && i.naturalWidth > 0); })()`, 10000)
    .then(() => check('offline: thumbnails come from the phone storage', true))
    .catch(() => check('offline: thumbnails come from the phone storage', false));
  const pOff = await proj();
  check('offline: every photo and the edits are still there', Object.keys(pOff.photos).length === Object.keys(p.photos).length && pOff.pages[0].slots[2].rot === 90);
  await shot('12-offline-editor');
  // a second album, made and filled offline
  const PID2 = await cdp.eval(`(async () => { const fm = await import('./core/formats.js'); const st = await import('./store/project.js');
    try { fm.data(); } catch { fm.load(await (await fetch('./data/formats.json')).json()); }
    return (await st.createProject({ name: 'Făcut offline', format: fm.withCapacity(fm.preset('prints-10x15'), 50) })).id; })()`);
  await nav(APP + '?offline=3#/album/' + PID2 + '/add');
  await cdp.waitFor("document.querySelector('.entries input')", 8000);
  await pick('.entries input[accept="image/*"]', files.filter((f) => /IMG_2024070[2-3]/.test(f)));
  await cdp.waitFor("document.querySelector('.state') && !document.querySelector('.import')", 30000);
  const offTitle = await text('.state-title');
  check('offline: a new album gets photos with no network', /\b4\b/.test(offTitle), offTitle);

  // ---------------------------------------------------------------- 9. stored copies evicted, then restored
  const gone = await cdp.eval(`(async () => { const st = await import('./store/project.js'); const op = await import('./store/opfs.js');
    const p = await st.loadProject(${JSON.stringify(PID)}); const ids = p.pages[1].slots.filter(Boolean).slice(0, 2).map((c) => c.photos[0]);
    await op.removePhotos(p.id, ids); return ids.map((id) => p.photos[id].name); })()`);
  await nav(APP + '?evicted=1#/album/' + PID);
  await cdp.waitFor("document.querySelector('.banner.warn')", 10000).catch(() => {});
  await sleep(500);
  check('eviction: the album shows the lost copies and what to do', (await count('.ed-cell.missing')) === 2 && /Alege-le din nou/.test(await text('.banner.warn')), `${await count('.ed-cell.missing')} missing; ${await text('.banner.warn')}`);
  await shot('13-evicted');
  await nav(APP + '?evicted=2#/album/' + PID + '/add');
  await cdp.waitFor("document.querySelector('.entries input')", 8000);
  await pick('.entries input[accept="image/*"]', gone.map((n) => join(PHOTOS, n)));
  await cdp.waitFor("document.querySelector('.state') && !document.querySelector('.import')", 30000);
  await nav(APP + '?evicted=3#/album/' + PID);
  await cdp.waitFor("document.querySelector('.ed-side')", 10000);
  await sleep(800);
  const stillMissing = await count('.ed-cell.missing');
  const pBack = await proj();
  check('eviction: picking the same photos again restores them in place', stillMissing === 0 && !(await count('.banner.warn')) && Object.keys(pBack.photos).length === Object.keys(p.photos).length,
    `${stillMissing} missing, ${Object.keys(pBack.photos).length} photos`);
  check('offline: no request reached the server while it was down', pages.log.length === servedBefore, pages.log.slice(servedBefore).join(' '));
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

  // ---------------------------------------------------------------- environment
  await collectCsp();
  check('no CSP violations', cspSeen.length === 0, cspSeen.join(' | '));
  const external = requests.filter((u) => !u.startsWith(pages.origin + '/') && !/^(blob|data):/.test(u));
  check('no request leaves the local server', external.length === 0, external.join(' '));
  const errors = consoleMsgs.filter((m) => /^(error|EXCEPTION|log\/error)/.test(m) && !/net::ERR_INTERNET_DISCONNECTED|favicon|\/albumist\/downloads\//.test(m)
    && !m.includes(`/gallery/full/${hill[0].id}`) && !m.includes(`photo not imported ${hill[0].name}`));   // the photo made to fail
  check('no console errors (but for the missing installers and the photo made to fail)', errors.length === 0, errors.join(' || '));
} catch (err) {
  check('walk finished', false, err.stack || String(err));
  try { await cdp.shot(join(SHOTS, 'zz-failure.png')); } catch { /* browser gone */ }
} finally {
  clearTimeout(watchdog);
  writeFileSync(join(OUT, 'console.txt'), consoleMsgs.join('\n'));
  await cdp.close();
  await pages.stop();
}
const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ out: OUT, total: results.length, failed: failed.length, results }, null, 1));
if (!process.env.E2E_OUT && !failed.length) rmSync(OUT, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
