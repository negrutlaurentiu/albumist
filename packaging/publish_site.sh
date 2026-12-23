#!/usr/bin/env bash
# Assembles the GitHub Pages site from a commit and, with --push, publishes it to the gh-pages branch.
#
#   bash packaging/publish_site.sh [--ref <commit>] [--label <text>] [--out <folder>] [--push]
#
#   --ref     the commit to publish (default: HEAD). Only its committed files are used (git archive), so the local
#             builds in site/downloads/, .DS_Store and other uncommitted files never reach the site.
#   --label   names the gh-pages commit "site: <label> (<short sha>)" (default: git describe of the commit)
#   --out     the assembled folder (default: dist/site), replaced on every run
#   --push    commit the folder to gh-pages, as one commit on top of origin/gh-pages made in a temporary worktree,
#             and push it. Nothing is pushed when gh-pages already holds the same files.
#
# release_local.sh calls it for a release; run it alone to publish a site change between releases
# (bash packaging/publish_site.sh --ref origin/main --push). GitHub Pages must serve the gh-pages branch (folder /).
#
#   site/        ->  /          https://negrutlaurentiu.github.io/albumist/
#   mobile/app/  ->  /app/      the phone app (PWA). __BUILD__ in sw.js becomes the last commit that changed
#                               mobile/app/, so installed apps update when the app changes and not when only the site does.
#   .nojekyll                   Pages serves the files as they are
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

die() { echo "publish_site: $*" >&2; exit 1; }

REF="HEAD"
LABEL=""
OUT="$ROOT/dist/site"
PUSH=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) [ $# -ge 2 ] || die "--ref needs a commit"; REF="$2"; shift 2 ;;
    --label) [ $# -ge 2 ] || die "--label needs a text"; LABEL="$2"; shift 2 ;;
    --out) [ $# -ge 2 ] || die "--out needs a folder"; OUT="$2"; shift 2 ;;
    --push) PUSH=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done

SHA="$(git rev-parse -q --verify "$REF^{commit}")" || die "no commit $REF"
SHORT="$(git rev-parse --short "$SHA")"
[ -n "$LABEL" ] || LABEL="$(git describe --tags --always "$SHA")"

case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac
OUT="${OUT%/}"
case "$OUT" in
  "" | / | "$HOME" | "$ROOT" | "$ROOT/site" | "$ROOT/mobile"*) die "refusing to replace $OUT" ;;
esac

# ---- assemble
git cat-file -e "$SHA:site/index.html" 2>/dev/null || die "site/index.html is missing at $SHORT"
if git cat-file -e "$SHA:site/app" 2>/dev/null; then
  die "site/app/ exists at $SHORT and would be overwritten by the phone app, which is published at /albumist/app/"
fi
BUILD="$(git log -1 --format=%H "$SHA" -- mobile/app)"
[ -n "$BUILD" ] || die "no commit changed mobile/app/ up to $SHORT"
git show "$SHA:mobile/app/sw.js" 2>/dev/null | grep -q '__BUILD__' \
  || die "mobile/app/sw.js with a __BUILD__ placeholder is needed (at $SHORT)"

rm -rf "$OUT"
mkdir -p "$OUT/app"
git archive --format=tar "$SHA:site" | tar -x -C "$OUT"
git archive --format=tar "$SHA:mobile/app" | tar -x -C "$OUT/app"
BUILD="$BUILD" perl -pi -e 's/__BUILD__/$ENV{BUILD}/g' "$OUT/app/sw.js"
if grep -q '__BUILD__' "$OUT/app/sw.js" || ! grep -q "$BUILD" "$OUT/app/sw.js"; then
  die "could not stamp the build id into $OUT/app/sw.js"
fi
touch "$OUT/.nojekyll"
FILES="$(find "$OUT" -type f | wc -l | tr -d ' ')"
echo "Assembled $OUT from $SHORT ($LABEL): $FILES files, $(du -sh "$OUT" | cut -f1 | tr -d ' '), app build $BUILD"

[ "$PUSH" -eq 1 ] || exit 0

# ---- publish to gh-pages
git remote get-url origin >/dev/null 2>&1 || die "no origin remote"
git fetch --quiet origin
if [ -z "$(git branch -r --contains "$SHA" 2>/dev/null)" ] && ! git ls-remote --tags origin | grep -q "^$SHA"; then
  die "$SHORT is not on origin: push it first, so the published site comes from a commit people can find"
fi

PARENT=""
if git ls-remote --exit-code --heads origin gh-pages >/dev/null 2>&1; then
  git fetch --quiet origin "+refs/heads/gh-pages:refs/remotes/origin/gh-pages"
  PARENT="$(git rev-parse refs/remotes/origin/gh-pages)"
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/albumist-gh-pages.XXXXXX")"
WT="$TMP/gh-pages"
cleanup() {
  git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true
  rm -rf "$TMP"
  git -C "$ROOT" worktree prune
}
trap cleanup EXIT

# --no-checkout: the worktree starts empty, so the index holds exactly the files copied in below; files the previous
# site had and this one has not are dropped from the commit.
git worktree add --quiet --detach --no-checkout "$WT" "${PARENT:-$SHA}"
cp -R "$OUT"/. "$WT"/
git -C "$WT" add -A
TREE="$(git -C "$WT" write-tree)"
if [ -n "$PARENT" ] && [ "$TREE" = "$(git rev-parse "$PARENT^{tree}")" ]; then
  echo "gh-pages already holds this site ($(git rev-parse --short "$PARENT")); nothing to push"
  exit 0
fi
if [ -n "$PARENT" ]; then
  COMMIT="$(git -C "$WT" commit-tree "$TREE" -p "$PARENT" -m "site: $LABEL ($SHORT)")"
else
  COMMIT="$(git -C "$WT" commit-tree "$TREE" -m "site: $LABEL ($SHORT)")"
fi
git push origin "$COMMIT:refs/heads/gh-pages"
echo "Published $(git rev-parse --short "$COMMIT") \"site: $LABEL ($SHORT)\" to gh-pages"
