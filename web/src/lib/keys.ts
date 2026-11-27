import type { QueryKey } from "@tanstack/react-query"
import type { AnalyticsQuery, Members, RuleListId, RuleSourceId, SourceId } from "./schema.ts"

export const keys = {
  state: ["state"],
  servers: ["servers"],
  switches: ["switches"],
  replaced: ["replaced"],
  refreshes: (id: SourceId) => ["refreshes", id],
  anyRefreshes: ["refreshes"],
  settings: ["settings"],
  session: ["session"],
  update: ["update"],
  groupPreview: (members: Members, list: number) => ["groupPreview", members, list],
  analytics: (q: AnalyticsQuery) => ["analytics", q],
  ruleListText: (id: RuleListId, revision: number) => ["ruleListText", id, revision],
  ruleSourceUrl: (id: RuleSourceId, revision: number) => ["ruleSourceUrl", id, revision],
  sourceUrl: (id: SourceId, revision: number) => ["sourceUrl", id, revision],
} as const

/** Which reads a change of each kind the daemon's feed sends makes stale. An unknown kind, or a resync, refreshes everything. */
export const STALE_BY_KIND: Readonly<Record<string, readonly QueryKey[]>> = {
  slot: [keys.state],
  group: [keys.state],
  ruleList: [keys.state],
  splitRoute: [keys.state],
  builtIn: [keys.state],
  switch: [keys.switches, keys.state],
  source: [keys.state, keys.servers, keys.anyRefreshes],
  catalogue: [keys.servers, keys.replaced],
  settings: [keys.settings],
  /* New measurements: charts, and the Ping and health each server shows. */
  analytics: [["analytics"], keys.servers],
}
