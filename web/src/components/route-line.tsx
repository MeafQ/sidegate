import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Link } from "react-router"
import { ChevronRightIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { BusyButton } from "@/components/commit"
import { failureOf, type Read } from "@/components/page"
import { Flag } from "@/components/flag"
import { PoolFact, ServerFact, ServerName } from "@/components/server"
import { HOVER_GROUND } from "@/components/card"
import { Pending, PingFigures, Quiet, Toned } from "@/components/status"
import { focusLost } from "@/lib/focus"
import { clock } from "@/lib/format"
import { t } from "@/lib/i18n"
import { useMainWide } from "@/lib/main-width"
import type { Exit, ServerView, View } from "@/lib/schema"
import { exitAt, exitWords, ownerOf, poolOnline, type ExitSegment, type Route, type RouteFacts, type RouteLine } from "@/lib/slots"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>

/** How long a VPN Client with no handshake yet is still connecting. */
const CONNECTING_GRACE_MS = 15_000

/** Whether a slot whose tunnel has no handshake, `unestablished`, is still connecting: for the grace from when that began on screen,
 * or on a slot that had none when it came on screen, from when the slot was made. A tunnel found broken is not connected at once. */
export function useConnectingGrace(createdAt: string, unestablished: boolean): boolean {
  const [was, setWas] = useState(unestablished)
  const [grace, setGrace] = useState<number | null>(() => {
    const left = CONNECTING_GRACE_MS - (Date.now() - Date.parse(createdAt))
    return unestablished && left > 0 ? Math.min(CONNECTING_GRACE_MS, left) : null
  })
  if (was !== unestablished) {
    setWas(unestablished)
    setGrace(unestablished ? CONNECTING_GRACE_MS : null)
  }
  useEffect(() => {
    if (grace === null) return
    const timer = setTimeout(() => setGrace(null), grace)
    return () => clearTimeout(timer)
  }, [grace])
  return grace !== null
}

/** Where a refused Exit is fixed, when it has a page: a group's, source's or route's tab. */
export const routeOf = (exit: Exit): string | undefined => (exit.kind === "all" ? undefined : exitAt(exit) ?? undefined)

/** What a route's line reads beside the route. `picking`: an Exit pick of it is out. */
export function useRouteFacts(view: View, servers: Servers, list: Read<unknown>): (route: Route, picking?: boolean) => RouteFacts {
  return (route, picking = false) => {
    const owner = ownerOf(route.exit, view)
    return {
      picking, groups: view.groups, sources: view.sources, servers,
      list: failureOf(list) ? "failed" : list.state, ownerServers: owner && owner.view.resolved.length,
    }
  }
}

/** When a running handover closes, or the server's ping: a move in progress is what matters then, and a narrow line has room for one. */
const readingOf = (route: Route, { health: { pingP50Ms: p50, pingP95Ms: p95 } }: ServerView) =>
  (route.leavingBy ? <Quiet>{t("routeLine.switchingBy", { time: clock(route.leavingBy) })}</Quiet> : p50 === null || p95 === null ? <Quiet>—</Quiet> : <PingFigures p50={p50} p95={p95} />)

/** A route's line, in the state `routeLine` names, read-only: the daemon picks the server, and the Exit above is where the route is
 * changed. The Exit names where the route is going, so the line names only the server the daemon chose. On a group, a source or All
 * servers it is that server's flag, name and ping; on one server it is the ping at the right (with Last active when unconfirmed),
 * both opening `ServerFact` on hover, tap or focus. An offline pool says how many of its servers are online, and an empty one says
 * No servers and opens its page. */
export function RouteState({ route, line: state, view, servers, list, single = route.exit.kind === "server" }: { route: Route; line: RouteLine; view: View; servers: Servers; list: Read<unknown>; single?: boolean }) {
  switch (state.kind) {
    case "picking": return <Pending words={t("common.switchingEllipsis")} value={single ? null : undefined} />
    case "switching": {
      const { server, words } = state.switching
      const value = single ? null : server ? <ServerName id={server.id} servers={servers} sources={view.sources} withProvider={false} /> : undefined
      return <Pending words={words} value={value} />
    }
    case "checking": return <Pending words={t("routeLine.checkingServers")} />
    case "ownerEmpty": {
      const to = routeOf(state.exit)
      return (
        <>
          <Toned tone="bad" className="min-w-0 flex-1 truncate">{t("common.noServers")}</Toned>
          {to && <Button asChild size="sm" variant="outline"><Link to={to}>{t("commit.open")}</Link></Button>}
        </>
      )
    }
    case "ownerOffline": {
      const owner = ownerOf(state.exit, view)
      const { online, of } = owner ? poolOnline(owner.view, servers) : { online: 0, of: 0 }
      return (
        <PoolFact exit={state.exit} view={view} servers={servers} align="start">
          <button type="button" data-slot="active-server" className={ACTIVE_ROW}>
            <Toned tone="bad" className="min-w-0 flex-1 truncate">{t("rating.bad")}</Toned>{" "}
            <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{t("server.onlineRatioText", { online, total: of })}</Quiet>
          </button>
        </PoolFact>
      )
    }
    case "failed": {
      const server = route.exit.kind === "server" ? servers.get(route.exit.server) : undefined
      if (!server) return <Toned tone="bad" className="min-w-0 flex-1 truncate">{state.reason}</Toned>
      return (
        <ServerFact server={server} offline={state.reason} align="start">
          <button type="button" data-slot="active-server" className={ACTIVE_ROW}>
            <Toned tone="bad" className="min-w-0 flex-1 truncate">{state.reason}</Toned>
          </button>
        </ServerFact>
      )
    }
    case "readingServer": return <Pending words={t("server.loadingServers")} />
    case "serverUnread": return <ServerName id={state.server} servers={servers} sources={view.sources} list={list} />
    case "unplaced": return <Quiet>{route.exit.kind === "direct" ? t("routeLine.directToWan") : route.exit.kind === "block" ? t("routeLine.trafficDropped") : "—"}</Quiet>
    case "on": {
      const single = route.exit.kind === "server"
      /* One ServerFact row whether the Exit is a pool or a single server: a pool names the server it chose on the left, while a
       * single server is already named in the Exit above so the row shows only Last active (when unconfirmed) and the ping. */
      return (
        <ServerFact server={state.server} lastKnown={state.lastKnown} align={single && !state.lastKnown ? "end" : "start"}>
          <button type="button" data-slot="active-server" className={cn(ACTIVE_ROW, state.lastKnown && "text-muted-foreground")}>
            {single
              ? state.lastKnown && <Quiet className="truncate">{t("routeLine.lastActive")}</Quiet>
              : <span aria-hidden className="flex min-w-0 flex-1"><ServerName id={state.server.id} servers={servers} sources={view.sources} withProvider={false} titled={false} /></span>}
            <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">{readingOf(route, state.server)}</span>
          </button>
        </ServerFact>
      )
    }
  }
}

/** A read-only segment's own look; the row it stands in sets its height, edges and padding. */
const SEGMENT = "flex h-7 shrink-0 items-center justify-end gap-1.5 text-xs leading-none font-normal tabular-nums whitespace-nowrap pointer-coarse:h-8"
/** A segment's ping: the typical and tail figures, the tail left out on a narrow page, on the flag's centre line. Its button's label
 * matches what is drawn so visible text stays part of the accessible name at every width. */
const ping = ({ pingP50Ms: p50, pingP95Ms: p95 }: ServerView["health"], wide: boolean) =>
  (p50 === null || p95 === null ? <Quiet>—</Quiet> : <span className="truncate leading-none"><PingFigures p50={p50} p95={p95} p95ClassName={wide ? undefined : "hidden"} /></span>)

/** An offline rule segment: opens `ServerFact` for a single server or `PoolFact` for a pool, matching active segments' hover card. */
function OfflineSegment({ exit, reason, kind, servers, view, className }: {
  exit?: Exit | null; reason: string; kind: ExitSegment["kind"]; servers: Servers; view: View; className: string
}) {
  const words = <span className="truncate">{reason}</span>
  const trigger = <button type="button" data-slot="route-segment" data-segment={kind} className={cn(className, FACT_CELL, "text-destructive")}>{words}</button>
  if (exit?.kind === "server") {
    const server = servers.get(exit.server)
    if (server) return <ServerFact server={server} offline={reason} side="bottom" align="end">{trigger}</ServerFact>
  }
  const owner = exit ? ownerOf(exit, view) : null
  if (owner) return <PoolFact exit={owner.exit} view={view} servers={servers} reason={reason} side="bottom" align="end">{trigger}</PoolFact>
  return <span data-slot="route-segment" data-segment={kind} className={cn(className, "text-destructive")}>{words}</span>
}

/** The segment `exitSegment` names, at the end of a rule's Exit, read-only: the daemon picks a pool's server. A live pool's is the
 * flag and ping of the server it is on, whose card names the server and says its ping and stability; Switching while it moves; or
 * its reason. An owner with no servers opens its page, as All servers can't, and an offline pool or single server opens `PoolFact`
 * or `ServerFact` just as active connections do. `className` places it in its row. */
export function RouteSegment({ segment, exit, servers, view, className }: { segment: ExitSegment; exit?: Exit | null; view: View; servers: Servers; className?: string }) {
  const wide = useMainWide(40)
  const at = cn(SEGMENT, className)
  switch (segment.kind) {
    case "none": return null
    case "noServers": {
      const to = routeOf(segment.exit)
      if (!to) return <span data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-destructive")}>{t("common.noServers")}</span>
      return (
        <Button asChild variant="ghost" data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-destructive hover:text-destructive")}>
          <Link to={to} title={t("routeLine.noServersOpen", { name: exitWords(segment.exit, view.groups, view.sources, servers) })}>{t("common.noServers")}<ChevronRightIcon aria-hidden /></Link>
        </Button>
      )
    }
    case "offline": return <OfflineSegment exit={exit} reason={t("rating.bad")} kind={segment.kind} servers={servers} view={view} className={at} />
    case "poolChecking":
      return <span role="status" aria-label={t("routeLine.checkingServers")} title={t("routeLine.checkingServers")} data-slot="route-segment" data-segment={segment.kind} className={at}><Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5" /></span>
    case "server": {
      if (segment.line.kind === "failed") return <OfflineSegment exit={exit} reason={segment.line.reason} kind={segment.kind} servers={servers} view={view} className={at} />
      const { server } = segment.line
      return (
        <ServerFact server={server} side="bottom" align="end">
          <button type="button" data-slot="route-segment" data-segment={segment.kind} className={cn(at, FACT_CELL)}>
            <span aria-hidden className="contents">{ping(server.health, wide)}</span>
          </button>
        </ServerFact>
      )
    }
    case "pool": {
      const { line } = segment
      if (line.kind === "failed") return <OfflineSegment exit={exit} reason={line.reason} kind={segment.kind} servers={servers} view={view} className={at} />
      if (line.kind === "switching") {
        const to = line.switching.server
        return (
          <span role="status" aria-label={line.switching.words} title={line.switching.words} data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-muted-foreground")}>
            {to ? <Flag code={to.country.code} className="opacity-50" /> : <Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" />}
            <span className="truncate">{t("common.switchingEllipsis")}</span>
          </span>
        )
      }
      const { server } = line
      return (
        <ServerFact server={server} lastKnown={line.lastKnown} side="bottom" align="end">
          <button type="button" data-slot="route-segment" data-segment={segment.kind} className={cn(at, FACT_CELL, line.lastKnown && "text-muted-foreground")}>
            <Flag code={server.country.code} titled={false} />
            <span aria-hidden className="contents">{ping(server.health, wide)}</span>
          </button>
        </ServerFact>
      )
    }
  }
}

/** A segment that opens a card: no ground at rest, the shared ink veil under the pointer, and the focus ring inside its cell. */
export const FACT_CELL = `outline-none transition-colors ${HOVER_GROUND} focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 focus-visible:ring-inset`

/** The full-row button on a tile's status line that opens `ServerFact` or `PoolFact`: spans the line's inset with a 44px coarse hit area. */
export const ACTIVE_ROW = cn("tap -mx-1.5 flex min-h-7 w-[calc(100%+0.75rem)] min-w-0 items-center gap-2 rounded-md px-1.5 text-left", FACT_CELL)

/** A button whose write is out: the spinner over its word, and no press, though it keeps the keys. Once its write lands it is gone
 * with the trouble it fixed, and the keys it had go to its card's Exit, where that card is still on the page. */
export function ActionButton({ pending, disabled = pending, onClick, children }: { pending: boolean; disabled?: boolean; onClick: () => void; children: string }) {
  const button = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => () => {
    const el = button.current
    if (el === null || document.activeElement !== el) return
    const exit = el.closest("[data-slot=card]")?.querySelector<HTMLElement>("[role=combobox]")
    /* After the commit that takes the button away, so an Exit going with its whole card is left alone. */
    queueMicrotask(() => { if (focusLost() && exit?.isConnected) exit.focus({ preventScroll: true }) })
  }, [])
  return (
    <BusyButton ref={button} size="sm" variant="outline" busy={disabled} spinning={pending} onClick={onClick}>{children}</BusyButton>
  )
}
