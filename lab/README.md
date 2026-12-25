# Lab

A Lima VM that exercises sidegate's gateway data path on Linux kernel 5.4 before changes hit a real device. The VM's root namespace plays the gateway; network namespaces play the LAN client, the internet, stand-in proxy servers, and a plain WireGuard baseline.

Requires Lima 2.x and Go on macOS. Defaults to `LAB_PROFILE=5.4` (`unifi-lab`, Ubuntu 20.04 arm64, kernel 5.4, `iptables-legacy`, Xray `v26.10.31`); set `LAB_PROFILE=6` for Ubuntu 24.04 arm64 (`unifi-lab-6`, kernel 6.8, `iptables-nft`).

## Usage

```sh
lab/up.sh               # create or start unifi-lab and provision it
lab/verify-datapath.sh  # rebuild topology, verify TPROXY + WireGuard isolation
lab/verify-runtime.sh   # reboot VM, let runtime Worker build slots and run checks
lab/verify-listeners.sh # check live TCP attribution, SOCKS5 TCP/UDP, HTTP and forwards in isolated namespaces
lab/verify-smartdns.sh  # check Network routing (FakeIP DNS, ipset, TCP splice, raw UDP relay, fail-open, WAL)
lab/verify-udp-cone.sh  # pin Xray UDP full-cone session-key regression baseline against deployed Xray
lab/verify-recovery.sh  # test the UniFi OS exit, selective management loss and timed switches
lab/verify-control.sh   # run controller against a real Xray core on stand-in servers
lab/verify-page.sh      # run sidegated behind nginx + stand-in login and drive Playwright
lab/verify-lifecycle.sh # test install, reboots, mid-switch kills, rollback, upgrade, and uninstall
lab/probe-routes.sh     # benchmark on-demand probe routes on the pinned core
lab/step.sh SUITE STEP  # run one step from control, runtime, page, lifecycle, or checks
lab/down.sh             # delete the VM and lab/.state/<vm>
```

The listener and UDP cone checks print their results to the terminal. The other verification scripts write logs to `lab/results/<suite>-<date>-<time>-<vm>-<commit>.md` (gitignored). All exit non-zero on failure and are safe to rerun. Each report names the full commit, whether the tree was dirty, the VM and the profile. Pass `--keep` to reuse a control step's world across calls. `lab/step.sh page update` runs only the in-browser upgrade scenario.

Each script holds the VM until it exits, through a lock in `~/.cache/sidegate-lab/locks` that every checkout shares, and refuses to start while another has it. `lab/down.sh --force` deletes the VM anyway. The two profiles can run side by side, even from one checkout: builds go to `lab/.state/<vm>` and take turns.

To click around the lab UI manually, run `lab/live.sh LAN_IP` (`http://LAN_IP:5465/sidegate/`, Ctrl-C to stop). It remembers its database across resets under `/var/lib/unifi-lab/live`; pass `--fresh` to wipe or `--real-targets` to probe public endpoints instead of lab stand-ins.

To rebuild topology or run a single datapath check inside the VM:

```sh
limactl shell unifi-lab sudo /opt/unifi-lab/topology.sh
limactl shell unifi-lab sudo /opt/unifi-lab/checks.sh c
```

## Checks

`scripts/quick.sh` runs the fast local loop by default (`both`: `go` and `page` side by side — `check-skeleton.sh`, `check-writes.sh`, cached `go test -short ./...`, lab runtime unit tests, uncached `lab/labweb`, `typecheck`, `lint`, web unit tests, `fuzz.mjs --smoke`, and contract tests). Use `go`, `page`, `go-full` (uncached Go, as under `CI=true`), `page-full` (adds Playwright E2E), or `full` (both uncached + Playwright E2E, for release commits). CI runs the same checks as parallel jobs plus `test:real` and the browser suite in four Playwright shards: `npx playwright test --list --shard=K/4` lists one part, and `npx playwright test --shard=K/4` runs it.

Slow checks (run from `web/` or repo root with the Lima VM running):

| Check | Covers | Command |
| --- | --- | --- |
| Full Go suite | timed tests skipped by `-short` | `go test ./... -timeout 30m -count=1` |
| Install script cuts | `install.sh` truncated at every byte | `(cd lab/labweb && go test -race -count=1 ./...)` |
| Browser checks on Go daemon | `e2e`, `save`, and `retry` against `internal/daemon` | `npm run test:real` |
| Fuzz | randomized concurrent-write sequences | `npm run test:fuzz` |
| Runtime lab | Xray + kernel plumbing on kernel 5.4 | `lab/verify-runtime.sh` |
| Network routing lab | FakeIP DNS, `ipset`, TCP splice, raw UDP relay, fail-open, WAL on kernel 5.4 | `lab/verify-smartdns.sh` |
| Xray UDP cone baseline | pinned Xray UDP full-cone routing regression checks | `lab/verify-udp-cone.sh` |
| Control lab | controller with real Xray core and stand-in servers | `lab/verify-control.sh` |
| Gateway recovery | compare two paths to one service, timed switches across a daemon restart and group fallback | `lab/verify-recovery.sh` |
| Page lab | built UI behind real nginx hook + stand-in login | `lab/verify-page.sh` |
| Lifecycle lab | install, update job, rollback recovery, uninstall | `lab/verify-lifecycle.sh` |
| Data path | TPROXY + WireGuard leak checks | `lab/verify-datapath.sh` |
| Network Application lab | UniFi Network API contract checks | `lab/net/verify.sh` |

## Gateway recovery

Run `lab/verify-recovery.sh` with an idle `unifi-lab` VM. It uses the page lab's nginx hook, sign-in stand-in and real daemon. A temporary `unifi-core` unit gives test traffic the group selected by the UniFi OS slot. The LAN client and a peer in the VM provide independent access to the same gateway. There is no second site.

The service in the web namespace answers HTTPS on 443 and 8883. The latter stands in for a separate management connection. Each request reports the source address it sees, so the test checks actual egress as well as the daemon's state.

- Compare both exits through the core's existing probe routes without moving the gateway. Lose only the management path on one exit, then on both, while ordinary HTTPS still works.
- Switch to the impaired exit for an hour. Restart the daemon, check that both sessions see the same return deadline, then revert and verify that management traffic uses the original exit.
- Stop both providers one at a time, then deny the management path on direct WAN too. Verify local status, fresh sign-ins on the independent paths and recovery when the providers return.

The test uses normal failure timers. The times in `lab/results/recovery-*.md` are observations from that run. A successful TLS request cannot establish that a real UniFi account can control the site.

## Network Application lab

`lab/net/` runs a separate VM (`unifi-lab-net`, Network Application 10.6.109) to refresh `internal/unifi/testdata/contract.json`. Normal runs of `go test -short ./internal/unifi` replay the recorded contract with no VM.

```sh
lab/net/verify.sh  # start/provision VM, wipe app, run suite, record contract.json
lab/net/stop.sh    # stop VM, keep disk
lab/net/down.sh    # delete VM
```

Set `LAB_BLOCK_SUBNET` (e.g. `192.0.2.0/24`) on VM creation to block outbound packets to your LAN. Note that a standalone Network Application has no UniFi Core, so `netlab` authenticates with a session instead of an API key and cannot verify kernel `wgcltN` rendering.

## Files

- `lima.yaml`, `up.sh`, `down.sh`, `lib.sh` — VM template, lifecycle wrappers, and shared helpers.
- `names.sh`, `labnames/` — paths, units, socket, and header names shared with the daemon (checked by a quick test).
- `provision.sh`, `iproute2.sh` — VM provisioning (`iptables-legacy`, pinned Xray by digest, and iproute2 5.9/6.1 builds).
- `topology.sh`, `checks.sh` — builds network namespaces and runs raw datapath / leak checks (`a`–`h`).
- `runtime.sh`, `runtimelab/` — drives the runtime Worker with a fixed two-slot plan across boot, drift, flush, port-conflict, and crash scenarios.
- `control.sh`, `controllab/` — drives the real daemon and Xray core against stand-in servers using production failure timers; also serves the stand-in Network Application (`controllab unifi`).
- `page.sh`, `unifi-login.sh` — configures nginx with the real hook, cached auth/CSRF subrequest stand-in, `/login` stand-in, and drives `web/scripts/lab-page.mjs`.
- `lifecycle.sh` — runs install, update job (`systemd-run`), reboot, mid-switch `SIGKILL`, rollback recovery, weird path characters, and purge snapshot diff checks against real gateway paths inside the VM.
- `labweb/` — HTTPS target server (`11.0.0.80`) serving feeds, sized downloads, and stand-in GitHub releases with fault-injection modes (`404`, `changed`, `cut`, `short`, `slow`, `endless`, `http`, `empty`), plus host-side `install_test.go`.
- `step.sh`, `live.sh` — host runners for single suite steps and interactive browser sessions.

## Topology

| Name | Role | Address |
| --- | --- | --- |
| `lan` | client behind `br0` | `192.168.1.10` |
| root | gateway (`br0` `192.168.1.1`, WAN `eth4` `192.168.100.10`) | |
| `inet` | internet router | `192.168.100.1`, `198.51.100.1`, `203.0.113.1` |
| `srvA`, `srvB` | VLESS + TLS + Vision servers | `198.51.100.10`, `198.51.100.20` |
| `wgsrv` | plain WireGuard baseline | `198.51.100.30` |
| `web` | `labweb`, `iperf3`, DNS stand-ins (`8.8.8.8`, `9.9.9.9`), feeds/releases (`11.0.0.80`) | `203.0.113.80`–`.83` |
| `srvC`–`srvG` | extra VLESS servers (`control.sh`) | `198.51.100.40`–`.80` |
| `farm` | single core across many addresses (`control.sh`) | `198.51.100.101+` |
| `lew` | Reality core for the Acme-shaped feed (fake credentials) | `198.51.100.201`–`.212`, `.240` |

Traffic routes are emulated by destination: `203.0.113.81` → `wgclt1` (slot 1), `.82` → `wgclt2` (slot 2), `.83` → `wgclt3` (plain WireGuard), `.80` → direct. No lab address leaves the VM.

## Where the lab differs from the gateway

- **Main table:** the VM keeps Lima's default route via `pref 32000` (`lookup main suppress_prefixlength 0`), table `201` for lab prefixes, and `pref 40000` (`lookup main`).
- **Kill switch:** emulated by dropping `default dev wgclt1` from table `181`.
- **Versions:** guest runs systemd 245 and `iptables 1.8.4` legacy (gateway runs systemd 257 and `iptables 1.8.7` legacy).
- **CPU:** throughput numbers reflect Apple silicon virtualization, not the gateway's Cortex-A53.
