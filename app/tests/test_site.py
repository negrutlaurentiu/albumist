"""The presentation site (site/): device detection, translations, links, CSP, the privacy policy and the QR code.

site.js runs in node (those tests are skipped when node is missing); the pages are checked as text. No browser and
no network.
"""
import json
import re
import shutil
import subprocess
import sys
import unittest
from html.parser import HTMLParser
from pathlib import Path

SITE = Path(__file__).resolve().parents[2] / "site"
SITE_JS = SITE / "site.js"
PAGES = ("index.html", "telefon.html", "cloud.html", "privacy.html")
NODE = shutil.which("node")

# Loads site.js in a sandbox with a stub DOM, runs detectDevice on each navigator read from stdin and reports the
# string keys and the app/APK addresses. Nothing in site.js runs beyond its top level (DOMContentLoaded never fires).
HARNESS = r"""
const fs = require('fs');
const vm = require('vm');
const noop = () => {};
const root = { classList: { add: noop, remove: noop, toggle: noop }, dataset: {} };
const ctx = vm.createContext({
  console, URLSearchParams, Intl,
  window: { location: { search: '' }, localStorage: { getItem: () => null, setItem: noop } },
  document: { documentElement: root, addEventListener: noop },
  navigator: {},
  location: { protocol: 'https:', hostname: 'example.org', search: '' },
});
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
const navs = JSON.parse(fs.readFileSync(0, 'utf8'));
const get = (expr) => vm.runInContext(expr, ctx);
process.stdout.write(JSON.stringify({
  devices: navs.map((nav) => get('detectDevice')(nav)),
  keys: get('Object.fromEntries(Object.entries(STRINGS).map(([lang, table]) => [lang, Object.keys(table)]))'),
  phone: get('PHONE_APP'),
  apk: get('RELEASE.apk'),
  apkReady: get('RELEASE.apkReady'),
  release: get('({ version: RELEASE.version, versions: RELEASE.versions, published: RELEASE.published })'),
  ro: get('STRINGS.ro'),
}));
"""

UA_ANDROID = "Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
UA_ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 13; SM-X200) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
UA_LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
UA_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
UA_IPHONE_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1"
UA_IPAD_OLD = "Mozilla/5.0 (iPad; CPU OS 12_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1 Mobile/15E148 Safari/604.1"
UA_MAC_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15"
UA_MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
UA_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
UA_WIN_FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0"
UA_CROS = "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

DEVICE_CASES = [
    ("android phone", {"userAgent": UA_ANDROID, "platform": "Linux armv8l", "userAgentData": {"platform": "Android"}, "maxTouchPoints": 5}, "android"),
    ("android tablet, no 'Mobile'", {"userAgent": UA_ANDROID_TABLET, "platform": "Linux aarch64", "maxTouchPoints": 10}, "android"),
    ("android with 'Desktop site' on", {"userAgent": UA_LINUX, "platform": "Linux armv8l", "userAgentData": {"platform": "Android"}, "maxTouchPoints": 5}, "android"),
    ("iphone safari", {"userAgent": UA_IPHONE, "platform": "iPhone", "maxTouchPoints": 5}, "iphone"),
    ("iphone chrome", {"userAgent": UA_IPHONE_CHROME, "platform": "iPhone", "maxTouchPoints": 5}, "iphone"),
    ("ipad, old user agent", {"userAgent": UA_IPAD_OLD, "platform": "iPad", "maxTouchPoints": 5}, "ipad"),
    ("ipadOS presenting as a Mac", {"userAgent": UA_MAC_SAFARI, "platform": "MacIntel", "maxTouchPoints": 5}, "ipad"),
    ("mac safari", {"userAgent": UA_MAC_SAFARI, "platform": "MacIntel", "maxTouchPoints": 0}, "mac"),
    ("mac chrome", {"userAgent": UA_MAC_CHROME, "platform": "MacIntel", "userAgentData": {"platform": "macOS"}, "maxTouchPoints": 0}, "mac"),
    ("windows chrome", {"userAgent": UA_WIN, "platform": "Win32", "userAgentData": {"platform": "Windows"}, "maxTouchPoints": 0}, "win"),
    ("windows touch laptop", {"userAgent": UA_WIN_FIREFOX, "platform": "Win32", "maxTouchPoints": 10}, "win"),
    ("linux", {"userAgent": UA_LINUX, "platform": "Linux x86_64", "maxTouchPoints": 0}, "desktop"),
    ("chromeos", {"userAgent": UA_CROS, "platform": "Linux x86_64", "userAgentData": {"platform": "Chrome OS"}}, "desktop"),
    ("nothing known", {}, "desktop"),
]

# Keys site.js points elements at while it runs (device-specific buttons, the APK note); the pages do not name them.
DYNAMIC_KEYS = ("hero.dlAndroid", "hero.dlMac", "hero.dlWin", "hero.openIphone", "hero.openIpad", "hero.openApp",
                "hero.fineAndroid", "hero.fineMac", "hero.fineWin", "hero.phoneFine", "hero.guideAndroid",
                "hero.guideIos", "hero.othersAndroid", "hero.othersIos", "hero.othersMac", "hero.othersWin",
                "platforms.soon", "apk.missing", "apk.missingLink", "hero.missing")


class Page(HTMLParser):
    """Tags (with attributes, in document order), ids, scripts and data-i18n texts of one page."""

    def __init__(self, text: str):
        super().__init__(convert_charrefs=True)
        self.tags: list[tuple[str, dict]] = []
        self.ids: set[str] = set()
        self.scripts: list[tuple[dict, str]] = []
        self._script = None
        self.texts: list[tuple[str, str]] = []  # (string key, the text the page holds for it)
        self._keyed = None
        self.feed(text)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        self.tags.append((tag, a))
        if "id" in a:
            self.ids.add(a["id"])
        if tag == "script":
            self._script = [a, ""]
        if a.get("data-i18n"):
            self._keyed = [tag, a["data-i18n"], ""]
        for pair in filter(None, (a.get("data-i18n-attr") or "").split(";")):
            attr, key = pair.split(":", 1)
            self.texts.append((key.strip(), a.get(attr.strip()) or ""))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_data(self, data):
        if self._script is not None:
            self._script[1] += data
        if self._keyed is not None:
            self._keyed[2] += data

    def handle_endtag(self, tag):
        if tag == "script" and self._script is not None:
            self.scripts.append((self._script[0], self._script[1]))
            self._script = None
        if self._keyed is not None and tag == self._keyed[0]:
            self.texts.append((self._keyed[1], self._keyed[2]))
            self._keyed = None


def load(name: str) -> Page:
    return Page((SITE / name).read_text(encoding="utf-8"))


@unittest.skipUnless(SITE_JS.exists(), "site/ is not part of this checkout")
class SitePagesTest(unittest.TestCase):
    def test_pages_keep_the_csp(self):
        """Every page declares default-src 'self' and holds nothing the policy would block: no inline script or
        style, no event-handler attributes, no third-party script or stylesheet."""
        for name in PAGES:
            with self.subTest(page=name):
                page = load(name)
                csp = [a.get("content", "") for t, a in page.tags
                       if t == "meta" and a.get("http-equiv", "").lower() == "content-security-policy"]
                self.assertEqual(len(csp), 1)
                self.assertIn("default-src 'self'", csp[0])
                self.assertEqual([(a.get("src"), body.strip()) for a, body in page.scripts], [("site.js", "")])
                for tag, attrs in page.tags:
                    self.assertNotIn("style", attrs, tag)
                    self.assertFalse([k for k in attrs if k.startswith("on")], tag)
                    for key in ("href", "src"):
                        value = attrs.get(key) or ""
                        self.assertFalse(value.lower().startswith("javascript:"), value)
                    if tag == "link" and attrs.get("rel") == "stylesheet":
                        self.assertEqual(attrs.get("href"), "styles.css")

    def test_local_links_resolve(self):
        """Links between the pages point at files that exist and at ids those files have. app/ is the phone app,
        published next to the site by the Pages workflow, and downloads/ holds the local builds (gitignored)."""
        pages = {name: load(name) for name in PAGES}
        for name, page in pages.items():
            for tag, attrs in page.tags:
                for key in ("href", "src", "srcset"):
                    value = attrs.get(key)
                    if not value or re.match(r"^[a-z]+:", value):
                        continue
                    target = value.split()[0] if key == "srcset" else value
                    with self.subTest(page=name, link=target):
                        path, _, frag = target.partition("#")
                        if path in ("app/",) or path.startswith("downloads/"):
                            continue
                        if path in ("", "./"):
                            path = name if path == "" else "index.html"
                        self.assertTrue((SITE / path).is_file(), path)
                        if frag:
                            self.assertIn(frag, pages[path].ids if path in pages else set())

    def test_translated_blocks_come_in_pairs(self):
        """Text written in the page once per language comes as a Romanian element followed by its English twin."""
        for name in PAGES:
            with self.subTest(page=name):
                blocks = [(t, a.get("lang")) for t, a in load(name).tags if "data-tr" in a]
                self.assertEqual(len(blocks) % 2, 0)
                for i in range(0, len(blocks), 2):
                    self.assertEqual((blocks[i], blocks[i + 1]),
                                     ((blocks[i][0], "ro"), (blocks[i][0], "en")), f"block {i // 2}")

    def test_privacy_policy_has_the_google_statements(self):
        """Google's OAuth review looks for the Limited Use sentence, the scope and how to revoke access, in a
        policy readable without JavaScript (both languages are in the HTML)."""
        text = (SITE / "privacy.html").read_text(encoding="utf-8")
        ro, en = text.split('data-tr lang="en"', 1)
        self.assertIn("including the Limited Use requirements", en)
        self.assertIn("Limited Use", ro)
        for part in (ro, en):
            self.assertIn("https://developers.google.com/terms/api-services-user-data-policy", part)
            self.assertIn("photospicker.mediaitems.readonly", part)
            self.assertIn("https://myaccount.google.com/permissions", part)
        self.assertIn("privacy.html", (SITE / "index.html").read_text(encoding="utf-8"))  # linked from the homepage


@unittest.skipUnless(SITE_JS.exists(), "site/ is not part of this checkout")
@unittest.skipUnless(NODE, "node is not installed")
class SiteScriptTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        run = subprocess.run([NODE, "-e", HARNESS, str(SITE_JS)], input=json.dumps([c[1] for c in DEVICE_CASES]),
                             capture_output=True, text=True, encoding="utf-8", timeout=60, check=False)
        if run.returncode != 0:
            raise AssertionError("site.js did not load in node:\n" + run.stderr)
        cls.out = json.loads(run.stdout)

    def test_detect_device(self):
        for (label, _, expected), got in zip(DEVICE_CASES, self.out["devices"]):
            with self.subTest(label):
                self.assertEqual(got, expected)

    def test_both_languages_have_the_same_strings(self):
        self.assertEqual(sorted(self.out["keys"]["ro"]), sorted(self.out["keys"]["en"]))

    def test_every_key_the_pages_use_has_a_string(self):
        known = set(self.out["keys"]["ro"])
        used = set(DYNAMIC_KEYS)
        for name in PAGES:
            for tag, attrs in load(name).tags:
                if attrs.get("data-i18n"):
                    used.add(attrs["data-i18n"])
                for pair in (attrs.get("data-i18n-attr") or "").split(";"):
                    if ":" in pair:
                        used.add(pair.split(":", 1)[1].strip())
                if tag == "html" and attrs.get("data-page"):
                    used.update({"meta.title." + attrs["data-page"], "meta.description." + attrs["data-page"]})
        # t('key') and t('key', {...}); a key built from a prefix (t('fmt.' + id)) is checked by the format tests
        used.update(re.findall(r"\bt\('([\w.-]+)'\s*[,)]", SITE_JS.read_text(encoding="utf-8")))
        self.assertEqual(sorted(used - known), [])

    def test_the_pages_hold_the_romanian_strings(self):
        """The pages are whole without JavaScript, and Romanian visitors never see the text change under them: every
        text the script would write is already there, letter for letter (versions included)."""
        versions = self.out["release"]["versions"]
        for name in PAGES:
            page = load(name)
            self.assertTrue(page.texts)
            for key, text in page.texts:
                with self.subTest(page=name, key=key):
                    want = re.sub(r"\{(\w+)\}", lambda m: versions.get(m[1], m[0]), self.out["ro"][key])
                    self.assertEqual(text, want)

    def test_phone_app_and_apk_addresses(self):
        phone = self.out["phone"]
        self.assertEqual(phone["url"], "https://negrutlaurentiu.github.io/albumist/" + phone["path"])
        version = self.out["release"]["version"]
        self.assertEqual(self.out["apk"], "https://github.com/negrutlaurentiu/albumist/releases/download/"
                                          f"v{version}/Albumist-android.apk")
        self.assertIsInstance(self.out["apkReady"], bool)

    def test_release_is_the_app_version_and_the_page_fallbacks_agree(self):
        """site.js rewrites the download links at load; without JavaScript the pages' own hrefs are what a visitor
        gets, so they must name the same release, and that release is the desktop app's version."""
        release = self.out["release"]
        init = (SITE.parent / "app" / "albumist" / "__init__.py").read_text(encoding="utf-8")
        self.assertIn(f'__version__ = "{release["version"]}"', init)
        published = {*release["published"].values(), self.out["apk"]}
        for name in PAGES:
            for tag, attrs in load(name).tags:
                href = attrs.get("href") or ""
                if tag == "a" and "/releases/" in href:
                    with self.subTest(page=name, href=href):
                        self.assertIn(href, published)

    def test_qr_code_carries_the_phone_app_address(self):
        svg = (SITE / "assets" / "qr-app.svg").read_text(encoding="utf-8")
        url = self.out["phone"]["url"]
        self.assertIn(f"<title id=\"qr-title\">QR: {url}</title>", svg)
        decoded = decode_qr_svg(svg)
        if decoded is None:
            self.skipTest("no QR decoder here (macOS CoreImage only); the title was checked")
        self.assertEqual(decoded, url)


def decode_qr_svg(svg: str):
    """Rasterises the generated SVG (one path of 'M x y h w v1 h-w z' runs) and decodes it with CoreImage.
    None when that is not available (not macOS, or no PyObjC Quartz)."""
    if sys.platform != "darwin":
        return None
    try:
        import Quartz
        from Foundation import NSData
        from PIL import Image
    except ImportError:
        return None
    import io
    size = int(re.search(r'viewBox="0 0 (\d+) \d+"', svg).group(1))
    scale = 8
    img = Image.new("L", (size * scale, size * scale), 255)
    for x, y, w in re.findall(r"M(\d+) (\d+)h(\d+)v1h-\d+z", svg):
        x, y, w = int(x), int(y), int(w)
        img.paste(0, (x * scale, y * scale, (x + w) * scale, (y + 1) * scale))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    data = NSData.dataWithBytes_length_(buf.getvalue(), len(buf.getvalue()))
    detector = Quartz.CIDetector.detectorOfType_context_options_(
        Quartz.CIDetectorTypeQRCode, None, {Quartz.CIDetectorAccuracy: Quartz.CIDetectorAccuracyHigh})
    features = detector.featuresInImage_(Quartz.CIImage.imageWithData_(data))
    return features[0].messageString() if features else ""


if __name__ == "__main__":
    unittest.main()
