"""Album formats: the shape of one page side (its slots), how many sides, and the print or screen settings.

A format describes ONE page side; every side of the album uses the same slots. Printed albums ("pockets",
"photobook") are measured in millimetres; screen albums ("screen": tablet, photo frame, TV) in whole pixels. The
format's "unit" ("mm" or "px") says which. Presets are fixed; standard formats come from `from_standard()` (a standard
size + a page template), custom grids from `custom()`; anything that reaches a project goes through `validate()`.

A one-slot pockets format may print each photo in its own orientation ("slot_orient": "follow_photo"): the slot is
turned a quarter around its centre for a photo of the other orientation (`slot_for_photo`), so a stack of single
prints is never cropped beyond the difference in aspect ratio. layout.py, render.py and the editor use the same rule.

The presets and sizes follow what Romanian shops and labs sell (docs/market-research-ro-2026-12.md); every preset
belongs to one picker group (PRESET_GROUPS, PRESET_GROUP_LIST).
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import re
from fractions import Fraction

KINDS = ("pockets", "photobook", "screen")
UNITS = ("mm", "px")
FIRST_SIDES = ("right", "left")
ORIENTATIONS = ("portrait", "landscape")
SLOT_ORIENTS = ("fixed", "follow_photo")   # "fixed" when absent
# 300 is how 3-per-page albums are sold ("300 x 10x15"); a preset default that is not one of these shows no chip.
CAPACITIES = [50, 100, 200, 300, 500]
DEFAULT_CAPACITY = 100       # from_standard() with capacity None

PAGE_MIN, PAGE_MAX = 50.0, 600.0
SLOT_MIN, SLOT_MAX = 20.0, 600.0
# Screen albums: whole pixels. A slot may be far smaller than the smallest page: a 3x3 grid on a 1024x600 photo
# frame has 192 px rows.
PAGE_MIN_PX, PAGE_MAX_PX = 320, 8192
SLOT_MIN_PX, SLOT_MAX_PX = 128, 8192
MAX_SLOTS = 12
# The spec says 400, but a one-slot preset at the 500-photo capacity needs 500 sides; every preset x capacity
# combination the UI offers must validate, so the ceiling is 500.
MIN_SIDES, MAX_SIDES = 1, 500
DPI_MIN, DPI_MAX = 150, 600
BLEED_MIN, BLEED_MAX = 0.0, 10.0
SPACING_MAX = 100.0          # custom() / from_standard(): margin and gap, mm
SPACING_MAX_PX = 1024        # the same for screen albums, px
NAME_MAX = 120
EPS = 0.01                   # tolerance for "inside the page" / "no overlap" (mm or px)

_LIMITS = {
    "mm": {"page": (PAGE_MIN, PAGE_MAX), "slot": (SLOT_MIN, SLOT_MAX), "spacing": SPACING_MAX},
    "px": {"page": (PAGE_MIN_PX, PAGE_MAX_PX), "slot": (SLOT_MIN_PX, SLOT_MAX_PX), "spacing": SPACING_MAX_PX},
}

# What from_standard() uses when margin / gap is None. Pockets: each slot is its own print, so with template "1" the
# print is exactly the standard size. Photobook: a white border and gutters. Screen: edge to edge, thin gutters (px).
DEFAULT_SPACING = {
    "pockets": {"margin": 0, "gap": 0},
    "photobook": {"margin": 8, "gap": 4},
    "screen": {"margin": 0, "gap": 8},
}

# "pockets" covers every album that holds one print per slot: slip-in, self-adhesive and glue-in. The name stays short
# because from_standard() puts it in front of the size and template names (NAME_MAX).
KIND_NAMES = {
    "pockets": {"ro": "Album cu poze tipărite", "en": "Album of prints"},
    "photobook": {"ro": "Fotocarte", "en": "Photobook"},
    "screen": {"ro": "Album digital", "en": "Digital album"},
}

_FIELDS = ("id", "name", "kind", "unit", "page", "slots", "sides", "first_side", "allow_two", "dpi", "bleed_mm",
           "slot_orient", "standard")
_STANDARD_FIELDS = ("size_id", "orientation", "template", "margin", "gap")
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _slot(x, y, w, h) -> dict:
    return {"x": float(x), "y": float(y), "w": float(w), "h": float(h)}


def _px_slot(x, y, w, h) -> dict:
    return {"x": int(x), "y": int(y), "w": int(w), "h": int(h)}


def _sides_for(n_photos: int, n_slots: int) -> int:
    sides = math.ceil(n_photos / n_slots)
    return sides + (sides % 2)


def _orient(w, h) -> str:
    w, h = float(w), float(h)
    if h > w * 1.05:
        return "portrait"
    if w > h * 1.05:
        return "landscape"
    return "square"


def _preset(pid, ro, en, kind, page_w, page_h, slots, photos, allow_two, bleed=0.0, slot_orient=None):
    px = kind == "screen"
    fmt = {
        "id": pid,
        "name": {"ro": ro, "en": en},
        "kind": kind,
        "unit": "px" if px else "mm",
        "page": {"w": int(page_w), "h": int(page_h)} if px else {"w": float(page_w), "h": float(page_h)},
        "slots": slots,
        "sides": _sides_for(photos, len(slots)),
        "first_side": "right",
        "allow_two": allow_two,
        "dpi": 300,
        "bleed_mm": float(bleed),
    }
    if slot_orient is not None:
        fmt["slot_orient"] = slot_orient
    return fmt


def _single_print(pid, ro_size, en_size, w, h):
    """One print per photo, turned to each photo's orientation. The page is a square tray with 5 mm round the print's
    long side, so the print fits it standing or lying; only the print (the slot) is exported."""
    side = h + 10
    return _preset(pid, f"Poze printate {ro_size} (fiecare în orientarea ei)",
                   f"Single prints {en_size} (each in its own orientation)",
                   "pockets", side, side, [_slot((side - w) / 2, 5, w, h)], 100, False, slot_orient="follow_photo")


# Slots are NOMINAL print sizes (10x15 = 100x150 mm, 13x18 = 130x180, portrait as w x h): the 2:3 file every lab's
# "10x15" product takes. Romanian labs print 10x15 on 102 mm paper (102x152), so pockets leave room for that: every
# 10x15 slot is at least 5 mm from the page edge and from the next slot (tests/test_formats.py checks it).
# Groups in picker order, each group's presets most common first (docs/market-research-ro-2026-12.md).
_GROUPED: list[tuple[dict, list[dict]]] = [
    ({"id": "slip-in", "kind": "pockets", "name": {"ro": "Albume cu buzunare", "en": "Slip-in albums"}}, [
        # The dominant Romanian album: 200 x 10x15, ~22x22, a memo strip at the inner edge.
        _preset("pockets-10x15-2h-memo",
                "Album cu buzunare 10×15 cu memo (22×22) — 2 orizontale",
                "Slip-in album 10×15 with memo (22×22) — 2 landscape",
                "pockets", 225, 220,
                [_slot(67, 6, 150, 100), _slot(67, 114, 150, 100)],
                200, True),
        # Minimax: 13.5x17, loaded from the top, sold as 100 x 10x15.
        _preset("pockets-10x15-1v",
                "Album cu buzunare 10×15 (minimax) — 1 verticală",
                "Slip-in album 10×15 (minimax) — 1 portrait",
                "pockets", 135, 170,
                [_slot(17.5, 10, 100, 150)],
                100, True),
        # 2 portrait 10x15 in the outer column + 3 landscape 15x10 next to them (the 500-photo album). 100 + 150 mm of
        # prints side by side do not fit the spec's 230 mm page, so the page is 270x330 (pages sold: 27.5x32.5-34x35).
        _preset("pockets-10x15-2v3h",
                "Album cu buzunare 10×15 — 2 verticale + 3 orizontale",
                "Slip-in album 10×15 — 2 portrait + 3 landscape",
                "pockets", 270, 330,
                [_slot(7.5, 12.5, 100, 150), _slot(7.5, 167.5, 100, 150),
                 _slot(112.5, 10, 150, 100), _slot(112.5, 115, 150, 100), _slot(112.5, 220, 150, 100)],
                500, True),
        _preset("pockets-10x15-3h",
                "Album cu buzunare 10×15 (19×34,5) — 3 orizontale",
                "Slip-in album 10×15 (19×34.5) — 3 landscape",
                "pockets", 190, 345,
                [_slot(20, 12, 150, 100), _slot(20, 122, 150, 100), _slot(20, 232, 150, 100)],
                300, True),
        # The 20 mm between the two pockets is the label strip of the 19x25 albums.
        _preset("pockets-10x15-2h",
                "Album cu buzunare 10×15 (19×25) — 2 orizontale",
                "Slip-in album 10×15 (19×25) — 2 landscape",
                "pockets", 190, 250,
                [_slot(20, 15, 150, 100), _slot(20, 135, 150, 100)],
                200, True),
        _preset("pockets-13x18-1v",
                "Album cu buzunare 13×18 — 1 verticală",
                "Slip-in album 13×18 — 1 portrait",
                "pockets", 145, 195,
                [_slot(7.5, 7.5, 130, 180)],
                100, True),
        _preset("pockets-13x18-2h-memo",
                "Album cu buzunare 13×18 cu memo (26×28) — 2 orizontale",
                "Slip-in album 13×18 with memo (26×28) — 2 landscape",
                "pockets", 260, 280,
                [_slot(72, 7, 180, 130), _slot(72, 143, 180, 130)],
                200, True),
        _preset("pockets-10x15-1h-pocket",
                "Album mic de buzunar 10×15 — 1 orizontală",
                "Small pocket album 10×15 — 1 landscape",
                "pockets", 175, 115,
                [_slot(12.5, 7.5, 150, 100)],
                50, True),
        # For prints from an instax mini Link printer: the slot is the card's 46x62 image area (the card is 54x86 at
        # x 18, y 12), so the exported file is the picture the printer prints.
        _preset("pockets-instax-mini-1v",
                "Album instax mini — o poză pe pagină (imprimantă instax Link)",
                "Instax mini album — 1 photo per page (instax Link printer)",
                "pockets", 90, 110,
                [_slot(22, 19, 46, 62)],
                50, False),
        # No Romanian album holds 13x18 landscape one per page; kept for the albums that already use it.
        _preset("pockets-13x18-1h",
                "Album cu buzunare 13×18 — 1 orizontală",
                "Slip-in album 13×18 — 1 landscape",
                "pockets", 200, 170,
                [_slot(10, 20, 180, 130)],
                50, True),
    ]),
    # Glue-in and self-adhesive albums have blank pages; the slots show where each print goes (kind "pockets": one
    # print per slot), in the arrangement the makers rate the page for.
    ({"id": "glue-in", "kind": "pockets",
      "name": {"ro": "Albume de lipit și autoadezive", "en": "Glue-in and self-adhesive albums"}}, [
        _preset("pockets-glue-30x30-4",
                "Album clasic de lipit 30×30 (Jumbo) — 4 poze 10×15 în morișcă",
                "Classic glue-in album 30×30 (Jumbo) — four 10×15 prints in a pinwheel",
                "pockets", 300, 300,
                [_slot(20, 20, 150, 100), _slot(180, 20, 100, 150), _slot(130, 180, 150, 100),
                 _slot(20, 130, 100, 150)],
                300, True),
        _preset("pockets-glue-29x32-4",
                "Album clasic de lipit 29×32 — 4 poze 10×15 în morișcă",
                "Classic glue-in album 29×32 — four 10×15 prints in a pinwheel",
                "pockets", 290, 320,
                [_slot(15, 30, 150, 100), _slot(175, 30, 100, 150), _slot(125, 190, 150, 100),
                 _slot(15, 140, 100, 150)],
                200, True),
        # 40 mm side margins keep the prints clear of the ring holes.
        _preset("pockets-adhesive-23x28-2h",
                "Album autoadeziv 23×28 (biblioraft) — 2 poze 10×15 orizontale",
                "Self-adhesive album 23×28 (ring binder) — 2 landscape 10×15 prints",
                "pockets", 230, 280,
                [_slot(40, 30, 150, 100), _slot(40, 150, 150, 100)],
                100, True),
        _preset("pockets-adhesive-25x29-3",
                "Album autoadeziv 25×29 — 2 verticale + 1 orizontală (10×15)",
                "Self-adhesive album 25×29 — 2 portrait + 1 landscape (10×15)",
                "pockets", 250, 290,
                [_slot(17.5, 12, 100, 150), _slot(132.5, 12, 100, 150), _slot(50, 177, 150, 100)],
                100, True),
        _preset("pockets-adhesive-28x31-3",
                "Album autoadeziv 28×31 — 1 verticală + 2 orizontale (10×15)",
                "Self-adhesive album 28×31 — 1 portrait + 2 landscape (10×15)",
                "pockets", 280, 310,
                [_slot(10, 80, 100, 150), _slot(120, 50, 150, 100), _slot(120, 160, 150, 100)],
                50, True),
        _preset("pockets-glue-28x24-2h",
                "Album clasic de lipit 28×24 peisaj (spiră) — 2 poze 10×15 orizontale",
                "Classic glue-in album 28×24 landscape (spiral) — 2 landscape 10×15 prints",
                "pockets", 280, 240,
                [_slot(65, 12.5, 150, 100), _slot(65, 127.5, 150, 100)],
                100, True),
        _preset("pockets-glue-24x17-2v",
                "Album clasic de lipit 24×17 peisaj — 2 poze 10×15 verticale",
                "Classic glue-in album 24×17 landscape — 2 portrait 10×15 prints",
                "pockets", 240, 170,
                [_slot(15, 10, 100, 150), _slot(125, 10, 100, 150)],
                100, True),
        _preset("pockets-glue-36x32-5",
                "Album clasic de lipit 36×32 peisaj (spiră) — 3 verticale + 2 orizontale",
                "Classic glue-in album 36×32 landscape (spiral) — 3 portrait + 2 landscape",
                "pockets", 360, 320,
                [_slot(15, 27.5, 100, 150), _slot(130, 27.5, 100, 150), _slot(245, 27.5, 100, 150),
                 _slot(22.5, 192.5, 150, 100), _slot(187.5, 192.5, 150, 100)],
                300, True),
    ]),
    # One print per photo, each standing or lying like its photo: nothing cut beyond the difference in aspect ratio.
    ({"id": "prints", "kind": "pockets",
      "name": {"ro": "Poze printate, fiecare în orientarea ei", "en": "Single prints, each in its own orientation"}}, [
        _single_print("prints-10x15", "10×15", "10×15", 100, 150),
        _single_print("prints-13x18", "13×18", "13×18", 130, 180),
        _single_print("prints-15x21", "15×21", "15×21", 150, 210),
        _single_print("prints-9x13", "9×13", "9×13", 90, 130),
    ]),
    ({"id": "photobook", "kind": "photobook", "name": {"ro": "Fotocărți", "en": "Photobooks"}}, [
        _preset("photobook-21x21-4",
                "Fotocarte 21×21 — 4 poze pe pagină",
                "Photobook 21×21 — 4 photos per page",
                "photobook", 210, 210,
                [_slot(8, 8, 95, 95), _slot(107, 8, 95, 95), _slot(8, 107, 95, 95), _slot(107, 107, 95, 95)],
                100, False),
        # Romanian labs sell 21x28 as the "A4" photobook. The id stays: saved albums name it.
        _preset("photobook-a4-4",
                "Fotocarte 21×28 (A4) — 4 poze pe pagină",
                "Photobook 21×28 (A4) — 4 photos per page",
                "photobook", 210, 280,
                [_slot(7, 7, 95, 130), _slot(108, 7, 95, 130), _slot(7, 143, 95, 130), _slot(108, 143, 95, 130)],
                100, False),
        _preset("photobook-15x15-1",
                "Fotocarte compactă 15×15 — o poză cu chenar alb",
                "Compact photobook 15×15 — one photo with a white border",
                "photobook", 150, 150,
                [_slot(10, 10, 130, 130)],
                50, False),
        # A 3:2 slot takes camera files whole; two portrait photos may share it side by side (each ~2:3 then).
        _preset("photobook-30x30-1",
                "Fotocarte 30×30 (album de nuntă / botez) — o poză 3:2 pe pagină",
                "Photobook 30×30 (wedding / christening album) — one 3:2 photo per page",
                "photobook", 300, 300,
                [_slot(15, 60, 270, 180)],
                50, True),
        # Full-page photos run into a 5 mm bleed: no Romanian lab publishes one, the trim would cut into the photo.
        _preset("photobook-28x21-1",
                "Fotocarte peisaj 28×21 — o poză 4:3 pe toată pagina",
                "Landscape photobook 28×21 — one 4:3 photo on the whole page",
                "photobook", 280, 210,
                [_slot(0, 0, 280, 210)],
                50, True, bleed=5),
        _preset("photobook-20x20-2",
                "Fotocarte 20×20 — 2 poze pe pagină",
                "Photobook 20×20 — 2 photos per page",
                "photobook", 200, 200,
                [_slot(7, 55, 90, 90), _slot(103, 55, 90, 90)],
                50, False),
        _preset("photobook-30x20-1",
                "Fotocarte 30×20 — o poză pe toată pagina",
                "Photobook 30×20 — one full-page photo",
                "photobook", 300, 200,
                [_slot(0, 0, 300, 200)],
                50, False, bleed=5),
    ]),
    # Screen albums: one photo fills the screen; two portrait photos may share a landscape screen side by side.
    ({"id": "screen", "kind": "screen", "name": {"ro": "Ecrane", "en": "Screens"}}, [
        _preset("screen-frame-1280x800-1",
                "Ramă foto digitală 1280×800 — o poză pe ecran",
                "Digital photo frame 1280×800 — one photo per screen",
                "screen", 1280, 800,
                [_px_slot(0, 0, 1280, 800)],
                100, True),
        _preset("screen-tablet-1",
                "Album digital pentru tabletă Android 10–11″ — o poză pe ecran",
                "Digital album for a 10–11″ Android tablet — one photo per screen",
                "screen", 1920, 1200,
                [_px_slot(0, 0, 1920, 1200)],
                100, True),
        _preset("screen-ipad-1",
                "Album digital pentru iPad 10,9″–11″ — o poză pe ecran",
                "Digital album for iPad 10.9″–11″ — one photo per screen",
                "screen", 2360, 1640,
                [_px_slot(0, 0, 2360, 1640)],
                100, True),
        _preset("screen-frame-1024x600-1",
                "Ramă foto digitală 7″ 1024×600 — o poză pe ecran",
                "Digital photo frame 7″ 1024×600 — one photo per screen",
                "screen", 1024, 600,
                [_px_slot(0, 0, 1024, 600)],
                100, True),
        _preset("screen-fullhd-1",
                "Album digital Full HD (TV, monitor) — o poză pe ecran",
                "Full HD digital album (TV, monitor) — one photo per screen",
                "screen", 1920, 1080,
                [_px_slot(0, 0, 1920, 1080)],
                100, True),
    ]),
]

PRESETS: list[dict] = [p for _, group in _GROUPED for p in group]
# The picker's sections, in order: {"id", "kind", "name": {"ro","en"}}. Kept outside the formats (validate() refuses
# unknown fields): PRESET_GROUPS maps every preset id to its group id.
PRESET_GROUP_LIST: list[dict] = [g for g, _ in _GROUPED]
PRESET_GROUPS: dict[str, str] = {p["id"]: g["id"] for g, group in _GROUPED for p in group}
_BY_ID = {p["id"]: p for p in PRESETS}


# ---------------------------------------------------------------- standard sizes

SIZE_GROUPS: list[dict] = [
    {"id": "print", "name": {"ro": "Poze tipărite", "en": "Photo prints"}, "unit": "mm"},
    {"id": "paper", "name": {"ro": "Coli și pagini de fotocarte", "en": "Paper and photobook pages"}, "unit": "mm"},
    {"id": "square", "name": {"ro": "Pătrate", "en": "Square"}, "unit": "mm"},
    {"id": "screen", "name": {"ro": "Ecrane", "en": "Screens"}, "unit": "px"},
]


def _lab_note(mm: str, inches_ro: str, inches_en: str) -> dict:
    return {"ro": f"Unele laboratoare tipăresc {mm} mm ({inches_ro}″)",
            "en": f"Some labs print {mm} mm ({inches_en}″)"}


def _size(sid, group, ro, en, w, h, note=None) -> dict:
    px = group == "screen"
    return {
        "id": sid,
        "group": group,
        "name": {"ro": ro, "en": en},
        "w": int(w) if px else float(w),
        "h": int(h) if px else float(h),
        "unit": "px" if px else "mm",
        "orientation": _orient(w, h),          # as stored; from_standard(orientation=...) turns it
        "kinds": ["screen"] if px else ["pockets", "photobook"],
        "note": note,                           # {"ro","en"} or None
    }


# Print sizes are the NOMINAL lab sizes in cm (10x15 = 100x150 mm). Labs that work in inches print a few mm larger
# (10x15 as 4x6 in = 102x152 mm); the note says so. The photo is cropped to fill either way, so the difference is a
# hair off the edge. Stored as named: the first number is the width (prints and paper are portrait); 19x15 and 35x25
# are landscape photobooks and stay landscape. A size id is never removed: a saved format's "standard" names it.
STANDARD_SIZES: list[dict] = [
    _size("print-9x13", "print", "9×13 cm", "9×13 cm", 90, 130, _lab_note("89×127", "3,5×5", "3.5×5")),
    # The "original ratio" print: the width is fixed and the length follows a 4:3 phone photo, so nothing is cut.
    _size("print-10x13", "print", "10×13 cm", "10×13 cm", 102, 136,
          {"ro": "CEWE și dm: lățimea e fixă (102 mm), lungimea urmează poza; o poză de telefon 4:3 iese "
                 "10,2×13,6 fără tăieturi",
           "en": "CEWE and dm: the width is fixed (102 mm) and the length follows the photo; a 4:3 phone photo "
                 "prints at 10.2×13.6 uncropped"}),
    _size("print-10x15", "print", "10×15 cm", "10×15 cm", 100, 150, _lab_note("102×152", "4×6", "4×6")),
    _size("print-11x15", "print", "11×15 cm", "11×15 cm", 110, 150),
    _size("print-13x18", "print", "13×18 cm", "13×18 cm", 130, 180, _lab_note("127×178", "5×7", "5×7")),
    _size("print-15x20", "print", "15×20 cm", "15×20 cm", 150, 200, _lab_note("152×203", "6×8", "6×8")),
    _size("print-15x21", "print", "15×21 cm", "15×21 cm", 150, 210),
    _size("print-18x24", "print", "18×24 cm", "18×24 cm", 180, 240),
    _size("print-20x25", "print", "20×25 cm", "20×25 cm", 200, 250, _lab_note("203×254", "8×10", "8×10")),
    _size("print-20x30", "print", "20×30 cm", "20×30 cm", 200, 300, _lab_note("203×305", "8×12", "8×12")),
    _size("print-24x30", "print", "24×30 cm", "24×30 cm", 240, 300),
    _size("print-30x40", "print", "30×40 cm", "30×40 cm", 300, 400),
    _size("print-30x45", "print", "30×45 cm", "30×45 cm", 300, 450, _lab_note("305×457", "12×18", "12×18")),
    _size("print-40x50", "print", "40×50 cm", "40×50 cm", 400, 500, _lab_note("406×508", "16×20", "16×20")),
    _size("print-40x60", "print", "40×60 cm", "40×60 cm", 400, 600, _lab_note("406×610", "16×24", "16×24")),
    _size("paper-a6", "paper", "A6", "A6", 105, 148),
    _size("paper-a5", "paper", "A5", "A5", 148, 210),
    _size("paper-a4", "paper", "A4", "A4", 210, 297),
    _size("paper-a3", "paper", "A3", "A3", 297, 420),
    _size("paper-letter", "paper", "US Letter", "US Letter", 215.9, 279.4),
    # Photobook pages as Romanian labs sell them (CEWE, dm, Saal, wedding studios). The names stay short (they sit on
    # a size button and in every from_standard name); what each one is goes in the note and the picker's hint line.
    _size("paper-19x15", "paper", "19×15 cm", "19×15 cm", 190, 150,
          {"ro": "Fotocarte compactă peisaj (CEWE, dm)", "en": "Compact landscape photobook (CEWE, dm)"}),
    _size("paper-21x28", "paper", "21×28 cm", "21×28 cm", 210, 280,
          {"ro": "Ce laboratoarele din România numesc fotocarte A4; în peisaj e 28×21",
           "en": "What Romanian labs call an A4 photobook; landscape, it is 28×21"}),
    _size("paper-28x36", "paper", "28×36 cm", "28×36 cm", 280, 360,
          {"ro": "Fotocarte XXL; în peisaj e 36×28", "en": "XXL photobook; landscape, it is 36×28"}),
    _size("paper-35x25", "paper", "35×25 cm", "35×25 cm", 350, 250,
          {"ro": "Fotografii scriu înălțime × lățime: «25×35» e un album peisaj de 35×25",
           "en": "Photographers write height × width: \"25×35\" is a 35×25 landscape album"}),
    _size("square-15", "square", "15×15 cm", "15×15 cm", 150, 150),
    _size("square-20", "square", "20×20 cm", "20×20 cm", 200, 200),
    _size("square-21", "square", "21×21 cm", "21×21 cm", 210, 210),
    _size("square-25", "square", "25×25 cm", "25×25 cm", 250, 250),
    _size("square-30", "square", "30×30 cm", "30×30 cm", 300, 300),
    _size("screen-fullhd", "screen", "Full HD (TV, monitor)", "Full HD (TV, monitor)", 1920, 1080),
    _size("screen-4k", "screen", "4K UHD (TV)", "4K UHD (TV)", 3840, 2160),
    _size("screen-hd", "screen", "HD", "HD", 1280, 720),
    # Names stay short (a size button, every from_standard name); the devices each size covers are in the note.
    # iPad Pro 11″ M4 (2420x1668) is within 1% of this ratio; the 4:3 size also covers 2732x2048 and 2160x1620.
    _size("screen-ipad-11", "screen", "iPad 10,9″–11″", "iPad 10.9″–11″", 2360, 1640,
          {"ro": "iPad, iPad Air 11″, iPad Pro 11″", "en": "iPad, iPad Air 11″, iPad Pro 11″"}),
    _size("screen-ipad-pro-13", "screen", "iPad 4:3", "iPad 4:3", 2752, 2064,
          {"ro": "iPad 10,2″, iPad Air 13″, iPad Pro 12,9″–13″", "en": "iPad 10.2″, iPad Air 13″, iPad Pro 12.9″–13″"}),
    _size("screen-ipad-mini", "screen", "iPad mini 8,3″", "iPad mini 8.3″", 2266, 1488),
    _size("screen-tablet-10", "screen", "Tabletă Android 10–11″", "Android tablet 10–11″", 1920, 1200,
          {"ro": "Galaxy Tab A9+, Lenovo Tab M11, Redmi Pad SE; și ramele foto 10,1″ HD",
           "en": "Galaxy Tab A9+, Lenovo Tab M11, Redmi Pad SE; also 10.1″ HD photo frames"}),
    _size("screen-tablet-2560", "screen", "Tabletă Android 11–12″ (2K)", "Android tablet 11–12″ (2K)", 2560, 1600),
    _size("screen-tablet-a9", "screen", "Samsung Galaxy Tab A9 8,7″", "Samsung Galaxy Tab A9 8.7″", 1340, 800),
    _size("screen-frame-7", "screen", "Ramă foto digitală 7″", "Digital photo frame 7″", 1024, 600),
    _size("screen-frame-10", "screen", "Ramă foto digitală 8″ / 10,1″", "Digital photo frame 8″ / 10.1″", 1280, 800),
    _size("screen-frame-15", "screen", "Ramă foto digitală 15,6″", "Digital photo frame 15.6″", 1920, 1080),
    _size("screen-phone", "screen", "Telefon (vertical)", "Phone (vertical)", 1080, 1920),
    _size("screen-instagram", "screen", "Instagram (portret 4:5)", "Instagram (portrait 4:5)", 1080, 1350),
    _size("screen-square", "screen", "Ecran pătrat", "Square screen", 1080, 1080),
]
_SIZE_BY_ID = {s["id"]: s for s in STANDARD_SIZES}


# ---------------------------------------------------------------- page templates

def _grid(cols: int, rows: int) -> list[tuple]:
    """Row-major cells of a cols x rows grid, as exact fractions (x, y, w, h) of the area inside the margins."""
    return [(Fraction(c, cols), Fraction(r, rows), Fraction(1, cols), Fraction(1, rows))
            for r in range(rows) for c in range(cols)]


def _same(rects: list[tuple]) -> dict:
    return {"portrait": rects, "landscape": rects}


_F0, _F1, _HALF, _THIRD = Fraction(0), Fraction(1), Fraction(1, 2), Fraction(1, 3)
_FIFTH = Fraction(1, 5)

# id -> (ro, en, {"portrait": rects, "landscape": rects}). The landscape layout is used for pages with w >= h.
# Exact fractions, so neighbouring slots share their edges exactly (the gap is cut from shared edges only).
_TEMPLATE_DEFS: dict[str, tuple[str, str, dict]] = {
    "1": ("O poză", "One photo", _same(_grid(1, 1))),
    "1-framed": ("O poză cu chenar alb", "One photo with a white border",
                 _same([(Fraction(1, 10), Fraction(1, 10), Fraction(4, 5), Fraction(4, 5))])),
    "2-side": ("2 poze alăturate", "2 photos side by side", _same(_grid(2, 1))),
    "2-stack": ("2 poze una sub alta", "2 photos stacked", _same(_grid(1, 2))),
    "3-big-left": ("3 poze: una mare în stânga, 2 mici", "3 photos: 1 big on the left, 2 small",
                   _same([(_F0, _F0, 2 * _THIRD, _F1), (2 * _THIRD, _F0, _THIRD, _HALF),
                          (2 * _THIRD, _HALF, _THIRD, _HALF)])),
    "3-row": ("3 poze pe un rând", "3 photos in a row", _same(_grid(3, 1))),
    "3-stack": ("3 poze una sub alta", "3 photos stacked", _same(_grid(1, 3))),
    "4-grid": ("4 poze (2×2)", "4 photos (2×2)", _same(_grid(2, 2))),
    # 2 landscape + 2 portrait around a small empty square: how the 30x30 and 29x32 glue-in albums are rated (4 x 10x15
    # a page). On a square page the cells are exactly 3:2 and 2:3.
    "4-pinwheel": ("4 poze în morișcă", "4 photos in a pinwheel",
                   _same([(_F0, _F0, 3 * _FIFTH, 2 * _FIFTH), (3 * _FIFTH, _F0, 2 * _FIFTH, 3 * _FIFTH),
                          (2 * _FIFTH, 3 * _FIFTH, 3 * _FIFTH, 2 * _FIFTH), (_F0, 2 * _FIFTH, 2 * _FIFTH, 3 * _FIFTH)])),
    # The classic 500-photo album page: 2 portrait in the left column, 3 landscape in the right one.
    "5-mixed": ("5 poze: 2 verticale + 3 orizontale", "5 photos: 2 portrait + 3 landscape",
                _same([(_F0, _F0, 2 * _FIFTH, _HALF), (_F0, _HALF, 2 * _FIFTH, _HALF),
                       (2 * _FIFTH, _F0, 3 * _FIFTH, _THIRD), (2 * _FIFTH, _THIRD, 3 * _FIFTH, _THIRD),
                       (2 * _FIFTH, 2 * _THIRD, 3 * _FIFTH, _THIRD)])),
    "6-grid": ("6 poze (3×2 sau 2×3)", "6 photos (3×2 or 2×3)",
               {"portrait": _grid(2, 3), "landscape": _grid(3, 2)}),
    "9-grid": ("9 poze (3×3)", "9 photos (3×3)", _same(_grid(3, 3))),
}


def _rel(rects: list[tuple]) -> list[dict]:
    return [{"x": round(float(x), 6), "y": round(float(y), 6), "w": round(float(w), 6), "h": round(float(h), 6)}
            for x, y, w, h in rects]


# Public, JSON-ready: slots in relative units (0..1 of the area inside the margins), one list per page orientation
# ("landscape" for pages with w >= h, square included). Gaps are not drawn in: from_standard() cuts them out.
TEMPLATES: list[dict] = [
    {"id": tid, "name": {"ro": ro, "en": en}, "count": len(layouts["portrait"]),
     "slots": {"portrait": _rel(layouts["portrait"]), "landscape": _rel(layouts["landscape"])}}
    for tid, (ro, en, layouts) in _TEMPLATE_DEFS.items()
]


# ---------------------------------------------------------------- small helpers

def slot_orient(slot: dict) -> str:
    return _orient(slot["w"], slot["h"])


def is_px(fmt: dict) -> bool:
    """True for a screen album (sizes in pixels; dpi and bleed unused)."""
    return fmt.get("unit") == "px" or fmt.get("kind") == "screen"


def follows_photo(fmt: dict) -> bool:
    """True when each print takes its photo's orientation (one-slot pockets formats, "slot_orient": "follow_photo")."""
    return fmt.get("slot_orient") == "follow_photo"


def _turned(slot: dict) -> dict:
    """The slot turned a quarter around its centre (w and h swapped)."""
    x, y, w, h = (float(slot[k]) for k in ("x", "y", "w", "h"))
    return _slot(x + (w - h) / 2, y + (h - w) / 2, h, w)


def slot_for_photo(fmt: dict, slot: dict, photo_w, photo_h) -> dict:
    """Where a photo of photo_w x photo_h (as it lies in the slot, after its rot) is printed. The slot itself, unless
    the format follows each photo and the photo has the other orientation: then the slot turned a quarter around its
    centre. A square photo, a square slot or a photo of unknown size keeps the slot as it is."""
    if not follows_photo(fmt):
        return slot
    w, h = float(photo_w or 0), float(photo_h or 0)
    if w <= 0 or h <= 0:
        return slot
    po, so = _orient(w, h), slot_orient(slot)
    if "square" in (po, so) or po == so:
        return slot
    return _turned(slot)


def capacity(fmt: dict) -> int:
    return int(fmt["sides"]) * len(fmt["slots"])


def display_name(fmt: dict, lang: str) -> str:
    name = fmt.get("name")
    if isinstance(name, str):
        return name
    if isinstance(name, dict):
        for key in (lang, "en", "ro"):
            if isinstance(name.get(key), str) and name[key]:
                return name[key]
    return str(fmt.get("id", ""))


def preset(preset_id: str, capacity: int | None = None) -> dict:  # noqa: A002 - name fixed by the spec
    """A deep copy of a preset, optionally resized to hold `capacity` photos. KeyError for an unknown id."""
    fmt = copy.deepcopy(_BY_ID[preset_id])
    return with_capacity(fmt, capacity) if capacity is not None else fmt


def standard_size(size_id: str) -> dict:
    """A deep copy of a standard size. KeyError for an unknown id."""
    return copy.deepcopy(_SIZE_BY_ID[size_id])


def with_capacity(fmt: dict, n: int) -> dict:
    """A copy of `fmt` with enough sides for n photos: ceil(n / slots), rounded up to an even number."""
    n = _int("capacity", n, 1, None)
    out = copy.deepcopy(fmt)
    sides = _sides_for(n, len(out["slots"]))
    if sides > MAX_SIDES:
        raise ValueError(f"capacity: {n} photos need {sides} sides; this format allows at most "
                         f"{MAX_SIDES * len(out['slots'])} photos")
    out["sides"] = sides
    return out


# ---------------------------------------------------------------- validation

def _num(field: str, value, lo: float | None, hi: float | None) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ValueError(f"{field}: must be a number")
    try:
        v = float(value)
    except ValueError:
        raise ValueError(f"{field}: must be a number") from None
    if not math.isfinite(v):
        raise ValueError(f"{field}: must be a finite number")
    if (lo is not None and v < lo) or (hi is not None and v > hi):
        raise ValueError(f"{field}: must be between {lo:g} and {hi:g}" if hi is not None
                         else f"{field}: must be at least {lo:g}")
    return v


def _int(field: str, value, lo: int | None, hi: int | None) -> int:
    v = _num(field, value, None, None)
    if not v.is_integer():
        raise ValueError(f"{field}: must be a whole number")
    v = int(v)
    if (lo is not None and v < lo) or (hi is not None and v > hi):
        raise ValueError(f"{field}: must be between {lo} and {hi}" if hi is not None
                         else f"{field}: must be at least {lo}")
    return v


def _px(field: str, value, lo: float | None, hi: float | None) -> int:
    """A length in whole pixels (screen albums): a number in range, with no fraction."""
    v = _num(field, value, lo, hi)
    if not v.is_integer():
        raise ValueError(f"{field}: must be a whole number of pixels")
    return int(v)


def _measure(unit: str):
    """The parser for a length in `unit`: float millimetres, or whole pixels."""
    return _px if unit == "px" else _num


def _text(field: str, value) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field}: must be text")
    v = _CTRL_RE.sub("", value).strip()[:NAME_MAX]
    if not v:
        raise ValueError(f"{field}: must not be empty")
    return v


def _name(value) -> dict:
    if isinstance(value, str):
        v = _text("name", value)
        return {"ro": v, "en": v}
    if not isinstance(value, dict):
        raise ValueError("name: must be an object with 'ro' and/or 'en'")
    unknown = set(value) - {"ro", "en"}
    if unknown:
        raise ValueError(f"name.{sorted(unknown)[0]}: unknown language")
    out = {k: _text(f"name.{k}", value[k]) for k in ("ro", "en") if k in value}
    if not out:
        raise ValueError("name: must have 'ro' or 'en'")
    out.setdefault("ro", out.get("en"))
    out.setdefault("en", out["ro"])
    return {"ro": out["ro"], "en": out["en"]}


def _overlap(a: dict, b: dict) -> bool:
    return (min(a["x"] + a["w"], b["x"] + b["w"]) - max(a["x"], b["x"]) > EPS
            and min(a["y"] + a["h"], b["y"] + b["h"]) - max(a["y"], b["y"]) > EPS)


def _kind(kind) -> str:
    if kind not in KINDS:
        raise ValueError(f"kind: must be one of {', '.join(KINDS)}")
    return kind


def _unit_of(kind: str) -> str:
    return "px" if kind == "screen" else "mm"


def validate(fmt: dict) -> dict:
    """A clean copy of `fmt`, or ValueError("<field>: <reason>"). Unknown fields are refused, not dropped.

    `unit` defaults to "px" for a screen album and "mm" otherwise, and must match the kind. A px format holds whole
    pixels (page 320-8192, slots 128-8192); its dpi and bleed_mm are validated and kept but unused."""
    if not isinstance(fmt, dict):
        raise ValueError("format: must be an object")
    unknown = [k for k in fmt if k not in _FIELDS]
    if unknown:
        raise ValueError(f"{sorted(unknown)[0]}: unknown field")
    for req in ("id", "name", "kind", "page", "slots", "sides"):
        if req not in fmt:
            raise ValueError(f"{req}: required")

    fid = fmt["id"]
    if not isinstance(fid, str) or not _ID_RE.match(fid):
        raise ValueError("id: must be lower-case letters, digits and '-' (max 64)")
    kind = _kind(fmt["kind"])
    unit = fmt.get("unit", _unit_of(kind))
    if unit not in UNITS:
        raise ValueError("unit: must be 'mm' or 'px'")
    if unit != _unit_of(kind):
        raise ValueError("unit: a screen album is measured in px, a printed album in mm")
    lim, num = _LIMITS[unit], _measure(unit)

    page = fmt["page"]
    if not isinstance(page, dict) or set(page) != {"w", "h"}:
        raise ValueError("page: must be {w, h}")
    pw = num("page.w", page["w"], *lim["page"])
    ph = num("page.h", page["h"], *lim["page"])

    raw_slots = fmt["slots"]
    if not isinstance(raw_slots, list) or not raw_slots:
        raise ValueError("slots: must be a non-empty list")
    if len(raw_slots) > MAX_SLOTS:
        raise ValueError(f"slots: at most {MAX_SLOTS} per side")
    slots = []
    for i, s in enumerate(raw_slots):
        f = f"slots[{i}]"
        if not isinstance(s, dict) or set(s) != {"x", "y", "w", "h"}:
            raise ValueError(f"{f}: must be {{x, y, w, h}}")
        slot = {
            "x": num(f"{f}.x", s["x"], 0, lim["page"][1]),
            "y": num(f"{f}.y", s["y"], 0, lim["page"][1]),
            "w": num(f"{f}.w", s["w"], *lim["slot"]),
            "h": num(f"{f}.h", s["h"], *lim["slot"]),
        }
        if slot["x"] + slot["w"] > pw + EPS or slot["y"] + slot["h"] > ph + EPS:
            raise ValueError(f"{f}: does not fit inside the page")
        for j, other in enumerate(slots):
            if _overlap(slot, other):
                raise ValueError(f"{f}: overlaps slots[{j}]")
        slots.append(slot)

    first_side = fmt.get("first_side", "right")
    if first_side not in FIRST_SIDES:
        raise ValueError("first_side: must be 'right' or 'left'")
    allow_two = fmt.get("allow_two", False)
    if not isinstance(allow_two, bool):
        raise ValueError("allow_two: must be true or false")

    out = {
        "id": fid,
        "name": _name(fmt["name"]),
        "kind": kind,
        "unit": unit,
        "page": {"w": pw, "h": ph},
        "slots": slots,
        "sides": _int("sides", fmt["sides"], MIN_SIDES, MAX_SIDES),
        "first_side": first_side,
        "allow_two": allow_two,
        "dpi": _int("dpi", fmt.get("dpi", 300), DPI_MIN, DPI_MAX),
        "bleed_mm": _num("bleed_mm", fmt.get("bleed_mm", 0), BLEED_MIN, BLEED_MAX),
    }
    if "slot_orient" in fmt:  # absent = "fixed", so every format saved before it existed stays as it was
        out["slot_orient"] = _slot_orient_mode(fmt["slot_orient"], kind, slots, allow_two, pw, ph)
    if "standard" in fmt:
        out["standard"] = _standard(fmt["standard"], kind, unit)
    return out


def _slot_orient_mode(value, kind: str, slots: list[dict], allow_two: bool, pw: float, ph: float) -> str:
    """"fixed", or "follow_photo" for a pockets album with one slot per side, one photo per slot, whose slot still
    fits the page turned a quarter around its centre."""
    if value not in SLOT_ORIENTS:
        raise ValueError("slot_orient: must be 'fixed' or 'follow_photo'")
    if value == "follow_photo":
        if kind != "pockets" or len(slots) != 1 or allow_two:
            raise ValueError("slot_orient: only a pockets album with one slot per side and allow_two off can follow "
                             "each photo's orientation")
        t = _turned(slots[0])
        if t["x"] < -EPS or t["y"] < -EPS or t["x"] + t["w"] > pw + EPS or t["y"] + t["h"] > ph + EPS:
            raise ValueError("slot_orient: the slot turned a quarter does not fit inside the page")
    return value


def _standard(value, kind: str, unit: str) -> dict:
    """The from_standard() choices a format was made from, kept so the format dialog can show them again. A record
    only: the geometry is the slots, never recomputed from this."""
    if not isinstance(value, dict) or set(value) != set(_STANDARD_FIELDS):
        raise ValueError(f"standard: must be {{{', '.join(_STANDARD_FIELDS)}}}")
    size = _SIZE_BY_ID.get(value["size_id"]) if isinstance(value["size_id"], str) else None
    if size is None or kind not in size["kinds"]:
        raise ValueError(f"standard.size_id: not a standard size for a {kind} album")
    if value["orientation"] is not None and value["orientation"] not in ORIENTATIONS:
        raise ValueError("standard.orientation: must be 'portrait', 'landscape' or null")
    if value["template"] not in _TEMPLATE_DEFS:
        raise ValueError("standard.template: unknown page template")
    lim, num = _LIMITS[unit], _measure(unit)
    return {"size_id": value["size_id"], "orientation": value["orientation"], "template": value["template"],
            "margin": num("standard.margin", value["margin"], 0, lim["spacing"]),
            "gap": num("standard.gap", value["gap"], 0, lim["spacing"])}


# ---------------------------------------------------------------- custom formats

def _digest(params: list) -> str:
    return hashlib.sha1(json.dumps(params, default=str).encode()).hexdigest()[:8]


def custom(kind, page_w, page_h, rows, cols, slot_w, slot_h, margin, gap, sides, allow_two=False, dpi=300,
           bleed=0) -> dict:
    """A rows x cols grid of equal slots, centred on the page, at least `margin` from every edge and `gap` apart.
    Returns a validated format with id "custom-<8 hex>" (the same geometry always gets the same id).
    A screen album takes every length in whole pixels (its dpi and bleed are unused)."""
    kind = _kind(kind)
    unit = _unit_of(kind)
    lim, num = _LIMITS[unit], _measure(unit)
    pw = num("page.w", page_w, *lim["page"])
    ph = num("page.h", page_h, *lim["page"])
    rows = _int("rows", rows, 1, MAX_SLOTS)
    cols = _int("cols", cols, 1, MAX_SLOTS)
    if rows * cols > MAX_SLOTS:
        raise ValueError(f"slots: at most {MAX_SLOTS} per side (rows × cols = {rows * cols})")
    sw = num("slot.w", slot_w, *lim["slot"])
    sh = num("slot.h", slot_h, *lim["slot"])
    margin = num("margin", margin, 0, lim["spacing"])
    gap = num("gap", gap, 0, lim["spacing"])
    if not isinstance(allow_two, bool):
        raise ValueError("allow_two: must be true or false")

    grid_w = cols * sw + (cols - 1) * gap
    grid_h = rows * sh + (rows - 1) * gap
    if grid_w + 2 * margin > pw + EPS:
        raise ValueError(f"slots: {cols} × {sw:g} {unit} plus gaps and margins is {grid_w + 2 * margin:g} {unit}, "
                         f"wider than the page ({pw:g} {unit})")
    if grid_h + 2 * margin > ph + EPS:
        raise ValueError(f"slots: {rows} × {sh:g} {unit} plus gaps and margins is {grid_h + 2 * margin:g} {unit}, "
                         f"taller than the page ({ph:g} {unit})")
    if unit == "px":  # whole pixels: an odd leftover pixel goes to the right / bottom edge
        x0, y0 = (pw - grid_w) // 2, (ph - grid_h) // 2
        slots = [_px_slot(x0 + c * (sw + gap), y0 + r * (sh + gap), sw, sh) for r in range(rows) for c in range(cols)]
    else:
        x0, y0 = (pw - grid_w) / 2, (ph - grid_h) / 2
        slots = [_slot(round(x0 + c * (sw + gap), 3), round(y0 + r * (sh + gap), 3), sw, sh)
                 for r in range(rows) for c in range(cols)]

    n = rows * cols
    fmt = {
        "id": f"custom-{_digest([kind, pw, ph, rows, cols, sw, sh, margin, gap, allow_two, dpi, bleed])}",
        "name": {
            "ro": f"Personalizat {pw:g}×{ph:g} {unit} — {n} {'poză' if n == 1 else 'poze'} pe pagină",
            "en": f"Custom {pw:g}×{ph:g} {unit} — {n} {'photo' if n == 1 else 'photos'} per page",
        },
        "kind": kind,
        "unit": unit,
        "page": {"w": pw, "h": ph},
        "slots": slots,
        "sides": sides,
        "first_side": "right",
        "allow_two": allow_two,
        "dpi": dpi,
        "bleed_mm": bleed,
    }
    return validate(fmt)


# ---------------------------------------------------------------- standard formats (size + template)

_ORIENT_WORDS = {"portrait": {"ro": "vertical", "en": "portrait"}, "landscape": {"ro": "orizontal", "en": "landscape"}}


def _boundaries(rects: list[tuple], axis: int, own: tuple) -> list[Fraction]:
    """The inner lines along one axis (0 = x, 1 = y) where one slot ends and another begins, each taking one gap,
    counted among the slots that share `own`'s column (axis y) or row (axis x). A line that only cuts the column next
    door takes no gap here, so the cells of each column stay equal (5-mixed: 2 cells on the left, 3 on the right)."""
    other = 1 - axis
    lo, hi = own[other], own[other] + own[other + 2]
    near = [r for r in rects if min(hi, r[other] + r[other + 2]) - max(lo, r[other]) > 0]
    starts = {r[axis] for r in near}
    ends = {r[axis] + r[axis + 2] for r in near}
    return sorted(v for v in starts & ends if 0 < v < 1)


def _edge(v: Fraction, bounds: list[Fraction], start: bool, size, margin, gap) -> float:
    """Where relative position v lands on the page. The gaps are taken out of the area first and the rest is shared
    in proportion, so equal cells stay equal (the middle cell of a 3x3 grid is as wide as the outer ones); a start
    edge sitting on a boundary moves past that boundary's gap, an end edge stops before it."""
    passed = sum(1 for b in bounds if (b <= v if start else b < v))
    return margin + float(v) * (size - 2 * margin - len(bounds) * gap) + passed * gap


def _place_template(rects: list[tuple], page_w, page_h, margin, gap, unit: str) -> list[dict]:
    """Template rects (fractions of the area inside the margins) -> slots on the page, `gap` apart where two slots
    meet (a lone framed slot keeps its exact frame). Edges are rounded, not sizes, so neighbours never overlap:
    to 0.001 mm, or to whole pixels."""
    slots = []
    for rect in rects:
        x, y, w, h = rect
        bx, by = _boundaries(rects, 0, rect), _boundaries(rects, 1, rect)
        left = _edge(x, bx, True, page_w, margin, gap)
        top = _edge(y, by, True, page_h, margin, gap)
        right = _edge(x + w, bx, False, page_w, margin, gap)
        bottom = _edge(y + h, by, False, page_h, margin, gap)
        if unit == "px":
            a, b, c, d = (int(math.floor(v + 0.5)) for v in (left, top, right, bottom))
            slots.append(_px_slot(a, b, c - a, d - b))
        else:
            a, b, c, d = (round(v, 3) for v in (left, top, right, bottom))
            slots.append(_slot(a, b, round(c - a, 3), round(d - b, 3)))
    return slots


def from_standard(kind, size_id, orientation, template, margin, gap, capacity, allow_two=False, dpi=300,
                  bleed=0) -> dict:
    """A validated format from a standard size and a page template, or ValueError("<field>: <reason>").

    kind: "pockets" (every slot is its own print; a print size with template "1" = one print per photo),
    "photobook" (the page is one print) or "screen" (one image per page side, in pixels). The size must suit the
    kind (its "kinds"). orientation: "portrait" / "landscape" turns the size; None or "" keeps it as stored.
    margin / gap: mm (px for screen); None = DEFAULT_SPACING[kind]. capacity: photos the album holds (None =
    DEFAULT_CAPACITY) -> sides, rounded up to an even number. dpi / bleed are unused for a screen album.
    The id is "std-<8 hex>": the same choices always get the same id, whatever the capacity. The format records the
    choices as "standard": {size_id, orientation (of the page; null for a square one), template, margin, gap} with
    the defaults filled in, so from_standard(kind, **standard, capacity=..., ...) gives the same format back."""
    kind = _kind(kind)
    size = _SIZE_BY_ID.get(size_id) if isinstance(size_id, str) else None
    if size is None:
        raise ValueError("size_id: unknown standard size")
    if kind not in size["kinds"]:
        raise ValueError(f"size_id: {size_id} is not a size for a {kind} album")
    if orientation in (None, ""):
        orientation = None
    elif orientation not in ORIENTATIONS:
        raise ValueError("orientation: must be 'portrait' or 'landscape'")
    tdef = _TEMPLATE_DEFS.get(template) if isinstance(template, str) else None
    if tdef is None:
        raise ValueError("template: unknown page template")
    unit = size["unit"]
    lim, num = _LIMITS[unit], _measure(unit)
    defaults = DEFAULT_SPACING[kind]
    margin = num("margin", defaults["margin"] if margin is None else margin, 0, lim["spacing"])
    gap = num("gap", defaults["gap"] if gap is None else gap, 0, lim["spacing"])
    if not isinstance(allow_two, bool):
        raise ValueError("allow_two: must be true or false")
    capacity = DEFAULT_CAPACITY if capacity is None else capacity

    w, h = size["w"], size["h"]
    if (orientation == "portrait" and w > h) or (orientation == "landscape" and h > w):
        w, h = h, w
    smallest = lim["slot"][0]
    if min(w, h) - 2 * margin < smallest:
        raise ValueError(f"margin: {margin:g} {unit} on every edge leaves no room for a photo on {w:g}×{h:g} {unit}")
    slots = _place_template(tdef[2]["landscape" if w >= h else "portrait"], w, h, margin, gap, unit)
    if min(min(s["w"], s["h"]) for s in slots) < smallest - EPS:
        what = f"the photos of template {template} would be smaller than {smallest:g} {unit} on {w:g}×{h:g} {unit}"
        if gap > 0:
            raise ValueError(f"gap: with a {gap:g} {unit} gap {what}")
        if margin > 0:
            raise ValueError(f"margin: with a {margin:g} {unit} margin {what}")
        raise ValueError(f"template: {what}")

    shape = _orient(w, h)
    name = {}
    for i, lang in enumerate(("ro", "en")):
        label = size["name"][lang]
        if unit == "px":
            label += f" {w}×{h}"
        elif shape != "square":
            label += f", {_ORIENT_WORDS[shape][lang]}"
        name[lang] = f"{KIND_NAMES[kind][lang]} · {label} — {tdef[i]}"
    fmt = {
        "id": f"std-{_digest([kind, size_id, w, h, template, margin, gap, allow_two, dpi, bleed])}",
        "name": name,
        "kind": kind,
        "unit": unit,
        "page": {"w": w, "h": h},
        "slots": slots,
        "sides": 2,
        "first_side": "right",
        "allow_two": allow_two,
        "dpi": dpi,
        "bleed_mm": bleed,
        "standard": {"size_id": size_id, "orientation": None if shape == "square" else ("landscape" if w >= h else
                                                                                         "portrait"),
                     "template": template, "margin": margin, "gap": gap},
    }
    return validate(with_capacity(fmt, capacity))
