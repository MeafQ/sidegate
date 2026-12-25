# Sourced by the Mac-side scripts.
set -euo pipefail
LAB_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$LAB_DIR/names.sh"
LAB_PROFILE=${LAB_PROFILE:-5.4}
case "$LAB_PROFILE" in
  5.4|legacy) VM=${LAB_VM:-unifi-lab}; LIMA_YAML="$LAB_DIR/lima.yaml"; LAB_IPTABLES=legacy ;;
  6|6.8|nft)  VM=${LAB_VM:-unifi-lab-6}; LIMA_YAML="$LAB_DIR/lima-6.yaml"; LAB_IPTABLES=nft ;;
  *) echo "unknown LAB_PROFILE: $LAB_PROFILE (use 5.4 or 6)" >&2; exit 2 ;;
esac
# The name becomes a path that down.sh deletes. lab/.state/net is the Network Application lab's, in any
# case on the Mac's disk.
if ! [[ $VM =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || [[ $VM == [Nn][Ee][Tt] ]]; then
  echo "bad LAB_VM: $VM (use letters, digits, dots, dashes and underscores, but not net)" >&2
  exit 2
fi
STATE="$LAB_DIR/.state/$VM"
GUEST_DIR=/opt/unifi-lab

# Read before anything builds, since a long suite can outlive a commit.
LAB_STARTED=$(date +%F-%H%M%S)
LAB_COMMIT=$(git -C "$LAB_DIR" rev-parse HEAD)
LAB_TREE=clean; [ -z "$(git -C "$LAB_DIR/.." status --porcelain)" ] || LAB_TREE=dirty

vm() { limactl shell --workdir / "$VM" "$@"; }
vm_root() { vm sudo "$@"; }

vm_exists() { limactl list -q 2>/dev/null | grep -qx "$VM"; }
vm_running() { [ "$(limactl list --format '{{.Status}}' "$VM" 2>/dev/null)" = Running ]; }

# acquire_vm_lock takes $VM for this script until it exits, or ends the script if another has it. The
# lock is the Mac user's, as the VM is, so it holds across checkouts and VM reboots. A lock whose
# process is gone is taken over, and the start time tells that process from a later one with its PID.
# A signal ends the script only once its foreground command has, as bash holds a trap until then, so
# the lock outlasts what that command does to the VM. Without the traps bash 3.2 would release it at
# once. A script that sets its own EXIT trap calls release_vm_lock there.
acquire_vm_lock() {
  local dir=$HOME/.cache/sidegate-lab/locks
  mkdir -p "$dir"
  VM_LOCK=$dir/$VM
  # The guard makes reading, judging and replacing the lock one step.
  (
    lockf 9 || exit 1
    pid='' started='' holder=''
    if [ -f "$VM_LOCK" ]; then
      { read -r pid; read -r started; read -r holder; } <"$VM_LOCK" || true
      if [ -n "$started" ] && [ "$(process_started "$pid")" = "$started" ]; then
        echo "VM $VM is in use by $holder, PID $pid." >&2
        exit 1
      fi
      echo "taking over the lock on VM $VM left by ${holder:-an unknown script}, PID ${pid:-unknown}" >&2
    fi
    printf '%s\n' "$$" "$(process_started $$)" "$(basename "$0") in $(dirname "$LAB_DIR") since $(date '+%F %T')" >"$VM_LOCK"
  ) 9>>"$dir/.guard" || exit 1
  trap release_vm_lock EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

# release_vm_lock stops the script's background jobs, then lets the VM go.
release_vm_lock() {
  local running
  running=$(jobs -p)
  # shellcheck disable=SC2086
  [ -z "$running" ] || { kill $running; wait; } 2>/dev/null || true
  [ "$(head -1 "$VM_LOCK" 2>/dev/null)" != "$$" ] || rm -f "$VM_LOCK"
}

# In UTC, so two shells in different zones read the same start.
process_started() { TZ=UTC LC_ALL=C ps -o lstart= -p "$1" | xargs; }

# result_file prints where suite $1's report goes, $2 if the caller was given a path, and makes its
# directory.
result_file() {
  local out=${2:-$LAB_DIR/results/$1-$LAB_STARTED-$VM-${LAB_COMMIT:0:8}.md}
  mkdir -p "$(dirname "$out")"
  echo "$out"
}

# run_source is the line of a report that says what ran and where.
run_source() { echo "Commit $LAB_COMMIT ($LAB_TREE tree), VM \`$VM\`, profile $LAB_PROFILE."; }

# build_locked runs a command or function that writes or embeds what this checkout's builds share,
# cmd/sidegated/page and dist, one at a time, so two profiles can run from one checkout.
build_locked() {
  mkdir -p "$LAB_DIR/.state"
  (
    lockf -s -t 0 9 || { echo "waiting for another build in this checkout" >&2; lockf 9; } || exit 1
    "$@"
  ) 9>>"$LAB_DIR/.state/.build.lock"
}

build_labweb() {
  mkdir -p "$STATE"
  (cd "$LAB_DIR/labweb" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -o "$STATE/labweb" .)
}

sync_guest() {
  build_labweb
  COPYFILE_DISABLE=1 tar --no-xattrs -C "$LAB_DIR" -cf - names.sh unifi-login.sh provision.sh iproute2.sh topology.sh checks.sh runtime.sh control.sh page.sh -C "$STATE" labweb -C "$LAB_DIR/../internal/catalogue/testdata" acme-shape.json -C "$LAB_DIR/../deploy" xray.pin |
    vm_root sh -c "mkdir -p $GUEST_DIR && tar -C $GUEST_DIR -xf - && chmod +x $GUEST_DIR/*.sh $GUEST_DIR/labweb"
}

# page_install builds the page, the daemon and controllab, and copies them, the guest scripts and the nginx hook into the VM.
page_install() {
  local root
  root=$(cd "$LAB_DIR/.." && pwd)
  build_locked page_build
  sync_guest
  COPYFILE_DISABLE=1 tar --no-xattrs -C "$root/deploy/nginx" -cf - "$HOOK_NAME" | vm_root tar -C "$GUEST_DIR" -xf -
  COPYFILE_DISABLE=1 tar --no-xattrs -C "$STATE" -cf - "$DAEMON_BIN" controllab |
    vm_root sh -c "mkdir -p $LAB_HOME/current && tar -C $LAB_HOME/current -xf - &&
      ln -sfn /usr/local/bin/xray $LAB_HOME/current/xray"
}

page_build() {
  local root target
  root=$(cd "$LAB_DIR/.." && pwd)
  mkdir -p "$STATE"
  "$root/scripts/build-page.sh"
  for target in $DAEMON_BIN:./cmd/$DAEMON_BIN controllab:./lab/controllab; do
    (cd "$root" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -o "$STATE/${target%%:*}" "${target#*:}")
  done
}

# lifecycle_bundles builds the lifecycle suite's bundles on the Mac into $STATE/bundles: one and two
# by scripts/build-bundle.sh around one build of the page, and three and four with cores of their own,
# each this checkout's daemon built with a pin on its core. Three's core is the pinned Xray with bytes
# after its end, which still runs, and four's exits at once. bad-exit and bad-hang are checkout builds
# whose serve subcommand exits 3 or execs sleep 1000, while upgrade/recover are the real binary so
# each passes W12's daemon digest check. v0.0.1 and v0.0.2 are releases as a tag builds them, at the
# stand-in's address. v0.0.3 is one whose daemon hangs on serve (built the same way as bad-hang).
# v0.0.4 is one with three's core. Call it bare, as page_lab.
lifecycle_bundles() { build_locked lifecycle_build; }

lifecycle_build() {
  local root dir name core
  root=$(cd "$LAB_DIR/.." && pwd)
  rm -rf "$STATE/bundles"; mkdir -p "$STATE/bundles"
  [ -d "$root/web/node_modules" ] || (cd "$root/web" && npm ci --ignore-scripts --silent) >&2
  "$root/scripts/build-page.sh" >&2
  for name in one two; do
    cp "$(SKIP_PAGE_BUILD=1 "$root/scripts/build-bundle.sh" "$name")" "$STATE/bundles/$name.tar.gz"
  done
  for name in v0.0.1 v0.0.2; do
    cp "$(SKIP_PAGE_BUILD=1 "$root/scripts/build-bundle.sh" "$name" "$RELEASES")" "$STATE/bundles/"
  done
  # shellcheck source=/dev/null
  . "$root/deploy/xray.pin"
  for name in three four; do
    dir=$STATE/bundles/$name; core=$dir/xray
    mkdir -p "$dir"
    if [ "$name" = three ]; then
      { cat "$root/dist/xray-$XRAY_VERSION/xray"; printf '\nlab core three\n'; } >"$core"
    else
      printf '#!/bin/sh\nexit 1\n' >"$core"
    fi
    chmod 755 "$core"
    sed "s/^XRAY_SHA256=.*/XRAY_SHA256=$(shasum -a 256 "$core" | cut -d' ' -f1)/" "$root/deploy/xray.pin" >"$dir/xray.pin"
    printf '{"Replace":{"%s":"%s"}}' "$root/deploy/xray.pin" "$dir/xray.pin" >"$dir/overlay.json"
    (cd "$root" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -overlay "$dir/overlay.json" -trimpath -ldflags "-X main.version=$name" -o "$dir/$DAEMON_BIN" ./cmd/$DAEMON_BIN)
    COPYFILE_DISABLE=1 tar --no-xattrs -czf "$STATE/bundles/$name.tar.gz" -C "$dir" "$DAEMON_BIN" xray
  done
  for name in bad-exit bad-hang v0.0.3; do
    dir=$STATE/bundles/$name
    mkdir -p "$dir"
    if [ "$name" = bad-exit ]; then
      sed 's/return serve(ctx, \*dataDir)/os.Exit(3); return nil/' "$root/cmd/$DAEMON_BIN/main.go" >"$dir/main.go"
    else
      sed 's/return serve(ctx, \*dataDir)/return syscall.Exec("\/bin\/sleep", []string{"sleep", "1000"}, os.Environ())/' "$root/cmd/$DAEMON_BIN/main.go" >"$dir/main.go"
    fi
    printf '{"Replace":{"%s":"%s"}}' "$root/cmd/$DAEMON_BIN/main.go" "$dir/main.go" >"$dir/overlay.json"
    if [ "$name" = v0.0.3 ]; then
      (cd "$root" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -overlay "$dir/overlay.json" -trimpath -ldflags "-X main.version=v0.0.3 -X main.releases=$RELEASES" -o "$dir/$DAEMON_BIN" ./cmd/$DAEMON_BIN)
    else
      (cd "$root" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -overlay "$dir/overlay.json" -trimpath -ldflags "-X main.version=$name" -o "$dir/$DAEMON_BIN" ./cmd/$DAEMON_BIN)
    fi
    cp "$root/dist/xray-$XRAY_VERSION/xray" "$dir/xray"
    chmod 755 "$dir/$DAEMON_BIN" "$dir/xray"
    if [ "$name" = v0.0.3 ]; then
      COPYFILE_DISABLE=1 tar --no-xattrs -czf "$STATE/bundles/sidegate-v0.0.3-arm64.tar.gz" -C "$dir" "$DAEMON_BIN" xray
    else
      COPYFILE_DISABLE=1 tar --no-xattrs -czf "$STATE/bundles/$name.tar.gz" -C "$dir" "$DAEMON_BIN" xray
    fi
  done
  (cd "$root" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -o "$STATE/controllab" ./lab/controllab)
  dir=$STATE/bundles/three
  (cd "$root" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -overlay "$dir/overlay.json" -trimpath -ldflags "-X main.version=v0.0.4 -X main.releases=$RELEASES" -o "$dir/$DAEMON_BIN" ./cmd/$DAEMON_BIN)
  COPYFILE_DISABLE=1 tar --no-xattrs -czf "$STATE/bundles/sidegate-v0.0.4-arm64.tar.gz" -C "$dir" "$DAEMON_BIN" xray
}

# lifecycle_copy puts the guest scripts, controllab and the bundles lifecycle_bundles built in the VM,
# each bundle beside its own sidegated. release-files.sh writes the releases' files there, since it runs
# the bundle's own sidegated, and the Mac runs no linux/arm64. v0.0.4's takes three's pin.
lifecycle_copy() {
  local name
  sync_guest
  COPYFILE_DISABLE=1 tar --no-xattrs -C "$LAB_DIR" -cf - names.sh unifi-login.sh lifecycle.sh -C "$STATE" controllab | vm_root tar -C "$GUEST_DIR" -xf -
  for name in one two three four bad-exit bad-hang; do
    vm_root sh -c "mkdir -p $LIFECYCLE_WORK/$name && cat >$LIFECYCLE_WORK/$name.tar.gz && tar -C $LIFECYCLE_WORK/$name -xzf $LIFECYCLE_WORK/$name.tar.gz $DAEMON_BIN" <"$STATE/bundles/$name.tar.gz"
  done
  vm_root sh -c "cat >$LIFECYCLE_WORK/xray.pin" <"$LAB_DIR/../deploy/xray.pin"
  vm_root rm -rf "$LIFECYCLE_WORK/repo" "$LIFECYCLE_WORK/repo4" "$LIFECYCLE_WORK/release" "$LIFECYCLE_WORK/hang"
  COPYFILE_DISABLE=1 tar --no-xattrs -C "$LAB_DIR/.." -cf - scripts/release-files.sh scripts/release-version.sh deploy/xray.pin deploy/install.sh deploy/XRAY-LICENSE \
    -C "$STATE/bundles" sidegate-v0.0.1-arm64.tar.gz sidegate-v0.0.2-arm64.tar.gz sidegate-v0.0.3-arm64.tar.gz sidegate-v0.0.4-arm64.tar.gz |
    vm_root sh -c "mkdir -p $LIFECYCLE_WORK/repo $LIFECYCLE_WORK/release && tar -C $LIFECYCLE_WORK/repo -xf - && cp -R $LIFECYCLE_WORK/repo $LIFECYCLE_WORK/repo4"
  vm_root sh -c "cat >$LIFECYCLE_WORK/repo4/deploy/xray.pin" <"$STATE/bundles/three/xray.pin"
  for name in v0.0.1 v0.0.2 v0.0.3; do
    vm_root sh "$LIFECYCLE_WORK/repo/scripts/release-files.sh" "$name" "$RELEASES" "$LIFECYCLE_WORK/repo/sidegate-$name-arm64.tar.gz" "$LIFECYCLE_WORK/release/$name"
  done
  vm_root sh "$LIFECYCLE_WORK/repo4/scripts/release-files.sh" v0.0.4 "$RELEASES" "$LIFECYCLE_WORK/repo4/sidegate-v0.0.4-arm64.tar.gz" "$LIFECYCLE_WORK/release/v0.0.4"
}

# A subscription's name follows its provider's title, as the page adds it by URL alone.
feed_titles() {
  vm_root sh -c 'echo v2rayNG/ >/etc/unifi-lab/feeds/good.ua; echo Good >/etc/unifi-lab/feeds/good.title
    echo Bad >/etc/unifi-lab/feeds/bad.title; echo Acme >/etc/unifi-lab/feeds/acme.title'
}

# page_lab runs the page lab: the real daemon with the page in it, behind nginx, and the browser.
# $1 is the log, and $2 the browser's scenarios, comma-separated, with empty meaning all. The scenario
# update has a world of its own, after the others', and alone when it is the only one named.
# A failed check sets the caller's rc to 1, and a failed setup ends the run. Call it bare, since under
# || or if bash turns errexit off for the whole function.
page_lab() {
  local log=$1 only=$2 root shots
  root=$(cd "$LAB_DIR/.." && pwd)
  shots=$STATE/page
  mkdir -p "$STATE" "$shots"
  inner() { echo "--- $1 $(date +%T)" | tee -a "$log"; vm_root "$GUEST_DIR/$2" "${@:3}" 2>&1 | tee -a "$log" || rc=1; }
  [ "$only" = update ] || page_world
  case ",$only," in ,, | *,update,*) page_update ;; esac
}

# open_tunnel forwards a free port of the Mac's 127.0.0.1 to nginx in the VM, and sets tunnel_port and
# tunnel, ssh's PID. It fails unless that ssh is what listens on the port, since anything else there,
# such as the other VM's tunnel, would answer for this one.
open_tunnel() {
  tunnel_port=$(python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  ssh -F "${LIMA_HOME:-$HOME/.lima}/$VM/ssh.config" -N -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=15 \
    -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -L "127.0.0.1:$tunnel_port:127.0.0.1:8080" "lima-$VM" &
  tunnel=$!
  until lsof -nP -a -p "$tunnel" -iTCP:"$tunnel_port" -sTCP:LISTEN >/dev/null 2>&1; do
    kill -0 "$tunnel" 2>/dev/null || return 1
    sleep 0.2
  done
}

# with_tunnel runs a command that uses open_tunnel's tunnel, and gives its status. If the tunnel goes
# down first, it stops the command, by SIGKILL after 5 s, and fails. A function must exec its program,
# for the stop to reach it.
with_tunnel() {
  local user
  "$@" &
  user=$!
  while kill -0 "$user" && kill -0 "$tunnel"; do sleep 0.5; done 2>/dev/null
  if ! kill -0 "$tunnel" 2>/dev/null; then
    echo "FAIL: the tunnel to $VM's nginx went down" >&2
    kill "$user" 2>/dev/null || true
    for _ in {1..10}; do
      kill -0 "$user" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL "$user" 2>/dev/null || true
    wait "$user" 2>/dev/null || true
    return 1
  fi
  wait "$user"
}

# browser runs the page's scenarios against nginx in the VM, in $1's world.
browser() {
  local tunnel tunnel_port
  echo "--- browser, $1 $(date +%T)" | tee -a "$log"
  open_tunnel || { echo "FAIL browser: the tunnel to $VM's nginx didn't come up, so no scenario ran" | tee -a "$log"; rc=1; return 0; }
  with_tunnel scenarios "$1" 2>&1 | tee -a "$log" || rc=1
  kill "$tunnel" 2>/dev/null || true
}

scenarios() {
  cd "$root/web"
  LAB_WORLD="$1" LAB_VM="$VM" LAB_FEEDS="$FEEDS" LAB_PAGE_URL="http://127.0.0.1:$tunnel_port$BASE_PATH" LAB_SHOTS="$shots" LAB_ONLY="$only" GUEST_DIR="$GUEST_DIR" LAB_CORE_UNIT="$CORE_UNIT" exec node scripts/lab-page.mjs
}

page_world() {
  page_install
  inner setup control.sh setup
  feed_titles
  inner nginx page.sh nginx
  inner unifi page.sh unifi
  inner daemon page.sh daemon
  inner auth page.sh auth
  inner cache page.sh cache
  inner csrf page.sh csrf
  inner paste page.sh paste
  browser page
  inner status page.sh status
  inner secrets page.sh secrets
  inner teardown page.sh teardown
  inner control-teardown control.sh teardown
}

# page_update is the lifecycle suite's gateway, v0.0.1 installed by the one command and a slot that
# serves, with v0.0.2 published: the browser updates it through the page.
page_update() {
  lifecycle_bundles
  lifecycle_copy
  inner prepare lifecycle.sh prepare
  inner snapshot lifecycle.sh snapshot pre
  inner update-install lifecycle.sh update install
  inner configure lifecycle.sh configure
  inner connect lifecycle.sh connect
  inner offer lifecycle.sh offer
  browser update
  inner connect-again lifecycle.sh connect
  inner update-uninstall lifecycle.sh update uninstall
  inner lifecycle-teardown lifecycle.sh teardown
}
