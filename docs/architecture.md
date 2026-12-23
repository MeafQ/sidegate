<p><a href="../README.md">← README</a> · <strong>English</strong> · <a href="architecture.ru.md">Русский</a></p>

# Architecture

`sidegated` is a single static Go binary for ARM64 UniFi OS gateways. It configures Xray, checks server health, handles failover, collects analytics, and serves the embedded web UI.

A **slot** connects one ingress to an exit. **Network** routes traffic from selected LAN bridges or devices directly on the gateway. **VPN Client** receives traffic assigned in UniFi’s Policy Table through a native WireGuard client. **Proxy** accepts HTTP and SOCKS5 on a LAN port. **Port forward** sends traffic from a LAN port to a fixed destination. **UniFi OS** routes the gateway’s own services.

An exit can be a server, a group, a source, **All servers**, **Direct** (WAN), **Block**, or a reusable **route**. A route checks domains, IPv4 addresses, and rulesets in order and uses its default exit when nothing matches.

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
- **Traffic interception.** `sidegate-*` iptables chains mark `pxaN` traffic `NOTRACK` and forward TCP/UDP to Xray over `TPROXY`. UDP/443 and pings are refused in `filter FORWARD` on the `wgcltX` holding the slot's `/30`, so QUIC falls back to TCP and a ping fails at once; `pxaN` drops both if that chain is gone.
- **Leak prevention.** An `iif pxaN unreachable` policy rule catches any packet not diverted by `TPROXY`, so flushing iptables fails closed instead of leaking to WAN.
- **Xray routing.** Each slot has dedicated TCP/UDP inbounds. Routes with domain rules enable `routeOnly` HTTP/TLS sniffing on TCP; IPv4 CIDRs match both TCP and UDP. Xray keeps one full-cone UDP session per client address and port, here and on the UniFi OS slot, so the session's first destination picks the exit for all of them. A quiet TCP connection is held for two hours; Xray's `connIdle` is a minute longer than the relays' limit, so Xray never ends one first, and keepalives on these inbounds let a vanished client go within 10 minutes. Compiled rulesets live under `/run/sidegate/geo`. **Direct** routes to Xray's `freedom` (blocking private/loopback targets) and **Block** routes to `blackhole`.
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

- **Positive owner selection.** Only known non-root UniFi UIDs (`unifi`, `unifi-protect`, `unifi-drive`, etc.) and `unifi-core` (tagged via `/etc/systemd/system/unifi-core.service.d/90-sidegate.conf` setting `Group=unifi-core` and `SupplementaryGroups=root`) are claimed. `uid 0` and `gid 0` are never claimed, keeping Xray, `sidegated`, and system daemons loop-free. Local and non-public IPv4 ranges return untouched. If a firmware update drops the `unifi-core` group, `sidegated` takes the drop-in away and starts a failed `unifi-core` again, its tries 30 seconds to 15 minutes apart.
- **UDP and IPv6.** `raw OUTPUT` marks Xray's host-slot UDP replies (`0x172/0xffff`) `CT --notrack` so forged full-cone replies across `lo` don't flip conntrack direction. Unlike `pxaN` slots, UDP/443 is passed through (VLESS Vision outbounds are rendered with `xtls-rprx-vision-udp443` at runtime). Global IPv6 (`2000::/3`, `! -o lo`) is rejected for claimed owners so dual-stack services fall back to proxied IPv4. ICMP isn't claimed and leaves by the WAN.
- **Fail-open gate.** The host slot's gate is `ip rule 98` (managed over netlink). If its exit is offline or Xray stops, the rule is removed so gateway services fall back to WAN instead of locking out remote access; the IPv6 rejects stay.

### LAN listeners (10–41)

The daemon owns each bridge-bound socket, checks the source network and handles proxy sign-in. It sends each stream or datagram flow to a private per-slot VLESS socket in Xray. The runtime checks the live routing and OUTPUT rules before admitting traffic. Direct uses mark `0x2000` and IPv4. The kernel guards also reject marked traffic to local addresses, LAN bridges and IPv6 destinations. Changing the bind or credentials closes existing sessions. A stopped core cannot carry new dials. The daemon closes its listeners at reconciliation.

### Network routing (10–41)

Network slots share the 32 LAN ordinals (`10`–`41`) with proxies and port forwards. An empty `allow` list reserves every selected bridge exclusively among Network slots. Slots sharing a bridge must all specify pairwise disjoint IPv4 prefixes. `whole` names bridges a slot takes with every client beside the `allow` list of its others; their rules match the bridge alone, so a new or lost subnet changes nothing they hold. Another slot's clients there must be outside the bridge's subnets when written. Their rules come first and return them before the whole bridge's. Deleting slots retain their reservations until the runtime acknowledges removal.

Each slot has its own DNS port, TPROXY port and reply mark. DNS policy and counters follow the bridge and DNS port. The bridge shares one routing rule and one service-range exception per table. Both interception and emergency fences match the slot’s client prefixes, or everyone on a bridge taken whole.

A Network slot accepts any exit — a server, group, source, **All servers**, **Direct**, **Block**, or any split **route**. A plain **Direct** exit (or a Direct-default route with no active rules) is inert and installs no interception on the bridge; unmatched traffic on a Direct-default route never enters `sidegated` or Xray and stays on UniFi's native forwarding path (including IPv6 and QUIC).

- **Selective FakeIP for explicit domain rules.** Only routes with explicit domain rules redirect port-53 UDP/TCP on the bridge to `sidegated` (answering with `IP_PKTINFO` from the arriving address); unmatched domains always forward to `127.0.0.1:53` with TTL capped at 300 seconds. The names Firefox's DoH and iCloud Private Relay check first (`use-application-dns.net`, `mask.icloud.com`, `mask-h2.icloud.com`) get `NXDOMAIN`, which turns both off. **Block** returns `NXDOMAIN` and emits a Traffic Recording row; **Proxy** allocates a deterministic FakeIP in `198.18.1.0`–`198.19.255.254` backed by a synchronous tmpfs WAL (`/run/sidegate/fakeip.wal`) and returns `NODATA` for `AAAA`/`HTTPS`/`SVCB`/`ANY`. One client gets at most a third, and one bridge at most half, of the FakeIPs, of the queries answered at once and of the DNS connections, so a device that floods doesn't silence the rest. A **Direct** domain rule above a non-Direct IP rule or non-Direct default uses **Mirror FakeIP**: private/excluded `A` answers and `NXDOMAIN` pass through natively so LAN names keep working, while public answers allocate a FakeIP routed through Xray's guarded `direct.2000` outbound (`ForceIPv4`, mark `0x2000`, `OUTPUT` guards). Leaf exits and IP-only routes skip DNS interception completely.
- **DNS conflicts.** The LAN watcher reads the DNS servers each bridge's DHCP hands out from UniFi's dnsmasq files and reports those that aren't the bridge's own addresses. Each kernel pass follows the jumps from `PREROUTING` through UniFi's `DNSFILTER` chains and flags content filtering only on a bridge whose packets reach a `DNAT`, `REDIRECT` or `TPROXY` there, since UniFi keeps the chains while its filter is off.
- **Compiled IPv4 sets.** Ordered IPv4 rules — plus an implicit trailing `0.0.0.0/0` for any non-Direct default — flatten via interval subtraction into one digest-named `ipset` (`sg4_<12hex>`) covering **Proxy** and **Block** ranges while excluding RFC1918/private/multicast/FakeIP space, every gateway `/32`, and every connected LAN bridge subnet. Explicit **Direct** IP holes stay native on UniFi, named by a set of their own, so an address missing from the first set is refused by the WAN guard instead of leaving natively. A set is filled under a temporary name and swapped in whole. A Direct default has neither that guard nor the fence below, so while its first set is flushed, addresses its **Proxy** and **Block** rules name leave by the WAN until a pass fills the set again. A pass that can't reports the network not ready. Atomic switches happen in `iptables-restore`, flushing matching conntrack entries on drift, set change, or coverage removal.
- **Unified transparent TCP/UDP relay.** `mangle PREROUTING` sends matched FakeIP and `sg4_*` TCP and non-443 UDP packets to `sidegated` via `TPROXY` using mark `0x1fc` and a per-bridge `ip rule 99` (`fwmark 0x1fc iif brN lookup 100`), leaving UniFi's `src_valid_mark=1` and `rp_filter=2` bridge sysctls untouched. TCP downloads use `splice(2)` (2,048 global / 256 per-client cap); **Block** resets TCP immediately and drops UDP silently while recording hits. A TCP client that is done sending leaves the caps, and the relay ends its connection once the server is quiet for 5 seconds. UDP runs `CT --notrack` on both legs (1,024 global / 64 per-client cap) and replies through one unbound `SOCK_RAW` `IPPROTO_UDP` send socket per slot and bridge (BPF drop-all filter, userspace RFC 768 checksum) so relay flows never contend with gateway UDP ports. Each proxy or mirrored-Direct flow dials Xray's private per-slot Unix socket with a per-route VLESS user (`sd.<slot>` for the default, `sd.<slot>.r.<hex>` for rules), while Xray's anonymous catch-all stays pinned to `block`. On TCP 443 and 80, if a domain rule stands above what a real address matches, the relay waits up to 500 ms for the TLS SNI or HTTP `Host` before it dials, takes the earlier of the two rules, and replays the bytes it read; the dial keeps the client's own destination IP. An address an IP **Block** rule matches is reset without that wait, and an HTTP request naming two hosts counts as nameless. A TLS hello goes by its outer SNI even with an ECH extension, since browsers send GREASE ECH to ordinary sites; real ECH exposes only its outer stand-in name, such as `cloudflare-ech.com`. UDP/443 to matched destinations redirects to closed port `53299` and returns `ICMP_PORT_UNREACH` so QUIC falls back to TCP. `mangle` drops pings to `sg4_*`, or, once the WAN guard reads back over the bridge, passes them to it for a host unreachable.
- **Whole-bridge IPv6 fallback & fail-closed fence.** For a non-Direct default, on each bridge taken whole (in `whole`, or with an `allow` list that is empty or covers all its subnets), `ip6tables filter FORWARD` (`sidegate-forward`) rejects forwarded global IPv6 (`2000::/3`, `! -o br+`) with `tcp-reset` / `icmp6-adm-prohibited` and sweeps existing bridge IPv6 conntrack flows so dual-stack clients fall back to IPv4 while inter-VLAN and local IPv6 stay intact. If a non-Direct bridge fails to compile or plumb its `ipset`, a set-free `mangle PREROUTING` fence drops public IPv4 on the authorized sources rather than failing open to WAN.
- **WAN guard.** Routing holds a network with a non-Direct default too, so a firewall rewrite that takes the chains, or a boot before `sidegated` runs, lets nothing out. `ip rule 101` (`fwmark 0/0x800 iif brN`, one per allowed source, or one for a whole bridge) looks up table `8585`, which throws private and connected LAN destinations back to UniFi's rules and refuses the rest: IPv4 through `sidegate0`, a WireGuard link with no peer, and `2000::/3` of a whole network with an `unreachable` route. `sidegate0` is there because UniFi's loose `rp_filter` admits an inbound packet only while its source has a unicast route back; a WAN interface set to strict (`1`) drops inbound connections to such a network. Mark `0x800` passes the guard: `mangle` sets it on **Direct** IP holes, on a forwarded port's answers and on clients another slot leaves on **Direct** behind a whole bridge, so without the chains those wait for the next pass as well. Each pass keeps the guard in `/data/sidegate/wan-guard` and `wan-guard6`, and at boot `sidegate-wan-guard.service` lays it before `network-pre.target`.
- **UniFi port forwards into a routed network.** Conntrack (`--ctstate DNAT --ctdir REPLY`) takes a LAN host's answers past interception and the fence, while what the host opens itself still goes to the exit. `raw` runs before conntrack, so UDP from the hosts and ports UniFi's DNAT rules name stays tracked there. A new UDP forward works from the next pass, within 10 seconds.
- **Zero-core routes & fail-open DNS.** Pure Direct/Block slots without mirrored Direct domains run without Xray. `sidegated.service` runs `sidegated dns-failopen --run-dir DIR` in `ExecStopPost` to remove port-53 redirects and their client conntrack entries. If cleanup fails, the hook retries and leaves outstanding targets in `DIR/dns-cleanup` for the next hook or daemon pass. `ip rule 100` (`to 198.18.0.0/15 unreachable`), `sg4_*`, `sidegate-forward`, and the WAN guard stay fail-closed until teardown.

### Traffic

The **Traffic** page records instead of polling a live list. A tab that presses **Record** owns the gateway's one recording through a random token it keeps in memory and sends in a header; the daemon keeps only its digest. Starting attaches live routing webhooks and LAN meter observers, so short-lived connections and sniffed hostnames stay listed after they close, then samples the flows already open to leave them out. Each row groups one slot, client, network and destination with its hits, last decision (rule and exit after balancer selection), open flows from the owner's two-second reads and LAN bytes since the start. A recording ends at Stop, after 10 minutes, at 4,096 rows or on a core restart, and is erased 30 seconds after the owner's last read while running or 60 seconds after while stopped. Rows live only in RAM. Neither the state database, the metrics writer, logs nor the event stream receives addresses. **by address** marks a Network row whose exit was picked before its name was known. The exit of a row on a route shows that route's rules with the matched one marked, and links to the route editor's tester with the destination.

## Fail-closed gates

A VPN Client slot's gate is its `pxaN` link (`UP` = open, `DOWN` = closed). The runtime Worker only opens a gate after verifying both Xray's live routing state (inbounds, rules, balancers, and `TestRoute` for TCP/UDP) and the kernel plumbing (links, rules, iptables chains).

- **While running:** Every reconciliation pass re-checks live state. Any mismatch closes the affected gate; prolonged inability to read shared kernel or Xray state closes all gates, and one link's WireGuard state only its own. A foreign `pxaN`, rule or `all.rp_filter` in the VPN Clients' way closes their gates and leaves Networks up.
- **On Xray exit:** `sidegate-core.service` calls `sidegated close-gates` in `ExecStopPost`, taking down `pxaN` links and `ip rule 98` immediately even if `sidegated` itself is stopped.
- **Out of memory:** Both services run with `OOMScoreAdjust=500`, so the kernel ends the larger of the two before any of UniFi's. `GOMEMLIMIT=256MiB` keeps garbage from doubling `sidegated`'s memory, and `MemoryMax` holds Xray to a quarter of the gateway's memory.
- **Offline exits:** A failed rule exit inside a split route switches its balancer to `blackhole` instead of falling through. When a slot's whole exit fails, its gate closes and UniFi marks the VPN Client disconnected.
- **Hitless switches:** Changing servers adds the new outbound, updates the balancer override, and removes the old outbound without touching unrelated slots. Because Xray runs in its own unit, restarting `sidegated` preserves Xray-owned VPN Client flows.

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

For a timed switch, the gateway stores the return exit and its UTC deadline in `state.db`. The return exit counts as in use. If the deadline passes while `sidegated` is down, it restores the exit before publishing its first view.

While `state.db` can't be written, the daemon refuses changes but still replaces failed servers in memory. The write that ends the fault stores those moves; a restart before it returns to the last commit.

## Authentication and security

sidegate relies on UniFi OS sessions — only Owner and Super Admin roles are admitted. Non-admin users, API keys, and peer tokens receive `403`.

- **Nginx hook.** Mounted inside UniFi's server block using UniFi's own `auth_request` include. Unauthenticated API/stream requests stay `401`; browser HTML navigations receive a `401` sign-in page (`Cache-Control: no-store`) that opens `/login` in a new tab and reloads once `api/session` answers `200` on focus (with a 30-second meta refresh fallback). Expired in-app sessions open `/login` in a new tab and auto-resume on focus without losing drafts. The hook can't keep the console down: it includes UniFi's login by a glob, which nginx passes over if a firmware update renames the file, and `sidegated` removes a hook nginx refuses and starts an nginx that failed.
- **Local proof and dual CSRF.** Nginx strips cookies and auth tokens, injects `X-Sidegate-Auth`, `X-Sidegate-Role`, and a random root-only `X-Sidegate-Proof` token checked in constant time, and proxies over a restricted Unix socket (`root` + nginx group). Writes must satisfy both UniFi's `X-Csrf-Token` check and sidegate's per-process `X-Sidegate-Csrf` header.
- **Page policy.** `index.html` carries a Content-Security-Policy, since the page shares its origin with UniFi's console: only the build's own script files run, and no other site can frame it.
- **Credentials and listeners.** The optional UniFi API key is stored by default at `/data/sidegate/network-key` (`0600`) and stripped from responses and logs. Firewall rules restrict Xray's loopback listeners to `root`.
- **Release integrity.** In-app and script installs verify HTTPS transport to the pinned GitHub repository and SHA-256 checksums.
- **Fetches through a server.** When direct WAN gets no answer, subscription refreshes, remote rulesets, and release checks retry through up to two working core servers (any HTTP response is final). TLS stays end-to-end, DNS resolves at the exit, and every hop must be public HTTPS — LAN targets and unverified LAN hops are excluded. Exits are picked by the spread selector and written to `exits.json` for the updater.

See [web/API.md](../web/API.md) for the HTTP API contract.

### Subscription URL replacement

Changing a source's URL fetches, parses, and validates the new feed first (requiring at least one usable server) before touching the stored catalogue. If the replacement would drop a pinned server or empty an in-use group, the UI names affected uses and requires confirmation before committing.

## Updates and rollback

The default channel reads only stable Latest. Opting in adds the candidate manifest and chooses the higher release. Checks belong to the settings revision that selected the channel. Each launched job keeps its own channel and rechecks the selected version before staging.

Releases live under `/data/sidegate/releases/<id>/` with Xray binaries deduplicated under `cores/<digest>/`, flipped atomically via the `current` symlink. Updates that keep the same Xray digest restart only `sidegated`, preserving Xray-owned flows, unless the release changes what a running Xray never takes again: its unit, its policy, or how an inbound is made. Each `xray.json` names those in the tag of an unused outbound, `boot.<digest>`, and a daemon that finds Xray without its own restarts it once. LAN listener and Network routing relay sessions close on every daemon restart while DNS redirects fail open until the daemon comes back.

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
