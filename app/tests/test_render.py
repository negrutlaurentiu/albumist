"""Tests for albumist.render (SPEC §3.7). Synthetic images only, every file in a throwaway temp folder."""

import io
import os
import shutil
import struct
import tempfile
import unittest

from PIL import Image, ImageCms, JpegImagePlugin

from albumist import formats, library, render

RED, BLUE, WHITE = (255, 0, 0), (0, 0, 255), (255, 255, 255)


def two_tone(w, h, first, second, across):
    """w x h image: `first` on the left (across) or top half, `second` on the other half."""
    im = Image.new("RGB", (w, h), second)
    im.paste(first, (0, 0, w // 2, h) if across else (0, 0, w, h // 2))
    return im


def close(px, color, tol=40):
    return all(abs(a - b) <= tol for a, b in zip(px, color))


def swapped_rg_profile():
    """A minimal ICC v2 matrix/TRC RGB profile whose red channel is sRGB green (and green is red), linear TRC.
    A photo tagged with it whose pixels are (255, 0, 0) is really green."""
    def s15(v):
        return struct.pack(">i", int(round(v * 65536)))

    def xyz(x, y, z):
        return b"XYZ " + b"\0" * 4 + s15(x) + s15(y) + s15(z)

    curv = b"curv" + b"\0" * 4 + struct.pack(">I", 0)
    text = b"test\0"
    desc = b"desc" + b"\0" * 4 + struct.pack(">I", len(text)) + text + b"\0" * 81
    r, g, b = (0.4361, 0.2225, 0.0139), (0.3851, 0.7169, 0.0971), (0.1431, 0.0606, 0.7141)
    tags = [(b"desc", desc), (b"wtpt", xyz(0.9642, 1.0, 0.8249)), (b"rXYZ", xyz(*g)), (b"gXYZ", xyz(*r)),
            (b"bXYZ", xyz(*b)), (b"rTRC", curv), (b"gTRC", curv), (b"bTRC", curv)]
    offset = 128 + 4 + 12 * len(tags)
    table = data = b""
    for sig, body in tags:
        body += b"\0" * (-len(body) % 4)
        table += sig + struct.pack(">II", offset + len(data), len(body))
        data += body
    header = (struct.pack(">I", offset + len(data)) + b"none" + bytes([2, 0x10, 0, 0]) + b"mntrRGB XYZ "
              + b"\0" * 12 + b"acsp" + b"\0" * 24 + s15(0.9642) + s15(1.0) + s15(0.8249)).ljust(128, b"\0")
    return header + struct.pack(">I", len(tags)) + table + data


def pockets(slots, dpi=300, bleed=0.0, allow_two=True):
    return {"id": "custom-test0001", "name": {"ro": "Test RO", "en": "Test EN"}, "kind": "pockets",
            "page": {"w": 230, "h": 320}, "slots": slots, "sides": 2, "first_side": "right",
            "allow_two": allow_two, "dpi": dpi, "bleed_mm": bleed}


PORTRAIT_SLOT = {"x": 10, "y": 10, "w": 100, "h": 150}
LANDSCAPE_SLOT = {"x": 10, "y": 170, "w": 150, "h": 100}


def cell(*ids, pos="center", rot=0):
    return {"photos": list(ids), "pos": pos, "rot": rot}


class RenderCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="albumist-render-")
        self.lib = os.path.join(self.tmp, "library")
        self.out_parent = os.path.join(self.tmp, "exports")
        os.makedirs(os.path.join(self.lib, "2024 Trip"))
        self.photos = {}

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def add(self, pid, im, name=None, folder="2024 Trip", taken="2024-07-14T10:22:31", **save):
        name = name or f"{pid.upper()}.jpg"
        rel = f"{folder}/{name}" if folder else name
        path = os.path.join(self.lib, *rel.split("/"))
        if im is not None:
            im.save(path, **save)
        self.photos[pid] = {"id": pid, "rel": rel, "name": name, "folder": folder, "w": 0, "h": 0,
                            "taken": taken, "date_source": "exif", "dup_of": None}
        return path

    def export(self, fmt, pages, lang="ro", dest=None, progress=None, libs=None):
        project = {"id": "x", "name": "Test album", "format": fmt, "pages": [{"slots": s} for s in pages]}
        dest = dest or os.path.join(self.out_parent, "Test album")
        kwargs = {"progress": progress} if progress else {}
        return render.export_project(project, self.photos, self.lib if libs is None else libs, dest, lang, **kwargs)

    def files(self, result):
        return sorted(f for f in os.listdir(result["dir"]) if f.endswith(".jpg"))

    def open(self, result, name):
        im = Image.open(os.path.join(result["dir"], name))
        im.load()
        return im


class GeometryTest(unittest.TestCase):
    def test_mm_to_px_rounds_half_up(self):
        cases = [(100, 300, 1181), (150, 300, 1772), (106, 300, 1252), (156, 300, 1843), (2, 300, 24),
                 (200, 300, 2362), (25.4, 150, 150), (0, 300, 0)]
        for mm, dpi, px in cases:
            with self.subTest(mm=mm, dpi=dpi):
                self.assertEqual(render.mm_to_px(mm, dpi), px)

    def test_split_rects_tile_exactly(self):
        self.assertEqual(render.split_rects(1772, 1181, 2, 24), [(0, 0, 874, 1181), (898, 0, 1772, 1181)])
        self.assertEqual(render.split_rects(1181, 1772, 2, 24), [(0, 0, 1181, 874), (0, 898, 1181, 1772)])
        self.assertEqual(render.split_rects(500, 300, 1, 24), [(0, 0, 500, 300)])

    def test_crop_box_positions(self):
        # 1200x800 into a 2:3 portrait target: width 533.3 kept, at the left / middle / right
        self.assertAlmostEqual(render.crop_box(1200, 800, 100, 150, "start")[0], 0)
        self.assertAlmostEqual(render.crop_box(1200, 800, 100, 150, "end")[2], 1200)
        x0, _, x1, _ = render.crop_box(1200, 800, 100, 150, "center")
        self.assertAlmostEqual((x0 + x1) / 2, 600)
        # 800x1200 into a 3:2 landscape target: top / bottom
        self.assertAlmostEqual(render.crop_box(800, 1200, 150, 100, "start")[1], 0)
        self.assertAlmostEqual(render.crop_box(800, 1200, 150, 100, "end")[3], 1200)

    def test_file_names_ro_en_and_unsafe_characters(self):
        self.assertEqual(render.slot_file_name("ro", 1, 2, ["IMG_1234"]), "Pagina 001 - loc 2 - IMG_1234.jpg")
        self.assertEqual(render.slot_file_name("en", 12, 3, ["IMG_1", "IMG_2"]), "Page 012 - slot 3 - IMG_1 + IMG_2.jpg")
        self.assertEqual(render.page_file_name("ro", 7), "Pagina 007.jpg")
        self.assertEqual(render.page_file_name("en", 7), "Page 007.jpg")
        self.assertEqual(render.slot_file_name("en", 1, 1, ["a/b:c"]), "Page 001 - slot 1 - a_b_c.jpg")
        self.assertLessEqual(len(render.slot_file_name("en", 1, 1, ["x" * 400])), 200)

    def test_file_names_fit_byte_and_windows_path_limits(self):
        for stems in (["🏖" * 120], ["ț" * 100, "ă" * 100]):  # 4 and 2 UTF-8 bytes per character
            with self.subTest(stems=stems[0][0]):
                name = render.slot_file_name("ro", 1, 2, stems)
                self.assertLessEqual(len(name.encode("utf-8")), 255)
                self.assertTrue(name.startswith("Pagina 001 - loc 2 - ") and name.endswith(".jpg"))
        folder = "C:\\Users\\Alexandra-Ioana\\Pictures\\Albumist\\" + "Vacanța de vară " * 5 + ".tmp-0123abcd"
        room = render.stem_room(folder, windows=True)
        name = render.slot_file_name("ro", 1, 2, ["IMG_20240714_102231_" + "x" * 60] * 2, room)
        self.assertLess(len(folder) + 1 + len(name), 260)
        self.assertEqual(render.stem_room("C:\\" + "x" * 300, windows=True), 40)  # never cut below the page/slot
        self.assertEqual(render.stem_room(folder, windows=False), 180)


class PocketsTest(RenderCase):
    def test_print_sizes_names_and_jpeg_settings(self):
        self.add("a", Image.new("RGB", (800, 1200), RED), name="IMG_0001.jpg")
        self.add("b", Image.new("RGB", (1200, 800), BLUE), name="IMG_0002.HEIC.jpg")
        fmt = pockets([PORTRAIT_SLOT, LANDSCAPE_SLOT])
        res = self.export(fmt, [[cell("a"), cell("b")], [None, None]])
        self.assertEqual(res["files"], 2)
        self.assertEqual(res["skipped"], [])
        self.assertEqual(self.files(res), ["Pagina 001 - loc 1 - IMG_0001.jpg",
                                           "Pagina 001 - loc 2 - IMG_0002.HEIC.jpg"])
        a = self.open(res, "Pagina 001 - loc 1 - IMG_0001.jpg")
        b = self.open(res, "Pagina 001 - loc 2 - IMG_0002.HEIC.jpg")
        self.assertEqual(a.size, (1181, 1772))
        self.assertEqual(b.size, (1772, 1181))
        self.assertEqual(tuple(round(v) for v in a.info["dpi"]), (300, 300))
        self.assertEqual(JpegImagePlugin.get_sampling(a), 0)  # 4:4:4, no chroma subsampling
        icc = ImageCms.ImageCmsProfile(io.BytesIO(a.info["icc_profile"]))
        self.assertIn("srgb", ImageCms.getProfileDescription(icc).lower())
        self.assertTrue(close(a.getpixel((590, 886)), RED))

    def test_single_prints_follow_each_photo(self):
        # prints-10x15 ("slot_orient": "follow_photo"): each print stands or lies like its photo, at 300 dpi
        cases = [
            # photo size, rot -> file size; a corner pixel shows the photo was not cut to the other orientation
            ((1200, 800), 0, (1772, 1181)),
            ((800, 1200), 0, (1181, 1772)),
            ((1200, 800), 90, (1181, 1772)),     # turned upright by the user: the print stands
            ((1000, 1000), 0, (1181, 1772)),     # square: the slot as it is
            ((1600, 1200), 0, (1772, 1181)),     # 4:3 phone photo: lies, only the aspect difference is cut
        ]
        fmt = formats.preset("prints-10x15", 2)
        for i, ((w, h), rot, size) in enumerate(cases):
            with self.subTest(w=w, h=h, rot=rot):
                pid = f"p{i}"
                self.add(pid, two_tone(w, h, RED, BLUE, across=True))
                self.photos[pid].update(w=w, h=h)   # the library index knows each photo's upright size
                res = self.export(fmt, [[cell(pid, rot=rot)], [None]], dest=os.path.join(self.out_parent, pid))
                im = self.open(res, self.files(res)[0])
                self.assertEqual(im.size, size)
                if rot == 0 and w > h:  # lying print of a lying photo: red stays on the left, blue on the right
                    self.assertTrue(close(im.getpixel((20, size[1] // 2)), RED))
                    self.assertTrue(close(im.getpixel((size[0] - 20, size[1] // 2)), BLUE))
        # the same photos as fixed portrait prints all come out 1181x1772
        fixed = {k: v for k, v in fmt.items() if k != "slot_orient"}
        res = self.export(fixed, [[cell("p0")], [cell("p4")]], dest=os.path.join(self.out_parent, "fixed"))
        self.assertEqual({self.open(res, n).size for n in self.files(res)}, {(1181, 1772)})

    def test_english_names_and_bleed(self):
        self.add("a", Image.new("RGB", (800, 1200), RED), name="IMG_0001.jpg")
        res = self.export(pockets([PORTRAIT_SLOT], bleed=3, dpi=300), [[cell("a")]], lang="en")
        self.assertEqual(self.files(res), ["Page 001 - slot 1 - IMG_0001.jpg"])
        self.assertEqual(self.open(res, "Page 001 - slot 1 - IMG_0001.jpg").size, (1252, 1843))

    def test_horizontal_crop_follows_pos(self):
        # landscape photo, left red / right blue, in a portrait slot: only a vertical strip survives
        self.add("a", two_tone(1200, 800, RED, BLUE, across=True))
        fmt = pockets([PORTRAIT_SLOT])
        for pos, left, right in (("start", RED, RED), ("end", BLUE, BLUE), ("center", RED, BLUE)):
            with self.subTest(pos=pos):
                res = self.export(fmt, [[cell("a", pos=pos)]], dest=os.path.join(self.out_parent, pos))
                im = self.open(res, self.files(res)[0])
                self.assertTrue(close(im.getpixel((20, 886)), left), im.getpixel((20, 886)))
                self.assertTrue(close(im.getpixel((1160, 886)), right), im.getpixel((1160, 886)))

    def test_vertical_crop_follows_pos(self):
        # portrait photo, top red / bottom blue, in a landscape slot: only a horizontal band survives
        self.add("a", two_tone(800, 1200, RED, BLUE, across=False))
        fmt = pockets([LANDSCAPE_SLOT])
        for pos, top, bottom in (("start", RED, RED), ("end", BLUE, BLUE), ("center", RED, BLUE)):
            with self.subTest(pos=pos):
                res = self.export(fmt, [[cell("a", pos=pos)]], dest=os.path.join(self.out_parent, pos))
                im = self.open(res, self.files(res)[0])
                self.assertTrue(close(im.getpixel((886, 20)), top), im.getpixel((886, 20)))
                self.assertTrue(close(im.getpixel((886, 1160)), bottom), im.getpixel((886, 1160)))

    def test_rotation_is_clockwise_and_applied_before_crop(self):
        # portrait 800x1200 top red / bottom blue; turned 90 cw it is landscape with red on the RIGHT
        self.add("a", two_tone(800, 1200, RED, BLUE, across=False))
        fmt = pockets([LANDSCAPE_SLOT])
        for rot, left, right in ((90, BLUE, RED), (270, RED, BLUE)):
            with self.subTest(rot=rot):
                res = self.export(fmt, [[cell("a", rot=rot)]], dest=os.path.join(self.out_parent, str(rot)))
                im = self.open(res, self.files(res)[0])
                self.assertTrue(close(im.getpixel((20, 590)), left))
                self.assertTrue(close(im.getpixel((1750, 590)), right))
        res = self.export(pockets([PORTRAIT_SLOT]), [[cell("a", rot=180)]], dest=os.path.join(self.out_parent, "180"))
        im = self.open(res, self.files(res)[0])
        self.assertTrue(close(im.getpixel((590, 20)), BLUE))
        self.assertTrue(close(im.getpixel((590, 1750)), RED))

    def test_exif_orientation_is_applied(self):
        # stored sideways (left red / right blue) with Orientation 6: upright it is top red / bottom blue
        exif = Image.Exif()
        exif[0x0112] = 6
        self.add("a", two_tone(1200, 800, RED, BLUE, across=True), exif=exif.tobytes())
        res = self.export(pockets([PORTRAIT_SLOT]), [[cell("a")]])
        im = self.open(res, self.files(res)[0])
        self.assertEqual(im.size, (1181, 1772))
        self.assertTrue(close(im.getpixel((590, 20)), RED))
        self.assertTrue(close(im.getpixel((590, 1750)), BLUE))

    def test_two_photos_side_by_side_in_landscape_slot(self):
        self.add("a", Image.new("RGB", (800, 1200), RED), name="IMG_1.jpg")
        self.add("b", Image.new("RGB", (800, 1200), BLUE), name="IMG_2.jpg")
        res = self.export(pockets([LANDSCAPE_SLOT]), [[cell("a", "b")]])
        self.assertEqual(self.files(res), ["Pagina 001 - loc 1 - IMG_1 + IMG_2.jpg"])
        im = self.open(res, self.files(res)[0])
        self.assertEqual(im.size, (1772, 1181))
        self.assertTrue(close(im.getpixel((430, 590)), RED))
        self.assertTrue(close(im.getpixel((886, 590)), WHITE))  # the 2 mm (24 px) gap in the middle
        self.assertTrue(close(im.getpixel((1340, 590)), BLUE))

    def test_two_photos_stacked_in_portrait_slot(self):
        self.add("a", Image.new("RGB", (1200, 800), RED))
        self.add("b", Image.new("RGB", (1200, 800), BLUE))
        res = self.export(pockets([PORTRAIT_SLOT]), [[cell("a", "b")]], lang="en")
        im = self.open(res, self.files(res)[0])
        self.assertEqual(im.size, (1181, 1772))
        self.assertTrue(close(im.getpixel((590, 430)), RED))
        self.assertTrue(close(im.getpixel((590, 886)), WHITE))
        self.assertTrue(close(im.getpixel((590, 1340)), BLUE))

    def test_embedded_icc_profile_is_converted_to_srgb(self):
        # pixels (255, 0, 0) under a profile whose "red" primary is sRGB green: printed green
        self.add("a", Image.new("RGB", (400, 600), RED), name="tagged.png", icc_profile=swapped_rg_profile())
        self.add("b", Image.new("RGB", (400, 600), RED), name="broken-icc.png", icc_profile=b"not a profile")
        with self.assertLogs("albumist.render", level="WARNING"):
            res = self.export(pockets([PORTRAIT_SLOT, PORTRAIT_SLOT]), [[cell("a"), cell("b")]], lang="en")
        tagged = self.open(res, "Page 001 - slot 1 - tagged.jpg").getpixel((590, 886))
        self.assertTrue(close(tagged, (0, 255, 0)), tagged)
        untagged = self.open(res, "Page 001 - slot 2 - broken-icc.jpg").getpixel((590, 886))
        self.assertTrue(close(untagged, RED), untagged)  # unusable profile: assumed sRGB, not fatal

    def test_heic_photo_is_printed(self):
        self.add("a", two_tone(600, 900, RED, BLUE, across=False), name="IMG_0001.HEIC", format="HEIF")
        res = self.export(pockets([PORTRAIT_SLOT]), [[cell("a")]])
        self.assertEqual(self.files(res), ["Pagina 001 - loc 1 - IMG_0001.jpg"])
        im = self.open(res, self.files(res)[0])
        self.assertTrue(close(im.getpixel((590, 200)), RED))
        self.assertTrue(close(im.getpixel((590, 1570)), BLUE))

    def test_transparent_png_prints_on_white(self):
        im = Image.new("RGBA", (400, 600), (0, 0, 0, 0))
        self.add("a", im, name="clear.png")
        res = self.export(pockets([PORTRAIT_SLOT]), [[cell("a")]])
        self.assertTrue(close(self.open(res, self.files(res)[0]).getpixel((590, 886)), WHITE))

    def test_low_resolution_is_reported(self):
        self.add("a", Image.new("RGB", (300, 200), RED), name="small.jpg")
        self.add("b", Image.new("RGB", (1800, 1200), BLUE), name="big.jpg")
        res = self.export(pockets([LANDSCAPE_SLOT, LANDSCAPE_SLOT]), [[cell("a"), cell("b")]])
        self.assertEqual(len(res["low_res"]), 1)
        low = res["low_res"][0]
        self.assertEqual((low["page"], low["slot"], low["name"]), (1, 1, "small.jpg"))
        self.assertAlmostEqual(low["dpi"], 51, delta=1)  # 300 px over 150 mm (5.9 in)

    def test_missing_and_corrupt_photos_are_skipped_not_fatal(self):
        self.add("ok", Image.new("RGB", (800, 1200), RED), name="ok.jpg")
        broken = self.add("bad", None, name="broken.jpg")
        with open(broken, "wb") as fh:
            fh.write(b"\xff\xd8 this is not a jpeg " * 20)
        self.add("gone", None, name="gone.jpg")
        fmt = pockets([PORTRAIT_SLOT, PORTRAIT_SLOT])
        pages = [[cell("ok"), cell("bad")], [cell("gone"), cell("unknown-id")]]
        with self.assertLogs("albumist.render", level="WARNING"):
            res = self.export(fmt, pages)
        self.assertEqual(res["files"], 1)
        self.assertEqual(self.files(res), ["Pagina 001 - loc 1 - ok.jpg"])
        reasons = {(s["page"], s["slot"]): s["reason"] for s in res["skipped"]}
        self.assertEqual(reasons, {(1, 2): "unreadable", (2, 1): "missing", (2, 2): "missing"})

    def test_two_photo_slot_with_one_bad_photo_keeps_the_other(self):
        self.add("a", Image.new("RGB", (800, 1200), RED), name="IMG_1.jpg")
        self.add("gone", None, name="IMG_2.jpg")
        with self.assertLogs("albumist.render", level="WARNING"):
            res = self.export(pockets([LANDSCAPE_SLOT]), [[cell("a", "gone")]])
        self.assertEqual(self.files(res), ["Pagina 001 - loc 1 - IMG_1.jpg"])
        im = self.open(res, self.files(res)[0])
        self.assertTrue(close(im.getpixel((430, 590)), RED))
        self.assertTrue(close(im.getpixel((1340, 590)), WHITE))

    def test_album_txt_and_progress(self):
        self.add("a", Image.new("RGB", (800, 1200), RED), name="IMG_A.jpg", taken="2024-07-14T10:22:31")
        self.add("b", Image.new("RGB", (1200, 800), BLUE), name="IMG_B.jpg", taken=None)
        calls = []
        res = self.export(pockets([PORTRAIT_SLOT, LANDSCAPE_SLOT]), [[cell("a"), None], [None, cell("b")]],
                          lang="en", progress=lambda d, t: calls.append((d, t)))
        self.assertEqual(calls, [(0, 2), (1, 2), (2, 2)])
        with open(os.path.join(res["dir"], "album.txt"), encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn("Page\tSlot\tOriginal file\tDate", text)
        self.assertIn("001\t1\t2024 Trip/IMG_A.jpg\t2024-07-14 10:22:31", text)
        self.assertIn("002\t2\t2024 Trip/IMG_B.jpg\t-", text)
        self.assertNotIn(self.lib, text)  # no absolute paths

    def test_album_txt_in_romanian(self):
        self.add("a", Image.new("RGB", (800, 1200), RED))
        res = self.export(pockets([PORTRAIT_SLOT]), [[cell("a")]], lang="ro")
        with open(os.path.join(res["dir"], "album.txt"), encoding="utf-8") as fh:
            self.assertIn("Pagina\tLoc\tFișier original\tData", fh.read())


class AlbumTxtDatesTest(RenderCase):
    """SPEC §12.8: album.txt prints the effective date, marks a corrected one, and prints a month or a year only."""

    def test_corrected_and_coarse_dates(self):
        rows = [  # pid, date_source, date_prec, taken, expected date column (ro)
            ("a", "exif", "day", "2024-07-14T10:22:31", "2024-07-14 10:22:31"),
            ("b", "user_shift", "day", "2010-07-14T00:03:12", "2010-07-14 00:03:12 (corectată)"),
            ("c", "user_folder", "month", "2010-07-15T12:00:01", "2010-07 (corectată)"),
            ("d", "user", "year", "2010-07-01T12:00:00", "2010 (corectată)"),
            ("e", "folder", "month", "2015-07-15T12:00:00", "2015-07 (dată incertă)"),
            ("f", "folder", None, "2015-07-15T12:00:00", "2015-07-15 12:00:00 (dată incertă)"),  # a v0.3 index
            ("g", "file", "day", "2021-06-01T08:00:00", "2021-06-01 08:00:00 (dată incertă)"),
        ]
        for pid, source, prec, taken, _ in rows:
            self.add(pid, Image.new("RGB", (800, 1200), RED), taken=taken)
            self.photos[pid].update(date_source=source, date_prec=prec)
        res = self.export(pockets([PORTRAIT_SLOT]), [[cell(pid)] for pid, *_ in rows], lang="ro")
        with open(os.path.join(res["dir"], "album.txt"), encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        for n, (pid, *_, expected) in enumerate(rows, 1):
            with self.subTest(pid=pid):
                self.assertIn(f"{n:03d}\t1\t2024 Trip/{pid.upper()}.jpg\t{expected}", lines)
        res = self.export(pockets([PORTRAIT_SLOT]), [[cell("c")]], lang="en", dest=os.path.join(self.out_parent, "en"))
        with open(os.path.join(res["dir"], "album.txt"), encoding="utf-8") as fh:
            self.assertIn("001\t1\t2024 Trip/C.jpg\t2010-07 (corrected)", fh.read())


class PhotobookTest(RenderCase):
    def fmt(self, slots, page=(200, 200), bleed=0.0):
        return {"id": "photobook-test", "name": {"ro": "Carte", "en": "Book"}, "kind": "photobook",
                "page": {"w": page[0], "h": page[1]}, "slots": slots, "sides": 3, "first_side": "right",
                "allow_two": False, "dpi": 300, "bleed_mm": bleed}

    def test_slots_drawn_at_their_position_on_white(self):
        self.add("a", Image.new("RGB", (900, 900), RED))
        self.add("b", Image.new("RGB", (900, 900), BLUE))
        fmt = self.fmt([{"x": 7, "y": 55, "w": 90, "h": 90}, {"x": 103, "y": 55, "w": 90, "h": 90}])
        res = self.export(fmt, [[cell("a"), None], [None, None], [cell("a"), cell("b")]])
        self.assertEqual(self.files(res), ["Pagina 001.jpg", "Pagina 003.jpg"])  # the empty side makes no file
        self.assertEqual(res["files"], 2)
        p1 = self.open(res, "Pagina 001.jpg")
        self.assertEqual(p1.size, (2362, 2362))
        mm = lambda v: render.mm_to_px(v, 300)  # noqa: E731
        self.assertTrue(close(p1.getpixel((mm(52), mm(100))), RED))  # slot 1 centre
        self.assertTrue(close(p1.getpixel((mm(148), mm(100))), WHITE))  # slot 2 empty
        self.assertTrue(close(p1.getpixel((5, 5)), WHITE))  # margin
        self.assertTrue(close(p1.getpixel((mm(7) + 3, mm(55) + 3)), RED))  # slot's top-left corner
        self.assertTrue(close(p1.getpixel((mm(7) - 3, mm(55) - 3)), WHITE))  # just outside it
        p3 = self.open(res, "Pagina 003.jpg")
        self.assertTrue(close(p3.getpixel((mm(148), mm(100))), BLUE))

    def test_english_name_and_full_bleed_slot_runs_into_the_bleed(self):
        self.add("a", Image.new("RGB", (1500, 1000), RED))
        fmt = self.fmt([{"x": 0, "y": 0, "w": 300, "h": 200}], page=(300, 200), bleed=3)
        res = self.export(fmt, [[cell("a")]], lang="en")
        self.assertEqual(self.files(res), ["Page 001.jpg"])
        im = self.open(res, "Page 001.jpg")
        self.assertEqual(im.size, (render.mm_to_px(306, 300), render.mm_to_px(206, 300)))
        for corner in ((1, 1), (im.width - 2, im.height - 2)):
            self.assertTrue(close(im.getpixel(corner), RED), corner)

    def test_full_page_preset_prints_into_its_5_mm_bleed(self):
        self.add("a", Image.new("RGB", (1600, 1200), RED))
        res = self.export(formats.preset("photobook-28x21-1", 2), [[cell("a")], [None]])
        im = self.open(res, "Pagina 001.jpg")
        self.assertEqual(im.size, (render.mm_to_px(290, 300), render.mm_to_px(220, 300)))
        self.assertTrue(close(im.getpixel((1, 1)), RED))


def jpeg_q92_tables():
    buf = io.BytesIO()
    Image.new("RGB", (16, 16), RED).save(buf, "JPEG", quality=92, subsampling=0)
    return Image.open(buf).quantization


class ScreenTest(RenderCase):
    """Screen albums (unit px): one image per side at exactly the screen's pixels."""

    def screen(self, size_id="screen-fullhd", orientation=None, template="1", margin=None, gap=None, **kw):
        return formats.from_standard("screen", size_id, orientation, template, margin, gap, 2, **kw)

    def test_image_is_exactly_the_screen(self):
        self.add("a", Image.new("RGB", (900, 600), RED))
        cases = [("screen-fullhd", None, "1", (1920, 1080)), ("screen-frame-7", None, "9-grid", (1024, 600)),
                 ("screen-frame-10", None, "1-framed", (1280, 800)), ("screen-phone", None, "2-stack", (1080, 1920)),
                 ("screen-fullhd", "portrait", "3-big-left", (1080, 1920)), ("screen-4k", None, "4-grid", (3840, 2160)),
                 ("screen-instagram", None, "6-grid", (1080, 1350)), ("screen-ipad-11", "portrait", "1", (1640, 2360))]
        for size_id, orientation, template, size in cases:
            with self.subTest(size=size_id, orientation=orientation, template=template):
                fmt = self.screen(size_id, orientation, template)
                n = len(fmt["slots"])
                pages = [[cell("a")] + [None] * (n - 1), [None] * n]
                res = self.export(fmt, pages, dest=os.path.join(self.out_parent, f"{size_id}-{template}-{orientation}"))
                self.assertEqual((res["files"], self.files(res)), (1, ["Ecran 001.jpg"]))
                self.assertEqual(self.open(res, "Ecran 001.jpg").size, size)

    def test_names_jpeg_settings_and_slot_placement(self):
        self.add("a", Image.new("RGB", (900, 1000), RED))
        self.add("b", Image.new("RGB", (900, 1000), BLUE))
        fmt = self.screen(template="2-side", margin=0, gap=20, dpi=600, bleed=5)  # dpi / bleed do not apply
        self.assertEqual([(s["x"], s["w"]) for s in fmt["slots"]], [(0, 950), (970, 950)])
        res = self.export(fmt, [[None, None], [cell("a"), cell("b")]], lang="en")
        self.assertEqual(self.files(res), ["Screen 002.jpg"])  # the empty first side makes no file
        im = self.open(res, "Screen 002.jpg")
        self.assertEqual(im.size, (1920, 1080))
        self.assertEqual(tuple(round(v) for v in im.info["dpi"]), (72, 72))
        self.assertEqual(JpegImagePlugin.get_sampling(im), 0)
        self.assertEqual(im.quantization, jpeg_q92_tables())  # quality 92
        icc = ImageCms.ImageCmsProfile(io.BytesIO(im.info["icc_profile"]))
        self.assertIn("srgb", ImageCms.getProfileDescription(icc).lower())
        self.assertTrue(close(im.getpixel((475, 540)), RED))
        self.assertTrue(close(im.getpixel((960, 540)), WHITE))  # the 20 px gap
        self.assertTrue(close(im.getpixel((1445, 540)), BLUE))
        self.assertTrue(close(im.getpixel((3, 3)), RED) and close(im.getpixel((1916, 1076)), BLUE))  # edge to edge

    def test_two_photos_share_the_screen(self):
        self.add("a", Image.new("RGB", (1000, 1500), RED))
        self.add("b", Image.new("RGB", (1000, 1500), BLUE))
        res = self.export(formats.preset("screen-fullhd-1", 50), [[cell("a", "b")]] + [[None]] * 49)
        im = self.open(res, "Ecran 001.jpg")
        self.assertTrue(close(im.getpixel((480, 540)), RED))
        self.assertTrue(close(im.getpixel((1440, 540)), BLUE))
        self.assertGreater(min(im.getpixel((960, 540))), 150)  # the 2 px white line between them
        self.assertEqual(res["low_res"], [])  # 1000 px across a 959 px half: enough

    def test_low_resolution_by_pixel_factor(self):
        self.add("small", Image.new("RGB", (1000, 562), RED), name="small.jpg")  # 0.52 of the screen's pixels
        self.add("ok", Image.new("RGB", (1600, 900), BLUE), name="ok.jpg")       # 0.83: enough
        fmt = self.screen()
        res = self.export(fmt, [[cell("small")], [cell("ok")]])
        self.assertEqual(self.files(res), ["Ecran 001.jpg", "Ecran 002.jpg"])
        self.assertEqual(res["low_res"], [{"page": 1, "slot": 1, "name": "small.jpg", "factor": 0.52}])
        with open(os.path.join(res["dir"], "album.txt"), encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn("1920×1080 px", text)
        self.assertNotIn("dpi", text)
        self.assertIn("001\t1\tsmall.jpg\t52%", text)


class LibrariesTest(RenderCase):
    """SPEC §11.1: an album's photos come from several folders; each photo names its folder by key."""

    def setUp(self):
        super().setUp()
        self.lib2 = os.path.join(self.tmp, "second")
        os.makedirs(self.lib2)
        self.libs = [{"key": "", "path": self.lib, "added": "2026-01-01T10:00:00"},
                     {"key": "f1a2b3c4", "path": self.lib2, "added": "2026-01-02T10:00:00"}]
        # the same relative path in both folders: only the key tells them apart
        Image.new("RGB", (800, 1200), RED).save(os.path.join(self.lib, "same.jpg"))
        Image.new("RGB", (800, 1200), BLUE).save(os.path.join(self.lib2, "same.jpg"))
        self.photos = {
            "a": {"id": "a", "rel": "same.jpg", "name": "same.jpg", "folder": "", "lib": "", "taken": None},
            "b": {"id": "b", "rel": "same.jpg", "name": "same.jpg", "folder": "", "lib": "f1a2b3c4", "taken": None},
            "c": {"id": "c", "rel": "same.jpg", "name": "same.jpg", "folder": "", "lib": "f0000000", "taken": None},
            "d": {"id": "d", "rel": "../library/same.jpg", "name": "same.jpg", "folder": "", "lib": "f1a2b3c4",
                  "taken": None},
        }
        self.fmt = pockets([PORTRAIT_SLOT, PORTRAIT_SLOT])
        self.pages = [[cell("a"), cell("b")], [cell("c"), cell("d")]]

    def check(self, res):
        self.assertEqual(res["files"], 2)
        self.assertTrue(close(self.open(res, "Pagina 001 - loc 1 - same.jpg").getpixel((590, 886)), RED))
        self.assertTrue(close(self.open(res, "Pagina 001 - loc 2 - same.jpg").getpixel((590, 886)), BLUE))
        # an unknown folder key, and a path that climbs out of its folder: skipped, never read
        self.assertEqual([(s["page"], s["slot"], s["reason"]) for s in res["skipped"]],
                         [(2, 1, "missing"), (2, 2, "missing")])

    def test_each_photo_is_read_from_its_own_folder(self):
        with self.assertLogs("albumist.render", level="WARNING"):
            self.check(self.export(self.fmt, self.pages, libs=self.libs))

    def test_same_without_library_resolve(self):
        saved = library.resolve
        del library.resolve  # the service side mid-change: render falls back to its own lookup
        try:
            with self.assertLogs("albumist.render", level="WARNING"):
                self.check(self.export(self.fmt, self.pages, libs=self.libs))
        finally:
            library.resolve = saved

    def test_a_plain_path_is_the_one_folder_with_key_blank(self):
        self.photos = {"a": dict(self.photos["a"])}
        del self.photos["a"]["lib"]  # a v0.1 photo has no "lib"
        res = self.export(self.fmt, [[cell("a"), None], [None, None]], libs=self.lib)
        self.assertEqual(self.files(res), ["Pagina 001 - loc 1 - same.jpg"])

    def test_destination_inside_any_folder_is_refused(self):
        for dest in (self.lib2, os.path.join(self.lib2, "prints"), os.path.join(self.lib, "prints")):
            with self.subTest(dest=dest), self.assertRaises(ValueError):
                self.export(self.fmt, self.pages, dest=dest, libs=self.libs)
        self.assertEqual(os.listdir(self.lib2), ["same.jpg"])

    def test_bad_libraries_argument(self):
        for libs, error in ((42, TypeError), ([{"key": ""}], ValueError), ([{"key": 5, "path": self.lib}], ValueError),
                            (["/abs/path"], ValueError)):
            with self.subTest(libs=libs), self.assertRaises(error):
                self.export(self.fmt, self.pages, libs=libs)
        self.assertFalse(os.path.exists(self.out_parent))


class DestinationTest(RenderCase):
    def setUp(self):
        super().setUp()
        self.add("a", Image.new("RGB", (800, 1200), RED))
        self.fmt = pockets([PORTRAIT_SLOT])
        self.pages = [[cell("a")]]

    def snapshot(self, root):
        out = {}
        for d, _, fs in os.walk(root):
            for f in fs:
                p = os.path.join(d, f)
                with open(p, "rb") as fh:
                    out[os.path.relpath(p, root)] = (os.stat(p).st_mtime_ns, hash(fh.read()))
        return out

    def test_new_folder_and_nothing_written_elsewhere(self):
        before_lib = self.snapshot(self.lib)
        res = self.export(self.fmt, self.pages)
        self.assertEqual(res["dir"], os.path.join(self.out_parent, "Test album"))
        self.assertEqual(os.listdir(self.out_parent), ["Test album"])  # no temp folder left behind
        self.assertEqual(sorted(os.listdir(self.tmp)), ["exports", "library"])
        self.assertEqual(self.snapshot(self.lib), before_lib)  # the photos are untouched

    def test_non_empty_destination_gets_a_numbered_sibling(self):
        first = self.export(self.fmt, self.pages)
        second = self.export(self.fmt, self.pages)
        third = self.export(self.fmt, self.pages)
        self.assertEqual(second["dir"], first["dir"] + " (2)")
        self.assertEqual(third["dir"], first["dir"] + " (3)")
        self.assertEqual(len(self.files(first)), 1)  # the first export was not touched
        self.assertEqual(sorted(os.listdir(self.out_parent)),
                         ["Test album", "Test album (2)", "Test album (3)"])

    def test_existing_empty_folder_is_used(self):
        dest = os.path.join(self.out_parent, "Chosen")
        os.makedirs(dest)
        res = self.export(self.fmt, self.pages, dest=dest)
        self.assertEqual(res["dir"], dest)
        self.assertEqual(sorted(os.listdir(dest)), ["Pagina 001 - loc 1 - A.jpg", "album.txt"])
        self.assertEqual(os.listdir(self.out_parent), ["Chosen"])

    def test_destination_inside_library_is_refused(self):
        before = self.snapshot(self.lib)
        for dest in (self.lib, os.path.join(self.lib, "prints")):
            with self.subTest(dest=dest), self.assertRaises(ValueError):
                self.export(self.fmt, self.pages, dest=dest)
        self.assertEqual(self.snapshot(self.lib), before)
        self.assertEqual(sorted(os.listdir(self.lib)), ["2024 Trip"])

    def test_failure_removes_only_the_temp_folder(self):
        def boom(done, total):
            if done:
                raise RuntimeError("stop")

        with self.assertRaises(RuntimeError):
            self.export(self.fmt, self.pages, progress=boom)
        self.assertEqual(os.listdir(self.out_parent), [])

    def test_empty_album_writes_only_album_txt(self):
        res = self.export(self.fmt, [[None]])
        self.assertEqual(res["files"], 0)
        self.assertEqual(os.listdir(res["dir"]), ["album.txt"])


if __name__ == "__main__":
    unittest.main()
