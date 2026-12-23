"""Tests for albumist.cloud_google: the Google Photos Picker flow against a local stub HTTP server that plays
accounts/oauth2/photospicker/googleusercontent. No call leaves 127.0.0.1; all data is synthetic."""

import base64
import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import tempfile
import threading
import time
import unittest
import urllib.parse
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from albumist import cloud_google as G

CLIENT_ID = "1234567890-synthetic.apps.googleusercontent.com"
SECRET = "GOCSPX-synthetic-secret-000"
APP_PORT = 54321  # the Albumist server's port as it appears in redirect_uri; the tests call callback() directly
SESSION = "sess-0001"


def photo(i, **media):
    item = {"id": f"item-{i:04d}", "createTime": "2024-07-14T10:22:31Z", "type": "PHOTO",
            "mediaFile": {"mimeType": "image/jpeg", "filename": f"IMG_{i:04d}.jpg",
                          "mediaFileMetadata": {"width": 40, "height": 30}}}
    item["mediaFile"].update(media)
    return item


def video(i, status="READY"):
    return {"id": f"vid-{i:04d}", "createTime": "2023-01-02T03:04:05.123456789Z", "type": "VIDEO",
            "mediaFile": {"mimeType": "video/mp4", "filename": f"VID_{i:04d}.mp4",
                          "mediaFileMetadata": {"videoMetadata": {"fps": 30, "processingStatus": status}}}}


class Hit:
    def __init__(self, method, path, query, headers, body):
        self.method, self.path, self.query, self.headers, self.body = method, path, query, headers, body


class Stub:
    """Google's endpoints, enough of them to drive a whole pick."""

    def __init__(self):
        self.lock = threading.Lock()
        self.hits: list[Hit] = []
        self.code = "4/synthetic-code-" + secrets.token_hex(6)
        self.challenge = None          # set by the test from the auth URL
        self.redirect_uri = None
        self.verifiers: list[str] = []
        self.access: set[str] = set()
        self.refresh_tokens: set[str] = set()
        self.issued: list[str] = []
        self.give_refresh = True
        self.scope = G.SCOPE
        self.token_redirect = False
        self.picker_uri = None
        self.items: list[dict] = []
        self.serve: dict[str, dict] = {}   # item id -> {"ctype", "body", "status": [..], "redirect"}
        self.polls_until_set = 1
        self.polls = 0
        self.poll_interval = "0.01s"
        self.timeout_in = "30s"
        self.generation = 1
        self.media_served = 0
        self.refused_403 = 0
        self.after_media = None        # hook(n) run before the n-th successful media response is sent
        self.session_body = None
        self.deleted: list[str] = []
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _StubHandler)
        self.httpd.daemon_threads = True
        self.httpd.stub = self
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.endpoints = G.Endpoints(auth=f"{self.base}/auth", token=f"{self.base}/token", picker=f"{self.base}/v1",
                                     picker_hosts=("127.0.0.1",), media_hosts=("127.0.0.1",), https_only=False)
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01},
                                       daemon=True)
        self.thread.start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def hits_for(self, method, prefix):
        with self.lock:
            return [h for h in self.hits if h.method == method and h.path.startswith(prefix)]

    def _issue(self, refresh):
        token = "ya29.synthetic-" + secrets.token_hex(12)
        self.access.add(token)
        self.issued.append(token)
        out = {"access_token": token, "expires_in": 3599, "token_type": "Bearer", "scope": self.scope}
        if refresh:
            rt = "1//synthetic-refresh-" + secrets.token_hex(12)
            self.refresh_tokens.add(rt)
            self.issued.append(rt)
            out["refresh_token"] = rt
        return out

    # --- request handling ---

    def handle(self, h, method):
        split = urllib.parse.urlsplit(h.path)
        path, query = split.path, urllib.parse.parse_qs(split.query)
        n = int(h.headers.get("Content-Length") or 0)
        body = h.rfile.read(n) if n else b""
        with self.lock:
            self.hits.append(Hit(method, path, query, dict(h.headers), body))
        auth = h.headers.get("Authorization") or ""
        authed = auth.startswith("Bearer ") and auth[7:] in self.access

        if method == "POST" and path == "/token":
            return self._token(h, body)
        if path == "/token-elsewhere":
            return self._json(h, 200, {"access_token": "ya29.from-a-redirect-0000", "scope": G.SCOPE})
        if path.startswith("/v1/") and not authed:
            return self._json(h, 401, {"error": {"code": 401, "status": "UNAUTHENTICATED"}})
        if method == "POST" and path == "/v1/sessions":
            self.session_body = json.loads(body.decode())
            return self._json(h, 200, {"id": SESSION, "pickerUri": self.picker_uri or f"{self.base}/picker/{SESSION}",
                                       "pollingConfig": {"pollInterval": self.poll_interval,
                                                         "timeoutIn": self.timeout_in},
                                       "mediaItemsSet": False})
        if path == f"/v1/sessions/{SESSION}" and method == "GET":
            self.polls += 1
            return self._json(h, 200, {"id": SESSION, "mediaItemsSet": self.polls >= self.polls_until_set,
                                       "pollingConfig": {"pollInterval": self.poll_interval,
                                                         "timeoutIn": self.timeout_in}})
        if path == f"/v1/sessions/{SESSION}" and method == "DELETE":
            self.deleted.append(SESSION)
            return self._json(h, 200, {})
        if path == "/v1/mediaItems" and method == "GET":
            return self._list(h, query)
        m = re.match(r"^/media/g(\d+)/([A-Za-z0-9_-]+)=(d|dv)$", path)
        if m and method == "GET":
            return self._media(h, authed, int(m.group(1)), m.group(2))
        return self._json(h, 404, {"error": {"code": 404, "status": "NOT_FOUND"}})

    def _token(self, h, body):
        form = {k: v[0] for k, v in urllib.parse.parse_qs(body.decode()).items()}
        if self.token_redirect:
            return self._send(h, 302, b"", "text/plain", {"Location": f"{self.base}/token-elsewhere"})
        if form.get("client_id") != CLIENT_ID or form.get("client_secret") != SECRET:
            return self._json(h, 401, {"error": "invalid_client"})
        if form.get("grant_type") == "authorization_code":
            verifier = form.get("code_verifier", "")
            self.verifiers.append(verifier)
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
            if (form.get("code") != self.code or form.get("redirect_uri") != self.redirect_uri
                    or challenge != self.challenge):
                return self._json(h, 400, {"error": "invalid_grant"})
            return self._json(h, 200, self._issue(self.give_refresh))
        if form.get("grant_type") == "refresh_token" and form.get("refresh_token") in self.refresh_tokens:
            return self._json(h, 200, self._issue(False))
        return self._json(h, 400, {"error": "invalid_grant"})

    def _list(self, h, query):
        if query.get("sessionId") != [SESSION]:
            return self._json(h, 400, {"error": {"status": "INVALID_ARGUMENT"}})
        size = int(query["pageSize"][0])
        start = int((query.get("pageToken") or ["0"])[0])
        page = []
        for raw in self.items[start:start + size]:
            item = json.loads(json.dumps(raw))
            item["mediaFile"].setdefault("baseUrl", f"{self.base}/media/g{self.generation}/{item['id']}")
            page.append(item)
        out = {"mediaItems": page}
        if start + size < len(self.items):
            out["nextPageToken"] = str(start + size)
        return self._json(h, 200, out)

    def _media(self, h, authed, generation, item_id):
        if not authed:
            return self._send(h, 401, b"", "text/plain")
        spec = self.serve.get(item_id, {})
        if spec.get("status"):
            return self._send(h, spec["status"].pop(0), b"", "text/plain")
        if spec.get("redirect"):
            return self._send(h, 302, b"", "text/plain", {"Location": spec["redirect"]})
        if generation != self.generation:
            self.refused_403 += 1
            return self._send(h, 403, b"", "text/plain")
        kind = "video" if item_id.startswith("vid-") else "photo"
        ctype = spec.get("ctype", "video/mp4" if kind == "video" else "image/jpeg")
        body = spec.get("body", payload(item_id))
        self.media_served += 1
        if self.after_media:
            self.after_media(self.media_served)
        return self._send(h, 200, body, ctype)

    @staticmethod
    def _send(h, status, body, ctype, headers=None):
        h.send_response(status)
        h.send_header("Content-Type", ctype)
        h.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            h.send_header(k, v)
        h.end_headers()
        h.wfile.write(body)

    def _json(self, h, status, data):
        self._send(h, status, json.dumps(data).encode(), "application/json; charset=utf-8")


class _StubHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.stub.handle(self, "GET")

    def do_POST(self):
        self.server.stub.handle(self, "POST")

    def do_DELETE(self):
        self.server.stub.handle(self, "DELETE")


def payload(item_id):
    return (item_id + "|synthetic-bytes|").encode() * 40


class FakeClock:
    """Monotonic time plus a manual offset, so a test can jump 10 or 56 minutes ahead."""

    def __init__(self):
        self.offset = 0.0

    def __call__(self):
        return time.monotonic() + self.offset

    def advance(self, seconds):
        self.offset += seconds


class _Capture(logging.Handler):
    def __init__(self):
        super().__init__(logging.DEBUG)
        self.text = []

    def emit(self, record):
        self.text.append(self.format(record))
        if record.exc_info:
            self.text.append(logging.Formatter().formatException(record.exc_info))


def write_client(folder, data):
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, G.CLIENT_FILE), "w", encoding="utf-8") as fh:
        fh.write(data if isinstance(data, str) else json.dumps(data))


def tree(root):
    out = {}
    for folder, _, files in os.walk(root):
        for f in files:
            p = os.path.join(folder, f)
            out[os.path.relpath(p, root)] = os.path.getsize(p)
    return out


# ---------- configuration and pure helpers ----------

class ClientFileTest(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.base, True)
        self.data = os.path.join(self.base, "data")
        self.bundle = os.path.join(self.base, "bundle")
        os.makedirs(self.data)
        os.makedirs(self.bundle)

    def test_feature_is_off_without_a_client_file(self):
        self.assertIsNone(G.load_client(self.data, self.bundle))
        self.assertFalse(G.enabled(self.data, self.bundle))
        self.assertIsNone(G.GooglePhotos.from_data_dir(self.data, self.bundle))

    def test_accepted_client_files(self):
        for label, data in [
            ("flat", {"client_id": CLIENT_ID, "client_secret": SECRET}),
            ("as downloaded from the console", {"installed": {"client_id": CLIENT_ID, "client_secret": SECRET,
                                                              "redirect_uris": ["http://localhost"]}}),
        ]:
            with self.subTest(label):
                write_client(self.data, data)
                client = G.load_client(self.data, self.bundle)
                self.assertEqual((client.client_id, client.client_secret), (CLIENT_ID, SECRET))
                self.assertNotIn(SECRET, repr(client))
                self.assertTrue(G.enabled(self.data, self.bundle))

    def test_refused_client_files_turn_the_feature_off_and_log_no_values(self):
        cap = _Capture()
        logging.getLogger("albumist").addHandler(cap)
        self.addCleanup(logging.getLogger("albumist").removeHandler, cap)
        for label, data in [
            ("web client", {"web": {"client_id": CLIENT_ID, "client_secret": SECRET}}),
            ("not json", "{client_id: " + SECRET),
            ("a list", [CLIENT_ID, SECRET]),
            ("bad client id", {"client_id": "evil.example.com", "client_secret": SECRET}),
            ("no secret", {"client_id": CLIENT_ID}),
            ("secret with spaces", {"client_id": CLIENT_ID, "client_secret": "a b c d e f g h " + SECRET}),
            ("too large", {"client_id": CLIENT_ID, "client_secret": SECRET, "pad": "x" * (G.MAX_CLIENT_FILE + 1)}),
        ]:
            with self.subTest(label):
                write_client(self.data, data)
                self.assertIsNone(G.load_client(self.data, self.bundle))
        self.assertNotIn(SECRET, "\n".join(cap.text))

    def test_data_dir_file_wins_over_the_bundled_one(self):
        write_client(self.bundle, {"client_id": "999-bundled.apps.googleusercontent.com", "client_secret": SECRET})
        self.assertEqual(G.load_client(self.data, self.bundle).client_id, "999-bundled.apps.googleusercontent.com")
        write_client(self.data, {"client_id": CLIENT_ID, "client_secret": SECRET})
        self.assertEqual(G.load_client(self.data, self.bundle).client_id, CLIENT_ID)


class HelpersTest(unittest.TestCase):
    def test_media_and_picker_hosts(self):
        for url, ok in [
            ("https://lh3.googleusercontent.com/pp/AF1Qip-synthetic", True),
            ("https://video-downloads.googleusercontent.com/abc", True),
            ("http://lh3.googleusercontent.com/abc", False),
            ("https://googleusercontent.com.evil.example/abc", False),
            ("https://evilgoogleusercontent.com/abc", False),
            ("https://user@lh3.googleusercontent.com/abc", False),
            ("https://lh3.googleusercontent.com/a b", False),
            ("https://lh3.googleusercontent.com:bad/abc", False),
            ("file:///etc/passwd", False),
            (None, False),
        ]:
            with self.subTest(url):
                self.assertIs(G.GOOGLE.media_ok(url), ok)
        self.assertTrue(G.GOOGLE.picker_ok("https://photos.google.com/picker/sess-1"))
        self.assertFalse(G.GOOGLE.picker_ok("https://photos.google.com.evil.example/picker"))
        self.assertFalse(G.GOOGLE.picker_ok("https://photos.google.com/x\r\nSet-Cookie: a=b"))

    def test_parse_duration(self):
        for raw, want in [("5s", 5.0), ("3.5s", 3.5), ("0.010s", 0.01), ("1800s", 1800.0), ("5", None),
                          ("-1s", None), ("abc", None), (5, None), (None, None)]:
            with self.subTest(raw):
                self.assertEqual(G.parse_duration(raw), want)

    def test_pkce_challenge_is_s256_without_padding(self):
        verifier = "synthetic-verifier-" + "a" * 40
        want = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        self.assertEqual(G.pkce_challenge(verifier), want)
        self.assertEqual(len(want), 43)

    def test_file_name(self):
        for args, want in [
            (("IMG_1.jpg", "image/jpeg", "image/jpeg", False), "IMG_1.jpg"),
            (("IMG_1.JPEG", "image/jpeg", "image/jpeg", False), "IMG_1.JPEG"),
            (("IMG_2.HEIC", "image/jpeg", "image/heic", False), "IMG_2.jpg"),
            (("IMG_3.HEIC", "image/heif", "image/heic", False), "IMG_3.HEIC"),
            (("../../etc/evil.jpg", "image/jpeg", "", False), "evil.jpg"),
            (("..\\..\\win\\evil.png", "image/png", "", False), "evil.png"),
            (("CON.jpg", "image/jpeg", "", False), "fallback.jpg"),
            ((".hidden.jpg", "image/jpeg", "", False), "hidden.jpg"),
            (("a:b?c*.jpg", "image/jpeg", "", False), "a b c.jpg"),
            (("", "", "", True), "fallback.mp4"),
            (("clip.mov", "video/mp4", "video/quicktime", True), "clip.mp4"),
            (("Vară la mare.jpg", "image/jpeg", "", False), "Vară la mare.jpg"),
        ]:
            with self.subTest(args):
                self.assertEqual(G.file_name(*args, fallback="fallback"), want)

    def test_tls_context_verifies_certificates_and_host_names(self):
        import ssl
        ctx = G.tls_context()
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)
        self.assertGreaterEqual(ctx.minimum_version, ssl.TLSVersion.TLSv1_2)


# ---------- the flow against the stub ----------

class FlowCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = os.path.realpath(self._tmp.name)
        self.data = os.path.join(self.root, "data")
        self.bundle = os.path.join(self.root, "bundle")
        self.dest = os.path.join(self.root, "Albumist Imports", "google-20261223-1200")
        os.makedirs(self.bundle)
        os.makedirs(self.dest)
        write_client(self.data, {"client_id": CLIENT_ID, "client_secret": SECRET})
        self.stub = Stub()
        self.addCleanup(self.stub.close)
        self.clock = FakeClock()
        self.disk_free = 10 ** 12
        self.gp = G.GooglePhotos.from_data_dir(self.data, self.bundle, endpoints=self.stub.endpoints,
                                               clock=self.clock, min_poll=0.005, retry_delay=0, tick=0.01,
                                               disk_free=lambda p: self.disk_free)
        self.cap = _Capture()
        logger = logging.getLogger("albumist")
        self._level = logger.level
        logger.setLevel(logging.DEBUG)
        logger.addHandler(self.cap)
        self.addCleanup(logger.setLevel, self._level)
        self.addCleanup(logger.removeHandler, self.cap)
        self.progress: list[tuple] = []
        self.cancel = threading.Event()

    def begin(self):
        """start() as the job does; returns the parsed auth URL query, with the stub primed for PKCE."""
        url = self.gp.start(APP_PORT)["auth_url"]
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        self.stub.challenge = q["code_challenge"][0]
        self.stub.redirect_uri = q["redirect_uri"][0]
        return url, q

    def sign_in(self):
        url, q = self.begin()
        return self.gp.callback({"state": q["state"], "code": [self.stub.code]}), q

    def pick(self, **kw):
        return self.gp.pick(self.dest, lambda phase, done, total: self.progress.append((phase, done, total)),
                            self.cancel, **kw)

    def assert_cleaned_up(self):
        self.assertEqual(os.listdir(self.dest), [], "a failed or cancelled pick leaves nothing behind")
        self.assertEqual(self.stub.deleted, [SESSION])


class AuthUrlTest(FlowCase):
    def test_auth_url_asks_for_the_picker_scope_with_pkce_s256_and_loopback_redirect(self):
        url, q = self.begin()
        self.assertTrue(url.startswith(self.stub.endpoints.auth + "?"))
        self.assertEqual(q["response_type"], ["code"])
        self.assertEqual(q["client_id"], [CLIENT_ID])
        self.assertEqual(q["scope"], [G.SCOPE])
        self.assertEqual(q["redirect_uri"], [f"http://127.0.0.1:{APP_PORT}/oauth/google"])
        self.assertEqual(q["code_challenge_method"], ["S256"])
        self.assertRegex(q["code_challenge"][0], r"^[A-Za-z0-9_-]{43}$")
        self.assertGreaterEqual(len(q["state"][0]), 43)
        self.assertNotIn("access_type", q, "no refresh token is asked for")
        self.assertNotIn(SECRET, url)
        _, q2 = self.begin()
        self.assertNotEqual(q["state"], q2["state"])
        self.assertNotEqual(q["code_challenge"], q2["code_challenge"])

    def test_bad_port_is_refused(self):
        for port in (0, -1, 70000, "8010", True):
            with self.subTest(port):
                with self.assertRaises(ValueError):
                    self.gp.start(port)


class CallbackTest(FlowCase):
    def test_accepted_callback_redirects_to_the_picker_autoclose(self):
        result, _ = self.sign_in()
        self.assertEqual(result.status, 302)
        self.assertEqual(result.location, f"{self.stub.base}/picker/{SESSION}/autoclose")
        self.assertEqual(self.stub.session_body, {"pickingConfig": {"maxItemCount": "2000"}})
        verifier = self.stub.verifiers[0]
        self.assertRegex(verifier, r"^[A-Za-z0-9._~-]{43,128}$")

    def test_wrong_state_is_refused_and_keeps_the_real_sign_in(self):
        _, q = self.begin()
        for query in ({"state": ["x" * 43], "code": [self.stub.code]},
                      {"code": [self.stub.code]},
                      {"state": [q["state"][0], q["state"][0]], "code": [self.stub.code]},
                      {"state": ["ș" * 10], "code": [self.stub.code]}):
            with self.subTest(query):
                self.assertEqual(self.gp.callback(query).status, 403)
        self.assertEqual(self.stub.hits_for("POST", "/token"), [], "no code is exchanged for a refused state")
        self.assertEqual(self.gp.callback({"state": q["state"], "code": [self.stub.code]}).status, 302)

    def test_state_is_single_use(self):
        _, q = self.begin()
        self.assertEqual(self.gp.callback({"state": q["state"], "code": [self.stub.code]}).status, 302)
        again = self.gp.callback({"state": q["state"], "code": [self.stub.code]})
        self.assertEqual(again.status, 403)
        self.assertEqual(len(self.stub.hits_for("POST", "/token")), 1)

    def test_expired_state_is_refused_and_the_pick_fails(self):
        _, q = self.begin()
        self.clock.advance(G.STATE_TTL + 1)
        self.assertEqual(self.gp.callback({"state": q["state"], "code": [self.stub.code]}).status, 403)
        with self.assertRaises(G.GoogleError) as ctx:
            self.pick()
        self.assertEqual(ctx.exception.key, "google_failed")
        self.assertEqual(self.stub.hits_for("POST", "/token"), [])

    def test_callback_without_a_sign_in_is_refused(self):
        self.assertEqual(self.gp.callback({"state": ["a" * 43], "code": ["c"]}).status, 403)

    def test_denied_consent_shows_a_page_and_fails_the_pick(self):
        _, q = self.begin()
        result = self.gp.callback({"state": q["state"], "error": ["access_denied"]})
        self.assertEqual(result.status, 200)
        self.assertIsNone(result.location)
        page = result.body.decode()
        self.assertIn('lang="ro"', page)
        self.assertIn('lang="en"', page)
        self.assertNotIn("<script", page)
        with self.assertRaises(G.GoogleError) as ctx:
            self.pick()
        self.assertEqual(ctx.exception.key, "google_failed")
        self.assertEqual(self.stub.hits_for("POST", "/token"), [])

    def test_redirect_on_the_token_call_is_refused(self):
        self.stub.token_redirect = True
        result, _ = self.sign_in()
        self.assertEqual(result.status, 200)
        self.assertIsNone(result.location)
        self.assertEqual(self.stub.hits_for("GET", "/token-elsewhere") + self.stub.hits_for("POST", "/token-elsewhere"),
                         [])
        with self.assertRaises(G.GoogleError):
            self.pick()

    def test_picker_uri_on_an_unexpected_host_is_not_followed(self):
        self.stub.picker_uri = "http://evil.example/picker/x"
        result, _ = self.sign_in()
        self.assertIsNone(result.location)
        self.assertEqual(self.stub.deleted, [SESSION], "the session Google opened is closed again")
        with self.assertRaises(G.GoogleError):
            self.pick()

    def test_token_without_the_picker_scope_fails(self):
        self.stub.scope = "openid"
        result, _ = self.sign_in()
        self.assertIsNone(result.location)
        self.assertEqual(self.stub.hits_for("POST", "/v1/sessions"), [])

    def test_a_second_start_supersedes_a_waiting_sign_in(self):
        _, first = self.begin()
        result, _ = self.sign_in()
        self.assertEqual(result.status, 302)
        self.assertEqual(self.gp.callback({"state": first["state"], "code": [self.stub.code]}).status, 403)


class PickTest(FlowCase):
    def test_whole_pick_lists_every_page_and_downloads_with_the_bearer_header(self):
        self.stub.items = [photo(i) for i in range(250)]
        self.stub.polls_until_set = 3
        self.sign_in()
        before = tree(self.root)
        result = self.pick()

        self.assertEqual(result, {"selected": 250, "written": 250, "skipped": 0, "videos_skipped": 0, "failed": 0,
                                  "bytes": sum(len(payload(it["id"])) for it in self.stub.items),
                                  "truncated": False})
        self.assertEqual(self.stub.polls, 3, "listing waits for mediaItemsSet")
        lists = self.stub.hits_for("GET", "/v1/mediaItems")
        self.assertEqual(len(lists), 3)
        self.assertTrue(all(h.query["pageSize"] == ["100"] for h in lists))
        self.assertEqual([h.query.get("pageToken") for h in lists], [None, ["100"], ["200"]])
        media = self.stub.hits_for("GET", "/media/")
        self.assertTrue(all(h.path.endswith("=d") for h in media))
        tokens = {h.headers.get("Authorization") for h in media}
        self.assertEqual(len(tokens), 1)
        self.assertTrue(tokens.pop().startswith("Bearer ya29.synthetic-"))
        with open(os.path.join(self.dest, "IMG_0007.jpg"), "rb") as fh:
            self.assertEqual(fh.read(), payload("item-0007"))
        self.assertEqual(self.stub.deleted, [SESSION])
        self.assertEqual(self.progress[0], ("pick", 0, 0))
        self.assertEqual(self.progress[1], ("download", 0, 250))
        self.assertEqual(self.progress[-1], ("download", 250, 250))
        after = tree(self.root)
        outside = {k: v for k, v in after.items() if not k.startswith("Albumist Imports")}
        self.assertEqual(outside, {k: v for k, v in before.items() if not k.startswith("Albumist Imports")},
                         "nothing is written outside the import folder")

    def test_token_is_never_written_to_disk_or_the_log_and_is_dropped_after_the_pick(self):
        self.stub.items = [photo(i) for i in range(3)]
        _, q = self.sign_in()
        self.pick()
        secrets_seen = self.stub.issued + [self.stub.code, q["state"][0], self.stub.verifiers[0], SECRET]
        log_text = "\n".join(self.cap.text)
        for value in secrets_seen:
            self.assertNotIn(value, log_text)
        for folder, _, files in os.walk(self.root):
            for f in files:
                if f == G.CLIENT_FILE:
                    continue
                with open(os.path.join(folder, f), "rb") as fh:
                    content = fh.read()
                for value in secrets_seen:
                    self.assertNotIn(value.encode(), content, f"{value[:8]}… found in {f}")
        self.assertEqual(sorted(os.listdir(self.data)), [G.CLIENT_FILE])

        def strings(obj, depth=0):
            if isinstance(obj, str):
                yield obj
            elif depth < 3 and hasattr(obj, "__dict__"):
                for v in vars(obj).values():
                    yield from strings(v, depth + 1)
        held = set(strings(self.gp))
        self.assertFalse(held & set(self.stub.issued), "no token is kept once the pick is over")

    def test_pick_is_capped_at_2000_items(self):
        # 5 photos, then videos that are skipped without a download, so the cap is tested without 2,000 downloads
        self.stub.items = [photo(i) for i in range(5)] + [video(i, "PROCESSING") for i in range(2145)]
        self.sign_in()
        result = self.pick()
        self.assertEqual((result["selected"], result["written"], result["videos_skipped"], result["truncated"]),
                         (2000, 5, 1995, True))
        lists = self.stub.hits_for("GET", "/v1/mediaItems")
        self.assertEqual(len(lists), 21, "listing stops at the page that goes past 2,000")

    def test_videos_downloaded_only_when_asked_and_ready(self):
        for include, want_written, want_skipped in [(False, 1, 3), (True, 2, 2)]:
            with self.subTest(include_videos=include):
                shutil.rmtree(self.dest)
                os.makedirs(self.dest)
                self.stub.deleted.clear()
                self.stub.items = [photo(1), video(1, "READY"), video(2, "PROCESSING"), video(3, "FAILED")]
                self.sign_in()
                result = self.pick(include_videos=include)
                self.assertEqual((result["written"], result["videos_skipped"]), (want_written, want_skipped))
                names = sorted(os.listdir(self.dest))
                self.assertEqual(names, ["IMG_0001.jpg", "VID_0001.mp4"] if include else ["IMG_0001.jpg"])
        dv = [h for h in self.stub.hits_for("GET", "/media/") if h.path.endswith("=dv")]
        self.assertEqual([h.path.rsplit("/", 1)[1] for h in dv], ["vid-0001=dv"])

    def test_file_names_are_safe_unique_and_dated_from_create_time(self):
        self.stub.items = [photo(1, filename="../../outside.jpg"), photo(2, filename="same.jpg"),
                           photo(3, filename="same.jpg"), photo(4, filename="IMG_4.HEIC", mimeType="image/heic")]
        self.sign_in()
        self.pick()
        self.assertEqual(sorted(os.listdir(self.dest)), ["IMG_4.jpg", "outside.jpg", "same (2).jpg", "same.jpg"])
        self.assertFalse(os.path.exists(os.path.join(self.root, "outside.jpg")))
        want = datetime.fromisoformat("2024-07-14T10:22:31+00:00").timestamp()
        self.assertEqual(os.stat(os.path.join(self.dest, "same.jpg")).st_mtime, want)

    def test_poll_times_out_when_nothing_is_picked(self):
        self.stub.polls_until_set = 10 ** 9
        self.stub.timeout_in = "0.05s"
        self.sign_in()
        with self.assertRaises(G.GoogleError) as ctx:
            self.pick()
        self.assertEqual(ctx.exception.key, "google_failed")
        self.assert_cleaned_up()

    def test_sign_in_never_completed_times_out(self):
        self.begin()
        self.clock.advance(G.STATE_TTL + 1)
        with self.assertRaises(G.GoogleError):
            self.pick()
        self.assertEqual(self.stub.hits_for("POST", "/token"), [])

    def test_pick_without_start_fails(self):
        with self.assertRaises(G.GoogleError) as ctx:
            self.pick()
        self.assertEqual(ctx.exception.key, "google_failed")


class ExpiryAndRetryTest(FlowCase):
    def test_base_urls_are_refreshed_before_their_60_minutes_run_out(self):
        self.stub.items = [photo(i) for i in range(6)]

        def at(n):
            if n == 3:  # an hour passes: Google now only serves the new listing's baseUrls
                self.clock.advance(G.BASEURL_REFRESH + 1)
                self.stub.generation += 1
        self.stub.after_media = at
        self.sign_in()
        result = self.pick()
        self.assertEqual(result["written"], 6)
        self.assertEqual(self.stub.refused_403, 0, "re-listed before an expired baseUrl was used")
        self.assertEqual(len(self.stub.hits_for("GET", "/v1/mediaItems")), 2)

    def test_refused_base_url_is_listed_again_and_retried(self):
        self.stub.items = [photo(i) for i in range(6)]
        self.stub.after_media = lambda n: setattr(self.stub, "generation", 2) if n == 3 else None
        self.sign_in()
        result = self.pick()
        self.assertEqual(result["written"], 6)
        self.assertEqual(self.stub.refused_403, 1)
        self.assertEqual(len(self.stub.hits_for("GET", "/v1/mediaItems")), 2)

    def test_expired_access_token_is_refreshed_in_memory(self):
        self.stub.items = [photo(i) for i in range(5)]
        self.stub.after_media = lambda n: self.stub.access.clear() if n == 2 else None
        self.sign_in()
        self.assertEqual(self.pick()["written"], 5)
        grants = [urllib.parse.parse_qs(h.body.decode())["grant_type"][0] for h in self.stub.hits_for("POST", "/token")]
        self.assertEqual(grants, ["authorization_code", "refresh_token"])

    def test_expired_access_token_without_refresh_fails_and_removes_the_partial_pick(self):
        self.stub.give_refresh = False
        self.stub.items = [photo(i) for i in range(5)]
        self.stub.after_media = lambda n: self.stub.access.clear() if n == 2 else None
        self.sign_in()
        with self.assertRaises(G.GoogleError):
            self.pick()
        self.assertEqual(os.listdir(self.dest), [])

    def test_transient_errors_are_retried(self):
        self.stub.items = [photo(i) for i in range(3)]
        self.stub.serve["item-0001"] = {"status": [503, 429]}
        self.sign_in()
        self.assertEqual(self.pick()["written"], 3)

    def test_failed_items_are_counted_and_the_rest_kept(self):
        other_host = f"http://localhost:{self.stub.port}"
        self.stub.items = [photo(i) for i in range(4)] + [photo(4, baseUrl=f"{other_host}/media/g1/item-0004")]
        self.stub.serve["item-0001"] = {"status": [500, 500, 500]}
        self.stub.serve["item-0002"] = {"ctype": "text/html", "body": b"<html>sign in</html>"}
        self.stub.serve["item-0003"] = {"redirect": f"{other_host}/media/g1/item-0000=d"}
        self.sign_in()
        result = self.pick()
        self.assertEqual((result["written"], result["failed"], result["skipped"]), (1, 4, 4))
        self.assertEqual(os.listdir(self.dest), ["IMG_0000.jpg"])
        self.assertFalse(any(h.headers.get("Host", "").startswith("localhost") for h in self.stub.hits),
                         "neither a baseUrl nor a redirect on another host is requested")

    def test_nothing_downloadable_fails_the_pick(self):
        self.stub.items = [photo(i) for i in range(2)]
        for i in range(2):
            self.stub.serve[f"item-{i:04d}"] = {"status": [500] * 3}
        self.sign_in()
        with self.assertRaises(G.GoogleError) as ctx:
            self.pick()
        self.assertEqual(ctx.exception.key, "google_failed")
        self.assert_cleaned_up()


class CancelAndDiskTest(FlowCase):
    def test_cancel_during_downloads_removes_what_was_written(self):
        self.stub.items = [photo(i) for i in range(8)]
        self.sign_in()

        def progress(phase, done, total):
            if phase == "download" and done == 3:
                self.cancel.set()
        with self.assertRaises(G.Cancelled):
            self.gp.pick(self.dest, progress, self.cancel)
        self.assert_cleaned_up()
        self.assertLessEqual(len(self.stub.hits_for("GET", "/media/")), 4)

    def test_cancel_while_waiting_for_the_sign_in(self):
        _, q = self.begin()
        errors = []

        def run():
            try:
                self.pick()
            except BaseException as exc:  # noqa: BLE001 - collected for the assertion below
                errors.append(exc)
        t = threading.Thread(target=run)
        t.start()
        time.sleep(0.05)
        self.cancel.set()
        t.join(5)
        self.assertFalse(t.is_alive())
        self.assertIsInstance(errors[0], G.Cancelled)
        late = self.gp.callback({"state": q["state"], "code": [self.stub.code]})
        self.assertEqual(late.status, 403, "a callback after cancel is refused")
        self.assertEqual(self.stub.hits_for("POST", "/token"), [])

    def test_low_disk_stops_with_disk_full(self):
        self.stub.items = [photo(i) for i in range(3)]
        self.disk_free = 1024
        self.sign_in()
        with self.assertRaises(G.GoogleError) as ctx:
            self.pick()
        self.assertEqual(ctx.exception.key, "disk_full")
        self.assert_cleaned_up()


if __name__ == "__main__":
    unittest.main()
