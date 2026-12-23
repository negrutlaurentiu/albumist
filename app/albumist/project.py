"""Project store: one folder per album under <data>/projects/<id>/.

Layout of a project folder:
    project.json            the album (name, libraries, format, pages, unplaced, excluded, slideshow, version, ...)
    index.json              the library index {"v": 2, "photos": {id: Photo}, "scanned": iso}
    history/u-NNNNNN.json   undo snapshots (newest = highest number, at most HISTORY_DEPTH)
    history/r-NNNNNN.json   redo snapshots
    thumbs/<photo id>.jpg   480 px thumbnails
    previews/<photo id>.jpg 1600 px previews (made on demand)

Every write is atomic (temp file in the same folder + os.replace) and private (0600 files, 0700 folders where the
OS supports modes). A per-project lock spans each read-modify-write, so concurrent requests never lose an update.
This module never writes inside the user's photo folders: it only stores their paths.
"""

from __future__ import annotations

import copy
import hashlib
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import threading
import time
from datetime import datetime
from typing import Any, Callable

from . import paths

log = logging.getLogger("albumist.project")

HISTORY_DEPTH = 50
NAME_MAX = 100

PROJECT_ID_RE = re.compile(r"^[0-9a-f]{12}$")
PHOTO_ID_RE = re.compile(r"^p[0-9a-f]{11}$")
_HISTORY_FILE_RE = re.compile(r"^([ur])-(\d{6,})\.json$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")

# The parts of a project that undo/redo restore. The whole format is kept (a superset of format.sides) so undoing a
# format change restores pages that match their slots; the folder list so removing a folder is undone with its
# photos; the slideshow settings and the date fixes because they are edits like any other (a date fix that moved
# photos is undone in one step with the pages it changed).
SNAPSHOT_KEYS = ("pages", "unplaced", "excluded", "format", "libraries", "slideshow", "date_fixes")
# Snapshot keys whose null means "absent" (restoring it removes the field) rather than "not recorded".
NULLABLE_SNAPSHOT_KEYS = ("slideshow", "date_fixes")
INDEX_VERSION = 2  # v2: photos carry camera, taken_raw, phone and date_prec (SPEC §12.2)
FOLDER_KEY_RE = re.compile(r"^(?:|f[0-9a-f]{7,40})$")
ORIGIN_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")  # a folder's "origin": a cloud source kind or an import kind
MAX_FOLDERS = 20


class StoreError(ValueError):
    """A request the store refuses. `key` is the API error key, the message is short English."""

    def __init__(self, key: str, detail: str):
        super().__init__(detail)
        self.key = key


class ProjectNotFound(StoreError):
    def __init__(self, pid: str = ""):
        super().__init__("project_not_found", "No such project.")
        self.pid = pid


class StaleVersion(StoreError):
    def __init__(self, current: int):
        super().__init__("stale_version", "The album changed since it was loaded.")
        self.current = current


class NothingToUndo(StoreError):
    def __init__(self, what: str):
        super().__init__(f"nothing_to_{what}", f"Nothing to {what}.")


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def clean_name(name: Any) -> str:
    """Album name typed by the user: control characters removed, whitespace collapsed, 1..NAME_MAX chars."""
    if not isinstance(name, str):
        raise StoreError("bad_name", "The album name must be text.")
    cleaned = re.sub(r"\s+", " ", _CONTROL_RE.sub(" ", name)).strip()
    if not cleaned:
        raise StoreError("bad_name", "The album name is empty.")
    return cleaned[:NAME_MAX].strip()


def empty_pages(fmt: dict) -> list:
    return [{"slots": [None] * len(fmt["slots"])} for _ in range(int(fmt["sides"]))]


def snapshot(project: dict) -> dict:
    return {k: copy.deepcopy(project.get(k)) for k in SNAPSHOT_KEYS}


# ---------- photo folders (libraries) ----------

def folder_key(path: str, taken=()) -> str:
    """Key of a folder added to an album: "f" + 7 hex of sha1(its path), unique among `taken` (a clash between two
    different paths is resolved by hashing again with a counter). The key never changes once stored."""
    n = 0
    while True:
        source = path if n == 0 else f"{path}|{n}"
        key = "f" + hashlib.sha1(source.encode("utf-8", "surrogatepass")).hexdigest()[:7]
        if key not in taken:
            return key
        n += 1


def libraries_of(project: dict) -> list[dict]:
    """The album's photo folders, [{"key", "path", "added"}], ignoring malformed entries of a hand-edited file.

    A folder added from the "Add from cloud" dialog (SPEC §13.4) also keeps `origin` (where it came from, e.g.
    "onedrive" or "takeout") and `cloud_ok: true` when the user confirmed downloading its cloud-only photos; a
    scan skips cloud-only files of every other folder (library.scan_libraries)."""
    out, seen = [], set()
    for lib in project.get("libraries") or [] if isinstance(project, dict) else []:
        if not isinstance(lib, dict):
            continue
        key, path = lib.get("key"), lib.get("path")
        if not isinstance(key, str) or not FOLDER_KEY_RE.match(key) or key in seen:
            continue
        if not isinstance(path, str) or not path or "\x00" in path or not os.path.isabs(path):
            continue
        seen.add(key)
        entry = {"key": key, "path": path, "added": lib.get("added")}
        if lib.get("cloud_ok") is True:
            entry["cloud_ok"] = True
        origin = lib.get("origin")
        if isinstance(origin, str) and ORIGIN_RE.match(origin):
            entry["origin"] = origin
        out.append(entry)
    return out


def new_libraries(paths_in_order: list[str]) -> list[dict]:
    """Folder entries for a new album: the first folder gets key "" (the v0.1 id formula, so a one-folder album
    is the same as before), each other one a hashed key."""
    stamp = now_iso()
    out: list[dict] = []
    for i, path in enumerate(paths_in_order):
        key = "" if i == 0 else folder_key(path, {lib["key"] for lib in out})
        out.append({"key": key, "path": path, "added": stamp})
    return out


def migrate(project: dict) -> bool:
    """v0.1 -> v0.2 in place: "library" becomes "libraries" with that folder under key "" (photo ids unchanged).
    Returns True when something changed."""
    if "libraries" in project:
        return False
    lib = project.pop("library", None)
    project["libraries"] = ([{"key": "", "path": lib, "added": project.get("created")}]
                            if isinstance(lib, str) and lib else [])
    return True


# ---------- low-level file helpers ----------

def _mkdir_private(path: str) -> None:
    os.makedirs(path, mode=0o700, exist_ok=True)


def atomic_write_bytes(path: str, data: bytes) -> None:
    """Write via a private temp file in the same folder, fsync, then os.replace (never a torn or 0644 file)."""
    folder = os.path.dirname(path)
    _mkdir_private(folder)
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".tmp-", suffix=".part")  # O_EXCL, mode 0600
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        _replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError as exc:
            log.warning("could not remove temp file %s: %r", tmp, exc)
        raise


def _replace(src: str, dst: str) -> None:
    # Windows refuses to replace a file another thread or a virus scanner has open for a moment: retry briefly.
    attempts = 20 if sys.platform == "win32" else 1
    for attempt in range(attempts):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(0.05)


def atomic_write_json(path: str, obj: Any) -> None:
    atomic_write_bytes(path, json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def read_json(path: str) -> Any:
    # On Windows a file being replaced by another thread (os.replace in atomic_write_bytes) is briefly refused to
    # readers with a sharing violation (PermissionError): retry like _replace does, instead of failing the request.
    attempts = 20 if sys.platform == "win32" else 1
    for attempt in range(attempts):
        try:
            with open(path, "rb") as fh:
                return json.loads(fh.read().decode("utf-8"))
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(0.05)


# ---------- validation of the two client paths the app accepts ----------

def validate_library(path: Any, data_dir: str, others=()) -> str:
    """A photo folder chosen for an album: absolute, existing, readable directory. Returns its real path.

    A folder that contains the app data folder (or sits inside it) is refused: thumbnails would then be written
    inside it, and a scan would index Albumist's own files. A folder that is, contains or sits inside one of
    `others` (the album's other folders) is refused too: its photos would be in the album twice.
    """
    if not isinstance(path, str) or not path or "\x00" in path or len(path) > 4096:
        raise StoreError("library_invalid", "The photo folder path is invalid.")
    if not os.path.isabs(path):
        raise StoreError("library_invalid", "The photo folder path must be absolute.")
    real = os.path.realpath(path)
    if not os.path.isdir(real):
        raise StoreError("library_not_found", "The photo folder does not exist.")
    if not os.access(real, os.R_OK | os.X_OK):
        raise StoreError("library_unreadable", "The photo folder cannot be read.")
    if paths.is_within(data_dir, real) or paths.is_within(real, data_dir):
        raise StoreError("library_overlaps_app_data", "The photo folder overlaps Albumist's own data folder.")
    for other in paths.folder_paths(others):
        if paths.is_within(real, other) or paths.is_within(other, real):
            raise StoreError("folder_overlaps", "This folder is already in the album, or inside or around one that is.")
    return real


def _writable_parent(dest: str) -> bool:
    parent = os.path.dirname(dest)
    while parent and not os.path.exists(parent):
        nxt = os.path.dirname(parent)
        if nxt == parent:
            break
        parent = nxt
    return bool(parent) and os.path.isdir(parent) and os.access(parent, os.W_OK | os.X_OK)


def validate_export_dest(path: Any, library) -> str:
    """An export destination: absolute, a directory or creatable, and NOT inside any of the album's photo folders
    (`library`: one path, or the album's folders). Returns it normalised."""
    if not isinstance(path, str) or not path or "\x00" in path or len(path) > 4096:
        raise StoreError("export_dest_invalid", "The export folder path is invalid.")
    if not os.path.isabs(path):
        raise StoreError("export_dest_invalid", "The export folder path must be absolute.")
    dest = os.path.normpath(os.path.abspath(path))
    if paths.within_any(dest, library):
        raise StoreError("export_dest_in_library", "The export folder cannot be inside a photo folder.")
    if os.path.exists(dest):
        if not os.path.isdir(dest):
            raise StoreError("export_dest_invalid", "The export path is a file, not a folder.")
        if not os.access(dest, os.W_OK | os.X_OK):
            raise StoreError("export_dest_unwritable", "The export folder is not writable.")
        return dest
    if not _writable_parent(dest):
        raise StoreError("export_dest_unwritable", "The export folder cannot be created there.")
    return dest


def validate_video_dest(path: Any, library) -> str:
    """A video file to write: absolute, ending in .mp4, not a folder, its folder existing or creatable and writable,
    and NOT inside any photo folder (`library` as in validate_export_dest). Returns it normalised. An existing file
    is accepted here; the caller writes beside it (paths.unique_file) instead of over it."""
    if not isinstance(path, str) or not path or "\x00" in path or len(path) > 4096:
        raise StoreError("video_dest_invalid", "The video file path is invalid.")
    if not os.path.isabs(path):
        raise StoreError("video_dest_invalid", "The video file path must be absolute.")
    dest = os.path.normpath(os.path.abspath(path))
    if os.path.splitext(dest)[1].lower() != ".mp4" or not os.path.splitext(os.path.basename(dest))[0].strip():
        raise StoreError("video_dest_invalid", "The video file must be an .mp4 file.")
    if paths.within_any(dest, library):
        raise StoreError("export_dest_in_library", "The video cannot be saved inside a photo folder.")
    if os.path.isdir(dest):
        raise StoreError("video_dest_invalid", "The video path is a folder.")
    folder = os.path.dirname(dest)
    if os.path.isdir(folder):
        if not os.access(folder, os.W_OK | os.X_OK):
            raise StoreError("export_dest_unwritable", "The video folder is not writable.")
    elif os.path.exists(folder) or not _writable_parent(folder):
        raise StoreError("export_dest_unwritable", "The video folder cannot be created there.")
    return dest


# ---------- the store ----------

class ProjectStore:
    def __init__(self, data_dir: str):
        self.data_dir = os.path.abspath(data_dir)
        self.projects_dir = os.path.join(self.data_dir, "projects")
        _mkdir_private(self.projects_dir)
        self._locks: dict[str, threading.RLock] = {}
        self._locks_guard = threading.Lock()
        self._settings_lock = threading.Lock()

    # --- ids, folders, locks ---

    def _check_id(self, pid: Any) -> str:
        if not isinstance(pid, str) or not PROJECT_ID_RE.match(pid):
            raise ProjectNotFound(str(pid)[:40])
        return pid

    def project_dir(self, pid: str) -> str:
        return os.path.join(self.projects_dir, self._check_id(pid))

    def thumb_path(self, pid: str, photo_id: str) -> str:
        return self._photo_file(pid, "thumbs", photo_id)

    def preview_path(self, pid: str, photo_id: str) -> str:
        return self._photo_file(pid, "previews", photo_id)

    def _photo_file(self, pid: str, kind: str, photo_id: str) -> str:
        if not isinstance(photo_id, str) or not PHOTO_ID_RE.match(photo_id):
            raise StoreError("photo_not_found", "No such photo.")
        folder = os.path.join(self.project_dir(pid), kind)
        _mkdir_private(folder)
        return os.path.join(folder, photo_id + ".jpg")

    def lock(self, pid: str) -> threading.RLock:
        """The lock that must span every read-modify-write of one project."""
        self._check_id(pid)
        with self._locks_guard:
            lk = self._locks.get(pid)
            if lk is None:
                lk = self._locks[pid] = threading.RLock()
            return lk

    def exists(self, pid: Any) -> bool:
        try:
            return os.path.isfile(os.path.join(self.project_dir(pid), "project.json"))
        except ProjectNotFound:
            return False

    # --- project.json ---

    def create(self, name: Any, library, fmt: dict, lang: str = "ro") -> dict:
        """A new, empty album (no photos placed yet). `library` (one folder path, or a list of them, in order) and
        `fmt` must already be validated."""
        name = clean_name(name)
        libraries = new_libraries([library] if isinstance(library, str) else list(library))
        for _ in range(10):
            pid = os.urandom(6).hex()
            folder = os.path.join(self.projects_dir, pid)
            try:
                os.mkdir(folder, 0o700)
                break
            except FileExistsError:
                continue
        else:  # pragma: no cover - 48 random bits colliding ten times
            raise RuntimeError("could not allocate a project id")
        stamp = now_iso()
        project = {
            "id": pid,
            "name": name,
            "libraries": libraries,
            "format": copy.deepcopy(fmt),
            "pages": empty_pages(fmt),
            "unplaced": [],
            "excluded": [],
            "version": 1,
            "created": stamp,
            "updated": stamp,
            "export_dir": None,
            "lang_names": lang if lang in ("ro", "en") else "ro",
        }
        with self.lock(pid):
            for sub in ("history", "thumbs", "previews"):
                _mkdir_private(os.path.join(folder, sub))
            self._write_project(project)
        return project

    def load(self, pid: Any) -> dict:
        """The album. One saved by v0.1 (a single "library") is migrated to "libraries" and saved back, once."""
        project = self._read(pid)
        if "libraries" not in project:
            with self.lock(pid):
                project = self._read(pid)
                if migrate(project):
                    self._write_project(project)
                    log.info("album %s migrated to several photo folders", pid)
        return project

    def _read(self, pid: Any) -> dict:
        path = os.path.join(self.project_dir(pid), "project.json")
        try:
            project = read_json(path)
        except FileNotFoundError:
            raise ProjectNotFound(pid) from None
        if not isinstance(project, dict) or project.get("id") != pid:
            raise StoreError("project_corrupt", "The album file is damaged.")
        return project

    def _write_project(self, project: dict) -> None:
        atomic_write_json(os.path.join(self.project_dir(project["id"]), "project.json"), project)

    def save(self, project: dict, *, bump: bool = True) -> dict:
        """Write a project; `bump` increments the version and stamps `updated`. Call under `lock(pid)`."""
        if bump:
            project["version"] = int(project.get("version", 0)) + 1
            project["updated"] = now_iso()
        self._write_project(project)
        return project

    def mutate(self, pid: str, expected_version: int | None, change: Callable[[dict], dict | None],
               *, history: bool = True) -> dict:
        """Load, check the client's version, apply `change`, record undo, bump the version and save, under the lock.

        `change` receives a deep copy and returns the new project (or mutates it in place and returns None). If it
        raises, nothing is written.
        """
        with self.lock(pid):
            current = self.load(pid)
            if expected_version is not None and current.get("version") != expected_version:
                raise StaleVersion(int(current.get("version", 0)))
            before = snapshot(current)
            work = copy.deepcopy(current)
            result = change(work)
            new = work if result is None else result
            if history and snapshot(new) != before:
                self._push(pid, "u", before)
                self._clear(pid, "r")
            return self.save(new)

    def set_fields(self, pid: str, **fields: Any) -> dict:
        """Change bookkeeping fields (e.g. export_dir) without a version bump or undo entry."""
        with self.lock(pid):
            project = self.load(pid)
            project.update(fields)
            return self.save(project, bump=False)

    def delete(self, pid: Any) -> None:
        """Remove the album's app data (index, thumbnails, history). Never touches the photo library."""
        folder = self.project_dir(pid)
        with self.lock(pid):
            if not os.path.isfile(os.path.join(folder, "project.json")):
                raise ProjectNotFound(pid)
            # Rename first so a half-finished delete never leaves a project that loads.
            trash = os.path.join(self.projects_dir, f".deleted-{pid}-{os.urandom(3).hex()}")
            os.replace(folder, trash)
            _rmtree_logged(trash)
        with self._locks_guard:
            self._locks.pop(pid, None)

    def list(self) -> list[dict]:
        """Every loadable project, newest `updated` first. Damaged ones are skipped (logged by the caller's view)."""
        out = []
        try:
            names = os.listdir(self.projects_dir)
        except FileNotFoundError:
            return out
        for name in names:
            if not PROJECT_ID_RE.match(name):
                continue
            try:
                out.append(self.load(name))
            except (StoreError, OSError, ValueError) as exc:
                log.warning("skipping unreadable project %s: %r", name, exc)
        out.sort(key=lambda p: p.get("updated") or "", reverse=True)
        return out

    # --- index.json ---

    def index_path(self, pid: str) -> str:
        return os.path.join(self.project_dir(pid), "index.json")

    def load_index(self, pid: str) -> dict | None:
        """The library index, or None before the first completed scan. A damaged index (a disk error, a partial copy)
        also reads as None: it is only a cache of the library, and the next scan rebuilds it with the same ids."""
        try:
            index = read_json(self.index_path(pid))
        except FileNotFoundError:
            return None
        except (ValueError, UnicodeDecodeError) as exc:
            log.warning("index.json of %s is damaged, a rescan rebuilds it: %r", pid, exc)
            return None
        if not isinstance(index, dict) or not isinstance(index.get("photos"), dict):
            return None
        return index

    def save_index(self, pid: str, photos: dict) -> dict:
        index = {"v": INDEX_VERSION, "photos": photos, "scanned": now_iso()}
        atomic_write_json(self.index_path(pid), index)
        return index

    # --- undo / redo ---

    def _history_dir(self, pid: str) -> str:
        folder = os.path.join(self.project_dir(pid), "history")
        _mkdir_private(folder)
        return folder

    def _entries(self, pid: str, kind: str) -> list[tuple[int, str]]:
        folder = self._history_dir(pid)
        out = []
        for name in os.listdir(folder):
            m = _HISTORY_FILE_RE.match(name)
            if m and m.group(1) == kind:
                out.append((int(m.group(2)), os.path.join(folder, name)))
        out.sort()
        return out

    def _push(self, pid: str, kind: str, snap: dict) -> None:
        entries = self._entries(pid, kind)
        seq = entries[-1][0] + 1 if entries else 1
        atomic_write_json(os.path.join(self._history_dir(pid), f"{kind}-{seq:06d}.json"), snap)
        for _, path in entries[: max(0, len(entries) + 1 - HISTORY_DEPTH)]:
            _unlink_quiet(path)

    def _clear(self, pid: str, kind: str) -> None:
        for _, path in self._entries(pid, kind):
            _unlink_quiet(path)

    def map_history(self, pid: str, fn: Callable[[dict], dict]) -> None:
        """Rewrite every undo and redo snapshot through `fn` (e.g. a photo whose id changed). Call under lock(pid).
        A snapshot that cannot be read is left as it is (undo then restores it with the caller's fixer)."""
        for kind in ("u", "r"):
            for _, path in self._entries(pid, kind):
                try:
                    snap = read_json(path)
                except (OSError, ValueError) as exc:
                    log.warning("history snapshot %s unreadable, left unchanged: %r", os.path.basename(path), exc)
                    continue
                atomic_write_json(path, fn(snap))

    def history_counts(self, pid: str) -> tuple[int, int]:
        return len(self._entries(pid, "u")), len(self._entries(pid, "r"))

    def clear_history(self, pid: str) -> None:
        """Forget every undo and redo step (a draft album finished by the new-album wizard starts with none)."""
        with self.lock(pid):
            self._clear(pid, "u")
            self._clear(pid, "r")

    def undo(self, pid: str, expected_version: int | None,
             fix: Callable[[dict], dict] | None = None) -> dict:
        return self._step(pid, expected_version, "u", "r", "undo", fix)

    def redo(self, pid: str, expected_version: int | None,
             fix: Callable[[dict], dict] | None = None) -> dict:
        return self._step(pid, expected_version, "r", "u", "redo", fix)

    def _step(self, pid, expected_version, take, give, what, fix):
        """Restore the newest `take` snapshot, saving the current state on the `give` stack.

        `fix` lets the caller adapt a restored snapshot to the current library (e.g. drop photos that vanished).
        Order is crash-safe: the opposite snapshot is written before the project, the used one deleted last.
        """
        with self.lock(pid):
            current = self.load(pid)
            if expected_version is not None and current.get("version") != expected_version:
                raise StaleVersion(int(current.get("version", 0)))
            entries = self._entries(pid, take)
            if not entries:
                raise NothingToUndo(what)
            _, path = entries[-1]
            snap = read_json(path)
            if fix is not None:
                snap = fix(snap)
            self._push(pid, give, snapshot(current))
            for key in SNAPSHOT_KEYS:
                if key in snap and snap[key] is not None:
                    current[key] = snap[key]
                elif key in snap and key in NULLABLE_SNAPSHOT_KEYS:
                    current.pop(key, None)
            saved = self.save(current)
            _unlink_quiet(path)
            return saved

    # --- settings.json ---

    def settings_path(self) -> str:
        return os.path.join(self.data_dir, "settings.json")

    def get_settings(self) -> dict:
        settings = {"lang": "ro"}
        try:
            stored = read_json(self.settings_path())
        except FileNotFoundError:
            return settings
        except (OSError, ValueError) as exc:
            log.warning("settings.json unreadable, using defaults: %r", exc)
            return settings
        if isinstance(stored, dict) and stored.get("lang") in ("ro", "en"):
            settings["lang"] = stored["lang"]
        return settings

    def set_settings(self, **changes: Any) -> dict:
        with self._settings_lock:
            settings = self.get_settings()
            if "lang" in changes:
                if changes["lang"] not in ("ro", "en"):
                    raise StoreError("bad_lang", "Language must be ro or en.")
                settings["lang"] = changes["lang"]
            atomic_write_json(self.settings_path(), settings)
            return settings


def _rmtree_logged(path: str) -> None:
    def report(fn, target, exc):
        log.warning("delete: %s(%s) failed: %r", getattr(fn, "__name__", fn), target, exc)

    if sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=report)
    else:  # Python 3.11
        shutil.rmtree(path, onerror=lambda fn, target, info: report(fn, target, info[1]))


def _unlink_quiet(path: str) -> None:
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
