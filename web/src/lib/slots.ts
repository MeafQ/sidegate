import { ipv4Bits, ipv4Network, ipv4Overlaps, ipv4Prefix, type IPv4Prefix } from "../../shared/ipv4.ts"
import { listed } from "./format.ts"
import { rate, RATING_WORDS, type Rating, type ServerRating } from "./health.ts"
import { t, tp } from "./i18n.ts"
import { ListenerFault, MAX_LISTENERS, PlanFault, SmartDNSFault, type BuiltInExitView, type ClientTrouble, type FeatureCapability, type HostCapabilities, type SlotUnifi, type DownReason, type Exit, type GatewayInput, type GatewayOsStatus, type GatewayScope, type GroupView, type HostInterface, type HostView, type Ingress, type IngressInput, type LineageId, type ListenerBridge, type ListenerIngress, type MatchSourceView, type RouteRuleInput, type RouteRuleView, type RouteView, type RuleId, type ServerView, type SlotId, type SlotRuleView, type SlotView, type SmartDNSBridge, type SmartDNSStatus, type SourceView, type UniFiClient, type UnifiTrouble, type View, type VpnClients } from "./schema.ts"
import { entryText, refLabel, refTrouble } from "./lists.ts"
import { isVpnClient, WORSE, worstTrouble, type Tone, type Trouble } from "./troubles.ts"
import type { Conflicted, ReadData } from "./write.ts"

/** The address of a new route before its Create: apart from every stored one's, which can be at any id, "new" too. */
export const NEW_ROUTE = "/route/new"

/** The address of a stored route. */
export const routeAt = (id: string) => `/routes/${id}`
/** The query a route's page opens and scrolls to one rule by: `?rule=<rule id>`. */
export const RULE_PARAM = "rule"
/** A route's page opened at one of its rules. */
export const ruleAt = (route: string, rule: string) => `${routeAt(route)}?${new URLSearchParams({ [RULE_PARAM]: rule })}`
/** Rulesets. */
export const LISTS = "/rulesets"
/** Rulesets with one list expanded: `?inspect=<list id>`. */
export const listAt = (list: string) => `${LISTS}?${new URLSearchParams({ inspect: list })}`
/** A new route's address that opens on a routing profile's rules: `?fromProfile=<list id>`. */
export const FROM_PROFILE = "fromProfile"
export const fromProfileAt = (list: string) => `${NEW_ROUTE}?${new URLSearchParams({ [FROM_PROFILE]: list })}`
/** The page an Exit names: a group's, a source's or a route's tab, or All servers; null for a server, Direct and Block. */
export function exitAt(exit: Exit): string | null {
  switch (exit.kind) {
    case "group": return `/groups/${exit.group}`
    case "source": return `/sources/${exit.source}`
    case "route": return routeAt(exit.route)
    case "all": return "/servers"
    default: return null
  }
}
/** The Dashboard's state for a link that names a client: the board brings its tile into view. */
export const revealing = (slot: string) => ({ revealSlot: slot })

/** The site as named at the gateway, with the address used to reach it even when names are shared. */
export function siteName(view: Pick<View, "host"> | undefined): string {
  const hostname = view?.host.hostname.trim()
  const { host, hostname: address } = window.location
  return hostname && hostname.toLowerCase() !== address.toLowerCase() ? `${hostname} (${host})` : host
}

/** The Gateway services exit's id: its slot's in the view, its writes' address, and its tile's on the Dashboard. */
export const GATEWAY_ID = "gateway" as SlotId

export type ConnectionKind = Ingress["kind"]

/** A slot whose traffic comes in through `kind`. */
type Through<K extends ConnectionKind> = SlotView & { readonly ingress: Extract<Ingress, { kind: K }> }
export const isBlock = (exit: Exit): boolean => exit.kind === "block"
/** The Gateway services exit's slot. */
export const isGateway = (slot: SlotView): slot is Through<"gateway"> => slot.ingress.kind === "gateway"
/** A slot whose traffic comes in on a LAN listener: a proxy or a forward. */
export type Listener = SlotView & { readonly ingress: ListenerIngress }
export const isListener = (slot: SlotView): slot is Listener => slot.ingress.kind === "proxy" || slot.ingress.kind === "forward"
/** Network routing on LAN bridges, with its own state. */
export type SmartDns = Through<"smartDns"> & { readonly smartDns: SmartDNSStatus }
export const isSmartDns = (slot: SlotView): slot is SmartDns => slot.ingress.kind === "smartDns"
/** Every slot but the Gateway services exit, which the board, its outages and its names hold apart: VPN Clients, listeners and Network
 * routing. */
export const ordinarySlots = (slots: readonly SlotView[]): SlotView[] => slots.filter((slot) => !isGateway(slot))

/** Whether the host is known to lack a feature. A probe that couldn't tell refuses nothing. */
export const isFeatureUnsupported = (feature: FeatureCapability): boolean => !feature.supported && feature.indeterminate !== true

/** Whether a saved slot stays closed because the host can't run its kind. It can still be renamed, and deleted or turned off. */
export const slotUnsupported = (slot: Pick<SlotView, "runtime">): boolean => slot.runtime.errorCode === "unsupported"

/** Why the core runs nothing of a slot the host can run, or null. Its routes still name the servers the daemon chose for them, which
 * carry nothing of it. */
export const planFault = (slot: Pick<SlotView, "runtime">): PlanFault | null => PlanFault.safeParse(slot.runtime.errorCode).data ?? null
const PLAN_FAULT_WORDS: Record<PlanFault, string> = {
  get slot_refused() { return t("slot.fault.refused") },
  get ruleset_unwritten() { return t("slot.fault.rulesetUnwritten") },
}
export const planFaultWords = (fault: PlanFault): string => PLAN_FAULT_WORDS[fault]
/** Whether the core runs nothing of a slot, whatever its routes say. */
export const isUnrun = (slot: Pick<SlotView, "runtime">): boolean => slotUnsupported(slot) || planFault(slot) !== null

/** What a feature's host lacks, "missing wireguard", or null where the probe names nothing. */
export const missingWords = ({ missing = [] }: FeatureCapability): string | null => (missing.length > 0 ? t("settings.missingModules", { modules: missing.join(", ") }) : null)

/** What an unsupported slot says: that it isn't supported, and what its host lacks. */
export function unsupportedWords(slot: Pick<SlotView, "ingress">, capabilities: HostCapabilities): string {
  const feature = { smartDns: capabilities.network, vpnClient: capabilities.vpnClient, gateway: capabilities.gateway, proxy: null, forward: null }[slot.ingress.kind]
  return [t("connections.notSupported"), feature && missingWords(feature)].filter(Boolean).join(" · ")
}

/** The Gateway services exit while it is on: its slot, named by its title, with the apps it takes, and the host's facts beside it. */
export type GatewayOn = SlotView & { readonly scope: GatewayScope; readonly available: GatewayScope; readonly osStatus: GatewayOsStatus }

/** The Gateway services exit from the view: its slot at the id `gateway` and the host it runs on, or null while it is off. */
export function gatewayOf(view: { readonly slots: readonly SlotView[]; readonly host: Pick<HostView, "available" | "osStatus"> }): GatewayOn | null {
  const slot = view.slots.find(isGateway)
  if (!slot) return null
  return { ...slot, name: t("gateway.title"), scope: slot.ingress.scope, available: view.host.available, osStatus: view.host.osStatus }
}

/** What a slot is called wherever it is named: the Gateway services exit by its title, in the page's language. */
export const slotName = (slot: Pick<SlotView, "name" | "ingress">): string => (slot.ingress.kind === "gateway" ? t("gateway.title") : slot.name)

/** The optional apps, in the order the exit's settings list them. Their names are UniFi's, the same in every language. */
export const GATEWAY_APPS = ["protect", "drive", "access", "talk", "connect"] as const satisfies readonly (keyof GatewayScope)[]
export type GatewayApp = (typeof GATEWAY_APPS)[number]
const APP_WORDS: Record<GatewayApp, string> = { protect: "Protect", drive: "Drive", access: "Access", talk: "Talk", connect: "Connect" }
export const appWords = (app: GatewayApp): string => APP_WORDS[app]

/** No app: what turning the exit on takes unless one is ticked. */
export const NO_APPS: GatewayScope = { protect: false, drive: false, access: false, talk: false, connect: false }

/** The apps the exit's settings list: each installed, and each still taken that no longer is, so it can be let go. */
export const listedApps = (gateway: Pick<GatewayOn, "available" | "scope">): GatewayApp[] => GATEWAY_APPS.filter((app) => gateway.available[app] || gateway.scope[app])

/** Turn off's conflict, read at the version past the one it was pressed over: off already is what it asked; still on, another writer
 * moved the exit, which is changed elsewhere, and what is held for it stays. */
export const turnOffConflict = (data: ReadData): Conflicted<GatewayInput> | undefined => ((data as View).slots.some(isGateway) ? undefined : { kind: "agreed" })

/** Whether the exit's own route carries nothing now: its traffic then fails open, out the WAN, and is never dropped. */
export const failsOpen = (gateway: GatewayOn): boolean => outageOf(gateway) === "offline"

/** Whether unifi-core waits on the owner: a restart into its group, or its drop-in put back. An unsupported exit has neither to do. */
export const osWaits = (gateway: Pick<GatewayOn, "osStatus" | "runtime">): boolean => !slotUnsupported(gateway) && (gateway.osStatus === "restartRequired" || gateway.osStatus === "missing")

/** Whether the exit wants the owner's eye: its traffic goes direct, or unifi-core waits. Its tile is amber then. */
export const gatewayWarns = (gateway: GatewayOn): boolean => failsOpen(gateway) || osWaits(gateway)

/** The exit's dot: a slot's, but amber where a slot's would be red, since a route of it with no server up sends its traffic out the
 * WAN instead of dropping it, and amber while unifi-core waits. */
export function gatewayDot(gateway: GatewayOn, servers: ReadonlyMap<LineageId, ServerView>): SlotDotLook {
  const look = slotDot(gateway, servers)
  const amber = (words: string): SlotDotLook => ({ fill: { kind: "rated", rating: "unstable" }, words, pulse: look.pulse })
  if (failsOpen(gateway)) return amber(t("gateway.failOpen"))
  if (osWaits(gateway)) return amber(t(gateway.osStatus === "missing" ? "gateway.os.missing" : "gateway.os.restartRequired"))
  return look
}

/** An ingress edit waits for its own readback. A closed gate or a confirmed plan fault still wins. */
export const applyingIngress = (slot: Pick<SlotView, "ingressApplying" | "runtime">) =>
  slot.ingressApplying && slot.runtime.phase !== "closed" && slot.runtime.errorCode === null

/** Why a listener takes no connections on any of its networks, from its runtime's error or its bridges', or null while one listens or
 * it fails for another reason. Bridges that aren't up and say no fault wait, as after a change, until the runtime is ready. */
export function listenerFault(slot: Pick<SlotView, "ingress" | "runtime" | "endpoints" | "ingressApplying">): ListenerFault | null {
  if (slot.ingress.kind !== "proxy" && slot.ingress.kind !== "forward") return null
  if (applyingIngress(slot)) return null
  const fault = ListenerFault.safeParse(slot.runtime.errorCode)
  if (fault.success) return fault.data
  const rows = slot.endpoints ?? []
  if (rows.length === 0 || rows.some((row) => row.ready)) return null
  const told = rows.map((row) => ListenerFault.safeParse(row.errorCode).data).find((code) => code !== undefined)
  return told ?? (slot.runtime.phase === "ready" && slot.runtime.errorCode === null ? "listener_failed" : null)
}

/** The networks a listener takes no connections on while it listens on another. */
export function listenerPartialFault(slot: Pick<SlotView, "ingress" | "runtime" | "endpoints" | "ingressApplying">): ListenerBridge[] {
  const rows = slot.endpoints ?? []
  return !applyingIngress(slot) && listenerFault(slot) === null && rows.some((row) => row.ready) ? rows.filter((row) => !row.ready) : []
}

const LISTENER_FAULT_WORDS: Record<ListenerFault, string> = {
  get port_busy() { return t("listener.fault.portBusy") },
  get interface_down() { return t("listener.fault.interfaceDown") },
  get listener_failed() { return t("listener.fault.failed") },
}
export const listenerFaultWords = (fault: ListenerFault): string => LISTENER_FAULT_WORDS[fault]

const endpointFaultWords = (row: Pick<ListenerBridge, "errorCode">): string => listenerFaultWords(ListenerFault.safeParse(row.errorCode).data ?? "listener_failed")
/** Why one of a listener's networks takes no connections, or null while it does or hasn't said yet. */
export function endpointFault(slot: Pick<SlotView, "ingress" | "runtime" | "endpoints" | "ingressApplying">, row: ListenerBridge): string | null {
  if (row.ready || applyingIngress(slot)) return null
  if (row.errorCode !== undefined || listenerPartialFault(slot).length > 0) return endpointFaultWords(row)
  const fault = listenerFault(slot)
  return fault === null ? null : listenerFaultWords(fault)
}

/** What a listener's failed networks say: the fault and its network, or how many failed. */
export const listenerPartialWords = (failed: readonly ListenerBridge[], host: readonly HostInterface[]): string =>
  failed.length === 1 ? t("listener.fault.on", { fault: endpointFaultWords(failed[0]), network: bridgeName(host, failed[0].bridge) }) : tp("networks.down", failed.length)

/** An error code of Network routing's, its own or one a listener has too, or null for another's. */
const smartDnsCode = (code: string | null | undefined): SmartDNSFault | ListenerFault | null =>
  SmartDNSFault.safeParse(code).data ?? ListenerFault.safeParse(code).data ?? null

/** Why Network routing intercepts none of its networks, from its runtime's error. */
export const smartDnsFault = (slot: Pick<SlotView, "ingress" | "runtime">): SmartDNSFault | ListenerFault | null =>
  (slot.ingress.kind === "smartDns" ? smartDnsCode(slot.runtime.errorCode) : null)

const SMART_DNS_FAULT_WORDS: Record<SmartDNSFault, string> = {
  get smart_dns_overlap() { return t("smartDns.fault.overlap") },
  get smart_dns_routing() { return t("smartDns.fault.routing") },
  get smart_dns_pool() { return t("smartDns.fault.pool") },
}
const smartDnsFaultWords = (fault: SmartDNSFault | ListenerFault): string =>
  fault in SMART_DNS_FAULT_WORDS ? SMART_DNS_FAULT_WORDS[fault as SmartDNSFault] : listenerFaultWords(fault as ListenerFault)

/** Why one network isn't intercepted, or null while it is. */
export function smartDnsBridgeFault(bridge: Pick<SmartDNSBridge, "dnsReady" | "errorCode">): string | null {
  const fault = smartDnsCode(bridge.errorCode)
  return fault !== null ? smartDnsFaultWords(fault) : bridge.dnsReady && bridge.errorCode === undefined ? null : t("smartDns.state.down")
}

/** The networks Network routing doesn't intercept while it intercepts another. */
export const smartDnsFailedBridges = (slot: SmartDns): SmartDNSBridge[] =>
  (!applyingIngress(slot) && slot.smartDns.dnsReady ? slot.smartDns.bridges.filter((bridge) => smartDnsBridgeFault(bridge) !== null) : [])

/** What lets traffic past Network routing, or leaves it failing, which turns its dot amber: its proxied traffic fails until the core is
 * ready; its network's DHCP hands out DNS servers past the gateway; UniFi's own DNS filter conflicts with its domains; and its devices'
 * IPv6 gets past its domains, as the kernel can't redirect IPv6 DNS. */
export type SmartDnsExposure = "proxyWaiting" | "externalDns" | "contentFiltering" | "ipv6Nat"
/** What Network routing says of itself while it stands, the gravest first: its exposures, then what it does by design, which leaves
 * its dot alone. An allow list can't name an IPv6 client, so on a network it takes only a part of, IPv6 is neither intercepted nor
 * blocked, and IP rules match IPv4 alone. */
export type SmartDnsWarning = SmartDnsExposure | "ipv6Bypass" | "ipv6IpOnly"
type Warned = Pick<SmartDns, "ingress" | "status" | "smartDns">
/** Whether Network routing has everyone on a bridge by the bridge itself, whatever its subnets are. */
export const bridgeWhole = ({ allow, whole }: Pick<SmartDns["ingress"], "allow" | "whole">, bridge: string): boolean => allow.length === 0 || (whole ?? []).includes(bridge)
/** What one network of it warns of. One that isn't intercepted says its fault, not what its rules do by design. */
export function smartDnsBridgeWarnings({ ingress, status, smartDns: dns }: Warned, bridge: SmartDNSBridge): SmartDnsWarning[] {
  if (smartDnsBridgeFault(bridge) !== null) return []
  /* A network the list takes whole has its IPv6 blocked or its DNS redirected all the same, unless the kernel can't. */
  const ipv6Bypass = bridge.ipv6Bridge && !bridgeWhole(ingress, bridge.bridge) && ((dns.dnsEnabled && bridge.ipv6Nat && !bridge.ipv6Redirect) || (status !== "direct" && !bridge.ipv6Blocked))
  return [
    ...(!bridge.proxyReady ? ["proxyWaiting" as const] : []),
    ...(dns.dnsEnabled && (bridge.externalDns?.length ?? 0) > 0 ? ["externalDns" as const] : []),
    ...(dns.dnsEnabled && bridge.contentFiltering ? ["contentFiltering" as const] : []),
    ...(dns.dnsEnabled && bridge.ipv6Bridge && !bridge.ipv6Nat && !ipv6Bypass ? ["ipv6Nat" as const] : []),
    ...(ipv6Bypass ? ["ipv6Bypass" as const] : []),
    ...(dns.ipEnabled && bridge.ipv6Bridge && !bridge.ipv6Blocked && !ipv6Bypass ? ["ipv6IpOnly" as const] : []),
  ]
}
const WARNINGS = ["proxyWaiting", "externalDns", "contentFiltering", "ipv6Nat", "ipv6Bypass", "ipv6IpOnly"] as const satisfies readonly SmartDnsWarning[]
/** Every warning of its networks, the gravest first, each once. */
export function smartDnsWarnings(slot: Warned): SmartDnsWarning[] {
  const said = new Set(slot.smartDns.bridges.flatMap((bridge) => smartDnsBridgeWarnings(slot, bridge)))
  return WARNINGS.filter((warning) => said.has(warning))
}
export const warnedBridges = (slot: Warned, warning: SmartDnsWarning): SmartDNSBridge[] =>
  slot.smartDns.bridges.filter((bridge) => smartDnsBridgeWarnings(slot, bridge).includes(warning))
/** The networks a warning is of, by name, where it isn't of them all: one's name, or how many. */
export function warnedNetworks(slot: Warned, warning: SmartDnsWarning, host: readonly HostInterface[]): string | null {
  const { bridges } = slot.smartDns
  const warned = warnedBridges(slot, warning)
  return warned.length === bridges.length ? null : warned.length === 1 ? bridgeName(host, warned[0].bridge) : tp("networks.count", warned.length)
}

const SMART_DNS_EXPOSURE_WORDS: Record<SmartDnsExposure, string> = {
  get proxyWaiting() { return t("smartDns.state.proxyWaiting") },
  get externalDns() { return t("smartDns.warn.externalDns") },
  get contentFiltering() { return t("smartDns.warn.contentFiltering") },
  get ipv6Nat() { return t("smartDns.warn.ipv6Nat") },
}
export const smartDnsExposureWords = (exposure: SmartDnsExposure): string => SMART_DNS_EXPOSURE_WORDS[exposure]
export const isExposure = (warning: SmartDnsWarning): warning is SmartDnsExposure => warning in SMART_DNS_EXPOSURE_WORDS
/** Its gravest exposure, the one its tile says. */
export const smartDnsExposure = (slot: Warned): SmartDnsExposure | undefined => smartDnsWarnings(slot).find(isExposure)

/** Whether Network routing takes nothing off its bridge: on Direct, or on a route that comes to the same. */
export const isInert = ({ smartDns: dns }: Pick<SmartDns, "smartDns">): boolean => !dns.dnsEnabled && !dns.ipEnabled

/** How Network routing stands, worst first: down everywhere with its fault's words, amber with the networks it fails on or its gravest
 * exposure, or at ease, its Exit's dot then speaking for it. `host` gives the networks their names; without it they are bridges. */
export function smartDnsState(slot: SmartDns, host: readonly HostInterface[] = []): { tone: Tone | null; words: string } {
  if (slotUnsupported(slot)) return { tone: "bad", words: t("connections.notSupported") }
  const unrun = planFault(slot)
  if (unrun !== null) return { tone: "bad", words: planFaultWords(unrun) }
  if (applyingIngress(slot)) return { tone: null, words: t("listener.applying") }
  const fault = smartDnsFault(slot)
  if (fault !== null) return { tone: "bad", words: smartDnsFaultWords(fault) }
  if (!slot.smartDns.dnsReady) return { tone: "bad", words: t("smartDns.state.down") }
  const failed = smartDnsFailedBridges(slot)
  if (failed.length === 1) return { tone: "warn", words: t("networks.named", { network: bridgeName(host, failed[0].bridge), words: smartDnsBridgeFault(failed[0]) ?? "" }) }
  if (failed.length > 1) return { tone: "warn", words: tp("networks.failed", failed.length) }
  const exposure = smartDnsExposure(slot)
  if (!exposure) return { tone: null, words: t(isInert(slot) ? "smartDns.state.inert" : "smartDns.state.ready") }
  return { tone: "warn", words: exposureWords(slot, exposure, host) }
}

/** A warning's words, after the networks it is of where that isn't all of them. */
export function warningWords(slot: Warned, warning: SmartDnsWarning, host: readonly HostInterface[], words: string): string {
  const network = warnedNetworks(slot, warning, host)
  return network === null ? words : t("networks.named", { network, words })
}
export const exposureWords = (slot: Warned, exposure: SmartDnsExposure, host: readonly HostInterface[]): string =>
  warningWords(slot, exposure, host, smartDnsExposureWords(exposure))

/** What a warning means on `rows`, the networks it is of, and what to do about it. */
export function smartDnsNote(warning: Exclude<SmartDnsWarning, "proxyWaiting">, rows: readonly SmartDNSBridge[], host: readonly HostInterface[]): string {
  if (warning !== "externalDns") return t(`smartDns.note.${warning}`)
  const outside = rows.map(({ bridge, externalDns = [] }) => ({ network: bridgeName(host, bridge), servers: externalDns }))
  return outside.length === 1 ? t("smartDns.note.externalDns", { network: outside[0].network, servers: listed(outside[0].servers) })
    : t("smartDns.note.externalDnsMany", { networks: listed(outside.map(({ network, servers }) => `${network} (${servers.join(", ")})`)) })
}

/** An address and port as they are typed, "192.168.1.1:1080". */
export const endpointAt = (address: string, port: number): string => `${address}:${port}`

/** Where a listener takes connections: its one address with the port, or its networks and the port, which is one on them all. */
export function listenerPlace({ ingress, endpoints = [] }: Pick<Listener, "ingress" | "endpoints">, host: readonly HostInterface[]): string {
  const addresses = endpoints.flatMap((row) => row.addresses)
  return addresses.length === 1 && endpoints.length === 1 ? endpointAt(addresses[0], ingress.port) : `${networksLabel(host, ingress.interfaces)} · :${ingress.port}`
}

const NETWORK_WORDS: Record<Extract<ListenerIngress, { kind: "forward" }>["network"], string> = {
  get tcp() { return t("listener.network.tcp") },
  get udp() { return t("listener.network.udp") },
  get "tcp,udp"() { return t("listener.network.both") },
}
export const networkWords = (network: keyof typeof NETWORK_WORDS): string => NETWORK_WORDS[network]

/** What a listener speaks, in a few words: "HTTP + SOCKS5 · UDP", or a forward's "TCP → 10.0.0.5:53". */
export function listenerWords(ingress: ListenerIngress): string {
  if (ingress.kind === "proxy") return ingress.udp ? t("listener.proxyUdp") : t("listener.proxy")
  return t("listener.forwardTo", { network: networkWords(ingress.network), target: `${ingress.target}:${ingress.targetPort}` })
}

/** What an ingress's edit asked for, as a conflict names it: what a listener speaks, or the bridges Network routing is on. */
export const ingressWords = (ingress: IngressInput): string => (ingress.kind === "smartDns" ? ingress.interfaces.join(", ") : listenerWords(ingress))

/** What a listener's tile says of its protocol, only where it isn't its kind's default: a proxy speaks HTTP + SOCKS5 with UDP, so
 * says "UDP off" alone; a forward sends TCP, so says "UDP" or "TCP+UDP". Null at the default. */
export function listenerProtocolNote(ingress: ListenerIngress): string | null {
  if (ingress.kind === "proxy") return ingress.udp ? null : t("listener.udpOff")
  return ingress.network === "tcp" ? null : networkWords(ingress.network).replaceAll(" ", "")
}

/** The client addresses accepted by the daemon's closeTarget. */
export function canCloseClient(ip: string): boolean {
  const bits = ipv4Bits(ip)
  return bits !== null && bits !== 0 && (bits >>> 24) !== 127
}

/** The most entries a listener's allow list holds, as the daemon counts them, each once. */
export const MAX_ALLOW = 64

/** The daemon sorts the canonical strings lexically, including the /32 suffix. */
export const sortedAllow = (entries: readonly string[]) => [...new Set(entries)].toSorted()
export const allowLabel = (cidr: string) => cidr.endsWith("/32") ? cidr.slice(0, -3) : cidr

/** Never widen a pasted prefix. Only the explicit Add row can supply its masked form.
 * Keep every unaccepted token in the editor, including valid ones beyond the limit. */
export function allowBatch(text: string, current: readonly string[]) {
  const tokens = text.split(/[\s,]+/).filter(Boolean)
  const have = new Set(current)
  const add: string[] = []
  const left: string[] = []
  let full = false
  let invalid = false
  let unmasked = false
  for (const raw of tokens) {
    const cidr = ipv4Network(raw)
    if (cidr === null) invalid = true
    else if (raw.includes("/") && raw !== cidr) unmasked = true
    else if (have.has(cidr)) continue
    else if (have.size >= MAX_ALLOW) full = true
    else {
      have.add(cidr)
      add.push(cidr)
      continue
    }
    left.push(raw)
  }
  return { add, left, full, invalid, unmasked }
}

/** Include secondary subnets. A chip may cover a whole subnet or only a part of it. */
export function allowNetworks(bridges: readonly LanBridge[], allow: readonly string[]) {
  const ranges = allow.map(ipv4Prefix).filter((p) => p !== null)
  const missing: string[] = []
  const networks = bridges.flatMap(({ name, network, prefixes }) => {
    const valid = prefixes.map(ipv4Prefix).filter((p) => p !== null)
    if (allow.length && !valid.some((p) => ranges.some((r) => ipv4Overlaps(p, r)))) missing.push(network || name)
    return valid
  })
  return { networks, missing }
}

export function allowChoices(networks: readonly IPv4Prefix[], clients: readonly UniFiClient[]) {
  const visible = clients.filter(({ ip }) => {
    const bits = ipv4Bits(ip)
    return bits !== null && networks.some(({ base, length }) => bits >= base && bits < base + 2 ** (32 - length))
  })
  return { fixed: visible.filter((c) => c.fixedIP), dynamic: visible.filter((c) => !c.fixedIP) }
}

/** A LAN bridge, whole: every address and subnet the host reads on it, one bridge to a network in UniFi. With no address, the host
 * no longer has it. */
export type LanBridge = { readonly name: string; readonly addresses: readonly string[]; readonly prefixes: readonly string[]; readonly ipv6: boolean; readonly network?: string; readonly localDomain?: string }

/** The host's bridges in its order, each once, whichever of its addresses its rows name. */
export function lanBridges(host: readonly HostInterface[]): LanBridge[] {
  return [...new Set(host.map((row) => row.name))].map((name) => {
    const rows = host.filter((row) => row.name === name)
    const network = rows.find((row) => row.network)?.network
    const localDomain = rows.find((row) => row.localDomain)?.localDomain
    return {
      name, addresses: rows.map((row) => row.address), prefixes: [...new Set(rows.map((row) => row.prefix).filter((prefix) => prefix !== ""))], ipv6: rows.some((row) => row.ipv6),
      ...(network && { network }), ...(localDomain && { localDomain }),
    }
  })
}

/** The bridges a slot can be put on: the host's, then each of `kept` the host no longer has, so it can be let go. */
export function bridgeChoices(host: readonly HostInterface[], kept: readonly string[]): LanBridge[] {
  const live = lanBridges(host)
  const gone = [...new Set(kept)].filter((name) => !live.some((bridge) => bridge.name === name))
  return [...live, ...gone.map((name) => ({ name, addresses: [], prefixes: [], ipv6: false }))]
}

/** The most bridges a slot is on. */
export const MAX_BRIDGES = 64

/** A bridge by UniFi's name for its network and its own, "Default · br0", or its own alone while UniFi gives none. */
export const bridgeLabel = (at: Pick<LanBridge, "name" | "network">): string => (at.network ? `${at.network} · ${at.name}` : at.name)

/** A bridge by UniFi's name for its network, or its own while UniFi gives none. */
export const bridgeName = (host: readonly HostInterface[], bridge: string): string => host.find((row) => row.name === bridge && row.network)?.network ?? bridge

/** A slot's networks in a few words: one's label, two names, or how many. */
export function networksLabel(host: readonly HostInterface[], bridges: readonly string[]): string {
  if (bridges.length > 2) return tp("networks.count", bridges.length)
  return bridges.length === 1 ? bridgeLabel({ name: bridges[0], network: host.find((row) => row.name === bridges[0] && row.network)?.network }) : bridges.map((bridge) => bridgeName(host, bridge)).join(", ")
}

/** Every network of a slot in full, "Default · br0, IoT · br20". */
export const networksTitle = (host: readonly HostInterface[], bridges: readonly string[]): string => bridges.map((bridge) => networksLabel(host, [bridge])).join(", ")

/** The ports a listener takes connections on, which the daemon keeps clear of the system's, and those a forward sends to. */
export const LISTEN_PORTS = { min: 1024, max: 65535 } as const
/** Whether the gateway's own services hold a port on every bridge, as the daemon reserves it: the last range is WireGuard's, over UDP
 * alone, which a proxy always may carry. */
export const isReservedPort = (port: number, over: "tcp" | "udp" | "tcp,udp"): boolean =>
  port === 53299 || (port >= 12341 && port <= 12349) || (over !== "tcp" && port >= 51831 && port <= 51838)
export const TARGET_PORTS = { min: 1, max: 65535 } as const
/** A port as typed, or null for none in `range`. */
export const portOf = (text: string, range: { readonly min: number; readonly max: number }): number | null => {
  const port = /^\d{1,5}$/.test(text.trim()) ? Number(text) : Number.NaN
  return port >= range.min && port <= range.max ? port : null
}

/** The most bytes a proxy's username or password takes. */
export const MAX_SIGN_IN_BYTES = 255
export const byteLength = (text: string): number => new TextEncoder().encode(text).length
/** What's wrong with a proxy's username as sent, trimmed: too long, or a colon or control character, which the sign-in can't carry. */
export function usernameTrouble(username: string): "tooLong" | "bad" | null {
  if (byteLength(username) > MAX_SIGN_IN_BYTES) return "tooLong"
  return /[:\p{Cc}]/u.test(username) ? "bad" : null
}

/** The LAN's slots on the board, oldest first, how many of the places they share are used, and how many are free. */
export function listenerBoard(slots: readonly SlotView[]): { listeners: Listener[]; smartDns: SmartDns[]; used: number; free: number } {
  const listeners = onBoard(slots.filter(isListener)) as Listener[]
  const smartDns = onBoard(slots.filter(isSmartDns)) as SmartDns[]
  const used = listeners.length + smartDns.length
  return { listeners, smartDns, used, free: Math.max(0, MAX_LISTENERS - used) }
}

/** Deleting slots keep their reservations until the gateway acknowledges removal. */
export const networkPeers = (slots: readonly SlotView[], bridges: readonly string[], except?: SlotId) =>
  slots.filter(isSmartDns).filter((slot) => slot.id !== except && slot.ingress.interfaces.some((bridge) => bridges.includes(bridge)))

export const bridgeHolder = (slots: readonly SlotView[], bridge: string, except?: SlotId): SmartDns | undefined =>
  networkPeers(slots, [bridge], except).find((slot) => !slot.ingress.allow.length)

/** Compile once per selection, then check both the draft and every visible picker row. */
export function clientClaims(peers: readonly SmartDns[]) {
  const claims = peers.flatMap(({ name, ingress }) => ingress.allow.map((cidr) => ({ name, prefix: ipv4Prefix(cidr) })))
  if (!claims.length) return undefined
  return (cidr: string) => {
    const candidate = ipv4Prefix(cidr)
    return candidate ? claims.find(({ prefix }) => prefix && ipv4Overlaps(prefix, candidate))?.name : undefined
  }
}

/** One of the positions UniFi has for VPN Clients. `unknown` means the page can't tell who holds it, never that it's free. */
export type Box =
  | { kind: "slot"; slot: SlotView }
  | ({ kind: "foreign" } & VpnClients["foreign"][number])
  | { kind: "free"; position: number }
  | { kind: "unknown"; position: number }

/** The board's positions, how many of them are free, how many VPN Clients there are, ours and the rest, and how many past UniFi's limit. */
export type Board = { boxes: Box[]; free: number; used: number; overflow: number }

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Our slots in the board's order, oldest first. */
const onBoard = (slots: readonly SlotView[]) => slots.toSorted((a, b) => byId(a.createdAt, b.createdAt) || byId(a.id, b.id))

/** Foreign clients by network ID, then our VPN Clients oldest first, then the rest, so a new slot lands where the free spot was and nothing moves. Past UniFi's limit every row still shows
 * and nothing is free. Without a read of UniFi, no position can be called free. */
export function boardBoxes(slots: readonly SlotView[], clients: VpnClients): Board {
  const ours: Box[] = onBoard(slots.filter(isVpnClient)).map((slot) => ({ kind: "slot", slot }))
  const foreign: Box[] = clients.known
    ? clients.foreign.toSorted((a, b) => byId(a.id, b.id)).map((client) => ({ kind: "foreign", ...client }))
    : []
  const taken = ours.length + foreign.length
  const rest = Math.max(0, clients.limit - taken)
  const open: Box[] = Array.from({ length: rest }, (_, i) => ({ kind: clients.known ? "free" : "unknown", position: taken + i + 1 }))
  return { boxes: [...foreign, ...ours, ...open], free: clients.known ? rest : 0, used: taken, overflow: Math.max(0, taken - clients.limit) }
}

/** Why a failed route carries nothing, as its tile says it now. A failed route never has the reasons of a slot with no route (`RouteDown`). */
const DOWN_WORDS: Record<NonNullable<Route["downReason"]>, string> = {
  get noUsableServer() { return t("slot.down.noUsableServer") },
  get serverMissing() { return t("slot.down.serverMissing") },
  get serverRefused() { return t("slot.down.serverRefused") },
  get confirmedDead() { return t("slot.down.confirmedDead") },
  get plumbingUnavailable() { return t("slot.down.plumbingUnavailable") },
}

/** Why a slot carried nothing at a moment that is over, as the Events timeline says it: each a state it was in, never one still
 * under way. */
const PAST_DOWN_WORDS: Record<DownReason, string> = {
  get unselected() { return t("slot.pastDown.unselected") },
  get deleting() { return t("slot.pastDown.deleting") },
  get noUsableServer() { return t("slot.pastDown.noUsableServer") },
  get serverMissing() { return t("slot.pastDown.serverMissing") },
  get serverRefused() { return t("slot.pastDown.serverRefused") },
  get confirmedDead() { return t("slot.pastDown.confirmedDead") },
  get plumbingUnavailable() { return t("slot.pastDown.plumbingUnavailable") },
  /* A switch off Direct or Block names it: the slot was back on the VPN with no server ready yet. */
  get noExit() { return t("slot.pastDown.noExit") },
}

export const pastDownWords = (reason: DownReason): string => PAST_DOWN_WORDS[reason]

const STATUS_WORDS: Record<SlotView["status"], string> = {
  get serving() { return t("slot.status.serving") },
  get checking() { return t("slot.status.checking") },
  get failed() { return t("slot.status.failed") },
  get direct() { return t("slot.status.direct") },
  get block() { return t("slot.status.block") },
}

/** One route of a slot, its default or one of its rules: what decides where its traffic goes, and how far that has come. */
export type Route = Pick<SlotView, "exit" | "status" | "downReason" | "server" | "appliedServer" | "leavingBy" | "pending"> & { readonly runtime: Pick<SlotView["runtime"], "phase"> }

/** One of a slot's rules as a route. The slot itself is its default's. */
export const ruleRoute = (slot: Pick<SlotView, "runtime">, rule: SlotRuleView): Route => ({ ...rule, runtime: slot.runtime })

/** Every route of a slot, its default first. */
export const routesOf = (slot: SlotView, routes?: readonly Pick<RouteView, "id" | "default">[]): Route[] => [defaultRoute(slot, routes), ...slot.rules.map((rule) => ruleRoute(slot, rule))]

/** A stored rule as a route's PUT sends it again: its entries as stored, which the daemon reads as typed. */
export const toRuleInput = ({ id, inline, refs, exit }: Pick<RouteRuleView, "inline" | "refs" | "exit"> & { id?: RouteRuleView["id"] | null }): RouteRuleInput => ({ ...(id && { id }), inline: [...inline], refs: [...refs], exit })

/** What a failed route says: its reason's words, and Offline while the daemon names none. */
export const failedReason = (route: Pick<Route, "downReason">): string => (route.downReason ? DOWN_WORDS[route.downReason] : DOWN_WORDS.confirmedDead)

/** A slot's default route's status, as its dot begins. */
export const dotWords = (slot: Pick<SlotView, "status">): string => STATUS_WORDS[slot.status]

/** Before UniFi's first read the daemon may still be serving a saved client. */
export const mayBeServing = ({ unifi }: SlotView) => !unifi?.known || unifi.client === "present"

/** What a slot's dot is drawn from: faint, saying the client's state, while UniFi has no client of it present; the worst server its routes serve on, so the box
 * and the server's row never disagree, or amber where a rule is down while the rest carries; else a status's colour. */
type SlotDotFill = { kind: "noClient" } | { kind: "rated"; rating: Rating } | { kind: "status"; status: SlotView["status"] }

/** A slot's dot: its fill, its words, and whether it pulses. Every state of a slot's routes is one row below, the first that holds, so a
 * slot with rules is never drawn as its default alone. While it serves on a server not rated good, the server's reasons are in its
 * words. It pulses while any route moves or is checked, whatever its row, so a move never hides what still carries. */
export type SlotDotLook = { readonly fill: SlotDotFill; readonly words: string; readonly pulse: boolean }

/** A slot's dot's words while UniFi has no client of it present: the client's state, as its tile says it, never what it served. */
const NO_CLIENT_WORDS: Record<Exclude<SlotUnifi["client"], "present">, string> = {
  get disabled() { return t("slot.noClient.disabled") },
  get deleted() { return t("slot.noClient.deleted") },
  get none() { return t("slot.noClient.none") },
}

/** A dot that says a trouble of the slot's own, over whatever its routes say. */
export const toneDot = (tone: Tone, words: string): SlotDotLook => ({ fill: tone === "bad" ? { kind: "status", status: "failed" } : { kind: "rated", rating: "unstable" }, words, pulse: false })

export function slotDot(slot: SlotView, servers: ReadonlyMap<LineageId, ServerView>, connecting = false): SlotDotLook {
  if (applyingIngress(slot)) return { fill: { kind: "status", status: "checking" }, words: t("listener.applying"), pulse: true }
  if (slotUnsupported(slot)) return toneDot("bad", t("connections.notSupported"))
  const unrun = planFault(slot)
  if (unrun !== null) return toneDot("bad", planFaultWords(unrun))
  if (slot.unifi?.known && slot.unifi.client !== "present") return { fill: { kind: "noClient" }, words: NO_CLIENT_WORDS[slot.unifi.client], pulse: false }
  if (isSmartDns(slot)) {
    const { tone, words } = smartDnsState(slot)
    /* A failed Exit is red, which its amber would hide. */
    if (tone === "bad" || (tone === "warn" && slot.status !== "failed")) return toneDot(tone, words)
  }
  const routes = routesOf(slot)
  const rules = routes.slice(1)
  const having = (list: readonly Route[], ...statuses: Route["status"][]) => list.filter((r) => statuses.includes(r.status)).length
  const serving = having(routes, "serving") > 0
  const active = having(routes, "serving", "direct", "block") > 0
  const checking = having(routes, "checking") > 0
  const failedRules = having(rules, "failed")
  const pulse = checking || routes.some((r) => r.pending)

  const drawn = routes.flatMap((r) => { const id = r.status === "serving" ? drawnServer(r) : null; const server = id && servers.get(id); return server ? [rate(server)] : [] })
  const worst = drawn.reduce<{ rating: ServerRating; why: string[] } | null>((a, b) => (a === null || WORSE[b.rating] > WORSE[a.rating] ? b : a), null)
  const status = (is: SlotView["status"]): SlotDotFill => ({ kind: "status", status: is })
  const onServer: SlotDotFill = worst ? { kind: "rated", rating: worst.rating } : status("serving")
  const reasons = worst === null || worst.rating === "good" ? [] : [RATING_WORDS[worst.rating], ...worst.why]
  const said = (fill: SlotDotFill, ...words: string[]) => ({ fill, words: words.join(" · "), pulse })

  if (slot.status === "failed") {
    if (active) return said(status("failed"), t("slot.everythingElseOffline"), t("slot.rulesActive", { rules: tp("count.rule", having(rules, "serving", "direct", "block")) }))
    return checking ? said(status("failed"), t("slot.everythingElseOffline"), t("slot.checkingRules")) : said(status("failed"), dotWords(slot))
  }
  if (failedRules > 0) return said({ kind: "rated", rating: worst?.rating === "bad" ? "bad" : "unstable" }, dotWords(slot), t("slot.rulesOffline", { rules: tp("count.rule", failedRules) }))
  if (!serving && checking) return slot.status === "checking" ? said(status("checking"), t("slot.status.checking")) : said(status("checking"), dotWords(slot), t("slot.checkingRules"))
  if (unestablished(slot)) {
    return connecting || pulse
      ? { fill: status("checking"), words: t("slot.connecting"), pulse: true }
      : { fill: { kind: "rated", rating: "unstable" }, words: t("slot.notConnected"), pulse: false }
  }
  if (slot.status === "checking") return said(onServer, t("slot.checkingDefault"), t("slot.rulesActive", { rules: tp("count.rule", having(rules, "serving")) }), ...reasons)
  if (serving) return said(onServer, slot.status === "serving" ? t("slot.status.serving") : t("slot.servingRules", { rules: tp("count.rule", having(rules, "serving")) }), ...reasons, ...(checking ? [t("slot.checkingRules")] : []))
  return said(status(slot.status), dotWords(slot))
}

/** Whether a slot is down: offline while the core can't run it, or its default failed and no route carries anything, Direct and Block
 * included, so a slot sent to Direct or Block on purpose is never one; degraded while some route failed and another still carries or is
 * checked. An unsupported slot runs no route at all, which is its own state. */
export function outageOf(slot: SlotView): "offline" | "degraded" | null {
  if (slotUnsupported(slot) || applyingIngress(slot)) return null
  if (planFault(slot) !== null) return "offline"
  const routes = routesOf(slot)
  if (!routes.some((r) => r.status === "failed")) return null
  const carries = routes.some((r) => r.status === "serving" || r.status === "direct" || r.status === "block")
  return slot.status === "failed" && !carries ? "offline" : "degraded"
}

/** The board's slots that are down, the Gateway services exit's never, since it fails open, and the ones the host can't run, the exit
 * among them, each in the board's order, and what the sidebar's Dashboard entry and the Menu button say of them: how many are offline,
 * or else not supported, red, or else how many are degraded, amber, or nothing. */
export function boardOutages(slots: readonly SlotView[]): { offline: SlotView[]; unsupported: SlotView[]; degraded: SlotView[]; trouble: { tone: "bad" | "warn"; words: string } | null } {
  const unsupported = onBoard(slots.filter(slotUnsupported))
  const board = onBoard(ordinarySlots(slots).filter((s) => !slotUnsupported(s)))
  /* A listener that takes no connections carries nothing, whatever its routes say, and neither does Network routing that doesn't intercept. */
  const shut = (s: SlotView) => listenerFault(s) !== null || (isSmartDns(s) && smartDnsState(s).tone === "bad")
  const offline = board.filter((s) => outageOf(s) === "offline" || shut(s))
  /* One that fails on some of its networks still carries on the rest. */
  const partly = (s: SlotView) => listenerPartialFault(s).length > 0 || (isSmartDns(s) && smartDnsFailedBridges(s).length > 0)
  const degraded = board.filter((s) => !offline.includes(s) && (outageOf(s) === "degraded" || partly(s)))
  const trouble = offline.length > 0 ? { tone: "bad" as const, words: t("slot.countOffline", { n: offline.length }) }
    : unsupported.length > 0 ? { tone: "bad" as const, words: t("slot.countUnsupported", { n: unsupported.length }) }
    : degraded.length > 0 ? { tone: "warn" as const, words: t("slot.countDegraded", { n: degraded.length }) } : null
  return { offline, unsupported, degraded, trouble }
}

/** One route's line, the first of these that holds: an Exit pick out; the daemon switching; checking
 * servers; a failed route whose Exit has no servers; a failed route whose Exit has servers and none of them up; the route's own failure; then the server it is on, Pending while the server
 * list is read, the failed mark once that read failed, and the dash where nothing names one. A write out comes before every
 * settled state, so its Pending is never hidden. */
export type RouteLine =
  | { kind: "picking" }
  | { kind: "switching"; switching: Switching }
  | { kind: "checking" }
  | { kind: "ownerEmpty"; exit: OwnerExit }
  | { kind: "ownerOffline"; exit: OwnerExit }
  | { kind: "failed"; reason: string }
  | { kind: "readingServer" }
  | { kind: "serverUnread"; server: LineageId }
  | { kind: "unplaced" }
  | { kind: "on"; server: ServerView; lastKnown: boolean }

/** What a slot's line says of its VPN Client: disabled or deleted in UniFi, with its fix; what else UniFi couldn't do for it; or none
 * yet, being made while UniFi can make one. */
type ClientLine =
  | { kind: "clientDisabled" }
  | { kind: "clientDeleted" }
  | { kind: "clientTrouble"; trouble: ClientTrouble }
  | { kind: "creatingClient" }
  | { kind: "noClient" }

/** A slot's tile's last line: its default route's, but, after a pick out, that the host or the core can't run it or its VPN Client's,
 * and a tunnel that carries a route with no handshake, connecting and then not connected, in place of where its default settled. */
type SlotLine = RouteLine | ClientLine | { kind: "unsupported" } | { kind: "planFault"; fault: PlanFault } | { kind: "connecting"; server: ServerView | null } | { kind: "notConnected" }

/** What a route's line reads beside the route: whether an Exit pick of it is out, the view's groups and sources, the servers by id and their list's read (`failed` once a read of it failed, the
 * last over what it shows included), and how many servers the source, group or All servers its Exit is resolves to, null when its
 * Exit is no owner the view has. A slot's line reads UniFi's
 * own trouble too, and whether a tunnel with no handshake yet is new enough to still be connecting. */
export type RouteFacts = {
  picking: boolean
  groups: Pick<GroupView, "id" | "name" | "resolved">[]
  sources: Pick<SourceView, "id" | "name">[]
  servers: Map<ServerView["id"], ServerView>
  list: "waiting" | "failed" | "read"
  ownerServers: number | null
}
export type LineFacts = RouteFacts & { unifiTrouble: UnifiTrouble | null; connecting?: boolean }

/** A confirmed client state can replace the route line. An unread client keeps its exit in view. */
export function clientLine({ unifi }: Pick<SlotView, "unifi">, unifiTrouble: UnifiTrouble | null): ClientLine | null {
  if (!unifi) return null
  const { client, known, trouble } = unifi
  if (!known && client === "none") return null
  if (client === "disabled") return { kind: "clientDisabled" }
  if (client === "deleted") return { kind: "clientDeleted" }
  if (trouble) return { kind: "clientTrouble", trouble }
  if (client === "none") return unifiTrouble ? { kind: "noClient" } : { kind: "creatingClient" }
  return null
}

/** The Policy Table routes to a slot's VPN Client whose traffic UniFi sends out the WAN while the client is down, since their Kill
 * Switch is off. A route that has none, as a static one, is never one of them. */
export const unguardedRoutes = ({ unifi }: Pick<SlotView, "unifi">) => unifi?.routes.filter((r) => r.enabled && r.killSwitch === false) ?? []

/** Whether a slot that carries a route through a server has no handshake on its tunnel. A slot on Direct or Block alone says nothing of
 * its own. */
export const unestablished = (slot: SlotView): boolean => !isUnrun(slot) && slot.unifi?.known === true && !slot.runtime.networkEstablished && routesOf(slot).some((r) => r.status === "serving")

export function slotLine(slot: SlotView, f: LineFacts): SlotLine {
  const line = routeLine(slot, f)
  if (line.kind === "picking") return line
  if (slotUnsupported(slot)) return { kind: "unsupported" }
  const fault = planFault(slot)
  if (fault !== null) return { kind: "planFault", fault }
  const client = clientLine(slot, f.unifiTrouble)
  if (client) return client
  switch (line.kind) {
    case "switching": case "checking": case "ownerEmpty": case "ownerOffline": case "failed": return line
    case "readingServer": case "serverUnread": case "unplaced": case "on":
      return unestablished(slot)
        ? (f.connecting ? { kind: "connecting", server: line.kind === "on" ? line.server : null } : { kind: "notConnected" })
        : line
  }
}

/** The reasons a pool with servers is down because every one of them is: Offline, with how many are online. */
const POOL_DOWN: ReadonlySet<DownReason | null> = new Set([null, "confirmedDead", "noUsableServer"])

export function routeLine(route: Route, f: RouteFacts): RouteLine {
  if (f.picking) return { kind: "picking" }
  const switching = switchingTo(route, f.groups, f.sources, f.servers)
  if (switching) return { kind: "switching", switching }
  if (route.status === "checking") return { kind: "checking" }
  if (route.status === "failed") {
    const { exit } = route
    if (isOwner(exit)) {
      /* The daemon says noUsableServer of an empty pool and of a full one whose servers all failed: the pool's members tell them apart. */
      if (f.ownerServers === 0) return { kind: "ownerEmpty", exit }
      if (f.ownerServers !== null && POOL_DOWN.has(route.downReason)) return { kind: "ownerOffline", exit }
    }
    return { kind: "failed", reason: failedReason(route) }
  }
  const drawn = drawnServer(route)
  if (!drawn) return { kind: "unplaced" }
  if (f.list === "waiting") return { kind: "readingServer" }
  const server = f.servers.get(drawn)
  if (server) return { kind: "on", server, lastKnown: lastKnown(route) }
  return f.list === "failed" ? { kind: "serverUnread", server: drawn } : { kind: "unplaced" }
}

/** The servers the Exit menu lists: every one its source still lists or misses, none it dropped for good. */
export function exitServers(servers: Iterable<ServerView>): ServerView[] {
  return [...servers].filter((s) => s.presence !== "tombstone")
}

/** The effective leaf Exit of a slot's default route: the route's default when on a route, else the slot's own Exit. */
export function slotDefaultExit(slot: Pick<SlotView, "exit">, routes?: readonly Pick<RouteView, "id" | "default">[]): Exit {
  const { exit } = slot
  return exit.kind === "route" ? routes?.find((s) => s.id === exit.route)?.default ?? exit : exit
}

/** A slot's default route with its resolved leaf Exit. */
export const defaultRoute = (slot: SlotView, routes?: readonly Pick<RouteView, "id" | "default">[]): Route =>
  (slot.exit.kind === "route" ? { ...slot, exit: slotDefaultExit(slot, routes) } : slot)

/** An Exit in words: the group's, source's or route's name, or the server's label. */
export function exitWords(exit: Exit, groups: Pick<GroupView, "id" | "name">[], sources: Pick<SourceView, "id" | "name">[], servers: Map<ServerView["id"], ServerView>, routes?: readonly Pick<RouteView, "id" | "name">[]): string {
  switch (exit.kind) {
    case "direct": return t("common.direct")
    case "block": return t("common.block")
    case "all": return t("common.allServers")
    case "group": return groups.find((g) => g.id === exit.group)?.name ?? t("slot.removedGroup")
    case "source": return sources.find((x) => x.id === exit.source)?.name ?? t("slot.removedSource")
    case "route": return routes?.find((s) => s.id === exit.route)?.name ?? t("slot.removedRoute")
    case "server": return servers.get(exit.server)?.label ?? t("slot.unknownServer")
  }
}

/** Whether `exit` lets a route use the server `id`. A source's server the page hasn't read can't be told apart, so it counts, and every
 * server is All servers'. */
function allows(exit: Exit, id: ServerView["id"], groups: Pick<GroupView, "id" | "resolved">[], servers: Map<ServerView["id"], ServerView>): boolean {
  switch (exit.kind) {
    case "server": return exit.server === id
    case "group": return groups.find((g) => g.id === exit.group)?.resolved.includes(id) ?? false
    case "source": return (servers.get(id)?.source ?? exit.source) === exit.source
    case "all": return true
    case "direct": case "block": case "route": return false
  }
}

/** A move the daemon's view shows: the server it chose, once it chose one the Exit allows, and the sentence that says it. */
export type Switching = { server: ServerView | null; words: string }

/** What the daemon's view says a route is switching to, or null when nothing is moving. The route is moving while its
 * readback is pending, or while the server its box draws isn't the server its Exit has the daemon on. It names that
 * server once the daemon chose one the Exit allows, the Exit until then, and says "Switching" alone while the server that
 * names is one the page hasn't read. A checking or failed route says its own state. */
export function switchingTo(slot: Route, groups: Pick<GroupView, "id" | "name" | "resolved">[], sources: Pick<SourceView, "id" | "name">[], servers: Map<ServerView["id"], ServerView>): Switching | null {
  if (slot.status === "checking" || slot.status === "failed") return null
  const chosen = slot.server !== null && allows(slot.exit, slot.server, groups, servers) ? slot.server : null
  if (!slot.pending && drawnServer(slot) === chosen) return null
  const server = chosen === null ? null : servers.get(chosen) ?? null
  const unread = slot.exit.kind === "server" && !servers.has(slot.exit.server)
  const to = server?.label ?? (unread ? null : exitWords(slot.exit, groups, sources, servers))
  return { server, words: to === null ? t("slot.switching") : t("slot.switchingTo", { to }) }
}

/** The names of the board's slots and UniFi's other VPN Clients, whatever the case of their letters. The Gateway services exit's is
 * its title, never one of theirs. */
const namesTaken = (slots: readonly Pick<SlotView, "name" | "ingress">[], clients: Pick<VpnClients, "foreign">) =>
  new Set([...slots.filter((slot) => slot.ingress.kind !== "gateway"), ...clients.foreign].map((client) => client.name.trim().toLowerCase()))

/** A new slot's name: its kind's word and the lowest number no slot or VPN Client on the board has, "Proxy 2". A VPN Client's reaches
 * UniFi, so it is "Client N" in any language. */
export function nextSlotName(slots: readonly Pick<SlotView, "name" | "ingress">[], clients: Pick<VpnClients, "foreign">, kind: Exclude<ConnectionKind, "gateway">): string {
  const base = kind === "vpnClient" ? "Client" : t(`connections.${kind}`)
  const taken = namesTaken(slots, clients)
  for (let n = 1; ; n++) if (!taken.has(`${base.toLowerCase()} ${n}`)) return `${base} ${n}`
}

/** Whether a slot or VPN Client on the board has `name`, other than the slot `except`, which keeps its own. */
export const isNameTaken = (name: string, view: { slots: readonly Pick<SlotView, "id" | "name" | "ingress">[]; vpnClients: Pick<VpnClients, "foreign"> }, except?: SlotView["id"]): boolean =>
  namesTaken(view.slots.filter((slot) => slot.id !== except), view.vpnClients).has(name.trim().toLowerCase())

/** The servers the owner names directly: a slot's Exit or the one its timed switch returns to, a route's Everything else or a rule's
 * Exit, and the ticks of every group whose box is set, since a group whose box is off holds none of its ticks. A missing server none
 * of them names is gone from the page. */
export function referencedServers({ slots, routes, groups }: { slots: readonly SlotView[]; routes: readonly RouteView[]; groups: readonly GroupView[] }): Set<LineageId> {
  const named = (exit: Exit | undefined) => (exit?.kind === "server" ? [exit.server] : [])
  return new Set([
    ...slots.flatMap((s) => [...named(s.exit), ...named(s.revert?.exit)]),
    ...routes.flatMap((r) => [...named(r.default), ...r.rules.flatMap((rule) => named(rule.exit))]),
    ...groups.flatMap((g) => (g.members.box === null ? [] : g.ticked)),
  ])
}

export const sameExit = (a: Exit, b: Exit): boolean => JSON.stringify(a) === JSON.stringify(b)

/** An Exit that is a group, a source or All servers: a pool of servers its routes fail over between. */
export type OwnerExit = Extract<Exit, { kind: "group" | "source" | "all" }>

const isOwner = (exit: Exit): exit is OwnerExit => exit.kind === "group" || exit.kind === "source" || exit.kind === "all"

/** An owner as a route's line reads it: its name and the servers it resolves to. */
type Owner = { exit: OwnerExit; view: Pick<GroupView | SourceView | BuiltInExitView, "name" | "resolved"> }

/** How many of an owner's servers are online, rated good, of how many it resolves to. */
export function poolOnline(owner: Pick<Owner["view"], "resolved">, servers: ReadonlyMap<LineageId, ServerView>): { online: number; of: number } {
  return { online: owner.resolved.filter((id) => { const s = servers.get(id); return s !== undefined && rate(s).rating === "good" }).length, of: owner.resolved.length }
}

/** The owner a route's Exit names, or null for a server, route, Direct, Block, or an owner gone from the view. */
export function ownerOf(exit: Exit, { groups, sources, builtIns }: { groups: readonly GroupView[]; sources: readonly SourceView[]; builtIns: readonly BuiltInExitView[] }): Owner | null {
  switch (exit.kind) {
    case "group": { const view = groups.find((g) => g.id === exit.group); return view ? { exit, view } : null }
    case "source": { const view = sources.find((x) => x.id === exit.source); return view ? { exit, view } : null }
    case "all": { const view = builtIns.find((b) => b.id === "all"); return view ? { exit, view } : null }
    case "server": case "route": case "direct": case "block": return null
  }
}

/** Could removing these servers empty any pool on the gateway's current or return path? Include
 * every branch of a route, even when the currently applied server is on a different branch. */
export function losesGatewayServer(view: View | undefined, servers: ReadonlyMap<LineageId, ServerView>, removes: (s: ServerView) => boolean): boolean {
  const gateway = view && gatewayOf(view)
  if (!view || !gateway) return false
  const loses = (exit: Exit): boolean => {
    if (exit.kind === "route") {
      const route = view.routes.find((r) => r.id === exit.route)
      return !!route && (loses(route.default) || route.rules.some((r) => loses(r.exit)))
    }
    const ids = exit.kind === "server" ? [exit.server] : ownerOf(exit, view)?.view.resolved ?? []
    let affected = false
    for (const id of ids) {
      const server = servers.get(id)
      if (!server?.supported || server.presence !== "present") continue
      if (!removes(server)) return false
      affected = true
    }
    return affected
  }
  return loses(gateway.exit) || (gateway.revert !== null && loses(gateway.revert.exit))
}

/** A rule by its place, "rule 2", as its route numbers it from 1; null for one its route no longer holds. */
export const ruleNumber = (rules: readonly { readonly id: RuleId }[], rule: RuleId): number | null => {
  const at = rules.findIndex((r) => r.id === rule)
  return at < 0 ? null : at + 1
}
export const ruleWords = (rules: readonly { readonly id: RuleId }[], rule: RuleId): string => {
  const n = ruleNumber(rules, rule)
  return n === null ? t("slot.removedRule") : t("slot.ruleN", { n })
}

/** Every match in a rule, in order: its refs' labels then its inline entries. */
export function ruleItems(rule: Pick<RouteRuleView, "inline" | "refs">, lists: readonly MatchSourceView[]): string[] {
  return [...rule.refs.map((r) => refLabel(r, lists)), ...rule.inline.map(entryText)]
}

/** A rule in a few words: its first ref or entry, and how many more it holds, "geosite.dat:youtube +4". */
export function ruleSummary(rule: Pick<RouteRuleView, "inline" | "refs">, lists: readonly MatchSourceView[]): string {
  const items = ruleItems(rule, lists)
  return items.length > 1 ? `${items[0]} +${items.length - 1}` : (items[0] ?? t("slot.nothingYet"))
}

/** Whether a route's line draws its server from the daemon's word alone: the runtime's last pass could vouch for no server, and
 * no move is pending, so the route is where its last landing showed it. */
export const lastKnown = (slot: Route): boolean => slot.appliedServer === null && slot.runtime.phase === "unknown" && !slot.pending

/** The server a route's line draws it on: the one the runtime reports, or its last known one. */
export const drawnServer = (slot: Route): LineageId | null => slot.appliedServer ?? (lastKnown(slot) ? slot.server : null)

/** What stands beside a route rule's Exit, read-only, at its row's end: nothing, for Direct, Block, an idle route or a changed
 * rule; an owner with no servers, whose page fixes it; a pool with servers and none up; the live pool, the server it is on; or the
 * live single server. */
export type ExitSegment =
  | { kind: "none" }
  | { kind: "noServers"; exit: OwnerExit }
  | { kind: "offline" }
  | { kind: "pool"; line: Extract<RouteLine, { kind: "on" | "switching" | "failed" }> }
  | { kind: "poolChecking" }
  | { kind: "server"; line: Extract<RouteLine, { kind: "on" | "failed" }> }

/** The segment for a rule's Exit, from whether that Exit is an owner with no servers and its route's live line, null while no slot
 * carries the route as the page shows it. */
export function exitSegment(exit: Exit | null, { empty, line }: { empty: boolean; line: RouteLine | null }): ExitSegment {
  if (exit === null) return { kind: "none" }
  if (isOwner(exit) && (empty || line?.kind === "ownerEmpty")) return { kind: "noServers", exit }
  if (line === null) return { kind: "none" }
  if (isOwner(exit) && line.kind === "ownerOffline") return { kind: "offline" }
  if (isOwner(exit)) {
    switch (line.kind) {
      case "on": case "switching": case "failed": return { kind: "pool", line }
      case "picking": case "checking": case "readingServer": return { kind: "poolChecking" }
      default: return { kind: "none" }
    }
  }
  if (exit.kind === "server" && (line.kind === "on" || line.kind === "failed")) return { kind: "server", line }
  return { kind: "none" }
}

/** What a routed tile says at its line's end, beside the way to its page: how many rules are offline; Switching or Checking
 * while any route moves or is checked; or, healthy, how many rules it has. The default's state is the line's start. */
type RouteNote = { kind: "offline"; count: number; total: number } | { kind: "switching" } | { kind: "checking" } | { kind: "rules"; count: number }

export function routeNote(routes: readonly Route[]): RouteNote {
  const rules = routes.slice(1)
  const offline = rules.filter((r) => r.status === "failed").length
  if (offline > 0) return { kind: "offline", count: offline, total: rules.length }
  if (routes.some((r) => r.pending)) return { kind: "switching" }
  if (routes.some((r) => r.status === "checking")) return { kind: "checking" }
  return { kind: "rules", count: rules.length }
}

export const routeNoteWords = (note: RouteNote): string => {
  switch (note.kind) {
    case "offline": return note.count === note.total
      ? t("slot.rulesOffline", { rules: tp("count.rule", note.count) })
      : tp("count.someRulesOffline", note.total, { down: note.count })
    case "switching": return t("common.switchingEllipsis")
    case "checking": return t("common.checkingEllipsis")
    case "rules": return tp("count.rule", note.count)
  }
}

/** A pool as its mark draws it: a group, a source by where its servers come from, or All servers. */
export type PoolKind = "group" | "remote" | "manual" | "all"

/** The pool an Exit reaches its servers through, null for a server, Direct, Block, a route, or a source no longer listed. */
export function poolKind(exit: Exit, sources: readonly Pick<SourceView, "id" | "origin">[]): PoolKind | null {
  switch (exit.kind) {
    case "group": return "group"
    case "all": return "all"
    case "source": return sources.find((s) => s.id === exit.source)?.origin.kind ?? null
    default: return null
  }
}

/** What a route straight on one server says its Exit is in the Servers table: never Direct, which is the Exit to the WAN. */
export const singleServer = () => t("common.singleServer")

/** One route a server carries: its client, as a Used by names it; how it reaches the server, the route it is on with its rule's place,
 * or else the pool it goes through where that says more than the server; and `via`, the pool a route's rule goes through (clickable
 * via `UseLink`), null when straight on one server. */
export type Carry = {
  readonly client: Extract<Use, { kind: "client" | "gateway" }>
  readonly how: Extract<Use, { kind: "route" | "pool" }> | null
  readonly via: Extract<Use, { kind: "pool" }> | null
}

/** A carry's Exit in words: a route straight on the server says `singleServer()`. */
export const carryExit = ({ via }: Pick<Carry, "via">): string => via?.name ?? singleServer()

/** A carry by name: its client's, then how it reaches the server, "Apple TV · Home #2". */
export const carryName = ({ client, how }: Pick<Carry, "client" | "how">): string => (how ? `${client.name} · ${usageWords(how)}` : client.name)

/** One entry in an exit-grouped server `Used by` list (U1): a directly pinned client, a directly pinned route rule (with its
 * active clients), or an active pool/source (with the deduplicated routes or clients currently riding it). */
export type CarryGroup = {
  readonly key: string
  readonly parent: Use
  readonly through: readonly Use[]
}

const keyOfUse = (u: Use): string => {
  switch (u.kind) {
    case "client": return `client:${u.id}`
    case "gateway": return "gateway"
    case "route": return `route:${u.id}:${u.rule?.id ?? ""}`
    case "pool": return `pool:${JSON.stringify(u.exit)}`
  }
}

/** Groups a server's live carries by legit parent — clients (slots), routes, and groups (never sources or All servers):
 * clients first, then routes (with their active clients), then groups (with their deduplicated active routes or clients). */
export function groupCarries(carries: readonly Carry[]): CarryGroup[] {
  const clients = new Map<string, CarryGroup>()
  const routes = new Map<string, { parent: Use; through: Map<string, Use> }>()
  const groups = new Map<string, { parent: Use; through: Map<string, Use> }>()
  for (const c of carries) {
    if (c.via?.exit.kind === "group") {
      const key = keyOfUse(c.via)
      let entry = groups.get(key)
      if (!entry) {
        entry = { parent: c.via, through: new Map() }
        groups.set(key, entry)
      }
      const rider: Use = c.how?.kind === "route" ? c.how : c.client
      entry.through.set(keyOfUse(rider), rider)
    } else if (c.how?.kind === "route") {
      const key = keyOfUse(c.how)
      let entry = routes.get(key)
      if (!entry) {
        entry = { parent: c.how, through: new Map() }
        routes.set(key, entry)
      }
      entry.through.set(keyOfUse(c.client), c.client)
    } else {
      const key = keyOfUse(c.client)
      if (!clients.has(key)) clients.set(key, { key, parent: c.client, through: [] })
    }
  }
  return [
    ...clients.values(),
    ...[...routes.entries()].map(([key, { parent, through }]) => ({ key, parent, through: [...through.values()] })),
    ...[...groups.entries()].map(([key, { parent, through }]) => ({ key, parent, through: [...through.values()] })),
  ]
}

/** One carry group in plain words: "Acme (EU, Lab)" or "NL only". */
export const carryGroupWords = ({ parent, through }: Pick<CarryGroup, "parent" | "through">): string =>
  (through.length === 0 ? usageWords(parent) : `${usageWords(parent)} (${through.map(usageWords).join(", ")})`)

/** What a route's trouble is read from: the view's pools and clients, and its rulesets where they are known. */
export type RouteReading = Parameters<typeof ownerOf>[1] & { slots: readonly SlotView[]; lists?: readonly MatchSourceView[] }

/** Troubles of a route, in the sidebar, its heading and every mark of it: an offline exit on a slot using it, an exit whose pool has
 * no servers, or a rule whose ruleset slice is frozen or gone. */
export function routeTroubles(sr: RouteView, view: RouteReading): Trouble[] {
  const using = ordinarySlots(view.slots).filter((s) => s.exit.kind === "route" && s.exit.route === sr.id)
  if (using.some((s) => s.status === "failed" || s.rules.some((r) => r.status === "failed"))) {
    return [{ kind: "servers", tone: "bad", words: t("slot.exitOffline") }]
  }
  const exits: Exit[] = [sr.default, ...sr.rules.map((r) => r.exit)]
  if (exits.some((e) => ownerOf(e, view)?.view.resolved.length === 0)) return [{ kind: "empty", tone: "bad", words: t("common.noServers") }]
  const { lists } = view
  if (lists) {
    const refs = sr.rules.flatMap((r) => r.refs.flatMap((ref) => { const tr = refTrouble(ref, lists); return tr ? [tr] : [] }))
    if (refs.length > 0) {
      const tone: Tone = refs.some((tr) => tr.tone === "bad") ? "bad" : "warn"
      const words = refs.length === 1 ? (refs[0] as (typeof refs)[number]).words : tp("count.rulesetsNeedAttention", refs.length)
      return [{ kind: "lists", tone, words }]
    }
  }
  return []
}

/** A route's worst trouble's tone, which its mark takes wherever it is named; null for a route at ease. */
export const routeTone = (route: RouteView, view: RouteReading): Tone | null => worstTrouble(routeTroubles(route, view))?.tone ?? null

/** One specific rule's trouble tone on `route`: red when a slot using that rule is failed or its exit pool is empty, or its own
 * ruleset slice's worst trouble tone; null when that rule itself is healthy (so healthy rules don't inherit another rule's outage). */
export function routeRuleTone(sr: RouteView, ruleId: RuleId, view: RouteReading): Tone | null {
  const using = ordinarySlots(view.slots).filter((s) => s.exit.kind === "route" && s.exit.route === sr.id)
  if (using.some((s) => s.rules.some((r) => r.id === ruleId && r.status === "failed"))) return "bad"
  const rule = sr.rules.find((r) => r.id === ruleId)
  if (!rule) return null
  if (ownerOf(rule.exit, view)?.view.resolved.length === 0) return "bad"
  const { lists } = view
  if (lists) {
    const refs = rule.refs.flatMap((ref) => { const t = refTrouble(ref, lists); return t ? [t] : [] })
    if (refs.length > 0) return refs.some((t) => t.tone === "bad") ? "bad" : "warn"
  }
  return null
}

/** A route's rule a reference names, by its place from 1, null for one its route no longer holds. */
type UsedRule = { readonly id: RuleId; readonly n: number | null }

/** A used rule in words: "#2", or "removed rule". */
export const ruleWordsOf = ({ n }: UsedRule): string => (n === null ? t("slot.removedRule") : `#${n}`)

/** One reference in a Used by run, as plain data, so a row that holds it draws again only when what it says moves: a client, by its
 * dot, opening its tile on the Dashboard, `reverts` where its timed switch returns to what the run is of; a route, by its trouble's
 * tone, at `to` or at its `rule` (its place, from 1), named with it, `wins` where a destination test's winning rule is its, false
 * where a rule before it wins; or a pool by its kind, opening its page. */
export type Use =
  | { readonly kind: "client"; readonly id: SlotId; readonly name: string; readonly dot: SlotDotLook; readonly reverts?: boolean }
  /** The Gateway services exit, by its dot, opening its tile on the Dashboard as a client's link does. */
  | { readonly kind: "gateway"; readonly name: string; readonly dot: SlotDotLook; readonly reverts?: boolean }
  | { readonly kind: "route"; readonly id: RouteView["id"]; readonly name: string; readonly tone: Tone | null; readonly rule?: UsedRule | null; readonly to?: string; readonly wins?: boolean }
  | { readonly kind: "pool"; readonly exit: Exit; readonly name: string; readonly pool: PoolKind | null }

export const clientUse = (slot: SlotView, servers: ReadonlyMap<LineageId, ServerView>, reverts = false): Extract<Use, { kind: "client" }> => ({ kind: "client", id: slot.id, name: slotName(slot), dot: slotDot(slot, servers), reverts })

export const gatewayUse = (gateway: GatewayOn, servers: ReadonlyMap<LineageId, ServerView>, reverts = false): Extract<Use, { kind: "gateway" }> =>
  ({ kind: "gateway", name: t("gateway.title"), dot: gatewayDot(gateway, servers), reverts })

/** Any slot of the view as a Used by names it: the Gateway services exit as itself, every other slot as a client. */
export const slotUse = (slot: SlotView, view: { readonly slots: readonly SlotView[]; readonly host: Pick<HostView, "available" | "osStatus"> }, servers: ReadonlyMap<LineageId, ServerView>, reverts = false): Extract<Use, { kind: "client" | "gateway" }> => {
  const gateway = isGateway(slot) ? gatewayOf(view) : null
  return gateway ? gatewayUse(gateway, servers, reverts) : clientUse(slot, servers, reverts)
}

export const routeUse = (route: RouteView, view: RouteReading, at: { rule?: UsedRule | null; to?: string; wins?: boolean } = {}): Extract<Use, { kind: "route" }> =>
  ({ kind: "route", id: route.id, name: route.name, tone: at.rule ? (at.rule.n === null ? null : routeRuleTone(route, at.rule.id, view)) : routeTone(route, view), ...at })

/** A pool as an Exit names it, opening its page. */
export const poolUse = (exit: Exit, view: Pick<View, "groups" | "sources" | "routes">): Extract<Use, { kind: "pool" }> =>
  ({ kind: "pool", exit, name: exitWords(exit, view.groups, view.sources, new Map(), view.routes), pool: poolKind(exit, view.sources) })

/** A reference's words, as a search and a screen reader read them: "Apple TV (reverts)", "Home #2", "EU". */
export function usageWords(use: Use): string {
  switch (use.kind) {
    case "client": case "gateway": return use.reverts ? t("slot.reverts", { name: use.name }) : use.name
    case "route": return use.rule ? (use.rule.n === null ? `${use.name} · ${ruleWordsOf(use.rule)}` : `${use.name} ${ruleWordsOf(use.rule)}`) : use.name
    case "pool": return use.name
  }
}

/** Who a pasted server's removal reaches, as a Used by names them: the clients, the Gateway services exit among them, and routes that
 * name it as their Exit, which keep the daemon from removing it, and otherwise the clients whose traffic it carries now through a
 * group or a source, which switch to another of its servers. */
export function removalReach(view: View | undefined, servers: ReadonlyMap<LineageId, ServerView>, id: LineageId): { pinned: Use[]; carried: Use[] } {
  if (!view) return { pinned: [], carried: [] }
  const names = (exit: Exit | undefined) => exit?.kind === "server" && exit.server === id
  /* The Gateway services exit last, as the daemon lists it. */
  const clients = [...ordinarySlots(view.slots), ...view.slots.filter(isGateway)].map((slot) => ({ slot, use: (reverts?: boolean): Use => slotUse(slot, view, servers, reverts) }))
  const ruled = (s: SlotView) => s.rules.some((r) => names(r.exit))
  const pinning = clients.filter(({ slot: s }) => names(s.exit) || names(s.revert?.exit) || ruled(s))
  const pinned = [
    ...pinning.map(({ slot: s, use }) => use(!names(s.exit) && !ruled(s))),
    ...view.routes.filter((r) => names(r.default) || r.rules.some((rule) => names(rule.exit))).map((r) => routeUse(r, view)),
  ]
  const carried = clients.filter((c) => !pinning.includes(c) && (c.slot.appliedServer === id || c.slot.rules.some((r) => r.appliedServer === id))).map(({ use }) => use())
  return { pinned, carried }
}

/** A pool's or a route's clients: each on it, then each whose timed switch returns to it, the Gateway services exit last of each, as
 * the daemon's `usedBy` lists it. */
const clientUses = (view: Pick<View, "slots" | "host">, servers: ReadonlyMap<LineageId, ServerView>, on: (exit: Exit) => boolean): Use[] => {
  const gw = gatewayOf(view)
  const slots = ordinarySlots(view.slots)
  return [
    ...slots.filter((slot) => on(slot.exit)).map((slot) => clientUse(slot, servers)),
    ...(gw && on(gw.exit) ? [gatewayUse(gw, servers)] : []),
    ...slots.filter((slot) => slot.revert !== null && on(slot.revert.exit)).map((slot) => clientUse(slot, servers, true)),
    ...(gw?.revert && on(gw.revert.exit) ? [gatewayUse(gw, servers, true)] : []),
  ]
}

/** What takes a pool: its clients, then each route with a rule or Everything else on it. */
export const poolUses = (exit: Exit, view: View, servers: ReadonlyMap<LineageId, ServerView>): Use[] => [
  ...clientUses(view, servers, (e) => sameExit(e, exit)),
  ...view.routes.filter((route) => sameExit(route.default, exit) || route.rules.some((rule) => sameExit(rule.exit, exit))).map((route) => routeUse(route, view)),
]

/** What takes a route: its clients. */
export const routeUses = (route: Pick<RouteView, "id">, view: Pick<View, "slots" | "host">, servers: ReadonlyMap<LineageId, ServerView>): Use[] =>
  clientUses(view, servers, (e) => e.kind === "route" && e.route === route.id)
