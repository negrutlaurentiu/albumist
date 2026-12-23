"""Tests for albumist.project (store, history, validation) and albumist.paths. Synthetic data only."""

import os
import stat
import sys
import tempfile
import threading
import unittest

from albumist import paths, project
from albumist.project import (
    HISTORY_DEPTH,
    NothingToUndo,
    ProjectNotFound,
    ProjectStore,
    StaleVersion,
    StoreError,
    validate_export_dest,
    validate_library,
)

FMT = {"id": "test-2", "name": {"ro": "Test", "en": "Test"}, "kind": "pockets", "page": {"w": 200, "h": 200},
       "slots": [{"x": 0, "y": 0, "w": 100, "h": 150}, {"x": 100, "y": 0, "w": 100, "h": 150}], "sides": 4,
       "first_side": "right", "allow_two": False, "dpi": 300, "bleed_mm": 0}


class StoreTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._tmp.name)
        self.data = os.path.join(self.root, "data")
        self.library = os.path.join(self.root, "library")
        os.makedirs(os.path.join(self.library, "2024 Trip"))
        with open(os.path.join(self.library, "2024 Trip", "a.jpg"), "wb") as fh:
            fh.write(b"not really a jpeg")
        self.store = ProjectStore(self.data)

    def tearDown(self):
        self._tmp.cleanup()

    def new(self, name="Summer"):
        return self.store.create(name, self.library, FMT)

    def library_listing(self):
        out = {}
        for folder, _, files in os.walk(self.library):
            for f in files:
                st = os.stat(os.path.join(folder, f))
                out[os.path.relpath(os.path.join(folder, f), self.library)] = (st.st_size, st.st_mtime_ns)
        return out


class CreateLoadDeleteTest(StoreTestBase):
    def test_create_writes_empty_album_and_loads_back(self):
        before = self.library_listing()
        p = self.new("  Summer \n 2024 ")
        self.assertEqual(p["name"], "Summer 2024")
        self.assertRegex(p["id"], r"^[0-9a-f]{12}$")
        self.assertEqual(len(p["pages"]), 4)
        self.assertEqual(p["pages"][0], {"slots": [None, None]})
        self.assertEqual((p["unplaced"], p["excluded"], p["version"], p["export_dir"]), ([], [], 1, None))
        self.assertEqual(self.store.load(p["id"]), p)
        self.assertEqual(self.library_listing(), before, "the library must never be written")

    @unittest.skipIf(sys.platform == "win32", "POSIX modes")
    def test_files_are_private(self):
        p = self.new()
        folder = self.store.project_dir(p["id"])
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(folder, "project.json")).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(folder).st_mode) & 0o077, 0)

    def test_no_temp_files_left_after_writes(self):
        p = self.new()
        for i in range(3):
            self.store.mutate(p["id"], None, lambda q: q["unplaced"].append(f"p{i:011x}"))
        leftovers = [f for _, _, files in os.walk(self.data) for f in files if f.startswith(".tmp-")]
        self.assertEqual(leftovers, [])

    def test_bad_names_refused(self):
        for bad in ("", "   ", "\n\t", None, 42):
            with self.subTest(name=bad), self.assertRaises(StoreError) as ctx:
                self.store.create(bad, self.library, FMT)
            self.assertEqual(ctx.exception.key, "bad_name")
        self.assertEqual(len(project.clean_name("x" * 500)), project.NAME_MAX)

    def test_unknown_and_malformed_ids_are_not_found(self):
        for bad in ("0123456789ab", "../projects", "..", "abc", "", None, "0123456789AB", "0123456789ab/../x"):
            with self.subTest(pid=bad), self.assertRaises(ProjectNotFound):
                self.store.load(bad)

    def test_delete_removes_app_data_only(self):
        p = self.new()
        before = self.library_listing()
        self.store.delete(p["id"])
        self.assertFalse(os.path.exists(self.store.project_dir(p["id"])))
        self.assertEqual(self.library_listing(), before)
        with self.assertRaises(ProjectNotFound):
            self.store.load(p["id"])
        with self.assertRaises(ProjectNotFound):
            self.store.delete(p["id"])

    def test_list_newest_first_and_skips_damaged(self):
        a = self.new("A")
        b = self.new("B")
        self.store.mutate(a["id"], None, lambda q: q.update(name="A2"))
        broken = os.path.join(self.store.projects_dir, "abcdefabcdef")
        os.makedirs(broken)
        with open(os.path.join(broken, "project.json"), "w") as fh:
            fh.write("{not json")
        with self.assertLogs("albumist.project", "WARNING"):
            ids = [p["id"] for p in self.store.list()]
        self.assertEqual(set(ids), {a["id"], b["id"]})

    def test_thumb_paths_only_for_photo_ids(self):
        p = self.new()
        path = self.store.thumb_path(p["id"], "p0123456789a")
        self.assertTrue(path.endswith(os.path.join("thumbs", "p0123456789a.jpg")))
        for bad in ("../../x", "p0123", "P0123456789a", "p0123456789a.jpg"):
            with self.subTest(photo=bad), self.assertRaises(StoreError):
                self.store.thumb_path(p["id"], bad)

    def test_index_roundtrip(self):
        p = self.new()
        self.assertIsNone(self.store.load_index(p["id"]))
        photos = {"p0123456789a": {"id": "p0123456789a", "rel": "2024 Trip/a.jpg"}}
        self.store.save_index(p["id"], photos)
        self.assertEqual(self.store.load_index(p["id"])["photos"], photos)
        self.assertEqual(self.store.load_index(p["id"])["v"], 2)

    def test_settings_roundtrip_and_validation(self):
        self.assertEqual(self.store.get_settings(), {"lang": "ro"})
        self.assertEqual(self.store.set_settings(lang="en"), {"lang": "en"})
        self.assertEqual(ProjectStore(self.data).get_settings(), {"lang": "en"})
        with self.assertRaises(StoreError):
            self.store.set_settings(lang="fr")


class VersionAndHistoryTest(StoreTestBase):
    def test_mutate_bumps_version_and_checks_it(self):
        p = self.new()
        q = self.store.mutate(p["id"], 1, lambda d: d["unplaced"].append("p00000000001"))
        self.assertEqual(q["version"], 2)
        with self.assertRaises(StaleVersion) as ctx:
            self.store.mutate(p["id"], 1, lambda d: None)
        self.assertEqual(ctx.exception.current, 2)
        self.assertEqual(self.store.load(p["id"])["unplaced"], ["p00000000001"])

    def test_failed_change_writes_nothing(self):
        p = self.new()

        def boom(d):
            d["unplaced"].append("p00000000001")
            raise ValueError("no")
        with self.assertRaises(ValueError):
            self.store.mutate(p["id"], 1, boom)
        self.assertEqual(self.store.load(p["id"]), p)
        self.assertEqual(self.store.history_counts(p["id"]), (0, 0))

    def test_undo_redo_roundtrip(self):
        pid = self.new()["id"]
        self.store.mutate(pid, None, lambda d: d["unplaced"].append("p00000000001"))
        self.store.mutate(pid, None, lambda d: d["unplaced"].append("p00000000002"))
        self.assertEqual(self.store.history_counts(pid), (2, 0))
        u = self.store.undo(pid, 3)
        self.assertEqual((u["unplaced"], u["version"]), (["p00000000001"], 4))
        self.assertEqual(self.store.history_counts(pid), (1, 1))
        r = self.store.redo(pid, 4)
        self.assertEqual(r["unplaced"], ["p00000000001", "p00000000002"])
        self.store.undo(pid, None)
        self.store.undo(pid, None)
        with self.assertRaises(NothingToUndo):
            self.store.undo(pid, None)
        # A new edit after undo drops the redo stack.
        self.store.mutate(pid, None, lambda d: d["excluded"].append("p00000000009"))
        self.assertEqual(self.store.history_counts(pid)[1], 0)
        with self.assertRaises(NothingToUndo):
            self.store.redo(pid, None)

    def test_undo_of_the_first_date_fix_removes_it_and_redo_restores_it(self):
        pid = self.new()["id"]
        fixes = {"rules": [{"lib": "", "folder": "2024 Trip", "camera": None, "kind": "set", "date": "2024-07",
                            "only": "all"}]}
        self.store.mutate(pid, None, lambda d: d.update(date_fixes=fixes))
        self.assertEqual(self.store.history_counts(pid), (1, 0))  # a date fix is an undoable edit
        u = self.store.undo(pid, None)
        self.assertNotIn("date_fixes", u)
        self.assertNotIn("date_fixes", self.store.load(pid))
        r = self.store.redo(pid, None)
        self.assertEqual(r["date_fixes"], fixes)
        self.store.mutate(pid, None, lambda d: d.pop("date_fixes") and None)  # emptied: the field goes, one more step
        self.assertEqual(self.store.undo(pid, None)["date_fixes"], fixes)

    def test_undo_restores_format_sides(self):
        pid = self.new()["id"]

        def grow(d):
            d["format"]["sides"] += 1
            d["pages"].append({"slots": [None, None]})
        self.store.mutate(pid, None, grow)
        self.assertEqual(len(self.store.load(pid)["pages"]), 5)
        u = self.store.undo(pid, None)
        self.assertEqual((u["format"]["sides"], len(u["pages"])), (4, 4))

    def test_undo_with_stale_version_is_refused(self):
        pid = self.new()["id"]
        self.store.mutate(pid, None, lambda d: d["unplaced"].append("p00000000001"))
        with self.assertRaises(StaleVersion):
            self.store.undo(pid, 1)

    def test_rename_only_changes_record_no_history(self):
        pid = self.new()["id"]
        self.store.mutate(pid, None, lambda d: d.update(name="Other"))
        self.assertEqual(self.store.history_counts(pid), (0, 0))

    def test_history_is_capped(self):
        pid = self.new()["id"]
        for i in range(HISTORY_DEPTH + 7):
            self.store.mutate(pid, None, lambda d, i=i: d["unplaced"].append(f"p{i:011x}"))
        self.assertEqual(self.store.history_counts(pid), (HISTORY_DEPTH, 0))
        for _ in range(HISTORY_DEPTH):
            self.store.undo(pid, None)
        # The oldest snapshots were dropped: undo stops 7 edits after the start.
        self.assertEqual(len(self.store.load(pid)["unplaced"]), 7)

    def test_undo_fix_hook_adapts_snapshot(self):
        pid = self.new()["id"]
        self.store.mutate(pid, None, lambda d: d["unplaced"].extend(["p00000000001", "p00000000002"]))
        self.store.mutate(pid, None, lambda d: d["unplaced"].clear())
        u = self.store.undo(pid, None, fix=lambda s: dict(s, unplaced=[i for i in s["unplaced"] if i.endswith("1")]))
        self.assertEqual(u["unplaced"], ["p00000000001"])

    def test_concurrent_mutations_lose_nothing(self):
        pid = self.new()["id"]
        n = 24
        errors = []

        def worker(i):
            try:
                self.store.mutate(pid, None, lambda d: d["unplaced"].append(f"p{i:011x}"))
            except Exception as exc:  # surfaced by the assertion below
                errors.append(exc)
        threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        p = self.store.load(pid)
        self.assertEqual((p["version"], len(set(p["unplaced"]))), (1 + n, n))


class PathValidationTest(StoreTestBase):
    def test_library_accepted_and_resolved(self):
        self.assertEqual(validate_library(self.library, self.data), os.path.realpath(self.library))

    def test_library_refusals(self):
        a_file = os.path.join(self.library, "2024 Trip", "a.jpg")
        cases = {
            "relative": ("library", "library_invalid"),
            "missing": (os.path.join(self.root, "nope"), "library_not_found"),
            "file": (a_file, "library_not_found"),
            "nul": (self.library + "\x00x", "library_invalid"),
            "not text": (42, "library_invalid"),
            "contains app data": (self.root, "library_overlaps_app_data"),
            "inside app data": (self.store.projects_dir, "library_overlaps_app_data"),
        }
        for label, (value, key) in cases.items():
            with self.subTest(case=label), self.assertRaises(StoreError) as ctx:
                validate_library(value, self.data)
            self.assertEqual(ctx.exception.key, key)

    def test_export_dest_outside_library_accepted(self):
        dest = os.path.join(self.root, "out", "Album")
        self.assertEqual(validate_export_dest(dest, self.library), dest)
        os.makedirs(dest)
        self.assertEqual(validate_export_dest(dest, self.library), dest)

    def test_export_dest_inside_library_refused(self):
        lib = self.library
        cases = [lib, os.path.join(lib, "out"), os.path.join(lib, "2024 Trip", "x"),
                 os.path.join(lib, "..", os.path.basename(lib), "out")]
        if sys.platform in ("darwin", "win32"):  # case-insensitive file systems
            cases.append(os.path.join(os.path.dirname(lib), os.path.basename(lib).upper(), "out"))
        link = os.path.join(self.root, "sneaky")
        try:
            os.symlink(lib, link)
            cases.append(os.path.join(link, "out"))
        except (OSError, NotImplementedError):
            pass
        for dest in cases:
            with self.subTest(dest=dest), self.assertRaises(StoreError) as ctx:
                validate_export_dest(dest, lib)
            self.assertEqual(ctx.exception.key, "export_dest_in_library")

    def test_export_dest_other_refusals(self):
        a_file = os.path.join(self.root, "file.txt")
        with open(a_file, "w") as fh:
            fh.write("x")
        for dest, key in [("relative/out", "export_dest_invalid"), (a_file, "export_dest_invalid"),
                          (None, "export_dest_invalid"), ("", "export_dest_invalid")]:
            with self.subTest(dest=dest), self.assertRaises(StoreError) as ctx:
                validate_export_dest(dest, self.library)
            self.assertEqual(ctx.exception.key, key)


class WindowsSharingViolationTest(StoreTestBase):
    """Windows briefly refuses to open a file another thread is replacing; reads must retry, not fail the request
    (seen in CI: GET /api/projects/<id> returned 500 while the scan job saved project.json)."""

    def test_read_json_retries_a_transient_permission_error_on_windows(self):
        from unittest import mock
        path = os.path.join(self.root, "x.json")
        project.atomic_write_json(path, {"a": 1})
        real_open, calls = open, []

        def flaky(p, *a, **k):
            calls.append(p)
            if len(calls) <= 2:
                raise PermissionError(13, "Permission denied", p)
            return real_open(p, *a, **k)

        with mock.patch.object(project.sys, "platform", "win32"), mock.patch("builtins.open", flaky), \
                mock.patch.object(project.time, "sleep", lambda s: None):
            self.assertEqual(project.read_json(path), {"a": 1})
        self.assertEqual(len(calls), 3)

    def test_read_json_does_not_hide_a_real_permission_error(self):
        from unittest import mock

        def denied(p, *a, **k):
            raise PermissionError(13, "Permission denied", p)

        with mock.patch.object(project.sys, "platform", "win32"), mock.patch("builtins.open", denied), \
                mock.patch.object(project.time, "sleep", lambda s: None), self.assertRaises(PermissionError):
            project.read_json(os.path.join(self.root, "y.json"))
        with mock.patch.object(project.sys, "platform", "darwin"), mock.patch("builtins.open", denied), \
                self.assertRaises(PermissionError):
            project.read_json(os.path.join(self.root, "y.json"))


class PathsTest(unittest.TestCase):
    def test_data_dir_is_per_os(self):
        d = paths.data_dir()
        self.assertTrue(os.path.isabs(d))
        self.assertIn("lbumist", d)

    def test_safe_folder_name(self):
        self.assertEqual(paths.safe_folder_name('a/b\\c:d*e?"f<g>h|i'), "a b c d e f g h i")
        self.assertEqual(paths.safe_folder_name("  ..  "), "Album")
        self.assertEqual(paths.safe_folder_name("CON"), "Album")
        self.assertEqual(paths.safe_folder_name("Vară 2024"), "Vară 2024")

    def test_default_export_dir_avoids_library(self):
        home = os.path.expanduser("~")
        first = paths.default_export_dir("Summer")
        self.assertEqual(first, os.path.join(home, "Pictures", "Albumist", "Summer"))
        avoided = paths.default_export_dir("Summer", library=os.path.join(home, "Pictures"))
        self.assertFalse(paths.is_within(avoided, os.path.join(home, "Pictures")))
        self.assertIsNone(paths.default_export_dir("Summer", library=home))

    def test_is_within(self):
        self.assertTrue(paths.is_within("/a/b/c", "/a/b"))
        self.assertTrue(paths.is_within("/a/b", "/a/b"))
        self.assertFalse(paths.is_within("/a/bc", "/a/b"))
        self.assertFalse(paths.is_within("/a", "/a/b"))


if __name__ == "__main__":
    unittest.main()
