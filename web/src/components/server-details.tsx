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
import { useNow } from "@/lib/clock"
import { focusBack } from "@/lib/focus"
import { isPending, useControl } from "@/lib/use-write"
import type { ServerView, ProbeResult, SourceView } from "@/lib/schema"
import { groupCarries, type Carry } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** A fact that opens a card on a details row or beside Test: 24px, as Test's line is, with no negative margin, so no fact's hit area
 * reaches into the row above or below it. Under a finger, `min-h-7` with `gap-y-5` rows keeps adjacent 44px `tap` areas clear. */
const FACT_IN_ROW = "min-h-6 py-0 inline-flex justify-center align-middle pointer-coarse:min-h-7"

/** A Dot and its word, with the reason in its card under the Dot, where there is one. */
function DotWord({ rating, words, reason }: { rating: ServerRating; words: string; reason: Line[] }) {
  const drawn = <span className="inline-flex items-center gap-1.5"><RatingMark rating={rating} />{words}</span>
  if (reason.length === 0) return drawn
  return <Fact lines={reason} label={`${words}: ${reason.map((l) => l.words).join(", ")}`} className={FACT_IN_ROW}>{drawn}</Fact>
}

/** Health badge in the dialog header: status dot beside the title and plain status word (`Online`, `Offline`, `Unchecked`,
 * `Unsupported`, `Missing`), opening a card only when standing adds a distinct reason (`Xray can't run it` or `Missing since`). */
function HeaderStatus({ server }: { server: ServerView }) {
  const standing = serverStanding(server)
  if (standing === "unsupported") {
    return (
      <Fact lines={[{ words: "Xray can't run it" }]} label="Unsupported: Xray can't run it" className={cn(FACT_IN_ROW, "text-muted-foreground text-xs font-normal")}>
        <span>Unsupported</span>
      </Fact>
    )
  }
  if (standing !== "usable") {
    const reason = server.missingSince ? [{ name: "Since", words: ago(server.missingSince) }] : []
    const words = <span className="text-muted-foreground text-xs font-normal">Missing</span>
    return reason.length > 0 ? <Fact lines={reason} label={`Missing: Since ${ago(server.missingSince!)}`} className={FACT_IN_ROW}>{words}</Fact> : words
  }
  const { rating } = rate(server)
  return rating === "bad"
    ? <Toned tone="bad" className="text-xs font-normal">{RATING_WORDS[rating]}</Toned>
    : <Quiet className="text-xs font-normal">{RATING_WORDS[rating]}</Quiet>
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
    <span data-slot="server-test" className="flex h-6 items-center justify-end gap-1.5" data-control={actions.probe(server.id).control}>
      {testing ? <span className="sr-only" role="status" aria-label="Testing">Testing</span> : result && <TestAnswer result={result} />}
      {worded ? <Button size="sm" variant="outline" {...waits} onClick={run}>{mark}Test</Button>
        : <Tip lines={[{ words: "Test" }]}><Button size="icon" variant="ghost" aria-label="Test" {...waits} className={cn(HOVER_GROUND, "-my-0.5", waits.className)} onClick={run}>{mark}</Button></Tip>}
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
  const offline = rate(server).rating === "bad"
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
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <RatingMark rating={headerRating(server)} />
            <DialogTitle className="min-w-0 break-words">{server.label}</DialogTitle>
            <span className="text-muted-foreground text-xs" aria-hidden>·</span>
            <HeaderStatus server={server} />
          </div>
          <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 pointer-coarse:gap-y-4">
            <DialogDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                {source ? <UseLink use={{ kind: "pool", exit: { kind: "source", source: source.id }, name: source.name, pool: source.origin.kind }} onFollow={onClose} /> : <span>Removed</span>}
                <span aria-hidden>·</span>
                <Fact lines={[{ words: COUNTRY_SOURCE_WORDS[server.country.source] }]} label={`${countryName(server.country.code)}: ${COUNTRY_SOURCE_WORDS[server.country.source]}`} className={cn(FACT_IN_ROW, "text-muted-foreground")}>
                  <Drawn facet="country" drawing={countryDrawing(server.country.code)} />
                </Fact>
                <span className="shrink-0">· {protocolWords(server.protocol, server.transport)}</span>
                {server.udp === "passed" && <span className="shrink-0">· UDP</span>}
                {server.udp === "failed" && <span className="shrink-0">· <Toned tone="warn">No UDP</Toned></span>}
              </span>
              {h.checkedAt && <Signed icon={HistoryIcon} className="text-muted-foreground"><span className="sr-only">Checked </span>{ago(h.checkedAt, now)}</Signed>}
            </DialogDescription>
            {serverStanding(server) === "usable" && <ServerTest server={server} worded />}
          </div>
        </DialogHeader>
        {/* Not separate Country, Health, UDP, or Connect rows (settled L1: Country/Health/UDP live in the header; Connect shares Ping's probe sample and doesn't drive routing). */}
        <div data-slot="rows" className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 pointer-coarse:gap-y-5 tabular-nums">
          {offline && <Detail label="Last online">{lastOnlineWords(h, now)}</Detail>}
          <Detail label="Ping p50 / p95">
            {/* An offline server's last ping is struck through, as its row's is: it says nothing of a server that answers no check now. */}
            {offline && h.pingP50Ms !== null ? <Quiet><span className="line-through">{pingPair(h)}</span> · before it went offline</Quiet>
              : old ? <Fact lines={[ageLine(`Measured ${old}`, old)]} label={`${pingPair(h)}, measured ${old}`} className={cn("text-muted-foreground", FACT_IN_ROW)}>{pingPair(h)}</Fact> : pingPair(h)}
          </Detail>
          <Detail label="Stability"><StabilityCell stability={stabilityOf(h, now)} worded className="-ml-1.5 mr-0 justify-start" /></Detail>
          <Detail label="Used by">
            {carries.length === 0 ? <Quiet>—</Quiet> : <CarryGroups groups={groupCarries(carries)} onFollow={onClose} />}
          </Detail>
        </div>
        <ServerStats server={server} week={week} retry={retry} />
      </DialogContent>
    </Dialog>
  )
}
