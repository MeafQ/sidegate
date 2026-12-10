<div align="center">
  <img src="web/public/favicon.svg" width="60" height="60" alt="sidegate logo" />
  <h1>sidegate</h1>
  <p><strong>Xray for ARM64 UniFi OS gateways — exposed as native UniFi WireGuard VPN Clients.</strong></p>

  <p>
    <a href="README.md"><img src="https://img.shields.io/badge/English-7552db?style=for-the-badge" alt="English" /></a>
    <a href="README.ru.md"><img src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-27272a?style=for-the-badge" alt="Русский" /></a>
  </p>

  <p>
    <a href="https://github.com/MeafQ/sidegate/releases/latest"><img src="https://img.shields.io/github/v/release/MeafQ/sidegate?color=7552db&label=release" alt="Latest release" /></a>
    <a href="deploy/xray.pin"><img src="https://img.shields.io/badge/Xray--core-v26.10.31-27272a" alt="Xray-core v26.10.31" /></a>
    <img src="https://img.shields.io/badge/UniFi%20OS-ARM64-006fff" alt="UniFi OS ARM64" />
    <a href="LICENSE"><img src="https://img.shields.io/github/license/MeafQ/sidegate?color=27272a" alt="MIT License" /></a>
  </p>

  <p>
    <a href="#features">Features</a> ·
    <a href="#install">Install</a> ·
    <a href="#supported-protocols--formats">Supported Formats</a> ·
    <a href="#limitations">Limitations</a> ·
    <a href="#documentation">Docs</a>
  </p>

  <br />

  <img src="docs/img/hero-en.png" alt="sidegate Dashboard in Dark and Light themes showing the UniFi OS client, VPN Clients, and assigned exits" width="100%" />
  <p><sub>Up to 8 WireGuard VPN Clients + UniFi OS client · Dark &amp; Light · English &amp; Russian · Behind UniFi's login</sub></p>
</div>

> [!NOTE]
> **Beta (`0.x`):** Tested on UniFi Cloud Gateway Ultra (UniFi OS 6.0.4, Network 11.0.99). Other ARM64 UniFi OS gateways share the same stack but are untested. Expect breaking changes before `1.0`.

---

## Features

### UniFi OS client

<table>
  <tr>
    <td width="56%" valign="top">
      <p>Route the gateway's own services — <strong>UniFi OS &amp; Network</strong> (remote access, app and firmware updates) plus optional installed apps like <strong>Protect</strong>, <strong>Drive</strong>, <strong>Access</strong>, <strong>Talk</strong>, and <strong>Connect</strong> — through any exit or split route without using one of UniFi's 8 VPN Client spots.</p>
      <ul>
        <li><strong>Fail-open to WAN</strong> if the exit goes offline, so gateway access isn't locked out</li>
        <li><strong>Local &amp; LAN traffic stays direct</strong> — only public IPv4 destinations are proxied</li>
        <li><strong>Per-app toggles</strong> for installed UniFi apps in the tile's settings popover</li>
        <li>Transparent <strong>TCP &amp; UDP</strong> routing (including STUN / TURN for remote console and Protect access)</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/unifi-os-en.png" alt="UniFi OS tile on the Dashboard with its Settings popover open showing UniFi OS & Network, Protect, and Drive toggles" width="100%" />
    </td>
  </tr>
</table>

---

### Split routes & live match test

Order domains, IPv4 CIDRs, geo tags, feeds, or routing profiles into reusable routes across VPN Clients. Type any destination to see the winning rule live; offline rule exits fail closed.

<img src="docs/img/route-en.png" alt="Split Route editor highlighting the matching rule for youtube.com" width="100%" />

---

### Rule lists & routing profiles

Combine manual lists, auto-refreshing remote feeds, `geosite.dat` / `geoip.dat` tags, and multi-bucket routing profiles with live entry counts and usage links.

<img src="docs/img/rulesets-en.png" alt="Rulesets page with an expanded routing profile showing buckets and entry counts" width="100%" />

---

### Server ranking & 7-day diagnostics

Filter servers across all sources by status, country, source, or protocol, ranked by latency, jitter, and 7-day stability.

<img src="docs/img/servers-en.png" alt="All servers table showing status, country flags, protocols, p50/p95 ping, stability bars, and active usage" width="100%" />

<table>
  <tr>
    <td width="56%" valign="top">
      <h4>Daemon-driven failover</h4>
      <p>Replaces Xray's observatory with active TCP/UDP checks, passive TCP stall detection, and WAN outage tracking.</p>
      <ul>
        <li>7-day <strong>p50 / p95</strong> latency &amp; failover timeline</li>
        <li>Two-round failure confirmation &amp; fast recovery from slow picks</li>
        <li>On-demand <strong>Test</strong> &amp; manual server overrides</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/server-details-en.png" alt="Server details dialog with protocol info, active usage, and 7-day p50/p95 latency and failover chart" width="100%" />
    </td>
  </tr>
</table>

---

### Subscriptions & quotas

Unpacks multi-format feeds into deduplicated servers — stripping provider routing/DNS rules — while tracking expiry, traffic quota, and 7-day stability per source.

<img src="docs/img/source.png" alt="Source view showing expiry, data remaining, 7-day failover history, and servers" width="100%" />

---

### Failover timeline

Inspect the last 200 switches by VPN Client or reason, with expandable per-round probe checks.

<img src="docs/img/events.png" alt="Events timeline with an expanded failover showing per-round probe checks" width="100%" />

---

## Install

Adds two systemd services and mounts `/sidegate/` behind UniFi's login. [What gets installed](docs/install.md#what-it-changes-on-the-gateway) · [Uninstall](docs/operate.md#uninstall)

```sh
curl -fsSL https://github.com/MeafQ/sidegate/releases/latest/download/install.sh | sh
```

1. Open `https://<gateway-ip>/sidegate/` and paste a UniFi Network API key in **Settings**.
2. **Add → Source** to import a subscription URL or server list.
3. **Add client** on the **Dashboard** and assign an exit or split route.
4. Route devices, VLANs, or domains through that VPN Client in UniFi's **Policy Table**.

Updates appear directly in **Settings → Updates**. Full walkthrough: [First steps](docs/install.md#first-steps).

---

## Supported protocols & formats

| Category | Supported |
| --- | --- |
| **Protocols** | VLESS (Reality + `mldsa65Verify`, XHTTP, ECH, VLESS encryption, TCP fragmentation), VMess, Trojan, Shadowsocks, Hysteria2 (`finalmask` / Salamander), SOCKS, HTTP |
| **Server feeds** | Share links (base64 & plain), Xray JSON, sing-box JSON, Clash / Mihomo YAML, SIP008 |
| **Rule lists** | Plain / Xray domain & IPv4 CIDR, `geosite.dat` / `geoip.dat`, Clash / Mihomo YAML, Surge, sing-box JSON, AdGuard, hosts, routing profile JSON |

---

## Limitations

- **IPv4 only.** Routed devices' IPv6 traffic may still exit via WAN (the UniFi OS client rejects public IPv6 for claimed services so they fall back to proxied IPv4).
- **8 VPN Client cap.** Won't create a new WireGuard client if UniFi already has 8 configured (including disabled ones). The **UniFi OS** client uses no VPN Client spot.
- **No separate permissions.** Any UniFi OS Owner or Super Admin signed into the gateway has full access to sidegate, including updates (non-admin roles are refused).

---

## Documentation

[Install & first steps](docs/install.md) · [Operate & uninstall](docs/operate.md) · [Build from source](docs/build.md) · [Architecture](docs/architecture.md)

## License

[MIT](LICENSE). Release bundles ship Xray under [MPL-2.0](deploy/XRAY-LICENSE).
