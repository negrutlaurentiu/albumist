"""cloud_import: the import root, archive inspection and the hardened extraction (synthetic archives only)."""

import errno
import hashlib
import io
import json
import os
import random
import shutil
import stat
import tarfile
import tempfile
import threading
import time
import unicodedata
import unittest
import zipfile
from datetime import datetime
from unittest import mock

from albumist import cloud_import as ci
from albumist import dates

NOW = datetime(2026, 12, 23, 16, 40)


def photo_bytes(tag: str, size: int = 600) -> bytes:
    """Bytes that look like a JPEG start; extraction never decodes them."""
    body = hashlib.sha256(tag.encode()).digest()
    return (b"\xff\xd8\xff\xe0" + body * (size // len(body) + 1))[:size]


def sidecar(ts: int, title: str = "x") -> bytes:
    return json.dumps({"title": title, "photoTakenTime": {"timestamp": str(ts)}}).encode()


def make_zip(path, members, compression=zipfile.ZIP_DEFLATED):
    """members: (name, bytes) or (ZipInfo, bytes)."""
    with zipfile.ZipFile(path, "w", compression) as zf:
        for name, data in members:
            zf.writestr(name, data)
    return path


def make_tgz(path, members):
    """members: (name, bytes) for files, or a ready tarfile.TarInfo (links, devices) with None."""
    with tarfile.open(path, "w:gz") as tf:
        for name, data in members:
            if isinstance(name, tarfile.TarInfo):
                tf.addfile(name)
                continue
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mtime = 1_600_000_000
            tf.addfile(info, io.BytesIO(data))
    return path


def snapshot(root):
    """Every path under root (links not followed): files with their size and mtime, folders by type only (a folder's
    mtime moves when the import folder inside it is created or removed)."""
    out = {}
    for folder, dirs, files in os.walk(root):
        for name in dirs + files:
            p = os.path.join(folder, name)
            st = os.lstat(p)
            kind = stat.S_IFMT(st.st_mode)
            out[p] = (kind,) if kind == stat.S_IFDIR else (kind, st.st_size, st.st_mtime_ns)
    return out


def fingerprint(path):
    st = os.stat(path)
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest(), st.st_size, st.st_mtime_ns


class Case(unittest.TestCase):
    def setUp(self):
        self.base = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.base, True)
        self.home = os.path.join(self.base, "home")
        self.downloads = os.path.join(self.home, "Downloads")
        os.makedirs(os.path.join(self.home, "Pictures"))
        os.makedirs(self.downloads)
        self.dest = ci.import_root("takeout", NOW, home=self.home, env={})
        dates._json_names.cache_clear()

    def archive(self, name):
        return os.path.join(self.downloads, name)

    def files_in(self, root=None):
        root = root or self.dest
        out = []
        for folder, _dirs, files in os.walk(root):
            out += [os.path.relpath(os.path.join(folder, f), root).replace(os.sep, "/") for f in files]
        return sorted(out)

    def extract_checked(self, archives, **kw):
        """extract(), asserting that nothing changed outside the import folder and the archives are untouched."""
        before = snapshot(self.base)
        prints = {a: fingerprint(a) for a in archives}
        try:
            return ci.extract(archives, self.dest, **kw)
        finally:
            after = snapshot(self.base)
            for p, meta in after.items():
                if p not in before or before[p] != meta:
                    inside = os.path.commonpath([p, self.dest]) == self.dest
                    self.assertTrue(inside or p == self.dest, f"written outside the import folder: {p}")
            for p in before:
                if p not in after:
                    self.assertEqual(os.path.commonpath([p, self.dest]), self.dest, f"removed: {p}")
            for a, fp in prints.items():
                self.assertEqual(fingerprint(a), fp, f"source archive changed: {a}")


class ImportRootTest(Case):
    def test_new_empty_folder_under_pictures(self):
        self.assertEqual(self.dest, os.path.join(self.home, "Pictures", "Albumist Imports", "takeout-20261223-1640"))
        self.assertTrue(os.path.isdir(self.dest))
        self.assertEqual(os.listdir(self.dest), [])

    def test_same_minute_gets_its_own_folder(self):
        second = ci.import_root("takeout", NOW, home=self.home, env={})
        self.assertEqual(os.path.basename(second), "takeout-20261223-1640 (2)")
        self.assertNotEqual(second, self.dest)

    def test_source_word_cannot_steer_the_path(self):
        folder = ci.import_root("../../Library/x", NOW, home=self.home, env={})
        self.assertEqual(os.path.dirname(folder), os.path.join(self.home, "Pictures", "Albumist Imports"))
        self.assertEqual(os.path.basename(folder), "library-x-20261223-1640")

    def test_never_inside_a_photo_folder_a_sync_folder_or_the_data_dir(self):
        pictures = os.path.join(self.home, "Pictures")
        fallback = os.path.join(self.home, "Albumist Imports")
        cases = [
            ("album folder is Pictures", {"avoid": [pictures]}, fallback),
            ("album entry as a dict", {"avoid": [{"key": "a", "path": pictures}]}, fallback),
            ("Pictures redirected into OneDrive", {"env": {"OneDriveConsumer": pictures}}, fallback),
            ("whole home in OneDrive", {"env": {"OneDrive": self.home}}, None),
            ("photo folder is the home", {"avoid": [self.home]}, None),
            ("custom data dir under Pictures", {"avoid": [os.path.join(pictures, "data")]},
             os.path.join(pictures, "Albumist Imports")),
        ]
        for label, kw, expected in cases:
            with self.subTest(label):
                kw.setdefault("env", {})
                if expected is None:
                    with self.assertRaises(ci.ArchiveError) as ctx:
                        ci.imports_base(home=self.home, **kw)
                    self.assertEqual(ctx.exception.key, "import_root_unavailable")
                else:
                    self.assertEqual(ci.imports_base(home=self.home, **kw), expected)

    def test_data_dir_is_avoided(self):
        with mock.patch.object(ci.paths, "data_dir", return_value=os.path.join(self.home, "Pictures")):
            self.assertEqual(ci.imports_base(home=self.home, env={}), os.path.join(self.home, "Albumist Imports"))

    def test_imports_folder_linked_into_a_sync_folder_is_refused(self):
        target = os.path.join(self.home, "Dropbox", "imports")
        os.makedirs(target)
        link_parent = os.path.join(self.base, "home2", "Pictures")
        os.makedirs(link_parent)
        home2 = os.path.dirname(link_parent)
        os.makedirs(os.path.join(home2, "Dropbox"))
        os.symlink(os.path.join(home2, "Dropbox"), os.path.join(link_parent, "Albumist Imports"))
        self.assertEqual(ci.imports_base(home=home2, env={}), os.path.join(home2, "Albumist Imports"))

    def test_discard_import_removes_only_an_import_folder(self):
        with open(os.path.join(self.dest, "IMG.jpg"), "wb") as fh:
            fh.write(b"x")
        pictures = os.path.join(self.home, "Pictures")
        stray = os.path.join(pictures, "Albumist Imports", "my photos")
        os.makedirs(stray)
        elsewhere = os.path.join(self.home, "takeout-20261223-1640")
        os.makedirs(elsewhere)
        for folder in (pictures, stray, elsewhere, os.path.join(pictures, "Albumist Imports")):
            with self.subTest(folder=os.path.basename(folder)):
                self.assertFalse(ci.discard_import(folder))
                self.assertTrue(os.path.isdir(folder))
        self.assertTrue(ci.discard_import(self.dest))
        self.assertFalse(os.path.exists(self.dest))


class NamesTest(unittest.TestCase):
    def test_safe_segments(self):
        nfd = unicodedata.normalize("NFD", "Ţară")
        cases = [
            ("Takeout/Google Photos/A/IMG.jpg", False, ("Takeout", "Google Photos", "A", "IMG.jpg")),
            ("a\\b\\c.jpg", False, ("a", "b", "c.jpg")),
            ("./a//b/./c.jpg", False, ("a", "b", "c.jpg")),
            (f"{nfd}/x.jpg", False, ("Ţară", "x.jpg")),
            ('x/a:b/c<d>|e?.jpg', False, ("x", "a_b", "c_d__e_.jpg")),
            ("IMG.jpg:Zone.Identifier", False, ("IMG.jpg_Zone.Identifier",)),
            ("a:b/c.jpg", False, None),
            ("tab\there.jpg", False, ("tab_here.jpg",)),
            ("CON.jpg", True, ("_CON.jpg",)),
            ("Album./x.jpg ", True, ("Album_", "x.jpg_")),
            ("CON.jpg", False, ("CON.jpg",)),
            ("../evil.jpg", False, None),
            ("a/../../evil.jpg", False, None),
            ("a/..", False, None),
            ("/etc/evil.jpg", False, None),
            ("\\\\server\\share\\evil.jpg", False, None),
            ("C:\\Windows\\evil.jpg", False, None),
            ("c:evil.jpg", False, None),
            ("a\x00b.jpg", False, None),
            ("", False, None),
            ("x" * 256 + ".jpg", False, None),
            ("/".join(["d"] * 70) + "/x.jpg", False, None),
        ]
        for raw, windows, expected in cases:
            with self.subTest(raw=raw[:40], windows=windows):
                self.assertEqual(ci.safe_segments(raw, windows=windows), expected)

    def test_missing_parts(self):
        cases = [
            (["takeout-20261223T101112Z-001.zip", "takeout-20261223T101112Z-002.zip"], []),
            (["takeout-20261223T101112Z-001.zip", "takeout-20261223T101112Z-003.zip"],
             ["takeout-20261223T101112Z-002.zip"]),
            (["takeout-20261223T101112Z-3-002.tgz"], ["takeout-20261223T101112Z-3-001.tgz"]),
            (["takeout-20261223T101112Z-001 (1).zip", "takeout-20261223T101112Z-002.zip"], []),
            (["iCloud Photos Part 1 of 3.zip"], ["iCloud Photos Part 2 of 3.zip", "iCloud Photos Part 3 of 3.zip"]),
            (["iCloud Photos.zip", "family.zip"], []),
        ]
        for names, expected in cases:
            with self.subTest(names=names):
                self.assertEqual(ci.missing_parts([os.path.join("/x", n) for n in names]), expected)


class TakeoutPair:
    """Two Takeout parts where every sidecar sits in the OTHER part than its photo, in both sidecar spellings and
    the truncated forms."""
    LONG = "PXL_20200815_123456789.PORTRAIT.ORIGINAL.jpg"      # 44 characters: its sidecar name gets cut
    TS = {"IMG_1.jpg": 1_565_870_400, "IMG_2.jpg": 1_566_043_200, "IMG_3.jpg": 1_566_129_600, LONG: 1_597_490_000}

    @classmethod
    def members(cls, product="Google Photos"):
        root = f"Takeout/{product}"
        part1 = [(f"{root}/Vacanta 2019/IMG_1.jpg", photo_bytes("1")),
                 (f"{root}/Vacanta 2019/IMG_2.jpg", photo_bytes("2")),
                 (f"{root}/Vacanta 2019/metadata.json", b'{"title": "Vacanta 2019"}'),
                 (f"{root}/Photos from 2020/{cls.LONG}.supplemental-metadata"[:len(root) + 18 + 46] + ".json",
                  sidecar(cls.TS[cls.LONG])),
                 ("Takeout/archive_browser.html", b"<html></html>")]
        part2 = [(f"{root}/Vacanta 2019/IMG_1.jpg.json", sidecar(cls.TS["IMG_1.jpg"])),
                 (f"{root}/Vacanta 2019/IMG_2.jpg.supplemental-metadata.json", sidecar(cls.TS["IMG_2.jpg"])),
                 (f"{root}/Vacanta 2019/IMG_3.jpg", photo_bytes("3")),
                 (f"{root}/Vacanta 2019/IMG_3.jpg.supplemental-metad.json", sidecar(cls.TS["IMG_3.jpg"])),
                 (f"{root}/Photos from 2020/{cls.LONG}", photo_bytes("long"))]
        return part1, part2


class InspectTest(Case):
    def test_takeout_parts_from_the_central_directory_only(self):
        part1, part2 = TakeoutPair.members()
        a = make_zip(self.archive("takeout-20261223T101112Z-001.zip"), part1)
        b = make_zip(self.archive("takeout-20261223T101112Z-003.zip"), part2)
        with mock.patch.object(zipfile.ZipFile, "open", side_effect=AssertionError("member data read")):
            info = ci.inspect_archives([a, b])
        self.assertEqual(info["kind"], "takeout")
        self.assertEqual(info["photos"], 4)
        self.assertEqual(info["sidecars"], 4)
        self.assertEqual(info["missing_parts"], ["takeout-20261223T101112Z-002.zip"])
        self.assertEqual(info["bytes"], sum(len(d) for n, d in part1 + part2
                                            if os.path.basename(n) != "metadata.json" and not n.endswith(".html")))
        self.assertFalse(info["estimated"])
        self.assertEqual(os.listdir(self.dest), [])

    def test_icloud_zip_is_a_plain_zip(self):
        a = make_zip(self.archive("iCloud Photos Part 1 of 2.zip"),
                     [("iCloud Photos/IMG_0001.HEIC", photo_bytes("h")), ("iCloud Photos/IMG_0002.JPG", photo_bytes("j")),
                      ("iCloud Photos/IMG_0003.MOV", b"\0\0\0\x18ftypqt  " + b"m" * 100)])
        info = ci.inspect_archives([a])
        self.assertEqual((info["kind"], info["photos"], info["videos"]), ("zip", 2, 1))
        self.assertEqual(info["missing_parts"], ["iCloud Photos Part 2 of 2.zip"])
        self.assertEqual(ci.inspect_archives([a], videos=False)["videos"], 0)

    def test_unreadable_archives(self):
        not_zip = self.archive("photos.zip")
        with open(not_zip, "wb") as fh:
            fh.write(b"this is not an archive at all")
        good = make_zip(self.archive("good.zip"), [("a.jpg", photo_bytes("a"))])
        truncated = self.archive("truncated.zip")
        with open(good, "rb") as src, open(truncated, "wb") as out:
            out.write(src.read()[:-30])
        tgz = make_tgz(self.archive("takeout-20261223T101112Z-001.tgz"), [("Takeout/a.jpg", photo_bytes("a") * 50)])
        cut_tgz = self.archive("cut.tgz")
        with open(tgz, "rb") as src, open(cut_tgz, "wb") as out:
            out.write(src.read()[:-12])
        for path in (not_zip, truncated, cut_tgz, self.archive("absent.zip")):
            with self.subTest(os.path.basename(path)):
                with self.assertRaises(ci.ArchiveError) as ctx:
                    ci.inspect_archives([path])
                self.assertEqual(ctx.exception.key, "archive_unreadable")

    def test_member_count_cap_is_checked_before_parsing_the_directory(self):
        a = make_zip(self.archive("many.zip"), [(f"p/{i}.jpg", b"x") for i in range(6)])
        with mock.patch.object(ci, "MAX_MEMBERS", 5), \
                mock.patch.object(zipfile, "ZipFile", side_effect=AssertionError("directory parsed")):
            with self.assertRaises(ci.ArchiveError) as ctx:
                ci.inspect_archives([a])
        self.assertEqual(ctx.exception.key, "archive_too_big")

    def test_member_count_cap_spans_all_parts(self):
        a = make_zip(self.archive("a.zip"), [(f"p/{i}.jpg", b"x") for i in range(3)])
        b = make_zip(self.archive("b.zip"), [(f"q/{i}.jpg", b"x") for i in range(3)])
        with mock.patch.object(ci, "MAX_MEMBERS", 5):
            with self.assertRaises(ci.ArchiveError) as ctx:
                ci.inspect_archives([a, b])
        self.assertEqual(ctx.exception.key, "archive_too_big")

    def test_tgz_inspection_stops_at_its_time_budget(self):
        tgz = make_tgz(self.archive("takeout-20261223T101112Z-001.tgz"),
                       [(f"Takeout/Google Photos/A/{i}.jpg", photo_bytes(str(i))) for i in range(5)])
        full = ci.inspect_archives([tgz])
        self.assertEqual((full["kind"], full["photos"], full["estimated"]), ("takeout", 5, False))
        partial = ci.inspect_archives([tgz], seconds=0)
        self.assertTrue(partial["estimated"])
        self.assertLess(partial["photos"], 5)

    def test_a_spent_time_budget_stops_on_a_clock_that_has_not_ticked(self):
        # Windows' monotonic clock moves in ~16 ms steps: a small archive is read within one step, so a budget of 0
        # must count as spent when the clock reads the deadline itself, not only once it is past it.
        tgz = make_tgz(self.archive("takeout-20261223T101112Z-001.tgz"),
                       [(f"Takeout/Google Photos/A/{i}.jpg", photo_bytes(str(i))) for i in range(5)])
        with mock.patch.object(ci.time, "monotonic", return_value=1000.0):
            partial = ci.inspect_archives([tgz], seconds=0)
        self.assertTrue(partial["estimated"])
        self.assertLess(partial["photos"], 5)


class ExtractTest(Case):
    def assert_pairs(self, folder_names=("Vacanta 2019", "Photos from 2020")):
        dates._json_names.cache_clear()
        expected = {"Vacanta 2019/IMG_1.jpg": "IMG_1.jpg", "Vacanta 2019/IMG_2.jpg": "IMG_2.jpg",
                    "Vacanta 2019/IMG_3.jpg": "IMG_3.jpg", f"Photos from 2020/{TakeoutPair.LONG}": TakeoutPair.LONG}
        for rel, name in expected.items():
            with self.subTest(rel):
                path = os.path.join(self.dest, *rel.split("/"))
                self.assertTrue(os.path.isfile(path))
                self.assertEqual(dates.taken_from_sidecar(path), datetime.fromtimestamp(TakeoutPair.TS[name]))
        self.assertEqual(sorted(os.listdir(self.dest)), sorted(folder_names))

    def test_takeout_zip_parts_merge_so_split_sidecars_pair(self):
        part1, part2 = TakeoutPair.members()
        a = make_zip(self.archive("takeout-20261223T101112Z-001.zip"), part1)
        b = make_zip(self.archive("takeout-20261223T101112Z-002.zip"), part2)
        phases = []
        result = self.extract_checked([a, b], progress=lambda phase, done, total: phases.append((phase, done, total)))
        self.assert_pairs()
        self.assertEqual((result["kind"], result["photos"], result["sidecars"], result["written"]),
                         ("takeout", 4, 4, 8))
        self.assertEqual(result["skipped"], 2)  # the album's metadata.json (no photo) and archive_browser.html
        self.assertEqual(result["missing_parts"], [])
        self.assertNotIn("Vacanta 2019/metadata.json", self.files_in())
        self.assertEqual(phases[0], ("copy", 0, 8))
        self.assertEqual(phases[-1], ("copy", 8, 8))

    def test_takeout_tgz_parts_merge_with_a_localised_product_folder(self):
        part1, part2 = TakeoutPair.members(product="Google Foto")
        a = make_tgz(self.archive("takeout-20261223T101112Z-001.tgz"), part1)
        b = make_tgz(self.archive("takeout-20261223T101112Z-002.tgz"), part2)
        phases = set()
        result = self.extract_checked([a, b], progress=lambda phase, done, total: phases.add(phase))
        self.assert_pairs()
        self.assertEqual((result["photos"], result["sidecars"]), (4, 4))
        self.assertEqual(phases, {"scan", "copy"})
        mtime = os.stat(os.path.join(self.dest, "Vacanta 2019", "IMG_1.jpg")).st_mtime
        self.assertEqual(mtime, 1_600_000_000)

    def test_zip_and_tgz_parts_of_one_takeout_merge(self):
        part1, part2 = TakeoutPair.members()
        a = make_zip(self.archive("takeout-20261223T101112Z-001.zip"), part1)
        b = make_tgz(self.archive("takeout-20261223T101112Z-002.tgz"), part2)
        self.extract_checked([b, a])
        self.assert_pairs()

    def test_icloud_zip_layout_is_kept(self):
        a = make_zip(self.archive("iCloud Photos.zip"),
                     [("iCloud Photos/IMG_0001.HEIC", photo_bytes("h")), ("iCloud Photos/IMG_0002.JPG", photo_bytes("j"))])
        result = self.extract_checked([a])
        self.assertEqual(self.files_in(), ["iCloud Photos/IMG_0001.HEIC", "iCloud Photos/IMG_0002.JPG"])
        self.assertEqual(result["kind"], "zip")

    def test_hostile_names_are_refused_and_nothing_lands_outside(self):
        bad = ["../evil1.jpg", "a/../../evil2.jpg", "/tmp/evil3.jpg", "C:\\evil4.jpg", "\\\\server\\share\\evil5.jpg",
               "ok/../../../evil6.jpg"]
        a = make_zip(self.archive("slip.zip"), [(n, photo_bytes(n)) for n in bad] + [("ok/good.jpg", photo_bytes("g"))])
        result = self.extract_checked([a])
        self.assertEqual(result["refused"], len(bad))
        self.assertEqual(self.files_in(), ["ok/good.jpg"])

    def test_zip_symlink_and_device_members_are_refused(self):
        members = []
        for name, mode in (("link.jpg", stat.S_IFLNK | 0o777), ("fifo.jpg", stat.S_IFIFO | 0o644),
                           ("char.jpg", stat.S_IFCHR | 0o644)):
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = mode << 16
            members.append((info, b"/etc/passwd"))
        a = make_zip(self.archive("links.zip"), members + [("plain.jpg", photo_bytes("p"))])
        result = self.extract_checked([a])
        self.assertEqual(result["refused"], 3)
        self.assertEqual(self.files_in(), ["plain.jpg"])

    def test_tar_links_devices_and_escapes_are_refused(self):
        def special(name, kind, linkname=""):
            info = tarfile.TarInfo(name)
            info.type, info.linkname = kind, linkname
            return info, None

        members = [special("sym.jpg", tarfile.SYMTYPE, "/etc/passwd"),
                   special("hard.jpg", tarfile.LNKTYPE, "plain.jpg"),
                   special("chr.jpg", tarfile.CHRTYPE),
                   special("fifo.jpg", tarfile.FIFOTYPE),
                   ("../up.jpg", photo_bytes("u")), ("/abs.jpg", photo_bytes("a")),
                   ("plain.jpg", photo_bytes("p"))]
        a = make_tgz(self.archive("links.tgz"), members)
        result = self.extract_checked([a])
        self.assertEqual(result["refused"], 6)
        self.assertEqual(self.files_in(), ["plain.jpg"])

    def test_zip_ratio_bomb_member_is_refused(self):
        a = make_zip(self.archive("bomb.zip"), [("bomb.jpg", b"\0" * (4 << 20)), ("ok.jpg", photo_bytes("o")),
                                                ("small.json", b" " * 50_000)])
        info = ci.inspect_archives([a])
        self.assertEqual((info["refused"], info["photos"]), (1, 1))
        result = self.extract_checked([a])
        self.assertEqual(result["refused"], 1)
        self.assertEqual(self.files_in(), ["ok.jpg"])

    def test_zip_of_many_small_members_that_expand_too_much_together_is_refused_whole(self):
        # each member is under RATIO_MIN_BYTES, so only the archive-wide ratio can catch it
        noise = random.Random(7)
        cases = [
            ("zeros.zip", [(f"p/{i}.jpg", b"\0" * (256 << 10)) for i in range(24)], "archive_too_big"),
            ("photos.zip", [(f"p/{i}.jpg", noise.randbytes(256 << 10)) for i in range(24)], None),
        ]
        for name, members, error in cases:
            with self.subTest(name):
                a = make_zip(self.archive(name), members)
                with mock.patch.object(ci, "ZIP_RATIO_SLACK", 1 << 20):
                    if error is None:
                        self.assertEqual(ci.inspect_archives([a])["photos"], 24)
                        continue
                    for call in (lambda: ci.inspect_archives([a]), lambda: self.extract_checked([a])):
                        with self.assertRaises(ci.ArchiveError) as ctx:
                            call()
                        self.assertEqual(ctx.exception.key, error)
                self.assertFalse(os.path.exists(self.dest))

    def test_tgz_stream_that_expands_too_much_is_refused_whole(self):
        a = make_tgz(self.archive("bomb.tgz"), [("ok.jpg", photo_bytes("o")), ("bomb.jpg", b"\0" * (8 << 20))])
        with mock.patch.object(ci, "STREAM_RATIO_SLACK", 1 << 20):
            with self.assertRaises(ci.ArchiveError) as ctx:
                self.extract_checked([a])
        self.assertEqual(ctx.exception.key, "archive_too_big")
        self.assertFalse(os.path.exists(self.dest))

    def test_oversize_archive_is_refused_before_writing(self):
        a = make_zip(self.archive("big.zip"), [(f"{i}.jpg", photo_bytes(str(i), 4000)) for i in range(3)])
        with mock.patch.object(ci, "MAX_TOTAL_BYTES", 10_000):
            with self.assertRaises(ci.ArchiveError) as ctx:
                self.extract_checked([a])
        self.assertEqual(ctx.exception.key, "archive_too_big")
        self.assertFalse(os.path.exists(self.dest))
        self.assertTrue(os.path.isdir(os.path.dirname(self.dest)))

    def test_free_disk_is_checked_before_the_first_byte(self):
        a = make_zip(self.archive("a.zip"), [("a.jpg", photo_bytes("a"))])
        with mock.patch.object(ci, "_free_bytes", return_value=ci.DISK_MARGIN):
            with self.assertRaises(ci.ArchiveError) as ctx:
                self.extract_checked([a])
        self.assertEqual(ctx.exception.key, "disk_full")
        self.assertFalse(os.path.exists(self.dest))

    def test_disk_full_while_writing_removes_the_partial_import(self):
        a = make_zip(self.archive("a.zip"), [("A/1.jpg", photo_bytes("1")), ("A/2.jpg", photo_bytes("2"))])
        real_create = ci._Writer._create
        calls = []

        class Full(io.RawIOBase):
            def __init__(self, fh):
                self.fh = fh

            def write(self, b):
                raise OSError(errno.ENOSPC, "No space left on device")

            def close(self):
                self.fh.close()

        def create(writer, folder, name):
            path, fh = real_create(writer, folder, name)
            calls.append(path)
            return (path, Full(fh)) if len(calls) == 2 else (path, fh)

        with mock.patch.object(ci._Writer, "_create", create):
            with self.assertRaises(ci.ArchiveError) as ctx:
                self.extract_checked([a])
        self.assertEqual(ctx.exception.key, "disk_full")
        self.assertEqual(len(calls), 2)
        self.assertFalse(os.path.exists(self.dest))

    def test_non_photo_hidden_and_system_members_are_skipped(self):
        a = make_zip(self.archive("mixed.zip"), [
            ("notes.txt", b"t"), ("setup.exe", b"MZ"), ("index.html", b"<p>"), ("__MACOSX/._d.jpg", b"\0\5\26\7"),
            ("._e.jpg", b"\0\5\26\7"), (".hidden/f.jpg", photo_bytes("f")), ("Thumbs.db", b"x"),
            ("Old.photoslibrary/originals/g.jpg", photo_bytes("g")), ("orphan.json", b"{}"),
            ("a.jpg", photo_bytes("a")), ("b.mp4", b"\0\0\0\x18ftypmp42" + b"v" * 64), ("a.jpg.json", sidecar(1_600_000_000)),
        ])
        result = self.extract_checked([a])
        self.assertEqual(self.files_in(), ["a.jpg", "a.jpg.json", "b.mp4"])
        self.assertEqual(result["skipped"], 9)
        self.assertEqual((result["photos"], result["videos"], result["sidecars"]), (1, 1, 1))

    def test_videos_can_be_left_out(self):
        a = make_zip(self.archive("v.zip"), [("a.jpg", photo_bytes("a")), ("b.MOV", b"m" * 64)])
        result = self.extract_checked([a], videos=False)
        self.assertEqual(self.files_in(), ["a.jpg"])
        self.assertEqual(result["videos"], 0)

    def test_same_file_twice_is_written_once_and_a_name_clash_is_renamed(self):
        a = make_zip(self.archive("a.zip"), [("A/IMG.jpg", photo_bytes("same")), ("A/Other.jpg", photo_bytes("one"))])
        b = make_zip(self.archive("b.zip"), [("A/IMG.jpg", photo_bytes("same")), ("A/Other.jpg", photo_bytes("two"))])
        result = self.extract_checked([a, b])
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(self.files_in(), ["A/IMG.jpg", "A/Other (2).jpg", "A/Other.jpg"])
        with open(os.path.join(self.dest, "A", "Other (2).jpg"), "rb") as fh:
            self.assertEqual(fh.read(), photo_bytes("two"))

    def test_nfd_and_nfc_spellings_merge_and_still_pair(self):
        nfd = unicodedata.normalize("NFD", "Ţară")
        nfc = unicodedata.normalize("NFC", "Ţară")
        a = make_zip(self.archive("a.zip"), [(f"Takeout/Google Photos/{nfd}/{nfd}.jpg", photo_bytes("t"))])
        b = make_zip(self.archive("b.zip"), [(f"Takeout/Google Photos/{nfc}/{nfc}.jpg.json", sidecar(1_500_000_000))])
        self.extract_checked([a, b])
        self.assertEqual(self.files_in(), [f"{nfc}/{nfc}.jpg", f"{nfc}/{nfc}.jpg.json"])
        self.assertEqual(dates.taken_from_sidecar(os.path.join(self.dest, nfc, f"{nfc}.jpg")),
                         datetime.fromtimestamp(1_500_000_000))

    def test_utf8_names_without_the_utf8_flag_are_read_as_utf8(self):
        path = make_zip(self.archive("mac.zip"), [("XY.jpg", photo_bytes("x"))], compression=zipfile.ZIP_STORED)
        with open(path, "rb") as fh:
            data = fh.read()
        with open(path, "wb") as fh:
            fh.write(data.replace(b"XY.jpg", "ț.jpg".encode("utf-8")))
        self.extract_checked([path])
        self.assertEqual(self.files_in(), ["ț.jpg"])

    def test_unsupported_and_damaged_members_are_counted_and_the_rest_imported(self):
        path = self.archive("odd.zip")
        with zipfile.ZipFile(path, "w") as zf:
            zf.writestr("bz.jpg", photo_bytes("b"), compress_type=zipfile.ZIP_BZIP2)
            zf.writestr("crc.jpg", b"CRCDATA" * 20, compress_type=zipfile.ZIP_STORED)
            zf.writestr("ok.jpg", photo_bytes("o"), compress_type=zipfile.ZIP_STORED)
        with open(path, "rb") as fh:
            data = fh.read()
        with open(path, "wb") as fh:  # break the stored member's bytes: its CRC no longer matches
            fh.write(data.replace(b"CRCDATA", b"crcdata", 1))
        result = self.extract_checked([path])
        self.assertEqual(result["unreadable"], 2)
        self.assertEqual(self.files_in(), ["ok.jpg"])

    def test_member_time_is_kept(self):
        info = zipfile.ZipInfo("old.jpg", date_time=(2019, 8, 15, 12, 30, 0))
        unknown = zipfile.ZipInfo("unknown.jpg", date_time=(1980, 1, 1, 0, 0, 0))
        a = make_zip(self.archive("t.zip"), [(info, photo_bytes("o")), (unknown, photo_bytes("u"))])
        self.extract_checked([a])
        self.assertEqual(os.stat(os.path.join(self.dest, "old.jpg")).st_mtime,
                         time.mktime((2019, 8, 15, 12, 30, 0, 0, 0, -1)))
        self.assertGreater(os.stat(os.path.join(self.dest, "unknown.jpg")).st_mtime, time.time() - 3600)

    def test_destination_must_be_an_empty_folder(self):
        keep = os.path.join(self.dest, "mine.jpg")
        with open(keep, "wb") as fh:
            fh.write(b"mine")
        a = make_zip(self.archive("a.zip"), [("a.jpg", photo_bytes("a"))])
        with self.assertRaises(ValueError):
            ci.extract([a], self.dest)
        self.assertEqual(self.files_in(), ["mine.jpg"])

    def test_truncated_tgz_fails_and_writes_nothing(self):
        tgz = make_tgz(self.archive("takeout-20261223T101112Z-001.tgz"),
                       [(f"Takeout/Google Photos/A/{i}.jpg", photo_bytes(str(i), 5000)) for i in range(4)])
        with open(tgz, "rb") as fh:
            data = fh.read()
        with open(tgz, "wb") as fh:
            fh.write(data[: len(data) // 2])
        with self.assertRaises(ci.ArchiveError) as ctx:
            self.extract_checked([tgz])
        self.assertEqual(ctx.exception.key, "archive_unreadable")
        self.assertFalse(os.path.exists(self.dest))


class CancelTest(Case):
    def setUp(self):
        super().setUp()
        imports = os.path.dirname(self.dest)
        self.other_import = ci.import_root("icloud", NOW, home=self.home, env={})
        self.other_file = os.path.join(self.other_import, "IMG_9.jpg")
        self.loose_file = os.path.join(imports, "readme.txt")
        for path in (self.other_file, self.loose_file):
            with open(path, "wb") as fh:
                fh.write(b"keep me")

    def assert_only_partial_removed(self):
        self.assertFalse(os.path.exists(self.dest))
        for path in (self.other_file, self.loose_file):
            with open(path, "rb") as fh:
                self.assertEqual(fh.read(), b"keep me")

    def run_cancelled(self, archives):
        cancel = threading.Event()
        seen = []

        def progress(phase, done, total):
            seen.append(phase)
            if phase == "copy" and done >= 2:
                cancel.set()

        with self.assertRaises(ci.Cancelled):
            self.extract_checked(archives, progress=progress, cancel=cancel)
        self.assertIn("copy", seen)
        self.assert_only_partial_removed()

    def test_cancel_zip(self):
        a = make_zip(self.archive("a.zip"), [(f"A/{i}.jpg", photo_bytes(str(i))) for i in range(6)])
        self.run_cancelled([a])

    def test_cancel_tgz(self):
        a = make_tgz(self.archive("a.tgz"), [(f"Takeout/Google Photos/A/{i}.jpg", photo_bytes(str(i)))
                                             for i in range(6)])
        self.run_cancelled([a])

    def test_cancel_during_the_tgz_scan(self):
        a = make_tgz(self.archive("a.tgz"), [(f"A/{i}.jpg", photo_bytes(str(i))) for i in range(6)])
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(ci.Cancelled):
            self.extract_checked([a], cancel=cancel)
        self.assert_only_partial_removed()


if __name__ == "__main__":
    unittest.main()
