/* Connections are grouped by type. Creation always opens over the board so the tiles stay in place. */
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react"
import { Link, useLocation } from "react-router"
import { ChevronsUpDownIcon, FileQuestionIcon, PlusIcon } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { EmptyState, ReadFailed, firstControl, Toolbar, useRead, useRecovered } from "@/components/page"
import { showTile } from "@/components/nav"
import { LinkWords, TextLink } from "@/components/card"
import { EntityIcon } from "@/components/entity"
import { FaultIcon, Pending, RatingMark } from "@/components/status"
import { CONNECTION_BADGE } from "@/components/connection-form"
import { NewGatewayDialog } from "@/components/gateway"
import { ListenerDialog, type ListenerKind } from "@/components/listener-form"
import { ListenerTile } from "@/components/listener-tile"
import { AddConnection, AddConnectionLabel, NewClientDialog, type Adding } from "@/components/slot-add"
import { NewSmartDnsDialog, SmartDnsSettingsDialog } from "@/components/smartdns-form"
import { SmartDnsTile } from "@/components/smartdns-tile"
import { GatewayTile, OccupiedTile, SlotTile } from "@/components/slot-tiles"
import { BOARD_GRID, BOARD_ITEM, TILE_BODY, TILE_CARD, TileHeader } from "@/components/tile"
import { actions } from "@/lib/api"
import { isPending, useControl } from "@/lib/use-write"
import { focusLost } from "@/lib/focus"
import { counted } from "@/lib/format"
import { t } from "@/lib/i18n"
import { serversRead, useServerIndex } from "@/lib/queries"
import type { SlotView, View } from "@/lib/schema"
import { boardBoxes, boardOutages, boardRows, gatewayOf, listenerBoard, slotName, type Listener, type SmartDns } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** Above the board while any slot is offline or one the host can't run, only while the sidebar is folded into the Menu (`nav-beside:`, the shell's fact, not
 * the page's width), so it is seen before any tile there: how many, and each by its name, whose press shows its tile. While the
 * sidebar stands, its Dashboard entry says the same, so the fault is told once and the board never moves when a client goes down. The tiles keep their
 * order. Its red, the destructive token drawn a quarter of the way to the ink, reads 6:1 on its tint in both themes. */
function OfflineSummary({ offline, unsupported, onShow }: { offline: readonly SlotView[]; unsupported: readonly SlotView[]; onShow: (id: SlotView["id"]) => void }) {
  const named = (title: "slots.connectionsOffline" | "slots.connectionsUnsupported", slots: readonly SlotView[]) => slots.length > 0 && (
    <>
      <span className="font-medium">{t(title, { connections: counted(slots.length, "connection") })}</span>
      {slots.map((slot, i) => (
        <span key={slot.id} className="inline-flex min-w-0 items-center">
          <TextLink aria-label={t("slots.showConnection", { name: slotName(slot) })} className="text-current font-medium" onClick={() => onShow(slot.id)}>
            <LinkWords className="truncate">{slotName(slot)}</LinkWords>
          </TextLink>
          {i < slots.length - 1 && <span aria-hidden>,</span>}
        </span>
      ))}
    </>
  )
  return (
    <div data-slot="offline-summary" className="border-destructive/35 bg-destructive/[0.06] dark:bg-destructive/[0.12] text-destructive-strong flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg border px-3 py-1.5 text-xs/relaxed pointer-coarse:text-sm/relaxed nav-beside:hidden">
      <FaultIcon tone="bad" />
      {named("slots.connectionsOffline", offline)}
      {named("slots.connectionsUnsupported", unsupported)}
    </div>
  )
}

/** Add connection over the grid. */
function Actions({ children }: { children: ReactNode }) {
  return <Toolbar className="justify-end">{children}</Toolbar>
}

type Opening = { kind: Exclude<Adding, ListenerKind | "smartDns">; slot: null } | { kind: ListenerKind; slot: Listener | null } | { kind: "smartDns"; slot: SmartDns | null }

const headings = {
  gateway: "connections.gateway",
  smartDns: "connections.smartDnsMany",
  vpnClient: "connections.vpnClients",
  proxy: "connections.proxies",
  forward: "connections.forwards",
} as const

/** Tinted header bar, icon badge, and heading ink per connection category: color stays in the panel header so tile cards rest on neutral ground. */
const CATEGORY_STYLE = {
  gateway: { bar: "bg-kind-gateway/[0.08] border-b-kind-gateway/20 dark:bg-kind-gateway/10 dark:border-b-kind-gateway/20", badge: CONNECTION_BADGE.gateway, title: "text-kind-gateway-ink" },
  proxy: { bar: "bg-kind-proxy/[0.08] border-b-kind-proxy/20 dark:bg-kind-proxy/10 dark:border-b-kind-proxy/20", badge: CONNECTION_BADGE.proxy, title: "text-kind-proxy-ink" },
  forward: { bar: "bg-kind-forward/[0.08] border-b-kind-forward/20 dark:bg-kind-forward/10 dark:border-b-kind-forward/20", badge: CONNECTION_BADGE.forward, title: "text-kind-forward-ink" },
  vpnClient: { bar: "bg-kind-vpn/[0.08] border-b-kind-vpn/20 dark:bg-kind-vpn/10 dark:border-b-kind-vpn/20", badge: CONNECTION_BADGE.vpnClient, title: "text-kind-vpn-ink" },
  smartDns: { bar: "bg-kind-smartdns/[0.08] border-b-kind-smartdns/20 dark:bg-kind-smartdns/10 dark:border-b-kind-smartdns/20", badge: CONNECTION_BADGE.smartDns, title: "text-kind-smartdns-ink" },
} as const

/** Horizontal chrome per framed category panel (2px borders + 16px p-2) and inner gap (8px gap-2), used as flex-basis so tiles
 * inside a 1-column panel and a multi-column panel on the same row share the exact same width. */
const PANEL_CHROME_PX = 18
const TILE_GAP_PX = 8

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

export function Board({ data, onboarding: Onboarding }: {
  data: View; onboarding?: ComponentType<{ sourced: boolean; focusAdd: () => boolean; children: ReactNode }>
}) {
  const list = useRead(serversRead)
  const recovered = useRecovered(list.state, ({ parent }) => firstControl(parent?.querySelector("[data-slot='connections']")))
  const servers = useServerIndex()
  const board = boardBoxes(data.slots, data.vpnClients)
  const gateway = gatewayOf(data)
  const { listeners, smartDns } = listenerBoard(data.slots)
  const { offline, unsupported } = boardOutages(data.slots)
  const { key, state } = useLocation() as { key: string; state: { revealSlot?: SlotView["id"] } | null }
  const creates = [
    useControl(actions.newSlot.client), useControl(actions.newSlot.smartDns),
    useControl(actions.newSlot.proxy), useControl(actions.newSlot.forward),
  ]
  const [opening, setOpening] = useState<Opening | null>(null)
  if (opening?.kind === "gateway" && gateway !== null) setOpening(null)
  /* A stored slot's settings show it as it is now, and go with it. */
  const listener = opening?.slot ? listeners.find((l) => l.id === opening.slot?.id && l.ingress.kind === opening.kind) ?? null : null
  const dns = opening?.slot ? smartDns.find((s) => s.id === opening.slot?.id) ?? null : null
  if (opening?.slot && listener === null && dns === null) setOpening(null)
  const add = useRef<HTMLButtonElement>(null)
  const { grid, columns } = useBoardGrid(!Onboarding)
  const lan = {
    proxy: listeners.filter((slot) => slot.ingress.kind === "proxy"),
    forward: listeners.filter((slot) => slot.ingress.kind === "forward"),
  }
  const counts = { gateway: gateway ? 1 : 0, vpnClient: board.used, proxy: lan.proxy.length, forward: lan.forward.length, smartDns: smartDns.length }
  // The board restores focus for creation. A later dialog autofocus would pull it off a newly revealed tile.
  const wasOpen = useRef(false)
  useLayoutEffect(() => {
    if (wasOpen.current && !opening && focusLost()) add.current?.focus({ preventScroll: true })
    wasOpen.current = opening !== null
  }, [opening])
  /* The write can land before the board renders the new view. Wait for its tile, then reveal it only
   * if it falls below the fold. The first connection also moves Add from onboarding to the toolbar. */
  const seen = useRef(creates)
  const awaitingTile = useRef<string | null>(null)
  useEffect(() => {
    const landed = creates.find((create, i) => create.landings !== seen.current[i]?.landings)
    seen.current = creates
    if (landed) awaitingTile.current = landed.made
    if (!awaitingTile.current) return
    const created = data.slots.find((slot) => slot.id === awaitingTile.current)
    if (!created) return
    awaitingTile.current = null
    requestAnimationFrame(() => {
      if (!add.current || (document.activeElement !== add.current && !focusLost())) return
      const tile = grid.current?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(created.id)}"]`)
      const bounds = tile?.getBoundingClientRect()
      if (bounds && bounds.bottom > window.innerHeight) showTile(created.id)
      else if (focusLost()) add.current.focus({ preventScroll: true })
    })
  })
  const sourced = data.sources.length > 0
  const button = (
    <AddConnection ref={add} view={data} creating={creates.some((create) => isPending(create.phase))} onDialog={(kind) => setOpening({ kind, slot: null })}
      onboarding={!!Onboarding} variant={Onboarding && !sourced ? "outline" : "default"} />
  )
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
      {offline.length + unsupported.length > 0 && <OfflineSummary offline={offline} unsupported={unsupported} onShow={showTile} />}
      {list.state === "failed" && <div className="contents" {...recovered}><ReadFailed {...list} /></div>}
      <div className="flex flex-col gap-2">
        {Onboarding
          ? <Onboarding sourced={sourced} focusAdd={() => { if (!add.current?.isConnected) return false; add.current.focus(); return true }}>{button}</Onboarding>
          : <Actions>{button}</Actions>}
        {!Onboarding && (
          <section ref={grid} data-slot="connections" className={BOARD_GRID} aria-label={t("connections.title")}>
            <div className="col-span-full flex flex-col gap-3">
              {boardRows(columns, counts).map((row) => {
                const used = row.reduce((sum, kind) => sum + Math.min(columns, counts[kind]), 0)
                const missing = Math.max(0, columns - used)
                return (
                  <div key={row.join("-")} className="flex items-stretch gap-3">
                    {row.map((kind) => {
                      const title = `connections-${kind}`
                      const span = Math.min(columns, counts[kind])
                      const style = CATEGORY_STYLE[kind]
                      return (
                        <div
                          key={kind}
                          data-slot="category-panel"
                          data-kind={kind}
                          style={{ flex: `${span} 1 ${(span - 1) * TILE_GAP_PX + PANEL_CHROME_PX}px` }}
                          className="bg-muted/20 dark:bg-card/35 flex min-w-0 flex-col overflow-hidden rounded-xl border"
                        >
                          <div className={cn("flex items-center gap-2 border-b px-3 py-2", style.bar)}>
                            <span className={cn("inline-flex size-5.5 shrink-0 items-center justify-center rounded-md", style.badge)}>
                              <EntityIcon kind={kind} className="size-3.5" />
                            </span>
                            <h3 id={title} className={cn("truncate text-xs font-semibold", style.title)}>{t(headings[kind])}</h3>
                          </div>
                          <ul
                            aria-labelledby={title}
                            style={{ gridTemplateColumns: `repeat(${span}, minmax(0, 1fr))` }}
                            className="grid flex-1 items-stretch gap-2 p-2"
                          >
                            {kind === "gateway" && gateway && <li className={BOARD_ITEM}><GatewayTile gateway={gateway} view={data} servers={servers} list={list} /></li>}
                            {kind === "vpnClient" && board.boxes.map((box) => box.kind === "slot"
                              ? <li key={box.slot.id} className={BOARD_ITEM}><SlotTile slot={box.slot} view={data} servers={servers} list={list} /></li>
                              : box.kind === "foreign" ? <li key={box.id} className={BOARD_ITEM}><OccupiedTile name={box.name} trouble={box.trouble} /></li> : null)}
                            {kind === "smartDns" && smartDns.map((slot) => (
                              <li key={slot.id} className={BOARD_ITEM}>
                                <SmartDnsTile slot={slot} view={data} servers={servers} list={list} onSettings={() => setOpening({ kind, slot })} />
                              </li>
                            ))}
                            {(kind === "proxy" || kind === "forward") && lan[kind].map((slot) => (
                              <li key={slot.id} className={BOARD_ITEM}>
                                <ListenerTile slot={slot} view={data} servers={servers} list={list} onSettings={() => setOpening({ kind, slot })} />
                              </li>
                            ))}
                          </ul>
                        </div>
                      )
                    })}
                    {Array.from({ length: missing }, (_, i) => (
                      <div key={`pad-${i}`} aria-hidden style={{ flex: `1 1 ${PANEL_CHROME_PX}px` }} />
                    ))}
                  </div>
                )
              })}
            </div>
          </section>
        )}
      </div>
      {opening?.kind === "client" && <NewClientDialog {...dialog} />}
      {opening?.kind === "gateway" && gateway === null && <NewGatewayDialog {...dialog} />}
      {opening && (opening.kind === "proxy" || opening.kind === "forward") && (opening.slot === null || listener !== null) && (
        <ListenerDialog kind={opening.kind} slot={listener} {...dialog} />
      )}
      {opening?.kind === "smartDns" && opening.slot === null && <NewSmartDnsDialog {...dialog} />}
      {dns !== null && <SmartDnsSettingsDialog slot={dns} {...dialog} />}
    </>
  )
}

/** The board while the daemon's view is on its way: boxes in the board's own grid, each with a faint dot, its name's place, the Exit
 * select's frame and chevron with its value's place, and the server line Pending. */
export function BoardWaiting() {
  return (
    <div className="flex flex-col gap-2">
      <Actions>
        <Button disabled><PlusIcon /><AddConnectionLabel /></Button>
      </Actions>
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
              <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5"><Pending words={t("slots.loadingConnections")} /></div>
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
