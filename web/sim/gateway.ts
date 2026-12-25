// The Gateway services exit, at a slot's reserved ID, and unifi-core's part in it.
import { isObject } from "./decode.ts"
import { on, preconditionMissing, type Endpoint, type Handler } from "./exchange.ts"
import { EXIT, isExit, sameExit } from "./exits.ts"
import { unsupportedRefusal } from "./host.ts"
import { NO_SCOPE, SCOPE } from "./ingress.ts"
import { slotOut } from "./lan.ts"
import { conflict, EXIT_MALFORMED, gone, invalid, stale, UNFORMED, unformed } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import { editGateway, newTo, nextExit, readSlotEdit, sameHold, scopeOf } from "./slot-edit.ts"
import { GATEWAY, gatewayRow } from "./slot-view.ts"
import type { Exit, GatewayOsStatus, GatewayScope, GatewayView, Refusal, State } from "./types.ts"
import { exitRefusal, refreshUsedBy } from "./usage.ts"

const OFF = gone("gatewayOff", "The Gateway services exit is off.")
const BLOCKED = invalid("gatewayBlock", "The Gateway services exit can't be Block: choose Direct, or turn it off.")

/** How unifi-core stands, as Go's hostInspection.osStatus: only while the exit is on, on a gateway with unifi-core.service. */
export const osStatus = ({ gateway: { row, core, placed, live } }: State): GatewayOsStatus =>
  (!row || !core ? "inactive" : !placed ? "missing" : !live ? "restartRequired" : "active")
/** A write's answer: off, its facts alone; on, its row as a SlotView less its name, its ingress, which gives its scope, and the
 * tunnel's network. */
const gatewayOut = (s: State): GatewayView => {
  const { row, available } = s.gateway
  const facts = { scope: row ? scopeOf(row) : NO_SCOPE, available, osStatus: osStatus(s) }
  if (!row) return { enabled: false, ...facts }
  const { createdAt, id, version, exit, revert, status, downReason, server, appliedServer, leavingBy, pending, runtime: { phase, applied, errorCode }, backups, rules } = slotOut(s, row)
  return { enabled: true, ...facts, createdAt, id, version, exit, revert, status, downReason, server, appliedServer, leavingBy, pending, runtime: { phase, applied, errorCode }, backups, rules }
}

/** As Go's PutGateway.perform, under the version `expected` (0 for If-None-Match: *): the refusal, or null once done, which commits
 * whether or not it changed anything. */
const perform = (sim: Sim, input: { enabled: boolean; exit: Exit | null; scope: GatewayScope | null }, expected: number): Refusal | null => {
  const { s } = sim
  const { row } = s.gateway
  if (!input.enabled) {
    if (!row) return null
    if (expected !== row.version) return stale(row.version)
    s.gateway.retired = row.version
    s.gateway.row = null
    refreshUsedBy(sim)
    return null
  }
  if (!row && expected !== 0) return OFF
  if (row && expected !== row.version) return stale(row.version)
  if (!row) {
    if (!input.exit) return invalid("malformed", "Turning the Gateway services exit on names its Exit.")
    const refused = exitRefusal(s, input.exit)
    if (refused) return refused
    s.gateway.row = gatewayRow(s.gateway.retired + 1, input.exit, input.scope ?? NO_SCOPE, {}, s.routes, s.catalogue)
    refreshUsedBy(sim)
    return null
  }
  /* An Exit named is the exit's for good: it ends a timed switch. A scope alone keeps one. */
  const next = input.exit ? { exit: input.exit, revert: null } : { exit: row.exit, revert: row.revert }
  const scope = input.scope ?? scopeOf(row)
  if (sameHold(next, row) && JSON.stringify(scope) === JSON.stringify(scopeOf(row))) return null
  const refused = !sameExit(next.exit, row.exit) ? exitRefusal(s, next.exit) : null
  if (!refused) editGateway(sim, row, { ...next, scope })
  return refused
}

/** As Go's putGateway and PutGateway, at the Gateway services slot's reserved ID: off, If-None-Match: * with its Exit, and its
 * apps or none, turns it on; on, If-Match with its version replaces its apps, its Exit (which ends a timed switch) or both, or
 * turns it off. Never Block. A write that leaves it on, on a gateway with unifi-core.service, puts unifi-core's drop-in in place
 * first, and refuses without its group. */
const putGateway: Handler = (sim, r) => {
  const { s } = sim
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  const input = r.read({ enabled: "*bool", exit: { pointer: EXIT }, scope: { pointer: SCOPE } })
  if (!input) return r.fail(UNFORMED)
  const { enabled, scope } = input
  if (enabled === null) return r.fail(unformed("enabled is true or false."))
  /* The Exit as sent: Go's decode fills a field left out with its zero, which no Exit's arm admits. */
  const value = r.value()
  const exit = input.exit && isObject(value) ? value.exit : null
  if (exit !== null && !isExit(exit)) return r.fail(EXIT_MALFORMED)
  if (exit?.kind === "block") return r.fail(BLOCKED)
  const g = s.gateway
  const unsupported = enabled ? unsupportedRefusal(g.capabilities, "gateway") : null
  if (unsupported) return r.fail(unsupported)
  const installs = enabled && g.core
  if (installs && !g.group) return r.fail(conflict("osUnavailable", "This gateway has no unifi-core group, so the Gateway services exit can't take UniFi OS."))
  const { placed } = g
  if (installs) g.placed = true
  const refusal = perform(sim, { enabled, exit, scope }, r.creates ? 0 : Number(r.req.headers["if-match"]?.replace(/"/g, "")))
  /* Whatever came of it, the drop-in goes unless the exit as it then stands is on; one put back for a write refused is the
   * gateway's read's news, which moves no revision. */
  if (!g.row) Object.assign(g, { placed: false, live: false })
  if (refusal) {
    if (g.placed !== placed) sim.announce("host")
    return r.fail(refusal)
  }
  sim.emit("slot", { slot: GATEWAY })
  r.json<GatewayView>(200, gatewayOut(s))
}

/** As Go's EditGateway: a slot's edit of the exit while it is on, never a rename or a new ingress, never to Block. */
const patchGateway: Handler = (sim, r) => {
  const { s } = sim
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  const { edit, refusal } = readSlotEdit(r.value(), r.body)
  if (refusal) return r.fail(refusal)
  /* Its apps change by a PUT: its edit takes a slot's arms but setIngress. */
  if (edit.kind === "setIngress") return r.fail(unformed("A slot's edit is a rename, a setIngress, a setExit with a duration, a keep or a revertNow."))
  if (edit.kind === "setExit" && edit.exit.kind === "block") return r.fail(BLOCKED)
  const { row, capabilities } = s.gateway
  if (!row) return r.fail(OFF)
  if (r.req.headers["if-match"] !== `"${row.version}"`) return r.fail(stale(row.version))
  const unsupported = unsupportedRefusal(capabilities, "gateway")
  if (unsupported) return r.fail(unsupported)
  if (edit.kind === "rename") return r.fail(invalid("malformed", "The Gateway services exit has no name to change."))
  const next = nextExit(sim, row, edit)
  if (next.exit.kind === "block") return r.fail(BLOCKED)
  if (!sameHold(next, row)) {
    const refusedExit = newTo(row, next.exit) ? exitRefusal(s, next.exit) : null
    if (refusedExit) return r.fail(refusedExit)
    editGateway(sim, row, next)
  }
  sim.emit("slot", { slot: GATEWAY })
  r.json<GatewayView>(200, gatewayOut(s))
}

/** As Go's restartOS: unifi-core restarts into its group while the exit takes it and the drop-in is in place. */
const restartOs: Handler = (sim, r) => {
  const g = sim.s.gateway
  if (!g.row || !g.core) return r.fail(conflict("osTierOff", "The Gateway services exit doesn't take UniFi OS."))
  if (!g.placed) return r.fail(conflict("dropInMissing", "unifi-core's drop-in isn't in place and loaded. Re-apply Gateway services to put it back."))
  g.live = true
  g.restarts++
  sim.emit("host")
  r.done(202)
}

export const GATEWAY_SERVICES: Endpoint[] = [on("PUT", `api/slots/${GATEWAY}`, putGateway), on("PATCH", `api/slots/${GATEWAY}`, patchGateway), on("POST", "api/host/restart-os", restartOs)]
