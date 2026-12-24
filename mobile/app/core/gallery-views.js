// The Gallery's four views (events, places, dates, folders) over one photo index: lists of sections with groups that
// are selected with one tap. Pure: the screen (ui/gallery.js) draws what this returns and keeps the selection as
// photo ids, because a group's key and content can change when the phone has read more photos.
//
// A Section is {key, title, groups}; its title is empty (draw no heading) when its only group says it all. A Group is
// {key, kind, title, subtitle, ids, extra, covers}. Kinds: 'recent', 'trip', 'holiday', 'day', 'days', 'rest' and
// 'undated' (events); 'place' and 'noplace'; 'year', 'month' and 'nodate'; 'folder'.
// An event's ids are in the order they were taken; every other group has the newest photo first. In each view a shown
// photo is in exactly one group, except that "Recently added" repeats photos of the other events. That group is where the
// screen sends people for what they just downloaded, so neither the date range nor the clutter filter empties it.
//
// Days and months follow events.js: a day starts at 04:00, so an evening that runs past midnight stays in one piece.

import { MONTHS, buildEvents, coversOf, dateOfDay, dayOf, monthOf, rangeText } from './events.js';
import { classify, isClutter, placeLabel, wallClock } from './gallery-index.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;

const RECENT_FOR = 7 * DAY; // "Recently added" keeps a photo this long...
const RECENT_AGE = 48 * HOUR; // ...if it was taken this long before it reached the phone
const SPAN_DAYS = 31; // a place seen for at most this long shows its days, else its years

const TEXT = {
  ro: {
    recent: 'Adăugate recent',
    rest: 'Alte momente',
    undated: 'Fără dată sigură',
    noplace: 'Fără loc',
    folders: 'Foldere',
    weekdays: ['duminică', 'luni', 'marți', 'miercuri', 'joi', 'vineri', 'sâmbătă'],
  },
  en: {
    recent: 'Recently added',
    rest: 'Other moments',
    undated: 'Date uncertain',
    noplace: 'No place',
    folders: 'Folders',
    weekdays: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  },
};

// ---------------------------------------------------------------- helpers

const langOf = (lang) => (lang === 'ro' ? 'ro' : 'en');
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** 'iulie 2025' for '2025-07'. */
function monthText(key, lang) {
  const [y, m] = key.split('-').map(Number);
  return `${MONTHS[lang][m - 1]} ${y}`;
}

/** Newest first, photos without a date last; the id makes the order the same every time. */
const newestFirst = (a, b) => (b.t ?? -Infinity) - (a.t ?? -Infinity) || b.id - a.id;

/** key -> photos, in the order the keys first appear. */
function groupBy(photos, keyOf) {
  const out = new Map();
  for (const p of photos) {
    const key = keyOf(p);
    const list = out.get(key);
    if (list) list.push(p);
    else out.set(key, [p]);
  }
  return out;
}

function group(key, kind, title, subtitle, photos) {
  const ids = photos.map((p) => p.id);
  return { key, kind, title, subtitle, ids, extra: [], covers: coversOf(ids) };
}

/** When photos (newest first) were taken: '12–14 iulie 2025', '2025' or '2019–2025'; '' when no date is certain. */
function spanText(photos, lang) {
  const sure = photos.filter((p) => p.t !== null && p.src !== 'file');
  if (!sure.length) return '';
  const last = dayOf(sure[0].t);
  const first = dayOf(sure[sure.length - 1].t);
  if (last - first < SPAN_DAYS) return rangeText(first, last, lang);
  const [y1] = dateOfDay(first);
  const [y2] = dateOfDay(last);
  return y1 === y2 ? String(y1) : `${y1}–${y2}`;
}

/** The day number of 'YYYY-MM-DD' (what <input type="date"> gives); null for an open end. */
function dayNumber(text) {
  const ms = text ? Date.parse(`${text}T00:00:00Z`) : NaN;
  return Number.isNaN(ms) ? null : ms / DAY;
}

function inRange(photos, range) {
  const from = dayNumber(range && range.from);
  const to = dayNumber(range && range.to);
  if (from === null && to === null) return photos;
  return photos.filter((p) => {
    if (p.t === null) return false;
    const day = dayOf(p.t);
    return (from === null || day >= from) && (to === null || day <= to);
  });
}

// ---------------------------------------------------------------- the views

/**
 * Photos that reached this phone in the last days but are older: a download from Google Photos, a restored card. In the
 * Download folder every new photo counts, whatever its date: without one of its own it is hidden as clutter elsewhere,
 * and looks as new as its file.
 */
function recentlyAdded(photos, now, hideClutter) {
  return photos.filter((p) => p.added > now - RECENT_FOR && (p.cls === 'download'
    || (p.t !== null && wallClock(p.added) - p.t > RECENT_AGE && !(hideClutter && isClutter(p))))).sort(newestFirst);
}

function eventSections(index, photos, { lang, hideClutter, now, narrowed }) {
  const text = TEXT[lang];
  const photosOf = (ids) => ids.map((id) => index.byId.get(id)).sort(newestFirst);
  // buildEvents also gets the hidden photos: they shape no event, but an event offers the messages of its days.
  const built = buildEvents(photos, {
    lang,
    placeName: (i) => placeLabel(index.places.get(i), lang),
    library: narrowed ? index.photos : null,
  });

  const months = new Map(); // 'YYYY-MM' -> {events, rest}
  const month = (key) => {
    if (!months.has(key)) months.set(key, { events: [], rest: [] });
    return months.get(key);
  };
  for (const { start, end, ...event } of built.events) month(monthOf(start)).events.push(event);
  for (const [key, ids] of built.rest) month(key).rest = ids;
  if (!hideClutter) for (const id of built.other) month(monthOf(index.byId.get(id).t)).rest.push(id);

  const sections = [];
  const recent = recentlyAdded(index.photos, now, hideClutter);
  if (recent.length) {
    sections.push({ key: 'recent', title: '', groups: [group('recent', 'recent', text.recent, '', recent)] });
  }
  for (const key of [...months.keys()].sort().reverse()) {
    const { events, rest } = months.get(key);
    const name = monthText(key, lang);
    if (rest.length) events.push(group(`rest-${key}`, 'rest', text.rest, name, photosOf(rest)));
    sections.push({ key: `m-${key}`, title: capital(name), groups: events });
  }
  const undated = [];
  for (const [bucket, ids] of built.undated) {
    const list = photosOf(ids).filter((p) => !hideClutter || !isClutter(p));
    const folder = index.buckets.get(bucket);
    if (list.length) undated.push(group(`undated-${bucket}`, 'undated', (folder && folder.name) || '/', '', list));
  }
  undated.sort((a, b) => b.ids.length - a.ids.length || compare(a.key, b.key));
  if (undated.length) sections.push({ key: 'undated', title: text.undated, groups: undated });
  return sections;
}

function placeSections(index, shown, lang) {
  let countryNames = null;
  try {
    countryNames = new Intl.DisplayNames([lang], { type: 'region' });
  } catch { /* an old WebView: the country code is still a heading */ }
  const countryName = (cc) => {
    try {
      return (countryNames && countryNames.of(cc)) || cc;
    } catch { return cc; } // not a country code
  };

  const countries = new Map(); // cc -> {count, groups}
  let nowhere = [];
  for (const [place, photos] of groupBy(shown, (p) => (index.places.has(p.place) ? p.place : -1))) {
    if (place === -1) {
      nowhere = photos;
      continue;
    }
    const info = index.places.get(place);
    if (!countries.has(info.cc)) countries.set(info.cc, { count: 0, groups: [] });
    const country = countries.get(info.cc);
    country.count += photos.length;
    country.groups.push(group(`p-${place}`, 'place', placeLabel(info, lang, { county: true }), spanText(photos, lang),
      photos));
  }
  const sections = [...countries]
    .sort(([a, x], [b, y]) => y.count - x.count || compare(a, b))
    .map(([cc, { groups }]) => ({
      key: `c-${cc}`,
      title: countryName(cc),
      groups: groups.sort((a, b) => b.ids.length - a.ids.length || compare(a.title, b.title) || compare(a.key, b.key)),
    }));
  if (nowhere.length) {
    sections.push({ key: 'noplace', title: '', groups: [group('p-none', 'noplace', TEXT[lang].noplace, '', nowhere)] });
  }
  return sections;
}

function dateSections(shown, lang) {
  const sections = [];
  for (const [key, photos] of groupBy(shown, (p) => (p.t === null ? '' : monthOf(p.t)))) {
    if (!key) {
      sections.push({ key: 'nodate', title: '', groups: [group('d-none', 'nodate', TEXT[lang].undated, '', photos)] });
      continue;
    }
    const year = key.slice(0, 4);
    let section = sections[sections.length - 1];
    if (!section || section.key !== `y-${year}`) {
      section = { key: `y-${year}`, title: year, groups: [] };
      sections.push(section);
    }
    section.groups.push(group(`m-${key}`, 'month', capital(monthText(key, lang)), '', photos));
  }
  return sections;
}

function folderSections(index, photos, lang) {
  const isCamera = (bucket) => classify(bucket.path, '', Infinity, 0, 0) === 'camera';
  const groups = [...groupBy(photos, (p) => p.bucket)].map(([id, list]) => {
    const bucket = index.buckets.get(id) || { name: '', path: '' };
    const path = bucket.path.replace(/\/$/, '');
    const title = bucket.name || path || '/';
    return { camera: isCamera(bucket), g: group(`b-${id}`, 'folder', title, path === title ? '' : path, list) };
  });
  groups.sort((a, b) => b.camera - a.camera || b.g.ids.length - a.g.ids.length || compare(a.g.key, b.g.key));
  return groups.length ? [{ key: 'folders', title: TEXT[lang].folders, groups: groups.map(({ g }) => g) }] : [];
}

/**
 * All four views of the index. `range` is {from, to}, both 'YYYY-MM-DD' and included, either one empty for an open
 * end; it narrows every view, but not "Recently added". `hideClutter` leaves out screenshots, messaging apps, tiny
 * files and undated downloads (isClutter) everywhere but in the folders. `now` (epoch ms) is what "Recently added"
 * counts back from.
 *
 * Returns {events, places, dates, folders, shown, hidden}: the sections, how many photos the first three views show,
 * and how many of the range are hidden.
 */
export function buildViews(index, { lang = 'ro', hideClutter = true, range = null, now = Date.now() } = {}) {
  const words = langOf(lang);
  const photos = inRange(index.photos, range).slice().sort(newestFirst);
  const shown = hideClutter ? photos.filter((p) => !isClutter(p)) : photos;
  const narrowed = photos.length < index.photos.length;
  return {
    events: eventSections(index, photos, { lang: words, hideClutter, now, narrowed }),
    places: placeSections(index, shown, words),
    dates: dateSections(shown, words),
    folders: folderSections(index, photos, words),
    shown: shown.length,
    hidden: photos.length - shown.length,
  };
}

/** The group a key names, in any view, or null. 'y-YYYY' is the whole year of the dates view. */
export function findGroup(views, key) {
  for (const section of [...views.events, ...views.places, ...views.dates, ...views.folders]) {
    for (const g of section.groups) if (g.key === key) return g;
  }
  const year = views.dates.find((s) => s.key === key && s.key.startsWith('y-'));
  if (!year) return null;
  const ids = year.groups.flatMap((g) => g.ids);
  return { key, kind: 'year', title: year.title, subtitle: '', ids, extra: [], covers: coversOf(ids) };
}

/** The photos of an open group by day, newest day first and newest photo first: [{key, title, ids}]. */
export function byDay(index, ids, lang) {
  const words = langOf(lang);
  const photos = [...ids].map((id) => index.byId.get(id)).filter(Boolean).sort(newestFirst);
  return [...groupBy(photos, (p) => (p.t === null ? null : dayOf(p.t)))].map(([day, list]) => {
    const own = list.map((p) => p.id);
    if (day === null) return { key: 'd-none', title: TEXT[words].undated, ids: own };
    const [y, m, d] = dateOfDay(day);
    const weekday = TEXT[words].weekdays[(((day + 4) % 7) + 7) % 7]; // day 0, 1970-01-01, was a Thursday
    return {
      key: `d-${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      title: `${capital(weekday)}, ${rangeText(day, day, words)}`,
      ids: own,
    };
  });
}
