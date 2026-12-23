#!/usr/bin/env bash
# Builds, checks and (with --publish) publishes an Albumist release on this Mac. There is no CI: every build and the
# site publish run here.
#
#   bash packaging/release_local.sh <version> [--windows-exe <path>] [--publish]
#
#   <version>        MAJOR.MINOR.PATCH. The tag v<version> must exist, and its app/albumist/__init__.py must say
#                    __version__ = "<version>".
#   --windows-exe    the installer built on a Windows PC with packaging/build_windows.ps1; attached to the release as
#                    Albumist-<version>-setup.exe
#   --publish        after every check passed: create the GitHub release of the tag (or reuse it), upload the files
#                    (replacing ones of the same name), set its notes, then publish dist/site to the gh-pages branch
#
# Without --publish it stops after the build and prints what it would publish.
#
# Everything is built from the tag itself, checked out in a temporary worktree (build/release/v<version>), so the files
# match the tag even after HEAD has moved on (a later commit that only changes the release tooling, say).
#
#   1. preflight: tag, version, clean tree (required with --publish), toolchain, signing key, gh login, tag on origin
#   2. Python tests (app/, with .venv)
#   3. phone app checks (packaging/check_mobile.sh: data, goldens, fixtures, parse, app shell, node tests)
#   4. macOS dmg (the tag's packaging/build_mac.sh, with .venv-dist)
#   5. signed release APK (packaging/build_android.sh: unit tests, signature, certificate, version)
#   6. site (packaging/publish_site.sh: site/ + mobile/app/ at app/, __BUILD__ stamped, .nojekyll)
#   7. dist/release-notes.md (the desktop and Android paragraphs, between markers)
#   8. --publish: GitHub release, then gh-pages
#
# Output: dist/Albumist-<version>-mac.dmg, dist/Albumist-android.apk, dist/site/, dist/release-notes.md (and
# dist/Albumist-<version>-setup.exe when given). Logs: build/release/logs/. Rerunning is safe: the files are rebuilt,
# release assets replaced, the notes' paragraphs replaced between their markers, and an unchanged site not pushed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

die() { echo "release_local: $*" >&2; exit 1; }
note() { echo "  $*"; }
mb() { awk -v b="$(stat -f %z "$1")" 'BEGIN { printf "%.1f MB", b / 1048576 }'; }
sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }

VERSION=""
WIN_EXE=""
PUBLISH=0
while [ $# -gt 0 ]; do
  case "$1" in
    --windows-exe) [ $# -ge 2 ] || die "--windows-exe needs a path"; WIN_EXE="$2"; shift 2 ;;
    --publish) PUBLISH=1; shift ;;
    -h|--help) sed -n '2,33p' "$0"; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [ -z "$VERSION" ] || die "one version only"; VERSION="${1#v}"; shift ;;
  esac
done
[ -n "$VERSION" ] || die "usage: packaging/release_local.sh <version> [--windows-exe <path>] [--publish]"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version '$VERSION' is not MAJOR.MINOR.PATCH"
TAG="v$VERSION"

PY_DEV="$ROOT/.venv/bin/python"
PY_DIST="$ROOT/.venv-dist/bin/python"
KEY_DIR="${ALBUMIST_KEY_DIR:-$HOME/Documents/Albumist-Android-Key}"
AS_JDK="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
REL="$ROOT/build/release"
WT="$REL/$TAG"
LOGS="$REL/logs"
DIST="$ROOT/dist"
DMG="$DIST/Albumist-$VERSION-mac.dmg"
APK="$DIST/Albumist-android.apk"
SITE="$DIST/site"
NOTES="$DIST/release-notes.md"
WIN_DEST="$DIST/Albumist-$VERSION-setup.exe"

# ============================================================================ 1. preflight
echo "==> Preflight"
git rev-parse -q --verify "refs/tags/$TAG" >/dev/null \
  || die "tag $TAG does not exist (create it on the release commit: git tag -a $TAG -m 'Albumist $VERSION')"
TAG_SHA="$(git rev-parse "$TAG^{commit}")"
SHORT="$(git rev-parse --short "$TAG_SHA")"
TAG_VERSION="$(git show "$TAG_SHA:app/albumist/__init__.py" \
  | sed -n "s/^__version__ *= *['\"]\([^'\"]*\)['\"].*/\1/p")"
[ "$TAG_VERSION" = "$VERSION" ] || die "at $TAG, app/albumist/__init__.py says __version__ = '$TAG_VERSION', not '$VERSION'"
note "tag $TAG -> $SHORT, __version__ $VERSION"

HEAD_SHA="$(git rev-parse HEAD)"
if [ "$HEAD_SHA" = "$TAG_SHA" ]; then
  note "HEAD is at the tag"
elif git merge-base --is-ancestor "$TAG_SHA" HEAD; then
  note "HEAD is $(git rev-list --count "$TAG_SHA..HEAD") commit(s) after the tag; building the tag itself"
else
  note "HEAD ($(git rev-parse --short HEAD)) does not contain the tag; building the tag itself"
fi

DIRTY="$(git status --porcelain)"
if [ -n "$DIRTY" ]; then
  [ "$PUBLISH" -eq 0 ] || die "the working tree has uncommitted changes; commit or stash them before publishing:
$DIRTY"
  note "warning: uncommitted changes (not in the build, which uses the tag; --publish refuses a dirty tree):"
  printf '%s\n' "$DIRTY" | sed 's/^/      /'
fi

for py in "$PY_DEV" "$PY_DIST"; do
  [ -x "$py" ] || die "no $py (see README, Build and release)"
  "$py" -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)' || die "$py is not Python 3.12"
done
"$PY_DEV" -c 'import PIL, pillow_heif, av' 2>/dev/null || die "$PY_DEV lacks app/requirements.txt"
"$PY_DIST" -c 'import PyInstaller, PIL, pillow_heif, av, webview' 2>/dev/null \
  || die "$PY_DIST lacks app/requirements.txt or pyinstaller"
command -v node >/dev/null 2>&1 || die "node not found (Node 22 or newer)"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || die "Node $(node --version) is older than 22"
[ -x "${JAVA_HOME:-$AS_JDK}/bin/java" ] || die "no JDK at ${JAVA_HOME:-$AS_JDK}"
[ -d "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}" ] || die "no Android SDK (set ANDROID_HOME)"
[ -r "$KEY_DIR/albumist-release.jks" ] && [ -s "$KEY_DIR/keystore-password.txt" ] \
  || die "the Android release key is not in $KEY_DIR (set ALBUMIST_KEY_DIR)"
note "Python $("$PY_DEV" -c 'import platform; print(platform.python_version())') (.venv)," \
  "$("$PY_DIST" -c 'import platform; print(platform.python_version())') (.venv-dist), Node $(node --version)"

if [ -n "$WIN_EXE" ]; then
  [ -f "$WIN_EXE" ] || die "no file $WIN_EXE"
  [ "$(head -c 2 "$WIN_EXE")" = "MZ" ] || die "$WIN_EXE is not a Windows executable"
  [ "$(basename "$WIN_EXE")" = "Albumist-$VERSION-setup.exe" ] \
    || note "warning: $(basename "$WIN_EXE") will be attached as Albumist-$VERSION-setup.exe"
  note "Windows installer: $WIN_EXE ($(mb "$WIN_EXE"))"
fi

if [ "$PUBLISH" -eq 1 ]; then
  ORIGIN="$(git remote get-url origin 2>/dev/null)" || die "no origin remote"
  [[ "$ORIGIN" =~ github\.com[:/]([^/]+/[^/]+)$ ]] || die "origin ($ORIGIN) is not a GitHub repository"
  REPO="${BASH_REMATCH[1]%.git}"
  command -v gh >/dev/null 2>&1 || die "gh (GitHub CLI) not found"
  gh auth status >/dev/null 2>&1 || die "gh is not logged in (gh auth login)"
  REMOTE_TAG="$(git ls-remote origin "refs/tags/$TAG" "refs/tags/$TAG^{}" | awk '{ print $1 }' | tail -1)"
  [ -n "$REMOTE_TAG" ] || die "the tag is not on origin; push it first: git push origin $TAG"
  [ "$REMOTE_TAG" = "$TAG_SHA" ] || die "$TAG on origin is $REMOTE_TAG, here $TAG_SHA"
  note "publishing to $REPO (tag on origin matches)"
fi

# ============================================================================ the tag's worktree
TMPD="$(mktemp -d "${TMPDIR:-/tmp}/albumist-release.XXXXXX")"
remove_worktree() {
  git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true
  rm -rf "$WT"
  git -C "$ROOT" worktree prune
}
cleanup() {
  remove_worktree
  rm -rf "$TMPD"
}
trap cleanup EXIT
mkdir -p "$REL" "$LOGS" "$DIST"
rm -f "$LOGS"/*.log
remove_worktree
git worktree add --quiet --detach "$WT" "$TAG_SHA"

# run <log> <what> <command...>: the output goes to build/release/logs/<log>.log; on failure its tail is shown.
run() {
  local log="$LOGS/$1.log" what="$2" t0=$SECONDS
  shift 2
  printf '==> %s ... ' "$what"
  if "$@" >"$log" 2>&1; then
    printf 'ok (%ss)\n' "$((SECONDS - t0))"
  else
    printf 'FAILED (%ss)\n' "$((SECONDS - t0))"
    tail -n 40 "$log" | sed 's/^/    /' >&2
    die "$what failed; full log: $log"
  fi
}

# ============================================================================ 2. Python tests
python_tests() ( cd "$WT/app" && "$PY_DEV" -m unittest -v )
run python-tests "Python tests (app/, .venv)" python_tests
note "$(grep -E '^Ran [0-9]+ tests' "$LOGS/python-tests.log" | tail -1); $(tail -1 "$LOGS/python-tests.log")"

# ============================================================================ 3. phone app checks
run mobile-checks "Phone app checks (data, goldens, fixtures, parse, app shell, node tests)" \
  env PYTHON="$PY_DEV" bash "$ROOT/packaging/check_mobile.sh" "$WT"
grep -E '^(warning:|[0-9]+ scripts parsed|(ℹ|#) (tests|fail) [0-9]+)' "$LOGS/mobile-checks.log" | sed 's/^/  /' || true

# ============================================================================ 4. macOS dmg
run dmg "macOS dmg (build_mac.sh, .venv-dist)" env PYTHON="$PY_DIST" bash "$WT/packaging/build_mac.sh"
[ -f "$WT/dist/Albumist-$VERSION-mac.dmg" ] || die "build_mac.sh did not write Albumist-$VERSION-mac.dmg"
cp -f "$WT/dist/Albumist-$VERSION-mac.dmg" "$DMG"
run dmg-verify "dmg checksum (hdiutil verify)" hdiutil verify "$DMG"
note "$(grep -E '^Minimum macOS' "$LOGS/dmg.log" | tail -1)"

# ============================================================================ 5. Android APK
run android "Android APK (signed release, build_android.sh)" \
  bash "$ROOT/packaging/build_android.sh" "$VERSION" --src "$WT" --out "$APK"
CERT="$(sed -n 's/^signing certificate SHA-256: //p' "$LOGS/android.log" | tail -1)"
[ -n "$CERT" ] || die "build_android.sh reported no signing certificate"
note "signing certificate SHA-256: $CERT (the Albumist release key)"

# ============================================================================ 6. site
run site "Site (site/ + mobile/app/ at app/)" \
  bash "$ROOT/packaging/publish_site.sh" --ref "$TAG_SHA" --label "$VERSION" --out "$SITE"
APP_BUILD="$(git log -1 --format=%H "$TAG_SHA" -- mobile/app)"
for f in index.html telefon.html app/index.html app/sw.js app/manifest.webmanifest .nojekyll; do
  [ -f "$SITE/$f" ] || die "dist/site/$f is missing"
done
grep -q "$APP_BUILD" "$SITE/app/sw.js" || die "dist/site/app/sw.js is not stamped with $APP_BUILD"
[ ! -e "$SITE/downloads" ] || die "dist/site/downloads/ must not be published"
SITE_FILES="$(find "$SITE" -type f | wc -l | tr -d ' ')"
note "$SITE_FILES files, $(du -sh "$SITE" | cut -f1 | tr -d ' '), app/sw.js build $APP_BUILD"

# ============================================================================ 7. files and release notes
ASSETS=("$DMG" "$APK")
HAS_WINDOWS=0
if [ -n "$WIN_EXE" ]; then
  [ "$WIN_EXE" -ef "$WIN_DEST" ] || cp -f "$WIN_EXE" "$WIN_DEST"
  ASSETS+=("$WIN_DEST")
  HAS_WINDOWS=1
fi

write_notes() {  # write_notes <1 when the release has the Windows installer>
  local desktop
  if [ "$1" -eq 1 ]; then
    desktop="**macOS and Windows:** macOS 14+ (\`.dmg\`) and Windows 10/11 (\`-setup.exe\`). The builds are not code-signed: see the README for the first-open steps."
  else
    desktop="**macOS:** macOS 14+ (\`.dmg\`). The build is not code-signed: see the README for the first-open steps."
  fi
  cat >"$NOTES" <<EOF
Licensed under GPL-3.0; third-party licenses in THIRD_PARTY_NOTICES.md.

<!-- albumist-desktop -->
$desktop
<!-- /albumist-desktop -->

<!-- albumist-android -->
**Android:** \`Albumist-android.apk\` (Android 8 or newer). Open it on the phone and allow installing from that app. Signing certificate SHA-256: \`$CERT\`.
<!-- /albumist-android -->
EOF
}
write_notes "$HAS_WINDOWS"

echo
echo "Built $TAG ($SHORT):"
for f in "${ASSETS[@]}"; do
  note "$(basename "$f")  $(mb "$f")  sha256 $(sha256 "$f")"
done
note "site/  $SITE_FILES files"
note "release-notes.md"

if [ "$PUBLISH" -eq 0 ]; then
  echo
  echo "Dry run: nothing published. With --publish it would:"
  note "1. create the GitHub release $TAG \"Albumist $VERSION\" if it does not exist, and upload with --clobber:"
  for f in "${ASSETS[@]}"; do note "     $(basename "$f") ($(mb "$f"))"; done
  note "   then put the two paragraphs of dist/release-notes.md into its notes (replaced between their markers;"
  note "   other text kept; Windows is named if the release already has Albumist-$VERSION-setup.exe)"
  note "2. commit dist/site to gh-pages as \"site: $VERSION ($SHORT)\" and push it (skipped if gh-pages has the same files)"
  exit 0
fi

# ============================================================================ 8. publish
echo
echo "==> Publishing $TAG to $REPO"
API="repos/$REPO/releases"
if gh api "$API/tags/$TAG" >"$TMPD/release.json" 2>"$TMPD/err.txt"; then
  note "release $TAG exists"
elif grep -q 'HTTP 404' "$TMPD/err.txt"; then
  "$PY_DEV" -c 'import json, sys
print(json.dumps({"tag_name": sys.argv[1], "name": sys.argv[2], "body": open(sys.argv[3], encoding="utf-8").read()}))' \
    "$TAG" "Albumist $VERSION" "$NOTES" >"$TMPD/create.json"
  gh api -X POST "$API" --input "$TMPD/create.json" >"$TMPD/release.json" || die "could not create the release $TAG"
  note "release $TAG created"
else
  cat "$TMPD/err.txt" >&2
  die "could not read the release $TAG"
fi
RELEASE_ID="$("$PY_DEV" -c 'import json, sys; print(json.load(open(sys.argv[1]))["id"])' "$TMPD/release.json")"
if [ "$HAS_WINDOWS" -eq 0 ] && "$PY_DEV" -c 'import json, sys
sys.exit(0 if any(a["name"] == sys.argv[2] for a in json.load(open(sys.argv[1]))["assets"]) else 1)' \
  "$TMPD/release.json" "Albumist-$VERSION-setup.exe"; then
  HAS_WINDOWS=1
  write_notes 1
  note "the release already has Albumist-$VERSION-setup.exe: the notes name Windows"
fi

gh release upload "$TAG" "${ASSETS[@]}" --clobber --repo "$REPO" || die "uploading the files failed"
note "uploaded: $(for f in "${ASSETS[@]}"; do printf '%s ' "$(basename "$f")"; done)"

gh api "$API/$RELEASE_ID" >"$TMPD/release.json" || die "could not read the release back"
"$PY_DEV" - "$TMPD/release.json" "$NOTES" >"$TMPD/edit.json" <<'PY'
import json
import re
import sys

body = (json.load(open(sys.argv[1], encoding="utf-8")).get("body") or "").rstrip("\n")
notes = open(sys.argv[2], encoding="utf-8").read()
for name in ("albumist-desktop", "albumist-android"):
    pattern = re.escape(f"<!-- {name} -->") + ".*?" + re.escape(f"<!-- /{name} -->")
    block = re.search(pattern, notes, flags=re.S).group(0)
    if re.search(pattern, body, flags=re.S):
        body = re.sub(pattern, lambda _: block, body, flags=re.S)
    else:
        body = (body + "\n\n" if body.strip() else "") + block
print(json.dumps({"body": body + "\n"}))
PY
gh api -X PATCH "$API/$RELEASE_ID" --input "$TMPD/edit.json" >"$TMPD/release.json" || die "could not set the release notes"
note "notes: desktop and Android paragraphs set"

"$PY_DEV" - "$TMPD/release.json" "${ASSETS[@]}" <<'PY' || die "the release's files do not match dist/"
import json
import os
import sys

assets = {a["name"]: a["size"] for a in json.load(open(sys.argv[1], encoding="utf-8"))["assets"]}
bad = [os.path.basename(p) for p in sys.argv[2:] if assets.get(os.path.basename(p)) != os.path.getsize(p)]
if bad:
    print("missing or different size on the release: " + ", ".join(bad), file=sys.stderr)
    sys.exit(1)
PY
note "the release's files match dist/ (names and sizes)"

bash "$ROOT/packaging/publish_site.sh" --ref "$TAG_SHA" --label "$VERSION" --out "$SITE" --push \
  || die "publishing the site failed (the release is done; rerun to retry)"

PAGES="$(gh api "repos/$REPO/pages" --jq '.build_type + " " + (.source.branch // "")' 2>/dev/null || true)"
if [ "$PAGES" != "legacy gh-pages" ]; then
  echo "warning: GitHub Pages is not serving the gh-pages branch (${PAGES:-unknown}). Switch it once:" >&2
  echo "  echo '{\"build_type\":\"legacy\",\"source\":{\"branch\":\"gh-pages\",\"path\":\"/\"}}' | gh api -X PUT repos/$REPO/pages --input -" >&2
fi
echo "Published $TAG: https://github.com/$REPO/releases/tag/$TAG"
