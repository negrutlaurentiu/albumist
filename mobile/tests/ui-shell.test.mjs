// Unit tests for the pure parts of the app shell (mobile/app/app.js, ui/home.js, ui/new-album.js,
// ui/add-photos.js): routing, capacity maths, the formats catalog, album summaries and import counts.
// Synthetic data only; the screens' DOM is covered by the browser walk (mobile/tests/e2e/). Run: node --test mobile/tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../app/i18n.js';
import { parseRoute, sidesFor, capacityOf, dimsText, slotSizesText, capacityText, formatName, kindOf, isScreen, followsPhoto } from '../app/app.js';
import { catalog, defaultCapacity, capacityChoices, cleanName, sizesForKind, NAME_MAX } from '../app/ui/new-album.js';
import { albumSummary, firstPagePhotos, sortAlbums } from '../app/ui/home.js';
import { countOf, failedOf, importSummary, leftOutCount, notAdded, progressOf, isAndroid, isInstalled, GALLERY_ACCEPT, FILES_ACCEPT } from '../app/ui/add-photos.js';

test('parseRoute maps hashes to screens and refuses malformed album ids', () => {
  const cases = [
    ['', { name: 'home', params: {} }],
    ['#/', { name: 'home', params: {} }],
    ['#/new', { name: 'new', params: { step: 'name' } }],
    ['#/new/format', { name: 'new', params: { step: 'format' } }],
    ['#/album/p1a2-b_3', { name: 'editor', params: { id: 'p1a2-b_3' } }],
    ['#/album/abc/add', { name: 'add', params: { id: 'abc' } }],
    ['#/album/abc/export', { name: 'export', params: { id: 'abc' } }],
    ['#/album/abc/video', { name: 'video', params: { id: 'abc' } }],
    ['#/album/abc/add?x=1', { name: 'add', params: { id: 'abc' } }],
    ['#/album/abc/gallery', { name: 'gallery', params: { id: 'abc' } }],
    ['#/album/abc/gallery/selected', { name: 'gallery', params: { id: 'abc', key: 'selected' } }],
    ['#/album/abc/gallery/b--1739773001', { name: 'gallery', params: { id: 'abc', key: 'b--1739773001' } }],
    ['#/album/abc/gallery/rest-2025-07', { name: 'gallery', params: { id: 'abc', key: 'rest-2025-07' } }],
  ];
  for (const [hash, want] of cases) assert.deepEqual(parseRoute(hash), want, hash);
  for (const bad of ['#/album/', '#/album/../x', '#/album/a%2Fb', '#/album/' + 'a'.repeat(65), '#/album/abc/delete', '#/settings', '#/new/other',
    '#/album/abc/gallery/', '#/album/abc/gallery/a/b', '#/album/abc/gallery/a%2Fb', '#/album/abc/gallery/' + 'a'.repeat(65), '#/album/abc/add/x']) {
    assert.equal(parseRoute(bad).unknown, true, bad);
  }
});

test('sidesFor matches formats.with_capacity (ceil, rounded up to an even number)', () => {
  const cases = [[200, 2, 100], [100, 4, 26], [50, 5, 10], [1, 2, 2], [500, 1, 500], [300, 3, 100], [101, 1, 102], [3, 12, 2]];
  for (const [cap, slots, want] of cases) assert.equal(sidesFor(cap, slots), want, `${cap}/${slots}`);
  assert.equal(capacityOf({ sides: 26, slots: [{}, {}, {}, {}] }), 104);
  assert.equal(capacityOf(null), 0);
});

const MM_FMT = {
  id: 'syn-mm', name: { ro: 'Sintetic', en: 'Synthetic' }, kind: 'pockets', unit: 'mm', page: { w: 230, h: 240 },
  slots: [{ x: 10, y: 10, w: 150, h: 102 }, { x: 10, y: 120, w: 150, h: 102 }, { x: 165, y: 10, w: 55, h: 85 }], sides: 20,
};
const PX_FMT = { id: 'syn-px', name: 'Plain', kind: 'screen', unit: 'px', page: { w: 1600, h: 900 }, slots: [{ x: 0, y: 0, w: 1600, h: 900 }], sides: 2 };

test('sizes and capacity read in the user’s language', () => {
  try {
    setLang('ro');
    assert.equal(dimsText(102, 152, 'mm'), '10,2×15,2 cm');
    assert.equal(dimsText(1920.4, 1080, 'px'), '1920×1080 px');
    assert.equal(slotSizesText(MM_FMT), '2 × 15×10,2 cm, 5,5×8,5 cm');
    assert.equal(slotSizesText(PX_FMT), '1600×900 px');
    assert.equal(capacityText(200, 100), '200 de poze, 100 de pagini');
    assert.equal(capacityText(104, 26), '104 poze, 26 de pagini');
    assert.equal(capacityText(1, 2), 'o poză, 2 pagini');
    assert.equal(formatName(MM_FMT), 'Sintetic');
    setLang('en');
    assert.equal(dimsText(102, 152, 'mm'), '10.2×15.2 cm');
    assert.equal(capacityText(200, 100), '200 photos, 100 pages');
    assert.equal(formatName(MM_FMT), 'Synthetic');
    assert.equal(formatName(PX_FMT), 'Plain');
    assert.equal(formatName({ id: 'only-id' }), 'only-id');
  } finally { setLang('ro'); }
});

test('format kind helpers', () => {
  assert.equal(kindOf(MM_FMT), 'pockets');
  assert.equal(kindOf(PX_FMT), 'screen');
  assert.equal(kindOf({ kind: 'photobook' }), 'photobook');
  assert.equal(isScreen({ kind: 'pockets', unit: 'px' }), true);
  assert.equal(followsPhoto({ slot_orient: 'follow_photo' }), true);
  assert.equal(followsPhoto(MM_FMT), false);
});

function synPreset(id, slots, sides, kind = 'pockets') {
  return { id, name: { ro: id, en: id }, kind, unit: 'mm', page: { w: 200, h: 200 }, slots: Array.from({ length: slots }, () => ({ x: 0, y: 0, w: 50, h: 50 })), sides };
}

test('catalog keeps the desktop group order, sends unknown presets to "other", reads both key styles', () => {
  const json = {
    presets: [synPreset('b1', 2, 100), synPreset('a1', 1, 50), synPreset('a2', 3, 34), synPreset('lost', 1, 2), { id: 'broken' }],
    preset_group_list: [{ id: 'ga', kind: 'pockets', name: { ro: 'A', en: 'A' } }, { id: 'gb', kind: 'pockets', name: { ro: 'B', en: 'B' } }, { id: 'empty' }],
    preset_groups: { a1: 'ga', a2: 'ga', b1: 'gb' },
    capacities: [50, 100, 'x', -1],
    standard_sizes: [{ id: 's1', group: 'print' }, null],
    size_groups: [{ id: 'print' }],
    templates: { one: { name: { ro: 'O', en: 'O' }, count: 1 } },
  };
  const c = catalog(json);
  assert.deepEqual(c.groups.map((g) => [g.id, g.items.map((p) => p.id)]), [['ga', ['a1', 'a2']], ['gb', ['b1']], ['other', ['lost']]]);
  assert.deepEqual(c.capacities, [50, 100]);
  assert.equal(c.maxSides, 500);
  assert.deepEqual(c.sizes.map((s) => s.id), ['s1']);
  assert.deepEqual(c.templates.map((x) => x.id), ['one']);

  const upper = catalog({ PRESETS: json.presets, PRESET_GROUP_LIST: json.preset_group_list, PRESET_GROUPS: json.preset_groups, MAX_SIDES: 400 });
  assert.deepEqual(upper.groups.map((g) => g.id), ['ga', 'gb', 'other']);
  assert.deepEqual(upper.capacities, [50, 100, 200, 300, 500]);
  assert.equal(upper.maxSides, 400);
  const nested = catalog({ formats: json, layout: {} });
  assert.deepEqual(nested.groups.map((g) => g.id), ['ga', 'gb', 'other']);
  assert.deepEqual(catalog(null).groups, []);
});

test('default capacity and the capacities a format can take', () => {
  const caps = [50, 100, 200, 300, 500];
  assert.equal(defaultCapacity(synPreset('x', 2, 100), caps), 200);
  assert.equal(defaultCapacity(synPreset('x', 4, 26), caps), 100);
  assert.equal(defaultCapacity(synPreset('x', 1, 7), caps), null);
  assert.deepEqual(capacityChoices(1, caps, 500), caps);
  assert.deepEqual(capacityChoices(1, caps, 300), [50, 100, 200, 300]);
  assert.deepEqual(capacityChoices(1, caps, 40), []);
});

test('album names are cleaned like the desktop clean_name', () => {
  const cases = [
    ['  Vara  la\tmare ', 'Vara la mare'],
    ['Linia1\nLinia2\u0007', 'Linia1 Linia2'],
    ['   ', ''],
    [42, ''],
    ['ș'.repeat(150), 'ș'.repeat(NAME_MAX)],
    ['a'.repeat(NAME_MAX - 1) + ' b', 'a'.repeat(NAME_MAX - 1)],
  ];
  for (const [input, want] of cases) assert.equal(cleanName(input), want, JSON.stringify(input));
});

test('standard sizes are offered per kind in the desktop group order', () => {
  const sizes = [
    { id: 'p1', group: 'paper', kinds: ['pockets', 'photobook'] },
    { id: 'q1', group: 'square', kinds: ['pockets', 'photobook'] },
    { id: 'r1', group: 'print', kinds: ['pockets', 'photobook'] },
    { id: 's1', group: 'screen', kinds: ['screen'] },
  ];
  assert.deepEqual(sizesForKind(sizes, 'pockets').map((s) => s.id), ['r1', 'q1', 'p1']);
  assert.deepEqual(sizesForKind(sizes, 'photobook').map((s) => s.id), ['q1', 'p1', 'r1']);
  assert.deepEqual(sizesForKind(sizes, 'screen').map((s) => s.id), ['s1']);
  assert.deepEqual(sizesForKind(sizes, 'unknown'), []);
});

test('album summary counts the album’s own photos and what is placed', () => {
  const project = {
    id: 'a1', name: 'Test', updated: '2026-12-01T10:00:00Z',
    format: { page: { w: 1, h: 1 }, slots: [{}, {}], sides: 2 },
    photos: { p1: {}, p2: {}, p3: { dup_of: 'p1' }, p4: {}, p5: {} },
    excluded: ['p5'],
    pages: [{ slots: [{ photos: ['p1', 'p2'] }, null] }, { slots: [{ photos: ['p4'] }, { photos: [] }] }],
  };
  const s = albumSummary(project);
  assert.deepEqual({ ...s, format: !!s.format }, {
    id: 'a1', name: 'Test', format: true, photos: 3, placed: 3, updated: '2026-12-01T10:00:00Z', firstPage: ['p1', null],
  });
  const asMap = albumSummary({ ...project, photos: new Map(Object.entries(project.photos)) });
  assert.equal(asMap.photos, 3);
  const empty = albumSummary({ id: 'e' });
  assert.deepEqual([empty.photos, empty.placed, empty.format, empty.firstPage], [0, 0, null, []]);
  assert.deepEqual(firstPagePhotos({ pages: [{ slots: [{ photos: [7] }, { photos: ['p9'] }] }] }), [null, 'p9']);
});

test('albums sort newest first, ties by name, unknown dates last', () => {
  const list = [
    { name: 'b', updated: '2026-01-01T00:00:00Z' },
    { name: 'c', updated: '' },
    { name: 'a', updated: '2026-01-01T00:00:00Z' },
    { name: 'd', updated: '2026-06-01T00:00:00Z' },
  ];
  assert.deepEqual(sortAlbums(list).map((x) => x.name), ['d', 'a', 'b', 'c']);
});

test('import counts accept numbers or lists, progress accepts both callback shapes', () => {
  assert.deepEqual(importSummary({ added: ['p1', 'p2'], duplicates: 3, undecodable: [], restored: 1 }), { added: 2, duplicates: 3, undecodable: 0, restored: 1 });
  assert.deepEqual(importSummary(null), { added: 0, duplicates: 0, undecodable: 0, restored: 0 });
  const counts = [[5, 5], ['7', 7], [-2, 0], [2.9, 2], [NaN, 0], [undefined, 0], [[1, 2, 3], 3]];
  for (const [v, want] of counts) assert.equal(countOf(v), want, String(v));
  const prog = [
    [[{ done: 10, total: 50 }, undefined, 99], { done: 10, total: 50 }],
    [[10, 50, 99], { done: 10, total: 50 }],
    [[{ done: 3 }, undefined, 20], { done: 3, total: 20 }],
    [[80, undefined, 20], { done: 20, total: 20 }],
    [[{ done: 'x', total: 0 }, undefined, 5], { done: 0, total: 5 }],
  ];
  for (const [args, want] of prog) assert.deepEqual(progressOf(...args), want, JSON.stringify(args));
});

test('files ingest left out are listed; HEIC placeholders and malformed problems are not', () => {
  const cases = [
    [null, []],
    [{ problems: 'x' }, []],
    [{ problems: [{ name: 'a.jpg', reason: 'corrupt' }, { name: 'b.heic', reason: 'heic' }, { name: 'c.txt', reason: 'not_image' },
      { name: 'd.tif', reason: 'unsupported' }, { name: 'e.jpg', reason: 'failed' }, null, { reason: 'corrupt' }] },
    [{ name: 'a.jpg', reason: 'corrupt' }, { name: 'c.txt', reason: 'not_image' }, { name: 'e.jpg', reason: 'failed' }]],
  ];
  for (const [result, want] of cases) assert.deepEqual(notAdded(result), want, JSON.stringify(result));
});

test('every file left out is counted, and the ones worth another try are given back', () => {
  const failed = (n) => Array.from({ length: n }, (_, i) => ({ name: `${i}.jpg`, reason: 'failed' }));
  assert.equal(leftOutCount({ skipped: 350, problems: failed(200) }), 350, 'only the first 200 are named');
  assert.equal(leftOutCount({ skipped: 0, problems: failed(2) }), 2, 'photos of the album that were not read again');
  assert.equal(leftOutCount({ skipped: 0, problems: [{ name: 'a.heic', reason: 'heic' }] }), 0);
  assert.equal(leftOutCount(null), 0);
  assert.deepEqual(failedOf(['a', 'b', 'c'], { failed: [0, 2, 9] }), ['a', 'c']);
  assert.deepEqual(failedOf(['a'], {}), []);
});

test('the two pickers and the Android-only share entrance', () => {
  assert.equal(GALLERY_ACCEPT, 'image/*');
  assert.deepEqual(FILES_ACCEPT.split(','), ['.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp', '.tif', '.tiff']);
  assert.equal(isAndroid('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131 Mobile'), true);
  assert.equal(isAndroid('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/605'), false);
  assert.equal(isAndroid(''), false);
});

test('the APK counts as installed, so it never suggests adding Albumist to the home screen', () => {
  const display = (standalone) => () => ({ matches: standalone });
  const browserTab = { location: { hostname: 'negrutlaurentiu.github.io' }, matchMedia: display(false) };
  const cases = [
    ['browser tab', browserTab, false],
    ['home-screen PWA', { ...browserTab, matchMedia: display(true) }, true],
    ['APK: the bridge is there', { ...browserTab, AlbumistAndroid: {} }, true],
    ['APK: the bundled pages\' origin', { location: { hostname: 'appassets.androidplatform.net' }, matchMedia: display(false) }, true],
    ['opened from another Android app is still a browser tab', { ...browserTab, document: { referrer: 'android-app://com.example' } }, false],
  ];
  for (const [label, env, want] of cases) assert.equal(isInstalled(env), want, label);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(isInstalled({ location: {}, matchMedia() { throw new Error('no matchMedia'); } }), false);
  } finally {
    console.warn = warn;
  }
});
