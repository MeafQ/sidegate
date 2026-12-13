import { Fragment, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { ArrowRightIcon, ChevronDownIcon, CircleDashedIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Fact, type Line } from "@/components/card"
import { failureOf, type Read } from "@/components/page"
import { ServerName, ServerNameWaiting } from "@/components/server"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { EntityMark, UseLink, UseRun } from "@/components/entity"
import { DotMark, MarkIcon, Quiet, RatingMark, type Mark } from "@/components/status"
import { REASON_WORDS, replacedWords, SIGNAL_WORDS, ago, clock, ms } from "@/lib/format"
import { t } from "@/lib/i18n"
import type { LineageId, ReplacedEvent, ServerView, Selection, SourceView, SwitchEvent, SwitchReason, Verdict, View } from "@/lib/schema"
import type { ServerRating } from "@/lib/health"
import { pastDownWords, routeUse, ruleNumber, usageWords, type Use, slotUse } from "@/lib/slots"
import { cn } from "@/lib/utils"

const REASON_MARK: Record<SwitchReason, Mark> = {
  initialSelection: "none", failureMove: "danger", slownessMove: "warning", improvementMove: "ok", exitChanged: "none",
  serverLeftFeed: "warning", serverRefused: "danger", revisionChanged: "none", recovery: "ok", udpMove: "warning",
}

/** A reason's mark, as its rail draws it and as the Reason select's option does, so an option looks like the row it filters. */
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
      {source && <span className="text-muted-foreground inline-flex min-w-0 flex-[1_1_4rem] items-center gap-1.5"><span aria-hidden className="@max-[12rem]/event:hidden">·</span><EntityMark kind={source.origin.kind} className="size-3" /><span className="min-w-0 truncate">{source.name}</span></span>}
    </span>
  )
}

type Signal = SwitchEvent["evidence"][number]

/** A column a narrow table can do without, in the order they go: what its header says and how its cell draws a signal. */
type Optional = { key: string; name: string; right?: boolean; mono?: boolean; words: (e: Signal) => string }
const OPTIONAL: Optional[] = [
  { key: "newConnection", get name() { return t("timeline.col.connect") }, right: true, words: (e) => ms(e.newConnectionMs) },
  { key: "target", get name() { return t("timeline.col.target") }, mono: true, words: (e) => e.target },
  { key: "round", get name() { return t("timeline.col.round") }, right: true, words: (e) => (e.round ? String(e.round) : "—") },
  { key: "ping", get name() { return t("server.col.ping") }, right: true, words: (e) => ms(e.pingMs) },
  { key: "signal", get name() { return t("timeline.col.signal") }, words: (e) => SIGNAL_WORDS[e.kind] },
]

/** How many of the optional columns the table hides: as few as let it fit its frame without scrolling. It is measured whenever the
 * frame or the table changes size, with every column shown, hiding them in their order until it fits, and the cells are left as
 * measured, so the render that follows changes nothing on the screen. */
function useHidden(frame: RefObject<HTMLDivElement | null>) {
  const [hidden, setHidden] = useState(0)
  useLayoutEffect(() => {
    const el = frame.current
    const table = el?.querySelector("table")
    if (!el || !table) return
    const fit = () => {
      const cells = (key: string) => el.querySelectorAll<HTMLElement>(`[data-col=${key}]`)
      for (const c of OPTIONAL) for (const cell of cells(c.key)) cell.hidden = false
      let k = 0
      for (; k < OPTIONAL.length && table.offsetWidth > el.clientWidth; k++) for (const cell of cells(OPTIONAL[k].key)) cell.hidden = true
      setHidden(k)
    }
    const resized = new ResizeObserver(fit)
    resized.observe(el)
    resized.observe(table)
    return () => resized.disconnect()
  }, [frame])
  return new Set(OPTIONAL.slice(0, hidden).map((c) => c.key))
}

/** A signal's Result: the Dot and its word. Where the table hides columns, its card holds them. */
function Result({ signal, hidden }: { signal: Signal; hidden: readonly Optional[] }) {
  const { rating, words } = RESULT[signal.verdict]
  if (hidden.length === 0) return <span className="flex items-center gap-1.5 whitespace-nowrap"><RatingMark rating={rating} />{words}</span>
  const lines: Line[] = hidden.map((c) => ({ name: c.name, words: c.words(signal), drawn: c.mono ? <span className="font-mono">{c.words(signal)}</span> : undefined }))
  /* A dotted underline says its word opens the hidden columns, where no pointer hovers to show it. */
  return (
    <Fact lines={lines} label={words} className="-my-1.5 justify-center">
      <span className="flex items-center gap-1.5 whitespace-nowrap"><RatingMark rating={rating} /><span className="decoration-muted-foreground/60 underline decoration-dotted underline-offset-2">{words}</span></span>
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
    <Fact lines={[{ words: clock(at) }]} label={`${said}, ${clock(at)}`} held={{ open, onOpenChange: setOpen }} side="left"
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen(true) } }}
      className="text-muted-foreground tap-none relative z-10 -my-1 min-h-0 shrink-0 justify-center px-0.5 py-1 tabular-nums @max-[14rem]/event:mt-0">
      <span data-slot="when-words">{said}</span>
    </Fact>
  )
}

/** In the table's order, the columns this width shows. */
const IN_ORDER = ["signal", "target", "round", "ping", "newConnection"]

function Evidence({ event, names }: { event: SwitchEvent; names: Names }) {
  const frame = useRef<HTMLDivElement>(null)
  const hides = useHidden(frame)
  const column = (key: string) => OPTIONAL.find((c) => c.key === key) as Optional
  const shown = (key: string) => !hides.has(key)
  const hidden = IN_ORDER.filter((key) => hides.has(key)).map(column)
  const head = (key: string) => <TableHead data-col={key} hidden={!shown(key)} className={cn(column(key).right && "text-right")}>{column(key).name}</TableHead>
  const cell = (key: string, e: Signal) => (
    <TableCell data-col={key} hidden={!shown(key)} className={cn(column(key).right && "text-right tabular-nums", column(key).mono && "font-mono", column(key).words(e) === "—" && "text-muted-foreground")}>{column(key).words(e)}</TableCell>
  )
  const [signal, ...rest] = IN_ORDER
  return (
    <div className="px-3 pb-3">
      <div ref={frame} className="overflow-hidden rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              {head(signal)}
              <TableHead>{t("server.label")}</TableHead>
              {rest.map((key) => <Fragment key={key}>{head(key)}</Fragment>)}
              <TableHead>{t("timeline.col.result")}</TableHead>
              <TableHead className="text-right">{t("timeline.col.at")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {event.evidence.map((e, i) => (
              <TableRow key={i} className="hover:bg-transparent">
                {cell(signal, e)}
                <TableCell><ServerName id={e.server} {...names} withProvider={false} /></TableCell>
                {rest.map((key) => <Fragment key={key}>{cell(key, e)}</Fragment>)}
                <TableCell><Result signal={e} hidden={hidden} /></TableCell>
                <TableCell className="text-right tabular-nums">{clock(e.at)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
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
 * full width, so a long move isn't cut beside an empty half. The words take the grid's place as its own lines (`LINES`), so a row's
 * press can be them with the time standing over it, never inside it. A card too narrow for its words beside the time, under large
 * text, gives the first line the full width and puts the time and the chevron on a line of their own under the words. */
const CARD = "@container/event relative grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-0.5 rounded-md px-3 py-2"
const LINES = "col-span-2 col-start-1 row-start-1 grid grid-cols-subgrid gap-y-0.5 text-left"
const FIRST = "col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-x-2 @max-[14rem]/event:col-span-2"
const SECOND = "col-span-2 row-start-2 min-w-0"
const END = "col-start-2 row-start-1 flex items-start gap-1.5 @max-[14rem]/event:col-span-2 @max-[14rem]/event:col-start-1 @max-[14rem]/event:row-start-auto @max-[14rem]/event:justify-between"

/** A switch, naming every slot it moved. One with signals opens on a press anywhere on its row, its words the trigger; it rests on a faint ground with its chevron in a pill, apart from a row with nothing to open. The time sits
 * above the row's press, so a press on it opens its own card, and the chevron under it, so a press there opens the row. While the
 * server list's read has failed, a server's name is a control of its own, so the trigger is the reason alone, its press still
 * stretched over the row. */
function Row({ event, names, moved, last }: { event: SwitchEvent; names: Names; moved: Moved; last: boolean }) {
  const [open, setOpen] = useState(false)
  const opens = event.evidence.length > 0
  const nests = failureOf(names.list) !== null
  /* The row's words are its press: links stand in its details instead. */
  const inTrigger = opens && !nests
  const PRESS = "outline-none after:absolute after:inset-0 after:rounded-md"
  const reason = opens && nests
    ? <CollapsibleTrigger asChild><button type="button" data-slot="row-press" className={cn("text-left font-medium", PRESS)}>{REASON_WORDS[event.reason]}</button></CollapsibleTrigger>
    : <span className="font-medium">{REASON_WORDS[event.reason]}</span>
  const twoLines = JSON.stringify(event.from) !== JSON.stringify(event.to)
  const words = (
    <>
      <span className={FIRST}>
        {reason}
        {moved.length > 0 && <span className="text-muted-foreground min-w-0"><MovedNames moved={moved} linked={!inTrigger} /></span>}
      </span>
      {twoLines && (
        <span className={SECOND}><Moved from={<SelectionWords selection={event.from} names={names} />} to={<SelectionWords selection={event.to} names={names} />} /></span>
      )}
    </>
  )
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
          opens && "bg-muted/25 hover:bg-muted dark:hover:bg-muted/55 cursor-pointer transition-colors has-[[data-slot=row-press]:focus-visible]:ring-2 has-[[data-slot=row-press]:focus-visible]:ring-inset has-[[data-slot=row-press]:focus-visible]:ring-ring")}>
          {opens && !nests ? (
            <CollapsibleTrigger asChild>
              <button type="button" data-slot="row-press" className={cn(lines, PRESS)}>{words}</button>
            </CollapsibleTrigger>
          ) : <div className={lines}>{words}</div>}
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
            {inTrigger && moved.length > 0 && <div data-slot="moved-links" className="text-muted-foreground px-3 pb-2 pointer-coarse:pt-2"><UseRun uses={moved} /></div>}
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
            {source && <UseLink use={{ kind: "pool", exit: { kind: "source", source: source.id }, name: source.name, pool: source.origin.kind }} className="text-muted-foreground hover:text-foreground" />}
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
  if (owner.kind !== "rule") return view.slots.filter((s) => moved.includes(s.id)).map((slot) => slotUse(slot, view, servers))
  const slot = view.slots.find((s) => s.id === owner.slot)
  if (!slot) return []
  const route = slot.exit.kind === "route" ? view.routes.find((r) => r.id === (slot.exit as { route: string }).route) : undefined
  const n = ruleNumber(slot.rules, owner.rule)
  return [slotUse(slot, view, servers), ...(route ? [routeUse(route, view, { rule: { id: owner.rule, n } })] : [])]
}

/** "Home · Desk · Apple TV", each after its mark: links where the row's words are no press of their own, else their words alone,
 * since a link can't stand in the press, and the row's details hold the links. A client's dot is decoration there: the row says what
 * moved, not how each client is now. */
function MovedNames({ moved, linked }: { moved: Moved; linked: boolean }) {
  if (linked) return <UseRun uses={moved} />
  return moved.map((use, i) => (
    <Fragment key={i}>
      {i > 0 && " · "}
      <span className="inline-flex items-center gap-1.5">
        {use.kind === "client" || use.kind === "gateway" ? <DotMark look={use.dot} decorative /> : use.kind === "route" ? <EntityMark kind="route" tone={use.tone} /> : null}
        {usageWords(use)}
      </span>
    </Fragment>
  ))
}

type Entry = { at: number; key: string } & ({ event: SwitchEvent } | { replaced: ReplacedEvent })

/** Switches and replaced servers newest first. A switch has its reason, from and to, and the evidence behind it on demand. */
export function SwitchTimeline({ events, replaced = [], names, view, limit }: { events: SwitchEvent[]; replaced?: ReplacedEvent[]; names: Names; view: View | undefined; limit?: number }) {
  const entries: Entry[] = [
    ...events.map((event) => ({ at: Date.parse(event.requestedAt), key: event.id, event })),
    ...replaced.map((r) => ({ at: Date.parse(r.at), key: `${r.server}/${r.at}`, replaced: r })),
  ].sort((a, b) => b.at - a.at)
  const [shown, setShown] = useState(limit ?? entries.length)
  const visible = entries.slice(0, shown)
  return (
    <div className="flex flex-col gap-2">
      <ol className="flex flex-col">
        {visible.map((e, i) => "event" in e
          ? <Row key={e.key} event={e.event} names={names} moved={movedOf(e.event, view, names.servers)} last={i === visible.length - 1} />
          : <ReplacedRow key={e.key} event={e.replaced} names={names} last={i === visible.length - 1} />)}
      </ol>
      {shown < entries.length && <Button variant="ghost" size="sm" className="self-start" onClick={() => setShown(entries.length)}>{t("timeline.showAll", { n: entries.length })}</Button>}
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
