// Unit tests for app/core/gallery-views.js: the four views over one index. The index is built through parseIndex and
// applyMeta, from rows shaped as the phone sends them.

process.env.TZ = 'Europe/Bucharest';

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applyMeta, parseIndex } from '../app/core/gallery-index.js';
import { buildViews, byDay, findGroup } from '../app/core/gallery-views.js';

const TODAY = [2026, 6, 15];
const NOW = Date.UTC(2026, 5, 15, 9);
const MINUTE = 60000;
const DAY = 86400000;

const BUCKETS = [['-100', 'Camera', 'DCIM/Camera/'], ['2', 'WhatsApp Images', 'WhatsApp/Media/WhatsApp Images/'],
  ['3', 'Screenshots', 'Pictures/Screenshots/'], ['4', 'Download', 'Download/'], ['5', 'Scanări', 'Pictures/Scanări/']];
const [CAMERA, WHATSAPP, SCREENSHOTS, DOWNLOAD, SCANS] = BUCKETS.keys();

const HOME = [44.43, 26.10, 0];
const BRAN = [45.52, 25.37, 1];
const BRASOV = [45.65, 25.60, 2];
const ROME = [41.90, 12.50, 3];
const PLACES = {
  0: ['București', 'Bucharest', 'RO', 'București'], 1: ['Bran', 'Bran', 'RO', 'Brașov'],
  2: ['Brașov', 'Brașov', 'RO', 'Brașov'], 3: ['Roma', 'Rome', 'IT', ''],
};

/** An index from lists of [text date or null, count, options]; ids count up from 1 in that order. */
function library(...bursts) {
  let id = 0;
  const rows = [];
  const meta = [];
  for (const [start, n, { bucket = CAMERA, place = null, added = Date.UTC(2026, 0, 1), src = 'exif' } = {}] of bursts) {
    for (let i = 0; i < n; i++) {
      id += 1;
      const text = start && new Date(Date.parse(`${start}:00Z`) + 2 * i * MINUTE).toISOString().slice(0, 19);
      const name = src === 'name' ? `IMG-${text.slice(0, 10).replaceAll('-', '')}-WA${1000 + i}.jpg` : `photo${id}.jpg`;
      rows.push([id, name, 3e6, added, 0, added, 4000, 3000, bucket, 0]);
      const exif = src === 'exif' && text ? text.replace(/-/g, ':').replace('T', ' ') : null;
      meta.push([id, exif, ...(place || [null, null, -1])]);
    }
  }
  const index = parseIndex({
    v: 1, gen: 'g', access: 'full', location: true, types: ['image/jpeg'], buckets: BUCKETS, rows: rows.reverse(),
  }, { today: TODAY });
  applyMeta(index, { rows: meta, places: PLACES });
  return index;
}
const homeDays = Array.from({ length: 12 }, (_, i) => [`2025-${String(i + 1).padStart(2, '0')}-05T12:00`, 2, { place: HOME }]);
const view = (index, opts) => buildViews(index, { lang: 'ro', hideClutter: true, range: null, now: NOW, ...opts });
const groupsOf = (sections) => sections.flatMap((s) => s.groups);
const outline = (sections) => sections.map((s) => [s.key, s.title, s.groups.map((g) => `${g.key} ${g.title} ${g.ids.length}`)]);
const idsOf = (sections) => groupsOf(sections).flatMap((g) => g.ids).sort((a, b) => a - b);

test('events: month sections, newest first, with one card for the other moments', () => {
  const index = library(['2025-07-12T10:00', 20, { place: BRASOV }], ['2025-07-26T10:00', 9, { place: HOME }],
    ['2025-05-10T10:00', 3, { place: HOME }], ...homeDays);
  const { events } = view(index);
  assert.deepEqual(events.slice(5, 8).map((s) => [s.key, s.title]),
    [['m-2025-07', 'Iulie 2025'], ['m-2025-06', 'Iunie 2025'], ['m-2025-05', 'Mai 2025']]);
  const [july, , may] = events.slice(5, 8);
  assert.deepEqual(july.groups.map((g) => [g.key, g.kind, g.title, g.subtitle, g.ids.length]), [
    ['ev-21', 'day', '26 iulie 2025', '', 9],
    ['ev-1', 'trip', 'Brașov, 12 iulie 2025', '', 20],
    ['rest-2025-07', 'rest', 'Alte momente', 'iulie 2025', 2],
  ]);
  assert.deepEqual(Object.keys(july.groups[0]), ['key', 'kind', 'title', 'subtitle', 'ids', 'extra', 'covers']);
  assert.equal(may.groups[0].ids.length, 5);
});

test('clutter is hidden everywhere but in the folders, and counted', () => {
  const index = library(['2025-07-12T10:00', 10], ['2025-07-12T12:00', 4, { bucket: WHATSAPP, src: 'name' }],
    ['2025-07-12T12:00', 3, { bucket: SCREENSHOTS }], ['2025-07-13T12:00', 2, { bucket: DOWNLOAD, src: 'name' }]);
  const on = view(index);
  assert.deepEqual([on.shown, on.hidden], [10, 9]);
  for (const sections of [on.events, on.places, on.dates]) assert.equal(idsOf(sections).length, 10);
  assert.deepEqual(groupsOf(on.folders).map((g) => `${g.title} ${g.ids.length}`),
    ['Camera 10', 'WhatsApp Images 4', 'Screenshots 3', 'Download 2']);
  assert.deepEqual(groupsOf(on.events)[0].extra, [11, 12, 13, 14]); // the event still offers its messages

  const off = view(index, { hideClutter: false });
  assert.deepEqual([off.shown, off.hidden], [19, 0]);
  for (const sections of [off.events, off.places, off.dates]) assert.equal(idsOf(sections).length, 19);
  assert.deepEqual(outline(off.events), [['m-2025-07', 'Iulie 2025', ['ev-1 12 iulie 2025 10', 'rest-2025-07 Alte momente 9']]]);
});

test('hidden messages without a sure date do not come back as undated', () => {
  const index = library([null, 6, { bucket: WHATSAPP }], [null, 2, { bucket: SCANS }]);
  assert.deepEqual(outline(view(index).events), [['undated', 'Fără dată sigură', ['undated-5 Scanări 2']]]);
  assert.deepEqual(outline(view(index, { hideClutter: false }).events),
    [['undated', 'Fără dată sigură', ['undated-2 WhatsApp Images 6', 'undated-5 Scanări 2']]]);
});

test('a dated photo in Download/ stays visible and makes events', () => {
  const index = library(['2025-07-12T10:00', 10, { bucket: DOWNLOAD }]);
  assert.deepEqual([view(index).shown, view(index).hidden], [10, 0]);
  assert.equal(groupsOf(view(index).events)[0].key, 'ev-1');
});

test('recently added: older photos that reached the phone in the last 7 days', () => {
  const fresh = NOW - 2 * DAY;
  const index = library(
    ['2025-07-12T10:00', 6, { bucket: DOWNLOAD, added: fresh }], // fetched from Google Photos
    ['2026-06-12T10:00', 3, { added: fresh }], // taken with this phone
    ['2025-08-12T10:00', 3, { added: NOW - 8 * DAY }],
    ['2025-07-12T10:00', 2, { bucket: SCREENSHOTS, added: fresh }],
  );
  const { events } = view(index);
  assert.deepEqual(outline(events)[0], ['recent', '', ['recent Adăugate recent 6']]);
  assert.deepEqual(events[0].groups[0].ids, [6, 5, 4, 3, 2, 1]);
  assert.ok(events.slice(1).some((s) => s.groups.some((g) => g.key === 'ev-1'))); // also in its own event
  assert.equal(findGroup(view(index, { hideClutter: false }), 'recent').ids.length, 8);
  assert.equal(findGroup(view(index, { now: NOW + 7 * DAY }), 'recent'), null);
});

test('recently added keeps what was just downloaded, under any range and with the clutter hidden', () => {
  const fresh = NOW - 2 * DAY;
  const index = library(
    ['2019-06-03T10:00', 4, { added: fresh }],
    ['2019-06-03T12:00', 2, { bucket: DOWNLOAD, src: 'name', added: fresh }], // a chat photo: dated by its name only
    [null, 1, { bucket: DOWNLOAD, added: fresh }], // no date at all: it looks as new as its file
    ['2026-06-10T10:00', 5],
    [null, 3, { bucket: DOWNLOAD, added: NOW - 8 * DAY }],
  );
  assert.deepEqual(findGroup(view(index), 'recent').ids, [7, 6, 5, 4, 3, 2, 1]);
  const ranged = view(index, { range: { from: '2026-06-01', to: '2026-08-31' } });
  assert.deepEqual(findGroup(ranged, 'recent').ids.length, 7);
  assert.deepEqual([ranged.shown, idsOf(ranged.dates).length], [5, 5], 'the views themselves stay narrowed');
});

test('places: countries by size, places inside, the ones without a place last', () => {
  const index = library(['2025-07-12T10:00', 3, { place: BRAN }], ['2025-07-13T10:00', 5, { place: BRASOV }],
    ['2019-03-01T10:00', 1, { place: ROME }], ['2025-10-01T10:00', 6, { place: ROME }], ['2025-10-02T10:00', 30]);
  assert.deepEqual(outline(view(index).places), [
    ['c-RO', 'România', ['p-2 Brașov 5', 'p-1 Bran, Brașov 3']],
    ['c-IT', 'Italia', ['p-3 Roma 7']],
    ['noplace', '', ['p-none Fără loc 30']],
  ]);
  assert.deepEqual(groupsOf(view(index).places).map((g) => [g.kind, g.subtitle]),
    [['place', '13 iulie 2025'], ['place', '12 iulie 2025'], ['place', '2019–2025'], ['noplace', '']]);
  assert.deepEqual(outline(view(index, { lang: 'en' }).places).map(([, title, groups]) => [title, groups[0]]),
    [['Romania', 'p-2 Brașov 5'], ['Italy', 'p-3 Rome 7'], ['', 'p-none No place 30']]);
});

test('places: an unknown country code or place does not break the view', () => {
  const index = library(['2025-07-12T10:00', 3, { place: [10, 10, 8] }], ['2025-07-12T10:00', 2, { place: [10, 10, 9] }]);
  index.places.set(8, { ro: 'Undeva', en: 'Somewhere', cc: '?', county: '' });
  assert.deepEqual(outline(view(index).places), [['c-?', '?', ['p-8 Undeva 3']], ['noplace', '', ['p-none Fără loc 2']]]);
});

test('dates: a section per year with its months; the whole year is a group too', () => {
  const index = library(['2024-12-31T23:51', 10], ['2025-07-12T10:00', 4], ['2025-08-01T10:00', 1]);
  const views = view(index);
  // The evening of 31 December runs past midnight and stays in December.
  assert.deepEqual(outline(views.dates), [
    ['y-2025', '2025', ['m-2025-08 August 2025 1', 'm-2025-07 Iulie 2025 4']],
    ['y-2024', '2024', ['m-2024-12 Decembrie 2024 10']],
  ]);
  const year = findGroup(views, 'y-2025');
  assert.deepEqual([year.kind, year.title, year.ids], ['year', '2025', [15, 14, 13, 12, 11]]);
  assert.equal(findGroup(views, 'm-2025-07').ids.length, 4);
});

test('dates: a photo with no date at all is last', () => {
  const index = library(['2025-07-12T10:00', 1], [null, 1, { added: 0 }]);
  assert.deepEqual(outline(view(index).dates).at(-1), ['nodate', '', ['d-none Fără dată sigură 1']]);
});

test('folders: the camera first, then by count', () => {
  const index = library(['2025-07-12T10:00', 2], ['2025-07-13T10:00', 5, { bucket: SCANS }], ['2025-07-13T10:00', 9, { bucket: WHATSAPP }]);
  assert.deepEqual(outline(view(index).folders),
    [['folders', 'Foldere', ['b--100 Camera 2', 'b-2 WhatsApp Images 9', 'b-5 Scanări 5']]]);
  assert.equal(findGroup(view(index), 'b--100').subtitle, 'DCIM/Camera');
});

test('the range includes both ends, narrows every view and can be open', () => {
  const index = library(['2025-07-11T10:00', 1], ['2025-07-12T10:00', 2], ['2025-07-14T10:00', 4],
    ['2025-07-14T10:00', 8, { bucket: SCREENSHOTS }], ['2025-07-15T10:00', 16]);
  const counts = (range) => {
    const v = view(index, { range });
    return [v.shown, v.hidden, idsOf(v.events).length, idsOf(v.places).length, idsOf(v.dates).length, idsOf(v.folders).length];
  };
  assert.deepEqual(counts({ from: '2025-07-12', to: '2025-07-14' }), [6, 8, 6, 6, 6, 14]);
  assert.deepEqual(counts({ from: '2025-07-15', to: '' }), [16, 0, 16, 16, 16, 16]);
  assert.deepEqual(counts({ from: null, to: '2025-07-11' }), [1, 0, 1, 1, 1, 1]);
  assert.deepEqual(counts({ from: '', to: '' }), counts(null));
  assert.deepEqual(counts({ from: '2030-01-01', to: '' }), [0, 0, 0, 0, 0, 0]);
});

test('a range inside a long trip does not turn the trip into home', () => {
  const week = Array.from({ length: 10 }, (_, i) => [`2025-07-${10 + i}T12:00`, 8, { place: BRASOV }]);
  const index = library(...homeDays, ...homeDays.map(([d, n, o]) => [d.replace('-05T', '-15T'), n, o]), ...week);
  const { events } = view(index, { range: { from: '2025-07-10', to: '2025-07-14' } });
  assert.deepEqual(groupsOf(events).map((g) => [g.kind, g.title]), [['trip', 'Brașov, 10–14 iulie 2025']]);
});

test('byDay: days and photos newest first, a night in one piece, undated last', () => {
  const index = library(['2025-07-12T23:51', 10], ['2025-07-14T09:00', 2], [null, 1, { added: 0 }]);
  const days = byDay(index, index.byId.keys(), 'ro');
  assert.deepEqual(days.map((d) => [d.key, d.title, d.ids.length]), [
    ['d-2025-07-14', 'Luni, 14 iulie 2025', 2], ['d-2025-07-12', 'Sâmbătă, 12 iulie 2025', 10], ['d-none', 'Fără dată sigură', 1]]);
  assert.deepEqual(days[0].ids, [12, 11]);
  assert.equal(byDay(index, [11, 999], 'en')[0].title, 'Monday, 14 July 2025'); // an id that is gone is skipped
  assert.equal(byDay(index, [11, 999], 'en').length, 1);
});

test('an unknown key names no group', () => {
  const views = view(library(['2025-07-12T10:00', 10]));
  for (const key of ['ev-999', 'y-1999', 'm-1999-01', 'folders', 'selected', '']) assert.equal(findGroup(views, key), null, key);
});

test('50,000 photos: every shown id is in exactly one group of each view, and keys are unique', (ctx) => {
  const bursts = [];
  let seed = 11;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0, n = 0; n < 50000; i++) {
    const count = Math.min(50000 - n, 1 + Math.floor(random() * 60));
    const start = random() < 0.05 ? null
      : new Date(Date.UTC(2014, 0, 1) + random() * 4400 * DAY).toISOString().slice(0, 16);
    const place = random() < 0.7 ? [HOME, HOME, HOME, BRAN, BRASOV, ROME][Math.floor(random() * 6)] : null;
    const bucket = [CAMERA, CAMERA, CAMERA, WHATSAPP, SCREENSHOTS, DOWNLOAD, SCANS][Math.floor(random() * 7)];
    bursts.push([start, count, { place, bucket, src: start && random() < 0.2 ? 'name' : 'exif', added: NOW - random() * 900 * DAY }]);
    n += count;
  }
  const index = library(...bursts);
  assert.equal(index.photos.length, 50000);
  for (const hideClutter of [true, false]) {
    const started = performance.now();
    const v = view(index, { hideClutter });
    ctx.diagnostic(`hideClutter ${hideClutter}: ${Math.round(performance.now() - started)} ms`);
    assert.equal(v.shown + v.hidden, 50000);
    const lists = { events: v.events.filter((s) => s.key !== 'recent'), places: v.places, dates: v.dates };
    for (const [name, sections] of Object.entries(lists)) {
      const ids = idsOf(sections);
      assert.equal(ids.length, v.shown, name);
      assert.equal(new Set(ids).size, v.shown, name);
      assert.ok(ids.every((id) => typeof id === 'number'), name);
    }
    assert.equal(new Set(idsOf(v.folders)).size, 50000);
    const keys = [v.events, v.places, v.dates, v.folders].flatMap(groupsOf).map((g) => g.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(keys.every((k) => /^[A-Za-z0-9_-]{1,64}$/.test(k)));
    for (const sections of [v.events, v.places, v.dates, v.folders]) {
      const all = sections.map((s) => s.key);
      assert.equal(new Set(all).size, all.length);
      assert.ok(groupsOf(sections).every((g) => g.ids.length > 0 && g.covers.length > 0));
    }
  }
});
