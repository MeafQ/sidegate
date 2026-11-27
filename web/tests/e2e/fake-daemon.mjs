// A stand-in for the gateway daemon's HTTP API, serving a live build of the page. It enforces the contract in ../../API.md:
// CSRF and an Idempotency-Key on every mutation, JSON on one that has a body, a key replayed with the same request
// answered with its first response and refused with any other, If-Match on replace, If-None-Match: * on create, a 412
// that names the revision stored, and an SSE change feed. With `unifi` set to a token it also plays UniFi's login in front:
// see `unifiLogin`.
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { checkKey, KEY_REUSED, rememberAnswer } from "./idempotency.mjs"

const H = (hours) => new Date(Date.now() - hours * 3600e3).toISOString()
const now = () => new Date().toISOString()

const NOT_SET = { not: false, values: [] }
const holds = (condition, value) => condition.values.length === 0 || condition.values.includes(value) !== condition.not

export const server = (id, label, cc, ping, rest = {}) => ({
  id, source: "aurora", label, name: { remarks: label, tag: null }, home: id, number: null, country: { code: cc, source: "rule" }, presence: "present", supported: true, udp: "passed",
  seen: [{ config: label, configKey: id, tag: "", position: 1 }],
  protocol: "vless", transport: "tcp", missingSince: null,
  health: { verdict: "succeeded", checkedAt: H(0.1), pingAt: ping === null ? null : H(0.1), current: true, pingP50Ms: ping, pingP95Ms: ping === null ? null : Math.round(ping * 1.4), newConnectionP50Ms: ping === null ? null : ping * 3, newConnectionP95Ms: ping === null ? null : ping * 5, score: ping === null ? null : Math.round(ping * 1.04), factor: 1.04, incidents7d: 0, seenDays: 5.2, seenWorking7dMs: 7 * 86_400_000, lastFailureAt: null, firstSeenAt: H(24 * 30) },
  ...rest,
})

/** Aurora over the default catalogue of three: by score Frankfurt, Amsterdam, Paris. */
export const source = (revision) => ({
  id: "aurora", revision, name: "Aurora", nameSet: true, firstChoice: "l-fra", order: ["l-fra", "l-ams", "l-par"], preferred: null, moves7d: 0,
  origin: {
    kind: "remote", host: "", userAgent: "Happ/3.0.0", refreshEverySeconds: 21600, paused: false,
    provider: {
      title: "Aurora", announcement: "", supportUrl: "", profileUrl: "", suggestedRefreshSeconds: null,
      quota: { upload: null, download: null, limit: null, expires: null, refills: null, observedAt: null },
    },
    fetch: { checkedAt: H(1), updatedAt: H(1), failures: 0, failureCode: null }, dueAt: H(-2),
  },
  feed: null, stored: 3, missing: 0, resolved: ["l-ams", "l-fra", "l-par"], usedBy: [], removes: [], diagnostics: [], addedAt: H(24 * 30),
})

/** Go's caps, as internal/daemon's TestWireSamples writes them. */
const LIMITS = JSON.parse(fs.readFileSync(new URL("../wire/limits.json", import.meta.url), "utf8"))
const ACME_FEED = JSON.parse(fs.readFileSync(new URL("../../../internal/catalogue/testdata/acme-shape.json", import.meta.url), "utf8"))
const FLAG = /[\u{1F1E6}-\u{1F1FF}]/gu
/** Go's PlainLabel: no flags, runs of space as one, and a label of nothing but flags kept. */
const plain = (label) => label.replace(FLAG, " ").split(/\s+/).filter(Boolean).join(" ") || label
/** Go's oneFlag: the one distinct flag a text carries, else null. */
const oneFlag = (text) => {
  const codes = new Set([...text.matchAll(/([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/gu)].map((m) => String.fromCharCode(m[1].codePointAt(0) - 0x1f1e6 + 65, m[2].codePointAt(0) - 0x1f1e6 + 65)))
  return codes.size === 1 ? [...codes][0] : null
}
/** Pings that rank the six servers named after a config in neither feed nor name order. */
const ACME_PING = { DE: 40, NL: 25, SE: 55, BG: 30, US: 120, RO: 35 }

const bytewise = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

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
 * its most frequent tag alone. A part of flags alone is no part. Its country is the one flag its tags carry, else the home's remarks'. */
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
    const country = oneFlag(tags.join(" ")) ? { code: oneFlag(tags.join(" ")), source: "tagFlag" } : home && oneFlag(home.remarks) ? { code: oneFlag(home.remarks), source: "configFlag" } : { code: null, source: "unknown" }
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
 * "string", "bool", "int", "float", "*string", a one-item array for a list, or an object of fields. */
const ZERO = { string: "", bool: false, int: 0, float: 0 }
const goDecode = (shape, value) => {
  if (shape === "*string") return value === null || typeof value === "string" ? value : undefined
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
const EXIT = { kind: "string", server: "string", group: "string", source: "string", split: "string" }
const SLOT = { name: "string", exit: EXIT }
/** As Go's decodeSlotEdit: each arm of a slot's edit by its keys, spelled exactly. */
const SLOT_EDIT_FIELDS = { rename: ["kind", "name"], setExit: ["duration", "exit", "kind"], keep: ["kind"], revertNow: ["kind"] }
const SLOT_EDIT_ARMS = { status: 400, kind: "validation", reason: "malformed", message: "A slot's edit is a rename, a setExit with a duration, a keep or a revertNow." }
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
  if ("duration" in value) {
    const d = value.duration
    const rawInt = !/"seconds"\s*:\s*[^,}\s]*[.eE]/.test(raw)
    const timed = d !== null && typeof d === "object" && !Array.isArray(d) && JSON.stringify(Object.keys(d)) === '["seconds"]' && Number.isInteger(d.seconds) && d.seconds > 0 && rawInt
    if (d !== "always" && !timed) return { refusal: UNFORMED }
  }
  return { edit: value }
}
const PIN_REFUSED = { status: 422, kind: "validation", reason: "malformed", message: "A pin holds for 1, 4 or 24 hours." }
/** As Go's PreferInputDTO: exactly {"seconds": n}, n a whole number and no null, then n one of Go's Holds, as the seconds or the
 * refusal. "always" is no pin. */
function decodePreferInput(raw) {
  let value
  try { value = JSON.parse(raw) } catch { return { refusal: UNFORMED } }
  if (value === null || typeof value !== "object" || Array.isArray(value) || JSON.stringify(Object.keys(value)) !== '["seconds"]') return { refusal: UNFORMED }
  const rawInt = !/"seconds"\s*:\s*[^,}\s]*[.eE]/.test(raw)
  if (!Number.isSafeInteger(value.seconds) || !rawInt) return { refusal: UNFORMED }
  return HOLDS.includes(value.seconds) ? { seconds: value.seconds } : { refusal: PIN_REFUSED }
}
const SPLIT_ROUTE = { name: "string", default: EXIT, rules: [{ id: "string", list: "string", exit: EXIT }] }
const PICK = { kind: "string", tags: ["string"], bucket: "string" }
const RULE_LIST = { name: "string", origin: { kind: "string", text: "*string", sourceId: "*string", pick: { pointer: PICK } } }
const RULE_SOURCE = { name: "string", url: "string", refreshEverySeconds: "float", paused: "bool", initial: { kind: "string", listName: "*string", tags: ["string"] } }
const SOURCE = { name: "string", origin: { kind: "string", url: "*string", userAgent: "string", refreshEverySeconds: "float", paused: "bool", text: "*string" } }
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

/** The fake reads a pasted list as Go does for what the contract sends: a line with a scheme is a server. */
const pasted = (text) => /:\/\//.test(text ?? "")

/** Go's rulelist.IsDeeplink: a Happ or INCY deeplink, which pins the lists it names, and its refusal. */
const isDeeplink = (text) => /^(happ|incy):\/\//i.test(String(text).replace(/^\uFEFF/, "").trim())
const DEEPLINK = { status: 422, kind: "validation", reason: "deeplinkNotSupported", message: "A happ:// or incy:// link pins the lists it names, so it never refreshes. Use the routing profile's JSON URL instead." }
/** Go's caps on rules and rule lists. */
const MAX_RULES = LIMITS.maxRules
const MAX_ENTRIES = LIMITS.maxRuleEntries
const MAX_TEXT = LIMITS.maxManualRuleBytes
const MIN_REFRESH = LIMITS.minRefreshSeconds
const MAX_REFRESH = LIMITS.maxRefreshSeconds
/** Go's unroutable ranges, as first octets and prefixes a check reaches. */
const PRIVATE = [[0, 8], [10, 8], [127, 8], [100 * 256 + 64, 10, 2], [169 * 256 + 254, 16, 2], [172 * 256 + 16, 12, 2], [192 * 256 + 168, 16, 2], [224, 4], [240, 4]]
const isPrivate = ([a, b]) => PRIVATE.some(([net, bits, octets = 1]) => {
  const value = octets === 2 ? a * 256 + b : a
  const shift = octets * 8 - bits
  return value >> shift === net >> shift
})
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/
/** Go's rulelist.Parse of pasted text, for what the checks type: the domains and ranges it accepts, or its refusal. */
function parseEntries(text) {
  if (Buffer.byteLength(text) > MAX_TEXT) return { refusal: { status: 422, kind: "validation", reason: "tooLarge", message: "Too large." } }
  if (isDeeplink(text)) return { refusal: DEEPLINK }
  if (text.includes("\0") || text.startsWith("\x28\xb5\x2f\xfd") || (text.length >= 4 && text.startsWith("SRS") && text.charCodeAt(3) >= 1 && text.charCodeAt(3) <= 5)) {
    return { refusal: { status: 422, kind: "validation", reason: "unsupportedFormat", message: "Binary rule-sets (.mrs/.srs) are not supported. Use a text or JSON rule-set." } }
  }
  const [domains, ips] = [new Set(), new Set()]
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim()
    if (line.startsWith("#") || line.startsWith("//")) continue
    const entry = line.replace(/[ \t]#.*$/, "").trim().toLowerCase()
    if (entry === "") continue
    const bad = (why) => ({ refusal: { status: 422, kind: "validation", reason: "badRuleEntry", message: `${why} on line ${i + 1}.`, detail: `${why} on line ${i + 1}` } })
    const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(entry)
    if (ip) {
      const octets = ip.slice(1, 5).map(Number)
      const bits = Number(ip[5] ?? 32)
      if (octets.some((o) => o > 255) || bits > 32) return bad("Invalid entry")
      if (isPrivate(octets)) return bad("Private IP range")
      ips.add(`${octets.join(".")}/${bits}`)
      continue
    }
    if (/^[0-9a-f:]*:[0-9a-f:]*:[0-9a-f:]*(\/\d+)?$/.test(entry)) return bad("IPv6 is not supported")
    const [, scheme, name] = /^(domain:|full:|\*\.|\.)?(.*)$/.exec(entry)
    if (!HOSTNAME.test(name) || (scheme !== "domain:" && !name.includes("."))) return bad("Invalid entry")
    domains.add(`${scheme === "full:" ? "full:" : "domain:"}${name}`)
  }
  if (domains.size + ips.size === 0) return { refusal: { status: 422, kind: "validation", reason: "noUsableEntries", message: "No domains or IPs." } }
  if (domains.size + ips.size > MAX_ENTRIES) return { refusal: { status: 422, kind: "validation", reason: "tooManyEntries", message: "Too many entries." } }
  return { domainCount: domains.size, ipCount: ips.size }
}

/** A pasted rule list as Go sends it, and what it stores of it beside. `rest` changes either. */
export const ruleList = (id, name, text = "video.example\n", rest = {}) => {
  const { domainCount = 0, ipCount = 0 } = parseEntries(text)
  return { id, revision: 1, name, origin: { kind: "manual" }, domainCount, ipCount, skipped: 0, state: null, text, ...rest }
}

/** A rule source as the fake stores it, its URL beside what its view shows. */
export const ruleSource = (id, name, { url = `https://lists.example/${id}`, holds = { kind: "single" }, fetch = {}, refreshEverySeconds = 21_600, paused = false, revision = 1 } = {}) => ({
  id, revision, name, url, holds, refreshEverySeconds, paused, dueAt: H(-5),
  fetch: { outcome: "ok", checkedAt: H(1), updatedAt: H(1), failures: 0, failureCode: null, retryAfter: null, missingTags: [], ...fetch },
})
/** A list picked of a source, `entries` domains of it accepted. */
export const pickedList = (id, name, sourceId, pick, { entries = 14, ipCount = 0, skipped = 0, state = {}, revision = 1, ...rest } = {}) => ({
  id, revision, name, origin: { kind: "from", sourceId, pick }, domainCount: entries, ipCount, skipped,
  state: { updatedAt: H(1), addedAt: null, failureCode: null, missingTags: [], removedUpstream: false, ...state }, ...rest,
})
/** A single URL and its one list, both at `id`, as a test seeds them: `source` changes the source, the rest the list. */
export const remoteRuleList = (id, name, { source: of = {}, ...list } = {}) => ({ source: ruleSource(id, name, of), list: pickedList(id, name, id, { kind: "whole" }, list) })
/** What `daemon.set` takes to seed rule lists and sources: each a pasted list, or `{ source, list }` or `{ source, lists }`. */
export const seedRules = (...items) => {
  const sources = items.flatMap((i) => (i.source ? [i.source] : []))
  const lists = items.flatMap((i) => (i.source ? (i.lists ?? [i.list]) : [i]))
  return { ruleSources: new Map(sources.map((x) => [x.id, x])), ruleLists: new Map(lists.map((l) => [l.id, l])) }
}

const tagCount = (name, domains, ips = 0, skipped = 0) => ({ name, domains, ips, skipped })
/** What a geosite.dat and a geoip.dat hold, by their tags in order of name, as Go's inspection gives them. */
export const GEOSITE = { format: "geosite", tags: [tagCount("category-ads-all", 6200, 0, 12), tagCount("google", 900), tagCount("netflix", 120), tagCount("youtube", 401, 0, 4)] }
export const GEOIP = { format: "geoip", tags: [tagCount("cn", 0, 7400), tagCount("private", 0, 14), tagCount("telegram", 0, 22)] }
/** A Happ or INCY routing profile as Go's inspection gives it, its buckets in the order they match. */
const bucketInfo = (bucket, { domains = 0, ips = 0, skipped = 0, missing = [] } = {}) => ({
  bucket, action: bucket.startsWith("Block") ? "block" : bucket.startsWith("Proxy") ? "proxy" : "direct", kind: bucket.endsWith("Ip") ? "ips" : "domains", domains, ips, skipped, missing,
})
export const PROFILE = {
  name: "RoscomVPN", defaultExit: "proxy", order: ["block", "proxy", "direct"], routeOrder: "block-proxy-direct", domainStrategy: "IPIfNonMatch", fingerprint: "5f2b0c3a", ignored: ["DnsHosts", "FakeDNS", "UseChunkFiles"],
  buckets: [bucketInfo("BlockSites", { domains: 743, skipped: 12 }), bucketInfo("ProxySites", { domains: 1210, skipped: 3 }), bucketInfo("DirectSites", { domains: 50_211, skipped: 40 }),
    bucketInfo("DirectIp", { ips: 36_912 })],
}
export const profileBucket = bucketInfo
const BUCKETS = ["BlockSites", "BlockIp", "ProxySites", "ProxyIp", "DirectSites", "DirectIp"]
const BUCKET_LABELS = { BlockSites: "Block sites", BlockIp: "Block IPs", ProxySites: "Proxy sites", ProxyIp: "Proxy IPs", DirectSites: "Direct sites", DirectIp: "Direct IPs" }
/** The bundle at a URL: one a test seeds for it, or a geosite.dat or geoip.dat by its file. Any other holds one list. */
const bundleAt = (bundles, url) => {
  if (bundles.has(url)) return bundles.get(url)
  const file = URL.canParse(url) ? new URL(url).pathname.toLowerCase() : ""
  return file.endsWith("/geosite.dat") ? GEOSITE : file.endsWith("/geoip.dat") ? GEOIP : null
}
/** Go's pickedTags: 1 to 64 valid tags, each in lower case, sorted and once each. */
function admitTags(tags) {
  const refuse = (message) => ({ refusal: { status: 422, kind: "validation", reason: "badSelection", message } })
  const keys = new Set(tags.map((t) => t.trim().toLowerCase()))
  if ([...keys].some((k) => !/^[a-z0-9_.!-]{1,64}$/.test(k))) return refuse("A tag is letters, digits and - _ . ! only.")
  if (keys.size === 0 || keys.size > LIMITS.maxSelectedTags) return refuse(`A rule list picks 1 to ${LIMITS.maxSelectedTags} tags.`)
  return { tags: [...keys].toSorted() }
}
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

/** Stands in for Go's Exit admission: one arm, and only that arm's field. Split exits are allowed on slots only. */
const LEAF_EXIT_FIELDS = { server: ["server"], group: ["group"], source: ["source"], all: [], direct: [], block: [] }
const SLOT_EXIT_FIELDS = { ...LEAF_EXIT_FIELDS, split: ["split"] }
const badExit = (exit, allowSplit = false) => {
  const fields = allowSplit ? SLOT_EXIT_FIELDS : LEAF_EXIT_FIELDS
  return !exit || !fields[exit.kind] || Object.keys(exit).some((k) => k !== "kind" && !fields[exit.kind].includes(k)) || fields[exit.kind].some((k) => !exit[k])
}

/** Whether two Exits are one: the same arm on the same item. */
const sameExit = (a, b) => a?.kind === b?.kind && a.server === b.server && a.group === b.group && a.source === b.source && a.split === b.split

const running = (exit) => (exit.kind === "direct"
  ? { status: "direct", downReason: null, server: null, appliedServer: null, applied: { kind: "direct" } }
  : exit.kind === "block" ? { status: "block", downReason: null, server: null, appliedServer: null, applied: { kind: "block" } }
  : { status: "serving", downReason: null, server: exit.server ?? "l-ams", appliedServer: exit.server ?? "l-ams", applied: { kind: "up", server: exit.server ?? "l-ams" } })

/** One rule of a slot as Go sends it, running on its Exit: `rest` changes any of it. */
export const ruleView = (id, list, exit, rest = {}) => ({ id, list, exit, ...running(exit), leavingBy: null, pending: false, listPending: false, ...rest })

/** A split route as Go sends it. */
export const splitRouteView = (id, revision, input, usedBy = []) => ({
  id, revision, name: input.name, default: input.default,
  rules: (input.rules ?? []).map((r) => ({ id: r.id, list: r.list, exit: r.exit })),
  usedBy,
})

/** A slot running on what was asked of it. When `exit.kind === "split"`, its default status and rules come from `splitRoutes` (or `input.default`/`input.rules`). */
export const slotView = (id, version, input, splitRoutes = undefined) => {
  const sr = input.exit?.kind === "split" ? splitRoutes?.get(input.exit.split) : undefined
  const leafExit = input.default ?? sr?.default ?? input.exit
  const { applied, ...now } = running(leafExit)
  const rawRules = input.rules ?? sr?.rules ?? []
  const rules = rawRules.map((r) => (r.status ? r : ruleView(r.id, r.list, r.exit)))
  return {
    id, version, createdAt: new Date().toISOString(), name: input.name, exit: input.exit, revert: input.revert ?? null, ...now, rules, leavingBy: null, pending: false,
    runtime: { phase: "ready", applied, networkId: "n1", networkEstablished: true, errorCode: null },
    unifi: { name: input.name, interface: "pxa1", known: true, client: "present", trouble: null }, backups: ["l-fra"],
  }
}

/** A slot's routes: its default (resolved to leaf exit when on a split route), and each rule with the runtime it runs in. */
const routesOf = (slot, splitRoutes = undefined) => {
  const defExit = slot.exit.kind === "split" ? splitRoutes?.get(slot.exit.split)?.default ?? slot.exit : slot.exit
  return [{ ...slot, exit: defExit, rule: null }, ...slot.rules.map((r) => ({ ...r, rule: r.id, runtime: slot.runtime }))]
}

/** A slot after a change: what UniFi holds for it stays, as it does on the gateway. */
const revised = (existing, id, version, input, splitRoutes = undefined) => {
  const next = slotView(id, version, input, splitRoutes)
  if (existing) next.createdAt = existing.createdAt
  return existing ? { ...next, runtime: { ...existing.runtime, applied: next.runtime.applied }, unifi: { ...existing.unifi, name: input.name } } : next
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
  return { id, revision, name: input.name, members, ticked, resolved, usedBy: usedBy.map(asUsage), moves7d: 0, firstChoice: order[0] ?? null, order, preferred: null }
}

const auroraGroup = (usedBy) => groupView(AURORA_GROUP, 1, { name: "All Aurora", members: { sources: { not: false, values: ["aurora"] }, countries: NOT_SET, protocols: NOT_SET, include: "", exclude: "", box: null } }, usedBy)

const SETTINGS = { analyticsRetentionDays: 30, checkForUpdates: true }
/** The release's Xray, which the fake runs unless a check says an older one still does. */
export const XRAY = "26.10.31"

const GB = 1024 ** 3
const SIX_HOURS = 21600e3

/** The daemon's analytics step: it keeps 15-minute steps and sums them into the buckets a read asks for. */
export const STEP_MS = 900e3

/** Analytics steps of 15 minutes, as the daemon keeps them, summed into the read's buckets: counts and seconds add up, and each
 * ping is the mean of the steps that have one. Each step is a bucket's fields with a `start` in ms. */
export function inBuckets(steps, from, to, bucketSeconds, lineages = [], sources = []) {
  const size = bucketSeconds * 1000
  const buckets = new Map()
  for (const step of steps) {
    if (step.start < from || step.start >= to || (lineages.length > 0 && !lineages.includes(step.lineage)) || (sources.length > 0 && !sources.includes(step.source))) continue
    const start = Math.floor(step.start / size) * size
    const key = `${step.lineage}/${start}`
    const b = buckets.get(key) ?? { ...step, start, pings: [], p95s: [], forcedSwitchAways: 0, servedSeconds: 0, incidents: 0 }
    Object.assign(b, { forcedSwitchAways: b.forcedSwitchAways + step.forcedSwitchAways, servedSeconds: b.servedSeconds + step.servedSeconds, incidents: b.incidents + step.incidents })
    if (step.pingMedianMs !== null) b.pings.push(step.pingMedianMs)
    if (step.pingP95Ms !== null) b.p95s.push(step.pingP95Ms)
    buckets.set(key, b)
  }
  const mean = (xs) => (xs.length ? Math.round(xs.reduce((a, x) => a + x, 0) / xs.length) : null)
  return [...buckets.values()].map(({ pings, p95s, start, ...b }) => ({ ...b, start: new Date(start).toISOString(), pingMedianMs: mean(pings), pingP95Ms: mean(p95s) }))
}
const down = (s) => ({ ...s, health: { ...s.health, verdict: "failed" } })
const refused = (index, tag, position, code, field) => ({ reason: "refused", index, tag, position, code, field })

/** Servers in each state the Stability column draws, as Aurora's, each with the state it stands for and the daemon's factor for
 * it, which sets the bars. */
export function failureStates(at = Date.now()) {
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
export function troubledSources(at = Date.now()) {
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

const TYPES = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".html": "text/html" }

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

/** The routes that take the CSRF check and no key, so their answers are never replayed and name no revision. */
const UNKEYED = ["api/groups/preview", "api/update/check", "api/update", "api/rule-sources/inspect"]

const RELEASE = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
/** Go's releaseVersion.above. */
const above = (a, b) => {
  const [x, y] = [a, b].map((v) => RELEASE.exec(v)?.slice(1).map(Number))
  const at = x && y ? x.findIndex((n, i) => n !== y[i]) : -1
  return at >= 0 && x[at] > y[at]
}
const RELEASES = "https://example.test/OWNER/sidegate/releases"
const DAY = 24 * 3600e3

/** On `port`, or on one the system picks, as its `url` says. */
export function startFakeDaemon({ port = 0, dist, base }) {
  let s
  const sse = new Set()
  const reset = () => {
    for (const hold of Object.values(s?.readHolds ?? {})) hold.release()
    for (const res of sse) res.destroy()
    sse.clear()
    const catalogue = auroraServers()
    s = {
      token: "token-1", stopped: false, sessionFails: 0, writeFails: 0, eventsFail: 0, badShape: false, trimNames: false, cursor: 100, revision: 41,
      catalogue,
      slots: new Map([["eu", slotView("eu", 3, slotInput("EU"))]]),
      groups: new Map([[AURORA_GROUP, auroraGroup(["eu"])]]),
      splitRoutes: new Map(),
      writes: new Map(),
      deletedAt: new Map(),
      sources: new Map([["aurora", ordered(source(1), catalogue)]]),
      secrets: new Map([["aurora", { url: "https://aurora.example/sub" }]]),
      /** Rule sources, each with its URL beside what its view shows, and rule lists as their views, a pasted one's text beside. */
      ruleSources: new Map(),
      ruleLists: new Map(),
      /** All servers' own: the server picked by hand, and its forced moves. */
      builtIn: { preferred: null, moves7d: 0 },
      /** Whether the slots' rules are more than the core takes, so a slot's write with rules is refused. */
      listFetchAnswer: null,
      listFetchCounts: { domainCount: 1, ipCount: 1, skipped: 0 },
      /** Bundles of tagged lists by URL, beside the geosite.dat and geoip.dat any URL names by its file. */
      listBundles: new Map(),
      /** Routing profiles by URL, as Go's inspection gives each. */
      listProfiles: new Map(),
      /** How long a fetch of a rule list's URL takes, an inspection's or a write's. */
      listFetchMs: 0,
      settings: { ...SETTINGS, revision: 5 },
      referenced: new Set(),
      /** How far the daemon's clock runs ahead of the wall's, which `elapse` moves on. */
      clockSkew: 0,
      switches: [],
      /** GET /api/replaced: servers a refresh kept across a changed connection. */
      replaced: [],
      wan: "up",
      vpnClients: noVpnClients,
      unifiTrouble: null,
      /** When UniFi last answered the key, or null since a start until it does. */
      unifiAcceptedAt: new Date(Date.now() - 60e3).toISOString(),
      /** How UniFi answers a try of a key: null takes it, `keyRefused` or `notAnswering` refuses it. */
      unifiKeyAnswer: null,
      core: { version: XRAY, running: XRAY },
      /** The build api/session names: a release's tag and content name, or a checkout's "dev-…" and null. */
      version: "v0.1.0",
      release: "0123456789ab",
      /** The release the releases address has marked Latest, or null for a 404, and whether it carries another core. */
      latest: "v0.1.0",
      latestRestartsCore: false,
      /** Why a check learns nothing, when that is no 404, or null. */
      checkFails: null,
      /** What the updater keeps: when the last check began, api/update's `check`, `running`, with when it was pressed, and `last`, and the release a check found. */
      update: { startedAt: null, check: { at: null, failure: null }, found: null, running: null, pressedAt: null, last: null },
      /** Milliseconds a GET of a path waits before it is answered, so a check can see what the page shows meanwhile. */
      /** UniFi's CSRF token while the fake plays UniFi's login in front of it, or null. */
      unifi: null,
      readDelay: {},
      /** The GETs of a path wait on `held` before they are answered, from `holdReads` until its release. */
      readHolds: {},
      /** Whether an Exit write's move waits for `readback` before the runtime shows it. */
      holdReadback: false,
      /** What a press's Test answers: `succeeded`, `failed` or `unknown`. Only a pass moves anything. */
      preferVerdict: "succeeded",
      /** Whether a passing press's move waits for `readback` before the runtime shows it. As Go's, the answer's revision has it
       * staged either way: its slots name the server. */
      holdPreferLanding: false,
      /** How many more GETs of a path answer 502, as the gateway's nginx does while the daemon won't answer it. */
      readFails: {},
      /** Whether reads of the analytics fail, as a daemon whose metrics store won't answer. */
      analyticsFails: false,
      /** How the daemon reads a name pattern, or undefined for JavaScript's reading. */
      reads: undefined,
      log: [],
    }
  }
  reset()

  /** The direct slots and split routes whose exits or rules hold, in Go's world.referencing order. */
  const usedWhere = (holds) => {
    const out = []
    const slots = [...s.slots.values()].toSorted((a, b) => bytewise(a.id, b.id))
    for (const slot of slots) {
      if (slot.exit.kind !== "split" && holds({ exit: slot.exit, list: null })) out.push({ kind: "slot", slot: slot.id })
    }
    /* As Go's world.reverts: where a timed switch returns counts as a use. */
    for (const slot of slots) {
      if (slot.revert && holds({ exit: slot.revert.exit, list: null })) out.push({ kind: "slotRevert", slot: slot.id })
    }
    for (const sr of [...s.splitRoutes.values()].toSorted((a, b) => bytewise(a.id, b.id))) {
      if (holds({ exit: sr.default, list: null })) out.push({ kind: "split", split: sr.id, rule: null })
      for (const r of sr.rules) {
        if (holds({ exit: r.exit, list: r.list })) out.push({ kind: "split", split: sr.id, rule: r.id })
      }
    }
    return out
  }
  /** As Go's splitUsedBy: the slots on the split route, then those whose timed switch returns to it, each in ID order. */
  const splitUsedBy = (id) => {
    const slots = [...s.slots.values()].toSorted((a, b) => bytewise(a.id, b.id))
    const on = (exit) => exit?.kind === "split" && exit.split === id
    return [...slots.filter((slot) => on(slot.exit)).map((slot) => ({ kind: "slot", slot: slot.id })), ...slots.filter((slot) => on(slot.revert?.exit)).map((slot) => ({ kind: "slotRevert", slot: slot.id }))]
  }
  const leafExitOf = (exit) => (exit?.kind === "split" ? s.splitRoutes.get(exit.split)?.default ?? { kind: "direct" } : exit)
  const syncSlotToSplit = (slot, sr) => {
    const was = new Map((slot.rules ?? []).map((r) => [r.id, r]))
    const rules = sr.rules.map((r) => {
      const old = was.get(r.id)
      if (old && JSON.stringify(old.exit) === JSON.stringify(r.exit)) return { ...old, list: r.list }
      const next = ruleView(r.id, r.list, r.exit)
      return s.holdReadback ? { ...next, appliedServer: old?.appliedServer ?? null, applied: old?.applied ?? { kind: "down", reason: "unselected" }, pending: true } : next
    })
    const { applied, ...now } = running(sr.default)
    return { ...slot, ...now, rules, runtime: { ...slot.runtime, applied } }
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
  /** Go's refName: a slot's name, or a split route's name with its rule's list. */
  const routeNames = (routes) => routes.map((ref) => {
    if (ref.kind === "slot") return s.slots.get(ref.slot)?.name ?? ref.slot
    if (ref.kind === "slotRevert") return `${s.slots.get(ref.slot)?.name ?? ref.slot} (when its timed switch ends)`
    const sr = s.splitRoutes.get(ref.split)
    const list = ref.rule && sr?.rules.find((r) => r.id === ref.rule)?.list
    return list ? `${sr.name} (${s.ruleLists.get(list)?.name ?? ""})` : sr?.name ?? ref.split
  }).join(", ")
  /* As Go's: a preference is named only while a box of its owner draws that server applied: a serving slot whose move isn't
   * pending, on the server it reports. */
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
  /* The server a box draws, as slots.ts's drawnServer reads it: the runtime's, or after a pass that vouched for none, the slot's. */
  const drawn = (slot) => slot.appliedServer ?? (slot.runtime.phase === "unknown" && !slot.pending ? slot.server : null)
  const shownPreferred = (follows, preferred) =>
    preferred && [...s.slots.values()].flatMap((slot) => routesOf(slot, s.splitRoutes)).some((slot) => follows(slot.exit) && slot.status === "serving" && !slot.pending && drawn(slot) === slot.server && drawn(slot) === preferred.server) ? preferred : null
  const sourceView = (sub) => {
    const { goes, using } = deletionOf(sub.id)
    return { ...sub, resolved: s.catalogue.filter((l) => l.source === sub.id && l.presence === "present" && l.supported).map((l) => l.id), usedBy: using, removes: goes.map((g) => g.id), preferred: shownPreferred((e) => e.kind === "source" && e.source === sub.id, sub.preferred ?? null) }
  }
  const splitOut = (sr) => ({ ...sr, usedBy: splitUsedBy(sr.id) })
  /** Whether a slot on `exit` goes through servers. */
  const onVpn = (exit) => {
    const leaf = leafExitOf(exit)
    return leaf && leaf.kind !== "direct" && leaf.kind !== "block"
  }
  /** The daemon's clock: the wall's, moved on by `elapse`. */
  const clockNow = () => Date.now() + s.clockSkew
  /** A live slot's next intent at its next version. A new Exit runs as any pick does, held behind `readback` while that is held;
   * a rename, a keep and a hold started again leave its routes as they are. */
  const editSlot = (id, existing, intent) => {
    const exitChanged = !sameExit(intent.exit, existing.exit)
    const version = existing.version + 1
    const made = exitChanged ? revised(existing, id, version, intent, s.splitRoutes)
      : { ...existing, name: intent.name, revert: intent.revert, version, unifi: { ...existing.unifi, name: intent.name } }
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
  }
  const listOut = ({ text: _text, autoNamed: _auto, ...list }) => ({ ...list, usedBy: usedWhere((r) => r.list === list.id) })
  /** The hosts VPN subscriptions are fetched from, whose providers write a token in the path. */
  const subscriptionHosts = () => new Set([...s.sources.values()].flatMap((x) => (x.origin.kind === "remote" && x.origin.host ? [x.origin.host.replace(/^\[|\]$/g, "").toLowerCase()] : [])))
  /** A rule source as Go's view has it: what its URL may show, and every rule of its lists. A write's answer, its key's receipt, shows
   * the host alone. */
  const ruleSourceOut = ({ url: raw, ...src }, receipt = false) => {
    const at = canonicalUrl(raw)
    const [address, hasHidden] = at === null ? ["", true] : receipt ? [at.authority, at.address !== at.authority || at.hasQuery]
      : subscriptionHosts().has(at.host) ? [at.authority, true] : [at.address, at.hasQuery]
    const usedBy = [...s.ruleLists.values()].filter((l) => l.origin.kind === "from" && l.origin.sourceId === src.id).toSorted((a, b) => bytewise(a.id, b.id)).flatMap((l) => listOut(l).usedBy)
    return { ...src, address, hasHidden, usedBy }
  }
  const builtInOut = () => {
    const resolved = allServers()
    const order = ranked(resolved, s.catalogue)
    return { id: "all", name: "All servers", resolved, firstChoice: order[0] ?? null, order, preferred: shownPreferred((e) => e.kind === "all", s.builtIn.preferred), moves7d: s.builtIn.moves7d }
  }
  /* A group a test writes may name the slots alone that use it. */
  const groupOut = (g) => ({ ...g, usedBy: g.usedBy.map(asUsage), preferred: shownPreferred((e) => e.kind === "group" && e.group === g.id, g.preferred ?? null) })

  const emit = (kind, ids = {}) => {
    s.revision++
    announce(kind, ids)
  }
  /** An event with no command behind it, which leaves the view's revision. */
  const announce = (kind, ids = {}) => {
    const event = { id: String(++s.cursor), at: now(), revision: s.revision, kind, slot: ids.slot ?? null, source: ids.source ?? null, resync: false }
    for (const res of sse) res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)
  }

  const view = () => ({
    revision: s.revision, generatedAt: now(), slots: [...s.slots.values()], sources: [...s.sources.values()].map(sourceView), groups: [...s.groups.values()].map(groupOut),
    splitRoutes: [...s.splitRoutes.values()].map(splitOut).toSorted((a, b) => bytewise(a.id, b.id)),
    ruleSources: [...s.ruleSources.values()].map((src) => ruleSourceOut(src)).toSorted((a, b) => bytewise(a.id, b.id)),
    ruleLists: [...s.ruleLists.values()].map(listOut).toSorted((a, b) => bytewise(a.id, b.id)), builtIns: [builtInOut()],
    wan: s.badShape ? "degraded" : s.wan, core: s.core, unifi: { acceptedAt: s.unifiAcceptedAt }, unifiTrouble: s.unifiTrouble,
    /* A row a test writes without a trouble has none. */
    vpnClients: { ...s.vpnClients, foreign: s.vpnClients.foreign.map((f) => ({ trouble: null, ...f })) },
  })

  /** As Go's: the last update, pressed no earlier than the check, found another release the latest than the one it offers. */
  const superseded = () => {
    const { found, last, startedAt } = s.update
    return last?.reason === "offerChanged" && last.version === found?.version && !(Date.parse(startedAt) > Date.parse(last.at))
  }
  /** As Go's UpdateView: a development build has no check and no update, and only a newer release is offered, unless the last
   * update found another one the latest. */
  const updateView = () => {
    const bare = { version: s.version, releases: false, guide: null, check: { at: null, failure: null }, offered: null, running: null, last: null }
    if (!RELEASE.test(s.version) || s.release === null) return bare
    const { check, found, running, last } = s.update
    const offered = found && above(found.version, s.version) && !superseded() ? { ...found, notes: `${RELEASES}/tag/${found.version}` } : null
    return { ...bare, releases: true, guide: RELEASES.replace(/releases$/, `blob/${s.version}/docs/operate.md`), check, offered, running, last: running ? null : last }
  }
  /** As Go's: an automatic check is due a day after the last one began, whatever came of it, or once the last update found
   * another release the latest. A failure keeps what was found. */
  const checkForUpdate = (auto) => {
    const due = s.update.startedAt === null || Date.now() - Date.parse(s.update.startedAt) >= DAY || superseded()
    if (auto && (!s.settings.checkForUpdates || !due)) return
    const failure = s.checkFails ?? (s.latest === null ? "filesUnavailable" : null)
    const found = failure ? s.update.found : { version: s.latest, restartsCore: s.latestRestartsCore }
    s.update = { ...s.update, startedAt: now(), check: { at: now(), failure }, found }
  }

  /** A versioned PUT: create with If-None-Match: *, replace with If-Match, nothing else. A refusal names the revision
   * stored at that moment, so the page never reads it later, after a third writer may have moved it on. */
  function precondition(req, existing, gone) {
    const create = req.headers["if-none-match"]
    const match = req.headers["if-match"]
    const stored = existing && (existing.version ?? existing.revision)
    const refused = (message) => ({ status: 412, kind: "staleRevision", reason: "stale", message, revision: stored })
    if (create === "*" && match === undefined) return existing ? refused("That id is taken.") : null
    const missing = preconditionMissing(req)
    if (missing) return missing
    if (!existing) return { status: 404, kind: "validation", reason: gone, message: "No such item." }
    if (match !== `"${stored}"`) return refused("Changed by another editor.")
    return null
  }

  /** Neither a create's If-None-Match: * alone nor an If-Match. */
  function preconditionMissing(req) {
    const create = req.headers["if-none-match"]
    const match = req.headers["if-match"]
    if (create === "*" && match === undefined) return null
    return create !== undefined || match === undefined ? { status: 428, kind: "validation", reason: "preconditionMissing", message: "If-Match or If-None-Match required." } : null
  }

  /** A name as the daemon stores it: trimmed, when the check asks the daemon to normalize. */
  const stored = (name) => (s.trimNames ? name.trim() : name)

  const http_ = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x")
    let body = ""
    try {
      for await (const chunk of req) body += chunk
    } catch {
      return /* The page left before its request came whole, so there is nothing to answer. */
    }
    const entry = {
      method: req.method, path: url.pathname, search: url.search, status: 0, ifMatch: req.headers["if-match"] ?? null, ifNoneMatch: req.headers["if-none-match"] ?? null,
      csrf: req.headers["x-sidegate-csrf"] ?? null, unifiCsrf: req.headers["x-csrf-token"] ?? null, idempotencyKey: req.headers["idempotency-key"] ?? null,
      contentType: req.headers["content-type"] ?? null, body, replayed: false,
    }
    s.log.push(entry)
    let write = null
    const json = (code, data, headers = {}) => {
      /* As Go's: every answer to a keyed write names the view revision, and a replay keeps the first answer's. */
      if (req.method !== "GET" && !UNKEYED.some((path) => url.pathname === base + path)) headers = { "Sidegate-Revision": String(s.revision), ...headers }
      entry.status = code
      if (write) rememberAnswer(s.writes, write.key, write.request, code, { code, data, headers })
      res.writeHead(code, { "Content-Type": "application/json", ...headers })
      res.end(JSON.stringify(data))
    }
    const fail = ({ status, kind, reason, message, detail, revision, existingSourceId, existingName, usedBy }) =>
      revision === undefined ? json(status, { kind, reason, message, ...(detail && { detail }), ...(existingSourceId && { existingSourceId, existingName }), ...(usedBy?.length && { usedBy }) }) : json(status, { kind, reason, message, revision }, { ETag: `"${revision}"` })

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
      const unkeyed = UNKEYED.includes(rel)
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
        if (s.writeFails > 0) {
          s.writeFails--
          return fail({ status: 503, kind: "unavailable", reason: "unavailable", message: "Controller busy." })
        }
      }
    }

    const GET = req.method === "GET"
    if (GET && s.readDelay[rel]) await new Promise((r) => setTimeout(r, s.readDelay[rel]))
    if (GET && s.readHolds[rel]) await s.readHolds[rel].held
    const parse = () => {
      try { return { value: JSON.parse(body) } } catch { return { problem: { status: 400, kind: "validation", reason: "malformed", message: "That request isn't in the expected form." } } }
    }

    if (GET && rel === "api/session") {
      if (s.sessionFails > 0) { s.sessionFails--; return fail({ status: 503, kind: "unavailable", reason: "unavailable", message: "Session store busy." }) }
      return json(200, { user: "owner", csrf: s.token, version: s.version, release: s.release })
    }
    if (GET && rel === "api/state") return json(200, view())
    if (GET && rel === "api/servers") {
      const limit = url.searchParams.get("limit")
      if (limit !== null && !(Number(limit) >= 1)) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "limit must be a positive number." })
      return json(200, { items: s.catalogue, next: "" })
    }
    if (GET && rel === "api/analytics") {
      /* As the gateway's nginx answers for a daemon that fails the read. */
      if (s.analyticsFails) { res.writeHead(502, { "Content-Type": "text/html" }); return res.end("<h1>502 Bad Gateway</h1>") }
      const from = Date.parse(url.searchParams.get("from") ?? "")
      const to = Date.parse(url.searchParams.get("to") ?? "")
      const bucket = /^(\d+)s$/.exec(url.searchParams.get("bucket") ?? "")
      if (!(from < to) || !bucket || Number(bucket[1]) % 300 !== 0 || Number(bucket[1]) === 0) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "That range can't be charted." })
      return json(200, { buckets: s.analytics?.(from, to, Number(bucket[1]), url.searchParams.getAll("lineage"), url.searchParams.getAll("source")) ?? [], coveredUntil: now(), gapCount: 0 })
    }
    if (GET && rel === "api/switches") return json(200, s.switches)
    if (GET && rel === "api/replaced") return json(200, s.replaced)
    if (GET && rel === "api/settings") return json(200, s.settings)
    if (rel === "api/settings" && req.method === "PUT") {
      const problem = precondition(req, s.settings, "malformed")
      if (problem) return fail(problem)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode({ analyticsRetentionDays: "int" }, value)
      if (!input) return fail(UNFORMED)
      const [least, most] = [LIMITS.minRetentionDays, LIMITS.maxRetentionDays]
      if (input.analyticsRetentionDays < least || input.analyticsRetentionDays > most) return fail({ status: 422, kind: "validation", reason: "retentionRange", message: `analyticsRetentionDays is outside ${least}..${most}.` })
      s.settings = { ...s.settings, ...input, revision: s.settings.revision + 1 }
      emit("settings")
      return json(200, s.settings)
    }
    /* As Go's: the check is true or false, present, with no precondition, and moves the settings revision. */
    if (rel === "api/settings/check-for-updates" && req.method === "PUT") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      if (!goDecode({ checkForUpdates: "bool" }, value) || typeof value?.checkForUpdates !== "boolean") return fail(UNFORMED)
      s.settings = { ...s.settings, checkForUpdates: value.checkForUpdates, revision: s.settings.revision + 1 }
      emit("settings")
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
        s.update = { ...s.update, running: { attempt: (++s.cursor).toString(16).padStart(16, "0"), version: offered.version }, pressedAt: now() }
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
      emit("slot")
      return json(200, {})
    }
    if (GET && rel === "api/events") {
      if (s.eventsFail > 0) { s.eventsFail--; entry.status = 502; res.writeHead(502, { "Content-Type": "text/html" }); return res.end("<h1>502 Bad Gateway</h1>") }
      entry.status = 200
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
      res.write(": connected\n\n")
      sse.add(res)
      req.on("close", () => sse.delete(res))
      return
    }
    /** As Go's admitExit / admitLeafExit: why a route can't be pointed at an Exit, or null. */
    const exitRefusal = (exit, allowSplit = false) => {
      const refused = (reason, message) => ({ status: 422, kind: "validation", reason, message })
      switch (exit.kind) {
        case "group": {
          const group = s.groups.get(exit.group)
          return !group ? refused("groupGone", "That group is gone.") : group.resolved.length === 0 ? refused("groupEmpty", "That group has no servers. Change its filter first.") : null
        }
        case "source": return !s.sources.has(exit.source) ? refused("sourceGone", "That source is gone.")
          : s.catalogue.some((l) => l.source === exit.source && l.presence === "present") ? null : refused("sourceEmpty", "That source has no servers now.")
        case "split": return !allowSplit ? refused("malformed", "A split route can't use another split route.")
          : s.splitRoutes.has(exit.split) ? null : refused("splitRouteGone", "That split route is gone.")
        case "all": return allServers().length === 0 ? refused("builtInEmpty", "No source has a server now.") : null
        case "server": return s.catalogue.some((l) => l.id === exit.server) ? null : refused("serverGone", "That server is gone.")
        default: return null
      }
    }
    const slotRoute = rel.match(/^api\/slots\/([^/]+)$/)
    if (slotRoute && req.method === "PUT" && req.headers["if-none-match"] === "*") {
      const id = decodeURIComponent(slotRoute[1])
      const existing = s.slots.get(id)
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value: input, problem: unread } = parse()
      if (unread) return fail(unread)
      if (!goDecode(SLOT, input)) return fail(UNFORMED)
      if (badExit(input?.exit, true)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "An Exit is one server, group, source, split route, all servers, Direct or Block." })
      const problem = precondition(req, existing, "slotGone")
      if (problem) return fail(problem)
      if (!input.name?.trim()) return fail({ status: 422, kind: "validation", reason: "nameMissing", message: "A slot needs a name." })
      const refusedExit = exitRefusal(input.exit, true)
      if (refusedExit) return fail(refusedExit)
      const next = revised(undefined, id, (s.deletedAt.get(id) ?? 0) + 1, { name: stored(input.name), exit: input.exit }, s.splitRoutes)
      s.slots.set(id, next)
      refreshUsedBy()
      emit("slot", { slot: id })
      /* As Go's: the write answers before policy elects, so a slot coming onto the VPN reads checking in its answer. */
      return json(200, onVpn(input.exit) ? { ...next, status: "checking", server: null, appliedServer: null, runtime: { ...next.runtime, applied: { kind: "down", reason: "unselected" } } } : next)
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
      if (edit.kind === "rename" && !edit.name.trim()) return fail({ status: 422, kind: "validation", reason: "nameMissing", message: "A slot needs a name." })
      if (edit.kind === "setExit" && badExit(edit.exit, true)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "An Exit is one server, group, source, split route, all servers, Direct or Block." })
      if (edit.kind === "setExit" && edit.duration !== "always" && !HOLDS.includes(edit.duration.seconds)) return fail(HOLD_REFUSED)
      const problem = precondition(req, existing, "slotGone")
      if (problem) return fail(problem)
      if (edit.kind === "rename" && [...s.slots.values()].some((other) => other.id !== id && other.name.trim().toLowerCase() === edit.name.trim().toLowerCase())) {
        return fail({ status: 422, kind: "validation", reason: "nameTaken", message: "Another VPN Client already has that name." })
      }
      /* As Go's SlotEdit.next: a pick of the Exit a timed switch returns to goes back there at once, whatever the hold; a pick of
       * the Exit it is on, for a hold, starts the hold again toward the same return; a switch on top of a timed one returns where
       * the first would have; and no switch is timed to return where it already is. */
      const base = existing.revert?.exit ?? existing.exit
      let { name, exit, revert } = existing
      switch (edit.kind) {
        case "rename": name = stored(edit.name); break
        case "keep": revert = null; break
        case "revertNow": exit = base; revert = null; break
        case "setExit":
          exit = edit.exit
          revert = edit.duration !== "always" && !sameExit(edit.exit, base) ? { exit: base, at: new Date(clockNow() + edit.duration.seconds * 1000).toISOString() } : null
      }
      if (name === existing.name && sameExit(exit, existing.exit) && JSON.stringify(revert) === JSON.stringify(existing.revert)) {
        emit("slot", { slot: id })
        return json(200, existing)
      }
      /* An Exit the slot is on, or one its timed switch returns to, needs no admission. */
      const refusedExit = !sameExit(exit, existing.exit) && !sameExit(exit, base) ? exitRefusal(exit, true) : null
      if (refusedExit) return fail(refusedExit)
      const next = editSlot(id, existing, { name, exit, revert })
      emit("slot", { slot: id })
      return json(200, onVpn(exit) && !onVpn(existing.exit)
        ? { ...next, status: "checking", server: null, appliedServer: existing.appliedServer, runtime: { ...next.runtime, applied: existing.runtime.applied } }
        : next)
    }
    if (slotRoute && req.method === "DELETE") {
      const id = decodeURIComponent(slotRoute[1])
      const existing = s.slots.get(id)
      if (!existing) return fail({ status: 404, kind: "validation", reason: "slotGone", message: "That slot is gone." })
      if (s.referenced.has(id)) return fail({ status: 409, kind: "referenced", reason: "routed", message: "UniFi routes still point at this slot." })
      s.deletedAt.set(id, existing.version)
      s.slots.delete(id)
      refreshUsedBy()
      emit("slot", { slot: id })
      return json(200, {})
    }
    const splitRoute = rel.match(/^api\/split-routes\/([^/]+)$/)
    if (splitRoute && req.method === "PUT") {
      const id = decodeURIComponent(splitRoute[1])
      const existing = s.splitRoutes.get(id)
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value: input, problem: unread } = parse()
      if (unread) return fail(unread)
      if (!goDecode(SPLIT_ROUTE, input)) return fail(UNFORMED)
      if (!input?.rules) return fail({ status: 400, kind: "validation", reason: "malformed", message: "A split route's rules is a list, [] for none." })
      if (badExit(input.default, false)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "An Exit is one server, group or source, all servers, Direct or Block." })
      const ruleIds = new Set()
      for (const r of input.rules) {
        if (r.id && !/^[a-zA-Z0-9_-]{1,32}$/.test(r.id)) return fail({ status: 422, kind: "validation", reason: "badId", message: "A rule ID is 1 to 32 letters, digits, dashes and underscores." })
        if (r.id && ruleIds.has(r.id)) return fail({ status: 422, kind: "validation", reason: "malformed", message: `rule "${r.id}" is malformed or repeated` })
        if (r.id) ruleIds.add(r.id)
        if (badExit(r.exit, false)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "An Exit is one server, group or source, all servers, Direct or Block." })
      }
      const problem = precondition(req, existing, "splitRouteGone")
      if (problem) return fail(problem)
      if (!existing && !/^[a-zA-Z0-9_-]{1,32}$/.test(id)) return fail({ status: 422, kind: "validation", reason: "badId", message: "A split route ID is 1 to 32 letters, digits, dashes and underscores." })
      if (!input.name?.trim()) return fail({ status: 422, kind: "validation", reason: "nameMissing", message: "A split route needs a name." })
      const nameKey = input.name.trim().toLowerCase()
      if ([...s.splitRoutes.values()].some((sr) => sr.id !== id && sr.name.trim().toLowerCase() === nameKey)) return fail({ status: 422, kind: "validation", reason: "nameTaken", message: "That name is already in use." })
      if (!existing && input.rules.length === 0) return fail({ status: 422, kind: "validation", reason: "ruleMissing", message: "A new split route needs at least one rule." })
      if (input.rules.length > MAX_RULES) return fail({ status: 422, kind: "validation", reason: "tooManyRules", message: `A split route takes at most ${MAX_RULES} rules.` })
      if (input.rules.some((r) => !r.list)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "Each rule needs a rule list." })
      if (new Set(input.rules.map((r) => r.list)).size < input.rules.length) return fail({ status: 422, kind: "validation", reason: "duplicateRuleList", message: "Two rules are on one list." })
      const defaultChanged = !existing || JSON.stringify(existing.default) !== JSON.stringify(input.default)
      const refusedDef = defaultChanged ? exitRefusal(input.default, false) : null
      if (refusedDef) return fail(refusedDef)
      const was = new Map((existing?.rules ?? []).map((r) => [r.id, r]))
      const rules = []
      for (const r of input.rules) {
        const on = s.ruleLists.get(r.list)
        if (!on) return fail({ status: 422, kind: "validation", reason: "ruleListGone", message: "That rule list is gone." })
        if (on.domainCount + on.ipCount === 0) return fail({ status: 422, kind: "validation", reason: "ruleListEmpty", message: "Rule list has no entries loaded yet." })
        const rid = r.id || `rule-${++s.cursor}`
        const refused = JSON.stringify(was.get(rid)?.exit) !== JSON.stringify(r.exit) ? exitRefusal(r.exit, false) : null
        if (refused) return fail(refused)
        rules.push({ id: rid, list: r.list, exit: r.exit })
      }
      const rev = (existing?.revision ?? s.deletedAt.get(`split/${id}`) ?? 0) + 1
      const sr = { id, revision: rev, name: stored(input.name), default: input.default, rules }
      s.splitRoutes.set(id, sr)
      for (const [sid, slot] of s.slots) {
        if (slot.exit.kind === "split" && slot.exit.split === id) s.slots.set(sid, syncSlotToSplit(slot, sr))
      }
      refreshUsedBy()
      emit("splitRoute")
      return json(200, splitOut(sr))
    }
    if (splitRoute && req.method === "DELETE") {
      const id = decodeURIComponent(splitRoute[1])
      const existing = s.splitRoutes.get(id)
      if (!existing) return fail({ status: 404, kind: "validation", reason: "splitRouteGone", message: "That split route is gone." })
      const used = splitUsedBy(id)
      if (used.length > 0) return fail({ status: 409, kind: "referenced", reason: "inUse", message: `This split route is used by ${routeNames(used)}. Change their Exit first.`, usedBy: used })
      s.deletedAt.set(`split/${id}`, existing.revision)
      s.splitRoutes.delete(id)
      refreshUsedBy()
      emit("splitRoute")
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
    const tickRoute = rel.match(/^api\/groups\/([^/]+)\/ticked\/([^/]+)$/)
    if (tickRoute && req.method === "PUT") {
      const [id, server] = [decodeURIComponent(tickRoute[1]), decodeURIComponent(tickRoute[2])]
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode({ ticked: "bool" }, value)
      if (!input) return fail(UNFORMED)
      const existing = s.groups.get(id)
      if (!existing) return fail({ status: 404, kind: "validation", reason: "groupGone", message: "That group is gone." })
      const on = input.ticked === true
      const known = s.catalogue.find((l) => l.id === server)
      if (on && !existing.ticked.includes(server) && (!known || known.presence === "tombstone")) return fail({ status: 422, kind: "validation", reason: "serverGone", message: "That server is gone." })
      const ticked = on ? [...new Set([...existing.ticked, server])] : existing.ticked.filter((l) => l !== server)
      const next = groupView(id, existing.revision, { name: existing.name, members: existing.members, ticked }, existing.usedBy, s.catalogue, s.reads)
      s.groups.set(id, next)
      emit("group")
      return json(200, groupOut(next))
    }
    if (groupRoute && req.method === "PUT") {
      const id = decodeURIComponent(groupRoute[1])
      const existing = s.groups.get(id)
      const missing = preconditionMissing(req)
      if (missing) return fail(missing)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      /* As Go's: the body is read and its rule and ticks admitted before the stored revision is. A create carries its
       * ticks, [] for none; a replace keeps the stored ones and carries none. */
      const creates = req.headers["if-none-match"] === "*"
      const input = goDecode(creates ? { name: "string", members: MEMBERS, ticked: ["string"] } : { name: "string", members: MEMBERS }, value)
      const ticks = creates ? input?.ticked : []
      if (!input || !ticks) return fail(UNFORMED)
      input.members = decodeMembers(input.members)
      const refusedMembers = membersRefusal(input.members)
      if (refusedMembers) return fail(refusedMembers)
      if (ticks.some((l, i) => !l || ticks.indexOf(l) !== i)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "A server is empty or repeated." })
      const problem = precondition(req, existing, "groupGone")
      if (problem) return fail(problem)
      if (!input.name?.trim()) return fail({ status: 422, kind: "validation", reason: "nameMissing", message: "A group needs a name." })
      const known = input.members.sources.values.filter((source) => s.sources.has(source))
      if (known.length === 0 && input.members.sources.values.length > 0) return fail({ status: 422, kind: "validation", reason: "sourcesGone", message: "Every source this group named is gone." })
      const members = { ...input.members, sources: { ...input.members.sources, values: known } }
      if (creates && ticks.some((l) => !s.catalogue.some((x) => x.id === l && x.presence !== "tombstone"))) return fail({ status: 422, kind: "validation", reason: "serverGone", message: "That server is gone." })
      if (creates && (!conditioned(members) || (members.box === "ticked" && ticks.length === 0))) return fail({ status: 422, kind: "validation", reason: "ruleMissing", message: "A new group needs a filter, or Box is ticked with a server ticked." })
      const next = groupView(id, (existing?.revision ?? s.deletedAt.get(`group/${id}`) ?? 0) + 1, { name: stored(input.name), members, ticked: creates ? ticks : existing.ticked }, existing?.usedBy ?? [], s.catalogue, s.reads)
      s.groups.set(id, next)
      emit("group")
      return json(200, groupOut(next))
    }
    if (groupRoute && req.method === "DELETE") {
      const id = decodeURIComponent(groupRoute[1])
      const existing = s.groups.get(id)
      if (!existing) return fail({ status: 404, kind: "validation", reason: "groupGone", message: "That group is gone." })
      if (existing.usedBy.length) return fail({ status: 409, kind: "referenced", reason: "inUse", message: `Used by ${routeNames(existing.usedBy.map(asUsage))}.`, usedBy: existing.usedBy.map(asUsage) })
      s.deletedAt.set(`group/${id}`, existing.revision)
      s.groups.delete(id)
      emit("group")
      return json(200, {})
    }
    const subRoute = rel.match(/^api\/sources\/([^/]+)$/)
    if (subRoute && req.method === "DELETE") {
      const problem = removeSource(decodeURIComponent(subRoute[1]))
      return problem ? fail(problem) : json(200, {})
    }
    if (subRoute && req.method === "PUT") {
      const id = decodeURIComponent(subRoute[1])
      const existing = s.sources.get(id)
      const problem = precondition(req, existing, "sourceGone")
      if (problem) return fail(problem)
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode(SOURCE, value)
      if (!input) return fail(UNFORMED)
      if (!["remote", "manual"].includes(input.origin.kind)) return fail({ status: 422, kind: "validation", reason: "malformed", message: "A source is either a URL or pasted text." })
      if (input.origin?.kind === "manual" && !input.name?.trim()) return fail({ status: 422, kind: "validation", reason: "nameMissing", message: "A source without a URL needs a name." })
      const revision = (existing?.revision ?? s.deletedAt.get(id) ?? 0) + 1
      const origin = input.origin
      if (existing && existing.origin.kind !== origin?.kind) return fail({ status: 422, kind: "validation", reason: "originFixed", message: "A source can't change between a URL and pasted text." })
      let next
      if (origin?.kind === "manual") {
        if (origin.text !== null && !pasted(origin.text)) return fail({ status: 422, kind: "validation", reason: "unreadableText", message: "That text isn't a list of servers this gateway can read." })
        if (!existing && origin.text === null) return fail({ status: 422, kind: "validation", reason: "textMissing", message: "A new source needs text." })
        next = { ...source(revision), id, name: stored(input.name), nameSet: true, origin: { kind: "manual" }, stored: 1, addedAt: existing?.addedAt ?? now() }
      } else {
        if (!existing && !origin?.url) return fail({ status: 422, kind: "validation", reason: "urlMissing", message: "A new source needs a URL." })
        if (origin.url && !/^https:\/\/[^/]/i.test(origin.url)) return fail({ status: 422, kind: "validation", reason: "notHttps", message: "The source URL must be an https address." })
        const base = existing ?? { ...source(revision), addedAt: now(), origin: { ...source(revision).origin, provider: { ...source(revision).origin.provider, title: "" } } }
        const host = () => new URL(origin.url ?? s.secrets.get(id)?.url).hostname
        next = { ...base, revision, id, name: stored(input.name) || base.origin.provider.title || host(), nameSet: input.name !== "" }
        const at = origin.url === null ? null : canonicalUrl(origin.url)
        next.origin = {
          ...next.origin, host: at === null ? next.origin.host ?? "" : at.authority.replace(/:\d+$/, ""), userAgent: origin.userAgent, refreshEverySeconds: origin.refreshEverySeconds || (next.origin.provider.suggestedRefreshSeconds ? 0 : 21600),
          paused: origin.paused,
        }
      }
      next = ordered(next, s.catalogue)
      s.sources.set(id, next)
      if (origin.kind === "remote") {
        s.secrets.set(id, { url: origin.url ?? s.secrets.get(id)?.url ?? null })
      }
      emit("source", { source: id })
      return json(200, sourceView(next))
    }
    const refreshes = rel.match(/^api\/sources\/([^/]+)\/refreshes$/)
    if (GET && refreshes) {
      const id = decodeURIComponent(refreshes[1])
      if (!s.sources.has(id)) return fail({ status: 404, kind: "validation", reason: "sourceGone", message: "That source is gone." })
      return json(200, s.refreshes?.get(id) ?? [])
    }
    const sourceUrl = rel.match(/^api\/sources\/([^/]+)\/url$/)
    if (GET && sourceUrl) {
      const secret = s.secrets.get(decodeURIComponent(sourceUrl[1]))
      return secret?.url ? json(200, { url: secret.url }) : fail({ status: 404, kind: "validation", reason: "notRemote", message: "That source has no URL." })
    }
    const recreate = rel.match(/^api\/slots\/([^/]+)\/client\/(enable|recreate)$/)
    if (recreate && req.method === "POST") {
      const target = s.slots.get(decodeURIComponent(recreate[1]))
      if (!target) return fail({ status: 404, kind: "validation", reason: "slotGone", message: "That slot is gone." })
      const needs = recreate[2] === "enable" ? "disabled" : "deleted"
      if (target.unifi.client !== needs) return fail({ status: 422, kind: "validation", reason: needs === "disabled" ? "clientNotDisabled" : "clientPresent", message: needs === "disabled" ? "This slot's VPN Client isn't turned off in UniFi." : "This slot's VPN Client is still in UniFi." })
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
      if (typeof input.userAgent === "string" && (input.userAgent.length > 200 || [...input.userAgent].some((c) => c < " " || c === "\x7f"))) {
        return fail({ status: 422, kind: "validation", reason: "badUserAgent", message: "A User-Agent is one line of at most 200 characters." })
      }
      if (!target) return fail({ status: 404, kind: "validation", reason: "sourceGone", message: "That source is gone." })
      if (target.origin.kind !== "remote") return fail({ status: 422, kind: "validation", reason: "notRemote", message: "Only a source with a URL refreshes." })
      /* As Go's: another agent is stored with the refresh, with no precondition, and moves the source's revision. */
      const agent = typeof input.userAgent === "string" ? input.userAgent || "Happ/3.0.0" : target.origin.userAgent
      if (agent !== target.origin.userAgent) s.sources.set(target.id, { ...target, revision: target.revision + 1, origin: { ...target.origin, userAgent: agent } })
      emit("source", { source: target.id })
      return json(202, {})
    }
    const probe = rel.match(/^api\/servers\/([^/]+)\/probe$/)
    if (probe && req.method === "POST") {
      const id = probe[1]
      if (!s.catalogue.some((l) => l.id === id)) return fail({ status: 404, kind: "validation", reason: "notTestable", message: "The core can't run that server, or it left its source." })
      const value = id === "l-ams" ? 111 : 222
      return json(200, { lineage: id, verdict: "succeeded", pingMs: value, newConnectionMs: value, at: now() })
    }
    /* As Go's: a press's body is {"seconds": n}, n one of Go's Holds, refused before any test. A press tests the server first,
     * and only a pass reaches the owner, which moves its slots there by hand and pins the server for n seconds from now: a press
     * on the pinned server starts its hold again, shorter or longer, and one on the server the slots are on moves nothing. Clear
     * drops only the preference it names. */
    const preferRoute = rel.match(/^api\/(groups|sources|built-ins)\/([^/]+)\/preferred\/([^/]+)$/)
    if (preferRoute && (req.method === "POST" || req.method === "DELETE")) {
      const [kind, id, server] = [preferRoute[1], decodeURIComponent(preferRoute[2]), decodeURIComponent(preferRoute[3])]
      if (kind === "built-ins" && id !== "all") return fail({ status: 404, kind: "validation", reason: "noRoute", message: "No such route." })
      const store = kind === "groups" ? s.groups : kind === "sources" ? s.sources
        : { get: () => ({ ...s.builtIn, order: ranked(allServers(), s.catalogue) }), set: (_, { preferred, moves7d }) => { s.builtIn = { preferred, moves7d } } }
      const follows = ({ exit }) => (kind === "groups" ? exit.kind === "group" && exit.group === id : kind === "sources" ? exit.kind === "source" && exit.source === id : exit.kind === "all")
      const changed = kind === "groups" ? "group" : kind === "sources" ? "source" : "builtIn"
      const gone = () => fail({ status: 404, kind: "validation", reason: kind === "groups" ? "groupGone" : "sourceGone", message: "That owner is gone." })
      if (req.method === "DELETE") {
        const endsAt = Date.parse(url.searchParams.get("endsAt") ?? "")
        if (Number.isNaN(endsAt)) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "endsAt must be the preference's end, as the view gives it." })
        const owner = store.get(id)
        if (!owner) return gone()
        if (owner.preferred?.server === server && Date.parse(owner.preferred.endsAt) === endsAt) store.set(id, { ...owner, preferred: null })
        emit(changed, kind === "sources" ? { source: id } : {})
        return json(200, {})
      }
      const { seconds, refusal: unpinned } = decodePreferInput(body ?? "")
      if (unpinned) return fail(unpinned)
      const known = s.catalogue.find((l) => l.id === server)
      if (!known) return fail({ status: 404, kind: "validation", reason: "notTestable", message: "The core can't run that server, or it left its source." })
      const owner = store.get(id)
      if (!owner) return gone()
      const slots = [...s.slots.values()].filter((slot) => routesOf(slot, s.splitRoutes).some(follows))
      if (slots.length === 0) return fail({ status: 422, kind: "validation", reason: "ownerIdle", message: "No slot uses it." })
      const members = kind === "groups" ? owner.resolved : kind === "built-ins" ? allServers() : s.catalogue.filter((l) => l.source === id && l.presence === "present").map((l) => l.id)
      if (!members.includes(server)) {
        return known.presence === "present"
          ? fail({ status: 422, kind: "validation", reason: "notMember", message: "That server isn't one it uses." })
          : fail({ status: 422, kind: "validation", reason: "serverGone", message: "That server is gone." })
      }
      const value = server === "l-ams" ? 111 : 222
      if (s.preferVerdict !== "succeeded") return json(200, { lineage: server, verdict: s.preferVerdict, pingMs: null, newConnectionMs: null, at: now() })
      /* As Go's book hears the press's pass: one pass leaves a failing record recovering, which the view gives as succeeded. */
      s.catalogue = s.catalogue.map((l) => (l.id === server ? { ...l, health: { ...l.health, verdict: "succeeded", current: true, checkedAt: now() } } : l))
      /* The pass lands in the press's one commit, so the view's revision moves once for both. */
      announce("catalogue")
      /* A move the runtime has landed, or one still landing, whose slots name the server and wait for their readback. */
      const move = (landed) => {
        const current = store.get(id)
        store.set(id, { ...current, preferred: { server, endsAt: new Date(Date.now() + seconds * 1000).toISOString() } })
        /* A route already serving on the server stays as it is: no move, and no connection closed. */
        const there = (route) => route.status === "serving" && !route.pending && route.server === server && route.appliedServer === server
        for (const slot of slots) {
          const now = s.slots.get(slot.id)
          const applied = { kind: "up", server }
          const moved = landed ? { status: "serving", downReason: null, server, appliedServer: server } : { server, pending: true }
          const rules = now.rules.map((r) => (follows(r) && !there(r) ? { ...r, ...moved, ...(landed && { applied }) } : r))
          const defFollows = follows({ exit: leafExitOf(now.exit) }) && !there(now)
          s.slots.set(slot.id, defFollows ? { ...now, ...moved, rules, ...(landed && { runtime: { ...now.runtime, applied } }) } : { ...now, rules })
        }
        emit("slot")
      }
      move(!s.holdPreferLanding)
      return json(200, { lineage: server, verdict: "succeeded", pingMs: value, newConnectionMs: value, at: now() })
    }
    /* As Go's rule sources: a URL read before the write that needs it, refused by why it failed, and lists picked of what it holds. */
    const listFetchRefused = (code, missing = []) => {
      if (missing.length > 0 || code === "missing_tag") return fail({ status: 422, kind: "validation", reason: "missingTag", detail: missing.join(", ") || undefined, message: "Some picked tags aren't in the bundle." })
      const detail = code.startsWith("http_") ? `HTTP ${code.slice(5)}` : code === "timeout" ? "Request timed out" : code === "network" ? "Connection failed" : undefined
      const reason = code === "unknown_format" ? "unsupportedFormat"
        : code === "no_usable_entries" ? "noUsableEntries"
        : code === "too_large" ? "tooLarge"
        : code === "format_changed" ? "formatChanged"
        : code === "too_many_entries" ? "tooManyEntries" : "fetchFailed"
      return fail({ status: 422, kind: "validation", reason, ...(detail ? { detail } : {}), message: detail ?? "Could not fetch the rule list." })
    }
    /** What a URL holds as the fake reads it: a code a test seeds, a profile, a bundle, or one list. */
    const fetchSource = async (url) => {
      if (s.listFetchMs) await new Promise((r) => setTimeout(r, s.listFetchMs))
      if (s.listFetchAnswer) return { code: s.listFetchAnswer }
      const profile = s.listProfiles.get(url) ?? null
      if (profile) return { shape: "profile", profile }
      const bundle = bundleAt(s.listBundles, url)
      return bundle ? { shape: "bundle", bundle } : { shape: "single" }
    }
    const holdsOf = (read) => (read.shape === "single" ? { kind: "single" }
      : read.shape === "bundle" ? { kind: "bundle", bundleKind: read.bundle.format }
      : { kind: "profile", profileName: read.profile.name, order: read.profile.order ?? ["block", "proxy", "direct"], defaultExit: read.profile.defaultExit })
    /** What a bundle's tags hold together, or the tags it lacks. */
    const tagsRead = (bundle, tags) => {
      const missing = tags.filter((t) => !bundle.tags.some((b) => b.name === t))
      if (missing.length > 0) return { missing }
      const of = bundle.tags.filter((b) => tags.includes(b.name))
      return { counts: { domainCount: of.reduce((n, b) => n + b.domains, 0), ipCount: of.reduce((n, b) => n + b.ips, 0), skipped: of.reduce((n, b) => n + b.skipped, 0) } }
    }
    const synced = () => ({ outcome: "ok", checkedAt: now(), updatedAt: now(), failures: 0, failureCode: null, retryAfter: null, missingTags: [] })
    const freshState = (addedAt = null) => ({ updatedAt: now(), addedAt, failureCode: null, missingTags: [], removedUpstream: false })
    const listNamesBut = (except) => new Set([...s.ruleLists.values()].filter((l) => !except.has(l.id)).map((l) => nameKey(l.name)))
    /** Go's freeName: base, or base with the first number that frees it, and takes it. */
    const freeListName = (base, taken) => {
      let name = base
      for (let n = 2; taken.has(nameKey(name)); n++) name = `${base} (${n})`
      taken.add(nameKey(name))
      return name
    }
    /** A profile's lists of a read: a list of each bucket with entries, in the order its buckets match, named after the source. */
    const profileLists = (sourceId, name, profile, taken) => profile.buckets.filter((b) => b.domains + b.ips > 0 && b.missing.length === 0)
      .map((b) => ({ id: `list-${++s.cursor}`, revision: 1, name: freeListName(`${name.trim()} · ${BUCKET_LABELS[b.bucket]}`, taken), autoNamed: true,
        origin: { kind: "from", sourceId, pick: { kind: "bucket", bucket: b.bucket } }, domainCount: b.domains, ipCount: b.ips, skipped: b.skipped, state: freshState() }))
    const urlRefusal = (raw) => (typeof raw !== "string" || raw.trim() === "" ? { status: 422, kind: "validation", reason: "urlMissing", message: "A rule source needs a URL." }
      : isDeeplink(raw) ? DEEPLINK
      : canonicalUrl(raw) === null ? { status: 422, kind: "validation", reason: "notHttps", message: "The rule source's URL must be an https address." } : null)
    const sourceAt = (key) => [...s.ruleSources.values()].toSorted((a, b) => bytewise(a.id, b.id)).find((src) => canonicalUrl(src.url)?.key === key)
    const duplicate = (src) => fail({ status: 409, kind: "conflict", reason: "duplicateUrl", message: `${src.name} already reads that URL.`, existingSourceId: src.id, existingName: src.name })
    const refuse = (reason, message, status = 422) => fail({ status, kind: "validation", reason, message })
    const everyOf = (seconds) => (seconds === 0 ? 21_600 : seconds)
    const refreshFits = (seconds) => seconds === 0 || (seconds >= MIN_REFRESH && seconds <= MAX_REFRESH)
    const childrenOf = (id) => [...s.ruleLists.values()].filter((l) => l.origin.kind === "from" && l.origin.sourceId === id)
    const deleteSourceWith = (src) => {
      for (const l of childrenOf(src.id)) {
        s.deletedAt.set(`list/${l.id}`, l.revision)
        s.ruleLists.delete(l.id)
      }
      s.deletedAt.set(`rule-source/${src.id}`, src.revision)
      s.ruleSources.delete(src.id)
    }

    if (rel === "api/rule-sources/inspect" && req.method === "POST") {
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode({ url: "*string", sourceId: "*string" }, value)
      if (!input) return fail(UNFORMED)
      if ((input.url === null) === (input.sourceId === null)) return refuse("malformed", "Inspect a URL or a rule source.")
      let url
      let existingSourceId
      if (input.url !== null) {
        const unfit = urlRefusal(input.url)
        if (unfit) return fail(unfit)
        const existing = sourceAt(canonicalUrl(input.url).key)
        if (existing) return json(200, { kind: "existing", existingSourceId: existing.id, name: existing.name, holds: existing.holds })
        url = input.url
      } else {
        const stored = s.ruleSources.get(input.sourceId)
        if (!stored) return refuse("ruleSourceGone", "That rule source is gone.", 404)
        url = stored.url
        existingSourceId = stored.id
      }
      const read = await fetchSource(url)
      if (read.code) return listFetchRefused(read.code)
      const { domainCount: domains, ipCount: ips, skipped } = s.listFetchCounts
      const found = read.shape === "profile" ? { format: "profile", profile: { order: ["block", "proxy", "direct"], ...read.profile } }
        : read.shape === "bundle" ? read.bundle : { format: "single", entries: { domains, ips, skipped } }
      return json(200, { kind: "inspection", ...(existingSourceId ? { existingSourceId } : {}), ...found })
    }
    if (rel === "api/rule-sources" && req.method === "PUT") {
      if (req.headers["if-none-match"] !== "*" || req.headers["if-match"] !== undefined) return fail({ status: 428, kind: "validation", reason: "preconditionMissing", message: "Send If-None-Match: * to create." })
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode(RULE_SOURCE, value)
      if (!input) return fail(UNFORMED)
      const { initial } = input
      if (!input.name.trim()) return refuse("nameMissing", "A rule source needs a name.")
      const unfit = urlRefusal(input.url)
      if (unfit) return fail(unfit)
      if (!refreshFits(input.refreshEverySeconds)) return refuse("badRefresh", "A rule source refreshes every 15 minutes to 7 days.")
      let listName = initial.listName ?? ""
      let tags = null
      if (initial.kind === "single" || initial.kind === "profile") {
        if (initial.listName !== null || initial.tags !== null) return refuse("malformed", "Only a bundle's first list has a name and tags of its own.")
        listName = input.name
      } else if (initial.kind === "bundle") {
        const picked = admitTags(initial.tags ?? [])
        if (picked.refusal) return fail(picked.refusal)
        tags = picked.tags
        if (!listName.trim()) return refuse("nameMissing", "A rule list needs a name.")
      } else return refuse("malformed", "A rule source holds one list, a bundle, or a routing profile.")
      const key = canonicalUrl(input.url).key
      const existing = sourceAt(key)
      if (existing) return duplicate(existing)
      if (initial.kind !== "profile" && listNamesBut(new Set()).has(nameKey(listName))) return refuse("nameTaken", "That name is already in use.")
      const read = await fetchSource(input.url)
      if (read.code) return listFetchRefused(read.code)
      if (read.shape !== initial.kind) return listFetchRefused("format_changed")
      const id = `src-${++s.cursor}`
      const src = { id, revision: (s.deletedAt.get(`rule-source/${id}`) ?? 0) + 1, name: input.name.trim(), url: input.url.trim(), holds: holdsOf(read),
        refreshEverySeconds: everyOf(input.refreshEverySeconds), paused: input.paused, dueAt: now(), fetch: synced() }
      let lists
      if (read.shape === "single") {
        const { domainCount, ipCount, skipped } = s.listFetchCounts
        lists = [{ id: `list-${++s.cursor}`, revision: 1, name: src.name, origin: { kind: "from", sourceId: id, pick: { kind: "whole" } }, domainCount, ipCount, skipped, state: freshState() }]
      } else if (read.shape === "bundle") {
        const got = tagsRead(read.bundle, tags)
        if (got.missing) return listFetchRefused("missing_tag", got.missing)
        lists = [{ id: `list-${++s.cursor}`, revision: 1, name: listName.trim(), origin: { kind: "from", sourceId: id, pick: { kind: "tags", tags } }, ...got.counts, state: freshState() }]
      } else {
        const missing = read.profile.buckets.flatMap((b) => b.missing)
        if (missing.length > 0) return listFetchRefused("missing_tag", missing)
        lists = profileLists(id, src.name, read.profile, listNamesBut(new Set()))
        if (lists.length === 0) return refuse("noUsableEntries", "The routing profile holds no bucket with entries.")
      }
      s.ruleSources.set(id, src)
      for (const l of lists) s.ruleLists.set(l.id, l)
      emit("ruleList")
      return json(200, { source: ruleSourceOut(src, true), lists: lists.map(listOut) })
    }
    const sourceRoute = rel.match(/^api\/rule-sources\/([^/]+)$/)
    if (sourceRoute && req.method === "PUT") {
      const id = decodeURIComponent(sourceRoute[1])
      if (req.headers["if-match"] === undefined || req.headers["if-none-match"] !== undefined) return fail({ status: 428, kind: "validation", reason: "preconditionMissing", message: "Send If-Match to change a rule source." })
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode({ name: "string", url: "*string", refreshEverySeconds: "float", paused: "bool" }, value)
      if (!input) return fail(UNFORMED)
      if (!refreshFits(input.refreshEverySeconds)) return refuse("badRefresh", "A rule source refreshes every 15 minutes to 7 days.")
      if (!input.name.trim()) return refuse("nameMissing", "A rule source needs a name.")
      if (input.url !== null) {
        const unfit = urlRefusal(input.url)
        if (unfit) return fail(unfit)
      }
      const src = s.ruleSources.get(id)
      if (!src) return refuse("ruleSourceGone", "That rule source is gone.", 404)
      if (req.headers["if-match"] !== `"${src.revision}"`) return fail({ status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: src.revision })
      const children = childrenOf(id)
      const next = { ...src, revision: src.revision + 1, name: input.name.trim(), refreshEverySeconds: everyOf(input.refreshEverySeconds), paused: input.paused }
      const lists = new Map(children.map((l) => [l.id, l]))
      if (input.url !== null && canonicalUrl(input.url).key !== canonicalUrl(src.url).key) {
        const other = sourceAt(canonicalUrl(input.url).key)
        if (other && other.id !== id) return duplicate(other)
        const read = await fetchSource(input.url)
        if (read.code) return listFetchRefused(read.code)
        if (read.shape !== src.holds.kind) return listFetchRefused("format_changed")
        for (const l of children) {
          if (read.shape === "bundle") {
            const got = tagsRead(read.bundle, l.origin.pick.tags)
            if (got.missing) return listFetchRefused("missing_tag", got.missing)
            lists.set(l.id, { ...l, ...got.counts, state: freshState(l.state?.addedAt ?? null) })
          } else if (read.shape === "single") lists.set(l.id, { ...l, ...s.listFetchCounts, state: freshState() })
        }
        next.url = input.url.trim()
        next.holds = holdsOf(read)
        next.fetch = synced()
      }
      if (next.name !== src.name) {
        const renaming = new Set(children.filter((l) => l.origin.pick.kind === "whole" || (src.holds.kind === "profile" && l.autoNamed)).map((l) => l.id))
        const taken = listNamesBut(renaming)
        for (const l of children.filter((c) => renaming.has(c.id))) {
          const named = l.origin.pick.kind === "whole" ? next.name : freeListName(`${next.name} · ${BUCKET_LABELS[l.origin.pick.bucket]}`, taken)
          if (l.origin.pick.kind === "whole" && nameKey(named) !== nameKey(l.name) && taken.has(nameKey(named))) return refuse("nameTaken", "That name is already in use.")
          if (named !== l.name) lists.set(l.id, { ...lists.get(l.id), name: named, revision: l.revision + 1 })
        }
      }
      s.ruleSources.set(id, next)
      for (const [lid, l] of lists) s.ruleLists.set(lid, l)
      emit("ruleList")
      return json(200, ruleSourceOut(next, true))
    }
    if (sourceRoute && req.method === "DELETE") {
      const id = decodeURIComponent(sourceRoute[1])
      if (req.headers["if-none-match"] !== undefined) return fail({ status: 428, kind: "validation", reason: "preconditionMissing", message: "A delete takes If-Match, or no precondition." })
      const src = s.ruleSources.get(id)
      if (!src) return refuse("ruleSourceGone", "That rule source is gone.", 404)
      if (req.headers["if-match"] !== undefined && req.headers["if-match"] !== `"${src.revision}"`) return fail({ status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: src.revision })
      const usedBy = childrenOf(id).flatMap((l) => listOut(l).usedBy)
      if (usedBy.length > 0) return fail({ status: 409, kind: "referenced", reason: "inUse", message: `This rule source's lists are used by ${routeNames(usedBy)}. Remove their rules first.`, usedBy })
      deleteSourceWith(src)
      emit("ruleList")
      return json(200, {})
    }
    const sourcePart = rel.match(/^api\/rule-sources\/([^/]+)\/(url|refresh)$/)
    if (sourcePart) {
      const [id, part] = [decodeURIComponent(sourcePart[1]), sourcePart[2]]
      const src = s.ruleSources.get(id)
      if (!src) return refuse("ruleSourceGone", "That rule source is gone.", 404)
      if (GET && part === "url") return json(200, { url: src.url, revision: src.revision })
      if (req.method === "POST" && part === "refresh") {
        emit("ruleList")
        return json(202, {})
      }
    }
    const listRoute = rel.match(/^api\/rule-lists(?:\/([^/]+))?$/)
    if (listRoute && req.method === "PUT") {
      const given = listRoute[1] === undefined ? null : decodeURIComponent(listRoute[1])
      const creates = given === null
      if (creates && (req.headers["if-none-match"] !== "*" || req.headers["if-match"] !== undefined)) return fail({ status: 428, kind: "validation", reason: "preconditionMissing", message: "Send If-None-Match: * to create." })
      if (!creates && (req.headers["if-match"] === undefined || req.headers["if-none-match"] !== undefined)) return fail({ status: 428, kind: "validation", reason: "preconditionMissing", message: "Send If-Match to change a rule list." })
      const { value, problem: unread } = parse()
      if (unread) return fail(unread)
      const input = goDecode(RULE_LIST, value)
      if (!input) return fail(UNFORMED)
      if (!input.name.trim()) return refuse("nameMissing", "A rule list needs a name.")
      const { origin } = input
      let parsed = null
      let tags = null
      if (origin.kind === "manual") {
        if (origin.sourceId !== null || origin.pick !== null) return refuse("malformed", "Pasted text has no rule source.")
        if (origin.text !== null) {
          parsed = parseEntries(origin.text)
          if (parsed.refusal) return fail(parsed.refusal)
        }
      } else if (origin.kind === "from") {
        if (origin.text !== null || origin.sourceId === null || origin.pick === null) return refuse("malformed", "A picked list names its rule source and what it picks.")
        const pick = origin.pick
        if (pick.kind === "tags" && pick.bucket === "") {
          const picked = admitTags(pick.tags ?? [])
          if (picked.refusal) return fail(picked.refusal)
          tags = picked.tags
        } else if (!(pick.kind === "whole" && pick.tags === null && pick.bucket === "") && !(pick.kind === "bucket" && pick.tags === null && BUCKETS.includes(pick.bucket))) {
          return refuse("badSelection", "A rule list picks a source whole, tags of a bundle, or a bucket of a routing profile.")
        }
      } else return refuse("malformed", "A rule list is pasted text or picked of a rule source.")
      const id = given ?? `list-${++s.cursor}`
      const existing = s.ruleLists.get(id)
      if (!creates && !existing) return refuse("ruleListGone", "That rule list is gone.", 404)
      if (existing && req.headers["if-match"] !== `"${existing.revision}"`) return fail({ status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: existing.revision })
      if (existing && (existing.origin.kind === "manual") !== (origin.kind === "manual")) return refuse("originFixed", "A rule list can't change between pasted text and a rule source.")
      const name = input.name.trim()
      if ((!existing || nameKey(existing.name) !== nameKey(name)) && listNamesBut(new Set([id])).has(nameKey(name))) return refuse("nameTaken", "That name is already in use.")
      const revision = (existing?.revision ?? s.deletedAt.get(`list/${id}`) ?? 0) + 1
      let next
      if (origin.kind === "manual") {
        if (!existing && origin.text === null) return refuse("textMissing", "A new rule list needs text.")
        next = { ...(existing ?? { skipped: 0 }), ...(parsed ?? {}), id, revision, name, origin: { kind: "manual" }, state: null, text: origin.text ?? existing.text }
      } else {
        const src = s.ruleSources.get(origin.sourceId)
        if (!src) return refuse("ruleSourceGone", "That rule source is gone.", 404)
        const was = existing?.origin
        const pick = tags ? { kind: "tags", tags } : origin.pick.kind === "whole" ? { kind: "whole" } : { kind: "bucket", bucket: origin.pick.bucket }
        if (existing && (was.sourceId !== origin.sourceId || was.pick.kind !== pick.kind || (pick.kind === "bucket" && was.pick.bucket !== pick.bucket))) return refuse("originFixed", "A rule list keeps its rule source, and what kind of thing it picks of it.")
        if (!existing && (src.holds.kind !== "bundle" || pick.kind !== "tags")) return refuse("notBundle", "Only a bundle's tags make a list of their own.")
        next = { ...(existing ?? {}), id, revision, name, origin: { kind: "from", sourceId: src.id, pick }, state: existing?.state ?? freshState() }
        if (pick.kind === "tags" && JSON.stringify(pick.tags) !== JSON.stringify(was?.pick.tags)) {
          const read = await fetchSource(src.url)
          if (read.code) return listFetchRefused(read.code)
          if (read.shape !== "bundle") return listFetchRefused("format_changed")
          const got = tagsRead(read.bundle, pick.tags)
          if (got.missing) return listFetchRefused("missing_tag", got.missing)
          Object.assign(next, got.counts, { state: freshState() })
        }
        if (pick.kind === "whole" && src.name !== name) s.ruleSources.set(src.id, { ...src, name, revision: src.revision + 1 })
        if (next.name !== existing?.name) delete next.autoNamed
      }
      s.ruleLists.set(id, next)
      emit("ruleList")
      return json(200, listOut(next))
    }
    if (listRoute?.[1] && req.method === "DELETE") {
      const id = decodeURIComponent(listRoute[1])
      if (req.headers["if-none-match"] !== undefined) return fail({ status: 428, kind: "validation", reason: "preconditionMissing", message: "A delete takes If-Match, or no precondition." })
      const raw = url.searchParams.getAll("sourceRevision")
      if (raw.length > 1 || (raw.length === 1 && !/^\d+$/.test(raw[0]))) return fail({ status: 400, kind: "validation", reason: "badQuery", message: "sourceRevision is the rule source's revision." })
      const sourceRevision = raw.length === 1 ? Number(raw[0]) : null
      const existing = s.ruleLists.get(id)
      if (!existing) return refuse("ruleListGone", "That rule list is gone.", 404)
      if (req.headers["if-match"] !== undefined && req.headers["if-match"] !== `"${existing.revision}"`) return fail({ status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: existing.revision })
      const { usedBy } = listOut(existing)
      if (usedBy.length > 0) return fail({ status: 409, kind: "referenced", reason: "inUse", message: `This rule list is used by ${routeNames(usedBy)}. Remove its rules first.`, usedBy })
      if (existing.origin.kind === "from") {
        const src = s.ruleSources.get(existing.origin.sourceId)
        const { pick } = existing.origin
        if (pick.kind === "bucket" && !existing.state?.removedUpstream) return refuse("profileManaged", "A routing profile's list goes when its bucket does. Delete the rule source instead.")
        if (pick.kind === "whole" || (pick.kind === "tags" && childrenOf(src.id).length === 1)) {
          if (sourceRevision === null) return fail({ status: 428, kind: "validation", reason: "sourceRevisionMissing", message: "This list is its rule source's last, so deleting it deletes the source. Send ?sourceRevision." })
          if (sourceRevision !== src.revision) return fail({ status: 412, kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: src.revision })
          deleteSourceWith(src)
          emit("ruleList")
          return json(200, {})
        }
      }
      s.deletedAt.set(`list/${id}`, existing.revision)
      s.ruleLists.delete(id)
      emit("ruleList")
      return json(200, {})
    }
    const listText = rel.match(/^api\/rule-lists\/([^/]+)\/text$/)
    if (GET && listText) {
      const list = s.ruleLists.get(decodeURIComponent(listText[1]))
      return list?.origin.kind === "manual" ? json(200, { revision: list.revision, text: list.text }) : fail({ status: 404, kind: "validation", reason: "ruleListGone", message: "That rule list has no pasted text." })
    }
    if (rel.startsWith("api/")) return fail({ status: 404, kind: "validation", reason: "noRoute", message: "No such route." })

    const file = path.join(dist, rel)
    if (rel && fs.existsSync(file) && fs.statSync(file).isFile()) {
      entry.status = 200
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" })
      return res.end(fs.readFileSync(file))
    }
    entry.status = 200
    res.writeHead(200, { "Content-Type": "text/html" })
    res.end(fs.readFileSync(path.join(dist, "index.html")))
  })

  return new Promise((resolve) => {
    http_.listen(port, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${http_.address().port}${base}`,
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
        const { applied } = running(leafExitOf(current.exit))
        const rules = current.rules.map((r) => (r.pending ? { ...r, appliedServer: r.server, pending: false, applied: running(r.exit).applied } : r))
        s.slots.set(id, { ...current, rules, appliedServer: current.server, pending: false, runtime: { ...current.runtime, applied } })
        emit("slot", { slot: id })
      },
      /** Another writer renames a slot. */
      renameSlot(id, name) {
        const current = s.slots.get(id)
        s.slots.set(id, revised(current, id, current.version + 1, { name, exit: current.exit, revert: current.revert, rules: current.rules }, s.splitRoutes))
        emit("slot", { slot: id })
      },
      splitRoute: (id) => s.splitRoutes.get(id),
      splitRoutes: () => [...s.splitRoutes.values()],
      /** Another writer changes a split route, or deletes it with `null`. `announce` false is a change the page hasn't heard of yet. */
      changeSplitRoute(id, patch, { announce = true } = {}) {
        const current = s.splitRoutes.get(id)
        if (patch === null) {
          s.deletedAt.set(`split/${id}`, current.revision)
          s.splitRoutes.delete(id)
        } else {
          const next = { ...current, ...patch, revision: current.revision + 1 }
          s.splitRoutes.set(id, next)
          for (const [sid, slot] of s.slots) {
            if (slot.exit.kind === "split" && slot.exit.split === id) s.slots.set(sid, syncSlotToSplit(slot, next))
          }
        }
        refreshUsedBy()
        if (announce) emit("splitRoute")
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
      ruleList: (id) => s.ruleLists.get(id),
      ruleLists: () => [...s.ruleLists.values()],
      /** Another writer changes a rule list, or deletes it with `null`. */
      changeRuleList(id, patch) {
        const current = s.ruleLists.get(id)
        if (patch === null) {
          s.deletedAt.set(`list/${id}`, current.revision)
          s.ruleLists.delete(id)
        } else s.ruleLists.set(id, { ...current, ...patch, revision: current.revision + 1 })
        emit("ruleList")
      },
      ruleSource: (id) => s.ruleSources.get(id),
      /** Another writer changes a rule source. */
      changeRuleSource(id, patch) {
        const current = s.ruleSources.get(id)
        s.ruleSources.set(id, { ...current, ...patch, revision: current.revision + 1 })
        emit("ruleList")
      },
      /** A read of a source ends: it worked, bringing `lists` (patches by list id), or failed for `failureCode`. No revision moves. */
      fetchedSource(id, { failureCode = null, missingTags = [], lists = {} } = {}) {
        const current = s.ruleSources.get(id)
        const { fetch } = current
        const next = failureCode ? { ...fetch, outcome: "failed", checkedAt: now(), failures: fetch.failures + 1, failureCode, missingTags }
          : { ...fetch, outcome: "ok", checkedAt: now(), updatedAt: now(), failures: 0, failureCode: null, retryAfter: null, missingTags: [] }
        s.ruleSources.set(id, { ...current, fetch: next })
        for (const [lid, patch] of Object.entries(lists)) s.ruleLists.set(lid, { ...s.ruleLists.get(lid), ...patch })
        announce("ruleList")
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
        } else s.slots.set(id, { ...current, ...patch, unifi: { ...current.unifi, name: patch.name ?? current.unifi.name }, version: current.version + 1 })
        refreshUsedBy()
        if (announce) emit("slot", { slot: id })
        else s.revision++
      },
      /** Another writer changes a setting. */
      changeSettings(patch) {
        s.settings = { ...s.settings, ...patch, revision: s.settings.revision + 1 }
        emit("settings")
      },
      /** A refresh changes the source's servers without moving its revision. `announce` false is one the page hasn't heard of. */
      refreshDocument(id, { addServer, announce = true } = {}) {
        const current = s.sources.get(id)
        if (addServer) s.catalogue = [...s.catalogue, addServer]
        s.sources.set(id, ordered(current, s.catalogue))
        if (announce) emit("source", { source: id })
      },
      /** The owner's UniFi routes come to point at a slot's VPN Client. */
      reference: (id) => { s.referenced.add(id) },
      /** The update that runs ends: `outcome`, and for failed a `reason`. */
      endUpdate({ outcome, reason = null, message = null }) {
        const { running: { attempt, version }, pressedAt } = s.update
        s.update = { ...s.update, running: null, last: { attempt, version, at: pressedAt, outcome, reason, message } }
      },
      rotateToken: () => { s.token = `token-${Number(s.token.split("-")[1]) + 1}` },
      /** The reference feed joins Aurora as a second source. The servers labelled in `missing` left the feed. */
      addAcme({ missing = [] } = {}) {
        const { servers, source: sub } = acme()
        s.catalogue = [...s.catalogue, ...servers.map((l) => (missing.includes(l.label) ? { ...l, presence: "missing", missingSince: new Date().toISOString() } : l))]
        s.sources.set(sub.id, ordered(sub, s.catalogue))
        s.secrets.set(sub.id, { url: "https://acme.example/sub" })
      },
      /** Another writer changes a group or a source, as a preference that ends or a slot that leaves it changes them. */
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
      /** The daemon stops: the stream drops and every API request fails until `start`. */
      stop() {
        s.stopped = true
        for (const res of sse) res.destroy()
        sse.clear()
      },
      start: () => { s.stopped = false },
      dropEvents() {
        for (const res of sse) res.destroy()
        sse.clear()
      },
      close: () => new Promise((done) => {
        for (const res of sse) res.destroy()
        http_.closeAllConnections()
        http_.close(() => done())
      }),
    }))
  })
}
