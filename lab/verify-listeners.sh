#!/usr/bin/env bash
# The VM's running services and networks stay untouched. All links die with the isolated namespaces.
source "$(dirname "$0")/lib.sh"
acquire_vm_lock
run_source
cd "$LAB_DIR/.."
source deploy/xray.pin
work=$(mktemp -d)
trap 'rm -rf "$work"; release_vm_lock' EXIT
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go test -c -tags lab -o "$work/runtime.test" ./internal/runtime
cat >"$work/run.sh" <<'CASE'
set -euo pipefail
mode=$1
unshare -n sleep 90 &
peer=$!
trap 'kill "$peer" 2>/dev/null || true' EXIT
for _ in {1..100}; do
  [[ /proc/self/ns/net -ef /proc/$peer/ns/net ]] || break
  sleep .01
done
other() { nsenter -t "$peer" -n ip "$@"; }
ip link set lo up
other link set lo up
ip link add br0 type bridge
ip addr add 192.168.51.1/24 dev br0
ip link set br0 up
ip link add lan0 type veth peer name client netns "$peer"
ip link set lan0 master br0
ip link set lan0 up
other addr add 192.168.51.2/24 dev client
other link set client up
ip link add wan0 type veth peer name web netns "$peer"
ip addr add 9.9.9.1/24 dev wan0
ip link set wan0 up
other addr add 9.9.9.9/24 dev web
other link set web up

if [ "$mode" = listeners ]; then
  # Zero TPROXY, raw, mangle, nat, ipset, wg or policy-routing state.
  SIDEGATE_LAB_PEER=$peer ./runtime.test -test.v -test.timeout 60s -test.run "^TestLANListenersLive$"
else
  # A local stand-in destination reached from the client through two marked TCP inbounds.
  ip addr add 9.9.9.10/32 dev lo
  other route add 9.9.9.10/32 via 192.168.51.1 dev client
  ip rule add fwmark 0x169 lookup 100
  ip route add local default dev lo table 100
  for n in 1 2; do
    iptables -t mangle -A PREROUTING -i br0 -p tcp --dport 500$n -j TPROXY --on-port 2400$n --on-ip 127.0.0.1 --tproxy-mark 0x169
  done
  SIDEGATE_LAB_PEER=$peer ./runtime.test -test.v -test.timeout 20s -test.run "^TestActivityLive$"
fi
CASE
COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$work" runtime.test run.sh -C "$LAB_DIR" listeners.py |
  vm_root bash -euc '
    work=$(mktemp -d)
    trap '\''rm -rf "$work"'\'' EXIT
    cd "$work"
    tar xf -
    export XRAY_BIN=/usr/local/bin/xray
    echo "$1  $XRAY_BIN" | sha256sum -c -
    unshare -n bash run.sh listeners
    unshare -n bash run.sh activity
  ' bash "$XRAY_SHA256"
