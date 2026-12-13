#!/bin/sh
# Publish the highest release's sidegate.json on the orphan rc branch.
# Usage: scripts/release-channel.sh with gh's GH_TOKEN and GH_REPO. Prints nothing.
set -eu
LC_ALL=C
export LC_ALL
[ $# = 0 ] || { echo "usage: scripts/release-channel.sh" >&2; exit 2; }
here=$(dirname -- "$0")
fail() { echo "release-channel: $*" >&2; exit 1; }
say() { echo "release-channel: $*" >&2; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
remote=${GIT_REMOTE:-${GITHUB_SERVER_URL:-https://github.com}/${GH_REPO}.git}
ref=refs/heads/rc
# Keep all Git writes in a private repository, even when invoked from a checkout.
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
git init -q --bare -b rc "$work/git"
channel() { git -C "$work/git" "$@"; }
channel config user.name 'github-actions[bot]'
channel config user.email '41898282+github-actions[bot]@users.noreply.github.com'
case "$remote" in
https://*)
	# Git asks for the token over a pipe. No credential in the URL, arguments or config.
	if [ -n "${GH_TOKEN:+set}" ]; then
		channel config credential.helper ''
		channel config credential.username x-access-token
		cat >"$work/askpass" <<'ASKPASS'
#!/bin/sh
case $1 in
Password*) printf '%s\n' "$GH_TOKEN" ;;
*) exit 1 ;;
esac
ASKPASS
		chmod 700 "$work/askpass"
		export GIT_ASKPASS="$work/askpass"
	fi ;;
/*|*:*) ;;
*) remote=$PWD/$remote ;;
esac

# ls-remote succeeds with no output for an absent branch. A failed read must stop publication.
remote_tip() {
	line=$(channel ls-remote --refs "$remote" "$ref") || fail "can't read the remote rc branch"
	printf '%s' "${line%%[[:space:]]*}"
}

# Check the exact bytes before writing them to the tree, including the updater's size and digest limits.
release_tree() {
	tag=$1
	bundle=sidegate-$tag-arm64.tar.gz
	mkdir "$work/from"
	gh release download "$tag" --pattern sidegate.json --pattern SHA256SUMS --dir "$work/from" >&2 ||
		fail "can't download $tag's sidegate.json and SHA256SUMS"
	manifest=$work/from/sidegate.json
	[ -s "$manifest" ] && [ "$(wc -c <"$manifest")" -le 65536 ] || fail "$tag's sidegate.json is empty or over 64 KiB"
	sum=$(jq -ers --arg v "$tag" --arg b "$bundle" '
		def digest: type == "string" and length == 64 and test("^[0-9a-f]{64}$");
		select(length == 1) | .[0] |
		select(type == "object" and .version == $v and .bundle == $b and
			(.size | type == "number" and . > 0 and . <= 268435456 and . == floor) and
			(.core | digest) and (.sha256 | digest)) | .sha256' "$manifest") ||
		fail "$tag's sidegate.json doesn't name $bundle with a valid version, size and digests"
	[ "$(cat "$work/from/SHA256SUMS")" = "$sum  $bundle" ] || fail "$tag's SHA256SUMS doesn't hold sidegate.json's $bundle"
	blob=$(channel hash-object -w --stdin <"$manifest")
	printf '100644 blob %s\tsidegate.json\n' "$blob" | channel mktree
}

for attempt in 1 2 3; do
	tip=$(remote_tip)
	if [ -n "$tip" ]; then
		channel fetch -q --no-tags "$remote" "$ref" || fail "can't fetch the rc branch"
		tip=$(channel rev-parse FETCH_HEAD)
	fi

	# Order only canonical tags published as their own kind, after observing the branch tip.
	list=$(sh "$here/release-list.sh") || fail "can't read the releases, so can't say which the channel points at"
	keys=$(printf '%s\n' "$list" | sh "$here/release-version.sh" --keys)
	best=$(printf '%s\n' "$keys" | awk '
		$2 == $3 && $4 == "false" && ($3 ~ /-rc\./) == ($5 == "true") && $1 > highest { highest = $1; tag = $2 }
		END { print tag }')
	if [ -n "$best" ]; then
		tree=$(release_tree "$best")
	elif [ -n "$tip" ]; then
		tree=$(channel mktree </dev/null)
	else
		say "no release is published yet"
		exit 0
	fi

	set --
	if [ -n "$tip" ]; then
		current=$(channel rev-parse "$tip^{tree}")
		if [ "$tree" = "$current" ]; then
			say "rc already points at ${best:-no release}"
			exit 0
		fi
		set -- -p "$tip"
	fi
	next=$(channel commit-tree "$tree" "$@" -m "Point rc at ${best:-no release}")
	channel update-ref HEAD "$next"
	# A competing publisher can win before the push or before verification. Only a changed
	# tip warrants retrying, and the next attempt must read the releases again too.
	channel push -q "$remote" "HEAD:$ref" >&2 || say "push failed, checking the remote tip"
	now=$(remote_tip)
	if [ "$now" = "$next" ]; then
		say "rc points at ${best:-no release}"
		exit 0
	fi
	[ "$now" != "$tip" ] || fail "can't push the rc branch"
	say "rc moved during attempt $attempt"
	rm -rf "$work/from"
done
fail "couldn't verify the rc branch after three attempts"
