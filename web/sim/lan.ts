// The gateway's LAN: the addresses its bridges have, the places its LAN slots take, and Network routing's state on each bridge.
import { allowsAll, ipv4Bits, ipv4Overlaps, ipv4Prefix } from "../shared/ipv4.ts"
import { UNSELECTED } from "./exits.ts"
import { unsupportedRefusal } from "./host.ts"
import { clashes, holdsPort, isListener, isSmartDns, listenerInvalid, ORDINALS, overlap, REJECT_PORT, reservedPort, type IngressChange } from "./ingress.ts"
import { conflict, idRefusal, invalid, refuse } from "./refusals.ts"
import { unionOf } from "./routes.ts"
import { GATEWAY } from "./slot-view.ts"
import type { Exit, LanIngress, OrRefusal, SlotView, SmartDNSBridge, SmartDnsFacts, SmartDnsIngress, SmartDNSStatus, State } from "./types.ts"
import { leafExitOf } from "./usage.ts"

/** As Go's validateSlotID: no write to a slot reaches the Gateway services exit. */
export const slotIdRefusal = (id: string) => (id === GATEWAY ? invalid("reservedId", "The ID gateway is the Gateway services exit's.") : idRefusal(id, "slot"))

/** A bridge's addresses as Go's bridgeBindings has them, in order, or [] for one the host doesn't have. */
const addressesOf = (s: State, bridge: string) => s.gateway.interfaces.filter((i) => i.name === bridge).map((i) => i.address).toSorted((a, b) => (ipv4Bits(a) ?? 0) - (ipv4Bits(b) ?? 0))
const hasIPv6 = (s: State, bridge: string) => s.gateway.interfaces.some((i) => i.name === bridge && i.ipv6)

/** As Go's smartDNSView: what an Exit of Network routing takes, names through DNS and IPv4 off Direct, by its default or a rule's IPs. */
const kindsOf = (s: State, exit: Exit): Pick<SmartDNSStatus, "dnsEnabled" | "ipEnabled"> => {
  const rules = (exit.kind === "route" ? s.routes.get(exit.route)?.rules ?? [] : []).map((r) => ({ direct: r.exit.kind === "direct", ...unionOf(s, r) }))
  return { dnsEnabled: rules.some((r) => r.domains > 0), ipEnabled: leafExitOf(s, exit).kind !== "direct" || rules.some((r) => !r.direct && r.ips > 0) }
}
/** Network routing the host can't run: what it would take and where, none of it in place. */
const closedSmartDns = (s: State, exit: Exit, { interfaces }: SmartDnsIngress): SmartDNSStatus => {
  const none = { dnsReady: false, proxyReady: false, ipv6Nat: false, ipv6Redirect: false, ipv6Blocked: false, contentFiltering: false }
  const bridges = interfaces.map((bridge) => ({ bridge, addresses: addressesOf(s, bridge), ...none, ipv6Bridge: hasIPv6(s, bridge) }))
  return { ...kindsOf(s, exit), ...none, ipv6Bridge: bridges.some((row) => row.ipv6Bridge), bridges }
}
/** Network routing with a row to each bridge and the whole of them, which follows its bridges, its allow list, its Exit and what the
 * runtime reports, its DNS facts only while its route holds a domain. A default off Direct blocks the IPv6 of each bridge it takes
 * whole. */
const smartDnsStatus = (s: State, slot: SlotView, { interfaces, allow, whole: named = [] }: SmartDnsIngress, failing: Failing): SmartDNSStatus => {
  const { bridges: own = {}, ...shared } = s.smartDns.get(slot.id) ?? {}
  const kinds = kindsOf(s, slot.exit)
  const takesWhole = (bridge: string) => named.includes(bridge) || allowsAll(allow, s.gateway.interfaces.flatMap((i) => (i.name === bridge ? [i.prefix] : [])))
  const blocks = (bridge: string) => leafExitOf(s, slot.exit).kind !== "direct" && takesWhole(bridge)
  const bridges = interfaces.map((bridge): SmartDNSBridge => {
    const { ipv6Blocked, externalDns, ...facts } = { ipv6Blocked: undefined, externalDns: undefined, errorCode: undefined, dnsReady: true, proxyReady: true, ipv6Bridge: hasIPv6(s, bridge), ipv6Nat: s.smartDnsIpv6Nat, contentFiltering: false, ...shared, ...own[bridge] }
    const errorCode = failing(bridge, facts.errorCode)
    const dnsReady = facts.dnsReady && errorCode === undefined
    return {
      bridge, addresses: addressesOf(s, bridge), dnsReady, proxyReady: facts.proxyReady && errorCode === undefined, ipv6Bridge: facts.ipv6Bridge, ipv6Nat: facts.ipv6Nat,
      ipv6Redirect: kinds.dnsEnabled && dnsReady && facts.ipv6Bridge && facts.ipv6Nat && takesWhole(bridge), ipv6Blocked: ipv6Blocked ?? (dnsReady && blocks(bridge)),
      contentFiltering: kinds.dnsEnabled && facts.contentFiltering, ...(externalDns?.length && { externalDns }), ...(errorCode !== undefined && { errorCode }),
    }
  })
  const some = (fact: "dnsReady" | "proxyReady" | "ipv6Bridge" | "ipv6Nat" | "ipv6Blocked" | "contentFiltering") => bridges.some((row) => row[fact])
  return {
    ...kinds, dnsReady: some("dnsReady"), proxyReady: some("proxyReady"), ipv6Bridge: some("ipv6Bridge"), ipv6Nat: some("ipv6Nat"),
    ipv6Redirect: some("ipv6Bridge") && bridges.every((row) => !row.ipv6Bridge || row.ipv6Redirect), ipv6Blocked: some("ipv6Blocked"), contentFiltering: some("contentFiltering"),
    bridges,
  }
}

/** A saved slot the host can't run, as Go sends it: closed, with nothing applied. Policy still says its status and server. */
const closedOut = (slot: SlotView): SlotView => ({
  ...slot, appliedServer: null, rules: slot.rules.map((rule) => ({ ...rule, appliedServer: null })),
  runtime: { ...slot.runtime, phase: "closed", applied: UNSELECTED, networkEstablished: false, errorCode: "unsupported" },
})
/** A slot's runtime as its bridges' rows leave it: up while one is, and failing with the first one's error once none is. */
const lanRuntime = (runtime: SlotView["runtime"], rows: { errorCode?: string }[], up: boolean) =>
  ({ ...runtime, networkEstablished: up, errorCode: runtime.errorCode ?? (up ? null : rows.find((row) => row.errorCode)?.errorCode ?? null) })
/** The error a bridge fails with: the slot's own, which is each bridge's, then the bridge's, then its being gone. */
type Failing = (bridge: string, own: string | undefined) => string | undefined

/** A slot as Go sends it: a listener's with a row to each bridge, and Network routing's with its status. */
export const slotOut = (s: State, slot: SlotView): SlotView => {
  const { ingress } = slot
  if (unsupportedRefusal(s.gateway.capabilities, ingress.kind)) return { ...closedOut(slot), ...(isSmartDns(ingress) && { smartDns: closedSmartDns(s, slot.exit, ingress) }) }
  const failing: Failing = (bridge, own) => slot.runtime.errorCode ?? own ?? (addressesOf(s, bridge).length === 0 ? "interface_down" : undefined)
  if (isListener(ingress)) {
    const endpoints = ingress.interfaces.map((bridge) => {
      const errorCode = failing(bridge, s.listeners.get(slot.id)?.[bridge])
      return { bridge, addresses: addressesOf(s, bridge), ready: errorCode === undefined, ...(errorCode !== undefined && { errorCode }) }
    })
    return { ...slot, runtime: lanRuntime(slot.runtime, endpoints, endpoints.some((row) => row.ready)), endpoints }
  }
  if (!isSmartDns(ingress)) return slot
  const smartDns = smartDnsStatus(s, slot, ingress, failing)
  return { ...slot, runtime: lanRuntime(slot.runtime, smartDns.bridges, smartDns.dnsReady), smartDns }
}

/** The ordinal LAN slot `id` was allocated, or the first free for one seeded without. */
const ordinalOf = (s: State, id: string) => {
  const has = s.ordinals.get(id)
  if (has !== undefined) return has
  const taken = new Set([...s.ordinals].filter(([other]) => s.slots.has(other)).map(([, ordinal]) => ordinal))
  const ordinal = ORDINALS.find((at) => !taken.has(at)) ?? ORDINALS[0]
  s.ordinals.set(id, ordinal)
  return ordinal
}
const PORT_BUSY = conflict("portBusy", "That LAN port is already assigned or reserved.")

/** Where slot `id` finds a place among the other LAN slots: its ordinal, or the refusal. */
const placeLan = (s: State, id: string, was: LanIngress | undefined, ingress: LanIngress): OrRefusal<{ ordinal: number }> => {
  const others = [...s.slots.values()].flatMap(({ id: other, ingress: held }) => (other !== id && (isListener(held) || isSmartDns(held)) ? [{ ingress: held, ordinal: ordinalOf(s, other) }] : []))
  const listeners = others.map((other) => other.ingress).filter(isListener)
  const routing = others.flatMap((other) => (isSmartDns(other.ingress) ? [{ ingress: other.ingress, ordinal: other.ordinal }] : []))
  const free = was ? [ordinalOf(s, id)] : ORDINALS.filter((ordinal) => !others.some((other) => other.ordinal === ordinal))
  let ordinal: number | undefined = free[0]
  if (isSmartDns(ingress)) {
    const peers = routing.map((other) => other.ingress).filter((other) => overlap(other, ingress))
    const has = (of: SmartDnsIngress, bridge: string) => of.whole?.includes(bridge) ?? false
    if (peers.some((other) => !ingress.allow.length || !other.allow.length || ingress.interfaces.some((bridge) => has(ingress, bridge) && has(other, bridge)))) {
      return { refusal: conflict("bridgeBusy", "A whole-network connection needs an exclusive LAN bridge.") }
    }
    const meets = (a: string, b: string) => {
      const [x, y] = [ipv4Prefix(a), ipv4Prefix(b)]
      return x !== null && y !== null && ipv4Overlaps(x, y)
    }
    const claims = (list: SmartDnsIngress, of: SmartDnsIngress) => list.interfaces.some((bridge) => has(of, bridge) && s.gateway.interfaces.some((at) => at.name === bridge && list.allow.some((a) => meets(a, at.prefix))))
    if (peers.some((other) => ingress.allow.some((a) => other.allow.some((b) => meets(a, b))) || claims(ingress, other) || claims(other, ingress))) {
      return { refusal: conflict("allowOverlap", "Allowed clients overlap another connection on this network.") }
    }
    if (listeners.some((other) => other.port === REJECT_PORT)) return { refusal: PORT_BUSY }
    ordinal = free.find((at) => !listeners.some((other) => holdsPort(ingress, at, other)))
    if (was && ordinal === undefined) return { refusal: PORT_BUSY }
  } else if (reservedPort(ingress) || routing.some((other) => holdsPort(other.ingress, other.ordinal, ingress)) || listeners.some((other) => clashes(ingress, other))) return { refusal: PORT_BUSY }
  return ordinal === undefined ? { refusal: refuse(409, "capacity", "slotsFull", "All LAN listener slots are taken.") } : { ordinal }
}

/** As Go's prepareLAN for slot `id`, its ingress `was` before (undefined for a new one), and the change as ingressChange read
 * it: the listener and its password, or the refusal. A password sent is a new one; none sent keeps the one it had for the same user.
 * Then it must validate, take bridges and a port no other LAN slot or service of the gateway's holds, find one of the 32 LAN places
 * free, and be on bridges the gateway has an address on, but for those it was on already. */
export const prepareLan = (s: State, id: string, was: LanIngress | undefined, { ingress, password: sent }: IngressChange<LanIngress>): OrRefusal<{ ingress: LanIngress; password: string | null; changed: boolean }> => {
  const keeps = ingress.kind === "proxy" && ingress.username !== "" && was?.kind === "proxy" && was.username === ingress.username
  const password = sent !== undefined ? sent : keeps ? s.passwords.get(id) ?? null : null
  const problem = listenerInvalid(ingress, password)
  if (problem) return { refusal: invalid("malformed", problem) }
  const place = placeLan(s, id, was, ingress)
  if (place.refusal) return { refusal: place.refusal }
  if (ingress.interfaces.some((name) => !was?.interfaces.includes(name) && addressesOf(s, name).length === 0)) return { refusal: conflict("interfaceDown", "That LAN network is no longer available.") }
  s.ordinals.set(id, place.ordinal)
  return { ingress, password, changed: sent !== undefined || JSON.stringify(ingress) !== JSON.stringify(was) }
}

/** `patch` over what the runtime reports of every bridge of Network routing, or of `bridge` alone. */
export const patchSmartDns = (s: State, id: string, patch: SmartDnsFacts, bridge?: string) => {
  const facts = s.smartDns.get(id)
  s.smartDns.set(id, bridge === undefined ? { ...facts, ...patch } : { ...facts, bridges: { ...facts?.bridges, [bridge]: { ...facts?.bridges?.[bridge], ...patch } } })
}
/** What the runtime reported of bridges a slot is no longer on goes with them, a check's answer included. */
export const forgetBridges = (s: State, id: string, kept: string[]) => {
  const left = <T>(rows: Record<string, T>) => Object.fromEntries(Object.entries(rows).filter(([bridge]) => kept.includes(bridge)))
  const facts = s.smartDns.get(id)
  if (facts?.bridges) s.smartDns.set(id, { ...facts, bridges: left(facts.bridges) })
  const faults = s.listeners.get(id)
  if (faults) s.listeners.set(id, left(faults))
}
/** Stores slot `id`'s proxy password, or forgets it for null. */
export const keepPassword = (s: State, id: string, password: string | null) => (password === null ? s.passwords.delete(id) : s.passwords.set(id, password))
