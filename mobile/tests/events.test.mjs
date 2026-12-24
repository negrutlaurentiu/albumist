// Unit tests for app/core/events.js: how photos become trips, holidays and days. The library is synthetic: a home in
// one town (a few photos on 12 days of the year) plus what each test adds. Times are wall clocks written as UTC, as
// core/gallery-index.js encodes them.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { T, buildEvents, coversOf, dayOf, holidayOf, km, rangeText } from '../app/core/events.js';

const MINUTE = 60000;
const DAY = 86400000;

const HOME = { lat: 44.43, lng: 26.10, place: 0 };
const BRASOV = { lat: 45.65, lng: 25.60, place: 1 };
const SIBIU = { lat: 45.79, lng: 24.15, place: 2 };
const NAMES = ['București', 'Brașov', 'Sibiu'];
const placeName = (i) => NAMES[i];

const at = (s) => Date.parse(`${s}:00Z`);
const day = (s) => Date.parse(s) / DAY;

let lastId = 0;
/** n photos from `start`, one every `step` ms. */
function burst(start, n, where = null, { step = 2 * MINUTE, cls = 'camera', bucket = cls, src = 'taken' } = {}) {
  return Array.from({ length: n }, (_, i) => ({
    id: ++lastId, t: at(start) + i * step, src, cls, bucket, lat: null, lng: null, place: -1, ...where,
  }));
}
const monthly = (year, n, where) => Array.from({ length: 12 },
  (_, i) => burst(`${year}-${String(i + 1).padStart(2, '0')}-05T12:00`, n, where)).flat();
const run = (...lists) => buildEvents([...monthly(2025, 2, HOME), ...lists.flat()], { placeName });
const titles = (r) => r.events.map((e) => e.title);

// ---------------------------------------------------------------- trips

test('a trip of three days is one event with one title', () => {
  const r = run(burst('2025-07-12T10:00', 20, BRASOV), burst('2025-07-13T11:00', 20, BRASOV),
    burst('2025-07-14T09:00', 20, BRASOV));
  assert.deepEqual(titles(r), ['Brașov, 12–14 iulie 2025']);
  const [e] = r.events;
  assert.equal(e.kind, 'trip');
  assert.equal(e.subtitle, '');
  assert.equal(e.key, `ev-${e.ids[0]}`);
  assert.equal(e.start, at('2025-07-12T10:00'));
  assert.equal(e.end, at('2025-07-14T09:38'));
});

test('a day without positions inside a trip is part of it', () => {
  const r = run(burst('2025-07-12T10:00', 10, BRASOV), burst('2025-07-13T11:00', 10), burst('2025-07-14T09:00', 10, BRASOV));
  assert.equal(r.events[0].ids.length, 30);
});

test('photos without a position join the trip next to them on the same day only', () => {
  const trip = burst('2025-07-12T12:00', 10, BRASOV);
  assert.equal(run(burst('2025-07-12T08:00', 3), trip, burst('2025-07-12T16:00', 3)).events[0].ids.length, 16);
  const later = run(trip, burst('2025-07-13T09:00', 10));
  assert.deepEqual(titles(later), ['13 iulie 2025', 'Brașov, 12 iulie 2025']);
});

test('a pause of 48 h is still one trip, a longer one makes two', () => {
  const trips = (back) => run(burst('2025-07-12T10:00', 10, BRASOV, { step: 1 }),
    burst(back, 10, BRASOV, { step: 1 })).events.length;
  assert.equal(trips('2025-07-14T10:00'), 1);
  assert.equal(trips('2025-07-14T10:01'), 2);
});

test('one photo at home ends the trip', () => {
  const r = run(burst('2025-07-12T10:00', 10, BRASOV), burst('2025-07-13T10:00', 1, HOME), burst('2025-07-14T10:00', 10, BRASOV));
  assert.equal(r.events.length, 2);
});

test('a trip of more than 31 days is cut', () => {
  const daily = (from, days, where) => Array.from({ length: days }, (_, i) => (
    burst(new Date(at(from) + i * DAY).toISOString().slice(0, 16), 6, where))).flat();
  const r = buildEvents([...daily('2025-01-01T12:00', 60, HOME), ...daily('2025-06-10T12:00', 40, BRASOV)], { placeName });
  const trips = r.events.filter((e) => e.kind === 'trip');
  assert.deepEqual(trips.map((e) => e.title), ['Brașov, 11–19 iulie 2025', 'Brașov, 10 iunie – 10 iulie 2025']);
  assert.equal(dayOf(trips[1].end) - dayOf(trips[1].start) + 1, T.tripMaxDays);
});

test('two towns are both in the title', () => {
  assert.deepEqual(titles(run(burst('2025-07-12T10:00', 20, BRASOV), burst('2025-07-13T11:00', 15, SIBIU))),
    ['Brașov și Sibiu, 12–13 iulie 2025']);
});

test('without place names the title is the dates', () => {
  const photos = [...monthly(2025, 2, HOME), ...burst('2025-07-12T10:00', 20, BRASOV)];
  assert.deepEqual(titles(buildEvents(photos)), ['12 iulie 2025']);
  assert.deepEqual(titles(buildEvents(photos, { lang: 'en', placeName })), ['Brașov, 12 July 2025']);
});

test('moving house: the new town is home the next year', () => {
  assert.ok(run(monthly(2026, 9, BRASOV)).events.every((e) => e.kind === 'day'));
});

test('a part of the library learns home from all of it', () => {
  const week = Array.from({ length: 12 }, (_, i) => burst(`2025-07-${10 + i}T12:00`, 10, BRASOV)).flat();
  const all = [...monthly(2024, 9, HOME), ...monthly(2025, 2, HOME), ...Array.from({ length: 28 },
    (_, i) => burst(`2025-02-${String(i + 1).padStart(2, '0')}T15:00`, 2, HOME)).flat(), ...week];
  assert.notEqual(buildEvents(week, { placeName }).events[0].kind, 'trip'); // alone, the seaside looks like home
  assert.deepEqual(titles(buildEvents(week, { placeName, library: all })), ['Brașov, 10–21 iulie 2025']);
});

// ---------------------------------------------------------------- days

test('a party past 04:00 stays one event, on its first day', () => {
  assert.deepEqual(titles(run(burst('2025-06-14T20:00', 60, null, { step: 10 * MINUTE }))), ['14 iunie 2025']);
});

test('04:00 cuts a quiet night, and 03:30 is still yesterday', () => {
  assert.deepEqual(titles(run(burst('2025-06-14T23:00', 10), burst('2025-06-15T09:00', 10))), ['15 iunie 2025', '14 iunie 2025']);
  assert.deepEqual(titles(run(burst('2025-06-15T03:30', 10))), ['14 iunie 2025']);
});

test('two far places at home on the same day are two events', () => {
  const r = run(burst('2025-05-10T10:00', 10, HOME), burst('2025-05-10T18:00', 10, { lat: 44.56, lng: 26.10, place: 0 }));
  assert.equal(r.events.length, 2);
});

test('groups too small for a card go to their month', () => {
  const r = run(burst('2025-05-10T10:00', 4, HOME));
  assert.equal(r.events.length, 0);
  assert.equal(r.rest.get('2025-05').length, 6);
});

test('0,0 is not a place', () => {
  assert.equal(run(burst('2025-05-10T10:00', 10, { lat: 0, lng: 0 })).events[0].kind, 'day');
});

test('without any position, busy days in a row join', () => {
  const r = buildEvents([...monthly(2025, 2), ...burst('2025-07-12T10:00', 20), ...burst('2025-07-13T10:00', 20),
    ...burst('2025-07-14T10:00', 20)]);
  assert.deepEqual(titles(r), ['12–14 iulie 2025']);
  assert.equal(r.events[0].kind, 'days');
});

// ---------------------------------------------------------------- holidays

test('Christmas at home merges its three days', () => {
  const r = run(burst('2025-12-24T18:00', 5, HOME), burst('2025-12-25T12:00', 5, HOME), burst('2025-12-26T12:00', 5, HOME));
  assert.deepEqual(titles(r), ['Crăciun 2025']);
  assert.equal(r.events[0].kind, 'holiday');
  assert.equal(r.events[0].subtitle, '24–26 decembrie 2025');
});

test('Christmas away is a trip named after both', () => {
  const r = run(burst('2025-12-24T18:00', 9, BRASOV), burst('2025-12-25T12:00', 9, BRASOV));
  assert.deepEqual(titles(r), ['Brașov, Crăciun 2025']);
  assert.equal(r.events[0].subtitle, '24–25 decembrie 2025');
});

test('New Year\'s Eve is named after the new year', () => {
  assert.deepEqual(titles(run(burst('2025-12-31T21:00', 30, HOME, { step: 10 * MINUTE }))), ['Revelion 2026']);
});

test('the Orthodox Easter of 2025 is Saturday to Monday around 20 April, in Romanian only', () => {
  assert.deepEqual(['2025-04-18', '2025-04-19', '2025-04-20', '2025-04-21', '2025-04-22'].map((d) => holidayOf(day(d))),
    [null, ['easter', 2025], ['easter', 2025], ['easter', 2025], null]);
  assert.equal(holidayOf(day('2025-04-20'), false), null);
});

// ---------------------------------------------------------------- dates that cannot be trusted

test('a copied folder is undated; a burst of the camera is not', () => {
  const r = run(burst('2025-05-10T10:00', 40, null, { cls: 'other', bucket: '77', step: 300 }),
    burst('2025-05-11T10:00', 40, null, { step: 300 }));
  assert.equal(r.undated.get('77').length, 40);
  assert.equal(r.events.length, 1);
});

test('photos with their own date in a copied folder keep it', () => {
  const copied = burst('2025-05-10T10:00', 40, null, { cls: 'other', bucket: '77', step: 300, src: 'exif' });
  assert.equal(run(copied).undated.size, 0);
});

test('no date and 1970 go by folder', () => {
  const [x, y] = burst('2025-01-01T10:00', 2, null, { cls: 'other', bucket: '9' });
  Object.assign(x, { t: null, src: null });
  y.t = 0;
  assert.deepEqual(run([x, y]).undated.get('9'), [x.id, y.id]);
});

test('the file\'s own date counts only in the camera folder', () => {
  const file = (cls) => run(burst('2025-05-10T10:00', 10, null, { cls, bucket: '9', src: 'file' }));
  assert.equal(file('camera').events.length, 1);
  assert.equal(file('other').undated.get('9').length, 10);
});

// ---------------------------------------------------------------- messages, screenshots, downloads

test('messages make no event but are offered at the event of their day', () => {
  const app = { cls: 'app', bucket: '5', src: 'name' };
  const same = burst('2025-05-10T12:00', 7, null, app);
  const r = run(burst('2025-05-10T10:00', 10, HOME), same, burst('2025-05-20T12:00', 9, null, app));
  assert.equal(r.events.length, 1);
  assert.deepEqual(r.events[0].extra, same.map((p) => p.id));
  assert.equal(r.other.length, 16);
});

test('date-only names are not a copied folder, and are offered at an evening event', () => {
  const messages = burst('2025-05-10T12:00', 35, null, { cls: 'app', bucket: '5', src: 'name', step: 0 });
  const r = run(burst('2025-05-10T21:00', 10, HOME), messages);
  assert.equal(r.events[0].extra.length, 35);
  assert.equal(r.undated.size, 0);
});

test('screenshots are not offered; a download makes an event only with a date of its own', () => {
  const r = run(burst('2025-05-10T10:00', 10, HOME), burst('2025-05-10T12:00', 8, null, { cls: 'screenshot', src: 'name' }));
  assert.deepEqual(r.events[0].extra, []);
  assert.equal(r.other.length, 8);
  const download = (src) => run(burst('2025-05-10T10:00', 10, null, { cls: 'download', src })).events.length;
  assert.deepEqual([download('exif'), download('taken'), download('name')], [1, 1, 0]);
});

// ---------------------------------------------------------------- helpers

test('date ranges within a month, a year and across years', () => {
  assert.equal(rangeText(day('2025-07-12'), day('2025-07-14'), 'ro'), '12–14 iulie 2025');
  assert.equal(rangeText(day('2025-07-30'), day('2025-08-02'), 'ro'), '30 iulie – 2 august 2025');
  assert.equal(rangeText(day('2025-12-30'), day('2026-01-02'), 'en'), '30 December 2025 – 2 January 2026');
});

test('km and covers', () => {
  assert.ok(Math.abs(km(44.43, 26.10, 45.65, 25.60) - 141) < 2);
  assert.deepEqual(coversOf([1, 2]), [1, 2]);
  assert.deepEqual(coversOf([10, 11, 12, 13, 14, 15, 16, 17]), [14, 12, 16]);
});

// ---------------------------------------------------------------- a large library

/** About 11 years of n photos: 15% of the outings away, some without a position, some from WhatsApp. */
function library(n) {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const out = [];
  let t = at('2015-01-01T08:00');
  while (out.length < n) {
    t += random() * 2.6 * DAY;
    const where = random() < 0.15 ? BRASOV : HOME;
    const count = 1 + Math.floor(random() * 80);
    for (let i = 0; i < count && out.length < n; i++) {
      t += random() * 5 * MINUTE;
      const q = random();
      const cls = q < 0.1 ? 'app' : 'camera';
      out.push({ id: out.length + 1, t, src: 'taken', cls, bucket: cls, lat: null, lng: null, place: -1,
        ...(q < 0.8 && { lat: where.lat + random() / 50, lng: where.lng + random() / 50, place: where.place }) });
    }
  }
  return out;
}

test('50,000 photos: each id exactly once, whatever the input order', (ctx) => {
  const photos = library(50000);
  const started = performance.now();
  const r = buildEvents(photos, { placeName });
  ctx.diagnostic(`${Math.round(performance.now() - started)} ms, ${r.events.length} events`);
  const all = [...r.events.flatMap((e) => e.ids), ...[...r.rest.values()].flat(), ...[...r.undated.values()].flat(), ...r.other];
  assert.equal(all.length, 50000);
  assert.equal(new Set(all).size, 50000);
  assert.ok(all.every((id) => typeof id === 'number'));
  assert.deepEqual(buildEvents([...photos].reverse(), { placeName }), r);
});
