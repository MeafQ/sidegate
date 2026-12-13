import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, EllipsisIcon, LifeBuoyIcon, MegaphoneIcon, PlusIcon, RepeatIcon, Settings2Icon, Trash2Icon, UserIcon, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ChartContainer, type ChartConfig } from "@/components/ui/chart"
import { ActionCard, Dotted, ExternalLink, Fact, HOVER_GROUND, Tip, type Line } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { DeleteButton } from "@/components/delete-dialog"
import { EntityMark } from "@/components/entity"
import { Unread, failureOf, useRead } from "@/components/page"
import { RefreshControl as SharedRefreshControl, RefreshFailureCard, type RefreshTone } from "@/components/refresh-control"
import { DayLetter, FailoverMark, Readout, UseMark, usePlace, type ChartKey } from "@/components/server-stats"
import { Quiet, Sign, TONE_TEXT, Toned } from "@/components/status"
import { actions, type RefreshWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { focusBack, focusLost } from "@/lib/focus"
import { ago, day, dayLetter, DEFAULT_REFRESH, failureWords, hoursWords, inUseWords, moment, monthDay, size, sizeOf, spanOf, spanSpoken, spanWords, unitOf, type Span } from "@/lib/format"
import { skippedWords, type SkippedEntry } from "@/lib/feed"
import { t } from "@/lib/i18n"
import { sourceAnalyticsRead, useRefreshes } from "@/lib/queries"
import type { Failure, ServerView, SourceView } from "@/lib/schema"
import { isPending, useControl, useControls } from "@/lib/use-write"
import type { Shown } from "@/lib/write"
import { USER_AGENTS } from "@/lib/user-agents"
import { announcementOf, dotWords, dropRate, fetchedOf, formatDropRate, lastWorked, leftAmount, standingOf, trafficTone, troubleOf, weekLayout, weekOf, weekRead, weekSpoken, workedMark, type Dot, type Expiry, type Refresh, type Tone, type Traffic, type Trouble, type Week, type WorkedMark } from "@/lib/troubles"
import { cn } from "@/lib/utils"

type Remote = Extract<SourceView["origin"], { kind: "remote" }>

/** The refusals a provider gives a User-Agent it doesn't answer to. */
const AGENT_REFUSALS: readonly Failure[] = ["http_401", "http_403", "http_404"]

/** The source's entity icon on its own page: stays neutral because the heading shows every trouble directly beside the name.
 * Heard as the source's own reasons; pulses faintly while the first refresh runs. */
function SourceMark({ kind, dot }: { kind: "remote" | "manual"; dot: Dot }) {
  return (
    <span role="img" aria-label={dotWords(dot)} className="flex h-7 shrink-0 items-center">
      <EntityMark kind={kind} className={cn("size-4", dot.kind === "first" && "motion-safe:animate-pulse")} />
    </span>
  )
}

/** Every fact stands on the heading's one centre line, 28px tall. */
const ON_LINE = "flex h-7 flex-row items-center gap-2 whitespace-nowrap"

/** Normal, a muted "Expires in" and its time plain. A trouble is its words, all of it in its colour. */
function ExpiryFact({ expiry, trouble }: { expiry: Extract<Expiry, { kind: "expires" | "expired" }>; trouble: Trouble | null }) {
  return (
    <Fact lines={[{ words: moment(expiry.at) }]} className={ON_LINE}>
      {trouble ? <Toned tone={trouble.tone}>{trouble.words}</Toned> : <span><Quiet>{t("source.expiresIn")}</Quiet> {expiry.kind === "expires" && spanWords(expiry.in)}</span>}
    </Fact>
  )
}

/** The share left of the limit, 64px wide. Under a tenth it is amber, and with nothing left it is empty with a red mark where it starts. */
function TrafficBar({ share, tone }: { share: number; tone: Tone | null }) {
  return (
    <span aria-hidden className={cn("bg-foreground/10 relative h-1 w-16 shrink-0 overflow-hidden rounded-full", tone === "bad" && "shadow-[inset_2px_0_0_var(--destructive)]")}>
      <span className={cn("block h-full", tone === "warn" ? "bg-warning" : "bg-muted-foreground")} style={{ width: `${share * 100}%` }} />
    </span>
  )
}

/** What is left's ink: a trouble's colour, or muted for a reading over a day old with none. */
const leftInk = (t: Extract<Traffic, { kind: "left" }>, trouble: Trouble | null) => cn(trouble ? TONE_TEXT[trouble.tone] : t.old && "text-muted-foreground")

/** The traffic's card: labeled rows adding quota, upload/download split, reset date, and reading age without repeating the trigger's bar. */
function trafficLines(traffic: Extract<Traffic, { kind: "left" }>, trouble: Trouble | null): Line[] {
  const refillDay = traffic.refill && traffic.refills ? day(traffic.refills) : null
  const moved = [
    traffic.upload !== null && { icon: ArrowUpIcon, words: t("source.sent", { size: size(traffic.upload) }), shown: size(traffic.upload) },
    traffic.download !== null && { icon: ArrowDownIcon, words: t("source.received", { size: size(traffic.download) }), shown: size(traffic.download) },
  ].filter((m) => m !== false)
  const ratio = sizeOf(traffic.left, traffic.limit, "/")
  return [
    { name: t("source.remaining"), words: ratio, drawn: <span className={leftInk(traffic, trouble)}>{ratio}</span> },
    ...(moved.length > 0 ? [{
      name: t("source.traffic"),
      words: moved.map((m) => m.words).join(", "),
      drawn: <span className="flex items-center gap-3">{moved.map(({ icon, shown, words }) => <span key={words} className="flex items-center gap-1"><Sign icon={icon} />{shown}</span>)}</span>,
    }] : []),
    ...(refillDay !== null ? [{ name: t("source.resetsLabel"), words: refillDay }] : []),
    ...(traffic.old ? [{ name: t("source.updatedLabel"), words: t("format.ago", { span: spanWords(traffic.old) }) }] : []),
  ]
}

/** The bar, then what is left, then the refill's sign and time. The bar says "left", so the words don't. A reading over a day old
 * mutes its value alone, and a trouble keeps its colour. A reading from before a refill date that has passed says nothing of what
 * is left. */
function TrafficFact({ traffic, trouble }: { traffic: Extract<Traffic, { kind: "left" | "unknown" }>; trouble: Trouble | null }) {
  if (traffic.kind === "unknown") {
    const due = day(traffic.due)
    return (
      <Fact label={t("source.trafficUnknown", { day: monthDay(traffic.due) })}
        lines={[
          { name: t("source.resetsLabel"), words: due, drawn: <Quiet>{due}</Quiet> },
          { name: t("source.updatedLabel"), words: t("format.ago", { span: spanWords(traffic.read) }) },
        ]}
        className={ON_LINE}>
        <Quiet>— {unitOf(traffic.limit)}</Quiet>
      </Fact>
    )
  }
  return (
    <Fact lines={trafficLines(traffic, trouble)} className={ON_LINE}>
      <TrafficBar share={traffic.share} tone={trafficTone(traffic)} />
      <span className={leftInk(traffic, trouble)}>{leftAmount(traffic)}</span>
      <span className="sr-only">{t("source.leftSr")}</span>
      {traffic.refill && <span className="flex items-center gap-1"><Sign icon={RepeatIcon} className="size-3.5" /><span className="sr-only">{t("source.resetsInSr")}</span><span>{spanWords(traffic.refill)}</span></span>}
    </Fact>
  )
}

/** When each week read was answered. While the read the next place asks for is out, the last answer stands, with its own time. */
const answered = new WeakMap<object, number>()

/** The read behind every source's week, and its answer: the buckets and the moment the read was answered, which is the week's now,
 * so a read the clock has passed never draws an idle tail it didn't measure. */
export function useWeekRead() {
  const now = useNow()
  const asked = sourceAnalyticsRead(weekRead(now))
  const read = useQuery(asked)
  if (read.data && !read.isPlaceholderData) answered.set(read.data, read.dataUpdatedAt)
  const at = read.data && answered.get(read.data)
  const answer = useMemo(() => (read.data && at ? { buckets: read.data.buckets, at } : null), [read.data, at])
  return { asked, answer }
}

/** The heading's strip: 100px, its seven days 2px apart. */
const STRIP = "w-[100px]"
const STRIP_WIDTH = 100
const STRIP_GAP = 2
/** The card's line: as wide as a server's chart, its days 4px apart, its band 24px tall. */
const CARD_WIDTH = 288
const CARD_GAP = 4
const BAND = 24

/** The week as a line of time, each day's hairline in the muted ink, today ending at the read, a 2px run over each stretch in use,
 * and a 1px dashed amber line at the middle of each six hours that had a failover, as every chart draws one (`FailoverMark`). `height`
 * is its band, the line at its middle. */
function WeekLine({ week, width, gap, height }: { week: Week; width: number; gap: number; height: number }) {
  const layout = weekLayout(week, width, gap)
  const mid = height / 2
  return (
    <g shapeRendering="crispEdges">
      {layout.days.map((d, i) => d.x1 > d.x0 && <rect key={i} x={d.x0} y={mid - 0.5} width={d.x1 - d.x0} height={1} className="fill-muted-foreground/45" />)}
      {layout.runs.map((r, i) => <rect key={i} data-slot="week-run" x={r.x0} y={mid - 1} width={r.x1 - r.x0} height={2} rx={Math.min(1, (r.x1 - r.x0) / 2)} className="fill-muted-foreground" />)}
      {/* A 1px line stands on a pixel's middle, so it fills whole pixels. */}
      {layout.failovers.map((x, i) => <line key={i} data-slot="week-failover" x1={x + 0.5} x2={x + 0.5} y1={0} y2={height} strokeWidth={1} strokeDasharray="3 3" className="stroke-warning" />)}
    </g>
  )
}

const CHART: ChartConfig = {}
/** The week card's width, a server's card's. */
const WEEK_CARD = "w-[min(18rem,calc(100vw-4rem))]"

/** The week's card line: the strip's line larger, each day's two letters centred under it, today's bold, and the band on the place
 * the readout reads, through the letters. */
function WeekChart({ week, layout, at, plot }: { week: Week; layout: ReturnType<typeof weekLayout>; at: { x0: number; x1: number } | null; plot: ReturnType<typeof usePlace>["plotProps"] }) {
  return (
    <ChartContainer config={CHART} className="aspect-auto h-11 w-full">
      {/* The chart's frame holds what it draws in a box of no size, so the line takes the card's width itself. */}
      <div className={cn("relative h-11", WEEK_CARD)}>
        <svg aria-hidden viewBox={`0 0 ${CARD_WIDTH} 44`} className="block h-11 w-full touch-pan-y overflow-visible" {...plot}>
          {at && <rect data-slot="week-cursor" x={at.x0} y={0} width={Math.max(1, at.x1 - at.x0)} height={44} className="fill-border" />}
          <WeekLine week={week} width={CARD_WIDTH} gap={CARD_GAP} height={BAND} />
          {week.days.map((d, i) => <DayLetter key={d.start} x={layout.letters[i]} y={BAND + 6} letter={dayLetter(d.start)} today={i === week.days.length - 1} />)}
        </svg>
      </div>
    </ChartContainer>
  )
}

/** The week's fact and its card: the readout, "7d" and then Failovers and In use at the right, each led by the mark it counts where one is drawn,
 * then the same line larger with its days' letters. The pointer, a tap or, while the card is open, the arrow keys on the strip
 * pick six hours that have come, and the readout reads them; closing the card returns it to the week. */
function WeekCard({ week, trouble, children }: { week: Week; trouble: Trouble | null; children: ReactNode }) {
  const layout = weekLayout(week, CARD_WIDTH, CARD_GAP)
  const { place, setPlace, plotProps, onKeyDown } = usePlace(layout.places.length, (e) => {
    const box = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - box.left) / (box.width / CARD_WIDTH)
    /* A place holds its left edge and not its right, which is the next one's. */
    const away = (p: { x0: number; x1: number }) => (x < p.x0 ? p.x0 - x : x >= p.x1 ? x - p.x1 + 1 : 0)
    return layout.places.reduce((best, p, i) => (away(p) < away(layout.places[best]) ? i : best), 0)
  })
  const [open, setOpen] = useState(false)
  const at = place === null ? null : layout.places[place] ?? null
  const rate = dropRate(week.failovers, week.inUse)
  const sevenDay = t("chart.7d")
  const keys: ChartKey[] = [
    { name: t("chart.failovers"), mark: week.failovers > 0 && <FailoverMark />, value: at ? at.place.failovers : rate !== null ? `${week.failovers} (${formatDropRate(rate)})` : week.failovers, fit: "00" },
    { name: t("chart.inUse"), mark: week.runs.length > 0 && <UseMark />, value: inUseWords(at ? at.place.inUse : week.inUse), fit: "00h" },
  ]
  const lines: Line[] = [{
    words: t("chart.weekSummary", { failovers: week.failovers, inUse: inUseWords(week.inUse) }),
    drawn: (
      <span className={cn("flex flex-col gap-2", WEEK_CARD)}>
        <Readout window={at ? hoursWords(at.place.start, at.place.end) : sevenDay} keys={keys} />
        <WeekChart week={week} layout={layout} at={at} plot={plotProps} />
      </span>
    ),
  }]
  const held = { open, onOpenChange: (on: boolean) => { setOpen(on); if (!on) setPlace(null) } }
  /* Its label starts with "7d" (and the trouble rate when drawn) so visible text stands in the accessible name. */
  const prefix = trouble && rate !== null ? `${sevenDay} ${formatDropRate(rate)}` : sevenDay
  return <Fact label={`${prefix}: ${weekSpoken(week)}`} lines={lines} held={held} onKeyDown={open ? onKeyDown : undefined} className={ON_LINE}><span aria-hidden className="contents">{children}</span></Fact>
}

/** "7d" muted, the week's 100px strip, and when disrupted past threshold, its normalized drop rate in the trouble's colour. */
function WeekFact({ week, asked, trouble }: { week: Week | null; asked: ReturnType<typeof sourceAnalyticsRead>; trouble: Trouble | null }) {
  const failed = failureOf(useRead(asked))
  const sevenDay = t("chart.7d")
  if (!week) {
    if (failed) return <span className={ON_LINE}><Quiet>{sevenDay}</Quiet><Unread words={t("chart.weekUnavailable")} className={cn(STRIP, "flex items-center justify-center")} /></span>
    return (
      <span role="status" aria-label={t("chart.loadingHistory")} className={ON_LINE}>
        <Quiet>{sevenDay}</Quiet>
        <Skeleton className={cn("h-2 rounded-full", STRIP)} />
        <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5" />
      </span>
    )
  }
  const rate = dropRate(week.failovers, week.inUse)
  const strip = (
    <>
      <Quiet>{sevenDay}</Quiet>
      <svg data-slot="week-strip" aria-hidden width={STRIP_WIDTH} height={10} viewBox={`0 0 ${STRIP_WIDTH} 10`} className="shrink-0 overflow-visible">
        <WeekLine week={week} width={STRIP_WIDTH} gap={STRIP_GAP} height={10} />
      </svg>
      {trouble && rate !== null && <>{" "}<Toned tone={trouble.tone}>{formatDropRate(rate)}</Toned></>}
    </>
  )
  return <WeekCard week={week} trouble={trouble}>{strip}</WeekCard>
}

/** Why a source's refresh failed, in words. */
const failedWhy = (refresh: Extract<Refresh, { failing: true }>) => (refresh.code ? failureWords(refresh.code) : t("common.failed"))

/** The failure's card: the reason, then rows of when a refresh last worked and the next try, or Refresh Off while paused, and
 * Retry. A refusal a User-Agent can answer puts the agents beside Retry, showing the stored one. A pick is this card's own, so it
 * goes when the card goes, however it goes, and when Retry is pressed. While Retry's write is out the agents show the one sent,
 * and both are Pending and take no click. */
function FailureCard({ remote, refresh, tone, worked, nextIn, pending, spinning, sent, retry }: {
  remote: Remote; refresh: Extract<Refresh, { failing: true }>; tone: RefreshTone; worked: WorkedMark; nextIn: Span
  pending: boolean; spinning: boolean; sent: string | undefined; retry: (userAgent: string | undefined) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const agent = (pending ? sent : draft) ?? remote.userAgent
  const agents = AGENT_REFUSALS.includes(refresh.code ?? "timeout") ? [...new Set([remote.userAgent, ...USER_AGENTS, agent])] : null
  return (
    <RefreshFailureCard
      reason={failedWhy(refresh)}
      tone={tone}
      worked={worked}
      nextIn={nextIn}
      paused={remote.paused}
      pending={pending}
      spinning={spinning}
      extra={agents && (
        <Select value={agent} onValueChange={setDraft} disabled={pending}>
          <SelectTrigger size="sm" aria-label="User-Agent" className="min-w-0 flex-1 font-mono"><SelectValue /></SelectTrigger>
          <SelectContent>{agents.map((ua) => <SelectItem key={ua} value={ua} className="font-mono">{ua}</SelectItem>)}</SelectContent>
        </Select>
      )}
      onRetry={() => { setDraft(null); retry(agents ? agent : undefined) }}
    />
  )
}

/** What a source's refresh is doing, as every way into it draws it. `first`: its first refresh runs, so nothing has worked or
 * failed yet. `running`: a press from this page, while its write is pending, and once it has landed until the daemon has checked
 * since; `by` is the way that pressed it. */
export type RefreshRun = { readonly kind: "first" } | { readonly kind: "idle" } | { readonly kind: "running"; readonly by: RefreshWay; readonly pending: boolean }

/** This page's press of a refresh. `out` from the press while its write is pending, with the control's landings then; `ran` once
 * it has landed, until the daemon's check moves off `at`. A write that ends without a landing, refused or with no answer, ends it. */
export type Asked =
  | { readonly kind: "out"; readonly way: RefreshWay | null; readonly at: string | null; readonly landings: number }
  | { readonly kind: "ran"; readonly way: RefreshWay | null; readonly at: string | null }

/** The one place a press's note moves. The note takes its way from the store while the write is out, so the way pressed goes on
 * spinning once the store has let the write go. */
export function asked(note: Asked | null, write: Pick<Shown<unknown, unknown, RefreshWay>, "phase" | "way" | "landings">, checkedAt: string | null): Asked | null {
  if (isPending(write.phase)) {
    if (write.phase === "unanswered") return note
    const way = write.way
    if (note?.kind !== "out") return { kind: "out", way, at: checkedAt, landings: write.landings }
    return note.way === way ? note : { ...note, way }
  }
  const next: Asked | null = note?.kind === "out" ? (write.landings > note.landings ? { kind: "ran", way: note.way, at: note.at } : null) : note
  return next?.kind === "ran" && next.at !== checkedAt ? null : next
}

/** A subscription's refresh, shared by its heading's Refresh and, when it lists no servers, by the failure in the table's place, so
 * both show the one write. Retry's one write stores the agent shown and refreshes with it, and is Pending until the view has
 * reached the revision the daemon answered at. Each press names its way in the store; the way pressed spins, and the others wait
 * at half strength. A write with no way spins on the heading's Refresh. Null for a pasted source, which has no refresh. */
export function useRefresh(source: SourceView) {
  const now = useNow()
  const remote = source.origin.kind === "remote" ? source.origin : null
  const controls = useControls()
  const action = actions.refresh(source.id)
  const write = controls.shown(action)
  /* Its refreshes are read no more once its Delete is out: the feed's word of the delete comes before the view that drops it. */
  const removal = controls.shown(actions.deleteSource(source.id))
  const refreshes = useRefreshes(source.id, remote !== null && !(isPending(removal.phase) && removal.way === "delete"))
  /* The view doesn't say a refresh is running, so once the write has landed the sign turns, from the page's own note, until the
   * daemon has checked since. */
  const [note, setNote] = useState<Asked | null>(null)
  const next = asked(note, write, remote?.fetch.checkedAt ?? null)
  if (next !== note) setNote(next)
  if (!remote) return null
  const { checkedAt, failures, failureCode } = remote.fetch
  const refresh: Refresh = failures > 0 ? { failing: true, code: failureCode } : { failing: false, at: checkedAt }
  const go = (way: RefreshWay, userAgent?: string) => controls.press(action, userAgent === undefined ? {} : { userAgent }, { what: source.name, way })
  const run: RefreshRun = fetchedOf(remote) === "first" ? { kind: "first" }
    : isPending(write.phase) || next?.kind === "ran" ? { kind: "running", by: next?.way ?? "heading", pending: isPending(write.phase) }
    : { kind: "idle" }
  return {
    remote, refresh, now, go, run,
    sent: write.sent?.userAgent,
    refreshesRead: refreshes.isSuccess,
    worked: refresh.failing ? workedMark(lastWorked(refreshes.data ?? [], remote.fetch), now) : null,
    nextIn: spanOf(Math.max(0, Date.parse(remote.dueAt) - now)),
  }
}

export type Refreshing = NonNullable<ReturnType<typeof useRefresh>>

/** The failure's own rows, its User-Agents and Retry, as its card holds them, wherever they stand, its reason in `tone`. */
export function RefreshFailure({ r, way, tone }: { r: Refreshing; way: RefreshWay; tone: RefreshTone }) {
  if (!r.refresh.failing || !r.worked) return null
  const out = r.run.kind === "running" && r.run.pending ? r.run : null
  return <FailureCard remote={r.remote} refresh={r.refresh} tone={tone} worked={r.worked} nextIn={r.nextIn} pending={out !== null} spinning={out?.by === way} sent={r.sent} retry={(userAgent) => r.go(way, userAgent)} />
}

/** Refresh: its sign and how long ago it last worked, and a click refreshes; its hover is rows of when it next runs and how often,
 * as Settings writes it, or that it is off while paused. While refreshes fail both
 * turn amber and the age is the last good list's, a hover peeks the failure and a click opens its card, unless the source lists no servers: the
 * failure then stands in its table's place, so the heading doesn't hold it twice, and Refresh is the one it is while refreshes
 * work, as beside the empty block's Refresh. Until the daemon has checked again, the
 * first refresh included, the button is at half strength and takes no press, as every button whose action is out, and the
 * spinner stands in its sign's place unless another way was pressed, as its card's Retry, which spins instead. The first says
 * nothing else, since nothing has worked yet. An expired subscription's refreshes failing follow from its expiry, which the
 * heading already says, so its Refresh is the one it is while refreshes work, to press once it is renewed. A paused subscription
 * with servers to use says Auto-refresh off, quietly, in its age's place, and its Refresh is never amber, since none runs until it
 * is pressed; while its last refresh failed its hover still peeks that failure and a click opens its card. */
function RefreshControl({ r, listsNone, expired, autoOff }: { r: Refreshing; listsNone: boolean; expired: boolean; autoOff: boolean }) {
  const { remote, now, run, worked, nextIn } = r
  const failing = r.refresh.failing && !expired
  /* Paused on servers it can use, a failing refresh is no trouble: its card still holds why and Retry. */
  const amber = failing && !autoOff
  const { checkedAt } = remote.fetch
  const first = run.kind === "first"
  const turning = run.kind !== "idle"
  const spinning = run.kind === "running" && run.by === "heading"
  /* Where motion is reduced a spin is still, so a refresh of its own or a first one says Refreshing… in words. */
  const showReduced = first || spinning
  const interval = remote.refreshEverySeconds || remote.provider.suggestedRefreshSeconds || DEFAULT_REFRESH
  /* Until its refreshes are read, a failing button's age would be only a bound, so it waits with its sign alone. */
  const age = autoOff ? null
    : worked ? (r.refreshesRead && worked.shown !== "—" ? worked.shown : null)
    : first || checkedAt === null ? null
    : ago(checkedAt, now)
  const shown = age !== null && <>{age}</>
  /* Its name says the age it shows, as a list's Refresh does on Rulesets. */
  const heard = amber ? (age !== null ? t("source.refreshFailingAge", { age }) : t("trouble.refreshFailing"))
    : turning || checkedAt === null ? t("common.refreshingEllipsis")
    : autoOff ? (failing ? t("source.refreshAutoOffFailed") : t("source.refreshAutoOff"))
    : worked ? t("source.refreshLastWorked", { when: worked.heard })
    : now - Date.parse(checkedAt) < 60_000 ? t("source.refreshLastWorkedJustNow") : t("source.refreshLastWorked", { when: t("format.ago", { span: spanSpoken(spanOf(now - Date.parse(checkedAt))) }) })
  const tone: RefreshTone = amber ? "warn" : null
  return (
    <SharedRefreshControl
      shown={shown}
      heard={heard}
      tone={tone}
      autoOff={autoOff}
      paused={remote.paused}
      turning={turning}
      spinning={first || spinning}
      showReduced={showReduced}
      nextIn={nextIn}
      intervalSeconds={interval}
      onRefresh={() => r.go("heading")}
      failure={!worked || !r.refresh.failing || !failing || listsNone ? null : <RefreshFailure r={r} way="card" tone={tone} />}
    />
  )
}

type Link = { label: string; href: string; icon: LucideIcon }

/** Borderless inline `Fact` in the source metadata line for a provider announcement already marked read: hover, tap, or focus
 * opens a plain card holding only the message text (no border chrome, footer label, or Mark unread action). */
function ReadAnnouncementFact({ text }: { text: string }) {
  return (
    <Fact asChild label={t("source.providerMessage", { text })} side="bottom" align="start"
      lines={[{ words: text, drawn: <span className="whitespace-pre-line break-words">{text}</span> }]}>
      <button type="button" data-slot="announcement-trigger"
        className={cn("tap text-muted-foreground hover:text-foreground focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 -mx-1.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors outline-none", HOVER_GROUND)}>
        <MegaphoneIcon aria-hidden className="size-3.5" />
      </button>
    </Fact>
  )
}

/** Wide: Settings, Account and Support, then Delete. Narrow: everything except Refresh sits in More. A pasted source has
 * Settings and Delete at every width. */
function Actions({ source, remote, openSettings, onDelete, deleteWaits }: {
  source: SourceView; remote: Remote | null; openSettings: () => void; onDelete: () => void; deleteWaits: boolean
}) {
  const opening = useRef(false)
  const settings = <Tip lines={[{ words: t("nav.settings") }]}><Button size="icon" variant="outline" aria-label={t("source.settingsFor", { name: source.name })} onClick={openSettings}><Settings2Icon /></Button></Tip>
  const remove = <DeleteButton name={source.name} disabled={deleteWaits} onDelete={onDelete} />
  if (!remote) return <>{settings}{remove}</>
  const links: Link[] = [
    remote.provider.profileUrl && { label: t("source.account"), href: remote.provider.profileUrl, icon: UserIcon },
    remote.provider.supportUrl && { label: t("source.support"), href: remote.provider.supportUrl, icon: LifeBuoyIcon },
  ].filter((l): l is Link => l !== "")
  return (
    <>
      {/* From 880px of page width the actions are buttons, and below it all but Refresh sit in a menu. */}
      <span className="hidden items-center gap-1.5 @min-[55rem]/main:flex">
        {settings}
        {links.map(({ label, href, icon: Icon }) => (
          <Tip key={label} lines={[{ words: label }]}>
            <Button asChild size="icon" variant="outline"><ExternalLink href={href} label={label} icon={<Icon />} /></Button>
          </Tip>
        ))}
        {remove}
      </span>
      <DropdownMenu>
        <Tip lines={[{ words: t("commit.more") }]}>
          <DropdownMenuTrigger asChild><Button size="icon" variant="outline" aria-label={t("commit.moreFor", { name: source.name })} className="@min-[55rem]/main:hidden"><EllipsisIcon /></Button></DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent align="end" onCloseAutoFocus={(e) => { if (opening.current) { e.preventDefault(); opening.current = false } }}>
          <DropdownMenuItem onSelect={() => { opening.current = true; openSettings() }}><Settings2Icon />{t("nav.settings")}</DropdownMenuItem>
          {links.map(({ label, href, icon: Icon }) => (
            <DropdownMenuItem key={label} asChild><ExternalLink href={href}><Icon />{label}</ExternalLink></DropdownMenuItem>
          ))}
          <DropdownMenuItem variant="destructive" disabled={deleteWaits} onSelect={() => { opening.current = true; onDelete() }}><Trash2Icon />{t("commit.delete")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

/** An unread provider announcement: inline notice strip under the heading with an explicit Mark read action. A line cut short
 * (past 2 lines wide, 3 narrow) opens its full text in a Fact card on hover/tap/focus. */
function AnnouncementBar({ text, busy, onMarkRead }: { text: string; busy: boolean; onMarkRead: () => void }) {
  const [cut, setCut] = useState(false)
  const measured = useRef<ResizeObserver>(null)
  const measure = (el: HTMLSpanElement | null) => {
    measured.current?.disconnect()
    if (!el) return
    measured.current = new ResizeObserver(() => setCut(el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1))
    measured.current.observe(el)
  }
  const line = <span ref={measure} className="text-foreground line-clamp-2 min-w-0 whitespace-pre-line break-words @max-row/main:line-clamp-3">{text}</span>
  /* Its words keep 10rem beside Mark read, else Mark read goes under them. */
  return (
    <div data-slot="announcement" className="bg-muted/40 mt-1 flex items-center justify-between gap-3 rounded-lg border px-3 py-2 @max-row/main:flex-wrap">
      <div className="flex min-w-0 flex-[1_1_10rem] items-start gap-2">
        <span aria-hidden className="flex h-[1.625em] shrink-0 items-center">
          <MegaphoneIcon className="text-muted-foreground size-3.5" />
        </span>
        {cut ? <Fact lines={[{ words: text }]} label={text} className="min-h-0 min-w-0 max-w-full flex-1 py-0">{line}</Fact> : <p className="min-w-0 flex-1">{line}</p>}
      </div>
      <BusyButton size="sm" variant="outline" busy={busy} icon={<CheckIcon />} className="ml-auto shrink-0" onClick={onMarkRead}>{t("source.markRead")}</BusyButton>
    </div>
  )
}

/** A source's heading: the dot, the name, the facts, Refresh and the actions on one centre line, the actions at its right end. The
 * facts are server trouble, expiry, traffic and the week, in that order, and each fact the page doesn't have is left out. When they
 * don't all fit beside the name they go under it together, on a centre line of their own; on a phone they run under the actions
 * too, and where large text leaves the name no room beside Refresh and the actions, those go on a line of their own under it. A
 * subscription no refresh has worked for yet shows its dot, name, Refresh and the actions alone, unless a refresh read its quota,
 * whose expiry and traffic it then shows, and the provider's announcement, without the week. `servers` is null until the server
 * list is read. A source that lists none says so in the table's place, so its heading doesn't. Under a finger its lines
 * stand 44px apart, so no fact's hit area reaches the one above or under it. Its Delete waits while another write of the source is
 * out (`deleteWaits`). */
export function SourceHeading({ source, servers, refresh: r, name, openSettings, onDelete, deleteWaits = false, usage }: {
  source: SourceView; servers: readonly ServerView[] | null; refresh: Refreshing | null; name: ReactNode; openSettings: () => void; onDelete: () => void; deleteWaits?: boolean
  /** What takes the source as its Exit and its switch, under the heading. */
  usage?: ReactNode
}) {
  const now = useNow()
  const { asked, answer } = useWeekRead()
  const week = answer ? weekOf(answer.buckets, source, answer.at) : null
  const { fetched, autoOff, facts, troubles, dot } = standingOf(source, servers, week, now)
  const remote = source.origin.kind === "remote" ? source.origin : null
  const announcement = announcementOf(source)
  const markAnnouncement = useControl(actions.announcementSeen(source.id))
  const marking = isPending(markAnnouncement.phase)
  const headingRef = useRef<HTMLDivElement>(null)
  const focusTrigger = useRef(false)
  const prevAnnouncement = useRef(announcement.kind)
  useLayoutEffect(() => {
    const prev = prevAnnouncement.current
    prevAnnouncement.current = announcement.kind
    if (prev === announcement.kind || !focusTrigger.current) return
    focusTrigger.current = false
    if (announcement.kind !== "read") return
    const host = headingRef.current
    queueMicrotask(() => {
      const target = host?.querySelector<HTMLElement>("[data-slot=announcement-trigger]")
      if (target?.isConnected && (focusLost() || host?.contains(document.activeElement))) focusBack(target, { preventScroll: true })
    })
  }, [announcement.kind])
  const servedTrouble = servers?.length === 0 ? null : troubles.find((t) => t.kind === "empty" || t.kind === "servers" || t.kind === "pool") ?? null
  const expiry = facts?.expiry?.kind === "expires" || facts?.expiry?.kind === "expired" ? facts.expiry : null
  const traffic = facts?.traffic?.kind === "left" || facts?.traffic?.kind === "unknown" ? facts.traffic : null
  const showFacts = facts !== null || announcement.kind === "read"
  return (
    <div ref={headingRef} data-slot="source-heading" data-control={`${actions.source(source.id).control} ${actions.refresh(source.id).control} ${actions.announcementSeen(source.id).control}`} className="group/source-heading flex flex-col gap-1">
      {/* Keep name and source-facts flowing inline together whenever they fit; wrap naturally only when the row runs out of room. */}
      <div className="flex items-start gap-x-4 @max-row/main:grid @max-row/main:grid-cols-[minmax(0,1fr)_auto] @max-row/main:gap-y-1 @max-row/main:pointer-coarse:gap-y-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-5 gap-y-1 pointer-coarse:gap-y-2 @max-row/main:contents">
          {/* A name being typed takes the room its line has, so nothing moves, and on a phone the actions' place beside it too. */}
          <span className="flex min-w-0 max-w-full items-start gap-2 has-[[data-slot=name-edit][data-editing]]:@max-row/main:flex-1 has-[[data-slot=name-edit][data-editing]]:@max-[30rem]/main:col-span-2 @max-[17.5rem]/main:col-span-2">
            <SourceMark kind={source.origin.kind === "remote" ? "remote" : "manual"} dot={dot} />
            {name}
          </span>
          {showFacts && (
            <div data-slot="source-facts" className="flex min-w-0 flex-wrap items-start gap-x-5 gap-y-1 pointer-coarse:gap-y-2 @max-row/main:col-span-2 @max-row/main:row-start-2 @max-[17.5rem]/main:row-start-3">
              {servedTrouble && <span className={ON_LINE}><Toned tone={servedTrouble.tone}>{servedTrouble.words}</Toned></span>}
              {expiry && <ExpiryFact expiry={expiry} trouble={troubleOf(troubles, "expiry")} />}
              {traffic && <TrafficFact traffic={traffic} trouble={troubleOf(troubles, "traffic")} />}
              {facts && fetched === "worked" && <WeekFact week={week} asked={asked} trouble={troubleOf(troubles, "failovers")} />}
              {announcement.kind === "read" && <ReadAnnouncementFact text={announcement.text} />}
            </div>
          )}
        </div>
        {/* Where the name has a line of its own, a name being typed has its room already, so the actions stay. */}
        <span className="flex shrink-0 items-center gap-1.5 @max-row/main:col-start-2 @max-row/main:row-start-1 @max-[17.5rem]/main:col-span-2 @max-[17.5rem]/main:col-start-1 @max-[17.5rem]/main:row-start-2 group-has-[[data-slot=name-edit][data-editing]]/source-heading:@min-[17.5rem]/main:@max-[30rem]/main:hidden">
          {r && <RefreshControl r={r} listsNone={servers?.length === 0} expired={expiry?.kind === "expired"} autoOff={autoOff} />}
          <Actions source={source} remote={remote} openSettings={openSettings} onDelete={onDelete} deleteWaits={deleteWaits} />
        </span>
      </div>
      {usage}
      {announcement.kind === "unread" && (
        <AnnouncementBar text={announcement.text} busy={marking} onMarkRead={() => { focusTrigger.current = true; markAnnouncement.press({ seen: announcement.text }, { what: source.name }) }} />
      )}
    </div>
  )
}

/** What fixes skipped entries, where something can: the provider's support, or adding the fixed links to the pasted ones. */
export type SkippedFix = { kind: "support"; href: string } | { kind: "add"; open: () => void }

/** The skipped card's cap: room for an entry's name and its reason side by side, its words wrapped whole. */
const SKIPPED_CARD = "max-w-[min(32rem,calc(100vw-2rem))] wrap-break-word"

/** A quiet server count, `count` its words, or the skipped entries' own count while the servers are unread. Where the feed listed entries the gateway refused, it is underlined in dots and opens on click/tap with rows: Skipped and their count, then each entry and why, plus its fix (Support or Add) when available. With `withConfig` each names its config, for the count beside Search. */
export function SkippedCount({ count, entries, withConfig = false, fix }: { count: string; entries: readonly SkippedEntry[]; withConfig?: boolean; fix?: SkippedFix | null }) {
  const quiet = "text-muted-foreground shrink-0 items-center tabular-nums whitespace-nowrap"
  if (entries.length === 0) return <Quiet className={quiet}>{count}</Quiet>
  /* An entry reads as the table's names do, its tag muted after its config, a long one cut so its reason keeps its room; its reason
   * is muted beside it, wrapping only between words. */
  const named: Line[] = entries.map((e) => {
    const name = withConfig && e.config ? `${e.config} · ${e.name}` : e.name
    return {
      name,
      nameDrawn: <span title={name} className="inline-block max-w-[min(16rem,45vw)] truncate align-bottom">{withConfig && e.config ? <>{e.config}<Quiet> · {e.name}</Quiet></> : e.name}</span>,
      words: e.reason, drawn: <Quiet>{e.reason}</Quiet>,
    }
  })
  const lines: Line[] = [{ name: t("source.skipped"), words: String(entries.length) }, ...named]
  /* Its name starts with the count it shows. */
  const said = skippedWords(entries.length)
  const label = [count, ...(count === said ? [] : [said]), ...named.map((l) => `${l.name}: ${l.words}`)].join(". ")
  const words = <Dotted>{count}</Dotted>
  const action = fix
    ? fix.kind === "support"
      ? <Button asChild size="sm" variant="outline" className="self-start"><ExternalLink href={fix.href}><LifeBuoyIcon />{t("source.support")}</ExternalLink></Button>
      : <Button size="sm" className="self-start" onClick={fix.open}><PlusIcon />{t("commit.add")}</Button>
    : undefined
  return <ActionCard lines={lines} label={label} className={cn(quiet, HOVER_GROUND, "hover:text-foreground -mx-1.5 px-1.5")} cardClassName={SKIPPED_CARD} action={action}>{words}</ActionCard>
}
