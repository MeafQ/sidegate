import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, mock, test } from "node:test"
import { expiryWords, standingOf } from "./troubles.ts"
import type { BuiltInExitView, Exit, GatewayOn, GatewayView, LineageId, GroupView, LeafExit, RouteId, RouteView, RuleId, ServerView, SlotId, SlotRuleView, SlotView, SourceView, VpnClients } from "./schema.ts"
import { appWords, failsOpen, GATEWAY_APPS, GATEWAY_ID, gatewayDot, gatewaySlot, gatewayUse, gatewayWarns, listedApps, osWaits, removalReach, routeUses, turnOffConflict } from "./slots.ts"
import { boardBoxes, carryGroupWords, groupCarries, poolKind, routeUse, type Carry, carryExit, carryName, singleServer, exitSegment, routeNote, routeNoteWords, dotWords, pastDownWords, boardOutages, outageOf, drawnServer, exitServers, exitWords, isNameTaken, nextSlotName, ownerOf, referencedServers, routeLine, routesOf, ruleRoute, slotDot, slotLine, switchingTo, toRuleInput, unestablished, usageWords, type LineFacts, type Route } from "./slots.ts"

const sample = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../tests/wire/${name}.json`, import.meta.url), "utf8")) as T
const SLOT = sample<SlotView>("SlotView.serving")
const GATEWAY_OFF = sample<GatewayView>("GatewayView.off")
const GATEWAY = sample<GatewayOn>("GatewayView.on")
const slot = (id: string, minute: number): SlotView => ({ ...SLOT, id: id as SlotView["id"], name: id, createdAt: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString() })
const clients = (known: boolean, ...foreign: string[]): VpnClients => ({ known, limit: 8, foreign: foreign.map((id) => ({ id, name: `client ${id}`, enabled: true, trouble: null })) })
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
  const unifi = (patch: Partial<SlotView["unifi"]>): SlotView => ({ ...SLOT, unifi: { ...SLOT.unifi, ...patch } })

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
    assert.equal(pastDownWords("serverRefused"), "Server refused")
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
    assert.equal(kind(unifi({ client: "none", known: false })), "noClient")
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
    assert.equal(kind({ ...unestablished, unifi: { ...SLOT.unifi, client: "disabled" } }, { connecting: true }), "clientDisabled")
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
    for (const client of ["disabled", "deleted", "none"] as const) assert.deepEqual(slotDot({ ...SLOT, pending: true, unifi: { ...SLOT.unifi, client } }, servers), { fill: { kind: "noClient" }, words: words[client], pulse: false }, client)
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
    assert.equal(slotLine(without(inState("direct", [ruleOf("serving")], { exit: { kind: "direct" }, unifi: { ...SLOT.unifi, client: "disabled" } })), facts).kind, "clientDisabled")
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
      gateway: { ...GATEWAY, exit: { kind: "server", server: id("f") }, revert: { exit: { kind: "server", server: id("g") }, at: "2026-11-04T12:00:00Z" } },
    })
    for (const x of ["a", "b", "c", "d", "e", "f", "g"]) assert.ok(named.has(id(x)), x)
    assert.equal(referencedServers({ slots: [SLOT], routes: [], groups: [], gateway: GATEWAY_OFF }).size, SLOT.exit.kind === "server" ? 1 : 0)
  })

  test("names no tick of a group whose box is off, since it holds none of them", () => {
    const id = (x: string) => x as ServerView["id"]
    const group = sample<GroupView>("GroupView.mine")
    const named = (box: GroupView["members"]["box"]) => referencedServers({ slots: [], routes: [], groups: [{ ...group, members: { ...group.members, box }, ticked: [id("e")] }], gateway: GATEWAY_OFF })
    assert.equal(named(null).has(id("e")), false)
    assert.equal(named("ticked").has(id("e")), true)
    assert.equal(named("unticked").has(id("e")), true, "an unticked box still reads its ticks")
  })
})

describe("nextSlotName", () => {
  test("takes the lowest number no VPN Client on the board has", () => {
    assert.equal(nextSlotName([], { foreign: [] }), "Client 1")
    assert.equal(nextSlotName([{ name: "Client 1" }, { name: "EU" }], { foreign: [{ id: "n", name: "Client 2", enabled: true, trouble: null }] }), "Client 3")
  })
  test("passes a name whatever the case of its letters", () => {
    assert.equal(nextSlotName([{ name: "CLIENT 1" }], { foreign: [{ id: "n", name: "client 2", enabled: true, trouble: null }] }), "Client 3")
  })
})

describe("isNameTaken", () => {
  const view = { slots: [{ id: "a" as SlotView["id"], name: "EU" }, { id: "b" as SlotView["id"], name: "Home" }], vpnClients: clients(true, "office") }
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
    assert.deepEqual(routeNote(routesOf(inState("serving", [ruleOf("failed"), ruleOf("serving", "a", { pending: true })]))), { kind: "offline", count: 1 })
    assert.equal(note(inState("serving", [ruleOf("failed"), { ...ruleOf("failed"), id: "r-2" as SlotRuleView["id"] }])), "2 offline")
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

  test("reads as a slot named by its title at the id gateway, with a tunnel that never waits for a handshake", () => {
    const slot = gatewaySlot(GATEWAY)
    assert.equal(slot.id, GATEWAY_ID)
    assert.equal(slot.name, "Gateway services")
    assert.equal(slot.runtime.networkEstablished, true)
    assert.equal(unestablished(slot), false)
    assert.deepEqual(slot.exit, GATEWAY.exit)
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
    const gateway: GatewayOn = { ...GATEWAY, exit: { kind: "route", route }, revert: null }
    const uses = routeUses({ id: route }, { slots: [], gateway }, servers)
    assert.deepEqual(uses.map((u) => [u.kind, usageWords(u)]), [["gateway", "Gateway services"]])
    const back: GatewayOn = { ...GATEWAY, revert: { exit: { kind: "route", route }, at: "2026-11-04T12:00:00Z" } }
    assert.deepEqual(routeUses({ id: route }, { slots: [], gateway: back }, servers).map(usageWords), ["Gateway services (reverts)"])
    assert.deepEqual(routeUses({ id: route }, { slots: [], gateway: GATEWAY_OFF }, servers), [])
    assert.equal(gatewayUse(GATEWAY, servers).name, "Gateway services")
  })

  test("Turn off's conflict: still on, it was changed elsewhere and not deleted; off already, it agrees", () => {
    const read = (gateway: GatewayView) => ({ gateway }) as unknown as Parameters<typeof turnOffConflict>[0]
    assert.equal(turnOffConflict(read(GATEWAY)), undefined, "never null, which would say it was deleted")
    assert.deepEqual(turnOffConflict(read(GATEWAY_OFF)), { kind: "agreed" })
  })

  test("a pasted server's removal reaches the exit where it names the server, reverts to it, or carries it now", () => {
    const ams = "l-ams" as LineageId
    const view = (gateway: GatewayView) => ({ slots: [], routes: [], groups: [], sources: [], gateway }) as unknown as Parameters<typeof removalReach>[0]
    const words = (reach: ReturnType<typeof removalReach>) => ({ pinned: reach.pinned.map(usageWords), carried: reach.carried.map(usageWords) })
    assert.deepEqual(words(removalReach(view({ ...GATEWAY, exit: { kind: "server", server: ams } }), servers, ams)), { pinned: ["Gateway services"], carried: [] })
    const back: GatewayOn = { ...GATEWAY, revert: { exit: { kind: "server", server: ams }, at: "2026-11-04T12:00:00Z" } }
    assert.deepEqual(words(removalReach(view(back), servers, ams)), { pinned: ["Gateway services (reverts)"], carried: [] })
    assert.deepEqual(words(removalReach(view({ ...GATEWAY, appliedServer: ams }), servers, ams)), { pinned: [], carried: ["Gateway services"] })
    assert.deepEqual(removalReach(view(GATEWAY_OFF), servers, ams), { pinned: [], carried: [] })
  })
})
