// What uses what: the slots, routes and rules on an Exit or a list, and what each Exit resolves to.
import { gone, inUse, invalid } from "./refusals.ts"
import { inIdOrder, resolvedBy } from "./members.ts"
import { GATEWAY, GATEWAY_NAME } from "./slot-view.ts"
import type { Sim } from "./sim.ts"
import type { Exit, LeafExit, Refusal, ServerView, SlotView, State, StoredRule, UsageRef } from "./types.ts"

/** Every slot with an Exit of its own, the Gateway services exit's row among them while it is on, in ID order, as Go's world.uses. */
const exitOwners = (s: State) => inIdOrder([...s.slots.values(), ...(s.gateway.row ? [s.gateway.row] : [])])
/** A slot's use, or the Gateway services exit's, which names no slot. */
const usageOf = (slot: SlotView, revert: boolean): UsageRef =>
  (slot.id === GATEWAY ? { kind: revert ? "gatewayRevert" : "gateway" } : { kind: revert ? "slotRevert" : "slot", slot: slot.id })

/** The direct slots and routes whose exits or rules hold, in Go's world.referencing order. `holds` is asked of an Exit, and of a
 * rule too for a route's rule. */
export const usedWhere = (s: State, holds: (exit: Exit, rule: StoredRule | null) => boolean): UsageRef[] => {
  const slots = exitOwners(s)
  return [
    ...slots.filter((slot) => slot.exit.kind !== "route" && holds(slot.exit, null)).map((slot) => usageOf(slot, false)),
    /* As Go's world.reverts: where a timed switch returns counts as a use. */
    ...slots.filter((slot) => slot.revert && holds(slot.revert.exit, null)).map((slot) => usageOf(slot, true)),
    ...inIdOrder(s.routes.values()).flatMap((route) => [{ id: null, exit: route.default, rule: null }, ...route.rules.map((rule) => ({ id: rule.id, exit: rule.exit, rule }))]
      .filter(({ exit, rule }) => holds(exit, rule)).map(({ id }): UsageRef => ({ kind: "route", route: route.id, rule: id }))),
  ]
}
/** As Go's routeUsedBy: the slots on the route, then those whose timed switch returns to it, each in ID order. */
export const routeUsedBy = (s: State, id: string): UsageRef[] => {
  const slots = exitOwners(s)
  const on = (exit: Exit | undefined) => exit?.kind === "route" && exit.route === id
  return [...slots.filter((slot) => on(slot.exit)).map((slot) => usageOf(slot, false)), ...slots.filter((slot) => on(slot.revert?.exit)).map((slot) => usageOf(slot, true))]
}
/** As Go's listUsedBy: each rule that refers to the list, by its route in ID order. */
export const listUsedBy = (s: State, id: string) => usedWhere(s, (_exit, rule) => rule !== null && rule.refs.some((ref) => ref.source === id))

/** Which routes use each group, as the daemon's view derives it. A source's are its deletion's, read with the view. */
export const refreshUsedBy = ({ s }: Sim) => {
  for (const [id, g] of s.groups) s.groups.set(id, { ...g, usedBy: usedWhere(s, (exit) => exit.kind === "group" && exit.group === id) })
}

/** Go's refName: a slot's name, or a route's with its rule's place or Default. */
const nameOf = (s: State, ref: UsageRef) => {
  switch (ref.kind) {
    case "gateway": return GATEWAY_NAME
    case "gatewayRevert": return `${GATEWAY_NAME} (when its timed switch ends)`
    case "slot": return s.slots.get(ref.slot)?.name ?? ref.slot
    case "slotRevert": return `${s.slots.get(ref.slot)?.name ?? ref.slot} (when its timed switch ends)`
    case "route": {
      const route = s.routes.get(ref.route)
      const name = route?.name ?? ref.route
      if (ref.rule === null) return `${name} (Default)`
      const at = route?.rules.findIndex((r) => r.id === ref.rule) ?? -1
      return at >= 0 ? `${name} (rule ${at + 1})` : name
    }
  }
}
export const namesOf = (s: State, refs: UsageRef[]) => refs.map((ref) => nameOf(s, ref)).join(", ")
/** Refuses a delete of a `noun` that `usedBy` keep, saying what to do `first`. */
export const usedRefusal = (s: State, noun: string, usedBy: UsageRef[], first: string) => inUse(`This ${noun} is used by ${namesOf(s, usedBy)}. ${first} first.`, usedBy)

/** What All servers resolves to, as Go's world has it. */
export const allServers = (s: State) => usableIn(s, s.catalogue).map((l) => l.id)
const usableIn = (s: State, catalogue: ServerView[]) => catalogue.filter((l) => l.presence === "present" && l.supported && s.sources.has(l.source))

/** The Exit a slot falls to with no rule matched. */
export const leafExitOf = (s: State, exit: Exit): LeafExit => (exit.kind === "route" ? s.routes.get(exit.route)?.default ?? { kind: "direct" } : exit)
/** Whether a slot on `exit` goes through servers. */
export const onVpn = (s: State, exit: Exit) => !["direct", "block"].includes(leafExitOf(s, exit).kind)

/** As Go's admitExit: why a slot can't be pointed at an Exit, or null. */
export const exitRefusal = (s: State, exit: Exit): Refusal | null => {
  switch (exit.kind) {
    case "group": {
      const group = s.groups.get(exit.group)
      return !group ? invalid("groupGone", "That group is gone.") : group.resolved.length === 0 ? invalid("groupEmpty", "That group has no servers. Change its filter first.") : null
    }
    case "source": return !s.sources.has(exit.source) ? invalid("sourceGone", "That source is gone.")
      : s.catalogue.some((l) => l.source === exit.source && l.presence === "present") ? null : invalid("sourceEmpty", "That source has no servers now.")
    case "route": return s.routes.has(exit.route) ? null : gone("routeGone", "That route is gone.")
    case "all": return allServers(s).length === 0 ? invalid("builtInEmpty", "No source has a server now.") : null
    case "server": return s.catalogue.some((l) => l.id === exit.server) ? null : invalid("serverGone", "That server is gone.")
    default: return null
  }
}

/** Whether an Exit has a server in `catalogue`. */
const hasServer = (s: State, exit: Exit, catalogue: ServerView[]) => {
  const usable = usableIn(s, catalogue)
  if (exit.kind === "group") {
    const g = s.groups.get(exit.group)
    return g !== undefined && resolvedBy(g.members, g.ticked, usable, s.reads).length > 0
  }
  return usable.some((l) => exit.kind === "all" || (exit.kind === "server" && l.id === exit.server) || (exit.kind === "source" && l.source === exit.source))
}
/** As Go's replacementImpact: each live use that has a server now and none in `catalogue`: a slot's Exit, or its route's default and
 * rules, then the Exit a timed switch returns to. */
export const usesLeftEmpty = (s: State, catalogue: ServerView[]): UsageRef[] => {
  const loses = (exit: Exit) => hasServer(s, exit, s.catalogue) && !hasServer(s, exit, catalogue)
  /** The leaf Exits `exit` stands for, each with its use: a route's, or the Exit itself as `use`. */
  const leaves = (exit: Exit, use: UsageRef): { exit: Exit; use: UsageRef }[] => {
    const route = exit.kind === "route" ? s.routes.get(exit.route) : undefined
    if (!route) return [{ exit, use }]
    return [{ exit: route.default, use: { kind: "route", route: route.id, rule: null } }, ...route.rules.map((r) => ({ exit: r.exit, use: { kind: "route" as const, route: route.id, rule: r.id } }))]
  }
  const slots = exitOwners(s)
  const uses = slots.flatMap((slot) => leaves(slot.exit, usageOf(slot, false)).filter(({ exit }) => loses(exit)).map(({ use }) => use))
  const returns = slots.flatMap((slot) => (slot.revert && leaves(slot.revert.exit, usageOf(slot, true)).some(({ exit }) => loses(exit)) ? [usageOf(slot, true)] : []))
  return [...new Map([...uses, ...returns].map((use) => [JSON.stringify(use), use])).values()]
}

