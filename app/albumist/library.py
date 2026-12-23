"""The photo library: walk an album's photo folders into an index of Photo entries, mark duplicates, make thumbnails
and previews. An album has one or more folders, each with a key ("" for the first folder of a v0.1 album); a Photo's
"lib" names its folder and its "rel" is relative to that folder.

Every photo folder is READ-ONLY for the whole app: nothing here writes, renames or deletes inside it (thumbnail
and preview destinations are refused when they resolve into the library). Symlinks and junctions are never followed,
so a scan can never leave the root, and `abs_path` re-checks containment every time an indexed photo is opened.

Scanning reads only headers: Image.open is lazy, so size and EXIF come without decoding pixels. Pixels are decoded
only to fingerprint the few files that share an exact byte size with another (duplicate check) and to make
thumbnails.
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import re
import secrets
import stat as statmod
import unicodedata

from PIL import Image, ImageCms, ImageOps

from . import cloud, dates, paths
from .layout import photo_orient, sort_ids

log = logging.getLogger("albumist.library")

try:  # HEIC/HEIF (iPhone photos); without it those files are simply reported as unreadable
    from pillow_heif import register_heif_opener

    register_heif_opener()
except ImportError:  # pragma: no cover - pillow-heif is a declared dependency
    log.warning("pillow-heif is not installed: HEIC/HEIF photos will be skipped")

SUPPORTED_EXT: frozenset[str] = frozenset({".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp", ".tif", ".tiff"})
# System/helper folders and files (compared case-insensitively); anything starting with "." is skipped too.
SKIP_NAMES = frozenset({"__macosx", "@eadir", "thumbs.db", "desktop.ini", "$recycle.bin",
                        "system volume information", "#recycle", "#snapshot"})
# Application packages whose insides are caches/derivatives, not the user's photos.
SKIP_DIR_SUFFIXES = (".photoslibrary", ".aplibrary", ".lrdata", ".app")
THUMB_QUALITY = 85
PREVIEW_QUALITY = 88
# Pillow refuses images over ~179 MP as decompression bombs, which drops a stitched panorama from the album without
# a word. These are the user's own photos, so the guard only has to stop a corrupt header that claims an absurd size:
# warn above 500 MP, refuse above 1 GP (Pillow refuses at twice the limit).
MAX_PHOTO_PIXELS = 500_000_000
if Image.MAX_IMAGE_PIXELS is not None and Image.MAX_IMAGE_PIXELS < MAX_PHOTO_PIXELS:
    Image.MAX_IMAGE_PIXELS = MAX_PHOTO_PIXELS
_HIDDEN_ATTRS = statmod.FILE_ATTRIBUTE_HIDDEN | statmod.FILE_ATTRIBUTE_SYSTEM
_SRGB = ImageCms.createProfile("sRGB")
_SEP_RE = re.compile(r"[\\/]") if os.name == "nt" else re.compile("/")


# ---------------------------------------------------------------- walking

def _real_root(root: str) -> str:
    real = os.path.realpath(root)
    if not os.path.isdir(real):
        raise FileNotFoundError(f"library folder not found: {root}")
    return real


def _skipped(entry: os.DirEntry) -> bool:
    """True for hidden/system entries and links. Raises OSError when the entry cannot be examined right now."""
    name = entry.name
    if name.startswith(".") or name.casefold() in SKIP_NAMES:
        return True
    if entry.is_symlink() or (hasattr(entry, "is_junction") and entry.is_junction()):
        return True
    st = entry.stat(follow_symlinks=False)
    if getattr(st, "st_file_attributes", 0) & _HIDDEN_ATTRS:  # Windows hidden/system
        return True
    return bool(getattr(st, "st_flags", 0) & statmod.UF_HIDDEN)  # macOS "hidden" flag


def _walk(root_real: str, unreadable: list[str] | None = None):
    """(abs path, rel posix path, stat) of every supported photo under root, in a stable order.

    A folder or entry that cannot be read is logged and its rel path ("" for the root) appended to `unreadable`:
    it was not seen, which is not the same as gone (a permission glitch, a network share timing out, a drive
    unplugged halfway)."""
    stack = [("", root_real)]
    while stack:
        rel_dir, abs_dir = stack.pop()
        try:
            with os.scandir(abs_dir) as it:
                entries = sorted(it, key=lambda e: e.name)
        except OSError as exc:
            log.warning("cannot read folder %s: %s", rel_dir or ".", exc)
            if unreadable is not None:
                unreadable.append(rel_dir)
            continue
        subdirs = []
        for e in entries:
            rel = f"{rel_dir}/{e.name}" if rel_dir else e.name
            try:
                if _skipped(e):
                    continue
                if e.is_dir(follow_symlinks=False):
                    if not e.name.lower().endswith(SKIP_DIR_SUFFIXES):
                        subdirs.append((rel, e.path))
                elif e.is_file(follow_symlinks=False) and os.path.splitext(e.name)[1].lower() in SUPPORTED_EXT:
                    yield e.path, rel, e.stat(follow_symlinks=False)
            except OSError as exc:
                log.warning("skipping %s: %s", rel, exc)
                if unreadable is not None:
                    unreadable.append(rel)
        stack.extend(reversed(subdirs))


def _under(rel: str, prefixes: list[str]) -> bool:
    return any(not p or rel == p or rel.startswith(p + "/") for p in prefixes)


def count_photos(root: str, limit: int = 200000) -> int:
    """How many supported photo files are under root (stops counting at `limit`). No image is opened."""
    n = 0
    for _ in _walk(_real_root(root)):
        n += 1
        if n >= limit:
            break
    return n


# ---------------------------------------------------------------- index entries

def photo_id(rel: str, size: int, mtime_ns: int, key: str = "") -> str:
    """"p" + 11 hex of sha1. The album's first folder (key "") keeps the v0.1 formula, so albums made before several
    folders existed keep their layout; any other folder puts its key in front, so the same file name in two
    folders never shares an id."""
    source = f"{key}|{rel}|{size}|{mtime_ns}" if key else f"{rel}|{size}|{mtime_ns}"
    return "p" + hashlib.sha1(source.encode("utf-8", "surrogatepass")).hexdigest()[:11]


def lib_key(photo: dict) -> str:
    """The key of the folder a photo belongs to ("" for an index written before photos carried one)."""
    key = photo.get("lib") if isinstance(photo, dict) else None
    return key if isinstance(key, str) else ""


def _exif_orientation(img) -> int:
    try:
        return int(img.getexif().get(0x0112, 1) or 1)
    except Exception:  # an unreadable EXIF block means "as stored"
        return 1


def _index_one(path: str, rel: str, st: os.stat_result, key: str = "", root_name: str = "") -> dict | None:
    """The index entry of one photo. `root_name` is the display name of the picked folder: its name is read as the
    outermost folder name, so a photo directly in "2010 Munte Rucar" without any date still gets 2010."""
    try:
        with Image.open(path) as img:
            w, h = img.size
            if _exif_orientation(img) in (5, 6, 7, 8):  # stored sideways: the upright photo has w/h swapped
                w, h = h, w
            info = dates.exif_info(img)
            taken, source, prec = dates.resolve_full(path, rel, img, root_name)
    except Exception as exc:  # corrupt, truncated header, unsupported variant, permission: skip it, keep scanning
        log.warning("skipping unreadable photo %s: %s: %s", rel, type(exc).__name__, str(exc)[:200])
        return None
    if w <= 0 or h <= 0:
        log.warning("skipping photo with no size %s", rel)
        return None
    folder, _, name = rel.rpartition("/")
    return {
        "id": photo_id(rel, st.st_size, st.st_mtime_ns, key),
        "lib": key,
        "rel": rel,
        "name": name,
        "folder": folder,
        "w": int(w),
        "h": int(h),
        "orient": photo_orient(w, h),
        "taken": dates.iso(taken),
        "date_source": source,
        "date_prec": prec,
        # the camera clock's own date (even an impossible one) and the camera: what a date fix shifts and groups by
        "taken_raw": dates.iso(info["raw"]),
        "camera": info["camera"],
        "camera_make": info["make"],  # the maker words "camera" starts with: the dates panel's label leaves them out
        "phone": bool(info["phone"]),
        "size": int(st.st_size),
        "mtime": float(st.st_mtime),
        "dup_of": None,
        "dhash": None,  # filled only for files whose byte size another file shares (see _fingerprint_same_size)
    }


class FolderMissing(FileNotFoundError):
    """A photo folder of the album is not there (unplugged drive, renamed, deleted). `key` names the folder."""

    def __init__(self, key: str, path: str):
        super().__init__(f"photo folder {key or '(first)'} not found: {path}")
        self.key, self.path = key, path


def _libs(libs) -> list[dict]:
    """`libs` as a list of {"key", "path"} (a bare path string is the single folder of key "")."""
    if isinstance(libs, str):
        return [{"key": "", "path": libs}]
    out = []
    for lib in libs or []:
        if isinstance(lib, dict) and isinstance(lib.get("key"), str) and isinstance(lib.get("path"), str):
            out.append(lib)
    return out


def scan_libraries(libs, known: dict | None = None, progress=lambda done, total: None,
                   skip_missing: bool = False, cloud_skipped: dict | None = None) -> dict[str, dict]:
    """id -> Photo for every readable photo in every folder of `libs` ([{"key", "path"}, ...]); each entry carries
    its folder's key in "lib". Entries of `known` whose folder, rel, size and mtime are unchanged are reused without
    opening the file once they carry the camera fields (an entry of an index older than v2 is read again, once; its
    id does not change), and so are the known entries of a subfolder (or file) that could not be read this time: the
    album keeps them until a scan really sees them gone. A folder that is missing raises FolderMissing (a
    FileNotFoundError naming its key) so a caller never mistakes an unplugged drive for an empty folder; with
    `skip_missing` its known entries are kept instead. Duplicates are marked across all folders before returning.

    A file that is only in the cloud (cloud.is_cloud_only: a OneDrive / iCloud / Dropbox placeholder) is never
    opened unless its folder carries `"cloud_ok": true` (the user confirmed the download, SPEC §13.2): reading it
    would make the sync client download it. Such a file is left out and counted in `cloud_skipped` (folder key ->
    count), unless the index already knows it unchanged (it was read while it was on disk): that entry is kept as it
    is, without opening the file, so a photo already on a page does not leave the album because the sync client freed
    its space."""
    known = known or {}
    photos: dict[str, dict] = {}
    remote: set[str] = set()  # ids of cloud-only files kept from `known`: never fingerprinted (that reads them)
    plan = []  # (key, real root, files)
    for lib in _libs(libs):
        key = lib["key"]
        try:
            root_real = _real_root(lib["path"])
        except FileNotFoundError:
            if not skip_missing:
                raise FolderMissing(key, lib["path"]) from None
            log.warning("photo folder %s is missing; keeping its photos as they were", key or "(first)")
            for pid, old in known.items():
                if isinstance(old, dict) and lib_key(old) == key:
                    photos[pid] = dict(old, lib=key)
            continue
        unreadable: list[str] = []
        files = list(_walk(root_real, unreadable))
        if unreadable:
            for pid, old in known.items():
                if (isinstance(old, dict) and lib_key(old) == key and isinstance(old.get("rel"), str)
                        and _under(old["rel"], unreadable)):
                    photos[pid] = dict(old, lib=key)
        plan.append((key, root_real, files, folder_display_name(lib["path"]), lib.get("cloud_ok") is True))
    total = sum(len(files) for _, _, files, _, _ in plan)
    progress(0, total)
    done = 0
    for key, _, files, root_name, cloud_ok in plan:
        for path, rel, st in files:
            pid = photo_id(rel, st.st_size, st.st_mtime_ns, key)
            old = known.get(pid)
            remote_file = not cloud_ok and cloud.is_cloud_only(st, path)
            unchanged = (isinstance(old, dict) and old.get("rel") == rel and old.get("size") == st.st_size
                         and lib_key(old) == key)
            # an entry from before index v2 is read again for its camera fields, unless reading it would download it:
            # then it stays as it was (and gets them once the file is on this computer again)
            if unchanged and ("camera" in old or remote_file):
                photos[pid] = dict(old, lib=key)
                if remote_file:
                    remote.add(pid)
            elif remote_file:
                if cloud_skipped is not None:
                    cloud_skipped[key] = cloud_skipped.get(key, 0) + 1
            else:
                entry = _index_one(path, rel, st, key, root_name)
                if entry is not None:
                    photos[pid] = entry
            done += 1
            progress(done, total)
    _fingerprint_same_size({key: root_real for key, root_real, _, _, _ in plan}, photos, skip=remote)
    mark_duplicates(photos)
    return photos


def scan(root: str, known: dict | None = None, progress=lambda done, total: None) -> dict[str, dict]:
    """A single-folder album (key ""): see scan_libraries. Raises FileNotFoundError when the folder is missing."""
    return scan_libraries([{"key": "", "path": root}], known, progress)


# ---------------------------------------------------------------- duplicates

def _dhash(path: str) -> str | None:
    """64-bit difference hash of the stored image (no orientation needed: it only compares byte-identical sizes)."""
    try:
        with Image.open(path) as img:
            img.draft("L", (64, 64))
            small = img.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
    except Exception as exc:
        log.warning("cannot fingerprint %s: %s", os.path.basename(path), exc)
        return None
    px = small.tobytes()  # mode L: one byte per pixel, row by row
    bits = 0
    for row in range(8):
        for col in range(8):
            bits = (bits << 1) | (px[row * 9 + col] > px[row * 9 + col + 1])
    return f"{bits:016x}"


def _fingerprint_same_size(roots: dict[str, str], photos: dict, skip=frozenset()) -> None:
    """Fill dhash for photos whose byte size another photo shares, in any folder (`roots`: key -> real root; photos
    of a folder not in `roots`, e.g. an unplugged one, keep what they had, and so do the ids in `skip`: files only in
    the cloud, which a read would download)."""
    by_size: dict[int, list[dict]] = {}
    for p in photos.values():
        by_size.setdefault(p.get("size"), []).append(p)
    for group in by_size.values():
        if len(group) < 2:
            continue
        for p in group:
            root = roots.get(lib_key(p))
            if not p.get("dhash") and root is not None and p.get("id") not in skip:
                try:
                    p["dhash"] = _dhash(abs_path(root, p))
                except ValueError as exc:
                    log.warning("cannot fingerprint %s: %s", p.get("rel"), exc)


def _precise(p: dict) -> bool:
    """A taken time to the second that really came from the photo (not a folder/date-only/mtime placeholder).
    Always the RAW index entry: an album's date fixes never reach duplicate detection (a folder dated by hand gives
    many photos the same day, which must not make them copies of each other)."""
    src = p.get("date_source")
    if src in ("exif", "sidecar"):
        return True
    return src == "filename" and dates.taken_from_name(p.get("name", ""))[1]


def mark_duplicates(photos: dict[str, dict], prefer=()) -> None:
    """Set dup_of in place. Two photos are duplicates when they share the taken second AND w,h (precise dates only),
    or the byte size, w,h AND the fingerprint. In each group the photo that comes first in the album's date order
    (then folder/name) stays; every other one points at it. When the group holds photos of `prefer` (the ones the
    album already has), the first of those stays instead: a copy found later in another folder, or in a folder that
    sorts first, must not turn the photo already on a page into a duplicate (the album would then hold both).
    Recomputed from scratch, so it is idempotent."""
    prefer = set(prefer)
    for p in photos.values():
        p["dup_of"] = None
    parent = {pid: pid for pid in photos}

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def join(ids: list[str]) -> None:
        for other in ids[1:]:
            a, b = find(ids[0]), find(other)
            if a != b:
                parent[b] = a

    groups: dict[tuple, list[str]] = {}
    for pid, p in photos.items():
        if p.get("taken") and _precise(p):
            groups.setdefault(("t", p["taken"], p.get("w"), p.get("h")), []).append(pid)
        if p.get("dhash"):  # w,h too: flat images (a black frame) share a fingerprint without being copies
            groups.setdefault(("d", p.get("size"), p.get("w"), p.get("h"), p["dhash"]), []).append(pid)
    for ids in groups.values():
        if len(ids) > 1:
            join(ids)
    members: dict[str, list[str]] = {}
    for pid in photos:
        members.setdefault(find(pid), []).append(pid)
    for ids in members.values():
        if len(ids) > 1:
            ordered = sort_ids(photos, ids)
            keep = next((i for i in ordered if i in prefer), ordered[0])
            for pid in ids:
                if pid != keep:
                    photos[pid]["dup_of"] = keep


# ---------------------------------------------------------------- opening and writing images

def abs_path(root: str, photo: dict) -> str:
    """root + the photo's rel path, refused (ValueError) unless it stays inside root after resolving links."""
    rel = photo.get("rel") if isinstance(photo, dict) else None
    if not isinstance(rel, str) or not rel or "\x00" in rel or rel.startswith(("/", "\\")):
        raise ValueError("bad photo path")
    parts = _SEP_RE.split(rel)
    if any(p in ("", ".", "..") for p in parts) or (os.name == "nt" and ":" in rel):
        raise ValueError("bad photo path")
    root_real = os.path.realpath(root)
    real = os.path.realpath(os.path.join(root_real, *parts))
    try:
        inside = os.path.commonpath([root_real, real]) == root_real
    except ValueError:  # different drives on Windows
        inside = False
    if not inside:
        raise ValueError("photo path escapes the library")
    return real


def root_for(libs, photo: dict) -> str:
    """The folder (as stored in the album) that holds `photo`, looked up by its "lib" key. ValueError if the album
    has no such folder (e.g. it was removed)."""
    key = lib_key(photo)
    for lib in _libs(libs):
        if lib["key"] == key:
            return lib["path"]
    raise ValueError("the photo's folder is not in the album")


def resolve(libs, photo: dict) -> str:
    """Absolute path of `photo` in a multi-folder album: its folder by "lib" key, then the same containment check as
    abs_path (ValueError when the folder is unknown or the path would leave it)."""
    return abs_path(root_for(libs, photo), photo)


def folder_display_name(path: str) -> str:
    """What the UI calls a photo folder: its last path segment (the whole path for a drive's root)."""
    if not isinstance(path, str) or not path:
        return ""
    name = os.path.basename(os.path.normpath(path)) or path
    return unicodedata.normalize("NFC", name)


def _flatten(img: Image.Image) -> Image.Image:
    """Any mode -> RGB (transparent areas on white), converted to sRGB when the image carries another profile."""
    icc = img.info.get("icc_profile")
    if img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        bg.alpha_composite(rgba)
        img = bg.convert("RGB")
    elif img.mode in ("I", "I;16", "I;16B", "I;16L", "I;16N"):
        img = img.convert("I").point(lambda v: v * (1 / 256)).convert("L")
    out = None
    if icc and img.mode in ("RGB", "CMYK", "L"):
        try:
            src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
            if img.mode == "RGB" and "srgb" in (ImageCms.getProfileDescription(src) or "").lower():
                out = img
            else:
                out = ImageCms.profileToProfile(img, src, _SRGB, outputMode="RGB")
        except Exception as exc:  # a broken/unsupported profile: show the pixels as they are
            log.debug("colour profile ignored: %s", exc)
    if out is None:
        out = img if img.mode == "RGB" else img.convert("RGB")
    out.info.pop("icc_profile", None)
    return out


def open_upright(path: str, max_side: int | None = None) -> Image.Image:
    """The photo as it should be seen: HEIC too, EXIF orientation applied, RGB in sRGB, fully loaded.
    `max_side` lets JPEG decoding skip resolution that a smaller output would throw away (never below it)."""
    with Image.open(path) as img:
        if max_side and img.format == "JPEG":
            img.draft("RGB", (max_side, max_side))
        upright = ImageOps.exif_transpose(img)
        upright.load()
    return _flatten(upright)


def _write_jpeg(root: str, photo: dict, dest: str, size: int, quality: int, what: str) -> bool:
    if paths.is_within(dest, root):
        log.warning("refusing to write a %s inside the photo library", what)
        return False
    tmp = None
    try:
        img = open_upright(abs_path(root, photo), max_side=size)
        img.thumbnail((size, size), Image.Resampling.LANCZOS)
        os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
        tmp = f"{dest}.tmp-{secrets.token_hex(4)}"
        img.save(tmp, "JPEG", quality=quality, optimize=True)
        os.replace(tmp, dest)
        tmp = None
        return True
    except Exception as exc:  # unreadable/corrupt photo or full disk: the caller shows a placeholder
        log.warning("cannot make %s for %s: %s: %s", what, photo.get("rel") if isinstance(photo, dict) else "?",
                    type(exc).__name__, str(exc)[:200])
        return False
    finally:
        if tmp and os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError as exc:
                log.warning("cannot remove temporary file %s: %s", tmp, exc)


def make_thumb(root: str, photo: dict, dest: str, size: int = 480) -> bool:
    """EXIF-upright sRGB JPEG, longest side `size` (never enlarged), written atomically. False on failure."""
    return _write_jpeg(root, photo, dest, size, THUMB_QUALITY, "thumbnail")


def make_preview(root: str, photo: dict, dest: str, size: int = 1600) -> bool:
    return _write_jpeg(root, photo, dest, size, PREVIEW_QUALITY, "preview")
