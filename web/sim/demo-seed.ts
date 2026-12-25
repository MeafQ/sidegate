// Full realistic gateway seed shared by `npm run dev` (.preview.mjs) and the static GitHub Pages demo.
import { ruleView } from "./exits.ts"
import { server, source } from "./fixtures.ts"
import { BR0 } from "./host.ts"
import type { FakeDaemon } from "./index.ts"
import { homeLibrary, PROFILE } from "./library.ts"
import { groupView } from "./members.ts"
import { pastedSeed } from "./pasted.ts"
import { gatewayRow, slotView, type SlotSpec } from "./slot-view.ts"
import type {
  AnalyticsBucket, FeedConfig, Feature, GatewayScope, HostInterface, HostProbe, Members, OpenFlow, RefreshEvent, ScriptedHit, ServerView, SlotUnifi, SlotView, SourceView, StoredGroup, SwitchEvent,
} from "./types.ts"

type Health = ServerView["health"]

/** Flows open on the gateway, which a recording counts as open on rows its hits made. Tests play each hit themselves. */
const TEST_FLOWS: OpenFlow[] = [
  { slot: "appletv", network: "tcp", destination: "203.0.113.8:443", flows: 4 },
  { slot: "socks", network: "udp", destination: "video.example.com:443", flows: 1 },
  { slot: "laptop", network: "tcp", destination: "192.0.2.12:443", flows: 2 },
  { slot: "nas", network: "tcp", destination: "192.168.1.20:22", flows: 1 },
]
/** The demo's LAN devices, as UniFi lists them; one it has no name for. */
const MACBOOK = { clientIP: "192.168.1.14", clientName: "MacBook Pro" }
const IPHONE = { clientIP: "192.168.1.31", clientName: "iPhone" }
const APPLE_TV = { clientIP: "192.168.1.23", clientName: "Apple TV" }
const UNNAMED = { clientIP: "192.168.1.88", clientName: "" }
/** The demo's open flows: those its scripted devices keep open. */
const LIVE_FLOWS: OpenFlow[] = [
  { slot: "appletv", network: "tcp", destination: "cdn.video.example:443", flows: 3 },
  { slot: "socks", network: "tcp", destination: "files.example.net:443", clientIP: MACBOOK.clientIP, flows: 2 },
  { slot: "socks", network: "tcp", destination: "api.weather.example:443", clientIP: UNNAMED.clientIP, flows: 1 },
  { slot: "eu", network: "tcp", destination: "updates.example.net:443", flows: 1 },
  { slot: "laptop", network: "tcp", destination: "github.com:443", flows: 2 },
  { slot: "dns", network: "tcp", destination: "www.youtube.com:443", clientIP: IPHONE.clientIP, flows: 1 },
]
/** What the demo's devices open once Record is pressed, ms after it (`at`) and again every `every`: DNS from a MacBook and an iPhone
 * on the EU VPN Client, an ad's name and a range's TCP and UDP blocked and a video proxied by Network routing, a sniffed TLS name on Apple TV's split route by rule and by default, a download through the LAN proxy and a
 * device UniFi has no name for, the work route, UniFi OS's own firmware check, and a tracker. The first arrive within a second, so
 * a fresh recording fills at its first read. */
const DEMO_TRAFFIC: ScriptedHit[] = [
  { at: 300, every: 3_000, slot: "eu", network: "udp", destination: "198.51.100.53:53", exit: { kind: "server", server: "de" }, ...MACBOOK },
  { at: 350, every: 5_000, slot: "eu", network: "udp", destination: "198.51.100.53:53", exit: { kind: "server", server: "de" }, ...IPHONE },
  { at: 400, every: 4_000, slot: "appletv", destination: "cdn.video.example:443", originalDestination: "203.0.113.8:443", protocol: "tls", rule: "h3", exit: { kind: "server", server: "us" }, ...APPLE_TV },
  { at: 450, every: 6_000, slot: "socks", destination: "files.example.net:443", protocol: "tls", exit: { kind: "server", server: "de" }, up: 3_200, down: 840_000, ...MACBOOK },
  { at: 700, every: 5_500, slot: "dns", destination: "www.youtube.com:443", protocol: "tls", rule: "d2", exit: { kind: "server", server: "de" }, up: 4_100, down: 1_260_000, ...IPHONE },
  { at: 800, every: 7_500, slot: "dns", destination: "media.example:443", originalDestination: "198.51.100.8:443", protocol: "tls", rule: "d4", exit: { kind: "server", server: "de" }, up: 2_400, down: 420_000, ...MACBOOK },
  { at: 900, every: 6_500, slot: "dns", network: "dns", destination: "ads.doubleclick.net", protocol: "dns", rule: "d1", exit: { kind: "block" }, ...IPHONE },
  { at: 1_100, every: 9_000, slot: "dns", destination: "203.0.113.12:8443", rule: "d3", exit: { kind: "block" }, ...IPHONE },
  { at: 1_250, every: 9_500, slot: "dns", network: "udp", destination: "203.0.113.12:5353", rule: "d3", exit: { kind: "block" }, ...IPHONE },
  { at: 1_400, every: 7_000, slot: "appletv", destination: "api.auth.example:443", originalDestination: "198.51.100.23:443", protocol: "tls", exit: { kind: "direct" }, ...APPLE_TV },
  { at: 1_800, every: 8_000, slot: "eu", destination: "push.example.com:443", protocol: "tls", exit: { kind: "server", server: "de" }, ...IPHONE },
  { at: 2_200, every: 10_000, slot: "socks", destination: "api.weather.example:443", protocol: "tls", exit: { kind: "server", server: "de" }, up: 900, down: 12_400, ...UNNAMED },
  { at: 2_600, every: 11_000, slot: "laptop", destination: "github.com:443", protocol: "tls", rule: "w1", exit: { kind: "server", server: "de" } },
  { at: 3_400, every: 15_000, slot: "gateway", destination: "fw-update.example.com:443", protocol: "tls", exit: { kind: "server", server: "de" } },
  { at: 4_200, every: 9_000, slot: "eu", destination: "updates.example.net:443", protocol: "tls", exit: { kind: "server", server: "de" }, ...MACBOOK },
  { at: 6_800, every: 13_000, slot: "appletv", destination: "ads.tracker.example:443", originalDestination: "192.0.2.77:443", protocol: "tls", rule: "h2", exit: { kind: "server", server: "nl" }, ...APPLE_TV },
]

const NO_APPS: GatewayScope = { protect: false, drive: false, access: false, talk: false, connect: false }
const NO_TPROXY = { supported: false, missing: ["xt_TPROXY", "xt_owner"] }
const LEGACY_54: HostProbe = { kernel: "5.4.213", iptablesBackend: "legacy" }
type Label = Record<"en" | "ru", string>
/** Each demo host supports all features unless its probe (`capabilities`) says otherwise. `ipv6Nat: false` means its kernel can't
 * redirect IPv6 DNS. */
export const DEMO_CONSOLES: readonly { id: string; label: Label; capabilities: HostProbe; ipv6Nat?: boolean }[] = [
  {
    id: "linux-54", label: { en: "Linux 5.4 · iptables", ru: "Linux 5.4 · iptables" },
    capabilities: LEGACY_54,
  },
  {
    id: "linux-68", label: { en: "Linux 6.8 · nftables", ru: "Linux 6.8 · nftables" },
    capabilities: { kernel: "6.8.0-142-generic", iptablesBackend: "nf_tables" },
  },
  {
    id: "no-wireguard", label: { en: "Linux 5.4 · No WireGuard", ru: "Linux 5.4 · без WireGuard" },
    capabilities: { ...LEGACY_54, vpnClient: { supported: false, missing: ["wireguard"] } },
  },
  {
    id: "no-ipset", label: { en: "Linux 5.4 · No ipset", ru: "Linux 5.4 · без ipset" },
    capabilities: { ...LEGACY_54, network: { supported: false, missing: ["ipset", "ip_set_hash_net", "xt_set"] } },
  },
  {
    id: "no-ipv6-nat", label: { en: "Linux 5.4 · No IPv6 NAT", ru: "Linux 5.4 · без IPv6 NAT" },
    capabilities: LEGACY_54, ipv6Nat: false,
  },
  {
    id: "listeners-only", label: { en: "Linux 4.19 · Listeners only", ru: "Linux 4.19 · прокси и пробросы" },
    capabilities: { kernel: "4.19.152", iptablesBackend: "legacy", network: { supported: false, missing: ["xt_TPROXY"] }, vpnClient: NO_TPROXY, gateway: NO_TPROXY },
  },
]

/** How far each demo host is set up: `no-key` leaves out the UniFi API key and what needs one, `fresh` everything but the host and
 * its LAN. */
export const DEMO_SETUPS: readonly { id: "configured" | "no-key" | "fresh"; label: Label }[] = [
  { id: "configured", label: { en: "Configured", ru: "Настроен" } },
  { id: "no-key", label: { en: "No API key", ru: "Без API-ключа" } },
  { id: "fresh", label: { en: "Fresh setup", ru: "Чистая установка" } },
]

export interface DemoOptions {
  nowMs?: number
  empty?: boolean
  version?: string
  latest?: string
  candidate?: string
  gateway?: boolean
  liveTraffic?: boolean
  console?: string | null
  setup?: string
}
/** `liveTraffic` plays the demo's devices' connections into a recording on Traffic. `console` is a `DEMO_CONSOLES` ID and `setup` a
 * `DEMO_SETUPS` one. */
export function seedDemo(daemon: Pick<FakeDaemon, "reset" | "set" | "setGateway">, { nowMs = Date.now(), empty = false, version = "v0.3.0", latest = "v0.3.1", candidate = "v0.4.0-rc.1", gateway = true, liveTraffic = false, console: consoleId = null, setup = "configured" }: DemoOptions = {}) {
  const preset = consoleId === null ? null : DEMO_CONSOLES.find((c) => c.id === consoleId)
  const ipv6Nat = preset?.ipv6Nat ?? true
  const runs = (feature: Feature) => preset?.capabilities[feature]?.supported !== false
  const keyed = setup === "configured"
  const vpnClients = runs("vpnClient") && keyed
  const NETWORKS: HostInterface[] = [
    { ...BR0, ipv6: true, network: "Default", localDomain: "home.arpa" },
    { name: "br20", address: "192.168.20.1", prefix: "192.168.20.0/24", ipv6: !ipv6Nat, network: "IoT" },
    { name: "br30", address: "192.168.30.1", prefix: "192.168.30.0/24", ipv6: !ipv6Nat, network: "Management" },
    { name: "br40", address: "10.50.0.1", prefix: "10.50.0.0/22", ipv6: !ipv6Nat, network: "Guest" },
  ]
  const host = { interfaces: NETWORKS, ...(preset && { capabilities: preset.capabilities }) }
  daemon.reset()
  daemon.set({
    version, latest, latestRestartsCore: true, candidate, candidateRestartsCore: true,
    ...(!keyed && { unifiTrouble: "noKey", unifiAcceptedAt: null }),
    vpnClients: { known: keyed, limit: 8, foreign: vpnClients ? [{ id: "n-office", name: "Office WireGuard", enabled: true }] : [] },
    smartDnsIpv6Nat: ipv6Nat,
    unifiClients: [
      { ip: APPLE_TV.clientIP, name: APPLE_TV.clientName, fixedIP: true, online: true },
      { ip: "192.168.20.8", name: "Hall camera", fixedIP: true, online: true },
      { ip: MACBOOK.clientIP, name: MACBOOK.clientName, fixedIP: true, online: true },
      { ip: "192.168.1.20", name: "NAS", fixedIP: true, online: false },
      { ip: "192.168.30.5", name: "Office switch", fixedIP: true, online: true },
      { ip: "10.50.0.42", name: "Guest iPad", fixedIP: true, online: true },
      { ip: IPHONE.clientIP, name: IPHONE.clientName, fixedIP: false, online: true },
      { ip: "192.168.20.9", name: "Kitchen speaker", fixedIP: false, online: true },
      { ip: "10.50.2.15", name: "Patio TV", fixedIP: false, online: true },
      { ip: UNNAMED.clientIP, name: "", fixedIP: false, online: true },
    ],
  })
  if (setup === "fresh") {
    // Reset includes a sample source, pool and VPN Client.
    daemon.set({ catalogue: [], sources: new Map(), secrets: new Map(), groups: new Map(), routes: new Map(), lists: new Map(), slots: new Map() })
    daemon.setGateway(host)
    return
  }

  const H = (hours: number) => new Date(nowMs - hours * 3600e3).toISOString()
  const health = (p50: number, p95 = Math.round(p50 * 1.5)): Health => ({
    verdict: "succeeded", checkedAt: H(0.1), pingAt: H(0.1), current: true,
    pingP50Ms: p50, pingP95Ms: p95, newConnectionP50Ms: p50 * 3, newConnectionP95Ms: p95 * 3,
    score: Math.round(p50 * 1.04), factor: 1.04, incidents7d: 0, seenDays: 5.2, seenWorking7dMs: 7 * 86_400_000,
    lastOnlineAt: H(0.1), lastFailureAt: null, firstSeenAt: H(24 * 30),
  })
  const config = (key: string, name: string, place: number, servers: number): FeedConfig => ({ key, name, place, servers, skipped: [] })

  const COUNTRIES: [id: string, label: string, code: string, health: Health | null][] = [
    ["bg", "Bulgaria", "BG", health(50, 90)],
    ["de", "Germany", "DE", health(66, 240)],
    ["nl", "Netherlands", "NL", health(72, 110)],
    ["se", "Sweden", "SE", health(100, 140)],
    ["us", "USA", "US", health(215, 270)],
    ["ro", "Romania", "RO", null],
  ]
  const unchecked: Health = {
    verdict: "unknown", checkedAt: null, pingAt: null, current: false, pingP50Ms: null, pingP95Ms: null,
    newConnectionP50Ms: null, newConnectionP95Ms: null, score: null, factor: 1.25, incidents7d: 0,
    seenDays: 0, seenWorking7dMs: 0, lastOnlineAt: null, lastFailureAt: null, firstSeenAt: H(24 * 30),
  }
  const dead: Health = { ...unchecked, verdict: "failed", checkedAt: H(0.1), current: true, factor: 3.0, incidents7d: 9 }
  const NO_COUNTRY: ServerView["country"] = { code: null, source: "unknown" }

  const acme = [
    ...COUNTRIES.map(([id, label, code, h]) => server(id, label, code, h?.pingP50Ms ?? null, { source: "acme", health: h ?? dead, seen: [{ config: label.split(" ")[0], configKey: id, tag: "proxy", position: 1 }] })),
    ...COUNTRIES.map(([id, label, code]) => server(`o-${id}`, `EDGE-${label}`, code, null, { source: "acme", health: unchecked, seen: [{ config: label.split(" ")[0], configKey: id, tag: "origin", position: 2 }] })),
  ]
  const aurora = [
    server("l-ams", "Amsterdam", null, null, { protocol: "trojan", country: NO_COUNTRY, health: { ...health(32, 48), checkedAt: H(0.3) } }),
    server("l-fra", "Frankfurt", null, null, { protocol: "trojan", country: NO_COUNTRY, health: { ...health(9, 14), checkedAt: H(72), pingAt: H(72), lastOnlineAt: H(72), current: false } }),
    server("l-par", "Paris", null, 19, { protocol: "hysteria2", transport: "hysteria", country: NO_COUNTRY, health: { ...health(19, 45), verdict: "failed", factor: 2.0, pingAt: H(72), lastOnlineAt: H(72), seenWorking7dMs: 4 * 86_400_000, incidents7d: 4, lastFailureAt: H(72) } }),
  ]
  const MANUAL_LINKS: [id: string, code: string, protocol: ServerView["protocol"], transport: ServerView["transport"], health: Health, text: string][] = [
    ["m-hel", "FI", "vless", "tcp", health(28, 42), "vless://11111111-1111-1111-1111-111111111111@hel.lab.example:443?security=reality#Helsinki"],
    ["m-zur", "CH", "trojan", "tcp", health(41, 64), "trojan://secret-zur@zur.lab.example:443#Zurich"],
    ["m-tok", "JP", "hysteria2", "hysteria", { ...health(185, 240), verdict: "failed", factor: 1.5, pingAt: H(6), lastOnlineAt: H(6), seenWorking7dMs: 6 * 86_400_000, incidents7d: 3, lastFailureAt: H(6) }, "hysteria2://secret-tok@tok.lab.example:8443#Tokyo"],
  ]
  const manualItems = MANUAL_LINKS.map(([id, , , , , text]) => ({ id, entry: pastedSeed(text).servers[0] }))
  const manual = MANUAL_LINKS.map(([id, code, protocol, transport, h], i) => {
    const { label } = manualItems[i].entry
    return server(id, label, code, h.pingP50Ms, {
      source: "manual", protocol, transport, health: h,
      name: { remarks: label, tag: null }, home: null,
      seen: [{ config: label, configKey: id, tag: "", position: 1 }],
    })
  })

  const ACME: SourceView = {
    ...source(2), id: "acme", name: "Acme", nameSet: false, firstChoice: "bg", order: ["bg", "de", "nl", "se", "us", "ro"], moves7d: 3, stored: 12,
    feed: { configs: COUNTRIES.map(([id, label], i) => config(id, label.split(" ")[0], i + 1, 2)) },
    diagnostics: [{ entry: 4, code: "unsupported_protocol", field: "wireguard" }],
    origin: {
      ...source(2).origin,
      refreshEverySeconds: 0,
      provider: { ...source(2).origin.provider, suggestedRefreshSeconds: 12 * 3600, title: "Acme", announcement: "Maintenance on Sunday night.", quota: { upload: 2e9, download: 18e9, limit: 100e9, expires: H(-24 * 40), refills: H(-24 * 10), observedAt: H(1) } },
      fetch: { checkedAt: H(0.5), updatedAt: H(12.5), failures: 0, failureCode: null },
      dueAt: H(-11.5),
    },
  }
  const AURORA: SourceView = {
    ...source(1), name: "aurora.example", nameSet: false, firstChoice: "l-fra", order: ["l-fra", "l-ams", "l-par"],
    feed: { configs: [config("l-ams", "Amsterdam", 1, 1), config("l-fra", "Frankfurt", 2, 1), config("l-par", "Paris", 3, 1)] },
    origin: { ...source(1).origin, provider: { ...source(1).origin.provider, title: "" }, fetch: { checkedAt: H(0.2), updatedAt: H(40), failures: 3, failureCode: "http_503" } },
  }
  const MANUAL: SourceView = {
    ...source(1), id: "manual", name: "Self-hosted", nameSet: true, origin: { kind: "manual" },
    firstChoice: "m-hel", order: ["m-hel", "m-zur", "m-tok"], moves7d: 1, stored: manual.length, addedAt: H(24 * 14),
    feed: { configs: manualItems.map((item, i) => config(item.id, item.entry.label, i + 1, 1)) },
  }

  const routes = (...enabled: boolean[]): SlotUnifi["routes"] => enabled.map((on, i) => ({ name: ["Apple TV", "Work laptop", "Guests"][i], kind: "traffic route", enabled: on, killSwitch: true }))
  const unifi = (name: string, ordinal: number, routes: SlotUnifi["routes"], rest: Partial<SlotUnifi> = {}): SlotUnifi => ({ name, interface: `pxa${ordinal}`, known: true, client: "present", trouble: null, routes, ...rest })
  const placed = (id: string, ordinal: number, input: SlotSpec, list: SlotUnifi["routes"], rest: Partial<SlotView> = {}, unifiRest: Partial<SlotUnifi> = {}): SlotView => ({ ...slotView(id, 3, input), createdAt: H(1000 - ordinal), backups: ["nl", "se"], appliedServer: rest.appliedServer ?? "de", server: rest.appliedServer ?? "de", ...rest, unifi: unifi(input.name, ordinal, list, unifiRest) })

  const SLOTS = [
    placed("eu", 1, { name: "EU", exit: { kind: "source", source: "acme" } }, routes(true, true)),
    placed("down", 2, { name: "Backup", exit: { kind: "server", server: "l-par" } }, routes(true), { status: "failed", downReason: "confirmedDead", appliedServer: null, server: null }),
    placed("off", 3, { name: "Lab", exit: { kind: "source", source: "acme" } }, [], { appliedServer: "de", server: "de", leavingBy: H(-0.005) }, { client: "disabled" }),
    placed("stream", 4, { name: "Streaming", exit: { kind: "group", group: "mine" } }, routes(false), { appliedServer: "l-fra", server: "l-fra" }),
  ]

  const LIBRARY = homeLibrary({ exits: { fast: { kind: "group", group: "mine" }, nl: { kind: "server", server: "nl" }, us: { kind: "server", server: "us" }, offline: { kind: "server", server: "l-par" } } })
  const onRoute = (id: string, ordinal: number, name: string, route: string, offline: string[] = []): SlotView => {
    const stored = LIBRARY.routes.get(route)
    if (!stored) throw new Error(`The demo has no route ${route}`)
    const up = (srv: string) => ({ server: srv, appliedServer: srv, applied: { kind: "up" as const, server: srv } })
    const rules = stored.rules.map((r) => (offline.includes(r.id) ? ruleView(r.id, r.exit, { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, applied: { kind: "down", reason: "confirmedDead" } })
      : ruleView(r.id, r.exit, r.exit.kind === "group" ? up("de") : r.exit.kind === "source" ? up("bg") : {})))
    const slot = slotView(id, 3, { name, exit: { kind: "route", route }, default: stored.default, rules })
    return { ...slot, createdAt: H(1000 - ordinal), unifi: unifi(name, ordinal, []) }
  }
  /* Network routing's route: Direct but for ads and a range, blocked, and video. */
  LIBRARY.routes.set("household", {
    id: "household", revision: 2, name: "Household", default: { kind: "direct" }, rules: [
      { id: "d1", inline: [], refs: [{ source: "geosite", slice: "category-ads-all" }], exit: { kind: "block" } },
      { id: "d2", inline: [], refs: [{ source: "geosite", slice: "youtube" }, { source: "streaming", slice: "" }], exit: { kind: "group", group: "mine" } },
      { id: "d3", inline: ["203.0.113.0/24"], refs: [], exit: { kind: "block" } },
      { id: "d4", inline: ["198.51.100.0/24"], refs: [], exit: { kind: "group", group: "mine" } },
    ],
  })
  const ROUTE_SLOTS = [onRoute("appletv", 5, "Apple TV", "home", ["h5"]), onRoute("laptop", 6, "Work laptop", "work")]
  /* Slots with no VPN Client in UniFi: Network routing and a SOCKS proxy with a user, each on two networks, and a port forward to a
   * NAS's SSH on one. */
  const HOME = [BR0.name, "br20"]
  const { unifi: _none, ...dns } = onRoute("dns", 9, "Home LAN", "household")
  const DNS_SLOT: SlotView = { ...dns, ingress: { kind: "smartDns", interfaces: HOME, allow: [] } }
  const listening = (id: string, ordinal: number, input: SlotSpec, rest: Partial<SlotView> = {}): SlotView => ({ ...slotView(id, 3, input), createdAt: H(1000 - ordinal), backups: ["nl", "se"], appliedServer: "de", server: "de", ...rest })
  const LISTENER_SLOTS = [
    listening("socks", 7, { name: "Laptop proxy", exit: { kind: "group", group: "mine" }, ingress: { kind: "proxy", interfaces: HOME, port: 1080, allow: [], username: "family", udp: true } }),
    listening("nas", 8, { name: "NAS SSH", exit: { kind: "server", server: "nl" }, ingress: { kind: "forward", interfaces: [BR0.name], port: 2222, allow: ["192.168.1.0/25"], target: "192.168.1.20", targetPort: 22, network: "tcp" } }, { appliedServer: "nl", server: "nl" }),
  ]

  const rule = (sources: string[], countries: string[] = [], box: Members["box"] = null): Members => ({ sources: { not: false, values: sources }, countries: { not: false, values: countries }, protocols: { not: false, values: [] }, include: "", exclude: "", box })
  const GROUPS: StoredGroup[] = [
    { ...groupView("germany", 1, { name: "Germany", members: rule([], ["DE"]) }), resolved: ["de"], order: ["de"], firstChoice: "de" },
    { ...groupView("mine", 2, { name: "Fast EU", members: rule([], [], "ticked"), ticked: ["de", "l-fra"] }), resolved: ["de", "l-fra"], order: ["de", "l-fra"], firstChoice: "de" },
  ]

  const moves = (prefix: string, slot: string, rows: [hours: number, from: string, to: string, reason: SwitchEvent["reason"]][]) => rows.map(([hours, from, to, reason], i): SwitchEvent => ({
    id: `${prefix}${i}`, owner: { kind: "slot", slot }, slots: [slot], intent: 1, from: { kind: "up", server: from }, to: { kind: "up", server: to }, reason, requestedAt: H(hours), appliedAt: H(hours), evidence: [],
  }))
  const SWITCHES: SwitchEvent[] = [
    { id: "fast-eu", owner: { kind: "group", group: "mine" }, slots: ["gateway", "socks"], intent: 2, from: { kind: "up", server: "l-fra" }, to: { kind: "up", server: "de" }, reason: "failureMove", requestedAt: H(1), appliedAt: H(1),
      evidence: [
        { server: "l-fra", kind: "tcpInfo", verdict: "failed", target: "", round: 0, at: H(1), pingMs: null, newConnectionMs: null },
        { server: "l-fra", kind: "activeProbe", verdict: "failed", target: "cp.cloudflare.com", round: 1, at: H(1), pingMs: null, newConnectionMs: null },
        { server: "de", kind: "activeProbe", verdict: "succeeded", target: "cp.cloudflare.com", round: 1, at: H(1), pingMs: 24, newConnectionMs: 118 },
        { server: "nl", kind: "activeProbe", verdict: "succeeded", target: "cp.cloudflare.com", round: 1, at: H(1), pingMs: 31, newConnectionMs: 132 },
        { server: "l-fra", kind: "activeProbe", verdict: "failed", target: "apple.com", round: 2, at: H(1), pingMs: null, newConnectionMs: null },
        { server: "de", kind: "activeProbe", verdict: "succeeded", target: "apple.com", round: 2, at: H(1), pingMs: 28, newConnectionMs: 141 },
        { server: "nl", kind: "activeProbe", verdict: "succeeded", target: "apple.com", round: 2, at: H(1), pingMs: 37, newConnectionMs: 158 },
      ] },
    { id: "s1", owner: { kind: "slot", slot: "eu" }, slots: ["eu"], intent: 1, from: { kind: "up", server: "nl" }, to: { kind: "up", server: "de" }, reason: "failureMove", requestedAt: H(2), appliedAt: H(2),
      evidence: [{ server: "nl", kind: "activeProbe", verdict: "failed", target: "gstatic.com", round: 1, at: H(2), pingMs: null, newConnectionMs: null }] },
    ...moves("eu", "eu", [[8, "de", "nl", "slownessMove"], [8.4, "nl", "de", "improvementMove"], [40, "de", "nl", "failureMove"], [90, "de", "bg", "failureMove"]]),
    ...moves("st", "stream", [[5, "de", "l-fra", "failureMove"], [50, "l-fra", "de", "improvementMove"]]),
    { id: "s2", owner: { kind: "slot", slot: "eu" }, slots: ["eu"], intent: 1, from: { kind: "down", reason: "unselected" }, to: { kind: "up", server: "nl" }, reason: "initialSelection", requestedAt: H(30), appliedAt: H(30), evidence: [] },
  ]

  const FAKE: Record<string, [ping: number, up: number, megabytes: number]> = { de: [24, 0.99, 900], nl: [31, 0.985, 400], bg: [50, 0.97, 250], se: [100, 0.98, 120], us: [215, 0.985, 60], ro: [90, 0.8, 10], "l-ams": [15, 0.96, 60], "l-fra": [9, 0.98, 90], "l-par": [19, 0.9, 30], "m-hel": [28, 0.99, 180], "m-zur": [41, 0.98, 110], "m-tok": [185, 0.88, 25] }
  const noise = (seed: number) => { const x = Math.sin(seed * 12.9898) * 43758.5453; return x - Math.floor(x) }
  function fakeAnalytics(from: number, to: number, seconds: number, lineages: string[]): AnalyticsBucket[] {
    const out: AnalyticsBucket[] = []
    const step = seconds * 1000
    const all = [...acme, ...aurora, ...manual].filter((l) => FAKE[l.id] && (lineages.length === 0 || lineages.includes(l.id)))
    for (let t = Math.ceil(from / step) * step; t < to; t += step) {
      const hour = new Date(t).getUTCHours()
      const evening = 1 + 0.35 * Math.max(0, Math.sin(((hour - 12) / 12) * Math.PI))
      all.forEach((l, i) => {
        const [ping, up, mb] = FAKE[l.id]
        const r = noise(t / step + i * 101)
        const deadServer = l.id === "l-par" && t > nowMs - 3 * 864e5
        const attempts = 4
        const successes = deadServer ? 0 : r > up ? 2 : 4
        const pingNow = deadServer ? null : Math.round(ping * evening * (0.9 + 0.3 * r))
        out.push({
          start: new Date(t).toISOString(), source: l.source, lineage: l.id, country: l.country?.code ?? "",
          uploaded: Math.round(mb * 1e6 * r * 0.1 * seconds / 3600), downloaded: Math.round(mb * 1e6 * r * seconds / 3600),
          probeSuccesses: successes, probeAttempts: attempts, wanExcluded: 0, unknown: 0,
          pingMedianMs: pingNow, pingP95Ms: pingNow === null ? null : Math.round(pingNow * (1.3 + r)),
          newConnectionMedianMs: pingNow === null ? null : pingNow * 3,
          forcedSwitchAways: r > 0.9 && (deadServer || r > up) ? 1 : 0, servedSeconds: seconds,
          incidents: r > 0.9 && (deadServer || r > up) ? 1 : 0, managementTrafficIncluded: false,
        })
      })
    }
    return out
  }

  const refresh = (hours: number, outcome: RefreshEvent["outcome"], rest: Partial<RefreshEvent> = {}): RefreshEvent => ({ at: H(hours), outcome, failureCode: null, wanExcluded: false, added: 0, changed: 0, missing: 0, ...rest })
  const REFRESHES = new Map([
    ["acme", [refresh(0.5, "unchanged"), refresh(12.5, "updated", { changed: 1 }), refresh(24.5, "unchanged"), refresh(36.5, "failed", { failureCode: "timeout" }), refresh(48.5, "updated", { added: 2, missing: 1 }), refresh(60.5, "failed", { failureCode: "network", wanExcluded: true }), refresh(72.5, "unchanged")]],
    ["aurora", [refresh(0.2, "failed", { failureCode: "http_503" }), refresh(6.2, "failed", { failureCode: "http_503" }), refresh(12.2, "failed", { failureCode: "http_503" }), refresh(40, "updated", { changed: 2 })]],
  ])

  const seeded = [...(vpnClients ? [...SLOTS, ...ROUTE_SLOTS] : []), ...(runs("network") ? [DNS_SLOT] : []), ...LISTENER_SLOTS]
  const on = gateway && runs("gateway")
  const ids = new Set([...seeded.map((slot) => slot.id), ...(on ? ["gateway"] : [])])
  const carries = ({ slot }: { slot: string }) => ids.has(slot)
  const flows = (liveTraffic ? LIVE_FLOWS : TEST_FLOWS).filter(carries)
  const traffic = liveTraffic ? DEMO_TRAFFIC.filter(carries) : null
  const switches = SWITCHES.map((move) => ({ ...move, slots: move.slots.filter((id) => ids.has(id)) })).filter((move) => move.slots.length > 0)

  daemon.set({
    catalogue: [...acme, ...aurora, ...manual],
    sources: new Map([["acme", ACME], ["aurora", AURORA], ["manual", MANUAL]]),
    secrets: new Map([["acme", { url: "https://sub.acme.example/s/fake-token-3f9a1c7e" }], ["aurora", { url: "https://aurora.example/sub/fake-token-a81d" }]]),
    pastedItems: new Map([["manual", manualItems]]),
    slots: new Map(seeded.map((s) => [s.id, s])),
    activity: { tcpAvailable: true, items: flows },
    recorder: { session: null, simulate: traffic, arms: true, generations: 0 },
    passwords: new Map([["socks", "demo-password"]]),
    groups: new Map(GROUPS.map((g) => [g.id, g])),
    ...LIBRARY,
    listProfiles: new Map([["https://routing.example/roscom.json", PROFILE], ["https://routing.example/happ.json", { ...PROFILE, name: "Happ Default" }]]),
    switches,
    refreshes: REFRESHES,
    analytics: fakeAnalytics,
  })
  daemon.setGateway({
    ...host,
    ...(on && {
      row: gatewayRow(1, { kind: "group", group: "mine" }, { ...NO_APPS, protect: true }, { name: "UniFi OS", appliedServer: "de", server: "de", backups: ["nl", "se"] }),
      placed: true, live: true,
    }),
  })
  if (empty) daemon.set({ routes: new Map(), lists: new Map(), slots: new Map(SLOTS.map((s) => [s.id, s])) })
}
