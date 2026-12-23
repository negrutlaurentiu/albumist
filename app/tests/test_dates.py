import json
import os
import tempfile
import unittest
from datetime import date, datetime

from PIL import Image

from albumist import dates

NEXT_YEAR = datetime.now().year + 1
TOO_LATE = datetime.now().year + 2


def _exif_bytes(original=None, digitized=None, base=None):
    ex = Image.Exif()
    if base is not None:
        ex[dates.TAG_DATETIME] = base
    sub = ex.get_ifd(dates.EXIF_IFD)
    if original is not None:
        sub[dates.TAG_DATETIME_ORIGINAL] = original
    if digitized is not None:
        sub[dates.TAG_DATETIME_DIGITIZED] = digitized
    return ex.tobytes()


class NameTest(unittest.TestCase):
    CASES = [
        # name, expected local ISO or None, has_time
        ("IMG_20241215_184807.jpg", "2024-12-15T18:48:07", True),
        ("VID_20241215_184807.mp4.jpg", "2024-12-15T18:48:07", True),
        ("IMG-20241215-WA0001.jpg", "2024-12-15T12:00:00", False),
        ("PXL_20241215_184807123.jpg", "2024-12-15T18:48:07", True),
        ("PXL_20241215_184807123.MP.jpg", "2024-12-15T18:48:07", True),
        ("20241215_184807.jpg", "2024-12-15T18:48:07", True),
        ("IMG20241215184807.jpg", "2024-12-15T18:48:07", True),
        ("Screenshot 2024-12-15 at 18.48.07.png", "2024-12-15T18:48:07", True),
        ("Screenshot 2024-12-15 at 6.48.07 PM.png", "2024-12-15T18:48:07", True),
        ("Screenshot 2024-12-15 at 12.05.00 AM.png", "2024-12-15T00:05:00", True),
        ("Screenshot_20241215-184807.png", "2024-12-15T18:48:07", True),
        ("Screenshot_20241215-184807_Chrome.jpg", "2024-12-15T18:48:07", True),
        ("2024-12-15 18.48.07.jpg", "2024-12-15T18:48:07", True),
        ("signal-2024-12-15-184807.jpg", "2024-12-15T18:48:07", True),
        ("signal-2024-12-15-184807_002.jpeg", "2024-12-15T18:48:07", True),
        ("photo_2024-12-15_18-48-07.jpg", "2024-12-15T18:48:07", True),
        ("2024-12-15.jpg", "2024-12-15T12:00:00", False),
        ("Vacation 2024-12-15 beach.jpg", "2024-12-15T12:00:00", False),
        # no date
        ("DSC_0001.JPG", None, False),
        ("DSC_20190101.JPG", None, False),
        ("DSCF1234.jpg", None, False),
        ("IMG_1234.HEIC", None, False),
        ("holiday.jpg", None, False),
        ("", None, False),
        # implausible / invalid
        ("IMG_19850101_101010.jpg", None, False),
        (f"IMG_{TOO_LATE}0101_101010.jpg", None, False),
        ("IMG_20241315_101010.jpg", None, False),   # month 13
        ("IMG_20240230_101010.jpg", None, False),   # 30 February
        ("IMG_20240101_256161.jpg", "2024-01-01T12:00:00", False),  # time invalid -> date only
    ]

    def test_patterns(self):
        for name, expected, has_time in self.CASES:
            with self.subTest(name=name):
                dt, ht = dates.taken_from_name(name)
                self.assertEqual(dates.iso(dt), expected or None)
                if expected:
                    self.assertEqual(ht, has_time)

    def test_epoch_names(self):
        ts = int(datetime(2023, 12, 15, 18, 48, 7).timestamp())
        for name in (f"{ts}.jpg", f"FB_IMG_{ts}123.jpg", f"received_{ts}000.jpeg"):
            with self.subTest(name=name):
                dt, ht = dates.taken_from_name(name)
                self.assertEqual(dt, datetime(2023, 12, 15, 18, 48, 7))
                self.assertTrue(ht)

    def test_path_is_reduced_to_basename(self):
        self.assertEqual(dates.taken_from_name("a/b/IMG_20200102_030405.jpg")[0], datetime(2020, 1, 2, 3, 4, 5))


class FolderTest(unittest.TestCase):
    CASES = [
        ("2019 - 07 - Neptun", "2019-07-15T12:00:00"),
        ("2019-07", "2019-07-15T12:00:00"),
        ("2019_7 seaside", "2019-07-15T12:00:00"),
        ("Iulie 2019", "2019-07-15T12:00:00"),
        ("IULIE 2019", "2019-07-15T12:00:00"),
        ("July 2019", "2019-07-15T12:00:00"),
        ("2019 Decembrie", "2019-12-15T12:00:00"),
        ("Sept 2021 trip", "2021-09-15T12:00:00"),
        ("07-2019", "2019-07-15T12:00:00"),
        ("2019", "2019-07-01T12:00:00"),
        ("Trip 2019", "2019-07-01T12:00:00"),
        ("2019 - 2020", "2019-07-01T12:00:00"),
        ("2019-07-14 Party", "2019-07-14T12:00:00"),
        ("Photos/2018/03 - Spring", "2018-04-16T12:00:00"),  # the year of 2018, the season of "03 - Spring"
        ("2018/Iunie 2018/Day one", "2018-06-15T12:00:00"),
        ("2019 - 13 - Nope", "2019-07-01T12:00:00"),        # month 13: year only
        ("", None),
        ("Misc", None),
        ("1985", None),
        (str(TOO_LATE), None),
        ("Room 12345", None),
        ("Poze telefon 24 mai 2019", "2019-05-24T12:00:00"),  # the day in the name is kept
    ]

    def test_patterns(self):
        for folder, expected in self.CASES:
            with self.subTest(folder=folder):
                self.assertEqual(dates.iso(dates.taken_from_folder(folder)), expected)

    def test_root_name_is_the_outermost_folder(self):
        for rel, root, expected in [
            ("", "2010 Munte Rucar", "2010-07-01T12:00:00"),
            ("Ziua 1", "2010 Munte Rucar", "2010-07-01T12:00:00"),
            ("Iulie", "2015 Vacanta", "2015-07-15T12:00:00"),  # a month below the picked folder's year
            ("2016 Paste", "2010 Munte Rucar", "2016-05-01T12:00:00"),  # a deeper year replaces it
            ("", "Poze", None),
            ("", "", None),
        ]:
            with self.subTest(rel=rel, root=root):
                self.assertEqual(dates.iso(dates.taken_from_folder(rel, root)), expected)


TODAY = date(2026, 12, 23)


class FolderHintTest(unittest.TestCase):
    CASES = [
        # name, (start, end, precision, label) or None
        ("2010 Munte Rucar", ("2010-01-01", "2010-12-31", "year", "Munte Rucar")),
        ("2015 - 07 - Neptun", ("2015-07-01", "2015-07-31", "month", "Neptun")),
        ("2016 Diverse alina", ("2016-01-01", "2016-12-31", "year", "Diverse alina")),
        ("2018 - 12 Craciun Revelion Bacau", ("2018-12-24", "2019-01-01", "days", "Bacau")),
        ("Poze telefon 24 mai 2019", ("2019-05-24", "2019-05-24", "day", "Poze telefon")),
        ("24-mai-2019", ("2019-05-24", "2019-05-24", "day", "")),
        ("May 24, 2019", ("2019-05-24", "2019-05-24", "day", "")),
        ("12.07.2015", ("2015-07-12", "2015-07-12", "day", "")),
        ("2015-07-12 Botez", ("2015-07-12", "2015-07-12", "day", "Botez")),
        ("20150712", ("2015-07-12", "2015-07-12", "day", "")),
        ("201507", ("2015-07-01", "2015-07-31", "month", "")),
        ("07.2015", ("2015-07-01", "2015-07-31", "month", "")),
        ("12-18 iulie 2015 Mamaia", ("2015-07-12", "2015-07-18", "days", "Mamaia")),
        ("iulie-august 2015", ("2015-07-01", "2015-08-31", "days", "")),
        ("Vară 2012 mare", ("2012-06-01", "2012-08-31", "season", "mare")),
        ("Iarna 2015-2016", ("2015-12-01", "2016-02-29", "season", "")),
        ("Toamna 2014", ("2014-09-01", "2014-11-30", "season", "")),
        ("Paste 2016", ("2016-04-30", "2016-05-02", "days", "")),
        ("Paștele 2013", ("2013-05-04", "2013-05-06", "days", "")),
        ("Florii 2019", ("2019-04-21", "2019-04-21", "day", "")),
        ("Rusalii 2019", ("2019-06-16", "2019-06-17", "days", "")),
        ("Revelion 2019", ("2018-12-31", "2019-01-01", "days", "")),
        ("2018 Revelion", ("2018-12-31", "2019-01-01", "days", "")),
        ("Revelion 2018-2019", ("2018-12-31", "2019-01-01", "days", "")),
        ("Craciun 2005", ("2005-12-24", "2005-12-26", "days", "")),
        ("Sf. Nicolae 2017", ("2017-12-06", "2017-12-06", "day", "")),
        ("Ziua copilului 2016", ("2016-06-01", "2016-06-01", "day", "")),
        ("2016 - 07 Paste", ("2016-07-01", "2016-07-31", "month", "")),  # Easter is never in July
        ("2018-2019 Gradinita", ("2018-01-01", "2019-12-31", "years", "Gradinita")),
        ("2018-19 Gradinita", ("2018-01-01", "2019-12-31", "years", "Gradinita")),
        ("2018-12", ("2018-12-01", "2018-12-31", "month", "")),  # a month, not two years
        ("Nunta Ioana 2014", ("2014-01-01", "2014-12-31", "year", "Nunta Ioana")),
        # guards
        ("Mai multe poze 2016", ("2016-01-01", "2016-12-31", "year", "Mai multe poze")),
        ("Noi la mare 2015", ("2015-01-01", "2015-12-31", "year", "Noi la mare")),
        ("Poze Mai 2016", ("2016-05-01", "2016-05-31", "month", "Poze")),
        ("Matei 1 an 2018", ("2018-01-01", "2018-12-31", "year", "Matei 1 an")),
        ("Ana 2 ani mai 2018", ("2018-05-01", "2018-05-31", "month", "Ana 2 ani")),
        # the same words after the year: "more photos", "us at the seaside" are not May and November
        ("2018 mai multe poze", ("2018-01-01", "2018-12-31", "year", "mai multe poze")),
        ("2015 Noi la mare", ("2015-01-01", "2015-12-31", "year", "Noi la mare")),
        ("2019 Cele mai bune", ("2019-01-01", "2019-12-31", "year", "Cele mai bune")),
        ("2019 mai bune", ("2019-01-01", "2019-12-31", "year", "mai bune")),
        ("2019 Mai Grecia", ("2019-05-01", "2019-05-31", "month", "Grecia")),
        ("2015 noi", ("2015-11-01", "2015-11-30", "month", "")),
        ("Vara2015", ("2015-06-01", "2015-08-31", "season", "")),
        # an archive of many years is not its first year
        ("Poze 2010-2020", None), ("Arhiva 2005 - 2015", None), ("2018-2022", None), ("Poze 2010-20", None),
        # a camera model is not a year
        ("Canon 2000D", None), ("Poze Canon 2000D 2019", ("2019-01-01", "2019-12-31", "year", "Poze Canon 2000D")),
        # invalid dates fall back to what is real
        ("31.02.2015", ("2015-02-01", "2015-02-28", "month", "31")),
        ("2015-13-40", ("2015-01-01", "2015-12-31", "year", "13-40")),
        ("1985 Vacanta", None),
        (f"{TODAY.year + 2} Viitor", None),
        # no year: no hint
        ("Poze mare", None), ("DCIM", None), ("100FUJI", None), ("New folder (2)", None), ("Iulie", None),
    ]

    def test_table(self):
        for name, expected in self.CASES:
            with self.subTest(name=name):
                hint = dates.folder_hint([name], TODAY)
                got = hint and (hint.start.isoformat(), hint.end.isoformat(), hint.precision, hint.label)
                self.assertEqual(got, expected)

    def test_parent_rule(self):
        for parts, expected in [
            (["2015", "Iulie", "Neptun"], ("2015-07-01", "2015-07-31", "month", "Neptun", "2015")),
            (["2016", "Paste"], ("2016-04-30", "2016-05-02", "days", "", "2016")),
            (["2018", "Revelion"], ("2018-12-31", "2019-01-01", "days", "", "2018")),
            (["Poze", "2012", "Vara"], ("2012-06-01", "2012-08-31", "season", "", "2012")),
            (["2010 Munte Rucar", "Ziua 1"], ("2010-01-01", "2010-12-31", "year", "Munte Rucar", "2010 Munte Rucar")),
            (["2010", "2012 Mare"], ("2012-01-01", "2012-12-31", "year", "Mare", "2012 Mare")),
            (["Poze", "Iulie"], None),
            (["Poze 2010-2020", "Craciun"], None),
            (["Poze 2010-2020", "2014 Mare"], ("2014-01-01", "2014-12-31", "year", "Mare", "2014 Mare")),
        ]:
            with self.subTest(parts=parts):
                hint = dates.folder_hint(parts, TODAY)
                got = hint and (hint.start.isoformat(), hint.end.isoformat(), hint.precision, hint.label,
                                hint.source_part)
                self.assertEqual(got, expected)

    def test_orthodox_easter(self):
        table = {2000: (4, 30), 2001: (4, 15), 2002: (5, 5), 2003: (4, 27), 2004: (4, 11), 2005: (5, 1),
                 2006: (4, 23), 2007: (4, 8), 2008: (4, 27), 2009: (4, 19), 2010: (4, 4), 2011: (4, 24),
                 2012: (4, 15), 2013: (5, 5), 2014: (4, 20), 2015: (4, 12), 2016: (5, 1), 2017: (4, 16),
                 2018: (4, 8), 2019: (4, 28), 2020: (4, 19), 2021: (5, 2), 2022: (4, 24), 2023: (4, 16),
                 2024: (5, 5), 2025: (4, 20), 2026: (4, 12), 2027: (5, 2), 2028: (4, 16), 2029: (4, 8),
                 2030: (4, 28)}
        for y, (m, d) in table.items():
            with self.subTest(year=y):
                self.assertEqual(dates.orthodox_easter(y), date(y, m, d))
        for y, rusalii in ((2019, "2019-06-16"), (2016, "2016-06-19"), (2024, "2024-06-23")):
            with self.subTest(rusalii=y):
                self.assertEqual(dates.folder_hint([f"Rusalii {y}"], TODAY).start.isoformat(), rusalii)

    def test_placeholder(self):
        for name, expected in [
            ("24 mai 2019", ("2019-05-24T12:00:00", "day")),
            ("2018 - 12 Craciun Revelion", ("2018-12-28T12:00:00", "month")),  # 9 days: the 5th
            ("Paste 2016", ("2016-05-01T12:00:00", "month")),
            ("2015 - 07", ("2015-07-15T12:00:00", "month")),
            ("Vara 2012", ("2012-07-17T12:00:00", "year")),
            ("Iarna 2018", ("2018-12-16T12:00:00", "year")),  # never "2019" for a folder that says 2018
            ("Iarna 2015-2016", ("2015-12-16T12:00:00", "year")),
            ("2010 Munte", ("2010-07-01T12:00:00", "year")),
            ("2018-2019 Gradinita", ("2018-07-01T12:00:00", "year")),
        ]:
            with self.subTest(name=name):
                taken, prec = dates.folder_placeholder(dates.folder_hint([name], TODAY))
                self.assertEqual((dates.iso(taken), prec), expected)


class ExifTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def _jpeg(self, exif: bytes | None, name="x.jpg"):
        path = os.path.join(self.tmp.name, name)
        img = Image.new("RGB", (32, 24), (100, 120, 140))
        img.save(path, "JPEG", **({"exif": exif} if exif else {}))
        return path

    CASES = [
        ({"original": "2024:07:14 10:22:31"}, "2024-07-14T10:22:31"),
        ({"original": "2024:07:14 10:22:31", "digitized": "2020:01:01 00:00:00"}, "2024-07-14T10:22:31"),
        ({"digitized": "2023:05:06 07:08:09"}, "2023-05-06T07:08:09"),
        ({"base": "2022:02:03 04:05:06"}, "2022-02-03T04:05:06"),
        ({"original": "0000:00:00 00:00:00", "base": "2022:02:03 04:05:06"}, "2022-02-03T04:05:06"),
        ({"original": "1985:01:01 00:00:00"}, None),
        ({"original": f"{TOO_LATE}:01:01 00:00:00"}, None),
        ({"original": "garbage"}, None),
        ({}, None),
    ]

    def test_jpeg_exif(self):
        for kwargs, expected in self.CASES:
            with self.subTest(**kwargs):
                path = self._jpeg(_exif_bytes(**kwargs) if kwargs else None)
                with Image.open(path) as img:
                    self.assertEqual(dates.iso(dates.taken_from_exif(img)), expected)

    def test_parse_variants(self):
        for raw, expected in [
            ("2024:07:14 10:22:31", datetime(2024, 7, 14, 10, 22, 31)),
            (b"2024:07:14 10:22:31\x00", datetime(2024, 7, 14, 10, 22, 31)),
            ("2024-07-14 10:22:31.123+02:00", datetime(2024, 7, 14, 10, 22, 31)),
            ("2024:07:14", datetime(2024, 7, 14)),
            ("    ", None),
            (None, None),
            (12345, None),
        ]:
            with self.subTest(raw=raw):
                self.assertEqual(dates.parse_exif_datetime(raw), expected)

    def test_none_image(self):
        self.assertIsNone(dates.taken_from_exif(None))

    def test_heic_exif(self):
        try:
            from pillow_heif import register_heif_opener
        except ImportError:
            self.skipTest("pillow-heif not installed")
        register_heif_opener()
        path = os.path.join(self.tmp.name, "IMG_0001.HEIC")
        Image.new("RGB", (64, 48), (10, 200, 30)).save(path, "HEIF", quality=50,
                                                       exif=_exif_bytes(original="2024:03:01 08:09:10"))
        with Image.open(path) as img:
            self.assertEqual(dates.taken_from_exif(img), datetime(2024, 3, 1, 8, 9, 10))


class SidecarTest(unittest.TestCase):
    TS = datetime(2023, 9, 10, 11, 12, 13)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        dates._json_names.cache_clear()

    def _write(self, photo: str, sidecar: str | None, payload=None):
        d = tempfile.mkdtemp(dir=self.tmp.name)
        path = os.path.join(d, photo)
        with open(path, "wb") as fh:
            fh.write(b"x")
        if sidecar:
            if payload is None:
                payload = {"photoTakenTime": {"timestamp": str(int(self.TS.timestamp()))}}
            with open(os.path.join(d, sidecar), "w", encoding="utf-8") as fh:
                fh.write(payload if isinstance(payload, str) else json.dumps(payload))
        return path

    LONG = "A_really_long_file_name_that_google_takeout_cuts_short.jpg"
    FOUND = [
        ("IMG_1234.jpg", "IMG_1234.jpg.json"),
        ("IMG_1234.jpg", "IMG_1234.jpg.supplemental-metadata.json"),
        ("IMG_1234.jpg", "IMG_1234.jpg.supplemental-metad.json"),
        ("IMG_1234.jpg", "IMG_1234.jpg.suppl.json"),
        ("IMG_1234.jpg", "IMG_1234.json"),
        ("IMG_1234(1).jpg", "IMG_1234.jpg(1).json"),
        ("IMG_1234(2).jpg", "IMG_1234.jpg.supplemental-metadata(2).json"),
        ("IMG_1234-edited.jpg", "IMG_1234.jpg.json"),
        ("IMG_1234.JPG", "img_1234.jpg.json"),             # case differs
        (LONG, LONG[:46] + ".json"),
        ("Long_name_of_exactly_forty_chars_abc.jpeg", "Long_name_of_exactly_forty_chars_abc.jpeg.su.json"),
    ]

    def test_variants_found(self):
        for photo, sidecar in self.FOUND:
            with self.subTest(photo=photo, sidecar=sidecar):
                self.assertEqual(dates.taken_from_sidecar(self._write(photo, sidecar)), self.TS)

    NOT_FOUND = [
        ("IMG_1234.jpg", None, None),
        ("IMG_1234.jpg", "IMG_9999.jpg.json", None),
        ("IMG_1234.jpg", "IMG_1234.jpg.json", "{not json"),
        ("IMG_1234.jpg", "IMG_1234.jpg.json", {"creationTime": {"timestamp": "1700000000"}}),
        ("IMG_1234.jpg", "IMG_1234.jpg.json", {"photoTakenTime": {"timestamp": "0"}}),
        ("IMG_1234.jpg", "IMG_1234.jpg.json", {"photoTakenTime": {"timestamp": "abc"}}),
        ("IMG_1234.jpg", "IMG_1234.jpg.json", [1, 2, 3]),
    ]

    def test_missing_or_invalid(self):
        for photo, sidecar, payload in self.NOT_FOUND:
            with self.subTest(sidecar=sidecar, payload=payload):
                self.assertIsNone(dates.taken_from_sidecar(self._write(photo, sidecar, payload)))

    def test_candidates_order(self):
        c = dates.sidecar_candidates("IMG_1(1).jpg")
        self.assertEqual(c[0], "IMG_1.jpg(1).json")
        self.assertIn("IMG_1(1).jpg.json", c)
        self.assertEqual(len(c), len(set(c)))


class ResolveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        dates._json_names.cache_clear()

    def _file(self, rel: str, exif: bytes | None = None, mtime: datetime | None = None):
        path = os.path.join(self.tmp.name, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        Image.new("RGB", (16, 16)).save(path, "JPEG", **({"exif": exif} if exif else {}))
        if mtime:
            os.utime(path, (mtime.timestamp(), mtime.timestamp()))
        return path

    def _resolve(self, rel):
        path = os.path.join(self.tmp.name, *rel.split("/"))
        with Image.open(path) as img:
            dt, src = dates.resolve(path, rel, img)
        return dates.iso(dt), src

    def test_order(self):
        old = datetime(2015, 5, 5, 5, 5, 5)
        self._file("2019 - 07 - Sea/IMG_20200101_101010.jpg", _exif_bytes(original="2021:01:01 01:01:01"), old)
        self.assertEqual(self._resolve("2019 - 07 - Sea/IMG_20200101_101010.jpg"), ("2021-01-01T01:01:01", "exif"))

        p = self._file("2019 - 07 - Sea/IMG_20200102_101010.jpg", None, old)
        ts = int(datetime(2022, 2, 2, 2, 2, 2).timestamp())
        with open(p + ".json", "w") as fh:
            json.dump({"photoTakenTime": {"timestamp": str(ts)}}, fh)
        self.assertEqual(self._resolve("2019 - 07 - Sea/IMG_20200102_101010.jpg"), ("2022-02-02T02:02:02", "sidecar"))

        self._file("2019 - 07 - Sea/IMG_20200103_101010.jpg", None, old)
        self.assertEqual(self._resolve("2019 - 07 - Sea/IMG_20200103_101010.jpg"), ("2020-01-03T10:10:10", "filename"))

        self._file("2019 - 07 - Sea/DSC_0001.jpg", None, old)
        self.assertEqual(self._resolve("2019 - 07 - Sea/DSC_0001.jpg"), ("2019-07-15T12:00:00", "folder"))

        self._file("misc/DSC_0002.jpg", None, old)
        self.assertEqual(self._resolve("misc/DSC_0002.jpg"), ("2015-05-05T05:05:05", "file"))

    def test_implausible_everything(self):
        self._file("misc/DSC_0003.jpg", _exif_bytes(original="1980:01:01 00:00:00"), datetime(1975, 1, 1))
        self.assertEqual(self._resolve("misc/DSC_0003.jpg"), (None, None))

    def test_without_image(self):
        path = self._file("misc/IMG_20200103_101010.jpg", _exif_bytes(original="2021:01:01 01:01:01"))
        self.assertEqual(dates.resolve(path, "misc/IMG_20200103_101010.jpg", None)[1], "filename")

    def test_root_name_and_precision(self):
        path = self._file("DSC_0004.jpg", None, datetime(2015, 5, 5, 5, 5, 5))
        self.assertEqual(dates.resolve(path, "DSC_0004.jpg", None), (datetime(2015, 5, 5, 5, 5, 5), "file"))
        self.assertEqual(dates.resolve(path, "DSC_0004.jpg", None, "2010 Munte Rucar"),
                         (datetime(2010, 7, 1, 12), "folder"))
        self.assertEqual(dates.resolve_full(path, "DSC_0004.jpg", None, "Craciun 2005"),
                         (datetime(2005, 12, 25, 12), "folder", "month"))
        self.assertEqual(dates.resolve_full(path, "DSC_0004.jpg", None, "Poze"),
                         (datetime(2015, 5, 5, 5, 5, 5), "file", "day"))


def _camera_exif(make=None, model=None, original=None, base=None, gps=False, offset=None):
    ex = Image.Exif()
    if make is not None:
        ex[dates.TAG_MAKE] = make
    if model is not None:
        ex[dates.TAG_MODEL] = model
    if base is not None:
        ex[dates.TAG_DATETIME] = base
    sub = ex.get_ifd(dates.EXIF_IFD)
    if original is not None:
        sub[dates.TAG_DATETIME_ORIGINAL] = original
    if offset is not None:
        sub[dates.TAG_OFFSET_TIME_ORIGINAL] = offset
    if gps:
        ex.get_ifd(dates.GPS_IFD)[0] = b"\x02\x03\x00\x00"
    return ex.tobytes()


class ExifInfoTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def info(self, exif):
        path = os.path.join(self.tmp.name, "x.jpg")
        Image.new("RGB", (16, 16)).save(path, "JPEG", **({"exif": exif} if exif else {}))
        with Image.open(path) as img:
            return dates.exif_info(img)

    def test_camera_names(self):
        for make, model, expected, maker in [
            ("FUJIFILM", "FinePix S2980", "FUJIFILM FinePix S2980", "FUJIFILM"),
            ("Canon", "Canon PowerShot A480", "Canon PowerShot A480", "Canon"),
            ("NIKON CORPORATION", "NIKON D3200", "NIKON D3200", "NIKON"),
            ("  OLYMPUS\x00 IMAGING  CORP. ", "E-500\x00\x00", "OLYMPUS IMAGING CORP. E-500", "OLYMPUS IMAGING CORP."),
            ("OLYMPUS IMAGING CORP.", "FE-20", "OLYMPUS IMAGING CORP. FE-20", "OLYMPUS IMAGING CORP."),
            ("EASTMAN KODAK COMPANY", "KODAK EASYSHARE C140", "KODAK EASYSHARE C140", "KODAK"),
            ("Apple", "iPhone 6", "Apple iPhone 6", "Apple"),
            ("", "Galaxy S7", "Galaxy S7", ""),
            ("Canon", "", "Canon", ""),
            ("", "", "", ""),
            ("Make", "x" * 100, ("Make " + "x" * 100)[:60], "Make"),
        ]:
            with self.subTest(make=make, model=model):
                info = self.info(_camera_exif(make, model))
                self.assertEqual((info["camera"], info["make"]), (expected, maker))
                self.assertEqual(dates.camera_name(make, model), expected)
        self.assertEqual(self.info(None), {"raw": None, "camera": "", "make": "", "phone": False})

    def test_raw_date_kept_even_when_implausible(self):
        for kwargs, expected in [
            ({"original": "1980:01:01 00:00:10"}, datetime(1980, 1, 1, 0, 0, 10)),
            ({"original": "2010:01:01 00:03:12"}, datetime(2010, 1, 1, 0, 3, 12)),
            ({"original": "0000:00:00 00:00:00", "base": "2002:01:01 00:00:00"}, datetime(2002, 1, 1)),
            ({"original": "1850:01:01 00:00:00"}, None),
            ({"original": "garbage"}, None),
        ]:
            with self.subTest(**kwargs):
                self.assertEqual(self.info(_camera_exif(**kwargs))["raw"], expected)

    def test_phone_flags(self):
        for kwargs, phone in [
            ({"make": "FUJIFILM", "model": "FinePix S2980"}, False),
            ({"make": "FUJIFILM", "model": "FinePix S2980", "gps": True}, True),
            ({"make": "Canon", "model": "Canon EOS 600D", "offset": "+02:00"}, True),
            ({"make": "Apple", "model": "iPhone 6"}, True),
            ({"make": "samsung", "model": "SM-G960F"}, True),
            ({"make": "SAMSUNG", "model": "WB150F"}, False),   # a Samsung compact camera
            ({"make": "Sony Ericsson", "model": "K800i"}, True),
            ({"make": "LGE", "model": "Nexus 5"}, True),
            ({}, False),
        ]:
            with self.subTest(**kwargs):
                self.assertEqual(self.info(_camera_exif(**kwargs))["phone"], phone)


if __name__ == "__main__":
    unittest.main()
