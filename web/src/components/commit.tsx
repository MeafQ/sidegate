/* Committing an edit, pressing a button whose write is out, and recovering a write that had no answer: the one grammar every editor,
 * dialog, action and instant-save box uses.
 *
 * Slots: `DraftActions` is [Still saving…] [Discard | Cancel] [Save | Create | Add], at its row's end; `DraftBar` is a page draft's
 * [status: what the draft waits for, or what Save does] [DraftActions], stuck to the bottom of the page; `BusyButton` is a `Button`
 * whose [icon] or word gives its place to the spinner while its press is out; `RetryButton` is [↺ Retry]; `NoAnswerRetry` is
 * [mark + "Request timed out" | "Server error (HTTP N)"] [Retry]; `TickBox` is a 16px box saved at once; `LiveSwitch` is a switch
 * saved at once.
 * Variant predicate: `busy`, a write the button sends is out, keeps its keys and takes no press (`aria-disabled`, never `disabled`),
 * at half strength; `spinning`, its own press is out, puts the spinner in its icon's place, or over its word; `disabled`, nothing to
 * send, is native and only while idle; `slow`, a write out a second or more, shows Still saving… and dims a TickBox or LiveSwitch. Labels, size
 * and the Button's own variant are the only other variants.
 * Worst-case fit: a busy button is as wide as it is idle, its spinner the icon's size or laid over its kept word; a word that
 * truncates still truncates. The action row never wraps inside itself (`shrink-0`, `whitespace-nowrap`); a line too narrow takes
 * it whole to a line of its own. A no answer's words wrap beside Retry. A TickBox's and LiveSwitch's 44px coarse hit area fits the 44px row it
 * stands in. */
import { useLayoutEffect, useRef, type ComponentProps, type ReactNode, type RefObject } from "react"
import { CheckIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DialogClose } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { MarkIcon } from "@/components/status"
import { useKeysBack } from "@/lib/focus"
import { httpStatus } from "@/lib/format"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** Beside a Save whose write has been out a second or more, its retries included: it is still at it, not stuck. */
export const StillSaving = ({ slow, className }: { slow: boolean; className?: string }) =>
  slow ? <span role="status" className={cn("text-muted-foreground text-xs pointer-coarse:text-sm", className)}>{t("commit.stillSaving")}</span> : null

type ButtonSize = NonNullable<ComponentProps<typeof Button>["size"]>

/** The spinner's box for each button size: the size the button gives the icon it replaces, so nothing grows as it turns. */
const SPINNER_SIZE: Record<ButtonSize, string> = {
  xs: "size-2.5", "icon-xs": "size-2.5", sm: "size-3", "icon-sm": "size-3", default: "size-3.5", icon: "size-3.5", lg: "size-4", "icon-lg": "size-4",
}

/** The spinner inside a busy button, whose own name is what a reader hears. */
const ButtonSpinner = ({ size, className }: { size?: ButtonSize | null; className?: string }) =>
  <Spinner role={undefined} aria-label={undefined} aria-hidden className={cn(SPINNER_SIZE[size ?? "default"], className)} />

/** A button whose press sends a write: Save, Create, Delete, Refresh, Retry. While its write is `busy` it keeps the keys and takes
 * no press, a submit or a popover's trigger included, so the focus never drops to the body as it waits; `spinning`, its own press
 * is out, the spinner stands in its `icon`'s place, or, with no icon, over its word, kept for its name and its width, so nothing
 * beside it moves. `disabled` is a button with nothing to send. */
export function BusyButton({ busy, spinning = busy, disabled = false, icon, size, onClick, className, children, ...props }: ComponentProps<typeof Button> & { busy: boolean; spinning?: boolean; icon?: ReactNode }) {
  return (
    <Button {...props} size={size} disabled={disabled && !busy} aria-disabled={busy || undefined} aria-busy={spinning || undefined}
      className={cn("aria-disabled:cursor-default aria-disabled:opacity-50", className)}
      onClick={(e) => { if (busy || disabled) e.preventDefault(); else onClick?.(e) }}>
      {icon !== undefined ? <>{spinning ? <ButtonSpinner size={size} /> : icon}{children}</> : (
        <span className="grid min-w-0 place-items-center">
          <span className={cn("col-start-1 row-start-1 min-w-0 max-w-full", spinning && "opacity-0")}>{children}</span>
          {spinning && <ButtonSpinner size={size} className="col-start-1 row-start-1" />}
        </span>
      )}
    </Button>
  )
}

/** An edit's Discard and Save, at the end of its row, with Still saving… before them while the write is slow. Save takes the keys
 * back once its write ends with it still on screen and enabled, as after a refusal. With no `onDiscard` there is nothing to put
 * back; with no `onSave` the row holds Discard alone, as a guard bar's while its Save isn't offered. `closes` makes Discard the
 * dialog's own close, so it asks as × does, and needs no `onDiscard`. A `label` makes the row a group a screen reader names. */
export function DraftActions({ busy, spinning = busy, slow = false, canSave, onSave, onDiscard, saveLabel = t("commit.save"), discardLabel = t("commit.discard"), closes = false, size, label, control, saveRef, className }: {
  busy: boolean; spinning?: boolean; slow?: boolean; canSave: boolean
  onSave?: () => void; onDiscard?: () => void
  saveLabel?: string; discardLabel?: string; closes?: boolean
  size?: "sm" | "default"; label?: string
  /** Save's `data-control`, the write it sends. */
  control?: string
  saveRef?: RefObject<HTMLButtonElement | null>
  className?: string
}) {
  const own = useRef<HTMLButtonElement>(null)
  const save = saveRef ?? own
  const pressed = useKeysBack(busy, save)
  const discard = (closes || onDiscard) && <Button variant="outline" size={size} disabled={busy} onClick={onDiscard}>{discardLabel}</Button>
  return (
    <span role={label ? "group" : undefined} aria-label={label} className={cn("flex shrink-0 items-center gap-2 whitespace-nowrap", className)}>
      <StillSaving slow={slow} />
      {discard && (closes ? <DialogClose asChild>{discard}</DialogClose> : discard)}
      {onSave && (
        <BusyButton ref={save} size={size} busy={busy} spinning={spinning} disabled={!canSave} data-control={control} onClick={() => { pressed(); onSave() }}>{saveLabel}</BusyButton>
      )}
    </span>
  )
}

/** Breathing room above a sticky `DraftBar` when the browser scrolls a focused control into view. */
const DRAFT_BAR_CLEAR = 8

/** A page's one draft and its commit, stuck to the bottom of the page under everything it edits: its `status` words, then its
 * `actions`. It stands last in the page's flow, so scrolled to the end nothing it edits stays under it, and on a short page it
 * keeps to the bottom. Its negative margins take the page's gutters, so it spans the content's width and sits on `<main>`'s
 * bottom edge. While a toast is shown it stands clear above the toasts' room (`--toast-room`, which then is the page's bottom
 * padding), so no toast covers its Save or Retry. It reports its rendered height to `[data-scroller]` (`--draft-bar-room`) so
 * `#main-content`'s `scroll-padding-bottom` keeps keyboard focus clear above the bar at every width and text scale. */
export function DraftBar({ status, actions, className }: { status: ReactNode; actions: ReactNode; className?: string }) {
  const bar = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = bar.current
    const scroller = el?.closest<HTMLElement>("[data-scroller]")
    if (!el || !scroller) return
    const measure = () => scroller.style.setProperty("--draft-bar-room", `${Math.ceil(el.getBoundingClientRect().height) + DRAFT_BAR_CLEAR}px`)
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(el)
    return () => {
      resized.disconnect()
      scroller.style.removeProperty("--draft-bar-room")
    }
  }, [])
  return (
    <div ref={bar} data-slot="draft-bar" className={cn(
      "bg-background/90 sticky bottom-[var(--toast-room,0px)] z-10 -mx-(--page-x) mt-auto mb-[min(0px,calc(var(--toast-room,0px)_-_var(--page-y)))] flex flex-wrap items-center justify-end gap-x-2 gap-y-2 border-t px-(--page-x) pt-2.5 pb-[max(--spacing(2.5),env(safe-area-inset-bottom))] backdrop-blur",
      className,
    )}>
      <div className="flex min-w-0 flex-1 basis-36 flex-col gap-1">{status}</div>
      {actions}
    </div>
  )
}

/** The last state of a write with no answer, under the field it was for: the no-answer toast's mark and its words, which name the
 * server error its attempts last came back with, `status`, where one did. `id` is what the field's `aria-describedby` names. */
export const NoAnswer = ({ id, status = null }: { id?: string; status?: number | null }) => (
  <p id={id} role="alert" className="text-muted-foreground flex items-center gap-1.5 text-xs/relaxed pointer-coarse:text-sm/relaxed"><MarkIcon mark="danger" />{status === null ? t("commit.requestTimedOut") : t("commit.serverError", { status: httpStatus(status) })}</p>
)

/** Retry for a write or a read, which sends it again. `busy` while what it resends is out, where its failure stays on screen, and
 * `spinning` when the press that sent it was this one's. */
export function RetryButton({ busy = false, spinning = busy, size = "sm", className, ...props }: Omit<ComponentProps<typeof BusyButton>, "busy" | "icon" | "children"> & { busy?: boolean }) {
  return <BusyButton {...props} size={size} variant="outline" icon={<RotateCcwIcon />} busy={busy} spinning={spinning} className={cn("shrink-0", className)}>{t("commit.retry")}</BusyButton>
}

/** A write's no answer and its Retry, where its Save stands. `onRetry` hands the keys to where the write keeps them before it resends. */
export const NoAnswerRetry = ({ id, status, onRetry, className }: { id?: string; status: number | null; onRetry: () => void; className?: string }) => (
  <div className={cn("flex items-center gap-2", className)}><NoAnswer id={id} status={status} /><RetryButton onClick={onRetry} /></div>
)

/** A tick box's 16px box, ticked as the stock checkbox is. */
export function BoxMark({ ticked }: { ticked: boolean }) {
  return (
    <span aria-hidden className={cn("flex size-4 shrink-0 items-center justify-center rounded-[4px] border", ticked ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground dark:bg-input/30")}>
      {ticked && <CheckIcon className="size-3.5" />}
    </span>
  )
}

/** A box saved at once, a button with the checkbox's role. A box whose write is out (`waits`) takes no click and keeps the keys, and
 * after a second stands at half strength, so nothing unconfirmed looks stored. `disabled` is a box with nothing known to show yet.
 * Its hit area is 28px, past the box's own 16px, and 44px square under a finger. */
export function TickBox({ ticked, waits, disabled, onToggle, className, ...props }: { ticked: boolean; waits: "quick" | "slow" | null; disabled?: boolean; onToggle: () => void; className?: string }
  & Pick<ComponentProps<"button">, "id" | "aria-label"> & { "data-control"?: string }) {
  return (
    <button type="button" role="checkbox" {...props} aria-checked={ticked} data-state={ticked ? "checked" : "unchecked"} disabled={disabled}
      aria-disabled={waits !== null || undefined} aria-busy={waits === "slow" || undefined} onClick={() => { if (waits === null) onToggle() }}
      className={cn("tap relative flex size-4 shrink-0 items-center justify-center rounded-[4px] outline-none not-pointer-coarse:after:absolute not-pointer-coarse:after:-inset-1.5 pointer-coarse:after:-inset-x-3.5 focus-visible:*:inset-ring focus-visible:*:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 disabled:cursor-not-allowed disabled:opacity-50",
        waits === "slow" && "opacity-50", className)}>
      <BoxMark ticked={ticked} />
    </button>
  )
}

/** A switch saved at once, for an instant-save setting. While its write is out (`waits`) it keeps the keys and takes no click
 * (`aria-disabled`, never `disabled`), and after a second stands at half strength, so nothing unconfirmed looks stored. `disabled`
 * is a switch with nothing known to show yet. Its coarse hit area is 44px square via `Switch`. */
export function LiveSwitch({ checked, waits, disabled, onToggle, className, ...props }: { checked: boolean; waits: "quick" | "slow" | null; disabled?: boolean; onToggle: () => void; className?: string }
  & Pick<ComponentProps<"button">, "id" | "aria-label"> & { "data-control"?: string }) {
  return (
    <Switch {...props} checked={checked} disabled={disabled}
      aria-disabled={waits !== null || undefined} aria-busy={waits === "slow" || undefined}
      onCheckedChange={() => { if (waits === null) onToggle() }}
      className={cn(waits === "slow" && "opacity-50", className)} />
  )
}
