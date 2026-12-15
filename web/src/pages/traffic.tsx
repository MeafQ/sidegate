/* Traffic: a recording of what every connection opened, by destination, from Record to Stop, narrowed live by one pick (a LAN
 * client across its connections, or a connection) and by a search; and Close connections, which closes live connections for what
 * the pick shows. The recording is this tab's alone and lives in the gateway's memory for ten minutes at most. Only a picked
 * connection is kept in the address; a client, what is searched, and every destination stay on the page. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { ActivityIcon, BanIcon, ChevronDownIcon, GlobeIcon, InfoIcon, SquareIcon } from "lucide-react"
import { Fact } from "@/components/card"
import { CloseConnections } from "@/components/close-connections"
import { BusyButton, NoAnswerRetry } from "@/components/commit"
import { CopyIconButton } from "@/components/copy-button"
import { Flag } from "@/components/flag"
import { EmptyState, Loaded, NoMatch, ReadFailed, Toolbar } from "@/components/page"
import { FACT_CELL } from "@/components/route-line"
import { SearchField } from "@/components/search-field"
import { ServerFact } from "@/components/server"
import { RouteRows, routeRows } from "@/components/slot-line"
import { Quiet, SlotDot, ToneNote } from "@/components/status"
import { censusOf, EVERY_ROW, inPick, pickedSlot, pickKey, standingPick, TrafficPicker, type TrafficPick } from "@/components/traffic-picker"
import { TrafficCalm, TrafficPendingRows, TrafficTable, type SortColumn, type SortDir, type SortState, type TrafficLayout } from "@/components/traffic-table"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { TableBody, TableCell, TableRow } from "@/components/ui/table"
import { useKeptInAddress, useOpenedWith } from "@/lib/address"
import { focusLost } from "@/lib/focus"
import { count, counted, destinationHost, timeSeconds, transferSize } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import { useMainWide } from "@/lib/main-width"
import { stateRead, useServerIndex } from "@/lib/queries"
import type { RecordingItem, RouteView, ServerView, SlotView, View } from "@/lib/schema"
import { exitWords, ruleSummary, slotName } from "@/lib/slots"
import { useRecording, type Recorder } from "@/lib/use-recording"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>
type Slots = ReadonlyMap<string, SlotView>

/** The search param a picked connection is kept in. */
const CONNECTION = "slot"
/** A recording's longest run, the daemon's own. */
const MAX_MS = 10 * 60_000

const DEFAULT_SORT: SortState = { by: "lastSeen", dir: "desc" }
const DEFAULT_DIR: Record<SortColumn, SortDir> = { source: "asc", destination: "asc", hits: "desc", lastSeen: "desc", transferred: "desc" }

/** Widths of `@container/main` (`[data-slot=main]`), in rem, from which each column stands on its own, immune to scrollbar-width flips. */
const WIDE = { hits: 25, transferred: 34, exit: 48, source: 62 } as const
const PANE = "flex min-w-0 flex-col gap-1.5"

const keyOf = (item: Pick<RecordingItem, "slot" | "clientIP" | "network" | "destination">) => `${item.slot}/${item.clientIP}/${item.network}/${item.destination}`
/** The LAN device a row came from as shown: the name UniFi lists, else its address, "" while unknown. */
const clientOf = (item: RecordingItem) => item.clientName || item.clientIP
/** All a row has carried, or null while neither counter is known. */
const carried = (item: RecordingItem): number | null => (item.up === null && item.down === null ? null : (item.up ?? 0) + (item.down ?? 0))

/** "02:14": minutes and seconds, from zero. */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
}

/** Compare two optional numbers, keeping missing values (`null`) last in either direction. */
function compareKnown(a: number | null, b: number | null, dir: SortDir): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  return dir === "asc" ? a - b : b - a
}

function compare(sort: SortState, slots: Slots, who: TrafficLayout["who"]) {
  const sign = sort.dir === "asc" ? 1 : -1
  const name = (item: RecordingItem) => {
    const slot = slots.get(item.slot)
    return slot ? slotName(slot) : item.slot
  }
  const lead = (item: RecordingItem) => clientOf(item) || name(item)
  /** By client as shown, an unknown one last in either direction. */
  const client = (a: RecordingItem, b: RecordingItem, by: number) => {
    const [x, y] = [clientOf(a), clientOf(b)]
    return x === y ? 0 : x === "" ? 1 : y === "" ? -1 : by * x.localeCompare(y)
  }
  const place = (a: RecordingItem, b: RecordingItem) =>
    a.destination.localeCompare(b.destination) || name(a).localeCompare(name(b)) || client(a, b, 1) || a.network.localeCompare(b.network) || a.clientIP.localeCompare(b.clientIP)
  const recent = (a: RecordingItem, b: RecordingItem) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) || place(a, b)
  switch (sort.by) {
    case "destination": return (a: RecordingItem, b: RecordingItem) => sign * a.destination.localeCompare(b.destination) || place(a, b)
    case "source": return who === "client"
      ? (a: RecordingItem, b: RecordingItem) => client(a, b, sign) || recent(a, b)
      : who === "slot"
        ? (a: RecordingItem, b: RecordingItem) => sign * name(a).localeCompare(name(b)) || recent(a, b)
        : (a: RecordingItem, b: RecordingItem) => sign * lead(a).localeCompare(lead(b)) || sign * name(a).localeCompare(name(b)) || recent(a, b)
    case "hits": return (a: RecordingItem, b: RecordingItem) => sign * (a.hits - b.hits) || recent(a, b)
    case "transferred": return (a: RecordingItem, b: RecordingItem) => compareKnown(carried(a), carried(b), sort.dir) || recent(a, b)
    case "lastSeen": return (a: RecordingItem, b: RecordingItem) => sign * (Date.parse(a.lastSeenAt) - Date.parse(b.lastSeenAt)) || place(a, b)
  }
}

/** A connection's current exit in words, fallback when no decision or server is known. */
function exitText(slot: SlotView, view: View, servers: Servers): string {
  const exit = slot.exit
  const words = exitWords(exit, view.groups, view.sources, servers, view.routes)
  const server = slot.appliedServer ? servers.get(slot.appliedServer) : undefined
  return server && exit.kind !== "server" && exit.kind !== "direct" && exit.kind !== "block" && exit.kind !== "route" ? `${words} → ${server.label}` : words
}

/** A server exit button opening Dashboard's `ServerFact` card right in place. */
function ExitServer({ server }: { server: ServerView }) {
  return (
    <ServerFact server={server} side="bottom" align="start">
      <button type="button" data-slot="exit-server" className={cn("-mx-1.5 inline-flex min-h-5 max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-left text-foreground", FACT_CELL)}>
        <Flag code={server.country.code} titled={false} />
        <span className="truncate">{server.label}</span>
      </button>
    </ServerFact>
  )
}

/** Direct or Block with its mark, matching `RouteExit` on the Dashboard. */
function LeafBadge({ kind }: { kind: "direct" | "block" }) {
  const Icon = kind === "block" ? BanIcon : GlobeIcon
  return (
    <span className="text-muted-foreground inline-flex max-w-full min-w-0 items-center gap-1.5">
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{kind === "block" ? t("common.block") : t("common.direct")}</span>
    </span>
  )
}

/** The actual exit a row took: a server with its flag and `ServerFact` hovercard, Direct, or Block. */
function ExitValue({ view, slot, item, servers }: { view: View; slot: SlotView; item: RecordingItem; servers: Servers }) {
  if (item.lastExit) {
    if (item.lastExit.kind === "direct" || item.lastExit.kind === "block") return <LeafBadge kind={item.lastExit.kind} />
    const server = servers.get(item.lastExit.server)
    return server ? <ExitServer server={server} /> : <Quiet className="max-w-full truncate">{t("traffic.unknownServer")}</Quiet>
  }
  if (slot.exit.kind === "route") return null
  if (slot.exit.kind === "direct" || slot.exit.kind === "block") return <LeafBadge kind={slot.exit.kind} />
  const applied = slot.appliedServer ? servers.get(slot.appliedServer) : undefined
  if (applied) return <ExitServer server={applied} />
  return <Quiet className="max-w-full truncate">{exitText(slot, view, servers)}</Quiet>
}

/** The split-route rule that matched a row: opens Dashboard's `RouteRows` popover in place with the winning rule highlighted,
 * keeping any recording alive unless the user follows the route link inside it. */
function RouteMatch({ view, slot, route, item, servers }: { view: View; slot: SlotView; route: RouteView; item: RecordingItem; servers: Servers }) {
  const [open, setOpen] = useState(false)
  const openedByPointer = useRef(false)
  const index = item.lastRule === null ? -1 : route.rules.findIndex((r) => r.id === item.lastRule)
  const rule = index >= 0 ? route.rules[index] : null
  const matched = rule ? rule.id : item.lastRule === null && item.lastExit !== null ? "default" : null
  const label = rule ? t("traffic.ruleMatch", { n: index + 1, summary: ruleSummary(rule, view.lists) })
    : matched === "default" ? t("delete.everythingElse")
    : route.name
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="route-match"
          aria-label={t("traffic.rulePopover", { rule: label, route: route.name })}
          onPointerDown={() => { openedByPointer.current = true }}
          onKeyDown={() => { openedByPointer.current = false }}
          className={cn("-mx-1.5 inline-flex min-h-5 max-w-full min-w-0 items-center gap-1 rounded-md px-1.5 text-left text-xs text-muted-foreground hover:text-foreground", FACT_CELL)}
        >
          <span className="truncate">{label}</span>
          <ChevronDownIcon aria-hidden className="size-3 shrink-0 opacity-70" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="@container/menu w-[min(34rem,calc(100vw-2rem))] gap-0 overflow-hidden p-0"
        onOpenAutoFocus={(e) => {
          if (openedByPointer.current) {
            e.preventDefault()
            openedByPointer.current = false
          }
        }}>
        <RouteRows
          slot={slot}
          rows={routeRows(slot, view)}
          name={route.name}
          view={view}
          servers={servers}
          matched={matched}
          testDestination={destinationHost(item.destination)}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  )
}

/** The Exit cell: where the traffic went on line 1 (`ServerFact` / Direct / Block), and on a split route, the rule that sent it
 * there underneath, opening the route's breakdown popover in place. */
function ExitCell({ view, slot, item, servers }: { view: View; slot: SlotView; item: RecordingItem; servers: Servers }) {
  const { exit } = slot
  const route = exit.kind === "route" ? view.routes.find((r) => r.id === exit.route) : undefined
  const value = <ExitValue view={view} slot={slot} item={item} servers={servers} />
  if (!route) return value
  return (
    <div className="flex max-w-full min-w-0 flex-col items-start gap-0.5">
      {value}
      <RouteMatch view={view} slot={slot} route={route} item={item} servers={servers} />
    </div>
  )
}

/** Total bytes transferred, opening a Receive / Send breakdown card on hover, tap or focus. */
function TransferredCell({ down, up }: { down: number | null; up: number | null }) {
  const total = transferSize((down ?? 0) + (up ?? 0))
  const received = transferSize(down)
  const sent = transferSize(up)
  return (
    <Fact
      asChild
      side="bottom"
      align="end"
      label={`${total}: ${t("traffic.received")} ${received}, ${t("traffic.sent")} ${sent}`}
      lines={[
        { name: t("traffic.received"), words: received },
        { name: t("traffic.sent"), words: sent },
      ]}
    >
      <button type="button" data-slot="transferred-total" className={cn("-mr-1.5 ml-auto inline-flex min-h-6 items-center justify-end rounded-md px-1.5 tabular-nums", FACT_CELL)}>
        {total}
      </button>
    </Fact>
  )
}

/** A connection by its dot and name, `quiet` under the client it carried. */
function ConnectionName({ slot, servers, quiet = false }: { slot: SlotView; servers: Servers; quiet?: boolean }) {
  return (
    <span className={cn("inline-flex max-w-full min-w-0 items-center gap-1.5", quiet ? "text-muted-foreground" : "text-foreground")}>
      <SlotDot slot={slot} servers={servers} decorative />
      <span className="truncate">{slotName(slot)}</span>
    </span>
  )
}

/** A LAN device's address in figures, quiet under its name. */
const Address = ({ ip }: { ip: string }) => <Quiet className="block max-w-full truncate"><bdi dir="ltr" className="tabular-nums">{ip}</bdi></Quiet>

/** Who a row came from. Every connection: the device UniFi names, else its address, with its connection quiet under it, or the
 * connection first where the two share a name; the connection alone with no client known. One connection: the client alone, or a
 * quiet dash in a column of its own. One device: its connection alone. */
function Who({ who, slot, item, servers, folded }: { who: "source" | "client" | "slot"; slot: SlotView; item: RecordingItem; servers: Servers; folded: boolean }) {
  if (who === "slot") return <ConnectionName slot={slot} servers={servers} />
  const { clientName: device, clientIP: ip } = item
  const named = (title?: string) => <span className="block max-w-full truncate text-foreground" title={title}>{device}</span>
  const address = <bdi dir="ltr" className="block max-w-full truncate text-foreground tabular-nums">{ip}</bdi>
  const under = ip && <Address ip={ip} />
  if (who === "client") {
    if (device) return <Lines first={named()} second={under} />
    return ip ? address : folded ? null : <Quiet>—</Quiet>
  }
  const connection = <ConnectionName slot={slot} servers={servers} />
  const quiet = <ConnectionName slot={slot} servers={servers} quiet />
  if (device && device.localeCompare(slotName(slot), undefined, { sensitivity: "accent" }) !== 0) return <Lines first={named(ip || undefined)} second={quiet} />
  if (device) return <Lines first={connection} second={under} />
  if (ip) return <Lines first={address} second={quiet} />
  return connection
}

/** A cell's two lines, the second quiet, or the first alone. */
function Lines({ first, second }: { first: ReactNode; second: ReactNode }) {
  if (!second) return <>{first}</>
  return <span className="flex max-w-full min-w-0 flex-col gap-0.5">{first}{second}</span>
}

function Row({ view, slot, item, servers, layout }: { view: View; slot: SlotView; item: RecordingItem; servers: Servers; layout: TrafficLayout }) {
  const field = useRef<HTMLElement>(null)
  const { who, showSource, showExit, showHits, showTransferred } = layout
  /* A blocked name got no answer, so nothing connected: no port, no bytes and no flows. */
  const dns = item.network === "dns"
  const transport = dns ? t("traffic.blockedAtDns") : [item.network.toUpperCase(), item.protocol && item.protocol.toUpperCase()].filter(Boolean).join(" · ")
  const foldSource = !showSource && who !== null
  const foldExit = !showExit
  return (
    <TableRow data-slot="traffic-row" className="group/row h-15">
      {showSource && who !== null && (
        <TableCell className="truncate align-middle">
          <Who who={who} slot={slot} item={item} servers={servers} folded={false} />
        </TableCell>
      )}
      <TableCell className="align-middle whitespace-normal">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1">
            <bdi ref={field} dir="ltr" title={item.destination} className="min-w-0 truncate font-medium">{item.destination}</bdi>
            {dns && <span data-slot="dns-badge" className="text-muted-foreground inline-flex h-5 shrink-0 items-center rounded-sm border px-1.5 text-2xs font-medium">{t("traffic.dns")}</span>}
            <CopyIconButton text={item.destination} label={t("copy.label", { what: item.destination })} field={field} />
          </div>
          <Quiet className="truncate">
            {transport}
            {item.originalDestination && <> · <bdi dir="ltr">{item.originalDestination}</bdi></>}
          </Quiet>
          {(foldSource || foldExit) && (
            <div className="flex min-w-0 flex-col items-start gap-1 pt-0.5">
              {foldSource && <Who who={who} slot={slot} item={item} servers={servers} folded />}
              {foldExit && <ExitCell view={view} slot={slot} item={item} servers={servers} />}
            </div>
          )}
        </div>
      </TableCell>
      {showExit && (
        <TableCell className="truncate align-middle">
          <ExitCell view={view} slot={slot} item={item} servers={servers} />
        </TableCell>
      )}
      {showHits && (
        <TableCell className="text-right align-middle tabular-nums">{item.hits}</TableCell>
      )}
      <TableCell className="text-right align-middle">
        <div className="flex flex-col items-end gap-0.5">
          <span className="tabular-nums">{timeSeconds(item.lastSeenAt)}</span>
          {!showHits && <Quiet className="whitespace-nowrap tabular-nums">{counted(item.hits, "hit")}</Quiet>}
        </div>
      </TableCell>
      {showTransferred && (
        <TableCell className="text-right align-middle">
          {item.up === null && item.down === null ? <Quiet>—</Quiet> : <TransferredCell down={item.down} up={item.up} />}
        </TableCell>
      )}
    </TableRow>
  )
}

/** Record, at its own width, or Stop with the running time, which grows into the search's room so Clear beside it never moves; and
 * Clear, offered while the recording holds rows. */
function Controls({ recorder, elapsed }: { recorder: Recorder; elapsed: string }) {
  const { view, pressing, press } = recorder
  const state = view?.state ?? null
  const out = pressing !== null
  const recording = state === "recording"
  const nothing = (view?.items.length ?? 0) === 0 || state === null || state === "busy"
  const main = useRef<HTMLButtonElement>(null)
  const clear = useRef<HTMLButtonElement>(null)
  const cleared = useRef(false)
  /* A Clear that empties the recording disables itself: the keys go to Record or Stop before the browser drops them to the page. */
  useLayoutEffect(() => {
    if (out || !cleared.current) return
    cleared.current = false
    if (nothing && (document.activeElement === clear.current || focusLost())) main.current?.focus({ preventScroll: true })
  }, [out, nothing])
  return (
    <>
      <BusyButton ref={main} variant={recording ? "destructive" : "outline"} busy={out} spinning={pressing === (recording ? "stop" : "start")}
        disabled={state === null || state === "busy"} data-control="recording" aria-label={recording ? t("traffic.stop") : undefined}
        icon={recording
          ? <SquareIcon aria-hidden className="size-3.5 fill-current" />
          : <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center"><span className="bg-destructive size-2 shrink-0 rounded-full" /></span>}
        onClick={() => press(recording ? "stop" : "start")} className="shrink-0">
        {recording ? <span>{t("traffic.stop")} <span aria-hidden className="tabular-nums">{elapsed}</span></span> : t("traffic.record")}
      </BusyButton>
      <BusyButton ref={clear} variant="outline" busy={out} spinning={pressing === "clear"} disabled={nothing} data-control="recording"
        onClick={() => { cleared.current = true; press("clear") }} className="shrink-0">
        {t("traffic.clear")}
      </BusyButton>
    </>
  )
}

/** Ticks every second while `on`, for the recording's running time. */
function useTicking(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [on])
  return now
}

/** The columns `@container/main` has room for, measured outside `[data-scroller]` so scrollbars never flip columns. */
function usePaneLayout(who: TrafficLayout["who"]): TrafficLayout {
  const showHits = useMainWide(WIDE.hits)
  const showTransferred = useMainWide(WIDE.transferred)
  const showExit = useMainWide(WIDE.exit)
  const showSource = useMainWide(WIDE.source) && who !== null
  return { who, showSource, showExit, showHits, showTransferred }
}

function Traffic({ view }: { view: View }) {
  const servers = useServerIndex()
  const opened = useOpenedWith()
  const [chosen, setPick] = useState<TrafficPick>(() => {
    const slot = opened(CONNECTION)
    return slot === null ? EVERY_ROW : { kind: "slot", slot }
  })
  const [search, setSearch] = useState("")
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT)
  const searchField = useRef<HTMLInputElement>(null)
  const none = view.slots.length === 0
  const recorder = useRecording(!none)
  const { view: recording, failure, noAnswer } = recorder
  const state = recording?.state ?? null
  const now = useTicking(state === "recording")

  const slots: Slots = new Map(view.slots.map((s) => [s.id, s]))
  /* Every recording is of every connection: the pick and the search only narrow what it shows. */
  const recorded = (recording?.items ?? []).filter((item) => slots.has(item.slot))
  const census = censusOf(recorded, slots)
  const pick = standingPick(chosen, census, slots)
  if (pick !== chosen) setPick(pick)
  const picked = pickedSlot(pick)
  useKeptInAddress({ [CONNECTION]: picked })
  const items = recorded.filter((item) => inPick(pick, item))

  /* The Source column says only what the rows don't already share: every row names its client and connection, one connection names
   * its client (none for UniFi OS), and one client names its connection. */
  const who: TrafficLayout["who"] = pick.kind === "all" ? "source"
    : pick.kind === "client" ? "slot"
    : slots.get(pick.slot)?.ingress.kind === "gateway" ? null : "client"
  const layout = usePaneLayout(who)
  const { showSource, showHits, showTransferred } = layout

  const sortVisible = (col: SortColumn) =>
    col === "destination" || col === "lastSeen" || (col === "hits" && showHits) || (col === "transferred" && showTransferred) || (col === "source" && showSource && who !== null)
  const effectiveSort = sortVisible(sort.by) ? sort : DEFAULT_SORT
  const toggleSort = (col: SortColumn) => {
    setSort(effectiveSort.by === col ? { by: col, dir: effectiveSort.dir === "asc" ? "desc" : "asc" } : { by: col, dir: DEFAULT_DIR[col] })
  }

  const q = search.trim().toLowerCase()
  const matching = items.filter((item) => {
    const slot = slots.get(item.slot)
    return slot !== undefined && `${item.destination} ${item.originalDestination} ${slotName(slot)} ${item.clientName} ${item.clientIP} ${item.network} ${item.protocol}`.toLowerCase().includes(q)
  })
  const sorted = matching.toSorted(compare(effectiveSort, slots, who))

  /* Rows keep their places while the table holds focus. Asking for another order, pick, search or a cleared recording re-ranks at
   * once. */
  const [focused, setFocused] = useState(false)
  const [rank, setRank] = useState<{ keys: readonly string[]; why: string }>({ keys: [], why: "" })
  const why = [effectiveSort.by, effectiveSort.dir, pickKey(pick), q, recording?.generation ?? ""].join("\n")
  const keys = sorted.map(keyOf)
  if ((rank.why !== why || !focused) && (rank.why !== why || keys.length !== rank.keys.length || keys.some((k, i) => k !== rank.keys[i]))) setRank({ keys, why })
  const place = new Map(rank.keys.map((key, i) => [key, i]))
  const rows = sorted.toSorted((a, b) => (place.get(keyOf(a)) ?? rank.keys.length) - (place.get(keyOf(b)) ?? rank.keys.length))

  if (none) {
    return (
      <EmptyState icon={<ActivityIcon />} title={t("traffic.noneTitle")}>
        <Quiet>{t("traffic.noneDesc")}</Quiet>
        <Button asChild variant="outline"><Link to="/">{t("traffic.toDashboard")}</Link></Button>
      </EmptyState>
    )
  }

  const total = new Set(recorded.map((item) => item.destination)).size
  const shown = new Set(matching.map((item) => item.destination)).size
  const destinations = shown !== total && total > 0 ? tp("traffic.shownOfTotal", total, { shown }) : counted(shown, "destination")

  const meta = state === "busy" ? t("traffic.busy")
    : state === "stopped" && recording?.stoppedAt ? `${destinations} · ${t("traffic.stoppedAt", { time: timeSeconds(recording.stoppedAt) })}`
    : state === null ? null : destinations
  const ran = state === "recording" && recorder.startedLocal !== null ? Math.min(MAX_MS, now - recorder.startedLocal) : 0

  let tableBody: ReactNode = null
  let tableLine: ReactNode
  if (recording === null) {
    if (failure) tableLine = <ReadFailed place="empty" {...failure} />
    else tableBody = <TrafficPendingRows layout={layout} />
  } else if (rows.length > 0) {
    tableBody = (
      <TableBody data-slot="traffic-rows" onFocus={() => setFocused(true)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false) }}>
        {rows.flatMap((item) => {
          const slot = slots.get(item.slot)
          return slot ? [<Row key={keyOf(item)} view={view} slot={slot} item={item} servers={servers} layout={layout} />] : []
        })}
      </TableBody>
    )
  } else if (q && items.length > 0) {
    tableLine = <NoMatch label={t("traffic.clearSearch")} onClear={() => { setSearch(""); searchField.current?.focus() }} />
  } else if (state === "recording") {
    tableLine = <TrafficCalm title={t("traffic.waiting")} />
  } else if (state === "stopped") {
    tableLine = <TrafficCalm title={t("traffic.noneRecorded")} />
  } else {
    tableLine = <TrafficCalm title={t("traffic.ready")} />
  }

  const notes = recording && [
    state === "busy" && t("traffic.busyNote"),
    recording.capped && t("traffic.capped", { limit: count(recording.limit) }),
    recording.interrupted && t("traffic.interrupted"),
    recording.dropped > 0 && t("traffic.dropped", { count: count(recording.dropped) }),
  ].filter((note): note is string => typeof note === "string")

  return (
    <div className={PANE}>
      <Toolbar>
        <TrafficPicker pick={pick} census={census} slots={view.slots} servers={servers} recording={state === "recording"} onPick={setPick} className="max-w-full min-w-28 flex-[0_1_auto]" />
        <div className="flex min-w-0 flex-[2_1_15rem] flex-wrap items-center gap-2">
          <SearchField ref={searchField} className="min-w-0 flex-[1_1_10rem]" placeholder={t("traffic.search")} label={t("traffic.search")} value={search} onValueChange={setSearch} autoComplete="off" />
          {/* Close connections keeps its line beside Clear, past a hairline, until a phone's width takes it to a line of its own. */}
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
            <div className="flex shrink-0 items-center gap-2"><Controls recorder={recorder} elapsed={clock(ran)} /></div>
            <div className="flex shrink-0 items-center gap-2">
              <Separator orientation="vertical" className="hidden h-4 data-vertical:self-center @row/main:block" />
              <CloseConnections pick={pick} census={census} slots={view.slots} servers={servers} tcpDestroy={recording?.tcpDestroyAvailable ?? true} />
            </div>
          </div>
        </div>
      </Toolbar>
      {noAnswer && <NoAnswerRetry status={noAnswer.status} onRetry={() => recorder.press(noAnswer.press)} className="flex-wrap" />}
      <div data-slot="traffic-meta" className="text-muted-foreground flex min-h-7 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span role="status" className="min-w-0 flex-1 tabular-nums">{meta}</span>
        <Fact label={t("traffic.coverage")} lines={[{ words: t("traffic.factNew") }, { words: t("traffic.factMemory") }]} cue="box"
          className="text-muted-foreground size-7 shrink-0 items-center justify-center">
          <InfoIcon aria-hidden className="size-3.5" />
        </Fact>
      </div>
      {notes?.map((note) => <ToneNote key={note} tone="warn">{note}</ToneNote>)}
      {recording !== null && failure && <ReadFailed place="row" {...failure} />}
      <TrafficTable layout={layout} sort={effectiveSort} onSort={toggleSort} line={tableLine}>
        {tableBody}
      </TrafficTable>
    </div>
  )
}

const TrafficWaiting = () => {
  const layout = usePaneLayout("source")
  return (
    <div className={PANE}>
      <Skeleton className="h-8 w-full max-w-xl rounded-md" />
      <div className="min-h-7" />
      <TrafficTable layout={layout} sort={DEFAULT_SORT} onSort={() => {}}>
        <TrafficPendingRows layout={layout} />
      </TrafficTable>
    </div>
  )
}

/** Traffic, at /traffic. */
export function TrafficPage() {
  return <Loaded query={stateRead} skeleton={<TrafficWaiting />}>{(view) => <Traffic view={view} />}</Loaded>
}
