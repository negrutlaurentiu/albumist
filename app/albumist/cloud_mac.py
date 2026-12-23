"""The macOS Photos app as an "Add from cloud" source (SPEC §13.3): PhotoKit through PyObjC.

The user picks an album or a year; the originals of its photos are written into an app-managed import folder (made by
`cloud_import.import_root`), which the album then adds like any other photo folder.

- PhotoKit is imported lazily (`_frameworks`), so this module loads on Windows and without pyobjc-framework-Photos;
  `available()` is the check the UI asks first.
- Nothing here reads the Photos package on disk (`~/Pictures/*.photoslibrary`): every byte comes from
  PHAssetResourceManager, which also fetches originals that "Optimize Mac Storage" left in iCloud, but only when the
  caller passes `download=True` (the user ticked "also download from iCloud"). Without it such a photo is counted as
  cloud-only and skipped, never downloaded.
- Per photo the `photo` resource is written, or `fullSizePhoto` when the photo was edited in Photos; the paired video
  of a Live Photo, adjustment data and RAW/GIF/video resources are never written. The file's mtime is set from the
  asset's creationDate, so a photo without EXIF still gets its date (`dates` falls back to the mtime).
- Reading needs PHAccessLevelReadWrite: PhotoKit has no read-only level (AddOnly can only add). Albumist never calls
  performChanges, so the library itself is never modified.
- A real run needs the packaged app: macOS charges the permission to the "responsible" app and kills a process whose
  bundle has no NSPhotoLibraryUsageDescription in its Info.plist, so `available()` is False when running from source.
"""

from __future__ import annotations

import contextlib
import datetime as _dt
import logging
import os
import re
import secrets
import shutil
import sys
import threading
import time
from dataclasses import dataclass
from typing import Callable

from . import paths, shell
from .library import SUPPORTED_EXT

log = logging.getLogger("albumist.cloud_mac")

# PhotoKit constants as plain numbers, so the pure parts below run (and are tested) without PyObjC.
ACCESS_READ_WRITE = 2  # PHAccessLevelReadWrite
STATUS_NOT_DETERMINED, STATUS_RESTRICTED, STATUS_DENIED, STATUS_AUTHORIZED, STATUS_LIMITED = 0, 1, 2, 3, 4
RES_PHOTO, RES_ALTERNATE_PHOTO, RES_FULL_SIZE_PHOTO = 1, 4, 5  # PHAssetResourceType values Albumist writes
MEDIA_IMAGE = 1  # PHAssetMediaTypeImage
COLLECTION_ALBUM, COLLECTION_SMART_ALBUM = 1, 2  # PHAssetCollectionType
SUBTYPE_ANY, SUBTYPE_FAVORITES = 0x7FFFFFFFFFFFFFFF, 203  # PHAssetCollectionSubtype
SOURCE_USER_LIBRARY = 1  # PHAssetSourceTypeUserLibrary
PHOTOS_ERROR_DOMAIN = "PHPhotosErrorDomain"
ERR_USER_CANCELLED, ERR_IDENTIFIER_NOT_FOUND, ERR_MISSING_RESOURCE = 3072, 3201, 3303
ERR_NOT_ENOUGH_SPACE, ERR_ACCESS_RESTRICTED, ERR_ACCESS_DENIED, ERR_NETWORK_REQUIRED = 3305, 3310, 3311, 3164

# Order of preference for the one resource written per photo: the edited render, the original, the other half of a
# RAW+JPEG pair. Paired video, adjustment data and proxies are deliberately absent.
RESOURCE_PREFERENCE = (RES_FULL_SIZE_PHOTO, RES_PHOTO, RES_ALTERNATE_PHOTO)
UTI_EXT = {
    "public.jpeg": ".jpg", "public.heic": ".heic", "public.heif": ".heif", "public.png": ".png",
    "public.tiff": ".tiff", "org.webmproject.webp": ".webp",
}
RETRY_DELAYS = (1.0, 2.0, 4.0)  # three retries per photo (iCloud fetches fail at random); len() is the retry count
WRITE_IDLE_SECONDS = 120.0  # one attempt is abandoned after this long with no completion and no download progress
AUTH_TIMEOUT = 300.0  # how long `authorize` waits for the user to answer the system prompt
MIN_FREE_BYTES = 512 * 1024 * 1024  # stop before the import fills the disk (resource sizes are not known up front)
MAX_ALBUMS = 2000
YEAR_SPAN = (1900, 2100)  # a corrupt creationDate outside this cannot make `collections` query thousands of years
TITLE_MAX = 120

_ALBUM_ID = re.compile(r"album:([A-Za-z0-9/_-]{1,200})")
_YEAR_ID = re.compile(r"year:(\d{4})")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_TEMP_PREFIX = ".albumist-"  # hidden, so a scan of the import folder never indexes a half-written photo


class PhotosError(Exception):
    """An export or listing that cannot go on. `key` is the stable message key the UI translates:
    photos_denied, photos_unavailable, cloud_source_gone, disk_full, cancelled."""

    def __init__(self, key: str, detail: str = ""):
        super().__init__(f"{key}: {detail}" if detail else key)
        self.key = key
        self.detail = detail or key


class Cancelled(PhotosError):
    def __init__(self):
        super().__init__("cancelled")


# ---------------------------------------------------------------- pure parts (no PhotoKit)

@dataclass(frozen=True)
class Resource:
    """What `choose_resource` needs to know about one PHAssetResource."""
    type: int
    filename: str = ""
    uti: str = ""


def auth_name(code: int) -> str:
    """The API's three answers for a PHAuthorizationStatus: restricted, denied and still-undecided all read "denied"
    (the user cannot export in any of them). macOS 14+ may report limited access, which reads like authorized."""
    return {STATUS_AUTHORIZED: "authorized", STATUS_LIMITED: "limited"}.get(int(code), "denied")


def resource_ext(res: Resource) -> str | None:
    """The file extension to write `res` under, or None when Albumist cannot index that kind of file (RAW, GIF, ...)."""
    ext = os.path.splitext(res.filename or "")[1]
    if ext.lower() in SUPPORTED_EXT:
        return ext
    mapped = UTI_EXT.get((res.uti or "").lower())
    return mapped if mapped in SUPPORTED_EXT else None


def choose_resource(resources: list[Resource]) -> int | None:
    """Index of the one resource to write for a photo (`RESOURCE_PREFERENCE`, a kind Albumist can read), or None."""
    for wanted in RESOURCE_PREFERENCE:
        for i, res in enumerate(resources):
            if res.type == wanted and resource_ext(res):
                return i
    return None


def export_name(resources: list[Resource], chosen: int) -> str:
    """File name for the chosen resource: the original's name ("IMG_1234") with the chosen resource's extension, so an
    edited photo is "IMG_1234.jpeg" rather than Photos' "FullSizeRender.jpeg". One safe path segment."""
    res = resources[chosen]
    stem_from = next((r.filename for r in resources if r.type == RES_PHOTO and r.filename), "") or res.filename
    stem = os.path.splitext(os.path.basename((stem_from or "").replace("\\", "/")))[0]
    return paths.safe_folder_name(stem, fallback="Photo") + (resource_ext(res) or ".jpg")


def clean_title(title) -> str:
    return _CONTROL.sub(" ", str(title or "")).strip()[:TITLE_MAX]


def collection_id(kind: str, key) -> str:
    return f"{kind}:{key}"


def parse_collection_id(value) -> tuple[str, str | int]:
    """("album", localIdentifier) or ("year", 2024). Raises ValueError for anything else: the id comes from the
    browser, so only the two shapes `collections` hands out are accepted."""
    if isinstance(value, str):
        m = _ALBUM_ID.fullmatch(value)
        if m:
            return "album", m.group(1)
        m = _YEAR_ID.fullmatch(value)
        if m and YEAR_SPAN[0] <= int(m.group(1)) <= YEAR_SPAN[1]:
            return "year", int(m.group(1))
    raise ValueError("unknown Photos collection id")


def year_bounds(year: int) -> tuple[float, float]:
    """[1 January, next 1 January) of `year` in local time, as POSIX timestamps (a "2024" photo is one the user took
    in 2024 where they live, like the rest of Albumist's dates)."""
    return _dt.datetime(year, 1, 1).timestamp(), _dt.datetime(year + 1, 1, 1).timestamp()


def years_between(first_ts: float, last_ts: float) -> list[int]:
    """The local years from the oldest to the newest timestamp, clamped to `YEAR_SPAN`."""
    lo, hi = sorted((_dt.datetime.fromtimestamp(first_ts).year, _dt.datetime.fromtimestamp(last_ts).year))
    return list(range(max(lo, YEAR_SPAN[0]), min(hi, YEAR_SPAN[1]) + 1))


def collection_list(albums: list[dict], year_counts: dict[int, int]) -> list[dict]:
    """The API list: albums with photos (by title, then id; duplicates dropped), then years with photos, newest
    first. `albums` holds {"local_id", "title", "count"}."""
    out, seen = [], set()
    for a in sorted(albums, key=lambda a: (clean_title(a.get("title")).casefold(), str(a.get("local_id")))):
        local_id, count = str(a.get("local_id") or ""), int(a.get("count") or 0)
        cid = collection_id("album", local_id)
        if count <= 0 or cid in seen or not _ALBUM_ID.fullmatch(cid):
            continue
        seen.add(cid)
        out.append({"id": cid, "title": clean_title(a.get("title")), "count": count, "kind": "album"})
    for year in sorted(year_counts, reverse=True):
        if year_counts[year] > 0:
            out.append({"id": collection_id("year", year), "title": str(year), "count": int(year_counts[year]),
                        "kind": "year"})
    return out


def classify_error(chain: list[tuple[str, int]]) -> str:
    """What a failed write means, from the NSError and its underlying errors as (domain, code):
    "cloud_only" (the original is only in iCloud and downloading was not allowed: skip, never retry),
    "denied" / "disk_full" (stop the whole export), "missing" (skip, retrying cannot help), else "retry"."""
    codes = {code for domain, code in chain if domain == PHOTOS_ERROR_DOMAIN}
    if ERR_NETWORK_REQUIRED in codes:
        return "cloud_only"
    if codes & {ERR_ACCESS_DENIED, ERR_ACCESS_RESTRICTED}:
        return "denied"
    if ERR_NOT_ENOUGH_SPACE in codes:
        return "disk_full"
    if codes & {ERR_MISSING_RESOURCE, ERR_IDENTIFIER_NOT_FOUND}:
        return "missing"
    return "retry"


# ---------------------------------------------------------------- PhotoKit glue

@dataclass(frozen=True)
class _Frameworks:
    Photos: object
    Foundation: object
    pool: Callable[[], contextlib.AbstractContextManager]


_FW: _Frameworks | None = None
_FW_LOCK = threading.Lock()
_AUTH_LOCK = threading.Lock()  # one system prompt at a time
_INFLIGHT: set = set()  # writes whose completion has not arrived: keeps their Python callbacks alive until it does
_INFLIGHT_LOCK = threading.Lock()


def _frameworks() -> _Frameworks:
    """The PyObjC modules, imported on first use (never at import time). Raises ImportError where they are missing."""
    global _FW
    with _FW_LOCK:
        if _FW is None:
            import Foundation  # noqa: PLC0415 - macOS only, deliberately lazy
            import objc  # noqa: PLC0415
            import Photos  # noqa: PLC0415

            _FW = _Frameworks(Photos=Photos, Foundation=Foundation, pool=objc.autorelease_pool)
        return _FW


def available(platform: str | None = None, frozen: bool | None = None) -> bool:
    """True when the Photos card can work: macOS, the packaged app (see the module docstring) and PhotoKit importable.
    Never asks for permission."""
    if (sys.platform if platform is None else platform) != "darwin":
        return False
    if not (shell.is_frozen() if frozen is None else frozen):
        return False
    try:
        _frameworks()
    except Exception as exc:  # ImportError, or a framework that fails to load on this macOS
        log.warning("PhotoKit is not available: %r", exc)
        return False
    return True


def _kit() -> _Frameworks:
    try:
        return _frameworks()
    except Exception as exc:
        log.warning("PhotoKit could not be loaded: %r", exc)
        raise PhotosError("photos_unavailable", "PhotoKit could not be loaded.") from None


def _status_code(fw: _Frameworks) -> int:
    library = fw.Photos.PHPhotoLibrary
    if hasattr(library, "authorizationStatusForAccessLevel_"):  # macOS 11+
        return int(library.authorizationStatusForAccessLevel_(ACCESS_READ_WRITE))
    return int(library.authorizationStatus())


def authorization_status() -> str:
    """The current permission without asking: "authorized", "limited", "denied" or "not_determined" (the UI can then
    explain the coming system prompt before `authorize` shows it)."""
    code = _status_code(_kit())
    return "not_determined" if code == STATUS_NOT_DETERMINED else auth_name(code)


def authorize(timeout: float = AUTH_TIMEOUT) -> str:
    """The permission after asking: "authorized", "limited" or "denied". Shows the system prompt only while the user
    has not decided yet, and waits up to `timeout` for the answer (no answer reads "denied"; asking again later is
    harmless). Blocks the calling thread meanwhile, so call it from a request or job thread, never the UI thread."""
    fw = _kit()
    with _AUTH_LOCK:
        code = _status_code(fw)
        if code != STATUS_NOT_DETERMINED:
            return auth_name(code)
        answered, box = threading.Event(), {}

        def handler(status):  # called by PhotoKit on one of its own queues
            box["status"] = int(status)
            answered.set()

        library = fw.Photos.PHPhotoLibrary
        if hasattr(library, "requestAuthorizationForAccessLevel_handler_"):  # macOS 11+
            library.requestAuthorizationForAccessLevel_handler_(ACCESS_READ_WRITE, handler)
        else:
            library.requestAuthorization_(handler)
        if not answered.wait(timeout):
            log.info("no answer to the Photos permission prompt within %.0f s", timeout)
            return auth_name(_status_code(fw))
        return auth_name(box["status"])


def _require_access(fw: _Frameworks) -> None:
    # Checked before every fetch: on macOS a fetch while the user has not decided would show the prompt by itself.
    if auth_name(_status_code(fw)) not in ("authorized", "limited"):
        raise PhotosError("photos_denied", "Albumist may not read the Photos library.")


def _options(fw: _Frameworks, predicate: str = "", args=(), user_library: bool = False, sort: bool = False):
    opts = fw.Photos.PHFetchOptions.alloc().init()
    fmt, values = "mediaType == %@", [MEDIA_IMAGE]
    if predicate:
        fmt, values = f"{fmt} AND {predicate}", values + list(args)
    opts.setPredicate_(fw.Foundation.NSPredicate.predicateWithFormat_argumentArray_(fmt, values))
    if user_library:  # years list the user's own library, not photos that friends shared into shared albums
        opts.setIncludeAssetSourceTypes_(SOURCE_USER_LIBRARY)
    if sort:
        oldest_first = fw.Foundation.NSSortDescriptor.sortDescriptorWithKey_ascending_("creationDate", True)
        opts.setSortDescriptors_([oldest_first])
    return opts


def _date(fw: _Frameworks, ts: float):
    return fw.Foundation.NSDate.dateWithTimeIntervalSince1970_(ts)


def _year_options(fw: _Frameworks, year: int, sort: bool = False):
    start, end = year_bounds(year)
    return _options(fw, "creationDate >= %@ AND creationDate < %@", (_date(fw, start), _date(fw, end)),
                    user_library=True, sort=sort)


def _year_counts(fw: _Frameworks) -> dict[int, int]:
    asset = fw.Photos.PHAsset
    every = asset.fetchAssetsWithOptions_(_options(fw, "creationDate != nil", user_library=True, sort=True))
    if not every.count():
        return {}
    first = every.firstObject().creationDate().timeIntervalSince1970()
    last = every.lastObject().creationDate().timeIntervalSince1970()
    return {year: int(asset.fetchAssetsWithOptions_(_year_options(fw, year)).count())
            for year in years_between(first, last)}


def collections() -> list[dict]:
    """[{"id", "title", "count", "kind": "album"|"year"}]: the user's albums (shared ones included) and Favorites,
    then each year of the library, each with its number of photos (videos are not counted, nor exported).
    Raises PhotosError("photos_denied") without permission; never shows the prompt itself."""
    fw = _kit()
    _require_access(fw)
    collection = fw.Photos.PHAssetCollection
    albums = []
    with fw.pool():
        for kind, subtype in ((COLLECTION_ALBUM, SUBTYPE_ANY), (COLLECTION_SMART_ALBUM, SUBTYPE_FAVORITES)):
            found = collection.fetchAssetCollectionsWithType_subtype_options_(kind, subtype, None)
            for i in range(min(int(found.count()), MAX_ALBUMS - len(albums))):
                item = found.objectAtIndex_(i)
                count = fw.Photos.PHAsset.fetchAssetsInAssetCollection_options_(item, _options(fw)).count()
                albums.append({"local_id": str(item.localIdentifier()), "title": str(item.localizedTitle() or ""),
                               "count": int(count)})
        years = _year_counts(fw)
    return collection_list(albums, years)


def _fetch_assets(fw: _Frameworks, kind: str, key):
    if kind == "year":
        return fw.Photos.PHAsset.fetchAssetsWithOptions_(_year_options(fw, key, sort=True))
    found = fw.Photos.PHAssetCollection.fetchAssetCollectionsWithLocalIdentifiers_options_([key], None)
    if not found.count():
        raise PhotosError("cloud_source_gone", "The album is no longer in Photos.")
    return fw.Photos.PHAsset.fetchAssetsInAssetCollection_options_(found.firstObject(), _options(fw, sort=True))


def _error_chain(error) -> list[tuple[str, int]]:
    """(domain, code) of an NSError and up to three underlying errors."""
    chain, seen = [], 0
    while error is not None and seen < 4:
        try:
            chain.append((str(error.domain()), int(error.code())))
            info = error.userInfo()
            error = info.get("NSUnderlyingError") if info is not None else None
        except Exception as exc:  # an unexpected object: what was read so far is enough to classify
            log.debug("could not read an NSError: %r", exc)
            break
        seen += 1
    return chain


class _Write:
    """One writeDataForAssetResource call. PhotoKit answers on its own queue; the export thread waits on `done`.
    When the export stops waiting (cancel, timeout), `abandon` makes a late completion delete what it wrote."""

    def __init__(self, temp: str):
        self.temp = temp
        self.done = threading.Event()
        self.error = None
        self.abandoned = False
        self.last_activity = time.monotonic()
        self._lock = threading.Lock()

    def on_progress(self, _fraction) -> None:  # download progress from iCloud: the attempt is alive
        self.last_activity = time.monotonic()

    def on_complete(self, error) -> None:
        with self._lock:
            self.error = error
            self.done.set()
            abandoned = self.abandoned
        with _INFLIGHT_LOCK:
            _INFLIGHT.discard(self)
        if abandoned:
            _remove(self.temp)

    def abandon(self) -> None:
        with self._lock:
            self.abandoned = True
            finished = self.done.is_set()
        if finished:
            _remove(self.temp)


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        pass
    except OSError as exc:
        log.warning("could not remove %s: %r", os.path.basename(path), exc)


def _write_once(fw: _Frameworks, resource, temp: str, download: bool, cancel: threading.Event) -> list | None:
    """One attempt. None on success, else the error chain ([] for a timeout or a missing file)."""
    write = _Write(temp)
    opts = fw.Photos.PHAssetResourceRequestOptions.alloc().init()
    opts.setNetworkAccessAllowed_(bool(download))
    if download:
        opts.setProgressHandler_(write.on_progress)
    with _INFLIGHT_LOCK:
        _INFLIGHT.add(write)
    manager = fw.Photos.PHAssetResourceManager.defaultManager()
    manager.writeDataForAssetResource_toFile_options_completionHandler_(
        resource, fw.Foundation.NSURL.fileURLWithPath_(temp), opts, write.on_complete)
    while not write.done.wait(0.25):
        if cancel.is_set():
            write.abandon()
            raise Cancelled()
        if time.monotonic() - write.last_activity > WRITE_IDLE_SECONDS:
            log.info("a Photos write gave no sign of life for %.0f s; retrying", WRITE_IDLE_SECONDS)
            write.abandon()
            return []
    if write.error is not None:
        _remove(temp)
        return _error_chain(write.error)
    try:
        if os.path.getsize(temp) > 0:
            return None
    except OSError:
        pass
    _remove(temp)
    return []


def _check_space(dest: str) -> None:
    try:
        free = shutil.disk_usage(dest).free
    except OSError as exc:
        log.warning("free space of the import folder unknown: %r", exc)
        return
    if free < MIN_FREE_BYTES:
        raise PhotosError("disk_full", "Not enough free disk space for the import.")


def _resources(fw: _Frameworks, asset) -> tuple[list, list[Resource]]:
    objs = list(fw.Photos.PHAssetResource.assetResourcesForAsset_(asset) or [])
    infos = [Resource(int(r.type()), str(r.originalFilename() or ""), str(r.uniformTypeIdentifier() or ""))
             for r in objs]
    return objs, infos


def _creation_ts(asset) -> float | None:
    try:
        created = asset.creationDate()
        return float(created.timeIntervalSince1970()) if created is not None else None
    except Exception as exc:
        log.debug("no creationDate: %r", exc)
        return None


def export(collection_id: str, dest: str, progress: Callable[[int, int], None] | None = None,
           cancel: threading.Event | None = None, download: bool = False) -> dict:
    """Write the originals of one album or year into `dest` (an existing import folder made by
    `cloud_import.import_root`; never a photo or sync folder). Returns
    {"total", "written", "skipped", "skipped_cloud_only", "failed", "bytes"}: `skipped` are photos Albumist cannot
    read (RAW only, GIF), `skipped_cloud_only` originals left in iCloud because `download` was False, `failed` photos
    that still failed after the retries.

    Raises ValueError for an id `collections` did not hand out, PhotosError (photos_denied, cloud_source_gone,
    disk_full, photos_unavailable) and Cancelled. On any of these the files this call wrote are removed again and
    nothing else is touched; `dest` itself stays for the caller to remove.
    """
    kind, key = parse_collection_id(collection_id)
    progress = progress or (lambda done, total: None)
    cancel = cancel or threading.Event()
    if not os.path.isdir(dest):
        raise FileNotFoundError(dest)
    fw = _kit()
    _require_access(fw)
    result = {"total": 0, "written": 0, "skipped": 0, "skipped_cloud_only": 0, "failed": 0, "bytes": 0}
    written: list[str] = []
    try:
        with fw.pool():
            assets = _fetch_assets(fw, kind, key)
            total = result["total"] = int(assets.count())
        progress(0, total)
        for i in range(total):
            if cancel.is_set():
                raise Cancelled()
            with fw.pool():
                outcome = _export_one(fw, assets.objectAtIndex_(i), dest, download, cancel)
            if isinstance(outcome, tuple):
                written.append(outcome[0])
                result["written"] += 1
                result["bytes"] += outcome[1]
            else:
                result[outcome] += 1
            progress(i + 1, total)
    except BaseException:
        for path in written:
            _remove(path)
        raise
    finally:
        _sweep_temps(dest)
    return result


def _sweep_temps(dest: str) -> None:
    """Remove this module's own half-written files from `dest` (a write abandoned after a timeout may land late)."""
    try:
        with os.scandir(dest) as entries:
            leftovers = [e.path for e in entries if e.name.startswith(_TEMP_PREFIX) and e.name.endswith(".part")]
    except OSError as exc:
        log.warning("could not tidy the import folder: %r", exc)
        return
    for path in leftovers:
        _remove(path)


def _export_one(fw: _Frameworks, asset, dest: str, download: bool, cancel: threading.Event):
    """(path, bytes) for a written photo, else the result key to count it under."""
    objs, infos = _resources(fw, asset)
    chosen = choose_resource(infos)
    if chosen is None:
        return "skipped"
    name, ext = export_name(infos, chosen), resource_ext(infos[chosen]) or ".jpg"
    for attempt in range(len(RETRY_DELAYS) + 1):
        _check_space(dest)
        temp = os.path.join(dest, f"{_TEMP_PREFIX}{secrets.token_hex(6)}{ext}.part")
        chain = _write_once(fw, objs[chosen], temp, download, cancel)
        if chain is None:
            final = paths.unique_file(os.path.join(dest, name))
            try:
                os.rename(temp, final)
            except OSError as exc:
                log.warning("could not name an exported photo %s: %r", name, exc)
                _remove(temp)
                return "failed"
            created = _creation_ts(asset)
            if created is not None:
                try:
                    os.utime(final, (created, created))
                except OSError as exc:
                    log.warning("could not date %s: %r", os.path.basename(final), exc)
            return final, os.path.getsize(final)
        verdict = classify_error(chain)
        if verdict == "cloud_only":
            return "skipped_cloud_only"
        if verdict == "denied":
            raise PhotosError("photos_denied", "Albumist may no longer read the Photos library.")
        if verdict == "disk_full":
            raise PhotosError("disk_full", "Not enough free disk space for the import.")
        if verdict == "missing" or attempt == len(RETRY_DELAYS):
            log.warning("a Photos item could not be exported: %s", chain[:2])
            return "failed"
        if cancel.wait(RETRY_DELAYS[attempt]):
            raise Cancelled()
    return "failed"  # pragma: no cover - the loop always returns
