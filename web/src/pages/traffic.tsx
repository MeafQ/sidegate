/* Traffic: a recording of what every connection opened, by destination, from Record to Stop, filtered by connection, device
 * and search. The recording is this tab's alone and lives in the gateway's memory for ten minutes at most. Only a picked
 * connection is kept in the address; a client, what is searched, and every destination stay on the page. */
import { Fragment, memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { ActivityIcon, BanIcon, ChevronDownIcon, GlobeIcon, InfoIcon, SquareIcon } from "lucide-react"
import { Fact } from "@/components/card"
import { CloseConnections, closeTarget } from "@/components/close-connections"
import { BusyButton, NoAnswerRetry } from "@/components/commit"
import { CopyIconButton } from "@/components/copy-button"
import { Flag } from "@/components/flag"
import { EmptyState, Loaded, NoMatch, ReadFailed } from "@/components/page"
import { FACT_CELL } from "@/components/route-line"
import { placed, RowGap, rowCountOf, useRowFocus, useRowWindow, type RowPlace } from "@/components/row-window"
import { SearchField, searchMatcher } from "@/components/search-field"
import { ServerFact } from "@/components/server"
import { RoutePopover } from "@/components/slot-line"
import { Quiet, SlotDot, ToneNote } from "@/components/status"
import { censusOf, TrafficToolbar, type TrafficPick } from "@/components/traffic-picker"
import { MATCH_WORDS, META_LINE, TrafficCalm, TrafficPendingRows, TrafficTable, type SortColumn, type SortDir, type SortState, type TrafficLayout } from "@/components/traffic-table"
import { Button } from "@/components/ui/button"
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
import { isSmartDns, ruleSummary, slotName } from "@/lib/slots"
import { useLocale } from "@/lib/use-locale"
import { useRecording, type Recorder } from "@/lib/use-recording"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>

/** The search param a picked connection is kept in. */
const CONNECTION = "slot"
/** A recording's longest run, the daemon's own. */
const MAX_MS = 10 * 60_000

const DEFAULT_SORT: SortState = { by: "lastSeen", dir: "desc" }
const DEFAULT_DIR: Record<SortColumn, SortDir> = { source: "asc", destination: "asc", hits: "desc", lastSeen: "desc", transferred: "desc" }

/** Widths of `@container/main` (`[data-slot=main]`), in rem, from which each column stands on its own, immune to scrollbar-width flips. */
const WIDE = { hits: 25, transferred: 34, exit: 48, source: 62 } as const
/** A row's usual height in rem: its two lines, and what a narrow page folds under them, each pair on one line. */
const rowHeight = ({ who, showSource, showExit }: TrafficLayout) =>
  3.75 + (showSource || who === null ? 0 : 1.25) + (showExit ? 0 : 1.5)
/** A pair folded under Destination: one line where both fit, else two. The gap clears the 6px each button reaches past its words. */
const FOLDED = "flex-wrap items-center gap-x-3 gap-y-0.5"
const PANE = "flex min-w-0 flex-col gap-1.5"

/** A Network relay reads the name before it picks an exit on ports 443 and 80 alone. */
const byAddress = (slot: SlotView, item: RecordingItem) =>
  isSmartDns(slot) && item.originalDestination !== "" && !/:(?:443|80)$/.test(item.originalDestination)
/** The LAN device a row came from as shown: the name UniFi lists, else its address, "" while unknown. */
const clientOf = (item: RecordingItem) => item.clientName || item.clientIP
/** All a row has carried, or null while neither counter is known. */
const carried = (item: RecordingItem): number | null => (item.up === null && item.down === null ? null : (item.up ?? 0) + (item.down ?? 0))

/** Compare two optional numbers, keeping missing values (`null`) last in either direction. */
function compareKnown(a: number | null, b: number | null, dir: SortDir): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  return dir === "asc" ? a - b : b - a
}

/** A row of a connection the page has, with what its order and its search read, worked out once. */
type Shown = { readonly item: RecordingItem; readonly slot: SlotView; readonly name: string; readonly client: string; readonly at: number }

function compare({ by, dir }: SortState, who: TrafficLayout["who"]): (a: Shown, b: Shown) => number {
  const sign = dir === "asc" ? 1 : -1
  /** By client as shown, an unknown one last in either direction. */
  const client = (a: Shown, b: Shown, toward: number) =>
    a.client === b.client ? 0 : a.client === "" ? 1 : b.client === "" ? -1 : toward * a.client.localeCompare(b.client)
  const place = (a: Shown, b: Shown) =>
    a.item.destination.localeCompare(b.item.destination) || a.name.localeCompare(b.name) || client(a, b, 1) || a.item.network.localeCompare(b.item.network) || a.item.clientIP.localeCompare(b.item.clientIP) || a.item.originalDestination.localeCompare(b.item.originalDestination)
  const recent = (a: Shown, b: Shown) => b.at - a.at || place(a, b)
  switch (by) {
    case "destination": return (a, b) => sign * a.item.destination.localeCompare(b.item.destination) || place(a, b)
    case "source": return who === "client" ? (a, b) => client(a, b, sign) || recent(a, b)
      : who === "slot" ? (a, b) => sign * a.name.localeCompare(b.name) || recent(a, b)
      : (a, b) => sign * (a.client || a.name).localeCompare(b.client || b.name) || sign * a.name.localeCompare(b.name) || recent(a, b)
    case "hits": return (a, b) => sign * (a.item.hits - b.item.hits) || recent(a, b)
    case "transferred": return (a, b) => compareKnown(carried(a.item), carried(b.item), dir) || recent(a, b)
    case "lastSeen": return (a, b) => sign * (a.at - b.at) || place(a, b)
  }
}

/** A server exit button opening Dashboard's `ServerFact` card right in place. */
function ExitServer({ server }: { server: ServerView }) {
  return (
    <ServerFact server={server} side="bottom" align="start">
      <button type="button" data-slot="exit-server" className={cn("-mx-1.5 inline-flex min-h-5 max-w-[calc(100%+0.75rem)] min-w-0 items-center gap-1.5 rounded-md px-1.5 text-left text-foreground", FACT_CELL)}>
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
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
      <Icon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
      <span className="truncate">{kind === "block" ? t("common.block") : t("common.direct")}</span>
    </span>
  )
}

/** The actual exit a row took: a server with its flag and `ServerFact` hovercard, Direct, or Block. */
function ExitValue({ item, servers }: { item: RecordingItem; servers: Servers }) {
  const exit = item.lastExit
  if (!exit) return <Quiet>—</Quiet>
  if (exit.kind === "direct" || exit.kind === "block") return <LeafBadge kind={exit.kind} />
  const server = servers.get(exit.server)
  return server ? <ExitServer server={server} /> : <Quiet className="max-w-full truncate">{t("traffic.unknownServer")}</Quiet>
}

/** The split-route rule that matched a row: opens Dashboard's `RouteRows` popover in place with the winning rule highlighted,
 * keeping any recording alive unless the user follows the route link inside it. */
function RouteMatch({ view, slot, route, item, servers }: { view: View; slot: SlotView; route: RouteView; item: RecordingItem; servers: Servers }) {
  const index = item.lastRule === null ? -1 : route.rules.findIndex((r) => r.id === item.lastRule)
  const rule = index >= 0 ? route.rules[index] : null
  const matched = rule ? rule.id : item.lastRule === null && item.lastExit !== null ? "default" : null
  const label = rule ? t("traffic.ruleMatch", { n: index + 1, summary: ruleSummary(rule, view.lists) })
    : matched === "default" ? t("delete.everythingElse")
    : route.name
  return (
    <RoutePopover slot={slot} name={route.name} view={view} servers={servers} matched={matched} testDestination={destinationHost(byAddress(slot, item) ? item.originalDestination : item.destination)}>
      <button
        type="button"
        data-slot="route-match"
        aria-label={t("traffic.rulePopover", { rule: label, route: route.name })}
        className={cn("-mx-1.5 inline-flex min-h-5 max-w-[calc(100%+0.75rem)] min-w-0 items-center gap-1 rounded-md px-1.5 text-left hover:text-foreground", MATCH_WORDS, FACT_CELL)}
      >
        <span className="truncate">{label}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0 opacity-70" />
      </button>
    </RoutePopover>
  )
}

/** The Exit cell: where the traffic went on line 1 (`ServerFact` / Direct / Block), and on a split route, the rule that sent it
 * there underneath, or beside it when `folded`, opening the route's breakdown popover in place. */
function ExitCell({ view, slot, item, servers, folded = false }: { view: View; slot: SlotView; item: RecordingItem; servers: Servers; folded?: boolean }) {
  const { exit } = slot
  const route = exit.kind === "route" && exit.route === item.lastRoute ? view.routes.find((r) => r.id === exit.route) : undefined
  const value = <ExitValue item={item} servers={servers} />
  if (!route) return value
  return (
    <div className={cn("flex max-w-full min-w-0", folded ? FOLDED : "flex-col items-start gap-0.5")}>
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
      heard={`${total}: ${t("traffic.received")} ${received}, ${t("traffic.sent")} ${sent}`}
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
    if (device) return <Lines first={named()} second={under} folded={folded} />
    return ip ? address : folded ? null : <Quiet>—</Quiet>
  }
  const connection = <ConnectionName slot={slot} servers={servers} />
  const quiet = <ConnectionName slot={slot} servers={servers} quiet />
  if (device && device.localeCompare(slotName(slot), undefined, { sensitivity: "accent" }) !== 0) return <Lines first={named(ip || undefined)} second={quiet} folded={folded} />
  if (device) return <Lines first={connection} second={under} folded={folded} />
  if (ip) return <Lines first={address} second={quiet} folded={folded} />
  return connection
}

/** A cell's two lines, one when `folded` and both fit, the second quiet, or the first alone. */
function Lines({ first, second, folded = false }: { first: ReactNode; second: ReactNode; folded?: boolean }) {
  if (!second) return <>{first}</>
  return <span className={cn("flex max-w-full min-w-0", folded ? FOLDED : "flex-col gap-0.5")}>{first}{second}</span>
}

/** One recorded row, which draws again when something it shows moves, and not when another row does. */
const Row = memo(function Row({ view, slot, item, servers, layout, ...place }: { view: View; slot: SlotView; item: RecordingItem; servers: Servers; layout: TrafficLayout } & RowPlace) {
  useLocale()
  const field = useRef<HTMLElement>(null)
  const { who, showSource, showExit, showHits, showTransferred } = layout
  /* A blocked name got no answer, so nothing connected: no port, no bytes and no flows. */
  const dns = item.network === "dns"
  const transport = dns ? t("traffic.blockedAtDns") : [item.network.toUpperCase(), item.protocol && item.protocol.toUpperCase()].filter(Boolean).join(" · ")
  const foldSource = !showSource && who !== null
  const foldExit = !showExit
  return (
    <TableRow {...placed(place)} data-slot="traffic-row" className="h-15">
      {showSource && who !== null && (
        <TableCell className="truncate align-middle">
          <Who who={who} slot={slot} item={item} servers={servers} folded={false} />
        </TableCell>
      )}
      <TableCell className="align-middle whitespace-normal">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1">
            <bdi ref={field} dir="ltr" title={item.destination} className="min-w-0 truncate font-medium">{item.destination}</bdi>
            <CopyIconButton text={item.destination} label={t("copy.label", { what: item.destination })} field={field} />
          </div>
          <Quiet className="wrap-anywhere">
            {transport}
            {item.originalDestination && <> · <bdi dir="ltr">{item.originalDestination}</bdi></>}
            {byAddress(slot, item) && (
              <span className="whitespace-nowrap"> · <Fact lines={[{ words: t("traffic.byAddressAbout") }]} className="inline-flex min-h-0 py-0 tap-none">{t("traffic.byAddress")}</Fact></span>
            )}
          </Quiet>
          {(foldSource || foldExit) && (
            <div className="flex min-w-0 flex-col items-start gap-1 pt-0.5">
              {foldSource && <Who who={who} slot={slot} item={item} servers={servers} folded />}
              {foldExit && <ExitCell view={view} slot={slot} item={item} servers={servers} folded />}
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
})

/** The rows in their order, those near the screen alone once there are many. */
function Rows({ rows, focus, view, servers, layout }: { rows: readonly Shown[]; focus: ReturnType<typeof useRowFocus>; view: View; servers: Servers; layout: TrafficLayout }) {
  const { body, style, drawn } = useRowWindow(useMemo(() => rows.map(({ item }) => item.id), [rows]), { height: rowHeight(layout), keep: [focus.key] })
  return (
    <TableBody ref={body} style={style} data-slot="traffic-rows" onFocus={focus.onFocus} onBlur={focus.onBlur}>
      {drawn.map(({ index, above, place }) => (
        <Fragment key={place.rowKey}>
          {above > 0 && <RowGap height={above} />}
          <Row {...place} view={view} slot={rows[index].slot} item={rows[index].item} servers={servers} layout={layout} />
        </Fragment>
      ))}
    </TableBody>
  )
}

/** The recording's running time, "02:14", which draws itself alone each second. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const s = Math.floor(Math.min(MAX_MS, Math.max(0, now - since)) / 1000)
  return <span aria-hidden className="tabular-nums">{String(Math.floor(s / 60)).padStart(2, "0")}:{String(s % 60).padStart(2, "0")}</span>
}

/** Record, at its own width, or Stop with the running time, which grows into the search's room so Clear beside it never moves; and
 * Clear, offered while the recording holds rows. */
function Controls({ recorder }: { recorder: Recorder }) {
  const { view, pressing, startedLocal, press } = recorder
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
        {recording ? <span>{t("traffic.stop")} {startedLocal !== null && <Elapsed since={startedLocal} />}</span> : t("traffic.record")}
      </BusyButton>
      <BusyButton ref={clear} variant="outline" busy={out} spinning={pressing === "clear"} disabled={nothing} data-control="recording"
        onClick={() => { cleared.current = true; press("clear") }} className="shrink-0">
        {t("traffic.clear")}
      </BusyButton>
    </>
  )
}

/** The columns `@container/main` has room for, measured outside `[data-scroller]` so scrollbars never flip columns. */
function usePaneLayout(who: TrafficLayout["who"]): TrafficLayout {
  const showHits = useMainWide(WIDE.hits)
  const showTransferred = useMainWide(WIDE.transferred)
  const showExit = useMainWide(WIDE.exit)
  const showSource = useMainWide(WIDE.source) && who !== null
  return useMemo(() => ({ who, showSource, showExit, showHits, showTransferred }), [who, showSource, showExit, showHits, showTransferred])
}

function Traffic({ view }: { view: View }) {
  const servers = useServerIndex()
  const opened = useOpenedWith()
  const [selection, setPick] = useState<TrafficPick>(() => ({ slot: opened(CONNECTION), client: null }))
  const [search, setSearch] = useState("")
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT)
  const searchField = useRef<HTMLInputElement>(null)
  const none = view.slots.length === 0
  const recorder = useRecording(!none)
  const { view: recording, failure, noAnswer } = recorder
  const state = recording?.state ?? null

  const slots: ReadonlyMap<string, SlotView> = useMemo(() => new Map(view.slots.map((s) => [s.id, s])), [view.slots])
  /* Every recording is of every connection: the pick and the search only narrow what it shows. */
  const recorded = useMemo(() => (recording?.items ?? []).flatMap((item): Shown[] => {
    const slot = slots.get(item.slot)
    return slot ? [{ item, slot, name: slotName(slot), client: clientOf(item), at: Date.parse(item.lastSeenAt) }] : []
  }), [recording?.items, slots])
  const census = useMemo(() => censusOf(recorded.map(({ item }) => item)), [recorded])
  // The recording can supply a display name. Only the selected address and connection scope a close.
  const client = selection.client
  const name = client && census.clients.find((c) => c.ip === client.ip)?.name
  const pick = client && name ? { ...selection, client: { ip: client.ip, name } } : selection
  const slot = pick.slot === null ? undefined : slots.get(pick.slot)
  if (!slot && pick.slot !== null) setPick({ ...pick, slot: null })
  useKeptInAddress({ [CONNECTION]: slot?.id ?? null })
  const slotId = selection.slot
  const clientIP = client?.ip
  const picked = useMemo(() => recorded.filter(({ item }) => (slotId === null || item.slot === slotId) && (clientIP === undefined || item.clientIP === clientIP)), [recorded, slotId, clientIP])

  /* Only show the part of the source that can still vary. */
  const who: TrafficLayout["who"] = slot
    ? pick.client || slot.ingress.kind === "gateway" ? null : "client"
    : pick.client ? "slot" : "source"
  const layout = usePaneLayout(who)
  const { showSource, showHits, showTransferred } = layout

  const sortVisible = (col: SortColumn) =>
    col === "destination" || col === "lastSeen" || (col === "hits" && showHits) || (col === "transferred" && showTransferred) || (col === "source" && showSource && who !== null)
  const { by, dir } = sortVisible(sort.by) ? sort : DEFAULT_SORT
  const toggleSort = (col: SortColumn) => setSort({ by: col, dir: col !== by ? DEFAULT_DIR[col] : dir === "asc" ? "desc" : "asc" })

  /* The field takes each letter at once, and the rows follow. */
  const q = useDeferredValue(search.trim().toLowerCase())
  const matching = useMemo(() => {
    const matches = searchMatcher(q)
    return matches ? picked.filter(({ item, name }) => matches(`${item.destination} ${item.originalDestination} ${name} ${item.clientName} ${item.clientIP} ${item.network} ${item.protocol}`)) : picked
  }, [picked, q])
  const sorted = useMemo(() => matching.toSorted(compare({ by, dir }, who)), [matching, by, dir, who])

  /* Rows keep their places while one of them has the keys, a new one waiting at the end. Asking for another order, pick, search or a
   * cleared recording ranks them again at once. */
  const focus = useRowFocus()
  const why = [by, dir, slotId, clientIP, q, recording?.generation].join("\n")
  const [held, setHeld] = useState<{ why: string; keys: readonly string[] } | null>(null)
  if (focus.key === null ? held !== null : held?.why !== why) setHeld(focus.key === null ? null : { why, keys: sorted.map(({ item }) => item.id) })
  const rows = useMemo(() => {
    if (held === null) return sorted
    const place = new Map(held.keys.map((key, i) => [key, i]))
    const at = ({ item }: Shown) => place.get(item.id) ?? held.keys.length
    return sorted.toSorted((a, b) => at(a) - at(b))
  }, [sorted, held])
  const shown = useMemo(() => new Set(matching.map(({ item }) => item.destination)).size, [matching])

  if (none) {
    return (
      <EmptyState icon={<ActivityIcon />} title={t("traffic.noneTitle")}>
        <Quiet>{t("traffic.noneDesc")}</Quiet>
        <Button asChild variant="outline"><Link to="/">{t("traffic.toDashboard")}</Link></Button>
      </EmptyState>
    )
  }

  const total = census.total
  const destinations = shown !== total && total > 0 ? tp("traffic.shownOfTotal", total, { shown }) : counted(shown, "destination")

  const meta = state === "busy" ? t("traffic.busy")
    : state === "stopped" && recording?.stoppedAt ? `${destinations} · ${t("traffic.stoppedAt", { time: timeSeconds(recording.stoppedAt) })}`
    : state === null ? null : destinations

  const tcpDestroy = recording?.tcpDestroyAvailable ?? true
  const target = closeTarget(pick, view.slots, tcpDestroy)
  const networkExit = slot && isSmartDns(slot) ? slot.exit : null
  const networkRoute = networkExit?.kind === "route" ? view.routes.find((r) => r.id === networkExit.route) : undefined
  const splitDirect = networkRoute !== undefined && (networkRoute.default.kind === "direct" || networkRoute.rules.some((r) => r.exit.kind === "direct" && r.ips > 0))

  let tableBody: ReactNode = null
  let tableLine: ReactNode
  if (recording === null) {
    if (failure) tableLine = <ReadFailed place="empty" {...failure} />
    else tableBody = <TrafficPendingRows layout={layout} />
  } else if (rows.length > 0) {
    tableBody = <Rows rows={rows} focus={focus} view={view} servers={servers} layout={layout} />
  } else if (q && picked.length > 0) {
    tableLine = <NoMatch label={t("traffic.clearSearch")} onClear={() => { setSearch(""); searchField.current?.focus() }} />
  } else if (networkExit?.kind === "direct") {
    tableLine = <TrafficCalm title={t("traffic.directOnly")} />
  } else if (pick.client && slot?.ingress.kind === "gateway") {
    tableLine = <TrafficCalm title={t("traffic.gatewayClient")} />
  } else if (state === "recording") {
    const waiting = !pick.client ? t("traffic.waiting")
      : "why" in target ? t("traffic.waitingClient")
      : t("traffic.waitingRetry")
    tableLine = <TrafficCalm title={waiting} />
  } else if (state === "stopped") {
    tableLine = total > 0
      ? <NoMatch label={t("traffic.clearFilters")} onClear={() => { setPick({ slot: null, client: null }); setSearch("") }} />
      : <TrafficCalm title={t("traffic.noneRecorded")} />
  } else {
    tableLine = <TrafficCalm title={t("traffic.ready")} />
  }

  const notes = recording && [
    state === "busy" && t("traffic.busyNote"),
    recording.capped && t("traffic.capped", { limit: count(recording.limit) }),
    recording.expired && t("traffic.expired"),
    recording.interrupted && t("traffic.interrupted"),
    recorder.lost && t("traffic.lost"),
    recording.dropped > 0 && t("traffic.dropped", { count: count(recording.dropped) }),
  ].filter((note): note is string => typeof note === "string")

  return (
    <div className={PANE}>
      <TrafficToolbar pick={pick} onPick={setPick} servers={servers} census={census} slots={view.slots} recording={state === "recording"} trouble={view.unifiTrouble}
        search={<SearchField ref={searchField} className="min-w-0 flex-[99_1_8rem] @min-[30rem]/main:max-w-56" placeholder={t("search.placeholder")} label={t("traffic.searchLabel")} value={search} onValueChange={setSearch} autoComplete="off" />}>
        {/* The recorder's controls take the line's spare room, so Close connections stands right after them, and drops alone, still
         * at the right, where they don't all fit. A phone gives the actions a line under Search and Filter. */}
        <div className="flex flex-auto flex-wrap items-center justify-end gap-x-2 gap-y-rows @min-[30rem]/main:contents">
          <div className="flex items-center justify-end gap-2 @min-[30rem]/main:flex-auto"><Controls recorder={recorder} /></div>
          <div className="flex shrink-0 items-center gap-2 @min-[30rem]/main:ml-auto">
            <Separator orientation="vertical" className="hidden h-4 data-vertical:self-center @dock/main:block" />
            <CloseConnections target={target} servers={servers} tcpDestroy={tcpDestroy} />
          </div>
        </div>
      </TrafficToolbar>
      {noAnswer && <NoAnswerRetry status={noAnswer.status} onRetry={() => recorder.press(noAnswer.press)} className="flex-wrap" />}
      <div data-slot="traffic-meta" className={META_LINE}>
        <span role="status" className="min-w-0 flex-1 tabular-nums">{meta}</span>
        <Fact label={t("traffic.coverage")} lines={[{ words: t("traffic.factNew") }, { words: t("traffic.factMemory") }]} cue="box"
          className="text-muted-foreground size-7 shrink-0 items-center justify-center">
          <InfoIcon aria-hidden className="size-3.5" />
        </Fact>
      </div>
      {splitDirect && <Quiet>{t("traffic.directSkipped")}</Quiet>}
      {notes?.map((note) => <ToneNote key={note} tone="warn">{note}</ToneNote>)}
      {recording !== null && failure && <ReadFailed place="row" {...failure} />}
      <TrafficTable layout={layout} sort={{ by, dir }} onSort={toggleSort} rows={rowCountOf(rows.length)} line={tableLine}>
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
