<div align="center">
  <img src="web/public/favicon.svg" width="60" height="60" alt="sidegate logo" />
  <h1>sidegate</h1>
  <p><strong>Xray for ARM64 UniFi OS gateways — native WireGuard VPN Clients, direct LAN network routing, proxies, port forwards, and gateway routing.</strong></p>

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
    <a href="https://meafq.github.io/sidegate/"><strong>Live Demo</strong></a> ·
    <a href="#install">Install</a> ·
    <a href="#features">Features</a> ·
    <a href="#supported-protocols--formats">Supported Formats</a> ·
    <a href="#limitations">Limitations</a> ·
    <a href="#documentation">Docs</a>
  </p>

  <br />

  <img src="docs/img/hero-en.png" alt="sidegate Dashboard on desktop (Dark and Light themes) and mobile showing Gateway, Proxies, Port forwards, and VPN Clients" width="100%" />
  <p><sub>WireGuard VPN Clients · LAN proxies &amp; port forwards · UniFi OS routing · Desktop &amp; Mobile PWA · Dark &amp; Light · EN / RU</sub></p>
</div>

> [!NOTE]
> **Beta (`0.x`)** · Sidegate targets ARM64 UniFi OS Cloud Gateways with the local Network app and the required WireGuard and Netfilter kernel extensions. We tested the UCG Ultra (UniFi OS 6.0.4, Network 11.0.99). The UCG Max and UCG Fiber share the same stack and remain untested.
>
> Older models running Linux 4.19, including the UDM Pro, lack required kernel extensions. Standalone UXG gateways lack the local UniFi OS services Sidegate needs. Run `sidegate check` or use the installer's preflight to verify your console and firmware. Expect breaking changes before `1.0`.

---

## Install

Installs two systemd services and serves `/sidegate/` behind UniFi's login (add it to your phone's home screen as a web app). [What it changes on the gateway](docs/operate.md#what-it-changes-on-the-gateway) · [Uninstall](docs/operate.md#uninstall)

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/MeafQ/sidegate/releases/latest/download/install.sh | sh
```

1. Open `https://<gateway-ip>/sidegate/` and add a UniFi Network API key in **Settings**.
2. Go to **Add → Source** to import a subscription or paste server links.
3. On the **Dashboard**, choose **Add connection** to create a **VPN Client**, **Network routing**, **Proxy**, **Port forward**, or **UniFi OS** client and pick an exit or route.
4. For a VPN Client, send devices or VLANs through it in UniFi's **Policy Table**.

Updates are handled in **Settings → Updates**. For manual installs, building from source, or recovery, see [Operations & troubleshooting](docs/operate.md).

**CLI & remote access:** Run `sidegate` over SSH or in UniFi Site Manager's **Debug** console to switch exits, test servers, or refresh subscriptions ([CLI instructions](docs/operate.md#cli--remote-management)).

---

## Features

### Connections

Every connection gets its own server, group, source, or split route:

- **VPN Clients** — native UniFi WireGuard clients routed through UniFi's Policy Table (up to 8, shared with UniFi's limit).
- **Network routing** — transparent TCP and UDP routing directly on a LAN bridge with no Policy Table setup, using any server, group, source, Direct, Block, or split route; Direct traffic stays native on UniFi ([setup and limits](docs/operate.md#network-routing)).
- **LAN proxies** — HTTP and SOCKS5 (with UDP) listeners on a LAN IP, with optional credentials and allowlists.
- **Port forwards** — TCP, UDP, or both forwarded from a LAN port to a fixed target (up to 32 LAN slots shared across network routing, proxies, and forwards, [setup and limits](docs/operate.md#lan-listeners)).
- **UniFi OS** — route the gateway itself (UniFi OS, Network, Protect, Drive) with WAN fallback and a [5-minute trial](docs/operate.md#try-an-exit-for-5-minutes).

---

### Split routing

Send domains, IP ranges, geo tags, or external lists through different exits on the same connection. Type any domain or IP in the search bar to check which rule matches.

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

### Traffic

Record live connections on demand to see each LAN client, sniffed domain, matched rule, and exit in real time. Filter by client or connection, close active connections to force reconnects, and inspect split-route matches in place—nothing is collected while not recording.

<img src="docs/img/traffic-en.png" alt="Traffic page recording active LAN clients, destinations, matched rules, and exits" width="100%" />

---

### Events

A log of recent failovers showing when traffic switched servers and why.

<img src="docs/img/events.png" alt="Events page with an expanded failover entry" width="100%" />

---

## Supported protocols & formats

| Category | Supported |
| --- | --- |
| **Protocols** | VLESS (Reality, XHTTP, ECH), VMess, Trojan, Shadowsocks, Hysteria2, SOCKS, HTTP, and Xray `finalmask` |
| **Subscriptions** | Share links, Xray JSON, sing-box JSON, Clash / Mihomo YAML, SIP008 |
| **Rulesets** | Plain / Xray lists, `geosite.dat` / `geoip.dat`, Clash / Mihomo YAML, Surge, sing-box JSON, AdGuard, hosts, routing profiles |

---

## Limitations

- **IPv4 only for routed traffic.** IPv6 traffic from VPN Client devices still goes out over WAN. Whole-bridge Network routing with a non-Direct default rejects forwarded global IPv6 so dual-stack clients fall back to IPv4 (when **Allowed clients** is set, IPv6 stays on UniFi). Rulesets skip IPv6 entries.
- **No QUIC or ping on routed traffic.** UDP/443 is dropped on VPN Clients and rejected on matched Network routing destinations so browsers fall back to TCP; ICMP is dropped on VPN Clients. Unmatched Direct traffic on Network routing keeps native IPv6, QUIC, and ping.
- **Direct on VPN Clients still passes through Xray.** A **Direct** exit on a VPN Client leaves over WAN via the gateway's Xray, not around it. Use **Network routing** when unmatched traffic should stay native on UniFi.
- **8 VPN Client limit.** Shared with UniFi's built-in cap (including disabled clients). Network routing, LAN proxies, port forwards (up to 32 combined), and the UniFi OS client don't count toward it.
- **UniFi OS updates.** If firmware removes the services but preserves `/data/sidegate`, [re-register them over SSH](docs/operate.md#after-a-unifi-os-firmware-update).

---

## Documentation

[Operations & troubleshooting](docs/operate.md) · [Architecture](docs/architecture.md)

## License

[MIT](LICENSE). Release bundles ship Xray under [MPL-2.0](deploy/XRAY-LICENSE).
