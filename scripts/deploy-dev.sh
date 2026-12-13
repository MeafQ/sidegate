#!/bin/sh
# Builds a development bundle from this checkout and upgrades a gateway to it over SSH. Usage: scripts/deploy-dev.sh HOST
# HOST is ssh's destination as root, such as root@gateway or a Host in ~/.ssh/config. sidegate must be installed
# there already: this upgrades, as `sidegated upgrade --bundle`, and never installs.
# The bundle goes to a new root-only directory under /data, is checked against its digest there, and its own
# sidegated upgrades to it. The gateway removes the directory once the upgrade ends, however it ends; this removes
# it itself only before the upgrade starts.
set -eu
[ $# = 1 ] || { echo "usage: scripts/deploy-dev.sh HOST" >&2; exit 2; }
host=$1
fail() { echo "deploy-dev: $*" >&2; exit 1; }
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
# Nothing ssh or scp could read as an option, a path or a second word.
case $host in
'' | -* | *[!A-Za-z0-9._@-]*) fail "$(quote "$host") isn't a host: user@name or an ssh config Host" ;;
esac
root=$(cd "$(dirname -- "$0")/.." && pwd)

if command -v sha256sum >/dev/null; then
	sha() { sha256sum "$1" | cut -d' ' -f1; }
else
	sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
fi

built=$("$root/scripts/build-bundle.sh") || fail "the bundle doesn't build"
bundle=$(printf '%s\n' "$built" | tail -n 1)
name=$(basename -- "$bundle")
case $name in
*[!A-Za-z0-9._-]*) fail "build-bundle.sh named the bundle $(quote "$name")" ;;
sidegate-dev-*-arm64.tar.gz) ;;
*) fail "build-bundle.sh named the bundle $name, not a development one" ;;
esac
[ -s "$bundle" ] || fail "$bundle is missing or empty"
sum=$(sha "$bundle")

dir=$(ssh -- "$host" 'umask 077 && mktemp -d /data/sidegate-dev.XXXXXX') || fail "can't make a staging directory in /data on $host"
# Only a directory mktemp could have made is one to remove later.
x='[A-Za-z0-9]'
case $dir in
/data/sidegate-dev.$x$x$x$x$x$x) ;;
*) fail "$host made the staging directory $(quote "$dir")" ;;
esac
unstage() { ssh -- "$host" "rm -rf -- $(quote "$dir")" || echo "deploy-dev: remove $dir on $host yourself" >&2; }
trap 'unstage' EXIT
trap 'exit 1' HUP INT TERM

scp -q -- "$bundle" "$host:$dir/$name" || fail "the bundle didn't copy to $host"

# From here the gateway removes the directory. Its shell ignores a hangup and a closed pipe, as sidegated
# does, so a dropped connection neither stops the upgrade nor skips the removal after it.
trap - EXIT HUP INT TERM
staged=$(quote "$dir/$name")
ssh -- "$host" "trap '' HUP PIPE
cd $(quote "$dir") || exit 1
if [ \"\$(sha256sum $staged)\" = $(quote "$sum  $dir/$name") ] && tar -xzf $staged sidegated; then
	./sidegated upgrade --bundle $staged --yes
	ended=\$?
else
	echo 'deploy-dev: the bundle arrived changed or does not unpack' >&2
	ended=1
fi
cd / && rm -rf -- $(quote "$dir")
exit \$ended" && ended=0 || ended=$?
case $ended in
0) echo "deploy-dev: $host runs $name" ;;
255) fail "the connection to $host failed; once no upgrade runs there, remove $dir if it's still there" ;;
*) fail "the upgrade on $host stopped; what it said is above" ;;
esac
