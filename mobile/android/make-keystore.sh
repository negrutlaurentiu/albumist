#!/usr/bin/env bash
# Creates the release signing key for the Android APK, once, OUTSIDE the repository. packaging/build_android.sh signs
# every release with it, on this Mac.
#
#   mobile/android/make-keystore.sh [folder]        default folder: ~/Documents/Albumist-Android-Key
#
# Keep the folder (keystore + password file) safe and make an offline copy: Android only installs an update signed
# with the same key, so a lost key means every user must uninstall (and lose the albums on the phone) to update.
# Needs keytool (any JDK 17+); openssl for the password.
set -euo pipefail

DIR="${1:-$HOME/Documents/Albumist-Android-Key}"
KEYSTORE="$DIR/albumist-release.jks"
PASSFILE="$DIR/keystore-password.txt"
ALIAS="albumist"

die() { echo "error: $*" >&2; exit 1; }

KEYTOOL="$(command -v keytool || true)"
[ -z "$KEYTOOL" ] && [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/keytool" ] && KEYTOOL="$JAVA_HOME/bin/keytool"
[ -n "$KEYTOOL" ] || die "keytool not found: install a JDK 17+ (e.g. Temurin) or set JAVA_HOME"
command -v openssl >/dev/null || die "openssl not found"

[ -e "$KEYSTORE" ] && die "$KEYSTORE already exists. A release key is made once; never replace it."

# The key must never land in git: refuse a folder inside any work tree.
mkdir -p "$DIR"
chmod 700 "$DIR"
if git -C "$DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  rmdir "$DIR" 2>/dev/null || true
  die "$DIR is inside a git repository; choose a folder outside it"
fi

umask 077
# PKCS12 keystores use one password for the store and the key.
PASSWORD="$(openssl rand -base64 33 | tr -d '\n/+=' | cut -c1-40)"
printf '%s' "$PASSWORD" > "$PASSFILE"

"$KEYTOOL" -genkeypair -noprompt \
  -keystore "$KEYSTORE" -storetype PKCS12 -storepass:file "$PASSFILE" \
  -alias "$ALIAS" -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=Albumist, O=Albumist" >/dev/null 2>&1 || { rm -f "$KEYSTORE" "$PASSFILE"; die "keytool failed"; }

FINGERPRINT="$("$KEYTOOL" -list -v -keystore "$KEYSTORE" -storepass:file "$PASSFILE" -alias "$ALIAS" \
  | awk -F': ' '/SHA256:/ { print $2; exit }')"

cat <<EOF

Release key created (valid about 27 years):
  keystore    $KEYSTORE
  password    $PASSFILE   (store and key use the same one)
  alias       $ALIAS
  SHA-256     $FINGERPRINT

packaging/build_android.sh signs with it (ALBUMIST_KEY_DIR=$DIR when that is not its default folder) and checks
the APK's certificate against RELEASE_CERT in that script: set it to the SHA-256 above.
Copy the folder $DIR to offline storage (a USB stick, a password manager).
EOF
