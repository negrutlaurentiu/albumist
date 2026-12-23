"""Draws the Android launcher icon from the desktop icon's own art (packaging/make_icons.py), so the two never drift.

Android 8+ icons are adaptive: a background layer (app/src/main/res/drawable/ic_launcher_background.xml, the paper
gradient) and a foreground layer, the two photo prints, written here as PNGs per screen density. The launcher masks
the 108 dp layers to a circle, squircle or square, so the prints are kept inside the central 66 dp.

Run from the repository root with the desktop app's Python (Pillow):
    python mobile/android/make_icons.py
"""

from __future__ import annotations

import importlib.util
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
RES = os.path.join(HERE, "app", "src", "main", "res")
DENSITIES = {"mdpi": 1.0, "hdpi": 1.5, "xhdpi": 2.0, "xxhdpi": 3.0, "xxxhdpi": 4.0}
LAYER_DP = 108
ART = 0.60  # the print pair's tile, as a fraction of the layer: stays inside the 66 dp safe circle


def desktop_icons():
    spec = importlib.util.spec_from_file_location("albumist_make_icons", os.path.join(ROOT, "packaging", "make_icons.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def foreground(mk, size: int):
    """The two prints of the desktop icon on a transparent layer of size x size px."""
    from PIL import Image

    ss = mk.SS
    s = size * ss
    t = round(s * ART)
    m = (s - t) / 2
    cw, ch = round(t * 0.50), round(t * 0.60)
    border, bottom = round(t * 0.035), round(t * 0.11)
    layer = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    mk.place(layer, mk.photo_card(cw, ch, border, bottom, mk.back_scene), (m + t * 0.42, m + t * 0.47), 11)
    mk.place(layer, mk.photo_card(cw, ch, border, bottom, mk.front_scene), (m + t * 0.57, m + t * 0.54), -6)
    return layer.resize((size, size), Image.Resampling.LANCZOS)


def monochrome(mk, size: int):
    """The themed-icon layer (Android 13+ tints it): the prints' frames, hills and sun, with the skies cut out."""
    from PIL import Image

    key = (0, 255, 0)
    names = ("SKY_TOP", "SKY_BOTTOM", "BACK_PHOTO_TOP", "BACK_PHOTO_BOTTOM")
    saved = {n: getattr(mk, n) for n in names + ("shadow",)}
    try:
        for n in names:
            setattr(mk, n, key)
        mk.shadow = lambda layer, **_: Image.new("RGBA", layer.size, (0, 0, 0, 0))
        art = foreground(mk, size * mk.SS)
    finally:
        for n, v in saved.items():
            setattr(mk, n, v)
    # the key colour becomes transparent; edges blended with it keep a proportional alpha
    far = sum((a - b) ** 2 for a, b in zip((255, 255, 255), key)) ** 0.5
    out = Image.new("RGBA", art.size, (0, 0, 0, 0))
    src, dst = art.load(), out.load()
    for y in range(art.height):
        for x in range(art.width):
            r, g, b, a = src[x, y]
            d = ((r - key[0]) ** 2 + (g - key[1]) ** 2 + (b - key[2]) ** 2) ** 0.5
            dst[x, y] = (0, 0, 0, round(a * min(1.0, d / far)))
    return out.resize((size, size), Image.Resampling.LANCZOS)


def main() -> int:
    mk = desktop_icons()
    written = []
    for name, scale in DENSITIES.items():
        folder = os.path.join(RES, f"mipmap-{name}")
        os.makedirs(folder, exist_ok=True)
        px = round(LAYER_DP * scale)
        for layer, draw in (("foreground", foreground), ("monochrome", monochrome)):
            path = os.path.join(folder, f"ic_launcher_{layer}.png")
            draw(mk, px).save(path, optimize=True)
            written.append(os.path.relpath(path, ROOT))
    print("wrote", ", ".join(written))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
