"""Albumist's local HTTP server: JSON API, the bundled UI, photo thumbnails/previews, background jobs.

Security model (single local user; protect against other web pages and other local users):
- Binds 127.0.0.1 only, and every request must carry `Host: 127.0.0.1:<port>` or `localhost:<port>`
  (stops DNS rebinding).
- Every /api/* and /img/* request carries the per-run token: header `X-Albumist-Token`, or `?t=` on GET only
  (so <img src> works; a mutation always needs the header, which a cross-origin page cannot send without a CORS
  preflight we never approve). The token is injected into index.html, which other origins cannot read.
- No client string is used as a file path except the photo folders of an album (at creation or added later), an
  export destination folder and a video file, all validated in project.py. Photos and thumbnails are addressed by
  server-generated ids only; static files by an allow-list of the names actually shipped in albumist/web. "Add from
  cloud" (cloud_api.py) takes no path at all: its sources and picked archives are server-held ids.
- The one route without the token is GET /oauth/google (Google's sign-in redirect in the system browser cannot carry
  it): it answers only while a Google client is installed, and only the pending sign-in's one-time `state`.
- Errors returned to the client are `{"error": key, "detail": short English}`; the full error goes to the log.
"""

from __future__ import annotations

import copy
import hmac
import inspect
import io
import json
import logging
import os
import re
import secrets
import socketserver
import subprocess
import sys
import threading
import urllib.parse
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from . import __version__, cloud_api, datefix, paths
from .project import (
    MAX_FOLDERS,
    PHOTO_ID_RE,
    NothingToUndo,
    ProjectNotFound,
    ProjectStore,
    StaleVersion,
    StoreError,
    clean_name,
    empty_pages,
    folder_key,
    libraries_of,
    now_iso,
    validate_export_dest,
    validate_library,
    validate_video_dest,
)

log = logging.getLogger("albumist.server")

MAX_BODY = 1_000_000
THUMB_WORKERS = 4
TOKEN_HEADER = "X-Albumist-Token"

OPS = frozenset({"swap", "place", "place_by_date", "unplace", "exclude", "include", "compact", "set_cell",
                 "insert_side", "remove_side"})
CUSTOM_FORMAT_FIELDS = {
    "kind": (str,), "page_w": (int, float), "page_h": (int, float), "rows": (int,), "cols": (int,),
    "slot_w": (int, float), "slot_h": (int, float), "margin": (int, float), "gap": (int, float),
    "sides": (int,), "allow_two": (bool,), "dpi": (int,), "bleed": (int, float),
}
# formats.from_standard's arguments: (types, required). A missing optional one is passed as None (the per-kind default)
# or left out (allow_two, dpi, bleed keep from_standard's own defaults).
STANDARD_FORMAT_FIELDS = {
    "kind": ((str,), True), "size_id": ((str,), True), "template": ((str,), True),
    "orientation": ((str, type(None)), False), "margin": ((int, float, type(None)), False),
    "gap": ((int, float, type(None)), False), "capacity": ((int, type(None)), False),
    "allow_two": ((bool,), False), "dpi": ((int,), False), "bleed": ((int, float), False),
}
# The Photo fields the client may see (library.py may keep more internally; never an absolute path). taken,
# date_source and date_prec are the EFFECTIVE date (the album's date fixes applied); a corrected photo also carries
# its raw values in taken_orig / source_orig / prec_orig (SPEC §12.2).
PHOTO_FIELDS = ("id", "lib", "rel", "name", "folder", "w", "h", "orient", "taken", "date_source", "size", "mtime",
                "dup_of", "camera", "date_prec", "taken_raw", "taken_orig", "source_orig", "prec_orig", "group")

STATIC_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\.(?:js|mjs|css|svg|png|ico|woff2?|json|webp)$")
STATIC_MIME = {
    ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
    ".woff2": "font/woff2", ".woff": "font/woff", ".json": "application/json; charset=utf-8",
    ".webp": "image/webp",
}
IMG_PATH_RE = re.compile(r"^/img/(thumb|full)/([^/]+)/([^/]+)$")
FRAME_PATH_RE = re.compile(r"^/img/frame/([^/]+)/([0-9]{1,9})$")
FRAME_WIDTH_DEFAULT, FRAME_WIDTH_MIN, FRAME_WIDTH_MAX = 960, 160, 1920
FRAME_QUALITY = 85
FRAME_RENDERS = 2  # preview frames rendered at once (each decodes photos at video size): bounds CPU and memory
# Decoded photos kept for the slideshow, in pixels (3 bytes each): the preview frames share one cache across albums,
# a video render gets its own for its duration.
FRAME_CACHE_PIXELS = 40_000_000
VIDEO_CACHE_PIXELS = 80_000_000

# Inline <script> is never allowed. Inline styles are (the UI sets sizes and crop positions per slot).
PAGE_CSP = ("default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; "
            "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; "
            "frame-ancestors 'none'")
DATA_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox"
_TOKEN_IN_TEXT = re.compile(r"([?&](?:t|code|state)=)[^&\s'\"]*")  # the run token; Google's one-time sign-in values


class ApiError(Exception):
    def __init__(self, status: int, key: str, detail: str, **extra: Any):
        super().__init__(detail)
        self.status, self.key, self.detail, self.extra = status, key, detail, extra


class JobError(Exception):
    def __init__(self, key: str, detail: str):
        super().__init__(detail)
        self.key, self.detail = key, detail


class JobCancelled(Exception):
    """A job stopped because the user cancelled it (state "cancelled", no error)."""


class PickerUnavailable(Exception):
    """Raised by a folder-picker callback when no native dialog can be shown (the UI then shows a text field)."""


class ImageCache:
    """Least-recently-used decoded images, bounded by their total pixel count (the newest image is always kept, so
    one photo larger than the budget still works). Thread-safe; two threads asking for the same missing image may
    both decode it, which costs time but never correctness."""

    def __init__(self, max_pixels: int):
        self.max_pixels = int(max_pixels)
        self._items: OrderedDict = OrderedDict()
        self._pixels = 0
        self._lock = threading.Lock()

    def get(self, key, make: Callable[[], Any]):
        with self._lock:
            hit = self._items.get(key)
            if hit is not None:
                self._items.move_to_end(key)
                return hit
        img = make()
        size = img.width * img.height
        with self._lock:
            old = self._items.pop(key, None)
            if old is not None:
                self._pixels -= old.width * old.height
            self._items[key] = img
            self._pixels += size
            while self._pixels > self.max_pixels and len(self._items) > 1:
                _, dropped = self._items.popitem(last=False)
                self._pixels -= dropped.width * dropped.height
        return img

    def drop(self, match: Callable[[Any], bool]) -> None:
        with self._lock:
            for key in [k for k in self._items if match(k)]:
                self._pixels -= self._items[key].width * self._items[key].height
                del self._items[key]

    @property
    def pixels(self) -> int:
        with self._lock:
            return self._pixels


def _store_error_status(exc: StoreError) -> int:
    if isinstance(exc, ProjectNotFound) or exc.key == "photo_not_found":
        return 404
    if isinstance(exc, StaleVersion):
        return 409
    return 400


def _takes(fn: Callable, name: str) -> bool:
    """True when `fn` accepts the keyword `name` (a test's stand-in for a module function may predate it)."""
    try:
        return name in inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False


def default_opener(path: str) -> None:
    """Show a folder in Finder / Explorer / the desktop's file manager. argv list, no shell."""
    if sys.platform == "win32":
        # ShellExecute, not `explorer <path>`: explorer.exe splits its command line at commas (its own /select,
        # /root, syntax), so a folder such as "Vară, mare" would open the wrong place.
        os.startfile(os.path.normpath(path))  # noqa: S606 - a folder path the server chose, no shell, no arguments
        return
    if sys.platform == "darwin":
        argv = ["open", path]
    else:
        argv = ["xdg-open", path]
    subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     close_fds=True)


# ---------- background jobs ----------

class Job:
    """A background task. `done`/`total` count within the current `phase` and restart with each phase, so the UI can
    show "phase: done of total" (scan: index -> thumbs -> arrange; export: export)."""

    def __init__(self, kind: str):
        self.kind = kind
        self.cancel = threading.Event()  # set by a cancel request; the video render watches it
        self.state = "running"
        self.phase = ""
        self.done = 0
        self.total = 0
        self.result: dict | None = None
        self.error: str | None = None
        self.detail: str | None = None
        self._lock = threading.Lock()

    def progress(self, phase: str | None, done: int, total: int) -> None:
        """Set the phase and its counters together: a poll never sees one phase's name with another's numbers."""
        with self._lock:
            if phase is not None:
                self.phase = phase
            self.done, self.total = int(done), int(total)

    def status(self) -> dict:
        with self._lock:
            return {"state": self.state, "phase": self.phase, "done": self.done, "total": self.total,
                    "result": self.result, "error": self.error, "detail": self.detail}


# ---------- the application (everything except HTTP framing) ----------

class App:
    def __init__(self, data_dir: str, *, library=None, formats=None, layout=None, render=None, video=None,
                 pick_folder: Callable[..., str | None] | None = None,
                 pick_save_file: Callable[..., str | None] | None = None,
                 pick_files: Callable[..., list[str] | None] | None = None,
                 opener: Callable[[str], None] | None = None,
                 focus: Callable[[], None] | None = None,
                 web_dir: str | None = None, token: str | None = None):
        if library is None:
            from . import library  # noqa: F811 - real modules unless a test injects fakes
        if formats is None:
            from . import formats  # noqa: F811
        if layout is None:
            from . import layout  # noqa: F811
        if render is None:
            from . import render  # noqa: F811
        self.library, self.formats, self.layout, self.render = library, formats, layout, render
        self._video = video  # imported on first use: PyAV is heavy and only the slideshow needs it
        self.data_dir = os.path.abspath(data_dir)
        os.makedirs(self.data_dir, mode=0o700, exist_ok=True)
        self.store = ProjectStore(self.data_dir)
        self.token = token or secrets.token_hex(32)
        self.web_dir = web_dir or paths.web_dir()
        self.pick_folder = pick_folder
        self.pick_save_file = pick_save_file
        self.pick_files = pick_files  # "Add from cloud": the native multi-file dialog for archives (cloud_api)
        self.opener = opener or default_opener
        self.focus = focus
        self.port: int | None = None
        self._jobs: dict[tuple[str, str], Job] = {}
        self._jobs_lock = threading.Lock()
        self._dialog_lock = threading.Lock()
        self._index_cache: dict[str, tuple[tuple[int, int], dict]] = {}
        self._project_cache: dict[str, tuple[tuple[int, int, int], dict]] = {}
        self._filtered: dict[str, tuple[dict, frozenset, dict]] = {}  # (index dict it came from, keys, result)
        self._overlaid: dict[str, tuple[dict, str, dict]] = {}  # (raw album photos, fixes digest, effective photos)
        self._dates: dict[str, tuple[dict, str, dict]] = {}     # (raw album photos, fixes digest, dates panel model)
        self._cache_lock = threading.Lock()
        self._gen_locks: dict[str, threading.Lock] = {}
        self._frame_images = ImageCache(FRAME_CACHE_PIXELS)
        self._frame_slots = threading.BoundedSemaphore(FRAME_RENDERS)
        # Video files being encoded (paths.file_key): nothing is at the name until the render renames its temp file
        # into place, so without this two albums encoding at once would both pick the same free name.
        self._video_dests: set[str] = set()
        self._video_dests_lock = threading.Lock()

    @property
    def video(self):
        if self._video is None:
            try:
                from . import video as module
            except ImportError:
                log.exception("the video module cannot be loaded")
                raise ApiError(500, "video_unavailable", "Video support is not available in this build.") from None
            self._video = module
        return self._video

    @video.setter
    def video(self, module) -> None:
        self._video = module

    # --- request checks ---

    def host_ok(self, host: str | None) -> bool:
        if not host or self.port is None:
            return False
        return host.strip().lower() in (f"127.0.0.1:{self.port}", f"localhost:{self.port}")

    def token_ok(self, header: str | None, query: str | None) -> bool:
        given = header if header else query
        if not given:
            return False
        return hmac.compare_digest(given.encode("utf-8", "replace"), self.token.encode("ascii"))

    # --- index.html and static files ---

    def index_html(self) -> bytes:
        try:
            with open(os.path.join(self.web_dir, "index.html"), encoding="utf-8") as fh:
                html = fh.read()
        except FileNotFoundError:
            raise ApiError(500, "ui_missing", "The user interface files are missing.") from None
        html = html.replace("__VERSION__", __version__)
        if "__TOKEN__" in html:
            html = html.replace("__TOKEN__", self.token)
        else:
            meta = f'<meta name="albumist-token" content="{self.token}">'
            html, n = re.subn(r"(<head[^>]*>)", lambda m: m.group(1) + meta, html, count=1, flags=re.I)
            if not n:
                html = meta + html
        return html.encode("utf-8")

    def static_file(self, name: str) -> str | None:
        """The shipped file for `name`, or None. The path is built from a directory listing, never from `name`."""
        if not STATIC_NAME_RE.match(name):
            return None
        try:
            shipped = {n for n in os.listdir(self.web_dir) if STATIC_NAME_RE.match(n)}
        except FileNotFoundError:
            return None
        if name not in shipped:
            return None
        path = os.path.join(self.web_dir, name)
        return path if os.path.isfile(path) else None

    # --- cached project data ---

    def project_cached(self, pid: str) -> dict:
        """project.json, re-read only when the file changed. Read-only for callers (it is shared)."""
        path = os.path.join(self.store.project_dir(pid), "project.json")
        try:
            st = os.stat(path)
        except FileNotFoundError:
            raise ProjectNotFound(pid) from None
        key = (st.st_mtime_ns, st.st_size, st.st_ino)
        with self._cache_lock:
            hit = self._project_cache.get(pid)
            if hit and hit[0] == key:
                return hit[1]
        project = self.store.load(pid)
        with self._cache_lock:
            self._project_cache[pid] = (key, project)
        return project

    def index_photos(self, pid: str) -> dict:
        """Every entry of the project's library index (id -> Photo), including photos of a folder removed since the
        last scan. Read-only for callers: it is shared through a cache."""
        path = self.store.index_path(pid)
        try:
            st = os.stat(path)
        except FileNotFoundError:
            return {}
        key = (st.st_mtime_ns, st.st_size)
        with self._cache_lock:
            hit = self._index_cache.get(pid)
            if hit and hit[0] == key:
                return hit[1]
        index = self.store.load_index(pid)
        photos = index["photos"] if index else {}
        for photo in photos.values():  # an index written before photos named their folder: the first folder
            if isinstance(photo, dict) and not isinstance(photo.get("lib"), str):
                photo["lib"] = ""
        with self._cache_lock:
            self._index_cache[pid] = (key, photos)
        return photos

    def raw_photos(self, pid: str, project: dict | None = None) -> dict:
        """The album's photos with their RAW dates (id -> Photo): the index entries of the folders the album has now.
        Read-only for callers. `project` (when the caller holds a fresher one) decides which folders count."""
        raw = self.index_photos(pid)
        if not raw:
            return raw
        if project is None:
            project = self.project_cached(pid)
        keys = frozenset(lib["key"] for lib in libraries_of(project))
        with self._cache_lock:
            hit = self._filtered.get(pid)
            if hit and hit[0] is raw and hit[1] == keys:
                return hit[2]
        filtered = self.filter_photos(raw, keys)
        with self._cache_lock:
            self._filtered[pid] = (raw, keys, filtered)
        return filtered

    def photos(self, pid: str, project: dict | None = None) -> dict:
        """The album's photos (id -> Photo) with the album's date fixes applied (datefix.apply): what every page,
        sort, export and video reads. Read-only for callers. Cached per raw photos and digest of the fixes, so a fix
        shows at once and an unchanged album costs nothing."""
        if project is None:
            project = self.project_cached(pid)
        raw = self.raw_photos(pid, project)
        if not raw:
            return raw
        fixes = project.get("date_fixes")
        digest = datefix.fixes_digest(fixes)
        if not digest:
            return raw
        with self._cache_lock:
            hit = self._overlaid.get(pid)
            if hit and hit[0] is raw and hit[1] == digest:
                return hit[2]
        out = datefix.apply(raw, fixes)
        with self._cache_lock:
            self._overlaid[pid] = (raw, digest, out)
        return out

    def roots(self, project: dict) -> dict[str, str]:
        """Folder key -> the display name of that photo folder (the outermost folder name a hint can come from)."""
        name = getattr(self.library, "folder_display_name", None) or (lambda p: os.path.basename(os.path.normpath(p)))
        return {lib["key"]: name(lib["path"]) for lib in libraries_of(project)}

    def dates_model(self, pid: str, project: dict | None = None) -> dict:
        """The dates panel (SPEC §12.6 GET …/dates), cached like the overlay."""
        if project is None:
            project = self.project_cached(pid)
        raw = self.raw_photos(pid, project)
        fixes = project.get("date_fixes")
        digest = datefix.fixes_digest(fixes) + "|" + json.dumps(self.roots(project), sort_keys=True)
        with self._cache_lock:
            hit = self._dates.get(pid)
            if hit and hit[0] is raw and hit[1] == digest:
                return hit[2]
        model = datefix.analyse(raw, fixes, self.roots(project))
        with self._cache_lock:
            self._dates[pid] = (raw, digest, model)
        return model

    def filter_photos(self, photos: dict, keys) -> dict:
        """The index entries of the folders in `keys`. A copy whose kept twin (dup_of) is in a folder left out is no
        longer a duplicate here: the copies of each such twin are decided again among themselves (the first in date
        order stays), so taking out the folder of the kept copy does not take the picture out of the album."""
        if all(p.get("lib", "") in keys for p in photos.values()):
            return photos
        kept = {i: p for i, p in photos.items() if p.get("lib", "") in keys}
        orphaned: dict[str, list[str]] = {}
        for i, p in kept.items():
            if p.get("dup_of") and p["dup_of"] not in kept:
                orphaned.setdefault(p["dup_of"], []).append(i)
        for ids in orphaned.values():  # shared index entries are never changed: the ones that move are copies
            ordered = self.layout.sort_ids(kept, ids)
            for i in ordered:
                kept[i] = dict(kept[i], dup_of=None if i == ordered[0] else ordered[0])
        return kept

    def _forget(self, pid: str) -> None:
        with self._cache_lock:
            self._index_cache.pop(pid, None)
            self._project_cache.pop(pid, None)
            self._filtered.pop(pid, None)
            self._overlaid.pop(pid, None)
            self._dates.pop(pid, None)
        self._frame_images.drop(lambda key: key[0] == pid)

    @staticmethod
    def photo_root(libs: list[dict], photo: dict) -> str | None:
        """The folder (path) holding `photo`, or None when the album no longer has its folder."""
        key = photo.get("lib", "") if isinstance(photo.get("lib", ""), str) else ""
        for lib in libs:
            if lib["key"] == key:
                return lib["path"]
        return None

    # --- images ---

    def image_bytes(self, kind: str, pid: str, photo_id: str) -> bytes:
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        if not PHOTO_ID_RE.match(photo_id):
            raise StoreError("photo_not_found", "No such photo.")
        project = self.project_cached(pid)
        photo = self.photos(pid, project).get(photo_id)
        root = self.photo_root(libraries_of(project), photo) if photo is not None else None
        if root is None:
            raise StoreError("photo_not_found", "No such photo.")
        if kind == "thumb":
            dest, make = self.store.thumb_path(pid, photo_id), self.library.make_thumb
        else:
            dest, make = self.store.preview_path(pid, photo_id), self.library.make_preview
        if not os.path.isfile(dest):
            with self._gen_lock(dest):
                if not os.path.isfile(dest):
                    try:
                        ok = make(root, photo, dest)
                    except Exception:
                        log.exception("making %s for %s/%s failed", kind, pid, photo_id)
                        ok = False
                    if not ok or not os.path.isfile(dest):
                        raise ApiError(404, "image_unavailable", "The photo could not be read.")
        with open(dest, "rb") as fh:
            return fh.read()

    def _gen_lock(self, key: str) -> threading.Lock:
        with self._cache_lock:
            lk = self._gen_locks.get(key)
            if lk is None:
                if len(self._gen_locks) > 2048:
                    self._gen_locks.clear()
                lk = self._gen_locks[key] = threading.Lock()
            return lk

    def photo_loader(self, libs: list[dict], photos: dict, cache: ImageCache, prefix: tuple = ()) -> Callable:
        """loader(photo_id, max_side) -> the photo upright, RGB, longest side at most max_side (None: full size),
        decoded through `cache` (bounded by pixels). Read-only for callers: cached images are shared. A photo that
        cannot be read raises (video.py then draws its placeholder and lists the photo in "missing")."""
        from PIL import Image

        def loader(photo_id: str, max_side: int | None = None):
            photo = photos.get(photo_id)
            if photo is None:
                raise KeyError(photo_id)
            side = int(max_side) if max_side else None

            def make():
                img = self.library.open_upright(self.library.resolve(libs, photo), max_side=side)
                if side and max(img.size) > side:
                    img.thumbnail((side, side), Image.Resampling.LANCZOS)
                return img
            return cache.get((*prefix, photo_id, side), make)
        return loader

    # --- helpers shared by handlers ---

    def lang(self) -> str:
        return self.store.get_settings()["lang"]

    def format_name(self, fmt: dict, lang: str) -> str:
        try:
            return self.formats.display_name(fmt, lang)
        except Exception:
            log.exception("display_name failed for format %r", fmt.get("id"))
            name = fmt.get("name")
            return name.get(lang) or name.get("en") or "" if isinstance(name, dict) else str(fmt.get("id", ""))

    def validated_format(self, fmt: Any) -> dict:
        if not isinstance(fmt, dict):
            raise ApiError(400, "bad_format", "format: must be an object", field="format")
        try:
            return self.formats.validate(copy.deepcopy(fmt))
        except ValueError as exc:
            raise self._format_error(exc) from None
        except (TypeError, KeyError, AttributeError) as exc:
            log.warning("format rejected: %r", exc)
            raise ApiError(400, "bad_format", "format: malformed", field="format") from None

    @staticmethod
    def _format_error(exc: Exception) -> ApiError:
        detail = str(exc)[:200] or "invalid format"
        field = detail.split(":", 1)[0].strip() if ":" in detail else "format"
        return ApiError(400, "bad_format", detail, field=field[:40])

    @staticmethod
    def version_of(body: dict) -> int:
        v = body.get("version")
        if not isinstance(v, int) or isinstance(v, bool):
            raise ApiError(400, "version_required", "The album version is missing.")
        return v

    @staticmethod
    def placed_ids(pages: list) -> list[str]:
        return [pid for page in pages for cell in page.get("slots", []) if cell for pid in cell.get("photos", [])]

    def eligible_ids(self, project: dict, photos: dict) -> list[str]:
        """Photos that belong in the album: not duplicates, not excluded. Date-sorted."""
        excluded = set(project.get("excluded") or [])
        ids = [i for i, p in photos.items() if not p.get("dup_of") and i not in excluded]
        return self.layout.sort_ids(photos, ids)

    @staticmethod
    def prune(state: dict, photos: dict) -> tuple[dict, int]:
        """Drop photo ids no longer in the library index. Returns (new state, number removed)."""
        removed = 0
        pages = []
        for page in state.get("pages") or []:
            slots = []
            for cell in page.get("slots", []):
                if cell:
                    kept = [i for i in cell.get("photos", []) if i in photos]
                    removed += len(cell.get("photos", [])) - len(kept)
                    cell = {**cell, "photos": kept} if kept else None
                slots.append(cell)
            pages.append({**page, "slots": slots})
        out = dict(state, pages=pages)
        for key in ("unplaced", "excluded"):
            if key in state and state[key] is not None:
                kept = [i for i in state[key] if i in photos]
                removed += len(state[key]) - len(kept)
                out[key] = kept
        return out, removed

    def _undo_fixer(self, pid: str) -> Callable[[dict], dict]:
        """Adapts a restored snapshot to today's library: photos that vanished are dropped, and photos a rescan found
        after the snapshot was taken go to unplaced (otherwise they sit in the index where no edit can reach them).
        The snapshot's own folder list decides which photos belong (undoing a folder removal brings them back), and its
        own date fixes how they sort (a snapshot older than v0.4 has none recorded: the album's current ones apply)."""
        raw = self.index_photos(pid)
        current = self.project_cached(pid)

        def fix(snap: dict) -> dict:
            if not raw:
                return snap
            libs = libraries_of(snap if isinstance(snap.get("libraries"), list) else current)
            fixes = snap.get("date_fixes") if "date_fixes" in snap else current.get("date_fixes")
            photos = datefix.apply(self.filter_photos(raw, {lib["key"] for lib in libs}), fixes)
            snap = self.prune(snap, photos)[0]
            assigned = set(self.placed_ids(snap.get("pages") or [])) | set(snap.get("unplaced") or []) \
                | set(snap.get("excluded") or [])
            orphans = [i for i, p in photos.items() if not p.get("dup_of") and i not in assigned]
            if orphans:
                snap["unplaced"] = self.layout.sort_ids(photos, list(snap.get("unplaced") or []) + orphans)
            return snap
        return fix

    def export_default(self, project: dict) -> str | None:
        return project.get("export_dir") or paths.default_export_dir(project["name"], libraries_of(project))

    def video_default(self, project: dict) -> str | None:
        """The remembered video file, else `<album name>.mp4` beside the album's print folder (in its parent, not
        inside it: a video in the print folder would push the next export into "<album> (2)")."""
        if project.get("video_path"):
            return project["video_path"]
        folder = self.export_default(project)
        if not folder:
            return None
        return os.path.join(os.path.dirname(os.path.normpath(folder)), paths.safe_folder_name(project["name"]) + ".mp4")

    def view(self, pid: str, project: dict | None = None) -> dict:
        # The scan's state first: a scan sets "done" only after it saved the album, so a "done" read here comes with
        # the arranged album below. Read last, a scan ending mid-view paired "done" with the album from before it,
        # and the new-album wizard, which stops polling at "done", showed an album with no photo placed.
        scan = self.scan_status(pid)
        project = project if project is not None else self.store.load(pid)
        photos = self.photos(pid, project)
        state = {k: project.get(k) or [] for k in ("pages", "unplaced", "excluded")}
        try:
            stats = self.layout.stats(state, photos, project["format"])
        except Exception:
            log.exception("stats failed for project %s", pid)
            stats = None
        try:
            dates_summary = self.dates_model(pid, project)["summary"]
        except Exception:
            log.exception("date analysis failed for project %s", pid)
            dates_summary = None
        undo, redo = self.store.history_counts(pid)
        libs = libraries_of(project)
        counts: dict[str, int] = {}
        for photo in photos.values():
            counts[photo.get("lib", "")] = counts.get(photo.get("lib", ""), 0) + 1
        in_album: dict[str, int] = {}  # on a page or unplaced: what leaves the album with the folder
        for i in set(self.placed_ids(state["pages"])) | set(state["unplaced"]):
            photo = photos.get(i)
            if photo is not None:
                in_album[photo.get("lib", "")] = in_album.get(photo.get("lib", ""), 0) + 1
        out = copy.deepcopy(project)
        out.update(stats=stats, scan=scan, can_undo=undo > 0, can_redo=redo > 0, dates=dates_summary,
                   export_default=self.export_default(project), video_default=self.video_default(project),
                   libraries=[{"key": lib["key"], "path": lib["path"], "name": self.library.folder_display_name(
                       lib["path"]), "photos": counts.get(lib["key"], 0), "in_album": in_album.get(lib["key"], 0)}
                       for lib in libs],
                   library=libs[0]["path"] if libs else None)  # v0.1 field, kept for the UI's transition
        return out

    # --- jobs ---

    def job(self, pid: str, kind: str) -> Job | None:
        with self._jobs_lock:
            return self._jobs.get((pid, kind))

    def job_running(self, pid: str) -> bool:
        with self._jobs_lock:
            return any(p == pid and j.state == "running" for (p, _), j in self._jobs.items())

    def scan_status(self, pid: str) -> dict:
        job = self.job(pid, "scan")
        if job is not None:
            status = job.status()
            return {k: status[k] for k in ("state", "phase", "done", "total", "result", "error", "detail")}
        has_index = os.path.isfile(self.store.index_path(pid))
        return {"state": "done" if has_index else "idle", "phase": "", "done": 0, "total": 0, "result": None,
                "error": None, "detail": None}

    def start_job(self, pid: str, kind: str, target: Callable[..., dict], *args: Any) -> Job:
        with self._jobs_lock:
            if any(p == pid and j.state == "running" for (p, _), j in self._jobs.items()):
                raise ApiError(409, "job_running", "Another task is still running for this album.")
            job = self._jobs[(pid, kind)] = Job(kind)
        thread = threading.Thread(target=self._run_job, args=(job, pid, target, args),
                                  name=f"albumist-{kind}-{pid}", daemon=True)
        thread.start()
        return job

    def _run_job(self, job: Job, pid: str, target: Callable[..., dict], args: tuple) -> None:
        try:
            job.result = target(job, pid, *args)
            job.state = "done"
        except JobCancelled:
            log.info("%s job for %s cancelled", job.kind, pid)
            job.state = "cancelled"
        except (JobError, StoreError) as exc:
            log.warning("%s job for %s failed: %s", job.kind, pid, exc)
            job.error, job.detail = getattr(exc, "key", f"{job.kind}_failed"), str(exc)[:200]
            job.state = "error"
        except Exception:
            log.exception("%s job for %s crashed", job.kind, pid)
            job.error, job.detail = f"{job.kind}_failed", f"The {job.kind} stopped unexpectedly."
            job.state = "error"

    def run_scan(self, job: Job, pid: str, place: bool, required: str | None = None, history: bool = True) -> dict:
        """Scan every folder of the album. A folder that is missing when the scan starts keeps its photos as they were
        (result "missing": [keys]) unless it is `required` (a folder just added) or every folder is missing; a folder
        that goes away while it is read fails the job without changing anything (an unplugged drive is not a folder
        whose photos were deleted)."""
        project = self.store.load(pid)
        libs = libraries_of(project)
        present = [lib for lib in libs if os.path.isdir(lib["path"]) and os.access(lib["path"], os.R_OK | os.X_OK)]
        missing = [lib["key"] for lib in libs if lib not in present]
        if not present or (required is not None and required in missing):
            raise JobError("library_unreadable", "The photo folder cannot be read.")
        old = self.store.load_index(pid)
        known = old["photos"] if old else None

        # Counters restart per phase: index = files read of files found, thumbs = thumbnails made of those missing.
        job.progress("index", 0, 0)

        def on_index(done: int, total: int) -> None:
            job.progress(None, min(int(done), int(total)), int(total))

        cloud_skipped: dict[str, int] = {}  # folder key -> cloud-only files left out (SPEC §13.2)
        extra = {"cloud_skipped": cloud_skipped} if _takes(self.library.scan_libraries, "cloud_skipped") else {}
        try:
            photos = self.library.scan_libraries(libs, known, on_index, skip_missing=True, **extra)
        except FileNotFoundError:
            raise JobError("library_unreadable", "A photo folder went away during the scan.") from None
        if any(not os.path.isdir(lib["path"]) for lib in present):  # unplugged while it was read: change nothing
            raise JobError("library_unreadable", "A photo folder went away during the scan.")
        # Of two copies, the one the album already has stays (under its new id when it was edited in place): the
        # copy just found is the duplicate, or the album would show the same picture twice.
        current = self.store.load(pid)
        assigned = set(self.placed_ids(current["pages"])) | set(current["unplaced"]) | set(current["excluded"])
        renamed = self.edited_in_place(known or {}, photos, assigned)
        self.library.mark_duplicates(photos, prefer=(assigned - set(renamed)) | set(renamed.values()))
        self.store.save_index(pid, photos)
        self._forget(pid)
        self._drop_stale_images(pid, photos)

        reachable = {lib["key"]: lib["path"] for lib in present}
        missing_thumbs = [p for i, p in photos.items() if p.get("lib", "") in reachable
                          and not os.path.isfile(self.store.thumb_path(pid, i))]
        failed = 0

        def one(photo: dict) -> bool:
            try:
                return bool(self.library.make_thumb(reachable[photo.get("lib", "")], photo,
                                                    self.store.thumb_path(pid, photo["id"])))
            except Exception:
                log.exception("thumbnail failed for %s in %s", photo.get("id"), pid)
                return False

        if missing_thumbs:
            job.progress("thumbs", 0, len(missing_thumbs))
            with ThreadPoolExecutor(max_workers=THUMB_WORKERS, thread_name_prefix="albumist-thumb") as pool:
                for n, ok in enumerate(pool.map(one, missing_thumbs), 1):
                    failed += not ok
                    job.progress(None, n, len(missing_thumbs))
        job.progress("arrange", 0, 0)  # quick, no count: the UI shows an indeterminate bar
        merged = self._merge_scan(pid, photos, place, known, history)
        dups = sum(1 for p in photos.values() if p.get("dup_of"))
        return {"photos": len(photos), "duplicates": dups, "thumbs_failed": failed, "missing": missing,
                "cloud_only": cloud_skipped, **merged}

    def _drop_stale_images(self, pid: str, photos: dict) -> None:
        """Delete cached thumbnails/previews of photos no longer in the index (a removed folder's, an edited photo's
        old id). Only server-named files in the project's own cache folders are touched."""
        for kind in ("thumbs", "previews"):
            folder = os.path.join(self.store.project_dir(pid), kind)
            try:
                names = os.listdir(folder)
            except FileNotFoundError:
                continue
            for name in names:
                stem, ext = os.path.splitext(name)
                if ext == ".jpg" and PHOTO_ID_RE.match(stem) and stem not in photos:
                    try:
                        os.unlink(os.path.join(folder, name))
                    except OSError as exc:
                        log.warning("cannot delete cached image %s: %r", name, exc)

    @staticmethod
    def edited_in_place(known: dict, photos: dict, assigned: set) -> dict:
        """old id -> new id for album photos whose file is still at the same path (same folder, same rel) but whose
        size or mtime changed (an id includes both): rotated or retouched in another app, a date fixed, or only the
        time stamp moved (a FAT card after a DST change, a sync or copy tool). The new id brings a fresh thumbnail;
        the place stays."""
        by_rel = {(p.get("lib", ""), p.get("rel")): i for i, p in photos.items()}
        out = {}
        for old_id in assigned:
            old = known.get(old_id) if old_id not in photos else None
            if not isinstance(old, dict):
                continue
            lib = old.get("lib") if isinstance(old.get("lib"), str) else ""
            new_id = by_rel.get((lib, old.get("rel")))
            if new_id and new_id not in assigned:
                out[old_id] = new_id
        return out

    @staticmethod
    def rename_ids(state: dict, renamed: dict) -> dict:
        def one(i: str) -> str:
            return renamed.get(i, i)
        pages = [{**pg, "slots": [{**c, "photos": [one(i) for i in c.get("photos", [])]} if c else c
                                  for c in pg.get("slots", [])]} for pg in state.get("pages") or []]
        out = dict(state, pages=pages, **{k: [one(i) for i in state.get(k) or []] for k in ("unplaced", "excluded")})
        show = state.get("slideshow")
        if isinstance(show, dict):  # the slideshow's per-photo choices follow the photo too
            show = dict(show)
            if isinstance(show.get("skip"), list):
                show["skip"] = [one(i) if isinstance(i, str) else i for i in show["skip"]]
            if isinstance(show.get("durations"), dict):
                show["durations"] = {one(k): v for k, v in show["durations"].items()}
            out["slideshow"] = show
        if isinstance(state.get("date_fixes"), dict):  # so do its date override and a rule's anchor
            out["date_fixes"] = datefix.rename(state["date_fixes"], renamed)
        return out

    def _merge_scan(self, pid: str, photos: dict, place: bool, known: dict | None = None,
                    history: bool = True) -> dict:
        """Bring the album in line with a fresh index: auto-arrange a fresh album, else add new / drop vanished (a
        photo edited in place keeps its spot under its new id, its date override too). New photos sort and land by
        their effective date (a folder with a date fix keeps it); the overrides of photos that vanished are dropped.
        `history=False` folds the merge into the undo step that came before it (adding a folder is one step)."""
        with self.store.lock(pid):
            project = self.store.load(pid)
            # the folder list may have changed while the scan ran (an undo): only today's folders count
            raw = self.filter_photos(photos, {lib["key"] for lib in libraries_of(project)})
            photos = datefix.apply(raw, project.get("date_fixes"))
            assigned = set(self.placed_ids(project["pages"])) | set(project["unplaced"]) | set(project["excluded"])
            if not assigned:  # first scan (or an album that never had photos): arrange everything
                ids = self.eligible_ids(project, photos)

                def arrange(p: dict) -> None:
                    p["pages"], p["unplaced"] = self.layout.auto_arrange(photos, p["format"], ids)
                self.store.mutate(pid, None, arrange, history=False)
                return {"new": len(ids), "removed": 0, "changed": 0, "arranged": True}

            renamed = self.edited_in_place(known or {}, raw, assigned)
            if renamed:  # the same file under a new id keeps its spot, in the album and in every undo step
                self.store.map_history(pid, lambda snap: self.rename_ids(snap, renamed))
                project = self.store.mutate(pid, None, lambda p: p.update(self.rename_ids(p, renamed)), history=False)
                assigned = (assigned - set(renamed)) | set(renamed.values())
                photos = datefix.apply(raw, project.get("date_fixes"))
            state = {k: project[k] for k in ("pages", "unplaced", "excluded")}
            state, removed = self.prune(state, photos)
            new_ids = [i for i in self.eligible_ids(project, photos) if i not in assigned]
            fixes = project.get("date_fixes")
            overrides = fixes.get("photos") if isinstance(fixes, dict) and isinstance(fixes.get("photos"), dict) else {}
            stale = [i for i in overrides if i not in raw]  # rules stay: a folder that comes back keeps its fix
            # a photo read again can get another date (an undated one now dated by its folder name): unplaced is kept
            # in date order, placed photos stay where they are
            unsorted = self.layout.sort_ids(photos, state["unplaced"]) != list(state["unplaced"])
            if not new_ids and not removed and not renamed and not stale and not unsorted:
                return {"new": 0, "removed": 0, "changed": 0, "arranged": False}

            def merge(p: dict) -> None:
                nonlocal state
                if stale:
                    kept = datefix.drop(p.get("date_fixes"), photos=stale)
                    if kept:
                        p["date_fixes"] = kept
                    else:
                        p.pop("date_fixes", None)
                fmt = p["format"]
                state["unplaced"] = self.layout.sort_ids(photos, state["unplaced"] + new_ids)
                if place and new_ids:
                    state, fmt = self.layout.apply_op("place_by_date", state, fmt, photos, {"photos": new_ids})
                p.update(pages=state["pages"], unplaced=state["unplaced"], excluded=state["excluded"], format=fmt)
            self.store.mutate(pid, None, merge, history=history)
            return {"new": len(new_ids), "removed": removed, "changed": len(renamed), "arranged": False}

    def run_export(self, job: Job, pid: str, dest: str) -> dict:
        project = self.store.load(pid)
        photos = self.photos(pid, project)
        libs = libraries_of(project)
        # Re-check at run time: the destination must still be outside every photo folder.
        dest = validate_export_dest(dest, libs)
        os.makedirs(os.path.dirname(dest), mode=0o755, exist_ok=True)
        lang = project.get("lang_names") if project.get("lang_names") in ("ro", "en") else self.lang()
        job.progress("export", 0, 0)

        def progress(done: int, total: int) -> None:
            job.progress(None, done, total)

        result = self.render.export_project(project, photos, libs, dest, lang, progress)
        if isinstance(result, dict) and result.get("dir") and paths.within_any(result["dir"], libs):
            log.error("export for %s reported a folder inside a photo folder: %s", pid, result["dir"])
        return result

    # --- slideshow and video ---

    def slideshow_settings(self, project: dict) -> dict:
        """The album's slideshow settings, validated; the album's defaults when it has none (or a damaged set): a
        screen album's movie is sized for its screen (video.default_settings)."""
        stored = project.get("slideshow")
        if isinstance(stored, dict):
            try:
                return self.video.validate_settings(copy.deepcopy(stored))
            except (ValueError, TypeError, KeyError, AttributeError) as exc:
                log.warning("stored slideshow settings of %s refused, using defaults: %r", project.get("id"), exc)
        return self.video.default_settings(project)

    def timeline(self, project: dict, photos: dict, settings: dict | None = None) -> dict:
        """video.timeline in the interface language (captions, title dates), the same for preview and export."""
        if settings is None:
            settings = self.slideshow_settings(project)
        return self.video.timeline(project, photos, settings, self.lang())

    def _slideshow_payload(self, pid: str, project: dict) -> dict:
        settings = self.slideshow_settings(project)
        timeline = self.timeline(project, self.photos(pid, project), settings)
        undo, redo = self.store.history_counts(pid)
        return {"settings": settings, "timeline": timeline, "version": project.get("version"),
                "can_undo": undo > 0, "can_redo": redo > 0}

    def run_video(self, job: Job, pid: str, dest: str) -> dict:
        project = self.store.load(pid)
        photos = self.photos(pid, project)
        libs = libraries_of(project)
        dest = validate_video_dest(dest, libs)  # re-checked at run time, like an export
        os.makedirs(os.path.dirname(dest), mode=0o755, exist_ok=True)
        with self._video_dests_lock:  # a free name no other running video job has picked
            dest = paths.unique_file(dest, self._video_dests)
            key = paths.file_key(dest)
            self._video_dests.add(key)
        try:
            return self._encode_video(job, pid, project, photos, libs, dest)
        finally:
            with self._video_dests_lock:
                self._video_dests.discard(key)

    def _encode_video(self, job: Job, pid: str, project: dict, photos: dict, libs: list[dict], dest: str) -> dict:
        timeline = self.timeline(project, photos)
        if not timeline.get("clips"):
            raise JobError("video_no_photos", "The slideshow has no photos.")
        loader = self.photo_loader(libs, photos, ImageCache(VIDEO_CACHE_PIXELS))
        job.progress("video", 0, 0)

        def progress(done: int, total: int) -> None:
            job.progress(None, done, total)

        video_error = getattr(self.video, "VideoError", ())
        try:
            result = self.video.render_mp4(timeline, loader, dest, progress=progress, cancel=job.cancel)
        except Exception as exc:
            self._remove_video_temp(dest)
            if job.cancel.is_set():
                raise JobCancelled() from None
            if video_error and isinstance(exc, video_error):
                key = str(getattr(exc, "key", "") or "failed")
                raise JobError(f"video_{key}", str(getattr(exc, "detail", "") or exc)[:200]) from None
            raise
        written = result.get("file") if isinstance(result, dict) else None
        if not written or not os.path.isfile(written):
            self._remove_video_temp(dest)
            if job.cancel.is_set():
                raise JobCancelled()
            raise JobError("video_write_failed", "The video file was not written.")
        if paths.within_any(written, libs):
            log.error("video for %s reported a file inside a photo folder: %s", pid, written)
        return result

    @staticmethod
    def _remove_video_temp(dest: str) -> None:
        """Delete what a stopped render left beside `dest` (video.render_mp4 writes `<stem>.tmp-<8 hex>.mp4`): only
        files of exactly that shape for this one name."""
        folder, name = os.path.split(dest)
        pattern = re.compile(re.escape(os.path.splitext(name)[0]) + r"\.tmp-[0-9a-f]{8}\.mp4$")
        try:
            names = os.listdir(folder)
        except OSError:
            return
        for entry in names:
            if pattern.match(entry):
                try:
                    os.unlink(os.path.join(folder, entry))
                except OSError as exc:
                    log.warning("cannot delete the temporary video %s: %r", entry, exc)

    def frame_bytes(self, pid: str, t_ms: int, width: int) -> bytes:
        """One preview frame of the album's slideshow at t_ms (clamped to the video), as a JPEG `width` px wide (at
        most the video's own width), drawn at that size."""
        from PIL import Image
        project = self.project_cached(pid)
        photos = self.photos(pid, project)
        timeline = self.timeline(project, photos)
        t = min(max(0.0, t_ms / 1000.0), max(0.0, float(timeline.get("duration") or 0)))
        loader = self.photo_loader(libraries_of(project), photos, self._frame_images, prefix=(pid,))
        if not self._frame_slots.acquire(timeout=30):
            raise ApiError(503, "busy", "Too many preview frames at once.")
        try:
            frame = self.video.render_frame(timeline, t, loader, width)
            if frame.mode != "RGB":
                frame = frame.convert("RGB")
            if frame.width > width:
                frame = frame.resize((width, max(1, round(frame.height * width / frame.width))),
                                     Image.Resampling.BILINEAR)
            out = io.BytesIO()
            frame.save(out, "JPEG", quality=FRAME_QUALITY)
            return out.getvalue()
        finally:
            self._frame_slots.release()

    # ---------- API handlers: each returns (status, payload) or raises ApiError / StoreError ----------

    def api_state(self, body=None):
        lang = self.lang()
        projects = []
        for p in self.store.list():
            if p.get("draft") is True and not libraries_of(p):
                continue  # a wizard's draft whose import never finished: nothing to open
            placed = self.placed_ids(p.get("pages") or [])
            unplaced = p.get("unplaced") or []
            projects.append({
                "id": p["id"], "name": p.get("name", ""), "format_name": self.format_name(p["format"], lang),
                "photos": len(placed) + len(unplaced), "placed": len(placed), "sides": len(p.get("pages") or []),
                "updated": p.get("updated"), "cover": placed[0] if placed else (unplaced[0] if unplaced else None),
            })
        return 200, {"version": __version__, "lang": lang, "projects": projects,
                     "pick_folder": self.pick_folder is not None, "pick_save_file": self.pick_save_file is not None}

    def api_formats(self, body=None):
        out = {"presets": copy.deepcopy(list(self.formats.PRESETS)), "capacities": list(self.formats.CAPACITIES)}
        for key, name in (("standard_sizes", "STANDARD_SIZES"), ("templates", "TEMPLATES"),
                          ("size_groups", "SIZE_GROUPS"), ("preset_group_list", "PRESET_GROUP_LIST")):
            out[key] = copy.deepcopy(list(getattr(self.formats, name, [])))
        out["preset_groups"] = dict(getattr(self.formats, "PRESET_GROUPS", {}))  # preset id -> picker group id
        return 200, out

    def api_format_preview(self, body):
        if "preset" in body:
            preset_id, cap = body.get("preset"), body.get("capacity")
            if not isinstance(preset_id, str):
                raise ApiError(400, "unknown_preset", "Unknown album format.")
            if cap is not None and (not isinstance(cap, int) or isinstance(cap, bool) or not 1 <= cap <= 100000):
                raise ApiError(400, "bad_format", "capacity: must be a positive whole number", field="capacity")
            try:
                fmt = self.formats.preset(preset_id, cap)
            except KeyError:
                raise ApiError(400, "unknown_preset", "Unknown album format.") from None
            except ValueError as exc:
                raise self._format_error(exc) from None
        elif "custom" in body:
            fmt = self._custom_format(body.get("custom"))
        elif "standard" in body:
            fmt = self._standard_format(body.get("standard"))
        else:
            raise ApiError(400, "bad_format", "Send a preset, a standard or a custom format.", field="format")
        return 200, {"format": self.validated_format(fmt)}

    def _standard_format(self, spec: Any) -> dict:
        """formats.from_standard from {kind, size_id, orientation, template, margin, gap, capacity, allow_two, dpi,
        bleed}; only kind, size_id and template are required."""
        if not isinstance(spec, dict):
            raise ApiError(400, "bad_format", "standard: must be an object", field="standard")
        for key, value in spec.items():
            rule = STANDARD_FORMAT_FIELDS.get(key)
            if rule is None:
                raise ApiError(400, "bad_format", f"{key}: unknown field", field=str(key)[:40])
            types = rule[0]
            if not isinstance(value, types) or (bool not in types and isinstance(value, bool)):
                raise ApiError(400, "bad_format", f"{key}: wrong type", field=key)
        for key, (_, required) in STANDARD_FORMAT_FIELDS.items():
            if required and key not in spec:
                raise ApiError(400, "bad_format", f"{key}: required", field=key)
        args = {k: spec.get(k) for k in ("kind", "size_id", "orientation", "template", "margin", "gap", "capacity")}
        args.update({k: spec[k] for k in ("allow_two", "dpi", "bleed") if k in spec})
        try:
            return self.formats.from_standard(**args)
        except ValueError as exc:
            raise self._format_error(exc) from None

    def _custom_format(self, spec: Any) -> dict:
        if not isinstance(spec, dict):
            raise ApiError(400, "bad_format", "custom: must be an object", field="custom")
        for key, value in spec.items():
            types = CUSTOM_FORMAT_FIELDS.get(key)
            if types is None:
                raise ApiError(400, "bad_format", f"{key}: unknown field", field=str(key)[:40])
            if not isinstance(value, types) or (bool not in types and isinstance(value, bool)):
                raise ApiError(400, "bad_format", f"{key}: wrong type", field=key)
        try:
            return self.formats.custom(**spec)
        except ValueError as exc:
            raise self._format_error(exc) from None
        except TypeError as exc:  # a required field is missing
            log.info("custom format rejected: %r", exc)
            raise ApiError(400, "bad_format", "custom: a required field is missing", field="custom") from None

    def _dialog(self, picker: Callable[..., str | None] | None, *args: Any) -> tuple[str | None, dict | None]:
        """Show one native dialog at a time: (picked path, None), or (None, the reply when nothing was picked)."""
        if picker is None:
            return None, {"unsupported": True}
        if not self._dialog_lock.acquire(blocking=False):
            raise ApiError(409, "dialog_open", "A folder dialog is already open.")
        try:
            path = picker(*args)
        except PickerUnavailable:
            return None, {"unsupported": True}
        except Exception:
            log.exception("file dialog failed")
            raise ApiError(500, "dialog_failed", "The folder dialog could not be shown.") from None
        finally:
            self._dialog_lock.release()
        if not path:
            return None, {"cancelled": True}
        return str(path), None

    def _pick(self, purpose: str, initial: str | None = None):
        path, reply = self._dialog(self.pick_folder, purpose, initial)
        if reply is not None:
            return 200, reply
        out: dict[str, Any] = {"path": str(path)}
        if purpose == "library":
            try:
                out["count"] = self.library.count_photos(str(path))
            except Exception:
                log.exception("count_photos failed for the picked folder")
                out["count"] = None
        return 200, out

    def api_pick_folder(self, body):
        return self._pick("library")

    def api_pick_export_folder(self, body):
        initial = album = None
        pid = body.get("project")
        if isinstance(pid, str) and self.store.exists(pid):
            project = self.store.load(pid)
            existing = self.export_default(project)
            initial = os.path.dirname(existing) if existing else None
            album = paths.safe_folder_name(project["name"])
        status, out = self._pick("export", initial)
        if album and out.get("path"):
            out["path"] = self.album_folder_in(out["path"], album, libraries_of(project))
        return status, out

    def api_pick_save_file(self, body):
        """Native "save as" dialog for the video file. The answer is an .mp4 path outside every album's photo
        folders; an existing file gets the next free " (N)" name instead of being replaced."""
        suggested = body.get("suggested")
        stem = os.path.splitext(os.path.basename(suggested))[0] if isinstance(suggested, str) else ""
        name = paths.safe_folder_name(stem, "Album") + ".mp4"
        initial = None
        pid = body.get("project")
        if isinstance(pid, str) and self.store.exists(pid):
            current = self.video_default(self.store.load(pid))
            initial = os.path.dirname(current) if current else None
        path, reply = self._dialog(self.pick_save_file, name, initial)
        if reply is not None:
            return 200, reply
        if os.path.isabs(path) and not os.path.splitext(path)[1]:
            path += ".mp4"  # the dialog let the user type a name without the extension
        every_folder = [lib for p in self.store.list() for lib in libraries_of(p)]
        path = validate_video_dest(path, every_folder)
        return 200, {"path": paths.unique_file(path)}

    @staticmethod
    def album_folder_in(picked: str, album: str, library) -> str:
        """Where the print files go when the user picks `picked`: the folder itself when it is empty, else a new
        `<picked>/<album>` folder. Exporting never writes into a folder that holds files, so without this, picking
        Desktop would export to a new "Desktop (2)" next to it, and picking a drive's root would fail outright (the
        export's temporary folder cannot be created beside a drive)."""
        try:
            empty = not os.listdir(picked)
        except OSError:
            return picked  # missing or unreadable: the export's own checks report it
        if (empty and not os.path.ismount(picked)) or os.path.basename(os.path.normpath(picked)) == album:
            return picked
        folder = os.path.join(picked, album)
        if paths.within_any(folder, library) and not paths.within_any(picked, library):
            folder += " (2)"  # the photo folder has the album's name; the export's usual next name
        return folder

    def api_create(self, body):
        name = clean_name(body.get("name"))
        draft = body.get("draft")
        if draft is True:
            return self._create_draft(name, body)
        if isinstance(draft, str):
            return self._finish_draft(name, draft, body)
        if draft is not None:
            raise ApiError(400, "bad_args", "draft must be true or an album id.")
        chosen = body.get("libraries") if "libraries" in body else [body.get("library")]
        if not isinstance(chosen, list) or not chosen:
            raise StoreError("library_invalid", "Choose at least one photo folder.")
        if len(chosen) > MAX_FOLDERS:
            raise StoreError("too_many_folders", f"An album can have at most {MAX_FOLDERS} photo folders.")
        folders: list[str] = []
        for index, path in enumerate(chosen):
            try:
                folders.append(validate_library(path, self.data_dir, folders))
            except StoreError as exc:  # `index` tells the UI which of the chosen folders to mark
                raise ApiError(400, exc.key, str(exc), index=index) from None
        fmt = self.validated_format(body.get("format"))
        project = self.store.create(name, folders, fmt, lang=self.lang())
        self.start_job(project["id"], "scan", self.run_scan, False)
        return 200, {"id": project["id"]}

    # The new-album wizard imports photos "from the cloud" before the album has a format (SPEC §13.5): it creates a
    # DRAFT album (no folders, a default format) that the import adds its folder to, and finishes it with the format
    # and the other folders the user chose. A draft is an ordinary album with `"draft": true`.

    def _create_draft(self, name: str, body: dict):
        if body.get("libraries") not in (None, []) or "library" in body:
            raise ApiError(400, "bad_args", "A draft album starts without folders.")
        if body.get("format") is not None:
            fmt = self.validated_format(body.get("format"))
        else:
            fmt = self.validated_format(self.formats.preset(self.formats.PRESETS[0]["id"]))
        project = self.store.create(name, [], fmt, lang=self.lang())
        project = self.store.set_fields(project["id"], draft=True)
        return 200, {"id": project["id"], "version": project["version"]}

    def _finish_draft(self, name: str, pid: str, body: dict):
        """The wizard's "Create" for a draft: name, format, the draft's folders listed in `keep` (all when absent)
        plus the `libraries` picked on disk; pages are laid out afresh by the first full scan, and the draft's undo
        steps (its imports) are forgotten."""
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        if self.job_running(pid):
            raise ApiError(409, "job_running", "Wait for the running task to finish.")
        chosen = body.get("libraries", [])
        keep = body.get("keep")
        if not isinstance(chosen, list) or len(chosen) > MAX_FOLDERS:
            raise StoreError("library_invalid", "Choose at least one photo folder.")
        if keep is not None and (not isinstance(keep, list) or not all(isinstance(k, str) for k in keep)):
            raise ApiError(400, "bad_args", "keep must be a list of folder keys.")
        fmt = self.validated_format(body.get("format"))

        def change(p: dict) -> None:
            if p.get("draft") is not True:
                raise ApiError(409, "not_a_draft", "This album is already finished.")
            libs = [lib for lib in libraries_of(p) if keep is None or lib["key"] in keep]
            if not libs and not chosen:
                raise StoreError("library_invalid", "Choose at least one photo folder.")
            if len(libs) + len(chosen) > MAX_FOLDERS:
                raise StoreError("too_many_folders", f"An album can have at most {MAX_FOLDERS} photo folders.")
            stamp = now_iso()
            for index, path in enumerate(chosen):
                try:
                    real = validate_library(path, self.data_dir, libs)
                except StoreError as exc:
                    raise ApiError(400, exc.key, str(exc), index=index) from None
                key = folder_key(real, {lib["key"] for lib in libs}) if libs else ""
                libs.append({"key": key, "path": real, "added": stamp})
            p.update(name=name, format=fmt, libraries=libs, pages=empty_pages(fmt), unplaced=[], excluded=[])
            for field in ("draft", "date_fixes", "slideshow"):
                p.pop(field, None)
        self.store.mutate(pid, None, change, history=False)
        self.store.clear_history(pid)
        self._forget(pid)
        self.start_job(pid, "scan", self.run_scan, False)
        return 200, {"id": pid}

    def api_project(self, body, pid):
        return 200, self.view(pid)

    def api_delete(self, body, pid):
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        if self.job_running(pid):
            raise ApiError(409, "job_running", "Wait for the running task to finish.")
        self.store.delete(pid)
        self._forget(pid)
        with self._jobs_lock:
            for key in [k for k in self._jobs if k[0] == pid]:
                del self._jobs[key]
        return 200, {"deleted": True}

    def api_photos(self, body, pid):
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        photos = self.photos(pid)
        order = self.layout.sort_ids(photos, list(photos))
        out = []
        for i in order:
            entry = {k: photos[i].get(k) for k in PHOTO_FIELDS}
            entry["group"] = datefix.group_key(photos[i])  # the `camera` a date rule for this photo's group names
            out.append(entry)
        return 200, {"photos": out}

    def api_rescan(self, body, pid):
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        self.start_job(pid, "scan", self.run_scan, body.get("place") is True)
        return 200, {"started": True}

    def api_folders(self, body, pid):
        """Add a photo folder ({"add": "/abs", "place": "by_date"|"unplaced"}: stored, then scanned; its photos are
        placed by date or left unplaced) or remove one ({"remove": key}: the folder and its photos leave the album,
        their cells become empty). Either is one undo step."""
        version = self.version_of(body)
        add, remove = body.get("add"), body.get("remove")
        if (add is None) == (remove is None):
            raise ApiError(400, "bad_args", "Send either add or remove.")
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        if self.job_running(pid):
            raise ApiError(409, "job_running", "Wait for the running task to finish.")
        if add is not None:
            place = body.get("place", "by_date")
            if place not in ("by_date", "unplaced"):
                raise ApiError(400, "bad_args", "place must be by_date or unplaced.")
            others = libraries_of(self.store.load(pid))
            real = validate_library(add, self.data_dir, others)
            added: dict = {}

            def change(p: dict) -> None:
                libs = libraries_of(p)
                if len(libs) >= MAX_FOLDERS:
                    raise StoreError("too_many_folders", f"An album can have at most {MAX_FOLDERS} photo folders.")
                validate_library(real, self.data_dir, libs)  # again under the lock: a concurrent add of the same
                added["key"] = folder_key(real, {lib["key"] for lib in libs})
                p["libraries"] = libs + [{"key": added["key"], "path": real, "added": now_iso()}]
            project = self.store.mutate(pid, version, change)
            self._forget(pid)
            try:
                self.start_job(pid, "scan", self.run_scan, place == "by_date", added["key"], False)
            except ApiError:  # another task started a moment ago: the folder is in, "rescan" reads it later
                log.info("folder added to %s; its scan waits for the running task", pid)
            return 200, self.view(pid, project)

        if not isinstance(remove, str):
            raise ApiError(400, "bad_args", "remove must be a folder key.")
        raw = self.index_photos(pid)

        def drop(p: dict) -> None:
            libs = libraries_of(p)
            if remove not in {lib["key"] for lib in libs}:
                raise ApiError(404, "folder_not_found", "The album has no such folder.")
            if len(libs) == 1:
                raise ApiError(400, "last_folder", "An album needs at least one photo folder.")
            gone = {i for i, ph in raw.items() if ph.get("lib", "") == remove}
            # its date rules and the overrides of its photos leave with it (undo brings them back)
            fixes = datefix.drop(p.get("date_fixes"), photos=gone, lib=remove)
            if fixes:
                p["date_fixes"] = fixes
            else:
                p.pop("date_fixes", None)
            assigned = set(self.placed_ids(p.get("pages") or [])) | set(p.get("unplaced") or []) \
                | set(p.get("excluded") or [])
            # A photo of the folder that has a copy in another folder of the album: the copy takes its place.
            remaining = self.filter_photos(raw, {lib["key"] for lib in libs if lib["key"] != remove})
            survivor: dict[str, str] = {}
            for i, ph in remaining.items():
                twin = raw[i].get("dup_of") if i in raw else None
                if twin in gone and twin in assigned and ph.get("dup_of") is None and i not in assigned:
                    survivor.setdefault(twin, i)
            if survivor:
                p.update(self.rename_ids(p, survivor))
            state = {k: p.get(k) or [] for k in ("pages", "unplaced", "excluded")}
            state = self.prune(state, (assigned - gone) | set(survivor.values()))[0]
            now = set(self.placed_ids(state["pages"])) | set(state["unplaced"]) | set(state["excluded"])
            orphans = [i for i, ph in remaining.items() if not ph.get("dup_of") and i not in now]
            if orphans:  # a copy that is no longer a duplicate and had no place to take: it waits in unplaced
                effective = datefix.apply(remaining, p.get("date_fixes"))
                state["unplaced"] = self.layout.sort_ids(effective, state["unplaced"] + orphans)
            p.update(libraries=[lib for lib in libs if lib["key"] != remove], pages=state["pages"],
                     unplaced=state["unplaced"], excluded=state["excluded"])
        project = self.store.mutate(pid, version, drop)
        self._forget(pid)
        return 200, self.view(pid, project)

    def api_arrange(self, body, pid):
        version = self.version_of(body)
        photos = self.photos(pid)

        def change(p: dict) -> None:
            p["pages"], p["unplaced"] = self.layout.auto_arrange(photos, p["format"], self.eligible_ids(p, photos))
        return 200, self.view(pid, self.store.mutate(pid, version, change))

    def api_op(self, body, pid):
        version = self.version_of(body)
        op = body.get("op")
        if op not in OPS:
            raise ApiError(400, "unknown_op", "Unknown edit operation.")
        args = {k: v for k, v in body.items() if k not in ("version", "op")}
        photos = self.photos(pid)

        def change(p: dict) -> None:
            state = {k: p[k] for k in ("pages", "unplaced", "excluded")}
            try:
                new_state, new_fmt = self.layout.apply_op(op, state, p["format"], photos, args)
            except self.layout.OpError as exc:
                raise ApiError(400, getattr(exc, "key", None) or "bad_args",
                               str(getattr(exc, "detail", None) or exc)[:200]) from None
            except (ValueError, TypeError, KeyError, IndexError) as exc:
                log.warning("op %s rejected for %s: %r", op, pid, exc)
                raise ApiError(400, "bad_args", "The edit arguments are invalid.") from None
            p.update(pages=new_state["pages"], unplaced=new_state["unplaced"],
                     excluded=new_state.get("excluded", p["excluded"]), format=new_fmt)
        return 200, self.view(pid, self.store.mutate(pid, version, change))

    def api_format(self, body, pid):
        version = self.version_of(body)
        fmt = self.validated_format(body.get("format"))
        rearrange = body.get("rearrange", False)
        if not isinstance(rearrange, bool):
            raise ApiError(400, "bad_args", "rearrange must be true or false.")
        photos = self.photos(pid)

        def change(p: dict) -> None:
            if rearrange:
                p["pages"], p["unplaced"] = self.layout.auto_arrange(photos, fmt, self.eligible_ids(p, photos))
            else:  # keep the album order; overflow goes to unplaced
                state = self.layout.refit({k: p[k] for k in ("pages", "unplaced", "excluded")}, fmt, photos,
                                          p["format"])
                p["pages"], p["unplaced"], p["excluded"] = state["pages"], state["unplaced"], state["excluded"]
            p["format"] = fmt
        return 200, self.view(pid, self.store.mutate(pid, version, change))

    def api_rename(self, body, pid):
        version = self.version_of(body)
        name = clean_name(body.get("name"))

        def change(p: dict) -> None:
            p["name"] = name
        return 200, self.view(pid, self.store.mutate(pid, version, change))

    # --- date fixes (SPEC §12): the photos are never written, every fix is an undoable edit of project.json ---

    def api_dates(self, body, pid):
        """The dates panel: per folder its status, folder-name hint, camera groups, signals and proposals."""
        return 200, self.dates_model(pid, self.project_cached(pid))

    @staticmethod
    def _date_action(body: dict) -> dict:
        try:
            return datefix.parse_action(body)
        except datefix.DateFixError as exc:
            raise ApiError(exc.status, exc.key, exc.detail) from None

    @staticmethod
    def _shift_days(info: dict):
        seconds = info.get("shift_seconds")
        return None if seconds is None else round(seconds / 86400)

    def api_dates_preview(self, body, pid):
        """What a date action would change, computed exactly as the write does; nothing is stored."""
        action = self._date_action(body)
        project = self.store.load(pid)
        raw = self.raw_photos(pid, project)
        old = project.get("date_fixes")
        try:
            new, info = datefix.perform(action, raw, old, self.roots(project))
        except datefix.DateFixError as exc:
            raise ApiError(exc.status, exc.key, exc.detail) from None
        eff = datefix.effect(raw, old, new, self.placed_ids(project.get("pages") or []))
        return 200, {"changed": eff["changed"], "placed_changed": eff["placed_changed"], "prec": eff["prec"],
                     "from": eff["from"], "to": eff["to"], "shift_days": self._shift_days(info)}

    def api_dates_write(self, body, pid):
        """Store a date action (one undo step). unplaced is re-sorted by the new dates; with "move": true the placed
        photos whose date changed move to their new place (layout.move_by_date), the rest of the album stays."""
        version = self.version_of(body)
        action = self._date_action(body)
        move = body.get("move", False)
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        result: dict = {}

        def change(p: dict) -> None:
            raw = self.raw_photos(pid, p)
            old = p.get("date_fixes")
            new, info = datefix.perform(action, raw, old, self.roots(p))
            state = {k: p.get(k) or [] for k in ("pages", "unplaced", "excluded")}
            placed = self.placed_ids(state["pages"])
            eff = datefix.effect(raw, old, new, placed)
            after = eff["photos"]
            unplaced = list(state["unplaced"])
            state["unplaced"] = self.layout.sort_ids(after, unplaced) + [i for i in unplaced if i not in after]
            placed_set = set(placed)
            moving = [i for i in eff["ids"] if i in placed_set]
            moved = holes = 0
            if move and moving:
                old_flat = [c for pg in state["pages"] for c in pg.get("slots", [])]
                emptied = {f for f, c in enumerate(old_flat)
                           if c and c.get("photos") and all(i in set(moving) for i in c["photos"])}
                try:
                    state = self.layout.move_by_date(state, p["format"], after, moving)
                except self.layout.OpError as exc:
                    log.warning("moving re-dated photos failed in %s: %r", pid, exc)
                    raise ApiError(400, "bad_state", "The album's pages could not be rearranged.") from None
                new_flat = [c for pg in state["pages"] for c in pg.get("slots", [])]
                holes = sum(1 for f in emptied if f < len(new_flat) and not new_flat[f])
                moved = len(moving)
            p.update(pages=state["pages"], unplaced=state["unplaced"], excluded=state["excluded"])
            if new:
                p["date_fixes"] = new
            else:
                p.pop("date_fixes", None)
            result.update(changed=eff["changed"], placed_changed=eff["placed_changed"], moved=moved, holes=holes,
                          skipped=info["skipped"])

        try:
            project = self.store.mutate(pid, version, change)
        except datefix.DateFixError as exc:
            raise ApiError(exc.status, exc.key, exc.detail) from None
        out = self.view(pid, project)
        out["dates_result"] = result
        return 200, out

    def api_undo(self, body, pid):
        return self._history_step(body, pid, self.store.undo)

    def api_redo(self, body, pid):
        return self._history_step(body, pid, self.store.redo)

    def _history_step(self, body, pid, step):
        version = self.version_of(body)
        before = {lib["key"] for lib in libraries_of(self.project_cached(pid))}
        project = step(pid, version, self._undo_fixer(pid))
        self._forget(pid)
        back = {lib["key"] for lib in libraries_of(project)} - before
        raw = self.index_photos(pid)
        if back and not any(p.get("lib", "") in back for p in raw.values()):
            # a folder came back whose photos a scan dropped from the index meanwhile: read it again
            try:
                self.start_job(pid, "scan", self.run_scan, False)
            except ApiError:
                log.info("folder restored in %s; its photos come back with the next scan", pid)
        return 200, self.view(pid, project)

    def api_export_start(self, body, pid):
        project = self.store.load(pid)
        dest = body.get("dest")
        explicit = dest is not None
        if not explicit:
            dest = self.export_default(project)
            if dest is None:
                raise ApiError(400, "export_dest_required", "Choose an export folder outside the photo folder.")
        dest = validate_export_dest(dest, libraries_of(project))
        self.start_job(pid, "export", self.run_export, dest)
        if explicit and dest != project.get("export_dir"):
            self.store.set_fields(pid, export_dir=dest)
        return 200, {"started": True}

    def api_export_status(self, body, pid):
        return self._job_status(pid, "export")

    def api_destinations(self, body, pid):
        """Remember where this album's print files (`export_dir`) and/or video (`video_path`) go, without exporting.
        null forgets the choice (the default applies again). Bookkeeping like an export: no version bump, no undo."""
        unknown = set(body) - {"export_dir", "video_path", "version"}
        if unknown or not ({"export_dir", "video_path"} & set(body)):
            raise ApiError(400, "bad_args", "Send export_dir and/or video_path.")
        project = self.store.load(pid)
        libs = libraries_of(project)
        fields = {}
        if "export_dir" in body:
            fields["export_dir"] = None if body["export_dir"] is None else validate_export_dest(body["export_dir"], libs)
        if "video_path" in body:
            fields["video_path"] = None if body["video_path"] is None else validate_video_dest(body["video_path"], libs)
        return 200, self.view(pid, self.store.set_fields(pid, **fields))

    def _job_status(self, pid: str, kind: str):
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        job = self.job(pid, kind)
        if job is None:
            return 200, {"state": "idle", "done": 0, "total": 0, "result": None, "error": None, "detail": None}
        status = job.status()
        return 200, {k: status[k] for k in ("state", "done", "total", "result", "error", "detail")}

    def api_slideshow_get(self, body, pid):
        return 200, self._slideshow_payload(pid, self.store.load(pid))

    def api_slideshow_set(self, body, pid):
        version = self.version_of(body)
        raw = body.get("settings")
        if not isinstance(raw, dict):
            raise ApiError(400, "bad_settings", "settings: must be an object", field="settings")
        try:
            settings = self.video.validate_settings(copy.deepcopy(raw))
        except ValueError as exc:
            detail = str(exc)[:200] or "invalid settings"
            field = detail.split(":", 1)[0].strip()[:40] if ":" in detail else "settings"
            raise ApiError(400, "bad_settings", detail, field=field) from None
        except (TypeError, KeyError, AttributeError) as exc:
            log.warning("slideshow settings rejected: %r", exc)
            raise ApiError(400, "bad_settings", "settings: malformed", field="settings") from None

        def change(p: dict) -> None:
            p["slideshow"] = settings
        return 200, self._slideshow_payload(pid, self.store.mutate(pid, version, change))

    def api_video_start(self, body, pid):
        project = self.store.load(pid)
        dest = body.get("dest")
        explicit = dest is not None
        if not explicit:
            dest = self.video_default(project)
            if dest is None:
                raise ApiError(400, "video_dest_required", "Choose where to save the video, outside the photo folders.")
        dest = validate_video_dest(dest, libraries_of(project))
        self.start_job(pid, "video", self.run_video, dest)
        if explicit and dest != project.get("video_path"):
            self.store.set_fields(pid, video_path=dest)
        return 200, {"started": True}

    def api_video_status(self, body, pid):
        return self._job_status(pid, "video")

    def api_video_cancel(self, body, pid):
        if not self.store.exists(pid):
            raise ProjectNotFound(pid)
        job = self.job(pid, "video")
        if job is None or job.state != "running":
            return 200, {"cancelling": False}
        job.cancel.set()
        return 200, {"cancelling": True}

    def api_reveal(self, body):
        pid, what = body.get("project"), body.get("what")
        if what not in ("export", "library", "video"):
            raise ApiError(400, "bad_args", "what must be export, library or video.")
        project = self.store.load(pid)
        libs = libraries_of(project)
        if what == "library":
            key = body.get("key", libs[0]["key"] if libs else None)
            folder = next((lib["path"] for lib in libs if lib["key"] == key), None)
        elif what == "video":
            job = self.job(pid, "video")
            done = job.result.get("file") if job and job.state == "done" and isinstance(job.result, dict) else None
            target = done or project.get("video_path")
            folder = os.path.dirname(target) if target else None
        else:
            job = self.job(pid, "export")
            done_dir = job.result.get("dir") if job and job.state == "done" and isinstance(job.result, dict) else None
            folder = done_dir or project.get("export_dir")
        if not folder or not os.path.isdir(folder):
            raise ApiError(404, "folder_missing", "The folder does not exist (yet).")
        try:
            self.opener(folder)
        except OSError:
            log.exception("could not open folder")
            raise ApiError(500, "reveal_failed", "The folder could not be opened.") from None
        return 200, {"opened": True}

    def api_settings(self, body):
        return 200, {"lang": self.store.set_settings(lang=body.get("lang"))["lang"]}

    def api_focus(self, body):
        """Used by a second launch of the app to bring this instance's window forward."""
        if self.focus is None:
            return 200, {"focused": False}
        try:
            self.focus()
        except Exception:
            log.exception("focus failed")
            return 200, {"focused": False}
        return 200, {"focused": True}


# ---------- HTTP framing ----------

_GET, _POST, _DELETE = "GET", "POST", "DELETE"
_PID = r"(?P<pid>[^/]+)"
ROUTES: list[tuple[str, re.Pattern, str]] = [(m, re.compile(f"^{p}$"), h) for m, p, h in [
    (_GET, "/api/state", "api_state"),
    (_GET, "/api/formats", "api_formats"),
    (_POST, "/api/formats/preview", "api_format_preview"),
    (_POST, "/api/pick-folder", "api_pick_folder"),
    (_POST, "/api/pick-export-folder", "api_pick_export_folder"),
    (_POST, "/api/pick-save-file", "api_pick_save_file"),
    (_POST, "/api/projects", "api_create"),
    (_GET, f"/api/projects/{_PID}", "api_project"),
    (_DELETE, f"/api/projects/{_PID}", "api_delete"),
    (_GET, f"/api/projects/{_PID}/photos", "api_photos"),
    (_POST, f"/api/projects/{_PID}/rescan", "api_rescan"),
    (_POST, f"/api/projects/{_PID}/folders", "api_folders"),
    (_POST, f"/api/projects/{_PID}/arrange", "api_arrange"),
    (_POST, f"/api/projects/{_PID}/op", "api_op"),
    (_POST, f"/api/projects/{_PID}/format", "api_format"),
    (_POST, f"/api/projects/{_PID}/rename", "api_rename"),
    (_POST, f"/api/projects/{_PID}/undo", "api_undo"),
    (_POST, f"/api/projects/{_PID}/redo", "api_redo"),
    (_GET, f"/api/projects/{_PID}/dates", "api_dates"),
    (_POST, f"/api/projects/{_PID}/dates", "api_dates_write"),
    (_POST, f"/api/projects/{_PID}/dates/preview", "api_dates_preview"),
    (_POST, f"/api/projects/{_PID}/export", "api_export_start"),
    (_GET, f"/api/projects/{_PID}/export", "api_export_status"),
    (_POST, f"/api/projects/{_PID}/export-dir", "api_destinations"),
    (_GET, f"/api/projects/{_PID}/slideshow", "api_slideshow_get"),
    (_POST, f"/api/projects/{_PID}/slideshow", "api_slideshow_set"),
    (_POST, f"/api/projects/{_PID}/video", "api_video_start"),
    (_GET, f"/api/projects/{_PID}/video", "api_video_status"),
    (_POST, f"/api/projects/{_PID}/video/cancel", "api_video_cancel"),
    (_POST, "/api/reveal", "api_reveal"),
    (_POST, "/api/settings", "api_settings"),
    (_POST, "/api/focus", "api_focus"),
]]
ROUTES += cloud_api.ROUTES  # "Add from cloud" (SPEC §13.4): handlers are functions of (app, body, query, **groups)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Albumist"
    sys_version = ""
    timeout = 120  # an idle keep-alive connection is closed after this many seconds

    server: "AlbumistServer"

    # --- logging: never write the token (it can sit in a ?t= query) ---

    def log_request(self, code="-", size="-"):
        log.debug("%s %s %s", self.command, (self.path or "").split("?", 1)[0], code)

    def log_error(self, format, *args):  # noqa: A002 - BaseHTTPRequestHandler's signature
        # an idle keep-alive connection closing after `timeout` is routine, not a problem worth a warning
        level = logging.DEBUG if format.startswith("Request timed out") else logging.WARNING
        log.log(level, "http: %s", _TOKEN_IN_TEXT.sub(r"\1***", format % args))

    def log_message(self, format, *args):  # noqa: A002
        log.debug("http: %s", _TOKEN_IN_TEXT.sub(r"\1***", format % args))

    # --- verbs ---

    def do_GET(self):
        self._dispatch(_GET)

    def do_POST(self):
        self._dispatch(_POST)

    def do_DELETE(self):
        self._dispatch(_DELETE)

    def do_PUT(self):
        self._dispatch("PUT")

    def do_PATCH(self):
        self._dispatch("PATCH")

    def do_OPTIONS(self):
        self._dispatch("OPTIONS")

    # --- core ---

    def _dispatch(self, method: str) -> None:
        self._sent = False
        self._body_read = False
        app = self.server.app
        try:
            if not app.host_ok(self.headers.get("Host")):
                raise ApiError(403, "forbidden", "Requests must come from this app.")
            split = urllib.parse.urlsplit(self.path)
            path = split.path
            if path == "/" and method == _GET:
                return self._send(200, app.index_html(), "text/html; charset=utf-8", csp=PAGE_CSP)
            if path.startswith("/web/") and method == _GET:
                return self._static(app, path[len("/web/"):])
            if path == "/favicon.ico" and method == _GET:  # browsers ask for it at the root, without the token
                return self._static(app, "favicon.ico")
            if path == cloud_api.OAUTH_PATH and method == _GET:
                # Google's sign-in sends the system browser back here, which cannot carry the token: the one-time
                # OAuth `state` is the check instead, and only while a Google client is installed (SPEC §13.4).
                return self._oauth(app, split.query)
            if path.startswith("/api/") or path.startswith("/img/"):
                query = urllib.parse.parse_qs(split.query) if method == _GET else {}
                if not app.token_ok(self.headers.get(TOKEN_HEADER), (query.get("t") or [None])[0]):
                    raise ApiError(403, "forbidden", "Missing or wrong session token.")
                if path.startswith("/img/"):
                    return self._image(app, path, method, query)
                return self._api(app, method, path, query)
            raise ApiError(404, "not_found", "Not found.")
        except ApiError as exc:
            self._error(exc.status, exc.key, exc.detail, exc.extra)
        except StoreError as exc:
            extra = {"version": exc.current} if isinstance(exc, StaleVersion) else {}
            self._error(_store_error_status(exc), exc.key, str(exc), extra)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:
            log.exception("unhandled error on %s %s", method, (self.path or "").split("?", 1)[0])
            self._error(500, "internal", "Unexpected error; see the log.")

    def _api(self, app: App, method: str, path: str, query: dict | None = None) -> None:
        allowed = False
        for route_method, pattern, handler in ROUTES:
            m = pattern.match(path)
            if not m:
                continue
            if route_method != method:
                allowed = True
                continue
            body = self._read_json() if method in (_POST, _DELETE) else {}
            if callable(handler):
                status, payload = handler(app, body, query or {}, **m.groupdict())
            else:
                status, payload = getattr(app, handler)(body, **m.groupdict())
            return self._send_json(status, payload)
        if allowed:
            raise ApiError(405, "method_not_allowed", "Method not allowed.")
        raise ApiError(404, "not_found", "Not found.")

    def _read_json(self) -> dict:
        if self.headers.get("Transfer-Encoding"):
            raise ApiError(400, "bad_request", "Send a Content-Length body.")
        raw = self.headers.get("Content-Length") or "0"
        try:
            n = int(raw)
        except ValueError:
            raise ApiError(400, "bad_request", "Bad Content-Length.") from None
        if n < 0:
            raise ApiError(400, "bad_request", "Bad Content-Length.")
        if n > MAX_BODY:
            raise ApiError(413, "body_too_large", "The request is too large.")
        data = self.rfile.read(n) if n else b""
        self._body_read = True
        if not data.strip():
            return {}
        try:
            body = json.loads(data.decode("utf-8"))
        except (ValueError, UnicodeDecodeError, RecursionError):  # RecursionError: absurdly deep nesting
            raise ApiError(400, "bad_json", "The request body is not valid JSON.") from None
        if not isinstance(body, dict):
            raise ApiError(400, "bad_json", "The request body must be a JSON object.")
        return body

    def _oauth(self, app: App, query: str) -> None:
        reply = cloud_api.oauth_callback(app, urllib.parse.parse_qs(query))
        if reply is None:
            raise ApiError(404, "not_found", "Not found.")
        status, location, data, ctype = reply
        self._send(status, data, ctype, location=location)

    def _static(self, app: App, name: str) -> None:
        path = app.static_file(name)
        if path is None:
            raise ApiError(404, "not_found", "Not found.")
        with open(path, "rb") as fh:
            data = fh.read()
        ctype = STATIC_MIME.get(os.path.splitext(path)[1].lower(), "application/octet-stream")
        self._send(200, data, ctype, csp=PAGE_CSP, cache="no-cache")

    def _image(self, app: App, path: str, method: str, query: dict) -> None:
        frame = FRAME_PATH_RE.match(path)
        if method == _GET and frame:
            pid, t_ms = frame.groups()
            if not app.store.exists(pid):
                raise ProjectNotFound(pid)
            raw = (query.get("w") or [str(FRAME_WIDTH_DEFAULT)])[0]
            if not raw.isdigit() or len(raw) > 5:
                raise ApiError(400, "bad_args", "w must be a whole number of pixels.")
            width = min(max(int(raw), FRAME_WIDTH_MIN), FRAME_WIDTH_MAX)
            return self._send(200, app.frame_bytes(pid, int(t_ms), width), "image/jpeg")
        m = IMG_PATH_RE.match(path)
        if method != _GET or not m:
            raise ApiError(404, "not_found", "Not found.")
        kind, pid, photo_id = m.groups()
        data = app.image_bytes(kind, pid, photo_id)
        self._send(200, data, "image/jpeg", cache="private, max-age=86400")

    # --- responses ---

    def _send_json(self, status: int, payload: Any) -> None:
        self._send(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def _error(self, status: int, key: str, detail: str, extra: dict | None = None) -> None:
        if self._sent:
            self.close_connection = True
            return
        payload = {"error": key, "detail": detail}
        if extra:
            payload.update(extra)
        self._send_json(status, payload)

    def _send(self, status: int, data: bytes, ctype: str, *, csp: str = DATA_CSP, cache: str = "no-store",
              location: str | None = None) -> None:
        # A body we did not read would be parsed as the next request on this keep-alive connection: close instead.
        unread = not self._body_read and (self.headers.get("Content-Length") or "0").strip() not in ("", "0")
        self.send_response(status)
        if location:
            self.send_header("Location", location)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", csp)
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if unread or self.headers.get("Transfer-Encoding"):
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self._sent = True
        if self.command != "HEAD":
            self.wfile.write(data)


class AlbumistServer(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows SO_REUSEADDR lets another process bind the same port; use SO_EXCLUSIVEADDRUSE there instead.
    allow_reuse_address = sys.platform != "win32"

    def __init__(self, address: tuple[str, int], app: App):
        self.app = app
        super().__init__(address, Handler)

    def server_bind(self) -> None:
        if sys.platform == "win32":
            import socket
            exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
            if exclusive is not None:
                self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        # Not HTTPServer.server_bind: it calls socket.getfqdn(), a reverse DNS lookup that can stall start-up for
        # seconds on some macOS/Windows networks. The name is only used in CGI environments.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name, self.server_port = host, port

    def handle_error(self, request, client_address) -> None:
        log.exception("connection error")


def create_app(data_dir: str, **kwargs: Any) -> App:
    """The application. Keyword seams: library, formats, layout, render, video (modules or fakes),
    pick_folder(purpose, initial) -> path | None and pick_save_file(suggested_name, initial_dir) -> path | None (raise
    PickerUnavailable when no dialog can be shown), pick_files(kind) -> [paths] | None (the archives of "Add from
    cloud"), opener(path), focus(), web_dir, token. The cloud sources' own seams live on cloud_api.state(app)."""
    return App(data_dir, **kwargs)


def make_server(app: App, port: int = 0) -> AlbumistServer:
    """Bind 127.0.0.1 (port 0 = a free port chosen by the OS) and record the port for the Host check."""
    httpd = AlbumistServer(("127.0.0.1", port), app)
    app.port = httpd.server_address[1]
    return httpd
