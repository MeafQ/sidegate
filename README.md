# sidegate

[Xray](https://github.com/XTLS/Xray-core) for ARM64 UniFi OS gateways. sidegate turns your proxy servers into native UniFi WireGuard VPN Clients, keeping device, VLAN, and domain routing in UniFi's Policy Table.

> **Beta (`0.x`):** Early beta, tested on UniFi Cloud Gateway Ultra (UniFi OS 6.0.4, Network 11.0.99). Other ARM64 UniFi OS gateways (Cloud Gateway Max/Fiber, Dream Machine, Dream Router) share the same stack but are untested. Expect breaking changes before `1.0`.

![sidegate Dashboard showing VPN Clients and their assigned exits](docs/img/dashboard.png)

## How it works

- **Native UniFi routing.** Exits appear as standard WireGuard VPN Clients — route devices, VLANs, apps, or domains in UniFi's Policy Table without a second routing stack.
- **Up to 8 simultaneous exits with reusable split routes.** Run independent tunnels side by side, and build shareable **split routes** from ordered domain or IPv4 CIDR **rule lists** (manual or auto-refreshing remote URLs in plain/Xray, Clash/Mihomo YAML, Surge, sing-box JSON, AdGuard, or hosts format) to send matching traffic to a different exit, **Direct**, or **Block**. Assign one split route to one or more VPN Clients; offline rule exits fail closed without dropping healthy routes on the same VPN Client.
- **Unpacked configs, custom groups.** Parses share links, Xray JSON, sing-box, Clash, and SIP008 feeds into individual, deduplicated servers — stripping provider routing and DNS rules so you can build rule-based or hand-picked groups, or use the built-in **All servers** exit across multiple subscriptions.
- **Daemon-driven failover.** Ranks servers by latency, jitter, and 7-day stability using active TCP/UDP checks, passive TCP stall detection, and WAN outage tracking — replacing Xray's built-in observatory with two-round failover confirmation, fast recovery from slow picks, and manual server overrides.
- **Modern Xray protocols.** Supports VLESS, VMess, Trojan, Shadowsocks, Hysteria2, SOCKS, and HTTP — including Reality (with `mldsa65Verify`), XHTTP, ECH, VLESS encryption, TCP fragmentation, and Xray v26 `finalmask` / Salamander.

## Install

Installation adds two systemd services and mounts the web UI behind UniFi's login. [What gets installed](docs/install.md#what-it-changes-on-the-gateway) · [Uninstall](docs/operate.md#uninstall)

SSH into your gateway as `root` and run:

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/MeafQ/sidegate/releases/latest/download/install.sh | sh
```

Open `https://<gateway-ip>/sidegate/`, paste a UniFi Network API key in **Settings**, and follow [First steps](docs/install.md#first-steps) to route your first device.

When a newer version is released, an **Update** button appears under **Settings → About**.

## Limitations

- **IPv4 only.** Routed devices' IPv6 traffic may still exit via WAN.
- **8 VPN Client cap.** sidegate won't create a new VPN Client if UniFi already has 8 configured (including disabled ones).
- **No separate permissions.** Anyone allowed through UniFi's login has full access to sidegate, including installing updates.

## Documentation

- [Install & first steps](docs/install.md)
- [Operate, update & uninstall](docs/operate.md)
- [Build from source](docs/build.md)
- [Release process](docs/release.md)
- [Architecture](docs/architecture.md) · [HTTP API](web/API.md)

## License

[MIT](LICENSE). Release bundles ship Xray under [MPL-2.0](deploy/XRAY-LICENSE).
