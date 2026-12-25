#!/bin/sh
# Builds the page for the daemon to embed, under BASE_PATH (default in web/vite.config.ts).
# The next go build of cmd/sidegated carries it. The page is built aside and swapped in whole, so a build that fails or
# is interrupted leaves the last one. Builds run one at a time, and each first puts right what a killed one left.
set -eu
cd "$(dirname -- "$0")/.."
out=$PWD/cmd/sidegated/page
# In dist, which git ignores, so the swap's renames stay on one filesystem.
new=$PWD/dist/page.new old=$PWD/dist/page.old
mkdir -p dist
# Held until this shell and what it started have ended, however they end, so no lock is ever left behind.
exec 9>dist/page.lock
perl -MFcntl=:flock -e 'open my $lock, ">&=", 9 or die $!; flock $lock, LOCK_EX or die $!' ||
	{ echo "build-page: can't lock dist/page.lock" >&2; exit 1; }

# A build killed between the swap's two renames left the page in $old, and one killed after them left $old to remove.
[ -e "$out" ] || [ ! -e "$old" ] || mv "$old" "$out"
rm -rf "$old" "$new"
[ -f "$out/.gitignore" ] || { echo "build-page: $out/.gitignore is missing; git restore it" >&2; exit 1; }

(cd web && npx vite build --logLevel warn --outDir "$new" --emptyOutDir false)
cp -p "$out/.gitignore" "$new/.gitignore"
trap '' HUP INT TERM
mv "$out" "$old"
mv "$new" "$out" || { mv "$old" "$out"; echo "build-page: can't put the new page in place, so the last one stays" >&2; exit 1; }
rm -rf "$old"
