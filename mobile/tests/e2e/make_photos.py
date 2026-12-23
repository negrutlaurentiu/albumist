"""Synthetic photos for the phone end-to-end walk (mobile/tests/e2e/run.mjs). Writes into the folder given as argv[1]
and prints a JSON manifest of what each file should become in the app.

Kinds, all made here (no real photo is used):
- 18 camera JPEGs (1600x1200 / 1200x1600) with EXIF DateTimeOriginal, three of them with Orientation 6 or 3;
- one 4000x3000 JPEG with Orientation 6: stored as an upright 2250x3000 master (long edge 3000);
- a WhatsApp JPEG without EXIF (dated from its name) and an exact copy of a camera JPEG under another name (a
  duplicate);
- two PNGs: a dated screenshot name, and an undated name (dated from the file time, "uncertain");
- a real HEIC (pillow-heif, HEVC): desktop Chrome cannot decode it, so it stays as a placeholder with its EXIF date;
- a damaged JPEG (header only): skipped and reported.
Needs Pillow and pillow-heif (app/requirements.txt)."""
import json
import os
import random
import shutil
import sys

from PIL import Image, ImageDraw

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
rnd = random.Random(23)
PALETTES = [((214, 150, 112), (120, 160, 190)), ((90, 140, 110), (230, 210, 160)), ((60, 90, 150), (240, 180, 90)),
            ((180, 80, 90), (250, 220, 200)), ((70, 70, 80), (200, 200, 210)), ((150, 120, 200), (90, 60, 40))]
manifest = []


def scene(w, h, i, mark_top=True):
    """A landscape with a white block in the top-left corner (so a wrong rotation shows) and a number."""
    sky, ground = PALETTES[i % len(PALETTES)]
    im = Image.new("RGB", (w, h), sky)
    d = ImageDraw.Draw(im)
    r = min(w, h) // 9
    cx, cy = int(w * (0.2 + rnd.random() * 0.6)), int(h * 0.3)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(250, 235, 190))
    d.polygon([(0, h * 0.75), (w * 0.35, h * 0.5), (w * 0.55, h * 0.68), (w * 0.75, h * 0.55), (w, h * 0.78), (w, h),
               (0, h)], fill=ground)
    if mark_top:
        d.rectangle([0, 0, w * 0.25, h * 0.12], fill=(255, 255, 255))
    d.text((w * 0.03, h * 0.03), str(i + 1), fill=(20, 20, 20))
    return im


def exif_for(stamp, orientation=1):
    exif = Image.Exif()
    exif[0x0132] = stamp
    exif[0x010F] = "SynthCam"
    exif[0x0110] = "Model 7"
    if orientation != 1:
        exif[0x0112] = orientation
    exif.get_ifd(0x8769)[0x9003] = stamp
    return exif


def add(name, **facts):
    manifest.append({"name": name, **facts})


# 18 camera JPEGs, July 2024, two per day; three carry a rotation in EXIF
for i in range(18):
    day, hour = 1 + i // 2, 9 + (i % 2) * 6
    stamp = f"2024:07:{day:02d} {hour:02d}:15:00"
    orientation = {4: 6, 9: 3, 13: 6}.get(i, 1)
    portrait = i % 3 == 0
    w, h = (1200, 1600) if portrait else (1600, 1200)
    upright = (w, h)
    if orientation == 6:  # stored turned a quarter to the left; a viewer turns it right to show it upright
        img = scene(w, h, i).rotate(90, expand=True)
    elif orientation == 3:  # stored upside down
        img = scene(w, h, i).rotate(180)
    else:
        img = scene(w, h, i)
    name = f"IMG_202407{day:02d}_{hour:02d}1500.jpg"
    img.save(os.path.join(out, name), "JPEG", quality=84, exif=exif_for(stamp, orientation))
    add(name, kind="jpeg", taken=stamp.replace(":", "-", 2).replace(" ", "T"), source="exif", upright=list(upright),
        orientation=orientation)

# a 12 MP photo, Orientation 6: the master is scaled to a 3000 px long edge and turned upright
big = scene(3000, 4000, 30).rotate(90, expand=True)  # 4000x3000 pixels, meant as 3000x4000 upright
big.save(os.path.join(out, "IMG_20240712_190000.jpg"), "JPEG", quality=86,
         exif=exif_for("2024:07:12 19:00:00", 6))
add("IMG_20240712_190000.jpg", kind="jpeg", taken="2024-07-12T19:00:00", source="exif", upright=[2250, 3000],
    orientation=6, master_scaled=True)

# WhatsApp: no EXIF, dated from the name
scene(1280, 960, 40).save(os.path.join(out, "IMG-20240716-WA0003.jpg"), "JPEG", quality=80)
add("IMG-20240716-WA0003.jpg", kind="jpeg", taken_day="2024-07-16", source="filename", upright=[1280, 960])

# an exact copy of the first camera photo under another name: a duplicate
shutil.copyfile(os.path.join(out, "IMG_20240701_091500.jpg"), os.path.join(out, "IMG_20240701_091500 (1).jpg"))
add("IMG_20240701_091500 (1).jpg", kind="jpeg", duplicate_of="IMG_20240701_091500.jpg")

# PNGs: a screenshot name with a date, and a name without one
scene(1080, 2340, 50).save(os.path.join(out, "Screenshot_20240717-101112.png"), "PNG")
add("Screenshot_20240717-101112.png", kind="png", taken="2024-07-17T10:11:12", source="filename", upright=[1080, 2340])
scene(900, 900, 51).save(os.path.join(out, "harta drumului.png"), "PNG")
add("harta drumului.png", kind="png", source="file", upright=[900, 900])

# a real HEIC with an EXIF date (HEVC: desktop Chrome cannot decode it)
try:
    import pillow_heif

    pillow_heif.register_heif_opener()
    heic = scene(1600, 1200, 60)
    heic.save(os.path.join(out, "IMG_20240718_120000.heic"), "HEIF", quality=70,
              exif=exif_for("2024:07:18 12:00:00").tobytes())
    add("IMG_20240718_120000.heic", kind="heic", taken="2024-07-18T12:00:00", source="exif")
except ImportError:
    print("pillow-heif missing: no HEIC made", file=sys.stderr)

# a damaged JPEG: a start-of-image marker and nothing usable
with open(os.path.join(out, "IMG_20240719_080000.jpg"), "wb") as fh:
    fh.write(b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + bytes(40))
add("IMG_20240719_080000.jpg", kind="damaged")

print(json.dumps(manifest))
