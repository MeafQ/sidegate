#!/bin/sh
# Builds the one tarball a gateway needs: the daemon with the page in it, and the pinned
# Xray by digest. Usage: scripts/build-bundle.sh [VERSION [RELEASES]]. Prints the tarball's path.
# VERSION is a tag such as v0.1.0, or dev-<git describe> by default. RELEASES is the releases
# page the build trusts for updates, such as https://github.com/MeafQ/sidegate/releases.
# SKIP_PAGE_BUILD=1 takes the page scripts/build-page.sh last built, for a caller that builds several bundles.
# On the gateway: tar -xzf BUNDLE sidegated && mv sidegated sidegate && ./sidegate install --bundle BUNDLE
set -eu
cd "$(dirname -- "$0")/.."
. deploy/xray.pin
version=${1:-dev-$(git describe --always --dirty)}
releases=${2:-}
out=$PWD/dist
stage=$out/stage-$version
cache=$out/xray-$XRAY_VERSION
tarball=$out/sidegate-$version-arm64.tar.gz
mkdir -p "$out" "$cache"
rm -rf "$stage"
mkdir -p "$stage"

if command -v sha256sum >/dev/null; then
	sha() { sha256sum "$1" | cut -d' ' -f1; }
else
	sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
fi

if [ ! -f "$cache/xray" ] || [ "$(sha "$cache/xray")" != "$XRAY_SHA256" ]; then
	curl -fsSL -o "$cache/xray.zip" "https://github.com/XTLS/Xray-core/releases/download/$XRAY_VERSION/Xray-linux-arm64-v8a.zip"
	[ "$(sha "$cache/xray.zip")" = "$XRAY_ZIP_SHA256" ] || { echo "the Xray download doesn't match its pin" >&2; exit 1; }
	unzip -o -q "$cache/xray.zip" xray -d "$cache"
	[ "$(sha "$cache/xray")" = "$XRAY_SHA256" ] || { echo "the unpacked Xray doesn't match its pin" >&2; exit 1; }
fi
cp "$cache/xray" "$stage/xray"
chmod 755 "$stage/xray"

if [ "${SKIP_PAGE_BUILD:-}" = 1 ]; then
	page=cmd/sidegated/page
	unbuilt() { echo "SKIP_PAGE_BUILD=1, but $page has no $1; run scripts/build-page.sh first" >&2; exit 1; }
	file() { [ -f "$page/$1" ] && [ -s "$page/$1" ]; }
	file index.html || unbuilt index.html
	# Strip HTML comments, then list every <script src="...assets/*.js"> and every asset loaded by <script src> / <link href>.
	scripts=$(perl -0777 -ne 's/<!--.*?-->//gs; print "$1\n" while /<script\b[^>]*\bsrc="(?:[^"]*\/)?(assets\/[^"?#]+\.js)(?:[?#][^"]*)?"/gi' "$page/index.html")
	[ -n "$scripts" ] || unbuilt "script in index.html"
	assets=$(perl -0777 -ne 's/<!--.*?-->//gs; print "$1\n" while /<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)="(?:[^"]*\/)?(assets\/[^"?#]+\.(?:js|css))(?:[?#][^"]*)?"/gi' "$page/index.html")
	for f in $assets; do file "$f" || unbuilt "$f"; done
else
	[ -d web/node_modules ] || (cd web && npm ci --ignore-scripts --silent)
	scripts/build-page.sh >&2
fi
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags "-X main.version=$version -X main.releases=$releases" -o "$stage/sidegated" ./cmd/sidegated

COPYFILE_DISABLE=1 tar --no-xattrs -czf "$tarball" -C "$stage" sidegated xray 2>/dev/null ||
	COPYFILE_DISABLE=1 tar -czf "$tarball" -C "$stage" sidegated xray
rm -rf "$stage"
echo "$(sha "$tarball")  $(basename "$tarball")" >&2
echo "$tarball"
