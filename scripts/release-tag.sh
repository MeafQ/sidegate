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

# The one repository origin fetches from and pushes to, not one gh would pick, so what is checked is where the tag goes.
at=
for url in $(git remote get-url --all origin) $(git remote get-url --push --all origin); do
	repo=$(gh repo view "$url" --json url -q .url) || fail "gh can't read the repository at $url"
	[ "${at:-$repo}" = "$repo" ] || fail "origin names two repositories, $at and $repo"
	at=$repo
done
at=${at#https://}
GH_HOST=${at%%/*} GH_REPO=${at#*/}
export GH_HOST GH_REPO

pushed=$(git ls-remote origin "refs/tags/$tag") || fail "can't read origin's tags"
[ -z "$pushed" ] || fail "origin has a tag $tag already"
# Pruned, so a branch deleted on origin vouches for nothing.
git fetch --quiet --prune --no-tags origin '+refs/heads/*:refs/remotes/origin/*' || fail "can't fetch origin's branches"
sh scripts/release-branch.sh "$tag" "$commit" || exit 1

sh scripts/release-latest.sh "$tag" >/dev/null || exit 1
passed=$(sh scripts/release-ci.sh "$tag" "$commit") || exit 1
[ "$passed" = true ] || fail "ci.yml has no run on $commit to go by: wait for it to start, or re-run it if it was cancelled.
A commit ci.yml skips, such as a docs-only one, has none: tag it by hand, and release.yml runs the checks itself"

git tag "$tag" "$commit"
git push --quiet --no-follow-tags origin "refs/tags/$tag" || {
	git tag -d "$tag" >/dev/null
	fail "origin didn't take $tag, so it's removed here too"
}
echo "pushed $tag at $commit"
