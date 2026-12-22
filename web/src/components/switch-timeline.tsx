import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { ArrowRightIcon, ChevronDownIcon, CircleDashedIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Fact, type Line } from "@/components/card"
import { type Read } from "@/components/page"
import { ServerName, ServerNameWaiting } from "@/components/server"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { EntityMark, UseLink, UseRun } from "@/components/entity"
import { MarkIcon, Quiet, RatingMark, TONE_TEXT, type Mark } from "@/components/status"
import { REASON_WORDS, replacedWords, SIGNAL_WORDS, ago, clock, ms, msFigure, msUnit, placePair } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import type { LineageId, ReplacedEvent, ServerView, Selection, SourceView, SwitchEvent, SwitchReason, Verdict, View } from "@/lib/schema"
import type { Rating, ServerRating } from "@/lib/health"
import { pastDownWords, poolUse, routeUse, ruleNumber, type Use, slotUse } from "@/lib/slots"
import { cn } from "@/lib/utils"

const REASON_MARK: Record<SwitchReason, Mark> = {
  initialSelection: "none", failureMove: "danger", slownessMove: "warning", improvementMove: "ok", exitChanged: "none",
  serverLeftFeed: "warning", serverRefused: "danger", revisionChanged: "none", recovery: "ok", udpMove: "warning",
}

/** A reason's mark, as its rail draws it and in the event type filter, so an option looks like the row it filters. */
export function ReasonMark({ reason }: { reason: SwitchReason }) {
  return <span className={cn("inline-flex", REASON_MARK[reason] === "none" && "text-muted-foreground")}><MarkIcon mark={REASON_MARK[reason]} /></span>
}

const RESULT: Record<Verdict, { rating: ServerRating; words: string }> = {
  succeeded: { rating: "good", get words() { return t("timeline.passed") } },
  failed: { rating: "bad", get words() { return t("common.failed") } },
  unknown: { rating: "none", get words() { return t("common.unknown") } },
}

/** What names a server: the server list, the sources, and the list's read. */
type Names = { servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name" | "origin">[]; list: Read<unknown> }

/** Keep the server's name first. When even a short source label won't fit, wrap it clear of the arrow. */
function SelectionWords({ selection, names }: { selection: Selection; names: Names }) {
  if (selection.kind === "down") return <Quiet>{pastDownWords(selection.reason)}</Quiet>
  if (selection.kind === "direct") return <span>{t("common.direct")}</span>
  if (selection.kind === "block") return <span>{t("common.block")}</span>
  const source = names.sources.find((s) => s.id === names.servers.get(selection.server)?.source)
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span className="inline-flex max-w-full min-w-0 shrink-0"><ServerName id={selection.server} {...names} withProvider={false} /></span>
      {source && <span className="text-muted-foreground inline-flex max-w-full min-w-0 items-center gap-1.5"><span aria-hidden className="@max-[12rem]/event:hidden">·</span><EntityMark kind={source.origin.kind} className="size-3" /><span className="min-w-0 truncate">{source.name}</span></span>}
    </span>
  )
}

type Signal = SwitchEvent["evidence"][number]

type ServerGroup = {
  server: LineageId
  checks: Signal[]
  passed: number
  failed: number
  picked: boolean
  bestPing: number
  order: number
}

/** Group active probe checks by server, sorting the picked server first, then passing servers by lowest ping, then failed servers. */
function groupProbes(probes: readonly Signal[], to: Selection): ServerGroup[] {
  const byServer = new Map<LineageId, ServerGroup>()
  let order = 0
  for (const s of probes) {
    let g = byServer.get(s.server)
    if (!g) {
      g = { server: s.server, checks: [], passed: 0, failed: 0, picked: to.kind === "up" && to.server === s.server, bestPing: Infinity, order: order++ }
      byServer.set(s.server, g)
    }
    g.checks.push(s)
    if (s.verdict === "succeeded") g.passed++
    else if (s.verdict === "failed") g.failed++
    if (s.pingMs !== null && s.pingMs < g.bestPing) g.bestPing = s.pingMs
  }
  for (const g of byServer.values()) g.checks.sort((a, b) => a.round - b.round || Date.parse(a.at) - Date.parse(b.at))
  return [...byServer.values()].sort((a, b) => {
    if (a.picked !== b.picked) return a.picked ? -1 : 1
    const ratioDiff = b.passed / b.checks.length - a.passed / a.checks.length
    if (ratioDiff !== 0) return ratioDiff
    if (a.bestPing !== b.bestPing) return a.bestPing - b.bestPing
    return a.order - b.order
  })
}

/** Join per-round millisecond readings cleanly ("60 · 113 ms", "60 ms", or "—"). */
function latencySeries(values: readonly (number | null)[]): string {
  if (values.every((v) => v === null)) return "—"
  return `${values.map((v) => (v === null ? "—" : msFigure(v))).join(" · ")} ${msUnit()}`
}

/** Columns a narrow probe table hides first so it fits without sideways scroll. Once both are gone its names give way (`data-tight`). */
const HIDE_ORDER = ["connect", "ping"] as const
type OptionalCol = (typeof HIDE_ORDER)[number]

/** How many optional columns the probe table hides to fit its frame without scrolling. */
function useHidden(frame: RefObject<HTMLDivElement | null>) {
  const [hidden, setHidden] = useState(0)
  useLayoutEffect(() => {
    const el = frame.current
    const table = el?.querySelector("table")
    if (!el || !table) return
    const fit = () => {
      const cells = (key: OptionalCol) => el.querySelectorAll<HTMLElement>(`[data-col=${key}]`)
      table.removeAttribute("data-tight")
      for (const key of HIDE_ORDER) for (const cell of cells(key)) cell.hidden = false
      let k = 0
      for (; k < HIDE_ORDER.length && table.offsetWidth > el.clientWidth; k++) {
        for (const cell of cells(HIDE_ORDER[k])) cell.hidden = true
      }
      table.toggleAttribute("data-tight", k === HIDE_ORDER.length)
      setHidden(k)
    }
    const resized = new ResizeObserver(fit)
    resized.observe(el)
    resized.observe(table)
    return () => resized.disconnect()
  }, [frame])
  return new Set<OptionalCol>(HIDE_ORDER.slice(0, hidden))
}

function triggerWords(s: Signal): string {
  const signal = SIGNAL_WORDS[s.kind]
  if (s.verdict === "failed") return s.server ? t("timeline.triggerFailedOn", { signal }) : t("timeline.triggerFailed", { signal })
  const result = RESULT[s.verdict].words.toLowerCase()
  return s.server ? t("timeline.triggerOn", { signal, result }) : t("timeline.triggerPlain", { signal, result })
}

/** Non-probe trigger signals (e.g. TCP stats failure, core warning, WAN baseline) shown in a compact tinted strip above the probe table. */
function TriggerStrip({ triggers, names }: { triggers: readonly Signal[]; names: Names }) {
  return (
    <div data-slot="trigger-strip" className="flex flex-col gap-1.5">
      {triggers.map((s, i) => {
        const tone = s.verdict === "failed" ? "bad" : s.verdict === "unknown" ? "warn" : null
        const boxTone = tone === "bad"
          ? "border-destructive/30 bg-destructive-tint dark:bg-destructive/15"
          : tone === "warn"
            ? "border-warning/30 bg-warning-tint dark:bg-warning/15"
            : "border-border bg-muted/40"
        const labelTone = tone === null ? "text-muted-foreground" : TONE_TEXT[tone]
        return (
          <div key={i} className={cn("flex items-start justify-between gap-x-3 rounded-md border px-3 py-1.5 text-xs", boxTone)}>
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <span className={cn("font-medium", labelTone)}>{t("timeline.trigger")}</span>
              <span className="text-muted-foreground">{triggerWords(s)}</span>
              {s.server && <span className="inline-flex max-w-full min-w-0 font-medium"><ServerName id={s.server} {...names} withProvider={false} /></span>}
            </span>
            <span className="text-muted-foreground shrink-0 tabular-nums">{clock(s.at)}</span>
          </div>
        )
      })}
    </div>
  )
}

/** A server's summarized checks cell ("2/2 passed", "2/2 failed", or "Passed" / "Failed") whose card reveals every raw round, target host, latency, and timestamp. */
function ChecksCell({ group, hides }: { group: ServerGroup; hides: ReadonlySet<OptionalCol> }) {
  const total = group.checks.length
  const rating: Rating = group.passed === total ? "good" : group.passed > 0 ? "unstable" : group.failed > 0 ? "bad" : "none"
  const words = total === 1
    ? RESULT[group.checks[0].verdict].words
    : group.passed > 0
      ? t("timeline.checksPassed", { passed: group.passed, total })
      : group.failed > 0
        ? t("timeline.checksFailed", { failed: group.failed, total })
        : t("timeline.checksUnknown", { n: total })

  const lines: Line[] = total === 1
    ? (() => {
      const [c] = group.checks
      const out: Line[] = []
      if (c.target) out.push({ name: t("timeline.col.target"), words: c.target, drawn: <span className="font-mono">{c.target}</span> })
      if (c.round > 0) out.push({ name: t("timeline.col.round"), words: String(c.round) })
      if (hides.has("ping")) out.push({ name: t("server.col.ping"), words: ms(c.pingMs) })
      if (hides.has("connect")) out.push({ name: t("timeline.col.connect"), words: ms(c.newConnectionMs) })
      out.push({ name: t("timeline.col.at"), words: clock(c.at) })
      return out
    })()
    : group.checks.map((c) => {
      const latency = placePair(c.pingMs, c.newConnectionMs)
      const outcome = latency || RESULT[c.verdict].words
      const at = clock(c.at)
      const parts = [c.target, outcome, at].filter(Boolean)
      return {
        mark: <RatingMark rating={RESULT[c.verdict].rating} />,
        name: c.round > 0 ? t("timeline.roundN", { n: c.round }) : SIGNAL_WORDS[c.kind],
        words: parts.join(" · "),
        drawn: (
          <span className="flex flex-wrap items-center gap-x-1.5">
            {c.target && <span className="font-mono">{c.target}</span>}
            {c.target && <span className="text-muted-foreground" aria-hidden>·</span>}
            <span>{outcome}</span>
            <span className="text-muted-foreground" aria-hidden>·</span>
            <span className="text-muted-foreground">{at}</span>
          </span>
        ),
      }
    })

  return (
    <Fact lines={lines} label={words} className="-my-1.5 justify-center">
      <span className="flex items-center gap-1.5 whitespace-nowrap">
        <RatingMark rating={rating} />
        <span className="decoration-muted-foreground/60 underline decoration-dotted underline-offset-2">{words}</span>
      </span>
    </Fact>
  )
}

/** When an event happened, "5m ago", bare at rest as every fact's words with more to them are (`FACT_CUE`), whose card says the
 * exact time, for the keys and a tap as for a pointer. Its words are muted. Its card opens with its focus, and Enter or Space opens it too and never shuts it, so a key's press
 * always shows the time. On a wide screen the card stands to its left, so it covers no time of the row under it. It stands over a
 * row's own press, and keeps the row's line height: its hit area is its own box, under a finger too, so it never takes the row's
 * second line from the row's press. */
function When({ at }: { at: string }) {
  const said = ago(at)
  const [open, setOpen] = useState(false)
  return (
    <Fact lines={[{ words: clock(at) }]} heard={`${said}, ${clock(at)}`} held={{ open, onOpenChange: setOpen }} side="left"
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen(true) } }}
      className="text-muted-foreground tap-none relative z-10 -my-1 min-h-0 shrink-0 justify-center px-0.5 py-1 tabular-nums @max-[14rem]/event:mt-0">
      <span data-slot="when-words">{said}</span>
    </Fact>
  )
}

function Evidence({ event, names }: { event: SwitchEvent; names: Names }) {
  const frame = useRef<HTMLDivElement>(null)
  const hides = useHidden(frame)
  const triggers = event.evidence.filter((e) => e.kind !== "activeProbe")
  const probes = event.evidence.filter((e) => e.kind === "activeProbe")
  const groups = groupProbes(probes, event.to)
  const maxRounds = groups.reduce((m, g) => Math.max(m, g.checks.length), 0)
  const showPicked = groups.length > 1
  return (
    <div className="flex flex-col gap-2 px-3 pb-3">
      {triggers.length > 0 && <TriggerStrip triggers={triggers} names={names} />}
      {groups.length > 0 && (
        <div ref={frame} className="overflow-hidden rounded-md border">
          <Table data-tight={hides.size === HIDE_ORDER.length || undefined}>
            <TableHeader>
              <TableRow>
                <TableHead>{t("server.label")}</TableHead>
                <TableHead data-col="ping" hidden={hides.has("ping")} className="text-right">
                  {maxRounds > 1 ? tp("timeline.col.pingRounds", maxRounds) : t("server.col.ping")}
                </TableHead>
                <TableHead data-col="connect" hidden={hides.has("connect")} className="text-right">{t("timeline.col.connect")}</TableHead>
                <TableHead>{maxRounds > 1 ? t("timeline.col.checks") : t("timeline.col.result")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groups.map((g) => {
                const pingText = latencySeries(g.checks.map((c) => c.pingMs))
                const connectText = latencySeries(g.checks.map((c) => c.newConnectionMs))
                const picked = showPicked && g.picked
                return (
                  <TableRow key={g.server} className={cn("hover:bg-transparent pointer-coarse:h-tap", picked && "bg-brand-wash hover:bg-brand-wash")}>
                    <TableCell className="in-data-tight:w-full in-data-tight:max-w-0">
                      <span className="flex min-w-0 items-center gap-x-2 gap-y-1 in-data-tight:flex-wrap">
                        <ServerName id={g.server} {...names} withProvider={false} />
                        {picked && (
                          <span data-slot="picked-badge" className="bg-brand-tint text-brand shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium leading-none">
                            {t("timeline.picked")}
                          </span>
                        )}
                      </span>
                    </TableCell>
                    <TableCell data-col="ping" hidden={hides.has("ping")} className={cn("text-right tabular-nums", pingText === "—" && "text-muted-foreground")}>{pingText}</TableCell>
                    <TableCell data-col="connect" hidden={hides.has("connect")} className={cn("text-right tabular-nums", connectText === "—" && "text-muted-foreground")}>{connectText}</TableCell>
                    <TableCell><ChecksCell group={g} hides={hides} /></TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}

/** A move's from and to. The from keeps its arrow on its own line, so a narrow line wraps before the to and never leaves the arrow
 * alone. */
function Moved({ from, to }: { from: ReactNode; to: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
        {from}
        <ArrowRightIcon className="text-muted-foreground size-3.5 shrink-0" aria-label={t("delete.toArrow")} />
      </span>
      {to}
    </span>
  )
}

/** An event's two lines on its card: what happened on the first, with when at its end, and the from → to under both, the card's
 * full width, so a long move isn't cut beside an empty half. The words take the grid's place as its own lines (`LINES`), and for
 * expandable rows a sibling button shares those exact grid tracks with `after:inset-0` so clicking anywhere, between two links
 * too, expands the row while connection links and the timestamp remain directly interactive with zero nested controls. */
const CARD = "@container/event relative grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-0.5 rounded-md px-3 py-2"
const LINES = "col-span-2 col-start-1 row-start-1 grid grid-cols-subgrid gap-y-0.5 text-left"
const FIRST = "col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-x-2 @max-[14rem]/event:col-span-2"
const SECOND = "col-span-2 row-start-2 min-w-0"
const END = "col-start-2 row-start-1 flex items-start gap-1.5 @max-[14rem]/event:col-span-2 @max-[14rem]/event:col-start-1 @max-[14rem]/event:row-start-auto @max-[14rem]/event:justify-between"

/** A switch, naming every slot it moved as direct links in its first line. One with signals opens on a press anywhere outside its
 * links and timestamp, resting on a faint ground with its chevron in a pill, apart from a row with nothing to open. */
function Row({ event, names, moved, last }: { event: SwitchEvent; names: Names; moved: Moved; last: boolean }) {
  const [open, setOpen] = useState(false)
  const opens = event.evidence.length > 0
  const twoLines = JSON.stringify(event.from) !== JSON.stringify(event.to)
  const lines = cn(LINES, twoLines ? "row-span-2 grid-rows-subgrid" : "row-span-1")
  return (
    <li className="relative flex gap-3">
      <div className="flex flex-col items-center pt-2.5">
        {/* Until the runtime applies the move its mark is Pending, then its reason's. */}
        {event.appliedAt === null ? <Spinner aria-label={t("timeline.applying")} className="text-muted-foreground size-3.5" /> : <ReasonMark reason={event.reason} />}
        {!last && <span className="bg-border mt-1 w-px flex-1" aria-hidden />}
      </div>
      <Collapsible open={open} onOpenChange={setOpen} className={cn("min-w-0 flex-1 rounded-md", open && "bg-muted/40", !last && "mb-1")}>
        <div className={cn(CARD,
          opens && "bg-muted/25 hover:bg-muted dark:hover:bg-muted/55 cursor-pointer transition-colors has-[[data-slot=row-press]:focus-visible]:ring-2 has-[[data-slot=row-press]:focus-visible]:ring-inset has-[[data-slot=row-press]:focus-visible]:ring-ring/60 dark:has-[[data-slot=row-press]:focus-visible]:ring-ring/80")}>
          <div className={cn(lines, opens && "pointer-events-none relative z-10")}>
            <span className={FIRST}>
              <span className="font-medium">{REASON_WORDS[event.reason]}</span>
              {moved.length > 0 && (
                <span className={cn("text-muted-foreground min-w-0 [&_[data-slot=text-link]]:tap-none pointer-coarse:[&_[data-slot=use-run]>span]:gap-y-1", opens && "[&_[data-slot=text-link]]:pointer-events-auto")}>
                  <UseRun uses={moved} />
                </span>
              )}
            </span>
            {twoLines && (
              <span className={SECOND}><Moved from={<SelectionWords selection={event.from} names={names} />} to={<SelectionWords selection={event.to} names={names} />} /></span>
            )}
          </div>
          {opens && (
            <CollapsibleTrigger asChild>
              <button type="button" data-slot="row-press" aria-label={`${REASON_WORDS[event.reason]}, ${clock(event.requestedAt)}`} className={cn(lines, "z-0 outline-none after:absolute after:inset-0 after:rounded-md")} />
            </CollapsibleTrigger>
          )}
          <span className={END}>
            <When at={event.requestedAt} />
            {opens && (
              <span aria-hidden className="bg-muted text-muted-foreground pointer-events-none mt-0.5 flex size-[20px] shrink-0 items-center justify-center rounded-full">
                <ChevronDownIcon className={cn("size-3.5 transition-transform", open && "rotate-180")} />
              </span>
            )}
          </span>
        </div>
        {opens && (
          <CollapsibleContent>
            <Evidence event={event} names={names} />
          </CollapsibleContent>
        )}
      </Collapsible>
    </li>
  )
}

function ReplacedRow({ event, names, last }: { event: ReplacedEvent; names: Names; last: boolean }) {
  const twoLines = event.previousLabel !== event.label
  const source = names.sources.find((s) => s.id === event.source)
  return (
    <li className="relative flex gap-3">
      <div className="flex flex-col items-center pt-2.5">
        <MarkIcon mark="warning" />
        {!last && <span className="bg-border mt-1 w-px flex-1" aria-hidden />}
      </div>
      <div className={cn(CARD, "flex-1", !last && "mb-1")}>
        <div className={cn(LINES, "row-span-2 grid-rows-subgrid")}>
          <div className={FIRST}>
            <span className="font-medium">{replacedWords()}</span>
            {source && <UseLink use={{ kind: "pool", exit: { kind: "source", source: source.id }, name: source.name, pool: source.origin.kind }} className="text-muted-foreground hover:text-foreground tap-none" />}
          </div>
          <span className={SECOND}>{twoLines ? <Moved from={<span className="min-w-0">{event.previousLabel}</span>} to={<span>{event.label}</span>} /> : <span>{event.label}</span>}</span>
        </div>
        <span className={END}><When at={event.at} /></span>
      </div>
    </li>
  )
}

/** What a switch moved: each client that has a route on what moved, or a rule's client and its route at the rule, as a Used by
 * names them. */
type Moved = readonly Use[]

function movedOf({ owner, slots: moved }: SwitchEvent, view: View | undefined, servers: Names["servers"]): Moved {
  if (!view) return []
  if (owner.kind !== "rule") {
    const uses: Use[] = view.slots.filter((s) => moved.includes(s.id)).map((slot) => slotUse(slot, view, servers))
    if (owner.kind === "builtin") uses.push(poolUse({ kind: "all" }, view))
    if (owner.kind === "group" && view.groups.some((g) => g.id === owner.group)) uses.push(poolUse(owner, view))
    if (owner.kind === "source" && view.sources.some((s) => s.id === owner.source)) uses.push(poolUse(owner, view))
    return uses
  }
  const slot = view.slots.find((s) => s.id === owner.slot)
  if (!slot) return []
  const route = slot.exit.kind === "route" ? view.routes.find((r) => r.id === (slot.exit as { route: string }).route) : undefined
  const n = ruleNumber(slot.rules, owner.rule)
  return [slotUse(slot, view, servers), ...(route ? [routeUse(route, view, { rule: { id: owner.rule, n } })] : [])]
}

type Entry = { at: number; key: string } & ({ event: SwitchEvent } | { replaced: ReplacedEvent })

/** Switches and replaced servers newest first, the first `limit` of them until the rest are asked for. A switch has its reason, from
 * and to, and the evidence behind it on demand. */
export function SwitchTimeline({ events, replaced, names, view, limit }: { events: SwitchEvent[]; replaced: ReplacedEvent[]; names: Names; view: View | undefined; limit: number }) {
  const entries: Entry[] = [
    ...events.map((event) => ({ at: Date.parse(event.requestedAt), key: event.id, event })),
    ...replaced.map((r) => ({ at: Date.parse(r.at), key: `${r.server}/${r.at}`, replaced: r })),
  ].sort((a, b) => b.at - a.at)
  const [all, setAll] = useState(false)
  const visible = all ? entries : entries.slice(0, limit)
  return (
    <div className="flex flex-col gap-2">
      <ol className="flex flex-col">
        {visible.map((e, i) => "event" in e
          ? <Row key={e.key} event={e.event} names={names} moved={movedOf(e.event, view, names.servers)} last={i === visible.length - 1} />
          : <ReplacedRow key={e.key} event={e.replaced} names={names} last={i === visible.length - 1} />)}
      </ol>
      {visible.length < entries.length && <Button variant="ghost" size="sm" className="self-start" onClick={() => setAll(true)}>{t("timeline.showAll", { n: entries.length })}</Button>}
    </div>
  )
}

/** The timeline while its moves are on their way: rows in the shape they arrive in, a faint rail mark, the reason's place and the
 * time's, and the from → to line with each server's flag and name in skeleton. */
export function TimelineWaiting() {
  const server = (width: string) => <ServerNameWaiting width={width} />
  const rows = [["w-36", "w-28", "w-32"], ["w-28", "w-24", "w-36"]]
  return (
    <ol className="flex flex-col" aria-label={t("timeline.loadingEvents")}>
      {rows.map(([reason, from, to], i) => (
        <li key={reason + from} className="relative flex gap-3">
          <div className="flex flex-col items-center pt-2.5">
            <CircleDashedIcon aria-hidden className="text-muted-foreground/50 size-3.5" />
            {i < rows.length - 1 && <span className="bg-border mt-1 w-px flex-1" aria-hidden />}
          </div>
          <div className={cn("flex min-w-0 flex-1 items-start gap-3 px-3 py-2", i < rows.length - 1 && "mb-1")}>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex h-[1.625em] items-center"><Skeleton className={cn("h-2 rounded-full", reason)} /></span>
              <span className="flex h-[1.625em] items-center gap-2">{server(from)}<ArrowRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />{server(to)}</span>
            </div>
            <span className="flex h-[1.625em] items-center"><Skeleton className="h-2 w-10 rounded-full" /></span>
          </div>
        </li>
      ))}
    </ol>
  )
}
