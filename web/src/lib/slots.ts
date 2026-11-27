import { counted } from "./format.ts"
import { rate, RATING_WORDS, type Rating, type ServerRating } from "./health.ts"
import { HOLD_SECONDS, type BuiltInExitView, type ClientTrouble, type DownReason, type Exit, type GroupView, type HoldSeconds, type LineageId, type Preferred, type RuleListId, type ServerView, type SlotRuleInput, type SlotRuleView, type SlotView, type SourceView, type SplitRouteView, type UnifiTrouble, type VpnClients } from "./schema.ts"
import { noServers, WORSE, type Trouble } from "./troubles.ts"

/** The address of a new split route before its Create: apart from every stored one's, which can be at any id, "new" too. */
export const NEW_SPLIT_ROUTE = "/split-route/new"

/** The address of a stored split route. */
export const splitRouteAt = (id: string) => `/split-routes/${id}`

/** One of the positions UniFi has for VPN Clients. `unknown` means the page can't tell who holds it, never that it's free. */
export type Box =
  | { kind: "slot"; slot: SlotView }
  | { kind: "foreign"; id: string; name: string; enabled: boolean; trouble: ClientTrouble | null }
  | { kind: "free"; position: number }
  | { kind: "unknown"; position: number }

export type Board = { boxes: Box[]; free: number; overflow: number }

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Our slots in the board's order, oldest first. */
const onBoard = (slots: readonly SlotView[]) => slots.toSorted((a, b) => byId(a.createdAt, b.createdAt) || byId(a.id, b.id))

/** Foreign clients by network ID, then our slots oldest first, then the rest, so a new slot lands where the free spot was and nothing moves. Past UniFi's limit every row still shows
 * and nothing is free. Without a read of UniFi, no position can be called free. */
export function boardBoxes(slots: readonly SlotView[], clients: VpnClients): Board {
  const ours: Box[] = onBoard(slots).map((slot) => ({ kind: "slot", slot }))
  const foreign: Box[] = clients.known
    ? clients.foreign.toSorted((a, b) => byId(a.id, b.id)).map((client) => ({ kind: "foreign", ...client }))
    : []
  const taken = ours.length + foreign.length
  const rest = Math.max(0, clients.limit - taken)
  const open: Box[] = Array.from({ length: rest }, (_, i) => ({ kind: clients.known ? "free" : "unknown", position: taken + i + 1 }))
  return { boxes: [...foreign, ...ours, ...open], free: clients.known ? rest : 0, overflow: Math.max(0, taken - clients.limit) }
}

const DOWN_WORDS = {
  unselected: "No server selected",
  deleting: "Deleting",
  noUsableServer: "No servers",
  serverMissing: "Server missing",
  serverRefused: "Server unsupported",
  confirmedDead: "Offline",
  plumbingUnavailable: "Tunnel down",
  /* A switch off Direct or Block names it: the slot is back on the VPN and a server isn't ready yet. */
  noExit: "Connecting…",
} as const satisfies Record<DownReason, string>

export function downWords(reason: keyof typeof DOWN_WORDS): string {
  return DOWN_WORDS[reason]
}

const STATUS_WORDS = { serving: "Serving", checking: "Checking", failed: "Failed", direct: "Direct", block: "Block" } as const satisfies Record<SlotView["status"], string>

/** One route of a slot, its default or one of its rules: what decides where its traffic goes, and how far that has come. */
export type Route = Pick<SlotView, "exit" | "status" | "downReason" | "server" | "appliedServer" | "leavingBy" | "pending"> & { readonly runtime: Pick<SlotView["runtime"], "phase"> }

/** One of a slot's rules as a route. The slot itself is its default's. */
export const ruleRoute = (slot: Pick<SlotView, "runtime">, rule: SlotRuleView): Route => ({ ...rule, runtime: slot.runtime })

/** Every route of a slot, its default first. */
export const routesOf = (slot: SlotView, splitRoutes?: readonly Pick<SplitRouteView, "id" | "default">[]): Route[] => [defaultRoute(slot, splitRoutes), ...slot.rules.map((rule) => ruleRoute(slot, rule))]

/** A rule as its slot's PUT sends it. */
export const toRuleInput = ({ id, list, exit }: Pick<SlotRuleView, "list" | "exit"> & { id?: SlotRuleView["id"] | null }): SlotRuleInput => ({ ...(id && { id }), list, exit })

/** What a failed route says: its reason's words, and Offline while the daemon names none. */
export const failedReason = (route: Pick<Route, "downReason">): string => (route.downReason ? DOWN_WORDS[route.downReason] : DOWN_WORDS.confirmedDead)

/** A slot's default route's status, as its dot begins. */
export const dotWords = (slot: Pick<SlotView, "status">): string => STATUS_WORDS[slot.status]

/** What a slot's dot is drawn from: faint while UniFi has no client of it present; the worst server its routes serve on, so the box
 * and the server's row never disagree, or amber where a rule is down while the rest carries; else a status's colour. */
export type SlotDotFill = { kind: "noClient" } | { kind: "rated"; rating: Rating } | { kind: "status"; status: SlotView["status"] }

/** A slot's dot: its fill, its words, and whether it pulses. Every state of a slot's routes is one row below, the first that holds, so a
 * slot with rules is never drawn as its default alone. While it serves on a server not rated good, the server's reasons are in its
 * words. It pulses while any route moves or is checked, whatever its row, so a move never hides what still carries. */
export function slotDot(slot: SlotView, servers: ReadonlyMap<LineageId, ServerView>): { fill: SlotDotFill; words: string; pulse: boolean } {
  if (slot.unifi.client !== "present") return { fill: { kind: "noClient" }, words: dotWords(slot), pulse: false }
  const routes = routesOf(slot)
  const rules = routes.slice(1)
  const having = (list: readonly Route[], ...statuses: Route["status"][]) => list.filter((r) => statuses.includes(r.status)).length
  const serving = having(routes, "serving") > 0
  const active = having(routes, "serving", "direct", "block") > 0
  const checking = having(routes, "checking") > 0
  const failedRules = having(rules, "failed")
  const pulse = checking || routes.some((r) => r.pending)

  const drawn = routes.flatMap((r) => { const id = r.status === "serving" ? drawnServer(r) : null; const server = id && servers.get(id); return server ? [rate(server)] : [] })
  const worst = drawn.reduce<{ rating: ServerRating; why: string[] } | null>((a, b) => (a === null || WORSE[b.rating] > WORSE[a.rating] ? b : a), null)
  const status = (is: SlotView["status"]): SlotDotFill => ({ kind: "status", status: is })
  const onServer: SlotDotFill = worst ? { kind: "rated", rating: worst.rating } : status("serving")
  const reasons = worst === null || worst.rating === "good" ? [] : [RATING_WORDS[worst.rating], ...worst.why]
  const said = (fill: SlotDotFill, ...words: string[]) => ({ fill, words: words.join(" · "), pulse })

  if (slot.status === "failed") {
    if (active) return said(status("failed"), "Default offline", `${counted(having(rules, "serving", "direct", "block"), "rule")} active`)
    return checking ? said(status("failed"), "Default offline", "Checking rules") : said(status("failed"), "Failed")
  }
  if (failedRules > 0) return said({ kind: "rated", rating: worst?.rating === "bad" ? "bad" : "unstable" }, dotWords(slot), `${counted(failedRules, "rule")} offline`)
  if (!serving && checking) return slot.status === "checking" ? said(status("checking"), "Checking") : said(status("checking"), dotWords(slot), "Checking rules")
  if (slot.status === "checking") return said(onServer, "Checking default", `${counted(having(rules, "serving"), "rule")} active`, ...reasons)
  if (serving) return said(onServer, slot.status === "serving" ? "Serving" : `Serving (${counted(having(rules, "serving"), "rule")})`, ...reasons, ...(checking ? ["Checking rules"] : []))
  return said(status(slot.status), dotWords(slot))
}

/** One route's line, the first of these that holds: an Exit pick out; a press of its owner's out or the daemon switching; checking
 * servers; a failed route whose Exit has no servers; a failed route whose Exit has servers and none of them up; the route's own failure; then the server it is on, Pending while the server
 * list is read, the failed mark once that read failed, and the dash where nothing names one. A write out comes before every
 * settled state, so its Pending is never hidden. */
export type RouteLine =
  | { kind: "picking" }
  | { kind: "switching"; switching: Switching }
  | { kind: "checking" }
  | { kind: "ownerEmpty"; exit: OwnerExit }
  | { kind: "ownerOffline"; exit: OwnerExit }
  | { kind: "failed"; reason: string }
  | { kind: "readingServer" }
  | { kind: "serverUnread"; server: LineageId }
  | { kind: "unplaced" }
  | { kind: "on"; server: ServerView; lastKnown: boolean }

/** What a slot's line says of its VPN Client: disabled or deleted in UniFi, with its fix; what else UniFi couldn't do for it; or none
 * yet, being made while UniFi can make one. */
export type ClientLine =
  | { kind: "clientDisabled" }
  | { kind: "clientDeleted" }
  | { kind: "clientTrouble"; trouble: ClientTrouble }
  | { kind: "creatingClient" }
  | { kind: "noClient" }

/** A slot's tile's last line: its default route's, but its VPN Client's after a pick out, and a tunnel that carries a route with no
 * handshake, connecting and then not connected, in place of where its default settled. */
export type SlotLine = RouteLine | ClientLine | { kind: "connecting" } | { kind: "notConnected" }

/** What a route's line reads beside the route: whether an Exit pick of it is out, the server a press of its owner is out for from
 * any of its lines, the view's groups and sources, the servers by id and their list's read (`failed` once a read of it failed, the
 * last over what it shows included), the troubles of the source, group or All servers its Exit is, and how many servers that owner
 * resolves to, null when its Exit is no owner the view has. A slot's line reads UniFi's
 * own trouble too, and whether a tunnel with no handshake yet is new enough to still be connecting. */
export type RouteFacts = {
  picking: boolean
  pressed: LineageId | null
  groups: Pick<GroupView, "id" | "name" | "resolved">[]
  sources: Pick<SourceView, "id" | "name">[]
  servers: Map<ServerView["id"], ServerView>
  list: "waiting" | "failed" | "read"
  ownerTroubles: readonly Trouble[] | null
  ownerServers: number | null
}
export type LineFacts = RouteFacts & { unifiTrouble: UnifiTrouble | null; connecting?: boolean }

/** The VPN Client's line, or null while UniFi has it present and in no trouble. */
export function clientLine({ unifi: { client, known, trouble } }: Pick<SlotView, "unifi">, unifiTrouble: UnifiTrouble | null): ClientLine | null {
  if (client === "disabled") return { kind: "clientDisabled" }
  if (client === "deleted") return { kind: "clientDeleted" }
  if (trouble) return { kind: "clientTrouble", trouble }
  if (client === "none") return known && !unifiTrouble ? { kind: "creatingClient" } : { kind: "noClient" }
  return null
}

/** Whether a slot that carries a route through a server has no handshake on its tunnel. A slot on Direct or Block alone says nothing of
 * its own. */
export const unestablished = (slot: SlotView): boolean => slot.unifi.known && !slot.runtime.networkEstablished && routesOf(slot).some((r) => r.status === "serving")

export function slotLine(slot: SlotView, f: LineFacts): SlotLine {
  const line = routeLine(slot, f)
  if (line.kind === "picking") return line
  const client = clientLine(slot, f.unifiTrouble)
  if (client) return client
  switch (line.kind) {
    case "switching": case "checking": case "ownerEmpty": case "ownerOffline": case "failed": return line
    case "readingServer": case "serverUnread": case "unplaced": case "on": return unestablished(slot) ? { kind: f.connecting ? "connecting" : "notConnected" } : line
  }
}

/** The reasons a pool with servers is down because every one of them is: Offline, with how many are online. */
const POOL_DOWN: ReadonlySet<DownReason | null> = new Set([null, "confirmedDead", "noUsableServer"])

export function routeLine(route: Route, f: RouteFacts): RouteLine {
  if (f.picking) return { kind: "picking" }
  const switching = f.pressed !== null && appliedOn(route) !== f.pressed ? toPressed(f.pressed, f.servers) : switchingTo(route, f.groups, f.sources, f.servers)
  if (switching) return { kind: "switching", switching }
  if (route.status === "checking") return { kind: "checking" }
  if (route.status === "failed") {
    const { exit } = route
    if (isOwner(exit)) {
      /* The daemon says noUsableServer of an empty pool and of a full one whose servers all failed: the pool's members tell them apart. */
      if (f.ownerServers === null ? f.ownerTroubles !== null && noServers(f.ownerTroubles) : f.ownerServers === 0) return { kind: "ownerEmpty", exit }
      if (f.ownerServers !== null && POOL_DOWN.has(route.downReason)) return { kind: "ownerOffline", exit }
    }
    return { kind: "failed", reason: failedReason(route) }
  }
  const drawn = drawnServer(route)
  if (!drawn) return { kind: "unplaced" }
  if (f.list === "waiting") return { kind: "readingServer" }
  const server = f.servers.get(drawn)
  if (server) return { kind: "on", server, lastKnown: lastKnown(route) }
  return f.list === "failed" ? { kind: "serverUnread", server: drawn } : { kind: "unplaced" }
}

/** The servers the Exit menu lists: every one its source still lists or misses, none it dropped for good. */
export function exitServers(servers: Iterable<ServerView>): ServerView[] {
  return [...servers].filter((s) => s.presence !== "tombstone")
}

/** The built-in Exit's name, the same whatever the view holds. */
export const ALL_SERVERS = "All servers"

/** The effective leaf Exit of a slot's default route: the split route's default when on a split route, else the slot's own Exit. */
export function slotDefaultExit(slot: Pick<SlotView, "exit">, splitRoutes?: readonly Pick<SplitRouteView, "id" | "default">[]): Exit {
  const { exit } = slot
  return exit.kind === "split" ? splitRoutes?.find((s) => s.id === exit.split)?.default ?? exit : exit
}

/** A slot's default route with its resolved leaf Exit. */
export const defaultRoute = (slot: SlotView, splitRoutes?: readonly Pick<SplitRouteView, "id" | "default">[]): Route =>
  (slot.exit.kind === "split" ? { ...slot, exit: slotDefaultExit(slot, splitRoutes) } : slot)

/** An Exit in words: the group's, source's or split route's name, or the server's label. */
export function exitWords(exit: Exit, groups: Pick<GroupView, "id" | "name">[], sources: Pick<SourceView, "id" | "name">[], servers: Map<ServerView["id"], ServerView>, splitRoutes?: readonly Pick<SplitRouteView, "id" | "name">[]): string {
  switch (exit.kind) {
    case "direct": return "Direct"
    case "block": return "Block"
    case "all": return ALL_SERVERS
    case "group": return groups.find((g) => g.id === exit.group)?.name ?? "Removed group"
    case "source": return sources.find((x) => x.id === exit.source)?.name ?? "Removed source"
    case "split": return splitRoutes?.find((s) => s.id === exit.split)?.name ?? "Removed split route"
    case "server": return servers.get(exit.server)?.label ?? "Unknown server"
  }
}

/** Whether `exit` lets a route use the server `id`. A source's server the page hasn't read can't be told apart, so it counts, and every
 * server is All servers'. */
function allows(exit: Exit, id: ServerView["id"], groups: Pick<GroupView, "id" | "resolved">[], servers: Map<ServerView["id"], ServerView>): boolean {
  switch (exit.kind) {
    case "server": return exit.server === id
    case "group": return groups.find((g) => g.id === exit.group)?.resolved.includes(id) ?? false
    case "source": return (servers.get(id)?.source ?? exit.source) === exit.source
    case "all": return true
    case "direct": case "block": case "split": return false
  }
}

/** A move the daemon's view shows: the server it chose, once it chose one the Exit allows, and the sentence that says it. */
export type Switching = { server: ServerView | null; words: string }

/** What the daemon's view says a route is switching to, or null when nothing is moving. The route is moving while its
 * readback is pending, or while the server its box draws isn't the server its Exit has the daemon on. It names that
 * server once the daemon chose one the Exit allows, the Exit until then, and says "Switching" alone while the server that
 * names is one the page hasn't read. A checking or failed route says its own state. */
export function switchingTo(slot: Route, groups: Pick<GroupView, "id" | "name" | "resolved">[], sources: Pick<SourceView, "id" | "name">[], servers: Map<ServerView["id"], ServerView>): Switching | null {
  if (slot.status === "checking" || slot.status === "failed") return null
  const chosen = slot.server !== null && allows(slot.exit, slot.server, groups, servers) ? slot.server : null
  if (!slot.pending && drawnServer(slot) === chosen) return null
  const server = chosen === null ? null : servers.get(chosen) ?? null
  const unread = slot.exit.kind === "server" && !servers.has(slot.exit.server)
  const to = server?.label ?? (unread ? null : exitWords(slot.exit, groups, sources, servers))
  return { server, words: to === null ? "Switching" : `Switching to ${to}` }
}

/** The move a press of the slot's owner is out for: to the server it picked, as the daemon's view shows it once the Test passes,
 * so one wait runs from the press until the slot lands, which ends it whatever the press's write is still doing. */
function toPressed(id: LineageId, servers: Map<ServerView["id"], ServerView>): Switching {
  const server = servers.get(id) ?? null
  return { server, words: server ? `Switching to ${server.label}` : "Switching" }
}

/** The names of the board's VPN Clients, whatever the case of their letters. */
const namesTaken = (slots: readonly Pick<SlotView, "name">[], clients: Pick<VpnClients, "foreign">) =>
  new Set([...slots, ...clients.foreign].map((client) => client.name.trim().toLowerCase()))

/** A new slot's name: the lowest "Slot N" no VPN Client on the board has. It reaches UniFi, so it stays plain. */
export function nextSlotName(slots: readonly Pick<SlotView, "name">[], clients: Pick<VpnClients, "foreign">): string {
  const taken = namesTaken(slots, clients)
  for (let n = 1; ; n++) if (!taken.has(`slot ${n}`)) return `Slot ${n}`
}

/** Whether a VPN Client on the board has `name`, other than the slot `except`, which keeps its own. */
export const isNameTaken = (name: string, view: { slots: readonly Pick<SlotView, "id" | "name">[]; vpnClients: Pick<VpnClients, "foreign"> }, except?: SlotView["id"]): boolean =>
  namesTaken(view.slots.filter((slot) => slot.id !== except), view.vpnClients).has(name.trim().toLowerCase())

export const sameExit = (a: Exit, b: Exit): boolean => JSON.stringify(a) === JSON.stringify(b)

/** An Exit that is a group, a source or All servers: an owner whose routes a press can put on one of its servers. */
export type OwnerExit = Extract<Exit, { kind: "group" | "source" | "all" }>

export const isOwner = (exit: Exit): exit is OwnerExit => exit.kind === "group" || exit.kind === "source" || exit.kind === "all"

/** An owner as a press reads it: its servers in the daemon's order, and the server picked by hand and its end while the pick holds on
 * a route of it. */
export type Owner = { exit: OwnerExit; view: Pick<GroupView | SourceView | BuiltInExitView, "name" | "order" | "preferred" | "resolved"> }

/** How many of an owner's servers are online, rated good, of how many it resolves to. */
export function poolOnline(owner: Pick<Owner["view"], "resolved">, servers: ReadonlyMap<LineageId, ServerView>): { online: number; of: number } {
  return { online: owner.resolved.filter((id) => { const s = servers.get(id); return s !== undefined && rate(s).rating === "good" }).length, of: owner.resolved.length }
}

/** The owner a route's Exit names, or null for a server, split route, Direct, Block, or an owner gone from the view. */
export function ownerOf(exit: Exit, { groups, sources, builtIns }: { groups: readonly GroupView[]; sources: readonly SourceView[]; builtIns: readonly BuiltInExitView[] }): Owner | null {
  switch (exit.kind) {
    case "group": { const view = groups.find((g) => g.id === exit.group); return view ? { exit, view } : null }
    case "source": { const view = sources.find((x) => x.id === exit.source); return view ? { exit, view } : null }
    case "all": { const view = builtIns.find((b) => b.id === "all"); return view ? { exit, view } : null }
    case "server": case "split": case "direct": case "block": return null
  }
}

/** One route that takes an owner: a slot's default, or the rule it names. */
export type OwnerUsage = { slot: SlotView; rule?: SlotRuleView }

/** The routes whose Exit is `owner`, in the board's order, a slot's default before its rules, whether serving, landing or closed:
 * every route a press moves. */
export const ownerUsages = (owner: OwnerExit, slots: readonly SlotView[], splitRoutes?: readonly Pick<SplitRouteView, "id" | "default">[]): OwnerUsage[] => onBoard(slots).flatMap((slot) => [
  ...(sameExit(slotDefaultExit(slot, splitRoutes), owner) ? [{ slot }] : []),
  ...slot.rules.flatMap((rule) => (sameExit(rule.exit, owner) ? [{ slot, rule }] : [])),
])

/** A usage as a route. */
export const usageRoute = ({ slot, rule }: OwnerUsage, splitRoutes?: readonly Pick<SplitRouteView, "id" | "default">[]): Route => (rule ? ruleRoute(slot, rule) : defaultRoute(slot, splitRoutes))

/** A rule list's name, or what stands for one the view no longer has. */
export const listName = (id: RuleListId, lists: readonly { readonly id: RuleListId; readonly name: string }[]): string => lists.find((l) => l.id === id)?.name ?? "Removed list"

/** A usage by name: its slot's, and a rule's list after it, "Apple TV (US streaming)". */
export const usageName = ({ slot, rule }: { slot: Pick<SlotView, "name">; rule?: Pick<SlotRuleView, "list"> }, lists: readonly { readonly id: RuleListId; readonly name: string }[]): string =>
  (rule ? `${slot.name} (${listName(rule.list, lists)})` : slot.name)

/** The slots some routes are of, each once, by name in the routes' order. */
export const slotNames = (usages: readonly { slot: Pick<SlotView, "name"> }[]): string[] => [...new Set(usages.map((u) => u.slot.name))]

/** "EU", "EU and Home", "EU, Home and Lab". */
export const listed = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`)

/** The owner's pick while it holds: the daemon drops it at its end, and the page doesn't show it past that while the drop is on
 * its way. */
export const heldPick = (preferred: Preferred | null, now: number): Preferred | null =>
  preferred !== null && Date.parse(preferred.endsAt) > now ? preferred : null

/** Whether a route's line draws its server from the daemon's word alone: the runtime's last pass could vouch for no server, and
 * no move is pending, so the route is where its last landing showed it. */
export const lastKnown = (slot: Route): boolean => slot.appliedServer === null && slot.runtime.phase === "unknown" && !slot.pending

/** The server a route's line draws it on: the one the runtime reports, or its last known one. Go's `drawnRoute.on` is the same. */
export const drawnServer = (slot: Route): LineageId | null => slot.appliedServer ?? (lastKnown(slot) ? slot.server : null)

/** The server a route's line draws as applied: the one it draws while the route serves, its move no longer pending, and that
 * server is the one the daemon has it on. Go's `drawnRoute.appliedOn` is the same. */
export const appliedOn = (slot: Route): LineageId | null => {
  const drawn = drawnServer(slot)
  return slot.status === "serving" && !slot.pending && drawn !== null && drawn === slot.server ? drawn : null
}

/** Whether a route is on its owner's pick: applied on the picked server, as its line draws it, and not still landing there. */
export const onPick = (slot: Route, pick: Preferred | null): boolean => pick !== null && appliedOn(slot) === pick.server

/** What a server's row in the menu of an owner's servers does with a press. `open` pins it for the length Pin for has chosen.
 * `kept`, a server the slots are on or the pin that holds, takes none at full strength: the band's own Pin pins it in place, and
 * its Set to gives the pin that holds another length. While Clear is out the kept rows stay, and every other is `waiting`, at half
 * strength. A press closes the menu, so no row stands while one is out. */
export type SwitchRow = "open" | "kept" | "waiting"

export function switchRow(server: LineageId, { inUse, pick, clearing }: { inUse: ReadonlySet<LineageId>; pick: Preferred | null; clearing: boolean }): SwitchRow {
  if (inUse.has(server) || pick?.server === server) return "kept"
  return clearing ? "waiting" : "open"
}

/** What the band atop the menu of an owner's servers says, the first of these that holds: the pin that holds, with Return to auto
 * and, once Pin for has another length, Set to it; Auto on the server the routes are drawn on, whose Pin pins it where it is; Auto
 * while the routes are checked; the pool with no servers; or the pool offline, with how many of its servers are online. */
export type SwitchBand =
  | { kind: "pinned"; pick: Preferred }
  | { kind: "auto"; serving: LineageId }
  | { kind: "checking" }
  | { kind: "empty" }
  | { kind: "offline"; online: number; of: number }

export function switchBand({ pick, serving, checking, online, of }: {
  pick: Preferred | null; serving: LineageId | null; checking: boolean; online: number; of: number
}): SwitchBand {
  if (pick) return { kind: "pinned", pick }
  if (serving !== null) return { kind: "auto", serving }
  if (checking) return { kind: "checking" }
  return of === 0 ? { kind: "empty" } : { kind: "offline", online, of }
}

/** How far past a length what is left of a pin can read and still be that length: the page's clock moves each half minute and
 * can stand minutes off the daemon's. */
const PIN_SLACK_S = 300

/** The length a pin that holds is on, as Pin for offers lengths: the shortest that still covers what is left of it, so a pin just
 * made for 4 hours reads 4h, never the 24h the menu offers with no pin. */
export function pinHold(pick: Preferred, now: number): HoldSeconds {
  const left = (Date.parse(pick.endsAt) - now) / 1000
  return HOLD_SECONDS.find((seconds) => left <= seconds + PIN_SLACK_S) ?? HOLD_SECONDS[HOLD_SECONDS.length - 1]
}

/** What stands beside a split route rule's Exit, in one segment on its line: nothing, for Direct, Block, an idle route or a changed
 * rule; an owner with no servers, whose page fixes it; a pool with servers and none up, read-only; the live pool, which opens its servers unless the page holds changes
 * (`locked`); or the live single server, read-only. */
export type ExitSegment =
  | { kind: "none" }
  | { kind: "noServers"; exit: OwnerExit }
  | { kind: "offline" }
  | { kind: "pool"; line: Extract<RouteLine, { kind: "on" | "switching" | "failed" }>; locked: boolean }
  | { kind: "poolChecking" }
  | { kind: "server"; line: Extract<RouteLine, { kind: "on" | "failed" }> }

/** The segment for a rule's Exit, from whether that Exit is an owner with no servers and its route's live line, null while no slot
 * carries the route as the page shows it. */
export function exitSegment(exit: Exit | null, { empty, line, locked }: { empty: boolean; line: RouteLine | null; locked: boolean }): ExitSegment {
  if (exit === null) return { kind: "none" }
  if (isOwner(exit) && (empty || line?.kind === "ownerEmpty")) return { kind: "noServers", exit }
  if (line === null) return { kind: "none" }
  if (isOwner(exit) && line.kind === "ownerOffline") return { kind: "offline" }
  if (isOwner(exit)) {
    switch (line.kind) {
      case "on": case "switching": case "failed": return { kind: "pool", line, locked }
      case "picking": case "checking": case "readingServer": return { kind: "poolChecking" }
      default: return { kind: "none" }
    }
  }
  if (exit.kind === "server" && (line.kind === "on" || line.kind === "failed")) return { kind: "server", line }
  return { kind: "none" }
}

/** What a split-routed tile says at its line's end, beside the way to its page: how many rules are offline; Switching or Checking
 * while any route moves or is checked; or, healthy, how many rules it has. The default's state is the line's start. */
export type SplitNote = { kind: "offline"; count: number } | { kind: "switching" } | { kind: "checking" } | { kind: "rules"; count: number }

export function splitNote(routes: readonly Route[]): SplitNote {
  const rules = routes.slice(1)
  const offline = rules.filter((r) => r.status === "failed").length
  if (offline > 0) return { kind: "offline", count: offline }
  if (routes.some((r) => r.pending)) return { kind: "switching" }
  if (routes.some((r) => r.status === "checking")) return { kind: "checking" }
  return { kind: "rules", count: rules.length }
}

export const splitNoteWords = (note: SplitNote): string => {
  switch (note.kind) {
    case "offline": return `${note.count} offline`
    case "switching": return "Switching…"
    case "checking": return "Checking…"
    case "rules": return counted(note.count, "rule")
  }
}

/** What a route straight on one server says its Exit is in the Servers table: never Direct, which is the Exit to the WAN. */
export const SINGLE_SERVER = "Single server"

/** One route a server carries: its slot's name, its rule's list when it is a rule, the pool it goes through when that says more
 * than the server, and its Exit in words, null when the route is straight on the server. */
export type Carry = { readonly slot: string; readonly rule: string | null; readonly via: string | null; readonly exit: string | null }

/** A carry's Exit in words: a route straight on the server says `SINGLE_SERVER`. */
export const carryExit = ({ exit }: Pick<Carry, "exit">): string => exit ?? SINGLE_SERVER

/** A carry by name: its slot's, and a rule's list after it. */
export const carryName = ({ slot, rule }: Pick<Carry, "slot" | "rule">): string => (rule ? `${slot} (${rule})` : slot)

/** The Servers table's In use cell: the slots in ink, one muted qualifier, a rule's list or else the pool, or how many more routes
 * past the two slots it names, and whether it says all there is: every route a slot's default straight on this server, each slot
 * named. Whatever it leaves out, its card says. */
export function carryCell(carries: readonly Carry[]): { lead: string; qualifier: string | null; more: number; complete: boolean } | null {
  if (carries.length === 0) return null
  const plain = carries.every((c) => c.rule === null && c.exit === null)
  if (carries.length === 1) return { lead: carries[0].slot, qualifier: carries[0].rule ?? carries[0].via, more: 0, complete: plain }
  const names = [...new Set(carries.map((c) => c.slot))].slice(0, 2)
  const more = carries.length - names.length
  return { lead: names.join(", "), qualifier: null, more, complete: plain && more === 0 }
}
