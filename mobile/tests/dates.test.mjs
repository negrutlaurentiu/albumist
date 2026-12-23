// Unit tests for app/core/dates.js. The bulk of the behaviour (about 1,500 cases) is checked against dates.py itself
// by tests/parity/run.mjs; these tests cover what the goldens cannot: the word tables against the generated data, the
// device clock and time zone, byte-typed EXIF values, and inputs no Python caller would pass. Expected values were
// read from dates.py (Python 3.12) where a case is not self-evident.

// File.lastModified and epoch-second names are local time: pin a zone with a summer offset (+3) so a UTC slip shows.
process.env.TZ = 'Europe/Bucharest';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  TABLES, cameraParts, exifInfo, folderHint, folderPlaceholder, iso, orthodoxEaster, parseExifDatetime, plausible,
  resolve, takenFromExif, takenFromFolder, takenFromName,
} from '../app/core/dates.js';

const TODAY = [2026, 6, 15];
const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

test('the word tables and limits equal the dates block of data/formats.json (generated from dates.py)', () => {
  const data = JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')).dates;
  const sets = new Set(['phone_makes', 'guarded_months', 'not_a_month_before', 'age_words']);
  for (const [key, value] of Object.entries(TABLES)) {
    assert.ok(key in data, `formats.json dates has no ${key}`);
    const mine = sets.has(key) ? [...value].sort() : value;
    const theirs = sets.has(key) ? [...data[key]].sort() : data[key];
    assert.deepEqual(mine, theirs, `dates.js TABLES.${key} differs from dates.py: update the table`);
  }
});

test('resolve: EXIF, then the file name, then the folder names, then lastModified (uncertain "file")', () => {
  const exif = { dates: ['2024:07:14 10:22:31', null, null, null], make: 'Apple', model: 'iPhone 12', gps: true };
  const resetClock = { dates: ['1980:01:01 00:00:00', null, null, null], make: 'SAMSUNG', model: 'Digimax S600' };
  const july = Date.UTC(2023, 6, 1, 9, 30, 15); // 12:30:15 in Bucharest (EEST)
  const cases = [
    [{ exif, name: 'IMG_20190101_101010.jpg', folder: '2018', lastModified: july }, [2024, 7, 14, 10, 22, 31], 'exif', 'day'],
    [{ exif: resetClock, name: 'IMG_20190101_101010.jpg', lastModified: july }, [2019, 1, 1, 10, 10, 10], 'filename', 'day'],
    [{ name: 'IMG-20190305-WA0001.jpg', lastModified: july }, [2019, 3, 5, 12, 0, 0], 'filename', 'day'],
    [{ name: 'DSC_0001.JPG', folder: 'Iulie/Neptun', rootName: '2015', lastModified: july }, [2015, 7, 15, 12, 0, 0], 'folder', 'month'],
    [{ name: 'photo.jpg', folder: 'Craciun 2018' }, [2018, 12, 25, 12, 0, 0], 'folder', 'month'],
    [{ name: 'photo.jpg', folder: 'Diverse', rootName: 'Poze', lastModified: july }, [2023, 7, 1, 12, 30, 15], 'file', 'day'],
    [{ name: 'photo.jpg', lastModified: Date.UTC(1985, 0, 1) }, null, null, null], // implausible: before 1990
    [{ name: 'photo.jpg', lastModified: Date.UTC(2028, 0, 1) }, null, null, null], // after next year
    [{ name: 'photo.jpg', lastModified: Number.NaN }, null, null, null],
    [{ name: 'photo.jpg', lastModified: '1700000000000' }, null, null, null], // not a number: no date
    [{}, null, null, null],
  ];
  for (const [opts, taken, source, prec] of cases) {
    assert.deepEqual(resolve({ ...opts, today: TODAY }), { taken, source, prec }, JSON.stringify(opts));
  }
  assert.deepEqual(resolve(), { taken: null, source: null, prec: null });
});

test('lastModified and epoch-second names read as the device\'s local time, whole seconds', () => {
  const ms = Date.UTC(2024, 6, 14, 7, 22, 31) + 999; // 10:22:31.999 in Bucharest
  assert.deepEqual(resolve({ name: 'x.jpg', lastModified: ms, today: TODAY }).taken, [2024, 7, 14, 10, 22, 31]);
  // dates.py: datetime.fromtimestamp(1720941751) in Europe/Bucharest
  assert.deepEqual(takenFromName('FB_IMG_1720941751000.jpg', TODAY), [[2024, 7, 14, 10, 22, 31], true]);
});

test('without `today`, plausibility uses the device clock (a year up to next year)', () => {
  const year = new Date().getFullYear();
  assert.deepEqual(takenFromName(`IMG_${year + 1}0102_030405.jpg`), [[year + 1, 1, 2, 3, 4, 5], true]);
  assert.deepEqual(takenFromName(`IMG_${year + 2}0102_030405.jpg`), [null, false]);
  assert.equal(plausible([year + 1, 1, 1, 0, 0, 0]), true);
  assert.equal(plausible([1989, 12, 31, 23, 59, 59]), false);
  assert.equal(plausible(null), false);
  assert.notEqual(folderHint([`Vara ${year}`]), null);
});

test('byte-typed EXIF values read as Python bytes: dates as ASCII (ignore), text as UTF-8 (replace)', () => {
  assert.deepEqual(parseExifDatetime(bytes('2024:07:14 10:22:31\xff\0'), TODAY), [2024, 7, 14, 10, 22, 31]);
  const utf8 = new TextEncoder().encode('Ăpple');
  // dates.py: camera_parts("Ăpple".encode(), b"Model\xffX") == ("Ăpple Model�X", "Ăpple")
  assert.deepEqual(cameraParts(utf8, bytes('Model\xffX')), ['Ăpple Model�X', 'Ăpple']);
  const meta = { dates: [bytes('2019:05:06 07:08:09\0'), null, null, null], make: utf8, model: null, gps: false };
  assert.deepEqual(takenFromExif(meta, TODAY), [2019, 5, 6, 7, 8, 9]);
  // 'Ăpple' folds to 'apple', a phone maker (dates.py says the same)
  assert.deepEqual(exifInfo(meta), { raw: [2019, 5, 6, 7, 8, 9], camera: 'Ăpple', make: '', phone: true });
});

test('values no EXIF block holds are ignored, never thrown on', () => {
  for (const v of [null, undefined, 12345, {}, [], 'garbage', '0000:00:00 00:00:00']) {
    assert.equal(parseExifDatetime(v, TODAY), null, String(v));
  }
  assert.equal(takenFromExif(null, TODAY), null);
  assert.equal(takenFromExif({}, TODAY), null);
  assert.deepEqual(exifInfo(undefined), { raw: null, camera: '', make: '', phone: false });
  assert.deepEqual(cameraParts(7, null), ['', '']);
  for (const name of [null, undefined, '', '.jpg', 'noext.', 'DSC_20241215_184807.jpg']) {
    assert.deepEqual(takenFromName(name, TODAY), [null, false], String(name));
  }
});

test('Unicode digits and Romanian letters in decomposed form read as the desktop reads them', () => {
  assert.deepEqual(takenFromName('IMG_٢٠٢٤١٢١٥_١٨٤٨٠٧.jpg', TODAY), [[2024, 12, 15, 18, 48, 7], true]);
  assert.deepEqual(takenFromFolder('', 'Crăciun 2018'.normalize('NFD'), TODAY), [2018, 12, 25, 12, 0, 0]);
  assert.deepEqual(takenFromFolder('', 'Paște 2021'.normalize('NFD'), TODAY), [2021, 5, 2, 12, 0, 0]);
});

test('folder hints: days, ranges, Romanian holidays, Orthodox Easter, a month handed up, archives', () => {
  const cases = [ // parts -> [start, end, precision, label], placeholder [taken, prec]; null = no hint
    [['24 mai 2019'], [[2019, 5, 24], [2019, 5, 24], 'day', ''], [[2019, 5, 24, 12, 0, 0], 'day']],
    [['Nunta 12-13 iunie 2021'], [[2021, 6, 12], [2021, 6, 13], 'days', 'Nunta'], [[2021, 6, 13, 12, 0, 0], 'month']],
    [['Paște 2021'], [[2021, 5, 1], [2021, 5, 3], 'days', ''], [[2021, 5, 2, 12, 0, 0], 'month']],
    [['Rusalii 2024 Sinaia'], [[2024, 6, 23], [2024, 6, 24], 'days', 'Sinaia'], [[2024, 6, 24, 12, 0, 0], 'month']],
    [['Revelion 2019'], [[2018, 12, 31], [2019, 1, 1], 'days', ''], [[2019, 1, 1, 12, 0, 0], 'month']],
    [['Craciun Revelion 2018'], [[2018, 12, 24], [2019, 1, 1], 'days', ''], [[2018, 12, 28, 12, 0, 0], 'month']],
    [['2015', 'Iulie', 'Neptun'], [[2015, 7, 1], [2015, 7, 31], 'month', 'Neptun'], [[2015, 7, 15, 12, 0, 0], 'month']],
    [['Vara 2012'], [[2012, 6, 1], [2012, 8, 31], 'season', ''], [[2012, 7, 17, 12, 0, 0], 'year']],
    [['Mai multe poze 2018'], [[2018, 1, 1], [2018, 12, 31], 'year', 'Mai multe poze'], [[2018, 7, 1, 12, 0, 0], 'year']],
    [['Matei 1 an 2019'], [[2019, 1, 1], [2019, 12, 31], 'year', 'Matei 1 an'], [[2019, 7, 1, 12, 0, 0], 'year']],
    [['Poze 2010-2020'], null, null],
    [['Canon 2000D'], null, null],
    [['Poze', 'Diverse'], null, null],
  ];
  for (const [parts, want, placeholder] of cases) {
    const h = folderHint(parts, TODAY);
    if (want === null) {
      assert.equal(h, null, parts.join('/'));
      continue;
    }
    assert.deepEqual([h.start, h.end, h.precision, h.label], want, parts.join('/'));
    assert.deepEqual(folderPlaceholder(h), placeholder, parts.join('/'));
  }
  for (const parts of [null, undefined, [], [5, null, '   ']]) assert.equal(folderHint(parts, TODAY), null);
});

test('Orthodox Easter on known Sundays', () => {
  assert.deepEqual([2021, 2024, 2025, 2026].map(orthodoxEaster), [[2021, 5, 2], [2024, 5, 5], [2025, 4, 20], [2026, 4, 12]]);
});

test('iso() writes the photo index\'s taken string', () => {
  assert.equal(iso([2024, 7, 4, 9, 5, 1]), '2024-07-04T09:05:01');
  assert.equal(iso(null), null);
});
