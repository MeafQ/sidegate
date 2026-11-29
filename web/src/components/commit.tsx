/* Committing an edit, and recovering a write that had no answer: the one grammar every editor, dialog and instant-save box uses.
 *
 * Slots: `DraftActions` is [Still saving…] [Discard | Cancel] [Save | Create | Add], at its row's end; `NoAnswerRetry` is
 * [mark + "Request timed out" | "Server error (HTTP N)"] [Retry]; `TickBox` is a 16px box saved at once.
 * Variant predicate: `busy`, a write of what it saves is out, holds Discard and keeps Save's focus (`aria-disabled`, never
 * `disabled`); `spinning`, Save's own press is out, puts its spinner in its word's place; `slow`, a write out a second or more, shows
 * Still saving… and dims a TickBox. Labels and size are the only other variants.
 * Worst-case fit: the action row never wraps inside itself (`shrink-0`, `whitespace-nowrap`); a line too narrow takes it whole to a
 * line of its own. A no answer's words wrap beside Retry. A TickBox's 44px coarse hit area fits the 44px row it stands in. */
import { useRef, type ComponentProps, type RefObject } from "react"
import { CheckIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DialogClose } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { MarkIcon } from "@/components/status"
import { useKeysBack } from "@/lib/focus"
import { cn } from "@/lib/utils"

/** Beside a Save whose write has been out a second or more, its retries included: it is still at it, not stuck. */
export const StillSaving = ({ slow, className }: { slow: boolean; className?: string }) =>
  slow ? <span role="status" className={cn("text-muted-foreground text-xs", className)}>Still saving…</span> : null

/** A Save, Create or Save list. While its write is `busy` it keeps the keys and takes no press, so the focus never drops to the body
 * as it waits; `spinning`, its spinner stands where its word is, the word kept for its name and its width, so nothing beside it
 * moves. `disabled` is a Save with nothing to send. */
export function SaveButton({ busy, spinning = busy, disabled = false, onClick, className, children, ...props }: ComponentProps<typeof Button> & { busy: boolean; spinning?: boolean }) {
  return (
    <Button {...props} disabled={disabled && !busy} aria-disabled={busy || undefined} aria-busy={spinning || undefined}
      className={cn("aria-disabled:cursor-default aria-disabled:opacity-50", className)} onClick={(e) => { if (!busy && !disabled) onClick?.(e) }}>
      <span className="grid place-items-center">
        <span className={cn("col-start-1 row-start-1", spinning && "opacity-0")}>{children}</span>
        {spinning && <Spinner role={undefined} aria-label={undefined} aria-hidden className="col-start-1 row-start-1" />}
      </span>
    </Button>
  )
}

/** An edit's Discard and Save, at the end of its row, with Still saving… before them while the write is slow. Save takes the keys
 * back once its write ends with it still on screen and enabled, as after a refusal. With no `onDiscard` there is nothing to put
 * back; with no `onSave` the row holds Discard alone, as a guard bar's while its Save isn't offered. `closes` makes Discard the
 * dialog's own close, so it asks as × does, and needs no `onDiscard`. A `label` makes the row a group a screen reader names. */
export function DraftActions({ busy, spinning = busy, slow = false, canSave, onSave, onDiscard, saveLabel = "Save", discardLabel = "Discard", closes = false, size, label, control, saveRef, className }: {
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
        <SaveButton ref={save} size={size} busy={busy} spinning={spinning} disabled={!canSave} data-control={control} onClick={() => { pressed(); onSave() }}>{saveLabel}</SaveButton>
      )}
    </span>
  )
}

/** The last state of a write with no answer, under the field it was for: the no-answer toast's mark and its words, which name the
 * server error its attempts last came back with, `status`, where one did. `id` is what the field's `aria-describedby` names. */
export const NoAnswer = ({ id, status = null }: { id?: string; status?: number | null }) => (
  <p id={id} role="alert" className="text-muted-foreground flex items-center gap-1.5 text-xs/relaxed"><MarkIcon mark="danger" />{status === null ? "Request timed out" : `Server error (HTTP ${status})`}</p>
)

/** Retry for a write, which sends it again: never Pending itself, since the write it resends says it is out. */
export const RetryButton = ({ onClick }: { onClick: () => void }) => <Button size="sm" variant="outline" className="shrink-0" onClick={onClick}><RotateCcwIcon />Retry</Button>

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
      className={cn("tap relative flex size-4 shrink-0 items-center justify-center rounded-[4px] outline-none not-pointer-coarse:after:absolute not-pointer-coarse:after:-inset-1.5 pointer-coarse:after:-inset-x-3.5 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
        waits === "slow" && "opacity-50", className)}>
      <BoxMark ticked={ticked} />
    </button>
  )
}
