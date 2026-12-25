#!/bin/sh
# Tags HEAD as TAG and pushes the tag, which starts the release, once everything release.yml would refuse it for has been
# checked: TAG is a new release version, HEAD is on origin on a branch TAG may be released from, and ci.yml passed on it,
# waiting out a run still going. It also refuses a working tree with changes. A refusal leaves no tag.
# Usage: scripts/release-tag.sh TAG, such as v0.6.0 or v0.6.0-rc.1, with gh signed in.
set -eu
[ $# = 1 ] || { echo "usage: scripts/release-tag.sh TAG" >&2; exit 2; }
cd "$(dirname -- "$0")/.."
tag=$1
fail() { echo "release-tag: $*" >&2; exit 1; }
sh scripts/release-version.sh "$tag" || exit 1

changes=$(git status --porcelain)
[ -z "$changes" ] || fail "the working tree has changes; commit or remove them first"
commit=$(git rev-parse HEAD)
! git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null || fail "there's a tag $tag here already"
pushed=$(git ls-remote origin "refs/tags/$tag") || fail "can't read origin's tags"
[ -z "$pushed" ] || fail "origin has a tag $tag already"
git fetch --quiet --no-tags origin || fail "can't fetch origin's branches"
sh scripts/release-branch.sh "$tag" "$commit" || exit 1

# The repository the tag goes to, not one gh would pick.
GH_REPO=$(gh repo view "$(git remote get-url origin)" --json nameWithOwner -q .nameWithOwner) || fail "gh can't read origin's repository"
export GH_REPO
sh scripts/release-latest.sh "$tag" >/dev/null || exit 1
passed=$(sh scripts/release-ci.sh "$tag" "$commit") || exit 1
[ "$passed" = true ] || fail "ci.yml has no run on $commit to go by: wait for it to start, or re-run it if it was cancelled.
A commit ci.yml skips, such as a docs-only one, has none: tag it by hand, and release.yml runs the checks itself"

git tag "$tag" "$commit"
git push --quiet origin "refs/tags/$tag" || {
	git tag -d "$tag" >/dev/null
	fail "origin didn't take $tag, so it's removed here too"
}
echo "pushed $tag at $commit"
