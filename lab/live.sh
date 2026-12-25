#!/usr/bin/env bash
# Starts the real daemon with the page in the VM, on the controller lab's stand-in servers as the
# page lab has it, and serves it on a LAN address of the Mac with the stand-in login until Ctrl-C.
# Each start begins with the state the last one left, kept through any lab suite run in between,
# and --fresh begins with none. --real-targets leaves the lab's probe and baseline targets out of
# the bootstrap, so the daemon checks servers against its built-in public test pages and a real
# subscription can be tried. Usage:
#   lab/live.sh [--fresh] [--real-targets] LAN_IP [PORT]   # PORT defaults to 5465
source "$(dirname "$0")/lib.sh"

real=0 fresh=
while :; do
  case "${1:-}" in
    --real-targets) real=1; shift ;;
    --fresh) fresh=fresh; shift ;;
    *) break ;;
  esac
done
lan=${1:-}
port=${2:-5465}
[ -n "$lan" ] || { sed -n '2,8p' "$0" | cut -c3-; exit 2; }
acquire_vm_lock
vm_running || { echo "VM $VM is not running. Run lab/up.sh first." >&2; exit 1; }

page_install
vm_root "$GUEST_DIR/control.sh" setup
vm_root "$GUEST_DIR/control.sh" live $fresh
feed_titles
if [ "$real" = 1 ]; then
  vm_root sh -c "b=$LAB_HOME/$BOOTSTRAP"'; jq "del(.probeTargets, .baselineTargets)" $b >$b.new && mv $b.new $b'
fi
for s in nginx unifi daemon auth; do
  echo "--- $s"
  vm_root "$GUEST_DIR/page.sh" "$s"
done

open_tunnel || { echo "the tunnel to $VM's nginx didn't come up" >&2; exit 1; }
targets=lab; [ "$real" = 1 ] && targets="built-in public"
echo "serving http://$lan:$port$BASE_PATH with $targets test pages until Ctrl-C"
# In the background, so a signal reaches the lock's traps at once and they stop it and the tunnel.
python3 -I "$LAB_DIR/live-proxy.py" "$lan" "$port" "$tunnel_port" "${BASE_PATH%/}" &
proxy=$!
wait "$proxy"
