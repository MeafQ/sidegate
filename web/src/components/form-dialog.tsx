/* The dialog a form opens in: a source's settings, Add source, Add rule list, a rule list's entries, tags and settings. Its write's
 * state decides what closes it.
 *
 * Slots: title, then its description (under the title, or for a screen reader alone), then the form: its fields and its own
 * `DraftActions` (with `closes`), whose Save Enter in a field presses; then the Discard ask it opens over itself.
 * Variant predicate: `held`, a write out, closes nothing and swaps × for a disabled one; `dirty` asks before a close drops the draft,
 * and tells a page that holds `DialogDrafts` so its leave asks too; `givesBack` off leaves the focus to the page a close lands on.
 * Where its first field is a box of chips, the box's + has the keys, since an Enter on the first × would take that chip out.
 * Under a finger it opens with the keys on the dialog itself, so no keyboard comes up over it until a field is tapped, and so it
 * does while its field is being read, which then takes them.
 * Worst-case fit: 2xl wide at most and the screen less 2rem tall, scrolling inside itself, close button and all. */
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DiscardDialog, firstField, useEditorFocus } from "@/components/discard-dialog"
import { fingerPointer, focusBack, focusQuietly, heldEnter, openerOf } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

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
export function FormDialog({ title, description, described = false, media, held, dirty = false, kept = false, givesBack = true, from, onClose, className, children }: {
  title: string; description: string; media?: ReactNode; held: boolean; dirty?: boolean; givesBack?: boolean; onClose: () => void; className?: string; children: ReactNode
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
  /* Under a finger the first field would bring a keyboard up over what the dialog says: the dialog takes the keys itself. It takes
   * them too while its field is still being read, and the field has them from it once it is drawn. */
  const waits = useRef(false)
  const quietOpen = (e: Event) => {
    if (!content.current) return
    const [finger, field] = [fingerPointer(), firstField(content.current)]
    waits.current = !finger && field === null
    const chips = !finger && field?.matches("[data-part=matches]") ? field : null
    if (!finger && !waits.current && !chips) return
    e.preventDefault()
    if (chips) return focusBack(chips)
    focusQuietly(content.current)
  }
  useEffect(() => {
    if (!waits.current) return
    const field = firstField(content.current)
    if (!field) return
    waits.current = false
    if (document.activeElement === content.current) field.focus({ preventScroll: true })
  })
  const editor = useEditorFocus()
  const stay = (e: Event) => { if (held) e.preventDefault() }
  const leave = () => { if (dirty) setAsking(true); else onClose() }
  const backToOpener = (e: Event) => {
    if (!givesBack) return e.preventDefault()
    if (!opener?.isConnected) return
    e.preventDefault()
    focusBack(opener)
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !held) leave() }}>
      <DialogContent ref={content} showCloseButton={!held} onOpenAutoFocus={quietOpen} onEscapeKeyDown={stay} onInteractOutside={stay} onCloseAutoFocus={backToOpener}
        onFocus={editor.onFocus}
        className={cn("grid-cols-1 sm:max-w-2xl", className)}>
        {held && <Button variant="ghost" size="icon-sm" className="absolute top-2 right-2" disabled><XIcon /><span className="sr-only">{t("commit.close")}</span></Button>}
        <DialogHeader className={cn("wrap-anywhere", media && (described ? "grid grid-cols-[auto_1fr] items-start gap-x-3 gap-y-0.5 text-left" : "grid grid-cols-[auto_1fr] items-center gap-x-3 text-left"))}>
          {media && <div className={cn("flex shrink-0", described && "row-span-2 mt-0.5")}>{media}</div>}
          <DialogTitle className="pr-6">{title}</DialogTitle>
          <DialogDescription className={cn(!described && "sr-only")}>{description}</DialogDescription>
        </DialogHeader>
        {/* It has no box of its own, so its children stand in the dialog's grid. An Enter held in a text box is more lines. */}
        <form noValidate className="contents" onSubmit={(e) => e.preventDefault()} onKeyDown={(e) => { if (!(e.target instanceof HTMLTextAreaElement)) heldEnter(e) }}>
          {children}
        </form>
        <DiscardDialog open={asking} onOpenChange={setAsking} onCloseAutoFocus={(e) => editor.resume(e, content.current)} onDiscard={() => { setAsking(false); onClose() }} />
      </DialogContent>
    </Dialog>
  )
}
