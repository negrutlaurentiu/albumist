"""Photo folders that sync clients keep on this computer, as "Add from cloud" sources (SPEC §13.3): which ones exist,
whether a file is only in the cloud, and how many photos a source holds.

Everything here reads METADATA ONLY: `os.scandir` and `DirEntry.stat(follow_symlinks=False)`, never `open()`, Pillow
or `zipfile` on a photo or an archive. A sync client downloads a cloud-only file the moment anything reads it, so one
careless read of a OneDrive or iCloud folder can pull tens of GB. The only files opened are the sync clients' own small
config files (Dropbox `info.json`).

- Detection runs only when the "Add from cloud" dialog opens: on macOS the first listing of `~/Library/CloudStorage`,
  iCloud Drive or Downloads shows a system permission prompt, and a refused one surfaces as
  `state="needs_permission"` on that source instead of an error.
- Links are never followed: symlinks and Windows directory junctions are skipped (reparse tags `0xA000000C`,
  `0xA0000003`). A cloud placeholder is a reparse point too, so the reparse-point attribute alone never skips a file.
- `Source.path` stays on the server. The client sees `Source.public()` and addresses a source by its id, which is
  random per run (an HMAC of the path under a per-run key), so it reveals nothing about the path.
- Labels and log lines never carry an e-mail address, although Google Drive names its macOS folder after the account
  (`GoogleDrive-<email>`).

Windows-only lookups (Known Folders, the OneDrive accounts in the registry, drive volume labels) go through `WinApi`,
which tests replace with a fake; it answers "nothing" on any other OS.
"""

from __future__ import annotations

import functools
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import stat
import sys
import threading
import time
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Callable, NamedTuple

from . import paths

log = logging.getLogger("albumist.cloud")

SCAN_CAP, SCAN_SECONDS = 50_000, 5.0

KINDS = frozenset({"onedrive", "icloud_photos_win", "icloud_drive", "dropbox", "gdrive", "whatsapp", "takeout",
                   "icloud_zip", "photos_mac"})
READY, NEEDS_PERMISSION, MAY_DOWNLOAD, GUIDE = "ready", "needs_permission", "may_download", "guide"
STATES = frozenset({READY, NEEDS_PERMISSION, MAY_DOWNLOAD, GUIDE})

# Windows file attributes (st_file_attributes). A Cloud Files placeholder whose data is not on disk carries one of the
# recall bits; OFFLINE is the older way of saying the same.
FILE_ATTRIBUTE_OFFLINE = 0x1000
FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x40000
FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x400000
CLOUD_ONLY_ATTRIBUTES = FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_OFFLINE
_HIDDEN_ATTRIBUTES = stat.FILE_ATTRIBUTE_HIDDEN | stat.FILE_ATTRIBUTE_SYSTEM
IO_REPARSE_TAG_SYMLINK, IO_REPARSE_TAG_MOUNT_POINT = 0xA000000C, 0xA0000003
_LINK_TAGS = frozenset({IO_REPARSE_TAG_SYMLINK, IO_REPARSE_TAG_MOUNT_POINT})
# macOS st_flags: SF_DATALESS marks an APFS file whose data a File Provider has not fetched (OneDrive, Dropbox,
# Google Drive, iCloud Drive on macOS 12.3+). `stat.SF_DATALESS` exists only from Python 3.13.
SF_DATALESS = 0x40000000

# Folder names, English first, then the Romanian names the clients use on a Romanian system.
PICTURES_NAMES = ("Pictures", "Imagini")
ONEDRIVE_PHOTO_FOLDERS = ("Camera Roll", "Rolă film", "Samsung Gallery")
MY_DRIVE_NAMES = ("My Drive", "Contul meu Drive")
GOOGLE_PHOTOS_NAMES = ("Google Photos", "Google Foto")
CAMERA_UPLOADS_NAMES = ("Camera Uploads",)
ICLOUD_PHOTOS_WIN_NAMES = ("iCloud Photos",)
ICLOUD_PHOTOS_WIN_CHILDREN = ("Photos", "Downloads")  # current Store app, then iCloud for Windows 7-10
WHATSAPP_FOLDER_NAMES = ("WhatsApp Images",)
WHATSAPP_PACKAGE_PREFIX = "5319275A.WhatsAppDesktop_"
GOOGLE_DRIVE_VOLUME_LABEL = "Google Drive"

# Takeout parts: takeout-20261201T101010Z-001.zip (or -3-001, or no part number); `.tgz` / `.tar.gz` alike.
_TAKEOUT_ARCHIVE = re.compile(r"(takeout-[\w.-]+?)(?:-(\d{1,4}))?\.(?:zip|tgz|tar\.gz)", re.IGNORECASE)
_TAKEOUT_FOLDER = re.compile(r"takeout-[\w.-]+", re.IGNORECASE)
# What icloud.com saves when several photos are downloaded at once; a second download gets " (1)".
_ICLOUD_ZIP = re.compile(r"iCloud Photos(?: \((\d{1,4})\))?\.zip", re.IGNORECASE)
# Pre-Sonoma iCloud Drive keeps a cloud-only file as a hidden stub ".<real name>.icloud".
_ICLOUD_STUB = re.compile(r"\.(.+)\.icloud", re.DOTALL)
_EMAIL = re.compile(r"[^\s/\\@]+@[^\s/\\]+")
_ID = re.compile(r"s-[0-9a-f]{8}")
_RUN_KEY = secrets.token_bytes(32)  # source ids are stable within a run and meaningless across runs
_CONFIG_MAX_BYTES = 1 << 20  # Dropbox info.json is a few hundred bytes; never read an unbounded file

_scandir = os.scandir  # one seam, so tests can feed a fake Windows tree


def __getattr__(name: str):
    """`PHOTO_EXT` is library's own set, read on first use: library imports this module for its walk, so importing
    library back at load time would be circular."""
    if name == "PHOTO_EXT":
        return _photo_ext()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _photo_ext() -> frozenset[str]:
    from .library import SUPPORTED_EXT  # noqa: PLC0415 - see __getattr__

    return SUPPORTED_EXT


def _library_skips() -> tuple[frozenset[str], tuple[str, ...]]:
    from .library import SKIP_DIR_SUFFIXES, SKIP_NAMES  # noqa: PLC0415 - see __getattr__

    return SKIP_NAMES, SKIP_DIR_SUFFIXES


# ---------------------------------------------------------------- sources

@dataclass(frozen=True)
class Source:
    id: str  # "s-" + 8 hex, stable for the run
    kind: str  # one of KINDS
    path: str  # never sent to the client; for an archive source, the first part
    label: str  # folder display name, e.g. "Camera Roll"
    state: str  # one of STATES
    parts: tuple[str, ...] = ()  # takeout / icloud_zip: every archive found, in part order

    def public(self) -> dict:
        """What the browser may see: no path, only how many archive parts there are."""
        return {"id": self.id, "kind": self.kind, "label": self.label, "state": self.state, "parts": len(self.parts)}


class Registry:
    """The sources detected this run, by id. Shared by the API handlers and the count jobs, hence the lock."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._by_id: dict[str, Source] = {}

    def add(self, source: Source) -> None:
        if not isinstance(source, Source) or not _ID.fullmatch(source.id):
            raise ValueError("not a detected source")
        with self._lock:
            self._by_id[source.id] = source

    def get(self, source_id) -> Source:
        """The source with that id; KeyError (the API's 404) for an unknown or malformed id."""
        if not isinstance(source_id, str) or not _ID.fullmatch(source_id):
            raise KeyError(source_id)
        with self._lock:
            return self._by_id[source_id]


def _source_id(kind: str, key: str) -> str:
    digest = hmac.new(_RUN_KEY, f"{kind}\0{key}".encode("utf-8", "surrogatepass"), hashlib.sha256)
    return "s-" + digest.hexdigest()[:8]


# ---------------------------------------------------------------- cloud-only test

def is_cloud_only(st, path: str = "") -> bool:
    """True when the file's data is not on this computer, so reading it would make the sync client download it.

    `st` is a `DirEntry.stat(follow_symlinks=False)` result (or `os.lstat`); `path` the entry's path (a bare file
    name is enough for every rule but the zero-blocks one). Windows: a recall or offline attribute, nothing else.
    macOS: SF_DATALESS, or a legacy iCloud Drive stub `.<name>.icloud`, or, inside a sync client's own folder
    (`~/Library/CloudStorage/…`, iCloud Drive's `~/Library/Mobile Documents/…`), a size with no blocks allocated: a
    placeholder some providers leave without the flag. Outside those folders zero blocks mean nothing: exFAT, FAT,
    SMB, NFS and some FUSE volumes report 0 for files whose data is right there, and treating them as cloud-only would
    silently leave a whole folder of photos out of the album."""
    if getattr(st, "st_file_attributes", 0) & CLOUD_ONLY_ATTRIBUTES:
        return True
    if getattr(st, "st_flags", 0) & SF_DATALESS:
        return True
    name = os.path.basename(path)
    if name and _ICLOUD_STUB.fullmatch(name) is not None:
        return True
    if hasattr(st, "st_file_attributes"):  # Windows: only the attribute bits say a file is a placeholder
        return False
    blocks = getattr(st, "st_blocks", None)
    return blocks == 0 and getattr(st, "st_size", 0) > 0 and _in_sync_folder(path)


# The folders macOS File Providers (OneDrive, Dropbox, Google Drive, Box…) and iCloud Drive keep their files in.
_SYNC_FOLDER_SEGMENTS = ("/library/cloudstorage/", "/library/mobile documents/")


def _in_sync_folder(path: str) -> bool:
    """Whether `path` lies inside a macOS sync client's folder, also when reached through a symlink such as the
    `~/OneDrive` link the OneDrive app leaves in the home folder. Only an absolute path can tell."""
    if not path or not os.path.isabs(path):
        return False
    return _sync_folder_dir(os.path.dirname(path))


@functools.lru_cache(maxsize=256)
def _sync_folder_dir(folder: str) -> bool:
    # APFS is case-insensitive by default and the names may arrive decomposed (NFD): compare folded, NFC.
    candidates = {folder}
    try:
        candidates.add(os.path.realpath(folder))  # lstat/readlink on the parents only: no file is opened
    except (OSError, ValueError) as exc:
        log.warning("cannot resolve a folder: %s", _redact(str(exc)))
    for candidate in candidates:
        folded = unicodedata.normalize("NFC", candidate.replace(os.sep, "/")).casefold() + "/"
        if any(segment in folded for segment in _SYNC_FOLDER_SEGMENTS):
            return True
    return False


def _is_link(entry, st) -> bool:
    """A symlink or a directory junction (never followed). A cloud placeholder is a reparse point too, with a
    cloud tag, and is not a link."""
    if entry.is_symlink() or stat.S_ISLNK(st.st_mode):
        return True
    is_junction = getattr(entry, "is_junction", None)  # Python 3.12+
    if is_junction is not None and is_junction():
        return True
    return getattr(st, "st_reparse_tag", 0) in _LINK_TAGS


def _hidden(st) -> bool:
    """Windows hidden/system or the macOS hidden flag: the library walk skips these, so the count does too."""
    if getattr(st, "st_file_attributes", 0) & _HIDDEN_ATTRIBUTES:
        return True
    return bool(getattr(st, "st_flags", 0) & stat.UF_HIDDEN)


# ---------------------------------------------------------------- counting

def count(root: str, cancel: threading.Event, *, cap: int | None = None, seconds: float | None = None,
          clock: Callable[[], float] = time.monotonic) -> dict:
    """How many photos `root` holds on this computer and how many only in the cloud, from directory listings alone:
    no file is opened, so counting a OneDrive or iCloud folder downloads nothing.

    Returns {"local", "cloud_only", "cloud_only_bytes", "truncated", "cancelled"}. Counting stops at `cap` photos
    (SCAN_CAP), after `seconds` (SCAN_SECONDS) or when `cancel` is set; `truncated` then says the numbers are a lower
    bound. Skips what the library walk skips (hidden entries, system folders, app packages, links). A root that cannot
    be listed raises OSError (PermissionError: the source needs permission); a subfolder that cannot is logged and
    left out. A legacy `.x.icloud` stub counts as one cloud-only photo with the stub's own (small) size."""
    cap = SCAN_CAP if cap is None else cap
    limit = SCAN_SECONDS if seconds is None else seconds
    exts = _photo_ext()
    skip_names, skip_suffixes = _library_skips()
    result = {"local": 0, "cloud_only": 0, "cloud_only_bytes": 0, "truncated": False, "cancelled": False}

    def stop(cancelled: bool = False) -> dict:
        result["truncated"] = True
        result["cancelled"] = cancelled
        return result

    start = clock()
    stack = [root]
    first = True
    while stack:
        if cancel.is_set():
            return stop(cancelled=True)
        if clock() - start > limit:
            return stop()
        folder = stack.pop()
        try:
            with _scandir(folder) as listing:
                for entry in listing:
                    if cancel.is_set():
                        return stop(cancelled=True)
                    if clock() - start > limit:
                        return stop()
                    name = entry.name
                    stub = _ICLOUD_STUB.fullmatch(name)
                    real_name = stub.group(1) if stub else name
                    if (name.startswith(".") and not stub) or real_name.casefold() in skip_names:
                        continue
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError as exc:
                        log.warning("count: cannot examine an entry: %s", _redact(str(exc)))
                        continue
                    if _is_link(entry, st) or (_hidden(st) and not stub):
                        continue
                    if stat.S_ISDIR(st.st_mode):
                        if not real_name.lower().endswith(skip_suffixes):
                            stack.append(entry.path)
                        continue
                    if not stat.S_ISREG(st.st_mode) or os.path.splitext(real_name)[1].lower() not in exts:
                        continue
                    if is_cloud_only(st, entry.path):
                        result["cloud_only"] += 1
                        result["cloud_only_bytes"] += st.st_size
                    else:
                        result["local"] += 1
                    if result["local"] + result["cloud_only"] >= cap:
                        return stop()
        except OSError as exc:
            if first:
                raise
            log.warning("count: cannot list a subfolder of a cloud source: %s", _redact(str(exc)))
        first = False
    return result


# ---------------------------------------------------------------- Windows lookups

class WinApi:
    """The Windows lookups detection needs. Every method answers None / [] on any other OS."""

    _KNOWN_FOLDERS = {
        "pictures": "{33E28130-4E1E-4676-835A-98395C3BC3BB}",  # FOLDERID_Pictures (OneDrive may have moved it)
        "downloads": "{374DE290-123F-4565-9164-39C4925E467B}",  # FOLDERID_Downloads
    }

    def known_folder(self, name: str) -> str | None:
        """The Known Folder path ("pictures", "downloads"), or None."""
        if sys.platform != "win32":
            return None
        import ctypes  # noqa: PLC0415 - Windows only
        import uuid  # noqa: PLC0415
        from ctypes import wintypes  # noqa: PLC0415

        class GUID(ctypes.Structure):
            _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD), ("Data3", wintypes.WORD),
                        ("Data4", ctypes.c_ubyte * 8)]

        guid = GUID.from_buffer_copy(uuid.UUID(self._KNOWN_FOLDERS[name]).bytes_le)
        shell32, ole32 = ctypes.WinDLL("shell32"), ctypes.WinDLL("ole32")
        get_path = shell32.SHGetKnownFolderPath
        get_path.argtypes = [ctypes.POINTER(GUID), wintypes.DWORD, wintypes.HANDLE, ctypes.POINTER(ctypes.c_void_p)]
        get_path.restype = ctypes.c_long
        ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
        out = ctypes.c_void_p()
        hresult = get_path(ctypes.byref(guid), 0, None, ctypes.byref(out))
        try:
            if hresult != 0 or not out.value:
                log.warning("Known Folder %s not available (HRESULT %#x)", name, hresult & 0xFFFFFFFF)
                return None
            return ctypes.wstring_at(out.value)
        finally:
            if out.value:
                ole32.CoTaskMemFree(out)

    def onedrive_folders(self) -> list[str]:
        """`UserFolder` of every OneDrive account (`HKCU\\Software\\Microsoft\\OneDrive\\Accounts\\*`)."""
        if sys.platform != "win32":
            return []
        import winreg  # noqa: PLC0415 - Windows only

        out = []
        try:
            accounts = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\OneDrive\Accounts")
        except FileNotFoundError:
            return []  # OneDrive never signed in
        with accounts:
            index = 0
            while True:
                try:
                    name = winreg.EnumKey(accounts, index)
                except OSError:  # ERROR_NO_MORE_ITEMS: the documented end of the enumeration
                    break
                index += 1
                try:
                    with winreg.OpenKey(accounts, name) as account:
                        value, kind = winreg.QueryValueEx(account, "UserFolder")
                except FileNotFoundError:
                    log.debug("OneDrive account %s has no UserFolder (signed out)", name)
                    continue
                if kind == winreg.REG_EXPAND_SZ:
                    value = os.path.expandvars(value)
                if kind in (winreg.REG_SZ, winreg.REG_EXPAND_SZ) and value:
                    out.append(value)
        return out

    def drives_labelled(self, label: str) -> list[str]:
        """Roots ("G:\\") of the fixed drives whose volume label is `label` (Google Drive's streamed drive)."""
        if sys.platform != "win32":
            return []
        import ctypes  # noqa: PLC0415 - Windows only
        from ctypes import wintypes  # noqa: PLC0415

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetLogicalDrives.restype = wintypes.DWORD
        kernel32.GetDriveTypeW.argtypes = [wintypes.LPCWSTR]
        kernel32.GetDriveTypeW.restype = wintypes.UINT
        kernel32.GetVolumeInformationW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD, wintypes.LPDWORD,
                                                   wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPWSTR, wintypes.DWORD]
        kernel32.GetVolumeInformationW.restype = wintypes.BOOL
        kernel32.SetThreadErrorMode.argtypes = [wintypes.DWORD, wintypes.LPDWORD]
        kernel32.SetThreadErrorMode.restype = wintypes.BOOL
        drive_fixed = 3
        # SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX: an empty card reader must not pop a "no disk" box.
        previous = wintypes.DWORD()
        kernel32.SetThreadErrorMode(0x0001 | 0x8000, ctypes.byref(previous))
        out = []
        try:
            mask = kernel32.GetLogicalDrives()
            for i in range(26):
                if not mask & (1 << i):
                    continue
                root = f"{chr(ord('A') + i)}:\\"
                if kernel32.GetDriveTypeW(root) != drive_fixed:
                    continue
                buffer = ctypes.create_unicode_buffer(261)
                if kernel32.GetVolumeInformationW(root, buffer, len(buffer), None, None, None, None, 0) \
                        and buffer.value.casefold() == label.casefold():
                    out.append(root)
        finally:
            kernel32.SetThreadErrorMode(previous.value, None)
        return out


# ---------------------------------------------------------------- detection

class _Found(NamedTuple):
    kind: str
    path: str
    label: str
    state: str = READY
    parts: tuple[str, ...] = ()


@dataclass
class _Context:
    platform: str
    env: Mapping[str, str]
    home: str
    winapi: WinApi

    @property
    def windows(self) -> bool:
        return self.platform == "win32"

    @property
    def mac(self) -> bool:
        return self.platform == "darwin"

    def known(self, name: str, fallback: str) -> str:
        path = self.winapi.known_folder(name) if self.windows else None
        return path or os.path.join(self.home, fallback)

    def pictures(self) -> list[str]:
        """The Pictures Known Folder (OneDrive's Known Folder Move may have moved it) and the profile's own."""
        return _unique([self.known("pictures", "Pictures"), os.path.join(self.home, "Pictures")])

    def downloads(self) -> str:
        return self.known("downloads", "Downloads")

    def appdata(self, var: str, fallback: tuple[str, ...]) -> str:
        return self.env.get(var) or os.path.join(self.home, *fallback)

    def cloud_storage(self, prefix: str) -> list[tuple[str, str]]:
        """(path, name) of the macOS File Provider folders in ~/Library/CloudStorage whose name starts with prefix."""
        if not self.mac:
            return []
        base = os.path.join(self.home, "Library", "CloudStorage")
        return _subdirs(base, lambda name: name.startswith(prefix))


def detect_sources(platform: str = sys.platform, env: Mapping[str, str] = os.environ, home: str | None = None, *,
                   winapi: WinApi | None = None) -> list[Source]:
    """The photo folders, archives and libraries found on this computer, one Source each, deduplicated by real path.

    Each probe is isolated: one that fails is logged and the others still answer. `platform`, `env`, `home` and
    `winapi` exist so tests can build a fake Windows or macOS home; production passes none of them."""
    if home is None:
        home = (env.get("USERPROFILE") if platform == "win32" else None) or os.path.expanduser("~")
    ctx = _Context(platform, env, home, winapi or WinApi())
    found: list[_Found] = []
    for probe in (_probe_onedrive, _probe_icloud_photos_win, _probe_icloud_drive, _probe_dropbox, _probe_gdrive,
                  _probe_photos_mac, _probe_archives, _probe_whatsapp):
        try:
            found.extend(probe(ctx))
        except OSError as exc:
            log.warning("cloud probe %s failed: %s", probe.__name__, _redact(str(exc)))
        except Exception as exc:  # noqa: BLE001 - detection is best effort; the dialog still lists the other sources
            log.error("cloud probe %s failed with %s: %s", probe.__name__, type(exc).__name__, _redact(str(exc)))
    return _dedupe(found)


def _dedupe(found: list[_Found]) -> list[Source]:
    out, seen = [], set()
    for item in found:
        key = _identity(item.path, archive=bool(item.parts))
        if key in seen:
            continue
        seen.add(key)
        label = unicodedata.normalize("NFC", item.label)  # macOS may store "Rolă film" decomposed
        out.append(Source(_source_id(item.kind, key), item.kind, item.path, label, item.state, item.parts))
    return out


def _identity(path: str, archive: bool) -> str:
    """One spelling per folder (links resolved). For an archive only its folder is resolved: resolving the file itself
    would open it on Windows."""
    if archive:
        folder, name = os.path.split(path)
        return os.path.join(paths.file_key(folder), os.path.normcase(name))
    return paths.file_key(path)


def _probe_onedrive(ctx: _Context) -> list[_Found]:
    roots: list[str] = []
    if ctx.windows:
        roots += [ctx.env.get(var) for var in ("OneDrive", "OneDriveConsumer", "OneDriveCommercial")]
        roots += ctx.winapi.onedrive_folders()
    roots += [path for path, name in ctx.cloud_storage("OneDrive-") if not name.startswith("OneDrive-SharedLibraries")]
    # Guessed last: ~/OneDrive (Windows default, old macOS client, or the macOS client's symlink) and "OneDrive - Org".
    roots += [path for path, _ in _subdirs(ctx.home, lambda name: name == "OneDrive" or name.startswith("OneDrive - "))]
    out: list[_Found] = []
    for root in _unique(roots):
        if not os.path.isdir(root):
            continue
        account = _onedrive_account(os.path.basename(os.path.normpath(root)))
        try:
            out += _onedrive_photos(root, account)
        except PermissionError:
            out.append(_Found("onedrive", root, _label("OneDrive", account), NEEDS_PERMISSION))
        except OSError as exc:
            log.warning("OneDrive folder not readable: %s", _redact(str(exc)))
    return out


def _onedrive_photos(root: str, account: str | None) -> list[_Found]:
    """Camera Roll / Samsung Gallery under Pictures; Pictures itself when neither is there."""
    pictures = _find(root, PICTURES_NAMES)
    out = [_Found("onedrive", path, _label(name, account))
           for pics, _ in pictures for path, name in _find(pics, ONEDRIVE_PHOTO_FOLDERS)]
    return out or [_Found("onedrive", pics, _label(name, account)) for pics, name in pictures]


def _onedrive_account(folder_name: str) -> str | None:
    """"Contoso" for a work account folder ("OneDrive - Contoso", "OneDrive-Contoso"); None for the personal one."""
    for prefix in ("OneDrive - ", "OneDrive-"):
        if folder_name.startswith(prefix):
            rest = folder_name[len(prefix):].strip()
            return None if rest.casefold() in ("", "personal") else rest
    return None


def _probe_icloud_photos_win(ctx: _Context) -> list[_Found]:
    if not ctx.windows:
        return []
    out: list[_Found] = []
    for pictures in ctx.pictures():
        for folder, name in _find(pictures, ICLOUD_PHOTOS_WIN_NAMES):
            children = _find(folder, ICLOUD_PHOTOS_WIN_CHILDREN)
            out += [_Found("icloud_photos_win", path, name) for path, _ in children] or \
                [_Found("icloud_photos_win", folder, name)]
    return out


def _probe_icloud_drive(ctx: _Context) -> list[_Found]:
    if ctx.mac:
        path = os.path.join(ctx.home, "Library", "Mobile Documents", "com~apple~CloudDocs")
    elif ctx.windows:
        path = os.path.join(ctx.home, "iCloudDrive")
    else:
        return []
    if not os.path.isdir(path):
        return []
    return [_Found("icloud_drive", path, "iCloud Drive", _listable(path))]


def _probe_dropbox(ctx: _Context) -> list[_Found]:
    if ctx.windows:
        configs = [os.path.join(ctx.appdata("APPDATA", ("AppData", "Roaming")), "Dropbox", "info.json"),
                   os.path.join(ctx.appdata("LOCALAPPDATA", ("AppData", "Local")), "Dropbox", "info.json")]
    else:
        configs = [os.path.join(ctx.home, ".dropbox", "info.json")]
    roots: list[tuple[str, str | None]] = []
    for config in configs:
        roots += _dropbox_roots(config)
    # Guessed when no info.json says where: the File Provider folder (macOS) or ~/Dropbox.
    roots += [(path, None) for path, _ in ctx.cloud_storage("Dropbox")]
    roots += [(path, None) for path, _ in _subdirs(ctx.home, lambda name: name == "Dropbox")]
    out: list[_Found] = []
    seen: set[str] = set()
    for root, account in roots:
        if root in seen or not os.path.isdir(root):
            continue
        seen.add(root)
        try:
            out += [_Found("dropbox", path, _label(name, account)) for path, name in _find(root, CAMERA_UPLOADS_NAMES)]
        except PermissionError:
            out.append(_Found("dropbox", root, _label("Dropbox", account), NEEDS_PERMISSION))
        except OSError as exc:
            log.warning("Dropbox folder not readable: %s", _redact(str(exc)))
    return out


def _dropbox_roots(config: str) -> list[tuple[str, str | None]]:
    """(folder, account) from Dropbox's info.json: {"personal": {"path": …}, "business": {"path": …}}."""
    try:
        with open(config, "rb") as fh:
            raw = fh.read(_CONFIG_MAX_BYTES + 1)
    except FileNotFoundError:
        return []
    if len(raw) > _CONFIG_MAX_BYTES:
        log.warning("Dropbox info.json is unexpectedly large; ignored")
        return []
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        log.warning("Dropbox info.json is not valid JSON (%s); ignored", type(exc).__name__)
        return []
    out = []
    for key in ("personal", "business"):
        entry = data.get(key) if isinstance(data, dict) else None
        path = entry.get("path") if isinstance(entry, dict) else None
        if isinstance(path, str) and path and os.path.isabs(path):
            out.append((path, _dropbox_account(path) if key == "business" else None))
    return out


def _dropbox_account(root: str) -> str:
    """"Contoso" for "Dropbox (Contoso)", else the folder name."""
    name = os.path.basename(os.path.normpath(root))
    match = re.fullmatch(r"Dropbox \((.+)\)", name)
    return match.group(1) if match else name


def _probe_gdrive(ctx: _Context) -> list[_Found]:
    out: list[_Found] = []
    # macOS: ~/Library/CloudStorage/GoogleDrive-<email>/My Drive. The folder name carries the account's e-mail, so the
    # label is only ever the "My Drive" folder's own name.
    for root, _ in ctx.cloud_storage("GoogleDrive-"):
        out += _gdrive_found(root, READY)
    if ctx.windows:
        # Streamed drive (default G:): a virtual volume whose recall attributes are not reliable.
        for drive in ctx.winapi.drives_labelled(GOOGLE_DRIVE_VOLUME_LABEL):
            out += _gdrive_found(drive, MAY_DOWNLOAD)
        # Mirror mode: a normal folder in the profile.
        out += [_Found("gdrive", path, name) for path, name in _find(ctx.home, MY_DRIVE_NAMES)]
    return out


def _gdrive_found(root: str, state: str) -> list[_Found]:
    """"My Drive" under a Google Drive root; the root itself when no such folder is there."""
    try:
        drives = _find(root, MY_DRIVE_NAMES)
    except PermissionError:
        return [_Found("gdrive", root, "Google Drive", NEEDS_PERMISSION)]
    found = [_Found("gdrive", path, name, state) for path, name in drives]
    return found or [_Found("gdrive", root, "Google Drive", state)]


def _probe_photos_mac(ctx: _Context) -> list[_Found]:
    """The Photos library exists (presence only: the package is never opened or listed; PhotoKit reads it)."""
    if not ctx.mac:
        return []
    pictures = os.path.join(ctx.home, "Pictures")
    libraries = []
    for entry in _entries(pictures):
        # d_type only: no stat on the package, whose contents macOS guards.
        if entry.name.lower().endswith(".photoslibrary") and entry.is_dir(follow_symlinks=False) \
                and not entry.is_symlink():
            libraries.append(entry)
    if not libraries:
        return []
    libraries.sort(key=lambda e: (e.name != "Photos Library.photoslibrary", e.name))
    chosen = libraries[0]
    return [_Found("photos_mac", chosen.path, os.path.splitext(chosen.name)[0])]


def _probe_archives(ctx: _Context) -> list[_Found]:
    """Google Takeout archives (grouped into their parts) and extracted Takeout folders, and icloud.com zips, in
    Downloads. Archives are recognised by name alone: none is opened here (cloud_import reads them later)."""
    downloads = ctx.downloads()
    takeout: dict[str, list[tuple[int, str, bool]]] = {}
    icloud: list[tuple[int, str, bool]] = []
    folders: list[_Found] = []
    for entry in sorted(_entries(downloads), key=lambda e: e.name):
        archive = _TAKEOUT_ARCHIVE.fullmatch(entry.name)
        icloud_zip = _ICLOUD_ZIP.fullmatch(entry.name)
        try:
            if (archive or icloud_zip) and entry.is_file(follow_symlinks=False) and not entry.is_symlink():
                # A part that is itself only in the cloud (Downloads inside a sync folder) would be downloaded by the
                # import: the source says so instead of claiming it is ready.
                remote = is_cloud_only(entry.stat(follow_symlinks=False), entry.path)
                if archive:
                    takeout.setdefault(archive.group(1), []).append((int(archive.group(2) or 0), entry.path, remote))
                else:
                    icloud.append((int(icloud_zip.group(1) or 0), entry.path, remote))
            elif entry.is_dir(follow_symlinks=False) and not entry.is_symlink():
                folders += _extracted_takeout(entry)
        except OSError as exc:
            log.warning("Downloads entry not readable: %s", _redact(str(exc)))
    groups = [("takeout", name, parts) for name, parts in sorted(takeout.items())]
    if icloud:
        groups.append(("icloud_zip", "iCloud Photos", icloud))
    out: list[_Found] = []
    for kind, label, parts in groups:
        parts.sort()
        files = tuple(path for _, path, _ in parts)
        state = MAY_DOWNLOAD if any(remote for _, _, remote in parts) else READY
        out.append(_Found(kind, files[0], label, state, files))
    return out + folders


def _extracted_takeout(entry) -> list[_Found]:
    """Downloads/Takeout/Google Photos, or Downloads/takeout-…/Takeout/Google Photos (Windows "Extract all")."""
    if entry.name.casefold() == "takeout":
        return [_Found("takeout", path, name) for path, name in _find(entry.path, GOOGLE_PHOTOS_NAMES)]
    if _TAKEOUT_FOLDER.fullmatch(entry.name):
        return [_Found("takeout", path, f"{name} · {entry.name}")
                for inner, _ in _find(entry.path, ("Takeout",)) for path, name in _find(inner, GOOGLE_PHOTOS_NAMES)]
    return []


def _probe_whatsapp(ctx: _Context) -> list[_Found]:
    out: list[_Found] = []
    if ctx.windows:
        packages = os.path.join(ctx.appdata("LOCALAPPDATA", ("AppData", "Local")), "Packages")
        for path, _ in _subdirs(packages, lambda name: name.startswith(WHATSAPP_PACKAGE_PREFIX)):
            transfers = os.path.join(path, "LocalState", "shared", "transfers")
            if os.path.isdir(transfers):
                out.append(_Found("whatsapp", transfers, "WhatsApp", _listable(transfers)))
    # "WhatsApp Images" copied from a phone over USB. (The macOS app's own media sits in a protected group container,
    # which is left alone.)
    for base in _unique([ctx.downloads(), *ctx.pictures()]):
        out += [_Found("whatsapp", path, name) for path, name in _find(base, WHATSAPP_FOLDER_NAMES)]
    return out


# ---------------------------------------------------------------- listing helpers

def _entries(folder: str) -> list:
    """The entries of `folder`; [] when it does not exist. PermissionError and other OSError propagate."""
    try:
        with _scandir(folder) as it:
            return list(it)
    except (FileNotFoundError, NotADirectoryError):
        return []


def _subdirs(folder: str, match: Callable[[str], bool]) -> list[tuple[str, str]]:
    """(path, name) of the real folders directly in `folder` whose name passes `match`, links and junctions left out.
    Only matching names are examined, so a listing of the home folder never touches Desktop or Documents."""
    out = []
    for entry in _entries(folder):
        if not match(entry.name):
            continue
        try:
            if entry.is_dir(follow_symlinks=False) and not _is_link(entry, entry.stat(follow_symlinks=False)):
                out.append((entry.path, entry.name))
        except OSError as exc:
            log.warning("folder entry not readable: %s", _redact(str(exc)))
    return out


def _find(parent: str, names: tuple[str, ...]) -> list[tuple[str, str]]:
    """(path, actual name) of the subfolders of `parent` named like one of `names`, in the order of `names`. Matching
    ignores case and Unicode form ("Rolă film" typed vs as stored by the sync client)."""
    wanted_names = {_fold(name) for name in names}
    by_name: dict[str, tuple[str, str]] = {}
    for path, name in _subdirs(parent, lambda candidate: _fold(candidate) in wanted_names):
        by_name.setdefault(_fold(name), (path, name))
    out = []
    for wanted in names:
        hit = by_name.pop(_fold(wanted), None)
        if hit:
            out.append(hit)
    return out


def _listable(folder: str) -> str:
    """READY when the folder can be listed, NEEDS_PERMISSION when the OS refuses (other OSError propagates)."""
    try:
        with _scandir(folder) as it:
            next(it, None)
    except PermissionError:
        return NEEDS_PERMISSION
    return READY


def _fold(name: str) -> str:
    return unicodedata.normalize("NFC", name).casefold()


def _label(name: str, account: str | None) -> str:
    return f"{name} · {account}" if account else name


def _unique(items) -> list[str]:
    out, seen = [], set()
    for item in items:
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


def _redact(text: str) -> str:
    """Log text without e-mail addresses (Google Drive's macOS folder is named after the account)."""
    return _EMAIL.sub("<account>", text)
