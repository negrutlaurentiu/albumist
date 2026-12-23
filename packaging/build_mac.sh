#!/usr/bin/env bash
# Builds dist/Albumist.app and dist/Albumist-<version>-mac.dmg (ad-hoc signed, not notarized), and copies the
# dmg into site/downloads/ for the local site.
#
#   bash packaging/build_mac.sh            # uses ./.venv-dist/bin/python when it exists, else ./.venv/bin/python
#   PYTHON=python3 bash packaging/build_mac.sh
#   MAX_MACOS=15.0 bash packaging/build_mac.sh   # accept a higher minimum macOS than the default 14.0
#
# The Python used needs the packages from app/requirements.txt plus pyinstaller.
#
# Build the app you give to others from .venv-dist, a venv on a portable CPython: Homebrew's Python bundles
# OpenSSL / libmpdec builds made for the build Mac's own macOS, so an app built on it only opens on that macOS or
# later. PyAV's wheels need macOS 14, which is the floor anyway. Set it up once:
#
#   uv python install 3.12.13
#   uv venv --python 3.12.13 .venv-dist
#   uv pip install --python .venv-dist/bin/python -r app/requirements.txt pyinstaller
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -n "${PYTHON:-}" ]; then
  PY="$PYTHON"
elif [ -x "$ROOT/.venv-dist/bin/python" ]; then
  PY="$ROOT/.venv-dist/bin/python"
else
  PY="$ROOT/.venv/bin/python"
  echo "Note: no .venv-dist; building with .venv, so the app may only open on this Mac's macOS or later." >&2
fi
MAX_MACOS="${MAX_MACOS:-14.0}"
cd "$ROOT"
echo "Python: $PY ($("$PY" -c 'import sys; print(sys.version.split()[0])'))"

VERSION="$("$PY" - <<'EOF'
import re
with open("app/albumist/__init__.py", encoding="utf-8") as fh:
    print(re.search(r"__version__\s*=\s*['\"]([^'\"]+)['\"]", fh.read()).group(1))
EOF
)"
echo "Albumist $VERSION"

[ -f packaging/icon/albumist.icns ] || "$PY" packaging/make_icons.py

"$PY" -m PyInstaller --noconfirm --clean --distpath dist --workpath build/pyinstaller packaging/albumist.spec

APP="dist/Albumist.app"
codesign --force --deep -s - "$APP"
codesign --verify --deep --strict "$APP"

# The slideshow's MP4 export (PyAV) needs FFmpeg's libraries inside the bundle.
compgen -G "$APP/Contents/Frameworks/av/.dylibs/libavcodec.*.dylib" > /dev/null \
  || { echo "PyAV's FFmpeg libraries are missing from $APP" >&2; exit 1; }

# The oldest macOS the app opens on (albumist.spec reads it from the bundled libraries). A wheel or a Python
# built for a newer macOS raises it; refuse that instead of shipping an app most Macs cannot open.
MIN_MACOS="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$APP/Contents/Info.plist")"
if ! "$PY" -c 'import sys; v = lambda s: tuple(int(x) for x in s.split("."));
sys.exit(0 if v(sys.argv[1]) <= v(sys.argv[2]) else 1)' "$MIN_MACOS" "$MAX_MACOS"; then
  echo "$APP needs macOS $MIN_MACOS, above the allowed $MAX_MACOS. The libraries that raise it:" >&2
  "$PY" - "$APP" "$MAX_MACOS" >&2 <<'EOF'
import os, sys
from PyInstaller.utils.osx import macosx_version_min
app, cap = sys.argv[1], tuple(int(x) for x in sys.argv[2].split("."))
for d, _, files in os.walk(os.path.join(app, "Contents")):
    for f in files:
        p = os.path.join(d, f)
        try:
            v = tuple(macosx_version_min(p)[:2])
        except Exception:
            continue
        if v > cap:
            print(f"  {os.path.relpath(p, app)}: macOS {v[0]}.{v[1]}")
EOF
  exit 1
fi
echo "Minimum macOS: $MIN_MACOS"

# Disk image: the app next to an Applications shortcut, so installing is one drag.
STAGE="build/dmg"
DMG="dist/Albumist-$VERSION-mac.dmg"
rm -rf "$STAGE"
mkdir -p "$STAGE"
ditto "$APP" "$STAGE/Albumist.app"
ln -s /Applications "$STAGE/Applications"
hdiutil create -volname Albumist -srcfolder "$STAGE" -ov -format UDZO "$DMG"
rm -rf "$STAGE"

# The local site (site/serve.sh serves site/ only) links its download buttons to site/downloads/.
mkdir -p site/downloads
cp -f "$DMG" site/downloads/

echo "Built $APP (macOS $MIN_MACOS or later) and $DMG (copied to site/downloads/)"
