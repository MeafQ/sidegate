<p><a href="../README.md">← README</a> · <strong>English</strong> · <a href="operate.ru.md">Русский</a></p>

# Operations & troubleshooting

Run all CLI commands over SSH on the gateway as `root`. Lifecycle commands dry-run by default — pass `--yes` to apply.

- [What it changes on the gateway](#what-it-changes-on-the-gateway)
- [Verify the installation](#verify-the-installation)
- [Update](#update)
- [Build from source & manual install](#build-from-source--manual-install)
- [DNS with split routes](#dns-with-split-routes)
- [Remote access](#remote-access)
- [Troubleshooting & recovery](#troubleshooting--recovery)
- [Uninstall](#uninstall)

## What it changes on the gateway

- **`/data/sidegate`** stores releases, Xray, settings, analytics, and your UniFi API key (`0600`). Runtime state lives under `/run/sidegate` and `/run/sidegate-http`.
- **Systemd units:** `sidegated.service` (enabled at boot) and `sidegate-core.service` (Xray, started on demand).
- **Nginx hook:** `/data/unifi-core/config/http/shared-runnable-sidegate.conf`, serving `/sidegate/` behind UniFi's login.
- **UniFi VPN Clients:** sidegate only touches the clients it creates. It reads Policy Table routes to block deleting active clients and never modifies your routes.
- **Optional UniFi OS client:** when turned on from the Dashboard, adds `/etc/systemd/system/unifi-core.service.d/90-sidegate.conf` (`Group=unifi-core`, `SupplementaryGroups=root`). Removed automatically when turned off or uninstalled.

Each VPN Client slot (`1`–`8`) reserves WireGuard interface `pxaN`, subnet `10.70.N.0/30`, UDP port `5183N`, and loopback port `1234N`. The optional UniFi OS client uses loopback port `12349`. All slots share `ip rule` preferences `98`–`100`, routing table `100`, and iptables chains prefixed with `sidegate-`.

## Verify the installation

```sh
/data/sidegate/current/sidegated status
curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1/sidegate/api/state
```

`status` should report `sidegated.service: enabled, active` and `nginx hook: present`. The `curl` check should print `401` (unauthenticated).

## Update

Open **Settings → Updates** in the web UI. When a newer release is available, click **Update** and confirm — active connections stay up unless Xray itself changed, and the page reloads once the new version is running.

The UI checks GitHub releases at most once every 24 hours; turn off **Automatic checks** to disable background checks. If GitHub doesn't answer over the direct WAN, the check and the download retry through a working server.

From SSH:

```sh
/data/sidegate/current/sidegated update --yes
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

### Manual installation

Download `sidegate-vX.Y.Z-arm64.tar.gz` and `SHA256SUMS` from a release (or copy the bundle you built above), then run on the gateway:

```sh
sha256sum -c SHA256SUMS
tar -xzf sidegate-vX.Y.Z-arm64.tar.gz sidegated
./sidegated install --bundle sidegate-vX.Y.Z-arm64.tar.gz --yes
```

- Always run the **new** bundle's extracted `./sidegated`.
- To upgrade an existing install (or move from a self-built bundle to an official release), use `upgrade` instead of `install`.
- To pass the UniFi API key during CLI install instead of in the web UI, add `--api-key-stdin`.
- `./sidegated check` probes the console read-only first: Linux arm64, systemd, policy routing, WireGuard, the iptables extensions (`TPROXY`, `CONNMARK`, `CT`, `mark`, `owner`), UniFi OS's nginx hook dir and login, and free space on `/data`. It prints `[ok]`, `[warn]` or `[FAIL]` for each with a hint, and exits 1 if any hard requirement fails. `install` runs the same checks and refuses before it changes anything. An unreachable local UniFi Network (a Protect-only NVR, say) is only a warning: sidegate installs, but manages no VPN Clients.

## DNS with split routes

sidegate does not intercept DNS or use FakeDNS (routing profile DNS entries such as `DnsHosts` are ignored). Devices still resolve domains through the DNS server configured in UniFi — by default, your gateway forwarding to the ISP.

Domain rules match the hostname a connection asks for, while the socket still dials the IP returned by DNS. If your ISP poisons DNS answers, those domains can fail even when routed through a proxy. Turn on UniFi's **Encrypted DNS** on the WAN or assign a public DNS server on those networks.

## Remote access

Optional, from v0.4.0. The gateway keeps one outbound connection to a relay, and browsers reach it there with the gateway's own UI, end-to-end encrypted. Nothing on the gateway listens on the internet.

### Trust model

The relay serves the launcher page and the app it loads, so whoever runs the relay controls what code your browser runs. **Only use a relay you deploy yourself.** Noise encryption between each browser and the gateway protects the session from relay bugs, relay logs, and clients without a pairing, not from the host that serves the page.

### Deploy a relay

Both relays take a `RELAY_SECRET` of at least 32 characters. Generate it in **Settings → Remote access** (step 1 below) and set the same value on the relay.

**Cloudflare Worker (Free plan).** Needs a Cloudflare account (and GitHub for the one-click deploy button). See [relay/cloudflare/README.md](../relay/cloudflare/README.md).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MeafQ/sidegate/tree/main/relay/cloudflare)

The button copies the relay into a new repository on your GitHub account and deploys it from there; Cloudflare asks for `RELAY_SECRET` during the deploy. Or deploy with Node from a checkout:

```sh
git clone https://github.com/MeafQ/sidegate && cd sidegate/relay/cloudflare
npm install
npx wrangler secret put RELAY_SECRET
npx wrangler deploy
```

Where Cloudflare or `*.workers.dev` is throttled or blocked (such as Russia's TSPU cutting connections after ~16 KB), use a VPS relay instead. The gateway can reach a blocked relay through its Xray exits, but the browser has to reach it directly.

**Self-hosted `sidegate-relay` on a VPS.** Download `sidegate-relay-linux-amd64` or `sidegate-relay-linux-arm64` from a [release](https://github.com/MeafQ/sidegate/releases/latest). It serves plain HTTP on `127.0.0.1:8443` and refuses to start without a secret:

```sh
curl -fLo sidegate-relay https://github.com/MeafQ/sidegate/releases/latest/download/sidegate-relay-linux-amd64
chmod +x sidegate-relay
printf '%s' 'PASTE-THE-SECRET' >relay-secret && chmod 600 relay-secret
./sidegate-relay --secret-file relay-secret --cache-dir ./cache
```

- `RELAY_SECRET=… ./sidegate-relay` works too.
- `--cache-dir` keeps the app files it fetches from GitHub Releases; `--listen` moves the port.

Put TLS in front of it. A minimal Caddyfile (Caddy proxies WebSockets as is):

```caddy
relay.example.com {
	reverse_proxy 127.0.0.1:8443
}
```

With nginx, pass `Upgrade` and `Connection` headers for `/ws/`.

### Set up and pair

1. On the gateway's own page, open **Settings → Remote access**, turn on **Allow remote access**, enter the relay's `https://` address (no path), click **Generate**, copy the secret to the relay, then **Save**. The card says **Connected** once the gateway reaches the relay.
2. Click **Pair device**, then **Create link**. The link works once, for 10 minutes; whoever holds it can pair a browser.
3. Open the link on the device and click **Pair this device**. Each browser gets its own key. From then on, open the relay's address on that device.

On iPhone and iPad, Safari and a Home Screen app keep separate storage. Add the relay's address to the Home Screen first, open it from there, and paste the pairing link inside the Home Screen app.

### Permissions and recovery

- **Local only.** Turning remote access on or off, the relay URL and secret, and each device's **Allow secrets** change only on the gateway's own page. A paired device sees them read-only.
- **Allow secrets.** Off by default, per device: subscription and ruleset list URLs, server configs, and the UniFi API key. A device without it can still pair others, without secrets.
- **Unpair.** In **Settings → Remote access**, **Unpair** removes a device and every device it paired, and ends their sessions at once. **Forget** on the relay's page only drops the key from that browser.
- **Relay secret.** Pairing links live only in memory, so restarting the daemon, turning remote access off, or saving a new secret voids open links. Browsers keep the relay tag their link carried, so after a new secret each one needs a new pairing link; unpair the old entries.
- **No device left.** Over SSH, print a new pairing link (remote access must be on):

  ```sh
  /data/sidegate/current/sidegated remote pair                  # no secrets
  /data/sidegate/current/sidegated remote pair --allow-secrets
  ```

## Troubleshooting & recovery

### Failed or interrupted update

If a new release fails to start, sidegate automatically rolls back and reports **Rolled back** in **Settings → Updates**. If power was lost mid-switch, recovery runs automatically on the next daemon start.

To trigger rollback recovery manually (for example, if the UI reports **Recovery needed** or doesn't come back):

```sh
/data/sidegate/current/sidegated status
/data/sidegate/rollback/sidegated recover --yes && systemctl restart sidegated.service
```

- If `/data/sidegate/rollback/sidegated` doesn't exist, no rollback is pending.
- Do not delete `/data/sidegate/rollback/state.db` or run an older release bundle while `rollback/` is present — it holds your pre-upgrade database backup.
- If recovery still can't finish, manually run `upgrade --bundle` with the same or a newer release. Only move `/data/sidegate/rollback` aside (`mv /data/sidegate/rollback /data/sidegate/rollback.damaged`) if the rollback record itself is corrupt on disk.

### After a UniFi OS firmware update

Minor UniFi OS updates preserve `/etc/systemd/system` and keep sidegate running. A major upgrade that resets `/etc` leaves it stopped after reboot, while binaries and configuration in `/data/sidegate` remain intact — re-register the units with:

```sh
/data/sidegate/current/sidegated install --yes
```

If you use the **UniFi OS** client and its `unifi-core` drop-in was cleared, click **Re-apply** on its Dashboard tile.

### Remove the nginx hook

If the UniFi web UI has trouble loading and you want to take `/sidegate/` out of nginx right away, stop `sidegated` first so it doesn't recreate the file:

```sh
systemctl disable --now sidegated.service
rm /data/unifi-core/config/http/shared-runnable-sidegate.conf
nginx -t && nginx -s reload
```

Active Xray connections keep running without failover until you restore the service with `/data/sidegate/current/sidegated install --yes`.

## Uninstall

Move or remove any UniFi Policy Table routes pointing at sidegate VPN Clients first. Avoid deleting sidegate's VPN Clients inside UniFi manually, as UniFi removes attached traffic routes along with them.

```sh
/data/sidegate/current/sidegated uninstall --yes          # keep config, API key, and VPN Clients
/data/sidegate/current/sidegated uninstall --purge --yes  # remove everything
```

- **`uninstall --yes`** removes services, binaries, the nginx hook, the optional `unifi-core` drop-in, and analytics, keeping your settings, API key, and VPN Clients for a reinstall.
- **`uninstall --purge --yes`** also deletes `/data/sidegate` and any sidegate-owned VPN Clients with no Policy Table routes pointing at them (still-routed clients are left untouched and listed in the output).
