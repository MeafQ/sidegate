import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, mock, test } from "node:test"
import { expiryWords, standingOf } from "./troubles.ts"
import type { BuiltInExitView, GroupView, LeafExit, Preferred, RuleListId, ServerView, SlotRuleView, SlotView, SourceView, VpnClients } from "./schema.ts"
import { appliedOn, boardBoxes, carryCell, carryExit, carryName, SINGLE_SERVER, exitSegment, splitNote, splitNoteWords, bandPins, switchBand, dotWords, downWords, drawnServer, exitServers, exitWords, heldPick, isNameTaken, listed, nextSlotName, onPick, ownerOf, ownerUsages, routeLine, routesOf, ruleRoute, slotDot, slotLine, slotNames, switchRow, switchingTo, toRuleInput, unestablished, usageName, type LineFacts, type Route } from "./slots.ts"

const sample = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../tests/wire/${name}.json`, import.meta.url), "utf8")) as T
const SLOT = sample<SlotView>("SlotView.serving")
const slot = (id: string, minute: number): SlotView => ({ ...SLOT, id: id as SlotView["id"], name: id, createdAt: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString() })
const clients = (known: boolean, ...foreign: string[]): VpnClients => ({ known, limit: 8, foreign: foreign.map((id) => ({ id, name: `client ${id}`, enabled: true, trouble: null })) })
const shape = (slots: SlotView[], c: VpnClients) => {
  const board = boardBoxes(slots, c)
  return { ...board, boxes: board.boxes.map((b) => (b.kind === "slot" ? b.slot.id : b.kind === "foreign" ? b.id : b.kind)) }
}

describe("boardBoxes", () => {
  test("foreign clients by network ID, then our slots oldest first, then free, 8 in all", () => {
    assert.deepEqual(shape([slot("b", 10), slot("a", 2)], clients(true, "n2", "n1")), {
      boxes: ["n1", "n2", "a", "b", "free", "free", "free", "free"], free: 4, overflow: 0,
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
      boxes: ["a", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown"], free: 0, overflow: 0,
    })
  })

  test("past 8, every row shows, nothing is free, and the overflow is counted", () => {
    const eight = Array.from({ length: 8 }, (_, i) => slot(`s${i}`, i + 1))
    const board = shape(eight, clients(true, "n1", "n2"))
    assert.equal(board.boxes.length, 10)
    assert.deepEqual(board.boxes.slice(0, 2), ["n1", "n2"])
    assert.equal(board.free, 0)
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
  const facts: LineFacts = { picking: false, pressed: null, unifiTrouble: null, groups, sources: [], servers, list: "read", ownerTroubles: [], ownerServers: null }
  const kind = (slot: SlotView, patch: Partial<LineFacts> = {}) => slotLine(slot, { ...facts, ...patch }).kind
  const unifi = (patch: Partial<SlotView["unifi"]>): SlotView => ({ ...SLOT, unifi: { ...SLOT.unifi, ...patch } })
  const EMPTY = [{ kind: "empty", tone: "bad", words: "No servers" }] as unknown as LineFacts["ownerTroubles"]

  test("a failed slot says why, a pool's and a server's alike", () => {
    const dead = (exit: SlotView["exit"]) => slotLine({ ...SLOT, exit, status: "failed", downReason: "confirmedDead" }, facts)
    assert.deepEqual(dead({ kind: "group", group: groups[0].id }), { kind: "failed", reason: "Offline" })
    assert.deepEqual(dead({ kind: "source", source: base.source }), { kind: "failed", reason: "Offline" })
    assert.deepEqual(dead({ kind: "server", server: id("a") }), { kind: "failed", reason: "Offline" })
    assert.deepEqual(slotLine({ ...SLOT, status: "failed", downReason: null }, facts), { kind: "failed", reason: "Offline" })
    assert.deepEqual(slotLine({ ...SLOT, status: "failed", downReason: "noUsableServer" }, facts), { kind: "failed", reason: "No servers" })
  })
  test("a switch off Direct or Block to no server yet says it waits for one", () => {
    assert.equal(downWords("noExit"), "Connecting…")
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
  test("a press of the owner's out is the move to its server on every box, whatever the box drew, past UniFi's trouble alone, until the box lands there", () => {
    const berlin = { ...base, id: id("b"), label: "Berlin" }
    const pressing = { pressed: id("b"), servers: new Map([...servers, [id("b"), berlin]]) }
    for (const slot of [SLOT, { ...SLOT, status: "checking" as const }, { ...SLOT, status: "failed" as const, downReason: "confirmedDead" as const }, { ...SLOT, runtime: { ...SLOT.runtime, networkEstablished: false } }]) {
      assert.deepEqual(slotLine(slot, { ...facts, ...pressing }), { kind: "switching", switching: { server: berlin, words: "Switching to Berlin" } }, slot.status)
    }
    assert.equal(kind({ ...SLOT, server: id("b"), pending: true }, pressing), "switching", "staged there, still landing")
    assert.deepEqual(slotLine(SLOT, { ...facts, pressed: id("a") }), { kind: "on", server: servers.get(id("a")), lastKnown: false }, "landed on the server pressed, whatever the write is still doing")
    assert.deepEqual(slotLine(SLOT, { ...facts, pressed: id("gone") }), { kind: "switching", switching: { server: null, words: "Switching" } }, "a server the page hasn't read")
    assert.equal(kind(unifi({ client: "disabled" }), pressing), "clientDisabled")
    assert.equal(kind(SLOT, { ...pressing, picking: true }), "picking")
  })
  test("then the daemon's move, its checks and its failure, a failed slot whose Exit has no servers in the list's words", () => {
    assert.equal(kind({ ...SLOT, pending: true }), "switching")
    assert.equal(kind({ ...SLOT, status: "checking" }), "checking")
    assert.equal(kind({ ...SLOT, status: "failed" }, { ownerTroubles: EMPTY }), "ownerEmpty")
    assert.equal(kind({ ...SLOT, status: "failed", exit: { kind: "server", server: id("a") } }, { ownerTroubles: EMPTY }), "failed", "a server Exit has no owner")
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
  const facts: LineFacts = { picking: false, pressed: null, unifiTrouble: null, groups, sources: [], servers, list: "read", ownerTroubles: [], ownerServers: null }
  /* The runtime's last pass could vouch for no server: none applied, its phase unknown. */
  const unvouched: SlotView = { ...SLOT, appliedServer: null, runtime: { ...SLOT.runtime, phase: "unknown", applied: { kind: "down", reason: "unselected" } } }

  test("isn't switching: its line stands on its last known server, which its box draws as applied", () => {
    assert.equal(switchingTo(unvouched, groups, [], servers), null)
    assert.deepEqual(slotLine(unvouched, facts), { kind: "on", server: servers.get(id("a")), lastKnown: true })
    assert.equal(drawnServer(unvouched), "a")
    assert.equal(appliedOn(unvouched), "a", "so the owner's pick on it stands")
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
  id: `r-${status}` as SlotRuleView["id"], list: `l-${status}` as RuleListId, exit: { kind: "group", group: "mine" as GroupView["id"] }, status, downReason: status === "failed" ? "noUsableServer" : null,
  server: on as ServerView["id"], appliedServer: on as ServerView["id"], applied: on === null ? { kind: "down", reason: "unselected" } : { kind: "up", server: on as ServerView["id"] }, leavingBy: null, pending: false, listPending: false, ...patch,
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

  test("is faint while UniFi has no client of the slot present, whatever it serves on", () => {
    for (const client of ["disabled", "deleted", "none"] as const) assert.deepEqual(slotDot({ ...SLOT, pending: true, unifi: { ...SLOT.unifi, client } }, servers), { fill: { kind: "noClient" }, words: "Serving", pulse: false }, client)
  })

  test("with no rules it is its one route's", () => {
    assert.deepEqual(dot(inState("serving")), { fill: { kind: "rated", rating: "good" }, words: "Serving", pulse: false })
    assert.deepEqual(dot(inState("serving", [], on("bad"))), { fill: { kind: "rated", rating: "bad" }, words: "Serving · Offline · Not responding", pulse: false })
    assert.deepEqual(slotDot(inState("serving"), new Map()), { fill: { kind: "status", status: "serving" }, words: "Serving", pulse: false }, "the server isn't read")
    assert.deepEqual(dot(inState("checking")), { fill: { kind: "status", status: "checking" }, words: "Checking", pulse: true })
    assert.deepEqual(dot(inState("failed")), { fill: { kind: "status", status: "failed" }, words: "Failed", pulse: false })
    assert.deepEqual(dot(inState("direct")), { fill: { kind: "status", status: "direct" }, words: "Direct", pulse: false })
    assert.deepEqual(dot(inState("block")), { fill: { kind: "status", status: "block" }, words: "Block", pulse: false })
    assert.equal(dot(inState("serving", [], { pending: true })).pulse, true)
  })

  test("row 2: every route offline is Failed, whether or not the gate has closed", () => {
    for (const phase of ["closed", "ready", "unknown"] as const) {
      assert.deepEqual(dot(inState("failed", [ruleOf("failed")], { runtime: { ...SLOT.runtime, phase } })), { fill: { kind: "status", status: "failed" }, words: "Failed", pulse: false }, phase)
    }
  })

  test("row 3: a default offline beside rules that carry, or that are still checked", () => {
    assert.deepEqual(dot(inState("failed", [ruleOf("serving"), ruleOf("block"), ruleOf("failed")])), { fill: { kind: "status", status: "failed" }, words: "Default offline · 2 rules active", pulse: false })
    assert.equal(dot(inState("failed", [ruleOf("direct"), ruleOf("checking")])).words, "Default offline · 1 rule active")
    assert.deepEqual(dot(inState("failed", [ruleOf("checking"), ruleOf("failed")])), { fill: { kind: "status", status: "failed" }, words: "Default offline · Checking rules", pulse: true })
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
    assert.equal(dot(inState("checking", [ruleOf("serving", "bad")])).words, "Checking default · 1 rule active · Offline · Not responding")
  })

  test("row 7: served, by the default or by rules alone, with the worst server's reasons and what is still checked", () => {
    assert.deepEqual(dot(inState("serving", [ruleOf("serving", "good")])), { fill: { kind: "rated", rating: "good" }, words: "Serving", pulse: false })
    assert.deepEqual(dot(inState("direct", [ruleOf("serving"), ruleOf("serving", "good")])), { fill: { kind: "rated", rating: "good" }, words: "Serving (2 rules)", pulse: false })
    assert.equal(dot(inState("block", [ruleOf("serving")])).words, "Serving (1 rule)")
    assert.deepEqual(dot(inState("serving", [ruleOf("serving", "bad")])), { fill: { kind: "rated", rating: "bad" }, words: "Serving · Offline · Not responding", pulse: false }, "bad over good")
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
      const want = has("failed") && !has("serving", "direct", "block") && !has("checking") ? ["failed", "Failed"]
        : own === "failed" ? ["failed", "Default offline"]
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
  const facts: LineFacts = { picking: false, pressed: null, unifiTrouble: null, groups, sources: [], servers, list: "read", ownerTroubles: [], ownerServers: null }
  const EMPTY = [{ kind: "empty", tone: "bad", words: "No servers" }] as unknown as LineFacts["ownerTroubles"]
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
    assert.equal(line(of(ruleOf("serving")), { pressed: id("b") }).kind, "switching")
    assert.deepEqual(line(of(ruleOf("block", null, { exit: { kind: "block" } }))), { kind: "unplaced" })
  })
  test("a failed pool is empty by its members, and a pool with members and none up is Offline, whatever reason the daemon gives", () => {
    const group = { kind: "group", group: groups[0].id } as const
    const failed = (downReason: SlotRuleView["downReason"]) => ruleRoute(inState("direct"), ruleOf("failed", null, { exit: group, downReason }))
    assert.deepEqual(line(failed("noUsableServer"), { ownerServers: 0 }), { kind: "ownerEmpty", exit: group })
    assert.deepEqual(line(failed("noUsableServer"), { ownerServers: 3 }), { kind: "ownerOffline", exit: group }, "noUsableServer of a full pool")
    assert.deepEqual(line(failed("confirmedDead"), { ownerServers: 3 }), { kind: "ownerOffline", exit: group })
    assert.deepEqual(line(failed(null), { ownerServers: 3 }), { kind: "ownerOffline", exit: group })
    assert.deepEqual(line(failed("noUsableServer"), { ownerServers: 3, ownerTroubles: EMPTY }), { kind: "ownerOffline", exit: group }, "members outrank the list's words")
    assert.deepEqual(line(failed("serverRefused"), { ownerServers: 3 }), { kind: "failed", reason: "Server unsupported" }, "a reason of its own stays")
    assert.deepEqual(slotLine(inState("failed", [], { exit: group, downReason: "noUsableServer" }), { ...facts, ownerServers: 2 }), { kind: "ownerOffline", exit: group })
  })
  test("All servers is an owner as a group is, empty or not", () => {
    const all = (status: SlotRuleView["status"], on: string | null) => ruleRoute(inState("direct"), ruleOf(status, on, { exit: { kind: "all" } }))
    assert.deepEqual(line(all("failed", null), { ownerTroubles: EMPTY }), { kind: "ownerEmpty", exit: { kind: "all" } })
    assert.equal(line(all("failed", null)).kind, "failed")
    assert.equal(line(all("serving", "b")).kind, "on")
    const slot = inState("failed", [], { exit: { kind: "all" } })
    assert.deepEqual(slotLine(slot, { ...facts, ownerTroubles: EMPTY }), { kind: "ownerEmpty", exit: { kind: "all" } })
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
  test("a rule as sent is its id, its list and its Exit alone, and a new one leaves its id out", () => {
    assert.deepEqual(toRuleInput(ruleOf("serving")), { id: "r-serving", list: "l-serving", exit: { kind: "group", group: "mine" } })
    assert.deepEqual(Object.keys(toRuleInput({ ...ruleOf("serving"), id: null })), ["list", "exit"])
  })
})

describe("dotWords", () => {
  test("a slot's dot says its state", () => {
    assert.equal(dotWords({ ...SLOT, status: "serving" }), "Serving")
    assert.equal(dotWords({ ...SLOT, status: "checking" }), "Checking")
    assert.equal(dotWords({ ...SLOT, status: "failed" }), "Failed")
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

describe("nextSlotName", () => {
  test("takes the lowest number no VPN Client on the board has", () => {
    assert.equal(nextSlotName([], { foreign: [] }), "Slot 1")
    assert.equal(nextSlotName([{ name: "Slot 1" }, { name: "EU" }], { foreign: [{ id: "n", name: "Slot 2", enabled: true, trouble: null }] }), "Slot 3")
  })
  test("passes a name whatever the case of its letters", () => {
    assert.equal(nextSlotName([{ name: "SLOT 1" }], { foreign: [{ id: "n", name: "slot 2", enabled: true, trouble: null }] }), "Slot 3")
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
  test("says a group, subscription or split route is gone and a server unknown, and doesn't claim that while servers are unread", () => {
    const id = "x" as ServerView["id"]
    assert.equal(exitWords({ kind: "group", group: "g" as GroupView["id"] }, [], [], new Map()), "Removed group")
    assert.equal(exitWords({ kind: "source", source: "s" as SourceView["id"] }, [], [], new Map()), "Removed source")
    assert.equal(exitWords({ kind: "split", split: "sr" as never }, [], [], new Map()), "Removed split route")
    assert.equal(exitWords({ kind: "server", server: id }, [], [], new Map()), "Unknown server")
  })
  test("names what it finds", () => {
    assert.equal(exitWords({ kind: "direct" }, [], [], new Map()), "Direct")
    assert.equal(exitWords({ kind: "block" }, [], [], new Map()), "Block")
    assert.equal(exitWords({ kind: "all" }, [], [], new Map()), "All servers")
    assert.equal(exitWords({ kind: "source", source: "s" as SourceView["id"] }, [], [{ id: "s" as SourceView["id"], name: "Aurora" }], new Map()), "Aurora")
    assert.equal(exitWords({ kind: "split", split: "sr" as never }, [], [], new Map(), [{ id: "sr" as never, name: "Home split" }]), "Home split")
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

describe("a press on an owner's servers", () => {
  const FAST = { kind: "group", group: "fast" } as LeafExit
  const on = (id: string, minute: number, exit: SlotView["exit"], server: string | null): SlotView => ({ ...slot(id, minute), exit, appliedServer: server as SlotView["appliedServer"] })

  test("a press names and moves every slot whose Exit is the owner, in the board's order, whether serving, landing or closed", () => {
    const slots = [on("Home", 5, FAST, "fra"), on("Lab", 1, { kind: "source", source: "steady" } as SlotView["exit"], "fra"), on("EU", 2, FAST, "ams"), on("Travel", 9, FAST, null)]
    assert.deepEqual(ownerUsages(FAST as never, slots).map((u) => u.slot.name), ["EU", "Home", "Travel"])
    assert.equal(listed(["EU"]), "EU")
    assert.equal(listed(["EU", "Home"]), "EU and Home")
    assert.equal(listed(["Living room", "Office upstairs", "Kids tablet", "Travel router", "Home"]), "Living room, Office upstairs, Kids tablet, Travel router and Home")
  })

  test("and every rule on it, a slot's default before its rules, each by its slot and its list, and each slot once by name", () => {
    const lists = [{ id: "us" as RuleListId, name: "US streaming" }]
    const rule = (id: string, list: string, exit: LeafExit): SlotRuleView => ruleOf("serving", "ams", { id: id as SlotRuleView["id"], list: list as RuleListId, exit })
    const tv = { ...on("Apple TV", 1, FAST, "fra"), rules: [rule("r1", "us", FAST), rule("r2", "gone", FAST), rule("r3", "us", { kind: "all" })] }
    const home = { ...on("Home", 2, { kind: "direct" }, null), rules: [rule("r4", "us", FAST)] }
    const usages = ownerUsages(FAST as never, [home, tv])
    assert.deepEqual(usages.map((u) => usageName(u, lists)), ["Apple TV", "Apple TV (US streaming)", "Apple TV (Removed list)", "Home (US streaming)"])
    assert.deepEqual(slotNames(usages), ["Apple TV", "Home"])
    assert.deepEqual(ownerUsages({ kind: "all" }, [home, tv]).map((u) => u.rule?.id), ["r3"])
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

  const ids = (...xs: string[]) => xs as never[]
  const row = (server: string, over: Partial<Parameters<typeof switchRow>[1]> = {}) => switchRow(server as never, { inUse: new Set(ids("proxy")), pick: null, clearing: false, ...over })

  test("a row the slots are on takes no press, wherever it stands; every other row does", () => {
    assert.deepEqual(["proxy", "backup", "limit"].map((s) => row(s)), ["kept", "open", "open"])
    assert.deepEqual(["proxy", "backup", "limit"].map((s) => row(s, { inUse: new Set(ids("proxy", "backup")) })), ["kept", "kept", "open"], "while slots land, each server they are on")
  })

  test("while Clear is out the row in use stays as it is and every other row waits", () => {
    assert.deepEqual(["proxy", "backup", "limit"].map((s) => row(s, { clearing: true })), ["kept", "waiting", "waiting"])
  })

  test("the pinned server's row takes no press though a failover has the slots elsewhere: the band's Pin starts its hold again", () => {
    const pick = { server: "backup" as never, endsAt: "2026-11-27T00:00:00Z" }
    assert.deepEqual(["proxy", "backup", "limit"].map((s) => row(s, { pick })), ["kept", "kept", "open"])
    assert.deepEqual(["proxy", "backup", "limit"].map((s) => row(s, { pick, clearing: true })), ["kept", "kept", "waiting"])
  })
})

describe("the owner's pick on a box", () => {
  const AT = Date.parse("2026-11-20T12:00:00Z")
  const pick = (server: string, hours: number): Preferred => ({ server: server as Preferred["server"], endsAt: new Date(AT + hours * 3600e3).toISOString() })
  const H = 3600e3

  test("a pick holds until its end and not past it, through the whole day, and no pick holds nothing", () => {
    const day = pick("a", 24)
    for (const hours of [0, 6, 12, 23]) assert.deepEqual(heldPick(day, AT + hours * H), day, `${hours} hours on`)
    for (const hours of [24, 25]) assert.equal(heldPick(day, AT + hours * H), null, `${hours} hours on`)
    assert.equal(heldPick(null, AT), null)
  })

  test("a box carries it only while its slot is applied on the picked server, never while it lands, fails or is elsewhere", () => {
    const on = pick("a", 24)
    assert.equal(onPick(SLOT, on), true, "serving on the picked server")
    assert.equal(onPick(SLOT, pick("b", 24)), false, "on another server, as after a failover")
    assert.equal(onPick(SLOT, null), false, "no pick, as after Clear or its end")
    assert.equal(onPick({ ...SLOT, pending: true }, on), false, "its readback still pending")
    assert.equal(onPick({ ...SLOT, server: "b" as SlotView["server"] }, on), false, "the daemon has it on its way to another server")
    assert.equal(onPick({ ...SLOT, appliedServer: "b" as SlotView["appliedServer"], server: "a" as SlotView["server"] }, on), false, "still landing on the pick")
    assert.equal(onPick({ ...SLOT, status: "failed" }, on), false, "closed")
  })
})

describe("the band atop an owner's servers", () => {
  const id = (s: string) => s as ServerView["id"]
  const pick: Preferred = { server: id("a"), endsAt: "2026-11-27T00:00:00Z" }
  const band = (patch: Partial<Parameters<typeof switchBand>[0]>) => switchBand({ pick: null, staged: null, serving: id("a"), checking: false, online: 3, of: 3, ...patch })

  test("is Auto on the server the routes are on, with no pin to press there", () => {
    assert.deepEqual(band({}), { kind: "auto", serving: id("a") })
  })
  test("is the pin while one holds", () => {
    assert.deepEqual(band({ pick }), { kind: "pinned", pick })
  })
  test("holds a staged server over Auto, and over the pin, keeping both", () => {
    assert.deepEqual(band({ staged: id("b") }), { kind: "stagedAuto", candidate: id("b") })
    assert.deepEqual(band({ pick, staged: id("b") }), { kind: "stagedPinned", pick, candidate: id("b") })
  })
  test("says the pool is offline, with how many are online, while nothing serves and nothing is checked", () => {
    assert.deepEqual(band({ serving: null, online: 0, of: 4 }), { kind: "offline", online: 0, of: 4 })
    assert.deepEqual(band({ serving: null, checking: true }), { kind: "checking" })
  })
  test("says No servers for a pool with no members, never 0 of 0 online", () => {
    assert.deepEqual(band({ serving: null, online: 0, of: 0 }), { kind: "empty" })
    assert.deepEqual(band({ serving: null, online: 0, of: 4 }).kind, "offline")
  })
  test("its Pin pins the staged server, starts the pin's hold again, or pins Auto's server in place, and stands only for those", () => {
    assert.equal(bandPins(band({ staged: id("b") })), id("b"))
    assert.equal(bandPins(band({ pick, staged: id("b") })), id("b"))
    assert.equal(bandPins(band({ pick: { ...pick, server: id("c") } })), id("c"), "the pin, wherever the routes are")
    assert.equal(bandPins(band({})), id("a"), "the server Auto has the routes on")
    for (const patch of [{ serving: null, checking: true }, { serving: null, online: 0, of: 0 }, { serving: null, online: 0, of: 4 }]) assert.equal(bandPins(band(patch)), null, JSON.stringify(patch))
  })
})

describe("the segment beside a rule's Exit", () => {
  const id = (s: string) => s as ServerView["id"]
  const base = sample<{ items: ServerView[] }>("ServerPage.mixed").items[0]
  const server = { ...base, id: id("a"), label: "Amsterdam" }
  const group: LeafExit = { kind: "group", group: "mine" as GroupView["id"] }
  const on = { kind: "on", server, lastKnown: false } as const
  const seg = (exit: LeafExit | null, patch: Partial<Parameters<typeof exitSegment>[1]> = {}) => exitSegment(exit, { empty: false, line: null, locked: false, ...patch }).kind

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
  test("is the live pool, held by changes the page has", () => {
    assert.deepEqual(exitSegment(group, { empty: false, line: on, locked: true }), { kind: "pool", line: on, locked: true })
    assert.equal(seg(group, { line: { kind: "failed", reason: "Offline" } }), "pool")
    assert.equal(seg(group, { line: { kind: "checking" } }), "poolChecking")
  })
  test("is one server's, read-only, on or offline", () => {
    assert.equal(seg({ kind: "server", server: id("a") }, { line: on }), "server")
    assert.equal(seg({ kind: "server", server: id("a") }, { line: { kind: "failed", reason: "Offline" } }), "server")
    assert.equal(seg({ kind: "server", server: id("a") }, { line: { kind: "checking" } }), "none")
  })
})

describe("a split-routed tile's note", () => {
  const note = (slot: SlotView) => splitNoteWords(splitNote(routesOf(slot)))
  test("counts its rules while all is well", () => {
    assert.equal(note(inState("direct")), "0 rules")
    assert.equal(note(inState("direct", [ruleOf("serving")])), "1 rule")
    assert.equal(note(inState("serving", [ruleOf("serving"), ruleOf("block"), ruleOf("direct")])), "3 rules")
  })
  test("says how many rules are offline, briefly, whatever else moves", () => {
    assert.deepEqual(splitNote(routesOf(inState("serving", [ruleOf("failed"), ruleOf("serving", "a", { pending: true })]))), { kind: "offline", count: 1 })
    assert.equal(note(inState("serving", [ruleOf("failed"), { ...ruleOf("failed"), id: "r-2" as SlotRuleView["id"] }])), "2 offline")
  })
  test("is Switching or Checking while a route moves or is checked", () => {
    assert.equal(note(inState("serving", [ruleOf("serving", "a", { pending: true })])), "Switching…")
    assert.equal(note(inState("checking", [ruleOf("serving")])), "Checking…")
  })
})

describe("the Servers table's In use cell", () => {
  const carry = (slot: string, rule: string | null = null, via: string | null = null, exit: string | null = null) => ({ slot, rule, via, exit })
  test("a single server's route is a Single server's, never Direct, the WAN's Exit", () => {
    assert.equal(SINGLE_SERVER, "Single server")
    assert.equal(carryExit(carry("Slot 1")), "Single server")
    assert.equal(carryExit(carry("Slot 1", null, "EU", "EU")), "EU")
  })
  test("a group named Single server is a pool's, qualified and left to its card", () => {
    const pooled = carry("Slot 1", null, SINGLE_SERVER, SINGLE_SERVER)
    assert.equal(carryExit(pooled), "Single server")
    assert.deepEqual(carryCell([pooled]), { lead: "Slot 1", qualifier: "Single server", more: 0, complete: false })
    assert.equal(carryCell([carry("Slot 1"), carry("Slot 2", null, null, SINGLE_SERVER)])?.complete, false, "on its own tab too")
  })
  test("is the slot alone for a single server, and says all there is", () => {
    assert.deepEqual(carryCell([carry("Slot 1")]), { lead: "Slot 1", qualifier: null, more: 0, complete: true })
    assert.deepEqual(carryCell([carry("A slot with a very long name indeed")]), { lead: "A slot with a very long name indeed", qualifier: null, more: 0, complete: true })
  })
  test("qualifies a pool's route by its pool, and a rule's by its list alone, and leaves the rest to its card", () => {
    assert.deepEqual(carryCell([carry("Slot 1", null, "All servers", "All servers")]), { lead: "Slot 1", qualifier: "All servers", more: 0, complete: false })
    assert.deepEqual(carryCell([carry("Slot 1", "US streaming", "EU", "EU")]), { lead: "Slot 1", qualifier: "US streaming", more: 0, complete: false })
    assert.equal(carryCell([carry("Slot 1", null, null, "EU")])?.complete, false, "a pool on its own tab, which names no pool")
  })
  test("names two slots and counts the rest", () => {
    assert.deepEqual(carryCell([carry("Slot 1"), carry("Slot 2")]), { lead: "Slot 1, Slot 2", qualifier: null, more: 0, complete: true })
    assert.deepEqual(carryCell([carry("Slot 1"), carry("Slot 2"), carry("Slot 3")]), { lead: "Slot 1, Slot 2", qualifier: null, more: 1, complete: false })
    assert.deepEqual(carryCell([carry("Slot 1"), carry("Slot 1", "Apple")]), { lead: "Slot 1", qualifier: null, more: 1, complete: false })
  })
  test("two slots, one a rule's and one a pool's, leave their routes to the card", () => {
    assert.deepEqual(carryCell([carry("Television", "US streaming", "EU", "EU"), carry("Desk", null, "All servers", "All servers")]), { lead: "Television, Desk", qualifier: null, more: 0, complete: false })
  })
  test("is nothing for no route, and a carry is named by its slot and list", () => {
    assert.equal(carryCell([]), null)
    assert.equal(carryName(carry("Slot 1", "Apple")), "Slot 1 (Apple)")
  })
})
