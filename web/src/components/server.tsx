import type { ReactElement } from "react"
import { Fact, type Align, type Line, type Side } from "@/components/card"
import { Flag } from "@/components/flag"
import { Unread, failureOf, type Read } from "@/components/page"
import { Skeleton } from "@/components/ui/skeleton"
import { ageLine, lastKnownWords, Quiet, RatingMark, Toned } from "@/components/status"
import { useNow } from "@/lib/clock"
import { ago } from "@/lib/format"
import { lastOnlineWords, pingAge, pingPair, pingSpoken, RATING_WORDS, rate, serverStanding, STANDING_WORDS } from "@/lib/health"
import { failedAt, limitedHistory, MARKS_NAMED, MOST_BARS, stabilityOf, stabilityWord, type Stability, type StabilityMarked } from "@/lib/failures"
import { t } from "@/lib/i18n"
import { useMainWide } from "@/lib/main-width"
import { exitWords, ownerOf, poolOnline, type OwnerExit } from "@/lib/slots"
import { dotWords, type Dot } from "@/lib/troubles"
import type { LineageId, ServerView, SourceView, View } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** A server as people read it: its provider's label, and the provider's name in muted words after it. One a slot can't take over
 * on has its name muted and its standing after it, Missing or Unsupported, in quiet words. Until the server `list` is
 * read it is Pending in its shape, a flag's place and its name's; once that read has failed, a quiet dash stands in the name's
 * place, the failure and its Retry said once where the list's section stands. */
export function ServerName({ id, servers, sources, withProvider = true, titled = true, list }: {
  id: LineageId; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]; withProvider?: boolean; titled?: boolean; list?: Read<unknown>
}) {
  const server = servers.get(id)
  const failed = list && failureOf(list)
  if (!server && failed) return <Unread words={t("server.unavailable")} />
  if (!server && list?.state === "waiting") return <span role="status" aria-label={t("server.loadingServers")} className="inline-flex"><ServerNameWaiting /></span>
  if (!server) return <Quiet>{t("slot.unknownServer")}</Quiet>
  const provider = sources.find((s) => s.id === server.source)
  const standing = STANDING_WORDS[serverStanding(server)]
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <Flag code={server.country.code} titled={titled} />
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
export const stabilityHeader = (): Line[] => MARKS_NAMED.map(({ mark, name }) => ({
  words: mark.confidence === "measured" ? t("server.stabilityHeaderBars", { bars: mark.bars, max: MOST_BARS, name }) : name,
  drawn: <span className="flex items-center gap-1.5 whitespace-nowrap"><StabilityMark stability={mark} />{name}</span>,
}))

/** The card's rows, under what a server with little on record is called. */
export const cardLines = (stability: Stability): Line[] => [
  ...(stability.confidence === "low" ? [{ words: limitedHistory(), drawn: <Quiet>{limitedHistory()}</Quiet> }] : []),
  ...stability.lines.map(({ name, value }) => ({ name, words: value })),
]

/** A server's mark, bare against the column's right edge, on the muted ground under the pointer. With `worded`, shows the shared
 * stability summary (`High`, `Moderate`, `Low`, `Limited history`, or a single `—` when unchecked) beside the bars so
 * `ServerDetails` and `ServerFact` agree. A tap or keyboard focus opens its 7-day breakdown card. */
export function StabilityCell({ stability, worded = false, side = "bottom", align, className }: { stability: Stability; worded?: boolean; side?: Side; align?: Align; className?: string }) {
  const label = worded && stability.confidence !== "none" ? `${stabilitySummary(stability).words}. ${stability.heard}` : stability.heard
  return (
    <Fact lines={() => cardLines(stability)} label={label} side={side} align={align} cue="mark" className={cn("-my-0.5 ml-auto min-h-6 w-fit flex-row items-center justify-end gap-1.5 pointer-coarse:min-h-7 pointer-coarse:after:-left-3.5 pointer-coarse:after:-right-2.5", className)}>
      {worded && stability.confidence === "none" ? <Quiet>—</Quiet> : worded ? stabilitySummary(stability).drawn : <StabilityMark stability={stability} />}
    </Fact>
  )
}

/** A server's offline status words shared across `ServerFact`, the Servers table's offline `PingCell`, and `ExitMenu`:
 * plain `"Offline"` when probes fail, or `"Offline · Missing since …"` / `"Offline · Xray can't run it"` when a distinct cause applies.
 * Returns `null` when online. */
export function offlineStatusLine(server: ServerView, now: number, offline: string | null = null): string | null {
  const statusWords = offline !== null ? offline : rate(server).rating === "bad" ? t("rating.bad") : null
  if (statusWords === null) return null
  const standing = serverStanding(server)
  const detail = standing === "unsupported" ? t("server.xrayCantRun")
    : standing === "missing" ? (server.missingSince ? t("server.missingSince", { ago: ago(server.missingSince, now) }) : t("server.removedFromSource"))
    : null
  return detail && detail !== statusWords ? `${statusWords} · ${detail}` : statusWords
}

/** Compact one-line stability summary shared by `ServerFact` hovercards and worded `StabilityCell` in `ServerDetails`:
 * bars + plain scale word (raw 7d failure/active numbers live behind `StabilityCell`'s breakdown card on `/servers`). */
function stabilitySummary(stability: Stability): { words: string; drawn: ReactElement } {
  const word = stabilityWord(stability)
  if (stability.confidence === "none") return { words: word, drawn: <Quiet>{word}</Quiet> }
  return {
    words: word,
    drawn: (
      <span className="inline-flex items-center gap-1.5">
        <StabilityMark stability={stability} />
        <span>{word}</span>
      </span>
    ),
  }
}

/** The one entity hovercard of a server a route is on or trying to use, active or offline, across the Route page, Dashboard tiles,
 * and Route popovers: keeps 3 scannable rows (Server / Last active, Ping or Offline status + last online, and Stability summary),
 * and, under a ping over a day old, when it was measured, as the Servers table and the Exit menu say.
 * Not raw 7d math rows (raw Failures/Active 7d breakdown lives behind `StabilityCell`, and offline last ping lives in `ServerDetails`). */
export function ServerFact({ server, lastKnown = false, offline = null, compact = false, side = "bottom", align, children }: {
  server: ServerView; lastKnown?: boolean; offline?: string | null; compact?: boolean; side?: Side; align?: Align; children: ReactElement
}) {
  const now = useNow()
  const wide = useMainWide(40) && !compact
  const stability = stabilityOf(server.health, now)
  const summary = stabilitySummary(stability)
  const named = lastKnown ? lastKnownWords() : t("server.label")
  const statusWords = offline !== null ? offline : rate(server).rating === "bad" ? t("rating.bad") : null
  const statusLine = offlineStatusLine(server, now, offline)
  const isBad = statusLine !== null
  const lastOnline = isBad ? lastOnlineWords(server.health, now) : null
  const lastOnlinePhrase = lastOnline === null ? null : server.health.lastOnlineAt === null ? t("server.neverOnline") : t("server.lastOnlineLower", { when: lastOnline })
  const pingText = pingPair(server.health)
  const age = isBad ? null : pingAge(server.health, now)
  const lines = (): Line[] => [
    { name: named, words: server.label },
    ...(isBad ? [{
      name: t("server.col.status"),
      words: lastOnlinePhrase ? `${statusLine} · ${lastOnlinePhrase}` : statusLine,
      drawn: <span><Toned tone="bad">{statusLine}</Toned>{lastOnlinePhrase && <Quiet> · {lastOnlinePhrase}</Quiet>}</span>,
    }] : [{
      name: t("server.col.ping"),
      words: pingText,
    }, ...(age ? [ageLine(t("exit.pingMeasured", { age }), age)] : [])]),
    { name: t("server.col.stability"), words: summary.words, drawn: summary.drawn },
  ]
  const prefix = statusWords !== null ? `${statusWords}. ` : ""
  const onlineLabel = lastOnline !== null ? t("server.serverFactLastOnline", { when: lastOnline }) : ""
  const spoken = pingSpoken(server.health, wide)
  const pingLabel = isBad ? "" : t("server.serverFactPing", { ping: age ? t("server.measuredLabel", { ping: spoken, age }) : spoken })
  return <Fact asChild lines={lines} label={t("server.serverFactLabel", { prefix, named, label: server.label, online: onlineLabel, ping: pingLabel, stability: stability.heard })} side={side} align={align}>{children}</Fact>
}

/** The one card of an offline pool (group, source, or All servers), across the Route page, Dashboard tiles, and Route popovers:
 * the pool's name, its status, how many of its servers are online, and the most recent failure across its members. */
export function PoolFact({ exit, view, servers, reason = t("rating.bad"), side = "bottom", align, children }: {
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
    { name: t("server.pool"), words: name },
    { name: t("server.col.status"), words: reason, drawn: <Toned tone="bad">{reason}</Toned> },
    { name: t("server.online"), words: t("server.onlineRatio", { online, total: of }) },
    ...(latestFail ? [{ name: t("stability.lastFailure"), words: failedAt(latestFail, now) }] : []),
  ]
  const failPart = latestFail ? t("server.poolFactFail", { at: failedAt(latestFail, now) }) : ""
  return <Fact asChild lines={lines} label={`${t("server.poolFactLabel", { reason, online, total: of, name })}${failPart}`} side={side} align={align}>{children}</Fact>
}
