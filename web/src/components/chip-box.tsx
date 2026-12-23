import { useId, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react"
import { PlusIcon, XIcon } from "lucide-react"
import { Tip } from "@/components/card"
import { PopoverAnchor, PopoverTrigger } from "@/components/ui/popover"
import { focusBack } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** Chips and their × remove button: 24px tall on a pointer, 36px under a finger, where the × is as tall and a press reaches 4px past
 * it, 44px in all, which the gaps between chips leave room for; capped at 18rem wide. In a light theme a chip is a white pill raised in the box's grey well; in a dark one, a muted fill. A lit or
 * troubled chip mixes its tint into the page's ground, so its words keep their contrast in either theme. */
const CHIP = "inline-flex h-6 max-w-[min(100%,18rem)] min-w-0 shrink-0 cursor-default items-center gap-1 rounded-sm border border-border/80 bg-background shadow-[0_1px_1px_rgb(0_0_0_/_0.04)] pl-2 pr-0.5 text-2xs font-medium pointer-coarse:h-9 dark:border-transparent dark:bg-muted dark:shadow-none"
/** Manual literal domain/CIDR chips: recessed dashed outline token pill, visually distinct from elevated linked ruleset chips. */
const CHIP_MANUAL = "border-dashed border-foreground/22 bg-transparent shadow-none dark:border-foreground/25 dark:bg-transparent"
const REMOVE = "relative inline-flex size-[18px] shrink-0 items-center justify-center rounded-xs transition-colors after:absolute after:-inset-1 after:content-[''] pointer-coarse:size-9"
/** The +'s place at the right edge, one for the empty box and the filled one, so it stays where it is as the first chip lands. */
const PLUS = "flex w-8 shrink-0 items-center justify-center pointer-coarse:w-10"
/** The height of a `compact` box with one line of chips, for the controls in line with it. */
export const CHIP_LINE = "h-8 pointer-coarse:h-11.5"
const CHIPS = "flex w-full min-w-0 flex-wrap gap-1.5 pointer-coarse:gap-2"

/** A literal or linked chip. A troubled chip describes its own remove button. */
export function Chip({ label, manual, describedBy, locked, onRemove, children, className, ...props }: ComponentProps<"span"> & {
  label: string; manual: boolean; describedBy?: string; locked: boolean; onRemove: () => void
}) {
  const removeButton = (
    <button type="button" data-part="remove-match" aria-label={t("rule.removeMatch", { label })} aria-describedby={describedBy} disabled={locked} onClick={onRemove}
      className={cn(REMOVE,
        describedBy ? "text-current/70 hover:bg-current/15 hover:text-current" : "text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
        "focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50")}>
      <XIcon aria-hidden className="size-3 pointer-coarse:size-3.5" />
    </button>
  )
  return (
    <span {...props} data-chip data-manual={manual || undefined} className={cn(CHIP, className ?? (manual && CHIP_MANUAL))}>
      {children}
      {describedBy ? removeButton : <Tip lines={[{ words: t("commit.remove") }]}>{removeButton}</Tip>}
    </span>
  )
}

/** The whole well anchors the popover. Empty space and the + open it, leaving links and remove buttons independent. */
export function ChipBox({ children, open, onOpenChange, locked, empty, context, label, add, field, scroll, compact, slot, needs, className }: {
  children: ReactNode[]
  open: boolean; onOpenChange: (open: boolean) => void; locked: boolean
  empty: string; context?: string; label: string; add: string
  field?: Pick<ComponentProps<"button">, "id" | "aria-invalid" | "aria-describedby">
  scroll?: boolean; slot: string
  /** One line of chips is as tall as the control beside it (`CHIP_LINE`). While its popover is open it keeps the height it had, and
   * scrolls, so no press there moves the popover under the next one. */
  compact?: boolean; needs?: boolean; className?: string
}) {
  const root = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const el = root.current
    if (!compact || !open || !el) return
    el.style.height = `${el.offsetHeight}px`
    return () => { el.style.height = "" }
  }, [compact, open])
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
        className={cn("bg-foreground/[0.045] border-transparent hover:bg-foreground/[0.06] focus-within:border-ring/60 dark:bg-background/50 dark:border-border dark:hover:bg-background/50 dark:focus-within:border-ring/60 flex min-h-10 pointer-coarse:min-h-11.5 w-full min-w-0 items-stretch overflow-hidden rounded-md border transition-colors",
          "has-[[aria-invalid=true]]:border-destructive has-[[aria-invalid=true]]:ring-2 has-[[aria-invalid=true]]:ring-destructive/20 dark:has-[[aria-invalid=true]]:border-destructive/50 dark:has-[[aria-invalid=true]]:ring-destructive/40", compact && "min-h-8", className)}>
        {children.length === 0 ? (
          <PopoverTrigger asChild>
            <button type="button" data-part="matches" {...field} aria-describedby={emptyDescribed} aria-disabled={locked || undefined}
              className="tap-none text-muted-foreground hover:bg-foreground/[0.04] dark:hover:bg-muted/40 hover:text-foreground focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 flex w-full min-w-0 items-center justify-between pl-2.5 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset aria-disabled:cursor-default">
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
              className={cn("flex min-w-0 flex-1 items-center px-1.5 py-1.5 pointer-coarse:p-1", scroll && "max-h-32 items-start overflow-y-auto", compact && "py-0.75", !locked && "cursor-text")}>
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
                  className={cn(PLUS, "tap-none text-muted-foreground hover:bg-foreground/[0.06] dark:hover:bg-muted/80 hover:text-foreground focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 self-stretch transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset aria-disabled:cursor-default")}>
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
