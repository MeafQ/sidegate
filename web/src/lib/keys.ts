import type { AnalyticsQuery, Members, RuleListId, SourceId } from "./schema.ts"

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
  ruleListUrl: (id: RuleListId, revision: number) => ["ruleListUrl", id, revision],
  sourceUrl: (id: SourceId, revision: number) => ["sourceUrl", id, revision],
} as const
