"""cloud.py: the cloud-only test, the source probes against fake macOS and Windows homes, and the metadata-only
count. Nothing here touches the real home folder, the registry or a sync client: every tree is synthetic, built in
a temp dir, and the Windows-only lookups go through a fake WinApi."""

import builtins
import io
import itertools
import json
import logging
import os
import re
import shutil
import stat
import sys
import tempfile
import threading
import types
import unicodedata
import unittest
from unittest import mock

from albumist import cloud

NFD_ROLA = unicodedata.normalize("NFD", "Rolă film")
CLOUD_STORAGE = "/Users/ana/Library/CloudStorage"


def fake_stat(mode=stat.S_IFREG | 0o644, size=1000, **extra):
    return types.SimpleNamespace(st_mode=mode, st_size=size, **extra)


def raising(exc):
    def probe(ctx):
        raise exc
    return probe


class FakeWinApi:
    def __init__(self, known=None, onedrive=(), drives=()):
        self.known, self.onedrive, self.drives = known or {}, list(onedrive), list(drives)

    def known_folder(self, name):
        return self.known.get(name)

    def onedrive_folders(self):
        return list(self.onedrive)

    def drives_labelled(self, label):
        return list(self.drives) if label == cloud.GOOGLE_DRIVE_VOLUME_LABEL else []


class TreeCase(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.base, True)

    def mkdir(self, *parts):
        path = os.path.join(self.base, *parts)
        os.makedirs(path, exist_ok=True)
        return path

    def touch(self, *parts, data=b"\xff\xd8synthetic"):
        path = os.path.join(self.base, *parts)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(data)
        return path

    def symlink(self, target, *parts):
        link = os.path.join(self.base, *parts)
        try:
            os.symlink(target, link, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:  # Windows without the symlink privilege
            self.skipTest(f"cannot create a symlink here: {exc}")
        return link


class NoOpen:
    """Patches every way of opening a file; any call is recorded and fails. `allow` lets named config files through."""

    def __init__(self, allow=()):
        self.allow, self.calls = tuple(allow), []
        self._real_open = builtins.open
        self._patches = []

    def _guard(self, real):
        def opener(path, *args, **kwargs):
            if isinstance(path, (str, bytes, os.PathLike)) and os.fspath(path).endswith(self.allow or ("\0",)):
                return real(path, *args, **kwargs)
            self.calls.append(path)
            raise AssertionError(f"opened {path!r}")
        return opener

    def __enter__(self):
        for target, real in (("builtins.open", builtins.open), ("io.open", io.open), ("os.open", os.open)):
            patcher = mock.patch(target, self._guard(real))
            patcher.start()
            self._patches.append(patcher)
        return self

    def __exit__(self, *exc):
        for patcher in reversed(self._patches):
            patcher.stop()
        return False


# ---------------------------------------------------------------- is_cloud_only

class IsCloudOnlyTest(unittest.TestCase):
    def test_table(self):
        recall_data, recall_open = cloud.FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS, cloud.FILE_ATTRIBUTE_RECALL_ON_OPEN
        cases = [
            ("windows recall on data access (OneDrive placeholder)",
             fake_stat(st_file_attributes=0x400 | recall_data | 0x100000), "a.jpg", True),
            ("windows recall on open", fake_stat(st_file_attributes=recall_open), "a.jpg", True),
            ("windows offline", fake_stat(st_file_attributes=cloud.FILE_ATTRIBUTE_OFFLINE), "a.jpg", True),
            ("windows pinned placeholder, data on disk", fake_stat(st_file_attributes=0x400 | 0x80000 | 0x20),
             "a.jpg", False),
            ("windows plain file", fake_stat(st_file_attributes=0x20), "a.jpg", False),
            ("macos SF_DATALESS", fake_stat(st_flags=cloud.SF_DATALESS, st_blocks=8), "a.heic", True),
            ("macos size without blocks in a File Provider folder",
             fake_stat(size=5_000_000, st_flags=0, st_blocks=0), f"{CLOUD_STORAGE}/OneDrive-Personal/a.heic", True),
            ("macos size without blocks in iCloud Drive",
             fake_stat(size=5_000_000, st_flags=0, st_blocks=0),
             "/Users/ana/Library/Mobile Documents/com~apple~CloudDocs/Poze/a.heic", True),
            ("sync folder matched whatever the case",
             fake_stat(size=5_000_000, st_flags=0, st_blocks=0), "/Users/ana/library/CLOUDSTORAGE/Dropbox/a.heic", True),
            ("exFAT card: size without blocks outside a sync folder",
             fake_stat(size=5_000_000, st_flags=0, st_blocks=0), "/Volumes/EXFAT/DCIM/100CANON/a.jpg", False),
            ("network share: size without blocks", fake_stat(size=5_000_000, st_flags=0, st_blocks=0),
             "/Volumes/photos/2024/a.jpg", False),
            ("a folder merely named CloudStorage is not a sync folder",
             fake_stat(size=5_000_000, st_flags=0, st_blocks=0), "/Volumes/EXFAT/CloudStorage/a.jpg", False),
            ("size without blocks and no path", fake_stat(size=5_000_000, st_flags=0, st_blocks=0), "a.heic", False),
            ("relative path in a sync folder name", fake_stat(size=5_000_000, st_flags=0, st_blocks=0),
             "Library/CloudStorage/OneDrive-Personal/a.heic", False),
            ("windows: zero blocks without a recall bit", fake_stat(size=5000, st_file_attributes=0x20, st_blocks=0),
             "C:\\Users\\ana\\Library\\CloudStorage\\a.jpg", False),
            ("SF_DATALESS outside a sync folder", fake_stat(st_flags=cloud.SF_DATALESS, st_blocks=0),
             "/Volumes/EXFAT/a.heic", True),
            ("macos empty file", fake_stat(size=0, st_flags=0, st_blocks=0), "a.heic", False),
            ("macos local file", fake_stat(size=5000, st_flags=0, st_blocks=16), "a.heic", False),
            ("legacy icloud stub", fake_stat(size=180, st_flags=0, st_blocks=8), ".IMG_0001.HEIC.icloud", True),
            ("one-letter icloud stub", fake_stat(size=180, st_flags=0, st_blocks=8), ".x.icloud", True),
            ("not a stub: no leading dot", fake_stat(size=180, st_flags=0, st_blocks=8), "IMG.icloud", False),
            ("not a stub: bare suffix", fake_stat(size=180, st_flags=0, st_blocks=8), ".icloud", False),
        ]
        for label, st, name, expected in cases:
            with self.subTest(label):
                self.assertIs(cloud.is_cloud_only(st, name), expected)

    def test_real_local_file_is_not_cloud_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "IMG_1.jpg")
            with open(path, "wb") as fh:
                fh.write(b"\xff\xd8" + b"x" * 4096)
            self.assertFalse(cloud.is_cloud_only(os.lstat(path), path))

    def test_sync_folder_reached_through_a_symlink(self):
        # macOS OneDrive leaves ~/OneDrive as a link to ~/Library/CloudStorage/OneDrive-Personal
        with tempfile.TemporaryDirectory() as tmp:
            real = os.path.join(tmp, "Library", "CloudStorage", "OneDrive-Personal", "Pictures")
            os.makedirs(real)
            link = os.path.join(tmp, "OneDrive")
            try:
                os.symlink(os.path.join(tmp, "Library", "CloudStorage", "OneDrive-Personal"), link,
                           target_is_directory=True)
            except (OSError, NotImplementedError) as exc:
                self.skipTest(f"cannot create a symlink here: {exc}")
            st = fake_stat(size=5_000_000, st_flags=0, st_blocks=0)
            self.assertTrue(cloud.is_cloud_only(st, os.path.join(link, "Pictures", "IMG_1.jpg")))
            self.assertFalse(cloud.is_cloud_only(st, os.path.join(tmp, "Elsewhere", "IMG_1.jpg")))



class ZeroBlockScanTest(unittest.TestCase):
    """library.scan_libraries on a volume that reports 0 blocks for every file (exFAT, FAT, SMB, NFS, some FUSE):
    the photos are on this computer and stay in the album; only inside a sync folder do 0 blocks mean a placeholder."""

    def setUp(self):
        from PIL import Image

        self.base = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.base, True)
        self.image = Image

    def folder_with_photos(self, *parts):
        folder = os.path.join(self.base, *parts)
        os.makedirs(folder)
        for i in range(3):
            self.image.new("RGB", (40, 30), (40 * i, 90, 120)).save(os.path.join(folder, f"IMG_{i}.jpg"), "JPEG")
        return folder

    def scan(self, folder):
        from albumist import library

        real_walk = library._walk

        def zero_block_walk(root, unreadable=None):
            for path, rel, st in real_walk(root, unreadable):
                fields = {k: getattr(st, k) for k in dir(st) if k.startswith("st_")}
                fields.update(st_blocks=0, st_flags=0)
                yield path, rel, types.SimpleNamespace(**fields)

        skipped = {}
        with mock.patch.object(library, "_walk", zero_block_walk):
            photos = library.scan_libraries([{"key": "", "path": folder}], cloud_skipped=skipped)
        return photos, skipped

    def test_exfat_like_volume_keeps_every_photo(self):
        photos, skipped = self.scan(self.folder_with_photos("Volumes", "EXFAT", "DCIM"))
        self.assertEqual(sorted(p["rel"] for p in photos.values()), ["IMG_0.jpg", "IMG_1.jpg", "IMG_2.jpg"])
        self.assertEqual(skipped, {})

    # On Windows only the attribute bits mark a placeholder (the "windows: zero blocks without a recall bit" case of
    # IsCloudOnlyTest), and the faked stat keeps the real st_file_attributes, so the photos rightly stay there.
    @unittest.skipIf(os.name == "nt", "Windows: zero blocks never mark a placeholder, only the attribute bits")
    def test_zero_blocks_in_a_sync_folder_are_left_out_and_counted(self):
        photos, skipped = self.scan(self.folder_with_photos("Library", "CloudStorage", "OneDrive-Personal", "Poze"))
        self.assertEqual(photos, {})
        self.assertEqual(skipped, {"": 3})


# ---------------------------------------------------------------- registry

class RegistryTest(unittest.TestCase):
    def test_add_get_and_unknown_ids(self):
        reg = cloud.Registry()
        src = cloud.Source("s-0123abcd", "onedrive", "/x/Camera Roll", "Camera Roll", cloud.READY)
        reg.add(src)
        self.assertIs(reg.get("s-0123abcd"), src)
        for bad in ("s-ffffffff", "s-0123ABCD", "../etc", "", None, 7, "t-0123abcd", "s-0123abcd/"):
            with self.subTest(bad=bad), self.assertRaises(KeyError):
                reg.get(bad)

    def test_add_refuses_a_malformed_source(self):
        reg = cloud.Registry()
        with self.assertRaises(ValueError):
            reg.add(cloud.Source("photos", "onedrive", "/x", "x", cloud.READY))
        with self.assertRaises(ValueError):
            reg.add({"id": "s-0123abcd"})

    def test_public_view_has_no_path(self):
        src = cloud.Source("s-0123abcd", "takeout", "/d/takeout-1-001.zip", "takeout-1", cloud.READY,
                           ("/d/takeout-1-001.zip", "/d/takeout-1-002.zip"))
        self.assertEqual(src.public(), {"id": "s-0123abcd", "kind": "takeout", "label": "takeout-1", "state": "ready",
                                        "parts": 2})

    def test_photo_ext_is_the_library_set(self):
        from albumist import library

        self.assertIs(cloud.PHOTO_EXT, library.SUPPORTED_EXT)
        with self.assertRaises(AttributeError):
            cloud.NOT_A_THING  # noqa: B018


# ---------------------------------------------------------------- count, real tree

class CountTest(TreeCase):
    def setUp(self):
        super().setUp()
        self.root = self.mkdir("Camera Roll")
        self.touch("Camera Roll", "IMG_1.jpg")
        self.touch("Camera Roll", "IMG_2.HEIC")
        self.touch("Camera Roll", "2024", "IMG_3.png")
        self.touch("Camera Roll", ".IMG_4.JPG.icloud", data=b"bplist00 stub")  # legacy cloud-only stub
        self.touch("Camera Roll", "notes.txt")
        self.touch("Camera Roll", "clip.mp4")
        self.touch("Camera Roll", ".hidden.jpg")
        self.touch("Camera Roll", "@eaDir", "IMG_1.jpg")  # NAS thumbnails: skipped like the library walk does
        self.touch("Camera Roll", "Old.photoslibrary", "originals", "IMG_9.jpg")
        self.mkdir("Elsewhere")
        self.touch("Elsewhere", "IMG_out.jpg")

    def test_counts_local_and_cloud_only(self):
        result = cloud.count(self.root, threading.Event())
        self.assertEqual(result["local"], 3)
        self.assertEqual(result["cloud_only"], 1)
        self.assertEqual(result["cloud_only_bytes"], len(b"bplist00 stub"))
        self.assertFalse(result["truncated"])
        self.assertFalse(result["cancelled"])

    def test_never_opens_a_file(self):
        cloud.count(self.root, threading.Event())  # warm-up: lazy imports happen before open is forbidden
        with NoOpen() as guard:
            result = cloud.count(self.root, threading.Event())
        self.assertEqual(guard.calls, [])
        self.assertEqual((result["local"], result["cloud_only"]), (3, 1))

    def sparse(self, *parts):
        """A file with a size and no data blocks: what some File Providers leave, and what exFAT, SMB or NFS can
        report for an ordinary file."""
        path = os.path.join(self.base, *parts)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.truncate(2_000_000)
        if os.lstat(path).st_blocks:
            self.skipTest("this file system allocated blocks for a sparse file")
        return path

    @unittest.skipIf(os.name == "nt", "NTFS reports no st_blocks")
    def test_zero_block_file_in_a_sync_folder_counts_as_cloud_only(self):
        root = self.mkdir("Library", "CloudStorage", "OneDrive-Personal", "Pictures")
        self.touch("Library", "CloudStorage", "OneDrive-Personal", "Pictures", "IMG_1.jpg")
        self.sparse("Library", "CloudStorage", "OneDrive-Personal", "Pictures", "IMG_sparse.jpg")
        result = cloud.count(root, threading.Event())
        self.assertEqual((result["local"], result["cloud_only"]), (1, 1))
        self.assertEqual(result["cloud_only_bytes"], 2_000_000)

    @unittest.skipIf(os.name == "nt", "NTFS reports no st_blocks")
    def test_zero_block_file_outside_a_sync_folder_is_local(self):
        # an exFAT card or a network share reporting 0 blocks: the photo is on this computer and must be counted
        self.sparse("Camera Roll", "IMG_sparse.jpg")
        result = cloud.count(self.root, threading.Event())
        self.assertEqual((result["local"], result["cloud_only"]), (4, 1))
        self.assertEqual(result["cloud_only_bytes"], len(b"bplist00 stub"))

    def test_symlinked_folder_is_not_followed(self):
        self.symlink(os.path.join(self.base, "Elsewhere"), "Camera Roll", "link")
        result = cloud.count(self.root, threading.Event())
        self.assertEqual(result["local"], 3)

    def test_cap(self):
        result = cloud.count(self.root, threading.Event(), cap=2)
        self.assertEqual(result["local"] + result["cloud_only"], 2)
        self.assertTrue(result["truncated"])
        self.assertFalse(result["cancelled"])

    def test_time_limit(self):
        ticks = itertools.count(0.0, 1.0)  # every look at the clock costs one "second"
        result = cloud.count(self.root, threading.Event(), seconds=3.5, clock=lambda: next(ticks))
        self.assertTrue(result["truncated"])
        self.assertLess(result["local"] + result["cloud_only"], 4)

    def test_cancel_before_start(self):
        cancel = threading.Event()
        cancel.set()
        result = cloud.count(self.root, cancel)
        self.assertEqual((result["local"], result["cloud_only"]), (0, 0))
        self.assertTrue(result["cancelled"])
        self.assertTrue(result["truncated"])

    def test_cancel_midway(self):
        cancel = threading.Event()
        calls = itertools.count()

        def clock():  # the user presses Cancel while the count runs
            if next(calls) == 4:
                cancel.set()
            return 0.0

        result = cloud.count(self.root, cancel, clock=clock)
        self.assertTrue(result["cancelled"])
        self.assertLess(result["local"] + result["cloud_only"], 4)

    def test_missing_root_raises(self):
        with self.assertRaises(FileNotFoundError):
            cloud.count(os.path.join(self.base, "gone"), threading.Event())

    def test_unreadable_root_raises_permission_error(self):
        def refuse(path):
            raise PermissionError(13, "Operation not permitted", path)

        with mock.patch.object(cloud, "_scandir", refuse), self.assertRaises(PermissionError):
            cloud.count(self.root, threading.Event())

    def test_unreadable_subfolder_is_logged_and_left_out(self):
        real = os.scandir
        blocked = os.path.join(self.root, "2024")

        def scandir(path):
            if os.path.normcase(path) == os.path.normcase(blocked):
                raise PermissionError(13, "Operation not permitted", path)
            return real(path)

        with mock.patch.object(cloud, "_scandir", scandir), self.assertLogs("albumist.cloud", logging.WARNING):
            result = cloud.count(self.root, threading.Event())
        self.assertEqual((result["local"], result["cloud_only"]), (2, 1))


# ---------------------------------------------------------------- count, fake Windows tree

class FakeEntry:
    def __init__(self, parent, name, st, symlink=False, junction=False):
        self.name, self.path, self._st = name, os.path.join(parent, name), st
        self._symlink, self._junction = symlink, junction

    def stat(self, follow_symlinks=True):
        if follow_symlinks:
            raise AssertionError("count must never follow a link")
        return self._st

    def is_symlink(self):
        return self._symlink

    def is_junction(self):
        return self._junction

    def is_dir(self, follow_symlinks=True):
        return stat.S_ISDIR(self._st.st_mode) and (follow_symlinks or not self._symlink)

    def is_file(self, follow_symlinks=True):
        return stat.S_ISREG(self._st.st_mode)


class FakeScandir:
    def __init__(self, tree):
        self.tree, self.listed = tree, []

    def __call__(self, path):
        self.listed.append(path)
        if path not in self.tree:
            raise FileNotFoundError(2, "No such file or directory", path)
        entries = list(self.tree[path])

        class Listing:
            def __enter__(self):
                return iter(entries)

            def __exit__(self, *exc):
                return False

        return Listing()


def win_dir(attrs=0x10, tag=0):
    return fake_stat(mode=stat.S_IFDIR | 0o755, size=0, st_file_attributes=attrs, st_reparse_tag=tag)


def win_file(attrs=0x20, size=4_000_000, tag=0):
    return fake_stat(size=size, st_file_attributes=attrs, st_reparse_tag=tag)


class CountWindowsTreeTest(unittest.TestCase):
    """A OneDrive folder as Windows lists it: placeholders are reparse points with a cloud tag (counted, never
    skipped on that bit), junctions and symlinks are reparse points with a link tag (never followed)."""

    ROOT = os.path.join("C:", "Users", "ana", "OneDrive", "Pictures", "Camera Roll")

    def setUp(self):
        root = self.ROOT
        cloud_tag, recall = 0x9000601A, cloud.FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
        self.sub = os.path.join(root, "2025")
        self.junction = os.path.join(root, "Linked")
        self.symlinked = os.path.join(root, "Shortcut")
        self.junction_py311 = os.path.join(root, "OldJunction")
        trap = [FakeEntry(root, "IMG_trap.jpg", win_file())]
        self.tree = {
            root: [
                FakeEntry(root, "IMG_1.jpg", win_file()),
                FakeEntry(root, "IMG_2.jpg", win_file(attrs=0x400 | recall | 0x100000, size=3_000_000, tag=cloud_tag)),
                FakeEntry(root, "IMG_3.HEIC", win_file(attrs=cloud.FILE_ATTRIBUTE_OFFLINE, size=2_000_000)),
                FakeEntry(root, "IMG_4.jpg", win_file(attrs=0x400 | 0x80000 | 0x20, tag=cloud_tag)),  # pinned: local
                FakeEntry(root, "hidden.jpg", win_file(attrs=0x20 | stat.FILE_ATTRIBUTE_HIDDEN)),
                FakeEntry(root, "desktop.ini", win_file(attrs=0x26, size=100)),
                FakeEntry(root, "2025", win_dir(attrs=0x10 | 0x400, tag=cloud_tag)),  # placeholder folder
                FakeEntry(root, "Linked", win_dir(attrs=0x10 | 0x400, tag=cloud.IO_REPARSE_TAG_MOUNT_POINT),
                          junction=True),
                FakeEntry(root, "OldJunction", win_dir(attrs=0x10 | 0x400, tag=cloud.IO_REPARSE_TAG_MOUNT_POINT)),
                FakeEntry(root, "Shortcut", win_dir(attrs=0x10 | 0x400, tag=cloud.IO_REPARSE_TAG_SYMLINK),
                          symlink=True),
            ],
            self.sub: [FakeEntry(self.sub, "IMG_5.png", win_file(attrs=0x400 | recall, size=1_000_000,
                                                                 tag=cloud_tag))],
            self.junction: trap, self.symlinked: trap, self.junction_py311: trap,
        }

    def test_placeholders_counted_and_links_not_followed(self):
        fake = FakeScandir(self.tree)
        with mock.patch.object(cloud, "_scandir", fake), NoOpen() as guard:
            result = cloud.count(self.ROOT, threading.Event())
        self.assertEqual(guard.calls, [])
        self.assertEqual(result["local"], 2)  # IMG_1, pinned IMG_4
        self.assertEqual(result["cloud_only"], 3)  # IMG_2, IMG_3, IMG_5 in the placeholder folder
        self.assertEqual(result["cloud_only_bytes"], 6_000_000)
        self.assertEqual(sorted(fake.listed), sorted([self.ROOT, self.sub]))


# ---------------------------------------------------------------- detection, fake macOS home

class DetectMacTest(TreeCase):
    def setUp(self):
        super().setUp()
        self.home = self.mkdir("Users", "ana")
        h = ("Users", "ana")
        cs = (*h, "Library", "CloudStorage")
        self.mkdir(*cs, "OneDrive-Personal", "Pictures", "Camera Roll")
        self.touch(*cs, "OneDrive-Personal", "Pictures", "Camera Roll", "IMG_1.jpg")
        self.mkdir(*cs, "OneDrive-Personal", "Pictures", "Samsung Gallery")
        self.mkdir(*cs, "OneDrive-Contoso", "Imagini", NFD_ROLA)
        self.mkdir(*cs, "OneDrive-SharedLibraries-Contoso", "Pictures", "Camera Roll")
        self.gdrive = self.mkdir(*cs, "GoogleDrive-ana.pop@example.com", "Contul meu Drive")
        self.mkdir(*cs, "GoogleDrive-ana.pop@example.com", "Shared drives")
        self.dropbox = self.mkdir(*cs, "Dropbox")
        self.mkdir(*cs, "Dropbox", "Camera Uploads")
        self.touch(*h, ".dropbox", "info.json", data=json.dumps({"personal": {"path": self.dropbox}}).encode())
        self.mkdir(*h, "Library", "Mobile Documents", "com~apple~CloudDocs")
        self.library = self.mkdir(*h, "Pictures", "Photos Library.photoslibrary", "database")
        self.touch(*h, "Downloads", "takeout-20261201T101010Z-001.zip")
        self.touch(*h, "Downloads", "takeout-20261201T101010Z-002.zip")
        self.touch(*h, "Downloads", "takeout-20261201T101010Z-004.zip")
        self.touch(*h, "Downloads", "takeout-20250105T080000Z-001.tgz")
        self.touch(*h, "Downloads", "iCloud Photos (1).zip")
        self.touch(*h, "Downloads", "iCloud Photos.zip")
        self.touch(*h, "Downloads", "holiday.zip")
        self.mkdir(*h, "Downloads", "Takeout", "Google Foto", "Album 1")
        self.mkdir(*h, "Downloads", "WhatsApp Images")

    def detect(self, **kw):
        return cloud.detect_sources(platform="darwin", env={}, home=self.home, **kw)

    def summary(self, sources):
        return sorted((s.kind, s.label, s.state, len(s.parts)) for s in sources)

    def test_finds_every_source(self):
        sources = self.detect()
        self.assertEqual(self.summary(sources), sorted([
            ("onedrive", "Camera Roll", "ready", 0),
            ("onedrive", "Samsung Gallery", "ready", 0),
            ("onedrive", "Rolă film · Contoso", "ready", 0),
            ("gdrive", "Contul meu Drive", "ready", 0),
            ("dropbox", "Camera Uploads", "ready", 0),
            ("icloud_drive", "iCloud Drive", "ready", 0),
            ("photos_mac", "Photos Library", "ready", 0),
            ("takeout", "takeout-20250105T080000Z", "ready", 1),
            ("takeout", "takeout-20261201T101010Z", "ready", 3),
            ("takeout", "Google Foto", "ready", 0),
            ("icloud_zip", "iCloud Photos", "ready", 2),
            ("whatsapp", "WhatsApp Images", "ready", 0),
        ]))
        by_label = {s.label: s for s in sources}
        self.assertEqual([os.path.basename(p) for p in by_label["takeout-20261201T101010Z"].parts],
                         ["takeout-20261201T101010Z-001.zip", "takeout-20261201T101010Z-002.zip",
                          "takeout-20261201T101010Z-004.zip"])
        self.assertEqual(by_label["takeout-20261201T101010Z"].path, by_label["takeout-20261201T101010Z"].parts[0])
        self.assertEqual([os.path.basename(p) for p in by_label["iCloud Photos"].parts],
                         ["iCloud Photos.zip", "iCloud Photos (1).zip"])
        self.assertEqual(by_label["Contul meu Drive"].path, self.gdrive)
        self.assertEqual(by_label["Photos Library"].path, os.path.dirname(self.library))

    def test_ids_labels_and_public_view(self):
        sources = self.detect()
        ids = [s.id for s in sources]
        self.assertTrue(all(re.fullmatch(r"s-[0-9a-f]{8}", i) for i in ids))
        self.assertEqual(len(set(ids)), len(ids))
        self.assertEqual(ids, [s.id for s in self.detect()])  # stable for the run
        for src in sources:
            self.assertNotIn("@", src.label)
            self.assertEqual(set(src.public()), {"id", "kind", "label", "state", "parts"})
            self.assertNotIn(self.base, json.dumps(src.public()))

    def test_legacy_onedrive_symlink_is_not_a_second_source(self):
        self.symlink(os.path.join(self.home, "Library", "CloudStorage", "OneDrive-Personal"), "Users", "ana",
                     "OneDrive")
        labels = [s.label for s in self.detect() if s.kind == "onedrive"]
        self.assertEqual(sorted(labels), ["Camera Roll", "Rolă film · Contoso", "Samsung Gallery"])

    def test_reads_no_photo_or_archive_and_never_lists_the_photos_package(self):
        self.detect()  # warm-up of lazy imports
        listed = []

        def scandir(path):
            listed.append(path)
            return os.scandir(path)

        with mock.patch.object(cloud, "_scandir", scandir), NoOpen(allow=("info.json",)) as guard:
            self.detect()
        self.assertEqual(guard.calls, [])
        self.assertFalse([p for p in listed if ".photoslibrary" in p])

    def test_permission_refused_marks_the_source(self):
        refused = {os.path.join(self.home, "Library", "CloudStorage", "OneDrive-Contoso"),
                   os.path.join(self.home, "Library", "Mobile Documents", "com~apple~CloudDocs")}

        def scandir(path):
            if path in refused:
                raise PermissionError(1, "Operation not permitted", path)
            return os.scandir(path)

        with mock.patch.object(cloud, "_scandir", scandir):
            summary = self.summary(self.detect())
        self.assertIn(("onedrive", "OneDrive · Contoso", "needs_permission", 0), summary)
        self.assertIn(("icloud_drive", "iCloud Drive", "needs_permission", 0), summary)
        self.assertIn(("onedrive", "Camera Roll", "ready", 0), summary)

    def test_cloud_only_archive_part_may_download(self):
        with mock.patch.object(cloud, "is_cloud_only", lambda st, name="": name.endswith("-002.zip")):
            states = {s.label: s.state for s in self.detect() if s.kind == "takeout"}
        self.assertEqual(states["takeout-20261201T101010Z"], "may_download")
        self.assertEqual(states["takeout-20250105T080000Z"], "ready")

    def test_a_failing_probe_does_not_stop_the_others(self):
        boom = OSError(5, "I/O error", os.path.join(self.base, "GoogleDrive-ana.pop@example.com"))
        with mock.patch.object(cloud, "_probe_dropbox", raising(boom)), \
                self.assertLogs("albumist.cloud", logging.WARNING) as logs:
            kinds = {s.kind for s in self.detect()}
        self.assertNotIn("dropbox", kinds)
        self.assertTrue({"onedrive", "gdrive", "takeout", "photos_mac"} <= kinds)
        self.assertFalse(any("@" in line for line in logs.output))  # no e-mail address in the log

        with mock.patch.object(cloud, "_probe_onedrive", raising(RuntimeError("bug"))), \
                self.assertLogs("albumist.cloud", logging.ERROR):
            kinds = {s.kind for s in self.detect()}
        self.assertNotIn("onedrive", kinds)
        self.assertIn("dropbox", kinds)

    def test_broken_dropbox_config_falls_back_to_the_guessed_folder(self):
        for content, logged in ((b"{not json", True), (b"\xff\xfe\x00", True),
                                (json.dumps({"personal": {"path": "relative/path"}}).encode(), False),
                                (json.dumps(["unexpected"]).encode(), False)):
            with self.subTest(content=content):
                self.touch("Users", "ana", ".dropbox", "info.json", data=content)
                if logged:
                    with self.assertLogs("albumist.cloud", logging.WARNING):
                        labels = [s.label for s in self.detect() if s.kind == "dropbox"]
                else:
                    labels = [s.label for s in self.detect() if s.kind == "dropbox"]
                self.assertEqual(labels, ["Camera Uploads"])

    def test_empty_home_finds_nothing(self):
        empty = self.mkdir("Users", "nobody")
        self.assertEqual(cloud.detect_sources(platform="darwin", env={}, home=empty), [])
        self.assertEqual(cloud.detect_sources(platform="linux", env={}, home=empty), [])


# ---------------------------------------------------------------- detection, fake Windows home

class DetectWindowsTest(TreeCase):
    def setUp(self):
        super().setUp()
        self.home = self.mkdir("Users", "ana")
        h = ("Users", "ana")
        self.mkdir(*h, "OneDrive", "Imagini", "Rolă film")
        self.mkdir(*h, "OneDrive", "Imagini", "Samsung Gallery")
        self.mkdir(*h, "OneDrive", "Imagini", "WhatsApp Images")
        self.mkdir(*h, "OneDrive - Contoso", "Pictures", "Camera Roll")
        self.fabrikam = self.mkdir("E", "OneDrive - Fabrikam", "Pictures")
        self.icloud = self.mkdir(*h, "Pictures", "iCloud Photos", "Photos")
        self.mkdir(*h, "iCloudDrive")
        dropbox, team = self.mkdir("F", "Dropbox"), self.mkdir("F", "Dropbox (Contoso)")
        self.mkdir("F", "Dropbox", "Camera Uploads")
        self.mkdir("F", "Dropbox (Contoso)", "Camera Uploads")
        self.touch(*h, "AppData", "Roaming", "Dropbox", "info.json",
                   data=json.dumps({"personal": {"path": dropbox}, "business": {"path": team}}).encode())
        self.stream = self.mkdir("G")
        self.mkdir("G", "My Drive")
        self.mkdir(*h, "Contul meu Drive")
        self.downloads = self.mkdir("D", "Descărcări")
        self.touch("D", "Descărcări", "takeout-20261201T101010Z-001.zip")
        self.transfers = self.mkdir(*h, "AppData", "Local", "Packages", "5319275A.WhatsAppDesktop_cv1g1gvanyjgm",
                                    "LocalState", "shared", "transfers")
        self.env = {
            "USERPROFILE": self.home,
            "OneDrive": os.path.join(self.home, "OneDrive"),
            "OneDriveCommercial": os.path.join(self.home, "OneDrive - Contoso"),
            "APPDATA": os.path.join(self.home, "AppData", "Roaming"),
            "LOCALAPPDATA": os.path.join(self.home, "AppData", "Local"),
        }
        self.winapi = FakeWinApi(
            known={"pictures": os.path.join(self.home, "OneDrive", "Imagini"), "downloads": self.downloads},
            onedrive=[os.path.join(self.home, "OneDrive"), os.path.dirname(self.fabrikam)],
            drives=[self.stream],
        )

    def test_finds_every_source(self):
        sources = cloud.detect_sources(platform="win32", env=self.env, winapi=self.winapi)
        summary = sorted((s.kind, s.label, s.state, len(s.parts)) for s in sources)
        self.assertEqual(summary, sorted([
            ("onedrive", "Rolă film", "ready", 0),
            ("onedrive", "Samsung Gallery", "ready", 0),
            ("onedrive", "Camera Roll · Contoso", "ready", 0),
            ("onedrive", "Pictures · Fabrikam", "ready", 0),
            ("icloud_photos_win", "iCloud Photos", "ready", 0),
            ("icloud_drive", "iCloud Drive", "ready", 0),
            ("dropbox", "Camera Uploads", "ready", 0),
            ("dropbox", "Camera Uploads · Contoso", "ready", 0),
            ("gdrive", "My Drive", "may_download", 0),  # streamed drive: recall attributes not reliable
            ("gdrive", "Contul meu Drive", "ready", 0),  # mirror mode
            ("takeout", "takeout-20261201T101010Z", "ready", 1),
            ("whatsapp", "WhatsApp", "ready", 0),
            ("whatsapp", "WhatsApp Images", "ready", 0),
        ]))
        paths = {s.label: s.path for s in sources}
        self.assertEqual(paths["iCloud Photos"], self.icloud)
        self.assertEqual(paths["WhatsApp"], self.transfers)
        self.assertEqual(paths["Pictures · Fabrikam"], self.fabrikam)

    def test_without_known_folders_falls_back_to_the_profile(self):
        self.touch("Users", "ana", "Downloads", "takeout-20250105T080000Z-001.tgz")
        sources = cloud.detect_sources(platform="win32", env={"USERPROFILE": self.home}, home=self.home,
                                       winapi=FakeWinApi())
        summary = {(s.kind, s.label) for s in sources}
        self.assertIn(("takeout", "takeout-20250105T080000Z"), summary)  # <profile>\Downloads
        self.assertIn(("icloud_photos_win", "iCloud Photos"), summary)  # <profile>\Pictures
        self.assertIn(("onedrive", "Rolă film"), summary)  # guessed <profile>\OneDrive
        self.assertIn(("dropbox", "Camera Uploads"), summary)  # %APPDATA% guessed from the profile
        self.assertNotIn(("gdrive", "My Drive"), summary)  # no labelled drive

    def test_a_failing_registry_lookup_does_not_stop_the_others(self):
        self.winapi.onedrive_folders = mock.Mock(side_effect=OSError(5, "registry unavailable"))
        with self.assertLogs("albumist.cloud", logging.WARNING):
            kinds = {s.kind for s in cloud.detect_sources(platform="win32", env=self.env, winapi=self.winapi)}
        self.assertNotIn("onedrive", kinds)
        self.assertTrue({"icloud_photos_win", "dropbox", "gdrive", "takeout", "whatsapp"} <= kinds)


class WinApiTest(unittest.TestCase):
    @unittest.skipIf(sys.platform == "win32", "off Windows only")
    def test_answers_nothing_off_windows(self):
        api = cloud.WinApi()
        self.assertIsNone(api.known_folder("pictures"))
        self.assertEqual(api.onedrive_folders(), [])
        self.assertEqual(api.drives_labelled("Google Drive"), [])

    @unittest.skipUnless(sys.platform == "win32", "Windows only")
    def test_real_lookups_on_windows(self):
        api = cloud.WinApi()
        for name in ("pictures", "downloads"):
            path = api.known_folder(name)
            self.assertTrue(path is None or os.path.isabs(path))
        self.assertIsInstance(api.onedrive_folders(), list)
        self.assertIsInstance(api.drives_labelled("No Such Label Albumist"), list)


if __name__ == "__main__":
    unittest.main()
