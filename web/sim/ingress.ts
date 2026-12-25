// A slot's ingress as Go reads one: its fields, its shape by kind, and the LAN ports and bridges it may take.
import { ipv4Bits } from "../shared/ipv4.ts"
import { validForwardTarget } from "../shared/forward-target.ts"
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import { decode, isObject, type Decoded, type Shape } from "./decode.ts"
import { byteLength, maskedPrefix } from "./go.ts"
import { invalid, UNFORMED } from "./refusals.ts"
import type { GatewayScope, Ingress, LanIngress, ListenerIngress, OrRefusal, ProxyIngress, SmartDnsIngress, VpnClientIngress } from "./types.ts"

/** How traffic comes into a slot when nothing says otherwise: UniFi's VPN Client. */
export const VPN_CLIENT: VpnClientIngress = { kind: "vpnClient" }
export const NO_SCOPE: GatewayScope = { protect: false, drive: false, access: false, talk: false, connect: false }
export const SCOPE = { protect: "bool", drive: "bool", access: "bool", talk: "bool", connect: "bool" } as const

export const isListener = (ingress: Ingress): ingress is ListenerIngress => ingress.kind === "proxy" || ingress.kind === "forward"
export const isSmartDns = (ingress: Ingress): ingress is SmartDnsIngress => ingress.kind === "smartDns"

/** Every field an ingress as sent can hold, by its JSON type, as Go's ingressInput decodes it: one off this list, or of another type, is
 * no ingress at all, and a null is a field left out. */
const FIELDS = {
  kind: "string", scope: SCOPE, interfaces: ["string"], port: "int", allow: ["string"], whole: ["string"], username: "string", password: "string", udp: "bool",
  target: "string", targetPort: "int", network: "string",
} as const satisfies Record<string, Shape>
export type SentIngress = { [K in keyof typeof FIELDS]?: NonNullable<Decoded<(typeof FIELDS)[K]>> }

/** Go's decode of an ingress: its fields as sent, nulls dropped, or 400's UNFORMED. */
export function decodeIngress(value: unknown): OrRefusal<{ ingress: SentIngress }> {
  if (!isObject(value)) return { refusal: UNFORMED }
  const given: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value)) {
    if (!Object.hasOwn(FIELDS, key)) return { refusal: UNFORMED }
    if (field === null) continue
    const read = decode(FIELDS[key as keyof typeof FIELDS], field)
    /* A port is Go's uint16. */
    if (read === undefined || (typeof read === "number" && (read < 0 || read > 65535))) return { refusal: UNFORMED }
    given[key] = read
  }
  return { ingress: given }
}

/** An ingress to take, and its password as sent: null for none, undefined for one that keeps the password it had. */
export interface IngressChange<I = Ingress> { ingress: I; password: string | null | undefined }

/** As Go's ingressInput.change: the ingress as one kind's, a listener's normalized as Go stores it (its allow sorted, once each) with
 * the password sent apart, or the refusal. Each LAN ingress names its bridges, stored sorted, and its allow, [] for a listener's
 * subnets and for every client of Network routing, which names nothing else. A VPN Client's carries nothing and is never edited; a proxy
 * names its user, or "", and UDP; a forward neither; and none the Gateway services' scope. */
export function ingressChange(given: SentIngress, editing: boolean): OrRefusal<IngressChange<VpnClientIngress | LanIngress>> {
  const has = (...keys: (keyof SentIngress)[]) => keys.some((k) => given[k] !== undefined)
  const zero = (...keys: (keyof SentIngress)[]) => keys.every((k) => !has(k) || given[k] === "" || given[k] === 0)
  const { kind } = given
  if (has("scope") || (has("whole") && kind !== "smartDns")) return { refusal: UNFORMED }
  if (kind === "vpnClient") {
    return editing || has("interfaces", "allow", "username", "udp", "password") || !zero("port", "target", "targetPort", "network") ? { refusal: UNFORMED } : { ingress: VPN_CLIENT, password: null }
  }
  if (kind === "smartDns") {
    if (has("username", "password", "udp") || !zero("port", "target", "targetPort", "network")) return { refusal: UNFORMED }
  } else if (kind === "proxy") {
    if (!has("username") || !has("udp") || !zero("target", "targetPort", "network")) return { refusal: UNFORMED }
    const bytes = given.password === undefined ? null : byteLength(given.password)
    if (bytes !== null && (bytes === 0 || bytes > 255 || given.username === "")) return { refusal: invalid("malformed", "Use a username and a password of 1 to 255 bytes.") }
  } else if (kind === "forward") {
    if (has("username", "password", "udp")) return { refusal: UNFORMED }
  } else return { refusal: UNFORMED }
  if (given.allow === undefined || given.interfaces === undefined) return { refusal: UNFORMED }
  const interfaces = given.interfaces.toSorted()
  const repeated = (names: string[]) => names.some((name, i) => !/^br\d{1,13}$/.test(name) || name === names[i - 1])
  if (interfaces.length === 0 || interfaces.length > 64) return { refusal: invalid("malformed", "Choose 1 to 64 LAN bridges.") }
  if (repeated(interfaces)) return { refusal: invalid("malformed", "Choose distinct LAN bridges.") }
  if (given.allow.some((a) => a === "" || a.includes(","))) return { refusal: invalid("malformed", "Each allowed client must be an IPv4 address or network prefix.") }
  const allow = [...new Set(given.allow.map((a) => (ipv4Bits(a) !== null ? `${a}/32` : a)))].toSorted()
  if (kind === "smartDns") {
    const whole = (given.whole ?? []).toSorted()
    if (repeated(whole)) return { refusal: invalid("malformed", "Choose distinct LAN bridges.") }
    if (whole.some((name) => !interfaces.includes(name))) return { refusal: invalid("malformed", "Each whole network must be one of the connection's.") }
    return { ingress: { kind, interfaces, allow, ...(allow.length > 0 && whole.length > 0 && { whole }) }, password: null }
  }
  const common = { interfaces, port: given.port ?? 0, allow }
  if (kind === "proxy") return { ingress: { kind, ...common, username: given.username ?? "", udp: given.udp ?? false }, password: given.password }
  /* What a forward carries is `listenerInvalid`'s to check. */
  const network = (given.network ?? "") as "tcp"
  return { ingress: { kind, ...common, target: given.target ?? "", targetPort: given.targetPort ?? 0, network }, password: undefined }
}

/** As Go's Ingress.Validate of a LAN ingress with `password` its stored one or null: why it can't listen, or null. */
export function listenerInvalid(l: LanIngress, password: string | null): string | null {
  if (l.allow.length > 64) return "at most 64 allowed networks"
  if (!l.allow.every(maskedPrefix)) return "allowed clients must be IPv4 network prefixes"
  if (l.kind === "smartDns") return (l.interfaces.length - (l.whole?.length ?? 0)) * l.allow.length > 256 ? "at most 256 network and allowed-client combinations" : null
  if (l.port < 1024) return "choose a port from 1024 to 65535"
  if (l.kind === "proxy") {
    const control = [...l.username].some((c) => c.charCodeAt(0) < 0x20 || (c.charCodeAt(0) >= 0x7f && c.charCodeAt(0) < 0xa0))
    const odd = byteLength(l.username) > 255 || l.username.includes(":") || control || l.username.trim() !== l.username
    return (l.username === "") !== (password === null) || odd ? "use a proxy username and password together, without a colon in the username" : null
  }
  if (!["tcp", "udp", "tcp,udp"].includes(l.network)) return "choose TCP, UDP or both"
  return l.targetPort === 0 || !validForwardTarget(l.target) ? "a forward needs a hostname or IPv4 address and destination port" : null
}

export const overlap = (a: LanIngress, b: LanIngress) => a.interfaces.some((name) => b.interfaces.includes(name))
const isProxy = (l: ListenerIngress): l is ProxyIngress => l.kind === "proxy"
/** Go's AllocateListener: two listeners on one bridge and port clash unless both are forwards on apart networks. */
export const clashes = (a: ListenerIngress, b: ListenerIngress) => overlap(a, b) && a.port === b.port
  && (isProxy(a) || isProxy(b) || a.network === b.network || a.network === "tcp,udp" || b.network === "tcp,udp")
/** The ordinals a LAN slot takes, the first free: Go's FirstListenerOrdinal and the rest of its MaxListeners, the LAN listeners and
 * Network routing the gateway holds at most together, apart from UniFi's VPN Clients. */
export const ORDINALS = Array.from({ length: LIMITS.maxListeners }, (_, i) => 10 + i)
/** Go's SmartDNSRejectUDPPort, closed on every bridge, and reservedListenerPort: the ports the gateway's own services hold. */
export const REJECT_PORT = 53299
export const reservedPort = (l: ListenerIngress) => l.port === REJECT_PORT || (l.port >= 12341 && l.port <= 12349) || ((isProxy(l) || l.network !== "tcp") && l.port >= 51831 && l.port <= 51838)
/** Go's conflictsWithListener: Network routing at an ordinal holds a DNS and a relay port on its bridges. */
export const holdsPort = (dns: SmartDnsIngress, ordinal: number, l: ListenerIngress) => overlap(dns, l) && (l.port === 53100 + ordinal || l.port === 53200 + ordinal)
