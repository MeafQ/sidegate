#!/usr/bin/env bash
# Deletes the VM and this checkout's builds for it. Refuses while a suite is using the VM, unless
# given --force.
source "$(dirname "$0")/lib.sh"
case "$*" in
  '') acquire_vm_lock ;;
  --force) ;;
  *) echo "usage: lab/down.sh [--force]" >&2; exit 2 ;;
esac
vm_exists && limactl delete --force "$VM"
rm -rf "$STATE"
