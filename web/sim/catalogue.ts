// The servers the daemon holds, and the sources and groups that follow them.
import { now } from "./clock.ts"
import { missing, refresh, source } from "./fixtures.ts"
import { conditioned, groupView } from "./members.ts"
import { inUse, SOURCE_GONE } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import type { Members, Refusal, RefreshEvent, ServerView, SourceView, State } from "./types.ts"
import { allServers, namesOf, usedWhere } from "./usage.ts"

/** Every group's members over the catalogue as it is now, as Go's view resolves them on each publish. */
export const resolveGroups = (s: State) => {
  for (const [id, g] of s.groups) {
    const { resolved, order, firstChoice } = groupView(id, g.revision, g, g.usedBy, s.catalogue, s.reads)
    s.groups.set(id, { ...g, resolved, order, firstChoice })
  }
}
/** Source `id`'s newest refresh: one that updated it, and what it counted. */
export const refreshed = (s: State, id: string, counts: Partial<Pick<RefreshEvent, "added" | "changed" | "missing">>) =>
  s.refreshes.set(id, [refresh(now(), { outcome: "updated", ...counts }), ...(s.refreshes.get(id) ?? [])])
/** Servers `ids` leave their source, for a while or for good. */
export const leave = (s: State, ids: string[], presence: "missing" | "tombstone") => {
  s.catalogue = s.catalogue.map((l) => (!ids.includes(l.id) ? l : presence === "missing" ? missing(l) : { ...l, presence, missingSince: null }))
}
export const missingOf = (s: State, id: string) => s.catalogue.filter((l) => l.source === id && l.presence === "missing").length
/** The catalogue once source `id` lists `servers`: any other it has now is missing. */
export const relisted = (s: State, id: string, servers: ServerView[]): ServerView[] => [
  ...s.catalogue.filter((l) => !servers.some((x) => x.id === l.id)).map((l) => (l.source === id && l.presence === "present" ? missing(l) : l)),
  ...servers.map((l) => ({ ...l, source: id })),
]

/** What deleting a source does, as Go's sourceDeletion: its servers go, the groups it would leave with no source or no tick
 * go with it, and every route whose Exit is the source, one of its servers, one of those groups, or All servers when it would take
 * the last of them, refuses it. */
const deletionOf = (s: State, id: string) => {
  const serversGo = s.catalogue.filter((l) => l.source === id).map((l) => l.id)
  const ticksAlone = (m: Members) => m.box === "ticked" && !conditioned({ ...m, box: null })
  const goes = [...s.groups.values()].filter(({ members, ticked }) => (!members.sources.not && members.sources.values.length === 1 && members.sources.values[0] === id)
    || (ticksAlone(members) && ticked.length > 0 && ticked.every((l) => serversGo.includes(l))))
  const all = allServers(s)
  const emptiesAll = all.length > 0 && all.every((l) => serversGo.includes(l))
  const using = usedWhere(s, (exit) => (exit.kind === "group" && goes.some((g) => g.id === exit.group)) || (exit.kind === "source" && exit.source === id)
    || (exit.kind === "server" && serversGo.includes(exit.server)) || (exit.kind === "all" && emptiesAll))
  return { serversGo, goes, using }
}

export const sourceView = (s: State, sub: SourceView): SourceView => {
  const { goes, using } = deletionOf(s, sub.id)
  const { origin } = sub
  return {
    ...sub,
    origin: origin.kind === "remote" ? { ...origin, seenAnnouncement: origin.seenAnnouncement.trim() === origin.provider.announcement ? origin.seenAnnouncement : "" } : origin,
    resolved: s.catalogue.filter((l) => l.source === sub.id && l.presence === "present" && l.supported).map((l) => l.id), usedBy: using, removes: goes.map((g) => g.id),
  }
}

/** As Go's DeleteSource, for the route and for another writer: refused while a slot uses what it removes, and else the
 * groups it leaves go and its servers' ticks with it. The refusal, or null once it is done. */
export const removeSource = (sim: Sim, id: string): Refusal | null => {
  const { s } = sim
  const existing = s.sources.get(id)
  if (!existing) return SOURCE_GONE
  const { serversGo, goes, using } = deletionOf(s, id)
  if (using.length) return inUse(`Used by ${namesOf(s, using)}.`, using)
  for (const g of goes) {
    s.deletedAt.set(`group/${g.id}`, g.revision)
    s.groups.delete(g.id)
  }
  for (const g of s.groups.values()) {
    if (g.ticked.some((l) => serversGo.includes(l))) s.groups.set(g.id, { ...g, revision: g.revision + 1, ticked: g.ticked.filter((l) => !serversGo.includes(l)) })
  }
  s.catalogue = s.catalogue.map((l) => (l.source === id ? { ...l, presence: "tombstone" } : l))
  resolveGroups(s)
  s.deletedAt.set(id, existing.revision)
  s.sources.delete(id)
  s.secrets.delete(id)
  sim.emit("source", { source: id })
  return null
}

/** A source of `origin` no write has made yet. */
export const newSource = (s: State, id: string, origin: SourceView["origin"]): SourceView => ({ ...source(s.deletedAt.get(id) ?? 0), id, origin, stored: 0, addedAt: now() })
