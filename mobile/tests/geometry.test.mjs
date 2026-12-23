// core/geometry.js beyond the parity goldens (tests/golden/geometry.json, replayed by parity/run.mjs): the copy of
// render.py's constants against data/formats.json, album.txt against texts the desktop's render._album_txt wrote for
// the same synthetic inputs, the job list render.js draws from, and Python's float() / round() edge cases.
//
//   node --test mobile/tests/geometry.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as geo from '../app/core/geometry.js';

const DATA = JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8'));

test('RENDER is data/formats.json "render" (generated from render.py)', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(geo.RENDER)), DATA.render);
});

// Written by app/albumist/render.py's _album_txt (clock fixed at 2026-03-07 09:05) for these synthetic inputs.
const ALBUM_TXT = {"now":[2026,3,7,9,5],"cases":[{"project":{"name":"Vacanța 2024  "},"fmt":{"id":"photobook-21x21-4","name":{"ro":"Fotocarte 21×21 — 4 poze pe pagină","en":"Photobook 21×21 — 4 photos per page"},"kind":"photobook","unit":"mm","page":{"w":210.0,"h":210.0},"dpi":300},"lang":"ro","result":{"listing":[[1,1,{"name":"IMG_0001.jpg","rel":"Vară/IMG_0001.jpg","taken":"2024-07-14T09:12:40","date_prec":"day","date_source":"exif"}],[1,2,{"name":"Bunica.jpg","taken":"2010-07-15T12:00:00","date_prec":"month","date_source":"folder"}],[2,4,{"name":"scan.png","taken":null}],[12,3,{"name":"vechi.jpg","taken":"1999-01-01T12:00:00","date_prec":"year","date_source":"user_shift"}],[3,1,{"name":"WA.jpg","taken":"2021-05-01T10:00:00","date_source":"file"}],[3,2,{"name":"x.jpg","taken":"2022-02-02T02:02:02","date_source":"user"}]],"skipped":[{"page":2,"slot":1,"name":"lipsa.jpg","reason":"missing"},{"page":4,"slot":2,"name":"x.heic","reason":"unreadable"}],"low_res":[{"page":1,"slot":2,"name":"Bunica.jpg","dpi":97}],"px":false},"expect":"Albumist — Vacanța 2024\nFormat: Fotocarte 21×21 — 4 poze pe pagină · 300 dpi\nExportat: 2026-03-07 09:05\n\nPagina\tLoc\tFișier original\tData\n001\t1\tVară/IMG_0001.jpg\t2024-07-14 09:12:40\n001\t2\tBunica.jpg\t2010-07 (dată incertă)\n002\t4\tscan.png\t-\n012\t3\tvechi.jpg\t1999 (corectată)\n003\t1\tWA.jpg\t2021-05-01 10:00:00 (dată incertă)\n003\t2\tx.jpg\t2022-02-02 02:02:02 (corectată)\n\nSărite:\n002\t1\tlipsa.jpg\tlipsește\n004\t2\tx.heic\tnu poate fi citită\n\nRezoluție mică (< 150 dpi):\n001\t2\tBunica.jpg\t97 dpi\n"},{"project":{"name":"Trip"},"fmt":{"id":"photobook-21x21-4","name":{"ro":"Fotocarte 21×21 — 4 poze pe pagină","en":"Photobook 21×21 — 4 photos per page"},"kind":"photobook","unit":"mm","page":{"w":210.0,"h":210.0},"dpi":300},"lang":"en","result":{"listing":[[1,1,{"name":"IMG_0001.jpg","rel":"Vară/IMG_0001.jpg","taken":"2024-07-14T09:12:40","date_prec":"day","date_source":"exif"}],[1,2,{"name":"Bunica.jpg","taken":"2010-07-15T12:00:00","date_prec":"month","date_source":"folder"}]],"skipped":[],"low_res":[],"px":false},"expect":"Albumist — Trip\nFormat: Photobook 21×21 — 4 photos per page · 300 dpi\nExported: 2026-03-07 09:05\n\nPage\tSlot\tOriginal file\tDate\n001\t1\tVară/IMG_0001.jpg\t2024-07-14 09:12:40\n001\t2\tBunica.jpg\t2010-07 (uncertain date)\n"},{"project":{},"fmt":{"id":"screen-fullhd-1","name":{"ro":"Album digital Full HD (TV, monitor) — o poză pe ecran","en":"Full HD digital album (TV, monitor) — one photo per screen"},"kind":"screen","unit":"px","page":{"w":1920,"h":1080},"dpi":300},"lang":"en","result":{"listing":[[1,1,{"name":"IMG_0001.jpg","rel":"Vară/IMG_0001.jpg","taken":"2024-07-14T09:12:40","date_prec":"day","date_source":"exif"}],[2,1,{"name":"scan.png","taken":null}]],"skipped":[{"page":3,"slot":1,"name":"p0123","reason":"missing"}],"low_res":[{"page":2,"slot":1,"name":"scan.png","factor":0.625},{"page":1,"slot":1,"name":"IMG_0001.jpg","factor":0.79}],"px":true},"expect":"Albumist —\nFormat: Full HD digital album (TV, monitor) — one photo per screen · 1920×1080 px\nExported: 2026-03-07 09:05\n\nPage\tSlot\tOriginal file\tDate\n001\t1\tVară/IMG_0001.jpg\t2024-07-14 09:12:40\n002\t1\tscan.png\t-\n\nSkipped:\n003\t1\tp0123\tmissing\n\nLow resolution (< 80% of the screen slot's pixels):\n002\t1\tscan.png\t62%\n001\t1\tIMG_0001.jpg\t79%\n"},{"project":{"name":""},"fmt":{"id":"custom-x","name":"Albumul meu","page":{"w":100,"h":100},"dpi":240},"lang":"ro","result":{"listing":[],"skipped":[],"low_res":[],"px":false},"expect":"Albumist —\nFormat: Albumul meu · 240 dpi\nExportat: 2026-03-07 09:05\n\nPagina\tLoc\tFișier original\tData\n"},{"project":{"name":"N"},"fmt":{"id":"custom-y","dpi":300},"lang":"ro","result":{"listing":[],"skipped":[],"low_res":[],"px":false},"expect":"Albumist — N\nFormat: custom-y · 300 dpi\nExportat: 2026-03-07 09:05\n\nPagina\tLoc\tFișier original\tData\n"},{"project":{"name":"S"},"fmt":{"id":"s","name":{"en":"Only EN"},"kind":"screen","unit":"px","page":{"w":1023.5,"h":767.49}},"lang":"ro","result":{"listing":[],"skipped":[],"low_res":[],"px":true},"expect":"Albumist — S\nFormat: Only EN · 1024×767 px\nExportat: 2026-03-07 09:05\n\nPagina\tLoc\tFișier original\tData\n"}]};

test('albumTxt writes what render._album_txt writes', () => {
  for (const c of ALBUM_TXT.cases) {
    const listing = c.result.listing.map(([p, s, photo]) => [p, s, photo]);
    const got = geo.albumTxt(c.project, c.fmt, c.lang, { ...c.result, listing }, ALBUM_TXT.now);
    assert.equal(got, c.expect, `${c.fmt.id} ${c.lang}`);
  }
});

test('albumTxt takes a Date in local time', () => {
  const txt = geo.albumTxt({ name: 'A' }, { id: 'x', dpi: 300 }, 'en',
    { listing: [], skipped: [], low_res: [], px: false }, new Date(2026, 0, 2, 3, 4, 5));
  assert.match(txt, /^Exported: 2026-01-02 03:04$/m);
});

test('pyFloatOf reads what Python float() reads', () => {
  const ok = [[90, 90], [true, 1], [false, 0], [' 180 ', 180], ['1_000', 1000], ['1e3', 1000], ['.5', 0.5], ['5.', 5],
    ['-2.5E-1', -0.25], ['  7\t', 7], ['inf', Infinity], ['-Infinity', -Infinity]];
  for (const [v, want] of ok) assert.equal(geo.pyFloatOf(v), want, JSON.stringify(v));
  assert.ok(Number.isNaN(geo.pyFloatOf('nan')));
  for (const bad of ['', 'x', '1__0', '_1', '1_', '0x10', '1 2', '٣']) assert.throws(() => geo.pyFloatOf(bad), JSON.stringify(bad));
  for (const bad of [null, undefined, [], {}]) assert.throws(() => geo.pyFloatOf(bad), TypeError);
});

test('normRot: exact quarter turns for any number, 0 for anything else', () => {
  // expected values from render._norm_rot (Python's int arithmetic is exact past 2**53)
  const cases = [[1e300, 0], [-1e300, 0], [2 ** 60, 180], [2 ** 60 + 90 * 2 ** 9, 180], [3 * 2 ** 60, 0], [NaN, 0],
    ['nan', 0], [[90], 0], [{}, 0], [-90, 270], [450, 90], [45, 0], [135, 180]];
  for (const [v, want] of cases) assert.equal(geo.normRot(v), want, String(v));
  assert.equal(geo.normRot(Infinity), 0, 'Python raises OverflowError; the port gives 0');
});

test('cropBox raises where Python divides by zero', () => {
  assert.throws(() => geo.cropBox(10, 10, 5, 0, 'center'), RangeError);
  assert.throws(() => geo.cropBox(10, 0, 5, 5, 'center'), RangeError);
  assert.throws(() => geo.cropBox(0, 10, 0, 5, 'center'), RangeError);
  assert.deepEqual(geo.cropBox(10, 10, 0, 5, 'center'), [5, 0, 5, 10]);
});

const PHOTOS = new Map([
  ['pa', { name: 'A.jpg', w: 4000, h: 3000 }],
  ['pb', { name: 'B.jpg', w: 3000, h: 4000 }],
  ['pc', { name: 'C.jpg', w: 300, h: 200 }],
]);

function book() {
  return {
    id: 'b', kind: 'photobook', unit: 'mm', page: { w: 200, h: 100 }, dpi: 300, bleed_mm: 3, allow_two: true,
    slots: [{ x: 0, y: 0, w: 100, h: 100 }, { x: 100, y: 0, w: 100, h: 100 }],
  };
}

test('exportJobs: one job per side, each draw names its slot; skipped ids are kept', () => {
  const project = {
    format: book(),
    pages: [
      { slots: [{ photos: ['pa', 'pc'], rot: [90, 0], pos: ['end', 'start'] }, { photos: ['zz'] }] },
      { slots: [null, null] },
      { slots: [null, { photos: ['pb', 7] }] },
    ],
  };
  const jobs = geo.exportJobs(project, PHOTOS, 'en');
  assert.deepEqual(jobs.map((j) => [j.kind, j.page, j.file, j.size, j.dpi]), [
    ['side', 0, 'Page 001.jpg', [2433, 1252], 300],
    ['side', 2, 'Page 003.jpg', [2433, 1252], 300],
  ]);
  const [a, c, z] = jobs[0].draws;
  assert.deepEqual([a.photo, a.slot, a.rot, a.pos, a.stem], ['pa', 0, 90, 'end', 'A']);
  assert.deepEqual([c.photo, c.slot, c.rot, c.pos], ['pc', 0, 0, 'start']);
  assert.deepEqual(z, { photo: 'zz', stem: 'zz', slot: 1, skipped: 'missing' });
  // slot 0 runs into the bleed (1217 x 1252 px, values from render.py); its two photos are stacked 2 mm (24 px) apart
  assert.deepEqual([a.rect, c.rect], [[0, 0, 1217, 614], [0, 638, 1217, 1252]]);
  assert.deepEqual(jobs[1].draws.map((d) => [d.photo, d.slot]), [['pb', 1]]);
});

test('exportJobs / exportPlan: a pockets print per slot, named after the photos drawn', () => {
  const fmt = {
    id: 'p', kind: 'pockets', unit: 'mm', page: { w: 160, h: 160 }, dpi: 300, bleed_mm: 0, allow_two: true,
    slot_orient: 'fixed', slots: [{ x: 30, y: 5, w: 100, h: 150 }],
  };
  const project = { format: fmt, pages: [{ slots: [{ photos: ['pa', 'gone'] }] }, { slots: [{ photos: ['gone'] }] }] };
  const jobs = geo.exportJobs(project, PHOTOS, 'ro');
  assert.deepEqual(jobs.map((j) => [j.kind, j.page, j.slot, j.size]), [['slot', 0, 0, [1181, 1772]], ['slot', 1, 0, [1181, 1772]]]);
  const plan = geo.exportPlan(project, PHOTOS, 'ro');
  assert.equal(plan.length, 1, 'a print whose only photo is missing writes no file');
  assert.equal(plan[0].file, 'Pagina 001 - loc 1 - A.jpg');
  assert.deepEqual(plan[0].draws[1], { photo: 'gone', skipped: 'missing' });
});

test('lowRes: dpi for prints, factor for screens', () => {
  assert.deepEqual(geo.lowRes(400, 1000, 300, false), { dpi: 120 });
  assert.equal(geo.lowRes(500, 1000, 300, false), null);
  assert.deepEqual(geo.lowRes(625, 1000, 72, true), { factor: 0.62 });
  assert.equal(geo.lowRes(800, 1000, 72, true), null);
});

test('photoById reads a Map or a plain object, never the prototype', () => {
  assert.equal(geo.photoById(PHOTOS, 'pa').name, 'A.jpg');
  assert.equal(geo.photoById({ pa: { name: 'x' } }, 'pa').name, 'x');
  assert.equal(geo.photoById({}, 'toString'), null);
  assert.equal(geo.photoById(null, 'pa'), null);
});
