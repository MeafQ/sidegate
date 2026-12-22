/* A stored slot's lines on its tile: its Exit with a timed switch's end, and its last line, what its default route or its VPN
 * Client says now, or a routed slot's summary that opens its routes. Every kind of slot draws them alike: a VPN Client, the Gateway
 * services exit, a LAN listener and Network routing.
 *
 * Slots: `SlotExit` [ExitMenu · timer][status]; `SlotState` [state words · fix]; `RoutedState` [rules · else Exit][state] ▾ → [route ›][rule rows].
 * Variant predicate: a slot the host can't run says so, its Exit held; a VPN Client's trouble takes the last line before its route; a routed slot's line opens its routes.
 * Worst-case fit: the routes' popover is 34rem wide at most and scrolls past 24rem tall; under 30rem a rule takes two lines. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react"
import { Link } from "react-router"
import { ArrowRightIcon, BanIcon, ChevronDownIcon, ChevronRightIcon, CornerDownRightIcon, GlobeIcon, TimerIcon, Undo2Icon } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ExitMenu } from "@/components/exit-menu"
import type { Read } from "@/components/page"
import { ActionButton, ACTIVE_ROW, RouteState, useRouteFacts } from "@/components/route-line"
import { PoolFact, ServerFact, ServerName } from "@/components/server"
import { Flag } from "@/components/flag"
import { ActionCard, Dotted, ExternalLink, Fact, HOVER_GROUND, type Line } from "@/components/card"
import { EntityMark, UseLink } from "@/components/entity"
import { Pending, Quiet, ToneNote, Toned } from "@/components/status"
import { OfflineBadge, TILE_EXIT } from "@/components/tile"
import type { useSlotWrite, SlotOut } from "@/components/slot-write"
import { actions, UNIFI_SETTINGS } from "@/lib/api"
import { counted, ms, time, timeLeft } from "@/lib/format"
import { t } from "@/lib/i18n"
import { useDaemonNow } from "@/lib/clock"
import type { Exit, ServerView, SlotRevert, SlotView, View } from "@/lib/schema"
import { isPending, useControls } from "@/lib/use-write"
import { CLIENT_TROUBLES } from "@/lib/troubles"
import { applyingIngress, clientLine, drawnServer, exitWords, failedReason, isUnrun, lastKnown, ownerOf, planFaultWords, poolOnline, poolUse, routesOf, slotDefaultExit, slotLine, slotUnsupported, routeAt, routeNote, routeNoteWords, routeTone, ruleItems, ruleSummary, unestablished, unsupportedWords, type LineFacts, type Route } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** The tile's last line, in the state `slotLine` names. What UniFi couldn't do stands in Trouble words, with its fix where the page
 * has one, and anything else is the default route's line. */
export function SlotState({ slot, view, servers, list, out, connecting, rename, shownExit = slot.exit }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; out: SlotOut; connecting: boolean; rename: () => void; shownExit?: Exit }) {
  /* Enable and Recreate are one control, the VPN Client's, bodiless, so whether its write is out is `pending`. Remove is the
   * slot's own, as its Exit and name are, so it waits on `out` with them. */
  const controls = useControls()
  const client = controls.shown(actions.enableClient(slot.id))
  const press = (action: typeof actions.enableClient) => controls.press(action(slot.id), undefined, { what: slot.name })
  const facts: LineFacts = { ...useRouteFacts(view, servers, list)(slot, out === "exit"), unifiTrouble: view.unifiTrouble, connecting }
  const state = slotLine(slot, facts)
  /* A failed route says its reason in the badge and opens `ServerFact` or `PoolFact` on hover/tap/focus, mirroring active tiles. */
  if (state.kind === "ownerOffline") {
    const owner = ownerOf(state.exit, view)
    const pool = owner && poolOnline(owner.view, servers)
    return (
      <PoolFact exit={state.exit} view={view} servers={servers}>
        <button type="button" data-slot="active-server" className={ACTIVE_ROW}>
          <span className="flex min-w-0 flex-1"><OfflineBadge words={t("rating.bad")} /></span>
          {pool && <>{" "}<Quiet className="shrink-0 whitespace-nowrap tabular-nums">{t("server.onlineRatioText", { online: pool.online, total: pool.of })}</Quiet></>}
        </button>
      </PoolFact>
    )
  }
  if (state.kind === "failed") {
    const server = slot.exit.kind === "server" ? servers.get(slot.exit.server) : undefined
    if (server) {
      return (
        <ServerFact server={server} offline={state.reason}>
          <button type="button" data-slot="active-server" className={ACTIVE_ROW}>
            <span className="flex min-w-0 flex-1"><OfflineBadge words={state.reason} /></span>
          </button>
        </ServerFact>
      )
    }
    return <span className="flex min-w-0 flex-1"><OfflineBadge words={state.reason} /></span>
  }
  switch (state.kind) {
    case "unsupported": return <IngressFault words={unsupportedWords(slot, view.host.capabilities)} />
    case "planFault": return <IngressFault words={planFaultWords(state.fault)} />
    case "clientDisabled":
      return <><Toned tone="warn" className="min-w-0 flex-1 truncate">{t("slot.noClient.disabled")}</Toned><ActionButton pending={isPending(client.phase)} onClick={() => press(actions.enableClient)}>{t("slots.enable")}</ActionButton></>
    case "clientDeleted": {
      /* Remove asks nothing: The daemon checks for routes even when the client changed owners. */
      const busy = isPending(client.phase) || out !== null
      return (
        <>
          <Fact lines={[{ words: t("slots.deletedInUnifi") }]} className="text-warning min-w-0 flex-1 flex-row items-center gap-1.5"><span className="truncate">{t("slots.deleted")}</span></Fact>
          <ActionButton pending={isPending(client.phase)} disabled={busy} onClick={() => press(actions.recreateClient)}>{t("slots.recreate")}</ActionButton>
          <ActionButton pending={out === "remove"} disabled={busy} onClick={() => controls.press(actions.deleteSlot(slot.id), undefined, { what: slot.name, way: "delete", precondition: { kind: "replace", revision: slot.version } })}>{t("commit.remove")}</ActionButton>
        </>
      )
    }
    case "clientTrouble": {
      const { tone, words, about } = CLIENT_TROUBLES[state.trouble]
      if (about) {
        return (
          <ActionCard lines={about(view.vpnClients.limit).map((said) => ({ words: said }))} label={words} className={cn(HOVER_GROUND, "-mx-1.5 min-w-0 items-center px-1.5 transition-colors")}
            action={<Button asChild size="sm" variant="outline" className="self-start"><ExternalLink href={UNIFI_SETTINGS}>{t("slots.openUnifiSettings")}</ExternalLink></Button>}>
            <Toned tone={tone} className="truncate"><Dotted>{words}</Dotted></Toned>
          </ActionCard>
        )
      }
      return (
        <>
          <Toned tone={tone} className="min-w-0 flex-1 truncate">{words}</Toned>
          {state.trouble === "nameTaken" && <Button size="sm" variant="outline" disabled={out !== null} onClick={rename}>{t("slots.rename")}</Button>}
        </>
      )
    }
    case "creatingClient": return <Pending words={t("slots.creatingClient")} />
    case "noClient": return <Toned tone="warn" className="min-w-0 truncate">{t("slot.noClient.none")}</Toned>
    case "connecting": {
      const single = shownExit.kind === "server"
      return <Pending words={t("slots.connectingEllipsis")} value={single ? null : state.server ? <ServerName id={state.server.id} servers={servers} sources={view.sources} withProvider={false} /> : undefined} />
    }
    case "notConnected": return <Toned tone="warn" className="min-w-0 truncate">{t("slot.notConnected")}</Toned>
    default: return <RouteState route={slot} line={state} view={view} servers={servers} list={list} single={shownExit.kind === "server"} />
  }
}

const ROUTE_SERVER_BTN = cn("-mx-1.5 inline-flex min-h-6 items-center gap-1.5 rounded-md px-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 focus-visible:ring-inset", HOVER_GROUND)

/** What a route of a route does now, at its row's end, as the route's page shows it: Switching while it moves; on a
 * pool, the flag and ping of the server it is on (opening `ServerFact`); on a server, its ping (`ServerFact`); or
 * Offline (opening `ServerFact` or `PoolFact`), No servers, or Checking. Block and Direct have nothing here. */
function routeNow(route: Route, view: View, servers: Map<ServerView["id"], ServerView>) {
  if (route.pending) return <Quiet className="whitespace-nowrap">{t("common.switchingEllipsis")}</Quiet>
  if (route.exit.kind === "block" || route.exit.kind === "direct") return null
  switch (route.status) {
    case "failed": {
      const owner = ownerOf(route.exit, view)
      if (owner && owner.view.resolved.length === 0) return <Toned tone="bad" className="whitespace-nowrap">{t("common.noServers")}</Toned>
      const reason = owner && (route.downReason === null || route.downReason === "confirmedDead" || route.downReason === "noUsableServer") ? t("rating.bad") : failedReason(route)
      const note = <Toned tone="bad" className="whitespace-nowrap">{reason}</Toned>
      if (route.exit.kind === "server") {
        const server = servers.get(route.exit.server)
        if (server) return <ServerFact server={server} offline={reason} side="right"><button type="button" data-slot="route-server" className={ROUTE_SERVER_BTN}>{note}</button></ServerFact>
      }
      if (owner) return <PoolFact exit={owner.exit} view={view} servers={servers} reason={reason} side="right"><button type="button" data-slot="route-server" className={ROUTE_SERVER_BTN}>{note}</button></PoolFact>
      return note
    }
    case "checking": return <Quiet>{t("common.checkingEllipsis")}</Quiet>
    case "serving": {
      const on = drawnServer(route)
      const server = on === null ? undefined : servers.get(on)
      const ping = <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{ms(server?.health.pingP50Ms ?? null)}</Quiet>
      if (!server) return ping
      return (
        <ServerFact server={server} lastKnown={lastKnown(route)} compact side="right">
          <button type="button" data-slot="route-server" className={ROUTE_SERVER_BTN}>
            <span aria-hidden className="contents">
              {route.exit.kind !== "server" && <Flag code={server.country.code} titled={false} />}
              {ping}
            </span>
          </button>
        </ServerFact>
      )
    }
    default: return null
  }
}

/** A route's Exit as the route's page draws it: Block and Direct with their marks, a server by its flag and name, a pool as its
 * clickable `UseLink`. */
function RouteExit({ route, view, servers, onFollow }: { route: Route; view: View; servers: Map<ServerView["id"], ServerView>; onFollow: () => void }) {
  const { exit } = route
  if (exit.kind === "block" || exit.kind === "direct") {
    const Icon = exit.kind === "block" ? BanIcon : GlobeIcon
    return <span className="text-muted-foreground flex min-w-0 items-center gap-1.5"><Icon className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{exit.kind === "block" ? t("common.block") : t("common.direct")}</span></span>
  }
  if (exit.kind === "server") return <span className="flex min-w-0"><ServerName id={exit.server} servers={servers} sources={view.sources} withProvider={false} /></span>
  return <UseLink use={poolUse(exit, view)} onFollow={onFollow} />
}

/** One route of a routed slot as its tile's routes name it: a rule by what it matches, or Everything else, with its Exit. */
type RouteRow = { key: string; name: string; items: readonly string[]; route: Route }

function routeRows(slot: SlotView, view: View): RouteRow[] {
  const [def, ...rules] = routesOf(slot, view.routes)
  const stored = slot.exit.kind === "route" ? view.routes.find((r) => r.id === (slot.exit as { route: string }).route) : undefined
  return [
    ...slot.rules.map((rule, i) => {
      const of = stored?.rules.find((r) => r.id === rule.id)
      return { key: rule.id, name: of ? ruleSummary(of, view.lists) : t("slots.removedRuleTitle"), items: of ? ruleItems(of, view.lists) : [], route: rules[i] }
    }),
    { key: "default", name: t("delete.everythingElse"), items: [], route: def },
  ]
}

/** The rows of the tile's routes share one set of columns in a popover 30rem wide (`@container/menu`), as the route's page lines its
 * rules up: the rule's number, its list, the arrow, its Exit and what it does now. Narrower, a route on Block or Direct keeps one
 * line, and any other takes two, its Exit under its list as the page's are. */
const ROUTE_COLUMNS = "@min-[30rem]/menu:grid @min-[30rem]/menu:min-h-9 @min-[30rem]/menu:grid-cols-[1.25rem_minmax(0,1.5fr)_auto_minmax(0,0.9fr)_minmax(5.5rem,max-content)] @min-[30rem]/menu:items-center @min-[30rem]/menu:gap-x-2 @min-[30rem]/menu:px-3 @min-[30rem]/menu:py-2"
const ROUTE_ARROW = "text-muted-foreground/50 size-3 shrink-0 @min-[30rem]/menu:size-3.5"

/** A rule's match summary in `RouteRows`: opens a `Fact` card when multiple items hide behind `+N` or when a single item's label
 * actually truncates; an untruncated single item stays plain text so hovering never pops up identical words. */
function RuleListName({ name, items, fallback, matched = false }: { name: string; items: readonly string[]; fallback: boolean; matched?: boolean }) {
  const textRef = useRef<HTMLSpanElement>(null)
  const [cut, setCut] = useState(false)
  const single = items.length === 1
  useLayoutEffect(() => {
    const el = single ? textRef.current : null
    if (!el) return
    const obs = new ResizeObserver(() => setCut(el.scrollWidth > el.clientWidth + 1))
    obs.observe(el)
    return () => obs.disconnect()
  }, [single, name])
  if (items.length > 1) {
    return (
      <span className="flex min-w-0 flex-1">
        <Fact lines={items.map((words) => ({ words }))} heard={`${name}: ${items.join(", ")}`} side="bottom" align="start" className={cn("min-h-6 max-w-full min-w-0 flex-row items-center", matched && "font-medium")}>
          <span className="truncate">{name}</span>
        </Fact>
      </span>
    )
  }
  if (single && cut) {
    return (
      <span className="flex min-w-0 flex-1">
        <Fact lines={[{ words: items[0] }]} heard={items[0]} side="bottom" align="start" className={cn("min-h-6 max-w-full min-w-0 flex-row items-center", matched && "font-medium")}>
          <span ref={textRef} className="truncate">{name}</span>
        </Fact>
      </span>
    )
  }
  return <span ref={single ? textRef : undefined} className={cn("min-w-0 flex-1 truncate", fallback && !matched && "text-muted-foreground", matched && "font-medium")}>{name}</span>
}

type RouteDetails = {
  slot: SlotView; name: string; view: View; servers: Map<ServerView["id"], ServerView>
  matched?: string | null; testDestination?: string
}

export function RoutePopover({ children, ...details }: RouteDetails & { children: ReactElement }) {
  const [open, setOpen] = useState(false)
  const openedByPointer = useRef(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild onPointerDown={() => { openedByPointer.current = true }} onKeyDown={() => { openedByPointer.current = false }}>
        {children}
      </PopoverTrigger>
      {/* A live Traffic row can change rank without scrolling, including when a pointer press leaves focus outside the table. */}
      <PopoverContent aria-label={details.name} align="start" updatePositionStrategy="always" className="@container/menu w-[min(34rem,calc(100vw-2rem))] gap-0 overflow-hidden p-0"
        onOpenAutoFocus={(e) => {
          // Keyboard opens focus the scrollable list. Pointer opens leave focus on the trigger.
          if (openedByPointer.current) e.preventDefault()
          openedByPointer.current = false
        }}>
        <RouteRows {...details} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

/** The tile's routes, in the popover its last line opens (and on Traffic, highlighting the rule that matched a row): the route's
 * name linking to its page, then every rule and Everything else with hover cards for multi-match/truncated rules and live servers
 * plus clickable pool Exits. The list scrolls by the keys too. */
function RouteRows({ slot, name, view, servers, onClose, matched = null, testDestination }: RouteDetails & { onClose: () => void }) {
  const rows = routeRows(slot, view)
  const routeId = slot.exit.kind === "route" ? slot.exit.route : null
  const stored = view.routes.find((r) => r.id === routeId)
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (matched === null) return
    listRef.current?.querySelector<HTMLElement>("[data-matched=true]")?.scrollIntoView({ block: "nearest" })
  }, [matched])
  const linkTitle = testDestination ? t("traffic.testIn", { destination: testDestination, name }) : t("slots.openRoute", { name })
  return (
    <>
      <div className="flex min-w-0 shrink-0 border-b p-1">
        {routeId ? (
          <Button asChild variant="ghost" size="sm" className="h-8 w-full min-w-0 justify-between gap-2 px-2 font-medium">
            <Link to={routeAt(routeId)} state={testDestination ? { inApp: true, testDestination } : { inApp: true }} onClick={onClose}
              title={linkTitle} aria-label={testDestination ? linkTitle : undefined}>
              <span className="flex min-w-0 items-center gap-2">
                <EntityMark kind="route" tone={stored ? routeTone(stored, view) : null} surface="popover" />
                <span className="truncate">{name}</span>
              </span>
              <span className="text-muted-foreground flex shrink-0 items-center gap-1 text-xs font-normal">
                {testDestination && <span>{t("traffic.testRoute")}</span>}
                <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden />
              </span>
            </Link>
          </Button>
        ) : (
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2">
            <EntityMark kind="route" tone={stored ? routeTone(stored, view) : null} surface="popover" />
            <span className="truncate font-medium">{name}</span>
          </div>
        )}
      </div>
      <div ref={listRef} data-slot="route-rows" role="list" aria-label={t("slots.routesOf", { name: slot.name })} tabIndex={0}
        className="flex max-h-[min(24rem,60vh)] min-h-0 flex-col divide-y overflow-y-auto overscroll-contain focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset">
        {rows.map((row, i) => {
          const fallback = i === rows.length - 1
          const hit = matched !== null && row.key === matched
          const flat = row.route.exit.kind === "block" || row.route.exit.kind === "direct"
          const status = routeNow(row.route, view, servers)
          const mark = fallback
            ? <span className="flex w-4 shrink-0 @min-[30rem]/menu:w-auto"><CornerDownRightIcon className={cn("size-3.5", hit ? "text-brand" : "text-muted-foreground")} aria-hidden /></span>
            : <span className={cn("w-4 shrink-0 text-2xs pointer-coarse:text-xs tabular-nums @min-[30rem]/menu:w-auto", hit ? "text-brand font-semibold" : "text-muted-foreground font-medium")}>{i + 1}</span>
          const list = <RuleListName name={row.name} items={row.items} fallback={fallback} matched={hit} />
          const end = status !== null && <span className="ml-auto flex shrink-0 items-center gap-1.5 @min-[30rem]/menu:ml-0 @min-[30rem]/menu:justify-end">{status}</span>
          const body = flat ? (
            <>
              {mark}{list}<ArrowRightIcon aria-hidden className={ROUTE_ARROW} />
              <span className="flex shrink-0 @min-[30rem]/menu:min-w-0"><RouteExit route={row.route} view={view} servers={servers} onFollow={onClose} /></span>
              {end}
            </>
          ) : (
            <>
              <span className="flex min-w-0 items-center gap-2 @min-[30rem]/menu:contents">{mark}{list}</span>
              <span className="flex min-w-0 items-center gap-2 @min-[30rem]/menu:contents">
                <CornerDownRightIcon className="text-muted-foreground/60 ml-1 size-3.5 shrink-0 @min-[30rem]/menu:hidden" aria-hidden />
                <ArrowRightIcon aria-hidden className={cn(ROUTE_ARROW, "@max-[30rem]/menu:hidden")} />
                <span className="flex min-w-0 flex-1"><RouteExit route={row.route} view={view} servers={servers} onFollow={onClose} /></span>
                {end}
              </span>
            </>
          )
          return (
            <div key={row.key} role="listitem" data-slot="route-row" data-route={row.key} data-matched={hit || undefined}
              className={cn("w-full min-w-0 text-left", ROUTE_COLUMNS, flat ? "flex min-h-10 items-center gap-2 px-3 py-2" : "flex flex-col gap-1 px-3 py-2", hit ? "bg-brand-wash shadow-[inset_2px_0_0_var(--color-brand)]" : fallback && "bg-muted/20")}>
              {body}
            </div>
          )
        })}
      </div>
    </>
  )
}

/** Row 3 on a routed tile: a slot the host or the core can't run and VPN Client troubles first; otherwise a clear route summary (rule
 * count + inline status like offline, switching, checking, connecting, or not connected — or fallback exit when healthy) that opens
 * the full per-rule breakdown popover without regressing into a skeleton bar while waiting for the WireGuard handshake. */
export function RoutedState({ slot, view, servers, list, out, connecting, rename }: {
  slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; out: SlotOut; connecting: boolean; rename: () => void
}) {
  const splitId = slot.exit.kind === "route" ? slot.exit.route : null
  const client = clientLine(slot, view.unifiTrouble)
  if (out === "exit") return <Pending words={t("common.switchingEllipsis")} />
  if (client !== null || splitId === null || isUnrun(slot)) {
    const resolved = { ...slot, exit: slotDefaultExit(slot, view.routes) }
    return <SlotState slot={resolved} view={view} servers={servers} list={list} out={out} connecting={connecting} rename={rename} />
  }
  const routes = routesOf(slot, view.routes)
  const defRoute = routes[0]
  const totalRules = routes.slice(1).length
  const note = routeNote(routes)
  const defExitWords = exitWords(defRoute.exit, view.groups, view.sources, servers)
  const name = view.routes.find((r) => r.id === splitId)?.name ?? t("shell.title.route")
  const words = routeNoteWords(note)
  const defFailed = slot.status === "failed"
  const tunnel = unestablished(slot) ? (connecting ? "connecting" : "notConnected") : null
  const rulesText = counted(totalRules, "rule")
  const healthy = !defFailed && note.kind === "rules" && tunnel === null
  const fault = defFailed ? t("slot.everythingElseOffline") : note.kind === "offline" ? words : null
  const leftText = fault ?? (totalRules > 0
    ? (healthy ? t("exit.rulesElse", { rules: rulesText, def: defExitWords }) : rulesText)
    : t("slots.elseDef", { def: defExitWords }))
  const rightText = fault ? null
    : note.kind === "switching" || note.kind === "checking" ? words
    : tunnel === "connecting" ? t("slots.connectingEllipsis")
    : tunnel === "notConnected" ? t("slot.notConnected")
    : null
  const rightTone = tunnel === "notConnected" && note.kind === "rules" ? "warn" : null
  const spoken = [leftText, rightText].filter(Boolean).join(", ")
  return (
    <RoutePopover slot={slot} name={name} view={view} servers={servers}>
      <Button type="button" variant="ghost" data-slot="route-state"
        aria-label={t("slots.routingStatusFor", { spoken, name: slot.name })}
        className="-mx-1.5 flex h-auto pointer-coarse:h-auto min-h-7 w-[calc(100%+0.75rem)] min-w-0 items-center justify-start gap-1.5 rounded-md px-1.5 text-left font-normal focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80">
        {/* Visible text leads the accessible name (WCAG 2.5.3). */}
        <span aria-hidden className="contents">
          <span className="flex min-w-0 flex-1 items-center">
            {fault ? (
              <Toned tone="bad" className="min-w-0 wrap-anywhere whitespace-normal">{fault}</Toned>
            ) : totalRules > 0 ? (
              <span className="min-w-0 truncate tabular-nums">
                {rulesText}
                {healthy && <Quiet>{t("slots.elseInline", { def: defExitWords })}</Quiet>}
              </span>
            ) : (
              <Quiet className="truncate">{t("slots.elseDef", { def: defExitWords })}</Quiet>
            )}
          </span>
          {rightText !== null && (
            rightTone !== null
              ? <Toned tone={rightTone} className="shrink-0">{rightText}</Toned>
              : <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{rightText}</Quiet>
          )}
        </span>
        <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
      </Button>
    </RoutePopover>
  )
}

/** A timed switch's end, joined to the Exit's control: how long is left, and a press opens what it is, when it goes back and where,
 * with Keep and Revert in the order and the words of the Exit menu's band. Gone with its switch while it has the keys, it leaves
 * them on the Exit beside it. */
function TimerSegment({ slot, revert, view, servers, busy, onKeep, onRevertNow }: {
  slot: SlotView; revert: SlotRevert; view: View; servers: Map<ServerView["id"], ServerView>; busy: boolean; onKeep: () => void; onRevertNow: () => void
}) {
  const now = useDaemonNow()
  const mark = useRef<HTMLSpanElement>(null)
  const inCard = useRef(false)
  useLayoutEffect(() => {
    const button = mark.current?.closest("button")
    const combobox = button?.closest("[data-slot=button-group]")?.querySelector<HTMLElement>("[role=combobox]")
    return () => {
      if (combobox && (document.activeElement === button || inCard.current)) {
        combobox.focus({ preventScroll: true })
      }
    }
  }, [])
  const words = (exit: Exit) => exitWords(exit, view.groups, view.sources, servers, view.routes)
  const [temporary, back, at] = [words(slot.exit), words(revert.exit), time(revert.at)]
  const left = timeLeft(revert.at, now)
  const lines: Line[] = [
    { name: t("slots.temporary"), words: temporary },
    { name: t("slots.reverts"), words: t("slots.revertsAtIn", { at, left: left.shown }) },
    { name: t("slots.backToLabel"), words: back },
  ]
  const keepLabel = t("delete.keepCurrent", { exit: temporary })
  const revertLabel = t("exit.revertTo", { back })
  const action = (
    <span className="flex flex-wrap gap-1.5 border-t pt-2"
      onFocusCapture={() => { inCard.current = true }}
      onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) inCard.current = false }}>
      <Button type="button" size="sm" variant="outline" data-close disabled={busy} className="max-w-full min-w-0" title={keepLabel} onClick={onKeep}><span className="truncate">{keepLabel}</span></Button>
      <Button type="button" size="sm" variant="secondary" data-close disabled={busy} className="max-w-full min-w-0" title={revertLabel} onClick={onRevertNow}>
        <Undo2Icon aria-hidden /><span className="truncate">{revertLabel}</span>
      </Button>
    </span>
  )
  return (
    <ActionCard lines={lines} action={action} slot="timer-segment" label={t("slots.temporarySwitchAria", { back, left: left.heard })}
      className={cn(buttonVariants({ variant: "outline" }), "bg-secondary/75 hover:bg-accent dark:bg-secondary/75 dark:hover:bg-accent text-foreground shrink-0 font-medium tabular-nums")}>
      <TimerIcon className="size-3.5 shrink-0" aria-hidden />
      <span ref={mark}>{t("slots.leftBadge", { left: left.shown })}</span>
      <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
    </ActionCard>
  )
}

/** Whether a tile's last line already says its Exit is down, Offline or No servers with its mark, so the Exit above doesn't say it
 * again: the slot's own route or one of its rules failed, while no VPN Client trouble takes the line and it can run. */
export const saysDown = (slot: SlotView, view: View) => !isUnrun(slot) && clientLine(slot, view.unifiTrouble) === null && routesOf(slot, view.routes).some((r) => r.status === "failed")

/** A tile's trouble, whole: its words wrap, close together, where the tile is too narrow for them on one line. */
const WRAPS = "leading-tight wrap-anywhere"

function IngressFault({ words, settings }: { words: string; settings?: () => void }) {
  return <>
    <ToneNote tone="bad" className={cn(WRAPS, "flex-1")}>{words}</ToneNote>
    {settings && <Button size="sm" variant="outline" onClick={settings}>{t("nav.settings")}</Button>}
  </>
}

/** Only an ingress failure, a pending edit or a waiting proxy takes the route's line. */
export function IngressState({ slot, out, fault, waiting, onSettings, children }: {
  slot: SlotView; out: SlotOut; fault: string | null; waiting?: string; onSettings?: () => void; children: ReactNode
}) {
  if (out === "settings" || applyingIngress(slot)) {
    const words = t(out === "settings" ? "listener.saving" : "listener.applying")
    return <Pending words={words} value={words} />
  }
  if (fault) return <IngressFault words={fault} settings={onSettings} />
  if (waiting) return <ToneNote tone="warn" className={WRAPS}>{waiting}</ToneNote>
  return children
}

/** A slot's Exit as its tile holds it: its menu, any but what `exclude` leaves out, and a timed switch's end beside it, in one group
 * whether a timed switch holds or not, so arming or ending one keeps the Exit's control, and its focus, in place. */
export function SlotExit({ slot, write, view, servers, list, exclude, quietTrouble, children }: {
  slot: SlotView; write: Pick<ReturnType<typeof useSlotWrite>, "shown" | "pending" | "pick" | "pickTimed" | "keep" | "revertNow">
  view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; exclude?: (exit: Exit) => boolean; quietTrouble: boolean
  children: ReactNode
}) {
  const held = slotUnsupported(slot)
  return (
    <div className={TILE_EXIT}>
      <ButtonGroup className="w-full min-w-0">
        <ExitMenu value={write.shown.exit} onChange={write.pick} allowRoute routes={view.routes} lists={view.lists} slots={view.slots} busy={write.pending} disabled={held} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
          exclude={exclude} timed={{ revert: slot.revert, onPickTimed: write.pickTimed, onKeep: write.keep, onRevertNow: write.revertNow }}
          label={t("delete.exitOf", { name: slot.name })} quietTrouble={quietTrouble} className="min-w-0 flex-1" />
        {slot.revert !== null && <TimerSegment slot={slot} revert={slot.revert} view={view} servers={servers} busy={write.pending || held} onKeep={write.keep} onRevertNow={write.revertNow} />}
      </ButtonGroup>
      {children && <div data-slot="slot-line" className="flex min-h-7 min-w-0 items-center gap-1.5">{children}</div>}
    </div>
  )
}
