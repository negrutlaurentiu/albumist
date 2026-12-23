import copy
import json
import re
import unittest
from pathlib import Path

from albumist import formats

SITE_JS = Path(__file__).resolve().parents[2] / "site" / "site.js"


P, L, S = "portrait", "landscape", "square"

# Every preset, in picker order: id -> (picker group, kind, slot orientations, default sides, page (w, h)).
EXPECTED_PRESETS = {
    "pockets-10x15-2h-memo": ("slip-in", "pockets", [L] * 2, 100, (225, 220)),
    "pockets-10x15-1v": ("slip-in", "pockets", [P], 100, (135, 170)),
    "pockets-10x15-2v3h": ("slip-in", "pockets", [P] * 2 + [L] * 3, 100, (270, 330)),
    "pockets-10x15-3h": ("slip-in", "pockets", [L] * 3, 100, (190, 345)),
    "pockets-10x15-2h": ("slip-in", "pockets", [L] * 2, 100, (190, 250)),
    "pockets-13x18-1v": ("slip-in", "pockets", [P], 100, (145, 195)),
    "pockets-13x18-2h-memo": ("slip-in", "pockets", [L] * 2, 100, (260, 280)),
    "pockets-10x15-1h-pocket": ("slip-in", "pockets", [L], 50, (175, 115)),
    "pockets-instax-mini-1v": ("slip-in", "pockets", [P], 50, (90, 110)),
    "pockets-13x18-1h": ("slip-in", "pockets", [L], 50, (200, 170)),
    "pockets-glue-30x30-4": ("glue-in", "pockets", [L, P, L, P], 76, (300, 300)),
    "pockets-glue-29x32-4": ("glue-in", "pockets", [L, P, L, P], 50, (290, 320)),
    "pockets-adhesive-23x28-2h": ("glue-in", "pockets", [L] * 2, 50, (230, 280)),
    "pockets-adhesive-25x29-3": ("glue-in", "pockets", [P, P, L], 34, (250, 290)),
    "pockets-adhesive-28x31-3": ("glue-in", "pockets", [P, L, L], 18, (280, 310)),
    "pockets-glue-28x24-2h": ("glue-in", "pockets", [L] * 2, 50, (280, 240)),
    "pockets-glue-24x17-2v": ("glue-in", "pockets", [P] * 2, 50, (240, 170)),
    "pockets-glue-36x32-5": ("glue-in", "pockets", [P] * 3 + [L] * 2, 60, (360, 320)),
    "prints-10x15": ("prints", "pockets", [P], 100, (160, 160)),
    "prints-13x18": ("prints", "pockets", [P], 100, (190, 190)),
    "prints-15x21": ("prints", "pockets", [P], 100, (220, 220)),
    "prints-9x13": ("prints", "pockets", [P], 100, (140, 140)),
    "photobook-21x21-4": ("photobook", "photobook", [S] * 4, 26, (210, 210)),
    "photobook-a4-4": ("photobook", "photobook", [P] * 4, 26, (210, 280)),
    "photobook-15x15-1": ("photobook", "photobook", [S], 50, (150, 150)),
    "photobook-30x30-1": ("photobook", "photobook", [L], 50, (300, 300)),
    "photobook-28x21-1": ("photobook", "photobook", [L], 50, (280, 210)),
    "photobook-20x20-2": ("photobook", "photobook", [S] * 2, 26, (200, 200)),
    "photobook-30x20-1": ("photobook", "photobook", [L], 50, (300, 200)),
    "screen-frame-1280x800-1": ("screen", "screen", [L], 100, (1280, 800)),
    "screen-tablet-1": ("screen", "screen", [L], 100, (1920, 1200)),
    "screen-ipad-1": ("screen", "screen", [L], 100, (2360, 1640)),
    "screen-frame-1024x600-1": ("screen", "screen", [L], 100, (1024, 600)),
    "screen-fullhd-1": ("screen", "screen", [L], 100, (1920, 1080)),
}

# A 10x15 print from a Romanian lab is 102x152 mm, 1 mm more than the nominal slot on every side.
LAB_PRINT = {(100.0, 150.0): (102.0, 152.0), (150.0, 100.0): (152.0, 102.0)}
POCKET_MARGIN = 5.0   # every print slot keeps this much from the page edge and from the next slot


def grown(slot):
    """The slot grown to the print a lab really delivers for it, kept on the same centre."""
    w, h = LAB_PRINT.get((slot["w"], slot["h"]), (slot["w"], slot["h"]))
    return {"x": slot["x"] - (w - slot["w"]) / 2, "y": slot["y"] - (h - slot["h"]) / 2, "w": w, "h": h}


class PresetTest(unittest.TestCase):
    def test_presets_are_valid_and_unique(self):
        ids = [p["id"] for p in formats.PRESETS]
        self.assertEqual(ids, list(EXPECTED_PRESETS))  # picker order, most common first in each group
        self.assertEqual(len(ids), len(set(ids)))
        for p in formats.PRESETS:
            with self.subTest(preset=p["id"]):
                self.assertEqual(formats.validate(p), p)  # inside the page, no overlaps, every range respected
                self.assertTrue(p["name"]["ro"] and p["name"]["en"])
                self.assertLess(max(len(p["name"]["ro"]), len(p["name"]["en"])), formats.NAME_MAX)
                self.assertEqual(p["unit"], "px" if p["kind"] == "screen" else "mm")

    def test_preset_shapes_default_capacity_and_group(self):
        for pid, (group, kind, orients, sides, (w, h)) in EXPECTED_PRESETS.items():
            with self.subTest(preset=pid):
                p = formats.preset(pid)
                self.assertEqual((formats.PRESET_GROUPS[pid], p["kind"]), (group, kind))
                self.assertEqual([formats.slot_orient(s) for s in p["slots"]], orients)
                self.assertEqual(p["sides"], sides)
                self.assertEqual((p["page"]["w"], p["page"]["h"]), (w, h))
                # the default is one of the capacity chips, so the picker shows it selected
                self.assertIn(sides, [formats.with_capacity(p, c)["sides"] for c in formats.CAPACITIES])

    def test_picker_groups(self):
        groups = [g["id"] for g in formats.PRESET_GROUP_LIST]
        self.assertEqual(groups, ["slip-in", "glue-in", "prints", "photobook", "screen"])
        kinds = {g["id"]: g["kind"] for g in formats.PRESET_GROUP_LIST}
        for g in formats.PRESET_GROUP_LIST:
            self.assertTrue(g["name"]["ro"] and g["name"]["en"])
        self.assertEqual(set(formats.PRESET_GROUPS), {p["id"] for p in formats.PRESETS})
        order = [formats.PRESET_GROUPS[p["id"]] for p in formats.PRESETS]
        self.assertEqual(sorted(order, key=groups.index), order)  # each group's presets sit together, in group order
        for p in formats.PRESETS:
            self.assertEqual(kinds[formats.PRESET_GROUPS[p["id"]]], p["kind"])

    def test_screen_presets_fill_the_screen_in_pixels(self):
        for pid in (k for k, v in EXPECTED_PRESETS.items() if v[1] == "screen"):
            with self.subTest(preset=pid):
                p = formats.preset(pid)
                w, h = EXPECTED_PRESETS[pid][4]
                self.assertEqual(p["page"], {"w": w, "h": h})
                self.assertEqual(p["slots"], [{"x": 0, "y": 0, "w": w, "h": h}])
                self.assertTrue(formats.is_px(p))

    def test_print_sizes_are_real(self):
        nominal = {(100.0, 150.0), (130.0, 180.0), (150.0, 210.0), (90.0, 130.0)}
        real = nominal | {(h, w) for w, h in nominal} | {(46.0, 62.0)}  # + the instax mini image area
        sizes = {(s["w"], s["h"]) for p in formats.PRESETS if p["kind"] == "pockets" for s in p["slots"]}
        self.assertLessEqual(sizes, real)
        full = formats.preset("photobook-30x20-1")
        self.assertEqual(full["slots"], [{"x": 0.0, "y": 0.0, "w": 300.0, "h": 200.0}])

    def test_pockets_hold_lab_prints_with_room_around_them(self):
        for p in (p for p in formats.PRESETS if p["kind"] == "pockets"):
            slots = list(p["slots"])
            if formats.follows_photo(p):  # the print may stand or lie: both must fit
                slots.append(formats.slot_for_photo(p, slots[0], slots[0]["h"], slots[0]["w"]))
            pw, ph = p["page"]["w"], p["page"]["h"]
            for i, s in enumerate(slots):
                with self.subTest(preset=p["id"], slot=i):
                    self.assertGreaterEqual(min(s["x"], s["y"], pw - s["x"] - s["w"], ph - s["y"] - s["h"]),
                                            POCKET_MARGIN)
                    g = grown(s)
                    self.assertTrue(g["x"] >= 0 and g["y"] >= 0 and g["x"] + g["w"] <= pw and g["y"] + g["h"] <= ph)
                    if formats.follows_photo(p):
                        continue  # one print per side, standing or lying, never both
                    for o in slots[i + 1:]:
                        self.assertFalse(overlaps(grown(s), grown(o)))
                        self.assertFalse(overlaps(widened(s, POCKET_MARGIN / 2), widened(o, POCKET_MARGIN / 2), 1e-6))

    def test_full_page_photobooks_bleed(self):
        for p in (p for p in formats.PRESETS if p["kind"] == "photobook"):
            with self.subTest(preset=p["id"]):
                full = any(s["x"] == 0 or s["y"] == 0 for s in p["slots"])
                self.assertEqual(p["bleed_mm"], 5.0 if full else 0.0)

    def test_preset_is_a_deep_copy(self):
        a = formats.preset("pockets-10x15-2h")
        a["slots"][0]["w"] = 1
        a["name"]["ro"] = "x"
        self.assertEqual(formats.preset("pockets-10x15-2h")["slots"][0]["w"], 150.0)
        self.assertNotEqual(next(p for p in formats.PRESETS if p["id"] == "pockets-10x15-2h")["name"]["ro"], "x")

    def test_unknown_preset(self):
        with self.assertRaises(KeyError):
            formats.preset("nope")

    def test_every_capacity_validates(self):
        for p in formats.PRESETS:
            for cap in formats.CAPACITIES:
                with self.subTest(preset=p["id"], capacity=cap):
                    f = formats.preset(p["id"], cap)
                    formats.validate(f)
                    self.assertGreaterEqual(formats.capacity(f), cap)
                    self.assertEqual(f["sides"] % 2, 0)

    # Formats as albums saved before this change store them (a project keeps its whole format): they must still load.
    SAVED = [
        ("photobook-a4-4", "photobook", (210, 297), [(7, 10.5, 95, 135), (108, 10.5, 95, 135), (7, 151.5, 95, 135),
                                                     (108, 151.5, 95, 135)], False, 26),
        ("pockets-10x15-2h", "pockets", (170, 230), [(10, 10, 150, 100), (10, 120, 150, 100)], True, 50),
        ("pockets-10x15-1v", "pockets", (130, 180), [(15, 15, 100, 150)], True, 50),
        ("pockets-10x15-3h", "pockets", (170, 330), [(10, 10, 150, 100), (10, 115, 150, 100), (10, 220, 150, 100)],
         True, 68),
        ("screen-tablet-1", "screen", (1920, 1200), [(0, 0, 1920, 1200)], True, 100),
    ]

    def test_formats_saved_before_still_load(self):
        for pid, kind, (w, h), slots, allow_two, sides in self.SAVED:
            with self.subTest(preset=pid):
                old = {"id": pid, "name": {"ro": "vechi", "en": "old"}, "kind": kind, "page": {"w": w, "h": h},
                       "slots": [dict(zip("xywh", s)) for s in slots], "sides": sides, "first_side": "right",
                       "allow_two": allow_two, "dpi": 300, "bleed_mm": 0}
                out = formats.validate(old)
                self.assertEqual((out["id"], out["page"], len(out["slots"]), out["sides"]),
                                 (pid, {"w": w, "h": h}, len(slots), sides))
                self.assertNotIn("slot_orient", out)  # absent means fixed, as before
                self.assertIs(formats.follows_photo(out), False)
                self.assertIn(pid, formats.PRESET_GROUPS)  # the id is still a preset (never removed)
        # every size a saved "standard" record may name is still there
        old_sizes = {"print-9x13", "print-10x15", "print-11x15", "print-13x18", "print-15x20", "print-15x21",
                     "print-18x24", "print-20x25", "print-20x30", "print-24x30", "print-30x40", "print-30x45",
                     "print-40x50", "print-40x60", "paper-a6", "paper-a5", "paper-a4", "paper-a3", "paper-letter",
                     "square-15", "square-20", "square-25", "square-30", "screen-fullhd", "screen-4k", "screen-hd",
                     "screen-ipad-11", "screen-ipad-pro-13", "screen-tablet-10", "screen-frame-7", "screen-frame-10",
                     "screen-frame-15", "screen-phone", "screen-instagram", "screen-square"}
        self.assertLessEqual(old_sizes, {s["id"] for s in formats.STANDARD_SIZES})
        old_templates = {"1", "1-framed", "2-side", "2-stack", "3-big-left", "3-row", "3-stack", "4-grid", "6-grid",
                         "9-grid"}
        self.assertLessEqual(old_templates, {t["id"] for t in formats.TEMPLATES})


def widened(slot, d):
    return {"x": slot["x"] - d, "y": slot["y"] - d, "w": slot["w"] + 2 * d, "h": slot["h"] + 2 * d}


class SlotOrientTest(unittest.TestCase):
    """Single prints: "slot_orient": "follow_photo" turns the one slot to each photo's orientation."""

    def test_prints_presets_follow_the_photo(self):
        for pid in ("prints-10x15", "prints-13x18", "prints-15x21", "prints-9x13"):
            with self.subTest(preset=pid):
                p = formats.preset(pid)
                self.assertEqual((p["slot_orient"], p["allow_two"], len(p["slots"])), ("follow_photo", False, 1))
                self.assertTrue(formats.follows_photo(p))
        self.assertFalse(any(formats.follows_photo(p) for p in formats.PRESETS if not p["id"].startswith("prints-")))

    def test_slot_for_photo(self):
        follow, fixed = formats.preset("prints-10x15"), formats.preset("pockets-10x15-1v")
        stand = {"x": 30.0, "y": 5.0, "w": 100.0, "h": 150.0}
        lie = {"x": 5.0, "y": 30.0, "w": 150.0, "h": 100.0}
        cases = [
            # format, photo w x h as it lies in the slot -> slot it is printed in
            (follow, (4000, 3000), lie), (follow, (3000, 4000), stand), (follow, (3000, 3000), stand),
            (follow, (3000, 3100), stand),               # within 5 %: square, keeps the slot
            (follow, (0, 0), stand), (follow, (None, 3000), stand),   # unknown size: keeps the slot
            (fixed, (4000, 3000), fixed["slots"][0]),    # a fixed format never turns
        ]
        for fmt, (w, h), expected in cases:
            with self.subTest(fmt=fmt["id"], w=w, h=h):
                self.assertEqual(formats.slot_for_photo(fmt, fmt["slots"][0], w, h), expected)

    def test_validate_keeps_the_mode_and_absent_stays_absent(self):
        p = formats.preset("prints-10x15")
        self.assertEqual(formats.validate(p)["slot_orient"], "follow_photo")
        fixed = dict(formats.preset("pockets-10x15-1v"), slot_orient="fixed")
        self.assertEqual(formats.validate(fixed)["slot_orient"], "fixed")
        self.assertNotIn("slot_orient", formats.validate(formats.preset("pockets-10x15-1v")))

    ERRORS = [
        # mutation of prints-10x15 -> it must be refused, naming slot_orient
        lambda f: f.update(slot_orient="auto"),
        lambda f: f.update(slot_orient=True),
        lambda f: f.update(kind="photobook"),                                       # pockets only
        lambda f: f.update(allow_two=True),                                         # one photo per print
        lambda f: f["slots"].append({"x": 0.0, "y": 0.0, "w": 20.0, "h": 20.0}),     # one slot per side
        lambda f: f.update(page={"w": 110.0, "h": 160.0}, slots=[{"x": 5.0, "y": 5.0, "w": 100.0, "h": 150.0}]),
    ]

    def test_bad_modes_are_refused(self):
        for i, mutate in enumerate(self.ERRORS):
            with self.subTest(case=i):
                f = formats.preset("prints-10x15")
                mutate(f)
                with self.assertRaisesRegex(ValueError, "^slot_orient: "):
                    formats.validate(f)


class CapacityTest(unittest.TestCase):
    CASES = [
        # slots per side, photos -> sides (ceil, rounded up to even)
        (5, 500, 100), (5, 50, 10), (5, 51, 12), (3, 200, 68), (1, 1, 2), (2, 100, 50), (4, 100, 26), (12, 13, 2),
    ]

    def test_with_capacity(self):
        base = formats.preset("pockets-10x15-2v3h")
        for n_slots, photos, sides in self.CASES:
            with self.subTest(slots=n_slots, photos=photos):
                fmt = dict(base, slots=base["slots"][:1] * n_slots)
                out = formats.with_capacity(fmt, photos)
                self.assertEqual(out["sides"], sides)
                self.assertIsNot(out, fmt)

    def test_capacity(self):
        self.assertEqual(formats.capacity(formats.preset("pockets-10x15-2v3h")), 500)

    def test_bad_capacity(self):
        for bad in (0, -5, 1.5, "x", True, None, 10 ** 6):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(ValueError, r"^capacity: "):
                    formats.with_capacity(formats.preset("pockets-10x15-1v"), bad)


class CustomTest(unittest.TestCase):
    def test_grid_is_centred(self):
        f = formats.custom("photobook", 200, 300, 2, 2, 80, 120, 10, 10, 20, allow_two=True)
        self.assertRegex(f["id"], r"^custom-[0-9a-f]{8}$")
        self.assertEqual(len(f["slots"]), 4)
        xs = sorted({s["x"] for s in f["slots"]})
        ys = sorted({s["y"] for s in f["slots"]})
        self.assertEqual(xs, [15.0, 105.0])   # (200 - 170) / 2 = 15 each side
        self.assertEqual(ys, [25.0, 155.0])   # (300 - 250) / 2 = 25
        self.assertTrue(f["allow_two"])
        self.assertEqual(f["sides"], 20)
        self.assertIn("4", f["name"]["en"])

    def test_same_geometry_same_id(self):
        a = formats.custom("pockets", 170, 230, 2, 1, 150, 100, 10, 10, 50)
        b = formats.custom("pockets", 170, 230, 2, 1, 150, 100, 10, 10, 50)
        c = formats.custom("pockets", 170, 230, 2, 1, 150, 100, 10, 5, 50)
        self.assertEqual(a["id"], b["id"])
        self.assertNotEqual(a["id"], c["id"])

    ERRORS = [
        # args, field named in the error
        (("box", 200, 200, 1, 1, 100, 100, 5, 5, 10), "kind"),
        (("pockets", 40, 200, 1, 1, 30, 100, 5, 5, 10), "page.w"),
        (("pockets", 200, 700, 1, 1, 100, 100, 5, 5, 10), "page.h"),
        (("pockets", 200, 200, 0, 1, 100, 100, 5, 5, 10), "rows"),
        (("pockets", 600, 600, 4, 4, 50, 50, 5, 5, 10), "slots"),
        (("pockets", 200, 200, 1, 1, 10, 100, 5, 5, 10), "slot.w"),
        (("pockets", 200, 200, 1, 2, 100, 100, 5, 5, 10), "slots"),       # too wide
        (("pockets", 200, 200, 2, 1, 100, 100, 5, 5, 10), "slots"),       # too tall
        (("pockets", 200, 200, 1, 1, 100, 100, -1, 5, 10), "margin"),
        (("pockets", 200, 200, 1, 1, 100, 100, 5, 5, 0), "sides"),
        (("pockets", 200, 200, 1, 1, 100, 100, 5, 5, 10, False, 100), "dpi"),
        (("pockets", 200, 200, 1, 1, 100, 100, 5, 5, 10, False, 300, 20), "bleed_mm"),
        (("pockets", 200, 200, 1, 1, 100, 100, 5, 5, 10, "yes"), "allow_two"),
        (("pockets", "abc", 200, 1, 1, 100, 100, 5, 5, 10), "page.w"),
    ]

    def test_errors_name_the_field(self):
        for args, field in self.ERRORS + self.SCREEN_ERRORS:
            with self.subTest(args=args):
                with self.assertRaisesRegex(ValueError, "^" + re.escape(field) + ": "):
                    formats.custom(*args)

    SCREEN_ERRORS = [
        (("screen", 300, 1080, 1, 1, 200, 200, 0, 0, 10), "page.w"),       # px pages: 320-8192
        (("screen", 1920, 9000, 1, 1, 200, 200, 0, 0, 10), "page.h"),
        (("screen", 1920.5, 1080, 1, 1, 200, 200, 0, 0, 10), "page.w"),    # whole pixels only
        (("screen", 1920, 1080, 1, 1, 100, 200, 0, 0, 10), "slot.w"),      # px slots: at least 128
        (("screen", 1920, 1080, 1, 1, 200, 200, 2.5, 0, 10), "margin"),
        (("screen", 1920, 1080, 1, 3, 700, 200, 0, 0, 10), "slots"),       # 2100 px wider than 1920
    ]

    def test_screen_grid_in_whole_pixels(self):
        f = formats.custom("screen", 1920, 1080, 2, 2, 900, 500, 20, 11, 10)
        self.assertEqual((f["kind"], f["unit"], f["page"]), ("screen", "px", {"w": 1920, "h": 1080}))
        # grid 1811 x 1011: the odd leftover pixel goes right / bottom, so x0 = 54, y0 = 34
        self.assertEqual([(s["x"], s["y"]) for s in f["slots"]], [(54, 34), (965, 34), (54, 545), (965, 545)])
        self.assertTrue(all(isinstance(s[k], int) for s in f["slots"] for k in "xywh"))
        self.assertIn("px", f["name"]["en"])


class ValidateTest(unittest.TestCase):
    def setUp(self):
        self.ok = formats.preset("pockets-10x15-2h")

    def _with(self, mutate):
        f = copy.deepcopy(self.ok)
        mutate(f)
        return f

    ERRORS = [
        (lambda f: f.pop("id"), "id"),
        (lambda f: f.update(id="Bad Id!"), "id"),
        (lambda f: f.update(kind="poster"), "kind"),
        (lambda f: f.update(name=5), "name"),
        (lambda f: f.update(name={"de": "x"}), "name.de"),
        (lambda f: f.update(name={"ro": "   "}), "name.ro"),
        (lambda f: f.update(page={"w": 30, "h": 200}), "page.w"),
        (lambda f: f.update(page={"w": 200}), "page"),
        (lambda f: f["page"].update(h=float("nan")), "page.h"),
        (lambda f: f.update(slots=[]), "slots"),
        (lambda f: f.update(slots=[dict(x=0, y=0, w=20, h=20)] * 13), "slots"),
        (lambda f: f["slots"][1].update(w=10), "slots[1].w"),
        (lambda f: f["slots"][1].update(x=True), "slots[1].x"),
        (lambda f: f["slots"][0].update(x=50), "slots[0]"),              # sticks out of the page
        (lambda f: f["slots"][1].update(y=50), "slots[1]"),              # overlaps slot 0
        (lambda f: f["slots"][0].update(extra=1), "slots[0]"),
        (lambda f: f.update(sides=0), "sides"),
        (lambda f: f.update(sides=501), "sides"),
        (lambda f: f.update(sides=2.5), "sides"),
        (lambda f: f.update(first_side="top"), "first_side"),
        (lambda f: f.update(allow_two="yes"), "allow_two"),
        (lambda f: f.update(dpi=72), "dpi"),
        (lambda f: f.update(bleed_mm=11), "bleed_mm"),
        (lambda f: f.update(colour="red"), "colour"),                    # unknown field refused
        (lambda f: f.update(unit="cm"), "unit"),
        (lambda f: f.update(unit="px"), "unit"),                         # a printed album is in mm
    ]

    SCREEN_ERRORS = [
        (lambda f: f.update(unit="mm"), "unit"),                         # a screen album is in px
        (lambda f: f.update(page={"w": 319, "h": 1200}), "page.w"),
        (lambda f: f.update(page={"w": 1920, "h": 8193}), "page.h"),
        (lambda f: f["page"].update(w=1920.5), "page.w"),
        (lambda f: f["slots"][0].update(x=0.5), "slots[0].x"),
        (lambda f: f["slots"][0].update(w=127), "slots[0].w"),
        (lambda f: f["slots"][0].update(w=1921), "slots[0]"),            # sticks out of the screen
        (lambda f: f.update(slots=[dict(x=0, y=0, w=1000, h=1200), dict(x=900, y=0, w=1000, h=1200)]), "slots[1]"),
    ]

    def test_errors_name_the_field(self):
        for mutate, field in self.ERRORS:
            with self.subTest(field=field):
                with self.assertRaisesRegex(ValueError, "^" + re.escape(field) + ": "):
                    formats.validate(self._with(mutate))
        screen = formats.preset("screen-tablet-1")
        for mutate, field in self.SCREEN_ERRORS:
            with self.subTest(screen_field=field):
                f = copy.deepcopy(screen)
                mutate(f)
                with self.assertRaisesRegex(ValueError, "^" + re.escape(field) + ": "):
                    formats.validate(f)

    def test_unit_defaults_by_kind(self):
        printed = self._with(lambda f: f.pop("unit"))
        self.assertEqual(formats.validate(printed)["unit"], "mm")
        screen = formats.preset("screen-fullhd-1")
        screen.pop("unit")
        out = formats.validate(screen)
        self.assertEqual(out["unit"], "px")
        self.assertEqual(out["page"], {"w": 1920, "h": 1080})
        self.assertIsInstance(out["page"]["w"], int)

    def test_v01_format_without_unit_still_validates(self):
        old = {k: v for k, v in formats.preset("photobook-a4-4").items() if k != "unit"}
        self.assertEqual(formats.validate(old), formats.preset("photobook-a4-4"))

    def test_not_a_dict(self):
        with self.assertRaisesRegex(ValueError, "^format: "):
            formats.validate([])

    def test_normalises(self):
        f = self._with(lambda f: (f.pop("first_side"), f.pop("dpi"), f.pop("bleed_mm"), f.update(name="My album",
                                                                                                   sides=10.0)))
        out = formats.validate(f)
        self.assertEqual(out["first_side"], "right")
        self.assertEqual(out["dpi"], 300)
        self.assertEqual(out["bleed_mm"], 0.0)
        self.assertEqual(out["name"], {"ro": "My album", "en": "My album"})
        self.assertIsInstance(out["sides"], int)
        self.assertEqual(out["sides"], 10)

    def test_touching_slots_are_not_overlapping(self):
        f = self._with(lambda f: f.update(slots=[dict(x=10, y=10, w=150, h=100), dict(x=10, y=110, w=150, h=100)]))
        self.assertEqual(len(formats.validate(f)["slots"]), 2)


class HelpersTest(unittest.TestCase):
    def test_slot_orient(self):
        for (w, h), o in [((100, 150), "portrait"), ((150, 100), "landscape"), ((100, 100), "square"),
                          ((100, 104), "square"), ((100, 106), "portrait"), ((106, 100), "landscape")]:
            with self.subTest(w=w, h=h):
                self.assertEqual(formats.slot_orient({"w": w, "h": h}), o)

    def test_display_name(self):
        f = formats.preset("photobook-a4-4")
        self.assertTrue(formats.display_name(f, "ro").startswith("Fotocarte"))
        self.assertTrue(formats.display_name(f, "en").startswith("Photobook"))
        self.assertEqual(formats.display_name(f, "fr"), f["name"]["en"])
        self.assertEqual(formats.display_name({"id": "x", "name": {}}, "ro"), "x")

    def test_is_px(self):
        for fmt, expected in [({"unit": "px"}, True), ({"kind": "screen"}, True), ({"unit": "mm"}, False),
                              ({"kind": "photobook"}, False), ({}, False)]:
            with self.subTest(fmt=fmt):
                self.assertIs(formats.is_px(fmt), expected)


# The standard sizes SPEC §11.2 asks for, with their real (nominal) dimensions: id -> (group, w, h, unit).
EXPECTED_SIZES = {
    "print-9x13": ("print", 90, 130), "print-10x13": ("print", 102, 136), "print-10x15": ("print", 100, 150),
    "print-11x15": ("print", 110, 150),
    "print-13x18": ("print", 130, 180), "print-15x20": ("print", 150, 200), "print-15x21": ("print", 150, 210),
    "print-18x24": ("print", 180, 240), "print-20x25": ("print", 200, 250), "print-20x30": ("print", 200, 300),
    "print-24x30": ("print", 240, 300), "print-30x40": ("print", 300, 400), "print-30x45": ("print", 300, 450),
    "print-40x50": ("print", 400, 500), "print-40x60": ("print", 400, 600),
    "paper-a6": ("paper", 105, 148), "paper-a5": ("paper", 148, 210), "paper-a4": ("paper", 210, 297),
    "paper-a3": ("paper", 297, 420), "paper-letter": ("paper", 215.9, 279.4),
    "paper-19x15": ("paper", 190, 150), "paper-21x28": ("paper", 210, 280), "paper-28x36": ("paper", 280, 360),
    "paper-35x25": ("paper", 350, 250),
    "square-15": ("square", 150, 150), "square-20": ("square", 200, 200), "square-21": ("square", 210, 210),
    "square-25": ("square", 250, 250), "square-30": ("square", 300, 300),
    "screen-fullhd": ("screen", 1920, 1080), "screen-4k": ("screen", 3840, 2160), "screen-hd": ("screen", 1280, 720),
    "screen-ipad-11": ("screen", 2360, 1640), "screen-ipad-pro-13": ("screen", 2752, 2064),
    "screen-ipad-mini": ("screen", 2266, 1488),
    "screen-tablet-10": ("screen", 1920, 1200), "screen-tablet-2560": ("screen", 2560, 1600),
    "screen-tablet-a9": ("screen", 1340, 800), "screen-frame-7": ("screen", 1024, 600),
    "screen-frame-10": ("screen", 1280, 800), "screen-frame-15": ("screen", 1920, 1080),
    "screen-phone": ("screen", 1080, 1920), "screen-instagram": ("screen", 1080, 1350),
    "screen-square": ("screen", 1080, 1080),
}

TEMPLATE_IDS = ["1", "1-framed", "2-side", "2-stack", "3-big-left", "3-row", "3-stack", "4-grid", "4-pinwheel",
                "5-mixed", "6-grid", "9-grid"]
TEMPLATE_AREA = {"1-framed": 0.64, "4-pinwheel": 0.96}  # the share of the area the slots cover (else all of it)


def overlaps(a, b, eps=1e-9):
    return (min(a["x"] + a["w"], b["x"] + b["w"]) - max(a["x"], b["x"]) > eps
            and min(a["y"] + a["h"], b["y"] + b["h"]) - max(a["y"], b["y"]) > eps)


class StandardSizeTest(unittest.TestCase):
    def test_every_size_with_its_real_dimensions(self):
        self.assertEqual([s["id"] for s in formats.STANDARD_SIZES], list(EXPECTED_SIZES))
        for s in formats.STANDARD_SIZES:
            group, w, h = EXPECTED_SIZES[s["id"]]
            with self.subTest(size=s["id"]):
                self.assertEqual((s["group"], s["w"], s["h"]), (group, w, h))
                self.assertEqual(s["unit"], "px" if group == "screen" else "mm")
                self.assertEqual(s["kinds"], ["screen"] if group == "screen" else ["pockets", "photobook"])
                self.assertEqual(s["orientation"], formats.slot_orient(s))
                self.assertTrue(s["name"]["ro"] and s["name"]["en"])
                self.assertTrue(s["note"] is None or (s["note"]["ro"] and s["note"]["en"]))
                if group == "screen":
                    self.assertIsInstance(s["w"], int)

    def test_groups_describe_every_size(self):
        groups = {g["id"]: g for g in formats.SIZE_GROUPS}
        self.assertEqual(list(groups), ["print", "paper", "square", "screen"])
        for s in formats.STANDARD_SIZES:
            self.assertEqual(groups[s["group"]]["unit"], s["unit"])

    def test_inch_lab_sizes_are_noted(self):
        self.assertIn("102×152", formats.standard_size("print-10x15")["note"]["en"])
        self.assertIsNone(formats.standard_size("print-11x15")["note"])
        with self.assertRaises(KeyError):
            formats.standard_size("print-1x1")

    def test_standard_size_is_a_copy(self):
        s = formats.standard_size("paper-a4")
        s["w"] = 1
        self.assertEqual(formats.standard_size("paper-a4")["w"], 210.0)


class TemplateTest(unittest.TestCase):
    def test_templates_tile_the_area_without_overlap(self):
        self.assertEqual([t["id"] for t in formats.TEMPLATES], TEMPLATE_IDS)
        for t in formats.TEMPLATES:
            for orient in ("portrait", "landscape"):
                slots = t["slots"][orient]
                with self.subTest(template=t["id"], orient=orient):
                    self.assertTrue(t["name"]["ro"] and t["name"]["en"])
                    self.assertEqual(len(slots), t["count"])
                    for i, s in enumerate(slots):
                        self.assertTrue(0 <= s["x"] and 0 <= s["y"] and s["w"] > 0 and s["h"] > 0)
                        self.assertLessEqual(s["x"] + s["w"], 1 + 1e-6)
                        self.assertLessEqual(s["y"] + s["h"], 1 + 1e-6)
                        self.assertFalse(any(overlaps(s, o, 1e-5) for o in slots[i + 1:]))
                    area = sum(s["w"] * s["h"] for s in slots)
                    self.assertAlmostEqual(area, TEMPLATE_AREA.get(t["id"], 1.0), places=4)

    def test_six_grid_follows_the_page(self):
        six = next(t for t in formats.TEMPLATES if t["id"] == "6-grid")
        cols = lambda slots: len({s["x"] for s in slots})  # noqa: E731
        self.assertEqual(cols(six["slots"]["landscape"]), 3)
        self.assertEqual(cols(six["slots"]["portrait"]), 2)

    def test_pinwheel_and_mixed_on_a_square_page(self):
        # 30x30 photobook, margin 8, gap 4: (300 - 16 - 4) = 280 mm shared 3:2 -> 168 and 112
        pin = formats.from_standard("photobook", "square-30", None, "4-pinwheel", 8, 4, 100)["slots"]
        self.assertEqual([(s["w"], s["h"]) for s in pin], [(168.0, 112.0), (112.0, 168.0)] * 2)  # true 3:2 and 2:3
        self.assertEqual([formats.slot_orient(s) for s in pin], ["landscape", "portrait"] * 2)
        # each column's cells are equal: a line that cuts only the next column takes no gap here
        mixed = formats.from_standard("photobook", "square-30", None, "5-mixed", 8, 4, 100)["slots"]
        self.assertEqual([(s["x"], s["y"], s["w"], s["h"]) for s in mixed],
                         [(8.0, 8.0, 112.0, 140.0), (8.0, 152.0, 112.0, 140.0), (124.0, 8.0, 168.0, 92.0),
                          (124.0, 104.0, 168.0, 92.0), (124.0, 200.0, 168.0, 92.0)])


class FromStandardTest(unittest.TestCase):
    def test_every_size_orientation_and_template_validates(self):
        for size in formats.STANDARD_SIZES:
            for kind in size["kinds"]:
                for orientation in (None, "portrait", "landscape"):
                    for template in formats.TEMPLATES:
                        with self.subTest(size=size["id"], kind=kind, orientation=orientation,
                                          template=template["id"]):
                            f = formats.from_standard(kind, size["id"], orientation, template["id"], None, None, 100)
                            self.assertEqual(formats.validate(f), f)
                            self.assertEqual((f["kind"], f["unit"]), (kind, size["unit"]))
                            self.assertEqual(len(f["slots"]), template["count"])
                            self.assertEqual(sorted(f["page"].values()), sorted([size["w"], size["h"]]))
                            w, h = f["page"]["w"], f["page"]["h"]
                            if orientation == "portrait":
                                self.assertLessEqual(w, h)
                            elif orientation == "landscape":
                                self.assertGreaterEqual(w, h)
                            else:
                                self.assertEqual((w, h), (size["w"], size["h"]))
                            self.assertEqual(f["sides"] % 2, 0)
                            self.assertGreaterEqual(formats.capacity(f), 100)
                            self.assertRegex(f["id"], r"^std-[0-9a-f]{8}$")
                            # validate() cuts a name at NAME_MAX: kind + size + template must stay under it
                            self.assertLess(max(len(f["name"]["ro"]), len(f["name"]["en"])), formats.NAME_MAX)
                            # the recorded choices rebuild the same format (what the format dialog pre-fills)
                            self.assertEqual(formats.from_standard(kind, capacity=100, **f["standard"]), f)

    def test_standard_record(self):
        f = formats.from_standard("photobook", "paper-a4", None, "4-grid", None, None, 50)
        self.assertEqual(f["standard"], {"size_id": "paper-a4", "orientation": "portrait", "template": "4-grid",
                                         "margin": 8.0, "gap": 4.0})
        sq = formats.from_standard("photobook", "square-20", "landscape", "1", None, None, 50)
        self.assertIsNone(sq["standard"]["orientation"])
        px = formats.from_standard("screen", "screen-phone", "landscape", "2-side", None, None, 50)
        self.assertEqual(px["standard"], {"size_id": "screen-phone", "orientation": "landscape", "template": "2-side",
                                          "margin": 0, "gap": 8})
        self.assertNotIn("standard", formats.preset("photobook-a4-4"))
        self.assertNotIn("standard", formats.custom("pockets", 170, 230, 2, 1, 150, 100, 10, 10, 50))

    STANDARD_ERRORS = [
        (lambda s: s.update(size_id="paper-b5"), "standard.size_id"),
        (lambda s: s.update(size_id="screen-fullhd"), "standard.size_id"),   # not a size for a photobook
        (lambda s: s.update(orientation="up"), "standard.orientation"),
        (lambda s: s.update(template="12-grid"), "standard.template"),
        (lambda s: s.update(margin=-1), "standard.margin"),
        (lambda s: s.update(gap="x"), "standard.gap"),
        (lambda s: s.pop("gap"), "standard"),
        (lambda s: s.update(capacity=50), "standard"),                       # unknown key refused
    ]

    def test_bad_standard_record_is_refused(self):
        base = formats.from_standard("photobook", "paper-a4", None, "4-grid", None, None, 50)
        for mutate, field in self.STANDARD_ERRORS:
            with self.subTest(field=field):
                f = copy.deepcopy(base)
                mutate(f["standard"])
                with self.assertRaisesRegex(ValueError, "^" + re.escape(field) + ": "):
                    formats.validate(f)
        with self.assertRaisesRegex(ValueError, "^standard: "):
            formats.validate(dict(base, standard=None))

    def test_one_print_per_photo(self):
        f = formats.from_standard("pockets", "print-10x15", None, "1", None, None, 100)
        self.assertEqual(f["page"], {"w": 100.0, "h": 150.0})
        self.assertEqual(f["slots"], [{"x": 0.0, "y": 0.0, "w": 100.0, "h": 150.0}])
        self.assertEqual(f["sides"], 100)
        f = formats.from_standard("pockets", "print-10x15", "landscape", "1", None, None, 50)
        self.assertEqual(f["slots"], [{"x": 0.0, "y": 0.0, "w": 150.0, "h": 100.0}])

    def test_orientation_turns_the_size(self):
        cases = [("photobook", "paper-a4", None, (210, 297)), ("photobook", "paper-a4", "landscape", (297, 210)),
                 ("photobook", "paper-a4", "portrait", (210, 297)), ("photobook", "square-20", "landscape", (200, 200)),
                 ("screen", "screen-fullhd", "portrait", (1080, 1920)), ("screen", "screen-phone", "", (1080, 1920)),
                 ("screen", "screen-phone", "landscape", (1920, 1080))]
        for kind, size_id, orientation, (w, h) in cases:
            with self.subTest(size=size_id, orientation=orientation):
                f = formats.from_standard(kind, size_id, orientation, "1", 0, 0, 50)
                self.assertEqual((f["page"]["w"], f["page"]["h"]), (w, h))

    def test_grid_cells_are_equal_and_exactly_gap_apart(self):
        for kind, size_id, margin, gap in [("photobook", "paper-a4", 10, 5), ("screen", "screen-fullhd", 0, 12),
                                           ("screen", "screen-frame-7", 16, 7)]:
            with self.subTest(size=size_id):
                f = formats.from_standard(kind, size_id, "landscape", "9-grid", margin, gap, 90)
                s = f["slots"]
                widths, heights = {s_["w"] for s_ in s}, {s_["h"] for s_ in s}
                tol = 1 if kind == "screen" else 0.002  # rounded edges: 1 px, or 0.001 mm on each side
                self.assertLessEqual(max(widths) - min(widths), tol)
                self.assertLessEqual(max(heights) - min(heights), tol)
                self.assertAlmostEqual(s[1]["x"] - (s[0]["x"] + s[0]["w"]), gap, delta=tol)
                self.assertAlmostEqual(s[3]["y"] - (s[0]["y"] + s[0]["h"]), gap, delta=tol)
                self.assertAlmostEqual(s[0]["x"], margin, delta=tol)
                self.assertAlmostEqual(s[8]["x"] + s[8]["w"], f["page"]["w"] - margin, delta=tol)
                self.assertAlmostEqual(s[8]["y"] + s[8]["h"], f["page"]["h"] - margin, delta=tol)

    def test_big_left_and_framed_geometry(self):
        f = formats.from_standard("photobook", "paper-a4", "landscape", "3-big-left", 8, 4, 50)
        big, top, bottom = f["slots"]
        self.assertEqual((big["x"], big["y"], big["h"]), (8.0, 8.0, 194.0))        # 210 - 2 x 8
        self.assertAlmostEqual(top["x"] - (big["x"] + big["w"]), 4, places=3)
        self.assertAlmostEqual(bottom["y"] - (top["y"] + top["h"]), 4, places=3)
        self.assertAlmostEqual(top["h"], bottom["h"], places=3)
        self.assertAlmostEqual(bottom["y"] + bottom["h"], 202.0, places=3)
        framed = formats.from_standard("photobook", "square-20", None, "1-framed", 0, 4, 50)
        self.assertEqual(framed["slots"], [{"x": 20.0, "y": 20.0, "w": 160.0, "h": 160.0}])  # gap unused: no neighbour

    def test_default_spacing_per_kind(self):
        for kind, size_id in [("pockets", "print-13x18"), ("photobook", "paper-a5"), ("screen", "screen-hd")]:
            with self.subTest(kind=kind):
                d = formats.DEFAULT_SPACING[kind]
                self.assertEqual(formats.from_standard(kind, size_id, None, "4-grid", None, None, 100),
                                 formats.from_standard(kind, size_id, None, "4-grid", d["margin"], d["gap"], 100))
        self.assertEqual(formats.from_standard("pockets", "print-10x15", None, "2-stack", None, None, 50)["slots"],
                         [{"x": 0.0, "y": 0.0, "w": 100.0, "h": 75.0}, {"x": 0.0, "y": 75.0, "w": 100.0, "h": 75.0}])

    def test_capacity_sets_even_sides(self):
        for template, cap, sides in [("1", 50, 50), ("1", 51, 52), ("4-grid", 100, 26), ("9-grid", 500, 56),
                                     ("3-row", 7, 4), ("2-side", 1, 2), ("1", 500, 500)]:
            with self.subTest(template=template, capacity=cap):
                f = formats.from_standard("photobook", "square-30", None, template, None, None, cap)
                self.assertEqual(f["sides"], sides)
        self.assertEqual(formats.from_standard("screen", "screen-4k", None, "1", None, None, None)["sides"],
                         formats.DEFAULT_CAPACITY)

    def test_id_depends_on_the_choices_not_the_capacity(self):
        a = formats.from_standard("photobook", "paper-a4", None, "4-grid", 8, 4, 50)
        self.assertEqual(a["id"], formats.from_standard("photobook", "paper-a4", None, "4-grid", 8, 4, 200)["id"])
        self.assertNotEqual(a["id"], formats.from_standard("photobook", "paper-a4", None, "4-grid", 8, 5, 50)["id"])
        self.assertNotEqual(a["id"], formats.from_standard("pockets", "paper-a4", None, "4-grid", 8, 4, 50)["id"])

    def test_names_in_both_languages(self):
        f = formats.from_standard("photobook", "paper-a4", "landscape", "4-grid", None, None, 50)
        self.assertEqual(f["name"]["ro"], "Fotocarte · A4, orizontal — 4 poze (2×2)")
        self.assertEqual(f["name"]["en"], "Photobook · A4, landscape — 4 photos (2×2)")
        s = formats.from_standard("screen", "screen-frame-7", "portrait", "1", None, None, 50)
        self.assertEqual(s["name"]["en"], "Digital album · Digital photo frame 7″ 600×1024 — One photo")

    def test_screen_slots_are_whole_pixels_and_dpi_is_kept_unused(self):
        f = formats.from_standard("screen", "screen-ipad-11", None, "3-big-left", 10, 9, 60, dpi=600, bleed=5)
        self.assertTrue(all(isinstance(s[k], int) for s in f["slots"] for k in "xywh"))
        self.assertEqual((f["dpi"], f["bleed_mm"]), (600, 5.0))

    ERRORS = [
        # (kind, size_id, orientation, template, margin, gap, capacity, extra kwargs) -> field named in the error
        (("poster", "paper-a4", None, "1", None, None, 50, {}), "kind"),
        (("photobook", "paper-b5", None, "1", None, None, 50, {}), "size_id"),
        (("photobook", 42, None, "1", None, None, 50, {}), "size_id"),
        (("photobook", "screen-fullhd", None, "1", None, None, 50, {}), "size_id"),    # a screen is not printed
        (("screen", "paper-a4", None, "1", None, None, 50, {}), "size_id"),            # paper is not a screen
        (("photobook", "paper-a4", "sideways", "1", None, None, 50, {}), "orientation"),
        (("photobook", "paper-a4", None, "12-grid", None, None, 50, {}), "template"),
        (("photobook", "paper-a4", None, None, None, None, 50, {}), "template"),
        (("photobook", "paper-a4", None, "1", -1, None, 50, {}), "margin"),
        (("photobook", "paper-a4", None, "1", "wide", None, 50, {}), "margin"),
        (("photobook", "paper-a4", None, "1", 101, None, 50, {}), "margin"),           # over SPACING_MAX
        (("photobook", "print-9x13", None, "1", 40, None, 50, {}), "margin"),          # 90 - 2 x 40 < 20 mm
        (("photobook", "print-9x13", None, "9-grid", 8, 20, 50, {}), "gap"),           # cells under 20 mm
        (("photobook", "print-9x13", None, "9-grid", 20, 0, 50, {}), "margin"),        # cells under 20 mm, no gap
        (("photobook", "paper-a4", None, "1", None, -2, 50, {}), "gap"),
        (("screen", "screen-fullhd", None, "4-grid", 2.5, None, 50, {}), "margin"),    # whole pixels
        (("screen", "screen-fullhd", None, "4-grid", None, 1025, 50, {}), "gap"),      # over SPACING_MAX_PX
        (("screen", "screen-frame-7", None, "9-grid", 0, 120, 50, {}), "gap"),         # rows of 120 px < 128
        (("photobook", "paper-a4", None, "1", None, None, 0, {}), "capacity"),
        (("photobook", "paper-a4", None, "1", None, None, 2.5, {}), "capacity"),
        (("photobook", "paper-a4", None, "1", None, None, 1001, {}), "capacity"),      # 1002 sides > 500
        (("photobook", "paper-a4", None, "1", None, None, 50, {"allow_two": "yes"}), "allow_two"),
        (("photobook", "paper-a4", None, "1", None, None, 50, {"dpi": 72}), "dpi"),
        (("photobook", "paper-a4", None, "1", None, None, 50, {"bleed": 11}), "bleed_mm"),
    ]

    def test_errors_name_the_field(self):
        for (*args, kwargs), field in self.ERRORS:
            with self.subTest(args=args, kwargs=kwargs):
                with self.assertRaisesRegex(ValueError, "^" + re.escape(field) + ": "):
                    formats.from_standard(*args, **kwargs)


def js_array(src: str, name: str):
    """`const NAME = [ ... ];` from site.js as Python data (plain object literals: bare keys, single quotes)."""
    start = src.index(f"const {name} = [")
    body = src[src.index("[", start):src.index("];", start) + 1]
    body = re.sub(r"(\w+):", r'"\1":', body).replace("'", '"')
    return json.loads(re.sub(r",\s*([\]}])", r"\1", body))


@unittest.skipUnless(SITE_JS.exists(), "site/ is not part of this checkout")
class SiteTest(unittest.TestCase):
    """The site draws a selection of the presets: each one it shows must be the preset's real geometry."""

    def setUp(self):
        self.src = SITE_JS.read_text(encoding="utf-8")

    def test_drawn_formats_are_the_presets(self):
        shown = js_array(self.src, "FORMATS")
        self.assertEqual(shown[0]["id"], "pockets-10x15-2v3h")  # the hero's album
        for f in shown:
            with self.subTest(preset=f["id"]):
                p = formats.preset(f["id"])
                self.assertEqual((f["kind"], f["page"], f["slots"]), (p["kind"], p["page"], p["slots"]))
        for s in js_array(self.src, "SCREENS"):
            with self.subTest(screen=s["id"]):  # drawn either way up
                self.assertEqual(sorted(s["px"].values()), sorted(formats.preset(s["id"])["page"].values()))

    def test_capacities(self):
        caps = re.search(r"const CAPACITIES = (\[[^\]]*\])", self.src).group(1)
        self.assertEqual(json.loads(caps), formats.CAPACITIES)


if __name__ == "__main__":
    unittest.main()
