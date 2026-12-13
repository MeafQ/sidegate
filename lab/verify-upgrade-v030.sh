#!/usr/bin/env bash
# Real upgrades from the tagged v0.3.0 release to this checkout, in the unifi-lab VM. Builds v0.3.0's
# bundle from its tag with its own scripts, and v0.4.0, v0.4.0-rc.1 and a v0.4.1 whose serve exits 3
# from this checkout, all trusting the stand-in release server. release-files.sh writes each release's
# files in the VM: v0.3.0's from the tag, the others from this checkout. Then, each time on a v0.3.0
# installed by its one command with a slot that serves on schema 21:
#   1. v0.3.0's own update --yes to the broken v0.4.1 rolls back to v0.3.0 on schema 21, still serving.
#   2. An open v0.3.0 Settings tab updates to v0.4.0 and reloads onto it with no page error or schema
#      rejection; v0.4.0 runs schema 24, links the sidegate command and serves.
#   3. v0.3.0 offers no candidate; v0.4.0-rc.1's one command refuses, keeps its checked bundle and prints
#      the upgrade command, which takes the gateway to v0.4.0-rc.1 on schema 24, serving.
# Ends with an uninstall that leaves nothing. Writes lab/results/upgrade-v030-<date>.md and exits
# non-zero if any check fails. Refuses to run beside another suite.
source "$(dirname "$0")/lib.sh"

vm_running || { echo "VM $VM is not running. Run lab/up.sh first." >&2; exit 1; }
# Matched by PID, not by pattern, so this run never counts as another. The subshell that ran pgrep shares
# this run's command line, and is gone by the time its PID is read.
for pid in $(pgrep -f 'lab/verify-' || true); do
  [ "$pid" != "$$" ] && [ "$pid" != "$PPID" ] && kill -0 "$pid" 2>/dev/null || continue
  echo "Another lab suite is using VM $VM ($(ps -o args= -p "$pid")). This script would break that run." >&2
  exit 1
done
ROOT=$(cd "$LAB_DIR/.." && pwd)
FROM=v0.3.0
BUNDLES=$STATE/upgrade-v030
UPG=/var/lib/unifi-lab/upgrade-v030
git -C "$ROOT" rev-parse -q --verify "$FROM^{commit}" >/dev/null || { echo "This clone has no tag $FROM." >&2; exit 1; }

log=$(mktemp)
rc=0
tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/sidegate-$FROM.XXXXXX")
tmpwt=$tmpdir/wt
TUNNEL=
cleanup() {
  [ -z "$TUNNEL" ] || kill "$TUNNEL" 2>/dev/null || true
  # The link alone, never what it points at.
  if [ -L "$tmpwt/web/node_modules" ]; then rm -f "$tmpwt/web/node_modules"; fi
  if [ -e "$tmpwt" ]; then git -C "$ROOT" worktree remove --force "$tmpwt" || true; fi
  git -C "$ROOT" worktree prune || true
  rm -rf "$tmpdir" "$log"
}
trap cleanup EXIT

say() { echo "$*" | tee -a "$log"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

# seed_core puts the pinned Xray this checkout's dist already holds where $1's build-bundle.sh looks
# for it, checked against $1's own pin. With none cached, build-bundle.sh downloads it.
seed_core() {
  local tree=$1 version digest cached
  read -r version digest < <(. "$tree/deploy/xray.pin" && echo "$XRAY_VERSION $XRAY_SHA256")
  cached=$ROOT/dist/xray-$version/xray
  [ -f "$cached" ] || return 0
  [ "$(sha "$cached")" = "$digest" ] || { echo "$cached isn't Xray $version as $tree/deploy/xray.pin has it" >&2; exit 1; }
  [ "$tree" = "$ROOT" ] && return 0
  mkdir -p "$tree/dist/xray-$version"
  cp "$cached" "$tree/dist/xray-$version/xray"
}

build_bundles() {
  local tag dir
  rm -rf "$BUNDLES"; mkdir -p "$BUNDLES/shots"

  say "--- build $FROM from its tag $(date +%T)"
  git -C "$ROOT" worktree add --detach "$tmpwt" "$FROM" >/dev/null
  seed_core "$tmpwt"
  # One lockfile is one install: the checkout's node_modules serves the tag's page build.
  if cmp -s "$tmpwt/web/package-lock.json" "$ROOT/web/package-lock.json" && [ -d "$ROOT/web/node_modules" ]; then
    ln -s "$ROOT/web/node_modules" "$tmpwt/web/node_modules"
  else
    (cd "$tmpwt/web" && npm ci --silent --no-audit --no-fund)
  fi
  mv "$("$tmpwt/scripts/build-bundle.sh" "$FROM" "$RELEASES")" "$BUNDLES/"
  say "PASS build: $FROM's bundle from tag $FROM ($(git -C "$ROOT" rev-parse --short "$FROM^{commit}")), sha256 $(sha "$BUNDLES/sidegate-$FROM-arm64.tar.gz")"

  say "--- build this checkout's releases $(date +%T)"
  seed_core "$ROOT"
  for tag in v0.4.0 v0.4.0-rc.1; do
    mv "$("$ROOT/scripts/build-bundle.sh" "$tag" "$RELEASES")" "$BUNDLES/"
    say "PASS build: $tag's bundle, sha256 $(sha "$BUNDLES/sidegate-$tag-arm64.tar.gz")"
  done
  # v0.4.1's serve exits 3, as lib.sh's bad-exit: its upgrade and recover are the real ones. The page
  # the last build-bundle.sh built is the one it embeds.
  . "$ROOT/deploy/xray.pin"
  dir=$BUNDLES/v0.4.1; mkdir -p "$dir"
  sed 's/return serve(ctx, \*dataDir)/os.Exit(3); return nil/' "$ROOT/cmd/$DAEMON_BIN/main.go" >"$dir/main.go"
  grep -q 'os.Exit(3); return nil' "$dir/main.go" || { echo "cmd/$DAEMON_BIN/main.go no longer has serve's line to break" >&2; exit 1; }
  printf '{"Replace":{"%s":"%s"}}' "$ROOT/cmd/$DAEMON_BIN/main.go" "$dir/main.go" >"$dir/overlay.json"
  (cd "$ROOT" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -overlay "$dir/overlay.json" -trimpath -ldflags "-X main.version=v0.4.1 -X main.releases=$RELEASES" -o "$dir/$DAEMON_BIN" ./cmd/$DAEMON_BIN)
  cp "$ROOT/dist/xray-$XRAY_VERSION/xray" "$dir/xray"
  chmod 755 "$dir/$DAEMON_BIN" "$dir/xray"
  COPYFILE_DISABLE=1 tar --no-xattrs -czf "$BUNDLES/sidegate-v0.4.1-arm64.tar.gz" -C "$dir" "$DAEMON_BIN" xray
  say "PASS build: v0.4.1's bundle, whose serve exits 3, sha256 $(sha "$BUNDLES/sidegate-v0.4.1-arm64.tar.gz")"
}

# The guest's half: lifecycle.sh's helpers, and the steps this suite adds to them.
guest_script() {
  cat <<'GUEST'
#!/usr/bin/env bash
# Written by lab/verify-upgrade-v030.sh. Runs as root in the VM, one step per call, on lifecycle.sh's
# helpers and paths. Usage: upgrade-v030.sh <install|rollback|offer|landed|reinstall|candidate|finish|gone>
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# Everything lifecycle.sh defines, without the dispatch that ends it. Its own $(dirname "$0") is here.
helpers=$(mktemp)
sed '/^declare -F "step_\$STEP"/,$d' "$here/lifecycle.sh" >"$helpers"
source "$helpers"
rm -f "$helpers"
declare -F step_connect step_status compare_with_pre write_bootstrap paste_command post_update release_now >/dev/null ||
  { echo "lifecycle.sh's helpers didn't load" >&2; exit 2; }

UPG=/var/lib/unifi-lab/upgrade-v030
OUT=$WORK/upgrade-v030.out

# Serves these releases and no other, from the files release-files.sh wrote for this suite.
publish() {
  local tag
  rm -rf -- "$RELEASE_DIR"
  for tag; do
    mkdir -p "$RELEASE_DIR/$tag"
    cp "$UPG/release/$tag/files/"* "$RELEASE_DIR/$tag/"
  done
}
# Each release's own install.sh: v0.3.0's notes name latest's, which a candidate never is.
pinned_command() { printf "curl --proto '=https' --tlsv1.2 -fsSL %s/download/%s/install.sh | sh" "$RELEASES" "$1"; }
latest_is() { expect "the latest release the stand-in names" "$(curl -s -L -m 10 "$RELEASES/latest/download/sidegate.json" | jq -r .version)" "$1"; }
schema() {
  python3 - "$DATA/$STATE_DB" <<'PY'
import sqlite3, sys
print(sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True).execute("PRAGMA user_version").fetchone()[0])
PY
}
expect_schema() { expect "state.db's PRAGMA user_version" "$(schema 2>&1)" "$1"; }
outcome_said() { [ "$(update_field .last.outcome)" = "$1" ]; }
command_linked() { [ "$(readlink "$COMMAND")" = "$DATA/current/$DAEMON_BIN" ]; }
uninstall_purge() {
  local out; out=$("$COMMAND" uninstall --purge --yes 2>&1); expect "sidegate uninstall --purge --yes exits" "$?" 0
  echo "$out" | tail -3 | cut -c1-200 | indent
  [ ! -e "$DATA" ] && pass "$DATA is gone" || fail "$DATA is left: $(ls -A "$DATA" | xargs)"
  [ ! -L "$COMMAND" ] && pass "the sidegate command is gone" || fail "the sidegate command stayed"
}
# A release this checkout built, landed: its schema, its command, its status, and the slot serving.
expect_current() {
  expect_version "$1"
  expect_schema 24
  wait_for "the sidegate command links the current release" 30 command_linked
  expect "the version the sidegate command says" "$("$COMMAND" version 2>&1 | head -1)" "$1"
  step_status
  wait_for "the slot serves" 120 slot_ready
  wait_for "a LAN client's traffic exits through the slot" 40 through_slot
}

# v0.3.0's slot takes no ingress, which v0.4 added: this is its own lifecycle.sh's configure.
configure_v030() {
  expect "a source through the hook" "$(mutate PUT sources/good lab-source-1 'If-None-Match: *' "$(jq -n --arg url "$FEED" '{name: "good", origin: {kind: "remote", url: $url, userAgent: "Happ/3.0.0", refreshEverySeconds: 3600, paused: false}}')")" 200
  wait_for "its servers arrive" 40 servers_present
  expect "a group through the hook" "$(mutate PUT groups/lab-eu lab-group-1 'If-None-Match: *' '{"name":"EU","members":{"sources":{"not":false,"values":[]},"countries":{"not":false,"values":["DE"]},"protocols":{"not":false,"values":[]},"include":"","exclude":"","box":null},"ticked":[]}')" 200
  expect "a slot through the hook, with no ingress" "$(mutate PUT slots/eu lab-slot-1 'If-None-Match: *' '{"name":"EU","exit":{"kind":"group","group":"lab-eu"}}')" 200
  wait_for "the slot opens" 90 slot_ready
}

# v0.3.0 by its one command, with a source, a group and a slot UniFi's VPN Client uses.
up_install() {
  [ ! -e "$DATA" ] && pass "no sidegate is on this gateway" || { fail "$DATA is there, so this proves nothing"; return; }
  write_bootstrap
  publish v0.3.0
  latest_is v0.3.0
  paste_command "$(pinned_command v0.3.0)"; expect "v0.3.0's one command exits" "$?" 0
  grep '^[A-Z]\|^sidegate' "$TERMINAL" | cut -c1-160 | indent
  expect_showed "Installed. Open https://<this gateway>/sidegate/"
  expect_no_staging
  expect_version v0.3.0
  wait_for "the signed-in page says v0.3.0" 30 serves_version v0.3.0 || return
  configure_v030
  step_connect
  expect_schema 21
}

# v0.3.0's own update --yes takes the gateway to v0.4.1, whose daemon never serves, and puts it back.
up_rollback() {
  local status
  publish v0.3.0 v0.4.1
  latest_is v0.4.1
  ONE_RELEASE=$(release_now)
  expect "a check through v0.3.0's page" "$(post_update update/check '{"auto": false}') $(answered .offered.version)" "200 v0.4.1"
  "$DATA/current/$DAEMON_BIN" update --yes >"$OUT" 2>&1; status=$?
  [ "$status" -ne 0 ] && pass "v0.3.0's update --yes to the broken v0.4.1 exits $status" || fail "v0.3.0's update --yes to the broken v0.4.1 exits 0"
  tail -5 "$OUT" | cut -c1-200 | indent
  wait_for "the job is gone, collected" 180 job_gone
  wait_for "the signed-in page says v0.3.0" 60 serves_version v0.3.0
  expect_version v0.3.0
  expect "the release" "$(release_now)" "$ONE_RELEASE"
  wait_for "the update says rolledBack" 30 outcome_said rolledBack
  update_field .last.message | cut -c1-200 | indent
  wait_for "the journal is gone" 30 journal_gone
  expect_schema 21
  wait_for "the slot serves" 120 slot_ready
  wait_for "a LAN client's traffic exits through the slot" 40 through_slot
}

# v0.4.0 is the latest, and v0.3.0 offers it to the tab the browser opens.
up_offer() {
  publish v0.3.0 v0.4.0
  latest_is v0.4.0
  expect "a check through v0.3.0's page" "$(post_update update/check '{"auto": false}') $(answered .offered.version)" "200 v0.4.0"
  expect "the version the page says" "$(session_version)" v0.3.0
}

# After the browser's press.
up_landed() {
  wait_for "the job is gone, collected" 180 job_gone
  wait_for "the signed-in page says v0.4.0" 60 serves_version v0.4.0
  wait_for "the update says landed" 30 outcome_said landed
  expect_current v0.4.0
}

# Back to v0.3.0 on schema 21, from nothing.
up_reinstall() {
  uninstall_purge
  compare_with_pre after-v040
  rm -rf -- "$RELEASE_DIR"
  up_install
}

# v0.3.0 doesn't see candidates. The candidate's one command keeps its checked bundle and prints the
# upgrade, which lands.
up_candidate() {
  local work want got status bundle=sidegate-v0.4.0-rc.1-arm64.tar.gz
  publish v0.3.0 v0.4.0-rc.1
  latest_is v0.3.0
  expect "v0.3.0's check through the page, with only a candidate above it" "$(post_update update/check '{"auto": false}') $(answered .offered)" "200 null"
  ONE_RELEASE=$(release_now)
  paste_command "$(pinned_command v0.4.0-rc.1)"; expect "v0.4.0-rc.1's one command over v0.3.0 exits" "$?" 1
  grep "^sidegate\|^'" "$TERMINAL" | cut -c1-240 | indent
  expect_showed "sidegate v0.3.0 is installed, and this is v0.4.0-rc.1."
  work=$(staging)
  expect "the staging directories it keeps" "$(grep -c . <<<"$work")" 1
  [ -x "$work/sidegate" ] && [ -f "$work/$bundle" ] && pass "it keeps the checked bundle and its own sidegate in $work" || fail "it keeps: $(ls -A "$work" 2>&1 | xargs)"
  expect_showed "sidegate: install changed nothing. To switch to v0.4.0-rc.1 from the checked bundle kept in $work, run:"
  want="'$work/sidegate' upgrade --bundle '$work/$bundle' --yes && rm -rf '$work'"
  got=$(grep -F "' upgrade --bundle '" "$TERMINAL" | tail -1)
  expect "the command it prints" "$got" "$want"
  expect_version v0.3.0
  expect "the release" "$(release_now)" "$ONE_RELEASE"
  expect "the version the page says" "$(session_version)" v0.3.0
  [ "$got" = "$want" ] || return
  bash -c "$got" >"$OUT" 2>&1; status=$?
  expect "the printed command exits" "$status" 0
  tail -5 "$OUT" | cut -c1-200 | indent
  [ ! -e "$work" ] && pass "it removed $work" || fail "$work is left: $(ls -A "$work" | xargs)"
  expect_no_staging
  wait_for "the signed-in page says v0.4.0-rc.1" 60 serves_version v0.4.0-rc.1
  expect_current v0.4.0-rc.1
}

up_finish() {
  uninstall_purge
  expect_no_staging
  compare_with_pre after-candidate
  rm -rf -- "$RELEASE_DIR"
}

# After lifecycle.sh teardown.
up_gone() {
  local left
  [ ! -e "$DATA" ] && pass "$DATA is gone" || fail "$DATA is left"
  left=$(ls -d /data/sidegate-install.* 2>/dev/null)
  [ -z "$left" ] && pass "no staging is left" || fail "staging is left: $(echo "$left" | xargs)"
  [ ! -e "$COMMAND" ] && [ ! -L "$COMMAND" ] && pass "$COMMAND is gone" || fail "$COMMAND is left"
  rm -rf -- "$UPG"
  [ ! -e "$UPG" ] && pass "this suite's releases are gone" || fail "$UPG is left"
}

declare -F "up_$STEP" >/dev/null || { echo "unknown step: $STEP" >&2; exit 2; }
"up_$STEP" "$@"
[ "$fails" -eq 0 ]
GUEST
}

# The browser's half: v0.3.0's Settings, open in a tab, updates the gateway to v0.4.0 and reloads onto it.
browser_script() {
  cat <<'JS'
import { createRequire } from "node:module"
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM)("playwright-core")

const URL_ = process.env.LAB_PAGE_URL
const SHOTS = process.env.LAB_SHOTS
const FROM = process.env.FROM_VERSION
const TO = process.env.TO_VERSION

let failed = 0
const pass = (what) => console.log(`PASS browser: ${what}`)
const fail = (what) => { failed++; console.log(`FAIL browser: ${what}`) }
const check = (ok, what) => (ok ? pass(what) : fail(what))
const listed = (items) => (items.length ? `: ${items.slice(0, 5).join(" | ")}` : "")

// What a restart provokes on its own: nginx's 502 while no daemon answers, and the stream it cuts.
const PROVOKED = /\b(401|502|503|504)\b|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_(REFUSED|RESET|CLOSED)|ERR_EMPTY_RESPONSE/
// The page's api.ts says this when an answer fails its zod schema.
const SCHEMA = /doesn't match the page's schema|ZodError|invalid_type|invalid_union|invalid_value|unrecognized_keys/i
let stage = `${FROM}'s page`
const errors = { page: [], schema: [], console: [] }

const browser = await chromium.launch({ channel: "chromium" })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "en-US" })
await context.addCookies([{ name: "UNIFI_TOKEN", value: "lab-login", url: URL_ }])
const page = await context.newPage()
page.setDefaultTimeout(20_000)
page.on("pageerror", (e) => errors.page.push(`${stage}: ${e.message.split("\n")[0]}`))
page.on("console", (m) => {
  const text = m.text()
  if (SCHEMA.test(text)) errors.schema.push(`${stage}: ${text.split("\n").slice(0, 3).join(" ")}`)
  else if (m.type() === "error" && !PROVOKED.test(text)) errors.console.push(`${stage}: ${text.split("\n")[0]}`)
})
let documents = 0
page.on("request", (r) => { if (r.resourceType() === "document") documents++ })
const shot = (name) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }).catch(() => {})
const session = async () => (await context.request.get(URL_ + "api/session")).json().catch(() => ({}))
const updates = async () => (await context.request.get(URL_ + "api/update")).json().catch(() => ({}))
async function until(what, ms, ok) {
  const start = Date.now()
  while (!(await ok().catch(() => false))) {
    if (Date.now() - start > ms) throw new Error(`${what}: not within ${ms / 1000} s`)
    await page.waitForTimeout(500)
  }
}
const about = () => page.locator("main [data-slot=card]").filter({ has: page.getByText("About", { exact: true }) })

try {
  await page.goto(URL_ + "settings")
  const line = page.locator("[data-slot=update-line]")
  const checkNow = line.getByRole("button", { name: "Check", exact: true })
  const press = line.getByRole("button", { name: "Update", exact: true })
  const retry = line.getByRole("button", { name: "Retry", exact: true })
  await about().getByText(FROM, { exact: true }).waitFor({ timeout: 30_000 })
  const before = await session()
  check(before.version === FROM, `the open tab is ${FROM}'s Settings, and the session says ${before.version}`)
  await press.or(checkNow).or(retry).first().waitFor({ timeout: 30_000 })
  if (await checkNow.isVisible()) {
    await checkNow.click()
    await press.or(retry).first().waitFor({ timeout: 30_000 })
  }
  const offer = (await line.textContent()).replace(/\s+/g, " ").trim()
  check(offer.includes(TO), `${FROM}'s Updates offers ${TO}: ${offer}`)
  await shot("offered")
  await (await press.isVisible() ? press : retry).click()
  const dialog = page.getByRole("alertdialog", { name: `Update to ${TO}?` })
  await dialog.waitFor()
  await shot("confirm")
  const docs = documents
  const pressed = Date.now()
  stage = "during the update"
  await dialog.getByRole("button", { name: "Update", exact: true }).click()
  let reloaded = true
  await until(`${FROM}'s tab reloads itself`, 180_000, async () => documents > docs).catch((e) => { reloaded = false; fail(e.message) })
  if (reloaded) pass(`${FROM}'s tab reloaded itself ${((Date.now() - pressed) / 1000).toFixed(1)} s after the press`)
  await until(`${TO} answers`, 120_000, async () => (await session()).version === TO)
  stage = `after the reload onto ${TO}`
  if (!reloaded) await page.reload()
  await about().getByText(TO, { exact: true }).waitFor({ timeout: 60_000 })
  const now = await session()
  check(now.version === TO && now.release !== before.release, `About shows ${TO}, which answers as release ${now.release}`)
  await until("the daemon says the update landed", 60_000, async () => (await updates()).last?.outcome === "landed")
  pass(`the daemon says the update landed: ${JSON.stringify((await updates()).last)}`)
  // The new page's reads and stream land before it is judged.
  await page.waitForTimeout(5_000)
  await shot("landed")
  if (reloaded) check(documents === docs + 1, `the tab loaded ${documents - docs} documents after the press, want 1`)
  check(await page.locator("[data-slot=connection-banner]").count() === 0, "no connection banner stands on the reloaded page")
} catch (error) {
  fail(error.message.split("\n").slice(0, 4).join(" "))
  await shot("failure")
}
check(errors.page.length === 0, `no page errors${listed(errors.page)}`)
check(errors.schema.length === 0, `no schema rejections${listed(errors.schema)}`)
check(errors.console.length === 0, `no other console errors${listed(errors.console)}`)
await browser.close()
process.exit(failed ? 1 : 0)
JS
}

guest() {
  echo "--- $1 ${*:2} $(date +%T)" | tee -a "$log"
  vm_root "$GUEST_DIR/$1" "${@:2}" 2>&1 | tee -a "$log" || { echo "FAIL $2: the step exited non-zero" | tee -a "$log"; rc=1; }
}
life() { guest lifecycle.sh "$@"; }
up() { guest upgrade-v030.sh "$@"; }

browser() {
  local port=${PAGE_PORT:-5465}
  ssh -F "${LIMA_HOME:-$HOME/.lima}/$VM/ssh.config" -N -o ControlMaster=no -o ControlPath=none -o ExitOnForwardFailure=yes -L "$port:127.0.0.1:8080" "lima-$VM" &
  TUNNEL=$!
  sleep 2
  echo "--- browser, $FROM's open tab updates to v0.4.0 $(date +%T)" | tee -a "$log"
  (cd "$ROOT/web" && PLAYWRIGHT_FROM="$ROOT/web/package.json" LAB_PAGE_URL="http://127.0.0.1:$port$BASE_PATH" LAB_SHOTS="$BUNDLES/shots" \
    FROM_VERSION="$FROM" TO_VERSION=v0.4.0 node "$BUNDLES/browser.mjs") 2>&1 | tee -a "$log" || rc=1
  kill "$TUNNEL" 2>/dev/null || true
  wait "$TUNNEL" 2>/dev/null || true
  TUNNEL=
}

# Each tree's own release-files.sh, release-version.sh and deploy/, beside its bundles, in $UPG/$2.
copy_tree() {
  local tree=$1 into=$2; shift 2
  COPYFILE_DISABLE=1 tar --no-xattrs -C "$tree" -cf - scripts/release-files.sh scripts/release-version.sh deploy/xray.pin deploy/install.sh deploy/XRAY-LICENSE \
    -C "$BUNDLES" "$@" | vm_root sh -c "mkdir -p $UPG/$into && tar -C $UPG/$into -xf -"
}
release_files() {
  local into=$1 tag=$2
  vm_root sh "$UPG/$into/scripts/release-files.sh" "$tag" "$RELEASES" "$UPG/$into/sidegate-$tag-arm64.tar.gz" "$UPG/release/$tag" 2>&1 | tee -a "$log" ||
    { echo "FAIL release: $into's release-files.sh refused $tag" | tee -a "$log"; report; exit 1; }
  echo "PASS release: $into's release-files.sh wrote $tag's files" | tee -a "$log"
}

report() {
  mkdir -p "$LAB_DIR/results"
  out="$LAB_DIR/results/upgrade-v030-$(date +%F).md"
  {
    echo "# Upgrades from the tagged $FROM to this checkout in the lab, $(date '+%F %T %Z')"
    echo
    echo "Produced by \`lab/verify-upgrade-v030.sh\` at $(git -C "$ROOT" rev-parse --short HEAD)$(git -C "$ROOT" diff --quiet HEAD || echo ' with uncommitted changes'), $FROM at $(git -C "$ROOT" rev-parse --short "$FROM^{commit}"), Lima $(limactl --version | awk '{print $3}') vz VM."
    echo "The login, UniFi's nginx config and the release server are stand-ins, on the gateway's real paths. No Network Application runs here."
    echo
    echo "$(grep -c '^PASS' "$log") passed, $(grep -c '^FAIL' "$log") failed."
    echo
    echo '```'
    cat "$log"
    echo '```'
  } >"$out"
  echo "results: $out"
}

build_bundles
browser_script >"$BUNDLES/browser.mjs"

say "--- copy $(date +%T)"
sync_guest
COPYFILE_DISABLE=1 tar --no-xattrs -C "$LAB_DIR" -cf - names.sh unifi-login.sh lifecycle.sh | vm_root tar -C "$GUEST_DIR" -xf -
guest_script | vm_root sh -c "cat >$GUEST_DIR/upgrade-v030.sh && chmod 755 $GUEST_DIR/upgrade-v030.sh"
vm_root rm -rf "$UPG"
copy_tree "$tmpwt" "repo-$FROM" "sidegate-$FROM-arm64.tar.gz"
copy_tree "$ROOT" repo sidegate-v0.4.0-arm64.tar.gz sidegate-v0.4.0-rc.1-arm64.tar.gz sidegate-v0.4.1-arm64.tar.gz
release_files "repo-$FROM" "$FROM"
for tag in v0.4.0 v0.4.0-rc.1 v0.4.1; do release_files repo "$tag"; done

life prepare
[ "$rc" -eq 0 ] || { echo "prepare failed, so nothing else runs" >&2; report; exit 1; }
life snapshot pre

say "=== 1. $FROM to a v0.4.1 that never serves: rolled back"
up install
up rollback

say "=== 2. $FROM's open Settings tab to v0.4.0: landed"
up offer
browser
up landed

say "=== 3. $FROM to v0.4.0-rc.1 by the candidate's one command"
up reinstall
up candidate

say "=== teardown"
up finish
life teardown
up gone

report
[ "$rc" -eq 0 ] && echo "ALL PASS" || echo "SOME CHECKS FAILED"
exit "$rc"
