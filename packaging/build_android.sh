#!/usr/bin/env bash
# Builds the signed release APK of the Android app (mobile/android/) on this Mac and checks it: the JVM unit tests,
# assembleRelease, apksigner verify, the signing certificate (must be the Albumist release key), the version.
#
#   bash packaging/build_android.sh [version] [--src <checkout>] [--out <apk>]
#
#   version   MAJOR.MINOR.PATCH (default: __version__ in app/albumist/__init__.py of the checkout). The versionCode is
#             derived from it (0.5.0 -> 5000), so each release can update the previous one.
#   --src     the checkout to build (default: this repository); release_local.sh passes the tag's worktree
#   --out     where the APK goes (default: dist/Albumist-android.apk in this repository)
#
# Environment, with this Mac's defaults:
#   ALBUMIST_KEY_DIR      ~/Documents/Albumist-Android-Key: albumist-release.jks + keystore-password.txt (one password
#                         for the store and the key), alias albumist. Never inside a repository.
#   JAVA_HOME             JDK 17+ (unset: Android Studio's own JDK)
#   ANDROID_HOME          ~/Library/Android/sdk. Gradle installs the platform and build-tools it lacks into it once the
#                         SDK licences are accepted.
#   ALBUMIST_CERT_SHA256  the certificate the APK must be signed with (default: the Albumist release key's)
#
# The password goes from the key folder into the Gradle process's environment only: it is never printed, written to
# a file or put on a command line. Gradle runs with --no-daemon, so no JVM keeps it once the build is over.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELEASE_CERT="43:E9:56:E8:C9:64:6D:B2:78:FF:9A:28:79:A7:6D:3E:42:81:0B:09:75:61:DC:68:ED:40:E3:43:71:D0:0C:B3"
AS_JDK="/Applications/Android Studio.app/Contents/jbr/Contents/Home"

die() { echo "build_android: $*" >&2; exit 1; }
hex() { tr -d ': \n' | tr 'A-F' 'a-f'; }                       # 43:E9:... -> 43e9...
colons() { tr 'a-f' 'A-F' | sed 's/../&:/g; s/:$//'; }          # 43e9... -> 43:E9:...

VERSION=""
SRC="$ROOT"
OUT="$ROOT/dist/Albumist-android.apk"
while [ $# -gt 0 ]; do
  case "$1" in
    --src) [ $# -ge 2 ] || die "--src needs a folder"; SRC="$2"; shift 2 ;;
    --out) [ $# -ge 2 ] || die "--out needs a path"; OUT="$2"; shift 2 ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [ -z "$VERSION" ] || die "one version only"; VERSION="$1"; shift ;;
  esac
done
SRC="$(cd "$SRC" && pwd)" || die "no folder $SRC"
[ -x "$SRC/mobile/android/gradlew" ] || die "$SRC/mobile/android/gradlew is missing"
if [ -z "$VERSION" ]; then
  VERSION="$(sed -n "s/^__version__ *= *['\"]\([^'\"]*\)['\"].*/\1/p" "$SRC/app/albumist/__init__.py")"
fi
[[ "$VERSION" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || die "version '$VERSION' is not MAJOR.MINOR.PATCH"
VERSION_CODE=$((10#${BASH_REMATCH[1]} * 1000000 + 10#${BASH_REMATCH[2]} * 1000 + 10#${BASH_REMATCH[3]}))

# ---- toolchain and key
if [ -z "${JAVA_HOME:-}" ]; then
  JAVA_HOME="$AS_JDK"
fi
[ -x "$JAVA_HOME/bin/java" ] || die "no JDK at $JAVA_HOME (install Android Studio or set JAVA_HOME to a JDK 17+)"
JAVA_MAJOR="$("$JAVA_HOME/bin/java" -XshowSettings:properties -version 2>&1 \
  | sed -n 's/^ *java\.specification\.version = \([0-9]*\).*/\1/p')"
[ "${JAVA_MAJOR:-0}" -ge 17 ] || die "$JAVA_HOME is Java ${JAVA_MAJOR:-?}; the build needs 17 or newer"
ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
[ -d "$ANDROID_HOME/licenses" ] || die "no accepted SDK licences in $ANDROID_HOME (open Android Studio's SDK Manager once)"

KEY_DIR="${ALBUMIST_KEY_DIR:-$HOME/Documents/Albumist-Android-Key}"
KEYSTORE="$KEY_DIR/albumist-release.jks"
PASSFILE="$KEY_DIR/keystore-password.txt"
[ -r "$KEYSTORE" ] || die "no release keystore at $KEYSTORE (set ALBUMIST_KEY_DIR)"
[ -s "$PASSFILE" ] || die "no password file at $PASSFILE"
if git -C "$KEY_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  die "$KEY_DIR is inside a git repository; keep the release key outside any repository"
fi
EXPECTED_CERT="$(printf '%s' "${ALBUMIST_CERT_SHA256:-$RELEASE_CERT}" | hex)"

echo "Albumist $VERSION (versionCode $VERSION_CODE) from $SRC"
echo "JDK $JAVA_MAJOR: $JAVA_HOME"
echo "SDK: $ANDROID_HOME"

# ---- build: unit tests + signed release APK
BUILT="$SRC/mobile/android/app/build/outputs/apk/release/app-release.apk"
rm -f "$BUILT"
PASSWORD="$(cat "$PASSFILE")"
(
  cd "$SRC/mobile/android"
  JAVA_HOME="$JAVA_HOME" ANDROID_HOME="$ANDROID_HOME" \
  ALBUMIST_KEYSTORE="$KEYSTORE" ALBUMIST_KEY_ALIAS=albumist \
  ALBUMIST_KEYSTORE_PASSWORD="$PASSWORD" ALBUMIST_KEY_PASSWORD="$PASSWORD" \
    ./gradlew --no-daemon --console=plain -PalbumistVersion="$VERSION" testDebugUnitTest assembleRelease
) || { unset PASSWORD; die "Gradle failed"; }
unset PASSWORD
[ -f "$BUILT" ] || die "Gradle finished without $BUILT"

# ---- verify: signature, certificate, version
BUILD_TOOLS="$(ls -d "$ANDROID_HOME"/build-tools/*/ 2>/dev/null | sort -V | tail -1)"
APKSIGNER="${BUILD_TOOLS%/}/apksigner"
AAPT2="${BUILD_TOOLS%/}/aapt2"
[ -x "$APKSIGNER" ] && [ -x "$AAPT2" ] || die "no apksigner/aapt2 in $ANDROID_HOME/build-tools"

CERTS="$(JAVA_HOME="$JAVA_HOME" PATH="$JAVA_HOME/bin:$PATH" "$APKSIGNER" verify --print-certs "$BUILT")" \
  || die "apksigner verify failed for $BUILT"
FOUND="$(printf '%s\n' "$CERTS" | sed -n 's/.*certificate SHA-256 digest: *//p' | sort -u)"
[ -n "$FOUND" ] || die "apksigner printed no certificate SHA-256"
[ "$(printf '%s\n' "$FOUND" | wc -l | tr -d ' ')" -eq 1 ] || die "the APK has more than one signer: $FOUND"
FOUND="$(printf '%s' "$FOUND" | hex)"
[ "$FOUND" = "$EXPECTED_CERT" ] \
  || die "signed with $(printf '%s' "$FOUND" | colons), expected $(printf '%s' "$EXPECTED_CERT" | colons)"

BADGING="$("$AAPT2" dump badging "$BUILT" | head -1)"
[[ "$BADGING" == *"versionCode='$VERSION_CODE'"* && "$BADGING" == *"versionName='$VERSION'"* ]] \
  || die "the APK says: $BADGING (expected versionCode $VERSION_CODE, versionName $VERSION)"

mkdir -p "$(dirname "$OUT")"
cp -f "$BUILT" "$OUT"
echo "Built $OUT"
echo "size: $(du -k "$OUT" | cut -f1) KB"
echo "file SHA-256: $(shasum -a 256 "$OUT" | cut -d' ' -f1)"
echo "versionName $VERSION, versionCode $VERSION_CODE"
echo "signing certificate SHA-256: $(printf '%s' "$FOUND" | colons)"
