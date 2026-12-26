// api/sources: a source written, its new URL read and reviewed, refreshed and deleted.
import { missingOf, newSource, refreshed, relisted, removeSource, resolveGroups, sourceView } from "./catalogue.ts"
import { now } from "./clock.ts"
import type { Decoded } from "./decode.ts"
import { deleteRefused, on, precondition, preconditionMissing, type Endpoint, type Handler } from "./exchange.ts"
import { source } from "./fixtures.ts"
import { canonicalUrl } from "./go.ts"
import { ordered } from "./members.ts"
import { parsePasted, pasteOver } from "./pasted.ts"
import { conflict, fetchRefusal, gone, idRefusal, invalid, SOURCE_GONE, UNFORMED } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import type { Failure, Pasted, Refusal, RefreshEvent, RemoteOrigin, ServerView, SourceView, State } from "./types.ts"
import { namesOf, usesLeftEmpty } from "./usage.ts"

const SOURCE = { name: "string", confirmReplacement: "*string", origin: { kind: "string", url: "*string", userAgent: "string", splitRealitySni: "bool", refreshEverySeconds: "float", paused: "bool", text: "*string" } } as const
type SourceSent = Decoded<typeof SOURCE>

/** Go's reviewLife and maxReviews. */
const REVIEW_MS = 10 * 60_000
const MAX_REVIEWS = 8
const REVIEW_EXPIRED = conflict("reviewExpired", "That review no longer applies. Save again to check the URL.")
const DEFAULT_AGENT = "Happ/3.0.0"
/** As Go's checkUserAgent. */
const agentRefusal = (agent: string) => (agent.length > 200 || [...agent].some((c) => c < " " || c === "\x7f") ? invalid("badUserAgent", "A User-Agent is one line of at most 200 characters.") : null)

/** As Go's checkRefused: why a source's new URL can't be read. */
const urlReadRefusal = (failure: Failure): Refusal => {
  switch (failure) {
    case "no_usable_entries": return invalid("noUsableServers", "That URL lists no server this gateway can use.", { failure })
    case "too_large": return invalid("tooLarge", "That subscription is too large.", { failure })
    case "too_many_entries": return invalid("subscriptionLimit", "That subscription lists too many servers.", { failure })
    case "unknown_format": case "malformed": return invalid("unreadableText", "That URL isn't a subscription this gateway can read.", { failure })
    default: return fetchRefusal(failure)
  }
}

/** As Go's parsePutSource: pasted text's servers, or what refuses a source's origin as sent, before anything stored is read. */
const readOrigin = ({ kind, url, userAgent, refreshEverySeconds, text }: SourceSent["origin"]): { read?: Pasted; refusal?: Refusal | null } => {
  if (kind === "manual") return text === null ? {} : parsePasted(text)
  if (kind !== "remote") return { refusal: invalid("malformed", "A source is either a URL or pasted text.") }
  if (refreshEverySeconds < 0) return { refusal: invalid("badRefresh", "Refresh interval can't be negative.") }
  return { refusal: agentRefusal(userAgent) ?? (url !== null && canonicalUrl(url) === null ? invalid("notHttps", "The source URL must be an https address with no user info.") : null) }
}

/** As Go's decideSource: a stored source's new URL, read before the write that brings it. The refusal, what the URL lists as
 * `servers`, or neither for a write that reads none. A read that would leave a use with no server is held under its
 * confirmation, which resends that very write, once. */
const readNewUrl = ({ s, clockNow }: Sim, existing: SourceView | undefined, { name, origin, confirmReplacement: confirm }: SourceSent): { refusal?: Refusal; servers?: ServerView[] } => {
  const url = origin.url?.trim()
  if (existing?.origin.kind !== "remote" || origin.kind !== "remote" || url === undefined || url === s.secrets.get(existing.id)?.url) return confirm ? { refusal: REVIEW_EXPIRED } : {}
  const change = JSON.stringify([existing.id, existing.revision, name, origin])
  const held = confirm ? s.sourceReviews.get(confirm) : undefined
  if (confirm) s.sourceReviews.delete(confirm)
  if (confirm && !(held?.change === change && clockNow() <= held.expires)) return { refusal: REVIEW_EXPIRED }
  const { failure, ended, servers } = held ? { servers: held.servers } : s.sourceReads.get(url) ?? {}
  if (failure) return { refusal: urlReadRefusal(failure) }
  if (ended) return { refusal: invalid("subscriptionEnded", "The provider says this subscription has ended.") }
  if (!servers) return {}
  const usedBy = usesLeftEmpty(s, relisted(s, existing.id, servers))
  const known = new Set(held?.usedBy.map((use) => JSON.stringify(use)))
  if (usedBy.every((use) => known.has(JSON.stringify(use)))) return { servers }
  const confirmation = `review-${++s.cursor}`
  s.sourceReviews.set(confirmation, { change, servers, usedBy, expires: held?.expires ?? clockNow() + REVIEW_MS })
  const [oldest] = s.sourceReviews.keys()
  if (s.sourceReviews.size > MAX_REVIEWS) s.sourceReviews.delete(oldest)
  return { refusal: conflict("replacementImpact", `The new URL lists no server for ${namesOf(s, usedBy)}. Confirm to change it anyway.`, { usedBy, confirmation }) }
}

/** A URL's origin before its first read, with nothing its provider said. */
const unread = (): RemoteOrigin => {
  const { origin } = source(0)
  return { ...origin, provider: { ...origin.provider, title: "" }, fetch: { checkedAt: null, updatedAt: null, failures: 0, failureCode: null } }
}
/** As Go's replaceDocument: what a source becomes once its new URL listed `servers`, with nothing the old one's provider said. */
const replaceServers = (s: State, id: string, servers: ServerView[]) => {
  const listed = servers.filter((l) => s.catalogue.some((x) => x.id === l.id)).length
  const had = missingOf(s, id)
  s.catalogue = relisted(s, id, servers)
  const missing = missingOf(s, id)
  refreshed(s, id, { added: servers.length - listed, changed: listed, missing: missing - had })
  return {
    document: { stored: servers.length, missing, diagnostics: [], feed: { configs: servers.map((l, i) => ({ key: l.seen[0].configKey, place: i + 1, name: l.seen[0].config, servers: 1, skipped: [] })) } } satisfies Partial<SourceView>,
    origin: { seenAnnouncement: "", provider: unread().provider, fetch: { checkedAt: now(), updatedAt: now(), failures: 0, failureCode: null } } satisfies Partial<RemoteOrigin>,
  }
}

const putSource: Handler = (sim, r, id) => {
  const { s } = sim
  const existing = s.sources.get(id)
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  const input = r.read(SOURCE)
  if (!input) return r.fail(UNFORMED)
  const { origin } = input
  const { read, refusal: badOrigin } = readOrigin(origin)
  if (badOrigin) return r.fail(badOrigin)
  const manual = origin.kind === "manual"
  const name = input.name.trim()
  const stale = precondition(r, existing, "sourceGone")
  /* The new URL of a source as the page has it is read before the write, which a stale one never gets to. */
  const { refusal: badUrl, servers } = existing && stale ? {} : readNewUrl(sim, existing, input)
  const refusal = badUrl ?? (existing ? null : idRefusal(id, "source")) ?? (manual && name === "" ? invalid("nameMissing", "A source without a URL needs a name.") : null) ?? stale
    ?? (existing && existing.origin.kind !== origin.kind ? invalid("originFixed", "A source can't change between a URL and pasted text.") : null)
    ?? (!existing && !manual && origin.url === null ? invalid("urlMissing", "A new source needs a URL.") : null)
    ?? (!existing && manual && origin.text === null ? invalid("textMissing", "A new source needs text.") : null)
  if (refusal) return r.fail(refusal)
  const base = existing ?? newSource(s, id, manual ? { kind: "manual" } : unread())
  if (read) return r.json<SourceView>(200, pasteOver(sim, { ...base, name, nameSet: true }, read))
  let next: SourceView = { ...base, revision: base.revision + 1, name, nameSet: name !== "" }
  if (base.origin.kind === "remote") {
    const url = origin.url?.trim() ?? s.secrets.get(id)?.url ?? null
    const host = origin.url === null ? base.origin.host : canonicalUrl(origin.url)?.authority.replace(/:\d+$/, "") ?? ""
    s.secrets.set(id, { url })
    const replaced = servers && replaceServers(s, id, servers)
    const sent: RemoteOrigin = { ...base.origin, host, userAgent: origin.userAgent || DEFAULT_AGENT, splitRealitySni: origin.splitRealitySni, refreshEverySeconds: origin.refreshEverySeconds, paused: origin.paused, ...replaced?.origin }
    next = { ...next, ...replaced?.document, origin: sent, name: name || sent.provider.title || (url === null ? host : new URL(url).hostname) }
  }
  next = ordered(next, s.catalogue)
  s.sources.set(id, next)
  if (servers) resolveGroups(s)
  sim.emit("source", { source: id })
  r.json<SourceView>(200, sourceView(s, next))
}
const deleteSource: Handler = (sim, r, id) => {
  const refused = deleteRefused(r, sim.s.sources.get(id)) ?? removeSource(sim, id)
  if (refused) return r.fail(refused)
  r.done()
}

const refreshes: Handler = ({ s }, r, id) => {
  if (!s.sources.has(id)) return r.fail(SOURCE_GONE)
  r.json<RefreshEvent[]>(200, s.refreshes.get(id) ?? [])
}
const sourceUrl: Handler = ({ s }, r, id) => {
  const url = s.secrets.get(id)?.url
  if (!url) return r.fail(gone("notRemote", "That source has no URL."))
  r.json<{ url: string }>(200, { url })
}
const refreshSource: Handler = (sim, r, id) => {
  const { s } = sim
  const input = r.body ? r.read({ userAgent: "*string" }) : { userAgent: null }
  if (!input) return r.fail(UNFORMED)
  const badAgent = agentRefusal(input.userAgent ?? "")
  if (badAgent) return r.fail(badAgent)
  const target = s.sources.get(id)
  if (!target) return r.fail(SOURCE_GONE)
  if (target.origin.kind !== "remote") return r.fail(invalid("notRemote", "Only a source with a URL refreshes."))
  /* As Go's: another agent is stored with the refresh, with no precondition, and moves the source's revision. */
  const userAgent = input.userAgent === null ? target.origin.userAgent : input.userAgent || DEFAULT_AGENT
  if (userAgent !== target.origin.userAgent) s.sources.set(id, { ...target, revision: target.revision + 1, origin: { ...target.origin, userAgent } })
  sim.emit("source", { source: id })
  r.done(202)
}
const seeAnnouncement: Handler = (sim, r, id) => {
  const { s } = sim
  const seen = r.read({ seen: "*string" })?.seen?.trim()
  if (seen === undefined) return r.fail(UNFORMED)
  if ([...seen].length > 4096) return r.fail(invalid("malformed", "Announcement text is too long."))
  const target = s.sources.get(id)
  if (!target) return r.fail(SOURCE_GONE)
  if (target.origin.kind !== "remote") return r.fail(invalid("notRemote", "Only a source with a URL has provider announcements."))
  const next: SourceView = { ...target, origin: { ...target.origin, seenAnnouncement: seen } }
  s.sources.set(id, next)
  sim.emit("source", { source: id })
  r.json<SourceView>(200, sourceView(s, next))
}

export const SOURCES: Endpoint[] = [
  on("PUT", "api/sources/:id", putSource), on("DELETE", "api/sources/:id", deleteSource),
  on("GET", "api/sources/:id/refreshes", refreshes), on("GET", "api/sources/:id/url", sourceUrl),
  on("POST", "api/sources/:id/refresh", refreshSource), on("PUT", "api/sources/:id/announcement/seen", seeAnnouncement),
]
