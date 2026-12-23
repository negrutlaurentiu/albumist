#!/usr/bin/env bash
# Creates the release signing key for the Android APK, once, OUTSIDE the repository, and prints the commands that
# store it as GitHub Actions secrets (.github/workflows/android.yml signs every tagged release with it).
#
#   mobile/android/make-keystore.sh [folder]        default folder: ~/albumist-android-key
#
# Keep the folder (keystore + password file) safe and make an offline copy: Android only installs an update signed
# with the same key, so a lost key means every user must uninstall (and lose the albums on the phone) to update.
# Needs keytool (any JDK 17+); openssl for the password.
set -euo pipefail

DIR="${1:-$HOME/albumist-android-key}"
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

REPO="negrutlaurentiu/albumist"
ORIGIN="$(git -C "$(dirname "$0")" remote get-url origin 2>/dev/null || true)"
if [[ "$ORIGIN" =~ github\.com[:/]([^/]+/[^/.]+) ]]; then REPO="${BASH_REMATCH[1]}"; fi

cat <<EOF

Release key created (valid about 27 years):
  keystore    $KEYSTORE
  password    $PASSFILE   (store and key use the same one)
  alias       $ALIAS
  SHA-256     $FINGERPRINT

Store it in the repository's Actions secrets (needs the GitHub CLI, logged in with 'gh auth login').
The values are read from the files, so no password lands in your shell history:

  base64 < "$KEYSTORE" | tr -d '\n' | gh secret set ANDROID_KEYSTORE_B64 --repo $REPO
  gh secret set ANDROID_KEYSTORE_PASSWORD --repo $REPO < "$PASSFILE"
  gh secret set ANDROID_KEY_PASSWORD --repo $REPO < "$PASSFILE"
  printf '%s' $ALIAS | gh secret set ANDROID_KEY_ALIAS --repo $REPO

Then copy the folder $DIR to offline storage (a USB stick, a password manager).
The next tag (v*) builds Albumist-android.apk signed with this key; the release notes show the SHA-256 above.
EOF
