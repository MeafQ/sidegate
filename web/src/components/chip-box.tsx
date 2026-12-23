import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react"
import { PencilIcon, PlusIcon, XIcon } from "lucide-react"
import { Tip } from "@/components/card"
import { SearchField } from "@/components/search-field"
import { Quiet } from "@/components/status"
import { Button } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { PopoverAnchor, PopoverTrigger } from "@/components/ui/popover"
import { focusBack, focusLost, useHoldsKeys } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** Chips and their × remove button: 24px tall on a pointer, 36px under a finger, where the × is as tall and a press reaches 4px past
 * it, 44px in all, which the gaps between chips leave room for; capped at 18rem wide. In a light theme a chip is a white pill raised in the box's grey well; in a dark one, a muted fill. A lit or
 * troubled chip mixes its tint into the page's ground, so its words keep their contrast in either theme. */
const CHIP = "inline-flex h-6 max-w-[min(100%,18rem)] min-w-0 shrink-0 cursor-default items-center gap-1 rounded-sm border border-border/80 bg-background shadow-[0_1px_1px_rgb(0_0_0_/_0.04)] pl-2 pr-0.5 text-2xs font-medium pointer-coarse:h-9 dark:border-transparent dark:bg-muted dark:shadow-none"
/** Manual literal domain/CIDR chips: recessed dashed outline token pill, visually distinct from elevated linked ruleset chips. */
const CHIP_MANUAL = "border-dashed border-foreground/22 bg-transparent shadow-none dark:border-foreground/25 dark:bg-transparent"
/** A chip in the brand's edge and tint: the one being edited, or one a destination test lit. */
export const CHIP_BRAND = "border-solid border-brand bg-brand-tint text-foreground shadow-none dark:border-brand dark:bg-brand/12"
/** An editable chip's body, from its left edge to its × and as tall as the chip, so its hover tint leaves no bare edge. Under
 * a finger it ends where the ×'s wider press starts. */
const EDIT = "tap -ml-2 -mr-1 inline-flex min-w-0 items-center gap-1 self-stretch rounded-l-[calc(var(--radius-sm)-1px)] pl-2 pr-1 pointer-coarse:mr-0 pointer-coarse:pr-0 text-left transition-colors hover:bg-foreground/[0.07] dark:hover:bg-foreground/10 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:pointer-events-none"
const REMOVE = "relative inline-flex size-[18px] shrink-0 items-center justify-center rounded-xs transition-colors after:absolute after:-inset-1 after:content-[''] pointer-coarse:size-9"
/** The +'s place at the right edge, one for the empty box and the filled one, so it stays where it is as the first chip lands. */
const PLUS = "flex w-8 shrink-0 items-center justify-center pointer-coarse:w-10"
/** The height of a box with one line of chips, for the controls in line with it. */
export const CHIP_LINE = "h-8 pointer-coarse:h-11.5"
const CHIPS = "flex w-full min-w-0 flex-wrap gap-1.5 pointer-coarse:gap-2"

/** A tip shut while its chip is edited, whose popover says so. */
const SHUT = { open: false, onOpenChange: () => {} }

/** A literal or linked chip. A troubled chip describes its own remove button. With `onEdit` its body is a button that opens its entry
 * for editing, and with `editing` the entry is open: a press then only closes it. */
export function Chip({ label, manual, describedBy, locked, editing = false, onEdit, onRemove, children, className, ...props }: ComponentProps<"span"> & {
  label: string; manual: boolean; describedBy?: string; locked: boolean; editing?: boolean; onEdit?: () => void; onRemove: () => void
}) {
  const body = useRef<HTMLButtonElement>(null)
  /* The press that closes the popover from outside it is not one that opens it again. */
  const closes = useRef(false)
  /* An address UniFi's name comes to stops being editable: keys on its body go to its ×. */
  const remove = useRef<HTMLButtonElement>(null)
  const held = useRef(false)
  const holds = useHoldsKeys(held)
  const editable = onEdit !== undefined
  useLayoutEffect(() => {
    if (editable || !held.current) return
    held.current = false
    if (remove.current && focusLost()) focusBack(remove.current, { preventScroll: true })
  }, [editable])
  const removeButton = (
    <button ref={remove} type="button" data-part="remove-match" aria-label={t("rule.removeMatch", { label })} aria-describedby={describedBy} disabled={locked} onClick={onRemove}
      className={cn(REMOVE, onEdit && "after:left-0 pointer-coarse:after:-left-1",
        describedBy ? "text-current/70 hover:bg-current/15 hover:text-current" : "text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
        "focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50")}>
      <XIcon aria-hidden className="size-3 pointer-coarse:size-3.5" />
    </button>
  )
  const editButton = onEdit && (
    <button ref={body} type="button" data-part="edit-match" aria-label={t("chip.edit", { label })} aria-describedby={describedBy} disabled={locked} {...holds}
      onPointerDown={() => { closes.current = editing }}
      onClick={(e) => { if (e.detail === 0 || !closes.current) onEdit() }} className={EDIT}>
      {children}
    </button>
  )
  const editTip = () => {
    const cut = [...body.current?.querySelectorAll(".truncate") ?? []].some((el) => el.scrollWidth > el.clientWidth + 1)
    return [...(cut ? [{ words: label }] : []), { words: t("commit.edit") }]
  }
  return (
    <span {...props} data-chip data-manual={manual || undefined} data-editing={editing || undefined} className={cn(CHIP, className ?? (manual && CHIP_MANUAL), editing && CHIP_BRAND)}>
      {editButton ? describedBy ? editButton : <Tip lines={editTip} held={editing ? SHUT : undefined}>{editButton}</Tip> : children}
      {describedBy ? removeButton : <Tip lines={[{ words: t("commit.remove") }]}>{removeButton}</Tip>}
    </span>
  )
}

/** As an edit's popover closes, gives the keys back to the chip `is` finds in `box`, its card left shut: to its × where what took the
 * entry's place has a name and is not edited. With no such chip it leaves them to the box's +. */
export function chipBack(e: Event, box: Element | null | undefined, is: (chip: HTMLElement) => boolean) {
  const chip = [...box?.querySelectorAll<HTMLElement>("[data-chip]") ?? []].find(is)
  const to = chip?.querySelector<HTMLElement>("[data-part=edit-match]") ?? chip?.querySelector<HTMLElement>("[data-part=remove-match]")
  if (!to) return false
  e.preventDefault()
  focusBack(to, { preventScroll: true })
  return true
}

/** What an open popover edits, and Cancel, at its top. */
function ChipEditBanner({ value, onCancel }: { value: string; onCancel: () => void }) {
  return (
    <div data-slot="chip-edit-banner" className="flex shrink-0 items-center justify-between gap-2 px-2.5 pt-1.5 pointer-coarse:pb-1.5">
      <span className="min-w-0 truncate"><Quiet>{t("chip.editing")}</Quiet><span className="font-mono tracking-tight">{value}</span></span>
      <Button type="button" size="xs" variant="ghost" onMouseDown={(e) => e.preventDefault()} onClick={onCancel}>{t("commit.cancel")}</Button>
    </div>
  )
}

/** One chip's entry in a field of its own: the whole of its popover. Save and Enter put what is typed in its place, or say why not
 * under it; nothing typed is no entry, so neither does anything, and the entry as it was closes it. `hint` says what the text is, and `header` draws it, over the rest. */
export function ChipEditor({ value, chip = value, label, placeholder, locked, header, hint, onSave, onDone }: {
  value: string
  /** The entry as its chip writes it, where that is not its text. */
  chip?: string
  label: string; placeholder: string; locked: boolean
  header?: (text: string) => ReactNode
  hint?: (text: string) => string | null
  /** Takes the text, or says why it can't. */
  onSave: (text: string) => string | null
  onDone: () => void
}) {
  const id = useId()
  const [text, setText] = useState(value)
  const [refused, setRefused] = useState<string | null>(null)
  const blank = text.trim() === ""
  const save = () => {
    if (locked || blank) return
    const why = text.trim() === value ? null : onSave(text)
    if (why === null) onDone()
    else setRefused(why)
  }
  return (
    <div className="flex min-w-0 flex-col">
      {header?.(text)}
      <ChipEditBanner value={chip} onCancel={onDone} />
      <div data-slot="chip-editor" className="flex flex-col gap-1.5 p-2.5 pt-1.5"
        onKeyDown={(e) => {
          if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement) || e.nativeEvent.isComposing) return
          e.preventDefault()
          if (!e.repeat) save()
        }}>
        <div className="flex items-center gap-2">
          <SearchField value={text} onValueChange={(next) => { setText(next); setRefused(null) }} icon={<PencilIcon />} label={label} placeholder={placeholder} escapeClears={false}
            className="flex-1" aria-invalid={refused !== null || undefined} aria-describedby={refused !== null || hint ? id : undefined} />
          <Button type="button" disabled={locked || blank} onClick={save}>{t("commit.save")}</Button>
        </div>
        {refused !== null ? <FieldError id={id} className="wrap-anywhere">{refused}</FieldError> : hint && <Quiet id={id} className="min-h-[1lh]">{hint(text)}</Quiet>}
      </div>
    </div>
  )
}

/** The whole well anchors the popover. Empty space and the + open it, leaving links and remove buttons independent. */
export function ChipBox({ children, open, onOpenChange, locked, empty, context, label, add, field, scroll, slot, needs, className }: {
  children: ReactNode[]
  open: boolean; onOpenChange: (open: boolean) => void; locked: boolean
  empty: string; context?: string; label: string; add: string
  field?: Pick<ComponentProps<"button">, "id" | "aria-invalid" | "aria-describedby">
  /** Scroll inside a capped box; while its popover is open it keeps the height it had, so no press moves the popover under the next one. */
  scroll?: boolean; slot: string; needs?: boolean; className?: string
}) {
  const root = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const el = root.current
    if (!scroll || !open || !el) return
    el.style.height = `${el.offsetHeight}px`
    return () => { el.style.height = "" }
  }, [scroll, open])
  const chips = useRef<HTMLDivElement>(null)
  const emptyId = useId()
  const emptyDescribed = [field?.["aria-describedby"], field?.id ? emptyId : undefined].filter(Boolean).join(" ") || undefined
  /* Remember whether the popover was already open on pointerdown so clicking empty space closes it cleanly instead of reopening. */
  const openOnDown = useRef(false)
  const inEmptyWell = (target: EventTarget | null) => target instanceof Element && target.closest("[data-chip]") === null
  /* A removed chip's × had the keys: the × now in its place takes them, else the one before it, else the box's `+` button. */
  const refocus = useRef<number | null>(null)
  useLayoutEffect(() => {
    const was = refocus.current
    if (was === null) return
    refocus.current = null
    const removes = [...(chips.current?.querySelectorAll<HTMLElement>("[data-part=remove-match]") ?? [])]
    const to = removes[Math.min(was, removes.length - 1)] ?? root.current?.querySelector<HTMLElement>("[data-part=matches]")
    if (to) focusBack(to, { preventScroll: true })
  })
  return (
    <PopoverAnchor asChild>
      <div ref={root} data-slot={slot} data-needs={needs || undefined}
        className={cn("bg-foreground/[0.045] border-transparent focus-within:border-ring/60 dark:bg-background/50 dark:border-border dark:focus-within:border-ring/60 flex min-h-8 pointer-coarse:min-h-11.5 w-full min-w-0 items-stretch overflow-hidden rounded-md border transition-colors",
          "has-[[aria-invalid=true]]:border-destructive has-[[aria-invalid=true]]:ring-2 has-[[aria-invalid=true]]:ring-destructive/20 dark:has-[[aria-invalid=true]]:border-destructive/50 dark:has-[[aria-invalid=true]]:ring-destructive/40", className)}>
        {children.length === 0 ? (
          <PopoverTrigger asChild>
            <button type="button" data-part="matches" {...field} aria-describedby={emptyDescribed} aria-disabled={locked || undefined}
              className="tap-none text-muted-foreground not-aria-disabled:hover:bg-foreground/[0.06] not-aria-disabled:hover:text-foreground focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 flex w-full min-w-0 items-center justify-between py-1 pl-2.5 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset aria-disabled:cursor-default">
              <span id={field?.id ? emptyId : undefined} className={field?.id ? "min-w-0 wrap-anywhere" : "truncate"}>{empty}</span>
              {context && <span className="sr-only">{context}</span>}
              <span className={PLUS}><PlusIcon aria-hidden className="size-3.5" /></span>
            </button>
          </PopoverTrigger>
        ) : (
          <>
            <div data-slot="match-well"
              onPointerDown={() => { openOnDown.current = open }}
              onClick={(e) => {
                const wasOpen = openOnDown.current
                openOnDown.current = false
                if (locked || wasOpen || !inEmptyWell(e.target) || window.getSelection()?.toString()) return
                onOpenChange(true)
              }}
              className={cn("flex min-w-0 flex-1 items-center px-1.5 py-0.75 pointer-coarse:p-1", scroll && "max-h-32 items-start overflow-y-auto", !locked && "cursor-text")}>
              <div ref={chips} data-slot="chips" className={CHIPS}
                onClickCapture={(e) => {
                  const button = e.target instanceof Element && e.target.closest("[data-part=remove-match]")
                  if (button && button === document.activeElement) {
                    refocus.current = [...e.currentTarget.querySelectorAll("[data-part=remove-match]")].indexOf(button)
                  }
                }}>
                {children}
              </div>
            </div>
            <Tip lines={[{ words: add }]}>
              <PopoverTrigger asChild>
                <button type="button" data-part="matches" {...field} aria-label={label}
                  aria-disabled={locked || undefined}
                  className={cn(PLUS, "tap-none text-muted-foreground not-aria-disabled:hover:bg-foreground/[0.06] not-aria-disabled:hover:text-foreground focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 self-stretch transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset aria-disabled:cursor-default")}>
                  <PlusIcon aria-hidden className="size-3.5" />
                </button>
              </PopoverTrigger>
            </Tip>
          </>
        )}
      </div>
    </PopoverAnchor>
  )
}
