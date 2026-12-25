// api/servers and what the daemon recorded of them: a page at a time, a manual probe, the analytics, switches and replacements.
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import { isoAt, now } from "./clock.ts"
import { on, type Endpoint, type Exchange, type Handler } from "./exchange.ts"
import { bytewise, UTF8 } from "./go.ts"
import { inIdOrder } from "./members.ts"
import { badQuery, conflict, gone } from "./refusals.ts"
import type { AnalyticsBucket, AnalyticsReport, ProbeResult, ReplacedEvent, ServerPage, SourceBucket, SourceReport, SwitchEvent } from "./types.ts"

/** A server page's cursor, as opaque as Go's: the catalogue it read, then the last ID it gave. */
const cursorOf = (instance: number, last: string) => btoa(String.fromCharCode(...UTF8.encode(`${instance}:${last}`))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
/** A cursor's catalogue and ID, or null for one the fake never gave. */
function readCursor(cursor: string) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))
    const match = /^(\d+):(.+)$/s.exec(text)
    return match ? { instance: Number(match[1]), after: match[2] } : null
  } catch {
    return null
  }
}

/** As Go's: one page in ID order of the catalogue a cursor came from, or a refusal once another catalogue is held. */
const page: Handler = ({ s }, r) => {
  const query = r.url.searchParams
  const limit = query.get("limit")
  if (limit !== null && !(/^[+-]?\d+$/.test(limit) && Number(limit) >= 1)) return r.fail(badQuery("limit must be a positive number."))
  const cursor = query.get("cursor") ?? ""
  const read = cursor === "" ? { instance: s.catalogueInstance, after: "" } : readCursor(cursor)
  if (read === null) return r.fail(badQuery("cursor isn't one this daemon gave."))
  if (read.instance !== s.catalogueInstance) return r.fail(conflict("catalogueChanged", "The servers changed since that page. Read them again from the first page."))
  const size = limit === null ? LIMITS.maxServerPage : Math.min(Number(limit), LIMITS.maxServerPage)
  const source = query.get("source") ?? ""
  const country = query.get("country") ?? ""
  const rest = inIdOrder(s.catalogue.filter((l) => (source === "" || l.source === source) && (country === "" || l.country.code === country) && bytewise(l.id, read.after) > 0))
  const items = rest.slice(0, size)
  r.json<ServerPage>(200, { items, next: rest.length > size ? cursorOf(s.catalogueInstance, items[size - 1].id) : "" })
}

const probe: Handler = ({ s }, r, id) => {
  if (!s.catalogue.some((l) => l.id === id)) return r.fail(gone("notTestable", "The core can't run that server, or it left its source."))
  const value = id === "l-ams" ? 111 : 222
  const at = now()
  /* As Go's: the answer comes once the server's record holds the pass, so the servers read right after show it online. */
  s.lineages = s.lineages.map((l) => (l.id !== id ? l : {
    ...l, health: { ...l.health, verdict: "succeeded", current: true, checkedAt: at, pingAt: at, lastOnlineAt: at, pingP50Ms: l.health.pingP50Ms ?? value, pingP95Ms: l.health.pingP95Ms ?? value },
  }))
  r.json<ProbeResult>(200, { lineage: id, verdict: "succeeded", pingMs: value, newConnectionMs: value, at })
}

/** Every server's buckets as each source's: its forced switch-aways and served seconds per bucket, summed. */
function bySource(buckets: AnalyticsBucket[], bucketSeconds: number): SourceBucket[] {
  const size = bucketSeconds * 1000
  const sums = new Map<string, SourceBucket>()
  for (const { start: at, source, forcedSwitchAways, servedSeconds } of buckets) {
    const start = isoAt(Math.floor(Date.parse(at) / size) * size)
    const sum = sums.get(`${start}/${source}`) ?? { start, source, forcedSwitchAways: 0, servedSeconds: 0 }
    sum.forcedSwitchAways += forcedSwitchAways
    sum.servedSeconds += servedSeconds
    sums.set(`${start}/${source}`, sum)
  }
  return [...sums.values()].toSorted((a, b) => Date.parse(a.start) - Date.parse(b.start) || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0))
}
/** The range a read of the analytics asks for, once it is one that can be charted. */
const rangeOf = (r: Exchange) => {
  const query = r.url.searchParams
  const from = Date.parse(query.get("from") ?? "")
  const to = Date.parse(query.get("to") ?? "")
  const seconds = Number(/^(\d+)s$/.exec(query.get("bucket") ?? "")?.[1] ?? 0)
  return from < to && seconds !== 0 && seconds % 300 === 0 ? { from, to, seconds } : null
}
const NOT_CHARTED = badQuery("That range can't be charted.")
const analytics: Handler = ({ s }, r) => {
  if (s.analyticsFails) return r.badGateway()
  const range = rangeOf(r)
  if (!range) return r.fail(NOT_CHARTED)
  const query = r.url.searchParams
  r.json<AnalyticsReport>(200, { buckets: s.analytics?.(range.from, range.to, range.seconds, query.getAll("lineage"), query.getAll("source")) ?? [], coveredUntil: now(), gapCount: 0 })
}
const sourceAnalytics: Handler = ({ s }, r) => {
  if (s.analyticsFails) return r.badGateway()
  const range = rangeOf(r)
  if (!range) return r.fail(NOT_CHARTED)
  r.json<SourceReport>(200, { buckets: bySource(s.analytics?.(range.from, range.to, range.seconds, [], []) ?? [], range.seconds) })
}

export const SERVERS: Endpoint[] = [
  on("GET", "api/servers", page), on("POST", "api/servers/:id/probe", probe),
  on("GET", "api/analytics", analytics), on("GET", "api/analytics/sources", sourceAnalytics),
  on("GET", "api/switches", ({ s }, r) => r.json<SwitchEvent[]>(200, s.switches)), on("GET", "api/replaced", ({ s }, r) => r.json<ReplacedEvent[]>(200, s.replaced)),
]
