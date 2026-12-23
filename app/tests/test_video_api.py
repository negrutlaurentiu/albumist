"""The slideshow and video API (SPEC §11.3, server side): settings stored in project.json (validated, versioned,
undoable), the timeline, preview frames, the MP4 job (default and remembered destinations, " (2)" names, refusals,
cancel, error keys, temp-file cleanup), the native save dialog and the bounded photo loader. Uses the real video
module; a proxy replaces render_mp4 where a test needs a render to block, fail or finish instantly."""

import io
import os
import threading
import unittest

from PIL import Image

from albumist import server
from tests.test_server import SPECS, ServerTestBase

try:
    from albumist import video as VIDEO
except ImportError:  # pragma: no cover - the video module ships with v0.2
    VIDEO = None

HAS_VIDEO = VIDEO is not None and all(hasattr(VIDEO, n) for n in ("validate_settings", "timeline", "render_frame",
                                                                    "render_mp4"))
FAST = {"resolution": "720p", "seconds": 1.0, "transition": "none", "motion": "none", "fps": 24,
        "title": {"show": False, "text": "", "seconds": 3}}


class VideoProxy:
    """The real video module, except render_mp4 when a test sets `render`."""

    def __init__(self, real):
        self.real = real
        self.render = None

    def __getattr__(self, name):
        return getattr(self.real, name)

    def render_mp4(self, tl, loader, dest, progress=lambda d, t: None, cancel=None):
        return (self.render or self.real.render_mp4)(tl, loader, dest, progress=progress, cancel=cancel)


def quick_render(tl, loader, dest, progress=lambda d, t: None, cancel=None):
    for clip in tl["clips"]:
        loader(clip["photo"], 64)  # exercise the server's loader on every photo
    progress(1, 1)
    with open(dest, "wb") as fh:
        fh.write(b"not really an mp4")
    return {"file": dest, "seconds": tl["duration"], "frames": 1, "encoder": "test", "size": 17, "missing": []}


@unittest.skipUnless(HAS_VIDEO, "albumist.video is not available")
class SlideshowApiTest(ServerTestBase):
    def setUp(self):
        super().setUp()
        self.proxy = VideoProxy(VIDEO)
        self.app.video = self.proxy
        self.out = os.path.join(self.root, "Exports")

    def album(self):
        view = self.create_project()
        self.app.store.set_fields(view["id"], export_dir=os.path.join(self.out, "Summer"))  # never ~/Pictures
        return self.api("GET", f"/api/projects/{view['id']}")[1]

    def test_settings_defaults_save_validate_and_undo(self):
        view = self.album()
        pid = view["id"]
        status, out = self.api("GET", f"/api/projects/{pid}/slideshow")
        self.assertEqual(status, 200, out)
        self.assertEqual(out["settings"], VIDEO.validate_settings({}))
        self.assertEqual(out["version"], view["version"])
        placed = self.app.placed_ids(view["pages"])
        self.assertEqual([c["photo"] for c in out["timeline"]["clips"]], placed)
        status, saved = self.api("POST", f"/api/projects/{pid}/slideshow",
                                 {"version": view["version"], "settings": {"seconds": 2.5, "transition": "none"}})
        self.assertEqual(status, 200, saved)
        self.assertEqual((saved["settings"]["seconds"], saved["settings"]["transition"]), (2.5, "none"))
        self.assertEqual((saved["version"], saved["can_undo"]), (view["version"] + 1, True))
        self.assertEqual(saved["timeline"]["duration"], VIDEO.timeline(view, self.app.photos(pid),
                                                                       saved["settings"])["duration"])
        self.assertEqual(self.api("GET", f"/api/projects/{pid}")[1]["slideshow"], saved["settings"])
        v = saved["version"]
        for settings, field in [({"seconds": 99}, "seconds"), ({"bogus": 1}, "bogus"), ("x", "settings"),
                                ({"skip": ["../x"]}, "skip"), ({"title": {"show": "yes"}}, "title.show")]:
            with self.subTest(settings=settings):
                status, err = self.api("POST", f"/api/projects/{pid}/slideshow", {"version": v, "settings": settings})
                self.assertEqual((status, err["error"], err["field"]), (400, "bad_settings", field), err)
        status, err = self.api("POST", f"/api/projects/{pid}/slideshow", {"settings": {}})
        self.assertEqual((status, err["error"]), (400, "version_required"))
        status, err = self.api("POST", f"/api/projects/{pid}/slideshow", {"version": v - 1, "settings": {}})
        self.assertEqual((status, err["error"]), (409, "stale_version"))
        status, undone = self.api("POST", f"/api/projects/{pid}/undo", {"version": v})
        self.assertNotIn("slideshow", undone)
        self.assertEqual(self.api("GET", f"/api/projects/{pid}/slideshow")[1]["settings"], VIDEO.validate_settings({}))
        status, err = self.api("GET", "/api/projects/0123456789ab/slideshow")
        self.assertEqual((status, err["error"]), (404, "project_not_found"))

    def test_timeline_speaks_the_interface_language(self):
        view = self.album()
        pid = view["id"]
        _, saved = self.api("POST", f"/api/projects/{pid}/slideshow",
                            {"version": view["version"], "settings": {"captions": "date"}})
        captions = " ".join(c["caption"] or "" for c in saved["timeline"]["clips"])
        self.assertIn("martie", captions)
        self.api("POST", "/api/settings", {"lang": "en"})
        captions = " ".join(c["caption"] or "" for c in self.api("GET", f"/api/projects/{pid}/slideshow")[1]
                            ["timeline"]["clips"])
        self.assertIn("March", captions)

    def test_timeline_captions_follow_date_fixes(self):
        view = self.album()
        pid = view["id"]
        _, saved = self.api("POST", f"/api/projects/{pid}/slideshow",
                            {"version": view["version"], "settings": {"captions": "date_folder"}})
        ids = {p["name"]: p["id"] for p in self.api("GET", f"/api/projects/{pid}/photos")[1]["photos"]}
        v = saved["version"]
        for body in ({"action": "set_photos", "photos": [ids["snow.jpg"]], "date": "2019-05"},
                     {"action": "set_rule", "rule": {"lib": "", "folder": "2024 Trip", "camera": "~DUNES",
                                                     "kind": "set", "date": "2010", "only": "all"}},
                     {"action": "shift_photos", "photos": [ids["beach.jpg"]], "anchor": ids["beach.jpg"],
                      "date": "2021-02-03", "time": None}):
            status, out = self.api("POST", f"/api/projects/{pid}/dates", dict(body, version=v))
            self.assertEqual(status, 200, out)
            v = out["version"]
        clips = {c["photo"]: c["caption"] for c in self.api("GET", f"/api/projects/{pid}/slideshow")[1]
                 ["timeline"]["clips"]}
        self.assertEqual(clips[ids["snow.jpg"]], "mai 2019 · Winter")          # user, month
        self.assertEqual(clips[ids["dunes.jpg"]], "2010 · 2024 Trip")          # user_folder, year
        self.assertEqual(clips[ids["beach.jpg"]], "3 februarie 2021 · 2024 Trip")  # user_shift
        order = [c["photo"] for c in self.api("GET", f"/api/projects/{pid}/slideshow")[1]["timeline"]["clips"]]
        self.assertEqual(order, self.app.placed_ids(self.api("GET", f"/api/projects/{pid}")[1]["pages"]))

    def test_screen_album_preselects_its_screen_until_settings_are_saved(self):
        status, out = self.api("POST", "/api/formats/preview", {"standard": {
            "kind": "screen", "size_id": "screen-frame-10", "template": "1", "orientation": "landscape"}})
        self.assertEqual((status, out["format"]["page"]), (200, {"w": 1280, "h": 800}), out)
        status, made = self.api("POST", "/api/projects",
                                {"name": "Frame", "library": self.library_dir, "format": out["format"]})
        self.assertEqual(status, 200, made)
        view = self.wait(f"/api/projects/{made['id']}")
        pid = view["id"]
        self.assertNotIn("slideshow", view)  # nothing stored: the preselection is only a default
        _, show = self.api("GET", f"/api/projects/{pid}/slideshow")
        self.assertEqual(show["settings"], {**VIDEO.validate_settings({}), "resolution": "frame-1280x800"})
        self.assertEqual((show["timeline"]["width"], show["timeline"]["height"]), (1280, 800))
        # the UI saves the whole set it shows; a choice the user then makes is kept, even 1080p
        _, saved = self.api("POST", f"/api/projects/{pid}/slideshow",
                            {"version": view["version"], "settings": {**show["settings"], "resolution": "1080p"}})
        self.assertEqual((saved["settings"]["resolution"], saved["timeline"]["width"]), ("1080p", 1920))
        self.assertEqual(self.api("GET", f"/api/projects/{pid}/slideshow")[1]["settings"]["resolution"], "1080p")
        self.api("POST", f"/api/projects/{pid}/undo", {"version": saved["version"]})
        self.assertEqual(self.api("GET", f"/api/projects/{pid}/slideshow")[1]["settings"]["resolution"],
                         "frame-1280x800")
        # an album saved by v0.2.0 with the old "tablet" key still loads with its size
        self.app.store.set_fields(pid, slideshow={**VIDEO.validate_settings({}), "resolution": "tablet"})
        _, old = self.api("GET", f"/api/projects/{pid}/slideshow")
        self.assertEqual((old["settings"]["resolution"], old["timeline"]["width"], old["timeline"]["height"]),
                         ("tablet", 2048, 1536))

    def test_damaged_stored_settings_fall_back_to_defaults(self):
        view = self.album()
        self.app.store.set_fields(view["id"], slideshow={"seconds": "fast"})
        with self.assertLogs("albumist.server", "WARNING"):
            status, out = self.api("GET", f"/api/projects/{view['id']}/slideshow")
        self.assertEqual((status, out["settings"]), (200, VIDEO.validate_settings({})))

    def test_preview_frame(self):
        view = self.album()
        pid = view["id"]
        t = f"t={self.app.token}"
        status, resp, data = self.request("GET", f"/img/frame/{pid}/1500?w=320&{t}", token=False)
        self.assertEqual((status, resp.getheader("Content-Type")), (200, "image/jpeg"))
        self.assertEqual(resp.getheader("Cache-Control"), "no-store")
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual(im.size, (320, 180))  # 1080p default, drawn at the asked width
        for query, width in [("w=99999", 1920), ("w=1", 160), ("", 960)]:
            with self.subTest(query=query):
                status, _, data = self.request("GET", f"/img/frame/{pid}/999999999?{query}&{t}", token=False)
                self.assertEqual(status, 200)  # past the end: the last frame
                with Image.open(io.BytesIO(data)) as im:
                    self.assertEqual(im.width, width)
        for path, code in [(f"/img/frame/{pid}/100?w=abc&{t}", 400), (f"/img/frame/{pid}/-5?{t}", 404),
                           (f"/img/frame/0123456789ab/100?{t}", 404), (f"/img/frame/{pid}/100", 403),
                           (f"/img/frame/{pid}/1.5?{t}", 404)]:
            with self.subTest(path=path):
                self.assertEqual(self.request("GET", path, token=False)[0], code)

    def wait_video(self, pid):
        return self.wait(f"/api/projects/{pid}/video", key=None)

    def test_video_default_destination_names_and_remembered_path(self):
        view = self.album()
        pid = view["id"]
        self.proxy.render = quick_render
        self.assertEqual(self.api("GET", f"/api/projects/{pid}/video")[1]["state"], "idle")
        default = os.path.join(self.out, "Summer.mp4")  # beside the print folder out/Summer, not inside it
        self.assertEqual(view["video_default"], default)
        for expected in (default, os.path.join(self.out, "Summer (2).mp4")):
            self.assertEqual(self.api("POST", f"/api/projects/{pid}/video", {"dest": None}), (200, {"started": True}))
            status = self.wait_video(pid)
            self.assertEqual((status["state"], status["result"]["file"]), ("done", expected), status)
        self.assertIsNone(self.api("GET", f"/api/projects/{pid}")[1].get("video_path"))  # a default is not remembered
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/export", {"dest": None}), (200, {"started": True}))
        exported = self.wait(f"/api/projects/{pid}/export", key=None)
        self.assertEqual(exported["result"]["dir"], os.path.join(self.out, "Summer"))  # the videos did not push it
        self.assertEqual(sorted(os.listdir(self.out)), ["Summer", "Summer (2).mp4", "Summer.mp4"])
        chosen = os.path.join(self.root, "Videos", "Vara.mp4")
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/video", {"dest": chosen})[0], 200)
        self.assertEqual(self.wait_video(pid)["result"]["file"], chosen)
        after = self.api("GET", f"/api/projects/{pid}")[1]
        self.assertEqual((after["video_path"], after["video_default"]), (chosen, chosen))
        self.assertEqual(self.api("POST", "/api/reveal", {"project": pid, "what": "video"}), (200, {"opened": True}))
        self.assertEqual(self.opened[-1], os.path.dirname(chosen))

    def test_two_albums_encoding_at_once_never_share_a_file(self):
        # Two albums with the same name, both to their default "<out>/Summer.mp4": nothing is at that name until a
        # render renames its temp file into place (os.replace, as video.render_mp4 does), so each job must get its own.
        first, second = self.album(), self.album()
        both_started = threading.Barrier(2, timeout=10)

        def render(tl, loader, dest, progress=lambda d, t: None, cancel=None):
            tmp = f"{os.path.splitext(dest)[0]}.tmp-{os.urandom(4).hex()}.mp4"
            with open(tmp, "wb") as fh:
                fh.write(b"x")
            both_started.wait()
            os.replace(tmp, dest)
            return {"file": dest, "seconds": 1, "frames": 1, "encoder": "test", "size": 1, "missing": []}
        self.proxy.render = render
        for view in (first, second):
            self.assertEqual(self.api("POST", f"/api/projects/{view['id']}/video", {"dest": None})[0], 200)
        files = sorted(self.wait_video(view["id"])["result"]["file"] for view in (first, second))
        self.assertEqual(files, [os.path.join(self.out, "Summer (2).mp4"), os.path.join(self.out, "Summer.mp4")])
        self.assertEqual(sorted(os.listdir(self.out)), ["Summer (2).mp4", "Summer.mp4"])
        self.assertEqual(self.app._video_dests, set())  # released when the jobs end

    def test_video_refusals_and_one_job_at_a_time(self):
        view = self.album()
        pid = view["id"]
        for dest, key in [(os.path.join(self.library_dir, "Winter", "a.mp4"), "export_dest_in_library"),
                          (os.path.join(self.root, "a.mov"), "video_dest_invalid"),
                          ("relative.mp4", "video_dest_invalid"), (5, "video_dest_invalid")]:
            with self.subTest(dest=dest):
                status, out = self.api("POST", f"/api/projects/{pid}/video", {"dest": dest})
                self.assertEqual((status, out["error"]), (400, key), out)
        status, out = self.api("POST", "/api/projects/0123456789ab/video", {"dest": None})
        self.assertEqual((status, out["error"]), (404, "project_not_found"))
        gate = threading.Event()

        def blocked(tl, loader, dest, progress=lambda d, t: None, cancel=None):
            gate.wait(10)
            return quick_render(tl, loader, dest, progress, cancel)
        self.proxy.render = blocked
        try:
            self.assertEqual(self.api("POST", f"/api/projects/{pid}/video", {"dest": None})[0], 200)
            for path, body in [(f"/api/projects/{pid}/video", {"dest": None}),
                               (f"/api/projects/{pid}/export", {"dest": os.path.join(self.root, "E")}),
                               (f"/api/projects/{pid}/rescan", {})]:
                status, out = self.api("POST", path, body)
                self.assertEqual((status, out["error"]), (409, "job_running"), path)
        finally:
            gate.set()
        self.assertEqual(self.wait_video(pid)["state"], "done")

    def test_cancel_removes_the_temporary_file(self):
        view = self.album()
        pid = view["id"]
        folder = self.out
        os.makedirs(folder)
        bystanders = ["Summer.tmp-notours.mp4", "Other.tmp-0123abcd.mp4"]
        for name in bystanders:
            open(os.path.join(folder, name), "w").close()
        started = threading.Event()

        def slow(tl, loader, dest, progress=lambda d, t: None, cancel=None):
            tmp = os.path.splitext(dest)[0] + ".tmp-0a1b2c3d.mp4"
            with open(tmp, "wb") as fh:
                fh.write(b"partial")
            started.set()
            cancel.wait(10)
            raise VIDEO.Cancelled()  # (the real render deletes its temp itself; the server cleans up regardless)
        self.proxy.render = slow
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/video/cancel", {}), (200, {"cancelling": False}))
        self.api("POST", f"/api/projects/{pid}/video", {"dest": None})
        self.assertTrue(started.wait(10))
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/video/cancel", {}), (200, {"cancelling": True}))
        status = self.wait_video(pid)
        self.assertEqual((status["state"], status["error"], status["result"]), ("cancelled", None, None))
        self.assertEqual(sorted(os.listdir(folder)), sorted(bystanders))
        status, out = self.api("POST", "/api/projects/0123456789ab/video/cancel", {})
        self.assertEqual((status, out["error"]), (404, "project_not_found"))

    def test_render_errors_become_job_errors(self):
        view = self.album()
        pid = view["id"]

        def no_encoder(tl, loader, dest, progress=lambda d, t: None, cancel=None):
            raise VIDEO.VideoError("no_encoder", "nothing to encode with")

        def crash(tl, loader, dest, progress=lambda d, t: None, cancel=None):
            with open(os.path.splitext(dest)[0] + ".tmp-deadbeef.mp4", "wb") as fh:
                fh.write(b"x")
            raise RuntimeError("boom")

        def nothing(tl, loader, dest, progress=lambda d, t: None, cancel=None):
            return {"file": dest}
        for render, key, logs in [(no_encoder, "video_no_encoder", "WARNING"), (crash, "video_failed", "ERROR"),
                                  (nothing, "video_write_failed", "WARNING")]:
            with self.subTest(key=key):
                self.proxy.render = render
                with self.assertLogs("albumist.server", logs):
                    self.api("POST", f"/api/projects/{pid}/video", {"dest": None})
                    status = self.wait_video(pid)
                self.assertEqual((status["state"], status["error"]), ("error", key), status)
        self.assertEqual(os.listdir(self.out), [])  # the crashed render's temp is gone

    def test_album_without_photos_has_no_video(self):
        view = self.album()
        pid = view["id"]
        placed = self.app.placed_ids(view["pages"]) + view["unplaced"]
        self.api("POST", f"/api/projects/{pid}/op", {"version": view["version"], "op": "exclude", "photos": placed})
        with self.assertLogs("albumist.server", "WARNING"):
            self.api("POST", f"/api/projects/{pid}/video", {"dest": None})
            status = self.wait_video(pid)
        self.assertEqual((status["state"], status["error"]), ("error", "video_no_photos"))

    def test_real_mp4(self):
        view = self.album()
        pid = view["id"]
        saved = self.api("POST", f"/api/projects/{pid}/slideshow", {"version": view["version"], "settings": FAST})[1]
        clips = len(saved["timeline"]["clips"])
        dest = os.path.join(self.root, "Videos", "Real.mp4")
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/video", {"dest": dest})[0], 200)
        status = self.wait_video(pid)
        self.assertEqual(status["state"], "done", status)
        result = status["result"]
        self.assertEqual((result["file"], result["frames"], result["missing"]), (dest, clips * 24, []))
        self.assertEqual(os.listdir(os.path.dirname(dest)), ["Real.mp4"])
        import av
        with av.open(dest) as container:
            stream = container.streams.video[0]
            self.assertEqual((stream.codec_context.width, stream.codec_context.height), (1280, 720))

    def test_real_cancel(self):
        view = self.album()
        pid = view["id"]
        dest = os.path.join(self.root, "Videos", "Cancelled.mp4")
        self.api("POST", f"/api/projects/{pid}/video", {"dest": dest})  # default settings: ~20 s of 1080p
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/video/cancel", {})[1], {"cancelling": True})
        status = self.wait_video(pid)
        self.assertEqual(status["state"], "cancelled", status)
        folder = os.path.dirname(dest)
        self.assertEqual(os.listdir(folder) if os.path.isdir(folder) else [], [])


class PickSaveFileTest(ServerTestBase):
    def test_without_a_dialog(self):
        self.assertFalse(self.api("GET", "/api/state")[1]["pick_save_file"])
        self.assertEqual(self.api("POST", "/api/pick-save-file", {"suggested": "A.mp4"}), (200, {"unsupported": True}))

    def test_dialog_answers(self):
        view = self.create_project()
        videos = os.path.join(self.root, "Videos")
        os.makedirs(videos)
        open(os.path.join(videos, "Taken.mp4"), "w").close()
        calls = []
        answers = [os.path.join(videos, "Vara"), os.path.join(videos, "Taken.mp4"),
                   os.path.join(self.library_dir, "Winter", "in.mp4"), os.path.join(videos, "notes.txt"),
                   None, server.PickerUnavailable(), RuntimeError("boom")]

        def picker(suggested, initial=None):
            calls.append((suggested, initial))
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        self.app.pick_save_file = picker
        self.assertTrue(self.api("GET", "/api/state")[1]["pick_save_file"])
        body = {"suggested": "../../x/Vară: la mare.mp4", "project": view["id"]}
        self.assertEqual(self.api("POST", "/api/pick-save-file", body), (200, {"path": os.path.join(videos, "Vara.mp4")}))
        self.assertEqual(self.api("POST", "/api/pick-save-file", body),
                         (200, {"path": os.path.join(videos, "Taken (2).mp4")}))
        status, out = self.api("POST", "/api/pick-save-file", body)
        self.assertEqual((status, out["error"]), (400, "export_dest_in_library"))
        status, out = self.api("POST", "/api/pick-save-file", body)
        self.assertEqual((status, out["error"]), (400, "video_dest_invalid"))
        self.assertEqual(self.api("POST", "/api/pick-save-file", {}), (200, {"cancelled": True}))
        self.assertEqual(self.api("POST", "/api/pick-save-file", {}), (200, {"unsupported": True}))
        with self.assertLogs("albumist.server", "ERROR"):
            status, out = self.api("POST", "/api/pick-save-file", {})
        self.assertEqual((status, out["error"]), (500, "dialog_failed"))
        self.assertEqual(calls[0], ("Vară la mare.mp4", os.path.dirname(self.app.video_default(
            self.app.store.load(view["id"])))))
        self.assertEqual(calls[-1], ("Album.mp4", None))

    def test_webview_save_dialog_adapter(self):
        from albumist.__main__ import WebviewSaveFilePicker

        class FakeWindow:
            def __init__(self, result):
                self.result, self.calls = result, []

            def create_file_dialog(self, dialog_type, directory="", save_filename="", file_types=()):
                self.calls.append((dialog_type, directory, save_filename, file_types))
                return self.result

        class FakeWebview:
            class FileDialog:
                SAVE = 30
        target = os.path.join(self.root, "A.mp4")
        for result, expected in [(target, target), ((target,), target), (None, None), ("", None)]:
            window = FakeWindow(result)
            self.assertEqual(WebviewSaveFilePicker(window, FakeWebview)("A.mp4", self.root), expected)
            self.assertEqual(window.calls, [(30, self.root, "A.mp4", ("MP4 video (*.mp4)",))])


class LoaderTest(ServerTestBase):
    def test_image_cache_is_bounded_by_pixels(self):
        cache = server.ImageCache(150)
        a = cache.get("a", lambda: Image.new("RGB", (10, 10)))
        self.assertIs(cache.get("a", lambda: self.fail("decoded twice")), a)
        cache.get("b", lambda: Image.new("RGB", (5, 5)))
        self.assertEqual(cache.pixels, 125)
        cache.get("c", lambda: Image.new("RGB", (7, 7)))  # 174 > 150: the oldest ("a") goes
        self.assertEqual(cache.pixels, 74)
        big = cache.get("d", lambda: Image.new("RGB", (20, 20)))  # larger than the budget: kept alone
        self.assertEqual((cache.pixels, cache.get("d", lambda: None)), (400, big))
        cache.drop(lambda key: key == "d")
        self.assertEqual(cache.pixels, 0)

    def test_loader_reads_each_photo_from_its_folder(self):
        view = self.create_project()
        pid = view["id"]
        project = self.app.store.load(pid)
        photos = self.app.photos(pid, project)
        cache = server.ImageCache(10_000_000)
        loader = self.app.photo_loader(project["libraries"], photos, cache)
        sizes = {rel: size for rel, size, _ in SPECS}
        for pid_, p in photos.items():
            img = loader(pid_, 40)
            self.assertEqual(img.mode, "RGB")
            self.assertLessEqual(max(img.size), 40)
            full = loader(pid_, None)
            self.assertEqual(full.size, sizes[p["rel"]])
        with self.assertRaises(KeyError):
            loader("p0123456789a", 40)
        gone = dict(next(iter(photos.values())), lib="f0000000")
        with self.assertRaises(ValueError):
            self.app.photo_loader(project["libraries"], {gone["id"]: gone}, cache)(gone["id"], 41)

    def test_rename_ids_follows_slideshow_choices(self):
        state = {"pages": [], "unplaced": [], "excluded": [],
                 "slideshow": {"skip": ["p00000000001"], "durations": {"p00000000001": 3.0, "p00000000002": 2.0}}}
        out = self.app.rename_ids(state, {"p00000000001": "p00000000009"})
        self.assertEqual(out["slideshow"], {"skip": ["p00000000009"],
                                            "durations": {"p00000000009": 3.0, "p00000000002": 2.0}})

    def test_rename_ids_follows_date_fixes(self):
        fixes = {"rules": [{"lib": "", "folder": "a", "camera": "X", "kind": "shift", "seconds": 60,
                            "anchor": {"photo": "p00000000001", "date": "2010-07-14", "time": None}}],
                 "photos": {"p00000000001": {"taken": "2011-01-01T12:00:00", "prec": "day", "how": "set"}}}
        state = {"pages": [], "unplaced": [], "excluded": [], "date_fixes": fixes}
        out = self.app.rename_ids(state, {"p00000000001": "p00000000009"})
        self.assertEqual(out["date_fixes"]["rules"][0]["anchor"]["photo"], "p00000000009")
        self.assertEqual(list(out["date_fixes"]["photos"]), ["p00000000009"])
        self.assertEqual(state["date_fixes"], fixes)  # the input is not changed
        self.assertNotIn("date_fixes", self.app.rename_ids({"pages": []}, {"p00000000001": "p00000000009"}))


if __name__ == "__main__":
    unittest.main()
