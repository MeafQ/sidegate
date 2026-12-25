// A group's rule: what its conditions match in a catalogue, and the order of what it holds.
import { auroraServers } from "./fixtures.ts"
import { bytewise } from "./go.ts"
import type { GroupInput, GroupView, Members, ReadsPattern, ServerView, SourceView, Usage, UsageRef } from "./types.ts"

const holds = (condition: { not: boolean; values: string[] }, value: string) => condition.values.length === 0 || condition.values.includes(value) !== condition.not
const isSet = (c: { not: boolean; values: string[] }) => c.not || c.values.length > 0
/** Stands in for Go: conditions match nothing until one is set, the box included. Is none of nothing is set. */
export const conditioned = (m: Members) => [m.sources, m.countries, m.protocols].some(isSet) || Boolean(m.include || m.exclude || m.box)
/** How the fake reads a name pattern, where RE2 and JavaScript agree. A check that needs them to differ sets `reads`. */
const readsLikeJs: ReadsPattern = (pattern, name) => new RegExp(pattern.replace(/^\(\?i\)/, ""), "i").test(name)
/** What every set condition but the box matches: present servers. */
export const matchedBy = (m: Members, catalogue: ServerView[], reads = readsLikeJs) => {
  if (!conditioned(m)) return []
  const hits = (pattern: string, l: ServerView) => [l.label, ...l.seen.map((seen) => seen.tag)].some((name) => reads(pattern, name))
  return catalogue.filter((l) => l.presence === "present" && holds(m.sources, l.source) && holds(m.countries, l.country.code ?? "") && holds(m.protocols, l.protocol) && (!m.include || hits(m.include, l)) && (!m.exclude || !hits(m.exclude, l))).map((l) => l.id)
}
/** The membership rule: what the conditions but the box match, that the box holds for its tick. */
export const resolvedBy = (m: Members, ticked: string[], catalogue: ServerView[], reads?: ReadsPattern) =>
  matchedBy(m, catalogue, reads).filter((id) => !m.box || ticked.includes(id) === (m.box === "ticked"))

/** Stands in for Go's order: by score, lowest first, a server with no score last. */
export const ranked = (ids: string[], catalogue: ServerView[]) => {
  const score = (id: string) => catalogue.find((l) => l.id === id)?.health.score ?? Infinity
  return ids.toSorted((a, b) => (score(a) === score(b) ? 0 : score(a) - score(b)))
}

/** A source as Go sends it whenever its servers may have changed: `order` its present servers Xray can run by rank,
 * `firstChoice` rank 1. */
export const ordered = <T extends SourceView>(sub: T, catalogue: ServerView[]): T => {
  const resolved = catalogue.filter((l) => l.source === sub.id && l.presence === "present" && l.supported).map((l) => l.id)
  const order = ranked(resolved, catalogue)
  return { ...sub, resolved, order, firstChoice: order[0] ?? null }
}

/** What uses a group, a slot's bare ID its direct use. */
export const asUsage = (use: Usage): UsageRef => (typeof use === "string" ? { kind: "slot", slot: use } : use)

/** A group as Go sends it, over `catalogue`: `resolved` what its rule holds there with its `ticked`, `order` those by rank,
 * `firstChoice` rank 1. */
export const groupView = (id: string, revision: number, input: GroupInput, usedBy: Usage[] = [], catalogue = auroraServers(), reads?: ReadsPattern): GroupView => {
  const ticked = (input.ticked ?? []).toSorted()
  const members = { ...input.members, box: input.members.box ?? null }
  const resolved = resolvedBy(members, ticked, catalogue, reads)
  const order = ranked(resolved, catalogue)
  return { id, revision, name: input.name, members, ticked, resolved, usedBy: usedBy.map(asUsage), moves7d: 0, firstChoice: order[0] ?? null, order }
}

/** The page's order of what the daemon keys by ID. */
export const inIdOrder = <T extends { id: string }>(items: Iterable<T>) => [...items].toSorted((a, b) => bytewise(a.id, b.id))
