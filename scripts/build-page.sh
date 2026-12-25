#!/bin/sh
# Builds the page for the daemon to embed, under BASE_PATH (default in web/vite.config.ts).
# The next go build of cmd/sidegated carries it. The page is built aside and swapped in whole, so a build that fails or
# is interrupted leaves the last one, and of builds run at once the last to finish wins.
set -eu
cd "$(dirname -- "$0")/.."
out=$PWD/cmd/sidegated/page
# In dist, which git ignores, so the swap's renames stay on one filesystem.
mkdir -p dist
tmp=$(mktemp -d "$PWD/dist/page.XXXXXX")
cleanup() {
	[ -e "$out" ] || [ ! -e "$tmp/old" ] || mv "$tmp/old" "$out"
	rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

(cd web && npx vite build --logLevel warn --outDir "$tmp/new" --emptyOutDir false)
# Another build's swap leaves no page for a moment.
tries=0
until mv "$out" "$tmp/old" 2>/dev/null; do
	tries=$((tries + 1))
	[ "$tries" -lt 5 ] || { echo "build-page: can't move $out aside" >&2; exit 1; }
	sleep 1
done
cp -p "$tmp/old/.gitignore" "$tmp/new/.gitignore"
mv "$tmp/new" "$out"
