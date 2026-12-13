#!/bin/sh
# Says whether TAG is a release's version and refuses it otherwise: vX.Y.Z for a stable release, vX.Y.Z-rc.N for
# a release candidate of it.
#   scripts/release-version.sh TAG        prints nothing; exits 1 with why on stderr when TAG isn't one
#   scripts/release-version.sh --key TAG  prints TAG's sort key
#   scripts/release-version.sh --keys     reads published releases on stdin, a tag first on each line, and prints
#                                         "KEY TAG LINE" for each whose tag is a version, dropping the rest
# A key is fixed-width digits, so sort orders keys as releases: by X, Y, Z, then each candidate by N, and the stable
# release above all its candidates. --keys reads a published tag's numbers past leading zeros, as the release
# workflow did before it refused them, so an old release still counts; TAG is the canonical tag, and LINE's own
# tag is as published, so the two differ only for such a release.
# This is the release scripts' one rule, and internal/version is the updater's.
# Both are tested against internal/version/testdata, so whatever is published can be installed.
# Each number has no leading zeros, so one release has one tag, and at most nine digits, so it fits in 32 bits
# and sort, awk and Go all order it exactly.
set -eu
LC_ALL=C
export LC_ALL
usage() { echo "usage: scripts/release-version.sh [--key] TAG | --keys" >&2; exit 2; }
n='(0|[1-9][0-9]{0,8})'
version="v$n\.$n\.$n(-rc\.$n)?"

# Prints each line, a canonical tag first, after its key. A stable release's N is ten digits, above every candidate's.
keyed() {
	awk '{
		split(substr($1, 2), p, /\.|-rc\./)
		printf "%09d.%09d.%09d.%010d %s\n", p[1], p[2], p[3], $1 ~ /-rc\./ ? p[4] : 1000000000, $0
	}'
}

case ${1:-} in
--keys)
	[ $# = 1 ] || usage
	sed -E 'h; s/[[:space:]].*//; s/(^v|\.|-rc\.)0+([0-9])/\1\2/g; G; s/\n/ /' | { grep -E "^$version " || true; } | keyed
	exit 0
	;;
--key) [ $# = 2 ] || usage; tag=$2 ;;
*) [ $# = 1 ] || usage; tag=$1 ;;
esac
refuse() { echo "$1 isn't a release version: vX.Y.Z or vX.Y.Z-rc.N, each number with no leading zeros and at most nine digits" >&2; exit 1; }
# First, since grep reads a tag with a line break in it as two.
case $tag in *[!v.0-9rc-]*) refuse "$tag" ;; esac
printf '%s\n' "$tag" | grep -Eqx "$version" || refuse "$tag"
[ "$1" != --key ] || printf '%s\n' "$tag" | keyed | cut -d' ' -f1
