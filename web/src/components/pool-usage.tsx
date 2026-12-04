import { Link } from "react-router"
import { SplitIcon } from "lucide-react"
import { InlineItem, InlineLinks, LinkWords, TextLink } from "@/components/card"
import { SlotDot } from "@/components/status"
import { revealing, routeAt, sameExit, type OwnerExit } from "@/lib/slots"
import type { ServerView, View } from "@/lib/schema"

/** The line under a pool's heading, a group's, a source's or All servers': what takes it, as a route's Used by says it. What
 * takes it is every client on it, then every client whose timed switch returns to it, then every route with a rule or
 * Everything else on it, each leading to where it is set. Nothing while none takes it. Under a finger its lines stand 44px apart,
 * and it stands clear of the heading's own hit areas above it, as a route's does (`ClientLinks`). */
export function PoolUsage({ exit, view, servers }: { exit: OwnerExit; view: View; servers: Map<ServerView["id"], ServerView> }) {
  const clients = [
    ...view.slots.filter((slot) => sameExit(slot.exit, exit)).map((slot) => ({ slot, reverts: false })),
    ...view.slots.filter((slot) => slot.revert !== null && sameExit(slot.revert.exit, exit)).map((slot) => ({ slot, reverts: true })),
  ]
  const splits = view.routes.filter((route) => sameExit(route.default, exit) || route.rules.some((rule) => sameExit(rule.exit, exit)))
  if (clients.length === 0 && splits.length === 0) return null
  /* "Used by" stands before the run, so no dot falls before or after it; the run's own dots stand between names alone. */
  return (
    <div data-slot="pool-usage" className="flex min-w-0">
      <div data-slot="used-by" className="text-muted-foreground flex min-w-0 flex-1 items-start gap-x-2">
        <span className="flex min-h-6 shrink-0 items-center">Used by</span>
        <InlineLinks className="flex-1">
          {clients.map(({ slot, reverts }) => (
            <InlineItem key={`${slot.id}:${reverts}`}>
              <TextLink asChild className="gap-1.5">
                <Link to="/" state={revealing(slot.id)} title={reverts ? `${slot.name} reverts to this after its timed switch` : undefined}>
                  <SlotDot slot={slot} servers={servers} />
                  <LinkWords>{slot.name}</LinkWords>
                </Link>
              </TextLink>
              {reverts && <span className="ml-1.5">(reverts)</span>}
            </InlineItem>
          ))}
          {splits.map((route) => (
            <InlineItem key={route.id}>
              <TextLink asChild className="gap-1.5">
                <Link to={routeAt(route.id)} state={{ inApp: true }}>
                  <SplitIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                  <LinkWords>{route.name}</LinkWords>
                </Link>
              </TextLink>
            </InlineItem>
          ))}
        </InlineLinks>
      </div>
    </div>
  )
}
