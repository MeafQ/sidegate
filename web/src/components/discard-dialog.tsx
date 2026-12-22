/* The asks before an edit is lost: `DiscardDialog`, the one ask wherever a draft can go, and `LeaveDialog`, that ask for a leave
 * of the page a router blocked, which `useLeaveBlocker` blocks.
 *
 * Slots: the title naming what is lost, one line of what it costs, then Keep editing and Discard.
 * Variant predicate: none of its own; `name` names the draft when the caller knows it, and where the focus goes on close is the
 * caller's (`onCloseAutoFocus`, `back`).
 * Worst-case fit: a long name wraps anywhere in the title; on a phone the buttons stack, Keep editing first. */
import { useCallback, useEffect, useRef, useState, type FocusEventHandler } from "react"
import { useBlocker, type Blocker, type Location } from "react-router"
import { Undo2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { DialogMedia } from "@/components/manifest"
import { focusBack, focusQuietly, usable } from "@/lib/focus"
import { t } from "@/lib/i18n"

/** The one ask before unsaved changes go, naming what they are to where the caller knows it, in the same words wherever they are: Keep editing, the safe way, first on a phone as on a
 * wide screen, then Discard. Where the focus goes as it closes is the caller's. */
export function DiscardDialog({ open, name, onOpenChange, onCloseAutoFocus, onDiscard }: {
  open: boolean; name?: string; onOpenChange: (open: boolean) => void; onCloseAutoFocus: (e: Event) => void; onDiscard: () => void
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <DialogMedia tone="warn"><Undo2Icon aria-hidden /></DialogMedia>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{name ? t("discard.titleNamed", { name }) : t("discard.title")}</AlertDialogTitle>
          <AlertDialogDescription>{t("discard.description")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("discard.keepEditing")}</AlertDialogCancel>
          <Button variant="destructive" onClick={onDiscard}>{t("commit.discard")}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Fields and choices to resume after Keep editing, including Radix toggles and the route editor's buttons. */
const EDITOR_FIELD = "input:not([type=hidden]), textarea, select, [role=combobox], [role=radio], [role=checkbox], [role=switch], button[aria-pressed]:not([data-slot=kind-filter]), [data-part], [data-add-rule]"

/** The first field drawn in `root`, or null while it has none, as one still being read. A box of chips is its +, not its first ×. */
export const firstField = (root: HTMLElement | null | undefined): HTMLElement | null =>
  [...root?.querySelectorAll<HTMLElement>(EDITOR_FIELD) ?? []].find((el) => !el.matches("[data-part=remove-match]")) ?? null

/** Each open form remembers its own field even if the reader visits a different form before trying to close this one. */
export function useEditorFocus() {
  const last = useRef<HTMLElement | null>(null)
  const onFocus: FocusEventHandler = (e) => {
    if (e.target instanceof HTMLElement && e.target.matches(EDITOR_FIELD)) last.current = e.target
  }
  const resume = (e: Event, root?: HTMLElement | null) => {
    const field = usable(last.current) ? last.current : firstField(root)
    if (!usable(field)) return
    e.preventDefault()
    focusBack(field)
  }
  return { onFocus, resume }
}
/** A dialog over the page, whose draft the leave asks about and whose focus trap the keys stay in. */
const DIALOG = "[data-slot=dialog-content]"
const firstPicker = () => [...document.querySelectorAll<HTMLElement>("[data-slot=main] [role=combobox]")].find(usable)

/** Once a leave has gone, the page it went to has its heading take the focus that went with the editor, so it never drops to the
 * body. A page that focuses something of its own keeps it. */
function focusLanding(from: string) {
  let frames = 120
  const look = () => {
    if (--frames < 0) return
    const at = document.activeElement
    if (window.location.href === from || at?.closest("[role=alertdialog]")) return void requestAnimationFrame(look)
    if (at !== null && at !== document.body && at.isConnected) return
    const heading = document.querySelector<HTMLElement>("[data-slot=main] h1")
    if (heading) focusQuietly(heading)
  }
  requestAnimationFrame(look)
}

/** Asks before a blocked leave drops the draft. Discard drops it and goes on, the page it lands on taking the focus; Keep editing closes
 * the ask and stays, focus going back to the editor's control it was last in, or else its first picker, or else what `back` finds;
 * over a dialog's draft, to that dialog's field it was last in, or else its first, inside the dialog that traps the keys. */
export function LeaveDialog({ open, name, blocker, back, onDiscard }: { open: boolean; name?: string; blocker: Blocker; back: () => HTMLElement | null; onDiscard: () => void }) {
  const last = useRef<HTMLElement | null>(null)
  const lastInDialog = useRef<HTMLElement | null>(null)
  const leaving = useRef(false)
  useEffect(() => {
    const heard = (e: FocusEvent) => {
      const el = e.target
      if (!(el instanceof HTMLElement) || !el.matches(EDITOR_FIELD)) return
      if (el.closest(DIALOG)) lastInDialog.current = el
      else if (el.closest("[data-slot=main]") && !el.closest("[role=dialog], [role=alertdialog]")) last.current = el
    }
    document.addEventListener("focusin", heard)
    return () => document.removeEventListener("focusin", heard)
  }, [])
  const leave = () => {
    onDiscard()
    if (blocker.state !== "blocked") return
    leaving.current = true
    focusLanding(window.location.href)
    blocker.proceed()
  }
  const backToEditor = (e: Event) => {
    if (leaving.current) return void e.preventDefault()
    const dialog = document.querySelector<HTMLElement>(DIALOG)
    const to = dialog
      ? [lastInDialog.current, dialog.querySelector<HTMLElement>(EDITOR_FIELD)].find((el) => el && dialog.contains(el) && usable(el))
      : [last.current, firstPicker(), back()].find(usable)
    if (!to) return
    e.preventDefault()
    to.focus()
  }
  return <DiscardDialog open={open} name={name} onOpenChange={(next) => { if (!next && blocker.state === "blocked") blocker.reset() }} onCloseAutoFocus={backToEditor} onDiscard={leave} />
}

/** What a dialog's draft over the page holds still: a move to another page, or any move of the address too, where what the page
 * shows (`?inspect=`, `?test`) holds the dialog, which goes with it. */
export type DialogHolds = "page" | "address"

/** The page's one blocker, as a router takes one: a leave of what the page edits, or of what a dialog over it holds, which its Leave
 * dialog asks about. `leaves` says whether a navigation leaves the page's draft; a move of `?inspect=` alone never does. A dialog's
 * draft holds what `holds` says. `exempt` is a navigation nothing blocks, as a create's move to what it made. Its `drafts` hears a
 * dialog's draft, for `DialogDrafts`. */
export function useLeaveBlocker({ leaves = () => false, holds = "page", exempt = () => false }: {
  leaves?: (current: Location, next: Location) => boolean; holds?: DialogHolds; exempt?: (next: Location) => boolean
}) {
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set())
  const drafts = useCallback((key: string, dirty: boolean) => setHeld((was) => {
    if (was.has(key) === dirty) return was
    const next = new Set(was)
    if (dirty) next.add(key)
    else next.delete(key)
    return next
  }), [])
  const moves = (current: Location, next: Location) => current.pathname !== next.pathname || (holds === "address" && current.search !== next.search)
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    !exempt(nextLocation) && (leaves(currentLocation, nextLocation) || (held.size > 0 && moves(currentLocation, nextLocation))))
  return { blocker, asks: blocker.state === "blocked", drafts }
}
