"""Photos from archives, copied into an app-managed folder: Google Takeout (one or several parts, .zip or .tgz), a zip
downloaded from icloud.com, or any other zip (Facebook, Huawei, a zip from a relative).

The archives are only read, never modified or deleted. What they hold lands in a NEW folder under the import root
(`~/Pictures/Albumist Imports/<source>-<YYYYMMDD-HHMM>/`), which is never inside a sync folder (a write there would
upload), a photo folder of the album (photo folders are read-only, SPEC §1) or the app data dir. The job then adds
that folder to the album like any other photo folder.

An archive is untrusted input, so:
- member names are rebuilt from safe segments: absolute names, drive letters, `..` and NUL are refused, characters
  Windows cannot store are replaced, names are NFC;
- only regular files are written (no symlink, hard link or device member; tar members also pass
  `tarfile.data_filter`), and only photos, videos and the Takeout sidecars that belong to one of them;
- caps are checked before the first byte is written: MAX_MEMBERS members and MAX_TOTAL_BYTES across one import, and
  the free disk space; a zip member that would expand more than MAX_RATIO times is refused, a .tgz stream that does
  is refused whole (a tar has no per-member compressed size), and so is a zip whose chosen members do together
  (members under RATIO_MIN_BYTES escape the per-member check, so thousands of small ones could still fill a disk);
- every file is created with O_EXCL inside folders this import created, and a cancelled or failed import removes
  exactly what it wrote and nothing else.
"""

from __future__ import annotations

import errno
import gzip
import logging
import os
import re
import shutil
import stat as statmod
import struct
import sys
import tarfile
import threading
import time
import unicodedata
import zipfile
import zlib
from dataclasses import dataclass, field
from datetime import datetime
from typing import Callable

from . import dates, library, paths

log = logging.getLogger("albumist.cloud_import")

IMPORTS_DIR_NAME = "Albumist Imports"
MAX_MEMBERS = 200_000                  # entries across all archives of one import (directories included)
MAX_TOTAL_BYTES = 200 * 1000 ** 3      # uncompressed bytes one import would write
MAX_RATIO = 200                        # uncompressed : compressed, per zip member / per .tgz stream
RATIO_MIN_BYTES = 1 << 20              # a member smaller than this cannot be a bomb (a 10 KB text compresses 300:1)
STREAM_RATIO_SLACK = 64 << 20          # .tgz: how far the stream may run ahead of MAX_RATIO * compressed bytes read
ZIP_RATIO_SLACK = 64 << 20             # zip: how far the chosen members together may exceed MAX_RATIO * compressed
MAX_CD_BYTES = 256 << 20               # a zip central directory larger than this is not a photo export
DISK_MARGIN = 256 << 20                # left free on the destination disk after the import
CHUNK = 1 << 20
TGZ_INSPECT_SECONDS = 15.0             # inspect_archives reads a .tgz (no central directory) at most this long
MAX_NAME_BYTES = 255                   # one path segment, UTF-8 (APFS, ext4)
MAX_DEPTH = 64                         # path segments in one member name

PHOTO_EXT: frozenset[str] = library.SUPPORTED_EXT
VIDEO_EXT: frozenset[str] = frozenset({".mp4", ".mov", ".m4v", ".3gp", ".3g2", ".avi", ".mkv", ".webm", ".wmv",
                                       ".mpg", ".mpeg", ".mts", ".m2ts"})
SIDECAR_EXT = ".json"

# Zip methods read here. bzip2/lzma are left out on purpose: zipfile decompresses them without an output bound per
# read, and no photo export uses them.
_ZIP_METHODS = frozenset({zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED})
_ZIP_ENCRYPTED = 0x1
_ZIP_UTF8 = 0x800
_ZIP_EPOCH = (1980, 1, 1, 0, 0, 0)     # what zip writers store when they do not know the time
_TAR_EPOCH = 315532800                 # 1980-01-01: an older tar mtime is a writer's placeholder

_UNSAFE_CHARS = re.compile(r'[\x00-\x1f\x7f<>:"|?*]')
_DRIVE = re.compile(r"^[A-Za-z]:")
_SEPARATORS = re.compile(r"[\\/]+")
_WINDOWS_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
_ROOT_NAME = re.compile(r"[a-z0-9-]{1,32}-\d{8}-\d{4}(?: \(\d{1,6}\))?")

# Takeout part names: takeout-20261223T101112Z-001.zip, takeout-20261223T101112Z-3-002.tgz, "...-001 (1).zip" (a
# browser's second download). icloud.com: "iCloud Photos Part 1 of 3.zip".
_TAKEOUT_PART = re.compile(r"^(takeout-.+?)-(\d{3})(?: ?\(\d{1,3}\))?\.(zip|tgz|tar\.gz)$", re.IGNORECASE)
_ICLOUD_PART = re.compile(r"^(.+?) Part (\d{1,4}) of (\d{1,4})(?: ?\(\d{1,3}\))?\.zip$", re.IGNORECASE)
_TAKEOUT_DIR = "takeout"
# The Google Photos folder inside Takeout/, in the languages Takeout names it in. An unknown spelling stays as one
# more folder level when the archive holds other products too (dates still pair: sidecars sit beside their photos).
_PHOTOS_PRODUCTS = ("google photos", "google foto", "google fotos", "google фото", "google zdjęcia", "google fotky",
                    "google fotók", "google φωτογραφίες", "google 相册", "google 相簿", "google フォト", "google 포토")

Progress = Callable[[str, int, int], None]


class ArchiveError(Exception):
    """An import that cannot go on. `key` is the error key the UI translates: archive_unreadable, archive_too_big,
    disk_full, import_root_unavailable. `detail` is for the log (a file name, a count), never a full path."""

    def __init__(self, key: str, detail: str = ""):
        super().__init__(f"{key}: {detail}" if detail else key)
        self.key, self.detail = key, detail


class Cancelled(Exception):
    """The user cancelled the import; its partial folder is already gone."""


# ---------------------------------------------------------------- the import root

def pictures_dir(home: str | None = None, platform: str = sys.platform) -> str:
    """The user's Pictures folder: the Known Folder on Windows (it may have been moved), else `~/Pictures`."""
    if home is None and platform == "win32":
        known = _known_folder_pictures()
        if known:
            return known
    return os.path.join(home or os.path.expanduser("~"), "Pictures")


def _known_folder_pictures() -> str | None:  # pragma: no cover - Windows only
    try:
        import ctypes
        import uuid

        folder_id = (ctypes.c_ubyte * 16).from_buffer_copy(uuid.UUID("33E28130-4E1E-4676-835A-98395C3BC3BB").bytes_le)
        out = ctypes.c_wchar_p()
        hr = ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(folder_id), 0, None, ctypes.byref(out))
        try:
            return out.value if hr == 0 and out.value else None
        finally:
            ctypes.windll.ole32.CoTaskMemFree(out)
    except Exception as exc:  # noqa: BLE001 - any failure falls back to ~/Pictures
        log.warning("cannot read the Pictures known folder: %s", exc)
        return None


def sync_roots(home: str | None = None, env=None) -> list[str]:
    """Folders a sync client uploads from, found without reading any file: writing an import there would upload it.
    `cloud.detect_sources` knows more of them; the caller passes those through `avoid`."""
    home = home or os.path.expanduser("~")
    env = os.environ if env is None else env
    roots = [os.path.join(home, "Library", "CloudStorage"), os.path.join(home, "Library", "Mobile Documents"),
             os.path.join(home, "Dropbox"), os.path.join(home, "Google Drive"), os.path.join(home, "iCloudDrive"),
             os.path.join(home, "Pictures", "iCloud Photos")]
    roots += [v for k, v in env.items() if k.lower().startswith("onedrive") and v]
    try:
        with os.scandir(home) as it:
            for e in it:
                if e.name.lower().startswith(("onedrive", "dropbox")) and e.is_dir(follow_symlinks=False):
                    roots.append(e.path)
    except OSError as exc:
        log.debug("cannot list the home folder for sync roots: %s", exc)
    return roots


def _blocked(home: str | None, avoid, env) -> list[str]:
    return [paths.data_dir(), *sync_roots(home, env), *paths.folder_paths(list(avoid))]


def imports_base(home: str | None = None, avoid=(), env=None, platform: str = sys.platform) -> str:
    """The folder that holds every import: `<Pictures>/Albumist Imports`, else `~/Pictures/Albumist Imports`, else
    `~/Albumist Imports`: the first that is not inside a sync folder, the app data dir or a folder in `avoid` (the
    album's photo folders, the detected cloud sources, a custom data dir). Not created here. Raises
    ArchiveError("import_root_unavailable") when none qualifies."""
    home_dir = home or os.path.expanduser("~")
    blocked = _blocked(home, avoid, env)
    candidates = [os.path.join(pictures_dir(home, platform), IMPORTS_DIR_NAME),
                  os.path.join(home_dir, "Pictures", IMPORTS_DIR_NAME),
                  os.path.join(home_dir, IMPORTS_DIR_NAME)]
    seen = set()
    for base in candidates:
        key = paths.file_key(base)
        if key in seen:
            continue
        seen.add(key)
        if not os.path.isdir(os.path.dirname(base)):  # never create a Pictures folder a moved one left behind
            continue
        if any(paths.is_within(base, root) for root in blocked):
            log.info("import root candidate refused (inside a sync, photo or data folder)")
            continue
        return base
    raise ArchiveError("import_root_unavailable")


def import_root(source: str, now: datetime | None = None, *, home: str | None = None, avoid=(), env=None,
                platform: str = sys.platform) -> str:
    """Creates and returns a new empty folder `<imports base>/<source>-<YYYYMMDD-HHMM>` (" (2)" etc. when that
    minute is taken). `source` is a short server-side word (takeout, icloud, zip, photos, google); `avoid` lists
    folders the import must not land in (see `imports_base`)."""
    slug = re.sub(r"[^a-z0-9]+", "-", (source or "").lower()).strip("-")[:20] or "import"
    name = f"{slug}-{(now or datetime.now()).strftime('%Y%m%d-%H%M')}"
    base = imports_base(home, avoid, env, platform)
    os.makedirs(base, exist_ok=True)
    if any(paths.is_within(base, root) for root in _blocked(home, avoid, env)):  # appeared as a link meanwhile
        raise ArchiveError("import_root_unavailable")
    for _ in range(1000):
        folder = paths.unique_file(os.path.join(base, name))
        try:
            os.mkdir(folder)
        except FileExistsError:  # another import took it between the check and the mkdir
            continue
        return folder
    raise ArchiveError("import_root_unavailable")


def discard_import(folder: str) -> bool:
    """Deletes an import folder made by `import_root` (a cancelled PhotoKit or Google pick). Anything that is not a
    `<source>-<YYYYMMDD-HHMM>` folder directly inside an "Albumist Imports" folder is left alone (returns False)."""
    folder = os.path.abspath(folder)
    if (os.path.basename(os.path.dirname(folder)) != IMPORTS_DIR_NAME
            or not _ROOT_NAME.fullmatch(os.path.basename(folder))
            or os.path.islink(folder) or not os.path.isdir(folder)):
        log.warning("refused to discard a folder that is not an import folder")
        return False
    shutil.rmtree(folder)
    return True


# ---------------------------------------------------------------- names

def safe_segments(raw: str, windows: bool = os.name == "nt") -> tuple[str, ...] | None:
    """The member name as safe path segments, or None when it must be refused (absolute, drive letter, `..`, NUL,
    a segment longer than MAX_NAME_BYTES, deeper than MAX_DEPTH). Both separators count; empty and "." segments
    are dropped; each segment is NFC with control and Windows-forbidden characters turned into "_"; on Windows a
    reserved device name gets a "_" prefix and trailing dots/spaces become "_". The same rule applies to a photo and
    its sidecar, so a pair stays a pair."""
    if not raw or "\x00" in raw or raw[0] in "/\\" or _DRIVE.match(raw):
        return None
    out = []
    for seg in _SEPARATORS.split(raw):
        if seg in ("", "."):
            continue
        if seg == "..":
            return None
        seg = _UNSAFE_CHARS.sub("_", unicodedata.normalize("NFC", seg))
        if windows:
            seg = re.sub(r"[. ]+$", lambda m: "_" * len(m.group()), seg)
            if seg.split(".")[0].upper() in _WINDOWS_RESERVED:
                seg = "_" + seg
        if len(seg.encode("utf-8")) > MAX_NAME_BYTES:
            return None
        out.append(seg)
    if len(out) > MAX_DEPTH:
        return None
    return tuple(out)


def _skipped_path(segs: tuple[str, ...]) -> bool:
    """Hidden and system entries (AppleDouble "._x.jpg", __MACOSX, Thumbs.db) and app packages, as the library walk
    skips them: extracting them would only fill the disk."""
    for i, seg in enumerate(segs):
        if seg.startswith(".") or seg.casefold() in library.SKIP_NAMES:
            return True
        if i < len(segs) - 1 and seg.lower().endswith(library.SKIP_DIR_SUFFIXES):
            return True
    return False


def _kind_of(name: str) -> str | None:
    ext = os.path.splitext(name)[1].lower()
    if ext in PHOTO_EXT:
        return "photo"
    if ext in VIDEO_EXT:
        return "video"
    if ext == SIDECAR_EXT:
        return "json"
    return None


def _zip_name(info: zipfile.ZipInfo) -> str:
    """The member name as its writer meant it: zipfile reads a name without the UTF-8 flag as cp437, but macOS
    Archive Utility and many phones write UTF-8 without setting the flag ("ț" would come out as two box chars)."""
    name = info.filename
    if not info.flag_bits & _ZIP_UTF8:
        try:
            return name.encode("cp437").decode("utf-8")
        except (UnicodeEncodeError, UnicodeDecodeError):
            return name
    return name


def missing_parts(names) -> list[str]:
    """Part file names absent from a split Takeout (gaps up to the highest part picked) or a split icloud.com
    download ("Part 2 of 3"). The last parts of a Takeout cannot be known missing: its names carry no total."""
    groups: dict[str, dict] = {}
    for full in names:
        name = os.path.basename(full)
        m = _TAKEOUT_PART.match(name)
        if m:
            g = groups.setdefault("t:" + m.group(1).casefold(), {"fmt": "takeout", "prefix": m.group(1),
                                                                  "ext": m.group(3), "nums": set(), "total": 0})
            g["nums"].add(int(m.group(2)))
            g["total"] = max(g["total"], int(m.group(2)))
            continue
        m = _ICLOUD_PART.match(name)
        if m and 1 <= int(m.group(2)) <= int(m.group(3)) <= 1000:
            g = groups.setdefault(f"i:{m.group(1).casefold()}:{m.group(3)}",
                                  {"fmt": "icloud", "prefix": m.group(1), "nums": set(), "total": int(m.group(3))})
            g["nums"].add(int(m.group(2)))
    out = []
    for g in groups.values():
        for n in range(1, min(g["total"], 999) + 1):
            if n in g["nums"]:
                continue
            if g["fmt"] == "takeout":
                out.append(f"{g['prefix']}-{n:03d}.{g['ext']}")
            else:
                out.append(f"{g['prefix']} Part {n} of {g['total']}.zip")
    return out


# ---------------------------------------------------------------- planning

@dataclass(slots=True)
class _Entry:
    part: int
    ref: object                  # zipfile.ZipInfo, or the member's 1-based ordinal in a tar stream
    raw: str                     # the name as stored (a tar's second pass checks it did not change)
    segs: tuple[str, ...]
    size: int
    kind: str                    # photo | video | json
    crc: int | None = None
    mtime: float | None = None
    order: int = 0               # zip: local header offset, tar: ordinal; members are written in file order


@dataclass
class _Part:
    path: str
    fmt: str                     # zip | tgz
    entries: list[_Entry] = field(default_factory=list)
    takeout: bool = False
    zf: zipfile.ZipFile | None = None


@dataclass
class _Plan:
    parts: list[_Part]
    wanted: list[_Entry] = field(default_factory=list)
    members: int = 0
    skipped: int = 0             # not a photo/video/sidecar, a hidden or system file, a sidecar with no photo
    refused: int = 0             # unsafe: a bad name, a link or device, a ratio bomb
    unreadable: int = 0          # encrypted, an unsupported compression method, a damaged member
    duplicates: int = 0          # the same file (name, size, CRC) in two parts
    estimated: bool = False      # a .tgz was not read to its end within the inspection time
    takeout: bool = False

    def count_member(self) -> None:
        self.members += 1
        if self.members > MAX_MEMBERS:
            raise ArchiveError("archive_too_big", f"more than {MAX_MEMBERS} files")


def _sniff(fh, name: str) -> str:
    head = fh.read(4)
    fh.seek(0)
    if head[:2] == b"\x1f\x8b":
        return "tgz"
    if head[:2] == b"PK":
        return "zip"
    raise ArchiveError("archive_unreadable", name)


def _zip_directory_size(fh, name: str) -> tuple[int, int]:
    """(entries, central directory bytes) from the end-of-central-directory record, read BEFORE zipfile parses the
    directory: a forged count must not make it build millions of entries in memory."""
    fh.seek(0, os.SEEK_END)
    size = fh.tell()
    tail_len = min(size, 22 + 0xFFFF)
    fh.seek(size - tail_len)
    tail = fh.read(tail_len)
    i = len(tail) - 22 if tail[-22:-18] == b"PK\x05\x06" else tail.rfind(b"PK\x05\x06")
    if i < 0 or len(tail) - i < 22:
        raise ArchiveError("archive_unreadable", name)
    _sig, _d, _cd, _n_disk, entries, cd_size, cd_off, _c = struct.unpack("<4s4H2LH", tail[i:i + 22])
    if (entries == 0xFFFF or cd_size == 0xFFFFFFFF or cd_off == 0xFFFFFFFF) and i >= 20 \
            and tail[i - 20:i - 16] == b"PK\x06\x07":
        _s, _disk, z64_off, _disks = struct.unpack("<4sLQL", tail[i - 20:i])
        if z64_off < size:
            fh.seek(z64_off)
            rec = fh.read(56)
            if len(rec) == 56 and rec[:4] == b"PK\x06\x06":
                entries, cd_size = struct.unpack("<QQ", rec[32:48])
    fh.seek(0)
    return entries, cd_size


def _add_member(plan: _Plan, part_index: int, raw: str, *, is_dir: bool, regular: bool, size: int, ref,
                crc=None, mtime=None, order=0, ratio_bomb=False, unreadable=False) -> None:
    """Sorts one member into refused / skipped / unreadable / a candidate entry of its part."""
    if is_dir:
        return
    part = plan.parts[part_index]
    segs = safe_segments(raw)
    if not segs or not regular or ratio_bomb:
        plan.refused += 1
        log.warning("refused a member of %s (%s)", os.path.basename(part.path),
                    "unsafe name" if not segs else "link or device" if not regular else "compression ratio")
        return
    if segs[0].casefold() == _TAKEOUT_DIR and len(segs) > 1:
        part.takeout = True
    kind = _kind_of(segs[-1])
    if kind is None or _skipped_path(segs) or (kind == "json" and size > dates.SIDECAR_MAX_BYTES):
        plan.skipped += 1
        return
    if unreadable:
        plan.unreadable += 1
        return
    part.entries.append(_Entry(part_index, ref, raw, segs, size, kind, crc, mtime, order))


def _zip_mtime(info: zipfile.ZipInfo) -> float | None:
    if tuple(info.date_time) <= _ZIP_EPOCH:
        return None
    try:
        return time.mktime(tuple(info.date_time) + (0, 0, -1))
    except (OverflowError, ValueError):
        return None


def _scan_zip(plan: _Plan, part_index: int, fh) -> zipfile.ZipFile:
    part = plan.parts[part_index]
    name = os.path.basename(part.path)
    entries, cd_size = _zip_directory_size(fh, name)
    if entries + plan.members > MAX_MEMBERS or cd_size > MAX_CD_BYTES:
        raise ArchiveError("archive_too_big", f"{name}: {entries} files")
    try:
        zf = zipfile.ZipFile(fh)
        infos = zf.infolist()
    except (zipfile.BadZipFile, zipfile.LargeZipFile, NotImplementedError, ValueError, EOFError, OSError) as exc:
        log.warning("unreadable zip %s: %s", name, exc)
        raise ArchiveError("archive_unreadable", name) from exc
    for info in infos:
        plan.count_member()
        fmt = statmod.S_IFMT(info.external_attr >> 16)  # 0 when the writer stored no Unix mode (a DOS-style zip)
        bomb = info.file_size >= RATIO_MIN_BYTES and info.file_size > MAX_RATIO * max(info.compress_size, 1)
        _add_member(plan, part_index, _zip_name(info), is_dir=info.is_dir() or fmt == statmod.S_IFDIR,
                    regular=fmt in (0, statmod.S_IFREG), size=info.file_size, ref=info, crc=info.CRC,
                    mtime=_zip_mtime(info), order=info.header_offset, ratio_bomb=bomb,
                    unreadable=bool(info.flag_bits & _ZIP_ENCRYPTED) or info.compress_type not in _ZIP_METHODS)
    return zf


class _TarStream:
    """One pass over a .tgz: gzip.GzipFile (it checks the trailer's CRC and length, so a truncated download is an
    error, not a shorter archive) under tarfile's stream mode (no seeking back: a 50 GB part is read once)."""

    def __init__(self, path: str):
        self.name = os.path.basename(path)
        self.raw = open(path, "rb")
        try:
            self.size = os.fstat(self.raw.fileno()).st_size
            self.gz = gzip.GzipFile(fileobj=self.raw, mode="rb")
            self.tar = tarfile.open(fileobj=self.gz, mode="r|")
        except (tarfile.TarError, OSError, EOFError, zlib.error) as exc:
            self.raw.close()
            log.warning("unreadable tgz %s: %s", self.name, exc)
            raise ArchiveError("archive_unreadable", self.name) from exc
        self.out = 0  # uncompressed bytes read so far

    def _check_ratio(self) -> None:
        if self.out > MAX_RATIO * self.raw.tell() + STREAM_RATIO_SLACK:
            log.warning("refused %s: it expands more than %d times", self.name, MAX_RATIO)
            raise ArchiveError("archive_too_big", f"{self.name}: compression ratio")

    def members(self):
        """(ordinal, TarInfo) for each member, in stream order."""
        ordinal = 0
        while True:
            try:
                m = self.tar.next()
            except (tarfile.TarError, OSError, EOFError, zlib.error) as exc:
                log.warning("unreadable tgz %s: %s", self.name, exc)
                raise ArchiveError("archive_unreadable", self.name) from exc
            if m is None:
                return
            self.tar.members.clear()  # stream mode keeps every header otherwise
            self.out += tarfile.BLOCKSIZE
            ordinal += 1
            yield ordinal, m

    def read_chunks(self, member: tarfile.TarInfo, cancel: threading.Event | None, deadline: float | None = None):
        """The member's bytes in chunks; the stream ratio is checked on every chunk. Stops early at `deadline`."""
        try:
            src = self.tar.extractfile(member)
        except (tarfile.TarError, OSError, EOFError, zlib.error) as exc:
            raise ArchiveError("archive_unreadable", self.name) from exc
        if src is None:
            return
        while True:
            if cancel is not None and cancel.is_set():
                raise Cancelled()
            if deadline is not None and time.monotonic() >= deadline:  # >=: Windows' clock ticks every ~16 ms
                return
            try:
                chunk = src.read(CHUNK)
            except (tarfile.TarError, OSError, EOFError, zlib.error) as exc:
                log.warning("unreadable tgz %s: %s", self.name, exc)
                raise ArchiveError("archive_unreadable", self.name) from exc
            if not chunk:
                return
            self.out += len(chunk)
            self._check_ratio()
            yield chunk

    def finish(self, cancel: threading.Event | None) -> None:
        """Reads what follows the end-of-archive marker, so the gzip trailer is verified (and a bomb hidden after
        the marker meets the ratio check)."""
        while True:
            if cancel is not None and cancel.is_set():
                raise Cancelled()
            try:
                chunk = self.gz.read(CHUNK)
            except (OSError, EOFError, zlib.error) as exc:
                log.warning("unreadable tgz %s: %s", self.name, exc)
                raise ArchiveError("archive_unreadable", self.name) from exc
            if not chunk:
                return
            self.out += len(chunk)
            self._check_ratio()

    def close(self) -> None:
        try:
            self.tar.close()
            self.gz.close()
        finally:
            self.raw.close()


def _filter_ok(member: tarfile.TarInfo) -> bool:
    """tarfile's own "data" filter as a second opinion (links, devices, absolute or escaping names)."""
    try:
        tarfile.data_filter(member, os.path.join(os.path.sep, "albumist-import-check"))
        return True
    except tarfile.FilterError:
        return False


def _scan_tgz(plan: _Plan, part_index: int, progress: Progress, cancel, deadline: float | None) -> None:
    stream = _TarStream(plan.parts[part_index].path)
    try:
        for ordinal, m in stream.members():
            plan.count_member()
            mtime = float(m.mtime) if isinstance(m.mtime, (int, float)) and m.mtime > _TAR_EPOCH else None
            _add_member(plan, part_index, m.name, is_dir=m.isdir(), regular=m.isreg() and _filter_ok(m),
                        size=m.size if m.isreg() else 0, ref=ordinal, mtime=mtime, order=ordinal)
            if m.isreg():  # read through it (cancel and the ratio are checked on the way)
                for _ in stream.read_chunks(m, cancel, deadline):
                    pass
            if deadline is not None and time.monotonic() >= deadline:
                plan.estimated = True
                return
            progress("scan", stream.raw.tell(), stream.size)
        stream.finish(cancel)
    finally:
        stream.close()


def _strip_takeout(plan: _Plan) -> None:
    """Takeout/<Google Photos>/<Album>/<file> -> <Album>/<file>, the layout `dates.taken_from_sidecar` reads."""
    products = {e.segs[1].casefold() for p in plan.parts if p.takeout for e in p.entries
                if len(e.segs) > 2 and e.segs[0].casefold() == _TAKEOUT_DIR}
    single = len(products) == 1
    for part in plan.parts:
        if not part.takeout:
            continue
        for e in part.entries:
            segs = e.segs
            if len(segs) > 1 and segs[0].casefold() == _TAKEOUT_DIR:
                segs = segs[1:]
                if len(segs) > 1 and (single or segs[0].casefold().startswith(_PHOTOS_PRODUCTS)):
                    segs = segs[1:]
            e.segs = segs


def _select(plan: _Plan, videos: bool) -> None:
    """Merges every part into one tree, drops identical copies, and keeps a .json only when it is the sidecar of a
    photo or video in the same merged folder (so a sidecar from part 2 pairs with a photo from part 1)."""
    seen: dict[tuple[str, ...], _Entry] = {}
    folders: dict[tuple[str, ...], list[_Entry]] = {}
    for part in plan.parts:
        for e in part.entries:
            if e.kind == "video" and not videos:
                plan.skipped += 1
                continue
            key = tuple(s.casefold() for s in e.segs)
            first = seen.get(key)
            if first is not None and first.crc is not None and first.crc == e.crc and first.size == e.size:
                plan.duplicates += 1
                continue
            seen.setdefault(key, e)
            folders.setdefault(key[:-1], []).append(e)
    for members in folders.values():
        sidecars: dict[str, list[_Entry]] = {}
        for e in members:
            if e.kind == "json":
                sidecars.setdefault(e.segs[-1].casefold(), []).append(e)
        paired: set[int] = set()
        if sidecars:
            for e in members:
                if e.kind != "json":
                    for cand in dates.sidecar_candidates(e.segs[-1]):
                        hit = sidecars.get(cand.casefold())
                        if hit:
                            paired.update(map(id, hit))
        for e in members:
            if e.kind == "json" and id(e) not in paired:
                plan.skipped += 1
            else:
                plan.wanted.append(e)
    plan.wanted.sort(key=lambda e: (e.part, e.order))


def _plan(archive_paths: list[str], handles: list, progress: Progress, cancel, deadline: float | None,
          videos: bool) -> _Plan:
    if not archive_paths:
        raise ValueError("no archive")
    plan = _Plan(parts=[])
    for path in archive_paths:
        name = os.path.basename(path)
        if cancel is not None and cancel.is_set():
            raise Cancelled()
        try:
            fh = open(path, "rb")
        except OSError as exc:
            log.warning("cannot open archive %s: %s", name, exc)
            raise ArchiveError("archive_unreadable", name) from exc
        handles.append(fh)
        plan.parts.append(_Part(path, _sniff(fh, name)))
        index = len(plan.parts) - 1
        if plan.parts[index].fmt == "zip":
            plan.parts[index].zf = _scan_zip(plan, index, fh)
            handles.append(plan.parts[index].zf)
        else:
            fh.close()
            _scan_tgz(plan, index, progress, cancel, deadline)
            if plan.estimated:
                break
    plan.takeout = any(p.takeout for p in plan.parts) or any(
        os.path.basename(p).lower().startswith("takeout-") for p in archive_paths)
    _strip_takeout(plan)
    _select(plan, videos)
    total = sum(e.size for e in plan.wanted)
    if total > MAX_TOTAL_BYTES:
        raise ArchiveError("archive_too_big", f"{total} bytes")
    zipped = [e for e in plan.wanted if isinstance(e.ref, zipfile.ZipInfo)]
    expanded, packed = sum(e.size for e in zipped), sum(e.ref.compress_size for e in zipped)
    if expanded > MAX_RATIO * packed + ZIP_RATIO_SLACK:  # real photos barely compress: this is a bomb of small members
        raise ArchiveError("archive_too_big", f"{expanded} bytes from {packed} compressed")
    return plan


def _close_all(handles: list) -> None:
    for h in reversed(handles):
        try:
            h.close()
        except OSError as exc:
            log.debug("closing an archive: %s", exc)


def _summary(plan: _Plan, archive_paths) -> dict:
    by_kind = {"photo": 0, "video": 0, "json": 0}
    for e in plan.wanted:
        by_kind[e.kind] += 1
    return {"kind": "takeout" if plan.takeout else "zip",
            "photos": by_kind["photo"], "videos": by_kind["video"], "sidecars": by_kind["json"],
            "bytes": sum(e.size for e in plan.wanted),
            "missing_parts": missing_parts(archive_paths),
            "skipped": plan.skipped, "refused": plan.refused, "unreadable": plan.unreadable,
            "duplicates": plan.duplicates, "estimated": plan.estimated}


def inspect_archives(archive_paths: list[str], *, seconds: float = TGZ_INSPECT_SECONDS, videos: bool = True,
                     cancel: threading.Event | None = None) -> dict:
    """What an import of these archives would write, writing nothing:
    {"kind": "takeout"|"zip", "photos", "videos", "sidecars", "bytes", "missing_parts", "skipped", "refused",
     "unreadable", "duplicates", "estimated"}. A zip is read from its central directory only (no member data); a
    .tgz has none, so its stream is read for at most `seconds` ("estimated": true when that ran out, the counts are
    then a lower bound). Raises ArchiveError (archive_unreadable, archive_too_big)."""
    handles: list = []
    try:
        plan = _plan(list(archive_paths), handles, lambda *_: None, cancel, time.monotonic() + seconds, videos)
        return _summary(plan, archive_paths)
    finally:
        _close_all(handles)


# ---------------------------------------------------------------- writing

def _free_bytes(folder: str) -> int:
    return shutil.disk_usage(folder).free


class _MemberDamaged(Exception):
    """One zip member cannot be read (bad CRC, a local header that does not match the directory, an overlap)."""


class _Writer:
    """Creates folders and files under `dest` only, and records each one so a failed import removes exactly them."""

    def __init__(self, dest: str, cancel: threading.Event):
        self.dest = dest
        self.dest_real = os.path.realpath(dest)
        self.cancel = cancel
        self.files: list[str] = []
        self.dirs: list[str] = []
        self._folders: dict[tuple[str, ...], str | None] = {(): dest}
        self.written = {"photo": 0, "video": 0, "json": 0}
        self.bytes = 0

    def folder(self, segs: tuple[str, ...]) -> str | None:
        """The folder for `segs`, created level by level; None when a file already took one of the names."""
        path = self.dest
        for depth in range(1, len(segs) + 1):
            key = tuple(s.casefold() for s in segs[:depth])
            if key in self._folders:
                path = self._folders[key]
                if path is None:
                    return None
                continue
            path = os.path.join(path, segs[depth - 1])
            try:
                os.mkdir(path)
                self.dirs.append(path)
            except FileExistsError:
                if os.path.islink(path) or not os.path.isdir(path):
                    self._folders[key] = None
                    return None
            real = os.path.realpath(path)
            if os.path.commonpath([real, self.dest_real]) != self.dest_real:
                raise ArchiveError("archive_unreadable", "a folder left the import root")
            self._folders[key] = path
        return path

    def _create(self, folder: str, name: str):
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
        for _ in range(1000):
            path = paths.unique_file(os.path.join(folder, name))
            try:
                fd = os.open(path, flags, 0o666)
            except FileExistsError:
                continue
            self.files.append(path)
            return path, os.fdopen(fd, "wb")
        raise ArchiveError("archive_unreadable", "no free file name")

    def write(self, entry: _Entry, chunks) -> str | None:
        """Writes one member from `chunks` (an iterator of bytes). Returns None when written, "clash" when a file
        holds a folder name it needs, "damaged" when its bytes could not be read whole (the partial file is
        removed). Raises Cancelled, ArchiveError("disk_full") and other OSErrors of the destination."""
        folder = self.folder(entry.segs[:-1])
        if folder is None:
            return "clash"
        path, out = self._create(folder, entry.segs[-1])
        n = 0
        damaged = False
        try:
            with out:
                for chunk in chunks:
                    if self.cancel.is_set():
                        raise Cancelled()
                    n += len(chunk)
                    if n > entry.size:  # zipfile and tarfile stop at the declared size; this is the backstop
                        damaged = True
                        break
                    try:
                        out.write(chunk)
                    except OSError as exc:
                        if exc.errno in (errno.ENOSPC, getattr(errno, "EDQUOT", errno.ENOSPC)):
                            raise ArchiveError("disk_full") from exc
                        raise
        except _MemberDamaged:
            damaged = True
        if damaged or n != entry.size:
            self._remove(path)
            return "damaged"
        if entry.mtime is not None:
            try:
                os.utime(path, (entry.mtime, entry.mtime))
            except (OSError, OverflowError, ValueError) as exc:
                log.debug("cannot set the time of %s: %s", entry.segs[-1], exc)
        self.written[entry.kind] += 1
        self.bytes += n
        return None

    def _remove(self, path: str) -> None:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        except OSError as exc:
            log.warning("cannot remove a partial file: %s", exc)
        if path in self.files:
            self.files.remove(path)

    def cleanup(self) -> None:
        """Removes every file and folder this import created, then the import folder when it is empty. Anything
        someone else put there in the meantime stays (rmdir only removes an empty folder)."""
        for path in reversed(self.files):
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
            except OSError as exc:
                log.warning("cannot remove an imported file: %s", exc)
        for path in reversed(self.dirs):
            try:
                os.rmdir(path)
            except OSError as exc:
                log.warning("cannot remove an import folder: %s", exc)
        try:
            os.rmdir(self.dest)
        except FileNotFoundError:
            pass
        except OSError as exc:
            log.warning("the import folder is not empty, left in place: %s", exc)
        self.files.clear()
        self.dirs.clear()


def _count_failure(plan: _Plan, reason: str | None) -> None:
    if reason == "damaged":
        plan.unreadable += 1
    elif reason == "clash":
        plan.skipped += 1


def _zip_chunks(zf: zipfile.ZipFile, info: zipfile.ZipInfo, cancel: threading.Event):
    """A zip member's bytes. A damaged member raises _MemberDamaged: the other members are still imported."""
    try:
        src = zf.open(info)
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError, ValueError, EOFError, OSError, zlib.error) as exc:
        log.warning("damaged zip member %s: %s", os.path.basename(info.filename), exc)
        raise _MemberDamaged() from exc
    with src:
        while True:
            if cancel.is_set():
                raise Cancelled()
            try:
                chunk = src.read(CHUNK)
            except (zipfile.BadZipFile, EOFError, OSError, zlib.error) as exc:
                log.warning("damaged zip member %s: %s", os.path.basename(info.filename), exc)
                raise _MemberDamaged() from exc
            if not chunk:
                return
            yield chunk


def _extract_tgz(plan: _Plan, part: _Part, entries: list[_Entry], writer: _Writer, cancel: threading.Event,
                 progress: Progress, done: int, total: int) -> int:
    """Second pass over a .tgz: the members chosen in the first pass, matched by position and checked unchanged."""
    wanted = {e.ref: e for e in entries}
    last, matched = max(wanted), 0
    stream = _TarStream(part.path)
    try:
        for ordinal, m in stream.members():
            if cancel.is_set():
                raise Cancelled()
            e = wanted.get(ordinal)
            if e is None:
                if m.isreg():  # skipped by reading, so cancel stays responsive over a large unwanted member
                    for _ in stream.read_chunks(m, cancel):
                        pass
                continue
            if m.name != e.raw or m.size != e.size or not m.isreg():
                raise ArchiveError("archive_unreadable", f"{stream.name} changed during the import")
            _count_failure(plan, writer.write(e, stream.read_chunks(m, cancel)))
            matched += 1
            done += 1
            progress("copy", done, total)
            if ordinal >= last:
                break
    finally:
        stream.close()
    if matched != len(wanted):
        raise ArchiveError("archive_unreadable", f"{stream.name} changed during the import")
    return done


def extract(archive_paths: list[str], dest: str, progress: Progress | None = None,
            cancel: threading.Event | None = None, *, videos: bool = True) -> dict:
    """Copies the photos, videos and Takeout sidecars of `archive_paths` into `dest`, an EMPTY folder made by
    `import_root`. Takeout parts are merged into ONE tree first, so a sidecar in part 2 lands beside its photo from
    part 1; the Takeout layout is kept as `<dest>/<Album or "Photos from YYYY">/<file>`. A name taken twice gets
    `paths.unique_file` (" (2)"); the same file (name, size, CRC) in two parts is written once.

    `progress(phase, done, total)`: phase "scan" (a .tgz is read once before anything is written; done/total in
    compressed bytes) then "copy" (done/total in files). `cancel` is checked between members and on every 1 MB.

    Returns {"kind", "written", "photos", "videos", "sidecars", "bytes", "skipped", "refused", "unreadable",
    "duplicates", "missing_parts"}. Raises Cancelled, or ArchiveError (archive_unreadable, archive_too_big,
    disk_full); either way what this import wrote is removed first, `dest` included, and nothing else. The archives
    are opened read-only and never changed."""
    progress = progress or (lambda *_: None)
    cancel = cancel or threading.Event()
    dest = os.path.abspath(dest)
    if os.path.islink(dest) or not os.path.isdir(dest) or os.listdir(dest):
        raise ValueError("dest must be an empty folder made by import_root")
    archive_paths = list(archive_paths)
    handles: list = []
    writer = _Writer(dest, cancel)
    try:
        plan = _plan(archive_paths, handles, progress, cancel, None, videos)
        need = sum(e.size for e in plan.wanted)
        free = _free_bytes(dest)
        if free < need + DISK_MARGIN:
            raise ArchiveError("disk_full", f"{need} bytes needed, {free} free")
        total, done = len(plan.wanted), 0
        progress("copy", 0, total)
        by_part: dict[int, list[_Entry]] = {}
        for e in plan.wanted:
            by_part.setdefault(e.part, []).append(e)
        for index, part in enumerate(plan.parts):
            entries = by_part.get(index)
            if not entries:
                continue
            if part.fmt == "tgz":
                done = _extract_tgz(plan, part, entries, writer, cancel, progress, done, total)
                continue
            for e in entries:
                if cancel.is_set():
                    raise Cancelled()
                _count_failure(plan, writer.write(e, _zip_chunks(part.zf, e.ref, cancel)))
                done += 1
                progress("copy", done, total)
    except BaseException:
        writer.cleanup()
        raise
    finally:
        _close_all(handles)
    summary = _summary(plan, archive_paths)
    del summary["estimated"]
    summary.update({"written": sum(writer.written.values()), "photos": writer.written["photo"],
                    "videos": writer.written["video"], "sidecars": writer.written["json"], "bytes": writer.bytes})
    log.info("imported %d files (%d photos) from %d archive(s); skipped %d, refused %d, unreadable %d",
             summary["written"], summary["photos"], len(archive_paths), summary["skipped"], summary["refused"],
             summary["unreadable"])
    return summary
