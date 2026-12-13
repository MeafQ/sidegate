#!/bin/sh
# Prints every release on GitHub, drafts included, one "TAG DRAFT PRERELEASE" line each, DRAFT and PRERELEASE
# true or false, in whatever order GitHub gives them. Usage: scripts/release-list.sh, with gh's GH_TOKEN and GH_REPO.
# It refuses, printing nothing, unless it read the whole list: so a caller that gets no line knows there is no release.
set -eu
LC_ALL=C
export LC_ALL
[ $# = 0 ] || { echo "usage: scripts/release-list.sh" >&2; exit 2; }
limit=10000
fail() { echo "release-list: $*" >&2; exit 1; }

# The first line is how many releases gh read, so an empty answer is never a list. gh stops at
# limit, so fewer than limit is every release there is.
answer=$(gh release list --limit "$limit" --json tagName,isDraft,isPrerelease \
	-q 'length, (.[] | "\(.tagName) \(.isDraft) \(.isPrerelease)")') ||
	fail "can't read the published releases"
count=$(printf '%s\n' "$answer" | head -n 1)
printf '%s\n' "$count" | grep -Eqx '[0-9]+' || fail "gh's list of releases has no count: $count"
[ "$count" -lt "$limit" ] || fail "there are $limit releases or more, past what this reads; raise limit"
lines=$(printf '%s\n' "$answer" | sed 1d)
[ "$(printf '%s' "$lines" | grep -c '')" = "$count" ] || fail "gh counted $count releases but listed $(printf '%s' "$lines" | grep -c '')"
printf '%s' "$lines" | grep -Evx '[^[:space:]]+ (true|false) (true|false)' >/dev/null &&
	fail "gh's list has a line that isn't TAG DRAFT PRERELEASE: $(printf '%s' "$lines" | grep -Evx '[^[:space:]]+ (true|false) (true|false)' | head -n 1)"
[ -z "$lines" ] || printf '%s\n' "$lines"
