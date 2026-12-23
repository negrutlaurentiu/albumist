import copy
import random
import unittest
from datetime import datetime, timedelta

from albumist import formats, layout
from albumist.layout import OpError, apply_op

SIZES = {"L": (1500, 1000), "P": (1000, 1500), "S": (1000, 1000)}
SLOT = {"L": (150.0, 100.0), "P": (100.0, 150.0), "S": (100.0, 100.0)}
ORIENT = {"L": "landscape", "P": "portrait", "S": "square"}
T0 = datetime(2024, 1, 1, 9, 0, 0)


def photo(pid, shape="L", taken=None, folder="roll", name=None, dup_of=None):
    w, h = SIZES[shape]
    name = name or f"{pid}.jpg"
    return {"id": pid, "rel": f"{folder}/{name}", "name": name, "folder": folder, "w": w, "h": h,
            "orient": ORIENT[shape], "taken": taken, "date_source": "exif" if taken else None, "size": 1000,
            "mtime": 0.0, "dup_of": dup_of}


def library(shapes: str, start=T0) -> dict:
    """'LLP' -> {p00: landscape at start, p01: landscape +1 min, p02: portrait +2 min}."""
    return {f"p{i:02d}": photo(f"p{i:02d}", s, (start + timedelta(minutes=i)).isoformat(timespec="seconds"))
            for i, s in enumerate(shapes)}


def fmt(shapes: str, sides: int, allow_two=False) -> dict:
    """A format whose side has one slot per letter (L/P/S), laid out in a row."""
    slots, x = [], 0.0
    for s in shapes:
        w, h = SLOT[s]
        slots.append({"x": x, "y": 0.0, "w": w, "h": h})
        x += w
    return {"id": "test", "name": {"ro": "t", "en": "t"}, "kind": "pockets", "page": {"w": x, "h": 150.0},
            "slots": slots, "sides": sides, "first_side": "right", "allow_two": allow_two, "dpi": 300,
            "bleed_mm": 0.0}


def grid(pages) -> list:
    """Pages as nested lists of photo-id lists (None for an empty slot)."""
    return [[c["photos"] if c else None for c in pg["slots"]] for pg in pages]


def state_of(rows, unplaced=(), excluded=()) -> dict:
    """[[["p00"], None], ...] -> a layout state."""
    return {"pages": [{"slots": [{"photos": list(c), "pos": "center", "rot": 0} if c else None for c in row]}
                      for row in rows],
            "unplaced": list(unplaced), "excluded": list(excluded)}


class GeometryTest(unittest.TestCase):
    def test_crop_ratio(self):
        for args, expected in [
            ((1500, 1000, 0, 150, 100), 0.0),
            ((1000, 1500, 0, 150, 100), 1 - (2 / 3) / (3 / 2)),
            ((1000, 1500, 90, 150, 100), 0.0),
            ((1000, 1500, 270, 150, 100), 0.0),
            ((1000, 1500, 180, 150, 100), 1 - (2 / 3) / (3 / 2)),
            ((1000, 1000, 0, 150, 100), 1 - 1 / 1.5),
            ((1600, 1200, 0, 150, 100), 1 - (4 / 3) / 1.5),
            ((0, 1000, 0, 150, 100), 0.0),
            ((1000, 1000, 0, 0, 100), 0.0),
        ]:
            with self.subTest(args=args):
                self.assertAlmostEqual(layout.crop_ratio(*args), expected, places=6)

    def test_cell_boxes(self):
        land, port = {"x": 10, "y": 20, "w": 150, "h": 100}, {"x": 0, "y": 0, "w": 100, "h": 150}
        self.assertEqual(layout.cell_boxes(land, 1), [{"x": 10.0, "y": 20.0, "w": 150.0, "h": 100.0}])
        a, b = layout.cell_boxes(land, 2)
        self.assertEqual((a["w"], b["x"], a["h"]), (74.0, 86.0, 100.0))
        a, b = layout.cell_boxes(port, 2)
        self.assertEqual((a["h"], b["y"], a["w"]), (74.0, 76.0, 100.0))

    def test_effective_dpi(self):
        slot = {"x": 0, "y": 0, "w": 150, "h": 100}
        p = {"w": 1772, "h": 1181}
        self.assertAlmostEqual(layout.effective_dpi(p, 0, slot, 1), 300, delta=0.5)
        # turned portrait-wise, the short side now spans the slot width: far fewer pixels per inch
        self.assertAlmostEqual(layout.effective_dpi(p, 90, slot, 1), 25.4 * 1181 / 150, delta=0.5)
        # two portraits side by side: each box is 74 x 100 mm
        self.assertAlmostEqual(layout.effective_dpi({"w": 1000, "h": 1500}, 0, slot, 2),
                               25.4 * min(1000 / 74, 1500 / 100), delta=0.01)
        self.assertEqual(layout.effective_dpi({"w": 0, "h": 0}, 0, slot, 1), 0.0)

    def test_low_res_print_by_dpi_screen_by_pixel_factor(self):
        printed = {"kind": "photobook", "unit": "mm"}
        screen = formats.preset("screen-fullhd-1")
        mm_slot = {"x": 0, "y": 0, "w": 150, "h": 100}
        px_slot = {"x": 0, "y": 0, "w": 1920, "h": 1080}
        cases = [
            # photo, rot, slot, n in slot, format -> (pixel factor, low res)
            ({"w": 1772, "h": 1181}, 0, mm_slot, 1, printed, (1181 / 100, False)),        # 300 dpi
            ({"w": 800, "h": 533}, 0, mm_slot, 1, printed, (533 / 100, True)),            # 135 dpi
            ({"w": 1920, "h": 1080}, 0, px_slot, 1, screen, (1.0, False)),                # pixel for pixel
            ({"w": 1600, "h": 900}, 0, px_slot, 1, screen, (1600 / 1920, False)),         # 0.83: fine
            ({"w": 1440, "h": 810}, 0, px_slot, 1, screen, (0.75, True)),                 # enlarged 1.33x
            ({"w": 4000, "h": 3000}, 0, px_slot, 1, screen, (4000 / 1920, False)),        # crop keeps 4000 x 2250
            # a 1080x1920 phone photo across a landscape screen: cropped to 1080 x 607, enlarged 1.8x
            ({"w": 1080, "h": 1920}, 0, px_slot, 1, screen, (1080 / 1920, True)),
            ({"w": 1080, "h": 1920}, 0, px_slot, 2, screen, (1080 / 959, False)),         # half the screen each
            ({"w": 1920, "h": 1080}, 90, px_slot, 1, screen, (1080 / 1920, True)),        # turned portrait-wise
            ({"w": 0, "h": 0}, 0, px_slot, 1, screen, (0.0, False)),                      # unknown size: no flag
        ]
        for photo, rot, slot, n, fmt, (factor, low) in cases:
            with self.subTest(photo=photo, rot=rot, n=n, unit=fmt["unit"]):
                self.assertAlmostEqual(layout.pixel_factor(photo, rot, slot, n), factor, places=4)
                self.assertIs(layout.is_low_res(photo, rot, slot, n, fmt), low)


class SortTest(unittest.TestCase):
    def test_dated_then_tiebreaks(self):
        t = "2024-05-01T10:00:00"
        photos = {
            "a": photo("a", taken="2024-05-02T00:00:00"),
            "b": photo("b", taken=t, folder="z", name="IMG_1.jpg"),
            "c": photo("c", taken=t, folder="a", name="IMG_10.jpg"),
            "d": photo("d", taken=t, folder="a", name="IMG_2.jpg"),
            "e": photo("e", taken="2023-01-01T00:00:00"),
        }
        self.assertEqual(layout.sort_ids(photos, photos), ["e", "d", "c", "b", "a"])

    def test_undated_follow_their_folder_neighbour(self):
        photos = {
            "x1": photo("x1", taken="2024-01-05T00:00:00", folder="x", name="1.jpg"),
            "x2": photo("x2", folder="x", name="2.jpg"),
            "x3": photo("x3", folder="x", name="3.jpg"),
            "x0": photo("x0", folder="x", name="0.jpg"),          # nothing dated before it in x: at the end
            "y1": photo("y1", taken="2024-01-01T00:00:00", folder="y", name="1.jpg"),
            "y2": photo("y2", folder="y", name="2.jpg"),
            "z1": photo("z1", folder="z", name="1.jpg"),          # a folder with no date at all: at the end
        }
        self.assertEqual(layout.sort_ids(photos, ["z1", "x3", "x2", "x1", "x0", "y2", "y1"]),
                         ["y1", "y2", "x1", "x2", "x3", "x0", "z1"])

    def test_names_whose_digits_fall_where_the_other_name_ends(self):
        # The library root ("") next to "2024 Vara", "a" next to "a1": the natural-order keys once compared a str with
        # an int there and raised, which failed the whole scan (two copies of a photo share their taken second).
        t = "2024-07-01T10:00:00"
        photos = {
            "r": photo("r", taken=t, folder="", name="IMG_1.jpg"),
            "v": photo("v", taken=t, folder="2024 Vara", name="IMG_1.jpg"),
            "a": photo("a", taken=t, folder="x", name="a.jpg"),
            "a1": photo("a1", taken=t, folder="x", name="a1.jpg"),
            "u0": photo("u0", folder="", name="old.jpg"),           # undated, at the root
            "u1": photo("u1", folder="2019", name="old.jpg"),       # undated, in a folder named by its year
        }
        # u0 follows the dated photo before it in its folder (r); u1's folder has none, so it goes last
        self.assertEqual(layout.sort_ids(photos, photos), ["r", "u0", "v", "a1", "a", "u1"])
        for folder, name in [("", "IMG_1.jpg"), ("2024 Vara", "IMG_1.jpg"), ("a", "1"), ("a1", "")]:
            with self.subTest(folder=folder):  # every pair compares without raising
                sorted([layout._natkey(folder), layout._natkey(name), layout._natkey("")])

    def test_unknown_and_repeated_ids(self):
        photos = library("LL")
        self.assertEqual(layout.sort_ids(photos, ["p01", "nope", "p00", "p01"]), ["p00", "p01"])


class AutoArrangeTest(unittest.TestCase):
    def test_orientation_matching_keeps_date_order_otherwise(self):
        photos = library("LLPLLP")
        pages, unplaced = layout.auto_arrange(photos, fmt("PLL", 2))
        self.assertEqual(grid(pages), [[["p02"], ["p00"], ["p01"]], [["p05"], ["p03"], ["p04"]]])
        self.assertEqual(unplaced, [])

    def test_lookahead_is_four_photos(self):
        photos = library("LLLLP")
        pages, unplaced = layout.auto_arrange(photos, fmt("P", 3))
        # the portrait is the 5th photo: out of reach for the first slot, which takes the next photo (cropped)
        self.assertEqual(grid(pages), [[["p00"]], [["p04"]], [["p01"]]])
        self.assertEqual(unplaced, ["p02", "p03"])

    def test_a_passed_over_photo_is_not_pushed_back_forever(self):
        photos = library("PLLLLL")
        pages, _ = layout.auto_arrange(photos, fmt("L", 6))
        order = [c[0][0] for c in grid(pages)]
        self.assertEqual(order, ["p01", "p02", "p03", "p00", "p04", "p05"])

    def test_two_in_a_slot(self):
        cases = [
            ("PPPP", "L", True, [[["p00", "p01"]], [["p02", "p03"]]]),
            ("LLLL", "P", True, [[["p00", "p01"]], [["p02", "p03"]]]),
            ("PPPP", "L", False, [[["p00"]], [["p01"]]]),
            ("PLLL", "P", True, [[["p00"]], [["p01", "p02"]]]),
            ("PS", "L", True, [[["p01"]], [["p00"]]]),   # a square photo fits any slot
        ]
        for shapes, slot, two, expected in cases:
            with self.subTest(shapes=shapes, slot=slot, allow_two=two):
                pages, _ = layout.auto_arrange(library(shapes), fmt(slot, 2, allow_two=two))
                self.assertEqual(grid(pages), expected)

    def test_overflow_goes_to_unplaced_in_date_order(self):
        pages, unplaced = layout.auto_arrange(library("LLLLLL"), fmt("LL", 2))
        self.assertEqual(sum(1 for row in grid(pages) for c in row if c), 4)
        self.assertEqual(unplaced, ["p04", "p05"])

    def test_empty_library_gives_empty_pages(self):
        pages, unplaced = layout.auto_arrange({}, fmt("LL", 3))
        self.assertEqual(grid(pages), [[None, None]] * 3)
        self.assertEqual(unplaced, [])

    def test_duplicates_left_out_and_ids_respected(self):
        photos = library("LLL")
        photos["p01"]["dup_of"] = "p00"
        pages, unplaced = layout.auto_arrange(photos, fmt("L", 4))
        self.assertEqual([c[0] for c in grid(pages)], [["p00"], ["p02"], None, None])
        pages, _ = layout.auto_arrange(photos, fmt("L", 4), ids=["p02", "p01"])
        self.assertEqual([c[0] for c in grid(pages)], [["p01"], ["p02"], None, None])

    def test_deterministic(self):
        rng = random.Random(3)
        photos = library("".join(rng.choice("LLPS") for _ in range(60)))
        f = formats.preset("pockets-10x15-2v3h", 50)
        first = layout.auto_arrange(photos, f)
        shuffled = dict(sorted(photos.items(), key=lambda kv: rng.random()))
        self.assertEqual(layout.auto_arrange(shuffled, f), first)

    def test_no_photo_moves_more_than_lookahead_minus_one(self):
        for seed in range(20):
            rng = random.Random(seed)
            photos = library("".join(rng.choice("LLPPS") for _ in range(40)))
            f = fmt("".join(rng.choice("LPS") for _ in range(rng.randint(1, 4))), 40)
            pages, _ = layout.auto_arrange(photos, f)
            placed = [c[0] for row in grid(pages) for c in row if c]
            order = layout.sort_ids(photos, photos)
            with self.subTest(seed=seed):
                for k, pid in enumerate(placed):
                    self.assertLessEqual(abs(order.index(pid) - k), layout.LOOKAHEAD - 1)


class OpsTest(unittest.TestCase):
    def setUp(self):
        self.photos = library("LLLLLLLLLLPP")
        self.f = fmt("LL", 4, allow_two=True)

    def run_op(self, op, st, args, f=None):
        f = f or self.f
        before = copy.deepcopy(st), copy.deepcopy(f)
        out = apply_op(op, st, f, self.photos, args)
        self.assertEqual((st, f), before, "apply_op must not mutate its inputs")
        return out

    def assertOpError(self, key, op, st, args, f=None):
        with self.assertRaises(OpError) as cm:
            apply_op(op, st, f or self.f, self.photos, args)
        self.assertEqual(cm.exception.key, key)

    # --- swap
    def test_swap(self):
        st = state_of([[["p00"], ["p01"]], [["p02"], None], [None, None], [None, None]])
        out, f = self.run_op("swap", st, {"a": {"page": 0, "slot": 0}, "b": {"page": 1, "slot": 1}})
        self.assertEqual(grid(out["pages"])[:2], [[None, ["p01"]], [["p02"], ["p00"]]])
        self.assertEqual(f["sides"], 4)
        self.assertOpError("bad_args", "swap", st, {"a": {"page": 0, "slot": 0}})
        self.assertOpError("bad_args", "swap", st, {"a": {"page": "0", "slot": 0}, "b": {"page": 0, "slot": 1}})
        self.assertOpError("bad_index", "swap", st, {"a": {"page": 9, "slot": 0}, "b": {"page": 0, "slot": 1}})
        self.assertOpError("bad_index", "swap", st, {"a": {"page": 0, "slot": 2}, "b": {"page": 0, "slot": 1}})

    # --- place
    def test_place_into_empty_slot(self):
        st = state_of([[["p00"], None], [["p02"], ["p03"]], [None, None], [None, None]], unplaced=["p01"])
        out, _ = self.run_op("place", st, {"photos": ["p01"], "at": {"page": 0, "slot": 1}})
        self.assertEqual(grid(out["pages"])[:2], [[["p00"], ["p01"]], [["p02"], ["p03"]]])
        self.assertEqual(out["unplaced"], [])

    def test_place_inserts_and_reflows_only_to_the_first_page_with_room(self):
        st = state_of([[["p00"], ["p02"]], [["p03"], ["p04"]], [["p05"], None], [["p07"], ["p08"]]],
                      unplaced=["p01", "p06"])
        out, _ = self.run_op("place", st, {"photos": ["p01"], "at": {"page": 0, "slot": 1}})
        self.assertEqual(grid(out["pages"]), [[["p00"], ["p01"]], [["p02"], ["p03"]], [["p04"], ["p05"]],
                                              [["p07"], ["p08"]]])
        self.assertEqual(out["unplaced"], ["p06"])

    def test_place_never_touches_earlier_slots_and_keeps_cell_edits(self):
        st = state_of([[["p00"], ["p01"]], [["p02"], ["p03"]], [None, None], [None, None]], unplaced=["p09"])
        st["pages"][1]["slots"][0]["rot"] = 180
        out, _ = self.run_op("place", st, {"photos": ["p09"], "at": {"page": 1, "slot": 0}})
        self.assertEqual(out["pages"][0], st["pages"][0])
        self.assertEqual(grid(out["pages"])[1:3], [[["p09"], ["p02"]], [["p03"], None]])
        self.assertEqual(out["pages"][1]["slots"][1]["rot"], 180)

    def test_place_several_pairs_new_portraits_and_overflows_at_the_end(self):
        st = state_of([[["p00"], ["p01"]], [["p02"], ["p03"]], [["p04"], ["p05"]], [["p06"], ["p07"]]],
                      unplaced=["p10", "p11"])
        out, _ = self.run_op("place", st, {"photos": ["p11", "p10"], "at": {"page": 3, "slot": 0}})
        # two new portraits share one landscape slot; the last photo falls off the album end
        self.assertEqual(grid(out["pages"])[3], [["p10", "p11"], ["p06"]])
        self.assertEqual(out["unplaced"], ["p07"])

    def test_placed_photo_is_not_pushed_out_by_shifted_content(self):
        st = state_of([[["p00"], ["p01"]], [["p02"], ["p03"]], [["p04"], ["p05"]], [["p06"], None]],
                      unplaced=["p10"])
        out, _ = self.run_op("place", st, {"photos": ["p10"], "at": {"page": 1, "slot": 1}})
        self.assertEqual(grid(out["pages"])[1:], [[["p02"], ["p10"]], [["p03"], ["p04"]], [["p05"], ["p06"]]])
        self.assertEqual(out["unplaced"], [])

    def test_place_errors(self):
        st = state_of([[["p00"], None], [None, None], [None, None], [None, None]], unplaced=["p01"])
        self.assertOpError("not_unplaced", "place", st, {"photos": ["p00"], "at": {"page": 0, "slot": 1}})
        self.assertOpError("unknown_photo", "place", st, {"photos": ["zz"], "at": {"page": 0, "slot": 1}})
        self.assertOpError("bad_args", "place", st, {"photos": [], "at": {"page": 0, "slot": 1}})
        self.assertOpError("bad_args", "place", st, {"photos": "p01", "at": {"page": 0, "slot": 1}})
        self.assertOpError("bad_index", "place", st, {"photos": ["p01"], "at": {"page": 4, "slot": 0}})

    # --- place_by_date
    def test_place_by_date(self):
        st = state_of([[["p00"], ["p02"]], [["p04"], None], [None, None], [None, None]],
                      unplaced=["p01", "p03", "p05"])
        out, _ = self.run_op("place_by_date", st, {"photos": ["p05", "p01"]})
        # p01 goes before p02 (shifting it), p05 after the last placed photo
        self.assertEqual(grid(out["pages"])[:3], [[["p00"], ["p01"]], [["p02"], ["p04"]], [["p05"], None]])
        self.assertEqual(out["unplaced"], ["p03"])

    def test_place_by_date_fills_the_hole_it_left(self):
        st = state_of([[["p00"], None], [["p02"], ["p03"]], [None, None], [None, None]], unplaced=["p01"])
        out, _ = self.run_op("place_by_date", st, {"photos": ["p01"]})
        self.assertEqual(grid(out["pages"])[:2], [[["p00"], ["p01"]], [["p02"], ["p03"]]])

    def test_place_by_date_when_the_album_is_full(self):
        st = state_of([[["p00"], ["p01"]], [["p02"], ["p03"]], [["p04"], ["p05"]], [["p06"], ["p07"]]],
                      unplaced=["p08"])
        out, _ = self.run_op("place_by_date", st, {"photos": ["p08"]})
        self.assertEqual(out, st)
        self.assertOpError("not_unplaced", "place_by_date", st, {"photos": ["p00"]})

    # --- unplace
    def test_unplace(self):
        st = state_of([[["p03"], ["p10", "p11"]], [["p01"], None], [None, None], [None, None]], unplaced=["p02"])
        out, _ = self.run_op("unplace", st, {"cells": [{"page": 0, "slot": 0}, {"page": 0, "slot": 1, "index": 0},
                                                         {"page": 1, "slot": 0}]})
        self.assertEqual(grid(out["pages"])[:2], [[None, ["p11"]], [None, None]])
        self.assertEqual(out["unplaced"], ["p01", "p02", "p03", "p10"])  # date order, no pull-back
        self.assertOpError("slot_empty", "unplace", st, {"cells": [{"page": 1, "slot": 1}]})
        self.assertOpError("bad_index", "unplace", st, {"cells": [{"page": 0, "slot": 0, "index": 1}]})
        self.assertOpError("bad_args", "unplace", st, {"cells": []})
        self.assertOpError("bad_args", "unplace", st, {"cells": ["x"]})

    # --- exclude / include
    def test_exclude_and_include(self):
        st = state_of([[["p00"], ["p10", "p11"]], [None, None], [None, None], [None, None]], unplaced=["p01"])
        out, _ = self.run_op("exclude", st, {"photos": ["p11", "p01", "p00"]})
        self.assertEqual(grid(out["pages"])[0], [None, ["p10"]])
        self.assertEqual(out["unplaced"], [])
        self.assertEqual(out["excluded"], ["p00", "p01", "p11"])
        back, _ = self.run_op("include", out, {"photos": ["p11", "p00"]})
        self.assertEqual(back["unplaced"], ["p00", "p11"])
        self.assertEqual(back["excluded"], ["p01"])
        self.assertOpError("not_excluded", "include", out, {"photos": ["p10"]})
        self.assertOpError("unknown_photo", "exclude", st, {"photos": ["nope"]})

    # --- compact
    def test_compact(self):
        st = state_of([[None, ["p01"]], [None, None], [["p02"], None], [None, ["p03"]]])
        st["pages"][3]["slots"][1]["pos"] = "end"
        out, _ = self.run_op("compact", st, {})
        self.assertEqual(grid(out["pages"]), [[["p01"], ["p02"]], [["p03"], None], [None, None], [None, None]])
        self.assertEqual(out["pages"][1]["slots"][0]["pos"], "end")

    def test_compact_is_orientation_aware(self):
        st = state_of([[None, None, None], [["p10"], ["p00"], ["p01"]]])
        out, _ = self.run_op("compact", st, {}, f=fmt("LLP", 2))
        self.assertEqual(grid(out["pages"])[0], [["p00"], ["p01"], ["p10"]])

    # --- set_cell
    def test_set_cell_pos_and_rot(self):
        st = state_of([[["p00"], None], [None, None], [None, None], [None, None]])
        out, _ = self.run_op("set_cell", st, {"at": {"page": 0, "slot": 0}, "pos": "start", "rot": 90})
        self.assertEqual(out["pages"][0]["slots"][0], {"photos": ["p00"], "pos": "start", "rot": 90})
        for bad in ({"pos": "left"}, {"rot": 45}, {"rot": True}, {"split": "yes"}):
            with self.subTest(bad=bad):
                self.assertOpError("bad_args", "set_cell", st, dict(bad, at={"page": 0, "slot": 0}))
        self.assertOpError("slot_empty", "set_cell", st, {"at": {"page": 0, "slot": 1}, "rot": 90})

    def test_set_cell_split(self):
        st = state_of([[["p00"], None], [["p01", "p02"], ["p03"]], [None, None], [None, None]])
        out, _ = self.run_op("set_cell", st, {"at": {"page": 0, "slot": 0}, "split": True})
        self.assertEqual(grid(out["pages"])[:2], [[["p00", "p01"], None], [["p02"], ["p03"]]])
        out2, _ = self.run_op("set_cell", out, {"at": {"page": 0, "slot": 0}, "split": False})
        self.assertEqual(grid(out2["pages"])[0], [["p00"], None])
        self.assertEqual(out2["unplaced"], ["p01"])
        self.assertOpError("nothing_to_split", "set_cell", st, {"at": {"page": 1, "slot": 1}, "split": True})
        self.assertOpError("two_not_allowed", "set_cell", st, {"at": {"page": 0, "slot": 0}, "split": True},
                           f=dict(self.f, allow_two=False))

    # --- sides
    def test_insert_side(self):
        st = state_of([[["p00"], None], [["p01"], None], [None, None], [None, None]])
        out, f = self.run_op("insert_side", st, {"after": 0})
        self.assertEqual(f["sides"], 5)
        self.assertEqual(grid(out["pages"])[:3], [[["p00"], None], [None, None], [["p01"], None]])
        out, f = self.run_op("insert_side", st, {"after": -1})
        self.assertEqual(grid(out["pages"])[0], [None, None])
        self.assertOpError("bad_index", "insert_side", st, {"after": 4})
        self.assertOpError("bad_args", "insert_side", st, {})
        big = fmt("LL", formats.MAX_SIDES)
        self.assertOpError("too_many_sides", "insert_side", state_of([[None, None]] * formats.MAX_SIDES),
                           {"after": 0}, f=big)

    def test_remove_side(self):
        st = state_of([[["p00"], None], [None, None], [["p01"], None], [None, None]])
        out, f = self.run_op("remove_side", st, {"index": 1})
        self.assertEqual(f["sides"], 3)
        self.assertEqual(grid(out["pages"]), [[["p00"], None], [["p01"], None], [None, None]])
        self.assertOpError("side_not_empty", "remove_side", st, {"index": 2})
        self.assertOpError("bad_index", "remove_side", st, {"index": -1})
        self.assertOpError("last_side", "remove_side", state_of([[None, None]]), {"index": 0}, f=fmt("LL", 1))

    # --- dispatch and state checks
    def test_dispatch_errors(self):
        st = state_of([[None, None]] * 4)
        self.assertOpError("unknown_op", "explode", st, {})
        self.assertOpError("bad_args", "compact", st, ["x"])
        self.assertOpError("bad_state", "compact", state_of([[None, None]] * 3), {})
        self.assertOpError("bad_state", "compact", state_of([[None]] * 4), {})
        self.assertOpError("bad_state", "compact", {"pages": "x"}, {})


class MoveByDateTest(unittest.TestCase):
    """layout.move_by_date: placed photos whose date was corrected move to their new place (SPEC §12.8)."""

    def setUp(self):
        self.fmt = fmt("LL", 4)
        self.photos = library("LLLLLLLL")
        self.state = state_of([[["p00"], ["p01"]], [["p02"], ["p03"]], [["p04"], ["p05"]], [None, None]])

    def redate(self, pid, minutes):
        photos = dict(self.photos)
        photos[pid] = dict(photos[pid], taken=(T0 + timedelta(minutes=minutes)).isoformat(timespec="seconds"))
        return photos

    def test_later_date_leaves_a_hole_and_untouched_pages_stay(self):
        before = copy.deepcopy(self.state)
        out = layout.move_by_date(self.state, self.fmt, self.redate("p01", 10), ["p01"])
        self.assertEqual(self.state, before)  # never mutated
        self.assertEqual(grid(out["pages"]), [[["p00"], None], [["p02"], ["p03"]], [["p04"], ["p05"]],
                                              [["p01"], None]])
        self.assertEqual(out["pages"][1:3], before["pages"][1:3])

    def test_earlier_date_reflows_only_from_its_new_place(self):
        out = layout.move_by_date(self.state, self.fmt, self.redate("p05", -10), ["p05"])
        self.assertEqual(grid(out["pages"]), [[["p05"], ["p00"]], [["p01"], ["p02"]], [["p03"], ["p04"]],
                                              [None, None]])

    def test_several_photos_land_in_date_order(self):
        photos = self.redate("p00", 20)
        photos["p02"] = dict(photos["p02"], taken=(T0 + timedelta(minutes=21)).isoformat(timespec="seconds"))
        out = layout.move_by_date(self.state, self.fmt, photos, ["p02", "p00"])
        self.assertEqual(grid(out["pages"]), [[None, ["p01"]], [None, ["p03"]], [["p04"], ["p05"]],
                                              [["p00"], ["p02"]]])

    def test_two_photo_cell_keeps_its_partner(self):
        f2 = fmt("LL", 4, allow_two=True)
        st = state_of([[["p00", "p01"], ["p02"]], [["p03"], None], [None, None], [None, None]])
        out = layout.move_by_date(st, f2, self.redate("p00", 10), ["p00"])
        self.assertEqual(grid(out["pages"])[:2], [[["p01"], ["p02"]], [["p03"], ["p00"]]])

    def test_overflow_goes_to_unplaced(self):
        st = state_of([[["p00"], ["p01"]], [["p02"], ["p03"]], [["p04"], ["p05"]], [["p06"], ["p07"]]],
                      unplaced=["p08"])
        photos = dict(self.photos, p08=photo("p08", "L", (T0 + timedelta(minutes=8)).isoformat()))
        photos["p00"] = dict(photos["p00"], taken=(T0 + timedelta(minutes=30)).isoformat(timespec="seconds"))
        out = layout.move_by_date(st, self.fmt, photos, ["p00"])
        self.assertEqual(grid(out["pages"])[0], [None, ["p01"]])
        self.assertEqual(out["unplaced"], ["p08", "p00"])

    def test_ids_not_placed_are_ignored(self):
        st = state_of([[["p00"], ["p01"]], [None, None], [None, None], [None, None]], unplaced=["p02"])
        out = layout.move_by_date(st, self.fmt, self.redate("p02", -10), ["p02", "zz"])
        self.assertEqual(out, st)


class InvariantTest(unittest.TestCase):
    """Whatever the user does, every non-excluded, non-duplicate photo is in the album or unplaced exactly once."""

    OPS = ["swap", "place", "place_by_date", "unplace", "exclude", "include", "compact", "set_cell",
           "insert_side", "remove_side"]

    def random_args(self, rng, op, st, f, photos):
        n_pages, n_slots = len(st["pages"]), len(f["slots"])
        loc = lambda: {"page": rng.randrange(-1, n_pages + 1), "slot": rng.randrange(0, n_slots + 1)}  # noqa: E731
        filled = [{"page": p, "slot": s} for p, pg in enumerate(st["pages"]) for s, c in enumerate(pg["slots"]) if c]
        pick = lambda pool: rng.sample(pool, k=min(len(pool), rng.randint(1, 3))) if pool else ["nope"]  # noqa: E731
        if op == "swap":
            return {"a": loc(), "b": loc()}
        if op == "place":
            return {"photos": pick(st["unplaced"]), "at": loc()}
        if op == "place_by_date":
            return {"photos": pick(st["unplaced"])}
        if op == "unplace":
            cells = rng.sample(filled, k=min(len(filled), rng.randint(1, 3))) if filled else [loc()]
            return {"cells": [dict(c, index=rng.choice([None, 0, 1])) for c in cells]}
        if op == "exclude":
            return {"photos": pick([i for i in photos if not photos[i]["dup_of"]])}
        if op == "include":
            return {"photos": pick(st["excluded"])}
        if op == "set_cell":
            at = rng.choice(filled) if filled and rng.random() < 0.9 else loc()
            return {"at": at, "pos": rng.choice([None, "start", "end"]), "rot": rng.choice([None, 0, 90]),
                    "split": rng.choice([None, True, False])}
        if op == "insert_side":
            return {"after": rng.randrange(-2, n_pages + 1)}
        if op == "remove_side":
            return {"index": rng.randrange(-1, n_pages + 1)}
        return {}

    def check(self, st, f, photos, members):
        on_pages = [pid for pg in st["pages"] for c in pg["slots"] if c for pid in c["photos"]]
        everywhere = on_pages + st["unplaced"]
        self.assertEqual(len(everywhere), len(set(everywhere)), "a photo appears twice")
        self.assertEqual(set(everywhere) | set(st["excluded"]) >= members, True, "a photo was lost")
        self.assertFalse(set(st["excluded"]) & set(everywhere), "an excluded photo is still in use")
        self.assertEqual(len(st["pages"]), f["sides"])
        for pg in st["pages"]:
            self.assertEqual(len(pg["slots"]), len(f["slots"]))
            for c in pg["slots"]:
                if c:
                    self.assertIn(len(c["photos"]), (1, 2))

    def test_random_sequences(self):
        for seed in range(6):
            rng = random.Random(seed)
            photos = library("".join(rng.choice("LLPS") for _ in range(36)))
            for dup in rng.sample(sorted(photos), 3):
                photos[dup]["dup_of"] = "p00" if dup != "p00" else None
            members = {i for i, p in photos.items() if not p["dup_of"]}
            f = fmt(rng.choice(["PLL", "LL", "P", "SLP"]), rng.randint(3, 10), allow_two=rng.random() < 0.7)
            pages, unplaced = layout.auto_arrange(photos, f)
            st = {"pages": pages, "unplaced": unplaced, "excluded": []}
            self.check(st, f, photos, members)
            applied = 0
            for _ in range(250):
                op = rng.choice(self.OPS)
                args = self.random_args(rng, op, st, f, photos)
                try:
                    st, f = apply_op(op, st, f, photos, args)
                    applied += 1
                except OpError:
                    continue
                with self.subTest(seed=seed, op=op):
                    self.check(st, f, photos, members)
            self.assertGreater(applied, 100)


class StatsTest(unittest.TestCase):
    def test_counts(self):
        photos = library("LLPL")
        photos["p03"]["w"], photos["p03"]["h"] = 400, 300   # low resolution
        f = fmt("LL", 3, allow_two=True)
        st = state_of([[["p00"], ["p02"]], [["p01", "p03"], None], [None, None]], unplaced=["x"], excluded=["y"])
        s = layout.stats(st, photos, f)
        self.assertEqual(s, {"slots": 6, "filled": 3, "photos_placed": 4, "unplaced": 1, "excluded": 1,
                             # p02 portrait in a landscape slot; p01 and p03 landscape in a 74x100 half-slot
                             "cropped_heavy": 3, "low_res": 1, "sides_used": 2})

    def test_bleed_is_measured_like_the_export(self):
        # The export stretches the photo over the bleed too (render.py), so its effective dpi and crop are taken on
        # that area: a full-bleed 300x200 photobook page with 5 mm bleed is 310x210 mm in the file.
        f = formats.preset("photobook-30x20-1", 50)
        self.assertEqual(layout.printed_box(f, f["slots"][0]), {"x": -5.0, "y": -5.0, "w": 310.0, "h": 210.0})
        inner = formats.custom("photobook", 200, 200, 2, 2, 90, 90, 7, 6, 10, bleed=3)  # only outer edges grow
        self.assertEqual(layout.printed_box(inner, inner["slots"][0])["w"], 90)
        pocket = dict(formats.preset("pockets-10x15-1v", 50), bleed_mm=2.0)
        self.assertEqual(layout.printed_box(pocket, pocket["slots"][0])["w"], 104.0)
        self.assertEqual(layout.printed_box(formats.preset("screen-fullhd-1"), {"x": 0, "y": 0, "w": 9, "h": 9})["w"], 9)
        photos = library("L")
        photos["p00"]["w"], photos["p00"]["h"] = 1800, 1200  # 152 dpi over the 300 mm page, 147 over the 310 mm file
        st = state_of([[["p00"]]] + [[None]] * (f["sides"] - 1))
        self.assertEqual(layout.stats(st, photos, f)["low_res"], 1)
        self.assertEqual(layout.stats(st, photos, dict(f, bleed_mm=0))["low_res"], 0)

    def test_screen_album_low_res_by_pixels(self):
        photos = library("LLP")
        photos["p00"]["w"], photos["p00"]["h"] = 1920, 1080  # fills the screen pixel for pixel
        photos["p01"]["w"], photos["p01"]["h"] = 1280, 720   # 2/3 of the screen's pixels: low
        photos["p02"]["w"], photos["p02"]["h"] = 3000, 4000  # portrait on a landscape screen: cropped, enough pixels
        f = formats.preset("screen-fullhd-1", 50)
        pages, unplaced = layout.auto_arrange(photos, f)
        self.assertEqual(unplaced, [])
        st = {"pages": pages, "unplaced": [], "excluded": []}
        s = layout.stats(st, photos, f)
        self.assertEqual((s["photos_placed"], s["low_res"], s["cropped_heavy"]), (3, 1, 1))
        # the same 1280x720 photo printed 150x100 mm has 183 dpi: fine on paper, judged by dpi there
        self.assertEqual(layout.stats(state_of([[["p01"]]]), photos, fmt("L", 1))["low_res"], 0)

    def test_rotation_fixes_the_crop(self):
        photos = library("P")
        f = fmt("L", 1)
        st = state_of([[["p00"]]])
        self.assertEqual(layout.stats(st, photos, f)["cropped_heavy"], 1)
        st["pages"][0]["slots"][0]["rot"] = 90
        self.assertEqual(layout.stats(st, photos, f)["cropped_heavy"], 0)


class PrintsModeTest(unittest.TestCase):
    """Single prints (formats "slot_orient": "follow_photo"): each print takes its photo's orientation."""

    # photo (w, h, rot) -> (cropped_heavy, low_res) in a fixed portrait 10x15 slot vs a print that follows the photo
    CASES = [
        ((3000, 2000, 0), (1, 0), (0, 0)),      # 3:2 landscape: 56 % cut standing, nothing cut lying
        ((2000, 3000, 0), (0, 0), (0, 0)),      # 2:3 portrait: fits either way
        ((4000, 3000, 0), (1, 0), (0, 0)),      # 4:3 phone photo: lying, only the aspect difference (11 %) is cut
        ((3000, 2000, 90), (0, 0), (0, 0)),     # turned by the user: it stands, so the print stands too
        ((1200, 800, 0), (1, 1), (0, 0)),       # 135 dpi standing (800 px over 150 mm), 203 dpi lying
        ((2000, 2000, 0), (1, 0), (1, 0)),      # square: keeps the slot, 33 % cut either way
    ]

    def test_stats_measure_each_photo_against_its_turned_print(self):
        follow = formats.preset("prints-10x15", 2)
        fixed = {k: v for k, v in follow.items() if k != "slot_orient"}
        for (w, h, rot), on_fixed, on_follow in self.CASES:
            photos = {"a": dict(photo("a", "L"), w=w, h=h)}
            st = state_of([[["a"]], [None]])
            st["pages"][0]["slots"][0]["rot"] = rot
            for f, expected in ((fixed, on_fixed), (follow, on_follow)):
                with self.subTest(w=w, h=h, rot=rot, follow=formats.follows_photo(f)):
                    s = layout.stats(st, photos, f)
                    self.assertEqual((s["cropped_heavy"], s["low_res"]), expected)

    def test_every_photo_fits_so_date_order_is_kept_exactly(self):
        photos = library("LLLLPLPPS")
        f = formats.preset("prints-10x15", 10)
        pages, unplaced = layout.auto_arrange(photos, f)
        self.assertEqual([c[0] for c in grid(pages) if c[0]], [[pid] for pid in sorted(photos)])
        self.assertEqual(unplaced, [])
        # the same photos as fixed portrait prints: the lookahead pulls the portraits forward
        fixed = {k: v for k, v in f.items() if k != "slot_orient"}
        pages, _ = layout.auto_arrange(photos, fixed)
        self.assertNotEqual([c[0][0] for c in grid(pages) if c[0]][:5], sorted(photos)[:5])

    def test_reflows_keep_the_order_too(self):
        photos = library("LPLLLLP")
        f = formats.preset("prints-10x15", 8)
        st = state_of([[["p00"]], [None], [["p01"]], [["p02"]], [["p03"]], [None], [["p04"]], [None]],
                      unplaced=["p05", "p06"])
        st, f2 = apply_op("compact", st, f, photos, {})
        self.assertEqual([c[0] for c in grid(st["pages"])], [["p00"], ["p01"], ["p02"], ["p03"], ["p04"], None, None,
                                                            None])
        st, _ = apply_op("place", st, f2, photos, {"photos": ["p06", "p05"], "at": {"page": 1, "slot": 0}})
        self.assertEqual([c[0] for c in grid(st["pages"])][:7], [["p00"], ["p05"], ["p06"], ["p01"], ["p02"], ["p03"],
                                                                 ["p04"]])
        out = layout.refit(st, f, photos, old_fmt={**f, "slot_orient": "fixed"})
        self.assertEqual(grid(out["pages"]), grid(st["pages"]))


class RefitTest(unittest.TestCase):
    def test_refit_keeps_order_splits_pairs_and_overflows(self):
        photos = library("LLLLPP")
        st = state_of([[["p00"], ["p04", "p05"]], [["p01"], ["p02"]]], unplaced=["p03"])
        st["pages"][0]["slots"][0]["rot"] = 180
        out = layout.refit(st, fmt("L", 4), photos)
        # album order kept, re-flowed orientation-aware: the split portraits wait for landscape photos to go first
        self.assertEqual(grid(out["pages"]), [[["p00"]], [["p01"]], [["p02"]], [["p04"]]])
        self.assertEqual(out["pages"][0]["slots"][0]["rot"], 180)
        self.assertEqual(out["unplaced"], ["p03", "p05"])

    def test_refit_with_the_same_slots_keeps_every_page_in_place(self):
        # a landscape photo the user left in a portrait slot, a gap, and an edit: a capacity change only adds or
        # cuts pages at the end; it never re-flows (the orientation lookahead would move p00 back)
        photos = library("LPPPP")
        rows = [[["p00"], ["p01"]], [None, ["p02"]], [["p03"], ["p04"]]]
        st = state_of(rows)
        st["pages"][1]["slots"][1]["pos"] = "end"
        cases = [  # (sides, expected pages, expected unplaced)
            (5, rows + [[None, None], [None, None]], []),
            (3, rows, []),
            (2, rows[:2], ["p03", "p04"]),
        ]
        for sides, expected, unplaced in cases:
            with self.subTest(sides=sides):
                out = layout.refit(st, fmt("PP", sides), photos, fmt("PP", 3))
                self.assertEqual(grid(out["pages"]), expected)
                self.assertEqual(out["pages"][1]["slots"][1]["pos"], "end")
                self.assertEqual(out["unplaced"], unplaced)
                self.assertEqual(grid(st["pages"]), rows)  # input untouched

    def test_refit_into_other_slots_with_the_same_count_reflows(self):
        # same number of slots but other shapes: not a capacity change, so the orientation-aware re-flow applies
        photos = library("LLPP")
        st = state_of([[["p00"], ["p01"]], [["p02"], ["p03"]]])
        out = layout.refit(st, fmt("PL", 2), photos, fmt("LL", 2))
        self.assertEqual(grid(out["pages"]), [[["p02"], ["p00"]], [["p03"], ["p01"]]])

    def test_refit_with_the_same_slots_splits_pairs_when_two_are_no_longer_allowed(self):
        photos = library("LLPP")
        st = state_of([[["p00", "p01"], ["p02"]], [["p03"], None]])
        out = layout.refit(st, fmt("PP", 2, allow_two=False), photos, fmt("PP", 2, allow_two=True))
        self.assertTrue(all(len(c["photos"]) == 1 for pg in out["pages"] for c in pg["slots"] if c))
        placed = [i for pg in out["pages"] for c in pg["slots"] if c for i in c["photos"]]
        self.assertEqual(sorted(placed + out["unplaced"]), ["p00", "p01", "p02", "p03"])

    def test_refit_into_a_bigger_format_keeps_pairs(self):
        photos = library("LLPP")
        st = state_of([[["p00"], ["p02", "p03"]], [["p01"], None]])
        out = layout.refit(st, fmt("LLL", 2, allow_two=True), photos)
        self.assertEqual(grid(out["pages"]), [[["p00"], ["p02", "p03"], ["p01"]], [None, None, None]])
        self.assertEqual(out["unplaced"], [])


if __name__ == "__main__":
    unittest.main()
