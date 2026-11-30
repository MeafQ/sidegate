import { ago, DEFAULT_REFRESH, listFailureWords, refreshWords } from "./format.ts"
import type { ProfileAction, ProfileBucket, RuleListView, RuleSourceView, SourceView } from "./schema.ts"

/* Rule sources and the lists picked of them, as the page groups, names and rates them. A source holds one list, a bundle of tagged
 * lists, or a routing profile's buckets; a pasted list has none. */

/** One top-level entry of Rule lists: a pasted list, a single URL's one list, or a bundle or profile with the lists picked of it. */
export type ListEntry =
  | { readonly kind: "manual"; readonly list: RuleListView }
  | { readonly kind: "single"; readonly source: RuleSourceView; readonly list: RuleListView }
  | { readonly kind: "group"; readonly source: RuleSourceView; readonly lists: readonly RuleListView[] }

/** The source a list is picked of, or null for a pasted one. */
export const sourceOf = (list: RuleListView, sources: readonly RuleSourceView[]): RuleSourceView | null =>
  (list.origin.kind === "from" ? sources.find((s) => s.id === (list.origin as { sourceId: string }).sourceId) ?? null : null)

/** Whether a list is picked of `source`. */
const pickedOf = (list: RuleListView, source: RuleSourceView) => list.origin.kind === "from" && list.origin.sourceId === source.id

/** The profile's action order, block-proxy-direct when it says none. */
const actionsOf = (order: readonly ProfileAction[]): readonly ProfileAction[] => (order.length > 0 ? order : ["block", "proxy", "direct"])
const SITES: Record<ProfileAction, ProfileBucket> = { block: "BlockSites", proxy: "ProxySites", direct: "DirectSites" }
const IPS: Record<ProfileAction, ProfileBucket> = { block: "BlockIp", proxy: "ProxyIp", direct: "DirectIp" }

/** The order a profile's buckets match in: every Sites bucket by its action order before every Ip one. */
export const bucketOrder = (order: readonly ProfileAction[]): ProfileBucket[] => [...actionsOf(order).map((a) => SITES[a]), ...actionsOf(order).map((a) => IPS[a])]

/** The bucket a list picks, or null. */
export const bucketOf = (list: RuleListView): ProfileBucket | null => (list.origin.kind === "from" && list.origin.pick.kind === "bucket" ? list.origin.pick.bucket : null)

/** The tags a list picks of a bundle, none for any other. */
export const tagsOf = (list: RuleListView): readonly string[] => (list.origin.kind === "from" && list.origin.pick.kind === "tags" ? list.origin.pick.tags : [])

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)

/** A source's lists in the order the page shows them: a profile's in the order its buckets match, a bundle's by name. */
export function listsOf(source: RuleSourceView, lists: readonly RuleListView[]): RuleListView[] {
  const mine = lists.filter((l) => pickedOf(l, source))
  if (source.holds.kind !== "profile") return mine.toSorted(byName)
  const order = bucketOrder(source.holds.order)
  const rank = (l: RuleListView) => order.indexOf(bucketOf(l) ?? "BlockSites")
  return mine.toSorted((a, b) => rank(a) - rank(b))
}

/** Every top-level entry, by name: pasted lists, single URLs by their list, and bundles and profiles by their source. A single
 * source's list is its own entry only while it stands; a bundle or profile stands with no list left, for lists yet to come. */
export function entriesOf(sources: readonly RuleSourceView[], lists: readonly RuleListView[]): ListEntry[] {
  const known = new Set(sources.map((s) => s.id))
  const out: ListEntry[] = lists.filter((l) => l.origin.kind === "manual" || !known.has(l.origin.sourceId)).map((list) => ({ kind: "manual", list }))
  for (const source of sources) {
    const mine = listsOf(source, lists)
    if (source.holds.kind === "single") out.push(...mine.map((list): ListEntry => ({ kind: "single", source, list })))
    else out.push({ kind: "group", source, lists: mine })
  }
  return out.toSorted((a, b) => entryName(a).localeCompare(entryName(b)))
}

export const entryName = (entry: ListEntry) => (entry.kind === "group" ? entry.source.name : entry.list.name)

/** A list of its own on Rule lists: a pasted one or a single URL's. */
export type PlainEntry = Exclude<ListEntry, { kind: "group" }>
export type GroupEntry = Extract<ListEntry, { kind: "group" }>

/** Entries in the order Rule lists draws them, which its inspector's default walks too: the pasted lists and single URLs by name in
 * one section first, then each bundle and profile by its name, its lists in `listsOf`'s order. */
export function libraryOrder(entries: readonly ListEntry[]): { plain: PlainEntry[]; groups: GroupEntry[] } {
  return { plain: entries.filter((e): e is PlainEntry => e.kind !== "group"), groups: entries.filter((e): e is GroupEntry => e.kind === "group") }
}

/** The prefix a profile names its lists by. */
const prefixOf = (source: RuleSourceView) => `${source.name} · `

/** A list's name under its source's header: a profile's list without the profile's name before it, or its name as the owner gave it. */
export const shortName = (list: RuleListView, source: RuleSourceView | null): string =>
  (source !== null && source.holds.kind === "profile" && list.name.startsWith(prefixOf(source)) && list.name.length > prefixOf(source).length ? list.name.slice(prefixOf(source).length) : list.name)

/** A list's name where its source isn't beside it: a profile's list a renamed one led by the profile's name. */
export const qualifiedName = (list: RuleListView, source: RuleSourceView | null): string =>
  (source !== null && source.holds.kind === "profile" && !list.name.startsWith(prefixOf(source)) ? `${prefixOf(source)}${list.name}` : list.name)

export const WEEK_MS = 7 * 86_400_000

/** Whether a profile added the list this week and no rule matches it yet. */
export const isNew = (list: RuleListView, now: number) =>
  list.state?.addedAt != null && list.usedBy.length === 0 && now - Date.parse(list.state.addedAt) < WEEK_MS

/** Whether a source's last read failed. */
export const sourceFailing = (source: RuleSourceView) => source.fetch.failures > 0 || source.fetch.outcome === "failed"

/** Whether a source's lists are paused on what it cached: no refresh runs until the owner asks, so a failed last read is no
 * trouble and its row says Auto-refresh off. */
export const autoOff = (source: RuleSourceView) => source.paused && source.fetch.updatedAt !== null

/** Whether a source's failing reads are a trouble: they fail, and it is not paused on what it cached. */
export const refreshTroubled = (source: RuleSourceView) => sourceFailing(source) && !autoOff(source)

/** What is wrong with a list, worst first: its profile dropped its bucket, it holds nothing, its bundle lacks every tag or some of
 * them, or its source's reads fail. `own` leaves its source's failing reads out, for a list under its source's header, which says
 * them itself. */
export type ListTrouble =
  | { readonly kind: "removed"; readonly tone: "bad"; readonly words: string }
  | { readonly kind: "empty"; readonly tone: "bad"; readonly words: string }
  | { readonly kind: "missing"; readonly tone: "bad" | "warn"; readonly words: string; readonly tags: readonly string[] }
  | { readonly kind: "failing"; readonly tone: "warn"; readonly words: string }

export function listTrouble(list: RuleListView, source: RuleSourceView | null, own = false): ListTrouble | null {
  if (list.state?.removedUpstream) return { kind: "removed", tone: "bad", words: "Removed upstream" }
  const missing = list.state?.missingTags ?? []
  if (missing.length > 0) {
    const all = tagsOf(list).every((t) => missing.includes(t))
    return { kind: "missing", tone: all ? "bad" : "warn", tags: missing, words: all ? "All tags missing" : missing.length === 1 ? `Missing tag: ${missing[0]}` : `${missing.length} tags missing` }
  }
  if (list.domainCount + list.ipCount === 0 && (source === null || source.fetch.updatedAt !== null)) return { kind: "empty", tone: "bad", words: "No entries" }
  if (!own && source !== null && refreshTroubled(source)) return { kind: "failing", tone: "warn", words: "Refresh failing" }
  return null
}

/** Why a source's last read failed, in words: a profile's missing tags by name. */
export function whyFailed({ fetch: { failureCode, missingTags } }: RuleSourceView): string {
  if (missingTags.length > 0) return missingTags.length === 1 ? `Missing tag: ${missingTags[0]}` : `Missing tags: ${missingTags.join(", ")}`
  return failureCode ? listFailureWords(failureCode) : "Failed"
}

/** What is wrong with a bundle or a profile itself: its reads fail, or, paused on what it cached, its last read lacked tags its
 * profile names. */
export type SourceTrouble = { readonly kind: "failing" | "missing"; readonly tone: "warn"; readonly words: string }

export function sourceTrouble(source: RuleSourceView): SourceTrouble | null {
  if (refreshTroubled(source)) return { kind: "failing", tone: "warn", words: `Refresh failing: ${whyFailed(source)}` }
  const { missingTags } = source.fetch
  if (missingTags.length > 0) return { kind: "missing", tone: "warn", words: `Missing ${missingTags.length === 1 ? "tag" : "tags"}: ${missingTags.join(", ")}` }
  return null
}

/** When a source was read and how often it is: Auto-refresh off while paused, with when it was last read or that it never was;
 * else when it was read and its interval; else, never read, that its first read failed or runs. */
export function freshness(source: RuleSourceView, now: number): string {
  const { updatedAt } = source.fetch
  if (source.paused) return updatedAt === null ? "Auto-refresh off · no snapshot yet" : `Auto-refresh off · Updated ${ago(updatedAt, now)}`
  if (updatedAt !== null) return `Updated ${ago(updatedAt, now)} · every ${refreshWords(source.refreshEverySeconds || DEFAULT_REFRESH)}`
  return sourceFailing(source) ? "No snapshot yet" : "Fetching…"
}

/** Whether a source's first read is out: never read, not failing, not paused, so a Refresh would ask for what runs already. */
export const firstReadRuns = (source: RuleSourceView) => source.fetch.updatedAt === null && !sourceFailing(source) && !source.paused

/** What a split route's rule says of its list's trouble. A list whose source fails still matches what it cached, and Rule lists says
 * the failure, so the rule says nothing; one that never loaded matches nothing, and is unavailable. */
export type RuleTrouble = Exclude<ListTrouble, { kind: "failing" }> | { readonly kind: "unavailable"; readonly tone: "bad"; readonly words: string }

export function ruleTrouble(list: RuleListView, source: RuleSourceView | null): RuleTrouble | null {
  const trouble = listTrouble(list, source)
  if (trouble === null || trouble.kind !== "failing") return trouble
  return list.domainCount + list.ipCount === 0 ? { kind: "unavailable", tone: "bad", words: "List unavailable" } : null
}

/** The trouble a source's header rolls up of its lists: the worst of their own, or null. */
export function rolledUp(lists: readonly RuleListView[], source: RuleSourceView): ListTrouble | null {
  const troubles = lists.flatMap((l) => listTrouble(l, source, true) ?? [])
  return troubles.find((t) => t.tone === "bad") ?? troubles[0] ?? null
}

/** A source's address, drawn in two spans so a narrow row cuts its middle: the host and folders, and the file with what is hidden after
 * it, `?•••` past a path or `/•••` past a host alone. */
export function addressParts({ address, hasHidden }: Pick<RuleSourceView, "address" | "hasHidden">): { dir: string; file: string } {
  const slash = address.indexOf("/")
  if (slash < 0) return { dir: address, file: hasHidden ? "/•••" : "" }
  const last = address.lastIndexOf("/")
  return { dir: address.slice(0, last), file: `${address.slice(last)}${hasHidden ? "?•••" : ""}` }
}

/** A host as two hosts are compared: canonicalised through URL so IPv6 forms (such as IPv4-mapped `[::ffff:8.8.8.8]` and
 * `[::ffff:808:808]`) match, with no brackets, no trailing dot, lower case. */
function hostKey(host: string): string {
  const bare = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()
  const authority = bare.includes(":") ? `[${bare}]` : bare
  if (URL.canParse(`https://${authority}/`)) return new URL(`https://${authority}/`).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()
  return bare
}

/** The hosts VPN subscriptions are fetched from, whose providers write a token in the path. */
export const subscriptionHosts = (sources: readonly Pick<SourceView, "origin">[]): ReadonlySet<string> =>
  new Set(sources.flatMap((s) => (s.origin.kind === "remote" && s.origin.host !== "" ? [hostKey(s.origin.host)] : [])))

/** A URL's host, and the last segment of its path, decoded where it can be: none on a host a VPN subscription is fetched from, as it
 * may be the subscription's token. Null for no URL. */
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

/** What a list of a URL is named by before the owner names it: its file, or its host. */
export const urlName = (url: string, hosts: ReadonlySet<string>): string => {
  const parts = urlParts(url, hosts)
  return parts === null ? "" : parts.file || parts.host
}

/** The URL a source's editor shows in place of what it hides, never a value it sends. */
export const maskedUrl = ({ address }: Pick<RuleSourceView, "address">) => `https://${address}${address.includes("/") ? "?•••" : "/•••"}`

/** The source revision a list's delete must name: a single source's list or a bundle's last takes the source with it. */
export function deleteTakes(list: RuleListView, sources: readonly RuleSourceView[], lists: readonly RuleListView[]): RuleSourceView | null {
  const source = sourceOf(list, sources)
  if (source === null) return null
  if (source.holds.kind === "single") return source
  if (source.holds.kind === "bundle" && lists.filter((l) => pickedOf(l, source)).length === 1) return source
  return null
}
