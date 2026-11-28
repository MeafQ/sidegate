import { Link } from "react-router"
import { SplitIcon } from "lucide-react"
import { SlotDot } from "@/components/status"
import { revealing, sameExit, splitRouteAt, type OwnerExit } from "@/lib/slots"
import type { ServerView, View } from "@/lib/schema"

const LINK = "group/link text-foreground inline-flex min-h-6 items-center gap-1.5"
const UNDERLINED = "decoration-foreground/50 group-hover/link:decoration-foreground pb-0.5 underline underline-offset-2"

/** The line under a pool's heading, a group's, a source's or All servers': what takes it, as a split route's Used by says it. What
 * takes it is every client on it, then every client whose timed switch returns to it, then every split route with a rule or
 * Everything else on it, each leading to where it is set. Nothing while none takes it. */
export function PoolUsage({ exit, view, servers }: { exit: OwnerExit; view: View; servers: Map<ServerView["id"], ServerView> }) {
  const clients = [
    ...view.slots.filter((slot) => sameExit(slot.exit, exit)).map((slot) => ({ slot, reverts: false })),
    ...view.slots.filter((slot) => slot.revert !== null && sameExit(slot.revert.exit, exit)).map((slot) => ({ slot, reverts: true })),
  ]
  const splits = view.splitRoutes.filter((route) => sameExit(route.default, exit) || route.rules.some((rule) => sameExit(rule.exit, exit)))
  if (clients.length === 0 && splits.length === 0) return null
  /* Each name but the last ends in its dot, so a line that wraps never starts with one. */
  const count = clients.length + splits.length
  const dot = (i: number) => i < count - 1 && <span aria-hidden>·</span>
  return (
    <div data-slot="pool-usage" className="flex min-w-0">
      <div data-slot="used-by" className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span>Used by</span>
        {clients.map(({ slot, reverts }, i) => (
          <span key={`${slot.id}:${reverts}`} className="inline-flex items-center gap-1.5">
            <Link to="/" state={revealing(slot.id)} className={LINK} title={reverts ? `${slot.name} reverts to this after its timed switch` : undefined}>
              <SlotDot slot={slot} servers={servers} />
              <span className={UNDERLINED}>{slot.name}</span>
            </Link>
            {reverts && <span>(reverts)</span>}
            {dot(i)}
          </span>
        ))}
        {splits.map((route, i) => (
          <span key={route.id} className="inline-flex items-center gap-1.5">
            <Link to={splitRouteAt(route.id)} state={{ inApp: true }} className={LINK}>
              <SplitIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
              <span className={UNDERLINED}>{route.name}</span>
            </Link>
            {dot(clients.length + i)}
          </span>
        ))}
      </div>
    </div>
  )
}
