"""HTTP handlers of "Add from cloud" (SPEC §13.4) and the import job that ends every card of the dialog the same way:
a folder added to the album through the multi-folder path (§11.1), so dates, duplicates, arrange, undo and export work
unchanged.

`ROUTES` holds (method, pattern, handler); server.py appends them to its own table and calls each handler as
`handler(app, body, query, **groups)` under the usual Host + token checks. The one exception is the Google sign-in
callback (`OAUTH_PATH`): the system browser cannot carry the token, so server.py routes it to `oauth_callback`, which
answers only while a Google client is installed and accepts only the pending sign-in's one-time `state`.

Rules held here (SPEC §13.2):
- The browser never sends a filesystem path. Detected sources are addressed by their run-scoped id (`s-…`), picked
  archives by a ticket (`t-…`) this module hands out; a body with any field outside `IMPORT_FIELDS` is refused.
- Nothing is downloaded from a cloud without the user's confirmation: a sync folder is added with `cloud_ok` only
  when the request says `download: true` (the dialog's explicit "Download these N photos" step), a source that may
  download on any read needs that flag before it is touched, and an archive the sync client keeps only in the cloud
  is refused instead of opened.
- Imports are written only into a new folder under the import root (`cloud_import.import_root`), never into a sync
  folder, a photo folder of any album or the app data dir. A cancelled or failed import removes that folder and
  nothing else; the source archives are only read.
- Links open in the system browser from a fixed server-side list (`LINKS`); the page only names a key.

Seams for tests live on `state(app)`: `detect`, `mac`, `google_factory`, `import_home`, `open_url`.
"""

from __future__ import annotations

import logging
import os
import re
import secrets
import subprocess
import sys
import threading
from typing import Any, Callable

from . import cloud, cloud_google, cloud_import, cloud_mac
from .project import (
    MAX_FOLDERS,
    ProjectNotFound,
    StaleVersion,
    StoreError,
    folder_key,
    libraries_of,
    now_iso,
    validate_library,
)

log = logging.getLogger("albumist.cloud_api")

OAUTH_PATH = cloud_google.CALLBACK_PATH
TICKET_RE = re.compile(r"t-[0-9a-f]{8}")
ARCHIVE_SUFFIXES = (".zip", ".tgz", ".tar.gz")
MAX_ARCHIVES = 200        # files in one pick (a Takeout of a large library comes in 50 GB parts; 200 is ample)
MAX_TICKETS = 32          # picks remembered at once; the oldest is forgotten first
VIAS = frozenset({"folder", "archive", "mac", "google"})
IMPORT_FIELDS = frozenset({"version", "via", "source", "ticket", "collection", "download", "place"})
PLACES = frozenset({"by_date", "unplaced"})
# The links the dialog may open, by key. Opened in the system browser (or System Settings), never in the window.
LINKS = {
    "takeout": "https://takeout.google.com/",
    "icloud": "https://www.icloud.com/photos/",
    "mac_privacy_photos": "x-apple.systempreferences:com.apple.preference.security?Privacy_Photos",
    "mac_privacy_files": "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
}
# The import root's folder name per kind of import: `<slug>-<YYYYMMDD-HHMM>`.
_SLUGS = {"takeout": "takeout", "icloud_zip": "icloud", "zip": "zip", "photos_mac": "photos", "google": "google"}


def _server():
    """albumist.server, imported when a handler runs: server.py imports this module while it loads."""
    from . import server  # noqa: PLC0415

    return server


def _open_url(url: str) -> None:
    """Open one of LINKS (or Google's sign-in address) in the system browser / System Settings: argv, no shell."""
    if sys.platform == "win32":
        os.startfile(url)  # noqa: S606 - a fixed https address, no shell
        return
    argv = ["open", url] if sys.platform == "darwin" else ["xdg-open", url]
    subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     close_fds=True)


# ---------------------------------------------------------------- per-app state

class CloudState:
    """What the dialog's requests share for one running app: the detected sources, the running counts, the picked
    archives and the Google Photos client (it holds a pending sign-in, so there is one per app)."""

    def __init__(self, app) -> None:
        self.app = app
        self.lock = threading.Lock()
        self.registry = cloud.Registry()
        self.detected: list[cloud.Source] = []
        self.counts: dict[str, dict] = {}      # source id -> {"state", counts..., "cancel": Event}
        self.tickets: dict[str, dict] = {}     # ticket -> {"paths": [...], "kind": "takeout"|"zip"}
        self._google: Any = None
        # seams (tests replace them; production never does)
        self.detect: Callable[[], list[cloud.Source]] = cloud.detect_sources
        self.mac = cloud_mac
        self.google_factory: Callable[[], Any] = lambda: cloud_google.GooglePhotos.from_data_dir(app.data_dir)
        self.import_home: str | None = None    # None: the real home (Pictures/Albumist Imports)
        self.open_url: Callable[[str], None] = _open_url
        self.inspect_seconds = cloud_import.TGZ_INSPECT_SECONDS

    def google(self):
        """The Google Photos client, or None while no google_client.json is installed (looked for again next time)."""
        with self.lock:
            if self._google is None:
                self._google = self.google_factory()
            return self._google

    def mac_available(self) -> bool:
        try:
            return bool(self.mac.available())
        except Exception:  # noqa: BLE001 - a broken PhotoKit means "no Photos card", never a failed dialog
            log.exception("checking the Photos library failed")
            return False


_STATE_LOCK = threading.Lock()


def state(app) -> CloudState:
    """The app's CloudState, made on first use."""
    with _STATE_LOCK:
        st = getattr(app, "_cloud_state", None)
        if st is None:
            st = app._cloud_state = CloudState(app)
        return st


def _source(st: CloudState, source_id: Any) -> cloud.Source:
    try:
        return st.registry.get(source_id)
    except KeyError:
        raise _server().ApiError(404, "cloud_source_gone", "That source is not known; look again.") from None


def _avoid(app, st: CloudState) -> list[str]:
    """Folders an import must not land in: every album's photo folders, the detected sync folders, the data dir."""
    out = [app.data_dir]
    for project in app.store.list():
        out += [lib["path"] for lib in libraries_of(project)]
    with st.lock:
        out += [s.path for s in st.detected if not s.parts]
    return out


# ---------------------------------------------------------------- GET /api/cloud/sources

def api_sources(app, body, query):
    """Detect the sync folders and archives on this computer (metadata only; runs when the dialog opens)."""
    st = state(app)
    try:
        found = list(st.detect())
    except Exception:  # noqa: BLE001 - detection is best effort: the archive and Photos cards still work
        log.exception("cloud source detection failed")
        found = []
    for source in found:
        st.registry.add(source)
    with st.lock:
        st.detected = found
    try:
        root = cloud_import.imports_base(home=st.import_home, avoid=_avoid(app, st))
    except cloud_import.ArchiveError:
        root = ""
    return 200, {"sources": [s.public() for s in found], "photos_mac": st.mac_available(),
                 "google": st.google() is not None, "import_root": root}


# ---------------------------------------------------------------- counting

def api_count_start(app, body, query):
    st = state(app)
    source = _source(st, body.get("source"))
    if source.kind == "photos_mac":
        raise _server().ApiError(400, "bad_args", "The Photos library is not counted.")
    with st.lock:
        entry = st.counts.get(source.id)
        if entry is not None and entry["state"] == "running":
            return 200, {"started": True}
        entry = st.counts[source.id] = {"state": "running", "cancel": threading.Event()}
    threading.Thread(target=_run_count, args=(st, source, entry), name="albumist-cloud-count", daemon=True).start()
    return 200, {"started": True}


def _run_count(st: CloudState, source: cloud.Source, entry: dict) -> None:
    """How many photos a source holds, on this computer and only in the cloud. A folder is counted from directory
    listings alone; an archive from its central directory, unless the sync client keeps it only in the cloud (any
    read would download it: no count then)."""
    try:
        if source.parts:
            if source.state == cloud.MAY_DOWNLOAD:
                out = {"state": "unknown"}
            else:
                info = cloud_import.inspect_archives(list(source.parts), seconds=st.inspect_seconds, videos=False,
                                                     cancel=entry["cancel"])
                out = {"state": "done", "local": info["photos"], "cloud_only": 0, "cloud_only_bytes": 0,
                       "truncated": bool(info.get("estimated"))}
        else:
            found = cloud.count(source.path, entry["cancel"])
            out = {"state": "done", **{k: found[k] for k in ("local", "cloud_only", "cloud_only_bytes", "truncated")}}
    except PermissionError:
        out = {"state": "needs_permission"}
    except (OSError, cloud_import.ArchiveError, cloud_import.Cancelled) as exc:
        log.warning("counting a %s source failed: %s", source.kind, type(exc).__name__)
        out = {"state": "error", "error": getattr(exc, "key", "count_failed")}
    except Exception:  # noqa: BLE001 - a count is advisory; the dialog says "could not count"
        log.exception("counting a %s source crashed", source.kind)
        out = {"state": "error", "error": "count_failed"}
    with st.lock:
        entry.update(out)


def api_count_status(app, body, query):
    st = state(app)
    source = _source(st, (query.get("source") or [None])[0])
    with st.lock:
        entry = dict(st.counts.get(source.id) or {"state": "idle"})
    entry.pop("cancel", None)
    return 200, {"state": entry.get("state", "idle"), "local": entry.get("local", 0),
                 "cloud_only": entry.get("cloud_only", 0), "cloud_only_bytes": entry.get("cloud_only_bytes", 0),
                 "truncated": entry.get("truncated", False), "error": entry.get("error")}


# ---------------------------------------------------------------- picking archives

def _is_archive(name: str) -> bool:
    return name.lower().endswith(ARCHIVE_SUFFIXES)


def _picked_paths(picked: Any) -> list[str]:
    """The archives the native dialog returned: absolute paths of existing .zip / .tgz files, each once."""
    srv = _server()
    if isinstance(picked, str):
        picked = [picked]
    if not isinstance(picked, (list, tuple)) or len(picked) > MAX_ARCHIVES:
        raise srv.ApiError(400, "archive_unreadable", "Choose up to 200 archives.")
    out: list[str] = []
    seen: set[str] = set()
    for path in picked:
        if not isinstance(path, str) or not path or "\x00" in path or not os.path.isabs(path):
            raise srv.ApiError(400, "archive_unreadable", "The dialog returned an unusable path.")
        if not _is_archive(path) or not os.path.isfile(path):
            raise srv.ApiError(400, "archive_unreadable", "Only .zip and .tgz archives can be imported.")
        key = os.path.normcase(os.path.abspath(path))
        if key not in seen:
            seen.add(key)
            out.append(os.path.abspath(path))
    if not out:
        raise srv.ApiError(400, "archive_unreadable", "No archive was chosen.")
    return out


def api_pick_archives(app, body, query):
    """The native multi-file dialog for Takeout parts and zips. Inspects what was picked (the zip central directory;
    a .tgz for at most a few seconds) and answers a ticket that names the files from then on."""
    srv = _server()
    st = state(app)
    picker = app.pick_files
    if picker is None:
        return 200, {"unsupported": True}
    if not app._dialog_lock.acquire(blocking=False):
        raise srv.ApiError(409, "dialog_open", "A file dialog is already open.")
    try:
        picked = picker("archives")
    except srv.PickerUnavailable:
        return 200, {"unsupported": True}
    except Exception:  # noqa: BLE001 - the dialog failing is reported, the app keeps running
        log.exception("the archive dialog failed")
        raise srv.ApiError(500, "dialog_failed", "The file dialog could not be shown.") from None
    finally:
        app._dialog_lock.release()
    if not picked:
        return 200, {"cancelled": True}
    archives = _picked_paths(picked)
    for path in archives:
        try:
            remote = cloud.is_cloud_only(os.stat(path), path)
        except OSError:
            raise srv.ApiError(400, "archive_unreadable", "An archive cannot be read.") from None
        if remote:  # reading it, even its directory, would make the sync client download the whole file
            raise srv.ApiError(400, "archive_cloud_only", "An archive is only in the cloud; download it first.")
    try:
        info = cloud_import.inspect_archives(archives, seconds=st.inspect_seconds, videos=False)
    except cloud_import.ArchiveError as exc:
        log.info("picked archives refused: %s", exc.key)
        raise srv.ApiError(400, exc.key, "The archive cannot be imported.") from None
    ticket = "t-" + secrets.token_hex(4)
    with st.lock:
        st.tickets[ticket] = {"paths": archives, "kind": info["kind"]}
        while len(st.tickets) > MAX_TICKETS:
            st.tickets.pop(next(iter(st.tickets)))
    files = [{"name": os.path.basename(p), "size": os.path.getsize(p)} for p in archives]
    return 200, {"ticket": ticket, "files": files, "kind": info["kind"], "photos": info["photos"],
                 "bytes": info["bytes"], "missing_parts": info["missing_parts"]}


# ---------------------------------------------------------------- macOS Photos

def api_mac_collections(app, body, query):
    """The Photos albums and years. Asks for permission first (the system prompt shows only while undecided)."""
    srv = _server()
    st = state(app)
    if not st.mac_available():
        raise srv.ApiError(400, "photos_unavailable", "The Photos library cannot be read by this build.")
    try:
        auth = st.mac.authorize()
        if auth not in ("authorized", "limited"):
            return 200, {"auth": "denied", "collections": []}
        return 200, {"auth": auth, "collections": st.mac.collections()}
    except st.mac.PhotosError as exc:
        if exc.key == "photos_denied":
            return 200, {"auth": "denied", "collections": []}
        log.warning("listing the Photos library failed: %s", exc.key)
        raise srv.ApiError(500, exc.key, "The Photos library could not be read.") from None


# ---------------------------------------------------------------- links

def api_open_link(app, body, query):
    srv = _server()
    key = body.get("link")
    url = LINKS.get(key) if isinstance(key, str) else None
    if url is None or (key.startswith("mac_") and sys.platform != "darwin"):
        raise srv.ApiError(400, "bad_args", "Unknown link.")
    try:
        state(app).open_url(url)
    except Exception:  # noqa: BLE001 - the dialog shows the address instead
        log.exception("opening the %s link failed", key)
        raise srv.ApiError(500, "open_failed", "The browser could not be opened.") from None
    return 200, {"opened": True}


# ---------------------------------------------------------------- the import

def _plan(app, st: CloudState, body: dict, libs: list[dict]) -> dict:
    """What the import will do, checked before the job starts: every id resolved server-side, every refusal now."""
    srv = _server()
    via, download = body.get("via"), body.get("download", False)
    if via not in VIAS:
        raise srv.ApiError(400, "bad_args", "via must be folder, archive, mac or google.")
    if not isinstance(download, bool):
        raise srv.ApiError(400, "bad_args", "download must be true or false.")

    def consent(source: cloud.Source) -> None:
        if source.state == cloud.NEEDS_PERMISSION:
            raise srv.ApiError(400, "library_unreadable", "Albumist may not read that folder yet.")
        if source.state == cloud.MAY_DOWNLOAD and not download:  # any read there may download: ask first
            raise srv.ApiError(400, "download_consent_required", "Confirm the download first.")

    if via in ("folder", "archive") and body.get("source") is not None:
        if body.get("ticket") is not None:
            raise srv.ApiError(400, "bad_args", "Send a source or a ticket, not both.")
        source = _source(st, body.get("source"))
        if source.kind == "photos_mac":
            raise srv.ApiError(400, "bad_args", "Use via mac for the Photos library.")
        consent(source)
        if source.parts:  # Takeout parts or an icloud.com zip found in Downloads: imported, never used in place
            return {"via": "archive", "archives": list(source.parts), "origin": source.kind}
        if via == "archive":
            raise srv.ApiError(400, "bad_args", "That source is a folder, not an archive.")
        real = validate_library(source.path, app.data_dir, libs)
        return {"via": "folder", "path": real, "origin": source.kind, "cloud_ok": download}
    if via == "archive":
        ticket = body.get("ticket")
        if not isinstance(ticket, str) or not TICKET_RE.fullmatch(ticket):
            raise srv.ApiError(400, "bad_args", "Pick the archives first.")
        with st.lock:
            picked = st.tickets.get(ticket)
        if picked is None:
            raise srv.ApiError(404, "cloud_source_gone", "Pick the archives again.")
        return {"via": "archive", "archives": list(picked["paths"]),
                "origin": "takeout" if picked["kind"] == "takeout" else "zip"}
    if via == "folder":
        raise srv.ApiError(400, "bad_args", "Name the folder by its source id.")
    if via == "mac":
        if not st.mac_available():
            raise srv.ApiError(400, "photos_unavailable", "The Photos library cannot be read by this build.")
        collection = body.get("collection")
        try:
            st.mac.parse_collection_id(collection)
        except (ValueError, TypeError):
            raise srv.ApiError(400, "bad_args", "Unknown Photos album.") from None
        return {"via": "mac", "collection": collection, "download": download, "origin": "photos_mac"}
    if st.google() is None:
        raise srv.ApiError(400, "google_not_configured", "Google Photos is not set up in this build.")
    return {"via": "google", "origin": "google"}


def api_import_start(app, body, query, pid):
    """POST /api/projects/<id>/cloud: start the job that imports (or picks) the photos and adds their folder."""
    srv = _server()
    st = state(app)
    unknown = set(body) - IMPORT_FIELDS
    if unknown:
        raise srv.ApiError(400, "bad_args", f"{sorted(unknown)[0][:40]}: unknown field")
    version = srv.App.version_of(body)
    place = body.get("place", "by_date")
    if place not in PLACES:
        raise srv.ApiError(400, "bad_args", "place must be by_date or unplaced.")
    if not app.store.exists(pid):
        raise ProjectNotFound(pid)
    project = app.store.load(pid)
    if project.get("version") != version:
        raise StaleVersion(int(project.get("version", 0)))
    if app.job_running(pid):
        raise srv.ApiError(409, "job_running", "Another task is still running for this album.")
    libs = libraries_of(project)
    if len(libs) >= MAX_FOLDERS:
        raise StoreError("too_many_folders", f"An album can have at most {MAX_FOLDERS} photo folders.")
    plan = _plan(app, st, body, libs)
    auth_url = None
    if plan["via"] == "google":
        auth_url = st.google().start(app.port)["auth_url"]
        if not auth_url.startswith(cloud_google.GOOGLE.auth + "?"):
            raise srv.ApiError(500, "google_failed", "The Google sign-in address is not Google's.")
    job = app.start_job(pid, "cloud", lambda job, p, pl, by_date: _run_import(app, job, p, pl, by_date),
                        plan, place == "by_date")
    if auth_url is not None:
        try:
            st.open_url(auth_url)  # the sign-in and Google's picker run in the system browser, never in the window
        except Exception:  # noqa: BLE001
            log.exception("the browser could not be opened for the Google sign-in")
            job.cancel.set()
            raise srv.ApiError(500, "google_failed", "The browser could not be opened.") from None
    return 200, {"started": True}


class _ScanProgress:
    """What run_scan needs of a job: its index / thumbs / arrange phases all show as the import's "scan" phase."""

    def __init__(self, job) -> None:
        self._job = job
        self.cancel = job.cancel

    def progress(self, phase, done, total) -> None:
        self._job.progress("scan", done, total)


def _discard(folder: str | None) -> None:
    if folder and os.path.isdir(folder):
        try:
            cloud_import.discard_import(folder)
        except OSError as exc:
            log.warning("could not remove an unfinished import folder: %s", type(exc).__name__)


def _fill(st: CloudState, job, plan: dict, dest: str) -> dict:
    """Write the photos into `dest`; returns {"photos", "skipped_cloud_only", "warnings"}. Raises JobCancelled /
    JobError; whatever it wrote is gone again by then (`dest` is the caller's to remove)."""
    srv = _server()
    via = plan["via"]
    if via == "archive":
        def progress(phase, done, total):  # a .tgz is read once before the copy: shown as copying
            job.progress("copy", done, total)
        try:
            out = cloud_import.extract(plan["archives"], dest, progress, job.cancel, videos=False)
        except cloud_import.Cancelled:
            raise srv.JobCancelled() from None
        except cloud_import.ArchiveError as exc:
            raise srv.JobError(exc.key, "The archive could not be imported.") from None
        warnings = ["takeout_part_missing"] if out.get("missing_parts") else []
        return {"photos": int(out.get("photos", 0)), "skipped_cloud_only": 0, "warnings": warnings}
    if via == "mac":
        phase = "download" if plan["download"] else "copy"
        try:
            out = st.mac.export(plan["collection"], dest, lambda done, total: job.progress(phase, done, total),
                                job.cancel, download=plan["download"])
        except st.mac.Cancelled:
            raise srv.JobCancelled() from None
        except st.mac.PhotosError as exc:
            raise srv.JobError(exc.key, "The Photos library could not be exported.") from None
        except ValueError:
            raise srv.JobError("bad_args", "Unknown Photos album.") from None
        return {"photos": int(out.get("written", 0)), "skipped_cloud_only": int(out.get("skipped_cloud_only", 0)),
                "warnings": []}
    google = st.google()
    if google is None:
        raise srv.JobError("google_not_configured", "Google Photos is not set up in this build.")
    try:
        out = google.pick(dest, lambda phase, done, total: job.progress(phase, done, total), job.cancel)
    except cloud_google.Cancelled:
        raise srv.JobCancelled() from None
    except cloud_google.GoogleError as exc:
        raise srv.JobError(exc.key, exc.detail[:200]) from None
    return {"photos": int(out.get("written", 0)), "skipped_cloud_only": 0, "warnings": []}


def _add_folder(app, pid: str, path: str, plan: dict) -> str:
    """Add `path` to the album as one undo step, like POST …/folders; returns its folder key."""
    added: dict = {}

    def change(p: dict) -> None:
        libs = libraries_of(p)
        if len(libs) >= MAX_FOLDERS:
            raise StoreError("too_many_folders", f"An album can have at most {MAX_FOLDERS} photo folders.")
        real = validate_library(path, app.data_dir, libs)
        key = folder_key(real, {lib["key"] for lib in libs}) if libs else ""
        entry = {"key": key, "path": real, "added": now_iso(), "origin": plan["origin"]}
        if plan.get("cloud_ok"):
            entry["cloud_ok"] = True  # set only by the dialog's explicit download confirmation
        p["libraries"] = libs + [entry]
        added["key"] = key
    app.store.mutate(pid, None, change)
    app._forget(pid)
    return added["key"]


def _run_import(app, job, pid: str, plan: dict, by_date: bool) -> dict:
    """The job: import into a new folder (or take the sync folder in place), add it, scan it. Result:
    {"added", "skipped_cloud_only", "folder_key", "warnings", "photos"}."""
    srv = _server()
    st = state(app)
    filled = {"photos": None, "skipped_cloud_only": 0, "warnings": []}
    dest = None
    if plan["via"] == "folder":
        path = plan["path"]
        if not os.path.isdir(path):
            raise srv.JobError("cloud_source_gone", "The folder is no longer there.")
    else:
        job.progress("copy", 0, 0)
        try:
            dest = cloud_import.import_root(_SLUGS[plan["origin"]], home=st.import_home, avoid=_avoid(app, st))
        except cloud_import.ArchiveError as exc:
            raise srv.JobError(exc.key, "No folder for the imported photos could be made.") from None
        try:
            filled = _fill(st, job, plan, dest)
        except BaseException:
            _discard(dest)
            raise
        if filled["photos"] <= 0:  # nothing to add: an empty import folder is not left behind
            _discard(dest)
            return {"added": 0, "skipped_cloud_only": filled["skipped_cloud_only"], "folder_key": None,
                    "warnings": filled["warnings"], "photos": 0}
        path = dest
    try:
        key = _add_folder(app, pid, path, plan)
    except BaseException:
        _discard(dest)  # an import the album cannot take is removed; a sync folder is never touched
        raise
    result = app.run_scan(_ScanProgress(job), pid, by_date, key, False)  # folded into the add's undo step
    skipped = int((result.get("cloud_only") or {}).get(key, 0)) + filled["skipped_cloud_only"]
    log.info("cloud import (%s) added %s photos to %s", plan["origin"], result.get("new", 0), pid)
    return {"added": int(result.get("new", 0)), "skipped_cloud_only": skipped, "folder_key": key,
            "warnings": filled["warnings"], "photos": int(result.get("photos", 0))}


def api_import_status(app, body, query, pid):
    if not app.store.exists(pid):
        raise ProjectNotFound(pid)
    job = app.job(pid, "cloud")
    if job is None:
        return 200, {"state": "idle", "phase": "", "done": 0, "total": 0, "result": None, "error": None,
                     "detail": None}
    return 200, job.status()


def api_import_cancel(app, body, query, pid):
    if not app.store.exists(pid):
        raise ProjectNotFound(pid)
    job = app.job(pid, "cloud")
    if job is None or job.state != "running":
        return 200, {"cancelled": False}
    job.cancel.set()
    return 200, {"cancelled": True}


# ---------------------------------------------------------------- Google's sign-in callback

def oauth_callback(app, query: dict) -> tuple[int, str | None, bytes, str] | None:
    """GET /oauth/google (no token: a browser redirect cannot carry it). None (404) unless a Google client is
    installed; otherwise cloud_google checks the one-time `state` and answers a redirect to Google's picker or a
    static "return to Albumist" page: (status, location, body, content type)."""
    google = state(app).google()
    if google is None:
        return None
    reply = google.callback(query)
    return reply.status, reply.location, reply.body, reply.content_type


_GET, _POST = "GET", "POST"
_PID = r"(?P<pid>[^/]+)"
ROUTES: list[tuple[str, re.Pattern, Callable]] = [(m, re.compile(f"^{p}$"), h) for m, p, h in [
    (_GET, "/api/cloud/sources", api_sources),
    (_POST, "/api/cloud/count", api_count_start),
    (_GET, "/api/cloud/count", api_count_status),
    (_POST, "/api/cloud/pick-archives", api_pick_archives),
    (_GET, "/api/cloud/mac/collections", api_mac_collections),
    (_POST, "/api/cloud/open-link", api_open_link),
    (_POST, f"/api/projects/{_PID}/cloud", api_import_start),
    (_GET, f"/api/projects/{_PID}/cloud", api_import_status),
    (_POST, f"/api/projects/{_PID}/cloud/cancel", api_import_cancel),
]]
