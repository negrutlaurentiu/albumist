"""HTTP tests for "Add from cloud" (SPEC §13.4, albumist.cloud_api): a real server on a free 127.0.0.1 port, a fake
home with a OneDrive folder and a Takeout zip in Downloads (synthetic photos only), and fakes for the native file
dialog, the system browser, PhotoKit and Google. Nothing here opens a window, a browser, a permission prompt or the
network, and nothing is written outside the temp folder."""

import io
import json
import os
import threading
import time
import unittest
import zipfile
from unittest import mock

from PIL import Image, ImageDraw

from albumist import cloud, cloud_api, cloud_google, cloud_import, cloud_mac
from albumist import library as LIB
from tests.test_server import ServerTestBase


def make_photo(path, date, seed, size=(90, 60)):
    """A small JPEG with an EXIF date and content of its own (so no two are duplicates)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img = Image.new("RGB", size, (37 * seed % 255, 90, 200 - 11 * seed % 200))
    draw = ImageDraw.Draw(img)
    for k in range(3):
        x, y = (13 * seed + 7 * k) % size[0], (5 * seed + 11 * k) % size[1]
        draw.rectangle([x, y, x + 20 + k * 5, y + 9 + k * 4], fill=(255 - 60 * k, 17 * seed % 255, 40 * k))
    exif = Image.Exif()
    exif[0x0132] = date
    img.save(path, "JPEG", exif=exif)


def jpeg_bytes(date, seed):
    out = io.BytesIO()
    img = Image.new("RGB", (80, 60), (seed * 29 % 255, 140, 60))
    ImageDraw.Draw(img).ellipse([seed % 40, 5, seed % 40 + 30, 40], fill=(250, 30 * seed % 255, 20))
    exif = Image.Exif()
    exif[0x0132] = date
    img.save(out, "JPEG", exif=exif)
    return out.getvalue()


def make_takeout(path, n=3, seed=0):
    """A one-part Takeout zip: photos under Takeout/Google Photos/<album>/ with their JSON sidecars."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for i in range(n):
            name = f"Takeout/Google Photos/Photos from 2023/IMG_{seed + i:04d}.jpg"
            zf.writestr(name, jpeg_bytes(f"2023:0{i % 9 + 1}:1{i % 9} 10:00:00", seed + i + 1))
            zf.writestr(name + ".json", json.dumps({"title": os.path.basename(name),
                                                    "photoTakenTime": {"timestamp": str(1680000000 + i * 86400)}}))
        zf.writestr("Takeout/archive_browser.html", "<html></html>")


def fake_cloud_only(real):
    """is_cloud_only, plus: a file named "cloud_…" is a placeholder whose data is only in the cloud."""
    def check(st, name=""):
        return os.path.basename(name).startswith("cloud_") or real(st, name)
    return check


class FakeMac:
    """The cloud_mac surface the API uses, writing synthetic photos. `gate` (an Event) holds an export until set."""
    PhotosError = cloud_mac.PhotosError
    Cancelled = cloud_mac.Cancelled
    parse_collection_id = staticmethod(cloud_mac.parse_collection_id)

    def __init__(self, available=True, auth="authorized"):
        self._available, self.auth = available, auth
        self.gate = None
        self.exports = []

    def available(self):
        return self._available

    def authorize(self):
        return self.auth

    def collections(self):
        if self.auth not in ("authorized", "limited"):
            raise cloud_mac.PhotosError("photos_denied")
        return [{"id": "album:ABC-1/L0/001", "title": "Vacanță", "count": 2, "kind": "album"},
                {"id": "year:2024", "title": "2024", "count": 2, "kind": "year"}]

    def export(self, collection_id, dest, progress=None, cancel=None, download=False):
        self.parse_collection_id(collection_id)
        self.exports.append((collection_id, download))
        written = []
        for i in range(2):
            path = os.path.join(dest, f"IMG_{i}.jpg")
            make_photo(path, f"2024:05:0{i + 1} 12:00:00", 40 + i)
            written.append(path)
            progress(i + 1, 2)
        if self.gate is not None:
            while not self.gate.wait(0.02):
                if cancel.is_set():
                    for path in written:
                        os.unlink(path)
                    raise cloud_mac.Cancelled()
        return {"total": 3, "written": 2, "skipped": 0, "skipped_cloud_only": 1 if not download else 0,
                "failed": 0, "bytes": 1}


class FakeGoogle:
    """start / callback / pick like cloud_google.GooglePhotos, with no network."""

    def __init__(self):
        self.started = []
        self.callbacks = []

    def start(self, port):
        self.started.append(port)
        return {"auth_url": cloud_google.GOOGLE.auth + "?client_id=x&state=y"}

    def callback(self, query):
        self.callbacks.append(query)
        return cloud_google.CallbackResult(302, "https://photos.google.com/picker/abc/autoclose")

    def pick(self, dest, progress=None, cancel=None, include_videos=False):
        progress("pick", 0, 0)
        make_photo(os.path.join(dest, "picked.jpg"), "2022:08:08 08:08:08", 77)
        progress("download", 1, 1)
        return {"selected": 1, "written": 1, "skipped": 0, "videos_skipped": 0, "failed": 0, "bytes": 1,
                "truncated": False}


class CloudApiTestBase(ServerTestBase):
    def setUp(self):
        super().setUp()
        self.home = os.path.join(self.root, "home")
        self.onedrive = os.path.join(self.home, "Library", "CloudStorage", "OneDrive-Personal", "Pictures",
                                     "Camera Roll")
        make_photo(os.path.join(self.onedrive, "IMG_1.jpg"), "2021:06:01 09:00:00", 1)
        make_photo(os.path.join(self.onedrive, "IMG_2.jpg"), "2021:06:02 09:00:00", 2)
        make_photo(os.path.join(self.onedrive, "cloud_IMG_3.jpg"), "2021:06:03 09:00:00", 3)
        self.downloads = os.path.join(self.home, "Downloads")
        os.makedirs(self.downloads)
        self.takeout = os.path.join(self.downloads, "takeout-20261201T101010Z-001.zip")
        make_takeout(self.takeout, n=3, seed=10)
        os.makedirs(os.path.join(self.home, "Pictures"))
        self.cloud = cloud_api.state(self.app)
        self.cloud.detect = lambda: cloud.detect_sources(platform="darwin", env={}, home=self.home)
        self.cloud.import_home = self.home
        self.urls = []
        self.cloud.open_url = self.urls.append
        self.mac = self.cloud.mac = FakeMac(available=False)
        self.cloud.google_factory = lambda: None
        self.picks = []
        self.app.pick_files = lambda kind: self.picks.pop(0) if self.picks else None
        patcher = mock.patch.object(cloud, "is_cloud_only", fake_cloud_only(cloud.is_cloud_only))
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        if self.mac.gate is not None:
            self.mac.gate.set()
        super().tearDown()

    def sources(self):
        status, out = self.api("GET", "/api/cloud/sources")
        self.assertEqual(status, 200, out)
        return out

    def source_id(self, kind):
        return next(s["id"] for s in self.sources()["sources"] if s["kind"] == kind)

    def start(self, pid, **body):
        version = self.api("GET", f"/api/projects/{pid}")[1]["version"]
        return self.api("POST", f"/api/projects/{pid}/cloud", {"version": version, **body})

    def wait_cloud(self, pid):
        deadline = time.time() + 30
        while time.time() < deadline:
            status, out = self.api("GET", f"/api/projects/{pid}/cloud")
            self.assertEqual(status, 200, out)
            if out["state"] != "running":
                return out
            time.sleep(0.05)
        self.fail("the cloud import is still running")

    def imports(self):
        base = os.path.join(self.home, "Pictures", cloud_import.IMPORTS_DIR_NAME)
        return sorted(os.listdir(base)) if os.path.isdir(base) else []


class SourcesTest(CloudApiTestBase):
    def test_sources_are_listed_by_id_without_paths(self):
        out = self.sources()
        kinds = sorted(s["kind"] for s in out["sources"])
        self.assertEqual(kinds, ["onedrive", "takeout"])
        for s in out["sources"]:
            self.assertRegex(s["id"], r"^s-[0-9a-f]{8}$")
            self.assertEqual(set(s), {"id", "kind", "label", "state", "parts"})
        self.assertNotIn(self.home, json.dumps(out["sources"]))
        self.assertEqual(out["import_root"], os.path.join(self.home, "Pictures", cloud_import.IMPORTS_DIR_NAME))
        self.assertIs(out["google"], False)
        self.assertIs(out["photos_mac"], False)

    def test_unknown_or_malformed_source_is_404(self):
        self.sources()
        for body in ({"source": "s-00000000"}, {"source": "/etc"}, {}):
            status, out = self.api("POST", "/api/cloud/count", body)
            self.assertEqual((status, out["error"]), (404, "cloud_source_gone"), body)
        status, out = self.api("GET", "/api/cloud/count?source=s-12345678")
        self.assertEqual(status, 404, out)
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="folder", source="s-00000000")
        self.assertEqual((status, out["error"]), (404, "cloud_source_gone"))

    def test_count_reads_listings_only(self):
        sid = self.source_id("onedrive")
        with mock.patch("builtins.open", side_effect=AssertionError("count must not open a file")):
            status, out = self.api("POST", "/api/cloud/count", {"source": sid})
            self.assertEqual(status, 200, out)
            deadline = time.time() + 10
            while time.time() < deadline:
                status, out = self.api("GET", f"/api/cloud/count?source={sid}")
                if out["state"] != "running":
                    break
                time.sleep(0.02)
        self.assertEqual((out["state"], out["local"], out["cloud_only"]), ("done", 2, 1))
        self.assertGreater(out["cloud_only_bytes"], 0)

    def test_archive_source_counts_from_its_directory(self):
        sid = self.source_id("takeout")
        self.api("POST", "/api/cloud/count", {"source": sid})
        deadline = time.time() + 10
        while time.time() < deadline:
            out = self.api("GET", f"/api/cloud/count?source={sid}")[1]
            if out["state"] != "running":
                break
            time.sleep(0.02)
        self.assertEqual((out["state"], out["local"]), ("done", 3))

    def test_open_link_takes_a_key_never_a_url(self):
        status, out = self.api("POST", "/api/cloud/open-link", {"link": "takeout"})
        self.assertEqual((status, out), (200, {"opened": True}))
        self.assertEqual(self.urls, ["https://takeout.google.com/"])
        for body in ({"link": "https://evil.example/"}, {"link": None}, {}):
            status, out = self.api("POST", "/api/cloud/open-link", body)
            self.assertEqual((status, out["error"]), (400, "bad_args"))
        self.assertEqual(len(self.urls), 1)

    def test_cloud_routes_need_the_token(self):
        for method, path in (("GET", "/api/cloud/sources"), ("POST", "/api/cloud/pick-archives")):
            status, out = self.api(method, path, {} if method == "POST" else None, token=False)
            self.assertEqual(status, 403, out)


class FolderImportTest(CloudApiTestBase):
    def test_a_path_in_the_body_is_refused(self):
        pid = self.create_project()["id"]
        for body in ({"via": "folder", "path": self.onedrive}, {"via": "folder", "source": self.source_id("onedrive"),
                                                               "path": self.onedrive}, {"via": "folder"},
                     {"via": "elsewhere"}, {"via": "folder", "source": self.source_id("onedrive"), "download": "yes"}):
            status, out = self.start(pid, **body)
            self.assertEqual((status, out["error"]), (400, "bad_args"), body)
        self.assertEqual(len(self.api("GET", f"/api/projects/{pid}")[1]["libraries"]), 1)

    def test_without_consent_cloud_only_files_stay_out_and_are_counted(self):
        pid = self.create_project()["id"]
        before = self.api("GET", f"/api/projects/{pid}")[1]
        opened = []
        real_index = LIB._index_one

        def spy(path, rel, *args, **kwargs):
            opened.append(rel)
            return real_index(path, rel, *args, **kwargs)
        with mock.patch.object(LIB, "_index_one", spy):
            status, out = self.start(pid, via="folder", source=self.source_id("onedrive"), place="unplaced")
            self.assertEqual(status, 200, out)
            job = self.wait_cloud(pid)
        self.assertEqual(job["state"], "done", job)
        self.assertEqual(job["result"]["added"], 2)
        self.assertEqual(job["result"]["skipped_cloud_only"], 1)
        self.assertNotIn("cloud_IMG_3.jpg", opened)
        view = self.api("GET", f"/api/projects/{pid}")[1]
        lib = view["libraries"][-1]
        self.assertEqual(lib["path"], os.path.realpath(self.onedrive))
        project = self.app.store.load(pid)
        entry = project["libraries"][-1]
        self.assertEqual(entry["origin"], "onedrive")
        self.assertNotIn("cloud_ok", entry)
        self.assertEqual(len(view["unplaced"]), len(before["unplaced"]) + 2)
        self.assertEqual(self.imports(), [], "a folder used in place is not copied")
        # one undo step takes the folder and its photos out again
        status, undone = self.api("POST", f"/api/projects/{pid}/undo", {"version": view["version"]})
        self.assertEqual(status, 200, undone)
        self.assertEqual(len(undone["libraries"]), 1)
        self.assertEqual(undone["unplaced"], before["unplaced"])

    def test_with_consent_cloud_only_files_are_read(self):
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="folder", source=self.source_id("onedrive"), download=True)
        self.assertEqual(status, 200, out)
        job = self.wait_cloud(pid)
        self.assertEqual((job["state"], job["result"]["added"], job["result"]["skipped_cloud_only"]), ("done", 3, 0))
        self.assertIs(self.app.store.load(pid)["libraries"][-1]["cloud_ok"], True)

    def test_a_source_that_may_download_needs_consent(self):
        real = self.cloud.detect

        def detect():
            out = []
            for s in real():
                out.append(cloud.Source(s.id, s.kind, s.path, s.label, cloud.MAY_DOWNLOAD, s.parts)
                           if s.kind == "onedrive" else s)
            return out
        self.cloud.detect = detect
        pid = self.create_project()["id"]
        sid = self.source_id("onedrive")
        status, out = self.start(pid, via="folder", source=sid)
        self.assertEqual((status, out["error"]), (400, "download_consent_required"))
        status, out = self.start(pid, via="folder", source=sid, download=True)
        self.assertEqual(status, 200, out)
        self.assertEqual(self.wait_cloud(pid)["state"], "done")

    def test_stale_version_and_unknown_album(self):
        pid = self.create_project()["id"]
        status, out = self.api("POST", f"/api/projects/{pid}/cloud",
                               {"version": 999, "via": "folder", "source": self.source_id("onedrive")})
        self.assertEqual((status, out["error"]), (409, "stale_version"))
        status, out = self.api("POST", "/api/projects/0123456789ab/cloud", {"version": 1, "via": "google"})
        self.assertEqual(status, 404, out)
        status, out = self.api("GET", f"/api/projects/{pid}/cloud")
        self.assertEqual(out["state"], "idle")


class ArchiveImportTest(CloudApiTestBase):
    def test_picked_takeout_is_imported_into_the_import_root(self):
        before = os.stat(self.takeout)
        with open(self.takeout, "rb") as fh:
            original = fh.read()
        self.picks.append([self.takeout])
        status, picked = self.api("POST", "/api/cloud/pick-archives", {})
        self.assertEqual(status, 200, picked)
        self.assertRegex(picked["ticket"], r"^t-[0-9a-f]{8}$")
        self.assertEqual((picked["kind"], picked["photos"], picked["missing_parts"]), ("takeout", 3, []))
        self.assertEqual(picked["files"], [{"name": os.path.basename(self.takeout), "size": len(original)}])
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="archive", ticket=picked["ticket"])
        self.assertEqual(status, 200, out)
        job = self.wait_cloud(pid)
        self.assertEqual((job["state"], job["result"]["added"]), ("done", 3), job)
        [folder] = self.imports()
        self.assertRegex(folder, r"^takeout-\d{8}-\d{4}$")
        lib = self.app.store.load(pid)["libraries"][-1]
        self.assertEqual(lib["path"], os.path.join(self.home, "Pictures", cloud_import.IMPORTS_DIR_NAME, folder))
        self.assertEqual(lib["origin"], "takeout")
        with open(self.takeout, "rb") as fh:
            self.assertEqual(fh.read(), original, "the source archive is only read")
        self.assertEqual(os.stat(self.takeout).st_mtime_ns, before.st_mtime_ns)

    def test_found_archive_source_imports_its_parts(self):
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="archive", source=self.source_id("takeout"))
        self.assertEqual(status, 200, out)
        job = self.wait_cloud(pid)
        self.assertEqual((job["state"], job["result"]["added"]), ("done", 3), job)
        self.assertEqual(len(self.imports()), 1)

    def test_unknown_ticket_and_pick_answers(self):
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="archive", ticket="t-00000000")
        self.assertEqual((status, out["error"]), (404, "cloud_source_gone"))
        status, out = self.start(pid, via="archive", ticket="../../etc")
        self.assertEqual((status, out["error"]), (400, "bad_args"))
        self.assertEqual(self.api("POST", "/api/cloud/pick-archives", {})[1], {"cancelled": True})
        photo = os.path.join(self.onedrive, "IMG_1.jpg")
        self.picks.append([photo])
        status, out = self.api("POST", "/api/cloud/pick-archives", {})
        self.assertEqual((status, out["error"]), (400, "archive_unreadable"))
        self.app.pick_files = None
        self.assertEqual(self.api("POST", "/api/cloud/pick-archives", {})[1], {"unsupported": True})

    def test_an_archive_only_in_the_cloud_is_not_opened(self):
        remote = os.path.join(self.downloads, "cloud_takeout-20261201T101010Z-002.zip")
        make_takeout(remote, n=1, seed=50)
        self.picks.append([remote])
        with mock.patch.object(cloud_import, "inspect_archives", side_effect=AssertionError("must not be read")):
            status, out = self.api("POST", "/api/cloud/pick-archives", {})
        self.assertEqual((status, out["error"]), (400, "archive_cloud_only"))

    def test_an_empty_archive_adds_no_folder(self):
        empty = os.path.join(self.root, "nothing.zip")
        with zipfile.ZipFile(empty, "w") as zf:
            zf.writestr("readme.txt", "no photos here")
        self.picks.append([empty])
        picked = self.api("POST", "/api/cloud/pick-archives", {})[1]
        self.assertEqual(picked["photos"], 0)
        pid = self.create_project()["id"]
        self.start(pid, via="archive", ticket=picked["ticket"])
        job = self.wait_cloud(pid)
        self.assertEqual((job["state"], job["result"]["added"], job["result"]["folder_key"]), ("done", 0, None))
        self.assertEqual(self.imports(), [])
        self.assertEqual(len(self.app.store.load(pid)["libraries"]), 1)


class MacAndGoogleTest(CloudApiTestBase):
    def test_photos_card_unavailable_from_source(self):
        status, out = self.api("GET", "/api/cloud/mac/collections")
        self.assertEqual((status, out["error"]), (400, "photos_unavailable"))
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="mac", collection="year:2024")
        self.assertEqual((status, out["error"]), (400, "photos_unavailable"))

    def test_photos_collections_and_export(self):
        self.mac = self.cloud.mac = FakeMac(available=True)
        self.assertIs(self.sources()["photos_mac"], True)
        status, out = self.api("GET", "/api/cloud/mac/collections")
        self.assertEqual((status, out["auth"], len(out["collections"])), (200, "authorized", 2))
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="mac", collection="nonsense")
        self.assertEqual((status, out["error"]), (400, "bad_args"))
        status, out = self.start(pid, via="mac", collection="album:ABC-1/L0/001")
        self.assertEqual(status, 200, out)
        job = self.wait_cloud(pid)
        self.assertEqual((job["state"], job["result"]["added"], job["result"]["skipped_cloud_only"]), ("done", 2, 1))
        self.assertEqual(self.mac.exports, [("album:ABC-1/L0/001", False)])
        self.assertEqual(self.app.store.load(pid)["libraries"][-1]["origin"], "photos_mac")
        self.mac.auth = "denied"
        self.assertEqual(self.api("GET", "/api/cloud/mac/collections")[1], {"auth": "denied", "collections": []})

    def test_job_conflict_and_cancel_remove_the_partial_import(self):
        self.mac = self.cloud.mac = FakeMac(available=True)
        self.mac.gate = threading.Event()
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="mac", collection="year:2024", download=True)
        self.assertEqual(status, 200, out)
        deadline = time.time() + 10
        while time.time() < deadline and not self.imports():
            time.sleep(0.02)
        status, out = self.start(pid, via="folder", source=self.source_id("onedrive"))
        self.assertEqual((status, out["error"]), (409, "job_running"))
        status, out = self.api("POST", f"/api/projects/{pid}/cloud/cancel", {})
        self.assertEqual(out, {"cancelled": True})
        job = self.wait_cloud(pid)
        self.assertEqual(job["state"], "cancelled", job)
        self.assertEqual(self.imports(), [], "a cancelled import removes its own folder")
        self.assertEqual(len(self.app.store.load(pid)["libraries"]), 1)
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/cloud/cancel", {})[1], {"cancelled": False})

    def test_google_not_configured(self):
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="google")
        self.assertEqual((status, out["error"]), (400, "google_not_configured"))
        status, _, data = self.request("GET", "/oauth/google?state=x&code=y", token=False)
        self.assertEqual(status, 404, data)

    def test_google_pick_opens_the_system_browser(self):
        fake = FakeGoogle()
        self.cloud.google_factory = lambda: fake
        self.assertIs(self.sources()["google"], True)
        pid = self.create_project()["id"]
        status, out = self.start(pid, via="google")
        self.assertEqual(status, 200, out)
        job = self.wait_cloud(pid)
        self.assertEqual((job["state"], job["result"]["added"]), ("done", 1), job)
        self.assertEqual(fake.started, [self.port])
        self.assertEqual(self.urls, [cloud_google.GOOGLE.auth + "?client_id=x&state=y"])
        self.assertTrue(self.imports()[0].startswith("google-"))
        # the callback needs no token, keeps the Host check and answers Google's redirect
        status, resp, _ = self.request("GET", "/oauth/google?state=s&code=c", token=False)
        self.assertEqual(status, 302)
        self.assertEqual(resp.getheader("Location"), "https://photos.google.com/picker/abc/autoclose")
        self.assertEqual(fake.callbacks[-1], {"state": ["s"], "code": ["c"]})
        status, _, _ = self.request("GET", "/oauth/google?state=s&code=c", token=False, host="evil.example")
        self.assertEqual(status, 403)
        status, _, _ = self.request("POST", "/oauth/google", {}, token=False)
        self.assertEqual(status, 404)

    def test_sign_in_values_never_reach_the_log(self):
        from albumist import server
        line = '"GET /oauth/google?state=s3cr3t&code=4/0Ab HTTP/1.1" 400 /img/thumb/a/b?t=tok'
        cleaned = server._TOKEN_IN_TEXT.sub(r"\1***", line)
        for secret in ("s3cr3t", "4/0Ab", "tok"):
            self.assertNotIn(secret, cleaned)

    def test_oauth_state_wrong_reused_or_expired_is_refused(self):
        now = [1000.0]
        dead = "http://127.0.0.1:9"  # nothing listens: the code exchange fails at once, without the network
        endpoints = cloud_google.Endpoints(auth=dead + "/auth", token=dead + "/token", picker=dead + "/v1",
                                           https_only=False)
        google = cloud_google.GooglePhotos(cloud_google.Client("123-abc.apps.googleusercontent.com", "secret-abc-123"),
                                           endpoints=endpoints, clock=lambda: now[0])
        self.cloud.google_factory = lambda: google

        def state_of(url):
            from urllib.parse import parse_qs, urlsplit
            return parse_qs(urlsplit(url).query)["state"][0]
        good = state_of(google.start(self.port)["auth_url"])
        status, _, _ = self.request("GET", "/oauth/google?state=wrong&code=c", token=False)
        self.assertEqual(status, 403)
        status, _, body = self.request("GET", f"/oauth/google?state={good}&code=c", token=False)
        self.assertEqual(status, 200)  # accepted once: Google's token call failed, so a "try again" page
        status, _, _ = self.request("GET", f"/oauth/google?state={good}&code=c", token=False)
        self.assertEqual(status, 403, "a state is used once")
        late = state_of(google.start(self.port)["auth_url"])
        now[0] += cloud_google.STATE_TTL + 1
        status, _, _ = self.request("GET", f"/oauth/google?state={late}&code=c", token=False)
        self.assertEqual(status, 403, "an expired state is refused")


class DraftAlbumTest(CloudApiTestBase):
    """The new-album wizard imports into a draft album, then finishes it with the chosen format and folders."""

    def test_draft_import_then_finish(self):
        status, out = self.api("POST", "/api/projects", {"name": "Din cloud", "draft": True})
        self.assertEqual(status, 200, out)
        pid = out["id"]
        self.assertNotIn(pid, [p["id"] for p in self.api("GET", "/api/state")[1]["projects"]], "an empty draft hides")
        status, out = self.api("POST", f"/api/projects/{pid}/cloud",
                               {"version": out["version"], "via": "folder", "source": self.source_id("onedrive")})
        self.assertEqual(status, 200, out)
        job = self.wait_cloud(pid)
        self.assertEqual((job["state"], job["result"]["added"]), ("done", 2), job)
        view = self.api("GET", f"/api/projects/{pid}")[1]
        self.assertEqual([lib["key"] for lib in view["libraries"]], [""])
        self.assertIn(pid, [p["id"] for p in self.api("GET", "/api/state")[1]["projects"]])
        fmt = self.preset_format(capacity=50)
        status, out = self.api("POST", "/api/projects", {"name": "Vara", "libraries": [self.library_dir],
                                                         "format": fmt, "draft": pid})
        self.assertEqual((status, out), (200, {"id": pid}))
        view = self.wait(f"/api/projects/{pid}")
        self.assertEqual(view["scan"]["state"], "done", view["scan"])
        self.assertEqual(view["name"], "Vara")
        self.assertEqual(len(view["libraries"]), 2)
        self.assertNotIn("draft", view)
        self.assertFalse(view["can_undo"])
        self.assertEqual(view["stats"]["photos_placed"] + len(view["unplaced"]), 2 + 5)
        status, out = self.api("POST", "/api/projects", {"name": "Again", "format": fmt, "draft": pid})
        self.assertEqual((status, out["error"]), (409, "not_a_draft"))

    def test_finish_keeps_only_the_folders_named_and_checks_overlaps(self):
        pid = self.api("POST", "/api/projects", {"name": "D", "draft": True})[1]["id"]
        fmt = self.preset_format()
        status, out = self.api("POST", "/api/projects", {"name": "D", "libraries": [], "format": fmt, "draft": pid})
        self.assertEqual((status, out["error"]), (400, "library_invalid"))
        status, out = self.api("POST", "/api/projects", {"name": "D", "libraries": [self.library_dir,
                                                                                     self.library_dir],
                                                         "format": fmt, "draft": pid})
        self.assertEqual((status, out["error"], out["index"]), (400, "folder_overlaps", 1))
        status, out = self.api("POST", "/api/projects", {"name": "D", "draft": True, "libraries": [self.library_dir]})
        self.assertEqual((status, out["error"]), (400, "bad_args"))


class FilesDialogTest(unittest.TestCase):
    """The desktop shell's native multi-file dialog for archives (pywebview FileDialog.OPEN, several files)."""

    def test_webview_files_picker_adapter(self):
        from albumist.__main__ import ARCHIVE_FILE_TYPES, WebviewFilesPicker

        class FakeWindow:
            def __init__(self, result):
                self.result, self.calls = result, []

            def create_file_dialog(self, dialog_type, directory="", allow_multiple=False, file_types=()):
                self.calls.append((dialog_type, allow_multiple, file_types))
                return self.result

        class FakeWebview:
            class FileDialog:
                OPEN = 10
        cases = [(("/a/takeout-1.zip", "/a/takeout-2.zip"), ["/a/takeout-1.zip", "/a/takeout-2.zip"]),
                 ("/a/one.zip", ["/a/one.zip"]), (None, None), ((), None), (("",), None)]
        for result, expected in cases:
            with self.subTest(result=result):
                window = FakeWindow(result)
                self.assertEqual(WebviewFilesPicker(window, FakeWebview)("archives"), expected)
                self.assertEqual(window.calls, [(10, True, ARCHIVE_FILE_TYPES)])

    def test_archive_file_types_parse_like_pywebview(self):
        import re

        from albumist.__main__ import ARCHIVE_FILE_TYPES
        pattern = r"^([\w ]+)\((\*(?:\.(?:\w+|\*))*(?:;\*(?:\.(?:\w+|\*))*)*)\)$"  # webview.util.parse_file_type
        for spec in ARCHIVE_FILE_TYPES:
            self.assertRegex(spec, pattern)


class LibraryCloudOnlyTest(unittest.TestCase):
    """library.scan_libraries never opens a cloud-only file of a folder without cloud_ok (SPEC §13.2)."""

    def setUp(self):
        import tempfile
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._tmp.name)
        make_photo(os.path.join(self.root, "a.jpg"), "2020:01:01 10:00:00", 1)
        make_photo(os.path.join(self.root, "cloud_b.jpg"), "2020:01:02 10:00:00", 2)
        patcher = mock.patch.object(cloud, "is_cloud_only", fake_cloud_only(cloud.is_cloud_only))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self._tmp.cleanup)

    def scan(self, cloud_ok=False, known=None):
        lib = {"key": "", "path": self.root, **({"cloud_ok": True} if cloud_ok else {})}
        skipped, opened = {}, []
        real = LIB._index_one

        def spy(path, rel, *a, **k):
            opened.append(rel)
            return real(path, rel, *a, **k)
        with mock.patch.object(LIB, "_index_one", spy):
            photos = LIB.scan_libraries([lib], known, cloud_skipped=skipped)
        return photos, skipped, opened

    def test_cases(self):
        cases = [  # (cloud_ok, known from a scan with cloud_ok, photos, skipped, opened)
            (False, False, ["a.jpg"], {"": 1}, ["a.jpg"]),
            (True, False, ["a.jpg", "cloud_b.jpg"], {}, ["a.jpg", "cloud_b.jpg"]),
            (False, True, ["a.jpg", "cloud_b.jpg"], {}, []),  # read while it was on disk: kept, not opened again
            # an index from before v2 (no camera fields): the local photo is read again once, the one now only in
            # the cloud is kept as it was instead of dropping out of the album
            (False, "v1", ["a.jpg", "cloud_b.jpg"], {}, ["a.jpg"]),
        ]
        for cloud_ok, with_known, names, skipped, opened in cases:
            with self.subTest(cloud_ok=cloud_ok, known=with_known):
                known = self.scan(cloud_ok=True)[0] if with_known else None
                if with_known == "v1":
                    known = {i: {k: v for k, v in p.items() if k not in ("camera", "taken_raw", "phone", "date_prec")}
                             for i, p in known.items()}
                photos, got_skipped, got_opened = self.scan(cloud_ok, known)
                self.assertEqual(sorted(p["rel"] for p in photos.values()), names)
                self.assertEqual(got_skipped, skipped)
                self.assertEqual(sorted(got_opened), opened)


if __name__ == "__main__":
    unittest.main()
