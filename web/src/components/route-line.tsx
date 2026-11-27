import { useEffect, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { ChevronDownIcon, ChevronRightIcon, TimerIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ButtonGroupText } from "@/components/ui/button-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { exitTroubles, useStandings } from "@/components/nav"
import { failureOf, type Read } from "@/components/page"
import { Flag } from "@/components/flag"
import { cardLines, ServerName, StabilityCell, StabilityMark } from "@/components/server"
import { pressedServer, SwitchLine } from "@/components/switch-menu"
import { Fact } from "@/components/card"
import { LAST_KNOWN, Pending, PingFigures, Quiet, Toned } from "@/components/status"
import { actions } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { stabilityOf } from "@/lib/failures"
import { clock, ms } from "@/lib/format"
import { pingPair } from "@/lib/health"
import type { Exit, ServerView, View } from "@/lib/schema"
import { useControls } from "@/lib/use-write"
import { exitWords, heldPick, ownerOf, poolOnline, type ExitSegment, type OwnerUsage, type Route, type RouteFacts, type RouteLine } from "@/lib/slots"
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

/** Where a refused Exit is fixed, when it has a page: a group's, source's or split route's tab. */
export const routeOf = (exit: Exit): string | undefined => (exit.kind === "group" ? `/groups/${exit.group}` : exit.kind === "source" ? `/sources/${exit.source}` : exit.kind === "split" ? `/split-routes/${exit.split}` : undefined)

/** What a route's line reads beside the route. `picking`: an Exit pick of it is out. */
export function useRouteFacts(view: View, servers: Servers, list: Read<unknown>): (route: Route, picking?: boolean) => RouteFacts {
  const controls = useControls()
  const { standings } = useStandings()
  return (route, picking = false) => {
    const owner = ownerOf(route.exit, view)
    return {
      picking, pressed: owner && pressedServer(controls.shown(actions.switchTo(owner.exit))), groups: view.groups, sources: view.sources, servers,
      list: failureOf(list) ? "failed" : list.state, ownerTroubles: exitTroubles(route.exit, standings, view.builtIns, servers), ownerServers: owner && owner.view.resolved.length,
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

/** A route's line, in the state `routeLine` names. The Exit above names where the route is going, so the line names only the server the
 * daemon chose. On a group, a source or All servers the whole line is one control, the server's readout and the chevron, which opens
 * the owner's servers, and is Switching to while it moves: one control from a press to its landing. Its offline pool says how many
 * of its servers are online, and still opens them, so a pick can bring one back; an empty one says No servers and opens its page.
 * On one server the line's end is the server's ping and stability. */
export function RouteState({ route, line: state, menuKey, keyOf, view, servers, list, align }: {
  route: Route; line: RouteLine; menuKey: string; keyOf?: (usage: OwnerUsage) => string; view: View; servers: Servers; list: Read<unknown>
  align?: "start" | "end"
}) {
  const now = useNow()
  const owner = ownerOf(route.exit, view)
  const line = (shows: string, words: ReactNode | ((manual: string | null) => ReactNode), { lastKnown = false, moving = false } = {}) => (owner
    ? <SwitchLine menuKey={menuKey} keyOf={keyOf} owner={owner} slots={view.slots} splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} servers={servers} sources={view.sources} shows={shows} lastKnown={lastKnown} moving={moving} align={align}>{words}</SwitchLine>
    : typeof words === "function" ? words(null) : words)
  switch (state.kind) {
    case "picking": return <Pending words="Switching…" />
    case "switching": {
      const { server, words } = state.switching
      const value = server && <ServerName id={server.id} servers={servers} sources={view.sources} withProvider={false} />
      if (!owner) return <Pending words={words} value={value} />
      return line(words, value ? <Quiet className="flex min-w-0 flex-1">{value}</Quiet> : <Skeleton data-slot="pending-value" className="h-2 w-3/5 rounded-full motion-reduce:animate-none" />, { moving: true })
    }
    case "checking": return <Pending words="Checking servers…" />
    case "ownerEmpty": {
      const to = routeOf(state.exit)
      return (
        <>
          <Toned tone="bad" className="min-w-0 flex-1 truncate">No servers</Toned>
          {to && <Button asChild size="sm" variant="outline"><Link to={to}>Open</Link></Button>}
        </>
      )
    }
    case "ownerOffline": {
      const { online, of } = owner ? poolOnline(owner.view, servers) : { online: 0, of: 0 }
      return line(`Offline · ${online} of ${of} online`, <><Toned tone="bad" className="min-w-0 flex-1 truncate">Offline</Toned><Quiet className="shrink-0 whitespace-nowrap tabular-nums">{online} of {of} online</Quiet></>)
    }
    case "failed": return line(state.reason, <Toned tone="bad" className="min-w-0 flex-1 truncate">{state.reason}</Toned>)
    case "readingServer": return <Pending words="Loading servers…" />
    case "serverUnread": return <ServerName id={state.server} servers={servers} sources={view.sources} list={list} />
    case "unplaced": return <Quiet>{route.exit.kind === "direct" ? "Direct to WAN" : route.exit.kind === "block" ? "Traffic dropped" : "—"}</Quiet>
    case "on": {
      const { label } = state.server
      /* While a manual pick holds, its timer stands beside the ping, so the ping is the typical figure alone and the name keeps its width. */
      const reading = (manual: string | null = null) => (
        <Quiet title={route.leavingBy ? undefined : pingTitle(state.server)} className="ml-auto shrink-0 whitespace-nowrap tabular-nums">{manual && !route.leavingBy ? ms(state.server.health.pingP50Ms) : readingOf(route, state.server)}</Quiet>
      )
      /* The Exit above already names the server, its flag with it: the line is its ping and stability at the line's end. The
       * pill is as tall as the table's, and on a phone its 40px stays inside the tile, not pulled out to the edge as the table's is. */
      if (route.exit.kind === "server") {
        return (
          <>
            {state.lastKnown ? <LastActive label={label} /> : <span className="flex-1" />}
            {reading()}
            <StabilityCell stability={stabilityOf(state.server.health, now)} className="ml-0 shrink-0 max-sm:mr-0 sm:h-7 sm:min-h-7" />
          </>
        )
      }
      const name = <ServerName id={state.server.id} servers={servers} sources={view.sources} withProvider={false} />
      /* A server no pass vouches for now keeps its place in the muted ink, and its card says what it is. On an owner the line
       * carries the card itself. */
      const shown = !state.lastKnown ? <span className="flex min-w-0 flex-1">{name}</span>
        : owner ? <Quiet className="flex min-w-0 flex-1">{name}</Quiet>
        : <Fact lines={[{ name: LAST_KNOWN, words: label }]} label={`${LAST_KNOWN}: ${label}`} className="min-h-6 min-w-0 flex-1 flex-row items-center"><Quiet className="flex min-w-0">{name}</Quiet></Fact>
      return line(label, (manual) => <>{shown}{reading(manual)}</>, { lastKnown: state.lastKnown })
    }
  }
}

/** The segment beside a rule's Exit, one width on every rule so the Exits end at one edge: a phone's, then a wider screen's. */
const SEGMENT = "h-7 w-[5.75rem] shrink-0 justify-end gap-1.5 px-2 font-normal sm:w-[9rem]"
/** A read-only segment: muted ground and no hover, apart from the controls beside it. */
const READ_ONLY = "bg-muted/50 dark:bg-muted/30"
/** A segment's ping: the typical and tail figures, or, `p50Only` while a manual pick's timer stands beside it, the typical one alone. */
const ping = ({ pingP50Ms: p50, pingP95Ms: p95 }: ServerView["health"], p50Only = false) =>
  (p50Only ? <span className="truncate">{ms(p50)}</span>
    : p50 === null || p95 === null ? <Quiet>—</Quiet> : <span className="truncate"><PingFigures p50={p50} p95={p95} p95ClassName="max-sm:hidden" /></span>)

/** The segment `exitSegment` names, at the end of a rule's Exit in its button group. A live pool's opens its servers, unless the
 * page holds changes, when it says to save or discard first. An owner with no servers opens its page, as All servers can't, and a
 * pool with servers and none up says Offline, read-only. One
 * server's is read-only: its ping and stability, whose card says more, or Offline. */
export function RouteSegment({ segment, route, menuKey, keyOf, view, servers }: {
  segment: ExitSegment; route: Route | null; menuKey: string; keyOf?: (usage: OwnerUsage) => string; view: View; servers: Servers
}) {
  const now = useNow()
  switch (segment.kind) {
    case "none": return null
    case "noServers": {
      const to = routeOf(segment.exit)
      if (!to) return <ButtonGroupText className={cn(SEGMENT, READ_ONLY, "text-destructive")}>No servers</ButtonGroupText>
      return (
        <Button asChild variant="outline" className={cn(SEGMENT, "text-destructive hover:text-destructive")}>
          <Link to={to} title={`No servers: open ${exitWords(segment.exit, view.groups, view.sources, servers)}`}>No servers<ChevronRightIcon aria-hidden /></Link>
        </Button>
      )
    }
    case "offline": return <ButtonGroupText className={cn(SEGMENT, READ_ONLY, "text-destructive")}>Offline</ButtonGroupText>
    case "poolChecking":
      return <ButtonGroupText role="status" aria-label="Checking servers…" title="Checking servers…" className={cn(SEGMENT, READ_ONLY)}><Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5" /></ButtonGroupText>
    case "server": {
      if (segment.line.kind === "failed") return <ButtonGroupText className={cn(SEGMENT, READ_ONLY, "text-destructive")}>Offline</ButtonGroupText>
      const { server } = segment.line
      const stability = stabilityOf(server.health, now)
      return (
        <ButtonGroupText asChild className={cn(SEGMENT, READ_ONLY, "flex-row items-center tabular-nums")}>
          <Fact lines={() => cardLines(stability)} label={`${server.label}: ${pingPair(server.health)}. ${stability.heard}`} side="left">
            {ping(server.health)}
            <StabilityMark stability={stability} />
          </Fact>
        </ButtonGroupText>
      )
    }
    case "pool": {
      const owner = route && ownerOf(route.exit, view)
      if (!owner) return null
      const { line } = segment
      const shows = line.kind === "on" ? `${line.server.label} · ${pingPair(line.server.health)}` : line.kind === "switching" ? line.switching.words : line.reason
      const content = (manual: boolean) => line.kind === "on" ? <><Flag code={line.server.country.code} />{ping(line.server.health, manual)}</>
        : line.kind === "switching" ? line.switching.server && <Flag code={line.switching.server.country.code} className="opacity-50" />
        : <span className="text-destructive truncate">{line.reason}</span>
      if (segment.locked) {
        const held = heldPick(owner.view.preferred, now)
        return (
          <Button type="button" variant="outline" aria-disabled title="Save or discard changes to switch servers" aria-label={`${shows}. Save or discard changes to switch servers`}
            className={cn(SEGMENT, "bg-background hover:bg-background dark:bg-background dark:hover:bg-background tabular-nums")}>
            {content(Boolean(held))}
            {held && <TimerIcon aria-hidden className="text-foreground size-3.5" />}
            <ChevronDownIcon aria-hidden className="text-muted-foreground size-3.5" />
          </Button>
        )
      }
      return (
        <SwitchLine look="segment" className={SEGMENT} menuKey={menuKey} keyOf={keyOf} owner={owner} slots={view.slots} splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} servers={servers} sources={view.sources}
          shows={shows} lastKnown={line.kind === "on" && line.lastKnown} moving={line.kind === "switching"} align="end">
          {(manual) => content(manual !== null)}
        </SwitchLine>
      )
    }
  }
}

/** A button whose write is out: the spinner before its word, and no press. */
export function ActionButton({ pending, disabled = pending, onClick, children }: { pending: boolean; disabled?: boolean; onClick: () => void; children: string }) {
  return (
    <Button size="sm" variant="outline" disabled={disabled} aria-busy={pending || undefined} onClick={onClick}>
      {pending && <Spinner role={undefined} aria-label={undefined} aria-hidden />}{children}
    </Button>
  )
}
