"""Randomized invariants of the date fixes (SPEC §12), through HTTP on a synthetic library: after any sequence of
date actions, layout edits, undo/redo, rescans, folder add/remove and photos edited in place,

- every album photo is exactly once in pages / unplaced / excluded, and unplaced is in (effective) date order;
- a date action applied again changes no date (nothing stacks), and one undo / redo restores the album exactly;
- a rescan changes nothing, and a photo edited in place (new id) keeps its date and its slot;
- no file of a photo folder is ever written (ServerTestBase.tearDown compares the folder listing).
"""

import json
import os
import random
from datetime import datetime, timedelta

from albumist import layout

from tests.test_server import ServerTestBase, camera_jpeg, listing

SEEDS = (11, 23, 58)
STEPS = 35
SET_DATES = ("2012", "2012-02", "2012-02-29", "2016-03-27", "1990-01-01", "2027-12-31")
DAY_DATES = ("2012-02-29", "2016-03-27", "2010-07-14", "2020-10-25")  # a leap day, the days the clocks change


class DateInvariantsTest(ServerTestBase):
    def setUp(self):
        super().setUp()
        lib, self.second = self.library_dir, os.path.join(self.root, "2000 Card vechi")
        k = iter(range(1000))
        for i in range(7):  # a reset clock; a camera one year off next to a phone; a folder that is fine
            camera_jpeg(os.path.join(lib, "2010 Munte Rucar", f"DSCF{i:04d}.JPG"), next(k), "FUJIFILM", "FinePix S2980",
                        (datetime(2010, 1, 1, 0, 3, 12) + timedelta(hours=7 * i)).strftime("%Y:%m:%d %H:%M:%S"))
            camera_jpeg(os.path.join(lib, "2015 - 07 - Neptun", f"IMG_{i:04d}.JPG"), next(k), "Canon",
                        "Canon PowerShot A480",
                        (datetime(2014, 7, 12, 10) + timedelta(hours=5 * i)).strftime("%Y:%m:%d %H:%M:%S"))
            camera_jpeg(os.path.join(lib, "2015 - 07 - Neptun", f"P{i:04d}.jpg"), next(k), "Apple", "iPhone 6",
                        (datetime(2015, 7, 12, 12) + timedelta(hours=6 * i)).strftime("%Y:%m:%d %H:%M:%S"))
            camera_jpeg(os.path.join(lib, "Nunta Ioana 2014", f"N{i:04d}.JPG"), next(k), "NIKON CORPORATION",
                        "NIKON D3200",
                        (datetime(2014, 9, 6, 15) + timedelta(minutes=13 * i)).strftime("%Y:%m:%d %H:%M:%S"))
            camera_jpeg(os.path.join(self.second, f"DSC{i:04d}.JPG"), next(k), "SONY", "DSC-W830",
                        (datetime(2000, 1, 1, 0, 0, 5) + timedelta(hours=11 * i)).strftime("%Y:%m:%d %H:%M:%S"))
        self.before = listing(lib)
        self.second_before = listing(self.second)

    def tearDown(self):
        self.assertEqual(listing(self.second), self.second_before, "the second photo folder must never change")
        super().tearDown()

    # --- the album as the client sees it ---

    def state(self, tag):
        view = self.wait(f"/api/projects/{self.pid}")
        photos = {p["id"]: p for p in self.api("GET", f"/api/projects/{self.pid}/photos")[1]["photos"]}
        placed = [i for pg in view["pages"] for c in pg["slots"] if c for i in c["photos"]]
        everywhere = placed + view["unplaced"] + view["excluded"]
        self.assertEqual(len(everywhere), len(set(everywhere)), f"{tag}: a photo is in the album twice")
        self.assertEqual(set(everywhere), {i for i, p in photos.items() if not p["dup_of"]},
                         f"{tag}: a photo is missing from pages/unplaced/excluded, or a foreign one is there")
        self.assertEqual(layout.sort_ids(self.app.photos(self.pid), view["unplaced"]), view["unplaced"],
                         f"{tag}: unplaced is not in date order")
        self.assertTrue(view.get("date_fixes") is None or view["date_fixes"], f"{tag}: an empty date_fixes is kept")
        model = self.api("GET", f"/api/projects/{self.pid}/dates")[1]
        self.assertEqual(view["dates"], model["summary"], tag)
        return view, photos, model

    @staticmethod
    def snap(view, photos):
        dates = sorted((p["lib"], p["rel"], p["taken"], p["date_prec"], p["date_source"]) for p in photos.values())
        return json.dumps([view["pages"], view["unplaced"], view["excluded"], view.get("date_fixes"), dates],
                          sort_keys=True)

    @staticmethod
    def dates_of(snap):
        return json.loads(snap)[4]

    def date_action(self, rnd, view, photos, model):
        folders = sorted({(p["lib"], p["folder"]) for p in photos.values()})
        ids = sorted(photos)
        lib, folder = rnd.choice(folders)
        members = sorted((p for p in photos.values() if (p["lib"], p["folder"]) == (lib, folder)),
                         key=lambda p: p["rel"])
        kind = rnd.choice(("accept", "set_rule", "shift_rule", "clear_rule", "clear_folder", "set_photos",
                           "shift_photos", "clear_photos"))
        body = {"action": kind, "move": rnd.random() < 0.6}
        if kind == "accept":
            items = [{"lib": f["lib"], "folder": f["folder"], "camera": g["camera"]}
                     for f in model["folders"] for g in f["groups"] if g["confidence"]]
            if not items:
                return None
            body["items"] = rnd.sample(items, rnd.randint(1, len(items)))
        elif kind == "set_rule":
            rule = {"lib": lib, "folder": folder, "camera": rnd.choice(sorted({p["group"] for p in members}) + [None]),
                    "kind": rnd.choice(("set", "set", "keep"))}
            if rule["kind"] == "set":
                rule.update(date=rnd.choice(SET_DATES), only=rnd.choice(("all", "undated")))
            body["rule"] = rule
        elif kind == "shift_rule":
            anchor = rnd.choice(members)
            body.update(lib=lib, folder=folder, camera=rnd.choice((anchor["group"], None)), anchor=anchor["id"],
                        date=rnd.choice(DAY_DATES), time=rnd.choice((None, "02:30", "23:59")))
        elif kind == "clear_rule":
            rules = (view.get("date_fixes") or {}).get("rules") or []
            if not rules:
                return None
            rule = rnd.choice(rules)
            body.update(lib=rule["lib"], folder=rule["folder"], camera=rule["camera"])
        elif kind == "clear_folder":
            body.update(lib=lib, folder=folder)
        else:
            body["photos"] = rnd.sample(ids, rnd.randint(1, min(10, len(ids))))
            if kind == "set_photos":
                date = rnd.choice(SET_DATES)
                body.update(date=date, time=rnd.choice((None, "23:58")) if len(date) == 10 else None)
            elif kind == "shift_photos":
                body.update(anchor=body["photos"][0], date=rnd.choice(DAY_DATES), time=rnd.choice((None, "03:15")))
        return body

    def layout_op(self, rnd, view, photos):
        cells = [(i, j, c) for i, pg in enumerate(view["pages"]) for j, c in enumerate(pg["slots"]) if c]
        kind = rnd.choice(("swap", "unplace", "exclude", "include", "compact", "place_by_date"))
        if kind == "swap" and len(cells) > 1:
            a, b = rnd.sample(cells, 2)
            return {"op": "swap", "a": {"page": a[0], "slot": a[1]}, "b": {"page": b[0], "slot": b[1]}}
        if kind == "unplace" and cells:
            a = rnd.choice(cells)
            return {"op": "unplace", "cells": [{"page": a[0], "slot": a[1]}]}
        if kind == "exclude":
            return {"op": "exclude", "photos": rnd.sample(sorted(photos), 2)}
        if kind == "include" and view["excluded"]:
            return {"op": "include", "photos": view["excluded"][:2]}
        if kind == "place_by_date" and view["unplaced"]:
            return {"op": "place_by_date", "photos": rnd.sample(view["unplaced"], min(3, len(view["unplaced"])))}
        return {"op": "compact"}

    def rescan(self):
        self.assertEqual(self.api("POST", f"/api/projects/{self.pid}/rescan", {})[0], 200)

    def run_sequence(self, seed):
        rnd = random.Random(seed)
        self.pid = self.create_project(f"Fuzz {seed}")["id"]
        base = f"/api/projects/{self.pid}"
        view, photos, model = self.state("start")
        for step in range(STEPS):
            tag = f"seed {seed} step {step}"
            pre = self.snap(view, photos)
            what = rnd.choice(("date",) * 8 + ("op", "op", "undo", "undo", "redo", "rescan", "folder", "edit"))
            if what == "date":
                body = self.date_action(rnd, view, photos, model)
                if body is None:
                    continue
                tag += f" {body['action']}"
                status, out = self.api("POST", f"{base}/dates", dict(body, version=view["version"]))
                view, photos, model = self.state(tag)
                post = self.snap(view, photos)
                if status != 200:
                    self.assertNotIn(out["error"], ("internal", "bad_state"), tag)
                    self.assertEqual(post, pre, f"{tag}: a refused action changed the album")
                    continue
                if not body["move"]:
                    self.assertEqual(json.loads(post)[0], json.loads(pre)[0], f"{tag}: pages changed without move")
                status, out = self.api("POST", f"{base}/dates", dict(body, version=view["version"]))
                if status == 200:  # the same action again: no date moves (accept may find a group to fix next)
                    view, photos, model = self.state(f"{tag} again")
                    again = self.snap(view, photos)
                    if body["action"] != "accept":
                        self.assertEqual(self.dates_of(again), self.dates_of(post), f"{tag}: applied twice, it stacked")
                    if again != post:  # a write that changed nothing records no undo step
                        self.assertEqual(self.api("POST", f"{base}/undo", {"version": view["version"]})[0], 200)
                        view, photos, model = self.state(f"{tag} undo again")
                        self.assertEqual(self.snap(view, photos), post, f"{tag}: undo of the repeat")
                if post != pre:
                    status, out = self.api("POST", f"{base}/undo", {"version": view["version"]})
                    self.assertEqual(status, 200, out)
                    view, photos, model = self.state(f"{tag} undo")
                    self.assertEqual(self.snap(view, photos), pre, f"{tag}: undo did not restore")
                    status, out = self.api("POST", f"{base}/redo", {"version": view["version"]})
                    self.assertEqual(status, 200, out)
                    view, photos, model = self.state(f"{tag} redo")
                    self.assertEqual(self.snap(view, photos), post, f"{tag}: redo did not restore")
            elif what in ("op", "undo", "redo"):
                body = self.layout_op(rnd, view, photos) if what == "op" else {}
                self.api("POST", f"{base}/{what}", dict(body, version=view["version"]))
                view, photos, model = self.state(f"{tag} {what} {body.get('op', '')}")
            elif what == "rescan":
                self.rescan()
                view, photos, model = self.state(f"{tag} rescan")
                self.assertEqual(self.snap(view, photos), pre, f"{tag}: a rescan changed the album")
            elif what == "folder":
                key = next((lib["key"] for lib in view["libraries"] if lib["path"] == self.second), None)
                body = {"add": self.second, "place": rnd.choice(("by_date", "unplaced"))} if key is None \
                    else {"remove": key}
                status, out = self.api("POST", f"{base}/folders", dict(body, version=view["version"]))
                self.assertEqual(status, 200, out)
                view, photos, model = self.state(f"{tag} folder")
            else:  # a photo edited in place: same file, new mtime, so a new id
                photo = photos[rnd.choice(sorted(i for i, p in photos.items() if p["taken_raw"]))]
                root = next(lib["path"] for lib in view["libraries"] if lib["key"] == photo["lib"])
                path = os.path.join(root, *photo["rel"].split("/"))
                st = os.stat(path)
                os.utime(path, (st.st_atime, st.st_mtime + 3600))
                self.before, self.second_before = listing(self.library_dir), listing(self.second)
                where = {(p["lib"], p["rel"]): i for i, p in photos.items()}
                self.rescan()
                view, photos, model = self.state(f"{tag} edit")
                now = {(p["lib"], p["rel"]): i for i, p in photos.items()}
                renamed = {old: now[k] for k, old in where.items()}
                self.assertNotEqual(renamed[photo["id"]], photo["id"])
                expected = json.loads(pre.replace(photo["id"], renamed[photo["id"]]))
                got = json.loads(self.snap(view, photos))
                self.assertEqual(got[:3], expected[:3], f"{tag}: an edited photo lost its place")
                self.assertEqual(got[4], expected[4], f"{tag}: an edited photo lost its date fix")

    def test_random_sequences_keep_the_album_whole(self):
        for seed in SEEDS:
            with self.subTest(seed=seed):
                self.run_sequence(seed)
