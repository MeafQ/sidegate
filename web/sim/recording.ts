// The traffic recorder, as internal/daemon/recording.go: a tab's token, the session's freeze and expiry, and its rows; and Close active
// sessions.
import { ipv4Bits } from "../shared/ipv4.ts"
import { isoAt } from "./clock.ts"
import { soleString } from "./decode.ts"
import { on, type Endpoint, type Exchange, type Handler } from "./exchange.ts"
import { bytewise } from "./go.ts"
import { isListener, isSmartDns } from "./ingress.ts"
import { badQuery, conflict, SLOT_GONE, UNAVAILABLE, UNFORMED } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import { GATEWAY } from "./slot-view.ts"
import type { CloseFlowsView, Hit, OpenFlow, OrRefusal, RecordingRow, RecordingSession, RecordingView, State } from "./types.ts"

const LIMIT = 4096
const LASTS_MS = 10 * 60_000
const HEARTBEAT_MS = 30_000
const RETENTION_MS = 60_000
const BUSY = conflict("busy", "Another recording is in use.")
const STALE = conflict("stale", "The recording has changed.")

const empty = (s: State, state: "idle" | "busy"): RecordingView => ({
  state, generation: "", scope: "", startedAt: null, stoppedAt: null, expiresAt: null, tcpAvailable: false, tcpDestroyAvailable: s.tcpDestroyAvailable,
  interrupted: false, capped: false, expired: false, dropped: 0, limit: LIMIT, items: [],
})
/** The token's owner, or null for one missing, repeated, or outside 16 to 128 printable ASCII characters. */
const ownerOf = ({ req }: Exchange) => {
  const token = req.headers["x-sidegate-record"]
  return typeof token === "string" && /^[\x21-\x7e]{16,128}$/.test(token) ? token : null
}
/** A slot of the view's, the Gateway services exit's among them while it is on. */
const liveSlot = (s: State, id: string) => s.slots.get(id) ?? (id === GATEWAY ? s.gateway.row : null)
const isLan = (s: State, id: string) => {
  const ingress = s.slots.get(id)?.ingress
  return ingress !== undefined && (isListener(ingress) || isSmartDns(ingress))
}
const keyOf = (s: State, { slot, clientIP = "", network = "tcp", destination, originalDestination = "", byAddress = false }: Hit) =>
  `${slot}\n${clientIP}\n${network}\n${destination}\n${s.slots.get(slot)?.ingress.kind === "smartDns" ? `${originalDestination}\n${byAddress}` : ""}`

/** The row of a hit's connection, a new one's first, or null once the recording is full. */
const rowOf = (sim: Sim, session: RecordingSession, hit: Hit, at: string) => {
  const key = keyOf(sim.s, hit)
  const held = session.rows.get(key)
  if (held) return held
  if (session.capped) return null
  const { slot, clientIP = "", network = "tcp", destination, byAddress = false } = hit
  const row: RecordingRow = { id: String(++sim.lastRow), slot, clientIP, network, destination, originalDestination: "", byAddress, protocol: "", lastRoute: null, lastRule: null, lastExit: null, firstSeenAt: at, lastSeenAt: at, hits: 0, openFlows: null, up: null, down: null, decided: 0 }
  session.rows.set(key, row)
  session.capped = session.rows.size >= LIMIT
  return row
}
/** One route decision or LAN meter open, as the core's webhook or a listener reports it: from the LAN device at `clientIP`, which
 * UniFi names `clientName` when given. UniFi OS's own traffic has no LAN client. */
export const recordEvent = (sim: Sim, session: RecordingSession, hit: Hit) => {
  const { s } = sim
  const { slot, clientName, originalDestination = "", protocol = "", rule = null, exit = null, at = sim.clockNow(), up = 0, down = 0 } = hit
  if (session.state !== "recording" || session.capped || (session.scope !== "" && session.scope !== slot)) return
  const clientIP = slot === GATEWAY ? "" : hit.clientIP ?? ""
  if (clientIP !== "" && clientName !== undefined) session.names.set(clientIP, clientName)
  const when = isoAt(at)
  const row = rowOf(sim, session, { ...hit, clientIP }, when)
  if (!row) return
  if (at > Date.parse(row.lastSeenAt)) row.lastSeenAt = when
  row.hits++
  /* What Network routing blocks never opens a meter, whether a name, TCP or UDP. */
  if (isLan(s, slot) && !(s.slots.get(slot)?.ingress.kind === "smartDns" && exit?.kind === "block")) {
    row.up = (row.up ?? 0) + up
    row.down = (row.down ?? 0) + down
  }
  if (at < row.decided) return
  const chosen = liveSlot(s, slot)?.exit
  Object.assign(row, { decided: at, protocol, originalDestination, lastRoute: chosen?.kind === "route" ? chosen.route : null, lastRule: rule, lastExit: exit } satisfies Partial<RecordingRow>)
}
/** Plays the recorder's script into the recording up to `at`. */
const simulate = (sim: Sim, session: RecordingSession, at: number) => {
  const script = sim.s.recorder.simulate
  const elapsed = at - session.started
  if (!script || elapsed <= session.simulated) return
  for (const { at: first, every, ...hit } of script) {
    for (let k = session.simulated < first ? 0 : Math.floor((session.simulated - first) / every) + 1; first + k * every <= elapsed; k++) {
      recordEvent(sim, session, { ...hit, at: session.started + first + k * every })
    }
  }
  session.simulated = elapsed
}
/** A sample of open flows: the open counts of rows a hit made. A flow open before Record adds no row and moves no time. A LAN
 * flow counts on its client's row; a transparent one by its address alone, so one several clients' rows share counts on none. */
const sample = (s: State, session: RecordingSession) => {
  const byAddress = new Map<string, RecordingRow>()
  const ambiguous = new Set<RecordingRow>()
  const addressKey = ({ slot, network, destination }: Hit) => keyOf(s, { slot, network, destination })
  for (const row of session.rows.values()) {
    if (isLan(s, row.slot) || row.network !== "tcp") continue
    const key = addressKey({ slot: row.slot, network: row.network, destination: row.destination })
    const prev = byAddress.get(key)
    if (prev) ambiguous.add(prev).add(row)
    byAddress.set(key, row)
  }
  const open = new Map<RecordingRow, number>()
  for (const f of s.activity.items) {
    if (session.scope !== "" && f.slot !== session.scope) continue
    const row = isLan(s, f.slot) ? session.rows.get(keyOf(s, f)) : byAddress.get(addressKey(f))
    if (row) open.set(row, (open.get(row) ?? 0) + f.flows)
  }
  session.tcpAvailable = s.activity.tcpAvailable
  for (const row of session.rows.values()) {
    const told = (isLan(s, row.slot) && row.up !== null) || (row.network === "tcp" && session.tcpAvailable && !ambiguous.has(row))
    row.openFlows = told ? (open.get(row) ?? 0) : null
  }
}
const freeze = (sim: Sim, session: RecordingSession, at: number) => {
  if (session.state === "stopped") return
  if (!session.interrupted) {
    simulate(sim, session, at)
    sample(sim.s, session)
  }
  session.state = "stopped"
  session.stoppedAt = isoAt(at)
  session.keepUntil = at + RETENTION_MS
}
/** The session as it stands at `at`: gone once its tab is, and stopped once something stops it. */
const advance = (sim: Sim, at: number): RecordingSession | null => {
  const { recorder } = sim.s
  const { session } = recorder
  if (!session) return null
  if (at >= session.keepUntil) return (recorder.session = null)
  if (session.state === "stopped") return session
  simulate(sim, session, at)
  session.expired = !session.capped && !session.interrupted && at >= Date.parse(session.expiresAt)
  if (session.capped || session.interrupted || session.expired) freeze(sim, session, at)
  return session
}
const snapshot = (s: State, session: RecordingSession): RecordingView => {
  const items = [...session.rows.values()]
    .map(({ decided: _decided, ...row }) => ({ ...row, clientName: row.clientIP === "" || s.unifiTrouble === "noKey" ? "" : session.names.get(row.clientIP) ?? "" }))
    .toSorted((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) || bytewise(a.slot, b.slot) || bytewise(a.network, b.network) || bytewise(a.destination, b.destination)
      || bytewise(a.clientIP, b.clientIP) || bytewise(a.originalDestination, b.originalDestination) || Number(a.id) - Number(b.id))
  const { state, generation, scope, startedAt, stoppedAt, expiresAt, tcpAvailable, interrupted, capped, expired, dropped } = session
  return { state, generation, scope, startedAt, stoppedAt, expiresAt, tcpAvailable, tcpDestroyAvailable: s.tcpDestroyAvailable, interrupted, capped, expired, dropped, limit: LIMIT, items }
}
const newGeneration = (s: State) => `GEN${String(++s.recorder.generations).padStart(13, "0")}`
/** A new session for `owner` over `scope`, empty until its first hit. */
export const openRecording = ({ s }: Sim, owner: string, scope: string, at: number): RecordingSession => {
  const session: RecordingSession = {
    owner, state: "recording", generation: newGeneration(s), scope, started: at, simulated: 0, startedAt: isoAt(at), stoppedAt: null, expiresAt: isoAt(at + LASTS_MS),
    tcpAvailable: false, interrupted: false, capped: false, expired: false, dropped: 0, rows: new Map(), names: new Map(), keepUntil: at + HEARTBEAT_MS,
  }
  sample(s, session)
  s.recorder.session = session
  return session
}

const read: Handler = (sim, r) => {
  const { s } = sim
  const at = sim.clockNow()
  const session = advance(sim, at)
  if (!session) return r.json<RecordingView>(200, empty(s, "idle"))
  if (ownerOf(r) !== session.owner) return r.json<RecordingView>(200, empty(s, "busy"))
  session.keepUntil = at + (session.state === "stopped" ? RETENTION_MS : HEARTBEAT_MS)
  if (session.state === "recording") sample(s, session)
  r.json<RecordingView>(200, snapshot(s, session))
}
const start: Handler = (sim, r) => {
  const { s } = sim
  const owner = ownerOf(r)
  const scope = soleString(r.value(), "slot")
  if (!owner || scope === undefined) return r.fail(UNFORMED)
  if (scope !== "" && !liveSlot(s, scope)) return r.fail(badQuery("Unknown connection."))
  const at = sim.clockNow()
  const session = advance(sim, at)
  if (session && (session.owner !== owner || session.state === "recording")) return r.fail(BUSY)
  s.recorder.session = null
  if (!s.recorder.arms) return r.fail(UNAVAILABLE)
  r.json<RecordingView>(200, snapshot(s, openRecording(sim, owner, scope, at)))
}
/** The session a Stop or a Clear names by its generation, its tab's own, or the refusal. */
const named = (sim: Sim, r: Exchange, at: number): OrRefusal<{ session: RecordingSession }> => {
  const owner = ownerOf(r)
  const generation = soleString(r.value(), "generation")
  if (!owner || !generation) return { refusal: UNFORMED }
  const session = advance(sim, at)
  if (session && session.owner !== owner) return { refusal: BUSY }
  return session?.generation === generation ? { session } : { refusal: STALE }
}
const stop: Handler = (sim, r) => {
  const at = sim.clockNow()
  const { session, refusal } = named(sim, r, at)
  if (refusal) return r.fail(refusal)
  freeze(sim, session, at)
  session.keepUntil = at + RETENTION_MS
  r.json<RecordingView>(200, snapshot(sim.s, session))
}
const clear: Handler = (sim, r) => {
  const { s } = sim
  const { session, refusal } = named(sim, r, sim.clockNow())
  if (refusal) return r.fail(refusal)
  if (session.state === "stopped") {
    s.recorder.session = null
    return r.json<RecordingView>(200, empty(s, "idle"))
  }
  Object.assign(session, { generation: newGeneration(s), rows: new Map(), dropped: 0 } satisfies Partial<RecordingSession>)
  r.json<RecordingView>(200, snapshot(s, session))
}
const end: Handler = (sim, r) => {
  const { s } = sim
  const owner = ownerOf(r)
  if (!owner) return r.fail(UNFORMED)
  const session = advance(sim, sim.clockNow())
  if (session && session.owner !== owner) return r.fail(BUSY)
  s.recorder.session = null
  r.json<RecordingView>(200, empty(s, "idle"))
}

/** As Go's closeFlows: the body's one optional clientIP, then UniFi OS's that takes none, then the slot. Closes the open flows
 * the sample counts and leaves a recording running. */
const closeFlows: Handler = ({ s }, r, id) => {
  const value = r.value()
  const clientIP = soleString(value, "clientIP")
  const repeated = (r.body.match(/"clientIP"\s*:/g) ?? []).length > 1
  if (clientIP === undefined || repeated || (clientIP === "" && Object.keys(value as object).length > 0)) return r.fail(UNFORMED)
  if (clientIP !== "" && (ipv4Bits(clientIP) === null || clientIP === "0.0.0.0" || clientIP.startsWith("127."))) return r.fail(badQuery("Use the client's IPv4 address."))
  if (id === GATEWAY && clientIP !== "") return r.fail(badQuery("UniFi OS traffic has no LAN client."))
  if (!liveSlot(s, id)) return r.fail(SLOT_GONE)
  s.closedFlows.push({ slot: id, clientIP })
  const lan = isLan(s, id)
  const destroy = s.tcpDestroyAvailable
  const closes = (f: OpenFlow) => f.slot === id && (clientIP === "" || f.clientIP === clientIP) && (lan || (f.network === "tcp" && destroy) || (clientIP === "" && f.network === "udp"))
  const closed = s.activity.items.filter(closes)
  s.activity.items = s.activity.items.filter((f) => !closes(f))
  const count = (flows: OpenFlow[]) => flows.reduce((n, f) => n + f.flows, 0)
  r.json<CloseFlowsView>(200, lan ? { tcpClosed: 0, tcpSkipped: 0, tcpSupported: true, udpReset: false, lanClosed: count(closed) }
    : { tcpClosed: count(closed.filter((f) => f.network === "tcp")), tcpSkipped: 0, tcpSupported: destroy, udpReset: clientIP === "", lanClosed: 0 }, { "Cache-Control": "no-store" })
}

export const RECORDING: Endpoint[] = [
  on("GET", "api/activity/recording", read), on("POST", "api/activity/recording/start", start), on("POST", "api/activity/recording/stop", stop),
  on("POST", "api/activity/recording/clear", clear), on("POST", "api/activity/recording/end", end), on("POST", "api/slots/:id/close-flows", closeFlows),
]
