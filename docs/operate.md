<p><a href="../README.md">← README</a> · <strong>English</strong> · <a href="operate.ru.md">Русский</a></p>

# Operations & troubleshooting

Run all CLI commands over SSH on the gateway as `root`. Lifecycle commands dry-run by default — pass `--yes` to apply.

- [What it changes on the gateway](#what-it-changes-on-the-gateway)
- [LAN listeners](#lan-listeners)
- [Verify the installation](#verify-the-installation)
- [Update](#update)
- [Build from source & manual install](#build-from-source--manual-install)
- [DNS with split routes](#dns-with-split-routes)
- [Remote access](#remote-access)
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

When **Update available** appears above **Settings**, select it to open **Updates**. You can also open **Settings → Updates** at any time. Select **Update** and confirm. The page reloads when the new version starts. Restarting sidegate closes LAN proxy and port forward connections. Existing VPN Client connections can stay up if Xray does not need a restart.

Only stable releases are offered by default. Turn on **Release candidates** to check both channels from the page and over SSH. The higher version wins, with the final release above its own candidates. Anyone with repository access can see prereleases on GitHub. Turning the switch off leaves the installed build in place. After migration to schema 24, earlier builds using schemas 21–23 cannot open this database.

To move from v0.3.0 to a candidate, use the install command from the chosen release's notes. If a different version is installed, the installer retains the checked bundle and prints an exact `upgrade --bundle` command. That command cleans up the temporary files after a successful upgrade.

The UI checks GitHub releases at most once every 24 hours; turn off **Automatic checks** to disable background checks. If GitHub doesn't answer over the direct WAN, the check and the download retry through a working server.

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

## Remote access

sidegate has no relay or remote service of its own. Reach `https://<gateway-address>/sidegate/` the same way you reach the gateway's UniFi OS page: on the LAN, or over a private route into the site such as a VPN. Then sign in to UniFi as usual. Only Owner and Super Admin accounts can open it. UniFi describes [local management](https://help.ui.com/hc/en-us/articles/28457353760919-UniFi-Local-Management) and [private network access](https://help.ui.com/hc/en-us/articles/30050679793431-UniFi-Remote-Access-VPN-and-Port-Forwarding). Opening the UniFi portal alone does not give you a route to `/sidegate/`.

### When only Site Manager opens

In **Network → Policy Table**, you can route selected devices or VLANs through a different, already configured VPN Client. This changes which connection those devices use. It leaves the exit selected inside each sidegate connection alone. See [UniFi policy-based routing](https://help.ui.com/hc/en-us/articles/12566175125783-UniFi-Gateway-Policy-Based-Routing).

The [Cloud Connector](https://developer.ui.com/network/v10.6.106/connectorpost) forwards UniFi application API calls. A Site Manager API key does not supply the Owner or Super Admin browser session required by `/sidegate/`.

### Recovery in Debug

If the gateway is online in Site Manager, open **Network → UniFi Devices → gateway → Settings → Debug**. The [Debug Console](https://help.ui.com/hc/en-us/articles/204909374-Connecting-to-UniFi-with-Debug-Tools-SSH) needs a working UniFi OS. In a gateway shell with root access, run

```sh
sidegate
```

If the shell omits `/usr/local/bin` from `PATH` or the name is taken, run `/data/sidegate/current/sidegate` with no arguments.

Check the gateway name and WAN status first. Pick a connection by number to see its exit and any timed return. Use `r` to reload, `n` and `p` to page through longer lists, `0` to go back and `q` to quit. Browsing leaves the configuration alone.

- On active UniFi OS, a new exit starts a [five-minute trial](#try-an-exit-for-5-minutes). Other connections switch for one hour. Both return to the previous exit unless you choose **Keep**. **Revert** returns immediately. Check that the new path works before keeping it.
- **Test a server** updates its health. **Subscriptions** lets you refresh an existing feed. Both can change which server carries traffic.
- Review the action in Debug and type `yes` to confirm or press Enter to cancel. If the answer is lost, use `retry` at that prompt to repeat the same request. If Debug disconnects, reopen the menu and check the current state.

### Before upgrading a build with the relay

Some v0.4 development builds offered a relay and paired browsers. The release removes both. After the upgrade, paired browsers and the relay address no longer open the gateway. If a paired browser is your only way into a site, set up another route and test a fresh sign-in through it before you upgrade. Once the upgrade is done, sidegate no longer uses your relay, so you can shut it down.

### Several sites

Bookmark each gateway's `/sidegate/` page at an address that only that site uses. Before you change anything, check the gateway name in the tab title and the address in the address bar. Repeated default hostnames and overlapping LAN subnets can point two bookmarks at the same gateway. A name in the tab helps you notice this, but it cannot fix a routing conflict.

### Keep UniFi OS reachable

If UniFi OS goes through a proxy exit, give it a dedicated group with servers from at least two independent providers that this site can actually reach. Two subscriptions on the same infrastructure can fail together. The group can use either member during normal operation, and no standby service or extra account is involved.

- If the current server fails, the group can switch to another member. If no usable exit remains, gateway traffic falls back to WAN. A Block rule in its route still blocks.
- A server can pass sidegate's checks and still fail to carry UniFi cloud traffic.
- If the private route and every outgoing path fail together, nothing remote can reach the gateway until the connection returns.

sidegate cannot guarantee access through the outage of a single server or a WAN failure.

The first time you turn on the UniFi OS client there is no earlier exit to return to. Do it over a local or private connection you have already tested, then sign in again through it.

### Try an exit for 5 minutes

On a running UniFi OS connection, choose **Try for 5 min** instead of **Switch permanently** to test an exit. **Switch permanently** stays available for repairs.

- Before the trial starts, the page shows the exit it will return to. If that exit is already reported down, switch permanently instead, because returning to it could cut access.
- A trial cannot overlap a 1, 4 or 24 hour timed switch. End that switch first with **Keep** or **Revert now**.
- While a trial runs, every page shows the site, the exit it returns to, the time left, **Revert now** and **Keep**. Only **Keep** makes the trial permanent. Reopening the page or a passing check does not.
- The gateway keeps the timer, so closing the tab does not stop it. When the time runs out, it returns to the recorded exit. If the daemon restarts during a trial, the trial ends immediately and the exit returns.
- The trial returns to the exit itself, not a copy of it. If that exit is a group, it uses the group's members at that moment, with normal failover and the WAN fallback. If it is a server the provider has since removed, gateway traffic falls back to WAN.
- The trial covers only the exit choice. Changes to groups, routes, rulesets, subscriptions, the on/off switch, apps and LAN listeners stay as they are.

### Change a subscription URL

When you change the URL of an existing source, sidegate downloads the new URL first and checks it the same way as a refresh. If the download or parsing fails, or the list has no usable servers, nothing changes. The old URL and servers stay, the error appears under the field, and your draft stays for correction.

If the new list would remove a pinned server or empty a group in use, the page names those uses and asks before saving. The confirmation applies only to the change you reviewed. sidegate saves the list it checked, without a second download. A list that parses can still have unreachable servers. For a risky change of provider, add the new subscription as a separate source, test it, then change the group.

Automatic refreshes do not run this check, since providers can replace a whole list.

### Field check

**Phone and gateway reach UniFi separately.** A phone may need its usual VPN to reach [Site Manager](https://unifi.ui.com/). The gateway may need its own UniFi OS exit to stay connected to UniFi. Opening the portal tests the phone’s path. Seeing fresh data from the site confirms access at that moment. [Site Manager can also use a direct connection](https://help.ui.com/hc/en-us/articles/20680072882967-UniFi-Remote-Management-via-Site-Manager), so this alone cannot tell you which path worked.

#### Read-only checks

1. **UniFi management.** In Site Manager, select the site and open Network. If available, select the gateway under **UniFi Devices → Settings → Debug**. Running `sidegate status` there checks that the console can reach sidegate on this gateway. The [Debug Console](https://help.ui.com/hc/en-us/articles/204909374-Connecting-to-UniFi-with-Debug-Tools-SSH) needs a running UniFi OS and can disappear with the management connection.
2. **Direct access.** If the device already has a route to the gateway, open its `/sidegate/` bookmark in a private window. Sign in and check the gateway name and address. A VPN that only reaches Site Manager may give you no route to this address. On the LAN, an unauthenticated read of `/sidegate/api/state` should return `401`.
3. **If the site goes offline**, check [UniFi service status](https://status.ui.com/) and the [remote management requirements](https://help.ui.com/hc/en-us/articles/115012240067-Enabling-UniFi-Remote-Management). A working web request tests only one destination. A request from a root shell can go directly over WAN even while UniFi OS uses a proxy. Avoid switching exits on this evidence alone.

#### Recovery drills

Use the [isolated lab](../lab/README.md#gateway-recovery) for lost exits and management traffic failures. Failover can take tens of seconds. A five-minute trial limits how long an unconfirmed selection lasts, with no guarantee of uninterrupted service.

On spare hardware or during planned downtime with local access, check that a fresh LAN sign-in works without WAN. Restore WAN before trying another exit. Start **Try for 5 min**, close the tab and verify that UniFi OS returns to its original exit. In a separate trial, check **Revert now** from a fresh session. Verify the site is accessible through the intended path before choosing **Keep**.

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
