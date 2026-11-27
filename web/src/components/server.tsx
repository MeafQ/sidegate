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

/** The mark of a server a slot is on now, before its name, so the row in use stands out at any width: green, as the row in use is
 * tinted, since violet is for actions and what is chosen. */
export function CarryingMark({ label }: { label: string }) {
  return <span role="img" aria-label={label} title={label} className="bg-success size-1.5 shrink-0 rounded-full" />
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
    <span className={cn("flex shrink-0", !server.health.current && "opacity-50 grayscale")} role="img" aria-label={RATING_WORDS[rating]} title={[RATING_WORDS[rating], ...why].join(" · ")}>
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

const BAR_HEIGHT = ["h-[3px]", "h-1.5", "h-[9px]", "h-3"] as const

/** Four bars read like phone signal, in the text's colour, lit from the left, never amber, since the dot says whether a server works
 * now. A server with none lit has its first in the destructive red, so its pill reads as a record of failures to open and not as an
 * empty meter. Limited history (<6h) dims the same sleek silhouette; not checked shows a muted em-dash. */
export function StabilityMark({ stability: { confidence, bars } }: { stability: StabilityMarked }) {
  if (confidence === "none") {
    return <span aria-hidden data-slot="bars" data-confidence="none" className="text-muted-foreground inline-flex h-3 w-[18px] shrink-0 items-center justify-center leading-none">—</span>
  }
  return (
    <span aria-hidden data-slot="bars" data-confidence={confidence} data-lit={bars} className={cn("inline-flex h-3 w-[18px] shrink-0 items-end gap-0.5", confidence === "low" && "opacity-40")}>
      {BAR_HEIGHT.map((height, i) => <span key={height} className={cn("w-[3px] rounded-[1px] bg-current", height, bars === 0 && i === 0 ? "bg-destructive/75" : i >= bars && "opacity-20")} />)}
    </span>
  )
}

/** The one Stability card, wherever it opens: the table's header and the Exit menu's. */
export const STABILITY_HEADER: Line[] = MARKS_NAMED.map(({ mark, name }) => ({
  words: mark.confidence === "measured" ? `${mark.bars} of ${MOST_BARS}: ${name}` : name,
  drawn: <span className="flex items-center gap-1.5 whitespace-nowrap"><StabilityMark stability={mark} />{name}</span>,
}))

/** The card's rows, under what a server with little on record is called. */
export const cardLines = (stability: Stability): Line[] => [
  ...(stability.confidence === "low" ? [{ words: LIMITED_HISTORY, drawn: <Quiet>{LIMITED_HISTORY}</Quiet> }] : []),
  ...stability.lines.map(({ name, value }) => ({ name, words: value })),
]

/** A server's mark, against the column's right edge, in a faint pill that darkens under the pointer. A tap or keyboard focus opens
 * its card beside it, and a screen reader hears its level and its card. Its tap area is 28px tall, 40px square on a phone, and takes
 * no more of the row's height than its line. */
export function StabilityCell({ stability, className }: { stability: Stability; className?: string }) {
  return (
    <Fact lines={() => cardLines(stability)} label={stability.heard} side="left" cue="mark" className={cn("-my-1.5 ml-auto w-fit flex-row items-center justify-end max-sm:-my-2.5", className)}>
      <StabilityMark stability={stability} />
    </Fact>
  )
}
