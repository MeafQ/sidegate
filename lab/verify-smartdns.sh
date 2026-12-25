#!/usr/bin/env bash
# Each test gets a fresh gateway, two LANs and an isolated WAN.
source "$(dirname "$0")/lib.sh"
cd "$LAB_DIR/.."
source deploy/xray.pin
acquire_vm_lock
vm_running || { echo "VM $VM is not running. Run lab/up.sh first." >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"; release_vm_lock' EXIT
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go test -c -tags lab -o "$work/runtime.test" ./internal/runtime
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 build_locked go build -o "$work/sidegated" ./cmd/sidegated

cat >"$work/gateway.sh" <<'GATEWAY'
set -euo pipefail
# /sys/class/net and the kernel readback must describe the same gateway.
mount -t sysfs -o ro sysfs /sys
ip link set lo up
# Match real UniFi OS (Tailscale / WAN failover): src_valid_mark=1 with
# accept_local=0 and loose RPF on LAN bridges.
sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.src_valid_mark=1 net.ipv6.conf.all.forwarding=1 net.ipv6.conf.default.accept_dad=0

peers=()
cleanup() {
  for pid in "${peers[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait
}
trap cleanup EXIT
for name in PEER PEER2 WAN; do
  unshare -n sleep 180 &
  pid=$!
  peers+=("$pid")
  for i in {1..100}; do
    [[ /proc/self/ns/net -ef /proc/$pid/ns/net ]] || break
    sleep .01
  done
  [[ ! /proc/self/ns/net -ef /proc/$pid/ns/net ]]
  export "SIDEGATE_SMART_DNS_$name=$pid"
  nsenter -t "$pid" -n ip link set lo up
done

lan() {
  local vlan=$1 pid=$2
  ip link add "br$vlan" type bridge
  ip addr add "192.168.$vlan.1/24" dev "br$vlan"
  ip -6 addr add "fd$vlan::1/64" dev "br$vlan" nodad
  ip link set "br$vlan" up
  sysctl -qw "net.ipv4.conf.br$vlan.rp_filter=2" "net.ipv4.conf.br$vlan.accept_local=0"
  ip link add "lan$vlan" type veth peer name client netns "$pid"
  ip link set "lan$vlan" master "br$vlan"
  ip link set "lan$vlan" up
  nsenter -t "$pid" -n ip addr add "192.168.$vlan.2/24" dev client
  nsenter -t "$pid" -n ip -6 addr add "fd$vlan::2/64" dev client nodad
  nsenter -t "$pid" -n ip link set client up
  nsenter -t "$pid" -n ip route add default via "192.168.$vlan.1"
  nsenter -t "$pid" -n ip -6 route add default via "fd$vlan::1"
}
lan 20 "$SIDEGATE_SMART_DNS_PEER"
lan 21 "$SIDEGATE_SMART_DNS_PEER2"

# A real default route makes the leak check meaningful even with no Internet link.
wan() { nsenter -t "$SIDEGATE_SMART_DNS_WAN" -n ip "$@"; }
ip link add wan0 type veth peer name web netns "$SIDEGATE_SMART_DNS_WAN"
ip addr add 11.0.0.1/24 dev wan0
ip -6 addr add fd30::1/64 dev wan0 nodad
ip link set wan0 up
wan addr add 11.0.0.10/24 dev web
wan -6 addr add fd30::10/64 dev web nodad
wan link set web up
wan route add 192.168.0.0/16 via 11.0.0.1
wan -6 route add fd00::/8 via fd30::1
ip route add default via 11.0.0.10
ip -6 route add default via fd30::10

./runtime.test -test.v -test.timeout 120s -test.run "^$1$" | tee "$1.log"
grep -q "^--- PASS: $1 " "$1.log"
GATEWAY

# PID 1 stays outside the gateway. Private mounts contain the run dirs, xtables
# lock and sockets. Namespace exit also reaps children left by a test timeout.
rc=0
COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$work" runtime.test sidegated gateway.sh |
  vm_root unshare --net --pid --fork --kill-child --mount-proc bash -euc '
    [ "$(uname -m)" = aarch64 ] || { echo "Need an ARM64 Linux guest." >&2; exit 1; }
    export XRAY_BIN=/usr/local/bin/xray
    echo "$1  $XRAY_BIN" | sha256sum -c -
    mount -t tmpfs tmpfs /run
    mount -t tmpfs tmpfs /tmp
    work=$(mktemp -d)
    trap '\''rm -rf "$work"'\'' EXIT
    cd "$work"
    tar xf -
    tests=$(./runtime.test -test.list "^Test(SmartDNS.*|ListenerMultiBridge|VPNClientRefusal)Live$")
    for required in TestSmartDNSSharedBridgeLive TestSmartDNSIPSetLive TestSmartDNSUDPLive TestSmartDNSMultiBridgeSamePortLive TestSmartDNSMixedBridgeIPv6Live TestListenerMultiBridgeLive TestSmartDNSPortForwardLive TestSmartDNSWANGuardLive TestSmartDNSWholeBridgeLive TestSmartDNSHalfCloseLive TestVPNClientRefusalLive; do
      grep -Fxq "$required" <<<"$tests" || { echo "Missing $required" >&2; exit 1; }
    done
    rc=0
    for test in $tests; do
      unshare --net --mount bash gateway.sh "$test" || rc=1
    done
    exit "$rc"
  ' bash "$XRAY_SHA256" 2>&1 | tee "$work/log" || rc=$?

out=$(result_file smartdns "${SMART_DNS_RESULTS:-}")
{
  echo "# Smart DNS in the lab, $(date '+%F %T %Z')"
  echo
  run_source
  echo "Produced by \`lab/verify-smartdns.sh\` on $(sysctl -n machdep.cpu.brand_string), Lima $(limactl --version | awk '{print $3}') vz VM with $(vm nproc) vCPUs."
  echo "Guest runs $(vm uname -mr), $(vm_root iptables --version), Xray $XRAY_VERSION."
  echo
  echo '## Verify output'
  echo
  echo '```'
  cat "$work/log"
  echo '```'
} >"$out"
echo "results: $out"
[ "$rc" -eq 0 ] && echo "ALL PASS" || echo "SOME CHECKS FAILED"
exit "$rc"
