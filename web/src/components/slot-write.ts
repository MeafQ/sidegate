/* A slot's one write as its tile, a listener's settings and a delete dialog's blocker row press it, and the Gateway services exit's
 * Exit, its PATCH at its own address. Every edit is one arm of SlotEdit over the version the page shows. */
import { NAME_REFUSALS } from "@/components/name-edit"
import { routeOf } from "@/components/route-line"
import { actions, type GatewayWay, type SlotWay } from "@/lib/api"
import { holdWords, time } from "@/lib/format"
import { t } from "@/lib/i18n"
import { useView } from "@/lib/queries"
import type { Exit, GatewayEdit, HoldSeconds, ServerView, SlotEdit, SlotView, View } from "@/lib/schema"
import { exitWords, gatewayOf, ingressWords, sameExit, type GatewayOn } from "@/lib/slots"
import { isPending, noAnswer, useControl, useControlOwningNoAnswer } from "@/lib/use-write"
import type { PressHow, Refusal } from "@/lib/write"

/** The reasons the daemon refuses a picked Exit for (`admitExit` in internal/daemon/commands.go): each is about the Exit, not the slot. */
const EXIT_REFUSALS: ReadonlySet<string> = new Set(["groupGone", "groupEmpty", "sourceGone", "sourceEmpty", "routeGone", "builtInEmpty", "serverGone", "smartDnsRoute"])

/** What a refusal of `exit` names when it is the Exit's own: the Exit and its page. Any other is about the slot. */
export const refusedExit = (reason: string, exit: Exit, view: View | undefined, servers: Map<ServerView["id"], ServerView>) =>
  EXIT_REFUSALS.has(reason) ? { what: exitWords(exit, view?.groups ?? [], view?.sources ?? [], servers, view?.routes), open: routeOf(exit) } : undefined

/** What of a slot is out on its one control: its name, its Exit (a pick, a Keep or a Revert now), a listener's settings, or its
 * delete; null while nothing is. */
export type SlotOut = "name" | "exit" | "settings" | "remove" | null

/** The name and Exit `edit` leaves `slot` on, as the tile shows them while it is out. */
function editedOf(slot: SlotView, edit: GatewayEdit | null): { name: string; exit: Exit } {
  const stored = { name: slot.name, exit: slot.exit }
  if (!edit) return stored
  switch (edit.kind) {
    case "rename": return { ...stored, name: edit.name }
    case "setExit": case "tryExit": return { ...stored, exit: edit.exit }
    case "keep": case "setIngress": return stored
    case "revertNow": return { ...stored, exit: slot.revert?.exit ?? slot.exit }
  }
}

/** A slot's Exit as a conflict names it: with its timed switch's way back, when it has one. */
const heldWords = (slot: SlotView, words: (exit: Exit) => string) =>
  slot.revert === null ? words(slot.exit) : t("slots.backToAt", { current: words(slot.exit), back: words(slot.revert.exit), time: time(slot.revert.at) })

/** What the reader's edit asked for, as a conflict names it: a name, an Exit for good or for a while, a Keep or a Revert now, or a
 * listener's settings. */
function editWords(edit: GatewayEdit, slot: SlotView, words: (exit: Exit) => string): string {
  switch (edit.kind) {
    case "rename": return edit.name
    case "setExit": return edit.duration === "always" ? words(edit.exit) : t("slots.forDuration", { exit: words(edit.exit), duration: holdWords(edit.duration.seconds) })
    case "keep": return t("delete.keepCurrent", { exit: words(slot.exit) })
    case "revertNow": return t("slots.backTo", { exit: words(slot.revert?.exit ?? slot.exit) })
    case "setIngress": return ingressWords(edit.ingress)
    case "tryExit": return t("trial.forExit", { exit: words(edit.exit) })
  }
}

/** What an edit of an Exit's owner presses: one edit of what the page shows, `slot`, at its version. A conflict names what is stored
 * now, read by `stored`, and what the reader asked for. Keep mine sends a rename or a pick again; a Keep or a Revert now was of the
 * switch the reader saw, so Keep mine puts it on that Exit for good, whatever happened since. */
function editPress<E extends GatewayEdit>(write: { press: (edit: E, how: Omit<PressHow<E>, "way">) => void }, slot: SlotView, servers: Map<ServerView["id"], ServerView>, view: View | undefined, stored: (data: View) => SlotView | null, inDialog: boolean) {
  return (edit: E, shows?: (refusal: Refusal) => boolean) => write.press(edit, {
    what: slot.name,
    shows,
    precondition: { kind: "replace", revision: slot.version },
    refused: (refusal) => (edit.kind === "setExit" || edit.kind === "tryExit" ? refusedExit(refusal.reason, edit.exit, view, servers) : undefined),
    conflict: (data) => {
      const { groups, sources, routes } = data as View
      const now = stored(data as View)
      if (!now) return null
      if (edit.kind === "keep" && now.revert === null && sameExit(now.exit, slot.exit)) return { kind: "agreed" }
      /* A trial's Revert now that its own end beat, and a trial whose no answer had landed, are what was asked. */
      if (edit.kind === "revertNow" && slot.revert?.trial && now.revert === null && sameExit(now.exit, slot.revert.exit)) return { kind: "agreed" }
      if (edit.kind === "tryExit" && now.revert?.trial && sameExit(now.exit, edit.exit) && sameExit(now.revert.exit, slot.exit)) return { kind: "agreed" }
      const words = (exit: Exit) => exitWords(exit, groups, sources, servers, routes)
      if (inDialog) return { kind: "form", stored: now.name !== slot.name ? now.name : heldWords(now, words) }
      /* A trial decision belongs to one version. Never offer to reapply it to a later trial, or as a permanent pick. */
      if (slot.revert?.trial || now.revert?.trial || edit.kind === "tryExit") return undefined
      const ended = edit.kind === "keep" || edit.kind === "revertNow"
      const again = (ended ? { kind: "setExit", exit: editedOf(slot, edit).exit, duration: "always" } : edit) as E
      return {
        kind: "control",
        theirs: edit.kind === "rename" ? now.name : heldWords(now, words),
        mine: editWords(edit, slot, words),
        again: { pressed: again, precondition: { kind: "replace", revision: now.version } },
      }
    },
  })
}

/** An Exit's picks, for good or for a while, and its timed switch's Keep and Revert now, as `press` sends them. */
const exitEdits = (press: (edit: SlotEdit) => void) => ({
  pick: (exit: Exit) => press({ kind: "setExit", exit, duration: "always" }),
  pickTimed: (exit: Exit, seconds: HoldSeconds) => press({ kind: "setExit", exit, duration: { seconds } }),
  keep: () => press({ kind: "keep" }),
  revertNow: () => press({ kind: "revertNow" }),
})

/** What of a slot a write out on its control is: its delete sends no edit. */
const outOf = (sent: SlotEdit | null): Exclude<SlotOut, null> => (!sent ? "remove" : sent.kind === "rename" ? "name" : sent.kind === "setIngress" ? "settings" : "exit")

/** A slot's one write, its PUT, as its tile and a delete dialog's blocker row press it, each a way of its own: one edit of the slot as
 * the page shows it. */
export function useSlotWrite(slot: SlotView, servers: Map<ServerView["id"], ServerView>, way: Extract<SlotWay, "tile" | "repoint">, inDialog = false) {
  const write = useControl(actions.slot(slot.id), way)
  const view = useView().data
  const press = editPress(write, slot, servers, view, (data) => data.slots.find((s) => s.id === slot.id) ?? null, inDialog)
  const pending = isPending(write.phase)
  const out: SlotOut = pending ? outOf(write.sent) : null
  return {
    shown: editedOf(slot, pending ? write.sent : null),
    pending,
    out,
    refusal: write.refusal,
    ...exitEdits(press),
    /* A refused name is its field's to draw while `draws` says the field can, and otherwise its toast's. */
    rename: (name: string, draws: () => boolean) => press({ kind: "rename", name }, (refusal) => NAME_REFUSALS.has(refusal.reason) && draws()),
  }
}

/** The Gateway services exit's Exit, its PATCH, as its tile and a delete dialog's blocker row press it: a slot's edit but a rename,
 * on the exit's one control, which its apps' boxes and Turn off share. Only an edit out of these is the Exit's: an app's box leaves
 * the Exit as it is. */
export function useGatewayWrite(gateway: GatewayOn, servers: Map<ServerView["id"], ServerView>, way: Extract<GatewayWay, "tile" | "repoint">, inDialog = false) {
  const write = useControl(actions.gatewayEdit, way)
  const view = useView().data
  const press = editPress(write, gateway, servers, view, gatewayOf, inDialog)
  const out = isPending(write.phase)
  const edit = out && write.sent !== null && "kind" in write.sent ? write.sent : null
  return {
    slot: gateway, shown: editedOf(gateway, edit), pending: out, picking: edit !== null && write.way === way, refusal: write.refusal, ...exitEdits(press),
    /** A UniFi OS trial of `exit`, which returns to the Exit the exit is on now unless kept. */
    tryExit: (exit: Exit) => press({ kind: "tryExit", exit }),
  }
}

/** A running UniFi OS trial's Keep and Revert now, as the strip across pages presses them, over the trial's version: a Keep of a
 * trial since ended or begun again is stale. The strip draws its own no answer, whose Retry sends the same write. */
export function useTrialWrite(gateway: GatewayOn, servers: Map<ServerView["id"], ServerView>) {
  const write = useControlOwningNoAnswer(actions.gatewayEdit, "trial")
  const view = useView().data
  const press = editPress(write, gateway, servers, view, gatewayOf, false)
  const out = isPending(write.phase)
  const sent = out && write.way === "trial" && write.sent !== null && "kind" in write.sent ? write.sent.kind : null
  return {
    out, sent, keep: () => press({ kind: "keep" }), revertNow: () => press({ kind: "revertNow" }),
    noAnswer: noAnswer(write.phase) && write.way === "trial", failedWith: write.failedWith, retry: write.retry,
  }
}
