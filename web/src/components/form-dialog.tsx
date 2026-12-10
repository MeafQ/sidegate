/* The dialog a form opens in: a source's settings, Add source, Add rule list, a rule list's entries, tags and settings. Its write's
 * state decides what closes it.
 *
 * Slots: title, then its description (under the title, or for a screen reader alone), then the form's fields and its own
 * `DraftActions` (with `closes`), then the Discard ask it opens over itself.
 * Variant predicate: `held`, a write out, closes nothing and swaps × for a disabled one; `dirty` asks before a close drops the draft,
 * and tells a page that holds `DialogDrafts` so its leave asks too; `givesBack` off leaves the focus to the page a close lands on.
 * Under a finger it opens with the keys on the dialog itself, so no keyboard comes up over it until a field is tapped.
 * Worst-case fit: 2xl wide at most and the screen less 2rem tall, scrolling inside itself, close button and all. */
import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DiscardDialog } from "@/components/discard-dialog"
import { fingerPointer, focusBack, focusQuietly, openerOf } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

const FIELDS = "input:not([type=hidden]), textarea, select, [role=combobox]"

/** A page that asks before a leave drops a draft hears here whether a dialog or a name over it holds one, each by its own key, so
 * one's going clean never hides another's draft. */
export const DialogDrafts = createContext<((key: string, dirty: boolean) => void) | null>(null)

/** Tells the page's `DialogDrafts`, where there is one, whether this draft would be lost by a leave, and that it is not once it goes. */
export function useDialogDraft(loses: boolean) {
  const report = useContext(DialogDrafts)
  const key = useId()
  useLayoutEffect(() => { report?.(key, loses) }, [report, key, loses])
  useLayoutEffect(() => () => report?.(key, false), [report, key])
}

/** The dialog a source's or a rule list's settings open in, to add one or to change one. While its write is out nothing closes it, Cancel, ×,
 * Escape and a click outside alike, so nothing that looks like stopping the write can be pressed. While `dirty`, each of them asks
 * before the draft goes, and Discard closes. A Cancel inside that is a `DialogClose` asks the same. Keep editing goes back to the
 * field last in focus, or the first, and the dialog's close to what it opened from, while that is still on the page, unless
 * `givesBack` is off, as for a close onto another page, whose heading takes them. Its description is for a screen reader. */
export function FormDialog({ title, description, described = false, held, dirty = false, kept = false, givesBack = true, from, onClose, className, children }: {
  title: string; description: string; held: boolean; dirty?: boolean; givesBack?: boolean; onClose: () => void; className?: string; children: ReactNode
  /** The control it opened from, where the focus may not be on it, as WebKit leaves a pressed button unfocused. */
  from?: HTMLElement | null
  /** The description stands under the title, as a stored source's name does under Settings, rather than for a screen reader alone. */
  described?: boolean
  /** Its draft outlives a leave of the page, as one whose write is out or kept for its Retry does, so the page's leave asks nothing
   * of it, though its own close still asks. */
  kept?: boolean
}) {
  const [asking, setAsking] = useState(false)
  const [opener] = useState(() => from ?? openerOf())
  const content = useRef<HTMLDivElement>(null)
  useDialogDraft(dirty && !kept)
  /* Under a finger the first field would bring a keyboard up over what the dialog says: the dialog takes the keys itself. */
  const quietOpen = (e: Event) => {
    if (!fingerPointer() || !content.current) return
    e.preventDefault()
    focusQuietly(content.current)
  }
  const lastField = useRef<HTMLElement | null>(null)
  const stay = (e: Event) => { if (held) e.preventDefault() }
  const leave = () => { if (dirty) setAsking(true); else onClose() }
  const backToOpener = (e: Event) => {
    if (!givesBack) return e.preventDefault()
    if (!opener?.isConnected) return
    e.preventDefault()
    focusBack(opener)
  }
  const backToField = (e: Event) => {
    const field = lastField.current?.isConnected ? lastField.current : content.current?.querySelector<HTMLElement>(FIELDS)
    if (!field) return
    e.preventDefault()
    field.focus()
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !held) leave() }}>
      <DialogContent ref={content} showCloseButton={!held} onOpenAutoFocus={quietOpen} onEscapeKeyDown={stay} onInteractOutside={stay} onCloseAutoFocus={backToOpener}
        onFocus={(e) => { if (e.target instanceof HTMLElement && e.target.matches(FIELDS)) lastField.current = e.target }}
        className={cn("max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl", className)}>
        {held && <Button variant="ghost" size="icon-sm" className="absolute top-2 right-2" disabled><XIcon /><span className="sr-only">{t("commit.close")}</span></Button>}
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className={cn(!described && "sr-only")}>{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DiscardDialog open={asking} onOpenChange={setAsking} onCloseAutoFocus={backToField} onDiscard={() => { setAsking(false); onClose() }} />
      </DialogContent>
    </Dialog>
  )
}
