"""Google Photos: direct selection through the Photos Picker API (spec §13.3, §13.6).

The only part of Albumist that talks to the network, and only after the user clicks its button:

1. `start(port)` begins an OAuth sign-in for a Google "Desktop app" client: PKCE S256, a single-use `state`, the
   loopback redirect `http://127.0.0.1:<port>/oauth/google` on Albumist's own server. The caller opens the returned
   `auth_url` in the system browser.
2. Google sends the browser back to `/oauth/google`; `callback(query)` checks `state`, exchanges the code for an
   access token (kept in memory only), creates a Picker session and answers a redirect to `pickerUri + "/autoclose"`.
3. `pick(dest, progress, cancel)` (the import job) polls the session at `pollingConfig.pollInterval` until the user
   pressed Done, lists the picked items (pages of 100, at most 2,000), downloads `baseUrl=d` (photos) and, when
   asked, `baseUrl=dv` (videos whose processing is READY) with the `Authorization` header into `dest`, re-listing
   when the 60-minute `baseUrl` lifetime runs out, then deletes the session and forgets the token.

The feature is off unless a `google_client.json` (`{"client_id","client_secret"}`, or the JSON Google's console
downloads, `{"installed": {...}}`) sits in the app data dir or next to this module in the app bundle. A Desktop
client's secret is not confidential (Google's own guidance), so it may ship in the GPL source.

Rules this module holds: only Google's hosts (`accounts.google.com` in the browser, `oauth2.googleapis.com`,
`photospicker.googleapis.com`, `*.googleusercontent.com` for media), verified TLS, no redirect followed except a media
redirect to another `googleusercontent.com` host; no token, code, state or email ever written to disk or to the log;
files written only inside `dest` (the import root the caller created), and removed again on cancel or failure.
"""

from __future__ import annotations

import base64
import errno
import hashlib
import hmac
import http.client
import json
import logging
import os
import re
import secrets
import shutil
import ssl
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable, Mapping

from . import paths

log = logging.getLogger("albumist.cloud_google")

CLIENT_FILE = "google_client.json"
SCOPE = "https://www.googleapis.com/auth/photospicker.mediaitems.readonly"
CALLBACK_PATH = "/oauth/google"

MAX_ITEMS = 2000            # the Picker's own per-session ceiling; also asked for as pickingConfig.maxItemCount
PAGE_SIZE = 100             # mediaItems.list maximum
STATE_TTL = 600.0           # seconds a sign-in may take before its state is refused (spec: 10 min)
BASEURL_TTL = 3600.0        # a baseUrl works for 60 minutes after the listing that returned it
BASEURL_REFRESH = 55 * 60.0  # re-list before that, with a margin for a download already under way
DEFAULT_POLL = 5.0
MAX_POLL = 30.0
DEFAULT_PICK_TIMEOUT = 30 * 60.0
MAX_PICK_TIMEOUT = 2 * 3600.0
MAX_PAGES = 400              # loop guard for a listing whose pages are much smaller than asked
API_TIMEOUT = 30.0
MEDIA_TIMEOUT = 60.0         # per socket operation, not per file
MAX_JSON = 4 * 1024 * 1024
MAX_CLIENT_FILE = 64 * 1024
MAX_PHOTO_BYTES = 512 * 1024 * 1024
MAX_VIDEO_BYTES = 16 * 1024 * 1024 * 1024
DISK_RESERVE = 256 * 1024 * 1024
CHUNK = 256 * 1024
MAX_ATTEMPTS = 3             # per file, for network errors, 429 and 5xx
MAX_CONSECUTIVE_FAILURES = 10

_CLIENT_ID_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._-]{0,190}\.apps\.googleusercontent\.com$")
_CLIENT_SECRET_RE = re.compile(r"^[0-9A-Za-z_-]{8,200}$")
_TOKEN_RE = re.compile(r"^[\x21-\x7e]{10,4096}$")
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,512}$")
_ERROR_CODE_RE = re.compile(r"^[A-Za-z_]{1,40}$")
_DURATION_RE = re.compile(r"^(\d{1,9})(?:\.(\d{1,9}))?s$")
_EXT_RE = re.compile(r"^\.[A-Za-z0-9]{1,8}$")
_URL_CHARS_RE = re.compile(r"^[\x21-\x7e]+$")  # printable ASCII, no space: nothing that could split a header

# Content-Type -> extension, for naming a downloaded file after what Google actually sent.
_CTYPE_EXT = {
    "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/pjpeg": ".jpg", "image/png": ".png", "image/heic": ".heic",
    "image/heif": ".heif", "image/webp": ".webp", "image/tiff": ".tif", "image/gif": ".gif", "image/avif": ".avif",
    "image/bmp": ".bmp", "video/mp4": ".mp4", "video/quicktime": ".mov", "video/3gpp": ".3gp",
    "video/webm": ".webm", "video/x-msvideo": ".avi", "video/mpeg": ".mpg", "video/x-matroska": ".mkv",
}
_SAME_EXT = {".jpeg": ".jpg", ".jpe": ".jpg", ".tiff": ".tif", ".heif": ".heic"}

# The static page the OAuth callback answers when it does not redirect to Google's picker. Served outside the app's
# UI (a plain browser tab), so it carries both languages instead of going through i18n.js; no script, no style.
_PAGES = {
    "invalid": ("Această legătură de conectare nu mai este valabilă. Întoarce-te în Albumist și încearcă din nou.",
                "This sign-in link is no longer valid. Return to Albumist and try again."),
    "denied": ("Albumist nu a primit acces la Google Photos. Poți închide această filă și poți reveni în Albumist.",
               "Albumist did not get access to Google Photos. You can close this tab and return to Albumist."),
    "failed": ("Conectarea la Google Photos nu a reușit. Închide această filă și încearcă din nou din Albumist.",
               "Connecting to Google Photos failed. Close this tab and try again from Albumist."),
}


class GoogleError(Exception):
    """A pick that cannot go on. `key` is one of the spec's error keys: google_not_configured, google_failed,
    disk_full. `detail` is English, for the log and the API's `detail`; the UI shows its own text per key."""

    def __init__(self, key: str, detail: str):
        super().__init__(detail)
        self.key, self.detail = key, detail


class Cancelled(Exception):
    """The pick stopped because the user cancelled it; what it had written is removed."""


# ---------- configuration ----------

@dataclass(frozen=True)
class Client:
    client_id: str
    client_secret: str = field(repr=False)


def _package_dir() -> str:
    return os.path.dirname(os.path.abspath(__file__))


def client_paths(data_dir: str, bundle_dir: str | None = None) -> list[str]:
    """Where `google_client.json` is looked for, first match wins: the data dir (the owner's own client), then the
    app bundle (a build that ships one)."""
    return [os.path.join(data_dir, CLIENT_FILE), os.path.join(bundle_dir or _package_dir(), CLIENT_FILE)]


def load_client(data_dir: str, bundle_dir: str | None = None) -> Client | None:
    """The Desktop OAuth client, or None when none is installed or the file is not usable (the feature is then off;
    a bad file is logged without its values)."""
    for path in client_paths(data_dir, bundle_dir):
        try:
            st = os.stat(path)
        except FileNotFoundError:
            continue
        except OSError as exc:
            log.warning("google: cannot read %s: %s", CLIENT_FILE, exc.strerror or type(exc).__name__)
            return None
        if st.st_size > MAX_CLIENT_FILE:
            log.warning("google: %s is too large; direct selection stays off", CLIENT_FILE)
            return None
        try:
            with open(path, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
        except (OSError, ValueError, RecursionError) as exc:
            log.warning("google: %s is not valid JSON (%s); direct selection stays off", CLIENT_FILE,
                        type(exc).__name__)
            return None
        return _parse_client(raw)
    return None


def _parse_client(raw) -> Client | None:
    if isinstance(raw, dict) and isinstance(raw.get("installed"), dict):
        raw = raw["installed"]  # the file as Google's console downloads it for a Desktop app client
    elif isinstance(raw, dict) and isinstance(raw.get("web"), dict):
        log.warning("google: %s holds a 'Web application' client; create a 'Desktop app' client", CLIENT_FILE)
        return None
    if not isinstance(raw, dict):
        log.warning("google: %s must be a JSON object; direct selection stays off", CLIENT_FILE)
        return None
    cid, secret = raw.get("client_id"), raw.get("client_secret")
    if not isinstance(cid, str) or not _CLIENT_ID_RE.match(cid):
        log.warning("google: %s has no valid client_id; direct selection stays off", CLIENT_FILE)
        return None
    if not isinstance(secret, str) or not _CLIENT_SECRET_RE.match(secret):
        log.warning("google: %s has no valid client_secret; direct selection stays off", CLIENT_FILE)
        return None
    return Client(cid, secret)


def enabled(data_dir: str, bundle_dir: str | None = None) -> bool:
    """True when a usable client file is installed (GET /api/cloud/sources reports it as `"google"`)."""
    return load_client(data_dir, bundle_dir) is not None


# ---------- endpoints and URL rules ----------

def _host_matches(host: str, suffixes) -> bool:
    return any(host == s or host.endswith("." + s) for s in suffixes)


def _url_ok(url, hosts, https_only: bool) -> bool:
    """`url` is absolute, http(s) as allowed, has no user info, and its host is one of `hosts` or below one."""
    if not isinstance(url, str) or not 0 < len(url) <= 4096 or not _URL_CHARS_RE.match(url):
        return False
    try:
        parts = urllib.parse.urlsplit(url)
        host = (parts.hostname or "").lower()
        parts.port  # noqa: B018 - raises ValueError on a malformed port
    except ValueError:
        return False
    if parts.scheme != "https" and (https_only or parts.scheme != "http"):
        return False
    if "@" in parts.netloc or not host:
        return False
    return _host_matches(host, hosts)


@dataclass(frozen=True)
class Endpoints:
    """Google's endpoints. Tests point these at a local stub (with `https_only=False`); nothing a client sends can
    change them."""
    auth: str = "https://accounts.google.com/o/oauth2/v2/auth"
    token: str = "https://oauth2.googleapis.com/token"
    picker: str = "https://photospicker.googleapis.com/v1"
    picker_hosts: tuple[str, ...] = ("photos.google.com",)
    media_hosts: tuple[str, ...] = ("googleusercontent.com",)
    https_only: bool = True

    def picker_ok(self, url) -> bool:
        return _url_ok(url, self.picker_hosts, self.https_only)

    def media_ok(self, url) -> bool:
        return _url_ok(url, self.media_hosts, self.https_only)


GOOGLE = Endpoints()


def tls_context() -> ssl.SSLContext:
    """Verified TLS (certificate + host name, TLS 1.2+). A Python built by Homebrew or python.org looks for its CA file
    at a path that does not exist on a user's Mac, which would make every call fail closed: fall back to the system
    bundle macOS ships at /etc/ssl/cert.pem. Windows reads its own certificate store."""
    ctx = ssl.create_default_context()
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    if sys.platform == "darwin" and not ctx.cert_store_stats().get("x509_ca") and os.path.isfile("/etc/ssl/cert.pem"):
        ctx.load_verify_locations(cafile="/etc/ssl/cert.pem")
    return ctx


class _Redirects(urllib.request.HTTPRedirectHandler):
    """Refuses every redirect unless the request carries a check that accepts the target (only media downloads do,
    for googleusercontent.com hosts). A refused redirect surfaces as an HTTPError with the 3xx status."""
    max_redirections = 3

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check = getattr(req, "albumist_redirect_ok", None)
        if check is None or not check(newurl):
            log.warning("google: redirect refused (HTTP %s)", code)
            return None
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None:
            new.albumist_redirect_ok = check
        return new


class _HttpFailure(Exception):
    def __init__(self, status: int, reason: str):
        super().__init__(f"HTTP {status} {reason}")
        self.status, self.reason = status, reason


class _Retry(Exception):
    """A download that may work when tried again (short body, empty body)."""


class _Skip(Exception):
    """A download that will not work however often it is tried (too large, not a media type)."""


def _error_reason(exc: urllib.error.HTTPError) -> str:
    """Google's short error code from an error body (`"error": "invalid_grant"` or `{"error": {"status": ...}}`),
    only when it is a plain identifier, so nothing else from the body reaches the log."""
    try:
        data = json.loads(exc.read(8192).decode("utf-8", "replace"))
    except (OSError, ValueError, RecursionError, http.client.HTTPException):
        return ""
    err = data.get("error") if isinstance(data, dict) else None
    if isinstance(err, dict):
        err = err.get("status")
    return err if isinstance(err, str) and _ERROR_CODE_RE.match(err) else ""


# ---------- small parsers ----------

def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def pkce_challenge(verifier: str) -> str:
    """S256: base64url(sha256(verifier)) without padding (RFC 7636)."""
    return _b64url(hashlib.sha256(verifier.encode("ascii")).digest())


def parse_duration(value) -> float | None:
    """A protobuf Duration as JSON ("5s", "3.5s") in seconds, or None."""
    if not isinstance(value, str):
        return None
    m = _DURATION_RE.match(value.strip())
    if not m:
        return None
    return int(m.group(1)) + (float("0." + m.group(2)) if m.group(2) else 0.0)


def _parse_time(value) -> float | None:
    """RFC 3339 (`createTime`) to a POSIX timestamp, or None. Only plausible photo years are accepted."""
    if not isinstance(value, str) or len(value) > 40:
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    if not 1900 <= dt.year <= 2200:
        return None
    return dt.timestamp()


def _one(query: Mapping, name: str) -> str | None:
    """One value of a query parameter, from `parse_qs` lists or plain strings. A repeated parameter is refused."""
    value = query.get(name)
    if isinstance(value, (list, tuple)):
        if len(value) != 1:
            return None
        value = value[0]
    return value if isinstance(value, str) and value else None


@dataclass(frozen=True)
class _Item:
    id: str
    is_video: bool
    base_url: str
    mime: str
    filename: str
    status: str          # videoMetadata.processingStatus ("" for photos)
    created: float | None


def _parse_item(raw) -> _Item | None:
    """One PickedMediaItem, validated; None when it is not usable."""
    if not isinstance(raw, dict):
        return None
    item_id, media = raw.get("id"), raw.get("mediaFile")
    if not isinstance(item_id, str) or not _ID_RE.match(item_id) or not isinstance(media, dict):
        return None
    base_url = media.get("baseUrl")
    if not isinstance(base_url, str):
        return None
    mime = media.get("mimeType") if isinstance(media.get("mimeType"), str) else ""
    mime = mime.strip().lower()[:100]
    kind = raw.get("type")
    is_video = kind == "VIDEO" or (kind not in ("PHOTO", "VIDEO") and mime.startswith("video/"))
    filename = media.get("filename") if isinstance(media.get("filename"), str) else ""
    meta = media.get("mediaFileMetadata") if isinstance(media.get("mediaFileMetadata"), dict) else {}
    video = meta.get("videoMetadata") if isinstance(meta.get("videoMetadata"), dict) else {}
    status = video.get("processingStatus") if isinstance(video.get("processingStatus"), str) else ""
    return _Item(item_id, is_video, base_url, mime, filename[:255], status if is_video else "",
                 _parse_time(raw.get("createTime")))


def _canon_ext(ext: str) -> str:
    ext = ext.lower()
    return _SAME_EXT.get(ext, ext)


def file_name(filename: str, content_type: str, mime: str, is_video: bool, fallback: str) -> str:
    """A safe single file name for a download: the name Google reports, reduced to its last segment and made safe on
    macOS and Windows, with the extension of what was actually sent (an `IMG_1.HEIC` served as JPEG becomes
    `IMG_1.jpg`)."""
    raw = unicodedata.normalize("NFC", (filename or "").replace("\\", "/").rsplit("/", 1)[-1])
    stem, ext = os.path.splitext(raw)
    if not _EXT_RE.match(ext):
        stem, ext = raw, ""
    want = _CTYPE_EXT.get(content_type) or _CTYPE_EXT.get(mime)
    if want and _canon_ext(ext) != _canon_ext(want):
        ext = want
    if not ext:
        ext = ".mp4" if is_video else ".jpg"
    return paths.safe_folder_name(stem, fallback=fallback) + ext


# ---------- one sign-in + pick ----------

@dataclass(eq=False)
class _Flow:
    state: str = field(repr=False)
    verifier: str = field(repr=False)
    redirect_uri: str
    created: float
    ready: threading.Event = field(default_factory=threading.Event, repr=False)
    used: bool = False        # the state was presented once (right or late); never accepted again
    closed: bool = False      # the pick that owns this flow has ended
    error: str | None = None
    token: str | None = field(default=None, repr=False)
    refresh: str | None = field(default=None, repr=False)
    session_id: str | None = None
    poll_interval: float = DEFAULT_POLL
    deadline: float | None = None

    def drop_tokens(self) -> None:
        self.token = None
        self.refresh = None


@dataclass(frozen=True)
class CallbackResult:
    """What GET /oauth/google answers: a redirect to Google's picker, or a static page."""
    status: int
    location: str | None = None
    body: bytes = b""
    content_type: str = "text/html; charset=utf-8"


def _page(status: int, kind: str) -> CallbackResult:
    ro, en = _PAGES[kind]
    html = ("<!doctype html><html lang=\"ro\"><head><meta charset=\"utf-8\"><title>Albumist</title></head><body>"
            f"<h1>Albumist</h1><p lang=\"ro\">{ro}</p><p lang=\"en\">{en}</p></body></html>")
    return CallbackResult(status, None, html.encode("utf-8"))


class _Urls:
    """The picked items' current baseUrls, re-listed when they near their 60-minute lifetime or when Google refuses
    one (403/404/410)."""

    def __init__(self, owner: "GooglePhotos", flow: _Flow, cancel: threading.Event):
        self._owner, self._flow, self._cancel = owner, flow, cancel
        self.by_id: dict[str, _Item] | None = None
        self.listed_at = owner._clock()
        self.relists = 0

    def current(self, item: _Item) -> _Item | None:
        if self._owner._clock() - self.listed_at >= BASEURL_REFRESH:
            self.refresh()
        if self.by_id is None:
            return item
        return self.by_id.get(item.id)

    def refresh(self) -> None:
        items, _, _ = self._owner._list(self._flow, self._cancel)
        self.by_id = {it.id: it for it in items}
        self.listed_at = self._owner._clock()
        self.relists += 1


class GooglePhotos:
    """One per running app. Thread-safe: `callback` runs on an HTTP thread while `pick` runs in the import job.

    Seams for tests (never from a request): `endpoints`, `clock` (monotonic seconds), `min_poll`, `retry_delay`,
    `disk_free(path) -> bytes`, `tick` (how often a wait looks at cancel), `ssl_context`."""

    def __init__(self, client: Client, *, endpoints: Endpoints = GOOGLE, clock: Callable[[], float] = time.monotonic,
                 min_poll: float = 1.0, retry_delay: float = 1.0, disk_free: Callable[[str], int] | None = None,
                 tick: float = 0.2, ssl_context: ssl.SSLContext | None = None):
        self._client = client
        self._ep = endpoints
        self._clock = clock
        self._min_poll = float(min_poll)
        self._retry_delay = float(retry_delay)
        self._disk_free = disk_free or (lambda p: shutil.disk_usage(p).free)
        self._tick = float(tick)
        self._lock = threading.Lock()
        self._flow: _Flow | None = None
        handlers: list = [_Redirects(), urllib.request.HTTPSHandler(context=ssl_context or tls_context())]
        if not endpoints.https_only:
            handlers.append(urllib.request.ProxyHandler({}))  # a loopback test stub is never reached through a proxy
        self._opener = urllib.request.build_opener(*handlers)

    @classmethod
    def from_data_dir(cls, data_dir: str, bundle_dir: str | None = None, **kwargs) -> "GooglePhotos | None":
        """The feature, or None when no client file is installed."""
        client = load_client(data_dir, bundle_dir)
        return cls(client, **kwargs) if client else None

    # --- 1. sign-in ---

    def start(self, port: int) -> dict:
        """Begin a sign-in; returns `{"auth_url"}` for the system browser. A sign-in still waiting for its callback
        is superseded (its pick fails with google_failed)."""
        if not isinstance(port, int) or isinstance(port, bool) or not 0 < port < 65536:
            raise ValueError("port must be the server's TCP port")
        verifier = secrets.token_urlsafe(64)  # 86 characters of [A-Za-z0-9_-], inside RFC 7636's 43..128
        flow = _Flow(state=secrets.token_urlsafe(32), verifier=verifier,
                     redirect_uri=f"http://127.0.0.1:{port}{CALLBACK_PATH}", created=self._clock())
        query = urllib.parse.urlencode({
            "client_id": self._client.client_id,
            "redirect_uri": flow.redirect_uri,
            "response_type": "code",
            "scope": SCOPE,
            "state": flow.state,
            "code_challenge": pkce_challenge(verifier),
            "code_challenge_method": "S256",
        })
        with self._lock:
            old, self._flow = self._flow, flow
            if old is not None and not old.used and not old.closed:
                old.used = True
                old.error = "Another Google Photos selection was started."
                old.ready.set()
        log.info("google: sign-in started")
        return {"auth_url": f"{self._ep.auth}?{query}"}

    def callback(self, query: Mapping) -> CallbackResult:
        """GET /oauth/google. Accepted only for the pending sign-in's `state` (constant-time compare, single use,
        10 minutes); then exchanges the code, creates the Picker session and redirects to Google's picker."""
        state = _one(query, "state")
        with self._lock:
            flow = self._flow
            if (flow is None or flow.used or flow.closed or state is None
                    or not hmac.compare_digest(state.encode("utf-8"), flow.state.encode("utf-8"))):
                log.warning("google: callback refused (no matching sign-in)")
                return _page(403, "invalid")
            flow.used = True
            if self._clock() - flow.created > STATE_TTL:
                flow.error = "The Google sign-in took too long."
                flow.ready.set()
                log.warning("google: callback refused (sign-in expired)")
                return _page(403, "invalid")

        code, err = _one(query, "code"), _one(query, "error")
        if err or not code:
            reason = err if err and _ERROR_CODE_RE.match(err) else "no_code"
            log.info("google: sign-in not granted (%s)", reason)
            flow.error = "Access to Google Photos was not granted."
            flow.ready.set()
            return _page(200, "denied")
        try:
            token, refresh = self._exchange_code(flow, code)
            session = self._create_session(token)
        except GoogleError as exc:
            flow.error = exc.detail
            flow.ready.set()
            return _page(200, "failed")

        with self._lock:
            closed = flow.closed
            if not closed:
                flow.token, flow.refresh = token, refresh
                flow.session_id = session["id"]
                flow.poll_interval = session["poll"]
                flow.deadline = self._clock() + session["timeout"]
        if closed:  # the pick was cancelled while we were talking to Google: undo what we created
            self._delete_session(session["id"], token)
            return _page(200, "failed")
        flow.ready.set()
        log.info("google: picker session created")
        return CallbackResult(302, session["picker_uri"].rstrip("/") + "/autoclose")

    def _exchange_code(self, flow: _Flow, code: str) -> tuple[str, str | None]:
        if len(code) > 2048:
            raise GoogleError("google_failed", "Google sent an unusable sign-in code.")
        try:
            data = self._call("POST", self._ep.token, form={
                "code": code, "client_id": self._client.client_id, "client_secret": self._client.client_secret,
                "redirect_uri": flow.redirect_uri, "grant_type": "authorization_code", "code_verifier": flow.verifier,
            })
        except _HttpFailure as exc:
            log.warning("google: token exchange failed: HTTP %s %s", exc.status, exc.reason)
            raise GoogleError("google_failed", "Google refused the sign-in.") from None
        return self._take_token(data)

    def _take_token(self, data: dict) -> tuple[str, str | None]:
        token = data.get("access_token")
        if not isinstance(token, str) or not _TOKEN_RE.match(token):
            raise GoogleError("google_failed", "Google sent no usable access token.")
        scope = data.get("scope")
        if isinstance(scope, str) and SCOPE not in scope.split():
            raise GoogleError("google_failed", "Access to Google Photos was not granted.")
        # Not asked for (no access_type=offline), but Google gives installed apps one anyway: kept in memory for
        # this pick only, so a selection that downloads for more than the token's hour can finish.
        refresh = data.get("refresh_token")
        refresh = refresh if isinstance(refresh, str) and _TOKEN_RE.match(refresh) else None
        return token, refresh

    def _create_session(self, token: str) -> dict:
        try:
            data = self._call("POST", f"{self._ep.picker}/sessions", token=token,
                              body={"pickingConfig": {"maxItemCount": str(MAX_ITEMS)}})
        except _HttpFailure as exc:
            log.warning("google: session create failed: HTTP %s %s", exc.status, exc.reason)
            raise GoogleError("google_failed", "Google Photos did not open a selection.") from None
        sid, uri = data.get("id"), data.get("pickerUri")
        if not isinstance(sid, str) or not _ID_RE.match(sid):
            raise GoogleError("google_failed", "Google Photos sent an unusable session.")
        if not self._ep.picker_ok(uri):
            log.warning("google: picker URI refused (unexpected host or scheme)")
            self._delete_session(sid, token)
            raise GoogleError("google_failed", "Google Photos sent an unexpected address.")
        poll, timeout = self._polling(data.get("pollingConfig"))
        return {"id": sid, "picker_uri": uri, "poll": poll, "timeout": timeout}

    def _polling(self, config) -> tuple[float, float]:
        config = config if isinstance(config, dict) else {}
        interval = parse_duration(config.get("pollInterval"))
        timeout = parse_duration(config.get("timeoutIn"))
        interval = DEFAULT_POLL if interval is None else interval
        timeout = DEFAULT_PICK_TIMEOUT if timeout is None else timeout
        return min(max(interval, self._min_poll), MAX_POLL), min(timeout, MAX_PICK_TIMEOUT)

    # --- 2. the pick (runs in the import job) ---

    def pick(self, dest: str, progress: Callable[[str | None, int, int], None] | None = None,
             cancel: threading.Event | None = None, *, include_videos: bool = False) -> dict:
        """Wait for the sign-in begun by `start`, wait for the user's Done, download the picked items into `dest`
        (an existing folder the caller created: the import root). Phases: "pick" (0/0, the user is in the browser),
        then "download" (done/total over the picked items).

        Returns {"selected", "written", "skipped", "videos_skipped", "failed", "bytes", "truncated"}.
        Raises Cancelled, or GoogleError (google_failed, disk_full); either way the files it wrote are removed.
        The session is deleted and the token forgotten whatever happens."""
        progress = progress or (lambda phase, done, total: None)
        cancel = cancel or threading.Event()
        with self._lock:
            flow = self._flow
        if flow is None or flow.closed:
            raise GoogleError("google_failed", "No Google sign-in was started.")
        written: list[str] = []
        try:
            if not os.path.isdir(dest):
                raise GoogleError("google_failed", "The import folder is missing.")
            progress("pick", 0, 0)
            self._wait_for_sign_in(flow, cancel)
            self._wait_for_selection(flow, cancel)
            items, truncated, bad = self._list(flow, cancel)
            result = self._download_all(flow, items, dest, progress, cancel, include_videos, written)
            result["failed"] += bad
            result["skipped"] += bad
            result["selected"] = len(items) + bad
            result["truncated"] = truncated
            if result["written"] == 0 and result["failed"]:
                raise GoogleError("google_failed", "None of the selected items could be downloaded.")
            log.info("google: pick done: %d written, %d videos skipped, %d failed%s", result["written"],
                     result["videos_skipped"], result["failed"], " (capped at 2000)" if truncated else "")
            return result
        except BaseException:
            self._remove(written)
            raise
        finally:
            self._finish(flow)

    def _wait_for_sign_in(self, flow: _Flow, cancel: threading.Event) -> None:
        deadline = flow.created + STATE_TTL
        while not flow.ready.wait(self._tick):
            if cancel.is_set():
                raise Cancelled()
            if self._clock() > deadline:
                raise GoogleError("google_failed", "The Google sign-in was not completed in time.")
        if cancel.is_set():
            raise Cancelled()
        if flow.error or not flow.session_id:
            raise GoogleError("google_failed", flow.error or "The Google sign-in failed.")

    def _wait_for_selection(self, flow: _Flow, cancel: threading.Event) -> None:
        url = f"{self._ep.picker}/sessions/{urllib.parse.quote(flow.session_id, safe='')}"
        while True:
            if cancel.wait(flow.poll_interval):
                raise Cancelled()
            data = self._api(flow, "GET", url, cancel, what="session poll", retries=5)
            if data.get("mediaItemsSet") is True:
                return
            if "pollingConfig" in data:
                poll, timeout = self._polling(data.get("pollingConfig"))
                flow.poll_interval = poll
                flow.deadline = min(flow.deadline or float("inf"), self._clock() + timeout)
            if flow.deadline is not None and self._clock() >= flow.deadline:
                raise GoogleError("google_failed", "No photos were selected in Google Photos in time.")

    def _list(self, flow: _Flow, cancel: threading.Event) -> tuple[list[_Item], bool, int]:
        """All picked items, at most MAX_ITEMS: (items, truncated, unusable items)."""
        items: list[_Item] = []
        seen: set[str] = set()
        page_token: str | None = None
        truncated, bad = False, 0
        for _ in range(MAX_PAGES):
            if cancel.is_set():
                raise Cancelled()
            q = {"sessionId": flow.session_id, "pageSize": str(PAGE_SIZE)}
            if page_token:
                q["pageToken"] = page_token
            data = self._api(flow, "GET", f"{self._ep.picker}/mediaItems?{urllib.parse.urlencode(q)}", cancel,
                             what="media list", retries=MAX_ATTEMPTS)
            raw = data.get("mediaItems", [])
            if not isinstance(raw, list):
                raise GoogleError("google_failed", "Google Photos sent an unusable list.")
            for entry in raw:
                item = _parse_item(entry)
                if item is None:
                    bad += 1
                    continue
                if item.id in seen:
                    continue
                if len(items) >= MAX_ITEMS:
                    truncated = True
                    break
                items.append(item)
                seen.add(item.id)
            nxt = data.get("nextPageToken")
            if truncated or not isinstance(nxt, str) or not nxt or nxt == page_token or len(nxt) > 4096:
                break
            page_token = nxt
        return items, truncated, bad

    def _download_all(self, flow, items, dest, progress, cancel, include_videos, written) -> dict:
        result = {"written": 0, "skipped": 0, "videos_skipped": 0, "failed": 0, "bytes": 0}
        urls = _Urls(self, flow, cancel)
        total = len(items)
        consecutive = 0
        progress("download", 0, total)
        for i, item in enumerate(items):
            if cancel.is_set():
                raise Cancelled()
            if item.is_video and (not include_videos or item.status != "READY"):
                result["videos_skipped"] += 1
                result["skipped"] += 1
            else:
                if self._disk_free(dest) < DISK_RESERVE:
                    raise GoogleError("disk_full", "The disk is almost full.")
                path, size = self._download_one(flow, item, dest, cancel, urls)
                if path is None:
                    result["failed"] += 1
                    result["skipped"] += 1
                    consecutive += 1
                    if consecutive >= MAX_CONSECUTIVE_FAILURES:
                        raise GoogleError("google_failed", "Downloads from Google Photos keep failing.")
                else:
                    written.append(path)
                    result["written"] += 1
                    result["bytes"] += size
                    consecutive = 0
            progress("download", i + 1, total)
        return result

    def _download_one(self, flow: _Flow, item: _Item, dest: str, cancel: threading.Event,
                      urls: _Urls) -> tuple[str | None, int]:
        relisted = refreshed = False
        attempt = 0
        while True:
            attempt += 1
            current = urls.current(item)
            if current is None:  # no longer in the session after a re-list
                return None, 0
            if not self._ep.media_ok(current.base_url):
                log.warning("google: media URL refused (unexpected host or scheme)")
                return None, 0
            url = current.base_url + ("=dv" if current.is_video else "=d")
            req = urllib.request.Request(url, headers={"Authorization": f"Bearer {flow.token}"})
            req.albumist_redirect_ok = self._ep.media_ok
            try:
                with self._opener.open(req, timeout=MEDIA_TIMEOUT) as resp:
                    return self._save(resp, current, dest, cancel)
            except urllib.error.HTTPError as exc:
                code = exc.code
                exc.close()
                if code == 401 and not refreshed and flow.refresh:
                    self._refresh_token(flow)
                    refreshed = True
                    continue
                if code == 401:
                    raise GoogleError("google_failed", "Google ended the access to Google Photos.") from None
                if code in (403, 404, 410) and not relisted:
                    urls.refresh()  # an expired baseUrl: ask the session for fresh ones and try once more
                    relisted = True
                    continue
                if (code == 429 or code >= 500) and attempt < MAX_ATTEMPTS:
                    self._backoff(attempt, cancel)
                    continue
                log.warning("google: download failed: HTTP %s", code)
                return None, 0
            except _Skip as exc:
                log.warning("google: download skipped: %s", exc)
                return None, 0
            except (_Retry, urllib.error.URLError, OSError, http.client.HTTPException) as exc:
                if attempt < MAX_ATTEMPTS:
                    self._backoff(attempt, cancel)
                    continue
                log.warning("google: download failed: %s", type(exc).__name__)
                return None, 0

    def _save(self, resp, item: _Item, dest: str, cancel: threading.Event) -> tuple[str, int]:
        """Stream one response into `dest` under a temporary name, then give it its final name. Write errors become
        GoogleError (disk_full / google_failed) so they are never retried as network errors."""
        ctype = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype.startswith("text/") or ctype in ("application/json", "application/xml"):
            raise _Skip(f"not a media file ({ctype})")
        cap = MAX_VIDEO_BYTES if item.is_video else MAX_PHOTO_BYTES
        length = resp.headers.get("Content-Length")
        length = int(length) if length and length.strip().isdigit() else None
        if length is not None and length > cap:
            raise _Skip("file too large")
        name = file_name(item.filename, ctype, item.mime, item.is_video, fallback=f"google-{item.id[:12]}")
        tmp = os.path.join(dest, f".albumist-{secrets.token_hex(8)}.part")
        try:
            fh = open(tmp, "xb")
        except OSError as exc:
            raise _write_error(exc) from None
        try:
            size = 0
            with fh:
                while True:
                    if cancel.is_set():
                        raise Cancelled()
                    chunk = resp.read(CHUNK)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > cap:
                        raise _Skip("file too large")
                    try:
                        fh.write(chunk)
                    except OSError as exc:
                        raise _write_error(exc) from None
            if size == 0 or (length is not None and size != length):
                raise _Retry("incomplete download")
            final = paths.unique_file(os.path.join(dest, name))
            try:
                os.rename(tmp, final)
            except OSError as exc:
                raise _write_error(exc) from None
        except BaseException:
            _unlink(tmp)
            raise
        if item.created is not None:
            try:  # our own new file: its date stands in for a missing EXIF date (dates: "file")
                os.utime(final, (item.created, item.created))
            except (OSError, OverflowError, ValueError):
                log.debug("google: could not set a file date")
        return final, size

    def _backoff(self, attempt: int, cancel: threading.Event) -> None:
        if cancel.wait(self._retry_delay * attempt):
            raise Cancelled()

    def _remove(self, written: list[str]) -> None:
        for path in written:
            _unlink(path)
        written.clear()

    def _finish(self, flow: _Flow) -> None:
        with self._lock:
            flow.closed = True
            flow.used = True
            sid, token = flow.session_id, flow.token
            if self._flow is flow:
                self._flow = None
        if sid and token:
            try:
                self._delete_session(sid, token, flow)
            except Exception:  # noqa: BLE001 - the pick's own outcome matters more than this clean-up
                log.warning("google: could not delete the picker session", exc_info=True)
        flow.drop_tokens()
        flow.ready.set()

    def _delete_session(self, sid: str, token: str, flow: _Flow | None = None) -> None:
        url = f"{self._ep.picker}/sessions/{urllib.parse.quote(sid, safe='')}"
        try:
            self._call("DELETE", url, token=token)
        except _HttpFailure as exc:
            if exc.status == 401 and flow is not None and flow.refresh:
                try:
                    self._refresh_token(flow)
                    self._call("DELETE", url, token=flow.token)
                    return
                except (_HttpFailure, GoogleError):
                    pass
            log.warning("google: session delete failed: HTTP %s %s", exc.status, exc.reason)

    # --- HTTP ---

    def _refresh_token(self, flow: _Flow) -> None:
        if not flow.refresh:
            raise GoogleError("google_failed", "Google ended the access to Google Photos.")
        try:
            data = self._call("POST", self._ep.token, form={
                "grant_type": "refresh_token", "refresh_token": flow.refresh,
                "client_id": self._client.client_id, "client_secret": self._client.client_secret,
            })
        except _HttpFailure as exc:
            log.warning("google: token refresh failed: HTTP %s %s", exc.status, exc.reason)
            flow.refresh = None
            raise GoogleError("google_failed", "Google ended the access to Google Photos.") from None
        token, refresh = self._take_token(data)
        flow.token = token
        if refresh:
            flow.refresh = refresh

    def _api(self, flow: _Flow, method: str, url: str, cancel: threading.Event, *, what: str,
             retries: int) -> dict:
        """A Picker API call with the flow's token: one token refresh on 401, retries with backoff on network errors,
        429 and 5xx."""
        refreshed = False
        attempt = 0
        while True:
            attempt += 1
            try:
                return self._call(method, url, token=flow.token)
            except _HttpFailure as exc:
                if exc.status == 401 and not refreshed and flow.refresh:
                    self._refresh_token(flow)
                    refreshed = True
                    continue
                if (exc.status == 0 or exc.status == 429 or exc.status >= 500) and attempt < retries:
                    self._backoff(attempt, cancel)
                    continue
                log.warning("google: %s failed: HTTP %s %s", what, exc.status, exc.reason)
                raise GoogleError("google_failed", "Google Photos did not answer as expected.") from None

    def _call(self, method: str, url: str, *, token: str | None = None, form: dict | None = None,
              body: dict | None = None) -> dict:
        headers = {"Accept": "application/json"}
        data = None
        if form is not None:
            data = urllib.parse.urlencode(form).encode("ascii")
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with self._opener.open(req, timeout=API_TIMEOUT) as resp:
                raw = resp.read(MAX_JSON + 1)
        except urllib.error.HTTPError as exc:
            reason = _error_reason(exc)
            exc.close()
            raise _HttpFailure(exc.code, reason) from None
        except (urllib.error.URLError, OSError, http.client.HTTPException, ValueError) as exc:
            raise _HttpFailure(0, type(exc).__name__) from None
        if len(raw) > MAX_JSON:
            raise _HttpFailure(0, "too_large")
        if not raw.strip():
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError, RecursionError):
            raise _HttpFailure(0, "bad_json") from None
        if not isinstance(parsed, dict):
            raise _HttpFailure(0, "bad_json")
        return parsed


def _write_error(exc: OSError) -> GoogleError:
    if exc.errno in (errno.ENOSPC, getattr(errno, "EDQUOT", -1)):
        return GoogleError("disk_full", "The disk is full.")
    log.warning("google: could not write a download: %s", exc.strerror or type(exc).__name__)
    return GoogleError("google_failed", "A downloaded file could not be saved.")


def _unlink(path: str) -> None:
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    except OSError as exc:
        log.warning("google: could not remove a partial download: %s", exc.strerror or type(exc).__name__)
