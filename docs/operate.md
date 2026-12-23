<p><a href="../README.md">← README</a> · <strong>English</strong> · <a href="operate.ru.md">Русский</a></p>

# Operations & troubleshooting

Run all CLI commands over SSH on the gateway as `root`. Lifecycle commands dry-run by default — pass `--yes` to apply.

- [What it changes on the gateway](#what-it-changes-on-the-gateway)
- [Networks](#networks)
- [LAN listeners](#lan-listeners)
- [Verify the installation](#verify-the-installation)
- [Update](#update)
- [Build from source & manual install](#build-from-source--manual-install)
- [DNS with split routes](#dns-with-split-routes)
- [CLI & remote management](#cli--remote-management)
- [Troubleshooting & recovery](#troubleshooting--recovery)
- [Uninstall](#uninstall)

## What it changes on the gateway

- **`/data/sidegate`** stores releases, Xray, settings, and analytics. Runtime state lives under `/run/sidegate` and `/run/sidegate-http`.
- **UniFi Network API key.** Only WireGuard VPN Clients require a key. It also enables device names in **Traffic**, the UniFi client pickers in connections, and names for VLANs without DHCP. Without a key, enter IPv4 addresses and subnets manually. To add a key, generate it in UniFi Network under **Settings → Control Plane → Integrations** and paste it into sidegate’s **Settings → UniFi**. By default, sidegate stores the key in `/data/sidegate/network-key` (`0600`).
- Run `sidegate` for the menu or `sidegate status` for gateway status. If the name is taken or `/usr/local/bin` is read-only, use `/data/sidegate/current/sidegate`. Both paths follow upgrades and rollbacks.
- **Systemd units:** `sidegated.service` (enabled at boot), `sidegate-wan-guard.service` (runs with it, before the network is up) and `sidegate-core.service` (Xray, started on demand).
- **Nginx hook:** `/data/unifi-core/config/http/shared-runnable-sidegate.conf`, serving `/sidegate/` behind UniFi's login.
- **UniFi VPN Clients:** sidegate only touches the clients it creates. It reads Policy Table routes to block deleting active clients and never modifies your routes.
- **Optional UniFi OS client:** when turned on from the Dashboard, adds `/etc/systemd/system/unifi-core.service.d/90-sidegate.conf` (`Group=unifi-core`, `SupplementaryGroups=root`). Removed automatically when turned off, uninstalled, or when a firmware update drops that group, without which `unifi-core` can't start under it.

Each VPN Client slot (`1`–`8`) reserves WireGuard interface `pxaN`, subnet `10.70.N.0/30`, UDP port `5183N`, and loopback port `1234N`. The optional UniFi OS client uses loopback port `12349`. All slots share `ip rule` preferences `98`–`101`, routing table `100`, iptables chains prefixed with `sidegate-`, and (when Network routing uses IP rules) `ipset` sets prefixed with `sg4_`. Network routing with domain rules also guards `198.18.0.0/15` via `ip rule 100` and restores native DNS via `sidegated dns-failopen --run-dir DIR` in `sidegated.service`'s `ExecStopPost`. Networks with a non-Direct default add routing table `8585`, the WireGuard interface `sidegate0`, and the files `wan-guard` and `wan-guard6` in `/data/sidegate`.

## Networks

On the **Dashboard**, open **Add connection → Network**. Choose one or more UniFi networks and any exit — a server, group, source, **All servers**, **Direct**, **Block**, or any split **route**. New networks start on **Direct** (no interception) until you pick an exit. Bridge IPv4 addresses are tracked automatically.

A network no other connection uses is taken with **All clients**, whatever UniFi later makes of its subnets, and no other connection can then use it. Add clients to narrow it: devices, IPv4 addresses, subnets and ranges such as `50-99`. Remove the last of them and it takes all clients again. **Add another network** puts one more in the same connection, with clients of its own. Connections share a network by taking separate parts of it, and on a shared one you pick at least one client or range, or **Everyone else**. The bar over the client list shows who has what: press an unassigned part to take it, or your own to let it go. A connection holds at most 64 entries (51 on five networks narrowed to clients, fewer on more), and a range that isn't a round subnet takes several. Networks, proxies and port forwards share a limit of 32 connections.

- **Native speed for Direct traffic.** With **Direct** (or unmatched destinations on a Direct-default route, plus explicit Direct IP rules on any route), traffic never enters sidegate or Xray and stays on UniFi with native IPv6, QUIC, and hardware offload.
- **TCP and UDP.** Routed destinations carry TCP and non-443 UDP through their exit; UDP/443 returns port unreachable so browsers fall back to TCP. No exit carries ping: under a non-Direct default it gets host unreachable at once, and under a Direct one an address an IP rule matches stays silent. **Block** resets TCP, drops UDP silently, and returns `NXDOMAIN` for blocked domains.
- **Domain routes vs. leaf / IP-only exits.** Routes with domain rules intercept port-53 DNS for selected clients (IPv6 only with **All clients**) and assign temporary FakeIP addresses (`198.18.1.0`–`198.19.255.254`) to matched proxied domains (and to Direct domain exceptions that sit above an IP rule or non-Direct default, while passing LAN/private answers through natively). Leaf exits (server, group, source, **Block**) and IP-only routes skip DNS interception completely. A device that got a real address from DoH, its own DNS or its cache still follows domain rules on TCP ports 443 and 80, in route order with the IP rules, by the name in its TLS or HTTP request. The device picks that name itself, so an IP **Block** rule always takes precedence over it, wherever it stands in the route. In **Traffic**, **by address** marks a connection whose exit was picked before its name was known.
- **IPv6 handling.** On networks taken with **All clients** and a non-Direct default, sidegate rejects forwarded global IPv6 (`2000::/3`, sparing inter-VLAN and local addresses) so dual-stack devices fall back to IPv4. Clients you pick are IPv4 only, so a network with any keeps its IPv6 on UniFi.
- **Never out by the WAN.** A network with a non-Direct default stays closed while sidegate is stopped, during a firewall reload, and at boot until sidegate runs. See [A network is offline without sidegate](#a-network-is-offline-without-sidegate).
- **UniFi port forwards.** Forwards to a device on a routed network keep working: its answers leave by the WAN, and connections it opens itself use the exit. A new UDP forward can take 10 seconds.
- **Limits to keep in mind.** Cached Direct DNS answers can delay rule changes by up to 5 minutes. A connection to a real address skips domain rules when the address falls to a Direct IP rule or a Direct default (it never enters sidegate), on ports other than 443 and 80, over UDP, when its name takes over half a second to come, and when an HTTP request names two hosts. With real Encrypted Client Hello (ECH), rules see only the outer stand-in name, such as `cloudflare-ech.com`. IP rules and the default still apply. On routed VLANs, keep DHCP DNS on Auto in UniFi: devices given another server send their DNS past sidegate, and the Network's settings name it. Turn off UniFi's Content Filtering and Ad Blocking there too: they conflict with domain rules, as sidegate bypasses them or they answer DNS first. Proxied traffic (and mirrored Direct domain exceptions) terminates at the gateway's `INPUT` path, bypassing UniFi's client Pause, Policy Table rules, and CyberSecure IDS/IPS. Local networks and connected LAN subnets always stay on UniFi. Connections and DNS queries share out fixed limits; `journalctl -u sidegated | grep 'over a limit'` shows what went past one.

## LAN listeners

On the **Dashboard**, open **Add connection** and choose **Proxy** or **Port forward**. Pick one or more UniFi networks, a port from 1024 to 65535, and an exit or route. Up to 32 combined Networks, proxies, and forwards can run alongside the eight UniFi VPN Clients; gateway IPv4 addresses follow each selected bridge automatically.

- **Proxy** accepts HTTP and SOCKS5 on one TCP port, with optional username and password. UDP is on by default. The client must support SOCKS5 UDP ASSOCIATE, keep its TCP control connection open, and be able to reach the temporary UDP port returned by the proxy. A passing UDP DNS check does not guarantee that QUIC will work.
- **Port forward** sends TCP, UDP or both to one fixed host and port. Forwards have no sign-in, so restrict the client networks.
- **Allowed clients** defaults to each selected network's connected subnets. Pick clients from UniFi or enter IPv4 addresses and CIDRs. Prefer a Fixed IP. If a Dynamic IP changes, the old address stays on the list. Separate pasted entries with spaces, commas or line breaks. Packets must arrive on one of the selected bridges. Listing another VLAN's subnet does not open a socket on its bridge.

Use domain rules for destinations supplied by name. The gateway does not resolve those names to match IP lists. Without a matching domain rule, the route's default exit applies. Direct uses IPv4 over the WAN and blocks local destinations.

## Verify the installation

```sh
sidegate status
curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1/sidegate/api/state
```

`status` should report `sidegated.service: enabled, active` and `nginx hook: present`. The `curl` check should print `401` (unauthenticated).

## Update

Open **Settings → Updates** (or click the update icon on **Settings**), click **Update**, and confirm. Restarting sidegate closes Network, proxy, and port forward relay connections (DNS fails open until the daemon restarts); VPN Client flows stay up when Xray doesn't need a restart.

Only stable releases are offered by default. Enable **Release candidates** in **Settings → Updates** to include `-rc.N` prereleases in both the UI and `sidegate update`. To move from `v0.3.0` to a release candidate, run the candidate's `install.sh` command — it verifies and keeps the bundle, then prints the exact `upgrade --bundle` command to run.

Background checks run at most once every 24 hours (disable with **Automatic checks**) and retry through a working server if GitHub is unreachable over direct WAN.

From SSH:

```sh
sidegate update --yes
```

Inspect updater logs with `journalctl -u sidegate-update`.

### Downgrading

Downgrades work via [manual installation](#manual-installation) only between releases that share the same database schema. If the older build doesn't understand the newer database, it refuses to start and rolls back to what you had.

To move from `v0.5` back to `v0.4`, run `v0.5`'s `sidegate uninstall --purge --yes` first so Network routing's `nat` rules, WAN and `198.18.0.0/15` guards, and `sg4_*` ipsets are removed cleanly before reinstalling `v0.4`.

## Build from source & manual install

Self-built bundles work like official releases, except the **Updates** card is hidden because no release feed is baked in.

Requires Git, Go 1.27+, Node 22.22+ with npm, `curl`, and `unzip` on macOS or Linux. The script downloads the Xray version pinned in [deploy/xray.pin](../deploy/xray.pin) and checks its SHA-256 hash.

```sh
git clone https://github.com/MeafQ/sidegate && cd sidegate
bundle=$(scripts/build-bundle.sh)
scp "$bundle" root@GATEWAY:sidegate.tar.gz
```

For development on a test gateway that already runs sidegate, run `scripts/deploy-dev.sh root@GATEWAY` from your checkout. It builds and installs a local development bundle without publishing a release.

### Manual installation

Download `sidegate-vX.Y.Z-arm64.tar.gz` and `SHA256SUMS` from a release (or copy the bundle you built above), then run these commands in a fresh directory on the gateway. The archive uses the service name `sidegated`. The installer names the command `sidegate`.

```sh
sha256sum -c SHA256SUMS
tar -xzf sidegate-vX.Y.Z-arm64.tar.gz sidegated && mv sidegated sidegate
./sidegate install --bundle sidegate-vX.Y.Z-arm64.tar.gz --yes
```

- Always run the **new** bundle's extracted `./sidegate`.
- To upgrade an existing install (or move from a self-built bundle to an official release), use `upgrade` instead of `install`.
- To pass the UniFi API key during CLI install instead of in the web UI, add `--api-key-stdin`.
- `./sidegate check` checks the platform, systemd, policy routing, base Netfilter features, UniFi OS services, and space on `/data`. It exits with code 1 if a requirement fails. Separate warnings identify missing features for Network, VPN Client (including WireGuard), or UniFi OS connections. `install` runs the same checks before making changes.

## DNS with split routes

VPN Clients, the UniFi OS client, and LAN listeners do not intercept DNS or use FakeDNS (routing profile DNS entries such as `DnsHosts` are ignored). Devices resolve domains through the DNS server configured in UniFi, and domain rules match the hostname a connection asks for while dialing the resolved IP. Only HTTP and TLS over TCP show that hostname, and real Encrypted Client Hello (ECH) shows just its outer stand-in name, such as `cloudflare-ech.com`. UDP follows IP rules and the default exit, unless an app gives a **Proxy** the hostname or a **Port forward** targets one. On VPN Clients and UniFi OS, all UDP from one source port keeps the exit its first packet took until it has been quiet for two to three minutes. If your ISP poisons DNS answers, enable UniFi's **Encrypted DNS** on the WAN or assign a public DNS server on those networks.

**Networks** work differently: for routes with explicit domain rules, sidegate intercepts LAN port-53 DNS on the chosen bridge, assigns temporary FakeIP addresses (`198.18.1.0`–`198.19.255.254`) to matched proxied domains (and to Direct domain rules overridden by later IP rules or a non-Direct default), answers blocked domains with `NXDOMAIN`, and forwards all other queries to UniFi's local resolver. It also answers `NXDOMAIN` for the names Firefox's automatic DoH and Apple's iCloud Private Relay check first, so both stay off there and domain rules see the device's lookups. Leaf exits and IP-only routes skip DNS interception, so the **Encrypted DNS** advice above applies to those Networks too.

## CLI & remote management

Run `sidegate` over SSH (as `root`) or remotely from [UniFi Site Manager](https://unifi.ui.com/):

1. In Site Manager, open **Network → UniFi Devices → \<gateway\> → Settings → Debug**.
2. Run `sidegate` (or `/data/sidegate/current/sidegate` if `/usr/local/bin` isn't in `PATH`). Run `sidegate status` for a quick health check.
3. Pick a connection by number to view or switch its exit, test servers, or refresh subscriptions (`r` reload, `n`/`p` page, `0` back, `q` quit).
4. CLI switches last one hour on every connection, including UniFi OS. Choose **Keep** to make the switch permanent or **Revert** to return immediately.

### Switching exits on the Dashboard

Selecting an exit applies it immediately. **Always** is the default. For a temporary switch, select **1h**, **4h** or **24h** before choosing the exit. The gateway runs the timer even if you close the page. Open the timer on the tile to keep the new exit or revert early.

If no usable server remains, **UniFi OS** automatically falls back to WAN over IPv4 (its IPv6 stays refused), and a **VPN Client** disconnects. While it is disconnected, each UniFi Policy Table route to it follows its own **Kill Switch**: on, UniFi blocks the traffic; off, UniFi sends it out the WAN. One failed exit of a split route doesn't disconnect the client: sidegate blocks that exit's traffic itself. The client's tile says **Kill Switch off** while a route has it off.

## Troubleshooting & recovery

### Failed or interrupted update

If a new release fails to start, sidegate automatically rolls back and reports **Rolled back** in **Settings → Updates**. If power was lost mid-switch, recovery runs automatically on the next daemon start.

To trigger rollback recovery manually (for example, if the UI reports **Recovery needed** or doesn't come back):

```sh
/data/sidegate/current/sidegate status
/data/sidegate/rollback/sidegate recover --yes && systemctl restart sidegated.service
```

- If `/data/sidegate/rollback/` is absent, no rollback is pending.
- Do not delete `/data/sidegate/rollback/state.db` or run an older release bundle while `rollback/` is present — it holds your pre-upgrade database backup.
- If recovery still can't finish, manually run `upgrade --bundle` with the same or a newer release. Only move `/data/sidegate/rollback` aside (`mv /data/sidegate/rollback /data/sidegate/rollback.damaged`) if the rollback record itself is corrupt on disk.

### After a UniFi OS firmware update

After reboot, check `sidegate status`. An ordinary start of `sidegated.service` restores a missing command link. If the firmware also removed the service but kept `/data/sidegate`, re-register the installed release over SSH as root. This uses the existing files without downloading a bundle.

```sh
/data/sidegate/current/sidegate install --yes
```

If you use the **UniFi OS** client and its `unifi-core` drop-in was cleared, click **Re-apply** on its Dashboard tile.

### Storage that can't be written

If `/data` fills up or turns read-only, sidegate keeps routing with its last saved settings and still replaces a server that fails. It refuses changes, records no statistics and doesn't end a timed switch. The page's banner and `sidegate status` name the fault, and `df -h /data` shows the space left. Sidegate retries by itself and saves the replacements once writes work again. If it restarts before that, it goes back to the last saved server.

### A VPN Client says **Limit reached** or **UniFi refused**

UniFi allows 8 VPN Clients, counting your own and the disabled ones. At **Limit reached**, delete one you don't need in UniFi, and sidegate creates the missing one within a minute. **UniFi refused** means UniFi didn't accept a client's settings. Sidegate sends them again every minute, and its log has UniFi's reason:

```sh
journalctl -u sidegated | grep 'unifi: slot'
```

### A network is offline without sidegate

If `sidegated` can't run and a network with a non-Direct default has to go out by the WAN meanwhile, take sidegate out of the boot and reboot. `/data/sidegate/current/sidegate install --yes` brings it back.

```sh
systemctl disable sidegated.service && reboot
```

### Remove the nginx hook

If the UniFi web UI has trouble loading and you want to take `/sidegate/` out of nginx right away, stop `sidegated` first so it doesn't recreate the file:

```sh
systemctl disable --now sidegated.service
rm /data/unifi-core/config/http/shared-runnable-sidegate.conf
nginx -t && systemctl restart nginx
```

Active Xray connections keep running without failover until you restore the service with `/data/sidegate/current/sidegate install --yes`.

## Uninstall

Move or remove any UniFi Policy Table routes pointing at sidegate VPN Clients first. Avoid deleting sidegate's VPN Clients inside UniFi manually, as UniFi removes attached traffic routes along with them.

```sh
sidegate uninstall --yes          # keep config, API key, and VPN Clients
sidegate uninstall --purge --yes  # remove everything
```

- **`uninstall --yes`** removes services, binaries, the nginx hook, the optional `unifi-core` drop-in, and analytics, keeping your settings, API key, and VPN Clients for a reinstall.
- **`uninstall --purge --yes`** also deletes `/data/sidegate` and any sidegate-owned VPN Clients with no Policy Table routes pointing at them (still-routed clients are left untouched and listed in the output).
