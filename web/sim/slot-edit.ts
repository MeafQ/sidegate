// A slot's edit, the Gateway services exit's among them: as a request sends it, what it comes to, and a timed switch falling due.
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import { isoAt } from "./clock.ts"
import { decode, isObject } from "./decode.ts"
import { EXIT, isExit, sameExit } from "./exits.ts"
import { bytewise } from "./go.ts"
import { decodeIngress, NO_SCOPE, type SentIngress } from "./ingress.ts"
import { EXIT_MALFORMED, invalid, UNFORMED, unformed } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import { GATEWAY, revised, unifiNamed, type SlotSpec } from "./slot-view.ts"
import type { Exit, GatewayScope, OrRefusal, SlotRevert, SlotView } from "./types.ts"
import { refreshUsedBy } from "./usage.ts"

/** The lengths a timed switch holds for, in seconds: Go's Holds. */
export const HOLDS: readonly number[] = LIMITS.holdSeconds

/** The arms that move a slot's Exit or its timed switch. */
export type ExitEdit = { kind: "keep" } | { kind: "revertNow" } | { kind: "setExit"; exit: Exit; duration: "always" | { seconds: number } }
type SentEdit = ExitEdit | { kind: "rename"; name: string } | { kind: "setIngress"; ingress: SentIngress }
/** As Go's decodeSlotEdit: each arm of a slot's edit by its keys, spelled exactly. */
const ARMS = new Map([["rename", "kind,name"], ["setExit", "duration,exit,kind"], ["keep", "kind"], ["revertNow", "kind"], ["setIngress", "ingress,kind"]])

/** As Go's HoldDTO: "always" or {"seconds": n > 0}, n an integer as `raw` spells it. */
const readDuration = (value: unknown, raw: string): "always" | { seconds: number } | null => {
  if (value === "always") return value
  const { seconds, ...rest } = isObject(value) ? value : {}
  const spelled = !/"seconds"\s*:\s*[^,}\s]*[.eE]/.test(raw)
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0 && Object.keys(rest).length === 0 && spelled ? { seconds } : null
}
/** As Go's decodeSlotEdit: one arm with exactly its keys and no null, its Exit one it can take, as the edit, or the refusal. */
export function readSlotEdit(value: unknown, raw: string): OrRefusal<{ edit: SentEdit }> {
  if (!isObject(value) || !("kind" in value) || (value.kind !== null && typeof value.kind !== "string")) return { refusal: UNFORMED }
  if (ARMS.get(value.kind ?? "") !== Object.keys(value).toSorted().join()) return { refusal: unformed("A slot's edit is a rename, a setExit with a duration, a keep, a revertNow or a setIngress.") }
  switch (value.kind) {
    case "rename": return typeof value.name === "string" ? { edit: { kind: value.kind, name: value.name } } : { refusal: UNFORMED }
    case "setIngress": {
      const { ingress, refusal } = decodeIngress(value.ingress)
      return refusal ? { refusal } : { edit: { kind: value.kind, ingress } }
    }
    case "setExit": {
      const { exit } = value
      const duration = readDuration(value.duration, raw)
      if (exit === null || decode(EXIT, exit) === undefined || duration === null) return { refusal: UNFORMED }
      if (!isExit(exit)) return { refusal: EXIT_MALFORMED }
      if (duration !== "always" && !HOLDS.includes(duration.seconds)) return { refusal: invalid("malformed", "A timed switch holds for 1, 4 or 24 hours.") }
      return { edit: { kind: value.kind, exit, duration } }
    }
    default: return { edit: { kind: value.kind === "keep" ? "keep" : "revertNow" } }
  }
}

type OnExit = Pick<SlotView, "exit" | "revert">
/** The Exit a slot goes back to: where its timed switch returns, or the one it is on. */
const baseOf = ({ exit, revert }: OnExit) => revert?.exit ?? exit
/** As Go's SlotEdit.next: a pick of the Exit a timed switch returns to goes back there at once, whatever the hold; a pick of the Exit it
 * is on, for a hold, starts the hold again toward the same return; a switch on top of a timed one returns where the first would have;
 * and no switch is timed to return where it already is. */
export function nextExit(sim: Sim, on: OnExit, edit: ExitEdit): OnExit {
  const base = baseOf(on)
  switch (edit.kind) {
    case "keep": return { exit: on.exit, revert: null }
    case "revertNow": return { exit: base, revert: null }
    case "setExit": return {
      exit: edit.exit,
      revert: edit.duration !== "always" && !sameExit(edit.exit, base) ? { exit: base, at: isoAt(sim.clockNow() + edit.duration.seconds * 1000) } : null,
    }
  }
}
export const sameHold = (a: OnExit, b: OnExit) => sameExit(a.exit, b.exit) && JSON.stringify(a.revert) === JSON.stringify(b.revert)
/** Whether `exit` is new to a slot: one it is on, or one its timed switch returns to, needs no admission. */
export const newTo = (on: OnExit, exit: Exit) => !sameExit(exit, on.exit) && !sameExit(exit, baseOf(on))

/** A live slot's next intent at its next version. A new Exit runs as any pick does, held behind `readback` while that is held;
 * a rename, a keep and a hold started again leave its routes as they are. */
export const editSlot = (sim: Sim, existing: SlotView, intent: Pick<SlotSpec, "name" | "exit" | "ingress"> & { revert: SlotRevert | null }): SlotView => {
  const { s } = sim
  const exitChanged = !sameExit(intent.exit, existing.exit)
  const version = existing.version + 1
  const made = exitChanged ? revised(existing, version, intent, s.routes, s.catalogue)
    : { ...existing, name: intent.name, revert: intent.revert, ingress: intent.ingress ?? existing.ingress, version, ...unifiNamed(existing, intent.name) }
  const next = s.holdReadback && exitChanged
    ? { ...made, appliedServer: existing.appliedServer, pending: true, runtime: { ...made.runtime, applied: existing.runtime.applied } }
    : made
  s.slots.set(existing.id, next)
  refreshUsedBy(sim)
  return next
}

/** The apps the Gateway services exit's row takes. */
export const scopeOf = (row: SlotView): GatewayScope => (row.ingress.kind === "gateway" ? row.ingress.scope : NO_SCOPE)
/** The Gateway services slot's next intent, as a slot's edit is: a new Exit runs as any pick does, a keep or a new scope leaves
 * its routes as they are. */
export const editGateway = (sim: Sim, existing: SlotView, { exit, revert, scope = scopeOf(existing) }: OnExit & { scope?: GatewayScope }) => {
  const { s } = sim
  const version = existing.version + 1
  const ingress = { kind: "gateway" as const, scope }
  s.gateway.row = !sameExit(exit, existing.exit)
    ? revised(existing, version, { name: existing.name, exit, revert, ingress }, s.routes, s.catalogue)
    : { ...existing, revert, ingress, version }
  refreshUsedBy(sim)
}

/** As Go's expireDue: every live slot whose timed switch has fallen due goes back to the Exit it returns to, each in a commit of
 * its own in ID order, with its event. */
export const expireDue = (sim: Sim) => {
  const { s } = sim
  const isDue = ({ revert }: SlotView) => revert !== null && sim.clockNow() >= Date.parse(revert.at)
  for (const slot of [...s.slots.values()].filter(isDue).toSorted((a, b) => bytewise(a.id, b.id))) {
    editSlot(sim, slot, { name: slot.name, exit: baseOf(slot), revert: null })
    sim.emit("slot", { slot: slot.id })
  }
  const { row } = s.gateway
  if (row && isDue(row)) {
    editGateway(sim, row, { exit: baseOf(row), revert: null })
    sim.emit("slot", { slot: GATEWAY })
  }
}
