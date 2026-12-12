import type { QueryKey } from "@tanstack/react-query"
import type { AnalyticsQuery, LineageId, ListId, MatchInput, Members, SourceId, SourceQuery } from "./schema.ts"

export const keys = {
  state: ["state"],
  servers: ["servers"],
  switches: ["switches"],
  replaced: ["replaced"],
  refreshes: (id: SourceId) => ["refreshes", id],
  anyRefreshes: ["refreshes"],
  settings: ["settings"],
  remote: ["remote"],
  session: ["session"],
  update: ["update"],
  resources: ["resources"],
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
  group: [keys.state],
  list: [keys.state, keys.anyCatalog, keys.anyMatch],
  route: [keys.state, keys.anyMatch],
  builtIn: [keys.state],
  switch: [keys.switches, keys.state],
  source: [keys.state, keys.servers, keys.anyRefreshes],
  catalogue: [keys.servers, keys.replaced],
  settings: [keys.settings],
  /* Remote access's relay socket, its paired devices and who is online. */
  remote: [keys.remote],
  /* The Gateway services exit, its osStatus and the tiers this gateway has: all in the state. */
  gateway: [keys.state],
  /* New measurements: charts, and the Ping and health each server shows. */
  analytics: [["analytics"], keys.servers],
}
