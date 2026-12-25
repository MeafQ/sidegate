#!/usr/bin/env bash
# Creates or starts a lab VM and provisions it.
# Default: LAB_PROFILE=5.4 (Ubuntu 20.04 arm64, kernel 5.4, iptables-legacy).
# Pass "6" or LAB_PROFILE=6 for Ubuntu 24.04 arm64 (kernel 6.x, iptables-nft).
if [ $# -ge 1 ]; then
  export LAB_PROFILE="$1"
fi
source "$(dirname "$0")/lib.sh"
acquire_vm_lock

if ! vm_exists; then
  limactl create --name="$VM" --tty=false "$LIMA_YAML"
fi
vm_running || limactl start --tty=false "$VM"

kernel=$(vm uname -r)
case "$LAB_PROFILE:$kernel" in
  5.4:5.4.*|legacy:5.4.*) echo "kernel $kernel ($VM, iptables-legacy)" ;;
  6:6.*|6.8:6.*|nft:6.*)  echo "kernel $kernel ($VM, iptables-nft)" ;;
  *) echo "FAIL: kernel $kernel does not match LAB_PROFILE=$LAB_PROFILE" >&2; exit 1 ;;
esac

sync_guest
vm_root env LAB_IPTABLES="$LAB_IPTABLES" "$GUEST_DIR/provision.sh"
