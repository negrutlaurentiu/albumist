"""HTTP tests for albumist.server: a real server on a free 127.0.0.1 port, a temp data dir and a tiny synthetic
library, with the real library/formats/layout/render modules."""

import http.client
import json
import os
import shutil
import tempfile
import threading
import time
import unittest
from unittest import mock

from PIL import Image, ImageDraw

from albumist import __version__, server
from albumist import library as LIB

PRESET = "pockets-10x15-2h"
SPECS = [  # rel path, size, EXIF DateTime (None: no EXIF)
    ("2024 Trip/IMG_20240315_101500.jpg", (90, 60), "2024:03:15 10:15:00"),
    ("2024 Trip/beach.jpg", (60, 90), "2024:03:16 11:00:00"),
    ("2024 Trip/dunes.jpg", (90, 60), "2024:03:17 09:30:00"),
    ("Winter/snow.jpg", (90, 60), "2023:12:24 18:00:00"),
    ("Winter/tree.png", (64, 64), None),
]


def make_library(root):
    for i, (rel, size, date) in enumerate(SPECS):
        path = os.path.join(root, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        img = Image.new("RGB", size, (40 * i % 255, 120, 200 - 30 * i))
        draw = ImageDraw.Draw(img)  # distinct content per photo, so no two look like duplicates
        for k in range(4):
            x, y = (7 * i + 13 * k) % size[0], (11 * i + 5 * k) % size[1]
            draw.rectangle([x, y, x + size[0] // (k + 2), y + size[1] // (k + 3)], fill=(255 - 50 * k, 30 * i, 60 * k))
        if date and path.endswith(".jpg"):
            exif = Image.Exif()
            exif[0x0132] = date
            img.save(path, "JPEG", exif=exif)
        else:
            img.save(path)
    with open(os.path.join(root, "notes.txt"), "w") as fh:
        fh.write("not a photo")


def listing(root):
    out = {}
    for folder, _, files in os.walk(root):
        for f in files:
            st = os.stat(os.path.join(folder, f))
            out[os.path.relpath(os.path.join(folder, f), root)] = (st.st_size, st.st_mtime_ns)
    return out


class ServerTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._tmp.name)
        self.data = os.path.join(self.root, "data")
        self.library_dir = os.path.join(self.root, "Photos")
        self.web = os.path.join(self.root, "web")
        os.makedirs(self.library_dir)
        make_library(self.library_dir)
        os.makedirs(os.path.join(self.web, "sub"))
        files = {
            "index.html": '<!doctype html><html><head><meta name="albumist-token" content="__TOKEN__">'
                          '<meta name="v" content="__VERSION__"></head><body></body></html>',
            "app.js": "export const x = 1;\n", "styles.css": "body{}\n", "notes.txt": "x", ".hidden.js": "x",
            "sub/inner.js": "x",
        }
        for name, text in files.items():
            with open(os.path.join(self.web, *name.split("/")), "w") as fh:
                fh.write(text)
        with open(os.path.join(self.root, "secret.js"), "w") as fh:
            fh.write("outside the web folder")
        self.opened = []
        self.picker = None
        self.app = server.create_app(self.data, library=LIB, web_dir=self.web, opener=self.opened.append)
        self.httpd = server.make_server(self.app, 0)
        self.port = self.app.port
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.before = listing(self.library_dir)

    def tearDown(self):
        deadline = time.time() + 15
        while time.time() < deadline and any(j.state == "running" for j in list(self.app._jobs.values())):
            time.sleep(0.05)
        self.httpd.shutdown()
        self.httpd.server_close()
        self.assertEqual(listing(self.library_dir), self.before, "the library folder must never change")
        self._tmp.cleanup()

    # --- HTTP helpers ---

    def request(self, method, path, body=None, *, token=True, host=None, raw=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", host or f"127.0.0.1:{self.port}")
            if token:
                conn.putheader("X-Albumist-Token", self.app.token if token is True else token)
            data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
            if data is not None:
                conn.putheader("Content-Type", "application/json")
                conn.putheader("Content-Length", str(len(data)))
            for k, v in (headers or {}).items():
                conn.putheader(k, v)
            conn.endheaders(data)
            resp = conn.getresponse()
            return resp.status, resp, resp.read()
        finally:
            conn.close()

    def api(self, method, path, body=None, **kw):
        status, _, data = self.request(method, path, body, **kw)
        return status, json.loads(data) if data else None

    def preset_format(self, capacity=50):
        status, out = self.api("POST", "/api/formats/preview", {"preset": PRESET, "capacity": capacity})
        self.assertEqual(status, 200, out)
        return out["format"]

    def wait(self, path, key="scan"):
        deadline = time.time() + 30
        while time.time() < deadline:
            status, out = self.api("GET", path)
            self.assertEqual(status, 200, out)
            state = out[key]["state"] if key else out["state"]
            if state != "running":
                return out
            time.sleep(0.05)
        self.fail(f"{path} still running")

    def create_project(self, name="Summer"):
        status, out = self.api("POST", "/api/projects",
                               {"name": name, "library": self.library_dir, "format": self.preset_format()})
        self.assertEqual(status, 200, out)
        view = self.wait(f"/api/projects/{out['id']}")
        self.assertEqual(view["scan"]["state"], "done", view["scan"])
        return view

    @staticmethod
    def placed(view):
        return [(i, j) for i, pg in enumerate(view["pages"]) for j, c in enumerate(pg["slots"]) if c]


class SecurityTest(ServerTestBase):
    def test_index_injects_token_and_sets_headers(self):
        status, resp, data = self.request("GET", "/", token=False)
        self.assertEqual(status, 200)
        html = data.decode()
        self.assertIn(f'content="{self.app.token}"', html)
        self.assertIn(f'content="{__version__}"', html)
        self.assertNotIn("__TOKEN__", html)
        csp = resp.getheader("Content-Security-Policy")
        self.assertIn("default-src 'self'", csp)
        self.assertIn("img-src 'self' data: blob:", csp)
        self.assertIn("script-src 'self';", csp)
        self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")

    def test_bad_host_refused_everywhere(self):
        for host in ("evil.example:%d" % self.port, f"127.0.0.1:{self.port + 1}", "localhost", "127.0.0.1"):
            for path in ("/", "/web/app.js", "/api/state"):
                with self.subTest(host=host, path=path):
                    status, out = self.api("GET", path, host=host)
                    self.assertEqual((status, out["error"]), (403, "forbidden"))
        self.assertEqual(self.request("GET", "/api/state", host=f"LOCALHOST:{self.port}")[0], 200)

    def test_token_required_on_api_and_img(self):
        for path in ("/api/state", "/api/formats", "/img/thumb/0123456789ab/p0123456789a"):
            for token in (False, "0" * 64, self.app.token[:-1]):
                with self.subTest(path=path, token=token):
                    status, out = self.api("GET", path, token=token)
                    self.assertEqual((status, out["error"]), (403, "forbidden"))
        self.assertEqual(self.api("GET", f"/api/state?t={self.app.token}", token=False)[0], 200)

    def test_query_token_not_accepted_for_mutations(self):
        status, out = self.api("POST", f"/api/settings?t={self.app.token}", {"lang": "en"}, token=False)
        self.assertEqual(status, 403)
        self.assertEqual(self.api("GET", "/api/state")[1]["lang"], "ro")

    def test_static_allow_list_and_mime(self):
        status, resp, data = self.request("GET", "/web/app.js", token=False)
        self.assertEqual((status, resp.getheader("Content-Type")), (200, "text/javascript; charset=utf-8"))
        self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
        self.assertIn("default-src 'self'", resp.getheader("Content-Security-Policy"))
        self.assertEqual(self.request("GET", "/web/styles.css", token=False)[1].getheader("Content-Type"),
                         "text/css; charset=utf-8")
        for path in ("/web/../secret.js", "/web/..%2fsecret.js", "/web/%2e%2e/secret.js", "/web/sub/inner.js",
                     "/web/.hidden.js", "/web/notes.txt", "/web/index.html", "/web/", "/web/app.js/",
                     "/web/APP.JS", "/web//etc/passwd", "/secret.js", "/../secret.js"):
            with self.subTest(path=path):
                self.assertEqual(self.request("GET", path, token=False)[0], 404)

    def test_favicon_is_the_shipped_icon(self):
        self.assertEqual(self.request("GET", "/favicon.ico", token=False)[0], 404)  # not shipped in this web dir
        with open(os.path.join(self.web, "favicon.ico"), "wb") as fh:
            fh.write(b"\x00\x00\x01\x00icon")
        status, resp, data = self.request("GET", "/favicon.ico", token=False)  # browsers send no token here
        self.assertEqual((status, resp.getheader("Content-Type"), data), (200, "image/x-icon", b"\x00\x00\x01\x00icon"))
        self.assertEqual(self.api("GET", "/favicon.ico", host="evil.example:%d" % self.port)[0], 403)
        self.assertEqual(self.request("POST", "/favicon.ico", token=False)[0], 404)

    def test_img_traversal_and_unknown_ids_refused(self):
        view = self.create_project()
        pid = view["id"]
        t = f"?t={self.app.token}"
        for path in (f"/img/thumb/{pid}/../../index.json", f"/img/thumb/{pid}/..%2f..%2findex.json",
                     f"/img/thumb/..%2f{pid}/p0123456789a", f"/img/full/{pid}/p0123456789a",
                     f"/img/thumb/{pid}/p0123456789a.jpg", f"/img/thumb/{pid}/%70{'0' * 11}",
                     f"/img/other/{pid}/p0123456789a", f"/img/thumb/{pid}", "/img/thumb/../../etc/passwd",
                     f"/img/thumb/0123456789ab/{view['unplaced'][0] if view['unplaced'] else 'p0123456789a'}"):
            with self.subTest(path=path):
                self.assertEqual(self.request("GET", path + t, token=False)[0], 404)

    def test_body_limits_and_bad_json(self):
        # Refused from the declared length alone: the server never reads the oversized body.
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.putrequest("POST", "/api/settings", skip_host=True)
            conn.putheader("Host", f"127.0.0.1:{self.port}")
            conn.putheader("X-Albumist-Token", self.app.token)
            conn.putheader("Content-Length", str(server.MAX_BODY + 1))
            conn.endheaders()
            resp = conn.getresponse()
            self.assertEqual((resp.status, json.loads(resp.read())["error"]), (413, "body_too_large"))
            self.assertEqual(resp.getheader("Connection"), "close")
        finally:
            conn.close()
        status, out = self.api("POST", "/api/settings", raw=b"{nope")
        self.assertEqual((status, out["error"]), (400, "bad_json"))
        status, out = self.api("POST", "/api/settings", raw=b"[1, 2]")
        self.assertEqual((status, out["error"]), (400, "bad_json"))

    def test_unknown_routes_and_methods(self):
        self.assertEqual(self.api("GET", "/api/nope")[0], 404)
        self.assertEqual(self.api("GET", "/api/projects")[0], 405)
        self.assertEqual(self.api("PUT", "/api/state", {})[0], 405)


class ApiTest(ServerTestBase):
    def test_state_formats_and_settings(self):
        status, state = self.api("GET", "/api/state")
        self.assertEqual(status, 200)
        self.assertEqual((state["version"], state["lang"], state["projects"], state["pick_folder"]),
                         (__version__, "ro", [], False))
        status, formats = self.api("GET", "/api/formats")
        self.assertIn(PRESET, [f["id"] for f in formats["presets"]])
        self.assertEqual(formats["capacities"], [50, 100, 200, 300, 500])
        for key in ("standard_sizes", "templates", "size_groups", "preset_group_list", "preset_groups"):
            self.assertTrue(formats[key], key)
        self.assertIn("print-10x15", [s["id"] for s in formats["standard_sizes"]])
        # every preset sits in exactly one picker group, and every group is described (id, kind, name)
        groups = {g["id"]: g for g in formats["preset_group_list"]}
        self.assertEqual(set(formats["preset_groups"]), {f["id"] for f in formats["presets"]})
        for f in formats["presets"]:
            self.assertEqual(groups[formats["preset_groups"][f["id"]]]["kind"], f["kind"])
        self.assertEqual(self.api("POST", "/api/settings", {"lang": "en"}), (200, {"lang": "en"}))
        self.assertEqual(self.api("GET", "/api/state")[1]["lang"], "en")
        status, out = self.api("POST", "/api/settings", {"lang": "fr"})
        self.assertEqual((status, out["error"]), (400, "bad_lang"))

    def test_format_preview_errors(self):
        cases = [({"preset": "nope"}, "unknown_preset"), ({"preset": PRESET, "capacity": -5}, "bad_format"),
                 ({"preset": PRESET, "capacity": True}, "bad_format"), ({}, "bad_format"),
                 ({"custom": {"kind": "pockets", "bogus": 1}}, "bad_format"),
                 ({"custom": {"kind": "pockets", "page_w": "200"}}, "bad_format"),
                 ({"custom": {"kind": "pockets"}}, "bad_format")]
        for body, key in cases:
            with self.subTest(body=body):
                status, out = self.api("POST", "/api/formats/preview", body)
                self.assertEqual((status, out["error"]), (400, key), out)
                self.assertIn("detail", out)

    def test_standard_format_preview(self):
        status, out = self.api("POST", "/api/formats/preview", {"standard": {
            "kind": "pockets", "size_id": "print-10x15", "template": "1", "capacity": 50}})
        self.assertEqual(status, 200, out)
        fmt = out["format"]
        self.assertEqual((fmt["kind"], fmt["standard"]["size_id"]), ("pockets", "print-10x15"))
        status, out = self.api("POST", "/api/formats/preview", {"standard": {
            "kind": "screen", "size_id": "screen-fullhd", "template": "1", "orientation": None, "margin": None}})
        self.assertEqual((status, out["format"]["unit"], out["format"]["kind"]), (200, "px", "screen"), out)
        cases = [({"kind": "pockets", "template": "1"}, "size_id"),
                 ({"kind": "pockets", "size_id": "print-10x15", "template": "1", "evil": 1}, "evil"),
                 ({"kind": "pockets", "size_id": "print-10x15", "template": "1", "capacity": "50"}, "capacity"),
                 ({"kind": "pockets", "size_id": "print-10x15", "template": "1", "dpi": True}, "dpi"),
                 ({"kind": "pockets", "size_id": "nope", "template": "1"}, "size_id"),
                 ("x", "standard")]
        for spec, field in cases:
            with self.subTest(spec=spec):
                status, out = self.api("POST", "/api/formats/preview", {"standard": spec})
                self.assertEqual((status, out["error"], out["field"]), (400, "bad_format", field), out)
        status, out = self.api("POST", "/api/projects", {"name": "Std", "library": self.library_dir, "format": fmt})
        self.assertEqual(status, 200, out)
        view = self.wait(f"/api/projects/{out['id']}")
        self.assertEqual(view["format"]["standard"], fmt["standard"])  # kept: the format dialog pre-fills from it

    def test_create_validation_errors(self):
        fmt = self.preset_format()
        cases = [({"name": "", "library": self.library_dir, "format": fmt}, "bad_name"),
                 ({"name": "A", "library": os.path.join(self.root, "missing"), "format": fmt}, "library_not_found"),
                 ({"name": "A", "library": "relative/path", "format": fmt}, "library_invalid"),
                 ({"name": "A", "library": self.root, "format": fmt}, "library_overlaps_app_data"),
                 ({"name": "A", "library": self.library_dir, "format": dict(fmt, sides=0)}, "bad_format"),
                 ({"name": "A", "library": self.library_dir, "format": dict(fmt, evil=1)}, "bad_format"),
                 ({"name": "A", "library": self.library_dir, "format": "x"}, "bad_format")]
        for body, key in cases:
            with self.subTest(key=key):
                status, out = self.api("POST", "/api/projects", body)
                self.assertEqual((status, out["error"]), (400, key), out)
        self.assertEqual(self.api("GET", "/api/state")[1]["projects"], [])

    def test_create_scan_arrange_photos_and_images(self):
        view = self.create_project()
        pid = view["id"]
        self.assertEqual(view["version"] >= 2, True)  # the first scan arranged the album
        placed = [x for pg in view["pages"] for c in pg["slots"] if c for x in c["photos"]]
        self.assertEqual(len(placed) + len(view["unplaced"]), len(SPECS))
        self.assertGreater(len(placed), 0)
        for key in ("stats", "scan", "can_undo", "can_redo", "export_default", "library", "format"):
            self.assertIn(key, view)
        self.assertEqual((view["can_undo"], view["can_redo"]), (False, False))
        status, out = self.api("GET", f"/api/projects/{pid}/photos")
        self.assertEqual(len(out["photos"]), len(SPECS))
        self.assertEqual({p["rel"] for p in out["photos"]}, {s[0] for s in SPECS})
        for p in out["photos"]:
            self.assertTrue(set(p) <= set(server.PHOTO_FIELDS))
            self.assertFalse(os.path.isabs(p["rel"]))
        photo = placed[0]
        for kind in ("thumb", "full"):
            status, resp, data = self.request("GET", f"/img/{kind}/{pid}/{photo}?t={self.app.token}", token=False)
            self.assertEqual((status, resp.getheader("Content-Type")), (200, "image/jpeg"), kind)
            self.assertEqual(data[:2], b"\xff\xd8")
        self.assertTrue(os.path.isfile(self.app.store.thumb_path(pid, photo)))
        status, state = self.api("GET", "/api/state")
        card = state["projects"][0]
        self.assertEqual((card["id"], card["name"], card["photos"], card["cover"]), (pid, "Summer", len(SPECS), photo))
        self.assertTrue(card["format_name"])

    def test_ops_versions_undo_redo(self):
        view = self.create_project()
        pid, v = view["id"], view["version"]
        cells = self.placed(view)
        self.assertGreaterEqual(len(cells), 2)
        (p1, s1), (p2, s2) = cells[0], cells[1]
        a, b = view["pages"][p1]["slots"][s1]["photos"], view["pages"][p2]["slots"][s2]["photos"]
        swap = {"op": "swap", "a": {"page": p1, "slot": s1}, "b": {"page": p2, "slot": s2}}
        status, after = self.api("POST", f"/api/projects/{pid}/op", dict(swap, version=v))
        self.assertEqual(status, 200, after)
        self.assertEqual((after["version"], after["can_undo"]), (v + 1, True))
        self.assertEqual(after["pages"][p1]["slots"][s1]["photos"], b)
        # stale version -> 409 with the current version; missing version -> 400
        status, out = self.api("POST", f"/api/projects/{pid}/op", dict(swap, version=v))
        self.assertEqual((status, out["error"], out["version"]), (409, "stale_version", v + 1))
        status, out = self.api("POST", f"/api/projects/{pid}/op", swap)
        self.assertEqual((status, out["error"]), (400, "version_required"))
        status, out = self.api("POST", f"/api/projects/{pid}/op", {"op": "explode", "version": v + 1})
        self.assertEqual((status, out["error"]), (400, "unknown_op"))
        status, out = self.api("POST", f"/api/projects/{pid}/op",
                               {"op": "swap", "a": {"page": 999, "slot": 0}, "b": {"page": 0, "slot": 0},
                                "version": v + 1})
        self.assertEqual(status, 400, out)
        self.assertNotEqual(out["error"], "internal")
        # rotate, then undo twice and redo once
        status, rot = self.api("POST", f"/api/projects/{pid}/op",
                               {"op": "set_cell", "at": {"page": p1, "slot": s1}, "rot": 90, "version": v + 1})
        self.assertEqual((status, rot["pages"][p1]["slots"][s1]["rot"]), (200, 90), rot)
        status, u1 = self.api("POST", f"/api/projects/{pid}/undo", {"version": v + 2})
        self.assertEqual((status, u1["pages"][p1]["slots"][s1]["rot"], u1["can_redo"]), (200, 0, True))
        status, u2 = self.api("POST", f"/api/projects/{pid}/undo", {"version": u1["version"]})
        self.assertEqual(u2["pages"][p1]["slots"][s1]["photos"], a)
        self.assertFalse(u2["can_undo"])
        status, out = self.api("POST", f"/api/projects/{pid}/undo", {"version": u2["version"]})
        self.assertEqual((status, out["error"]), (400, "nothing_to_undo"))
        status, r1 = self.api("POST", f"/api/projects/{pid}/redo", {"version": u2["version"]})
        self.assertEqual(r1["pages"][p1]["slots"][s1]["photos"], b)
        status, out = self.api("POST", f"/api/projects/{pid}/redo", {"version": u2["version"]})
        self.assertEqual(status, 409)

    def test_exclude_include_unplace_arrange_rename_format(self):
        view = self.create_project()
        pid, v = view["id"], view["version"]
        (p, s) = self.placed(view)[0]
        photo = view["pages"][p]["slots"][s]["photos"][0]
        status, out = self.api("POST", f"/api/projects/{pid}/op", {"op": "exclude", "photos": [photo], "version": v})
        self.assertEqual((status, out["excluded"]), (200, [photo]), out)
        status, out = self.api("POST", f"/api/projects/{pid}/op",
                               {"op": "include", "photos": [photo], "version": out["version"]})
        self.assertIn(photo, out["unplaced"])
        status, out = self.api("POST", f"/api/projects/{pid}/arrange", {"version": out["version"]})
        self.assertEqual(status, 200, out)
        self.assertNotIn(photo, out["unplaced"])
        status, out = self.api("POST", f"/api/projects/{pid}/rename", {"name": "  New\tname ", "version": out["version"]})
        self.assertEqual((status, out["name"]), (200, "New name"))
        status, err = self.api("POST", f"/api/projects/{pid}/rename", {"name": " ", "version": out["version"]})
        self.assertEqual((status, err["error"]), (400, "bad_name"))
        bigger = self.preset_format(100)
        status, out2 = self.api("POST", f"/api/projects/{pid}/format",
                                {"format": bigger, "rearrange": False, "version": out["version"]})
        self.assertEqual((status, len(out2["pages"])), (200, bigger["sides"]), out2)
        self.assertEqual(self.placed(out2)[: len(self.placed(out))], self.placed(out))
        # a capacity change without rearrange keeps every page exactly as it was (photos, pos, rot)
        self.assertEqual(out2["pages"][: len(out["pages"])], out["pages"])
        status, out3 = self.api("POST", f"/api/projects/{pid}/format",
                                {"format": self.preset_format(50), "rearrange": True, "version": out2["version"]})
        self.assertEqual(status, 200, out3)
        status, err = self.api("POST", f"/api/projects/{pid}/format",
                               {"format": dict(bigger, dpi=5), "version": out3["version"]})
        self.assertEqual((status, err["error"]), (400, "bad_format"))

    def test_unknown_project_is_404(self):
        for method, path, body in [("GET", "/api/projects/0123456789ab", None),
                                   ("GET", "/api/projects/..", None),
                                   ("GET", "/api/projects/0123456789ab/photos", None),
                                   ("POST", "/api/projects/0123456789ab/op", {"op": "compact", "version": 1}),
                                   ("POST", "/api/projects/0123456789ab/undo", {"version": 1}),
                                   ("POST", "/api/projects/0123456789ab/export", {"dest": None}),
                                   ("GET", "/api/projects/0123456789ab/export", None),
                                   ("POST", "/api/projects/0123456789ab/rescan", {}),
                                   ("DELETE", "/api/projects/0123456789ab", None),
                                   ("POST", "/api/reveal", {"project": "0123456789ab", "what": "library"})]:
            with self.subTest(method=method, path=path):
                status, out = self.api(method, path, body)
                self.assertEqual((status, out["error"]), (404, "project_not_found"))

    def test_export_destination_rules_and_run(self):
        view = self.create_project()
        pid = view["id"]
        for dest, key in [(self.library_dir, "export_dest_in_library"),
                          (os.path.join(self.library_dir, "Winter", "out"), "export_dest_in_library"),
                          (os.path.join(self.library_dir, "..", "Photos", "x"), "export_dest_in_library"),
                          ("relative/out", "export_dest_invalid")]:
            with self.subTest(dest=dest):
                status, out = self.api("POST", f"/api/projects/{pid}/export", {"dest": dest})
                self.assertEqual((status, out["error"]), (400, key))
        self.assertEqual(self.api("GET", f"/api/projects/{pid}/export")[1]["state"], "idle")
        dest = os.path.join(self.root, "Exports", "Summer")
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/export", {"dest": dest}), (200, {"started": True}))
        result = self.wait(f"/api/projects/{pid}/export", key=None)
        self.assertEqual(result["state"], "done", result)
        self.assertGreater(result["result"]["files"], 0)
        self.assertTrue(os.path.isdir(result["result"]["dir"]))
        self.assertEqual(self.api("GET", f"/api/projects/{pid}")[1]["export_dir"], dest)
        self.assertEqual(self.api("POST", "/api/reveal", {"project": pid, "what": "export"}), (200, {"opened": True}))
        self.assertEqual(self.api("POST", "/api/reveal", {"project": pid, "what": "library"}), (200, {"opened": True}))
        self.assertEqual(self.opened, [result["result"]["dir"], self.library_dir])
        status, out = self.api("POST", "/api/reveal", {"project": pid, "what": "/etc"})
        self.assertEqual((status, out["error"]), (400, "bad_args"))

    def test_rescan_adds_new_photos_and_drops_missing(self):
        view = self.create_project()
        pid = view["id"]
        extra = os.path.join(self.library_dir, "Winter", "IMG_20231225_120000.jpg")
        Image.new("RGB", (90, 60), (1, 2, 3)).save(extra)
        self.before = listing(self.library_dir)  # the test itself changed the library
        self.assertEqual(self.api("POST", f"/api/projects/{pid}/rescan", {}), (200, {"started": True}))
        after = self.wait(f"/api/projects/{pid}")
        self.assertEqual(after["scan"]["state"], "done", after["scan"])
        self.assertEqual(after["scan"]["result"]["new"], 1)
        self.assertEqual(len(after["unplaced"]), len(view["unplaced"]) + 1)
        os.unlink(extra)
        self.before = listing(self.library_dir)
        self.api("POST", f"/api/projects/{pid}/rescan", {})
        again = self.wait(f"/api/projects/{pid}")
        self.assertEqual(again["scan"]["result"]["removed"], 1)
        self.assertEqual(again["unplaced"], view["unplaced"])

    def test_one_job_at_a_time(self):
        view = self.create_project()
        pid = view["id"]
        release = threading.Event()
        real_scan = LIB.scan_libraries

        class Blocking:
            def __getattr__(self, name):
                return getattr(LIB, name)

            @staticmethod
            def scan_libraries(libs, known=None, progress=lambda d, t: None, skip_missing=False):
                release.wait(10)
                return real_scan(libs, known, progress, skip_missing)
        self.app.library = Blocking()
        try:
            self.assertEqual(self.api("POST", f"/api/projects/{pid}/rescan", {})[0], 200)
            status, out = self.api("POST", f"/api/projects/{pid}/rescan", {})
            self.assertEqual((status, out["error"]), (409, "job_running"))
            status, out = self.api("POST", f"/api/projects/{pid}/export", {"dest": os.path.join(self.root, "E")})
            self.assertEqual((status, out["error"]), (409, "job_running"))
            status, out = self.api("DELETE", f"/api/projects/{pid}")
            self.assertEqual((status, out["error"]), (409, "job_running"))
            self.assertEqual(self.api("GET", f"/api/projects/{pid}")[1]["scan"]["state"], "running")
        finally:
            release.set()
        self.assertEqual(self.wait(f"/api/projects/{pid}")["scan"]["state"], "done")

    def test_delete_removes_app_data_only(self):
        view = self.create_project()
        pid = view["id"]
        folder = self.app.store.project_dir(pid)
        self.assertTrue(os.path.isdir(folder))
        self.assertEqual(self.api("DELETE", f"/api/projects/{pid}"), (200, {"deleted": True}))
        self.assertFalse(os.path.exists(folder))
        self.assertEqual(self.api("GET", f"/api/projects/{pid}")[0], 404)
        self.assertEqual(self.api("GET", "/api/state")[1]["projects"], [])

    def test_scan_error_is_reported(self):
        status, out = self.api("POST", "/api/projects",
                               {"name": "Gone", "library": self.library_dir, "format": self.preset_format()})
        pid = out["id"]
        self.wait(f"/api/projects/{pid}")
        moved = self.library_dir + "-moved"
        shutil.move(self.library_dir, moved)
        try:
            with self.assertLogs("albumist.server", "WARNING"):
                self.api("POST", f"/api/projects/{pid}/rescan", {})
                view = self.wait(f"/api/projects/{pid}")
            self.assertEqual((view["scan"]["state"], view["scan"]["error"]), ("error", "library_unreadable"))
        finally:
            shutil.move(moved, self.library_dir)


def camera_jpeg(path, k, make, model, taken):
    """A synthetic camera photo: distinct content, EXIF Make/Model/DateTimeOriginal."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img = Image.new("RGB", (90, 60), (25 * k % 255, 200 - 7 * k, 90))
    draw = ImageDraw.Draw(img)
    for j in range(4):
        x, y = (9 * k + 13 * j) % 90, (7 * k + 5 * j) % 60
        draw.rectangle([x, y, x + 90 // (j + 2), y + 60 // (j + 3)], fill=(255 - 50 * j, 17 * k % 255, 60 * j))
    exif = Image.Exif()
    exif[0x010F], exif[0x0110] = make, model
    exif.get_ifd(0x8769)[0x9003] = taken
    img.save(path, "JPEG", exif=exif)


class DatesApiTest(ServerTestBase):
    """SPEC §12.6: the dates panel, preview and the eight actions, through HTTP."""
    FUJI, CANON = "FUJIFILM FinePix S2980", "Canon PowerShot A480"
    RUCAR, NEPTUN = "2010 Munte Rucar", "2015 - 07 - Neptun"

    def setUp(self):
        super().setUp()
        from datetime import datetime, timedelta
        for k in range(6):  # a reset Fuji clock, and a Canon one year off
            t = datetime(2010, 1, 1, 0, 3, 12) + timedelta(hours=9 * k)
            camera_jpeg(os.path.join(self.library_dir, self.RUCAR, f"DSCF{k + 1:04d}.JPG"), k, "FUJIFILM",
                        "FinePix S2980", t.strftime("%Y:%m:%d %H:%M:%S"))
            t = datetime(2014, 7, 12, 10, 0, 0) + timedelta(hours=5 * k)
            camera_jpeg(os.path.join(self.library_dir, self.NEPTUN, f"IMG_{k + 1:04d}.JPG"), k + 10, "Canon",
                        "Canon PowerShot A480", t.strftime("%Y:%m:%d %H:%M:%S"))
        self.before = listing(self.library_dir)
        view = self.create_project()
        self.pid, self.v = view["id"], view["version"]
        self.assertEqual(len(self.placed(view)), len(SPECS) + 12)

    def post(self, body, version=None, preview=False):
        if preview:
            return self.api("POST", f"/api/projects/{self.pid}/dates/preview", body)
        return self.api("POST", f"/api/projects/{self.pid}/dates", dict(body, version=version or self.v))

    def by_name(self):
        return {p["name"]: p for p in self.api("GET", f"/api/projects/{self.pid}/photos")[1]["photos"]}

    def ids(self, folder):
        return [p["id"] for p in self.by_name().values() if p["folder"] == folder]

    def order(self, view):
        return [i for pg in view["pages"] for c in pg["slots"] if c for i in c["photos"]]

    def test_panel_model_and_view_summary(self):
        status, model = self.api("GET", f"/api/projects/{self.pid}/dates")
        self.assertEqual(status, 200, model)
        self.assertFalse(model["needs_rescan"])
        self.assertEqual(model["summary"], {"wrong": 2, "undated": 1, "check": 0, "fixed": 0, "flagged_photos": 13})
        rucar = next(f for f in model["folders"] if f["folder"] == self.RUCAR)
        self.assertEqual((rucar["name"], rucar["status"], rucar["hint"]["precision"]),
                         (f"Photos › {self.RUCAR}", "wrong", "year"))
        g = rucar["groups"][0]
        self.assertEqual((g["camera"], g["signals"], g["proposal"], g["ask"]), (self.FUJI, ["reset"], None, "month"))
        view = self.api("GET", f"/api/projects/{self.pid}")[1]
        self.assertEqual(view["dates"], model["summary"])
        self.assertEqual(self.api("GET", "/api/projects/0123456789ab/dates")[0], 404)

    def test_accept_preview_matches_write_and_photos_follow(self):
        items = [{"lib": "", "folder": self.NEPTUN, "camera": self.CANON},
                 {"lib": "", "folder": self.RUCAR, "camera": self.FUJI}]
        status, preview = self.post({"action": "accept", "items": items, "move": True}, preview=True)
        self.assertEqual(status, 200, preview)
        self.assertEqual(preview, {"changed": 6, "placed_changed": 6, "prec": "day", "shift_days": 365,
                                   "from": {"first": "2014-07-12T10:00:00", "last": "2014-07-13T11:00:00"},
                                   "to": {"first": "2015-07-12T10:00:00", "last": "2015-07-13T11:00:00"}})
        view = self.api("GET", f"/api/projects/{self.pid}")[1]
        self.assertEqual((view["version"], "date_fixes" in view), (self.v, False))  # the preview wrote nothing
        status, out = self.post({"action": "accept", "items": items, "move": False})
        self.assertEqual(status, 200, out)
        self.assertEqual(out["dates_result"], {"changed": 6, "placed_changed": 6, "moved": 0, "holes": 0,
                                               "skipped": 1})
        self.assertEqual(out["date_fixes"]["rules"], [{"lib": "", "folder": self.NEPTUN, "camera": self.CANON,
                                                       "kind": "shift", "seconds": 365 * 86400, "anchor": None}])
        self.assertEqual((out["can_undo"], out["dates"]["wrong"], out["dates"]["fixed"]), (True, 1, 1))
        self.assertEqual({(p["name"][:4], p["group"]) for p in self.by_name().values() if p["folder"] == self.NEPTUN},
                         {("IMG_", self.CANON)})
        self.assertEqual(self.by_name()["tree.png"]["group"], "~TREE")  # no camera: the file name's letters
        img = self.by_name()["IMG_0001.JPG"]  # the overlay shows at once
        self.assertEqual((img["taken"], img["date_source"], img["date_prec"], img["taken_orig"], img["source_orig"],
                          img["taken_raw"], img["camera"]),
                         ("2015-07-12T10:00:00", "user_shift", "day", "2014-07-12T10:00:00", "exif",
                          "2014-07-12T10:00:00", self.CANON))
        status, again = self.post({"action": "accept", "items": items, "move": False}, out["version"])
        self.assertEqual(again["dates_result"]["skipped"], 2)  # nothing stacks
        self.assertEqual(self.by_name()["IMG_0001.JPG"]["taken"], "2015-07-12T10:00:00")

    def test_rule_replaces_rule_and_clears_covered_overrides(self):
        fuji = sorted(self.ids(self.RUCAR))
        names = self.by_name()
        first = next(p["id"] for p in names.values() if p["name"] == "DSCF0001.JPG")
        status, out = self.post({"action": "set_photos", "photos": fuji[:2], "date": "2010-07-20", "time": None})
        self.assertEqual((status, out["dates_result"]["changed"]), (200, 2), out)
        self.assertEqual(sorted(out["date_fixes"]["photos"]), fuji[:2])
        rule = {"lib": "", "folder": self.RUCAR, "camera": self.FUJI, "kind": "set", "date": "2010-07", "only": "all"}
        status, out = self.post({"action": "set_rule", "rule": rule}, out["version"])
        self.assertEqual((status, out["dates_result"]["changed"]), (200, 6), out)
        self.assertEqual((out["date_fixes"]["rules"], "photos" in out["date_fixes"]), ([rule], False))
        p = self.by_name()["DSCF0002.JPG"]
        self.assertEqual((p["taken"], p["date_prec"], p["date_source"]), ("2010-07-15T12:00:01", "month",
                                                                          "user_folder"))
        status, out = self.post({"action": "shift_rule", "lib": "", "folder": self.RUCAR, "camera": self.FUJI,
                                 "anchor": first, "date": "2010-07-14", "time": None}, out["version"])
        self.assertEqual(status, 200, out)
        self.assertEqual([(r["kind"], r["seconds"], r["anchor"]["photo"]) for r in out["date_fixes"]["rules"]],
                         [("shift", 194 * 86400, first)])
        self.assertEqual(self.by_name()["DSCF0001.JPG"]["taken"], "2010-07-14T00:03:12")
        status, out = self.post({"action": "clear_folder", "lib": "", "folder": self.RUCAR}, out["version"])
        self.assertEqual((status, "date_fixes" in out, out["dates_result"]["changed"]), (200, False, 6))
        self.assertEqual(self.by_name()["DSCF0001.JPG"]["taken"], "2010-01-01T00:03:12")

    def test_move_false_keeps_pages_and_unplaced_is_resorted(self):
        view = self.api("GET", f"/api/projects/{self.pid}")[1]
        rule = {"lib": "", "folder": self.RUCAR, "camera": self.FUJI, "kind": "set", "date": "2024-01", "only": "all"}
        status, out = self.post({"action": "set_rule", "rule": rule, "move": False})
        self.assertEqual(out["dates_result"], {"changed": 6, "placed_changed": 6, "moved": 0, "holes": 0,
                                               "skipped": 0})
        self.assertEqual(out["pages"], view["pages"])

    def test_move_true_moves_only_the_corrected_photos(self):
        before = self.order(self.api("GET", f"/api/projects/{self.pid}")[1])
        fuji = set(self.ids(self.RUCAR))
        self.assertEqual(set(before[:6]), fuji)  # 2010: the first photos of the album
        rule = {"lib": "", "folder": self.RUCAR, "camera": None, "kind": "set", "date": "2024-01", "only": "all"}
        status, preview = self.post({"action": "set_rule", "rule": rule}, preview=True)
        self.assertEqual((preview["changed"], preview["prec"], preview["shift_days"]), (6, "month", None))
        status, out = self.post({"action": "set_rule", "rule": rule, "move": True})
        self.assertEqual(status, 200, out)
        self.assertEqual(out["dates_result"], {"changed": 6, "placed_changed": 6, "moved": 6, "holes": 6,
                                               "skipped": 0})
        flat = [c for pg in out["pages"] for c in pg["slots"]]
        self.assertEqual(flat[:6], [None] * 6)  # the slots they left stay empty: nothing else re-flowed
        after = self.order(out)
        names = {p["id"]: p for p in self.by_name().values()}
        self.assertEqual([i for i in after if i not in fuji], [i for i in before if i not in fuji])
        snow = after.index(next(i for i in after if names[i]["name"] == "snow.jpg"))
        self.assertEqual(set(after[snow + 1:snow + 7]), fuji)  # after 24 Dec 2023, before March 2024
        status, undone = self.api("POST", f"/api/projects/{self.pid}/undo", {"version": out["version"]})
        self.assertEqual((self.order(undone), "date_fixes" in undone), (before, False))  # one step back

    def test_validation_errors_write_nothing(self):
        fuji = self.ids(self.RUCAR)
        tree = self.by_name()["tree.png"]["id"]
        rule = {"lib": "", "folder": self.RUCAR, "camera": self.FUJI, "kind": "set", "date": "2010-07", "only": "all"}
        cases = [
            ({"action": "set_rule", "rule": dict(rule, date="2015-02-30")}, 400, "bad_date"),
            ({"action": "set_rule", "rule": dict(rule, date="1985")}, 400, "date_out_of_range"),
            ({"action": "set_rule", "rule": dict(rule, camera="Nikon D3")}, 400, "bad_args"),
            ({"action": "set_rule", "rule": dict(rule, folder="Elsewhere")}, 404, "folder_not_found"),
            ({"action": "set_rule", "rule": dict(rule, extra=1)}, 400, "bad_args"),
            ({"action": "set_rule", "rule": rule, "surprise": True}, 400, "bad_args"),
            ({"action": "set_rule", "rule": rule, "move": "yes"}, 400, "bad_args"),
            ({"action": "set_photos", "photos": ["p" + "f" * 11], "date": "2012"}, 404, "photo_not_found"),
            ({"action": "set_photos", "photos": ["p" + "0" * 11] * 20001, "date": "2012"}, 400, "too_many"),
            ({"action": "shift_rule", "lib": "", "folder": "Winter", "camera": None, "anchor": tree,
              "date": "2012-01-01"}, 400, "no_camera_time"),
            ({"action": "shift_photos", "photos": fuji, "anchor": fuji[-1], "date": "1990-01-01"}, 400,
             "date_out_of_range"),  # the latest photo to 1 Jan 1990 puts the earlier ones in 1989
            ({"action": "explode"}, 400, "bad_args"),
        ]
        for body, status_expected, key in cases:
            with self.subTest(body=str(body)[:90]):
                status, out = self.post(body)
                self.assertEqual((status, out["error"]), (status_expected, key), out)
                status, out = self.post(body, preview=True)
                self.assertEqual((status, out["error"]), (status_expected, key), out)
        status, out = self.api("POST", f"/api/projects/{self.pid}/dates", {"action": "set_rule", "rule": rule})
        self.assertEqual((status, out["error"]), (400, "version_required"))
        status, out = self.post({"action": "set_rule", "rule": rule}, version=self.v + 5)
        self.assertEqual((status, out["error"], out["version"]), (409, "stale_version", self.v))
        view = self.api("GET", f"/api/projects/{self.pid}")[1]
        self.assertEqual((view["version"], "date_fixes" in view, view["can_undo"]), (self.v, False, False))


class ScanProgressTest(ServerTestBase):
    """scan.done/total restart with each phase (index, thumbs, arrange): the UI shows "done of total" per phase."""

    def run_recorded_scan(self, pid):
        job, seen = server.Job("scan"), []
        snap = lambda: seen.append({k: job.status()[k] for k in ("phase", "done", "total")})  # noqa: E731

        class Recorder:
            def __getattr__(self, name):
                return getattr(LIB, name)

            def scan_libraries(self, libs, known=None, progress=lambda d, t: None, skip_missing=False):
                return LIB.scan_libraries(libs, known, lambda d, t: (progress(d, t), snap()), skip_missing)

            def make_thumb(self, root, photo, dest, size=480):
                snap()
                return LIB.make_thumb(root, photo, dest, size)

        self.app.library = Recorder()
        result = self.app.run_scan(job, pid, False)
        snap()
        return result, seen

    def test_counters_restart_per_phase(self):
        view = self.create_project()
        n = result_photos = len(self.api("GET", f"/api/projects/{view['id']}/photos")[1]["photos"])
        for thumbs in ("missing", "present"):
            with self.subTest(thumbs=thumbs):
                if thumbs == "missing":
                    shutil.rmtree(os.path.join(self.data, "projects", view["id"], "thumbs"))
                result, seen = self.run_recorded_scan(view["id"])
                self.assertEqual(result["photos"], result_photos)
                index = [s for s in seen if s["phase"] == "index"]
                self.assertEqual(index[-1], {"phase": "index", "done": n, "total": n})
                self.assertTrue(all(s["total"] == n and 0 <= s["done"] <= n for s in index), index)
                thumbs_seen = [s for s in seen if s["phase"] == "thumbs"]
                if thumbs == "missing":  # every thumbnail is made, counted from 0 of n
                    self.assertEqual([s["done"] for s in thumbs_seen][:1], [0])
                    self.assertTrue(all(s["total"] == n for s in thumbs_seen), thumbs_seen)
                else:
                    self.assertEqual(thumbs_seen, [])  # nothing to make: no thumbnail call at all
                self.assertEqual(seen[-1]["phase"], "arrange")

    def test_a_view_never_shows_a_finished_scan_with_the_album_from_before_it(self):
        # The new-album wizard stops polling at the first view whose scan is "done" and shows that album. A scan that
        # ends while a view is being built must not pair "done" with the album read before the scan arranged it: on
        # Windows CI (v0.5.0) a two-folder album came out of the wizard with no photo placed.
        pid = self.app.store.create("Race", self.library_dir, self.preset_format())["id"]
        job = server.Job("scan")
        with self.app._jobs_lock:
            self.app._jobs[(pid, "scan")] = job
        real_photos, ended = self.app.photos, []

        def photos_while_the_scan_ends(p, project=None):  # view() reads the photos after the album
            if not ended:
                ended.append(True)
                job.result = self.app.run_scan(job, pid, False)
                job.state = "done"
            return real_photos(p, project)

        with mock.patch.object(self.app, "photos", side_effect=photos_while_the_scan_ends):
            view = self.app.view(pid)
        self.assertTrue(ended)
        in_album = sum(lib["in_album"] for lib in view["libraries"])
        self.assertFalse(view["scan"]["state"] == "done" and in_album == 0, (view["scan"], view["libraries"]))
        after = self.app.view(pid)
        self.assertEqual((after["scan"]["state"], [lib["in_album"] for lib in after["libraries"]]), ("done", [5]))

    def test_job_status_is_consistent_while_the_phase_changes(self):
        job = server.Job("scan")
        job.progress("thumbs", 0, 7)
        self.assertEqual({k: job.status()[k] for k in ("phase", "done", "total")},
                         {"phase": "thumbs", "done": 0, "total": 7})


class PickFolderTest(ServerTestBase):
    def test_without_dialog_support(self):
        self.assertEqual(self.api("POST", "/api/pick-folder"), (200, {"unsupported": True}))
        self.assertEqual(self.api("POST", "/api/pick-export-folder"), (200, {"unsupported": True}))

    def test_dialog_results(self):
        calls = []
        answers = [self.library_dir, None, server.PickerUnavailable(), RuntimeError("boom")]

        def picker(purpose, initial=None):
            calls.append(purpose)
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        self.app.pick_folder = picker
        self.assertTrue(self.api("GET", "/api/state")[1]["pick_folder"])
        self.assertEqual(self.api("POST", "/api/pick-folder"),
                         (200, {"path": self.library_dir, "count": len(SPECS)}))
        self.assertEqual(self.api("POST", "/api/pick-export-folder"), (200, {"cancelled": True}))
        self.assertEqual(self.api("POST", "/api/pick-folder"), (200, {"unsupported": True}))
        with self.assertLogs("albumist.server", "ERROR"):
            status, out = self.api("POST", "/api/pick-folder")
        self.assertEqual((status, out["error"]), (500, "dialog_failed"))
        self.assertEqual(calls, ["library", "export", "library", "library"])

    def test_one_dialog_at_a_time(self):
        gate, entered = threading.Event(), threading.Event()

        def picker(purpose, initial=None):
            entered.set()
            gate.wait(10)
            return None
        self.app.pick_folder = picker
        first = threading.Thread(target=self.api, args=("POST", "/api/pick-folder"))
        first.start()
        entered.wait(5)
        try:
            status, out = self.api("POST", "/api/pick-export-folder")
            self.assertEqual((status, out["error"]), (409, "dialog_open"))
        finally:
            gate.set()
            first.join()


class ShellTest(ServerTestBase):
    """albumist.__main__: the parts that run without a GUI."""

    def test_parse_args(self):
        from albumist import __main__ as shell
        args = shell.parse_args(["--browser", "--port", "8123", "--data", self.data])
        self.assertEqual((args.browser, args.port, args.data), (True, 8123, self.data))
        with self.assertRaises(SystemExit), open(os.devnull, "w") as null:
            import contextlib
            with contextlib.redirect_stderr(null):
                shell.parse_args(["--port", "70000"])

    def test_instance_lock_is_exclusive(self):
        from albumist.__main__ import InstanceLock
        path = os.path.join(self.data, "albumist.lock")
        first, second = InstanceLock(path), InstanceLock(path)
        self.assertTrue(first.acquire())
        try:
            self.assertFalse(second.acquire())
        finally:
            first.release()
        self.assertTrue(second.acquire())
        second.release()

    def test_webview_picker_adapter(self):
        from albumist.__main__ import WebviewFolderPicker

        class FakeWindow:
            def __init__(self, result):
                self.result, self.calls = result, []

            def create_file_dialog(self, dialog_type, directory=""):
                self.calls.append((dialog_type, directory))
                return self.result

        class FakeWebview:
            class FileDialog:
                FOLDER = 20
        for result, expected in [((self.library_dir,), self.library_dir), (None, None), ((), None),
                                 (self.library_dir, self.library_dir)]:
            window = FakeWindow(result)
            picker = WebviewFolderPicker(window, FakeWebview)
            self.assertEqual(picker("library", self.root), expected)
            self.assertEqual(window.calls, [(20, self.root)])

    def test_second_start_focuses_running_instance(self):
        from albumist import __main__ as shell
        focused = []
        self.app.focus = lambda: focused.append(True)
        shell.write_instance(self.data, self.port, self.app.token)
        self.assertEqual(shell.hand_off(self.data), 0)
        self.assertEqual(focused, [True])
        shell.remove_instance(self.data)
        self.assertFalse(os.path.exists(os.path.join(self.data, shell.INSTANCE_FILE)))


if __name__ == "__main__":
    unittest.main()
