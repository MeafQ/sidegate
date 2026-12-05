/* Shared Refresh control and its failure popover card, used by Sources' heading and Rulesets' rows alike.
 *
 * Healthy: outlined [↻ 2h ago], click refreshes, hover Tip shows Next & Refresh interval.
 * Paused: quiet "Auto-refresh off" beside an untinted [↻]; if its last read failed, hover peeks the failure and click opens its card.
 * Failing: amber [↻ 3d ago] (or red [↻] before any snapshot); hover peeks the reason, Last worked and Next, and click pins the
 * failure card with them and Retry. The peek never stands over the open card. */
import { useRef, useState, type ReactNode } from "react"
import { RefreshCwIcon } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Rows, Tip, type Line } from "@/components/card"
import { BusyButton, RetryButton } from "@/components/commit"
import { FaultIcon, Quiet, ToneNote, TONE_TEXT } from "@/components/status"
import { comesBack } from "@/lib/focus"
import { refreshWords, spanWords, type Span } from "@/lib/format"
import type { WorkedMark } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** A failing refresh's tone: amber with a snapshot, red before the first, none while paused, where it is no trouble. */
export type RefreshTone = "warn" | "bad" | null

/** The failure's reason in its tone beside its fault mark, muted where it has none. */
const Reason = ({ reason, tone }: { reason: string; tone: RefreshTone }) =>
  tone ? <ToneNote tone={tone}>{reason}</ToneNote> : <Quiet>{reason}</Quiet>

/** The failure's rows: when a refresh last worked, and the next try, or Refresh Off while paused. */
function failureRows(worked: WorkedMark, nextIn: Span, paused: boolean): Line[] {
  const last = <><span aria-hidden>{worked.shown}</span><span className="sr-only">{worked.heard}</span></>
  return [
    { name: "Last worked", words: worked.heard, drawn: worked.shown === "—" ? <Quiet>{last}</Quiet> : last },
    paused ? { name: "Refresh", words: "Off" } : { name: "Next", words: `in ${spanWords(nextIn)}` },
  ]
}

/** The failure card inside a failing Refresh button's Popover (or an empty source's block): reason, Last worked, Next/Off, optional
 * extra control (Sources' User-Agent picker), and Retry. */
export function RefreshFailureCard({
  reason, tone = null, worked, nextIn, paused, pending, spinning, extra, onRetry,
}: {
  reason: string
  tone?: RefreshTone
  worked: WorkedMark
  nextIn: Span
  paused: boolean
  pending: boolean
  spinning: boolean
  /** Optional control beside Retry (e.g. Sources' User-Agent selector). */
  extra?: ReactNode
  onRetry: () => void
}) {
  return (
    <>
      <Reason reason={reason} tone={tone} />
      <Rows lines={failureRows(worked, nextIn, paused)} />
      <div className="flex items-center gap-2">
        {extra}
        <RetryButton busy={pending} spinning={spinning} onClick={onRetry} />
      </div>
    </>
  )
}

/** A failing refresh as its Refresh shows it: what its hover peeks, `reason` and `worked`, and the card a click pins. */
export type RefreshFailing = { readonly reason: string; readonly worked: WorkedMark; readonly card: ReactNode }

/** Outlined Refresh button with its Tip when healthy, and when failing its peek on hover and its failure Popover on a click. */
export function RefreshControl({
  shown, heard, tone, autoOff, paused, turning, spinning, showReduced, nextIn, intervalSeconds, onRefresh, failure,
}: {
  shown: ReactNode
  heard: string
  /** Toned while failing and not paused on a snapshot: amber with a snapshot, red before the first. */
  tone: RefreshTone
  autoOff: boolean
  paused: boolean
  turning: boolean
  spinning: boolean
  showReduced: boolean
  nextIn: Span
  intervalSeconds: number
  onRefresh: () => void
  /** When non-null, hovering Refresh peeks the failure and clicking it opens its card in a Popover instead of firing immediately. */
  failure: RefreshFailing | null
}) {
  const [open, setOpen] = useState(false)
  const [peek, setPeek] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  /* The card goes with the failure, so the next failure's opens only at a click. */
  if (!failure && (open || peek)) {
    setOpen(false)
    setPeek(false)
  }
  const next: Line[] = paused
    ? [{ name: "Refresh", words: "Off" }]
    : [{ name: "Next", words: `in ${spanWords(nextIn)}` }, { name: "Refresh", words: `every ${refreshWords(intervalSeconds)}` }]
  /* A failing refresh carries its fault's mark beside its sign, so its tone never rests on colour alone. */
  const failing = tone
  const button = (onClick?: () => void) => (
    /* An icon alone stays icon-sized as it spins; where motion is reduced it widens to say Refreshing…, and while failing to hold its fault's mark. */
    <BusyButton variant="outline" size={shown ? "default" : "icon"}
      className={cn("font-normal tabular-nums", failing && TONE_TEXT[failing], failing && (failing === "bad" ? "border-destructive/40" : "border-warning/40"),
        failing && !shown && !turning && "w-auto gap-1 px-1.5", showReduced && !shown && "motion-reduce:w-auto motion-reduce:gap-1 motion-reduce:px-2")}
      aria-label={heard} icon={<RefreshCwIcon />} busy={turning} spinning={spinning} onClick={onClick}>
      {failing && !turning && <FaultIcon tone={failing} />}
      {shown && <span aria-hidden className={cn(showReduced && "motion-reduce:hidden")}>{shown}</span>}
      {showReduced && <span aria-hidden className="hidden motion-reduce:inline">Refreshing…</span>}
    </BusyButton>
  )
  const off = autoOff && <Quiet className="whitespace-nowrap">Auto-refresh off</Quiet>
  if (!failure) return <>{off}<Tip lines={next}>{button(onRefresh)}</Tip></>
  const peeked: Line[] = [{ words: failure.reason, drawn: <Reason reason={failure.reason} tone={tone} /> }, ...failureRows(failure.worked, nextIn, paused)]
  return (
    <>
      {off}
      <Popover open={open} onOpenChange={(on) => { setOpen(on); setPeek(false) }}>
        {/* The peek is shut while the card is open, so the two never stand together. */}
        <Tip lines={peeked} held={{ open: peek && !open, onOpenChange: setPeek }}>
          <PopoverTrigger asChild ref={trigger}>{button()}</PopoverTrigger>
        </Tip>
        {/* The keys the card gives back to Refresh as it closes, as Esc does, aren't the reader reaching it: its peek stays shut. */}
        <PopoverContent align="end" className="w-fit min-w-44 max-w-[min(18rem,calc(100vw-2rem))] gap-3 text-xs/relaxed" onCloseAutoFocus={() => { if (trigger.current) comesBack(trigger.current) }}>
          {failure.card}
        </PopoverContent>
      </Popover>
    </>
  )
}
