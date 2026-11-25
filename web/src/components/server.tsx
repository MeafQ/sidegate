import { Fact, type Line } from "@/components/card"
import { Flag } from "@/components/flag"
import { FailedMark, failureOf, type Read } from "@/components/page"
import { Skeleton } from "@/components/ui/skeleton"
import { Quiet, RatingMark } from "@/components/status"
import { RATING_WORDS, rate } from "@/lib/health"
import { LIMITED_HISTORY, MARKS_NAMED, MOST_BARS, type Stability, type StabilityMarked } from "@/lib/failures"
import type { Dot } from "@/lib/troubles"
import type { LineageId, ServerView, SourceView } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** The mark of a server a slot is on now, before its name, so the row in use stands out at any width. */
export function CarryingMark({ label }: { label: string }) {
  return <span role="img" aria-label={label} title={label} className="bg-brand size-1.5 shrink-0 rounded-full" />
}

/** A server as people read it: its provider's label, and the provider's name in muted words after it. Until the server `list` is
 * read it is Pending in its shape, a flag's place and its name's; once that read has failed, the muted cross stands in the name's
 * place, its card holding the reason and Retry. */
export function ServerName({ id, servers, sources, active = false, withProvider = true, list }: {
  id: LineageId; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]; active?: boolean; withProvider?: boolean; list?: Read<unknown>
}) {
  const server = servers.get(id)
  const failed = list && failureOf(list)
  if (!server && failed) return <FailedMark failed={failed} what="Server" className="relative h-5" />
  if (!server && list?.state === "waiting") return <span role="status" aria-label="Loading servers…" className="inline-flex"><ServerNameWaiting /></span>
  if (!server) return <Quiet>Unknown server</Quiet>
  const provider = sources.find((s) => s.id === server.source)
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {active && <CarryingMark label="Carrying traffic" />}
      <Flag code={server.country.code} />
      <span className={cn("truncate", server.presence !== "present" && "text-muted-foreground line-through")}>{server.label}</span>
      {withProvider && provider && <span className="text-muted-foreground shrink-0">· {provider.name}</span>}
    </span>
  )
}

/** A server's name while the list that names it is on its way: a flag's place and its name's, in skeleton. */
export function ServerNameWaiting({ width = "w-28" }: { width?: string }) {
  return (
    <span aria-hidden className="inline-flex items-center gap-1.5">
      <Skeleton className="size-3.5 shrink-0 rounded-full" /><Skeleton className={cn("h-2 rounded-full", width)} />
    </span>
  )
}

/** A server's rating. A dormant one is greyed, and its tooltip says how old its last result is. */
export function RatingDot({ server }: { server: ServerView }) {
  const { rating, why } = rate(server)
  return (
    <span className={cn("flex shrink-0", !server.health.current && server.health.checkedAt !== null && "opacity-50 grayscale")} role="img" aria-label={RATING_WORDS[rating]} title={[RATING_WORDS[rating], ...why].join(" · ")}>
      <RatingMark rating={rating} />
    </span>
  )
}

/** A group's or source's dot, with the same reasons on hover. A source whose first refresh runs has the faint Pending dot. */
export function GroupDot({ state }: { state: Dot }) {
  const words = state.kind === "first" ? "Refreshing…" : RATING_WORDS[state.rating]
  return (
    <span className="flex shrink-0" role="img" aria-label={words} title={[words, ...state.why].join(" · ")}>
      <RatingMark rating={state.rating} className={cn(state.kind === "first" && "motion-safe:animate-pulse")} />
    </span>
  )
}

const BAR_HEIGHT = ["h-[4px]", "h-[7px]", "h-[10px]", "h-[14px]"] as const

/** A server's 7-day stability mark: 4 ascending bars for measured stability (High/Moderate/Low), a distinct "Limited" pill when
 * under 6 hours of checks exist (never reusing the 4-bar silhouette), and a muted em-dash when not checked. */
export function StabilityMark({ stability: { confidence, bars } }: { stability: StabilityMarked }) {
  if (confidence === "none") {
    return <span aria-hidden data-slot="bars" data-confidence="none" className="text-muted-foreground inline-flex h-3.5 w-[22px] shrink-0 items-center justify-center leading-none">—</span>
  }
  if (confidence === "low") {
    return (
      <span aria-hidden data-slot="bars" data-confidence="low" data-lit={bars}
        className="border-border/80 bg-muted/50 inline-flex h-[18px] shrink-0 items-center justify-center rounded border px-1 text-[10px] leading-none font-medium tabular-nums opacity-85">
        &lt;6h
      </span>
    )
  }
  const warnZero = bars === 0
  return (
    <span aria-hidden data-slot="bars" data-confidence={confidence} data-lit={bars} className="inline-flex h-3.5 w-[22px] shrink-0 items-end gap-[2px]">
      {BAR_HEIGHT.map((height, i) => {
        const lit = i < bars
        if (warnZero) {
          return <span key={height} className={cn("w-1 rounded-[1px]", i === 0 ? "bg-warning h-[6px]" : cn("bg-warning/40", height))} />
        }
        return <span key={height} className={cn("w-1 rounded-[1px] bg-current", height, !lit && "opacity-40")} />
      })}
    </span>
  )
}

const legendLabel = (_mark: StabilityMarked, name: string) => name

/** The one Stability card, wherever it opens beside a menu. Each mark and its name, plus how aggregate rows resolve. */
export const STABILITY_HEADER: Line[] = [
  { words: "7-day stability · based on health checks", drawn: <Quiet className="pb-0.5 text-[11px]">7-day stability · based on health checks</Quiet> },
  ...MARKS_NAMED.map(({ mark, name }) => ({
    words: mark.confidence === "measured" ? `${mark.bars} of ${MOST_BARS}: ${name}` : name,
    drawn: <span className="flex items-center gap-2 whitespace-nowrap"><StabilityMark stability={mark} /><span>{legendLabel(mark, name)}</span></span>,
  })),
  { words: "Groups and sources show their active server.", drawn: <Quiet className="border-border/60 mt-0.5 border-t pt-1 text-[11px]">Groups and sources show their active server.</Quiet> },
]

/** Compact horizontal Stability legend for the Servers table header, fitting cleanly in the toolbar lane without covering rows. */
export const STABILITY_TABLE_HEADER: Line[] = [
  { words: "7-day stability · based on health checks", drawn: <Quiet className="text-[11px] leading-tight">7-day stability · based on health checks</Quiet> },
  {
    words: MARKS_NAMED.map(({ mark, name }) => (mark.confidence === "measured" ? `${mark.bars} of ${MOST_BARS}: ${name}` : name)).join(", "),
    drawn: (
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 leading-tight">
        {MARKS_NAMED.map(({ mark, name }) => (
          <span key={name} className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <StabilityMark stability={mark} />
            <span>{legendLabel(mark, name)}</span>
          </span>
        ))}
      </span>
    ),
  },
]

/** The card's rows, under what a server with little on record is called. */
export const cardLines = (stability: Stability): Line[] => [
  ...(stability.confidence === "low" ? [{ words: LIMITED_HISTORY, drawn: <Quiet>{LIMITED_HISTORY}</Quiet> }] : []),
  ...stability.lines.map(({ name, value }) => ({ name, words: value })),
]

/** A server's mark, against the column's right edge. A tap or keyboard focus opens its card beside it, and a screen reader hears
 * its level and its card. Its tap area is 28px tall and takes no more of the row than the mark. */
export function StabilityCell({ stability, className }: { stability: Stability; className?: string }) {
  return (
    <Fact lines={cardLines(stability)} label={stability.heard} side="left" className={cn("-my-1.5 ml-auto w-fit flex-row items-center justify-end", className)}>
      <StabilityMark stability={stability} />
    </Fact>
  )
}
