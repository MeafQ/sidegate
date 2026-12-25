// A pasted source's servers: a whole paste, a few added, one edited or removed, and their text.
import { leave, missingOf, refreshed, resolveGroups, sourceView } from "./catalogue.ts"
import { now } from "./clock.ts"
import { on, precondition, preconditionMissing, type Endpoint, type Handler } from "./exchange.ts"
import { server } from "./fixtures.ts"
import { ordered } from "./members.ts"
import { nameServers } from "./names.ts"
import { pastedText, readPasted } from "./pasted-text.ts"
import { gone, invalid, SOURCE_GONE, UNFORMED } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import type { Diagnostic, FeedConfig, OrRefusal, Pasted, PastedItem, PastedServer, Refusal, RefreshEvent, Seen, SourceText, SourceView, State } from "./types.ts"
import { usedRefusal, usedWhere } from "./usage.ts"

/** As Go's parseText: pasted text's servers, or what refuses it. */
export const parsePasted = (text: string): OrRefusal<{ read: Pasted }> => {
  const read = readPasted(text)
  if (read === null) return { refusal: invalid("unreadableText", "That text isn't a list of servers this gateway can read.") }
  return read.servers.length === 0 ? { refusal: invalid("noUsableServers", "That text has no servers this gateway can use.", { diagnostics: read.diagnostics }) } : { read }
}
/** The servers of text a check or a seed writes, which must be good. */
export const pastedSeed = (text: string): Pasted => {
  const { read, refusal } = parsePasted(text)
  if (refusal) throw new Error(refusal.message)
  return read
}

export const itemsOf = (s: State, id: string) => s.pastedItems.get(id) ?? []
const droppedOf = (s: State, id: string) => s.pastedDropped.get(id) ?? []
/** The server a paste dropped that `entry` is, by its connection. */
const droppedTwin = (s: State, id: string, entry: PastedServer) => droppedOf(s, id).find((i) => i.entry.key === entry.key)
const newItem = (s: State, entry: PastedServer, id = `p-${++s.pastedSeq}`): PastedItem => ({ id, entry })
const seenBy = (items: PastedItem[], seen: Seen[][]) => new Map(items.map((i, at) => [i.id, seen[at]]))
const seenOf = (s: State, id: string) => s.catalogue.find((l) => l.id === id)?.seen
const configKeysOf = (s: State, id: string) => seenOf(s, id)?.map((x) => x.configKey) ?? []
/** `sub`'s configs but those of its server `id`. */
const configsWithout = (s: State, sub: SourceView, id: string) => {
  const keys = configKeysOf(s, id)
  return (sub.feed?.configs ?? []).filter((c) => c.key === null || !keys.includes(c.key))
}

/** The configs `read` lists, placed after those of `before`, and in `seen` where each of its servers sits. A server's configs take the
 * keys `held` has for it, by its place in `read.servers`, and then new ones. */
const pastedFeed = (s: State, read: Pasted, before: FeedConfig[] = [], held: string[][] = []) => {
  const seen = read.servers.map((): Seen[] => [])
  const configs = read.configs.map((config, i): FeedConfig => {
    const { name } = config
    const place = (before.at(-1)?.place ?? 0) + i + 1
    if (config.refused) return { key: null, place, name, servers: 0, skipped: [{ reason: "refused", index: 1, tag: "", position: 1, ...config.refused }] }
    const places = seen[config.server]
    const key = held[config.server]?.[places.length] ?? `c-${++s.configSeq}`
    places.push({ config: name, configKey: key, tag: "", position: 1 })
    return { key, place, name, servers: 1, skipped: [] }
  })
  return { configs: [...before, ...configs], seen }
}

interface PastedWrite extends Partial<Pick<RefreshEvent, "added" | "changed" | "missing">> {
  items: PastedItem[]
  configs: FeedConfig[]
  /** Where each server the write read sits. */
  seen?: Map<string, Seen[]>
  diagnostics?: Diagnostic[]
}
/** Pasted source `sub` once a write left it `items` in `configs`, its other counts its refresh's. */
const pastedWrite = (sim: Sim, sub: SourceView, { items, configs, seen = new Map(), diagnostics = [], ...counts }: PastedWrite): SourceView => {
  const { s } = sim
  const rows = items.flatMap(({ id, entry }) => {
    const places = seen.get(id)
    if (!places) return []
    const [{ name, home, country }] = nameServers([places.map((x) => ({ config: x.configKey, remarks: x.config, tag: x.tag }))])
    return [server(id, entry.label, country.code, 20, { source: sub.id, protocol: entry.protocol, name, home, country, seen: places })]
  })
  s.catalogue = [...s.catalogue.filter((l) => !seen.has(l.id)), ...rows]
  s.pastedItems.set(sub.id, items)
  const next = ordered({ ...sub, revision: sub.revision + 1, stored: items.length, missing: missingOf(s, sub.id), feed: { configs }, diagnostics }, s.catalogue)
  s.sources.set(sub.id, next)
  refreshed(s, sub.id, counts)
  resolveGroups(s)
  sim.emit("source", { source: sub.id })
  return sourceView(s, next)
}

/** As Go's ReconcilePasted: `read` replaces every server. One it lists again keeps its ID, a dropped one's too, by its connection and
 * else by a label of its own, which `api/replaced` tells of. One it leaves out goes missing. */
export const pasteOver = (sim: Sim, sub: SourceView, read: Pasted): SourceView => {
  const { s } = sim
  const was = itemsOf(s, sub.id)
  const known = [...was, ...droppedOf(s, sub.id)]
  const same = read.servers.map((entry) => known.find((i) => i.entry.key === entry.key))
  const byLabel = (entry: PastedServer) => {
    const [old, ...more] = known.filter((i) => !same.includes(i) && i.entry.label === entry.label)
    return more.length === 0 && read.servers.filter((other) => other.label === entry.label).length === 1 ? old : undefined
  }
  const olds: (PastedItem | undefined)[] = read.servers.map((entry, at) => same[at] ?? byLabel(entry))
  const items = read.servers.map((entry, at) => newItem(s, entry, olds[at]?.id))
  const left = was.filter((i) => !olds.includes(i))
  const { configs, seen } = pastedFeed(s, read, [], items.map((i) => configKeysOf(s, i.id)))
  const moved = items.map((i, at) => JSON.stringify(seenOf(s, i.id)) !== JSON.stringify(seen[at]))
  s.pastedDropped.set(sub.id, known.filter((i) => !olds.includes(i)))
  s.replaced = [...olds.flatMap((old, at) => (old && !same[at] ? [{ source: sub.id, server: old.id, label: read.servers[at].label, previousLabel: old.entry.label, at: now() }] : [])), ...s.replaced]
  leave(s, left.map((i) => i.id), "missing")
  const changed = olds.filter((old, at) => old && (!was.includes(old) || moved[at] || old.entry.text !== read.servers[at].text)).length
  return pastedWrite(sim, sub, { items, configs, seen: seenBy(items, seen), diagnostics: read.diagnostics, added: olds.filter((old) => !old).length, changed, missing: left.length })
}
/** As Go's Added: the servers `read` lists after the others, one a paste dropped back under its ID. */
export const addPasted = (sim: Sim, sub: SourceView, read: Pasted): SourceView => {
  const { s } = sim
  const twins = read.servers.map((entry) => droppedTwin(s, sub.id, entry))
  const added = read.servers.map((entry, at) => newItem(s, entry, twins[at]?.id))
  const { configs, seen } = pastedFeed(s, read, sub.feed?.configs)
  s.pastedDropped.set(sub.id, droppedOf(s, sub.id).filter((i) => !twins.includes(i)))
  const changed = twins.filter(Boolean).length
  return pastedWrite(sim, sub, { items: [...itemsOf(s, sub.id), ...added], configs, seen: seenBy(added, seen), diagnostics: read.diagnostics, added: added.length - changed, changed })
}
/** As Go's Edited: server `id` is the one `read` lists, and one a paste dropped that this now is goes for good. */
const editPasted = (sim: Sim, sub: SourceView, id: string, read: Pasted): SourceView => {
  const { s } = sim
  const edited = newItem(s, read.servers[0], id)
  const buried = droppedTwin(s, sub.id, edited.entry)
  const { configs, seen } = pastedFeed(s, read, configsWithout(s, sub, id))
  if (buried) leave(s, [buried.id], "tombstone")
  s.pastedDropped.set(sub.id, droppedOf(s, sub.id).filter((i) => i !== buried))
  return pastedWrite(sim, sub, { items: itemsOf(s, sub.id).map((i) => (i.id === id ? edited : i)), configs, seen: seenBy([edited], seen), diagnostics: read.diagnostics, changed: 1, missing: buried ? 1 : 0 })
}
/** As Go's Removed: server `id` goes for good, and every group's tick of it. */
const deletePasted = (sim: Sim, sub: SourceView, id: string): SourceView => {
  const { s } = sim
  const configs = configsWithout(s, sub, id)
  leave(s, [id], "tombstone")
  for (const g of s.groups.values()) if (g.ticked.includes(id)) s.groups.set(g.id, { ...g, ticked: g.ticked.filter((l) => l !== id) })
  return pastedWrite(sim, sub, { items: itemsOf(s, sub.id).filter((i) => i.id !== id), configs, missing: 1 })
}

const SERVER_GONE = gone("serverGone", "That server is gone.")
/** As Go's pastedSource: no source is gone, and one with a URL has no servers and text of its own. */
const pastedOf = (s: State, id: string): OrRefusal<{ sub: SourceView }> => {
  const sub = s.sources.get(id)
  return !sub ? { refusal: SOURCE_GONE } : sub.origin.kind !== "manual" ? { refusal: invalid("notManual", "Only a pasted source has servers and text of its own.") } : { sub }
}

const sourceText: Handler = ({ s }, r, id) => {
  const { sub, refusal } = pastedOf(s, id)
  if (refusal) return r.fail(refusal)
  r.json<SourceText>(200, { text: pastedText(itemsOf(s, sub.id)) })
}
const serverText: Handler = ({ s }, r, id, serverId) => {
  const { sub, refusal } = pastedOf(s, id)
  if (refusal) return r.fail(refusal)
  const item = itemsOf(s, sub.id).find((i) => i.id === serverId)
  if (!item) return r.fail(SERVER_GONE)
  r.json<SourceText>(200, { text: item.entry.text })
}

/** Why `read` can't join `items`, whose server `id` it replaces, or null. */
const listedRefusal = (items: PastedItem[], read: Pasted, id?: string): Refusal | null => {
  if (id !== undefined && read.servers.length > 1) return invalid("tooManyServers", "Enter one server at a time.")
  const listed = read.servers.find((entry) => items.some((i) => i.id !== id && i.entry.key === entry.key))
  return listed ? invalid("alreadyListed", `${listed.label} is already in this source.`) : null
}
/** Adds the servers a body lists, or with `serverId` puts the one it lists in that one's place. */
const putServers: Handler = (sim, r, id, serverId?: string) => {
  const { s } = sim
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  const input = r.read({ text: "string" })
  if (!input) return r.fail(UNFORMED)
  const parsed = parsePasted(input.text)
  if (parsed.refusal) return r.fail(parsed.refusal)
  const { sub, refusal } = pastedOf(s, id)
  if (refusal) return r.fail(refusal)
  const items = itemsOf(s, sub.id)
  const refused = precondition(r, sub, "sourceGone") ?? (serverId !== undefined && !items.some((i) => i.id === serverId) ? SERVER_GONE : null) ?? listedRefusal(items, parsed.read, serverId)
  if (refused) return r.fail(refused)
  r.json<SourceView>(200, serverId === undefined ? addPasted(sim, sub, parsed.read) : editPasted(sim, sub, serverId, parsed.read))
}
const deleteServer: Handler = (sim, r, id, serverId) => {
  const { s } = sim
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  const { sub, refusal } = pastedOf(s, id)
  if (refusal) return r.fail(refusal)
  const refused = precondition(r, sub, "sourceGone") ?? (itemsOf(s, sub.id).some((i) => i.id === serverId) ? null : SERVER_GONE)
  if (refused) return r.fail(refused)
  const using = usedWhere(s, (exit) => exit.kind === "server" && exit.server === serverId)
  if (using.length) return r.fail(usedRefusal(s, "server", using, "Change their Exit"))
  r.json<SourceView>(200, deletePasted(sim, sub, serverId))
}

export const PASTED: Endpoint[] = [
  on("GET", "api/sources/:id/text", sourceText), on("GET", "api/sources/:id/servers/:server/text", serverText),
  on("POST", "api/sources/:id/servers", putServers), on("PUT", "api/sources/:id/servers/:server", putServers), on("DELETE", "api/sources/:id/servers/:server", deleteServer),
]
