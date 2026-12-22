// A stand-in for the gateway daemon's HTTP API, serving a live build of the page. It enforces the contract in ../../API.md:
// CSRF and an Idempotency-Key on every mutation, JSON on one that has a body, a key replayed with the same request
// answered with its first response and refused with any other, If-Match on replace, If-None-Match: * on create, a 412
// that names the revision stored, and an SSE change feed. With `unifi` set to a token it also plays UniFi's login in front:
// see `unifiLogin`.
import { ipv4Overlaps, ipv4Prefix } from "../../shared/ipv4.ts"
import { validForwardTarget } from "../../shared/forward-target.ts"
import { destinationName, hostname, inlineBytes, isIPv6, parseEntry } from "../../shared/route-entry.ts"
import { above, parseRelease } from "../../shared/version.ts"
import CLIENTS from "../wire/UniFiClientsView.json" with { type: "json" }
import LIMITS from "../wire/limits.json" with { type: "json" }
import ACME_FEED from "../../../internal/catalogue/testdata/acme-shape.json" with { type: "json" }
import { checkKey, KEY_REUSED, rememberAnswer } from "./idempotency.mjs"

/** The daemon's wall clock: the real one, or the instant `pinClock` holds it at. */
let wall = () => Date.now()
/** Holds the daemon's clock at `at` (ms since the epoch), seed and answers alike, so a preview draws the same data each run. */
export const pinClock = (at) => { wall = () => at }
const H = (hours) => new Date(wall() - hours * 3600e3).toISOString()
const now = () => new Date(wall()).toISOString()

const NOT_SET = { not: false, values: [] }
const holds = (condition, value) => condition.values.length === 0 || condition.values.includes(value) !== condition.not

export const server = (id, label, cc, ping, rest = {}) => ({
  id, source: "aurora", label, name: { remarks: label, tag: null }, home: id, number: null, country: { code: cc, source: "rule" }, presence: "present", supported: true, udp: "passed",
  seen: [{ config: label, configKey: id, tag: "", position: 1 }],
  protocol: "vless", transport: "tcp", missingSince: null,
  health: { verdict: "succeeded", checkedAt: H(0.1), pingAt: ping === null ? null : H(0.1), current: true, pingP50Ms: ping, pingP95Ms: ping === null ? null : Math.round(ping * 1.4), newConnectionP50Ms: ping === null ? null : ping * 3, newConnectionP95Ms: ping === null ? null : ping * 5, score: ping === null ? null : Math.round(ping * 1.04), factor: 1.04, incidents7d: 0, seenDays: 5.2, seenWorking7dMs: 7 * 86_400_000, lastOnlineAt: ping === null ? null : H(0.1), lastFailureAt: null, firstSeenAt: H(24 * 30) },
  ...rest,
})

/** Aurora over the default catalogue of three: by score Frankfurt, Amsterdam, Paris. */
export const source = (revision) => ({
  id: "aurora", revision, name: "Aurora", nameSet: true, firstChoice: "l-fra", order: ["l-fra", "l-ams", "l-par"], moves7d: 0,
  origin: {
    kind: "remote", host: "", userAgent: "Happ/3.0.0", refreshEverySeconds: 21600, paused: false, seenAnnouncement: "",
    provider: {
      title: "Aurora", announcement: "", supportUrl: "", profileUrl: "", suggestedRefreshSeconds: null,
      quota: { upload: null, download: null, limit: null, expires: null, refills: null, observedAt: null },
    },
    fetch: { checkedAt: H(1), updatedAt: H(1), failures: 0, failureCode: null }, dueAt: H(-2),
  },
  feed: null, stored: 3, missing: 0, resolved: ["l-ams", "l-fra", "l-par"], usedBy: [], removes: [], diagnostics: [], addedAt: H(24 * 30),
})

const UTF8 = new TextEncoder()
const byteLength = (text) => UTF8.encode(text).byteLength
const bytewise = (a, b) => {
  const x = UTF8.encode(a)
  const y = UTF8.encode(b)
  for (let i = 0, n = Math.min(x.length, y.length); i < n; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return x.length - y.length
}
const FLAG = /[\u{1F1E6}-\u{1F1FF}]/gu
/** Go's PlainLabel: no flags, runs of space as one, and a label of nothing but flags kept. */
const plain = (label) => label.replace(FLAG, " ").split(/\s+/).filter(Boolean).join(" ") || label
/** Go's oneFlag: the one distinct flag a text carries, else null. */
const oneFlag = (text) => {
  const codes = new Set([...text.matchAll(/([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/gu)].map((m) => String.fromCharCode(m[1].codePointAt(0) - 0x1f1e6 + 65, m[2].codePointAt(0) - 0x1f1e6 + 65)))
  return codes.size === 1 ? [...codes][0] : null
}
/** Go's isoCodes, roleCodes and asWords. */
const ISO_CODES = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH
  CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU
  GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF
  MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS
  RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG
  VI VN VU WF WS YE YT ZA ZM ZW UK`.split(/\s+/))
const ROLE_CODES = new Set(["AI", "TV", "IO", "FM", "WS", "CF", "SS", "TG"])
const AS_WORDS = new Set(["AM", "AS", "AT", "BE", "BY", "DO", "ID", "IN", "IS", "IT", "ME", "MY", "NO", "SO", "TO"])
/** Go's labelCode: an upper-case ISO code alone, with a number, or ahead of more of a name. */
const labelCode = (label) => {
  const text = (label ?? "").trim()
  const head = text.slice(0, 2)
  if (!/^[A-Z]{2}$/.test(head) || !ISO_CODES.has(head) || ROLE_CODES.has(head)) return null
  const code = head === "UK" ? "GB" : head
  const rest = text.slice(2)
  if (rest === "" || /^[-#_. \t]*\d+$/.test(rest)) return code
  const after = rest.replace(/^\s+/u, "")
  if (/^[-|·:/]/u.test(after)) return /^[-|·:/]\s*\S/u.test(after) ? code : null
  return after.length < rest.length && !AS_WORDS.has(head) ? code : null
}
const oneCode = (labels) => {
  const codes = new Set(labels.map(labelCode).filter(Boolean))
  return codes.size === 1 ? [...codes][0] : null
}
/** Pings that rank the six servers named after a config in neither feed nor name order. */
const ACME_PING = { DE: 40, NL: 25, SE: 55, BG: 30, US: 120, RO: 35 }

/** Go's mostFrequent: the most frequent name, a tie to the bytewise least. */
const mostFrequent = (names) => {
  const counts = new Map()
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1)
  return [...counts].toSorted(([a, x], [b, y]) => y - x || bytewise(a, b))[0]?.[0]
}

/** Go's newName, as the API sends it: each part plain, and a part of flags alone no part. */
const newName = (remarks, tag) => {
  const part = (text) => (text && text.replace(FLAG, "").trim() ? plain(text) : null)
  return part(remarks) || part(tag) ? { remarks: part(remarks), tag: part(tag) } : null
}

/** Go's nameServers over one document, each server a list of { config, remarks, tag } places. A tag is a role when it sits on different
 * servers in different configs. A place is a home when its tag is a role, its config holds no other server, or its config is the only
 * one the server sits in. The home whose remarks, then tag, sort first names the server by the parts it has, which can be none, else
 * its most frequent tag alone. A part of flags alone is no part. Its country is the one flag its tags carry, else the home's remarks',
 * else the one country code its tags open with, else the home's remarks'. */
const nameServers = (places) => {
  const holds = new Map()
  const sittings = new Map()
  places.forEach((list, i) => list.forEach((p) => {
    holds.set(p.config, new Set([...(holds.get(p.config) ?? []), i]))
    if (!p.tag) return
    const s = sittings.get(p.tag) ?? { configs: new Set(), servers: new Set() }
    s.configs.add(p.config)
    s.servers.add(i)
    sittings.set(p.tag, s)
  }))
  const role = (tag) => (sittings.get(tag)?.configs.size ?? 0) > 1 && sittings.get(tag).servers.size > 1
  return places.map((list) => {
    const configs = new Set(list.map((p) => p.config))
    const tags = list.map((p) => p.tag).filter(Boolean)
    const home = list.filter((p) => role(p.tag) || holds.get(p.config).size === 1 || configs.size === 1)
      .toSorted((a, b) => bytewise(a.remarks, b.remarks) || bytewise(a.tag, b.tag))[0]
    const country = oneFlag(tags.join(" ")) ? { code: oneFlag(tags.join(" ")), source: "tagFlag" } : home && oneFlag(home.remarks) ? { code: oneFlag(home.remarks), source: "configFlag" }
      : oneCode(tags) ? { code: oneCode(tags), source: "labelCode" } : home && labelCode(home.remarks) ? { code: labelCode(home.remarks), source: "labelCode" } : { code: null, source: "unknown" }
    if (home) return { name: newName(home.remarks, home.tag), home: home.config, country }
    return { name: tags.length > 0 ? newName("", mostFrequent(tags)) : null, home: null, country }
  })
}

/** Go's configKeys for a first read: in document order, each config takes the least lineage ID among its roots that no earlier
 * config's key took. */
const configKeys = (configs) => {
  const taken = new Set()
  return configs.map((ids) => {
    const key = ids.toSorted(bytewise).find((id) => !taken.has(id))
    taken.add(key)
    return key
  })
}

/** The reference feed as Go sends it: one server per address, holding a place in every config it sits in, and each config keyed
 * as Go keys a new one. `proxy` is each config's place 1 and `EDGE-STANDBY` its place 2, and each config is home to the two it calls
 * by those roles, as Go names them. Labels and config names come without flags, as Go's PlainLabel sends them. */
export function acme(revision = 1) {
  const proxies = (c) => c.outbounds.filter((o) => o.settings?.vnext)
  const lineage = (o) => `lw-${o.settings.vnext[0].address.split(".")[0]}`
  const keys = configKeys(ACME_FEED.map((c) => proxies(c).map(lineage)))
  const places = new Map()
  ACME_FEED.forEach((c, i) => proxies(c).forEach((o, at) => {
    const address = o.settings.vnext[0].address
    const seen = { config: plain(c.remarks), configKey: keys[i], tag: o.tag, position: at + 1 }
    places.set(address, [...(places.get(address) ?? []), { seen, remarks: c.remarks }])
  }))
  const named = nameServers([...places.values()].map((sightings) => sightings.map((x) => ({ config: x.seen.configKey, remarks: x.remarks, tag: x.seen.tag }))))
  const servers = [...places].map(([address, sightings], i) => {
    const { name, home, country } = named[i]
    const label = [name?.remarks, name?.tag].filter(Boolean).join(" · ") || "Server"
    const seen = sightings.map((x) => x.seen)
    return server(`lw-${address.split(".")[0]}`, label, country.code, name?.tag === "proxy" ? ACME_PING[country.code] : ACME_PING[country.code] + 5, {
      source: "acme", protocol: "vless", transport: "xhttp", seen, name, home, number: null, country,
    })
  })
  const feed = {
    configs: ACME_FEED.map((c, i) => ({
      key: keys[i], place: i + 1, name: plain(c.remarks), servers: proxies(c).length,
      skipped: c.outbounds.flatMap((o, at) => (o.settings?.vnext ? [] : [{ reason: "helper", index: at + 1, tag: o.tag, protocol: o.protocol }])),
    })),
  }
  const sub = { ...source(revision), id: "acme", name: "Acme", firstChoice: null, order: [], resolved: servers.map((l) => l.id), feed, stored: servers.length }
  return { servers, source: sub }
}

const PROTOCOLS = ["vless", "vmess", "trojan", "shadowsocks", "socks", "http", "hysteria2"]
/** As RE2 reads a pattern: JavaScript's lookaround and backreferences don't compile there. */
/** What Go says of a pattern it can't compile, cut to its cause as the daemon cuts it, for the patterns the checks type; null for one
 * it reads. */
function patternCause(p) {
  if (/\(\?[=!]/.test(p)) return "lookahead not supported"
  if (/\(\?<[=!]/.test(p)) return "lookbehind not supported"
  if (/\\[1-9]/.test(p)) return "invalid escape"
  try { new RegExp(p) } catch (e) {
    const said = String(e.message)
    return /Unterminated character class/.test(said) ? "missing closing ]" : /Unterminated group/.test(said) ? "missing closing )"
      : /Unmatched '\)'/.test(said) ? "unexpected )" : /Nothing to repeat/.test(said) ? "nothing to repeat" : "unsupported syntax"
  }
  return null
}
/** As Go's encoding/json reads `value` into the type `shape` names: null leaves a value its zero and a pointer or a list
 * nil, which is null here; a field it doesn't know or a type that doesn't fit is no request of its form, undefined. A shape is
 * "string", "bool", "int", "float", "*string", "*float", "*bool", a one-item array for a list, or an object of fields. */
const ZERO = { string: "", bool: false, int: 0, float: 0 }
const goDecode = (shape, value) => {
  if (shape === "*string") return value === null || typeof value === "string" ? value : undefined
  if (shape === "*float") return value === null || typeof value === "number" ? value : undefined
  if (shape === "*bool") return value === null || typeof value === "boolean" ? value : undefined
  /* A pointer to an object the caller decodes on its own: here it is null, or left out. */
  if (shape === "null") return value === null ? null : undefined
  /* A pointer to an object: null, or the object decoded. */
  if (shape?.pointer) return value === null ? null : goDecode(shape.pointer, value)
  if (typeof shape === "string") {
    if (value === null) return ZERO[shape]
    return typeof value === typeof ZERO[shape] && (shape !== "int" || Number.isInteger(value)) ? value : undefined
  }
  if (Array.isArray(shape)) {
    if (value === null) return null
    if (!Array.isArray(value)) return undefined
    const items = value.map((item) => goDecode(shape[0], item))
    return items.includes(undefined) ? undefined : items
  }
  if (value !== null && (typeof value !== "object" || Array.isArray(value))) return undefined
  const given = value ?? {}
  if (Object.keys(given).some((key) => !(key in shape))) return undefined
  const out = {}
  for (const [key, field] of Object.entries(shape)) {
    out[key] = goDecode(field, key in given ? given[key] : null)
    if (out[key] === undefined) return undefined
  }
  return out
}
const AMONG = { not: "bool", values: ["string"] }
const UNFORMED = { status: 400, kind: "validation", reason: "malformed", message: "That request isn't in the expected form." }
const NO_RELEASES = { status: 422, kind: "unsupported", reason: "noReleases", message: "This build takes no updates." }
const EXIT = { kind: "string", server: "string", group: "string", source: "string", route: "string" }
const SLOT = { name: "string", exit: EXIT }
/** As Go's decodeSlotEdit: each arm of a slot's edit by its keys, spelled exactly. */
const SLOT_EDIT_FIELDS = { rename: ["kind", "name"], setExit: ["duration", "exit", "kind"], keep: ["kind"], revertNow: ["kind"], setIngress: ["ingress", "kind"] }
const SLOT_EDIT_ARMS = { status: 400, kind: "validation", reason: "malformed", message: "A slot's edit is a rename, a setExit with a duration, a keep, a revertNow or a setIngress." }
/** Every field an ingress as sent can hold, by its JSON type, as Go's ingressInput decodes it: one off this list, or of another type, is
 * no ingress at all, and a null is a field left out. A port is Go's uint16. */
const INGRESS = { kind: "string", scope: { protect: "bool", drive: "bool", access: "bool", talk: "bool", connect: "bool" }, interfaces: ["string"], port: "port", allow: ["string"], username: "string", password: "string", udp: "bool", target: "string", targetPort: "port", network: "string" }
/** Go's decode of an ingress: its fields as sent, nulls dropped, or 400's UNFORMED. */
function decodeIngress(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { refusal: UNFORMED }
  const given = {}
  for (const [key, field] of Object.entries(value)) {
    if (!(key in INGRESS)) return { refusal: UNFORMED }
    if (field === null) continue
    const ok = INGRESS[key] === "port" ? Number.isInteger(field) && field >= 0 && field <= 65535 : goDecode(INGRESS[key], field) !== undefined
    if (!ok) return { refusal: UNFORMED }
    given[key] = field
  }
  return { ingress: given }
}
const INGRESS_REFUSED = (message) => ({ status: 422, kind: "validation", reason: "malformed", message })
/** As Go's ingressInput.change: the ingress as one kind's, a listener's normalized as Go stores it (its allow sorted, once each) with
 * the password sent apart, or the refusal. Each LAN ingress names its bridges, stored sorted, and its allow, [] for a listener's
 * subnets and for every client of Network routing, which names nothing else. A VPN Client's carries nothing and is never edited; a proxy
 * names its user, or "", and UDP; a forward neither; and none the Gateway services' scope. */
function ingressChange(given, editing) {
  const has = (k) => k in given
  const zero = (...keys) => keys.every((k) => !has(k) || given[k] === "" || given[k] === 0)
  if (has("scope")) return { refusal: UNFORMED }
  if (given.kind === "vpnClient") {
    return editing || ["interfaces", "allow", "username", "udp", "password"].some(has) || !zero("port", "target", "targetPort", "network") ? { refusal: UNFORMED } : { ingress: VPN_CLIENT, password: null }
  }
  if (given.kind === "smartDns") {
    if (["username", "password", "udp"].some(has) || !zero("port", "target", "targetPort", "network")) return { refusal: UNFORMED }
  } else if (given.kind === "proxy") {
    if (!has("username") || !has("udp") || !zero("target", "targetPort", "network")) return { refusal: UNFORMED }
    if (has("password") && (byteLength(given.password) === 0 || byteLength(given.password) > 255 || given.username === "")) return { refusal: INGRESS_REFUSED("Use a username and a password of 1 to 255 bytes.") }
  } else if (given.kind === "forward") {
    if (["username", "password", "udp"].some(has)) return { refusal: UNFORMED }
  } else return { refusal: UNFORMED }
  if (!has("allow") || !has("interfaces")) return { refusal: UNFORMED }
  const interfaces = given.interfaces.toSorted()
  if (interfaces.length === 0 || interfaces.length > 64) return { refusal: INGRESS_REFUSED("Choose 1 to 64 LAN bridges.") }
  if (interfaces.some((name, i) => !/^br\d{1,13}$/.test(name) || name === interfaces[i - 1])) return { refusal: INGRESS_REFUSED("Choose distinct LAN bridges.") }
  if (given.allow.some((a) => a === "" || a.includes(","))) return { refusal: INGRESS_REFUSED("Each allowed client must be an IPv4 address or network prefix.") }
  const allow = [...new Set(given.allow.map((a) => (octetsOf(a) !== null ? `${a}/32` : a)))].toSorted()
  if (given.kind === "smartDns") return { ingress: { kind: "smartDns", interfaces, allow }, password: null }
  const common = { kind: given.kind, interfaces, port: given.port ?? 0, allow }
  const ingress = given.kind === "proxy" ? { ...common, username: given.username, udp: given.udp }
    : { ...common, target: given.target ?? "", targetPort: given.targetPort ?? 0, network: given.network ?? "" }
  return { ingress, password: has("password") ? given.password : undefined }
}
/** A dotted IPv4 address's octets, as Go's netip reads one, or null. */
const octetsOf = (text) => {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  return parts && parts.slice(1).every((o) => Number(o) <= 255 && (o === "0" || !o.startsWith("0"))) ? parts.slice(1).map(Number) : null
}
/** An IPv4 prefix as Go's netip.ParsePrefix reads it, already masked. */
const maskedPrefix = (entry) => {
  const [address, bits, ...more] = entry.split("/")
  const o = octetsOf(address ?? "")
  if (more.length || o === null || bits === undefined || !/^(0|[1-9]\d?)$/.test(bits) || Number(bits) > 32) return false
  const n = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0
  const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0
  return ((n & mask) >>> 0) === n
}
/** As Go's Ingress.Validate of a LAN ingress with `password` its stored one or null: why it can't listen, or null. */
function listenerInvalid(l, password) {
  if (l.allow.length > 64) return "at most 64 allowed networks"
  if (!l.allow.every(maskedPrefix)) return "allowed clients must be IPv4 network prefixes"
  if (l.kind === "smartDns") return l.interfaces.length * l.allow.length > 256 ? "at most 256 network and allowed-client combinations" : null
  if (l.port < 1024) return "choose a port from 1024 to 65535"
  if (l.kind === "proxy") {
    const control = [...l.username].some((c) => c.charCodeAt(0) < 0x20 || (c.charCodeAt(0) >= 0x7f && c.charCodeAt(0) < 0xa0))
    const odd = byteLength(l.username) > 255 || l.username.includes(":") || control || l.username.trim() !== l.username
    return (l.username === "") !== (password === null) || odd ? "use a proxy username and password together, without a colon in the username" : null
  }
  if (!["tcp", "udp", "tcp,udp"].includes(l.network)) return "choose TCP, UDP or both"
  return l.targetPort === 0 || !validForwardTarget(l.target) ? "a forward needs a hostname or IPv4 address and destination port" : null
}
const overlap = (a, b) => a.interfaces.some((name) => b.interfaces.includes(name))
/** Go's AllocateListener: two listeners on one bridge and port clash unless both are forwards on apart networks. */
const clashes = (a, b) => overlap(a, b) && a.port === b.port && (a.kind === "proxy" || b.kind === "proxy" || a.network === b.network || a.network === "tcp,udp" || b.network === "tcp,udp")
const isListener = (ingress) => ingress.kind === "proxy" || ingress.kind === "forward"
const isSmartDns = (ingress) => ingress.kind === "smartDns"
/** Go's MaxListeners: the LAN listeners and Network routing the gateway holds at most together, apart from UniFi's VPN Clients. */
const MAX_LISTENERS = 32
/** The ordinals a LAN slot takes, the first free: Go's FirstListenerOrdinal and the 31 after it. */
const ORDINALS = Array.from({ length: MAX_LISTENERS }, (_, i) => 10 + i)
/** Go's SmartDNSRejectUDPPort, closed on every bridge, and reservedListenerPort: the ports the gateway's own services hold. */
const REJECT_PORT = 53299
const reservedPort = (l) => l.port === REJECT_PORT || (l.port >= 12341 && l.port <= 12349) || ((l.kind === "proxy" || l.network !== "tcp") && l.port >= 51831 && l.port <= 51838)
/** Go's conflictsWithListener: Network routing at an ordinal holds a DNS and a relay port on its bridges. */
const holdsPort = (dns, ordinal, l) => overlap(dns, l) && (l.port === 53100 + ordinal || l.port === 53200 + ordinal)
/** The lengths a timed switch holds for, in seconds: Go's Holds. */
export const HOLDS = LIMITS.holdSeconds
const HOLD_REFUSED = { status: 422, kind: "validation", reason: "malformed", message: "A timed switch holds for 1, 4 or 24 hours." }
/** As Go's decodeSlotEdit and HoldDTO: one arm with exactly its keys and no null, a duration "always" or {"seconds": n > 0}, as the
 * edit, or the refusal. */
function decodeSlotEdit(value, raw = "") {
  if (value === null) return { refusal: UNFORMED }
  if (typeof value !== "object" || Array.isArray(value) || !("kind" in value) || (value.kind !== null && typeof value.kind !== "string")) return { refusal: UNFORMED }
  const kind = value.kind ?? ""
  const want = Object.hasOwn(SLOT_EDIT_FIELDS, kind) ? SLOT_EDIT_FIELDS[kind] : null
  if (want === null || JSON.stringify(Object.keys(value).toSorted()) !== JSON.stringify(want)) return { refusal: SLOT_EDIT_ARMS }
  if (Object.values(value).includes(null)) return { refusal: UNFORMED }
  if ("name" in value && typeof value.name !== "string") return { refusal: UNFORMED }
  if ("exit" in value && goDecode(EXIT, value.exit) === undefined) return { refusal: UNFORMED }
  if ("ingress" in value && decodeIngress(value.ingress).refusal) return { refusal: UNFORMED }
  if ("duration" in value) {
    const d = value.duration
    const rawInt = !/"seconds"\s*:\s*[^,}\s]*[.eE]/.test(raw)
    const timed = d !== null && typeof d === "object" && !Array.isArray(d) && JSON.stringify(Object.keys(d)) === '["seconds"]' && Number.isInteger(d.seconds) && d.seconds > 0 && rawInt
    if (d !== "always" && !timed) return { refusal: UNFORMED }
  }
  return { edit: value }
}
const ROUTE = { name: "string", default: EXIT, rules: [{ id: "string", inline: ["string"], refs: [{ source: "string", slice: "string" }], exit: EXIT }] }
const LIST = { kind: "string", name: "string", text: "*string", url: "*string", refreshEverySeconds: "*float", paused: "*bool" }
const MATCH = { query: "string", draft: { pointer: { rules: [{ id: "string", inline: ["string"], refs: [{ source: "string", slice: "string" }] }] } } }
const SOURCE = { name: "string", confirmReplacement: "*string", origin: { kind: "string", url: "*string", userAgent: "string", refreshEverySeconds: "float", paused: "bool", text: "*string" } }
const MEMBERS = { sources: AMONG, countries: AMONG, protocols: AMONG, include: "string", exclude: "string", box: "*string" }
/** A rule as Go's decoder leaves it, a nil list as an empty one, or undefined. */
const decodeMembers = (members) => members && { ...members, ...Object.fromEntries(["sources", "countries", "protocols"].map((k) => [k, { ...members[k], values: members[k].values ?? [] }])) }
/** Why Go wouldn't admit a rule, as its refusal, or null. */
function membersRefusal(m) {
  const cause = [m.include, m.exclude].map((p) => patternCause(p ?? "")).find((c) => c !== null)
  if (cause) return { status: 422, kind: "validation", reason: "badPattern", detail: cause, message: `Include pattern: error parsing regexp: ${cause}.` }
  const malformed = ![undefined, null, "ticked", "unticked"].includes(m?.box) || m.countries.values.some((c) => c.length !== 2) || m.protocols.values.some((p) => !PROTOCOLS.includes(p))
  return malformed ? { status: 422, kind: "validation", reason: "malformed", message: "Those members can't be used." } : null
}

/** Stands in for Go: conditions match nothing until one is set, the box included. Is none of nothing is set. */
const isSet = (c) => c.not || c.values.length > 0
const conditioned = (m) => [m.sources, m.countries, m.protocols].some(isSet) || Boolean(m.include || m.exclude || m.box)
/** How the fake reads a name pattern, where RE2 and JavaScript agree. A check that needs them to differ sets `reads`. */
const readsLikeJs = (pattern, name) => new RegExp(pattern.replace(/^\(\?i\)/, ""), "i").test(name)
/** What every set condition but the box matches: present servers. */
const matchedBy = (m, catalogue, reads = readsLikeJs) => {
  if (!conditioned(m)) return []
  const hits = (re, l) => [l.label, ...l.seen.map((seen) => seen.tag)].some((name) => reads(re, name))
  return catalogue.filter((l) => l.presence === "present" && holds(m.sources, l.source) && holds(m.countries, l.country?.code ?? "") && holds(m.protocols, l.protocol) && (!m.include || hits(m.include, l)) && (!m.exclude || !hits(m.exclude, l))).map((l) => l.id)
}
/** The membership rule: what the conditions but the box match, that the box holds for its tick. */
const resolvedBy = (m, ticked, catalogue, reads) => matchedBy(m, catalogue, reads).filter((id) => !m.box || ticked.includes(id) === (m.box === "ticked"))

const LINK_PROTOCOLS = { vless: "vless", vmess: "vmess", trojan: "trojan", ss: "shadowsocks", hysteria2: "hysteria2", hy2: "hysteria2" }
const OUTBOUND_PROTOCOLS = { ...LINK_PROTOCOLS, shadowsocks: "shadowsocks", socks: "socks", http: "http", hysteria: "hysteria2" }
const HELPERS = ["freedom", "blackhole", "dns", "direct", "block", "selector", "urltest", "loopback"]
const TEXT_REFUSED = (code, field) => ({ refused: { code, field } })

/** One share link, or why Go reads no server in it. */
const readLink = (line) => {
  const scheme = /^([a-z0-9+.-]+):\/\//i.exec(line)?.[1].toLowerCase()
  if (!scheme) return TEXT_REFUSED("malformed_entry", "scheme")
  const protocol = LINK_PROTOCOLS[scheme]
  if (!protocol) return TEXT_REFUSED("unsupported_protocol", scheme)
  const packed = scheme === "ss" || scheme === "vmess"
  let url
  try { url = new URL(line) } catch { return TEXT_REFUSED("malformed_entry", packed ? "payload" : "uri") }
  if (!url.port) return TEXT_REFUSED("malformed_entry", packed ? "payload" : "port")
  if (!url.hostname || !url.username) return TEXT_REFUSED("malformed_entry", "uri")
  if (["allowInsecure", "insecure"].some((flag) => url.searchParams.get(flag) === "1")) return TEXT_REFUSED("insecure_tls", "allowInsecure")
  const config = plain(decodeURIComponent(url.hash.slice(1)))
  return { config, protocol, label: config || url.hostname, host: url.hostname, port: Number(url.port), secret: `${url.username}:${url.password}`, text: line }
}

/** One outbound of Xray or sing-box JSON, null for one that is no server, or why Go reads no server in it. */
const readOutbound = (o, remarks) => {
  const kind = String(o?.protocol ?? o?.type ?? "").toLowerCase()
  if (!kind || HELPERS.includes(kind)) return null
  if (!OUTBOUND_PROTOCOLS[kind]) return TEXT_REFUSED("unsupported_protocol", kind)
  const at = o.settings?.vnext?.[0] ?? o.settings?.servers?.[0] ?? o.settings ?? {}
  const host = at.address ?? o.server ?? ""
  const port = Number(at.port ?? o.server_port ?? 0)
  if (!host || !port) return TEXT_REFUSED("malformed_entry", host ? "port" : "address")
  const text = JSON.stringify({ ...(remarks && { remarks }), outbounds: [o] }, null, 2)
  /* Xray's config goes by its remarks, and a sing-box outbound is a config of its own. */
  return { config: remarks || (o.type ? o.tag : "") || "", protocol: OUTBOUND_PROTOCOLS[kind], label: remarks || o.tag || host, host, port, secret: at.password ?? at.users?.[0]?.id ?? o.password ?? o.uuid ?? "", text }
}

/** One proxy of a Clash document, its fields as lines or in braces. */
const readProxy = (block) => {
  const { name = "", type = "", server: host = "", port = "0", password, uuid } = Object.fromEntries([...block.matchAll(/([\w-]+):[ \t]+("[^"]*"|[^,}\n]+)/g)].map(([, key, value]) => [key, value.trim().replace(/^"|"$/g, "")]))
  if (!OUTBOUND_PROTOCOLS[type]) return TEXT_REFUSED("unsupported_protocol", type)
  return { config: name, protocol: OUTBOUND_PROTOCOLS[type], label: name || host, host, port: Number(port), secret: password ?? uuid ?? "", text: `proxies:\n${block}` }
}

/** What each entry of pasted text is, as far as the page's checks need Go's catalogue to say: a share link a line, a Clash document's
 * proxies, or the outbounds of Xray or sing-box JSON (a config, a list of configs, or one outbound alone). Null for any other text. */
const pastedEntries = (text) => {
  if (/^[[{]/.test(text)) {
    let doc
    try { doc = JSON.parse(text) } catch { return null }
    const configs = Array.isArray(doc) ? doc : doc.outbounds ? [doc] : [{ outbounds: [doc] }]
    if (configs.some((c) => c === null || typeof c !== "object")) return null
    return configs.flatMap((c) => (c.outbounds ?? []).map((o) => readOutbound(o, c.remarks))).filter((entry) => entry !== null)
  }
  const proxies = /^proxies:(.*(?:\n[ \t-].*)*)/m.exec(text)?.[1]
  if (proxies !== undefined) return proxies.split(/^(?=[ \t]*- )/m).filter((block) => block.trimStart().startsWith("- ")).map((block) => readProxy(block.trimEnd()))
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"))
  return lines.some((line) => line.includes("://")) ? lines.map(readLink) : null
}

/** Pasted text as Go reads it, or null for text that is no list of servers: each server once, by its first entry, with its own text as
 * Go's Entry.Raw; the config each entry is, by the place of its server in `servers` or why it has none; and Go's word of each it
 * refused. */
export const readPasted = (text) => {
  const entries = pastedEntries(String(text).trim())
  if (entries === null) return null
  const servers = []
  const configs = entries.map(({ config = "", refused, ...entry }) => {
    if (refused) return { name: config, refused }
    const key = `${entry.protocol}://${entry.secret}@${entry.host}:${entry.port}`
    const at = servers.findIndex((other) => other.key === key)
    return { name: config, server: at < 0 ? servers.push({ key, ...entry }) - 1 : at }
  })
  return { servers, configs, diagnostics: configs.flatMap(({ refused }, entry) => (refused ? [{ entry, ...refused }] : [])) }
}

/** As Go's parseText: what refuses pasted text, or null. */
const textRefusal = (read) => {
  if (read === null) return sourceRefusal("unreadableText", "That text isn't a list of servers this gateway can read.")
  return read.servers.length === 0 ? sourceRefusal("noUsableServers", "That text has no servers this gateway can use.", { diagnostics: read.diagnostics }) : null
}

/** Go's GET api/sources/{id}/text: every server's text as one document where they are of one format, else an Xray config each. */
const pastedText = (items) => {
  const entries = items.map((i) => i.entry)
  const json = entries.filter((e) => e.text.startsWith("{"))
  if (entries.length <= 1 || json.length === 0) return entries.map((e) => e.text).join("\n")
  if (json.length === entries.length && entries.every((e) => !JSON.parse(e.text).remarks)) return JSON.stringify({ outbounds: entries.flatMap((e) => JSON.parse(e.text).outbounds) }, null, 2)
  return JSON.stringify(entries.map(({ label, protocol, host, port }) => ({ remarks: label, outbounds: [{ protocol, settings: { address: host, port } }] })), null, 2)
}

/** Go's rulelist.IsDeeplink: a Happ or INCY deeplink, which pins the lists it names, and its refusal. */
const isDeeplink = (text) => /^(happ|incy):\/\//i.test(String(text).replace(/^\uFEFF/, "").trim())
const DEEPLINK = { status: 422, kind: "validation", reason: "deeplinkNotSupported", message: "A happ:// or incy:// link pins the lists it names, so it never refreshes. Use the routing profile's JSON URL instead." }
/** Go's caps on rules and rule lists. */
const MAX_RULES = LIMITS.maxRules
const MAX_ENTRIES = LIMITS.maxRuleEntries
const MAX_TEXT = LIMITS.maxManualRuleBytes
const MIN_REFRESH = LIMITS.minRefreshSeconds
const MAX_REFRESH = LIMITS.maxRefreshSeconds
/** Go's rulelist.ParseDestination: a host name or a public IPv4 address as a match test types it, or its refusal. */
function destinationOf(query) {
  const q = query.trim().replace(/\.$/, "")
  const refused = (reason, message) => ({ refusal: { status: 422, kind: "validation", reason, message } })
  const addr = q.replace(/^\[+|\]+$/g, "")
  const octets = octetsOf(addr)
  if (octets) {
    if (parseEntry(addr).fault === "private") return refused("privateDestination", "Private IP addresses aren't matched by lists.")
    return { kind: "ipv4", normalized: addr, octets }
  }
  if (isIPv6(addr) && !addr.includes("/")) return refused("ipv6Destination", "IPv6 is not supported.")
  const host = destinationName(query)
  if (!hostname(host)) return refused("badDestination", "Enter a domain or IPv4 address.")
  return { kind: "domain", normalized: host }
}

/** Whether a list's entries match a destination, as Go's Destination.MatchedBy reads them. */
function destinationIn(dest, { domains, ips }) {
  if (dest.kind === "domain") {
    return [...domains].some((entry) => (entry.startsWith("full:") ? entry.slice(5) === dest.normalized
      : entry.startsWith("domain:") && (dest.normalized === entry.slice(7) || dest.normalized.endsWith(`.${entry.slice(7)}`))))
  }
  const value = dest.octets.reduce((n, o) => n * 256 + o, 0)
  return [...ips].some((entry) => {
    const [addr, bits] = entry.split("/")
    const base = addr.split(".").map(Number).reduce((n, o) => n * 256 + o, 0)
    const size = 2 ** (32 - Number(bits))
    return value >= base - (base % size) && value < base - (base % size) + size
  })
}

function readEntries(text) {
  if (byteLength(text) > MAX_TEXT) return { refusal: { status: 422, kind: "validation", reason: "tooLarge", message: "Too large." } }
  if (isDeeplink(text)) return { refusal: DEEPLINK }
  if (text.includes("\0") || text.startsWith("\x28\xb5\x2f\xfd") || (text.length >= 4 && text.startsWith("SRS") && text.charCodeAt(3) >= 1 && text.charCodeAt(3) <= 5)) {
    return { refusal: { status: 422, kind: "validation", reason: "unsupportedFormat", message: "Binary rule-sets (.mrs/.srs) are not supported. Use a text or JSON rule-set." } }
  }
  const [domains, ips] = [new Set(), new Set()]
  let ipv6 = 0
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim()
    if (line.startsWith("#") || line.startsWith("//")) continue
    const entry = line.replace(/[ \t]#.*$/, "").trim().toLowerCase()
    if (entry === "") continue
    const read = parseEntry(entry)
    if (read.fault === "ipv6") ipv6++
    else if (read.fault) {
      const why = `${read.fault === "private" ? "Private IP range" : "Invalid entry"} on line ${i + 1}`
      return { refusal: { status: 422, kind: "validation", reason: "badRuleEntry", message: `${why}.`, detail: why, line: i + 1, fault: read.fault } }
    }
    else if (read.kind === "domain") domains.add(read.at)
    else ips.add(read.at)
  }
  if (domains.size + ips.size === 0) return { refusal: { status: 422, kind: "validation", reason: "noUsableEntries", message: "No domains or IPs." } }
  if (domains.size + ips.size > MAX_ENTRIES) return { refusal: { status: 422, kind: "validation", reason: "tooManyEntries", message: "Too many entries." } }
  return { domains, ips, skipped: skips({ ipv6 }) }
}

/* ── Lists and routes ──────────────────────────────────────────────────────────────────────────────────────────────────────────
 * The fake stores a list as { kind, id, revision, name, …, slices } with its slices beside it, keyed by slice name, and a route as
 * { id, revision, name, default, rules: [{ id, inline, refs, exit }] }, inline entries in the core's syntax. A slice holds sample
 * entries in the core's syntax, which a match test reads, and the counts the view shows, which may stand for more than the samples.
 * A test or the preview seeds them with `daemon.set(library(lists, routes))`; the default seed has none, as Go's has none.
 *
 *   slice({ domains, ips, domainCount, ipCount, skipped, updatedAt, failure })   one stored slice
 *   manualList(id, name, text, rest)                                             pasted text, its whole slice read of the text
 *   feedList(id, name, { url, holds, catalog, profile, slices, fetch, … })        a feed: holds { kind: "single" } |
 *                                                                                  { kind: "geodat", format } | { kind: "profile", … }
 *   routeOf(id, name, default, rules, revision)  and  rule(id, exit, { inline, refs })   a stored route and one of its rules
 *   library(lists, routes)                                                        what `daemon.set` takes: { lists, routes } maps
 *   ruleView(id, exit, rest)                                                       one rule of a slot, running on its Exit
 *   homeLibrary({ exits })                                                        the L2 shell's library over the default catalogue
 *   GEOSITE, GEOIP, PROFILE, profileBucket                                        what a .dat bundle and a routing profile hold
 *
 * homeLibrary's ids: lists "geosite" (geosite.dat, tags youtube, google, netflix, telegram, category-ads-all and anthropic-beta,
 * the last missing upstream), "geoip" (geoip.dat: ru, telegram, private), "roscom" (RoscomVPN profile: block, proxy and direct
 * cells), "ads" (Ad feed, a single feed whose reads time out), "work" (Work tools) and "streaming" (Streaming), both pasted;
 * routes "home" (Home, rules h1–h5, Everything else Direct) and "work" (Work, rules w1–w3). */

/** What a list's read left out, by why. */
export const skips = ({ ipv6 = 0, pattern = 0, invalid = 0 } = {}) => ({ ipv6, pattern, invalid })
/** One stored slice of a list. */
export const slice = ({ domains = [], ips = [], domainCount, ipCount, skipped = skips(), updatedAt = H(1), failure = null } = {}) => ({
  domains, ips, domainCount: domainCount ?? domains.length, ipCount: ipCount ?? ips.length, skipped, updatedAt, failure,
})

/** Pasted text, stored with its text and its whole slice as Go reads the text. `rest` changes any of it. */
export const manualList = (id, name, text = "video.example\n", rest = {}) => {
  const read = readEntries(text)
  const entries = read.refusal ? {} : { domains: [...read.domains], ips: [...read.ips], skipped: read.skipped }
  return { kind: "manual", id, revision: 1, name, text, slices: { "": slice(entries) }, ...rest }
}

/** A feed as the fake stores it: its URL beside what its view shows, the catalog of a bundle's tags, a profile's buckets as it last read
 * them, and its slices. */
export const feedList = (id, name, { url = `https://lists.example/${id}`, holds = { kind: "single" }, catalog = [], profile = null, slices = {}, fetch = {}, refreshEverySeconds = 21_600, paused = false, revision = 1, dueAt = H(-5) } = {}) => {
  const base = { outcome: "ok", checkedAt: H(1), updatedAt: H(1), failures: 0, failureCode: null, retryAfter: null, missingTags: [], ...fetch }
  const workedAt = "workedAt" in fetch ? fetch.workedAt : base.outcome === "failed" || base.outcome === "never" ? base.updatedAt : (base.checkedAt ?? base.updatedAt)
  return {
    kind: "feed", id, revision, name, url, holds, catalog, profile, refreshEverySeconds, paused, dueAt, slices,
    fetch: { outcome: base.outcome, checkedAt: base.checkedAt, workedAt, updatedAt: base.updatedAt, failures: base.failures, failureCode: base.failureCode, retryAfter: base.retryAfter, missingTags: base.missingTags },
  }
}

/** One rule of a stored route. */
export const rule = (id, exit, { inline = [], refs = [] } = {}) => ({ id, inline, refs, exit })
/** A stored route. */
export const routeOf = (id, name, def, rules, revision = 1) => ({ id, revision, name, default: def, rules })
/** What `daemon.set` takes to seed lists and routes. */
export const library = (lists = [], routes = []) => ({ lists: new Map(lists.map((l) => [l.id, l])), routes: new Map(routes.map((r) => [r.id, r])) })

const tagCount = (name, domains, ips = 0, skipped = skips(), entries = undefined) => ({ name, domains, ips, skipped, ...(entries ? { entries } : {}) })
const sites = (...names) => ({ domains: names.map((n) => `domain:${n}`), ips: [] })
const ranges = (...prefixes) => ({ domains: [], ips: prefixes })
/** What a geosite.dat and a geoip.dat hold, by their tags in order of name, as Go's inspection gives them, each with sample entries
 * a rule that loads it matches. */
export const GEOSITE = { format: "geosite", tags: [
  tagCount("category-ads-all", 3811, 0, skips({ pattern: 12 }), sites("doubleclick.net", "googlesyndication.com", "ads.example")), tagCount("google", 2104, 0, skips(), sites("google.com", "googleapis.com", "gstatic.com", "youtube.com")),
  tagCount("netflix", 86, 0, skips(), sites("netflix.com", "nflxvideo.net")), tagCount("telegram", 31, 0, skips(), sites("telegram.org", "t.me")),
  tagCount("youtube", 412, 0, skips({ pattern: 4 }), sites("youtube.com", "youtu.be", "ytimg.com", "googlevideo.com")),
] }
export const GEOIP = { format: "geoip", tags: [tagCount("private", 0, 14, skips(), ranges("203.0.113.0/24")), tagCount("ru", 0, 9340, skips({ ipv6: 2116 }), ranges("77.88.0.0/18", "87.250.224.0/19", "198.51.100.0/24")), tagCount("telegram", 0, 22, skips({ ipv6: 6 }), ranges("149.154.160.0/20", "91.108.4.0/22"))] }
/** A Happ or INCY routing profile as Go's inspection gives it, its buckets in the order they match, each with sample entries. */
const bucketInfo = (bucket, { domains = 0, ips = 0, skipped = skips(), missing = [], entries } = {}) => ({
  bucket, cell: `${bucket.startsWith("Block") ? "block" : bucket.startsWith("Proxy") ? "proxy" : "direct"}:${bucket.endsWith("Ip") ? "ips" : "domains"}`,
  action: bucket.startsWith("Block") ? "block" : bucket.startsWith("Proxy") ? "proxy" : "direct", kind: bucket.endsWith("Ip") ? "ips" : "domains", domains, ips, skipped, missing,
  ...(entries ? { entries } : {}),
})
export const profileBucket = bucketInfo
export const PROFILE = {
  name: "RoscomVPN", defaultExit: "proxy", order: ["block", "proxy", "direct"], routeOrder: "block-proxy-direct", domainStrategy: "IPIfNonMatch", fingerprint: "5f2b0c3a", ignored: ["DnsHosts", "FakeDNS", "UseChunkFiles"],
  buckets: [bucketInfo("BlockSites", { domains: 743, skipped: skips({ pattern: 12 }), entries: sites("torrent-tracker.example", "malware.example") }), bucketInfo("ProxySites", { domains: 1906, skipped: skips({ pattern: 3 }), entries: sites("instagram.com", "x.com", "youtube.com") }),
    bucketInfo("DirectSites", { domains: 1120, skipped: skips({ pattern: 38, invalid: 2 }), entries: sites("yandex.ru", "vk.com", "gosuslugi.ru") }), bucketInfo("DirectIp", { ips: 36_912, entries: ranges("77.88.0.0/18", "87.250.224.0/19") })],
}
/** The view's word of what a feed holds. */
const holdsOut = (l) => (l.holds.kind === "geodat" ? { kind: "geodat", format: l.holds.format, tags: l.catalog.length } : l.holds)
/** The slice a profile bucket is stored as, read whole. */
const cellOf = (b, updatedAt) => slice({ ...(b.entries ?? {}), domainCount: b.domains, ipCount: b.ips, skipped: b.skipped, updatedAt })
/** The slice a rule loads of a bundle's tag. */
const tagSlice = (t, updatedAt) => slice({ ...(t.entries ?? {}), domainCount: t.domains, ipCount: t.ips, skipped: t.skipped, updatedAt })

/** The L2 shell's library, over the default catalogue unless `exits` says otherwise: Home's five rules, Work's three. */
export function homeLibrary({ exits = {} } = {}) {
  const to = { fast: { kind: "group", group: AURORA_GROUP }, nl: { kind: "server", server: "l-ams" }, us: { kind: "server", server: "l-fra" }, offline: { kind: "server", server: "l-par" }, ...exits }
  const geosite = feedList("geosite", "geosite.dat", {
    url: "https://cdn.example/rules/geosite.dat", holds: { kind: "geodat", format: "geosite" }, refreshEverySeconds: 86_400,
    catalog: GEOSITE.tags,
    fetch: { outcome: "ok", checkedAt: H(2), workedAt: H(2), updatedAt: H(2) },
    slices: {
      youtube: tagSlice(GEOSITE.tags.find((t) => t.name === "youtube"), H(2)), google: tagSlice(GEOSITE.tags.find((t) => t.name === "google"), H(2)),
      "category-ads-all": tagSlice(GEOSITE.tags.find((t) => t.name === "category-ads-all"), H(2)),
      "anthropic-beta": slice({ domains: ["domain:anthropic.com"], domainCount: 14, updatedAt: H(50), failure: "missing_tag" }),
    },
  })
  const geoip = feedList("geoip", "geoip.dat", {
    url: "https://cdn.example/rules/geoip.dat", holds: { kind: "geodat", format: "geoip" }, refreshEverySeconds: 86_400, catalog: GEOIP.tags, fetch: { checkedAt: H(2), updatedAt: H(2) },
    slices: { ru: tagSlice(GEOIP.tags.find((t) => t.name === "ru"), H(2)) },
  })
  const roscom = feedList("roscom", "RoscomVPN", {
    url: "https://routing.example/roscom.json", holds: { kind: "profile", profileName: "RoscomVPN", order: ["block", "proxy", "direct"], defaultExit: "proxy" }, refreshEverySeconds: 86_400,
    profile: PROFILE, fetch: { checkedAt: H(0.7), updatedAt: H(0.7) }, slices: Object.fromEntries(PROFILE.buckets.map((b) => [b.cell, cellOf(b, H(0.7))])),
  })
  const ads = feedList("ads", "Ad feed", {
    url: "https://raw.githubusercontent.com/org/lists/main/ads.txt", refreshEverySeconds: 3600,
    fetch: { outcome: "failed", failures: 4, failureCode: "timeout", checkedAt: H(0.3), updatedAt: H(72), retryAfter: H(-0.2) },
    slices: { "": slice({ domains: ["domain:doubleclick.net", "domain:adservice.google.com", "domain:ads.example"], domainCount: 48_210, skipped: skips({ ipv6: 4, pattern: 25, invalid: 2 }), updatedAt: H(72) }) },
  })
  const work = manualList("work", "Work tools", "slack.com\nzoom.us\ngithub.com\nnotion.so\nlinear.app\nfigma.com\natlassian.net\nfull:vpn.corp.example\n198.51.100.0/24\n" +
    "okta.com\n1password.com\nmiro.com\nloom.com\ndropbox.com\nbox.com\nasana.com\ntrello.com\nmonday.com\n", { updatedAt: H(24 * 6) })
  const streaming = manualList("streaming", "Streaming", Array.from({ length: 24 }, (_, i) => ["twitch.tv", "hulu.com", "disneyplus.com", "primevideo.com", "hbomax.com", "crunchyroll.com", "vimeo.com", "dazn.com"][i % 8].replace(/^/, i < 8 ? "" : `cdn${Math.floor(i / 8)}.`)).join("\n"))
  const home = routeOf("home", "Home", { kind: "direct" }, [
    rule("h1", to.fast, { inline: ["domain:custom.com", "203.0.113.0/24"], refs: [{ source: "geosite", slice: "youtube" }, { source: "roscom", slice: "proxy:domains" }, { source: "work", slice: "" }] }),
    rule("h2", to.nl, { refs: [{ source: "ads", slice: "" }, { source: "geosite", slice: "category-ads-all" }] }),
    rule("h3", to.us, { inline: ["domain:googlevideo.com"], refs: [{ source: "geosite", slice: "google" }, { source: "streaming", slice: "" }] }),
    rule("h4", { kind: "direct" }, { inline: ["198.51.100.0/24", "192.0.2.0/24", "domain:gosuslugi.ru"], refs: [{ source: "geoip", slice: "ru" }, { source: "roscom", slice: "direct:domains" }, { source: "roscom", slice: "direct:ips" }] }),
    rule("h5", to.offline, { inline: ["domain:claude.ai", "domain:anthropic.com"], refs: [{ source: "geosite", slice: "anthropic-beta" }] }),
  ], 4)
  const workRoute = routeOf("work", "Work", { kind: "all" }, [
    rule("w1", to.fast, { refs: [{ source: "work", slice: "" }] }),
    rule("w2", to.nl, { refs: [{ source: "roscom", slice: "block:domains" }] }),
    rule("w3", { kind: "direct" }, { inline: ["domain:intranet.example"] }),
  ], 2)
  return library([geosite, geoip, roscom, ads, work, streaming], [home, workRoute])
}

const isDomainEntry = (entry) => entry.startsWith("domain:") || entry.startsWith("full:")

/** The bundle at a URL: one a test seeds for it, or a geosite.dat or geoip.dat by its file. Any other holds one list. */
const bundleAt = (bundles, url) => {
  if (bundles.has(url)) return bundles.get(url)
  const file = URL.canParse(url) ? new URL(url).pathname.toLowerCase() : ""
  return file.endsWith("/geosite.dat") ? GEOSITE : file.endsWith("/geoip.dat") ? GEOIP : null
}
/** Go's rulelist.ValidTag. */
const validTag = (name) => /^[a-z0-9_.!-]{1,64}$/.test(name)
const CELLS = ["block:domains", "block:ips", "proxy:domains", "proxy:ips", "direct:domains", "direct:ips"]
/** Go's validSlice: a slice a list can hold, whatever it holds now. */
const validSlice = (l, name) => (l.kind === "manual" || l.holds.kind === "single" ? name === ""
  : l.holds.kind === "geodat" ? validTag(name) : CELLS.includes(name))

/** Go's nameKey: a name as two names are compared. */
const nameKey = (name) => name.trim().toLowerCase()
/** Go's CanonicalURL of an https URL with no user info, or null: one URL however it is written. */
const canonicalUrl = (raw) => {
  let u
  try { u = new URL(String(raw).trim()) } catch { return null }
  if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return null
  const path = u.pathname || "/"
  return { key: `https://${u.host}${path}${u.search}`, host: u.hostname.replace(/^\[|\]$/g, ""), authority: u.host, address: path === "/" ? u.host : u.host + path, hasQuery: u.search !== "" }
}

/** Stands in for Go's Exit admission: one arm, and only that arm's field. A route is an Exit of a slot only. */
const LEAF_EXIT_FIELDS = { server: ["server"], group: ["group"], source: ["source"], all: [], direct: [], block: [] }
const SLOT_EXIT_FIELDS = { ...LEAF_EXIT_FIELDS, route: ["route"] }
const badExit = (exit, allowRoute = false) => {
  const fields = allowRoute ? SLOT_EXIT_FIELDS : LEAF_EXIT_FIELDS
  return !exit || !fields[exit.kind] || Object.keys(exit).some((k) => k !== "kind" && !fields[exit.kind].includes(k)) || fields[exit.kind].some((k) => !exit[k])
}

/** Whether two Exits are one: the same arm on the same item. */
const sameExit = (a, b) => a?.kind === b?.kind && a.server === b.server && a.group === b.group && a.source === b.source && a.route === b.route

const running = (exit, catalogue = undefined) => {
  if (exit.kind === "direct") return { status: "direct", downReason: null, server: null, appliedServer: null, applied: { kind: "direct" } }
  if (exit.kind === "block") return { status: "block", downReason: null, server: null, appliedServer: null, applied: { kind: "block" } }
  if (exit.kind === "server" && catalogue) {
    const target = catalogue.find((l) => l.id === exit.server)
    if (target?.health?.verdict === "failed") {
      return { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, applied: { kind: "down", reason: "confirmedDead" } }
    }
  }
  return { status: "serving", downReason: null, server: exit.server ?? "l-ams", appliedServer: exit.server ?? "l-ams", applied: { kind: "up", server: exit.server ?? "l-ams" } }
}

/** One rule of a slot as Go sends it, running on its Exit: `rest` changes any of it. */
export const ruleView = (id, exit, rest = {}, catalogue = undefined) => {
  const { status, downReason, server, appliedServer, applied } = running(exit, catalogue)
  return { id, exit, status, downReason, server, appliedServer, applied, leavingBy: null, pending: false, entriesPending: false, ...rest }
}

/** How traffic comes into a slot when nothing says otherwise: UniFi's VPN Client. */
export const VPN_CLIENT = { kind: "vpnClient" }
/** The gateway's interface the fake has, and Go's page daemon too: the LAN bridge, which UniFi gives no name here. */
export const BR0 = { name: "br0", address: "192.168.1.1", prefix: "192.168.1.0/24", ipv6: false }

/** A slot running on what was asked of it, taking traffic in by `input.ingress` (a VPN Client unless it says), as a view holds it: a
 * proxy's password never. Only a VPN Client has UniFi's side and a tunnel's network. On a route (`exit.kind === "route"`) its default
 * and rules are the route's in `routes`, or `input.default` and `input.rules`, each a stored rule or a rule view. */
export const slotView = (id, version, input, routes = undefined, catalogue = undefined) => {
  const route = input.exit?.kind === "route" ? routes?.get(input.exit.route) : undefined
  const leafExit = input.default ?? route?.default ?? input.exit
  const { applied, ...now } = running(leafExit, catalogue)
  const rawRules = input.rules ?? route?.rules ?? []
  const rules = rawRules.map((r) => (r.status ? r : ruleView(r.id, r.exit, {}, catalogue)))
  const { password: _password, ...ingress } = input.ingress ?? VPN_CLIENT
  const client = ingress.kind === "vpnClient"
  return {
    createdAt: new Date(wall()).toISOString(), id, version, ingressApplying: false, name: input.name, exit: input.exit, revert: input.revert ?? null, ...now, leavingBy: null, pending: false,
    runtime: { phase: "ready", applied, networkId: client ? "n1" : null, networkEstablished: client || isSmartDns(ingress), errorCode: null }, ingress,
    ...(client ? { unifi: { name: input.name, interface: "pxa1", known: true, client: "present", routes: [], trouble: null } } : {}), backups: ["l-fra"], rules,
  }
}

/** A slot's UniFi side renamed, while it has one. */
const unifiNamed = (slot, name) => (slot.unifi ? { unifi: { ...slot.unifi, name } } : {})

/** A slot after a change: what UniFi holds for it stays, as it does on the gateway, and so does how traffic comes in unless the change
 * says. */
const revised = (existing, id, version, input, routes = undefined, catalogue = undefined) => {
  const next = slotView(id, version, { ...input, ingress: input.ingress ?? existing?.ingress }, routes, catalogue)
  if (existing) next.createdAt = existing.createdAt
  return existing ? { ...next, runtime: { ...existing.runtime, applied: next.runtime.applied }, ...unifiNamed(existing, input.name) } : next
}

const AURORA_GROUP = "all-aurora"

const slotInput = (name) => ({ name, exit: { kind: "group", group: AURORA_GROUP } })

/** Stands in for Go's order: by score, lowest first, a server with no score last. */
export const ranked = (ids, catalogue) => ids.toSorted((a, b) => (catalogue.find((l) => l.id === a)?.health.score ?? Infinity) - (catalogue.find((l) => l.id === b)?.health.score ?? Infinity))

/** A source as Go sends it whenever its servers may have changed: `order` its present servers Xray can run by rank,
 * `firstChoice` rank 1. */
const ordered = (sub, catalogue) => {
  const present = catalogue.filter((l) => l.source === sub.id && l.presence === "present")
  const usable = present.filter((l) => l.supported).map((l) => l.id)
  const order = ranked(usable, catalogue)
  return { ...sub, resolved: usable, order, firstChoice: order[0] ?? null }
}

/** The default catalogue: by score Frankfurt, Amsterdam, Paris, so a group's order is neither config nor name order. */
const auroraServers = () => [server("l-ams", "Amsterdam", "NL", 15), server("l-fra", "Frankfurt", "DE", 9), server("l-par", "Paris", "FR", 19)]

/** A route that uses something, or a direct slot by the slot's id. */
const asUsage = (use) => (typeof use === "string" ? { kind: "slot", slot: use } : use)

/** A group as Go sends it, over `catalogue`: `resolved` what its rule holds there with its `ticked`, `order` those by rank,
 * `firstChoice` rank 1. */
export const groupView = (id, revision, input, usedBy = [], catalogue = auroraServers(), reads = undefined) => {
  const ticked = (input.ticked ?? []).toSorted()
  const members = { ...input.members, box: input.members.box ?? null }
  const resolved = resolvedBy(members, ticked, catalogue, reads)
  const order = ranked(resolved, catalogue)
  return { id, revision, name: input.name, members, ticked, resolved, usedBy: usedBy.map(asUsage), moves7d: 0, firstChoice: order[0] ?? null, order }
}

const auroraGroup = (usedBy) => groupView(AURORA_GROUP, 1, { name: "All Aurora", members: { sources: { not: false, values: ["aurora"] }, countries: NOT_SET, protocols: NOT_SET, include: "", exclude: "", box: null } }, usedBy)

const SETTINGS = { analyticsRetentionDays: 30, checkForUpdates: true, releaseCandidates: false }
/** The release's Xray, which the fake runs unless a check says an older one still does. */
export const XRAY = "26.10.31"

const GB = 1024 ** 3
const SIX_HOURS = 21600e3

/** api/analytics/sources from every server's buckets: each source's forced switch-aways and served seconds per bucket, summed. */
function bySource(buckets, bucketSeconds) {
  const size = bucketSeconds * 1000
  const sums = new Map()
  for (const b of buckets) {
    const start = Math.floor(Date.parse(b.start) / size) * size
    const key = `${start}/${b.source}`
    const sum = sums.get(key) ?? { start, source: b.source, forcedSwitchAways: 0, servedSeconds: 0 }
    sum.forcedSwitchAways += b.forcedSwitchAways
    sum.servedSeconds += b.servedSeconds
    sums.set(key, sum)
  }
  return [...sums.values()].toSorted((a, b) => a.start - b.start || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0))
    .map((sum) => ({ ...sum, start: new Date(sum.start).toISOString() }))
}

const down = (s) => ({ ...s, health: { ...s.health, verdict: "failed" } })
const refused = (index, tag, position, code, field) => ({ reason: "refused", index, tag, position, code, field })

/** Servers in each state the Stability column draws, as Aurora's, each with the state it stands for and the daemon's factor for
 * it, which sets the bars. */
export function failureStates(at = wall()) {
  const H = (hours) => new Date(at - hours * 3600e3).toISOString()
  const D = (days) => H(24 * days)
  const base = server("x", "x", null, 40).health
  const quiet = { pingAt: null, pingP50Ms: null, pingP95Ms: null, newConnectionP50Ms: null, newConnectionP95Ms: null, score: null }
  const row = (id, label, cc, ping, state, health) => ({
    state, server: server(id, label, cc, ping, { health: { ...base, ...(ping === null ? quiet : server(id, label, cc, ping).health), ...health } }),
  })
  return [
    row("f-de", "Germany · proxy", "DE", 40, "no failure all week", { factor: 1.04 }),
    row("f-nl", "Netherlands · proxy", "NL", 25, "once all week", { factor: 1.1, incidents7d: 1, lastFailureAt: D(2) }),
    row("f-nl2", "Netherlands · proxy-2", "NL", 27, "twice all week", { factor: 1.2, incidents7d: 2, lastFailureAt: D(4) }),
    row("f-fi", "Finland · proxy", "FI", 38, "four times all week", { factor: 1.5, incidents7d: 4, lastFailureAt: D(1) }),
    row("f-fi2", "Finland · proxy-2", "FI", 44, "nine times all week", { factor: 1.9, incidents7d: 9, lastFailureAt: H(30) }),
    row("f-se", "Sweden · proxy", "SE", 51, "23 times all week", { factor: 3, incidents7d: 23, lastFailureAt: H(2) }),
    row("f-pl", "Poland · proxy", "PL", 33, "new, seen working 7 hours", { factor: 1.2, seenWorking7dMs: 7 * 3600e3, firstSeenAt: H(7.5) }),
    row("f-lt", "Lithuania · proxy", "LT", 36, "new, once in 12 hours", { factor: 1.6, incidents7d: 1, seenWorking7dMs: 12 * 3600e3, firstSeenAt: H(13), lastFailureAt: H(3) }),
    row("f-lv", "Latvia · proxy", "LV", 44, "new, three times in 3 days", { factor: 1.4, incidents7d: 3, seenWorking7dMs: 3 * 864e5, firstSeenAt: D(3.2), lastFailureAt: D(1) }),
    row("f-is", "Iceland · proxy", "IS", 48, "down five days of the week", { factor: 1.3, incidents7d: 1, seenWorking7dMs: 2 * 864e5, firstSeenAt: D(60), lastFailureAt: D(5.1) }),
    row("f-no", "Norway · proxy", "NO", null, "down all week", { factor: 2.5, verdict: "failed", seenWorking7dMs: 0, firstSeenAt: D(60), lastFailureAt: D(11) }),
    row("f-ee", "Estonia · proxy", "EE", null, "never checked", { factor: 1.25, verdict: "unknown", checkedAt: null, current: false, seenWorking7dMs: null, firstSeenAt: H(1) }),
    row("f-ie", "Ireland · proxy", "IE", null, "checked before, not this week", { factor: 1.25, verdict: "unknown", checkedAt: D(9), current: false, seenWorking7dMs: 0, firstSeenAt: D(60), lastFailureAt: D(20) }),
    row("f-dk", "Denmark · proxy", "DK", 70, "over 999", { factor: 8, incidents7d: 1200, lastFailureAt: H(0.2) }),
    row("f-cz", "Czechia · proxy", "CZ", 55, "listed all week, seen working 20 hours", { factor: 1.15, seenWorking7dMs: 20 * 3600e3, firstSeenAt: D(40) }),
    row("f-at", "Austria · proxy", "AT", 58, "not kept for the week yet", { factor: 1.3, incidents7d: 2, seenWorking7dMs: null, lastFailureAt: D(3) }),
  ]
}

/** A source in each state its heading draws, its servers, its week and its refreshes. `week` lists, for days ago from 1 to 6,
 * whether it was in use and its failovers: [daysAgo, used, failovers]. Today is left out, since its first six-hour step may not have
 * begun. */
export function troubledSources(at = wall()) {
  const H = (hours) => new Date(at - hours * 3600e3).toISOString()
  const midnight = (daysAgo) => { const d = new Date(at); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - daysAgo); return d.getTime() }
  /* A six-hour step that starts on the day, so the week counts it there. */
  const stepOn = (daysAgo) => Math.ceil(midnight(daysAgo) / SIX_HOURS) * SIX_HOURS
  const remote = (id, name, { quota = {}, fetch = {}, announcement = "", links = false, ...rest } = {}) => {
    const base = source(1)
    return {
      ...base, id, name, nameSet: true, firstChoice: null, order: [], stored: 0, addedAt: H(24 * 60), ...rest,
      origin: {
        ...base.origin, dueAt: H(-3),
        provider: {
          ...base.origin.provider, title: name, announcement, supportUrl: links ? "https://support.example/help" : "", profileUrl: links ? "https://panel.example/me" : "",
          quota: { upload: null, download: null, limit: null, expires: null, refills: null, observedAt: H(1), ...quota },
        },
        fetch: { checkedAt: H(0.4), updatedAt: H(26), failures: 0, failureCode: null, ...fetch },
      },
    }
  }
  /** A source's servers, each its own config's unless `config` names the config it shares with its `tag`. */
  const on = (id, list) => list.map(({ config, tag = "", ...s }, i) => {
    const home = `${id}-${config ?? i}`
    return { ...s, id: `${id}-${i}`, source: id, home, name: { remarks: s.label, tag: tag || null }, label: tag ? `${s.label} · ${tag}` : s.label, seen: [{ config: s.label, configKey: home, tag, position: tag === "backup" ? 2 : 1 }] }
  })
  const three = () => [server("x", "Amsterdam", "NL", 15), server("x", "Frankfurt", "DE", 9), server("x", "Paris", "FR", 19)]
  const states = [
    { source: remote("steady", "Steady", { links: true, announcement: "Maintenance on Sunday night, 02:00 to 04:00 UTC. Servers in Frankfurt may drop for a few minutes.",
      quota: { upload: 2 * GB, download: 18 * GB, limit: 100 * GB, expires: H(-24 * 40), refills: H(-24 * 10) },
      feed: { configs: [{ key: "steady-0", place: 1, name: "Amsterdam", servers: 1, skipped: [] }, { key: "steady-1", place: 2, name: "Frankfurt", servers: 2, skipped: [refused(3, "wg", 3, "unsupported_protocol", "wireguard")] },
        { key: null, place: 3, name: "Warsaw", servers: 0, skipped: [refused(1, "proxy", 1, "insecure_tls", "allowInsecure")] }] },
      diagnostics: [{ entry: 3, code: "unsupported_protocol", field: "wireguard" }, { entry: 4, code: "insecure_tls", field: "allowInsecure" }, { entry: 9, code: "malformed_entry", field: "" }], moves7d: 2 }),
      servers: [server("x", "Amsterdam", "NL", 15), server("x", "Frankfurt", "DE", 9, { config: 1, tag: "proxy" }), server("x", "Frankfurt", "DE", 11, { config: 1, tag: "backup" })], week: [[1, true, 1], [2, true, 1], [3, true, 0], [4, true, 0], [5, true, 0]] },
    { source: remote("soon", "Soon", { quota: { upload: 1 * GB, download: 94 * GB, limit: 100 * GB, expires: H(-24 * 3) }, fetch: { failures: 3, failureCode: "http_503", checkedAt: H(0.2) }, moves7d: 9 }),
      servers: [three()[0], down(three()[1]), down(three()[2])], week: [[1, true, 3], [2, true, 2], [3, true, 4], [4, true, 0], [5, true, 0], [6, true, 0]] },
    { source: remote("expired", "Northwind Networks Premium Unlimited (Europe, North America and Asia-Pacific), Family Plan with six devices, renewed every year", {
      quota: { download: 200 * GB, limit: 100 * GB, expires: H(48) }, moves7d: 25 }),
      servers: three().map(down), week: [[1, true, 7], [2, true, 9], [3, true, 4], [4, true, 5]] },
    { source: remote("limit", "Limit", { quota: { upload: 10 * GB, download: 95 * GB, limit: 100 * GB, expires: H(-24 * 30), refills: H(-24 * 6), observedAt: H(24 * 3) }, fetch: { failures: 1, failureCode: "http_404", checkedAt: H(0.1) } }),
      servers: three(), week: [[1, true, 0], [3, true, 0]] },
    { source: remote("stale", "Stale", { quota: { upload: 10 * GB, download: 90 * GB, limit: 100 * GB, expires: H(-24 * 40), refills: H(24), observedAt: H(72) } }),
      servers: three(), week: [[1, true, 0], [2, true, 0], [3, true, 0], [4, true, 0], [5, true, 0], [6, true, 0]] },
    { source: remote("unlimited", "Unlimited", { quota: { download: 12 * GB, limit: 0, expires: H(-24 * 800), observedAt: H(50) }, addedAt: H(48) }),
      servers: three(), week: [[1, true, 0]] },
    { source: remote("unreported", "Unreported", { quota: { observedAt: null }, addedAt: new Date(Math.max(midnight(0), at - 3600e3)).toISOString() }), servers: three(), week: [] },
    { source: remote("new", "New", { fetch: { checkedAt: null, updatedAt: null }, quota: { observedAt: null } }), servers: [], week: [] },
    { source: remote("broken", "Broken", { fetch: { checkedAt: H(0.1), updatedAt: null, failures: 2, failureCode: "timeout" }, quota: { observedAt: null } }), servers: [], week: [] },
    { source: { ...source(1), id: "pasted", name: "Pasted", nameSet: true, origin: { kind: "manual" }, firstChoice: null, order: [], stored: 0, addedAt: H(24 * 9) }, servers: [], week: [] },
  ]
  const servers = states.flatMap((st) => on(st.source.id, st.servers))
  const refreshes = new Map(states.map(({ source: sub }) => {
    const failing = sub.origin.kind === "remote" ? sub.origin.fetch.failures : 0
    const failed = (i) => ({ at: H(i + 0.1), outcome: "failed", failureCode: sub.origin.fetch.failureCode, wanExcluded: false, added: 0, changed: 0, missing: 0 })
    return [sub.id, [...Array.from({ length: failing }, (_, i) => failed(i)), ...(sub.origin.kind === "remote" && sub.origin.fetch.updatedAt ? [{ at: H(6), outcome: "unchanged", failureCode: null, wanExcluded: false, added: 0, changed: 0, missing: 0 }] : [])]]
  }))
  const buckets = states.flatMap(({ source: sub, week }) => week.flatMap(([daysAgo, used, failovers]) => {
    const lineage = servers.find((s) => s.source === sub.id)?.id
    if (!lineage) return []
    const start = stepOn(daysAgo)
    const half = Math.ceil(failovers / 2)
    return [
      { start, servedSeconds: used ? 3 * 3600 : 0, forced: half },
      { start: start + SIX_HOURS, servedSeconds: used ? 3600 : 0, forced: failovers - half },
    ].filter((b) => b.start <= at).map((b) => ({
      start: new Date(b.start).toISOString(), source: sub.id, lineage, country: "NL", uploaded: 0, downloaded: 0, probeSuccesses: 0, probeAttempts: 0, wanExcluded: 0, unknown: 0,
      pingMedianMs: null, pingP95Ms: null, newConnectionMedianMs: null, forcedSwitchAways: b.forced, servedSeconds: b.servedSeconds, incidents: b.forced, managementTrafficIncluded: false,
    }))
  }))
  const analytics = (from, to, _bucket, lineages = [], sources = []) => buckets.filter((b) => Date.parse(b.start) >= from && Date.parse(b.start) < to
    && (lineages.length === 0 || lineages.includes(b.lineage)) && (sources.length === 0 || sources.includes(b.source)))
  return { sources: states.map((st) => ({ ...st.source, stored: st.servers.length })), servers, refreshes, analytics, ids: states.map((st) => st.source.id) }
}

const noVpnClients = { known: false, limit: 8, foreign: [] }

/** The statuses nginx's add_header acts on, with no `always`. */
const HANDED_OUT = [200, 201, 204, 206, 301, 302, 303, 304, 307, 308]
export const UNIFI_FORBIDDEN = JSON.stringify({ error: { code: 403, message: "Forbidden" } })

/** UniFi's login and nginx behavior as measured on a gateway: a PUT, POST or DELETE whose X-Csrf-Token isn't
 * the session's `token` gets UniFi's 403 before the daemon. An answer to a request that carried none hands the token out
 * in X-Csrf-Token. The hook clears X-Csrf-Token, so the daemon never sees it. Returns false once it has answered. */
export function unifiLogin(token, req, res) {
  const provided = req.headers["x-csrf-token"]
  delete req.headers["x-csrf-token"]
  if (provided !== token && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    res.writeHead(403, { "Content-Type": "application/json" })
    res.end(UNIFI_FORBIDDEN)
    return false
  }
  if (provided === undefined) {
    const writeHead = res.writeHead.bind(res)
    res.writeHead = (code, headers = {}) => writeHead(code, HANDED_OUT.includes(code) ? { ...headers, "X-Csrf-Token": token } : headers)
  }
  return true
}

/** Go's fetchFailureDetail. */
const FETCH_DETAIL = { timeout: "Request timed out", network: "Could not connect", address_blocked: "Private address blocked", redirect_refused: "Redirect to plain HTTP refused",
  too_many_redirects: "Too many redirects", bad_encoding: "Unsupported content encoding", invalid_location: "Must start with https://" }
/** As Go's fetchRefusal: a read a write needed that failed, by why, never quoting the URL. `missing` names the tags a bundle lacked. */
const fetchRefusal = (code, missing = []) => {
  const invalid = (reason, message, rest = {}) => ({ status: 422, kind: "validation", reason, message, failure: code, ...rest })
  switch (code) {
    case "too_large": return invalid("tooLarge", "The rule list is too large.")
    case "too_many_entries": return invalid("tooManyEntries", "The rule list has too many entries.")
    case "no_usable_entries": return invalid("noUsableEntries", "No domains or IPv4 addresses were found.")
    case "unknown_format": case "malformed": return invalid("unsupportedFormat", "That file isn't a rule list the gateway can read.")
    case "format_changed": return invalid("formatChanged", "That URL holds something else now. Inspect it again.")
    case "missing_tag": return invalid("missingTag", "Some tags aren't in the bundle.", missing.length > 0 ? { detail: missing.join(", ") } : {})
    case "budget_exceeded": return invalid("budgetExceeded", "The routes together would match more than the gateway has room for.")
    case "deeplink_not_supported": return { ...DEEPLINK, failure: code }
  }
  const detail = code.startsWith("http_") ? `HTTP ${code.slice(5)}` : FETCH_DETAIL[code] ?? "Fetch failed"
  return invalid("fetchFailed", `${detail}.`, { detail })
}

const sourceRefusal = (reason, message, rest = {}) => ({ status: 422, kind: "validation", reason, message, ...rest })
/** As Go's checkRefused: why a source's new URL can't be read. */
const urlReadRefusal = (failure) => {
  switch (failure) {
    case "no_usable_entries": return sourceRefusal("noUsableServers", "That URL lists no server this gateway can use.", { failure })
    case "too_large": return sourceRefusal("tooLarge", "That subscription is too large.", { failure })
    case "too_many_entries": return sourceRefusal("subscriptionLimit", "That subscription lists too many servers.", { failure })
    case "unknown_format": case "malformed": return sourceRefusal("unreadableText", "That URL isn't a subscription this gateway can read.", { failure })
  }
  return fetchRefusal(failure)
}
const REVIEW_EXPIRED = { status: 409, kind: "conflict", reason: "reviewExpired", message: "That review no longer applies. Save again to check the URL." }
/** Go's reviewLife and maxReviews. */
const REVIEW_MS = 10 * 60_000
const MAX_REVIEWS = 8
const DEFAULT_AGENT = "Happ/3.0.0"
/** As Go's checkUserAgent. */
const agentRefusal = (agent) => (agent.length > 200 || [...agent].some((c) => c < " " || c === "\x7f") ? sourceRefusal("badUserAgent", "A User-Agent is one line of at most 200 characters.") : null)
/** As Go's parsePutSource: what refuses a source's origin as sent, before anything stored is read. */
const originRefusal = ({ kind, url, userAgent, refreshEverySeconds, text }) => {
  if (kind === "manual") return text === null ? null : textRefusal(readPasted(text))
  if (kind !== "remote") return sourceRefusal("malformed", "A source is either a URL or pasted text.")
  if (refreshEverySeconds < 0) return sourceRefusal("badRefresh", "Refresh interval can't be negative.")
  return agentRefusal(userAgent) ?? (url !== null && canonicalUrl(url) === null ? sourceRefusal("notHttps", "The source URL must be an https address with no user info.") : null)
}

/** The routes that take the CSRF check and no key, so their answers are never replayed and name no revision. */
const UNKEYED = ["api/unifi/refresh", "api/groups/preview", "api/update/check", "api/update", "api/lists/inspect", "api/match", "api/host/restart-os", "api/activity/recording/start", "api/activity/recording/stop", "api/activity/recording/clear", "api/activity/recording/end"]
/** A slot's Close active sessions, unkeyed as well: its id in the path. */
const CLOSE_FLOWS = /^api\/slots\/([^/]+)\/close-flows$/
/** A check of Network routing's, unkeyed, and what it saw. */
const DNS_PROBE = /^api\/slots\/([^/]+)\/dns-probe$/
const DNS_PROBE_RESULT = /^api\/slots\/([^/]+)\/dns-probe\/([^/]+)$/
const isUnkeyed = (rel) => UNKEYED.includes(rel) || CLOSE_FLOWS.test(rel) || DNS_PROBE.test(rel)
/** Go's dnsProbeTTL. */
const DNS_PROBE_MS = 2 * 60_000
const DNS_PROBE_LIMIT = 64

/** The Gateway services exit's id, a slot's that no slot may take, and the name its runtime row carries. */
const GATEWAY = "gateway"
const GATEWAY_NAME = "Gateway services"
const NO_SCOPE = { protect: false, drive: false, access: false, talk: false, connect: false }
const GATEWAY_INPUT = { enabled: "*bool", exit: { pointer: EXIT }, scope: { pointer: { protect: "bool", drive: "bool", access: "bool", talk: "bool", connect: "bool" } } }
const FEATURES = ["base", "policyRouting", "network", "vpnClient", "gateway"]
/** As Go's hostcap.Report on the wire: each feature supported unless `raw` says otherwise, a false `indeterminate` left out. */
const normalizeCapabilities = ({ kernel, iptablesBackend, ...features } = {}) => ({
  ...(kernel && { kernel }),
  ...(iptablesBackend && { iptablesBackend }),
  ...Object.fromEntries(FEATURES.map((name) => {
    const { supported = true, indeterminate = false, missing = [] } = features[name] ?? {}
    return [name, { supported, ...(indeterminate && { indeterminate }), ...(missing.length > 0 && { missing: [...missing] }) }]
  })),
})

export const ALL_CAPABILITIES = normalizeCapabilities()

/** The feature each kind of slot needs, and what Go's refusal calls it. A listener needs none. */
const NEEDS = { smartDns: ["network", "Network connections"], vpnClient: ["vpnClient", "VPN Client connections"], gateway: ["gateway", "the UniFi OS exit"] }
/** As Go's storageMessages. */
const STORAGE_MESSAGES = {
  readOnly: "The gateway's storage is read-only, so nothing can be saved.",
  full: "The gateway's storage is full, so nothing can be saved.",
  failing: "The gateway's storage is failing, so nothing can be saved.",
}
/** Go's refusals of a state the fake has no other way into, for its `refuses`. */
const REFUSED_BY_STATE = {
  lifecycleRunning: { status: 409, kind: "capacity", message: "Another install, upgrade or uninstall is running." },
  mixedFormats: { status: 422, kind: "validation", message: "These servers can't be shown as one text. Edit them one at a time." },
  notSaved: { status: 503, kind: "retryable", message: "The gateway couldn't save that. Try again." },
  probeUnfinished: { status: 503, kind: "retryable", message: "The probe didn't finish. Try again." },
}
const NO_KEY = { status: 409, kind: "conflict", reason: "noKey", message: "Add a UniFi Network API key in Settings before creating a VPN Client." }

/** As Go's refuseUnsupported: why the host can't run a kind of slot, or null where it can or its probe couldn't tell. */
const unsupportedRefusal = (capabilities, kind) => {
  if (!(kind in NEEDS)) return null
  const [feature, what] = NEEDS[kind]
  const { supported, indeterminate, missing = [] } = capabilities[feature]
  if (supported || indeterminate) return null
  const detail = missing.join(", ")
  return { status: 422, kind: "unsupported", reason: "unsupported", message: `This console doesn't support ${what}${detail && ` (missing ${detail})`}.`, ...(detail && { detail }) }
}

/** The gateway as the fake has it, its Gateway services slot off: Protect and Access installed, unifi-core.service loaded (`core`) with
 * its group (`group`), its drop-in not in place, and the LAN bridge alone to listen on. */
export const gatewayHost = (rest = {}) => ({
  row: null, available: { ...NO_SCOPE, protect: true, access: true }, core: true, group: true, placed: false, live: false, retired: 0, restarts: 0, interfaces: [BR0],
  ...rest,
  capabilities: normalizeCapabilities(rest.capabilities),
})
/** The Gateway services slot's row, at `version`, on `exit` and taking `scope`'s apps. */
export const gatewayRow = (version, exit, scope = NO_SCOPE, rest = {}) => ({ ...slotView(GATEWAY, version, { name: GATEWAY_NAME, exit, ingress: { kind: "gateway", scope } }), ...rest })

const RELEASES = "https://example.test/OWNER/sidegate/releases"
const DAY = 24 * 3600e3

/** Numbers the catalogues the fake holds, from a random start, as Go numbers its domain.Catalogue instances. */
let catalogues = Math.floor(Math.random() * 2 ** 32)
/** Go's server page cap. */
const MAX_SERVER_PAGE = LIMITS.maxServerPage
/** A server page's cursor, as opaque as Go's: the catalogue it read, then the last ID it gave. */
const serverCursor = (instance, last) => btoa(String.fromCharCode(...UTF8.encode(`${instance}:${last}`))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
/** A cursor's catalogue and ID, or null for one the fake never gave. */
function readServerCursor(cursor) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))
    const match = /^(\d+):(.+)$/s.exec(text)
    return match ? { instance: Number(match[1]), after: match[2] } : null
  } catch {
    return null
  }
}

/** As Go's validateID: what refuses an ID of a new `noun`, and of a slot any write names, or null. */
const idRefusal = (id, noun) => (/^[a-zA-Z0-9_-]{1,32}$/.test(id) ? null
  : { status: 422, kind: "validation", reason: "badId", message: `A ${noun} ID is 1 to 32 letters, digits, dashes and underscores.` })
/** As Go's validateSlotID: no write to a slot reaches the Gateway services exit. */
const slotIdRefusal = (id) => (id === GATEWAY ? { status: 422, kind: "validation", reason: "reservedId", message: "The ID gateway is the Gateway services exit's." } : idRefusal(id, "slot"))
const CLIENTS_FULL = { status: 409, kind: "capacity", reason: "clientsFull", message: "Every VPN Client UniFi allows is in use." }
/** As Go's admitName: what refuses a connection's, a route's or a list's new name, or null. */
const nameRefusal = (name) => {
  const kept = name.trim()
  const refused = (reason, message) => ({ status: 422, kind: "validation", reason, message })
  if (kept === "") return refused("nameMissing", "A name can't be blank.")
  if ([...kept].length > LIMITS.maxNameLength) return refused("nameTooLong", `A name is at most ${LIMITS.maxNameLength} characters.`)
  return /\p{Cc}/u.test(kept) ? refused("badName", "A name can't hold a control character.") : null
}

/** Pure in-memory fake daemon core. Serves both the Node HTTP test server and the browser static demo. */
export function createFakeDaemon({ base = "/sidegate/", serveStatic = null, recordLog = true } = {}) {
  let s
  /** Each open change stream, and the timer of its next keepalive. */
  const sse = new Map()
  const awaitQuiet = (res) => {
    clearTimeout(sse.get(res))
    const timer = setTimeout(() => { res.write("event: keepalive\ndata: {}\n\n"); awaitQuiet(res) }, s.keepaliveMs)
    timer.unref?.()
    sse.set(res, timer)
  }
  const dropStreams = () => {
    for (const [res, timer] of sse) {
      clearTimeout(timer)
      res.destroy?.()
    }
    sse.clear()
  }
  const reset = () => {
    for (const hold of Object.values(s?.readHolds ?? {})) hold.release()
    dropStreams()
    const catalogue = auroraServers()
    s = {
      token: "token-1", stopped: false, sessionFails: 0, writeFails: 0, eventsFail: 0, badShape: false, cursor: 100, revision: 41,
      /* Each list set as the catalogue is another instance, as each catalogue Go builds is, and a server page's cursor names the one
       * it read. Go keeps a Test's health apart from its catalogue, so the probe writes `lineages` alone. */
      lineages: catalogue, catalogueInstance: ++catalogues,
      get catalogue() { return this.lineages },
      set catalogue(list) { this.lineages = list; this.catalogueInstance = ++catalogues },
      slots: new Map([["eu", slotView("eu", 3, slotInput("EU"))]]),
      /** What the runtime reports of each Network routing over a healthy one, by slot: a patch of every bridge's facts, and in
       * `bridges` one of each bridge's own over it. */
      smartDns: new Map(),
      /** The error each bridge of a proxy or forward fails with, by slot, then bridge. */
      listeners: new Map(),
      /** The ordinal each LAN slot was allocated, which sets Network routing's ports. One seeded takes its own when it is first asked for. */
      ordinals: new Map(),
      /** Each check by its nonce, and the address each family's query of one comes from, alone or as `{ bridge, clientIP }`, its
       * first bridge that hears it unless it says: null for a family the browser's lookup never reaches the gateway over. */
      dnsProbes: new Map(),
      dnsHits: { ipv4: "192.168.1.23", ipv6: null },
      /** Each proxy slot's password, which no view holds. */
      passwords: new Map(),
      /** The Gateway services exit: its row while on, a slot's with its scope, and what the gateway's own read says of its tiers
       * and unifi-core's drop-in (`placed`, loaded with it, and `live`, unifi-core restarted into its group). */
      gateway: gatewayHost(),
      groups: new Map([[AURORA_GROUP, auroraGroup(["eu"])]]),
      /** Routes as stored, inline entries in the core's syntax. */
      routes: new Map(),
      writes: new Map(),
      deletedAt: new Map(),
      sources: new Map([["aurora", ordered(source(1), catalogue)]]),
      secrets: new Map([["aurora", { url: "https://aurora.example/sub" }]]),
      /** What a source's new URL answers, by URL: `{ servers }`, a list of `server(…)`, `{ failure }`, a fetch's code, or `{ ended: true }`,
       * an ended subscription. Any other new URL lists what its source has. */
      sourceReads: new Map(),
      /** Each new URL's read a write was refused for the uses it would leave with no server, by its confirmation. */
      sourceReviews: new Map(),
      /** Each source's refreshes, newest first, a write of pasted servers among them. */
      refreshes: new Map(),
      /** Each pasted source's servers, in its order: the server's id, and what `readPasted` says of it. */
      pastedItems: new Map(),
      /** Each pasted source's servers a whole paste dropped, missing now: a later paste or Add of one brings it back under its id. */
      pastedDropped: new Map(),
      pastedSeq: 0,
      configSeq: 0,
      /** Lists as stored: pasted text with its text, a feed with its URL, catalog and profile, each with its slices. */
      lists: new Map(),
      /** All servers' own: its forced moves. */
      builtIn: { moves7d: 0 },
      /** Why every read of a feed's URL fails, a failure code, or null. */
      listFetchAnswer: null,
      /** What a URL that holds one list holds, as Go's page daemon reads every such URL. */
      listFetchEntries: { domains: ["domain:example.com"], ips: ["192.0.2.0/24"], skipped: skips() },
      /** Bundles of tagged lists by URL, beside the geosite.dat and geoip.dat any URL names by its file. */
      listBundles: new Map(),
      /** Routing profiles by URL, as Go's inspection gives each. */
      listProfiles: new Map(),
      /** How long a read of a feed's URL takes, an inspection's or a write's. */
      listFetchMs: 0,
      settings: { ...SETTINGS, revision: 5 },
      /** How far the daemon's clock runs ahead of the wall's, which `elapse` moves on. */
      clockSkew: 0,
      /** How long a change stream is quiet before its next keepalive. */
      keepaliveMs: 15_000,
      switches: [],
      /** GET /api/replaced: servers a refresh kept across a changed connection. */
      replaced: [],
      wan: "up",
      vpnClients: noVpnClients,
      hostname: "gateway",
      unifiTrouble: null,
      /** What keeps the disk from taking a write, `{ kind, since }`, which refuses every one, or null. */
      storageFault: null,
      unifiClients: CLIENTS.clients,
      /** When UniFi last answered the key, or null since a start until it does. */
      unifiAcceptedAt: new Date(wall() - 60e3).toISOString(),
      /** How UniFi answers a try of a key: null takes it, `keyRefused` or `notAnswering` refuses it. */
      unifiKeyAnswer: null,
      core: { version: XRAY, running: XRAY },
      /** Whether the kernel can redirect IPv6 DNS, on every bridge whose facts (`smartDns`) don't say. */
      smartDnsIpv6Nat: true,
      /** The open flows a recording's sample counts, `{ slot, network, destination, flows }` each and a LAN flow's `clientIP`; they
       * never add a row. */
      activity: { tcpAvailable: true, items: [] },
      /** Whether the gateway's kernel can close single TCP sockets, as every RecordingView says it. */
      tcpDestroyAvailable: true,
      /** Each Close active sessions the daemon took, `{ slot, clientIP }` in order, `clientIP` "" for the whole connection. */
      closedFlows: [],
      /** The traffic recorder, as Go's: one session at most, owned by the SHA of a tab's token. `simulate`, a script of hits, plays
       * the demo's traffic as the daemon's clock runs; `arms` false fails the next Start as an unconfirmed arm does. */
      recorder: { session: null, simulate: null, arms: true, generations: 0 },
      /** GET /api/resources: what sidegated and Xray take of the gateway and what /data holds, as Go's ResourcesView. */
      resources: {
        daemon: { running: true, cpuPercent: 1.4, rssBytes: 37_548_032, uptimeSeconds: 18_240 },
        core: { running: true, cpuPercent: 0.3, rssBytes: 28_413_952, uptimeSeconds: 18_240 },
        host: { cpus: 4, memTotalBytes: 3_221_225_472 },
        storage: { stateDbBytes: 5_749_728, metricsDbBytes: 1_922_136, dataDirBytes: 81_920_000, diskFreeBytes: 12_456_789_012 },
      },
      /** The build api/session names: a release's tag and content name, or a checkout's "dev-…" and null. */
      version: "v0.1.0",
      release: "0123456789ab",
      /** The release the releases address has marked Latest, or null for a 404, and whether it carries another core. */
      latest: "v0.1.0",
      latestRestartsCore: false,
      /** The head of the release candidates' channel, which its own address names, or null for a 404, and whether it carries another core. */
      candidate: null,
      candidateRestartsCore: false,
      /** Why a check learns nothing, when that is no 404, or null. */
      checkFails: null,
      /** What the updater keeps: when the last check began, api/update's `check`, `running`, with when it was pressed, and `last`, and the release a check found.
       * `candidates` is the channel the check was of, and `attemptCandidates` the one the last press was of; left out, the stable releases. */
      update: { startedAt: null, check: { at: null, failure: null }, found: null, running: null, pressedAt: null, last: null },
      /** Milliseconds a GET of a path waits before it is answered, so a check can see what the page shows meanwhile. */
      /** UniFi's CSRF token while the fake plays UniFi's login in front of it, or null. */
      unifi: null,
      readDelay: {},
      /** The GETs of a path wait on `held` before they are answered, from `holdReads` until its release. */
      readHolds: {},
      /** Whether an Exit write's move waits for `readback` before the runtime shows it. */
      holdReadback: false,
      /** How many more GETs of a path answer 502, as the gateway's nginx does while the daemon won't answer it. */
      readFails: {},
      /** Why a request is refused, by its method and path: a reason of `REFUSED_BY_STATE`. */
      refuses: {},
      /** Whether reads of the analytics fail, as a daemon whose metrics store won't answer. */
      analyticsFails: false,
      /** How the daemon reads a name pattern, or undefined for JavaScript's reading. */
      reads: undefined,
      log: [],
    }
  }
  reset()

  /** Every slot with an Exit of its own, the Gateway services exit's row among them while it is on, in ID order, as Go's world.uses. */
  const exitOwners = () => [...s.slots.values(), ...(s.gateway.row ? [s.gateway.row] : [])].toSorted((a, b) => bytewise(a.id, b.id))
  /** A slot's use, or the Gateway services exit's, which names no slot. */
  const usageOf = (slot, revert) => (slot.id === GATEWAY ? { kind: revert ? "gatewayRevert" : "gateway" } : { kind: revert ? "slotRevert" : "slot", slot: slot.id })
  /** The direct slots and routes whose exits or rules hold, in Go's world.referencing order. `holds` is asked of an Exit, and of a
   * rule too for a route's rule. */
  const usedWhere = (holds) => {
    const out = []
    const slots = exitOwners()
    for (const slot of slots) {
      if (slot.exit.kind !== "route" && holds({ exit: slot.exit, rule: null })) out.push(usageOf(slot, false))
    }
    /* As Go's world.reverts: where a timed switch returns counts as a use. */
    for (const slot of slots) {
      if (slot.revert && holds({ exit: slot.revert.exit, rule: null })) out.push(usageOf(slot, true))
    }
    for (const route of [...s.routes.values()].toSorted((a, b) => bytewise(a.id, b.id))) {
      if (holds({ exit: route.default, rule: null })) out.push({ kind: "route", route: route.id, rule: null })
      for (const r of route.rules) {
        if (holds({ exit: r.exit, rule: r })) out.push({ kind: "route", route: route.id, rule: r.id })
      }
    }
    return out
  }
  /** As Go's routeUsedBy: the slots on the route, then those whose timed switch returns to it, each in ID order. */
  const routeUsedBy = (id) => {
    const slots = exitOwners()
    const on = (exit) => exit?.kind === "route" && exit.route === id
    return [...slots.filter((slot) => on(slot.exit)).map((slot) => usageOf(slot, false)), ...slots.filter((slot) => on(slot.revert?.exit)).map((slot) => usageOf(slot, true))]
  }
  /** As Go's listUsedBy: each rule that refers to the list, by its route in ID order. */
  const listUsedBy = (id) => usedWhere(({ rule: r }) => r !== null && r.refs.some((ref) => ref.source === id)).filter((u) => u.kind === "route")
  const leafExitOf = (exit) => (exit?.kind === "route" ? s.routes.get(exit.route)?.default ?? { kind: "direct" } : exit)
  const syncSlotToRoute = (slot, route) => {
    const was = new Map((slot.rules ?? []).map((r) => [r.id, r]))
    const rules = route.rules.map((r) => {
      const old = was.get(r.id)
      if (old && JSON.stringify(old.exit) === JSON.stringify(r.exit)) return old
      const next = ruleView(r.id, r.exit, {}, s.catalogue)
      return s.holdReadback ? { ...next, appliedServer: old?.appliedServer ?? null, applied: old?.applied ?? { kind: "down", reason: "unselected" }, pending: true } : next
    })
    const { applied, ...now } = running(route.default, s.catalogue)
    return { ...slot, ...now, rules, runtime: { ...slot.runtime, applied } }
  }
  /** Every slot on route `id` follows it as it now stands. */
  const syncSlotsOn = (id) => {
    const route = s.routes.get(id)
    for (const [sid, slot] of s.slots) {
      if (slot.exit.kind === "route" && slot.exit.route === id && route) s.slots.set(sid, syncSlotToRoute(slot, route))
    }
    const row = s.gateway.row
    if (row?.exit.kind === "route" && row.exit.route === id && route) s.gateway.row = syncSlotToRoute(row, route)
  }

  /** Every stored slice, as Go's published slices, by source and slice. */
  const allSlices = () => [...s.lists.values()].flatMap((l) => Object.entries(l.slices).map(([name, sl]) => ({ source: l.id, slice: name, ...sl })))
    .toSorted((a, b) => bytewise(a.source, b.source) || bytewise(a.slice, b.slice))
  /** A stored slice, or one a write is loading in `loaded`, by `source\0slice`. */
  const sliceAt = (source, name, loaded = undefined) => loaded?.get(`${source}\0${name}`) ?? s.lists.get(source)?.slices[name]
  /** What a rule matches together: its own entries and every stored slice it refers to, counted as the view counts them. */
  const unionOf = (r, loaded = undefined) => {
    const [domains, ips] = [new Set(r.inline.filter(isDomainEntry)), new Set(r.inline.filter((e) => !isDomainEntry(e)))]
    let [moreDomains, moreIps] = [0, 0]
    for (const ref of r.refs) {
      const sl = sliceAt(ref.source, ref.slice, loaded)
      if (!sl) continue
      if (sl.domainCount === sl.domains.length) sl.domains.forEach((d) => domains.add(d))
      else moreDomains += sl.domainCount
      if (sl.ipCount === sl.ips.length) sl.ips.forEach((d) => ips.add(d))
      else moreIps += sl.ipCount
    }
    return { domains: domains.size + moreDomains, ips: ips.size + moreIps }
  }
  /** As Go's smartDNSView: what an Exit of Network routing takes, names through DNS and IPv4 off Direct, by its default or a rule's IPs. */
  const smartDnsKinds = (exit) => {
    const rules = (exit.kind === "route" ? s.routes.get(exit.route)?.rules ?? [] : []).map((r) => ({ direct: r.exit.kind === "direct", ...unionOf(r) }))
    return { dnsEnabled: rules.some((r) => r.domains > 0), ipEnabled: leafExitOf(exit).kind !== "direct" || rules.some((r) => !r.direct && r.ips > 0) }
  }
  /** A bridge's addresses as Go's bridgeBindings has them, in order, or [] for one the host doesn't have. */
  const addressesOf = (bridge) => s.gateway.interfaces.filter((i) => i.name === bridge).map((i) => i.address)
    .toSorted((a, b) => { const [x, y] = [octetsOf(a), octetsOf(b)]; const at = x.findIndex((o, i) => o !== y[i]); return at < 0 ? 0 : x[at] - y[at] })
  /** A slot's runtime as its bridges' rows leave it: up while one is, and failing with the first one's error once none is. */
  const lanRuntime = (runtime, rows, up) => ({ ...runtime, networkEstablished: up, errorCode: runtime.errorCode ?? (up ? null : rows.find((row) => row.errorCode)?.errorCode ?? null) })
  const refuseUnsupported = (kind) => unsupportedRefusal(s.gateway.capabilities, kind)
  /** As Go's nameTaken: what refuses a slot's new name another slot or a VPN Client made in UniFi has, or null. */
  const slotNameTaken = (id, name) => ([...[...s.slots.values()].filter((slot) => slot.id !== id), ...s.vpnClients.foreign].some((other) => nameKey(other.name) === nameKey(name))
    ? { status: 422, kind: "validation", reason: "nameTaken", message: "That name is already in use." } : null)
  const clientsFull = () => s.vpnClients.known && s.vpnClients.foreign.length + [...s.slots.values()].filter((slot) => slot.ingress.kind === "vpnClient").length >= s.vpnClients.limit
  /** A saved slot the host can't run, as Go sends it: closed, with nothing applied. Policy still says its status and server. */
  const closedOut = (slot) => ({
    ...slot, appliedServer: null, rules: slot.rules.map((rule) => ({ ...rule, appliedServer: null })),
    runtime: { ...slot.runtime, phase: "closed", applied: { kind: "down", reason: "unselected" }, networkEstablished: false, errorCode: "unsupported" },
  })
  /** Network routing the host can't run: what it would take and where, none of it in place. */
  const closedSmartDns = (slot) => {
    const none = { dnsReady: false, proxyReady: false, ipv6Nat: false, ipv6Redirect: false, ipv6Blocked: false, contentFiltering: false }
    const bridges = slot.ingress.interfaces.map((bridge) => ({
      bridge, addresses: addressesOf(bridge), ...none, ipv6Bridge: s.gateway.interfaces.some((i) => i.name === bridge && i.ipv6), ipv4Probe: null, ipv6Probe: null,
    }))
    return { ...smartDnsKinds(slot.exit), ...none, ipv6Bridge: bridges.some((row) => row.ipv6Bridge), bridges }
  }
  /** A slot as Go sends it: a listener's with a row to each bridge, and Network routing's with its status, a row to each bridge and
   * the whole of them, which follows its bridges, its allow list, its Exit and what the runtime reports, its DNS facts only while its
   * route holds a domain. A default off Direct blocks the whole bridge's IPv6. Only a view holds its last checks: a write's receipt
   * leaves them null. An error of the slot's own is each bridge's. */
  const slotOut = (slot, probes = false) => {
    if (refuseUnsupported(slot.ingress.kind)) return { ...closedOut(slot), ...(isSmartDns(slot.ingress) && { smartDns: closedSmartDns(slot) }) }
    const failing = (bridge, own) => slot.runtime.errorCode ?? own ?? (addressesOf(bridge).length === 0 ? "interface_down" : undefined)
    if (isListener(slot.ingress)) {
      const endpoints = slot.ingress.interfaces.map((bridge) => {
        const errorCode = failing(bridge, s.listeners.get(slot.id)?.[bridge])
        return { bridge, addresses: addressesOf(bridge), ready: errorCode === undefined, ...(errorCode !== undefined && { errorCode }) }
      })
      return { ...slot, runtime: lanRuntime(slot.runtime, endpoints, endpoints.some((row) => row.ready)), endpoints }
    }
    if (!isSmartDns(slot.ingress)) return slot
    const { interfaces, allow } = slot.ingress
    const { bridges: own = {}, ...shared } = s.smartDns.get(slot.id) ?? {}
    const kinds = smartDnsKinds(slot.exit)
    const blocks = leafExitOf(slot.exit).kind !== "direct" && allow.length === 0
    const bridges = interfaces.map((bridge) => {
      const facts = { dnsReady: true, proxyReady: true, ipv6Bridge: s.gateway.interfaces.some((i) => i.name === bridge && i.ipv6), ipv6Nat: s.smartDnsIpv6Nat, contentFiltering: false, ipv4Probe: null, ipv6Probe: null, ...shared, ...own[bridge] }
      const errorCode = failing(bridge, facts.errorCode)
      const dnsReady = facts.dnsReady && errorCode === undefined
      return {
        bridge, addresses: addressesOf(bridge), dnsReady, proxyReady: facts.proxyReady && errorCode === undefined, ipv6Bridge: facts.ipv6Bridge, ipv6Nat: facts.ipv6Nat,
        ipv6Redirect: kinds.dnsEnabled && dnsReady && facts.ipv6Bridge && facts.ipv6Nat && allow.length === 0, ipv6Blocked: facts.ipv6Blocked ?? (dnsReady && blocks),
        contentFiltering: kinds.dnsEnabled && facts.contentFiltering, ...(errorCode !== undefined && { errorCode }),
        ipv4Probe: probes && kinds.dnsEnabled ? facts.ipv4Probe : null, ipv6Probe: probes && kinds.dnsEnabled ? facts.ipv6Probe : null,
      }
    })
    const some = (fact) => bridges.some((row) => row[fact])
    const smartDns = {
      ...kinds, dnsReady: some("dnsReady"), proxyReady: some("proxyReady"), ipv6Bridge: some("ipv6Bridge"), ipv6Nat: some("ipv6Nat"),
      ipv6Redirect: some("ipv6Bridge") && bridges.every((row) => !row.ipv6Bridge || row.ipv6Redirect), ipv6Blocked: some("ipv6Blocked"), contentFiltering: some("contentFiltering"),
      bridges,
    }
    return { ...slot, runtime: lanRuntime(slot.runtime, bridges, smartDns.dnsReady), smartDns }
  }
  /** As Go's admitRef: why a route can't newly refer to a slice, or null, adding what a read loads of a bundle's tag to `loaded`. A ref
   * the route had keeps what it stands for. */
  const admitRef = (ref, had, loaded) => {
    const l = s.lists.get(ref.source)
    if (!l) return { status: 422, kind: "validation", reason: "listGone", message: "That list is gone." }
    if (!validSlice(l, ref.slice)) return { status: 422, kind: "validation", reason: "badSelection", message: "That list holds nothing of that name." }
    if (had) return null
    const stored = l.slices[ref.slice]
    const empty = { status: 422, kind: "validation", reason: "sliceEmpty", message: "That list has no entries loaded yet." }
    if (l.kind === "feed" && l.holds.kind === "geodat") {
      if (stored?.updatedAt) return null
      if (s.listFetchAnswer) return fetchRefusal(s.listFetchAnswer)
      const tag = l.catalog.find((t) => t.name === ref.slice)
      if (!tag) return fetchRefusal("missing_tag", [ref.slice])
      loaded.set(`${ref.source}\0${ref.slice}`, tagSlice(tag, now()))
      return null
    }
    if (l.kind === "feed" && l.holds.kind === "profile") {
      if (stored?.failure === "missing_upstream") return { status: 422, kind: "validation", reason: "bucketRemoved", message: "That routing profile no longer holds it." }
      return stored ? null : { ...empty, message: "That routing profile holds none of it." }
    }
    return !stored || stored.domainCount + stored.ipCount === 0 ? empty : null
  }
  /** As Go's stageSlices: every slice no rule stands for any more goes, a bundle's tag and a profile's cell its profile dropped. */
  const collectSlices = () => {
    const used = new Set([...s.routes.values()].flatMap((r) => r.rules.flatMap((x) => x.refs.map((ref) => `${ref.source}\0${ref.slice}`))))
    for (const l of s.lists.values()) {
      if (l.kind !== "feed") continue
      const kept = Object.entries(l.slices).filter(([name, sl]) => used.has(`${l.id}\0${name}`) || !(l.holds.kind === "geodat" || (l.holds.kind === "profile" && sl.failure === "missing_upstream")))
      if (kept.length !== Object.keys(l.slices).length) s.lists.set(l.id, { ...l, slices: Object.fromEntries(kept) })
    }
  }
  const routeOut = (route) => ({
    id: route.id, revision: route.revision, name: route.name, default: route.default,
    rules: route.rules.map((r) => ({ id: r.id, inline: [...r.inline], refs: r.refs.map(({ source, slice: name }) => ({ source, slice: name })), exit: r.exit, ...unionOf(r) })),
    usedBy: routeUsedBy(route.id),
  })
  const sliceOut = (name, sl) => ({ slice: name, domains: sl.domainCount, ips: sl.ipCount, skipped: sl.skipped, updatedAt: sl.updatedAt, failure: sl.failure })
  /** The hosts VPN subscriptions are fetched from, whose providers write a token in the path. */
  const subscriptionHosts = () => new Set([...s.sources.values()].flatMap((x) => (x.origin.kind === "remote" && x.origin.host ? [x.origin.host.replace(/^\[|\]$/g, "").toLowerCase()] : [])))
  /** A list as Go's view has it: a feed's URL as much as it may show. A write's answer, its key's receipt, shows the host alone. */
  const listOut = (l, receipt = false) => {
    const head = { kind: l.kind, id: l.id, revision: l.revision, name: l.name }
    const slices = Object.entries(l.slices).toSorted(([a], [b]) => bytewise(a, b)).map(([name, sl]) => sliceOut(name, sl))
    if (l.kind === "manual") return { ...head, slices, usedBy: listUsedBy(l.id) }
    const at = canonicalUrl(l.url)
    const [address, hasHidden] = at === null ? ["", true] : receipt ? [at.authority, at.address !== at.authority || at.hasQuery]
      : subscriptionHosts().has(at.host) ? [at.authority, true] : [at.address, at.hasQuery]
    return { ...head, address, hasHidden, holds: holdsOut(l), refreshEverySeconds: l.refreshEverySeconds, paused: l.paused, dueAt: l.dueAt, fetch: l.fetch, slices, usedBy: listUsedBy(l.id) }
  }
  /** What All servers resolves to, as Go's world has it. */
  const allServers = () => s.catalogue.filter((l) => l.presence === "present" && l.supported && s.sources.has(l.source)).map((l) => l.id)

  /** Which routes use each group, as the daemon's view derives it. A source's are its deletion's, read with the view. */
  const refreshUsedBy = () => {
    for (const [id, g] of s.groups) s.groups.set(id, { ...g, usedBy: usedWhere(({ exit }) => exit.kind === "group" && exit.group === id) })
  }

  /** What deleting a source does, as Go's sourceDeletion: its servers go, the groups it would leave with no source or no tick
   * go with it, and every route whose Exit is the source, one of its servers, one of those groups, or All servers when it would take
   * the last of them, refuses it. */
  const deletionOf = (id) => {
    const serversGo = s.catalogue.filter((l) => l.source === id).map((l) => l.id)
    const ticksAlone = (m) => m.box === "ticked" && !conditioned({ ...m, box: null })
    const goes = [...s.groups.values()].filter((g) => (!g.members.sources.not && g.members.sources.values.length === 1 && g.members.sources.values[0] === id)
      || (ticksAlone(g.members) && g.ticked.length > 0 && g.ticked.every((l) => serversGo.includes(l))))
    const all = allServers()
    const emptiesAll = all.length > 0 && all.every((l) => serversGo.includes(l))
    const using = usedWhere(({ exit }) => (exit?.kind === "group" && goes.some((g) => g.id === exit.group)) || (exit?.kind === "source" && exit.source === id)
      || (exit?.kind === "server" && serversGo.includes(exit.server)) || (exit?.kind === "all" && emptiesAll))
    return { serversGo, goes, using }
  }
  /** Go's refName: a slot's name, or a route's with its rule's place or Default. */
  const routeNames = (routes) => routes.map((ref) => {
    if (ref.kind === "gateway") return GATEWAY_NAME
    if (ref.kind === "gatewayRevert") return `${GATEWAY_NAME} (when its timed switch ends)`
    if (ref.kind === "slot") return s.slots.get(ref.slot)?.name ?? ref.slot
    if (ref.kind === "slotRevert") return `${s.slots.get(ref.slot)?.name ?? ref.slot} (when its timed switch ends)`
    const route = s.routes.get(ref.route)
    if (ref.rule === null) return `${route?.name ?? ref.route} (Default)`
    const at = route?.rules.findIndex((r) => r.id === ref.rule) ?? -1
    return at >= 0 ? `${route.name} (rule ${at + 1})` : route?.name ?? ref.route
  }).join(", ")
  /** As Go's DeleteSource, for the route and for another writer: refused while a slot uses what it removes, and else the
   * groups it leaves go and its servers' ticks with it. The refusal, or null once it is done. */
  const removeSource = (id) => {
    const existing = s.sources.get(id)
    if (!existing) return { status: 404, kind: "validation", reason: "sourceGone", message: "That source is gone." }
    const { serversGo, goes, using } = deletionOf(id)
    if (using.length) return { status: 409, kind: "referenced", reason: "inUse", message: `Used by ${routeNames(using)}.`, usedBy: using }
    for (const g of goes) {
      s.deletedAt.set(`group/${g.id}`, g.revision)
      s.groups.delete(g.id)
    }
    for (const g of s.groups.values()) {
      if (g.ticked.some((l) => serversGo.includes(l))) s.groups.set(g.id, { ...g, revision: g.revision + 1, ticked: g.ticked.filter((l) => !serversGo.includes(l)) })
    }
    s.catalogue = s.catalogue.map((l) => (l.source === id ? { ...l, presence: "tombstone" } : l))
    resolveGroups()
    s.deletedAt.set(id, existing.revision)
    s.sources.delete(id)
    s.secrets.delete(id)
    emit("source", { source: id })
    return null
  }
  /** Every group's members over the catalogue as it is now, as Go's view resolves them on each publish. */
  const resolveGroups = () => {
    for (const [id, g] of s.groups) {
      const { resolved, order, firstChoice } = groupView(id, g.revision, g, g.usedBy, s.catalogue, s.reads)
      s.groups.set(id, { ...g, resolved, order, firstChoice })
    }
  }
  /** Source `id`'s newest refresh: one that updated it, and what it counted. */
  const refreshed = (id, { added = 0, changed = 0, missing = 0 }) =>
    s.refreshes.set(id, [{ at: now(), outcome: "updated", failureCode: null, wanExcluded: false, added, changed, missing }, ...(s.refreshes.get(id) ?? [])])
  /** Servers `ids` leave their source, for a while or for good. */
  const leave = (ids, presence) => { s.catalogue = s.catalogue.map((l) => (ids.includes(l.id) ? { ...l, presence, missingSince: presence === "missing" ? now() : null } : l)) }
  const missingOf = (id) => s.catalogue.filter((l) => l.source === id && l.presence === "missing").length

  /** The configs `read` lists, placed after those of `before`, and in `seen` where each of its servers sits. A server's configs take the
   * keys `held` has for it, by its place in `read.servers`, and then new ones. */
  const pastedFeed = (read, before = [], held = []) => {
    const seen = read.servers.map(() => [])
    const configs = read.configs.map(({ name, server: at, refused }, i) => {
      const place = (before.at(-1)?.place ?? 0) + i + 1
      if (refused) return { key: null, place, name, servers: 0, skipped: [{ reason: "refused", index: 1, tag: "", position: 1, ...refused }] }
      const key = held[at]?.[seen[at].length] ?? `c-${++s.configSeq}`
      seen[at].push({ config: name, configKey: key, tag: "", position: 1 })
      return { key, place, name, servers: 1, skipped: [] }
    })
    return { configs: [...before, ...configs], seen }
  }
  const configKeysOf = (id) => s.catalogue.find((l) => l.id === id)?.seen.map((x) => x.configKey) ?? []
  /** Pasted source `sub` once a write left it `items` in `configs`, `seen` where each server the write read sits, and `counts` for its
   * refresh. */
  const pastedWrite = (sub, { items, configs, seen = new Map(), diagnostics = [], ...counts }) => {
    const rows = items.filter((i) => seen.has(i.id)).map(({ id, entry }) => {
      const places = seen.get(id)
      const [{ name, home, country }] = nameServers([places.map((x) => ({ config: x.configKey, remarks: x.config, tag: x.tag }))])
      return server(id, entry.label, country.code, 20, { source: sub.id, protocol: entry.protocol, name, home, country, seen: places })
    })
    s.catalogue = [...s.catalogue.filter((l) => !seen.has(l.id)), ...rows]
    s.pastedItems.set(sub.id, items)
    const next = ordered({ ...sub, revision: sub.revision + 1, stored: items.length, missing: missingOf(sub.id), feed: { configs }, diagnostics }, s.catalogue)
    s.sources.set(sub.id, next)
    refreshed(sub.id, counts)
    resolveGroups()
    emit("source", { source: sub.id })
    return sourceView(next)
  }
  const itemsOf = (id) => s.pastedItems.get(id) ?? []
  const droppedOf = (id) => s.pastedDropped.get(id) ?? []
  /** The server a paste dropped that `entry` is, by its connection. */
  const droppedTwin = (id, entry) => droppedOf(id).find((i) => i.entry.key === entry.key)
  const newItem = (entry, id = `p-${++s.pastedSeq}`) => ({ id, entry })
  const seenBy = (items, seen) => new Map(items.map((i, at) => [i.id, seen[at]]))

  /** As Go's ReconcilePasted: `read` replaces every server. One it lists again keeps its ID, a dropped one's too, by its connection and
   * else by a label of its own, which `api/replaced` tells of. One it leaves out goes missing. */
  const pasteOver = (sub, read) => {
    const was = itemsOf(sub.id)
    const known = [...was, ...droppedOf(sub.id)]
    const same = read.servers.map((entry) => known.find((i) => i.entry.key === entry.key))
    const byLabel = (entry) => {
      const [old, ...more] = known.filter((i) => !same.includes(i) && i.entry.label === entry.label)
      return more.length === 0 && read.servers.filter((other) => other.label === entry.label).length === 1 ? old : undefined
    }
    const olds = read.servers.map((entry, at) => same[at] ?? byLabel(entry))
    const items = read.servers.map((entry, at) => newItem(entry, olds[at]?.id))
    const gone = was.filter((i) => !olds.includes(i))
    const { configs, seen } = pastedFeed(read, [], items.map((i) => configKeysOf(i.id)))
    const moved = items.map((i, at) => JSON.stringify(s.catalogue.find((l) => l.id === i.id)?.seen) !== JSON.stringify(seen[at]))
    s.pastedDropped.set(sub.id, known.filter((i) => !olds.includes(i)))
    s.replaced = [...olds.flatMap((old, at) => (old && !same[at] ? [{ source: sub.id, server: old.id, label: read.servers[at].label, previousLabel: old.entry.label, at: now() }] : [])), ...s.replaced]
    leave(gone.map((i) => i.id), "missing")
    const changed = olds.filter((old, at) => old && (!was.includes(old) || moved[at] || old.entry.text !== read.servers[at].text)).length
    return pastedWrite(sub, { items, configs, seen: seenBy(items, seen), diagnostics: read.diagnostics, added: olds.filter((old) => !old).length, changed, missing: gone.length })
  }
  /** As Go's Added: the servers `read` lists after the others, one a paste dropped back under its ID. */
  const addPasted = (sub, read) => {
    const twins = read.servers.map((entry) => droppedTwin(sub.id, entry))
    const added = read.servers.map((entry, at) => newItem(entry, twins[at]?.id))
    const { configs, seen } = pastedFeed(read, sub.feed?.configs)
    s.pastedDropped.set(sub.id, droppedOf(sub.id).filter((i) => !twins.includes(i)))
    const changed = twins.filter(Boolean).length
    return pastedWrite(sub, { items: [...itemsOf(sub.id), ...added], configs, seen: seenBy(added, seen), diagnostics: read.diagnostics, added: added.length - changed, changed })
  }
  /** `sub`'s configs but those of its server `id`. */
  const configsWithout = (sub, id) => sub.feed.configs.filter((c) => !configKeysOf(id).includes(c.key))
  /** As Go's Edited: server `id` is the one `read` lists, and one a paste dropped that this now is goes for good. */
  const editPasted = (sub, id, read) => {
    const edited = newItem(read.servers[0], id)
    const buried = droppedTwin(sub.id, edited.entry)
    const { configs, seen } = pastedFeed(read, configsWithout(sub, id))
    if (buried) leave([buried.id], "tombstone")
    s.pastedDropped.set(sub.id, droppedOf(sub.id).filter((i) => i !== buried))
    return pastedWrite(sub, { items: itemsOf(sub.id).map((i) => (i.id === id ? edited : i)), configs, seen: seenBy([edited], seen), diagnostics: read.diagnostics, changed: 1, missing: buried ? 1 : 0 })
  }
  /** As Go's Removed: server `id` goes for good, and every group's tick of it. */
  const deletePasted = (sub, id) => {
    const configs = configsWithout(sub, id)
    leave([id], "tombstone")
    for (const g of s.groups.values()) if (g.ticked.includes(id)) s.groups.set(g.id, { ...g, ticked: g.ticked.filter((l) => l !== id) })
    return pastedWrite(sub, { items: itemsOf(sub.id).filter((i) => i.id !== id), configs, missing: 1 })
  }

  /** A source of `origin` no write has made yet. */
  const newSource = (id, origin) => ({ ...source(s.deletedAt.get(id) ?? 0), id, origin, stored: 0, addedAt: now() })
  const newRemote = () => {
    const { provider, ...origin } = source(0).origin
    return { ...origin, provider: { ...provider, title: "" }, fetch: { checkedAt: null, updatedAt: null, failures: 0, failureCode: null } }
  }
  /** The catalogue once source `id` lists `servers`: any other it has now is missing. */
  const relisted = (id, servers) => [
    ...s.catalogue.filter((l) => !servers.some((x) => x.id === l.id)).map((l) => (l.source === id && l.presence === "present" ? { ...l, presence: "missing", missingSince: now() } : l)),
    ...servers.map((l) => ({ ...l, source: id })),
  ]
  /** Whether an Exit has a server in `catalogue`. */
  const hasServer = (exit, catalogue) => {
    const usable = catalogue.filter((l) => l.presence === "present" && l.supported && s.sources.has(l.source))
    if (exit.kind === "group") {
      const g = s.groups.get(exit.group)
      return g !== undefined && resolvedBy(g.members, g.ticked, usable, s.reads).length > 0
    }
    return usable.some((l) => exit.kind === "all" || (exit.kind === "server" && l.id === exit.server) || (exit.kind === "source" && l.source === exit.source))
  }
  /** As Go's replacementImpact: each live use that has a server now and none in `catalogue`: a slot's Exit, or its route's default and
   * rules, then the Exit a timed switch returns to. */
  const usesLeftEmpty = (catalogue) => {
    const loses = (exit) => hasServer(exit, s.catalogue) && !hasServer(exit, catalogue)
    const routed = (exit) => {
      const route = exit.kind === "route" ? s.routes.get(exit.route) : undefined
      return route && [{ exit: route.default, use: { kind: "route", route: route.id, rule: null } }, ...route.rules.map((r) => ({ exit: r.exit, use: { kind: "route", route: route.id, rule: r.id } }))]
    }
    const slots = exitOwners()
    const uses = slots.flatMap((slot) => (routed(slot.exit) ?? [{ exit: slot.exit, use: usageOf(slot, false) }]).filter(({ exit }) => loses(exit)).map(({ use }) => use))
    const returns = slots.filter((slot) => slot.revert && (routed(slot.revert.exit)?.map(({ exit }) => exit) ?? [slot.revert.exit]).some(loses)).map((slot) => usageOf(slot, true))
    return [...new Map([...uses, ...returns].map((use) => [JSON.stringify(use), use])).values()]
  }
  /** As Go's decideSource: a stored source's new URL, read before the write that brings it. The refusal, what the URL lists as
   * `servers`, or neither for a write that reads none. A read that would leave a use with no server is held under its
   * confirmation, which resends that very write, once. */
  const readNewUrl = (existing, { name, origin, confirmReplacement: confirm }) => {
    const none = confirm ? { refused: REVIEW_EXPIRED } : {}
    if (existing?.origin.kind !== "remote" || origin.kind !== "remote" || origin.url === null || origin.url.trim() === s.secrets.get(existing.id)?.url) return none
    const change = JSON.stringify([existing.id, existing.revision, name, origin])
    const held = s.sourceReviews.get(confirm)
    s.sourceReviews.delete(confirm)
    const valid = held?.change === change && clockNow() <= held.expires
    if (confirm && !valid) return { refused: REVIEW_EXPIRED }
    const { failure, ended, servers } = valid ? held : s.sourceReads.get(origin.url.trim()) ?? {}
    if (failure) return { refused: urlReadRefusal(failure) }
    if (ended) return { refused: sourceRefusal("subscriptionEnded", "The provider says this subscription has ended.") }
    if (!servers) return {}
    const usedBy = usesLeftEmpty(relisted(existing.id, servers))
    if (usedBy.every((use) => held?.usedBy.some((known) => JSON.stringify(known) === JSON.stringify(use)))) return { servers }
    const confirmation = `review-${++s.cursor}`
    s.sourceReviews.set(confirmation, { change, servers, usedBy, expires: held?.expires ?? clockNow() + REVIEW_MS })
    if (s.sourceReviews.size > MAX_REVIEWS) s.sourceReviews.delete(s.sourceReviews.keys().next().value)
    return { refused: { status: 409, kind: "conflict", reason: "replacementImpact", message: `The new URL lists no server for ${routeNames(usedBy)}. Confirm to change it anyway.`, usedBy, confirmation } }
  }
  /** As Go's replaceDocument: `sub` once its new URL listed `servers`, with nothing the old one's provider said. */
  const replaceServers = (sub, servers) => {
    const listed = servers.filter((l) => s.catalogue.some((x) => x.id === l.id)).length
    const had = missingOf(sub.id)
    s.catalogue = relisted(sub.id, servers)
    const missing = missingOf(sub.id)
    refreshed(sub.id, { added: servers.length - listed, changed: listed, missing: missing - had })
    const { provider } = source(0).origin
    return {
      ...sub, stored: servers.length, missing, diagnostics: [], feed: { configs: servers.map((l, i) => ({ key: l.seen[0].configKey, place: i + 1, name: l.seen[0].config, servers: 1, skipped: [] })) },
      origin: { ...sub.origin, seenAnnouncement: "", provider: { ...provider, title: "" }, fetch: { checkedAt: now(), updatedAt: now(), failures: 0, failureCode: null } },
    }
  }
  const sourceView = (sub) => {
    const { goes, using } = deletionOf(sub.id)
    const origin = sub.origin.kind === "remote"
      ? { ...sub.origin, seenAnnouncement: sub.origin.seenAnnouncement.trim() === sub.origin.provider.announcement ? sub.origin.seenAnnouncement : "" }
      : sub.origin
    return { ...sub, origin, resolved: s.catalogue.filter((l) => l.source === sub.id && l.presence === "present" && l.supported).map((l) => l.id), usedBy: using, removes: goes.map((g) => g.id) }
  }
  /** Whether a slot on `exit` goes through servers. */
  const onVpn = (exit) => {
    const leaf = leafExitOf(exit)
    return leaf && leaf.kind !== "direct" && leaf.kind !== "block"
  }
  /** The daemon's clock: the wall's, moved on by `elapse`. */
  const clockNow = () => wall() + s.clockSkew

  /* The traffic recorder, as internal/daemon/recording.go: a tab's token, the session's freeze and expiry, and its rows. */
  const RECORDING_LIMIT = 4096
  const RECORDING_MS = 10 * 60_000
  const HEARTBEAT_MS = 30_000
  const RETENTION_MS = 60_000
  const emptyRecording = (state) => ({ state, generation: "", scope: "", startedAt: null, stoppedAt: null, expiresAt: null, tcpAvailable: false, tcpDestroyAvailable: s.tcpDestroyAvailable, interrupted: false, capped: false, expired: false, dropped: 0, limit: RECORDING_LIMIT, items: [] })
  /** The ID of the last row made, in any recording. */
  let lastRow = 0
  /** The token's owner, or null for one missing, repeated, or outside 16 to 128 printable ASCII characters. */
  const recordOwner = (req) => {
    const token = req.headers["x-sidegate-record"]
    return typeof token === "string" && token.length >= 16 && token.length <= 128 && /^[\x21-\x7e]+$/.test(token) ? token : null
  }
  const isLan = (slotId) => {
    const ingress = s.slots.get(slotId)?.ingress
    return ingress !== undefined && (isListener(ingress) || isSmartDns(ingress))
  }
  const recordingKey = (slot, clientIP, network, destination, original = "") =>
    `${slot}\n${clientIP}\n${network}\n${destination}\n${s.slots.get(slot)?.ingress.kind === "smartDns" ? original : ""}`
  const recordingRow = (session, slot, clientIP, network, destination, original, at) => {
    const key = recordingKey(slot, clientIP, network, destination, original)
    let row = session.rows.get(key)
    if (!row) {
      if (session.capped) return null
      row = { id: String(++lastRow), slot, clientIP, network, destination, originalDestination: "", protocol: "", lastRoute: null, lastRule: null, lastExit: null, firstSeenAt: at, lastSeenAt: at, hits: 0, openFlows: null, up: null, down: null, decided: 0 }
      session.rows.set(key, row)
      session.capped = session.rows.size >= RECORDING_LIMIT
    }
    if (Date.parse(at) > Date.parse(row.lastSeenAt)) row.lastSeenAt = at
    return row
  }
  /** One route decision or LAN meter open, as the core's webhook or a listener reports it: from the LAN device at `clientIP`, which
   * UniFi names `clientName` when given. UniFi OS's own traffic has no LAN client. */
  const recordEvent = (session, { slot, clientIP = "", clientName, network = "tcp", destination, originalDestination = "", protocol = "", rule = null, exit = null, at = clockNow(), up = 0, down = 0 }) => {
    if (session.state !== "recording" || session.capped || (session.scope !== "" && session.scope !== slot)) return
    const client = slot === GATEWAY ? "" : clientIP
    if (client !== "" && clientName !== undefined) session.names.set(client, clientName)
    const when = new Date(at).toISOString()
    const row = recordingRow(session, slot, client, network, destination, originalDestination, when)
    if (!row) return
    row.hits++
    /* What Network routing blocks never opens a meter, whether a name, TCP or UDP. */
    if (isLan(slot) && !(isSmartDns(s.slots.get(slot).ingress) && exit?.kind === "block")) {
      row.up = (row.up ?? 0) + up
      row.down = (row.down ?? 0) + down
    }
    if (at >= row.decided) {
      row.decided = at
      row.protocol = protocol
      row.originalDestination = originalDestination
      const chosen = slot === GATEWAY ? s.gateway.row?.exit : s.slots.get(slot)?.exit
      row.lastRoute = chosen?.kind === "route" ? chosen.route : null
      row.lastRule = rule
      row.lastExit = exit
    }
  }
  /** Plays `s.recorder.simulate`, a script of `{ at, every, ...hit }` (ms from Start), into the recording up to `at`. */
  const simulate = (session, at) => {
    const script = s.recorder.simulate
    const elapsed = at - session.started
    if (!script || elapsed <= session.simulated) return
    for (const { at: first, every, ...hit } of script) {
      for (let k = session.simulated < first ? 0 : Math.floor((session.simulated - first) / every) + 1; first + k * every <= elapsed; k++) {
        recordEvent(session, { ...hit, at: session.started + first + k * every })
      }
    }
    session.simulated = elapsed
  }
  /** A sample of open flows: the open counts of rows a hit made. A flow open before Record adds no row and moves no time. A LAN
   * flow counts on its client's row; a transparent one by its address alone, so one several clients' rows share counts on none. */
  const sampleRecording = (session) => {
    const byAddress = new Map()
    const ambiguous = new Set()
    for (const row of session.rows.values()) {
      if (isLan(row.slot) || row.network !== "tcp") continue
      const key = recordingKey(row.slot, "", row.network, row.destination)
      const prev = byAddress.get(key)
      if (prev) ambiguous.add(prev).add(row)
      byAddress.set(key, row)
    }
    const open = new Map()
    for (const f of s.activity.items) {
      if (session.scope !== "" && f.slot !== session.scope) continue
      const row = isLan(f.slot) ? session.rows.get(recordingKey(f.slot, f.clientIP ?? "", f.network, f.destination, f.originalDestination)) : byAddress.get(recordingKey(f.slot, "", f.network, f.destination))
      if (row) open.set(row, (open.get(row) ?? 0) + f.flows)
    }
    session.tcpAvailable = s.activity.tcpAvailable
    for (const row of session.rows.values()) {
      const lan = isLan(row.slot)
      row.openFlows = (lan && row.up !== null) || (row.network === "tcp" && session.tcpAvailable && !ambiguous.has(row)) ? (open.get(row) ?? 0) : null
    }
  }
  const freezeRecording = (session, at) => {
    if (session.state === "stopped") return
    if (!session.interrupted) {
      simulate(session, at)
      sampleRecording(session)
    }
    session.state = "stopped"
    session.stoppedAt = new Date(at).toISOString()
    session.keepUntil = at + RETENTION_MS
  }
  const advanceRecording = (at) => {
    const session = s.recorder.session
    if (!session) return
    if (at >= session.keepUntil) { s.recorder.session = null; return }
    if (session.state === "stopped") return
    simulate(session, at)
    session.expired = !session.capped && !session.interrupted && at >= Date.parse(session.expiresAt)
    if (session.capped || session.interrupted || session.expired) freezeRecording(session, at)
  }
  const recordingSnapshot = (session) => {
    const items = [...session.rows.values()]
      .map(({ decided: _decided, slot, clientIP, ...rest }) => ({ slot, clientIP, clientName: clientIP === "" || s.unifiTrouble === "noKey" ? "" : session.names.get(clientIP) ?? "", ...rest }))
      .toSorted((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) || bytewise(a.slot, b.slot) || bytewise(a.network, b.network) || bytewise(a.destination, b.destination) || bytewise(a.clientIP, b.clientIP) || bytewise(a.originalDestination, b.originalDestination))
    const { state, generation, scope, startedAt, stoppedAt, expiresAt, tcpAvailable, interrupted, capped, expired, dropped } = session
    return { state, generation, scope, startedAt, stoppedAt, expiresAt, tcpAvailable, tcpDestroyAvailable: s.tcpDestroyAvailable, interrupted, capped, expired, dropped, limit: RECORDING_LIMIT, items }
  }
  const newGeneration = () => `GEN${String(++s.recorder.generations).padStart(13, "0")}`
  /** A new session for `owner` over `scope`, empty until its first hit. */
  const openRecording = (owner, scope, at) => {
    const session = {
      owner, state: "recording", generation: newGeneration(), scope, started: at, simulated: 0,
      startedAt: new Date(at).toISOString(), stoppedAt: null, expiresAt: new Date(at + RECORDING_MS).toISOString(),
      tcpAvailable: false, interrupted: false, capped: false, expired: false, dropped: 0, rows: new Map(), names: new Map(), keepUntil: at + HEARTBEAT_MS,
    }
    sampleRecording(session)
    s.recorder.session = session
    return session
  }
  const RECORDING_BUSY = { status: 409, kind: "conflict", reason: "busy", message: "Another recording is in use." }
  const RECORDING_STALE = { status: 409, kind: "conflict", reason: "stale", message: "The recording has changed." }
  const MALFORMED = { status: 400, kind: "validation", reason: "malformed", message: "That request isn't in the expected form." }
  const UNAVAILABLE = { status: 503, kind: "unavailable", reason: "unavailable", message: "The gateway couldn't answer that just now." }
  /** A live slot's next intent at its next version. A new Exit runs as any pick does, held behind `readback` while that is held;
   * a rename, a keep and a hold started again leave its routes as they are. */
  const editSlot = (id, existing, intent) => {
    const exitChanged = !sameExit(intent.exit, existing.exit)
    const version = existing.version + 1
    const made = exitChanged ? revised(existing, id, version, intent, s.routes, s.catalogue)
      : { ...existing, name: intent.name, revert: intent.revert, ingress: intent.ingress ?? existing.ingress, version, ...unifiNamed(existing, intent.name) }
    const next = s.holdReadback && exitChanged
      ? { ...made, appliedServer: existing.appliedServer, pending: true, runtime: { ...made.runtime, applied: existing.runtime.applied } }
      : made
    s.slots.set(id, next)
    refreshUsedBy()
    return next
  }
  /** As Go's expireDue: every live slot whose timed switch has fallen due goes back to the Exit it returns to, each in a commit of
   * its own in ID order, with its event. */
  const expireDue = () => {
    for (const id of [...s.slots.keys()].toSorted(bytewise)) {
      const slot = s.slots.get(id)
      if (!slot.revert || clockNow() < Date.parse(slot.revert.at)) continue
      editSlot(id, slot, { name: slot.name, exit: slot.revert.exit, revert: null })
      emit("slot", { slot: id })
    }
    const row = s.gateway.row
    if (row?.revert && clockNow() >= Date.parse(row.revert.at)) {
      editGateway(row, { exit: row.revert.exit, revert: null })
      emit("slot", { slot: GATEWAY })
    }
  }
  /** The Gateway services slot's next intent, as a slot's edit is: a new Exit runs as any pick does, a keep or a new scope leaves
   * its routes as they are. */
  const editGateway = (existing, { exit = existing.exit, revert = existing.revert, scope = existing.ingress.scope }) => {
    const version = existing.version + 1
    const ingress = { kind: "gateway", scope }
    const next = !sameExit(exit, existing.exit)
      ? revised(existing, GATEWAY, version, { name: existing.name, exit, revert, ingress }, s.routes, s.catalogue)
      : { ...existing, revert, ingress, version }
    s.gateway.row = next
    refreshUsedBy()
    return next
  }
  /** As Go's admitExit / admitLeafExit: why a route can't be pointed at an Exit, or null. */
  const exitRefusalOf = (exit, allowRoute = false) => {
    const refused = (reason, message) => ({ status: 422, kind: "validation", reason, message })
    switch (exit.kind) {
      case "group": {
        const group = s.groups.get(exit.group)
        return !group ? refused("groupGone", "That group is gone.") : group.resolved.length === 0 ? refused("groupEmpty", "That group has no servers. Change its filter first.") : null
      }
      case "source": return !s.sources.has(exit.source) ? refused("sourceGone", "That source is gone.")
        : s.catalogue.some((l) => l.source === exit.source && l.presence === "present") ? null : refused("sourceEmpty", "That source has no servers now.")
      case "route": return !allowRoute ? refused("malformed", "A route can't point at another route.")
        : s.routes.has(exit.route) ? null : { status: 404, kind: "validation", reason: "routeGone", message: "That route is gone." }
      case "all": return allServers().length === 0 ? refused("builtInEmpty", "No source has a server now.") : null
      case "server": return s.catalogue.some((l) => l.id === exit.server) ? null : refused("serverGone", "That server is gone.")
      default: return null
    }
  }
  /** The ordinal LAN slot `id` was allocated, or the first free for one seeded without. */
  const ordinalOf = (id) => {
    if (!s.ordinals.has(id)) {
      const taken = new Set([...s.ordinals].filter(([other]) => s.slots.has(other)).map(([, ordinal]) => ordinal))
      s.ordinals.set(id, ORDINALS.find((ordinal) => !taken.has(ordinal)))
    }
    return s.ordinals.get(id)
  }
  /** As Go's prepareLAN for slot `id`, its ingress `was` before (undefined for a new one), and `change` as ingressChange read
   * it: the listener and its password, or the refusal. A password sent is a new one; none sent keeps the one it had for the same user.
   * Then it must validate, take bridges and a port no other LAN slot or service of the gateway's holds, find one of the 32 LAN places
   * free, and be on bridges the gateway has an address on, but for those it was on already. */
  const prepareLan = (id, was, { ingress, password: sent }) => {
    const password = sent !== undefined ? sent : ingress.kind === "proxy" && ingress.username !== "" && was?.username === ingress.username ? s.passwords.get(id) ?? null : null
    const invalid = listenerInvalid(ingress, password)
    if (invalid) return { refusal: INGRESS_REFUSED(invalid) }
    const busy = { refusal: { status: 409, kind: "conflict", reason: "portBusy", message: "That LAN port is already assigned or reserved." } }
    const others = [...s.slots.values()].filter((other) => other.id !== id && (isListener(other.ingress) || isSmartDns(other.ingress))).map((other) => ({ ingress: other.ingress, ordinal: ordinalOf(other.id) }))
    const listeners = others.filter((other) => isListener(other.ingress))
    const routing = others.filter((other) => isSmartDns(other.ingress))
    const free = was ? [ordinalOf(id)] : ORDINALS.filter((ordinal) => !others.some((other) => other.ordinal === ordinal))
    let ordinal = free[0]
    if (isSmartDns(ingress)) {
      const peers = routing.filter((other) => overlap(other.ingress, ingress))
      if (peers.some((other) => !ingress.allow.length || !other.ingress.allow.length)) {
        return { refusal: { status: 409, kind: "conflict", reason: "bridgeBusy", message: "A whole-network connection needs an exclusive LAN bridge." } }
      }
      const held = peers.flatMap((other) => other.ingress.allow.map(ipv4Prefix))
      if (ingress.allow.map(ipv4Prefix).some((a) => held.some((b) => ipv4Overlaps(a, b)))) {
        return { refusal: { status: 409, kind: "conflict", reason: "allowOverlap", message: "Allowed clients overlap another connection on this network." } }
      }
      if (listeners.some((other) => other.ingress.port === REJECT_PORT)) return busy
      ordinal = free.find((at) => !listeners.some((other) => holdsPort(ingress, at, other.ingress)))
      if (was && ordinal === undefined) return busy
    } else if (reservedPort(ingress) || routing.some((other) => holdsPort(other.ingress, other.ordinal, ingress)) || listeners.some((other) => clashes(ingress, other.ingress))) return busy
    if (ordinal === undefined) return { refusal: { status: 409, kind: "capacity", reason: "slotsFull", message: "All LAN listener slots are taken." } }
    if (ingress.interfaces.some((name) => !was?.interfaces.includes(name) && addressesOf(name).length === 0)) {
      return { refusal: { status: 409, kind: "conflict", reason: "interfaceDown", message: "That LAN network is no longer available." } }
    }
    s.ordinals.set(id, ordinal)
    return { ingress, password, changed: sent !== undefined || JSON.stringify(ingress) !== JSON.stringify(was) }
  }
  /** `patch` over what the runtime reports of every bridge of Network routing, or of `bridge` alone. */
  const patchSmartDns = (id, patch, bridge) => {
    const facts = s.smartDns.get(id)
    s.smartDns.set(id, bridge === undefined ? { ...facts, ...patch } : { ...facts, bridges: { ...facts?.bridges, [bridge]: { ...facts?.bridges?.[bridge], ...patch } } })
  }
  /** What the runtime reported of bridges a slot is no longer on goes with them, a check's answer included. */
  const forgetBridges = (id, kept) => {
    for (const [facts, rows] of [[s.smartDns, s.smartDns.get(id)?.bridges], [s.listeners, s.listeners.get(id)]]) {
      if (!rows) continue
      const left = Object.fromEntries(Object.entries(rows).filter(([bridge]) => kept.includes(bridge)))
      facts.set(id, facts === s.smartDns ? { ...facts.get(id), bridges: left } : left)
    }
  }
  /** Stores slot `id`'s proxy password, or forgets it for null. */
  const keepPassword = (id, password) => (password === null ? s.passwords.delete(id) : s.passwords.set(id, password))
  /** As Go's PutGateway.perform, under the version `expected` (0 for If-None-Match: *): the refusal, or null once done, which commits
   * whether or not it changed anything. */
  const putGateway = (input, expected) => {
    const row = s.gateway.row
    const stale = () => ({ status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: row.version })
    if (!input.enabled) {
      if (!row) return null
      if (expected !== row.version) return stale()
      s.gateway.retired = row.version
      s.gateway.row = null
      refreshUsedBy()
      return null
    }
    if (!row && expected !== 0) return { status: 404, kind: "validation", reason: "gatewayOff", message: "The Gateway services exit is off." }
    if (row && expected !== row.version) return stale()
    const scope = input.scope ?? row?.ingress.scope ?? NO_SCOPE
    if (!row) {
      if (!input.exit) return { status: 422, kind: "validation", reason: "malformed", message: "Turning the Gateway services exit on names its Exit." }
      const refused = exitRefusalOf(input.exit, true)
      if (refused) return refused
      s.gateway.row = revised(undefined, GATEWAY, s.gateway.retired + 1, { name: GATEWAY_NAME, exit: input.exit, ingress: { kind: "gateway", scope } }, s.routes, s.catalogue)
      refreshUsedBy()
      return null
    }
    /* An Exit named is the exit's for good: it ends a timed switch. A scope alone keeps one. */
    const exit = input.exit ?? row.exit
    const revert = input.exit ? null : row.revert
    if (sameExit(exit, row.exit) && JSON.stringify(revert) === JSON.stringify(row.revert) && JSON.stringify(scope) === JSON.stringify(row.ingress.scope)) return null
    const refused = !sameExit(exit, row.exit) ? exitRefusalOf(exit, true) : null
    if (refused) return refused
    editGateway(row, { exit, revert, scope })
    return null
  }
  /** How unifi-core stands, as Go's hostInspection.osStatus: only while the exit is on, on a gateway with unifi-core.service. */
  const osStatus = () => {
    const { row, core, placed, live } = s.gateway
    if (!row || !core) return "inactive"
    return !placed ? "missing" : !live ? "restartRequired" : "active"
  }
  /** A write's answer of api/slots/gateway, a GatewayView: off, its facts alone; on, its row as a SlotView less its name, its ingress,
   * which gives its scope, and the tunnel's network. */
  const gatewayOut = () => {
    const { row, available } = s.gateway
    const facts = { scope: row?.ingress.scope ?? NO_SCOPE, available, osStatus: osStatus() }
    if (!row) return { enabled: false, ...facts }
    const { name: _name, ingress: _ingress, ingressApplying: _applying, runtime: { networkId: _id, networkEstablished: _up, ...runtime }, ...slot } = slotOut(row)
    return { enabled: true, ...facts, ...slot, runtime }
  }
  /** View.host: the apps this gateway has installed, how unifi-core stands, and the interfaces a slot can listen on. */
  const hostOut = () => ({ hostname: s.hostname, available: s.gateway.available, osStatus: osStatus(), interfaces: s.gateway.interfaces, capabilities: s.gateway.capabilities })
  const builtInOut = () => {
    const resolved = allServers()
    const order = ranked(resolved, s.catalogue)
    return { id: "all", name: "All servers", resolved, firstChoice: order[0] ?? null, order, moves7d: s.builtIn.moves7d }
  }
  /* A group a test writes may name the slots alone that use it. */
  const groupOut = (g) => ({ ...g, usedBy: g.usedBy.map(asUsage) })

  const emit = (kind, ids = {}) => {
    s.revision++
    announce(kind, ids)
  }
  /** An event with no command behind it, which leaves the view's revision. */
  const announce = (kind, ids = {}) => {
    // Like smartDNSProbes.track, retire checks at publication, even if a bridge rejoins before the next poll.
    const active = new Map()
    for (const [nonce, probe] of s.dnsProbes) {
      const slot = s.slots.get(probe.slot)
      if (!active.has(probe.slot)) active.set(probe.slot, slot && isSmartDns(slot.ingress) && smartDnsKinds(slot.exit).dnsEnabled)
      if (!active.get(probe.slot) || slot.createdAt !== probe.createdAt || probe.bridges.some((bridge) => !slot.ingress.interfaces.includes(bridge))) s.dnsProbes.delete(nonce)
    }
    const event = { id: String(++s.cursor), at: now(), revision: s.revision, kind, slot: ids.slot ?? null, source: ids.source ?? null }
    for (const res of sse.keys()) {
      res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)
      awaitQuiet(res)
    }
  }

  const view = () => ({
    revision: s.revision, generatedAt: now(), slots: [...[...s.slots.values()].map((slot) => slotOut(slot, true)), ...(s.gateway.row ? [slotOut(s.gateway.row)] : [])], sources: [...s.sources.values()].map(sourceView), groups: [...s.groups.values()].map(groupOut),
    routes: [...s.routes.values()].map(routeOut).toSorted((a, b) => bytewise(a.id, b.id)),
    lists: [...s.lists.values()].map((l) => listOut(l)).toSorted((a, b) => bytewise(a.id, b.id)), builtIns: [builtInOut()],
    wan: s.badShape ? "degraded" : s.wan, core: s.core, unifi: { acceptedAt: s.unifiAcceptedAt }, unifiTrouble: s.unifiTrouble, storageFault: s.storageFault,
    /* A row a test writes without a trouble has none. */
    vpnClients: { ...s.vpnClients, foreign: s.vpnClients.foreign.map((f) => ({ trouble: null, retained: false, routes: [], ...f })) },
    host: hostOut(),
  })

  /** As Go's: settings stored at the next revision. A move of the channel discards the last check, what it found, why it failed and
   * when the automatic one is due. */
  const storeSettings = (patch) => {
    if (patch.releaseCandidates !== undefined && patch.releaseCandidates !== s.settings.releaseCandidates) {
      s.update = { ...s.update, candidates: patch.releaseCandidates, startedAt: null, check: { at: null, failure: null }, found: null }
    }
    s.settings = { ...s.settings, ...patch, revision: s.settings.revision + 1 }
    emit("settings")
  }
  /** As Go's check.json: the last check of the owner's channel, or none while the last was of the other. */
  const checked = () => (s.update.candidates ?? false) === s.settings.releaseCandidates ? s.update : { startedAt: null, check: { at: null, failure: null }, found: null }
  /** As Go's: the last update, pressed on the owner's channel no earlier than its check, found another release the latest than the one it offers. */
  const superseded = () => {
    const { found, startedAt } = checked()
    const { last } = s.update
    return (s.update.attemptCandidates ?? false) === s.settings.releaseCandidates && last?.reason === "offerChanged" && last.version === found?.version && !(Date.parse(startedAt) > Date.parse(last.at))
  }
  /** As Go's offerOf: never back, and a candidate only to the owner who takes them. */
  const offers = (tag) => above(tag, s.version) && (s.settings.releaseCandidates || !tag.includes("-rc."))
  /** As Go's UpdateView, of the owner's channel: a development build has no check and no update, and only a newer release is
   * offered, unless the last update found another one the latest. */
  const updateView = () => {
    const bare = { version: s.version, releases: false, guide: null, check: { at: null, failure: null }, offered: null, running: null, last: null }
    if (!parseRelease(s.version) || s.release === null) return bare
    const { running, last } = s.update
    const { check, found } = checked()
    const offered = found && offers(found.version) && !superseded() ? { ...found, notes: `${RELEASES}/tag/${found.version}` } : null
    return { ...bare, releases: true, guide: RELEASES.replace(/releases$/, `blob/${s.version}/docs/operate.md`), check, offered, running, last: running ? null : last }
  }
  /** As Go's: a check fetches the head of the owner's channel. An automatic one is due a day after the channel's last began,
   * whatever came of it, at once on a channel not yet checked, or once the last update found another release the latest. A failure
   * keeps what the channel found. */
  const checkForUpdate = (auto) => {
    const record = checked()
    const due = record.startedAt === null || wall() - Date.parse(record.startedAt) >= DAY || superseded()
    if (auto && (!s.settings.checkForUpdates || !due)) return
    const candidates = s.settings.releaseCandidates
    const newerCandidate = candidates && s.candidate !== null && (s.latest === null || above(s.candidate, s.latest))
    const head = newerCandidate ? { version: s.candidate, restartsCore: s.candidateRestartsCore } : { version: s.latest, restartsCore: s.latestRestartsCore }
    const failure = s.checkFails ?? (head.version === null ? "filesUnavailable" : null)
    s.update = { ...s.update, candidates, startedAt: now(), check: { at: now(), failure }, found: failure ? record.found : head }
  }

  /** A versioned PUT: create with If-None-Match: *, replace with If-Match, nothing else. A refusal names the revision
   * stored at that moment, so the page never reads it later, after a third writer may have moved it on. */
  function precondition(req, existing, gone) {
    const create = req.headers["if-none-match"]
    const match = req.headers["if-match"]
    const stored = existing && (existing.version ?? existing.revision)
    const stale = { status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: stored }
    if (create === "*" && match === undefined) return existing ? stale : null
    const missing = preconditionMissing(req)
    if (missing) return missing
    if (!existing) return { status: 404, kind: "validation", reason: gone, message: "No such item." }
    return match === `"${stored}"` ? null : stale
  }

  /** As Go's ifMatch: what refuses a delete of `existing` by its own precondition, If-Match or none, `badId` in between. */
  function deleteRefused(req, existing, badId = null) {
    if (req.headers["if-none-match"] !== undefined) return { status: 428, kind: "validation", reason: "preconditionMissing", message: "A delete takes If-Match, or no precondition." }
    if (badId) return badId
    const match = req.headers["if-match"]
    const stored = existing && (existing.version ?? existing.revision)
    return existing && match !== undefined && match !== `"${stored}"` ? { status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: stored } : null
  }

  /** Neither a create's If-None-Match: * alone nor an If-Match. */
  function preconditionMissing(req) {
    const create = req.headers["if-none-match"]
    const match = req.headers["if-match"]
    if (create === "*" && match === undefined) return null
    return create !== undefined || match === undefined ? { status: 428, kind: "validation", reason: "preconditionMissing", message: "Send If-Match, or If-None-Match: * to create." } : null
  }

  const handle = async (req, res, body) => {
    const url = new URL(req.url, "http://x")
    const entry = {
      method: req.method, path: url.pathname, search: url.search, status: 0, ifMatch: req.headers["if-match"] ?? null, ifNoneMatch: req.headers["if-none-match"] ?? null,
      csrf: req.headers["x-sidegate-csrf"] ?? null, unifiCsrf: req.headers["x-csrf-token"] ?? null, idempotencyKey: req.headers["idempotency-key"] ?? null,
      contentType: req.headers["content-type"] ?? null, body, replayed: false,
    }
    if (recordLog) s.log.push(entry)
    let write = null
    const json = (code, data, headers = {}) => {
      /* As Go's: every answer to a keyed write names the view revision, and a replay keeps the first answer's. */
      if (req.method !== "GET" && !isUnkeyed(url.pathname.slice(base.length))) headers = { "Sidegate-Revision": String(s.revision), ...headers }
      entry.status = code
      if (write) rememberAnswer(s.writes, write.key, write.request, code, { code, data, headers })
      res.writeHead(code, { "Content-Type": "application/json", ...headers })
      res.end(JSON.stringify(data))
    }
    const fail = ({ status, kind, reason, message, detail, revision, existingSourceId, existingName, usedBy, confirmation, diagnostics, ruleIndex, entryIndex, entry, line, fault, failure, ref }) =>
      revision === undefined ? json(status, {
        kind, reason, message, ...(detail && { detail }), ...(existingSourceId && { existingSourceId, existingName }), ...(usedBy?.length && { usedBy }), ...(confirmation && { confirmation }), ...(diagnostics?.length && { diagnostics }),
        ...(ruleIndex !== undefined && { ruleIndex }), ...(entryIndex !== undefined && { entryIndex, entry }), ...(line && { line }), ...(fault && { fault }), ...(failure && { failure }),
        ...(ref && { ref }),
      }) : json(status, { kind, reason, message, revision }, { ETag: `"${revision}"` })

    if (!url.pathname.startsWith(base)) { res.writeHead(404); return res.end() }
    if (s.unifi !== null && !unifiLogin(s.unifi, req, res)) { entry.status = 403; return }
    const rel = url.pathname.slice(base.length)
    /* A stopped daemon, as the gateway's nginx answers for it. */
    if (s.stopped && rel.startsWith("api/")) { entry.status = 502; res.writeHead(502, { "Content-Type": "text/html" }); return res.end("<h1>502 Bad Gateway</h1>") }
    if (req.method === "GET" && s.readFails[rel] > 0) {
      s.readFails[rel]--
      entry.status = 502
      res.writeHead(502, { "Content-Type": "text/html" })
      return res.end("<h1>502 Bad Gateway</h1>")
    }

    /* As Go's turn: what fell due returns before anything is read or written. */
    if (rel.startsWith("api/")) expireDue()

    if (rel.startsWith("api/") && req.method !== "GET") {
      if (entry.csrf !== s.token) return fail({ status: 403, kind: "csrf", reason: "tokenExpired", message: "CSRF token expired." })
      const unkeyed = isUnkeyed(rel)
      if (!unkeyed && !entry.idempotencyKey) return fail({ status: 400, kind: "validation", reason: "keyMissing", message: "Idempotency-Key required." })
      if (body && !/^application\/json(;|$)/.test(entry.contentType ?? "")) return fail({ status: 415, kind: "validation", reason: "notJSON", message: "Send JSON." })
      if (!unkeyed) {
        const request = JSON.stringify([req.method, url.pathname, url.search, entry.ifMatch, entry.ifNoneMatch, body])
        const seen = checkKey(s.writes, entry.idempotencyKey, request)
        if (seen.kind === "reused") return fail({ status: 422, kind: "validation", reason: "keyReused", message: KEY_REUSED })
        if (seen.kind === "replay") {
          entry.replayed = true
          return json(seen.answer.code, seen.answer.data, seen.answer.headers)
        }
        write = { key: entry.idempotencyKey, request }
        if (s.storageFault) return fail({ status: 503, kind: "unavailable", reason: "storageFault", message: STORAGE_MESSAGES[s.storageFault.kind] })
        if (s.writeFails > 0) {
          s.writeFails--
          return fail({ status: 503, kind: "unavailable", reason: "unavailable", message: "Controller busy." })
        }
      }
    }

    const GET = req.method === "GET"
    if (GET && s.readDelay[rel]) await new Promise((r) => setTimeout(r, s.readDelay[rel]))
    if (GET && s.readHolds[rel]) await s.readHolds[rel].held
    const refusing = s.refuses[`${req.method} ${rel}`]
    if (refusing) return fail({ reason: refusing, ...REFUSED_BY_STATE[refusing] })
    const parse = () => {
      try { return { value: JSON.parse(body) } } catch { return { problem: { status: 400, kind: "validation", reason: "malformed", message: "That request isn't in the expected form." } } }
    }

    if (GET && rel === "api/session") {
      if (s.sessionFails > 0) { s.sessionFails--; return fail({ status: 503, kind: "unavailable", reason: "unavailable", message: "Session store busy." }) }
      return json(200, { user: "owner", csrf: s.token, version: s.version, release: s.release })
    }
    if (GET && rel === "api/state") return json(200, view())
    /* As Go's: one page in ID order of the catalogue a cursor came from, or a refusal once another catalogue is held. */
    if (GET && rel === "api/servers") {
      const query = url.searchParams
      const limit = query.get("limit")
      if (limit !== null && !(/^[+-]?\d+$/.test(limit) && Number(limit) >= 1)) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "limit must be a positive number." })
      const cursor = query.get("cursor") ?? ""
      const read = cursor === "" ? { instance: s.catalogueInstance, after: "" } : readServerCursor(cursor)
      if (read === null) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "cursor isn't one this daemon gave." })
      if (read.instance !== s.catalogueInstance) return fail({ status: 409, kind: "conflict", reason: "catalogueChanged", message: "The servers changed since that page. Read them again from the first page." })
      const size = limit === null ? MAX_SERVER_PAGE : Math.min(Number(limit), MAX_SERVER_PAGE)
      const source = query.get("source") ?? ""
      const country = query.get("country") ?? ""
      const items = s.catalogue.filter((l) => (source === "" || l.source === source) && (country === "" || l.country.code === country) && bytewise(l.id, read.after) > 0)
        .toSorted((a, b) => bytewise(a.id, b.id))
      const page = items.slice(0, size)
      return json(200, { items: page, next: items.length > size ? serverCursor(s.catalogueInstance, page[size - 1].id) : "" })
    }
    if (GET && (rel === "api/analytics" || rel === "api/analytics/sources")) {
      /* As the gateway's nginx answers for a daemon that fails the read. */
      if (s.analyticsFails) { res.writeHead(502, { "Content-Type": "text/html" }); return res.end("<h1>502 Bad Gateway</h1>") }
      const from = Date.parse(url.searchParams.get("from") ?? "")
      const to = Date.parse(url.searchParams.get("to") ?? "")
      const bucket = /^(\d+)s$/.exec(url.searchParams.get("bucket") ?? "")
      if (!(from < to) || !bucket || Number(bucket[1]) % 300 !== 0 || Number(bucket[1]) === 0) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "That range can't be charted." })
      if (rel === "api/analytics/sources") return json(200, { buckets: bySource(s.analytics?.(from, to, Number(bucket[1]), [], []) ?? [], Number(bucket[1])) })
      return json(200, { buckets: s.analytics?.(from, to, Number(bucket[1]), url.searchParams.getAll("lineage"), url.searchParams.getAll("source")) ?? [], coveredUntil: now(), gapCount: 0 })
    }
    if (GET && rel === "api/switches") return json(200, s.switches)
    if (GET && rel === "api/replaced") return json(200, s.replaced)
    if ((GET && rel === "api/unifi/clients") || (req.method === "POST" && rel === "api/unifi/refresh")) {
      if (s.unifiTrouble === "noKey") return fail({ ...NO_KEY, message: "Add a UniFi Network API key in Settings." })
      if (s.unifiTrouble === "keyRefused") return fail({ status: 422, kind: "validation", reason: "keyRefused", message: "UniFi refused that key." })
      if (s.unifiTrouble === "notAnswering") return fail({ status: 503, kind: "unavailable", reason: "notAnswering", message: "UniFi didn't answer. Try again." })
      return json(200, GET ? { clients: s.unifiClients } : {})
    }
    if (GET && rel === "api/settings") return json(200, s.settings)
    if (GET && rel === "api/activity/recording") {
      const at = clockNow()
      advanceRecording(at)
      const session = s.recorder.session
      if (!session) return json(200, emptyRecording("idle"))
      if (recordOwner(req) !== session.owner) return json(200, emptyRecording("busy"))
      if (session.state === "stopped") {
        session.keepUntil = at + RETENTION_MS
        return json(200, recordingSnapshot(session))
      }
      session.keepUntil = at + HEARTBEAT_MS
      sampleRecording(session)
      return json(200, recordingSnapshot(session))
    }
    if (rel === "api/activity/recording/start" && req.method === "POST") {
      const owner = recordOwner(req)
      let dto
      try { dto = JSON.parse(body) } catch { dto = undefined }
      const keys = dto !== null && typeof dto === "object" && !Array.isArray(dto) ? Object.keys(dto) : null
      if (!owner || keys === null || keys.length > 1 || (keys.length === 1 && typeof dto[keys[0]] !== "string") || (keys.length === 1 && keys[0] !== "slot")) return fail(MALFORMED)
      const scope = dto.slot ?? ""
      if (scope !== "" && !view().slots.some((slot) => slot.id === scope)) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "Unknown connection." })
      const at = clockNow()
      advanceRecording(at)
      const session = s.recorder.session
      if (session && (session.owner !== owner || session.state === "recording")) return fail(RECORDING_BUSY)
      s.recorder.session = null
      if (!s.recorder.arms) return fail(UNAVAILABLE)
      return json(200, recordingSnapshot(openRecording(owner, scope, at)))
    }
    if ((rel === "api/activity/recording/stop" || rel === "api/activity/recording/clear") && req.method === "POST") {
      const owner = recordOwner(req)
      let dto
      try { dto = JSON.parse(body) } catch { dto = undefined }
      const fields = dto !== null && typeof dto === "object" && !Array.isArray(dto) ? Object.keys(dto) : null
      if (!owner || fields === null || fields.some((k) => k !== "generation") || (dto.generation !== undefined && typeof dto.generation !== "string") || !dto.generation) return fail(MALFORMED)
      const at = clockNow()
      advanceRecording(at)
      const session = s.recorder.session
      if (session && session.owner !== owner) return fail(RECORDING_BUSY)
      if (!session || session.generation !== dto.generation) return fail(RECORDING_STALE)
      if (rel.endsWith("/stop")) {
        freezeRecording(session, at)
        session.keepUntil = at + RETENTION_MS
      } else if (session.state === "stopped") {
        s.recorder.session = null
        return json(200, emptyRecording("idle"))
      } else {
        Object.assign(session, { generation: newGeneration(), rows: new Map(), dropped: 0 })
      }
      return json(200, recordingSnapshot(session))
    }
    if (rel === "api/activity/recording/end" && req.method === "POST") {
      const owner = recordOwner(req)
      if (!owner) return fail(MALFORMED)
      advanceRecording(clockNow())
      if (s.recorder.session && s.recorder.session.owner !== owner) return fail(RECORDING_BUSY)
      s.recorder.session = null
      return json(200, emptyRecording("idle"))
    }
    /* As Go's closeFlows: the body's one optional clientIP, then UniFi OS's that takes none, then the slot. Closes the open flows
     * the sample counts and leaves a recording running. */
    const closing = req.method === "POST" && CLOSE_FLOWS.exec(rel)
    if (closing) {
      let dto
      try { dto = JSON.parse(body) } catch { dto = undefined }
      const keys = dto !== null && typeof dto === "object" && !Array.isArray(dto) ? Object.keys(dto) : null
      const repeated = (body.match(/"clientIP"\s*:/g) ?? []).length > 1
      if (keys === null || repeated || keys.length > 1 || (keys.length === 1 && (keys[0] !== "clientIP" || typeof dto.clientIP !== "string" || dto.clientIP === ""))) return fail(MALFORMED)
      const clientIP = dto.clientIP ?? ""
      const octets = clientIP.split(".")
      const canonical = octets.length === 4 && octets.every((o) => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255)
      if (clientIP !== "" && (!canonical || clientIP === "0.0.0.0" || octets[0] === "127")) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "Use the client's IPv4 address." })
      const id = decodeURIComponent(closing[1])
      if (id === GATEWAY && clientIP !== "") return fail({ status: 400, kind: "validation", reason: "badQuery", message: "UniFi OS traffic has no LAN client." })
      if (!view().slots.some((slot) => slot.id === id)) return fail({ status: 404, kind: "validation", reason: "slotGone", message: "That slot is gone." })
      s.closedFlows.push({ slot: id, clientIP })
      const lan = isLan(id)
      const destroy = s.tcpDestroyAvailable
      const closes = (f) => f.slot === id && (clientIP === "" || f.clientIP === clientIP) && (lan || (f.network === "tcp" && destroy) || (clientIP === "" && f.network === "udp"))
      const closed = s.activity.items.filter(closes)
      s.activity.items = s.activity.items.filter((f) => !closes(f))
      const flows = (network) => closed.filter((f) => network === undefined || f.network === network).reduce((n, f) => n + f.flows, 0)
      if (lan) return json(200, { tcpClosed: 0, tcpSkipped: 0, tcpSupported: true, udpReset: false, lanClosed: flows() }, { "Cache-Control": "no-store" })
      return json(200, { tcpClosed: flows("tcp"), tcpSkipped: 0, tcpSupported: destroy, udpReset: clientIP === "", lanClosed: 0 }, { "Cache-Control": "no-store" })
    }
    /* As Go's startDNSProbe and dnsProbeResult: a check is of one slot's, for two minutes. The fake can't hear the browser's lookup, so
     * `dnsHits` says what reaches it, and nothing does while it doesn't intercept. */
    const probeStart = req.method === "POST" ? DNS_PROBE.exec(rel) : null
    const probeRead = GET ? DNS_PROBE_RESULT.exec(rel) : null
    if (probeStart || probeRead) {
      if (probeStart && body !== "" && body.trim().replace(/\s+/g, "") !== "{}") return fail(MALFORMED)
      const id = decodeURIComponent((probeStart ?? probeRead)[1])
      const slot = view().slots.find((x) => x.id === id)
      if (!slot) return fail({ status: 404, kind: "validation", reason: "slotGone", message: "That slot is gone." })
      if (!isSmartDns(slot.ingress)) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "Choose a Network routing slot." })
      if (!slot.smartDns.dnsEnabled) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "DNS checks require a route with domain rules." })
      const { dnsReady, contentFiltering } = slot.smartDns
      if (probeStart) {
        const nonce = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("")
        const now = clockNow()
        for (const [key, probe] of s.dnsProbes) {
          if (Date.parse(probe.expiresAt) <= now) s.dnsProbes.delete(key)
        }
        if (s.dnsProbes.size >= DNS_PROBE_LIMIT) s.dnsProbes.delete(s.dnsProbes.keys().next().value)
        const probe = { slot: id, createdAt: slot.createdAt, nonce, hostname: `${nonce}.check.sidegate.internal`, bridges: slot.ingress.interfaces, expiresAt: new Date(now + DNS_PROBE_MS).toISOString() }
        s.dnsProbes.set(nonce, probe)
        return json(200, { nonce, hostname: probe.hostname, bridges: probe.bridges, expiresAt: probe.expiresAt }, { "Cache-Control": "no-store" })
      }
      const nonce = decodeURIComponent(probeRead[2])
      const probe = s.dnsProbes.get(nonce)
      if (!probe || probe.slot !== id || clockNow() >= Date.parse(probe.expiresAt)) return fail({ status: 404, kind: "validation", reason: "noRoute", message: "That DNS probe is unknown or expired." })
      const at = new Date(clockNow()).toISOString()
      for (const [family, hears] of [["ipv4", "dnsReady"], ["ipv6", "ipv6Redirect"]]) {
        const hit = s.dnsHits[family]
        const { bridge: on, clientIP } = hit === null || typeof hit === "string" ? { clientIP: hit } : hit
        const heard = slot.smartDns.bridges.find((row) => row[hears] && probe.bridges.includes(row.bridge) && (on === undefined || row.bridge === on))
        if (probe[family] || !heard || clientIP === null) continue
        probe[family] = { observed: true, bridge: heard.bridge, clientIP, at }
        patchSmartDns(id, { [`${family}Probe`]: { nonce, clientIP, at } }, heard.bridge)
        announce("slot", { slot: id })
      }
      const missed = { observed: false, clientIP: "", at: null }
      return json(200, { nonce, hostname: probe.hostname, bridges: probe.bridges, dnsReady, contentFiltering, ipv4: probe.ipv4 ?? missed, ipv6: probe.ipv6 ?? missed }, { "Cache-Control": "no-store" })
    }
    if (GET && rel === "api/resources") return json(200, s.resources)
    if (rel === "api/settings" && req.method === "PUT") {
      const problem = precondition(req, s.settings, "malformed")
      if (problem) return fail(problem)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode({ analyticsRetentionDays: "int" }, value)
      if (!input) return fail(UNFORMED)
      const [least, most] = [LIMITS.minRetentionDays, LIMITS.maxRetentionDays]
      if (input.analyticsRetentionDays < least || input.analyticsRetentionDays > most) return fail({ status: 422, kind: "validation", reason: "retentionRange", message: `analyticsRetentionDays is outside ${least}..${most}.` })
      storeSettings(input)
      return json(200, s.settings)
    }
    if (rel === "api/settings/updates" && req.method === "PUT") {
      const problem = precondition(req, s.settings, "malformed")
      if (problem) return fail(problem)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode({ checkForUpdates: "*bool", releaseCandidates: "*bool" }, value)
      if (!input || input.checkForUpdates === null || input.releaseCandidates === null) return fail(UNFORMED)
      storeSettings(input)
      return json(200, s.settings)
    }
    if (GET && rel === "api/update") return json(200, updateView())
    if (rel === "api/update/check" && req.method === "POST") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      if (!goDecode({ auto: "bool" }, value) || typeof value?.auto !== "boolean") return fail(UNFORMED)
      if (updateView().releases) checkForUpdate(value.auto)
      else if (!value.auto) return fail(NO_RELEASES)
      return json(200, updateView())
    }
    /* As Go's: one update at a time. A press while one runs is answered with it, and its id is the daemon's. */
    if (rel === "api/update" && req.method === "POST") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      if (!goDecode({ version: "string", restartsCore: "bool" }, value) || typeof value?.version !== "string" || typeof value.restartsCore !== "boolean") return fail(UNFORMED)
      const { releases, offered, running } = updateView()
      if (!releases) return fail(NO_RELEASES)
      if (!running) {
        if (!offered) return fail({ status: 422, kind: "validation", reason: "nothingNewer", message: "No newer release is offered." })
        if (offered.version !== value.version || offered.restartsCore !== value.restartsCore) return fail({ status: 422, kind: "validation", reason: "offerChanged", message: "That isn't what is offered now." })
        s.update = { ...s.update, running: { attempt: (++s.cursor).toString(16).padStart(16, "0"), version: offered.version }, pressedAt: now(), attemptCandidates: s.settings.releaseCandidates }
      }
      return json(202, updateView())
    }
    /* As Go's: the key is tried on UniFi before it is stored, and never comes back. */
    if (rel === "api/unifi/key" && req.method === "PUT") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const key = typeof value?.key === "string" ? value.key.trim() : ""
      if (Object.keys(value ?? {}).length !== 1 || key === "" || /\s/.test(key)) return fail({ status: 400, kind: "validation", reason: "malformed", message: "The key must be one line." })
      if (s.unifiKeyAnswer === "keyRefused") return fail({ status: 422, kind: "validation", reason: "keyRefused", message: "UniFi refused that key." })
      if (s.unifiKeyAnswer === "notAnswering") return fail({ status: 422, kind: "validation", reason: "notAnswering", message: "UniFi didn't answer. Try again." })
      s.unifiTrouble = null
      s.unifiAcceptedAt = now()
      // Simulate the first successful inventory pass that the daemon starts on accepting the key.
      s.vpnClients = { ...s.vpnClients, known: true }
      emit("slot")
      return json(200, {})
    }
    /* As Go's: nothing UniFi last said outlives the key. */
    if (rel === "api/unifi/key" && req.method === "DELETE") {
      s.unifiTrouble = "noKey"
      s.unifiAcceptedAt = null
      s.vpnClients = noVpnClients
      for (const [id, slot] of s.slots) if (slot.unifi) s.slots.set(id, { ...slot, unifi: { ...slot.unifi, known: false, client: "none", routes: [], trouble: null } })
      emit("slot")
      return json(200, {})
    }
    if (GET && rel === "api/events") {
      if (s.eventsFail > 0) { s.eventsFail--; entry.status = 502; res.writeHead(502, { "Content-Type": "text/html" }); return res.end("<h1>502 Bad Gateway</h1>") }
      entry.status = 200
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
      res.write(": connected\n\n")
      awaitQuiet(res)
      req.on("close", () => { clearTimeout(sse.get(res)); sse.delete(res) })
      return
    }
    const exitRefusal = exitRefusalOf
    /* As Go's putGateway and PutGateway, at the Gateway services slot's reserved ID: off, If-None-Match: * with its Exit, and its
     * apps or none, turns it on; on, If-Match with its version replaces its apps, its Exit (which ends a timed switch) or both, or
     * turns it off. Never Block. A write that leaves it on, on a gateway with unifi-core.service, puts unifi-core's drop-in in place
     * first, and refuses without its group. */
    const GATEWAY_PATH = `api/slots/${GATEWAY}`
    if (rel === GATEWAY_PATH && req.method === "PUT") {
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const decoded = goDecode(GATEWAY_INPUT, value)
      if (decoded === undefined) return fail(UNFORMED)
      /* The Exit as sent: Go's decode fills a field left out with its zero, which no Exit's arm admits. */
      const input = { ...decoded, exit: decoded.exit && value.exit }
      if (input.enabled === null) return fail({ status: 400, kind: "validation", reason: "malformed", message: "enabled is true or false." })
      if (input.exit && badExit(input.exit, true)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "An Exit is one server, group, source, route, all servers, Direct or Block." })
      if (input.exit?.kind === "block") return fail({ status: 422, kind: "validation", reason: "gatewayBlock", message: "The Gateway services exit can't be Block: choose Direct, or turn it off." })
      const g = s.gateway
      const unsupported = input.enabled ? refuseUnsupported("gateway") : null
      if (unsupported) return fail(unsupported)
      const installs = input.enabled && g.core
      if (installs && !g.group) return fail({ status: 409, kind: "conflict", reason: "osUnavailable", message: "This gateway has no unifi-core group, so the Gateway services exit can't take UniFi OS." })
      const placed = g.placed
      if (installs) g.placed = true
      const refusal = putGateway(input, req.headers["if-none-match"] === "*" ? 0 : Number(String(req.headers["if-match"]).replace(/"/g, "")))
      /* Whatever came of it, the drop-in goes unless the exit as it then stands is on; one put back for a write refused is the
       * gateway's read's news, which moves no revision. */
      if (!g.row) Object.assign(g, { placed: false, live: false })
      if (refusal) {
        if (g.placed !== placed) announce("host")
        return fail(refusal)
      }
      emit("slot", { slot: GATEWAY })
      return json(200, gatewayOut())
    }
    /* As Go's EditGateway: a slot's edit of the exit while it is on, never a rename or a new ingress, never to Block. */
    if (rel === GATEWAY_PATH && req.method === "PATCH") {
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const { edit, refusal } = decodeSlotEdit(value, body)
      if (refusal) return fail(refusal)
      /* Its apps change by a PUT: its edit takes a slot's arms but setIngress. */
      if (edit.kind === "setIngress") return fail({ status: 400, kind: "validation", reason: "malformed", message: "A slot's edit is a rename, a setIngress, a setExit with a duration, a keep or a revertNow." })
      if (edit.kind === "setExit" && badExit(edit.exit, true)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "An Exit is one server, group, source, route, all servers, Direct or Block." })
      if (edit.kind === "setExit" && edit.duration !== "always" && !HOLDS.includes(edit.duration.seconds)) return fail(HOLD_REFUSED)
      const BLOCKED = { status: 422, kind: "validation", reason: "gatewayBlock", message: "The Gateway services exit can't be Block: choose Direct, or turn it off." }
      if (edit.kind === "setExit" && edit.exit.kind === "block") return fail(BLOCKED)
      const row = s.gateway.row
      if (!row) return fail({ status: 404, kind: "validation", reason: "gatewayOff", message: "The Gateway services exit is off." })
      if (req.headers["if-match"] !== `"${row.version}"`) return fail({ status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: row.version })
      const unsupported = refuseUnsupported("gateway")
      if (unsupported) return fail(unsupported)
      if (edit.kind === "rename") return fail({ status: 422, kind: "validation", reason: "malformed", message: "The Gateway services exit has no name to change." })
      const base = row.revert?.exit ?? row.exit
      let { exit, revert } = row
      switch (edit.kind) {
        case "keep": revert = null; break
        case "revertNow": exit = base; revert = null; break
        case "setExit":
          exit = edit.exit
          revert = edit.duration !== "always" && !sameExit(edit.exit, base) ? { exit: base, at: new Date(clockNow() + edit.duration.seconds * 1000).toISOString() } : null
      }
      if (exit.kind === "block") return fail(BLOCKED)
      const changes = !sameExit(exit, row.exit) || JSON.stringify(revert) !== JSON.stringify(row.revert)
      const refusedExit = changes && !sameExit(exit, row.exit) && !sameExit(exit, base) ? exitRefusal(exit, true) : null
      if (refusedExit) return fail(refusedExit)
      if (changes) editGateway(row, { exit, revert })
      emit("slot", { slot: GATEWAY })
      return json(200, gatewayOut())
    }
    /* As Go's restartOS: unifi-core restarts into its group while the exit takes it and the drop-in is in place. */
    if (rel === "api/host/restart-os" && req.method === "POST") {
      const g = s.gateway
      if (!g.row || !g.core) return fail({ status: 409, kind: "conflict", reason: "osTierOff", message: "The Gateway services exit doesn't take UniFi OS." })
      if (!g.placed) return fail({ status: 409, kind: "conflict", reason: "dropInMissing", message: "unifi-core's drop-in isn't in place and loaded. Re-apply Gateway services to put it back." })
      g.live = true
      g.restarts++
      emit("host")
      return json(202, {})
    }
    const slotRoute = rel.match(/^api\/slots\/([^/]+)$/)
    if (slotRoute && req.method === "PUT" && req.headers["if-none-match"] === "*") {
      const id = decodeURIComponent(slotRoute[1])
      const existing = s.slots.get(id)
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value: input, problem: unread } = parse()
      if (unread) return fail(unread)
      /* As Go's SlotInputDTO: an ingress left out or null is one of no kind. */
      const whole = input !== null && typeof input === "object" && !Array.isArray(input)
      const { ingress: sent = null, ...rest } = whole ? input : {}
      const decoded = sent === null ? { ingress: {} } : decodeIngress(sent)
      if (!goDecode(SLOT, whole ? rest : input) || decoded.refusal) return fail(UNFORMED)
      if (badExit(input?.exit, true)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "An Exit is one server, group, source, route, all servers, Direct or Block." })
      const misnamed = nameRefusal(input.name ?? "")
      if (misnamed) return fail(misnamed)
      const change = ingressChange(decoded.ingress, false)
      if (change.refusal) return fail(change.refusal)
      const problem = slotIdRefusal(id) ?? precondition(req, existing, "slotGone") ?? slotNameTaken(id, input.name)
      if (problem) return fail(problem)
      const refusedExit = exitRefusal(input.exit, true)
      if (refusedExit) return fail(refusedExit)
      const unsupported = refuseUnsupported(change.ingress.kind)
      if (unsupported) return fail(unsupported)
      if (change.ingress.kind === "vpnClient" && s.unifiTrouble === "noKey") return fail(NO_KEY)
      if (change.ingress.kind === "vpnClient" && clientsFull()) return fail(CLIENTS_FULL)
      const listener = change.ingress.kind !== "vpnClient" ? prepareLan(id, undefined, change) : { ingress: change.ingress, password: null }
      if (listener.refusal) return fail(listener.refusal)
      const next = revised(undefined, id, (s.deletedAt.get(id) ?? 0) + 1, { name: input.name.trim(), exit: input.exit, ingress: listener.ingress }, s.routes, s.catalogue)
      keepPassword(id, listener.password)
      s.slots.set(id, next)
      refreshUsedBy()
      emit("slot", { slot: id })
      /* As Go's: the write answers before policy elects, so a slot coming onto the VPN reads checking in its answer. */
      return json(200, slotOut(onVpn(input.exit) ? { ...next, status: "checking", server: null, appliedServer: null, runtime: { ...next.runtime, applied: { kind: "down", reason: "unselected" } } } : next))
    }
    if (slotRoute && req.method === "PUT") {
      const id = decodeURIComponent(slotRoute[1])
      const existing = s.slots.get(id)
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const { edit, refusal } = decodeSlotEdit(value, body)
      if (refusal) return fail(refusal)
      const misnamed = edit.kind === "rename" ? nameRefusal(edit.name) : null
      if (misnamed) return fail(misnamed)
      if (edit.kind === "setExit" && badExit(edit.exit, true)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "An Exit is one server, group, source, route, all servers, Direct or Block." })
      if (edit.kind === "setExit" && edit.duration !== "always" && !HOLDS.includes(edit.duration.seconds)) return fail(HOLD_REFUSED)
      const change = edit.kind === "setIngress" ? ingressChange(decodeIngress(edit.ingress).ingress, true) : null
      if (change?.refusal) return fail(change.refusal)
      const problem = slotIdRefusal(id) ?? precondition(req, existing, "slotGone")
      if (problem) return fail(problem)
      /* A slot the host can't run takes a new name alone. */
      const unsupported = edit.kind === "rename" ? null : refuseUnsupported(existing.ingress.kind)
      if (unsupported) return fail(unsupported)
      /* As Go's EditSlot.perform: a setIngress changes how a listener listens, never its kind, and one that changes nothing keeps
       * the version. */
      if (change) {
        if (existing.ingress.kind !== change.ingress.kind) return fail(INGRESS_REFUSED("A slot keeps its ingress type."))
        const listener = prepareLan(id, existing.ingress, change)
        if (listener.refusal) return fail(listener.refusal)
        if (!listener.changed) {
          emit("slot", { slot: id })
          return json(200, slotOut(existing))
        }
        keepPassword(id, listener.password)
        forgetBridges(id, listener.ingress.interfaces)
        const next = editSlot(id, existing, { name: existing.name, exit: existing.exit, revert: existing.revert, ingress: listener.ingress })
        emit("slot", { slot: id })
        return json(200, slotOut(next))
      }
      const taken = edit.kind === "rename" && nameKey(edit.name) !== nameKey(existing.name) ? slotNameTaken(id, edit.name) : null
      if (taken) return fail(taken)
      /* As Go's SlotEdit.next: a pick of the Exit a timed switch returns to goes back there at once, whatever the hold; a pick of
       * the Exit it is on, for a hold, starts the hold again toward the same return; a switch on top of a timed one returns where
       * the first would have; and no switch is timed to return where it already is. */
      const base = existing.revert?.exit ?? existing.exit
      let { name, exit, revert } = existing
      switch (edit.kind) {
        case "rename": name = edit.name.trim(); break
        case "keep": revert = null; break
        case "revertNow": exit = base; revert = null; break
        case "setExit":
          exit = edit.exit
          revert = edit.duration !== "always" && !sameExit(edit.exit, base) ? { exit: base, at: new Date(clockNow() + edit.duration.seconds * 1000).toISOString() } : null
      }
      if (name === existing.name && sameExit(exit, existing.exit) && JSON.stringify(revert) === JSON.stringify(existing.revert)) {
        emit("slot", { slot: id })
        return json(200, slotOut(existing))
      }
      /* An Exit the slot is on, or one its timed switch returns to, needs no admission. */
      const refusedExit = !sameExit(exit, existing.exit) && !sameExit(exit, base) ? exitRefusal(exit, true) : null
      if (refusedExit) return fail(refusedExit)
      const next = editSlot(id, existing, { name, exit, revert })
      emit("slot", { slot: id })
      return json(200, slotOut(onVpn(exit) && !onVpn(existing.exit)
        ? { ...next, status: "checking", server: null, appliedServer: existing.appliedServer, runtime: { ...next.runtime, applied: existing.runtime.applied } }
        : next))
    }
    if (slotRoute && req.method === "DELETE") {
      const id = decodeURIComponent(slotRoute[1])
      const existing = s.slots.get(id)
      const refused = deleteRefused(req, existing, slotIdRefusal(id))
      if (refused) return fail(refused)
      if (!existing) return fail({ status: 404, kind: "validation", reason: "slotGone", message: "That slot is gone." })
      if (existing.unifi && s.unifiTrouble === "keyRefused") return fail({ status: 422, kind: "validation", reason: "keyRefused", message: "UniFi refused that key." })
      if (existing.unifi && s.unifiTrouble === "notAnswering") return fail({ status: 503, kind: "unavailable", reason: "notAnswering", message: "UniFi didn't answer. Try again." })
      if (s.unifiTrouble !== "noKey" && existing.unifi?.routes.length) return fail({ status: 409, kind: "referenced", reason: "routed", message: "UniFi routes still point at this slot." })
      s.deletedAt.set(id, existing.version)
      s.slots.delete(id)
      s.passwords.delete(id)
      for (const facts of [s.smartDns, s.listeners, s.ordinals]) facts.delete(id)
      refreshUsedBy()
      emit("slot", { slot: id })
      return json(200, {})
    }
    const routeAt = rel.match(/^api\/routes\/([^/]+)$/)
    const invalid = (reason, message, at = {}) => fail({ status: 422, kind: "validation", reason, message, ...at })
    if (routeAt && req.method === "PUT") {
      const id = decodeURIComponent(routeAt[1])
      const existing = s.routes.get(id)
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      if (!goDecode(ROUTE, value)) return fail(UNFORMED)
      /* What was sent, null read as Go reads it: an empty request. */
      const input = { name: "", ...value }
      /* As Go's tryRoute: the default and each rule as the handler reads them, before anything stored is. */
      if (badExit(input.default)) return invalid("malformed", "An Exit is one server, group or source, all servers, Direct or Block.")
      if (!Array.isArray(input.rules)) return fail({ status: 400, kind: "validation", reason: "malformed", message: "A route's rules is a list, [] for none." })
      const rules = []
      for (const [i, sent] of input.rules.entries()) {
        const r = sent ?? {}
        if (!Array.isArray(r.inline) || !Array.isArray(r.refs)) return invalid("malformed", "A rule's inline and refs are lists, [] for none.", { ruleIndex: i })
        const inline = []
        for (const [j, entry] of r.inline.entries()) {
          const read = parseEntry(entry)
          if (read.fault) return invalid("badRuleEntry", `"${entry}" is no domain or public IPv4 range.`, { ruleIndex: i, entryIndex: j, entry, fault: read.fault })
          if (!inline.includes(read.at)) inline.push(read.at)
        }
        if (inlineBytes(r.inline) > LIMITS.maxInlineBytes) return invalid("tooManyEntries", `A rule holds at most ${LIMITS.maxInlineEntries} entries of its own, in ${LIMITS.maxInlineBytes} bytes.`, { ruleIndex: i })
        const badId = r.id ? idRefusal(r.id, "rule") : null
        if (badId) return fail(badId)
        if (r.exit?.kind === "route" && !badExit(r.exit, true)) return invalid("malformed", "A route can't point at another route.", { ruleIndex: i })
        if (badExit(r.exit)) return invalid("malformed", "An Exit is one server, group or source, all servers, Direct or Block.")
        rules.push({ id: r.id || `rule${++s.cursor}`, inline, refs: r.refs.map((x) => ({ source: x?.source ?? "", slice: x?.slice ?? "" })), exit: r.exit })
      }
      /* As Go's PutRoute.perform. */
      const problem = precondition(req, existing, "routeGone")
      if (problem) return fail(problem)
      const badId = existing ? null : idRefusal(id, "route")
      if (badId) return fail(badId)
      const misnamed = nameRefusal(input.name)
      if (misnamed) return fail(misnamed)
      if ((!existing || nameKey(existing.name) !== nameKey(input.name)) && [...s.routes.values()].some((r) => r.id !== id && nameKey(r.name) === nameKey(input.name))) return invalid("nameTaken", "That name is already in use.")
      if (!existing && rules.length === 0) return invalid("ruleMissing", "A new route needs at least one rule.")
      if (rules.length > MAX_RULES) return invalid("tooManyRules", `A route takes at most ${MAX_RULES} rules.`)
      const [ids, refs] = [new Set(), new Set()]
      for (const [i, r] of rules.entries()) {
        const at = { ruleIndex: i }
        if (ids.has(r.id)) return invalid("malformed", `rule "${r.id}" is malformed or repeated`, at)
        if (r.inline.length + r.refs.length === 0) return invalid("ruleEmpty", "A rule matches at least one entry or list.", at)
        if (r.inline.length > LIMITS.maxInlineEntries || inlineBytes(r.inline) > LIMITS.maxInlineBytes) return invalid("tooManyEntries", "A rule holds too many entries of its own.", at)
        if (r.refs.length > LIMITS.maxRefs) return invalid("tooManyEntries", `A rule matches at most ${LIMITS.maxRefs} lists.`, at)
        for (const ref of r.refs) {
          const key = `${ref.source}\0${ref.slice}`
          if (ref.source === "" || refs.has(key)) return invalid("repeatedRef", "A route matches each list once.", at)
          refs.add(key)
        }
        ids.add(r.id)
      }
      if (!existing || !sameExit(existing.default, input.default)) {
        const refusedDefault = exitRefusal(input.default)
        if (refusedDefault) return fail(refusedDefault)
      }
      /* As Go's admitRules: each ref, then the rule's Exit unless the rule kept it. */
      const had = new Set((existing?.rules ?? []).flatMap((r) => r.refs.map((ref) => `${ref.source}\0${ref.slice}`)))
      const was = new Map((existing?.rules ?? []).map((r) => [r.id, r]))
      const loaded = new Map()
      for (const [i, r] of rules.entries()) {
        for (const ref of r.refs) {
          const refused = admitRef(ref, had.has(`${ref.source}\0${ref.slice}`), loaded)
          if (refused) return fail({ ...refused, ruleIndex: i, ref })
        }
        if (was.has(r.id) && sameExit(was.get(r.id).exit, r.exit)) continue
        const refusedExit = exitRefusal(r.exit)
        if (refusedExit) return fail({ ...refusedExit, ruleIndex: i })
      }
      for (const [i, r] of rules.entries()) {
        const { domains, ips } = unionOf(r, loaded)
        if (domains + ips === 0) return invalid("sliceEmpty", "That rule matches nothing yet.", { ruleIndex: i })
      }
      const route = { id, revision: (existing?.revision ?? s.deletedAt.get(`route/${id}`) ?? 0) + 1, name: input.name.trim(), default: input.default, rules }
      for (const [key, sl] of loaded) {
        const [source, name] = key.split("\0")
        const l = s.lists.get(source)
        s.lists.set(source, { ...l, slices: { ...l.slices, [name]: sl } })
      }
      s.routes.set(id, route)
      collectSlices()
      syncSlotsOn(id)
      refreshUsedBy()
      emit("route")
      return json(200, routeOut(route))
    }
    if (routeAt && req.method === "DELETE") {
      const id = decodeURIComponent(routeAt[1])
      const existing = s.routes.get(id)
      const refused = deleteRefused(req, existing)
      if (refused) return fail(refused)
      if (!existing) return fail({ status: 404, kind: "validation", reason: "routeGone", message: "That route is gone." })
      const used = routeUsedBy(id)
      if (used.length > 0) return fail({ status: 409, kind: "referenced", reason: "inUse", message: `This route is used by ${routeNames(used)}. Change their Exit first.`, usedBy: used })
      s.deletedAt.set(`route/${id}`, existing.revision)
      s.routes.delete(id)
      collectSlices()
      refreshUsedBy()
      emit("route")
      return json(200, {})
    }
    const groupRoute = rel.match(/^api\/groups\/([^/]+)$/)
    if (rel === "api/groups/preview" && req.method === "POST") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode({ members: MEMBERS }, value)
      if (!input) return fail(UNFORMED)
      input.members = decodeMembers(input.members)
      const refusedMembers = membersRefusal(input.members)
      if (refusedMembers) return fail(refusedMembers)
      return json(200, { matched: matchedBy(input.members, s.catalogue, s.reads) })
    }
    if (groupRoute && req.method === "PUT") {
      const id = decodeURIComponent(groupRoute[1])
      const existing = s.groups.get(id)
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const creates = req.headers["if-none-match"] === "*"
      const input = goDecode({ name: "string", members: MEMBERS, ticked: ["string"] }, value)
      const ticks = input?.ticked
      if (!input || !ticks) return fail(UNFORMED)
      input.members = decodeMembers(input.members)
      const refusedMembers = membersRefusal(input.members)
      if (refusedMembers) return fail(refusedMembers)
      const problem = precondition(req, existing, "groupGone") ?? (input.name.trim() === "" ? { status: 422, kind: "validation", reason: "nameMissing", message: "A group needs a name." } : null)
        ?? (existing ? null : idRefusal(id, "group"))
      if (problem) return fail(problem)
      const known = input.members.sources.values.filter((source) => s.sources.has(source))
      if (known.length === 0 && input.members.sources.values.length > 0) return fail({ status: 422, kind: "validation", reason: "sourcesGone", message: "Every source this group named is gone." })
      if (ticks.includes("") || new Set(ticks).size !== ticks.length) return fail({ status: 422, kind: "validation", reason: "malformed", message: "A server is empty or repeated." })
      const members = { ...input.members, sources: { ...input.members.sources, values: known } }
      const retained = new Set(existing?.ticked)
      const present = new Set(s.catalogue.filter((x) => x.presence !== "tombstone").map((x) => x.id))
      if (ticks.some((l) => !retained.has(l) && !present.has(l))) return fail({ status: 422, kind: "validation", reason: "serverGone", message: "That server is gone." })
      if (creates && (!conditioned(members) || (members.box === "ticked" && ticks.length === 0))) return fail({ status: 422, kind: "validation", reason: "ruleMissing", message: "A new group needs a filter, or Box is ticked with a server ticked." })
      const next = groupView(id, (existing?.revision ?? s.deletedAt.get(`group/${id}`) ?? 0) + 1, { name: input.name, members, ticked: ticks }, existing?.usedBy ?? [], s.catalogue, s.reads)
      s.groups.set(id, next)
      emit("group")
      return json(200, groupOut(next))
    }
    if (groupRoute && req.method === "DELETE") {
      const id = decodeURIComponent(groupRoute[1])
      const existing = s.groups.get(id)
      const refused = deleteRefused(req, existing)
      if (refused) return fail(refused)
      if (!existing) return fail({ status: 404, kind: "validation", reason: "groupGone", message: "That group is gone." })
      if (existing.usedBy.length) return fail({ status: 409, kind: "referenced", reason: "inUse", message: `Used by ${routeNames(existing.usedBy.map(asUsage))}.`, usedBy: existing.usedBy.map(asUsage) })
      s.deletedAt.set(`group/${id}`, existing.revision)
      s.groups.delete(id)
      emit("group")
      return json(200, {})
    }
    const subRoute = rel.match(/^api\/sources\/([^/]+)$/)
    if (subRoute && req.method === "DELETE") {
      const id = decodeURIComponent(subRoute[1])
      const problem = deleteRefused(req, s.sources.get(id)) ?? removeSource(id)
      return problem ? fail(problem) : json(200, {})
    }
    if (subRoute && req.method === "PUT") {
      const id = decodeURIComponent(subRoute[1])
      const existing = s.sources.get(id)
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode(SOURCE, value)
      if (!input) return fail(UNFORMED)
      const { origin } = input
      const badOrigin = originRefusal(origin)
      if (badOrigin) return fail(badOrigin)
      const manual = origin.kind === "manual"
      const name = input.name.trim()
      const conflict = precondition(req, existing, "sourceGone")
      /* The new URL of a source as the page has it is read before the write, which a stale one never gets to. */
      const { refused, servers } = existing && conflict ? {} : readNewUrl(existing, input)
      const problem = refused ?? (existing ? null : idRefusal(id, "source")) ?? (manual && name === "" ? sourceRefusal("nameMissing", "A source without a URL needs a name.") : null) ?? conflict
        ?? (existing && existing.origin.kind !== origin.kind ? sourceRefusal("originFixed", "A source can't change between a URL and pasted text.") : null)
        ?? (!existing && !manual && origin.url === null ? sourceRefusal("urlMissing", "A new source needs a URL.") : null)
        ?? (!existing && manual && origin.text === null ? sourceRefusal("textMissing", "A new source needs text.") : null)
      if (problem) return fail(problem)
      const base = existing ?? newSource(id, manual ? { kind: "manual" } : newRemote())
      if (manual && origin.text !== null) return json(200, pasteOver({ ...base, name, nameSet: true }, readPasted(origin.text)))
      let next = { ...base, revision: base.revision + 1, name, nameSet: name !== "" }
      if (!manual) {
        const url = origin.url?.trim() ?? s.secrets.get(id)?.url ?? null
        const host = origin.url === null ? next.origin.host ?? "" : canonicalUrl(url).authority.replace(/:\d+$/, "")
        s.secrets.set(id, { url })
        next.origin = { ...next.origin, host, userAgent: origin.userAgent || DEFAULT_AGENT, refreshEverySeconds: origin.refreshEverySeconds, paused: origin.paused }
        if (servers) next = replaceServers(next, servers)
        next.name ||= next.origin.provider.title || (url === null ? host : new URL(url).hostname)
      }
      next = ordered(next, s.catalogue)
      s.sources.set(id, next)
      if (servers) resolveGroups()
      emit("source", { source: id })
      return json(200, sourceView(next))
    }
    /* As Go's: a pasted source's servers a few at a time, and their text. */
    const notManual = { status: 422, kind: "validation", reason: "notManual", message: "Only a pasted source has servers and text of its own." }
    const sourceGone = { status: 404, kind: "validation", reason: "sourceGone", message: "That source is gone." }
    const serverGone = { status: 404, kind: "validation", reason: "serverGone", message: "That server is gone." }
    /* A read of text, as Go's pastedSource: no source is gone, and one with a URL has none. */
    const pastedOf = (id) => {
      const sub = s.sources.get(decodeURIComponent(id))
      return !sub ? { refused: sourceGone } : sub.origin.kind !== "manual" ? { refused: notManual } : { sub }
    }
    const sourceText = rel.match(/^api\/sources\/([^/]+)\/text$/)
    if (GET && sourceText) {
      const { sub, refused } = pastedOf(sourceText[1])
      if (refused) return fail(refused)
      return json(200, { text: pastedText(itemsOf(sub.id)) })
    }
    const serverText = rel.match(/^api\/sources\/([^/]+)\/servers\/([^/]+)\/text$/)
    if (GET && serverText) {
      const { sub, refused } = pastedOf(serverText[1])
      if (refused) return fail(refused)
      const item = itemsOf(sub.id).find((i) => i.id === decodeURIComponent(serverText[2]))
      return item ? json(200, { text: item.entry.text }) : fail(serverGone)
    }
    const servers = rel.match(/^api\/sources\/([^/]+)\/servers(?:\/([^/]+))?$/)
    if (servers && !GET) {
      const serverId = servers[2] === undefined ? null : decodeURIComponent(servers[2])
      if ((serverId === null) !== (req.method === "POST") || (serverId !== null && !["PUT", "DELETE"].includes(req.method))) return fail({ status: 404, kind: "validation", reason: "noRoute", message: "No such route." })
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      let read = null
      if (req.method !== "DELETE") {
        const { value, problem: unread } = parse()
        if (unread) return fail(unread)
        const input = goDecode({ text: "string" }, value)
        if (!input) return fail(UNFORMED)
        read = readPasted(input.text)
        const badText = textRefusal(read)
        if (badText) return fail(badText)
      }
      const { sub, refused } = pastedOf(servers[1])
      if (refused) return fail(refused)
      const stale = precondition(req, sub, "sourceGone")
      if (stale) return fail(stale)
      const items = itemsOf(sub.id)
      if (serverId !== null && !items.some((i) => i.id === serverId)) return fail(serverGone)
      if (req.method === "DELETE") {
        const using = usedWhere(({ exit }) => exit?.kind === "server" && exit.server === serverId)
        if (using.length) return fail({ status: 409, kind: "referenced", reason: "inUse", message: `This server is used by ${routeNames(using)}. Change their Exit first.`, usedBy: using })
        return json(200, deletePasted(sub, serverId))
      }
      if (serverId !== null && read.servers.length > 1) return fail(sourceRefusal("tooManyServers", "Enter one server at a time."))
      const listed = read.servers.find((entry) => items.some((i) => i.id !== serverId && i.entry.key === entry.key))
      if (listed) return fail(sourceRefusal("alreadyListed", `${listed.label} is already in this source.`))
      return json(200, serverId === null ? addPasted(sub, read) : editPasted(sub, serverId, read))
    }
    const refreshes = rel.match(/^api\/sources\/([^/]+)\/refreshes$/)
    if (GET && refreshes) {
      const id = decodeURIComponent(refreshes[1])
      if (!s.sources.has(id)) return fail({ status: 404, kind: "validation", reason: "sourceGone", message: "That source is gone." })
      return json(200, s.refreshes.get(id) ?? [])
    }
    const sourceUrl = rel.match(/^api\/sources\/([^/]+)\/url$/)
    if (GET && sourceUrl) {
      const secret = s.secrets.get(decodeURIComponent(sourceUrl[1]))
      return secret?.url ? json(200, { url: secret.url }) : fail({ status: 404, kind: "validation", reason: "notRemote", message: "That source has no URL." })
    }
    const recreate = rel.match(/^api\/slots\/([^/]+)\/client\/(enable|recreate)$/)
    if (recreate && req.method === "POST") {
      const target = s.slots.get(decodeURIComponent(recreate[1]))
      const badId = slotIdRefusal(decodeURIComponent(recreate[1]))
      if (badId) return fail(badId)
      if (!target) return fail({ status: 404, kind: "validation", reason: "slotGone", message: "That slot is gone." })
      const needs = recreate[2] === "enable" ? "disabled" : "deleted"
      /* A proxy's or a forward's slot has no VPN Client in UniFi, so none to turn on or make again. */
      if ((target.unifi?.client ?? "none") !== needs) return fail({ status: 422, kind: "validation", reason: needs === "disabled" ? "clientNotDisabled" : "clientPresent", message: needs === "disabled" ? "This slot's VPN Client isn't turned off in UniFi." : "This slot's VPN Client is still in UniFi." })
      s.slots.set(target.id, { ...target, unifi: { ...target.unifi, client: "present" } })
      emit("slot", { slot: target.id })
      return json(202, {})
    }
    const refresh = rel.match(/^api\/sources\/([^/]+)\/refresh$/)
    if (refresh && req.method === "POST") {
      const target = s.sources.get(decodeURIComponent(refresh[1]))
      const { value, problem: unread } = body ? parse() : { value: {} }
      if (unread) return fail(unread)
      const input = goDecode({ userAgent: "*string" }, value)
      if (!input) return fail(UNFORMED)
      const badAgent = agentRefusal(input.userAgent ?? "")
      if (badAgent) return fail(badAgent)
      if (!target) return fail({ status: 404, kind: "validation", reason: "sourceGone", message: "That source is gone." })
      if (target.origin.kind !== "remote") return fail({ status: 422, kind: "validation", reason: "notRemote", message: "Only a source with a URL refreshes." })
      /* As Go's: another agent is stored with the refresh, with no precondition, and moves the source's revision. */
      const agent = typeof input.userAgent === "string" ? input.userAgent || DEFAULT_AGENT : target.origin.userAgent
      if (agent !== target.origin.userAgent) s.sources.set(target.id, { ...target, revision: target.revision + 1, origin: { ...target.origin, userAgent: agent } })
      emit("source", { source: target.id })
      return json(202, {})
    }
    const annSeen = rel.match(/^api\/sources\/([^/]+)\/announcement\/seen$/)
    if (annSeen && req.method === "PUT") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      if (!goDecode({ seen: "string" }, value) || typeof value?.seen !== "string") return fail(UNFORMED)
      const seen = value.seen.trim()
      if ([...seen].length > 4096) return fail(sourceRefusal("malformed", "Announcement text is too long."))
      const target = s.sources.get(decodeURIComponent(annSeen[1]))
      if (!target) return fail({ status: 404, kind: "validation", reason: "sourceGone", message: "That source is gone." })
      if (target.origin.kind !== "remote") return fail(sourceRefusal("notRemote", "Only a source with a URL has provider announcements."))
      const next = target.origin.seenAnnouncement === seen ? target : { ...target, origin: { ...target.origin, seenAnnouncement: seen } }
      s.sources.set(target.id, next)
      emit("source", { source: target.id })
      return json(200, sourceView(next))
    }
    const probe = rel.match(/^api\/servers\/([^/]+)\/probe$/)
    if (probe && req.method === "POST") {
      const id = probe[1]
      if (!s.catalogue.some((l) => l.id === id)) return fail({ status: 404, kind: "validation", reason: "notTestable", message: "The core can't run that server, or it left its source." })
      const value = id === "l-ams" ? 111 : 222
      const at = now()
      /* As Go's: the answer comes once the server's record holds the pass, so the servers read right after show it online. */
      s.lineages = s.lineages.map((l) => (l.id !== id ? l : {
        ...l, health: { ...l.health, verdict: "succeeded", current: true, checkedAt: at, pingAt: at, lastOnlineAt: at, pingP50Ms: l.health.pingP50Ms ?? value, pingP95Ms: l.health.pingP95Ms ?? value },
      }))
      return json(200, { lineage: id, verdict: "succeeded", pingMs: value, newConnectionMs: value, at })
    }
    /* As Go's lists: a feed's URL read before the write that needs it, refused by why it failed, and holding what the read found. */
    /** What a URL holds as the fake reads it: a code a test seeds, a profile, a bundle, or one list. */
    const fetchSource = async (url) => {
      if (s.listFetchMs) await new Promise((r) => setTimeout(r, s.listFetchMs))
      if (s.listFetchAnswer) return { code: s.listFetchAnswer }
      const profile = s.listProfiles.get(url) ?? null
      if (profile) return { shape: "profile", profile }
      const bundle = bundleAt(s.listBundles, url)
      return bundle ? { shape: "geodat", bundle } : { shape: "single", entries: s.listFetchEntries }
    }
    const holdsOfRead = (read) => (read.shape === "single" ? { kind: "single" }
      : read.shape === "geodat" ? { kind: "geodat", format: read.bundle.format }
      : { kind: "profile", profileName: read.profile.name, order: read.profile.order ?? ["block", "proxy", "direct"], defaultExit: read.profile.defaultExit })
    const synced = () => ({ outcome: "ok", checkedAt: now(), workedAt: now(), updatedAt: now(), failures: 0, failureCode: null, retryAfter: null, missingTags: [] })
    const urlRefusal = (raw) => (typeof raw !== "string" || raw.trim() === "" ? { status: 422, kind: "validation", reason: "urlMissing", message: "A feed needs a URL." }
      : isDeeplink(raw) ? DEEPLINK
      : canonicalUrl(raw) === null ? { status: 422, kind: "validation", reason: "notHttps", message: "The feed's URL must be an https address." } : null)
    const feedAt = (key) => [...s.lists.values()].toSorted((a, b) => bytewise(a.id, b.id)).find((l) => l.kind === "feed" && canonicalUrl(l.url)?.key === key)
    const duplicate = (l) => fail({ status: 409, kind: "conflict", reason: "duplicateUrl", message: `${l.name} already reads that URL.`, existingSourceId: l.id, existingName: l.name })
    const listGone = (message = "That list is gone.") => fail({ status: 404, kind: "validation", reason: "listGone", message })
    const listNameTaken = (id, name) => [...s.lists.values()].some((l) => l.id !== id && nameKey(l.name) === nameKey(name))
    const stale = (revision) => fail({ status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision })
    /** What every route's rules stand for now, by `source\0slice`. */
    const standsFor = () => new Set([...s.routes.values()].flatMap((r) => r.rules.flatMap((x) => x.refs.map((ref) => `${ref.source}\0${ref.slice}`))))
    /** A feed's slices after a read of a new URL: each stored slice takes it, and one a rule stands for that the URL lacks refuses it. */
    const reread = (l, read) => {
      if (read.shape === "single") return { slices: { "": slice({ ...read.entries, updatedAt: now() }) } }
      const used = standsFor()
      const slices = {}
      if (read.shape === "geodat") {
        for (const name of Object.keys(l.slices)) {
          const tag = read.bundle.tags.find((t) => t.name === name)
          if (tag) slices[name] = tagSlice(tag, now())
          else if (used.has(`${l.id}\0${name}`)) return { refusal: fetchRefusal("missing_tag", [name]) }
        }
        return { slices, catalog: read.bundle.tags }
      }
      for (const b of read.profile.buckets) slices[b.cell] = cellOf(b, now())
      for (const name of Object.keys(l.slices)) {
        if (!slices[name] && used.has(`${l.id}\0${name}`)) return { refusal: { status: 422, kind: "validation", reason: "bucketRemoved", message: `The new URL's profile has no ${name}, which a route matches.` } }
      }
      return { slices, profile: read.profile }
    }

    const listAt = rel.match(/^api\/lists(?:\/([^/]+))?$/)
    if (listAt && req.method === "PUT") {
      const given = listAt[1] === undefined ? null : decodeURIComponent(listAt[1])
      const creates = given === null
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      if (creates && (req.headers["if-none-match"] !== "*" || req.headers["if-match"] !== undefined)) return fail({ status: 428, kind: "validation", reason: "preconditionMissing", message: "Send If-None-Match: * to create." })
      if (!creates && req.headers["if-none-match"] !== undefined) return fail({ status: 428, kind: "validation", reason: "preconditionMissing", message: "Send If-Match to change a list." })
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode(LIST, value)
      if (!input) return fail(UNFORMED)
      const misnamed = nameRefusal(input.name)
      if (misnamed) return fail(misnamed)
      const id = given ?? `list${++s.cursor}`
      const existing = s.lists.get(id)
      const matches = existing !== undefined && req.headers["if-match"] === `"${existing.revision}"`
      let entries = null
      let read = null
      if (input.kind === "manual") {
        if (input.url !== null || input.refreshEverySeconds !== null || input.paused !== null) return invalid("malformed", "Pasted text has no URL or schedule.")
        if (input.text !== null) {
          entries = readEntries(input.text)
          if (entries.refusal) return fail(entries.refusal)
        }
      } else if (input.kind === "feed") {
        if (input.text !== null) return invalid("malformed", "A feed has no pasted text.")
        if (input.refreshEverySeconds !== null && !(input.refreshEverySeconds === 0 || (input.refreshEverySeconds >= MIN_REFRESH && input.refreshEverySeconds <= MAX_REFRESH))) return invalid("badRefresh", "A feed refreshes every 15 minutes to 7 days.")
        if (input.url === null && creates) return invalid("urlMissing", "A feed needs a URL.")
        if (input.url !== null) {
          const unfit = urlRefusal(input.url)
          if (unfit) return fail(unfit)
          const key = canonicalUrl(input.url).key
          const rotates = creates || (matches && existing.kind === "feed" && canonicalUrl(existing.url)?.key !== key)
          if (rotates) {
            const other = feedAt(key)
            if (other && other.id !== id) return duplicate(other)
            if (creates && listNameTaken(id, input.name)) return invalid("nameTaken", "That name is already in use.")
            read = await fetchSource(input.url)
            if (read.code) return fail(fetchRefusal(read.code))
          }
        }
      } else return invalid("malformed", "A list is pasted text or a feed.")
      /* As Go's PutList.perform. */
      if (!creates && !existing) return listGone()
      if (!creates && !matches) return stale(existing.revision)
      if (existing && (existing.kind === "manual") !== (input.kind === "manual")) return invalid("originFixed", "A list can't change between pasted text and a feed.")
      if ((!existing || nameKey(existing.name) !== nameKey(input.name)) && listNameTaken(id, input.name)) return invalid("nameTaken", "That name is already in use.")
      const revision = (existing?.revision ?? s.deletedAt.get(`list/${id}`) ?? 0) + 1
      const name = input.name.trim()
      let next
      if (input.kind === "manual") {
        if (!existing && input.text === null) return invalid("textMissing", "A new list needs text.")
        next = entries === null ? { ...existing, revision, name }
          : { kind: "manual", id, revision, name, text: input.text, slices: { "": slice({ domains: [...entries.domains], ips: [...entries.ips], skipped: entries.skipped, updatedAt: now() }) } }
      } else {
        const every = input.refreshEverySeconds === null ? null : input.refreshEverySeconds || 21_600
        const base = existing ?? feedList(id, name, { url: input.url, dueAt: now() })
        next = { ...base, revision, name, refreshEverySeconds: every ?? base.refreshEverySeconds, paused: input.paused ?? base.paused }
        if (read !== null) {
          if (existing && holdsOfRead(read).kind !== existing.holds.kind) return fail(fetchRefusal("format_changed"))
          if (existing && read.shape === "geodat" && read.bundle.format !== existing.holds.format) return fail(fetchRefusal("format_changed"))
          if (!existing && read.shape === "profile") {
            const lacking = read.profile.buckets.flatMap((b) => b.missing)
            if (lacking.length > 0) return fail(fetchRefusal("missing_tag", lacking))
            if (read.profile.buckets.length === 0) return invalid("noUsableEntries", "The routing profile holds no bucket with entries.")
          }
          const taken = existing ? reread(existing, read) : reread({ id, slices: {} }, read)
          if (taken.refusal) return fail(taken.refusal)
          next = { ...next, url: input.url.trim(), holds: holdsOfRead(read), fetch: synced(), slices: taken.slices, catalog: taken.catalog ?? [], profile: taken.profile ?? null }
        }
      }
      s.lists.set(id, next)
      emit("list")
      return json(200, listOut(next, true))
    }
    if (listAt?.[1] && req.method === "DELETE") {
      const id = decodeURIComponent(listAt[1])
      const existing = s.lists.get(id)
      const refused = deleteRefused(req, existing)
      if (refused) return fail(refused)
      if (!existing) return listGone()
      const used = listUsedBy(id)
      if (used.length > 0) return fail({ status: 409, kind: "referenced", reason: "inUse", message: `This list is used by ${routeNames(used)}. Remove it from their rules first.`, usedBy: used })
      s.deletedAt.set(`list/${id}`, existing.revision)
      s.lists.delete(id)
      emit("list")
      return json(200, {})
    }
    const listPart = rel.match(/^api\/lists\/([^/]+)\/(text|url|catalog|refresh)$/)
    if (listPart) {
      const [l, part] = [s.lists.get(decodeURIComponent(listPart[1])), listPart[2]]
      if (GET && part === "text") return l?.kind === "manual" ? json(200, { revision: l.revision, text: l.text }) : listGone("That list has no pasted text.")
      if (GET && part === "url") return l?.kind === "feed" ? json(200, { revision: l.revision, url: l.url }) : listGone("That list has no URL.")
      if (GET && part === "catalog") {
        if (l?.kind !== "feed" || l.holds.kind !== "geodat") return listGone("That list is no bundle.")
        const listed = new Set(l.catalog.map((t) => t.name))
        const tags = [
          ...l.catalog.map((t) => ({ name: t.name, domains: t.domains, ips: t.ips, skipped: t.skipped, loaded: Boolean(l.slices[t.name]?.updatedAt), failure: l.slices[t.name]?.failure ?? null })),
          ...Object.entries(l.slices).filter(([name]) => !listed.has(name)).map(([name, sl]) => ({ name, domains: sl.domainCount, ips: sl.ipCount, skipped: sl.skipped, loaded: Boolean(sl.updatedAt), failure: sl.failure })),
        ].toSorted((a, b) => bytewise(a.name, b.name))
        return json(200, { revision: l.revision, tags })
      }
      if (req.method === "POST" && part === "refresh") {
        if (body) return fail({ status: 400, kind: "validation", reason: "malformed", message: "A refresh has no body." })
        if (l?.kind !== "feed") return listGone()
        /* As Go's: the read runs after the 202, and its outcome lands as the feed's next check. */
        setTimeout(() => {
          const current = s.lists.get(l.id)
          if (current?.kind !== "feed") return
          const at = now()
          // A successful re-read of the same feed resets its displayed age. Only new contents move updatedAt.
          const fetch = { ...current.fetch, checkedAt: at }
          if (fetch.outcome !== "failed") {
            fetch.workedAt = at
            fetch.outcome = fetch.updatedAt === null ? "ok" : "unchanged"
            fetch.updatedAt ??= at
          }
          s.lists.set(l.id, { ...current, fetch })
          emit("list")
        }, 250)
        emit("list")
        return json(202, {})
      }
    }
    if (rel === "api/lists/inspect" && req.method === "POST") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode({ url: "*string", sourceId: "*string" }, value)
      if (!input) return fail(UNFORMED)
      if ((input.url === null) === (input.sourceId === null)) return invalid("malformed", "Inspect a URL or a feed.")
      let url
      let existingSourceId
      if (input.url !== null) {
        const unfit = urlRefusal(input.url)
        if (unfit) return fail(unfit)
        const existing = feedAt(canonicalUrl(input.url).key)
        if (existing) return json(200, { kind: "existing", existingSourceId: existing.id, name: existing.name, holds: holdsOut(existing) })
        url = input.url
      } else {
        const stored = s.lists.get(input.sourceId)
        if (stored?.kind !== "feed") return listGone("That feed is gone.")
        url = stored.url
        existingSourceId = stored.id
      }
      const read = await fetchSource(url)
      if (read.code) return fail(fetchRefusal(read.code))
      const counts = ({ name, domains, ips, skipped }) => ({ name, domains, ips, skipped })
      const found = read.shape === "profile" ? { format: "profile", profile: { order: ["block", "proxy", "direct"], ...read.profile, buckets: read.profile.buckets.map(({ entries: _entries, ...b }) => b) } }
        : read.shape === "geodat" ? { format: read.bundle.format, tags: read.bundle.tags.map(counts) }
        : { format: "single", entries: { domains: read.entries.domains.length, ips: read.entries.ips.length, skipped: read.entries.skipped } }
      return json(200, { kind: "inspection", ...(existingSourceId ? { existingSourceId } : {}), ...found })
    }
    if (rel === "api/match" && req.method === "POST") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      if (!goDecode(MATCH, value)) return fail(UNFORMED)
      const dest = destinationOf(value?.query ?? "")
      if (dest.refusal) return fail(dest.refusal)
      const draft = value?.draft ?? null
      if (draft !== null && (!Array.isArray(draft.rules) || draft.rules.length > MAX_RULES)) return invalid("malformed", "A draft's rules is a list of at most 32.")
      /* As Go's verdictOf: each rule's entries, then what it refers to, the first to match winning. */
      const verdictOf = (rules) => {
        const v = { winner: null, shadowed: [], earlierOtherKind: [], matchedRefs: [], matchedInline: [] }
        rules.forEach((r, i) => {
          let [matched, other] = [false, false]
          for (const entry of r.inline) {
            const set = isDomainEntry(entry) ? { domains: [entry], ips: [] } : { domains: [], ips: [entry] }
            if (destinationIn(dest, set)) {
              matched = true
              v.matchedInline.push({ ruleIndex: i, entry })
            }
            other ||= dest.kind === "domain" ? set.ips.length > 0 : set.domains.length > 0
          }
          for (const ref of r.refs) {
            const sl = sliceAt(ref.source, ref.slice)
            if (!sl) continue
            other ||= dest.kind === "domain" ? sl.ipCount > 0 : sl.domainCount > 0
            if (destinationIn(dest, sl)) {
              matched = true
              v.matchedRefs.push({ ruleIndex: i, source: ref.source, slice: ref.slice })
            }
          }
          if (matched && v.winner === null) v.winner = i
          else if (matched) v.shadowed.push(i)
          if (other && v.winner === null) v.earlierOtherKind.push(i)
        })
        return v
      }
      const out = {
        kind: dest.kind, normalized: dest.normalized,
        matchedSlices: allSlices().filter((sl) => destinationIn(dest, sl)).map(({ source, slice: name }) => ({ source, slice: name })),
        routes: [...s.routes.values()].toSorted((a, b) => bytewise(a.id, b.id)).map((r) => ({ route: r.id, revision: r.revision, ...verdictOf(r.rules) })),
      }
      if (draft === null) return json(200, out)
      const [unloadedRefs, faults] = [[], []]
      const rules = draft.rules.map((sent, i) => {
        const r = sent ?? {}
        const inline = []
        for (const [j, raw] of (r.inline ?? []).entries()) {
          const read = parseEntry(raw)
          if (read.fault) faults.push({ ruleIndex: i, entryIndex: j, entry: raw, fault: read.fault })
          else inline.push(read.at)
        }
        const refs = (r.refs ?? []).map((x) => ({ source: x?.source ?? "", slice: x?.slice ?? "" }))
        for (const ref of refs) {
          const l = s.lists.get(ref.source)
          if (!l || !validSlice(l, ref.slice) || !l.slices[ref.slice]) unloadedRefs.push({ ruleIndex: i, ...ref })
        }
        return { inline, refs }
      })
      return json(200, { ...out, draft: { ...verdictOf(rules), unloadedRefs, faults } })
    }
    if (rel.startsWith("api/")) return fail({ status: 404, kind: "validation", reason: "noRoute", message: "No such route." })

    if (serveStatic) return serveStatic(rel, req, res, entry)
    entry.status = 404
    res.writeHead(404)
    res.end()
  }

  return {
    handle,
    reset,
    log: () => s.log,
      slot: (id) => s.slots.get(id),
      slots: () => [...s.slots.values()],
      group: (id) => s.groups.get(id),
      groups: () => [...s.groups.values()],
      catalogue: () => s.catalogue,
      settings: () => s.settings,
      sseClients: () => sse.size,
      set: (patch) => Object.assign(s, patch),
      /** The Gateway services exit as the fake holds it: its row while on, and the gateway's tiers and drop-in. */
      gateway: () => s.gateway,
      /** Seeds the Gateway services exit, `gatewayHost`'s fields over its own, and what it uses with it. */
      setGateway(host) {
        s.gateway = gatewayHost(host)
        refreshUsedBy()
      },
      /** Replaces the gateway's probed kernel/tool capabilities and announces a host change. */
      setCapabilities(caps) {
        s.gateway.capabilities = normalizeCapabilities(caps)
        announce("host")
      },
      /** The gateway's own read changes: its tiers, its interfaces, the drop-in placed or gone, unifi-core restarted into its group. */
      changeHost(patch) {
        Object.assign(s.gateway, patch)
        emit("host")
      },
      /** The daemon's word of the Gateway services slot's row changes: `patch` over it as it stands. */
      changeGateway(patch) {
        s.gateway.row = { ...s.gateway.row, ...patch }
        emit("slot", { slot: GATEWAY })
      },
      /** A proxy slot's password as stored, which no view holds, or undefined. */
      password: (id) => s.passwords.get(id),
      /** Holds every GET of `rel` not yet answered until the release, which answers each as things then stand. Held here, where
       * the answer is made, a change made meanwhile is in no answer before the release, whenever the page sent its read. */
      holdReads(rel) {
        let release
        const held = new Promise((done) => { release = done })
        s.readHolds[rel] = { held, release }
        return () => { delete s.readHolds[rel]; release() }
      },
      /** The runtime shows a held move: what the slot is on is now applied. */
      readback(id) {
        const current = s.slots.get(id)
        const { applied } = running(leafExitOf(current.exit), s.catalogue)
        const rules = current.rules.map((r) => (r.pending ? { ...r, appliedServer: r.server, pending: false, applied: running(r.exit, s.catalogue).applied } : r))
        s.slots.set(id, { ...current, rules, appliedServer: current.server, pending: false, runtime: { ...current.runtime, applied } })
        emit("slot", { slot: id })
      },
      /** Another writer renames a slot. */
      renameSlot(id, name) {
        const current = s.slots.get(id)
        s.slots.set(id, revised(current, id, current.version + 1, { name, exit: current.exit, revert: current.revert, rules: current.rules }, s.routes, s.catalogue))
        emit("slot", { slot: id })
      },
      route: (id) => s.routes.get(id),
      routes: () => [...s.routes.values()],
      /** Another writer changes a route, or deletes it with `null`. `announce` false is a change the page hasn't heard of yet. */
      changeRoute(id, patch, { announce = true } = {}) {
        const current = s.routes.get(id)
        if (patch === null) {
          s.deletedAt.set(`route/${id}`, current.revision)
          s.routes.delete(id)
        } else {
          s.routes.set(id, { ...current, ...patch, revision: current.revision + 1 })
          syncSlotsOn(id)
        }
        refreshUsedBy()
        if (announce) emit("route")
        else s.revision++
      },
      /** Another writer deletes a slot. Its id's revisions carry on if it is ever created again. */
      deleteSlot(id) {
        s.deletedAt.set(id, s.slots.get(id).version)
        s.slots.delete(id)
        refreshUsedBy()
        emit("slot", { slot: id })
      },
      /** Another writer renames a group. */
      renameGroup(id, name) {
        const current = s.groups.get(id)
        s.groups.set(id, { ...current, name, revision: current.revision + 1 })
        emit("group")
      },
      /** Another writer deletes a group. Its id's revisions carry on if it is ever created again. */
      deleteGroup(id) {
        s.deletedAt.set(`group/${id}`, s.groups.get(id).revision)
        s.groups.delete(id)
        emit("group")
      },
      list: (id) => s.lists.get(id),
      lists: () => [...s.lists.values()],
      /** Another writer changes a list, or deletes it with `null`. */
      changeList(id, patch) {
        const current = s.lists.get(id)
        if (patch === null) {
          s.deletedAt.set(`list/${id}`, current.revision)
          s.lists.delete(id)
        } else s.lists.set(id, { ...current, ...patch, revision: current.revision + 1 })
        emit("list")
      },
      /** A read of a feed ends: it worked, bringing `slices` (patches by slice name), or failed for `failureCode`. No revision moves. */
      fetchedList(id, { failureCode = null, missingTags = [], slices = {} } = {}) {
        const current = s.lists.get(id)
        const { fetch } = current
        const next = failureCode ? { ...fetch, outcome: "failed", checkedAt: now(), failures: fetch.failures + 1, failureCode, missingTags }
          : { ...fetch, outcome: "ok", checkedAt: now(), workedAt: now(), updatedAt: now(), failures: 0, failureCode: null, retryAfter: null, missingTags: [] }
        const patched = Object.fromEntries(Object.entries(slices).map(([name, patch]) => [name, { ...current.slices[name], ...patch }]))
        s.lists.set(id, { ...current, fetch: next, slices: { ...current.slices, ...patched } })
        announce("list")
      },
      /** The daemon's word of one rule of a slot changes: `patch` over it as it stands. */
      changeRule(slotId, ruleId, patch) {
        const current = s.slots.get(slotId)
        s.slots.set(slotId, { ...current, rules: current.rules.map((r) => (r.id === ruleId ? { ...r, ...patch } : r)) })
        emit("slot", { slot: slotId })
      },
      /** Another writer deletes a source. */
      deleteSource(id) {
        const problem = removeSource(id)
        if (problem) throw new Error(`deleteSource ${id}: ${problem.message}`)
      },
      source: (id) => s.sources.get(id),
      /** The write-only fields as stored: the view never shows them. */
      secrets: (id) => s.secrets.get(id),
      sources: () => [...s.sources.values()],
      /** Another writer renames a source. */
      renameSource(id, name) {
        const current = s.sources.get(id)
        s.sources.set(id, { ...current, name, revision: current.revision + 1 })
        emit("source", { source: id })
      },
      /** The recorder as the fake holds it, or null: its owner token, state and rows, and `elsewhere` for another tab's. */
      recording: () => s.recorder.session,
      /** Whether the gateway's kernel can close single TCP sockets, as every RecordingView says it. */
      setTcpDestroyAvailable: (on) => { s.tcpDestroyAvailable = on },
      /** Each Close active sessions taken, `{ slot, clientIP }` in order. */
      closedFlows: () => s.closedFlows,
      /** A route decision or a LAN meter's open reaches the running recording, as Go's webhook and listeners deliver them: `{ slot,
       * destination, ... }` with an optional `clientIP` and the `clientName` UniFi lists for it. */
      recordHit: (hit) => { if (s.recorder.session) recordEvent(s.recorder.session, hit) },
      /** What stops a recording by itself: `capped` at the row limit, `interrupted` by a core restart, `dropped` events. */
      recordTrouble: ({ capped, interrupted, dropped } = {}) => {
        const session = s.recorder.session
        if (!session) return
        if (capped !== undefined) session.capped = capped
        if (interrupted !== undefined) session.interrupted = interrupted
        if (dropped !== undefined) session.dropped = dropped
      },
      /** Another tab starts its own recording, which this one only reads as busy, or with `null` it ends. */
      recordElsewhere: (on = true) => {
        s.recorder.session = null
        if (on) openRecording("another-tab-secret-token", "", clockNow()).elsewhere = true
      },
      /** The daemon's clock moves on by `ms`, and every timed switch that falls due by then returns. */
      elapse(ms) {
        s.clockSkew += ms
        expireDue()
      },
      /** Another writer changes a slot, or deletes it with `null`. `announce` false is a change the page hasn't heard of yet. */
      changeSlot(id, patch, { announce = true } = {}) {
        const current = s.slots.get(id)
        if (patch === null) {
          s.deletedAt.set(id, current.version)
          s.slots.delete(id)
        } else s.slots.set(id, { ...current, ...patch, ...unifiNamed({ ...current, ...patch }, patch.name ?? current.unifi?.name), version: current.version + 1 })
        refreshUsedBy()
        if (announce) emit("slot", { slot: id })
        else s.revision++
      },
      /** The runtime reports Network routing anew: `patch` over what it says of every bridge, or of `bridge` alone, as
       * `{ contentFiltering: true }` or `{ errorCode: "smart_dns_routing" }`. */
      changeSmartDns(id, patch, bridge) {
        patchSmartDns(id, patch, bridge)
        emit("slot", { slot: id })
      },
      /** A proxy or forward fails on some of its bridges: `{ br20: "port_busy" }`, or `{}` once it listens on them all. */
      failListener(id, faults) {
        s.listeners.set(id, faults)
        emit("slot", { slot: id })
      },
      /** The addresses a check's queries come from, over the ones set, alone or as `{ bridge, clientIP }`: null for a family that never
       * reaches the gateway. */
      setDnsHits: (hits) => { s.dnsHits = { ...s.dnsHits, ...hits } },
      /** Another writer changes a setting. */
      changeSettings: (patch) => storeSettings(patch),
      /** The disk stops taking writes, `{ kind, since }`, or takes them again, null. */
      changeStorage(fault) {
        s.storageFault = fault
        announce("state")
      },
      /** A refresh changes the source's servers without moving its revision. `announce` false is one the page hasn't heard of. */
      refreshDocument(id, { addServer, announce = true } = {}) {
        const current = s.sources.get(id)
        if (addServer) s.catalogue = [...s.catalogue, addServer]
        s.sources.set(id, ordered(current, s.catalogue))
        if (announce) emit("source", { source: id })
      },
      /** The owner's UniFi routes come to point at a slot's VPN Client. */
      reference: (id) => {
        const slot = s.slots.get(id)
        s.slots.set(id, { ...slot, unifi: { ...slot.unifi, routes: [{ name: "To EU", kind: "traffic route", enabled: true, killSwitch: false }] } })
      },
      /** The update that runs ends: `outcome`, and for failed a `reason`. */
      endUpdate({ outcome, reason = null, message = null }) {
        const { running: { attempt, version }, pressedAt } = s.update
        s.update = { ...s.update, running: null, last: { attempt, version, at: pressedAt, outcome, reason, message } }
      },
      rotateToken: () => { s.token = `token-${Number(s.token.split("-")[1]) + 1}` },
      /** The reference feed joins Aurora as a second source. The servers labelled in `missing` left the feed. */
      addAcme({ missing = [] } = {}) {
        const { servers, source: sub } = acme()
        s.catalogue = [...s.catalogue, ...servers.map((l) => (missing.includes(l.label) ? { ...l, presence: "missing", missingSince: now() } : l))]
        s.sources.set(sub.id, ordered(sub, s.catalogue))
        s.secrets.set(sub.id, { url: "https://acme.example/sub" })
      },
      /** Another writer pastes source `id`, the servers `text` lists. Their ids, in its order. */
      pasteSource(id, name, text) {
        pasteOver({ ...newSource(id, { kind: "manual" }), name, nameSet: true }, readPasted(text))
        return itemsOf(id).map((i) => i.id)
      },
      /** Another writer adds the servers `text` lists to pasted source `id`, as its Add servers does. */
      addPastedServers: (id, text) => { addPasted(s.sources.get(id), readPasted(text)) },
      /** Another writer changes a group or a source, as a slot that leaves it changes them. */
      changeOwner(kind, id, patch) {
        const store = kind === "group" ? s.groups : s.sources
        store.set(id, { ...store.get(id), ...patch })
        emit(kind, kind === "group" ? {} : { source: id })
      },
      /** Probes change what the daemon says of the servers. */
      updateServers(catalogue) {
        s.catalogue = catalogue
        emit("catalogue")
      },
      prependServer() {
        s.catalogue = [server("l-ber", "Berlin", "DE", 12), ...s.catalogue]
        s.sources.set("aurora", ordered(s.sources.get("aurora"), s.catalogue))
        emit("catalogue")
      },
      /** Server `id` left its source's feed: it stays in the catalogue, missing, and its source and groups rank it no
       * more. The real daemon's control commits no command, so the page hears of it and the view's revision stays. */
      missServer(id) {
        const left = s.catalogue.find((l) => l.id === id)
        s.catalogue = s.catalogue.map((l) => (l.id === id ? { ...l, presence: "missing", missingSince: now() } : l))
        const owner = s.sources.get(left.source)
        s.sources.set(owner.id, { ...ordered(owner, s.catalogue), stored: owner.stored - 1, missing: owner.missing + 1 })
        resolveGroups()
        announce("catalogue")
        announce("source", { source: owner.id })
        announce("group")
      },
      /** Simulates a remote source refresh completing cleanly, updating checkedAt and refresh history. */
      completeSourceRefresh(id) {
        const current = s.sources.get(id)
        if (!current || current.origin.kind !== "remote") return
        const at = now()
        const fetch = { ...current.origin.fetch, checkedAt: at, failures: 0, failureCode: null }
        s.sources.set(id, { ...current, origin: { ...current.origin, fetch } })
        const list = s.refreshes.get(id) ?? []
        s.refreshes.set(id, [{ at, outcome: "unchanged", failureCode: null, wanExcluded: false, added: 0, changed: 0, missing: 0 }, ...list])
        emit("source", { source: id })
      },
      /** The daemon stops: the stream drops and every API request fails until `start`. */
      stop() {
        s.stopped = true
        dropStreams()
      },
      start: () => { s.stopped = false },
      dropEvents: dropStreams,
      closeSse: dropStreams,
  }
}
