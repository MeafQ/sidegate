// The servers and sources the fake starts with, and those the checks draw every state of.
import ACME_FEED from "../../internal/catalogue/testdata/acme-shape.json" with { type: "json" }
import { hoursAgo, isoAt, now, wallNow } from "./clock.ts"
import { configKeys, nameServers, plain } from "./names.ts"
import type { AnalyticsBucket, FeedConfig, RefreshEvent, RemoteOrigin, RemoteSource, Seen, ServerView, Skip, SourceView } from "./types.ts"

export const server = (id: string, label: string, cc: string | null, ping: number | null, rest: Partial<ServerView> = {}): ServerView => ({
  id, source: "aurora", label, name: { remarks: label, tag: null }, home: id, number: null, country: { code: cc, source: "rule" }, presence: "present", supported: true, udp: "passed",
  seen: [{ config: label, configKey: id, tag: "", position: 1 }],
  protocol: "vless", transport: "tcp", missingSince: null,
  health: {
    verdict: "succeeded", checkedAt: hoursAgo(0.1), current: true, factor: 1.04, incidents7d: 0, seenDays: 5.2, seenWorking7dMs: 7 * 86_400_000, lastFailureAt: null, firstSeenAt: hoursAgo(24 * 30),
    ...(ping === null
      ? { pingAt: null, pingP50Ms: null, pingP95Ms: null, newConnectionP50Ms: null, newConnectionP95Ms: null, score: null, lastOnlineAt: null }
      : { pingAt: hoursAgo(0.1), pingP50Ms: ping, pingP95Ms: Math.round(ping * 1.4), newConnectionP50Ms: ping * 3, newConnectionP95Ms: ping * 5, score: Math.round(ping * 1.04), lastOnlineAt: hoursAgo(0.1) }),
  },
  ...rest,
})

/** The default catalogue: by score Frankfurt, Amsterdam, Paris, so a group's order is neither config nor name order. */
export const auroraServers = () => [server("l-ams", "Amsterdam", "NL", 15), server("l-fra", "Frankfurt", "DE", 9), server("l-par", "Paris", "FR", 19)]

/** Aurora over the default catalogue of three: by score Frankfurt, Amsterdam, Paris. */
export const source = (revision: number): RemoteSource => ({
  id: "aurora", revision, name: "Aurora", nameSet: true, firstChoice: "l-fra", order: ["l-fra", "l-ams", "l-par"], moves7d: 0,
  origin: {
    kind: "remote", host: "", userAgent: "Happ/3.0.0", splitRealitySni: false, refreshEverySeconds: 21600, paused: false, seenAnnouncement: "",
    provider: {
      title: "Aurora", announcement: "", supportUrl: "", profileUrl: "", suggestedRefreshSeconds: null,
      quota: { upload: null, download: null, limit: null, expires: null, refills: null, observedAt: null },
    },
    fetch: { checkedAt: hoursAgo(1), updatedAt: hoursAgo(1), failures: 0, failureCode: null }, dueAt: hoursAgo(-2),
  },
  feed: null, stored: 3, missing: 0, resolved: ["l-ams", "l-fra", "l-par"], usedBy: [], removes: [], diagnostics: [], addedAt: hoursAgo(24 * 30),
})

/** A refresh that found nothing new, unless `rest` says otherwise. */
export const refresh = (at: string, rest: Partial<RefreshEvent> = {}): RefreshEvent => ({ at, outcome: "unchanged", failureCode: null, wanExcluded: false, added: 0, changed: 0, missing: 0, ...rest })

interface Outbound { tag: string; protocol: string; settings?: { vnext?: { address: string }[] } }
const CONFIGS: { remarks: string; outbounds: Outbound[] }[] = ACME_FEED
/** Pings that rank the six servers named after a config in neither feed nor name order. */
const ACME_PING: Record<string, number> = { DE: 40, NL: 25, SE: 55, BG: 30, US: 120, RO: 35 }

/** The reference feed as Go sends it: one server per address, holding a place in every config it sits in, and each config keyed
 * as Go keys a new one. `proxy` is each config's place 1 and `EDGE-STANDBY` its place 2, and each config is home to the two it calls
 * by those roles, as Go names them. Labels and config names come without flags, as Go's PlainLabel sends them. */
export function acme(revision = 1): { servers: ServerView[]; source: SourceView } {
  const proxies = (c: { outbounds: Outbound[] }) => c.outbounds.flatMap((o) => (o.settings?.vnext ? [{ tag: o.tag, lineage: `lw-${o.settings.vnext[0].address.split(".")[0]}` }] : []))
  const keys = configKeys(CONFIGS.map((c) => proxies(c).map((o) => o.lineage)))
  const places = new Map<string, { seen: Seen; remarks: string }[]>()
  CONFIGS.forEach((c, i) => proxies(c).forEach((o, at) => {
    const seen = { config: plain(c.remarks), configKey: keys[i]!, tag: o.tag, position: at + 1 }
    places.set(o.lineage, [...(places.get(o.lineage) ?? []), { seen, remarks: c.remarks }])
  }))
  const named = nameServers([...places.values()].map((sightings) => sightings.map((x) => ({ config: x.seen.configKey, remarks: x.remarks, tag: x.seen.tag }))))
  const servers = [...places].map(([lineage, sightings], i) => {
    const { name, home, country } = named[i]
    const label = [name?.remarks, name?.tag].filter(Boolean).join(" · ") || "Server"
    const ping = ACME_PING[country.code ?? ""] + (name?.tag === "proxy" ? 0 : 5)
    return server(lineage, label, country.code, ping, { source: "acme", transport: "xhttp", seen: sightings.map((x) => x.seen), name, home, country })
  })
  const feed = {
    configs: CONFIGS.map((c, i): FeedConfig => ({
      key: keys[i], place: i + 1, name: plain(c.remarks), servers: proxies(c).length,
      skipped: c.outbounds.flatMap((o, at): Skip[] => (o.settings?.vnext ? [] : [{ reason: "helper", index: at + 1, tag: o.tag, protocol: o.protocol }])),
    })),
  }
  return { servers, source: { ...source(revision), id: "acme", name: "Acme", firstChoice: null, order: [], resolved: servers.map((l) => l.id), feed, stored: servers.length } }
}

const GB = 1024 ** 3
const SIX_HOURS = 21600e3

/** Servers in each state the Stability column draws, as Aurora's, each with the state it stands for and the daemon's factor for
 * it, which sets the bars. */
export function failureStates(at = wallNow()) {
  const H = (hours: number) => hoursAgo(hours, at)
  const D = (days: number) => H(24 * days)
  const row = (id: string, label: string, cc: string, ping: number | null, state: string, health: Partial<ServerView["health"]>) => {
    const made = server(id, label, cc, ping)
    return { state, server: { ...made, health: { ...made.health, lastOnlineAt: hoursAgo(0.1), ...health } } }
  }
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

type RemoteRest = Partial<Omit<SourceView, "origin">> & { quota?: Partial<RemoteOrigin["provider"]["quota"]>; fetch?: Partial<RemoteOrigin["fetch"]>; announcement?: string; links?: boolean }
/** A server of a troubled source, its own config's unless `config` names the config it shares with its `tag`. */
type Placed = ServerView & { config?: number; tag?: string }
interface Troubled { source: SourceView; servers: Placed[]; week: [daysAgo: number, used: boolean, failovers: number][] }

/** A source in each state its heading draws, its servers, its week and its refreshes. `week` lists, for days ago from 1 to 6,
 * whether it was in use and its failovers: [daysAgo, used, failovers]. Today is left out, since its first six-hour step may not have
 * begun. */
export function troubledSources(at = wallNow()) {
  const H = (hours: number) => hoursAgo(hours, at)
  const midnight = (daysAgo: number) => { const d = new Date(at); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - daysAgo); return d.getTime() }
  /* A six-hour step that starts on the day, so the week counts it there. */
  const stepOn = (daysAgo: number) => Math.ceil(midnight(daysAgo) / SIX_HOURS) * SIX_HOURS
  const remote = (id: string, name: string, { quota = {}, fetch = {}, announcement = "", links = false, ...rest }: RemoteRest = {}): SourceView => {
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
  const refused = (index: number, tag: string, position: number, code: Extract<Skip, { reason: "refused" }>["code"], field: string): Skip => ({ reason: "refused", index, tag, position, code, field })
  const down = (s: ServerView): ServerView => ({ ...s, health: { ...s.health, verdict: "failed" } })
  const on = (id: string, list: Placed[]) => list.map(({ config, tag = "", ...s }, i): ServerView => {
    const home = `${id}-${config ?? i}`
    return { ...s, id: `${id}-${i}`, source: id, home, name: { remarks: s.label, tag: tag || null }, label: tag ? `${s.label} · ${tag}` : s.label, seen: [{ config: s.label, configKey: home, tag, position: tag === "backup" ? 2 : 1 }] }
  })
  const states: Troubled[] = [
    { source: remote("steady", "Steady", { links: true, announcement: "Maintenance on Sunday night, 02:00 to 04:00 UTC. Servers in Frankfurt may drop for a few minutes.",
      quota: { upload: 2 * GB, download: 18 * GB, limit: 100 * GB, expires: H(-24 * 40), refills: H(-24 * 10) },
      feed: { configs: [{ key: "steady-0", place: 1, name: "Amsterdam", servers: 1, skipped: [] }, { key: "steady-1", place: 2, name: "Frankfurt", servers: 2, skipped: [refused(3, "wg", 3, "unsupported_protocol", "wireguard")] },
        { key: null, place: 3, name: "Warsaw", servers: 0, skipped: [refused(1, "proxy", 1, "insecure_tls", "allowInsecure")] }] },
      diagnostics: [{ entry: 3, code: "unsupported_protocol", field: "wireguard" }, { entry: 4, code: "insecure_tls", field: "allowInsecure" }, { entry: 9, code: "malformed_entry", field: "" }], moves7d: 2 }),
      servers: [server("x", "Amsterdam", "NL", 15), { ...server("x", "Frankfurt", "DE", 9), config: 1, tag: "proxy" }, { ...server("x", "Frankfurt", "DE", 11), config: 1, tag: "backup" }], week: [[1, true, 1], [2, true, 1], [3, true, 0], [4, true, 0], [5, true, 0]] },
    { source: remote("soon", "Soon", { quota: { upload: 1 * GB, download: 94 * GB, limit: 100 * GB, expires: H(-24 * 3) }, fetch: { failures: 3, failureCode: "http_503", checkedAt: H(0.2) }, moves7d: 9 }),
      servers: [auroraServers()[0], down(auroraServers()[1]), down(auroraServers()[2])], week: [[1, true, 3], [2, true, 2], [3, true, 4], [4, true, 0], [5, true, 0], [6, true, 0]] },
    { source: remote("expired", "Northwind Networks Premium Unlimited (Europe, North America and Asia-Pacific), Family Plan with six devices, renewed every year", {
      quota: { download: 200 * GB, limit: 100 * GB, expires: H(48) }, moves7d: 25 }),
      servers: auroraServers().map(down), week: [[1, true, 7], [2, true, 9], [3, true, 4], [4, true, 5]] },
    { source: remote("limit", "Limit", { quota: { upload: 10 * GB, download: 95 * GB, limit: 100 * GB, expires: H(-24 * 30), refills: H(-24 * 6), observedAt: H(24 * 3) }, fetch: { failures: 1, failureCode: "http_404", checkedAt: H(0.1) } }),
      servers: auroraServers(), week: [[1, true, 0], [3, true, 0]] },
    { source: remote("stale", "Stale", { quota: { upload: 10 * GB, download: 90 * GB, limit: 100 * GB, expires: H(-24 * 40), refills: H(24), observedAt: H(72) } }),
      servers: auroraServers(), week: [[1, true, 0], [2, true, 0], [3, true, 0], [4, true, 0], [5, true, 0], [6, true, 0]] },
    { source: remote("unlimited", "Unlimited", { quota: { download: 12 * GB, limit: 0, expires: H(-24 * 800), observedAt: H(50) }, addedAt: H(48) }),
      servers: auroraServers(), week: [[1, true, 0]] },
    { source: remote("unreported", "Unreported", { quota: { observedAt: null }, addedAt: isoAt(Math.max(midnight(0), at - 3600e3)) }), servers: auroraServers(), week: [] },
    { source: remote("new", "New", { fetch: { checkedAt: null, updatedAt: null }, quota: { observedAt: null } }), servers: [], week: [] },
    { source: remote("broken", "Broken", { fetch: { checkedAt: H(0.1), updatedAt: null, failures: 2, failureCode: "timeout" }, quota: { observedAt: null } }), servers: [], week: [] },
    { source: { ...source(1), id: "pasted", name: "Pasted", nameSet: true, origin: { kind: "manual" }, firstChoice: null, order: [], stored: 0, addedAt: H(24 * 9) }, servers: [], week: [] },
  ]
  const servers = states.flatMap((st) => on(st.source.id, st.servers))
  const refreshes = new Map(states.map(({ source: { id, origin } }): [string, RefreshEvent[]] => {
    if (origin.kind !== "remote") return [id, []]
    const { failures, failureCode, updatedAt } = origin.fetch
    return [id, [...Array.from({ length: failures }, (_, i) => refresh(H(i + 0.1), { outcome: "failed", failureCode })), ...(updatedAt ? [refresh(H(6))] : [])]]
  }))
  const buckets = states.flatMap(({ source: sub, week }) => week.flatMap(([daysAgo, used, failovers]) => {
    const lineage = servers.find((s) => s.source === sub.id)?.id
    if (!lineage) return []
    const start = stepOn(daysAgo)
    const half = Math.ceil(failovers / 2)
    return [
      { start, servedSeconds: used ? 3 * 3600 : 0, forced: half },
      { start: start + SIX_HOURS, servedSeconds: used ? 3600 : 0, forced: failovers - half },
    ].filter((b) => b.start <= at).map((b): AnalyticsBucket => ({
      start: isoAt(b.start), source: sub.id, lineage, country: "NL", uploaded: 0, downloaded: 0, probeSuccesses: 0, probeAttempts: 0, wanExcluded: 0, unknown: 0,
      pingMedianMs: null, pingP95Ms: null, newConnectionMedianMs: null, forcedSwitchAways: b.forced, servedSeconds: b.servedSeconds, incidents: b.forced, managementTrafficIncluded: false,
    }))
  }))
  const analytics = (from: number, to: number, _bucket: number, lineages: string[] = [], sources: string[] = []) => buckets.filter((b) => Date.parse(b.start) >= from && Date.parse(b.start) < to
    && (lineages.length === 0 || lineages.includes(b.lineage)) && (sources.length === 0 || sources.includes(b.source)))
  return { sources: states.map((st) => ({ ...st.source, stored: st.servers.length })), servers, refreshes, analytics, ids: states.map((st) => st.source.id) }
}

/** Server `id` as it is once missing from its source's feed. */
export const missing = (l: ServerView): ServerView => ({ ...l, presence: "missing", missingSince: now() })
