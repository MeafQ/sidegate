import { useState, type ReactNode } from "react"
import { GaugeIcon, HistoryIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { Fact, HOVER_GROUND, Tip, type Line } from "@/components/card"
import { StabilityCell } from "@/components/server"
import { ServerStats, useServerWeek, type ServerWeek } from "@/components/server-stats"
import { CarryGroups, UseLink } from "@/components/entity"
import { ageLine, Quiet, RatingMark, Signed, Toned } from "@/components/status"
import { actions } from "@/lib/api"
import { stabilityOf } from "@/lib/failures"
import { lastOnlineWords, RATING_WORDS, pingAge, pingPair, rate, serverStanding, testWords, type ServerRating } from "@/lib/health"
import { COUNTRY_SOURCE_WORDS } from "@/lib/feed"
import { Drawn } from "@/components/facet"
import { countryDrawing } from "@/components/flag"
import { ago, countryName, ms, protocolWords } from "@/lib/format"
import { t } from "@/lib/i18n"
import { useNow } from "@/lib/clock"
import { focusBack } from "@/lib/focus"
import { isPending, useControl } from "@/lib/use-write"
import type { ServerView, ProbeResult, SourceView } from "@/lib/schema"
import { groupCarries, type Carry } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** A fact that opens a card on a details row or beside Test: 24px, as Test's line is, with no negative margin, so no fact's hit area
 * reaches into the row above or below it. Under a finger, `min-h-7` with `gap-y-5` rows keeps adjacent 44px `tap` areas clear. */
const FACT_IN_ROW = "min-h-6 py-0 inline-flex flex-row items-center justify-center align-middle pointer-coarse:min-h-7"

/** One metadata item in the details header: draws a `·` in the 14px before it so an outer `-left-3.5 overflow-x-clip` wrapper clips
 * the leading dot on every wrapped line and no line ever starts or ends with a dangling separator. */
const META_ITEM = "inline-flex min-w-0 shrink-0 items-center before:text-muted-foreground before:inline-flex before:w-3.5 before:shrink-0 before:justify-center before:content-['·'_/_'']"

/** A Dot and its word, with the reason in its card under the Dot, where there is one. */
function DotWord({ rating, words, reason }: { rating: ServerRating; words: string; reason: Line[] }) {
  const drawn = <span className="inline-flex items-center gap-1.5"><RatingMark rating={rating} />{words}</span>
  if (reason.length === 0) return drawn
  return <Fact lines={reason} label={`${words}: ${reason.map((l) => l.words).join(", ")}`} className={FACT_IN_ROW}>{drawn}</Fact>
}

/** Abnormal or actionable standing beside the dialog title (`Offline`, `Unsupported`, `Missing`). Normal states (`Online` and
 * `Unchecked`) are carried by the title's status dot alone without duplicating words beside the name. */
function headerStatus(server: ServerView): ReactNode | null {
  const standing = serverStanding(server)
  if (standing === "unsupported") {
    return (
      <Fact lines={[{ words: t("server.xrayCantRun") }]} label={t("server.unsupportedLabel")} className={cn(FACT_IN_ROW, "text-muted-foreground text-xs font-normal")}>
        <span>{t("standing.unsupported")}</span>
      </Fact>
    )
  }
  if (standing !== "usable") {
    const reason = server.missingSince ? [{ name: t("server.since"), words: ago(server.missingSince) }] : []
    const words = <span className="text-muted-foreground text-xs font-normal">{t("standing.missing")}</span>
    return reason.length > 0 ? <Fact lines={reason} label={t("server.missingSinceLabel", { ago: ago(server.missingSince!) })} className={FACT_IN_ROW}>{words}</Fact> : words
  }
  const { rating } = rate(server)
  return rating === "bad" ? <Toned tone="bad" className="text-xs font-normal">{RATING_WORDS[rating]}</Toned> : null
}

function headerRating(server: ServerView): ServerRating {
  return serverStanding(server) === "usable" ? rate(server).rating : "none"
}

/** What a Test answered: the ping it got, or a Dot and its word with the reason in its card. Where one card serves a whole
 * option, as in a menu, the option's card holds the reason and the answer has none of its own (`carded` false). */
export function TestAnswer({ result, carded = true }: { result: ProbeResult; carded?: boolean }) {
  const failed = testWords(result)
  if (!failed) return <span className="whitespace-nowrap tabular-nums">{ms(result.pingMs)}</span>
  return <DotWord rating={failed.rating} words={failed.words} reason={carded ? [{ words: failed.reason }] : []} />
}

/** Test: the gauge, and the answer standing beside it for the minute the store keeps it (`ANSWER_MS`). A Test is a write whose
 * answer is a result, not a change to the view: the store keeps the last one, and this place shows one that came while it was
 * open, so a reading taken before it opened never reads as current. While it is out the gauge spins and takes no press, but keeps
 * the keys it has, so they never fall to the page as the Test ends. In the details it is a button with its word; in the table,
 * where its header names it, the gauge alone. */
export function ServerTest({ server, worded = false }: { server: Pick<ServerView, "id" | "label">; worded?: boolean }) {
  const test = useControl(actions.probe(server.id))
  const [before] = useState(test.answer)
  const result = test.answer !== before ? test.answer : null
  const testing = isPending(test.phase)
  const run = () => { if (!testing) test.press(undefined, { what: server.label }) }
  /* At full strength while it spins, unlike a `BusyButton`: the gauge's answer is what it waits for, not a write to hold off. */
  const waits = { "aria-disabled": testing || undefined, "aria-busy": testing || undefined, className: cn(testing && "cursor-default") }
  /* From the press the gauge's place in the button spins, whether the daemon answers, waits or is out of reach. */
  const mark = testing ? <Spinner role={undefined} aria-label={undefined} aria-hidden className={worded ? "size-3" : "size-3.5"} /> : <GaugeIcon />
  return (
    <span data-slot="server-test" className={cn("flex items-center justify-end gap-1.5", worded ? "min-h-7" : "h-6")} data-control={actions.probe(server.id).control}>
      {testing ? <span className="sr-only" role="status" aria-label={t("server.testing")}>{t("server.testing")}</span> : result && <TestAnswer result={result} />}
      {worded ? <Button size="sm" variant="outline" {...waits} onClick={run}>{mark}{t("server.col.test")}</Button>
        : <Tip lines={[{ words: t("server.col.test") }]}><Button size="icon" variant="ghost" aria-label={t("server.col.test")} {...waits} className={cn(HOVER_GROUND, "-my-0.5", waits.className)} onClick={run}>{mark}</Button></Tip>}
    </span>
  )
}

/** A fact of the details as a row: its muted name, then its plain value 12px after the names' column. */
function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div data-slot="row" className="contents">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0">{children}</span>
    </div>
  )
}

/** A server's details, what is known of it and its Test, its source a link to its tab, and what uses it, each route a line of links,
 * as the table's Used by names them where a narrow page hides that column. A link followed closes them. Closed, by Esc or ×, they
 * give the keys back to `from`, the control they were opened from, while it stands. */
export function ServerDetails({ server, source, carries, from, onClose }: {
  server: ServerView
  /** Its source, null for one no longer listed. */
  source: SourceView | null
  /** The routes it carries now. */
  carries: readonly Carry[]
  from?: HTMLElement | null
  onClose: () => void
}) {
  const h = server.health
  const now = useNow()
  const [opening, setOpening] = useState(0)
  const read = useServerWeek(server, opening)
  /* Retry reads the week anew, and while it is out the failed read stands with its Retry Pending, so the dialog stays as it was. */
  const [last, setLast] = useState<Exclude<ServerWeek, { state: "loading" }> | null>(null)
  if (read.state !== "loading" && read !== last) setLast(read)
  const week = read.state === "loading" ? last ?? read : read
  const retry = { retry: () => setOpening((n) => n + 1), retrying: read.state === "loading" }
  const old = pingAge(h, now)
  const rated = rate(server)
  const offline = rated.rating === "bad"
  const status = headerStatus(server)
  const dotLabel = status === null ? [RATING_WORDS[rated.rating], ...rated.why].join(" · ") : undefined
  return (
    /* It opens at once. The week's block waits in its own frame, so the read that lands doesn't resize it. */
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          const root = e.currentTarget as HTMLElement
          const target = (serverStanding(server) === "usable" ? root.querySelector<HTMLElement>("[data-slot=server-test] button") : null)
            ?? root.querySelector<HTMLElement>("[data-slot=dialog-close]")
          if (!target) return
          e.preventDefault()
          target.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={(e) => { if (from?.isConnected) { e.preventDefault(); focusBack(from) } }}
      >
        <DialogHeader className="gap-1.5">
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <RatingMark rating={headerRating(server)} label={dotLabel} />
            <DialogTitle className="min-w-0 break-words">{server.label}</DialogTitle>
            {status && (
              <>
                <span className="text-muted-foreground text-xs" aria-hidden>·</span>
                {status}
              </>
            )}
          </div>
          <div data-slot="details-source-bar" className="flex min-h-7 items-center justify-between gap-3">
            <span className="text-muted-foreground flex min-w-0 flex-1 items-center text-xs/relaxed pointer-coarse:text-sm/relaxed">
              {source ? <UseLink use={{ kind: "pool", exit: { kind: "source", source: source.id }, name: source.name, pool: source.origin.kind }} onFollow={onClose} /> : <span>{t("filter.removed")}</span>}
            </span>
            {serverStanding(server) === "usable" && <span className="shrink-0"><ServerTest server={server} worded /></span>}
          </div>
          <DialogDescription asChild>
            <div data-slot="details-meta" className="-mx-1 overflow-x-clip px-1 pointer-coarse:mt-2.5">
              <div className="relative -left-3.5 flex w-[calc(100%+0.875rem)] flex-wrap items-center gap-y-1">
                <span className={META_ITEM}>
                  <Fact lines={[{ words: COUNTRY_SOURCE_WORDS[server.country.source] }]} label={`${countryName(server.country.code)}: ${COUNTRY_SOURCE_WORDS[server.country.source]}`} className={cn(FACT_IN_ROW, "text-muted-foreground")}>
                    <Drawn facet="country" drawing={countryDrawing(server.country.code)} />
                  </Fact>
                </span>
                <span className={META_ITEM}>{protocolWords(server.protocol, server.transport)}</span>
                {server.udp === "passed" && <span className={META_ITEM}>UDP</span>}
                {server.udp === "failed" && <span className={META_ITEM}><Toned tone="warn">{t("server.noUdp")}</Toned></span>}
                {h.checkedAt && (
                  <span className={META_ITEM}>
                    <Signed icon={HistoryIcon} className="text-muted-foreground"><span className="sr-only">{t("server.checkedSr")}</span>{ago(h.checkedAt, now)}</Signed>
                  </span>
                )}
              </div>
            </div>
          </DialogDescription>
        </DialogHeader>
        {/* Not separate Country, Health, UDP, or Connect rows (settled L1: Country/Health/UDP live in the header; Connect shares Ping's probe sample and doesn't drive routing). */}
        <div data-slot="rows" className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 pointer-coarse:gap-y-5 tabular-nums">
          {offline && <Detail label={t("server.lastOnline")}>{lastOnlineWords(h, now)}</Detail>}
          <Detail label={t("server.pingPairLabel")}>
            {/* An offline server's last ping is struck through, as its row's is: it says nothing of a server that answers no check now. */}
            {offline && h.pingP50Ms !== null ? <Quiet><span className="line-through">{pingPair(h)}</span></Quiet>
              : old ? <Fact lines={[ageLine(t("server.measuredAge", { age: old }), old)]} label={t("server.measuredLabel", { ping: pingPair(h), age: old })} className={cn("text-muted-foreground", FACT_IN_ROW)}>{pingPair(h)}</Fact> : pingPair(h)}
          </Detail>
          <Detail label={t("server.col.stability")}><StabilityCell stability={stabilityOf(h, now)} worded className="-ml-1.5 mr-0 justify-start" /></Detail>
          <Detail label={t("entity.usedBy")}>
            {carries.length === 0 ? <Quiet>—</Quiet> : <CarryGroups groups={groupCarries(carries)} onFollow={onClose} />}
          </Detail>
        </div>
        <ServerStats server={server} week={week} retry={retry} />
      </DialogContent>
    </Dialog>
  )
}
