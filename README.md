<div align="center">
  <img src="web/public/favicon.svg" width="60" height="60" alt="sidegate logo" />
  <h1>sidegate</h1>
  <p><strong>Use Xray on ARM64 UniFi OS gateways to route traffic from entire networks, individual devices, or the gateway itself.</strong></p>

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

  <img src="docs/img/hero-en.png" alt="sidegate Dashboard on desktop and mobile in dark and light themes" width="100%" />
  <p><sub>Networks · WireGuard VPN Clients · LAN proxies &amp; port forwards · UniFi OS routing · Desktop &amp; Mobile PWA · EN / RU</sub></p>
</div>

> [!NOTE]
> **Beta (`0.x`)** · Sidegate runs on ARM64 UniFi OS Cloud Gateways with the local Network app, policy routing, and basic Netfilter support. Tested on UCG Ultra (UniFi OS 6.0.4, Network 11.0.99); UCG Max and UCG Fiber share the same stack and remain untested.
>
> Proxies and Port forwards work on any supported console; **Network**, **VPN Client**, and **UniFi OS** are enabled automatically from kernel and firmware capabilities (check with `sidegate check` or **Settings → About**). Standalone UXG gateways lack the local UniFi OS services Sidegate needs. Expect breaking changes before `1.0`.

---

## Install

Installs two systemd services and serves `/sidegate/` behind UniFi's login (add it to your phone's home screen as a web app). [What it changes on the gateway](docs/operate.md#what-it-changes-on-the-gateway) · [Uninstall](docs/operate.md#uninstall)

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/MeafQ/sidegate/releases/latest/download/install.sh | sh
```

1. Open `https://<gateway-ip>/sidegate/`, click **Add source**, and paste a subscription URL or server links.
2. Click **Add connection → Network**, select one or more networks, and pick an exit — no UniFi setup or API key needed. To route only specific devices, pick Fixed IP clients or enter IPv4/CIDR addresses under **Allowed clients**. **Direct** keeps traffic on UniFi.

Only **VPN Clients** require a UniFi Network API key. Add it in **Settings**, create the VPN Client, then assign devices or VLANs to it in UniFi's **Policy Table**.

Updates are handled in **Settings → Updates**. For manual installs, building from source, or recovery, see [Operations & troubleshooting](docs/operate.md).

**CLI & remote access:** Run `sidegate` over SSH or in UniFi Site Manager's **Debug** console to switch exits, test servers, or refresh subscriptions ([CLI instructions](docs/operate.md#cli--remote-management)).

---

## Features

### Connections

Every connection gets its own server, group, source, or split route:

| Connection | Best for | Pros | Tradeoffs & requirements |
| --- | --- | --- | --- |
| **Network** ([details](docs/operate.md#networks)) | Whole VLANs or selected IPv4 devices | Fastest; no UniFi setup or API key; unmatched **Direct** traffic stays native on UniFi (IPv6, QUIC, hardware offload) | Proxied traffic skips client Pause, Policy Table rules, and CyberSecure IDS/IPS; domain rules need gateway DNS (no DoH); requires `ipset` + `TPROXY` |
| **VPN Client** | Per-device or VLAN routing in UniFi | Native UniFi WireGuard client; integrates with Policy Table, client Pause, and CyberSecure IDS/IPS | Slower (local WireGuard hop; **Direct** still passes through Xray); shares UniFi's **8-client** cap; requires API key + kernel WireGuard |
| **Proxy** ([details](docs/operate.md#lan-listeners)) | Apps and devices with HTTP/SOCKS5 settings | HTTP + SOCKS5 (UDP) on one LAN port; optional sign-in and allowlist; works on any supported firmware | Must configure proxy settings on each client |
| **Port forward** ([details](docs/operate.md#lan-listeners)) | One LAN port → one fixed host:port | TCP, UDP, or both; works on any supported firmware | No sign-in (restrict with **Allowed clients**) |
| **UniFi OS** | Gateway services (UniFi OS, Network, Protect, Drive…) | Automatic WAN fail-open if the exit goes down | Requires `iptables owner` (`unifi-core` group) |

Networks, Proxies, and Port forwards share a **32-connection** limit; VPN Clients share UniFi's **8-client** cap (including disabled clients).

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

- **IPv4 only for routed traffic.** IPv6 traffic from VPN Client devices still goes out over WAN. Whole-network routing (**Networks**) with a non-Direct default rejects forwarded global IPv6 so dual-stack clients fall back to IPv4 (when **Allowed clients** is set, IPv6 stays on UniFi). Rulesets skip IPv6 entries.
- **No QUIC or ping on routed traffic.** UDP/443 is dropped on VPN Clients and rejected on matched Network destinations so browsers fall back to TCP; ICMP is dropped on VPN Clients. Unmatched Direct traffic on a Network keeps native IPv6, QUIC, and ping.
- **UniFi OS updates.** If firmware removes the services but preserves `/data/sidegate`, [re-register them over SSH](docs/operate.md#after-a-unifi-os-firmware-update).

---

## Documentation

[Operations & troubleshooting](docs/operate.md) · [Architecture](docs/architecture.md)

## License

[MIT](LICENSE). Release bundles ship Xray under [MPL-2.0](deploy/XRAY-LICENSE).
