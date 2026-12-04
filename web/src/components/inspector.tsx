/* The inspector beside a page, or a page's outline beside its inspector, and the row the inspector shows.
 *
 * Variant predicate: docked beside the page from `@dock` (60rem of the page's content), else pushed over the page while it shows
 * something. A page with nothing to inspect (`inspector` null) is one column, with no track kept for it. `ListDetailLayout` turns it
 * round: an outline is the narrow column and the inspector the wide one, side by side from `@row` (40rem).
 * Worst-case fit: docked, 22rem wide at 60rem of content and 25rem from 66rem, the screen tall, scrolling inside itself; beside an
 * outline, what is left of 40rem past its 15rem, scrolling with the page.
 * The row the inspector shows, in the page beside it, takes `shownRow`: its tint and its left edge in the primary ink. */
import type { ReactNode } from "react"
import { Link } from "react-router"
import { InlineItem, InlineLinks, LinkWords, TextLink } from "@/components/card"
import { SlotDot } from "@/components/status"
import { revealing } from "@/lib/slots"
import type { MatchSourceView, RouteView, ServerView, SlotView, View } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** Where an inspector stands beside its page from: `dock` (60rem of the page's content) or `row` (40rem), beside an outline. */
export type Beside = "dock" | "row"

/** How a row stands to the inspector: what it shows because it was asked, what it shows docked by default, or neither. */
export type Shown = "asked" | "docked" | null

/** The row the inspector shows, its left edge drawn in the primary ink. */
const SHOWN = "bg-muted shadow-[inset_3px_0_0_0_var(--color-primary)] dark:bg-muted/60"
/** The row the docked inspector shows by default, nothing having asked: drawn only where the inspector stands beside the page, from
 * `@dock` or, beside an outline, from `@row`. */
const SHOWN_DOCKED: Record<Beside, string> = {
  dock: "@dock/main:bg-muted @dock/main:shadow-[inset_3px_0_0_0_var(--color-primary)] @dock/main:dark:bg-muted/60",
  row: "@row/main:bg-muted @row/main:shadow-[inset_3px_0_0_0_var(--color-primary)] @row/main:dark:bg-muted/60",
}

/** The marks of a row the inspector shows: `data-selected`, `aria-current` once asked, which Back gives the keys again, and its
 * tint. A caller with classes of its own puts `className` among them. */
export const shownRow = (shown: Shown, at: Beside = "dock") => ({
  "data-selected": shown ?? undefined,
  "aria-current": shown === "asked" || undefined,
  className: shown === "asked" ? SHOWN : shown === "docked" ? SHOWN_DOCKED[at] : undefined,
})

/** The inspector's own frame: a section's title and what it holds, parted from the one above by a hairline, which stands 12px under
 * a pane's trouble. */
export const Section = ({ title, aside, children, className }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) => (
  <section className={cn("flex min-w-0 flex-col gap-2 border-t px-3 py-3 first:border-t-0 [[data-slot=trouble]+&]:mt-3", className)}>
    {(title || aside) && (
      <div className="flex min-h-6 items-center justify-between gap-2">
        {title && <h3 className="text-muted-foreground text-xs pointer-coarse:text-sm font-medium">{title}</h3>}
        {aside && <span className="flex shrink-0 items-center gap-1.5">{aside}</span>}
      </div>
    )}
    {children}
  </section>
)

/** The page's two columns from `@dock`: the page up to 48rem, the inspector 22rem at 60rem of content, growing to 25rem by 66rem.
 * A page's skeleton takes them too, so nothing jumps as it loads. */
export const DOCK_GRID = "@dock/main:grid @dock/main:grid-cols-[minmax(0,48rem)_clamp(22rem,calc(100%-41rem),25rem)] @dock/main:items-start @dock/main:gap-4"

/** The page beside its inspector: two columns once the page is 60rem wide, the page up to 48rem and the inspector from 22rem to
 * 25rem, docked on the right as the page scrolls. Narrower, the inspector is a page of its own pushed over the page while `?inspect=`
 * names something: the page stays drawn, hidden, so a draft and its focus survive the push. With no inspector, the
 * page alone. */
export function InspectorLayout({ inspecting: pushed, main, inspector }: { inspecting: boolean; main: ReactNode; inspector: ReactNode | null }) {
  if (inspector === null) return <div data-slot="inspected" className="min-w-0">{main}</div>
  return (
    <div className={DOCK_GRID}>
      <div data-slot="inspected" className={cn("min-w-0", pushed && "@max-dock/main:hidden")}>{main}</div>
      <aside aria-label="List inspector" data-slot="inspector"
        className={cn("min-w-0 @dock/main:sticky @dock/main:top-0 @dock/main:max-h-[calc(100svh-6.5rem)] @dock/main:overflow-y-auto @dock/main:overscroll-contain", !pushed && "@max-dock/main:hidden")}>
        {inspector}
      </aside>
    </div>
  )
}

/** An outline's two columns from `@row`: its outline 15rem to 18rem, 30% of the page between, and the inspector the rest. A page's
 * skeleton takes them too, so nothing jumps as it loads. */
export const LIST_DETAIL_GRID = "@row/main:grid @row/main:grid-cols-[clamp(15rem,30%,18rem)_minmax(0,1fr)] @row/main:items-start @row/main:gap-4"

/** An outline beside the inspector it opens: two columns once the page is 40rem wide, the outline held at the top as the page
 * scrolls, scrolling inside itself, and the inspector the page's own scroll. Narrower, the outline alone, and the inspector a page of
 * its own pushed over it while it shows something (`inspecting`): the outline stays drawn, hidden, so its search and its focus
 * survive the push. Its margin is its padding's, so a focused control's ring stands inside its scroll. */
export function ListDetailLayout({ inspecting: pushed, outline, detail }: { inspecting: boolean; outline: ReactNode; detail: ReactNode }) {
  return (
    <div className={LIST_DETAIL_GRID}>
      <div data-slot="inspected"
        className={cn("min-w-0 @row/main:sticky @row/main:top-0 @row/main:-m-1 @row/main:max-h-[calc(100svh-6.5rem)] @row/main:overflow-y-auto @row/main:overscroll-contain @row/main:p-1", pushed && "@max-row/main:hidden")}>
        {outline}
      </div>
      <aside aria-label="List inspector" data-slot="inspector" className={cn("min-w-0", !pushed && "@max-row/main:hidden")}>{detail}</aside>
    </div>
  )
}

/** The slots on `route` now, and those that come back to it once a timed switch ends. */
export function clientsOn(route: Pick<RouteView, "id">, slots: readonly SlotView[]) {
  const on = (exit: SlotView["exit"] | undefined) => exit?.kind === "route" && exit.route === route.id
  return [...slots.filter((s) => on(s.exit)).map((slot) => ({ slot, reverts: false })), ...slots.filter((s) => on(s.revert?.exit)).map((slot) => ({ slot, reverts: true }))]
}

/** The line under a route's heading, as a pool's Used by says it: each client on the route, then each that returns to it once its
 * timed switch ends, opening it on the Dashboard, a `·` between names on one line and none at a line's end (`InlineLinks`). Under
 * a finger it stands clear of the heading's own hit areas above it. */
export function ClientLinks({ users, servers }: { users: readonly { slot: SlotView; reverts: boolean }[]; servers: Map<ServerView["id"], ServerView> }) {
  if (users.length === 0) return null
  return (
    <div data-slot="used-by" className="text-muted-foreground flex min-w-0 items-start gap-x-2 pointer-coarse:pt-3">
      <span className="flex min-h-6 shrink-0 items-center">Used by</span>
      <InlineLinks className="flex-1">
        {users.map(({ slot, reverts }) => (
          <InlineItem key={`${slot.id}:${reverts}`}>
            <TextLink asChild className="gap-1.5">
              <Link to="/" state={revealing(slot.id)} title={reverts ? `${slot.name} returns to this route after its timed switch` : undefined}>
                <SlotDot slot={slot} servers={servers} />
                <LinkWords>{slot.name}</LinkWords>
              </Link>
            </TextLink>
            {reverts && <span className="ml-1.5">(returns)</span>}
          </InlineItem>
        ))}
      </InlineLinks>
    </div>
  )
}

/** The VPN Clients a Save of these lists interrupts: those UniFi has now on a route with a rule on one of them. */
export function presentClients(lists: readonly Pick<MatchSourceView, "usedBy">[], view: View): SlotView[] {
  const routes = new Set(lists.flatMap((l) => l.usedBy.flatMap((u) => (u.kind === "route" ? [u.route] : []))))
  return view.slots.filter((s) => s.exit.kind === "route" && routes.has(s.exit.route) && s.unifi.client === "present")
}
