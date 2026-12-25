#!/bin/sh
# The quick check. Usage: scripts/quick.sh [MODE]
#   both       go and page side by side: the local loop, and the default
#   go         the Go half; go test may answer from its cache, but for lab/labweb's, which runs scripts the cache can't see
#   page       typecheck, lint, unit tests, the fuzz's smoke run and the contract tests
#   go-full    go with nothing from the cache, as go is under CI=true
#   page-full  page, then the browser suite, which takes minutes
#   full       go-full and page-full side by side: run it on a release's commit
# Each half stops at its first failure; run side by side, both report. The page half warns when Node isn't .nvmrc's, and
# fails on it with STRICT_NODE=1. E2E_PORT moves the page checks' ports. The slow checks are listed in lab/README.md.
set -eu
cd "$(dirname -- "$0")/.."
mode=${1:-both}

# Starts a half, its lines named, in a process group of its own, so stop ends all it runs. It leaves a file in $passed.
half() {
	perl -e '$SIG{INT} = "DEFAULT"; setpgrp; exec @ARGV or die "quick: $!\n"' sh -c '
		{ sh scripts/quick.sh "$1" 2>&1 && : >"$2/$1"; } | awk -v half="${1%-full}" "{ print half \": \" \$0; fflush() }"
	' half "$1" "$passed" </dev/null &
	halves="$halves $!"
}
# Ends both halves and exits with a signal's status.
stop() {
	trap '' HUP INT TERM
	for pid in $halves; do
		# One just started has no group yet.
		kill -s TERM -- "-$pid" 2>/dev/null || kill -s TERM "$pid" 2>/dev/null || :
	done
	wait
	exit "$1"
}
side_by_side() {
	halves= broke=
	passed=$(mktemp -d)
	trap 'rm -rf "$passed"' EXIT
	trap 'stop 129' HUP
	trap 'stop 130' INT
	trap 'stop 143' TERM
	half "$1"
	half "$2"
	wait
	for ran in "$1" "$2"; do [ -e "$passed/$ran" ] || broke="$broke $ran"; done
	[ -z "$broke" ] || { echo "FAIL:$broke" >&2; exit 1; }
}

go_half() {
	start=$(date +%s)
	scripts/check-skeleton.sh
	scripts/check-writes.sh
	go test -short $fresh ./...
	go test -short $fresh -tags lab -run '^TestTheLab' ./internal/runtime
	(cd lab/labweb && go vet ./... && go test -short -count=1 ./...)
	printf 'PASS: the Go half in %s s\n' $(($(date +%s) - start))
}

check_node() {
	want=v$(cat .nvmrc) have=$(node -v)
	[ "$have" != "$want" ] || return 0
	echo "WARNING: Node is $have, and CI runs .nvmrc's $want" >&2
	[ "${STRICT_NODE:-}" != 1 ] || exit 1
}

page_half() {
	start=$(date +%s)
	check_node
	cd web
	npm run -s typecheck
	npm run -s lint
	npm test
	node tests/e2e/fuzz.mjs --smoke
	npm run -s test:contract
	[ "$mode" != page-full ] || npm run -s test:e2e
	printf 'PASS: the page half in %s s\n' $(($(date +%s) - start))
}

fresh=
[ "${CI:-}" != true ] || fresh=-count=1
case $mode in
both) side_by_side go page ;;
full) side_by_side go-full page-full ;;
go) go_half ;;
go-full) fresh=-count=1; go_half ;;
page | page-full) page_half ;;
*) echo "usage: scripts/quick.sh [both|go|page|go-full|page-full|full]" >&2; exit 2 ;;
esac
