"""Date fixes (SPEC §12): find the folders whose photos carry a wrong or no date, propose a fix, and apply the
album's corrections as an overlay on the raw index. Pure functions on plain dicts, no I/O.

Vocabulary: the RAW date is what the scan found (index.json, never changed); the EFFECTIVE date is the raw date after
the album's `date_fixes`; a GROUP is the photos of one camera in one folder; a RULE corrects a folder or a group, an
OVERRIDE one photo. Nothing here writes a photo: every correction lives in the album's project.json.

    date_fixes = {"rules": [rule, ...], "photos": {photo id: {"taken": iso, "prec": p, "how": "set"|"shift"}}}
    rule = {"lib", "folder", "camera": None | group key, "kind": "shift", "seconds": int, "anchor": {...} | None}
         | {..., "kind": "set", "date": "YYYY[-MM[-DD]]", "only": "all" | "undated"}
         | {..., "kind": "keep"}

A shift is stored as one number of seconds from the camera's own clock (`taken_raw`), so applying it again replaces
it instead of adding to it.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import statistics
from datetime import date, datetime, time, timedelta

from . import dates
from .layout import _natkey, sort_ids

MAX_RULES = 400
MAX_OVERRIDES = 20000
MAX_ITEMS = 200
MAX_SHIFT_SECONDS = 60 * 366 * 86400
RANK_CAP = 43199  # a set rule spreads its photos over the seconds after noon, never past the end of that day
LIKELY_MIN = 5    # clock photos a group needs before a signal is more than "possible"
TRUSTED_MIN = 5   # trusted photos a folder needs before they are a reference (outlier)
FAR = timedelta(days=31)
RESET_MAX_SPAN = timedelta(days=60)
PARTY_MIN_SPAN = timedelta(hours=18)
BACKWARDS_DROP = timedelta(hours=24)
FUTURE_SLACK = timedelta(days=1)
MTIME_SLACK = timedelta(days=2)
YEAR_SLIP_MAX = 3  # a clock set to the wrong year is a few years off; further away the day and month mean nothing
DAY = 86400
KINDS = ("shift", "set", "keep")
ONLY = ("all", "undated")
PRECS = ("day", "month", "year")
TRUSTED_SOURCES = ("sidecar", "filename")
UNDATED_SOURCES = ("file", None)
SRC_SET, SRC_RULE, SRC_SHIFT = "user", "user_folder", "user_shift"
USER_SOURCES = (SRC_SET, SRC_RULE, SRC_SHIFT)
SIGNALS = ("impossible", "reset", "year", "month", "outlier", "backwards")
STATUS_SORT = ("wrong", "undated", "check", "approx", "fixed", "ok")
FOLDER_MAX = 1000
CAMERA_KEY_MAX = 80
SAMPLE = 3

_PHOTO_ID_RE = re.compile(r"^p[0-9a-f]{11}$")
_FOLDER_KEY_RE = re.compile(r"^(?:|f[0-9a-f]{7,40})$")
_DATE_RE = re.compile(r"^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$")
_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_PREFIX_RE = re.compile(r"^[^\W\d]+")  # letters and underscores
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_EPOCH = datetime(1970, 1, 1)


class DateFixError(ValueError):
    """A date action the album refuses. `key` is the API error key (SPEC §12.6), `status` its HTTP status."""

    def __init__(self, key: str, detail: str, status: int = 400):
        super().__init__(detail)
        self.key, self.detail, self.status = key, detail, status


# ---------------------------------------------------------------- small helpers

def _dt(value) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None


def _iso(dt: datetime) -> str:
    return dt.replace(microsecond=0).isoformat(timespec="seconds")


def _lib(photo: dict) -> str:
    key = photo.get("lib")
    return key if isinstance(key, str) else ""


def _folder(photo: dict) -> str:
    folder = photo.get("folder")
    return folder if isinstance(folder, str) else ""


def _span(values) -> dict | None:
    values = [v for v in values if v is not None]
    if not values:
        return None
    return {"first": _iso(min(values)), "last": _iso(max(values))}


def _share(count: int, n: int, num: int, den: int) -> bool:
    """count/n >= num/den, in whole numbers (79 % is not 80 %)."""
    return n > 0 and count * den >= num * n


def _seconds(dt: datetime) -> float:
    return (dt - _EPOCH).total_seconds()


def _in_range(dt: datetime) -> bool:
    return dates.plausible(dt)


def fixes_digest(fixes) -> str:
    """A stable digest of an album's date_fixes ("" when it has none): part of every cache key of the overlay."""
    if not fixes:
        return ""
    return hashlib.sha1(json.dumps(fixes, sort_keys=True, ensure_ascii=True, default=str).encode()).hexdigest()


# ---------------------------------------------------------------- groups

def group_key(photo: dict) -> str:
    """The group a photo belongs to in its folder: its camera, else "~" + the letters its file name starts with
    ("~DSCF", "~IMG_"), else "~"."""
    camera = photo.get("camera")
    if isinstance(camera, str) and camera.strip():
        return camera.strip()
    stem = os.path.splitext(photo.get("name") or "")[0]
    m = _PREFIX_RE.match(stem)
    return "~" + (m.group().upper()[:8] if m else "")


def group_label(key: str, maker: str | None = None) -> str:
    """What the panel calls a group: the camera without its maker ("FinePix S2980"; `maker` is the photos'
    camera_make, None for an entry scanned before it existed: then the first word goes), "Poze DSCF" for a file-name
    group, "" for photos with neither (the UI prints its own words)."""
    if key.startswith("~"):
        return f"Poze {key[1:]}" if key[1:] else ""
    if maker is not None:
        return key[len(maker) + 1:] if maker and key.startswith(maker + " ") else key
    words = key.split()
    return " ".join(words[1:]) if len(words) > 1 else key


def _trusted_photo(photo: dict) -> bool:
    return photo.get("date_source") in TRUSTED_SOURCES


def _undated(photo: dict) -> bool:
    return photo.get("date_source") in UNDATED_SOURCES


# ---------------------------------------------------------------- dates typed by the user

def parse_date(value, *, day_only: bool = False) -> tuple[date, str]:
    """"YYYY", "YYYY-MM" or "YYYY-MM-DD" -> (the date, its precision). bad_date when it is not a real date of that
    shape, date_out_of_range outside 1990..next year."""
    m = _DATE_RE.match(value) if isinstance(value, str) else None
    if not m:
        raise DateFixError("bad_date", "The date must be YYYY, YYYY-MM or YYYY-MM-DD.")
    y, mo, d = m.groups()
    prec = "day" if d else "month" if mo else "year"
    if day_only and prec != "day":
        raise DateFixError("bad_date", "This date must be a day (YYYY-MM-DD).")
    try:
        day = date(int(y), int(mo or 1), int(d or 1))
    except ValueError:
        raise DateFixError("bad_date", "That date does not exist.") from None
    if not dates.MIN_YEAR <= day.year <= datetime.now().year + 1:
        raise DateFixError("date_out_of_range", "The date must be between 1990 and next year.")
    return day, prec


def parse_time(value) -> time | None:
    if value is None:
        return None
    m = _TIME_RE.match(value) if isinstance(value, str) else None
    if not m:
        raise DateFixError("bad_date", "The time must be HH:MM.")
    return time(int(m.group(1)), int(m.group(2)))


def set_base(value: str) -> tuple[datetime, str]:
    """The noon a set date stands for (the day; the 15th of a month; 1 July of a year) and its precision."""
    day, prec = parse_date(value)
    if prec == "month":
        day = day.replace(day=15)
    elif prec == "year":
        day = day.replace(month=7, day=1)
    return datetime(day.year, day.month, day.day, 12), prec


# ---------------------------------------------------------------- the stored fixes

def _clean_rule(rule) -> dict | None:
    """A stored rule in its canonical form, or None when it is malformed (a hand-edited project.json)."""
    if not isinstance(rule, dict):
        return None
    lib, folder, camera, kind = rule.get("lib"), rule.get("folder"), rule.get("camera"), rule.get("kind")
    if not isinstance(lib, str) or not _FOLDER_KEY_RE.match(lib) or not isinstance(folder, str):
        return None
    if camera is not None and (not isinstance(camera, str) or not camera):
        return None
    out = {"lib": lib, "folder": folder, "camera": camera, "kind": kind}
    if kind == "shift":
        seconds = rule.get("seconds")
        if not isinstance(seconds, int) or isinstance(seconds, bool) or not 1 <= abs(seconds) <= MAX_SHIFT_SECONDS:
            return None
        anchor = rule.get("anchor")
        out.update(seconds=seconds, anchor=_clean_anchor(anchor))
    elif kind == "set":
        try:
            parse_date(rule.get("date"))
        except DateFixError:
            return None
        only = rule.get("only", "all")
        if only not in ONLY:
            return None
        out.update(date=rule["date"], only=only)
    elif kind != "keep":
        return None
    return out


def _clean_anchor(anchor) -> dict | None:
    if not isinstance(anchor, dict) or not isinstance(anchor.get("photo"), str) \
            or not _PHOTO_ID_RE.match(anchor["photo"]):
        return None
    out = {"photo": anchor["photo"], "date": anchor.get("date") if isinstance(anchor.get("date"), str) else None,
           "time": anchor.get("time") if isinstance(anchor.get("time"), str) else None}
    return out


def _clean_override(value) -> dict | None:
    if not isinstance(value, dict):
        return None
    taken = _dt(value.get("taken"))
    if taken is None or not _in_range(taken):
        return None
    prec = value.get("prec", "day")
    how = value.get("how", "set")
    if prec not in PRECS or how not in ("set", "shift"):
        return None
    return {"taken": _iso(taken), "prec": prec, "how": how}


def normalise(fixes) -> tuple[dict, dict]:
    """(rules by (lib, folder, camera), overrides by photo id), both in canonical form; malformed entries are left
    out (they never had an effect). The last of two rules for the same triple wins."""
    rules: dict[tuple, dict] = {}
    overrides: dict[str, dict] = {}
    if not isinstance(fixes, dict):
        return rules, overrides
    for raw in fixes.get("rules") or [] if isinstance(fixes.get("rules"), list) else []:
        rule = _clean_rule(raw)
        if rule is not None:
            rules.pop((rule["lib"], rule["folder"], rule["camera"]), None)
            rules[(rule["lib"], rule["folder"], rule["camera"])] = rule
    stored = fixes.get("photos")
    if isinstance(stored, dict):
        for pid, value in stored.items():
            if isinstance(pid, str) and _PHOTO_ID_RE.match(pid):
                clean = _clean_override(value)
                if clean is not None:
                    overrides[pid] = clean
    return rules, overrides


def pack(rules: dict, overrides: dict) -> dict | None:
    """The date_fixes to store (None when there is nothing left: the field is then removed)."""
    out: dict = {}
    if rules:
        out["rules"] = list(rules.values())
    if overrides:
        out["photos"] = dict(overrides)
    return out or None


# ---------------------------------------------------------------- the overlay

def apply(photos: dict, fixes) -> dict:
    """The album's photos with its date fixes applied (SPEC §12.3). Returns `photos` itself when nothing applies;
    otherwise a new dict in which only the corrected entries are new dicts (the index entries are shared and never
    changed). A corrected photo carries taken_orig / source_orig / prec_orig (its raw values).

    Per photo, the first that applies: its override; the rule of its group; the rule of its folder; the raw date. A
    shift applies to photos with a camera date (a result outside 1990..next year leaves the photo raw); a set rule to
    the photos its `only` names, spread a second apart in their raw order so the shot order survives; keep changes
    nothing (and stops the folder rule)."""
    rules, overrides = normalise(fixes)
    if not rules and not overrides:
        return photos
    rule_folders = {(lib, folder) for lib, folder, _ in rules}
    assign: dict[str, tuple[datetime, str, str]] = {}
    set_scopes: dict[tuple, list[str]] = {}
    for pid, p in photos.items():
        ov = overrides.get(pid)
        if ov is not None:
            assign[pid] = (_dt(ov["taken"]), ov["prec"], SRC_SET if ov["how"] == "set" else SRC_SHIFT)
            continue
        if (_lib(p), _folder(p)) not in rule_folders:
            continue
        for triple in ((_lib(p), _folder(p), group_key(p)), (_lib(p), _folder(p), None)):
            rule = rules.get(triple)
            if rule is None:
                continue
            if rule["kind"] == "keep":
                break
            if rule["kind"] == "shift":
                raw = _dt(p.get("taken_raw"))
                if raw is None:
                    continue  # nothing for the clock shift to move: the folder's rule may still date it
                new = raw + timedelta(seconds=rule["seconds"])
                if _in_range(new):
                    assign[pid] = (new, "day", SRC_SHIFT)
                break
            if rule["only"] == "undated" and not _undated(p):
                continue
            set_scopes.setdefault(triple, []).append(pid)
            break
    for triple, ids in set_scopes.items():
        base, prec = set_base(rules[triple]["date"])
        for rank, pid in enumerate(sort_ids(photos, ids)):
            assign[pid] = (base + timedelta(seconds=min(rank, RANK_CAP)), prec, SRC_RULE)
    if not assign:
        return photos
    out = dict(photos)
    for pid, (dt, prec, source) in assign.items():
        p = photos[pid]
        out[pid] = dict(p, taken=_iso(dt), date_source=source, date_prec=prec, taken_orig=p.get("taken"),
                        source_orig=p.get("date_source"), prec_orig=p.get("date_prec"))
    return out


# ---------------------------------------------------------------- detection

def _mtime(photo: dict) -> datetime | None:
    try:
        return datetime.fromtimestamp(float(photo["mtime"]))
    except (KeyError, TypeError, ValueError, OverflowError, OSError):
        return None


def _day_start(d: date) -> datetime:
    return datetime(d.year, d.month, d.day)


def _far_outside(dt: datetime, lo: datetime, hi_exclusive: datetime) -> bool:
    """More than 31 days before lo or after the range that ends (exclusive) at hi_exclusive."""
    return dt < lo - FAR or dt >= hi_exclusive + FAR


def _touches_new_year(hint) -> bool:
    for y in range(hint.start.year - 1, hint.end.year + 1):
        if hint.start <= date(y + 1, 1, 15) and date(y, 12, 15) <= hint.end:
            return True
    return False


def _is_new_year(hint) -> bool:
    """A hint that is one New Year's night (31 December - 1 January)."""
    return hint.precision == "days" and (hint.start.month, hint.start.day) == (12, 31) \
        and hint.end == hint.start + timedelta(days=1)


def _hint_windows(hint) -> list[tuple[datetime, datetime]]:
    """The date ranges [lo, hi) a folder name stands for when its photos are checked against it. Usually the one of
    the hint; two kinds of name do not say which year they mean, so both readings fit: "Iarna 2019" is the winter
    that began in 2019 or the one that ended in it, "Revelion 2018" the night that began 2018 or the one that ended
    it."""
    lo, hi = _day_start(hint.start), _day_start(hint.end) + timedelta(days=1)
    if hint.precision == "season" and hint.start.month == 12:
        return [(datetime(hint.start.year, 1, 1), hi)]
    if _is_new_year(hint):
        return [(datetime(lo.year + d, 12, 31), datetime(lo.year + d + 1, 1, 2)) for d in (-1, 0, 1)]
    return [(lo, hi)]


def _signals(clock: list[tuple[str, datetime]], photos: dict, hint, ref: tuple | None, now: datetime) -> list[str]:
    """The SPEC §12.5 signals of one group, from its clock photos [(id, taken_raw)]."""
    n = len(clock)
    if not n:
        return []
    raws = [dt for _, dt in clock]
    found = set()
    bad = 0
    for pid, dt in clock:
        mt = _mtime(photos[pid])
        if mt is not None and mt.year < dates.MIN_YEAR:
            mt = None  # a file time of 1970 or 1980 (unpacked without its times) says nothing about the photo
        if dt.year < dates.MIN_YEAR or dt > now + FUTURE_SLACK or (mt is not None and dt > mt + MTIME_SLACK):
            bad += 1
    if _share(bad, n, 1, 2):
        found.add("impossible")
    first, last = min(raws), max(raws)
    span = last - first
    party = hint is not None and hint.precision not in ("year", "years") and _touches_new_year(hint)
    # photos spread over far more time than the name stands for ("Canon backup 2021" with five years of photos): the
    # name is not their date, so it proves nothing about them
    ordered = sorted(raws)
    cut = (n - 1) // 10  # the middle 80 %: a few stray photos do not make a folder "many years"
    core = ordered[n - 1 - cut] - ordered[cut]
    if hint is not None and core <= max(hi - lo for lo, hi in _hint_windows(hint)) + 2 * FAR:
        windows = _hint_windows(hint)
        years = (min(w[0].year for w in windows), max((w[1] - timedelta(seconds=1)).year for w in windows))
        if _share(sum(1 for dt in raws if not years[0] <= dt.year <= years[1]), n, 4, 5):
            found.add("year")
        if hint.precision in ("day", "days", "month", "season"):
            if _share(sum(1 for dt in raws if all(_far_outside(dt, lo, hi) for lo, hi in windows)), n, 4, 5):
                found.add("month")
    if ref is not None:
        if _share(sum(1 for dt in raws if _far_outside(dt, ref[0], ref[1])), n, 4, 5):
            found.add("outlier")
    # a real trip on 1-3 January looks like a reset clock; the folder's trusted photos (a phone) tell them apart
    agrees = ref is not None and "outlier" not in found
    # under 18 hours it could be a New Year party, unless the folder is named after another year
    long_enough = span >= PARTY_MIN_SPAN or "year" in found
    if first.month == 1 and first.day <= 3 and long_enough and span <= RESET_MAX_SPAN and not party and not agrees:
        found.add("reset")
    in_name_order = sorted(clock, key=lambda c: _natkey(photos[c[0]].get("name") or ""))
    if any(a[1] - b[1] > BACKWARDS_DROP for a, b in zip(in_name_order, in_name_order[1:])):
        found.add("backwards")
    return [s for s in SIGNALS if s in found]


def _confidence(signals: list[str], n: int) -> str | None:
    if not signals:
        return None
    if "impossible" in signals:
        return "certain"
    if n < LIKELY_MIN:
        return "possible"
    strong = {"year", "month", "outlier"} & set(signals)
    if "reset" in signals and strong:
        return "certain"
    if strong or "reset" in signals:
        return "likely"
    return "possible"  # backwards alone: reported, fixed by hand


def _replace_year(dt: datetime, year: int) -> datetime:
    if (dt.month, dt.day) == (2, 29):
        try:
            return dt.replace(year=year)
        except ValueError:
            return dt.replace(year=year, day=28)
    return dt.replace(year=year)


def _shift_ok(seconds: int, clock_raws: list[datetime]) -> bool:
    if not 1 <= abs(seconds) <= MAX_SHIFT_SECONDS:
        return False
    delta = timedelta(seconds=seconds)
    return _in_range(min(clock_raws) + delta) and _in_range(max(clock_raws) + delta)


def _proposal(signals: list[str], clock_raws: list[datetime], all_raws: list[datetime], hint,
              ref_dates: list[datetime]) -> dict | None:
    """The fix the panel offers for a flagged group (SPEC §12.5, first that applies), or None."""
    real = set(signals) - {"backwards"}
    if not real or not clock_raws:
        return None
    earliest = min(clock_raws)
    candidates = []
    if "outlier" in real and ref_dates:
        delta = statistics.median_low([_seconds(d) for d in ref_dates]) \
            - statistics.median_low([_seconds(d) for d in clock_raws])
        candidates.append(("shift", round(delta / DAY) * DAY, "other_photos"))
    if hint is not None and hint.precision in ("day", "days"):
        target = datetime.combine(hint.start, earliest.time())
        candidates.append(("shift", int((target - earliest).total_seconds()), "folder_day"))
    if hint is not None and "year" in real and not {"reset", "impossible"} & real:
        lo, hi = _day_start(hint.start), _day_start(hint.end) + timedelta(days=1)
        coarse = hint.precision in ("year", "years")
        for y in ([hint.start.year] if coarse else range(hint.start.year, hint.end.year + 1)):
            if abs(y - earliest.year) > YEAR_SLIP_MAX:
                continue  # scans saved decades later, a re-saved copy: only the folder's own date is worth offering
            moved = _replace_year(earliest, y)
            if coarse or not _far_outside(moved, lo, hi):
                candidates.append(("shift", int((moved - earliest).total_seconds()), "folder_year"))
                break
    if hint is not None and hint.precision == "month":
        candidates.append(("set", f"{hint.start.year:04d}-{hint.start.month:02d}", "folder_month"))
    if hint is not None and hint.precision in ("season", "years") and {"reset", "impossible"} & real:
        candidates.append(("set", f"{dates.folder_placeholder(hint)[0].year:04d}", "folder_year_only"))
    if hint is not None and hint.precision in ("year", "years") and "year" in real \
            and not {"reset", "impossible"} & real and abs(hint.start.year - earliest.year) > YEAR_SLIP_MAX:
        candidates.append(("set", f"{hint.start.year:04d}", "folder_year_only"))
    for kind, value, why in candidates:
        if kind == "shift":
            if _shift_ok(value, all_raws):
                delta = timedelta(seconds=value)
                return {"kind": "shift", "seconds": value, "why": why,
                        "to": {"first": _iso(min(all_raws) + delta), "last": _iso(max(all_raws) + delta)}}
        else:
            try:
                parse_date(value)
            except DateFixError:
                continue
            return {"kind": "set", "date": value, "only": "all", "why": why}
    return None


def _hint_json(hint) -> dict | None:
    if hint is None:
        return None
    return {"start": hint.start.isoformat(), "end": hint.end.isoformat(), "precision": hint.precision,
            "label": hint.label, "from": hint.source_part}


def _folder_name(roots: dict, lib: str, folder: str) -> str:
    root = roots.get(lib, "")
    if not folder:
        return root
    return f"{root} › {folder}" if root else folder


def analyse(photos: dict, fixes, roots: dict, now: datetime | None = None, today: date | None = None) -> dict:
    """The dates panel model (SPEC §12.6 GET …/dates) of an album's RAW photos (id -> Photo, the album's folders
    only). `roots` maps a folder key to the display name of the picked folder."""
    now = now or datetime.now()
    rules, overrides = normalise(fixes)
    effective = apply(photos, fixes)
    by_folder: dict[tuple[str, str], list[str]] = {}
    all_by_folder: dict[tuple[str, str], list[str]] = {}
    for pid, p in photos.items():
        all_by_folder.setdefault((_lib(p), _folder(p)), []).append(pid)
        if not p.get("dup_of"):
            by_folder.setdefault((_lib(p), _folder(p)), []).append(pid)
    folders = []
    summary = {"wrong": 0, "undated": 0, "check": 0, "fixed": 0, "flagged_photos": 0}
    for (lib, folder), ids in by_folder.items():
        entry, flagged = _analyse_folder(lib, folder, ids, all_by_folder[(lib, folder)], photos, effective, rules,
                                         overrides, roots, now, today)
        folders.append(entry)
        if entry["status"] in summary:
            summary[entry["status"]] += 1
        summary["flagged_photos"] += flagged
    folders.sort(key=lambda f: (STATUS_SORT.index(f["status"]), _natkey(f["name"]), f["lib"], _natkey(f["folder"])))
    return {"needs_rescan": any(isinstance(p, dict) and "camera" not in p for p in photos.values()),
            "summary": summary, "folders": folders}


def _analyse_folder(lib, folder, ids, all_ids, photos, effective, rules, overrides, roots, now, today):
    hint = dates.folder_hint(dates.folder_parts(folder, roots.get(lib, "")), today)
    ordered = sort_ids(photos, ids)
    groups: dict[str, list[str]] = {}
    for pid in ordered:
        groups.setdefault(group_key(photos[pid]), []).append(pid)
    phone_groups = {k for k, members in groups.items()
                    if _share(sum(1 for i in members if photos[i].get("phone")), len(members), 4, 5)}
    trusted = [i for i in ordered if group_key(photos[i]) in phone_groups or _trusted_photo(photos[i])]
    ref_dates = sorted(d for d in (_dt(photos[i].get("taken")) for i in trusted) if d is not None)
    ref = None
    if len(ref_dates) >= TRUSTED_MIN:
        cut = (len(ref_dates) - 1) // 10
        ref = (ref_dates[cut], ref_dates[len(ref_dates) - 1 - cut])
    folder_rule = rules.get((lib, folder, None))
    has_rules = any(k[0] == lib and k[1] == folder for k in rules)
    covered_ids = {i for i in all_ids if i in overrides or effective[i] is not photos[i]}
    keep_groups = {k for k in groups if (rules.get((lib, folder, k)) or {}).get("kind") == "keep"}
    folder_keep = (folder_rule or {}).get("kind") == "keep"
    group_out = []
    flagged_ids: set[str] = set()
    worst = set()
    for key, members in groups.items():
        rule = rules.get((lib, folder, key))
        is_trusted = key in phone_groups
        clock = [(i, _dt(photos[i].get("taken_raw"))) for i in members
                 if _dt(photos[i].get("taken_raw")) is not None and not _trusted_photo(photos[i])]
        all_raws = [d for d in (_dt(photos[i].get("taken_raw")) for i in members) if d is not None]
        clock_ids = {i for i, _ in clock}
        # a folder rule that only dates the undated photos leaves this group's camera dates as they are
        folder_fixes_group = folder_rule is not None and not (
            folder_rule["kind"] == "set" and folder_rule.get("only") == "undated")
        fixed = rule is not None or folder_fixes_group or bool(clock_ids and clock_ids <= set(overrides))
        signals = [] if is_trusted else _signals(clock, photos, hint, ref, now)
        confidence = None if fixed else _confidence(signals, len(clock))
        proposal = ask = None
        if confidence:
            proposal = _proposal(signals, [d for _, d in clock], all_raws, hint, ref_dates)
            if proposal is None:
                ask = "month" if hint is not None and hint.precision == "year" \
                    and {"reset", "impossible"} & set(signals) else "date"
            worst.add(confidence)
            if confidence in ("certain", "likely"):
                flagged_ids.update(members)
        undated_open = [i for i in members if _undated(photos[i]) and i not in covered_ids
                        and key not in keep_groups and not folder_keep]
        if undated_open and ask is None and proposal is None:
            ask = "date"
        group_out.append({
            "camera": key, "photos": len(members), "clock_photos": len(clock),
            "label": group_label(key, next((photos[i]["camera_make"] for i in members
                                             if isinstance(photos[i].get("camera_make"), str)), None)),
            "trusted": is_trusted, "raw": _span(d for _, d in clock) or _span(all_raws),
            "signals": signals, "confidence": confidence, "proposal": proposal, "ask": ask, "rule": rule,
            "sample": members[:SAMPLE],
            # the folder's trusted photos, 10th..90th percentile (the "outlier" reference), and the group's photos
            # with no date of their own that nothing covers yet
            "ref": _span(ref) if ref else None, "undated": len(undated_open),
        })
    undated_open = [i for i in ordered if _undated(photos[i]) and i not in covered_ids
                    and group_key(photos[i]) not in keep_groups and not folder_keep]
    n_overrides = sum(1 for i in all_ids if i in overrides)
    if worst & {"certain", "likely"}:
        status = "wrong"
    elif undated_open:
        status = "undated"
    elif "possible" in worst:
        status = "check"
    elif has_rules or n_overrides:
        status = "fixed"
    elif ordered and all(photos[i].get("date_source") == "folder" for i in ordered):
        status = "approx"
    else:
        status = "ok"
    flagged = len(flagged_ids | set(undated_open))
    entry = {
        "lib": lib, "folder": folder, "name": _folder_name(roots, lib, folder), "photos": len(ids), "status": status,
        "now": _span(_dt(effective[i].get("taken")) for i in ids), "hint": _hint_json(hint),
        "rule": folder_rule, "overrides": n_overrides, "groups": group_out,
    }
    return entry, flagged


def proposals(model: dict) -> dict[tuple, dict]:
    """(lib, folder, camera) -> proposal, for every flagged group of an analyse() model that has one."""
    out = {}
    for f in model.get("folders", []):
        for g in f.get("groups", []):
            if g.get("proposal"):
                out[(f["lib"], f["folder"], g["camera"])] = g["proposal"]
    return out


# ---------------------------------------------------------------- actions (SPEC §12.6 POST …/dates)

ACTION_FIELDS = {
    "accept": ({"items"}, set()),
    "set_rule": ({"rule"}, set()),
    "shift_rule": ({"lib", "folder", "camera", "anchor", "date"}, {"time"}),
    "clear_rule": ({"lib", "folder", "camera"}, set()),
    "clear_folder": ({"lib", "folder"}, set()),
    "set_photos": ({"photos", "date"}, {"time"}),
    "shift_photos": ({"photos", "anchor", "date"}, {"time"}),
    "clear_photos": ({"photos"}, set()),
}
META_FIELDS = {"action", "version", "move"}


def _bad(detail: str) -> DateFixError:
    return DateFixError("bad_args", detail)


def _v_lib(value) -> str:
    if not isinstance(value, str) or not _FOLDER_KEY_RE.match(value):
        raise _bad("lib must be a folder key.")
    return value


def _v_folder(value) -> str:
    if not isinstance(value, str) or len(value) > FOLDER_MAX or _CONTROL_RE.search(value):
        raise _bad("folder must be a folder of the album.")
    return value


def _v_camera(value) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value or len(value) > CAMERA_KEY_MAX or _CONTROL_RE.search(value):
        raise _bad("camera must be null or a group of the folder.")
    return value


def _v_photo_id(value) -> str:
    if not isinstance(value, str) or not _PHOTO_ID_RE.match(value):
        raise _bad("A photo id is malformed.")
    return value


def _v_photos(value) -> list[str]:
    if not isinstance(value, list) or not value:
        raise _bad("photos must be a non-empty list of photo ids.")
    if len(value) > MAX_OVERRIDES:
        raise DateFixError("too_many", f"At most {MAX_OVERRIDES} photos at once.")
    return list(dict.fromkeys(_v_photo_id(v) for v in value))


def _v_keys(obj: dict, required: set, optional: set, what: str) -> None:
    unknown = set(obj) - required - optional
    if unknown:
        raise _bad(f"{what}: unknown field {sorted(unknown)[0][:40]}.")
    missing = required - set(obj)
    if missing:
        raise _bad(f"{what}: {sorted(missing)[0]} is required.")


def parse_action(body: dict) -> dict:
    """The body of POST …/dates (or …/dates/preview) checked for shape: known action, no unknown field, every value
    of the right type. Dates are parsed (bad_date / date_out_of_range). Whether the folders, groups and photos exist
    is checked by perform(), against the album."""
    if not isinstance(body, dict):
        raise _bad("The body must be an object.")
    action = body.get("action")
    if action not in ACTION_FIELDS:
        raise _bad("Unknown date action.")
    required, optional = ACTION_FIELDS[action]
    _v_keys({k: v for k, v in body.items() if k not in META_FIELDS}, required, optional, action)
    if "move" in body and not isinstance(body["move"], bool):
        raise _bad("move must be true or false.")
    out: dict = {"action": action}
    if action == "accept":
        items = body["items"]
        if not isinstance(items, list) or not items:
            raise _bad("items must be a non-empty list.")
        if len(items) > MAX_ITEMS:
            raise DateFixError("too_many", f"At most {MAX_ITEMS} groups at once.")
        out["items"] = []
        for item in items:
            if not isinstance(item, dict):
                raise _bad("Each item is {lib, folder, camera}.")
            _v_keys(item, {"lib", "folder", "camera"}, set(), "item")
            out["items"].append((_v_lib(item["lib"]), _v_folder(item["folder"]), _v_camera(item["camera"])))
    elif action == "set_rule":
        rule = body["rule"]
        if not isinstance(rule, dict):
            raise _bad("rule must be an object.")
        kind = rule.get("kind")
        if kind == "set":
            _v_keys(rule, {"lib", "folder", "camera", "kind", "date"}, {"only"}, "rule")
            parse_date(rule["date"])
            only = rule.get("only", "all")
            if only not in ONLY:
                raise _bad("only must be all or undated.")
            out["rule"] = {"lib": _v_lib(rule["lib"]), "folder": _v_folder(rule["folder"]),
                           "camera": _v_camera(rule["camera"]), "kind": "set", "date": rule["date"], "only": only}
        elif kind == "keep":
            _v_keys(rule, {"lib", "folder", "camera", "kind"}, set(), "rule")
            out["rule"] = {"lib": _v_lib(rule["lib"]), "folder": _v_folder(rule["folder"]),
                           "camera": _v_camera(rule["camera"]), "kind": "keep"}
        else:
            raise _bad("rule kind must be set or keep.")
    elif action in ("shift_rule", "clear_rule", "clear_folder"):
        out.update(lib=_v_lib(body["lib"]), folder=_v_folder(body["folder"]))
        if action != "clear_folder":
            out["camera"] = _v_camera(body["camera"])
        if action == "shift_rule":
            out["anchor"] = _v_photo_id(body["anchor"])
            out["date"] = parse_date(body["date"], day_only=True)[0]
            out["time"] = parse_time(body.get("time"))
    else:
        out["photos"] = _v_photos(body["photos"])
        if action == "set_photos":
            out["date"] = body["date"]
            day, prec = parse_date(body["date"])
            out["time"] = parse_time(body.get("time"))
            if out["time"] is not None and prec != "day":
                raise _bad("A time goes only with a day.")
        elif action == "shift_photos":
            out["anchor"] = _v_photo_id(body["anchor"])
            if out["anchor"] not in out["photos"]:
                raise _bad("anchor must be one of the photos.")
            out["date"] = parse_date(body["date"], day_only=True)[0]
            out["time"] = parse_time(body.get("time"))
    return out


def _folder_index(photos: dict) -> dict[tuple[str, str], list[str]]:
    out: dict[tuple[str, str], list[str]] = {}
    for pid, p in photos.items():
        out.setdefault((_lib(p), _folder(p)), []).append(pid)
    return out


def _scope(rule: dict, photos: dict, folders: dict) -> list[str]:
    """The photos a rule covers: its folder's (or its group's), those its `only` names."""
    ids = folders.get((rule["lib"], rule["folder"]), [])
    if rule["camera"] is not None:
        ids = [i for i in ids if group_key(photos[i]) == rule["camera"]]
    if rule.get("kind") == "set" and rule.get("only") == "undated":
        ids = [i for i in ids if _undated(photos[i])]
    return ids


def _store(rule: dict, rules: dict, overrides: dict, photos: dict, folders: dict) -> None:
    """Store a rule: it replaces the rule of the same (lib, folder, camera) (a folder rule also every group rule of
    that folder), and removes the overrides of the photos it covers. Last action wins; nothing stacks."""
    lib, folder, camera = rule["lib"], rule["folder"], rule["camera"]
    for key in [k for k in rules if k[0] == lib and k[1] == folder and (camera is None or k[2] == camera)]:
        del rules[key]
    rules[(lib, folder, camera)] = rule
    for pid in _scope(rule, photos, folders):
        overrides.pop(pid, None)


def _check_target(lib: str, folder: str, camera, photos: dict, folders: dict, rules: dict,
                  clearing: bool = False) -> None:
    exists = (lib, folder) in folders
    has_rule = any(k[0] == lib and k[1] == folder for k in rules)
    if not exists and not (clearing and has_rule):
        raise DateFixError("folder_not_found", "The album has no photos in that folder.", 404)
    if camera is not None:
        keys = {group_key(photos[i]) for i in folders.get((lib, folder), [])}
        if camera not in keys and not (clearing and (lib, folder, camera) in rules):
            raise _bad("camera is not a group of that folder.")


def _check_photos(ids: list[str], photos: dict) -> None:
    missing = [i for i in ids if i not in photos]
    if missing:
        raise DateFixError("photo_not_found", "A photo is not in the album.", 404)


def perform(action: dict, photos: dict, fixes, roots: dict, now: datetime | None = None,
            today: date | None = None) -> tuple[dict | None, dict]:
    """Apply one parsed action (parse_action) to an album's fixes. `photos` are the album's RAW photos. Returns (the
    new date_fixes, or None when empty, {"skipped": items without a proposal, "shift_seconds": the one shift stored
    or None}). Raises DateFixError; nothing is changed then."""
    rules, overrides = normalise(fixes)
    folders = _folder_index(photos)
    kind = action["action"]
    info: dict = {"skipped": 0, "shift_seconds": None}
    if kind == "accept":
        props = proposals(analyse(photos, fixes, roots, now, today))
        shifts = set()
        for lib, folder, camera in action["items"]:
            _check_target(lib, folder, camera, photos, folders, rules)
            prop = props.get((lib, folder, camera))
            if prop is None:
                info["skipped"] += 1
                continue
            rule = {"lib": lib, "folder": folder, "camera": camera, "kind": prop["kind"]}
            if prop["kind"] == "shift":
                rule.update(seconds=prop["seconds"], anchor=None)
                shifts.add(prop["seconds"])
            else:
                rule.update(date=prop["date"], only=prop.get("only", "all"))
                shifts.add(None)
            _store(rule, rules, overrides, photos, folders)
        if len(shifts) == 1 and None not in shifts:
            info["shift_seconds"] = shifts.pop()
    elif kind == "set_rule":
        rule = action["rule"]
        _check_target(rule["lib"], rule["folder"], rule["camera"], photos, folders, rules)
        _store(dict(rule), rules, overrides, photos, folders)
    elif kind == "shift_rule":
        lib, folder, camera = action["lib"], action["folder"], action["camera"]
        _check_target(lib, folder, camera, photos, folders, rules)
        _check_photos([action["anchor"]], photos)
        anchor = photos[action["anchor"]]
        if (_lib(anchor), _folder(anchor)) != (lib, folder) or (camera is not None and group_key(anchor) != camera):
            raise _bad("anchor must be a photo of that folder and group.")
        raw = _dt(anchor.get("taken_raw"))
        if raw is None:
            raise DateFixError("no_camera_time", "The chosen photo has no camera time.")
        target = datetime.combine(action["date"], action["time"] if action["time"] is not None else raw.time())
        seconds = int((target - raw).total_seconds())
        stub = {"lib": lib, "folder": folder, "camera": camera}
        if seconds == 0:  # the camera was right: that is "keep"
            _store(dict(stub, kind="keep"), rules, overrides, photos, folders)
        else:
            if abs(seconds) > MAX_SHIFT_SECONDS:
                raise DateFixError("date_out_of_range", "That shift is too large.")
            delta = timedelta(seconds=seconds)
            for pid in _scope(dict(stub, kind="shift"), photos, folders):
                r = _dt(photos[pid].get("taken_raw"))
                if r is not None and not _in_range(r + delta):
                    raise DateFixError("date_out_of_range", "A photo would get a date outside 1990..next year.")
            anchor_info = {"photo": action["anchor"], "date": action["date"].isoformat(),
                           "time": action["time"].strftime("%H:%M") if action["time"] is not None else None}
            _store(dict(stub, kind="shift", seconds=seconds, anchor=anchor_info), rules, overrides, photos, folders)
            info["shift_seconds"] = seconds
    elif kind == "clear_rule":
        _check_target(action["lib"], action["folder"], action["camera"], photos, folders, rules, clearing=True)
        rules.pop((action["lib"], action["folder"], action["camera"]), None)
    elif kind == "clear_folder":
        lib, folder = action["lib"], action["folder"]
        _check_target(lib, folder, None, photos, folders, rules, clearing=True)
        for key in [k for k in rules if k[0] == lib and k[1] == folder]:
            del rules[key]
        for pid in folders.get((lib, folder), []):
            overrides.pop(pid, None)
    elif kind == "set_photos":
        ids = action["photos"]
        _check_photos(ids, photos)
        base, prec = set_base(action["date"])
        if action["time"] is not None:
            base = datetime.combine(base.date(), action["time"])
        cap = max(0, DAY - 1 - (base.hour * 3600 + base.minute * 60))
        effective = apply(photos, fixes)
        for rank, pid in enumerate(sort_ids(effective, ids)):
            overrides[pid] = {"taken": _iso(base + timedelta(seconds=min(rank, cap))), "prec": prec, "how": "set"}
    elif kind == "shift_photos":
        ids = action["photos"]
        _check_photos(ids, photos)
        effective = apply(photos, fixes)
        now_anchor = _dt(effective[action["anchor"]].get("taken"))
        if now_anchor is None:
            raise DateFixError("no_camera_time", "The chosen photo has no date to shift from.")
        if action["time"] is None:
            delta = timedelta(days=(action["date"] - now_anchor.date()).days)
        else:
            delta = datetime.combine(action["date"], action["time"]) - now_anchor
        for pid in ids:
            current = _dt(effective[pid].get("taken"))
            if current is None:
                continue
            new = current + delta
            if not _in_range(new):
                raise DateFixError("date_out_of_range", "A photo would get a date outside 1990..next year.")
            overrides[pid] = {"taken": _iso(new), "prec": "day", "how": "shift"}
        info["shift_seconds"] = int(delta.total_seconds())
    elif kind == "clear_photos":
        _check_photos(action["photos"], photos)
        for pid in action["photos"]:
            overrides.pop(pid, None)
    if len(rules) > MAX_RULES or len(overrides) > MAX_OVERRIDES:
        raise DateFixError("too_many", "The album has too many date fixes.")
    return pack(rules, overrides), info


def effect(photos: dict, old_fixes, new_fixes, placed=()) -> dict:
    """What going from old_fixes to new_fixes does to the album's photos (duplicates left out): {"changed": n,
    "placed_changed": n, "prec": the new precision when all changed photos share one (else None), "from"/"to": the
    changed photos' range before/after, "ids": the changed ids, "photos": the photos with new_fixes applied}."""
    before, after = apply(photos, old_fixes), apply(photos, new_fixes)
    placed = set(placed)
    changed = [pid for pid, p in photos.items() if not p.get("dup_of")
               and (before[pid].get("taken"), before[pid].get("date_prec"))
               != (after[pid].get("taken"), after[pid].get("date_prec"))]
    precs = {after[pid].get("date_prec") for pid in changed}
    return {
        "changed": len(changed), "placed_changed": sum(1 for pid in changed if pid in placed),
        "prec": precs.pop() if len(precs) == 1 else None,
        "from": _span(_dt(before[pid].get("taken")) for pid in changed),
        "to": _span(_dt(after[pid].get("taken")) for pid in changed),
        "ids": changed, "photos": after,
    }


# ---------------------------------------------------------------- id and folder bookkeeping

def rename(fixes, renamed: dict):
    """date_fixes with photo ids renamed (a photo edited in place got a new id): override keys and rule anchors."""
    if not isinstance(fixes, dict) or not renamed:
        return fixes
    out = dict(fixes)
    if isinstance(fixes.get("photos"), dict):
        out["photos"] = {renamed.get(k, k): v for k, v in fixes["photos"].items()}
    if isinstance(fixes.get("rules"), list):
        rules = []
        for rule in fixes["rules"]:
            anchor = rule.get("anchor") if isinstance(rule, dict) else None
            if isinstance(anchor, dict) and anchor.get("photo") in renamed:
                rule = dict(rule, anchor=dict(anchor, photo=renamed[anchor["photo"]]))
            rules.append(rule)
        out["rules"] = rules
    return out


def drop(fixes, *, photos=None, keep_ids=None, lib: str | None = None):
    """date_fixes without the overrides of `photos` (ids), or of every photo not in `keep_ids`, and without the
    rules of folder key `lib`. None when nothing is left."""
    if not isinstance(fixes, dict):
        return fixes
    gone = set(photos or ())
    stored = fixes.get("photos") if isinstance(fixes.get("photos"), dict) else {}
    kept = {k: v for k, v in stored.items() if k not in gone and (keep_ids is None or k in keep_ids)}
    rules = fixes.get("rules") if isinstance(fixes.get("rules"), list) else []
    if lib is not None:
        rules = [r for r in rules if not (isinstance(r, dict) and r.get("lib") == lib)]
    out = {k: v for k, v in fixes.items() if k not in ("photos", "rules")}
    if rules:
        out["rules"] = rules
    if kept:
        out["photos"] = kept
    return out or None
