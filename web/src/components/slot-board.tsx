/* Connections are grouped by type. Creation always opens over the board so the tiles stay in place. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, useLocation } from "react-router"
import { ChevronsUpDownIcon, FileQuestionIcon, PlusIcon } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { EmptyState, ReadFailed, firstControl, Toolbar, useRead, useRecovered } from "@/components/page"
import { showTile } from "@/components/nav"
import { LinkWords, TextLink } from "@/components/card"
import { FaultIcon, Pending, RatingMark } from "@/components/status"
import { NewGatewayDialog } from "@/components/gateway"
import { ListenerDialog, type ListenerKind } from "@/components/listener-form"
import { LiveTraffic } from "@/components/live-traffic"
import { ListenerTile } from "@/components/listener-tile"
import { AddConnection, AddConnectionLabel, NewClientDialog, type Adding } from "@/components/slot-add"
import { GatewayTile, OccupiedTile, SlotTile } from "@/components/slot-tiles"
import { BOARD_GRID, BOARD_ITEM, TILE_BODY, TILE_CARD, TileHeader } from "@/components/tile"
import { actions } from "@/lib/api"
import { useControl } from "@/lib/use-write"
import { focusLost } from "@/lib/focus"
import { counted } from "@/lib/format"
import { t } from "@/lib/i18n"
import { serversRead, useServerIndex } from "@/lib/queries"
import type { SlotView, View } from "@/lib/schema"
import { boardBoxes, boardOutages, boardRows, gatewayOf, listenerBoard, type Listener } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** Above the board while any slot is offline, only while the sidebar is folded into the Menu (`nav-beside:`, the shell's fact, not
 * the page's width), so it is seen before any tile there: how many, and each by its name, whose press shows its tile. While the
 * sidebar stands, its Dashboard entry says the same, so the fault is told once and the board never moves when a client goes down. The tiles keep their
 * order. Its red, the destructive token drawn a quarter of the way to the ink, reads 6:1 on its tint in both themes. */
function OfflineSummary({ failed, onShow }: { failed: readonly SlotView[]; onShow: (id: SlotView["id"]) => void }) {
  return (
    <div data-slot="offline-summary" className="border-destructive/35 bg-destructive/[0.06] dark:bg-destructive/[0.12] text-destructive-strong flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg border px-3 py-1.5 text-xs/relaxed pointer-coarse:text-sm/relaxed nav-beside:hidden">
      <FaultIcon tone="bad" />
      <span className="font-medium">{t("slots.connectionsOffline", { connections: counted(failed.length, "connection") })}</span>
      {failed.map((slot, i) => (
        <span key={slot.id} className="inline-flex min-w-0 items-center">
          <TextLink aria-label={t("slots.showConnection", { name: slot.name })} className="text-current font-medium" onClick={() => onShow(slot.id)}>
            <LinkWords className="truncate">{slot.name}</LinkWords>
          </TextLink>
          {i < failed.length - 1 && <span aria-hidden>,</span>}
        </span>
      ))}
    </div>
  )
}

/** The board's heading and Add connection, on one line over the grid. */
function Heading({ children }: { children: ReactNode }) {
  return (
    <Toolbar className="justify-between">
      <h2 className="min-w-0 font-medium">{t("connections.title")}</h2>
      {children}
    </Toolbar>
  )
}

type Opening = { kind: Exclude<Adding, ListenerKind>; slot: null } | { kind: ListenerKind; slot: Listener | null }

const headings = {
  gateway: "connections.gateway",
  vpnClient: "connections.vpnClients",
  proxy: "connections.proxies",
  forward: "connections.forwards",
} as const

/** Read the grid's actual tracks so the tab order follows the layout, including at larger text sizes.
 * The spanning blocks live in a subgrid so they can't add implicit tracks when the board narrows. */
function useBoardGrid(visible: boolean) {
  const grid = useRef<HTMLElement>(null)
  const [columns, setColumns] = useState(1)
  useLayoutEffect(() => {
    const el = grid.current
    if (!el || !visible) return
    const measure = () => setColumns(getComputedStyle(el).gridTemplateColumns.split(" ").length)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible])
  return { grid, columns }
}

export function Board({ data, children }: { data: View; children: ReactNode }) {
  const list = useRead(serversRead)
  const recovered = useRecovered(list.state, ({ parent }) => firstControl(parent?.querySelector("[data-slot='connections']")))
  const servers = useServerIndex()
  const board = boardBoxes(data.slots, data.vpnClients)
  const gateway = gatewayOf(data)
  const { listeners } = listenerBoard(data.slots)
  const { offline } = boardOutages(data.slots)
  const { key, state } = useLocation() as { key: string; state: { revealSlot?: SlotView["id"] } | null }
  const { landings, made } = useControl(actions.newSlot)
  const [opening, setOpening] = useState<Opening | null>(null)
  if (opening?.kind === "gateway" && gateway !== null) setOpening(null)
  const stored = opening?.slot ? listeners.find((l) => l.id === opening.slot?.id && l.ingress.kind === opening.kind) ?? null : null
  if (opening?.slot && stored === null) setOpening(null)
  const add = useRef<HTMLButtonElement>(null)
  const { grid, columns } = useBoardGrid(!children)
  const lan = {
    proxy: listeners.filter((slot) => slot.ingress.kind === "proxy"),
    forward: listeners.filter((slot) => slot.ingress.kind === "forward"),
  }
  const counts = { gateway: gateway ? 1 : 0, vpnClient: board.used, proxy: lan.proxy.length, forward: lan.forward.length }
  // The board restores focus for creation. A later dialog autofocus would pull it off a newly revealed tile.
  const wasOpen = useRef(false)
  useLayoutEffect(() => {
    if (wasOpen.current && !opening && focusLost()) add.current?.focus({ preventScroll: true })
    wasOpen.current = opening !== null
  }, [opening])
  /* A phone may have a long list between the form and the new tile. Reveal it once the form has given back focus.
   * Leave the keys on Add when the tile already fits, and never interrupt another edit. */
  const seen = useRef(landings)
  useEffect(() => {
    if (seen.current === landings) return
    seen.current = landings
    const created = data.slots.find((slot) => slot.id === made)
    if (!created) return
    requestAnimationFrame(() => {
      if (!add.current || (document.activeElement !== add.current && !focusLost())) return
      const tile = grid.current?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(created.id)}"]`)
      const bounds = tile?.getBoundingClientRect()
      if (bounds && bounds.bottom > window.innerHeight) showTile(created.id)
    })
  }, [data.slots, grid, landings, made])
  const dialog = { view: data, servers, list, onClose: () => setOpening(null) }
  /* A link that names a client, as a pool's Used by does, brings its tile into view once the page has opened at its top. */
  const reveal = state?.revealSlot
  useEffect(() => {
    if (!reveal) return
    const frame = requestAnimationFrame(() => showTile(reveal))
    return () => cancelAnimationFrame(frame)
  }, [key, reveal])
  return (
    <>
      {offline.length > 0 && <OfflineSummary failed={offline} onShow={showTile} />}
      {list.state === "failed" && <div className="contents" {...recovered}><ReadFailed {...list} /></div>}
      <div className="flex flex-col gap-2">
        <Heading>
          <div className="flex items-center gap-2">
            {data.slots.length > 0 && <LiveTraffic view={data} />}
            <AddConnection ref={add} view={data} onDialog={(kind) => setOpening({ kind, slot: null })} />
          </div>
        </Heading>
        {children || (
          <section ref={grid} data-slot="connections" className={BOARD_GRID} aria-label={t("connections.title")}>
            <div className="col-span-full grid grid-cols-subgrid items-start gap-y-4">
              {boardRows(columns, counts).flatMap((row) => row.map((kind, index) => {
                const title = `connections-${kind}`
                const span = `span ${Math.min(columns, counts[kind])}`
                return (
                  <div key={kind} className="grid min-w-0 grid-cols-subgrid gap-y-2" style={{ gridColumn: index === 0 ? `1 / ${span}` : span }}>
                    <div className="col-span-full flex items-center gap-3">
                      <h3 id={title} className="font-medium">{t(headings[kind])}</h3>
                      <Separator className="min-w-0 flex-1" />
                    </div>
                    <ul aria-labelledby={title} className="col-span-full grid grid-cols-subgrid items-start gap-y-2">
                      {kind === "gateway" && gateway && <li className={BOARD_ITEM}><GatewayTile gateway={gateway} view={data} servers={servers} list={list} /></li>}
                      {kind === "vpnClient" && board.boxes.map((box) => box.kind === "slot"
                        ? <li key={box.slot.id} className={BOARD_ITEM}><SlotTile slot={box.slot} view={data} servers={servers} list={list} /></li>
                        : box.kind === "foreign" ? <li key={box.id} className={BOARD_ITEM}><OccupiedTile name={box.name} trouble={box.trouble} /></li> : null)}
                      {(kind === "proxy" || kind === "forward") && lan[kind].map((slot) => (
                        <li key={slot.id} className={BOARD_ITEM}>
                          <ListenerTile slot={slot} view={data} servers={servers} list={list} onSettings={() => setOpening({ kind, slot })} />
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              }))}
            </div>
          </section>
        )}
      </div>
      {opening?.kind === "client" && <NewClientDialog {...dialog} />}
      {opening?.kind === "gateway" && gateway === null && <NewGatewayDialog {...dialog} />}
      {opening && (opening.kind === "proxy" || opening.kind === "forward") && (opening.slot === null || stored !== null) && (
        <ListenerDialog kind={opening.kind} slot={stored} {...dialog} />
      )}
    </>
  )
}

/** The board while the daemon's view is on its way: boxes in the board's own grid, each with a faint dot, its name's place, the Exit
 * select's frame and chevron with its value's place, and the server line Pending. */
export function BoardWaiting() {
  return (
    <div className="flex flex-col gap-2">
      <Heading>
        <Button disabled><PlusIcon /><AddConnectionLabel /></Button>
      </Heading>
      <div data-slot="connections" className={BOARD_GRID} aria-label={t("connections.title")}>
        {["w-20", "w-14"].map((width) => (
          <Card key={width} size="sm" className={cn("min-w-0", TILE_CARD)}>
            <TileHeader band="plain">
              <span className="flex h-6 shrink-0 items-center"><RatingMark rating="none" /></span>
              <Skeleton className={cn("h-2 rounded-full", width)} />
            </TileHeader>
            <div className={TILE_BODY}>
              <span aria-hidden className={cn(buttonVariants({ variant: "outline" }), "w-full min-w-0 justify-between font-normal")}>
                <Skeleton className="h-2 w-1/3 rounded-full" />
                <ChevronsUpDownIcon className="text-muted-foreground" />
              </span>
              <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5"><Pending words={t("slots.loadingClients")} /></div>
            </div>
          </Card>
        ))}
      </div>
    </div>
  )
}

/** An address the page doesn't have. The top bar names it, so the block holds the mark and the way out. */
export function NotFound() {
  return (
    <EmptyState icon={<FileQuestionIcon aria-label={t("shell.title.notFound")} />} title={t("slots.notFoundTitle")}>
      <Button asChild variant="outline"><Link to="/">{t("slots.backToDashboard")}</Link></Button>
    </EmptyState>
  )
}
