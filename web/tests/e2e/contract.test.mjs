// The Go handler and the fake daemon must answer alike. One script of raw requests walks every route in ../../API.md
// against both, and each step compares status, kind, revision, ETag and the parts of the body the contract fixes.
// Every 2xx also parses against the schema the page uses.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { gzipSync } from "node:zlib"
import { z } from "zod"
import { AnalyticsReport, CloseFlowsView, GatewayView, RecordingView, SourceReport, CatalogView, GroupPreview, GroupView, ListInspection, ListText, ListUrl, MatchResponse, MatchSourceView, RefreshEvent, ReplacedEvent, ResourcesView, RouteView, ServerPage, Session, SettingsView, SlotView, SmartDNSProbeResult, SmartDNSProbeStart, SourceText, SourceView, SwitchEvent, UniFiClientsView, UpdateView, View, ProbeResult } from "../../src/lib/schema.ts"
import { ALL_CAPABILITIES, BR0, gatewayHost, profileBucket, server, skips, startFakeDaemon } from "./fake-daemon.mjs"
import { startRealDaemon } from "./real-daemon.mjs"

const BASE = "/sidegate/"
const FIRST_PORT = Number(process.env.E2E_PORT ?? 5461) + 8
const AURORA = "all-aurora"
const VPN_CLIENT = { kind: "vpnClient" }
const POOL = { name: "Asia", exit: { kind: "group", group: AURORA }, ingress: VPN_CLIENT }
/** A slot's edit to `exit`, for good or for `seconds`. */
const setExit = (exit, seconds = null) => ({ kind: "setExit", exit, duration: seconds === null ? "always" : { seconds } })
const rename = (name) => ({ kind: "rename", name })
const among = (...values) => ({ not: false, values })
const RULE = { sources: among("aurora"), countries: among(), protocols: among(), include: "", exclude: "", box: null }
/** A hand-picked group's rule: box is ticked, alone. */
const PICKED = { ...RULE, sources: among(), box: "ticked" }
const ORIGIN = { kind: "remote", url: "https://borealis.example/s3cr3t-token", userAgent: "Happ/3.0.0", refreshEverySeconds: 3600, paused: false }
const INPUT = { name: "Borealis", origin: ORIGIN }
const SETTINGS = { analyticsRetentionDays: 30 }
/** Both daemons' LAN: a bridge UniFi doesn't name, and one it does. */
const LANS = [BR0, { name: "br20", address: "192.168.20.1", prefix: "192.168.20.0/24", ipv6: true, network: "IoT" }]

let dist
let daemons

before(async () => {
  dist = mkdtempSync(path.join(os.tmpdir(), "contract-dist-"))
  mkdirSync(path.join(dist, "assets"))
  writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>page</title>")
  writeFileSync(path.join(dist, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>")
  writeFileSync(path.join(dist, "assets", "a.js"), "export {}")
  writeFileSync(path.join(dist, "assets", "a.js.gz"), gzipSync("export {}"))
  const [fake, real] = await Promise.allSettled([startFakeDaemon({ port: FIRST_PORT, dist, base: BASE }), startRealDaemon({ port: FIRST_PORT + 1, dist, base: BASE, lans: LANS })])
  /* One that started beside one that didn't is closed with the rest. */
  daemons = { ...(fake.value && { fake: fake.value }), ...(real.value && { real: real.value }) }
  for (const start of [fake, real]) if (start.status === "rejected") throw start.reason
})

after(async () => {
  await Promise.all(Object.values(daemons ?? {}).map((d) => d.close()))
  rmSync(dist, { recursive: true, force: true })
})

/** Sends one request; the defaults are what the page sends on a mutation. */
async function send(daemon, { method = "GET", path: route, body, raw, headers = {}, key, csrf = "token-1", json = true }) {
  const mutation = method !== "GET"
  const all = { ...(mutation && csrf ? { "X-Sidegate-Csrf": csrf } : {}), ...(mutation && key ? { "Idempotency-Key": key } : {}), ...headers }
  const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body))
  if (payload !== undefined && json) all["Content-Type"] = "application/json"
  const res = await fetch(daemon.url + route, { method, headers: all, body: payload })
  const text = await res.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = undefined }
  return { status: res.status, etag: res.headers.get("etag"), type: res.headers.get("content-type"), revision: res.headers.get("sidegate-revision"), text, json: parsed }
}

const keyed = (request) => (request.method ?? "GET") !== "GET" && !/^api\/slots\/[^/]+\/(close-flows|dns-probe)$/.test(request.path)
  && !["api/unifi/refresh", "api/groups/preview", "api/update/check", "api/update", "api/lists/inspect", "api/match", "api/host/restart-os", "api/activity/recording/start", "api/activity/recording/stop", "api/activity/recording/clear", "api/activity/recording/end"].includes(request.path)
const fingerprint = (request) => JSON.stringify([request.method, request.path, request.headers?.["If-Match"], request.headers?.["If-None-Match"], request.raw ?? JSON.stringify(request.body)])
/** A Test's answer is its result: it runs outside the daemon's commands and changes nothing to read. */
const isTest = (request) => /^api\/servers\/[^/]+\/probe$/.test(request.path)
/** What a daemon remembers under a key: none of the checks' refusals, no 5xx, no refusal of a reused key. */
const remembered = (request, answer) => request.key !== undefined && answer.status < 500 && answer.status !== 415 && answer.json?.kind !== "csrf"

/** Sends a keyed write between two reads of api/state, and holds its Sidegate-Revision to API.md: the view revision the
 * write was committed at, which is the view's right after it and past the one before it when the write was taken, or
 * for a replay the first answer's. The answer carries the read right after it as `after`. */
async function sendKeyed(daemon, request, firsts, who) {
  const before = (await send(daemon, { path: "api/state" })).json.revision
  const answer = await send(daemon, request)
  const state = (await send(daemon, { path: "api/state" })).json
  const after = state.revision
  const label = `${who}: ${request.method} ${request.path} (${request.key ?? "no key"}) answered ${answer.status}`
  assert.match(answer.revision ?? "", /^\d+$/, `${label} with no Sidegate-Revision`)
  const revision = Number(answer.revision)
  const first = request.key === undefined ? undefined : firsts.get(request.key)
  if (first?.fingerprint === fingerprint(request)) {
    assert.equal(revision, first.revision, `${label}: a replay names its first answer's revision`)
  } else {
    assert.ok(before <= revision, `${label}: Sidegate-Revision ${revision} is older than the view before it, ${before}`)
    assert.equal(revision, after, `${label}: Sidegate-Revision isn't the view's revision after the write`)
    if (answer.status < 300 && !isTest(request)) assert.ok(before < revision, `${label}: a write taken left the view at revision ${before}`)
    if (first === undefined && remembered(request, answer)) firsts.set(request.key, { fingerprint: fingerprint(request), revision })
  }
  return { ...answer, after: state }
}

const shapeOf = (answer) => ({
  status: answer.status, etag: answer.etag, kind: answer.json?.kind, reason: answer.json?.reason, detail: answer.json?.detail, revision: answer.json?.revision,
  line: answer.json?.line, fault: answer.json?.fault, failure: answer.json?.failure, diagnostics: answer.json?.diagnostics,
  /* A rule's ID and a review's confirmation are each daemon's own. */
  ...(answer.status >= 400 && { usedBy: answer.json?.usedBy?.map((use) => (use.rule ? { ...use, rule: true } : use)), confirmation: typeof answer.json?.confirmation }),
  json: answer.type?.startsWith("application/json") ?? false,
})

/** Runs one script on both daemons from their first state; `step` compares each request's answers. */
function contract(name, script) {
  test(name, async () => {
    for (const d of Object.values(daemons)) d.reset()
    daemons.fake.set({ gateway: gatewayHost({ interfaces: LANS }), vpnClients: { known: true, limit: 8, foreign: [] } })
    const firsts = { fake: new Map(), real: new Map() }
    const sent = (who, request) => (keyed(request) ? sendKeyed(daemons[who], request, firsts[who], who) : send(daemons[who], request))
    /* A request, or one of each daemon's own, as of an id each made itself. */
    const step = async (request, expected = {}) => {
      const of = (who) => (typeof request === "function" ? request(who) : request)
      const [fake, real] = await Promise.all([sent("fake", of("fake")), sent("real", of("real"))])
      const label = `${of("real").method ?? "GET"} ${of("real").path} (${of("real").key ?? "no key"})`
      assert.deepEqual(shapeOf(real), shapeOf(fake), `${label}: the two daemons differ. Real: ${real.text.slice(0, 300)}. Fake: ${fake.text.slice(0, 300)}`)
      if (expected.status !== undefined) assert.equal(real.status, expected.status, `${label}: ${real.text.slice(0, 300)}`)
      if (expected.kind !== undefined) assert.equal(real.json?.kind, expected.kind, label)
      if (expected.schema) {
        for (const [who, answer] of [["fake", fake], ["real", real]]) {
          const parsed = expected.schema.safeParse(answer.json)
          assert.ok(parsed.success, `${label}: ${who} doesn't fit the page's schema: ${parsed.success ? "" : z.prettifyError(parsed.error)}`)
        }
      }
      return { fake, real }
    }
    await script(step)
  })
}

const write = (path, key, extra = {}) => ({ method: "PUT", path, key, ...extra })

contract("reads answer in the page's schema", async (step) => {
  await step({ path: "api/session" }, { status: 200, schema: Session })
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, answer] of Object.entries(state)) {
    for (const g of answer.json.groups) assert.equal(g.firstChoice, g.order[0] ?? null, `${who}: ${g.id}'s first choice is rank 1 of its order`)
    for (const src of answer.json.sources) assert.equal(src.firstChoice, src.order[0] ?? null, `${who}: ${src.id}'s first choice is rank 1 of its order`)
  }
  const servers = await step({ path: "api/servers?limit=500&cursor=" }, { status: 200, schema: ServerPage })
  for (const [who, answer] of Object.entries(servers)) {
    for (const s of answer.json.items) assert.equal(s.health.pingAt === null, s.health.pingP50Ms === null, `${who}: ${s.id} has a ping exactly when it says when it was measured`)
  }
  await step({ path: "api/servers?limit=500&source=aurora&country=NL" }, { status: 200, schema: ServerPage })
  await step({ path: "api/servers?limit=nonsense" }, { status: 400, kind: "validation" })
  const from = new Date(Date.now() - 3600e3).toISOString()
  const to = new Date().toISOString()
  await step({ path: `api/analytics?from=${from}&to=${to}&bucket=300s&source=aurora&lineage=l-ams` }, { status: 200, schema: AnalyticsReport })
  await step({ path: `api/analytics?from=${to}&to=${from}&bucket=300s` }, { status: 400, kind: "validation" })
  await step({ path: `api/analytics?from=${from}&to=${to}&bucket=7s` }, { status: 400, kind: "validation" })
  await step({ path: `api/analytics/sources?from=${from}&to=${to}&bucket=900s` }, { status: 200, schema: SourceReport })
  await step({ path: `api/analytics/sources?from=${to}&to=${from}&bucket=900s` }, { status: 400, kind: "validation" })
  await step({ path: `api/analytics/sources?from=${from}&to=${to}&bucket=7s` }, { status: 400, kind: "validation" })
  await step({ path: "api/switches" }, { status: 200, schema: z.array(SwitchEvent) })
  await step({ path: "api/settings" }, { status: 200, schema: SettingsView })
  await step({ path: "api/resources" }, { status: 200, schema: ResourcesView })
  await step({ path: "api/update" }, { status: 200, schema: UpdateView })
  await step({ path: "api/nothing" }, { status: 404, kind: "validation" })
})

contract("the traffic recorder: idle until a tab owns it, and each control checks its token, body and session in Go's order", async (step) => {
  const owner = { "X-Sidegate-Record": "0123456789abcdef0123456789abcdef" }
  await step({ path: "api/activity/recording" }, { status: 200, schema: RecordingView })
  await step({ path: "api/activity/recording", headers: owner }, { status: 200, schema: RecordingView })
  const start = { method: "POST", path: "api/activity/recording/start" }
  await step({ ...start, body: {}, csrf: null, headers: owner }, { status: 403, kind: "csrf" })
  await step({ ...start, body: {} }, { status: 400, reason: "malformed" })
  await step({ ...start, body: {}, headers: { "X-Sidegate-Record": "short" } }, { status: 400, reason: "malformed" })
  await step({ ...start, body: { slot: "eu", more: 1 }, headers: owner }, { status: 400, reason: "malformed" })
  await step({ ...start, body: { slot: null }, headers: owner }, { status: 400, reason: "malformed" })
  await step({ ...start, body: { slot: "missing" }, headers: owner }, { status: 400, reason: "badQuery" })
  await step({ ...start, raw: "{}", json: false, headers: { ...owner, "Content-Type": "text/plain" } }, { status: 415, kind: "validation" })
  for (const control of ["stop", "clear"]) {
    const path = `api/activity/recording/${control}`
    await step({ method: "POST", path, body: { generation: "G" } }, { status: 400, reason: "malformed" })
    await step({ method: "POST", path, body: {}, headers: owner }, { status: 400, reason: "malformed" })
    await step({ method: "POST", path, body: { generation: "G", more: 1 }, headers: owner }, { status: 400, reason: "malformed" })
    await step({ method: "POST", path, body: { generation: "G" }, headers: owner }, { status: 409, reason: "stale" })
  }
  const after = await step({ path: "api/activity/recording", headers: owner }, { status: 200, schema: RecordingView })
  for (const answer of Object.values(after)) assert.equal(answer.json.state, "idle")

  const other = { "X-Sidegate-Record": "fedcba9876543210fedcba9876543210" }
  const started = await step({ ...start, body: {}, headers: owner }, { status: 200, schema: RecordingView })
  for (const answer of Object.values(started)) {
    assert.equal(answer.json.state, "recording")
    assert.ok(answer.json.generation.length > 0)
    assert.deepEqual(answer.json.items, [], "a recording starts with new connections only")
  }
  const busy = await step({ path: "api/activity/recording", headers: other }, { status: 200, schema: RecordingView })
  for (const answer of Object.values(busy)) {
    assert.equal(answer.json.state, "busy")
    assert.deepEqual(answer.json.items, [])
  }
  await step({ ...start, body: {}, headers: other }, { status: 409, reason: "busy" })
  await step({ ...start, body: {}, headers: owner }, { status: 409, reason: "busy" })
  await step({ method: "POST", path: "api/activity/recording/stop", body: { generation: "wrong" }, headers: owner }, { status: 409, reason: "stale" })
  const end = { method: "POST", path: "api/activity/recording/end" }
  await step({ ...end, csrf: null, headers: owner }, { status: 403, kind: "csrf" })
  await step(end, { status: 400, reason: "malformed" })
  await step({ ...end, headers: other }, { status: 409, reason: "busy" })

  // Generations are opaque and differ per daemon, so drive each daemon with its own generation and compare state transitions.
  const clearGen = {}
  for (const [name, d] of Object.entries(daemons)) {
    const res = await send(d, { method: "POST", path: "api/activity/recording/clear", body: { generation: started[name].json.generation }, headers: owner })
    assert.equal(res.status, 200, `${name} clear while recording`)
    const view = RecordingView.parse(res.json)
    assert.equal(view.state, "recording")
    assert.notEqual(view.generation, started[name].json.generation)
    assert.deepEqual(view.items, [], `${name} clear starts over empty`)
    clearGen[name] = view.generation
  }
  for (const [name, d] of Object.entries(daemons)) {
    const stopped = await send(d, { method: "POST", path: "api/activity/recording/stop", body: { generation: clearGen[name] }, headers: owner })
    assert.equal(stopped.status, 200, `${name} stop`)
    const view = RecordingView.parse(stopped.json)
    assert.equal(view.state, "stopped")
    assert.ok(view.stoppedAt !== null)
    const cleared = await send(d, { method: "POST", path: "api/activity/recording/clear", body: { generation: view.generation }, headers: owner })
    assert.equal(cleared.status, 200, `${name} clear while stopped`)
    assert.equal(RecordingView.parse(cleared.json).state, "idle")
  }
  await step({ ...start, body: {}, headers: owner }, { status: 200, schema: RecordingView })
  for (const what of ["running", "none"]) {
    for (const [name, { json }] of Object.entries(await step({ ...end, headers: owner }, { status: 200, schema: RecordingView }))) assert.equal(json.state, "idle", `${name} end with ${what}`)
  }
  await step({ ...start, body: {}, headers: other }, { status: 200, schema: RecordingView })
  await step({ ...end, headers: other }, { status: 200, schema: RecordingView })
})

contract("Close active sessions: a connection's or one LAN device's, checked in Go's order, leaving a recording running", async (step) => {
  const close = (slot, body, extra = {}) => ({ method: "POST", path: `api/slots/${slot}/close-flows`, body, ...extra })
  const PROXY = { kind: "proxy", interfaces: ["br0"], port: 1080, allow: [], username: "", udp: false }
  await step(write("api/slots/socks", "c-proxy", { body: { ...POOL, name: "Laptop proxy", ingress: PROXY }, headers: { "If-None-Match": "*" } }), { status: 200, schema: SlotView })
  const owner = { "X-Sidegate-Record": "0123456789abcdef0123456789abcdef" }
  const started = await step({ method: "POST", path: "api/activity/recording/start", body: {}, headers: owner }, { status: 200, schema: RecordingView })
  for (const answer of Object.values(started)) assert.equal(typeof answer.json.tcpDestroyAvailable, "boolean")

  await step(close("eu", {}, { csrf: null }), { status: 403, kind: "csrf" })
  await step(close("eu", {}, { csrf: "stale" }), { status: 403, kind: "csrf" })
  await step(close("eu", undefined, { raw: "{}", json: false, headers: { "Content-Type": "text/plain" } }), { status: 415, kind: "validation" })
  for (const raw of ["", "[]", "null", "{", '"x"', '{"clientIP":"192.168.1.23","clientIP":"192.168.1.24"}']) {
    await step(close("eu", undefined, { raw }), { status: 400, reason: "malformed" })
  }
  for (const body of [{ clientIP: "192.168.1.23", more: 1 }, { other: "192.168.1.23" }, { clientIP: "" }, { clientIP: null }, { clientIP: 7 }]) {
    await step(close("eu", body), { status: 400, reason: "malformed" })
  }
  for (const clientIP of ["192.168.001.23", "192.168.1", "fe80::1", "::ffff:192.168.1.23", "127.0.0.1", "0.0.0.0", "192.168.1.23:80", "nas.lan"]) {
    await step(close("eu", { clientIP }), { status: 400, reason: "badQuery" })
  }
  await step(close("gateway", { clientIP: "192.168.1.23" }), { status: 400, reason: "badQuery" })
  await step(close("gateway", { clientIP: "nonsense" }), { status: 400, reason: "badQuery" })
  await step(close("missing", { more: 1 }), { status: 400, reason: "malformed" })
  await step(close("missing", {}), { status: 404, kind: "validation", reason: "slotGone" })
  await step(close("missing", { clientIP: "192.168.1.23" }), { status: 404, kind: "validation", reason: "slotGone" })

  for (const answer of Object.values(await step(close("eu", {}), { status: 200, schema: CloseFlowsView }))) assert.equal(answer.json.lanClosed, 0, "a VPN Client has no LAN listener")
  await step(close("eu", { clientIP: "192.168.1.23" }), { status: 200, schema: CloseFlowsView })
  for (const body of [{}, { clientIP: "192.168.1.23" }]) {
    for (const answer of Object.values(await step(close("socks", body), { status: 200, schema: CloseFlowsView }))) {
      assert.deepEqual([answer.json.tcpClosed, answer.json.tcpSkipped, answer.json.udpReset], [0, 0, false], "a listener closes its own sessions and resets no UDP inbound")
    }
  }
  const still = await step({ path: "api/activity/recording", headers: owner }, { status: 200, schema: RecordingView })
  for (const [who, answer] of Object.entries(still)) {
    assert.equal(answer.json.state, "recording", `${who}: the recording runs on`)
    assert.equal(answer.json.generation, started[who].json.generation, `${who}: in the same generation`)
  }
})

contract("every mutation's checks run in order, and none is remembered", async (step) => {
  const put = { path: "api/settings", method: "PUT", body: SETTINGS, headers: { "If-Match": '"5"' } }
  await step({ ...put, csrf: "stale", key: "k" }, { status: 403, kind: "csrf" })
  await step({ ...put, csrf: null, key: "k" }, { status: 403, kind: "csrf" })
  await step({ ...put }, { status: 400, kind: "validation" })
  await step({ ...put, key: "k", json: false }, { status: 415, kind: "validation" })
  await step({ ...put, key: "k", raw: JSON.stringify(SETTINGS), headers: { ...put.headers, "Content-Type": "text/plain" }, json: false }, { status: 415, kind: "validation" })
  await step({ ...put, key: "k" }, { status: 200, schema: SettingsView })
  await step({ method: "DELETE", path: "api/slots/none", key: "no-type" }, { status: 404, kind: "validation" })
})

contract("settings: replace only, with revisions and replays", async (step) => {
  const body = SETTINGS
  await step(write("api/settings", "none", { body }), { status: 428, kind: "validation" })
  await step(write("api/settings", "create", { body, headers: { "If-None-Match": "*" } }), { status: 412, kind: "staleRevision" })
  await step(write("api/settings", "both", { body, headers: { "If-None-Match": "*", "If-Match": '"5"' } }), { status: 428, kind: "validation" })
  const over5 = { body, headers: { "If-Match": '"5"' } }
  const first = await step(write("api/settings", "a", over5), { status: 200, schema: SettingsView })
  assert.equal(first.real.json.revision, 6)
  const replay = await step(write("api/settings", "a", over5), { status: 200, schema: SettingsView })
  assert.deepEqual(replay.real.json, first.real.json, "a replay is the first answer")
  await step(write("api/settings", "a", { ...over5, body: { ...body, analyticsRetentionDays: 31 } }), { status: 422, kind: "validation" })
  await step(write("api/settings", "a", { body, headers: { "If-Match": '"6"' } }), { status: 422, kind: "validation" })
  const refused = await step(write("api/settings", "b", over5), { status: 412, kind: "staleRevision" })
  assert.equal(refused.real.json.revision, 6)
  assert.equal(refused.real.etag, '"6"')
  await step(write("api/settings", "c", { body, headers: { "If-Match": '"6"' } }), { status: 200 })
  const again = await step(write("api/settings", "b", over5), { status: 412, kind: "staleRevision" })
  assert.equal(again.real.json.revision, 6, "a refusal replays what it first named, though 7 is stored now")
  await step(write("api/settings", "weak", { body, headers: { "If-Match": 'W/"7"' } }), { status: 412, kind: "staleRevision" })
  await step(write("api/settings", "word", { body, headers: { "If-Match": '"seven"' } }), { status: 412, kind: "staleRevision" })
  await step(write("api/settings", "unread", { raw: "{", headers: { "If-Match": '"7"' } }), { status: 400, kind: "validation" })
})

const preferences = (key, revision, checkForUpdates, releaseCandidates) =>
  write("api/settings/updates", key, { body: { checkForUpdates, releaseCandidates }, headers: { "If-Match": `"${revision}"` } })

contract("both update preferences change at one revision, independently of retention", async (step) => {
  const ok = { status: 200, schema: SettingsView }
  const read = async () => (await step({ path: "api/settings" }, ok)).real.json
  const before = await read()
  assert.deepEqual([before.checkForUpdates, before.releaseCandidates], [true, false])
  const input = preferences("both", 5, false, true)
  await step({ ...input, key: "missing", headers: {} }, { status: 428, kind: "validation" })
  await step({ ...input, key: "create", headers: { "If-None-Match": "*" } }, { status: 412, kind: "staleRevision" })
  const first = (await step(input, ok)).real.json
  assert.deepEqual(first, { ...before, revision: 6, checkForUpdates: false, releaseCandidates: true })
  assert.deepEqual((await step(input, ok)).real.json, first, "retry replays both at the original revision")
  await step(preferences("both", 5, false, false), { status: 422, kind: "validation" })
  await step(preferences("old", 5, true, false), { status: 412, kind: "staleRevision" })
  assert.deepEqual(await read(), first, "a conflict writes neither preference")
  const retained = await step(write("api/settings", "retention", { body: { analyticsRetentionDays: 90 }, headers: { "If-Match": '"6"' } }), ok)
  assert.deepEqual(retained.real.json, { ...first, analyticsRetentionDays: 90, revision: 7 })
  await step(write("api/settings", "with-check", { body: { ...SETTINGS, checkForUpdates: true }, headers: { "If-Match": '"7"' } }), { status: 400, kind: "validation" })
  await step(write("api/settings", "with-channel", { body: { ...SETTINGS, releaseCandidates: true }, headers: { "If-Match": '"7"' } }), { status: 400, kind: "validation" })
  const invalid = [{}, { checkForUpdates: false }, { releaseCandidates: true }, { checkForUpdates: null, releaseCandidates: true },
    { checkForUpdates: false, releaseCandidates: null }, { checkForUpdates: "no", releaseCandidates: true },
    { checkForUpdates: true, releaseCandidates: 0 }, { checkForUpdates: true, releaseCandidates: false, extra: true }]
  for (const [i, body] of invalid.entries()) {
    await step(write("api/settings/updates", `bad-${i}`, { body, headers: { "If-Match": '"7"' } }), { status: 400, kind: "validation" })
  }
  assert.deepEqual(await read(), retained.real.json)
  const same = await step(preferences("same", 7, false, true), ok)
  assert.equal(same.real.json.revision, 8)
  const stable = await step(preferences("stable", 8, false, false), ok)
  assert.deepEqual(stable.real.json, { ...retained.real.json, releaseCandidates: false, revision: 9 })
})

/** What both daemons say of updates, without what each makes itself: times and ids. */
const updatesAlike = ({ fake, real }, label) => {
  const said = ({ json }) => ({
    ...json, guide: json.guide && json.guide.split("/sidegate")[1], check: { ...json.check, at: json.check.at !== null }, offered: json.offered && { ...json.offered, notes: json.offered.notes.split("/releases")[1] },
    running: json.running && { ...json.running, attempt: null }, last: json.last && { ...json.last, attempt: null, at: null },
  })
  assert.deepEqual(said(real), said(fake), label)
  return said(real)
}

contract("updates: a check, one job at a time, and its end read from the view", async (step) => {
  const read = async (label) => updatesAlike(await step({ path: "api/update" }, { status: 200, schema: UpdateView }), label)
  const post = (path, body, expected) => step({ method: "POST", path, body }, expected)
  const press = (version, restartsCore = false) => ({ method: "POST", path: "api/update", body: { version, restartsCore } })
  const both = (change) => Object.values(daemons).forEach(change)
  assert.deepEqual(await read("at first"), { version: "v0.1.0", releases: true, guide: "/blob/v0.1.0/docs/operate.md", check: { at: false, failure: null }, offered: null, running: null, last: null })
  await step({ ...press("v0.2.0"), csrf: "stale" }, { status: 403, kind: "csrf" })
  await step({ method: "POST", path: "api/update/check", raw: "{}", json: false }, { status: 415, kind: "validation" })
  for (const body of [{}, { auto: "yes" }, { auto: true, more: 1 }, null]) await post("api/update/check", body, { status: 400, kind: "validation" })
  for (const body of [{}, { version: "v0.2.0" }, { restartsCore: false }, { version: "v0.2.0", restartsCore: null }, { version: 2, restartsCore: false }]) await post("api/update", body, { status: 400, kind: "validation" })
  await step(press("v0.2.0"), { status: 422, kind: "validation" })
  both((d) => d.set({ latest: "v0.2.0" }))
  const loaded = updatesAlike(await post("api/update/check", { auto: true }, { status: 200, schema: UpdateView }), "the page loaded")
  assert.deepEqual(loaded.offered, { version: "v0.2.0", restartsCore: false, notes: "/tag/v0.2.0" })
  both((d) => d.set({ latest: "v0.3.0" }))
  assert.equal(updatesAlike(await post("api/update/check", { auto: true }, { status: 200, schema: UpdateView }), "loaded again").offered.version, "v0.2.0", "a second load asks nobody")
  assert.equal(updatesAlike(await post("api/update/check", { auto: false }, { status: 200, schema: UpdateView }), "pressed").offered.version, "v0.3.0", "a press does")
  both((d) => d.set({ latest: null }))
  const failed = updatesAlike(await post("api/update/check", { auto: false }, { status: 200, schema: UpdateView }), "a failed check")
  assert.deepEqual([failed.check.failure, failed.offered.version], ["filesUnavailable", "v0.3.0"], "a failure keeps the offer")
  await step(press("v0.2.0"), { status: 422, kind: "validation" })
  await step(press("v0.3.0", true), { status: 422, kind: "validation" })
  const pressed = await step(press("v0.3.0"), { status: 202, schema: UpdateView })
  assert.equal(updatesAlike(pressed, "an update runs").running.version, "v0.3.0")
  const again = await step(press("v0.3.0"), { status: 202, schema: UpdateView })
  for (const who of ["fake", "real"]) assert.equal(again[who].json.running.attempt, pressed[who].json.running.attempt, `${who}: a press while one runs is answered with it`)
  both((d) => d.endUpdate({ outcome: "failed", reason: "checksum", message: "x" }))
  const ended = await read("it failed")
  assert.deepEqual([ended.running, ended.last.outcome, ended.last.reason, ended.offered.version], [null, "failed", "checksum", "v0.3.0"])
  const next = await step(press("v0.3.0"), { status: 202, schema: UpdateView })
  for (const who of ["fake", "real"]) assert.notEqual(next[who].json.running.attempt, pressed[who].json.running.attempt, `${who}: a press after it ended is a new attempt`)
  both((d) => d.endUpdate({ outcome: "rolledBack", message: "x" }))
  assert.deepEqual([(await read("it rolled back")).last.outcome], ["rolledBack"])
  await step(preferences("updates-off", 5, false, false), { status: 200 })
  both((d) => d.set({ latest: "v0.4.0" }))
  updatesAlike(await post("api/update/check", { auto: false }, { status: 200, schema: UpdateView }), "a press with the setting off")
  both((d) => d.set({ version: "dev-7990743" }))
  assert.deepEqual(await read("a development build"), { version: "dev-7990743", releases: false, guide: null, check: { at: false, failure: null }, offered: null, running: null, last: null })
  updatesAlike(await post("api/update/check", { auto: true }, { status: 200, schema: UpdateView }), "its page loaded")
  await post("api/update/check", { auto: false }, { status: 422, kind: "unsupported" })
  await step(press("v0.4.0"), { status: 422, kind: "unsupported" })
})

contract("updates: one that found another release the latest has its check run again within the day", async (step) => {
  const check = async (auto, label) => updatesAlike(await step({ method: "POST", path: "api/update/check", body: { auto } }, { status: 200, schema: UpdateView }), label)
  const read = async (label) => updatesAlike(await step({ path: "api/update" }, { status: 200, schema: UpdateView }), label)
  const press = (version) => step({ method: "POST", path: "api/update", body: { version, restartsCore: false } }, { status: 202, schema: UpdateView })
  const both = (change) => Object.values(daemons).forEach(change)
  /* Go's times are finer than the fake's milliseconds, and the two a rule compares are never in one. */
  const tick = () => new Promise((done) => setTimeout(done, 5))
  both((d) => d.set({ latest: "v0.2.0" }))
  await check(true, "the page loaded")
  await tick()
  await press("v0.2.0")
  both((d) => d.set({ latest: "v0.3.0" }))
  both((d) => d.endUpdate({ outcome: "failed", reason: "offerChanged", message: "x" }))
  assert.equal((await read("it found another")).offered, null, "v0.2.0 isn't the latest now")
  await tick()
  assert.equal((await check(true, "the page loaded again")).offered.version, "v0.3.0", "the automatic check fetched, within the day")
  both((d) => d.set({ latest: "v0.4.0" }))
  assert.equal((await check(true, "and again")).offered.version, "v0.3.0", "once")
  await press("v0.3.0")
  both((d) => d.endUpdate({ outcome: "failed", reason: "checksum", message: "x" }))
  assert.equal((await check(true, "after another failure")).offered.version, "v0.3.0", "which rechecks nothing")
  await press("v0.3.0")
  await tick()
  both((d) => d.set({ latest: "v0.3.0" }))
  await check(false, "pressed while it runs")
  both((d) => d.endUpdate({ outcome: "failed", reason: "offerChanged", message: "x" }))
  assert.equal((await read("it found another, and the check since is newer")).offered.version, "v0.3.0")
  both((d) => d.set({ latest: "v0.4.0" }))
  assert.equal((await check(true, "the page loaded then")).offered.version, "v0.3.0", "a check since the press isn't run again")
})

contract("updates: each channel checks its own head, a move of it offers nothing the other found, and nothing older than what runs", async (step) => {
  const check = async (auto, label) => updatesAlike(await step({ method: "POST", path: "api/update/check", body: { auto } }, { status: 200, schema: UpdateView }), label)
  const read = async (label) => updatesAlike(await step({ path: "api/update" }, { status: 200, schema: UpdateView }), label)
  let moves = 0
  const channel = (on) => step(preferences(`channel-${moves}`, 5 + moves++, true, on), { status: 200, schema: SettingsView })
  const both = (change) => Object.values(daemons).forEach(change)
  const offered = (view) => view.offered?.version ?? null
  both((d) => d.set({ latest: "v0.2.0", candidate: "v0.3.0-rc.1" }))
  assert.equal(offered(await check(true, "the page loaded")), "v0.2.0", "the stable head")
  await channel(true)
  const moved = await read("candidates taken")
  assert.deepEqual([moved.offered, moved.check], [null, { at: false, failure: null }], "the stable check is none of the candidates' channel")
  assert.equal(offered(await check(true, "the page loaded on candidates")), "v0.3.0-rc.1", "the automatic check is due at once on a channel not yet checked")
  both((d) => d.set({ candidate: "v0.3.0-rc.2" }))
  assert.equal(offered(await check(true, "loaded again")), "v0.3.0-rc.1", "within the day nothing is fetched")
  assert.equal(offered(await check(false, "pressed")), "v0.3.0-rc.2", "a press fetches the channel's head")
  await channel(false)
  const back = await read("candidates given up")
  assert.deepEqual([back.offered, back.check], [null, { at: false, failure: null }], "the candidates' check is none of the stable channel")
  await check(true, "the page loaded on stable, between moves")
  await channel(true)
  await channel(false)
  assert.deepEqual((await read("taken and given up unchecked")).check, { at: false, failure: null }, "a move discards the check, so a move back finds none")
  assert.equal(offered(await check(true, "the page loaded on stable")), "v0.2.0")
  both((d) => d.set({ version: "v0.3.0-rc.2" }))
  assert.equal(offered(await check(false, "a candidate runs, on stable")), null, "an update never goes back")
  both((d) => d.set({ latest: "v0.3.0" }))
  assert.equal(offered(await check(false, "its stable release is out")), "v0.3.0", "a candidate's own release is newer than it")
  await channel(true)
  assert.equal(offered(await check(false, "the candidate feed lags graduation")), "v0.3.0")
  both((d) => d.set({ candidate: null }))
  assert.equal(offered(await check(false, "the candidate feed is missing")), "v0.3.0")
  both((d) => d.set({ latest: "v0.2.0", candidate: "v0.3.0-rc.1" }))
  assert.equal(offered(await check(false, "an older candidate heads the channel")), null, "nothing older than what runs")
})

contract("every route that reads a body answers one of another form as Go does", async (step) => {
  const create = { "If-None-Match": "*" }
  const routes = [
    ["PUT", "api/settings", { "If-Match": '"5"' }], ["PUT", "api/settings/updates", { "If-Match": '"5"' }], ["POST", "api/update/check"], ["POST", "api/update"], ["PUT", "api/unifi/key"],
    ["PUT", "api/slots/new", create], ["PUT", "api/slots/eu", { "If-Match": '"3"' }], ["PUT", "api/routes/new", create], ["POST", "api/groups/preview"], ["PUT", "api/groups/new", create],
    ["PUT", `api/groups/${AURORA}`, { "If-Match": '"1"' }], ["PUT", "api/sources/new", create], ["PUT", "api/sources/aurora", { "If-Match": '"1"' }],
    ["POST", "api/sources/aurora/refresh"], ["PUT", "api/lists", create], ["PUT", "api/lists/new", { "If-Match": '"1"' }],
    ["POST", "api/lists/inspect"], ["POST", "api/match"],
  ]
  const bodies = [null, {}, [], 5, "x", true, { name: null }, { name: "x", exit: null }, { name: "x", origin: null }, { name: "x", origin: { kind: "manual" } }, { name: "x", origin: { kind: "other" } }, { members: null }, { ticked: null }]
  for (const [method, path, headers = {}] of routes) {
    for (const body of bodies) {
      const answers = await step({ method, path, headers, body, key: `${method} ${path} ${JSON.stringify(body)}` })
      if (path === "api/settings/updates") assert.equal(answers.real.status, 400, JSON.stringify(body))
      for (const d of Object.values(daemons)) if (answers.real.status < 300) d.reset()
    }
  }
})

contract("a match test names every slice and rule a destination is in, a draft's too, and refuses what no list holds", async (step) => {
  const video = madeIds(await step(makeList("m-video", manual("Video", "youtube.com\n203.0.113.0/24\n")), { status: 200, schema: MatchSourceView }))
  const exact = madeIds(await step(makeList("m-exact", manual("Exact", "full:www.youtube.com\n")), { status: 200, schema: MatchSourceView }))
  const saved = await step((who) => putRoute("home", "m-route", homeOf([on([ref(video[who])], { kind: "block" }), on([ref(exact[who])], { kind: "direct" }, { inline: ["tracker.example", "198.51.100.0/24"] })]), create), { status: 200, schema: RouteView })
  const match = (query, draft) => ({ method: "POST", path: "api/match", body: draft === undefined ? { query } : { query, draft } })
  const domain = await step(match(" WWW.YouTube.com. "), { status: 200, schema: MatchResponse })
  const ip = await step(match("203.0.113.9"), { status: 200, schema: MatchResponse })
  const draft = { rules: [{ inline: ["10.0.0.1", "Tracker.Example"], refs: [{ source: "nowhere", slice: "" }] }] }
  const drafted = await step((who) => match("tracker.example", { rules: [{ ...draft.rules[0], refs: [ref(video[who]), ...draft.rules[0].refs] }] }), { status: 200, schema: MatchResponse })
  const none = await step(match("nothing.example"), { status: 200, schema: MatchResponse })
  const idn = await step(match("WWW.Пример.рф", { rules: [{ inline: ["пример.рф"], refs: [] }] }), { status: 200, schema: MatchResponse })
  const verdict = (rest) => ({ winner: null, shadowed: [], earlierOtherKind: [], matchedRefs: [], matchedInline: [], ...rest })
  for (const who of ["fake", "real"]) {
    const both = [video[who], exact[who]].toSorted().map((source) => ({ source, slice: "" }))
    assert.deepEqual(domain[who].json, { kind: "domain", normalized: "www.youtube.com", matchedSlices: both, routes: [{ route: "home", revision: saved[who].json.revision, ...verdict({ winner: 0, shadowed: [1],
      matchedRefs: [{ ruleIndex: 0, source: video[who], slice: "" }, { ruleIndex: 1, source: exact[who], slice: "" }] }) }] }, who)
    assert.deepEqual(ip[who].json, { kind: "ipv4", normalized: "203.0.113.9", matchedSlices: [{ source: video[who], slice: "" }],
      routes: [{ route: "home", revision: saved[who].json.revision, ...verdict({ winner: 0, matchedRefs: [{ ruleIndex: 0, source: video[who], slice: "" }] }) }] }, who)
    assert.deepEqual(drafted[who].json, {
      kind: "domain", normalized: "tracker.example", matchedSlices: [],
      routes: [{ route: "home", revision: saved[who].json.revision, ...verdict({ winner: 1, earlierOtherKind: [0], matchedInline: [{ ruleIndex: 1, entry: "domain:tracker.example" }] }) }],
      draft: { ...verdict({ winner: 0, matchedInline: [{ ruleIndex: 0, entry: "domain:tracker.example" }] }), unloadedRefs: [{ ruleIndex: 0, source: "nowhere", slice: "" }],
        faults: [{ ruleIndex: 0, entryIndex: 0, entry: "10.0.0.1", fault: "private" }] },
    }, `${who}: a draft's entries as typed, its faults and what it refers to that holds nothing`)
    assert.deepEqual(none[who].json.routes, [{ route: "home", revision: saved[who].json.revision, ...verdict({ earlierOtherKind: [0, 1] }) }], `${who}: rules that hold IPs may take a name's address first`)
    assert.deepEqual([idn[who].json.normalized, idn[who].json.draft.matchedInline], ["www.xn--e1afmkfd.xn--p1ai", [{ ruleIndex: 0, entry: "domain:xn--e1afmkfd.xn--p1ai" }]], `${who}: a name past ASCII is its Punycode`)
  }
  for (const [query, reason] of [["", "badDestination"], ["not a host", "badDestination"], ["1.2.3", "badDestination"], ["2001:db8::1", "ipv6Destination"], ["192.168.1.1", "privateDestination"], ["198.18.0.1", "privateDestination"]]) {
    const refused = await step(match(query), { status: 422, kind: "validation" })
    assert.equal(refused.real.json.reason, reason, query)
  }
  for (const odd of [{ rules: null }, { rules: Array.from({ length: 33 }, () => ({ inline: ["a.example"], refs: [] })) }]) {
    assert.equal((await step(match("a.example", odd), { status: 422, kind: "validation" })).real.json.reason, "malformed")
  }
  await step(match("a.example", { rules: [], extra: 1 }), { status: 400, kind: "validation" })
})

contract("the UniFi key: one line", async (step) => {
  await step(write("api/unifi/key", "two-lines", { body: { key: "two words" } }), { status: 400, kind: "validation" })
  await step(write("api/unifi/key", "extra", { body: { key: "k", other: 1 } }), { status: 400, kind: "validation" })
})

contract("the UniFi key removed: nothing UniFi said is left, and its VPN Client's slot is", async (step) => {
  const remove = (key, extra = {}) => ({ method: "DELETE", path: "api/unifi/key", key, ...extra })
  const read = async (what) => {
    const { fake, real } = await step({ path: "api/state" }, { status: 200, schema: View })
    const of = ({ json: view }) => ({ trouble: view.unifiTrouble, acceptedAt: view.unifi.acceptedAt, vpnClients: view.vpnClients, slot: view.slots.find((s) => s.id === "eu").unifi })
    assert.deepEqual(of(real), of(fake), what)
    return of(real)
  }
  await step(remove("k-forged", { csrf: "" }), { status: 403, kind: "csrf" })
  assert.equal((await step({ path: "api/state" })).real.json.unifiTrouble, null, "a refused removal removes nothing")
  await step(remove("k-gone"), { status: 200 })
  const gone = await read("the key removed")
  assert.deepEqual(gone, { trouble: "noKey", acceptedAt: null, vpnClients: { known: false, limit: 8, foreign: [] },
    slot: { routes: [], name: "EU", interface: "pxa1", known: false, client: "none", trouble: null } })
  await step(remove("k-gone"), { status: 200 })
  await step(remove("k-none"), { status: 200 })
  assert.deepEqual(await read("removed again"), gone)
  await step({ path: "api/unifi/clients" }, { status: 409, kind: "conflict" })
  await step({ method: "POST", path: "api/unifi/refresh" }, { status: 409, kind: "conflict" })
  await step({ method: "DELETE", path: "api/slots/eu", key: "k-slot", headers: { "If-Match": '"3"' } }, { status: 200 })
  await step(write("api/unifi/key", "k-next", { body: { key: "test-key" } }), { status: 200 })
  assert.equal((await step({ path: "api/state" })).real.json.unifiTrouble, null)
})

contract("slots: create, replace, delete, and revisions past a delete", async (step) => {
  const path = "api/slots/asia"
  await step(write(path, "s-none", { body: POOL }), { status: 428, kind: "validation" })
  await step(write(path, "s-gone", { body: rename("Asia"), headers: { "If-Match": '"1"' } }), { status: 404, kind: "validation" })
  await step(write(path, "s-zero", { body: rename("Asia"), headers: { "If-Match": '"0"' } }), { status: 404, kind: "validation" })
  await step(write(path, "s-unread", { raw: "not json", headers: { "If-None-Match": "*" } }), { status: 400, kind: "validation" })
  await step(write(path, "s-blank", { body: { ...POOL, name: "" }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  const created = await step(write(path, "s-new", { body: POOL, headers: { "If-None-Match": "*" } }), { status: 200, schema: SlotView })
  assert.equal(created.real.json.version, 1)
  assert.equal(created.real.json.name, "Asia")
  assert.deepEqual(created.real.json.exit, POOL.exit)
  const replay = await step(write(path, "s-new", { body: POOL, headers: { "If-None-Match": "*" } }), { status: 200, schema: SlotView })
  assert.deepEqual(replay.real.json, created.real.json, "a replay is the first answer")
  const taken = await step(write(path, "s-taken", { body: POOL, headers: { "If-None-Match": "*" } }), { status: 412, kind: "staleRevision" })
  assert.equal(taken.real.json.revision, 1)
  const renamed = await step(write(path, "s-edit", { body: rename("Far East"), headers: { "If-Match": '"1"' } }), { status: 200, schema: SlotView })
  assert.equal(renamed.real.json.version, 2)
  const stale = await step(write(path, "s-stale", { body: rename("Asia"), headers: { "If-Match": '"1"' } }), { status: 412, kind: "staleRevision" })
  assert.equal(stale.real.json.revision, 2)
  assert.equal(stale.real.etag, '"2"')
  await step({ method: "DELETE", path, key: "s-del" }, { status: 200 })
  await step({ method: "DELETE", path, key: "s-del" }, { status: 200 })
  await step({ method: "DELETE", path, key: "s-del-2" }, { status: 404, kind: "validation" })
  await step(write(path, "s-after", { body: rename("Asia"), headers: { "If-Match": '"2"' } }), { status: 404, kind: "validation" })
  const reborn = await step(write(path, "s-reborn", { body: POOL, headers: { "If-None-Match": "*" } }), { status: 200, schema: SlotView })
  assert.equal(reborn.real.json.version, 3, "an id's revisions carry on past a delete")
  await step({ method: "DELETE", path, key: "s-del-3" }, { status: 200 })
  await new Promise((done) => setTimeout(done, 500))
  const later = await step(write(path, "s-later", { body: POOL, headers: { "If-None-Match": "*" } }), { status: 200, schema: SlotView })
  assert.equal(later.real.json.version, 4, "also once the delete has finished")
})

contract("a slot's name is at most 48 characters with no control character, and is kept without the blanks around it", async (step) => {
  const make = (id, key, name) => write(`api/slots/${id}`, key, { body: { ...POOL, name }, headers: { "If-None-Match": "*" } })
  const long = "я".repeat(48)
  const made = await step(make("named", "n-long", ` ${long}\n`), { status: 200, schema: SlotView })
  assert.equal(made.real.json.name, long)
  for (const [i, [name, reason]] of [[`${long}я`, "nameTooLong"], ["TV\u0000", "badName"], ["Living\troom", "badName"], [" \t", "nameMissing"], ["", "nameMissing"]].entries()) {
    const put = await step(make("other", `n-bad-${i}`, name), { status: 422, kind: "validation" })
    assert.equal(put.real.json.reason, reason, JSON.stringify(name))
    const edit = await step(write("api/slots/named", `n-rebad-${i}`, { body: rename(name), headers: { "If-Match": '"1"' } }), { status: 422, kind: "validation" })
    assert.equal(edit.real.json.reason, reason, JSON.stringify(name))
  }
  const renamed = await step(write("api/slots/named", "n-trim", { body: rename(" Far East "), headers: { "If-Match": '"1"' } }), { status: 200, schema: SlotView })
  assert.equal(renamed.real.json.name, "Far East")
})

contract("a slot's ID and name are checked in Go's order, and UniFi's VPN Clients run out at its limit", async (step) => {
  const create = { "If-None-Match": "*" }
  const reason = async (request) => (await step(request)).real.json.reason
  for (const [i, id] of ["bad.id", "a%20b", "x".repeat(33)].entries()) {
    const path = `api/slots/${id}`
    assert.equal(await reason(write(path, `i-name-${i}`, { body: { ...POOL, name: "" }, headers: create })), "nameMissing", "what was sent comes first")
    assert.equal(await reason(write(path, `i-new-${i}`, { body: POOL, headers: create })), "badId")
    assert.equal(await reason(write(path, `i-edit-${i}`, { body: rename("Other"), headers: { "If-Match": '"1"' } })), "badId")
    assert.equal(await reason({ method: "DELETE", path, key: `i-del-${i}` }), "badId")
    assert.equal(await reason({ method: "POST", path: `${path}/client/enable`, key: `i-on-${i}` }), "badId")
  }
  assert.equal(await reason({ method: "POST", path: "api/slots/gateway/client/enable", key: "i-gateway" }), "reservedId")
  const asia = "api/slots/asia"
  assert.equal(await reason(write(asia, "n-taken", { body: { ...POOL, name: " eu ", exit: { kind: "group", group: "none" } }, headers: create })), "nameTaken", "ahead of an Exit that is gone")
  await step(write(asia, "n-new", { body: POOL, headers: create }), { status: 200, schema: SlotView })
  assert.equal(await reason(write(asia, "n-rename", { body: rename("Eu "), headers: { "If-Match": '"1"' } })), "nameTaken")
  const cased = await step(write(asia, "n-case", { body: rename("ASIA"), headers: { "If-Match": '"1"' } }), { status: 200, schema: SlotView })
  assert.equal(cased.real.json.name, "ASIA", "its own name in other letters")
  for (let i = 3; i <= 8; i++) await step(write(`api/slots/c${i}`, `c-${i}`, { body: { ...POOL, name: `Client ${i}` }, headers: create }), { status: 200 })
  assert.equal(await reason(write("api/slots/c9", "c-9", { body: { ...POOL, name: "Client 9" }, headers: create })), "clientsFull")
  await step(write("api/slots/desk", "c-proxy", { body: { name: "Desk", exit: { kind: "direct" }, ingress: { kind: "proxy", interfaces: ["br0"], port: 1080, allow: [], username: "", udp: false } }, headers: create }), { status: 200, schema: SlotView })
  await step({ method: "DELETE", path: "api/slots/c8", key: "c-del" }, { status: 200 })
})

contract("a slot's edit is one arm of SlotEdit, read as Go reads it", async (step) => {
  const path = "api/slots/eu"
  const direct = { kind: "direct" }
  const odd = [
    [{ kind: "rename" }, 400], [{ kind: "rename", name: null }, 400], [{ kind: "rename", name: 5 }, 400], [{ kind: "rename", name: "x", exit: direct }, 400], [{ kind: "Rename", name: "x" }, 400],
    [{ kind: null }, 400], [{ kind: 5 }, 400], [{ name: "EU", exit: direct }, 400], [{ kind: "keep", at: "2026-11-04T16:00:00Z" }, 400], [{ kind: "revertNow", exit: direct }, 400],
    [{ kind: "setExit", exit: direct }, 400], [{ kind: "setExit", exit: direct, duration: null }, 400], [{ kind: "setExit", exit: null, duration: "always" }, 400],
    [{ kind: "setExit", exit: direct, duration: "Always" }, 400], [{ kind: "setExit", exit: direct, duration: 3600 }, 400], [{ kind: "setExit", exit: direct, duration: { seconds: 0 } }, 400],
    [{ kind: "setExit", exit: direct, duration: { seconds: -3600 } }, 400], [{ kind: "setExit", exit: direct, duration: { seconds: "3600" } }, 400], [{ kind: "setExit", exit: direct, duration: {} }, 400],
    [{ kind: "setExit", exit: direct, duration: { seconds: 3600, at: "2026-11-04T16:00:00Z" } }, 400], [{ kind: "setExit", exit: { kind: "direct", other: 1 }, duration: "always" }, 400],
    [{ kind: "setExit", exit: direct, duration: "always", revert: null }, 400],
    [{ kind: "setIngress" }, 400], [{ kind: "setIngress", ingress: null }, 400], [{ kind: "setIngress", ingress: VPN_CLIENT, name: "x" }, 400],
    [{ kind: "setIngress", ingress: { kind: "vpnClient", other: 1 } }, 400], [{ kind: "setIngress", ingress: { kind: "proxy", port: "1080" } }, 400],
    [{ kind: "setIngress", ingress: { kind: "tunnel" } }, 400], [{ kind: "setIngress", ingress: { kind: "vpnClient", port: 1080 } }, 400], [{ kind: "setIngress", ingress: { kind: "vpnClient" } }, 400],
    [{ kind: "setIngress", ingress: { kind: "gateway", scope: { protect: true, drive: false, access: false, talk: false, connect: false } } }, 400],
    [{ kind: "setExit", exit: direct, duration: { seconds: 1800 } }, 422], [{ kind: "setExit", exit: { kind: "group", server: "l-ams" }, duration: "always" }, 422], [{ kind: "rename", name: " " }, 422],
  ]
  for (const [i, [body, status]] of odd.entries()) {
    const refused = await step(write(path, `e-odd-${i}`, { body, headers: { "If-Match": '"3"' } }), { status, kind: "validation" })
    assert.equal(refused.real.json.reason, status === 422 && "name" in body ? "nameMissing" : "malformed", JSON.stringify(body))
  }
  await step(write(path, "e-stale", { body: { kind: "keep" }, headers: { "If-Match": '"2"' } }), { status: 412, kind: "staleRevision" })
  await step(write("api/slots/nobody", "e-gone", { body: { kind: "keep" }, headers: { "If-Match": '"1"' } }), { status: 404, kind: "validation" })
  await step(write(path, "e-made", { body: setExit(direct, 3600), headers: { "If-None-Match": "*" } }), { status: 400, kind: "validation" })
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, { json }] of Object.entries(state)) assert.deepEqual(json.slots.map((x) => [x.id, x.version, x.revert]), [["eu", 3, null]], `${who}: nothing refused was stored`)
})

/** Each daemon's slot as an edit answered it: what both must agree on, and when its switch returns, which each daemon's own clock sets. */
const edited = (answers, label) => {
  const of = ({ json }) => ({ name: json.name, version: json.version, exit: json.exit, back: json.revert?.exit ?? null })
  assert.deepEqual(of(answers.real), of(answers.fake), `${label}: the daemons differ`)
  return { ...of(answers.real), at: { fake: answers.fake.json.revert?.at ?? null, real: answers.real.json.revert?.at ?? null } }
}
/** That a timed switch returns `seconds` from now, as each daemon's clock read it, within a minute. */
const returnsIn = (at, seconds, label) => {
  for (const [who, iso] of Object.entries(at)) assert.ok(iso !== null && Math.abs(Date.parse(iso) - (Date.now() + seconds * 1000)) < 60_000, `${label}: ${who}'s switch returns at ${iso}, not in ${seconds}s`)
}

contract("timed switches: one returns to the Exit the slot is on for good, a second keeps that return, and a rename, Keep and Revert now do what they say", async (step) => {
  const path = "api/slots/eu"
  const edit = async (key, body, version, label) => edited(await step(write(path, key, { body, headers: { "If-Match": `"${version}"` } }), { status: 200, schema: SlotView }), label)
  const [home, direct, block] = [{ kind: "group", group: AURORA }, { kind: "direct" }, { kind: "block" }]
  const us = await edit("t-us", setExit(direct, 14_400), 3, "for 4 hours")
  assert.deepEqual([us.exit, us.back, us.version], [direct, home, 4], "on Direct, back to the group")
  returnsIn(us.at, 14_400, "for 4 hours")
  const uk = await edit("t-uk", setExit(block, 3600), 4, "a second on top")
  assert.deepEqual([uk.exit, uk.back, uk.version], [block, home, 5], "still back to the group it was on for good")
  returnsIn(uk.at, 3600, "a second on top")
  const renamed = await edit("t-rename", rename("Europe"), 5, "a rename")
  assert.deepEqual([renamed.name, renamed.exit, renamed.back, renamed.at, renamed.version], ["Europe", block, home, uk.at, 6], "a rename keeps the switch and its time")
  const again = await edit("t-again", setExit(block, 14_400), 6, "the hold started again")
  assert.deepEqual([again.exit, again.back, again.version], [block, home, 7], "the same return")
  returnsIn(again.at, 14_400, "the hold started again")
  const kept = await edit("t-keep", { kind: "keep" }, 7, "Keep")
  assert.deepEqual([kept.exit, kept.back, kept.version], [block, null, 8], "on Block for good")
  for (const [key, body] of [["t-keep-none", { kind: "keep" }], ["t-revert-none", { kind: "revertNow" }], ["t-timed-same", setExit(block, 3600)], ["t-same", setExit(block)]]) {
    const idle = await edit(key, body, 8, key)
    assert.deepEqual([idle.exit, idle.back, idle.version], [block, null, 8], `${key}: nothing to change keeps the version`)
  }
  const out = await edit("t-out", setExit(direct, 3600), 8, "out for an hour")
  assert.deepEqual([out.back, out.version], [block, 9])
  const base = await edit("t-base", setExit(block, 86_400), 9, "the Exit it returns to, picked")
  assert.deepEqual([base.exit, base.back, base.version], [block, null, 10], "back at once, whatever the hold")
  await edit("t-out-2", setExit(direct, 86_400), 10, "out for a day")
  const now = await edit("t-now", { kind: "revertNow" }, 11, "Revert now")
  assert.deepEqual([now.exit, now.back, now.version], [block, null, 12], "back on Block for good")
  await edit("t-out-3", setExit(direct, 3600), 12, "out again")
  const always = await edit("t-always", setExit(home), 13, "a switch for good on top")
  assert.deepEqual([always.exit, always.back, always.version], [home, null, 14], "ends the timed switch")
  const replay = await step(write(path, "t-us", { body: setExit(direct, 14_400), headers: { "If-Match": '"3"' } }), { status: 200, schema: SlotView })
  assert.deepEqual(edited(replay, "a replay").at, us.at, "a replay under its key is the first answer, its time included")
})

contract("the Exit a timed switch returns to is in use: its delete is refused, the refusal lists it, and Keep frees it", async (step) => {
  const refusedFor = async (request) => {
    const refused = await step(request, { status: 409, kind: "referenced" })
    assert.equal(refused.real.json.reason, "inUse")
    assert.deepEqual(refused.real.json.usedBy, refused.fake.json.usedBy, "the daemons list the same routes")
    return refused.real.json.usedBy
  }
  const state = async () => (await step({ path: "api/state" }, { status: 200, schema: View })).real.json
  await step(write("api/groups/mine", "v-mine", { body: { name: "Mine", members: PICKED, ticked: ["l-ams"] }, headers: { "If-None-Match": "*" } }), { status: 200, schema: GroupView })
  await step(write("api/slots/eu", "v-on", { body: setExit({ kind: "group", group: "mine" }), headers: { "If-Match": '"3"' } }), { status: 200, schema: SlotView })
  await step(write("api/slots/eu", "v-away", { body: setExit({ kind: "direct" }, 14_400), headers: { "If-Match": '"4"' } }), { status: 200, schema: SlotView })
  const reverting = { kind: "slotRevert", slot: "eu" }
  assert.deepEqual((await state()).groups.find((g) => g.id === "mine").usedBy, [reverting])
  assert.deepEqual(await refusedFor({ method: "DELETE", path: "api/groups/mine", key: "v-del-mine" }), [reverting])
  assert.deepEqual(await refusedFor({ method: "DELETE", path: "api/sources/aurora", key: "v-del-source" }), [reverting], "the source's delete would take the group with it")
  await step(write("api/slots/eu", "v-keep", { body: { kind: "keep" }, headers: { "If-Match": '"5"' } }), { status: 200, schema: SlotView })
  assert.deepEqual((await state()).groups.find((g) => g.id === "mine").usedBy, [])
  await step({ method: "DELETE", path: "api/groups/mine", key: "v-del-mine-create", headers: create }, { status: 428, kind: "validation" })
  await step({ method: "DELETE", path: "api/groups/mine", key: "v-del-mine-stale", headers: { "If-Match": '"99"' } }, { status: 412, kind: "staleRevision" })
  await step({ method: "DELETE", path: "api/groups/mine", key: "v-del-mine-2" }, { status: 200 })

  const list = madeIds(await step(makeList("v-list"), { status: 200 }))
  await step((who) => putRoute("home", "v-home", homeOf([on([ref(list[who])], { kind: "block" })]), create), { status: 200, schema: RouteView })
  await step(write("api/slots/eu", "v-route", { body: setExit({ kind: "route", route: "home" }), headers: { "If-Match": '"6"' } }), { status: 200, schema: SlotView })
  await step(write("api/slots/eu", "v-block", { body: setExit({ kind: "block" }, 3600), headers: { "If-Match": '"7"' } }), { status: 200, schema: SlotView })
  const view = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, { json }] of Object.entries(view)) assert.deepEqual(json.routes.find((r) => r.id === "home").usedBy, [reverting], `${who}: a route's usedBy is typed`)
  assert.deepEqual(await refusedFor({ method: "DELETE", path: "api/routes/home", key: "v-del-home" }), [reverting])
  await step(write("api/slots/eu", "v-back", { body: { kind: "revertNow" }, headers: { "If-Match": '"8"' } }), { status: 200, schema: SlotView })
  assert.deepEqual(await refusedFor({ method: "DELETE", path: "api/routes/home", key: "v-del-home-2" }), [{ kind: "slot", slot: "eu" }], "back on it now")
  await step(write("api/slots/eu", "v-direct", { body: setExit({ kind: "direct" }), headers: { "If-Match": '"9"' } }), { status: 200, schema: SlotView })
  await step({ method: "DELETE", path: "api/routes/home", key: "v-del-home-3" }, { status: 200 })
})

contract("a slot on a source's server whose timed switch returns to a group the source's delete removes refuses it twice over", async (step) => {
  await step(write("api/slots/eu", "w-server", { body: setExit({ kind: "server", server: "l-ams" }, 3600), headers: { "If-Match": '"3"' } }), { status: 200, schema: SlotView })
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  const both = [{ kind: "slot", slot: "eu" }, { kind: "slotRevert", slot: "eu" }]
  for (const [who, { json }] of Object.entries(state)) {
    assert.deepEqual(json.sources.find((x) => x.id === "aurora").usedBy, both, `${who}: on its server now, and back to the group it removes`)
    assert.deepEqual(json.groups.find((g) => g.id === AURORA).usedBy, [{ kind: "slotRevert", slot: "eu" }], who)
  }
  const refused = await step({ method: "DELETE", path: "api/sources/aurora", key: "w-del" }, { status: 409, kind: "referenced" })
  assert.deepEqual([refused.real.json.usedBy, refused.fake.json.usedBy], [both, both])
  await step(write("api/slots/eu", "w-direct", { body: setExit({ kind: "direct" }), headers: { "If-Match": '"4"' } }), { status: 200, schema: SlotView })
  await step({ method: "DELETE", path: "api/sources/aurora", key: "w-del-create", headers: create }, { status: 428, kind: "validation" })
  await step({ method: "DELETE", path: "api/sources/aurora", key: "w-del-stale", headers: { "If-Match": '"99"' } }, { status: 412, kind: "staleRevision" })
  await step({ method: "DELETE", path: "api/sources/aurora", key: "w-del-2" }, { status: 200 })
})

/** A slot waiting for its first server: neither failed nor serving, naming no server, with no server applied and the
 * runtime still on `applied`. */
const assertChecking = (slot, applied, label) => assert.deepEqual(
  { status: slot.status, downReason: slot.downReason, server: slot.server, appliedServer: slot.appliedServer, applied: slot.runtime.applied },
  { status: "checking", downReason: null, server: null, appliedServer: null, applied }, label)

contract("a slot's Exit must be usable when it is chosen", async (step) => {
  const create = (key, exit, rest = {}) => write("api/slots/new", key, { body: { ...POOL, exit, ...rest }, headers: { "If-None-Match": "*" } })
  await step(create("x-group", { kind: "group", group: "nobody" }), { status: 422, kind: "validation" })
  await step(create("x-server", { kind: "server", server: "nobody" }), { status: 422, kind: "validation" })
  await step(create("x-source", { kind: "source", source: "nobody" }), { status: 422, kind: "validation" })
  await step(create("x-arm", { kind: "group", server: "l-ams" }), { status: 422, kind: "validation" })
  await step(create("x-extra", { kind: "direct", group: AURORA }), { status: 422, kind: "validation" })
  await step(create("x-null", null), { status: 422, kind: "validation" })
  await step(create("x-old", POOL.exit, { paused: true }), { status: 400, kind: "validation" })
  await step(write("api/groups/empty", "x-empty-group", { body: { name: "Empty", members: { ...RULE, sources: among(), countries: among("SE") }, ticked: [] }, headers: { "If-None-Match": "*" } }), { status: 200, schema: GroupView })
  await step(create("x-empty", { kind: "group", group: "empty" }), { status: 422, kind: "validation" })
  const made = await step(create("x-ok", { kind: "source", source: "aurora" }), { status: 200, schema: SlotView })
  assert.deepEqual(made.real.json.exit, { kind: "source", source: "aurora" })
  for (const answer of [made.fake, made.real]) assertChecking(answer.json, { kind: "down", reason: "unselected" }, "a slot made on a source, before the election")
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const answer of [state.fake, state.real]) {
    const aurora = answer.json.sources.find((x) => x.id === "aurora")
    assert.deepEqual([aurora.usedBy, aurora.removes], [[{ kind: "slot", slot: "eu" }, { kind: "slot", slot: "new" }], [AURORA]], "every route the delete is refused for, by the source or a group it removes, and that group")
  }
  await step({ method: "DELETE", path: "api/sources/aurora", key: "x-del" }, { status: 409, kind: "referenced" })
})

/** Waits for each daemon to report `kind` applied on a slot. The real daemon applies a new slot's Exit only once UniFi has
 * made its VPN Client and the runtime has run the plan, on actors of their own, and the fake does both at once. */
async function applied(id, kind) {
  for (const [who, daemon] of Object.entries(daemons)) {
    const deadline = Date.now() + 5000
    let slot
    while (Date.now() < deadline) {
      slot = (await send(daemon, { path: "api/state" })).json.slots.find((s) => s.id === id)
      if (slot?.runtime.applied.kind === kind) break
      await new Promise((done) => setTimeout(done, 10))
    }
    assert.equal(slot?.runtime.applied.kind, kind, `${who}: ${id} never had ${kind} applied: ${JSON.stringify(slot?.runtime)}`)
  }
}

contract("Direct and Block are Exits, and an ordinary replace", async (step) => {
  const path = "api/slots/wan"
  const made = await step(write(path, "d-new", { body: { ...POOL, exit: { kind: "direct" } }, headers: { "If-None-Match": "*" } }), { status: 200, schema: SlotView })
  assert.equal(made.real.json.status, "direct")
  assert.equal(made.real.json.downReason, null)
  const blocked = await step(write(path, "d-block", { body: setExit({ kind: "block" }), headers: { "If-Match": '"1"' } }), { status: 200, schema: SlotView })
  assert.equal(blocked.real.json.status, "block")
  await applied("wan", "block")
  const back = await step(write(path, "d-back", { body: setExit(POOL.exit), headers: { "If-Match": '"2"' } }), { status: 200, schema: SlotView })
  assert.deepEqual(back.real.json.exit, POOL.exit)
  for (const answer of [back.fake, back.real]) assertChecking(answer.json, { kind: "block" }, "a slot back from Block, before the election")
  await step(write(path, "d-odd", { body: { ...setExit(POOL.exit), direct: true }, headers: { "If-Match": '"3"' } }), { status: 400, kind: "validation" })
})

const create = { "If-None-Match": "*" }
const manual = (name, text) => ({ kind: "manual", name, ...(text === undefined ? {} : { text }) })
const LIST = manual("Streaming", "video.example\n1.1.1.1/32\n")
const makeList = (key, body = LIST) => write("api/lists", key, { body, headers: create })
/** What each daemon made of one request: the id it named, which the next requests send to that daemon. */
const madeIds = (answer, of = (json) => json.id) => ({ fake: of(answer.fake.json), real: of(answer.real.json) })
/** A list's slices as the view counts them, when aside. */
const counted = (json) => json.slices.map((s) => [s.slice, s.domains, s.ips, s.skipped, s.failure])
const putRoute = (id, key, body, headers) => write(`api/routes/${id}`, key, { body, headers })
const ref = (source, slice = "") => ({ source, slice })
const on = (refs, exit = { kind: "all" }, rest = {}) => ({ inline: [], refs, exit, ...rest })
const homeOf = (rules, def = { kind: "direct" }) => ({ name: "Home", default: def, rules })
/** A refusal's place in a route: its rule, and its entry or its ref. */
const placeOf = ({ ruleIndex, entryIndex, entry, fault, ref: at }) => ({ ruleIndex, entryIndex, entry, fault, ref: at })
/** A place as placeOf reads it, with only `at` set. */
const only = (at) => ({ ruleIndex: undefined, entryIndex: undefined, entry: undefined, fault: undefined, ref: undefined, ...at })

contract("a pasted list: made at an id the daemon picks, replaced, its text read, and deleted", async (step) => {
  await step(write("api/lists", "l-none", { body: LIST }), { status: 428, kind: "validation" })
  await step(write("api/lists", "l-match", { body: LIST, headers: { "If-Match": '"1"' } }), { status: 428, kind: "validation" })
  await step(write("api/lists/stream", "l-gone", { body: LIST, headers: { "If-Match": '"1"' } }), { status: 404, kind: "validation" })
  await step(write("api/lists/stream", "l-create-at", { body: LIST, headers: create }), { status: 428, kind: "validation" })
  const made = await step(makeList("l-new"), { status: 200, schema: MatchSourceView })
  for (const { json } of [made.fake, made.real]) {
    assert.deepEqual([json.kind, json.revision, json.name, counted(json), json.usedBy], ["manual", 1, "Streaming", [["", 1, 1, skips(), null]], []])
    assert.match(json.id, /^[a-zA-Z0-9_-]{1,32}$/, "the daemon makes an id")
  }
  const id = madeIds(made)
  const at = (who, rest = "") => `api/lists/${id[who]}${rest}`
  const replay = await step(makeList("l-new"), { status: 200, schema: MatchSourceView })
  assert.deepEqual(replay.real.json, made.real.json, "a replay is the first answer, and makes nothing")
  assert.equal((await step(makeList("l-taken", { ...LIST, name: " STREAMING " }), { status: 422, kind: "validation" })).real.json.reason, "nameTaken")
  assert.equal((await step(makeList("l-textless", manual("Other")), { status: 422, kind: "validation" })).real.json.reason, "textMissing")
  assert.equal((await step(makeList("l-nameless", manual(" ", "a.example")), { status: 422, kind: "validation" })).real.json.reason, "nameMissing")
  assert.equal((await step(makeList("l-longname", manual("a".repeat(49), "a.example")), { status: 422, kind: "validation" })).real.json.reason, "nameTooLong")
  assert.equal((await step(makeList("l-badname", manual("Home\tTV", "a.example")), { status: 422, kind: "validation" })).real.json.reason, "badName")
  assert.equal((await step(makeList("l-kind", { kind: "other", name: "X" }), { status: 422, kind: "validation" })).real.json.reason, "malformed")
  assert.equal((await step(makeList("l-mixed", { ...LIST, url: "https://lists.example/a" }), { status: 422, kind: "validation" })).real.json.reason, "malformed")
  const text = await step((who) => ({ path: at(who, "/text") }), { status: 200, schema: ListText })
  assert.deepEqual(text.real.json, { revision: 1, text: LIST.text })
  const renamed = await step((who) => write(at(who), "l-rename", { body: manual("Video"), headers: { "If-Match": '"1"' } }), { status: 200, schema: MatchSourceView })
  assert.deepEqual([renamed.real.json.name, renamed.real.json.revision, counted(renamed.real.json)], ["Video", 2, [["", 1, 1, skips(), null]]], "a text left out keeps what is stored")
  await step((who) => write(at(who), "l-stale", { body: LIST, headers: { "If-Match": '"1"' } }), { status: 412, kind: "staleRevision" })
  const fixed = await step((who) => write(at(who), "l-feed", { body: { kind: "feed", name: "Video", url: "https://lists.example/x" }, headers: { "If-Match": '"2"' } }), { status: 422, kind: "validation" })
  assert.equal(fixed.real.json.reason, "originFixed")
  for (const part of ["/url", "/catalog"]) await step((who) => ({ path: at(who, part) }), { status: 404, kind: "validation" })
  await step((who) => ({ method: "POST", path: at(who, "/refresh"), key: "l-refresh" }), { status: 404, kind: "validation" })
  await step((who) => ({ method: "DELETE", path: at(who), key: "l-del-create", headers: create }), { status: 428, kind: "validation" })
  await step((who) => ({ method: "DELETE", path: at(who), key: "l-del-stale", headers: { "If-Match": '"1"' } }), { status: 412, kind: "staleRevision" })
  await step((who) => ({ method: "DELETE", path: at(who), key: "l-del" }), { status: 200 })
  await step((who) => ({ method: "DELETE", path: at(who), key: "l-del-2" }), { status: 404, kind: "validation" })
  await step((who) => ({ path: at(who, "/text") }), { status: 404, kind: "validation" })
})

contract("a pasted line that is no entry is refused by its line, an IPv6 one skipped and counted, and text with none or too many is refused", async (step) => {
  const refused = [
    ["example.com\n10.0.0.1\n", "badRuleEntry", "Private IP range on line 2", 2, "private"], ["# c\n\nnot a host\n", "badRuleEntry", "Invalid entry on line 3", 3, "invalid"], ["::1\n", "noUsableEntries"],
    ["198.18.0.1\n", "badRuleEntry", "Private IP range on line 1", 1, "private"], ["198.16.0.0/14\n", "badRuleEntry", "Private IP range on line 1", 1, "private"],
    ["localhost\n", "badRuleEntry", "Invalid entry on line 1", 1, "invalid"], ["http://video.example\n", "badRuleEntry", "Invalid entry on line 1", 1, "invalid"], ["1.1.1.1/33\n", "badRuleEntry", "Invalid entry on line 1", 1, "invalid"],
    ["", "noUsableEntries"], ["# nothing\n// more\n", "noUsableEntries"], ["SRS\x02\x00binary", "unsupportedFormat"], ["#" + "x".repeat(512 * 1024), "tooLarge"],
  ]
  for (const [i, [text, reason, detail, line, fault]] of refused.entries()) {
    const { json } = (await step(makeList(`b-${i}`, manual("Bad", text)), { status: 422, kind: "validation" })).real
    assert.deepEqual([json.reason, json.detail, json.line, json.fault], [reason, detail, line, fault], text.slice(0, 40))
  }
  const taken = await step(makeList("b-good", manual("Good", ".a.example\n*.b.example # note\nfull:c.example\ndomain:ru\nA.example\n8.8.8.8\nПример.рф\nxn--e1afmkfd.xn--p1ai\n")), { status: 200, schema: MatchSourceView })
  for (const { json } of [taken.fake, taken.real]) assert.deepEqual(counted(json), [["", 5, 1, skips(), null]], "a name repeated in another form is one")
  const v6 = await step(makeList("b-v6", manual("Dual", "a.example\n2001:db8::/32\n::1\n8.8.8.8\n")), { status: 200, schema: MatchSourceView })
  for (const { json } of [v6.fake, v6.real]) assert.deepEqual(counted(json), [["", 1, 1, skips({ ipv6: 2 }), null]], "IPv6 lines are skipped and counted")
})

const FEED = { kind: "feed", name: "Community", url: "https://lists.example/s3cr3t", refreshEverySeconds: 21_600, paused: true }

contract("a single feed: refused before it is read, made once, its URL its own read, and deleted with its slice", async (step) => {
  const reason = async (request, status = 422) => (await step(request, { status })).real.json?.reason
  await step(write("api/lists", "s-none", { body: FEED }), { status: 428, kind: "validation" })
  await step(write("api/lists", "s-both", { body: FEED, headers: { ...create, "If-Match": '"1"' } }), { status: 428, kind: "validation" })
  await step(makeList("s-extra", { ...FEED, extra: 1 }), { status: 400, kind: "validation" })
  assert.equal(await reason(makeList("s-unnamed", { ...FEED, name: " " })), "nameMissing")
  assert.equal(await reason(makeList("s-url", { ...FEED, url: "" })), "urlMissing")
  assert.equal(await reason(makeList("s-urlless", { kind: "feed", name: "Community" })), "urlMissing")
  assert.equal(await reason(makeList("s-http", { ...FEED, url: "http://lists.example/a" })), "notHttps")
  assert.equal(await reason(makeList("s-user", { ...FEED, url: "https://me@lists.example/a" })), "notHttps")
  assert.equal(await reason(makeList("s-deeplink", { ...FEED, url: "happ://routing/onadd/eyJOYW1lIjoiUiJ9" })), "deeplinkNotSupported")
  assert.equal(await reason(makeList("s-fast", { ...FEED, refreshEverySeconds: 60 })), "badRefresh")
  assert.equal(await reason(makeList("s-text", { ...FEED, text: "a.example" })), "malformed")
  const made = await step(makeList("s-feed", FEED), { status: 200, schema: MatchSourceView })
  for (const answer of [made.fake, made.real]) {
    assert.ok(!answer.text.includes("s3cr3t"), "no answer carries the URL's path")
    const { json } = answer
    assert.deepEqual([json.kind, json.name, json.address, json.hasHidden, json.holds, json.refreshEverySeconds, json.paused, json.revision, json.usedBy, json.fetch.outcome, counted(json)],
      ["feed", "Community", "lists.example", true, { kind: "single" }, 21_600, true, 1, [], "ok", [["", 1, 1, skips(), null]]], "its receipt shows the host alone")
  }
  const id = madeIds(made)
  const at = (who, rest = "") => `api/lists/${id[who]}${rest}`
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, { json }] of Object.entries(state)) {
    const shown = json.lists.find((l) => l.id === id[who])
    assert.deepEqual([shown.address, shown.hasHidden], ["lists.example/s3cr3t", false], `${who}: the view shows the path`)
  }
  const url = await step((who) => ({ path: at(who, "/url") }), { status: 200, schema: ListUrl })
  assert.deepEqual(url.real.json, { revision: 1, url: FEED.url })
  const dup = await step(makeList("s-dup", { ...FEED, name: "Other", url: "https://LISTS.example:443/s3cr3t#part" }), { status: 409, kind: "conflict" })
  for (const who of ["fake", "real"]) assert.deepEqual([dup[who].json.reason, dup[who].json.existingSourceId, dup[who].json.existingName], ["duplicateUrl", id[who], "Community"], `${who}: one URL however it is written`)
  assert.equal(await reason(makeList("s-taken", { ...FEED, url: "https://lists.example/other", name: " community " })), "nameTaken")
  const existing = await step({ method: "POST", path: "api/lists/inspect", body: { url: "https://lists.example/s3cr3t" } }, { status: 200, schema: ListInspection })
  for (const who of ["fake", "real"]) assert.deepEqual(existing[who].json, { kind: "existing", existingSourceId: id[who], name: "Community", holds: { kind: "single" } }, `${who}: named without a read`)
  const kept = await step((who) => write(at(who), "s-keep", { body: { kind: "feed", name: "Community", refreshEverySeconds: 3600, paused: false }, headers: { "If-Match": '"1"' } }), { status: 200, schema: MatchSourceView })
  assert.deepEqual([kept.real.json.revision, kept.real.json.refreshEverySeconds, kept.real.json.paused, kept.real.json.address], [2, 3600, false, "lists.example"])
  await step((who) => write(at(who), "s-stale", { body: FEED, headers: { "If-Match": '"1"' } }), { status: 412, kind: "staleRevision" })
  await step((who) => write(at(who), "s-put-fast", { body: { ...FEED, refreshEverySeconds: 60 }, headers: { "If-Match": '"2"' } }), { status: 422, kind: "validation" })
  await step(write("api/lists/gone", "s-put-gone", { body: FEED, headers: { "If-Match": '"1"' } }), { status: 404, kind: "validation" })
  const paused = await step((who) => write(at(who), "s-pause", { body: { kind: "feed", name: "Feed", paused: true }, headers: { "If-Match": '"2"' } }), { status: 200, schema: MatchSourceView })
  assert.deepEqual([paused.real.json.name, paused.real.json.refreshEverySeconds, paused.real.json.paused], ["Feed", 3600, true], "a schedule left out keeps its own")
  const moved = await step((who) => write(at(who), "s-move", { body: { kind: "feed", name: "Feed", url: "https://lists.example/other" }, headers: { "If-Match": '"3"' } }), { status: 200, schema: MatchSourceView })
  assert.equal(moved.real.json.revision, 4)
  assert.deepEqual((await step((who) => ({ path: at(who, "/url") }), { status: 200 })).real.json, { revision: 4, url: "https://lists.example/other" })
  await step((who) => ({ method: "POST", path: at(who, "/refresh"), key: "s-refresh" }), { status: 202 })
  await step((who) => ({ method: "POST", path: at(who, "/refresh"), key: "s-refresh-body", body: {} }), { status: 400, kind: "validation" })
  await step({ method: "POST", path: "api/lists/gone/refresh", key: "s-refresh-gone" }, { status: 404, kind: "validation" })
  for (const part of ["/text", "/catalog"]) await step((who) => ({ path: at(who, part) }), { status: 404, kind: "validation" })
  await step({ path: "api/lists/gone/url" }, { status: 404, kind: "validation" })
  const gone = await step((who) => ({ method: "DELETE", path: at(who), key: "s-del" }), { status: 200 })
  for (const [who, answer] of Object.entries(gone)) assert.deepEqual(answer.after.lists, [], who)
  await step((who) => ({ path: at(who, "/url") }), { status: 404, kind: "validation" })
})

contract("a feed whose read fails is refused by the read's code, made or inspected", async (step) => {
  const failures = [
    ["http_404", "fetchFailed", "HTTP 404"], ["timeout", "fetchFailed", "Request timed out"], ["network", "fetchFailed", "Could not connect"], ["unexpected_304", "fetchFailed", "Fetch failed"],
    ["unknown_format", "unsupportedFormat"], ["malformed", "unsupportedFormat"], ["no_usable_entries", "noUsableEntries"], ["too_large", "tooLarge"], ["too_many_entries", "tooManyEntries"],
  ]
  for (const [i, [code, reason, detail]] of failures.entries()) {
    for (const d of Object.values(daemons)) d.set({ listFetchAnswer: code })
    for (const request of [makeList(`f-${i}`, FEED), { method: "POST", path: "api/lists/inspect", body: { url: FEED.url } }]) {
      const { json } = (await step(request, { status: 422, kind: "validation" })).real
      assert.deepEqual([json.reason, json.detail, json.failure], [reason, detail, code], `${request.path}: ${code}`)
    }
  }
})

contract("a feed on a VPN subscription's host shows its host alone, whichever came first", async (step) => {
  await step(makeList("h-new", { ...FEED, url: "https://aurora.example/rules/ads.txt" }), { status: 200, schema: MatchSourceView })
  const before = await step({ path: "api/state" }, { status: 200, schema: View })
  assert.equal(before.real.json.lists[0].address, "aurora.example/rules/ads.txt", "no subscription's host is known yet")
  const saved = await step(write("api/sources/aurora", "h-sub", { body: { ...INPUT, origin: { ...ORIGIN, url: "https://aurora.example/source" } }, headers: { "If-Match": '"1"' } }), { status: 200, schema: SourceView })
  for (const { json } of [saved.fake, saved.real]) assert.equal(json.origin.host, "aurora.example", "a subscription's host, which carries no token")
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, { json }] of Object.entries(state)) assert.deepEqual([json.lists[0].address, json.lists[0].hasHidden], ["aurora.example", true], who)
})

/** The bundle and the routing profile the Go harness reads: a URL that ends in .dat holds two tags, each of one domain and one range, and
 * one that names a profile holds Lab's two cells. */
const LAB_ENTRIES = { domains: ["domain:example.com"], ips: ["192.0.2.0/24"] }
const LAB_DAT = { format: "geosite", tags: ["lab", "video"].map((name) => ({ name, domains: 1, ips: 1, skipped: skips(), entries: LAB_ENTRIES })) }
const LAB = {
  name: "Lab", defaultExit: "direct", order: ["block", "proxy", "direct"], routeOrder: "block-proxy-direct", domainStrategy: "", fingerprint: "", ignored: [],
  buckets: [profileBucket("ProxySites", { domains: 1, entries: { domains: LAB_ENTRIES.domains, ips: [] } }), profileBucket("DirectIp", { ips: 1, entries: { domains: [], ips: LAB_ENTRIES.ips } })],
}

contract("a bundle is a feed of its catalog: a route's save loads each tag it newly names, and a tag no rule names goes", async (step) => {
  const url = "https://lists.example/lab.dat"
  daemons.fake.set({ listBundles: new Map([[url, LAB_DAT]]) })
  const made = await step(makeList("d-new", { kind: "feed", name: "geosite.dat", url, refreshEverySeconds: 86_400 }), { status: 200, schema: MatchSourceView })
  for (const { json } of [made.fake, made.real]) assert.deepEqual([json.holds, json.address, json.hasHidden, json.slices], [{ kind: "geodat", format: "geosite", tags: 2 }, "lists.example", true, []])
  const id = madeIds(made)
  const catalog = (who) => ({ path: `api/lists/${id[who]}/catalog` })
  const before = await step(catalog, { status: 200, schema: CatalogView })
  for (const { json } of [before.fake, before.real]) assert.deepEqual(json, { revision: 1, tags: LAB_DAT.tags.map(({ name }) => ({ name, domains: 1, ips: 1, skipped: skips(), loaded: false, failure: null })) })
  const badTag = await step((who) => putRoute("home", "d-bad-tag", homeOf([on([ref(id[who], "Bad Tag")])]), create), { status: 422, kind: "validation" })
  for (const who of ["fake", "real"]) assert.deepEqual([badTag[who].json.reason, placeOf(badTag[who].json)], ["badSelection", only({ ruleIndex: 0, ref: ref(id[who], "Bad Tag") })], who)
  const saved = await step((who) => putRoute("home", "d-route", homeOf([on([ref(id[who], "video")], { kind: "block" }, { id: "r1" })]), create), { status: 200, schema: RouteView })
  for (const { json } of [saved.fake, saved.real]) assert.deepEqual(json.rules.map((r) => [r.id, r.domains, r.ips]), [["r1", 1, 1]], "the save loaded its tag")
  const after = await step(catalog, { status: 200, schema: CatalogView })
  for (const { json } of [after.fake, after.real]) assert.deepEqual(json.tags.map((t) => [t.name, t.loaded]), [["lab", false], ["video", true]])
  const used = await step((who) => ({ method: "DELETE", path: `api/lists/${id[who]}`, key: "d-del-used" }), { status: 409, kind: "referenced" })
  for (const who of ["fake", "real"]) assert.deepEqual(used[who].json.usedBy, [{ kind: "route", route: "home", rule: "r1" }], who)
  await step(putRoute("home", "d-other", homeOf([on([], { kind: "block" }, { id: "r1", inline: ["a.example"] })]), { "If-Match": '"1"' }), { status: 200, schema: RouteView })
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, { json }] of Object.entries(state)) assert.deepEqual(json.lists.find((l) => l.id === id[who]).slices, [], `${who}: a tag no rule names goes with the save`)
  await step((who) => ({ method: "DELETE", path: `api/lists/${id[who]}`, key: "d-del" }), { status: 200 })
})

contract("a routing profile is a feed of its lists: a rule names one list it holds, never an action", async (step) => {
  const url = "https://lists.example/profile.json"
  daemons.fake.set({ listProfiles: new Map([[url, LAB]]) })
  const made = await step(makeList("p-new", { kind: "feed", name: "Lab", url, refreshEverySeconds: 86_400 }), { status: 200, schema: MatchSourceView })
  for (const { json } of [made.fake, made.real]) {
    assert.deepEqual(json.holds, { kind: "profile", profileName: "Lab", order: ["block", "proxy", "direct"], defaultExit: "direct" })
    assert.deepEqual(counted(json), [["direct:ips", 0, 1, skips(), null], ["proxy:domains", 1, 0, skips(), null]])
  }
  const id = madeIds(made)
  const reason = async (request) => {
    const answer = await step(request, { status: 422, kind: "validation" })
    assert.deepEqual(placeOf(answer.fake.json).ruleIndex, placeOf(answer.real.json).ruleIndex, "the daemons name the same rule")
    return [answer.real.json.reason, answer.real.json.ruleIndex]
  }
  assert.deepEqual(await reason((who) => putRoute("home", "p-action", homeOf([on([ref(id[who], "proxy")])]), create)), ["badSelection", 0])
  assert.deepEqual(await reason((who) => putRoute("home", "p-none", homeOf([on([ref(id[who], "block:domains")])]), create)), ["sliceEmpty", 0])
  assert.deepEqual(await reason((who) => putRoute("home", "p-odd", homeOf([on([ref(id[who], "proxy:everything")])]), create)), ["badSelection", 0])
  const saved = await step((who) => putRoute("home", "p-save", homeOf([on([ref(id[who], "proxy:domains")], { kind: "block" }), on([ref(id[who], "direct:ips")], { kind: "direct" })]), create), { status: 200, schema: RouteView })
  for (const { json } of [saved.fake, saved.real]) assert.deepEqual(json.rules.map((r) => [r.domains, r.ips]), [[1, 0], [0, 1]], "each list matches what it holds")
  const used = await step((who) => ({ method: "DELETE", path: `api/lists/${id[who]}`, key: "p-del" }), { status: 409, kind: "referenced" })
  assert.equal(used.real.json.usedBy.length, 2)
})

contract("an inspection reads a URL or a stored feed's, and refuses one it can't read before fetching it", async (step) => {
  const inspect = (body, extra = {}) => ({ method: "POST", path: "api/lists/inspect", body, ...extra })
  const reason = async (request, status) => {
    const answer = await step(request, { status, kind: "validation" })
    for (const { revision } of [answer.fake, answer.real]) assert.equal(revision, null, "an inspection carries no Sidegate-Revision")
    return answer.real.json.reason
  }
  assert.equal(await reason(inspect({}), 422), "malformed")
  assert.equal(await reason(inspect({ url: "https://lists.example/a", sourceId: "s" }), 422), "malformed")
  assert.equal(await reason(inspect({ url: null, sourceId: null }), 422), "malformed")
  assert.equal(await reason(inspect({ url: "" }), 422), "urlMissing")
  for (const url of ["http://lists.example/geosite.dat", "ftp://lists.example/a", "https://", "lists.example/a"]) assert.equal(await reason(inspect({ url }), 422), "notHttps", url)
  await step(inspect({ url: 5 }), { status: 400, kind: "validation" })
  await step(inspect({ url: "https://lists.example/a", extra: 1 }), { status: 400, kind: "validation" })
  assert.equal(await reason(inspect({ sourceId: "gone" }), 404), "listGone")
  const text = madeIds(await step(makeList("i-text"), { status: 200 }))
  assert.equal(await reason((who) => inspect({ sourceId: text[who] }), 404), "listGone", "pasted text has no URL to read")
  await step(inspect({ url: "https://lists.example/a" }, { csrf: null }), { status: 403, kind: "csrf" })
  const found = await step(inspect({ url: "https://lists.example/a" }), { status: 200, schema: ListInspection })
  for (const { json } of [found.fake, found.real]) assert.deepEqual(json, { kind: "inspection", format: "single", entries: { domains: 1, ips: 1, skipped: skips() } })
})

contract("routes: reusable rules of their own entries and slices of lists, shared across slots, no nesting, and what they use can't go", async (step) => {
  const reason = async (request, status = 422) => {
    const answer = await step(request, { status, kind: "validation" })
    assert.deepEqual(placeOf(answer.fake.json), placeOf(answer.real.json), "the daemons name the same place")
    return answer.real.json.reason
  }
  const place = async (request) => {
    const answer = await step(request, { status: 422, kind: "validation" })
    assert.deepEqual(placeOf(answer.fake.json), placeOf(answer.real.json), "the daemons name the same place")
    return [answer.real.json.reason, placeOf(answer.real.json)]
  }
  assert.equal(await reason(putRoute("home", "u-none", { name: "Home", default: { kind: "direct" } }, create), 400), "malformed")
  assert.equal(await reason(putRoute("home", "u-null", { name: "Home", default: { kind: "direct" }, rules: null }, create), 400), "malformed")
  assert.equal(await reason(putRoute("home", "u-empty", homeOf([]), create)), "ruleMissing")
  assert.equal(await reason(putRoute("home", "u-gone", homeOf([on([], { kind: "block" }, { inline: ["a.example"] })]), { "If-Match": '"1"' }), 404), "routeGone")
  const stream = madeIds(await step(makeList("u-list"), { status: 200 }))
  const ads = madeIds(await step(makeList("u-ads", manual("Ads", "ads.example")), { status: 200 }))
  assert.deepEqual(await place(putRoute("home", "u-list-gone", homeOf([on([ref("nothing")])]), create)), ["listGone", only({ ruleIndex: 0, ref: ref("nothing") })])
  assert.deepEqual((await place((who) => putRoute("home", "u-twice", homeOf([on([ref(stream[who])]), on([ref(stream[who])], { kind: "block" })]), create)))[0], "repeatedRef")
  assert.equal(await reason(putRoute("home", "u-many", homeOf(Array.from({ length: 33 }, (_, i) => on([], { kind: "block" }, { inline: [`a${i}.example`] }))), create)), "tooManyRules")
  assert.deepEqual(await place((who) => putRoute("home", "u-exit", homeOf([on([ref(stream[who])], { kind: "group", group: "nobody" })]), create)), ["groupGone", only({ ruleIndex: 0 })])
  assert.equal(await reason((who) => putRoute("home", "u-arm", homeOf([on([ref(stream[who])], { kind: "all", group: AURORA })]), create)), "malformed")
  assert.equal(await reason((who) => putRoute("home", "u-id", homeOf([on([ref(stream[who])], { kind: "all" }, { id: "a/b" })]), create)), "badId")
  assert.deepEqual(await place((who) => putRoute("home", "u-id-twice", homeOf([on([ref(stream[who])], { kind: "all" }, { id: "r1" }), on([ref(ads[who])], { kind: "block" }, { id: "r1" })]), create)), ["malformed", only({ ruleIndex: 1 })])
  assert.equal(await reason((who) => putRoute("home", "u-nest-def", homeOf([on([ref(stream[who])], { kind: "block" })], { kind: "route", route: "other" }), create)), "malformed")
  assert.deepEqual(await place((who) => putRoute("home", "u-nest-rule", homeOf([on([ref(stream[who])], { kind: "route", route: "other" })]), create)), ["malformed", only({ ruleIndex: 0 })])
  assert.deepEqual(await place(putRoute("home", "u-rule-empty", homeOf([on([], { kind: "block" }, { inline: ["a.example"] }), on([])]), create)), ["ruleEmpty", only({ ruleIndex: 1 })])
  assert.deepEqual(await place(putRoute("home", "u-lists", homeOf([{ inline: null, refs: [], exit: { kind: "block" } }]), create)), ["malformed", only({ ruleIndex: 0 })])
  for (const [entry, fault] of [["not an entry", "invalid"], ["10.0.0.1", "private"], ["198.18.0.1", "private"], ["198.18.0.0/15", "private"], ["198.16.0.0/14", "private"], ["192.0.0.0/8", "private"], ["01.2.3.4", "invalid"], ["a_b.test", "invalid"], ["2001:db8::/32", "ipv6"], ["localhost", "invalid"]]) {
    assert.deepEqual(await place(putRoute("home", `u-entry-${fault}-${entry}`, homeOf([on([], { kind: "block" }, { inline: ["ok.example", entry] })]), create)), ["badRuleEntry", only({ ruleIndex: 0, entryIndex: 1, entry, fault })], entry)
  }
  assert.deepEqual(await place(putRoute("home", "u-count", homeOf([on([], { kind: "block" }, { inline: Array.from({ length: 65 }, (_, i) => `a${i}.example`) })]), create)), ["tooManyEntries", only({ ruleIndex: 0 })])
  const long = (i) => `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.x${i}.example`
  assert.deepEqual(await place(putRoute("home", "u-bytes", homeOf([on([], { kind: "block" }, { inline: Array.from({ length: 25 }, (_, i) => long(i)) })]), create)), ["tooManyEntries", only({ ruleIndex: 0 })])
  const expanded = Array.from({ length: 64 }, (_, i) => String(i).padStart(52, "x") + ".example")
  assert.deepEqual(await place(putRoute("home", "u-expanded", homeOf([on([], { kind: "block" }, { inline: expanded })]), create)), ["tooManyEntries", only({ ruleIndex: 0 })])
  const saved = await step((who) => putRoute("home", "u-save", homeOf([on([ref(stream[who])], { kind: "group", group: AURORA }, { id: "r1", inline: ["Tracker.Example", "198.51.100.7", "tracker.example"] }), on([ref(ads[who])], { kind: "block" })]), create), { status: 200, schema: RouteView })
  for (const [who, { json }] of Object.entries(saved)) {
    assert.deepEqual(json.rules.map((r) => [r.inline, r.refs, r.exit.kind, r.domains, r.ips]), [[["domain:tracker.example", "198.51.100.7/32"], [ref(stream[who])], "group", 2, 2], [[], [ref(ads[who])], "block", 1, 0]], `${who}: entries in the core's syntax, once each`)
    assert.equal(json.rules[0].id, "r1", "a client's id stays")
    assert.match(json.rules[1].id, /^[a-zA-Z0-9_-]{1,32}$/, "a rule sent with none is named")
    assert.deepEqual(json.usedBy, [])
  }
  assert.equal(await reason((who) => putRoute("dup", "u-dupname", { name: " HOME ", default: { kind: "direct" }, rules: [on([ref(ads[who])], { kind: "block" })] }, create)), "nameTaken")
  assert.equal(await reason((who) => putRoute("long", "u-longname", { name: "a".repeat(49), default: { kind: "direct" }, rules: [on([ref(ads[who])], { kind: "block" })] }, create)), "nameTooLong")
  assert.equal(await reason((who) => putRoute("long", "u-badname", { name: "Home\u0000", default: { kind: "direct" }, rules: [on([ref(ads[who])], { kind: "block" })] }, create)), "badName")
  assert.equal(await reason(write("api/slots/asia", "u-slot-gone", { body: { ...POOL, exit: { kind: "route", route: "nowhere" } }, headers: create }), 404), "routeGone")
  await step(write("api/slots/eu", "u-point", { body: setExit({ kind: "route", route: "home" }), headers: { "If-Match": '"3"' } }), { status: 200, schema: SlotView })
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, { json }] of Object.entries(state)) {
    const rule = { kind: "route", route: "home", rule: "r1" }
    assert.deepEqual(json.groups.find((g) => g.id === AURORA).usedBy, [rule], who)
    assert.deepEqual(json.lists.find((l) => l.id === stream[who]).usedBy, [rule], who)
    assert.deepEqual(json.sources.find((x) => x.id === "aurora").usedBy, [rule], who)
    assert.deepEqual(json.routes.find((r) => r.id === "home").usedBy, [{ kind: "slot", slot: "eu" }], who)
    assert.deepEqual(json.slots.find((s) => s.id === "eu").rules.map((r) => [r.exit.kind, r.entriesPending]), [["group", false], ["block", false]], who)
  }
  const busy = await step({ method: "DELETE", path: "api/routes/home", key: "u-del-busy" }, { status: 409, kind: "referenced" })
  assert.deepEqual(busy.real.json.usedBy, [{ kind: "slot", slot: "eu" }])
  await step((who) => ({ method: "DELETE", path: `api/lists/${stream[who]}`, key: "u-del-list" }), { status: 409, kind: "referenced" })
  await step({ method: "DELETE", path: `api/groups/${AURORA}`, key: "u-del-group" }, { status: 409, kind: "referenced" })
  await step(write("api/slots/eu", "u-unpoint", { body: setExit({ kind: "direct" }), headers: { "If-Match": '"4"' } }), { status: 200, schema: SlotView })
  await step(putRoute("home", "u-clear", homeOf([]), { "If-Match": '"1"' }), { status: 200, schema: RouteView })
  await step((who) => ({ method: "DELETE", path: `api/lists/${stream[who]}`, key: "u-del-list-2" }), { status: 200 })
  await step({ method: "DELETE", path: "api/routes/home", key: "u-del-create", headers: create }, { status: 428, kind: "validation" })
  await step({ method: "DELETE", path: "api/routes/home", key: "u-del-stale", headers: { "If-Match": '"1"' } }, { status: 412, kind: "staleRevision" })
  await step({ method: "DELETE", path: "api/routes/home", key: "u-del" }, { status: 200 })
  await step({ method: "DELETE", path: "api/routes/home", key: "u-del-2" }, { status: 404, kind: "validation" })
  const reborn = await step((who) => putRoute("home", "u-reborn", homeOf([on([ref(ads[who])], { kind: "block" })]), create), { status: 200, schema: RouteView })
  assert.equal(reborn.real.json.revision, 3, "an id's revisions carry on past a delete")
})

contract("All servers is an Exit while a source has a server, and keeps the source whose last servers it would use", async (step) => {
  const path = "api/slots/eu"
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, { json }] of Object.entries(state)) {
    const [all, ...rest] = json.builtIns
    assert.deepEqual([all.id, all.name, all.resolved.toSorted(), all.order[0], rest], ["all", "All servers", ["l-ams", "l-fra", "l-par"], all.firstChoice, []], who)
    assert.deepEqual(json.sources[0].resolved.toSorted(), all.resolved.toSorted(), who)
  }
  const onAll = await step(write(path, "a-all", { body: setExit({ kind: "all" }), headers: { "If-Match": '"3"' } }), { status: 200, schema: SlotView })
  for (const [who, answer] of Object.entries(onAll)) assert.deepEqual(answer.json.exit, { kind: "all" }, who)
  await step({ method: "DELETE", path: "api/sources/aurora", key: "a-source" }, { status: 409, kind: "referenced" })
})

contract("a slot's VPN Client is turned on or recreated only when it needs it", async (step) => {
  await step({ method: "POST", path: "api/slots/eu/client/enable", key: "c-on" }, { status: 422, kind: "validation" })
  await step({ method: "POST", path: "api/slots/eu/client/recreate", key: "c-new" }, { status: 422, kind: "validation" })
  await step({ method: "POST", path: "api/slots/nobody/client/enable", key: "c-gone" }, { status: 404, kind: "validation" })
})

contract("groups: create, replace, delete, and revisions past a delete", async (step) => {
  const path = "api/groups/mine"
  const body = { name: "Mine", members: PICKED, ticked: ["l-ams"] }
  await step(write(path, "g-none", { body }), { status: 428, kind: "validation" })
  await step(write(path, "g-gone", { body, headers: { "If-Match": '"1"' } }), { status: 404, kind: "validation" })
  await step(write(path, "g-blank", { body: { ...body, name: " " }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  await step(write(path, "g-hidden", { body: { ...body, hidden: true }, headers: { "If-None-Match": "*" } }), { status: 400, kind: "validation" })
  await step(write(path, "g-bad", { body: { ...body, members: { ...RULE, include: "(" } }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  await step(write(path, "g-country", { body: { ...body, members: { ...RULE, countries: among("DEU") } }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  await step(write(path, "g-nosource", { body: { ...body, members: { ...RULE, sources: among("nobody") } }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  await step(write(path, "g-box", { body: { ...body, members: { ...RULE, box: "maybe" } }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  await step(write(path, "g-hand", { body: { ...body, members: { ...RULE, added: ["l-ams"] } }, headers: { "If-None-Match": "*" } }), { status: 400, kind: "validation" })
  const created = await step(write(path, "g-new", { body, headers: { "If-None-Match": "*" } }), { status: 200, schema: GroupView })
  assert.equal(created.real.json.revision, 1)
  const replay = await step(write(path, "g-new", { body, headers: { "If-None-Match": "*" } }), { status: 200, schema: GroupView })
  assert.deepEqual(replay.real.json, created.real.json)
  const stale = await step(write(path, "g-stale", { body, headers: { "If-Match": '"9"' } }), { status: 412, kind: "staleRevision" })
  assert.equal(stale.real.json.revision, 1)
  await step(write(path, "g-ticks", { body: { name: "Mine", members: PICKED }, headers: { "If-Match": '"1"' } }), { status: 400, kind: "validation" })
  await step(write(path, "g-ticks-stale", { body: { name: "Mine", members: PICKED }, headers: { "If-Match": '"9"' } }), { status: 400, kind: "validation" })
  const edited = await step(write(path, "g-edit", { body: { ...body, name: "Ours", members: { ...RULE, countries: among("NL") } }, headers: { "If-Match": '"1"' } }), { status: 200, schema: GroupView })
  assert.deepEqual(edited.real.json.resolved, ["l-ams"])
  assert.equal(edited.real.json.revision, 2)
  await step({ method: "DELETE", path, key: "g-del" }, { status: 200 })
  await step({ method: "DELETE", path, key: "g-del-2" }, { status: 404, kind: "validation" })
  const reborn = await step(write(path, "g-reborn", { body, headers: { "If-None-Match": "*" } }), { status: 200, schema: GroupView })
  assert.equal(reborn.real.json.revision, 3, "an id's revisions carry on past a delete")
})

contract("one referential rule: what a slot uses can't go, and the refusal says so", async (step) => {
  await step({ method: "DELETE", path: "api/sources/aurora", key: "r-source" }, { status: 409, kind: "referenced" })
  await step({ method: "DELETE", path: `api/groups/${AURORA}`, key: "r-group" }, { status: 409, kind: "referenced" })
  const body = { name: "Mine", members: PICKED, ticked: ["l-ams"] }
  await step(write("api/groups/mine", "r-mine", { body, headers: { "If-None-Match": "*" } }), { status: 200, schema: GroupView })
  const moved = { name: "EU", exit: { kind: "group", group: "mine" } }
  await step(write("api/slots/eu", "r-move", { body: setExit(moved.exit), headers: { "If-Match": '"3"' } }), { status: 200, schema: SlotView })
  await step({ method: "DELETE", path: "api/groups/mine", key: "r-used" }, { status: 409, kind: "referenced" })
  const assigned = { name: "EU", exit: { kind: "server", server: "l-ams" } }
  await step(write("api/slots/eu", "r-assign", { body: setExit(assigned.exit), headers: { "If-Match": '"4"' } }), { status: 200, schema: SlotView })
  await step({ method: "DELETE", path: "api/sources/aurora", key: "r-server" }, { status: 409, kind: "referenced" })
})

contract("a group's create carries its rule and its ticks in one write, and one that could hold no server is refused", async (step) => {
  const create = (id, members, ticked) => write(`api/groups/${id}`, `n-${id}`, { body: { name: id, members, ticked }, headers: { "If-None-Match": "*" } })
  const ruled = await step(create("rule", { ...RULE, sources: among(), countries: among("NL") }, []), { status: 200, schema: GroupView })
  assert.deepEqual([ruled.real.json.resolved, ruled.real.json.ticked], [["l-ams"], []], "a rule alone")
  const picked = await step(create("picked", PICKED, ["l-par", "l-ams"]), { status: 200, schema: GroupView })
  assert.deepEqual([picked.real.json.resolved, picked.real.json.ticked, picked.real.json.revision], [["l-ams", "l-par"], ["l-ams", "l-par"], 1], "ticks alone, stored with the create")
  const both = await step(create("both", { ...RULE, sources: among(), countries: among("NL") }, ["l-par"]), { status: 200, schema: GroupView })
  assert.deepEqual([both.real.json.resolved, both.real.json.ticked], [["l-ams"], ["l-par"]], "a rule and a tick that changes no member while the box is unset")
  const absent = await step(create("absent", { ...RULE, sources: among(), countries: among("SE") }, []), { status: 200, schema: GroupView })
  assert.deepEqual(absent.real.json.resolved, [], "a rule no server matches today, with no box condition, is kept")
  for (const [id, members, ticked] of [["nothing", { ...RULE, sources: among() }, []], ["unboxed", { ...RULE, sources: among() }, ["l-ams"]], ["unticked", PICKED, []], ["boxed", { ...PICKED, countries: among("NL") }, []]]) {
    const refused = await step(create(id, members, ticked), { status: 422, kind: "validation" })
    assert.equal(refused.real.json.reason, "ruleMissing", `${id}: a create that could hold no server`)
  }
  const gone = await step(create("gone", PICKED, ["l-nowhere"]), { status: 422, kind: "validation" })
  assert.equal(gone.real.json.reason, "serverGone")
  const twice = await step(create("twice", PICKED, ["l-ams", "l-ams"]), { status: 422, kind: "validation" })
  assert.equal(twice.real.json.reason, "malformed")
  const empty = await step(create("empty", PICKED, [null]), { status: 422, kind: "validation" })
  assert.equal(empty.real.json.reason, "malformed", "Go reads a null tick as an empty one")
  for (const [id, body] of [["untold", { name: "untold", members: PICKED }], ["null", { name: "null", members: PICKED, ticked: null }]]) {
    const old = await step(write(`api/groups/${id}`, `o-${id}`, { body, headers: { "If-None-Match": "*" } }), { status: 400, kind: "validation" })
    assert.equal(old.real.json.reason, "malformed", `${id}: a create carries ticked as a list`)
  }
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  assert.deepEqual(state.real.json.groups.map((g) => g.id).toSorted(), ["absent", AURORA, "both", "picked", "rule"], "a refused create stores nothing")
})

contract("a create's tick must name a server the gateway still has, and a missing one holds no member", async (step) => {
  for (const d of Object.values(daemons)) d.missServer("l-par")
  const missing = await step(write("api/groups/away", "m-away", { body: { name: "Away", members: PICKED, ticked: ["l-ams", "l-par"] }, headers: { "If-None-Match": "*" } }), { status: 200, schema: GroupView })
  for (const [who, answer] of Object.entries(missing)) assert.deepEqual([answer.json.ticked, answer.json.resolved], [["l-ams", "l-par"], ["l-ams"]], `${who}: a missing server's tick is kept and holds no member`)
  await step(write("api/slots/eu", "m-direct", { body: setExit({ kind: "direct" }), headers: { "If-Match": '"3"' } }), { status: 200, schema: SlotView })
  await step({ method: "DELETE", path: "api/sources/aurora", key: "m-source" }, { status: 200 })
  const gone = await step(write("api/groups/late", "m-late", { body: { name: "Late", members: PICKED, ticked: ["l-ams"] }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  assert.equal(gone.real.json.reason, "serverGone", "a deleted source's server is a tombstone")
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, answer] of Object.entries(state)) assert.deepEqual(answer.json.groups.map((g) => g.id), [], `${who}: the refused create stored nothing`)
})

contract("a group's routes read any JSON body as Go decodes it, before the revision", async (step) => {
  const stale = await step(write(`api/groups/${AURORA}`, "j-stale", { body: { name: "A", members: RULE, ticked: [] }, headers: { "If-Match": '"99"' } }), { status: 412, kind: "staleRevision" })
  assert.equal(stale.real.json.revision, 1)
  const odd = ["null", "[]", "5", '"x"', "{}", '{"members":null}', '{"name":"x","members":{"countries":null,"sources":{"values":null}}}', '{"name":"x","members":{"countries":{"values":[null]}}}',
    '{"name":"x","members":{"box":null,"include":null}}', '{"name":"x","members":{"sources":[]}}', '{"name":"x","members":{"not":1}}', '{"ticked":null}', '{"ticked":"yes"}', '{"ticked":[]}']
  for (const [i, raw] of odd.entries()) {
    for (const [at, headers] of [["stale", { "If-Match": '"99"' }], ["now", { "If-Match": '"1"' }], ["new", { "If-None-Match": "*" }]]) {
      await step(write(at === "new" ? `api/groups/odd-${i}` : `api/groups/${AURORA}`, `j-${at}-${i}`, { raw, headers }))
    }
    await step({ method: "POST", path: "api/groups/preview", raw })
  }
})

contract("deleting a source empties what a surviving group held of it", async (step) => {
  await step(write("api/groups/de", "e-de", { body: { name: "DE", members: { ...RULE, sources: among(), countries: among("DE") }, ticked: [] }, headers: { "If-None-Match": "*" } }), { status: 200, schema: GroupView })
  await step(write("api/slots/eu", "e-direct", { body: setExit({ kind: "direct" }), headers: { "If-Match": '"3"' } }), { status: 200, schema: SlotView })
  await step({ method: "DELETE", path: "api/sources/aurora", key: "e-source" }, { status: 200 })
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, answer] of Object.entries(state)) {
    const de = answer.json.groups.find((g) => g.id === "de")
    assert.deepEqual([de?.resolved, de?.order, de?.firstChoice], [[], [], null], `${who}: the group stays and holds no server`)
  }
})

/** Opens the change feed of every daemon, and collects each one's event kinds until `until` holds for both or a second passes. */
async function listen() {
  const feeds = await Promise.all(Object.entries(daemons).map(async ([who, d]) => {
    const stream = new AbortController()
    const res = await fetch(d.url + "api/events", { signal: stream.signal })
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const feed = { who, frames: "", stream, reader, decoder }
    while (!feed.frames.includes(": connected\n\n")) feed.frames += decoder.decode((await reader.read()).value)
    return feed
  }))
  const kinds = (feed) => [...feed.frames.matchAll(/data: (\{.*\})\n\n/g)].map((m) => JSON.parse(m[1]).kind)
  return {
    async until(holds) {
      const deadline = Date.now() + 1000
      await Promise.all(feeds.map(async (feed) => {
        while (!holds(kinds(feed)) && Date.now() < deadline) {
          const next = await Promise.race([feed.reader.read(), new Promise((r) => setTimeout(() => r(null), deadline - Date.now()))])
          if (next?.value) feed.frames += feed.decoder.decode(next.value)
        }
      }))
      for (const feed of feeds) feed.stream.abort()
      return Object.fromEntries(feeds.map((feed) => [feed.who, kinds(feed)]))
    },
  }
}

contract("a server that leaves its feed is news, and leaves its source's count and order", async (step) => {
  const before = await step({ path: "api/state" }, { status: 200, schema: View })
  const feeds = await listen()
  for (const d of Object.values(daemons)) d.missServer("l-par")
  const heard = await feeds.until((kinds) => ["catalogue", "group", "source"].every((k) => kinds.includes(k)))
  for (const [who, kinds] of Object.entries(heard)) for (const kind of ["catalogue", "group", "source"]) assert.ok(kinds.includes(kind), `${who}: the page hears of it as ${kind}: ${kinds}`)
  const after = await step({ path: "api/state" }, { status: 200, schema: View })
  const without = (order) => order.filter((id) => id !== "l-par")
  for (const [who, answer] of Object.entries(after)) {
    const was = before[who].json
    const aurora = answer.json.sources.find((src) => src.id === "aurora")
    const order = without(was.sources.find((src) => src.id === "aurora").order)
    assert.deepEqual([aurora.stored, aurora.missing, aurora.order, aurora.firstChoice], [2, 1, order, order[0]], `${who}: Aurora counts it missing and ranks it no more`)
    assert.deepEqual(answer.json.groups.find((g) => g.id === AURORA).order, without(was.groups.find((g) => g.id === AURORA).order), `${who}: nor does the group`)
    assert.equal(answer.json.revision, was.revision, `${who}: no command was committed`)
  }
})

contract("a group preview stores nothing", async (step) => {
  const path = "api/groups/preview"
  await step({ method: "POST", path, csrf: "wrong", body: { members: RULE } }, { status: 403, kind: "csrf" })
  const matched = await step({ method: "POST", path, body: { members: { ...RULE, countries: among("NL", "DE"), box: "ticked" } } }, { status: 200, schema: GroupPreview })
  assert.deepEqual(matched.real.json.matched, ["l-ams", "l-fra"], "the box is the page's to apply")
  const boxAlone = await step({ method: "POST", path, body: { members: { ...PICKED, box: "unticked" } } }, { status: 200, schema: GroupPreview })
  assert.deepEqual(boxAlone.real.json.matched, ["l-ams", "l-fra", "l-par"], "a box condition alone is a condition")
  await step({ method: "POST", path, body: { members: { ...RULE, removed: ["l-fra"] } } }, { status: 400, kind: "validation" })
  const named = await step({ method: "POST", path, body: { members: { ...RULE, sources: among(), include: "FRANK" } } }, { status: 200, schema: GroupPreview })
  assert.deepEqual(named.real.json.matched, ["l-fra"], "a name pattern alone is a condition, matched without case")
  const none = await step({ method: "POST", path, body: { members: { ...RULE, sources: among() } } }, { status: 200, schema: GroupPreview })
  assert.deepEqual(none.real.json.matched, [], "no condition set matches nothing")
  for (const include of ["(", "(?=x)", "[a"]) {
    const refused = await step({ method: "POST", path, body: { members: { ...RULE, include } } }, { status: 422, kind: "validation" })
    assert.equal(refused.real.json.reason, "badPattern", `${include}: a pattern Go can't read names that`)
    assert.ok(refused.real.json.detail, `${include}: and its cause`)
  }
  await step({ method: "POST", path, body: { members: { ...RULE, protocols: among("wireguard") } } }, { status: 422, kind: "validation" })
})

contract("a stored group saves selection and filters in one revision, including retries and stale edits", async (step) => {
  const path = "api/groups/eu"
  const ok = { status: 200, schema: GroupView }
  const save = (key, revision, box, ticked) => write(path, key, { body: { name: "EU", members: { ...RULE, box }, ticked }, headers: { "If-Match": `"${revision}"` } })
  await step(write(path, "b-new", { body: { name: "EU", members: RULE, ticked: [] }, headers: { "If-None-Match": "*" } }), ok)
  const first = save("b-save", 1, null, ["l-par"])
  const selected = (await step(first, ok)).real.json
  assert.deepEqual([selected.ticked, selected.resolved, selected.revision], [["l-par"], ["l-ams", "l-fra", "l-par"], 2], "a selection has no effect with the box condition unset")
  assert.deepEqual((await step(first, ok)).real.json, selected, "a retry replays the first answer")
  await step(save("b-save", 1, null, ["l-ams"]), { status: 422, kind: "validation" })
  await step(save("b-old", 1, "ticked", []), { status: 412, kind: "staleRevision" })
  await step(save("b-unknown", 2, "ticked", ["l-nowhere"]), { status: 422, kind: "validation" })
  await step(save("b-duplicate", 2, "ticked", ["l-ams", "l-ams"]), { status: 422, kind: "validation" })
  for (const value of ["yes", null]) await step(save(`b-invalid-${value}`, 2, "ticked", value), { status: 400, kind: "validation" })
  const read = async () => (await step({ path: "api/state" }, { status: 200, schema: View })).real.json.groups.find((g) => g.id === "eu")
  assert.deepEqual(await read(), selected, "failed saves changed neither selection nor filters")
  const on = (await step(save("b-on", 2, "ticked", ["l-fra", "l-ams"]), ok)).real.json
  assert.deepEqual([on.ticked, on.resolved, on.revision], [["l-ams", "l-fra"], ["l-ams", "l-fra"], 3])
  const off = (await step(save("b-off", 3, "unticked", ["l-par"]), ok)).real.json
  assert.deepEqual(off.resolved, ["l-ams", "l-fra"])
  const clear = (await step(save("b-clear", 4, "unticked", []), ok)).real.json
  assert.deepEqual([clear.ticked, clear.resolved, clear.revision], [[], ["l-ams", "l-fra", "l-par"], 5])
  assert.deepEqual(await read(), clear)
})

contract("a slot UniFi routes point at can't be deleted", async (step) => {
  const check = { method: "POST", path: "api/unifi/refresh" }
  await step({ ...check, csrf: "" }, { status: 403, kind: "csrf" })
  await step({ method: "DELETE", path: "api/slots/eu", key: "old", headers: { "If-Match": '"2"' } }, { status: 412, kind: "staleRevision" })
  for (const d of Object.values(daemons)) d.reference("eu")
  await step(check, { status: 200 })
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const answer of Object.values(state)) assert.deepEqual(answer.json.slots.find((s) => s.id === "eu").unifi.routes, [{ name: "To EU", kind: "traffic route", enabled: true, killSwitch: false }])
  await step({ method: "DELETE", path: "api/slots/eu", key: "ref" }, { status: 409, kind: "referenced" })
  await step({ method: "DELETE", path: "api/slots/eu", key: "ref" }, { status: 409, kind: "referenced" })
})

contract("sources: pasted text is one origin, and a source has no rule and no preview", async (step) => {
  const path = "api/sources/pasted"
  const create = { "If-None-Match": "*" }
  const manual = (text, rest = {}) => ({ name: "Pasted", origin: { kind: "manual", text }, ...rest })
  const LINK = "trojan://pw@paste.example.net:443?security=none#Paste"
  await step(write(path, "p-none", { body: manual(null), headers: create }), { status: 422, kind: "validation" })
  await step(write(path, "p-bad", { body: manual("not a list"), headers: create }), { status: 422, kind: "validation" })
  const created = await step(write(path, "p-new", { body: manual(LINK), headers: create }), { status: 200, schema: SourceView })
  assert.equal(created.real.json.origin.kind, "manual")
  assert.doesNotMatch(created.real.text, /paste\.example\.net/)
  await step({ method: "POST", path: `${path}/refresh`, key: "p-ref" }, { status: 422, kind: "validation" })
  await step(write(path, "p-origin", { body: INPUT, headers: { "If-Match": '"1"' } }), { status: 422, kind: "validation" })
  await step({ method: "POST", path: `${path}/preview`, key: "p-preview", body: { text: LINK } }, { status: 404, kind: "validation" })
  await step({ method: "POST", path: "api/sources/preview", key: "p-text", body: { text: LINK } }, { status: 404, kind: "validation" })
  await step(write(path, "p-rule", { body: manual(null, { pick: null }), headers: { "If-Match": '"1"' } }), { status: 400, kind: "validation" })
  const saved = await step(write(path, "p-name", { body: manual(null, { name: "Renamed" }), headers: { "If-Match": '"1"' } }), { status: 200, schema: SourceView })
  assert.equal(saved.real.json.name, "Renamed")
  for (const [i, file] of ["clash-url-line.yaml", "sing-box-url.json"].entries()) {
    const text = readFileSync(new URL(`../paste/${file}`, import.meta.url), "utf8")
    const taken = await step(write(`api/sources/document-${i}`, `p-doc-${i}`, { body: manual(text), headers: create }), { status: 200, schema: SourceView })
    assert.equal(taken.real.json.origin.kind, "manual", `${file}, with a URL on a line of its own, is pasted text the daemon reads`)
  }
})

contract("sources: what was sent is read before what is stored, and a name comes back trimmed", async (step) => {
  const create = { "If-None-Match": "*" }
  const reason = async (path, key, body, headers = create) => (await step(write(path, key, { body, headers }))).real.json.reason
  const manual = (text, name = "Pasted") => ({ name, origin: { kind: "manual", text } })
  const remote = (rest) => ({ name: "", origin: { ...ORIGIN, ...rest } })
  const LINK = "trojan://pw@a.example.net:443?security=none#A"
  assert.equal(await reason("api/sources/bad.id", "o-id", manual(LINK)), "badId")
  const spaced = await step(write("api/sources/pasted", "o-new", { body: manual(LINK, "  Mine "), headers: create }), { status: 200, schema: SourceView })
  assert.deepEqual([spaced.fake.json.name, spaced.real.json.name], ["Mine", "Mine"])
  /* Each of these comes with a revision that isn't stored, or for a source that isn't there. */
  const stale = { "If-Match": '"9"' }
  for (const path of ["api/sources/pasted", "api/sources/none"]) {
    const at = path.at(-1)
    assert.equal(await reason(path, `o-form-${at}`, { nome: "x" }, stale), "malformed")
    assert.equal(await reason(path, `o-kind-${at}`, { name: "x", origin: { kind: "zip" } }, stale), "malformed")
    assert.equal(await reason(path, `o-text-${at}`, manual("nope"), stale), "unreadableText")
    assert.equal(await reason(path, `o-name-${at}`, manual(null, " "), stale), "nameMissing")
    assert.equal(await reason(path, `o-http-${at}`, remote({ url: "http://plain.example/a" }), stale), "notHttps")
    assert.equal(await reason(path, `o-agent-${at}`, remote({ userAgent: "a\nb" }), stale), "badUserAgent")
    assert.equal(await reason(path, `o-refresh-${at}`, remote({ refreshEverySeconds: -1 }), stale), "badRefresh")
  }
  assert.equal(await reason("api/sources/pasted", "o-origin", remote({}), { "If-Match": '"1"' }), "originFixed")
  const named = await step(write("api/sources/hosted", "o-host", { body: { ...remote({ userAgent: "", refreshEverySeconds: 0 }), name: "  " }, headers: create }), { status: 200, schema: SourceView })
  for (const { json } of Object.values(named)) {
    assert.deepEqual([json.name, json.nameSet, json.stored, json.feed, json.origin.userAgent, json.origin.refreshEverySeconds, json.origin.fetch.checkedAt], ["borealis.example", false, 0, null, "Happ/3.0.0", 0, null])
  }
  const seen = (id, key, body) => ({ method: "PUT", path: `api/sources/${id}/announcement/seen`, key, body })
  await step(seen("none", "a-form", {}), { status: 400, kind: "validation" })
  await step(seen("pasted", "a-null", { seen: null }), { status: 400, kind: "validation" })
  await step(seen("none", "a-none", { seen: "x" }), { status: 404 })
  assert.equal((await step(seen("pasted", "a-pasted", { seen: "x" }))).real.json.reason, "notRemote")
  await step(seen("aurora", "a-long", { seen: "x".repeat(4097) }), { status: 422 })
  const read = await step(seen("aurora", "a-seen", { seen: " Hello " }), { status: 200, schema: SourceView })
  for (const { json } of Object.values(read)) assert.deepEqual([json.revision, json.origin.seenAnnouncement], [1, "Hello"])
})

contract("pasted servers: each once with every config it is in, a refused line in its place, and a server at a time after that", async (step) => {
  const create = { "If-None-Match": "*" }
  const path = "api/sources/mine"
  const link = (host, label = host) => `trojan://pw@${host}.example.net:443?security=none#${label}`
  const lines = (...text) => text.join("\n")
  const body = (text) => ({ name: "Mine", origin: { kind: "manual", text } })
  const both = async (request, pick) => {
    const answers = await step(request, { status: 200 })
    const [fake, real] = [pick(answers.fake.json), pick(answers.real.json)]
    assert.deepEqual(fake, real)
    return real
  }
  const saved = (request) => both(request, (j) => { SourceView.parse(j); return { revision: j.revision, stored: j.stored, missing: j.missing, diagnostics: j.diagnostics, configs: j.feed.configs.map((c) => [c.place, c.name, c.servers, c.skipped]) } })
  const servers = async () => {
    const page = await step({ path: "api/servers?limit=500&source=mine" }, { status: 200, schema: ServerPage })
    const [fake, real] = [page.fake, page.real].map(({ json }) => json.items.map((i) => [i.label, i.presence, i.country.code, i.seen.map((x) => x.config)]).toSorted((a, b) => a[0].localeCompare(b[0])))
    assert.deepEqual(fake, real)
    return { rows: real, id: Object.fromEntries(Object.entries(page).map(([who, { json }]) => [who, Object.fromEntries(json.items.map((i) => [i.label, i.id]))])) }
  }
  const one = (id, label, rest = "") => (who) => `${path}/servers/${id[who][label]}${rest}`

  for (const [i, [text, reason]] of [["ssh://a@b.example:22", "noUsableServers"], ["vmess://x", "noUsableServers"], ["trojan://pw@h.example:443?allowInsecure=1", "noUsableServers"], ["{}", "noUsableServers"], ["proxies: []", "noUsableServers"], ["", "unreadableText"], ["[1]", "unreadableText"]].entries()) {
    assert.equal((await step(write(path, `m-none-${i}`, { body: body(text), headers: create }), { status: 422 })).real.json.reason, reason, text)
  }
  const refused = (code, field) => [{ reason: "refused", index: 1, tag: "", position: 1, code, field }]
  assert.deepEqual(await saved(write(path, "m-new", { body: body(lines(link("a", "NL Alpha"), "ssh://a@b.example:22", link("b"), link("a", "again"), link("c"))), headers: create })), {
    revision: 1, stored: 3, missing: 0, diagnostics: [{ entry: 1, code: "unsupported_protocol", field: "ssh" }],
    configs: [[1, "NL Alpha", 1, []], [2, "", 0, refused("unsupported_protocol", "ssh")], [3, "b", 1, []], [4, "again", 1, []], [5, "c", 1, []]],
  })
  const first = await servers()
  assert.deepEqual(first.rows, [["b", "present", null, ["b"]], ["c", "present", null, ["c"]], ["NL Alpha", "present", "NL", ["NL Alpha", "again"]]])

  /* A paste over it: b at another address, c gone, d new. */
  assert.deepEqual(await saved(write(path, "m-over", { body: body(lines(link("a", "NL Alpha"), link("b2", "b"), link("d"))), headers: { "If-Match": '"1"' } })), {
    revision: 2, stored: 3, missing: 1, diagnostics: [], configs: [[1, "NL Alpha", 1, []], [2, "b", 1, []], [3, "d", 1, []]],
  })
  const { rows, id } = await servers()
  assert.deepEqual(rows.map(([label, presence]) => [label, presence]), [["b", "present"], ["c", "missing"], ["d", "present"], ["NL Alpha", "present"]])
  for (const who of ["fake", "real"]) assert.deepEqual([id[who].b, id[who].c, id[who]["NL Alpha"]], [first.id[who].b, first.id[who].c, first.id[who]["NL Alpha"]], `${who}: a server a paste lists again keeps its ID`)
  const replaced = await step({ path: "api/replaced" }, { status: 200, schema: z.array(ReplacedEvent) })
  for (const [who, { json }] of Object.entries(replaced)) assert.deepEqual(json.map((e) => [e.source, e.server, e.label, e.previousLabel]), [["mine", id[who].b, "b", "b"]], who)

  const edit = (key, label, text, headers) => (who) => ({ method: "PUT", path: one(id, label)(who), key, headers, body: { text } })
  const add = (key, text, headers) => ({ method: "POST", path: `${path}/servers`, key, headers, body: { text } })
  const reason = async (request) => (await step(request)).real.json.reason
  const [now, old] = [{ "If-Match": '"2"' }, { "If-Match": '"1"' }]
  await step(add("s-none", link("e"), {}), { status: 428 })
  await step(add("s-create", link("e"), create), { status: 412 })
  await step({ ...add("s-form", "", old), body: { texte: "x" } }, { status: 400 })
  assert.equal(await reason(add("s-text", "nope", old)), "unreadableText", "ahead of the revision")
  await step(add("s-stale", link("e"), old), { status: 412 })
  assert.equal(await reason({ ...add("s-gone", link("e"), now), path: "api/sources/none/servers" }), "sourceGone")
  assert.equal(await reason({ ...add("s-remote", link("e"), now), path: "api/sources/aurora/servers" }), "notManual")
  assert.equal(await reason(add("s-listed", lines(link("e"), link("d", "other")), now)), "alreadyListed")
  assert.equal(await reason(edit("s-two", "d", lines(link("e"), link("f")), now)), "tooManyServers")
  assert.equal(await reason(edit("s-other", "d", link("a"), now)), "alreadyListed")
  assert.equal(await reason({ ...edit("s-lost", "d", link("e"), now)("real"), path: `${path}/servers/none` }), "serverGone")

  assert.deepEqual((await saved(add("s-add", lines(link("e"), "wireguard://x", link("c", "c back")), now))).configs.slice(3), [[4, "e", 1, []], [5, "", 0, refused("unsupported_protocol", "wireguard")], [6, "c back", 1, []]], "after the last, the one the paste dropped back")
  assert.equal((await servers()).id.real["c back"], id.real.c, "under its own ID")
  assert.deepEqual((await saved(edit("s-edit", "NL Alpha", link("a", "Alpha"), { "If-Match": '"3"' }))).configs.map(([place, name]) => [place, name]), [[2, "b"], [3, "d"], [4, "e"], [5, ""], [6, "c back"], [7, "Alpha"]])
  const text = await both({ path: `${path}/text` }, (j) => SourceText.parse(j).text)
  assert.equal(text, lines(link("a", "Alpha"), link("b2", "b"), link("d"), link("e"), link("c", "c back")), "in the servers' own order")
  assert.equal(await both((who) => ({ path: one(id, "NL Alpha", "/text")(who) }), (j) => SourceText.parse(j).text), link("a", "Alpha"))
  assert.equal(await reason({ path: "api/sources/aurora/text" }), "notManual")
  assert.equal(await reason({ path: "api/sources/none/text" }), "sourceGone")
  assert.equal(await reason({ path: `${path}/servers/none/text` }), "serverGone")

  const at4 = { "If-Match": '"4"' }
  await step((who) => write("api/slots/pinned", "s-pin", { body: { ...POOL, exit: { kind: "server", server: id[who].d } }, headers: create }), { status: 200 })
  const remove = (key, headers) => (who) => ({ method: "DELETE", path: one(id, "d")(who), key, headers })
  await step(remove("s-del-none", {}), { status: 428 })
  assert.deepEqual((await step(remove("s-del-used", at4), { status: 409 })).real.json.usedBy, [{ kind: "slot", slot: "pinned" }])
  await step(write("api/slots/pinned", "s-unpin", { body: setExit({ kind: "direct" }), headers: { "If-Match": '"1"' } }), { status: 200 })
  assert.deepEqual(await saved(remove("s-del", at4)).then(({ stored, missing, configs }) => [stored, missing, configs.map(([place]) => place)]), [4, 0, [2, 4, 5, 6, 7]])
  assert.equal(await reason(remove("s-del-again", { "If-Match": '"5"' })), "serverGone")
  const refreshes = await both({ path: `${path}/refreshes` }, (j) => z.array(RefreshEvent).parse(j).map((e) => [e.outcome, e.added, e.changed, e.missing]))
  assert.deepEqual(refreshes, [["updated", 0, 0, 1], ["updated", 0, 1, 0], ["updated", 1, 1, 0], ["updated", 1, 2, 1], ["updated", 3, 0, 0]], "each write is a refresh of its own, newest first; NL Alpha changed with the config it left")
})

contract("a source's new URL is read before it is stored, and one that would leave a use with no server waits for its confirmation", async (step) => {
  const NEXT = "https://next.example/sub"
  /* What the Go harness reads at any new URL but the two that fail. */
  const servers = [server("l-sto", "Stockholm", "SE", 20)]
  const FAILURES = [["http_404", "fetchFailed"], ["timeout", "fetchFailed"], ["no_usable_entries", "noUsableServers"], ["too_large", "tooLarge"], ["too_many_entries", "subscriptionLimit"], ["unknown_format", "unreadableText"], ["malformed", "unreadableText"]]
  daemons.fake.set({ sourceReads: new Map([[NEXT, { servers }], ["https://other.example/sub", { servers }], ["https://ended.example/sub", { ended: true }], ...FAILURES.map(([failure]) => [`https://fails.example/${failure}`, { failure }])]) })
  const put = (key, url, { at = 1, confirm, id = "aurora", headers = { "If-Match": `"${at}"` } } = {}) => write(`api/sources/${id}`, key, { body: { name: "Aurora", ...(confirm && { confirmReplacement: confirm }), origin: { ...ORIGIN, url } }, headers })
  const reason = async (request) => (await step(request)).real.json.reason
  const urls = () => Object.values(daemons).map((d) => d.secrets("aurora").url)

  for (const [failure, want] of FAILURES) {
    const { real } = await step(put(`r-${failure}`, `https://fails.example/${failure}`), { status: 422 })
    assert.deepEqual([real.json.reason, real.json.failure], [want, failure])
  }
  assert.equal(await reason(put("r-ended", "https://ended.example/sub")), "subscriptionEnded")
  await step(put("r-stale", "https://fails.example/http_404", { at: 9 }), { status: 412, kind: "staleRevision" })
  for (const [key, url, rest] of [["none", null], ["same", "https://aurora.example/sub"], ["unknown", NEXT], ["new", NEXT, { id: "fresh", headers: { "If-None-Match": "*" } }]]) {
    assert.equal(await reason(put(`r-expired-${key}`, url, { confirm: "no-review", ...rest })), "reviewExpired", key)
  }
  assert.deepEqual(urls(), ["https://aurora.example/sub", "https://aurora.example/sub"], "nothing refused was stored")

  /* A route's default and rule, and where a timed switch returns, each on a server the new URL drops. EU's group keeps one. */
  const on = (id) => ({ kind: "server", server: id })
  await step(write("api/routes/home", "r-route", { body: { name: "Home", default: on("l-fra"), rules: [{ id: "r1", inline: ["example.com"], refs: [], exit: on("l-par") }] }, headers: { "If-None-Match": "*" } }), { status: 200 })
  await step(write("api/slots/tv", "r-tv", { body: { ...POOL, name: "TV", exit: { kind: "route", route: "home" } }, headers: { "If-None-Match": "*" } }), { status: 200 })
  await step(write("api/slots/ps", "r-ps", { body: { ...POOL, name: "PS", exit: on("l-ams") }, headers: { "If-None-Match": "*" } }), { status: 200 })
  await step(write("api/slots/ps", "r-timed", { body: setExit({ kind: "direct" }, 3600), headers: { "If-Match": '"1"' } }), { status: 200 })
  const review = async (key, rest) => {
    const answers = await step(put(key, NEXT, rest), { status: 409, kind: "conflict" })
    assert.equal(answers.real.json.reason, "replacementImpact")
    assert.deepEqual(answers.real.json.usedBy, [{ kind: "route", route: "home", rule: null }, { kind: "route", route: "home", rule: "r1" }, { kind: "slotRevert", slot: "ps" }])
    return { fake: answers.fake.json.confirmation, real: answers.real.json.confirmation }
  }
  const spent = await review("r-impact")
  assert.equal(await reason((who) => put("r-other", "https://other.example/sub", { confirm: spent[who] })), "reviewExpired", "a confirmation is of its own write")
  assert.equal(await reason((who) => put("r-spent", NEXT, { confirm: spent[who] })), "reviewExpired", "and good for one try")
  const confirmation = await review("r-again")
  const taken = await step((who) => put("r-confirm", NEXT, { confirm: confirmation[who] }), { status: 200, schema: SourceView })
  for (const { json } of Object.values(taken)) {
    assert.deepEqual([json.revision, json.stored, json.missing, json.origin.host, json.feed.configs.map((c) => [c.place, c.name])], [2, 1, 3, "next.example", [[1, "Stockholm"]]])
  }
  assert.deepEqual(urls(), [NEXT, NEXT])
  const listed = await step({ path: "api/servers?limit=500&source=aurora" }, { status: 200, schema: ServerPage })
  for (const { json } of Object.values(listed)) assert.deepEqual(json.items.map((i) => [i.label, i.presence]).toSorted(), [["Amsterdam", "missing"], ["Frankfurt", "missing"], ["Paris", "missing"], ["Stockholm", "present"]])
  assert.equal(await reason((who) => put("r-late", NEXT, { at: 2, confirm: confirmation[who] })), "reviewExpired")
})

contract("sources: secrets go in and never come out", async (step) => {
  const path = "api/sources/borealis"
  await step(write(path, "b-none", { body: INPUT }), { status: 428, kind: "validation" })
  await step(write(path, "b-gone", { body: INPUT, headers: { "If-Match": '"1"' } }), { status: 404, kind: "validation" })
  await step(write(path, "b-nourl", { body: { ...INPUT, origin: { ...ORIGIN, url: null } }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  await step(write(path, "b-user", { body: { ...INPUT, origin: { ...ORIGIN, url: "https://user:pass@borealis.example/s" } }, headers: { "If-None-Match": "*" } }), { status: 422, kind: "validation" })
  const created = await step(write(path, "b-new", { body: INPUT, headers: { "If-None-Match": "*" } }), { status: 200, schema: SourceView })
  assert.equal(created.real.json.revision, 1)
  assert.equal(created.real.json.origin.userAgent, "Happ/3.0.0")
  assert.doesNotMatch(created.real.text, /s3cr3t-token/)
  await step(write(path, "b-new", { body: INPUT, headers: { "If-None-Match": "*" } }), { status: 200 })
  const kept = await step(write(path, "b-keep", { body: { ...INPUT, origin: { ...ORIGIN, url: null }, name: "Renamed" }, headers: { "If-Match": '"1"' } }), { status: 200, schema: SourceView })
  assert.equal(kept.real.json.revision, 2)
  for (const d of Object.values(daemons)) assert.equal(d.secrets("borealis").url, ORIGIN.url, "null leaves the stored URL")
  const stale = await step(write(path, "b-stale", { body: INPUT, headers: { "If-Match": '"1"' } }), { status: 412, kind: "staleRevision" })
  assert.equal(stale.real.json.revision, 2)
  await step(write(path, "b-hwid", { body: { ...INPUT, origin: { ...ORIGIN, url: null, hwid: "device-1" } }, headers: { "If-Match": '"2"' } }), { status: 400, kind: "validation" })
  const url = await step({ path: `${path}/url` }, { status: 200, schema: z.strictObject({ url: z.string() }) })
  assert.equal(url.real.json.url, ORIGIN.url)
  await step({ path: "api/sources/none/url" }, { status: 404, kind: "validation" })
  await step({ path: `${path}/refreshes` }, { status: 200, schema: z.array(RefreshEvent) })
  await step({ path: "api/sources/none/refreshes" }, { status: 404, kind: "validation" })
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref" }, { status: 202 })
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref" }, { status: 202 })
  await step({ method: "POST", path: "api/sources/none/refresh", key: "b-ref-gone" }, { status: 404, kind: "validation" })
  const agentOf = async () => (await step({ path: "api/state" }, { status: 200, schema: View })).real.json.sources.find((x) => x.id === "borealis")
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref-same", body: { userAgent: "Happ/3.0.0" } }, { status: 202 })
  assert.equal((await agentOf()).revision, 2, "a refresh with the stored agent leaves the source's revision")
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref-ua", body: { userAgent: "Hiddify/2.5.7" } }, { status: 202 })
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref-ua", body: { userAgent: "Hiddify/2.5.7" } }, { status: 202 })
  const agented = await agentOf()
  assert.deepEqual([agented.origin.userAgent, agented.revision], ["Hiddify/2.5.7", 3], "a refresh with another agent stores it, with no precondition, and moves the revision once")
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref-ua", body: { userAgent: "v2rayN/7.13.2" } }, { status: 422, kind: "validation" })
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref-long", body: { userAgent: "x".repeat(201) } }, { status: 422, kind: "validation" })
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref-line", body: { userAgent: "Happ\n3" } }, { status: 422, kind: "validation" })
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref-key", body: { userAgent: "Happ/3.0.0", url: "https://x.example" } }, { status: 400, kind: "validation" })
  await step({ method: "POST", path: `${path}/refresh`, key: "b-ref-default", body: { userAgent: "" } }, { status: 202 })
  assert.equal((await agentOf()).origin.userAgent, "Happ/3.0.0", "an empty agent is the default, as a save's is")
  await step(write(path, "b-ref-stale", { body: { ...INPUT, origin: { ...ORIGIN, url: null } }, headers: { "If-Match": '"2"' } }), { status: 412, kind: "staleRevision" })
  await step({ method: "DELETE", path, key: "b-del" }, { status: 200 })
  await step({ method: "DELETE", path, key: "b-del-2" }, { status: 404, kind: "validation" })
  const reborn = await step(write(path, "b-reborn", { body: INPUT, headers: { "If-None-Match": "*" } }), { status: 200, schema: SourceView })
  assert.equal(reborn.real.json.revision, 5, "an id's revisions carry on past a delete")
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  assert.doesNotMatch(state.real.text, /s3cr3t-token/)
})

contract("servers: pages in ID order hold to the catalogue they began in, and its changes refuse a cursor from before", async (step) => {
  const links = (prefix, n) => Array.from({ length: n }, (_, i) => `trojan://pw@${prefix}${i}.example.net:443?security=none#${prefix}${i}`).join("\n")
  await step(write("api/sources/drift", "d-new", { body: { name: "Drift", origin: { kind: "manual", text: links("d", 4) } }, headers: { "If-None-Match": "*" } }), { status: 200, schema: SourceView })
  const at = (query, cursor) => `api/servers?limit=2${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
  /** Every page of query, two at a time, on each daemon. */
  const pages = async (query = "") => {
    const out = { fake: [], real: [] }
    const cursors = { fake: "", real: "" }
    do {
      const answers = await step((who) => ({ path: at(query, cursors[who]) }), { status: 200, schema: ServerPage })
      for (const who of ["fake", "real"]) {
        out[who].push(...answers[who].json.items)
        cursors[who] = answers[who].json.next
      }
      assert.equal(cursors.fake === "", cursors.real === "", `${query}: both daemons end on the same page`)
    } while (cursors.real)
    for (const [who, items] of Object.entries(out)) {
      const ids = items.map((i) => i.id)
      assert.deepEqual(ids, [...new Set(ids)].toSorted((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b)))), `${who}: ${query} pages in ID order, each once`)
    }
    assert.deepEqual(out.fake.map((i) => i.label).toSorted(), out.real.map((i) => i.label).toSorted(), query)
    return out
  }
  /** Each daemon's first page's cursor of query. */
  const first = async (query = "") => {
    const answers = await step({ path: at(query) }, { status: 200, schema: ServerPage })
    return { fake: answers.fake.json.next, real: answers.real.json.next }
  }
  const resume = (cursors, expected, query = "") => step((who) => ({ path: at(query, cursors[who]) }), expected)

  const all = await pages()
  assert.equal(all.real.length, 7, "aurora's three and drift's four")
  assert.equal((await pages("&source=drift")).real.length, 4)
  // Only the seeded servers have known countries in both daemons.
  assert.deepEqual((await pages("&country=FR")).real.map((i) => i.label), ["Paris"])
  assert.deepEqual((await pages("&source=aurora&country=NL")).real.map((i) => i.label), ["Amsterdam"])
  await step({ path: "api/servers?limit=1000" }, { status: 200, schema: ServerPage })
  await step({ path: "api/servers?limit=2&cursor=!!" }, { status: 400, kind: "validation" })
  await step({ path: "api/servers?limit=2&cursor=" + btoa("12345678") }, { status: 400, kind: "validation" })

  const kept = await first()
  await step({ method: "POST", path: "api/servers/l-ams/probe", key: "d-probe" }, { status: 200, schema: ProbeResult })
  await resume(kept, { status: 200, schema: ServerPage })

  const added = await first("&source=drift")
  await step({ method: "POST", path: "api/sources/drift/servers", key: "d-add", headers: { "If-Match": '"1"' }, body: { text: links("e", 1) } }, { status: 200, schema: SourceView })
  const refused = await resume(added, { status: 409, kind: "conflict" }, "&source=drift")
  assert.deepEqual([refused.fake.json.reason, refused.real.json.reason], ["catalogueChanged", "catalogueChanged"])
  assert.equal((await pages("&source=drift")).real.length, 5, "read again from the first page, the added server with the rest")

  const deleted = await first()
  await step({ method: "DELETE", path: "api/sources/drift", key: "d-del" }, { status: 200 })
  await resume(deleted, { status: 409, kind: "conflict" })
  await pages()
})

contract("the probe answers once per key", async (step) => {
  const first = await step({ method: "POST", path: "api/servers/l-ams/probe", key: "p" }, { status: 200, schema: ProbeResult })
  assert.equal(first.real.json.lineage, "l-ams")
  const replay = await step({ method: "POST", path: "api/servers/l-ams/probe", key: "p" }, { status: 200, schema: ProbeResult })
  assert.deepEqual(replay.real.json, first.real.json)
  await step({ method: "POST", path: "api/servers/l-fra/probe", key: "p" }, { status: 422, kind: "validation" })
  await step({ method: "POST", path: "api/servers/l-none/probe", key: "p-none" }, { status: 404, kind: "validation" })
  await step({ method: "POST", path: "api/servers/l-none/probe", key: "p-none" }, { status: 404, kind: "validation" })
})

contract("no group, source or All servers takes a server by hand: a pick of one is no route, and moves nothing", async (step) => {
  for (const [owner, key] of [[`groups/${AURORA}`, "pg"], ["sources/aurora", "ps"], ["built-ins/all", "pa"]]) {
    await step({ method: "POST", path: `api/${owner}/preferred/l-fra`, key, body: { seconds: 3600 } }, { status: 404, kind: "validation" })
    await step({ method: "DELETE", path: `api/${owner}/preferred/l-fra?endsAt=${encodeURIComponent(new Date().toISOString())}`, key: `${key}-clear` }, { status: 404, kind: "validation" })
  }
  const state = await step({ path: "api/state" }, { status: 200, schema: View })
  for (const [who, answer] of Object.entries(state)) assert.equal(answer.json.slots.find((s) => s.id === "eu").server, "l-ams", `${who}: nothing moved`)
})

contract("a route that doesn't exist refuses under the same checks", async (step) => {
  await step({ method: "POST", path: "api/nothing", csrf: "stale", key: "n" }, { status: 403, kind: "csrf" })
  await step({ method: "POST", path: "api/nothing", key: "n" }, { status: 404, kind: "validation" })
  await step({ method: "POST", path: "api/state", key: "n2" }, { status: 404, kind: "validation" })
  await step({ method: "POST", path: "api/nothing", key: "n" }, { status: 404, kind: "validation" })
})

test("the page's files and a deep link come from under the base path, on both", async () => {
  for (const d of Object.values(daemons)) {
    for (const [route, type] of [["", "text/html"], ["slots/eu", "text/html"], ["favicon.svg", "image/svg+xml"], ["assets/a.js", "text/javascript"]]) {
      const res = await fetch(d.url + route)
      assert.equal(res.status, 200, route)
      assert.ok(res.headers.get("content-type").startsWith(type), `${route}: ${res.headers.get("content-type")}`)
    }
  }
})

test("a file goes out packed where the build packed it and the browser takes that, a lost asset is 404, and only the page has a policy, alike on both", async () => {
  const HEADERS = ["content-type", "content-encoding", "vary", "cache-control", "content-security-policy", "x-content-type-options"]
  const ask = async (d, route, accepts) => {
    const res = await fetch(d.url + route, { headers: { "Accept-Encoding": accepts } })
    return { status: res.status, body: await res.text(), ...Object.fromEntries(HEADERS.map((name) => [name, res.headers.get(name)])) }
  }
  for (const [route, accepts, want] of [
    ["", "gzip", { status: 200, "content-encoding": null }],
    ["assets/a.js", "gzip, br", { status: 200, body: "export {}", "content-encoding": "gzip", vary: "Accept-Encoding" }],
    ["assets/a.js", "gzip;q=0", { status: 200, body: "export {}", "content-encoding": null, vary: "Accept-Encoding" }],
    ["assets/a.js", "br", { status: 200, body: "export {}", "content-encoding": null, vary: "Accept-Encoding" }],
    ["favicon.svg", "gzip", { status: 200, vary: null, "cache-control": "no-cache" }],
    ["assets/gone.js", "gzip", { status: 404, "cache-control": "no-store" }],
    ["assets/", "gzip", { status: 404 }],
  ]) {
    const [fake, real] = await Promise.all(Object.values(daemons).map((d) => ask(d, route, accepts)))
    assert.deepEqual(fake, real, `${route} for ${accepts}`)
    for (const [name, value] of Object.entries(want)) assert.equal(real[name], value, `${route} for ${accepts}: ${name}`)
    assert.equal(real["content-security-policy"] !== null, route === "", `${route}: a policy`)
  }
})

test("a change event arrives over the stream on both, in the same frame form, and a keepalive event once it is quiet", async () => {
  for (const d of Object.values(daemons)) {
    d.reset()
    if (d === daemons.fake) d.set({ keepaliveMs: 1000 })
    const stream = new AbortController()
    const res = await fetch(d.url + "api/events", { signal: stream.signal })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /^text\/event-stream/)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let frames = ""
    const readUntil = async (pattern) => {
      while (!pattern.test(frames)) {
        const { value, done } = await reader.read()
        if (done) throw new Error("the stream closed")
        frames += decoder.decode(value)
      }
    }
    await readUntil(/: connected\n\n/)
    d.renameSlot("eu", "Moved")
    await readUntil(/id: \S+\ndata: \{.*"kind":"slot".*\}\n\n/)
    const data = /data: (\{.*"kind":"slot".*\})\n\n/.exec(frames)[1]
    const event = JSON.parse(data)
    assert.equal(event.slot, "eu")
    await readUntil(/\n\nevent: keepalive\ndata: \{\}\n\n/)
    stream.abort()
  }
})

contract("the Gateway services exit: on with an Exit and a scope, its Exit edited as a slot's, a scope alone keeping a timed switch, never Block, and off", async (step) => {
  const PATH = "api/slots/gateway"
  const [home, direct, block] = [{ kind: "group", group: AURORA }, { kind: "direct" }, { kind: "block" }]
  const at = (version) => ({ "If-Match": `"${version}"` })
  const put = (key, body, headers) => step(write(PATH, key, { body, headers }), { status: 200, schema: GatewayView })
  const patch = (key, body, version) => step({ method: "PATCH", path: PATH, key, body, headers: at(version) }, { status: 200, schema: GatewayView })
  const refused = (request, status, reason) => step(request, { status }).then(({ real }) => assert.equal(real.json.reason, reason, `${request.method} ${request.path}`))
  const state = async () => (await step({ path: "api/state" }, { status: 200, schema: View })).real.json
  const listed = async () => (await state()).slots.find((x) => x.id === "gateway") ?? null
  const gateway = (answers, label) => {
    const of = ({ json }) => ({ enabled: json.enabled, scope: json.scope, version: json.version, exit: json.exit, back: json.revert?.exit ?? null })
    assert.deepEqual(of(answers.real), of(answers.fake), `${label}: the daemons differ`)
    return of(answers.real)
  }
  const NONE = { protect: false, drive: false, access: false, talk: false, connect: false }
  const APPS = { ...NONE, protect: true }

  const off0 = await state()
  assert.equal(off0.host.hostname, "gateway")
  assert.equal(off0.slots.some((x) => x.id === "gateway"), false, "off, it is no slot")
  assert.deepEqual([off0.host.osStatus, off0.host.interfaces], ["inactive", LANS], "the host's facts stand apart")
  await refused({ method: "PATCH", path: PATH, key: "g-off-edit", body: setExit(direct), headers: at(1) }, 404, "gatewayOff")
  await refused(write(PATH, "g-off-scope", { body: { enabled: true, scope: APPS }, headers: at(1) }), 404, "gatewayOff")
  await refused(write(PATH, "g-block", { body: { enabled: true, exit: block, scope: APPS }, headers: { "If-None-Match": "*" } }), 422, "gatewayBlock")
  await refused(write(PATH, "g-no-exit", { body: { enabled: true, scope: APPS }, headers: { "If-None-Match": "*" } }), 422, "malformed")
  await refused(write(PATH, "g-slot", { body: { name: "Gateway", exit: direct, ingress: VPN_CLIENT }, headers: { "If-None-Match": "*" } }), 400, "malformed")
  await refused({ method: "DELETE", path: PATH, key: "g-delete" }, 422, "reservedId")
  await refused(write("api/slots/mine", "g-elsewhere", { body: { ...POOL, ingress: { kind: "gateway", scope: APPS } }, headers: { "If-None-Match": "*" } }), 400, "malformed")
  await step({ path: "api/gateway" }, { status: 404, kind: "validation" })
  await step(write("api/gateway", "g-old", { body: { enabled: true, exit: home }, headers: { "If-None-Match": "*" } }), { status: 404, kind: "validation" })
  await refused({ method: "POST", path: "api/host/restart-os" }, 409, "osTierOff")

  const on = gateway(await put("g-on", { enabled: true, exit: home, scope: APPS }, { "If-None-Match": "*" }), "on")
  assert.deepEqual([on.enabled, on.exit, on.scope, on.version], [true, home, APPS, 1])
  const view = await state()
  assert.deepEqual(view.groups.find((g) => g.id === AURORA).usedBy, [{ kind: "slot", slot: "eu" }, { kind: "gateway" }], "after the slots by id")
  const row = view.slots.find((x) => x.id === "gateway")
  assert.deepEqual([row.ingress, row.version, row.exit, "unifi" in row, row.runtime.networkId], [{ kind: "gateway", scope: APPS }, 1, home, false, null],
    "among the slots on, its scope its ingress, with no VPN Client or tunnel")
  await refused(write(PATH, "g-on-again", { body: { enabled: true, exit: home, scope: APPS }, headers: { "If-None-Match": "*" } }), 412, "stale")

  const away = gateway(await patch("g-away", setExit(direct, 3600), 1), "for an hour")
  assert.deepEqual([away.exit, away.back, away.version], [direct, home, 2])
  assert.deepEqual((await state()).groups.find((g) => g.id === AURORA).usedBy, [{ kind: "slot", slot: "eu" }, { kind: "gatewayRevert" }])
  await refused({ method: "PATCH", path: PATH, key: "g-patch-block", body: setExit(block), headers: at(2) }, 422, "gatewayBlock")
  await refused({ method: "PATCH", path: PATH, key: "g-rename", body: rename("Mine"), headers: at(2) }, 422, "malformed")
  await refused({ method: "PATCH", path: PATH, key: "g-stale", body: { kind: "keep" }, headers: at(1) }, 412, "stale")

  await refused({ method: "PATCH", path: PATH, key: "g-ingress", body: { kind: "setIngress", ingress: { kind: "gateway", scope: APPS } }, headers: at(2) }, 400, "malformed")
  const scoped = gateway(await put("g-scope", { enabled: true, scope: { ...APPS, talk: true } }, at(2)), "a scope alone")
  assert.deepEqual([scoped.exit, scoped.back, scoped.version, scoped.scope.talk], [direct, home, 3, true], "keeps the timed switch")
  assert.deepEqual((await listed()).ingress, { kind: "gateway", scope: { ...APPS, talk: true } }, "the view's slot takes the scope")
  const same = gateway(await put("g-same", { enabled: true, scope: { ...APPS, talk: true } }, at(3)), "the same scope")
  assert.equal(same.version, 3, "nothing to change keeps the version")
  const reapplied = gateway(await put("g-reapply", { enabled: true }, at(3)), "Re-apply")
  assert.deepEqual([reapplied.exit, reapplied.back, reapplied.version, reapplied.scope], [direct, home, 3, { ...APPS, talk: true }], "keeps all it has")
  const exit = gateway(await put("g-exit", { enabled: true, exit: direct }, at(3)), "an Exit named")
  assert.deepEqual([exit.exit, exit.back, exit.version], [direct, null, 4], "ends the timed switch")
  const core = gateway(await put("g-core", { enabled: true, scope: NONE }, at(4)), "no app")
  assert.deepEqual([core.scope, core.version], [NONE, 5], "UniFi OS and Network alone")

  await refused(write(PATH, "g-off-stale", { body: { enabled: false }, headers: at(3) }), 412, "stale")
  const off = gateway(await put("g-off", { enabled: false }, at(5)), "off")
  assert.equal(off.enabled, false)
  assert.equal(await listed(), null, "off, gone from the slots")
  gateway(await put("g-off-again", { enabled: false }, at(5)), "off again")
  const back = gateway(await put("g-back", { enabled: true, exit: home }, { "If-None-Match": "*" }), "on again with no scope")
  assert.deepEqual([back.version, back.scope], [6, NONE], "its versions go on past the last row's")
})

contract("a slot's ingress: a VPN Client in UniFi, or a proxy or a forward listening on the gateway's LAN, its password never shown", async (step) => {
  const create = { "If-None-Match": "*" }
  const at = (version) => ({ "If-Match": `"${version}"` })
  const state = async () => (await step({ path: "api/state" }, { status: 200, schema: View })).real.json
  const make = (id, key, ingress, status = 200) => step(write(`api/slots/${id}`, key, { body: { ...POOL, name: id, ingress }, headers: create }), status === 200 ? { status, schema: SlotView } : { status })
  const edit = (id, key, ingress, version, status = 200) => step(write(`api/slots/${id}`, key, { body: { kind: "setIngress", ingress }, headers: at(version) }), status === 200 ? { status, schema: SlotView } : { status })
  const reason = async (answers, expected, label) => assert.deepEqual([answers.real.json.kind, answers.real.json.reason], expected, label)
  /** The slot as both answered it, which must agree on all but its times. */
  const slot = (answers, label) => {
    const of = ({ json }) => ({ version: json.version, ingress: json.ingress, unifi: "unifi" in json, password: JSON.stringify(json).includes("s3cret") })
    assert.deepEqual(of(answers.real), of(answers.fake), `${label}: the daemons differ`)
    return of(answers.real)
  }
  const MALFORMED = ["validation", "malformed"]
  const LAN = { interfaces: ["br0"] }
  const PROXY = { kind: "proxy", ...LAN, port: 1080, allow: [], username: "", udp: false }
  const FORWARD = { kind: "forward", ...LAN, port: 2222, allow: ["192.168.1.0/24", "10.0.0.0/8", "192.168.1.0/24"], target: "nas.lan", targetPort: 22, network: "tcp" }

  const first = await state()
  assert.deepEqual(first.host.interfaces, LANS, "the gateway's LAN to listen on")
  const eu = first.slots.find((x) => x.id === "eu")
  assert.deepEqual([eu.ingress, eu.unifi.name], [VPN_CLIENT, "EU"], "a VPN Client has UniFi's side")

  await reason(await step(write("api/slots/odd", "i-none", { body: { name: "Odd", exit: POOL.exit }, headers: create }), { status: 400 }), MALFORMED, "an ingress is required")
  /* Not one kind's shape is no request at all; a listener's values that can't listen are refused as malformed. */
  const odd = [
    [{ ...PROXY, port: "1080" }, 400], [{ ...PROXY, port: 65_536 }, 400], [{ ...PROXY, udp: "no" }, 400], [{ ...PROXY, other: 1 }, 400], [[PROXY], 400], ["proxy", 400],
    [{ ...PROXY, target: "nas.lan" }, 400], [{ kind: "proxy", ...LAN, port: 1080 }, 400], [{ ...PROXY, allow: null }, 400], [{ ...FORWARD, udp: false }, 400],
    [{ kind: "vpnClient", ...LAN }, 400], [{ kind: "wireguard" }, 400],
    [{ ...PROXY, port: 0 }, 422], [{ ...PROXY, port: 80 }, 422], [{ ...PROXY, interfaces: ["eth0"] }, 422], [{ ...PROXY, interfaces: [] }, 422], [{ ...PROXY, interfaces: ["br0", "br0"] }, 422],
    [{ ...PROXY, interfaces: ["br12345678901234"] }, 422], [{ ...PROXY, interfaces: Array.from({ length: 65 }, (_, i) => `br${i}`) }, 422],
    [{ ...PROXY, interfaces: null }, 400], [{ ...PROXY, interfaces: "br0" }, 400], [{ ...PROXY, interface: "br0" }, 400], [{ ...PROXY, address: "192.168.1.1" }, 400],
    [{ ...PROXY, allow: ["192.168.1.0/33"] }, 422], [{ ...PROXY, allow: ["192.168.1.1/24"] }, 422], [{ ...PROXY, allow: ["10.0.0.256"] }, 422], [{ ...PROXY, allow: [""] }, 422],
    [{ ...PROXY, username: "me" }, 422], [{ ...PROXY, password: "s3cret" }, 422], [{ ...PROXY, username: "a:b", password: "s3cret" }, 422], [{ ...PROXY, username: "me", password: "" }, 422],
    [{ ...FORWARD, network: "sctp" }, 422], [{ ...FORWARD, targetPort: 0 }, 422], [{ ...FORWARD, target: "" }, 422], [{ ...FORWARD, target: "not a host" }, 422],
  ]
  for (const [i, [ingress, status]] of odd.entries()) await reason(await make("odd", `i-odd-${i}`, ingress, status), MALFORMED, JSON.stringify(ingress))
  await reason(await make("odd", "i-down", { ...PROXY, interfaces: ["br7"] }, 409), ["conflict", "interfaceDown"], "a bridge the gateway hasn't up")
  await reason(await make("odd", "i-half", { ...PROXY, interfaces: ["br0", "br7"] }, 409), ["conflict", "interfaceDown"], "nor beside one it has")
  assert.deepEqual((await state()).slots.map((x) => x.id), ["eu"], "nothing refused was stored")

  const proxy = slot(await make("socks", "i-proxy", PROXY), "a proxy open to the subnet")
  assert.deepEqual(proxy, { version: 1, ingress: PROXY, unifi: false, password: false }, "no VPN Client in UniFi")
  const user = slot(await make("socks-user", "i-user", { ...PROXY, port: 1081, username: "me", password: "s3cret" }), "a proxy with a user")
  assert.deepEqual(user.ingress, { ...PROXY, port: 1081, username: "me" }, "its password written, never read")
  const forward = slot(await make("ssh", "i-forward", FORWARD), "a forward")
  assert.deepEqual([forward.ingress, forward.unifi], [{ ...FORWARD, allow: ["10.0.0.0/8", "192.168.1.0/24"] }, false], "its allow in order, once each")
  slot(await make("dns", "i-apart", { ...FORWARD, allow: [], network: "udp", target: "192.168.1.53", targetPort: 53 }), "a forward on the same port's other network")
  await reason(await make("busy", "i-busy", { ...PROXY, udp: true }, 409), ["conflict", "portBusy"], "another proxy's port")
  await reason(await make("busy", "i-busy-forward", { ...FORWARD, port: 1081 }, 409), ["conflict", "portBusy"], "a forward on a proxy's port")
  await reason(await make("busy", "i-busy-both", { ...FORWARD, network: "tcp,udp" }, 409), ["conflict", "portBusy"], "both networks over a forward's")
  for (const [action, said] of [["enable", "clientNotDisabled"], ["recreate", "clientPresent"]]) {
    await reason(await step({ method: "POST", path: `api/slots/socks/client/${action}`, key: `i-client-${action}` }, { status: 422 }), ["validation", said], `a proxy has no VPN Client to ${action}`)
  }
  const view = await state()
  for (const x of view.slots) assert.equal("unifi" in x, x.ingress.kind === "vpnClient", `${x.id}: UniFi's side exactly for a VPN Client`)
  assert.equal(JSON.stringify(view).includes("s3cret"), false, "no view holds a password")

  const moved = slot(await edit("socks", "i-move", { ...PROXY, port: 1082, allow: ["192.168.1.7", "192.168.1.0/25", "192.168.1.7/32"], udp: true }, 1), "the listener moved")
  assert.deepEqual([moved.version, moved.ingress], [2, { ...PROXY, port: 1082, allow: ["192.168.1.0/25", "192.168.1.7/32"], udp: true }])
  assert.equal(slot(await edit("socks", "i-same", moved.ingress, 2), "the same listener").version, 2, "nothing to change keeps the version")
  slot(await make("socks-again", "i-freed", PROXY), "the port it left is free")
  await reason(await edit("socks", "i-taken", { ...PROXY, port: 2222 }, 2, 409), ["conflict", "portBusy"], "a forward's port")
  await reason(await edit("socks", "i-gone", { ...PROXY, interfaces: ["br7"], port: 1082 }, 2, 409), ["conflict", "interfaceDown"], "a bridge the gateway hasn't up")
  await reason(await edit("socks", "i-kind", FORWARD, 2, 422), MALFORMED, "a proxy stays a proxy")
  await reason(await edit("eu", "i-eu", PROXY, 3, 422), MALFORMED, "a VPN Client stays one")
  await reason(await edit("socks", "i-bad", { ...PROXY, port: 0 }, 2, 422), MALFORMED, "a listener that can't listen")
  await step(write("api/slots/socks", "i-stale", { body: { kind: "setIngress", ingress: PROXY }, headers: at(1) }), { status: 412, kind: "staleRevision" })

  const kept = slot(await edit("socks-user", "i-keep", { ...PROXY, port: 1081, username: "me", udp: true }, 1), "the same user, no password sent")
  assert.deepEqual([kept.version, kept.ingress.username, kept.password], [2, "me", false], "keeps the password it had")
  await reason(await edit("socks-user", "i-new-user", { ...PROXY, port: 1081, username: "you", udp: true }, 2, 422), MALFORMED, "a new user needs a password")
  const renamed = slot(await edit("socks-user", "i-you", { ...PROXY, port: 1081, username: "you", password: "s3cret-2", udp: true }, 2), "a new user with a password")
  assert.deepEqual([renamed.version, renamed.ingress.username, renamed.password], [3, "you", false])
  const open = slot(await edit("socks-user", "i-open", { ...PROXY, port: 1081, udp: true }, 3), "no user")
  assert.deepEqual([open.version, open.ingress.username], [4, ""], "a blank user clears it and its password")
  await reason(await edit("socks-user", "i-old-user", { ...PROXY, port: 1081, username: "you", udp: true }, 4, 422), MALFORMED, "its password went with the user")
})

contract("a slot on several networks: a proxy or a forward on one port of them all, and Network routing that holds each, checked on any", async (step) => {
  const create = { "If-None-Match": "*" }
  const at = (version) => ({ "If-Match": `"${version}"` })
  const make = (id, key, ingress, exit = POOL.exit, status = 200) => step(write(`api/slots/${id}`, key, { body: { name: id, exit, ingress }, headers: create }), status === 200 ? { status, schema: SlotView } : { status })
  const edit = (id, key, ingress, version, status = 200) => step(write(`api/slots/${id}`, key, { body: { kind: "setIngress", ingress }, headers: at(version) }), status === 200 ? { status, schema: SlotView } : { status })
  /** A refusal both give alike, its words too. */
  const refused = ({ real, fake }, expected, label) => {
    assert.deepEqual([real.json.kind, real.json.reason], expected, label)
    assert.equal(fake.json.message, real.json.message, `${label}: the words differ`)
  }
  /** What both answered of a slot, less what each runtime says: each bridge and the addresses the host has on it. */
  const slot = (answers, label) => {
    const of = ({ json: { version, ingress, endpoints, smartDns } }) => ({ version, ingress, rows: (endpoints ?? smartDns.bridges).map((b) => [b.bridge, b.addresses]) })
    assert.deepEqual(of(answers.real), of(answers.fake), `${label}: the daemons differ`)
    return of(answers.real)
  }
  const [MALFORMED, BUSY, HELD, DOWN] = [["validation", "malformed"], ["conflict", "portBusy"], ["conflict", "bridgeBusy"], ["conflict", "interfaceDown"]]
  const BOTH = [["br0", ["192.168.1.1"]], ["br20", ["192.168.20.1"]]]
  const PROXY = { kind: "proxy", interfaces: ["br0", "br20"], port: 1080, allow: [], username: "", udp: true }
  const FORWARD = { kind: "forward", interfaces: ["br0", "br20"], port: 2222, allow: ["10.0.0.0/8"], target: "nas.lan", targetPort: 22, network: "tcp" }

  /* A listener on both, asked for in any order and stored in one, its allow list of any number of networks. */
  assert.deepEqual(slot(await make("socks", "m-proxy", { ...PROXY, interfaces: ["br20", "br0"] }), "a proxy on two networks"), { version: 1, ingress: PROXY, rows: BOTH })
  assert.deepEqual(slot(await make("ssh", "m-forward", FORWARD), "a forward on two networks"), { version: 1, ingress: FORWARD, rows: BOTH })
  refused(await make("odd", "m-overlap", { ...PROXY, interfaces: ["br20"] }, POOL.exit, 409), BUSY, "its port, on one of its networks")
  refused(await make("odd", "m-overlap-forward", { ...FORWARD, interfaces: ["br0"], network: "tcp,udp" }, POOL.exit, 409), BUSY, "a forward's port, on one of its networks")
  slot(await make("udp", "m-apart", { ...FORWARD, interfaces: ["br20"], network: "udp" }), "the port's other protocol")
  assert.deepEqual(slot(await edit("socks", "m-narrow", { ...PROXY, interfaces: ["br0"] }, 1), "off one network").rows, BOTH.slice(0, 1))
  slot(await make("iot", "m-disjoint", { ...PROXY, interfaces: ["br20"] }), "the same port on the network it left")
  refused(await edit("socks", "m-widen", PROXY, 2, 409), BUSY, "back onto a network where its port is another's")
  refused(await edit("socks", "m-gone", { ...PROXY, interfaces: ["br0", "br7"] }, 2, 409), DOWN, "onto one the gateway hasn't")
  refused(await edit("socks", "m-empty", { ...PROXY, interfaces: [] }, 2, 422), MALFORMED, "onto none")
  refused(await edit("socks", "m-twice", { ...PROXY, interfaces: ["br0", "br0"] }, 2, 422), MALFORMED, "onto one twice")
  for (const [i, [ingress, held]] of [
    [{ ...PROXY, port: 53_299 }, true], [{ ...PROXY, port: 12_341 }, true], [{ ...FORWARD, port: 12_349 }, true], [{ ...PROXY, port: 51_831, udp: false }, true],
    [{ ...FORWARD, port: 51_838, network: "udp" }, true], [{ ...FORWARD, port: 51_838 }, false], [{ ...PROXY, port: 12_350 }, false],
  ].entries()) {
    const label = `${ingress.kind} ${ingress.network ?? ""} on ${ingress.port}`
    const answers = await make(`port${i}`, `m-port-${i}`, ingress, POOL.exit, held ? 409 : 200)
    if (held) refused(answers, BUSY, label)
    else slot(answers, label)
  }

  /* Allowed clients apply across every selected network. */
  const DNS = { kind: "smartDns", interfaces: ["br0", "br20"], allow: [] }
  const direct = { kind: "direct" }
  await step(putRoute("names", "m-names", { name: "names", default: direct, rules: [{ id: "", inline: ["example.com"], refs: [], exit: { kind: "block" } }] }, create), { status: 200 })
  const narrow = slot(await make("home", "m-home", { ...DNS, interfaces: ["br0"], allow: ["192.168.1.7"] }, { kind: "route", route: "names" }), "one network with bare allowed client")
  assert.deepEqual([narrow.ingress.allow, narrow.rows], [["192.168.1.7/32"], BOTH.slice(0, 1)])
  slot(await make("whole", "m-whole", { ...DNS, interfaces: ["br20"] }, direct), "a whole network on the other bridge")
  refused(await make("odd", "m-both-conflicts", { ...DNS, allow: ["192.168.1.7"] }, direct, 409), HELD, "a whole-network reservation takes precedence over overlapping clients")
  await step({ method: "DELETE", path: "api/slots/whole", key: "m-remove-whole", headers: at(1) }, { status: 200 })
  const wideAllow = slot(await edit("home", "m-allow-wide", { ...DNS, interfaces: ["br20", "br0"], allow: ["10.0.20.9", "192.168.1.7/32"] }, 1), "a second network with allowed clients")
  assert.deepEqual(wideAllow, { version: 2, ingress: { ...DNS, allow: ["10.0.20.9/32", "192.168.1.7/32"] }, rows: BOTH })
  const share = { ...DNS, interfaces: ["br20"], allow: ["192.168.1.128/25"] }
  const overlap = ["conflict", "allowOverlap"]
  slot(await make("shared", "m-share", share, direct), "disjoint clients")
  refused(await edit("home", "m-clear-shared", DNS, 2, 409), HELD, "whole network needs an exclusive bridge")
  refused(await edit("shared", "m-broader", { ...share, allow: ["10.0.20.0/24"] }, 1, 409), overlap, "contains a claimed client")
  refused(await make("odd", "m-narrower", { ...DNS, allow: ["192.168.1.254"] }, direct, 409), overlap, "inside a claimed network")
  await step({ method: "DELETE", path: "api/slots/shared", key: "m-remove-shared", headers: at(1) }, { status: 200 })
  assert.deepEqual(slot(await edit("home", "m-wide", { ...DNS, interfaces: ["br20", "br0"] }, 2), "clearing allowed clients"), { version: 3, ingress: DNS, rows: BOTH })
  for (const interfaces of [["br20"], ["br0"], ["br0", "br20"]]) refused(await make("odd", `m-held-${interfaces.length}-${interfaces[0]}`, { ...DNS, interfaces }, direct, 409), HELD, `${interfaces} held`)

  /* Its check is of every network it is on as it starts: one it leaves ends it, and one it joins doesn't. */
  const start = { method: "POST", path: "api/slots/home/dns-probe", body: {} }
  const checks = async () => {
    const started = await step(start, { status: 200, schema: SmartDNSProbeStart })
    return { bridges: [started.real, started.fake].map(({ json }) => json.bridges), read: (who) => ({ path: `api/slots/home/dns-probe/${started[who].json.nonce}` }) }
  }
  const wide = await checks()
  assert.deepEqual(wide.bridges, [["br0", "br20"], ["br0", "br20"]])
  daemons.fake.set({ dnsHits: { ipv4: null, ipv6: null } })
  const unheard = await step(wide.read, { status: 200, schema: SmartDNSProbeResult })
  for (const { json } of Object.values(unheard)) {
    assert.deepEqual([json.bridges, json.ipv4, json.ipv6], [["br0", "br20"], { observed: false, clientIP: "", at: null }, { observed: false, clientIP: "", at: null }])
  }
  slot(await edit("home", "m-leave", { ...DNS, interfaces: ["br0"] }, 3), "off br20")
  assert.equal((await step(wide.read, { status: 404 })).real.json.reason, "noRoute", "the check went with the network")
  const one = await checks()
  slot(await edit("home", "m-join", DNS, 4), "back on br20")
  await step(wide.read, { status: 404 })
  for (const { json } of Object.values(await step(one.read, { status: 200, schema: SmartDNSProbeResult }))) assert.deepEqual(json.bridges, ["br0"], "a check keeps the networks it was made on")

  for (let i = 0; i < 63; i++) await checks()
  await step(one.read, { status: 200, schema: SmartDNSProbeResult })
  const latest = await checks()
  await step(one.read, { status: 404 })
  await step(latest.read, { status: 200, schema: SmartDNSProbeResult })

  const view = (await step({ path: "api/state" }, { status: 200, schema: View })).real.json
  for (const x of view.slots) assert.equal("endpoints" in x, x.ingress.kind === "proxy" || x.ingress.kind === "forward", `${x.id}: endpoints exactly for a listener`)
})

contract("the gateway holds 32 LAN listeners apart from UniFi's VPN Clients", async (step) => {
  const listener = (i) => ({ kind: "forward", interfaces: ["br0"], port: 20_000 + i, allow: [], target: "nas.lan", targetPort: 22, network: "tcp" })
  for (let i = 0; i < 32; i++) await step(write(`api/slots/l${i}`, `l-${i}`, { body: { ...POOL, name: `L${i}`, ingress: listener(i) }, headers: { "If-None-Match": "*" } }), { status: 200, schema: SlotView })
  const full = await step(write("api/slots/l32", "l-32", { body: { ...POOL, name: "L32", ingress: listener(32) }, headers: { "If-None-Match": "*" } }), { status: 409 })
  assert.deepEqual([full.real.json.kind, full.real.json.reason], ["capacity", "slotsFull"])
  const client = await step(write("api/slots/asia", "l-client", { body: POOL, headers: { "If-None-Match": "*" } }), { status: 200, schema: SlotView })
  assert.deepEqual(client.real.json.ingress, VPN_CLIENT, "a VPN Client takes none of their places")
  const busy = await step(write("api/slots/l32", "l-busy", { body: { ...POOL, name: "L32", ingress: listener(0) }, headers: { "If-None-Match": "*" } }), { status: 409 })
  assert.equal(busy.real.json.reason, "portBusy", "a clash is told before the count")
})

test("the daemon's samples of Network routing and of a recording of it fit the page's schema", () => {
  const sample = (schema, name) => schema.parse(JSON.parse(readFileSync(new URL(`../wire/${name}.json`, import.meta.url), "utf8")))
  const kinds = ({ status, smartDns: { dnsEnabled, ipEnabled, ipv6Blocked } }) => ({ status, dnsEnabled, ipEnabled, ipv6Blocked })
  for (const [name, status, dnsEnabled, ipEnabled, ipv6Blocked] of [
    ["smartDns", "direct", true, true, false], ["smartDnsIPOnly", "direct", false, true, false], ["smartDnsServer", "serving", false, true, true],
    ["smartDnsDirect", "direct", false, false, false], ["smartDnsMirror", "block", true, true, true],
  ]) assert.deepEqual(kinds(sample(SlotView, `SlotView.${name}`)), { status, dnsEnabled, ipEnabled, ipv6Blocked }, name)
  const { items } = sample(RecordingView, "RecordingView.active")
  assert.equal(items.find((row) => row.lastRule === "media").lastRoute, "sr-split")
  assert.equal(items.find((row) => row.slot === "proxy").lastRoute, null)
  const blocked = items.filter((row) => row.slot === "dns" && row.lastExit?.kind === "block")
  assert.ok(blocked.every((row) => row.lastRoute === "policy"))
  assert.deepEqual(blocked.map(({ network, up, down, openFlows }) => ({ network, up, down, openFlows })), [
    { network: "dns", up: null, down: null, openFlows: null }, { network: "tcp", up: null, down: null, openFlows: 0 }, { network: "udp", up: null, down: null, openFlows: null },
  ])
})

contract("Network routing follows the Exit and route and offers a DNS check for domain rules", async (step) => {
  const at = (version) => ({ "If-Match": `"${version}"` })
  const state = async () => (await step({ path: "api/state" }, { status: 200, schema: View })).real.json
  const reason = (answers, expected, label) => assert.deepEqual([answers.real.json.kind, answers.real.json.reason], expected, label)
  const LAN = { interfaces: ["br0"] }
  const DNS = { kind: "smartDns", ...LAN, allow: [] }
  const [direct, block, server] = [{ kind: "direct" }, { kind: "block" }, { kind: "server", server: "l-ams" }]
  const rule = (...inline) => ({ id: "", inline, refs: [], exit: block })
  const route = (id, key, input, headers = create, status = 200) => step(putRoute(id, key, { name: id, default: direct, rules: [rule("example.com")], ...input }, headers), { status })
  const onRoute = (id) => ({ kind: "route", route: id })
  const make = (id, key, ingress, exit, status = 200) => step(write(`api/slots/${id}`, key, { body: { name: id, exit, ingress }, headers: create }), status === 200 ? { status, schema: SlotView } : { status })
  const edit = (key, body, version, status = 200) => step(write("api/slots/home", key, { body, headers: at(version) }), status === 200 ? { status, schema: SlotView } : { status })
  const kindsOf = ({ dnsEnabled, ipEnabled }) => ({ dnsEnabled, ipEnabled })
  const [DOMAINS, IPS, BOTH, INERT] = [[true, false], [false, true], [true, true], [false, false]].map(([dnsEnabled, ipEnabled]) => ({ dnsEnabled, ipEnabled }))
  /** What Network routing is, as both answered it, less what each gateway's runtime says. */
  const slot = (answers, label) => {
    const of = ({ json: { version, status, ingress, exit, revert, smartDns } }) => ({ version, status, ingress, exit, back: revert?.exit ?? null, bridges: smartDns.bridges.map((b) => b.bridge), kinds: kindsOf(smartDns), probes: smartDns.bridges.flatMap((b) => [b.ipv4Probe, b.ipv6Probe]) })
    assert.deepEqual(of(answers.real), of(answers.fake), `${label}: the daemons differ`)
    return of(answers.real)
  }
  const NO_DNS = ["validation", "badQuery"]
  const startOf = (id) => ({ method: "POST", path: `api/slots/${id}/dns-probe`, body: {} })
  const start = startOf("home")

  await route("names", "d-names", { rules: [rule("example.com", "203.0.113.0/24")] })
  await route("more", "d-more", {})
  await route("ranges", "d-ranges", { rules: [rule("203.0.113.0/24")] })
  await route("mirror", "d-mirror", { default: server, rules: [{ ...rule("example.com"), exit: direct }] })
  await route("proxied", "d-proxied", { default: server, rules: [rule("203.0.113.0/24")] })
  await route("empty", "d-empty-new", {})
  await route("empty", "d-empty", { rules: [] }, at(1))
  await route("exceptions", "d-exceptions", { rules: [{ ...rule("203.0.113.0/24"), exit: direct }] })

  for (const [i, [ingress, status]] of [
    [{ kind: "smartDns", ...LAN }, 400], [{ ...DNS, port: 53 }, 400], [{ ...DNS, udp: true }, 400], [{ ...DNS, target: "1.1.1.1" }, 400],
    [{ ...DNS, interfaces: ["eth0"] }, 422], [{ ...DNS, interfaces: [] }, 422], [{ kind: "smartDns", allow: [] }, 400], [{ ...DNS, allow: ["192.168.1.1/24"] }, 422],
  ].entries()) reason(await make("odd", `d-odd-${i}`, ingress, onRoute("names"), status), ["validation", "malformed"], JSON.stringify(ingress))
  reason(await make("odd", "d-down", { ...DNS, interfaces: ["br7"] }, onRoute("names"), 409), ["conflict", "interfaceDown"], "a bridge the gateway hasn't up")
  reason(await make("odd", "d-none", DNS, onRoute("none"), 404), ["validation", "routeGone"], "a route that is gone")

  /* Made on each Exit in turn, what it takes is told at once, and its DNS is checked only where a route's domain needs it. */
  for (const [i, [exit, kinds, status, applies]] of [
    [direct, INERT, "direct", "direct"], [block, IPS, "block", "block"], [server, IPS, "checking", "up"], [POOL.exit, IPS, "checking", "up"], [{ kind: "source", source: "aurora" }, IPS, "checking", "up"], [{ kind: "all" }, IPS, "checking", "up"],
    [onRoute("empty"), INERT, "direct", "direct"], [onRoute("exceptions"), INERT, "direct", "direct"], [onRoute("ranges"), IPS, "direct", "direct"], [onRoute("proxied"), IPS, "checking", "up"],
    [onRoute("more"), DOMAINS, "direct", "direct"], [onRoute("mirror"), BOTH, "checking", "up"],
  ].entries()) {
    const label = JSON.stringify(exit)
    const made = slot(await make(`on${i}`, `d-on-${i}`, DNS, exit), label)
    assert.deepEqual([made.version, made.exit, made.kinds, made.status, made.probes], [1, exit, kinds, status, [null, null]], label)
    const [shown] = (await state()).slots.filter((x) => x.id === `on${i}`)
    assert.deepEqual(kindsOf(shown.smartDns), kinds, `${label}: the view says the same`)
    /* Go's page daemon runs no Network routing, so it reports none applied: what the fake reports is the default it runs. */
    assert.equal(daemons.fake.slot(`on${i}`).runtime.applied.kind, applies, `${label}: what the fake applies`)
    if (kinds.dnsEnabled) await step(startOf(`on${i}`), { status: 200, schema: SmartDNSProbeStart })
    else reason(await step(startOf(`on${i}`), { status: 400 }), NO_DNS, `${label} has no DNS to check`)
    await step({ method: "DELETE", path: `api/slots/on${i}`, key: `d-off-${i}`, headers: at(1) }, { status: 200 })
  }

  const made = slot(await make("home", "d-home", { ...DNS, allow: ["192.168.1.64/26", "192.168.1.0/26"] }, onRoute("names")), "made")
  assert.deepEqual(made, { version: 1, status: "direct", ingress: { ...DNS, allow: ["192.168.1.0/26", "192.168.1.64/26"] }, exit: onRoute("names"), back: null, bridges: ["br0"], kinds: BOTH, probes: [null, null] })
  reason(await make("second", "d-second", DNS, direct, 409), ["conflict", "bridgeBusy"], "a whole-network connection needs an exclusive bridge")
  const view = await state()
  for (const x of view.slots) assert.equal("smartDns" in x, x.ingress.kind === "smartDns", `${x.id}: a status exactly for Network routing`)

  assert.deepEqual(slot(await edit("d-open", { kind: "setIngress", ingress: DNS }, 1), "open to the VLAN").ingress, DNS)
  reason(await edit("d-kind", { kind: "setIngress", ingress: { kind: "proxy", ...LAN, port: 1080, allow: [], username: "", udp: false } }, 2, 422), ["validation", "malformed"], "Network routing stays so")
  const { real, fake } = await step(start, { status: 200, schema: SmartDNSProbeStart })
  for (const { json } of [real, fake]) {
    assert.match(json.nonce, /^[0-9a-f]{16}$/)
    assert.deepEqual([json.hostname, json.bridges], [`${json.nonce}.check.sidegate.internal`, ["br0"]])
  }
  const read = (nonce) => ({ path: `api/slots/home/dns-probe/${nonce}` })
  const issued = (who) => read({ real, fake }[who].json.nonce)
  await step(issued, { status: 200, schema: SmartDNSProbeResult })
  reason(await step(read("0000000000000000"), { status: 404 }), ["validation", "noRoute"], "a check it never made")
  reason(await step({ ...start, body: { name: "x" } }, { status: 400 }), ["validation", "malformed"], "a check takes nothing")
  reason(await step(startOf("eu"), { status: 400 }), NO_DNS, "a VPN Client has no DNS to check")
  reason(await step(startOf("none"), { status: 404 }), ["validation", "slotGone"], "no such slot")

  /* A switch between any two Exits, for a while or for good. */
  const timed = slot(await edit("d-timed", setExit(server, 3600), 2), "a timed switch to a server")
  assert.deepEqual([timed.version, timed.exit, timed.back, timed.kinds], [3, server, onRoute("names"), IPS])
  reason(await step(start, { status: 400 }), NO_DNS, "a server has no DNS to check")
  reason(await step(issued, { status: 400 }), NO_DNS, "nor a check begun before it")
  const ended = slot(await edit("d-back", { kind: "revertNow" }, 3), "back to its route")
  assert.deepEqual([ended.exit, ended.back, ended.kinds], [onRoute("names"), null, BOTH])
  await step(issued, { status: 404 })
  const held = slot(await edit("d-block", setExit(block, 3600), 4), "Block for a while")
  assert.deepEqual([held.status, held.back, held.kinds], ["block", onRoute("names"), IPS])
  const inert = slot(await edit("d-direct", setExit(direct), 5), "Direct for good")
  assert.deepEqual([inert.status, inert.back, inert.kinds], ["direct", null, INERT])
  assert.deepEqual(slot(await edit("d-mirror-on", setExit(onRoute("mirror")), 6), "a route that mirrors a Direct domain").kinds, BOTH)

  /* Its route and that route's ruleset change whatever they leave it on. */
  const kindsNow = async () => kindsOf((await state()).slots.find((x) => x.id === "home").smartDns)
  await route("mirror", "d-mirror-ip", { default: server, rules: [rule("203.0.113.0/24")] }, at(1))
  assert.deepEqual(await kindsNow(), IPS)
  await route("mirror", "d-mirror-none", { rules: [] }, at(2))
  assert.deepEqual(await kindsNow(), INERT)
  const id = madeIds(await step(makeList("d-list", manual("Names", "video.example")), { status: 200, schema: MatchSourceView }))
  await step((who) => putRoute("mirror", "d-mirror-list", { name: "mirror", default: direct, rules: [{ ...rule(), refs: [ref(id[who])] }] }, at(3)), { status: 200 })
  assert.deepEqual(await kindsNow(), DOMAINS)
  await step((who) => write(`api/lists/${id[who]}`, "d-list-ip", { body: manual("Names", "203.0.113.0/24"), headers: at(1) }), { status: 200, schema: MatchSourceView })
  assert.deepEqual(await kindsNow(), IPS)
  reason(await step({ method: "DELETE", path: "api/routes/mirror", key: "d-mirror-used" }, { status: 409 }), ["referenced", "inUse"], "a route in use stays, as any slot's")
  await edit("d-repoint", setExit(POOL.exit), 7)
  await step({ method: "DELETE", path: "api/routes/mirror", key: "d-mirror-gone" }, { status: 200 })
})

/** A 4.19 console, less `lost`'s features. */
const restricted = (lost = {}) => ({ ...ALL_CAPABILITIES, kernel: "4.19.152", iptablesBackend: "legacy", ...lost })
const LOST = {
  network: { supported: false, missing: ["xt_TPROXY"] },
  vpnClient: { supported: false, missing: ["wireguard", "xt_TPROXY", "xt_owner"] },
  gateway: { supported: false, missing: ["xt_TPROXY", "xt_owner"] },
}
/** Runs `script` with both daemons' hosts able to do `capabilities` alone, then everything again. */
async function onHost(capabilities, script) {
  const can = (caps) => { for (const d of Object.values(daemons)) d.setCapabilities(caps) }
  can(capabilities)
  try { await script() } finally { can(ALL_CAPABILITIES) }
}
const DIRECT = { kind: "direct" }
const NEW = { "If-None-Match": "*" }
const SMART_DNS = { kind: "smartDns", interfaces: ["br0"], allow: [] }
/** Both refuse alike, naming `detail` and in the same words. */
const unsupported = (answers, detail, label) => {
  for (const [who, { json }] of Object.entries(answers)) assert.deepEqual([json.kind, json.reason, json.detail], ["unsupported", "unsupported", detail], `${label} (${who})`)
  assert.equal(answers.fake.json.message, answers.real.json.message, label)
}

contract("host capabilities: both daemons expose capabilities and refuse unsupported connection kinds while allowing Proxy and Port forward", async (step) => {
  const capabilities = restricted({ ...LOST, base: { supported: false, missing: ["ip6tables"] }, policyRouting: { supported: false, indeterminate: true, missing: ["ip rule: timed out"] } })
  await onHost(capabilities, async () => {
    const view = await step({ path: "api/state" }, { status: 200, schema: View })
    for (const [who, { json }] of Object.entries(view)) assert.deepEqual(json.host.capabilities, capabilities, `${who}: exposed capabilities`)
    unsupported(await step(write("api/slots/cap-net", "cap-net", { body: { name: "Cap Net", exit: DIRECT, ingress: SMART_DNS }, headers: NEW }), { status: 422 }), "xt_TPROXY", "Network")
    unsupported(await step(write("api/slots/cap-vpn", "cap-vpn", { body: { name: "Cap VPN", exit: DIRECT, ingress: VPN_CLIENT }, headers: NEW }), { status: 422 }), "wireguard, xt_TPROXY, xt_owner", "VPN Client")
    unsupported(await step(write("api/slots/gateway", "cap-gw", { body: { enabled: true, exit: DIRECT }, headers: NEW }), { status: 422 }), "xt_TPROXY, xt_owner", "UniFi OS")

    await step(write("api/slots/cap-proxy", "cap-proxy", {
      body: { name: "Cap Proxy", exit: DIRECT, ingress: { kind: "proxy", interfaces: ["br0"], port: 1088, allow: [], username: "", udp: false } }, headers: NEW,
    }), { status: 200, schema: SlotView })
    await step(write("api/slots/cap-fwd", "cap-fwd", {
      body: { name: "Cap Forward", exit: DIRECT, ingress: { kind: "forward", interfaces: ["br0"], port: 8448, allow: [], network: "tcp", target: "example.com", targetPort: 443 } }, headers: NEW,
    }), { status: 200, schema: SlotView })
    await step({ method: "DELETE", path: "api/slots/cap-proxy", key: "cap-proxy-del" }, { status: 200 })
    await step({ method: "DELETE", path: "api/slots/cap-fwd", key: "cap-fwd-del" }, { status: 200 })
  })
})

contract("host capabilities: a probe that couldn't tell refuses nothing", async (step) => {
  const unsure = { supported: false, indeterminate: true, missing: ["modprobe: timed out"] }
  await onHost(restricted({ network: unsure, vpnClient: unsure, gateway: unsure }), async () => {
    const view = await step(write("api/slots/unsure-net", "unsure-net", { body: { name: "Unsure Net", exit: DIRECT, ingress: SMART_DNS }, headers: NEW }), { status: 200, schema: SlotView })
    for (const [who, { json }] of Object.entries(view)) assert.notEqual(json.runtime.errorCode, "unsupported", who)
    await step(write("api/slots/unsure-vpn", "unsure-vpn", { body: { name: "Unsure VPN", exit: DIRECT, ingress: VPN_CLIENT }, headers: NEW }), { status: 200, schema: SlotView })
    await step(write("api/slots/gateway", "unsure-gw", { body: { enabled: true, exit: DIRECT }, headers: NEW }), { status: 200, schema: GatewayView })
  })
})

contract("a saved slot the host can't run stays, closed, and takes a rename, a delete or Turn off alone", async (step) => {
  const at = (version) => ({ "If-Match": `"${version}"` })
  await step(write("api/slots/lan", "un-lan", { body: { name: "Home LAN", exit: { kind: "group", group: "all-aurora" }, ingress: SMART_DNS }, headers: NEW }), { status: 200, schema: SlotView })
  await step(write("api/slots/vpn", "un-vpn", { body: { name: "Office", exit: DIRECT, ingress: VPN_CLIENT }, headers: NEW }), { status: 200, schema: SlotView })
  await step(write("api/slots/gateway", "un-gw", { body: { enabled: true, exit: DIRECT }, headers: NEW }), { status: 200, schema: GatewayView })
  await onHost(restricted(LOST), async () => {
    const view = await step({ path: "api/state" }, { status: 200, schema: View })
    const closed = (who, id) => {
      const { runtime: { networkId: _own, ...runtime }, appliedServer, smartDns } = view[who].json.slots.find((slot) => slot.id === id)
      return { runtime, appliedServer, smartDns }
    }
    for (const id of ["lan", "vpn", "gateway"]) {
      assert.deepEqual(closed("fake", id), closed("real", id), `${id}: the two daemons differ`)
      assert.deepEqual(closed("real", id).runtime, { phase: "closed", applied: { kind: "down", reason: "unselected" }, networkEstablished: false, errorCode: "unsupported" }, id)
    }

    const exits = setExit({ kind: "block" })
    unsupported(await step(write("api/slots/lan", "un-lan-exit", { body: exits, headers: at(1) }), { status: 422 }), "xt_TPROXY", "Network's Exit")
    unsupported(await step(write("api/slots/lan", "un-lan-in", { body: { kind: "setIngress", ingress: { ...SMART_DNS, allow: ["192.168.1.9"] } }, headers: at(1) }), { status: 422 }), "xt_TPROXY", "Network's settings")
    unsupported(await step(write("api/slots/vpn", "un-vpn-exit", { body: exits, headers: at(1) }), { status: 422 }), "wireguard, xt_TPROXY, xt_owner", "a VPN Client's Exit")
    unsupported(await step(write("api/slots/vpn", "un-vpn-keep", { body: { kind: "keep" }, headers: at(1) }), { status: 422 }), "wireguard, xt_TPROXY, xt_owner", "a VPN Client's Keep")
    await step(write("api/slots/vpn", "un-vpn-stale", { body: exits, headers: at(9) }), { status: 412, kind: "staleRevision" })
    unsupported(await step(write("api/slots/gateway", "un-gw-scope", { body: { enabled: true, scope: { protect: true, drive: false, access: false, talk: false, connect: false } }, headers: at(1) }), { status: 422 }), "xt_TPROXY, xt_owner", "UniFi OS's apps")
    unsupported(await step({ method: "PATCH", path: "api/slots/gateway", key: "un-gw-exit", body: setExit({ kind: "group", group: "all-aurora" }), headers: at(1) }, { status: 422 }), "xt_TPROXY, xt_owner", "UniFi OS's Exit")

    for (const [id, name] of [["lan", "Old LAN"], ["vpn", "Old office"]]) {
      const renamed = await step(write(`api/slots/${id}`, `un-${id}-name`, { body: rename(name), headers: at(1) }), { status: 200, schema: SlotView })
      for (const [who, { json }] of Object.entries(renamed)) assert.deepEqual([json.name, json.version, json.runtime.errorCode], [name, 2, "unsupported"], `${who}: ${id} renamed`)
      await step({ method: "DELETE", path: `api/slots/${id}`, key: `un-${id}-gone` }, { status: 200 })
    }
    await step(write("api/slots/gateway", "un-gw-off", { body: { enabled: false }, headers: at(1) }), { status: 200, schema: GatewayView })
  })
})

contract("LAN client inventory uses the current API key and leaves saved settings alone", async (step) => {
  const request = { path: "api/unifi/clients" }
  const { fake, real } = await step(request, { status: 200, schema: UniFiClientsView })
  assert.deepEqual(real.json, fake.json)
  assert.ok(real.json.clients.some((c) => c.fixedIP && !c.online))
  assert.ok(real.json.clients.some((c) => !c.fixedIP && c.online))
  for (const d of Object.values(daemons)) d.set({ unifiTrouble: "noKey" })
  const missing = await step(request, { status: 409, kind: "conflict" })
  assert.equal(missing.real.json.reason, "noKey")
  await step(write("api/unifi/key", "new-network-key", { body: { key: "test-key" } }), { status: 200 })
  daemons.fake.set({ unifiClients: [] }) // The Network Application accepting the new key has no devices.
  const empty = await step(request, { status: 200, schema: UniFiClientsView })
  for (const response of Object.values(empty)) assert.deepEqual(response.json, { clients: [] })
})

contract("both daemons refuse a new VPN Client while UniFi has no key, and still allow Network", async (step) => {
  for (const d of Object.values(daemons)) d.set({ unifiTrouble: "noKey" })
  try {
    const refused = await step(write("api/slots/keyless", "key-keyless", { body: { name: "Keyless", exit: DIRECT, ingress: VPN_CLIENT }, headers: NEW }), { status: 409, kind: "conflict" })
    for (const [who, { json }] of Object.entries(refused)) {
      assert.deepEqual(json, { kind: "conflict", reason: "noKey", message: "Add a UniFi Network API key in Settings before creating a VPN Client." }, `${who}: noKey refusal`)
    }
    await step(write("api/slots/keyless-dns", "key-keyless-dns", { body: { name: "Keyless DNS", exit: DIRECT, ingress: SMART_DNS }, headers: NEW }), { status: 200, schema: SlotView })
  } finally {
    for (const d of Object.values(daemons)) d.set({ unifiTrouble: null })
  }
})
