import { ipv4Network } from "../../shared/ipv4.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, mock, test } from "node:test"
import { setLocale } from "./i18n.ts"
import { expiryWords, standingOf } from "./troubles.ts"
import type { HostInterface, ListenerBridge, SmartDNSBridge, BuiltInExitView, Exit, GatewayView, HostView, LineageId, GroupView, LeafExit, RouteId, RouteView, RuleId, ServerView, SlotId, SlotRuleView, SlotView, SourceView, VpnClients } from "./schema.ts"
import { allowBatch, allowChoices, allowNetworks, MAX_ALLOW, appWords, losesGatewayServer, failsOpen, allowLabel, GATEWAY_APPS, GATEWAY_ID, gatewayDot, gatewayOf, gatewayUse, gatewayWarns, bridgeChoices, bridgeLabel, bridgeName, endpointFault, isInert, isReservedPort, lanBridges, LISTEN_PORTS, listedApps, listenerBoard, listenerFault, listenerPartialFault, listenerPartialWords, listenerPlace, listenerProtocolNote, listenerWords, osWaits, portOf, sortedAllow, removalReach, routeUses, slotUse, TARGET_PORTS, turnOffConflict, usernameTrouble, bridgeHolder, networkPeers, clientClaims, ingressWords, isFeatureUnsupported, slotUnsupported, unsupportedWords, networksLabel, networksTitle, smartDnsBridgeFault, smartDnsExposure, smartDnsFailedBridges, smartDnsFault, smartDnsState, smartDnsWarnings, warnedNetworks, type GatewayOn, type Listener, type SmartDns } from "./slots.ts"
import { freeBridges } from "./network-scope.ts"
import { boardBoxes, carryGroupWords, groupCarries, poolKind, routeUse, type Carry, carryExit, carryName, singleServer, exitSegment, routeNote, routeNoteWords, dotWords, pastDownWords, boardOutages, outageOf, drawnServer, exitServers, exitWords, isNameTaken, nextSlotName, ownerOf, planFaultWords, referencedServers, routeLine, routesOf, ruleRoute, slotDot, slotLine, switchingTo, toRuleInput, unestablished, usageWords, type LineFacts, type Route } from "./slots.ts"

const sample = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../tests/wire/${name}.json`, import.meta.url), "utf8")) as T
const SLOT: SlotView = { ...sample<SlotView>("SlotView.serving"), ingress: { kind: "vpnClient" } }
/* The view holds the Gateway services exit as its slot at the id `gateway` and the host's facts: made here from the exit's answer. */
const GATEWAY_VIEW = sample<Extract<GatewayView, { enabled: true }>>("GatewayView.on")
const CAPABILITIES = { base: { supported: true }, policyRouting: { supported: true }, network: { supported: true }, vpnClient: { supported: true }, gateway: { supported: true } }
const HOST: HostView = { hostname: "gateway", available: GATEWAY_VIEW.available, osStatus: GATEWAY_VIEW.osStatus, interfaces: [], capabilities: CAPABILITIES }
const gatewaySlotOf = ({ enabled: _on, scope, available: _apps, osStatus: _os, runtime, ...rest }: typeof GATEWAY_VIEW): SlotView =>
  ({ ...rest, ingressApplying: false, name: "Gateway services", runtime: { ...runtime, networkId: null, networkEstablished: true }, ingress: { kind: "gateway", scope } })
const GATEWAY_SLOT = gatewaySlotOf(GATEWAY_VIEW)

test("removing a server or source can empty one rule of the gateway's return route", () => {
  const view = sample<NonNullable<Parameters<typeof losesGatewayServer>[0]>>("View.board")
  const first = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
  const second = { ...first, id: "b" as LineageId, source: "other" as ServerView["source"] }
  const servers = new Map([[first.id, first], [second.id, second]])
  const route = view.routes[0]
  route.default = { kind: "direct" }
  route.rules = [route.rules[0]]
  const back: Exit = { kind: "route", route: route.id }
  view.slots = [{ ...GATEWAY_SLOT, exit: { kind: "direct" }, revert: { exit: back, at: "2026-12-13T12:00:00Z" } }]
  const removes = (s: ServerView) => s.source === first.source
  assert.equal(losesGatewayServer(view, servers, removes), false, "there is an independent second member")
  servers.set(second.id, { ...second, presence: "missing" })
  assert.equal(losesGatewayServer(view, servers, removes), true, "a missing member cannot take over")
  view.slots[0].revert = null
  assert.equal(losesGatewayServer(view, servers, removes), false, "the unused route no longer matters")
  view.slots[0].exit = back
  assert.equal(losesGatewayServer(view, servers, (s) => s.id === first.id), true, "the route is now live")
})
const GATEWAY = gatewayOf({ slots: [GATEWAY_SLOT], host: HOST }) as GatewayOn
/** A LAN proxy on the serving slot's route. */
const PROXY: Listener = (({ unifi: _unifi, ...rest }) => ({ ...rest, id: "p1" as SlotId, name: "Proxy 1", ingress: { kind: "proxy", interfaces: ["br0"], port: 1080, allow: [], username: "", udp: true }, endpoints: [{ bridge: "br0", addresses: ["192.168.1.1"], ready: true }] }))(SLOT) as Listener
/** A host of three networks, the first on two subnets. */
const at = (name: string, address: string, network?: string): HostInterface => ({ name, address, prefix: `${address.slice(0, address.lastIndexOf("."))}.0/24`, ipv6: false, ...(network && { network }) })
const LAN = [at("br0", "192.168.1.1", "Default"), at("br0", "192.168.2.1", "Default"), at("br20", "192.168.20.1", "IoT"), at("br30", "192.168.30.1")]
/** A view of `slots` on this host, the gateway's among them where it is on. */
const onHost = (slots: SlotView[]) => ({ slots, host: HOST })
const slot = (id: string, minute: number): SlotView => ({ ...SLOT, id: id as SlotView["id"], name: id, createdAt: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString() })
const clients = (known: boolean, ...foreign: string[]): VpnClients => ({ known, limit: 8, foreign: foreign.map((id) => ({ id, name: `client ${id}`, enabled: true, trouble: null, retained: false, routes: [] })) })
const shape = (slots: SlotView[], c: VpnClients) => {
  const board = boardBoxes(slots, c)
  return { ...board, boxes: board.boxes.map((b) => (b.kind === "slot" ? b.slot.id : b.kind === "foreign" ? b.id : b.kind)) }
}

describe("boardBoxes", () => {
  test("foreign clients by network ID, then our slots oldest first, then free, 8 in all", () => {
    assert.deepEqual(shape([slot("b", 10), slot("a", 2)], clients(true, "n2", "n1")), {
      boxes: ["n1", "n2", "a", "b", "free", "free", "free", "free"], free: 4, used: 4, overflow: 0,
    })
  })

  test("a new slot lands after the older ones, whatever its name", () => {
    assert.deepEqual(shape([slot("a", 30), slot("z", 1)], clients(true)).boxes.slice(0, 2), ["z", "a"])
  })

  test("two slots made in the same moment keep a stable order, by id", () => {
    assert.deepEqual(shape([slot("b", 1), slot("a", 1)], clients(true)).boxes.slice(0, 2), ["a", "b"])
  })

  test("without a read of UniFi, no box is free and foreign rows are absent", () => {
    assert.deepEqual(shape([slot("a", 1)], clients(false, "n1")), {
      boxes: ["a", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown"], free: 0, used: 1, overflow: 0,
    })
  })

  test("past 8, every row shows, nothing is free, and the overflow is counted", () => {
    const eight = Array.from({ length: 8 }, (_, i) => slot(`s${i}`, i + 1))
    const board = shape(eight, clients(true, "n1", "n2"))
    assert.equal(board.boxes.length, 10)
    assert.deepEqual(board.boxes.slice(0, 2), ["n1", "n2"])
    assert.equal(board.free, 0)
    assert.equal(board.used, 10, "foreign clients count toward UniFi's limit")
    assert.equal(board.overflow, 2)
  })

  test("exactly 8 is full with no overflow", () => {
    const board = shape(Array.from({ length: 6 }, (_, i) => slot(`s${i}`, i + 1)), clients(true, "n1", "n2"))
    assert.equal(board.boxes.length, 8)
    assert.equal(board.free, 0)
    assert.equal(board.overflow, 0)
  })

  test("without a read of UniFi, slots past the limit still all show", () => {
    const board = shape(Array.from({ length: 9 }, (_, i) => slot(`s${i}`, i + 1)), clients(false))
    assert.equal(board.boxes.length, 9)
    assert.equal(board.free, 0)
    assert.equal(board.overflow, 1)
  })

  test("free and unknown boxes know their position past the taken ones", () => {
    const { boxes } = boardBoxes([slot("a", 1)], clients(false))
    assert.deepEqual(boxes[1], { kind: "unknown", position: 2 })
    assert.deepEqual(boxes[7], { kind: "unknown", position: 8 })
  })

  test("the wire's own samples draw a board", () => {
    assert.equal(boardBoxes([], sample<VpnClients>("VpnClients.unknown")).boxes.every((b) => b.kind === "unknown"), true)
    const known = boardBoxes([], sample<VpnClients>("VpnClients.known"))
    assert.deepEqual(known.boxes.map((b) => b.kind), ["foreign", ...Array<string>(7).fill("free")])
  })
})

describe("slotLine", () => {
  const id = (s: string) => s as ServerView["id"]
  const base = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
  const servers = new Map([[id("a"), { ...base, id: id("a"), label: "Amsterdam" }]])
  const groups = [{ id: "mine" as GroupView["id"], name: "Mine", resolved: [id("a")] }]
  const facts: LineFacts = { picking: false, unifiTrouble: null, groups, sources: [], servers, list: "read", ownerServers: null }
  const kind = (slot: SlotView, patch: Partial<LineFacts> = {}) => slotLine(slot, { ...facts, ...patch }).kind
  const unifi = (patch: Partial<NonNullable<SlotView["unifi"]>>): SlotView => ({ ...SLOT, unifi: { ...SLOT.unifi!, ...patch } })

  test("a failed slot says why, a pool's and a server's alike", () => {
    const dead = (exit: SlotView["exit"]) => slotLine({ ...SLOT, exit, status: "failed", downReason: "confirmedDead" }, facts)
    assert.deepEqual(dead({ kind: "group", group: groups[0].id }), { kind: "failed", reason: "Offline" })
    assert.deepEqual(dead({ kind: "source", source: base.source }), { kind: "failed", reason: "Offline" })
    assert.deepEqual(dead({ kind: "server", server: id("a") }), { kind: "failed", reason: "Offline" })
    assert.deepEqual(slotLine({ ...SLOT, status: "failed", downReason: null }, facts), { kind: "failed", reason: "Offline" })
    assert.deepEqual(slotLine({ ...SLOT, status: "failed", downReason: "noUsableServer" }, facts), { kind: "failed", reason: "No servers" })
  })
  test("a move in the timeline names why the slot carried nothing then, never a state still under way", () => {
    assert.equal(pastDownWords("noExit"), "No VPN exit")
    assert.equal(pastDownWords("unselected"), "No VPN exit")
    assert.equal(pastDownWords("deleting"), "Removed")
    assert.equal(pastDownWords("confirmedDead"), "Server failed")
    assert.equal(pastDownWords("serverRefused"), "Server unsupported")
    assert.equal(pastDownWords("noUsableServer"), "No server available")
    for (const reason of ["unselected", "deleting", "noUsableServer", "serverMissing", "serverRefused", "confirmedDead", "plumbingUnavailable", "noExit"] as const) {
      assert.doesNotMatch(pastDownWords(reason), /…|Connecting|Deleting/, reason)
    }
  })
  test("a pick out comes before every settled state, UniFi's first among them", () => {
    assert.equal(kind(unifi({ client: "disabled" }), { picking: true }), "picking")
    assert.equal(kind({ ...unifi({ client: "disabled" }), pending: true }), "clientDisabled")
    assert.equal(kind(unifi({ client: "deleted" })), "clientDeleted")
    assert.equal(kind(unifi({ trouble: "nameTaken" })), "clientTrouble")
    assert.equal(kind(unifi({ client: "none" })), "creatingClient")
    assert.equal(kind(unifi({ client: "none" }), { unifiTrouble: "noKey" }), "noClient", "UniFi can make none")
  })
  test("an unread VPN Client keeps its server line and dot, with or without a key", () => {
    const unread = unifi({ client: "none", known: false })
    for (const unifiTrouble of [null, "noKey"] as const) {
      assert.deepEqual(slotLine(unread, { ...facts, unifiTrouble }), slotLine(SLOT, facts))
    }
    assert.deepEqual(slotDot(unread, servers), slotDot(SLOT, servers))
  })
  test("then the daemon's move, its checks and its failure, a failed slot whose Exit has no servers in the list's words", () => {
    assert.equal(kind({ ...SLOT, pending: true }), "switching")
    assert.equal(kind({ ...SLOT, status: "checking" }), "checking")
    assert.equal(kind({ ...SLOT, status: "failed" }, { ownerServers: 0 }), "ownerEmpty")
    assert.equal(kind({ ...SLOT, status: "failed", exit: { kind: "server", server: id("a") } }, { ownerServers: 0 }), "failed", "a server Exit has no owner")
    assert.equal(kind({ ...SLOT, runtime: { ...SLOT.runtime, networkEstablished: false } }), "notConnected")
  })
  test("a serving slot with no handshake is connecting while that is new and then not connected, and every other state is its own meanwhile", () => {
    const unestablished = { ...SLOT, runtime: { ...SLOT.runtime, networkEstablished: false } }
    assert.equal(kind(unestablished, { connecting: true }), "connecting")
    assert.equal(kind(unestablished, { connecting: false }), "notConnected")
    assert.equal(kind(unestablished), "notConnected")
    assert.equal(kind(SLOT, { connecting: true }), "on", "a handshake ends it")
    assert.equal(kind({ ...unestablished, pending: true }, { connecting: true }), "switching")
    assert.equal(kind({ ...unestablished, status: "checking" }, { connecting: true }), "checking")
    assert.equal(kind({ ...unestablished, unifi: { ...SLOT.unifi!, client: "disabled" } }, { connecting: true }), "clientDisabled")
  })
  test("then its server: Pending while the list is read, the failed mark once that read failed, the dash where none is named", () => {
    assert.deepEqual(slotLine(SLOT, facts), { kind: "on", server: servers.get(id("a")), lastKnown: false })
    assert.equal(kind(SLOT, { list: "waiting" }), "readingServer")
    assert.deepEqual(slotLine(SLOT, { ...facts, list: "failed", servers: new Map() }), { kind: "serverUnread", server: "a" })
    assert.equal(kind(SLOT, { servers: new Map(), groups: [{ ...groups[0], resolved: [] }] }), "switching", "a server its Exit doesn't hold is a move")
    assert.equal(kind({ ...SLOT, exit: { kind: "block" }, status: "block", server: null, appliedServer: null }), "unplaced")
  })
})

describe("a settled slot no pass vouches for", () => {
  const id = (s: string) => s as ServerView["id"]
  const base = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
  const servers = new Map([[id("a"), { ...base, id: id("a"), label: "Amsterdam" }], [id("b"), { ...base, id: id("b"), label: "Berlin" }]])
  const groups = [{ id: "mine" as GroupView["id"], name: "Mine", resolved: [id("a"), id("b")] }]
  const facts: LineFacts = { picking: false, unifiTrouble: null, groups, sources: [], servers, list: "read", ownerServers: null }
  /* The runtime's last pass could vouch for no server: none applied, its phase unknown. */
  const unvouched: SlotView = { ...SLOT, appliedServer: null, runtime: { ...SLOT.runtime, phase: "unknown", applied: { kind: "down", reason: "unselected" } } }

  test("isn't switching: its line stands on its last known server, which its box draws as applied", () => {
    assert.equal(switchingTo(unvouched, groups, [], servers), null)
    assert.deepEqual(slotLine(unvouched, facts), { kind: "on", server: servers.get(id("a")), lastKnown: true })
    assert.equal(drawnServer(unvouched), "a")
  })
  test("a move still pending in a pass that vouches for nothing still switches", () => {
    assert.equal(slotLine({ ...unvouched, pending: true }, facts).kind, "switching")
    assert.equal(drawnServer({ ...unvouched, pending: true }), null)
  })
  test("a slot whose applied server isn't its server still switches, whatever the phase", () => {
    assert.equal(slotLine({ ...unvouched, appliedServer: id("b") }, facts).kind, "switching")
  })
  test("a server the runtime proved keeps its plain line when only its link went unsampled", () => {
    assert.deepEqual(slotLine({ ...SLOT, runtime: { ...SLOT.runtime, phase: "unknown" } }, facts), { kind: "on", server: servers.get(id("a")), lastKnown: false })
  })
  test("a ready pass that read nothing of the core draws no server", () => {
    assert.equal(drawnServer({ ...unvouched, runtime: { ...unvouched.runtime, phase: "ready" } }), null)
  })
})

/** A rule of SLOT in one state, its server `on` where it has one. */
const ruleOf = (status: SlotRuleView["status"], on: string | null = status === "serving" ? "a" : null, patch: Partial<SlotRuleView> = {}): SlotRuleView => ({
  id: `r-${status}` as SlotRuleView["id"], exit: { kind: "group", group: "mine" as GroupView["id"] }, status, downReason: status === "failed" ? "noUsableServer" : null,
  server: on as ServerView["id"], appliedServer: on as ServerView["id"], applied: on === null ? { kind: "down", reason: "unselected" } : { kind: "up", server: on as ServerView["id"] }, leavingBy: null, pending: false, entriesPending: false, ...patch,
})
const inState = (status: SlotView["status"], rules: SlotRuleView[] = [], patch: Partial<SlotView> = {}): SlotView => ({
  ...SLOT, status, downReason: status === "failed" ? "noUsableServer" : null, server: status === "serving" ? SLOT.server : null, appliedServer: status === "serving" ? SLOT.appliedServer : null, rules, ...patch,
})

describe("slotDot", () => {
  const base = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
  const rated = (id: string, verdict: "succeeded" | "failed", current: boolean): [ServerView["id"], ServerView] => [id as ServerView["id"], { ...base, id: id as ServerView["id"], health: { ...base.health, verdict, current, checkedAt: new Date().toISOString() } }]
  const servers = new Map([rated("a", "succeeded", true), rated("good", "succeeded", true), rated("bad", "failed", true), rated("dormant", "succeeded", false)])
  const dot = (slot: SlotView) => slotDot(slot, servers)
  const on = (server: string) => ({ server: server as SlotView["server"], appliedServer: server as SlotView["server"] })

  test("is faint while UniFi has no client of the slot present, and says the client's state, whatever it serves on", () => {
    const words = { disabled: "VPN Client disabled", deleted: "VPN Client deleted", none: "No VPN Client" } as const
    for (const client of ["disabled", "deleted", "none"] as const) assert.deepEqual(slotDot({ ...SLOT, pending: true, unifi: { ...SLOT.unifi!, client } }, servers), { fill: { kind: "noClient" }, words: words[client], pulse: false }, client)
  })

  test("an unestablished tunnel pulses Connecting during grace or a move, and turns amber Not connected after", () => {
    const unest = inState("direct", [ruleOf("serving")], { runtime: { ...SLOT.runtime, networkEstablished: false } })
    assert.deepEqual(slotDot(unest, servers, true), { fill: { kind: "status", status: "checking" }, words: "Connecting", pulse: true })
    assert.deepEqual(slotDot(unest, servers, false), { fill: { kind: "rated", rating: "unstable" }, words: "Not connected", pulse: false })
    assert.deepEqual(slotDot({ ...unest, pending: true }, servers, false), { fill: { kind: "status", status: "checking" }, words: "Connecting", pulse: true })
  })

  test("with no rules it is its one route's", () => {
    assert.deepEqual(dot(inState("serving")), { fill: { kind: "rated", rating: "good" }, words: "Serving", pulse: false })
    assert.deepEqual(dot(inState("serving", [], on("bad"))), { fill: { kind: "rated", rating: "bad" }, words: "Serving · Offline", pulse: false })
    assert.deepEqual(slotDot(inState("serving"), new Map()), { fill: { kind: "status", status: "serving" }, words: "Serving", pulse: false }, "the server isn't read")
    assert.deepEqual(dot(inState("checking")), { fill: { kind: "status", status: "checking" }, words: "Checking", pulse: true })
    assert.deepEqual(dot(inState("failed")), { fill: { kind: "status", status: "failed" }, words: "Offline", pulse: false })
    assert.deepEqual(dot(inState("direct")), { fill: { kind: "status", status: "direct" }, words: "Direct", pulse: false })
    assert.deepEqual(dot(inState("block")), { fill: { kind: "status", status: "block" }, words: "Block", pulse: false })
    assert.equal(dot(inState("serving", [], { pending: true })).pulse, true)
  })

  test("row 2: every route offline is Offline, whether or not the gate has closed", () => {
    for (const phase of ["closed", "ready", "unknown"] as const) {
      assert.deepEqual(dot(inState("failed", [ruleOf("failed")], { runtime: { ...SLOT.runtime, phase } })), { fill: { kind: "status", status: "failed" }, words: "Offline", pulse: false }, phase)
    }
  })

  test("row 3: a default offline beside rules that carry, or that are still checked", () => {
    assert.deepEqual(dot(inState("failed", [ruleOf("serving"), ruleOf("block"), ruleOf("failed")])), { fill: { kind: "status", status: "failed" }, words: "Everything else offline · 2 rules active", pulse: false })
    assert.equal(dot(inState("failed", [ruleOf("direct"), ruleOf("checking")])).words, "Everything else offline · 1 rule active")
    assert.deepEqual(dot(inState("failed", [ruleOf("checking"), ruleOf("failed")])), { fill: { kind: "status", status: "failed" }, words: "Everything else offline · Checking rules", pulse: true })
  })

  test("row 4: a rule offline under a default that isn't is amber, and red with a server that fails", () => {
    for (const [status, words] of [["serving", "Serving"], ["checking", "Checking"], ["direct", "Direct"], ["block", "Block"]] as const) {
      assert.deepEqual(dot(inState(status, [ruleOf("failed")])), { fill: { kind: "rated", rating: "unstable" }, words: `${words} · 1 rule offline`, pulse: status === "checking" }, status)
    }
    assert.deepEqual(dot(inState("serving", [ruleOf("failed"), ruleOf("failed")], on("bad"))).fill, { kind: "rated", rating: "bad" })
    assert.equal(dot(inState("serving", [ruleOf("failed"), ruleOf("failed")])).words, "Serving · 2 rules offline")
  })

  test("row 5: nothing carried through a server yet while something is checked", () => {
    assert.deepEqual(dot(inState("checking", [ruleOf("checking")])), { fill: { kind: "status", status: "checking" }, words: "Checking", pulse: true })
    assert.equal(dot(inState("checking", [ruleOf("direct")])).words, "Checking")
    assert.deepEqual(dot(inState("direct", [ruleOf("checking")])), { fill: { kind: "status", status: "checking" }, words: "Direct · Checking rules", pulse: true })
    assert.equal(dot(inState("block", [ruleOf("checking"), ruleOf("block")])).words, "Block · Checking rules")
  })

  test("row 6: a default checked beside rules that serve", () => {
    assert.deepEqual(dot(inState("checking", [ruleOf("serving"), ruleOf("block")])), { fill: { kind: "rated", rating: "good" }, words: "Checking default · 1 rule active", pulse: true })
    assert.equal(dot(inState("checking", [ruleOf("serving", "bad")])).words, "Checking default · 1 rule active · Offline")
  })

  test("row 7: served, by the default or by rules alone, with the worst server's reasons and what is still checked", () => {
    assert.deepEqual(dot(inState("serving", [ruleOf("serving", "good")])), { fill: { kind: "rated", rating: "good" }, words: "Serving", pulse: false })
    assert.deepEqual(dot(inState("direct", [ruleOf("serving"), ruleOf("serving", "good")])), { fill: { kind: "rated", rating: "good" }, words: "Serving (2 rules)", pulse: false })
    assert.equal(dot(inState("block", [ruleOf("serving")])).words, "Serving (1 rule)")
    assert.deepEqual(dot(inState("serving", [ruleOf("serving", "bad")])), { fill: { kind: "rated", rating: "bad" }, words: "Serving · Offline", pulse: false }, "bad over good")
    assert.equal(dot(inState("serving", [ruleOf("serving", "dormant")])).fill.kind === "rated" && dot(inState("serving", [ruleOf("serving", "dormant")])).words, "Serving", "good over unrated")
    assert.equal(dot(inState("serving", [ruleOf("serving", "dormant")], on("dormant"))).words, "Serving · Unchecked · Last checked just now")
    assert.deepEqual(dot(inState("serving", [ruleOf("checking")])), { fill: { kind: "rated", rating: "good" }, words: "Serving · Checking rules", pulse: true })
    assert.equal(dot(inState("direct", [ruleOf("serving", "unread")])).fill.kind, "status", "a server the page hasn't read")
  })

  test("row 8: Direct or Block with no rule that needs a server", () => {
    assert.deepEqual(dot(inState("direct", [ruleOf("block")])), { fill: { kind: "status", status: "direct" }, words: "Direct", pulse: false })
    assert.deepEqual(dot(inState("block", [ruleOf("direct")])), { fill: { kind: "status", status: "block" }, words: "Block", pulse: false })
  })

  test("after a restart, on servers the last landing named, it is what it serves on and not checking", () => {
    const unvouched = { appliedServer: null, runtime: { ...SLOT.runtime, phase: "unknown" as const, applied: { kind: "down" as const, reason: "unselected" as const } } }
    assert.deepEqual(dot(inState("serving", [ruleOf("serving", "bad", { appliedServer: null })], unvouched)).fill, { kind: "rated", rating: "bad" })
    assert.deepEqual(dot(inState("serving", [], unvouched)).fill, { kind: "rated", rating: "good" })
  })

  test("every combination of routes has the first row that holds, and pulses exactly while one moves or is checked", () => {
    const STATUSES = ["serving", "checking", "failed", "direct", "block"] as const
    const sets = STATUSES.flatMap((a) => [[a], ...STATUSES.map((b) => [a, b])])
    for (const own of STATUSES) for (const rules of [[], ...sets]) for (const pending of [false, true]) for (const rulePending of [false, true]) for (const phase of ["closed", "ready", "unknown"] as const) {
      const slot = inState(own, rules.map((r) => ruleOf(r, undefined, { pending: rulePending })), { pending, runtime: { ...SLOT.runtime, phase } })
      const all = [own, ...rules]
      const has = (...s: string[]) => all.some((x) => s.includes(x))
      const n = (...s: string[]) => rules.filter((x) => s.includes(x)).length
      const name = `${own} / ${rules.join(", ")}`
      const { fill, words, pulse } = dot(slot)
      const want = has("failed") && !has("serving", "direct", "block") && !has("checking") ? ["failed", "Offline"]
        : own === "failed" ? ["failed", "Everything else offline"]
        : n("failed") > 0 ? ["unstable", "offline"]
        : !has("serving") && has("checking") ? ["checking", "Checking"]
        : own === "checking" ? ["good", "Checking default"]
        : has("serving") ? ["good", "Serving"]
        : [own, own === "direct" ? "Direct" : "Block"]
      const drawn = fill.kind === "rated" ? fill.rating : fill.kind === "status" ? fill.status : "none"
      assert.equal(drawn, want[0] === "unstable" ? "unstable" : want[0], name)
      assert.ok(words.includes(want[1]), `${name}: ${words}`)
      assert.equal(pulse, has("checking") || pending || (rules.length > 0 && rulePending), name)
    }
  })
})

describe("a slot's routes", () => {
  const id = (s: string) => s as ServerView["id"]
  const base = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
  const servers = new Map([[id("a"), { ...base, id: id("a"), label: "Amsterdam" }], [id("b"), { ...base, id: id("b"), label: "Berlin" }]])
  const groups = [{ id: "mine" as GroupView["id"], name: "Mine", resolved: [id("a")] }]
  const facts: LineFacts = { picking: false, unifiTrouble: null, groups, sources: [], servers, list: "read", ownerServers: null }
  const line = (route: Route, patch: Partial<LineFacts> = {}) => routeLine(route, { ...facts, ...patch })

  test("are its default and its rules in order", () => {
    const slot = inState("direct", [ruleOf("serving"), ruleOf("block")])
    assert.deepEqual(routesOf(slot).map((r) => r.status), ["direct", "serving", "block"])
  })
  test("a rule's line is its own: on its server, moving, checked, offline, whatever its slot's tunnel", () => {
    const slot = inState("direct", [], { runtime: { ...SLOT.runtime, networkEstablished: false } })
    const of = (rule: SlotRuleView) => ruleRoute(slot, rule)
    assert.deepEqual(line(of(ruleOf("serving"))), { kind: "on", server: servers.get(id("a")), lastKnown: false })
    assert.deepEqual(line(of(ruleOf("checking"))), { kind: "checking" })
    assert.deepEqual(line(of(ruleOf("failed"))), { kind: "failed", reason: "No servers" })
    assert.deepEqual(line(of(ruleOf("failed", null, { downReason: "confirmedDead", exit: { kind: "server", server: id("a") } }))), { kind: "failed", reason: "Offline" })
    assert.equal(line(of(ruleOf("serving", "a", { pending: true }))).kind, "switching")
    assert.deepEqual(line(of(ruleOf("block", null, { exit: { kind: "block" } }))), { kind: "unplaced" })
  })
  test("a failed pool is empty by its members, and a pool with members and none up is Offline, whatever reason the daemon gives", () => {
    const group = { kind: "group", group: groups[0].id } as const
    const failed = (downReason: SlotRuleView["downReason"]) => ruleRoute(inState("direct"), ruleOf("failed", null, { exit: group, downReason }))
    assert.deepEqual(line(failed("noUsableServer"), { ownerServers: 0 }), { kind: "ownerEmpty", exit: group })
    assert.deepEqual(line(failed("noUsableServer"), { ownerServers: 3 }), { kind: "ownerOffline", exit: group }, "noUsableServer of a full pool")
    assert.deepEqual(line(failed("confirmedDead"), { ownerServers: 3 }), { kind: "ownerOffline", exit: group })
    assert.deepEqual(line(failed(null), { ownerServers: 3 }), { kind: "ownerOffline", exit: group })
    assert.deepEqual(line(failed("serverRefused"), { ownerServers: 3 }), { kind: "failed", reason: "Server unsupported" }, "a reason of its own stays")
    assert.deepEqual(slotLine(inState("failed", [], { exit: group, downReason: "noUsableServer" }), { ...facts, ownerServers: 2 }), { kind: "ownerOffline", exit: group })
  })
  test("All servers is an owner as a group is, empty or not", () => {
    const all = (status: SlotRuleView["status"], on: string | null) => ruleRoute(inState("direct"), ruleOf(status, on, { exit: { kind: "all" } }))
    assert.deepEqual(line(all("failed", null), { ownerServers: 0 }), { kind: "ownerEmpty", exit: { kind: "all" } })
    assert.equal(line(all("failed", null)).kind, "failed")
    assert.equal(line(all("serving", "b")).kind, "on")
    const slot = inState("failed", [], { exit: { kind: "all" } })
    assert.deepEqual(slotLine(slot, { ...facts, ownerServers: 0 }), { kind: "ownerEmpty", exit: { kind: "all" } })
  })
  test("a tunnel with no handshake is a trouble while any route needs it, and none for Direct and Block alone", () => {
    const without = (slot: SlotView) => ({ ...slot, runtime: { ...slot.runtime, networkEstablished: false } })
    assert.equal(unestablished(without(inState("serving"))), true)
    assert.equal(unestablished(without(inState("direct"))), false)
    assert.equal(unestablished(without(inState("direct", [ruleOf("block")]))), false)
    assert.equal(slotLine(without(inState("direct", [ruleOf("serving")], { exit: { kind: "direct" } })), facts).kind, "notConnected")
    assert.equal(slotLine(without(inState("direct", [ruleOf("serving")], { exit: { kind: "direct" } })), { ...facts, connecting: true }).kind, "connecting")
    assert.equal(slotLine(without(inState("failed", [ruleOf("serving")])), facts).kind, "failed", "the default's own trouble comes first")
    assert.equal(slotLine(without(inState("direct", [ruleOf("serving")], { exit: { kind: "direct" }, unifi: { ...SLOT.unifi!, client: "disabled" } })), facts).kind, "clientDisabled")
  })
  test("a rule as sent is its id, its entries, its refs and its Exit alone, and a new one leaves its id out", () => {
    const stored = { id: "r1" as SlotRuleView["id"], inline: ["domain:a.example"], refs: [{ source: "l1" as never, slice: "" }], exit: { kind: "group" as const, group: "mine" as GroupView["id"] }, domains: 1, ips: 0 }
    assert.deepEqual(toRuleInput(stored), { id: "r1", inline: ["domain:a.example"], refs: [{ source: "l1", slice: "" }], exit: { kind: "group", group: "mine" } })
    assert.deepEqual(Object.keys(toRuleInput({ ...stored, id: null })), ["inline", "refs", "exit"])
  })
})

describe("dotWords", () => {
  test("a slot's dot says its state", () => {
    assert.equal(dotWords({ ...SLOT, status: "serving" }), "Serving")
    assert.equal(dotWords({ ...SLOT, status: "checking" }), "Checking")
    assert.equal(dotWords({ ...SLOT, status: "failed" }), "Offline", "as the tile's badge and the board's summary say it")
    assert.equal(dotWords({ ...SLOT, status: "direct" }), "Direct")
    assert.equal(dotWords({ ...SLOT, status: "block" }), "Block")
  })
})

describe("exitServers", () => {
  test("lists every server its source lists or misses, and no tombstone", () => {
    const server = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
    const servers = [
      { ...server, id: "k" as ServerView["id"], presence: "present" as const },
      { ...server, id: "m" as ServerView["id"], presence: "missing" as const },
      { ...server, id: "t" as ServerView["id"], presence: "tombstone" as const },
    ]
    assert.deepEqual(exitServers(servers).map((s) => s.id), ["k", "m"])
  })
})

describe("referencedServers", () => {
  test("names a slot's Exit and its revert's, a route's default and rules' Exits, and every group's ticks", () => {
    const id = (x: string) => x as ServerView["id"]
    const route = sample<RouteView>("RouteView.sr-split")
    const group = sample<GroupView>("GroupView.mine")
    const named = referencedServers({
      slots: [{ ...SLOT, exit: { kind: "server", server: id("a") }, revert: { exit: { kind: "server", server: id("b") }, at: "2026-11-04T12:00:00Z" } }],
      routes: [{ ...route, default: { kind: "server", server: id("c") }, rules: route.rules.map((r, i) => (i === 0 ? { ...r, exit: { kind: "server", server: id("d") } } : r)) }],
      groups: [{ ...group, ticked: [id("e")] }],
    })
    const gateway = referencedServers({ slots: [{ ...GATEWAY_SLOT, exit: { kind: "server", server: id("f") }, revert: { exit: { kind: "server", server: id("g") }, at: "2026-11-04T12:00:00Z" } }], routes: [], groups: [] })
    for (const x of ["f", "g"]) assert.ok(gateway.has(id(x)), x)
    for (const x of ["a", "b", "c", "d", "e"]) assert.ok(named.has(id(x)), x)
    assert.equal(referencedServers({ slots: [SLOT], routes: [], groups: [] }).size, SLOT.exit.kind === "server" ? 1 : 0)
  })

  test("names no tick of a group whose box is off, since it holds none of them", () => {
    const id = (x: string) => x as ServerView["id"]
    const group = sample<GroupView>("GroupView.mine")
    const named = (box: GroupView["members"]["box"]) => referencedServers({ slots: [], routes: [], groups: [{ ...group, members: { ...group.members, box }, ticked: [id("e")] }] })
    assert.equal(named(null).has(id("e")), false)
    assert.equal(named("ticked").has(id("e")), true)
    assert.equal(named("unticked").has(id("e")), true, "an unticked box still reads its ticks")
  })
})

describe("nextSlotName", () => {
  test("takes the lowest number no VPN Client on the board has", () => {
    const vpn = { kind: "vpnClient" } as const
    assert.equal(nextSlotName([], { foreign: [] }, "vpnClient"), "Client 1")
    assert.equal(nextSlotName([{ name: "Client 1", ingress: vpn }, { name: "EU", ingress: vpn }], { foreign: [{ id: "n", name: "Client 2", enabled: true, trouble: null, retained: false, routes: [] }] }, "vpnClient"), "Client 3")
  })
  test("passes a name whatever the case of its letters", () => {
    assert.equal(nextSlotName([{ name: "CLIENT 1", ingress: { kind: "vpnClient" } }], { foreign: [{ id: "n", name: "client 2", enabled: true, trouble: null, retained: false, routes: [] }] }, "vpnClient"), "Client 3")
  })
  test("a proxy's and a forward's count on their own, and the Gateway services exit's name is no one's", () => {
    const proxy = { name: "Proxy 1", ingress: PROXY.ingress }
    assert.equal(nextSlotName([proxy, { name: "Client 1", ingress: { kind: "vpnClient" } }], { foreign: [] }, "proxy"), "Proxy 2")
    assert.equal(nextSlotName([proxy], { foreign: [] }, "forward"), "Port forward 1")
    assert.equal(nextSlotName([{ name: "Client 1", ingress: GATEWAY_SLOT.ingress }], { foreign: [] }, "vpnClient"), "Client 1")
  })
  test("is in the page's language, but for a VPN Client's, which UniFi gets", async () => {
    await setLocale("ru")
    try {
      const proxy = { name: "ПРОКСИ 1", ingress: PROXY.ingress }
      assert.deepEqual((["proxy", "forward", "smartDns", "vpnClient"] as const).map((kind) => nextSlotName([proxy], { foreign: [] }, kind)), ["Прокси 2", "Проброс порта 1", "Сеть 1", "Client 1"])
    } finally {
      await setLocale("en")
    }
  })
})

describe("isNameTaken", () => {
  const view = { slots: [{ id: "a" as SlotView["id"], name: "EU", ingress: { kind: "vpnClient" } as const }, { id: "b" as SlotView["id"], name: "Home", ingress: PROXY.ingress }], vpnClients: clients(true, "office") }
  test("by another slot or a foreign VPN Client, trimmed and whatever the case of its letters", () => {
    assert.equal(isNameTaken("home", view), true)
    assert.equal(isNameTaken("  HOME ", view, view.slots[0].id), true)
    assert.equal(isNameTaken("Client OFFICE", view), true)
    assert.equal(isNameTaken("Lab", view), false)
  })
  test("a slot's own name is not taken from it", () => {
    assert.equal(isNameTaken("eu", view, view.slots[0].id), false)
    assert.equal(isNameTaken("eu", view), true)
  })
})

describe("exitWords", () => {
  test("says a group, subscription or route is gone and a server unknown, and doesn't claim that while servers are unread", () => {
    const id = "x" as ServerView["id"]
    assert.equal(exitWords({ kind: "group", group: "g" as GroupView["id"] }, [], [], new Map()), "Removed group")
    assert.equal(exitWords({ kind: "source", source: "s" as SourceView["id"] }, [], [], new Map()), "Removed source")
    assert.equal(exitWords({ kind: "route", route: "sr" as never }, [], [], new Map()), "Removed route")
    assert.equal(exitWords({ kind: "server", server: id }, [], [], new Map()), "Unknown server")
  })
  test("names what it finds", () => {
    assert.equal(exitWords({ kind: "direct" }, [], [], new Map()), "Direct")
    assert.equal(exitWords({ kind: "block" }, [], [], new Map()), "Block")
    assert.equal(exitWords({ kind: "all" }, [], [], new Map()), "All servers")
    assert.equal(exitWords({ kind: "source", source: "s" as SourceView["id"] }, [], [{ id: "s" as SourceView["id"], name: "Aurora" }], new Map()), "Aurora")
    assert.equal(exitWords({ kind: "route", route: "sr" as never }, [], [], new Map(), [{ id: "sr" as never, name: "Home" }]), "Home")
  })
})

describe("switchingTo", () => {
  const id = (s: string) => s as ServerView["id"]
  const base = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
  const servers = new Map([["ams", "Amsterdam", "aurora"], ["fra", "Frankfurt", "aurora"], ["osl", "Oslo", "other"]].map(([s, label, source]) => [id(s), { ...base, id: id(s), label, source: source as SourceView["id"] }]))
  const groups = [{ id: "eu" as GroupView["id"], name: "Europe", resolved: [id("ams"), id("fra")] }]
  const sources = [{ id: "aurora" as SourceView["id"], name: "Aurora" }]
  /* Serving Amsterdam, applied. */
  const on = { ...SLOT, exit: { kind: "group" as const, group: groups[0].id }, status: "serving" as const, server: id("ams"), appliedServer: id("ams"), pending: false }
  const line = (slot: SlotView, known = servers) => {
    const moving = switchingTo(slot, groups, sources, known)
    return moving && `${moving.server?.label ?? "-"} ${moving.words}`
  }
  const toFra = { kind: "server" as const, server: id("fra") }
  const toAurora = { kind: "source" as const, source: sources[0].id }

  test("says nothing while the runtime shows the server the daemon is on", () => {
    assert.equal(line(on), null)
    assert.equal(line({ ...on, exit: toAurora }), null, "an Exit that still allows the server moves nothing")
    assert.equal(line({ ...on, exit: toAurora }, new Map()), null, "nor does a source whose servers aren't read")
  })
  test("names the Exit while the daemon is still on a server it doesn't allow", () => {
    assert.equal(line({ ...on, exit: toFra }), "- Switching to Frankfurt", "the Exit's words, with no server chosen")
    assert.equal(line({ ...on, exit: toAurora, server: id("osl"), appliedServer: id("osl") }), "- Switching to Aurora", "a server outside the source isn't the choice")
    assert.equal(line({ ...on, exit: toAurora, server: null, pending: true }), "- Switching to Aurora")
  })
  test("names the server the daemon chose until the runtime shows it", () => {
    assert.equal(line({ ...on, exit: toFra, server: id("fra"), pending: true }), "Frankfurt Switching to Frankfurt")
    assert.equal(line({ ...on, exit: toFra, server: id("fra") }), "Frankfurt Switching to Frankfurt", "the runtime still shows the old server")
    assert.equal(line({ ...on, exit: toAurora, server: id("fra"), pending: true }), "Frankfurt Switching to Frankfurt")
    assert.equal(line({ ...on, server: id("fra"), appliedServer: id("fra"), pending: true }), "Frankfurt Switching to Frankfurt", "a move the readback hasn't shown")
    assert.equal(line({ ...on, exit: toAurora, server: id("fra"), appliedServer: id("fra") }), null)
  })
  test("All servers allows every server, so only a new choice of it moves, and names itself while it has none", () => {
    const all = { ...on, exit: { kind: "all" as const } }
    for (const server of ["ams", "osl"]) assert.equal(line({ ...all, server: id(server), appliedServer: id(server) }), null, server)
    assert.equal(line({ ...all, server: id("gone"), appliedServer: id("gone") }), null, "one the page hasn't read")
    assert.equal(line({ ...all, server: id("osl") }), "Oslo Switching to Oslo")
    assert.equal(line({ ...all, server: null, pending: true }), "- Switching to All servers")
    assert.equal(line({ ...all, server: null, pending: true }, new Map()), "- Switching to All servers")
  })
  test("says Switching alone while the server it names can't be read", () => {
    const toAms = { kind: "server" as const, server: id("ams") }
    assert.equal(line({ ...on, exit: toAms, server: id("ams"), appliedServer: id("fra") }, new Map()), "- Switching", "never Unknown server")
    assert.equal(line({ ...on, exit: toAms, server: null, pending: true }, new Map()), "- Switching")
    assert.equal(line({ ...on, exit: toAurora, server: id("osl"), appliedServer: id("fra"), pending: true }, new Map()), "- Switching to Aurora", "an Exit whose name is read keeps it")
  })
  test("gives the line back to a checking or failed slot", () => {
    const landed = { ...on, exit: toAurora, server: null, pending: true }
    assert.equal(line({ ...landed, status: "checking", downReason: null }), null)
    assert.equal(line({ ...landed, status: "failed", downReason: "noUsableServer" }), null)
  })
  test("Direct and Block switch until the runtime leaves the server and shows the move", () => {
    const direct = { ...on, exit: { kind: "direct" as const }, status: "direct" as const, server: null }
    assert.equal(line(direct), "- Switching to Direct")
    assert.equal(line({ ...direct, appliedServer: null, pending: true }), "- Switching to Direct")
    assert.equal(line({ ...direct, appliedServer: null }), null)
    assert.equal(line({ ...direct, exit: { kind: "block" }, status: "block", appliedServer: null }), null, "a closed Block slot isn't moving")
  })
})

describe("a subscription's expiry, as the list and the source's heading say it", () => {
  const remote = sample<SourceView>("SourceView.remote")
  const expires = new Date(2026, 10, 13, 23, 0)
  const said = (now: Date) => {
    if (remote.origin.kind !== "remote") throw new Error("SourceView.remote isn't remote")
    const quota = { upload: null, download: null, limit: null, expires: expires.toISOString(), refills: null, observedAt: null }
    const source: SourceView = { ...remote, origin: { ...remote.origin, fetch: { ...remote.origin.fetch, failures: 0 }, provider: { ...remote.origin.provider, quota } } }
    mock.timers.enable({ apis: ["Date"], now })
    try {
      const { facts, troubles } = standingOf(source, [], null, now.getTime())
      const expiry = facts?.expiry
      assert.ok(expiry && (expiry.kind === "expires" || expiry.kind === "expired"))
      return {
        list: troubles.find((t) => t.kind === "expiry")?.words,
        heading: expiryWords(expiry),
      }
    } finally {
      mock.timers.reset()
    }
  }

  test("three days before, it expires", () => {
    assert.deepEqual(said(new Date(2026, 10, 10, 23, 0)), { list: "Expires in 3d", heading: "Expires in 3d" })
  })
  test("on its last day, until its time has passed, it expires, in hours and then minutes", () => {
    for (const [now, left] of [[new Date(2026, 10, 13, 0, 0), "23h"], [new Date(2026, 10, 13, 12, 0), "11h"], [new Date(expires.getTime() - 1), "1m"]] as const) {
      assert.deepEqual(said(now), { list: `Expires in ${left}`, heading: `Expires in ${left}` }, now.toString())
    }
  })
  test("once its time has passed, it expired", () => {
    for (const [now, ago] of [[expires, "1m"], [new Date(expires.getTime() + 1), "1m"], [new Date(2026, 10, 14, 12, 0), "13h"]] as const) {
      assert.deepEqual(said(now), { list: `Expired ${ago} ago`, heading: `Expired ${ago} ago` }, now.toString())
    }
  })
})

describe("a route's owner and its names", () => {
  const FAST = { kind: "group", group: "fast" } as LeafExit

  test("a reference is named by its name, a route's rule after it, and a client a timed switch returns by (reverts)", () => {
    const dot = { fill: { kind: "status", status: "serving" }, words: "Serving", pulse: false } as const
    assert.equal(usageWords({ kind: "client", id: "tv" as SlotId, name: "Apple TV", dot }), "Apple TV")
    assert.equal(usageWords({ kind: "client", id: "tv" as SlotId, name: "Apple TV", dot, reverts: true }), "Apple TV (reverts)")
    assert.equal(usageWords({ kind: "route", id: "home" as RouteId, name: "Home", tone: null, rule: { id: "r2" as RuleId, n: 2 } }), "Home #2")
    assert.equal(usageWords({ kind: "route", id: "home" as RouteId, name: "Home", tone: "bad" }), "Home")
    assert.equal(usageWords({ kind: "pool", exit: FAST, name: "Fast EU", pool: "group" }), "Fast EU")
  })

  test("only a group, a source or All servers in the view owns a route: a server, Direct, Block and a gone owner have none", () => {
    const group = { id: "fast", name: "Fast EU", order: [] } as unknown as GroupView
    const source = { id: "steady", name: "Steady", order: [] } as unknown as SourceView
    const view = { groups: [group], sources: [source], builtIns: [{ id: "all", name: "All servers", order: [] } as unknown as BuiltInExitView] }
    assert.equal(ownerOf(FAST as never, view)?.view.name, "Fast EU")
    assert.equal(ownerOf({ kind: "source", source: "steady" } as never, view)?.view.name, "Steady")
    assert.equal(ownerOf({ kind: "all" }, view)?.view.name, "All servers")
    assert.equal(ownerOf({ kind: "all" }, { ...view, builtIns: [] }), null)
    for (const exit of [{ kind: "server", server: "fra" }, { kind: "direct" }, { kind: "block" }, { kind: "group", group: "gone" }]) assert.equal(ownerOf(exit as never, view), null, exit.kind)
  })
})

describe("the segment beside a rule's Exit", () => {
  const id = (s: string) => s as ServerView["id"]
  const base = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
  const server = { ...base, id: id("a"), label: "Amsterdam" }
  const group: LeafExit = { kind: "group", group: "mine" as GroupView["id"] }
  const on = { kind: "on", server, lastKnown: false } as const
  const seg = (exit: LeafExit | null, patch: Partial<Parameters<typeof exitSegment>[1]> = {}) => exitSegment(exit, { empty: false, line: null, ...patch }).kind

  test("is none for Direct, Block, an idle route and a rule still to complete", () => {
    assert.equal(seg({ kind: "direct" }, { line: { kind: "unplaced" } }), "none")
    assert.equal(seg({ kind: "block" }), "none")
    assert.equal(seg(group), "none")
    assert.equal(seg(null, { empty: true }), "none")
  })
  test("says No servers for an owner with none, idle or live, and for All servers too", () => {
    assert.equal(seg(group, { empty: true }), "noServers")
    assert.equal(seg({ kind: "all" }, { empty: true }), "noServers")
    assert.equal(seg(group, { line: { kind: "ownerEmpty", exit: { kind: "group", group: "mine" as GroupView["id"] } } }), "noServers")
  })
  test("is Offline, read-only, for a pool with members and none up, and No servers only for an empty one", () => {
    assert.equal(seg(group, { line: { kind: "ownerOffline", exit: group } }), "offline")
    assert.equal(seg({ kind: "all" }, { line: { kind: "ownerOffline", exit: { kind: "all" } } }), "offline")
    assert.equal(seg(group, { empty: true, line: { kind: "ownerOffline", exit: group } }), "noServers")
  })
  test("is the live pool, read-only, on its server", () => {
    assert.deepEqual(exitSegment(group, { empty: false, line: on }), { kind: "pool", line: on })
    assert.equal(seg(group, { line: { kind: "failed", reason: "Offline" } }), "pool")
    assert.equal(seg(group, { line: { kind: "checking" } }), "poolChecking")
  })
  test("is one server's, read-only, on or offline", () => {
    assert.equal(seg({ kind: "server", server: id("a") }, { line: on }), "server")
    assert.equal(seg({ kind: "server", server: id("a") }, { line: { kind: "failed", reason: "Offline" } }), "server")
    assert.equal(seg({ kind: "server", server: id("a") }, { line: { kind: "checking" } }), "none")
  })
})

describe("a routed tile's note", () => {
  const note = (slot: SlotView) => routeNoteWords(routeNote(routesOf(slot)))
  test("counts its rules while all is well", () => {
    assert.equal(note(inState("direct")), "0 rules")
    assert.equal(note(inState("direct", [ruleOf("serving")])), "1 rule")
    assert.equal(note(inState("serving", [ruleOf("serving"), ruleOf("block"), ruleOf("direct")])), "3 rules")
  })
  test("says how many rules are offline, briefly, whatever else moves", () => {
    assert.deepEqual(routeNote(routesOf(inState("serving", [ruleOf("failed"), ruleOf("serving", "a", { pending: true })]))), { kind: "offline", count: 1, total: 2 })
    assert.equal(note(inState("serving", [ruleOf("failed"), { ...ruleOf("failed"), id: "r-2" as SlotRuleView["id"] }])), "2 rules offline")
  })
  test("is Switching or Checking while a route moves or is checked", () => {
    assert.equal(note(inState("serving", [ruleOf("serving", "a", { pending: true })])), "Switching…")
    assert.equal(note(inState("checking", [ruleOf("serving")])), "Checking…")
  })
})

describe("the Servers table's Used by cell", () => {
  const dot = { fill: { kind: "status", status: "serving" }, words: "Serving", pulse: false } as const
  const client = (name: string) => ({ kind: "client", id: name as SlotId, name, dot }) as const
  const home = (n: number | null = null) => ({ kind: "route", id: "home" as RouteId, name: "Home", tone: null, rule: n === null ? null : { id: `r${n}` as RuleId, n } }) as const
  const eu = { kind: "pool", exit: { kind: "group", group: "eu" } as Exit, name: "EU", pool: "group" } as const
  const carry = (slot: string, how: Carry["how"] = null, via: Carry["via"] = null): Carry => ({ client: client(slot), how, via })
  test("a single server's route is a Single server's, never Direct, the WAN's Exit", () => {
    assert.equal(singleServer(), "Single server")
    assert.equal(carryExit(carry("Slot 1")), "Single server")
    assert.equal(carryExit(carry("Slot 1", eu, eu)), "EU")
  })
  test("names a carry by its client, then its route with its rule, never a bare rule, or the pool it goes through", () => {
    assert.equal(carryName(carry("Slot 1")), "Slot 1")
    assert.equal(carryName(carry("Slot 1", home(2), eu)), "Slot 1 · Home #2")
    assert.equal(carryName(carry("Slot 1", home())), "Slot 1 · Home")
    assert.equal(carryName(carry("Slot 1", eu, eu)), "Slot 1 · EU")
  })
  test("groups carries by legit parent (clients, routes, and groups — never sources or All servers)", () => {
    const acme = { kind: "pool", exit: { kind: "source", source: "acme" } as Exit, name: "Acme", pool: "remote" } as const
    const all = { kind: "pool", exit: { kind: "all" } as Exit, name: "All servers", pool: "all" } as const
    const work = { kind: "route", id: "work" as RouteId, name: "Work", tone: null, rule: null } as const
    assert.deepEqual(groupCarries([]), [])
    const grouped = groupCarries([
      carry("EU", null, acme),
      carry("Lab", null, acme),
      carry("Work laptop", work, all),
      carry("Apple TV", home(1), eu),
      carry("Living room TV", home(1), eu),
      carry("NL only"),
    ])
    assert.deepEqual(grouped.map(carryGroupWords), [
      "EU",
      "Lab",
      "NL only",
      "Work (Work laptop)",
      "EU (Home #1)",
    ])
  })
})

describe("an Exit's pool", () => {
  const sources = [{ id: "aurora", origin: { kind: "remote" } }, { id: "mine", origin: { kind: "manual" } }] as unknown as Pick<SourceView, "id" | "origin">[]
  test("is a group's, All servers', or a source's by where its servers come from, and none for the rest", () => {
    assert.equal(poolKind({ kind: "group", group: "eu" } as Exit, sources), "group")
    assert.equal(poolKind({ kind: "all" }, sources), "all")
    assert.equal(poolKind({ kind: "source", source: "aurora" } as Exit, sources), "remote")
    assert.equal(poolKind({ kind: "source", source: "mine" } as Exit, sources), "manual")
    assert.equal(poolKind({ kind: "source", source: "gone" } as Exit, sources), null, "a removed source")
    assert.equal(poolKind({ kind: "direct" }, sources), null)
  })
})

describe("boardOutages", () => {
  const at = (s: SlotView, name: string, minute: number): SlotView => ({ ...s, id: name as SlotView["id"], name, createdAt: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString() })
  const split = (status: SlotView["status"], rules: SlotRuleView["status"][]) => ({ ...inState(status, rules.map((r) => ruleOf(r))), exit: { kind: "route", route: "sr" } } as SlotView)

  test("a slot whose one route failed is offline, and Direct or Block on purpose never is", () => {
    assert.equal(outageOf(inState("failed")), "offline")
    for (const status of ["serving", "checking", "direct", "block"] as const) assert.equal(outageOf(inState(status)), null, status)
  })

  test("a route is offline while nothing carries, and degraded while one route failed and another carries or is checked", () => {
    assert.equal(outageOf(split("failed", ["failed", "checking"])), "offline", "a rule still checked carries nothing yet")
    assert.equal(outageOf(split("failed", ["serving"])), "degraded")
    assert.equal(outageOf(split("failed", ["block"])), "degraded")
    assert.equal(outageOf(split("direct", ["failed"])), "degraded")
    assert.equal(outageOf(split("checking", ["failed"])), "degraded")
    assert.equal(outageOf(split("serving", ["serving", "direct"])), null)
  })

  test("names offline before degraded, each in the board's order", () => {
    const slots = [at(split("direct", ["failed"]), "late", 9), at(inState("failed"), "b", 5), at(inState("failed"), "a", 1), at(inState("serving"), "ok", 2)]
    const { offline, degraded, trouble } = boardOutages(slots)
    assert.deepEqual(offline.map((s) => s.name), ["a", "b"])
    assert.deepEqual(degraded.map((s) => s.name), ["late"])
    assert.deepEqual(trouble, { tone: "bad", words: "2 offline" })
    assert.deepEqual(boardOutages([slots[0]]).trouble, { tone: "warn", words: "1 degraded" })
    assert.equal(boardOutages([slots[3], at(inState("direct"), "d", 3)]).trouble, null)
  })
})

describe("a slot the core runs nothing of", () => {
  const facts: LineFacts = { picking: false, groups: [], sources: [], servers: new Map(), list: "read", ownerServers: null, unifiTrouble: null }
  const FAULTS = [["slot_refused", "Couldn’t be applied"], ["ruleset_unwritten", "Couldn’t load a ruleset"]] as const
  /* As the daemon sends one: the server its policy chose stands, and nothing is applied. */
  const unrun = <T extends SlotView>(slot: T, errorCode: string): T =>
    ({ ...slot, appliedServer: null, runtime: { ...slot.runtime, phase: "closed", applied: { kind: "down", reason: "unselected" }, networkEstablished: false, errorCode } })

  test("says why and is offline, never switching to the server its policy chose or waiting on a handshake", () => {
    for (const [code, words] of FAULTS) {
      for (const slot of [unrun(SLOT, code), unrun(inState("direct", [], { exit: { kind: "direct" } }), code), unrun(inState("serving", [ruleOf("serving")]), code)]) {
        assert.deepEqual(slotLine(slot, facts), { kind: "planFault", fault: code })
        assert.equal(planFaultWords(code), words)
        assert.deepEqual(slotDot(slot, new Map()), { fill: { kind: "status", status: "failed" }, words, pulse: false })
        assert.equal(outageOf(slot), "offline")
        assert.equal(unestablished(slot), false)
      }
      assert.deepEqual(boardOutages([unrun(SLOT, code)]).trouble, { tone: "bad", words: "1 offline" })
      assert.deepEqual(smartDnsState(unrun(sample<SmartDns>("SlotView.smartDns"), code), []), { tone: "bad", words })
    }
  })

  test("gives way to a pick out and to its VPN Client's own trouble's fix no more than an unsupported slot does", () => {
    assert.deepEqual(slotLine(unrun(SLOT, "slot_refused"), { ...facts, picking: true }), { kind: "picking" })
    assert.equal(slotLine(unrun({ ...SLOT, unifi: { ...SLOT.unifi!, client: "deleted" } }, "slot_refused"), facts).kind, "planFault")
  })

  test("the UniFi OS exit goes out the WAN meanwhile, as when its route is down", () => {
    const gateway: GatewayOn = { ...gatewayOf({ slots: [GATEWAY_SLOT], host: HOST })!, ...unrun(GATEWAY_SLOT, "slot_refused") }
    assert.deepEqual([failsOpen(gateway), gatewayWarns(gateway), gatewayDot(gateway, new Map()).words], [true, true, "Exit offline · direct via WAN"])
  })
})

describe("a saved slot its host can't run", () => {
  const closed = <T extends SlotView>(slot: T): T => ({ ...slot, runtime: { ...slot.runtime, phase: "closed", applied: { kind: "down", reason: "unselected" }, networkEstablished: false, errorCode: "unsupported" } })
  const network = { ...closed({ ...sample<SmartDns>("SlotView.smartDns"), name: "Home LAN" }) } as SmartDns
  const gateway: GatewayOn = { ...gatewayOf({ slots: [GATEWAY_SLOT], host: HOST })!, ...closed(GATEWAY_SLOT), status: "failed", downReason: "noUsableServer", osStatus: "missing" }
  const facts: LineFacts = { picking: false, groups: [], sources: [], servers: new Map(), list: "read", ownerServers: null, unifiTrouble: null }

  test("a feature is refused only once its probe is sure", () => {
    assert.equal(isFeatureUnsupported({ supported: true }), false)
    assert.equal(isFeatureUnsupported({ supported: false }), true)
    assert.equal(isFeatureUnsupported({ supported: false, indeterminate: false, missing: ["wireguard"] }), true)
    assert.equal(isFeatureUnsupported({ supported: false, indeterminate: true, missing: ["modprobe: timed out"] }), false)
  })

  test("says it isn't supported and what its host lacks, over its routes, its client and a missing handshake", () => {
    const capabilities = { ...CAPABILITIES, vpnClient: { supported: false, missing: ["wireguard", "xt_owner"] } }
    for (const slot of [closed(SLOT), closed(inState("failed")), closed({ ...SLOT, unifi: { ...SLOT.unifi!, client: "deleted" } })]) {
      assert.equal(slotUnsupported(slot), true)
      assert.deepEqual(slotLine(slot, facts), { kind: "unsupported" })
      assert.deepEqual(slotDot(slot, new Map()), { fill: { kind: "status", status: "failed" }, words: "Not supported", pulse: false })
      assert.equal(outageOf(slot), null, "not offline: it runs no route")
      assert.equal(unestablished(slot), false)
      assert.equal(unsupportedWords(slot, capabilities), "Not supported · missing wireguard, xt_owner")
    }
    assert.deepEqual(slotLine(closed(SLOT), { ...facts, picking: true }), { kind: "picking" }, "a write out comes first")
    assert.equal(unsupportedWords(SLOT, { ...capabilities, vpnClient: { supported: false } }), "Not supported")
  })

  test("Network and the UniFi OS exit are red, never failing open nor waiting on unifi-core", () => {
    assert.deepEqual(smartDnsState(network, []), { tone: "bad", words: "Not supported" })
    assert.deepEqual([failsOpen(gateway), osWaits(gateway), gatewayWarns(gateway)], [false, false, false])
    assert.deepEqual(gatewayDot(gateway, new Map()), { fill: { kind: "status", status: "failed" }, words: "Not supported", pulse: false })
  })

  test("is told apart from the offline ones, the UniFi OS exit's too", () => {
    const down = { ...inState("failed"), id: "down" as SlotId }
    const { offline, unsupported, degraded, trouble } = boardOutages([down, closed(SLOT), network, closed(GATEWAY_SLOT)])
    assert.deepEqual([offline.map((s) => s.id), unsupported.map((s) => s.id).toSorted(), degraded], [["down"], [GATEWAY_ID, network.id, SLOT.id].toSorted(), []])
    assert.deepEqual(trouble, { tone: "bad", words: "1 offline" })
    assert.deepEqual(boardOutages([closed(SLOT)]).trouble, { tone: "bad", words: "1 not supported" })
  })
})

describe("routeUse", () => {
  test("whole-route refs carry route trouble while per-rule refs carry only that rule's trouble", () => {
    const r1 = "r1" as RuleId
    const r2 = "r2" as RuleId
    const route = {
      id: "home" as RouteId,
      name: "Home",
      revision: 1,
      default: { kind: "direct" },
      rules: [
        { id: r1, inline: ["a.example"], refs: [], exit: { kind: "server", server: "nl" } },
        { id: r2, inline: ["b.example"], refs: [], exit: { kind: "server", server: "l-par" } },
      ],
    } as unknown as RouteView
    const slotOn = {
      ...SLOT,
      exit: { kind: "route", route: route.id },
      status: "direct",
      rules: [
        { id: r1, exit: { kind: "server", server: "nl" }, status: "serving", downReason: null, server: "nl", appliedServer: "nl", leavingBy: null, pending: false, entriesPending: false },
        { id: r2, exit: { kind: "server", server: "l-par" }, status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, leavingBy: null, pending: false, entriesPending: false },
      ],
    } as unknown as SlotView
    const view = { groups: [], sources: [], builtIns: [], slots: [slotOn] }
    assert.equal(routeUse(route, view).tone, "bad", "whole-route reference inherits route trouble")
    assert.equal(routeUse(route, view, { rule: { id: r1, n: 1 } }).tone, null, "healthy rule #1 stays clean")
    assert.equal(routeUse(route, view, { rule: { id: r2, n: 2 } }).tone, "bad", "offline rule #2 shows red")
    assert.equal(routeUse(route, view, { rule: { id: r2, n: null } }).tone, null, "removed rule stays clean")
  })
})

describe("the Gateway services exit", () => {
  const servers = new Map<ServerView["id"], ServerView>()

  test("is the view's slot at the id gateway with the host's facts, named by its title, with a tunnel that never waits for a handshake", () => {
    assert.equal(GATEWAY.id, GATEWAY_ID)
    assert.equal(GATEWAY.name, "UniFi OS")
    assert.deepEqual([GATEWAY.scope, GATEWAY.available, GATEWAY.osStatus], [GATEWAY_VIEW.scope, HOST.available, HOST.osStatus])
    assert.equal(GATEWAY.unifi, undefined)
    assert.equal(unestablished(GATEWAY), false)
    assert.deepEqual(GATEWAY.exit, GATEWAY_VIEW.exit)
    assert.equal(gatewayOf(onHost([SLOT])), null, "off, the view has no slot of it")
  })

  test("stays off the board: no box of UniFi's, no outage, no name of a client", () => {
    const down: SlotView = { ...GATEWAY_SLOT, status: "failed", downReason: "noUsableServer", server: null, appliedServer: null }
    assert.deepEqual(boardBoxes([down, SLOT], clients(true)).boxes.filter((b) => b.kind === "slot").map((b) => b.kind === "slot" && b.slot.id), [SLOT.id])
    assert.deepEqual(boardOutages([down]), { offline: [], unsupported: [], degraded: [], trouble: null })
    assert.equal(isNameTaken("Gateway services", { slots: [GATEWAY_SLOT], vpnClients: clients(true) }), false)
    assert.deepEqual(slotUse(GATEWAY_SLOT, onHost([GATEWAY_SLOT]), servers), gatewayUse(GATEWAY, servers))
  })

  test("lists each app installed, and one still taken that no longer is, in UniFi's order and words", () => {
    const none = { protect: false, drive: false, access: false, talk: false, connect: false }
    assert.deepEqual(GATEWAY_APPS.map(appWords), ["Protect", "Drive", "Access", "Talk", "Connect"])
    assert.deepEqual(listedApps({ ...GATEWAY, available: { ...none, talk: true, protect: true }, scope: none }), ["protect", "talk"])
    assert.deepEqual(listedApps({ ...GATEWAY, available: { ...none, protect: true }, scope: { ...none, drive: true } }), ["protect", "drive"])
    assert.deepEqual(listedApps({ ...GATEWAY, available: none, scope: none }), [])
  })

  test("unifi-core waiting on a restart or its drop-in turns the dot amber with what it waits on; active or not taken, it is a slot's", () => {
    const serving: GatewayOn = { ...GATEWAY, osStatus: "active" }
    for (const [osStatus, words] of [["restartRequired", "Restart required"], ["missing", "Needs re-applying"]] as const) {
      const waiting: GatewayOn = { ...serving, osStatus }
      assert.equal(osWaits(waiting), true)
      assert.equal(gatewayWarns(waiting), true)
      assert.deepEqual(gatewayDot(waiting, servers), { ...gatewayDot(serving, servers), fill: { kind: "rated", rating: "unstable" }, words })
    }
    for (const osStatus of ["active", "inactive"] as const) {
      const at: GatewayOn = { ...serving, osStatus }
      assert.equal(gatewayWarns(at), false, osStatus)
      assert.notDeepEqual(gatewayDot(at, servers).fill, { kind: "rated", rating: "unstable" }, osStatus)
    }
  })

  test("an Exit with nothing up fails open: an amber dot that says its traffic goes direct via WAN, never a blocked one", () => {
    const down: GatewayOn = { ...GATEWAY, status: "failed", downReason: "noUsableServer", server: null, appliedServer: null }
    assert.equal(gatewayWarns(down), true)
    assert.equal(failsOpen(down), true)
    const look = gatewayDot(down, servers)
    assert.deepEqual(look.fill, { kind: "rated", rating: "unstable" })
    assert.equal(look.words, "Exit offline · direct via WAN")
    assert.doesNotMatch(look.words, /block/i)
    assert.equal(failsOpen(GATEWAY), false)
  })

  test("is among a pool's and a route's clients, after the slots, with (reverts) where its timed switch returns there", () => {
    const route = "r1" as RouteId
    const on: SlotView = { ...GATEWAY_SLOT, exit: { kind: "route", route }, revert: null }
    const mine: SlotView = { ...SLOT, name: "Home", exit: { kind: "route", route } }
    const uses = routeUses({ id: route }, onHost([on, mine]), servers)
    assert.deepEqual(uses.map((u) => [u.kind, usageWords(u)]), [["client", "Home"], ["gateway", "UniFi OS"]])
    const back: SlotView = { ...GATEWAY_SLOT, revert: { exit: { kind: "route", route }, at: "2026-11-04T12:00:00Z" } }
    assert.deepEqual(routeUses({ id: route }, onHost([back]), servers).map(usageWords), ["UniFi OS (reverts)"])
    assert.deepEqual(routeUses({ id: route }, onHost([]), servers), [])
    assert.equal(gatewayUse(GATEWAY, servers).name, "UniFi OS")
  })

  test("Turn off's conflict: still on, it was changed elsewhere and not deleted; off already, it agrees", () => {
    const read = (slots: SlotView[]) => onHost(slots) as unknown as Parameters<typeof turnOffConflict>[0]
    assert.equal(turnOffConflict(read([GATEWAY_SLOT])), undefined, "never null, which would say it was deleted")
    assert.deepEqual(turnOffConflict(read([SLOT])), { kind: "agreed" })
  })

  test("a pasted server's removal reaches the exit where it names the server, reverts to it, or carries it now", () => {
    const ams = "l-ams" as LineageId
    const view = (...slots: SlotView[]) => ({ ...onHost(slots), routes: [], groups: [], sources: [] }) as unknown as Parameters<typeof removalReach>[0]
    const words = (reach: ReturnType<typeof removalReach>) => ({ pinned: reach.pinned.map(usageWords), carried: reach.carried.map(usageWords) })
    assert.deepEqual(words(removalReach(view({ ...GATEWAY_SLOT, exit: { kind: "server", server: ams } }), servers, ams)), { pinned: ["UniFi OS"], carried: [] })
    const back: SlotView = { ...GATEWAY_SLOT, revert: { exit: { kind: "server", server: ams }, at: "2026-11-04T12:00:00Z" } }
    assert.deepEqual(words(removalReach(view(back), servers, ams)), { pinned: ["UniFi OS (reverts)"], carried: [] })
    assert.deepEqual(words(removalReach(view({ ...GATEWAY_SLOT, appliedServer: ams }), servers, ams)), { pinned: [], carried: ["UniFi OS"] })
    assert.deepEqual(words(removalReach(view({ ...GATEWAY_SLOT, appliedServer: ams }, { ...SLOT, name: "Home", appliedServer: ams }), servers, ams)), { pinned: [], carried: ["Home", "UniFi OS"] }, "the gateway once, after the slots")
    assert.deepEqual(removalReach(view(SLOT), servers, ams), { pinned: [], carried: [] })
  })
})

describe("LAN listeners", () => {
  const forward: Listener = { ...PROXY, id: "f1" as SlotId, name: "DNS", ingress: { kind: "forward", interfaces: ["br0"], port: 5353, allow: ["10.0.0.0/8"], target: "1.1.1.1", targetPort: 53, network: "udp" } }

  test("count apart from UniFi's VPN Clients, each limit its own", () => {
    const board = boardBoxes([PROXY, forward, SLOT], clients(true))
    assert.deepEqual(board.boxes.filter((b) => b.kind === "slot").map((b) => b.kind === "slot" && b.slot.id), [SLOT.id])
    assert.equal(board.free, 7)
    const many = Array.from({ length: 32 }, (_, i) => ({ ...PROXY, id: `p${i}` as SlotId }))
    assert.deepEqual([listenerBoard([PROXY, forward, SLOT]).listeners.length, listenerBoard([PROXY, forward]).free], [2, 30])
    assert.equal(listenerBoard(many).free, 0)
    assert.equal(boardBoxes(many, clients(true)).free, 8)
  })

  test("a fault of its own takes the listener offline whatever its routes say, and only a listener has one", () => {
    const busy: SlotView = { ...PROXY, runtime: { ...PROXY.runtime, errorCode: "port_busy" } }
    assert.equal(listenerFault(busy), "port_busy")
    assert.equal(listenerFault({ ...forward, runtime: { ...forward.runtime, errorCode: "interface_down" } }), "interface_down")
    assert.equal(listenerFault({ ...PROXY, runtime: { ...PROXY.runtime, errorCode: "something_else" } }), null)
    assert.equal(listenerFault({ ...SLOT, runtime: { ...SLOT.runtime, errorCode: "port_busy" } }), null)
    assert.deepEqual(boardOutages([busy]).offline.map((s) => s.id), [PROXY.id])
  })

  test("has no VPN Client: no line or dot of UniFi's, and no handshake to wait on", () => {
    assert.equal(PROXY.unifi, undefined)
    assert.equal(unestablished({ ...PROXY, runtime: { ...PROXY.runtime, networkEstablished: false } }), false)
    assert.notEqual(slotDot(PROXY, new Map()).fill.kind, "noClient")
  })

  test("says what it speaks", () => {
    assert.equal(listenerWords(PROXY.ingress), "HTTP + SOCKS5 · UDP")
    assert.equal(listenerWords({ ...PROXY.ingress, udp: false } as Listener["ingress"]), "HTTP + SOCKS5")
    assert.equal(listenerWords(forward.ingress), "UDP → 1.1.1.1:53")
  })

  test("notes its protocol only where it isn't its kind's default", () => {
    assert.equal(listenerProtocolNote(PROXY.ingress as Listener["ingress"]), null, "HTTP + SOCKS5 with UDP")
    assert.equal(listenerProtocolNote({ ...PROXY.ingress, udp: false } as Listener["ingress"]), "UDP off")
    const ingress = forward.ingress as Extract<Listener["ingress"], { kind: "forward" }>
    assert.equal(listenerProtocolNote({ ...ingress, network: "tcp" }), null, "TCP")
    assert.equal(listenerProtocolNote({ ...ingress, network: "udp" }), "UDP")
    assert.equal(listenerProtocolNote({ ...ingress, network: "tcp,udp" }), "TCP+UDP")
  })

  test("takes bare IPv4 addresses and masked IPv4 networks in its allow list, and offers a fix for unmasked prefixes", () => {
    for (const ok of ["10.0.0.0/8", "192.168.1.7/32", "0.0.0.0/0", "255.255.255.255/32"]) assert.equal(ipv4Network(ok), ok, ok)
    assert.equal(ipv4Network("192.168.1.7"), "192.168.1.7/32", "a bare address is its /32")
    assert.equal(ipv4Network("192.168.1.5/24"), "192.168.1.0/24", "a host bit set is masked off")
    for (const bad of ["10.0.0.0/33", "10.0.0.0/08", "256.1.1.1", "01.2.3.4", "fe80::/10", "lan", "10.0.0/8", "10.0.0.0/8/8"]) assert.equal(ipv4Network(bad), null, bad)
    const current = ["192.168.1.7/32"]
    const batch = allowBatch("192.168.1.7, 10.0.0.0/8 192.168.1.5/24\nnope 10.0.0.2 10.0.0.2/32", current)
    assert.deepEqual(batch, { add: ["10.0.0.0/8", "10.0.0.2/32"], left: ["192.168.1.5/24", "nope"], full: false, invalid: true, unmasked: true })
    const nearlyFull = Array.from({ length: MAX_ALLOW - 1 }, (_, i) => `10.1.0.${i}/32`)
    assert.deepEqual(allowBatch("10.0.0.1 10.0.0.1/32 10.0.0.2", nearlyFull), { add: ["10.0.0.1/32"], left: ["10.0.0.2"], full: true, invalid: false, unmasked: false })
    assert.deepEqual(sortedAllow([...current, ...batch.add, ...current]).map(allowLabel), ["10.0.0.0/8", "10.0.0.2", "192.168.1.7"])
  })

  const on = (...endpoints: ListenerBridge[]): Listener => ({ ...PROXY, ingress: { ...PROXY.ingress, interfaces: endpoints.map((row) => row.bridge) }, endpoints })
  const row = (bridge: string, ready: boolean, errorCode?: string): ListenerBridge => ({ bridge, addresses: [`10.0.0.${bridge.slice(2)}`], ready, ...(errorCode && { errorCode }) })

  test("is down where no network takes a connection, and amber where one still does", () => {
    const part = on(row("br0", true), row("br20", false, "port_busy"))
    assert.equal(listenerFault(part), null)
    assert.deepEqual(listenerPartialFault(part).map((r) => r.bridge), ["br20"])
    assert.equal(listenerPartialWords(listenerPartialFault(part), LAN), "Port in use on IoT")
    const two = on(row("br0", true), row("br20", false, "port_busy"), row("br30", false))
    assert.equal(listenerPartialWords(listenerPartialFault(two), LAN), "2 networks down")
    assert.equal(listenerPartialWords([row("br30", false)], LAN), "Not listening on br30", "no code, no name")
    const { offline, degraded, trouble } = boardOutages([part])
    assert.deepEqual([offline.length, degraded.map((s) => s.id), trouble?.tone], [0, [PROXY.id], "warn"], "a working network isn't reported down")

    const dead = on(row("br0", false, "interface_down"), row("br20", false, "port_busy"))
    assert.equal(listenerFault(dead), "interface_down")
    assert.deepEqual(listenerPartialFault(dead), [])
    assert.deepEqual(boardOutages([dead]).offline.map((s) => s.id), [PROXY.id])
    assert.equal(listenerFault(on(row("br0", true), row("br20", true))), null)
    assert.deepEqual(listenerPartialFault(on(row("br0", true), row("br20", true))), [])
    assert.deepEqual(listenerPartialFault(SLOT), [], "only a listener has them")
  })

  test("says no fault of networks not heard from yet, and one once the runtime is ready without them", () => {
    const quiet = (phase: SlotView["runtime"]["phase"]): Listener => ({ ...on(row("br0", false), row("br20", false)), runtime: { ...PROXY.runtime, phase, errorCode: null } })
    assert.deepEqual((["closed", "unknown", "ready"] as const).map((phase) => listenerFault(quiet(phase))), [null, null, "listener_failed"])
    const says = (slot: Listener) => (slot.endpoints ?? []).map((r) => endpointFault(slot, r))
    assert.deepEqual(says(quiet("closed")), [null, null])
    assert.deepEqual(says(quiet("ready")), ["Not listening", "Not listening"])
    assert.deepEqual(says(on(row("br0", true), row("br20", false))), [null, "Not listening"])
    assert.deepEqual(says(on(row("br0", true), row("br20", false, "port_busy"))), [null, "Port in use"])
    assert.deepEqual(says({ ...quiet("closed"), runtime: { ...PROXY.runtime, errorCode: "port_busy" } }), ["Port in use", "Port in use"])
  })

  test("says where it listens: its one address, or its networks and the port", () => {
    assert.equal(listenerPlace(PROXY, LAN), "192.168.1.1:1080")
    assert.equal(listenerPlace({ ...PROXY, endpoints: [{ bridge: "br0", addresses: ["192.168.1.1", "192.168.2.1"], ready: true }] }, LAN), "Default · br0 · :1080")
    assert.equal(listenerPlace({ ...PROXY, endpoints: [{ bridge: "br0", addresses: [], ready: false }] }, LAN), "Default · br0 · :1080")
    assert.equal(listenerPlace(on(row("br0", true), row("br20", true)), LAN), "Default, IoT · :1080")
  })

  test("keeps off the gateway's own ports", () => {
    for (const port of [53299, 12341, 12349]) assert.equal(isReservedPort(port, "tcp"), true, String(port))
    for (const port of [12340, 12350, 53298, 1080]) assert.equal(isReservedPort(port, "tcp,udp"), false, String(port))
    assert.deepEqual((["tcp", "udp", "tcp,udp"] as const).map((over) => isReservedPort(51831, over)), [false, true, true], "WireGuard's are UDP")
    assert.deepEqual([51830, 51838, 51839].map((port) => isReservedPort(port, "udp")), [false, true, false])
  })

  test("listens on a port from 1024 and sends to any, and takes a username the sign-in can carry", () => {
    assert.deepEqual(["1024", "65535", " 1080 "].map((p) => portOf(p, LISTEN_PORTS)), [1024, 65535, 1080])
    assert.deepEqual(["80", "1023", "65536", "0", "", "10.5", "1e3"].map((p) => portOf(p, LISTEN_PORTS)), [null, null, null, null, null, null, null])
    assert.deepEqual(["1", "22", "65535"].map((p) => portOf(p, TARGET_PORTS)), [1, 22, 65535])
    assert.deepEqual(["0", "65536"].map((p) => portOf(p, TARGET_PORTS)), [null, null])
    assert.equal(usernameTrouble("family"), null)
    assert.equal(usernameTrouble("x".repeat(255)), null)
    assert.equal(usernameTrouble("x".repeat(256)), "tooLong")
    assert.equal(usernameTrouble("я".repeat(128)), "tooLong", "255 bytes, not characters")
    assert.equal(usernameTrouble("a:b"), "bad")
    assert.equal(usernameTrouble("a\tb"), "bad")
  })
})

describe("Network routing", () => {
  const POLICY = { kind: "route", route: "policy" as RouteId }
  const DNS = { ...sample<SmartDns>("SlotView.smartDns"), exit: POLICY } as SmartDns
  const IP_ONLY = { ...sample<SmartDns>("SlotView.smartDnsIPOnly"), exit: POLICY } as SmartDns
  const of = (slot: SmartDns) => (status: Partial<SmartDns["smartDns"]>, allow: string[] = []): SmartDns => ({ ...slot, ingress: { ...slot.ingress, allow }, smartDns: { ...slot.smartDns, ...status, bridges: slot.smartDns.bridges.map((row) => ({ ...row, ...status, bridges: undefined }) as SmartDNSBridge) } })
  /** A route of domains alone, of IPs alone, and of both. */
  const domains = (status: Partial<SmartDns["smartDns"]> = {}, allow?: string[]) => of(DNS)({ ipEnabled: false, ...status }, allow)
  const ips = of(IP_ONLY)
  const both = of(DNS)
  const failing = (errorCode: string): SmartDns => ({ ...DNS, runtime: { ...DNS.runtime, errorCode } })

  test("an outstanding ingress report stays neutral unless a failure is confirmed", () => {
    const applying = { ...domains({ dnsReady: false, proxyReady: false }), ingressApplying: true }
    assert.deepEqual(smartDnsState(applying), { tone: null, words: "Applying…" })
    assert.equal(boardOutages([applying]).trouble, null)
    assert.equal(slotDot(applying, new Map()).words, "Applying…")
    assert.equal(smartDnsState({ ...applying, runtime: { ...applying.runtime, phase: "closed" } }).tone, "bad")
    assert.equal(smartDnsState({ ...applying, runtime: { ...applying.runtime, errorCode: "smart_dns_routing" } }).tone, "bad")
  })

  test("is down on a fault of its own, a listener's, or while it doesn't intercept", () => {
    assert.equal(smartDnsFault(failing("smart_dns_overlap")), "smart_dns_overlap")
    assert.equal(smartDnsFault(failing("interface_down")), "interface_down")
    assert.equal(smartDnsFault(failing("something_else")), null)
    assert.equal(smartDnsFault({ ...SLOT, runtime: { ...SLOT.runtime, errorCode: "smart_dns_pool" } }), null)
    for (const slot of [failing("smart_dns_routing"), domains({ dnsReady: false, proxyReady: false }), ips({ dnsReady: false, proxyReady: false })]) {
      assert.equal(smartDnsState(slot).tone, "bad")
      assert.deepEqual(slotDot(slot, new Map()).fill, { kind: "status", status: "failed" })
      assert.deepEqual(boardOutages([slot]).offline.map((s) => s.id), [DNS.id])
    }
    assert.equal(smartDnsState(ips({ dnsReady: false })).words, "Routing not active")
    for (const slot of [domains(), ips({}), both({})]) assert.deepEqual(boardOutages([slot]), { offline: [], unsupported: [], degraded: [], trouble: null })
  })

  test("warns of what gets past it, the gravest first, and stays at ease over what its IP rules do by design", () => {
    const warned = (slot: SmartDns) => [smartDnsState(slot).tone, smartDnsWarnings(slot)]
    assert.deepEqual(warned(domains()), [null, []])
    assert.deepEqual(warned(domains({ contentFiltering: true, proxyReady: false })), ["warn", ["proxyWaiting", "contentFiltering"]])
    assert.deepEqual(warned(domains({ ipv6Redirect: false }, ["10.0.0.0/8"])), [null, ["ipv6Bypass"]])
    assert.deepEqual(warned(domains({ ipv6Redirect: false, ipv6Nat: false })), ["warn", ["ipv6Nat"]])
    assert.deepEqual(warned(domains({ ipv6Bridge: false, ipv6Redirect: false, ipv6Nat: false }, ["10.0.0.0/8"])), [null, []], "no IPv6 to bypass it")
    assert.deepEqual(slotDot(domains({ contentFiltering: true }), new Map()).fill, { kind: "rated", rating: "unstable" })

    assert.deepEqual(warned(both({})), [null, ["ipv6IpOnly"]])
    assert.deepEqual(warned(both({ ipv6Bridge: false })), [null, []])
    assert.deepEqual(warned(both({ contentFiltering: true })), ["warn", ["contentFiltering", "ipv6IpOnly"]])
    assert.deepEqual(warned(both({ ipv6Redirect: false }, ["10.0.0.0/8"])), [null, ["ipv6Bypass"]], "never said twice")
  })

  test("a default off Direct blocks IPv6, which its allow list would let past", () => {
    const warned = (slot: SmartDns) => [smartDnsState(slot).tone, smartDnsWarnings(slot)]
    const [server, mirror] = [of(sample<SmartDns>("SlotView.smartDnsServer")), of(sample<SmartDns>("SlotView.smartDnsMirror"))]
    const open = { ipv6Blocked: false, ipv6Redirect: false }
    for (const slot of [server, mirror]) {
      assert.deepEqual(warned(slot({})), [null, []], "blocked, so nothing gets past")
      assert.deepEqual(warned(slot(open, ["10.0.0.0/8"])), [null, ["ipv6Bypass"]])
      assert.deepEqual(warned(slot({ ...open, ipv6Bridge: false }, ["10.0.0.0/8"])), [null, []])
    }
    assert.deepEqual(warned(server({ ipv6Nat: false })), [null, []], "no DNS to redirect")
    assert.deepEqual(warned(mirror({ ipv6Nat: false, ipv6Redirect: false })), ["warn", ["ipv6Nat"]], "its IPv6 DNS still gets past")
    assert.deepEqual(warned(mirror({ ...open, ipv6Nat: false }, ["10.0.0.0/8"])), [null, ["ipv6Bypass"]], "picked clients' IPv6 stays whatever the kernel can do")
    for (const slot of [server, mirror]) assert.deepEqual(boardOutages([slot({})]), { offline: [], unsupported: [], degraded: [], trouble: null })
  })

  test("on Direct it is inert: at ease whatever its bridge or allow list, its dot Direct's", () => {
    const direct = of(sample<SmartDns>("SlotView.smartDnsDirect"))
    for (const slot of [direct({}), direct({ ipv6Nat: false, contentFiltering: true }, ["10.0.0.0/8"])]) {
      assert.equal(isInert(slot), true)
      assert.deepEqual([smartDnsState(slot), smartDnsWarnings(slot)], [{ tone: null, words: "Direct — traffic stays on UniFi" }, []])
      assert.deepEqual(slotDot(slot, new Map()).fill, { kind: "status", status: "direct" })
    }
    assert.equal(smartDnsState(direct({ dnsReady: false, proxyReady: false })).tone, "bad", "what it had is still on")
    for (const slot of [domains(), ips({}), both({})]) assert.equal(isInert(slot), false)
  })

  test("its dot is its Exit's: Block is no fault, and a server that is down is", () => {
    const server = sample<SmartDns>("SlotView.smartDnsServer")
    const block = { ...server, exit: { kind: "block" }, status: "block", server: null, appliedServer: null } as SmartDns
    assert.deepEqual(slotDot(block, new Map()).fill, { kind: "status", status: "block" })
    assert.equal(outageOf(block), null)
    for (const exit of [server.exit, { kind: "group", group: "fast" }]) {
      const down = { ...server, exit, status: "failed", downReason: "confirmedDead", server: null, appliedServer: null } as SmartDns
      assert.deepEqual(slotDot(down, new Map()).fill, { kind: "status", status: "failed" })
      assert.deepEqual(boardOutages([down]).offline.map((x) => x.id), [down.id])
    }
  })

  test("warns of no DNS on a route of IPs alone, only of a proxy that waits", () => {
    const dns = { contentFiltering: true, ipv6Nat: false, ipv6Redirect: false }
    assert.deepEqual(smartDnsWarnings(ips(dns, ["10.0.0.0/8"])), ["ipv6IpOnly"])
    assert.deepEqual(smartDnsWarnings(ips({ ...dns, ipv6Bridge: false }, ["10.0.0.0/8"])), [])
    assert.equal(smartDnsState(ips(dns, ["10.0.0.0/8"])).tone, null)
    assert.equal(smartDnsExposure(ips({ proxyReady: false })), "proxyWaiting")
    assert.equal(smartDnsState(ips({ proxyReady: false })).tone, "warn")
  })

  test("shares LAN capacity and reserves whole networks", () => {
    const proxies = Array.from({ length: 31 }, (_, i) => ({ ...PROXY, id: `p${i}` as SlotId }))
    const { used, free, smartDns, listeners } = listenerBoard([...proxies, DNS, SLOT])
    assert.deepEqual([used, free, smartDns.length, listeners.length], [32, 0, 1, 31])
    assert.deepEqual(freeBridges([DNS, PROXY], LAN).map((bridge) => bridge.name), ["br20", "br30"], "a held bridge is held on both its subnets")
    const both = { ...DNS, ingress: { ...DNS.ingress, interfaces: ["br0", "br20"] } }
    assert.deepEqual(freeBridges([both], LAN).map((bridge) => bridge.name), ["br30"])
    assert.equal(bridgeHolder([both], "br20")?.id, DNS.id)
    assert.equal(bridgeHolder([DNS], "br0")?.id, DNS.id)
    assert.equal(bridgeHolder([DNS], "br0", DNS.id), undefined, "its own")
    assert.equal(bridgeHolder([PROXY], "br0"), undefined, "a listener holds a port, not the bridge")
    const scoped = { ...both, ingress: { ...both.ingress, allow: ["192.168.1.0/25", "10.0.0.4/32"] } }
    assert.deepEqual(freeBridges([scoped, PROXY], LAN).map((b) => b.name), ["br0", "br20", "br30"])
    const peers = [scoped, PROXY]
    assert.equal(clientClaims(networkPeers(peers, ["br0"], DNS.id)), undefined)
    assert.equal(clientClaims(networkPeers(peers, ["br30"])), undefined)
    const claimed = clientClaims(networkPeers(peers, ["br20", "br30"]))
    assert.equal(claimed?.("192.168.1.128/25"), undefined)
    for (const ip of ["10.0.0.4", "192.168.1.0/24", "192.168.1.9/32", "0.0.0.0/0"]) assert.equal(claimed?.(ip), DNS.name)
  })

  const MULTI = { ...sample<SmartDns>("SlotView.smartDnsMulti"), exit: POLICY } as SmartDns
  /** On br0, br20 and br30, each at ease but for what `facts` says of it. */
  const across = (facts: Record<string, Partial<SmartDNSBridge>>, names = ["br0", "br20", "br30"]): SmartDns => {
    const fine: SmartDNSBridge = { ...DNS.smartDns.bridges[0], dnsReady: true, proxyReady: true, contentFiltering: false, ipv6Bridge: false, ipv6Nat: true, ipv6Redirect: false, ipv6Blocked: false }
    const bridges = names.map((bridge) => ({ ...fine, bridge, ...facts[bridge] }))
    return { ...DNS, ingress: { ...DNS.ingress, allow: [], interfaces: names }, smartDns: { ...DNS.smartDns, dnsReady: bridges.some((b) => b.dnsReady), proxyReady: bridges.some((b) => b.proxyReady), bridges } }
  }

  test("is amber while a network of several fails, naming the one or counting them, and red once none is left", () => {
    const one = across({ br20: { dnsReady: false, errorCode: "smart_dns_routing" } })
    assert.deepEqual(smartDnsState(one, LAN), { tone: "warn", words: "IoT · Traffic redirect failed" })
    assert.deepEqual(slotDot(one, new Map()).words, "br20 · Traffic redirect failed", "its bridge where the host isn't to hand")
    assert.deepEqual(smartDnsFailedBridges(one).map((b) => b.bridge), ["br20"])
    const { offline, degraded } = boardOutages([one])
    assert.deepEqual([offline.length, degraded.length], [0, 1])
    assert.equal(smartDnsState(across({ br20: { dnsReady: false } }), LAN).words, "IoT · Routing not active")
    assert.equal(smartDnsState(across({ br20: { dnsReady: false }, br30: { errorCode: "smart_dns_pool" } }), LAN).words, "2 networks failed")
    assert.equal(smartDnsState(across({ br0: { contentFiltering: true }, br20: { dnsReady: false } }), LAN).words, "IoT · Routing not active", "a fault before an exposure")
    const none = across({ br0: { dnsReady: false }, br20: { dnsReady: false }, br30: { dnsReady: false } })
    assert.deepEqual([smartDnsState(none, LAN).tone, smartDnsFailedBridges(none), boardOutages([none]).offline.length], ["bad", [], 1])
    assert.equal(smartDnsBridgeFault(across({}).smartDns.bridges[0]), null)
    assert.equal(slotDot({ ...one, status: "failed", downReason: "confirmedDead" } as SmartDns, new Map()).fill.kind, "status", "a failed Exit is red over it")
  })

  test("a failed network reports its fault alone even when its exposure flags are set", () => {
    const noisy = { proxyReady: false, contentFiltering: true, ipv6Bridge: true, ipv6Nat: false }
    const slot = across({ br0: { ...noisy, dnsReady: false }, br20: { ...noisy, errorCode: "smart_dns_routing" } })
    assert.deepEqual(smartDnsWarnings(slot), [])
    assert.equal(smartDnsExposure(slot), undefined)
    assert.deepEqual(smartDnsFailedBridges(slot).map((row) => row.bridge), ["br0", "br20"])
  })

  test("names the network a warning is of, unless it is of them all", () => {
    const filtered = across({ br20: { contentFiltering: true } })
    assert.deepEqual(smartDnsState(filtered, LAN), { tone: "warn", words: "IoT · UniFi DNS filter active" })
    assert.equal(smartDnsState(across({ br0: { contentFiltering: true }, br20: { contentFiltering: true } }), LAN).words, "2 networks · UniFi DNS filter active")
    const all = { contentFiltering: true }
    assert.equal(smartDnsState(across({ br0: all, br20: all, br30: all }), LAN).words, "UniFi DNS filter active")
    assert.deepEqual(smartDnsWarnings(across({ br0: { contentFiltering: true }, br20: { proxyReady: false } })), ["proxyWaiting", "contentFiltering"], "the gravest first, whichever network")
    assert.equal(warnedNetworks(filtered, "contentFiltering", LAN), "IoT")
  })

  test("a picked client on one network leaves another, taken whole, its IPv6", () => {
    const slot = across({ br0: { ipv6Bridge: true, ipv6Redirect: true }, br20: { ipv6Bridge: true } }, ["br0", "br20"])
    const mixed = { ...slot, ingress: { ...slot.ingress, allow: ["192.168.1.0/24", "10.0.0.9/32"] } }
    assert.deepEqual(smartDnsWarnings(mixed), ["ipv6Bypass", "ipv6IpOnly"])
    assert.equal(warnedNetworks(mixed, "ipv6Bypass", LAN), "IoT")
    assert.equal(smartDnsState(mixed, LAN).tone, null)
  })

  test("no IPv6 gets past a network taken whole beside one with a picked client", () => {
    const slot = across({ br0: { ipv6Bridge: true }, br20: { ipv6Bridge: true } }, ["br0", "br20"])
    const mixed = { ...slot, ingress: { ...slot.ingress, allow: ["10.0.0.9/32"], whole: ["br0"] } }
    assert.equal(warnedNetworks(mixed, "ipv6Bypass", LAN), "IoT")
    assert.deepEqual(smartDnsWarnings({ ...mixed, ingress: { ...mixed.ingress, whole: ["br0", "br20"] } }).includes("ipv6Bypass"), false)
  })

  test("warns of a network whose DHCP hands out DNS past the gateway, only while its route matches domains", () => {
    const outside = { externalDns: ["1.1.1.1"] }
    assert.deepEqual(smartDnsState(across({ br20: outside }), LAN), { tone: "warn", words: "IoT · Custom DHCP DNS" })
    assert.equal(smartDnsState(across({ br0: outside, br20: { externalDns: ["8.8.8.8", "9.9.9.9"] } }), LAN).words, "2 networks · Custom DHCP DNS")
    assert.equal(smartDnsState(across({ br0: outside, br20: outside, br30: outside }), LAN).words, "Custom DHCP DNS")
    assert.deepEqual(smartDnsWarnings(across({ br0: { externalDns: [] } })), [])
    assert.deepEqual(smartDnsWarnings(across({ br0: { ...outside, dnsReady: false } })), [], "a fault says more")
    assert.deepEqual(smartDnsWarnings(across({ br0: { contentFiltering: true }, br20: outside, br30: { proxyReady: false } })), ["proxyWaiting", "externalDns", "contentFiltering"])
    for (const slot of [ips({ ipv6Bridge: false }), sample<SmartDns>("SlotView.smartDnsServer"), sample<SmartDns>("SlotView.smartDnsDirect")]) {
      const quiet = { ...slot, smartDns: { ...slot.smartDns, bridges: slot.smartDns.bridges.map((row) => ({ ...row, ...outside })) } }
      assert.deepEqual([smartDnsState(quiet).tone, smartDnsWarnings(quiet)], [null, []])
    }
  })

  test("reads the daemon's several networks", () => {
    assert.ok(MULTI.smartDns.bridges.length > 1)
    assert.deepEqual(MULTI.smartDns.bridges.map((b) => b.bridge), MULTI.ingress.interfaces)
  })
})

describe("LAN networks", () => {
  test("the client picker includes secondary subnets and excludes unselected networks", () => {
    const clients = [
      { name: "Desk", ip: "192.168.2.15", fixedIP: true, online: false },
      { name: "Phone", ip: "192.168.1.99", fixedIP: false, online: true },
      { name: "Camera", ip: "192.168.20.15", fixedIP: true, online: true },
    ]
    const { networks } = allowNetworks(lanBridges(LAN).slice(0, 1), [])
    const chosen = allowChoices(networks, clients)
    assert.deepEqual(networks.map((n) => n.network), ["192.168.1.0/24", "192.168.2.0/24"])
    assert.deepEqual(chosen.fixed, [clients[0]])
    assert.deepEqual(chosen.dynamic, [clients[1]])
    assert.deepEqual(allowChoices([], clients), { fixed: [], dynamic: [] })
  })

  test("finds networks without an allowed client, including a bridge that disappeared", () => {
    const bridges = bridgeChoices(LAN, ["br99"]).filter((b) => ["br0", "br20", "br99"].includes(b.name))
    assert.deepEqual(allowNetworks(bridges, []).missing, [])
    assert.deepEqual(allowNetworks(bridges, ["192.168.2.15/32"]).missing, ["IoT", "br99"])
    assert.deepEqual(allowNetworks(bridges, ["0.0.0.0/0"]).missing, ["br99"])
  })

  test("are one to a bridge, with every address and subnet it has", () => {
    assert.deepEqual(lanBridges(LAN), [
      { name: "br0", addresses: ["192.168.1.1", "192.168.2.1"], prefixes: ["192.168.1.0/24", "192.168.2.0/24"], ipv6: false, network: "Default" },
      { name: "br20", addresses: ["192.168.20.1"], prefixes: ["192.168.20.0/24"], ipv6: false, network: "IoT" },
      { name: "br30", addresses: ["192.168.30.1"], prefixes: ["192.168.30.0/24"], ipv6: false },
    ])
    assert.equal(lanBridges([LAN[0], { ...LAN[1], ipv6: true }])[0].ipv6, true, "any of its rows")
  })

  test("keep a stored one the host no longer has, so it can be let go", () => {
    assert.deepEqual(bridgeChoices(LAN, ["br0", "br99", "br99"]).map((bridge) => [bridge.name, bridge.addresses.length]), [["br0", 2], ["br20", 1], ["br30", 1], ["br99", 0]])
  })

  test("go by UniFi's name, two by both names, more by their count", () => {
    assert.equal(bridgeLabel({ name: "br10", network: "Default" }), "Default · br10")
    assert.equal(bridgeLabel({ name: "br10" }), "br10")
    assert.deepEqual(["br20", "br30", "br99"].map((bridge) => bridgeName(LAN, bridge)), ["IoT", "br30", "br99"])
    assert.deepEqual([["br0"], ["br0", "br20"], ["br0", "br20", "br30"]].map((bridges) => networksLabel(LAN, bridges)), ["Default · br0", "Default, IoT", "3 networks"])
    assert.equal(networksTitle(LAN, ["br0", "br20", "br30"]), "Default · br0, IoT · br20, br30")
    assert.equal(ingressWords({ kind: "smartDns", interfaces: ["br0", "br20"], allow: [] }), "br0, br20")
  })
})
