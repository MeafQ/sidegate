// api/slots/{id}: a connection made, edited and deleted.
import { decode, isObject } from "./decode.ts"
import { deleteRefused, on, precondition, preconditionMissing, type Endpoint, type Exchange, type Handler } from "./exchange.ts"
import { EXIT, isExit, UNSELECTED } from "./exits.ts"
import { nameKey } from "./go.ts"
import { unsupportedRefusal } from "./host.ts"
import { decodeIngress, ingressChange, type SentIngress } from "./ingress.ts"
import { forgetBridges, keepPassword, prepareLan, slotIdRefusal, slotOut } from "./lan.ts"
import { EXIT_MALFORMED, invalid, KEY_REFUSED, NAME_TAKEN, nameRefusal, NOT_ANSWERING, refuse, SLOT_GONE, UNFORMED } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import { editSlot, newTo, nextExit, readSlotEdit, sameHold } from "./slot-edit.ts"
import { slotView } from "./slot-view.ts"
import type { Ingress, LanIngress, OrRefusal, Refusal, SlotView, State } from "./types.ts"
import { NO_KEY } from "./unifi.ts"
import { exitRefusal, onVpn, refreshUsedBy } from "./usage.ts"

const CLIENTS_FULL = refuse(409, "capacity", "clientsFull", "Every VPN Client UniFi allows is in use.")

/** As Go's nameTaken: what refuses a slot's new name another slot or a VPN Client made in UniFi has, or null. */
const nameTaken = (s: State, id: string, name: string) =>
  ([...[...s.slots.values()].filter((slot) => slot.id !== id), ...s.vpnClients.foreign].some((other) => nameKey(other.name) === nameKey(name)) ? NAME_TAKEN : null)
const clientsFull = ({ vpnClients: { known, foreign, limit }, slots }: State) =>
  known && foreign.length + [...slots.values()].filter((slot) => slot.ingress.kind === "vpnClient").length >= limit

/** As Go's SlotInputDTO: an ingress left out or null is one of no kind. */
const readInput = (value: unknown): OrRefusal<{ name: string; exit: unknown; ingress: SentIngress }> => {
  const { ingress: sent = null, ...rest } = isObject(value) ? value : {}
  const { ingress, refusal } = sent === null ? { ingress: {} } : decodeIngress(sent)
  const decoded = decode({ name: "string", exit: EXIT }, value === null || isObject(value) ? rest : value)
  /* The Exit as sent: Go's decode fills a field left out with its zero, which no Exit's arm admits. */
  return refusal || !decoded ? { refusal: UNFORMED } : { name: decoded.name, exit: rest.exit, ingress }
}
const createSlot = (sim: Sim, r: Exchange, id: string) => {
  const { s } = sim
  const { name, exit, ingress: sent, refusal: unread } = readInput(r.value())
  if (unread) return r.fail(unread)
  if (!isExit(exit)) return r.fail(EXIT_MALFORMED)
  const misnamed = nameRefusal(name)
  if (misnamed) return r.fail(misnamed)
  const change = ingressChange(sent, false)
  if (change.refusal) return r.fail(change.refusal)
  const { ingress } = change
  const refusal = slotIdRefusal(id) ?? precondition(r, s.slots.get(id), "slotGone") ?? nameTaken(s, id, name) ?? exitRefusal(s, exit)
    ?? unsupportedRefusal(s.gateway.capabilities, ingress.kind)
    ?? (ingress.kind !== "vpnClient" ? null : s.unifiTrouble === "noKey" ? NO_KEY : clientsFull(s) ? CLIENTS_FULL : null)
  if (refusal) return r.fail(refusal)
  const listener: OrRefusal<{ ingress: Ingress; password: string | null }> = ingress.kind === "vpnClient" ? { ingress, password: null } : prepareLan(s, id, undefined, { ...change, ingress })
  if (listener.refusal) return r.fail(listener.refusal)
  const next = slotView(id, (s.deletedAt.get(id) ?? 0) + 1, { name: name.trim(), exit, ingress: listener.ingress }, s.routes, s.catalogue)
  keepPassword(s, id, listener.password)
  s.slots.set(id, next)
  refreshUsedBy(sim)
  sim.emit("slot", { slot: id })
  /* As Go's: the write answers before policy elects, so a slot coming onto the VPN reads checking in its answer. */
  r.json<SlotView>(200, slotOut(s, onVpn(s, exit) ? { ...next, status: "checking", server: null, appliedServer: null, runtime: { ...next.runtime, applied: UNSELECTED } } : next))
}

/** As Go's EditSlot.perform: a setIngress changes how a listener listens, never its kind, and one that changes nothing keeps the
 * version. The slot as it leaves it, or the refusal. */
const setIngress = (sim: Sim, existing: SlotView, sent: SentIngress): OrRefusal<{ slot: SlotView }> => {
  const { s } = sim
  const change = ingressChange(sent, true)
  if (change.refusal) return { refusal: change.refusal }
  const { ingress } = change
  if (existing.ingress.kind !== ingress.kind || ingress.kind === "vpnClient") return { refusal: invalid("malformed", "A slot keeps its ingress type.") }
  const listener = prepareLan(s, existing.id, existing.ingress as LanIngress, { ...change, ingress })
  if (listener.refusal) return { refusal: listener.refusal }
  if (!listener.changed) return { slot: existing }
  keepPassword(s, existing.id, listener.password)
  forgetBridges(s, existing.id, listener.ingress.interfaces)
  return { slot: editSlot(sim, existing, { ...existing, ingress: listener.ingress }) }
}
const putSlot: Handler = (sim, r, id) => {
  const { s } = sim
  const existing = s.slots.get(id)
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  if (r.creates) return createSlot(sim, r, id)
  const { edit, refusal: unread } = readSlotEdit(r.value(), r.body)
  if (unread) return r.fail(unread)
  const { refusal: unusable = null } = edit.kind === "setIngress" ? ingressChange(edit.ingress, true) : { refusal: edit.kind === "rename" ? nameRefusal(edit.name) : null }
  const refusal: Refusal | null = unusable ?? slotIdRefusal(id) ?? precondition(r, existing, "slotGone")
  if (refusal) return r.fail(refusal)
  if (!existing) return r.fail(SLOT_GONE)
  /* A slot the host can't run takes a new name alone. */
  const unsupported = edit.kind === "rename" ? null : unsupportedRefusal(s.gateway.capabilities, existing.ingress.kind)
  if (unsupported) return r.fail(unsupported)
  const answer = (slot: SlotView) => {
    sim.emit("slot", { slot: id })
    r.json<SlotView>(200, slotOut(s, slot))
  }
  if (edit.kind === "setIngress") {
    const { slot, refusal: refused } = setIngress(sim, existing, edit.ingress)
    return refused ? r.fail(refused) : answer(slot)
  }
  if (edit.kind === "rename") {
    const taken = nameKey(edit.name) !== nameKey(existing.name) ? nameTaken(s, id, edit.name) : null
    if (taken) return r.fail(taken)
    const name = edit.name.trim()
    return answer(name === existing.name ? existing : editSlot(sim, existing, { ...existing, name }))
  }
  const next = nextExit(sim, existing, edit)
  if (sameHold(next, existing)) return answer(existing)
  const refusedExit = newTo(existing, next.exit) ? exitRefusal(s, next.exit) : null
  if (refusedExit) return r.fail(refusedExit)
  const slot = editSlot(sim, existing, { name: existing.name, ...next })
  answer(onVpn(s, next.exit) && !onVpn(s, existing.exit)
    ? { ...slot, status: "checking", server: null, appliedServer: existing.appliedServer, runtime: { ...slot.runtime, applied: existing.runtime.applied } }
    : slot)
}

const deleteSlot: Handler = (sim, r, id) => {
  const { s } = sim
  const existing = s.slots.get(id)
  const refused = deleteRefused(r, existing, slotIdRefusal(id))
  if (refused) return r.fail(refused)
  if (!existing) return r.fail(SLOT_GONE)
  if (existing.unifi && s.unifiTrouble === "keyRefused") return r.fail(KEY_REFUSED)
  if (existing.unifi && s.unifiTrouble === "notAnswering") return r.fail(NOT_ANSWERING)
  if (s.unifiTrouble !== "noKey" && existing.unifi?.routes.length) return r.fail(refuse(409, "referenced", "routed", "UniFi routes still point at this slot."))
  s.passwords.delete(id)
  for (const facts of [s.smartDns, s.listeners, s.ordinals]) facts.delete(id)
  forgetSlot(sim, existing)
  sim.emit("slot", { slot: id })
  r.done()
}
/** Its ID's versions carry on if it is ever created again. */
export const forgetSlot = (sim: Sim, existing: SlotView) => {
  sim.s.deletedAt.set(existing.id, existing.version)
  sim.s.slots.delete(existing.id)
  refreshUsedBy(sim)
}

export const SLOTS: Endpoint[] = [on("PUT", "api/slots/:id", putSlot), on("DELETE", "api/slots/:id", deleteSlot)]
