#!/usr/bin/env python3
"""Dev-only mock of the Albumist HTTP API (SPEC.md section 4), for building and testing the web UI.

Stdlib only. Serves app/albumist/web/ with the token meta injected like the real server, and answers every
/api/* route with fake but realistic data: a generated photo library (SVG placeholders for /img/*), a scan
that progresses, layout operations that really mutate an in-memory album (with undo/redo and versions), and an
export job with progress. Nothing touches the disk.

    python3 tools/mock_server.py [--port 8765] [--empty] [--picker native|unsupported|cancel] [--latency 60]

--empty starts with no albums (first-run experience). POST /mock/picker {"mode": ...} switches the folder-picker
behaviour at runtime. Library paths containing "empty" scan to zero photos; paths containing "nope" (or not
absolute) are rejected as library_not_found; an export destination containing "fail" is rejected.

v0.2 (SPEC.md section 11): several folders per album (POST /api/projects {"libraries": [...]},
POST /api/projects/<id>/folders add/remove, "lib" on photos, "libraries" on the view), standard sizes, page
templates and screen formats (GET /api/formats, POST /api/formats/preview {"standard": {...}}), the default export
folder (POST /api/projects/<id>/export-dir), the slideshow (GET/POST /api/projects/<id>/slideshow with a timeline
built from the spec's formulas), the MP4 job (POST/GET /api/projects/<id>/video, /video/cancel),
POST /api/pick-save-file and GET /img/frame/<project>/<t_ms>. Shapes follow the spec; where the spec leaves a
detail open the mock picks one and says so in a comment.

The format data (presets and their picker groups, capacities, standard sizes, templates, from_standard) is the app's
own app/albumist/formats.py, imported at start-up: it is stdlib only, and the mock cannot drift from the real list.
"""

import argparse
import copy
import hashlib
import json
import math
import random
import re
import secrets
import sys
import threading
import time
import webbrowser
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

APP = Path(__file__).resolve().parent.parent / "app"
WEB = APP / "albumist" / "web"


def _app_formats():
    """albumist.formats from this checkout. It is stdlib only, so the mock still runs on a plain python3."""
    sys.path.insert(0, str(APP))
    from albumist import formats  # noqa: PLC0415 - imported once, at start-up
    return formats
# like server.py: any shipped file whose name is safe and whose extension has a known type
STATIC_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\.(?:html|js|mjs|css|svg|png|ico|woff2?|json)$")
STATIC_MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
    ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff",
    ".json": "application/json; charset=utf-8",
}
VERSION = "0.3.0"
TOKEN = secrets.token_hex(32)
LOCK = threading.RLock()
LOOKAHEAD = 4
DEMO_HOME = "/Users/demo/Pictures"

# ------------------------------------------------------------------------------------------------ formats


def _slot(x, y, w, h):
    return {"x": x, "y": y, "w": w, "h": h}


# The real format data (formats.py is stdlib only): presets, picker groups, capacities, standard sizes and page
# templates come from the app itself, so the mock never drifts from what the desktop app offers.
F = _app_formats()
CAPACITIES = list(F.CAPACITIES)
PRESETS = copy.deepcopy(F.PRESETS)
PRESET_GROUP_LIST = copy.deepcopy(F.PRESET_GROUP_LIST)
PRESET_GROUPS = dict(F.PRESET_GROUPS)
SIZE_GROUPS = copy.deepcopy(F.SIZE_GROUPS)
STANDARD_SIZES = copy.deepcopy(F.STANDARD_SIZES)
TEMPLATES = copy.deepcopy(F.TEMPLATES)


def from_standard(std):
    """formats.from_standard from the preview body's {"standard": {...}}, errors as the real server sends them."""
    args = {k: std.get(k) for k in ("kind", "size_id", "orientation", "template", "margin", "gap", "capacity")}
    args.update({k: std[k] for k in ("allow_two", "dpi", "bleed") if k in std})
    try:
        return F.from_standard(**args)
    except (ValueError, TypeError) as exc:
        detail = str(exc)
        raise ApiErr(400, "bad_format", detail, detail.split(":", 1)[0] if ":" in detail else "standard") from None


class ApiErr(Exception):
    def __init__(self, status, key, detail="", field=None, extra=None):
        super().__init__(detail or key)
        self.status, self.key, self.detail, self.field = status, key, detail, field
        self.extra = extra or {}


def slot_orient(s):
    return "portrait" if s["h"] > s["w"] * 1.05 else "landscape" if s["w"] > s["h"] * 1.05 else "square"


def photo_orient(p):
    return "portrait" if p["h"] > p["w"] * 1.05 else "landscape" if p["w"] > p["h"] * 1.05 else "square"


def preset(pid, capacity=None):
    try:
        return F.preset(pid, capacity)
    except KeyError:
        raise ApiErr(400, "bad_format", "preset: unknown id") from None
    except ValueError as exc:
        raise ApiErr(400, "bad_format", str(exc), "capacity") from None


def _num(d, k, lo, hi, integer=False):
    v = d.get(k)
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ApiErr(400, "bad_format", f"{k}: not a number", k)
    if integer and int(v) != v:
        raise ApiErr(400, "bad_format", f"{k}: not an integer", k)
    if not lo <= v <= hi:
        raise ApiErr(400, "bad_format", f"{k}: out of range {lo}-{hi}", k)
    return int(v) if integer else float(v)


def custom(c):
    if c.get("kind") not in ("pockets", "photobook"):
        raise ApiErr(400, "bad_format", "kind: must be pockets or photobook")
    pw, ph = _num(c, "page_w", 50, 600), _num(c, "page_h", 50, 600)
    rows, cols = _num(c, "rows", 1, 12, True), _num(c, "cols", 1, 12, True)
    sw, sh = _num(c, "slot_w", 20, 600), _num(c, "slot_h", 20, 600)
    margin, gap = _num(c, "margin", 0, 100), _num(c, "gap", 0, 100)
    sides = _num(c, "sides", 1, 500, True)
    dpi, bleed = _num(c, "dpi", 150, 600, True), _num(c, "bleed", 0, 10)
    if rows * cols > 12:
        raise ApiErr(400, "bad_format", "slots: more than 12 per side")
    tw, th = cols * sw + (cols - 1) * gap, rows * sh + (rows - 1) * gap
    if tw + 2 * margin > pw + 1e-6:
        raise ApiErr(400, "bad_format", "slot_w: slots do not fit the page width", "slot_w")
    if th + 2 * margin > ph + 1e-6:
        raise ApiErr(400, "bad_format", "slot_h: slots do not fit the page height", "slot_h")
    x0, y0 = (pw - tw) / 2, (ph - th) / 2
    slots = [_slot(round(x0 + j * (sw + gap), 2), round(y0 + i * (sh + gap), 2), sw, sh)
             for i in range(rows) for j in range(cols)]
    digest = hashlib.sha1(json.dumps(c, sort_keys=True).encode()).hexdigest()[:8]
    cm = lambda v: f"{v / 10:g}"
    n = rows * cols
    return {
        "id": f"custom-{digest}",
        "name": {"ro": f"Personalizat {cm(pw)}×{cm(ph)} — {n} {'loc' if n == 1 else 'locuri'} de {cm(sw)}×{cm(sh)}",
                 "en": f"Custom {cm(pw)}×{cm(ph)} — {n} slot{'' if n == 1 else 's'} of {cm(sw)}×{cm(sh)}"},
        "kind": c["kind"], "page": {"w": pw, "h": ph}, "slots": slots, "sides": sides, "first_side": "right",
        "allow_two": bool(c.get("allow_two")), "dpi": dpi, "bleed_mm": bleed,
    }


def validate(fmt):
    if not isinstance(fmt, dict) or not isinstance(fmt.get("slots"), list) or not fmt["slots"]:
        raise ApiErr(400, "bad_format", "slots: missing")
    if len(fmt["slots"]) > 12:
        raise ApiErr(400, "bad_format", "slots: more than 12 per side")
    sides = fmt.get("sides")
    if not isinstance(sides, int) or not 1 <= sides <= 500:
        raise ApiErr(400, "bad_format", "sides: out of range 1-500", "sides")
    return copy.deepcopy(fmt)


# ------------------------------------------------------------------------------------------------ fake library


def lib_count(path):
    if "empty" in path.lower():
        return 0
    return 180 + int(hashlib.sha1(path.encode()).hexdigest(), 16) % 520


def check_library(path, index=None):
    extra = {} if index is None else {"index": index}
    if not isinstance(path, str) or not path.strip():
        raise ApiErr(400, "library_not_found", "library: empty", extra=extra)
    p = path.strip().rstrip("/") or "/"
    if "nope" in p.lower() or not (p.startswith("/") or re.match(r"^[A-Za-z]:[\\/]", p)):
        raise ApiErr(400, "library_not_found", "library: does not exist", extra=extra)
    return p


def lib_key(path):
    return "f" + hashlib.sha1(path.encode()).hexdigest()[:7]


def overlaps(a, b):
    a, b = a.lower().rstrip("/"), b.lower().rstrip("/")
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def check_libraries(paths):
    """Validate a list of folders for a new album: each exists, and none overlaps another (spec 11.1)."""
    if not isinstance(paths, list) or not paths:
        raise ApiErr(400, "no_libraries", "libraries: at least one folder")
    if len(paths) > 20:
        raise ApiErr(400, "too_many_folders", "libraries: at most 20")
    out = []
    for i, p in enumerate(paths):
        p = check_library(p, i)
        if any(overlaps(p, q) for q in out):
            raise ApiErr(400, "folder_overlaps", "libraries: folders overlap", extra={"index": i})
        out.append(p)
    return out


def make_photo(rnd, root, i, when, folder_names, key=""):
    r = rnd.random()
    if r < 0.56:
        w, h = rnd.choice([(4032, 3024), (4000, 3000), (3000, 2000), (4080, 3072)])
    elif r < 0.93:
        w, h = rnd.choice([(3024, 4032), (3000, 4000), (2000, 3000)])
    else:
        w, h = 2048, 2048
    src = rnd.choices(["exif", "filename", "sidecar", "folder", "file"], [74, 11, 5, 5, 5])[0]
    stamp = when.strftime("%Y%m%d_%H%M%S")
    if src == "filename":
        name = rnd.choice([f"IMG_{stamp}.png", f"IMG-{when:%Y%m%d}-WA{i % 9999:04d}.jpg",
                           f"Screenshot {when:%Y-%m-%d} at {when:%H.%M.%S}.png"])
    elif src == "file":
        name = f"DSC_{1000 + i}.JPG"
    else:
        name = rnd.choice([f"IMG_{stamp}.JPG", f"PXL_{stamp}123.jpg", f"IMG_{1000 + i}.HEIC"])
    folder = rnd.choice(folder_names)
    taken = when
    if src == "folder":
        folder = f"{when:%Y} - {when:%m} - Excursie"
        taken = datetime(when.year, when.month, 15, 12, 0, 0)
    pid = "p" + hashlib.sha1(f"{root}|{i}".encode()).hexdigest()[:11]
    return {
        "id": pid, "rel": f"{folder}/{name}" if folder else name, "name": name, "folder": folder, "w": w, "h": h,
        "orient": "", "taken": taken.strftime("%Y-%m-%dT%H:%M:%S"), "date_source": src,
        "size": rnd.randint(900_000, 6_000_000), "mtime": when.timestamp(), "dup_of": None, "lib": key,
    }


def gen_library(root, n, start_index=0, base=None, key=""):
    rnd = random.Random(f"{root}|{start_index}")
    first = base or datetime(2023, 6, 3, 9, 0, 0)
    events = sorted(first + timedelta(days=rnd.uniform(0, 420)) for _ in range(max(1, n // 18)))
    folders = ["", "Telefon", "Camera", "WhatsApp Images"]
    out = []
    for k in range(n):
        ev = rnd.choice(events)
        when = ev + timedelta(minutes=rnd.uniform(0, 60 * 60))
        p = make_photo(rnd, root, start_index + k, when, folders, key)
        out.append(p)
    if start_index == 0 and n > 20:
        out[7]["w"], out[7]["h"], out[7]["name"] = 400, 300, "small_old.jpg"
        for d, orig in ((n - 1, 3), (n - 2, 11)):
            dup = dict(out[orig])
            dup["id"] = "p" + hashlib.sha1(f"{root}|dup|{d}".encode()).hexdigest()[:11]
            dup["name"] = "Copy of " + out[orig]["name"]
            dup["dup_of"] = out[orig]["id"]
            out[d] = dup
    for p in out:
        p["orient"] = photo_orient(p)
    return out


# ------------------------------------------------------------------------------------------------ layout


def sort_ids(photos, ids):
    return sorted(ids, key=lambda i: (photos[i]["taken"] or "9999", photos[i]["rel"]))


def new_cell(ids):
    return {"photos": list(ids), "pos": "center", "rot": 0}


def auto_arrange(photos, fmt, ids):
    queue = sort_ids(photos, ids)
    pages = []
    for _ in range(fmt["sides"]):
        slots = []
        for s in fmt["slots"]:
            if not queue:
                slots.append(None)
                continue
            # single prints (formats.follows_photo) take each photo's orientation: every photo fits
            so = "square" if F.follows_photo(fmt) else slot_orient(s)
            pick = None
            for k in range(min(LOOKAHEAD, len(queue))):
                po = photos[queue[k]]["orient"]
                if po == so or "square" in (po, so):
                    pick = k
                    break
            if pick is None and fmt.get("allow_two") and len(queue) >= 2:
                two = [photos[q]["orient"] for q in queue[:2]]
                if (so == "landscape" and two == ["portrait", "portrait"]) or (so == "portrait" and two == ["landscape", "landscape"]):
                    slots.append(new_cell([queue.pop(0), queue.pop(0)]))
                    continue
            slots.append(new_cell([queue.pop(pick or 0)]))
        pages.append({"slots": slots})
    return pages, queue


def positions(pages):
    return [(p, s) for p in range(len(pages)) for s in range(len(pages[p]["slots"]))]


def shift_insert(pages, start, cells):
    """Insert cells at flat position `start`; later contents shift forward until an empty slot absorbs them."""
    pos = positions(pages)
    carry = list(cells)
    k = start
    while carry and k < len(pos):
        p, s = pos[k]
        cur = pages[p]["slots"][s]
        pages[p]["slots"][s] = carry.pop(0)
        if cur:
            carry.append(cur)
        k += 1
    overflow = []
    for c in carry:
        overflow.extend(c["photos"])
    return overflow


def flat_index(pages, at):
    try:
        p, s = int(at["page"]), int(at["slot"])
    except (KeyError, TypeError, ValueError):
        raise ApiErr(400, "bad_args", "at: page/slot required")
    if not (0 <= p < len(pages) and 0 <= s < len(pages[p]["slots"])):
        raise ApiErr(400, "bad_args", "at: out of range")
    return p, s, positions(pages).index((p, s))


def placed_ids(pages):
    return {i for pg in pages for c in pg["slots"] if c for i in c["photos"]}


def apply_op(prj, op, args):
    photos, fmt = prj["photos"], prj["format"]
    pages = copy.deepcopy(prj["pages"])
    unplaced, excluded = list(prj["unplaced"]), list(prj["excluded"])

    def take_from_unplaced(ids):
        ids = [i for i in ids if i in photos]
        missing = [i for i in ids if i not in unplaced]
        if missing:
            raise ApiErr(400, "bad_args", "photos: not unplaced")
        for i in ids:
            unplaced.remove(i)
        return sort_ids(photos, ids)

    if op == "swap":
        a, b = args.get("a") or {}, args.get("b") or {}
        pa, sa, _ = flat_index(pages, a)
        pb, sb, _ = flat_index(pages, b)
        pages[pa]["slots"][sa], pages[pb]["slots"][sb] = pages[pb]["slots"][sb], pages[pa]["slots"][sa]
    elif op == "place":
        ids = take_from_unplaced(args.get("photos") or [])
        if not ids:
            raise ApiErr(400, "bad_args", "photos: empty")
        p, s, k = flat_index(pages, args.get("at") or {})
        if pages[p]["slots"][s] is None and len(ids) == 1:
            pages[p]["slots"][s] = new_cell(ids)
        else:
            unplaced.extend(shift_insert(pages, k, [new_cell([i]) for i in ids]))
    elif op == "place_by_date":
        ids = take_from_unplaced(args.get("photos") or [])
        for i in ids:
            pos = positions(pages)
            target = None
            for k, (p, s) in enumerate(pos):
                c = pages[p]["slots"][s]
                if c and photos[c["photos"][0]]["taken"] > photos[i]["taken"]:
                    target = k
                    break
            if target is None:
                last = max((k for k, (p, s) in enumerate(pos) if pages[p]["slots"][s]), default=-1)
                target = last + 1
            if target >= len(pos):
                unplaced.append(i)
            else:
                unplaced.extend(shift_insert(pages, target, [new_cell([i])]))
    elif op == "unplace":
        for cell in args.get("cells") or []:
            p, s, _ = flat_index(pages, cell)
            c = pages[p]["slots"][s]
            if not c:
                continue
            idx = cell.get("index")
            if idx is not None and len(c["photos"]) > 1:
                unplaced.append(c["photos"].pop(int(idx)))
            else:
                unplaced.extend(c["photos"])
                pages[p]["slots"][s] = None
    elif op == "exclude":
        ids = [i for i in args.get("photos") or [] if i in photos]
        for pg in pages:
            for s, c in enumerate(pg["slots"]):
                if c:
                    c["photos"] = [i for i in c["photos"] if i not in ids]
                    if not c["photos"]:
                        pg["slots"][s] = None
        unplaced = [i for i in unplaced if i not in ids]
        excluded.extend(i for i in ids if i not in excluded)
    elif op == "include":
        ids = [i for i in args.get("photos") or [] if i in excluded]
        excluded = [i for i in excluded if i not in ids]
        unplaced.extend(ids)
    elif op == "compact":
        cells = [c for pg in pages for c in pg["slots"] if c]
        for pg in pages:
            pg["slots"] = [None] * len(pg["slots"])
        pos = positions(pages)
        for k, c in enumerate(cells):
            p, s = pos[k]
            pages[p]["slots"][s] = c
    elif op == "set_cell":
        p, s, k = flat_index(pages, args.get("at") or {})
        c = pages[p]["slots"][s]
        if not c:
            raise ApiErr(400, "bad_args", "at: empty slot")
        if args.get("pos") is not None:
            if args["pos"] not in ("center", "start", "end"):
                raise ApiErr(400, "bad_args", "pos: invalid")
            c["pos"] = args["pos"]
        if args.get("rot") is not None:
            if args["rot"] not in (0, 90, 180, 270):
                raise ApiErr(400, "bad_args", "rot: invalid")
            c["rot"] = args["rot"]
        if args.get("split") is True:
            if not fmt.get("allow_two") or len(c["photos"]) != 1:
                raise ApiErr(400, "bad_args", "split: not allowed")
            pos = positions(pages)
            for k2 in range(k + 1, len(pos)):
                p2, s2 = pos[k2]
                c2 = pages[p2]["slots"][s2]
                if c2:
                    c["photos"].append(c2["photos"].pop(0))
                    if not c2["photos"]:
                        pages[p2]["slots"][s2] = None
                    break
            else:
                if unplaced:
                    c["photos"].append(unplaced.pop(0))
        elif args.get("split") is False and len(c["photos"]) > 1:
            unplaced.extend(c["photos"][1:])
            c["photos"] = c["photos"][:1]
    elif op == "insert_side":
        after = int(args.get("after", len(pages) - 1))
        if not -1 <= after < len(pages):
            raise ApiErr(400, "bad_args", "after: out of range")
        pages.insert(after + 1, {"slots": [None] * len(fmt["slots"])})
        fmt = dict(fmt, sides=fmt["sides"] + 1)
    elif op == "remove_side":
        idx = int(args.get("index", -1))
        if not 0 <= idx < len(pages):
            raise ApiErr(400, "bad_args", "index: out of range")
        if any(pages[idx]["slots"]):
            raise ApiErr(400, "side_not_empty", "index: side has photos")
        pages.pop(idx)
        fmt = dict(fmt, sides=fmt["sides"] - 1)
    else:
        raise ApiErr(400, "bad_args", "op: unknown")
    return pages, sort_ids(photos, set(unplaced)), excluded, fmt


def crop_ratio(p, rot, cw, ch):
    w, h = (p["h"], p["w"]) if rot % 180 else (p["w"], p["h"])
    r, a = w / h, cw / ch
    return 1 - min(r, a) / max(r, a)


def eff_dpi(p, rot, cw, ch):
    w, h = (p["h"], p["w"]) if rot % 180 else (p["w"], p["h"])
    used = h * cw / ch if w / h > cw / ch else w
    return used / (cw / 25.4)


def is_screen(fmt):
    return fmt.get("unit") == "px" or fmt.get("kind") == "screen"


def cell_box(slot, n, gap=2):
    if n < 2:
        return slot["w"], slot["h"]
    if slot["w"] >= slot["h"]:
        return (slot["w"] - gap) / 2, slot["h"]
    return slot["w"], (slot["h"] - gap) / 2


def is_low(fmt, p, rot, cw, ch):
    """print: under 150 effective dpi; screen: fewer than 80 % of the slot's pixels (spec 11.2)."""
    if is_screen(fmt):
        w, h = (p["h"], p["w"]) if rot % 180 else (p["w"], p["h"])
        used = h * cw / ch if w / h > cw / ch else w
        return used / cw < 0.8
    return eff_dpi(p, rot, cw, ch) < 150


def print_slot(fmt, s, c, photos):
    """Slot s as cell c is printed: a single print (formats.follows_photo) stands or lies like its photo."""
    slot = fmt["slots"][s]
    p = photos.get(c["photos"][0]) if c and c.get("photos") else None
    if not F.follows_photo(fmt) or not p:
        return slot
    w, h = (p["h"], p["w"]) if c.get("rot", 0) % 180 else (p["w"], p["h"])
    return F.slot_for_photo(fmt, slot, w, h)


def stats(prj):
    fmt, photos, pages = prj["format"], prj["photos"], prj["pages"]
    filled = placed = heavy = low = used = 0
    gap = 2  # layout.py / render.py: 2 units between two photos of a slot (mm, or px on a screen)
    for pg in pages:
        any_ = False
        for s, c in enumerate(pg["slots"]):
            if not c:
                continue
            any_ = True
            filled += 1
            cw, ch = cell_box(print_slot(fmt, s, c, photos), len(c["photos"]), gap)
            for i in c["photos"]:
                placed += 1
                if crop_ratio(photos[i], c["rot"], cw, ch) >= 0.2:
                    heavy += 1
                if is_low(fmt, photos[i], c["rot"], cw, ch):
                    low += 1
        used += any_
    return {"slots": len(pages) * len(fmt["slots"]), "filled": filled, "photos_placed": placed,
            "unplaced": len(prj["unplaced"]), "cropped_heavy": heavy, "low_res": low, "sides_used": used}


# ------------------------------------------------------------------------------------------------ store

STATE = {"lang": "ro", "picker": "native", "projects": {}, "pick_n": 0}


def now_iso():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def snapshot(prj):
    return copy.deepcopy({"pages": prj["pages"], "unplaced": prj["unplaced"], "excluded": prj["excluded"],
                          "format": prj["format"], "libraries": prj["libraries"], "slideshow": prj["slideshow"]})


def restore(prj, snap):
    for k in ("pages", "unplaced", "excluded", "format", "libraries", "slideshow"):
        prj[k] = snap[k]


def commit(prj, pages, unplaced, excluded, fmt, **more):
    prj["history"].append(snapshot(prj))
    del prj["history"][:-50]
    prj["redo"].clear()
    prj["pages"], prj["unplaced"], prj["excluded"], prj["format"] = pages, unplaced, excluded, fmt
    prj.update(more)
    bump(prj)


def bump(prj):
    prj["version"] += 1
    prj["updated"] = now_iso()


def current_photos(prj):
    """Photos of the folders the album has now (a removed folder's photos stay in memory for undo)."""
    keys = {lib["key"] for lib in prj["libraries"]}
    return {i: p for i, p in prj["photos"].items() if p.get("lib", "") in keys}


def project_view(prj):
    out = {k: copy.deepcopy(prj[k]) for k in ("id", "name", "format", "pages", "unplaced", "excluded",
                                                "version", "created", "updated", "export_dir", "lang_names")}
    photos = current_photos(prj)
    # like server.view: photos = every indexed photo of the folder; in_album = on a page or unplaced (what leaves
    # the album with the folder)
    in_album = placed_ids(prj["pages"]) | set(prj["unplaced"])
    out["libraries"] = [{"key": lib["key"], "path": lib["path"], "name": lib["path"].rstrip("/").split("/")[-1],
                         "photos": sum(1 for p in photos.values() if p.get("lib", "") == lib["key"]),
                         "in_album": sum(1 for i, p in photos.items() if p.get("lib", "") == lib["key"] and i in in_album)}
                        for lib in prj["libraries"]]
    out["library"] = prj["libraries"][0]["path"] if prj["libraries"] else None
    out["stats"] = stats(prj)
    out["scan"] = dict(prj["scan"])
    out["can_undo"] = bool(prj["history"])
    out["can_redo"] = bool(prj["redo"])
    out["export_default"] = prj["export_dir"] or f"{DEMO_HOME}/Albumist/{prj['name']}"
    return out


def visible_ids(prj):
    return [i for i, p in current_photos(prj).items() if not p["dup_of"] and i not in prj["excluded"]]


def new_project(name, libraries, fmt, instant=False, legacy=False):
    pid = secrets.token_hex(6)
    # a v0.1 album migrates to one folder with key "" (spec 11.1); new folders get "f" + sha1(path)[:7]
    libs = [{"key": "" if legacy and k == 0 else lib_key(p), "path": p, "added": now_iso()} for k, p in enumerate(libraries)]
    prj = {
        "id": pid, "name": name, "libraries": libs, "format": fmt, "pages": [], "unplaced": [], "excluded": [],
        "version": 1, "created": now_iso(), "updated": now_iso(), "export_dir": None, "lang_names": STATE["lang"],
        "photos": {}, "scan": {"state": "idle", "done": 0, "total": 0}, "history": [], "redo": [],
        "export": {"state": "idle", "done": 0, "total": 0, "result": None, "error": None}, "scans": 0,
        "slideshow": None, "video": {"state": "idle", "done": 0, "total": 0, "result": None, "error": None},
        "video_path": None,
    }
    prj["pages"] = [{"slots": [None] * len(fmt["slots"])} for _ in range(fmt["sides"])]
    STATE["projects"][pid] = prj
    if instant:
        lib = [p for lb in libs for p in gen_library(lb["path"], lib_count(lb["path"]), key=lb["key"])]
        prj["photos"] = {p["id"]: p for p in lib}
        prj["pages"], prj["unplaced"] = auto_arrange(prj["photos"], fmt, visible_ids(prj))
        prj["scan"] = {"state": "done", "done": len(lib), "total": len(lib)}
        prj["scans"] = 1
    else:
        start_scan(prj, first=True)
    return prj


def start_scan(prj, first=False, place=False, only=None):
    """first: the new album's scan (arranges); only: the key of a folder just added (its photos placed or left
    unplaced); else a rescan of every folder that finds a few new photos in the first one."""
    if prj["scan"]["state"] == "running":
        raise ApiErr(409, "job_running", "scan: already running")
    libs = prj["libraries"]
    if first:
        lib = [p for lb in libs for p in gen_library(lb["path"], lib_count(lb["path"]), key=lb["key"])]
    elif only is not None:
        lb = next(x for x in libs if x["key"] == only)
        known = [p for p in prj["photos"].values() if p.get("lib", "") == only]
        fresh = known or gen_library(lb["path"], lib_count(lb["path"]) // 3, key=only,
                                     base=datetime(2023, 9, 1, 10, 0))
        lib = list(prj["photos"].values()) + ([] if known else fresh)
    else:
        extra = 5
        lb = libs[0]
        lib = list(prj["photos"].values()) + gen_library(lb["path"], extra, start_index=10_000 + prj["scans"] * 100,
                                                       base=datetime(2024, 7, 1, 10, 0), key=lb["key"])
    total = len(lib)
    prj["scan"] = {"state": "running", "phase": "index", "done": 0, "total": 0}

    def run():
        time.sleep(0.6)
        with LOCK:
            prj["scan"]["total"] = total
        # like server.run_scan: done/total restart with each phase (index, thumbs), arrange has no count
        steps = 24
        for k in range(1, steps + 1):
            time.sleep(0.12)
            with LOCK:
                if k <= 12:
                    prj["scan"].update(phase="index", done=int(total * k / 12), total=total)
                elif k < steps:
                    prj["scan"].update(phase="thumbs", done=int(total * (k - 12) / (steps - 13)), total=total)
                else:
                    prj["scan"].update(phase="arrange", done=0, total=0)
        with LOCK:
            prj["photos"] = {p["id"]: p for p in lib}
            # every current photo that is neither on a page, unplaced nor excluded is new to the album
            assigned = placed_ids(prj["pages"]) | set(prj["unplaced"]) | set(prj["excluded"])
            new = [i for i, p in current_photos(prj).items() if i not in assigned and not p["dup_of"]]
            if first:
                prj["pages"], prj["unplaced"] = auto_arrange(prj["photos"], prj["format"], visible_ids(prj))
            elif new:
                prj["unplaced"] = sort_ids(prj["photos"], set(prj["unplaced"]) | set(new))
                if place:
                    pages, unplaced, excluded, fmt = apply_op(prj, "place_by_date", {"photos": new})
                    prj["pages"], prj["unplaced"] = pages, unplaced
            prj["scans"] += 1
            # like server.run_scan: a folder that cannot be reached keeps its photos and is named in "missing"
            # (mock rule: a folder path containing "unplugged")
            missing = [lb["key"] for lb in prj["libraries"] if "unplugged" in lb["path"].lower()]
            prj["scan"] = {"state": "done", "done": total, "total": total,
                           "result": {"photos": total, "missing": missing}}
            bump(prj)

    threading.Thread(target=run, daemon=True).start()


def check_export_dest(prj, dest):
    if not isinstance(dest, str) or not dest.strip() or "fail" in dest.lower():
        raise ApiErr(400, "export_dest_invalid", "dest: not usable")
    d = dest.strip()
    if not (d.startswith("/") or re.match(r"^[A-Za-z]:[\\/]", d)):
        raise ApiErr(400, "export_dest_invalid", "dest: not absolute")
    for lb in prj["libraries"]:
        root = lb["path"].rstrip("/")
        if d.rstrip("/") == root or d.startswith(root + "/"):
            raise ApiErr(400, "export_dest_in_library", "dest: inside a photo folder")
    return d


def start_export(prj, dest):
    if prj["export"]["state"] == "running":
        raise ApiErr(409, "job_running", "export: already running")
    if dest is not None:
        check_export_dest(prj, dest)
    target = (dest or prj["export_dir"] or f"{DEMO_HOME}/Albumist/{prj['name']}").strip()
    fmt = prj["format"]
    jobs = []
    for pi, pg in enumerate(prj["pages"]):
        for s, c in enumerate(pg["slots"]):
            if c:
                jobs.append((pi, s, c))
    total = len(jobs) if fmt["kind"] == "pockets" else len({pi for pi, _, _ in jobs})
    gap = 2  # layout.py / render.py: 2 units between two photos of a slot (mm, or px on a screen)
    prj["export"] = {"state": "running", "done": 0, "total": total, "result": None, "error": None}

    def run():
        steps = 30
        for k in range(1, steps + 1):
            time.sleep(0.1)
            with LOCK:
                prj["export"]["done"] = int(total * k / steps)
        with LOCK:
            low = []
            for pi, s, c in jobs:
                cw, ch = cell_box(print_slot(fmt, s, c, prj["photos"]), len(c["photos"]), gap)
                for i in c["photos"]:
                    if is_low(fmt, prj["photos"][i], c["rot"], cw, ch):
                        d = eff_dpi(prj["photos"][i], c["rot"], cw, ch)
                        low.append({"page": pi + 1, "slot": s + 1, "name": prj["photos"][i]["name"], "dpi": round(d)})
            prj["export_dir"] = target
            prj["export"] = {"state": "done", "done": total, "total": total, "error": None,
                             "result": {"files": total, "dir": target, "low_res": low, "skipped": []}}

    threading.Thread(target=run, daemon=True).start()


# ------------------------------------------------------------------------------------------------ slideshow / video

SLIDESHOW_DEFAULT = {
    "order": "album", "seconds": 4.0, "transition": "crossfade", "transition_seconds": 0.8, "motion": "kenburns",
    "fit": "fill", "resolution": "1080p", "fps": 30, "captions": "none",
    "title": {"show": True, "text": "", "seconds": 3}, "skip": [], "durations": {},
}
RESOLUTIONS = {"1080p": (1920, 1080), "720p": (1280, 720), "4k": (3840, 2160), "vertical": (1080, 1920),
               "square": (1080, 1080), "tablet": (2048, 1536)}
CHOICES = {"order": ("album", "date"), "transition": ("crossfade", "none", "fade_black", "slide", "zoom"),
           "motion": ("kenburns", "none"), "fit": ("fill", "fit_blur", "fit_black"),
           "resolution": tuple(RESOLUTIONS), "fps": (24, 25, 30, 60), "captions": ("none", "date", "date_folder")}
MONTHS_RO = ["ianuarie", "februarie", "martie", "aprilie", "mai", "iunie", "iulie", "august", "septembrie",
             "octombrie", "noiembrie", "decembrie"]


def validate_settings(raw, photos):
    """Like video.validate_settings: unknown keys and out-of-range values are refused (error key bad_settings)."""
    if raw is None:
        return copy.deepcopy(SLIDESHOW_DEFAULT)
    if not isinstance(raw, dict):
        raise ApiErr(400, "bad_settings", "settings: expected an object", "settings")
    s = copy.deepcopy(SLIDESHOW_DEFAULT)
    for k, v in raw.items():
        if k not in s:
            raise ApiErr(400, "bad_settings", f"{k}: unknown setting", k)
        if k in CHOICES:
            if v not in CHOICES[k]:
                raise ApiErr(400, "bad_settings", f"{k}: not allowed", k)
            s[k] = v
        elif k == "seconds":
            s[k] = _num(raw, k, 1, 30)
        elif k == "transition_seconds":
            s[k] = _num(raw, k, 0, 3)
        elif k == "title":
            if not isinstance(v, dict) or set(v) - {"show", "text", "seconds"}:
                raise ApiErr(400, "bad_settings", "title: show/text/seconds", "title")
            t = dict(s["title"])
            if "show" in v:
                t["show"] = bool(v["show"])
            if "text" in v:
                t["text"] = str(v["text"] or "")[:120]
            if "seconds" in v:
                t["seconds"] = _num(v, "seconds", 1, 10)
            s[k] = t
        elif k == "skip":
            if not isinstance(v, list):
                raise ApiErr(400, "bad_settings", "skip: a list of photo ids", k)
            s[k] = [i for i in v if i in photos][:5000]
        elif k == "durations":
            if not isinstance(v, dict):
                raise ApiErr(400, "bad_settings", "durations: photo id -> seconds", k)
            s[k] = {i: _num(v, i, 1, 30) for i in v if i in photos}
    if s["transition_seconds"] >= s["seconds"]:
        raise ApiErr(400, "bad_settings", "transition_seconds: must be shorter than seconds", "transition_seconds")
    return s


def _ease(p):
    return -(math.cos(math.pi * p) - 1) / 2


def _cover_rect(pw, ph, aspect):
    """The largest centred rectangle of the given aspect inside a pw x ph photo."""
    if pw / ph > aspect:
        w = ph * aspect
        return [(pw - w) / 2, 0.0, w, float(ph)]
    h = pw / aspect
    return [0.0, (ph - h) / 2, float(pw), h]


def caption_for(photo, mode, lang):
    if mode == "none" or not photo.get("taken"):
        return None
    d = datetime.fromisoformat(photo["taken"])
    text = f"{d.day} {MONTHS_RO[d.month - 1]} {d.year}" if lang == "ro" else d.strftime("%-d %B %Y")
    if mode == "date_folder" and photo.get("folder"):
        text += " · " + photo["folder"]
    return text


def timeline(prj, s):
    """The spec's video.timeline: clips in album reading order (or by date), Ken Burns rects, transitions."""
    W, H = RESOLUTIONS[s["resolution"]]
    photos = current_photos(prj)
    if s["order"] == "album":
        ids = [i for pg in prj["pages"] for c in pg["slots"] if c for i in c["photos"]]
    else:
        ids = sort_ids(photos, placed_ids(prj["pages"]))
    skip = set(s["skip"])
    ids = [i for i in ids if i not in skip and i in photos]
    title = None
    t = 0.0
    if s["title"]["show"]:
        title = {"text": s["title"]["text"] or prj["name"], "start": 0.0, "end": float(s["title"]["seconds"])}
        t = title["end"]
    kind = s["transition"]
    tr = 0.0 if kind == "none" else float(s["transition_seconds"])
    overlap = tr if kind in ("crossfade", "slide", "zoom") else 0.0
    clips, transitions = [], []
    dirs = [(0, 0), (1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (-1, -1), (1, -1), (-1, 1)]
    for n, pid in enumerate(ids):
        p = photos[pid]
        dur = float(s["durations"].get(pid, s["seconds"]))
        start = t if n == 0 else t - overlap
        end = start + dur
        base = _cover_rect(p["w"], p["h"], W / H) if s["fit"] == "fill" else [0.0, 0.0, float(p["w"]), float(p["h"])]
        frm = [round(v, 2) for v in base]
        if s["motion"] == "kenburns":
            dx, dy = dirs[int(hashlib.sha1(pid.encode()).hexdigest(), 16) % len(dirs)]
            z = 1.12
            w2, h2 = base[2] / z, base[3] / z
            cx = base[0] + base[2] / 2 + dx * (base[2] - w2) / 2
            cy = base[1] + base[3] / 2 + dy * (base[3] - h2) / 2
            to = [round(cx - w2 / 2, 2), round(cy - h2 / 2, 2), round(w2, 2), round(h2, 2)]
        else:
            to = list(frm)
        clips.append({"photo": pid, "start": round(start, 3), "end": round(end, 3), "from": frm, "to": to,
                      "caption": caption_for(p, s["captions"], prj["lang_names"] or "ro")})
        if n and tr:
            transitions.append({"at": round(start if overlap else t, 3), "seconds": tr, "type": kind})
        t = end
    return {"width": W, "height": H, "fps": s["fps"], "duration": round(t, 3), "clips": clips,
            "transitions": transitions, "title": title, "easing": "ease-in-out-sine"}


def slideshow_payload(prj):
    s = prj["slideshow"] or copy.deepcopy(SLIDESHOW_DEFAULT)
    return {"settings": s, "timeline": timeline(prj, s), "version": prj["version"],
            "can_undo": bool(prj["history"]), "can_redo": bool(prj["redo"])}


def start_video(prj, dest):
    if prj["video"]["state"] == "running" or prj["export"]["state"] == "running" or prj["scan"]["state"] == "running":
        raise ApiErr(409, "job_running", "a job is already running")
    tl = timeline(prj, prj["slideshow"] or SLIDESHOW_DEFAULT)
    if not tl["clips"]:
        raise ApiErr(400, "no_photos", "video: no photos to show")
    if dest is None:
        folder = prj["export_dir"] or f"{DEMO_HOME}/Albumist/{prj['name']}"
        dest = f"{folder}/{prj['name']}.mp4"
    elif not isinstance(dest, str) or not dest.lower().endswith(".mp4"):
        raise ApiErr(400, "not_mp4", "dest: must end with .mp4")
    folder = dest.rsplit("/", 1)[0]
    check_export_dest(prj, folder)
    prj["video_path"] = dest
    frames = int(tl["duration"] * tl["fps"])
    prj["video"] = {"state": "running", "done": 0, "total": frames, "result": None, "error": None, "cancel": False}

    def run():
        steps = 40
        for k in range(1, steps + 1):
            time.sleep(0.1)
            with LOCK:
                if prj["video"].get("cancel"):
                    prj["video"] = {"state": "cancelled", "done": 0, "total": frames, "result": None, "error": None}
                    return
                prj["video"]["done"] = int(frames * k / steps)
        with LOCK:
            prj["video"] = {"state": "done", "done": frames, "total": frames, "error": None,
                            "result": {"file": dest, "seconds": tl["duration"], "frames": frames,
                                       "encoder": "h264_videotoolbox", "size": frames * 41_000}}

    threading.Thread(target=run, daemon=True).start()


def frame_svg(prj, t_ms, width):
    s = prj["slideshow"] or SLIDESHOW_DEFAULT
    tl = timeline(prj, s)
    t = t_ms / 1000
    W, H = tl["width"], tl["height"]
    w = max(64, min(1920, width))
    h = round(w * H / W)
    clip = next((c for c in tl["clips"] if c["start"] <= t < c["end"]), tl["clips"][-1] if tl["clips"] else None)
    if tl["title"] and t < tl["title"]["end"] or not clip:
        label = (tl["title"] or {}).get("text") or prj["name"]
        return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">'
                f'<rect width="{w}" height="{h}" fill="#111"/><text x="{w / 2}" y="{h / 2}" fill="#fff" '
                f'font-family="Georgia, serif" font-size="{h * .08:.1f}" text-anchor="middle">{label}</text></svg>')
    p = prj["photos"][clip["photo"]]
    hue = int(p["id"][1:7], 16) % 360
    q = _ease(min(1, max(0, (t - clip["start"]) / (clip["end"] - clip["start"]))))
    zoom = 1 + 0.12 * q if clip["from"] != clip["to"] else 1
    cap = clip["caption"] or ""
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">'
            f'<rect width="{w}" height="{h}" fill="#000"/>'
            f'<g transform="translate({w / 2} {h / 2}) scale({zoom:.3f}) translate({-w / 2} {-h / 2})">'
            f'<rect width="{w}" height="{h}" fill="hsl({hue},52%,70%)"/>'
            f'<path d="M0 {h * .78:.1f}L{w * .3:.1f} {h * .5:.1f}L{w * .5:.1f} {h * .68:.1f}L{w * .68:.1f} {h * .52:.1f}'
            f'L{w} {h * .8:.1f}V{h}H0Z" fill="hsl({(hue + 180) % 360},30%,36%)"/></g>'
            f'<text x="{w * .04:.1f}" y="{h * .93:.1f}" fill="#fff" font-family="sans-serif" '
            f'font-size="{h * .045:.1f}">{cap}</text></svg>')


def seed():
    lib = f"{DEMO_HOME}/Vacanta la mare"
    prj = new_project("Vacanța la mare", [lib], preset("pockets-10x15-2v3h", 200), instant=True, legacy=True)
    pages = prj["pages"]
    # a little variety to look at: a rotated photo, a framed one, a two-photo slot
    if len(pages) > 4:
        c = pages[1]["slots"][2]
        if c:
            c["rot"] = 90
        c = pages[2]["slots"][0]
        if c:
            c["pos"] = "start"
        if prj["unplaced"]:
            c = pages[3]["slots"][3]
            if c:
                c["photos"].append(prj["unplaced"].pop(0))
    prj["updated"] = (datetime.now().astimezone() - timedelta(days=2)).isoformat(timespec="seconds")
    p2 = new_project("Fotocarte de familie", [f"{DEMO_HOME}/Familie", f"{DEMO_HOME}/Telefon Ana 2024"],
                     preset("photobook-a4-4", 100), instant=True)
    p2["updated"] = (datetime.now().astimezone() - timedelta(hours=5)).isoformat(timespec="seconds")
    p3 = new_project("Rama din sufragerie", [f"{DEMO_HOME}/Craciun"], preset("screen-frame-1280x800-1", 100), instant=True)
    p3["updated"] = (datetime.now().astimezone() - timedelta(days=9)).isoformat(timespec="seconds")


# ------------------------------------------------------------------------------------------------ images


def photo_svg(p, max_side):
    k = min(1.0, max_side / max(p["w"], p["h"]))
    W, H = max(1, round(p["w"] * k)), max(1, round(p["h"] * k))
    hue = int(p["id"][1:7], 16) % 360
    m = min(W, H)
    label = p["taken"][:10] if p.get("taken") else "?"
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="hsl({hue},52%,70%)"/><stop offset="1" stop-color="hsl({(hue + 35) % 360},48%,86%)"/>
</linearGradient></defs>
<rect width="{W}" height="{H}" fill="url(#g)"/>
<circle cx="{W * .72:.1f}" cy="{H * .3:.1f}" r="{m * .09:.1f}" fill="hsl({(hue + 50) % 360},90%,93%)"/>
<path d="M0 {H * .78:.1f}L{W * .3:.1f} {H * .5:.1f}L{W * .5:.1f} {H * .68:.1f}L{W * .68:.1f} {H * .52:.1f}L{W} {H * .8:.1f}V{H}H0Z"
 fill="hsl({(hue + 180) % 360},30%,36%)" fill-opacity=".78"/>
<rect x="0" y="0" width="{W}" height="{max(3, H * .025):.1f}" fill="#d9483b"/>
<rect x="0" y="0" width="{max(3, W * .025):.1f}" height="{H}" fill="#2f6fd6"/>
<text x="{W / 2:.1f}" y="{H * .16:.1f}" font-family="Georgia, serif" font-size="{m * .075:.1f}" text-anchor="middle"
 fill="#ffffff" fill-opacity=".9">▲</text>
<text x="{W / 2:.1f}" y="{H * .93:.1f}" font-family="Georgia, serif" font-size="{m * .085:.1f}" text-anchor="middle"
 fill="#ffffff">{label}</text>
</svg>"""


# ------------------------------------------------------------------------------------------------ HTTP


class Handler(BaseHTTPRequestHandler):
    server_version = "AlbumistMock/0.1"
    latency = 0.06

    def log_message(self, fmt, *args):
        if "/img/" not in (args[0] if args else ""):
            super().log_message(fmt, *args)

    # -- plumbing
    def _send(self, status, body, ctype, extra=None):
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _json(self, status, obj):
        self._send(status, json.dumps(obj, ensure_ascii=False), "application/json; charset=utf-8",
                   {"Cache-Control": "no-store"})

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            data = json.loads(self.rfile.read(n).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ApiErr(400, "bad_request", "body: invalid JSON")
        if not isinstance(data, dict):
            raise ApiErr(400, "bad_request", "body: expected an object")
        return data

    def _host_ok(self):
        port = self.server.server_address[1]
        return self.headers.get("Host") in (f"127.0.0.1:{port}", f"localhost:{port}")

    def _token_ok(self, query):
        tok = self.headers.get("X-Albumist-Token") or (query.get("t") or [""])[0]
        return secrets.compare_digest(tok, TOKEN)

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def _dispatch(self, method):
        if not self._host_ok():
            return self._json(403, {"error": "forbidden", "detail": "bad host"})
        url = urlsplit(self.path)
        path, query = unquote(url.path), parse_qs(url.query)
        try:
            if method == "GET" and path == "/":
                html = (WEB / "index.html").read_text("utf-8").replace("__TOKEN__", TOKEN).replace("__VERSION__", VERSION)
                return self._send(200, html, STATIC_MIME[".html"], {
                    "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'self'"})
            if method == "GET" and (path.startswith("/web/") or path == "/favicon.ico"):
                name = path[5:] if path.startswith("/web/") else "favicon.ico"
                if not STATIC_NAME_RE.match(name) or not (WEB / name).is_file():
                    raise ApiErr(404, "not_found", "web: unknown file")
                ctype = STATIC_MIME[Path(name).suffix.lower()]
                return self._send(200, (WEB / name).read_bytes(), ctype, {"Cache-Control": "no-store"})
            if path.startswith("/api/") or path.startswith("/img/") or path.startswith("/mock/"):
                if not self._token_ok(query):
                    raise ApiErr(403, "forbidden", "token: missing or wrong")
                if path.startswith("/img/"):
                    return self._image(path)
                time.sleep(self.latency)
                with LOCK:
                    status, obj = self._api(method, path)
                return self._json(status, obj)
            raise ApiErr(404, "not_found", "path: unknown")
        except ApiErr as e:
            payload = {"error": e.key, "detail": e.detail, **e.extra}
            if e.field:
                payload["field"] = e.field
            self._json(e.status, payload)
        except Exception as e:  # noqa: BLE001 - dev tool: report, never crash the server
            self.log_error("internal error: %r", e)
            self._json(500, {"error": "internal", "detail": "mock server error"})

    def _image(self, path):
        f = re.fullmatch(r"/img/frame/([A-Za-z0-9_-]+)/(\d{1,9})", path)
        if f:
            width = 960
            try:
                width = int((parse_qs(urlsplit(self.path).query).get("w") or ["960"])[0])
            except ValueError:
                pass
            with LOCK:
                prj = STATE["projects"].get(f.group(1))
                if not prj:
                    raise ApiErr(404, "project_not_found", "img: unknown project")
                svg = frame_svg(prj, int(f.group(2)), width)
            return self._send(200, svg, "image/svg+xml", {"Cache-Control": "no-store",
                                                          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'"})
        m = re.fullmatch(r"/img/(thumb|full)/([A-Za-z0-9_-]+)/([A-Za-z0-9_-]+)", path)
        if not m:
            raise ApiErr(404, "not_found", "img: bad path")
        with LOCK:
            prj = STATE["projects"].get(m.group(2))
            photo = prj and prj["photos"].get(m.group(3))
        if not photo:
            raise ApiErr(404, "not_found", "img: unknown photo")
        if m.group(1) == "full":
            time.sleep(0.15)
        svg = photo_svg(photo, 480 if m.group(1) == "thumb" else 1600)
        return self._send(200, svg, "image/svg+xml", {"Cache-Control": "private, max-age=600",
                                                      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'"})

    def _project(self, pid):
        prj = STATE["projects"].get(pid)
        if not prj:
            raise ApiErr(404, "project_not_found", "project: unknown id")
        return prj

    def _check_version(self, prj, body):
        if body.get("version") != prj["version"]:
            raise ApiErr(409, "stale_version", "version: stale")

    def _api(self, method, path):
        if method == "GET" and path == "/api/state":
            items = []
            for prj in STATE["projects"].values():
                st = stats(prj)
                cover = next((c["photos"][0] for pg in prj["pages"] for c in pg["slots"] if c), None)
                items.append({"id": prj["id"], "name": prj["name"], "format_name": prj["format"]["name"][STATE["lang"]],
                              "photos": len(visible_ids(prj)), "placed": st["photos_placed"], "sides": prj["format"]["sides"],
                              "updated": prj["updated"], "cover": cover})
            return 200, {"version": VERSION, "lang": STATE["lang"], "projects": items,
                         "pick_folder": STATE["picker"] != "unsupported"}
        if method == "GET" and path == "/api/formats":
            return 200, {"presets": copy.deepcopy(PRESETS), "capacities": CAPACITIES,
                         "standard_sizes": copy.deepcopy(STANDARD_SIZES), "templates": copy.deepcopy(TEMPLATES),
                         "size_groups": copy.deepcopy(SIZE_GROUPS),
                         "preset_group_list": copy.deepcopy(PRESET_GROUP_LIST), "preset_groups": dict(PRESET_GROUPS)}
        if method == "POST" and path == "/api/formats/preview":
            body = self._body()
            if "preset" in body:
                cap = body.get("capacity")
                if cap is not None and (not isinstance(cap, int) or not 1 <= cap <= 5000):
                    raise ApiErr(400, "bad_format", "capacity: out of range")
                return 200, {"format": preset(body["preset"], cap)}
            if isinstance(body.get("custom"), dict):
                return 200, {"format": custom(body["custom"])}
            if isinstance(body.get("standard"), dict):
                return 200, {"format": from_standard(body["standard"])}
            raise ApiErr(400, "bad_request", "body: preset, custom or standard required")
        if method == "POST" and path == "/api/pick-save-file":
            time.sleep(0.3)
            mode = STATE["picker"]
            if mode in ("unsupported", "cancel"):
                return 200, {mode if mode == "unsupported" else "cancelled": True}
            name = str(self._body().get("suggested") or "Album.mp4").replace("/", "-")[:120]
            return 200, {"path": f"{DEMO_HOME}/Movies/{name}"}
        if method == "POST" and path in ("/api/pick-folder", "/api/pick-export-folder"):
            time.sleep(0.4)
            mode = STATE["picker"]
            if mode == "unsupported":
                return 200, {"unsupported": True}
            if mode == "cancel":
                return 200, {"cancelled": True}
            if path == "/api/pick-export-folder":
                pid = self._body().get("project")
                prj = STATE["projects"].get(pid) if isinstance(pid, str) else None
                # like server.album_folder_in: a folder that holds files gets an <album> folder inside it
                desktop = DEMO_HOME.rsplit("/", 1)[0] + "/Desktop"
                return 200, {"path": f"{desktop}/{prj['name']}" if prj else desktop}
            names = ["Vacanta la munte 2024", "Botez Maria", "Telefon 2023-2024", "Gol (empty)"]
            name = names[STATE["pick_n"] % len(names)]
            STATE["pick_n"] += 1
            lib = f"{DEMO_HOME}/{name}"
            return 200, {"path": lib, "count": lib_count(lib)}
        if method == "POST" and path == "/mock/picker":
            mode = self._body().get("mode")
            if mode not in ("native", "unsupported", "cancel"):
                raise ApiErr(400, "bad_request", "mode: native|unsupported|cancel")
            STATE["picker"] = mode
            return 200, {"mode": mode}
        if method == "POST" and path == "/api/settings":
            lang = self._body().get("lang")
            if lang not in ("ro", "en"):
                raise ApiErr(400, "bad_request", "lang: ro or en")
            STATE["lang"] = lang
            return 200, {"lang": lang}
        if method == "POST" and path == "/api/reveal":
            body = self._body()
            prj = self._project(body.get("project"))
            if body.get("what") not in ("export", "library"):
                raise ApiErr(400, "bad_request", "what: export or library")
            key = body.get("key")
            if key is not None and not any(lb["key"] == key for lb in prj["libraries"]):
                raise ApiErr(404, "folder_missing", "key: not a folder of this album")
            return 200, {"opened": True}
        if method == "POST" and path == "/api/projects":
            body = self._body()
            name = str(body.get("name") or "").strip()[:120]
            if not name:
                raise ApiErr(400, "bad_name", "name: empty")
            libs = check_libraries(body["libraries"] if "libraries" in body else [body.get("library")])
            fmt = validate(body.get("format"))
            return 200, {"id": new_project(name, libs, fmt)["id"]}

        m = re.fullmatch(r"/api/projects/([A-Za-z0-9_-]+)(?:/([a-z_-]+(?:/[a-z_]+)?))?", path)
        if not m:
            raise ApiErr(404, "not_found", "path: unknown")
        prj, action = self._project(m.group(1)), m.group(2)
        if action is None and method == "GET":
            return 200, project_view(prj)
        if action is None and method == "DELETE":
            del STATE["projects"][prj["id"]]
            return 200, {"deleted": True}
        if action == "photos" and method == "GET":
            photos = current_photos(prj)
            return 200, {"photos": [copy.deepcopy(photos[i]) for i in sort_ids(photos, photos)]}
        if action == "export" and method == "GET":
            return 200, copy.deepcopy(prj["export"])
        if action == "slideshow" and method == "GET":
            return 200, slideshow_payload(prj)
        if action == "video" and method == "GET":
            return 200, {k: v for k, v in prj["video"].items() if k != "cancel"}
        if method != "POST":
            raise ApiErr(404, "not_found", "path: unknown")
        body = self._body()
        if action == "export":
            start_export(prj, body.get("dest"))
            return 200, {"started": True}
        if action == "rescan":
            start_scan(prj, place=bool(body.get("place")))
            return 200, {"started": True}
        if action == "video":
            start_video(prj, body.get("dest"))
            return 200, {"started": True}
        if action == "video/cancel":
            if prj["video"]["state"] == "running":
                prj["video"]["cancel"] = True
            return 200, {"cancelled": True}
        if prj["scan"]["state"] == "running":
            raise ApiErr(409, "job_running", "scan: running")
        self._check_version(prj, body)
        if action == "folders":
            self._folders(prj, body)
        elif action == "export-dir":
            d = body.get("export_dir")
            prj["export_dir"] = None if d is None else check_export_dest(prj, d)
            bump(prj)
        elif action == "slideshow":
            settings = validate_settings(body.get("settings"), current_photos(prj))
            commit(prj, prj["pages"], prj["unplaced"], prj["excluded"], prj["format"], slideshow=settings)
            return 200, slideshow_payload(prj)
        elif action == "op":
            pages, unplaced, excluded, fmt = apply_op(prj, body.get("op"), body)
            commit(prj, pages, unplaced, excluded, fmt)
        elif action == "arrange":
            pages, unplaced = auto_arrange(prj["photos"], prj["format"], visible_ids(prj))
            commit(prj, pages, unplaced, list(prj["excluded"]), prj["format"])
        elif action == "format":
            fmt = validate(body.get("format"))
            if body.get("rearrange"):
                pages, unplaced = auto_arrange(prj["photos"], fmt, visible_ids(prj))
            else:
                n = len(fmt["slots"])
                cells = [c for pg in prj["pages"] for c in pg["slots"] if c] if n != len(prj["format"]["slots"]) else None
                if cells is None:
                    pages = copy.deepcopy(prj["pages"][:fmt["sides"]])
                    overflow = [i for pg in prj["pages"][fmt["sides"]:] for c in pg["slots"] if c for i in c["photos"]]
                else:
                    pages, overflow = [], []
                    flat = list(cells)
                    for _ in range(fmt["sides"]):
                        pages.append({"slots": [flat.pop(0) if flat else None for _ in range(n)]})
                    overflow = [i for c in flat for i in c["photos"]]
                while len(pages) < fmt["sides"]:
                    pages.append({"slots": [None] * n})
                unplaced = sort_ids(prj["photos"], set(prj["unplaced"]) | set(overflow))
            commit(prj, pages, unplaced, list(prj["excluded"]), fmt)
        elif action == "rename":
            name = str(body.get("name") or "").strip()[:120]
            if not name:
                raise ApiErr(400, "bad_request", "name: empty")
            prj["name"] = name
            bump(prj)
        elif action in ("undo", "redo"):
            src, dst = (prj["history"], prj["redo"]) if action == "undo" else (prj["redo"], prj["history"])
            if not src:
                raise ApiErr(400, "bad_args", f"{action}: nothing to {action}")
            dst.append(snapshot(prj))
            restore(prj, src.pop())
            bump(prj)
        else:
            raise ApiErr(404, "not_found", "path: unknown")
        return 200, project_view(prj)

    def _folders(self, prj, body):
        """POST /api/projects/<id>/folders: {"add": path, "place": "by_date"|"unplaced"} or {"remove": key}."""
        libs = prj["libraries"]
        if "add" in body:
            path = check_library(body.get("add"))
            if any(overlaps(path, lb["path"]) for lb in libs):
                raise ApiErr(400, "folder_overlaps", "add: overlaps a folder of the album")
            if len(libs) >= 20:
                raise ApiErr(400, "too_many_folders", "add: at most 20 folders")
            place = body.get("place", "unplaced")
            if place not in ("by_date", "unplaced"):
                raise ApiErr(400, "bad_args", "place: by_date or unplaced")
            key = lib_key(path)
            commit(prj, prj["pages"], prj["unplaced"], prj["excluded"], prj["format"],
                   libraries=libs + [{"key": key, "path": path, "added": now_iso()}])
            start_scan(prj, place=place == "by_date", only=key)
        elif "remove" in body:
            key = body.get("remove")
            if not any(lb["key"] == key for lb in libs):
                raise ApiErr(404, "folder_not_found", "remove: not a folder of this album")
            if len(libs) == 1:
                raise ApiErr(400, "last_folder", "remove: the album keeps at least one folder")
            gone = {i for i, p in prj["photos"].items() if p.get("lib", "") == key}
            pages = copy.deepcopy(prj["pages"])
            for pg in pages:
                for s, c in enumerate(pg["slots"]):
                    if c:
                        c["photos"] = [i for i in c["photos"] if i not in gone]
                        if not c["photos"]:
                            pg["slots"][s] = None
            commit(prj, pages, [i for i in prj["unplaced"] if i not in gone],
                   [i for i in prj["excluded"] if i not in gone], prj["format"],
                   libraries=[lb for lb in libs if lb["key"] != key])
        else:
            raise ApiErr(400, "bad_args", "folders: add or remove")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--empty", action="store_true", help="start with no albums")
    ap.add_argument("--picker", choices=["native", "unsupported", "cancel"], default="native")
    ap.add_argument("--latency", type=int, default=60, help="extra ms per API call")
    ap.add_argument("--lang", choices=["ro", "en"], default="ro")
    ap.add_argument("--open", action="store_true", help="open the default browser")
    args = ap.parse_args()
    STATE["picker"], STATE["lang"] = args.picker, args.lang
    Handler.latency = args.latency / 1000
    if not args.empty:
        seed()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    url = f"http://127.0.0.1:{args.port}/"
    print(f"Albumist mock: {url}  (picker={args.picker}, albums={len(STATE['projects'])})", flush=True)
    if args.open:
        webbrowser.open(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
