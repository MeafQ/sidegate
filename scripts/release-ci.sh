#!/bin/sh
# Says whether a tag's release run can take branch CI's word for its commit instead of running ci.yml again: a push's
# ci.yml run on COMMIT, on main or on TAG's vX.Y branch. The commit is the same on either, so either's run will do;
# whether TAG may be released from a branch is release-branch.sh's to say. Prints true once such a run passed, waiting
# out those still going, and false when there is none to take, as for a commit whose changes ci.yml skips or one tagged
# before its run started, or one whose runs were cancelled. Refuses, exit 1, once such a run failed and none passed: re-run it,
# then the release.
# Usage: scripts/release-ci.sh TAG COMMIT, with gh's GH_TOKEN and GH_REPO. It prints true or false and nothing else.
set -eu
[ $# = 2 ] || { echo "usage: scripts/release-ci.sh TAG COMMIT" >&2; exit 2; }
tag=$1 commit=$2
fail() { echo "release-ci: $*" >&2; exit 1; }

line=${tag%-rc.*}
branches="main ${line%.*}"
# Newest first, "ID STATUS CONCLUSION" for each run on one of those branches.
listed=$(gh api "repos/$GH_REPO/actions/workflows/ci.yml/runs?event=push&head_sha=$commit&per_page=100" \
	--jq '.workflow_runs[] | "\(.id) \(.head_branch) \(.status) \(.conclusion // "-")"')
runs=$(printf '%s\n' "$listed" | awk -v on=" $branches " 'NF == 4 && index(on, " " $2 " ") { print $1, $3, $4 }')

if [ -n "$(printf '%s\n' "$runs" | awk '$2 == "completed" && $3 == "success"')" ]; then
	echo true
	exit 0
fi
# main and vX.Y are often pushed together, so one's run may pass after the other's failed.
broke=
for going in $(printf '%s\n' "$runs" | awk '$2 != "" && $2 != "completed" { print $1 }'); do
	echo "release-ci: waiting for ci.yml run $going on $commit" >&2
	gh run watch "$going" --exit-status --interval 30 >&2 || true
	ended=$(gh run view "$going" --json conclusion -q .conclusion)
	case $ended in
	success) echo true; exit 0 ;;
	cancelled) ;;
	*) broke="$going on $commit ended ${ended:-unfinished}" ;;
	esac
done
[ -z "$broke" ] || fail "ci.yml run $broke; re-run it, then the release"
failed=$(printf '%s\n' "$runs" | awk '$3 == "failure" || $3 == "timed_out" { print $1; exit }')
[ -z "$failed" ] || fail "ci.yml run $failed on $commit failed; re-run it, then the release"
echo false
