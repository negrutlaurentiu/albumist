"""Draws the Albumist icon with Pillow and writes packaging/icon/albumist.png (1024 px), .icns and .ico.

Motif: two photo prints stacked on a warm paper tile, the front one a small landscape with a terracotta sun
(the single accent colour). Everything is drawn at 2x and scaled down for clean anti-aliased edges.

Run:  python packaging/make_icons.py      (macOS uses `iconutil` for the .icns; elsewhere Pillow writes it)
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageChops, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "icon")
SS = 2  # supersampling factor

PAPER_TOP, PAPER_BOTTOM = (251, 247, 241), (236, 226, 212)
CARD = (255, 253, 250)
SKY_TOP, SKY_BOTTOM = (250, 236, 214), (241, 214, 182)
SUN = (214, 96, 56)  # the accent
HILL_FAR, HILL_NEAR = (176, 150, 128), (122, 98, 82)
BACK_PHOTO_TOP, BACK_PHOTO_BOTTOM = (222, 212, 199), (198, 185, 169)
BACK_HILL = (172, 158, 142)


def vgradient(size, top, bottom):
    w, h = size
    col = Image.new("RGB", (1, h))
    for y in range(h):
        t = y / max(1, h - 1)
        col.putpixel((0, y), tuple(round(a + (b - a) * t) for a, b in zip(top, bottom)))
    return col.resize((w, h))


def rounded_mask(size, radius):
    m = Image.new("L", size, 0)
    ImageDraw.Draw(m).rounded_rectangle((0, 0, size[0] - 1, size[1] - 1), radius=radius, fill=255)
    return m


def shadow(layer, blur, offset, opacity):
    alpha = layer.getchannel("A").point(lambda a: int(a * opacity))
    sh = Image.new("RGBA", layer.size, (60, 40, 25, 0))
    sh.putalpha(alpha)
    sh = sh.filter(ImageFilter.GaussianBlur(blur))
    out = Image.new("RGBA", layer.size, (0, 0, 0, 0))
    out.paste(sh, offset, sh)
    return out


def photo_card(w, h, border, bottom, scene):
    """A white print w x h with a `scene(draw, box)` photo inside its border."""
    card = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    card.paste(Image.new("RGBA", (w, h), CARD + (255,)), (0, 0), rounded_mask((w, h), int(10 * SS)))
    pw, ph = w - 2 * border, h - border - bottom
    photo = scene((pw, ph))
    card.paste(photo, (border, border), rounded_mask((pw, ph), int(4 * SS)))
    return card


def front_scene(size):
    w, h = size
    im = vgradient(size, SKY_TOP, SKY_BOTTOM).convert("RGBA")
    d = ImageDraw.Draw(im)
    r = w * 0.15
    cx, cy = w * 0.68, h * 0.36
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=SUN)
    d.polygon([(-w * 0.1, h), (w * 0.30, h * 0.50), (w * 0.62, h * 0.80), (w * 0.85, h * 0.62), (w * 1.1, h)],
              fill=HILL_FAR)
    d.polygon([(-w * 0.1, h), (w * 0.18, h * 0.72), (w * 0.48, h * 0.92), (w * 0.78, h * 0.70), (w * 1.1, h)],
              fill=HILL_NEAR)
    return im


def back_scene(size):
    w, h = size
    im = vgradient(size, BACK_PHOTO_TOP, BACK_PHOTO_BOTTOM).convert("RGBA")
    d = ImageDraw.Draw(im)
    d.polygon([(-w * 0.1, h), (w * 0.4, h * 0.62), (w * 1.1, h * 0.9), (w * 1.1, h)], fill=BACK_HILL)
    return im


def place(base, layer, center, angle):
    rot = layer.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True)
    pos = (int(center[0] - rot.width / 2), int(center[1] - rot.height / 2))
    full = Image.new("RGBA", base.size, (0, 0, 0, 0))
    full.paste(rot, pos, rot)
    base.alpha_composite(shadow(full, blur=16 * SS, offset=(0, 10 * SS), opacity=0.30))
    base.alpha_composite(full)


def draw_icon(size=1024, margin=0.0977, radius=0.2237):
    """The icon at `size` px. margin/radius are fractions of the size (macOS template: 100 px / 1024, r 185/824)."""
    S = size * SS
    canvas = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    m = round(S * margin)
    tile_size = (S - 2 * m, S - 2 * m)
    tile = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    tile.paste(vgradient(tile_size, PAPER_TOP, PAPER_BOTTOM).convert("RGBA"), (m, m),
               rounded_mask(tile_size, round(tile_size[0] * radius)))
    if margin > 0.02:
        canvas.alpha_composite(shadow(tile, blur=12 * SS, offset=(0, 8 * SS), opacity=0.35))
    canvas.alpha_composite(tile)

    # the cards, sized from the tile so the ICO variant (no margin) keeps the same proportions
    t = tile_size[0]
    cw, chh = round(t * 0.50), round(t * 0.60)
    border, bottom = round(t * 0.035), round(t * 0.11)
    cards = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    place(cards, photo_card(cw, chh, border, bottom, back_scene), (m + t * 0.42, m + t * 0.47), 11)
    place(cards, photo_card(cw, chh, border, bottom, front_scene), (m + t * 0.57, m + t * 0.54), -6)
    # keep the cards inside the tile
    cards.putalpha(ImageChops.multiply(cards.getchannel("A"), tile.getchannel("A")))
    canvas.alpha_composite(cards)
    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def write_icns(png1024: Image.Image, path: str) -> None:
    iconutil = shutil.which("iconutil")
    if sys.platform == "darwin" and iconutil:
        with tempfile.TemporaryDirectory() as tmp:
            iconset = os.path.join(tmp, "albumist.iconset")
            os.mkdir(iconset)
            for pt in (16, 32, 128, 256, 512):
                for scale in (1, 2):
                    px = pt * scale
                    name = f"icon_{pt}x{pt}{'@2x' if scale == 2 else ''}.png"
                    png1024.resize((px, px), Image.Resampling.LANCZOS).save(os.path.join(iconset, name))
            subprocess.run([iconutil, "-c", "icns", iconset, "-o", path], check=True)
    else:
        png1024.save(path, format="ICNS")


def write_web_icons(win: Image.Image) -> list[str]:
    """The same icon for the app's web UI (favicon + header) and the site (logo + favicon). Uses the edge-to-edge
    art, which stays legible at 16-32 px. The web folder is bundled into the app by albumist.spec."""
    root = os.path.dirname(HERE)
    web = os.path.join(root, "app", "albumist", "web")
    site = os.path.join(root, "site", "assets")
    os.makedirs(site, exist_ok=True)
    small = lambda px: win.resize((px, px), Image.Resampling.LANCZOS)  # noqa: E731
    written = []
    for folder, sizes in ((web, (32, 64)), (site, (32, 64, 128))):
        for px in sizes:
            path = os.path.join(folder, f"icon-{px}.png")
            small(px).save(path, optimize=True)
            written.append(os.path.relpath(path, root))
    ico = os.path.join(web, "favicon.ico")
    win.save(ico, format="ICO", sizes=[(16, 16), (32, 32), (48, 48)])
    written.append(os.path.relpath(ico, root))
    return written


def main() -> int:
    os.makedirs(OUT, exist_ok=True)
    mac = draw_icon(1024)
    mac.save(os.path.join(OUT, "albumist.png"))
    write_icns(mac, os.path.join(OUT, "albumist.icns"))
    # Windows draws icons edge to edge: same art with a small margin so it is not tiny in the taskbar
    win = draw_icon(1024, margin=0.02, radius=0.18)
    win.save(os.path.join(OUT, "albumist.ico"), format="ICO",
             sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("wrote", ", ".join(sorted(os.listdir(OUT))))
    print("wrote", ", ".join(write_web_icons(win)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
