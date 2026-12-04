import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { ChevronRightIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { BusyButton } from "@/components/commit"
import { failureOf, type Read } from "@/components/page"
import { Flag } from "@/components/flag"
import { cardLines, ServerName, StabilityCell } from "@/components/server"
import { Fact } from "@/components/card"
import { FaultIcon, LAST_KNOWN, Pending, PingFigures, Quiet, ToneNote } from "@/components/status"
import { useNow } from "@/lib/clock"
import { focusLost } from "@/lib/focus"
import { stabilityOf } from "@/lib/failures"
import { clock, ms } from "@/lib/format"
import { pingPair, pingSpoken } from "@/lib/health"
import { useMainWide } from "@/lib/main-width"
import type { Exit, ServerView, View } from "@/lib/schema"
import { exitWords, ownerOf, poolOnline, type ExitSegment, type Route, type RouteFacts, type RouteLine } from "@/lib/slots"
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
export const routeOf = (exit: Exit): string | undefined => (exit.kind === "group" ? `/groups/${exit.group}` : exit.kind === "source" ? `/sources/${exit.source}` : exit.kind === "route" ? `/routes/${exit.route}` : undefined)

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
export const readingOf = (route: Route, server: ServerView) => (route.leavingBy ? `Switching by ${clock(route.leavingBy)}` : pingPair(server.health))

/** Descriptive tooltip for a server's typical (p50) and tail (p95) latency. */
export const pingTitle = (server: ServerView) =>
  server.health.pingP50Ms !== null && server.health.pingP95Ms !== null ? `Ping: ${ms(server.health.pingP50Ms)} typical (p50) · ${ms(server.health.pingP95Ms)} p95` : undefined

/** A server no pass vouches for now, named by its card. */
export const LastActive = ({ label }: { label: string }) => (
  <Fact lines={[{ name: LAST_KNOWN, words: label }]} label={`${LAST_KNOWN}: ${label}`} className="min-h-6 flex-row items-center"><Quiet>Last active</Quiet></Fact>
)

/** A server no pass vouches for now, in the muted ink, its card saying what it is. */
const LastKnown = ({ label, children }: { label: string; children: ReactNode }) => (
  <Fact lines={[{ name: LAST_KNOWN, words: label }]} label={`${LAST_KNOWN}: ${label}`} className="min-h-6 min-w-0 flex-1 flex-row items-center"><Quiet className="flex min-w-0">{children}</Quiet></Fact>
)

/** A route's line, in the state `routeLine` names, read-only: the daemon picks the server, and the Exit above is where the route is
 * changed. The Exit names where the route is going, so the line names only the server the daemon chose. On a group, a source or All
 * servers it is that server's flag, name and ping; an offline pool says how many of its servers are online, and an empty one says No
 * servers and opens its page. On one server the line's end is the server's ping and stability. */
export function RouteState({ route, line: state, view, servers, list }: { route: Route; line: RouteLine; view: View; servers: Servers; list: Read<unknown> }) {
  const now = useNow()
  switch (state.kind) {
    case "picking": return <Pending words="Switching…" />
    case "switching": {
      const { server, words } = state.switching
      return <Pending words={words} value={server && <ServerName id={server.id} servers={servers} sources={view.sources} withProvider={false} />} />
    }
    case "checking": return <Pending words="Checking servers…" />
    case "ownerEmpty": {
      const to = routeOf(state.exit)
      return (
        <>
          <ToneNote tone="bad" className="flex-1"><span className="truncate">No servers</span></ToneNote>
          {to && <Button asChild size="sm" variant="outline"><Link to={to}>Open</Link></Button>}
        </>
      )
    }
    case "ownerOffline": {
      const owner = ownerOf(state.exit, view)
      const { online, of } = owner ? poolOnline(owner.view, servers) : { online: 0, of: 0 }
      return <><ToneNote tone="bad" className="flex-1"><span className="truncate">Offline</span></ToneNote><Quiet className="shrink-0 whitespace-nowrap tabular-nums">{online} of {of} online</Quiet></>
    }
    case "failed": return <ToneNote tone="bad" className="flex-1"><span className="truncate">{state.reason}</span></ToneNote>
    case "readingServer": return <Pending words="Loading servers…" />
    case "serverUnread": return <ServerName id={state.server} servers={servers} sources={view.sources} list={list} />
    case "unplaced": return <Quiet>{route.exit.kind === "direct" ? "Direct to WAN" : route.exit.kind === "block" ? "Traffic dropped" : "—"}</Quiet>
    case "on": {
      const { label } = state.server
      const reading = <Quiet title={route.leavingBy ? undefined : pingTitle(state.server)} className="ml-auto shrink-0 whitespace-nowrap tabular-nums">{readingOf(route, state.server)}</Quiet>
      /* The Exit above already names the server, its flag with it: the line is its ping and stability at the line's end, the bars
       * against the line's right edge as the table's are, their tap area as tall as the table's. */
      if (route.exit.kind === "server") {
        return (
          <>
            {state.lastKnown ? <LastActive label={label} /> : <span className="flex-1" />}
            {reading}
            <StabilityCell stability={stabilityOf(state.server.health, now)} className="ml-0 shrink-0 @row/main:h-7 @row/main:min-h-7" />
          </>
        )
      }
      const name = <ServerName id={state.server.id} servers={servers} sources={view.sources} withProvider={false} />
      return <>{state.lastKnown ? <LastKnown label={label}>{name}</LastKnown> : <span className="flex min-w-0 flex-1">{name}</span>}{reading}</>
    }
  }
}

/** A read-only segment's own look; the row it stands in sets its height, edges and padding. */
const SEGMENT = "flex h-7 shrink-0 items-center justify-end gap-1.5 text-xs pointer-coarse:text-sm leading-none font-normal tabular-nums whitespace-nowrap pointer-coarse:h-9"
/** A segment's ping: the typical and tail figures, the tail left out on a narrow page, on the flag's centre line. Its button's label
 * matches what is drawn so visible text stays part of the accessible name at every width. */
const ping = ({ pingP50Ms: p50, pingP95Ms: p95 }: ServerView["health"], wide: boolean) =>
  (p50 === null || p95 === null ? <Quiet>—</Quiet> : <span className="truncate leading-none"><PingFigures p50={p50} p95={p95} p95ClassName={wide ? undefined : "hidden"} /></span>)

/** The segment `exitSegment` names, at the end of a rule's Exit, read-only: the daemon picks a pool's server. A live pool's is the
 * flag and ping of the server it is on, whose card names the server and says its ping and stability; Switching while it moves; or
 * its reason. An owner with no servers opens its page, as All servers can't, and a pool with servers and none up says Offline. One
 * server's is its ping alone, its card the same as a pool's, so every segment's ping ends in one column; or Offline. `className` places it in its row. */
export function RouteSegment({ segment, servers, view, className }: { segment: ExitSegment; view: View; servers: Servers; className?: string }) {
  const now = useNow()
  const wide = useMainWide(40)
  const at = cn(SEGMENT, className)
  switch (segment.kind) {
    case "none": return null
    case "noServers": {
      const to = routeOf(segment.exit)
      if (!to) return <span data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-destructive")}><FaultIcon tone="bad" />No servers</span>
      return (
        <Button asChild variant="ghost" data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-destructive hover:text-destructive")}>
          <Link to={to} title={`No servers: open ${exitWords(segment.exit, view.groups, view.sources, servers)}`}><FaultIcon tone="bad" />No servers<ChevronRightIcon aria-hidden /></Link>
        </Button>
      )
    }
    case "offline": return <span data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-destructive")}><FaultIcon tone="bad" />Offline</span>
    case "poolChecking":
      return <span role="status" aria-label="Checking servers…" title="Checking servers…" data-slot="route-segment" data-segment={segment.kind} className={at}><Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5" /></span>
    case "server": {
      if (segment.line.kind === "failed") return <span data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-destructive")}><FaultIcon tone="bad" />Offline</span>
      const { server } = segment.line
      const stability = stabilityOf(server.health, now)
      const lines = () => [{ name: "Server", words: server.label }, { name: "Ping", words: pingPair(server.health) }, ...cardLines(stability)]
      return (
        <Fact asChild lines={lines} label={`${server.label}: ${pingSpoken(server.health, wide)}. ${stability.heard}`} side="left">
          <button type="button" data-slot="route-segment" data-segment={segment.kind} className={cn(at, FACT_CELL)}>
            <span aria-hidden className="contents">{ping(server.health, wide)}</span>
          </button>
        </Fact>
      )
    }
    case "pool": {
      const { line } = segment
      if (line.kind === "failed") return <span data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-destructive")}><FaultIcon tone="bad" /><span className="truncate">{line.reason}</span></span>
      if (line.kind === "switching") {
        const to = line.switching.server
        return (
          <span role="status" aria-label={line.switching.words} title={line.switching.words} data-slot="route-segment" data-segment={segment.kind} className={cn(at, "text-muted-foreground")}>
            {to ? <Flag code={to.country.code} className="opacity-50" /> : <Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" />}
            <span className="truncate">Switching…</span>
          </span>
        )
      }
      const { server } = line
      const stability = stabilityOf(server.health, now)
      const lines = () => [{ name: "Server", words: server.label }, { name: "Ping", words: pingPair(server.health) }, ...cardLines(stability)]
      return (
        <Fact asChild lines={lines} label={`${line.lastKnown ? LAST_KNOWN : "Server"}: ${server.label}. Ping ${pingSpoken(server.health, wide)}. ${stability.heard}`} side="left">
          <button type="button" data-slot="route-segment" data-segment={segment.kind} className={cn(at, FACT_CELL, line.lastKnown && "text-muted-foreground")}>
            <Flag code={server.country.code} />
            <span aria-hidden className="contents">{ping(server.health, wide)}</span>
          </button>
        </Fact>
      )
    }
  }
}

/** A segment that opens a card: no ground at rest, the muted one under the pointer, and the focus ring inside its cell. */
const FACT_CELL = "outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 focus-visible:ring-inset"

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
