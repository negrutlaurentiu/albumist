"""albumist.datefix: grouping, detection signals at their thresholds, proposals, the overlay and the date actions.
Photos are synthetic dicts, except RealCasesTest, which scans generated JPEGs with crafted EXIF (Make, Model,
BodySerialNumber, DateTimeOriginal, GPS) through library.scan_libraries."""

import copy
import itertools
import os
import shutil
import tempfile
import unittest
from datetime import datetime, timedelta

from PIL import Image, ImageDraw

from albumist import datefix, dates, library

NOW = datetime(2026, 12, 23, 12, 0, 0)
TODAY = NOW.date()
MTIME = datetime(2024, 1, 1).timestamp()
_ids = itertools.count(1)


def ph(folder, name, raw=None, *, camera="FUJIFILM FinePix S2980", source=None, taken=None, phone=False, lib="",
       prec="day", mtime=MTIME, dup_of=None):
    """One synthetic index entry. raw: the camera clock (str); taken defaults to raw for an exif photo."""
    pid = f"p{next(_ids):011x}"
    if source is None:
        source = "exif" if raw and dates.plausible(datetime.fromisoformat(raw)) else "file"
    if taken is None:
        taken = raw if source == "exif" else "2024-01-01T00:00:00"
    return pid, {"id": pid, "lib": lib, "rel": f"{folder}/{name}" if folder else name, "name": name,
                 "folder": folder, "w": 30, "h": 20, "orient": "landscape", "taken": taken, "date_source": source,
                 "date_prec": prec, "taken_raw": raw, "camera": camera, "phone": phone, "size": 100,
                 "mtime": mtime, "dup_of": dup_of, "dhash": None}


def album(*entries):
    return dict(entries)


def series(folder, start, n, step=timedelta(minutes=30), prefix="DSCF", **kw):
    """n photos of one camera from `start`, named prefix0001..; returns a list of (id, photo)."""
    t = datetime.fromisoformat(start)
    return [ph(folder, f"{prefix}{k + 1:04d}.JPG", (t + step * k).isoformat(), **kw) for k in range(n)]


def analyse(photos, fixes=None, roots=None):
    return datefix.analyse(photos, fixes, roots if roots is not None else {"": "Poze"}, now=NOW, today=TODAY)


def folder(model, name):
    return next(f for f in model["folders"] if f["folder"] == name)


def group(model, name, camera=None):
    f = folder(model, name)
    return f["groups"][0] if camera is None else next(g for g in f["groups"] if g["camera"] == camera)


class GroupKeyTest(unittest.TestCase):
    def test_keys_and_labels(self):
        cases = [
            ({"camera": "FUJIFILM FinePix S2980", "name": "DSCF0001.JPG"}, "FUJIFILM FinePix S2980", "FinePix S2980"),
            ({"camera": "", "name": "DSCF0001.JPG"}, "~DSCF", "Poze DSCF"),
            ({"camera": "", "name": "IMG_1234.jpg"}, "~IMG_", "Poze IMG_"),
            ({"name": "1234.jpg"}, "~", ""),
            ({"camera": "  ", "name": "holidaysnaps01.jpg"}, "~HOLIDAYS", "Poze HOLIDAYS"),
            ({"camera": "Canon", "name": "a.jpg"}, "Canon", "Canon"),
        ]
        for photo, key, label in cases:
            with self.subTest(photo=photo):
                self.assertEqual(datefix.group_key(photo), key)
                self.assertEqual(datefix.group_label(key), label)
        for key, maker, label in [  # with the photos' camera_make (dates.camera_parts)
            ("OLYMPUS IMAGING CORP. FE-20", "OLYMPUS IMAGING CORP.", "FE-20"),
            ("NIKON D3200", "NIKON", "D3200"),
            ("Galaxy S7", "", "Galaxy S7"),
            ("Canon", "", "Canon"),
            ("~DSCF", "", "Poze DSCF"),
        ]:
            with self.subTest(key=key, maker=maker):
                self.assertEqual(datefix.group_label(key, maker), label)


class SignalTest(unittest.TestCase):
    """Each signal at its threshold (SPEC §12.5)."""

    def test_year_signal_at_80_percent(self):
        for wrong, flagged in ((79, False), (80, True)):
            with self.subTest(wrong=wrong):
                photos = album(*series("2015 Mare", "2014-07-10T10:00:00", wrong, step=timedelta(minutes=1)),
                               *series("2015 Mare", "2015-07-10T10:00:00", 100 - wrong, prefix="DSCX",
                                       step=timedelta(minutes=1)))
                g = group(analyse(photos), "2015 Mare")
                self.assertEqual("year" in g["signals"], flagged)

    def test_likely_needs_five_clock_photos(self):
        for n, confidence in ((4, "possible"), (5, "likely")):
            with self.subTest(n=n):
                g = group(analyse(album(*series("2015 Mare", "2014-07-10T10:00:00", n))), "2015 Mare")
                self.assertEqual((g["signals"], g["confidence"]), (["year"], confidence))
                status = folder(analyse(album(*series("2015 Mare", "2014-07-10T10:00:00", n))), "2015 Mare")["status"]
                self.assertEqual(status, "check" if n == 4 else "wrong")

    def test_reset_needs_18_hours(self):
        for hours, flagged in ((17, False), (18, True)):
            with self.subTest(hours=hours):
                photos = album(*series("2010 Munte", "2010-01-01T00:00:00", 2, step=timedelta(hours=hours)),
                               *series("2010 Munte", "2010-01-01T01:00:00", 4, step=timedelta(minutes=5),
                                       prefix="DSCG"))
                g = group(analyse(photos), "2010 Munte")
                self.assertEqual("reset" in g["signals"], flagged)

    def test_a_short_reset_in_a_folder_of_another_year_asks_the_month(self):
        # 60 photos in 9 hours from 1 January 2005 00:00 in "2008 Vacanta": too short to tell a reset clock from a
        # party by itself, but no party of 2005 belongs in that folder. Moving them to 1 January 2008 would be wrong.
        photos = album(*series("2008 Vacanta", "2005-01-01T00:00:07", 60, step=timedelta(minutes=9)))
        g = group(analyse(photos), "2008 Vacanta")
        self.assertEqual((g["signals"], g["confidence"], g["proposal"], g["ask"]),
                         (["reset", "year"], "certain", None, "month"))
        # a camera one year off in July is still shifted by the year
        g = group(analyse(album(*series("2008 Vacanta", "2007-07-10T10:00:00", 60, step=timedelta(minutes=9)))),
                  "2008 Vacanta")
        self.assertEqual((g["signals"], g["proposal"]["why"]), (["year"], "folder_year"))

    def test_reset_needs_the_first_three_days_of_january_and_60_days(self):
        for start, step, n, flagged in [
            ("2010-01-03T08:00:00", timedelta(hours=10), 5, True),
            ("2010-01-04T08:00:00", timedelta(hours=10), 5, False),   # not the first three days of January
            ("2010-01-01T08:00:00", timedelta(days=12), 6, True),     # spans 60 days
            ("2010-01-01T08:00:00", timedelta(days=13), 6, False),    # 65 days: used all winter, not a reset clock
        ]:
            with self.subTest(start=start, step=step):
                g = group(analyse(album(*series("Munte", start, n, step=step))), "Munte")
                self.assertEqual("reset" in g["signals"], flagged)

    def test_new_year_folder_is_not_flagged(self):
        # a real party: after midnight until the evening (20 h), in a folder named after it
        photos = album(*series("Revelion 2013", "2013-01-01T00:05:00", 40, step=timedelta(minutes=30)))
        model = analyse(photos)
        self.assertEqual(group(model, "Revelion 2013")["signals"], [])
        self.assertEqual(folder(model, "Revelion 2013")["status"], "ok")
        # the same photos in a folder that names only the year are a reset clock
        photos = album(*series("2013 Munte", "2013-01-01T00:05:00", 40, step=timedelta(minutes=30)))
        self.assertEqual(group(analyse(photos), "2013 Munte")["signals"], ["reset"])

    def test_new_year_trip_is_not_a_reset_when_the_phone_agrees(self):
        # 1-3 January for real: the phone photos of the same folder say the same days
        phone = series("2019 Ski", "2019-01-01T09:00:00", 8, step=timedelta(hours=6), prefix="IMG_",
                       camera="Apple iPhone 6", phone=True)
        camera = series("2019 Ski", "2019-01-01T10:00:00", 12, step=timedelta(hours=5))
        model = analyse(album(*phone, *camera))
        self.assertEqual(group(model, "2019 Ski", "FUJIFILM FinePix S2980")["signals"], [])
        self.assertEqual(folder(model, "2019 Ski")["status"], "ok")
        # a reset clock next to a phone that says July is still flagged
        phone = series("2019 Ski", "2019-07-10T09:00:00", 8, step=timedelta(hours=6), prefix="IMG_",
                       camera="Apple iPhone 6", phone=True)
        g = group(analyse(album(*phone, *camera)), "2019 Ski", "FUJIFILM FinePix S2980")
        self.assertEqual((g["signals"], g["confidence"]), (["reset", "outlier"], "certain"))

    def test_winter_and_new_year_names_fit_either_year(self):
        for name, start, flagged in [
            ("Iarna 2019", "2019-02-10T10:00:00", False),     # "winter 2019" is also January-February 2019
            ("Iarna 2019", "2020-01-10T10:00:00", False),
            ("Iarna 2019", "2018-02-10T10:00:00", True),
            ("Revelion 2018", "2018-12-31T20:00:00", False),  # the party that ended 2018, or the one that began it
            ("Revelion 2018", "2017-12-31T20:00:00", False),
            ("2018 Revelion", "2017-12-31T20:00:00", False),
            ("Revelion 2018", "2015-12-31T20:00:00", True),
            ("Revelion 2018", "2018-07-10T20:00:00", True),
        ]:
            with self.subTest(name=name, start=start):
                g = group(analyse(album(*series(name, start, 10, step=timedelta(minutes=40)))), name)
                self.assertEqual(bool(g["signals"]), flagged, g["signals"])
                self.assertEqual(g["confidence"], "likely" if flagged else None)

    def test_photos_of_many_years_are_not_judged_by_the_folder_name(self):
        # "Canon backup 2021" holds five years of photos: the name is when it was copied, not when they were taken
        photos = album(*series("Canon backup 2021", "2015-03-01T10:00:00", 30, step=timedelta(days=60)))
        model = analyse(photos)
        self.assertEqual(group(model, "Canon backup 2021")["signals"], [])
        self.assertEqual(folder(model, "Canon backup 2021")["status"], "ok")
        # half a year of photos in a folder named after one month, too
        photos = album(*series("2015 - 07 Diverse", "2014-01-05T10:00:00", 30, step=timedelta(days=6)))
        self.assertEqual(group(analyse(photos), "2015 - 07 Diverse")["signals"], [])
        # a two-week trip a year off is still flagged
        photos = album(*series("2015 - 07 Grecia", "2014-07-05T10:00:00", 30, step=timedelta(hours=11)))
        self.assertEqual(group(analyse(photos), "2015 - 07 Grecia")["signals"], ["year", "month"])
        # ... also with two stray photos from another decade among them
        stray = series("2015 - 07 Grecia", "2005-01-01T00:00:00", 2, prefix="DSCX")
        self.assertEqual(group(analyse(album(*photos.items(), *stray)), "2015 - 07 Grecia")["signals"],
                         ["year", "month", "backwards"])

    def test_a_file_time_before_1990_proves_nothing(self):
        # files unpacked without their times say 1980: that is not "the photo is later than its file"
        old = datetime(1980, 1, 1, 1).timestamp()
        photos = album(*series("2015 Mare", "2015-07-10T10:00:00", 10, mtime=old))
        self.assertEqual(group(analyse(photos), "2015 Mare")["signals"], [])

    def test_month_signal(self):
        for start, flagged in (("2015-07-30T10:00:00", False), ("2015-09-02T10:00:00", True)):
            with self.subTest(start=start):
                g = group(analyse(album(*series("2015 - 07 - Neptun", start, 5))), "2015 - 07 - Neptun")
                self.assertEqual("month" in g["signals"], flagged)
                self.assertNotIn("year", g["signals"])

    def test_impossible_at_half(self):
        for bad, flagged in ((2, False), (3, True)):
            with self.subTest(bad=bad):
                photos = album(*series("Diverse", "1980-01-01T00:00:00", bad, prefix="DSCA"),
                               *series("Diverse", "2012-05-01T10:00:00", 6 - bad, prefix="DSCB"))
                g = group(analyse(photos), "Diverse")
                self.assertEqual("impossible" in g["signals"], flagged)
                if flagged:
                    self.assertEqual(g["confidence"], "certain")

    def test_impossible_after_the_file_was_written(self):
        written = datetime(2012, 5, 1).timestamp()
        photos = album(*series("Diverse", "2012-05-04T10:00:00", 6, mtime=written))
        self.assertEqual(group(analyse(photos), "Diverse")["signals"], ["impossible"])
        photos = album(*series("Diverse", "2012-05-02T10:00:00", 6, mtime=written))  # within 2 days: fine
        self.assertEqual(group(analyse(photos), "Diverse")["signals"], [])

    def test_backwards_alone_is_possible(self):
        photos = album(*series("Munte", "2012-05-01T10:00:00", 5),
                       ph("Munte", "DSCF0006.JPG", "2011-02-01T10:00:00"))
        g = group(analyse(photos), "Munte")
        self.assertEqual((g["signals"], g["confidence"], g["proposal"], g["ask"]), (["backwards"], "possible", None,
                                                                                    "date"))

    def test_phone_group_never_flagged_and_is_the_reference(self):
        phone = series("2015 Mare", "2013-01-01T10:00:00", 10, prefix="IMG_", camera="samsung SM-G960F", phone=True)
        g = group(analyse(album(*phone)), "2015 Mare")
        self.assertEqual((g["trusted"], g["signals"], g["confidence"]), (True, [], None))

    def test_outlier_against_trusted_photos(self):
        phone = series("Mare", "2015-07-10T10:00:00", 6, prefix="IMG_", camera="Apple iPhone 6", phone=True)
        cam = series("Mare", "2014-07-11T09:00:00", 5)
        model = analyse(album(*phone, *cam))
        g = group(model, "Mare", "FUJIFILM FinePix S2980")
        self.assertEqual((g["signals"], g["confidence"]), (["outlier"], "likely"))
        self.assertEqual(g["proposal"]["why"], "other_photos")
        self.assertEqual(g["proposal"]["seconds"] % 86400, 0)
        self.assertEqual(g["proposal"]["seconds"] // 86400, 364)  # medians are 364 days and 1 hour apart
        self.assertEqual(g["ref"], {"first": "2015-07-10T10:00:00", "last": "2015-07-10T12:30:00"})
        self.assertEqual(g["undated"], 0)
        # four trusted photos are not enough of a reference
        model = analyse(album(*phone[:4], *cam))
        self.assertEqual(group(model, "Mare", "FUJIFILM FinePix S2980")["signals"], [])
        self.assertIsNone(group(model, "Mare", "FUJIFILM FinePix S2980")["ref"])

    def test_trusted_sources_are_not_clock_photos(self):
        photos = album(*series("2015 Mare", "2014-07-10T10:00:00", 5, source="filename", taken="2015-07-10T10:00:00"))
        g = group(analyse(photos), "2015 Mare")
        self.assertEqual((g["clock_photos"], g["signals"]), (0, []))

    def test_duplicates_are_skipped(self):
        photos = album(*series("2015 Mare", "2014-07-10T10:00:00", 5, dup_of="p00000000001"))
        self.assertEqual(analyse(photos)["folders"], [])


class ProposalTest(unittest.TestCase):
    def test_outlier_first(self):
        phone = series("2016 - 07 Mare", "2016-07-10T10:00:00", 6, prefix="IMG_", camera="Apple iPhone 6", phone=True)
        g = group(analyse(album(*phone, *series("2016 - 07 Mare", "2015-07-10T10:00:00", 5))), "2016 - 07 Mare",
                  "FUJIFILM FinePix S2980")
        self.assertEqual(g["proposal"]["why"], "other_photos")

    def test_folder_day_keeps_the_time_of_day(self):
        g = group(analyse(album(*series("Poze telefon 24 mai 2019", "2018-03-10T09:12:40", 5))),
                  "Poze telefon 24 mai 2019")
        p = g["proposal"]
        self.assertEqual((p["kind"], p["why"]), ("shift", "folder_day"))
        self.assertEqual(p["to"]["first"], "2019-05-24T09:12:40")
        self.assertEqual(p["seconds"], int((datetime(2019, 5, 24, 9, 12, 40) - datetime(2018, 3, 10, 9, 12, 40))
                                           .total_seconds()))

    def test_folder_year(self):
        g = group(analyse(album(*series("2015 - 07 - Neptun", "2014-07-12T10:00:00", 30))), "2015 - 07 - Neptun")
        self.assertEqual(g["signals"], ["year", "month"])
        p = g["proposal"]
        self.assertEqual((p["kind"], p["why"], p["seconds"]), ("shift", "folder_year", 365 * 86400))
        self.assertEqual(p["to"]["first"], "2015-07-12T10:00:00")

    def test_folder_year_29_february(self):
        g = group(analyse(album(*series("2017 Munte", "2016-02-29T10:00:00", 5))), "2017 Munte")
        self.assertEqual(g["proposal"]["to"]["first"], "2017-02-28T10:00:00")
        # winter 2017 runs to February 2018: the year that puts the photos inside it
        g = group(analyse(album(*series("2017 Iarna la munte", "2016-02-29T10:00:00", 5))), "2017 Iarna la munte")
        self.assertEqual(g["proposal"]["to"]["first"], "2018-02-28T10:00:00")

    def test_year_far_off_sets_the_year(self):
        # scans saved in 2020 in "1995 Nunta": the day of the scan means nothing, the folder's year is the date
        scans = series("1995 Nunta", "2020-03-14T18:00:00", 10, step=timedelta(minutes=1), prefix="scan",
                       camera="EPSON Perfection V370")
        g = group(analyse(album(*scans)), "1995 Nunta")
        self.assertEqual(g["signals"], ["year"])
        self.assertEqual(g["proposal"], {"kind": "set", "date": "1995", "only": "all", "why": "folder_year_only"})
        # three years off is still a clock set wrong: the shift keeps day and time
        g = group(analyse(album(*series("2015 Mare", "2012-07-12T10:00:00", 10))), "2015 Mare")
        self.assertEqual((g["proposal"]["why"], g["proposal"]["to"]["first"]), ("folder_year", "2015-07-12T10:00:00"))
        # with a month in the name the month is what is known
        g = group(analyse(album(*series("1995 - 08 Nunta", "2020-03-14T18:00:00", 10, camera="EPSON Perfection"))),
                  "1995 - 08 Nunta")
        self.assertEqual(g["proposal"], {"kind": "set", "date": "1995-08", "only": "all", "why": "folder_month"})

    def test_folder_month(self):
        g = group(analyse(album(*series("2015 - 07 - Neptun", "2014-02-10T10:00:00", 5))), "2015 - 07 - Neptun")
        self.assertEqual(g["proposal"], {"kind": "set", "date": "2015-07", "only": "all", "why": "folder_month"})

    def test_folder_year_only(self):
        g = group(analyse(album(*series("Vară 2012 mare", "2008-01-01T00:10:00", 10, step=timedelta(hours=3)))),
                  "Vară 2012 mare")
        self.assertEqual(set(g["signals"]) >= {"reset", "year"}, True)
        self.assertEqual(g["proposal"], {"kind": "set", "date": "2012", "only": "all", "why": "folder_year_only"})

    def test_no_proposal_asks_the_month_or_a_date(self):
        g = group(analyse(album(*series("", "2010-01-01T00:03:12", 40, step=timedelta(hours=2)))), "")
        self.assertEqual((g["proposal"], g["ask"]), (None, "date"))  # no folder name at all
        model = analyse(album(*series("", "2010-01-01T00:03:12", 40, step=timedelta(hours=2))),
                        roots={"": "2010 Munte Rucar"})
        g = group(model, "")
        self.assertEqual((g["signals"], g["confidence"], g["proposal"], g["ask"]), (["reset"], "likely", None, "month"))

    def test_undated_without_hint(self):
        photos = album(*(ph("Scanari", f"scan{k}.png", None, camera="") for k in range(3)))
        model = analyse(photos)
        f = folder(model, "Scanari")
        self.assertEqual((f["status"], f["groups"][0]["ask"], f["groups"][0]["proposal"]), ("undated", "date", None))
        g = f["groups"][0]
        self.assertEqual((g["camera"], g["clock_photos"], g["signals"], g["confidence"], g["undated"]),
                         ("~SCAN", 0, [], None, 3))
        self.assertEqual(model["summary"]["undated"], 1)
        self.assertEqual(model["summary"]["flagged_photos"], 3)


class ApplyTest(unittest.TestCase):
    def setUp(self):
        self.photos = album(*series("Munte", "2010-01-01T00:00:00", 3),
                            ph("Munte", "IMG_0001.jpg", "2010-05-01T10:00:00", camera="Apple iPhone 6", phone=True))
        self.ids = list(self.photos)

    def test_identity_when_nothing_applies(self):
        for fixes in (None, {}, {"rules": []}, {"rules": [{"lib": "", "folder": "Other", "camera": None,
                                                            "kind": "set", "date": "2012", "only": "all"}]},
                      {"rules": "junk", "photos": {"bad": 1}}):
            with self.subTest(fixes=fixes):
                self.assertIs(datefix.apply(self.photos, fixes), self.photos)

    def test_precedence_and_shared_entries(self):
        before = copy.deepcopy(self.photos)
        a, b, c, phone = self.ids
        fixes = {"rules": [
            {"lib": "", "folder": "Munte", "camera": None, "kind": "set", "date": "2010-08", "only": "all"},
            {"lib": "", "folder": "Munte", "camera": "FUJIFILM FinePix S2980", "kind": "shift", "seconds": 86400,
             "anchor": None}],
            "photos": {a: {"taken": "2011-01-01T09:00:00", "prec": "day", "how": "set"}}}
        out = datefix.apply(self.photos, fixes)
        self.assertEqual(self.photos, before)  # never mutated
        self.assertIsNot(out, self.photos)
        self.assertEqual((out[a]["taken"], out[a]["date_source"]), ("2011-01-01T09:00:00", "user"))
        self.assertEqual((out[b]["taken"], out[b]["date_source"], out[b]["date_prec"]),
                         ("2010-01-02T00:30:00", "user_shift", "day"))
        self.assertEqual((out[phone]["taken"], out[phone]["date_source"], out[phone]["date_prec"]),
                         ("2010-08-15T12:00:00", "user_folder", "month"))
        self.assertEqual((out[b]["taken_orig"], out[b]["source_orig"], out[b]["prec_orig"]),
                         ("2010-01-01T00:30:00", "exif", "day"))
        self.assertNotIn("taken_orig", out[c] if out[c] is self.photos[c] else {})

    def test_shift_from_a_1980_clock_and_implausible_left_raw(self):
        pid, p = ph("Munte", "DSCF0009.JPG", "1980-01-01T00:00:10", source="file", taken="2012-02-02T00:00:00")
        photos = {pid: p}
        rule = {"lib": "", "folder": "Munte", "camera": "FUJIFILM FinePix S2980", "kind": "shift", "anchor": None}
        out = datefix.apply(photos, {"rules": [dict(rule, seconds=int((datetime(2012, 7, 1) - datetime(1980, 1, 1))
                                                                         .total_seconds()))]})
        self.assertEqual((out[pid]["taken"], out[pid]["date_source"]), ("2012-07-01T00:00:10", "user_shift"))
        self.assertIs(datefix.apply(photos, {"rules": [dict(rule, seconds=86400)]}), photos)  # 1980-01-02: raw

    def test_set_keeps_the_shot_order(self):
        fixes = {"rules": [{"lib": "", "folder": "Munte", "camera": "FUJIFILM FinePix S2980", "kind": "set",
                            "date": "2010-07-14", "only": "all"}]}
        out = datefix.apply(self.photos, fixes)
        self.assertEqual([out[i]["taken"] for i in self.ids[:3]],
                         ["2010-07-14T12:00:00", "2010-07-14T12:00:01", "2010-07-14T12:00:02"])
        self.assertIs(out[self.ids[3]], self.photos[self.ids[3]])

    def test_set_only_undated_and_keep_stops_the_folder_rule(self):
        undated_id, undated = ph("Munte", "scan.png", None, camera="")
        photos = dict(self.photos, **{undated_id: undated})
        fixes = {"rules": [{"lib": "", "folder": "Munte", "camera": None, "kind": "set", "date": "2010",
                            "only": "undated"},
                           {"lib": "", "folder": "Munte", "camera": "Apple iPhone 6", "kind": "keep"}]}
        out = datefix.apply(photos, fixes)
        self.assertEqual((out[undated_id]["taken"], out[undated_id]["date_prec"]), ("2010-07-01T12:00:00", "year"))
        self.assertEqual(sum(1 for i in photos if out[i] is not photos[i]), 1)


class ActionTest(unittest.TestCase):
    def setUp(self):
        self.photos = album(*series("2010 Munte Rucar", "2010-01-01T00:03:12", 10, step=timedelta(hours=7)))
        self.ids = list(self.photos)
        self.cam = "FUJIFILM FinePix S2980"

    def run_action(self, body, fixes=None):
        return datefix.perform(datefix.parse_action(body), self.photos, fixes, {"": "Poze"}, NOW, TODAY)

    def test_shift_rule_does_not_stack(self):
        body = {"action": "shift_rule", "lib": "", "folder": "2010 Munte Rucar", "camera": self.cam,
                "anchor": self.ids[0], "date": "2010-07-14", "time": None}
        once, info = self.run_action(body)
        twice, _ = self.run_action(body, once)
        self.assertEqual(once, twice)
        self.assertEqual(len(once["rules"]), 1)
        self.assertEqual(once["rules"][0]["seconds"], 194 * 86400)
        self.assertEqual(info["shift_seconds"], 194 * 86400)
        out = datefix.apply(self.photos, twice)
        self.assertEqual(out[self.ids[0]]["taken"], "2010-07-14T00:03:12")

    def test_accept_twice_skips_the_fixed_group(self):
        photos = album(*series("2015 - 07 - Neptun", "2014-07-12T10:00:00", 6))
        item = {"lib": "", "folder": "2015 - 07 - Neptun", "camera": self.cam}
        fixes, info = datefix.perform(datefix.parse_action({"action": "accept", "items": [item]}), photos, None,
                                      {"": "Poze"}, NOW, TODAY)
        self.assertEqual((info["skipped"], fixes["rules"][0]["seconds"]), (0, 365 * 86400))
        again, info = datefix.perform(datefix.parse_action({"action": "accept", "items": [item]}), photos, fixes,
                                      {"": "Poze"}, NOW, TODAY)
        self.assertEqual((again, info["skipped"]), (fixes, 1))

    def test_folder_rule_replaces_group_rules_and_clears_covered_overrides(self):
        fixes, _ = self.run_action({"action": "set_photos", "photos": self.ids[:2], "date": "2011-05-01",
                                    "time": "09:00"})
        self.assertEqual(sorted(fixes["photos"]), sorted(self.ids[:2]))
        self.assertEqual(fixes["photos"][self.ids[1]]["taken"], "2011-05-01T09:00:01")
        fixes, _ = self.run_action({"action": "set_rule", "rule": {"lib": "", "folder": "2010 Munte Rucar",
                                                                   "camera": self.cam, "kind": "keep"}}, fixes)
        self.assertNotIn("photos", fixes)
        fixes, _ = self.run_action({"action": "set_rule", "rule": {"lib": "", "folder": "2010 Munte Rucar",
                                                                   "camera": None, "kind": "set", "date": "2010-08",
                                                                   "only": "all"}}, fixes)
        self.assertEqual([r["camera"] for r in fixes["rules"]], [None])
        empty, _ = self.run_action({"action": "clear_folder", "lib": "", "folder": "2010 Munte Rucar"}, fixes)
        self.assertIsNone(empty)

    def test_shift_photos_from_the_anchor(self):
        fixes, info = self.run_action({"action": "shift_photos", "photos": self.ids[2:4], "anchor": self.ids[3],
                                       "date": "2010-01-31", "time": None})
        self.assertEqual(info["shift_seconds"], 30 * 86400)
        self.assertEqual(fixes["photos"][self.ids[2]], {"taken": "2010-01-31T14:03:12", "prec": "day",
                                                        "how": "shift"})

    def test_errors(self):
        cases = [
            ({"action": "nope"}, "bad_args"),
            ({"action": "clear_photos", "photos": self.ids[:1], "extra": 1}, "bad_args"),
            ({"action": "set_photos", "photos": self.ids[:1], "date": "2015-02-30"}, "bad_date"),
            ({"action": "set_photos", "photos": self.ids[:1], "date": "15-02-2015"}, "bad_date"),
            ({"action": "set_photos", "photos": self.ids[:1], "date": "1985"}, "date_out_of_range"),
            ({"action": "set_photos", "photos": self.ids[:1], "date": "2015-02", "time": "10:00"}, "bad_args"),
            ({"action": "set_photos", "photos": ["p" + "f" * 11], "date": "2015"}, "photo_not_found"),
            ({"action": "set_photos", "photos": ["../x"], "date": "2015"}, "bad_args"),
            ({"action": "clear_photos", "photos": ["p" + "0" * 11] * 20001}, "too_many"),
            ({"action": "set_rule", "rule": {"lib": "", "folder": "Nope", "camera": None, "kind": "keep"}},
             "folder_not_found"),
            ({"action": "set_rule", "rule": {"lib": "", "folder": "2010 Munte Rucar", "camera": "Canon X",
                                             "kind": "keep"}}, "bad_args"),
            ({"action": "shift_rule", "lib": "", "folder": "2010 Munte Rucar", "camera": None,
              "anchor": self.ids[0], "date": "2010-07"}, "bad_date"),
            ({"action": "shift_rule", "lib": "", "folder": "2010 Munte Rucar", "camera": None,
              "anchor": self.ids[0], "date": f"{TODAY.year + 1}-12-31"}, "date_out_of_range"),
            ({"action": "accept", "items": [{"lib": "", "folder": "x", "camera": None}] * 201}, "too_many"),
        ]
        for body, key in cases:
            with self.subTest(body=str(body)[:80]):
                with self.assertRaises(datefix.DateFixError) as ctx:
                    self.run_action(body)
                self.assertEqual(ctx.exception.key, key)

    def test_no_camera_time(self):
        pid, p = ph("2010 Munte Rucar", "scan.png", None, camera="")
        self.photos[pid] = p
        with self.assertRaises(datefix.DateFixError) as ctx:
            self.run_action({"action": "shift_rule", "lib": "", "folder": "2010 Munte Rucar", "camera": None,
                             "anchor": pid, "date": "2010-07-14"})
        self.assertEqual(ctx.exception.key, "no_camera_time")

    def test_limits(self):
        rules = [{"lib": "", "folder": f"F{k}", "camera": None, "kind": "keep"} for k in range(400)]
        with self.assertRaises(datefix.DateFixError) as ctx:
            self.run_action({"action": "set_rule", "rule": {"lib": "", "folder": "2010 Munte Rucar",
                                                            "camera": None, "kind": "keep"}}, {"rules": rules})
        self.assertEqual(ctx.exception.key, "too_many")

    def test_rename_and_drop(self):
        a, b = self.ids[:2]
        fixes = {"rules": [{"lib": "f1234567", "folder": "x", "camera": None, "kind": "shift", "seconds": 5,
                            "anchor": {"photo": a, "date": "2010-01-01", "time": None}}],
                 "photos": {a: {"taken": "2011-01-01T00:00:00"}, b: {"taken": "2011-01-01T00:00:00"}}}
        renamed = datefix.rename(fixes, {a: "p" + "9" * 11})
        self.assertEqual(renamed["rules"][0]["anchor"]["photo"], "p" + "9" * 11)
        self.assertEqual(sorted(renamed["photos"]), sorted([b, "p" + "9" * 11]))
        self.assertEqual(datefix.drop(fixes, photos=[a]), {"rules": fixes["rules"], "photos": {b: fixes["photos"][b]}})
        self.assertIsNone(datefix.drop(fixes, photos=[a, b], lib="f1234567"))


def _exif(make=None, model=None, taken=None, serial=None, gps=False, offset=None):
    ex = Image.Exif()
    if make:
        ex[dates.TAG_MAKE] = make
    if model:
        ex[dates.TAG_MODEL] = model
    sub = ex.get_ifd(dates.EXIF_IFD)
    if taken:
        sub[dates.TAG_DATETIME_ORIGINAL] = taken
    if serial:
        sub[0xA431] = serial  # BodySerialNumber
    if offset:
        sub[dates.TAG_OFFSET_TIME_ORIGINAL] = offset
    if gps:
        ex.get_ifd(dates.GPS_IFD)[1] = "N"
    return ex.tobytes()


class RealCasesTest(unittest.TestCase):
    """The owner's kinds of folders, as generated JPEGs scanned like an album (SPEC §12.5 thresholds)."""

    @classmethod
    def setUpClass(cls):
        cls.base = tempfile.mkdtemp()
        rucar = os.path.join(cls.base, "2010 Munte Rucar")
        poze = os.path.join(cls.base, "Poze")
        n = itertools.count()

        def jpeg(root, rel, exif=None, fmt="JPEG"):
            path = os.path.join(root, *rel.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            k = next(n)
            img = Image.new("RGB", (48, 32), (k * 37 % 255, k * 91 % 255, k * 13 % 255))
            draw = ImageDraw.Draw(img)  # distinct content per photo: no two are duplicates of each other
            for j in range(4):
                x, y = (7 * k + 13 * j) % 48, (11 * k + 5 * j) % 32
                draw.rectangle([x, y, x + 48 // (j + 2), y + 32 // (j + 3)], fill=(255 - 50 * j, 30 * k % 255, 60 * j))
            img.save(path, fmt, **({"exif": exif} if exif else {}))

        t = datetime(2010, 1, 1, 0, 3, 12)
        for k in range(40):  # Fuji with a reset clock: 1-3 January 2010, DSCF sequence numbers
            jpeg(rucar, f"DSCF{k + 1:04d}.JPG", _exif("FUJIFILM", "FinePix S2980",
                                                       (t + timedelta(minutes=97 * k)).strftime("%Y:%m:%d %H:%M:%S"),
                                                       serial="2HA00001"))
        t = datetime(2014, 7, 12, 9, 0, 0)
        for k in range(25):  # one year off
            jpeg(poze, f"2015 - 07 - Neptun/IMG_{k + 1:04d}.JPG",
                 _exif("Canon", "Canon PowerShot A480", (t + timedelta(hours=5 * k)).strftime("%Y:%m:%d %H:%M:%S")))
        t = datetime(2019, 5, 24, 10, 0, 0)
        for k in range(12):  # phone, right dates
            jpeg(poze, f"Telefon 2019/IMG_{k + 1:04d}.JPG",
                 _exif("samsung", "SM-G960F", (t + timedelta(hours=k)).strftime("%Y:%m:%d %H:%M:%S"), gps=True,
                       offset="+03:00"))
        t = datetime(2013, 1, 1, 0, 5, 0)
        for k in range(30):  # a real New Year's Eve: from midnight to the next evening (~20 h)
            jpeg(poze, f"Revelion 2013/DSCN{k + 1:04d}.JPG",
                 _exif("NIKON", "COOLPIX S3100", (t + timedelta(minutes=41 * k)).strftime("%Y:%m:%d %H:%M:%S")))
        for k in range(6):  # scans: no EXIF at all
            jpeg(poze, f"Craciun 2005/scan{k + 1:02d}.png", fmt="PNG")
        for k in range(3):
            jpeg(poze, f"Scanari/scan{k + 1:02d}.png", fmt="PNG")
        libs = [{"key": "", "path": rucar}, {"key": "f0000001", "path": poze}]
        cls.photos = library.scan_libraries(libs)
        cls.roots = {"": "2010 Munte Rucar", "f0000001": "Poze"}
        cls.model = datefix.analyse(cls.photos, None, cls.roots, now=NOW, today=TODAY)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.base, ignore_errors=True)

    def folder(self, name):
        return next(f for f in self.model["folders"] if f["name"] == name)

    def test_scan_fields(self):
        fuji = next(p for p in self.photos.values() if p["name"] == "DSCF0001.JPG")
        self.assertEqual((fuji["camera"], fuji["taken_raw"], fuji["phone"], fuji["date_prec"]),
                         ("FUJIFILM FinePix S2980", "2010-01-01T00:03:12", False, "day"))
        canon = next(p for p in self.photos.values() if p["name"] == "IMG_0001.JPG" and "Neptun" in p["folder"])
        self.assertEqual(canon["camera"], "Canon PowerShot A480")
        phone = next(p for p in self.photos.values() if p["folder"] == "Telefon 2019")
        self.assertTrue(phone["phone"])
        scan = next(p for p in self.photos.values() if p["folder"] == "Craciun 2005")
        self.assertEqual((scan["taken"], scan["date_source"], scan["date_prec"]),
                         ("2005-12-25T12:00:00", "folder", "month"))
        self.assertFalse(self.model["needs_rescan"])

    def test_fuji_reset_asks_the_month(self):
        f = self.folder("2010 Munte Rucar")
        self.assertEqual((f["lib"], f["folder"], f["status"], f["photos"]), ("", "", "wrong", 40))
        self.assertEqual(f["hint"], {"start": "2010-01-01", "end": "2010-12-31", "precision": "year",
                                     "label": "Munte Rucar", "from": "2010 Munte Rucar"})
        g = f["groups"][0]
        self.assertEqual((g["camera"], g["label"], g["signals"], g["confidence"], g["proposal"], g["ask"]),
                         ("FUJIFILM FinePix S2980", "FinePix S2980", ["reset"], "likely", None, "month"))
        self.assertEqual(g["raw"]["first"], "2010-01-01T00:03:12")
        self.assertEqual(len(g["sample"]), 3)

    def test_camera_one_year_off(self):
        f = self.folder("Poze › 2015 - 07 - Neptun")
        g = f["groups"][0]
        self.assertEqual((f["status"], g["signals"], g["confidence"]), ("wrong", ["year", "month"], "likely"))
        self.assertEqual(g["label"], "PowerShot A480")  # the scanned camera_make, not a guess
        self.assertEqual((g["proposal"]["why"], g["proposal"]["seconds"]), ("folder_year", 365 * 86400))

    def test_phone_new_year_and_scans_are_not_flagged(self):
        self.assertEqual(self.folder("Poze › Telefon 2019")["status"], "ok")
        self.assertEqual(self.folder("Poze › Revelion 2013")["status"], "ok")
        self.assertEqual(self.folder("Poze › Revelion 2013")["groups"][0]["signals"], [])
        self.assertEqual(self.folder("Poze › Craciun 2005")["status"], "approx")
        self.assertEqual(self.folder("Poze › Scanari")["status"], "undated")

    def test_summary_and_order(self):
        self.assertEqual(self.model["summary"], {"wrong": 2, "undated": 1, "check": 0, "fixed": 0,
                                                 "flagged_photos": 40 + 25 + 3})
        self.assertEqual([f["status"] for f in self.model["folders"]],
                         ["wrong", "wrong", "undated", "approx", "ok", "ok"])


if __name__ == "__main__":
    unittest.main()
