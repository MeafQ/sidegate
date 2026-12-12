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

- **Positive owner selection.** Only known non-root UniFi UIDs (`unifi`, `unifi-protect`, `unifi-drive`, etc.) and `unifi-core` (tagged via `/etc/systemd/system/unifi-core.service.d/90-sidegate.conf` setting `Group=unifi-core` and `SupplementaryGroups=root`) are claimed. `uid 0` and `gid 0` are never claimed, keeping Xray, `sidegated`, and system daemons loop-free. Local and non-public IPv4 ranges return untouched.
- **UDP and IPv6.** `raw OUTPUT` marks Xray's host-slot UDP replies (`0x172/0xffff`) `CT --notrack` so forged full-cone replies across `lo` don't flip conntrack direction. Unlike `pxaN` slots, UDP/443 is passed through (VLESS Vision outbounds are rendered with `xtls-rprx-vision-udp443` at runtime). Global IPv6 (`2000::/3`, `! -o lo`) is rejected for claimed owners so dual-stack services fall back to proxied IPv4.
- **Fail-open gate.** The host slot's gate is `ip rule 98` (managed over netlink). If its exit is offline or Xray stops, the rule is removed so gateway services fall back to WAN instead of locking out remote access.

## Fail-closed gates

A VPN Client slot's gate is its `pxaN` link (`UP` = open, `DOWN` = closed). The runtime Worker only opens a gate after verifying both Xray's live routing state (inbounds, rules, balancers, and `TestRoute` for TCP/UDP) and the kernel plumbing (links, rules, iptables chains).

- **While running:** Every reconciliation pass re-checks live state. Any mismatch closes the affected gate; prolonged inability to read kernel or Xray state closes all gates.
- **On Xray exit:** `sidegate-core.service` calls `sidegated close-gates` in `ExecStopPost`, taking down `pxaN` links and `ip rule 98` immediately even if `sidegated` itself is stopped.
- **Offline exits:** A failed rule exit inside a split route switches its balancer to `blackhole` instead of falling through. When a slot's whole exit fails, its gate closes and UniFi marks the VPN Client disconnected.
- **Hitless switches:** Changing servers adds the new outbound, updates the balancer override, and removes the old outbound without touching unrelated slots. Because Xray runs in its own unit, restarting `sidegated` keeps active flows alive. Runtime generations are reserved in blocks in `state.db` so they stay monotonic across restarts without writing on every plan.

## Selection and failover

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

## Remote access

Optional. The gateway holds one outbound WebSocket to a relay its owner runs (`cmd/sidegate-relay`, or the Worker in `relay/cloudflare`), and browsers reach it through the same relay. The relay joins sockets and never decrypts them.

- **Launcher and release files.** The relay serves a launcher (`internal/relay/launcher`, byte-identical in the Worker) that holds no key and does no crypto: it lists paired gateways from IndexedDB, asks `/presence`, and loads the app build the gateway runs from `/app/v/<version>/`. `remote.json` lists that release's `remote*` files, and the script and stylesheet load under their SRI hashes. The relay proxies the files from GitHub Releases (or a local `--assets` folder) and serves no release below its minimum version.
- **Relay envelope.** Wire protocol v1: one gateway seat and many client sockets per gateway id, joined by `DATA`, `PEER_JOINED`, `PEER_LEFT`, `GATEWAY_UP`, `GATEWAY_DOWN`, and `KICK` frames. The gateway authenticates with one HMAC tag of the relay secret and browsers with another, which also gates `/presence`; `state.db` stores the tags, never the secret. The Worker keeps one SQLite-backed Durable Object per gateway that hibernates between frames, and the Go relay matches it frame for frame.
- **Noise.** Pairing runs `Noise_IKpsk2_25519_AESGCM_SHA256` with the one-time token (10 minutes) as the PSK; `PAIR_CONFIRM` spends it and `PAIR_OK` returns the device id. Later sessions run `Noise_IK_25519_AESGCM_SHA256` and `HELLO`. The pairing link carries the gateway's public key in its fragment, which no server sees, and each browser's X25519 private key is a non-extractable WebCrypto key in IndexedDB.
- **Dialer.** The relay socket is HTTP/1.1. It goes over the direct WAN first, then through the fetch exits; when direct fails and an exit carries the socket, direct stays on cooldown for 5 minutes. A relay that is down never counts against an exit.
- **Flow control.** Requests and responses travel as chunks of up to 60,000 bytes, and each `RESP` and `EVENT` spends one credit the browser grants. `App.Events` rides the session as `EVENT` frames instead of SSE; a stream that falls behind sends a resync.
- **Caller gates.** Tunnel requests reach the same API as a caller named by device. `localOnly` refuses a device the remote switch, relay, secret, and any device's **Allow secrets**; `secretDenied` refuses credentials to a device not allowed secrets. Unpairing kicks the device and every device it paired (`KICK`, close `4003`).

## Updates and rollback

Releases live under `/data/sidegate/releases/<id>/` with Xray binaries deduplicated under `cores/<digest>/`, flipped atomically via the `current` symlink. Updates that keep the same Xray digest restart only `sidegated`, leaving live flows untouched.

Clicking **Update** launches a detached `sidegate-update` one-shot systemd job that downloads and checksum-verifies the bundle, writes a rollback snapshot (previous symlink, units, binary, and `state.db`) under `/data/sidegate/rollback/`, and runs the new binary's `upgrade`. If the new daemon or core fails to come up — or power drops mid-switch — `ExecStartPre` runs `rollback/sidegated recover` to restore the previous release.

## Package layout

| Package | Responsibility |
| --- | --- |
| `cmd/sidegated` | CLI entry points (`serve`, `close-gates`, `status`, `install`, `upgrade`, `update`, `recover`, `uninstall`) |
| `internal/domain` | Core validated types for servers, sources, groups, slots, routes, and rulesets |
| `internal/fetch` | HTTPS client with SSRF/redirect guards, size limits, refresh cadence, backoff, and proxied fallback |
| `internal/catalogue` | Subscription parsing (share links, Xray, sing-box, Clash, SIP008) and server lineage tracking |
| `internal/rulelist` | Manual and remote ruleset parsing (text, Clash, Surge, sing-box, AdGuard, hosts, `.srs`, `.mrs`, routing profiles) and `.dat` compilation |
| `internal/runtime` | Single-worker reconciler for Xray config/API, WireGuard links, `iptables`, and `ip rule` |
| `internal/unifi` | UniFi Network API client for sidegate-owned VPN Clients and route deletion guards |
| `internal/metrics` | Batched `metrics.db` telemetry, rollups, and retention |
| `internal/daemon` | Single-writer controller (`state.db`), probing and failover policy, HTTP/SSE API, nginx hook, `unifi-core` drop-in, and updater |
| `internal/noise`, `internal/remote`, `internal/relay`, `cmd/sidegate-relay` | Noise handshakes, the gateway's tunnel end, and the relay with its launcher |
| `internal/install` | Bundle staging, systemd unit rendering, lifecycle lock, rollback journal, and recovery |
