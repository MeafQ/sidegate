import { useEffect, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { exitTroubles, useStandings } from "@/components/nav"
import { failureOf, type Read } from "@/components/page"
import { ServerName } from "@/components/server"
import { pressedServer, SwitchLine } from "@/components/switch-menu"
import { Fact } from "@/components/card"
import { LAST_KNOWN, Pending, Quiet, Toned } from "@/components/status"
import { actions } from "@/lib/api"
import { clock, ms } from "@/lib/format"
import { pingPair } from "@/lib/health"
import type { Exit, ServerView, View } from "@/lib/schema"
import { useControls } from "@/lib/use-write"
import { ownerOf, type OwnerUsage, type Route, type RouteFacts, type RouteLine } from "@/lib/slots"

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

/** Where a refused Exit is fixed, when it has a page: a group's or a source's tab. */
export const routeOf = (exit: Exit): string | undefined => (exit.kind === "group" ? `/groups/${exit.group}` : exit.kind === "source" ? `/sources/${exit.source}` : undefined)

/** What a route's line reads beside the route. `picking`: an Exit pick of it is out. */
export function useRouteFacts(view: View, servers: Servers, list: Read<unknown>): (route: Route, picking?: boolean) => RouteFacts {
  const controls = useControls()
  const { standings } = useStandings()
  return (route, picking = false) => {
    const owner = ownerOf(route.exit, view)
    return {
      picking, pressed: owner && pressedServer(controls.shown(actions.switchTo(owner.exit))), groups: view.groups, sources: view.sources, servers,
      list: failureOf(list) ? "failed" : list.state, ownerTroubles: exitTroubles(route.exit, standings, view.builtIns, servers),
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
 * daemon chose. On a group, a source or All servers the line opens the owner's servers, a closed route's included, and is Switching
 * to while it moves: one control from a press to its landing. */
export function RouteState({ route, line: state, menuKey, keyOf, view, servers, list, align, factSide, isRule = false }: {
  route: Route; line: RouteLine; menuKey: string; keyOf?: (usage: OwnerUsage) => string; view: View; servers: Servers; list: Read<unknown>
  align?: "start" | "end"; factSide?: "left" | "right"; isRule?: boolean
}) {
  const owner = ownerOf(route.exit, view)
  const line = (shows: string, words: ReactNode, { lastKnown = false, moving = false } = {}) => (owner
    ? <SwitchLine route={route} menuKey={menuKey} keyOf={keyOf} owner={owner} slots={view.slots} ruleLists={view.ruleLists} servers={servers} sources={view.sources} shows={shows} lastKnown={lastKnown} moving={moving} align={align} factSide={factSide}>{words}</SwitchLine>
    : words)
  switch (state.kind) {
    case "picking": return <Pending words="Switching…" />
    case "switching": {
      const { server, words } = state.switching
      const value = server && <ServerName id={server.id} servers={servers} sources={view.sources} withProvider={false} />
      if (!owner) return <Pending words={words} value={value} />
      return line(words, value ? <Quiet className="flex min-w-0 flex-1 items-center gap-1"><span className="shrink-0">via</span>{value}</Quiet> : <Skeleton data-slot="pending-value" className="h-2 w-3/5 rounded-full motion-reduce:animate-none" />, { moving: true })
    }
    case "checking": return <Pending words="Checking servers…" />
    case "ownerEmpty": {
      const to = routeOf(state.exit)
      return (
        <>
          {isRule && <span className="bg-destructive size-2 shrink-0 rounded-full" aria-hidden />}
          <Toned tone="bad" className="min-w-0 flex-1 truncate">{isRule ? "No servers · traffic blocked" : "No servers"}</Toned>
          {to && <Button asChild size="sm" variant="outline"><Link to={to}>Open</Link></Button>}
        </>
      )
    }
    case "failed": {
      const text = isRule ? `${state.reason} · traffic blocked` : state.reason
      return line(text, <>{isRule && <span className="bg-destructive size-2 shrink-0 rounded-full" aria-hidden />}<span className="text-destructive truncate">{text}</span></>)
    }
    case "readingServer": return <Pending words="Loading servers…" />
    case "serverUnread": return <ServerName id={state.server} servers={servers} sources={view.sources} list={list} />
    case "unplaced": return <Quiet>{route.exit.kind === "direct" ? "Direct to WAN" : route.exit.kind === "block" ? "Traffic dropped" : "—"}</Quiet>
    case "on": {
      const { label } = state.server
      const reading = <Quiet title={route.leavingBy ? undefined : pingTitle(state.server)} className="whitespace-nowrap tabular-nums">{readingOf(route, state.server)}</Quiet>
      /* The Exit above already names the server, its flag with it. */
      if (route.exit.kind === "server") return <>{state.lastKnown ? <LastActive label={label} /> : <Quiet>No failover</Quiet>}<span className="ml-auto">{reading}</span></>
      const name = <ServerName id={state.server.id} servers={servers} sources={view.sources} withProvider={false} />
      /* A server no pass vouches for now keeps its place in the muted ink, and its card says what it is. On an owner the line is the
       * menu's button, which carries the card itself. */
      const shown = !state.lastKnown ? <span className="flex min-w-0 flex-1 items-center gap-1" title={label}><Quiet className="shrink-0">via</Quiet>{name}</span>
        : owner ? <Quiet className="flex min-w-0 flex-1 items-center gap-1"><span>via</span>{name}</Quiet>
        : <Fact lines={[{ name: LAST_KNOWN, words: label }]} label={`${LAST_KNOWN}: ${label}`} className="min-h-6 min-w-0 flex-1 flex-row items-center"><Quiet className="flex min-w-0 items-center gap-1"><span>via</span>{name}</Quiet></Fact>
      return line(label, <>{shown}{reading}</>, { lastKnown: state.lastKnown })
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
