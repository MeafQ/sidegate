import { rate, RATING_WORDS, type Rating, type ServerRating } from "./health.ts"
import { t, tp } from "./i18n.ts"
import type { BuiltInExitView, ClientTrouble, DownReason, Exit, GatewayInput, GatewayOn, GatewayScope, GatewayView, GroupView, LineageId, MatchSourceView, RouteRuleInput, RouteRuleView, RouteView, RuleId, ServerView, SlotId, SlotRuleView, SlotView, SourceView, UnifiTrouble, View, VpnClients } from "./schema.ts"
import { entryText, refLabel, refTrouble } from "./lists.ts"
import { WORSE, worstTrouble, type Tone, type Trouble } from "./troubles.ts"
import type { Conflicted, ReadData } from "./write.ts"

/** The address of a new route before its Create: apart from every stored one's, which can be at any id, "new" too. */
export const NEW_ROUTE = "/route/new"

/** The address of a stored route. */
export const routeAt = (id: string) => `/routes/${id}`
/** The query a route's page opens and scrolls to one rule by: `?rule=<rule id>`. */
export const RULE_PARAM = "rule"
/** A route's page opened at one of its rules. */
export const ruleAt = (route: string, rule: string) => `${routeAt(route)}?${new URLSearchParams({ [RULE_PARAM]: rule })}`
/** Rulesets. */
export const LISTS = "/rulesets"
/** Rulesets with one list expanded: `?inspect=<list id>`. */
export const listAt = (list: string) => `${LISTS}?${new URLSearchParams({ inspect: list })}`
/** A new route's address that opens on a routing profile's rules: `?fromProfile=<list id>`. */
export const FROM_PROFILE = "fromProfile"
export const fromProfileAt = (list: string) => `${NEW_ROUTE}?${new URLSearchParams({ [FROM_PROFILE]: list })}`
/** The page an Exit names: a group's, a source's or a route's tab, or All servers; null for a server, Direct and Block. */
export function exitAt(exit: Exit): string | null {
  switch (exit.kind) {
    case "group": return `/groups/${exit.group}`
    case "source": return `/sources/${exit.source}`
    case "route": return routeAt(exit.route)
    case "all": return "/servers"
    default: return null
  }
}
/** The Dashboard's state for a link that names a client: the board brings its tile into view. */
export const revealing = (slot: string) => ({ revealSlot: slot })

/** The Gateway services exit's id: a slot's on the wire, and its tile's on the Dashboard. */
export const GATEWAY_ID = "gateway" as SlotId

/** The Gateway services exit while it is on, or null. */
export const gatewayOn = (gateway: GatewayView): GatewayOn | null => (gateway.enabled ? gateway : null)

/** The Gateway services exit as a slot, so its tile, its dot and its line read as a VPN Client's do: named by its title, with no VPN
 * Client in UniFi and no tunnel to wait on, both of which it never has. */
export function gatewaySlot(gateway: GatewayOn): SlotView {
  const { createdAt, id, version, exit, revert, status, downReason, server, appliedServer, leavingBy, pending, runtime, backups, rules } = gateway
  return {
    createdAt, id, version, name: t("gateway.title"), exit, revert, status, downReason, server, appliedServer, leavingBy, pending,
    runtime: { ...runtime, networkId: null, networkEstablished: true },
    unifi: { name: "", interface: "", known: false, client: "present", trouble: null },
    backups, rules,
  }
}

/** The optional apps, in the order the exit's settings list them. Their names are UniFi's, the same in every language. */
export const GATEWAY_APPS = ["protect", "drive", "access", "talk", "connect"] as const satisfies readonly (keyof GatewayScope)[]
export type GatewayApp = (typeof GATEWAY_APPS)[number]
const APP_WORDS: Record<GatewayApp, string> = { protect: "Protect", drive: "Drive", access: "Access", talk: "Talk", connect: "Connect" }
export const appWords = (app: GatewayApp): string => APP_WORDS[app]

/** No app: what turning the exit on takes unless one is ticked. */
export const NO_APPS: GatewayScope = { protect: false, drive: false, access: false, talk: false, connect: false }

/** The apps the exit's settings list: each installed, and each still taken that no longer is, so it can be let go. */
export const listedApps = (gateway: GatewayView): GatewayApp[] => GATEWAY_APPS.filter((app) => gateway.available[app] || gateway.scope[app])

/** Turn off's conflict, read at the version past the one it was pressed over: off already is what it asked; still on, another writer
 * moved the exit, which is changed elsewhere, and what is held for it stays. */
export const turnOffConflict = (data: ReadData): Conflicted<GatewayInput> | undefined => ((data as View).gateway.enabled ? undefined : { kind: "agreed" })

/** Whether the exit's own route carries nothing now: its traffic then fails open, out the WAN, and is never dropped. */
export const failsOpen = (gateway: GatewayOn): boolean => outageOf(gatewaySlot(gateway)) === "offline"

/** Whether unifi-core waits on the owner: a restart into its group, or its drop-in put back. */
export const osWaits = (gateway: GatewayOn): boolean => gateway.osStatus === "restartRequired" || gateway.osStatus === "missing"

/** Whether the exit wants the owner's eye: its traffic goes direct, or unifi-core waits. Its tile is amber then. */
export const gatewayWarns = (gateway: GatewayOn): boolean => failsOpen(gateway) || osWaits(gateway)

/** The exit's dot: a slot's, but amber where a slot's would be red, since a route of it with no server up sends its traffic out the
 * WAN instead of dropping it, and amber while unifi-core waits. */
export function gatewayDot(gateway: GatewayOn, servers: ReadonlyMap<LineageId, ServerView>): SlotDotLook {
  const look = slotDot(gatewaySlot(gateway), servers)
  const amber = (words: string): SlotDotLook => ({ fill: { kind: "rated", rating: "unstable" }, words, pulse: look.pulse })
  if (failsOpen(gateway)) return amber(t("gateway.failOpen"))
  if (gateway.osStatus === "restartRequired") return amber(t("gateway.os.restartRequired"))
  if (gateway.osStatus === "missing") return amber(t("gateway.os.missing"))
  return look
}

/** One of the positions UniFi has for VPN Clients. `unknown` means the page can't tell who holds it, never that it's free. */
export type Box =
  | { kind: "slot"; slot: SlotView }
  | { kind: "foreign"; id: string; name: string; enabled: boolean; trouble: ClientTrouble | null }
  | { kind: "free"; position: number }
  | { kind: "unknown"; position: number }

/** The board's positions, how many of them are free, how many VPN Clients there are, ours and the rest, and how many past UniFi's limit. */
export type Board = { boxes: Box[]; free: number; used: number; overflow: number }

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
  return { boxes: [...foreign, ...ours, ...open], free: clients.known ? rest : 0, used: taken, overflow: Math.max(0, taken - clients.limit) }
}

/** Why a failed route carries nothing, as its tile says it now. A failed route never has the reasons of a slot with no route (`RouteDown`). */
const DOWN_WORDS: Record<NonNullable<Route["downReason"]>, string> = {
  get noUsableServer() { return t("slot.down.noUsableServer") },
  get serverMissing() { return t("slot.down.serverMissing") },
  get serverRefused() { return t("slot.down.serverRefused") },
  get confirmedDead() { return t("slot.down.confirmedDead") },
  get plumbingUnavailable() { return t("slot.down.plumbingUnavailable") },
}

/** Why a slot carried nothing at a moment that is over, as the Events timeline says it: each a state it was in, never one still
 * under way. */
const PAST_DOWN_WORDS: Record<DownReason, string> = {
  get unselected() { return t("slot.pastDown.unselected") },
  get deleting() { return t("slot.pastDown.deleting") },
  get noUsableServer() { return t("slot.pastDown.noUsableServer") },
  get serverMissing() { return t("slot.pastDown.serverMissing") },
  get serverRefused() { return t("slot.pastDown.serverRefused") },
  get confirmedDead() { return t("slot.pastDown.confirmedDead") },
  get plumbingUnavailable() { return t("slot.pastDown.plumbingUnavailable") },
  /* A switch off Direct or Block names it: the slot was back on the VPN with no server ready yet. */
  get noExit() { return t("slot.pastDown.noExit") },
}

export const pastDownWords = (reason: DownReason): string => PAST_DOWN_WORDS[reason]

const STATUS_WORDS: Record<SlotView["status"], string> = {
  get serving() { return t("slot.status.serving") },
  get checking() { return t("slot.status.checking") },
  get failed() { return t("slot.status.failed") },
  get direct() { return t("slot.status.direct") },
  get block() { return t("slot.status.block") },
}

/** One route of a slot, its default or one of its rules: what decides where its traffic goes, and how far that has come. */
export type Route = Pick<SlotView, "exit" | "status" | "downReason" | "server" | "appliedServer" | "leavingBy" | "pending"> & { readonly runtime: Pick<SlotView["runtime"], "phase"> }

/** One of a slot's rules as a route. The slot itself is its default's. */
export const ruleRoute = (slot: Pick<SlotView, "runtime">, rule: SlotRuleView): Route => ({ ...rule, runtime: slot.runtime })

/** Every route of a slot, its default first. */
export const routesOf = (slot: SlotView, routes?: readonly Pick<RouteView, "id" | "default">[]): Route[] => [defaultRoute(slot, routes), ...slot.rules.map((rule) => ruleRoute(slot, rule))]

/** A stored rule as a route's PUT sends it again: its entries as stored, which the daemon reads as typed. */
export const toRuleInput = ({ id, inline, refs, exit }: Pick<RouteRuleView, "inline" | "refs" | "exit"> & { id?: RouteRuleView["id"] | null }): RouteRuleInput => ({ ...(id && { id }), inline: [...inline], refs: [...refs], exit })

/** What a failed route says: its reason's words, and Offline while the daemon names none. */
export const failedReason = (route: Pick<Route, "downReason">): string => (route.downReason ? DOWN_WORDS[route.downReason] : DOWN_WORDS.confirmedDead)

/** A slot's default route's status, as its dot begins. */
export const dotWords = (slot: Pick<SlotView, "status">): string => STATUS_WORDS[slot.status]

/** What a slot's dot is drawn from: faint, saying the client's state, while UniFi has no client of it present; the worst server its routes serve on, so the box
 * and the server's row never disagree, or amber where a rule is down while the rest carries; else a status's colour. */
type SlotDotFill = { kind: "noClient" } | { kind: "rated"; rating: Rating } | { kind: "status"; status: SlotView["status"] }

/** A slot's dot: its fill, its words, and whether it pulses. Every state of a slot's routes is one row below, the first that holds, so a
 * slot with rules is never drawn as its default alone. While it serves on a server not rated good, the server's reasons are in its
 * words. It pulses while any route moves or is checked, whatever its row, so a move never hides what still carries. */
export type SlotDotLook = { readonly fill: SlotDotFill; readonly words: string; readonly pulse: boolean }

/** A slot's dot's words while UniFi has no client of it present: the client's state, as its tile says it, never what it served. */
const NO_CLIENT_WORDS: Record<Exclude<SlotView["unifi"]["client"], "present">, string> = {
  get disabled() { return t("slot.noClient.disabled") },
  get deleted() { return t("slot.noClient.deleted") },
  get none() { return t("slot.noClient.none") },
}

export function slotDot(slot: SlotView, servers: ReadonlyMap<LineageId, ServerView>, connecting = false): SlotDotLook {
  if (slot.unifi.client !== "present") return { fill: { kind: "noClient" }, words: NO_CLIENT_WORDS[slot.unifi.client], pulse: false }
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
    if (active) return said(status("failed"), t("slot.everythingElseOffline"), t("slot.rulesActive", { rules: tp("count.rule", having(rules, "serving", "direct", "block")) }))
    return checking ? said(status("failed"), t("slot.everythingElseOffline"), t("slot.checkingRules")) : said(status("failed"), dotWords(slot))
  }
  if (failedRules > 0) return said({ kind: "rated", rating: worst?.rating === "bad" ? "bad" : "unstable" }, dotWords(slot), t("slot.rulesOffline", { rules: tp("count.rule", failedRules) }))
  if (!serving && checking) return slot.status === "checking" ? said(status("checking"), t("slot.status.checking")) : said(status("checking"), dotWords(slot), t("slot.checkingRules"))
  if (unestablished(slot)) {
    return connecting || pulse
      ? { fill: status("checking"), words: t("slot.connecting"), pulse: true }
      : { fill: { kind: "rated", rating: "unstable" }, words: t("slot.notConnected"), pulse: false }
  }
  if (slot.status === "checking") return said(onServer, t("slot.checkingDefault"), t("slot.rulesActive", { rules: tp("count.rule", having(rules, "serving")) }), ...reasons)
  if (serving) return said(onServer, slot.status === "serving" ? t("slot.status.serving") : t("slot.servingRules", { rules: tp("count.rule", having(rules, "serving")) }), ...reasons, ...(checking ? [t("slot.checkingRules")] : []))
  return said(status(slot.status), dotWords(slot))
}

/** Whether a slot is down: offline while its default failed and no route carries anything, Direct and Block included, so a slot sent to
 * Direct or Block on purpose is never one; degraded while some route failed and another still carries or is checked. */
export function outageOf(slot: SlotView): "offline" | "degraded" | null {
  const routes = routesOf(slot)
  if (!routes.some((r) => r.status === "failed")) return null
  const carries = routes.some((r) => r.status === "serving" || r.status === "direct" || r.status === "block")
  return slot.status === "failed" && !carries ? "offline" : "degraded"
}

/** The board's slots that are down, each in the board's order, and what the sidebar's Dashboard entry and the Menu button say of them:
 * how many are offline, red, or else how many are degraded, amber, or nothing. */
export function boardOutages(slots: readonly SlotView[]): { offline: SlotView[]; degraded: SlotView[]; trouble: { tone: "bad" | "warn"; words: string } | null } {
  const board = onBoard(slots)
  const offline = board.filter((s) => outageOf(s) === "offline")
  const degraded = board.filter((s) => outageOf(s) === "degraded")
  const trouble = offline.length > 0 ? { tone: "bad" as const, words: t("slot.countOffline", { n: offline.length }) }
    : degraded.length > 0 ? { tone: "warn" as const, words: t("slot.countDegraded", { n: degraded.length }) } : null
  return { offline, degraded, trouble }
}

/** One route's line, the first of these that holds: an Exit pick out; the daemon switching; checking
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
type ClientLine =
  | { kind: "clientDisabled" }
  | { kind: "clientDeleted" }
  | { kind: "clientTrouble"; trouble: ClientTrouble }
  | { kind: "creatingClient" }
  | { kind: "noClient" }

/** A slot's tile's last line: its default route's, but its VPN Client's after a pick out, and a tunnel that carries a route with no
 * handshake, connecting and then not connected, in place of where its default settled. */
type SlotLine = RouteLine | ClientLine | { kind: "connecting"; server: ServerView | null } | { kind: "notConnected" }

/** What a route's line reads beside the route: whether an Exit pick of it is out, the view's groups and sources, the servers by id and their list's read (`failed` once a read of it failed, the
 * last over what it shows included), and how many servers the source, group or All servers its Exit is resolves to, null when its
 * Exit is no owner the view has. A slot's line reads UniFi's
 * own trouble too, and whether a tunnel with no handshake yet is new enough to still be connecting. */
export type RouteFacts = {
  picking: boolean
  groups: Pick<GroupView, "id" | "name" | "resolved">[]
  sources: Pick<SourceView, "id" | "name">[]
  servers: Map<ServerView["id"], ServerView>
  list: "waiting" | "failed" | "read"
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
    case "readingServer": case "serverUnread": case "unplaced": case "on":
      return unestablished(slot)
        ? (f.connecting ? { kind: "connecting", server: line.kind === "on" ? line.server : null } : { kind: "notConnected" })
        : line
  }
}

/** The reasons a pool with servers is down because every one of them is: Offline, with how many are online. */
const POOL_DOWN: ReadonlySet<DownReason | null> = new Set([null, "confirmedDead", "noUsableServer"])

export function routeLine(route: Route, f: RouteFacts): RouteLine {
  if (f.picking) return { kind: "picking" }
  const switching = switchingTo(route, f.groups, f.sources, f.servers)
  if (switching) return { kind: "switching", switching }
  if (route.status === "checking") return { kind: "checking" }
  if (route.status === "failed") {
    const { exit } = route
    if (isOwner(exit)) {
      /* The daemon says noUsableServer of an empty pool and of a full one whose servers all failed: the pool's members tell them apart. */
      if (f.ownerServers === 0) return { kind: "ownerEmpty", exit }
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

/** The effective leaf Exit of a slot's default route: the route's default when on a route, else the slot's own Exit. */
export function slotDefaultExit(slot: Pick<SlotView, "exit">, routes?: readonly Pick<RouteView, "id" | "default">[]): Exit {
  const { exit } = slot
  return exit.kind === "route" ? routes?.find((s) => s.id === exit.route)?.default ?? exit : exit
}

/** A slot's default route with its resolved leaf Exit. */
export const defaultRoute = (slot: SlotView, routes?: readonly Pick<RouteView, "id" | "default">[]): Route =>
  (slot.exit.kind === "route" ? { ...slot, exit: slotDefaultExit(slot, routes) } : slot)

/** An Exit in words: the group's, source's or route's name, or the server's label. */
export function exitWords(exit: Exit, groups: Pick<GroupView, "id" | "name">[], sources: Pick<SourceView, "id" | "name">[], servers: Map<ServerView["id"], ServerView>, routes?: readonly Pick<RouteView, "id" | "name">[]): string {
  switch (exit.kind) {
    case "direct": return t("common.direct")
    case "block": return t("common.block")
    case "all": return t("common.allServers")
    case "group": return groups.find((g) => g.id === exit.group)?.name ?? t("slot.removedGroup")
    case "source": return sources.find((x) => x.id === exit.source)?.name ?? t("slot.removedSource")
    case "route": return routes?.find((s) => s.id === exit.route)?.name ?? t("slot.removedRoute")
    case "server": return servers.get(exit.server)?.label ?? t("slot.unknownServer")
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
    case "direct": case "block": case "route": return false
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
  return { server, words: to === null ? t("slot.switching") : t("slot.switchingTo", { to }) }
}

/** The names of the board's VPN Clients, whatever the case of their letters. */
const namesTaken = (slots: readonly Pick<SlotView, "name">[], clients: Pick<VpnClients, "foreign">) =>
  new Set([...slots, ...clients.foreign].map((client) => client.name.trim().toLowerCase()))

/** A new slot's name: the lowest "Slot N" no VPN Client on the board has. It reaches UniFi, so it stays plain. */
export function nextSlotName(slots: readonly Pick<SlotView, "name">[], clients: Pick<VpnClients, "foreign">): string {
  const taken = namesTaken(slots, clients)
  for (let n = 1; ; n++) if (!taken.has(`client ${n}`)) return `Client ${n}`
}

/** Whether a VPN Client on the board has `name`, other than the slot `except`, which keeps its own. */
export const isNameTaken = (name: string, view: { slots: readonly Pick<SlotView, "id" | "name">[]; vpnClients: Pick<VpnClients, "foreign"> }, except?: SlotView["id"]): boolean =>
  namesTaken(view.slots.filter((slot) => slot.id !== except), view.vpnClients).has(name.trim().toLowerCase())

/** The servers the owner names directly: a slot's Exit or the one its timed switch returns to, a route's Everything else or a rule's
 * Exit, and the ticks of every group whose box is set, since a group whose box is off holds none of its ticks. A missing server none
 * of them names is gone from the page. */
export function referencedServers({ slots, routes, groups, gateway }: { slots: readonly SlotView[]; routes: readonly RouteView[]; groups: readonly GroupView[]; gateway: GatewayView }): Set<LineageId> {
  const named = (exit: Exit | undefined) => (exit?.kind === "server" ? [exit.server] : [])
  const on = gatewayOn(gateway)
  return new Set([
    ...[...slots, ...(on ? [on] : [])].flatMap((s) => [...named(s.exit), ...named(s.revert?.exit)]),
    ...routes.flatMap((r) => [...named(r.default), ...r.rules.flatMap((rule) => named(rule.exit))]),
    ...groups.flatMap((g) => (g.members.box === null ? [] : g.ticked)),
  ])
}

export const sameExit = (a: Exit, b: Exit): boolean => JSON.stringify(a) === JSON.stringify(b)

/** An Exit that is a group, a source or All servers: a pool of servers its routes fail over between. */
export type OwnerExit = Extract<Exit, { kind: "group" | "source" | "all" }>

const isOwner = (exit: Exit): exit is OwnerExit => exit.kind === "group" || exit.kind === "source" || exit.kind === "all"

/** An owner as a route's line reads it: its name and the servers it resolves to. */
type Owner = { exit: OwnerExit; view: Pick<GroupView | SourceView | BuiltInExitView, "name" | "resolved"> }

/** How many of an owner's servers are online, rated good, of how many it resolves to. */
export function poolOnline(owner: Pick<Owner["view"], "resolved">, servers: ReadonlyMap<LineageId, ServerView>): { online: number; of: number } {
  return { online: owner.resolved.filter((id) => { const s = servers.get(id); return s !== undefined && rate(s).rating === "good" }).length, of: owner.resolved.length }
}

/** The owner a route's Exit names, or null for a server, route, Direct, Block, or an owner gone from the view. */
export function ownerOf(exit: Exit, { groups, sources, builtIns }: { groups: readonly GroupView[]; sources: readonly SourceView[]; builtIns: readonly BuiltInExitView[] }): Owner | null {
  switch (exit.kind) {
    case "group": { const view = groups.find((g) => g.id === exit.group); return view ? { exit, view } : null }
    case "source": { const view = sources.find((x) => x.id === exit.source); return view ? { exit, view } : null }
    case "all": { const view = builtIns.find((b) => b.id === "all"); return view ? { exit, view } : null }
    case "server": case "route": case "direct": case "block": return null
  }
}

/** A rule by its place, "rule 2", as its route numbers it from 1; null for one its route no longer holds. */
export const ruleNumber = (rules: readonly { readonly id: RuleId }[], rule: RuleId): number | null => {
  const at = rules.findIndex((r) => r.id === rule)
  return at < 0 ? null : at + 1
}
export const ruleWords = (rules: readonly { readonly id: RuleId }[], rule: RuleId): string => {
  const n = ruleNumber(rules, rule)
  return n === null ? t("slot.removedRule") : t("slot.ruleN", { n })
}

/** Every match in a rule, in order: its refs' labels then its inline entries. */
export function ruleItems(rule: Pick<RouteRuleView, "inline" | "refs">, lists: readonly MatchSourceView[]): string[] {
  return [...rule.refs.map((r) => refLabel(r, lists)), ...rule.inline.map(entryText)]
}

/** A rule in a few words: its first ref or entry, and how many more it holds, "geosite.dat:youtube +4". */
export function ruleSummary(rule: Pick<RouteRuleView, "inline" | "refs">, lists: readonly MatchSourceView[]): string {
  const items = ruleItems(rule, lists)
  return items.length > 1 ? `${items[0]} +${items.length - 1}` : (items[0] ?? t("slot.nothingYet"))
}

/** Whether a route's line draws its server from the daemon's word alone: the runtime's last pass could vouch for no server, and
 * no move is pending, so the route is where its last landing showed it. */
export const lastKnown = (slot: Route): boolean => slot.appliedServer === null && slot.runtime.phase === "unknown" && !slot.pending

/** The server a route's line draws it on: the one the runtime reports, or its last known one. */
export const drawnServer = (slot: Route): LineageId | null => slot.appliedServer ?? (lastKnown(slot) ? slot.server : null)

/** What stands beside a route rule's Exit, read-only, at its row's end: nothing, for Direct, Block, an idle route or a changed
 * rule; an owner with no servers, whose page fixes it; a pool with servers and none up; the live pool, the server it is on; or the
 * live single server. */
export type ExitSegment =
  | { kind: "none" }
  | { kind: "noServers"; exit: OwnerExit }
  | { kind: "offline" }
  | { kind: "pool"; line: Extract<RouteLine, { kind: "on" | "switching" | "failed" }> }
  | { kind: "poolChecking" }
  | { kind: "server"; line: Extract<RouteLine, { kind: "on" | "failed" }> }

/** The segment for a rule's Exit, from whether that Exit is an owner with no servers and its route's live line, null while no slot
 * carries the route as the page shows it. */
export function exitSegment(exit: Exit | null, { empty, line }: { empty: boolean; line: RouteLine | null }): ExitSegment {
  if (exit === null) return { kind: "none" }
  if (isOwner(exit) && (empty || line?.kind === "ownerEmpty")) return { kind: "noServers", exit }
  if (line === null) return { kind: "none" }
  if (isOwner(exit) && line.kind === "ownerOffline") return { kind: "offline" }
  if (isOwner(exit)) {
    switch (line.kind) {
      case "on": case "switching": case "failed": return { kind: "pool", line }
      case "picking": case "checking": case "readingServer": return { kind: "poolChecking" }
      default: return { kind: "none" }
    }
  }
  if (exit.kind === "server" && (line.kind === "on" || line.kind === "failed")) return { kind: "server", line }
  return { kind: "none" }
}

/** What a routed tile says at its line's end, beside the way to its page: how many rules are offline; Switching or Checking
 * while any route moves or is checked; or, healthy, how many rules it has. The default's state is the line's start. */
type RouteNote = { kind: "offline"; count: number } | { kind: "switching" } | { kind: "checking" } | { kind: "rules"; count: number }

export function routeNote(routes: readonly Route[]): RouteNote {
  const rules = routes.slice(1)
  const offline = rules.filter((r) => r.status === "failed").length
  if (offline > 0) return { kind: "offline", count: offline }
  if (routes.some((r) => r.pending)) return { kind: "switching" }
  if (routes.some((r) => r.status === "checking")) return { kind: "checking" }
  return { kind: "rules", count: rules.length }
}

export const routeNoteWords = (note: RouteNote): string => {
  switch (note.kind) {
    case "offline": return t("slot.countOffline", { n: note.count })
    case "switching": return t("common.switchingEllipsis")
    case "checking": return t("common.checkingEllipsis")
    case "rules": return tp("count.rule", note.count)
  }
}

/** A pool as its mark draws it: a group, a source by where its servers come from, or All servers. */
export type PoolKind = "group" | "remote" | "manual" | "all"

/** The pool an Exit reaches its servers through, null for a server, Direct, Block, a route, or a source no longer listed. */
export function poolKind(exit: Exit, sources: readonly Pick<SourceView, "id" | "origin">[]): PoolKind | null {
  switch (exit.kind) {
    case "group": return "group"
    case "all": return "all"
    case "source": return sources.find((s) => s.id === exit.source)?.origin.kind ?? null
    default: return null
  }
}

/** What a route straight on one server says its Exit is in the Servers table: never Direct, which is the Exit to the WAN. */
export const singleServer = () => t("common.singleServer")

/** One route a server carries: its client, as a Used by names it; how it reaches the server, the route it is on with its rule's place,
 * or else the pool it goes through where that says more than the server; and `via`, the pool a route's rule goes through (clickable
 * via `UseLink`), null when straight on one server. */
export type Carry = {
  readonly client: Extract<Use, { kind: "client" | "gateway" }>
  readonly how: Extract<Use, { kind: "route" | "pool" }> | null
  readonly via: Extract<Use, { kind: "pool" }> | null
}

/** A carry's Exit in words: a route straight on the server says `singleServer()`. */
export const carryExit = ({ via }: Pick<Carry, "via">): string => via?.name ?? singleServer()

/** A carry by name: its client's, then how it reaches the server, "Apple TV · Home #2". */
export const carryName = ({ client, how }: Pick<Carry, "client" | "how">): string => (how ? `${client.name} · ${usageWords(how)}` : client.name)

/** One entry in an exit-grouped server `Used by` list (U1): a directly pinned client, a directly pinned route rule (with its
 * active clients), or an active pool/source (with the deduplicated routes or clients currently riding it). */
export type CarryGroup = {
  readonly key: string
  readonly parent: Use
  readonly through: readonly Use[]
}

const keyOfUse = (u: Use): string => {
  switch (u.kind) {
    case "client": return `client:${u.id}`
    case "gateway": return "gateway"
    case "route": return `route:${u.id}:${u.rule?.id ?? ""}`
    case "pool": return `pool:${JSON.stringify(u.exit)}`
  }
}

/** Groups a server's live carries by legit parent — clients (slots), routes, and groups (never sources or All servers):
 * clients first, then routes (with their active clients), then groups (with their deduplicated active routes or clients). */
export function groupCarries(carries: readonly Carry[]): CarryGroup[] {
  const clients = new Map<string, CarryGroup>()
  const routes = new Map<string, { parent: Use; through: Map<string, Use> }>()
  const groups = new Map<string, { parent: Use; through: Map<string, Use> }>()
  for (const c of carries) {
    if (c.via?.exit.kind === "group") {
      const key = keyOfUse(c.via)
      let entry = groups.get(key)
      if (!entry) {
        entry = { parent: c.via, through: new Map() }
        groups.set(key, entry)
      }
      const rider: Use = c.how?.kind === "route" ? c.how : c.client
      entry.through.set(keyOfUse(rider), rider)
    } else if (c.how?.kind === "route") {
      const key = keyOfUse(c.how)
      let entry = routes.get(key)
      if (!entry) {
        entry = { parent: c.how, through: new Map() }
        routes.set(key, entry)
      }
      entry.through.set(keyOfUse(c.client), c.client)
    } else {
      const key = keyOfUse(c.client)
      if (!clients.has(key)) clients.set(key, { key, parent: c.client, through: [] })
    }
  }
  return [
    ...clients.values(),
    ...[...routes.entries()].map(([key, { parent, through }]) => ({ key, parent, through: [...through.values()] })),
    ...[...groups.entries()].map(([key, { parent, through }]) => ({ key, parent, through: [...through.values()] })),
  ]
}

/** One carry group in plain words: "Acme (EU, Lab)" or "NL only". */
export const carryGroupWords = ({ parent, through }: Pick<CarryGroup, "parent" | "through">): string =>
  (through.length === 0 ? usageWords(parent) : `${usageWords(parent)} (${through.map(usageWords).join(", ")})`)

/** What a route's trouble is read from: the view's pools and clients, and its rulesets where they are known. */
export type RouteReading = Parameters<typeof ownerOf>[1] & { slots: readonly SlotView[]; lists?: readonly MatchSourceView[] }

/** Troubles of a route, in the sidebar, its heading and every mark of it: an offline exit on a slot using it, an exit whose pool has
 * no servers, or a rule whose ruleset slice is frozen or gone. */
export function routeTroubles(sr: RouteView, view: RouteReading): Trouble[] {
  const using = view.slots.filter((s) => s.exit.kind === "route" && s.exit.route === sr.id)
  if (using.some((s) => s.status === "failed" || s.rules.some((r) => r.status === "failed"))) {
    return [{ kind: "servers", tone: "bad", words: t("slot.exitOffline") }]
  }
  const exits: Exit[] = [sr.default, ...sr.rules.map((r) => r.exit)]
  if (exits.some((e) => ownerOf(e, view)?.view.resolved.length === 0)) return [{ kind: "empty", tone: "bad", words: t("common.noServers") }]
  const { lists } = view
  if (lists) {
    const refs = sr.rules.flatMap((r) => r.refs.flatMap((ref) => { const tr = refTrouble(ref, lists); return tr ? [tr] : [] }))
    if (refs.length > 0) {
      const tone: Tone = refs.some((tr) => tr.tone === "bad") ? "bad" : "warn"
      const words = refs.length === 1 ? (refs[0] as (typeof refs)[number]).words : tp("count.rulesetsNeedAttention", refs.length)
      return [{ kind: "lists", tone, words }]
    }
  }
  return []
}

/** A route's worst trouble's tone, which its mark takes wherever it is named; null for a route at ease. */
export const routeTone = (route: RouteView, view: RouteReading): Tone | null => worstTrouble(routeTroubles(route, view))?.tone ?? null

/** One specific rule's trouble tone on `route`: red when a slot using that rule is failed or its exit pool is empty, or its own
 * ruleset slice's worst trouble tone; null when that rule itself is healthy (so healthy rules don't inherit another rule's outage). */
export function routeRuleTone(sr: RouteView, ruleId: RuleId, view: RouteReading): Tone | null {
  const using = view.slots.filter((s) => s.exit.kind === "route" && s.exit.route === sr.id)
  if (using.some((s) => s.rules.some((r) => r.id === ruleId && r.status === "failed"))) return "bad"
  const rule = sr.rules.find((r) => r.id === ruleId)
  if (!rule) return null
  if (ownerOf(rule.exit, view)?.view.resolved.length === 0) return "bad"
  const { lists } = view
  if (lists) {
    const refs = rule.refs.flatMap((ref) => { const t = refTrouble(ref, lists); return t ? [t] : [] })
    if (refs.length > 0) return refs.some((t) => t.tone === "bad") ? "bad" : "warn"
  }
  return null
}

/** A route's rule a reference names, by its place from 1, null for one its route no longer holds. */
type UsedRule = { readonly id: RuleId; readonly n: number | null }

/** A used rule in words: "#2", or "removed rule". */
export const ruleWordsOf = ({ n }: UsedRule): string => (n === null ? t("slot.removedRule") : `#${n}`)

/** One reference in a Used by run, as plain data, so a row that holds it draws again only when what it says moves: a client, by its
 * dot, opening its tile on the Dashboard, `reverts` where its timed switch returns to what the run is of; a route, by its trouble's
 * tone, at `to` or at its `rule` (its place, from 1), named with it, `wins` where a destination test's winning rule is its, false
 * where a rule before it wins; or a pool by its kind, opening its page. */
export type Use =
  | { readonly kind: "client"; readonly id: SlotId; readonly name: string; readonly dot: SlotDotLook; readonly reverts?: boolean }
  /** The Gateway services exit, by its dot, opening its tile on the Dashboard as a client's link does. */
  | { readonly kind: "gateway"; readonly name: string; readonly dot: SlotDotLook; readonly reverts?: boolean }
  | { readonly kind: "route"; readonly id: RouteView["id"]; readonly name: string; readonly tone: Tone | null; readonly rule?: UsedRule | null; readonly to?: string; readonly wins?: boolean }
  | { readonly kind: "pool"; readonly exit: Exit; readonly name: string; readonly pool: PoolKind | null }

export const clientUse = (slot: SlotView, servers: ReadonlyMap<LineageId, ServerView>, reverts = false): Extract<Use, { kind: "client" }> => ({ kind: "client", id: slot.id, name: slot.name, dot: slotDot(slot, servers), reverts })

export const gatewayUse = (gateway: GatewayOn, servers: ReadonlyMap<LineageId, ServerView>, reverts = false): Extract<Use, { kind: "gateway" }> =>
  ({ kind: "gateway", name: t("gateway.title"), dot: gatewayDot(gateway, servers), reverts })

export const routeUse = (route: RouteView, view: RouteReading, at: { rule?: UsedRule | null; to?: string; wins?: boolean } = {}): Extract<Use, { kind: "route" }> =>
  ({ kind: "route", id: route.id, name: route.name, tone: at.rule ? (at.rule.n === null ? null : routeRuleTone(route, at.rule.id, view)) : routeTone(route, view), ...at })

/** A pool as an Exit names it, opening its page. */
export const poolUse = (exit: Exit, view: Pick<View, "groups" | "sources" | "routes">): Extract<Use, { kind: "pool" }> =>
  ({ kind: "pool", exit, name: exitWords(exit, view.groups, view.sources, new Map(), view.routes), pool: poolKind(exit, view.sources) })

/** A reference's words, as a search and a screen reader read them: "Apple TV (reverts)", "Home #2", "EU". */
export function usageWords(use: Use): string {
  switch (use.kind) {
    case "client": case "gateway": return use.reverts ? t("slot.reverts", { name: use.name }) : use.name
    case "route": return use.rule ? (use.rule.n === null ? `${use.name} · ${ruleWordsOf(use.rule)}` : `${use.name} ${ruleWordsOf(use.rule)}`) : use.name
    case "pool": return use.name
  }
}

/** Who a pasted server's removal reaches, as a Used by names them: the clients, the Gateway services exit among them, and routes that
 * name it as their Exit, which keep the daemon from removing it, and otherwise the clients whose traffic it carries now through a
 * group or a source, which switch to another of its servers. */
export function removalReach(view: View | undefined, servers: ReadonlyMap<LineageId, ServerView>, id: LineageId): { pinned: Use[]; carried: Use[] } {
  if (!view) return { pinned: [], carried: [] }
  const names = (exit: Exit | undefined) => exit?.kind === "server" && exit.server === id
  const gw = gatewayOn(view.gateway)
  const clients = [
    ...view.slots.map((slot) => ({ slot, use: (reverts?: boolean): Use => clientUse(slot, servers, reverts) })),
    ...(gw ? [{ slot: gatewaySlot(gw), use: (reverts?: boolean): Use => gatewayUse(gw, servers, reverts) }] : []),
  ]
  const ruled = (s: SlotView) => s.rules.some((r) => names(r.exit))
  const pinning = clients.filter(({ slot: s }) => names(s.exit) || names(s.revert?.exit) || ruled(s))
  const pinned = [
    ...pinning.map(({ slot: s, use }) => use(!names(s.exit) && !ruled(s))),
    ...view.routes.filter((r) => names(r.default) || r.rules.some((rule) => names(rule.exit))).map((r) => routeUse(r, view)),
  ]
  const carried = clients.filter((c) => !pinning.includes(c) && (c.slot.appliedServer === id || c.slot.rules.some((r) => r.appliedServer === id))).map(({ use }) => use())
  return { pinned, carried }
}

/** A pool's or a route's clients: each on it, then each whose timed switch returns to it, the Gateway services exit last of each, as
 * the daemon's `usedBy` lists it. */
const clientUses = ({ slots, gateway }: Pick<View, "slots" | "gateway">, servers: ReadonlyMap<LineageId, ServerView>, on: (exit: Exit) => boolean): Use[] => {
  const gw = gatewayOn(gateway)
  return [
    ...slots.filter((slot) => on(slot.exit)).map((slot) => clientUse(slot, servers)),
    ...(gw && on(gw.exit) ? [gatewayUse(gw, servers)] : []),
    ...slots.filter((slot) => slot.revert !== null && on(slot.revert.exit)).map((slot) => clientUse(slot, servers, true)),
    ...(gw?.revert && on(gw.revert.exit) ? [gatewayUse(gw, servers, true)] : []),
  ]
}

/** What takes a pool: its clients, then each route with a rule or Everything else on it. */
export const poolUses = (exit: Exit, view: View, servers: ReadonlyMap<LineageId, ServerView>): Use[] => [
  ...clientUses(view, servers, (e) => sameExit(e, exit)),
  ...view.routes.filter((route) => sameExit(route.default, exit) || route.rules.some((rule) => sameExit(rule.exit, exit))).map((route) => routeUse(route, view)),
]

/** What takes a route: its clients. */
export const routeUses = (route: Pick<RouteView, "id">, view: Pick<View, "slots" | "gateway">, servers: ReadonlyMap<LineageId, ServerView>): Use[] =>
  clientUses(view, servers, (e) => e.kind === "route" && e.route === route.id)
