import json
import os
import tempfile
import unittest
from datetime import datetime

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
        ("Photos/2018/03 - Spring", "2018-07-01T12:00:00"),  # deepest part with a year wins
        ("2018/Iunie 2018/Day one", "2018-06-15T12:00:00"),
        ("2019 - 13 - Nope", "2019-07-01T12:00:00"),        # month 13: year only
        ("", None),
        ("Misc", None),
        ("1985", None),
        (str(TOO_LATE), None),
        ("Room 12345", None),
    ]

    def test_patterns(self):
        for folder, expected in self.CASES:
            with self.subTest(folder=folder):
                self.assertEqual(dates.iso(dates.taken_from_folder(folder)), expected)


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


if __name__ == "__main__":
    unittest.main()
