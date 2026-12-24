#!/usr/bin/env python3
"""The Android app's offline place names: a GeoNames table small enough to ship in the APK, so a photo's coordinates
never leave the phone (Android's Geocoder may send them to its provider).

Writes mobile/android/app/src/main/assets/places/places.bin, read by PlaceIndex.java. Needs only the standard library.

Usage (repository root):
  python tools/gen_places.py [--cache build/geonames] [--out <file>] [--names <tsv>]

  --cache   where the GeoNames downloads are kept; a file already there is reused (delete it to get today's). About
            235 MB, of which alternateNamesV2.zip is 205 MB. The downloads are never committed, only the result is.
  --names   also writes every place with a Romanian name of its own as text (country, population, main name, Romanian
            name), to look over after an update

Source: https://download.geonames.org/export/dump/, (c) GeoNames (geonames.org), CC BY 4.0, modified. What is kept:
  Romania           every settlement with a population, and every commune or county seat
  NEAR countries    cities500 (places over 500 people, and the seats of small administrative units)
  everywhere else   cities5000
City quarters, abandoned, historical and religious places are dropped: a photo from a quarter belongs to its city.

Names: GeoNames' main name, which abroad is the English one for well-known cities. The Romanian name is added only for
places abroad with 15,000 people or a capital/region seat (Roma, Viena, Londra). Inside Romania the "ro" alternate
names are not used: they hold Cyrillic spellings, old names and "Comuna ..." entries. București is the one exception.

places.bin, big-endian, rows sorted by latitude and stored by column, which deflates to about half its size:
  4 bytes   "APL1"
  8 bytes   date of the GeoNames data, YYYYMMDD (head -c 12 shows it)
  u32 n, u16 nc, then nc country codes of 2 letters
  u16[n]    latitude, as the difference to the row before; latitude = v * 180 / 65535 - 90
  u16[n]    longitude = v * 360 / 65535 - 180           (each u16 column: all high bytes, then all low bytes)
  u8[n]     country index;  u8[n] Romanian county (GeoNames admin1 code, 0 abroad);  u8[n] 8 * round(log2(population + 1))
  UTF-8     n names separated by "\\n": "name", or "Romanian name\\tmain name" when they differ
Positions are exact to about 300 m, enough to name a place.
"""

from __future__ import annotations

import argparse
import io
import math
import re
import shutil
import struct
import sys
import unicodedata
import urllib.request
import zipfile
import zlib
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "mobile" / "android" / "app" / "src" / "main" / "assets" / "places" / "places.bin"
CACHE = ROOT / "build" / "geonames"  # build/ is ignored by git
URL = "https://download.geonames.org/export/dump/"

# Where owners in Romania travel by car or for a weekend: small resorts matter there.
NEAR = frozenset("HU BG MD GR IT AT RS HR ES DE FR TR CZ SK SI ME AL MK CH PT GB CY UA PL BE NL".split())
# Sections of a city, historical, religious, abandoned/destroyed places and former capitals/regions.
SKIP_CODES = frozenset("PPLX PPLH PPLQ PPLW PPLCH PPLR".split())
# Paris' districts are coded as ordinary places ("Paris 04 Hôtel-de-Ville").
SKIP_NAME = re.compile(r"^Paris \d\d ")
SEATS = frozenset(("PPLA", "PPLA2", "PPLC"))
RO_NAME_MIN_POPULATION = 15000
BUCHAREST = "683506"
# Romanian entries that would mislead on a photo card: "Constanța" for Konstanz, "Macău" for Makó, the wrong
# "Sântgheorghe" for Hajdúböszörmény, and the names nobody uses today for Leipzig, Karlovy Vary and Edirne.
KEEP_MAIN_NAME = frozenset("2885679 717902 720292 2879139 3073803 747712".split())
# Alternate names given to the unit around a town: "Comuna Berkovița", "Orașul San Marino".
UNIT_PREFIX = re.compile(r"^(Comuna|Districtul|Municipiul|Orașul|Raionul|Statul) ")
# GeoNames mixes the old cedilla letters with the correct comma-below ones.
COMMA_BELOW = str.maketrans("şţŞŢ", "șțȘȚ")

# Columns of the "geoname" table (readme.txt on the download page).
ID, NAME, LAT, LON, FEATURE_CLASS, FEATURE_CODE, COUNTRY, ADMIN1, POPULATION = 0, 1, 4, 5, 6, 7, 8, 10, 14


def fetch(name: str, cache: Path) -> Path:
    """The named GeoNames file, downloaded once into the cache."""
    path = cache / name
    if path.is_file():
        return path
    cache.mkdir(parents=True, exist_ok=True)
    print(f"downloading {URL}{name}", file=sys.stderr)
    part = path.with_name(name + ".part")  # an interrupted download must not look like a finished one
    with urllib.request.urlopen(URL + name, timeout=60) as src, part.open("wb") as dst:
        shutil.copyfileobj(src, dst, 1 << 20)
    part.replace(path)
    return path


def rows(path: Path, member: str) -> Iterator[list[str]]:
    """The tab-separated rows of one file in a zip, read as a stream (the alternate names unpack to 790 MB)."""
    with zipfile.ZipFile(path) as z, z.open(member) as raw:
        for line in io.TextIOWrapper(raw, encoding="utf-8", newline="\n"):
            yield line.rstrip("\n").split("\t")


def data_date(path: Path, member: str) -> str:
    """The day GeoNames exported the file, as YYYYMMDD."""
    with zipfile.ZipFile(path) as z:
        return "%04d%02d%02d" % z.getinfo(member).date_time[:3]


def population(r: list[str]) -> int:
    return int(r[POPULATION] or 0)


def settlements(cache: Path, country_set: str) -> Iterator[list[str]]:
    for r in rows(fetch(country_set + ".zip", cache), country_set + ".txt"):
        if r[FEATURE_CLASS] == "P" and r[FEATURE_CODE] not in SKIP_CODES and not SKIP_NAME.match(r[NAME]):
            yield r


def choose_places(cache: Path) -> dict[str, list[str]]:
    """GeoNames id -> row of every place in the table."""
    places = {r[ID]: r for r in settlements(cache, "cities5000") if r[COUNTRY] != "RO"}
    places.update((r[ID], r) for r in settlements(cache, "cities500") if r[COUNTRY] in NEAR)
    places.update((r[ID], r) for r in settlements(cache, "RO") if population(r) > 0 or r[FEATURE_CODE] in SEATS)
    return places


def romanian_names(cache: Path, wanted: set[str]) -> dict[str, str]:
    """GeoNames id -> its best Romanian name: preferred ones first, short forms last, then the oldest entry."""
    best: dict[str, tuple] = {}
    for r in rows(fetch("alternateNamesV2.zip", cache), "alternateNamesV2.txt"):
        if r[2] != "ro" or r[1] not in wanted:
            continue
        r += [""] * (8 - len(r))
        name = UNIT_PREFIX.sub("", r[3].strip().translate(COMMA_BELOW))
        # Colloquial, historical, Cyrillic; "/" gives the German long forms ("Lahr/Schwarzwald").
        if r[6] == "1" or r[7] == "1" or not name or "/" in name or not is_latin(name):
            continue
        rank = (r[4] == "1", r[5] != "1", -int(r[0]))
        if r[1] not in best or rank > best[r[1]][0]:
            best[r[1]] = (rank, name)
    return {gid: name for gid, (_, name) in best.items()}


def is_latin(s: str) -> bool:
    return all(ord(c) < 0x250 or 0x1E00 <= ord(c) <= 0x1EFF or not unicodedata.category(c).startswith("L") for c in s)


def names_of(r: list[str], ro_names: dict[str, str]) -> tuple[str, str]:
    """(Romanian name, main name) of a place; equal for most."""
    main = r[NAME].strip()
    if r[COUNTRY] in ("RO", "MD"):
        main = main.translate(COMMA_BELOW)
    if r[ID] == BUCHAREST:
        return "București", main
    ro = ro_names.get(r[ID], main)
    # "Muş" in Turkey is the same name whether its ş has a cedilla or a comma.
    return (main, main) if ro == main.translate(COMMA_BELOW) else (ro, main)


def takes_romanian_name(r: list[str]) -> bool:
    if r[COUNTRY] == "RO" or r[ID] in KEEP_MAIN_NAME:
        return False
    return population(r) >= RO_NAME_MIN_POPULATION or r[FEATURE_CODE] in ("PPLA", "PPLC")


def split_u16(values: list[int]) -> bytes:
    """High bytes, then low bytes: neighbours are alike, so the column compresses well."""
    return bytes(v >> 8 for v in values) + bytes(v & 255 for v in values)


def encode(places: list[tuple[list[str], tuple[str, str]]], date: str) -> bytes:
    def lat16(r: list[str]) -> int:
        return round((float(r[LAT]) + 90) * 65535 / 180)

    def lon16(r: list[str]) -> int:
        return round((float(r[LON]) + 180) * 65535 / 360)

    places = sorted(places, key=lambda p: (lat16(p[0]), lon16(p[0]), int(p[0][ID])))
    table = [r for r, _ in places]
    lats = [lat16(r) for r in table]
    countries = sorted({r[COUNTRY] for r in table})
    index = {c: i for i, c in enumerate(countries)}
    if not all(re.fullmatch("[A-Z]{2}", c) for c in countries) or len(countries) > 256:
        raise ValueError(f"unexpected country codes: {countries}")
    names = [ro if ro == main else f"{ro}\t{main}" for _, (ro, main) in places]
    if any(not ro or not main or re.search(r"[\x00-\x1f]", ro + main) for _, (ro, main) in places):
        raise ValueError("an empty name, or one with control characters")
    return b"".join((
        b"APL1", date.encode("ascii"), struct.pack(">IH", len(table), len(countries)), "".join(countries).encode("ascii"),
        split_u16([b - a for a, b in zip([0] + lats, lats)]),
        split_u16([lon16(r) for r in table]),
        bytes(index[r[COUNTRY]] for r in table),
        bytes(int(r[ADMIN1]) if r[COUNTRY] == "RO" and r[ADMIN1].isdigit() else 0 for r in table),
        bytes(min(255, 8 * round(math.log2(population(r) + 1))) for r in table),
        "\n".join(names).encode("utf-8"),
    ))


def main() -> int:
    ap = argparse.ArgumentParser(description="Writes the Android app's offline table of place names.")
    ap.add_argument("--cache", type=Path, default=CACHE)
    ap.add_argument("--out", type=Path, default=OUT)
    ap.add_argument("--names", type=Path)
    args = ap.parse_args()

    chosen = choose_places(args.cache)
    ro_names = romanian_names(args.cache, {gid for gid, r in chosen.items() if takes_romanian_name(r)})
    places = [(r, names_of(r, ro_names)) for r in chosen.values()]
    date = data_date(args.cache / "cities500.zip", "cities500.txt")
    raw = encode(places, date)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_bytes(raw)

    own = [(r, n) for r, n in places if n[0] != n[1]]
    if args.names:
        own.sort(key=lambda p: (p[0][COUNTRY], -population(p[0])))
        args.names.write_text("".join(f"{r[COUNTRY]}\t{population(r)}\t{en}\t{ro}\n" for r, (ro, en) in own), "utf-8")
    print(f"{args.out}: GeoNames {date}, {len(places)} places ({sum(r[COUNTRY] == 'RO' for r, _ in places)} in Romania), "
          f"{len(own)} with a Romanian name of their own, {len(raw)} bytes, {len(zlib.compress(raw, 9))} deflated")
    return 0


if __name__ == "__main__":
    sys.exit(main())
