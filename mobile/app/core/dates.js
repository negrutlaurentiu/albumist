// Taken dates on the phone: a port of the desktop's app/albumist/dates.py. It covers the file-name patterns, the
// v0.4 folder-name hints (days, ranges, months, seasons, Romanian holidays, Orthodox Easter), the reading of the EXIF
// values that core/exif.js returns, and the phone's resolve order:
//
//   1. EXIF DateTimeOriginal, DateTimeDigitized (Exif IFD), DateTimeOriginal, DateTime (IFD0)   -> "exif"
//   2. a date (and maybe a time) in the file name                                             -> "filename"
//   3. a year (and maybe a month, day, season or holiday) in the folder names                 -> "folder"
//   4. File.lastModified, the last and uncertain source                                       -> "file"
//
// There is no Google Takeout sidecar on the phone (v1). Every export mirrors its Python namesake, camelCased, with
// the same arguments and return shapes; tests/golden/dates.json, written by tools/gen_parity_cases.py from dates.py
// itself, is replayed by tests/parity/run.mjs. Datetimes are [y, mo, d, h, mi, s] tuples and dates [y, m, d], naive
// local time, never parsed through Date. `today` ([y, m, d]) is dates.py's plausibility clock (a year up to today's
// + 1); it defaults to the device's local date.

import {
  RE_SPACE, addDays, daysInMonth, fold, foldMapped, isoDateTime, pyInt, pyLen, pySlice, pySplit, pyStrip, toOrdinal,
} from './pyrt.js';

// ---------------------------------------------------------------- tables

// The word tables and limits of dates.py. tests/dates.test.mjs checks that they equal the `dates` block of
// data/formats.json, which tools/gen_mobile_data.py writes from dates.py, so a desktop change fails CI here.
export const TABLES = Object.freeze({
  min_year: 1990,
  raw_min_year: 1900,
  raw_max_year: 2100,
  camera_max: 60,
  phone_makes: ['apple', 'google', 'honor', 'htc', 'huawei', 'lge', 'motorola', 'nokia', 'oneplus', 'oppo', 'realme',
    'samsung', 'sony ericsson', 'vivo', 'xiaomi', 'zte'],
  months: {
    ianuarie: 1, februarie: 2, martie: 3, aprilie: 4, mai: 5, iunie: 6, iulie: 7, august: 8, septembrie: 9,
    octombrie: 10, noiembrie: 11, decembrie: 12, ian: 1, feb: 2, febr: 2, mar: 3, mart: 3, apr: 4, iun: 6, iul: 7,
    aug: 8, sep: 9, sept: 9, oct: 10, noi: 11, nov: 11, dec: 12, january: 1, february: 2, march: 3, april: 4, may: 5,
    june: 6, july: 7, september: 9, october: 10, november: 11, december: 12, jan: 1, jun: 6, jul: 7,
  },
  guarded_months: ['mai', 'mar', 'march', 'may', 'noi'],
  not_a_month_before: ['acasa', 'aproape', 'bun', 'buna', 'bune', 'buni', 'cu', 'de', 'departe', 'devreme', 'din',
    'doi', 'frumoase', 'frumos', 'impreuna', 'in', 'la', 'mari', 'mici', 'mult', 'multa', 'multe', 'multi', 'noi',
    'patru', 'pe', 'putin', 'putine', 'recente', 'si', 'tarziu', 'toti', 'trei', 'vechi'],
  age_words: ['an', 'ani', 'luni'],
  seasons: {
    primavara: 'spring', spring: 'spring', vara: 'summer', summer: 'summer', toamna: 'autumn', autumn: 'autumn',
    fall: 'autumn', iarna: 'winter', winter: 'winter',
  },
  holiday_words: [
    [['craciun'], 'christmas'], [['christmas'], 'christmas'], [['xmas'], 'christmas'],
    [['revelion'], 'new_year'], [['anul', 'nou'], 'new_year'], [['new', 'year'], 'new_year'],
    [['new', 'years'], 'new_year'], [['nye'], 'new_year'],
    [['paste'], 'easter'], [['pasti'], 'easter'], [['pastele'], 'easter'], [['easter'], 'easter'],
    [['inviere'], 'easter'], [['florii'], 'palm_sunday'], [['rusalii'], 'pentecost'],
    [['1', 'mai'], 'may_day'], [['1', 'iunie'], 'children'], [['ziua', 'copilului'], 'children'],
    [['1', 'decembrie'], 'national'], [['ziua', 'nationala'], 'national'],
    [['8', 'martie'], 'women'], [['ziua', 'femeii'], 'women'], [['martisor'], 'martisor'], [['1', 'martie'], 'martisor'],
    [['sf', 'nicolae'], 'nicholas'], [['sfantul', 'nicolae'], 'nicholas'], [['mos', 'nicolae'], 'nicholas'],
    [['boboteaza'], 'epiphany'], [['sf', 'maria'], 'assumption'], [['sfanta', 'maria'], 'assumption'],
    [['halloween'], 'halloween'], [['valentine'], 'valentine'], [['valentines'], 'valentine'],
    [['dragobete'], 'dragobete'],
  ],
  fixed_holidays: {
    christmas: [[12, 24], [12, 26]], may_day: [[5, 1], [5, 1]], children: [[6, 1], [6, 1]],
    national: [[12, 1], [12, 1]], women: [[3, 8], [3, 8]], martisor: [[3, 1], [3, 1]], nicholas: [[12, 6], [12, 6]],
    epiphany: [[1, 6], [1, 6]], assumption: [[8, 15], [8, 15]], halloween: [[10, 31], [10, 31]],
    valentine: [[2, 14], [2, 14]], dragobete: [[2, 24], [2, 24]],
  },
  easter_offsets: { easter: [-1, 1], palm_sunday: [-7, -7], pentecost: [49, 50] },
  hint_precisions: ['day', 'days', 'month', 'season', 'year', 'years'],
  label_max: 60,
  label_trim: " \t-_.,/;:+&()[]{}'\"–—",
});

export const MIN_YEAR = TABLES.min_year;
export const HINT_PRECISIONS = TABLES.hint_precisions;

const PHONE_MAKES = new Set(TABLES.phone_makes);
const MONTHS = new Map(Object.entries(TABLES.months));
const GUARDED_MONTHS = new Set(TABLES.guarded_months);
const NOT_A_MONTH_BEFORE = new Set(TABLES.not_a_month_before);
const AGE_WORDS = new Set(TABLES.age_words);
const SEASONS = new Map(Object.entries(TABLES.seasons));
const FIXED_HOLIDAYS = new Map(Object.entries(TABLES.fixed_holidays));
const EASTER_OFFSETS = new Map(Object.entries(TABLES.easter_offsets));
const PREC_RANK = new Map(HINT_PRECISIONS.map((p, i) => [p, i]));

// ---------------------------------------------------------------- Python's regex classes

// Python's \d, \s, \w and \b on str patterns are Unicode-wide; JS's are ASCII (\s differs too). These stand in for
// them, always with the 'u' flag. [^\W\d_] (a letter run) is letters plus the non-decimal numbers.
const D = '\\p{Nd}';
const S = RE_SPACE;
const SP = RE_SPACE.slice(1, -1); // the class body, to merge into another class
const W = '[\\p{L}\\p{N}_]';
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const re = (src, flags = '') => new RegExp(src, `u${flags}`);

// ---------------------------------------------------------------- small helpers

function todayOf(today) {
  if (Array.isArray(today) && today.length >= 3) return today;
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()];
}

/** A plausible photo date: year MIN_YEAR .. today's year + 1 (cameras with a reset clock say 1970 or 2000-01-01). */
export function plausible(dt, today) {
  return Array.isArray(dt) && dt[0] >= MIN_YEAR && dt[0] <= todayOf(today)[0] + 1;
}

/** datetime(...) as a tuple, or null for an impossible date (Python's ValueError). Parts are whole numbers. */
function dateTimeOrNull(y, mo, d, h = 0, mi = 0, s = 0) {
  const parts = [y, mo, d, h, mi, s];
  if (!parts.every(Number.isInteger)) return null;
  if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
  if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return null;
  return parts;
}

/** dates._real: date(y, m, d) as [y, m, d], or null. */
function realDate(y, m, d) {
  const dt = dateTimeOrNull(y, m, d);
  return dt && dt.slice(0, 3);
}

/** A digit run (Unicode decimal digits, as Python's \d) as a number. */
const num = (v) => (typeof v === 'number' ? v : pyInt(v));

/** dates._make: a plausible datetime from digit strings, or null. */
function make(y, mo, d, h, mi, s, today) {
  const dt = dateTimeOrNull(num(y), num(mo), num(d), num(h), num(mi), num(s));
  return dt && plausible(dt, today) ? dt : null;
}

/** datetime.fromtimestamp(ms / 1000) without the fraction, in the device's local time; null out of range. */
function fromEpochMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return dateTimeOrNull(d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
}

const cmpDate = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const lastDay = (y, m) => [y, m, daysInMonth(y, m)];

/** bytes.decode('ascii', 'ignore') for byte-typed EXIF values (Uint8Array), else the value. */
function asciiIgnore(v) {
  if (!ArrayBuffer.isView(v)) return v;
  const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  let s = '';
  for (const c of b) if (c < 0x80) s += String.fromCharCode(c);
  return s;
}

/** bytes.decode('utf-8', 'replace') for byte-typed EXIF values (Uint8Array), else the value. */
function utf8Replace(v) {
  if (!ArrayBuffer.isView(v)) return v;
  return new TextDecoder('utf-8').decode(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
}

// ---------------------------------------------------------------- EXIF

const EXIF_RE = re(`(${D}{4})[:\\-/.](${D}{1,2})[:\\-/.](${D}{1,2})(?:[ T]+(${D}{1,2})[:.](${D}{1,2})(?:[:.](${D}{1,2}))?)?`);

function exifDateMatch(value) {
  const v = asciiIgnore(value);
  if (typeof v !== 'string') return null;
  return EXIF_RE.exec(pyStrip(pyStrip(v), '\0'));
}

/** '2024:07:14 10:22:31' (also '-' or '/' separators, subseconds, a trailing zone) -> a plausible datetime, else null. */
export function parseExifDatetime(value, today) {
  const m = exifDateMatch(value);
  if (!m) return null;
  return make(m[1], m[2], m[3], m[4] || 0, m[5] || 0, m[6] || 0, todayOf(today));
}

/** dates._parse_exif_raw: like parseExifDatetime, but any real date of 1900..2100 (a reset camera clock's 1980). */
export function parseExifRaw(value) {
  const m = exifDateMatch(value);
  if (!m) return null;
  const dt = dateTimeOrNull(...m.slice(1, 7).map((g) => (g ? pyInt(g) : 0)));
  return dt && dt[0] >= TABLES.raw_min_year && dt[0] <= TABLES.raw_max_year ? dt : null;
}

/** The four raw EXIF dates of a readMeta() result, in the desktop's fallback order. */
function exifDates(meta) {
  return (meta && meta.dates) || [null, null, null, null];
}

/** DateTimeOriginal, then DateTimeDigitized (Exif IFD), then DateTimeOriginal and DateTime (IFD0); null if none. */
export function takenFromExif(meta, today) {
  if (!meta) return null;
  const td = todayOf(today);
  for (const value of exifDates(meta)) {
    const dt = parseExifDatetime(value, td);
    if (dt) return dt;
  }
  return null;
}

const CONTROL_RE = /[\x00-\x1f\x7f]/g; // eslint-disable-line no-control-regex
const SPACE_RUN = re(`${S}+`, 'g');

function exifText(value) {
  const v = utf8Replace(value);
  if (typeof v !== 'string') return '';
  return pyStrip(v.replace(CONTROL_RE, ' ').replace(SPACE_RUN, ' '));
}

/**
 * [camera name, the maker part it starts with]. The name is Make + Model, at most 60 characters; the Make is dropped
 * when the Model already starts with it or with one of its words ('NIKON CORPORATION' + 'NIKON D3200' ->
 * ['NIKON D3200', 'NIKON']). ['', ''] when neither is there; the maker is '' when there is no Model.
 */
export function cameraParts(make, model) {
  const mk = exifText(make);
  const md = exifText(model);
  const cut = (s) => pyStrip(pySlice(s, 0, TABLES.camera_max));
  if (!md) return [cut(mk), ''];
  if (!mk) return [cut(md), ''];
  const foldedModel = fold(md);
  if (foldedModel === fold(mk) || foldedModel.startsWith(fold(mk) + ' ')) {
    const n = pySplit(mk).length;
    return [cut(md), pySplit(md).slice(0, n).join(' ')];
  }
  for (const w of pySplit(fold(mk))) {
    if (pyLen(w) > 2 && (foldedModel === w || foldedModel.startsWith(w + ' '))) return [cut(md), pySplit(md)[0]];
  }
  const name = cut(`${mk} ${md}`);
  return [name, name.startsWith(mk + ' ') ? mk : ''];
}

/** The camera name of cameraParts. */
export function cameraName(make, model) {
  return cameraParts(make, model)[0];
}

// Compact cameras that phone makers also sold (Samsung Digimax/WB/ES...): not phones. Applied to the folded Model.
const CAMERA_MODEL_RE = re(`${B}(?:digimax|kenox|vluu|nx${S}?${D}*|wb${S}?${D}+${W}*|es${D}+|pl${D}+|st${D}+|nv${D}+|`
  + `hz${D}+|ex${D}+|camera|cyber-?shot|dsc-${W}+|coolpix|powershot|finepix|lumix)${B}`);

/**
 * What a date fix needs from the EXIF: {raw: the camera clock's date (kept even when implausible, null when absent),
 * camera and make: cameraParts, phone: a phone took it (a GPS block, an OffsetTimeOriginal, or a phone maker's Make
 * with a Model that is not a compact camera)}.
 */
export function exifInfo(meta) {
  const out = { raw: null, camera: '', make: '', phone: false };
  if (!meta) return out;
  for (const value of exifDates(meta)) {
    const raw = parseExifRaw(value);
    if (raw) {
      out.raw = raw;
      break;
    }
  }
  const make = meta.make ?? null;
  const model = meta.model ?? null;
  [out.camera, out.make] = cameraParts(make, model);
  const foldedMake = fold(exifText(make));
  const phoneMake = PHONE_MAKES.has(foldedMake) || PHONE_MAKES.has(pySplit(foldedMake)[0] ?? '');
  out.phone = Boolean(meta.gps) || Boolean(exifText(meta.offsetTime ?? null))
    || (phoneMake && !CAMERA_MODEL_RE.test(fold(exifText(model))));
  return out;
}

// ---------------------------------------------------------------- file name

// Camera-counter names carry no date; never read one as a date even if its digits happen to look like one.
const NO_DATE_NAME = re(`^_?DSC[FN_]?${D}`, 'i');
const NAME_DATETIME = [
  // IMG_20241215_184807, VID_..., PXL_20241215_184807123, 20241215_184807, Screenshot_20241215-184807, IMG20241215184807
  re(`(?<!${D})(${D}{4})(${D}{2})(${D}{2})[_\\-. T]?(${D}{2})(${D}{2})(${D}{2})`, 'g'),
  // Screenshot 2024-12-15 at 18.48.07 [PM], 2024-12-15 18.48.07, signal-2024-12-15-184807, photo_2024-12-15_18-48-07
  re(`(?<!${D})(${D}{4})[-_.](${D}{2})[-_.](${D}{2})(?:${S}+at${S}+|${S}*[ _T\\-]${S}*)(${D}{1,2})[.:\\-_h]?(${D}{2})`
    + `[.:\\-_m]?(${D}{2})(?!${D})(?:${S}*([AaPp])\\.?[Mm](?!${W}))?`, 'g'),
];
// Unix seconds or milliseconds: 1702661287.jpg, FB_IMG_1702661287000.jpg, received_1702661287000.jpeg
const NAME_EPOCH = re(`^(?:FB_IMG_|received_)?(${D}{10})(${D}{3})?(?!${D})`, 'i');
const NAME_DATE = [
  re(`(?<!${D})(${D}{4})(${D}{2})(${D}{2})(?!${D})`, 'g'), // IMG-20241215-WA0001
  re(`(?<!${D})(${D}{4})[-_.](${D}{2})[-_.](${D}{2})(?!${D})`, 'g'), // 2024-12-15 (something)
];

/** os.path.splitext(os.path.basename(p))[0] (POSIX): the leading dots of a name are not an extension. */
function stemOf(p) {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  for (let i = 0; i < dot; i++) if (base[i] !== '.') return base.slice(0, dot);
  return base;
}

/** A date in a file name, as local time: [datetime, hasTime], date-only names get 12:00:00; [null, false] if none. */
export function takenFromName(name, today) {
  const td = todayOf(today);
  const stem = stemOf(String(name ?? ''));
  if (!stem || NO_DATE_NAME.test(stem)) return [null, false];
  for (const rx of NAME_DATETIME) {
    for (const m of stem.matchAll(rx)) {
      let hour = pyInt(m[4]);
      if (m.length > 7 && m[7]) { // 12-hour clock with AM/PM (macOS screenshots in some locales)
        if (hour < 1 || hour > 12) continue;
        hour = (hour % 12) + (m[7].toLowerCase() === 'p' ? 12 : 0);
      }
      const dt = make(m[1], m[2], m[3], hour, m[5], m[6], td);
      if (dt) return [dt, true];
    }
  }
  const e = NAME_EPOCH.exec(stem);
  if (e) {
    const dt = fromEpochMs(pyInt(e[1]) * 1000);
    if (plausible(dt, td)) return [dt, true];
  }
  for (const rx of NAME_DATE) {
    for (const m of stem.matchAll(rx)) {
      const dt = make(m[1], m[2], m[3], 12, 0, 0, td);
      if (dt) return [dt, false];
    }
  }
  return [null, false];
}

// ---------------------------------------------------------------- folder name

const SEP = `${S}*[-._/]${S}*`;
const NUMERIC = [
  ['ymd', re(`(?<!${D})(${D}{4})${SEP}(${D}{1,2})${SEP}(${D}{1,2})(?!${D})`, 'g')],
  ['dmy', re(`(?<!${D})(${D}{1,2})${SEP}(${D}{1,2})${SEP}(${D}{4})(?!${D})`, 'g')],
  ['ymd8', re(`(?<!${D})(${D}{4})(${D}{2})(${D}{2})(?!${D})`, 'g')],
  ['years', re(`(?<!${D})(${D}{4})${SEP}(${D}{4}|${D}{2})(?!${D})`, 'g')],
  ['ym', re(`(?<!${D})(${D}{4})${SEP}(${D}{1,2})(?!${D})`, 'g')],
  ['my', re(`(?<!${D})(${D}{1,2})${SEP}(${D}{4})(?!${D})`, 'g')],
  ['ym6', re(`(?<!${D})(${D}{4})(${D}{2})(?!${D})`, 'g')],
  ['y', re(`(?<!${D})(${D}{4})(?!${D})`, 'g')],
];
const MODEL_TAIL = /[a-z](?![a-z])/y; // one letter glued to the digits: a model number ("2000D")
const TOKEN_RE = re(`${D}+|[\\p{L}\\p{Nl}\\p{No}]+`, 'g');
const DIGITS = re(`^${D}+$`);
const GAP_DAY = re(`^[${SP}\\-./,]*$`);
const GAP_RANGE = re(`^${S}*[-–]${S}*$`);
const GAP_COMMA = re(`^${S}*,?${S}*$`);
const GAP_MONTHS = re(`^${S}*[-–/]${S}*$`);
const GAP_NEW_YEAR = re(`^[${SP}\\-_.,]*$`);
const DASH_RUN = re(`${S}*[-–]${S}*[-–](?:${S}*[-–])*${S}*`, 'g');

/** Orthodox Easter Sunday (Gregorian date) as [y, m, d]: Meeus' Julian algorithm + 13 days, valid 1900..2099. */
export function orthodoxEaster(y) {
  const a = y % 4;
  const b = y % 7;
  const c = y % 19;
  const d = (19 * c + 15) % 30;
  const e = (2 * a + 4 * b - d + 34) % 7;
  const month = Math.floor((d + e + 114) / 31);
  const day = (d + e + 114) % 31;
  return addDays([y, month, day + 1], 13);
}

function seasonRange(name, y) {
  if (name === 'spring') return [[y, 3, 1], [y, 5, 31]];
  if (name === 'summer') return [[y, 6, 1], [y, 8, 31]];
  if (name === 'autumn') return [[y, 9, 1], [y, 11, 30]];
  return [[y, 12, 1], lastDay(y + 1, 2)];
}

/** dates._holiday_range: [start, end] of a holiday in year y, or null where Python raises ValueError. */
function holidayRange(name, y, newYearBefore) {
  if (name === 'new_year') {
    const r = newYearBefore ? [realDate(y - 1, 12, 31), realDate(y, 1, 1)] : [realDate(y, 12, 31), realDate(y + 1, 1, 1)];
    return r[0] && r[1] ? r : null;
  }
  if (EASTER_OFFSETS.has(name)) {
    const easter = orthodoxEaster(y);
    const [lo, hi] = EASTER_OFFSETS.get(name);
    return [addDays(easter, lo), addDays(easter, hi)];
  }
  const [[m1, d1], [m2, d2]] = FIXED_HOLIDAYS.get(name);
  return [[y, m1, d1], [y, m2, d2]];
}

const overlaps = (a, b) => cmpDate(a[0], b[1]) <= 0 && cmpDate(b[0], a[1]) <= 0;

/** Everything one folder name says (SPEC §12.4 steps 1-5, 7): {years, result, refine, label}. */
function component(part, today) {
  const { text: folded, where } = foldMapped(part);
  const used = []; // folded spans consumed by a date (cut from the label)
  const yearOk = (y) => MIN_YEAR <= y && y <= today[0] + 1;

  // -- 2. numeric dates, first match wins
  let numeric = null; // ['day', date] | ['month', y, m] | ['years', y1, y2] | ['year', y] | ['archive']
  scan: for (const [kind, rx] of NUMERIC) {
    for (const m of folded.matchAll(rx)) {
      const g = m.slice(1).map(pyInt);
      let found = null;
      if (kind === 'ymd' || kind === 'ymd8') {
        const d = realDate(g[0], g[1], g[2]);
        found = d && yearOk(g[0]) ? ['day', d] : null;
      } else if (kind === 'dmy') {
        const d = realDate(g[2], g[1], g[0]);
        found = d && yearOk(g[2]) ? ['day', d] : null;
      } else if (kind === 'years') {
        const short = pyLen(m[2]) !== 4;
        let second = short ? Math.floor(g[0] / 100) * 100 + g[1] : g[1];
        if (short && g[1] <= 12) second = 0; // "2018-12" is a month, not two years
        if (yearOk(g[0]) && yearOk(second) && second - g[0] >= 1 && second - g[0] <= 3) {
          found = ['years', g[0], second];
        } else if (yearOk(g[0]) && yearOk(second) && second - g[0] > 3) {
          found = ['archive']; // "Poze 2010-2020" holds many years: it is not a hint for 2010
        }
      } else if (kind === 'ym' || kind === 'ym6') {
        found = yearOk(g[0]) && g[1] >= 1 && g[1] <= 12 ? ['month', g[0], g[1]] : null;
      } else if (kind === 'my') {
        found = yearOk(g[1]) && g[0] >= 1 && g[0] <= 12 ? ['month', g[1], g[0]] : null;
      } else {
        MODEL_TAIL.lastIndex = m.index + m[0].length;
        if (!MODEL_TAIL.test(folded)) found = yearOk(g[0]) ? ['year', g[0]] : null; // "Canon 2000D" is a camera
      }
      if (found) {
        numeric = found;
        used.push([m.index, m.index + m[0].length]);
        break scan;
      }
    }
  }
  if (numeric && numeric[0] === 'archive') numeric = null;

  // -- words and numbers outside the numeric date, in order
  const tokens = [...folded.matchAll(TOKEN_RE)].map((m) => [m[0], m.index, m.index + m[0].length]);
  const inside = (a, b) => used.some(([s, e]) => s <= a && b <= e);
  const gap = (a, b) => folded.slice(tokens[a][2], tokens[b][1]);
  const isYearToken = (k) => {
    const t = tokens[k][0];
    return pyLen(t) === 4 && DIGITS.test(t) && yearOk(pyInt(t));
  };
  const dayNumber = (k) => { // tokens[k] as a day of the month (1..31), unless an age word follows it ("1 an")
    const t = tokens[k][0];
    if (!DIGITS.test(t) || pyLen(t) > 2) return null;
    const v = pyInt(t);
    if (v < 1 || v > 31) return null;
    if (k + 1 < tokens.length && AGE_WORDS.has(tokens[k + 1][0])) return null;
    return v;
  };

  let words = {}; // {month: m} | {day: [m, d]} | {days: [[m1, d1], [m2, d2]]} (d2 0 = the month's last day)
  for (let k = 0; k < tokens.length; k++) {
    const [tok, s, e] = tokens[k];
    const month = MONTHS.get(tok);
    if (!month || inside(s, e)) continue;
    const prevDay = k > 0 && GAP_DAY.test(gap(k - 1, k)) ? dayNumber(k - 1) : null;
    const nextDay = k + 1 < tokens.length && GAP_DAY.test(gap(k, k + 1)) ? dayNumber(k + 1) : null;
    if (GUARDED_MONTHS.has(tok)) {
      const nearYear = (k > 0 && isYearToken(k - 1)) || (k + 1 < tokens.length && isYearToken(k + 1));
      if (!(nearYear || prevDay || nextDay)) continue;
      if (k + 1 < tokens.length && NOT_A_MONTH_BEFORE.has(tokens[k + 1][0])) continue;
    }
    const spans = [[s, e]];
    if (prevDay) {
      const first = k > 1 && GAP_RANGE.test(gap(k - 2, k - 1)) ? dayNumber(k - 2) : null;
      if (first && first < prevDay) { // "12-18 iulie"
        words = { days: [[month, first], [month, prevDay]] };
        spans.push([tokens[k - 2][1], tokens[k - 1][2]]);
      } else { // "24 mai", "24-mai"
        words = { day: [month, prevDay] };
        spans.push([tokens[k - 1][1], tokens[k - 1][2]]);
      }
    } else if (nextDay && k + 2 < tokens.length && isYearToken(k + 2) && GAP_COMMA.test(gap(k + 1, k + 2))) {
      words = { day: [month, nextDay] }; // "May 24, 2019"
      spans.push([tokens[k + 1][1], tokens[k + 1][2]]);
    } else if (k + 1 < tokens.length && MONTHS.get(tokens[k + 1][0]) && GAP_MONTHS.test(gap(k, k + 1))) {
      words = { days: [[month, 1], [MONTHS.get(tokens[k + 1][0]), 0]] }; // "iulie-august"
      spans.push([tokens[k + 1][1], tokens[k + 1][2]]);
    } else {
      words = { month };
    }
    used.push(...spans);
    break;
  }

  let season = null;
  for (const [tok, s, e] of tokens) {
    if (SEASONS.has(tok) && !inside(s, e)) {
      season = SEASONS.get(tok);
      used.push([s, e]);
      break;
    }
  }

  let holidays = [];
  let newYearBefore = false;
  const foldedTokens = tokens.map((t) => t[0]);
  for (let k = 0; k < tokens.length; k++) {
    for (const [ws, name] of TABLES.holiday_words) {
      const n = ws.length;
      if (k + n > tokens.length || !ws.every((w, i) => foldedTokens[k + i] === w)) continue;
      if (!holidays.includes(name)) holidays.push(name);
      used.push([tokens[k][1], tokens[k + n - 1][2]]);
      if (name === 'new_year' && k + n < tokens.length && isYearToken(k + n) && numeric && numeric[0] === 'year'
          && GAP_NEW_YEAR.test(gap(k + n - 1, k + n))) {
        newYearBefore = true; // "Revelion 2019": the night that ended 2018
      }
      k += n - 1;
      break;
    }
  }
  if (holidays.includes('christmas')) newYearBefore = false; // "Craciun Revelion 2018": the same winter
  let explicitMonth = null;
  if (numeric && numeric[0] === 'month') explicitMonth = numeric[2];
  else if (words.month !== undefined) explicitMonth = words.month;
  if (explicitMonth !== null && explicitMonth !== 4 && explicitMonth !== 5) {
    holidays = holidays.filter((h) => h !== 'easter' && h !== 'palm_sunday');
  }

  /** What the words add to year y (the component's own or a parent's): [start, end, precision], or null. */
  function refine(y) {
    if (words.day) {
      const d = realDate(y, ...words.day);
      if (d) return [d, d, 'day'];
    }
    if (words.days) {
      const [[m1, d1], [m2, d2]] = words.days;
      const y2 = m2 < m1 ? y + 1 : y;
      const start = realDate(y, m1, d1);
      const end = d2 === 0 ? lastDay(y2, m2) : realDate(y2, m2, d2);
      if (start && end) return [start, end, 'days'];
    }
    if (holidays.length) {
      const monthRange = explicitMonth !== null ? [[y, explicitMonth, 1], lastDay(y, explicitMonth)] : null;
      const ranges = [];
      for (const h of holidays) {
        const r = holidayRange(h, y, newYearBefore);
        if (!r) continue;
        if (monthRange === null || overlaps(r, monthRange) || h === 'easter' || h === 'palm_sunday') ranges.push(r);
      }
      if (ranges.length) {
        const start = ranges.map((r) => r[0]).reduce((a, b) => (cmpDate(b, a) < 0 ? b : a));
        const end = ranges.map((r) => r[1]).reduce((a, b) => (cmpDate(b, a) > 0 ? b : a));
        return [start, end, cmpDate(start, end) === 0 ? 'day' : 'days'];
      }
    }
    if (explicitMonth !== null) return [[y, explicitMonth, 1], lastDay(y, explicitMonth), 'month'];
    if (season) return [...seasonRange(season, y), 'season'];
    return null;
  }

  const hasWords = Object.keys(words).length > 0 || season !== null || holidays.length > 0;
  let years = null;
  let result = null;
  if (numeric) {
    if (numeric[0] === 'day') {
      const d = numeric[1];
      years = [d[0], d[0]];
      result = [d, d, 'day'];
    } else if (numeric[0] === 'month') {
      const [, y, mo] = numeric;
      years = [y, y];
      result = refine(y) || [[y, mo, 1], lastDay(y, mo), 'month'];
    } else if (numeric[0] === 'years') {
      years = [numeric[1], numeric[2]];
      const own = holidays.length || season === 'winter' ? refine(numeric[1]) : null;
      result = own || [[numeric[1], 1, 1], [numeric[2], 12, 31], 'years'];
    } else {
      const y = numeric[1];
      years = [y, y];
      result = refine(y) || [[y, 1, 1], [y, 12, 31], 'year'];
    }
  }

  // -- 7. the label: the name without the date parts, in its own spelling
  const cut = new Set();
  for (const [s, e] of used) for (let i = s; i < e; i++) cut.add(where[i]);
  let label = '';
  let i = 0;
  for (const ch of part) {
    if (!cut.has(i)) label += ch;
    i += ch.length;
  }
  label = pyStrip(label.replaceAll('_', ' ').replace(SPACE_RUN, ' '), TABLES.label_trim);
  label = label.replace(DASH_RUN, ' - '); // "a - - b" left by a cut date
  return { years, result, refine: hasWords ? refine : null, label: pyStrip(pySlice(label, 0, TABLES.label_max)) };
}

/**
 * The hint of a folder path, `parts` outermost first (the picked folder's own name, then each subfolder):
 * {start, end, precision, label, source_part} or null. The deepest folder that names a year decides; a deeper folder
 * without a year hands its month, day, season or holiday up to it ("2015/Iulie/Neptun" -> July 2015).
 */
export function folderHint(parts, today) {
  const td = todayOf(today);
  let carry = null;
  let carryLabel = '';
  const named = (parts || []).filter((p) => typeof p === 'string' && pyStrip(p));
  for (const part of named.reverse()) {
    const comp = component(part, td);
    if (comp.years === null) {
      if (carry === null && comp.refine !== null) carry = comp.refine;
      carryLabel = carryLabel || comp.label;
      continue;
    }
    let result = comp.result;
    if (carry !== null) {
      const deeper = carry(comp.years[0]);
      if (deeper && (result === null || PREC_RANK.get(deeper[2]) <= PREC_RANK.get(result[2]))) result = deeper;
    }
    if (result === null) return null;
    const [start, end, precision] = result;
    return { start, end, precision, label: comp.label || carryLabel, source_part: pySlice(pyStrip(part), 0, 200) };
  }
  return null;
}

/**
 * [taken, date_prec] an undated photo gets from a hint: a day at noon; the 15th for a month; the middle day of a range
 * of days (precision month) or of a season (precision year; a winter: 16 December of the year it starts in);
 * 1 July for one or more years.
 */
export function folderPlaceholder(hint) {
  const p = hint.precision;
  const [y, m, d] = hint.start;
  if (p === 'day') return [[y, m, d, 12, 0, 0], 'day'];
  if (p === 'days' || p === 'season') {
    const n = toOrdinal(hint.end) - toOrdinal(hint.start) + 1;
    let mid = addDays(hint.start, Math.floor(n / 2));
    if (p === 'season' && mid[0] !== y) mid = [y, 12, 16]; // a season prints only its year: "Iarna 2018" not "2019"
    return [[mid[0], mid[1], mid[2], 12, 0, 0], p === 'days' ? 'month' : 'year'];
  }
  if (p === 'month') return [[y, m, 15, 12, 0, 0], 'month'];
  return [[y, 7, 1, 12, 0, 0], 'year'];
}

/** [the picked folder's name] + the components of a photo's folder inside it: folderHint's `parts`. */
export function folderParts(relFolder, rootName = '') {
  const parts = rootName ? [rootName] : [];
  return parts.concat(String(relFolder || '').split(/[\\/]+/).filter(Boolean));
}

/** The placeholder date of folderHint (see folderPlaceholder), or null when no folder name has a year. */
export function takenFromFolder(relFolder, rootName = '', today) {
  const hint = folderHint(folderParts(relFolder, rootName), today);
  return hint ? folderPlaceholder(hint)[0] : null;
}

// ---------------------------------------------------------------- all together

/**
 * The photo's taken date on the phone: {taken, source, prec}. `exif` is readMeta()'s result (or null), `name` the
 * file name, `folder` and `rootName` the folder path inside a picked folder (empty for picker photos), `lastModified`
 * File.lastModified in ms. Sources in order: 'exif', 'filename', 'folder', then 'file' (lastModified: uncertain, the
 * UI marks it so). `prec` is 'day', or 'month' / 'year' for a folder placeholder; all three are null without a date.
 */
export function resolve({ exif = null, name = '', folder = '', rootName = '', lastModified = null, today } = {}) {
  const td = todayOf(today);
  let dt = takenFromExif(exif, td);
  if (dt) return { taken: dt, source: 'exif', prec: 'day' };
  [dt] = takenFromName(name || '', td);
  if (dt) return { taken: dt, source: 'filename', prec: 'day' };
  const hint = folderHint(folderParts(folder || '', rootName || ''), td);
  if (hint) {
    const [taken, prec] = folderPlaceholder(hint);
    return { taken, source: 'folder', prec };
  }
  if (lastModified !== null && lastModified !== undefined) {
    dt = fromEpochMs(lastModified);
    if (dt && plausible(dt, td)) return { taken: dt, source: 'file', prec: 'day' };
  }
  return { taken: null, source: null, prec: null };
}

/** The index's 'taken' string: local naive ISO with seconds ('2024-07-14T10:22:31'), or null. */
export function iso(dt) {
  return dt ? isoDateTime(dt) : null;
}
