"""Tests for albumist.video (SPEC §11.3). Synthetic photos drawn in memory; test videos are tiny (320×180, 2 fps)
and live in a throwaway temp folder."""

import copy
import hashlib
import json
import math
import os
import pathlib
import shutil
import struct
import tempfile
import threading
import unittest

from PIL import Image, ImageDraw

from albumist import video

RED, BLUE, GREY, BLACK = (255, 0, 0), (0, 0, 255), (128, 128, 128), (0, 0, 0)


def pid(n) -> str:
    return "p" + hashlib.sha1(str(n).encode()).hexdigest()[:11]


def photo(n, w=4000, h=3000, taken="2024-07-14T10:22:31", source="exif", folder="", lib=""):
    return {"id": pid(n), "w": w, "h": h, "taken": taken, "date_source": source, "folder": folder, "lib": lib,
            "name": f"IMG_{n}.jpg", "rel": f"{folder}/IMG_{n}.jpg".lstrip("/")}


# taken, date_source, date_prec, lang, the caption's date. Shared with the preview parity test (web/slideshow.js).
DATE_CASES = [
    ("2010-07-14T00:03:12", "user_shift", "day", "ro", "14 iulie 2010"),
    ("2010-07-15T12:00:01", "user_folder", "month", "ro", "iulie 2010"),
    ("2010-07-15T12:00:01", "user_folder", "month", "en", "July 2010"),
    ("2010-07-01T12:00:00", "user_folder", "year", "en", "2010"),
    ("2010-07-01T12:00:03", "user_folder", "year", "ro", "2010"),
    ("2012-08-03T12:00:04", "user", "day", "en", "3 August 2012"),
    ("2012-08-15T12:00:00", "user", "month", "ro", "august 2012"),
    ("2019-07-15T12:00:00", "folder", None, "ro", "iulie 2019"),     # an index from v0.3: the placeholder rule
    ("2019-07-01T12:00:00", "folder", None, "en", "2019"),
    ("2019-07-15T12:00:00", "folder", "day", "ro", "15 iulie 2019"),  # v0.4: the photo's own precision wins
    ("2018-12-28T12:00:00", "folder", "month", "en", "December 2018"),
    ("2019-07-15T12:00:00", "exif", "bogus", "ro", "15 iulie 2019"),
    ("2019-07-15T12:00:00", "file", None, "xx", "15 iulie 2019"),
    ("2024-07-14", "exif", None, "en", "14 July 2024"),
    ("2024-02-30T10:00:00", "exif", "day", "ro", None),
    ("not a date", "exif", "day", "ro", None),
    (None, None, None, "ro", None),
]


def project_with(pages, name="Vara 2024", libraries=None):
    return {"name": name, "pages": pages,
            "libraries": libraries if libraries is not None else [{"key": "", "path": "/albums/Poze Familie"}]}


def cell(*ids):
    return {"photos": list(ids), "pos": "center", "rot": 0}


def solid_loader(colors: dict, photos: dict, calls=None, fail=()):
    """Loader returning a plain image of the photo's colour, at the photo's aspect, long side <= max_side."""
    def load(photo_id, max_side):
        if calls is not None:
            calls.append((photo_id, max_side))
        if photo_id in fail:
            raise OSError("unreadable")
        p = photos[photo_id]
        scale = min(1.0, max_side / max(p["w"], p["h"]))
        return Image.new("RGB", (max(1, round(p["w"] * scale)), max(1, round(p["h"] * scale))), colors[photo_id])
    return load


def close(px, color, tol=30):
    return all(abs(a - b) <= tol for a, b in zip(px, color))


def tiny(tl, w=320, h=180, fps=2):
    """The same timeline drawn small: rectangles are in photo pixels, so only the frame size changes."""
    tl = copy.deepcopy(tl)
    tl["width"], tl["height"], tl["fps"] = w, h, fps
    return tl


def top_level_atoms(path):
    out = []
    with open(path, "rb") as fh:
        while True:
            head = fh.read(8)
            if len(head) < 8:
                return out
            size, kind = struct.unpack(">I4s", head)
            if size == 1:
                size = struct.unpack(">Q", fh.read(8))[0]
                fh.seek(size - 16, 1)
            else:
                fh.seek(size - 8, 1)
            out.append(kind.decode("latin-1"))


# ---------------------------------------------------------------- settings

class SettingsTest(unittest.TestCase):
    def test_none_gives_the_spec_defaults(self):
        s = video.validate_settings(None)
        self.assertEqual(s, {"order": "album", "seconds": 4.0, "transition": "crossfade",
                             "transition_seconds": 0.8, "motion": "kenburns", "fit": "fill", "resolution": "1080p",
                             "fps": 30, "captions": "none", "title": {"show": True, "text": "", "seconds": 3.0},
                             "skip": [], "durations": {}})
        s["title"]["text"] = "changed"
        s["skip"].append(pid(1))
        self.assertEqual(video.validate_settings({})["title"]["text"], "")  # defaults are not shared
        self.assertEqual(video.validate_settings({})["skip"], [])

    def test_partial_settings_are_merged_and_normalised(self):
        s = video.validate_settings({"seconds": 5, "fps": 25.0, "title": {"text": "  Vara\n‮2024\t "},
                                     "skip": [pid(1), pid(2), pid(1)], "durations": {pid(3): 7}})
        self.assertEqual(s["seconds"], 5.0)
        self.assertEqual(s["fps"], 25)
        self.assertEqual(s["title"], {"show": True, "text": "Vara 2024", "seconds": 3.0})
        self.assertEqual(s["skip"], [pid(1), pid(2)])
        self.assertEqual(s["durations"], {pid(3): 7.0})
        self.assertEqual(s["transition"], "crossfade")

    def test_bad_values_name_their_field(self):
        cases = [
            ("not an object", "settings"),
            ({"colour": "red"}, "colour"),
            ({"order": "random"}, "order"),
            ({"seconds": 0.5}, "seconds"),
            ({"seconds": 31}, "seconds"),
            ({"seconds": True}, "seconds"),
            ({"seconds": "4"}, "seconds"),
            ({"seconds": float("nan")}, "seconds"),
            ({"transition": "wipe"}, "transition"),
            ({"transition_seconds": -0.1}, "transition_seconds"),
            ({"transition_seconds": 3.5}, "transition_seconds"),
            ({"seconds": 2, "transition_seconds": 2}, "transition_seconds"),
            ({"motion": "shake"}, "motion"),
            ({"fit": "stretch"}, "fit"),
            ({"resolution": "8k"}, "resolution"),
            ({"fps": 29}, "fps"),
            ({"fps": True}, "fps"),
            ({"captions": "all"}, "captions"),
            ({"title": "yes"}, "title"),
            ({"title": {"font": "Arial"}}, "title.font"),
            ({"title": {"show": "yes"}}, "title.show"),
            ({"title": {"text": 5}}, "title.text"),
            ({"title": {"text": "x" * 121}}, "title.text"),
            ({"title": {"seconds": 0}}, "title.seconds"),
            ({"title": {"seconds": 11}}, "title.seconds"),
            ({"skip": pid(1)}, "skip"),
            ({"skip": ["../etc/passwd"]}, "skip"),
            ({"durations": []}, "durations"),
            ({"durations": {"pXYZ": 3}}, "durations"),
            ({"durations": {pid(1): 0}}, f"durations.{pid(1)}"),
            ({"durations": {pid(1): "3"}}, f"durations.{pid(1)}"),
        ]
        for settings, field in cases:
            with self.subTest(settings=settings):
                with self.assertRaises(ValueError) as ctx:
                    video.validate_settings(settings)
                self.assertTrue(str(ctx.exception).startswith(field + ":"), str(ctx.exception))

    def test_every_listed_choice_is_accepted(self):
        for key, options in (("order", video.ORDERS), ("transition", video.TRANSITIONS), ("motion", video.MOTIONS),
                             ("fit", video.FITS), ("resolution", tuple(video.RESOLUTIONS)),
                             ("captions", video.CAPTIONS), ("fps", video.FPS_CHOICES)):
            for value in options:
                self.assertEqual(video.validate_settings({key: value})[key], value)

    def test_resolution_keys_sizes_and_picker_order(self):
        # Saved projects hold these keys: the v0.2.0 ones keep their sizes (and stay valid), new ones only add.
        saved = {"1080p": (1920, 1080), "720p": (1280, 720), "4k": (3840, 2160), "vertical": (1080, 1920),
                 "square": (1080, 1080), "tablet": (2048, 1536)}
        added = {"frame-1280x800": (1280, 800), "frame-1024x600": (1024, 600), "tablet-1920x1200": (1920, 1200),
                 "portrait-1080x1350": (1080, 1350)}
        self.assertEqual(video.RESOLUTIONS, {**saved, **added})
        self.assertEqual(list(video.RESOLUTIONS), ["1080p", "frame-1280x800", "frame-1024x600", "tablet-1920x1200",
                                                   "tablet", "vertical", "portrait-1080x1350", "square", "720p",
                                                   "4k"])
        old = {**video.DEFAULTS, "resolution": "tablet", "fps": 25}  # as v0.2.0 saved it
        self.assertEqual(video.validate_settings(old)["resolution"], "tablet")

    def test_resolution_for_a_screen_album(self):
        def screen(w, h, unit="px"):
            return {"kind": "screen", "unit": unit, "page": {"w": w, "h": h}}
        cases = [
            # the album page's exact pixels
            (screen(1280, 800), "frame-1280x800"),
            (screen(1024, 600), "frame-1024x600"),
            (screen(1920, 1200), "tablet-1920x1200"),
            (screen(1080, 1350), "portrait-1080x1350"),
            (screen(1920, 1080), "1080p"),
            (screen(3840, 2160), "4k"),
            (screen(1280, 720), "720p"),
            (screen(1080, 1920), "vertical"),
            (screen(1080, 1080), "square"),
            (screen(1280.0, 800.0), "frame-1280x800"),
            # else the closest shape on the same side of square, then the closest pixel count
            (screen(2752, 2064), "tablet"),               # iPad Pro 13": 4:3
            (screen(2360, 1640), "tablet"),               # iPad 10.9": nearer 4:3 than 16:10
            (screen(2560, 1600), "tablet-1920x1200"),     # 16:10, nearer 1920x1200 than 1280x800 in pixels
            (screen(800, 1280), "vertical"),              # a portrait frame stays portrait
            (screen(2064, 2752), "portrait-1080x1350"),
            (screen(2000, 2000), "square"),
            (screen(4000, 1000), "1080p"),                # 16:9 in shape; 1080p is nearest in pixels
            # a print album, or no usable page: no preference
            (screen(1280, 800, unit="mm"), None),
            ({"unit": "px", "page": {"w": 0, "h": 800}}, None),
            ({"unit": "px", "page": {"w": True, "h": 800}}, None),
            ({"unit": "px", "page": {"w": "1280", "h": 800}}, None),
            ({"unit": "px", "page": {"w": float("inf"), "h": 800}}, None),
            ({"unit": "px"}, None),
            (None, None),
        ]
        for fmt, expected in cases:
            with self.subTest(fmt=fmt):
                self.assertEqual(video.resolution_for(fmt), expected)

    def test_album_defaults_follow_a_screen_format(self):
        frame = {"format": {"kind": "screen", "unit": "px", "page": {"w": 1280, "h": 800}}}
        self.assertEqual(video.default_settings(frame), {**video.validate_settings({}), "resolution": "frame-1280x800"})
        print_album = {"format": {"kind": "photobook", "unit": "mm", "page": {"w": 210.0, "h": 297.0}}}
        for project in (print_album, {}, None):
            with self.subTest(project=project):
                self.assertEqual(video.default_settings(project), video.validate_settings({}))
        p = {**project_with([{"slots": [cell(pid(1))]}]), **frame}
        photos = {pid(1): photo(1)}
        self.assertEqual(video.timeline(p, photos, None)["width"], 1280)  # no settings: the album's defaults
        self.assertEqual(video.timeline(p, photos, {})["width"], 1920)    # given settings are taken as they are


# ---------------------------------------------------------------- timeline

class TimelineTest(unittest.TestCase):
    def setUp(self):
        self.photos = {
            pid(1): photo(1, taken="2024-07-20T10:00:00"),
            pid(2): photo(2, 3000, 4000, taken="2024-07-18T10:00:00"),
            pid(3): photo(3, taken="2024-07-25T10:00:00"),
            pid(4): photo(4, taken="2024-06-01T10:00:00"),
            pid(5): photo(5, taken="2024-05-01T10:00:00"),  # unplaced: never in the video
        }
        self.project = project_with([
            {"slots": [cell(pid(1), pid(2)), None, cell(pid(3))]},
            {"slots": [cell(pid(4)), cell("p" + "f" * 11), None]},  # an id the index no longer knows
        ])

    def tl(self, **settings):
        settings.setdefault("title", {"show": False})
        return video.timeline(self.project, self.photos, settings, lang="ro")

    def test_album_order_reads_sides_then_slots_then_both_photos_of_a_slot(self):
        self.assertEqual([c["photo"] for c in self.tl()["clips"]], [pid(1), pid(2), pid(3), pid(4)])

    def test_date_order_and_skip(self):
        self.assertEqual([c["photo"] for c in self.tl(order="date")["clips"]], [pid(4), pid(2), pid(1), pid(3)])
        self.assertEqual([c["photo"] for c in self.tl(skip=[pid(2), pid(4)])["clips"]], [pid(1), pid(3)])

    def test_crossfade_timing_with_title(self):
        tl = self.tl(title={"show": True, "seconds": 3})
        self.assertEqual((tl["title"]["start"], tl["title"]["end"]), (0.0, 3.0))
        self.assertEqual([(c["start"], c["end"]) for c in tl["clips"]],
                         [(2.2, 6.2), (5.4, 9.4), (8.6, 12.6), (11.8, 15.8)])
        self.assertEqual(tl["duration"], 15.8)
        self.assertEqual(tl["transitions"][0], {"at": 2.2, "seconds": 0.8, "type": "crossfade", "out": -1, "in": 0})
        self.assertEqual(tl["transitions"][-1], {"at": 11.8, "seconds": 0.8, "type": "crossfade", "out": 2, "in": 3})
        self.assertEqual(len(tl["transitions"]), 4)
        self.assertEqual(video.frame_count(tl), round(15.8 * 30))

    def test_cuts_have_no_transitions_and_no_overlap(self):
        tl = self.tl(transition="none", seconds=2.5)
        self.assertEqual(tl["transitions"], [])
        self.assertEqual([(c["start"], c["end"]) for c in tl["clips"]], [(0.0, 2.5), (2.5, 5.0), (5.0, 7.5), (7.5, 10.0)])

    def test_per_photo_durations_and_a_transition_never_longer_than_half_a_clip(self):
        tl = self.tl(transition="slide", transition_seconds=0.8, durations={pid(2): 1.0, pid(3): 9})
        clips = tl["clips"]
        self.assertEqual([round(c["end"] - c["start"], 3) for c in clips], [4.0, 1.0, 9.0, 4.0])
        self.assertEqual([t["seconds"] for t in tl["transitions"]], [0.5, 0.5, 0.8])
        for tr, (a, b) in zip(tl["transitions"], zip(clips, clips[1:])):
            self.assertEqual(tr["at"], b["start"])
            self.assertAlmostEqual(a["end"] - b["start"], tr["seconds"])
        self.assertEqual(tl["duration"], clips[-1]["end"])

    def test_empty_album_gives_an_empty_timeline(self):
        tl = video.timeline(project_with([{"slots": [None]}]), self.photos, None)
        self.assertEqual((tl["clips"], tl["transitions"], tl["title"], tl["duration"]), ([], [], None, 0.0))
        self.assertEqual(video.frame_count(tl), 0)

    def test_resolution_fps_and_fit_are_carried(self):
        tl = self.tl(resolution="vertical", fps=25, fit="fit_blur")
        self.assertEqual((tl["width"], tl["height"], tl["fps"], tl["fit"]), (1080, 1920, 25, "fit_blur"))
        for name, (w, h) in video.RESOLUTIONS.items():
            self.assertEqual((w % 2, h % 2), (0, 0), name)

    def test_ken_burns_rectangles(self):
        tl = self.tl()
        for c in tl["clips"]:
            fx, fy, fw, fh = c["from"]
            tx, ty, tw, th = c["to"]
            self.assertAlmostEqual(fw / fh, 16 / 9, places=2)                  # a cover crop of the frame
            self.assertAlmostEqual(fx * 2 + fw, c["w"], places=1)               # centred
            self.assertAlmostEqual(fy * 2 + fh, c["h"], places=1)
            self.assertAlmostEqual(fw / tw, video.KEN_BURNS_ZOOM, places=3)     # zoom 1.0 -> 1.12
            self.assertAlmostEqual(fh / th, video.KEN_BURNS_ZOOM, places=3)
            self.assertTrue(fx - 0.01 <= tx and tx + tw <= fx + fw + 0.01 and fy - 0.01 <= ty and ty + th <= fy + fh + 0.01)
        self.assertEqual(json.dumps(tl), json.dumps(self.tl()))  # deterministic and JSON-ready
        ends = {tuple(video.ken_burns(pid(n), 4000, 3000, 1920, 1080, "fill", "kenburns")[1][:2]) for n in range(40)}
        self.assertEqual(len(ends), len(video.KEN_BURNS_ANCHORS))  # the pan direction depends on the photo id

    def test_cell_rotation_turns_the_clip_before_cropping(self):
        # pid(1) 4000x3000 and pid(2) 3000x4000 share a cell (rot given per photo), pid(3) is turned upside down,
        # pid(4) keeps its rot 0; a rot the export would round (100) or reject ("x") is read the same way.
        self.project["pages"][0]["slots"][0]["rot"] = [90, 270]
        self.project["pages"][0]["slots"][2]["rot"] = 180
        self.project["pages"][1]["slots"][0]["rot"] = "x"
        tl = video.timeline(self.project, self.photos, {"title": {"show": True}, "motion": "none"}, lang="ro")
        clips = {c["photo"]: c for c in tl["clips"]}
        cases = [(pid(1), 90, 3000, 4000), (pid(2), 270, 4000, 3000), (pid(3), 180, 4000, 3000), (pid(4), 0, 4000, 3000)]
        for photo_id, rot, w, h in cases:
            with self.subTest(rot=rot):
                c = clips[photo_id]
                self.assertEqual((c["rot"], c["w"], c["h"]), (rot, w, h))
                self.assertEqual(c["from"], video.ken_burns(photo_id, w, h, 1920, 1080, "fill", "none")[0])
        self.assertEqual(clips[pid(1)]["from"], [0.0, 1156.25, 3000.0, 1687.5])  # a 16:9 cover crop of the turned photo
        self.assertEqual(tl["title"]["rot"], 90)  # the title card's blurred photo is turned too
        self.assertEqual([video._norm_rot(v) for v in (100, -90, 450, None, True, float("nan"))], [90, 270, 90, 0, 0, 0])

    def test_still_photos_and_fit_modes(self):
        for c in self.tl(motion="none")["clips"]:
            self.assertEqual(c["from"], c["to"])
        for fit in ("fit_blur", "fit_black"):
            for c in self.tl(fit=fit, motion="none")["clips"]:
                self.assertEqual(c["from"], [0.0, 0.0, c["w"], c["h"]])

    def test_title_text_and_date_range(self):
        tl = video.timeline(self.project, self.photos, {"title": {"show": True}}, lang="ro")
        self.assertEqual(tl["title"]["text"], "Vara 2024")
        self.assertEqual(tl["title"]["subtitle"], "iunie – iulie 2024")
        self.assertEqual(tl["title"]["photo"], pid(1))
        tl = video.timeline(self.project, self.photos, {"title": {"text": "Marea"}}, lang="en")
        self.assertEqual((tl["title"]["text"], tl["title"]["subtitle"]), ("Marea", "June – July 2024"))

    def test_date_ranges(self):
        from datetime import datetime as dt
        cases = [
            (dt(2024, 7, 14), dt(2024, 7, 14, 18), "ro", "14 iulie 2024"),
            (dt(2024, 7, 1), dt(2024, 7, 30), "ro", "iulie 2024"),
            (dt(2024, 1, 1), dt(2024, 9, 3), "en", "January – September 2024"),
            (dt(2023, 12, 24), dt(2024, 3, 1), "ro", "decembrie 2023 – martie 2024"),
            (dt(2023, 12, 24), dt(2024, 3, 1), "xx", "decembrie 2023 – martie 2024"),  # unknown language -> ro
        ]
        for first, last, lang, expected in cases:
            self.assertEqual(video.format_range(first, last, lang), expected)

    def test_captions(self):
        libs = {"": "Poze Familie", "f1234567": "Telefon"}
        cases = [
            ("2024-07-14T10:22:31", "exif", "", "", "ro", "date", "14 iulie 2024"),
            ("2024-07-14T10:22:31", "exif", "", "", "en", "date", "14 July 2024"),
            ("2019-07-15T12:00:00", "folder", "2019 - 07", "", "ro", "date", "iulie 2019"),
            ("2019-07-01T12:00:00", "folder", "2019", "", "en", "date", "2019"),
            ("2019-07-15T09:30:00", "file", "", "", "en", "date", "15 July 2019"),
            ("2024-07-14T10:22:31", "exif", "2024 Vacanta/Mare", "", "ro", "date_folder", "14 iulie 2024 · Mare"),
            ("2024-07-14T10:22:31", "exif", "", "", "ro", "date_folder", "14 iulie 2024 · Poze Familie"),
            ("2024-07-14T10:22:31", "exif", "", "f1234567", "ro", "date_folder", "14 iulie 2024 · Telefon"),
            (None, None, "Munte", "", "ro", "date_folder", "Munte"),
            (None, None, "Munte", "", "ro", "date", None),
            ("2024-07-14T10:22:31", "exif", "", "", "ro", "none", None),
        ]
        for taken, source, folder, lib, lang, mode, expected in cases:
            with self.subTest(taken=taken, folder=folder, mode=mode):
                p = photo(1, taken=taken, source=source, folder=folder, lib=lib)
                self.assertEqual(video.caption_for(p, mode, lang, libs), expected)

    def test_format_date_with_precision(self):
        for taken, source, prec, lang, expected in DATE_CASES:
            with self.subTest(taken=taken, source=source, prec=prec, lang=lang):
                self.assertEqual(video.format_date(taken, source, lang, prec), expected)
        self.assertEqual(video.format_date("2019-07-15T12:00:00", "folder", "ro"), "iulie 2019")  # prec optional

    def test_captions_of_corrected_dates(self):
        for taken, source, prec, lang, expected in DATE_CASES[:7]:
            with self.subTest(source=source, prec=prec):
                p = dict(photo(1, taken=taken, source=source, folder="2010 Munte"), date_prec=prec)
                self.assertEqual(video.caption_for(p, "date_folder", lang, {}), f"{expected} · 2010 Munte")

    def test_v01_library_and_project_language(self):
        project = {"name": "A", "library": "/x/Vechi/", "lang_names": "en",
                   "pages": [{"slots": [cell(pid(1))]}]}
        tl = video.timeline(project, {pid(1): photo(1)}, {"captions": "date_folder"})
        self.assertEqual(tl["clips"][0]["caption"], "14 July 2024 · Vechi")

    def test_photos_without_a_size_are_left_out(self):
        photos = {pid(1): photo(1), pid(2): {**photo(2), "w": 0}, pid(3): {**photo(3), "h": None}}
        tl = video.timeline(project_with([{"slots": [cell(pid(1)), cell(pid(2)), cell(pid(3))]}]), photos, None)
        self.assertEqual([c["photo"] for c in tl["clips"]], [pid(1)])

    def test_ease_in_out_sine(self):
        self.assertEqual(video.ease(0), 0)
        self.assertAlmostEqual(video.ease(0.5), 0.5)
        self.assertAlmostEqual(video.ease(1), 1)
        self.assertAlmostEqual(video.ease(0.25), (1 - math.cos(math.pi / 4)) / 2)


# ---------------------------------------------------------------- frames

class FrameTest(unittest.TestCase):
    def setUp(self):
        self.photos = {pid(1): photo(1, 1600, 900), pid(2): photo(2, 1600, 900), pid(3): photo(3, 600, 1200)}
        self.colors = {pid(1): RED, pid(2): BLUE, pid(3): RED}
        self.loader = solid_loader(self.colors, self.photos)

    def make(self, ids, **settings):
        settings.setdefault("title", {"show": False})
        settings.setdefault("motion", "none")
        settings.setdefault("seconds", 2)
        settings.setdefault("transition_seconds", 1)
        project = project_with([{"slots": [cell(i)]} for i in ids])
        return tiny(video.timeline(project, self.photos, settings))

    def at(self, tl, t, xy=(160, 90)):
        return video.render_frame(tl, t, self.loader).getpixel(xy)

    def test_frame_size_and_clip_colour(self):
        tl = self.make([pid(1), pid(2)])
        im = video.render_frame(tl, 0.2, self.loader)
        self.assertEqual((im.size, im.mode), ((320, 180), "RGB"))
        self.assertTrue(close(im.getpixel((160, 90)), RED))
        self.assertTrue(close(self.at(tl, tl["duration"] - 0.01), BLUE))
        self.assertTrue(close(self.at(tl, tl["duration"] + 5), BLUE))  # past the end: the last frame

    def test_transitions(self):
        purple = (128, 0, 128)
        cases = [
            ("crossfade", 0.5, (160, 90), purple),
            ("crossfade", 0.0, (160, 90), RED),
            ("fade_black", 0.25, (160, 90), (128, 0, 0)),
            ("fade_black", 0.5, (160, 90), BLACK),
            ("fade_black", 0.75, (160, 90), (0, 0, 128)),
            ("slide", 0.5, (80, 90), RED),     # e(0.5) = 0.5: A fills the left half...
            ("slide", 0.5, (240, 90), BLUE),   # ...B the right half
            ("slide", 0.25, (300, 90), BLUE),  # e(0.25) = 0.146: B shows its first 47 px at the right edge
            ("slide", 0.25, (260, 90), RED),
            ("zoom", 0.5, (160, 90), purple),
            ("none", 0.5, (160, 90), BLUE),
        ]
        for kind, q, xy, expected in cases:
            with self.subTest(kind=kind, q=q, xy=xy):
                tl = self.make([pid(1), pid(2)], transition=kind)
                if kind == "none":
                    self.assertEqual(tl["transitions"], [])
                    t = tl["clips"][1]["start"] + 0.5
                else:
                    tr = tl["transitions"][0]
                    t = tr["at"] + q * tr["seconds"]
                self.assertTrue(close(self.at(tl, t, xy), expected), (kind, q, self.at(tl, t, xy)))

    def test_zoom_transition_scales_the_incoming_photo(self):
        tl = self.make([pid(1), pid(2)], transition="zoom")
        two_tone = Image.new("RGB", (1600, 900), BLUE)
        two_tone.paste((255, 255, 255), (0, 0, 800, 900))
        loader = solid_loader(self.colors, self.photos)
        def load(p, side):
            return two_tone.resize((side, round(side * 900 / 1600))) if p == pid(2) else loader(p, side)
        tr = tl["transitions"][0]
        start = video.render_frame(tl, tr["at"] + 0.001, load)
        # Just begun: B (scaled 1.08 about the centre, nearly transparent) barely shows over red.
        self.assertTrue(close(start.getpixel((10, 90)), RED, tol=10))
        late = video.render_frame(tl, tr["at"] + 0.9 * tr["seconds"], load)
        self.assertGreater(late.getpixel((150, 90))[1], 150)  # B's white left half, still past the centre line

    def test_fit_modes_for_a_portrait_photo(self):
        black = self.make([pid(3)], fit="fit_black")
        self.assertTrue(close(self.at(black, 0.5, (10, 90)), BLACK, tol=2))
        self.assertTrue(close(self.at(black, 0.5), RED))
        blur = self.make([pid(3)], fit="fit_blur")
        side = self.at(blur, 0.5, (10, 90))
        self.assertTrue(close(side, (140, 0, 0), tol=25), side)  # the photo, blurred and darkened (x 0.55)
        self.assertTrue(close(self.at(blur, 0.5), RED))
        fill = self.make([pid(3)], fit="fill")
        self.assertTrue(close(self.at(fill, 0.5, (10, 90)), RED))

    def test_rotated_photo_is_turned_before_it_is_fitted(self):
        # A landscape photo, red on its left half and blue on its right. Turned clockwise it stands upright with the
        # red half on top; turned counter-clockwise (270) the blue half is on top. fit_black shows the whole of it.
        halves = Image.new("RGB", (1600, 900), RED)
        ImageDraw.Draw(halves).rectangle([800, 0, 1599, 899], fill=BLUE)
        def load(p, side):
            return halves.resize((side, round(side * 900 / 1600)))
        for rot, top, bottom in ((90, RED, BLUE), (270, BLUE, RED), (0, None, None)):
            with self.subTest(rot=rot):
                project = project_with([{"slots": [dict(cell(pid(1)), rot=rot)]}])
                tl = tiny(video.timeline(project, self.photos, {"title": {"show": False}, "motion": "none",
                                                                "fit": "fit_black"}))
                im = video.render_frame(tl, 0.5, load)
                if rot:
                    self.assertTrue(close(im.getpixel((160, 30)), top), im.getpixel((160, 30)))
                    self.assertTrue(close(im.getpixel((160, 150)), bottom), im.getpixel((160, 150)))
                    self.assertTrue(close(im.getpixel((40, 90)), BLACK, tol=2))  # upright: black bars at the sides
                else:
                    self.assertTrue(close(im.getpixel((40, 90)), RED) and close(im.getpixel((280, 90)), BLUE))

    def test_ken_burns_moves_inside_the_clip(self):
        stripes = Image.new("RGB", (1600, 900), BLUE)
        draw = ImageDraw.Draw(stripes)
        for x in range(0, 1600, 40):
            draw.rectangle([x, 0, x + 19, 900], fill=(255, 255, 255))
        def load(p, side):
            return stripes.resize((side, round(side * 900 / 1600)))
        tl = self.make([pid(1)], motion="kenburns", seconds=4)
        first, last = video.render_frame(tl, 0, load), video.render_frame(tl, 3.99, load)
        self.assertNotEqual(first.tobytes(), last.tobytes())
        self.assertEqual(video.render_frame(tl, 1.5, load).tobytes(), video.render_frame(tl, 1.5, load).tobytes())

    def test_captions_are_drawn_bottom_left(self):
        photos = {pid(1): photo(1, 1600, 900)}
        loader = solid_loader({pid(1): GREY}, photos)
        project = project_with([{"slots": [cell(pid(1))]}])
        frames = {}
        for mode in ("none", "date"):
            tl = tiny(video.timeline(project, photos, {"captions": mode, "title": {"show": False},
                                                       "motion": "none"}), 640, 360)
            frames[mode] = video.render_frame(tl, 1.0, loader)
        plain, captioned = frames["none"], frames["date"]
        region = (0, 360 - 60, 320, 360)
        self.assertEqual(plain.crop(region).getextrema(), ((128, 128),) * 3)
        (lo, hi) = captioned.crop(region).getextrema()[0]
        # White text at 92 % over grey (~245; its own shadow underneath takes a little off), and its soft shadow.
        self.assertTrue(235 <= hi <= round(128 + (255 - 128) * video.CAPTION_OPACITY), hi)
        self.assertLess(lo, 100)
        self.assertEqual(captioned.crop((320, 0, 640, 360)).tobytes(), plain.crop((320, 0, 640, 360)).tobytes())

    def test_title_card(self):
        tl = self.make([pid(1), pid(2)], title={"show": True, "text": "Vara în munți"})
        im = video.render_frame(tl, 0.1, self.loader)
        band = im.crop((40, 60, 280, 120))
        self.assertGreater(band.getextrema()[1][1], 200)  # white lettering over a dark, red-tinted background
        self.assertLess(im.getpixel((5, 5))[0], 120)

    def test_unloadable_photo_becomes_a_placeholder(self):
        loader = solid_loader(self.colors, self.photos, fail={pid(1)})
        tl = self.make([pid(1), pid(2)])
        with self.assertLogs("albumist.video", "WARNING"):
            im = video.render_frame(tl, 0.2, loader)
        self.assertTrue(close(im.getpixel((160, 90)), video.PLACEHOLDER_RGB, tol=2))

    def test_smaller_render_and_reduced_source(self):
        calls = []
        photos = {pid(1): photo(1, 4000, 3000)}
        loader = solid_loader({pid(1): RED}, photos, calls)
        tl = video.timeline(project_with([{"slots": [cell(pid(1))]}]), photos, {"title": {"show": False}})
        im = video.render_frame(tl, 1.0, loader, width=480)
        self.assertEqual(im.size, (480, 270))
        # 480 px wide at zoom 1.12 needs ~1/7 of the 4000 px original: the loader is asked for that, not more.
        self.assertEqual(len(calls), 1)
        self.assertLess(calls[0][1], 700)
        self.assertGreaterEqual(calls[0][1], math.ceil(480 * video.KEN_BURNS_ZOOM))

    def test_cached_loader(self):
        calls = []
        load = video.cached_loader(solid_loader(self.colors, self.photos, calls), maxsize=2)
        for key in ((pid(1), 100), (pid(1), 100), (pid(2), 100), (pid(3), 100), (pid(1), 100)):
            load(*key)
        self.assertEqual(calls, [(pid(1), 100), (pid(2), 100), (pid(3), 100), (pid(1), 100)])


# ---------------------------------------------------------------- MP4

class Mp4Test(unittest.TestCase):
    def setUp(self):
        import av  # noqa: F401  (the tests need PyAV; fail loudly if the venv lacks it)
        self.dir = tempfile.mkdtemp(prefix="albumist-video-test-")
        self.photos = {pid(n): photo(n, 1600, 1000 + 100 * n, taken=f"2024-07-1{n}T10:00:00") for n in range(1, 4)}
        self.colors = {pid(1): RED, pid(2): BLUE, pid(3): GREY}
        project = project_with([{"slots": [cell(pid(1), pid(2)), cell(pid(3))]}])
        self.tl = tiny(video.timeline(project, self.photos, {"seconds": 2, "transition_seconds": 0.5,
                                                             "captions": "date", "title": {"seconds": 1}}))

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def dest(self, name="Album.mp4"):
        return os.path.join(self.dir, name)

    def assert_no_temp_files(self):
        self.assertEqual([n for n in os.listdir(self.dir) if ".tmp-" in n], [])

    def test_encodes_a_playable_mp4(self):
        import av
        seen = []
        result = video.render_mp4(self.tl, solid_loader(self.colors, self.photos), self.dest(),
                                  progress=lambda done, total: seen.append((done, total)))
        frames = video.frame_count(self.tl)
        self.assertEqual(frames, round(self.tl["duration"] * 2))
        self.assertEqual(result["file"], self.dest())
        self.assertEqual((result["frames"], result["seconds"], result["missing"]), (frames, frames / 2, []))
        self.assertEqual(result["size"], os.path.getsize(self.dest()))
        # The first encoder of the platform's list that opens (h264_videotoolbox on a Mac with a GPU; a CI VM
        # without one falls through to libx264).
        self.assertEqual(result["encoder"], video.pick_encoder(320, 180, 2))
        self.assertIn(result["encoder"], video.encoder_candidates())
        self.assertEqual(seen[-1], (frames, frames))
        self.assertEqual([d for d, _ in seen], list(range(1, frames + 1)))
        self.assert_no_temp_files()

        with av.open(self.dest()) as container:
            self.assertEqual(len(container.streams.audio), 0)
            stream = container.streams.video[0]
            cc = stream.codec_context
            self.assertIn(cc.name, ("h264", "mpeg4"))
            self.assertEqual((cc.width, cc.height, cc.pix_fmt), (320, 180, "yuv420p"))
            self.assertEqual(stream.average_rate, 2)
            decoded = list(container.decode(stream))
            self.assertEqual(len(decoded), frames)
            self.assertEqual([f.pts for f in decoded], sorted(f.pts for f in decoded))
            self.assertAlmostEqual(float(decoded[-1].pts * stream.time_base), (frames - 1) / 2, places=3)
            self.assertAlmostEqual(container.duration / 1_000_000, frames / 2, places=1)
            middle = decoded[round(self.tl["clips"][0]["start"] * 2) + 1].to_image()
            self.assertTrue(close(middle.getpixel((160, 70)), RED, tol=40), middle.getpixel((160, 70)))
        atoms = top_level_atoms(self.dest())
        self.assertLess(atoms.index("moov"), atoms.index("mdat"))  # +faststart

    def test_libx264_and_fallback_order(self):
        import av
        try:
            av.codec.Codec("libx264", "w")
        except Exception:
            self.skipTest("this PyAV build has no libx264")
        loader = solid_loader(self.colors, self.photos)
        result = video.render_mp4(self.tl, loader, self.dest("x264.mp4"), encoders=["no_such_encoder", "libx264"])
        self.assertEqual(result["encoder"], "libx264")
        result = video.render_mp4(self.tl, loader, self.dest("mpeg4.mp4"), encoders=["mpeg4"])
        self.assertEqual(result["encoder"], "mpeg4")
        for name in ("x264.mp4", "mpeg4.mp4"):
            with av.open(self.dest(name)) as container:
                self.assertEqual(sum(1 for _ in container.decode(video=0)), video.frame_count(self.tl))

    def test_no_usable_encoder(self):
        with self.assertRaises(video.VideoError) as ctx:
            video.render_mp4(self.tl, solid_loader(self.colors, self.photos), self.dest(), encoders=["no_such"])
        self.assertEqual(ctx.exception.key, "no_encoder")
        self.assertEqual(os.listdir(self.dir), [])

    def test_cancel_removes_the_temp_file(self):
        cancel = threading.Event()

        def progress(done, total):
            if done == 2:
                cancel.set()
        with self.assertRaises(video.Cancelled) as ctx:
            video.render_mp4(self.tl, solid_loader(self.colors, self.photos), self.dest(), progress=progress,
                             cancel=cancel)
        self.assertEqual(ctx.exception.key, "cancelled")
        self.assertIsInstance(ctx.exception, video.VideoError)
        self.assertEqual(os.listdir(self.dir), [])

    def test_existing_file_is_replaced_only_when_finished(self):
        with open(self.dest(), "wb") as fh:
            fh.write(b"old")
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(video.Cancelled):
            video.render_mp4(self.tl, solid_loader(self.colors, self.photos), self.dest(), cancel=cancel)
        with open(self.dest(), "rb") as fh:
            self.assertEqual(fh.read(), b"old")
        video.render_mp4(self.tl, solid_loader(self.colors, self.photos), self.dest())
        self.assertGreater(os.path.getsize(self.dest()), 3)
        self.assert_no_temp_files()

    def test_missing_photo_is_reported_not_fatal(self):
        with self.assertLogs("albumist.video", "WARNING"):
            result = video.render_mp4(self.tl, solid_loader(self.colors, self.photos, fail={pid(2)}), self.dest())
        self.assertEqual(result["missing"], [pid(2)])
        self.assertTrue(os.path.isfile(self.dest()))

    def test_refusals(self):
        loader = solid_loader(self.colors, self.photos)
        empty = {**self.tl, "clips": [], "transitions": [], "title": None, "duration": 0.0}
        with self.assertRaises(video.VideoError) as ctx:
            video.render_mp4(empty, loader, self.dest())
        self.assertEqual(ctx.exception.key, "no_photos")
        with self.assertRaises(ValueError):
            video.render_mp4(self.tl, loader, self.dest("Album.mov"))
        with self.assertRaises(video.VideoError) as ctx:
            video.render_mp4(self.tl, loader, os.path.join(self.dir, "missing-folder", "Album.mp4"))
        self.assertEqual(ctx.exception.key, "write_failed")
        self.assertEqual(os.listdir(self.dir), [])

    def test_new_screen_sizes_encode_at_their_size_with_the_preview_letterbox(self):
        """Each added size renders an MP4 of exactly its pixels, and a whole photo (fit_black) sits where the JS
        preview draws it: scaled by min(W / w, H / h) and centred (slideshow.js drawClip)."""
        import av
        landscape = {pid(1): photo(1, 1600, 1200)}  # 4:3: bars beside it on 16:10 and 128:75, above it on 4:5
        project = project_with([{"slots": [cell(pid(1))]}])
        for key in ("frame-1280x800", "frame-1024x600", "tablet-1920x1200", "portrait-1080x1350"):
            with self.subTest(resolution=key):
                W, H = video.RESOLUTIONS[key]
                tl = video.timeline(project, landscape, {"resolution": key, "fit": "fit_black", "motion": "none",
                                                         "seconds": 1, "transition": "none",
                                                         "title": {"show": False}})
                self.assertEqual((tl["width"], tl["height"]), (W, H))
                dest = self.dest(f"{key}.mp4")
                result = video.render_mp4(tiny(tl, W, H), solid_loader({pid(1): RED}, landscape), dest)
                self.assertEqual(result["frames"], 2)
                with av.open(dest) as container:
                    cc = container.streams.video[0].codec_context
                    self.assertEqual((cc.width, cc.height, cc.pix_fmt), (W, H, "yuv420p"))
                    img = next(container.decode(video=0)).to_image()
                s = min(W / 1600, H / 1200)
                dw, dh = 1600 * s, 1200 * s
                x0, y0 = (W - dw) / 2, (H - dh) / 2
                self.assertTrue(close(img.getpixel((W // 2, H // 2)), RED), img.getpixel((W // 2, H // 2)))
                if x0 > 16:   # pillarbox: black beside the photo, the photo just inside its edge
                    self.assertTrue(close(img.getpixel((round(x0 / 2), H // 2)), BLACK))
                    self.assertTrue(close(img.getpixel((round(x0) + 8, H // 2)), RED))
                else:         # letterbox: black above it
                    self.assertGreater(y0, 16)
                    self.assertTrue(close(img.getpixel((W // 2, round(y0 / 2))), BLACK))
                    self.assertTrue(close(img.getpixel((W // 2, round(y0) + 8)), RED))
                os.remove(dest)


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class PreviewParityTest(unittest.TestCase):
    """web/slideshow.js keeps its own copy of the sizes, the fps list, the defaults and the screen-album rule (the
    picker and the dev preview use them): it must say what video.py says."""

    FORMATS = [{"unit": "px", "page": {"w": w, "h": h}} for w, h in (
        (1280, 800), (1024, 600), (1920, 1200), (1080, 1350), (1920, 1080), (3840, 2160), (1280, 720), (1080, 1920),
        (1080, 1080), (2048, 1536), (2752, 2064), (2360, 1640), (2560, 1600), (800, 1280), (600, 1024),
        (1640, 2360), (2064, 2752), (2000, 2000), (4000, 1000), (1100, 1000), (1000, 1100), (333, 4321))] + [
        {"unit": "mm", "page": {"w": 1280, "h": 800}}, {"unit": "px", "page": {"w": 0, "h": 1}}, {"unit": "px"}]

    def test_slideshow_js_matches_video_py(self):
        import subprocess
        web = os.path.join(os.path.dirname(video.__file__), "web")
        script = (
            "const T = (await import(process.argv[1])).__test;"
            "const S = (await import(process.argv[2])).VIDEO_STRINGS;"
            "const formats = JSON.parse(process.argv[3]);"
            "const keys = Object.keys(T.RESOLUTIONS);"
            "console.log(JSON.stringify({"
            " sizes: keys.map((k) => [k, T.RESOLUTIONS[k]]), fps: T.FPS_LIST,"
            " defaults: [T.DEFAULTS.resolution, T.DEFAULTS.fps], picked: formats.map(T.resolutionFor),"
            " labels: ['ro', 'en'].map((l) => keys.filter((k) => !S[l]['video.res_' + k])),"
            " fps25: ['ro', 'en'].map((l) => S[l]['video.fps_25'] || null),"
            " saved: T.albumSettings({format: formats[0], slideshow: {resolution: 'tablet'}}).resolution,"
            " fresh: T.albumSettings({format: formats[0]}).resolution}));")
        out = subprocess.run(
            ["node", "--input-type=module", "-e", script, "--",
             pathlib.Path(web, "slideshow.js").as_uri(), pathlib.Path(web, "i18n-video.js").as_uri(),
             json.dumps(self.FORMATS)],
            # node writes UTF-8; Windows would otherwise decode it with the ANSI code page and mangle "în România"
            capture_output=True, text=True, encoding="utf-8", timeout=60, check=False)
        self.assertEqual(out.returncode, 0, out.stderr)
        js = json.loads(out.stdout)
        self.assertEqual(js["sizes"], [[k, list(v)] for k, v in video.RESOLUTIONS.items()])
        self.assertEqual(js["fps"], list(video.FPS_CHOICES))
        self.assertEqual(js["defaults"], [video.DEFAULTS["resolution"], video.DEFAULTS["fps"]])
        self.assertEqual(js["picked"], [video.resolution_for(f) for f in self.FORMATS])
        self.assertEqual(js["labels"], [[], []])  # every size has a RO and an EN label
        self.assertEqual(js["fps25"], ["25 (TV în România)", "25 (TV in Romania)"])
        self.assertEqual((js["saved"], js["fresh"]), ("tablet", "frame-1280x800"))

    def test_caption_dates_match_video_py(self):
        """The dev preview's caption date (slideshow.js formatDate / datePrecision) is video.format_date's."""
        import subprocess
        web = os.path.join(os.path.dirname(video.__file__), "web")
        script = (
            "const T = (await import(process.argv[1])).__test;"
            "const cases = JSON.parse(process.argv[2]);"
            "console.log(JSON.stringify(cases.map(([t, s, p, l]) => [T.formatDate(t, s, l, p),"
            " T.datePrecision(t, s, p)])));")
        cases = [list(c[:4]) for c in DATE_CASES]
        out = subprocess.run(["node", "--input-type=module", "-e", script, "--",
                              pathlib.Path(web, "slideshow.js").as_uri(), json.dumps(cases)],
                             capture_output=True, text=True, encoding="utf-8", timeout=60, check=False)
        self.assertEqual(out.returncode, 0, out.stderr)
        js = json.loads(out.stdout)
        for (taken, source, prec, lang, expected), (js_date, js_prec) in zip(DATE_CASES, js):
            with self.subTest(taken=taken, source=source, prec=prec, lang=lang):
                self.assertEqual(js_date, video.format_date(taken, source, lang, prec))
                self.assertEqual(js_date, expected)
                dt = video._parse_taken(taken)
                if dt is not None:
                    self.assertEqual(js_prec, video._precision(dt, source, prec))


if __name__ == "__main__":
    unittest.main()
