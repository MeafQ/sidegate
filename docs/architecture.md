<p><a href="../README.md">← README</a> · <strong>English</strong> · <a href="architecture.ru.md">Русский</a></p>

# Architecture

`sidegated` is a single static Go binary for ARM64 UniFi OS gateways. It pairs Xray with native UniFi WireGuard VPN Clients so device and VLAN routing stays in UniFi's Policy Table while the daemon handles health checks, failover, analytics, and the embedded web UI.

A **slot** connects one ingress to an exit. The ingress is a UniFi VPN Client, gateway services, a LAN proxy, a port forward, or a Network routing bridge. Its exit can be a server, a group, a source, **All servers**, **Direct** (WAN), **Block**, or a reusable **route** (ordered domain/IPv4/ruleset rules with a default fallback exit).

## Data path

### VPN Client slots (1–8)

Each slot `N` gets its own WireGuard interface, subnet, and ports:

```text
UniFi Policy Table
  → UniFi WireGuard client (wgcltN)
  → loopback UDP 5183N
  → sidegate WireGuard interface (pxaN)
  → iptables NOTRACK + TPROXY → 127.0.0.1:1234N
  → Xray → proxy server (over WAN)
```

- **UniFi integration.** Each VPN Client targets `127.0.0.1:5183N` and keeps its UniFi `_id` for the lifetime of the slot so Policy Table routes stay intact.
- **Traffic interception.** `sidegate-*` iptables chains mark `pxaN` traffic `NOTRACK` and forward TCP/UDP to Xray over `TPROXY`. UDP/443 is dropped on `pxaN` so QUIC clients fall back to TCP.
- **Leak prevention.** An `iif pxaN unreachable` policy rule catches any packet not diverted by `TPROXY`, so flushing iptables fails closed instead of leaking to WAN.
- **Xray routing.** Each slot has dedicated TCP/UDP inbounds. Routes with domain rules enable `routeOnly` HTTP/TLS sniffing on TCP; IPv4 CIDRs match both TCP and UDP. Compiled rulesets live under `/run/sidegate/geo`. **Direct** routes to Xray's `freedom` (blocking private/loopback targets) and **Block** routes to `blackhole`.
- **Scope.** IPv4 only.

### UniFi OS host slot

An optional singleton slot (loopback port `12349`, no WireGuard interface or UniFi VPN Client) intercepts outbound traffic from the gateway's own UniFi processes in `OUTPUT`:

```text
Claimed UniFi process (UID or unifi-core GID)
  → mangle OUTPUT (sidegate-output): CONNMARK 0x400 + MARK 0x1fd/0xffff
  → ip rule 98 (fwmark 0x1fd/0xffff → table 100 local lo)
  → mangle PREROUTING (-i lo) TPROXY → 127.0.0.1:12349 (mark 0x169)
  → Xray → proxy server (over WAN)
```

- **Positive owner selection.** Only known non-root UniFi UIDs (`unifi`, `unifi-protect`, `unifi-drive`, etc.) and `unifi-core` (tagged via `/etc/systemd/system/unifi-core.service.d/90-sidegate.conf` setting `Group=unifi-core` and `SupplementaryGroups=root`) are claimed. `uid 0` and `gid 0` are never claimed, keeping Xray, `sidegated`, and system daemons loop-free. Local and non-public IPv4 ranges return untouched.
- **UDP and IPv6.** `raw OUTPUT` marks Xray's host-slot UDP replies (`0x172/0xffff`) `CT --notrack` so forged full-cone replies across `lo` don't flip conntrack direction. Unlike `pxaN` slots, UDP/443 is passed through (VLESS Vision outbounds are rendered with `xtls-rprx-vision-udp443` at runtime). Global IPv6 (`2000::/3`, `! -o lo`) is rejected for claimed owners so dual-stack services fall back to proxied IPv4.
- **Fail-open gate.** The host slot's gate is `ip rule 98` (managed over netlink). If its exit is offline or Xray stops, the rule is removed so gateway services fall back to WAN instead of locking out remote access.

### LAN listeners (10–41)

The daemon owns each bridge-bound socket, checks the source network and handles proxy sign-in. It sends each stream or datagram flow to a private per-slot VLESS socket in Xray. The runtime checks the live routing and OUTPUT rules before admitting traffic. Direct uses mark `0x2000` and IPv4. The kernel guards also reject marked traffic to local addresses, LAN bridges and IPv6 destinations. Changing the bind or credentials closes existing sessions. A stopped core cannot carry new dials. The daemon closes its listeners at reconciliation.

### Network routing (10–41)

Shares the 32-slot LAN range (`10`–`41`, at most one per LAN bridge) and accepts any route whose default is **Direct** with at least one domain or IPv4 rule. Unmatched traffic never enters `sidegated` or Xray and stays on UniFi's native forwarding path (including IPv6 and QUIC).

- **Selective FakeIP for domains.** When the route has domain rules, `nat PREROUTING` redirects port-53 UDP/TCP on the bridge to `sidegated` (answering with `IP_PKTINFO` from the arriving address). **Direct** and unmatched names forward to `127.0.0.1:53` with TTL capped at 300 seconds; **Block** returns `NXDOMAIN` and emits a Traffic Recording row; **Proxy** allocates a deterministic address in `198.18.1.0`–`198.19.255.254` backed by a synchronous tmpfs WAL (`/run/sidegate/fakeip.wal`) and returns `NODATA` for `AAAA`/`HTTPS`/`SVCB`/`ANY`. IP-only routes skip DNS interception and the FakeIP range entirely.
- **Compiled IPv4 sets.** Ordered IPv4 rules flatten via interval subtraction into one digest-named `ipset` (`sg4_<12hex>`) covering **Proxy** and **Block** ranges (excluding private and gateway addresses). Atomic switches happen in `iptables-restore`, which also flushes matching conntrack entries on drift or set change.
- **Unified transparent TCP/UDP relay.** `mangle PREROUTING` sends matched FakeIP and `sg4_*` TCP and non-443 UDP packets to `sidegated` via `TPROXY` using mark `0x1fc` and a per-bridge `ip rule 99` (`fwmark 0x1fc iif brN lookup 100`), keeping UniFi's `src_valid_mark=1` and `rp_filter=2` bridge sysctls untouched. TCP downloads use `splice(2)`; **Block** resets TCP immediately and drops UDP silently while recording hits. UDP runs `CT --notrack` on both legs and replies through one unbound `SOCK_RAW` `IPPROTO_UDP` send socket per bridge (with a BPF drop-all filter and userspace RFC 768 checksum) so relay flows never contend with gateway UDP ports. Each proxy flow dials Xray's private per-slot Unix socket with a per-rule VLESS user, avoiding Xray UDP full-cone cross-rule mixing. UDP/443 to matched destinations redirects to closed port `53299` and returns `ICMP_PORT_UNREACH` so QUIC falls back to TCP.
- **Zero-proxy routes.** Direct/Block-only routes omit Xray completely and run inside `sidegated`.
- **Fail-open DNS, fail-closed data.** `sidegated.service` runs `sidegated dns-failopen` in `ExecStopPost`, removing port-53 redirects and exact client DNS conntrack entries so native DNS resumes immediately on crash or upgrade while `ip rule 100` (`to 198.18.0.0/15 unreachable`) and `sg4_*` stay fail-closed until teardown.

### Traffic

The **Traffic** page records instead of polling a live list. A tab that presses **Record** owns the gateway's one recording through a random token it keeps in memory and sends in a header; the daemon keeps only its digest. Starting attaches live routing webhooks and LAN meter observers, then samples already-open flows, so short-lived connections and sniffed hostnames stay listed after they close. Each row groups one slot, network and destination with its hits, last decision (rule and exit after balancer selection), open flows from the owner's two-second reads and LAN bytes since the start. A recording ends at Stop, after 10 minutes, at 4,096 rows or on a core restart, and is erased 30 seconds after the owner's last read while running or 60 seconds after while stopped. Rows live only in RAM. Neither the state database, the metrics writer, logs nor the event stream receives addresses. A row's exit opens the route editor's tester with its destination.

## Fail-closed gates

A VPN Client slot's gate is its `pxaN` link (`UP` = open, `DOWN` = closed). The runtime Worker only opens a gate after verifying both Xray's live routing state (inbounds, rules, balancers, and `TestRoute` for TCP/UDP) and the kernel plumbing (links, rules, iptables chains).

- **While running:** Every reconciliation pass re-checks live state. Any mismatch closes the affected gate; prolonged inability to read kernel or Xray state closes all gates.
- **On Xray exit:** `sidegate-core.service` calls `sidegated close-gates` in `ExecStopPost`, taking down `pxaN` links and `ip rule 98` immediately even if `sidegated` itself is stopped.
- **Offline exits:** A failed rule exit inside a split route switches its balancer to `blackhole` instead of falling through. When a slot's whole exit fails, its gate closes and UniFi marks the VPN Client disconnected.
- **Hitless switches:** Changing servers adds the new outbound, updates the balancer override, and removes the old outbound without touching unrelated slots. Because Xray runs in its own unit, restarting `sidegated` preserves Xray-owned VPN Client flows. Runtime generations are reserved in blocks in `state.db` so they stay monotonic across restarts without writing on every plan.

## Selection and failover

Routine UDP checks are staggered every five minutes. A group with alternatives brings the next check forward to one minute after each of the first two attributed failures. This spreads three samples over at least two minutes. Shared failures do not count against the group’s active server. A move requires three attributed failures, three consecutive recent UDP passes from the same alternative and the normal confirmation rounds. Probes still share the attempt budget and leave a worker free for heartbeats.

Xray's built-in observatory is disabled; the daemon owns all server ranking and switching. A source, a group, or **All servers** shares one active pick across every slot or rule that uses it. Exact intervals and thresholds live in [internal/daemon/schedule.go](../internal/daemon/schedule.go) and [internal/daemon/rules.go](../internal/daemon/rules.go).

- **Probing.** Serving servers get periodic TCP heartbeats and UDP checks; idle servers rotate in batches through a capped window of loopback probe routes so Xray never loads hundreds of idle outbounds at once.
- **Passive signals.** Stalled TCP sockets, retransmits, one-way traffic, and Xray dial warnings trigger immediate confirmation probes rather than switching unilaterally. Each core outbound gets a unique per-server `SO_MARK` (`0x8000` class, plus `0x4000` for pasted servers), kept through its drain and adopted from `xray.json` across restarts so kernel socket diagnostics map cleanly back to a server.
- **Confirmation and WAN tracking.** Failover requires consecutive failed confirmation rounds where a replacement passes. WAN baselines verify exact target responses (rejecting captive-portal redirects), with recent proxied successes vouching for WAN when baselines are blocked; failures while WAN is down don't count against server health.
- **Slowness.** Sustained slow heartbeats (relative to each server's own history on the same target) start a confirmation campaign with adaptive quiet backoff. Slowness verdicts and comparisons pause under heavy line load, and a round where most passing rivals also show high jitter is treated as line noise rather than a bad server.
- **Ranking.** Healthy servers are ranked by latency, jitter, and recent incidents; serving groups periodically compare against top rivals to recover from slow picks (requiring wins to clear measured jitter). Single-server exits never fail over.
- **Shared fate.** Servers share a fate by source, wire signature (`protocol/transport+masks/security`), and host, as well as expired or over-quota subscriptions. When a fate is in doubt or down, outages aren't charged to individual servers, doubted servers rank below clear ones, and down fates probe a small rotating set of canaries instead of hammering every dead member.
- **Spread selection and fresh moves.** One spread selector picks rivals, watched servers, and fetch exits across distinct sources, wires, and (for UDP) hosts; failure rounds widen across untried corners before declaring a slot dead. Moves go straight to the top server only if it has a fresh clear pass; otherwise a brief election probes the top spread candidates first.

## Authentication and security

sidegate relies on UniFi OS sessions — only Owner and Super Admin roles are admitted. Non-admin users, API keys, and peer tokens receive `403`.

- **Nginx hook.** Mounted inside UniFi's server block using UniFi's own `auth_request` include. Unauthenticated API/stream requests stay `401`; browser HTML navigations redirect to `/login?redirect=...` using a strictly whitelisted path from `$request_uri`. A lightweight `sub_filter` on UniFi's `#portal-root` upgrades its client-side post-login redirect back to `/sidegate/` into a full browser load, guarded by a `sessionStorage` flag cleared on boot.
- **Local proof and dual CSRF.** Nginx strips cookies and auth tokens, injects `X-Sidegate-Auth`, `X-Sidegate-Role`, and a random root-only `X-Sidegate-Proof` token checked in constant time, and proxies over a restricted Unix socket (`root` + nginx group). Writes must satisfy both UniFi's `X-Csrf-Token` check and sidegate's per-process `X-Sidegate-Csrf` header.
- **Credentials and listeners.** The UniFi API key is stored at `/data/sidegate/network-key` (`0600`) and stripped from responses and logs. Firewall rules restrict Xray's loopback listeners to `root`.
- **Release integrity.** In-app and script installs verify HTTPS transport to the pinned GitHub repository and SHA-256 checksums.
- **Fetches through a server.** When direct WAN gets no answer, subscription refreshes, remote rulesets, and release checks retry through up to two working core servers (any HTTP response is final). TLS stays end-to-end, DNS resolves at the exit, and every hop must be public HTTPS — LAN targets and unverified LAN hops are excluded. Exits are picked by the spread selector and written to `exits.json` for the updater.

See [web/API.md](../web/API.md) for the HTTP API contract.

### UniFi OS trial

**Try for 5 min** is a monotonic-clock timed switch on the host slot, separate from the 1/4/24h switches. The gateway owns expiry and reverts automatically unless confirmed via **Keep**, or immediately if `sidegated` restarts. The return exit is tracked as an active reference and falls back to WAN if no usable server remains.

### Subscription URL replacement

Changing a source's URL fetches, parses, and validates the new feed first (requiring at least one usable server) before touching the stored catalogue. If the replacement would drop a pinned server or empty an in-use group, the UI names affected uses and requires confirmation before committing.

## Updates and rollback

The default channel reads only stable Latest. Opting in adds the candidate manifest and chooses the higher release. Checks belong to the settings revision that selected the channel. Each launched job keeps its own channel and rechecks the selected version before staging.

Releases live under `/data/sidegate/releases/<id>/` with Xray binaries deduplicated under `cores/<digest>/`, flipped atomically via the `current` symlink. Updates that keep the same Xray digest restart only `sidegated`, preserving Xray-owned flows. LAN listener and Network routing relay sessions close on every daemon restart while DNS redirects fail open until the daemon comes back.

Clicking **Update** launches a detached `sidegate-update` one-shot systemd job that downloads and checksum-verifies the bundle, writes a rollback snapshot (previous symlink, units, binary, and `state.db`) under `/data/sidegate/rollback/`, and runs the new binary's `upgrade`. If the new daemon or core fails to come up — or power drops mid-switch — `ExecStartPre` runs `rollback/sidegated recover` to restore the previous release.

## Package layout

| Package | Responsibility |
| --- | --- |
| `cmd/sidegated` | CLI entry points (interactive `sidegate` menu, `status`, `check`, `serve`, `close-gates`, `dns-failopen`, `install`, `upgrade`, `update`, `recover`, `uninstall`) |
| `internal/domain` | Core validated types for servers, sources, groups, slots, routes, and rulesets |
| `internal/version` | Release tag parsing and ordering for the updater. The publish scripts and browser use the same test cases. |
| `internal/policy` | WAN state transitions, probe round results and the margins for switching servers |
| `internal/durable` | Atomic file replacement, removal and directory sync |
| `internal/lifecycle` | Shared lifecycle lock, release paths and rollback layout |
| `web/src/lib/transport.ts`, `web/shared/transport.ts` | The page sends API requests and change events through the browser or demo transport selected at startup. |
| `internal/fetch` | HTTPS client with SSRF/redirect guards, size limits, refresh cadence, backoff, and proxied fallback |
| `internal/catalogue` | Subscription parsing (share links, Xray, sing-box, Clash, SIP008) and server lineage tracking |
| `internal/rulelist` | Manual and remote ruleset parsing (text, Clash, Surge, sing-box, AdGuard, hosts, `.srs`, `.mrs`, routing profiles) and `.dat` compilation |
| `internal/smartdns` | Selective FakeIP DNS server, synchronous WAL pool, domain matcher, and ordered IPv4 interval compiler |
| `internal/ingress` | Bridge-bound HTTP/SOCKS5, port-forwarding, and transparent Network routing TCP/UDP relays |
| `internal/runtime` | Runtime plan comparison and single-worker reconciliation of Xray config/API, WireGuard links, `iptables`, `ipset`, and `ip rule` |
| `internal/unifi` | UniFi Network API client for sidegate-owned VPN Clients and route deletion guards |
| `internal/metrics` | Batched `metrics.db` telemetry, rollups, and retention |
| `internal/daemon` | Single-writer controller (`state.db`), probing and failover policy, HTTP/SSE API, nginx hook, `unifi-core` drop-in, and updater |
| `internal/install` | Bundle staging, systemd unit rendering, rollback journal, and recovery |
