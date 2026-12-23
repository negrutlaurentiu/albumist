import importlib.util
import os
import shutil
import tempfile
import unittest
from datetime import datetime

from PIL import Image, ImageDraw

from albumist import datefix, dates, library

TOOLS = os.path.join(os.path.dirname(__file__), "..", "..", "tools", "make_sample_photos.py")


def _exif(taken=None, orientation=1):
    ex = Image.Exif()
    if orientation != 1:
        ex[0x0112] = orientation
    if taken:
        ex.get_ifd(0x8769)[0x9003] = taken
    return ex.tobytes()


class LibraryCase(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.base, True)
        self.root = os.path.join(self.base, "library")
        os.makedirs(self.root)
        dates._json_names.cache_clear()

    def img(self, rel, size=(60, 40), colour=(200, 40, 40), fmt="JPEG", exif=None, mtime=None):
        path = os.path.join(self.root, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        Image.new("RGB", size, colour).save(path, fmt, **({"exif": exif} if exif else {}))
        if mtime:
            os.utime(path, (mtime.timestamp(), mtime.timestamp()))
        return path

    def by_rel(self, photos):
        return {p["rel"]: p for p in photos.values()}


class ScanTest(LibraryCase):
    def test_entry_shape_and_orientation(self):
        self.img("2024 Trip/IMG_1.jpg", (60, 40), exif=_exif("2024:07:14 10:22:31", orientation=6))
        self.img("2024 Trip/IMG_2.jpg", (60, 40), exif=_exif("2024:07:14 10:23:00", orientation=8))
        self.img("2024 Trip/IMG_3.jpg", (60, 40), exif=_exif("2024:07:14 10:24:00", orientation=3))
        self.img("square.png", (50, 51), fmt="PNG", mtime=datetime(2021, 6, 1, 8, 0, 0))
        photos = library.scan(self.root)
        rels = self.by_rel(photos)
        one = rels["2024 Trip/IMG_1.jpg"]
        self.assertRegex(one["id"], r"^p[0-9a-f]{11}$")
        self.assertEqual(set(one), {"id", "lib", "rel", "name", "folder", "w", "h", "orient", "taken", "date_source",
                                    "size", "mtime", "dup_of", "dhash", "date_prec", "taken_raw", "camera",
                                    "camera_make", "phone"})
        self.assertEqual((one["date_prec"], one["taken_raw"], one["camera"], one["camera_make"], one["phone"]),
                         ("day", "2024-07-14T10:22:31", "", "", False))
        self.assertEqual(one["lib"], "")  # a single-folder scan is the album's first folder
        self.assertEqual((one["w"], one["h"], one["orient"]), (40, 60, "portrait"))
        self.assertEqual((one["name"], one["folder"]), ("IMG_1.jpg", "2024 Trip"))
        self.assertEqual((one["taken"], one["date_source"]), ("2024-07-14T10:22:31", "exif"))
        self.assertEqual((rels["2024 Trip/IMG_2.jpg"]["w"], rels["2024 Trip/IMG_2.jpg"]["h"]), (40, 60))
        self.assertEqual(rels["2024 Trip/IMG_3.jpg"]["orient"], "landscape")
        sq = rels["square.png"]
        self.assertEqual((sq["folder"], sq["orient"], sq["date_source"]), ("", "square", "file"))
        self.assertEqual(sq["taken"], "2021-06-01T08:00:00")
        for pid, p in photos.items():
            self.assertEqual(pid, p["id"])

    def test_heic(self):
        path = os.path.join(self.root, "phone", "IMG_0001.HEIC")
        os.makedirs(os.path.dirname(path))
        Image.new("RGB", (40, 60), (0, 90, 200)).save(path, "HEIF", quality=50, exif=_exif("2024:02:03 04:05:06"))
        p = self.by_rel(library.scan(self.root))["phone/IMG_0001.HEIC"]
        self.assertEqual((p["w"], p["h"], p["orient"], p["date_source"]), (40, 60, "portrait", "exif"))

    def test_skips_hidden_system_unsupported_and_corrupt(self):
        self.img("ok.jpg")
        self.img(".hidden/a.jpg")
        self.img("._ok.jpg")
        self.img("__MACOSX/b.jpg")
        self.img("@eaDir/c.jpg")
        self.img("Old.photoslibrary/resources/d.jpg")
        self.img("notes.gif", fmt="GIF")
        with open(os.path.join(self.root, "Thumbs.db"), "wb") as fh:
            fh.write(b"x")
        with open(os.path.join(self.root, "broken.jpg"), "wb") as fh:
            fh.write(b"definitely not a jpeg" * 20)
        with self.assertLogs("albumist.library", level="WARNING") as logs:
            photos = library.scan(self.root)
        self.assertEqual(sorted(self.by_rel(photos)), ["ok.jpg"])
        self.assertTrue(any("broken.jpg" in line for line in logs.output))
        self.assertEqual(library.count_photos(self.root), 2)  # ok.jpg + broken.jpg (no decoding when counting)

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_symlinks_are_never_followed(self):
        outside = os.path.join(self.base, "outside")
        os.makedirs(outside)
        Image.new("RGB", (10, 10)).save(os.path.join(outside, "secret.jpg"))
        self.img("inside.jpg")
        os.symlink(outside, os.path.join(self.root, "linked-dir"))
        os.symlink(os.path.join(outside, "secret.jpg"), os.path.join(self.root, "linked.jpg"))
        self.assertEqual(sorted(self.by_rel(library.scan(self.root))), ["inside.jpg"])

    def test_missing_root_raises(self):
        with self.assertRaises(FileNotFoundError):
            library.scan(os.path.join(self.base, "nope"))
        with self.assertRaises(FileNotFoundError):
            library.count_photos(os.path.join(self.base, "nope"))

    def test_incremental_reuses_unchanged_entries(self):
        self.img("a.jpg", exif=_exif("2024:01:01 10:00:00"))
        path_b = self.img("b.jpg", exif=_exif("2024:01:02 10:00:00"))
        first = library.scan(self.root)
        known = {pid: dict(p, marker=True) for pid, p in first.items()}
        os.utime(path_b, (1_700_000_000, 1_700_000_000))  # b changed: new id, re-read
        self.img("c.jpg", exif=_exif("2024:01:03 10:00:00"))
        calls = []
        second = library.scan(self.root, known=known, progress=lambda d, t: calls.append((d, t)))
        rels = self.by_rel(second)
        self.assertTrue(rels["a.jpg"].get("marker"))
        self.assertNotIn("marker", rels["b.jpg"])
        self.assertNotIn("marker", rels["c.jpg"])
        self.assertEqual(calls[0], (0, 3))
        self.assertEqual(calls[-1], (3, 3))
        self.assertEqual(len(second), 3)

    def test_scan_speed_reads_headers_only(self):
        for i in range(30):
            self.img(f"many/IMG_{i:03d}.jpg", (1200, 800), exif=_exif(f"2024:01:01 10:{i:02d}:00"))
        start = datetime.now()
        self.assertEqual(len(library.scan(self.root)), 30)
        self.assertLess((datetime.now() - start).total_seconds(), 3.0)


class DuplicateTest(LibraryCase):
    def test_exact_copies_and_same_second_same_size(self):
        a = self.img("roll/IMG_1.jpg", (64, 48), exif=_exif("2024:01:01 10:00:00"))
        os.makedirs(os.path.join(self.root, "backup"))
        shutil.copyfile(a, os.path.join(self.root, "backup", "IMG_1.jpg"))
        # same taken second and size, different pixels and bytes (a re-encoded copy)
        self.img("roll/IMG_1 (edit).jpg", (64, 48), colour=(10, 10, 10), exif=_exif("2024:01:01 10:00:00"))
        # same second but a different size: not a duplicate
        self.img("roll/IMG_2.jpg", (48, 64), exif=_exif("2024:01:01 10:00:00"))
        # copies without any date: caught by size + fingerprint
        c = self.img("misc/scan.png", (30, 20), fmt="PNG")
        shutil.copyfile(c, os.path.join(self.root, "misc", "scan copy.png"))
        rels = self.by_rel(library.scan(self.root))
        # same date: the first in folder/name order stays ("backup" sorts before "roll")
        keep = rels["backup/IMG_1.jpg"]["id"]
        self.assertIsNone(rels["backup/IMG_1.jpg"]["dup_of"])
        self.assertEqual(rels["roll/IMG_1.jpg"]["dup_of"], keep)
        self.assertEqual(rels["roll/IMG_1 (edit).jpg"]["dup_of"], keep)
        self.assertIsNone(rels["roll/IMG_2.jpg"]["dup_of"])
        pair = [rels["misc/scan.png"], rels["misc/scan copy.png"]]
        self.assertEqual(sorted(p["dup_of"] is None for p in pair), [False, True])
        keep = next(p["id"] for p in pair if p["dup_of"] is None)
        self.assertEqual([p["dup_of"] for p in pair if p["dup_of"]], [keep])

    def test_placeholder_dates_are_not_duplicates(self):
        photos = {
            "pa": {"id": "pa", "rel": "2019 - 07/a.jpg", "name": "a.jpg", "folder": "2019 - 07", "w": 10, "h": 10,
                   "taken": "2019-07-15T12:00:00", "date_source": "folder", "size": 1},
            "pb": {"id": "pb", "rel": "2019 - 07/b.jpg", "name": "b.jpg", "folder": "2019 - 07", "w": 10, "h": 10,
                   "taken": "2019-07-15T12:00:00", "date_source": "folder", "size": 2},
            "pc": {"id": "pc", "rel": "IMG-20190715-WA0001.jpg", "name": "IMG-20190715-WA0001.jpg", "folder": "",
                   "w": 10, "h": 10, "taken": "2019-07-15T12:00:00", "date_source": "filename", "size": 3},
        }
        library.mark_duplicates(photos)
        self.assertEqual([p["dup_of"] for p in photos.values()], [None, None, None])

    def test_copy_at_the_root_and_in_a_dated_folder(self):
        # Two copies share their taken second; ordering them compares the root ("") with "2024 Vara". That once
        # raised TypeError inside mark_duplicates and failed the whole scan.
        self.img("IMG_1.jpg", exif=_exif("2024:07:01 10:00:00"))
        os.makedirs(os.path.join(self.root, "2024 Vara"))
        shutil.copy2(os.path.join(self.root, "IMG_1.jpg"), os.path.join(self.root, "2024 Vara", "IMG_1.jpg"))
        rels = self.by_rel(library.scan(self.root))
        self.assertIsNone(rels["IMG_1.jpg"]["dup_of"])
        self.assertEqual(rels["2024 Vara/IMG_1.jpg"]["dup_of"], rels["IMG_1.jpg"]["id"])

    def test_mark_duplicates_prefers_the_photos_the_album_has(self):
        def entry(pid, folder):
            return {"id": pid, "rel": f"{folder}/b.jpg", "name": "b.jpg", "folder": folder, "w": 10, "h": 10,
                    "taken": "2020-01-01T00:00:00", "date_source": "exif", "size": 1}
        photos = {"pa": entry("pa", "a"), "pb": entry("pb", "b"), "pc": entry("pc", "c")}
        for prefer, keep in [((), "pa"), (["pc"], "pc"), (["pc", "pb"], "pb"), (["nope"], "pa")]:
            with self.subTest(prefer=prefer):
                library.mark_duplicates(photos, prefer=prefer)
                self.assertEqual({i: p["dup_of"] for i, p in photos.items()},
                                 {i: (None if i == keep else keep) for i in photos})

    def patterned(self, rel, seed, exif=None):
        """Same pixel size for every seed, distinct content (and so a distinct fingerprint)."""
        path = os.path.join(self.root, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        im = Image.new("RGB", (60, 40), (seed * 37 % 256, 90, 200 - seed * 13 % 200))
        draw = ImageDraw.Draw(im)
        for k in range(4):
            x, y = (seed * 11 + k * 17) % 60, (seed * 7 + k * 13) % 40
            draw.rectangle([x, y, x + 9 + k * 4, y + 6 + seed % 7], fill=(255 - 40 * k, seed * 29 % 256, 50 * k))
        im.save(path, "JPEG", **({"exif": exif} if exif else {}))
        return path

    def test_a_date_fix_creates_no_duplicates_and_removes_none(self):
        for k in range(8):
            self.patterned(f"2010 Munte/DSCF{k + 1:04d}.JPG", k, _exif(f"2010:01:01 10:{k:02d}:00"))
        shutil.copy2(os.path.join(self.root, "2010 Munte", "DSCF0001.JPG"),
                     os.path.join(self.root, "2010 Munte", "DSCF0001 copy.JPG"))
        photos = library.scan(self.root)
        dups = {i: p["dup_of"] for i, p in photos.items() if p["dup_of"]}
        self.assertEqual(len(dups), 1)  # the real copy
        for rule in ({"kind": "set", "date": "2010-07", "only": "all"}, {"kind": "set", "date": "2010-07-14"},
                     {"kind": "shift", "seconds": 86400}):
            with self.subTest(rule=rule):
                fixes = {"rules": [dict(rule, lib="", folder="2010 Munte", camera=None)]}
                effective = datefix.apply(photos, fixes)
                self.assertEqual({i: p["dup_of"] for i, p in effective.items() if p["dup_of"]}, dups)
                again = {i: dict(p) for i, p in effective.items()}
                library.mark_duplicates(again)  # even fed the corrected dates, no two photos become copies
                self.assertEqual(len([p for p in again.values() if p["dup_of"]]), 1)

    def test_entries_without_camera_are_read_again_with_the_same_ids(self):
        self.patterned("2015/DSCF0001.JPG", 1, _exif("2015:07:12 10:00:00"))
        self.patterned("2015/DSCF0002.JPG", 2, _exif("2015:07:12 11:00:00"))
        first = library.scan(self.root)
        known = {}
        for i, p in first.items():
            entry = dict(p, taken="1999-01-01T00:00:00")  # a marker: a reused entry keeps it, a re-read one not
            if p["name"] == "DSCF0001.JPG":
                for key in ("camera", "taken_raw", "phone", "date_prec"):
                    entry.pop(key)
            known[i] = entry
        again = library.scan(self.root, known)
        self.assertEqual(set(again), set(first))
        rels = self.by_rel(again)
        self.assertEqual((rels["2015/DSCF0001.JPG"]["taken"], rels["2015/DSCF0001.JPG"]["taken_raw"]),
                         ("2015-07-12T10:00:00", "2015-07-12T10:00:00"))
        self.assertEqual(rels["2015/DSCF0002.JPG"]["taken"], "1999-01-01T00:00:00")

    def test_picked_folder_name_dates_undated_photos(self):
        self.root = os.path.join(self.base, "2010 Munte Rucar")
        os.makedirs(self.root)
        self.patterned("scan01.jpg", 1)
        self.patterned("Ziua 2/scan02.jpg", 2)
        rels = self.by_rel(library.scan(self.root))
        self.assertEqual([(rels[r]["taken"], rels[r]["date_source"], rels[r]["date_prec"])
                          for r in ("scan01.jpg", "Ziua 2/scan02.jpg")],
                         [("2010-07-01T12:00:00", "folder", "year")] * 2)

    def test_mark_duplicates_is_idempotent(self):
        photos = {
            "pb": {"id": "pb", "rel": "z/b.jpg", "name": "b.jpg", "folder": "z", "w": 10, "h": 10,
                   "taken": "2020-01-01T00:00:00", "date_source": "exif", "size": 1, "dup_of": "stale"},
            "pa": {"id": "pa", "rel": "a/b.jpg", "name": "b.jpg", "folder": "a", "w": 10, "h": 10,
                   "taken": "2020-01-01T00:00:00", "date_source": "exif", "size": 2, "dup_of": None},
        }
        library.mark_duplicates(photos)
        library.mark_duplicates(photos)
        self.assertEqual((photos["pa"]["dup_of"], photos["pb"]["dup_of"]), (None, "pa"))


class PathTest(LibraryCase):
    def test_abs_path_stays_inside(self):
        self.img("a/b.jpg")
        self.assertEqual(library.abs_path(self.root, {"rel": "a/b.jpg"}),
                         os.path.realpath(os.path.join(self.root, "a", "b.jpg")))
        for bad in ("../outside.jpg", "a/../../x.jpg", "/etc/passwd", "", "a//b.jpg", "./a/b.jpg", "a/\x00.jpg",
                    None, 5):
            with self.subTest(rel=bad):
                with self.assertRaises(ValueError):
                    library.abs_path(self.root, {"rel": bad})

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_abs_path_refuses_a_link_out(self):
        outside = os.path.join(self.base, "outside.jpg")
        Image.new("RGB", (10, 10)).save(outside)
        os.symlink(outside, os.path.join(self.root, "sneaky.jpg"))
        with self.assertRaises(ValueError):
            library.abs_path(self.root, {"rel": "sneaky.jpg"})


class ImageTest(LibraryCase):
    def test_thumb_is_upright_rgb_and_atomic(self):
        # stored 300x200 with orientation 6 -> upright 200x300; the red half is the stored LEFT side,
        # which ends up at the TOP after turning 90 degrees clockwise
        img = Image.new("RGB", (300, 200), (0, 0, 255))
        img.paste((255, 0, 0), (0, 0, 150, 200))
        path = os.path.join(self.root, "turned.jpg")
        img.save(path, "JPEG", exif=_exif(orientation=6))
        photo = self.by_rel(library.scan(self.root))["turned.jpg"]
        dest = os.path.join(self.base, "thumbs", photo["id"] + ".jpg")
        self.assertTrue(library.make_thumb(self.root, photo, dest, size=120))
        with Image.open(dest) as t:
            self.assertEqual((t.format, t.mode, t.size), ("JPEG", "RGB", (80, 120)))
            top, bottom = t.getpixel((40, 10)), t.getpixel((40, 110))
        self.assertGreater(top[0], 200)
        self.assertGreater(bottom[2], 200)
        self.assertEqual(os.listdir(os.path.dirname(dest)), [photo["id"] + ".jpg"])  # no temp file left

    def test_preview_never_enlarges_and_flattens_alpha(self):
        path = os.path.join(self.root, "logo.png")
        Image.new("RGBA", (40, 30), (0, 0, 0, 0)).save(path, "PNG")
        photo = self.by_rel(library.scan(self.root))["logo.png"]
        dest = os.path.join(self.base, "previews", "x.jpg")
        self.assertTrue(library.make_preview(self.root, photo, dest))
        with Image.open(dest) as t:
            self.assertEqual(t.size, (40, 30))
            self.assertEqual(t.getpixel((5, 5)), (255, 255, 255))

    def test_open_upright_converts_to_srgb(self):
        from PIL import ImageCms
        path = os.path.join(self.root, "lab.jpg")
        lab_ish = ImageCms.ImageCmsProfile(ImageCms.createProfile("LAB")).tobytes()
        Image.new("RGB", (20, 20), (120, 130, 140)).save(path, "JPEG", icc_profile=lab_ish)
        img = library.open_upright(path)  # an odd profile must not break opening
        self.assertEqual((img.mode, img.size), ("RGB", (20, 20)))
        self.assertNotIn("icc_profile", img.info)

    def test_failures_return_false(self):
        with open(os.path.join(self.root, "broken.jpg"), "wb") as fh:
            fh.write(b"junk" * 10)
        photo = {"id": "p0", "rel": "broken.jpg"}
        with self.assertLogs("albumist.library", level="WARNING"):
            self.assertFalse(library.make_thumb(self.root, photo, os.path.join(self.base, "t", "p0.jpg")))
        with self.assertLogs("albumist.library", level="WARNING"):
            self.assertFalse(library.make_thumb(self.root, {"rel": "../x.jpg"}, os.path.join(self.base, "t.jpg")))
        self.assertFalse(os.path.exists(os.path.join(self.base, "t", "p0.jpg")))

    def test_never_writes_inside_the_library(self):
        self.img("a.jpg")
        photo = self.by_rel(library.scan(self.root))["a.jpg"]
        with self.assertLogs("albumist.library", level="WARNING"):
            self.assertFalse(library.make_thumb(self.root, photo, os.path.join(self.root, "thumb.jpg")))
        self.assertEqual(sorted(os.listdir(self.root)), ["a.jpg"])


class SampleLibraryTest(unittest.TestCase):
    """tools/make_sample_photos.py writes what SPEC §9 lists, and a scan reads it the way §3.2 says."""

    def test_sample_library_round_trip(self):
        spec = importlib.util.spec_from_file_location("make_sample_photos", TOOLS)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        base = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, base, True)
        dest = os.path.join(base, "sample")
        records = mod.make_sample(dest, count=40, long_side=400)
        with self.assertRaises(FileExistsError):
            mod.make_sample(dest, count=40)
        with self.assertLogs("albumist.library", level="WARNING") as logs:
            photos = library.scan(dest)
        self.assertTrue(any("broken.jpg" in line for line in logs.output))
        rels = {p["rel"]: p for p in photos.values()}
        expected = {r["rel"]: r for r in records if r["kind"] != "corrupt"}
        self.assertEqual(set(rels), set(expected))
        self.assertEqual(len(rels), 40)
        for rel, r in expected.items():
            with self.subTest(rel=rel):
                self.assertEqual(rels[rel]["date_source"], r["source"])
                self.assertEqual(rels[rel]["taken"], r["taken"])
        self.assertEqual(sum(1 for p in photos.values() if p["dup_of"]), 2)
        self.assertEqual({p["orient"] for p in photos.values()}, {"portrait", "landscape", "square"})
        low = rels["Camera/IMG_0400.jpg"]
        self.assertEqual((low["w"], low["h"]), (400, 300))
        turned = rels["Camera/IMG_0601.jpg"]
        self.assertEqual(turned["orient"], "portrait")
        months = {p["taken"][:7] for p in photos.values()}
        self.assertGreaterEqual(len(months), 8)


if __name__ == "__main__":
    unittest.main()
