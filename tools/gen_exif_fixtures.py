#!/usr/bin/env python3
"""Synthetic JPEG and HEIC files for the phone's EXIF reader (mobile/app/core/exif.js), with the values the desktop
reads from them (Pillow / pillow-heif + dates.py), so the reader is tested against the desktop's own results.

Writes mobile/tests/fixtures/exif/<name>.jpg|.heic and expected.json. Every picture is a flat synthetic colour.

Usage (repository root, with the app's Python: Pillow and pillow-heif):
  python tools/gen_exif_fixtures.py [--out mobile/tests/fixtures/exif]

expected.json, one entry per file:
  file, kind ("jpeg" | "heic"), note, bytes (file size)
  stored      [w, h] as encoded (JPEG SOF, HEIC ispe)
  upright     [w, h] after the EXIF orientation (JPEG) or the irot box (HEIC): the w/h the desktop index stores
  orientation the EXIF Orientation tag as stored in the file (null when absent)
  irot        HEIC rotation box: anticlockwise quarter turns 0..3 (null when absent; always null for JPEG)
  clap        HEIC clean-aperture crop [w, h] applied before irot (null when absent; null for JPEG)
  exif        {dates: [DateTimeOriginal (Exif IFD), DateTimeDigitized (Exif IFD), DateTimeOriginal (IFD0),
               DateTime (IFD0)], make, model, gps, offsetTime}: raw strings as Pillow returns them (latin-1
               decoded, one trailing NUL dropped), null when absent; this is what dates.js takes as `exif`
  tiff_offset byte offset of the TIFF header ("II"/"MM") in the file, null without EXIF
  beyond_256k true when the EXIF block starts after the first 256 KB (the reader needs its one ranged slice)
  broken      true when the EXIF block is damaged; the values are what Pillow still recovers from it
  taken       dates.taken_from_exif -> [y, mo, d, h, mi, s] | null (plausibility clock: "today")
  info        dates.exif_info -> {raw, camera, make, phone}
"""

from __future__ import annotations

import argparse
import io
import warnings
import json
import struct
import sys
from datetime import date, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))

import PIL  # noqa: E402
from PIL import Image, ImageOps  # noqa: E402

from albumist import dates  # noqa: E402

try:
    import pillow_heif  # noqa: E402

    pillow_heif.register_heif_opener()
except ImportError:  # pragma: no cover - pillow-heif is in app/requirements.txt
    pillow_heif = None

TODAY = (2026, 6, 15)


class _FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(*TODAY, 12, 0, 0)


dates.datetime = _FixedDatetime  # the same clock as tools/gen_parity_cases.py

KB256 = 256 * 1024
MAKE, MODEL, ORIENTATION, DATETIME = 0x010F, 0x0110, 0x0112, 0x0132


# ---------------------------------------------------------------- EXIF blocks

def tiff(endian="<", make=None, model=None, orientation=None, base=None, ifd0_original=None, original=None,
         digitized=None, offset=None, gps=False) -> bytes:
    ex = Image.Exif()
    ex.endian = endian
    for tag, value in ((MAKE, make), (MODEL, model), (ORIENTATION, orientation), (DATETIME, base),
                       (dates.TAG_DATETIME_ORIGINAL, ifd0_original)):
        if value is not None:
            ex[tag] = value
    sub = {k: v for k, v in ((dates.TAG_DATETIME_ORIGINAL, original), (dates.TAG_DATETIME_DIGITIZED, digitized),
                             (dates.TAG_OFFSET_TIME_ORIGINAL, offset)) if v is not None}
    if sub:
        ifd = ex.get_ifd(dates.EXIF_IFD)
        ifd.update(sub)
    if gps:
        ex.get_ifd(dates.GPS_IFD)[0] = b"\x02\x03\x00\x00"
    data = ex.tobytes()
    if data.startswith(b"Exif\x00\x00"):
        data = data[6:]
    return data


def segment(marker: int, payload: bytes) -> bytes:
    if len(payload) + 2 > 0xFFFF:
        raise ValueError("JPEG segment too long")
    return bytes([0xFF, marker]) + struct.pack(">H", len(payload) + 2) + payload


def jpeg(size=(40, 30), colour=(120, 140, 160), exif_tiff: bytes | None = None, before: list[bytes] = (),
         progressive=False) -> bytes:
    """A JPEG with the given APPn segments right after SOI, then the EXIF APP1 (if any)."""
    buf = io.BytesIO()
    Image.new("RGB", size, colour).save(buf, "JPEG", quality=70, progressive=progressive)
    raw = buf.getvalue()
    assert raw[:2] == b"\xff\xd8"
    app1 = segment(0xE1, b"Exif\x00\x00" + exif_tiff) if exif_tiff is not None else b""
    return raw[:2] + b"".join(before) + app1 + raw[2:]


# ---------------------------------------------------------------- HEIC re-muxing

def _boxes(b: bytes, off: int, end: int):
    while off + 8 <= end:
        size, typ = struct.unpack(">I4s", b[off:off + 8])
        hdr = 8
        if size == 1:
            size = struct.unpack(">Q", b[off + 8:off + 16])[0]
            hdr = 16
        elif size == 0:
            size = end - off
        yield typ.decode("latin-1"), off, hdr, size
        off += size


def _box(typ: str, payload: bytes) -> bytes:
    return struct.pack(">I4s", 8 + len(payload), typ.encode("latin-1")) + payload


def _uint(b: bytes, pos: int, n: int) -> tuple[int, int]:
    return (int.from_bytes(b[pos:pos + n], "big") if n else 0), pos + n


def _parse_iloc(p: bytes) -> list[dict]:
    version = p[0]
    offset_size, length_size = p[4] >> 4, p[4] & 15
    base_size = p[5] >> 4
    index_size = p[5] & 15 if version in (1, 2) else 0
    count, pos = _uint(p, 6, 2 if version < 2 else 4)
    items = []
    for _ in range(count):
        item_id, pos = _uint(p, pos, 2 if version < 2 else 4)
        if version in (1, 2):
            _cm, pos = _uint(p, pos, 2)
        _dref, pos = _uint(p, pos, 2)
        base, pos = _uint(p, pos, base_size)
        n, pos = _uint(p, pos, 2)
        extents = []
        for _ in range(n):
            if index_size:
                _, pos = _uint(p, pos, index_size)
            off, pos = _uint(p, pos, offset_size)
            length, pos = _uint(p, pos, length_size)
            extents.append((base + off, length))
        items.append({"id": item_id, "extents": extents})
    return items


def _build_iloc(items: list[dict], version: int, offset_size: int, length_size: int, base_size: int,
                base: int) -> bytes:
    out = bytes([version, 0, 0, 0, (offset_size << 4) | length_size, base_size << 4])
    out += len(items).to_bytes(2 if version < 2 else 4, "big")
    for it in items:
        out += it["id"].to_bytes(2 if version < 2 else 4, "big")
        if version in (1, 2):
            out += (0).to_bytes(2, "big")  # construction_method 0: file offsets
        out += (0).to_bytes(2, "big")      # data_reference_index 0: this file
        out += base.to_bytes(base_size, "big") if base_size else b""
        out += len(it["extents"]).to_bytes(2, "big")
        for off, length in it["extents"]:
            out += (off - base).to_bytes(offset_size, "big") + length.to_bytes(length_size, "big")
    return _box("iloc", out)


def remux_heic(data: bytes, *, pad: int = 0, version: int = 0, offset_size: int = 4, length_size: int = 4,
               base_size: int = 0) -> bytes:
    """The same HEIC with a `free` box of `pad` bytes before mdat and the iloc box rewritten in another layout."""
    top = {t: (off, hdr, size) for t, off, hdr, size in _boxes(data, 0, len(data))}
    m_off, m_hdr, m_size = top["meta"]
    d_off, d_hdr, d_size = top["mdat"]
    ftyp = data[top["ftyp"][0]:top["ftyp"][0] + top["ftyp"][2]]
    children, items = [], None
    for t, off, hdr, size in _boxes(data, m_off + m_hdr + 4, m_off + m_size):
        raw = data[off:off + size]
        if t == "iloc":
            items = _parse_iloc(raw[hdr:])
        children.append((t, raw))
    old_payload = d_off + d_hdr

    def build(base):
        iloc = _build_iloc(items, version, offset_size, length_size, base_size, base)
        body = data[m_off + m_hdr:m_off + m_hdr + 4] + b"".join(iloc if t == "iloc" else raw for t, raw in children)
        return _box("meta", body)

    meta_len = len(build(0))
    free = _box("free", b"\x00" * pad) if pad else b""
    new_payload = len(ftyp) + meta_len + len(free) + 8
    for it in items:
        it["extents"] = [(off - old_payload + new_payload, length) for off, length in it["extents"]]
    meta = build(new_payload if base_size else 0)
    assert len(meta) == meta_len
    return ftyp + meta + free + _box("mdat", data[old_payload:d_off + d_size])


def heic(size=(64, 48), colour=(10, 200, 30), exif_tiff: bytes | None = None) -> bytes:
    buf = io.BytesIO()
    kwargs = {"exif": b"Exif\x00\x00" + exif_tiff} if exif_tiff is not None else {}
    Image.new("RGB", size, colour).save(buf, "HEIF", quality=50, **kwargs)
    return buf.getvalue()


def heic_facts(data: bytes) -> dict:
    """ispe, irot and where the Exif item's TIFF header is, read from the boxes."""
    top = {t: (off, hdr, size) for t, off, hdr, size in _boxes(data, 0, len(data))}
    m_off, m_hdr, m_size = top["meta"]
    out = {"stored": None, "irot": None, "clap": None, "tiff_offset": None}
    exif_ids, items = set(), []
    for t, off, hdr, size in _boxes(data, m_off + m_hdr + 4, m_off + m_size):
        if t == "iloc":
            items = _parse_iloc(data[off + hdr:off + size])
        elif t == "iinf":
            p = off + hdr
            version = data[p]
            pos = p + 4 + (2 if version == 0 else 4)
            for t2, o2, h2, s2 in _boxes(data, pos, off + size):
                v2 = data[o2 + h2]
                q = o2 + h2 + 4
                item_id, q = _uint(data, q, 2 if v2 < 3 else 4)
                q += 2  # protection index
                if data[q:q + 4] == b"Exif":
                    exif_ids.add(item_id)
        elif t == "iprp":
            for t2, o2, h2, s2 in _boxes(data, off + hdr, off + size):
                if t2 != "ipco":
                    continue
                for t3, o3, h3, s3 in _boxes(data, o2 + h2, o2 + s2):
                    if t3 == "ispe":
                        out["stored"] = list(struct.unpack(">II", data[o3 + h3 + 4:o3 + h3 + 12]))
                    elif t3 == "irot":
                        out["irot"] = data[o3 + h3] & 3
                    elif t3 == "clap":  # clean aperture: the picture is this crop of the coded ispe size
                        wn, wd, hn, hd = struct.unpack(">IIII", data[o3 + h3:o3 + h3 + 16])
                        out["clap"] = [wn // wd, hn // hd]
    for it in items:
        if it["id"] in exif_ids and it["extents"]:
            start = it["extents"][0][0]
            skip = int.from_bytes(data[start:start + 4], "big")
            out["tiff_offset"] = start + 4 + skip
    return out


# ---------------------------------------------------------------- expected values

def _raw(v):
    if v is None or isinstance(v, str):
        return v
    if isinstance(v, bytes):
        return v.decode("latin-1")
    return str(v)


def _dt(v):
    return None if v is None else [v.year, v.month, v.day, v.hour, v.minute, v.second]


def pillow_view(path: Path) -> dict:
    with Image.open(path) as img:
        exif, sub = dates._exif_blocks(img)
        try:
            gps = exif.get_ifd(dates.GPS_IFD) if exif else {}
        except Exception:  # noqa: BLE001 - a broken GPS IFD reads as none, as in dates.exif_info
            gps = {}
        values = dates._exif_dates(exif, sub) if exif else (None,) * 4
        info = dates.exif_info(img)
        return {
            "upright": list(ImageOps.exif_transpose(img).size) if img.format == "JPEG" else list(img.size),
            "exif": {"dates": [_raw(v) for v in values], "make": _raw(exif.get(MAKE)) if exif else None,
                     "model": _raw(exif.get(MODEL)) if exif else None, "gps": bool(gps),
                     "offsetTime": _raw(sub.get(dates.TAG_OFFSET_TIME_ORIGINAL)) if sub else None},
            "taken": _dt(dates.taken_from_exif(img)),
            "info": {"raw": _dt(info["raw"]), "camera": info["camera"], "make": info["make"], "phone": info["phone"]},
        }


def jpeg_facts(data: bytes) -> dict:
    """SOF dimensions, the EXIF orientation as stored, and where the TIFF header is."""
    pos, out = 2, {"stored": None, "tiff_offset": None, "orientation": None}
    while pos + 4 <= len(data):
        if data[pos] != 0xFF:
            break
        marker = data[pos + 1]
        length = struct.unpack(">H", data[pos + 2:pos + 4])[0]
        body = data[pos + 4:pos + 2 + length]
        if marker == 0xE1 and body[:6] == b"Exif\x00\x00" and out["tiff_offset"] is None:
            out["tiff_offset"] = pos + 10
            t = body[6:]
            if len(t) >= 8:
                ex = Image.Exif()
                try:
                    ex.load(b"Exif\x00\x00" + t)
                    out["orientation"] = ex.get(ORIENTATION)
                except Exception:  # noqa: BLE001 - a broken block: no orientation
                    out["orientation"] = None
        if marker in (0xC0, 0xC1, 0xC2):
            h, w = struct.unpack(">HH", body[1:5])
            out["stored"] = [w, h]
            break
        if marker == 0xDA:
            break
        pos += 2 + length
    return out


def heic_orientation(data: bytes, tiff_offset: int | None):
    if tiff_offset is None:
        return None
    ex = Image.Exif()
    try:
        ex.load(b"Exif\x00\x00" + data[tiff_offset:tiff_offset + 65536])
    except Exception:  # noqa: BLE001
        return None
    return ex.get(ORIENTATION)


# ---------------------------------------------------------------- the fixtures

def fixtures() -> list[tuple[str, str, bytes, dict]]:
    """(file name, note, bytes, flags)."""
    out = []
    full = dict(make="Apple", model="iPhone 12", base="2024:07:14 10:22:35", original="2024:07:14 10:22:31",
                digitized="2024:07:14 10:22:32", offset="+03:00", gps=True)
    out.append(("le-full.jpg", "little-endian TIFF, IFD0 + Exif IFD + GPS IFD, orientation 6 (turned 90° clockwise)",
                jpeg(exif_tiff=tiff("<", orientation=6, **full)), {}))
    out.append(("be-full.jpg", "big-endian TIFF (MM), orientation 3",
                jpeg(exif_tiff=tiff(">", orientation=3, make="Canon", model="Canon EOS 5D", base="2019:01:02 03:04:05",
                                    original="2019:01:02 03:04:01", digitized="2019:01:02 03:04:02")), {}))
    out.append(("be-orient8.jpg", "big-endian, orientation 8, no dates",
                jpeg(size=(48, 20), exif_tiff=tiff(">", orientation=8, make="NIKON CORPORATION", model="NIKON D3200")),
                {}))
    out.append(("no-exif-ifd.jpg", "IFD0 only (Make, Model, DateTime): no Exif sub-IFD",
                jpeg(exif_tiff=tiff("<", make="FUJIFILM", model="FinePix S2980", base="2012:08:09 10:11:12")), {}))
    out.append(("no-exif.jpg", "no APP1 at all", jpeg(), {}))
    out.append(("ifd0-original.jpg", "DateTimeOriginal stored in IFD0 (some scanners), Exif IFD without dates",
                jpeg(exif_tiff=tiff("<", ifd0_original="2001:02:03 04:05:06", offset="+01:00")), {}))
    out.append(("odd-dates.jpg", "reset clock in DateTimeOriginal, subseconds and a zone in DateTimeDigitized",
                jpeg(exif_tiff=tiff(">", original="0000:00:00 00:00:00", digitized="2023-05-06 07:08:09.123+02:00",
                                    make="samsung", model="SM-G991B")), {}))
    out.append(("reset-clock.jpg", "a camera with a reset clock (1980), a compact camera from a phone maker",
                jpeg(exif_tiff=tiff("<", original="1980:01:01 00:00:00", make="SAMSUNG", model="Digimax S600")), {}))
    utf8 = "Ăpple Ș".encode("utf-8")
    t = tiff("<", make="#" * len(utf8), model="iPhone", original="2020:02:02 02:02:02").replace(b"#" * len(utf8), utf8)
    out.append(("utf8-make.jpg", "UTF-8 bytes in an ASCII Make tag: Pillow decodes ASCII tags as latin-1",
                jpeg(exif_tiff=t), {}))
    xmp = segment(0xE1, b"http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta xmlns:x='adobe:ns:meta/'/>")
    junk = segment(0xE2, b"JUNK\x00" + bytes(2000))
    out.append(("app-before.jpg", "an APP2 and an XMP APP1 before the EXIF APP1",
                jpeg(exif_tiff=tiff("<", original="2018:06:07 08:09:10", make="Xiaomi", model="Redmi 9"),
                     before=[junk, xmp]), {}))
    big = [segment(0xE2, b"JUNK\x00" + bytes(60000)) for _ in range(5)]
    out.append(("exif-beyond-256k.jpg", "five 60 KB APP2 segments first: the EXIF APP1 starts after 256 KB",
                jpeg(exif_tiff=tiff("<", original="2017:05:04 03:02:01"), before=big), {}))
    out.append(("progressive.jpg", "progressive JPEG (SOF2), orientation 5",
                jpeg(size=(36, 24), progressive=True,
                     exif_tiff=tiff("<", orientation=5, original="2016:01:01 00:00:00")), {}))
    # damaged blocks: the Exif IFD pointer leads past the block; an IFD0 cut short
    t = bytearray(tiff("<", base="2015:05:05 05:05:05", original="2015:05:05 05:05:01", make="Canon", model="X"))
    ex_ptr = _find_tag(bytes(t), dates.EXIF_IFD, "<")
    struct.pack_into("<I", t, ex_ptr + 8, len(t) + 5000)
    out.append(("bad-exif-pointer.jpg", "the Exif IFD pointer points past the end: IFD0's DateTime still counts",
                jpeg(exif_tiff=bytes(t)), {"broken": True}))
    t = tiff(">", base="2014:04:04 04:04:04", make="Canon", model="Canon PowerShot A480", orientation=6)
    out.append(("truncated-ifd0.jpg", "the APP1 ends in the middle of IFD0's entries",
                jpeg(exif_tiff=t[:8 + 2 + 12 * 2]), {"broken": True}))
    out.append(("tiny-app1.jpg", "an EXIF APP1 with only the TIFF header", jpeg(exif_tiff=b"II*\x00\x08\x00\x00\x00"),
                {"broken": True}))
    if pillow_heif is not None:
        h_exif = tiff("<", make="Apple", model="iPhone 13", original="2024:03:01 08:09:10",
                      digitized="2024:03:01 08:09:11", offset="+02:00", gps=True)
        out.append(("heic-o1.heic", "HEIC from pillow-heif, orientation 1, iloc version 0",
                    heic(exif_tiff=h_exif), {}))
        for o, note in ((6, "irot 3 (a quarter turn clockwise)"), (3, "irot 2"), (8, "irot 1")):
            out.append((f"heic-o{o}.heic", f"HEIC with EXIF orientation {o}: pillow-heif writes {note}",
                        heic(exif_tiff=tiff(">", orientation=o, make="Apple", model="iPhone 13",
                                            original=f"2023:0{o}:01 12:00:00")), {}))
        out.append(("heic-noexif.heic", "HEIC without an Exif item", heic(), {}))
        out.append(("heic-128x64.heic", "HEIC whose size needs no clean-aperture crop (no clap box)",
                    heic(size=(128, 64), exif_tiff=tiff("<", original="2021:09:09 09:09:09")), {}))
        base = heic(exif_tiff=tiff(">", orientation=6, make="samsung", model="SM-S911B",
                                   original="2022:11:12 13:14:15", gps=True))
        out.append(("heic-exif-far.heic", "a 300 KB free box before mdat: the Exif item lies after 256 KB; iloc "
                                          "version 1 with 8-byte offsets and a base offset",
                    remux_heic(base, pad=300 * 1024, version=1, offset_size=8, length_size=4, base_size=4), {}))
        out.append(("heic-iloc-v2.heic", "iloc version 2 (32-bit item ids), 4-byte offsets",
                    remux_heic(base, version=2, offset_size=4, length_size=4, base_size=0), {}))
    return out


def _find_tag(t: bytes, tag: int, endian: str) -> int:
    """Byte offset of IFD0's entry for `tag` in a TIFF block."""
    ifd = struct.unpack(endian + "I", t[4:8])[0]
    n = struct.unpack(endian + "H", t[ifd:ifd + 2])[0]
    for i in range(n):
        pos = ifd + 2 + 12 * i
        if struct.unpack(endian + "H", t[pos:pos + 2])[0] == tag:
            return pos
    raise KeyError(tag)


def main(argv=None) -> int:
    warnings.filterwarnings("ignore", module="PIL")  # the damaged fixtures make Pillow warn, by design
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default=str(ROOT / "mobile" / "tests" / "fixtures" / "exif"))
    args = ap.parse_args(argv)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    entries = []
    for name, note, data, flags in fixtures():
        path = out / name
        path.write_bytes(data)
        kind = "heic" if name.endswith(".heic") else "jpeg"
        if kind == "jpeg":
            facts = jpeg_facts(data)
            facts["irot"] = facts["clap"] = None
        else:
            facts = heic_facts(data)
            facts["orientation"] = heic_orientation(data, facts["tiff_offset"])
        view = pillow_view(path)
        tiff_offset = facts["tiff_offset"]
        entries.append({"file": name, "kind": kind, "note": note, "bytes": len(data), "stored": facts["stored"],
                        "upright": view["upright"], "orientation": facts["orientation"], "irot": facts["irot"],
                        "clap": facts["clap"],
                        "exif": view["exif"], "tiff_offset": tiff_offset,
                        "beyond_256k": tiff_offset is not None and tiff_offset >= KB256,
                        "broken": bool(flags.get("broken")), "taken": view["taken"], "info": view["info"]})
    doc = {"generated_by": "tools/gen_exif_fixtures.py", "pillow": PIL.__version__,
           "pillow_heif": getattr(pillow_heif, "__version__", None), "today": list(TODAY), "fixtures": entries}
    (out / "expected.json").write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {len(entries)} fixtures and expected.json to {out}")
    if pillow_heif is None:
        print("pillow-heif is not installed: no HEIC fixtures", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
