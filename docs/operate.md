# Operate sidegate

Run all CLI commands over SSH on the gateway as `root`.

## Update

When a newer version is available, an **Update** button appears in **Settings → About**. Click it and confirm; the page reloads automatically once the new version is running (if you have unsaved edits, a **Reload** prompt appears instead).

Opening the web UI checks for updates at most once every 24 hours unless you uncheck **Check for updates** in **Settings → About**. Details on what the check sends are in [web/API.md](../web/API.md#updates).

You can run the same update over SSH (dry-run plan first):

```sh
/data/sidegate/current/sidegated update
/data/sidegate/current/sidegated update --yes
```

Inspect update logs with `journalctl -u sidegate-update`.

To upgrade manually, run the new bundle's own `./sidegated upgrade` as in [manual installation](build.md#manual-installation), never the installed `/data/sidegate/current/sidegated`: `upgrade --bundle` refuses a bundle whose `sidegated` isn't the binary running it.

To downgrade to an older version with the same database schema, [install its bundle manually](build.md#manual-installation). Downgrading across a schema change is unsupported: the older release refuses the newer `state.db`, and the switch rolls back to the release you had.

### From v0.1.0

`v0.2.0` changed the `state.db` schema from 15 to 20 and doesn't migrate a `v0.1.0` file, so moving from `v0.1.0` to `v0.2.0` requires a clean install. While Xray is running, an in-app or CLI `update` from `v0.1.0` refuses before it switches (`planChanged`). With Xray stopped it switches and rolls back, as does a manual `./sidegated upgrade`. Either way, `v0.1.0` stays in place.

To move to `v0.2.0`, note your sources, groups, and slots, and move or remove any UniFi Policy Table routes pointing to sidegate VPN Clients, as in [Uninstall](#uninstall). Then run `/data/sidegate/current/sidegated uninstall --purge --yes`, which deletes `/data/sidegate`, including your UniFi API key, and install `v0.2.0` as on a new gateway.

## Recovering from a failed update

If the new release fails to start or cannot keep Xray running, the updater automatically rolls back and **Settings → About** reports **Rolled back**.

If an update is interrupted mid-switch (for example, by a power loss), **About** may show **Interrupted** or the page may stop responding. Recovery runs automatically the next time `sidegated` starts. To trigger it immediately:

```sh
/data/sidegate/rollback/sidegated recover --yes && systemctl restart sidegated.service
```

Recovery succeeded once the UI responds and shows either the previous version (**Rolled back**) or the new version (if the switch had already completed). **Stopped** means nothing had been switched yet. If `/data/sidegate/rollback/sidegated` does not exist, no rollback is pending. If another lifecycle command holds the lock, wait a moment and retry.

`/data/sidegate/current/sidegated status` shows an unfinished switch: the release it came from, the one it goes to, and whether the new release has answered. Once the new release has answered, `recover` keeps it and the `state.db` written under it instead of putting the old one back.

If the page still doesn't respond or reports **Recovery needed**, run recovery again first:

```sh
/data/sidegate/rollback/sidegated recover --yes && systemctl restart sidegated.service
```

If that doesn't recover, upgrade with a bundle of the **same or a newer** release, running that bundle's own `./sidegated upgrade` as in [manual installation](build.md#manual-installation).

- **Never run an older release's bundle while `/data/sidegate/rollback/` exists.** It replaces `rollback/sidegated` with its older binary, which can't restore `rollback/state.db`, the state from before the switch, over the newer `state.db`.
- **Never follow a schema version error that says to "delete the file".** `rollback/state.db` holds the state from before the switch. When the daemon migrates an older schema without that copy, it first saves one at `/data/sidegate/state.db.v<old>.bak`. `uninstall --yes` without `--purge` keeps it, and it stays as a manual restore point until you remove it.

If `upgrade` reports that the rollback record is unreadable due to disk corruption, move it aside (giving up automatic rollback) and re-run `upgrade`:

```sh
mv /data/sidegate/rollback /data/sidegate/rollback.damaged
```

## After a UniFi firmware update

If a UniFi OS firmware update clears `/etc/systemd/system`, sidegate won't start at boot and all slots stay closed. Re-register the units from the persisted `/data` installation:

```sh
/data/sidegate/current/sidegated install --yes
```

## DNS with split routes

sidegate renders no Xray `dns` block. A routing profile's DNS fields, such as `DnsHosts` or `FakeDNS`, are ignored. A client routed through a slot still resolves names with the DNS server UniFi gives it, which by default is the gateway's own resolver forwarding over the WAN.

Domain rules match the name a connection asks for, but the connection still goes to the address the client's resolver returned, and IP rules match that address. If your ISP's resolver answers some names wrongly, those sites can fail even when their domains are routed through a proxy. To avoid that, turn on UniFi's **Encrypted DNS** (DNS over HTTPS) for the WAN, or set a public DNS server on the networks whose clients use split routes.

## Remove the nginx hook

If the UniFi web UI breaks and you need to take `/sidegate/` out of nginx immediately, stop `sidegated` first (otherwise it re-installs the hook within a minute). Active proxy connections stay up via Xray without automatic failover.

```sh
systemctl disable --now sidegated.service
rm /data/unifi-core/config/http/shared-runnable-sidegate.conf
nginx -t && nginx -s reload
```

Run `/data/sidegate/current/sidegated install --yes` to restore the hook and service.

## Uninstall

First move or remove any UniFi Policy Table routes pointing to sidegate VPN Clients. Leftover routes will hit UniFi's kill switch or fall back to WAN. Do not delete sidegate VPN Clients manually in UniFi, as UniFi deletes attached traffic routes with them.

Omit `--yes` on either command to preview the plan without making changes:

```sh
/data/sidegate/current/sidegated uninstall --yes
/data/sidegate/current/sidegated uninstall --purge --yes
```

- **`uninstall --yes`** removes services, binaries, nginx config, and analytics, but preserves sources, groups, slots, your API key, and UniFi VPN Clients so a future reinstall picks up cleanly.
- **`uninstall --purge --yes`** also deletes `/data/sidegate` and removes sidegate-owned VPN Clients that have no Policy Table routes pointing to them (any routed or undeletable clients are left untouched and listed in the output).
