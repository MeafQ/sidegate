#!/bin/sh
# Refuses COMMIT unless TAG may be released from it: a stable release from main, and a release candidate
# vX.Y.Z-rc.N from main or from its release branch vX.Y. Usage: scripts/release-branch.sh TAG COMMIT, in a
# clone that fetched origin's branches. Prints nothing.
set -eu
[ $# = 2 ] || { echo "usage: scripts/release-branch.sh TAG COMMIT" >&2; exit 2; }
tag=$1 commit=$2
fail() { echo "release-branch: $*" >&2; exit 1; }
sh "$(dirname -- "$0")/release-version.sh" "$tag" || exit 1

case $tag in
*-rc.*) line=${tag%-rc.*} branches="main ${line%.*}" ;;
*) branches=main ;;
esac
for branch in $branches; do
	ref=refs/remotes/origin/$branch
	if ! git rev-parse --verify --quiet "$ref^{commit}" >/dev/null; then
		[ "$branch" != main ] || fail "there's no origin/main to check $tag against"
		continue
	fi
	if git merge-base --is-ancestor "$commit" "$ref"; then exit 0; else
		[ $? = 1 ] || fail "can't say whether $tag's commit is on $branch"
	fi
done
fail "$tag's commit isn't on $(echo "$branches" | sed 's/ / or /'); push the branch first"
