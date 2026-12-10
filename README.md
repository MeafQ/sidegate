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
    <a href="#install">Install</a> ·
    <a href="#features">Features</a> ·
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

## Install

Adds two systemd services and mounts `/sidegate/` behind UniFi's login. [What gets installed](docs/install.md#what-it-changes-on-the-gateway) · [Uninstall](docs/operate.md#uninstall)

```sh
curl -fsSL https://github.com/MeafQ/sidegate/releases/latest/download/install.sh | sh
```

1. Open `https://<gateway-ip>/sidegate/` and paste a UniFi Network API key in **Settings**.
2. **Add → Source** to import a subscription URL or server list.
3. **Add client** on the **Dashboard** and assign an exit or split route.
4. Route devices, VLANs, or domains through that VPN Client in UniFi's **Policy Table**.

Updates appear in **Settings → Updates**. Full walkthrough: [First steps](docs/install.md#first-steps).

---

## Features

### Split routes & live match test

Route domains, IP ranges, geo tags, feeds, or routing profiles through different exits on the same VPN Client, and test any domain or IP to see which rule matches.

<img src="docs/img/route-en.png" alt="Split Route editor highlighting the matching rule for youtube.com" width="100%" />

---

### Rule lists & routing profiles

Mix custom lists, auto-updating remote feeds, `geosite.dat` / `geoip.dat` tags, and routing profiles, then share them across routes.

<img src="docs/img/rulesets-en.png" alt="Rulesets page with an expanded routing profile showing buckets and entry counts" width="100%" />

---

### Automatic failover & server health

Browse and filter all servers by country, source, protocol, or status — ranked automatically by latency, jitter, and 7-day stability.

<img src="docs/img/servers-en.png" alt="All servers table showing status, country flags, protocols, p50/p95 ping, stability bars, and active usage" width="100%" />

<table>
  <tr>
    <td width="56%" valign="top">
      <h4>Smart failover</h4>
      <p>Monitors active connections and probes candidates in the background, switching away from dead or slow servers while ignoring WAN outages.</p>
      <ul>
        <li>7-day <strong>p50 / p95</strong> latency &amp; failover history per server</li>
        <li>Active TCP/UDP health checks plus stalled-connection detection</li>
        <li>Instant on-demand <strong>Test</strong> and manual server pinning</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/server-details-en.png" alt="Server details dialog with protocol info, active usage, and 7-day p50/p95 latency and failover chart" width="100%" />
    </td>
  </tr>
</table>

---

### Subscriptions & quotas

Import subscriptions or paste server links in any common format (Xray, sing-box, Clash, share links), with automatic refreshes, expiry dates, and traffic quotas.

<img src="docs/img/source.png" alt="Source view showing expiry, data remaining, 7-day failover history, and servers" width="100%" />

---

### Failover history

See when and why traffic moved to another server, with the probe results behind each switch.

<img src="docs/img/events.png" alt="Events timeline with an expanded failover showing probe checks" width="100%" />

---

### UniFi OS client

<table>
  <tr>
    <td width="56%" valign="top">
      <p>Route the gateway's own services — <strong>UniFi OS &amp; Network</strong> (cloud access, updates) and selected apps like <strong>Protect</strong> or <strong>Drive</strong> — through any exit or split route without taking a VPN Client slot.</p>
      <ul>
        <li>Falls back to WAN if its exit goes offline</li>
        <li>Local and LAN traffic stays direct</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/unifi-os-en.png" alt="UniFi OS tile with its Settings popover open" width="100%" />
    </td>
  </tr>
</table>

---

## Supported protocols & formats

| Category | Supported |
| --- | --- |
| **Protocols** | VLESS (Reality + `mldsa65Verify`, XHTTP, ECH, VLESS encryption, TCP fragmentation), VMess, Trojan, Shadowsocks, Hysteria2 (`finalmask` / Salamander), SOCKS, HTTP |
| **Server feeds** | Share links (base64 & plain), Xray JSON, sing-box JSON, Clash / Mihomo YAML, SIP008 |
| **Rule lists** | Plain / Xray domain & IPv4 CIDR, `geosite.dat` / `geoip.dat`, Clash / Mihomo YAML, Surge, sing-box JSON, AdGuard, hosts, routing profile JSON |

---

## Limitations

- **IPv4 only.** Routed devices' IPv6 traffic may still exit via WAN.
- **8 VPN Client cap.** Won't create a new WireGuard client if UniFi already has 8 configured (including disabled ones). The **UniFi OS** client uses no slot.
- **Admin access.** Any UniFi OS Owner or Super Admin has full access to sidegate, including updates; non-admin roles are refused.

---

## Documentation

[Install & first steps](docs/install.md) · [Operate & uninstall](docs/operate.md) · [Build from source](docs/build.md) · [Architecture](docs/architecture.md)

## License

[MIT](LICENSE). Release bundles ship Xray under [MPL-2.0](deploy/XRAY-LICENSE).
