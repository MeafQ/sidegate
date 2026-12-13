#!/bin/sh
# Says whether TAG's release becomes Latest: true when TAG is a stable release above every published stable
# release, false when one above it is published or TAG is a release candidate, which is never Latest.
# Usage: scripts/release-latest.sh TAG, with gh's GH_TOKEN and GH_REPO. It prints true or false and nothing else.
# It refuses TAG unless release-version.sh takes it, when a published release has its numbers, TAG itself
# included, so a tag is released once, and a candidate whose stable release is published, so no candidate
# follows its release. Drafts don't count, so a higher tag whose run failed holds nothing back, and only
# stable releases published as such decide Latest, so a candidate above TAG holds nothing back either, and
# an older tag that finishes last doesn't take Latest from a newer one.
set -eu
LC_ALL=C
export LC_ALL
[ $# = 1 ] || { echo "usage: scripts/release-latest.sh TAG" >&2; exit 2; }
tag=$1
here=$(dirname -- "$0")
fail() { echo "release-latest: $*" >&2; exit 1; }
sh "$here/release-version.sh" "$tag" || exit 1
key=$(sh "$here/release-version.sh" --key "$tag")

list=$(sh "$here/release-list.sh") || fail "can't read the published releases, so can't say whether $tag is Latest"
# "KEY TAG PUBLISHED-TAG DRAFT PRERELEASE" for each published release; TAG is PUBLISHED-TAG without leading zeros.
published=$(printf '%s\n' "$list" | awk 'NF && $2 == "false"' | sh "$here/release-version.sh" --keys)
same=$(printf '%s\n' "$published" | awk -v k="$key" '$1 == k { print $3; exit }')
[ "$same" != "$tag" ] || fail "$tag is already published; push a new tag for a new release"
[ -z "$same" ] || fail "$tag has the numbers of the published $same; push a new tag for a new release"

case $tag in
*-rc.*)
	stable=$(sh "$here/release-version.sh" --key "${tag%-rc.*}")
	released=$(printf '%s\n' "$published" | awk -v k="$stable" '$1 == k { print $3; exit }')
	[ -z "$released" ] || fail "$tag is a candidate for ${tag%-rc.*}, and $released is already published; push a candidate for a later version"
	echo false
	;;
*)
	highest=$(printf '%s\n' "$published" | awk '$5 == "false" && $1 ~ /\.1000000000$/ { print $1 }' | sort | tail -n 1)
	newest=$(printf '%s\n%s\n' "$highest" "$key" | sort | tail -n 1)
	if [ "$newest" = "$key" ]; then echo true; else echo false; fi
	;;
esac
