/** Who a Network connection takes on each of its networks: what other connections there already have, what is left, and this one's
 * share, picked network by network and stored as one allow list for all of them. */
import { allowsAll, ipv4Network, ipv4Text } from "../../shared/ipv4.ts"
import { count, listed } from "./format.ts"
import { t, tp } from "./i18n.ts"
import type { HostInterface, SlotId, SlotView } from "./schema.ts"
import { allowLabel, bridgeName, bridgeWhole, lanBridges, MAX_ALLOW, networkPeers, networksLabel, sortedAllow, type LanBridge, type SmartDns } from "./slots.ts"
import { has, join, minus, prefixesOf, runsOf, sizeOf, spanAt, spanOf, typedRange, within, type Run, type Span } from "./spans.ts"

/** The most network and entry pairs one connection holds (Go's MaxSmartDNSAllowPairs). */
const MAX_PAIRS = 256

/** What one connection has on one network: its ranges, and the clients picked one by one. */
export type Share = { readonly runs: readonly Run[]; readonly lone: readonly number[] }
export type Owner = Share & { readonly id: SlotId; readonly name: string }

/** A LAN network as its connections share it. A connection's range is a border; its single clients are only holes, so a few of them
 * never cut the free addresses up. */
export type Network = {
  readonly bridge: LanBridge; readonly name: string
  /** Its subnets, and the leading octets every address in them has, which its short notation leaves out. */
  readonly prefixes: readonly string[]; readonly boxes: readonly Span[]; readonly lead: number
  /** The other connection that has all of it. */
  readonly holder: string | null
  /** The other connections that have a part of it, or could: each names its clients, so this one must too. */
  readonly owners: readonly Owner[]; readonly shared: boolean
  readonly taken: readonly Span[]; readonly holes: readonly Span[]
  /** What lies between the others' ranges, holes and all. */
  readonly stretches: readonly Span[]
  readonly full: boolean
}

const spansOf = (cidrs: readonly string[]): Span[] => cidrs.flatMap((cidr) => spanOf(cidr) ?? [])
const lonely = (share: Share): Span[] => share.lone.map(spanAt)

/** How many leading octets the first and last address have in common, at most three. */
function leadOf(boxes: readonly Span[]): number {
  if (boxes.length === 0) return 3
  const [first, last] = [ipv4Text(boxes[0].from).split("."), ipv4Text(boxes.at(-1)!.to).split(".")]
  const differs = first.findIndex((octet, i) => octet !== last[i])
  return differs === -1 ? 3 : Math.min(3, differs)
}

const allOf = (boxes: readonly Span[]): Share => ({ runs: boxes.map((box) => ({ ...box, pieces: [box] })), lone: [] })

/** One connection's share of a bridge's `boxes`, its ranges read across the other connections' single clients. */
function shareOf({ ingress }: SmartDns, bridge: string, boxes: readonly Span[], others: readonly SmartDns[]): Share {
  if (bridgeWhole(ingress, bridge)) return allOf(boxes)
  return runsOf(within(spansOf(ingress.allow), boxes), others.flatMap((other) => lonely(runsOf(within(spansOf(other.ingress.allow), boxes), []))))
}

export function networkOn(slots: readonly SlotView[], bridge: LanBridge, except?: SlotId): Network {
  const prefixes = bridge.prefixes.flatMap((prefix) => ipv4Network(prefix) ?? [])
  const boxes = join(spansOf(prefixes))
  const all = networkPeers(slots, [bridge.name])
  const peers = all.filter((slot) => slot.id !== except)
  const holder = peers.find((slot) => slot.ingress.allow.length === 0)?.name ?? null
  const owners = peers.filter((slot) => slot.ingress.allow.length > 0)
    .map((slot) => ({ id: slot.id, name: slot.name, ...shareOf(slot, bridge.name, boxes, all.filter((other) => other !== slot)) }))
  const holes = join(owners.flatMap(lonely))
  const ranges = owners.flatMap((owner) => owner.runs.flatMap((run) => run.pieces))
  const taken = join([...ranges, ...holes])
  const stretches = minus(boxes, ranges).filter((s) => minus([s], holes).length > 0)
  return {
    bridge, name: bridge.network ?? bridge.name, prefixes, boxes, lead: leadOf(boxes), holder, owners, shared: owners.length > 0, taken, holes, stretches,
    full: holder !== null || (boxes.length > 0 && stretches.length === 0),
  }
}

/** The networks Network routing can still take a part of. */
export const freeBridges = (slots: readonly SlotView[], host: readonly HostInterface[]): LanBridge[] =>
  lanBridges(host).filter((bridge) => !networkOn(slots, bridge).full)

/* ---------------------------------------------------------------- addresses in words */

type Notation = Pick<Network, "lead">
/** A span, with its pieces where others have some of it. */
type Ranged = Span & { readonly pieces?: readonly Span[] }
/** An address by the octets its network leaves open: ".51" in a /24, ".3.0" in a /22. */
export const shortAddress = (address: number, { lead }: Notation): string => (lead === 0 ? ipv4Text(address) : `.${ipv4Text(address).split(".").slice(lead).join(".")}`)
const ends = (from: string, { to }: Span, net: Notation) => `${from}–${shortAddress(to, net)}`
/** ".51–.99", and with everyone else's holes in it ".0–.255 (excl. 4)", which no one reads as the whole network. */
const holed = (words: string, span: Ranged) => {
  const out = span.pieces ? sizeOf([span]) - sizeOf(span.pieces) : 0
  return out > 0 ? t("scope.except", { range: words, n: count(out) }) : words
}
export const shortRange = (span: Ranged, net: Notation): string => holed(span.from === span.to ? shortAddress(span.from, net) : ends(shortAddress(span.from, net), span, net), span)
/** "192.168.1.51–.99". */
export const fullRange = (span: Ranged, net: Notation): string => holed(span.from === span.to ? ipv4Text(span.from) : ends(ipv4Text(span.from), span, net), span)

/** A range or a client as text to edit, which `readTyped` reads back as it is: the short form where a network's one subnet completes
 * it, "51-99" or "2.0-3.255". */
export function editText({ from, to }: Span, { boxes, lead }: Pick<Network, "boxes" | "lead">): string {
  if (from === to) return ipv4Text(from)
  const end = (address: number) => (boxes.length === 1 && lead >= 2 ? shortAddress(address, { lead }).slice(1) : ipv4Text(address))
  return `${end(from)}-${end(to)}`
}

/** A share in a few words: ".10–.50", "4 devices", ".51–.99 + 2 devices", ".0–.9, .51–.99" or ".0–.9, 3 more ranges". */
export function shareWords({ runs, lone }: Share, net: Notation): string {
  const ranges = runs.length > 2 ? [shortRange(runs[0], net), tp("scope.moreRanges", runs.length - 1)] : runs.map((run) => shortRange(run, net))
  return [...(ranges.length ? [ranges.join(", ")] : []), ...(lone.length || !ranges.length ? [tp("scope.devices", lone.length)] : [])].join(" + ")
}

/** What a connection has of its networks, for its tile: in short for its scope line, and network by network for that line's card. */
export function tileShares(slot: SmartDns, slots: readonly SlotView[], host: readonly HostInterface[]): { words: string; clients: ReadonlyMap<string, string> } {
  const { id, ingress } = slot
  const { interfaces, allow } = ingress
  const clients = new Map<string, string>()
  if (allow.length === 0) return { words: networksLabel(host, interfaces), clients }
  const nets = chosenNetworks(interfaces, { slots, host, except: id })
  const own = nets.map((net) => {
    const share = shareOf(slot, net.bridge.name, net.boxes, networkPeers(slots, [net.bridge.name], id))
    const whole = minus(net.boxes, share.runs.flatMap((run) => run.pieces)).length === 0
    return { net, share, whole, none: share.runs.length + share.lone.length === 0 }
  })
  const outside = outsideOf(allow, nets)
  for (const { net, share, whole, none } of own) {
    if (!whole) clients.set(net.bridge.name, none ? tp("scope.devices", 0) : [...share.runs, ...share.lone.map(spanAt)].map((span, i) => (i === 0 ? fullRange : shortRange)(span, net)).join(", "))
  }
  /* A whole one is still taken while the gateway has no subnet for it. */
  const lost = interfaces.filter((bridge) => bridgeWhole(ingress, bridge) && !nets.some((net) => net.bridge.name === bridge)).map((bridge) => bridgeName(host, bridge))
  if (interfaces.length === 1 && (lost.length === 1 || own[0]?.whole)) return { words: networksLabel(host, interfaces), clients }
  const named = own.map(({ net, share, whole, none }) => (whole || (none && outside.length > 0) ? net.name : `${net.name} ${shareWords(share, net)}`))
  return { words: [...named, ...lost, ...outside].join(", "), clients }
}

/* ---------------------------------------------------------------- a share per network, and the one list that stores them */

/** A draft of who a connection takes: its networks, which of them are whole, and every entry that names a part. One picked with no one
 * taken on it yet is among them too, and can't be stored so (`takesNothing`). The lists are sorted, so a draft that ends where it began
 * is the stored one. */
export type Scope = { readonly interfaces: readonly string[]; readonly whole: readonly string[]; readonly entries: readonly string[] }
export const NO_ONE: Scope = { interfaces: [], whole: [], entries: [] }

/** The most entries a draft's list holds: a listener's most, and no more pairs of an entry and a network it narrows than the daemon
 * takes. */
export const entryLimit = ({ interfaces, whole }: Pick<Scope, "interfaces" | "whole">): number => Math.min(MAX_ALLOW, Math.floor(MAX_PAIRS / Math.max(1, interfaces.length - whole.length)))

type On = { slots: readonly SlotView[]; host: readonly HostInterface[]; except?: SlotId }

/** Every LAN network the gateway has now, in the host's order. */
export const lanNetworks = ({ slots, host, except }: On): Network[] => lanBridges(host).map((bridge) => networkOn(slots, bridge, except))
/** The chosen networks that have a subnet. One the gateway lost has nothing to say. */
export const chosenNetworks = (interfaces: readonly string[], on: On): Network[] => lanNetworks(on).filter((net) => interfaces.includes(net.bridge.name) && net.boxes.length > 0)

const inside = (cidr: string, { boxes }: Pick<Network, "boxes">) => { const span = spanOf(cidr); return span !== null && boxes.some((box) => span.from >= box.from && span.to <= box.to) }
export const isChosen = (scope: Scope, { bridge }: Pick<Network, "bridge">): boolean => scope.interfaces.includes(bridge.name)
export const isWhole = (scope: Scope, bridge: string): boolean => scope.whole.includes(bridge)
/** The entries on one network, and those on none of these, such as a subnet behind another router. */
export const entriesOn = (entries: readonly string[], net: Pick<Network, "boxes">): string[] => entries.filter((cidr) => inside(cidr, net))
export const outsideOf = (entries: readonly string[], nets: readonly Network[]): string[] => entries.filter((cidr) => !nets.some((net) => inside(cidr, net)))

/** Whether a draft has everyone on a network, so its IPv6 too: by the network, or by entries that cover it. */
export const takesAll = (scope: Scope, { bridge, prefixes }: Network): boolean => isWhole(scope, bridge.name) || (scope.entries.length > 0 && allowsAll(scope.entries, prefixes))

/** Whether a draft has no entry for a network that needs one. Stored so, its empty list would take everyone there. */
export const namesNoOne = ({ interfaces, whole, entries }: Scope): boolean => entries.length === 0 && whole.length < interfaces.length

/** A draft as it is stored. An empty list is everyone on every network, which names none of them. */
export const storedScope = ({ interfaces, whole, entries }: Scope): { interfaces: string[]; allow: string[]; whole?: string[] } =>
  ({ interfaces: [...interfaces], allow: [...entries], ...(entries.length > 0 && whole.length > 0 && { whole: [...whole] }) })

/** The draft a stored list is. One written before networks could be whole beside a list names a network's subnets instead: it is whole
 * too, but with nothing else in the list its owner chose the subnet itself. */
export function scopeOf({ interfaces, allow, whole }: { interfaces: readonly string[]; allow: readonly string[]; whole?: readonly string[] }, on: On): Scope {
  const scope = (taken: readonly string[], entries: readonly string[]): Scope => ({ interfaces: interfaces.toSorted(), whole: taken.toSorted(), entries: sortedAllow(entries) })
  if (allow.length === 0 || whole) return scope(allow.length === 0 ? interfaces : whole!, allow)
  const named = chosenNetworks(interfaces, on).filter((net) => !net.shared && net.prefixes.every((prefix) => allow.includes(prefix)))
  const subnets = named.flatMap((net) => net.prefixes)
  const entries = allow.filter((cidr) => !subnets.includes(cidr))
  return entries.length === 0 ? scope([], allow) : scope(named.map((net) => net.bridge.name), entries)
}

/** This connection's entries on a network as ranges and single clients, which is how its chips draw them. */
export const ownShare = (scope: Scope, net: Network): Share => runsOf(spansOf(entriesOn(scope.entries, net)), net.holes)
const NOTHING: Share = { runs: [], lone: [] }
/** All a draft takes of a network: every address of a whole one, and what a wider entry, which is no one network's, has of it. */
export const coverOf = (scope: Scope, net: Network): Share =>
  (!isChosen(scope, net) ? NOTHING : isWhole(scope, net.bridge.name) ? allOf(net.boxes) : runsOf(within(spansOf(scope.entries), net.boxes), net.holes))
export const spansIn = ({ runs, lone }: Share): Span[] => join([...runs.flatMap((run) => run.pieces), ...lone.map(spanAt)])

/** Whether a draft is on a network and has no one there, nor a subnet elsewhere that the network could bring. */
export const takesNothing = (scope: Scope, net: Network, nets: readonly Network[]): boolean =>
  isChosen(scope, net) && !isWhole(scope, net.bridge.name) && spansIn(coverOf(scope, net)).length === 0 && outsideOf(scope.entries, nets.filter((at) => isChosen(scope, at))).length === 0

/** Why a draft can't have what it has of a network: another connection has all of it, or some of the same clients. A whole one can
 * stand beside another's clients behind a router there, but not where an empty list is what takes it. */
export function clashOf(scope: Scope, net: Network): "held" | "overlap" | null {
  if (!isChosen(scope, net)) return null
  if (net.holder !== null) return "held"
  return (isWhole(scope, net.bridge.name) ? net.taken.length > 0 || (net.shared && scope.entries.length === 0) : within(spansIn(coverOf(scope, net)), net.taken).length > 0) ? "overlap" : null
}

const without = (scope: Scope, bridge: string) => scope.whole.filter((name) => name !== bridge)
const joined = (scope: Scope, { bridge }: Network): string[] => [...new Set([...scope.interfaces, bridge.name])].toSorted()

/** The draft on `net` with these entries. */
const put = (scope: Scope, net: Network, entries: readonly string[]): Scope => ({ interfaces: joined(scope, net), whole: scope.whole, entries: sortedAllow(entries) })

const single = (address: number) => `${ipv4Text(address)}/32`
const written = (ranges: readonly Span[], lone: readonly number[]): string[] => {
  const wide = join(ranges)
  return [...wide.flatMap(prefixesOf), ...lone.filter((at) => !has(wide, at)).map(single)]
}

const part = (scope: Scope, net: Network): Scope => ({ ...scope, whole: without(scope, net.bridge.name) })

/** The draft with what no one else has of `spans` on this network, which a whole one is narrowed to. A single address stays a client
 * of its own. */
export function take(scope: Scope, net: Network, spans: readonly Span[]): Scope {
  const { runs, lone } = isWhole(scope, net.bridge.name) ? { runs: [], lone: [] } : ownShare(scope, net)
  const free = minus(within(spans.filter((s) => s.to > s.from), net.boxes), net.taken)
  const singles = spans.filter((s) => s.from === s.to && has(net.boxes, s.from) && !has(net.taken, s.from)).map((s) => s.from)
  return put(part(scope, net), net, [...outsideOf(scope.entries, [net]), ...written([...runs.flatMap((run) => run.pieces), ...free], [...lone, ...singles])])
}

/** The draft without `spans` of this network. A wider entry that has some of them keeps the rest. */
export function drop(scope: Scope, net: Network, spans: readonly Span[]): Scope {
  const { runs, lone } = isWhole(scope, net.bridge.name) ? coverOf(scope, net) : ownShare(scope, net)
  const others = outsideOf(scope.entries, [net]).flatMap((cidr) => { const span = spanOf(cidr)!; return within([span], spans).length > 0 ? minus([span], spans).flatMap(prefixesOf) : [cidr] })
  return put(part(scope, net), net, [...others, ...written(minus(runs.flatMap((run) => run.pieces), spans), lone.filter((at) => !has(spans, at)))])
}

/** The draft with all of a network, in place of any part of it. */
export const takeWhole = (scope: Scope, net: Network): Scope =>
  ({ interfaces: joined(scope, net), whole: [...new Set([...scope.whole, net.bridge.name])].toSorted(), entries: outsideOf(scope.entries, [net]) })

/** The draft on a network picked for it: all its clients, or none yet where others share it, whose rest is the reader's to divide. */
export const pick = (scope: Scope, net: Network): Scope => (net.shared ? { ...scope, interfaces: joined(scope, net) } : takeWhole(scope, net))

/** The draft off a network the gateway lost. With no network left, nothing brings the entries either. */
export const leave = (scope: Scope, bridge: string): Scope => {
  const interfaces = scope.interfaces.filter((name) => name !== bridge)
  return interfaces.length === 0 ? NO_ONE : { interfaces, whole: without(scope, bridge), entries: scope.entries }
}

/** The draft off a network, with none of its own entries. A wider one is no one network's and stays while another brings it. */
export const untake = (scope: Scope, net: Network): Scope => leave({ ...scope, entries: outsideOf(scope.entries, [net]) }, net.bridge.name)

/** Whether no one else has a part of a network, so that with nothing picked on it a draft can have all of it. */
const isFree = (net: Network) => !net.shared && !net.full

/** The draft without `spans`, as a chip, a ticked client or a part of the bar lets them go. With the last of them gone it has all of a
 * network to itself again, and stays on a shared one with no one taken. */
export function release(scope: Scope, net: Network, spans: readonly Span[]): Scope {
  const next = drop(scope, net, spans)
  const { runs, lone } = ownShare(next, net)
  return runs.length + lone.length === 0 && isFree(net) ? takeWhole(scope, net) : next
}

/** The draft without an entry that is no one network's. A network that only it narrowed is taken whole again. */
export function dropEntry(scope: Scope, cidr: string, nets: readonly Network[]): Scope {
  const next = { ...scope, entries: scope.entries.filter((entry) => entry !== cidr) }
  return nets.filter((net) => isFree(net) && takesNothing(next, net, nets) && !takesNothing(scope, net, nets)).reduce(takeWhole, next)
}

/** Entries that reach past a network, which its clients bring. What of them a whole one already has is not named twice. */
export const takeOutside = (scope: Scope, net: Network, cidrs: readonly string[]): Scope => {
  return put(scope, net, [...scope.entries, ...(isWhole(scope, net.bridge.name) ? outsideOf(cidrs, [net]) : cidrs)])
}

const alike = (a: readonly Span[], b: readonly Span[]) => minus(a, b).length === 0 && minus(b, a).length === 0

/** A draft written as `stored` was wherever it takes the same addresses, so a client let go and taken back out of a range changes
 * nothing: the stored prefixes it fills again stand for its single addresses. */
export function asStored(next: Scope, stored: Scope | undefined, nets: readonly Network[]): Scope {
  if (!stored) return next
  if (alike(spansOf(next.entries), spansOf(stored.entries))) return { ...next, entries: stored.entries }
  let entries = next.entries
  for (const net of nets) {
    const [was, own] = [entriesOn(stored.entries, net), entriesOn(entries, net)]
    const [before, now] = [spansOf(was), spansOf(own)]
    const refilled = before.filter((s) => s.to > s.from && minus([s], now).length === 0)
    const again = own.length > 0 && alike(before, now) ? was
      : refilled.length > 0 ? written([...now.filter((s) => s.to > s.from), ...refilled], now.filter((s) => s.from === s.to).map((s) => s.from)) : own
    entries = [...entries.filter((cidr) => !own.includes(cidr)), ...again]
  }
  return { ...next, entries: sortedAllow(entries) }
}

/** What no one has once this connection has its share: the stretches between ranges, others' single clients and all, and the
 * addresses in them. */
export function unassigned(net: Network, scope: Scope): { rest: Span[]; free: Span[] } {
  /* A network taken whole before another connection came to it has all of it to pick from again. */
  const share = isWhole(scope, net.bridge.name) ? NOTHING : coverOf(scope, net)
  const cut = [...net.taken, ...spansIn(share)]
  const left = (s: Span) => minus([s], cut)
  const rest = minus(net.stretches, share.runs.flatMap((run) => run.pieces)).filter((s) => left(s).length > 0)
  return { rest, free: rest.flatMap(left) }
}

/** A subnet from its first address to its last, each part with whose it is. A connection's range is one part to each piece of it, and
 * its single clients one each; `of` is all of what a part is of. */
export type Part = Span & ({ readonly whose: "free" } | { readonly whose: "mine"; readonly of: Ranged } | { readonly whose: "taken"; readonly of: Ranged; readonly owner: number })
export function partsOf(net: Network, scope: Scope, box: Span): Part[] {
  const cover = coverOf(scope, net)
  const each = ({ runs, lone }: Share) => [...runs.flatMap((of) => within(of.pieces, [box]).map((s) => ({ ...s, of }))), ...within(lone.map(spanAt), [box]).map((s) => ({ ...s, of: s }))]
  return [
    ...minus([box], [...net.taken, ...spansIn(cover)]).map((s) => ({ ...s, whose: "free" as const })),
    ...net.owners.flatMap((owner, i) => each(owner).map((s) => ({ ...s, whose: "taken" as const, owner: i }))),
    ...each(cover).map((s) => ({ ...s, whose: "mine" as const })),
  ].toSorted((a, b) => a.from - b.from)
}

/* ---------------------------------------------------------------- what a reader types into a network's client list */

export const overWords = (n: number, limit: number): string => t("scope.over", { n: count(n), limit })

/** Why a changed draft can't be taken: its list would be longer than it may be, and longer than it is. */
export function refusedAt(next: Scope, now: Scope): string | null {
  const [n, limit] = [next.entries.length, entryLimit(next)]
  return n > limit && n > now.entries.length ? overWords(n, limit) : null
}

export type Typed =
  /** Words to search by, or the first half of a range. */
  | { kind: "words" } | { kind: "half" }
  /** Addresses on this network: what of them can be added, whether this connection has all of that, whether a whole network narrows to
   * them, and what stays with whom. */
  | { kind: "here"; span: Span; free: Span[]; have: boolean; only: boolean; keeps: { name: string; n: number }[] }
  /** Addresses that can't be added, and why. */
  | { kind: "refused"; words: string }
  /** Addresses that are not all on this network, and on no other, such as a subnet behind another router. */
  | { kind: "outside"; span: Span; cidrs: string[]; have: boolean; label: string }

/** An address, a prefix or a range typed for a network, whose first octets a range may leave out. */
function typedSpan(text: string, { boxes }: Network): Span | null {
  const cidr = ipv4Network(text.trim())
  if (cidr !== null) return spanOf(cidr)
  const read = boxes.flatMap((box) => typedRange(text, box.from) ?? [])
  return read.find((span) => within([span], boxes).length > 0) ?? read[0] ?? null
}

/** What reaches past the network is taken as it was written or not at all, never cut down to the network. */
function readPast(typed: Span, here: readonly Span[], net: Network, scope: Scope, nets: readonly Network[]): Typed {
  const cidrs = prefixesOf(typed)
  const label = cidrs.length === 1 ? allowLabel(cidrs[0]) : fullRange(typed, { lead: typed.from >>> 8 === typed.to >>> 8 ? 3 : 0 })
  const other = nets.find((at) => at.bridge.name !== net.bridge.name && within([typed], at.boxes).length > 0)
  if (other) return { kind: "refused", words: t(minus([typed], other.boxes).length === 0 ? "scope.elsewhere" : "scope.reaches", { range: label, network: other.name }) }
  const theirs = net.owners.filter((owner) => within(spansIn(owner), here).length > 0)
  if (theirs.length > 0) return { kind: "refused", words: t("scope.partly", { range: label, name: listed(theirs.map((owner) => owner.name)) }) }
  const whole = isWhole(scope, net.bridge.name)
  return { kind: "outside", span: typed, cidrs, have: cidrs.every((cidr) => scope.entries.includes(cidr) || (whole && inside(cidr, net))), label }
}

export function readTyped(text: string, net: Network, scope: Scope, nets: readonly Network[]): Typed {
  const typed = typedSpan(text, net)
  if (typed === null) return /^[\d.]+\s*[-–—]\s*[\d.]*$/.test(text.trim()) ? { kind: "half" } : { kind: "words" }
  const here = within([typed], net.boxes)
  if (sizeOf(here) < sizeOf([typed])) return readPast(typed, here, net, scope, nets)
  const free = minus(here, net.taken)
  const keeps = net.owners.flatMap((owner) => { const n = sizeOf(within(spansIn(owner), here)); return n > 0 ? [{ name: owner.name, n, owner }] : [] })
  if (free.length === 0) {
    const range = fullRange(typed, net)
    const claim = keeps.length === 1 ? keeps[0].owner.runs.find((run) => run.from <= typed.from && run.to >= typed.to && sizeOf([run]) > sizeOf([typed])) : undefined
    return { kind: "refused", words: claim ? t("scope.inRange", { range, name: keeps[0].name, claim: fullRange(claim, net) }) : t("scope.in", { range, name: listed(keeps.map((k) => k.name)) }) }
  }
  const only = isWhole(scope, net.bridge.name) && minus(net.boxes, here).length > 0
  return { kind: "here", span: typed, free, only, have: !only && minus(free, spansIn(coverOf(scope, net))).length === 0, keeps: keeps.map(({ name, n }) => ({ name, n })) }
}

/** Several entries at once, as pasted. Each is added only as written: one that would widen or be cut, that another connection has a
 * part of, or that the list has no room for stays in the search with why. */
export function takeBatch(text: string, scope: Scope, net: Network, { nets, stored }: { nets: readonly Network[]; stored?: Scope }): { scope: Scope; left: string[]; why: string | null } {
  const left: string[] = []
  const why = new Set<string>()
  let next = scope
  const refuse = (raw: string, words: string) => { left.push(raw); why.add(words) }
  for (const raw of text.replace(/\s*[-–—]\s*/g, "-").split(/[\s,;]+/).filter(Boolean)) {
    if (raw.includes("/") && ipv4Network(raw) !== null && ipv4Network(raw) !== raw) { refuse(raw, t("allow.unmasked")); continue }
    const typed = readTyped(raw, net, next, nets)
    if (typed.kind === "words" || typed.kind === "half") refuse(raw, t("allow.invalid"))
    else if (typed.kind === "refused") refuse(raw, typed.words)
    else if (typed.kind === "here" && typed.keeps.length > 0) refuse(raw, t("refusal.allowOverlap"))
    else if (!typed.have) {
      const added = asStored(typed.kind === "outside" ? takeOutside(next, net, typed.cidrs) : take(next, net, [typed.span]), stored, nets)
      const over = refusedAt(added, next)
      if (over === null) next = added
      else refuse(raw, over)
    }
  }
  return { scope: next, left, why: why.size > 0 ? [...why].join(" · ") : null }
}
