"""Slideshow and MP4 video of an album (SPEC §11.3).

Three layers, each usable on its own:

- `validate_settings` normalises the project's "slideshow" settings (defaults filled in, unknown keys refused).
- `timeline` turns project + photos + settings into a plain, JSON-ready description of the video: every clip's
  start/end, the crop rectangle it starts and ends on (Ken Burns), its caption, the transitions and the title card.
  It is pure and deterministic; the JS preview draws from the same timeline with the same formulas.
  A clip carries the album cell's `rot` (0/90/180/270, clockwise): the photo is turned by it BEFORE anything else,
  so `w`/`h` and the `from`/`to` rectangles are in the turned photo's pixels (the print export turns it the same way).
- `render_frame` / `render_mp4` draw that timeline with Pillow and encode it with PyAV.

Timing (all whole milliseconds, so every machine and the browser agree on the same numbers): a segment (the title
card, then one clip per photo) lasts d_k; the transition between segments k and k+1 lasts
T_k = min(transition_seconds, d_k / 2, d_k+1 / 2) (0 for "none") and segment k+1 starts at end_k - T_k, so the two
overlap for exactly the transition. Within a clip the crop rectangle moves from `from` to `to` with the
ease-in-out-sine e(p) = -(cos(pi*p) - 1) / 2, p = (t - start) / (end - start).

Rendering speed comes from doing the expensive work once per clip (decode a reduced-size photo, crop it to the
region the clip ever shows, prescale it so the most zoomed moment is ~1:1, blur the background, rasterise the
caption) and keeping per-frame work to one bilinear resize of that prepared image. Frames are rendered by a small
thread pool (Pillow releases the GIL while resampling) while the main thread converts and encodes them in order.
"""

from __future__ import annotations

import hashlib
import logging
import math
import os
import re
import secrets
import sys
import threading
import unicodedata
from bisect import bisect_right
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from fractions import Fraction
from functools import lru_cache

from PIL import Image, ImageDraw, ImageFilter, ImageFont

log = logging.getLogger("albumist.video")

# ---------------------------------------------------------------- settings

# In the picker's order: the screens people play an album movie on, most used first (TV and laptop, the 10" and 7"
# photo frames, tablets, phones). Keys are stored in project.json: add new ones, never rename or drop one ("tablet" is
# the 4:3 iPad size). web/slideshow.js keeps the same table (RESOLUTIONS + RES_ORDER); every size has even sides.
RESOLUTIONS = {
    "1080p": (1920, 1080),
    "frame-1280x800": (1280, 800),
    "frame-1024x600": (1024, 600),
    "tablet-1920x1200": (1920, 1200),
    "tablet": (2048, 1536),
    "vertical": (1080, 1920),
    "portrait-1080x1350": (1080, 1350),
    "square": (1080, 1080),
    "720p": (1280, 720),
    "4k": (3840, 2160),
}
ORDERS = ("album", "date")
TRANSITIONS = ("crossfade", "none", "fade_black", "slide", "zoom")
MOTIONS = ("kenburns", "none")
FITS = ("fill", "fit_blur", "fit_black")
FPS_CHOICES = (24, 25, 30, 60)
CAPTIONS = ("none", "date", "date_folder")

SECONDS_RANGE = (1.0, 30.0)
TRANSITION_RANGE = (0.0, 3.0)
TITLE_SECONDS_RANGE = (1.0, 10.0)
TITLE_MAX_CHARS = 120
MAX_IDS = 100_000

DEFAULTS = {
    "order": "album",
    "seconds": 4.0,
    "transition": "crossfade",
    "transition_seconds": 0.8,
    "motion": "kenburns",
    "fit": "fill",
    "resolution": "1080p",
    "fps": 30,
    "captions": "none",
    "title": {"show": True, "text": "", "seconds": 3.0},
    "skip": [],
    "durations": {},
}

_PHOTO_ID = re.compile(r"^p[0-9a-f]{11}$")
# Bidi overrides/isolates and zero-width marks would let a title render differently from what was typed.
_INVISIBLE = {0x200B, 0x200C, 0x200D, 0x200E, 0x200F, 0x2028, 0x2029, 0x202A, 0x202B, 0x202C, 0x202D, 0x202E,
              0x2060, 0x2066, 0x2067, 0x2068, 0x2069, 0xFEFF}


def _number(field: str, value, lo: float, hi: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{field}: must be a number")
    if not lo <= value <= hi:
        raise ValueError(f"{field}: must be between {lo:g} and {hi:g}")
    return round(float(value), 3)


def _choice(field: str, value, options):
    if not isinstance(value, str) or value not in options:
        raise ValueError(f"{field}: must be one of {', '.join(options)}")
    return value


def clean_text(text: str) -> str:
    """Control and invisible formatting characters removed, whitespace runs collapsed to one space."""
    out = []
    for ch in text:
        if ord(ch) in _INVISIBLE or unicodedata.category(ch) in ("Cc", "Cs", "Co"):
            out.append(" ")
        else:
            out.append(ch)
    return " ".join("".join(out).split())


def _photo_ids(field: str, value) -> list[str]:
    if not isinstance(value, list):
        raise ValueError(f"{field}: must be a list of photo ids")
    if len(value) > MAX_IDS:
        raise ValueError(f"{field}: too many photo ids")
    for pid in value:
        if not isinstance(pid, str) or not _PHOTO_ID.match(pid):
            raise ValueError(f"{field}: not a photo id")
    return list(dict.fromkeys(value))


def validate_settings(settings: dict | None) -> dict:
    """The full, normalised slideshow settings. None or missing keys take the defaults; anything else that is out
    of range, of the wrong type, or unknown raises ValueError("<field>: <reason>")."""
    if settings is None:
        settings = {}
    if not isinstance(settings, dict):
        raise ValueError("settings: must be an object")
    for key in settings:
        if key not in DEFAULTS:
            raise ValueError(f"{key}: unknown setting")
    s = {**DEFAULTS, **settings}
    out = {
        "order": _choice("order", s["order"], ORDERS),
        "seconds": _number("seconds", s["seconds"], *SECONDS_RANGE),
        "transition": _choice("transition", s["transition"], TRANSITIONS),
        "transition_seconds": _number("transition_seconds", s["transition_seconds"], *TRANSITION_RANGE),
        "motion": _choice("motion", s["motion"], MOTIONS),
        "fit": _choice("fit", s["fit"], FITS),
        "resolution": _choice("resolution", s["resolution"], tuple(RESOLUTIONS)),
        "captions": _choice("captions", s["captions"], CAPTIONS),
    }
    fps = s["fps"]
    if isinstance(fps, float) and fps.is_integer():
        fps = int(fps)
    if isinstance(fps, bool) or fps not in FPS_CHOICES:
        raise ValueError(f"fps: must be one of {', '.join(map(str, FPS_CHOICES))}")
    out["fps"] = int(fps)
    if out["transition_seconds"] >= out["seconds"]:
        raise ValueError("transition_seconds: must be shorter than seconds")

    title = s["title"]
    if not isinstance(title, dict):
        raise ValueError("title: must be an object")
    for key in title:
        if key not in DEFAULTS["title"]:
            raise ValueError(f"title.{key}: unknown setting")
    title = {**DEFAULTS["title"], **title}
    if not isinstance(title["show"], bool):
        raise ValueError("title.show: must be true or false")
    if not isinstance(title["text"], str):
        raise ValueError("title.text: must be text")
    text = clean_text(title["text"])
    if len(text) > TITLE_MAX_CHARS:
        raise ValueError(f"title.text: at most {TITLE_MAX_CHARS} characters")
    out["title"] = {"show": title["show"], "text": text,
                    "seconds": _number("title.seconds", title["seconds"], *TITLE_SECONDS_RANGE)}

    out["skip"] = _photo_ids("skip", s["skip"])
    durations = s["durations"]
    if not isinstance(durations, dict):
        raise ValueError("durations: must be an object")
    if len(durations) > MAX_IDS:
        raise ValueError("durations: too many photo ids")
    out["durations"] = {}
    for pid, value in durations.items():
        if not isinstance(pid, str) or not _PHOTO_ID.match(pid):
            raise ValueError("durations: not a photo id")
        out["durations"][pid] = _number(f"durations.{pid}", value, *SECONDS_RANGE)
    return out


def _side(w: float, h: float) -> int:
    return (w > h) - (w < h)  # 1 landscape, -1 portrait, 0 square


def resolution_for(fmt) -> str | None:
    """The video size for a screen album (format unit "px"), so its movie fits the screen the album was made for: the
    size with the page's exact pixels, else the closest in shape on the same side of square (landscape, portrait or
    square), a tie going to the closest pixel count, then to RESOLUTIONS order. None for a print album (mm) or a
    format without a usable page size. web/slideshow.js resolutionFor() is the same rule."""
    if not isinstance(fmt, dict) or fmt.get("unit") != "px" or not isinstance(fmt.get("page"), dict):
        return None
    w, h = fmt["page"].get("w"), fmt["page"].get("h")
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v <= 0 for v in (w, h)):
        return None
    best_key, best = None, None
    for key, (rw, rh) in RESOLUTIONS.items():
        if (rw, rh) == (w, h):
            return key
        if _side(rw, rh) != _side(w, h):
            continue
        shape, size = abs(math.log(w * rh / (h * rw))), abs(math.log(w * h / (rw * rh)))
        if best is None or shape < best[0] - 1e-9 or (shape <= best[0] + 1e-9 and size < best[1] - 1e-9):
            best_key, best = key, (shape, size)
    return best_key


def default_settings(project: dict | None) -> dict:
    """The settings of an album that has none saved: DEFAULTS, except that a screen album's movie is sized for its
    own screen (resolution_for). Nothing extra is stored: the first save keeps whatever the picker then shows."""
    fmt = project.get("format") if isinstance(project, dict) else None
    resolution = resolution_for(fmt)
    return validate_settings({"resolution": resolution} if resolution else {})


# ---------------------------------------------------------------- dates in captions

MONTHS = {
    "ro": ("ianuarie", "februarie", "martie", "aprilie", "mai", "iunie", "iulie", "august", "septembrie",
           "octombrie", "noiembrie", "decembrie"),
    "en": ("January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
           "November", "December"),
}


def _lang(lang) -> str:
    return lang if lang in MONTHS else "ro"


def _parse_taken(taken) -> datetime | None:
    if not isinstance(taken, str) or not taken:
        return None
    try:
        return datetime.fromisoformat(taken)
    except ValueError:
        return None


DATE_PRECISIONS = ("day", "month", "year")


def _precision(dt: datetime, source, prec=None) -> str:
    """'day', 'month' or 'year'. The photo's own date_prec when it has one (v0.4 indexes, date fixes). Without it (an
    index from v0.3) a date read from a folder name is a placeholder (dates.taken_from_folder): the 15th at 12:00
    stands for a month, 1 July at 12:00 for a year; showing that day would be invented. web/slideshow.js
    (datePrecision) keeps the same rule: test_video's PreviewParityTest compares them."""
    if prec in DATE_PRECISIONS:
        return prec
    if source == "folder" and (dt.hour, dt.minute, dt.second) == (12, 0, 0):
        if dt.day == 15:
            return "month"
        if (dt.month, dt.day) == (7, 1):
            return "year"
    return "day"


def format_date(taken, source, lang: str, prec=None) -> str | None:
    """'14 iulie 2024' / '14 July 2024'; 'iulie 2019' or '2019' when the date only knows the month or year (`prec`,
    the photo's date_prec, or the placeholder rule of _precision)."""
    dt = _parse_taken(taken)
    if dt is None:
        return None
    month = MONTHS[_lang(lang)][dt.month - 1]
    prec = _precision(dt, source, prec)
    if prec == "year":
        return str(dt.year)
    if prec == "month":
        return f"{month} {dt.year}"
    return f"{dt.day} {month} {dt.year}"


def format_range(first: datetime, last: datetime, lang: str) -> str:
    """The title card's span: '14 iulie 2024', 'iulie 2024', 'iulie – septembrie 2024', 'iulie 2023 – martie 2024'."""
    months = MONTHS[_lang(lang)]
    if first.date() == last.date():
        return f"{first.day} {months[first.month - 1]} {first.year}"
    if (first.year, first.month) == (last.year, last.month):
        return f"{months[first.month - 1]} {first.year}"
    if first.year == last.year:
        return f"{months[first.month - 1]} – {months[last.month - 1]} {first.year}"
    return f"{months[first.month - 1]} {first.year} – {months[last.month - 1]} {last.year}"


def _library_names(project: dict) -> dict[str, str]:
    names = {}
    libs = project.get("libraries")
    if isinstance(libs, list):
        for lib in libs:
            if isinstance(lib, dict) and isinstance(lib.get("path"), str):
                names[str(lib.get("key", ""))] = os.path.basename(lib["path"].rstrip("/\\")) or lib["path"]
    elif isinstance(project.get("library"), str):
        names[""] = os.path.basename(project["library"].rstrip("/\\")) or project["library"]
    return names


def _folder_name(photo: dict, lib_names: dict[str, str]) -> str:
    folder = str(photo.get("folder") or "").replace("\\", "/").rstrip("/")
    if folder:
        return folder.rsplit("/", 1)[-1]
    return lib_names.get(str(photo.get("lib", "")), "")


def caption_for(photo: dict, mode: str, lang: str, lib_names: dict[str, str]) -> str | None:
    if mode == "none":
        return None
    parts = []
    date = format_date(photo.get("taken"), photo.get("date_source"), lang, photo.get("date_prec"))
    if date:
        parts.append(date)
    if mode == "date_folder":
        folder = clean_text(_folder_name(photo, lib_names))
        if folder:
            parts.append(folder)
    return " · ".join(parts) or None


# ---------------------------------------------------------------- timeline

KEN_BURNS_ZOOM = 1.12
# Where the Ken Burns zoom ends inside the starting rectangle (0 = left/top, 1 = right/bottom): eight directions,
# picked per photo from a hash of its id so a video looks the same every time it is made.
KEN_BURNS_ANCHORS = ((0.0, 0.0), (0.5, 0.0), (1.0, 0.0), (1.0, 0.5), (1.0, 1.0), (0.5, 1.0), (0.0, 1.0), (0.0, 0.5))


def ease(p: float) -> float:
    """Ease-in-out-sine on 0..1."""
    return -(math.cos(math.pi * p) - 1) / 2


# Clockwise rotation -> Pillow transpose (Pillow's ROTATE_* turn counter-clockwise); the same table as render.py.
_ROTATE_CW = {
    90: Image.Transpose.ROTATE_270,
    180: Image.Transpose.ROTATE_180,
    270: Image.Transpose.ROTATE_90,
}


def _norm_rot(rot) -> int:
    """0/90/180/270 from whatever a cell holds (a bad value is 0, like the print export)."""
    if isinstance(rot, bool):
        return 0
    try:
        value = float(rot)
    except (TypeError, ValueError):
        return 0
    if not math.isfinite(value):
        return 0
    return int(round(value / 90.0)) * 90 % 360


def _rotations(project: dict) -> dict[str, int]:
    """photo id -> the clockwise turn of the album cell it sits in (first placement wins, like the clip order).
    `rot` is one value per cell; a list (one per photo of a 2-photo cell) is accepted too, as in render.py."""
    out: dict[str, int] = {}
    for page in project.get("pages") or []:
        slots = page.get("slots") if isinstance(page, dict) else None
        for cell in slots or []:
            if not isinstance(cell, dict) or not isinstance(cell.get("photos"), list):
                continue
            rot = cell.get("rot", 0)
            for i, pid in enumerate(cell["photos"]):
                if isinstance(pid, str) and pid not in out:
                    value = (rot[i] if i < len(rot) else 0) if isinstance(rot, (list, tuple)) else rot
                    out[pid] = _norm_rot(value)
    return out


def turn(img: Image.Image, rot) -> Image.Image:
    """`img` turned clockwise by rot degrees (a new image; the loader's cached one is never changed)."""
    rot = _norm_rot(rot)
    return img.transpose(_ROTATE_CW[rot]) if rot in _ROTATE_CW else img


def _ordered_ids(project: dict, photos: dict, order: str) -> list[str]:
    ids = []
    for page in project.get("pages") or []:
        slots = page.get("slots") if isinstance(page, dict) else None
        for cell in slots or []:
            if isinstance(cell, dict) and isinstance(cell.get("photos"), list):
                ids.extend(p for p in cell["photos"] if isinstance(p, str))
    ids = list(dict.fromkeys(ids))
    if order == "date":
        from .layout import sort_ids
        return sort_ids(photos, ids)
    return ids


def _dims(photo) -> tuple[float, float] | None:
    if not isinstance(photo, dict):
        return None
    w, h = photo.get("w"), photo.get("h")
    if isinstance(w, bool) or isinstance(h, bool) or not isinstance(w, (int, float)) or not isinstance(h, (int, float)):
        return None
    if not (w > 0 and h > 0 and math.isfinite(w) and math.isfinite(h)):
        return None
    return float(w), float(h)


def _r(v: float) -> float:
    return round(v, 2)


def ken_burns(photo_id: str, w: float, h: float, frame_w: int, frame_h: int, fit: str, motion: str):
    """(from, to) crop rectangles [x, y, w, h] in the photo's upright pixels.

    fill: the largest centred rectangle with the frame's aspect (what a cover crop shows). fit_blur / fit_black:
    the whole photo (it is drawn contained in the frame). Ken Burns ends on that rectangle shrunk by
    KEN_BURNS_ZOOM, pushed towards the anchor the photo id's hash picks."""
    if fit == "fill":
        aspect = frame_w / frame_h
        if w / h > aspect:
            bw, bh = h * aspect, h
        else:
            bw, bh = w, w / aspect
    else:
        bw, bh = w, h
    bx, by = (w - bw) / 2, (h - bh) / 2
    start = [_r(bx), _r(by), _r(bw), _r(bh)]
    if motion != "kenburns":
        return start, list(start)
    ax, ay = KEN_BURNS_ANCHORS[int(hashlib.sha1(photo_id.encode("utf-8")).hexdigest()[:8], 16)
                               % len(KEN_BURNS_ANCHORS)]
    tw, th = bw / KEN_BURNS_ZOOM, bh / KEN_BURNS_ZOOM
    return start, [_r(bx + (bw - tw) * ax), _r(by + (bh - th) * ay), _r(tw), _r(th)]


def _ms(seconds: float) -> int:
    return int(round(seconds * 1000))


def timeline(project: dict, photos: dict, settings: dict | None = None, lang: str | None = None) -> dict:
    """The whole video as plain data (see the module docstring for the timing rule). Pure and deterministic.

    Extras beyond SPEC §11.3, needed to draw it without the settings: "fit"; each clip's photo size "w"/"h";
    each transition's "out"/"in" (clip indexes, -1 = the title card). "title" is null when it is hidden or there
    is no photo to show. settings None = the album's defaults (default_settings)."""
    s = validate_settings(settings) if settings is not None else default_settings(project)
    lang = _lang(lang or project.get("lang_names"))
    width, height = RESOLUTIONS[s["resolution"]]
    photos = photos if isinstance(photos, dict) else {}
    skip = set(s["skip"])
    ids = [i for i in _ordered_ids(project, photos, s["order"]) if i not in skip and _dims(photos.get(i))]
    lib_names = _library_names(project)
    rotations = _rotations(project)

    segments: list[tuple[str | None, int]] = []  # (photo id or None for the title, duration ms)
    show_title = s["title"]["show"] and bool(ids)
    if show_title:
        segments.append((None, _ms(s["title"]["seconds"])))
    segments += [(i, _ms(s["durations"].get(i, s["seconds"]))) for i in ids]
    trans_ms = _ms(s["transition_seconds"]) if s["transition"] != "none" else 0
    offset = 1 if show_title else 0

    clips, transitions, title = [], [], None
    start = end = 0
    for k, (pid, dur) in enumerate(segments):
        if k:
            overlap = min(trans_ms, segments[k - 1][1] // 2, dur // 2)
            start = end - overlap
            if overlap > 0:
                transitions.append({"at": start / 1000, "seconds": overlap / 1000, "type": s["transition"],
                                    "out": k - 1 - offset, "in": k - offset})
        end = start + dur
        if pid is None:
            continue
        photo = photos[pid]
        w, h = _dims(photo)
        rot = rotations.get(pid, 0)
        if rot % 180:
            w, h = h, w  # the photo as the album shows it: turned first, then cropped
        rect_from, rect_to = ken_burns(pid, w, h, width, height, s["fit"], s["motion"])
        clips.append({"photo": pid, "start": start / 1000, "end": end / 1000, "from": rect_from, "to": rect_to,
                      "caption": caption_for(photo, s["captions"], lang, lib_names), "w": w, "h": h, "rot": rot})

    if show_title:
        dated = [d for d in (_parse_taken(photos[i].get("taken")) for i in ids) if d is not None]
        subtitle = format_range(min(dated), max(dated), lang) if dated else ""
        text = s["title"]["text"] or clean_text(str(project.get("name") or ""))
        title = {"text": text, "subtitle": subtitle, "start": 0.0, "end": segments[0][1] / 1000,
                 "photo": ids[0], "rot": rotations.get(ids[0], 0)}
    return {"width": width, "height": height, "fps": s["fps"], "duration": end / 1000, "fit": s["fit"],
            "clips": clips, "transitions": transitions, "title": title}


def frame_count(tl: dict) -> int:
    return max(0, int(round(float(tl.get("duration") or 0) * int(tl.get("fps") or 0))))


# ---------------------------------------------------------------- fonts

def _font_dirs() -> list[str]:
    if sys.platform == "darwin":
        return ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts"]
    if sys.platform == "win32":
        return [os.path.join(os.environ.get("WINDIR") or r"C:\Windows", "Fonts")]
    return ["/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/dejavu", "/usr/share/fonts/TTF",
            "/usr/share/fonts/truetype/liberation", "/usr/share/fonts/liberation", "/usr/share/fonts/noto",
            "/usr/share/fonts/truetype/noto"]


# (file name, face style inside a collection or None). Fonts that ship with the OS only; nothing is downloaded.
FONT_CANDIDATES = {
    "serif": [("Georgia.ttf", None), ("georgia.ttf", None), ("Palatino.ttc", "Regular"), ("pala.ttf", None),
              ("DejaVuSerif.ttf", None), ("LiberationSerif-Regular.ttf", None), ("NotoSerif-Regular.ttf", None)],
    "sans": [("Avenir Next.ttc", "Regular"), ("HelveticaNeue.ttc", "Regular"), ("segoeui.ttf", None),
             ("arial.ttf", None), ("Arial.ttf", None), ("DejaVuSans.ttf", None),
             ("LiberationSans-Regular.ttf", None), ("NotoSans-Regular.ttf", None)],
    "sans_medium": [("Avenir Next.ttc", "Medium"), ("HelveticaNeue.ttc", "Medium"), ("seguisb.ttf", None),
                    ("segoeui.ttf", None), ("arial.ttf", None), ("Arial.ttf", None), ("DejaVuSans.ttf", None),
                    ("LiberationSans-Regular.ttf", None), ("NotoSans-Regular.ttf", None)],
}
_NEEDED_GLYPHS = "ăâîșțĂÂÎȘȚ–·…"
# FreeType faces are not safe to rasterise from two threads at once, and clips are prepared on worker threads (and
# preview frames on request threads): all text drawing goes through this lock. It runs once per clip, so it costs
# nothing measurable.
_TEXT_LOCK = threading.Lock()


def _glyph(font, ch: str) -> bytes:
    im = Image.new("L", (64, 64))
    ImageDraw.Draw(im).text((8, 8), ch, font=font, fill=255)
    return im.tobytes()


def _covers(font) -> bool:
    """True when the font draws every Romanian letter (a missing glyph renders like an unassigned code point)."""
    missing = _glyph(font, "\ue000")
    return all(_glyph(font, ch) != missing for ch in _NEEDED_GLYPHS)


@lru_cache(maxsize=None)
def _font_source(role: str) -> tuple[str, int] | None:
    for name, style in FONT_CANDIDATES[role]:
        for folder in _font_dirs():
            path = os.path.join(folder, name)
            if not os.path.isfile(path):
                continue
            try:
                index = 0
                if style is not None:
                    for i in range(64):
                        try:
                            if ImageFont.truetype(path, 24, index=i).getname()[1] == style:
                                index = i
                                break
                        except OSError:
                            break
                font = ImageFont.truetype(path, 24, index=index)
                if _covers(font):
                    return path, index
            except OSError as exc:
                log.debug("font %s unusable: %s", path, exc)
    log.warning("no system font for %s found; using Pillow's built-in font", role)
    return None


@lru_cache(maxsize=64)
def get_font(role: str, size: int):
    size = max(6, int(size))
    src = _font_source(role)
    if src is not None:
        try:
            return ImageFont.truetype(src[0], size, index=src[1])
        except OSError as exc:
            log.warning("font %s failed: %s", src[0], exc)
    return ImageFont.load_default(size)


def _ellipsize(text: str, font, max_width: float) -> str:
    if font.getlength(text) <= max_width:
        return text
    while text and font.getlength(text.rstrip() + "…") > max_width:
        text = text[:-1]
    return (text.rstrip() + "…") if text else ""


def _wrap(text: str, font, max_width: float) -> list[str]:
    lines, line = [], ""
    for word in text.split():
        trial = f"{line} {word}" if line else word
        if font.getlength(trial) <= max_width or not line:
            line = trial
        else:
            lines.append(line)
            line = word
    if line:
        lines.append(line)
    return lines


# ---------------------------------------------------------------- drawing

PLACEHOLDER_RGB = (34, 32, 30)
TITLE_BG_RGB = (22, 19, 15)
BLUR_FACTOR = 0.03          # blur sigma as a share of min(W, H)
BLUR_BG_SCALE = 1.1         # fit_blur background enlargement (hides the blurred edges)
BLUR_BG_BRIGHTNESS = 0.55
TITLE_BG_BRIGHTNESS = 0.35
CAPTION_SIZE = 0.03         # share of min(W, H)
CAPTION_LEFT = 0.05         # share of W
CAPTION_BOTTOM = 0.06       # share of H
CAPTION_OPACITY = 0.92
SHADOW_OPACITY = 0.6
ZOOM_TRANSITION_FROM = 1.08


def _cover_box(w: float, h: float, aspect: float, enlarge: float = 1.0) -> tuple[float, float, float, float]:
    """The centred region of a w×h image that covers a frame of the given aspect, shrunk by `enlarge`."""
    if w / h > aspect:
        bw, bh = h * aspect, h
    else:
        bw, bh = w, w / aspect
    bw, bh = bw / enlarge, bh / enlarge
    return (w - bw) / 2, (h - bh) / 2, (w + bw) / 2, (h + bh) / 2


def _blurred_cover(img: Image.Image, width: int, height: int, brightness: float) -> Image.Image:
    """`img` covering the frame, enlarged, blurred and darkened. Blurred at 1/8 size, then scaled up: the same
    picture at a fraction of the cost."""
    sw, sh = max(4, math.ceil(width / 8)), max(4, math.ceil(height / 8))
    small = img.resize((sw, sh), Image.Resampling.BILINEAR,
                       box=_cover_box(img.width, img.height, width / height, BLUR_BG_SCALE), reducing_gap=2.0)
    small = small.filter(ImageFilter.GaussianBlur(BLUR_FACTOR * min(width, height) / 8))
    small = small.point(lambda v: int(v * brightness + 0.5))
    return small.resize((width, height), Image.Resampling.BICUBIC)


class _Text:
    """Text drawn as two masks (soft shadow, then the text itself) over a region of the frame. Masks composite
    correctly (no dark fringes, unlike drawing white text onto a transparent RGBA layer)."""

    def __init__(self, box, shadow: Image.Image, text: Image.Image):
        self.box, self.shadow, self.text = box, shadow, text

    def draw_on(self, frame: Image.Image) -> None:
        frame.paste((0, 0, 0), self.box, self.shadow)
        frame.paste((255, 255, 255), self.box, self.text)


def _caption_text(text: str, width: int, height: int) -> _Text | None:
    size = max(6, round(CAPTION_SIZE * min(width, height)))
    font = get_font("sans_medium", size)
    left, bottom = round(CAPTION_LEFT * width), height - round(CAPTION_BOTTOM * height)
    text = _ellipsize(text, font, width - 2 * left)
    if not text:
        return None
    sigma, offset = 0.125 * size, max(1, round(0.06 * size))
    l, t, r, b = font.getbbox(text, anchor="ld")
    pad = math.ceil(3 * sigma) + offset
    x0, y0 = max(0, left + int(l) - pad), max(0, bottom + int(t) - pad)
    x1, y1 = min(width, left + math.ceil(r) + pad), min(height, bottom + math.ceil(b) + pad)
    if x1 <= x0 or y1 <= y0:
        return None
    text_mask = Image.new("L", (x1 - x0, y1 - y0), 0)
    ImageDraw.Draw(text_mask).text((left - x0, bottom - y0), text, font=font, fill=255, anchor="ld")
    shadow = Image.new("L", text_mask.size, 0)
    shadow.paste(text_mask, (0, offset))
    shadow = shadow.filter(ImageFilter.GaussianBlur(sigma)).point(lambda v: int(v * SHADOW_OPACITY + 0.5))
    text_mask = text_mask.point(lambda v: int(v * CAPTION_OPACITY + 0.5))
    return _Text((x0, y0, x1, y1), shadow, text_mask)


def _title_text(title: str, subtitle: str, width: int, height: int) -> _Text:
    """The title card's lettering: the album name in a serif (at most two lines, shrunk to fit), a short rule and
    the date range in spaced capitals, all centred as one block."""
    unit = min(width, height)
    max_w = 0.8 * width
    size = max(8, round(0.07 * unit))
    floor = max(8, round(0.035 * unit))
    while True:
        font = get_font("serif", size)
        lines = _wrap(title, font, max_w)
        if (len(lines) <= 2 and all(font.getlength(x) <= max_w for x in lines)) or size <= floor:
            break
        size = max(floor, int(size * 0.92))
    if len(lines) > 2:
        lines = [lines[0], " ".join(lines[1:])]
    lines = [_ellipsize(x, font, max_w) for x in lines]
    line_h = round(size * 1.2)

    sub = subtitle.upper()
    sub_font = get_font("sans", max(6, round(0.026 * unit)))
    sub_size = sub_font.size
    tracking = 0.18 * sub_size
    gap, rule_h = round(0.024 * unit), max(1, round(unit / 540))
    rule_w = round(0.06 * unit)
    block_h = line_h * len(lines) + ((2 * gap + rule_h + round(sub_size * 1.2)) if sub else 0)
    y = (height - block_h) / 2

    mask = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(mask)
    for line in lines:
        draw.text((width / 2, y + line_h / 2), line, font=font, fill=255, anchor="mm")
        y += line_h
    if sub:
        y += gap
        draw.rectangle([round((width - rule_w) / 2), round(y), round((width + rule_w) / 2) - 1,
                        round(y) + rule_h - 1], fill=140)
        y += rule_h + gap
        advances = [sub_font.getlength(ch) for ch in sub]
        total = sum(advances) + tracking * (len(sub) - 1)
        if total > 0.9 * width:  # very long range on a narrow (vertical) frame: drop the tracking
            tracking = 0.0
            total = sum(advances)
        x = (width - total) / 2
        cy = y + round(sub_size * 1.2) / 2
        for ch, adv in zip(sub, advances):
            draw.text((x, cy), ch, font=sub_font, fill=204, anchor="lm")
            x += adv + tracking
    shadow = mask.filter(ImageFilter.GaussianBlur(0.012 * unit)).point(lambda v: int(v * 0.5 + 0.5))
    return _Text((0, 0, width, height), shadow, mask)


class _Segment:
    __slots__ = ("kind", "start", "end", "clip", "title")

    def __init__(self, kind, start, end, clip=None, title=None):
        self.kind, self.start, self.end, self.clip, self.title = kind, start, end, clip, title


class _Layer:
    """One segment prepared for drawing: everything that does not change from frame to frame."""

    def __init__(self):
        self.static: Image.Image | None = None   # the whole layer when it never changes
        self.source: Image.Image | None = None   # the photo region, prescaled (Ken Burns)
        # photo px -> source px: X = x * ax - cx * kx (cx, cy: crop origin in loaded px; kx, ky: prescale)
        self.map = (0.0, 0.0, 1.0, 1.0, 1.0, 1.0)  # (cx, cy, ax, ay, kx, ky)
        self.background: Image.Image | None = None
        self.box = (0, 0, 0, 0)                  # where the photo goes in the frame (x, y, w, h)
        self.caption: _Text | None = None


class Renderer:
    """Draws a timeline. Thread-safe: frames may be rendered concurrently once created. The loader is only ever
    called by one thread at a time."""

    def __init__(self, tl: dict, loader, width: int | None = None):
        self.tl = tl
        self.loader = loader
        W, H = int(tl["width"]), int(tl["height"])
        if width and int(width) < W:
            width = max(16, int(width) // 2 * 2)
            H = max(16, round(width * H / W / 2) * 2)
            W = width
        self.W, self.H = W, H
        self.fit = tl.get("fit", "fill")
        self.duration = float(tl.get("duration") or 0)
        self.segments: list[_Segment] = []
        title = tl.get("title")
        if isinstance(title, dict):
            self.segments.append(_Segment("title", float(title["start"]), float(title["end"]), title=title))
        offset = len(self.segments)
        for clip in tl.get("clips") or []:
            self.segments.append(_Segment("clip", float(clip["start"]), float(clip["end"]), clip=clip))
        self.starts = [s.start for s in self.segments]
        self.transition_into: dict[int, dict] = {}
        for tr in tl.get("transitions") or []:
            seg = tr.get("in", None)
            if isinstance(seg, int):
                seg += offset
            else:  # a timeline without "in": the segment that starts at the transition
                seg = next((i for i, s in enumerate(self.segments) if abs(s.start - float(tr["at"])) < 1e-6), None)
            if seg is not None and 0 < seg < len(self.segments):
                self.transition_into[seg] = tr
        self.missing: set[str] = set()
        self._black = Image.new("RGB", (W, H), (0, 0, 0))
        self._layers: dict[int, _Layer] = {}
        self._building: dict[int, threading.Lock] = {}
        self._lock = threading.Lock()
        self._load_lock = threading.Lock()

    # ----- preparing

    def _load(self, photo_id: str, max_side: int) -> Image.Image | None:
        with self._load_lock:
            try:
                img = self.loader(photo_id, max(16, int(max_side)))
                if img.mode != "RGB":
                    img = img.convert("RGB")
                img.load()
                return img
            except Exception as exc:  # unreadable/missing photo: the clip shows a placeholder, the video goes on
                log.warning("video: photo %s could not be loaded: %s: %s", photo_id, type(exc).__name__,
                            str(exc)[:200])
                self.missing.add(photo_id)
                return None

    def layer(self, k: int) -> _Layer:
        layer = self._layers.get(k)
        if layer is not None:
            return layer
        with self._lock:
            building = self._building.setdefault(k, threading.Lock())
        with building:  # one thread builds, the others wait for it
            layer = self._layers.get(k)
            if layer is None:
                seg = self.segments[k]
                layer = self._build_title(seg.title) if seg.kind == "title" else self._build_clip(seg.clip)
                self._layers[k] = layer
        return layer

    def _build_title(self, title: dict) -> _Layer:
        layer = _Layer()
        W, H = self.W, self.H
        img = self._load(title["photo"], 640) if title.get("photo") else None
        if img is not None:
            img = turn(img, title.get("rot"))
        frame = _blurred_cover(img, W, H, TITLE_BG_BRIGHTNESS) if img is not None \
            else Image.new("RGB", (W, H), TITLE_BG_RGB)
        with _TEXT_LOCK:
            text = _title_text(str(title.get("text") or ""), str(title.get("subtitle") or ""), W, H)
        text.draw_on(frame)
        layer.static = frame
        return layer

    def _build_clip(self, clip: dict) -> _Layer:
        layer = _Layer()
        W, H = self.W, self.H
        pw, ph = float(clip["w"]), float(clip["h"])
        if self.fit == "fill":
            bx, by, bw, bh = 0, 0, W, H
        else:
            scale = min(W / pw, H / ph)
            bw, bh = max(1, round(pw * scale)), max(1, round(ph * scale))
            bx, by = (W - bw) // 2, (H - bh) // 2
        layer.box = (bx, by, bw, bh)
        if clip.get("caption"):
            with _TEXT_LOCK:
                layer.caption = _caption_text(str(clip["caption"]), W, H)

        fr, to = [float(v) for v in clip["from"]], [float(v) for v in clip["to"]]
        ux0, uy0 = max(0.0, min(fr[0], to[0])), max(0.0, min(fr[1], to[1]))
        ux1, uy1 = min(pw, max(fr[0] + fr[2], to[0] + to[2])), min(ph, max(fr[1] + fr[3], to[1] + to[3]))
        if ux1 - ux0 < 1 or uy1 - uy0 < 1:
            ux0, uy0, ux1, uy1 = 0.0, 0.0, pw, ph
        # Output px per photo px at the most zoomed moment: the source must hold that much detail, no more.
        need = max(bw / max(1e-6, min(fr[2], to[2])), bh / max(1e-6, min(fr[3], to[3])))
        img = self._load(clip["photo"], math.ceil(max(pw, ph) * min(1.0, need)) + 2)
        if img is not None:
            img = turn(img, clip.get("rot"))  # pw x ph (and from/to) are the turned photo's size
        if img is None:
            frame = Image.new("RGB", (W, H), PLACEHOLDER_RGB)
            if layer.caption:
                layer.caption.draw_on(frame)
            layer.static = frame
            return layer

        sx, sy = img.width / pw, img.height / ph
        crop = (ux0 * sx, uy0 * sy, min(img.width, ux1 * sx), min(img.height, uy1 * sy))
        tw, th = max(1, math.ceil((ux1 - ux0) * need)), max(1, math.ceil((uy1 - uy0) * need))
        if tw < (crop[2] - crop[0]) * 0.98:
            source = img.resize((tw, th), Image.Resampling.BICUBIC, box=crop, reducing_gap=2.0)
        else:
            crop = (math.floor(crop[0]), math.floor(crop[1]), math.ceil(crop[2]), math.ceil(crop[3]))
            source = img.crop(crop)
        source.load()
        kx, ky = source.width / (crop[2] - crop[0]), source.height / (crop[3] - crop[1])
        layer.source = source
        layer.map = (crop[0], crop[1], sx * kx, sy * ky, kx, ky)  # see _Layer.map
        if self.fit == "fit_blur":
            layer.background = _blurred_cover(img, W, H, BLUR_BG_BRIGHTNESS)
        elif self.fit == "fit_black":
            layer.background = self._black
        if fr == to:
            layer.static = self._draw_clip(layer, fr)
            layer.source = None  # not needed any more
        return layer

    # ----- drawing

    def _draw_clip(self, layer: _Layer, rect) -> Image.Image:
        cx, cy, ax, ay, kx, ky = layer.map
        src = layer.source
        x0 = min(max(0.0, rect[0] * ax - cx * kx), src.width - 1.0)
        y0 = min(max(0.0, rect[1] * ay - cy * ky), src.height - 1.0)
        x1 = min(float(src.width), max(x0 + 1.0, (rect[0] + rect[2]) * ax - cx * kx))
        y1 = min(float(src.height), max(y0 + 1.0, (rect[1] + rect[3]) * ay - cy * ky))
        bx, by, bw, bh = layer.box
        photo = src.resize((bw, bh), Image.Resampling.BILINEAR, box=(x0, y0, x1, y1))
        if layer.background is None:
            frame = photo
        else:
            frame = layer.background.copy()
            frame.paste(photo, (bx, by))
        if layer.caption:
            layer.caption.draw_on(frame)
        return frame

    def layer_frame(self, k: int, t: float) -> Image.Image:
        """Segment k alone at time t. May return a cached image: never modify it."""
        layer = self.layer(k)
        if layer.static is not None:
            return layer.static
        seg = self.segments[k]
        span = seg.end - seg.start
        e = ease(min(1.0, max(0.0, (t - seg.start) / span)) if span > 0 else 0.0)
        fr, to = seg.clip["from"], seg.clip["to"]
        return self._draw_clip(layer, [float(a) + (float(b) - float(a)) * e for a, b in zip(fr, to)])

    def active(self, t: float) -> list[int]:
        i = bisect_right(self.starts, t) - 1
        return [k for k in (i - 1, i) if k >= 0 and self.segments[k].start <= t < self.segments[k].end]

    def frame(self, t: float) -> Image.Image:
        """The video at time t (seconds). May return a cached image: never modify it."""
        if not self.segments:
            return self._black
        t = min(max(0.0, float(t)), max(0.0, self.duration - 1e-6))
        ks = self.active(t)
        if not ks:
            return self._black
        if len(ks) == 1:
            return self.layer_frame(ks[0], t)
        a, b = ks
        tr = self.transition_into.get(b)
        if tr is None or float(tr["seconds"]) <= 0:
            return self.layer_frame(b, t)
        q = min(1.0, max(0.0, (t - float(tr["at"])) / float(tr["seconds"])))
        kind = tr.get("type")
        W, H = self.W, self.H
        if kind == "fade_black":
            if q < 0.5:
                return Image.blend(self._black, self.layer_frame(a, t), 1 - 2 * q)
            return Image.blend(self._black, self.layer_frame(b, t), 2 * q - 1)
        if kind == "slide":
            dx = round(W * ease(q))
            out = Image.new("RGB", (W, H))
            if dx < W:
                out.paste(self.layer_frame(a, t).crop((dx, 0, W, H)), (0, 0))
            if dx > 0:
                out.paste(self.layer_frame(b, t).crop((0, 0, dx, H)), (W - dx, 0))
            return out
        img_a, img_b = self.layer_frame(a, t), self.layer_frame(b, t)
        if kind == "zoom":
            s = ZOOM_TRANSITION_FROM - (ZOOM_TRANSITION_FROM - 1.0) * ease(q)
            hw, hh = W / (2 * s), H / (2 * s)
            img_b = img_b.resize((W, H), Image.Resampling.BILINEAR, box=(W / 2 - hw, H / 2 - hh, W / 2 + hw, H / 2 + hh))
        return Image.blend(img_a, img_b, q)  # crossfade (and the fade-in half of zoom)

    def evict_before(self, t: float) -> None:
        """Drop the prepared layers of segments that ended before t (sequential rendering)."""
        for k in list(self._layers):  # list() of a dict is atomic under the GIL; workers may be inserting
            if self.segments[k].end <= t:
                self._layers.pop(k, None)


def render_frame(tl: dict, t: float, loader, width: int | None = None) -> Image.Image:
    """One frame of the timeline at t seconds, as an RGB image of the timeline's size (or `width` wide, the
    aspect kept, both sides even). Photos that cannot be loaded show as a dark placeholder."""
    return Renderer(tl, loader, width).frame(t).copy()


def cached_loader(loader, maxsize: int = 12):
    """A thread-safe LRU around a loader, keyed by (photo id, max side): for repeated single-frame renders."""
    cache: OrderedDict = OrderedDict()
    lock = threading.Lock()

    def load(photo_id: str, max_side: int):
        key = (photo_id, int(max_side))
        with lock:
            if key in cache:
                cache.move_to_end(key)
                return cache[key]
        img = loader(photo_id, max_side)
        with lock:
            cache[key] = img
            cache.move_to_end(key)
            while len(cache) > maxsize:
                cache.popitem(last=False)
        return img
    return load


# ---------------------------------------------------------------- encoding

class VideoError(Exception):
    """A video that cannot be made. `key` is a stable message key: no_photos, no_encoder, write_failed,
    cancelled."""

    def __init__(self, key: str, detail: str = ""):
        super().__init__(f"{key}: {detail}" if detail else key)
        self.key = key
        self.detail = detail or key


class Cancelled(VideoError):
    def __init__(self):
        super().__init__("cancelled")


def encoder_candidates() -> list[str]:
    """SPEC §11.3 order: the platform's hardware encoder, then libx264, then MPEG-4 part 2."""
    if sys.platform == "darwin":
        return ["h264_videotoolbox", "libx264", "mpeg4"]
    if sys.platform == "win32":
        return ["h264_mf", "libx264", "mpeg4"]
    return ["libx264", "mpeg4"]


def _bit_rate(width: int, height: int, fps: int) -> int:
    """~0.2 bits per pixel per frame: 1080p30 ≈ 12 Mb/s, 4K30 ≈ 50 Mb/s; generous for photos that move."""
    return int(min(80_000_000, max(1_000_000, width * height * fps * 0.2)))


def _encoder_config(name: str, width: int, height: int, fps: int) -> tuple[dict, int | None]:
    """(codec options, bit rate or None)."""
    if name == "libx264":
        return {"crf": "20", "preset": "medium", "profile": "high"}, None
    if name == "h264_videotoolbox":
        return {"profile": "high", "allow_sw": "1"}, _bit_rate(width, height, fps)
    if name == "mpeg4":
        return {}, int(_bit_rate(width, height, fps) * 1.5)
    return {}, _bit_rate(width, height, fps)  # h264_mf and anything else: bit rate only


def _pix_fmt(codec) -> str:
    formats = [f.name for f in (codec.video_formats or ())]
    if not formats or "yuv420p" in formats:
        return "yuv420p"
    return "nv12" if "nv12" in formats else formats[0]


def _configure(cc, name: str, width: int, height: int, fps: int) -> None:
    options, bit_rate = _encoder_config(name, width, height, fps)
    cc.width, cc.height = width, height
    cc.pix_fmt = _pix_fmt(cc.codec)
    cc.time_base = Fraction(1, fps)
    cc.framerate = Fraction(fps, 1)
    cc.gop_size = fps * 2  # a key frame every 2 s keeps seeking quick
    if bit_rate:
        cc.bit_rate = bit_rate
    # BT.709, limited range: what players assume for HD; tagged so none of them guesses.
    cc.colorspace = 1
    cc.color_primaries = 1
    cc.color_trc = 1
    cc.color_range = 1
    cc.options = options


_probe_cache: dict[tuple, bool] = {}
_probe_lock = threading.Lock()


def _encoder_works(name: str, width: int, height: int, fps: int) -> bool:
    """Opens the encoder and encodes one frame: a listed encoder can still be unusable (no GPU in a VM, a
    Media Foundation encoder that refuses the size)."""
    key = (name, width, height, fps)
    with _probe_lock:
        if key in _probe_cache:
            return _probe_cache[key]
    import av
    ok = False
    try:
        cc = av.CodecContext.create(name, "w")
        _configure(cc, name, width, height, fps)
        cc.open()
        frame = av.VideoFrame.from_image(Image.new("RGB", (width, height))).reformat(format=cc.pix_fmt)
        frame.pts = 0
        cc.encode(frame)
        cc.encode(None)
        ok = True
    except Exception as exc:
        log.info("video encoder %s unavailable: %s: %s", name, type(exc).__name__, str(exc)[:200])
    with _probe_lock:
        _probe_cache[key] = ok
    return ok


def pick_encoder(width: int, height: int, fps: int, candidates: list[str] | None = None) -> str:
    import av
    for name in candidates or encoder_candidates():
        try:
            av.codec.Codec(name, "w")
        except Exception:
            continue
        if _encoder_works(name, width, height, fps):
            return name
    raise VideoError("no_encoder", "no H.264 or MPEG-4 encoder could be opened")


def _workers() -> int:
    return max(1, min(4, (os.cpu_count() or 2) - 1))


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        pass
    except OSError as exc:
        log.warning("cannot remove temporary video %s: %s", path, exc)


def render_mp4(tl: dict, loader, dest_path: str, progress=lambda done, total: None,
               cancel: threading.Event | None = None, encoders: list[str] | None = None) -> dict:
    """Render the timeline to an H.264 MP4 (no audio) at dest_path.

    Written to "<dest stem>.tmp-<rand>.mp4" next to it and renamed into place (os.replace: an existing file at
    dest_path is replaced, so the caller picks a free name). Cancel (or any error) removes the temp file and
    leaves dest_path untouched. Returns {"file", "seconds", "frames", "encoder", "size", "missing"}."""
    import av
    from av.video.reformatter import ColorRange, Colorspace

    dest = os.path.abspath(str(dest_path))
    if not dest.lower().endswith(".mp4"):
        raise ValueError("dest_path: must end with .mp4")
    if not tl.get("clips"):
        raise VideoError("no_photos", "the slideshow has no photos")
    cancel = cancel or threading.Event()
    width, height, fps = int(tl["width"]) // 2 * 2, int(tl["height"]) // 2 * 2, int(tl["fps"])
    total = frame_count(tl)
    if total <= 0 or width < 16 or height < 16 or fps <= 0:
        raise VideoError("no_photos", "the slideshow is empty")
    tl = {**tl, "width": width, "height": height}
    encoder = pick_encoder(width, height, fps, encoders)
    renderer = Renderer(tl, loader)

    tmp = f"{os.path.splitext(dest)[0]}.tmp-{secrets.token_hex(4)}.mp4"
    container = None
    pool = ThreadPoolExecutor(max_workers=_workers(), thread_name_prefix="albumist-video")
    try:
        try:
            container = av.open(tmp, "w", format="mp4", options={"movflags": "+faststart"})
            stream = container.add_stream(encoder, rate=fps)
            _configure(stream.codec_context, encoder, width, height, fps)
            stream.time_base = Fraction(1, fps)
            pix = stream.codec_context.pix_fmt
        except (OSError, av.FFmpegError) as exc:
            raise VideoError("write_failed", str(exc)[:200]) from exc

        window = _workers() * 2 + 2
        pending: deque = deque()
        requested: set[int] = set()
        submitted = 0
        last_img = last_vf = None
        tb = Fraction(1, fps)
        for n in range(total):
            while submitted < total and len(pending) < window:
                t_sub = submitted / fps
                # Start preparing the segments coming up in a second, so no frame waits for a photo to decode.
                for k in renderer.active(min(renderer.duration - 1e-6, t_sub + 1.0)):
                    if k not in requested:
                        requested.add(k)
                        pool.submit(renderer.layer, k)
                pending.append(pool.submit(renderer.frame, t_sub))
                submitted += 1
            if cancel.is_set():
                raise Cancelled()
            img = pending.popleft().result()
            if img is last_img:
                vf = last_vf  # a still frame: convert once, encode again with the next timestamp
            else:
                vf = av.VideoFrame.from_image(img).reformat(
                    format=pix, dst_colorspace=Colorspace.ITU709, src_color_range=ColorRange.JPEG,
                    dst_color_range=ColorRange.MPEG, dst_color_trc=1, dst_color_primaries=1)
                last_img, last_vf = img, vf
            vf.pts = n
            vf.time_base = tb
            try:
                for packet in stream.encode(vf):
                    container.mux(packet)
            except (OSError, av.FFmpegError) as exc:
                raise VideoError("write_failed", str(exc)[:200]) from exc
            renderer.evict_before(n / fps)
            progress(n + 1, total)
        try:
            for packet in stream.encode(None):
                container.mux(packet)
            container.close()
            container = None
            size = os.path.getsize(tmp)
            if cancel.is_set():
                raise Cancelled()
            os.replace(tmp, dest)
        except (OSError, av.FFmpegError) as exc:
            raise VideoError("write_failed", str(exc)[:200]) from exc
    except BaseException:
        pool.shutdown(wait=True, cancel_futures=True)
        if container is not None:
            try:
                container.close()
            except Exception as exc:  # the file is being thrown away; say why it could not be closed cleanly
                log.warning("closing the cancelled video failed: %s", exc)
        _remove(tmp)
        raise
    pool.shutdown(wait=True)
    return {"file": dest, "seconds": total / fps, "frames": total, "encoder": encoder, "size": size,
            "missing": sorted(renderer.missing)}
