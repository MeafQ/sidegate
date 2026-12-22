/* Shared Refresh control and its failure popover card, used by Sources' heading and Rulesets' rows alike.
 *
 * Healthy: outlined [↻ 2h ago], click refreshes, hover Tip shows Next & Refresh interval.
 * Paused: quiet "Auto-refresh off" beside an untinted [↻]; if its last read failed, click opens its failure card.
 * Failing: amber [↻ 3d ago] (or red [↻] before any snapshot); click opens the failure card with reason, Last worked, Next, and Retry. */
import { useRef, useState, type ReactNode } from "react"
import { RefreshCwIcon } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { closeActiveCard, Rows, Tip, type Line } from "@/components/card"
import { BusyButton, RetryButton } from "@/components/commit"
import { FaultIcon, Quiet, ToneNote, TONE_TEXT } from "@/components/status"
import { comesBack } from "@/lib/focus"
import { refreshWords, spanWords, type Span } from "@/lib/format"
import { t } from "@/lib/i18n"
import type { WorkedMark } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** A failing refresh's tone: amber with a snapshot, red before the first, none while paused, where it is no trouble. */
export type RefreshTone = "warn" | "bad" | null

/** The failure's reason in its tone beside its fault mark, muted where it has none. */
const Reason = ({ reason, tone }: { reason: string; tone: RefreshTone }) =>
  tone ? <ToneNote tone={tone} className="flex">{reason}</ToneNote> : <Quiet className="block">{reason}</Quiet>

/** The failure's rows: when a refresh last worked, and the next try, or Refresh Off while paused. */
function failureRows(worked: WorkedMark, nextIn: Span, paused: boolean): Line[] {
  const last = <><span aria-hidden>{worked.shown}</span><span className="sr-only">{worked.heard}</span></>
  return [
    { name: t("refresh.lastWorked"), words: worked.heard, drawn: worked.shown === "—" ? <Quiet>{last}</Quiet> : last },
    paused ? { name: t("refresh.label"), words: t("refresh.off") } : { name: t("refresh.next"), words: t("format.in", { span: spanWords(nextIn) }) },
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

/** Outlined Refresh button with its Tip when healthy, and when failing its failure Popover on click/tap (no hover peek). */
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
  /** When non-null, clicking/tapping Refresh opens this failure card in a Popover instead of firing immediately. */
  failure: ReactNode | null
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  /* The card goes with the failure, so the next failure's opens only at a click. */
  if (!failure && open) setOpen(false)
  const next: Line[] = paused
    ? [{ name: t("refresh.label"), words: t("refresh.off") }]
    : [{ name: t("refresh.next"), words: t("format.in", { span: spanWords(nextIn) }) }, { name: t("refresh.label"), words: t("refresh.every", { interval: refreshWords(intervalSeconds) }) }]
  /* A failing refresh swaps its refresh icon for its fault mark, so its tone never rests on colour alone while keeping one icon. */
  const failing = tone
  const button = (onClick?: () => void) => (
    /* An icon alone stays icon-sized as it spins; where motion is reduced it widens to say Refreshing…. */
    <BusyButton variant="outline" size={shown ? "default" : "icon"}
      className={cn("font-normal tabular-nums", failing && TONE_TEXT[failing], failing && (failing === "bad" ? "border-destructive/40" : "border-warning/40"),
        showReduced && !shown && "motion-reduce:w-auto motion-reduce:gap-1 motion-reduce:px-2")}
      aria-label={heard} icon={failing ? <FaultIcon tone={failing} /> : <RefreshCwIcon />} busy={turning} spinning={spinning} onClick={onClick}>
      {shown && <span aria-hidden className={cn(showReduced && "motion-reduce:hidden")}>{shown}</span>}
      {showReduced && <span aria-hidden className="hidden motion-reduce:inline">{t("common.refreshingEllipsis")}</span>}
    </BusyButton>
  )
  const off = autoOff && <Quiet className="whitespace-nowrap">{t("refresh.autoOff")}</Quiet>
  if (!failure) return <>{off}<Tip lines={next}>{button(onRefresh)}</Tip></>
  return (
    <>
      {off}
      <Popover open={open} onOpenChange={(on) => { if (on) closeActiveCard(); setOpen(on) }}>
        <PopoverTrigger asChild ref={trigger} onPointerEnter={(e) => { if (e.pointerType === "mouse") closeActiveCard() }}>{button()}</PopoverTrigger>
        <PopoverContent aria-label={heard} align="end" className="border-border w-fit max-w-[min(18rem,calc(100vw-2rem))] gap-2 border text-xs/relaxed" onCloseAutoFocus={() => { if (trigger.current) comesBack(trigger.current) }}>
          {failure}
        </PopoverContent>
      </Popover>
    </>
  )
}
