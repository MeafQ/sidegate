import { count, listFailureWords, sliceFailureWords } from "./format.ts"
import { t, tp } from "./i18n.ts"
import { MAX_NAME_LENGTH, type FeedView, type LeafExit, type ListId, type MatchSourceView, type ProfileAction, type RouteView, type SliceFailureCode, type SliceRef, type SliceView, type SourceView, type UsageRef } from "./schema.ts"

/* Rulesets as the page names, counts and rates them, and the slices of them a route's rules refer to. A list is pasted text or a
 * feed; a feed holds one list, a bundle of tagged lists (`geosite.dat`, `geoip.dat`) or a routing profile's lists, one a bucket. */


/** What a list is, as its row and its page say it. */
export type ListKind = "manual" | "single" | "geosite" | "geoip" | "profile"

export const kindOf = (list: MatchSourceView): ListKind =>
  (list.kind === "manual" ? "manual" : list.holds.kind === "single" ? "single" : list.holds.kind === "geodat" ? list.holds.format : "profile")

const KIND_WORDS: Record<ListKind, string> = {
  get manual() { return t("list.kind.manual") },
  get single() { return t("list.kind.single") },
  get geosite() { return t("list.kind.bundle") },
  get geoip() { return t("list.kind.bundle") },
  get profile() { return t("list.kind.profile") },
}
export const kindWords = (list: MatchSourceView) => KIND_WORDS[kindOf(list)]

/** The order a profile's actions match in, block-proxy-direct where it says none. */
const actionOrder = (order: readonly ProfileAction[]): readonly ProfileAction[] => (order.length > 0 ? order : ["block", "proxy", "direct"])

const BUCKET_KEY = {
  "block:domains": "list.bucket.block.domains",
  "block:ips": "list.bucket.block.ips",
  "proxy:domains": "list.bucket.proxy.domains",
  "proxy:ips": "list.bucket.proxy.ips",
  "direct:domains": "list.bucket.direct.domains",
  "direct:ips": "list.bucket.direct.ips",
} as const

/** A profile's list by its slice, `proxy:domains`, in words: "Proxy sites". Null for a slice no profile holds. */
export function bucketLabel(slice: string): string | null {
  return Object.hasOwn(BUCKET_KEY, slice) ? t(BUCKET_KEY[slice as keyof typeof BUCKET_KEY]) : null
}

/** A profile's lists in the order its rules match them: its sites in its actions' order, then its IPs in that order. */
function profileBuckets(order: readonly ProfileAction[]): string[] {
  const actions = actionOrder(order)
  return [...actions.map((a) => `${a}:domains`), ...actions.map((a) => `${a}:ips`)]
}

/** A profile's stored lists, in `profileBuckets` order. */
export function bucketsOf(list: MatchSourceView): SliceView[] {
  if (list.kind !== "feed" || list.holds.kind !== "profile") return []
  return profileBuckets(list.holds.order).flatMap((slice) => list.slices.filter((s) => s.slice === slice))
}

/** How a ref is drawn: its icon's kind. */
export type RefKind = "manual" | "single" | "tag" | "profile" | "gone"

export const listOf = (ref: Pick<SliceRef, "source">, lists: readonly MatchSourceView[]) => lists.find((l) => l.id === ref.source) ?? null

export function refKind(ref: SliceRef, lists: readonly MatchSourceView[]): RefKind {
  const list = listOf(ref, lists)
  if (list === null) return "gone"
  const kind = kindOf(list)
  return kind === "geosite" || kind === "geoip" ? "tag" : kind
}

/** A ref as the page names it: the list's own name for its whole, `geosite.dat:youtube` for a tag, `RoscomVPN:Proxy sites` for one
 * of a profile's lists. */
export function refLabel(ref: SliceRef, lists: readonly MatchSourceView[]): string {
  const list = listOf(ref, lists)
  if (list === null) return ref.slice === "" ? t("list.removedRuleset") : t("list.removedRulesetSlice", { slice: ref.slice })
  if (ref.slice === "") return list.name
  if (list.kind === "feed" && list.holds.kind === "profile") return `${list.name}:${bucketLabel(ref.slice) ?? ref.slice}`
  return `${list.name}:${ref.slice}`
}

export const refKey = (ref: SliceRef) => `${ref.source}\u0000${ref.slice}`
export const sameRef = (a: SliceRef, b: SliceRef) => a.source === b.source && a.slice === b.slice

/** The slice a ref names as stored, none while not loaded yet. */
function slicesOf(ref: SliceRef, lists: readonly MatchSourceView[]): SliceView[] {
  return listOf(ref, lists)?.slices.filter((s) => s.slice === ref.slice) ?? []
}

/** What a ref holds: its slices' entries, null while none is stored. */
export function refCounts(ref: SliceRef, lists: readonly MatchSourceView[]): { domains: number; ips: number } | null {
  const slices = slicesOf(ref, lists).filter((s) => s.updatedAt !== null)
  if (slices.length === 0) return null
  return { domains: slices.reduce((a, s) => a + s.domains, 0), ips: slices.reduce((a, s) => a + s.ips, 0) }
}

/** "412", "9,340 ranges", "1,906 + 12 ranges": entries in their own units. */
export const countWords = ({ domains, ips }: { domains: number; ips: number }) =>
  (ips === 0 ? count(domains) : domains === 0 ? tp("count.range", ips, { count: count(ips) }) : `${count(domains)} + ${tp("count.range", ips, { count: count(ips) })}`)

/** A ref's kind in words, as a rule's chip's card says it. */
const REF_KIND_WORDS: Record<RefKind, string> = {
  get manual() { return t("list.refKind.manual") },
  get single() { return t("list.refKind.single") },
  get tag() { return t("list.refKind.tag") },
  get profile() { return t("list.refKind.profile") },
  get gone() { return t("list.refKind.gone") },
}

/** What a ref is, beside its count: a list's or a profile's kind, nothing for a bundle's tag, whose label says it. */
export function refMeta(ref: SliceRef, lists: readonly MatchSourceView[]): string {
  const counts = refCounts(ref, lists)
  const count = counts === null ? null : countWords(counts)
  const kind = refKind(ref, lists)
  const lead = kind === "tag" || kind === "gone" ? null : REF_KIND_WORDS[kind]
  if (count === null) return lead ?? ""
  return lead === null ? count : `${lead} · ${count}`
}

/** What a ref is and holds, every kind named with explicit units: "Bundle tag · 1,906 domains", "Profile · 743 domains",
 * "Manual ruleset · 17 domains, 1 IP range" (disambiguated from hand-typed dashed literal chips). */
export function refKindCount(ref: SliceRef, lists: readonly MatchSourceView[]): string {
  const counts = refCounts(ref, lists)
  const rawKind = refKind(ref, lists)
  const kind = rawKind === "manual" ? t("list.refKind.manualFull") : REF_KIND_WORDS[rawKind]
  if (counts === null) return kind
  const held = heldWords(counts)
  return `${kind} · ${held || t("list.zeroEntries")}`
}

/** "14 domains", "1 IP range", "1,906 domains, 12 IP ranges": what a frozen slice still holds, every count with its unit. */
const heldWords = ({ domains, ips }: { domains: number; ips: number }) =>
  [domains > 0 ? tp("count.domain", domains, { count: count(domains) }) : null, ips > 0 ? tp("count.ipRange", ips, { count: count(ips) }) : null]
    .filter((w) => w !== null).join(", ")

/** Why a ref needs attention on a route: its list is gone, its slice is frozen on a cached snapshot (warn while it holds entries, bad
 * when empty), or a single feed has never loaded a snapshot yet. Failing refreshes of feeds with a snapshot belong to Rulesets.
 * `words` is the sidebar's and the heading's, `reason` a chip's card's, `meta` the match picker's row's; `count` what a frozen
 * slice still holds in its units, null when it holds nothing. */
type RefTrouble = { readonly tone: "bad" | "warn"; readonly words: string; readonly reason: string; readonly meta: string; readonly count: string | null }

/** A tag a bundle dropped, or a list a profile dropped: frozen on what was cached. */
function removedWords(code: SliceFailureCode): { words: string; reason: string } | null {
  if (code === "missing_tag") return { words: t("list.removedFromRuleset"), reason: t("list.removedFromBundle") }
  if (code === "missing_upstream") return { words: t("list.removedFromRuleset"), reason: t("list.removedFromProfile") }
  return null
}

export function refTrouble(ref: SliceRef, lists: readonly MatchSourceView[]): RefTrouble | null {
  const list = listOf(ref, lists)
  if (list === null) return { tone: "bad", words: t("list.gone"), reason: t("list.rulesetDeleted"), meta: t("list.gone"), count: null }
  const slices = slicesOf(ref, lists)
  const failed = slices.find((s) => s.failure !== null)
  if (failed?.failure) {
    const held = { domains: slices.reduce((a, s) => a + s.domains, 0), ips: slices.reduce((a, s) => a + s.ips, 0) }
    const count = held.domains + held.ips > 0 ? heldWords(held) : null
    const tone = count === null ? "bad" : "warn"
    const removed = removedWords(failed.failure)
    if (removed) return { tone, ...removed, meta: count === null ? t("list.removed") : t("list.removedCached", { count }), count }
    const words = sliceFailureWords(failed.failure)
    return { tone, words, reason: words, meta: words, count }
  }
  if (list.kind === "feed" && list.holds.kind === "single" && list.fetch.workedAt === null && refreshTroubled(list)) {
    const words = t("list.noSnapshotYet", { why: whyFailed(list) })
    return { tone: "bad", words, reason: words, meta: words, count: null }
  }
  return null
}

/** Whether a ref's slice is stored: a tag no rule loaded yet holds nothing until a save reads it. */
export const refLoaded = (ref: SliceRef, lists: readonly MatchSourceView[]) => slicesOf(ref, lists).some((s) => s.updatedAt !== null)

/** Every ref one could pick of a list, in the order its page lists them: its whole, a profile's stored lists in `profileBuckets` order,
 * or a bundle's stored tags (its catalog, read apart, names the rest). A tag or list frozen on its last snapshot, as one its bundle
 * or profile dropped, is offered no more: a rule that holds it keeps it until it is taken out. */
export function pickable(list: MatchSourceView): SliceRef[] {
  const ref = (slice: string): SliceRef => ({ source: list.id, slice })
  if (list.kind === "manual" || list.holds.kind === "single") return [ref("")]
  const live = list.holds.kind === "geodat" ? list.slices : bucketsOf(list)
  return live.filter((s) => s.failure === null).map((s) => ref(s.slice))
}

/** Why a ref can't join a route that holds `taken` already: it is there. */
export function refConflict(ref: SliceRef, taken: readonly SliceRef[]): "inRoute" | null {
  return taken.some((t) => sameRef(t, ref)) ? "inRoute" : null
}

/** A profile's action as a route's Exit: Block and Direct taken, a proxy's the owner's to pick. */
const actionExit = (action: string): LeafExit | null => (action === "block" ? { kind: "block" } : action === "direct" ? { kind: "direct" } : null)

/** The rules a profile becomes in a route's draft: one a list that holds entries and is still upstream, in `profileBuckets` order, Block
 * and Direct taken, a proxy's Exit the owner's to pick. */
export function profileRules(list: MatchSourceView): { refs: SliceRef[]; exit: LeafExit | null }[] {
  return bucketsOf(list)
    .filter((s) => s.domains + s.ips > 0 && s.failure !== "missing_upstream")
    .map((s) => ({ refs: [{ source: list.id, slice: s.slice }], exit: actionExit(s.slice.split(":")[0] ?? "") }))
}

/** The Everything else a route of `list` starts at: a profile's default as its rules take theirs, else Direct. */
export const profileDefault = (list: MatchSourceView): LeafExit | null =>
  list.kind === "feed" && list.holds.kind === "profile" ? actionExit(list.holds.defaultExit) : { kind: "direct" }

/* ── A rule's own entries ── */

/** An entry of a rule's own, as the page shows it: `custom.com` for the core's `domain:custom.com`, a single address without its /32. */
export const entryText = (entry: string) => entry.replace(/^domain:/, "").replace(/\/32$/, "")

/** What an entry is, in a word. */
export function entryKind(entry: string): string {
  if (entry.startsWith("full:")) return t("list.entryKind.exactDomain")
  const bare = entryText(entry)
  if (IPV4.test(bare)) return t("list.entryKind.ip")
  if (CIDR.test(bare)) return t("list.entryKind.ipRange")
  return t("list.entryKind.domain")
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

export const FAULT_WORDS: Record<"invalid" | "private" | "ipv6", string> = {
  get invalid() { return t("list.fault.invalid") },
  get private() { return t("list.fault.private") },
  get ipv6() { return t("list.fault.ipv6") },
}

/** What a paste holds: one entry a line, or several split by commas or spaces, each once, in the order typed. */
export const splitEntries = (text: string): string[] => [...new Set(text.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean))]

/** The bytes a rule's own entries take, as the daemon counts its 4 KiB. */
export const inlineBytes = (inline: readonly string[]) => new TextEncoder().encode(inline.join("\n")).length

/** The extensions of the files rulesets come as, which a search for a ruleset's file name ends in and no destination does. */
const FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "dat", "txt", "list", "json", "yaml", "yml", "conf", "cfg", "ini", "csv", "tsv", "mrs", "srs", "acl", "rules", "rule", "toml", "xml", "log",
  "bak", "gz", "tar", "bin", "db", "sqlite", "mmdb", "geosite", "geoip",
])

/** Whether a search is an address, IPv4 or IPv6, rather than a domain. */
export function looksLikeAddress(query: string): boolean {
  const q = query.trim()
  return IPV4.test(q) || (IPV6.test(q) && q.includes(":"))
}

/** Whether a search looks like a destination to test, a domain or an address, rather than words to find: a file's name, such as
 * `geosite.dat`, is words. IPv6 counts, so the page can say it isn't supported. */
export function looksLikeDestination(query: string): boolean {
  const q = query.trim()
  if (q === "" || /\s/.test(q)) return false
  if (looksLikeAddress(q)) return true
  return DOMAIN.test(q) && !FILE_EXTENSIONS.has(q.replace(/\.$/, "").split(".").at(-1)?.toLowerCase() ?? "")
}

/* ── A list as Rulesets rates it ── */

/** Whether a feed's last read failed. */
export const sourceFailing = (feed: FeedView) => feed.fetch.failures > 0 || feed.fetch.outcome === "failed"
/** Whether a feed is paused on what it cached: no refresh runs until the owner asks, so a failed read is no trouble. */
export const autoOff = (feed: FeedView) => feed.paused && feed.fetch.workedAt !== null
const refreshTroubled = (feed: FeedView) => sourceFailing(feed) && !autoOff(feed)
/** Whether a feed's first read is out: never worked, not failing, not paused. */
export const firstReadRuns = (feed: FeedView) => feed.fetch.workedAt === null && !sourceFailing(feed) && !feed.paused

/** Why a feed's last read failed, in words: a profile's missing tags by name. */
export function whyFailed({ fetch: { failureCode, missingTags } }: FeedView): string {
  if (missingTags.length > 0) return missingTags.length === 1 ? t("list.missingTag", { tag: missingTags[0] }) : t("list.missingTags", { tags: missingTags.join(", ") })
  return failureCode ? listFailureWords(failureCode) : t("common.failed")
}

/** What is wrong with a list on Rulesets: it holds nothing, or its feed's reads fail. Frozen slices belong to the routes that use them. */
type ListTrouble = { readonly kind: "empty" | "failing"; readonly tone: "bad" | "warn"; readonly words: string }

export function listTrouble(list: MatchSourceView): ListTrouble | null {
  const loaded = list.slices.filter((s) => s.updatedAt !== null)
  const read = list.kind === "manual" || list.fetch.workedAt !== null
  if (read && list.slices.length > 0 && loaded.length > 0 && loaded.every((s) => s.domains + s.ips === 0)) return { kind: "empty", tone: "bad", words: t("list.noEntries") }
  if (list.kind === "feed" && refreshTroubled(list)) return { kind: "failing", tone: list.fetch.workedAt === null ? "bad" : "warn", words: whyFailed(list) }
  return null
}

/** Rulesets' entry in the sidebar: how many lists need attention, and the worst tone among them. */
export function listsAttention(lists: readonly MatchSourceView[]): { count: number; tone: "bad" | "warn" } | null {
  const troubles = lists.flatMap((l) => { const t = listTrouble(l); return t ? [t] : [] })
  if (troubles.length === 0) return null
  return { count: troubles.length, tone: troubles.some((t) => t.tone === "bad") ? "bad" : "warn" }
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
    const rules = route.rules.flatMap((r, i) => (r.refs.some((x) => sameRef(x, ref)) ? [i + 1] : []))
    return rules.length > 0 ? [{ route, rules }] : []
  })
}

/* ── URLs ── */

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
function urlParts(url: string, hosts: ReadonlySet<string>): { host: string; file: string; hidden: boolean } | null {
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
