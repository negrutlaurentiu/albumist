#!/usr/bin/env python3
"""Write a synthetic photo library to test Albumist with (SPEC §9). No real photos, no personal data.

    python tools/make_sample_photos.py /tmp/albumist-sample --count 120

Every image is a drawn gradient with shapes, an arrow pointing UP (to check orientation handling) and a big label
with its intended date and date source. The library covers: portrait / landscape / square; EXIF DateTimeOriginal;
EXIF orientation 6 and 8 (pixels stored sideways); HEIC with EXIF; PNG / JPEG with only a dated file name; Google
Takeout sidecars (plain, supplemental-metadata, truncated, "(1)" counter); a dated folder; files with only a
modification time; 2 exact duplicates; one 400x300 low-resolution photo; one corrupt file (broken.jpg). Dates span
about 14 months. `--count` is the number of readable image files (at least the fixed special cases).
"""

from __future__ import annotations

import argparse
import json
import os
import random
import shutil
import sys
from datetime import datetime, timedelta

from PIL import Image, ImageDraw, ImageFont

try:
    from pillow_heif import register_heif_opener

    register_heif_opener()
    HEIF = True
except ImportError:  # pragma: no cover - pillow-heif is a declared dependency
    HEIF = False

START = datetime(2023, 8, 1, 9, 0, 0)
SPAN_DAYS = 425  # ~14 months
EXIF_IFD = 0x8769


def _font(size: int):
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Pillow < 10.1: fixed bitmap font
        return ImageFont.load_default()


def draw_photo(w: int, h: int, label: str, sub: str, rng: random.Random) -> Image.Image:
    """An upright synthetic photo: soft 4-corner gradient, a few shapes, an UP arrow and a label."""
    corners = Image.new("RGB", (2, 2))
    for xy in ((0, 0), (1, 0), (0, 1), (1, 1)):
        corners.putpixel(xy, tuple(rng.randint(40, 230) for _ in range(3)))
    img = corners.resize((w, h), Image.Resampling.BILINEAR)
    d = ImageDraw.Draw(img)
    for _ in range(4):
        x0, y0 = rng.randint(0, w - 1), rng.randint(0, h - 1)
        r = rng.randint(min(w, h) // 12, min(w, h) // 4)
        colour = tuple(rng.randint(0, 255) for _ in range(3))
        if rng.random() < 0.5:
            d.ellipse((x0 - r, y0 - r, x0 + r, y0 + r), fill=colour)
        else:
            d.rectangle((x0 - r, y0 - r // 2, x0 + r, y0 + r // 2), fill=colour)
    s = min(w, h)
    cx = w // 2
    d.polygon([(cx, s // 20), (cx - s // 14, s // 20 + s // 9), (cx + s // 14, s // 20 + s // 9)],
              fill=(255, 255, 255), outline=(0, 0, 0))
    big, small = _font(max(14, s // 9)), _font(max(10, s // 18))
    d.text((w / 2, h / 2), label, font=big, anchor="mm", fill=(255, 255, 255),
           stroke_width=max(1, s // 150), stroke_fill=(0, 0, 0))
    d.text((w / 2, h / 2 + s // 7), sub, font=small, anchor="mm", fill=(255, 255, 255),
           stroke_width=max(1, s // 250), stroke_fill=(0, 0, 0))
    return img


def _exif(taken: datetime | None, orientation: int = 1) -> bytes:
    ex = Image.Exif()
    if orientation != 1:
        ex[0x0112] = orientation
    if taken is not None:
        stamp = taken.strftime("%Y:%m:%d %H:%M:%S")
        ex[0x0132] = stamp
        ex.get_ifd(EXIF_IFD)[0x9003] = stamp
        ex.get_ifd(EXIF_IFD)[0x9004] = stamp
    return ex.tobytes()


def _local_epoch(dt: datetime) -> int:
    """Unix seconds of a LOCAL naive time (what Takeout's UTC timestamp converts back to on this machine)."""
    return int(dt.timestamp())


def _set_mtime(path: str, dt: datetime) -> None:
    ts = dt.timestamp()
    os.utime(path, (ts, ts))


def make_sample(dest: str, count: int = 120, seed: int = 7, long_side: int = 1500, force: bool = False) -> list[dict]:
    """Write the library into `dest`; returns one record per file: rel, kind, expected source and date."""
    if os.path.isdir(dest) and os.listdir(dest) and not force:
        raise FileExistsError(f"{dest} is not empty (use --force to write into it anyway)")
    os.makedirs(dest, exist_ok=True)
    rng = random.Random(seed)
    short = long_side * 2 // 3
    shapes = {"landscape": (long_side, short), "portrait": (short, long_side),
              "square": (long_side * 4 // 5, long_side * 4 // 5)}
    records: list[dict] = []

    def when() -> datetime:  # a random moment in the ~14-month span
        return START + timedelta(seconds=rng.randint(0, SPAN_DAYS * 86400))

    def path_of(rel: str) -> str:
        p = os.path.join(dest, *rel.split("/"))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        return p

    def add(rel, kind, source, taken):
        records.append({"rel": rel, "kind": kind, "source": source,
                        "taken": taken.isoformat(timespec="seconds") if taken else None})

    def jpeg(rel, shape, taken, *, exif=True, orientation=1, source="exif", kind=None, size=None, label=None):
        w, h = size or shapes[shape]
        upright = draw_photo(w, h, label or (taken.strftime("%Y-%m-%d %H:%M") if taken else "?"), source, rng)
        stored = upright
        if orientation == 6:      # viewer turns it 90° clockwise, so store it turned 90° counter-clockwise
            stored = upright.transpose(Image.Transpose.ROTATE_90)
        elif orientation == 8:
            stored = upright.transpose(Image.Transpose.ROTATE_270)
        p = path_of(rel)
        kwargs = {"exif": _exif(taken, orientation)} if exif else {}
        stored.save(p, "JPEG", quality=85, **kwargs)
        add(rel, kind or shape, source, taken)
        return p

    # --- fixed special cases --------------------------------------------------------------------------------
    jpeg("Camera/IMG_0601.jpg", "portrait", when(), orientation=6, kind="orientation-6")
    jpeg("Camera/IMG_0602.jpg", "portrait", when(), orientation=8, kind="orientation-8")
    jpeg("Camera/IMG_0400.jpg", "landscape", when(), size=(400, 300), kind="low-res")
    jpeg("Camera/IMG_0500.jpg", "square", when())
    if HEIF:
        for i, shape in enumerate(("portrait", "landscape")):
            taken = when()
            rel = f"Phone/IMG_070{i}.HEIC"
            w, h = shapes[shape]
            draw_photo(w, h, taken.strftime("%Y-%m-%d %H:%M"), "heic exif", rng).save(
                path_of(rel), "HEIF", quality=60, exif=_exif(taken))
            add(rel, "heic", "exif", taken)

    named = [
        ("Phone/IMG_20240315_101500.png", datetime(2024, 3, 15, 10, 15, 0), "landscape"),
        ("WhatsApp Images/IMG-20240316-WA0003.jpg", datetime(2024, 3, 16, 12, 0, 0), "portrait"),
        ("Screenshots/Screenshot 2024-03-17 at 18.48.07.png", datetime(2024, 3, 17, 18, 48, 7), "portrait"),
        ("Phone/PXL_20231105_143012345.jpg", datetime(2023, 11, 5, 14, 30, 12), "landscape"),
    ]
    for rel, taken, shape in named:
        w, h = shapes[shape]
        img = draw_photo(w, h, taken.strftime("%Y-%m-%d %H:%M"), "file name", rng)
        img.save(path_of(rel), "PNG" if rel.endswith(".png") else "JPEG", **({} if rel.endswith(".png") else {"quality": 85}))
        add(rel, "filename", "filename", taken)

    long_name = "Holiday_photo_with_a_really_long_descriptive_name_01.jpg"
    sidecars = [
        ("IMG_5001.jpg", "IMG_5001.jpg.json"),
        ("IMG_5002.jpg", "IMG_5002.jpg.supplemental-metadata.json"),
        ("IMG_5004.jpg", "IMG_5004.jpg.supplemental-metad.json"),
        (long_name, long_name[:46] + ".json"),
        ("IMG_5003(1).jpg", "IMG_5003.jpg(1).json"),
    ]
    for name, side in sidecars:
        taken = when()
        rel = f"Takeout/Google Photos/{name}"
        jpeg(rel, rng.choice(["landscape", "portrait"]), taken, exif=False, source="sidecar", kind="sidecar")
        meta = {"title": name, "photoTakenTime": {"timestamp": str(_local_epoch(taken)), "formatted": ""}}
        with open(path_of(f"Takeout/Google Photos/{side}"), "w", encoding="utf-8") as fh:
            json.dump(meta, fh)

    folder_day = datetime(2023, 8, 15, 12, 0, 0)
    for i in range(6):
        jpeg(f"2023 - 08 - Mare/DSC_{101 + i:04d}.jpg", rng.choice(["landscape", "landscape", "portrait"]), None,
             exif=False, source="folder", kind="folder", label="2023-08 (folder)")
        records[-1]["taken"] = folder_day.isoformat(timespec="seconds")

    for i in range(3):
        moment = when().replace(microsecond=0)
        p = jpeg(f"Diverse/scan_{i + 1:03d}.jpg", "landscape", None, exif=False, source="file", kind="mtime",
                 label=moment.strftime("%Y-%m-%d %H:%M"))
        _set_mtime(p, moment)
        records[-1]["taken"] = moment.isoformat(timespec="seconds")

    # --- the regular camera roll ----------------------------------------------------------------------------
    regular = max(0, count - len(records) - 2)  # 2 more files come as duplicates below
    for i in range(regular):
        shape = rng.choices(["landscape", "portrait", "square"], weights=[6, 3, 1])[0]
        jpeg(f"Camera/IMG_{1000 + i:04d}.jpg", shape, when())

    # --- 2 exact duplicates (byte copies in another folder) -------------------------------------------------
    originals = [r for r in records if r["rel"].startswith("Camera/IMG_1")][:2] or records[:2]
    for r in originals:
        rel = "Copies/" + r["rel"].rsplit("/", 1)[1]
        shutil.copyfile(path_of(r["rel"]), path_of(rel))
        records.append(dict(r, rel=rel, kind="duplicate", duplicate_of=r["rel"]))

    # --- one corrupt file: must be skipped (with a logged warning), never crash a scan ---------------------
    with open(path_of("Camera/broken.jpg"), "wb") as fh:
        fh.write(b"this is not an image, just junk bytes\n" * 64)
    records.append({"rel": "Camera/broken.jpg", "kind": "corrupt", "source": None, "taken": None})
    return records


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Write a synthetic photo library for testing Albumist.")
    ap.add_argument("dest", help="folder to write into (created; must be empty unless --force)")
    ap.add_argument("--count", type=int, default=120, help="number of readable image files (default 120)")
    ap.add_argument("--seed", type=int, default=7, help="random seed (same seed = same library)")
    ap.add_argument("--long-side", type=int, default=1500, help="pixels on the long side of a regular photo")
    ap.add_argument("--force", action="store_true", help="write into a non-empty folder")
    args = ap.parse_args(argv)
    if args.count < 1 or not 200 <= args.long_side <= 8000:
        ap.error("--count must be >= 1 and --long-side between 200 and 8000")
    try:
        records = make_sample(args.dest, args.count, args.seed, args.long_side, args.force)
    except FileExistsError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    kinds: dict[str, int] = {}
    for r in records:
        kinds[r["kind"]] = kinds.get(r["kind"], 0) + 1
    print(f"wrote {len(records)} files to {args.dest}: " + ", ".join(f"{k} {v}" for k, v in sorted(kinds.items())))
    if not HEIF:
        print("note: pillow-heif missing, no HEIC files written", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
