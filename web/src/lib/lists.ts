import { ago, listFailureWords } from "./format.ts"
import { MAX_NAME_LENGTH, type FeedView, type LeafExit, type ListId, type MatchSourceView, type ProfileAction, type RouteView, type SliceRef, type SliceView, type SourceView, type UsageRef } from "./schema.ts"

/* Rulesets as the page names, counts and rates them, and the slices of them a route's rules refer to. A list is pasted text or a
 * feed; a feed holds one list, a bundle of tagged lists (`geosite.dat`, `geoip.dat`) or a routing profile's cells. */

const n = (count: number) => count.toLocaleString("en-US")
const cap = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** What a list is, as its row and its page say it. */
export type ListKind = "manual" | "single" | "geosite" | "geoip" | "profile"

export const kindOf = (list: MatchSourceView): ListKind =>
  (list.kind === "manual" ? "manual" : list.holds.kind === "single" ? "single" : list.holds.kind === "geodat" ? list.holds.format : "profile")

const KIND_WORDS: Record<ListKind, string> = { manual: "Manual", single: "Feed · single list", geosite: "Feed · bundle", geoip: "Feed · bundle", profile: "Feed · profile" }
export const kindWords = (list: MatchSourceView) => KIND_WORDS[kindOf(list)]

/** "sites" or "IPs": a profile cell's kind in words. */
const CELL_KINDS: Record<string, string> = { domains: "sites", ips: "IPs" }
export const ACTION_WORDS: Record<ProfileAction, string> = { block: "Block", proxy: "Proxy", direct: "Direct" }
/** "Block → Proxy → Direct": the order a profile's actions match in, block-proxy-direct where it says none. */
export const actionOrder = (order: readonly ProfileAction[]): readonly ProfileAction[] => (order.length > 0 ? order : ["block", "proxy", "direct"])
export const orderWords = (order: readonly ProfileAction[]) => actionOrder(order).map((a) => ACTION_WORDS[a]).join(" → ")

/** A profile cell's action, `proxy` of `proxy:domains`, or null for anything else. */
const actionOfCell = (slice: string): ProfileAction | null => {
  const [action] = slice.split(":")
  return action === "block" || action === "proxy" || action === "direct" ? action : null
}
export const isAction = (slice: string): slice is ProfileAction => slice === "block" || slice === "proxy" || slice === "direct"

/** How a ref is drawn: its icon's kind. */
export type RefKind = "manual" | "single" | "tag" | "profile" | "gone"

export const listOf = (ref: Pick<SliceRef, "source">, lists: readonly MatchSourceView[]) => lists.find((l) => l.id === ref.source) ?? null

export function refKind(ref: SliceRef, lists: readonly MatchSourceView[]): RefKind {
  const list = listOf(ref, lists)
  if (list === null) return "gone"
  const kind = kindOf(list)
  return kind === "geosite" || kind === "geoip" ? "tag" : kind
}

/** A ref as the page names it: the list's own name for its whole, `geosite.dat:youtube` for a tag, `RoscomVPN:Proxy` for a profile's
 * action and `RoscomVPN:Proxy sites` for one of its cells. */
export function refLabel(ref: SliceRef, lists: readonly MatchSourceView[]): string {
  const list = listOf(ref, lists)
  if (list === null) return ref.slice === "" ? "Removed list" : `Removed list:${ref.slice}`
  if (ref.slice === "") return list.name
  if (list.kind === "feed" && list.holds.kind === "profile") {
    if (isAction(ref.slice)) return `${list.name}:${ACTION_WORDS[ref.slice]}`
    const [action, kind] = ref.slice.split(":")
    return `${list.name}:${cap(action ?? "")} ${CELL_KINDS[kind ?? ""] ?? kind}`
  }
  return `${list.name}:${ref.slice}`
}

export const refKey = (ref: SliceRef) => `${ref.source}\u0000${ref.slice}`
export const sameRef = (a: SliceRef, b: SliceRef) => a.source === b.source && a.slice === b.slice

/** The slices a ref stands for as stored: its own, or each cell of a profile's action. None while not loaded yet. */
export function slicesOf(ref: SliceRef, lists: readonly MatchSourceView[]): SliceView[] {
  const list = listOf(ref, lists)
  if (list === null) return []
  if (list.kind === "feed" && list.holds.kind === "profile" && isAction(ref.slice)) return list.slices.filter((s) => actionOfCell(s.slice) === ref.slice)
  return list.slices.filter((s) => s.slice === ref.slice)
}

/** What a ref holds: its slices' entries, null while none is stored. */
export function refCounts(ref: SliceRef, lists: readonly MatchSourceView[]): { domains: number; ips: number } | null {
  const slices = slicesOf(ref, lists).filter((s) => s.updatedAt !== null)
  if (slices.length === 0) return null
  return { domains: slices.reduce((a, s) => a + s.domains, 0), ips: slices.reduce((a, s) => a + s.ips, 0) }
}

/** "412", "9,340 ranges", "1,906 + 12 ranges": entries in their own units. */
export const countWords = ({ domains, ips }: { domains: number; ips: number }) =>
  (ips === 0 ? n(domains) : domains === 0 ? `${n(ips)} ${ips === 1 ? "range" : "ranges"}` : `${n(domains)} + ${n(ips)} ${ips === 1 ? "range" : "ranges"}`)

/** What a ref is, beside its count: a list's or a profile's kind, nothing for a bundle's tag, whose label says it. */
export function refMeta(ref: SliceRef, lists: readonly MatchSourceView[]): string {
  const counts = refCounts(ref, lists)
  const count = counts === null ? null : countWords(counts)
  const kind = refKind(ref, lists)
  const lead = kind === "manual" ? "List" : kind === "single" ? "Feed" : kind === "profile" ? "Profile" : null
  if (count === null) return lead ?? ""
  return lead === null ? count : `${lead} · ${count}`
}

/** Why a ref matches less than it says: its list is gone, its tag or cell is missing upstream, or its feed's reads fail and it keeps
 * what it last read. Null while all is well, and for one not loaded yet, which a save loads. */
export type RefTrouble = { readonly tone: "bad" | "warn"; readonly words: string }

export function refTrouble(ref: SliceRef, lists: readonly MatchSourceView[]): RefTrouble | null {
  const list = listOf(ref, lists)
  if (list === null) return { tone: "bad", words: "Gone" }
  const slices = slicesOf(ref, lists)
  if (slices.some((s) => s.failure === "missing_tag")) return { tone: "bad", words: "Missing" }
  if (slices.some((s) => s.failure === "missing_upstream")) return { tone: "bad", words: "Removed upstream" }
  if (list.kind === "feed" && list.holds.kind === "profile" && isAction(ref.slice) && slices.length === 0) return { tone: "bad", words: "Empty" }
  if (list.kind === "feed" && refreshTroubled(list)) return { tone: "warn", words: whyFailed(list) }
  return null
}

/** Whether a ref's slice is stored: a tag no rule loaded yet holds nothing until a save reads it. */
export const refLoaded = (ref: SliceRef, lists: readonly MatchSourceView[]) => slicesOf(ref, lists).some((s) => s.updatedAt !== null)

/** Every ref one could pick of a list, in the order its page lists them: its whole, a profile's actions in its order and then its cells,
 * or a bundle's stored tags (its catalog, read apart, names the rest). */
export function pickable(list: MatchSourceView): SliceRef[] {
  const ref = (slice: string): SliceRef => ({ source: list.id, slice })
  if (list.kind === "manual" || list.holds.kind === "single") return [ref("")]
  if (list.holds.kind === "geodat") return list.slices.map((s) => ref(s.slice))
  const actions = actionOrder(list.holds.order).filter((a) => list.slices.some((s) => actionOfCell(s.slice) === a))
  return [...actions.map(ref), ...list.slices.map((s) => ref(s.slice))]
}

/** Why a ref can't join a route that holds `taken` already: it is there, or it is a profile's action beside one of its own cells, or a
 * cell beside its action. */
export function refConflict(ref: SliceRef, taken: readonly SliceRef[]): "inRoute" | "actionAndCell" | null {
  if (taken.some((t) => sameRef(t, ref))) return "inRoute"
  const clash = taken.some((t) => t.source === ref.source && ((isAction(ref.slice) && actionOfCell(t.slice) === ref.slice && t.slice !== ref.slice)
    || (isAction(t.slice) && actionOfCell(ref.slice) === t.slice && t.slice !== ref.slice)))
  return clash ? "actionAndCell" : null
}

/** The rules a profile becomes in a route's draft, in the order its actions match: one rule each, Block and Direct taken, a proxy's
 * Exit the owner's to pick. */
export function profileRules(list: MatchSourceView): { refs: SliceRef[]; exit: LeafExit | null }[] {
  if (list.kind !== "feed" || list.holds.kind !== "profile") return []
  return actionOrder(list.holds.order)
    .filter((a) => list.slices.some((s) => actionOfCell(s.slice) === a))
    .map((action) => ({ refs: [{ source: list.id, slice: action }], exit: action === "block" ? { kind: "block" } : action === "direct" ? { kind: "direct" } : null }))
}

/* ── A rule's own entries ── */

/** An entry of a rule's own, as the page shows it: `custom.com` for the core's `domain:custom.com`, a single address without its /32. */
export const entryText = (entry: string) => entry.replace(/^domain:/, "").replace(/\/32$/, "")

/** What an entry is, in a word. */
export function entryKind(entry: string): "Domain" | "Exact domain" | "IP" | "IP range" {
  if (entry.startsWith("full:")) return "Exact domain"
  const bare = entryText(entry)
  if (IPV4.test(bare)) return "IP"
  if (CIDR.test(bare)) return "IP range"
  return "Domain"
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
const CIDR = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}\/([12]?\d|3[0-2])$/
const DOMAIN = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,63}\.?$/i
const IPV6 = /^\[?[0-9a-f:]*:[0-9a-f:.]*\]?(\/\d+)?$/i

/** Every IPv4 range no public destination is in, internal/rulelist's unroutable: an entry that overlaps one is private. */
const UNROUTABLE: readonly (readonly [number, number])[] = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12], [0xc0a80000, 16], [0xe0000000, 4], [0xf0000000, 4],
]
const toInt = (ip: string) => ip.split(".").reduce((a, o) => (a * 256) + Number(o), 0)
function isPrivate(entry: string): boolean {
  const [ip = "", bits = "32"] = entry.split("/")
  const [v, b] = [toInt(ip), Number(bits)]
  /* Two prefixes overlap when the shorter one holds the other's network. */
  return UNROUTABLE.some(([net, len]) => { const m = Math.min(b, len); return Math.floor(v / 2 ** (32 - m)) === Math.floor(net / 2 ** (32 - m)) })
}

/** What a typed entry looks like, ahead of the daemon's word: a domain, an IPv4 address or range, or a fault as the daemon names one.
 * The prefixes a pasted line may carry (`domain:`, `full:`, AdGuard's `||x^`, a Clash or Surge rule) are read as the daemon reads them. */
export type Typed = { readonly kind: "domain" | "ipv4"; readonly text: string } | { readonly kind: "fault"; readonly fault: "invalid" | "private" | "ipv6"; readonly text: string }

export function typedEntry(raw: string): Typed {
  const text = raw.trim()
  let bare = text.replace(/^(domain|full):/i, "").replace(/^\|\|(.*)\^$/, "$1").replace(/^\+\./, "")
  const rule = /^(DOMAIN-SUFFIX|DOMAIN|HOST-SUFFIX|HOST|IP-CIDR),([^,]+)/i.exec(bare)
  if (rule) bare = rule[2] ?? ""
  bare = bare.trim()
  if (IPV4.test(bare) || CIDR.test(bare)) return isPrivate(bare) ? { kind: "fault", fault: "private", text } : { kind: "ipv4", text }
  if (IPV6.test(bare) && bare.includes(":")) return { kind: "fault", fault: "ipv6", text }
  return DOMAIN.test(bare) ? { kind: "domain", text } : { kind: "fault", fault: "invalid", text }
}

export const FAULT_WORDS = { invalid: "Not a domain or IPv4 range", private: "Private IP range", ipv6: "IPv6 is not supported" } as const

/** What a paste holds: one entry a line, or several split by commas or spaces, each once, in the order typed. */
export const splitEntries = (text: string): string[] => [...new Set(text.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean))]

/** The bytes a rule's own entries take, as the daemon counts its 4 KiB. */
export const inlineBytes = (inline: readonly string[]) => new TextEncoder().encode(inline.join("\n")).length

/** Whether a search looks like a destination to test, a domain or an address, rather than words to find. IPv6 counts, so the page can
 * say it isn't supported. */
export function looksLikeDestination(query: string): boolean {
  const q = query.trim()
  if (q === "" || /\s/.test(q)) return false
  if (IPV4.test(q)) return true
  if (IPV6.test(q) && q.includes(":")) return true
  return DOMAIN.test(q)
}

/* ── A list as Rulesets rates it ── */

/** Whether a feed's last read failed. */
export const sourceFailing = (feed: FeedView) => feed.fetch.failures > 0 || feed.fetch.outcome === "failed"
/** Whether a feed is paused on what it cached: no refresh runs until the owner asks, so a failed read is no trouble. */
export const autoOff = (feed: FeedView) => feed.paused && feed.fetch.updatedAt !== null
export const refreshTroubled = (feed: FeedView) => sourceFailing(feed) && !autoOff(feed)
/** Whether a feed's first read is out: never read, not failing, not paused. */
export const firstReadRuns = (feed: FeedView) => feed.fetch.updatedAt === null && !sourceFailing(feed) && !feed.paused

/** Why a feed's last read failed, in words: a profile's missing tags by name. */
export function whyFailed({ fetch: { failureCode, missingTags } }: FeedView): string {
  if (missingTags.length > 0) return missingTags.length === 1 ? `Missing tag: ${missingTags[0]}` : `Missing tags: ${missingTags.join(", ")}`
  return failureCode ? listFailureWords(failureCode) : "Failed"
}

/** What is wrong with a list, worst first: a tag or cell a rule refers to is missing, it holds nothing, its reads fail, or a paused
 * profile's last read lacked tags. `fix` says what fixes it: a Retry, or the route a missing slice is used in. */
export type ListTrouble = { readonly kind: "missing" | "removed" | "empty" | "failing"; readonly tone: "bad" | "warn"; readonly words: string; readonly slices: readonly string[] }

export function listTrouble(list: MatchSourceView): ListTrouble | null {
  const missing = list.slices.filter((s) => s.failure === "missing_tag").map((s) => s.slice)
  if (missing.length > 0) return { kind: "missing", tone: "bad", slices: missing, words: missing.length === 1 ? `Missing tag: ${missing[0]}` : `${missing.length} tags missing` }
  const removed = list.slices.filter((s) => s.failure === "missing_upstream").map((s) => s.slice)
  if (removed.length > 0) return { kind: "removed", tone: "bad", slices: removed, words: `Removed upstream: ${removed.join(", ")}` }
  const loaded = list.slices.filter((s) => s.updatedAt !== null)
  const read = list.kind === "manual" || list.fetch.updatedAt !== null
  if (read && list.slices.length > 0 && loaded.length > 0 && loaded.every((s) => s.domains + s.ips === 0)) return { kind: "empty", tone: "bad", slices: [], words: "No entries" }
  if (list.kind === "feed" && refreshTroubled(list)) return { kind: "failing", tone: list.fetch.updatedAt === null ? "bad" : "warn", slices: [], words: whyFailed(list) }
  if (list.kind === "feed" && list.fetch.missingTags.length > 0) return { kind: "missing", tone: "warn", slices: [], words: whyFailed(list) }
  return null
}

/** Rulesets' entry in the sidebar: how many lists need attention, and the worst tone among them. */
export function listsAttention(lists: readonly MatchSourceView[]): { count: number; tone: "bad" | "warn" } | null {
  const troubles = lists.flatMap((l) => { const t = listTrouble(l); return t ? [t] : [] })
  if (troubles.length === 0) return null
  return { count: troubles.length, tone: troubles.some((t) => t.tone === "bad") ? "bad" : "warn" }
}

/** When a feed was read and how often it is; pasted text has no schedule. */
export function freshness(list: MatchSourceView, now: number): string {
  if (list.kind === "manual") {
    const at = list.slices[0]?.updatedAt
    return at ? `Edited ${ago(at, now)}` : "Pasted"
  }
  const { updatedAt } = list.fetch
  if (list.paused) return updatedAt === null ? "Auto-refresh off · no snapshot yet" : `Auto-refresh off · Refreshed ${ago(updatedAt, now)}`
  if (updatedAt !== null) return `Refreshed ${ago(updatedAt, now)}`
  return sourceFailing(list) ? "No snapshot yet" : "Fetching…"
}

/** What a list holds, in its table's Entries / Slices cell: its entries, a bundle's tags and the entries loaded, or a profile's cells. */
export function holdsWords(list: MatchSourceView): string {
  const total = list.slices.reduce((a, s) => ({ domains: a.domains + s.domains, ips: a.ips + s.ips }), { domains: 0, ips: 0 })
  if (list.kind === "manual" || list.holds.kind === "single") return countWords(total)
  if (list.holds.kind === "geodat") return `${n(list.holds.tags)} ${list.holds.tags === 1 ? "tag" : "tags"} · ${n(list.slices.length)} loaded`
  const actions = actionOrder(list.holds.order).filter((a) => list.slices.some((s) => actionOfCell(s.slice) === a))
  return `${list.slices.length} ${list.slices.length === 1 ? "cell" : "cells"} · ${actions.map((a) => ACTION_WORDS[a]).join(", ")}`
}

/** A list's usages by route, in the view's route order: each route once, with the numbers of its rules that refer to it. */
export function usesByRoute(usedBy: readonly UsageRef[], routes: readonly RouteView[]): { route: RouteView; rules: number[] }[] {
  return routes.flatMap((route) => {
    const rules = usedBy.flatMap((u) => (u.kind === "route" && u.route === route.id && u.rule !== null ? [route.rules.findIndex((r) => r.id === u.rule) + 1] : [])).filter((i) => i > 0)
    return rules.length > 0 ? [{ route, rules: [...new Set(rules)].toSorted((a, b) => a - b) }] : []
  })
}

/** The rules of `routes` that refer to `ref`, by route. */
export function refUses(ref: SliceRef, routes: readonly RouteView[]): { route: RouteView; rules: number[] }[] {
  return routes.flatMap((route) => {
    const rules = route.rules.flatMap((r, i) => (r.refs.some((x) => sameRef(x, ref) || (x.source === ref.source && actionOfCell(ref.slice) === x.slice)) ? [i + 1] : []))
    return rules.length > 0 ? [{ route, rules }] : []
  })
}

/* ── URLs ── */

/** A feed's address, in two spans so a narrow row cuts its middle: the host and folders, and the file with what is hidden after it. */
export function addressParts({ address, hasHidden }: Pick<FeedView, "address" | "hasHidden">): { dir: string; file: string } {
  const slash = address.indexOf("/")
  if (slash < 0) return { dir: address, file: hasHidden ? "/•••" : "" }
  const last = address.lastIndexOf("/")
  return { dir: address.slice(0, last), file: `${address.slice(last)}${hasHidden ? "?•••" : ""}` }
}

/** The URL a feed's editor shows in place of what it hides, never a value it sends. */
export const maskedUrl = ({ address }: Pick<FeedView, "address">) => `https://${address}${address.includes("/") ? "?•••" : "/•••"}`

/** A host as two hosts are compared: canonicalised through URL, with no brackets, no trailing dot, lower case. */
function hostKey(host: string): string {
  const bare = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()
  const authority = bare.includes(":") ? `[${bare}]` : bare
  if (URL.canParse(`https://${authority}/`)) return new URL(`https://${authority}/`).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()
  return bare
}

/** The hosts VPN subscriptions are fetched from, whose providers write a token in the path. */
export const subscriptionHosts = (sources: readonly Pick<SourceView, "origin">[]): ReadonlySet<string> =>
  new Set(sources.flatMap((s) => (s.origin.kind === "remote" && s.origin.host !== "" ? [hostKey(s.origin.host)] : [])))

/** A URL's host, and the last segment of its path, decoded where it can be: none on a host a VPN subscription is fetched from. */
export function urlParts(url: string, hosts: ReadonlySet<string>): { host: string; file: string; hidden: boolean } | null {
  if (!URL.canParse(url)) return null
  const parsed = new URL(url)
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  if (hosts.has(hostKey(host))) return { host, file: "", hidden: true }
  const last = parsed.pathname.split("/").filter(Boolean).at(-1) ?? ""
  try {
    return { host, file: decodeURIComponent(last), hidden: false }
  } catch {
    return { host, file: last, hidden: false }
  }
}

/** `name`, trimmed and capped to `max` characters so auto-suggested names never exceed the daemon's limit. */
export function fitName(name: string, max = MAX_NAME_LENGTH): string {
  const chars = [...name.trim()]
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("").trim()
}

/** Whether `name` exceeds the daemon's route/ruleset name length cap. */
export const nameTooLong = (name: string) => [...name.trim()].length > MAX_NAME_LENGTH

/** What a feed of a URL is named by before the owner names it: its file, or its host, within MAX_NAME_LENGTH. */
export const urlName = (url: string, hosts: ReadonlySet<string>): string => {
  const parts = urlParts(url, hosts)
  return parts === null ? "" : fitName(parts.file || parts.host)
}

/** `name`, or the first of "name 2", "name 3", … that none of `taken` holds, in any casing, within MAX_NAME_LENGTH. */
export function freeName(name: string, taken: Iterable<string>): string {
  const keys = new Set([...taken].map((t) => t.trim().toLowerCase()))
  const base = fitName(name)
  let free = base
  for (let i = 2; keys.has(free.trim().toLowerCase()); i++) {
    const suffix = ` ${i}`
    free = `${fitName(base, MAX_NAME_LENGTH - suffix.length)}${suffix}`
  }
  return free
}

/** Whether another list holds `name`, in any casing. */
export const listNameTaken = (name: string, lists: readonly Pick<MatchSourceView, "id" | "name">[], except?: ListId | null) => {
  const key = name.trim().toLowerCase()
  return key !== "" && lists.some((l) => l.id !== except && l.name.trim().toLowerCase() === key)
}
