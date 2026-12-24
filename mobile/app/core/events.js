// Trips, holidays and days out of the phone's photo index (core/gallery-index.js), for the Gallery's first view.
// Pure: no I/O, no clock, no time zone (`t` is a wall clock encoded as if UTC), and the result does not depend on the
// order of the input.
//
// Only photos that say something about where and when the user was make events: screenshots, messaging apps, tiny
// files and undated downloads never do (isClutter). How the others are grouped:
//
//   1. sessions: a day's photos are cut at the long pauses, and at the pauses that are long for that day (PhotoTOC)
//   2. home: per year, the place seen on the most distinct days; a session far from it is "away"
//   3. trips: chains of away sessions; photos without a position in between, or right next to them, join
//   4. what is left merges by day; Christmas, New Year and the Orthodox Easter merge across their days
//   5. without positions, a run of unusually busy days becomes one event
//   6. groups too small for a card go to `rest`, by month
//
// Every threshold is in T. They are choices, not measurements: tune them on a real library.

import { TABLES, orthodoxEaster } from './dates.js';
import { isClutter } from './gallery-index.js';

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const T = {
  dayStart: 4 * HOUR, // a party past midnight belongs to the day it began

  // sessions
  gapMax: 6 * HOUR, // always cuts
  gapMin: 1.5 * HOUR, // cuts from here on, if PhotoTOC agrees: log(gap) >= k + mean log of the gaps around it
  k: Math.log(17),
  window: 10, // gaps on each side
  floor: 10000, // ms; shorter gaps count as this, so a burst does not lower the mean
  nightGap: 2 * HOUR, // cuts when 04:00 lies in it
  jumpKm: 15, // two places this far apart...
  jumpGap: 30 * MINUTE, // ...with a pause this long

  // home
  cellDeg: 0.05,
  homeDays: 5, // distinct days in the best cell of the whole library
  homeYearDays: 10, // days with a position a year needs for a home of its own...
  homeYearShare: 0.25, // ...and the best cell's share of them
  awayKm: 40,

  // trips
  tripGap: 48 * HOUR,
  tripMaxDays: 31,
  attachGap: 6 * HOUR, // photos without a position this close, on the same day, join the trip

  // one day
  samePlaceKm: 3,
  sameDayGap: 3 * HOUR,

  // busy days without positions
  busyMin: 15,
  busyTimes: 3, // the median day
  busyMaxDays: 10,

  // the smallest card; a day needs clamp(floor(log2 n) - 5, 5, 10)
  tripMin: 5,
  holidayMin: 3,
  dayMin: 5,
  dayMinMax: 10,

  // a folder copied in one go, whose dates are the copy's
  copyRun: 30,
  copyGap: 2000,

  secondPlace: 0.3, // share of the located photos that puts a second place in the title
};

// ---------------------------------------------------------------- helpers

/** Distance in km between two positions in degrees. */
export function km(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const x = Math.sin(((lat2 - lat1) * rad) / 2);
  const y = Math.sin(((lng2 - lng1) * rad) / 2);
  const a = x * x + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * y * y;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** The day `t` belongs to, as days since 1970-01-01. It starts at 04:00. */
export function dayOf(t) {
  return Math.floor((t - T.dayStart) / DAY);
}

const dates = new Map(); // day -> [y, m, d]; a library has a few thousand days and tens of thousands of photos

/** [y, m, d] of a day number. */
export function dateOfDay(day) {
  let v = dates.get(day);
  if (!v) {
    const x = new Date(day * DAY);
    v = [x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate()];
    dates.set(day, v);
  }
  return v;
}

/** 'YYYY-MM' of the day `t` belongs to. */
export function monthOf(t) {
  const [y, m] = dateOfDay(dayOf(t));
  return `${y}-${String(m).padStart(2, '0')}`;
}

/** Up to three ids for a card's cover: the middle one first (the large picture), then one from each half. */
export function coversOf(ids) {
  const n = ids.length;
  if (n <= 3) return ids.slice();
  return [ids[n >> 1], ids[n >> 2], ids[(3 * n) >> 2]];
}

const located = (p) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && !(p.lat === 0 && p.lng === 0)
  && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;

const byTime = (a, b) => a.t - b.t || a.id - b.id;

function median(values) {
  const v = values.sort((a, b) => a - b);
  return v[v.length >> 1];
}

const bump = (map, key, n = 1) => map.set(key, (map.get(key) || 0) + n);

function pushTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

// ---------------------------------------------------------------- which photos count

/** {dated, clutter, undated}, each photo in one of them; the first two in time order. */
function split(photos) {
  const undated = [];
  const clutter = [];
  let dated = [];
  for (const p of photos) {
    // A file's own date is trusted only where the camera writes: anywhere else it is the day of a copy.
    const certain = Number.isFinite(p.t) && (p.src !== 'file' || p.cls === 'camera')
      && dateOfDay(dayOf(p.t))[0] >= TABLES.min_year;
    if (!certain) undated.push(p);
    else if (isClutter(p)) clutter.push(p);
    else dated.push(p);
  }
  dated.sort(byTime);
  clutter.sort(byTime);
  const copied = copyRuns(dated);
  if (copied.size) {
    dated = dated.filter((p) => !copied.has(p));
    for (const p of copied) undated.push(p);
  }
  undated.sort((a, b) => a.id - b.id);
  return { dated, clutter, undated };
}

/** Photos one copy wrote back to back, which left them all with the copy's date and none with a better one. */
function copyRuns(dated) {
  const folders = new Map();
  for (const p of dated) {
    if (p.src !== 'exif' && p.src !== 'name' && p.cls !== 'camera') pushTo(folders, p.bucket, p);
  }
  const out = new Set();
  for (const list of folders.values()) {
    let start = 0;
    for (let i = 1; i <= list.length; i++) {
      if (i < list.length && list[i].t - list[i - 1].t <= T.copyGap) continue;
      const run = list.slice(start, i);
      if (run.length >= T.copyRun && !run.some(located)) for (const p of run) out.add(p);
      start = i;
    }
  }
  return out;
}

// ---------------------------------------------------------------- home

const CELL_ROW = 10000; // cells are numbered row * CELL_ROW + column; a row has 7200 columns

/** The cell with the most days in it and its eight neighbours (a home on a cell border), as {lat, lng, days}. */
function busiestCell(cells) {
  let best = null;
  let bestScore = -1;
  for (const [cell, days] of cells) {
    let score = days * 1.001; // of two neighbours with the same sum, the one that holds the days itself
    for (const row of [-CELL_ROW, 0, CELL_ROW]) {
      for (const col of [-1, 0, 1]) if (row || col) score += cells.get(cell + row + col) || 0;
    }
    if (score > bestScore || (score === bestScore && cell < best)) {
      best = cell;
      bestScore = score;
    }
  }
  if (best === null) return null;
  const row = Math.round(best / CELL_ROW);
  return { lat: row * T.cellDeg, lng: (best - row * CELL_ROW) * T.cellDeg, days: cells.get(best) };
}

/**
 * year -> the home of that year, or null. Days are counted, not photos: a wedding has more photos than a month at
 * home. A year with too few positions borrows the home of the year before, then after, then the whole library's.
 */
function findHomes(dated) {
  const all = new Map();
  const years = new Map(); // year -> {cells, days}
  const seen = new Set(); // cells of the current day
  let today = NaN;
  for (const p of dated) {
    if (!located(p)) continue;
    const day = dayOf(p.t);
    if (day !== today) {
      seen.clear();
      today = day;
    }
    const cell = Math.round(p.lat / T.cellDeg) * CELL_ROW + Math.round(p.lng / T.cellDeg);
    if (seen.has(cell)) continue;
    seen.add(cell);
    const [y] = dateOfDay(day);
    if (!years.has(y)) years.set(y, { cells: new Map(), days: new Set() });
    const year = years.get(y);
    year.days.add(day);
    bump(year.cells, cell);
    bump(all, cell);
  }
  const homes = new Map();
  for (const [y, { cells, days }] of years) {
    const h = busiestCell(cells);
    if (days.size >= T.homeYearDays && h.days >= T.homeYearShare * days.size) homes.set(y, h);
  }
  const h = busiestCell(all);
  const fallback = h && h.days >= T.homeDays ? h : null;
  return (y) => homes.get(y) || homes.get(y - 1) || homes.get(y + 1) || fallback;
}

/** What the whole library says about its owner: home, the usual number of photos in a day, the smallest day card. */
function learn(dated) {
  const perDay = new Map();
  for (const p of dated) bump(perDay, dayOf(p.t));
  return {
    home: findHomes(dated),
    median: perDay.size ? median([...perDay.values()]) : 0,
    dayMin: Math.max(T.dayMin, Math.min(T.dayMinMax, Math.floor(Math.log2(dated.length || 1)) - 5)),
  };
}

// ---------------------------------------------------------------- spans: runs of photos, sessions first

/** A run of photos in time order; its position is the median of its photos'. where: 'home' | 'away' | '?'. */
function span(photos, sessions = 1) {
  const g = photos.filter(located);
  return {
    photos,
    sessions,
    start: photos[0].t,
    end: photos[photos.length - 1].t,
    day: dayOf(photos[0].t),
    lat: g.length ? median(g.map((p) => p.lat)) : null,
    lng: g.length ? median(g.map((p) => p.lng)) : null,
    where: '?',
    kind: 'day',
  };
}

/** Consecutive spans as one. */
function join(spans, props) {
  const sessions = spans.reduce((n, s) => n + s.sessions, 0);
  return Object.assign(span(spans.flatMap((s) => s.photos), sessions), props);
}

function toSessions(photos) {
  const n = photos.length;
  // Running sum of the log gaps; gap i lies between photos i-1 and i.
  const sum = new Float64Array(n);
  for (let i = 1; i < n; i++) sum[i] = sum[i - 1] + Math.log(Math.max(T.floor, photos[i].t - photos[i - 1].t));
  const cutsAt = (i) => {
    const a = photos[i - 1];
    const b = photos[i];
    const gap = b.t - a.t;
    if (gap >= T.gapMax) return true;
    if (gap >= T.gapMin) {
      const lo = Math.max(1, i - T.window);
      const hi = Math.min(n - 1, i + T.window);
      if (Math.log(gap) >= T.k + (sum[hi] - sum[lo - 1]) / (hi - lo + 1)) return true;
      if (gap >= T.nightGap && dayOf(a.t) !== dayOf(b.t)) return true;
    }
    return gap >= T.jumpGap && located(a) && located(b) && km(a.lat, a.lng, b.lat, b.lng) > T.jumpKm;
  };
  const out = [];
  let start = 0;
  for (let i = 1; i <= n; i++) {
    if (i < n && !cutsAt(i)) continue;
    out.push(span(photos.slice(start, i)));
    start = i;
  }
  return out;
}

/** Joins chains of away sessions into trips; the other sessions pass through. */
function findTrips(sessions) {
  const out = [];
  let i = 0;
  while (i < sessions.length) {
    const first = sessions[i];
    if (first.where !== 'away') {
      out.push(first);
      i += 1;
      continue;
    }
    // The last away session within reach; sessions without a position in between are part of the trip.
    let last = i;
    for (let j = i + 1; j < sessions.length; j++) {
      const s = sessions[j];
      if (s.where === 'home' || s.start - sessions[j - 1].end > T.tripGap) break;
      if (s.where !== 'away') continue;
      if (dayOf(s.end) - first.day >= T.tripMaxDays) break;
      last = j;
    }
    // Photos without a position right after and right before it, on its own last and first day.
    const { end } = sessions[last];
    const after = sessions[last + 1];
    if (after && after.where === '?' && after.start - end <= T.attachGap && after.day === dayOf(end)) last += 1;
    const parts = sessions.slice(i, last + 1);
    const before = out[out.length - 1];
    if (before && before.where === '?' && first.start - before.end <= T.attachGap && before.day === first.day) {
      parts.unshift(out.pop());
    }
    out.push(join(parts, { where: 'away', kind: 'trip' }));
    i = last + 1;
  }
  return out;
}

/** Joins neighbours while `fits(previous, next)`; `props(previous, next)` is what the joined span gets. */
function joinNeighbours(spans, fits, props) {
  const out = [];
  for (const s of spans) {
    const p = out[out.length - 1];
    if (p && fits(p, s)) out[out.length - 1] = join([p, s], props(p, s));
    else out.push(s);
  }
  return out;
}

function mergeDays(spans, dayMin) {
  const near = (a, b) => a.lat === null || b.lat === null || km(a.lat, a.lng, b.lat, b.lng) <= T.samePlaceKm;
  return joinNeighbours(
    spans,
    (a, b) => a.kind === 'day' && b.kind === 'day' && a.day === b.day
      && (near(a, b) || b.start - a.end < T.sameDayGap || a.photos.length < dayMin || b.photos.length < dayMin),
    (a, b) => ({ where: a.where === '?' ? b.where : a.where }),
  );
}

function mergeHolidays(spans, ro) {
  const nameOf = (s) => {
    const h = s.kind === 'trip' ? null : holidayOf(s.day, ro);
    return h ? h.join() : '';
  };
  const named = spans.map((s) => {
    const holiday = nameOf(s);
    return holiday ? Object.assign(s, { kind: 'holiday', holiday }) : s;
  });
  return joinNeighbours(
    named,
    (a, b) => a.kind === 'holiday' && b.kind === 'holiday' && a.holiday === b.holiday,
    (a) => ({ kind: 'holiday', holiday: a.holiday, where: a.where }),
  );
}

/** Without positions a trip can only show as a run of unusually busy days. */
function mergeBusyDays(spans, medianDay) {
  const busyFrom = Math.max(T.busyMin, T.busyTimes * medianDay);
  const busy = (s) => s.kind === 'day' && s.where === '?' && s.photos.length >= busyFrom;
  return joinNeighbours(
    spans,
    (a, b) => (a.kind === 'days' || busy(a)) && busy(b)
      && b.day - dayOf(a.end) === 1 && b.day - a.day < T.busyMaxDays,
    () => ({ kind: 'days' }),
  );
}

// ---------------------------------------------------------------- words

export const MONTHS = {
  ro: ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie', 'august', 'septembrie', 'octombrie',
    'noiembrie', 'decembrie'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November',
    'December'],
};
const HOLIDAYS = {
  ro: { christmas: 'Crăciun', new_year: 'Revelion', easter: 'Paște' },
  en: { christmas: 'Christmas', new_year: 'New Year', easter: 'Easter' },
};
const AND = { ro: ' și ', en: ' and ' };

/** [holiday, year] of a day, or null. New Year's Eve counts for the new year; the Orthodox Easter only for `ro`. */
export function holidayOf(day, ro = true) {
  const [y, m, d] = dateOfDay(day);
  if (m === 12 && d >= 24 && d <= 26) return ['christmas', y];
  if (m === 12 && d === 31) return ['new_year', y + 1];
  if (m === 1 && d === 1) return ['new_year', y];
  if (ro) {
    const [ey, em, ed] = orthodoxEaster(y);
    if (Math.abs(day - Date.UTC(ey, em - 1, ed) / DAY) <= 1) return ['easter', y]; // Saturday to Monday
  }
  return null;
}

/** '12–14 iulie 2025', '30 iulie – 2 august 2025', '30 December 2025 – 2 January 2026' for two day numbers. */
export function rangeText(first, last, lang) {
  const names = MONTHS[lang] || MONTHS.en;
  const [y1, m1, d1] = dateOfDay(first);
  const [y2, m2, d2] = dateOfDay(last);
  const end = `${d2} ${names[m2 - 1]} ${y2}`;
  if (first === last) return end;
  if (y1 !== y2) return `${d1} ${names[m1 - 1]} ${y1} – ${end}`;
  return m1 === m2 ? `${d1}–${end}` : `${d1} ${names[m1 - 1]} – ${end}`;
}

/** 'Brașov', 'Brașov și Sibiu' or '': the names seen on the most days, then in the most photos. */
function whereText(photos, placeName, lang) {
  const names = new Map(); // name -> {photos, days}
  const memo = new Map();
  let total = 0;
  for (const p of photos) {
    if (!located(p) || !(p.place >= 0)) continue;
    if (!memo.has(p.place)) memo.set(p.place, placeName(p.place) || '');
    const name = memo.get(p.place);
    if (!name) continue;
    total += 1;
    if (!names.has(name)) names.set(name, { photos: 0, days: new Set() });
    const n = names.get(name);
    n.photos += 1;
    n.days.add(dayOf(p.t));
  }
  const [first, second] = [...names].sort(([a, x], [b, y]) => y.days.size - x.days.size || y.photos - x.photos
    || (a < b ? -1 : 1));
  if (!first) return '';
  return second && second[1].photos >= T.secondPlace * total ? first[0] + AND[lang] + second[0] : first[0];
}

/** 'Crăciun 2025' when at least half of the photos are from it, else ''. */
function holidayText(photos, lang) {
  const perDay = new Map();
  for (const p of photos) bump(perDay, dayOf(p.t));
  const counts = new Map();
  for (const [day, n] of perDay) {
    const h = holidayOf(day, lang === 'ro');
    if (h) bump(counts, `${HOLIDAYS[lang][h[0]]} ${h[1]}`, n);
  }
  for (const [name, n] of counts) if (n * 2 >= photos.length) return name;
  return '';
}

function toEvent(s, placeName, lang) {
  // One session that runs past 04:00 is still one night out: it keeps its first day if it ends before 08:00.
  const last = Math.max(s.day, dayOf(s.sessions === 1 ? s.end - 4 * HOUR : s.end));
  const when = rangeText(s.day, last, lang);
  const where = s.where === 'home' ? '' : whereText(s.photos, placeName, lang);
  const holiday = holidayText(s.photos, lang);
  const title = [where, holiday || when].filter(Boolean).join(', ');
  const ids = s.photos.map((p) => p.id);
  return {
    key: `ev-${ids[0]}`,
    kind: s.kind,
    title,
    subtitle: holiday ? when : '',
    start: s.start,
    end: s.end,
    ids,
    extra: [],
    covers: coversOf(ids),
  };
}

// ---------------------------------------------------------------- the grouping

/**
 * Groups index photos: {events (newest first), rest: Map('YYYY-MM' -> ids), undated: Map(bucket -> ids), other: ids}.
 * Each id is in exactly one of the four. An event is {key, kind: 'trip'|'holiday'|'day'|'days', title, subtitle,
 * start, end, ids, extra, covers}; `extra` lists the messaging-app photos of its days, which are also in `other`.
 *
 * `placeName(place index)` gives the name for a title. `library` is for a part of the library (a date range): home,
 * the usual day and the smallest card are then learned from all of it, else a week at the sea would look like home.
 */
export function buildEvents(photos, { lang = 'ro', placeName = () => '', library = null } = {}) {
  const words = lang === 'ro' ? 'ro' : 'en';
  const { dated, clutter, undated } = split(photos);
  const { home, median: medianDay, dayMin } = learn(library ? split(library).dated : dated);

  const sessions = toSessions(dated);
  for (const s of sessions) {
    const h = s.lat === null ? null : home(dateOfDay(s.day)[0]);
    if (h) s.where = km(s.lat, s.lng, h.lat, h.lng) > T.awayKm ? 'away' : 'home';
  }
  let spans = mergeDays(findTrips(sessions), dayMin);
  spans = mergeHolidays(spans, words === 'ro');
  spans = mergeBusyDays(spans, medianDay);

  const smallest = { trip: T.tripMin, holiday: T.holidayMin, day: dayMin, days: dayMin };
  const events = [];
  const rest = new Map();
  for (const s of spans) {
    if (s.photos.length >= smallest[s.kind]) events.push(toEvent(s, placeName, words));
    else for (const p of s.photos) pushTo(rest, monthOf(p.t), p.id);
  }

  const messages = clutter.filter((p) => p.cls === 'app');
  let from = 0;
  for (const e of events) {
    while (from < messages.length && dayOf(messages[from].t) < dayOf(e.start)) from += 1;
    for (let i = from; i < messages.length && dayOf(messages[i].t) <= dayOf(e.end); i++) e.extra.push(messages[i].id);
  }

  const byBucket = new Map();
  for (const p of undated) pushTo(byBucket, p.bucket || '', p.id);
  return { events: events.reverse(), rest, undated: byBucket, other: clutter.map((p) => p.id) };
}
