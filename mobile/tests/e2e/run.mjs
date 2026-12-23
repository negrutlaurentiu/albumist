// End-to-end walk of the phone app in a private headless Chrome with phone emulation (390 x 844, DPR 3, touch,
// Android user agent), against a local stand-in for GitHub Pages that serves the published layout (site at
// /albumist/, app at /albumist/app/). Synthetic photos only (make_photos.py). No window, tab or system dialog opens:
// the browser is headless, files are handed to the picker inputs over CDP, the share sheet is a recording stand-in
// and downloads land in the run's own folder.
//
//   node mobile/tests/e2e/run.mjs            PYTHON (Pillow, pillow-heif, PyAV) defaults to .venv/bin/python
//                                            E2E_OUT keeps the run folder (screenshots, downloads); CHROME the browser
//
// Walk: the site sends a phone to the app -> first run with nothing installed -> new album through the wizard ->
// import JPEG (EXIF, rotations, a 12 MP photo), PNG, WhatsApp name, a HEIC this browser cannot decode, a duplicate
// and a damaged file -> auto-arranged by date -> swap, rotate, exclude, undo/redo -> export ZIP (names, pixel
// sizes, dpi and album.txt checked with Python against the desktop's own render module) -> MP4 slideshow when the
// browser can encode H.264 (checked with PyAV) -> server stopped and network off: reload, albums and photos still
// there, a new import works -> stored copies evicted: the album says so and picking the same photos restores them.
// Prints a JSON report; exit code 1 when a check fails.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { pagesServer } from './serve.mjs';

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

const pages = pagesServer(REPO);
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
      e.scrollIntoView({block:'center', inline:'center'}); const b = e.getBoundingClientRect(); return {x: b.left + b.width/2, y: b.top + b.height/2}; })()`);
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
  check('site: a phone gets "open the app" pointing at the app', cta && cta.href === APP, JSON.stringify(cta));
  await shot('01-site-phone');
  await tap('a[data-role="open-app"]');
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
  // the stored copies: decoded as the export will, the white corner mark must sit top-left (upright)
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

  // ---------------------------------------------------------------- 7. offline: server stopped, network off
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

  // ---------------------------------------------------------------- 8. stored copies evicted, then restored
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
  const errors = consoleMsgs.filter((m) => /^(error|EXCEPTION|log\/error)/.test(m) && !/net::ERR_INTERNET_DISCONNECTED|favicon|\/albumist\/downloads\//.test(m));
  check('no console errors (the installers are not in the local copy of the site)', errors.length === 0, errors.join(' || '));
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
