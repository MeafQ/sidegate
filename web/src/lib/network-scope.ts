/** Who a Network connection takes on each of its networks: what other connections there already have, what is left, and this one's
 * share, drawn network by network and stored as one allow list for all of them. */
import { ipv4Network, ipv4Text } from "../../shared/ipv4.ts"
import { count, listed } from "./format.ts"
import { t, tp } from "./i18n.ts"
import type { HostInterface, SlotId, SlotView } from "./schema.ts"
import { allowLabel, bridgeChoices, lanBridges, MAX_ALLOW, networkPeers, networksLabel, sortedAllow, type LanBridge, type SmartDns } from "./slots.ts"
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

/** One connection's share of `boxes`, its ranges read across the other connections' single clients. */
function shareOf(allow: readonly string[], boxes: readonly Span[], others: readonly SmartDns[]): Share {
  return runsOf(within(spansOf(allow), boxes), others.flatMap((other) => lonely(runsOf(within(spansOf(other.ingress.allow), boxes), []))))
}

export function networkOn(slots: readonly SlotView[], bridge: LanBridge, except?: SlotId): Network {
  const prefixes = bridge.prefixes.flatMap((prefix) => ipv4Network(prefix) ?? [])
  const boxes = join(spansOf(prefixes))
  const all = networkPeers(slots, [bridge.name])
  const peers = all.filter((slot) => slot.id !== except)
  const holder = peers.find((slot) => slot.ingress.allow.length === 0)?.name ?? null
  const owners = peers.filter((slot) => slot.ingress.allow.length > 0)
    .map((slot) => ({ id: slot.id, name: slot.name, ...shareOf(slot.ingress.allow, boxes, all.filter((other) => other !== slot)) }))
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
/** An address by the octets its network leaves open: ".51" in a /24, ".3.0" in a /22. */
export const shortAddress = (address: number, { lead }: Notation): string => (lead === 0 ? ipv4Text(address) : `.${ipv4Text(address).split(".").slice(lead).join(".")}`)
const ends = (from: string, { to }: Span, net: Notation) => `${from}–${shortAddress(to, net)}`
/** ".51–.99", and with everyone else's holes in it ".0–.255 (excl. 4)", which no one reads as the whole network. */
const holed = (words: string, span: Span | Run) => {
  const out = "pieces" in span ? sizeOf([span]) - sizeOf(span.pieces) : 0
  return out > 0 ? t("scope.except", { range: words, n: count(out) }) : words
}
export const shortRange = (span: Span | Run, net: Notation): string => holed(span.from === span.to ? shortAddress(span.from, net) : ends(shortAddress(span.from, net), span, net), span)
/** "192.168.1.51–.99". */
export const fullRange = (span: Span | Run, net: Notation): string => holed(span.from === span.to ? ipv4Text(span.from) : ends(ipv4Text(span.from), span, net), span)

/** A share in a few words: ".10–.50", "4 devices", ".51–.99 + 2 devices", ".0–.9, .51–.99" or ".0–.9, 3 more ranges". */
export function shareWords({ runs, lone }: Share, net: Notation): string {
  const ranges = runs.length > 2 ? [shortRange(runs[0], net), tp("scope.moreRanges", runs.length - 1)] : runs.map((run) => shortRange(run, net))
  return [...(ranges.length ? [ranges.join(", ")] : []), ...(lone.length || !ranges.length ? [tp("scope.devices", lone.length)] : [])].join(" + ")
}

/** Whose part is whose, on one line: "Office .10–.50 · Streaming .128–.255". */
export const ownersWords = (net: Network): string => net.owners.map((owner) => `${owner.name} ${shareWords(owner, net)}`).join(" · ")

/** What a picker row says of a network: "Free", "Shared", or "Full · Cameras". */
export function statusWords({ holder, owners, shared, full }: Network): string {
  if (!full) return t(shared ? "scope.shared" : "scope.isFree")
  const name = holder ?? (owners.length === 1 ? owners[0].name : null)
  return name === null ? t("scope.full") : t("scope.fullBy", { name })
}

/** What a connection has of its networks, for its tile: in short for its scope line, and network by network for that line's card. */
export function tileShares({ id, ingress: { interfaces, allow } }: SmartDns, slots: readonly SlotView[], host: readonly HostInterface[]): { words: string; clients: ReadonlyMap<string, string> } {
  const clients = new Map<string, string>()
  if (allow.length === 0) return { words: networksLabel(host, interfaces), clients }
  const nets = chosenNetworks(interfaces, { slots, host, except: id })
  const own = nets.map((net) => {
    const share = shareOf(allow, net.boxes, networkPeers(slots, [net.bridge.name], id))
    const whole = minus(net.boxes, share.runs.flatMap((run) => run.pieces)).length === 0
    return { net, share, whole, none: share.runs.length + share.lone.length === 0 }
  })
  const outside = outsideOf(allow, nets)
  for (const { net, share, whole, none } of own) {
    if (!whole) clients.set(net.bridge.name, none ? tp("scope.devices", 0) : [...share.runs, ...share.lone.map(spanAt)].map((span, i) => (i === 0 ? fullRange : shortRange)(span, net)).join(", "))
  }
  if (nets.length === 1 && own[0].whole) return { words: networksLabel(host, interfaces), clients }
  const named = own.map(({ net, share, whole, none }) => (whole || (none && outside.length > 0) ? net.name : `${net.name} ${shareWords(share, net)}`))
  return { words: [...named, ...outside].join(", "), clients }
}

/* ---------------------------------------------------------------- a share per network, and the one list that stores them */

/** The most entries a list over this many networks holds: a listener's most, and no more bridge and entry pairs than the daemon takes. */
export const entryLimit = (networks: number): number => Math.min(MAX_ALLOW, Math.floor(MAX_PAIRS / Math.max(1, networks)))

/** A draft of who a connection takes: the networks in Selected, and every entry it names but a whole network's own subnets. Both
 * are sorted, so a draft that ends where it began is the stored one. */
export type Scope = { readonly picked: readonly string[]; readonly entries: readonly string[] }
export const EVERYONE: Scope = { picked: [], entries: [] }

type On = { slots: readonly SlotView[]; host: readonly HostInterface[]; except?: SlotId }

/** The chosen networks that have a subnet, in the host's order. One the gateway lost has nothing to say. */
export const chosenNetworks = (interfaces: readonly string[], { slots, host, except }: On): Network[] =>
  bridgeChoices(host, []).filter((bridge) => interfaces.includes(bridge.name)).map((bridge) => networkOn(slots, bridge, except)).filter((net) => net.boxes.length > 0)

const inside = (cidr: string, { boxes }: Pick<Network, "boxes">) => { const span = spanOf(cidr); return span !== null && boxes.some((box) => span.from >= box.from && span.to <= box.to) }
/** A shared network is Selected whatever the draft says. */
export const isPicked = (net: Network, scope: Scope): boolean => net.shared || scope.picked.includes(net.bridge.name)
/** The entries on one network, and those on none of the chosen ones, such as a subnet behind another router. */
export const entriesOn = (entries: readonly string[], net: Pick<Network, "boxes">): string[] => entries.filter((cidr) => inside(cidr, net))
export const outsideOf = (entries: readonly string[], nets: readonly Network[]): string[] => entries.filter((cidr) => !nets.some((net) => inside(cidr, net)))

/** The allow list a draft is stored as: empty while every network is whole, else each whole one by its subnets beside the entries. */
export function allowOf(scope: Scope, nets: readonly Network[]): string[] {
  const whole = nets.filter((net) => !isPicked(net, scope))
  return whole.length === nets.length && scope.entries.length === 0 ? [] : sortedAllow([...whole.flatMap((net) => net.prefixes), ...scope.entries])
}

/** The draft a stored list is. A network named by its subnets beside something else is whole; with nothing else in the list, its
 * owner chose the subnet itself. */
export function scopeOf({ interfaces, allow }: { interfaces: readonly string[]; allow: readonly string[] }, on: On): Scope {
  if (allow.length === 0) return EVERYONE
  const named = chosenNetworks(interfaces, on).filter((net) => !net.shared && net.prefixes.every((prefix) => allow.includes(prefix)))
  const subnets = named.flatMap((net) => net.prefixes)
  const whole = allow.every((cidr) => subnets.includes(cidr)) ? [] : named
  return {
    picked: interfaces.filter((bridge) => !whole.some((net) => net.bridge.name === bridge)).toSorted(),
    entries: sortedAllow(allow.filter((cidr) => !whole.some((net) => net.prefixes.includes(cidr)))),
  }
}

/** The networks in Selected with no one selected. A list with entries elsewhere still says who it takes. */
export const emptyNetworks = (scope: Scope, nets: readonly Network[]): Network[] =>
  outsideOf(scope.entries, nets).length > 0 ? [] : nets.filter((net) => isPicked(net, scope) && entriesOn(scope.entries, net).length === 0)

/** This connection's share of a network, as its chips draw it. */
export const ownShare = (scope: Scope, net: Network): Share => runsOf(spansOf(entriesOn(scope.entries, net)), net.holes)
export const spansIn = ({ runs, lone }: Share): Span[] => join([...runs.flatMap((run) => run.pieces), ...lone.map(spanAt)])

const store = (scope: Scope, net: Network, ranges: readonly Span[], lone: readonly number[]): Scope => {
  const wide = join(ranges)
  const own = entriesOn(scope.entries, net)
  return {
    picked: [...new Set([...scope.picked, net.bridge.name])].toSorted(),
    entries: sortedAllow([...scope.entries.filter((cidr) => !own.includes(cidr)), ...wide.flatMap(prefixesOf), ...lone.filter((at) => !has(wide, at)).map((at) => `${ipv4Text(at)}/32`)]),
  }
}

/** The draft with what no one else has of `spans` on this network. A single address stays a client of its own. */
export function take(scope: Scope, net: Network, spans: readonly Span[]): Scope {
  const { runs, lone } = ownShare(scope, net)
  const free = minus(within(spans.filter((s) => s.to > s.from), net.boxes), net.taken)
  const single = spans.filter((s) => s.from === s.to && has(net.boxes, s.from) && !has(net.taken, s.from)).map((s) => s.from)
  return store(scope, net, [...runs.flatMap((run) => run.pieces), ...free], [...lone, ...single])
}

export function drop(scope: Scope, net: Network, spans: readonly Span[]): Scope {
  const { runs, lone } = ownShare(scope, net)
  return store(scope, net, minus(runs.flatMap((run) => run.pieces), spans), lone.filter((at) => !has(spans, at)))
}

/** At most three stretches are offered by themselves, and none too small to plan with: everyone else has them all. */
const MOST = 3
const LEAST = 8
const wideEnough = (stretches: readonly Span[], free: (s: Span) => Span[]) => stretches.filter((s) => sizeOf(free(s)) >= LEAST)

/** The free stretches a network's row opens up: each wide one, then all of them as one where some are small, or that one alone where
 * they are many. */
export function stretchRows(net: Network): { span: Span | null; stretches: readonly Span[] }[] {
  const wide = wideEnough(net.stretches, (s) => minus([s], net.taken))
  const every = { span: null, stretches: net.stretches }
  if (net.stretches.length < 2 || wide.length === 0 || wide.length > MOST) return [every]
  return [...wide.map((span) => ({ span, stretches: [span] })), ...(wide.length < net.stretches.length ? [every] : [])]
}

/** What is still free once this connection has its share: the widest stretches in their order, and everyone else. */
export function freeStretches(net: Network, share: Share): { offered: Span[]; rest: Span[]; free: Span[] } {
  const mine = share.runs.flatMap((run) => run.pieces)
  const cut = [...net.taken, ...spansIn(share)]
  const left = (s: Span) => minus([s], cut)
  const rest = minus(net.stretches, mine).filter((s) => left(s).length > 0)
  const offered = rest.length < 2 ? [] : wideEnough(rest, left).toSorted((a, b) => sizeOf([b]) - sizeOf([a])).slice(0, MOST).toSorted((a, b) => a.from - b.from)
  return { offered, rest, free: rest.flatMap(left) }
}

/* ---------------------------------------------------------------- what a reader types into a network's client list */

export const overWords = (n: number, limit: number): string => t("scope.over", { n: count(n), limit })

/** Why a changed draft can't be taken: its list would be longer than it may be, and longer than it is. */
export function refusedAt(next: Scope, now: Scope, nets: readonly Network[], limit: number): string | null {
  const n = allowOf(next, nets).length
  return n > limit && n > allowOf(now, nets).length ? overWords(n, limit) : null
}

export type Typed =
  /** Words to search by, or the first half of a range. */
  | { kind: "words" } | { kind: "half" }
  /** Addresses on this network: what of them can be added, whether this connection has all of that, and what stays with whom. */
  | { kind: "here"; span: Span; free: Span[]; have: boolean; keeps: { name: string; n: number }[] }
  /** Addresses that can't be added, and why. */
  | { kind: "refused"; words: string }
  /** Addresses on none of the gateway's networks, such as a subnet behind another router. */
  | { kind: "outside"; cidrs: string[]; have: boolean; label: string }

/** An address, a prefix or a range typed for a network, whose first octets a range may leave out. */
function typedSpan(text: string, { boxes }: Network): Span | null {
  const cidr = ipv4Network(text.trim())
  if (cidr !== null) return spanOf(cidr)
  const read = boxes.flatMap((box) => typedRange(text, box.from) ?? [])
  return read.find((span) => within([span], boxes).length > 0) ?? read[0] ?? null
}

export function readTyped(text: string, net: Network, scope: Scope, host: readonly HostInterface[]): Typed {
  const typed = typedSpan(text, net)
  if (typed === null) return /^[\d.]+\s*[-–—]\s*[\d.]*$/.test(text.trim()) ? { kind: "half" } : { kind: "words" }
  const here = within([typed], net.boxes)
  if (here.length === 0) {
    const cidrs = prefixesOf(typed)
    const label = cidrs.length === 1 ? allowLabel(cidrs[0]) : fullRange(typed, { lead: typed.from >>> 8 === typed.to >>> 8 ? 3 : 0 })
    const other = lanBridges(host).find((bridge) => within([typed], spansOf(bridge.prefixes)).length > 0)
    if (other) return { kind: "refused", words: t("scope.elsewhere", { range: label, network: other.network ?? other.name }) }
    return { kind: "outside", cidrs, have: cidrs.every((cidr) => scope.entries.includes(cidr)), label }
  }
  const span = { from: here[0].from, to: here.at(-1)!.to }
  const free = minus(here, net.taken)
  const keeps = net.owners.flatMap((owner) => { const n = sizeOf(within(spansIn(owner), here)); return n > 0 ? [{ name: owner.name, n, owner }] : [] })
  if (free.length === 0) {
    const range = fullRange(span, net)
    const claim = keeps.length === 1 ? keeps[0].owner.runs.find((run) => run.from <= span.from && run.to >= span.to && sizeOf([run]) > sizeOf([span])) : undefined
    return { kind: "refused", words: claim ? t("scope.inRange", { range, name: keeps[0].name, claim: fullRange(claim, net) }) : t("scope.in", { range, name: listed(keeps.map((k) => k.name)) }) }
  }
  return { kind: "here", span, free, have: minus(free, spansIn(ownShare(scope, net))).length === 0, keeps: keeps.map(({ name, n }) => ({ name, n })) }
}

export const takeOutside = (scope: Scope, cidrs: readonly string[]): Scope => ({ ...scope, entries: sortedAllow([...scope.entries, ...cidrs]) })

/** Several entries at once, as pasted. Each is added only as written: one that would widen, that another connection has a part of,
 * or that the list has no room for stays in the search with why. */
export function takeBatch(text: string, scope: Scope, net: Network, { nets, limit, host }: { nets: readonly Network[]; limit: number; host: readonly HostInterface[] }): { scope: Scope; left: string[]; why: string | null } {
  const left: string[] = []
  const why = new Set<string>()
  let next = scope
  const refuse = (raw: string, words: string) => { left.push(raw); why.add(words) }
  for (const raw of text.replace(/\s*[-–—]\s*/g, "-").split(/[\s,;]+/).filter(Boolean)) {
    if (raw.includes("/") && ipv4Network(raw) !== null && ipv4Network(raw) !== raw) { refuse(raw, t("allow.unmasked")); continue }
    const typed = readTyped(raw, net, next, host)
    if (typed.kind === "words" || typed.kind === "half") refuse(raw, t("allow.invalid"))
    else if (typed.kind === "refused") refuse(raw, typed.words)
    else if (typed.kind === "here" && typed.keeps.length > 0) refuse(raw, t("refusal.allowOverlap"))
    else if (!typed.have) {
      const added = typed.kind === "outside" ? takeOutside(next, typed.cidrs) : take(next, net, [typed.span])
      const over = refusedAt(added, next, nets, limit)
      if (over === null) next = added
      else refuse(raw, over)
    }
  }
  return { scope: next, left, why: why.size > 0 ? [...why].join(" · ") : null }
}
