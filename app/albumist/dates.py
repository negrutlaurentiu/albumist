"""Taken-date extraction: try everything a photo carries, in a fixed order, and record which source won.

Order (spec §3.2), first plausible date wins:
  1. EXIF DateTimeOriginal, DateTimeDigitized, DateTime                 -> "exif"
  2. a Google Takeout sidecar JSON next to the file (photoTakenTime)     -> "sidecar"
  3. a date (and maybe a time) in the file name                         -> "filename"
  4. a year (and maybe a month, day, season or holiday) in a folder name -> "folder"
  5. the file's modification time                                       -> "file"

Every function returns naive LOCAL datetimes with whole seconds. Everything except EXIF reading, the sidecar lookup
and the mtime fallback is pure string work, so it is unit-tested with synthetic names.

A folder name gives a hint (`folder_hint`, SPEC §12.4): a day, a range of days, a month, a season, a year or a few
years, read from the deepest folder (the picked folder's own name included) that names a year. An undated photo
takes the hint's placeholder; a photo with a camera date never does (the album's date fixes, datefix.py, decide).
"""

from __future__ import annotations

import calendar
import json
import logging
import os
import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from functools import lru_cache
from typing import Callable

log = logging.getLogger("albumist.dates")

MIN_YEAR = 1990
# Takeout cuts a sidecar's name to this many characters before ".json".
TAKEOUT_NAME_LIMIT = 46
SIDECAR_MAX_BYTES = 1_000_000

EXIF_IFD = 0x8769
GPS_IFD = 0x8825
TAG_DATETIME_ORIGINAL = 0x9003
TAG_DATETIME_DIGITIZED = 0x9004
TAG_OFFSET_TIME_ORIGINAL = 0x9011
TAG_DATETIME = 0x0132
TAG_MAKE = 0x010F
TAG_MODEL = 0x0110
# The camera clock's own value is kept even when it is not a plausible photo date (a reset clock says 1980 or
# 2000-01-01): it is the base every clock shift is computed from. Outside these years it is garbage, not a clock.
RAW_MIN_YEAR, RAW_MAX_YEAR = 1900, 2100
CAMERA_MAX = 60
# Makers whose cameras are phones (folded Make, or its first word). A phone sets its clock from the network, so its
# dates are the reference a folder's other cameras are compared with.
PHONE_MAKES = frozenset({"apple", "samsung", "xiaomi", "huawei", "google", "oneplus", "oppo", "motorola", "honor",
                         "realme", "nokia", "lge", "htc", "sony ericsson", "zte", "vivo"})
# Compact cameras some of those makers sold (Samsung Digimax/WB/ES/PL..., Nokia/HTC never did): not phones.
_CAMERA_MODEL_RE = re.compile(r"\b(?:digimax|kenox|vluu|nx\s?\d*|wb\s?\d+\w*|es\d+|pl\d+|st\d+|nv\d+|hz\d+|ex\d+|"
                              r"camera|cyber-?shot|dsc-\w+|coolpix|powershot|finepix|lumix)\b")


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


def _parse_exif_raw(value) -> datetime | None:
    """Like parse_exif_datetime, but any real calendar date of RAW_MIN_YEAR..RAW_MAX_YEAR (a reset clock's 1980)."""
    if isinstance(value, bytes):
        value = value.decode("ascii", "ignore")
    if not isinstance(value, str):
        return None
    m = _EXIF_RE.search(value.strip().strip("\x00"))
    if not m:
        return None
    try:
        dt = datetime(*(int(g or 0) for g in m.groups()))
    except (TypeError, ValueError):
        return None
    return dt if RAW_MIN_YEAR <= dt.year <= RAW_MAX_YEAR else None


def _exif_blocks(img):
    """(IFD0, Exif IFD) of an opened image, or (None, {}) when it has none or they cannot be read."""
    if img is None:
        return None, {}
    try:
        exif = img.getexif()
    except Exception as exc:  # a broken EXIF block must not lose the photo: the other sources still apply
        log.debug("unreadable EXIF: %s", exc)
        return None, {}
    if not exif:
        return None, {}
    try:
        sub = exif.get_ifd(EXIF_IFD)
    except Exception as exc:
        log.debug("unreadable Exif IFD: %s", exc)
        sub = {}
    return exif, sub


def _exif_dates(exif, sub) -> tuple:
    return (sub.get(TAG_DATETIME_ORIGINAL), sub.get(TAG_DATETIME_DIGITIZED),
            exif.get(TAG_DATETIME_ORIGINAL), exif.get(TAG_DATETIME))


def taken_from_exif(img) -> datetime | None:
    """DateTimeOriginal, then DateTimeDigitized (both in the Exif IFD), then DateTime (IFD0). None if absent/bad."""
    exif, sub = _exif_blocks(img)
    if not exif:
        return None
    for value in _exif_dates(exif, sub):
        dt = parse_exif_datetime(value)
        if dt is not None:
            return dt
    return None


_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _exif_text(value) -> str:
    if isinstance(value, bytes):
        value = value.decode("utf-8", "replace")
    if not isinstance(value, str):
        return ""
    return re.sub(r"\s+", " ", _CONTROL_RE.sub(" ", value)).strip()


def camera_parts(make, model) -> tuple[str, str]:
    """(camera name, the maker part it starts with). The name is Make + Model, max CAMERA_MAX chars: 'FUJIFILM' +
    'FinePix S2980' -> 'FUJIFILM FinePix S2980' (maker 'FUJIFILM'). The Make is dropped when the Model already starts
    with it, or with one of its words: 'Canon' + 'Canon PowerShot A480' -> 'Canon PowerShot A480' (maker 'Canon'),
    'NIKON CORPORATION' + 'NIKON D3200' -> 'NIKON D3200' (maker 'NIKON'). ("", "") when neither is there; the maker is
    "" when there is no Model (the name is then the Make alone)."""
    make, model = _exif_text(make), _exif_text(model)
    if not model:
        return make[:CAMERA_MAX].strip(), ""
    if not make:
        return model[:CAMERA_MAX].strip(), ""
    folded_model = _fold(model)
    if folded_model == _fold(make) or folded_model.startswith(_fold(make) + " "):
        n = len(make.split())
        return model[:CAMERA_MAX].strip(), " ".join(model.split()[:n])
    for w in (w for w in _fold(make).split() if len(w) > 2):
        if folded_model == w or folded_model.startswith(w + " "):
            return model[:CAMERA_MAX].strip(), model.split()[0]
    name = f"{make} {model}"[:CAMERA_MAX].strip()
    return name, make if name.startswith(make + " ") else ""


def camera_name(make, model) -> str:
    """The camera name of camera_parts."""
    return camera_parts(make, model)[0]


def exif_info(img) -> dict:
    """What a date fix needs from the photo's EXIF: {"raw": the camera clock's date (DateTimeOriginal -> Digitized ->
    DateTime, kept even when implausible, None when absent), "camera" and "make": camera_parts (the name, and the
    maker words it starts with), "phone": a phone took it (a GPS
    block with any tag, an OffsetTimeOriginal, or a phone maker's Make with a Model that is not a compact camera)}."""
    out = {"raw": None, "camera": "", "make": "", "phone": False}
    exif, sub = _exif_blocks(img)
    if not exif:
        return out
    for value in _exif_dates(exif, sub):
        raw = _parse_exif_raw(value)
        if raw is not None:
            out["raw"] = raw
            break
    make, model = exif.get(TAG_MAKE), exif.get(TAG_MODEL)
    out["camera"], out["make"] = camera_parts(make, model)
    try:
        gps = exif.get_ifd(GPS_IFD)
    except Exception as exc:
        log.debug("unreadable GPS IFD: %s", exc)
        gps = {}
    folded_make = _fold(_exif_text(make))
    phone_make = folded_make in PHONE_MAKES or (folded_make.split() or [""])[0] in PHONE_MAKES
    out["phone"] = bool(gps) or bool(_exif_text(sub.get(TAG_OFFSET_TIME_ORIGINAL))) or (
        phone_make and not _CAMERA_MODEL_RE.search(_fold(_exif_text(model))))
    return out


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
    "ian": 1, "feb": 2, "febr": 2, "mar": 3, "mart": 3, "apr": 4, "iun": 6, "iul": 7, "aug": 8, "sep": 9,
    "sept": 9, "oct": 10, "noi": 11, "nov": 11, "dec": 12,
    # English
    "january": 1, "february": 2, "march": 3, "april": 4, "may": 5, "june": 6, "july": 7, "september": 9,
    "october": 10, "november": 11, "december": 12, "jan": 1, "jun": 6, "jul": 7,
}
# Words that are also ordinary words ("Mai multe poze", "Noi la mare"): a month only next to a year or a day number.
_GUARDED_MONTHS = frozenset({"mai", "may", "mar", "march", "noi"})
# ...and never before one of these: "2018 mai multe poze" (more photos), "2015 Noi la mare" (us at the seaside).
_NOT_A_MONTH_BEFORE = frozenset({
    "multe", "mult", "multi", "multa", "bune", "bun", "buna", "buni", "frumoase", "frumos", "vechi", "noi", "mari",
    "mici", "putin", "putine", "recente", "tarziu", "devreme", "departe", "aproape",          # "mai ..."
    "la", "in", "pe", "cu", "si", "din", "de", "doi", "trei", "patru", "toti", "acasa", "impreuna",  # "noi ..."
})
_AGE_WORDS = frozenset({"an", "ani", "luni"})  # "Matei 1 an": a number before these is an age, never a day
_SEASONS = {"primavara": "spring", "spring": "spring", "vara": "summer", "summer": "summer", "toamna": "autumn",
            "autumn": "autumn", "fall": "autumn", "iarna": "winter", "winter": "winter"}
# (folded words, holiday). Phrases are matched as consecutive words.
_HOLIDAY_WORDS = [
    (("craciun",), "christmas"), (("christmas",), "christmas"), (("xmas",), "christmas"),
    (("revelion",), "new_year"), (("anul", "nou"), "new_year"), (("new", "year"), "new_year"),
    (("new", "years"), "new_year"), (("nye",), "new_year"),
    (("paste",), "easter"), (("pasti",), "easter"), (("pastele",), "easter"), (("easter",), "easter"),
    (("inviere",), "easter"), (("florii",), "palm_sunday"), (("rusalii",), "pentecost"),
    (("1", "mai"), "may_day"), (("1", "iunie"), "children"), (("ziua", "copilului"), "children"),
    (("1", "decembrie"), "national"), (("ziua", "nationala"), "national"),
    (("8", "martie"), "women"), (("ziua", "femeii"), "women"), (("martisor",), "martisor"), (("1", "martie"), "martisor"),
    (("sf", "nicolae"), "nicholas"), (("sfantul", "nicolae"), "nicholas"), (("mos", "nicolae"), "nicholas"),
    (("boboteaza",), "epiphany"), (("sf", "maria"), "assumption"), (("sfanta", "maria"), "assumption"),
    (("halloween",), "halloween"), (("valentine",), "valentine"), (("valentines",), "valentine"),
    (("dragobete",), "dragobete"),
]
_FIXED_HOLIDAYS = {"christmas": ((12, 24), (12, 26)), "may_day": ((5, 1), (5, 1)), "children": ((6, 1), (6, 1)),
                   "national": ((12, 1), (12, 1)), "women": ((3, 8), (3, 8)), "martisor": ((3, 1), (3, 1)),
                   "nicholas": ((12, 6), (12, 6)), "epiphany": ((1, 6), (1, 6)), "assumption": ((8, 15), (8, 15)),
                   "halloween": ((10, 31), (10, 31)), "valentine": ((2, 14), (2, 14)),
                   "dragobete": ((2, 24), (2, 24))}
_EASTER_OFFSETS = {"easter": (-1, 1), "palm_sunday": (-7, -7), "pentecost": (49, 50)}
HINT_PRECISIONS = ("day", "days", "month", "season", "year", "years")
_PREC_RANK = {p: i for i, p in enumerate(HINT_PRECISIONS)}
LABEL_MAX = 60

_SEP = r"\s*[-._/]\s*"
_P_YMD = re.compile(rf"(?<!\d)(\d{{4}}){_SEP}(\d{{1,2}}){_SEP}(\d{{1,2}})(?!\d)")
_P_DMY = re.compile(rf"(?<!\d)(\d{{1,2}}){_SEP}(\d{{1,2}}){_SEP}(\d{{4}})(?!\d)")
_P_8 = re.compile(r"(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)")
_P_YEARS = re.compile(rf"(?<!\d)(\d{{4}}){_SEP}(\d{{4}}|\d{{2}})(?!\d)")
_P_YM = re.compile(rf"(?<!\d)(\d{{4}}){_SEP}(\d{{1,2}})(?!\d)")
_P_MY = re.compile(rf"(?<!\d)(\d{{1,2}}){_SEP}(\d{{4}})(?!\d)")
_P_6 = re.compile(r"(?<!\d)(\d{4})(\d{2})(?!\d)")
_P_Y = re.compile(r"(?<!\d)(\d{4})(?!\d)")
_MODEL_TAIL_RE = re.compile(r"[a-z](?![a-z])")  # one letter glued to the digits: a model number ("2000D")
_TOKEN_RE = re.compile(r"\d+|[^\W\d_]+")
_LABEL_TRIM = " \t-_.,/;:+&()[]{}'\"–—"


def _fold(s: str) -> str:
    """Lower case without diacritics, so 'Iulie', 'IULIE' and a decomposed 'î' all compare equal."""
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c)).lower()


def _fold_mapped(s: str) -> tuple[str, list[int]]:
    """_fold(s) plus, for every folded character, the index of the original character it came from (so a span found
    in the folded text can be cut out of the original spelling)."""
    out, where = [], []
    for i, ch in enumerate(s):
        for c in _fold(ch):
            out.append(c)
            where.append(i)
    return "".join(out), where


@dataclass(frozen=True)
class FolderHint:
    """What a folder name says about when its photos were taken: start..end inclusive, at `precision` (one of
    HINT_PRECISIONS). `label` is the name's other words ("Neptun"), `source_part` the folder name that gave the year."""
    start: date
    end: date
    precision: str
    label: str
    source_part: str


def orthodox_easter(y: int) -> date:
    """Orthodox Easter Sunday (Gregorian date): Meeus' Julian algorithm + 13 days, valid 1900..2099."""
    a, b, c = y % 4, y % 7, y % 19
    d = (19 * c + 15) % 30
    e = (2 * a + 4 * b - d + 34) % 7
    month, day = divmod(d + e + 114, 31)
    return date(y, month, day + 1) + timedelta(days=13)


def _last_day(y: int, m: int) -> date:
    return date(y, m, calendar.monthrange(y, m)[1])


def _real(y: int, m: int, d: int) -> date | None:
    try:
        return date(y, m, d)
    except ValueError:
        return None


def _season_range(name: str, y: int) -> tuple[date, date]:
    if name == "spring":
        return date(y, 3, 1), date(y, 5, 31)
    if name == "summer":
        return date(y, 6, 1), date(y, 8, 31)
    if name == "autumn":
        return date(y, 9, 1), date(y, 11, 30)
    return date(y, 12, 1), _last_day(y + 1, 2)


def _holiday_range(name: str, y: int, new_year_before: bool = False) -> tuple[date, date]:
    if name == "new_year":
        return (date(y - 1, 12, 31), date(y, 1, 1)) if new_year_before else (date(y, 12, 31), date(y + 1, 1, 1))
    if name in _EASTER_OFFSETS:
        easter = orthodox_easter(y)
        lo, hi = _EASTER_OFFSETS[name]
        return easter + timedelta(days=lo), easter + timedelta(days=hi)
    (m1, d1), (m2, d2) = _FIXED_HOLIDAYS[name]
    return date(y, m1, d1), date(y, m2, d2)


# A refinement of a year: called with the year, it returns (start, end, precision) or None when it does not exist in
# that year (31 June). A folder without a year hands its refinement up to the nearest parent that has one.
Refine = Callable[[int], "tuple[date, date, str] | None"]


@dataclass
class _Component:
    years: tuple[int, int] | None   # (first, last); one year: first == last
    result: tuple[date, date, str] | None  # what the component says on its own (needs years)
    refine: Refine | None           # what it adds to a year (its own or a parent's)
    label: str


def _overlaps(a: tuple[date, date], b: tuple[date, date]) -> bool:
    return a[0] <= b[1] and b[0] <= a[1]


def _component(part: str, today: date) -> _Component:
    """Everything one folder name says (SPEC §12.4 steps 1-5, 7)."""
    folded, where = _fold_mapped(part)
    used: list[tuple[int, int]] = []  # folded spans consumed by a date (cut from the label)

    def year_ok(y: int) -> bool:
        return MIN_YEAR <= y <= today.year + 1

    # -- 2. numeric dates, first match wins
    numeric = None  # ("day", date) | ("month", y, m) | ("years", y1, y2) | ("year", y), with its span
    for kind, rx in (("ymd", _P_YMD), ("dmy", _P_DMY), ("ymd8", _P_8), ("years", _P_YEARS), ("ym", _P_YM),
                     ("my", _P_MY), ("ym6", _P_6), ("y", _P_Y)):
        for m in rx.finditer(folded):
            g = [int(x) for x in m.groups()]
            found = None
            if kind in ("ymd", "ymd8"):
                d = _real(g[0], g[1], g[2])
                found = ("day", d) if d and year_ok(g[0]) else None
            elif kind == "dmy":
                d = _real(g[2], g[1], g[0])
                found = ("day", d) if d and year_ok(g[2]) else None
            elif kind == "years":
                second = g[1] if len(m.group(2)) == 4 else (g[0] // 100) * 100 + g[1]
                if len(m.group(2)) == 2 and g[1] <= 12:
                    second = 0  # "2018-12" is a month, not two years
                if year_ok(g[0]) and year_ok(second) and 1 <= second - g[0] <= 3:
                    found = ("years", g[0], second)
                elif year_ok(g[0]) and year_ok(second) and second - g[0] > 3:
                    found = ("archive",)  # "Poze 2010-2020" holds many years: it is not a hint for 2010
            elif kind in ("ym", "ym6"):
                found = ("month", g[0], g[1]) if year_ok(g[0]) and 1 <= g[1] <= 12 else None
            elif kind == "my":
                found = ("month", g[1], g[0]) if year_ok(g[1]) and 1 <= g[0] <= 12 else None
            elif not _MODEL_TAIL_RE.match(folded, m.end()):  # "Canon 2000D" names a camera, not the year 2000
                found = ("year", g[0]) if year_ok(g[0]) else None
            if found:
                numeric = found
                used.append(m.span())
                break
        if numeric:
            break
    if numeric == ("archive",):
        numeric = None

    # -- words and numbers outside the numeric date, in order
    tokens = [(m.group(), m.start(), m.end()) for m in _TOKEN_RE.finditer(folded)]

    def inside(span):
        return any(s <= span[0] and span[1] <= e for s, e in used)

    def gap(a, b) -> str:  # the text between two tokens
        return folded[tokens[a][2]:tokens[b][1]]

    def is_year_token(k: int) -> bool:
        t = tokens[k][0]
        return len(t) == 4 and t.isdigit() and year_ok(int(t))

    def day_number(k: int) -> int | None:
        """tokens[k] as a day of the month (1..31), unless an age word follows it ("1 an")."""
        t = tokens[k][0]
        if not t.isdigit() or len(t) > 2 or not 1 <= int(t) <= 31:
            return None
        if k + 1 < len(tokens) and tokens[k + 1][0] in _AGE_WORDS:
            return None
        return int(t)

    words = {}  # what the words say: "month": (m, span list) / "day": (m, d) / "days": ((m1, d1), (m2, d2))
    for k, (tok, s, e) in enumerate(tokens):
        month = _MONTHS.get(tok)
        if not month or inside((s, e)):
            continue
        prev_day = day_number(k - 1) if k > 0 and re.fullmatch(r"[\s\-./,]*", gap(k - 1, k)) else None
        next_day = day_number(k + 1) if k + 1 < len(tokens) and re.fullmatch(r"[\s\-./,]*", gap(k, k + 1)) else None
        if tok in _GUARDED_MONTHS:
            near_year = (k > 0 and is_year_token(k - 1)) or (k + 1 < len(tokens) and is_year_token(k + 1))
            if not (near_year or prev_day or next_day):
                continue
            if k + 1 < len(tokens) and tokens[k + 1][0] in _NOT_A_MONTH_BEFORE:
                continue
        spans = [(s, e)]
        if prev_day:
            first = None
            if k > 1 and re.fullmatch(r"\s*[-–]\s*", gap(k - 2, k - 1)):
                first = day_number(k - 2)
            if first and first < prev_day:  # "12-18 iulie"
                words = {"days": ((month, first), (month, prev_day))}
                spans += [(tokens[k - 2][1], tokens[k - 1][2])]
            else:  # "24 mai", "24-mai"
                words = {"day": (month, prev_day)}
                spans.append(tokens[k - 1][1:])
        elif next_day and k + 2 < len(tokens) and is_year_token(k + 2) \
                and re.fullmatch(r"\s*,?\s*", gap(k + 1, k + 2)):  # "May 24, 2019"
            words = {"day": (month, next_day)}
            spans.append(tokens[k + 1][1:])
        elif k + 1 < len(tokens) and _MONTHS.get(tokens[k + 1][0]) and re.fullmatch(r"\s*[-–/]\s*", gap(k, k + 1)):
            words = {"days": ((month, 1), (_MONTHS[tokens[k + 1][0]], 0))}  # "iulie-august": 0 = last day
            spans.append(tokens[k + 1][1:])
        else:
            words = {"month": month}
        used.extend(spans)
        break

    season = None
    for tok, s, e in tokens:
        if tok in _SEASONS and not inside((s, e)):
            season = _SEASONS[tok]
            used.append((s, e))
            break

    holidays: list[str] = []
    new_year_before = False
    folded_tokens = [t[0] for t in tokens]
    k = 0
    while k < len(tokens):
        for words_, name in _HOLIDAY_WORDS:
            n = len(words_)
            if tuple(folded_tokens[k:k + n]) == words_:
                if name not in holidays:
                    holidays.append(name)
                span = (tokens[k][1], tokens[k + n - 1][2])
                used.append(span)
                if name == "new_year" and k + n < len(tokens) and is_year_token(k + n) \
                        and numeric and numeric[0] == "year" and re.fullmatch(r"[\s\-_.,]*", gap(k + n - 1, k + n)):
                    new_year_before = True  # "Revelion 2019": the night that ended 2018
                k += n - 1
                break
        k += 1
    if "christmas" in holidays:
        new_year_before = False  # "Craciun Revelion 2018": both in the same winter, from Christmas on
    explicit_month = None
    if numeric and numeric[0] == "month":
        explicit_month = numeric[2]
    elif "month" in words:
        explicit_month = words["month"]
    if explicit_month is not None and explicit_month not in (4, 5):
        holidays = [h for h in holidays if h not in ("easter", "palm_sunday")]

    def refine(y: int):
        """What the words add to year y (the component's own or a parent's), or None."""
        if "day" in words:
            d = _real(y, *words["day"])
            if d:
                return d, d, "day"
        if "days" in words:
            (m1, d1), (m2, d2) = words["days"]
            y2 = y + 1 if m2 < m1 else y
            start = _real(y, m1, d1)
            end = _last_day(y2, m2) if d2 == 0 else _real(y2, m2, d2)
            if start and end:
                return start, end, "days"
        if holidays:
            month_range = None
            if explicit_month is not None:
                month_range = (date(y, explicit_month, 1), _last_day(y, explicit_month))
            ranges = []
            for h in holidays:
                try:
                    r = _holiday_range(h, y, new_year_before)
                except ValueError:  # Easter outside 1900..2099
                    continue
                if month_range is None or _overlaps(r, month_range) or h in ("easter", "palm_sunday"):
                    ranges.append(r)
            if ranges:
                start, end = min(r[0] for r in ranges), max(r[1] for r in ranges)
                return start, end, "day" if start == end else "days"
        if explicit_month is not None:
            return date(y, explicit_month, 1), _last_day(y, explicit_month), "month"
        if season:
            start, end = _season_range(season, y)
            return start, end, "season"
        return None

    has_words = bool(words or season or holidays)
    years = result = None
    if numeric:
        if numeric[0] == "day":
            d = numeric[1]
            years, result = (d.year, d.year), (d, d, "day")
        elif numeric[0] == "month":
            y, mo = numeric[1], numeric[2]
            years = (y, y)
            result = refine(y) or (date(y, mo, 1), _last_day(y, mo), "month")
        elif numeric[0] == "years":
            years = (numeric[1], numeric[2])
            own = refine(numeric[1]) if (holidays or season == "winter") else None
            result = own or (date(numeric[1], 1, 1), date(numeric[2], 12, 31), "years")
        else:
            y = numeric[1]
            years = (y, y)
            result = refine(y) or (date(y, 1, 1), date(y, 12, 31), "year")

    # -- 7. the label: the name without the date parts, in its own spelling
    cut = set()
    for s, e in used:
        cut.update(where[s:e])
    label = "".join(ch for i, ch in enumerate(part) if i not in cut).replace("_", " ")
    label = re.sub(r"\s+", " ", label).strip(_LABEL_TRIM)
    label = re.sub(r"\s*[-–]\s*[-–](?:\s*[-–])*\s*", " - ", label)  # "a - - b" left by a cut date
    return _Component(years, result, refine if has_words else None, label[:LABEL_MAX].strip())


def folder_hint(parts: list[str], today: date | None = None) -> FolderHint | None:
    """The hint of a folder path, `parts` outermost first (the picked folder's own name, then each subfolder).

    The deepest folder that names a year decides; a deeper folder without a year hands its month, day, season or
    holiday up to it ("2015/Iulie/Neptun" -> July 2015). No year anywhere -> None (SPEC §12.4)."""
    today = today or date.today()
    carry: Refine | None = None
    carry_label = ""
    for part in reversed([p for p in parts if isinstance(p, str) and p.strip()]):
        comp = _component(part, today)
        if comp.years is None:
            if carry is None and comp.refine is not None:
                carry = comp.refine
            carry_label = carry_label or comp.label
            continue
        result = comp.result
        if carry is not None:
            deeper = carry(comp.years[0])
            if deeper and (result is None or _PREC_RANK[deeper[2]] <= _PREC_RANK[result[2]]):
                result = deeper
        if result is None:
            return None
        start, end, precision = result
        return FolderHint(start, end, precision, comp.label or carry_label, part.strip()[:200])
    return None


def folder_placeholder(hint: FolderHint) -> tuple[datetime, str]:
    """(taken, date_prec) an undated photo gets from a hint: a day at noon; the 15th for a month; the middle day of a
    range of days (precision month) or of a season (precision year; a winter: 16 December of the year it starts
    in); 1 July for one or more years."""
    p = hint.precision
    if p == "day":
        return datetime.combine(hint.start, datetime.min.time()).replace(hour=12), "day"
    if p in ("days", "season"):
        n = (hint.end - hint.start).days + 1
        mid = hint.start + timedelta(days=n // 2)
        if p == "season" and mid.year != hint.start.year:
            # winter runs into the next year, and a season prints only its year: "Iarna 2018" must not read "2019"
            mid = date(hint.start.year, 12, 16)
        return datetime(mid.year, mid.month, mid.day, 12), "month" if p == "days" else "year"
    if p == "month":
        return datetime(hint.start.year, hint.start.month, 15, 12), "month"
    return datetime(hint.start.year, 7, 1, 12), "year"


def folder_parts(rel_folder: str, root_name: str = "") -> list[str]:
    """[the picked folder's name] + the components of a photo's folder inside it: folder_hint's `parts`."""
    parts = [root_name] if root_name else []
    return parts + [p for p in re.split(r"[\\/]+", rel_folder or "") if p]


def taken_from_folder(rel_folder: str, root_name: str = "") -> datetime | None:
    """The placeholder date of folder_hint (see folder_placeholder), or None when no folder name has a year."""
    hint = folder_hint(folder_parts(rel_folder, root_name))
    return folder_placeholder(hint)[0] if hint else None


# ---------------------------------------------------------------- all together

def taken_from_mtime(path: str) -> datetime | None:
    try:
        dt = datetime.fromtimestamp(os.stat(path).st_mtime)
    except (OSError, OverflowError, ValueError):
        return None
    return dt.replace(microsecond=0) if plausible(dt) else None


def resolve_full(path: str, rel: str, img=None, root_name: str = "") -> tuple[datetime | None, str | None, str | None]:
    """resolve() plus the precision of the date: "day" for every source but a folder name, whose placeholder says
    "month" or "year" when that is all the name knows (folder_placeholder); None when there is no date."""
    dt = taken_from_exif(img)
    if dt is not None:
        return dt, "exif", "day"
    dt = taken_from_sidecar(path)
    if dt is not None:
        return dt, "sidecar", "day"
    rel = (rel or "").replace("\\", "/")
    folder, _, name = rel.rpartition("/")
    dt, _has_time = taken_from_name(name or os.path.basename(path))
    if dt is not None:
        return dt, "filename", "day"
    hint = folder_hint(folder_parts(folder, root_name))
    if hint is not None:
        dt, prec = folder_placeholder(hint)
        return dt, "folder", prec
    dt = taken_from_mtime(path)
    if dt is not None:
        return dt, "file", "day"
    return None, None, None


def resolve(path: str, rel: str, img=None, root_name: str = "") -> tuple[datetime | None, str | None]:
    """The photo's taken date and the source that gave it ("exif", "sidecar", "filename", "folder", "file"),
    or (None, None). `img` is the already opened PIL image (or None to skip EXIF); `root_name` is the display name of
    the photo folder the user picked, read as the outermost folder name."""
    dt, source, _prec = resolve_full(path, rel, img, root_name)
    return dt, source


def iso(dt: datetime | None) -> str | None:
    """The index's 'taken' string: local naive ISO with seconds."""
    return dt.replace(microsecond=0).isoformat(timespec="seconds") if dt is not None else None
