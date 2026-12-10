# Architecture

`sidegated` is a single static Go binary for ARM64 UniFi OS gateways. It turns proxy subscriptions and server lists into standard UniFi WireGuard VPN Clients, keeping routing inside UniFi's Policy Table while Xray carries traffic and the daemon handles health checks, failover, analytics, and the embedded web UI.

A **slot** maps 1-to-1 to a UniFi VPN Client. Its **Exit** chooses where traffic goes: a server, a group, a source, **All servers**, **Direct** (WAN), **Block**, or a reusable **split route** (ordered rule-list matches plus an Everything else default exit, shareable across multiple slots).

## Data path

Each slot `N` (1–8) uses a matching interface, subnet, and port set:

```text
UniFi Policy Table
  → UniFi WireGuard client (wgcltN)
  → loopback UDP 5183N
  → sidegate WireGuard interface (pxaN)
  → iptables NOTRACK + TPROXY → 127.0.0.1:1234N
  → Xray
  → proxy server (over WAN)
```

- **UniFi integration.** Each WireGuard VPN Client points at `127.0.0.1:5183N`, so UniFi manages it like any normal WireGuard tunnel.
- **Traffic interception.** `sidegate-*` iptables chains mark `pxaN` traffic as `NOTRACK` and forward TCP/UDP to Xray via `TPROXY`. UDP 443 is dropped so QUIC clients fall back cleanly to TCP.
- **Leak prevention.** An `iif pxaN unreachable` policy rule catches any packet not intercepted by `TPROXY`, so an iptables flush fails closed instead of leaking to WAN.
- **Return traffic.** Xray replies directly to the VPN Client's tunnel IP; UniFi's standard masquerade rule handles return routing to LAN clients.
- **Xray routing.** Each slot gets dedicated TCP/UDP inbounds, per-rule balancers evaluated top to bottom (matching TLS/HTTP hostnames on TCP and IPv4 CIDRs on TCP/UDP with `routeOnly` sniffing, compiled to content-addressed `.dat` files under `/run/sidegate/geo` and shared across slots via `XRAY_LOCATION_ASSET`), and a default balancer locked to its active server. **Direct** and **Block** route to Xray's `freedom` (blocking private/loopback targets) and `blackhole` outbounds so the tunnel stays up.
- **Scope.** IPv4 only.

### UniFi OS host slot

An optional singleton slot (port `12349`, no WireGuard interface or UniFi VPN Client) routes the gateway's own UniFi services directly from `OUTPUT`:

```text
Claimed UniFi process (UID or unifi-core GID)
  → mangle OUTPUT (sidegate-output): CONNMARK 0x400 + MARK 0x1fd/0xffff
  → ip rule 98 (fwmark 0x1fd/0xffff → table 100 local lo)
  → mangle PREROUTING (-i lo) TPROXY → 127.0.0.1:12349 (mark 0x169)
  → Xray → proxy server (over WAN)
```

- **Positive owner selection.** Only non-root UniFi UIDs (`unifi`, `unifi-protect`, `unifi-drive`, etc.) and `unifi-core` (tagged via `/etc/systemd/system/unifi-core.service.d/sidegate.conf` setting `Group=unifi-core`, `SupplementaryGroups=root`) are claimed. `uid 0` and `gid 0` are never claimed, keeping Xray, `sidegated`, and system daemons loop-free. Local (`--dst-type LOCAL`) and non-public IPv4 CIDRs bypass untouched.
- **Full-cone UDP & IPv6.** `raw OUTPUT` marks Xray's host-slot UDP replies (`0x172/0xffff`) `CT --notrack` so forged full-cone replies over `lo` don't flip conntrack direction. `ip6tables` rejects global unicast (`2000::/3`, `! -o lo`) for claimed owners so dual-stack services fall back cleanly to proxied IPv4.
- **Fail-open gate.** Unlike `pxaN` slots, the host slot's gate is `ip rule 98` (added/deleted via netlink). When its exit is offline or Xray stops, `ip rule 98` is removed so gateway services fall back to WAN instead of locking out remote access.

## Fail-closed gates

A slot's **gate** is its `pxaN` interface (`UP` = open, `DOWN` = closed). The core invariant is that **a gate only opens after the runtime Worker verifies both Xray routing and kernel plumbing.**

- **Before opening:** The Worker rewrites Xray's routing rules from the current plan (with exponential backoff on repeated failure), reads back inbounds, rules, balancers, and route tests (`TestRoute` for TCP/UDP), verifies kernel links/rules/chains, and re-checks Xray under a gate lock immediately before bringing `pxaN` up.
- **While open:** Every reconciliation pass re-verifies state. Any failed check closes the affected gate; if state cannot be read for 30 s, all gates close.
- **If Xray crashes:** `sidegate-core.service` runs `sidegated close-gates` via `ExecStopPost`, immediately taking all `pxaN` links down even if `sidegated` is stopped or hung.
- **When exits fail:** If an individual split-route rule's exit goes offline, its balancer switches to `blackhole` so matching traffic blocks instead of falling through while healthy routes remain open. When all exits on a slot fail, the gate closes, UniFi marks the VPN Client disconnected, and UniFi's own kill switch or fallback applies.
- **At boot:** No `pxaN` interface exists until verified, so all slots start fail-closed.

Server switches are hitless: add new outbound → switch balancer override → remove old outbound, leaving unrelated slots and split-route rules untouched. Because Xray runs in its own systemd unit, restarting `sidegated` keeps active flows alive (without failover until the daemon returns and adopts the running core).

## Package layout

| Package | Responsibility |
|---|---|
| `cmd/sidegated` | CLI entry points: `serve`, `close-gates`, `status`, `install`, `upgrade`, `update`, `recover`, `uninstall` |
| `internal/domain` | Validated domain types (servers, groups, sources, slots, split routes, rule sources and the rule lists picked of them, selections) |
| `internal/fetch` | Remote fetching shared by subscriptions and rule sources: the HTTPS-only client with SSRF and redirect guards, bounded body decoding, failure codes, refresh cadence and backoff, canonical URLs, and the refresh queue |
| `internal/catalogue` | Subscription fetching (on `internal/fetch`), feed parsing, and server lineage matching across renames |
| `internal/rulelist` | Manual and remote rule list parsing (plain/Xray, Clash YAML, Surge, sing-box JSON, AdGuard, hosts; remote compiled sing-box `.srs` v1–v3 and Mihomo `.mrs`), rule-source reads (one list, a geosite/geoip `.dat` bundle read once for every list picked of it, or a Happ/INCY routing profile), synchronous fetch-before-save (on `internal/fetch`), caching, and canonical rule compilation |
| `internal/runtime` | The single Worker actor managing Xray, WireGuard links, `iptables`, and `ip rule` |
| `internal/unifi` | UniFi Network API client (manages only sidegate-owned VPN Clients; reads routes to guard deletions) |
| `internal/metrics` | `metrics.db` storage: batched samples, rollups, retention |
| `internal/daemon` | Controller, `state.db`, probing loop, selection policy, HTTP API, nginx hook, and updater (release check and the update job) |
| `internal/install` | CLI `install`, `upgrade`, `uninstall` and `recover`: bundles, systemd units, the switch journal and its rollback. It imports `internal/daemon`, and hands the daemon what an update asks of it through `daemon.Installer` |

State ownership is single-writer: the controller owns `state.db` (committing intent before acting), the metrics writer batches writes to `metrics.db` to reduce flash wear, and the runtime Worker keeps no durable state and reconstructs reality from Xray and the kernel.

A UniFi VPN Client's `_id` is preserved for the lifetime of its slot so Policy Table routes remain valid. sidegate refuses to delete any client targeted by an active route.

## Selection and failover

The daemon makes all routing decisions (Xray's built-in observatory is disabled). A group, a source, or the built-in **All servers** pool maintains one shared selection for every slot or split rule assigned to it.

- **Active checks & probe window:** Serving servers get a heartbeat every 60 s (10 s when suspect) and a UDP check every 5 min. Unprobed servers use a higher discovery budget (120/min) before settling into steady-state checks (24/min) and failure backoff from 1 min up to 6 h. All probes run through a dedicated loopback Xray inbound, and large pools rotate through a bounded working window of 48 probe routes (plus serving, handover, campaign, and manual-test pins) so Xray never mounts hundreds of idle outbounds at once.
- **Passive signals:** Stalled TCP sockets, retransmits, uplink-without-downlink, and Xray dial warnings trigger confirmation probes — they never switch traffic unilaterally.
- **Two-round confirmation:** Failover requires two probe rounds (1 s apart) where the active server fails and the same candidate passes.
- **WAN outage protection:** Probes failing while WAN is down are never charged against servers.
- **Recovery probing:** Closed slots probe their top 4 candidates every 5 s and the rest every 20 s+.
- **Ranking & optimization:** Passing servers rank ahead of recovering and failed ones, ordered by ping + jitter weighted by recent incidents (with a 5 min cooldown after a failure). Every 30 min, serving groups compare against the top 2 rivals — plus 1 stalest exploration rival in pools of 8 or more — and switch after 3 consecutive wins. If a ready rival is at least 2× faster and 80 ms lower than the current server, comparisons accelerate to every 1 min and switch after 2 wins.
- **Single-server exits:** Never fail over; the gate closes if the server dies.

Target SLA: with WAN up and at least one of the next three candidates healthy, new connections recover within 80 s of a failure.

## Authentication and security

sidegate has no separate user accounts — UniFi OS Owner and Super Admin sessions can manage all settings and trigger updates; non-admin roles (View-Only, member, custom), API keys, and peer tokens are refused (`403`).

- **Nginx auth hook:** Mounted inside UniFi's server block using UniFi's own `auth_request` include. If UniFi changes its auth contract, sidegate fails closed (`401`/`403`).
- **Local proof & role check:** Nginx forwards `X-Sidegate-Auth`, `X-Sidegate-Role` (from UniFi's `X-UserRole`), and a random root-only `X-Sidegate-Proof` token checked in constant time over a restricted Unix socket (`root` + nginx group); only `owner` and `admin` roles are admitted.
- **Dual CSRF protection:** Writes must pass UniFi's `X-Csrf-Token` check in nginx and sidegate's per-process `X-Sidegate-Csrf` header. Cookies and UniFi tokens are stripped before reaching the daemon.
- **Credentials & ports:** The UniFi API key is stored at `/data/sidegate/network-key` (`0600`) and scrubbed from all responses, logs, and errors. Firewall rules block non-root access to Xray's loopback ports.
- **Updates:** Release authenticity relies on HTTPS to the pinned GitHub repository plus SHA-256 verification (no separate offline signing key).

See [web/API.md](../web/API.md) for the HTTP API reference.

## Lifecycle and self-recovering updates

- **Release layout:** Releases live in `/data/sidegate/releases/<id>/` and Xray binaries in `cores/<digest>/`. The `current` symlink switches atomically. Updates that keep the same Xray version restart only `sidegated`, leaving active connections untouched.
- **Plan-then-apply:** All CLI lifecycle commands dry-run by default and require `--yes` to apply, serialized by `/run/sidegate-lifecycle.lock`.
- **Detached updater:** Clicking **Update** launches a one-shot `sidegate-update` systemd job that outlives the daemon restart, verifies download size and SHA-256, and runs the new bundle's `sidegated upgrade`.
- **Rollback journal:** Before switching `current`, `upgrade` records the previous symlink, units, binary snapshot, and a pre-migration `state.db` copy under `/data/sidegate/rollback/`. If the new daemon fails to respond or a required Xray core won't stay up, the updater restores the previous release and state automatically.
- **Crash recovery:** `sidegated.service` runs `rollback/sidegated recover` in `ExecStartPre`, so a power loss or kill mid-upgrade automatically rolls back on the next boot or service restart.

## Unverified on systemd 257

The Lima VM lab runs systemd 245 while the gateway runs systemd 257. The first live release upgrade on a gateway should verify:

- `ExecStopPost` executes after a crash before `Restart=` brings Xray back.
- The `sidegate-update` unit preserves both `ExecStopPost` hooks across `daemon-reload`, runs them on `SIGKILL`, and skips missing binaries cleanly.
- `ConditionPathExists=|` triggers `sidegated.service` when either path exists, and `daemon-reload` inside `ExecStartPre` takes effect for the start in progress.
- `/etc/systemd/system` units survive a UniFi firmware update (otherwise re-register them via [After a UniFi firmware update](operate.md#after-a-unifi-firmware-update)).
