"""Albums with several photo folders (SPEC §11.1): keyed photo ids, scanning and resolving across folders, the v0.1
migration, overlap validation, adding/removing folders through the API (undoable), rescans with a folder missing,
and export destinations checked against every folder. Synthetic images only; no folder is ever written."""

import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
import unicodedata
import unittest

from PIL import Image, ImageDraw

from albumist import formats, library, paths, server
from albumist.project import (
    ProjectStore,
    StoreError,
    folder_key,
    libraries_of,
    validate_export_dest,
    validate_library,
    validate_video_dest,
)
from tests.test_server import ServerTestBase, listing


def photo(path, seed, size=(120, 80), taken=None):
    """A small JPEG whose content differs per seed (never a duplicate of another seed)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im = Image.new("RGB", size, (seed * 37 % 256, 90, 200 - seed * 13 % 200))
    draw = ImageDraw.Draw(im)
    for k in range(5):
        x, y = (seed * 11 + k * 17) % size[0], (seed * 7 + k * 23) % size[1]
        draw.rectangle([x, y, x + 9 + k * 4, y + 6 + seed % 7], fill=(255 - 40 * k, seed * 29 % 256, 50 * k))
    kwargs = {}
    if taken:
        exif = Image.Exif()
        exif[0x0132] = taken
        kwargs["exif"] = exif
    im.save(path, "JPEG", quality=80 + seed % 15, **kwargs)
    return path


def wait_job(app, pid, kind="scan"):
    deadline = time.time() + 30
    while time.time() < deadline:
        job = app.job(pid, kind)
        if job is not None and job.state != "running":
            return job
        time.sleep(0.02)
    raise AssertionError(f"{kind} still running")


class Case(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)


# ---------------------------------------------------------------- library.py

class ScanLibrariesTest(Case):
    def setUp(self):
        super().setUp()
        self.a = os.path.join(self.root, "Telefon")
        self.b = os.path.join(self.root, "Camera")
        photo(os.path.join(self.a, "IMG_1.jpg"), 1, taken="2024:05:01 10:00:00")
        photo(os.path.join(self.b, "IMG_1.jpg"), 2, taken="2024:05:02 10:00:00")  # same name, other folder
        photo(os.path.join(self.b, "sub", "IMG_2.jpg"), 3, taken="2024:05:03 10:00:00")
        self.libs = [{"key": "", "path": self.a}, {"key": "f1234567", "path": self.b}]

    def test_ids_lib_and_the_v01_formula(self):
        photos = library.scan_libraries(self.libs)
        self.assertEqual(len(photos), 3)
        by = {(p["lib"], p["rel"]): p for p in photos.values()}
        self.assertEqual(set(by), {("", "IMG_1.jpg"), ("f1234567", "IMG_1.jpg"), ("f1234567", "sub/IMG_2.jpg")})
        first = by[("", "IMG_1.jpg")]
        st = os.stat(os.path.join(self.a, "IMG_1.jpg"))
        self.assertEqual(first["id"], "p" + hashlib.sha1(f"IMG_1.jpg|{st.st_size}|{st.st_mtime_ns}".encode())
                         .hexdigest()[:11])  # key "": exactly the v0.1 id
        other = by[("f1234567", "IMG_1.jpg")]
        st = os.stat(os.path.join(self.b, "IMG_1.jpg"))
        self.assertEqual(other["id"], "p" + hashlib.sha1(
            f"f1234567|IMG_1.jpg|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:11])
        self.assertEqual(library.scan(self.a), {first["id"]: first})  # the single-folder wrapper agrees

    def test_progress_counts_every_folder(self):
        seen = []
        library.scan_libraries(self.libs, progress=lambda d, t: seen.append((d, t)))
        self.assertEqual((seen[0], seen[-1]), ((0, 3), (3, 3)))

    def test_incremental_reuse_is_per_folder(self):
        known = library.scan_libraries(self.libs)
        marked = {i: dict(p, marker=True) for i, p in known.items()}
        again = library.scan_libraries(self.libs, marked)
        self.assertTrue(all(p.get("marker") for p in again.values()))
        # an index entry of another folder with the same rel/size is not reused for this one
        moved = [{"key": "", "path": self.a}, {"key": "f7654321", "path": self.b}]
        fresh = library.scan_libraries(moved, marked)
        self.assertEqual(sum(1 for p in fresh.values() if p.get("marker")), 1)
        self.assertEqual({p["lib"] for p in fresh.values()}, {"", "f7654321"})

    def test_missing_folder_raises_or_keeps_its_photos(self):
        known = library.scan_libraries(self.libs)
        shutil.move(self.b, self.b + "-unplugged")
        with self.assertRaises(FileNotFoundError) as ctx:
            library.scan_libraries(self.libs, known)
        self.assertIsInstance(ctx.exception, library.FolderMissing)
        self.assertEqual(ctx.exception.key, "f1234567")
        with self.assertLogs("albumist.library", "WARNING"):
            kept = library.scan_libraries(self.libs, known, skip_missing=True)
            nothing_known = library.scan_libraries(self.libs, None, skip_missing=True)
        self.assertEqual(kept, known)
        self.assertEqual(nothing_known.keys(), {i for i, p in known.items() if p["lib"] == ""})

    def test_exact_copy_in_another_folder_is_a_duplicate(self):
        shutil.copy2(os.path.join(self.a, "IMG_1.jpg"), os.path.join(self.b, "copy.jpg"))
        photos = library.scan_libraries(self.libs)
        dups = [p for p in photos.values() if p["dup_of"]]
        self.assertEqual(len(dups), 1)
        self.assertNotEqual(photos[dups[0]["dup_of"]]["lib"], dups[0]["lib"])  # one copy per folder, one kept

    def test_resolve_and_root_for(self):
        photos = library.scan_libraries(self.libs)
        for p in photos.values():
            root = self.a if p["lib"] == "" else self.b
            self.assertEqual(library.resolve(self.libs, p), os.path.realpath(os.path.join(root, *p["rel"].split("/"))))
            self.assertEqual(library.root_for(self.libs, p), root)
        one = next(iter(photos.values()))
        for bad in (dict(one, lib="f0000000"), dict(one, rel="../outside.jpg"), dict(one, rel="/etc/passwd")):
            with self.subTest(photo=bad), self.assertRaises(ValueError):
                library.resolve(self.libs, bad)
        legacy = {k: v for k, v in one.items() if k != "lib"} if one["lib"] == "" else None
        if legacy:  # a v0.1 index entry (no "lib") belongs to the first folder
            self.assertEqual(library.resolve(self.libs, legacy), library.resolve(self.libs, one))
        self.assertEqual(library.resolve(self.a, dict(one, lib="")), library.resolve(self.libs, dict(one, lib="")))

    def test_folder_display_name(self):
        nfd = unicodedata.normalize("NFD", "Vacanță")
        self.assertEqual(library.folder_display_name(os.path.join(self.root, nfd)), "Vacanță")
        self.assertEqual(library.folder_display_name(self.b + os.sep), "Camera")
        self.assertEqual(library.folder_display_name(os.sep), os.sep)
        self.assertEqual(library.folder_display_name(""), "")

    @unittest.skipIf(os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0), "POSIX permissions")
    def test_unreadable_subfolder_keeps_only_its_own_folder_photos(self):
        known = library.scan_libraries(self.libs)
        locked = os.path.join(self.b, "sub")
        os.chmod(locked, 0)
        self.addCleanup(os.chmod, locked, 0o755)
        with self.assertLogs("albumist.library", "WARNING"):
            again = library.scan_libraries(self.libs, known)
        self.assertEqual(sorted(again), sorted(known))


# ---------------------------------------------------------------- project.py / paths.py

class FolderValidationTest(Case):
    def setUp(self):
        super().setUp()
        self.data = os.path.join(self.root, "data")
        self.a = os.path.join(self.root, "Poze", "Vară")
        self.b = os.path.join(self.root, "Camera")
        for folder in (self.a, self.b, os.path.join(self.a, "Iunie")):
            os.makedirs(folder, exist_ok=True)

    def test_overlaps_refused(self):
        cases = [self.a, os.path.join(self.a, "Iunie"), os.path.dirname(self.a),
                 os.path.join(os.path.dirname(self.a), "..", "Poze", "Vară")]
        nfc_dir = os.path.join(self.root, "Poze", unicodedata.normalize("NFD", "Vară"))
        if sys.platform == "darwin" and os.path.isdir(nfc_dir):
            cases.append(nfc_dir)  # the same folder typed in the other Unicode form
        upper = os.path.join(self.root, "POZE", "Vară")
        if os.path.isdir(upper):
            cases.append(upper)  # case-insensitive file system
        for path in cases:
            with self.subTest(path=path), self.assertRaises(StoreError) as ctx:
                validate_library(path, self.data, [self.a])
            self.assertEqual(ctx.exception.key, "folder_overlaps")
        self.assertEqual(validate_library(self.b, self.data, [self.a]), os.path.realpath(self.b))
        self.assertEqual(validate_library(self.b, self.data, [{"key": "", "path": self.a}]), os.path.realpath(self.b))
        with self.assertRaises(StoreError) as ctx:
            validate_library(self.root, self.data, [])
        self.assertEqual(ctx.exception.key, "library_overlaps_app_data")

    def test_export_and_video_destinations_checked_against_every_folder(self):
        libs = [{"key": "", "path": self.a}, {"key": "f1", "path": self.b}]
        for dest in (os.path.join(self.b, "out"), os.path.join(self.a, "Iunie", "x")):
            with self.subTest(dest=dest), self.assertRaises(StoreError) as ctx:
                validate_export_dest(dest, libs)
            self.assertEqual(ctx.exception.key, "export_dest_in_library")
        self.assertEqual(validate_export_dest(os.path.join(self.root, "out"), libs), os.path.join(self.root, "out"))
        ok = os.path.join(self.root, "out", "Album.mp4")
        self.assertEqual(validate_video_dest(ok, libs), ok)
        cases = [(os.path.join(self.b, "Album.mp4"), "export_dest_in_library"),
                 (os.path.join(self.root, "Album.mov"), "video_dest_invalid"),
                 (os.path.join(self.root, ".mp4"), "video_dest_invalid"),
                 ("Album.mp4", "video_dest_invalid"), (None, "video_dest_invalid"),
                 (os.path.join(self.root, "dir.mp4"), "video_dest_invalid")]
        os.makedirs(os.path.join(self.root, "dir.mp4"))
        for dest, key in cases:
            with self.subTest(dest=dest), self.assertRaises(StoreError) as ctx:
                validate_video_dest(dest, libs)
            self.assertEqual(ctx.exception.key, key)

    def test_unique_file(self):
        target = os.path.join(self.root, "Album.mp4")
        self.assertEqual(paths.unique_file(target), target)
        for name in ("Album.mp4", "Album (2).mp4"):
            open(os.path.join(self.root, name), "w").close()
        self.assertEqual(paths.unique_file(target), os.path.join(self.root, "Album (3).mp4"))
        self.assertEqual(paths.unique_file(os.path.join(self.root, "Album (2).mp4")),
                         os.path.join(self.root, "Album (3).mp4"))
        self.assertEqual(paths.default_export_dir("X", [self.a, os.path.expanduser("~")]), None)

    def test_folder_keys(self):
        key = folder_key("/x/Poze")
        self.assertRegex(key, r"^f[0-9a-f]{7}$")
        self.assertEqual(key, "f" + hashlib.sha1(b"/x/Poze").hexdigest()[:7])
        self.assertNotEqual(folder_key("/x/Poze", {key}), key)
        self.assertEqual(folder_key("/x/Poze"), key)  # stable


class StoreMigrationTest(Case):
    def setUp(self):
        super().setUp()
        self.store = ProjectStore(os.path.join(self.root, "data"))
        self.fmt = formats.preset("pockets-10x15-2h", 50)

    def test_create_with_several_folders(self):
        p = self.store.create("Două", ["/a/one", "/b/two"], self.fmt)
        self.assertNotIn("library", p)
        self.assertEqual([(lib["key"], lib["path"]) for lib in p["libraries"]],
                         [("", "/a/one"), (folder_key("/b/two"), "/b/two")])
        self.assertEqual(self.store.create("Una", "/a/one", self.fmt)["libraries"][0]["key"], "")

    def test_v01_project_is_migrated_once(self):
        p = self.store.create("Vechi", "/a/one", self.fmt)
        old = {k: v for k, v in p.items() if k != "libraries"}
        old["library"] = "/a/one"
        path = os.path.join(self.store.project_dir(p["id"]), "project.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(old, fh)
        loaded = self.store.load(p["id"])
        self.assertNotIn("library", loaded)
        self.assertEqual(loaded["libraries"], [{"key": "", "path": "/a/one", "added": p["created"]}])
        self.assertEqual(loaded["version"], p["version"])  # a migration is not an edit
        with open(path, encoding="utf-8") as fh:
            self.assertEqual(json.load(fh), loaded)  # saved back
        self.assertEqual(self.store.history_counts(p["id"]), (0, 0))

    def test_undo_restores_folders_and_an_absent_slideshow(self):
        pid = self.store.create("U", "/a/one", self.fmt)["id"]
        self.store.mutate(pid, None, lambda d: d["libraries"].append({"key": "f1234567", "path": "/b", "added": None}))
        self.store.mutate(pid, None, lambda d: d.update(slideshow={"seconds": 5.0}))
        u = self.store.undo(pid, None)
        self.assertNotIn("slideshow", u)
        self.assertEqual(len(u["libraries"]), 2)
        u = self.store.undo(pid, None)
        self.assertEqual([lib["key"] for lib in u["libraries"]], [""])
        r = self.store.redo(pid, None)
        self.assertEqual(len(r["libraries"]), 2)
        r = self.store.redo(pid, None)
        self.assertEqual(r["slideshow"], {"seconds": 5.0})

    def test_libraries_of_ignores_malformed_entries(self):
        project = {"libraries": [{"key": "", "path": "/a"}, {"key": "", "path": "/dup"}, {"key": "x", "path": "/b"},
                                 {"key": "f1234567", "path": "relative"}, "junk", {"key": "f7654321", "path": "/c"}]}
        self.assertEqual([lib["key"] for lib in libraries_of(project)], ["", "f7654321"])


# ---------------------------------------------------------------- the API

class FoldersApiTest(ServerTestBase):
    def setUp(self):
        super().setUp()
        self.second = os.path.join(self.root, "Camera")
        photo(os.path.join(self.second, "2024 Trip", "beach.jpg"), 41, taken="2024:03:16 12:00:00")  # same rel as A
        photo(os.path.join(self.second, "IMG_20240318_080000.jpg"), 42, (80, 120), taken="2024:03:18 08:00:00")
        self.before_second = listing(self.second)

    def tearDown(self):
        try:
            self.assertEqual(listing(self.second), self.before_second, "the second folder must never change")
        finally:
            super().tearDown()

    def create_two(self):
        status, out = self.api("POST", "/api/projects", {"name": "Două", "libraries": [self.library_dir, self.second],
                                                         "format": self.preset_format()})
        self.assertEqual(status, 200, out)
        view = self.wait(f"/api/projects/{out['id']}")
        self.assertEqual(view["scan"]["state"], "done", view["scan"])
        return view

    def all_ids(self, view):
        return set(self.app.placed_ids(view["pages"])) | set(view["unplaced"]) | set(view["excluded"])

    def test_create_with_two_folders_view_photos_and_images(self):
        view = self.create_two()
        pid = view["id"]
        key2 = folder_key(self.second)
        self.assertEqual(view["libraries"], [
            {"key": "", "path": self.library_dir, "name": "Photos", "photos": 5, "in_album": 5},
            {"key": key2, "path": self.second, "name": "Camera", "photos": 2, "in_album": 2}])
        self.assertEqual(view["library"], self.library_dir)
        photos = self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]
        self.assertEqual(len(photos), 7)
        beaches = [p for p in photos if p["rel"] == "2024 Trip/beach.jpg"]
        self.assertEqual(sorted(p["lib"] for p in beaches), sorted(["", key2]))
        self.assertEqual(len(self.all_ids(view)), 7)
        thumbs = []
        for p in beaches:
            status, resp, data = self.request("GET", f"/img/thumb/{pid}/{p['id']}?t={self.app.token}", token=False)
            self.assertEqual(status, 200)
            thumbs.append(data)
        self.assertNotEqual(thumbs[0], thumbs[1])  # each from its own folder

    def test_create_refuses_overlapping_or_too_many_folders(self):
        fmt = self.preset_format()
        for libs, key, index in [([self.library_dir, os.path.join(self.library_dir, "Winter")], "folder_overlaps", 1),
                                 ([self.library_dir, self.library_dir], "folder_overlaps", 1),
                                 (["relative", self.second], "library_invalid", 0),
                                 ([self.second, os.path.join(self.root, "nope")], "library_not_found", 1),
                                 ([self.second, self.root], "library_overlaps_app_data", 1),
                                 ([], "library_invalid", None), ("x", "library_invalid", None),
                                 ([self.second] * 21, "too_many_folders", None)]:
            with self.subTest(libs=libs):
                status, out = self.api("POST", "/api/projects", {"name": "A", "libraries": libs, "format": fmt})
                self.assertEqual((status, out["error"], out.get("index")), (400, key, index), out)
        self.assertEqual(self.api("GET", "/api/state")[1]["projects"], [])

    def test_add_folder_by_date_is_one_undo_step(self):
        view = self.create_project()
        pid, v = view["id"], view["version"]
        before_pages = view["pages"]
        status, out = self.api("POST", f"/api/projects/{pid}/folders", {"version": v, "add": self.second})
        self.assertEqual(status, 200, out)
        self.assertEqual([lib["key"] for lib in out["libraries"]], ["", folder_key(self.second)])
        after = self.wait(f"/api/projects/{pid}")
        self.assertEqual(after["scan"]["result"]["new"], 2, after["scan"])
        placed = self.app.placed_ids(after["pages"])
        self.assertEqual(len(placed) + len(after["unplaced"]), 7)
        new = {p["id"] for p in self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"] if p["lib"]}
        self.assertTrue(new <= set(placed), "placed by date")
        status, undone = self.api("POST", f"/api/projects/{pid}/undo", {"version": after["version"]})
        self.assertEqual(status, 200, undone)
        self.assertEqual([lib["key"] for lib in undone["libraries"]], [""])
        self.assertEqual(undone["pages"], before_pages)
        self.assertEqual(len(self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]), 5)
        status, redone = self.api("POST", f"/api/projects/{pid}/redo", {"version": undone["version"]})
        self.assertEqual(redone["pages"], after["pages"])
        self.assertEqual(redone["libraries"][1]["photos"], 2)

    def test_add_folder_unplaced(self):
        view = self.create_project()
        pid = view["id"]
        self.api("POST", f"/api/projects/{pid}/folders", {"version": view["version"], "add": self.second,
                                                          "place": "unplaced"})
        after = self.wait(f"/api/projects/{pid}")
        self.assertEqual(after["pages"], view["pages"])
        self.assertEqual(len(after["unplaced"]), len(view["unplaced"]) + 2)

    def test_add_folder_refusals(self):
        view = self.create_project()
        pid, v = view["id"], view["version"]
        cases = [({"add": os.path.join(self.library_dir, "Winter")}, 400, "folder_overlaps"),
                 ({"add": self.root}, 400, "library_overlaps_app_data"),
                 ({"add": "relative/dir"}, 400, "library_invalid"),
                 ({"add": os.path.join(self.root, "nope")}, 400, "library_not_found"),
                 ({"add": self.second, "place": "anywhere"}, 400, "bad_args"),
                 ({"add": self.second, "remove": ""}, 400, "bad_args"),
                 ({}, 400, "bad_args"),
                 ({"remove": 5}, 400, "bad_args"),
                 ({"remove": "f0000000"}, 404, "folder_not_found"),
                 ({"remove": ""}, 400, "last_folder")]
        for body, status_code, key in cases:
            with self.subTest(body=body):
                status, out = self.api("POST", f"/api/projects/{pid}/folders", dict(body, version=v))
                self.assertEqual((status, out["error"]), (status_code, key), out)
        status, out = self.api("POST", f"/api/projects/{pid}/folders", {"add": self.second})
        self.assertEqual((status, out["error"]), (400, "version_required"))
        status, out = self.api("POST", f"/api/projects/{pid}/folders", {"add": self.second, "version": v - 1})
        self.assertEqual((status, out["error"]), (409, "stale_version"))
        status, out = self.api("POST", "/api/projects/0123456789ab/folders", {"add": self.second, "version": 1})
        self.assertEqual((status, out["error"]), (404, "project_not_found"))
        self.assertEqual(self.api("GET", f"/api/projects/{pid}")[1]["version"], v)  # nothing changed

    def test_remove_folder_and_undo(self):
        view = self.create_two()
        pid = view["id"]
        key2 = view["libraries"][1]["key"]
        photos = self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]
        second_ids = {p["id"] for p in photos if p["lib"] == key2}
        _, view = self.api("POST", f"/api/projects/{pid}/op", {"version": view["version"], "op": "exclude",
                                                              "photos": [sorted(second_ids)[0]]})
        self.assertEqual((view["libraries"][1]["photos"], view["libraries"][1]["in_album"]), (2, 1))
        status, out = self.api("POST", f"/api/projects/{pid}/folders", {"version": view["version"], "remove": key2})
        self.assertEqual(status, 200, out)
        self.assertEqual([lib["key"] for lib in out["libraries"]], [""])
        self.assertFalse(self.all_ids(out) & second_ids)
        self.assertEqual(len(self.app.placed_ids(out["pages"])), len(self.app.placed_ids(view["pages"]))
                         - len(set(self.app.placed_ids(view["pages"])) & second_ids))
        self.assertEqual({p["lib"] for p in self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]}, {""})
        some = sorted(second_ids)[0]
        self.assertEqual(self.request("GET", f"/img/thumb/{pid}/{some}?t={self.app.token}", token=False)[0], 404)
        status, undone = self.api("POST", f"/api/projects/{pid}/undo", {"version": out["version"]})
        self.assertEqual((undone["pages"], undone["unplaced"], undone["excluded"]),
                         (view["pages"], view["unplaced"], view["excluded"]))
        self.assertEqual(undone["libraries"][1]["photos"], 2)

    def test_removing_a_folder_drops_its_date_fixes_and_undo_brings_them_back(self):
        view = self.create_two()
        pid, key2 = view["id"], view["libraries"][1]["key"]
        photos = self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]
        second = sorted(p["id"] for p in photos if p["lib"] == key2 and not p["dup_of"])
        rules = [{"lib": key2, "folder": "", "camera": None, "kind": "set", "date": "2019-05", "only": "all"},
                 {"lib": "", "folder": "2024 Trip", "camera": None, "kind": "keep"}]
        v = view["version"]
        for rule in rules:
            status, out = self.api("POST", f"/api/projects/{pid}/dates",
                                   {"version": v, "action": "set_rule", "rule": rule})
            self.assertEqual(status, 200, out)
            v = out["version"]
        beach2 = next(p["id"] for p in photos if p["lib"] == key2 and p["name"] == "beach.jpg")
        status, out = self.api("POST", f"/api/projects/{pid}/dates",
                               {"version": v, "action": "set_photos", "photos": [beach2], "date": "2018"})
        self.assertEqual(status, 200, out)
        fixes = out["date_fixes"]
        self.assertEqual((len(fixes["rules"]), list(fixes["photos"])), (2, [beach2]))
        status, removed = self.api("POST", f"/api/projects/{pid}/folders", {"version": out["version"],
                                                                             "remove": key2})
        self.assertEqual(status, 200, removed)
        self.assertEqual(removed["date_fixes"], {"rules": [rules[1]]})
        status, undone = self.api("POST", f"/api/projects/{pid}/undo", {"version": removed["version"]})
        self.assertEqual(undone["date_fixes"], fixes)
        taken = {p["id"]: p for p in self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]}
        self.assertEqual((taken[beach2]["taken"], taken[beach2]["date_source"]), ("2018-07-01T12:00:00", "user"))
        self.assertTrue(second)

    def backup_with_copy(self):
        """A backup folder holding a byte-identical copy of the album's beach.jpg, under a folder name that sorts first
        (so the date order alone would keep the backup's copy and call the album's own one the duplicate)."""
        backup = os.path.join(self.root, "Backup")
        os.makedirs(os.path.join(backup, "0 Phone"))
        shutil.copy2(os.path.join(self.library_dir, "2024 Trip", "beach.jpg"),
                     os.path.join(backup, "0 Phone", "beach.jpg"))
        return backup

    def copies(self, pid, view, name="beach.jpg"):
        """[(lib key, dup_of is set, times on a page, times unplaced)] of every copy of `name` in the album."""
        photos = self.app.photos(pid)
        placed = self.app.placed_ids(view["pages"])
        return sorted((p["lib"], bool(p["dup_of"]), placed.count(i), view["unplaced"].count(i))
                      for i, p in photos.items() if p["name"] == name)

    def test_added_folder_with_a_copy_does_not_put_the_photo_in_twice(self):
        view = self.create_project()
        pid = view["id"]
        self.assertEqual(self.copies(pid, view), [("", False, 1, 0)])
        backup = self.backup_with_copy()
        for place in ("by_date", "unplaced"):
            with self.subTest(place=place):
                _, out = self.api("POST", f"/api/projects/{pid}/folders",
                                  {"version": view["version"], "add": backup, "place": place})
                after = self.wait(f"/api/projects/{pid}")
                key = after["libraries"][1]["key"]
                self.assertEqual(self.copies(pid, after), [("", False, 1, 0), (key, True, 0, 0)])
                self.assertEqual(after["stats"]["photos_placed"], view["stats"]["photos_placed"])
                _, view = self.api("POST", f"/api/projects/{pid}/undo", {"version": after["version"]})

    def test_removing_the_folder_of_the_kept_copy_keeps_the_photo_in_place(self):
        backup = self.backup_with_copy()
        status, out = self.api("POST", "/api/projects", {"name": "Copii", "libraries": [self.library_dir, backup],
                                                         "format": self.preset_format()})
        pid = out["id"]
        both = self.wait(f"/api/projects/{pid}")
        key = both["libraries"][1]["key"]
        self.assertEqual(self.copies(pid, both), [("", True, 0, 0), (key, False, 1, 0)])  # the first sorted copy
        slot = next((i, j) for i, pg in enumerate(both["pages"]) for j, c in enumerate(pg["slots"])
                    if c and self.app.photos(pid)[c["photos"][0]]["name"] == "beach.jpg")
        _, removed = self.api("POST", f"/api/projects/{pid}/folders", {"version": both["version"], "remove": key})
        self.assertEqual(self.copies(pid, removed), [("", False, 1, 0)])  # same picture, same slot, its other copy
        cell = removed["pages"][slot[0]]["slots"][slot[1]]
        self.assertEqual(self.app.photos(pid)[cell["photos"][0]]["lib"], "")
        _, undone = self.api("POST", f"/api/projects/{pid}/undo", {"version": removed["version"]})
        self.assertEqual(self.copies(pid, undone), [("", True, 0, 0), (key, False, 1, 0)])
        _, redone = self.api("POST", f"/api/projects/{pid}/redo", {"version": undone["version"]})
        self.assertEqual(self.copies(pid, redone), [("", False, 1, 0)])
        self.api("POST", f"/api/projects/{pid}/rescan", {})
        self.assertEqual(self.copies(pid, self.wait(f"/api/projects/{pid}")), [("", False, 1, 0)])

    def test_removed_folder_survives_a_rescan_before_undo(self):
        view = self.create_two()
        pid = view["id"]
        key2 = view["libraries"][1]["key"]
        second_ids = {p["id"] for p in self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]
                      if p["lib"] == key2}
        _, out = self.api("POST", f"/api/projects/{pid}/folders", {"version": view["version"], "remove": key2})
        self.api("POST", f"/api/projects/{pid}/rescan", {})
        rescanned = self.wait(f"/api/projects/{pid}")
        thumbs = os.listdir(os.path.join(self.data, "projects", pid, "thumbs"))
        self.assertFalse({t[:-4] for t in thumbs} & second_ids, "the removed folder's thumbnails are deleted")
        _, undone = self.api("POST", f"/api/projects/{pid}/undo", {"version": rescanned["version"]})
        self.assertEqual(len(undone["libraries"]), 2)
        back = self.wait(f"/api/projects/{pid}")  # the folder is read again: its photos return, unplaced
        self.assertEqual(back["scan"]["state"], "done", back["scan"])
        self.assertTrue(second_ids <= set(back["unplaced"]), back["unplaced"])

    def test_rescan_with_one_folder_missing_keeps_it(self):
        view = self.create_two()
        pid = view["id"]
        key2 = view["libraries"][1]["key"]
        extra = photo(os.path.join(self.library_dir, "Winter", "IMG_20231226_090000.jpg"), 77)
        self.before = listing(self.library_dir)
        moved = self.second + "-unplugged"
        shutil.move(self.second, moved)
        try:
            with self.assertLogs("albumist.library", "WARNING"):
                self.api("POST", f"/api/projects/{pid}/rescan", {})
                after = self.wait(f"/api/projects/{pid}")
            self.assertEqual(after["scan"]["state"], "done", after["scan"])
            result = after["scan"]["result"]
            self.assertEqual((result["new"], result["removed"], result["missing"]), (1, 0, [key2]))
            self.assertEqual(after["libraries"][1]["photos"], 2)
            self.assertEqual(len(self.all_ids(after)), 8)
        finally:
            shutil.move(moved, self.second)
        os.unlink(extra)
        self.before = listing(self.library_dir)

    def test_rescan_with_every_folder_missing_fails_and_changes_nothing(self):
        view = self.create_two()
        pid = view["id"]
        moves = [(self.library_dir, self.library_dir + "-x"), (self.second, self.second + "-x")]
        for a, b in moves:
            shutil.move(a, b)
        try:
            with self.assertLogs("albumist.server", "WARNING"):
                self.api("POST", f"/api/projects/{pid}/rescan", {})
                after = self.wait(f"/api/projects/{pid}")
            self.assertEqual((after["scan"]["state"], after["scan"]["error"]), ("error", "library_unreadable"))
            self.assertEqual((after["pages"], after["version"]), (view["pages"], view["version"]))
        finally:
            for a, b in moves:
                shutil.move(b, a)

    def test_added_folder_missing_when_scanned_fails_the_scan(self):
        view = self.create_project()
        pid = view["id"]
        out = self.api("POST", f"/api/projects/{pid}/folders", {"version": view["version"], "add": self.second})[1]
        self.wait(f"/api/projects/{pid}")
        job = server.Job("scan")
        shutil.move(self.second, self.second + "-x")
        try:
            with self.assertRaises(server.JobError) as ctx:
                self.app.run_scan(job, pid, True, out["libraries"][1]["key"], False)
            self.assertEqual(ctx.exception.key, "library_unreadable")
        finally:
            shutil.move(self.second + "-x", self.second)

    def test_export_refuses_every_folder_and_prints_from_both(self):
        view = self.create_two()
        pid = view["id"]
        for dest in (os.path.join(self.second, "out"), os.path.join(self.library_dir, "out")):
            with self.subTest(dest=dest):
                status, out = self.api("POST", f"/api/projects/{pid}/export", {"dest": dest})
                self.assertEqual((status, out["error"]), (400, "export_dest_in_library"))
        dest = os.path.join(self.root, "Exports", "Două")
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/export", {"dest": dest}), (200, {"started": True}))
        result = self.wait(f"/api/projects/{pid}/export", key=None)
        self.assertEqual(result["state"], "done", result)
        filled = sum(1 for page in view["pages"] for cell in page["slots"] if cell)
        self.assertEqual(result["result"]["files"], filled)
        self.assertEqual(self.api("GET", f"/api/projects/{pid}")[1]["export_dir"], dest)
        key2 = view["libraries"][1]["key"]
        self.assertEqual(self.api("POST", "/api/reveal", {"project": pid, "what": "library", "key": key2}),
                         (200, {"opened": True}))
        self.assertEqual(self.opened[-1], self.second)
        status, out = self.api("POST", "/api/reveal", {"project": pid, "what": "library", "key": "f0000000"})
        self.assertEqual((status, out["error"]), (404, "folder_missing"))

    def test_remembered_destinations_without_exporting(self):
        view = self.create_two()
        pid, v = view["id"], view["version"]
        out_dir = os.path.join(self.root, "Exports", "Două")
        video = os.path.join(self.root, "Videos", "Două.mp4")
        status, out = self.api("POST", f"/api/projects/{pid}/export-dir", {"export_dir": out_dir, "video_path": video})
        self.assertEqual(status, 200, out)
        self.assertEqual((out["export_dir"], out["export_default"], out["video_path"], out["video_default"],
                          out["version"]), (out_dir, out_dir, video, video, v))  # bookkeeping: no version bump
        self.assertFalse(out["can_undo"])
        status, out = self.api("POST", f"/api/projects/{pid}/export-dir", {"video_path": None, "version": v})
        self.assertEqual((out["video_path"], out["video_default"]),
                         (None, os.path.join(os.path.dirname(out_dir), "Două.mp4")))
        for body, key in [({"export_dir": os.path.join(self.second, "x")}, "export_dest_in_library"),
                          ({"export_dir": "relative"}, "export_dest_invalid"),
                          ({"video_path": os.path.join(self.root, "a.mov")}, "video_dest_invalid"),
                          ({"video_path": os.path.join(self.library_dir, "a.mp4")}, "export_dest_in_library"),
                          ({}, "bad_args"), ({"export_dir": None, "evil": 1}, "bad_args")]:
            with self.subTest(body=body):
                status, err = self.api("POST", f"/api/projects/{pid}/export-dir", body)
                self.assertEqual((status, err["error"]), (400, key), err)
        self.assertEqual(self.api("GET", f"/api/projects/{pid}")[1]["export_dir"], out_dir)
        status, out = self.api("POST", f"/api/projects/{pid}/export-dir", {"export_dir": None})
        self.assertIsNone(out["export_dir"])
        status, err = self.api("POST", "/api/projects/0123456789ab/export-dir", {"export_dir": None})
        self.assertEqual((status, err["error"]), (404, "project_not_found"))

    def test_pick_export_folder_avoids_every_folder(self):
        view = self.create_two()
        self.app.store.set_fields(view["id"], name="Camera")  # named like the second folder
        self.app.pick_folder = lambda purpose, initial=None: self.root  # the folder that holds both
        status, out = self.api("POST", "/api/pick-export-folder", {"project": view["id"]})
        self.assertEqual((status, out["path"]), (200, os.path.join(self.root, "Camera (2)")))


class MigratedAlbumTest(ServerTestBase):
    """An album saved by v0.1 ("library", an index without "lib") opens with its layout, thumbnails and undo."""

    def test_v01_album_keeps_ids_layout_and_rescan(self):
        view = self.create_project()
        pid = view["id"]
        _, view = self.api("POST", f"/api/projects/{pid}/op", {"version": view["version"], "op": "swap",
                                                              "a": {"page": 0, "slot": 0}, "b": {"page": 1, "slot": 0}})
        folder = self.app.store.project_dir(pid)
        with open(os.path.join(folder, "project.json"), encoding="utf-8") as fh:
            p = json.load(fh)
        p["library"] = p.pop("libraries")[0]["path"]
        with open(os.path.join(folder, "project.json"), "w", encoding="utf-8") as fh:
            json.dump(p, fh)
        index = self.app.store.load_index(pid)
        for entry in index["photos"].values():
            del entry["lib"]
        self.app.store.save_index(pid, index["photos"])
        self.app._forget(pid)
        status, migrated = self.api("GET", f"/api/projects/{pid}")
        self.assertEqual(status, 200, migrated)
        self.assertEqual(migrated["libraries"], [{"key": "", "path": self.library_dir, "name": "Photos",
                                                  "photos": 5, "in_album": 5}])
        self.assertEqual(migrated["pages"], view["pages"])
        some = self.app.placed_ids(view["pages"])[0]
        self.assertEqual(self.request("GET", f"/img/full/{pid}/{some}?t={self.app.token}", token=False)[0], 200)
        self.api("POST", f"/api/projects/{pid}/rescan", {})
        after = self.wait(f"/api/projects/{pid}")
        self.assertEqual((after["scan"]["result"]["new"], after["scan"]["result"]["removed"]), (0, 0))
        self.assertEqual(after["pages"], view["pages"])
        _, undone = self.api("POST", f"/api/projects/{pid}/undo", {"version": after["version"]})
        self.assertNotEqual(undone["pages"], view["pages"])  # the v0.1 swap is undone
        self.assertEqual(len(undone["libraries"]), 1)


class V03AlbumTest(ServerTestBase):
    """An album scanned by v0.3 (index entries without camera/taken_raw/date_prec, no "v"): it opens with its layout,
    the dates panel asks for a rescan, and the first rescan reads every photo again under the same id."""

    def test_v03_index_is_read_again_once_with_the_same_ids_and_layout(self):
        view = self.create_project()
        pid = view["id"]
        index = self.app.store.load_index(pid)
        for entry in index["photos"].values():
            for key in ("camera", "taken_raw", "phone", "date_prec"):
                entry.pop(key, None)
        path = self.app.store.index_path(pid)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({"photos": index["photos"], "scanned": index["scanned"]}, fh)
        self.app._forget(pid)
        status, model = self.api("GET", f"/api/projects/{pid}/dates")
        self.assertEqual((status, model["needs_rescan"]), (200, True))
        status, loaded = self.api("GET", f"/api/projects/{pid}")
        self.assertEqual(loaded["pages"], view["pages"])
        self.api("POST", f"/api/projects/{pid}/rescan", {})
        after = self.wait(f"/api/projects/{pid}")
        self.assertEqual((after["scan"]["result"]["new"], after["scan"]["result"]["removed"]), (0, 0))
        self.assertEqual(after["pages"], view["pages"])
        fresh = self.app.store.load_index(pid)
        self.assertEqual((fresh["v"], set(fresh["photos"])), (2, set(index["photos"])))
        self.assertTrue(all("camera" in p and "date_prec" in p for p in fresh["photos"].values()))
        self.assertFalse(self.api("GET", f"/api/projects/{pid}/dates")[1]["needs_rescan"])

    def test_rescan_that_redates_photos_keeps_unplaced_in_date_order(self):
        view = self.create_project()
        pid = view["id"]
        ids = {p["name"]: p["id"] for p in self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]}

        def unplace(view, names):
            cells = [{"page": p, "slot": s} for p, pg in enumerate(view["pages"]) for s, c in enumerate(pg["slots"])
                     if c and c["photos"][0] in {ids[n] for n in names}]
            return self.api("POST", f"/api/projects/{pid}/op", {"version": view["version"], "op": "unplace",
                                                                "cells": cells})[1]
        view = unplace(view, ["snow.jpg", "dunes.jpg"])
        index = self.app.store.load_index(pid)
        entry = index["photos"][ids["snow.jpg"]]
        entry["taken"] = "2025-01-01T00:00:00"  # what an older scan said; the next scan reads the photo again
        entry.pop("camera")
        self.app.store.save_index(pid, index["photos"])
        self.app._forget(pid)
        view = unplace(view, ["beach.jpg"])  # unplaced is sorted by the dates of that time
        self.assertEqual(view["unplaced"], [ids["beach.jpg"], ids["dunes.jpg"], ids["snow.jpg"]])
        self.api("POST", f"/api/projects/{pid}/rescan", {})
        after = self.wait(f"/api/projects/{pid}")
        self.assertEqual(after["unplaced"], [ids["snow.jpg"], ids["beach.jpg"], ids["dunes.jpg"]])  # 2023-12 first
        self.assertEqual(after["pages"], view["pages"])


if __name__ == "__main__":
    unittest.main()
