import { partialMatchKey, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query"
import type { AnalyticsQuery, LineageId, ListId, MatchInput, Members, SourceId, SourceQuery } from "./schema.ts"

export const keys = {
  state: ["state"],
  servers: ["servers"],
  switches: ["switches"],
  replaced: ["replaced"],
  refreshes: (id: SourceId) => ["refreshes", id],
  anyRefreshes: ["refreshes"],
  settings: ["settings"],
  unifiClients: ["unifiClients"],
  session: ["session"],
  update: ["update"],
  resources: ["resources"],
  /** The code that draws a server's week. */
  chartCode: ["chartCode"],
  groupPreview: (members: Members, list: number) => ["groupPreview", members, list],
  analytics: (q: AnalyticsQuery) => ["analytics", q],
  sourceAnalytics: (q: SourceQuery) => ["analytics", "sources", q],
  listText: (id: ListId, revision: number) => ["listText", id, revision],
  listUrl: (id: ListId, revision: number) => ["listUrl", id, revision],
  /** A bundle's catalog at the list's revision. A list event makes every catalog stale, a refresh too. */
  catalog: (id: ListId, revision: number) => ["catalog", id, revision],
  anyCatalog: ["catalog"],
  /** A destination's test, against the draft it was asked over, or none. */
  match: (input: MatchInput) => ["match", input],
  anyMatch: ["match"],
  sourceUrl: (id: SourceId, revision: number) => ["sourceUrl", id, revision],
  sourceText: (id: SourceId, revision: number) => ["sourceText", id, revision],
  serverText: (id: SourceId, server: LineageId, revision: number) => ["serverText", id, server, revision],
} as const

/** Which reads a change of each kind the daemon's feed sends makes stale. An unknown kind, or a resync, refreshes everything. */
export const STALE_BY_KIND: Readonly<Record<string, readonly QueryKey[]>> = {
  slot: [keys.state],
  state: [keys.state],
  group: [keys.state],
  list: [keys.state, keys.anyCatalog, keys.anyMatch],
  route: [keys.state, keys.anyMatch],
  builtIn: [keys.state],
  switch: [keys.switches, keys.state],
  source: [keys.state, keys.servers, keys.anyRefreshes],
  catalogue: [keys.servers, keys.replaced],
  settings: [keys.settings],
  /* The Gateway services exit's slot, and the host's apps, unifi-core's standing and its LAN interfaces: all in the state. */
  host: [keys.state],
  /* New measurements: charts, and the Ping and health each server shows. */
  analytics: [["analytics"], keys.servers],
}

/** The queries whose read was out as a change came: each is owed one read more, and `refetch` says whether to ask for it at once. */
type Owed = { refetch: boolean; asked: Promise<void> }
const owed = new WeakMap<Query, Owed>()

const invalidate = (client: QueryClient, query: Query, refetch: boolean) =>
  client.invalidateQueries({ predicate: (q) => q === query, refetchType: refetch ? "active" : "none" }, { cancelRefetch: false })

function afterRead(client: QueryClient, query: Query, refetch: boolean): Promise<void> {
  const owes = owed.get(query)
  if (owes) {
    owes.refetch ||= refetch
    return owes.asked
  }
  const next: Owed = { refetch, asked: Promise.resolve() }
  next.asked = Promise.resolve(query.promise).then(() => {}, () => {}).then(() => {
    owed.delete(query)
    return invalidate(client, query, next.refetch)
  })
  owed.set(query, next)
  return next.asked
}

/** On the feed's first open, catches up every query that started before the stream attached, without retrying a failed read. */
export async function resyncOpened(client: QueryClient): Promise<void> {
  const seen = new Set<Query>()
  for (const stale of Object.values(STALE_BY_KIND)) {
    for (const query of client.getQueryCache().findAll({ predicate: (q) => stale.some((key) => partialMatchKey(q.queryKey, key)) })) {
      seen.add(query)
    }
  }
  await Promise.all([...seen].map((query) => {
    if (query.state.fetchStatus !== "idle") {
      return Promise.resolve(query.promise).then(() => invalidate(client, query, true), () => {})
    }
    return query.state.status === "success" ? invalidate(client, query, true) : Promise.resolve()
  }))
}

/** Asks again for the reads a change of `kind` makes stale, or, with none, for every read after a gap in the feed.
 *
 * A read out as a change comes may predate it. It lands all the same and one more follows, however many changes came meanwhile:
 * cancelled for each, no read slower than the changes would ever land. After a gap the read out may hang on a connection that is
 * gone, so it is cancelled. A hidden page (`shown` false) only marks what a measurement makes stale, every server's read among
 * them, and TanStack asks for it once the page is shown. */
export async function refreshChanged(client: QueryClient, kind?: string, shown = true): Promise<void> {
  const stale = kind !== undefined && Object.hasOwn(STALE_BY_KIND, kind) ? STALE_BY_KIND[kind] : null
  if (stale === null) {
    await client.cancelQueries()
    return client.invalidateQueries()
  }
  const refetch = shown || kind !== "analytics"
  const affected = client.getQueryCache().findAll({ predicate: (query) => stale.some((key) => partialMatchKey(query.queryKey, key)) })
  await Promise.all(affected.map((query) => (query.state.fetchStatus === "idle" ? invalidate : afterRead)(client, query, refetch)))
}
