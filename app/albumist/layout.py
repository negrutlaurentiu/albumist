"""Pages: the automatic arrangement and every edit operation on it. Pure functions on plain dicts, no I/O.

A layout state is {"pages": [...], "unplaced": [ids], "excluded": [ids]}; a page is {"slots": [cell | None]} with
one entry per format slot; a cell is {"photos": [1 or 2 ids], "pos": "center"|"start"|"end", "rot": 0|90|180|270}.

The one fill rule (`_fill`) is shared by auto_arrange and every re-flow: slots are filled in album order from a
queue of units (a unit is a cell to place); each slot takes the earliest unit within LOOKAHEAD whose orientation
fits it. A unit may be passed over at most LOOKAHEAD - 1 times; after that it goes into the next slot whatever its
shape. Without that bound one portrait photo among landscapes in an all-landscape album would be pushed back
forever. When nothing fits, two NEW single photos of the opposite shape share the slot (allow_two), else the next
unit goes in and is cropped. Cells that already exist are never merged, so a re-flow never undoes the user's edits.
Photos the user places by hand are pinned: shifted content re-flows around them but never goes ahead of them, so a
placed photo lands where it was dropped (cropped if it must) instead of being pushed back out to unplaced.
A format that prints each photo in its own orientation (formats.follows_photo) has no slot shape to match: every photo
fits, and stats measure each photo against its slot turned to it (formats.slot_for_photo), as render.py prints it.
"""

from __future__ import annotations

import copy
import re
from collections import deque

from .formats import MAX_SIDES, follows_photo, is_px, slot_for_photo, slot_orient

LOOKAHEAD = 4
POSITIONS = ("center", "start", "end")
ROTATIONS = (0, 90, 180, 270)
GAP_MM = 2.0            # between two photos sharing a slot
HEAVY_CROP = 0.2        # stats: crop_ratio at or above this is "cropped_heavy"
LOW_DPI = 150           # stats: effective dpi below this is "low_res" (printed albums)
LOW_FACTOR = 0.8        # stats: screen albums, fewer source pixels per screen pixel than this is "low_res"
MAX_IDS_PER_OP = 20000

_OPPOSITE = {"portrait": "landscape", "landscape": "portrait"}


class OpError(ValueError):
    """An edit that cannot be applied. `key` is a stable message key the UI translates:
    unknown_op, bad_args, bad_state, bad_index, unknown_photo, not_unplaced, not_excluded, slot_empty,
    two_not_allowed, nothing_to_split, side_not_empty, last_side, too_many_sides."""

    def __init__(self, key: str, detail: str = ""):
        super().__init__(f"{key}: {detail}" if detail else key)
        self.key = key
        self.detail = detail or key


# ---------------------------------------------------------------- geometry

def photo_orient(w, h) -> str:
    w, h = float(w or 0), float(h or 0)
    if h > w * 1.05:
        return "portrait"
    if w > h * 1.05:
        return "landscape"
    return "square"


def _dims(photo: dict | None, rot: int) -> tuple[float, float]:
    if not photo:
        return 0.0, 0.0
    w, h = float(photo.get("w") or 0), float(photo.get("h") or 0)
    return (h, w) if rot % 180 == 90 else (w, h)


def _orient_of(photos: dict, pid: str, rot: int = 0) -> str:
    p = photos.get(pid)
    if not p:
        return "square"
    w, h = _dims(p, rot)
    if w > 0 and h > 0:
        return photo_orient(w, h)
    o = p.get("orient", "square")
    return _OPPOSITE.get(o, o) if rot % 180 == 90 else o


BLEED_EDGE_MM = 0.01  # a photobook slot this close to the page edge prints on into the bleed (render.py's eps)


def printed_box(fmt: dict, slot: dict) -> dict:
    """The area a slot's photo is stretched over in the export file (render.py), which is what its crop and its
    effective dpi are measured on: the slot grown by the bleed on every side for a print of its own (pockets), on
    the sides that touch the page edge for a photobook page; a screen album, or no bleed, is the slot itself."""
    bleed = float(fmt.get("bleed_mm") or 0)
    if bleed <= 0 or is_px(fmt):
        return slot
    x, y, w, h = (float(slot[k]) for k in ("x", "y", "w", "h"))
    if fmt.get("kind") != "photobook":
        return {"x": x - bleed, "y": y - bleed, "w": w + 2 * bleed, "h": h + 2 * bleed}
    pw, ph = float(fmt["page"]["w"]), float(fmt["page"]["h"])
    left = x - bleed if x <= BLEED_EDGE_MM else x
    top = y - bleed if y <= BLEED_EDGE_MM else y
    right = x + w + bleed if x + w >= pw - BLEED_EDGE_MM else x + w
    bottom = y + h + bleed if y + h >= ph - BLEED_EDGE_MM else y + h
    return {"x": left, "y": top, "w": right - left, "h": bottom - top}


def cell_boxes(slot: dict, n: int) -> list[dict]:
    """Where each photo of a cell sits inside its slot (mm): one photo fills it; two are split along the long side
    (side by side in a landscape or square slot, stacked in a portrait one) with GAP_MM between them."""
    x, y, w, h = (float(slot.get(k, 0)) for k in ("x", "y", "w", "h"))
    if n <= 1:
        return [{"x": x, "y": y, "w": w, "h": h}]
    if w >= h:
        cw = (w - GAP_MM) / 2
        return [{"x": x, "y": y, "w": cw, "h": h}, {"x": x + cw + GAP_MM, "y": y, "w": cw, "h": h}]
    ch = (h - GAP_MM) / 2
    return [{"x": x, "y": y, "w": w, "h": ch}, {"x": x, "y": y + ch + GAP_MM, "w": w, "h": ch}]


def crop_ratio(photo_w, photo_h, rot, slot_w, slot_h) -> float:
    """Share of the photo (turned by rot) cut away when it fills a slot_w x slot_h box: 0 = none, 0.5 = half."""
    pw, ph, sw, sh = float(photo_w or 0), float(photo_h or 0), float(slot_w or 0), float(slot_h or 0)
    if min(pw, ph, sw, sh) <= 0:
        return 0.0
    if int(rot or 0) % 180 == 90:
        pw, ph = ph, pw
    r, a = pw / ph, sw / sh
    return 1.0 - min(r, a) / max(r, a)


def pixel_factor(photo: dict, rot: int, slot: dict, n_in_slot: int) -> float:
    """Source pixels per slot unit once the photo is cropped to fill its box (the first box when it shares the slot):
    per mm for a printed album, per screen pixel for a screen album (under 1: the photo is enlarged). 0 = unknown."""
    pw, ph = _dims(photo, int(rot or 0))
    box = cell_boxes(slot, n_in_slot)[0]
    if min(pw, ph, box["w"], box["h"]) <= 0:
        return 0.0
    return min(pw / box["w"], ph / box["h"])


def effective_dpi(photo: dict, rot: int, slot: dict, n_in_slot: int) -> float:
    """Source pixels per inch once the photo is cropped to fill its box. Printed (mm) albums only: a screen album
    has no inches, use pixel_factor / is_low_res there."""
    return 25.4 * pixel_factor(photo, rot, slot, n_in_slot)


def is_low_res(photo: dict, rot: int, slot: dict, n_in_slot: int, fmt: dict) -> bool:
    """True when the photo is too small for its place: under LOW_DPI effective dpi in print, or (screen album) fewer
    than LOW_FACTOR source pixels per screen pixel along the slot. A photo of unknown size is not flagged."""
    factor = pixel_factor(photo, rot, slot, n_in_slot)
    if factor <= 0:
        return False
    return factor < LOW_FACTOR if is_px(fmt) else 25.4 * factor < LOW_DPI


# ---------------------------------------------------------------- order

_DIGITS = re.compile(r"(\d+)")


def _natkey(s: str) -> tuple:
    """Natural order ("IMG_2" before "IMG_10"), case ignored, then the exact text. The parts alternate text/number
    from the same start, so two keys always compare like with like; the exact text is a separate last element (once
    appended to the parts, it met a number where one name ends and the other goes on with digits: "" and "2024 Vara")."""
    parts = _DIGITS.split(s or "")
    return tuple(int(p) if i % 2 else p.casefold() for i, p in enumerate(parts)), s or ""


def sort_ids(photos: dict, ids) -> list[str]:
    """The album's date order. Dated photos by taken time (then folder, name, id). An undated photo follows the
    dated photo that precedes it in its own folder (folder/name order); with none before it, it goes at the end.
    Unknown ids are dropped; duplicates in `ids` are kept once."""
    known = [i for i in dict.fromkeys(ids) if i in photos]
    def fkey(i):
        p = photos[i]
        return (_natkey(p.get("folder", "")), _natkey(p.get("name", "")), i)
    dated = sorted((i for i in known if photos[i].get("taken")), key=lambda i: (photos[i]["taken"], fkey(i)))
    undated = [i for i in known if not photos[i].get("taken")]
    if not undated:
        return dated
    by_folder: dict[str, list[str]] = {}
    for i in known:
        by_folder.setdefault(photos[i].get("folder", ""), []).append(i)
    after: dict[str, list[str]] = {}
    tail: list[str] = []
    for folder in sorted(by_folder, key=_natkey):
        last = None
        for i in sorted(by_folder[folder], key=fkey):
            if photos[i].get("taken"):
                last = i
            elif last is not None:
                after.setdefault(last, []).append(i)
            else:
                tail.append(i)
    out: list[str] = []
    for i in dated:
        out.append(i)
        out.extend(after.get(i, ()))
    out.extend(tail)
    return out


def _sorted_keep(photos: dict, ids) -> list[str]:
    """sort_ids, but ids the index no longer knows are kept (at the end) instead of silently dropped."""
    ids = list(dict.fromkeys(ids))
    return sort_ids(photos, ids) + [i for i in ids if i not in photos]


# ---------------------------------------------------------------- the fill rule

class _Unit:
    """A cell waiting for a slot. fresh: a new single photo (may share a slot with the next fresh one).
    pinned: photos the user just placed; nothing that was already in the album may go ahead of them."""
    __slots__ = ("cell", "fresh", "pinned", "orient", "skips")

    def __init__(self, cell: dict, fresh: bool, photos: dict, pinned: bool = False):
        self.cell, self.fresh, self.pinned, self.skips = cell, fresh, pinned, 0
        ids, rot = cell["photos"], cell.get("rot", 0)
        if len(ids) == 1:
            self.orient = _orient_of(photos, ids[0], rot)
        else:  # two portraits side by side read as a landscape, two landscapes stacked as a portrait
            shapes = {_orient_of(photos, i, rot) for i in ids}
            self.orient = _OPPOSITE.get(shapes.pop(), "square") if len(shapes) == 1 else "square"


def _new_cell(ids: list[str]) -> dict:
    return {"photos": list(ids), "pos": "center", "rot": 0}


def _fits(unit_orient: str, slot_o: str) -> bool:
    return unit_orient == "square" or slot_o == "square" or unit_orient == slot_o


def _fill(units: list[_Unit], slots: list[dict], allow_two: bool, follow: bool = False) -> tuple[list, list]:
    """Fill `slots` (geometry, album order) from the `units` queue. Returns (cells per slot, units left over).
    follow: the format prints each photo in its own orientation, so every photo fits every slot."""
    q = deque(units)
    out: list = []
    for slot in slots:
        if not q:
            out.append(None)
            continue
        so = "square" if follow else slot_orient(slot)
        window = 1 if q[0].skips >= LOOKAHEAD - 1 else min(LOOKAHEAD, len(q))
        if q[0].pinned:
            window = next((j for j in range(window) if not q[j].pinned), window)
        pick = next((j for j in range(window) if _fits(q[j].orient, so)), None)
        if pick is None:
            if (allow_two and so in _OPPOSITE and len(q) >= 2
                    and all(u.fresh and len(u.cell["photos"]) == 1 and u.orient == _OPPOSITE[so]
                            for u in (q[0], q[1]))):
                a, b = q.popleft(), q.popleft()
                out.append(_new_cell(a.cell["photos"] + b.cell["photos"]))
                continue
            pick = 0
        for k in range(pick):
            q[k].skips += 1
        unit = q[pick]
        del q[pick]
        out.append(unit.cell)
    return out, list(q)


def _chunk(cells: list, n: int) -> list[dict]:
    return [{"slots": cells[i:i + n]} for i in range(0, len(cells), n)]


def auto_arrange(photos: dict, fmt: dict, ids: list[str] | None = None) -> tuple[list, list]:
    """(pages, unplaced): `ids` (default: every photo that is not a duplicate) in date order, filled side by side;
    what does not fit the album's capacity goes to unplaced. Deterministic."""
    if ids is None:
        ids = [i for i, p in photos.items() if not p.get("dup_of")]
    order = sort_ids(photos, ids)
    units = [_Unit(_new_cell([i]), True, photos) for i in order]
    n = len(fmt["slots"])
    cells, rest = _fill(units, list(fmt["slots"]) * int(fmt["sides"]), bool(fmt.get("allow_two")), follows_photo(fmt))
    return _chunk(cells, n), [pid for u in rest for pid in u.cell["photos"]]


def _same_slots(a: dict | None, b: dict) -> bool:
    """True when two formats have the same slots on a side (same count, positions and sizes)."""
    if not a:
        return False
    key = lambda f: [tuple(round(float(s[k]), 3) for k in ("x", "y", "w", "h")) for s in f["slots"]]  # noqa: E731
    return key(a) == key(b)


def refit(state: dict, fmt: dict, photos: dict, old_fmt: dict | None = None) -> dict:
    """The state re-flowed into another format WITHOUT re-sorting: every placed cell keeps its album order (and its
    pos/rot), two-photo cells are split when the new format does not allow two, overflow goes to unplaced.
    For a format change with "rearrange": false.

    When `old_fmt` has the same slots (a capacity change), the pages stay exactly as they are: sides are added empty
    at the end or cut from the end (their photos go to unplaced). Re-flowing them would let the orientation lookahead
    move photos the user left where they are, a little further on every change."""
    allow_two = bool(fmt.get("allow_two"))
    old_pages = state.get("pages", [])
    n = len(fmt["slots"])
    if _same_slots(old_fmt, fmt) and all(len(pg.get("slots", [])) == n for pg in old_pages) and (allow_two or all(
            len(c["photos"]) <= 1 for pg in old_pages for c in pg.get("slots", []) if c and c.get("photos"))):
        sides = int(fmt["sides"])
        pages = [{"slots": [copy.deepcopy(c) if c and c.get("photos") else None for c in pg["slots"]]}
                 for pg in old_pages[:sides]]
        pages += [{"slots": [None] * n} for _ in range(sides - len(pages))]
        cut = [pid for pg in old_pages[sides:] for c in pg.get("slots", []) if c for pid in c.get("photos", [])]
        return {
            "pages": pages,
            "unplaced": _sorted_keep(photos, list(state.get("unplaced", [])) + cut),
            "excluded": list(state.get("excluded", [])),
        }
    cells = [copy.deepcopy(c) for pg in old_pages for c in pg.get("slots", []) if c and c.get("photos")]
    units = []
    for c in cells:
        if len(c["photos"]) > 1 and not allow_two:
            units.extend(_Unit(dict(c, photos=[pid]), False, photos) for pid in c["photos"])
        else:
            units.append(_Unit(c, False, photos))
    out, rest = _fill(units, list(fmt["slots"]) * int(fmt["sides"]), allow_two, follows_photo(fmt))
    overflow = [pid for u in rest for pid in u.cell["photos"]]
    return {
        "pages": _chunk(out, len(fmt["slots"])),
        "unplaced": _sorted_keep(photos, list(state.get("unplaced", [])) + overflow),
        "excluded": list(state.get("excluded", [])),
    }


# ---------------------------------------------------------------- state checks

def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _copy_state(state: dict, fmt: dict) -> dict:
    """A deep, checked copy: the caller's state is never mutated, and a malformed one is refused, not repaired."""
    if not isinstance(state, dict):
        raise OpError("bad_state", "state must be an object")
    n = len(fmt["slots"])
    pages = state.get("pages")
    if not isinstance(pages, list) or len(pages) != int(fmt["sides"]):
        raise OpError("bad_state", "pages must have one entry per side")
    out_pages = []
    for i, page in enumerate(pages):
        slots = page.get("slots") if isinstance(page, dict) else None
        if not isinstance(slots, list) or len(slots) != n:
            raise OpError("bad_state", f"page {i} must have {n} slots")
        cells = []
        for cell in slots:
            if cell is None or (isinstance(cell, dict) and not cell.get("photos")):
                cells.append(None)
                continue
            if not isinstance(cell, dict) or not isinstance(cell["photos"], list) or len(cell["photos"]) > 2 \
                    or not all(isinstance(p, str) for p in cell["photos"]):
                raise OpError("bad_state", f"page {i} has a malformed slot")
            pos = cell.get("pos", "center")
            rot = cell.get("rot", 0)
            cells.append({"photos": list(cell["photos"]), "pos": pos if pos in POSITIONS else "center",
                          "rot": rot if rot in ROTATIONS and _is_int(rot) else 0})
        out_pages.append({"slots": cells})
    lists = {}
    for key in ("unplaced", "excluded"):
        v = state.get(key, [])
        if not isinstance(v, list) or not all(isinstance(p, str) for p in v):
            raise OpError("bad_state", f"{key} must be a list of ids")
        lists[key] = list(v)
    return {"pages": out_pages, **lists}


def _loc(args: dict, key: str, st: dict, fmt: dict) -> tuple[int, int]:
    at = args.get(key)
    if not isinstance(at, dict) or not _is_int(at.get("page")) or not _is_int(at.get("slot")):
        raise OpError("bad_args", f"{key} must be {{page, slot}} with whole numbers")
    p, s = at["page"], at["slot"]
    if not (0 <= p < len(st["pages"]) and 0 <= s < len(fmt["slots"])):
        raise OpError("bad_index", f"{key} is outside the album")
    return p, s


def _ids(args: dict, key: str, photos: dict) -> list[str]:
    ids = args.get(key)
    if not isinstance(ids, list) or not ids or len(ids) > MAX_IDS_PER_OP or not all(isinstance(i, str) for i in ids):
        raise OpError("bad_args", f"{key} must be a non-empty list of photo ids")
    missing = [i for i in ids if i not in photos]
    if missing:
        raise OpError("unknown_photo", f"unknown photo {missing[0][:24]}")
    return list(dict.fromkeys(ids))


def _flat(st: dict) -> list:
    return [c for pg in st["pages"] for c in pg["slots"]]


def _set_flat(st: dict, flat: list, n: int) -> None:
    st["pages"] = _chunk(flat, n)


# ---------------------------------------------------------------- re-flow from an insertion point

def _insert_at(st: dict, fmt: dict, photos: dict, ids: list[str], f0: int) -> dict:
    """Insert NEW photos before flat slot f0. Contents from f0 on move forward, re-flowed with the fill rule, up to
    the first page that has room for everything; slots before f0 never change; album overflow -> unplaced."""
    n = len(fmt["slots"])
    flat = _flat(st)
    total = len(flat)
    if f0 >= total:  # no slot left after the photo's place: it stays unplaced
        return st
    taken = set(ids)
    st["unplaced"] = [i for i in st["unplaced"] if i not in taken]
    if flat[f0] is None and len(ids) == 1:
        flat[f0] = _new_cell(ids)
        _set_flat(st, flat, n)
        return st
    new_units = [_Unit(_new_cell([i]), True, photos, pinned=True) for i in sort_ids(photos, ids)]
    existing: list[dict] = []
    k, end = f0, (f0 // n + 1) * n
    while True:
        existing.extend(c for c in flat[k:end] if c is not None)
        if end - f0 >= len(new_units) + len(existing) or end >= total:
            break
        k, end = end, end + n
    units = new_units + [_Unit(c, False, photos) for c in existing]
    geoms = [fmt["slots"][f % n] for f in range(f0, end)]
    cells, rest = _fill(units, geoms, bool(fmt.get("allow_two")), follows_photo(fmt))
    flat[f0:end] = cells
    _set_flat(st, flat, n)
    overflow = [pid for u in rest for pid in u.cell["photos"]]
    if overflow:
        st["unplaced"] = _sorted_keep(photos, st["unplaced"] + overflow)
    return st


# ---------------------------------------------------------------- operations

def _op_swap(st, fmt, photos, args):
    pa, sa = _loc(args, "a", st, fmt)
    pb, sb = _loc(args, "b", st, fmt)
    a, b = st["pages"][pa]["slots"], st["pages"][pb]["slots"]
    a[sa], b[sb] = b[sb], a[sa]
    return st, fmt


def _require_unplaced(st, ids):
    pool = set(st["unplaced"])
    bad = [i for i in ids if i not in pool]
    if bad:
        raise OpError("not_unplaced", f"photo {bad[0][:24]} is not in the unplaced list")


def _op_place(st, fmt, photos, args):
    ids = _ids(args, "photos", photos)
    _require_unplaced(st, ids)
    p, s = _loc(args, "at", st, fmt)
    return _insert_at(st, fmt, photos, ids, p * len(fmt["slots"]) + s), fmt


def _op_place_by_date(st, fmt, photos, args):
    ids = _ids(args, "photos", photos)
    _require_unplaced(st, ids)
    placed = [pid for c in _flat(st) if c for pid in c["photos"]]
    rank = {pid: r for r, pid in enumerate(sort_ids(photos, placed + ids))}
    for pid in sort_ids(photos, ids):
        r = rank[pid]
        flat = _flat(st)
        target = next((f for f, c in enumerate(flat) if c and any(rank.get(x, -1) > r for x in c["photos"])), None)
        if target is None:
            target = max((f for f, c in enumerate(flat) if c), default=-1) + 1
        while target > 0 and flat[target - 1] is None:  # an empty slot right before its place: take it, shift nothing
            target -= 1
        st = _insert_at(st, fmt, photos, [pid], target)
    return st, fmt


def _op_unplace(st, fmt, photos, args):
    cells = args.get("cells")
    if not isinstance(cells, list) or not cells or len(cells) > MAX_IDS_PER_OP:
        raise OpError("bad_args", "cells must be a non-empty list of {page, slot, index?}")
    drop: dict[tuple[int, int], set | None] = {}
    for c in cells:
        if not isinstance(c, dict):
            raise OpError("bad_args", "cells must be a non-empty list of {page, slot, index?}")
        p, s = _loc({"at": c}, "at", st, fmt)
        cell = st["pages"][p]["slots"][s]
        if cell is None:
            raise OpError("slot_empty", "nothing to remove there")
        if c.get("index") is None:
            drop[(p, s)] = None
            continue
        idx = c["index"]
        if not _is_int(idx):
            raise OpError("bad_args", "index must be a whole number")
        if not 0 <= idx < len(cell["photos"]):
            raise OpError("bad_index", "index is outside the slot")
        if (p, s) not in drop or drop[(p, s)] is not None:
            drop.setdefault((p, s), set()).add(idx)
    removed: list[str] = []
    for (p, s), idxs in drop.items():
        cell = st["pages"][p]["slots"][s]
        keep = [] if idxs is None else [pid for k, pid in enumerate(cell["photos"]) if k not in idxs]
        removed.extend(pid for pid in cell["photos"] if pid not in keep)
        st["pages"][p]["slots"][s] = dict(cell, photos=keep) if keep else None
    st["unplaced"] = _sorted_keep(photos, st["unplaced"] + removed)
    return st, fmt


def _op_exclude(st, fmt, photos, args):
    ids = _ids(args, "photos", photos)
    gone = set(ids)
    for page in st["pages"]:
        for j, cell in enumerate(page["slots"]):
            if cell and gone.intersection(cell["photos"]):
                keep = [pid for pid in cell["photos"] if pid not in gone]
                page["slots"][j] = dict(cell, photos=keep) if keep else None
    st["unplaced"] = [i for i in st["unplaced"] if i not in gone]
    st["excluded"] = _sorted_keep(photos, st["excluded"] + ids)
    return st, fmt


def _op_include(st, fmt, photos, args):
    ids = _ids(args, "photos", photos)
    pool = set(st["excluded"])
    bad = [i for i in ids if i not in pool]
    if bad:
        raise OpError("not_excluded", f"photo {bad[0][:24]} is not excluded")
    back = set(ids)
    st["excluded"] = [i for i in st["excluded"] if i not in back]
    st["unplaced"] = _sorted_keep(photos, st["unplaced"] + ids)
    return st, fmt


def _op_compact(st, fmt, photos, args):
    n = len(fmt["slots"])
    units = [_Unit(c, False, photos) for c in _flat(st) if c]
    cells, rest = _fill(units, list(fmt["slots"]) * len(st["pages"]), bool(fmt.get("allow_two")), follows_photo(fmt))
    _set_flat(st, cells, n)
    if rest:  # cannot happen (never more cells than slots), kept so no photo is ever lost
        st["unplaced"] = _sorted_keep(photos, st["unplaced"] + [pid for u in rest for pid in u.cell["photos"]])
    return st, fmt


def _op_set_cell(st, fmt, photos, args):
    p, s = _loc(args, "at", st, fmt)
    cell = st["pages"][p]["slots"][s]
    if cell is None:
        raise OpError("slot_empty", "the slot is empty")
    pos, rot, split = args.get("pos"), args.get("rot"), args.get("split")
    if pos is not None and pos not in POSITIONS:
        raise OpError("bad_args", "pos must be center, start or end")
    if rot is not None and not (_is_int(rot) and rot in ROTATIONS):
        raise OpError("bad_args", "rot must be 0, 90, 180 or 270")
    if split is not None and not isinstance(split, bool):
        raise OpError("bad_args", "split must be true or false")
    if split is True and len(cell["photos"]) == 1:
        if not fmt.get("allow_two"):
            raise OpError("two_not_allowed", "this format holds one photo per slot")
        n = len(fmt["slots"])
        flat = _flat(st)
        f = p * n + s
        g = next((k for k in range(f + 1, len(flat)) if flat[k]), None)
        if g is None:
            raise OpError("nothing_to_split", "no placed photo after this slot")
        donor = flat[g]
        cell["photos"].append(donor["photos"][0])
        rest = donor["photos"][1:]
        flat[g] = dict(donor, photos=rest) if rest else None
        _set_flat(st, flat, n)
        cell = st["pages"][p]["slots"][s]
    elif split is False and len(cell["photos"]) == 2:
        st["unplaced"] = _sorted_keep(photos, st["unplaced"] + [cell["photos"].pop()])
    if pos is not None:
        cell["pos"] = pos
    if rot is not None:
        cell["rot"] = rot
    return st, fmt


def _op_insert_side(st, fmt, photos, args):
    after = args.get("after")
    if not _is_int(after):
        raise OpError("bad_args", "after must be a whole number")
    if not -1 <= after < len(st["pages"]):
        raise OpError("bad_index", "after is outside the album")
    if len(st["pages"]) + 1 > MAX_SIDES:
        raise OpError("too_many_sides", f"an album has at most {MAX_SIDES} sides")
    st["pages"].insert(after + 1, {"slots": [None] * len(fmt["slots"])})
    return st, dict(fmt, sides=len(st["pages"]))


def _op_remove_side(st, fmt, photos, args):
    index = args.get("index")
    if not _is_int(index):
        raise OpError("bad_args", "index must be a whole number")
    if not 0 <= index < len(st["pages"]):
        raise OpError("bad_index", "index is outside the album")
    if any(st["pages"][index]["slots"]):
        raise OpError("side_not_empty", "only an empty side can be removed")
    if len(st["pages"]) == 1:
        raise OpError("last_side", "an album keeps at least one side")
    del st["pages"][index]
    return st, dict(fmt, sides=len(st["pages"]))


OPS = {
    "swap": _op_swap,
    "place": _op_place,
    "place_by_date": _op_place_by_date,
    "unplace": _op_unplace,
    "exclude": _op_exclude,
    "include": _op_include,
    "compact": _op_compact,
    "set_cell": _op_set_cell,
    "insert_side": _op_insert_side,
    "remove_side": _op_remove_side,
}


def move_by_date(state: dict, fmt: dict, photos: dict, ids) -> dict:
    """The state with the placed photos of `ids` moved to where their (new) dates put them: each is taken out of its
    cell (a two-photo cell keeps its other photo; an emptied slot stays empty: no page is re-flowed for the removal),
    then all are placed again with the place_by_date rule, which re-flows only from where each one goes in. Overflow
    goes to unplaced. Ids that are not placed are ignored. The caller's state is never mutated."""
    st = _copy_state(state, fmt)
    moving = {i for i in ids if i in photos}  # an id without a date entry could not be placed again
    removed: list[str] = []
    for page in st["pages"]:
        for j, cell in enumerate(page["slots"]):
            if cell and moving.intersection(cell["photos"]):
                removed.extend(pid for pid in cell["photos"] if pid in moving)
                keep = [pid for pid in cell["photos"] if pid not in moving]
                page["slots"][j] = dict(cell, photos=keep) if keep else None
    removed = list(dict.fromkeys(removed))
    if not removed:
        return st
    gone = set(removed)
    st["unplaced"] = [i for i in st["unplaced"] if i not in gone] + removed
    st, _ = _op_place_by_date(st, fmt, photos, {"photos": removed})
    st["unplaced"] = _sorted_keep(photos, st["unplaced"])
    return st


def apply_op(op: str, state: dict, fmt: dict, photos: dict, args: dict) -> tuple[dict, dict]:
    """(new_state, new_fmt) after one edit; inputs are never mutated. new_fmt differs from fmt only in "sides",
    and only for insert_side / remove_side. Raises OpError for anything invalid."""
    fn = OPS.get(op) if isinstance(op, str) else None
    if fn is None:
        raise OpError("unknown_op", f"unknown operation {str(op)[:32]}")
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise OpError("bad_args", "arguments must be an object")
    st = _copy_state(state, fmt)
    new_st, new_fmt = fn(st, copy.deepcopy(fmt), photos, args)
    return new_st, new_fmt


# ---------------------------------------------------------------- numbers for the UI

def stats(state: dict, photos: dict, fmt: dict) -> dict:
    """Counts for the editor's chip. sides_used = sides holding at least one photo."""
    slots = fmt["slots"]
    pages = state.get("pages", [])
    filled = placed = heavy = low = sides_used = 0
    for page in pages:
        used = False
        for j, cell in enumerate(page.get("slots", [])):
            if not cell or not cell.get("photos") or j >= len(slots):
                continue
            filled += 1
            used = True
            ids, rot = cell["photos"], cell.get("rot", 0) or 0
            for k, pid in enumerate(ids):
                placed += 1
                ph = photos.get(pid)
                pw, phh = _dims(ph, rot)
                if pw <= 0 or phh <= 0:
                    continue
                # a print that follows its photo is turned to it; the photo also covers the bleed it prints into
                slot = printed_box(fmt, slot_for_photo(fmt, slots[j], pw, phh))
                boxes = cell_boxes(slot, len(ids))
                box = boxes[min(k, len(boxes) - 1)]
                if crop_ratio(ph.get("w"), ph.get("h"), rot, box["w"], box["h"]) >= HEAVY_CROP:
                    heavy += 1
                if is_low_res(ph, rot, slot, len(ids), fmt):
                    low += 1
        sides_used += used
    return {
        "slots": len(pages) * len(slots),
        "filled": filled,
        "photos_placed": placed,
        "unplaced": len(state.get("unplaced", [])),
        "excluded": len(state.get("excluded", [])),
        "cropped_heavy": heavy,
        "low_res": low,
        "sides_used": sides_used,
    }
