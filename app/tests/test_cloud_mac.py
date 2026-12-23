"""albumist.cloud_mac (SPEC §13.3): the pure parts on every OS, the PhotoKit glue against a fake Photos/Foundation
shaped like the PyObjC API, and (macOS only) a check of the real bindings by introspection.

No test calls the real PHPhotoLibrary: the system permission prompt is never shown and the user's library is never
read. Photos are synthetic byte strings written into throwaway temp folders."""

import contextlib
import datetime as dt
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest import mock

from albumist import cloud_mac
from albumist.cloud_mac import PhotosError, Resource

try:
    import Photos as RealPhotos  # pyobjc-framework-Photos: introspected only, never asked for data
    HAVE_PHOTOS = sys.platform == "darwin"
except ImportError:
    RealPhotos, HAVE_PHOTOS = None, False

PH = cloud_mac.PHOTOS_ERROR_DOMAIN
APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def ts(*args) -> float:
    """A local wall-clock time as a POSIX timestamp."""
    return dt.datetime(*args).timestamp()


def _local_time_before_1970() -> bool:
    """Windows' C runtime has no local time before 1970 (datetime.timestamp/fromtimestamp raise OSError there). The
    Photos import only runs on macOS, where a photo dated 1850 is a timestamp like any other."""
    try:
        dt.datetime.fromtimestamp(ts(1850, 1, 2))
        return True
    except (OSError, OverflowError, ValueError):
        return False


# ---------------------------------------------------------------- the fake PhotoKit

class FakeDate:
    def __init__(self, value):
        self.value = value

    def timeIntervalSince1970(self):
        return self.value


class FakeError:
    def __init__(self, domain, code, underlying=None):
        self._domain, self._code, self._underlying = domain, code, underlying

    def domain(self):
        return self._domain

    def code(self):
        return self._code

    def userInfo(self):
        return {"NSUnderlyingError": self._underlying} if self._underlying else {}


class FakeResource:
    """One PHAssetResource. `plan` is what each write attempt does: "ok", "hang" (never answers), "orphan" (writes
    the file, never answers), "empty" (answers success but leaves an empty file) or a (domain, code) error.
    `cloud_only` fails without network access."""

    def __init__(self, rtype, filename, uti="", data=b"synthetic", plan=None, cloud_only=False):
        self.rtype, self.filename, self.uti, self.data = rtype, filename, uti, data
        self.plan, self.cloud_only = list(plan or []), cloud_only

    def type(self):
        return self.rtype

    def originalFilename(self):
        return self.filename

    def uniformTypeIdentifier(self):
        return self.uti


class FakeAsset:
    def __init__(self, local_id, created, resources, media=1, shared=False):
        self.local_id, self.created, self.resources = local_id, created, resources
        self.media, self.shared = media, shared

    def creationDate(self):
        return None if self.created is None else FakeDate(self.created)


class FakeCollection:
    def __init__(self, local_id, title, assets):
        self.local_id, self.title, self.assets = local_id, title, assets

    def localIdentifier(self):
        return self.local_id

    def localizedTitle(self):
        return self.title


class FakeFetchResult(list):
    def count(self):
        return len(self)

    def objectAtIndex_(self, i):
        return self[i]

    def firstObject(self):
        return self[0] if self else None

    def lastObject(self):
        return self[-1] if self else None


class FakeOptions:
    def __init__(self):
        self.predicate = self.sources = self.sort = self.progress = None
        self.network = None

    def setPredicate_(self, value):
        self.predicate = value

    def setIncludeAssetSourceTypes_(self, value):
        self.sources = value

    def setSortDescriptors_(self, value):
        self.sort = value

    def setNetworkAccessAllowed_(self, value):
        self.network = value

    def setProgressHandler_(self, value):
        self.progress = value


def objc_class(factory):
    return SimpleNamespace(alloc=lambda: SimpleNamespace(init=factory))


class World:
    """The state behind one fake PhotoKit: permission, library, albums, and a log of every call that matters."""

    def __init__(self, status=cloud_mac.STATUS_AUTHORIZED):
        self.status, self.answer, self.level_api = status, None, True
        self.requests, self.writes, self.fetches = [], [], 0
        self.library, self.albums, self.favorites = [], [], []

    # permission
    def request(self, level, handler):
        self.requests.append(level)
        if self.answer is not None:
            self.status = self.answer
            threading.Thread(target=handler, args=(self.answer,)).start()

    # fetches
    def apply(self, assets, opts):
        self.fetches += 1
        out = list(assets)
        pred = opts.predicate if opts is not None else None
        if pred is not None:
            fmt, args = pred
            assert fmt.startswith("mediaType == %@"), fmt
            out = [a for a in out if a.media == args[0]]
            if "creationDate != nil" in fmt:
                out = [a for a in out if a.created is not None]
            if "creationDate >= %@ AND creationDate < %@" in fmt:
                lo, hi = args[1].value, args[2].value
                out = [a for a in out if a.created is not None and lo <= a.created < hi]
        if opts is not None and opts.sources == cloud_mac.SOURCE_USER_LIBRARY:
            out = [a for a in out if not a.shared]
        if opts is not None and opts.sort:
            out.sort(key=lambda a: (a.created is None, a.created or 0))
        return FakeFetchResult(out)

    def collections_of(self, kind, subtype, _opts):
        self.fetches += 1
        if (kind, subtype) == (cloud_mac.COLLECTION_ALBUM, cloud_mac.SUBTYPE_ANY):
            return FakeFetchResult(self.albums)
        if (kind, subtype) == (cloud_mac.COLLECTION_SMART_ALBUM, cloud_mac.SUBTYPE_FAVORITES):
            return FakeFetchResult(self.favorites)
        return FakeFetchResult()

    # writes, answered on another thread like PhotoKit does
    def write(self, res, url, opts, handler):
        step = res.plan.pop(0) if res.plan else "ok"
        path = url.path()
        self.writes.append(SimpleNamespace(res=res, path=path, network=opts.network, handler=handler, step=step))
        if step == "hang":
            return
        if step == "orphan":  # the file lands but the completion never comes
            with open(path, "xb") as fh:
                fh.write(res.data)
            return

        def run():
            if res.cloud_only and not opts.network:
                return handler(FakeError(PH, cloud_mac.ERR_NETWORK_REQUIRED))
            if isinstance(step, tuple):
                return handler(FakeError(*step))
            if os.path.exists(path):  # PhotoKit refuses to overwrite
                return handler(FakeError("NSCocoaErrorDomain", 516))
            with open(path, "xb") as fh:
                fh.write(b"" if step == "empty" else res.data)
            if opts.progress:
                opts.progress(1.0)
            return handler(None)

        threading.Thread(target=run).start()

    def kit(self):
        library = SimpleNamespace(authorizationStatus=lambda: self.status,
                                  requestAuthorization_=lambda handler: self.request(None, handler))
        if self.level_api:
            library.authorizationStatusForAccessLevel_ = lambda level: self.status
            library.requestAuthorizationForAccessLevel_handler_ = self.request
        everything = self.albums + self.favorites
        photos = SimpleNamespace(
            PHPhotoLibrary=library,
            PHFetchOptions=objc_class(FakeOptions),
            PHAssetResourceRequestOptions=objc_class(FakeOptions),
            PHAsset=SimpleNamespace(
                fetchAssetsWithOptions_=lambda opts: self.apply(self.library, opts),
                fetchAssetsInAssetCollection_options_=lambda coll, opts: self.apply(coll.assets, opts)),
            PHAssetCollection=SimpleNamespace(
                fetchAssetCollectionsWithType_subtype_options_=self.collections_of,
                fetchAssetCollectionsWithLocalIdentifiers_options_=lambda ids, _o: FakeFetchResult(
                    [c for c in everything if c.local_id in ids])),
            PHAssetResource=SimpleNamespace(assetResourcesForAsset_=lambda asset: list(asset.resources)),
            PHAssetResourceManager=SimpleNamespace(
                defaultManager=lambda: SimpleNamespace(
                    writeDataForAssetResource_toFile_options_completionHandler_=self.write)),
        )
        foundation = SimpleNamespace(
            NSPredicate=SimpleNamespace(predicateWithFormat_argumentArray_=lambda fmt, args: (fmt, list(args))),
            NSSortDescriptor=SimpleNamespace(sortDescriptorWithKey_ascending_=lambda key, asc: (key, asc)),
            NSDate=SimpleNamespace(dateWithTimeIntervalSince1970_=FakeDate),
            NSURL=SimpleNamespace(fileURLWithPath_=lambda p: SimpleNamespace(path=lambda: p)),
        )
        return cloud_mac._Frameworks(Photos=photos, Foundation=foundation, pool=contextlib.nullcontext)


def heic(name="IMG_0001.HEIC", **kw):
    return FakeResource(cloud_mac.RES_PHOTO, name, "public.heic", **kw)


class KitTest(unittest.TestCase):
    """Runs cloud_mac against a fresh World, with no retry delay."""

    def setUp(self):
        self.world = World()
        patches = [mock.patch.object(cloud_mac, "_frameworks", lambda: self.world.kit()),
                   mock.patch.object(cloud_mac, "RETRY_DELAYS", (0.0, 0.0, 0.0))]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.root = tempfile.mkdtemp(prefix="albumist-cloudmac-")
        self.addCleanup(shutil.rmtree, self.root, True)
        self.dest = os.path.join(self.root, "Albumist Imports", "photos-20261223-1000")
        os.makedirs(self.dest)

    def album(self, assets, local_id="AAAA-1111/L0/040", title="Vacanta"):
        coll = FakeCollection(local_id, title, assets)
        self.world.albums.append(coll)
        self.world.library.extend(a for a in assets if a not in self.world.library)
        return "album:" + local_id

    def listing(self, folder=None):
        folder = folder or self.dest
        return sorted(os.listdir(folder))


# ---------------------------------------------------------------- pure parts

class PureTest(unittest.TestCase):
    def test_auth_name(self):
        cases = [(cloud_mac.STATUS_AUTHORIZED, "authorized"), (cloud_mac.STATUS_LIMITED, "limited"),
                 (cloud_mac.STATUS_DENIED, "denied"), (cloud_mac.STATUS_RESTRICTED, "denied"),
                 (cloud_mac.STATUS_NOT_DETERMINED, "denied"), (99, "denied")]
        for code, want in cases:
            with self.subTest(code=code):
                self.assertEqual(cloud_mac.auth_name(code), want)

    def test_choose_resource(self):
        photo, full = cloud_mac.RES_PHOTO, cloud_mac.RES_FULL_SIZE_PHOTO
        alt, paired, adjust = cloud_mac.RES_ALTERNATE_PHOTO, 9, 7
        cases = [
            ("plain HEIC", [Resource(photo, "IMG_1.HEIC", "public.heic")], 0),
            ("edited: the render", [Resource(photo, "IMG_1.HEIC"), Resource(adjust, "Adjustments.plist"),
                                    Resource(full, "FullSizeRender.jpeg", "public.jpeg")], 2),
            ("Live Photo: never the video", [Resource(paired, "IMG_1.MOV", "com.apple.quicktime-movie"),
                                             Resource(photo, "IMG_1.HEIC")], 1),
            ("edited Live Photo", [Resource(photo, "IMG_1.HEIC"), Resource(paired, "IMG_1.MOV"),
                                   Resource(10, "FullSizeRender.mov"), Resource(full, "FullSizeRender.heic")], 3),
            ("RAW only", [Resource(photo, "IMG_1.DNG", "com.adobe.raw-image")], None),
            ("RAW + JPEG pair", [Resource(photo, "IMG_1.DNG", "com.adobe.raw-image"),
                                 Resource(alt, "IMG_1.JPG", "public.jpeg")], 1),
            ("GIF", [Resource(photo, "anim.gif", "com.compuserve.gif")], None),
            ("video asset", [Resource(2, "clip.mov", "com.apple.quicktime-movie")], None),
            ("no extension, known UTI", [Resource(photo, "IMG_1", "public.heic")], 0),
            ("render unreadable, original readable", [Resource(full, "FullSizeRender.gif", "com.compuserve.gif"),
                                                      Resource(photo, "IMG_1.PNG", "public.png")], 1),
            ("nothing", [], None),
        ]
        for label, resources, want in cases:
            with self.subTest(label):
                self.assertEqual(cloud_mac.choose_resource(resources), want)

    def test_export_name(self):
        photo, full = cloud_mac.RES_PHOTO, cloud_mac.RES_FULL_SIZE_PHOTO
        cases = [
            ("original", [Resource(photo, "IMG_1234.HEIC")], 0, "IMG_1234.HEIC"),
            ("edit keeps the original's name", [Resource(photo, "IMG_1234.HEIC"),
                                                Resource(full, "FullSizeRender.jpeg")], 1, "IMG_1234.jpeg"),
            ("path segments dropped", [Resource(photo, "../../etc/vacanta.jpg")], 0, "vacanta.jpg"),
            ("backslashes dropped", [Resource(photo, "C:\\Users\\x\\poza.jpg")], 0, "poza.jpg"),
            ("no hidden files", [Resource(photo, ".ascuns.jpg")], 0, "ascuns.jpg"),
            ("control characters", [Resource(photo, "a\x00b\nc.jpg")], 0, "a b c.jpg"),
            ("only a UTI", [Resource(photo, "", "public.heic")], 0, "Photo.heic"),
            ("Windows reserved stem", [Resource(photo, "CON.jpg")], 0, "Photo.jpg"),
            ("Romanian name", [Resource(photo, "Plajă la Mamaia.jpg")], 0, "Plajă la Mamaia.jpg"),
        ]
        for label, resources, chosen, want in cases:
            with self.subTest(label):
                self.assertEqual(cloud_mac.export_name(resources, chosen), want)

    def test_parse_collection_id(self):
        good = [("album:6F5E2A1B-0C3D-4E5F-8A9B-112233445566/L0/040",
                 ("album", "6F5E2A1B-0C3D-4E5F-8A9B-112233445566/L0/040")),
                ("year:2024", ("year", 2024)), ("year:1900", ("year", 1900))]
        for value, want in good:
            with self.subTest(value):
                self.assertEqual(cloud_mac.parse_collection_id(value), want)
        bad = ["year:1899", "year:2101", "year:24", "year:2024 ", "album:", "album:../x", "album:a b",
               "album:" + "a" * 201, "/Users/someone/Pictures", "s-1234abcd", "", None, 2024, ["year:2024"]]
        for value in bad:
            with self.subTest(value=value), self.assertRaises(ValueError):
                cloud_mac.parse_collection_id(value)

    def test_years(self):
        start, end = cloud_mac.year_bounds(2024)
        self.assertEqual((start, end), (ts(2024, 1, 1), ts(2025, 1, 1)))
        cases = [((ts(2019, 12, 31, 23, 59), ts(2021, 1, 1, 0, 1)), [2019, 2020, 2021]),
                 ((ts(2021, 5, 1), ts(2019, 5, 1)), [2019, 2020, 2021]),
                 ((ts(2023, 3, 1), ts(2023, 9, 1)), [2023])]
        for (first, last), want in cases:
            with self.subTest(want=want):
                self.assertEqual(cloud_mac.years_between(first, last), want)

    @unittest.skipUnless(_local_time_before_1970(), "no local time before 1970 on this OS (Windows)")
    def test_years_before_1900_are_clamped(self):
        self.assertEqual(cloud_mac.years_between(ts(1850, 1, 2), ts(1902, 6, 1)), [1900, 1901, 1902])
        self.assertEqual(cloud_mac.year_bounds(1900), (ts(1900, 1, 1), ts(1901, 1, 1)))

    def test_collection_list(self):
        albums = [{"local_id": "B/L0/040", "title": "Zăpadă", "count": 3},
                  {"local_id": "A/L0/040", "title": "anul nou\x07", "count": 5},
                  {"local_id": "C/L0/040", "title": "Gol", "count": 0},
                  {"local_id": "A/L0/040", "title": "anul nou", "count": 5},
                  {"local_id": "bad id!", "title": "Rău", "count": 2}]
        got = cloud_mac.collection_list(albums, {2022: 10, 2024: 7, 2023: 0})
        self.assertEqual(got, [
            {"id": "album:A/L0/040", "title": "anul nou", "count": 5, "kind": "album"},
            {"id": "album:B/L0/040", "title": "Zăpadă", "count": 3, "kind": "album"},
            {"id": "year:2024", "title": "2024", "count": 7, "kind": "year"},
            {"id": "year:2022", "title": "2022", "count": 10, "kind": "year"},
        ])
        self.assertEqual(cloud_mac.collection_list([], {}), [])

    def test_classify_error(self):
        cases = [
            ([(PH, cloud_mac.ERR_NETWORK_REQUIRED)], "cloud_only"),
            ([("NSCocoaErrorDomain", 4), (PH, cloud_mac.ERR_NETWORK_REQUIRED)], "cloud_only"),
            ([(PH, cloud_mac.ERR_ACCESS_DENIED)], "denied"),
            ([(PH, cloud_mac.ERR_ACCESS_RESTRICTED)], "denied"),
            ([(PH, cloud_mac.ERR_NOT_ENOUGH_SPACE)], "disk_full"),
            ([(PH, cloud_mac.ERR_MISSING_RESOURCE)], "missing"),
            ([(PH, cloud_mac.ERR_IDENTIFIER_NOT_FOUND)], "missing"),
            ([("NSURLErrorDomain", -1001)], "retry"),
            ([("OtherDomain", cloud_mac.ERR_NETWORK_REQUIRED)], "retry"),
            ([], "retry"),
        ]
        for chain, want in cases:
            with self.subTest(chain=chain):
                self.assertEqual(cloud_mac.classify_error(chain), want)

    def test_error_chain_reads_underlying_errors(self):
        err = FakeError("NSCocoaErrorDomain", 1, FakeError(PH, cloud_mac.ERR_NETWORK_REQUIRED))
        self.assertEqual(cloud_mac._error_chain(err), [("NSCocoaErrorDomain", 1), (PH, cloud_mac.ERR_NETWORK_REQUIRED)])
        self.assertEqual(cloud_mac._error_chain(None), [])


# ---------------------------------------------------------------- availability

class AvailableTest(unittest.TestCase):
    def test_platform_and_build(self):
        def boom():
            raise AssertionError("PhotoKit must not be loaded here")

        loaded = cloud_mac._Frameworks(Photos=object(), Foundation=object(), pool=contextlib.nullcontext)

        def missing():
            raise ImportError("No module named 'Photos'")

        cases = [("Windows", "win32", True, boom, False), ("Linux", "linux", True, boom, False),
                 ("macOS from source", "darwin", False, boom, False),
                 ("packaged, PhotoKit present", "darwin", True, lambda: loaded, True),
                 ("packaged, no PyObjC Photos", "darwin", True, missing, False)]
        for label, platform, frozen, frameworks, want in cases:
            logged = self.assertLogs("albumist.cloud_mac", "WARNING") if frameworks is missing else \
                contextlib.nullcontext()
            with self.subTest(label), mock.patch.object(cloud_mac, "_frameworks", frameworks), logged:
                self.assertIs(cloud_mac.available(platform=platform, frozen=frozen), want)

    def test_without_pyobjc_every_call_fails_cleanly(self):
        with mock.patch.dict(sys.modules, {"Photos": None}), mock.patch.object(cloud_mac, "_FW", None), \
                self.assertLogs("albumist.cloud_mac", "WARNING"):
            self.assertFalse(cloud_mac.available(platform="darwin", frozen=True))
            for call in (cloud_mac.authorization_status, cloud_mac.authorize, cloud_mac.collections):
                with self.subTest(call.__name__), self.assertRaises(PhotosError) as ctx:
                    call()
                self.assertEqual(ctx.exception.key, "photos_unavailable")

    def test_module_imports_without_pyobjc(self):
        code = ("import sys; sys.modules.update(Photos=None, objc=None, Foundation=None); "
                "import albumist.cloud_mac as m; print(m.available('darwin', True), 'Photos' in sys.modules "
                "and sys.modules['Photos'] is not None)")
        out = subprocess.run([sys.executable, "-c", code], cwd=APP_DIR, capture_output=True, text=True, timeout=60)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(out.stdout.split(), ["False", "False"])


# ---------------------------------------------------------------- permission

class AuthorizeTest(KitTest):
    def test_answers(self):
        cases = [("already allowed", cloud_mac.STATUS_AUTHORIZED, None, "authorized", 0),
                 ("already refused", cloud_mac.STATUS_DENIED, None, "denied", 0),
                 ("restricted by a profile", cloud_mac.STATUS_RESTRICTED, None, "denied", 0),
                 ("asked, user allows", cloud_mac.STATUS_NOT_DETERMINED, cloud_mac.STATUS_AUTHORIZED, "authorized", 1),
                 ("asked, user picks some photos", cloud_mac.STATUS_NOT_DETERMINED, cloud_mac.STATUS_LIMITED,
                  "limited", 1),
                 ("asked, user refuses", cloud_mac.STATUS_NOT_DETERMINED, cloud_mac.STATUS_DENIED, "denied", 1)]
        for label, status, answer, want, prompts in cases:
            with self.subTest(label):
                self.world.status, self.world.answer, self.world.requests = status, answer, []
                self.assertEqual(cloud_mac.authorize(timeout=5), want)
                self.assertEqual(self.world.requests, [cloud_mac.ACCESS_READ_WRITE] * prompts)

    def test_no_answer_reads_denied_and_returns(self):
        self.world.status, self.world.answer = cloud_mac.STATUS_NOT_DETERMINED, None
        started = time.monotonic()
        self.assertEqual(cloud_mac.authorize(timeout=0.05), "denied")
        self.assertLess(time.monotonic() - started, 2)

    def test_older_macos_uses_the_old_request(self):
        self.world.level_api = False
        self.world.status, self.world.answer = cloud_mac.STATUS_NOT_DETERMINED, cloud_mac.STATUS_AUTHORIZED
        self.assertEqual(cloud_mac.authorize(timeout=5), "authorized")
        self.assertEqual(self.world.requests, [None])

    def test_status_never_prompts(self):
        for status, want in [(cloud_mac.STATUS_NOT_DETERMINED, "not_determined"),
                             (cloud_mac.STATUS_LIMITED, "limited"), (cloud_mac.STATUS_DENIED, "denied")]:
            with self.subTest(want):
                self.world.status = status
                self.assertEqual(cloud_mac.authorization_status(), want)
        self.assertEqual(self.world.requests, [])


# ---------------------------------------------------------------- listing

class CollectionsTest(KitTest):
    def test_albums_favorites_and_years(self):
        a1 = FakeAsset("1", ts(2023, 7, 14, 10), [heic()])
        a2 = FakeAsset("2", ts(2023, 12, 31, 23, 30), [heic()])
        a3 = FakeAsset("3", ts(2024, 1, 1, 0, 30), [heic()])
        clip = FakeAsset("4", ts(2024, 2, 1), [FakeResource(2, "clip.mov")], media=2)
        shared = FakeAsset("5", ts(2022, 5, 5), [heic()], shared=True)
        undated = FakeAsset("6", None, [heic()])
        self.album([a1, a2, clip], "AAAA/L0/040", "Vara")
        self.album([], "BBBB/L0/040", "Gol")
        self.world.albums.append(FakeCollection("CCCC/L0/040", "Prieteni", [shared]))
        self.world.favorites.append(FakeCollection("FAV/L0/040", "Favorites", [a3]))
        self.world.library += [a3, shared, undated]
        got = cloud_mac.collections()
        self.assertEqual(got, [
            {"id": "album:FAV/L0/040", "title": "Favorites", "count": 1, "kind": "album"},
            {"id": "album:CCCC/L0/040", "title": "Prieteni", "count": 1, "kind": "album"},
            {"id": "album:AAAA/L0/040", "title": "Vara", "count": 2, "kind": "album"},
            {"id": "year:2024", "title": "2024", "count": 1, "kind": "year"},
            {"id": "year:2023", "title": "2023", "count": 2, "kind": "year"},
        ])

    def test_empty_library(self):
        self.assertEqual(cloud_mac.collections(), [])

    def test_without_permission_nothing_is_fetched(self):
        for status in (cloud_mac.STATUS_DENIED, cloud_mac.STATUS_NOT_DETERMINED, cloud_mac.STATUS_RESTRICTED):
            with self.subTest(status=status):
                self.world.status, self.world.fetches = status, 0
                with self.assertRaises(PhotosError) as ctx:
                    cloud_mac.collections()
                self.assertEqual(ctx.exception.key, "photos_denied")
                self.assertEqual(self.world.fetches, 0)
                self.assertEqual(self.world.requests, [])

    def test_limited_access_lists(self):
        self.world.status = cloud_mac.STATUS_LIMITED
        self.album([FakeAsset("1", ts(2020, 1, 2), [heic()])])
        self.assertEqual([c["id"] for c in cloud_mac.collections()], ["album:AAAA-1111/L0/040", "year:2020"])


# ---------------------------------------------------------------- export

class ExportTest(KitTest):
    def test_writes_originals_with_dates(self):
        created = ts(2023, 7, 14, 10, 22, 31)
        plain = FakeAsset("1", created, [heic("IMG_0001.HEIC", data=b"heic-bytes")])
        live = FakeAsset("2", created + 60, [FakeResource(9, "IMG_0002.MOV", data=b"video"),
                                             heic("IMG_0002.HEIC", data=b"live-still")])
        edited = FakeAsset("3", created + 120, [heic("IMG_0003.HEIC", data=b"original"),
                                                FakeResource(cloud_mac.RES_FULL_SIZE_PHOTO, "FullSizeRender.jpeg",
                                                             "public.jpeg", data=b"edited-render")])
        raw = FakeAsset("4", created + 180, [FakeResource(cloud_mac.RES_PHOTO, "IMG_0004.DNG", "com.adobe.raw-image")])
        seen = []
        result = cloud_mac.export(self.album([plain, live, edited, raw]), self.dest,
                                  progress=lambda d, t: seen.append((d, t)))
        self.assertEqual(result, {"total": 4, "written": 3, "skipped": 1, "skipped_cloud_only": 0, "failed": 0,
                                  "bytes": len(b"heic-bytes") + len(b"live-still") + len(b"edited-render")})
        self.assertEqual(self.listing(), ["IMG_0001.HEIC", "IMG_0002.HEIC", "IMG_0003.jpeg"])
        with open(os.path.join(self.dest, "IMG_0003.jpeg"), "rb") as fh:
            self.assertEqual(fh.read(), b"edited-render")
        dated = [("IMG_0001.HEIC", created), ("IMG_0002.HEIC", created + 60), ("IMG_0003.jpeg", created + 120)]
        for name, when in dated:
            self.assertAlmostEqual(os.stat(os.path.join(self.dest, name)).st_mtime, when, places=3)
        self.assertNotIn("IMG_0002.MOV", [os.path.basename(w.res.filename) for w in self.world.writes])
        self.assertEqual(seen, [(0, 4), (1, 4), (2, 4), (3, 4), (4, 4)])

    def test_cloud_only_needs_consent(self):
        for download, want_written, want_cloud in [(False, 1, 1), (True, 2, 0)]:
            with self.subTest(download=download):
                self.world = World()
                local = FakeAsset("1", ts(2022, 1, 1), [heic("IMG_L.HEIC")])
                remote = FakeAsset("2", ts(2022, 1, 2), [heic("IMG_R.HEIC", cloud_only=True)])
                dest = tempfile.mkdtemp(dir=self.root)
                result = cloud_mac.export(self.album([local, remote]), dest, download=download)
                self.assertEqual((result["written"], result["skipped_cloud_only"]), (want_written, want_cloud))
                self.assertEqual({w.network for w in self.world.writes}, {download})
                self.assertEqual(len(self.world.writes), 2)  # a cloud-only refusal is not retried

    def test_retries(self):
        flaky = FakeAsset("1", ts(2021, 1, 1), [heic("IMG_F.HEIC", plan=[("NSURLErrorDomain", -1001), "empty", "ok"])])
        broken = FakeAsset("2", ts(2021, 1, 2), [heic("IMG_B.HEIC", plan=[("NSURLErrorDomain", -1005)] * 9)])
        missing = FakeAsset("3", ts(2021, 1, 3), [heic("IMG_M.HEIC", plan=[(PH, cloud_mac.ERR_MISSING_RESOURCE)])])
        with self.assertLogs("albumist.cloud_mac", "WARNING") as logs:
            result = cloud_mac.export(self.album([flaky, broken, missing]), self.dest)
        self.assertEqual(sum("could not be exported" in line for line in logs.output), 2)
        self.assertEqual((result["written"], result["failed"]), (1, 2))
        attempts = {}
        for w in self.world.writes:
            attempts[w.res.filename] = attempts.get(w.res.filename, 0) + 1
        self.assertEqual(attempts, {"IMG_F.HEIC": 3, "IMG_B.HEIC": 1 + len(cloud_mac.RETRY_DELAYS), "IMG_M.HEIC": 1})
        self.assertEqual(self.listing(), ["IMG_F.HEIC"])

    def test_a_silent_write_is_retried(self):
        # "hang": nothing happens until the completion arrives late with a file; "orphan": the file lands but the
        # completion never comes. Either way only the retried photo stays.
        for step in ("hang", "orphan"):
            with self.subTest(step):
                self.world = World()
                dest = tempfile.mkdtemp(dir=self.root)
                asset = FakeAsset("1", ts(2021, 1, 1), [heic("IMG_S.HEIC", plan=[step, "ok"])])
                with mock.patch.object(cloud_mac, "WRITE_IDLE_SECONDS", 0.3), \
                        self.assertLogs("albumist.cloud_mac", "INFO") as logs:
                    result = cloud_mac.export(self.album([asset]), dest)
                self.assertIn("no sign of life", "".join(logs.output))
                self.assertEqual(result["written"], 1)
                self.assertEqual(self.listing(dest), ["IMG_S.HEIC"])
                late = self.world.writes[0]
                if step == "hang":
                    with open(late.path, "wb") as fh:
                        fh.write(b"late")
                    late.handler(None)
                self.assertEqual(self.listing(dest), ["IMG_S.HEIC"])

    def test_name_clashes_never_overwrite(self):
        with open(os.path.join(self.dest, "IMG_0001.HEIC"), "wb") as fh:
            fh.write(b"already here")
        assets = [FakeAsset(str(i), ts(2020, 1, i + 1), [heic("IMG_0001.HEIC", data=b"new %d" % i)]) for i in range(2)]
        cloud_mac.export(self.album(assets), self.dest)
        self.assertEqual(self.listing(), ["IMG_0001 (2).HEIC", "IMG_0001 (3).HEIC", "IMG_0001.HEIC"])
        with open(os.path.join(self.dest, "IMG_0001.HEIC"), "rb") as fh:
            self.assertEqual(fh.read(), b"already here")

    def test_year(self):
        assets = [FakeAsset("1", ts(2022, 12, 31, 23, 59), [heic("IMG_A.HEIC")]),
                  FakeAsset("2", ts(2023, 1, 1, 0, 0), [heic("IMG_B.HEIC")]),
                  FakeAsset("3", ts(2023, 12, 31, 23, 59), [heic("IMG_C.HEIC")]),
                  FakeAsset("4", ts(2023, 6, 1), [heic("IMG_D.HEIC")], shared=True)]
        self.world.library += assets
        result = cloud_mac.export("year:2023", self.dest)
        self.assertEqual((result["total"], result["written"]), (2, 2))
        self.assertEqual(self.listing(), ["IMG_B.HEIC", "IMG_C.HEIC"])

    def test_refusals_before_any_write(self):
        cases = [("unknown id", "album:../../x", ValueError, None),
                 ("a path instead of an id", "/Users/someone/Pictures", ValueError, None),
                 ("album gone", "album:GONE/L0/040", PhotosError, "cloud_source_gone"),
                 ("no permission", "year:2023", PhotosError, "photos_denied")]
        for label, cid, exc, key in cases:
            with self.subTest(label):
                self.world.status = cloud_mac.STATUS_DENIED if key == "photos_denied" else cloud_mac.STATUS_AUTHORIZED
                with self.assertRaises(exc) as ctx:
                    cloud_mac.export(cid, self.dest)
                if key:
                    self.assertEqual(ctx.exception.key, key)
                self.assertEqual(self.world.writes, [])
                self.assertEqual(self.listing(), [])
        with self.assertRaises(FileNotFoundError):
            cloud_mac.export("year:2023", os.path.join(self.root, "missing"))

    def test_fatal_errors_remove_what_this_export_wrote(self):
        cases = [("access revoked mid-way", [(PH, cloud_mac.ERR_ACCESS_DENIED)], None, "photos_denied"),
                 ("PhotoKit reports a full disk", [(PH, cloud_mac.ERR_NOT_ENOUGH_SPACE)], None, "disk_full"),
                 ("free space below the reserve", ["ok"], 1024, "disk_full")]
        for label, plan, free, key in cases:
            with self.subTest(label):
                self.world = World()
                dest = tempfile.mkdtemp(dir=self.root)
                with open(os.path.join(dest, "keep.jpg"), "wb") as fh:
                    fh.write(b"not ours")
                first = FakeAsset("1", ts(2020, 1, 1), [heic("IMG_1.HEIC")])
                second = FakeAsset("2", ts(2020, 1, 2), [heic("IMG_2.HEIC", plan=plan)])
                real_usage = shutil.disk_usage

                def usage(path):
                    if free is not None and len(self.world.writes) >= 1:
                        return real_usage(path)._replace(free=free)
                    return real_usage(path)

                with mock.patch.object(cloud_mac.shutil, "disk_usage", usage), self.assertRaises(PhotosError) as ctx:
                    cloud_mac.export(self.album([first, second]), dest)
                self.assertEqual(ctx.exception.key, key)
                self.assertEqual(self.listing(dest), ["keep.jpg"])

    def test_cancel_between_photos(self):
        cancel = threading.Event()
        assets = [FakeAsset(str(i), ts(2020, 1, i + 1), [heic(f"IMG_{i}.HEIC")]) for i in range(5)]
        with open(os.path.join(self.dest, "keep.jpg"), "wb") as fh:
            fh.write(b"not ours")

        def progress(done, total):
            if done == 2:
                cancel.set()

        with self.assertRaises(cloud_mac.Cancelled):
            cloud_mac.export(self.album(assets), self.dest, progress=progress, cancel=cancel)
        self.assertEqual(len(self.world.writes), 2)
        self.assertEqual(self.listing(), ["keep.jpg"])
        self.assertTrue(os.path.isdir(self.dest))

    def test_cancel_during_a_download(self):
        cancel = threading.Event()
        asset = FakeAsset("1", ts(2020, 1, 1), [heic("IMG_H.HEIC", plan=["hang"])])
        threading.Timer(0.2, cancel.set).start()
        started = time.monotonic()
        with self.assertRaises(cloud_mac.Cancelled):
            cloud_mac.export(self.album([asset]), self.dest, cancel=cancel, download=True)
        self.assertLess(time.monotonic() - started, 3)
        late = self.world.writes[0]
        with open(late.path, "wb") as fh:  # PhotoKit finishes after the user cancelled
            fh.write(b"late")
        late.handler(None)
        self.assertEqual(self.listing(), [])

    def test_nothing_written_outside_the_import_folder(self):
        def snapshot():
            return {os.path.join(d, f) for d, _, files in os.walk(self.root) for f in files}

        before = snapshot()
        assets = [FakeAsset("1", ts(2020, 1, 1), [heic("../../escape.HEIC")]),
                  FakeAsset("2", ts(2020, 1, 2), [heic("/abs/olute.HEIC")])]
        cloud_mac.export(self.album(assets), self.dest)
        added = snapshot() - before
        self.assertEqual(len(added), 2)
        for path in added:
            self.assertEqual(os.path.dirname(path), self.dest)
        for w in self.world.writes:
            self.assertEqual(os.path.dirname(w.path), self.dest)


# ---------------------------------------------------------------- the real bindings (introspection only)

@unittest.skipUnless(HAVE_PHOTOS, "pyobjc-framework-Photos is macOS only")
class RealBindingsTest(unittest.TestCase):
    """The numbers and selectors cloud_mac relies on, read from PyObjC without calling PHPhotoLibrary."""

    def test_constants(self):
        cases = [("ACCESS_READ_WRITE", "PHAccessLevelReadWrite"),
                 ("STATUS_NOT_DETERMINED", "PHAuthorizationStatusNotDetermined"),
                 ("STATUS_RESTRICTED", "PHAuthorizationStatusRestricted"),
                 ("STATUS_DENIED", "PHAuthorizationStatusDenied"),
                 ("STATUS_AUTHORIZED", "PHAuthorizationStatusAuthorized"),
                 ("STATUS_LIMITED", "PHAuthorizationStatusLimited"),
                 ("RES_PHOTO", "PHAssetResourceTypePhoto"),
                 ("RES_ALTERNATE_PHOTO", "PHAssetResourceTypeAlternatePhoto"),
                 ("RES_FULL_SIZE_PHOTO", "PHAssetResourceTypeFullSizePhoto"),
                 ("MEDIA_IMAGE", "PHAssetMediaTypeImage"),
                 ("COLLECTION_ALBUM", "PHAssetCollectionTypeAlbum"),
                 ("COLLECTION_SMART_ALBUM", "PHAssetCollectionTypeSmartAlbum"),
                 ("SUBTYPE_ANY", "PHAssetCollectionSubtypeAny"),
                 ("SUBTYPE_FAVORITES", "PHAssetCollectionSubtypeSmartAlbumFavorites"),
                 ("SOURCE_USER_LIBRARY", "PHAssetSourceTypeUserLibrary"),
                 ("PHOTOS_ERROR_DOMAIN", "PHPhotosErrorDomain"),
                 ("ERR_NETWORK_REQUIRED", "PHPhotosErrorNetworkAccessRequired"),
                 ("ERR_ACCESS_DENIED", "PHPhotosErrorAccessUserDenied"),
                 ("ERR_ACCESS_RESTRICTED", "PHPhotosErrorAccessRestricted"),
                 ("ERR_NOT_ENOUGH_SPACE", "PHPhotosErrorNotEnoughSpace"),
                 ("ERR_MISSING_RESOURCE", "PHPhotosErrorMissingResource"),
                 ("ERR_IDENTIFIER_NOT_FOUND", "PHPhotosErrorIdentifierNotFound")]
        for ours, theirs in cases:
            with self.subTest(ours):
                self.assertEqual(getattr(cloud_mac, ours), getattr(RealPhotos, theirs))
        self.assertEqual(RealPhotos.PHAssetResourceTypePairedVideo, 9)
        self.assertNotIn(RealPhotos.PHAssetResourceTypePairedVideo, cloud_mac.RESOURCE_PREFERENCE)

    def test_selectors_and_callbacks(self):
        library = RealPhotos.PHPhotoLibrary
        request = library.requestAuthorizationForAccessLevel_handler_.__metadata__()["arguments"][3]["callable"]
        self.assertEqual([a["type"] for a in request["arguments"][1:]], [b"q"])  # handler(status: NSInteger)
        write = RealPhotos.PHAssetResourceManager.writeDataForAssetResource_toFile_options_completionHandler_
        done = write.__metadata__()["arguments"][-1]["callable"]
        self.assertEqual([a["type"] for a in done["arguments"][1:]], [b"@"])  # completion(error: NSError?)
        progress = RealPhotos.PHAssetResourceRequestOptions.setProgressHandler_.__metadata__()["arguments"][2]
        self.assertEqual([a["type"] for a in progress["callable"]["arguments"][1:]], [b"d"])  # progress(double)
        for cls, selectors in [
            (library, ["authorizationStatusForAccessLevel_", "requestAuthorization_", "authorizationStatus"]),
            (RealPhotos.PHAsset, ["fetchAssetsWithOptions_", "fetchAssetsInAssetCollection_options_"]),
            (RealPhotos.PHAssetCollection, ["fetchAssetCollectionsWithType_subtype_options_",
                                            "fetchAssetCollectionsWithLocalIdentifiers_options_"]),
            (RealPhotos.PHAssetResource, ["assetResourcesForAsset_"]),
        ]:
            for sel in selectors:
                with self.subTest(sel):
                    self.assertTrue(hasattr(cls, sel))
        opts = RealPhotos.PHFetchOptions.alloc().init()
        for sel in ("setPredicate_", "setSortDescriptors_", "setIncludeAssetSourceTypes_"):
            self.assertTrue(hasattr(opts, sel), sel)


if __name__ == "__main__":
    unittest.main()
