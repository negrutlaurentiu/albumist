// export/render.js with a recording canvas and synthetic "photos" (no pixels: Node has no canvas). What is checked
// here is the bookkeeping the desktop's export_project also does: which files, in which order, at which size and dpi,
// what is skipped and why, low-resolution notes, the 16 MP guard and the low-memory retry, one canvas for the whole
// export, every decoded photo closed. The pixels themselves are compared with the desktop's in headless Chrome.
//
//   node --test mobile/tests/render.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { exportAlbum, renderPage, drawTile, MAX_CANVAS_PIXELS } from '../app/export/render.js';
import { readJpegDpi } from '../app/export/jpegdpi.js';
import { exportPlan } from '../app/core/geometry.js';

// SOI, JFIF "aspect ratio only" (what Chrome writes), SOS, EOI: enough for jpegdpi.js to patch.
const CANVAS_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
  0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);

/** A canvas that records what is drawn; toBlob gives null above `failAbove` pixels (a phone out of memory). */
function recordingCanvas({ failAbove = Infinity } = {}) {
  const log = [];
  const canvas = {
    width: 300, height: 150, log, sizes: [],
    getContext(type, opts) {
      assert.equal(type, '2d');
      assert.deepEqual(opts, { alpha: false });
      canvas.sizes.push([canvas.width, canvas.height]);
      return ctx;
    },
    toBlob(cb, type, quality) {
      assert.equal(type, 'image/jpeg');
      assert.equal(quality, 0.92);
      const fail = canvas.width * canvas.height > failAbove;
      log.push(['toBlob', canvas.width, canvas.height, fail]);
      setTimeout(() => cb(fail ? null : new Blob([CANVAS_JPEG], { type: 'image/jpeg' })), 0);
    },
  };
  const rec = (name) => (...args) => log.push([name, ...args.map((a) => (a && a.id ? a.id : a))]);
  const ctx = {
    canvas, fillStyle: null, imageSmoothingEnabled: false, imageSmoothingQuality: 'low', globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    setTransform: rec('setTransform'), fillRect: rec('fillRect'), save: rec('save'), restore: rec('restore'),
    translate: rec('translate'), rotate: rec('rotate'), drawImage: rec('drawImage'),
  };
  return canvas;
}

/** Synthetic masters: {id, w, h}; `bad` cannot be decoded, `gone` has no master, `boom` fails to read. */
function photoSource(masters) {
  const closed = [];
  const opened = [];
  return {
    closed, opened,
    async getMaster(id) {
      if (id === 'boom') throw Object.assign(new Error('read failed'), { reason: 'unreadable' });
      return masters[id] || null;
    },
    async decode(m) {
      if (m.bad) throw new Error('cannot decode');
      opened.push(m.id);
      return { image: m, width: m.w, height: m.h, close: () => closed.push(m.id) };
    },
  };
}

const quiet = () => {
  const warn = console.warn;
  console.warn = () => {};
  return () => { console.warn = warn; };
};

function book(extra = {}) {
  return {
    id: 'b', name: { ro: 'Carte', en: 'Book' }, kind: 'photobook', unit: 'mm', page: { w: 200, h: 100 }, dpi: 300,
    bleed_mm: 0, allow_two: true, slots: [{ x: 0, y: 0, w: 100, h: 100 }, { x: 100, y: 0, w: 100, h: 100 }], ...extra,
  };
}

const PHOTOS = new Map([
  ['pa', { name: 'A.jpg', w: 4000, h: 3000, taken: '2024-07-01T10:00:00', date_prec: 'day' }],
  ['pb', { name: 'B.jpg', w: 3000, h: 4000 }],
  ['pc', { name: 'C.jpg', w: 300, h: 200 }],
  ['pd', { name: 'D.heic', w: 4000, h: 3000 }],
  ['pe', { name: 'E.jpg', w: 3000, h: 2000 }],
]);
const MASTERS = {
  pa: { id: 'pa', w: 3000, h: 2250 }, pb: { id: 'pb', w: 2250, h: 3000 }, pc: { id: 'pc', w: 300, h: 200 },
  pd: { id: 'pd', w: 4000, h: 3000, bad: true }, pe: { id: 'pe', w: 3000, h: 2000 },
};

test('a photobook: one JPEG per side at the format dpi, files in order, album.txt last', async () => {
  const project = {
    name: 'Vară', format: book(), photos: PHOTOS,
    pages: [
      { slots: [{ photos: ['pa'], rot: 90, pos: 'end' }, { photos: ['pb'] }] },
      { slots: [null, null] },
      { slots: [{ photos: ['pc', 'pd'] }, { photos: ['zz'] }] },
    ],
  };
  const canvas = recordingCanvas();
  const src = photoSource(MASTERS);
  const progress = [];
  const files = [];
  const restore = quiet();
  const res = await exportAlbum(project, {
    lang: 'en', getMaster: src.getMaster, decode: src.decode, canvas, now: [2026, 1, 2, 3, 4],
    onFile: async (f) => files.push(f), onProgress: (d, t) => progress.push([d, t]),
  }).finally(restore);
  assert.deepEqual(files.map((f) => [f.name, f.size, f.dpi]), [
    ['Page 001.jpg', [2362, 1181], 300], ['Page 003.jpg', [2362, 1181], 300], ['album.txt', undefined, undefined],
  ]);
  assert.deepEqual(progress, [[0, 2], [1, 2], [2, 2]]);
  assert.equal(res.files, 2);
  assert.deepEqual(res.skipped, [
    { page: 3, slot: 1, name: 'D.heic', reason: 'unreadable' },
    { page: 3, slot: 2, name: 'zz', reason: 'missing' },
  ]);
  // C (300 x 200) fills a 578 x 1181 half slot: 51 dpi, the value render.py's export plan gives for it
  assert.deepEqual(res.low_res, [{ page: 3, slot: 1, name: 'C.jpg', dpi: 51 }]);
  assert.deepEqual(res.reduced, []);
  for (const f of files.slice(0, 2)) {
    const head = new Uint8Array(await f.blob.arrayBuffer());
    assert.deepEqual(readJpegDpi(head).jfif, { units: 1, x: 300, y: 300 }, f.name);
  }
  const txt = await files[2].blob.text();
  assert.match(txt, /^Format: Book · 300 dpi$/m);
  assert.match(txt, /^001\t1\tA\.jpg\t2024-07-01 10:00:00$/m);
  assert.match(txt, /^003\t1\tD\.heic\tunreadable$/m);
  assert.match(txt, /^003\t1\tC\.jpg\t51 dpi$/m);
  // one canvas, sized per file, white first, every decoded photo closed, released at the end
  assert.deepEqual(canvas.sizes, [[2362, 1181], [2362, 1181]]);
  assert.deepEqual([canvas.width, canvas.height], [0, 0]);
  assert.deepEqual(src.opened, ['pa', 'pb', 'pc']);
  assert.deepEqual(src.closed, src.opened);
  const fills = canvas.log.filter((e) => e[0] === 'fillRect');
  assert.deepEqual(fills, [['fillRect', 0, 0, 2362, 1181], ['fillRect', 0, 0, 2362, 1181]]);
});

test('every draw uses the crop render.py would use, on the master\'s own pixels', async () => {
  const project = {
    format: book(), pages: [{ slots: [{ photos: ['pa'], rot: 90, pos: 'end' }, { photos: ['pb'], pos: 'start' }] }],
  };
  const canvas = recordingCanvas();
  const src = photoSource(MASTERS);
  await exportAlbum(project, { photos: PHOTOS, getMaster: src.getMaster, decode: src.decode, canvas });
  const draws = canvas.log.filter((e) => e[0] === 'drawImage');
  const plan = exportPlan(project, PHOTOS, 'ro')[0].draws;
  assert.equal(draws.length, 2);
  for (const [i, d] of draws.entries()) {
    const [, id, sx, sy, sw, sh, , , dw, dh] = d;
    const m = MASTERS[id];
    const p = plan[i];
    const scale = m.w / PHOTOS.get(id).w; // the master is the index photo scaled down
    const turned = p.rot === 90 || p.rot === 270;
    const [cw, ch] = [p.crop[2] - p.crop[0], p.crop[3] - p.crop[1]];
    assert.ok(Math.abs((turned ? sh : sw) - cw * scale) < 1e-6, `${id}: crop width`);
    assert.ok(Math.abs((turned ? sw : sh) - ch * scale) < 1e-6, `${id}: crop height`);
    assert.ok(sx >= 0 && sy >= 0 && sx + sw <= m.w + 1e-9 && sy + sh <= m.h + 1e-9, `${id}: inside the photo`);
    const [l, t, r, b] = p.rect;
    assert.deepEqual(turned ? [dh, dw] : [dw, dh], [r - l, b - t], `${id}: fills its box`);
  }
});

test('drawTile maps the crop of the turned photo back onto the photo', () => {
  const calls = (rot, pos) => {
    const log = [];
    const g = new Proxy({}, { get: (_, k) => (...a) => log.push([k, ...a]) });
    // a 400 x 300 photo into a 100 x 200 box at (10, 20)
    const turned = rot === 90 || rot === 270;
    const [rw, rh] = turned ? [300, 400] : [400, 300];
    const target = 100 / 200;
    const cw = rh * target;
    const x = pos === 'start' ? 0 : pos === 'end' ? rw - cw : (rw - cw) / 2;
    drawTile(g, 'img', 400, 300, rot, [x, 0, x + cw, rh], [10, 20, 110, 220]);
    return log;
  };
  assert.deepEqual(calls(0, 'end'), [['save'], ['translate', 60, 120], ['drawImage', 'img', 250, 0, 150, 300, -50, -100, 100, 200], ['restore']]);
  assert.deepEqual(calls(90, 'start'), [['save'], ['translate', 60, 120], ['rotate', Math.PI / 2],
    ['drawImage', 'img', 0, 100, 400, 200, -100, -50, 200, 100], ['restore']]);
  assert.deepEqual(calls(180, 'start'), [['save'], ['translate', 60, 120], ['rotate', Math.PI],
    ['drawImage', 'img', 250, 0, 150, 300, -50, -100, 100, 200], ['restore']]);
  assert.deepEqual(calls(270, 'end'), [['save'], ['translate', 60, 120], ['rotate', (3 * Math.PI) / 2],
    ['drawImage', 'img', 0, 100, 400, 200, -100, -50, 200, 100], ['restore']]);
});

test('pockets: one print per slot, named after the photos actually drawn', async () => {
  const fmt = {
    id: 'p', kind: 'pockets', unit: 'mm', page: { w: 160, h: 160 }, dpi: 300, bleed_mm: 0, allow_two: true,
    slot_orient: 'follow_photo', slots: [{ x: 30, y: 5, w: 100, h: 150 }],
  };
  const project = {
    format: fmt,
    pages: [{ slots: [{ photos: ['pa', 'pd'] }] }, { slots: [{ photos: ['gone'] }] }, { slots: [{ photos: ['boom'] }] },
      { slots: [{ photos: ['pb'] }] }, { slots: [{ photos: ['ph'] }] }],
  };
  const photos = new Map([...PHOTOS, ['gone', { name: 'Gone.jpg', w: 10, h: 10 }], ['boom', { name: 'Boom.jpg', w: 10, h: 10 }],
    ['ph', { name: 'Placeholder.heic', w: 4000, h: 3000, undecodable: 'heic' }]]);
  const src = photoSource(MASTERS);
  const restore = quiet();
  const res = await exportAlbum(project, { photos, getMaster: src.getMaster, decode: src.decode, canvas: recordingCanvas() })
    .finally(restore);
  // A is landscape: the 10x15 print turns to 15x10 (follow_photo), as render._print_slot does
  assert.deepEqual(res.output.map((f) => [f.name, f.size]), [
    ['Pagina 001 - loc 1 - A.jpg', [1772, 1181]], ['Pagina 004 - loc 1 - B.jpg', [1181, 1772]], ['album.txt', undefined],
  ]);
  assert.deepEqual(res.skipped.map((s) => [s.page, s.name, s.reason]), [
    [1, 'D.heic', 'unreadable'], [2, 'Gone.jpg', 'missing'], [3, 'Boom.jpg', 'unreadable'],
    [5, 'Placeholder.heic', 'unreadable'],
  ]);
  assert.equal(src.opened.includes('ph'), false, 'a placeholder is never asked for');
});

test('16 MP guard: a larger page is drawn at a lower dpi with the same print size', async () => {
  const project = { format: book({ page: { w: 500, h: 400 }, slots: [{ x: 0, y: 0, w: 500, h: 400 }] }),
    pages: [{ slots: [{ photos: ['pa'] }] }] };
  const canvas = recordingCanvas();
  const src = photoSource(MASTERS);
  const res = await exportAlbum(project, { photos: PHOTOS, getMaster: src.getMaster, decode: src.decode, canvas });
  const [file] = res.output;
  assert.ok(file.size[0] * file.size[1] <= MAX_CANVAS_PIXELS, `${file.size}`);
  // 5906 x 4724 px at 300 dpi; at 232 dpi (render.mm_to_px) 4567 x 3654 = 16.69 MP fits
  assert.equal(file.dpi, 232);
  assert.deepEqual(file.size, [4567, 3654]);
  assert.deepEqual(res.reduced, [{ page: 1, slot: null, name: 'Pagina 001.jpg', from: [5906, 4724], to: [4567, 3654], from_dpi: 300, dpi: 232 }]);
  assert.deepEqual(readJpegDpi(new Uint8Array(await file.blob.arrayBuffer())).jfif, { units: 1, x: 232, y: 232 });
});

test('low memory: a file the phone fails to encode is retried with half the pixels', async () => {
  const project = { format: book(), pages: [{ slots: [{ photos: ['pa'] }, { photos: ['pb'] }] }] };
  const canvas = recordingCanvas({ failAbove: 1_500_000 }); // 2362 x 1181 = 2.8 MP fails
  const src = photoSource(MASTERS);
  const restore = quiet();
  const res = await exportAlbum(project, { photos: PHOTOS, getMaster: src.getMaster, decode: src.decode, canvas })
    .finally(restore);
  const [file] = res.output;
  assert.ok(file.size[0] * file.size[1] <= 1_394_861, `${file.size}`);
  assert.deepEqual(canvas.log.filter((e) => e[0] === 'toBlob').map((e) => e[3]), [true, false]);
  assert.equal(res.reduced.length, 1);
  assert.equal(res.reduced[0].from_dpi, 300);
  assert.deepEqual(src.closed, src.opened, 'the failed attempt closed its photos too');
  assert.deepEqual(res.low_res, [], 'notes of the failed attempt are not kept');
});

test('low memory to the end: render_failed, the canvas still released', async () => {
  const project = { format: book(), pages: [{ slots: [{ photos: ['pa'] }, null] }] };
  const canvas = recordingCanvas({ failAbove: 10 });
  const src = photoSource(MASTERS);
  const restore = quiet();
  await assert.rejects(exportAlbum(project, { photos: PHOTOS, getMaster: src.getMaster, decode: src.decode, canvas }),
    (err) => err.code === 'render_failed').finally(restore);
  assert.deepEqual([canvas.width, canvas.height], [0, 0]);
});

test('a screen album over the budget is drawn smaller, tagged 72 dpi', async () => {
  const fmt = { id: 's', kind: 'screen', unit: 'px', page: { w: 1920, h: 1080 }, slots: [{ x: 0, y: 0, w: 1920, h: 1080 }] };
  const project = { format: fmt, pages: [{ slots: [{ photos: ['pe'] }] }] };
  const src = photoSource(MASTERS);
  const res = await exportAlbum(project, {
    photos: PHOTOS, getMaster: src.getMaster, decode: src.decode, canvas: recordingCanvas(), maxPixels: 1_000_000,
  });
  const [file] = res.output;
  assert.equal(file.name, 'Ecran 001.jpg');
  assert.equal(file.dpi, 72);
  assert.ok(file.size[0] * file.size[1] <= 1_000_000);
  assert.ok(Math.abs(file.size[0] / file.size[1] - 1920 / 1080) < 0.01);
  assert.deepEqual(res.reduced[0].from, [1920, 1080]);
});

test('abort stops before the next photo and releases the canvas', async () => {
  const project = { format: book(), pages: [{ slots: [{ photos: ['pa'] }, { photos: ['pb'] }] }, { slots: [{ photos: ['pe'] }, null] }] };
  const ac = new AbortController();
  const canvas = recordingCanvas();
  const src = photoSource(MASTERS);
  await assert.rejects(exportAlbum(project, {
    photos: PHOTOS, getMaster: async (id) => { if (id === 'pb') ac.abort(); return src.getMaster(id); },
    decode: src.decode, canvas, signal: ac.signal,
  }), { name: 'AbortError' });
  assert.deepEqual(src.closed, src.opened);
  assert.deepEqual([canvas.width, canvas.height], [0, 0]);
});

test('renderPage gives one page\'s files and no album.txt', async () => {
  const project = { format: book(), photos: PHOTOS, pages: [{ slots: [{ photos: ['pa'] }, null] }, { slots: [{ photos: ['pb'] }, null] }] };
  const src = photoSource(MASTERS);
  const files = await renderPage(project, 1, src.getMaster, { decode: src.decode, canvas: recordingCanvas() });
  assert.deepEqual(files.map((f) => f.name), ['Pagina 002.jpg']);
});

test('getMaster is required', async () => {
  await assert.rejects(exportAlbum({ format: book(), pages: [] }, {}), TypeError);
});
