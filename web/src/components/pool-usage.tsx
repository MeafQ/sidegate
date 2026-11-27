import { Link } from "react-router"
import { SplitIcon } from "lucide-react"
import { SlotDot } from "@/components/status"
import { PoolSwitchControl } from "@/components/switch-menu"
import { sameExit, splitRouteAt, type OwnerExit } from "@/lib/slots"
import type { ServerView, View } from "@/lib/schema"

const LINK = "group/link text-foreground inline-flex items-center gap-1.5"
const UNDERLINED = "decoration-foreground/50 group-hover/link:decoration-foreground pb-0.5 underline underline-offset-2"

/** The line under a pool's heading, a group's, a source's or All servers': what takes it, as a split route's Used by says it, and at
 * its end its switch, the menu of its servers a tile's line opens, so the pool is switched where it is set. What takes it is every
 * client on it, then every client whose timed switch returns to it, then every split route with a rule or Everything else on it,
 * each leading to where it is set; any route the switch moves is one of these, or a client on one of those split routes. Nothing
 * while none takes it. */
export function PoolUsage({ exit, view, servers }: { exit: OwnerExit; view: View; servers: Map<ServerView["id"], ServerView> }) {
  const clients = [
    ...view.slots.filter((slot) => sameExit(slot.exit, exit)).map((slot) => ({ slot, reverts: false })),
    ...view.slots.filter((slot) => slot.revert !== null && sameExit(slot.revert.exit, exit)).map((slot) => ({ slot, reverts: true })),
  ]
  const splits = view.splitRoutes.filter((route) => sameExit(route.default, exit) || route.rules.some((rule) => sameExit(rule.exit, exit)))
  if (clients.length === 0 && splits.length === 0) return null
  const dot = (i: number) => i > 0 && <span aria-hidden>·</span>
  return (
    <div data-slot="pool-usage" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <div data-slot="used-by" className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span>Used by</span>
        {clients.map(({ slot, reverts }, i) => (
          <span key={`${slot.id}:${reverts}`} className="inline-flex items-center gap-1.5">
            {dot(i)}
            <Link to="/" className={LINK} title={reverts ? `${slot.name} reverts to this after its timed switch` : undefined}>
              <SlotDot slot={slot} servers={servers} />
              <span className={UNDERLINED}>{slot.name}</span>
            </Link>
            {reverts && <span>(reverts)</span>}
          </span>
        ))}
        {splits.map((route, i) => (
          <span key={route.id} className="inline-flex items-center gap-1.5">
            {dot(clients.length + i)}
            <Link to={splitRouteAt(route.id)} state={{ inApp: true }} className={LINK}>
              <SplitIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
              <span className={UNDERLINED}>{route.name}</span>
            </Link>
          </span>
        ))}
      </div>
      <span className="ml-auto flex max-w-full min-w-0 empty:hidden"><PoolSwitchControl exit={exit} view={view} servers={servers} /></span>
    </div>
  )
}
