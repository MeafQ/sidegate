#!/usr/bin/env bash
# Real host slot, production timers and two lab exits. Nothing here needs a UniFi account.
source "$(dirname "$0")/lib.sh"
vm_running || { echo "Run lab/up.sh first." >&2; exit 1; }
if pgrep -f 'lab/verify-(runtim[e]|contro[l]|datapat[h]|lifecycl[e]|pag[e])' >/dev/null; then
  echo "Another suite is using $VM." >&2
  exit 1
fi

# Never replace an installed gateway, the live page or a real UniFi OS unit.
vm_root bash -euc '
  test "$(hostname)" = lima-unifi-lab
  test ! -e /data/sidegate
  test ! -e /etc/systemd/system/unifi-core.service.d
  test "$(systemctl show -p LoadState --value unifi-core)" = not-found
  if getent group unifi-core || systemctl is-active -q lab-control lab-nginx sidegated; then exit 1; fi
' || { echo "Need an idle unifi-lab with no UniFi OS or installed gateway." >&2; exit 1; }

cd "$LAB_DIR/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go test -tags lab -c -o "$work/recovery.test" ./lab/controllab
page_install
mkdir -p "$LAB_DIR/results"
log="$LAB_DIR/results/recovery-$(date +%F).md"
{
  echo "# UniFi OS exit recovery in Lima, $(date '+%F %T %Z')"
  echo
  echo 'The login, UniFi OS and management service are stand-ins. The gateway runs sidegated, nginx and Xray.'
  echo
  echo '```'
} >"$log"

# The guest owns cleanup even if this terminal disconnects. The extra nginx
# addresses are reachable only by the VM's existing LAN and WireGuard peer.
COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$work" recovery.test |
  vm_root bash -euc '
    cd /opt/unifi-lab
    source ./names.sh
    test "$(hostname)" = lima-unifi-lab
    run=$(mktemp -d)
    unit=/run/systemd/system/unifi-core.service
    drop=/etc/systemd/system/unifi-core.service.d
    conf=/etc/unifi-lab/http/nginx.conf
    redirect=(ip netns exec web iptables -t nat)
    mapping=(PREROUTING -p tcp -d 11.0.0.80 --dport 8883 -j REDIRECT --to-ports 443)
    cleanup() {
      rc=$?
      set +e
      ./page.sh teardown || rc=1
      ./control.sh teardown || rc=1
      if [ -f "$run/nginx.conf" ]; then cp "$run/nginx.conf" "$conf" || rc=1; fi
      if [ -f "$run/redirect" ]; then "${redirect[@]}" -D "${mapping[@]}" || rc=1; fi
      if [ -f "$run/route" ]; then ip route del 10.99.0.1/32 dev wgclt3 || rc=1; fi
      if [ -f "$run/group" ]; then
        systemctl stop unifi-core
        rm -f "$unit" "$drop/90-sidegate.conf"
        rmdir "$drop" 2>/dev/null || true
        systemctl daemon-reload || rc=1
        groupdel unifi-core || rc=1
      fi
      rm -rf "$run"
      test -z "$(ip rule show pref 98)" || rc=1
      exit "$rc"
    }
    trap cleanup EXIT
    trap "exit 130" INT TERM HUP
    tar xf - -C "$run"
    ./control.sh setup
    ./page.sh nginx
    ./page.sh unifi
    groupadd --system unifi-core
    touch "$run/group"
    printf "%s\n" "[Service]" "ExecStart=/usr/bin/sleep infinity" >"$unit"
    systemctl daemon-reload
    systemctl start unifi-core
    ip route add 10.99.0.1/32 dev wgclt3
    touch "$run/route"
    cp "$conf" "$run/nginx.conf"
    sed -i "/listen 127.0.0.1:8080;/a\\    listen 10.99.0.2:8080;\\n    listen 192.168.1.1:8080;" "$conf"
    nginx -t -c "$conf"
    systemctl kill --kill-who=main -s HUP lab-nginx
    "${redirect[@]}" -A "${mapping[@]}"
    touch "$run/redirect"
    ./page.sh daemon
    # wgclt3 may still be waiting for its first keepalive. Initiate from
    # the side that knows the endpoint and wait for nginx to reload.
    ping -q -c 1 -W 2 10.99.0.1 >/dev/null || true
    code=
    for _ in {1..35}; do
      code=$(ip netns exec wgsrv curl --noproxy "*" -s -m 2 -o /dev/null -w "%{http_code}" http://10.99.0.2:8080/sidegate/api/state) || true
      if [ "$code" = 401 ]; then break; fi
      sleep 0.5
    done
    test "$code" = 401 || { echo "Gateway login unavailable from lab peer ($code)"; exit 1; }
    SIDEGATE_RECOVERY_LAB=1 "$run/recovery.test" -test.v -test.timeout 20m -test.run "^TestManagementRecovery$"
  ' 2>&1 | tee -a "$log"
echo '```' >>"$log"
echo "results: $log"
