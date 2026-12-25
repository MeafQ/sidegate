// Lists: pasted text and feeds, their view, what a feed's URL holds, and api/lists.
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import { now } from "./clock.ts"
import { isDeeplink, readEntries } from "./entries.ts"
import { deleteRefused, on, preconditionMissing, type Endpoint, type Exchange, type Handler } from "./exchange.ts"
import { bytewise, canonicalUrl, nameKey } from "./go.ts"
import { feedList, GEOIP, GEOSITE, loadedSlice, slice } from "./library.ts"
import { inIdOrder } from "./members.ts"
import { conflict, DEEPLINK, fetchRefusal, gone, invalid, nameRefusal, NAME_TAKEN, refuse, stale, UNFORMED, unformed } from "./refusals.ts"
import { refKey, refsInUse } from "./routes.ts"
import type { Sim } from "./sim.ts"
import type {
  Bundle, CatalogView, Entries, Failure, FeedList, Holds, ListInspection, ListText, ListUrl, ManualList, MatchSourceView, OrRefusal, Profile, Refusal, SimResponse, Skipped,
  SliceView, State, StoredHolds, StoredList, StoredSlice,
} from "./types.ts"
import { listUsedBy, usedRefusal } from "./usage.ts"

const LIST_GONE = gone("listGone", "That list is gone.")

/** The view's word of what a feed holds. */
const holdsOut = (l: FeedList): Holds => (l.holds.kind === "geodat" ? { ...l.holds, tags: l.catalog.length } : l.holds)
const sliceOut = (name: string, sl: StoredSlice): SliceView => ({ slice: name, domains: sl.domainCount, ips: sl.ipCount, skipped: sl.skipped, updatedAt: sl.updatedAt, failure: sl.failure })
/** The hosts VPN subscriptions are fetched from, whose providers write a token in the path. */
const subscriptionHosts = (s: State) => new Set([...s.sources.values()].flatMap(({ origin }) => (origin.kind === "remote" && origin.host ? [origin.host.replace(/^\[|\]$/g, "").toLowerCase()] : [])))
/** A list as Go's view has it: a feed's URL as much as it may show. A write's answer, its key's receipt, shows the host alone. */
export const listOut = (s: State, l: StoredList, receipt = false): MatchSourceView => {
  const head = { id: l.id, revision: l.revision, name: l.name }
  const slices = Object.entries(l.slices).toSorted(([a], [b]) => bytewise(a, b)).map(([name, sl]) => sliceOut(name, sl))
  const usedBy = listUsedBy(s, l.id)
  if (l.kind === "manual") return { kind: l.kind, ...head, slices, usedBy }
  const at = canonicalUrl(l.url)
  const [address, hasHidden]: [string, boolean] = at === null ? ["", true] : receipt ? [at.authority, at.address !== at.authority || at.hasQuery]
    : subscriptionHosts(s).has(at.host) ? [at.authority, true] : [at.address, at.hasQuery]
  return { kind: l.kind, ...head, address, hasHidden, holds: holdsOut(l), refreshEverySeconds: l.refreshEverySeconds, paused: l.paused, dueAt: l.dueAt, fetch: l.fetch, slices, usedBy }
}

/** What a URL holds: a profile, a bundle, or one list. */
type Found = { shape: "profile"; profile: Profile } | { shape: "geodat"; bundle: Bundle } | { shape: "single"; entries: Entries & { skipped: Skipped } }
/** The bundle at a URL: one a test seeds for it, or a geosite.dat or geoip.dat by its file. Any other holds one list. */
const bundleAt = (s: State, url: string) => {
  const seeded = s.listBundles.get(url)
  if (seeded) return seeded
  const file = URL.canParse(url) ? new URL(url).pathname.toLowerCase() : ""
  return file.endsWith("/geosite.dat") ? GEOSITE : file.endsWith("/geoip.dat") ? GEOIP : null
}
/** Reads a feed's URL, which a write that needs it does first: what it holds, the failure a test seeds, or null once a reset dropped
 * the request. */
const fetchFeed = async ({ s, waited }: Sim, res: SimResponse, url: string): Promise<Found | { shape: "failed"; failure: Failure } | null> => {
  if (s.listFetchMs && !(await waited(res, s.listFetchMs))) return null
  if (s.listFetchAnswer) return { shape: "failed", failure: s.listFetchAnswer }
  const profile = s.listProfiles.get(url)
  if (profile) return { shape: "profile", profile }
  const bundle = bundleAt(s, url)
  return bundle ? { shape: "geodat", bundle } : { shape: "single", entries: s.listFetchEntries }
}
/** The order a profile that names none matches in. */
const orderOf = ({ order = ["block", "proxy", "direct"] }: Profile) => order
const holdsOfRead = (read: Found): StoredHolds => {
  switch (read.shape) {
    case "single": return { kind: "single" }
    case "geodat": return { kind: "geodat", format: read.bundle.format }
    case "profile": return { kind: "profile", profileName: read.profile.name, order: orderOf(read.profile), defaultExit: read.profile.defaultExit }
  }
}

const urlRefusal = (raw: string): Refusal | null => (raw.trim() === "" ? invalid("urlMissing", "A feed needs a URL.")
  : isDeeplink(raw) ? DEEPLINK
  : canonicalUrl(raw) === null ? invalid("notHttps", "The feed's URL must be an https address.") : null)
const keyOf = (url: string) => canonicalUrl(url)?.key
/** The feed that reads `url`, however it is written. */
const feedAt = (s: State, url: string) => inIdOrder(s.lists.values()).find((l): l is FeedList => l.kind === "feed" && keyOf(l.url) === keyOf(url))
const nameTaken = (s: State, id: string, name: string) => [...s.lists.values()].some((l) => l.id !== id && nameKey(l.name) === nameKey(name))

type Taken = Pick<FeedList, "slices" | "catalog" | "profile">
/** A feed's slices after a read of a new URL: each stored slice takes it, and one a rule stands for that the URL lacks refuses it. */
const reread = (s: State, l: Pick<StoredList, "id" | "slices">, read: Found): OrRefusal<Taken> => {
  const at = now()
  if (read.shape === "single") return { slices: { "": slice({ ...read.entries, updatedAt: at }) }, catalog: [], profile: null }
  const used = refsInUse(s)
  const inUse = (name: string) => used.has(refKey({ source: l.id, slice: name }))
  const slices: Record<string, StoredSlice> = {}
  if (read.shape === "geodat") {
    for (const name of Object.keys(l.slices)) {
      const tag = read.bundle.tags.find((t) => t.name === name)
      if (tag) slices[name] = loadedSlice(tag, at)
      else if (inUse(name)) return { refusal: fetchRefusal("missing_tag", [name]) }
    }
    return { slices, catalog: read.bundle.tags, profile: null }
  }
  for (const b of read.profile.buckets) slices[b.cell] = loadedSlice(b, at)
  const lacking = Object.keys(l.slices).find((name) => !slices[name] && inUse(name))
  if (lacking !== undefined) return { refusal: invalid("bucketRemoved", `The new URL's profile has no ${lacking}, which a route matches.`) }
  return { slices, catalog: [], profile: read.profile }
}

const LIST = { kind: "string", name: "string", text: "*string", url: "*string", refreshEverySeconds: "*float", paused: "*bool" } as const
const TWO_KINDS = "A list can't change between pasted text and a feed."

/** Stores a list a write leaves, and answers with it. */
const store = (sim: Sim, r: Exchange, next: StoredList) => {
  sim.s.lists.set(next.id, next)
  sim.emit("list")
  r.json<MatchSourceView>(200, listOut(sim.s, next, true))
}

/** As Go's putList, under `given` or, left out, the ID a new list takes. */
const putList: Handler = async (sim, r, given?: string) => {
  const { s } = sim
  const { headers } = r.req
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  if ((given === undefined) !== r.creates) return r.fail(refuse(428, "validation", "preconditionMissing", r.creates ? "Send If-Match to change a list." : "Send If-None-Match: * to create."))
  const input = r.read(LIST)
  if (!input) return r.fail(UNFORMED)
  const misnamed = nameRefusal(input.name)
  if (misnamed) return r.fail(misnamed)
  const id = given ?? `list${++s.cursor}`
  const name = input.name.trim()
  const existing = s.lists.get(id)
  /** As Go's PutList.perform: what refuses the write once what it needs is read. */
  const refused = () => (r.creates ? null : !existing ? LIST_GONE : headers["if-match"] !== `"${existing.revision}"` ? stale(existing.revision) : null)
    ?? (existing && (existing.kind === "manual") !== (input.kind === "manual") ? invalid("originFixed", TWO_KINDS) : null)
    ?? ((!existing || nameKey(existing.name) !== nameKey(name)) && nameTaken(s, id, name) ? NAME_TAKEN : null)
  const revision = (existing?.revision ?? s.deletedAt.get(`list/${id}`) ?? 0) + 1

  if (input.kind === "manual") {
    if (input.url !== null || input.refreshEverySeconds !== null || input.paused !== null) return r.fail(invalid("malformed", "Pasted text has no URL or schedule."))
    const entries = input.text === null ? null : readEntries(input.text)
    if (entries?.refusal) return r.fail(entries.refusal)
    const refusal = refused()
    if (refusal) return r.fail(refusal)
    if (input.text !== null && entries) {
      const next: ManualList = { kind: "manual", id, revision, name, text: input.text, slices: { "": slice({ domains: entries.domains, ips: entries.ips, skipped: entries.skipped, updatedAt: now() }) } }
      return store(sim, r, next)
    }
    return existing ? store(sim, r, { ...existing, revision, name }) : r.fail(invalid("textMissing", "A new list needs text."))
  }
  if (input.kind !== "feed") return r.fail(invalid("malformed", "A list is pasted text or a feed."))

  if (input.text !== null) return r.fail(invalid("malformed", "A feed has no pasted text."))
  const every = input.refreshEverySeconds
  if (every !== null && every !== 0 && (every < LIMITS.minRefreshSeconds || every > LIMITS.maxRefreshSeconds)) return r.fail(invalid("badRefresh", "A feed refreshes every 15 minutes to 7 days."))
  const { url } = input
  if (url === null && r.creates) return r.fail(invalid("urlMissing", "A feed needs a URL."))
  /** What the write's own new URL holds; a list that keeps its URL is read by none. */
  let found: { url: string; read: Found } | null = null
  if (url !== null) {
    const unfit = urlRefusal(url)
    if (unfit) return r.fail(unfit)
    const rotates = existing?.kind === "feed" && headers["if-match"] === `"${existing.revision}"` && keyOf(existing.url) !== keyOf(url)
    if (r.creates || rotates) {
      const other = feedAt(s, url)
      if (other && other.id !== id) return r.fail(conflict("duplicateUrl", `${other.name} already reads that URL.`, { existingSourceId: other.id, existingName: other.name }))
      if (r.creates && nameTaken(s, id, name)) return r.fail(NAME_TAKEN)
      const read = await fetchFeed(sim, r.res, url)
      if (!read || sim.s !== s) return
      if (read.shape === "failed") return r.fail(fetchRefusal(read.failure))
      found = { url, read }
    }
  }
  const refusal = refused()
  if (refusal) return r.fail(refusal)
  const stored = existing?.kind === "feed" ? existing : undefined
  const base = stored ?? feedList(id, name, { dueAt: now() })
  let next: FeedList = { ...base, revision, name, refreshEverySeconds: every === null ? base.refreshEverySeconds : every || 21_600, paused: input.paused ?? base.paused }
  if (found) {
    const { read } = found
    const holds = holdsOfRead(read)
    if (stored && (holds.kind !== stored.holds.kind || (holds.kind === "geodat" && stored.holds.kind === "geodat" && holds.format !== stored.holds.format))) return r.fail(fetchRefusal("format_changed"))
    if (!stored && read.shape === "profile") {
      const lacking = read.profile.buckets.flatMap((b) => b.missing)
      if (lacking.length > 0) return r.fail(fetchRefusal("missing_tag", lacking))
      if (read.profile.buckets.length === 0) return r.fail(invalid("noUsableEntries", "The routing profile holds no bucket with entries."))
    }
    const taken = reread(s, stored ?? { id, slices: {} }, read)
    if (taken.refusal) return r.fail(taken.refusal)
    next = { ...next, url: found.url.trim(), holds, fetch: readNow(), slices: taken.slices, catalog: taken.catalog, profile: taken.profile }
  }
  store(sim, r, next)
}
/** A feed's fetch as a read that worked just now leaves it. */
export const readNow = (at = now()): FeedList["fetch"] => ({ outcome: "ok", checkedAt: at, workedAt: at, updatedAt: at, failures: 0, failureCode: null, retryAfter: null, missingTags: [] })

const deleteList: Handler = (sim, r, id) => {
  const { s } = sim
  const existing = s.lists.get(id)
  const refused = deleteRefused(r, existing)
  if (refused) return r.fail(refused)
  if (!existing) return r.fail(LIST_GONE)
  const used = listUsedBy(s, id)
  if (used.length > 0) return r.fail(usedRefusal(s, "list", used, "Remove it from their rules"))
  forgetList(s, existing)
  sim.emit("list")
  r.done()
}
export const forgetList = (s: State, existing: StoredList) => {
  s.deletedAt.set(`list/${existing.id}`, existing.revision)
  s.lists.delete(existing.id)
}

const listText: Handler = ({ s }, r, id) => {
  const l = s.lists.get(id)
  if (l?.kind !== "manual") return r.fail(gone("listGone", "That list has no pasted text."))
  r.json<ListText>(200, { revision: l.revision, text: l.text })
}
const listUrl: Handler = ({ s }, r, id) => {
  const l = s.lists.get(id)
  if (l?.kind !== "feed") return r.fail(gone("listGone", "That list has no URL."))
  r.json<ListUrl>(200, { revision: l.revision, url: l.url })
}
const catalog: Handler = ({ s }, r, id) => {
  const l = s.lists.get(id)
  if (l?.kind !== "feed" || l.holds.kind !== "geodat") return r.fail(gone("listGone", "That list is no bundle."))
  const loaded = new Map(Object.entries(l.slices))
  const listed = new Set(l.catalog.map((t) => t.name))
  const tags = [
    ...l.catalog.map(({ name, domains, ips, skipped }) => ({ name, domains, ips, skipped, loaded: Boolean(loaded.get(name)?.updatedAt), failure: loaded.get(name)?.failure ?? null })),
    ...[...loaded].filter(([name]) => !listed.has(name)).map(([name, sl]) => ({ name, domains: sl.domainCount, ips: sl.ipCount, skipped: sl.skipped, loaded: Boolean(sl.updatedAt), failure: sl.failure })),
  ].toSorted((a, b) => bytewise(a.name, b.name))
  r.json<CatalogView>(200, { revision: l.revision, tags })
}
const refreshList: Handler = (sim, r, id) => {
  const l = sim.s.lists.get(id)
  if (r.body) return r.fail(unformed("A refresh has no body."))
  if (l?.kind !== "feed") return r.fail(LIST_GONE)
  /* As Go's: the read runs after the 202, and its outcome lands as the feed's next check. */
  sim.later(250, () => {
    const current = sim.s.lists.get(id)
    if (current?.kind !== "feed") return
    const at = now()
    // A successful re-read of the same feed resets its displayed age. Only new contents move updatedAt.
    const { fetch } = current
    const worked: Partial<FeedList["fetch"]> = fetch.outcome === "failed" ? {} : { workedAt: at, outcome: fetch.updatedAt === null ? "ok" : "unchanged", updatedAt: fetch.updatedAt ?? at }
    sim.s.lists.set(id, { ...current, fetch: { ...fetch, checkedAt: at, ...worked } })
    sim.emit("list")
  })
  sim.emit("list")
  r.done(202)
}

const inspect: Handler = async (sim, r) => {
  const { s } = sim
  const input = r.read({ url: "*string", sourceId: "*string" })
  if (!input) return r.fail(UNFORMED)
  let { url } = input
  let of: { existingSourceId?: string } = {}
  if ((url === null) === (input.sourceId === null)) return r.fail(invalid("malformed", "Inspect a URL or a feed."))
  if (url !== null) {
    const unfit = urlRefusal(url)
    if (unfit) return r.fail(unfit)
    const existing = feedAt(s, url)
    if (existing) return r.json<ListInspection>(200, { kind: "existing", existingSourceId: existing.id, name: existing.name, holds: holdsOut(existing) })
  } else {
    const stored = s.lists.get(input.sourceId ?? "")
    if (stored?.kind !== "feed") return r.fail(gone("listGone", "That feed is gone."))
    url = stored.url
    of = { existingSourceId: stored.id }
  }
  const read = await fetchFeed(sim, r.res, url)
  if (!read) return
  const head = { kind: "inspection" as const, ...of }
  switch (read.shape) {
    case "failed": return r.fail(fetchRefusal(read.failure))
    case "single": return r.json<ListInspection>(200, { ...head, format: "single", entries: { domains: read.entries.domains.length, ips: read.entries.ips.length, skipped: read.entries.skipped } })
    case "geodat": return r.json<ListInspection>(200, { ...head, format: read.bundle.format, tags: read.bundle.tags.map(({ entries: _entries, ...t }) => t) })
    case "profile": return r.json<ListInspection>(200, { ...head, format: "profile", profile: { ...read.profile, order: orderOf(read.profile), buckets: read.profile.buckets.map(({ entries: _entries, ...b }) => b) } })
  }
}

export const LISTS: Endpoint[] = [
  on("PUT", "api/lists", putList), on("PUT", "api/lists/:id", putList), on("DELETE", "api/lists/:id", deleteList),
  on("GET", "api/lists/:id/text", listText), on("GET", "api/lists/:id/url", listUrl), on("GET", "api/lists/:id/catalog", catalog),
  on("POST", "api/lists/:id/refresh", refreshList), on("POST", "api/lists/inspect", inspect),
]
