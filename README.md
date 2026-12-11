<div align="center">
  <img src="web/public/favicon.svg" width="60" height="60" alt="sidegate logo" />
  <h1>sidegate</h1>
  <p><strong>Xray for ARM64 UniFi OS gateways, integrated as native WireGuard VPN Clients.</strong></p>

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

  <img src="docs/img/hero-en.png" alt="sidegate Dashboard in Dark and Light themes showing VPN Clients and assigned exits" width="100%" />
  <p><sub>Up to 8 WireGuard VPN Clients · Dark &amp; Light · EN / RU · Behind UniFi's login</sub></p>
</div>

> [!NOTE]
> **Beta (`0.x`):** Tested on UniFi Cloud Gateway Ultra (UniFi OS 6.0.4, Network 11.0.99). Other ARM64 UniFi OS gateways use the same stack but haven't been tested. Expect breaking changes before `1.0`.

---

## Install

Installs two systemd services and serves `/sidegate/` behind UniFi's login. [What it changes on the gateway](docs/operate.md#what-it-changes-on-the-gateway) · [Uninstall](docs/operate.md#uninstall)

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/MeafQ/sidegate/releases/latest/download/install.sh | sh
```

1. Open `https://<gateway-ip>/sidegate/` and add a UniFi Network API key in **Settings**.
2. Go to **Add → Source** to import a subscription or paste server links.
3. Click **Add client** on the **Dashboard** and pick an exit or route.
4. Send devices or VLANs through that VPN Client in UniFi's **Policy Table**.

Updates are handled in **Settings → Updates**. For manual installs, building from source, or recovery, see [Operations & troubleshooting](docs/operate.md).

---

## Features

### Split routing

Send domains, IP ranges, geo tags, or external lists through different exits on the same VPN Client. Type any domain or IP in the search bar to check which rule matches.

<img src="docs/img/route-en.png" alt="Split route editor highlighting the matching rule for youtube.com" width="100%" />

---

### Rulesets

Keep manual lists, remote subscriptions, `geosite.dat` / `geoip.dat` tags, and routing profiles in one place and reuse them across routes.

<img src="docs/img/rulesets-en.png" alt="Rulesets page with an expanded routing profile" width="100%" />

---

### Server groups & failover

Build custom server groups across all subscriptions with filters (country, region, protocol, source, or name pattern) or manual selection. Servers are ranked by latency, jitter, and recent stability so traffic stays on fast, working nodes.

<img src="docs/img/servers-en.png" alt="Custom server group filtered by region and name pattern, ranked by latency and stability" width="100%" />

<table>
  <tr>
    <td width="56%" valign="top">
      <h4>Automatic failover</h4>
      <p>Checks servers in the background and switches away when the active one drops or slows down.</p>
      <ul>
        <li>7-day latency and failover chart per server</li>
        <li>TCP/UDP checks and stall detection</li>
        <li>On-demand test and manual pinning</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/server-details-en.png" alt="Server details dialog with protocol info, usage, and a 7-day latency chart" width="100%" />
    </td>
  </tr>
</table>

---

### Subscriptions

Import subscription URLs or paste server links directly. Subscriptions refresh on a schedule; expiry and remaining traffic show up when provided.

<img src="docs/img/source.png" alt="Source page showing servers, expiry, and remaining traffic" width="100%" />

---

### Events

A log of recent failovers showing when traffic switched servers and why.

<img src="docs/img/events.png" alt="Events page with an expanded failover entry" width="100%" />

---

### UniFi OS

<table>
  <tr>
    <td width="56%" valign="top">
      <p>Route traffic from the gateway itself — UniFi OS, Network, and optional apps like Protect or Drive — through any exit or route.</p>
      <ul>
        <li>Falls back to WAN if the exit is offline</li>
        <li>Local and LAN traffic stays direct</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/unifi-os-en.png" alt="UniFi OS tile with app toggles open" width="100%" />
    </td>
  </tr>
</table>

---

## Supported protocols & formats

| Category | Supported |
| --- | --- |
| **Protocols** | VLESS (Reality + `mldsa65Verify`, XHTTP with `extra`, ECH, VLESS encryption), VMess, Trojan, Shadowsocks, Hysteria2 (Salamander, `quicParams`), SOCKS, HTTP |
| **Xray `finalmask`** | TCP: `fragment`, `sudoku`, `xmc`; UDP: `salamander`, `sudoku`, `noise`, `udphop`; `header-custom` from pasted text only |
| **Subscriptions** | Share links (base64 & plain), Xray JSON, sing-box JSON, Clash / Mihomo YAML, SIP008 |
| **Rulesets** | Plain / Xray domain & IPv4 CIDR, `geosite.dat` / `geoip.dat`, Clash / Mihomo YAML, Surge, sing-box JSON, AdGuard, hosts, routing profile JSON |

---

## Limitations

- **IPv4 only.** IPv6 traffic from routed devices still goes out over WAN. Pasted and fetched rulesets skip IPv6 entries.
- **No QUIC or ping through a VPN Client.** UDP/443 and ICMP are dropped on VPN Client slots; browsers fall back to TCP.
- **Direct still passes through Xray.** A **Direct** exit leaves over WAN, but via the gateway's Xray, not around it.
- **The gateway fetches over WAN first.** Subscription refreshes, remote rulesets, and updates go over the direct WAN. If it gets no answer, as when a host is blocked, they retry through a working server. Adding the first subscription still needs the direct WAN, or paste its servers instead.
- **Firmware updates need an SSH re-install.** A UniFi OS update can stop sidegate until you [re-register it](docs/operate.md#after-a-unifi-os-firmware-update) over SSH.
- **Self-managed gateways only.** Gateways adopted by an external UniFi Network controller or a Cloud Key are not supported.
- **8 VPN Client limit.** Matches UniFi's built-in cap (including disabled clients). The UniFi OS client is routed separately and doesn't count toward it.
- **Admin access.** Any UniFi OS Owner or Super Admin can use sidegate and install updates; non-admin roles are blocked.

---

## Documentation

[Operations & troubleshooting](docs/operate.md) · [Architecture](docs/architecture.md)

## License

[MIT](LICENSE). Release bundles ship Xray under [MPL-2.0](deploy/XRAY-LICENSE).
