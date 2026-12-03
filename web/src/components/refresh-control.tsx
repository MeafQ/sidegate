/* Shared Refresh control and its failure popover card, used by Sources' heading and Rulesets' rows alike.
 *
 * Healthy: outlined [↻ 2h ago], click refreshes, hover Tip shows Next & Refresh interval.
 * Paused: quiet "Auto-refresh off" beside an untinted [↻]; if its last read failed, click opens the failure card.
 * Failing: amber [↻ 3d ago] (or red [↻] before any snapshot), click opens the failure card with reason, Last worked, Next, and Retry. */
import type { ReactNode } from "react"
import { RefreshCwIcon } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Rows, Tip, type Line } from "@/components/card"
import { BusyButton, RetryButton } from "@/components/commit"
import { Quiet } from "@/components/status"
import { refreshWords, spanWords, type Span } from "@/lib/format"
import type { WorkedMark } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** The failure card inside a failing Refresh button's Popover (or an empty source's block): reason, Last worked, Next/Off, optional
 * extra control (Sources' User-Agent picker), and Retry. */
export function RefreshFailureCard({
  reason, worked, nextIn, paused, pending, spinning, extra, onRetry,
}: {
  reason: string
  worked: WorkedMark
  nextIn: Span
  paused: boolean
  pending: boolean
  spinning: boolean
  /** Optional control beside Retry (e.g. Sources' User-Agent selector). */
  extra?: ReactNode
  onRetry: () => void
}) {
  const last = <><span aria-hidden>{worked.shown}</span><span className="sr-only">{worked.heard}</span></>
  const rows: Line[] = [
    { name: "Last worked", words: worked.heard, drawn: worked.shown === "—" ? <Quiet>{last}</Quiet> : last },
    paused ? { name: "Refresh", words: "Off" } : { name: "Next", words: `in ${spanWords(nextIn)}` },
  ]
  return (
    <>
      <Quiet>{reason}</Quiet>
      <Rows lines={rows} />
      <div className="flex items-center gap-2">
        {extra}
        <RetryButton busy={pending} spinning={spinning} onClick={onRetry} />
      </div>
    </>
  )
}

/** Outlined Refresh button with its Tip when healthy and its failure Popover when failing. */
export function RefreshControl({
  shown, heard, tone, autoOff, paused, turning, spinning, showReduced, nextIn, intervalSeconds, onRefresh, failureCard,
}: {
  shown: ReactNode
  heard: string
  /** Toned while failing and not paused on a snapshot: amber with a snapshot, red before the first. */
  tone: "warn" | "bad" | null
  autoOff: boolean
  paused: boolean
  turning: boolean
  spinning: boolean
  showReduced: boolean
  nextIn: Span
  intervalSeconds: number
  onRefresh: () => void
  /** When non-null, clicking Refresh opens this card in a Popover instead of firing immediately. */
  failureCard: ReactNode
}) {
  const next: Line[] = paused
    ? [{ name: "Refresh", words: "Off" }]
    : [{ name: "Next", words: `in ${spanWords(nextIn)}` }, { name: "Refresh", words: `every ${refreshWords(intervalSeconds)}` }]
  const toneClass = tone === "bad" ? "text-destructive" : tone === "warn" ? "text-warning" : undefined
  const button = (onClick?: () => void) => (
    /* An icon alone stays icon-sized as it spins; where motion is reduced it widens to say Refreshing…. */
    <BusyButton variant="outline" size={shown ? "default" : "icon"}
      className={cn("font-normal tabular-nums", toneClass, showReduced && !shown && "motion-reduce:w-auto motion-reduce:gap-1 motion-reduce:px-2")}
      aria-label={heard} icon={<RefreshCwIcon />} busy={turning} spinning={spinning} onClick={onClick}>
      {shown && <span aria-hidden className={cn(showReduced && "motion-reduce:hidden")}>{shown}</span>}
      {showReduced && <span aria-hidden className="hidden motion-reduce:inline">Refreshing…</span>}
    </BusyButton>
  )
  const off = autoOff && <Quiet className="whitespace-nowrap">Auto-refresh off</Quiet>
  if (!failureCard) return <>{off}<Tip lines={next}>{button(onRefresh)}</Tip></>
  return (
    <>
      {off}
      <Popover>
        <PopoverTrigger asChild>{button()}</PopoverTrigger>
        <PopoverContent align="end" className="w-72 gap-3 text-xs/relaxed">
          {failureCard}
        </PopoverContent>
      </Popover>
    </>
  )
}
