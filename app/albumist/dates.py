"""Taken-date extraction: try everything a photo carries, in a fixed order, and record which source won.

Order (spec §3.2), first plausible date wins:
  1. EXIF DateTimeOriginal, DateTimeDigitized, DateTime                 -> "exif"
  2. a Google Takeout sidecar JSON next to the file (photoTakenTime)     -> "sidecar"
  3. a date (and maybe a time) in the file name                         -> "filename"
  4. a year (and maybe a month or day) in a folder name                 -> "folder"
  5. the file's modification time                                       -> "file"

Every function returns naive LOCAL datetimes with whole seconds. Everything except EXIF reading, the sidecar lookup
and the mtime fallback is pure string work, so it is unit-tested with synthetic names.
"""

from __future__ import annotations

import json
import logging
import os
import re
import unicodedata
from datetime import datetime
from functools import lru_cache

log = logging.getLogger("albumist.dates")

MIN_YEAR = 1990
# Takeout cuts a sidecar's name to this many characters before ".json".
TAKEOUT_NAME_LIMIT = 46
SIDECAR_MAX_BYTES = 1_000_000

EXIF_IFD = 0x8769
TAG_DATETIME_ORIGINAL = 0x9003
TAG_DATETIME_DIGITIZED = 0x9004
TAG_DATETIME = 0x0132


def plausible(dt: datetime | None) -> bool:
    """A real photo date: year MIN_YEAR .. next year (cameras with a reset clock say 1970 or 2000-01-01 00:00)."""
    return dt is not None and MIN_YEAR <= dt.year <= datetime.now().year + 1


def _make(y, mo, d, h=0, mi=0, s=0) -> datetime | None:
    try:
        dt = datetime(int(y), int(mo), int(d), int(h), int(mi), int(s))
    except (TypeError, ValueError):
        return None
    return dt if plausible(dt) else None


# ---------------------------------------------------------------- EXIF

_EXIF_RE = re.compile(r"(\d{4})[:\-/.](\d{1,2})[:\-/.](\d{1,2})(?:[ T]+(\d{1,2})[:.](\d{1,2})(?:[:.](\d{1,2}))?)?")


def parse_exif_datetime(value) -> datetime | None:
    """'2024:07:14 10:22:31' (also '-' or '/' separators, subseconds, a trailing zone) -> datetime, else None."""
    if isinstance(value, bytes):
        value = value.decode("ascii", "ignore")
    if not isinstance(value, str):
        return None
    m = _EXIF_RE.search(value.strip().strip("\x00"))
    if not m:
        return None
    y, mo, d, h, mi, s = m.groups()
    return _make(y, mo, d, h or 0, mi or 0, s or 0)


def taken_from_exif(img) -> datetime | None:
    """DateTimeOriginal, then DateTimeDigitized (both in the Exif IFD), then DateTime (IFD0). None if absent/bad."""
    if img is None:
        return None
    try:
        exif = img.getexif()
    except Exception as exc:  # a broken EXIF block must not lose the photo: the other sources still apply
        log.debug("unreadable EXIF: %s", exc)
        return None
    if not exif:
        return None
    try:
        sub = exif.get_ifd(EXIF_IFD)
    except Exception as exc:
        log.debug("unreadable Exif IFD: %s", exc)
        sub = {}
    for value in (sub.get(TAG_DATETIME_ORIGINAL), sub.get(TAG_DATETIME_DIGITIZED),
                  exif.get(TAG_DATETIME_ORIGINAL), exif.get(TAG_DATETIME)):
        dt = parse_exif_datetime(value)
        if dt is not None:
            return dt
    return None


# ---------------------------------------------------------------- Google Takeout sidecar

_COUNTER_RE = re.compile(r"^(.*)\((\d{1,3})\)$")
_EDITED_SUFFIXES = ("-edited", "-bearbeitet", "-modifié", "-modificato", "-editado", "-bewerkt")
_SUPPLEMENTAL = ".supplemental-metadata"


def sidecar_candidates(name: str) -> list[str]:
    """Every sidecar file name Takeout may have written for the photo `name`, most specific first.

    Covers `<name>.json`, `<name>.supplemental-metadata.json` and every truncation of it, the 46-character cut,
    `<stem>.json`, the duplicate counter (`IMG(1).jpg` <-> `IMG.jpg(1).json`) and the "-edited" copies that share
    the original's sidecar.
    """
    stem, ext = os.path.splitext(name)
    bases: list[tuple[str, str]] = [(stem, "")]          # (stem without counter, "(n)" or "")
    m = _COUNTER_RE.match(stem)
    if m:
        bases = [(m.group(1), f"({m.group(2)})"), (stem, "")]
    out: list[str] = []

    def add(n: str) -> None:
        if n not in out:
            out.append(n)

    for base_stem, counter in list(bases):
        stems = [base_stem]
        low = base_stem.lower()
        for suf in _EDITED_SUFFIXES:
            if low.endswith(suf):
                stems.append(base_stem[: -len(suf)])
        for st in stems:
            full = st + ext
            add(f"{full}{counter}.json")
            add(f"{full[:TAKEOUT_NAME_LIMIT]}{counter}.json")
            longest = full + _SUPPLEMENTAL
            for k in range(len(longest), len(full) + 1, -1):  # ".supplemental-metadata" down to ".s"
                add(f"{longest[:k]}{counter}.json")
            add(f"{longest[:TAKEOUT_NAME_LIMIT]}{counter}.json")
            add(f"{st}{counter}.json")
    return out


@lru_cache(maxsize=256)
def _json_names(directory: str, _mtime_ns: int) -> tuple[frozenset[str], dict[str, str]]:
    """The .json file names in a directory (exact set + case-folded map); cached per directory version."""
    names = set()
    try:
        with os.scandir(directory) as it:
            for e in it:
                if e.name.lower().endswith(".json"):
                    names.add(e.name)
    except OSError as exc:
        log.debug("cannot list %s: %s", directory, exc)
    return frozenset(names), {n.casefold(): n for n in names}


def _read_taken_time(path: str) -> datetime | None:
    try:
        if os.path.getsize(path) > SIDECAR_MAX_BYTES:
            return None
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError) as exc:
        log.debug("unreadable sidecar %s: %s", path, exc)
        return None
    if not isinstance(data, dict):
        return None
    taken = data.get("photoTakenTime")
    if not isinstance(taken, dict):
        return None
    try:
        ts = int(str(taken.get("timestamp", "")).strip())
        dt = datetime.fromtimestamp(ts)  # UTC seconds -> local naive time
    except (ValueError, OverflowError, OSError):
        return None
    return dt if plausible(dt) else None


def taken_from_sidecar(path: str) -> datetime | None:
    """photoTakenTime of the Google Takeout sidecar that belongs to the photo at `path`, as local time."""
    directory, name = os.path.split(path)
    try:
        mtime_ns = os.stat(directory or ".").st_mtime_ns
    except OSError:
        return None
    exact, folded = _json_names(directory or ".", mtime_ns)
    if not exact:
        return None
    for cand in sidecar_candidates(name):
        real = cand if cand in exact else folded.get(cand.casefold())
        if real:
            dt = _read_taken_time(os.path.join(directory, real))
            if dt is not None:
                return dt
    return None


# ---------------------------------------------------------------- file name

# Camera-counter names carry no date; never read one as a date even if its digits happen to look like one.
_NO_DATE_NAME = re.compile(r"^_?DSC[FN_]?\d", re.IGNORECASE)

_NAME_DATETIME = [
    # IMG_20241215_184807, VID_..., PXL_20241215_184807123, 20241215_184807, Screenshot_20241215-184807,
    # IMG20241215184807 (no separator)
    re.compile(r"(?<!\d)(\d{4})(\d{2})(\d{2})[_\-. T]?(\d{2})(\d{2})(\d{2})"),
    # Screenshot 2024-12-15 at 18.48.07 [PM], 2024-12-15 18.48.07, signal-2024-12-15-184807,
    # photo_2024-12-15_18-48-07, 2024-12-15T18:48:07
    re.compile(
        r"(?<!\d)(\d{4})[-_.](\d{2})[-_.](\d{2})(?:\s+at\s+|\s*[ _T\-]\s*)(\d{1,2})[.:\-_h]?(\d{2})[.:\-_m]?(\d{2})"
        r"(?!\d)(?:\s*([AaPp])\.?[Mm]\b)?"
    ),
]
# Unix seconds or milliseconds: 1702661287.jpg, FB_IMG_1702661287000.jpg, received_1702661287000.jpeg
_NAME_EPOCH = re.compile(r"^(?:FB_IMG_|received_)?(\d{10})(\d{3})?(?!\d)", re.IGNORECASE)
_NAME_DATE = [
    re.compile(r"(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)"),            # IMG-20241215-WA0001
    re.compile(r"(?<!\d)(\d{4})[-_.](\d{2})[-_.](\d{2})(?!\d)"),  # 2024-12-15 (something)
]


def taken_from_name(name: str) -> tuple[datetime | None, bool]:
    """A date in a file name, as local time. Returns (datetime, has_time); date-only names get 12:00:00."""
    stem = os.path.splitext(os.path.basename(name))[0]
    if not stem or _NO_DATE_NAME.match(stem):
        return None, False
    for rx in _NAME_DATETIME:
        for m in rx.finditer(stem):
            g = m.groups()
            hour = int(g[3])
            if len(g) > 6 and g[6]:  # 12-hour clock with AM/PM (macOS screenshots in some locales)
                if not 1 <= hour <= 12:
                    continue
                hour = hour % 12 + (12 if g[6].lower() == "p" else 0)
            dt = _make(g[0], g[1], g[2], hour, g[4], g[5])
            if dt is not None:
                return dt, True
    m = _NAME_EPOCH.match(stem)
    if m:
        try:
            dt = datetime.fromtimestamp(int(m.group(1)))
        except (OverflowError, OSError, ValueError):
            dt = None
        if plausible(dt):
            return dt, True
    for rx in _NAME_DATE:
        for m in rx.finditer(stem):
            dt = _make(*m.groups(), 12, 0, 0)
            if dt is not None:
                return dt, False
    return None, False


# ---------------------------------------------------------------- folder name

_MONTHS = {
    # Romanian
    "ianuarie": 1, "februarie": 2, "martie": 3, "aprilie": 4, "mai": 5, "iunie": 6, "iulie": 7, "august": 8,
    "septembrie": 9, "octombrie": 10, "noiembrie": 11, "decembrie": 12,
    "ian": 1, "feb": 2, "mar": 3, "apr": 4, "iun": 6, "iul": 7, "aug": 8, "sep": 9, "sept": 9, "oct": 10,
    "noi": 11, "nov": 11, "dec": 12,
    # English
    "january": 1, "february": 2, "march": 3, "april": 4, "may": 5, "june": 6, "july": 7, "september": 9,
    "october": 10, "november": 11, "december": 12, "jan": 1, "jun": 6, "jul": 7,
}
_YEAR = r"(19\d{2}|20\d{2})"
_FOLDER_YMD = re.compile(r"(?<!\d)" + _YEAR + r"\s*[-_.]\s*(\d{1,2})\s*[-_.]\s*(\d{1,2})(?!\d)")
_FOLDER_YM = re.compile(r"(?<!\d)" + _YEAR + r"\s*[-_.]\s*(\d{1,2})(?!\d)")
_FOLDER_MY = re.compile(r"(?<!\d)(\d{1,2})\s*[-_.]\s*" + _YEAR + r"(?!\d)")
_FOLDER_Y = re.compile(r"(?<!\d)" + _YEAR + r"(?!\d)")
_WORD = re.compile(r"[^\W\d_]+")


def _fold(s: str) -> str:
    """Lower case without diacritics, so 'Iulie', 'IULIE' and a decomposed 'î' all compare equal."""
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c)).lower()


def _folder_component(part: str) -> datetime | None:
    years = [int(y) for y in _FOLDER_Y.findall(part)]
    if not years:
        return None
    m = _FOLDER_YMD.search(part)
    if m and (dt := _make(m.group(1), m.group(2), m.group(3), 12)) is not None:
        return dt
    m = _FOLDER_YM.search(part)
    if m and 1 <= int(m.group(2)) <= 12:
        return _make(m.group(1), m.group(2), 15, 12)
    m = _FOLDER_MY.search(part)
    if m and 1 <= int(m.group(1)) <= 12:
        return _make(m.group(2), m.group(1), 15, 12)
    for word in _WORD.findall(_fold(part)):
        month = _MONTHS.get(word)
        if month:
            return _make(years[0], month, 15, 12)
    return _make(years[0], 7, 1, 12)


def taken_from_folder(rel_folder: str) -> datetime | None:
    """A placeholder date from the deepest folder name that has a year: YYYY-MM-15 12:00 with a month,
    YYYY-07-01 12:00 with a year only (and the day itself when the folder names a full date)."""
    if not rel_folder:
        return None
    for part in reversed(re.split(r"[\\/]+", rel_folder)):
        if part:
            dt = _folder_component(part)
            if dt is not None:
                return dt
    return None


# ---------------------------------------------------------------- all together

def taken_from_mtime(path: str) -> datetime | None:
    try:
        dt = datetime.fromtimestamp(os.stat(path).st_mtime)
    except (OSError, OverflowError, ValueError):
        return None
    return dt.replace(microsecond=0) if plausible(dt) else None


def resolve(path: str, rel: str, img=None) -> tuple[datetime | None, str | None]:
    """The photo's taken date and the source that gave it ("exif", "sidecar", "filename", "folder", "file"),
    or (None, None). `img` is the already opened PIL image (or None to skip EXIF)."""
    dt = taken_from_exif(img)
    if dt is not None:
        return dt, "exif"
    dt = taken_from_sidecar(path)
    if dt is not None:
        return dt, "sidecar"
    rel = (rel or "").replace("\\", "/")
    folder, _, name = rel.rpartition("/")
    dt, _has_time = taken_from_name(name or os.path.basename(path))
    if dt is not None:
        return dt, "filename"
    dt = taken_from_folder(folder)
    if dt is not None:
        return dt, "folder"
    dt = taken_from_mtime(path)
    if dt is not None:
        return dt, "file"
    return None, None


def iso(dt: datetime | None) -> str | None:
    """The index's 'taken' string: local naive ISO with seconds."""
    return dt.replace(microsecond=0).isoformat(timespec="seconds") if dt is not None else None
