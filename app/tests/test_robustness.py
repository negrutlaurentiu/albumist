"""Edge cases a downloaded build meets on real libraries: other spellings of the library path, folders that cannot be
read during a rescan, undo after a rescan, oversized panoramas, hostile request bodies. Synthetic data only."""

import http.client
import os
import tempfile
import threading
import time
import types
import unicodedata
import unittest

from PIL import Image, ImageDraw

from albumist import formats, library, paths, render, server
from albumist.project import StoreError, validate_export_dest


def photo(path, seed, size=(120, 80)):
    """A small JPEG whose content (and so byte size and fingerprint) differs per seed: never a duplicate."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im = Image.new("RGB", size, (seed * 37 % 256, 90, 200 - seed * 13 % 200))
    draw = ImageDraw.Draw(im)
    for k in range(5):
        x, y = (seed * 11 + k * 17) % size[0], (seed * 7 + k * 23) % size[1]
        draw.rectangle([x, y, x + 9 + k * 4, y + 6 + seed % 7], fill=(255 - 40 * k, seed * 29 % 256, 50 * k))
    im.save(path, "JPEG", quality=80 + seed % 15)


def tree(root):
    """Every file under root with its size and mtime: the library must look exactly the same after each test."""
    out = {}
    for folder, _, files in os.walk(root):
        for f in files:
            st = os.stat(os.path.join(folder, f))
            out[os.path.relpath(os.path.join(folder, f), root)] = (st.st_size, st.st_mtime_ns)
    return out


class Case(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)


class OtherSpellingOfTheLibraryTest(Case):
    """macOS (APFS/HFS+) treats NFC and NFD names as the same folder, and both macOS and Windows ignore case. A
    destination spelled differently from the library is still inside it and must be refused everywhere."""

    def setUp(self):
        super().setUp()
        self.nfd = unicodedata.normalize("NFD", "Vacanță 2024")
        self.nfc = unicodedata.normalize("NFC", "Vacanță 2024")
        self.library = os.path.join(self.root, self.nfd)
        photo(os.path.join(self.library, "IMG_20240714_102231.jpg"), 1)
        self.before = tree(self.library)

    def tearDown(self):
        self.assertEqual(tree(self.library), self.before, "the library folder must never change")

    def variants(self):
        out = []
        if os.path.isdir(os.path.join(self.root, self.nfc)):  # a normalisation-insensitive file system
            out.append(os.path.join(self.root, self.nfc, "Export"))
        if os.path.isdir(os.path.join(self.root, self.nfd.upper())):  # a case-insensitive file system
            out.append(os.path.join(self.root, self.nfd.upper(), "Export"))
        if not out:
            self.skipTest("this file system tells every spelling apart")
        return out

    def test_is_within_sees_the_same_folder(self):
        for dest in self.variants():
            with self.subTest(dest=dest):
                self.assertTrue(paths.is_within(dest, self.library))
                self.assertTrue(paths.is_within(os.path.dirname(dest), self.library))
        self.assertFalse(paths.is_within(os.path.join(self.root, "Other"), self.library))
        self.assertFalse(paths.is_within(self.root, self.library))  # the parent contains it, it is not inside

    def test_export_destination_refused(self):
        for dest in self.variants():
            with self.subTest(dest=dest):
                with self.assertRaises(StoreError) as ctx:
                    validate_export_dest(dest, self.library)
                self.assertEqual(ctx.exception.key, "export_dest_in_library")
                project = {"name": "A", "format": formats.preset("pockets-10x15-1v", 50), "pages": []}
                with self.assertRaises(ValueError):
                    render.export_project(project, {}, self.library, dest, "ro")
                self.assertFalse(os.path.exists(os.path.join(self.library, "Export")))

    def test_thumbnail_never_written_into_the_library(self):
        photos = library.scan(self.library)
        (p,) = photos.values()
        for dest in self.variants():
            with self.subTest(dest=dest):
                self.assertFalse(library.make_thumb(self.library, p, os.path.join(dest, p["id"] + ".jpg")))


@unittest.skipIf(os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0),
                 "needs POSIX permissions that apply to this user")
class UnreadableFolderDuringRescanTest(Case):
    """A folder that cannot be read for a moment (permission glitch, network share timeout, drive going to sleep)
    is not a folder whose photos were deleted: its photos keep their place in the album."""

    def setUp(self):
        super().setUp()
        self.library = os.path.join(self.root, "Poze")
        for i in range(3):
            photo(os.path.join(self.library, "2024 Iarna", f"IMG_2024010{i + 1}_101010.jpg"), i)
            photo(os.path.join(self.library, "2024 Vara", f"IMG_2024070{i + 1}_101010.jpg"), 10 + i)
        self.locked = os.path.join(self.library, "2024 Vara")

    def lock(self):
        os.chmod(self.locked, 0)
        self.addCleanup(os.chmod, self.locked, 0o755)

    def test_scan_keeps_known_photos_of_a_folder_it_cannot_read(self):
        known = library.scan(self.library)
        self.assertEqual(len(known), 6)
        self.lock()
        again = library.scan(self.library, known)
        self.assertEqual(sorted(again), sorted(known))
        self.assertEqual(library.scan(self.library), {k: v for k, v in again.items()
                                                      if v["folder"] == "2024 Iarna"})  # nothing known: nothing kept

    def test_rescan_keeps_the_album_layout(self):
        app = server.create_app(os.path.join(self.root, "data"))
        _, out = app.api_create({"name": "Iarna", "library": self.library,
                                 "format": formats.preset("pockets-10x15-2h", 50)})
        pid = out["id"]
        wait_job(app, pid)
        before = app.view(pid)
        self.assertEqual(len(app.placed_ids(before["pages"])), 6)
        self.lock()
        app.api_rescan({}, pid)
        job = wait_job(app, pid)
        after = app.view(pid)
        self.assertEqual(job.result["removed"], 0, job.result)
        self.assertEqual(after["pages"], before["pages"])


def wait_job(app, pid, kind="scan"):
    deadline = time.time() + 30
    while time.time() < deadline:
        job = app.job(pid, kind)
        if job is not None and job.state != "running":
            return job
        time.sleep(0.02)
    raise AssertionError(f"{kind} still running")


class LibraryGoneDuringRescanTest(Case):
    """The drive is unplugged while a rescan runs: the scan fails, nothing in the album changes."""

    def test_rescan_fails_and_keeps_the_album(self):
        lib_dir = os.path.join(self.root, "USB", "Poze")
        for i in range(4):
            photo(os.path.join(lib_dir, f"IMG_2024020{i + 1}_101010.jpg"), i)
        gone = {"now": False}

        def scan_libraries(libs, known=None, progress=lambda done, total: None, skip_missing=False):
            photos = library.scan_libraries(libs, None, progress, skip_missing)  # as if every file was read again
            if gone["now"]:
                os.rename(os.path.dirname(lib_dir), os.path.join(self.root, "unplugged"))
                photos = dict(list(photos.items())[:1])  # what was read before the drive went away
            return photos

        fake = types.SimpleNamespace(**{k: getattr(library, k) for k in dir(library) if not k.startswith("__")})
        fake.scan_libraries = scan_libraries
        app = server.create_app(os.path.join(self.root, "data"), library=fake)
        _, out = app.api_create({"name": "USB", "library": lib_dir, "format": formats.preset("pockets-10x15-2h", 50)})
        pid = out["id"]
        wait_job(app, pid)
        before = app.view(pid)
        index_before = app.photos(pid)
        gone["now"] = True
        app.api_rescan({}, pid)
        job = wait_job(app, pid)
        self.assertEqual((job.state, job.error), ("error", "library_unreadable"))
        after = app.view(pid)
        self.assertEqual(after["pages"], before["pages"])
        self.assertEqual(after["version"], before["version"])
        self.assertEqual(app.photos(pid), index_before)


class UndoAfterRescanTest(Case):
    """Undo restores an older layout that never saw the photos a rescan found since: they must stay in the album
    (as unplaced), not vanish into the index where no edit can reach them."""

    def test_new_photo_survives_undo_and_can_be_placed(self):
        lib_dir = os.path.join(self.root, "Poze")
        for i in range(4):
            photo(os.path.join(lib_dir, f"IMG_2024010{i + 1}_101010.jpg"), i)
        app = server.create_app(os.path.join(self.root, "data"))
        _, out = app.api_create({"name": "U", "library": lib_dir, "format": formats.preset("pockets-10x15-2h", 50)})
        pid = out["id"]
        wait_job(app, pid)
        view = app.view(pid)
        _, view = app.api_op({"version": view["version"], "op": "unplace", "cells": [{"page": 0, "slot": 0}]}, pid)
        photo(os.path.join(lib_dir, "IMG_20240110_101010.jpg"), 9)
        app.api_rescan({}, pid)
        self.assertEqual(wait_job(app, pid).result["new"], 1)
        (new,) = [i for i, p in app.photos(pid).items() if p["name"] == "IMG_20240110_101010.jpg"]
        for _ in range(2):  # undo the rescan's merge, then the user's own edit
            _, view = app.api_undo({"version": app.view(pid)["version"]}, pid)
            self.assertIn(new, view["unplaced"])
        _, view = app.api_redo({"version": view["version"]}, pid)
        self.assertIn(new, view["unplaced"])
        _, view = app.api_op({"version": view["version"], "op": "place", "photos": [new],
                              "at": {"page": 10, "slot": 0}}, pid)
        self.assertEqual(view["pages"][10]["slots"][0]["photos"], [new])
        self.assertNotIn(new, view["unplaced"])


class OversizedPanoramaTest(Case):
    """A 200-megapixel panorama is a photo, not a decompression bomb: it is indexed, thumbnailed and printed."""

    def test_indexed_thumbnailed_and_exported(self):
        lib_dir = os.path.join(self.root, "Poze")
        os.makedirs(lib_dir)
        Image.new("L", (20000, 10000), 120).save(os.path.join(lib_dir, "PANO_20240714_102231.jpg"), quality=30)
        photos = library.scan(lib_dir)
        self.assertEqual([p["name"] for p in photos.values()], ["PANO_20240714_102231.jpg"])
        (p,) = photos.values()
        self.assertEqual((p["w"], p["h"]), (20000, 10000))
        thumb = os.path.join(self.root, "thumb.jpg")
        self.assertTrue(library.make_thumb(lib_dir, p, thumb))
        with Image.open(thumb) as im:
            self.assertEqual(max(im.size), 480)
        fmt = formats.preset("pockets-13x18-1h", 50)
        pages = [{"slots": [{"photos": [p["id"]], "pos": "center", "rot": 0}]}]
        pages += [{"slots": [None]} for _ in range(fmt["sides"] - 1)]
        result = render.export_project({"name": "Pano", "format": fmt, "pages": pages}, photos, lib_dir,
                                       os.path.join(self.root, "out", "Pano"), "ro")
        self.assertEqual((result["files"], result["skipped"]), (1, []))


class TouchedFilesTest(Case):
    """A photo id includes the file's mtime. FAT cards report every mtime an hour off after a DST change, and sync or
    copy tools rewrite mtimes: that is still the same photo, and a photo edited in place keeps its spot too."""

    def setUp(self):
        super().setUp()
        self.library = os.path.join(self.root, "SD card", "DCIM")
        for i in range(6):
            photo(os.path.join(self.library, f"IMG_2024030{i + 1}_101010.jpg"), i)
        self.app = server.create_app(os.path.join(self.root, "data"))
        _, out = self.app.api_create({"name": "SD", "library": self.library,
                                      "format": formats.preset("pockets-10x15-2h", 50)})
        self.pid = out["id"]
        wait_job(self.app, self.pid)
        view = self.app.view(self.pid)
        _, self.view = self.app.api_op({"version": view["version"], "op": "swap", "a": {"page": 0, "slot": 0},
                                        "b": {"page": 2, "slot": 1}}, self.pid)  # arranged by hand

    def names(self, view):
        photos = self.app.photos(self.pid)
        return [[c and [photos[i]["name"] for i in c["photos"]] for c in pg["slots"]] for pg in view["pages"]]

    def rescan(self):
        self.app.api_rescan({}, self.pid)
        return wait_job(self.app, self.pid).result, self.app.view(self.pid)

    def test_shifted_mtimes_keep_the_layout_and_its_undo(self):
        names = self.names(self.view)
        for name in os.listdir(self.library):
            path = os.path.join(self.library, name)
            st = os.stat(path)
            os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 3600 * 10 ** 9))
        result, view = self.rescan()
        self.assertEqual((result["new"], result["removed"], result["changed"]), (0, 0, 6), result)
        self.assertEqual(self.names(view), names)
        self.assertEqual(view["unplaced"], [])
        _, undone = self.app.api_undo({"version": view["version"]}, self.pid)  # the hand swap, not a blank album
        self.assertEqual(self.names(undone)[0][0], names[2][1])
        self.assertEqual(self.names(undone)[2][1], names[0][0])
        self.assertEqual(undone["unplaced"], [])

    def test_photo_edited_in_place_keeps_its_slot(self):
        names = self.names(self.view)
        edited = names[0][0][0]
        old_id = self.view["pages"][0]["slots"][0]["photos"][0]
        with Image.open(os.path.join(self.library, edited)) as im:  # e.g. rotated in Preview / Photos: new bytes
            im.load()
            im.transpose(Image.Transpose.ROTATE_180).save(os.path.join(self.library, edited), quality=60)
        result, view = self.rescan()
        self.assertEqual((result["new"], result["removed"]), (0, 0), result)
        self.assertEqual(self.names(view), names)
        self.assertNotEqual(view["pages"][0]["slots"][0]["photos"][0], old_id)  # new id: a fresh thumbnail
        self.assertEqual(view["unplaced"], [])


def fuji_photo(path, seed, taken):
    """A synthetic Fuji photo: distinct content, EXIF Make/Model/DateTimeOriginal (the camera clock)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im = Image.new("RGB", (120, 80), (seed * 37 % 256, 90, 200 - seed * 13 % 200))
    draw = ImageDraw.Draw(im)
    for k in range(5):
        x, y = (seed * 11 + k * 17) % 120, (seed * 7 + k * 23) % 80
        draw.rectangle([x, y, x + 9 + k * 4, y + 6 + seed % 7], fill=(255 - 40 * k, seed * 29 % 256, 50 * k))
    exif = Image.Exif()
    exif[0x010F], exif[0x0110] = "FUJIFILM", "FinePix S2980"
    exif.get_ifd(0x8769)[0x9003] = taken
    im.save(path, "JPEG", quality=85, exif=exif)


class DateFixesAcrossRescansTest(Case):
    """SPEC §12.7: a date fix follows a photo whose id changed, forgets a photo that is gone, and keeps dating the
    photos a rescan finds in its folder."""

    def setUp(self):
        super().setUp()
        self.library = os.path.join(self.root, "Poze")
        self.folder = os.path.join(self.library, "2010 Munte")
        for i in range(5):
            fuji_photo(os.path.join(self.folder, f"DSCF{i + 1:04d}.JPG"), i, f"2010:01:0{1 + i // 2} 1{i}:00:00")
        self.app = server.create_app(os.path.join(self.root, "data"))
        _, out = self.app.api_create({"name": "D", "library": self.library,
                                      "format": formats.preset("pockets-10x15-2h", 50)})
        self.pid = out["id"]
        wait_job(self.app, self.pid)
        self.ids = {p["name"]: i for i, p in self.app.photos(self.pid).items()}
        view = self.app.view(self.pid)
        _, view = self.app.api_dates_write({"version": view["version"], "action": "shift_rule", "lib": "",
                                            "folder": "2010 Munte", "camera": "FUJIFILM FinePix S2980",
                                            "anchor": self.ids["DSCF0001.JPG"], "date": "2010-07-14"}, self.pid)
        _, self.view = self.app.api_dates_write({"version": view["version"], "action": "set_photos",
                                                 "photos": [self.ids["DSCF0003.JPG"]], "date": "2011-03-01"},
                                                self.pid)

    def rescan(self, place=False):
        self.app.api_rescan({"place": place}, self.pid)
        return wait_job(self.app, self.pid).result, self.app.view(self.pid)

    def edit_in_place(self, name):
        path = os.path.join(self.folder, name)
        with Image.open(path) as im:  # rotated in another app: new bytes, same EXIF, same path
            im.load()
            exif = im.info["exif"]
            im.transpose(Image.Transpose.ROTATE_180).save(path, quality=60, exif=exif)

    def test_edited_photos_keep_their_override_and_the_rule_anchor(self):
        self.edit_in_place("DSCF0001.JPG")
        self.edit_in_place("DSCF0003.JPG")
        result, view = self.rescan()
        self.assertEqual((result["new"], result["removed"], result["changed"]), (0, 0, 2), result)
        new = {p["name"]: i for i, p in self.app.photos(self.pid).items()}
        self.assertNotEqual(new["DSCF0003.JPG"], self.ids["DSCF0003.JPG"])
        self.assertEqual(view["date_fixes"]["rules"][0]["anchor"]["photo"], new["DSCF0001.JPG"])
        self.assertEqual(list(view["date_fixes"]["photos"]), [new["DSCF0003.JPG"]])
        photos = self.app.photos(self.pid)
        self.assertEqual(photos[new["DSCF0003.JPG"]]["taken"], "2011-03-01T12:00:00")
        self.assertEqual(photos[new["DSCF0001.JPG"]]["taken"], "2010-07-14T10:00:00")
        _, undone = self.app.api_undo({"version": view["version"]}, self.pid)  # undo history was renamed too
        self.assertEqual(undone["date_fixes"]["rules"][0]["anchor"]["photo"], new["DSCF0001.JPG"])
        self.assertNotIn("photos", undone["date_fixes"])

    def test_vanished_override_dropped_and_rule_dates_new_photos(self):
        os.remove(os.path.join(self.folder, "DSCF0003.JPG"))
        fuji_photo(os.path.join(self.folder, "DSCF0006.JPG"), 6, "2010:01:03 18:00:00")
        result, view = self.rescan(place=True)
        self.assertEqual((result["new"], result["removed"]), (1, 1), result)
        self.assertNotIn("photos", view["date_fixes"])  # the override of the photo that is gone
        self.assertEqual(len(view["date_fixes"]["rules"]), 1)  # the folder's rule stays
        photos = self.app.photos(self.pid)
        (new,) = [i for i, p in photos.items() if p["name"] == "DSCF0006.JPG"]
        self.assertEqual((photos[new]["taken"], photos[new]["date_source"]), ("2010-07-16T18:00:00", "user_shift"))
        order = [photos[i]["name"] for i in self.app.placed_ids(view["pages"])]
        self.assertEqual(order, ["DSCF0001.JPG", "DSCF0002.JPG", "DSCF0004.JPG", "DSCF0005.JPG", "DSCF0006.JPG"])


class DamagedIndexTest(Case):
    def test_album_opens_and_a_rescan_rebuilds_the_index(self):
        lib_dir = os.path.join(self.root, "Poze")
        for i in range(4):
            photo(os.path.join(lib_dir, f"IMG_2024030{i + 1}_101010.jpg"), i)
        app = server.create_app(os.path.join(self.root, "data"))
        _, out = app.api_create({"name": "C", "library": lib_dir, "format": formats.preset("pockets-10x15-2h", 50)})
        pid = out["id"]
        wait_job(app, pid)
        pages = app.view(pid)["pages"]
        with open(app.store.index_path(pid), "wb") as fh:
            fh.write(b'{"photos": {"p12')  # cut short by a disk error
        with self.assertLogs("albumist.project", "WARNING"):
            self.assertEqual(app.view(pid)["pages"], pages)
            app.api_rescan({}, pid)
            self.assertEqual(wait_job(app, pid).state, "done")
        self.assertEqual(app.view(pid)["pages"], pages)
        self.assertEqual(len(app.photos(pid)), 4)


class PickExportFolderTest(Case):
    """Picking Desktop (a folder with files) exports into Desktop/<album>, not into a new "Desktop (2)" beside it;
    picking the root of a drive works although nothing can be created next to the drive."""

    def setUp(self):
        super().setUp()
        self.library = os.path.join(self.root, "Poze")
        for i in range(3):
            photo(os.path.join(self.library, f"IMG_2024020{i + 1}_101010.jpg"), i)
        self.desktop = os.path.join(self.root, "home", "Desktop")
        self.drive = os.path.join(self.root, "Volumes", "USB")
        for folder in (self.desktop, self.drive):
            os.makedirs(folder)
            with open(os.path.join(folder, "old.txt"), "w") as fh:
                fh.write("x")
        self.empty = os.path.join(self.root, "home", "Nou")
        os.makedirs(self.empty)
        self.picks = []
        self.app = server.create_app(os.path.join(self.root, "data"),
                                     pick_folder=lambda purpose, initial=None: self.picks.pop(0))
        _, out = self.app.api_create({"name": "Vară: la mare", "library": self.library,
                                      "format": formats.preset("pockets-10x15-2h", 50)})
        self.pid = out["id"]
        wait_job(self.app, self.pid)

    def export_to_pick(self, picked):
        self.picks.append(picked)
        _, out = self.app.api_pick_export_folder({"project": self.pid})
        self.app.api_export_start({"dest": out["path"]}, self.pid)
        job = wait_job(self.app, self.pid, "export")
        self.assertEqual(job.state, "done", (job.error, job.detail))
        return out["path"], job.result["dir"]

    def test_folder_with_files_gets_an_album_folder(self):
        path, written = self.export_to_pick(self.desktop)
        self.assertEqual(path, os.path.join(self.desktop, "Vară la mare"))
        self.assertEqual(written, path)
        self.assertEqual(sorted(os.listdir(os.path.dirname(self.desktop))), ["Desktop", "Nou"])

    def test_empty_folder_is_used_as_is(self):
        self.assertEqual(self.export_to_pick(self.empty), (self.empty, self.empty))

    @unittest.skipIf(os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0), "POSIX permissions")
    def test_drive_root_beside_a_read_only_folder(self):
        os.chmod(os.path.dirname(self.drive), 0o555)  # like /Volumes: the drive is writable, its parent is not
        self.addCleanup(os.chmod, os.path.dirname(self.drive), 0o755)
        path, written = self.export_to_pick(self.drive)
        self.assertEqual(written, os.path.join(self.drive, "Vară la mare"))

    def test_parent_of_a_library_named_like_the_album(self):
        self.app.store.set_fields(self.pid, name="Poze")  # the album is named like its photo folder
        path, written = self.export_to_pick(self.root)  # the folder that holds the library
        self.assertEqual(path, os.path.join(self.root, "Poze (2)"))
        self.assertEqual(written, path)

    def test_without_a_project_the_pick_is_returned_unchanged(self):
        self.picks.append(self.desktop)
        self.assertEqual(self.app.api_pick_export_folder({}), (200, {"path": self.desktop}))


class HostileBodyTest(Case):
    def test_deeply_nested_json_is_a_400(self):
        app = server.create_app(os.path.join(self.root, "data"))
        httpd = server.make_server(app, 0)
        threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        for body in (b"[" * 100000 + b"]" * 100000, b'{"a":' * 50000 + b"1" + b"}" * 50000):
            conn = http.client.HTTPConnection("127.0.0.1", app.port, timeout=20)
            try:
                conn.request("POST", "/api/formats/preview", body=body, headers={
                    "Host": f"127.0.0.1:{app.port}", "X-Albumist-Token": app.token,
                    "Content-Type": "application/json"})
                resp = conn.getresponse()
                self.assertEqual(resp.status, 400, resp.read()[:200])
                resp.read()
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
