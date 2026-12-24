// Unit tests for the pure parts of the Gallery screen (mobile/app/ui/gallery.js, gallery-grid.js, gallery-strings.js):
// the grid's layout maths at 50,000 photos, group and bar states, periods, and the words in both languages.
// The screen's DOM is covered by the browser walk (mobile/tests/e2e/). Run: node --test mobile/tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { STRINGS as SHELL, t, setLang } from '../app/i18n.js';
import { layoutBlocks, visibleRange, idsBetween, columnsFor, GAP, HEAD_H, SECTION_GAP } from '../app/ui/gallery-grid.js';
import { groupCounts, groupState, barState, quickRanges, cleanRange, carryMeta, VIEWS } from '../app/ui/gallery.js';
import { STRINGS } from '../app/ui/gallery-strings.js';
import { parseIndex, applyMeta } from '../app/core/gallery-index.js';

const UI = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'ui');
const run = (n, from = 1) => Array.from({ length: n }, (_, i) => from + i);

/** `days` sections that share 50,000 photos unevenly: 1, 2, 3 ... 60 photos, then again. */
function library(total) {
  const sections = [];
  for (let id = 1, n = 1; id <= total; n = (n % 60) + 1) {
    const ids = run(Math.min(n, total - id + 1), id);
    sections.push({ key: 'd' + id, title: 'Day ' + id, ids });
    id += ids.length;
  }
  return sections;
}

// ---------------------------------------------------------------- the grid

test('layoutBlocks: a header, then rows of three, then the next day', () => {
  const { blocks, height, tile, columns } = layoutBlocks([{ title: 'A', ids: run(4) }, { title: 'B', ids: run(1) }], 306);
  assert.equal(columns, 3);
  assert.equal(tile, 100);
  assert.deepEqual(blocks.map((b) => [b.kind, b.s, b.y, b.h, b.first, b.count]), [
    ['head', 0, 0, HEAD_H, 0, 0],
    ['row', 0, HEAD_H, 100, 0, 3],
    ['row', 0, HEAD_H + 100 + GAP, 100, 3, 1],
    ['head', 1, HEAD_H + 200 + GAP + SECTION_GAP, HEAD_H, 0, 0],
    ['row', 1, 2 * HEAD_H + 200 + GAP + SECTION_GAP, 100, 0, 1],
  ]);
  assert.equal(height, 2 * HEAD_H + 300 + GAP + SECTION_GAP);
});

test('layoutBlocks: empty days, untitled days, no days, wide screens', () => {
  assert.deepEqual(layoutBlocks([], 360).blocks, []);
  assert.equal(layoutBlocks([], 360).height, 0);
  assert.deepEqual(layoutBlocks([{ title: 'empty', ids: [] }], 360).blocks, []);
  const plain = layoutBlocks([{ title: '', ids: run(3) }], 360).blocks;
  assert.deepEqual(plain.map((b) => [b.kind, b.y]), [['row', 0]]);
  assert.equal(columnsFor(479), 3);
  assert.equal(columnsFor(480), 4);
  assert.equal(layoutBlocks([{ title: '', ids: run(8) }], 800).blocks.length, 2);
});

test('50,000 photos: every photo is in exactly one row, blocks never overlap', () => {
  const sections = library(50000);
  const { blocks, height } = layoutBlocks(sections, 390);
  let y = 0, seen = 0, next = 1;
  for (const b of blocks) {
    assert.ok(b.y >= y, 'blocks are in order');
    y = b.y + b.h;
    if (b.kind !== 'row') continue;
    assert.ok(b.count >= 1 && b.count <= 3);
    for (const id of sections[b.s].ids.slice(b.first, b.first + b.count)) { assert.equal(id, next); next += 1; seen += 1; }
  }
  assert.equal(seen, 50000);
  assert.ok(Math.abs(y - height) < 1e-6);
});

test('visibleRange finds exactly the blocks a slow search finds, and only a screenful of them', () => {
  const { blocks, height } = layoutBlocks(library(50000), 390);
  for (const top of [-500, 0, 55, 56, 57, 1234.5, height / 3, height / 2, height - 844, height - 1, height + 10]) {
    const bottom = top + 844;
    const want = blocks.map((b, i) => (b.y + b.h > top && b.y < bottom ? i : -1)).filter((i) => i >= 0);
    const [a, b] = visibleRange(blocks, top, bottom);
    assert.deepEqual(want.length ? [a, b] : [0, 0], want.length ? [want[0], want[want.length - 1] + 1] : [0, 0], 'top ' + top);
    assert.ok(b - a < 30);
    if (!want.length) assert.equal(a, b);
  }
  assert.deepEqual(visibleRange([], 0, 100), [0, 0]);
});

test('idsBetween takes the stretch in the order shown, in both directions', () => {
  const order = [9, 7, 5, 3, 1];
  assert.deepEqual(idsBetween(order, 7, 3), [7, 5, 3]);
  assert.deepEqual(idsBetween(order, 3, 7), [7, 5, 3]);
  assert.deepEqual(idsBetween(order, 5, 5), [5]);
  assert.deepEqual(idsBetween(order, 8, 5), [], 'a photo that is not here');
});

// ---------------------------------------------------------------- the choice

test('groupState counts only photos that can still be added', () => {
  const none = new Set();
  const cases = [
    [[1, 2, 3], none, none, 'none'],
    [[1, 2, 3], new Set([2]), none, 'some'],
    [[1, 2, 3], new Set([1, 2, 3, 9]), none, 'all'],
    [[1, 2, 3], new Set([1, 2]), new Set([3]), 'all'],
    [[1, 2, 3], new Set([1]), new Set([3]), 'some'],
    [[1, 2, 3], new Set([1, 2, 3]), new Set([1, 2, 3]), 'none'],
    [[], new Set([1]), none, 'none'],
  ];
  for (const [ids, selected, inAlbum, want] of cases) assert.equal(groupState(ids, selected, inAlbum), want, JSON.stringify([ids, [...selected], [...inAlbum]]));
  assert.deepEqual(groupCounts([1, 2, 3, 4], new Set([1, 4, 8]), new Set([4])), { total: 4, inAlbum: 1, free: 3, chosen: 1 });
});

test('barState warns over the free places and never blocks', () => {
  assert.deepEqual(barState(0, 100), { tone: 'hidden', key: '', n: 0 });
  assert.deepEqual(barState(80, 104), { tone: 'ok', key: 'gal.bar_free', n: 24 });
  assert.deepEqual(barState(104, 104), { tone: 'full', key: 'gal.bar_full', n: 0 });
  assert.deepEqual(barState(212, 104), { tone: 'over', key: 'gal.bar_over', n: 108 });
  assert.deepEqual(barState(3, 0), { tone: 'over', key: 'gal.bar_over', n: 3 });
});

// ---------------------------------------------------------------- periods

test('quickRanges are whole days; last summer is one that is over', () => {
  const of = (...d) => Object.fromEntries(quickRanges(new Date(...d)).map((r) => [r.key, [r.from, r.to]]));
  const winter = of(2026, 11, 24);
  assert.deepEqual(winter['gal.range_30'], ['2026-11-25', '2026-12-24']);
  assert.deepEqual(winter['gal.range_last_summer'], ['2026-06-01', '2026-08-31']);
  assert.deepEqual(winter['gal.range_this_year'], ['2026-01-01', '2026-12-31']);
  assert.deepEqual(winter['gal.range_last_year'], ['2025-01-01', '2025-12-31']);
  assert.deepEqual(of(2026, 6, 10)['gal.range_last_summer'], ['2025-06-01', '2025-08-31']);
  assert.deepEqual(of(2026, 0, 5)['gal.range_30'], ['2025-12-07', '2026-01-05']);
});

test('cleanRange keeps real days and drops the rest', () => {
  assert.deepEqual(cleanRange({ from: '2025-07-01', to: '2025-08-31' }), { from: '2025-07-01', to: '2025-08-31' });
  assert.deepEqual(cleanRange({ from: '2025-07-01', to: null }), { from: '2025-07-01', to: '' });
  for (const bad of [null, undefined, {}, { from: '', to: '' }, { from: 'x', to: 5 }, { from: '2025-13-45' }]) assert.equal(cleanRange(bad), null);
});

// ---------------------------------------------------------------- a newer index

test('carryMeta keeps what was read for unchanged photos only', () => {
  const day = Date.UTC(2025, 6, 12, 9);
  const row = (id, size = 900000) => [id, `a${id}.jpg`, size, day, 0, day, 4000, 3000, 0, 0];
  const json = (gen, rows, location = true) => ({ v: 1, gen, access: 'full', location, types: ['image/jpeg'], buckets: [['1', 'Camera', 'DCIM/Camera/']], rows });
  const today = [2026, 1, 1];
  const old = parseIndex(json('a', [row(1), row(2)]), { today });
  applyMeta(old, { rows: [[1, '2024:07:14 10:22:31', 45.65, 25.6, 7], [2, '2024:07:15 10:00:00', 45.65, 25.6, 7]], places: { 7: ['Brașov', 'Brașov', 'RO', 'Brașov'] } });
  const fresh = parseIndex(json('b', [row(3), row(2, 800000), row(1)]), { today });
  assert.equal(carryMeta(old, fresh), 1);
  const one = fresh.byId.get(1);
  assert.deepEqual([one.t, one.src, one.place, one.lat], [Date.UTC(2024, 6, 14, 10, 22, 31), 'exif', 7, 45.65]);
  assert.equal(fresh.byId.get(2).place, -1, 'edited since: read again');
  assert.equal(fresh.byId.get(3).src, 'file');
  assert.equal(fresh.places.get(7).ro, 'Brașov');
  // without the location permission nothing about places may stay
  assert.equal(carryMeta(old, parseIndex(json('c', [row(1)], false), { today })), 0);
  assert.equal(carryMeta(null, fresh), 0);
});

// ---------------------------------------------------------------- words

function placeholders(v) {
  const forms = typeof v === 'string' ? [v] : Object.values(v);
  return [...new Set(forms.flatMap((s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort();
}

test('Romanian and English have the same keys, forms and placeholders', () => {
  assert.deepEqual(Object.keys(STRINGS.en).sort(), Object.keys(STRINGS.ro).sort());
  for (const [k, ro] of Object.entries(STRINGS.ro)) {
    const en = STRINGS.en[k];
    assert.match(k, /^gal\.[a-z0-9_]+$/);
    assert.equal(typeof ro, typeof en, k);
    if (typeof ro === 'object') {
      for (const forms of [ro, en]) assert.ok(forms.one && forms.other, `${k}: needs one/other`);
      assert.equal(!!ro.zero, !!en.zero, `${k}: zero form in one language only`);
      // "20 de poze": a set that says the noun needs all three Romanian forms
      if (/\{n\} de /.test(ro.other)) assert.ok(ro.few && !/\{n\} de /.test(ro.few), `${k}: ro needs "few"`);
    }
    assert.deepEqual(placeholders(en), placeholders(ro), `${k}: placeholders differ`);
  }
});

test('every key the Gallery uses exists, and every gal.* key is used', () => {
  const used = new Set();
  for (const f of ['gallery.js', 'gallery-grid.js']) {
    for (const m of readFileSync(join(UI, f), 'utf8').matchAll(/'((?:gal|add|common|route)\.[a-z0-9_]+)'(?!\s*\+)/g)) used.add(m[1]);
  }
  for (const v of VIEWS) used.add('gal.view_' + v);
  assert.ok(used.size > 70, 'the scan found the keys');
  assert.deepEqual([...used].filter((k) => !(k in SHELL.ro) || !(k in SHELL.en)), []);
  // the entry on the Add photos screen is drawn by ui/add-photos.js
  const elsewhere = new Set(['gal.entry', 'gal.entry_sub']);
  assert.deepEqual(Object.keys(STRINGS.ro).filter((k) => !used.has(k) && !elsewhere.has(k)), []);
});

test('counts read right in both languages', () => {
  try {
    setLang('ro');
    assert.equal(t('gal.on_phone', { n: 8412 }), '8.412 poze pe acest telefon');
    assert.equal(t('gal.on_phone', { n: 8420 }), '8.420 de poze pe acest telefon');
    assert.equal(t('gal.bar_n', { n: 212 }), '212 poze alese');
    assert.equal(t('gal.bar_over', { n: 108 }), '108 peste locurile libere');
    assert.equal(t('gal.partial', { n: 3 }), 'Albumist vede doar cele 3 poze alese de tine');
    assert.equal(t('gal.chosen_of', { n: 148, k: 96 }), '96 din 148 alese');
    setLang('en');
    assert.equal(t('gal.on_phone', { n: 1 }), '1 photo on this phone');
    assert.equal(t('gal.scanning', { done: 2000, total: 8400 }), 'Finding places… 2,000 of 8,400');
  } finally { setLang('ro'); }
});

test('the stylesheet takes every colour from the shared tokens', () => {
  const css = readFileSync(join(UI, 'gallery.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/gi) || [], []);
  const tokens = readFileSync(join(UI, '..', 'styles.css'), 'utf8');
  const missing = [...new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]))].filter((v) => v !== '--gg-cols' && !tokens.includes(v + ':'));
  assert.deepEqual(missing, []);
});
