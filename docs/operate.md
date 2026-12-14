<p><a href="../README.md">← README</a> · <strong>English</strong> · <a href="operate.ru.md">Русский</a></p>

# Operations & troubleshooting

Run all CLI commands over SSH on the gateway as `root`. Lifecycle commands dry-run by default — pass `--yes` to apply.

- [What it changes on the gateway](#what-it-changes-on-the-gateway)
- [LAN listeners](#lan-listeners)
- [Verify the installation](#verify-the-installation)
- [Update](#update)
- [Build from source & manual install](#build-from-source--manual-install)
- [DNS with split routes](#dns-with-split-routes)
- [CLI & remote management](#cli--remote-management)
- [Troubleshooting & recovery](#troubleshooting--recovery)
- [Uninstall](#uninstall)

## What it changes on the gateway

- **`/data/sidegate`** stores releases, Xray, settings, analytics, and your UniFi API key (`0600`). Runtime state lives under `/run/sidegate` and `/run/sidegate-http`.
- Run `sidegate` for the menu or `sidegate status` for gateway status. If the name is taken or `/usr/local/bin` is read-only, use `/data/sidegate/current/sidegate`. Both paths follow upgrades and rollbacks.
- **Systemd units:** `sidegated.service` (enabled at boot) and `sidegate-core.service` (Xray, started on demand).
- **Nginx hook:** `/data/unifi-core/config/http/shared-runnable-sidegate.conf`, serving `/sidegate/` behind UniFi's login.
- **UniFi VPN Clients:** sidegate only touches the clients it creates. It reads Policy Table routes to block deleting active clients and never modifies your routes.
- **Optional UniFi OS client:** when turned on from the Dashboard, adds `/etc/systemd/system/unifi-core.service.d/90-sidegate.conf` (`Group=unifi-core`, `SupplementaryGroups=root`). Removed automatically when turned off or uninstalled.

Each VPN Client slot (`1`–`8`) reserves WireGuard interface `pxaN`, subnet `10.70.N.0/30`, UDP port `5183N`, and loopback port `1234N`. The optional UniFi OS client uses loopback port `12349`. All slots share `ip rule` preferences `98`–`100`, routing table `100`, and iptables chains prefixed with `sidegate-`.

## LAN listeners

On the **Dashboard**, open **Add connection** and choose **Proxy** or **Port forward**. Pick the bridge and its exact IPv4 address, a port from 1024 to 65535, and an exit or route. Up to 32 listeners can run alongside the eight UniFi VPN Clients.

- **Proxy** accepts HTTP and SOCKS5 on one TCP port, with optional username and password. UDP is on by default. The client must support SOCKS5 UDP ASSOCIATE, keep its TCP control connection open, and be able to reach the temporary UDP port returned by the proxy. A passing UDP DNS check does not guarantee that QUIC will work.
- **Port forward** sends TCP, UDP or both to one fixed host and port. Forwards have no sign-in, so restrict the client networks.
- **Allowed from** defaults to the selected address's subnet. Enter IPv4 networks one per line, such as `192.168.1.7/32` for one computer. Packets must arrive on the selected bridge. Listing another VLAN's subnet does not open a socket on its bridge.

Use domain rules for destinations supplied by name. The gateway does not resolve those names to match IP lists. Without a matching domain rule, the route's default exit applies. Direct uses IPv4 over the WAN and blocks local destinations.

## Verify the installation

```sh
sidegate status
curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1/sidegate/api/state
```

`status` should report `sidegated.service: enabled, active` and `nginx hook: present`. The `curl` check should print `401` (unauthenticated).

## Update

Open **Settings → Updates** (or click the update icon on **Settings**), click **Update**, and confirm. Restarting sidegate closes LAN proxy and port forward connections; VPN Client flows stay up when Xray doesn't need a restart.

Only stable releases are offered by default. Enable **Release candidates** in **Settings → Updates** to include `-rc.N` prereleases in both the UI and `sidegate update`. To move from `v0.3.0` to a release candidate, run the candidate's `install.sh` command — it verifies and keeps the bundle, then prints the exact `upgrade --bundle` command to run.

Background checks run at most once every 24 hours (disable with **Automatic checks**) and retry through a working server if GitHub is unreachable over direct WAN.

From SSH:

```sh
sidegate update --yes
```

Inspect updater logs with `journalctl -u sidegate-update`.

### Downgrading

Downgrades work via [manual installation](#manual-installation) only between releases that share the same database schema. If the older build doesn't understand the newer database, it refuses to start and rolls back to what you had.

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
- `./sidegate check` probes the console read-only first: Linux arm64, systemd, policy routing, WireGuard, the iptables extensions (`TPROXY`, `CONNMARK`, `CT`, `mark`, `owner`), UniFi OS's nginx hook dir and login, and free space on `/data`. It prints `[ok]`, `[warn]` or `[FAIL]` for each with a hint, and exits 1 if any hard requirement fails. `install` runs the same checks and refuses before it changes anything. An unreachable local UniFi Network (a Protect-only NVR, say) is only a warning: sidegate installs, but manages no VPN Clients.

## DNS with split routes

sidegate does not intercept DNS or use FakeDNS (routing profile DNS entries such as `DnsHosts` are ignored). Devices still resolve domains through the DNS server configured in UniFi — by default, your gateway forwarding to the ISP.

Domain rules match the hostname a connection asks for, while the socket still dials the IP returned by DNS. If your ISP poisons DNS answers, those domains can fail even when routed through a proxy. Turn on UniFi's **Encrypted DNS** on the WAN or assign a public DNS server on those networks.

## CLI & remote management

- **Web UI:** open `https://<gateway-ip>/sidegate/` on your LAN or over a VPN into the site, signed in to UniFi as an Owner or Super Admin.
- **Remote CLI (via UniFi Site Manager):** when you don't have a VPN into the site, you can still manage sidegate remotely through UniFi's built-in Debug terminal:
  1. In [UniFi Site Manager](https://unifi.ui.com/), open **Network → UniFi Devices → \<gateway\> → Settings → Debug**.
  2. Run `sidegate` (or `/data/sidegate/current/sidegate` if `/usr/local/bin` isn't in `PATH`). Run `sidegate status` for a quick health check.
  3. Pick a connection by number to view or switch its exit, test servers, or refresh subscriptions (`r` reload, `n`/`p` page, `0` back, `q` quit).
  4. CLI exit switches are temporary by default (5 minutes for active UniFi OS, 1 hour for other connections) and revert automatically unless you choose **Keep**; **Revert** returns immediately.

The same `sidegate` interactive menu works over SSH as `root`.

### Try an exit for 5 minutes

When changing the exit of a running **UniFi OS** connection, choose **Try for 5 min** to test it safely. The timer runs on the gateway (closing the browser tab won't stop it) and automatically reverts unless you click **Keep**—or immediately if `sidegated` restarts. If no usable exit remains, UniFi OS falls back to WAN.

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

### Remove the nginx hook

If the UniFi web UI has trouble loading and you want to take `/sidegate/` out of nginx right away, stop `sidegated` first so it doesn't recreate the file:

```sh
systemctl disable --now sidegated.service
rm /data/unifi-core/config/http/shared-runnable-sidegate.conf
nginx -t && nginx -s reload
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
