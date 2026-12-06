import type { ReactElement } from "react"
import { Fact, type Align, type Line, type Side } from "@/components/card"
import { Flag } from "@/components/flag"
import { FailedMark, failureOf, type Read } from "@/components/page"
import { Skeleton } from "@/components/ui/skeleton"
import { LAST_KNOWN, Quiet, RatingMark, Toned } from "@/components/status"
import { useNow } from "@/lib/clock"
import { ago } from "@/lib/format"
import { lastOnlineWords, pingPair, pingSpoken, RATING_WORDS, rate, serverStanding, STANDING_WORDS } from "@/lib/health"
import { failedAt, LIMITED_HISTORY, MARKS_NAMED, MOST_BARS, stabilityOf, type Stability, type StabilityMarked } from "@/lib/failures"
import { useMainWide } from "@/lib/main-width"
import { exitWords, ownerOf, poolOnline, type OwnerExit } from "@/lib/slots"
import { dotWords, type Dot } from "@/lib/troubles"
import type { LineageId, ServerView, SourceView, View } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** The mark of a server a slot is on now, before its name, so the row in use stands out at any width: green, as the row in use is
 * tinted, since violet is for actions and what is chosen. */
export function CarryingMark({ label }: { label: string }) {
  return <span role="img" aria-label={label} title={label} className="bg-success size-1.5 shrink-0 rounded-full" />
}

/** A server as people read it: its provider's label, and the provider's name in muted words after it. One a slot can't take over
 * on has its name muted and its standing after it, Missing or Unsupported, in quiet words. Until the server `list` is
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
  const standing = STANDING_WORDS[serverStanding(server)]
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {active && <CarryingMark label="Carrying traffic" />}
      <Flag code={server.country.code} />
      <span className={cn("truncate", standing !== null && "text-muted-foreground")}>{server.label}</span>
      {withProvider && provider && <span className="text-muted-foreground shrink-0">· {provider.name}</span>}
      {standing !== null && <span className="text-muted-foreground shrink-0">· {standing}</span>}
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

/** A group's or source's dot, heard and hovered as its reasons, the group's or source's own, or its rating's word while it has none.
 * A source whose first refresh runs has the faint Pending dot. `said`: the words drawn beside it, and a dot whose every reason is
 * among them is only drawn, so a screen reader hears them once. `card`: a dot that stands alone opens its reasons' card on hover,
 * a tap or the keyboard; inside another control, such as a link or an option, it can't. */
export function GroupDot({ state, said, card = false }: { state: Dot; said?: readonly string[]; card?: boolean }) {
  const words = dotWords(state)
  const mark = <RatingMark rating={state.rating} className={cn(state.kind === "first" && "motion-safe:animate-pulse")} />
  if (said && state.why.length > 0 && state.why.every((w) => said.includes(w))) return <span aria-hidden className="flex shrink-0">{mark}</span>
  if (card && state.why.length > 0) {
    return <Fact lines={state.why.map((why) => ({ words: why }))} label={words} cue="box" className="-mx-2.5 size-7 shrink-0 items-center justify-center">{mark}</Fact>
  }
  return <span className="flex shrink-0" role="img" aria-label={words} title={words}>{mark}</span>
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

/** A server's mark, bare against the column's right edge, on the muted ground under the pointer. A tap or keyboard focus opens
 * its card beside it, or where `side` and `align` say, and a screen reader hears its level and its card. Its tap area is 28px
 * tall, and takes no more of the row's height than its line. */
export function StabilityCell({ stability, side = "left", align, className }: { stability: Stability; side?: Side; align?: Align; className?: string }) {
  return (
    <Fact lines={() => cardLines(stability)} label={stability.heard} side={side} align={align} cue="mark" className={cn("-my-1.5 ml-auto w-fit flex-row items-center justify-end pointer-coarse:after:-left-3.5 pointer-coarse:after:-right-2.5", className)}>
      <StabilityMark stability={stability} />
    </Fact>
  )
}

/** A server's offline status words shared across `ServerFact`, the Servers table's offline `PingCell`, and `ExitMenu`:
 * `"Offline · Not responding"`, `"Offline · Missing since …"`, or `"Offline · Xray can't run it"`. Returns `null` when online. */
export function offlineStatusLine(server: ServerView, now: number, offline: string | null = null): string | null {
  const statusWords = offline !== null ? offline : rate(server).rating === "bad" ? "Offline" : null
  if (statusWords === null) return null
  const standing = serverStanding(server)
  const detail = standing === "unsupported" ? "Xray can't run it"
    : standing === "missing" ? (server.missingSince ? `Missing since ${ago(server.missingSince, now)}` : "Removed from source")
    : rate(server).rating === "bad" ? "Not responding"
    : null
  return detail && detail !== statusWords ? `${statusWords} · ${detail}` : statusWords
}

/** The one card of a server a route is on or trying to use, active or offline, across the Route page, Dashboard tiles, and Route
 * popovers: delta-only peek omitting `Server` or full `p50 / p95` `Ping` when the trigger already displays them verbatim (`showsName`,
 * `showsPing`), while keeping `LAST_KNOWN`, offline status, `Last online`, hidden p95 (`compact` / narrow), and stability. */
export function ServerFact({ server, lastKnown = false, offline = null, compact = false, showsName = false, showsPing = false, side = "left", align, children }: {
  server: ServerView; lastKnown?: boolean; offline?: string | null; compact?: boolean; showsName?: boolean; showsPing?: boolean; side?: Side; align?: Align; children: ReactElement
}) {
  const now = useNow()
  const wide = useMainWide(40) && !compact
  const stability = stabilityOf(server.health, now)
  const named = lastKnown ? LAST_KNOWN : "Server"
  const statusWords = offline !== null ? offline : rate(server).rating === "bad" ? "Offline" : null
  const statusLine = offlineStatusLine(server, now, offline)
  const isBad = statusLine !== null
  const lastOnline = isBad ? lastOnlineWords(server.health, now) : null
  const pingText = pingPair(server.health)
  const hasPing = server.health.pingP50Ms !== null && server.health.pingP95Ms !== null
  const includeName = !showsName || lastKnown
  const includePing = !showsPing && (!isBad || hasPing)
  const lines = (): Line[] => [
    ...(includeName ? [{ name: named, words: server.label }] : []),
    ...(statusLine !== null ? [{ name: "Status", words: statusLine, drawn: <Toned tone="bad">{statusLine}</Toned> }] : []),
    ...(lastOnline !== null ? [{ name: "Last online", words: lastOnline }] : []),
    ...(includePing ? [{
      name: isBad ? "Last ping" : "Ping",
      words: pingText,
      drawn: isBad ? <span className="text-muted-foreground line-through">{pingText}</span> : pingText,
    }] : []),
    ...cardLines(stability),
  ]
  const prefix = statusWords !== null ? `${statusWords}. ` : ""
  const onlineLabel = lastOnline !== null ? ` Last online ${lastOnline}.` : ""
  const pingLabel = isBad && !hasPing ? "" : ` ${isBad ? "Last ping" : "Ping"} ${pingSpoken(server.health, wide)}.`
  return <Fact asChild lines={lines} label={`${prefix}${named}: ${server.label}.${onlineLabel}${pingLabel} ${stability.heard}`} side={side} align={align}>{children}</Fact>
}

/** The one card of an offline pool (group, source, or All servers), across the Route page, Dashboard tiles, and Route popovers:
 * the pool's name, its status, how many of its servers are online, and the most recent failure across its members. */
export function PoolFact({ exit, view, servers, reason = "Offline", side = "left", align, children }: {
  exit: OwnerExit; view: Pick<View, "groups" | "sources" | "builtIns">; servers: ReadonlyMap<LineageId, ServerView>; reason?: string; side?: Side; align?: Align; children: ReactElement
}) {
  const now = useNow()
  const name = exitWords(exit, view.groups, view.sources, servers as Map<LineageId, ServerView>)
  const owner = ownerOf(exit, view)
  const { online, of } = owner ? poolOnline(owner.view, servers) : { online: 0, of: 0 }
  const members = owner ? owner.view.resolved.flatMap((id) => { const s = servers.get(id); return s ? [s] : [] }) : []
  const latestFail = members.reduce<string | null>((best, s) => {
    const at = s.health.lastFailureAt
    return at && (best === null || at > best) ? at : best
  }, null)
  const lines = (): Line[] => [
    { name: "Pool", words: name },
    { name: "Status", words: reason, drawn: <Toned tone="bad">{reason}</Toned> },
    { name: "Online", words: `${online} of ${of}` },
    ...(latestFail ? [{ name: "Last failure", words: failedAt(latestFail, now) }] : []),
  ]
  const failPart = latestFail ? ` Last failure ${failedAt(latestFail, now)}.` : ""
  return <Fact asChild lines={lines} label={`${reason}, ${online} of ${of} online. Pool: ${name}.${failPart}`} side={side} align={align}>{children}</Fact>
}
