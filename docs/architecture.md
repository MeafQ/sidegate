<p><a href="../README.md">← README</a> · <strong>English</strong> · <a href="architecture.ru.md">Русский</a></p>

# Architecture

`sidegated` is a single static Go binary for ARM64 UniFi OS gateways. It pairs Xray with native UniFi WireGuard VPN Clients so device and VLAN routing stays in UniFi's Policy Table while the daemon handles health checks, failover, analytics, and the embedded web UI.

A **slot** maps 1-to-1 to a UniFi VPN Client. Its exit can be a server, a group, a source, **All servers**, **Direct** (WAN), **Block**, or a reusable **route** (ordered domain/IPv4/ruleset rules with a default fallback exit).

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

- **Positive owner selection.** Only known non-root UniFi UIDs (`unifi`, `unifi-protect`, `unifi-drive`, etc.) and `unifi-core` (tagged via `/etc/systemd/system/unifi-core.service.d/sidegate.conf` setting `Group=unifi-core` and `SupplementaryGroups=root`) are claimed. `uid 0` and `gid 0` are never claimed, keeping Xray, `sidegated`, and system daemons loop-free. Local and non-public IPv4 ranges return untouched.
- **UDP and IPv6.** `raw OUTPUT` marks Xray's host-slot UDP replies (`0x172/0xffff`) `CT --notrack` so forged full-cone replies across `lo` don't flip conntrack direction. Unlike `pxaN` slots, UDP/443 is passed through (VLESS Vision outbounds are rendered with `xtls-rprx-vision-udp443` at runtime). Global IPv6 (`2000::/3`, `! -o lo`) is rejected for claimed owners so dual-stack services fall back to proxied IPv4.
- **Fail-open gate.** The host slot's gate is `ip rule 98` (managed over netlink). If its exit is offline or Xray stops, the rule is removed so gateway services fall back to WAN instead of locking out remote access.

## Fail-closed gates

A VPN Client slot's gate is its `pxaN` link (`UP` = open, `DOWN` = closed). The runtime Worker only opens a gate after verifying both Xray's live routing state (inbounds, rules, balancers, and `TestRoute` for TCP/UDP) and the kernel plumbing (links, rules, iptables chains).

- **While running:** Every reconciliation pass re-checks live state. Any mismatch closes the affected gate; prolonged inability to read kernel or Xray state closes all gates.
- **On Xray exit:** `sidegate-core.service` calls `sidegated close-gates` in `ExecStopPost`, taking down `pxaN` links and `ip rule 98` immediately even if `sidegated` itself is stopped.
- **Offline exits:** A failed rule exit inside a split route switches its balancer to `blackhole` instead of falling through. When a slot's whole exit fails, its gate closes and UniFi marks the VPN Client disconnected.
- **Hitless switches:** Changing servers adds the new outbound, updates the balancer override, and removes the old outbound without touching unrelated slots. Because Xray runs in its own unit, restarting `sidegated` keeps active flows alive. Runtime generations are reserved in `state.db` 1024 at a time, so they stay distinct and rise across restarts without a write per plan.

## Selection and failover

Xray's built-in observatory is disabled; the daemon owns all server ranking and switching. A source, a group, or **All servers** shares one active pick across every slot or rule that uses it. Exact intervals and thresholds live in [internal/daemon/schedule.go](../internal/daemon/schedule.go).

- **Probing.** Serving servers get periodic TCP heartbeats and UDP checks; idle servers rotate through a window of at most 128 loopback probe routes so Xray never loads hundreds of idle outbounds at once. Calm checks turn the window in batches: once half its free places are free, or once the oldest has waited 10 minutes.
- **Passive signals.** Stalled TCP sockets, retransmits, one-way traffic, and Xray dial warnings trigger immediate confirmation probes rather than switching unilaterally. A core socket is attributed to its server by its `SO_MARK`: `0x8000`, plus `0x4000` for a pasted server, plus a 10-bit ID (1–1023), so bits 10–13 stay clear of the host slot's `0x400`. IDs are allocated, kept while the core may hold the outbound (through its drain), read back from `xray.json` after a restart, and reused only after a drain interval.
- **Confirmation and WAN tracking.** Failover requires consecutive failed confirmation rounds where a replacement passes. Failures recorded while WAN is down are excluded from server health. A WAN baseline counts only with its target's exact answer (`204` from `generate_204`, Apple's `200` with `<BODY>Success</BODY>`), so a captive portal's redirect or login page proves nothing. When every baseline has been silent past a minute, a proxied success heard meanwhile vouches for the WAN for 2 minutes. A baseline's time to answer goes to `metrics.db` at most once a minute.
- **Slowness.** A slowness campaign needs two slow heartbeats in a row, each far above the server's own earlier heartbeats on the same target; one alone brings the next heartbeat forward. Each slowness campaign that ends clean doubles the quiet after it (2 to 32 minutes, or a longer configured passive quiet kept as is); one that saw a slow or failed round, or any move, resets it. A round where most passing rivals (1 of 1, 2 of 2, 2 of 3) show their reused requests spread by 150 ms is the line's, not the server's; one far, chained or lossy rival alone never says so: it withholds the slowness verdict and ends a campaign that saw no failure, while hard failures still move. Slowness is never judged, and comparisons wait, while the line carries over 20 Mb/s and for 15 s after.
- **Ranking.** Healthy servers are ranked by latency, jitter, and recent incidents, and serving groups periodically compare against top rivals to recover from slow picks; a comparison win must also exceed both servers' ping spreads. Single-server exits never fail over.
- **Shared fate.** Servers share a fate by source, by wire (the WAN-facing hop's `protocol/transport/security`, with its finalmask kinds sorted onto the transport, such as `vless/tcp/reality` or `vless/tcp+fragment/tls`), and by host (lowercased, without a trailing dot or IPv6 brackets). Two members of a fate failing since any member last passed make it suspect, three (or both of two) make it down, and any pass clears it. A provider account past its expiry, or whose upload and download reached its byte limit when last read (until a refill after that reading), is suspect until a server of it passes after that moment. An outage while a server's fate is in doubt charges no incident to that server, and a server in a fate in doubt ranks after every clear one without being barred. A down fate's failing members climb no retry ladder of their own: up to two canaries, taking turns, are checked 1, 2, 4, 8, then every 15 minutes after its last result, members that aren't failing first (newest pass first), then failing members that began failing only once it was down, then the newest pass. A refresh that brings its source a new account (a later expiry, a larger limit, a changed refill, or spent bytes freed; bytes used meanwhile don't count) or new servers asks at once.
- **Spread candidates.** One selector picks every rival, watched server, and fetch exit: the best, then the best of another source, then of another wire, then the rest by rank. UDP rivals spread across hosts first, then sources and wires. A failure's first round asks three such rivals; a rival still without a route 3 s after its round is due is left out unasked instead of voiding the round. A round where everything fails widens the next to seven, one per untried source and wire first; the slot closes as dead only once every corner was asked or the campaign's five rounds ran out.
- **Fresh moves.** A pass under 2 minutes old in a clear fate is fresh. A move (first pick, reopen, Exit change) goes straight to the best ready server when its pass is fresh; otherwise one fast election heartbeats the top four, spread, and the best whose pass is still fresh takes the move; an election that finds none starts over. A serving server's heartbeat comes every 10 s instead of 60 s when another owner's probe failed it, its fate is in doubt, or its last heartbeat read slow, and every passing member nothing else asks about gets a calm check every 6 hours. A closed slot's search (top four every 5 s, the rest every 20 s) doubles both periods for each fruitless sweep period, up to 10 minutes, and starts over on any member's pass, the WAN coming back, or a change of pool.

## Authentication and security

sidegate relies on UniFi OS sessions — only Owner and Super Admin roles are admitted. Non-admin users, API keys, and peer tokens receive `403`.

- **Nginx hook.** Mounted inside UniFi's server block using UniFi's own `auth_request` include. Unauthenticated API/stream requests stay `401`; browser HTML navigations redirect to `/login?redirect=...` using a strictly whitelisted path from `$request_uri`. A lightweight `sub_filter` on UniFi's `#portal-root` upgrades its client-side post-login redirect back to `/sidegate/` into a full browser load, guarded by a `sessionStorage` flag cleared on boot.
- **Local proof and dual CSRF.** Nginx strips cookies and auth tokens, injects `X-Sidegate-Auth`, `X-Sidegate-Role`, and a random root-only `X-Sidegate-Proof` token checked in constant time, and proxies over a restricted Unix socket (`root` + nginx group). Writes must satisfy both UniFi's `X-Csrf-Token` check and sidegate's per-process `X-Sidegate-Csrf` header.
- **Credentials and listeners.** The UniFi API key is stored at `/data/sidegate/network-key` (`0600`) and stripped from responses and logs. Firewall rules restrict Xray's loopback listeners to `root`.
- **Release integrity.** In-app and script installs verify HTTPS transport to the pinned GitHub repository and SHA-256 checksums.
- **Fetches through a server.** When the direct WAN gets no answer (no connection, no TLS, no headers in time, or a body that stalls), a subscription refresh, ruleset read, or release check retries through up to two working servers the core runs. Any HTTP answer is final. TLS stays end to end with the same roots, the host name resolves at the server, and every hop must be HTTPS to a public IP or a dotted name that isn't `.localhost`. Only a feed's servers, or a pasted one whose every hop is a public IP, qualify, so no fetch goes through a box on the LAN. Exits are re-picked at every settle with the spread selector (a slot's current server first, then clear before doubted, fresh before stale, an exit already chosen, then by price; the second from another source), so peers taking turns at their probes never move a chosen exit. An exit that gave a fetch no answer while a later exit got one is replaced and re-probed every 10 s until it answers; when no path answers, the host may be down and no exit is blamed; an idle exit gets a heartbeat every 90 s; a replaced exit keeps its route for 2 minutes so a download through it finishes. The update job reads the chosen servers from `exits.json` in the run dir.

See [web/API.md](../web/API.md) for the HTTP API contract.

## Updates and rollback

Releases live under `/data/sidegate/releases/<id>/` with Xray binaries deduplicated under `cores/<digest>/`, flipped atomically via the `current` symlink. Updates that keep the same Xray digest restart only `sidegated`, leaving live flows untouched.

Clicking **Update** launches a detached `sidegate-update` one-shot systemd job that downloads and checksum-verifies the bundle, writes a rollback snapshot (previous symlink, units, binary, and `state.db`) under `/data/sidegate/rollback/`, and runs the new binary's `upgrade`. If the new daemon or core fails to come up — or power drops mid-switch — `ExecStartPre` runs `rollback/sidegated recover` to restore the previous release.

## Package layout

| Package | Responsibility |
| --- | --- |
| `cmd/sidegated` | CLI entry points (`serve`, `close-gates`, `status`, `install`, `upgrade`, `update`, `recover`, `uninstall`) |
| `internal/domain` | Core validated types for servers, sources, groups, slots, routes, and rulesets |
| `internal/fetch` | HTTPS client with SSRF/redirect guards, size limits, refresh cadence, and backoff; falls back through up to two working servers when the direct WAN gets no answer |
| `internal/catalogue` | Subscription parsing (share links, Xray, sing-box, Clash, SIP008) and server lineage tracking |
| `internal/rulelist` | Manual and remote ruleset parsing (text, Clash, Surge, sing-box, AdGuard, hosts, `.srs`, `.mrs`, routing profiles) and `.dat` compilation |
| `internal/runtime` | Single-worker reconciler for Xray config/API, WireGuard links, `iptables`, and `ip rule` |
| `internal/unifi` | UniFi Network API client for sidegate-owned VPN Clients and route deletion guards |
| `internal/metrics` | Batched `metrics.db` telemetry, rollups, and retention |
| `internal/daemon` | Single-writer controller (`state.db`), probing and failover policy, HTTP/SSE API, nginx hook, `unifi-core` drop-in, and updater |
| `internal/install` | Bundle staging, systemd unit rendering, lifecycle lock, rollback journal, and recovery |
