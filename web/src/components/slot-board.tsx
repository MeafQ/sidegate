/* Connections follow the order of the Add menu. Creation always opens over the board so the tiles stay in place. */
import { useCallback, useContext, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react"
import { Link, useLocation } from "react-router"
import { ChevronsUpDownIcon, FileQuestionIcon, PlusIcon } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { EmptyState, ReadFailed, firstControl, Toolbar, useRead, useRecovered } from "@/components/page"
import { showTile } from "@/components/nav"
import { LinkWords, TextLink } from "@/components/card"
import { DialogDrafts } from "@/components/form-dialog"
import { FaultIcon, Pending, RatingMark } from "@/components/status"
import { NewGatewayDialog } from "@/components/gateway"
import { ListenerDialog, type ListenerKind } from "@/components/listener-form"
import { ListenerTile } from "@/components/listener-tile"
import { AddConnection, AddConnectionLabel, NewClientDialog, type Adding } from "@/components/slot-add"
import { NewSmartDnsDialog, SmartDnsSettingsDialog } from "@/components/smartdns-form"
import { SmartDnsTile } from "@/components/smartdns-tile"
import { GatewayTile, OccupiedTile, SlotTile } from "@/components/slot-tiles"
import { BOARD_GRID, BOARD_ITEM, DotPlace, TILE_BODY, TILE_CARD, TILE_EXIT, TILE_SCOPE, TileHeader } from "@/components/tile"
import { actions } from "@/lib/api"
import { isPending, useControl } from "@/lib/use-write"
import { focusLost } from "@/lib/focus"
import { counted } from "@/lib/format"
import { t } from "@/lib/i18n"
import { serversRead, useServerIndex } from "@/lib/queries"
import type { SlotView, View } from "@/lib/schema"
import { boardBoxes, boardOutages, gatewayOf, listenerBoard, slotName, type ConnectionKind, type Listener, type SmartDns } from "@/lib/slots"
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
    <div data-slot="offline-summary" className="border-destructive/35 bg-destructive/[0.06] dark:bg-destructive/[0.12] text-destructive-strong flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg border px-3 py-1.5 nav-beside:hidden">
      <FaultIcon tone="bad" />
      {named("slots.connectionsOffline", offline)}
      {named("slots.connectionsUnsupported", unsupported)}
    </div>
  )
}

type Opening = { kind: Exclude<Adding, ListenerKind | "smartDns">; slot: null } | { kind: ListenerKind; slot: Listener | null } | { kind: "smartDns"; slot: SmartDns | null }

const kinds = [
  { kind: "smartDns", heading: "connections.smartDnsMany", dot: "bg-kind-smartdns" },
  { kind: "vpnClient", heading: "connections.vpnClients", dot: "bg-kind-vpn" },
  { kind: "proxy", heading: "connections.proxies", dot: "bg-kind-proxy" },
  { kind: "forward", heading: "connections.forwards", dot: "bg-kind-forward" },
  { kind: "gateway", heading: "gateway.title", dot: "bg-kind-gateway" },
] as const

type Filter = "all" | ConnectionKind

function KindFilters({ counts, filter, onChange }: {
  counts: Record<ConnectionKind, number>; filter: Filter; onChange: (kind: Filter) => void
}) {
  const present = kinds.filter(({ kind }) => counts[kind] > 0)
  if (present.length < 2) return null
  const total = present.reduce((sum, { kind }) => sum + counts[kind], 0)
  const chip = (kind: Filter, label: string, count: number, dot?: string) => (
    <Button key={kind} type="button" size="sm" data-slot="kind-filter" variant={filter === kind ? "secondary" : "outline"} aria-pressed={filter === kind}
      className={cn("rounded-full", filter === kind ? "border-foreground/20" : "text-muted-foreground")} onClick={() => onChange(kind)}>
      {dot && <span aria-hidden className={cn("size-1.5 rounded-full", dot)} />}
      {label}
      {kind !== "gateway" && <span className="text-muted-foreground tabular-nums">{count}</span>}
    </Button>
  )
  return (
    <div role="group" data-slot="kind-filters" aria-label={t("connections.title")} className="contents">
      {chip("all", t("connections.allKinds"), total)}
      {present.map(({ kind, heading, dot }) => chip(kind, t(heading), counts[kind], dot))}
    </div>
  )
}

/** Keeps a tile with an unsaved inline rename visible while filtering, while still reporting its draft to the page's leave blocker. */
function TileDrafts({ id, onDraft, children }: { id: string; onDraft: (id: string, key: string, dirty: boolean) => void; children: ReactNode }) {
  const parent = useContext(DialogDrafts)
  const report = useCallback((key: string, dirty: boolean) => {
    onDraft(id, key, dirty)
    parent?.(key, dirty)
  }, [id, onDraft, parent])
  return <DialogDrafts value={report}>{children}</DialogDrafts>
}

export function Board({ data, onboarding: Onboarding }: {
  data: View; onboarding?: ComponentType<{ sourced: boolean; focusAdd: () => boolean; children: ReactNode }>
}) {
  const list = useRead(serversRead)
  const grid = useRef<HTMLUListElement>(null)
  const recovered = useRecovered(list.state, () => firstControl(grid.current?.querySelector("li:not([hidden])")))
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
  const [filter, setFilter] = useState<Filter>("all")
  const [drafting, setDrafting] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map())
  const reportDraft = useCallback((id: string, draftKey: string, dirty: boolean) => {
    setDrafting((was) => {
      const held = was.get(id)
      if ((held?.has(draftKey) ?? false) === dirty) return was
      const next = new Map(was)
      const keys = new Set(held)
      if (dirty) keys.add(draftKey)
      else keys.delete(draftKey)
      if (keys.size > 0) next.set(id, keys)
      else next.delete(id)
      return next
    })
  }, [])
  const lan = {
    proxy: listeners.filter((slot) => slot.ingress.kind === "proxy"),
    forward: listeners.filter((slot) => slot.ingress.kind === "forward"),
  }
  const counts = { gateway: gateway ? 1 : 0, vpnClient: board.used, proxy: lan.proxy.length, forward: lan.forward.length, smartDns: smartDns.length }
  if (filter !== "all" && counts[filter] === 0) setFilter("all")

  // Keep inline drafts mounted when filtering. Reveal a hidden tile before measuring or focusing it.
  const expose = useCallback((id: string) => {
    const tile = grid.current?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(id)}"]`)
    if (tile?.closest("[hidden]")) setFilter("all")
    return tile
  }, [])
  const reveal = useCallback((id: SlotView["id"]) => {
    expose(id)
    return requestAnimationFrame(() => showTile(id))
  }, [expose])
  const target = state?.revealSlot
  useLayoutEffect(() => {
    if (!target) return
    const frame = reveal(target)
    return () => cancelAnimationFrame(frame)
  }, [key, target, reveal])

  /* The write can land before the board renders the new view. Wait for its tile, then reveal it only
   * if it falls below the fold. The first connection also moves Add from onboarding to the toolbar. */
  const wasOpen = useRef<Adding | null>(null)
  const seen = useRef(creates)
  const awaitingTile = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (wasOpen.current && !opening && focusLost()) add.current?.focus({ preventScroll: true })
    // UniFi OS has a reserved id, so its create dialog closes when that slot appears.
    if (wasOpen.current === "gateway" && gateway) awaitingTile.current = gateway.id
    wasOpen.current = opening?.kind ?? null
    const landed = creates.find((create, i) => create.landings !== seen.current[i]?.landings)
    seen.current = creates
    if (landed) awaitingTile.current = landed.made
    if (!awaitingTile.current) return
    const created = data.slots.find((slot) => slot.id === awaitingTile.current)
    if (!created) return
    awaitingTile.current = null
    const tile = expose(created.id)
    requestAnimationFrame(() => {
      if (!add.current || (document.activeElement !== add.current && !focusLost())) return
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
  const tile = { view: data, servers, list }
  const dialog = { ...tile, onClose: () => setOpening(null) }
  const item = (kind: ConnectionKind, id: string, card: ReactNode) => (
    <li key={id} className={BOARD_ITEM} hidden={filter !== "all" && filter !== kind && !drafting.has(id)}>
      <TileDrafts id={id} onDraft={reportDraft}>{card}</TileDrafts>
    </li>
  )
  return (
    <>
      {offline.length + unsupported.length > 0 && <OfflineSummary offline={offline} unsupported={unsupported} onShow={reveal} />}
      {list.state === "failed" && <div className="contents" {...recovered}><ReadFailed {...list} /></div>}
      <div className="flex flex-col gap-2">
        {Onboarding
          ? <Onboarding sourced={sourced} focusAdd={() => { if (!add.current?.isConnected) return false; add.current.focus(); return true }}>{button}</Onboarding>
          : <Toolbar className="gap-x-1.5 gap-y-4">
              <KindFilters counts={counts} filter={filter} onChange={setFilter} />
              <span className="ml-auto flex">{button}</span>
            </Toolbar>}
        {!Onboarding && (
          <ul ref={grid} data-slot="connections" className={BOARD_GRID} aria-label={t("connections.title")}>
            {smartDns.map((slot) => item("smartDns", slot.id,
              <SmartDnsTile {...tile} slot={slot} onSettings={() => setOpening({ kind: "smartDns", slot })} />
            ))}
            {board.boxes.map((box) => box.kind === "slot"
              ? item("vpnClient", box.slot.id, <SlotTile {...tile} slot={box.slot} />)
              : box.kind === "foreign" ? item("vpnClient", `foreign:${box.id}`, <OccupiedTile name={box.name} trouble={box.trouble} />) : null)}
            {(["proxy", "forward"] as const).map((kind) => lan[kind].map((slot) => item(kind, slot.id,
              <ListenerTile {...tile} slot={slot} onSettings={() => setOpening({ kind, slot })} />
            )))}
            {gateway && item("gateway", gateway.id, <GatewayTile {...tile} gateway={gateway} />)}
          </ul>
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
      <Toolbar className="justify-end">
        <Button disabled><PlusIcon /><AddConnectionLabel /></Button>
      </Toolbar>
      <div data-slot="connections" className={BOARD_GRID} aria-label={t("connections.title")}>
        {["w-20", "w-14"].map((width) => (
          <Card key={width} size="sm" className={cn("min-w-0", TILE_CARD)}>
            <TileHeader band="plain">
              <DotPlace><RatingMark rating="none" /></DotPlace>
              <Skeleton className={cn("h-2 rounded-full", width)} />
            </TileHeader>
            <div className={TILE_BODY}>
              <div className={TILE_SCOPE}><Skeleton className="h-2 w-1/3 rounded-full" /></div>
              <div className={TILE_EXIT}>
                <span aria-hidden className={cn(buttonVariants({ variant: "outline" }), "w-full min-w-0 justify-between font-normal")}>
                  <Skeleton className="h-2 w-1/3 rounded-full" />
                  <ChevronsUpDownIcon className="text-muted-foreground" />
                </span>
                <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5"><Pending words={t("slots.loadingConnections")} /></div>
              </div>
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
