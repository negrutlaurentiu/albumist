#!/usr/bin/env bash
# Checks the phone app (mobile/): its data and goldens still match the desktop's Python core, every script parses,
# the unit and parity tests pass, and the app shell (manifest, index.html, service worker) is publishable.
# Python 3.12 + Node 22 or newer, no npm packages. release_local.sh runs it on the tag; run it before committing a
# change to mobile/, tools/gen_*.py or app/albumist/*.py.
#
#   bash packaging/check_mobile.sh               # this checkout
#   bash packaging/check_mobile.sh <checkout>    # another one (release_local.sh passes the tag's worktree)
#   PYTHON=/path/to/python bash packaging/check_mobile.sh
#
# The Python (default: .venv/bin/python of this repository) must be 3.12, the desktop's: its Unicode tables are baked
# into pyrt.js and the goldens. It needs app/requirements.txt (the generators import render.py and video.py).
#
# It regenerates mobile/tests/golden and mobile/tests/fixtures/exif in the checkout, then fails when the goldens differ
# from the committed ones; the fixtures only warn, because their JPEG/HEIC bytes can change with the Pillow or libheif
# version. Every check runs even when an earlier one failed, so one run reports every problem.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECKOUT="${1:-$HERE}"
PY="${PYTHON:-$HERE/.venv/bin/python}"

die() { echo "check_mobile: $*" >&2; exit 2; }

[ -d "$CHECKOUT/mobile/app" ] || die "$CHECKOUT has no mobile/app/"
cd "$CHECKOUT" || exit 2
command -v "$PY" >/dev/null 2>&1 || die "no Python at $PY (set PYTHON)"
"$PY" -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)' \
  || die "$PY is Python $("$PY" -c 'import platform; print(platform.python_version())'), not 3.12"
"$PY" -c 'import PIL, pillow_heif' 2>/dev/null || die "$PY lacks Pillow or pillow-heif: pip install -r app/requirements.txt"
command -v node >/dev/null 2>&1 || die "node not found (Node 22 or newer)"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
  || die "Node $(node --version) is older than 22"
echo "Python $("$PY" -c 'import platform; print(platform.python_version())'), Node $(node --version), in $PWD"

FAILED=""

# check <name> <command...>: runs it, records a failure, and returns its status.
check() {
  local name="$1"
  shift
  echo "==> $name"
  if "$@"; then
    return 0
  fi
  echo "FAILED: $name" >&2
  FAILED="$FAILED
  - $name"
  return 1
}

# Written from scratch so a suite the generator no longer writes shows up as deleted in the drift check.
regenerate_goldens() {
  rm -rf mobile/tests/golden && "$PY" tools/gen_parity_cases.py
}

# `node --check file.js` exits 0 on a syntax error in an ES module .js (Node's module detection), so a .js file is
# parsed as a module from stdin, and as a classic script (sw.js) only when it has no import/export line.
scripts_parse() {
  local log status=0 count=0 ok f
  log="$(mktemp)"
  while IFS= read -r -d '' f; do
    count=$((count + 1))
    case "$f" in
      *.mjs) ok=0; node --check "$f" 2>"$log" || ok=1 ;;
      *)
        ok=0
        if ! node --input-type=module --check <"$f" 2>"$log"; then
          if grep -Eq '^[[:space:]]*(import|export)[[:space:]{*"'\'']' "$f" || ! node --check "$f" 2>>"$log"; then
            ok=1
          fi
        fi ;;
    esac
    if [ "$ok" -ne 0 ]; then
      echo "error: $f: syntax error"
      cat "$log"
      status=1
    fi
  done < <(find mobile/app mobile/tests -type f \( -name '*.js' -o -name '*.mjs' \) -print0 | LC_ALL=C sort -z)
  rm -f "$log"
  echo "$count scripts parsed"
  return "$status"
}

app_shell() {
  "$PY" - <<'PY'
import json
import re
import struct
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

APP = Path("mobile/app")
BASE = "https://negrutlaurentiu.github.io/albumist/app/"  # where publish_site.sh publishes mobile/app/
MANIFEST_URL = BASE + "manifest.webmanifest"
errors = []


def error(where, msg):
    errors.append(f"error: {where}: {msg}")


def unique_keys(pairs):
    seen = set()
    for key, _ in pairs:
        if key in seen:
            raise ValueError(f"duplicate key {key!r}")
        seen.add(key)
    return dict(pairs)


def app_file(ref, base, where, what):
    """The file in mobile/app/ that `ref` (resolved against `base`) names, or None after an error."""
    url = urljoin(base, ref)
    parts = urlsplit(url)
    if not url.startswith(BASE):
        error(where, f"{what} {ref!r} points outside the app ({url})")
        return None
    rel = unquote(parts.path[len(urlsplit(BASE).path):]) or "index.html"
    path = APP / rel
    if not path.is_file():
        error(where, f"{what} {ref!r}: mobile/app/{rel} does not exist")
        return None
    return path


def png_size(path):
    head = path.read_bytes()[:24]
    if head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        return None
    return struct.unpack(">II", head[16:24])


# ---- manifest.webmanifest
mf = APP / "manifest.webmanifest"
try:
    m = json.loads(mf.read_text(encoding="utf-8"), object_pairs_hook=unique_keys)
    if not isinstance(m, dict):
        raise ValueError("not a JSON object")
except (OSError, ValueError) as exc:
    error(mf, f"cannot read the manifest: {exc}")
    m = {}
if m:
    for key in ("name", "short_name", "start_url", "scope", "display"):
        if not isinstance(m.get(key), str) or not m[key].strip():
            error(mf, f'"{key}" must be a non-empty string')
    if m.get("display") not in ("standalone", "fullscreen", "minimal-ui"):
        error(mf, f'"display" {m.get("display")!r} does not install as an app')
    if "id" in m and not isinstance(m["id"], str):
        error(mf, '"id" must be a string')
    scope = urljoin(MANIFEST_URL, str(m.get("scope") or "./"))
    start = urlsplit(urljoin(MANIFEST_URL, str(m.get("start_url") or "")))._replace(query="", fragment="")
    if not scope.startswith(BASE):
        error(mf, f'"scope" resolves to {scope}, outside {BASE}')
    if not start.geturl().startswith(scope):
        error(mf, f'"start_url" resolves to {start.geturl()}, outside the scope {scope}')

    icons = m.get("icons")
    if not isinstance(icons, list) or not icons:
        error(mf, '"icons" must be a non-empty list')
        icons = []
    any_sizes, maskable = set(), False
    for i, icon in enumerate(icons):
        if not isinstance(icon, dict) or not isinstance(icon.get("src"), str):
            error(mf, f"icons[{i}] needs a src")
            continue
        declared = set(str(icon.get("sizes", "")).split())
        purposes = set(str(icon.get("purpose", "any")).split())
        path = app_file(icon["src"], MANIFEST_URL, mf, f"icons[{i}]")
        if path and path.suffix.lower() == ".png":
            size = png_size(path)
            if size is None:
                error(mf, f"icons[{i}] {icon['src']} is not a PNG")
            elif f"{size[0]}x{size[1]}" not in declared:
                error(mf, f"icons[{i}] {icon['src']} is {size[0]}x{size[1]}, declared {icon.get('sizes')!r}")
        if "any" in purposes:
            any_sizes |= declared
        maskable = maskable or "maskable" in purposes
    for need in ("192x192", "512x512"):
        if need not in any_sizes:
            error(mf, f"no {need} icon with purpose any (needed to install)")
    if not maskable:
        error(mf, "no maskable icon")

    st = m.get("share_target")
    if st is not None:
        if not isinstance(st, dict):
            error(mf, '"share_target" must be an object')
        else:
            action = urljoin(MANIFEST_URL, str(st.get("action") or ""))
            if not action.startswith(scope):
                error(mf, f'share_target "action" resolves to {action}, outside the scope {scope}')
            if str(st.get("method", "GET")).upper() != "POST":
                error(mf, 'share_target "method" must be POST to receive files')
            if st.get("enctype") != "multipart/form-data":
                error(mf, 'share_target "enctype" must be multipart/form-data to receive files')
            files = (st.get("params") or {}).get("files") if isinstance(st.get("params"), dict) else None
            if not isinstance(files, list) or not files or not all(
                    isinstance(f, dict) and f.get("name") and f.get("accept") for f in files):
                error(mf, 'share_target "params.files" must list {name, accept} entries')


# ---- index.html: the manifest link, every local file it loads, no inline or remote script
class Refs(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.refs, self.manifests, self.inline = [], [], []
        self._inline_at = None

    def handle_starttag(self, tag, attrs):
        a = {k: (v or "") for k, v in attrs}
        if tag == "script":
            if a.get("src"):
                self.refs.append(("script src", a["src"]))
            elif a.get("type", "").lower() not in ("application/json", "application/ld+json"):
                self._inline_at = self.getpos()[0]
        elif tag == "link" and a.get("href"):
            if "manifest" in a.get("rel", "").lower().split():
                self.manifests.append(a["href"])
            self.refs.append(("link href", a["href"]))
        elif tag in ("img", "source", "iframe", "embed") and a.get("src"):
            self.refs.append((f"{tag} src", a["src"]))

    def handle_data(self, data):
        if self._inline_at is not None and data.strip():
            self.inline.append(self._inline_at)
            self._inline_at = None

    def handle_endtag(self, tag):
        if tag == "script":
            self._inline_at = None


index = APP / "index.html"
try:
    parser = Refs()
    parser.feed(index.read_text(encoding="utf-8"))
except OSError as exc:
    error(index, f"cannot read: {exc}")
    parser = Refs()
for line in parser.inline:
    error(index, f"inline script at line {line}: the CSP allows only script files")
for what, ref in parser.refs:
    if not ref.startswith("data:"):
        app_file(ref, BASE + "index.html", index, what)
if not any(urljoin(BASE + "index.html", h) == MANIFEST_URL for h in parser.manifests):
    error(index, 'no <link rel="manifest" href="manifest.webmanifest">')

# ---- sw.js carries the build id placeholder publish_site.sh stamps (a new id makes installed apps update)
sw = APP / "sw.js"
if not sw.is_file():
    error(sw, "mobile/app/sw.js does not exist")
elif "__BUILD__" not in sw.read_text(encoding="utf-8"):
    error(sw, "sw.js has no __BUILD__ placeholder for publish_site.sh to stamp")

# ---- no code or request from another origin at run time
remote = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(?\s*|\bimportScripts\s*\(\s*|\bfetch\s*\(\s*"""
                    r"""|\bnew\s+(?:Shared)?Worker\s*\(\s*)['"`](?:https?:)?//""")
for path in sorted(APP.rglob("*")):
    if path.suffix in (".js", ".mjs"):
        for no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if remote.search(line):
                error(path, f"line {no} loads code or data from another origin")

print("\n".join(errors) or "app shell OK")
sys.exit(1 if errors else 0)
PY
}

# A directory argument is not expanded by node --test, so the files are listed. e2e/ (Chrome) is not run here.
unit_and_parity_tests() {
  local files=() f
  while IFS= read -r -d '' f; do
    files+=("$f")
  done < <(find mobile/tests -name '*.test.mjs' -not -path 'mobile/tests/e2e/*' -print0 | LC_ALL=C sort -z)
  [ "${#files[@]}" -gt 0 ] || { echo "error: no mobile/tests/*.test.mjs found"; return 1; }
  node --test "${files[@]}" mobile/tests/parity/run.mjs
}

goldens_current() {
  local changes
  changes="$(git status --porcelain --untracked-files=all -- mobile/tests/golden)"
  if [ -n "$changes" ]; then
    echo "error: mobile/tests/golden is stale: run python tools/gen_parity_cases.py and commit the result"
    echo "$changes"
    git --no-pager diff --stat -- mobile/tests/golden
    return 1
  fi
  echo "goldens current"
}

# Warning only: the files are JPEG/HEIC encodes, whose bytes can change with the Pillow or libheif version. The tests
# above already ran against the regenerated files.
fixtures_current() {
  local changes
  changes="$(git status --porcelain --untracked-files=all -- mobile/tests/fixtures/exif)"
  if [ -n "$changes" ]; then
    echo "warning: mobile/tests/fixtures/exif differs from a fresh tools/gen_exif_fixtures.py" \
      "(Pillow $("$PY" -c 'import PIL; print(PIL.__version__)'))"
    echo "$changes"
  else
    echo "fixtures current"
  fi
}

goldens_ok=0
fixtures_ok=0
check "formats.json and pyrt.js match the desktop code" "$PY" tools/gen_mobile_data.py --check
check "regenerate the parity goldens" regenerate_goldens && goldens_ok=1
check "regenerate the EXIF fixtures" "$PY" tools/gen_exif_fixtures.py && fixtures_ok=1
check "every script parses" scripts_parse
check "app shell (manifest, index.html, service worker, no remote code)" app_shell
if [ "$goldens_ok" -eq 1 ] && [ "$fixtures_ok" -eq 1 ]; then
  check "unit and parity tests" unit_and_parity_tests
else
  echo "==> unit and parity tests: skipped (the goldens or fixtures could not be regenerated)"
  FAILED="$FAILED
  - unit and parity tests (skipped)"
fi
if [ "$goldens_ok" -eq 1 ]; then
  check "the committed goldens are current" goldens_current
fi
if [ "$fixtures_ok" -eq 1 ]; then
  echo "==> the committed EXIF fixtures are current"
  fixtures_current
fi

if [ -n "$FAILED" ]; then
  echo "check_mobile: FAILED:$FAILED" >&2
  exit 1
fi
echo "check_mobile: all checks passed"
