// Routes: their view, the slots that follow them, and api/routes.
import { inlineBytes, parseEntry } from "../shared/route-entry.ts"
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import { now } from "./clock.ts"
import { isDomainEntry } from "./entries.ts"
import { deleteRefused, on, precondition, preconditionMissing, type Endpoint, type Handler } from "./exchange.ts"
import { EXIT, isExit, isLeafExit, ruleView, runningSlot, sameExit, UNSELECTED } from "./exits.ts"
import { nameKey } from "./go.ts"
import { CELLS, loadedSlice } from "./library.ts"
import { fetchRefusal, idRefusal, invalid, nameRefusal, NAME_TAKEN, ROUTE_GONE, UNFORMED, unformed } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import type { Refusal, RouteView, SliceRef, SlotView, State, StoredList, StoredRoute, StoredRule, StoredSlice } from "./types.ts"
import { exitRefusal, refreshUsedBy, routeUsedBy, usedRefusal } from "./usage.ts"

/** Slices a write is loading, by their key. */
type Loaded = Map<string, StoredSlice>
export const refKey = ({ source, slice }: SliceRef) => `${source}\0${slice}`
/** What every route's rules stand for now, by key. */
export const refsInUse = (s: State) => new Set([...s.routes.values()].flatMap((r) => r.rules.flatMap((x) => x.refs.map(refKey))))
/** A stored slice, or one a write is loading. */
export const sliceAt = (s: State, ref: SliceRef, loaded?: Loaded): StoredSlice | undefined => loaded?.get(refKey(ref)) ?? s.lists.get(ref.source)?.slices[ref.slice]

/** What a rule matches together: its own entries and every stored slice it refers to, counted as the view counts them. */
export const unionOf = (s: State, r: StoredRule, loaded?: Loaded) => {
  const [domains, ips] = [new Set(r.inline.filter(isDomainEntry)), new Set(r.inline.filter((e) => !isDomainEntry(e)))]
  let [moreDomains, moreIps] = [0, 0]
  for (const ref of r.refs) {
    const sl = sliceAt(s, ref, loaded)
    if (!sl) continue
    if (sl.domainCount === sl.domains.length) sl.domains.forEach((d) => domains.add(d))
    else moreDomains += sl.domainCount
    if (sl.ipCount === sl.ips.length) sl.ips.forEach((d) => ips.add(d))
    else moreIps += sl.ipCount
  }
  return { domains: domains.size + moreDomains, ips: ips.size + moreIps }
}

export const routeOut = (s: State, route: StoredRoute): RouteView => ({
  id: route.id, revision: route.revision, name: route.name, default: route.default,
  rules: route.rules.map((r) => ({ id: r.id, inline: [...r.inline], refs: r.refs.map(({ source, slice }) => ({ source, slice })), exit: r.exit, ...unionOf(s, r) })),
  usedBy: routeUsedBy(s, route.id),
})

const followRoute = (s: State, slot: SlotView, route: StoredRoute): SlotView => {
  const was = new Map(slot.rules.map((r) => [r.id, r]))
  const rules = route.rules.map((r) => {
    const old = was.get(r.id)
    if (old && sameExit(old.exit, r.exit)) return old
    const next = ruleView(r.id, r.exit, {}, s.catalogue)
    return s.holdReadback ? { ...next, appliedServer: old?.appliedServer ?? null, applied: old?.applied ?? UNSELECTED, pending: true } : next
  })
  const { now, applied } = runningSlot(route.default, s.catalogue)
  return { ...slot, ...now, rules, runtime: { ...slot.runtime, applied } }
}
/** Every slot on route `id` follows it as it now stands. */
export const syncSlotsOn = (s: State, id: string) => {
  const route = s.routes.get(id)
  if (!route) return
  const follows = (slot: SlotView) => slot.exit.kind === "route" && slot.exit.route === id
  for (const [sid, slot] of s.slots) if (follows(slot)) s.slots.set(sid, followRoute(s, slot, route))
  const { row } = s.gateway
  if (row && follows(row)) s.gateway.row = followRoute(s, row, route)
}

/** Go's validSlice: a slice a list can hold, whatever it holds now. */
export const validSlice = (l: StoredList, name: string) => (l.kind === "manual" || l.holds.kind === "single" ? name === ""
  : l.holds.kind === "geodat" ? /^[a-z0-9_.!-]{1,64}$/.test(name) : CELLS.includes(name))

/** As Go's admitRef: why a route can't newly refer to a slice, or null, adding what a read loads of a bundle's tag to `loaded`. A ref
 * the route had keeps what it stands for. */
const admitRef = (s: State, ref: SliceRef, had: boolean, loaded: Loaded): Refusal | null => {
  const l = s.lists.get(ref.source)
  if (!l) return invalid("listGone", "That list is gone.")
  if (!validSlice(l, ref.slice)) return invalid("badSelection", "That list holds nothing of that name.")
  if (had) return null
  const stored = l.slices[ref.slice] as StoredSlice | undefined
  if (l.kind === "feed" && l.holds.kind === "geodat") {
    if (stored?.updatedAt) return null
    if (s.listFetchAnswer) return fetchRefusal(s.listFetchAnswer)
    const tag = l.catalog.find((t) => t.name === ref.slice)
    if (!tag) return fetchRefusal("missing_tag", [ref.slice])
    loaded.set(refKey(ref), loadedSlice(tag, now()))
    return null
  }
  if (l.kind === "feed" && l.holds.kind === "profile") {
    if (stored?.failure === "missing_upstream") return invalid("bucketRemoved", "That routing profile no longer holds it.")
    return stored ? null : invalid("sliceEmpty", "That routing profile holds none of it.")
  }
  return !stored || stored.domainCount + stored.ipCount === 0 ? invalid("sliceEmpty", "That list has no entries loaded yet.") : null
}
/** As Go's stageSlices: every slice no rule stands for any more goes, a bundle's tag and a profile's cell its profile dropped. */
const collectSlices = (s: State) => {
  const used = refsInUse(s)
  for (const l of s.lists.values()) {
    if (l.kind !== "feed") continue
    const { kind } = l.holds
    const kept = Object.entries(l.slices).filter(([slice, sl]) => used.has(refKey({ source: l.id, slice })) || !(kind === "geodat" || (kind === "profile" && sl.failure === "missing_upstream")))
    if (kept.length !== Object.keys(l.slices).length) s.lists.set(l.id, { ...l, slices: Object.fromEntries(kept) })
  }
}

const ROUTE = { name: "string", default: EXIT, rules: [{ id: "string", inline: ["string"], refs: [{ source: "string", slice: "string" }], exit: EXIT }] } as const
const LEAF_MALFORMED = "An Exit is one server, group or source, all servers, Direct or Block."

/** As Go's tryRoute: the default and each rule as the handler reads them, before anything stored is. */
const readRules = (s: State, sent: SentRule[]): { rules: StoredRule[]; refusal?: undefined } | { refusal: Refusal } => {
  const rules: StoredRule[] = []
  for (const [ruleIndex, r] of sent.entries()) {
    if (!r.inline || !r.refs) return { refusal: invalid("malformed", "A rule's inline and refs are lists, [] for none.", { ruleIndex }) }
    const inline = new Set<string>()
    for (const [entryIndex, entry] of r.inline.entries()) {
      const read = parseEntry(entry)
      if (read.kind === "fault") return { refusal: invalid("badRuleEntry", `"${entry}" is no domain or public IPv4 range.`, { ruleIndex, entryIndex, entry, fault: read.fault }) }
      inline.add(read.at)
    }
    if (inlineBytes(r.inline) > LIMITS.maxInlineBytes) return { refusal: invalid("tooManyEntries", `A rule holds at most ${LIMITS.maxInlineEntries} entries of its own, in ${LIMITS.maxInlineBytes} bytes.`, { ruleIndex }) }
    const badId = r.id ? idRefusal(r.id, "rule") : null
    if (badId) return { refusal: badId }
    if (!isLeafExit(r.exit)) return { refusal: isExit(r.exit) ? invalid("malformed", "A route can't point at another route.", { ruleIndex }) : invalid("malformed", LEAF_MALFORMED) }
    rules.push({ id: r.id || `rule${++s.cursor}`, inline: [...inline], refs: r.refs, exit: r.exit })
  }
  return { rules }
}
/** A rule as decoded, its Exit as sent: Go's decode fills a field left out with its zero, which no Exit's arm admits. */
interface SentRule { id: string; inline: string[] | null; refs: SliceRef[] | null; exit: unknown }

/** What refuses a route's rules by themselves, as Go's PutRoute.perform. */
const rulesRefusal = (rules: StoredRule[]): Refusal | null => {
  const [ids, refs] = [new Set<string>(), new Set<string>()]
  for (const [ruleIndex, r] of rules.entries()) {
    const at = { ruleIndex }
    if (ids.has(r.id)) return invalid("malformed", `rule "${r.id}" is malformed or repeated`, at)
    if (r.inline.length + r.refs.length === 0) return invalid("ruleEmpty", "A rule matches at least one entry or list.", at)
    if (r.inline.length > LIMITS.maxInlineEntries || inlineBytes(r.inline) > LIMITS.maxInlineBytes) return invalid("tooManyEntries", "A rule holds too many entries of its own.", at)
    if (r.refs.length > LIMITS.maxRefs) return invalid("tooManyEntries", `A rule matches at most ${LIMITS.maxRefs} lists.`, at)
    for (const ref of r.refs) {
      if (ref.source === "" || refs.has(refKey(ref))) return invalid("repeatedRef", "A route matches each list once.", at)
      refs.add(refKey(ref))
    }
    ids.add(r.id)
  }
  return null
}
/** As Go's admitRules: each ref, then the rule's Exit unless the rule kept it, and then what each rule matches. */
const admitRules = (s: State, rules: StoredRule[], existing: StoredRoute | undefined, loaded: Loaded): Refusal | null => {
  const had = new Set((existing?.rules ?? []).flatMap((r) => r.refs.map(refKey)))
  const was = new Map((existing?.rules ?? []).map((r) => [r.id, r.exit]))
  for (const [ruleIndex, r] of rules.entries()) {
    for (const ref of r.refs) {
      const refused = admitRef(s, ref, had.has(refKey(ref)), loaded)
      if (refused) return { ...refused, ruleIndex, ref }
    }
    const kept = was.get(r.id)
    const refused = kept && sameExit(kept, r.exit) ? null : exitRefusal(s, r.exit)
    if (refused) return { ...refused, ruleIndex }
  }
  for (const [ruleIndex, r] of rules.entries()) {
    const { domains, ips } = unionOf(s, r, loaded)
    if (domains + ips === 0) return invalid("sliceEmpty", "That rule matches nothing yet.", { ruleIndex })
  }
  return null
}

const putRoute: Handler = (sim, r, id) => {
  const { s } = sim
  const existing = s.routes.get(id)
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  const decoded = r.read(ROUTE)
  if (!decoded) return r.fail(UNFORMED)
  /* The Exits as sent, which the decode above has shown to be objects, or left out. */
  const sent = (r.value() ?? {}) as { default?: unknown; rules?: ({ exit?: unknown } | null)[] }
  const exit = sent.default
  if (!isLeafExit(exit)) return r.fail(invalid("malformed", LEAF_MALFORMED))
  if (!decoded.rules) return r.fail(unformed("A route's rules is a list, [] for none."))
  const read = readRules(s, decoded.rules.map((x, i) => ({ ...x, exit: sent.rules?.[i]?.exit })))
  if (read.refusal) return r.fail(read.refusal)
  const { rules } = read
  const renamed = !existing || nameKey(existing.name) !== nameKey(decoded.name)
  const loaded: Loaded = new Map()
  const refusal = precondition(r, existing, "routeGone") ?? (existing ? null : idRefusal(id, "route")) ?? nameRefusal(decoded.name)
    ?? (renamed && [...s.routes.values()].some((x) => x.id !== id && nameKey(x.name) === nameKey(decoded.name)) ? NAME_TAKEN : null)
    ?? (!existing && rules.length === 0 ? invalid("ruleMissing", "A new route needs at least one rule.") : null)
    ?? (rules.length > LIMITS.maxRules ? invalid("tooManyRules", `A route takes at most ${LIMITS.maxRules} rules.`) : null)
    ?? rulesRefusal(rules)
    ?? (existing && sameExit(existing.default, exit) ? null : exitRefusal(s, exit))
    ?? admitRules(s, rules, existing, loaded)
  if (refusal) return r.fail(refusal)
  const route: StoredRoute = { id, revision: (existing?.revision ?? s.deletedAt.get(`route/${id}`) ?? 0) + 1, name: decoded.name.trim(), default: exit, rules }
  for (const [key, sl] of loaded) {
    const [source, name] = key.split("\0")
    const l = s.lists.get(source)
    if (l) s.lists.set(source, { ...l, slices: { ...l.slices, [name]: sl } })
  }
  s.routes.set(id, route)
  collectSlices(s)
  syncSlotsOn(s, id)
  refreshUsedBy(sim)
  sim.emit("route")
  r.json<RouteView>(200, routeOut(s, route))
}

const deleteRoute: Handler = (sim, r, id) => {
  const { s } = sim
  const existing = s.routes.get(id)
  const refused = deleteRefused(r, existing)
  if (refused) return r.fail(refused)
  if (!existing) return r.fail(ROUTE_GONE)
  const used = routeUsedBy(s, id)
  if (used.length > 0) return r.fail(usedRefusal(s, "route", used, "Change their Exit"))
  forgetRoute(sim, existing)
  collectSlices(s)
  sim.emit("route")
  r.done()
}
/** Route `existing` goes. Its ID's revisions carry on if it is ever created again. */
export const forgetRoute = (sim: Sim, existing: StoredRoute) => {
  sim.s.deletedAt.set(`route/${existing.id}`, existing.revision)
  sim.s.routes.delete(existing.id)
  refreshUsedBy(sim)
}

export const ROUTES: Endpoint[] = [on("PUT", "api/routes/:id", putRoute), on("DELETE", "api/routes/:id", deleteRoute)]
