"""Print-file export (SPEC §3.7, §11.2).

`export_project` turns a project's pages into print-ready JPEGs:

- pockets album: one JPEG per filled slot, the size of the print (slot + 2 x bleed) at the format's dpi; when the
  format follows each photo's orientation (single prints), the print is turned to the photo: a 10x15 comes out
  1181x1772 for a portrait photo and 1772x1181 for a landscape one at 300 dpi;
- photobook: one JPEG per side that holds at least one photo, the page (+ 2 x bleed) on a white background with
  every slot drawn at its x/y;
- screen album (unit "px"): one JPEG per side that holds at least one photo, exactly the page's pixels, slots drawn
  at their pixel x/y on white ("Ecran 001.jpg" / "Screen 001.jpg"); dpi and bleed do not apply.

Photos are found through the album's folders (`libraries`, SPEC §11.1): each photo names its folder by key.

Every photo goes through the same pipeline: opened EXIF-upright, converted to sRGB (from its embedded ICC profile
when it has one, otherwise it is taken to be sRGB already), turned clockwise by the slot's `rot`, then cropped to fill
its rectangle, keeping the part `pos` names ("start" = top/left, "end" = bottom/right of the photo as it lies in the
slot). A slot holding two photos is split along its long side with a 2 mm white gap.

Safety: nothing is written next to the photos. The files go to a temporary sibling of the destination
(`<dest_dir>.tmp-<rand>`) that is renamed into place at the end, so a failed export never leaves a half-written
folder behind. A destination that already holds files is never written into: the export goes to `<dest_dir> (2)`,
`(3)`, ... instead. The only thing ever deleted is that temporary folder.
"""

from __future__ import annotations

import io
import logging
import math
import os
import secrets
import shutil
from datetime import datetime

from PIL import Image, ImageCms, ImageOps

from . import formats, paths

# The user's own photos, not images from the web: a stitched panorama can pass Pillow's 179-megapixel bomb guard.
# Same bound as library.MAX_PHOTO_PIXELS (this module also runs on its own, without library imported).
MAX_PHOTO_PIXELS = 500_000_000
if Image.MAX_IMAGE_PIXELS is not None and Image.MAX_IMAGE_PIXELS < MAX_PHOTO_PIXELS:
    Image.MAX_IMAGE_PIXELS = MAX_PHOTO_PIXELS

try:  # HEIC/HEIF support; harmless to register twice (library.py does it too)
    from pillow_heif import register_heif_opener

    register_heif_opener()
except ImportError:  # pragma: no cover - pillow-heif is a declared dependency
    register_heif_opener = None

log = logging.getLogger("albumist.render")

MM_PER_INCH = 25.4
GAP_MM = 2.0  # white gap between two photos sharing one slot
LOW_DPI = 150  # effective dpi under this is reported as low resolution
LOW_FACTOR = 0.8  # screen albums: fewer source pixels per screen pixel than this is low resolution
SCREEN_DPI = 72  # the dpi tag written on screen images (a screen has no print size; 72 is the convention)
JPEG_QUALITY = 92
POSITIONS = ("center", "start", "end")

# Clockwise rotation -> Pillow transpose (Pillow's ROTATE_* turn counter-clockwise).
_ROTATE_CW = {
    90: Image.Transpose.ROTATE_270,
    180: Image.Transpose.ROTATE_180,
    270: Image.Transpose.ROTATE_90,
}

_SRGB = ImageCms.createProfile("sRGB")
_SRGB_ICC = ImageCms.ImageCmsProfile(_SRGB).tobytes()

_WORDS = {
    "ro": {"page": "Pagina", "slot": "loc", "file": "Fișier original", "date": "Data", "slot_col": "Loc",
           "format": "Format", "exported": "Exportat", "skipped": "Sărite", "low_res": "Rezoluție mică",
           "missing": "lipsește", "unreadable": "nu poate fi citită", "uncertain": "(dată incertă)",
           "corrected": "(corectată)", "screen": "Ecran", "screen_px": "din pixelii locului de pe ecran"},
    "en": {"page": "Page", "slot": "slot", "file": "Original file", "date": "Date", "slot_col": "Slot",
           "format": "Format", "exported": "Exported", "skipped": "Skipped", "low_res": "Low resolution",
           "missing": "missing", "unreadable": "unreadable", "uncertain": "(uncertain date)",
           "corrected": "(corrected)", "screen": "Screen", "screen_px": "of the screen slot's pixels"},
}

_UNSAFE_CHARS = set('<>:"/\\|?*')
_MAX_STEM = 180  # characters in a file name (before ".jpg")
_MAX_STEM_BYTES = 240  # APFS and ext4 count a name's UTF-8 bytes (max 255): "ț" takes 2, an emoji 4
_WINDOWS = os.name == "nt"
# Windows refuses a path of 260 characters or more unless the LongPathsEnabled policy is on (it is off by default).
_WINDOWS_MAX_PATH = 259


class PhotoError(Exception):
    """A photo that cannot be printed; `reason` is "missing" or "unreadable"."""

    def __init__(self, reason: str, detail: str = ""):
        super().__init__(detail or reason)
        self.reason = reason


# ---------------------------------------------------------------- geometry (pure)

def mm_to_px(mm: float, dpi: int) -> int:
    """Millimetres -> whole pixels at `dpi`, rounded half up. The one rounding rule used for every size and edge."""
    return int(math.floor(mm * dpi / MM_PER_INCH + 0.5))


def _px(v) -> int:
    """A pixel length or position (screen albums) -> whole pixels, rounded half up."""
    return int(math.floor(float(v) + 0.5))


def split_rects(w: int, h: int, n: int, gap: int) -> list[tuple[int, int, int, int]]:
    """Splits a w x h rectangle into `n` equal parts along its long side (side by side when w >= h, stacked
    otherwise) with `gap` pixels between them. Returns (left, top, right, bottom) boxes that tile it exactly."""
    if n <= 1:
        return [(0, 0, w, h)]
    across = w >= h
    total = (w if across else h) - (n - 1) * gap
    rects = []
    for i in range(n):
        a = (i * total) // n + i * gap
        b = ((i + 1) * total) // n + i * gap
        rects.append((a, 0, b, h) if across else (0, a, w, b))
    return rects


def crop_box(w: int, h: int, tw: int, th: int, pos: str) -> tuple[float, float, float, float]:
    """The largest box of a w x h image with the aspect of tw x th, kept at its start, centre or end."""
    target = tw / th
    if w / h > target:  # too wide: cut left/right
        cw = h * target
        x = {"start": 0.0, "end": w - cw}.get(pos, (w - cw) / 2)
        return (x, 0.0, x + cw, float(h))
    ch = w / target  # too tall (or exact): cut top/bottom
    y = {"start": 0.0, "end": h - ch}.get(pos, (h - ch) / 2)
    return (0.0, y, float(w), y + ch)


def _norm_rot(rot) -> int:
    try:
        r = int(round(float(rot) / 90.0)) * 90 % 360
    except (TypeError, ValueError):
        return 0
    return r


def _norm_pos(pos) -> str:
    return pos if pos in POSITIONS else "center"


def _per_photo(value, i):
    """`pos`/`rot` are one value per slot; a list (one per photo) is accepted too."""
    if isinstance(value, (list, tuple)):
        return value[i] if i < len(value) else None
    return value


# ---------------------------------------------------------------- names

def _safe(text: str) -> str:
    """A file-name-safe version of `text`: path separators, reserved and control characters become "_"."""
    out = "".join("_" if (c in _UNSAFE_CHARS or ord(c) < 32 or ord(c) == 127) else c for c in text)
    out = out.strip().rstrip(". ")  # Windows drops trailing dots/spaces
    return out or "_"


def _stem(photo: dict | None, fallback: str) -> str:
    if not photo:
        return fallback
    name = photo.get("name") or os.path.basename(str(photo.get("rel") or "")) or fallback
    return os.path.splitext(name)[0] or fallback


def slot_file_name(lang: str, page_no: int, slot_no: int, stems: list[str], max_stem: int = _MAX_STEM) -> str:
    """`Pagina 001 - loc 2 - IMG_1234.jpg` (ro) / `Page 001 - slot 2 - IMG_1234.jpg` (en), the photo names cut so
    the name fits `max_stem` characters and every file system's byte limit."""
    w = _WORDS[lang]
    stem = _safe(f"{w['page']} {page_no:03d} - {w['slot']} {slot_no} - {' + '.join(stems)}")[:max_stem]
    while len(stem.encode("utf-8", "surrogatepass")) > _MAX_STEM_BYTES:
        stem = stem[:-1]
    return stem.rstrip(". ") + ".jpg"


def stem_room(folder: str, windows: bool = _WINDOWS) -> int:
    """How long a slot file's name (before ".jpg") may be inside `folder`: on Windows the whole path must stay under
    MAX_PATH, else one long photo name would fail the whole export. Never below 40, which keeps "Pagina 001 - loc 2 -"
    and the start of the photo's name."""
    if not windows:
        return _MAX_STEM
    return max(40, min(_MAX_STEM, _WINDOWS_MAX_PATH - len(folder) - 1 - len(".jpg")))


def page_file_name(lang: str, page_no: int) -> str:
    """`Pagina 001.jpg` (ro) / `Page 001.jpg` (en)."""
    return f"{_WORDS[lang]['page']} {page_no:03d}.jpg"


def screen_file_name(lang: str, page_no: int) -> str:
    """`Ecran 001.jpg` (ro) / `Screen 001.jpg` (en)."""
    return f"{_WORDS[lang]['screen']} {page_no:03d}.jpg"


# ---------------------------------------------------------------- photo loading

def _libraries(libraries) -> list[dict]:
    """The album's folders as [{"key", "path", ...}]. A plain path (the v0.1 single folder) is the folder with key ""."""
    if isinstance(libraries, (str, os.PathLike)):
        return [{"key": "", "path": os.fspath(libraries)}]
    if not isinstance(libraries, (list, tuple)):
        raise TypeError("libraries: must be a list of {key, path}")
    for lib in libraries:
        if not isinstance(lib, dict) or not isinstance(lib.get("path"), str) or not lib["path"] \
                or not isinstance(lib.get("key", ""), str):
            raise ValueError("libraries: every folder needs a text key and a path")
    return list(libraries)


def _photo_path(libraries: list[dict], photo: dict) -> str:
    """library.resolve when available; else the same rule: the photo's folder (by its "lib" key, "" when it has
    none) + its rel path, refused when the key is unknown or the path leaves that folder."""
    try:
        from . import library  # noqa: PLC0415 - optional sibling module (service agent)
    except ImportError:
        library = None
    if library is not None and hasattr(library, "resolve"):
        return library.resolve(libraries, photo)
    key = photo.get("lib") or ""
    root = next((lib["path"] for lib in libraries if (lib.get("key") or "") == key), None)
    if root is None:
        raise ValueError("photo's folder is not in the album")
    return _abs_path(root, photo)


def _abs_path(root: str, photo: dict) -> str:
    """library.abs_path when available; else the same rule: root + rel, refused if it resolves outside root."""
    try:
        from . import library  # noqa: PLC0415 - optional sibling module (core agent)
    except ImportError:
        library = None
    if library is not None and hasattr(library, "abs_path"):
        return library.abs_path(root, photo)
    rel = photo.get("rel")
    if not isinstance(rel, str) or not rel:
        raise ValueError("photo has no rel path")
    real_root = os.path.realpath(root)
    path = os.path.realpath(os.path.join(real_root, *rel.split("/")))
    if os.path.commonpath([real_root, path]) != real_root:
        raise ValueError("photo path leaves the library root")
    return path


def _flatten(im: Image.Image) -> Image.Image:
    """Removes alpha (onto white) and unusual bit depths, keeping the colour space (RGB / L / CMYK)."""
    if im.mode in ("RGBA", "LA", "PA", "RGBa", "La") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        bg.alpha_composite(rgba)
        return bg.convert("RGB")
    if im.mode in ("I", "F") or im.mode.startswith("I;16"):
        return im.convert("I").point(lambda v: v * (1 / 256)).convert("L")
    if im.mode in ("RGB", "L", "CMYK"):
        return im
    return im.convert("RGB")


class _ColorConverter:
    """Converts to sRGB through the image's embedded ICC profile, caching one transform per profile (an export
    from one camera or phone reuses the same profile hundreds of times)."""

    def __init__(self):
        self._cache: dict[tuple[bytes, str], object] = {}

    def to_srgb(self, im: Image.Image, icc: bytes | None) -> Image.Image:
        im = _flatten(im)
        if icc:
            key = (icc, im.mode)
            transform = self._cache.get(key)
            if transform is None:
                try:
                    src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
                    transform = ImageCms.buildTransform(src, _SRGB, im.mode, "RGB")
                except (ImageCms.PyCMSError, OSError, ValueError, TypeError) as exc:
                    log.warning("ICC profile not usable (%s); treating the photo as sRGB", exc)
                    transform = False
                self._cache[key] = transform
            if transform:
                try:
                    return ImageCms.applyTransform(im, transform)
                except (ImageCms.PyCMSError, OSError, ValueError) as exc:
                    log.warning("ICC conversion failed (%s); treating the photo as sRGB", exc)
        return im if im.mode == "RGB" else im.convert("RGB")


def load_photo(path: str, colors: _ColorConverter | None = None) -> Image.Image:
    """Opens a photo (HEIC too) EXIF-upright, in sRGB RGB. Raises PhotoError."""
    colors = colors or _ColorConverter()
    if not os.path.isfile(path):
        raise PhotoError("missing", path)
    try:
        with Image.open(path) as src:
            icc = src.info.get("icc_profile")
            upright = ImageOps.exif_transpose(src)
        return colors.to_srgb(upright, icc)
    except PhotoError:
        raise
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError, MemoryError) as exc:
        raise PhotoError("unreadable", f"{type(exc).__name__}: {exc}") from exc


def fill(im: Image.Image, tw: int, th: int, rot: int, pos: str) -> tuple[Image.Image, float]:
    """Turns `im` clockwise by `rot`, crops it to the tw x th aspect at `pos` and resizes it to exactly tw x th.
    Returns the tile and the cropped source width in pixels (the width that spans the tile)."""
    if rot in _ROTATE_CW:
        im = im.transpose(_ROTATE_CW[rot])
    box = crop_box(im.width, im.height, tw, th, pos)
    tile = im.resize((tw, th), Image.Resampling.LANCZOS, box=box, reducing_gap=3.0)
    return tile, box[2] - box[0]


# ---------------------------------------------------------------- export

def _occupied(path: str) -> bool:
    if not os.path.lexists(path):
        return False
    if not os.path.isdir(path) or os.path.islink(path):
        return True
    with os.scandir(path) as it:
        return any(True for _ in it)


def _free_dest(dest_dir: str) -> str:
    """dest_dir itself when it is missing or an empty folder, else the first free `dest_dir (n)`."""
    if not _occupied(dest_dir):
        return dest_dir
    n = 2
    while _occupied(f"{dest_dir} ({n})"):
        n += 1
    return f"{dest_dir} ({n})"


def _move_into_place(tmp: str, dest_dir: str) -> str:
    """Renames the finished temp folder to the first free destination; returns the folder used."""
    for _ in range(100):
        final = _free_dest(dest_dir)
        if not os.path.exists(final):
            try:
                os.rename(tmp, final)
                return final
            except OSError:
                if os.path.exists(final):  # someone created it in between: try the next name
                    continue
                raise
        # an existing EMPTY folder (e.g. made in the folder dialog): move our files into it, delete nothing of its
        for entry in os.listdir(tmp):
            target = os.path.join(final, entry)
            if os.path.lexists(target):
                raise FileExistsError(target)
            os.rename(os.path.join(tmp, entry), target)
        os.rmdir(tmp)
        return final
    raise FileExistsError(dest_dir)


def _save_jpeg(im: Image.Image, path: str, dpi: int) -> None:
    im.save(path, "JPEG", quality=JPEG_QUALITY, subsampling=0, dpi=(dpi, dpi), icc_profile=_SRGB_ICC)


def _cells(project: dict, fmt: dict):
    """Yields (page_index, slot_index, cell) for every slot holding at least one photo id."""
    n_slots = len(fmt.get("slots") or [])
    for pi, page in enumerate(project.get("pages") or []):
        slots = (page or {}).get("slots") or []
        for si, cell in enumerate(slots[:n_slots]):
            if isinstance(cell, dict) and [p for p in (cell.get("photos") or []) if isinstance(p, str)]:
                yield pi, si, cell


def _draw_cell(canvas, rect, cell, ctx, page_no, slot_no) -> list[str]:
    """Draws a slot's photo(s) into `rect` of `canvas`. Returns the stems of the photos actually drawn."""
    left, top, right, bottom = rect
    ids = [p for p in cell.get("photos") or [] if isinstance(p, str)]
    parts = split_rects(right - left, bottom - top, len(ids), ctx["gap"])
    drawn = []
    for i, (pid, (a, b, c, d)) in enumerate(zip(ids, parts)):
        photo = ctx["photos"].get(pid)
        stem = _stem(photo, pid)
        tw, th = c - a, d - b
        if tw < 1 or th < 1:
            continue
        try:
            if photo is None:
                raise PhotoError("missing", f"unknown photo id {pid}")
            try:
                path = _photo_path(ctx["libs"], photo)
            except (ValueError, OSError, LookupError) as exc:
                raise PhotoError("missing", str(exc)) from exc
            im = load_photo(path, ctx["colors"])
        except PhotoError as exc:
            log.warning("export: skipping %s on page %d slot %d: %s", stem, page_no, slot_no, exc)
            ctx["skipped"].append({"page": page_no, "slot": slot_no, "name": photo.get("name", stem) if photo
                                   else pid, "reason": exc.reason})
            continue
        rot = _norm_rot(_per_photo(cell.get("rot", 0), i))
        pos = _norm_pos(_per_photo(cell.get("pos", "center"), i))
        tile, src_w = fill(im, tw, th, rot, pos)
        canvas.paste(tile, (left + a, top + b))
        factor = src_w / tw  # source pixels per output pixel (the crop has the tile's aspect, so one axis tells)
        if ctx["px"]:
            if factor < LOW_FACTOR:
                ctx["low_res"].append({"page": page_no, "slot": slot_no, "name": photo.get("name", stem),
                                       "factor": round(factor, 2)})
        elif factor * ctx["dpi"] < LOW_DPI:  # source pixels per printed inch
            ctx["low_res"].append({"page": page_no, "slot": slot_no, "name": photo.get("name", stem),
                                   "dpi": int(round(factor * ctx["dpi"]))})
        ctx["listing"].append((page_no, slot_no, photo))
        drawn.append(stem)
    return drawn


def _txt_date(photo: dict) -> str:
    """The photo's (effective) date as album.txt prints it: "2010-07-14 09:12:40", or only "2010-07" / "2010" when
    the date knows no more than the month or the year (date_prec), so no day is invented."""
    taken = photo.get("taken") or ""
    if not isinstance(taken, str):
        return ""
    prec = photo.get("date_prec")
    if prec == "year" and len(taken) >= 4:
        return taken[:4]
    if prec == "month" and len(taken) >= 7:
        return taken[:7]
    return taken.replace("T", " ")


def _album_txt(project: dict, fmt: dict, lang: str, ctx: dict) -> str:
    w = _WORDS[lang]
    name = fmt.get("name")
    fmt_name = (name.get(lang) or name.get("ro") or name.get("en")) if isinstance(name, dict) else (name or "")
    page = fmt.get("page") or {}
    detail = f"{_px(page.get('w', 0))}×{_px(page.get('h', 0))} px" if ctx["px"] else f"{fmt.get('dpi', 300)} dpi"
    lines = [f"Albumist — {project.get('name') or ''}".rstrip(),
             f"{w['format']}: {fmt_name or fmt.get('id', '')} · {detail}",
             f"{w['exported']}: {datetime.now().strftime('%Y-%m-%d %H:%M')}",
             "",
             "\t".join((w["page"], w["slot_col"], w["file"], w["date"]))]
    for page_no, slot_no, photo in ctx["listing"]:
        taken = _txt_date(photo)
        if taken and photo.get("date_source") in ("folder", "file"):
            taken += " " + w["uncertain"]
        elif taken and photo.get("date_source") in ("user", "user_folder", "user_shift"):
            taken += " " + w["corrected"]
        lines.append(f"{page_no:03d}\t{slot_no}\t{photo.get('rel') or photo.get('name') or ''}\t{taken or '-'}")
    if ctx["skipped"]:
        lines += ["", f"{w['skipped']}:"]
        lines += [f"{s['page']:03d}\t{s['slot']}\t{s['name']}\t{w[s['reason']]}" for s in ctx["skipped"]]
    if ctx["low_res"] and ctx["px"]:
        lines += ["", f"{w['low_res']} (< {LOW_FACTOR:.0%} {w['screen_px']}):"]
        lines += [f"{s['page']:03d}\t{s['slot']}\t{s['name']}\t{s['factor']:.0%}" for s in ctx["low_res"]]
    elif ctx["low_res"]:
        lines += ["", f"{w['low_res']} (< {LOW_DPI} dpi):"]
        lines += [f"{s['page']:03d}\t{s['slot']}\t{s['name']}\t{s['dpi']} dpi" for s in ctx["low_res"]]
    return "\n".join(lines) + "\n"


def export_project(project: dict, photos_by_id: dict, libraries, dest_dir: str, lang: str,
                   progress=lambda done, total: None) -> dict:
    """Writes the album's print (or screen) files into `dest_dir` (or `dest_dir (n)` when that folder already holds
    files).

    `libraries` is the album's folder list ([{"key", "path", ...}], SPEC §11.1); a plain path still works and is
    taken as the one folder with key "". Returns {"files": n, "dir": <folder actually written>, "low_res": [...],
    "skipped": [{"page","slot","name","reason"}]}; a low_res entry is {"page","slot","name","dpi"} for a printed
    album and {"page","slot","name","factor"} for a screen album (source pixels per screen pixel, e.g. 0.62).
    page/slot are 1-based, as in the file names; reason is "missing" or "unreadable". A photo that is missing or
    cannot be decoded is skipped and reported, never fatal. Raises ValueError when dest_dir lies inside any of the
    album's folders, OSError when the files cannot be written.
    """
    lang = "en" if lang == "en" else "ro"
    libs = _libraries(libraries)
    fmt = project.get("format") or {}
    kind = fmt.get("kind", "pockets")
    px = formats.is_px(fmt)
    dpi = int(fmt.get("dpi") or 300)
    bleed = float(fmt.get("bleed_mm") or 0)
    slots = fmt.get("slots") or []

    dest_dir = os.path.abspath(os.path.expanduser(dest_dir))
    for lib in libs:  # a photo folder itself counts as inside, however spelled
        if paths.is_within(dest_dir, lib["path"]):
            raise ValueError("dest_dir: inside a photo folder of the album")

    cells = list(_cells(project, fmt))
    if px or kind == "photobook":
        jobs = sorted({pi for pi, _, _ in cells})
    else:
        jobs = cells
    total = len(jobs)

    parent = os.path.dirname(dest_dir)
    os.makedirs(parent, exist_ok=True)
    tmp = f"{dest_dir}.tmp-{secrets.token_hex(4)}"
    os.mkdir(tmp)
    # Two photos sharing a slot: 2 mm apart in print; on a screen the slot units are pixels, so 2 px (as the editor
    # draws it, layout.cell_boxes).
    gap = max(1, round(GAP_MM)) if px else mm_to_px(GAP_MM, dpi)
    ctx = {"dpi": dpi, "px": px, "gap": gap, "libs": libs, "photos": photos_by_id, "colors": _ColorConverter(),
           "skipped": [], "low_res": [], "listing": []}
    files = 0
    try:
        progress(0, total)
        if px:
            canvas_size, rects = _screen_rects(fmt)
            files = _export_sides(cells, jobs, tmp, ctx, canvas_size, rects,
                                  lambda n: screen_file_name(lang, n), SCREEN_DPI, progress, total)
        elif kind == "photobook":
            canvas_size, rects = _photobook_rects(fmt, dpi, bleed)
            files = _export_sides(cells, jobs, tmp, ctx, canvas_size, rects,
                                  lambda n: page_file_name(lang, n), dpi, progress, total)
        else:
            for done, (pi, si, cell) in enumerate(jobs, 1):
                slot = _print_slot(fmt, slots[si], cell, photos_by_id)
                w = mm_to_px(float(slot["w"]) + 2 * bleed, dpi)
                h = mm_to_px(float(slot["h"]) + 2 * bleed, dpi)
                canvas = Image.new("RGB", (w, h), (255, 255, 255))
                stems = _draw_cell(canvas, (0, 0, w, h), cell, ctx, pi + 1, si + 1)
                if stems:
                    name = slot_file_name(lang, pi + 1, si + 1, stems, stem_room(tmp))
                    _save_jpeg(canvas, os.path.join(tmp, name), dpi)
                    files += 1
                progress(done, total)
        with open(os.path.join(tmp, "album.txt"), "w", encoding="utf-8") as fh:
            fh.write(_album_txt(project, fmt, lang, ctx))
        final = _move_into_place(tmp, dest_dir)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)  # our own temp folder, nothing else
        raise
    return {"files": files, "dir": final, "low_res": ctx["low_res"], "skipped": ctx["skipped"]}


def _print_slot(fmt: dict, slot: dict, cell: dict, photos_by_id: dict) -> dict:
    """The slot a pockets cell is printed at. A format that follows each photo's orientation turns it to the photo
    as it lies in the slot (its index size turned by rot), the same rule layout.stats and the editor apply
    (formats.slot_for_photo), so the print is cut only by the difference in aspect ratio."""
    if not formats.follows_photo(fmt):
        return slot
    ids = [p for p in cell.get("photos") or [] if isinstance(p, str)]
    photo = photos_by_id.get(ids[0]) if ids else None
    if not isinstance(photo, dict):
        return slot
    try:
        w, h = float(photo.get("w") or 0), float(photo.get("h") or 0)
    except (TypeError, ValueError):
        return slot
    if _norm_rot(_per_photo(cell.get("rot", 0), 0)) % 180 == 90:
        w, h = h, w
    return formats.slot_for_photo(fmt, slot, w, h)


def _photobook_rects(fmt, dpi, bleed) -> tuple[tuple[int, int], list[tuple[int, int, int, int]]]:
    """The page canvas (page + 2 x bleed at dpi) and every slot's pixel box on it."""
    page_w, page_h = float(fmt["page"]["w"]), float(fmt["page"]["h"])
    cw, ch = mm_to_px(page_w + 2 * bleed, dpi), mm_to_px(page_h + 2 * bleed, dpi)
    eps = 0.01
    rects = []
    for s in fmt.get("slots") or []:
        x, y, w, h = float(s["x"]), float(s["y"]), float(s["w"]), float(s["h"])
        # edges are rounded (not sizes), so neighbouring slots never overlap or open a hairline; a slot that
        # touches the page edge runs on into the bleed so it prints edge to edge after trimming
        left = 0 if x <= eps else mm_to_px(x + bleed, dpi)
        top = 0 if y <= eps else mm_to_px(y + bleed, dpi)
        right = cw if x + w >= page_w - eps else mm_to_px(x + w + bleed, dpi)
        bottom = ch if y + h >= page_h - eps else mm_to_px(y + h + bleed, dpi)
        rects.append((left, top, right, bottom))
    return (cw, ch), rects


def _screen_rects(fmt) -> tuple[tuple[int, int], list[tuple[int, int, int, int]]]:
    """A screen side is exactly the page's pixels; slots are already in pixels (edges rounded, kept on the canvas)."""
    cw, ch = max(1, _px(fmt["page"]["w"])), max(1, _px(fmt["page"]["h"]))
    rects = []
    for s in fmt.get("slots") or []:
        x, y = float(s["x"]), float(s["y"])
        left, top = min(max(_px(x), 0), cw), min(max(_px(y), 0), ch)
        right = min(max(_px(x + float(s["w"])), left), cw)
        bottom = min(max(_px(y + float(s["h"])), top), ch)
        rects.append((left, top, right, bottom))
    return (cw, ch), rects


def _export_sides(cells, pages, tmp, ctx, canvas_size, rects, file_name, dpi_tag, progress, total) -> int:
    """One JPEG per side that holds a photo (photobook, screen): every slot drawn at its box on a white canvas."""
    by_page: dict[int, list] = {}
    for pi, si, cell in cells:
        by_page.setdefault(pi, []).append((si, cell))
    files = 0
    for done, pi in enumerate(pages, 1):
        canvas = Image.new("RGB", canvas_size, (255, 255, 255))
        drawn = 0
        for si, cell in by_page[pi]:
            drawn += len(_draw_cell(canvas, rects[si], cell, ctx, pi + 1, si + 1))
        if drawn:
            _save_jpeg(canvas, os.path.join(tmp, file_name(pi + 1)), dpi_tag)
            files += 1
        progress(done, total)
    return files
