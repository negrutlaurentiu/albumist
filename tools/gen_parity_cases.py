#!/usr/bin/env python3
"""Golden cases for the phone app's hand ports of the desktop core (mobile/README.md, "Parity").

Runs the desktop's own Python code (app/albumist) on seeded synthetic inputs and writes what it returns to
mobile/tests/golden/<suite>.json. mobile/tests/parity/run.mjs replays every case against the JS port named in the
file and deep-compares. CI regenerates the files on every run, so a desktop change the port did not follow fails.

Usage (repository root; Pillow is needed because render.py and video.py import it):
  python tools/gen_parity_cases.py [--out mobile/tests/golden] [--seed 20261223]

File conventions (the runner and the ports rely on them):
- a group is {"fn", "note", "cases", ...}: the port's export `fn` is called with each case's "args";
- a case is {"args": [...], "expect": value} or {"args": [...], "error": {"type", "message"[, "key"]}};
  ValueError / OpError messages must match exactly ("field: reason"), an OpError's "key" too;
- Python tuples are JS arrays; datetimes are [y, mo, d, h, mi, s], dates [y, m, d]; dict keys stay as Python
  writes them (snake_case), only function names and option bags are camelCase;
- {"$map": [[key, value], ...]} is a JS Map (the photo index, in Python's insertion order), {"$ref": name} is a
  value from the file's "refs", {"$float": v} is a number Python holds as a float (pyrt.pyFloat);
- the clock is fixed to "today" (dates.py's plausibility uses it) and the time zone is UTC;
- video.py's math.cos and math.log are computed correctly rounded (`_PortableMath`): the C library's last bit
  differs between macOS and Linux, and the files must be the same bytes on every OS for CI's staleness check.
"""

from __future__ import annotations

import argparse
import copy
import decimal
import hashlib
import json
import math
import os
import random
import sys
import time
import unicodedata
from datetime import date, datetime, timedelta
from decimal import Decimal
from fractions import Fraction
from pathlib import Path

os.environ["TZ"] = "UTC"
if hasattr(time, "tzset"):
    time.tzset()

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))

from albumist import dates, formats, layout, render, video  # noqa: E402

TODAY = (2026, 6, 15)


class _FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):  # dates.plausible: year <= now + 1
        return cls(*TODAY, 12, 0, 0)


class _FixedDate(date):
    @classmethod
    def today(cls):  # dates.folder_hint without `today`
        return cls(*TODAY)


dates.datetime = _FixedDatetime
dates.date = _FixedDate


class _PortableMath:
    """`math` for video.py, with cos and log correctly rounded. The platform's libm may be off by one unit in the
    last place, differently on macOS and glibc (ease() through cos changed 11 slideshow cases between the two), so
    the goldens were stale on whichever OS did not write them. Both are evaluated with 70 significant digits in
    `decimal` and rounded once to a float: the same bits everywhere. Everything else is the real `math`."""

    def __getattr__(self, name):
        return getattr(math, name)

    @staticmethod
    def cos(x: float) -> float:
        if not math.isfinite(x):
            return math.cos(x)  # the real ValueError
        with decimal.localcontext() as ctx:
            ctx.prec = 70
            d = Decimal(x)  # exact
            n = int(d / Decimal(math.pi) / 2)  # |x| stays small for ease(); bring any x near 0 for the series
            d -= 2 * n * _PI
            d2, term, total, k = d * d, Decimal(1), Decimal(1), 0
            while True:
                k += 2
                term = -term * d2 / (k * (k - 1))
                if abs(term) < Decimal("1e-68"):
                    return float(total)
                total += term

    @staticmethod
    def log(x: float) -> float:
        if not (math.isfinite(x) and x > 0):
            return math.log(x)  # the real ValueError / inf
        with decimal.localcontext() as ctx:
            ctx.prec = 70
            return float(Decimal(x).ln())


_PI = Decimal("3.141592653589793238462643383279502884197169399375105820974944592307816406286")
video.math = _PortableMath()


# ---------------------------------------------------------------- encoding

def J(v):
    """A Python value as golden JSON: tuples -> lists, datetimes -> [y, mo, d, h, mi, s], dates -> [y, m, d]."""
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        if not math.isfinite(v):
            raise ValueError("a golden value must be finite")
        return v
    if isinstance(v, datetime):
        return [v.year, v.month, v.day, v.hour, v.minute, v.second]
    if isinstance(v, date):
        return [v.year, v.month, v.day]
    if isinstance(v, Fraction):
        return [v.numerator, v.denominator]
    if isinstance(v, dates.FolderHint):
        return {"start": J(v.start), "end": J(v.end), "precision": v.precision, "label": v.label,
                "source_part": v.source_part}
    if isinstance(v, (list, tuple)):
        return [J(x) for x in v]
    if isinstance(v, dict):
        return {str(k): J(x) for k, x in v.items()}
    raise TypeError(f"cannot encode {type(v).__name__}")


def M(d: dict) -> dict:
    """A dict the port receives as a Map (insertion order kept)."""
    return {"$map": [[k, J(v)] for k, v in d.items()]}


def outcome(fn, *args, **kwargs) -> dict:
    try:
        return {"expect": J(fn(*args, **kwargs))}
    except layout.OpError as exc:
        return {"error": {"type": "OpError", "key": exc.key, "message": str(exc)}}
    except ValueError as exc:
        return {"error": {"type": "ValueError", "message": str(exc)}}
    except KeyError as exc:
        return {"error": {"type": "KeyError", "message": str(exc)}}
    except TypeError as exc:
        return {"error": {"type": "TypeError", "message": str(exc)}}


def case(js_args: list, fn, *py_args, **py_kwargs) -> dict:
    return {"args": js_args, **outcome(fn, *py_args, **py_kwargs)}


class Golden:
    def __init__(self, suite: str, module: str, note: str):
        self.suite, self.module, self.note = suite, module, note
        self.refs: dict = {}
        self.groups: list[dict] = []

    def group(self, fn: str, note: str = "", **extra) -> list:
        g = {"fn": fn, "note": note, **extra, "cases": []}
        self.groups.append(g)
        return g["cases"]

    def ref(self, name: str, value) -> dict:
        if name not in self.refs:
            self.refs[name] = value
        return {"$ref": name}

    def text(self) -> str:
        def dump(o):
            return json.dumps(o, ensure_ascii=False, separators=(",", ":"), allow_nan=False)

        head = {"suite": self.suite, "module": self.module, "note": self.note,
                "generated_by": "tools/gen_parity_cases.py", "today": list(TODAY), "tz": "UTC",
                "unicode": unicodedata.unidata_version}
        lines = ["{"]
        lines += [f" {dump(k)}: {dump(v)}," for k, v in head.items()]
        lines.append(' "refs": {')
        lines.append(",\n".join(f"  {dump(k)}: {dump(v)}" for k, v in self.refs.items()))
        lines.append(" },")
        lines.append(' "groups": [')
        blocks = []
        for g in self.groups:
            meta = {k: v for k, v in g.items() if k != "cases"}
            body = ",\n".join("   " + dump(c) for c in g["cases"])
            blocks.append("  " + dump(meta)[:-1] + ', "cases": [\n' + body + "\n  ]}")
        lines.append(",\n".join(blocks))
        lines.append(" ]")
        lines.append("}")
        text = "\n".join(lines) + "\n"
        json.loads(text)  # the file must be valid JSON
        return text


# ---------------------------------------------------------------- synthetic photos

FOLDERS = ["", "2019 Vara", "2019 vara", "Zi de naștere 9", "Zi de naștere 10", "Poze/2020 Iarna", "Straße",
           "STRASSE", "a10b2", "a9b10", "Ünïcode ٣"]
STEMS = ["IMG_{n}", "img_{n}", "DSC{n:04d}", "Vacanță {n}", "photo {n}", "IMG_{n}(1)", "{n}", "Ärger_{n}",
         "x٣{n}", "IMG-20190501-WA{n:04d}", "ß{n}", "SS{n}"]
EXTS = [".jpg", ".JPG", ".heic", ".png", ".jpeg"]
LANDSCAPE = [(4032, 3024), (6000, 4000), (1600, 1200), (2048, 1365)]
PORTRAIT = [(3024, 4032), (4000, 6000), (1200, 1600), (1080, 1920)]
SQUARE = [(3000, 3000), (1000, 1040), (2000, 1950)]


def pid_for(tag: str, i: int) -> str:
    return "p" + hashlib.sha1(f"{tag}:{i}".encode()).hexdigest()[:11]


def make_photos(rng: random.Random, n: int, tag: str, *, undated=0.15, unknown=0.04, dups=0.04, lowres=0.1,
                shuffle=True) -> dict:
    items = []
    t = datetime(2019, 5, 1, 8, 0, 0)
    for i in range(n):
        r = rng.random()
        w, h = rng.choice(LANDSCAPE if r < 0.45 else PORTRAIT if r < 0.88 else SQUARE)
        if rng.random() < lowres:
            w, h = w // 6, h // 6
        t += timedelta(seconds=rng.choice([0, 1, 30, 600, 3600, 86400, 3 * 86400]))
        photo = {"name": rng.choice(STEMS).format(n=rng.randint(1, 120)) + rng.choice(EXTS),
                 "folder": rng.choice(FOLDERS), "w": w, "h": h, "orient": layout.photo_orient(w, h),
                 "taken": None if rng.random() < undated else t.isoformat(timespec="seconds"), "dup_of": None}
        if rng.random() < unknown:
            photo["w"] = photo["h"] = 0
        if items and rng.random() < dups:
            photo["dup_of"] = rng.choice(items)[0]
        items.append((pid_for(tag, i), photo))
    if shuffle:
        rng.shuffle(items)
    return dict(items)


def arranged(photos: dict, fmt: dict) -> dict:
    pages, unplaced = layout.auto_arrange(photos, fmt)
    return {"pages": pages, "unplaced": unplaced, "excluded": []}


# ---------------------------------------------------------------- pyrt

def gen_pyrt(rng: random.Random) -> Golden:
    g = Golden("pyrt", "app/core/pyrt.js", "Python semantics the ports rely on, measured on Python itself")

    cs = g.group("pyRound", "round(v) (int, ties to even) and round(v, n) (float, exact binary value)")
    for v in [0.5, 1.5, 2.5, -0.5, -1.5, -2.5, 3.4999999999999996, 1e15 + 0.5, 4503599627370495.5, 0.0, -0.0001,
              7.0, -7.5]:
        cs.append(case([v], round, v))
    fixed = [(0.125, 2), (0.375, 2), (2.675, 2), (1.0005, 3), (0.1 + 0.2, 3), (1e15 + 0.3, 3), (-2.5, 0),
             (-0.0004, 3), (123.4565, 3), (0.5, 0), (1.5, 0), (2.5, 0), (5e-324, 3), (1.7976931348623157e308, 2),
             (1234.5678, -2), (155.0, -1), (145.0, -1), (0.285, 2), (1.005, 2), (8.325, 2), (0.3333333333333333, 6)]
    for v, nd in fixed:
        cs.append(case([v, nd], round, v, nd))
    for _ in range(260):  # the kinds of numbers the ports round: template edges, mm sizes, ratios
        a = rng.choice([rng.uniform(0, 600), rng.randint(0, 600) + rng.choice([0.5, 0.25, 0.125, 0.0005, 0.005]),
                        rng.uniform(-5, 5), rng.randint(1, 600) / rng.randint(1, 13),
                        rng.randint(0, 3000) * rng.choice([0.1, 0.01, 0.001])])
        nd = rng.choice([0, 1, 2, 3, 3, 6])
        cs.append(case([a, nd], round, a, nd))

    cs = g.group("pyFormatG", "format(v, 'g'), as in the f-strings of error messages and format names")
    vals = [0.0, -0.0, 1.0, 225.0, 22.5, 0.5, 1280, 8192, 100000, 123456, 123456.5, 1234567, 999999.5, 999999.4,
            1e6, 0.0001, 0.00001234, 1e-5, 2.675, 1 / 3, 2 / 3, 1e16, 1e-300, 1.7976931348623157e308, -45.25,
            209.99999999999997, 0.1 + 0.2, 600.0001, 50.00005, 4.5e-05]
    vals += [rng.choice([rng.uniform(0, 1000), rng.randint(0, 10 ** 7) / 1000, rng.uniform(-1, 1) * 1e-4])
             for _ in range(90)]
    for v in vals:
        cs.append(case([v], format, v, "g"))

    cs = g.group("pyFloatRepr", "repr(float)")
    for v in vals + [0.1, 1e15, 1e16, 1.5e16, 123456789012345678.0, 1e-4, 9.99e-5, 5e-324, 1e21, 1e22]:
        cs.append(case([float(v)], repr, float(v)))

    cs = g.group("pyJsonDumps", "json.dumps(v): the text formats._digest hashes")

    def fl(v):
        return {"$float": v}

    samples = [
        ([["pockets", "print-10x15", fl(100.0), fl(150.0), "1", fl(0.0), fl(0.0), False, 300, 0]],
         ["pockets", "print-10x15", 100.0, 150.0, "1", 0.0, 0.0, False, 300, 0]),
        ([["screen", "screen-fullhd", 1920, 1080, "4-grid", 0, 8, True, 300, 2.5]],
         ["screen", "screen-fullhd", 1920, 1080, "4-grid", 0, 8, True, 300, 2.5]),
        ([["photobook", fl(215.9), fl(279.4), 2, 3, fl(1e-05), fl(1e16), None, "ț ă Ș 😀 \"q\" \\ \n\t\x7f"]],
         ["photobook", 215.9, 279.4, 2, 3, 1e-05, 1e16, None, "ț ă Ș 😀 \"q\" \\ \n\t\x7f"]),
        ([[]], []), ([{}], {}), ([{"a": [1, fl(2.0)], "b": {"c": None}}], {"a": [1, 2.0], "b": {"c": None}}),
        ([0.1], 0.1), ([fl(-0.0)], -0.0), ([""], ""), (["\x00\x1f "], "\x00\x1f "),
    ]
    for js, py in samples:
        cs.append(case(js, json.dumps, py))

    words = ["Straße", "STRASSE", "ΣΑΣ", "ﬁle", "Ǆemal", "İstanbul", "ıi", "µm", "ſ", "Ꭰᏸ", "Ⅻ", "ŉ", "ẞ", "Ärger",
             "ÅNGSTRÖM", "ǰ", "ΐ", "Vară", "ȘȚĂÎÂ", "ŞŢ", "😀A", "ǅ", "K", "ﬀ", "ﬃ", "ᾈ", "ᾳ", "ﬆ"]
    cs = g.group("casefold", "str.casefold()")
    for w in words:
        cs.append(case([w], str.casefold, w))
    cs = g.group("fold", "dates._fold: NFKD, no combining marks, lower case")
    extra = [unicodedata.normalize("NFD", "Vară Crăciun Paște"), "IULIE", "Ziua Națională", "ΟΔΟΣ", "Ĳ", "²³",
             "①②", "ｆｕｌｌ", "Ǆ", "ȩ́", "a͏b", "กิ"]
    for w in words + extra:
        cs.append(case([w], dates._fold, w))
    cs = g.group("foldMapped", "dates._fold_mapped -> {text, where} (BMP text: indexes are the same in JS)")
    for w in [x for x in words + extra if all(ord(c) < 0x10000 for c in x)]:
        text, where = dates._fold_mapped(w)
        cs.append({"args": [w], "expect": {"text": text, "where": where}})

    cs = g.group("cmpStr", "Python's str order (by code point): -1, 0 or 1")
    strs = ["", "a", "A", "b", "ab", "aB", "！", "😀", "", "￿", "𝟘", "ß", "ss", "é", "é",
            "Z", "z", "10", "9", "٣"]
    for a in strs:
        for b in rng.sample(strs, 6):
            cs.append({"args": [a, b], "expect": (a > b) - (a < b)})

    cs = g.group("natSort", "sorted(names, key=layout._natkey)", call="natSort")
    pool = ["IMG_2.jpg", "IMG_10.jpg", "img_1.jpg", "IMG_1.JPG", "IMG_02.jpg", "IMG_2.JPG", "Straße 2", "STRASSE 10",
            "strasse 3", "a٣", "a2", "a10", "a٢", "", "2024 Vara", "2024", "Vara 2024", "x1y2", "x1y10", "x01y2",
            "ß", "SS", "Ärger", "arger", "😀1", "！1", "file", "ﬁle", "Zi de naștere 9", "Zi de naștere 10",
            "007", "7", "0", "00", "123456789012345678901234567890", "123456789012345678901234567891"]
    for _ in range(40):
        names = rng.sample(pool, rng.randint(2, 12))
        cs.append({"args": [names], "expect": sorted(names, key=layout._natkey)})

    cs = g.group("pyInt", "int() of a run of Unicode decimal digits")
    for s in ["0", "007", "2024", "٢٠٢٤", "２０２４", "۱۳۹۹", "१२३", "𝟙𝟚", "123456789012"]:
        cs.append(case([s], int, s))

    cs = g.group("pyStrip", "str.strip(): Python's whitespace (\\x85 is space, \\ufeff is not)")
    for s in ["  a b  ", "\x85x\x85", "﻿x﻿", "　y　", "\x1cz\x1f", "\t\n\r\x0b\x0c", "", "​q"]:
        cs.append(case([s], str.strip, s))
    cs = g.group("pySplit", "str.split() with no argument")
    for s in ["  a  b\tc\n", "\x85a\x85b", "a﻿b", "", "   ", "x y z"]:
        cs.append(case([s], str.split, s))
    cs = g.group("pySlice", "s[a:b] by code point")
    for s, a, b in [("abc", 0, 2), ("a😀bc", 0, 2), ("😀😀😀", 1, None), ("ăîș", -2, None), ("x" * 5, 1, -1)]:
        cs.append({"args": [s, a, b], "expect": s[a:b]})

    cs = g.group("pyMod", "a % b for numbers")
    for a, b in [(-90, 360), (450, 360), (7, -3), (-7, -3), (0, 5), (-0.5, 2), (5.5, 2)]:
        cs.append(case([a, b], lambda x, y: x % y, a, b))
    cs = g.group("pyFloorDiv", "a // b")
    for a, b in [(-7, 2), (7, 2), (-1, 3), (1281, 2), (-1281, 2)]:
        cs.append(case([a, b], lambda x, y: x // y, a, b))

    cs = g.group("dateTime", "datetime(...) or null where Python raises")
    for t in [(2024, 2, 29), (2023, 2, 29), (2024, 6, 31), (2024, 12, 31, 23, 59, 59), (2024, 1, 1, 24), (0, 1, 1),
              (9999, 12, 31), (2000, 2, 29), (1900, 2, 29), (2024, 13, 1), (2024, 4, 30, 0, 60)]:
        def mk(*a):
            try:
                return datetime(*a)
            except ValueError:
                return None
        cs.append({"args": list(t), "expect": J(mk(*t))})
    cs = g.group("toOrdinal", "date.toordinal()")
    ds = [date(1, 1, 1), date(1970, 1, 1), date(2000, 2, 29), date(2024, 12, 31), date(1900, 3, 1), date(9999, 12, 31)]
    ds += [date(rng.randint(1, 9999), rng.randint(1, 12), rng.randint(1, 28)) for _ in range(20)]
    for d in ds:
        cs.append({"args": [J(d)], "expect": d.toordinal()})
    cs = g.group("fromOrdinal", "date.fromordinal(n)")
    for d in ds:
        cs.append({"args": [d.toordinal()], "expect": J(d)})
    cs = g.group("addDays", "date + timedelta(days=n)")
    for d in ds[:12]:
        n = rng.choice([-400, -1, 1, 13, 59, 366, 1000])
        try:
            cs.append({"args": [J(d), n], "expect": J(d + timedelta(days=n))})
        except OverflowError:
            continue
    cs = g.group("isoDateTime", "datetime.isoformat(timespec='seconds') / date.isoformat()")
    for v in [datetime(2024, 7, 14, 10, 22, 31), datetime(999, 1, 2, 3, 4, 5), date(2024, 1, 5)]:
        cs.append({"args": [J(v)], "expect": v.isoformat(timespec="seconds") if isinstance(v, datetime)
                   else v.isoformat()})

    cs = g.group("lowerTable", "str.lower() of every code point Python lower-cases (the engine's tables)",
                 call="lowerTable")
    chars = [chr(cp) for cp in range(0x110000) if not 0xD800 <= cp <= 0xDFFF and chr(cp).lower() != chr(cp)]
    cs.append({"args": ["".join(chars)], "expect": [c.lower() for c in chars]})
    return g


def gen_sha1(rng: random.Random) -> Golden:
    g = Golden("sha1", "app/core/sha1.js", "hashlib.sha1(text.encode('utf-8')).hexdigest()")
    cs = g.group("sha1Hex", "")
    texts = ["", "abc", "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", "a" * 55, "a" * 56, "a" * 64,
             "a" * 1000, "ț😀", "p1a2b3c4d5e6", json.dumps(["pockets", "print-10x15", 100.0, 150.0, "1", 0.0, 0.0,
                                                           False, 300, 0])]
    texts += ["".join(rng.choice("abcxyzăîșț😀 |0123456789") for _ in range(rng.randint(0, 200))) for _ in range(30)]
    for t in texts:
        cs.append({"args": [t], "expect": hashlib.sha1(t.encode("utf-8")).hexdigest()})
    return g


# ---------------------------------------------------------------- formats

def gen_formats(rng: random.Random) -> Golden:
    g = Golden("formats", "app/core/formats.js", "formats.py: presets, capacity, validation, custom and standard "
                                                 "formats. The runner calls load(data/formats.json) first.")
    caps = formats.CAPACITIES
    cs = g.group("preset", "preset(id[, capacity]); KeyError for an unknown id")
    for i, p in enumerate(formats.PRESETS):
        pid = p["id"]
        cs.append(case([pid], formats.preset, pid))
        for cap in (caps[i % 5], caps[(i + 2) % 5], [7, 13, 1, 999][i % 4]):
            cs.append(case([pid, cap], formats.preset, pid, cap))
    for bad in (0, -5, 2.5, True, 100000, None):
        cs.append(case(["pockets-10x15-1v", bad], formats.preset, "pockets-10x15-1v", bad))
    cs.append(case(["no-such-format"], formats.preset, "no-such-format"))

    cs = g.group("withCapacity", "with_capacity(fmt, n)")
    for pid, n in [("pockets-10x15-2v3h", 500), ("pockets-10x15-2v3h", 3), ("prints-10x15", 501),
                   ("prints-10x15", 500), ("photobook-21x21-4", 1), ("screen-fullhd-1", 37), ("pockets-10x15-1v", 0)]:
        fmt = formats.preset(pid)
        cs.append(case([g.ref(f"preset/{pid}", fmt), n], formats.with_capacity, fmt, n))

    cs = g.group("standardSize", "standard_size(id); KeyError for an unknown id")
    for s in formats.STANDARD_SIZES[::3]:
        cs.append(case([s["id"]], formats.standard_size, s["id"]))
    cs.append(case(["print-1x1"], formats.standard_size, "print-1x1"))

    # ---- validate
    base = formats.preset("pockets-13x18-1v")
    book = formats.preset("photobook-21x21-4")
    scr = formats.preset("screen-fullhd-1")

    def mut(src, fn):
        x = copy.deepcopy(src)
        fn(x)
        return x

    def setk(**kw):
        return lambda f: f.update(kw)

    inputs = [copy.deepcopy(p) for p in formats.PRESETS]
    inputs += [formats.from_standard("photobook", "paper-a4", "landscape", "5-mixed", None, None, 40),
               formats.from_standard("screen", "screen-4k", None, "9-grid", 12, 6, 90),
               formats.custom("pockets", 210, 297, 2, 2, 90, 130, 8.5, 6.25, 20)]
    inputs += ["x", None, [], {}]
    inputs += [mut(base, setk(foo=1)), mut(base, setk(zeta=1, alpha=2))]
    inputs += [mut(base, lambda f, k=k: f.pop(k)) for k in ("id", "name", "kind", "page", "slots", "sides")]
    inputs += [mut(base, setk(id=v)) for v in ("Bad ID", "", "-x", "a" * 65, "a" * 64, 12, "ok-1")]
    inputs += [mut(base, setk(kind="album")), mut(base, setk(unit="px")), mut(scr, setk(unit="mm")),
               mut(base, setk(unit="cm")), mut(scr, lambda f: f.pop("unit")), mut(base, lambda f: f.pop("unit"))]
    inputs += [mut(base, setk(page=v)) for v in ({"w": 100}, {"w": 100, "h": 100, "d": 1}, {"w": 10, "h": 200},
                                                 {"w": 700, "h": 200}, {"w": True, "h": 200}, "x",
                                                 {"w": 145, "h": 600.0}, {"w": 145.5, "h": 195.25})]
    inputs += [mut(scr, setk(page=v)) for v in ({"w": 1920.5, "h": 1080}, {"w": 100, "h": 1080},
                                                {"w": 1920, "h": 9000})]
    inputs += [mut(base, setk(slots=v)) for v in ([], [{"x": 0, "y": 0, "w": 30, "h": 30}] * 13, "x",
                                                  [{"x": 0, "y": 0, "w": 30}], [{"x": 0, "y": 0, "w": 30, "h": 30, "z": 0}],
                                                  [{"x": 100, "y": 0, "w": 50, "h": 50}],
                                                  [{"x": 0, "y": 0, "w": 60, "h": 60}, {"x": 59, "y": 59, "w": 60, "h": 60}],
                                                  [{"x": 0, "y": 0, "w": 60, "h": 60}, {"x": 59.995, "y": 0, "w": 60, "h": 60}],
                                                  [{"x": -1, "y": 0, "w": 60, "h": 60}], [{"x": 0, "y": 0, "w": 5, "h": 60}],
                                                  [{"x": 0, "y": 0, "w": 145.005, "h": 60}], ["slot"])]
    inputs += [mut(scr, setk(slots=v)) for v in ([{"x": 0, "y": 0, "w": 64, "h": 400}],
                                                 [{"x": 0.5, "y": 0, "w": 640, "h": 400}],
                                                 [{"x": 0, "y": 0, "w": 960, "h": 1080}, {"x": 960, "y": 0, "w": 960, "h": 1080}])]
    inputs += [mut(base, setk(**{k: v})) for k, v in [("first_side", "top"), ("first_side", "left"), ("allow_two", "yes"),
                                                       ("allow_two", 1), ("dpi", 100), ("dpi", 300.5), ("dpi", 700),
                                                       ("dpi", 150), ("bleed_mm", 11), ("bleed_mm", -1), ("bleed_mm", 2.5),
                                                       ("sides", 0), ("sides", 501), ("sides", 2.5), ("sides", True),
                                                       ("sides", 500), ("sides", 1)]]
    inputs += [mut(base, lambda f: f.pop(k)) for k in ("first_side", "allow_two", "dpi", "bleed_mm")]
    names = ["Album", {"ro": "Doar ro"}, {"en": "Only en"}, {"ro": "a", "en": "b"}, {"de": "x"}, {"ro": "a", "fr": "b"}, {},
             "   ", "\x01Ab\x7fc\x1f", "x" * 130, "😀" * 125, "\x85 nel \x85", "﻿bom﻿", "　ide　",
             12, None, {"ro": ""}, {"ro": 5}]
    inputs += [mut(base, setk(name=n)) for n in names]
    pr = formats.preset("prints-10x15")
    inputs += [mut(pr, setk(slot_orient=v)) for v in ("fixed", "sideways", None)]
    inputs += [mut(base, setk(slot_orient="follow_photo")), mut(book, setk(slot_orient="follow_photo")),
               mut(pr, setk(allow_two=True)), mut(pr, lambda f: f["slots"].append({"x": 0, "y": 0, "w": 20, "h": 20})),
               mut(pr, setk(page={"w": 160, "h": 155})),
               mut(scr, setk(slot_orient="follow_photo"))]
    std = {"size_id": "paper-a4", "orientation": "portrait", "template": "4-grid", "margin": 8, "gap": 4}
    inputs += [mut(book, setk(standard=v)) for v in (
        std, {**std, "orientation": None}, {**std, "orientation": "up"}, {**std, "size_id": "screen-4k"},
        {**std, "size_id": "nope"}, {**std, "size_id": 5}, {**std, "template": "13"}, {**std, "margin": -1},
        {**std, "gap": 101}, {**std, "margin": 2.5}, {k: v for k, v in std.items() if k != "gap"}, {**std, "x": 1}, "x")]
    inputs += [mut(scr, setk(standard={"size_id": "screen-fullhd", "orientation": "landscape", "template": "1",
                                       "margin": m, "gap": 8})) for m in (0, 2.5, 1025)]
    cs = g.group("validate", "validate(fmt): a clean copy, or ValueError('<field>: <reason>')")
    for x in inputs:
        cs.append(case([J(x)], formats.validate, x))

    # ---- custom
    cs = g.group("custom", "custom({kind, pageW, pageH, rows, cols, slotW, slotH, margin, gap, sides, allowTwo?, "
                           "dpi?, bleed?}); allowTwo/dpi/bleed default to false/300/0 when absent")
    for i in range(150):
        kind = rng.choice(formats.KINDS)
        rows, cols = rng.randint(1, 3), rng.randint(1, 4)
        bad = rng.random() < 0.25  # one deliberate mistake in a quarter of the cases
        if kind == "screen":
            pw = rng.choice([1024, 1280, 1920, 2048, 2360, 3840, 800, 320, 8192])
            ph = rng.choice([600, 800, 1080, 1200, 1640, 2160, 1280, 320])
            margin, gap = rng.choice([0, 8, 16, 33]), rng.choice([0, 7, 8, 12])
            sw = max(128, (pw - 2 * margin - (cols - 1) * gap) // cols - rng.choice([0, 0, 1, 5, 37]))
            sh = max(128, (ph - 2 * margin - (rows - 1) * gap) // rows - rng.choice([0, 0, 1, 9]))
        else:
            pw = rng.choice([100, 150, 190, 210, 225, 297, 300, 305.5, 420, 600, 215.9])
            ph = rng.choice([100, 148, 200, 210, 250, 297, 330, 400, 279.4])
            margin, gap = rng.choice([0, 2.5, 5, 8, 10.3, 3.333]), rng.choice([0, 2, 4, 5.5, 1.111])
            sw = max(20, round((pw - 2 * margin - (cols - 1) * gap) / cols - rng.choice([0, 0, 0, 0.7, 3, 11.25]), 2))
            sh = max(20, round((ph - 2 * margin - (rows - 1) * gap) / rows - rng.choice([0, 0, 0.3, 4]), 2))
        sides = rng.choice([2, 10, 20, 51, 100, 1, 500])
        opts = {"kind": kind, "pageW": pw, "pageH": ph, "rows": rows, "cols": cols, "slotW": sw, "slotH": sh,
                "margin": margin, "gap": gap, "sides": sides}
        if bad:
            key, value = rng.choice([("rows", 4 if cols == 4 else 13), ("sides", 0), ("sides", 600), ("pageW", 49),
                                     ("pageH", 9000 if kind == "screen" else 601), ("slotW", sw + 40),
                                     ("slotH", sh + 0.5), ("margin", 2.5 if kind == "screen" else 101),
                                     ("gap", -1), ("cols", 1.5), ("rows", 0)])
            opts[key] = value
            if key in ("rows", "cols"):
                opts["cols" if key == "rows" else "rows"] = 4
        pw, ph, rows, cols, sw, sh = (opts[k] for k in ("pageW", "pageH", "rows", "cols", "slotW", "slotH"))
        margin, gap, sides = opts["margin"], opts["gap"], opts["sides"]
        kw = {}
        if rng.random() < 0.5:
            kw["allow_two"] = opts["allowTwo"] = rng.random() < 0.4
        if rng.random() < 0.5:
            kw["dpi"] = opts["dpi"] = rng.choice([300, 150, 600, 240, 100 if bad else 300])
        if rng.random() < 0.5:
            kw["bleed"] = opts["bleed"] = rng.choice([0, 2, 3, 2.5, 5])
        cs.append(case([opts], formats.custom, kind, pw, ph, rows, cols, sw, sh, margin, gap, sides, **kw))
    for opts in ({"kind": "album", "pageW": 100, "pageH": 100, "rows": 1, "cols": 1, "slotW": 50, "slotH": 50,
                  "margin": 0, "gap": 0, "sides": 2},
                 {"kind": "pockets", "pageW": 100, "pageH": 100, "rows": 4, "cols": 4, "slotW": 20, "slotH": 20,
                  "margin": 0, "gap": 0, "sides": 2},
                 {"kind": "pockets", "pageW": 100, "pageH": 100, "rows": 1, "cols": 1, "slotW": 50, "slotH": 50,
                  "margin": 0, "gap": 0, "sides": 2, "allowTwo": "no"},
                 {"kind": "pockets", "pageW": 100, "pageH": 100, "rows": 0, "cols": 1, "slotW": 50, "slotH": 50,
                  "margin": 0, "gap": 0, "sides": 2},
                 {"kind": "pockets", "pageW": 100, "pageH": 100, "rows": 1.5, "cols": 1, "slotW": 50, "slotH": 50,
                  "margin": 0, "gap": 0, "sides": 2}):
        args = [opts[k] for k in ("kind", "pageW", "pageH", "rows", "cols", "slotW", "slotH", "margin", "gap",
                                  "sides")]
        kw = {"allow_two": opts["allowTwo"]} if "allowTwo" in opts else {}
        cs.append(case([opts], formats.custom, *args, **kw))

    # ---- from_standard
    cs = g.group("fromStandard", "from_standard({kind, sizeId, orientation, template, margin, gap, capacity, "
                                 "allowTwo?, dpi?, bleed?}); null = the default, as Python's None")

    def std_case(kind, size_id, orientation, template, margin, gap, capacity, **kw):
        opts = {"kind": kind, "sizeId": size_id, "orientation": orientation, "template": template, "margin": margin,
                "gap": gap, "capacity": capacity}
        for py, js in (("allow_two", "allowTwo"), ("dpi", "dpi"), ("bleed", "bleed")):
            if py in kw:
                opts[js] = kw[py]
        return case([opts], formats.from_standard, kind, size_id, orientation, template, margin, gap, capacity, **kw)

    tids = list(formats._TEMPLATE_DEFS)
    sizes = formats.STANDARD_SIZES
    for i, s in enumerate(sizes):
        kinds = s["kinds"]
        for j in range(3):
            kind = kinds[(i + j) % len(kinds)]
            cs.append(std_case(kind, s["id"], [None, "portrait", "landscape"][(i + j) % 3], tids[(3 * i + j * 5) % 12],
                               None, None, None))
    for k, t in enumerate(tids):
        for s in rng.sample(sizes, 6):
            cs.append(std_case(s["kinds"][k % len(s["kinds"])], s["id"], rng.choice([None, "", "portrait",
                                                                                     "landscape"]), t, None, None, None))
    for _ in range(160):
        s = rng.choice(sizes)
        kind = rng.choice(s["kinds"])
        px = s["unit"] == "px"
        margin = rng.choice([None, 0, 16, 24, 40] if px else [None, 0, 3, 5.5, 8, 12.25, 0.001, 2.5])
        gap = rng.choice([None, 0, 8, 10, 3] if px else [None, 0, 2, 4, 3.3, 1.75])
        kw = {}
        if rng.random() < 0.5:
            kw["allow_two"] = rng.random() < 0.5
        if rng.random() < 0.4:
            kw["dpi"] = rng.choice([300, 150, 600])
        if rng.random() < 0.4:
            kw["bleed"] = rng.choice([0, 3, 2.5])
        cs.append(std_case(kind, s["id"], rng.choice([None, "portrait", "landscape"]), rng.choice(tids), margin, gap,
                           rng.choice([None, 50, 100, 300, 500, 37, 1]), **kw))
    for args, kw in [
        (("pockets", "print-10x15", None, "1", 60, None, None), {}),
        (("pockets", "print-9x13", None, "9-grid", 0, 30, None), {}),
        (("pockets", "print-9x13", None, "9-grid", 20, 0, None), {}),
        (("pockets", "print-9x13", None, "9-grid", 0, 0, None), {}),
        (("pockets", "print-10x15", None, "13-grid", None, None, None), {}),
        (("pockets", "print-1x1", None, "1", None, None, None), {}),
        (("pockets", "screen-4k", None, "1", None, None, None), {}),
        (("screen", "print-10x15", None, "1", None, None, None), {}),
        (("album", "print-10x15", None, "1", None, None, None), {}),
        (("pockets", "print-10x15", "diagonal", "1", None, None, None), {}),
        (("pockets", "print-10x15", None, "1", None, None, 5000), {}),
        (("pockets", "print-10x15", None, "1", None, None, 0), {}),
        (("pockets", "print-10x15", None, "1", -1, None, None), {}),
        (("pockets", "print-10x15", None, "1", 101, None, None), {}),
        (("pockets", "print-10x15", None, "1", None, None, None), {"allow_two": "yes"}),
        (("screen", "screen-fullhd", None, "4-grid", 2.5, None, None), {}),
        (("screen", "screen-fullhd", None, "4-grid", None, 1025, None), {}),
        (("photobook", "paper-a4", "landscape", "6-grid", None, None, None), {"dpi": 600, "bleed": 3}),
        (("photobook", "square-30", "portrait", "4-pinwheel", 10, 5, 200), {"allow_two": True}),
    ]:
        cs.append(std_case(*args, **kw))

    # ---- small helpers
    cs = g.group("slotForPhoto", "slot_for_photo(fmt, slot, photoW, photoH)")
    follow = [formats.preset(p) for p in ("prints-10x15", "prints-13x18", "prints-9x13")]
    for fmt in follow + [base, scr]:
        ref = g.ref(f"preset/{fmt['id']}", fmt)
        for w, h in [(4000, 3000), (3000, 4000), (3000, 3000), (0, 0), (None, 100), (100, 104), (104, 100),
                     (2000, 1000)]:
            cs.append(case([ref, J(fmt["slots"][0]), w, h], formats.slot_for_photo, fmt, fmt["slots"][0], w, h))
    cs = g.group("followsPhoto", "follows_photo(fmt)")
    for fmt in follow[:1] + [base, {"slot_orient": "fixed"}, {}]:
        cs.append(case([J(fmt)], formats.follows_photo, fmt))
    cs = g.group("slotOrient", "slot_orient(slot)")
    for s in [{"x": 0, "y": 0, "w": 100, "h": 150}, {"x": 0, "y": 0, "w": 150, "h": 100},
              {"x": 0, "y": 0, "w": 100, "h": 105}, {"x": 0, "y": 0, "w": 100, "h": 105.01},
              {"x": 0, "y": 0, "w": 105.01, "h": 100}]:
        cs.append(case([s], formats.slot_orient, s))
    cs = g.group("isPx", "is_px(fmt)")
    for fmt in [base, scr, {"unit": "px"}, {"kind": "screen"}, {}]:
        cs.append(case([J(fmt)], formats.is_px, fmt))
    cs = g.group("capacity", "capacity(fmt)")
    for p in formats.PRESETS[::4]:
        cs.append(case([g.ref(f"preset/{p['id']}", p)], formats.capacity, p))
    cs = g.group("displayName", "display_name(fmt, lang)")
    for fmt in [base, {"id": "x", "name": "Plain"}, {"id": "y"}, {"id": "z", "name": {"ro": "", "en": "E"}},
                {"id": "w", "name": {"ro": "R"}}, {"name": 5, "id": 7}]:
        for lang in ("ro", "en", "de"):
            cs.append(case([J(fmt), lang], formats.display_name, fmt, lang))
    return g


# ---------------------------------------------------------------- layout

INVALID_OPS = [
    ("flip", {}), (42, {}), ("swap", []), ("swap", {"a": {"page": 0, "slot": 0}}),
    ("swap", {"a": {"page": 0, "slot": 1.5}, "b": {"page": 0, "slot": 0}}),
    ("swap", {"a": {"page": 999, "slot": 0}, "b": {"page": 0, "slot": 0}}),
    ("swap", {"a": {"page": True, "slot": 0}, "b": {"page": 0, "slot": 0}}),
    ("place", {"photos": [], "at": {"page": 0, "slot": 0}}),
    ("place", {"photos": ["p00000000000"], "at": {"page": 0, "slot": 0}}),
    ("place", {"photos": "p0", "at": {"page": 0, "slot": 0}}),
    ("set_cell", {"at": {"page": 0, "slot": 0}, "rot": 45}),
    ("set_cell", {"at": {"page": 0, "slot": 0}, "pos": "top"}),
    ("set_cell", {"at": {"page": 0, "slot": 0}, "split": "yes"}),
    ("insert_side", {"after": "1"}), ("insert_side", {"after": 9999}), ("insert_side", {}),
    ("remove_side", {"index": -1}), ("remove_side", {"index": 2.5}),
    ("unplace", {"cells": []}), ("unplace", {"cells": ["x"]}),
    ("unplace", {"cells": [{"page": 0, "slot": 0, "index": 5}]}),
    ("unplace", {"cells": [{"page": 0, "slot": 0, "index": 0.5}]}),
    ("exclude", {"photos": "p123"}), ("include", {"photos": []}), ("place_by_date", {}),
    ("compact", None),
]


def random_op(rng: random.Random, st: dict, fmt: dict, photos: dict):
    n, sides = len(fmt["slots"]), len(st["pages"])
    cells = [(p, s) for p in range(sides) for s in range(n)]
    filled = [(p, s) for p, s in cells if st["pages"][p]["slots"][s]]
    empty = [(p, s) for p, s in cells if not st["pages"][p]["slots"][s]]
    placed = [pid for p, s in filled for pid in st["pages"][p]["slots"][s]["photos"]]
    unplaced, excluded = st["unplaced"], st["excluded"]

    def loc(ps):
        return {"page": ps[0], "slot": ps[1]}

    r = rng.random()
    if r < 0.14:
        return "swap", {"a": loc(rng.choice(cells)), "b": loc(rng.choice(cells))}
    if r < 0.30:
        if unplaced and rng.random() < 0.85:
            ids = rng.sample(unplaced, min(len(unplaced), rng.choice([1, 1, 2, 3])))
        else:
            ids = [rng.choice(placed or list(photos))]
        at = rng.choice(empty) if empty and rng.random() < 0.4 else rng.choice(cells)
        return "place", {"photos": ids, "at": loc(at)}
    if r < 0.40 and unplaced:
        return "place_by_date", {"photos": rng.sample(unplaced, min(len(unplaced), rng.choice([1, 2, 4])))}
    if r < 0.52 and filled:
        args = []
        for p, s in rng.sample(filled, min(len(filled), rng.choice([1, 1, 2, 3]))):
            c = {"page": p, "slot": s}
            if rng.random() < 0.3:
                c["index"] = rng.randrange(len(st["pages"][p]["slots"][s]["photos"]))
            args.append(c)
        if empty and rng.random() < 0.1:
            args.append(loc(rng.choice(empty)))
        return "unplace", {"cells": args}
    if r < 0.60 and (placed or unplaced):
        pool = placed + unplaced
        return "exclude", {"photos": rng.sample(pool, min(len(pool), rng.choice([1, 2])))}
    if r < 0.66:
        if excluded and rng.random() < 0.8:
            return "include", {"photos": rng.sample(excluded, min(len(excluded), rng.choice([1, 2])))}
        return "include", {"photos": [rng.choice(list(photos))]}
    if r < 0.71:
        return "compact", {}
    if r < 0.86:
        args = {"at": loc(rng.choice(filled) if filled and rng.random() < 0.9 else rng.choice(cells))}
        if rng.random() < 0.5:
            args["pos"] = rng.choice(layout.POSITIONS)
        if rng.random() < 0.4:
            args["rot"] = rng.choice(layout.ROTATIONS)
        if rng.random() < 0.35:
            args["split"] = rng.choice([True, False])
        return "set_cell", args
    if r < 0.91:
        return "insert_side", {"after": rng.randrange(-1, sides)}
    if r < 0.96:
        empties = [p for p in range(sides) if not any(st["pages"][p]["slots"])]
        return "remove_side", {"index": rng.choice(empties) if empties and rng.random() < 0.6 else rng.randrange(sides)}
    return copy.deepcopy(rng.choice(INVALID_OPS))


def gen_layout(rng: random.Random) -> Golden:
    g = Golden("layout", "app/core/layout.js", "layout.py: order, the fill rule, every edit operation, stats. "
                                               "photos is a Map (insertion order matters)")
    sets = {k: make_photos(rng, n, k) for k, n in (("A", 9), ("B", 26), ("C", 57))}
    sets["D"] = make_photos(rng, 20, "D", undated=0.5, unknown=0.1)  # many undated, unknown sizes
    sets["E"] = make_photos(rng, 14, "E", undated=0.0, dups=0.0)
    refs = {k: g.ref(f"photos/{k}", M(v)) for k, v in sets.items()}

    def fref(fmt):
        key = "fmt/" + hashlib.sha1(json.dumps(fmt, sort_keys=True).encode()).hexdigest()[:10]
        return g.ref(key, J(fmt))

    cs = g.group("photoOrient", "photo_orient(w, h)")
    for w, h in [(100, 105), (100, 105.01), (105.01, 100), (0, 0), (None, 5), (3000, 4000), (1, 0), (0, 1)]:
        cs.append(case([w, h], layout.photo_orient, w, h))

    cs = g.group("cropRatio", "crop_ratio(photoW, photoH, rot, slotW, slotH)")
    for _ in range(60):
        args = [rng.choice([0, 640, 3000, 4032, 6000]), rng.choice([480, 3000, 3024, 4000, 0]),
                rng.choice([0, 90, 180, 270, None]), rng.choice([100, 150, 95, 270.5, 0]), rng.choice([100, 150, 130, 180])]
        cs.append(case(args, layout.crop_ratio, *args))

    cs = g.group("cellBoxes", "cell_boxes(slot, n)")
    for s in [{"x": 7, "y": 55, "w": 90, "h": 90}, {"x": 0, "y": 0, "w": 150, "h": 100}, {"x": 10, "y": 5, "w": 100,
                                                                                          "h": 150.5}, {}]:
        for n in (0, 1, 2):
            cs.append(case([s, n], layout.cell_boxes, s, n))

    bleed_fmts = [formats.preset("photobook-28x21-1"), formats.preset("photobook-30x20-1"),
                  formats.custom("pockets", 200, 200, 1, 2, 90, 120, 5, 5, 4, bleed=3),
                  formats.from_standard("photobook", "paper-a4", None, "3-big-left", 0, 4, 20, bleed=4),
                  formats.preset("screen-fullhd-1"), formats.preset("pockets-10x15-1v")]
    cs = g.group("printedBox", "printed_box(fmt, slot)")
    for fmt in bleed_fmts:
        for s in fmt["slots"]:
            cs.append(case([fref(fmt), J(s)], layout.printed_box, fmt, s))

    cs = g.group("pixelFactor", "pixel_factor(photo, rot, slot, nInSlot)")
    cs2 = g.group("effectiveDpi", "effective_dpi(photo, rot, slot, nInSlot)")
    cs3 = g.group("isLowRes", "is_low_res(photo, rot, slot, nInSlot, fmt)")
    for _ in range(40):
        photo = rng.choice([{"w": 4032, "h": 3024}, {"w": 640, "h": 480}, {"w": 0, "h": 0}, None, {"w": 1080, "h": 1920}])
        rot = rng.choice([0, 90, 270])
        fmt = rng.choice(bleed_fmts)
        slot = rng.choice(fmt["slots"])
        n = rng.choice([1, 2])
        cs.append(case([photo, rot, J(slot), n], layout.pixel_factor, photo, rot, slot, n))
        cs2.append(case([photo, rot, J(slot), n], layout.effective_dpi, photo, rot, slot, n))
        cs3.append(case([photo, rot, J(slot), n, fref(fmt)], layout.is_low_res, photo, rot, slot, n, fmt))

    cs = g.group("sortIds", "sort_ids(photos, ids): unknown ids dropped, duplicates kept once")
    for key, photos in sets.items():
        ids = list(photos)
        for _ in range(5):
            sub = rng.sample(ids, rng.randint(1, len(ids)))
            sub += rng.sample(sub, min(2, len(sub))) + ["p_unknown_1"] * rng.randint(0, 1)
            rng.shuffle(sub)
            cs.append(case([refs[key], sub], layout.sort_ids, photos, sub))

    # ---- auto_arrange over every preset and a few standard formats
    std_fmts = [formats.from_standard("pockets", "print-10x15", "landscape", "2-side", 4, 4, 12, allow_two=True),
                formats.from_standard("photobook", "square-30", None, "3-big-left", None, None, 20, allow_two=True),
                formats.from_standard("photobook", "paper-a4", None, "4-pinwheel", None, None, 16),
                formats.from_standard("photobook", "paper-a4", "landscape", "5-mixed", None, None, 30, allow_two=True),
                formats.from_standard("screen", "screen-fullhd", None, "2-side", None, None, 10, allow_two=True),
                formats.from_standard("screen", "screen-phone", None, "6-grid", None, None, 24),
                formats.from_standard("pockets", "square-20", None, "9-grid", 0, 2, 40)]
    all_fmts = []
    cs = g.group("autoArrange", "auto_arrange(photos, fmt[, ids]) -> [pages, unplaced]", tuple=["pages", "unplaced"])
    keys = list(sets)
    for i, p in enumerate(formats.PRESETS + std_fmts):
        key = keys[i % len(keys)]
        photos = sets[key]
        fmt = formats.with_capacity(p, rng.choice([4, 10, 18, 30, 60]))
        all_fmts.append((fmt, key))
        cs.append(case([refs[key], fref(fmt)], layout.auto_arrange, photos, fmt))
        if i % 4 == 0:
            ids = rng.sample(list(photos), max(1, len(photos) // 2)) + ["p_unknown_2"]
            cs.append(case([refs[key], fref(fmt), ids], layout.auto_arrange, photos, fmt, ids))

    cs = g.group("refit", "refit(state, fmt, photos, oldFmt)")
    for _ in range(30):
        (fa, ka) = rng.choice(all_fmts)
        photos = sets[ka]
        st = arranged(photos, fa)
        if st["unplaced"] and rng.random() < 0.5:
            st["excluded"] = st["unplaced"][:1]
            st["unplaced"] = st["unplaced"][1:]
        mode = rng.random()
        if mode < 0.35:
            fb = formats.with_capacity(fa, rng.choice([2, 8, 20, 50]))
            old = fa
        elif mode < 0.5:
            fb, old = formats.with_capacity(fa, 30), None
        else:
            fb = rng.choice(all_fmts)[0]
            old = fa if rng.random() < 0.5 else None
        cs.append(case([J(st), fref(fb), refs[ka], fref(old) if old else None], layout.refit, st, fb, photos, old))

    # ---- apply_op: random sequences, each step fed the previous Python result
    cs = g.group("applyOp", "apply_op(op, state, fmt, photos, args) -> [state, fmt] over random sequences; each step "
                            "starts from the previous step's expected result (an error leaves it unchanged)",
                 call="opSequence", tuple=["state", "fmt"])
    scenarios = [("pockets-10x15-2h-memo", "B", 10), ("pockets-10x15-2v3h", "C", 20), ("prints-10x15", "A", 8),
                 ("photobook-21x21-4", "B", 16), ("photobook-30x30-1", "D", 12), ("screen-fullhd-1", "E", 10),
                 ("pockets-glue-30x30-4", "C", 24), ("pockets-adhesive-25x29-3", "B", 18),
                 ("photobook-20x20-2", "E", 12), ("pockets-13x18-1v", "D", 14)]
    seq_states = []
    for pid, key, cap in scenarios:
        photos = sets[key]
        fmt = formats.preset(pid, cap)
        st = arranged(photos, fmt)
        start = {"state": J(st), "fmt": fref(fmt), "photos": refs[key]}
        steps = []
        for _ in range(22):
            op, args = random_op(rng, st, fmt, photos)
            res = outcome(layout.apply_op, op, st, fmt, photos, args)
            steps.append({"op": J(op), "args": J(args), **res})
            if "expect" in res:
                st, fmt = layout.apply_op(op, st, fmt, photos, args)
        seq_states.append((st, fmt, key))
        cs.append({"start": start, "steps": steps})
    for fmt, key in all_fmts[::5]:  # std formats with allow_two and mixed slots too
        photos = sets[key]
        st = arranged(photos, fmt)
        start = {"state": J(st), "fmt": fref(fmt), "photos": refs[key]}
        steps = []
        for _ in range(12):
            op, args = random_op(rng, st, fmt, photos)
            res = outcome(layout.apply_op, op, st, fmt, photos, args)
            steps.append({"op": J(op), "args": J(args), **res})
            if "expect" in res:
                st, fmt = layout.apply_op(op, st, fmt, photos, args)
        seq_states.append((st, fmt, key))
        cs.append({"start": start, "steps": steps})

    cs = g.group("applyOp", "apply_op on malformed or unusual states (normalised or refused)", tuple=["state", "fmt"])
    fmt = formats.preset("photobook-20x20-2", 4)
    photos = sets["E"]
    ids = list(photos)
    good = arranged(photos, fmt)
    variants = [
        {"pages": good["pages"][:1], "unplaced": [], "excluded": []},
        {"pages": [{"slots": [None]}] * 4},
        {"pages": [{"slots": [None, None]}, {"slots": [{"photos": ids[:3]}, None]}, {"slots": [None, None]},
                   {"slots": [None, None]}]},
        {"pages": [{"slots": [{"photos": ids[0]}, None]}] + [{"slots": [None, None]}] * 3},
        {"pages": [{"slots": [{"photos": [ids[0]], "pos": "top", "rot": 45}, {"photos": [ids[1]], "rot": True}]},
                   {"slots": [{"photos": []}, {"pos": "end"}]}, {"slots": [None, {"photos": [ids[2]], "rot": 270,
                                                                                  "pos": "end", "extra": 1}]},
                   {"slots": [None, None]}], "unplaced": ids[3:5]},
        {"pages": good["pages"], "unplaced": "x"},
        {"pages": good["pages"], "excluded": [1]},
        {"pages": [None, None, None, None]},
        "state",
    ]
    for v in variants:
        for op, args in (("compact", {}), ("swap", {"a": {"page": 0, "slot": 0}, "b": {"page": 3, "slot": 1}})):
            cs.append(case([op, J(v), fref(fmt), refs["E"], args], layout.apply_op, op, v, fmt, photos, args))

    cs = g.group("moveByDate", "move_by_date(state, fmt, photos, ids) after some placed photos got new dates")
    for st, fmt, key in seq_states:
        placed = [pid for pg in st["pages"] for c in pg["slots"] if c for pid in c["photos"]]
        if not placed:
            continue
        for _ in range(2):
            moved = rng.sample(placed, min(len(placed), rng.randint(1, 4)))
            photos = copy.deepcopy(sets[key])
            for pid in moved:
                photos[pid]["taken"] = rng.choice([None, "2010-01-01T00:00:00", "2030-12-31T23:59:59",
                                                   "2019-05-03T12:00:00"])
            ids = moved + rng.choice([[], ["p_unknown_3"], moved[:1]])
            cs.append(case([J(st), fref(fmt), M(photos), ids], layout.move_by_date, st, fmt, photos, ids))

    cs = g.group("stats", "stats(state, photos, fmt)")
    for st, fmt, key in seq_states:
        cs.append(case([J(st), refs[key], fref(fmt)], layout.stats, st, sets[key], fmt))
    for fmt, key in all_fmts[::2]:
        st = arranged(sets[key], fmt)
        cs.append(case([J(st), refs[key], fref(fmt)], layout.stats, st, sets[key], fmt))
    for fmt in bleed_fmts:
        st = arranged(sets["A"], formats.with_capacity(fmt, 6))
        f2 = formats.with_capacity(fmt, 6)
        cs.append(case([J(st), refs["A"], fref(f2)], layout.stats, st, sets["A"], f2))
    return g


# ---------------------------------------------------------------- dates

def name_cases(rng: random.Random) -> list[str]:
    fixed = [
        "IMG_20241215_184807.jpg", "IMG-20241215-WA0001.jpg", "PXL_20241215_184807123.jpg", "20241215_184807.jpg",
        "Screenshot 2024-12-15 at 18.48.07.png", "Screenshot 2024-12-15 at 6.48.07 PM.png",
        "Screenshot 2024-12-15 at 12.05.07 AM.png", "Screenshot 2024-12-15 at 12.05.07 PM.png",
        "Screenshot 2024-12-15 at 13.48.07 PM.png", "Screenshot 2024-12-15 at 6.48.07 pm.png",
        "Screenshot 2024-12-15 at 6.48.07 P.M..png", "Screenshot_20241215-184807.png", "2024-12-15 18.48.07.jpg",
        "VID_20241215_184807.mp4", "signal-2024-12-15-184807.jpg", "photo_2024-12-15_18-48-07.jpg",
        "DSC_0001.JPG", "DSC01234.jpg", "_DSC1234.jpg", "DSCN1234.jpg", "DSCF1234.jpg", "dsc_20241215_101010.jpg",
        "1702661287.jpg", "FB_IMG_1702661287000.jpg", "received_1702661287000.jpeg", "1702661287123.jpg",
        "fb_img_1702661287000.jpg", "0702661287.jpg", "9999999999.jpg", "17026612871.jpg", "IMG20241215184807.jpg",
        "2024-12-15T18:48:07.jpg", "2024-02-30 10.00.00.jpg", "IMG_20241315_101010.jpg", "IMG_19851215_101010.jpg",
        "IMG_20271215_101010.jpg", "IMG_20281215_101010.jpg", "x20241215.jpg", "120241215.jpg",
        "IMG_٢٠٢٤١٢١٥_١٨٤٨٠٧.jpg", "IMG_２０２４１２１５_１８４８０７.jpg", "", ".jpg", ".hidden", "noext", "noext.",
        "a.b.c", "IMG_20241215_184807", "a/b/IMG_20241215_184807.jpg", "IMG_20240229_120000.jpg",
        "IMG_20230229_120000.jpg", "2024-12-15 6h48m07.jpg", "2024_12_15_18_48_07.jpg",
        "WhatsApp Image 2024-12-15 at 18.48.07.jpeg", "WhatsApp Image 2024-12-15 at 18.48.07 (1).jpeg",
        "IMG_20241215_184807_HDR.jpg", "IMG_20241215_1848.jpg", "Scan 1999-01-01.jpg", "2019.07.14.jpg",
        "14.07.2019.jpg", "IMG_20241215_246060.jpg", "IMG_20241215_235960.jpg", "2024-12-15 at 23.59.59.jpg",
        "2024-12-15   18.48.07.jpg", "2024-12-15_18:48:07.jpg", "2024-12-15-18-48-07.jpg", "IMG_20241215.184807.jpg",
        "Screenshot 2024-12-15 at 0.48.07 AM.png", "20241215.jpg", "201912.jpg", "IMG_2019121.jpg",
        "PANO_20240101_000000.jpg", "MVIMG_20240101_000001.jpg", "IMG_20240101_000000~2.jpg",
    ]
    out = list(fixed)
    pats = ["IMG_{Y}{M}{D}_{h}{m}{s}", "IMG-{Y}{M}{D}-WA{n:04d}", "PXL_{Y}{M}{D}_{h}{m}{s}{ms}", "{Y}{M}{D}_{h}{m}{s}",
            "Screenshot {Y}-{M}-{D} at {h}.{m}.{s}", "Screenshot_{Y}{M}{D}-{h}{m}{s}", "{Y}-{M}-{D} {h}.{m}.{s}",
            "signal-{Y}-{M}-{D}-{h}{m}{s}", "photo_{Y}-{M}-{D}_{h}-{m}-{s}", "Scan {Y}.{M}.{D}", "IMG_{Y}{M}{D}",
            "{Y}_{M}_{D} Mare", "VID{Y}{M}{D}{h}{m}{s}", "Screenshot {Y}-{M}-{D} at {h12}.{m}.{s} {ap}",
            "{epoch}", "FB_IMG_{epoch}{ms}", "DSC_{Y}{M}{D}", "{Y}{M}{D}{h}{m}{s}{n}"]
    for _ in range(330):
        y = rng.choice([1985, 1989, 1990, 2000, 2009, 2015, 2019, 2024, 2026, 2027, 2028, 2030])
        mo = rng.choice([1, 2, 6, 12, 13, 0])
        d = rng.choice([1, 15, 28, 29, 30, 31, 0, 32])
        h, mi, s = rng.choice([0, 9, 12, 13, 23, 24]), rng.choice([0, 30, 59, 60]), rng.choice([0, 7, 59, 61])
        epoch = rng.choice([631152000, 946684800, 1500000000, 1702661287, 1790000000, 1830000000, 600000000])
        name = rng.choice(pats).format(Y=f"{y:04d}", M=f"{mo:02d}", D=f"{d:02d}", h=f"{h:02d}", m=f"{mi:02d}",
                                       s=f"{s:02d}", ms=f"{rng.randint(0, 999):03d}", n=rng.randint(1, 9999),
                                       h12=rng.choice([1, 6, 11, 12, 13, 0]), ap=rng.choice(["AM", "PM", "pm", "a.m."]),
                                       epoch=epoch)
        out.append(name + rng.choice([".jpg", ".JPG", ".heic", ".png", "", " (1).jpg", ".jpg.json"]))
    return out


FOLDER_FIXED = [
    "2019", "Poze 2019", "2019 Vacanta", "Canon 2000D", "2000D", "1989", "2027", "2028", "2018-2019", "2018 - 2019",
    "2018-19", "2018-12", "Poze 2010-2020", "2019-2023", "2019-2021", "2019-07-12", "2019.07.12 Nunta", "2019_7_3",
    "20190712", "2019-02-30", "12.07.2015", "1-7-2015", "31.06.2015", "2019 - 07 - Neptun", "2019-07", "201907",
    "2019_13", "07.2019", "7-2019", "Iulie 2019", "iulie 2019", "IULIE 2019", "July 2019", "Mai 2018",
    "Mai multe poze 2018", "2018 mai multe poze", "Noi la mare 2015", "Noi 2015", "Martie 2020", "mar 2020",
    "Sept 2019", "dec. 2019", "24 mai 2019", "24-mai-2019", "May 24, 2019", "1 Mai 2019", "12-18 iulie 2015",
    "28-3 iulie 2015", "Matei 1 an 2019", "Matei 2 ani mai 2019", "iulie-august 2019", "decembrie-ianuarie 2019",
    "Vară 2012", "Vara 2012", "Iarna 2018", "Toamna 2019", "Primavara 2020", "Summer 2016", "Fall 2016",
    "Craciun 2018", "Crăciun 2018", "CRĂCIUN 2018", "Revelion 2019", "Revelion 2018-2019", "Craciun Revelion 2018",
    "Paste 2020", "Paște 2021", "Pastele 2019", "Florii 2022", "Rusalii 2021", "1 Iunie 2019", "Ziua copilului 2019",
    "8 Martie 2020", "1 Decembrie 2018", "Ziua Nationala 2018", "Halloween 2019", "Valentine 2020", "Sf Nicolae 2019",
    "Mos Nicolae 2019", "Boboteaza 2020", "Sfanta Maria 2019", "Dragobete 2021", "Martisor 2021", "Paste aprilie 2019",
    "Paste iulie 2019", "Anul Nou 2020", "New Year 2020", "Paste 2100", "Easter 1990", "Rusalii 2024 Sinaia",
    "Revelion 2019 Brasov", "2019 Revelion", "Iarna 2018-2019", "Vara 2018-2019", "Craciun 2018-2019",
    "2019 - - Neptun", "(2019) [Vacanta]", "Vacanta_2019_Neptun", "2019 — Neptun", "2019 – Neptun – Mare",
    "Neptun 2019 07", "2019 12 24", "24.12.2019 Craciun", "2019-W12", "IMG 2019", "2019a", "a2019", "2019ani",
    "Ziua lui Matei 2019", "Concediu Grecia 2017 august", "august 2017 Grecia", "Ianuarie-Februarie 2018",
    "Nunta 12-13 iunie 2021", "Botez 5 septembrie 2020", "Septembrie, 5 2020", "September 5, 2020", "Dec 2019",
    "15 ian 2019", "Ian 2019 si Feb 2019", "2019 iulie 2020", "2019 2020", "Poze 2019 - 2020", "Revelion 2026",
    "Revelion 2027", "Craciun 2027", "2026 Vara", "2027 Iarna", "Pasti 2015", "Inviere 2016", "Xmas 2017",
    "NYE 2018", "Valentines 2019", "1 mai 2019 la mare", "noi la mare 2019 mai", "1 Martie 2019",
    "Ziua Femeii 2020", "Sf Maria 2018", "Ziua Copilului 2020 iunie", "Craciun decembrie 2019", "Craciun iulie 2019",
    "Revelion ianuarie 2019", "Primăvara 2019 Paște", "Vară 2019 Rusalii",
]
NESTED_FIXED = [
    ["Poze", "2015", "Iulie", "Neptun"], ["2015", "Vara"], ["Familie", "2016", "Craciun"], ["2016", "12-18 iulie"],
    ["2019", "Neptun"], ["Poze vechi", "Diverse"], ["2015", "2016 Mai"], ["2015", "Mai"], ["2015", "Mai multe"],
    ["2018", "Revelion"], ["2018", "Paste"], ["2018 Iarna", "Decembrie"], ["2019", "24 mai"], ["2019", "31 iunie"],
    ["2019", "iulie", "12"], ["Vacanta 2019", "Grecia", "Ziua 3"], ["2019-07", "Craciun"], ["2010-2020", "Vara"],
    ["Iulie", "2015"], ["", "2015", ""], ["   ", "Mai 2018"], ["2018-2019", "Iarna"], ["2018-2019", "Craciun"],
    ["2018-2019", "Vara"], ["Matei 1 an", "2019"], ["2017", "Grecia", "august"], ["Poze", "Telefon"],
    ["2014", "Paste", "Florii"], ["2014", "Craciun", "Revelion"], ["2014 august", "Neptun", "Vara"],
]


def folder_cases(rng: random.Random) -> list[list[str]]:
    out = [[f] for f in FOLDER_FIXED] + [list(x) for x in NESTED_FIXED]
    out += [[unicodedata.normalize("NFD", f)] for f in ("Vară 2012", "Crăciun 2018", "Paște 2021", "Ziua Națională 2018",
                                                        "Primăvara 2020", "Mărțișor 2021")]
    out += [["Ziua Naţională 2018"], ["Mărţişor 2021"], ["Toamnă 2019"], ["ÎNVIERE 2016"]]
    labels = ["Neptun", "Vacanță", "Nunta Ioanei", "Botez Matei", "Mare", "Munte", "Sinaia", "Familie", "Poze", ""]
    month_words = ["ianuarie", "Februarie", "MARTIE", "aprilie", "mai", "Iunie", "iulie", "August", "septembrie",
                   "Oct", "noiembrie", "Decembrie", "July", "may", "Dec", "sept"]
    seasons = ["Vară", "Vara", "Iarna", "Toamnă", "Primăvara", "Summer", "Winter", "Fall", "Spring"]
    holidays = ["Crăciun", "Craciun", "Revelion", "Anul Nou", "Paște", "Paste", "Pastele", "Florii", "Rusalii",
                "1 Mai", "1 Iunie", "Ziua Copilului", "1 Decembrie", "8 Martie", "Mărțișor", "Sf Nicolae", "Boboteaza",
                "Sfânta Maria", "Halloween", "Valentine", "Dragobete", "Easter", "Christmas", "New Year"]
    seps = [" ", " - ", "_", ".", "-", " – ", ", "]
    for _ in range(200):
        y = rng.choice(list(range(1988, 2029)) + [2100, 1899])
        mo, d = rng.randint(1, 13), rng.randint(1, 32)
        sep, label = rng.choice(seps), rng.choice(labels)
        pick = rng.randrange(14)
        if pick == 0:
            part = f"{y}"
        elif pick == 1:
            part = f"{label}{sep}{y}"
        elif pick == 2:
            part = f"{y}{sep}{mo:02d}{sep}{label}"
        elif pick == 3:
            part = f"{d}{sep}{rng.choice(month_words)}{sep}{y}"
        elif pick == 4:
            part = f"{rng.choice(month_words)} {y} {label}"
        elif pick == 5:
            part = f"{rng.choice(seasons)} {y}"
        elif pick == 6:
            part = f"{rng.choice(holidays)} {y}{sep}{label}"
        elif pick == 7:
            part = f"{y}{sep}{y + rng.choice([1, 2, 3, 4, -1])}"
        elif pick == 8:
            part = f"{d}-{d + rng.randint(-3, 6)} {rng.choice(month_words)} {y}"
        elif pick == 9:
            part = f"{d:02d}.{mo:02d}.{y}"
        elif pick == 10:
            part = f"{y}{mo:02d}{d:02d} {label}"
        elif pick == 11:
            part = f"{rng.choice(month_words)}-{rng.choice(month_words)} {y}"
        elif pick == 12:
            part = f"{y} {rng.choice(holidays)} {rng.choice(month_words)}"
        else:
            part = f"{label} {rng.choice(seasons)} {rng.choice(holidays)}"
        parts = [part]
        if rng.random() < 0.35:
            parts = [rng.choice(["Poze", "2019", "Familie", "2015-2016", ""])] + parts
        if rng.random() < 0.35:
            parts.append(rng.choice([label, rng.choice(month_words), rng.choice(seasons), rng.choice(holidays),
                                     f"{d} {rng.choice(month_words)}", "Ziua 2"]))
        out.append(parts)
    return out


class _FakeExif(dict):
    """What dates.py reads through Pillow's Image.getexif(): IFD0 tags, with the Exif / GPS sub-IFDs."""

    def __init__(self, ifd0: dict, sub: dict, gps: dict):
        super().__init__(ifd0)
        if sub:
            self[dates.EXIF_IFD] = 26  # the pointer tag a real IFD0 carries when the sub-IFD exists
        if gps:
            self[dates.GPS_IFD] = 100
        self._sub, self._gps = sub, gps

    def get_ifd(self, tag):
        return self._sub if tag == dates.EXIF_IFD else self._gps if tag == dates.GPS_IFD else {}


class _FakeImg:
    def __init__(self, meta: dict | None):
        self._meta = meta

    def getexif(self):
        m = self._meta
        dto, dtd, dto0, dt0 = m.get("dates") or [None] * 4
        sub = {k: v for k, v in ((dates.TAG_DATETIME_ORIGINAL, dto), (dates.TAG_DATETIME_DIGITIZED, dtd),
                                 (dates.TAG_OFFSET_TIME_ORIGINAL, m.get("offsetTime"))) if v is not None}
        ifd0 = {k: v for k, v in ((dates.TAG_DATETIME_ORIGINAL, dto0), (dates.TAG_DATETIME, dt0),
                                  (dates.TAG_MAKE, m.get("make")), (dates.TAG_MODEL, m.get("model"))) if v is not None}
        return _FakeExif(ifd0, sub, {0: b"\x02\x03\x00\x00"} if m.get("gps") else {})


def fake_img(meta):
    return _FakeImg(meta) if meta else None


def mobile_resolve(meta, name, folder, root_name, last_modified):
    """The phone's resolve order (mobile/README.md): EXIF, file name, folder name, File.lastModified ("file")."""
    dt = dates.taken_from_exif(fake_img(meta))
    if dt is not None:
        return {"taken": dt, "source": "exif", "prec": "day"}
    dt, _ = dates.taken_from_name(name or "")
    if dt is not None:
        return {"taken": dt, "source": "filename", "prec": "day"}
    hint = dates.folder_hint(dates.folder_parts(folder or "", root_name or ""))
    if hint is not None:
        dt, prec = dates.folder_placeholder(hint)
        return {"taken": dt, "source": "folder", "prec": prec}
    if last_modified is not None:
        try:
            dt = datetime.fromtimestamp(last_modified / 1000).replace(microsecond=0)
        except (OverflowError, OSError, ValueError):
            dt = None
        if dt is not None and dates.plausible(dt):
            return {"taken": dt, "source": "file", "prec": "day"}
    return {"taken": None, "source": None, "prec": None}


def gen_dates(rng: random.Random) -> Golden:
    g = Golden("dates", "app/core/dates.js", "dates.py name and folder parsing, Orthodox Easter, EXIF interpretation "
                                             "and the phone's resolve order. today = the plausibility clock.")
    today = list(TODAY)
    cs = g.group("takenFromName", "taken_from_name(name, today) -> [datetime | null, hasTime]",
                 tuple=["taken", "hasTime"])
    for n in name_cases(rng):
        cs.append(case([n, today], dates.taken_from_name, n))

    cs = g.group("parseExifDatetime", "parse_exif_datetime(value, today)")
    cs2 = g.group("parseExifRaw", "_parse_exif_raw(value): any real date of 1900..2100 (a reset camera clock)")
    vals = ["2024:07:14 10:22:31", "2024:07:14 10:22:31\x00", "2024-07-14 10:22:31.123+02:00", "2024:07:14",
            "    ", "", "0000:00:00 00:00:00", "1980:01:01 00:00:00", "2000:01:01 00:00:00", "2027:01:01 00:00:00",
            "2028:01:01 00:00:00", "1899:12:31 23:59:59", "2100:12:31 23:59:59", "2101:01:01 00:00:00", "garbage",
            "2024/7/4 9:5", "2024.07.14T10.22", "x 2024:02:30 10:00:00", "2024:02:29 10:00:00 2023:01:01 00:00:00",
            "2024:07:14 24:00:00", "  2024:07:14 10:22:31  ", "\x002024:07:14 10:22:31", "２０２４:07:14 10:22:31",
            None, 12345]
    for v in vals:
        cs.append(case([v, today], dates.parse_exif_datetime, v))
        cs2.append(case([v], dates._parse_exif_raw, v))

    cs = g.group("cameraParts", "camera_parts(make, model) -> [name, maker]", tuple=["name", "make"])
    pairs = [("FUJIFILM", "FinePix S2980"), ("Canon", "Canon PowerShot A480"), ("NIKON CORPORATION", "NIKON D3200"),
             ("  OLYMPUS\x00 IMAGING  CORP. ", "E-500\x00\x00"), ("OLYMPUS IMAGING CORP.", "FE-20"),
             ("EASTMAN KODAK COMPANY", "KODAK EASYSHARE C140"), ("Apple", "iPhone 6"), ("", "Galaxy S7"),
             ("Canon", ""), ("", ""), ("Make", "x" * 100), ("samsung", "SM-G991B"), ("SAMSUNG", "SAMSUNG ES65"),
             ("Xiaomi", "Redmi Note 8 Pro"), ("HUAWEI", "VOG-L29"), ("Sony Ericsson", "K800i"), ("LGE", "Nexus 5"),
             ("Google", "Pixel 7"), (None, "Model"), ("Make", None), (None, None), ("Ăpple", "ĂPPLE x"),
             ("NIKON", "NIKONx"), ("Le", "Le 1"), ("Ab Cd", "cd 5"), ("SONY", "DSC-RX100"), ("Make\tX", "Model\nY"),
             ("\x85Nel\x85", "M"), ("motorola", "moto g(7)"), ("Panasonic", "DMC-FZ200")]
    for make, model in pairs:
        cs.append(case([make, model], dates.camera_parts, make, model))

    metas = [None,
             {"dates": ["2024:07:14 10:22:31", None, None, None], "make": "Apple", "model": "iPhone 6", "gps": True},
             {"dates": [None, "2023:05:06 07:08:09", None, None], "make": "Canon", "model": "Canon EOS 5D"},
             {"dates": [None, None, "2022:02:03 04:05:06", None], "make": "samsung", "model": "SM-G991B"},
             {"dates": [None, None, None, "2022:02:03 04:05:06"], "make": "SAMSUNG", "model": "Digimax S600"},
             {"dates": ["0000:00:00 00:00:00", None, None, "2022:02:03 04:05:06"], "offsetTime": "+02:00"},
             {"dates": ["1985:01:01 00:00:00", None, None, None], "make": "NIKON", "model": "COOLPIX P100"},
             {"dates": ["1980:01:01 00:00:00", "2000:01:01 00:00:00", None, None], "make": "Xiaomi",
              "model": "Redmi 9", "offsetTime": "   "},
             {"dates": ["garbage", None, None, None], "make": "HUAWEI", "model": "P30"},
             {"dates": [None, None, None, None]}, {"dates": [None, None, None, None], "gps": True},
             {"dates": ["2028:01:01 00:00:00", None, None, None], "make": "Sony Ericsson", "model": "Cyber-shot K800i"},
             {"dates": ["2019:07:14 10:22:31", None, None, None], "make": "Google", "model": "Pixel 3",
              "offsetTime": "+03:00"},
             {"dates": [None, None, None, None], "make": "OnePlus", "model": "ONEPLUS A6003"},
             {"dates": [None, None, None, None], "make": "Apple", "model": ""},
             {"dates": [None, None, None, None], "make": "", "model": "Lumix"},
             {"dates": ["1899:01:01 00:00:00", None, None, "2021:01:01 00:00:00"], "make": "samsung",
              "model": "WB30F"}]
    cs = g.group("exifInfo", "exif_info(img) from a readMeta-like {dates: [DateTimeOriginal (Exif IFD), "
                             "DateTimeDigitized (Exif IFD), DateTimeOriginal (IFD0), DateTime (IFD0)], make, model, "
                             "gps, offsetTime} -> {raw, camera, make, phone}")
    cs2 = g.group("takenFromExif", "taken_from_exif(img) from the same meta (null: no EXIF)")
    for meta in metas:
        cs.append(case([meta], dates.exif_info, fake_img(meta)))
        cs2.append(case([meta, today], dates.taken_from_exif, fake_img(meta)))

    cs = g.group("orthodoxEaster", "orthodox_easter(y) for 1900..2099")
    for y in range(1900, 2100):
        cs.append(case([y], dates.orthodox_easter, y))

    folders = folder_cases(rng)
    cs = g.group("folderHint", "folder_hint(parts, today) -> {start, end, precision, label, source_part} | null")
    hints = []
    for parts in folders:
        cs.append(case([parts, today], dates.folder_hint, parts, date(*TODAY)))
        h = dates.folder_hint(parts, date(*TODAY))
        if h is not None:
            hints.append(h)
    cs = g.group("folderPlaceholder", "folder_placeholder(hint) -> [datetime, precision]", tuple=["taken", "prec"])
    seen = set()
    for h in hints:
        if (h.start, h.end, h.precision) in seen:
            continue
        seen.add((h.start, h.end, h.precision))
        cs.append(case([J(h)], dates.folder_placeholder, h))
    cs = g.group("folderParts", "folder_parts(relFolder, rootName)")
    for rel, root in [("2019/Vara", "Poze"), ("", "Poze"), ("a\\b//c", ""), ("/x/", "R"), ("", ""), (None, "Root")]:
        cs.append(case([rel, root], dates.folder_parts, rel, root))
    cs = g.group("takenFromFolder", "taken_from_folder(relFolder, rootName, today)")
    for rel, root in [("2019/Vara", "Poze"), ("Iulie/Neptun", "2015"), ("Diverse", "Poze"), ("Craciun", "2018 Iarna"),
                      ("2016/12-18 iulie", ""), ("", "Vara 2012")]:
        cs.append(case([rel, root, today], dates.taken_from_folder, rel, root))

    cs = g.group("resolve", "resolve({exif, name, folder, rootName, lastModified, today}) -> {taken, source, prec}: "
                            "EXIF, then the file name, then folder names, then File.lastModified (ms) as 'file'")
    names = ["IMG_20241215_184807.jpg", "IMG-20190101-WA0003.jpg", "IMG_1234.jpg", "DSC_20241215_184807.jpg",
             "Screenshot 2024-12-15 at 6.48.07 PM.png", "photo.jpg", "", None]
    folders2 = [("", ""), ("2019/Vara", ""), ("Iulie", "2015"), ("Diverse", "Poze"), ("Craciun 2018", "")]
    mods = [None, 1625097600000, 1625097600999, 315532800000, 1830000000000, 0, -86400000]
    for _ in range(140):
        meta = rng.choice(metas)
        name = rng.choice(names)
        folder, root = rng.choice(folders2)
        lm = rng.choice(mods)
        opts = {"exif": meta, "name": name, "folder": folder, "rootName": root, "lastModified": lm, "today": today}
        cs.append({"args": [opts], "expect": J(mobile_resolve(meta, name, folder, root, lm))})

    cs = g.group("sidecarCandidates", "sidecar_candidates(name) (Google Takeout; not used on the phone in v1)",
                 optional=True)
    for n in ["IMG_1234.jpg", "IMG_1234(1).jpg", "IMG_1234-edited.jpg", "A_really_long_file_name_that_google_takeout"
              "_cuts_short.jpg", "noext", "x.y.z", "IMG(12)-bearbeitet.HEIC"]:
        cs.append(case([n], dates.sidecar_candidates, n))
    return g


# ---------------------------------------------------------------- render geometry

def export_plan(project: dict, photos: dict, lang: str) -> list[dict]:
    """render.export_project without the pixels: every file it would write, its size, and where each photo goes
    (rect on the canvas, the crop box on the photo turned by rot, low-resolution flag), assuming every photo loads."""
    lang = "en" if lang == "en" else "ro"
    fmt = project.get("format") or {}
    kind = fmt.get("kind", "pockets")
    px = formats.is_px(fmt)
    dpi = int(fmt.get("dpi") or 300)
    bleed = float(fmt.get("bleed_mm") or 0)
    slots = fmt.get("slots") or []
    gap = max(1, round(render.GAP_MM)) if px else render.mm_to_px(render.GAP_MM, dpi)
    cells = list(render._cells(project, fmt))

    def draws(rect, cell):
        left, top, right, bottom = rect
        ids = [p for p in cell.get("photos") or [] if isinstance(p, str)]
        out = []
        for i, (pid, (a, b, c, d)) in enumerate(zip(ids, render.split_rects(right - left, bottom - top, len(ids),
                                                                              gap))):
            tw, th = c - a, d - b
            if tw < 1 or th < 1:
                continue
            photo = photos.get(pid)
            if photo is None:
                out.append({"photo": pid, "skipped": "missing"})
                continue
            rot = render._norm_rot(render._per_photo(cell.get("rot", 0), i))
            pos = render._norm_pos(render._per_photo(cell.get("pos", "center"), i))
            w, h = photo["w"], photo["h"]
            if rot in (90, 270):
                w, h = h, w
            box = render.crop_box(w, h, tw, th, pos)
            factor = (box[2] - box[0]) / tw
            entry = {"photo": pid, "stem": render._stem(photo, pid), "rect": [left + a, top + b, left + c, top + d],
                     "rot": rot, "pos": pos, "crop": list(box), "low_res": None}
            if px:
                if factor < render.LOW_FACTOR:
                    entry["low_res"] = {"factor": round(factor, 2)}
            elif factor * dpi < render.LOW_DPI:
                entry["low_res"] = {"dpi": int(round(factor * dpi))}
            out.append(entry)
        return out

    jobs = []
    if px or kind == "photobook":
        (cw, ch), rects = render._screen_rects(fmt) if px else render._photobook_rects(fmt, dpi, bleed)
        for pi in sorted({pi for pi, _, _ in cells}):
            ds = [d for p2, si, cell in cells if p2 == pi for d in draws(rects[si], cell)]
            if any("rect" in d for d in ds):
                name = render.screen_file_name(lang, pi + 1) if px else render.page_file_name(lang, pi + 1)
                jobs.append({"file": name, "size": [cw, ch], "dpi": render.SCREEN_DPI if px else dpi, "draws": ds})
    else:
        for pi, si, cell in cells:
            slot = render._print_slot(fmt, slots[si], cell, photos)
            w = render.mm_to_px(float(slot["w"]) + 2 * bleed, dpi)
            h = render.mm_to_px(float(slot["h"]) + 2 * bleed, dpi)
            ds = draws((0, 0, w, h), cell)
            stems = [d["stem"] for d in ds if "rect" in d]
            if stems:
                jobs.append({"file": render.slot_file_name(lang, pi + 1, si + 1, stems, render._MAX_STEM),
                             "size": [w, h], "dpi": dpi, "draws": ds})
    return jobs


def gen_geometry(rng: random.Random) -> Golden:
    g = Golden("geometry", "app/core/geometry.js", "render.py geometry and file names (the pixels are canvas's)")
    cs = g.group("mmToPx", "mm_to_px(mm, dpi): floor(mm * dpi / 25.4 + 0.5)")
    for _ in range(150):
        mm = rng.choice([rng.uniform(0, 600), rng.randint(0, 600), rng.randint(0, 6000) / 10, 2.0, 12.7, 25.4,
                         0.0423333, 1.2700000000000002])
        dpi = rng.choice([150, 240, 300, 600, 72])
        cs.append(case([mm, dpi], render.mm_to_px, mm, dpi))

    cs = g.group("splitRects", "split_rects(w, h, n, gap) -> [[left, top, right, bottom], ...]")
    for _ in range(60):
        args = [rng.randint(1, 4000), rng.randint(1, 4000), rng.choice([0, 1, 2, 3]), rng.choice([0, 2, 24, 47])]
        cs.append(case(args, render.split_rects, *args))
    cs = g.group("cropBox", "crop_box(w, h, tw, th, pos) -> [x0, y0, x1, y1]")
    for _ in range(80):
        args = [rng.choice([4032, 3024, 640, 1000, 6000, 1]), rng.choice([3024, 4032, 480, 1000, 4000, 1]),
                rng.choice([1181, 1772, 1000, 3, 2480]), rng.choice([1772, 1181, 1000, 7, 3508]),
                rng.choice(["center", "start", "end", "middle", None])]
        cs.append(case(args, render.crop_box, *args))
    cs = g.group("normRot", "render._norm_rot(rot): the nearest quarter turn, 0..270 (bad values: 0)")
    for v in [0, 90, 180, 270, 360, -90, 45, 44, 46, 135, 225, 315, -45, 1e9, 89.99, None, True, "90", "x", " 180 "]:
        cs.append(case([v], render._norm_rot, v))
    cs = g.group("safeName", "render._safe(text): a file-name-safe text")
    for t in ['a<b>c:d"e/f\\g|h?i*j', "x\x00y\x1fz\x7f", "  trailing.  ", "...", "", " ", "ț 😀 ok", "a. . ."]:
        cs.append(case([t], render._safe, t))
    cs = g.group("stem", "render._stem(photo, fallback)")
    for p in [{"name": "IMG_1.HEIC"}, {"name": "", "rel": "a/b/c.d.jpg"}, {"rel": "x"}, {}, None, {"name": ".hidden"},
              {"name": "noext"}, {"name": "a.b.c"}]:
        cs.append(case([p, "p123"], render._stem, p, "p123"))
    cs = g.group("slotFileName", "slot_file_name(lang, pageNo, slotNo, stems[, maxStem])")
    stems_pool = ["IMG_1234", "Vacanță la mare ț", "😀" * 70, "a" * 200, 'x<y>z:"q"', "trail. .", "ș" * 130,
                  "IMG_1", "IMG_2"]
    for _ in range(40):
        stems = rng.sample(stems_pool, rng.choice([1, 1, 2]))
        args = [rng.choice(["ro", "en"]), rng.randint(1, 1200), rng.randint(1, 12), stems]
        if rng.random() < 0.3:
            args.append(rng.choice([40, 60, 180]))
        cs.append(case(args, render.slot_file_name, *args))
    cs = g.group("pageFileName", "page_file_name(lang, n)")
    cs2 = g.group("screenFileName", "screen_file_name(lang, n)")
    for lang, n in [("ro", 1), ("en", 12), ("ro", 999), ("en", 1000)]:
        cs.append(case([lang, n], render.page_file_name, lang, n))
        cs2.append(case([lang, n], render.screen_file_name, lang, n))
    cs = g.group("txtDate", "render._txt_date(photo): album.txt's date")
    for p in [{"taken": "2010-07-14T09:12:40", "date_prec": "day"}, {"taken": "2010-07-15T12:00:00", "date_prec":
                                                                    "month"}, {"taken": "2010-07-01T12:00:00", "date_prec": "year"},
              {"taken": None}, {}, {"taken": 5}, {"taken": "2010"}, {"taken": "201", "date_prec": "year"}]:
        cs.append(case([p], render._txt_date, p))

    books = [p for p in formats.PRESETS if p["kind"] == "photobook"]
    books += [formats.from_standard("photobook", s, o, t, m, gp, 20, bleed=b)
              for s, o, t, m, gp, b in [("paper-a4", None, "5-mixed", None, None, 3), ("square-30", None, "9-grid", 0,
                                                                                        3, 5),
                                        ("paper-35x25", "landscape", "3-big-left", 0, 0, 2.5),
                                        ("paper-letter", None, "4-pinwheel", 6.35, 3.175, 0)]]
    cs = g.group("photobookRects", "render._photobook_rects(fmt, dpi, bleed) -> [[w, h], rects]",
                 tuple=["size", "rects"])
    for fmt in books:
        for dpi in (150, 300, 600):
            bleed = float(fmt.get("bleed_mm") or 0)
            cs.append(case([J(fmt), dpi, bleed], render._photobook_rects, fmt, dpi, bleed))
    screens = [p for p in formats.PRESETS if p["kind"] == "screen"]
    screens += [formats.from_standard("screen", s, None, t, None, None, 10)
                for s, t in [("screen-4k", "9-grid"), ("screen-phone", "6-grid"), ("screen-frame-7", "3-big-left")]]
    odd = copy.deepcopy(screens[0])
    odd["slots"] = [{"x": 10.5, "y": -3, "w": 700.4, "h": 900}, {"x": 1200, "y": 790.5, "w": 200, "h": 20}]
    cs = g.group("screenRects", "render._screen_rects(fmt) -> [[w, h], rects]", tuple=["size", "rects"])
    for fmt in screens + [odd]:
        cs.append(case([J(fmt)], render._screen_rects, fmt))

    photos = make_photos(rng, 30, "G", undated=0.2, unknown=0.0, dups=0.0)
    photos["p0000000low1"] = {"name": "tiny.jpg", "folder": "", "w": 320, "h": 240, "orient": "landscape",
                              "taken": None, "dup_of": None}
    pref = g.ref("photos/G", M(photos))
    cs = g.group("printSlot", "render._print_slot(fmt, slot, cell, photos)")
    for pid in ("prints-10x15", "prints-15x21", "pockets-10x15-1v"):
        fmt = formats.preset(pid)
        for photo_id in list(photos)[:6] + ["p_missing"]:
            for rot in (0, 90, [270], "x"):
                cell = {"photos": [photo_id], "pos": "center", "rot": rot}
                cs.append(case([J(fmt), J(fmt["slots"][0]), cell, pref], render._print_slot, fmt, fmt["slots"][0],
                               cell, photos))

    cs = g.group("exportPlan", "every file render.export_project writes for a project, without the pixels: "
                               "[{file, size, dpi, draws: [{photo, stem, rect, rot, pos, crop, low_res} | "
                               "{photo, skipped}]}]", optional=True)
    plan_fmts = ([formats.preset(p) for p in ("pockets-10x15-2v3h", "prints-10x15", "photobook-28x21-1",
                                              "photobook-21x21-4", "screen-fullhd-1", "pockets-10x15-2h-memo",
                                              "photobook-30x30-1", "screen-frame-1024x600-1")]
                 + books[-2:] + screens[-2:]
                 + [formats.custom("pockets", 200, 200, 1, 2, 90, 120, 5, 5, 4, bleed=3, allow_two=True)])
    for i, fmt in enumerate(plan_fmts):
        fmt = formats.with_capacity(fmt, 16)
        st = arranged(photos, fmt)
        for page in st["pages"]:
            for cell in page["slots"]:
                if cell and rng.random() < 0.3:
                    cell["rot"] = rng.choice([90, 180, 270])
                    cell["pos"] = rng.choice(["start", "end"])
        if fmt.get("allow_two") and st["pages"] and st["pages"][0]["slots"][0]:
            st["pages"][0]["slots"][0]["photos"] = [list(photos)[0], "p0000000low1"]
            st["pages"][0]["slots"][0]["rot"] = [90, 0]
        if len(st["pages"]) > 1 and st["pages"][1]["slots"][-1]:
            st["pages"][1]["slots"][-1]["photos"] = ["p_missing"]
        project = {"name": "Album", "format": fmt, **st}
        for lang in ("ro", "en")[: 1 + i % 2]:
            cs.append(case([J(project), pref, lang], export_plan, project, photos, lang))
    return g


# ---------------------------------------------------------------- slideshow

def frame_layers(r: video.Renderer, t: float) -> list[dict]:
    """What Renderer.frame(t) draws, without drawing: the segments, their crop rectangles, alpha, slide and zoom."""
    if not r.segments:
        return []
    t = min(max(0.0, float(t)), max(0.0, r.duration - 1e-6))
    ks = r.active(t)
    if not ks:
        return []

    def layer(k, alpha, dx=0.0, scale=1.0):
        seg = r.segments[k]
        if seg.kind == "title":
            return {"kind": "title", "photo": None, "rect": None, "alpha": alpha, "dx": dx, "scale": scale}
        span = seg.end - seg.start
        e = video.ease(min(1.0, max(0.0, (t - seg.start) / span)) if span > 0 else 0.0)
        fr, to = seg.clip["from"], seg.clip["to"]
        return {"kind": "clip", "photo": seg.clip["photo"],
                "rect": [float(a) + (float(b) - float(a)) * e for a, b in zip(fr, to)],
                "alpha": alpha, "dx": dx, "scale": scale}

    if len(ks) == 1:
        return [layer(ks[0], 1.0)]
    a, b = ks
    tr = r.transition_into.get(b)
    if tr is None or float(tr["seconds"]) <= 0:
        return [layer(b, 1.0)]
    q = min(1.0, max(0.0, (t - float(tr["at"])) / float(tr["seconds"])))
    kind = tr.get("type")
    if kind == "fade_black":
        return [layer(a, 1 - 2 * q)] if q < 0.5 else [layer(b, 2 * q - 1)]
    if kind == "slide":
        e = video.ease(q)
        return [layer(a, 1.0, dx=-e), layer(b, 1.0, dx=1 - e)]
    if kind == "zoom":
        z = video.ZOOM_TRANSITION_FROM
        return [layer(a, 1.0), layer(b, q, scale=z - (z - 1.0) * video.ease(q))]
    return [layer(a, 1.0), layer(b, q)]


def gen_slideshow(rng: random.Random) -> Golden:
    g = Golden("slideshow", "app/core/slideshow-core.js", "video.py: settings, captions, Ken Burns, the timeline "
                                                          "and what each frame shows")
    cs = g.group("ease", "ease(p)", tol=1e-12)
    for p in [0, 0.25, 0.5, 0.75, 1, 0.1, 0.333, -0.5, 1.5]:
        cs.append(case([p], video.ease, p))
    cs = g.group("cleanText", "clean_text(s)")
    for s in ["  a\tb\nc  ", "x​y‮z", "\x00\x1f\x7f", "ok ăîș", "priv", "a b c", "", "😀 x"]:
        cs.append(case([s], video.clean_text, s))
    cs = g.group("validateSettings", "validate_settings(settings)")
    for s in [None, {}, {"order": "date"}, {"seconds": 2.5, "transition_seconds": 0.5}, {"seconds": 1},
              {"seconds": 0.5}, {"seconds": 31}, {"seconds": True}, {"transition": "wipe"}, {"fps": 25},
              {"fps": 25.0}, {"fps": 29}, {"fps": True}, {"transition_seconds": 4}, {"transition_seconds": 3,
                                                                                     "seconds": 3},
              {"captions": "date_folder"}, {"title": {"show": False}}, {"title": {"text": " Vară\x00 2024 "}},
              {"title": {"text": "x" * 121}}, {"title": {"seconds": 0.5}}, {"title": {"foo": 1}}, {"title": "x"},
              {"skip": ["p0123456789a", "p0123456789a"]}, {"skip": ["bad"]}, {"skip": "x"},
              {"durations": {"p0123456789a": 7.25}}, {"durations": {"bad": 2}}, {"durations": {"p0123456789a": 40}},
              {"resolution": "4k"}, {"resolution": "8k"}, {"motion": "none", "fit": "fit_blur"}, {"fit": "zoom"},
              {"bogus": 1}, "x", {"seconds": 4.12345}, {"seconds": 2.0005}]:
        cs.append(case([J(s)], video.validate_settings, s))
    cs = g.group("resolutionFor", "resolution_for(fmt)")
    fmts = [{"unit": "px", "page": {"w": w, "h": h}} for w, h in (
        (1280, 800), (1024, 600), (1920, 1200), (1080, 1350), (1920, 1080), (3840, 2160), (1280, 720), (1080, 1920),
        (1080, 1080), (2048, 1536), (2752, 2064), (2360, 1640), (2560, 1600), (800, 1280), (600, 1024),
        (1640, 2360), (2064, 2752), (2000, 2000), (4000, 1000), (1100, 1000), (1000, 1100), (333, 4321))]
    fmts += [{"unit": "mm", "page": {"w": 1280, "h": 800}}, {"unit": "px", "page": {"w": 0, "h": 1}}, {"unit": "px"},
             {"unit": "px", "page": {"w": True, "h": 5}}, None]
    for f in fmts:
        cs.append(case([f], video.resolution_for, f))
    cs = g.group("defaultSettings", "default_settings(project)")
    for f in fmts[:6] + [None]:
        p = {"format": f} if f else {}
        cs.append(case([p], video.default_settings, p))
    cs = g.group("formatDate", "format_date(taken, source, lang, prec)")
    for taken, source, prec in [("2024-07-14T10:22:31", "exif", None), ("2019-07-15T12:00:00", "folder", None),
                                ("2019-07-01T12:00:00", "folder", None), ("2019-07-01T12:00:00", "folder", "day"),
                                ("2019-07-15T12:00:00", "exif", None), ("2019-03-15T12:00:00", "user", "month"),
                                ("2019-03-15T12:00:00", "user", "year"), ("bad", "exif", None), (None, None, None),
                                ("2024-07-14", "file", None), ("2024-07-14 10:22", "file", "bogus")]:
        for lang in ("ro", "en", "de"):
            cs.append(case([taken, source, lang, prec], video.format_date, taken, source, lang, prec))
    cs = g.group("formatRange", "format_range(first, last, lang)")
    for a, b in [((2024, 7, 14, 1), (2024, 7, 14, 23)), ((2024, 7, 1), (2024, 7, 30)), ((2024, 7, 1), (2024, 9, 2)),
                 ((2023, 7, 1), (2024, 3, 2)), ((2024, 1, 1), (2024, 12, 31))]:
        for lang in ("ro", "en"):
            first, last = datetime(*a), datetime(*b)
            cs.append(case([J(first), J(last), lang], video.format_range, first, last, lang))
    cs = g.group("captionFor", "caption_for(photo, mode, lang, libNames)")
    libs = {"": "Vară 2019", "k1": "Poze\x00 vechi"}
    for photo in [{"taken": "2024-07-14T10:22:31", "date_source": "exif", "folder": "2024/Neptun"},
                  {"taken": "2019-07-15T12:00:00", "date_source": "folder", "folder": ""},
                  {"taken": None, "folder": "a\\b\\c\\"}, {"taken": "2019-07-01T12:00:00", "date_source": "folder",
                                                           "lib": "k1", "date_prec": "year"},
                  {"taken": None, "lib": "zz"}]:
        for mode in ("none", "date", "date_folder"):
            for lang in ("ro", "en"):
                cs.append(case([photo, mode, lang, libs], video.caption_for, photo, mode, lang, libs))
    cs = g.group("kenBurns", "ken_burns(photoId, w, h, frameW, frameH, fit, motion) -> [from, to]",
                 tuple=["from", "to"])
    for _ in range(80):
        args = [pid_for("KB", rng.randint(0, 999)), rng.choice([4032.0, 3024.0, 1000.0, 640.0, 3000.0]),
                rng.choice([3024.0, 4032.0, 1000.0, 480.0, 1999.0]), *rng.choice(list(video.RESOLUTIONS.values())),
                rng.choice(video.FITS), rng.choice(video.MOTIONS)]
        cs.append(case(args, video.ken_burns, *args))

    cs = g.group("timeline", "timeline(project, photos, settings, lang); photos is a Map")
    cs_frames = g.group("frameState", "what Renderer.frame(t) shows at fixed times: [{kind, photo, rect, alpha, dx, "
                                      "scale}] from frameState(tl, t) + clipRectAt(clip, t)", call="frames", tol=1e-6)
    cs_count = g.group("frameCount", "frame_count(timeline)")
    photos = make_photos(rng, 24, "V", undated=0.2, unknown=0.0, dups=0.0)
    ids = list(photos)
    photos[ids[0]]["date_prec"] = "month"
    photos[ids[1]].update({"date_source": "folder", "taken": "2018-07-01T12:00:00"})
    photos[ids[2]]["w"] = 0
    photos[ids[3]]["folder"] = "Vară‮ 2019"
    pref = g.ref("photos/V", M(photos))
    fmt = formats.preset("pockets-10x15-2v3h", 30)
    st = arranged(photos, fmt)
    cells = [c for pg in st["pages"] for c in pg["slots"] if c]
    for k, c in enumerate(cells):
        if k % 5 == 1:
            c["rot"] = 90
        elif k % 7 == 2:
            c["rot"] = 270
    cells[0]["rot"] = [180, 90] if len(cells[0]["photos"]) > 1 else -90
    base_project = {"name": "Vară la mare\x00", "format": fmt, "pages": st["pages"], "lang_names": "ro"}
    settings_list = [None, {}, {"order": "date"}, {"transition": "none"}, {"transition": "fade_black", "seconds": 2},
                     {"transition": "slide", "transition_seconds": 1.5, "seconds": 3},
                     {"transition": "zoom", "motion": "none"}, {"fit": "fit_blur", "captions": "date"},
                     {"fit": "fit_black", "captions": "date_folder", "resolution": "vertical"},
                     {"title": {"show": False}, "resolution": "4k", "fps": 60},
                     {"title": {"text": "Titlu", "seconds": 1.25}, "seconds": 1, "transition_seconds": 0.8},
                     {"skip": ids[:5], "durations": {ids[6]: 7.5, ids[7]: 1.0}},
                     {"transition_seconds": 0, "resolution": "square", "fps": 24},
                     {"seconds": 2.0005, "transition_seconds": 0.0015}]
    projects = [base_project,
                {**base_project, "name": "", "lang_names": "en", "library": "/Users/ana/Poze/Vară 2019/"},
                {**base_project, "pages": st["pages"][:1], "libraries": [{"key": "", "path": "/x/Mare"}]},
                {**base_project, "pages": []}]
    for pi, project in enumerate(projects):
        for si, settings in enumerate(settings_list):
            if pi and si % 3:
                continue
            lang = [None, "en", "ro"][si % 3]
            res = outcome(video.timeline, project, photos, settings, lang)
            cs.append({"args": [J(project), pref, J(settings), lang], **res})
            tl = res.get("expect")
            if tl is None:
                continue
            cs_count.append(case([tl], video.frame_count, tl))
            tl_py = video.timeline(project, photos, settings, lang)
            r = video.Renderer(tl_py, None, width=64)
            times = [-1.0, 0.0, tl_py["duration"], tl_py["duration"] + 1]
            for clip in tl_py["clips"][:6]:
                times += [clip["start"], (clip["start"] + clip["end"]) / 2, clip["end"] - 0.001]
            for tr in tl_py["transitions"][:5]:
                times += [tr["at"] + tr["seconds"] * q for q in (0.0, 0.25, 0.5, 0.75, 0.999)]
            times = sorted(set(round(x, 6) for x in times))
            cs_frames.append({"args": [tl], "times": times, "expect": [J(frame_layers(r, t)) for t in times]})
    return g


# ---------------------------------------------------------------- main

SUITES = [("pyrt", gen_pyrt), ("sha1", gen_sha1), ("formats", gen_formats), ("layout", gen_layout),
          ("dates", gen_dates), ("geometry", gen_geometry), ("slideshow", gen_slideshow)]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default=str(ROOT / "mobile" / "tests" / "golden"))
    ap.add_argument("--seed", type=int, default=20261223)
    ap.add_argument("--only", nargs="*", help="suites to write (default: all)")
    args = ap.parse_args(argv)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for i, (name, gen) in enumerate(SUITES):
        if args.only and name not in args.only:
            continue
        rng = random.Random(args.seed * 100 + i)
        text = gen(rng).text()
        path = out / f"{name}.json"
        path.write_text(text, encoding="utf-8", newline="\n")
        n = text.count("\n   {")
        print(f"wrote {path.relative_to(ROOT) if path.is_relative_to(ROOT) else path} ({len(text.encode()) // 1024} KB,"
              f" {n} cases)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
