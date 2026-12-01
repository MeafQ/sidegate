/* The inspector beside a page of rule lists or a split route: the pane of the list or the source it shows, which reads and acts;
 * what it edits opens in a dialog.
 *
 * Slots: on a narrow page its back bar; then the pane, framed in `Section`s. `@container/pane` names the pane's own width for what
 * is in it. A split route with no list to show holds a quiet placeholder with New rule list.
 * Variant predicate: docked beside the page from `@dock` (60rem of the page's content), else pushed over the page while `?inspect=`
 * names something. A page with nothing to inspect (`inspector` null) is one column, with no track kept for it. Rule lists turns it
 * round (`ListDetailLayout`): its outline is the narrow column and the inspector the wide one, side by side from `@row` (40rem).
 * Worst-case fit: docked, 22rem wide at 60rem of content and 25rem from 66rem, the screen tall, scrolling inside itself; beside an
 * outline, what is left of 40rem past its 15rem, scrolling with the page.
 * The row the inspector shows, in the page beside it, takes `shownRow`: its tint and its left edge in the primary ink. */
import { useEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from "react"
import { Link, useNavigate } from "react-router"
import { ChevronLeftIcon, ListPlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { LinkWords, TextLink } from "@/components/card"
import { ListPane, SourcePane } from "@/components/list-pane"
import type { DraftRule } from "@/components/pipeline-card"
import { Quiet, SlotDot } from "@/components/status"
import { exitWords, revealing, splitRouteAt } from "@/lib/slots"
import { docked, inspecting, type Beside, type Inspect } from "@/lib/inspect"
import { focusBack, focusLost, focusQuietly } from "@/lib/focus"
import type { InsertedRule } from "@/lib/rule-profile"
import { entriesOf, libraryOrder, listTrouble, ruleTrouble, shortName, sourceOf, sourceTrouble } from "@/lib/rule-sources"
import type { LeafExit, RuleListId, RuleListView, RuleSourceId, ServerExit, ServerView, SlotView, SplitRouteView, View } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** What the inspector knows of the split route it stands beside: its draft, the clients on it, and the presses that change its
 * rules from the inspector and from Add rule list. Null on Rule lists. */
export type RouteContext = {
  readonly name: string
  readonly path: string
  /** The stored split route, null for a new one's draft. */
  readonly splitRoute: SplitRouteView | null
  readonly rules: readonly DraftRule[]
  /** The list of the rule Add rule list was asked from, which that rule may take again. */
  readonly asking: RuleListId | null
  readonly defaultExit: LeafExit | null
  /** The VPN Clients UniFi has on this route now, whose connections a Save interrupts. */
  readonly clients: readonly SlotView[]
  readonly locked: boolean
  /** How many rules an import may add: what the cap leaves, with the empty rule it fills. */
  readonly room: number
  /** The route already has rules of its own, so an import keeps its Everything else unless asked. */
  readonly populated: boolean
  readonly removeRuleOf: (list: RuleListId) => void
  readonly pickAnother: (list: RuleListId) => void
  /** A list made or picked in Add rule list: it fills the rule it was asked for, or a new rule. */
  readonly added: (list: RuleListId) => void
  /** A profile's lists as rules, after the rule it was asked for, with `proxy` the Exit of its proxied ones, and Everything else
   * set to `to` unless it is null. The count inserted, or null when they don't fit. The route says what it inserted, with Undo. */
  readonly insert: (made: readonly InsertedRule[], proxy: ServerExit | null, to: LeafExit | null) => number | null
}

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
        {title && <h3 className="text-muted-foreground text-xs font-medium">{title}</h3>}
        {aside && <span className="flex shrink-0 items-center gap-1.5">{aside}</span>}
      </div>
    )}
    {children}
  </section>
)

/** The first list a route's rules have in trouble, else its first rule's, else nothing. */
export function routeDefault(rules: readonly DraftRule[], view: View): Inspect | null {
  const lists = rules.flatMap((r) => (r.list === null ? [] : view.ruleLists.filter((l) => l.id === r.list)))
  const troubled = lists.find((l) => ruleTrouble(l, sourceOf(l, view.ruleSources)) !== null || listTrouble(l, sourceOf(l, view.ruleSources)) !== null)
  const first = troubled ?? lists[0]
  return first ? { kind: "list", id: first.id } : null
}

/** What Rule lists shows by default, walking its entries in the order the page draws them, a header before its lists: the first
 * in red trouble, else the first in amber, else the first entry, else nothing. The sidebar's mark ranks them alike. */
export function libraryDefault(view: View): Inspect | null {
  const { plain, groups } = libraryOrder(entriesOf(view.ruleSources, view.ruleLists))
  const walked: { inspect: Inspect; tone: "bad" | "warn" | null }[] = [
    ...plain.map((e) => ({ inspect: { kind: "list", id: e.list.id } as Inspect, tone: listTrouble(e.list, e.kind === "single" ? e.source : null)?.tone ?? null })),
    ...groups.flatMap((e) => [
      { inspect: { kind: "source", id: e.source.id } as Inspect, tone: sourceTrouble(e.source)?.tone ?? null },
      ...e.lists.map((l) => ({ inspect: { kind: "list", id: l.id } as Inspect, tone: listTrouble(l, e.source, true)?.tone ?? null })),
    ]),
  ]
  const first = walked.find((w) => w.tone === "bad") ?? walked.find((w) => w.tone === "warn") ?? walked[0]
  return first?.inspect ?? null
}

/** Whether what `inspect` names is still in the view. */
export const stands = (inspect: Inspect, view: View) =>
  inspect.kind === "list" ? view.ruleLists.some((l) => l.id === inspect.id) : view.ruleSources.some((s) => s.id === inspect.id)

/** The page's two columns from `@dock`: the page up to 48rem, the inspector 22rem at 60rem of content, growing to 25rem by 66rem.
 * A page's skeleton takes them too, so nothing jumps as it loads. */
export const DOCK_GRID = "@dock/main:grid @dock/main:grid-cols-[minmax(0,48rem)_clamp(22rem,calc(100%-41rem),25rem)] @dock/main:items-start @dock/main:gap-4"

/** The page beside its inspector: two columns once the page is 60rem wide, the page up to 48rem and the inspector from 22rem to
 * 25rem, docked on the right as the page scrolls. Narrower, the inspector is a page of its own pushed over the page while `?inspect=`
 * names something: the page stays drawn, hidden, so a split route's draft and its focus survive the push. With no inspector, the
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

/** Rule lists' two columns from `@row`: its outline 15rem to 18rem, 30% of the page between, and the inspector the rest. A page's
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

/** Keeps the keys in the inspector as what had them goes: a pane that swaps for another. They go to the pane's heading, its rename
 * or else the heading itself, only while they are on nothing, so a press elsewhere keeps its own focus. */
function useFocusStays(box: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const el = box.current
    if (!el) return
    let last: HTMLElement | null = null
    const heard = (e: FocusEvent) => { last = e.target instanceof HTMLElement && el.contains(e.target) ? e.target : null }
    const check = () => {
      if (last === null || last.isConnected || !focusLost()) return
      last = null
      const control = el.querySelector<HTMLElement>("[data-slot=inspector-heading] :is(button, input)")
      const heading = el.querySelector<HTMLElement>("h2")
      if (control) control.focus({ preventScroll: true })
      else if (heading) focusQuietly(heading)
    }
    const watch = new MutationObserver(check)
    watch.observe(el, { childList: true, subtree: true })
    document.addEventListener("focusin", heard)
    return () => { watch.disconnect(); document.removeEventListener("focusin", heard) }
  }, [box])
}

/** A layer open over the page, which takes Escape itself: a dialog, a menu, a list's options, a card. */
const LAYER = "[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [data-radix-popper-content-wrapper]"
/** A control that takes Escape itself, as a name being typed drops what was typed. */
const EDITABLE = "input, textarea, select, [contenteditable=true]"

/** Escape on the inspector pushed over the page is its back bar, as Back is: it closes and the row it was pushed from takes the keys
 * again. A layer over it, or a field, takes Escape first. */
function useEscapeBack(pushed: boolean, onBack: () => void, beside: Beside) {
  const latest = useRef(onBack)
  useEffect(() => { latest.current = onBack })
  useEffect(() => {
    if (!pushed) return
    const heard = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || docked(beside) || document.querySelector(LAYER)) return
      if (e.target instanceof Element && e.target.closest(EDITABLE)) return
      e.preventDefault()
      latest.current()
    }
    document.addEventListener("keydown", heard)
    return () => document.removeEventListener("keydown", heard)
  }, [pushed, beside])
}

/** A split route's inspector with no list to show yet: what goes there, and New rule list. */
function RoutePlaceholder({ onAdd }: { onAdd: () => void }) {
  return (
    <div data-slot="inspector-placeholder" className="flex flex-col items-start gap-2 px-3 py-4">
      <h2 className="text-sm font-semibold">No rule list yet</h2>
      <Quiet className="text-xs/relaxed">A rule list picked in a rule shows here. Make one from a URL or pasted entries.</Quiet>
      <Button size="sm" variant="outline" onClick={onAdd}><ListPlusIcon />New rule list</Button>
    </div>
  )
}

/** The docked inspector: on a phone its back bar first, then the pane of what it shows, or on a split route with no list a
 * placeholder, or what `children` is in place of a pane, as Rule lists' destination test. Pushed on a phone, its back bar takes
 * the focus, so no keyboard comes up; back, the row it was pushed from takes it again. `beside` is where it docks from. `onAdd`
 * opens Add rule list, into a bundle where it names one. */
export function ListInspector({ view, inspect, route, pushed, backLabel, servers, beside = "dock", children, onSelect, onBack, onAdd }: {
  view: View; inspect: Inspect | null; route: RouteContext | null; pushed: boolean; backLabel: string
  servers: Map<ServerView["id"], ServerView>; beside?: Beside; children?: ReactNode
  onSelect: (next: Inspect) => void; onBack: () => void; onAdd: (into: RuleSourceId | null) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  /* A push takes the focus into the inspector, where the page under it is hidden; its end gives it back to what pushed it. */
  const wasPushed = useRef(pushed)
  useEffect(() => {
    const narrow = box.current !== null && !docked(beside)
    if (pushed && !wasPushed.current && narrow) {
      /* A tap on a row's free ground leaves the keys on the body: the row it chose stands for it, by its first control. */
      const at = document.activeElement
      const row = document.querySelector<HTMLElement>("[data-slot=inspected] [aria-current=true]")
      opener.current = at instanceof HTMLElement && at !== document.body ? at : row?.matches("a, button") ? row : row?.querySelector<HTMLElement>("a, button") ?? null
      box.current?.querySelector<HTMLElement>("[data-back]")?.focus({ preventScroll: true })
    }
    if (!pushed && wasPushed.current) {
      /* Pushed by its address alone, nothing pushed it: the page's heading takes the keys, never the body. */
      if (opener.current?.isConnected) focusBack(opener.current, { preventScroll: true })
      else if (focusLost()) { const heading = document.querySelector<HTMLElement>("[data-slot=main] h1"); if (heading) focusQuietly(heading) }
    }
    wasPushed.current = pushed
  }, [pushed, beside])
  useFocusStays(box)
  useEscapeBack(pushed, onBack, beside)
  const list = inspect?.kind === "list" ? view.ruleLists.find((l) => l.id === inspect.id) : undefined
  const source = inspect?.kind === "source" ? view.ruleSources.find((s) => s.id === inspect.id) : undefined
  return (
    <div ref={box} data-inspect={children ? "test" : inspect === null ? "" : inspect.kind === "source" ? `source:${inspect.id}` : inspect.id}
      className="bg-card text-card-foreground @container/pane flex min-w-0 flex-col rounded-lg border">
      <div className={cn("flex items-center border-b px-1 py-1", beside === "row" ? "@row/main:hidden" : "@dock/main:hidden")}>
        <Button data-back variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground min-w-0 font-normal" onClick={onBack}>
          <ChevronLeftIcon aria-hidden /><span className="truncate">{backLabel}</span>
        </Button>
      </div>
      {children ?? (list ? <ListPane key={list.id} list={list} view={view} route={route} servers={servers} onSelect={onSelect} />
        : source ? <SourcePane key={source.id} source={source} view={view} servers={servers} onSelect={onSelect} onAdd={onAdd} />
        : <RoutePlaceholder onAdd={() => onAdd(null)} />)}
    </div>
  )
}

/** The slots on `sr` now, and those that come back to it once a timed switch ends. */
export function clientsOn(sr: Pick<SplitRouteView, "id">, slots: readonly SlotView[]) {
  const on = (exit: SlotView["exit"] | undefined) => exit?.kind === "split" && exit.split === sr.id
  return [...slots.filter((s) => on(s.exit)).map((slot) => ({ slot, reverts: false })), ...slots.filter((s) => on(s.revert?.exit)).map((slot) => ({ slot, reverts: true }))]
}

/** The VPN Clients a Save of these lists interrupts: those UniFi has now on a route with a rule on one of them. */
export function presentClients(lists: readonly Pick<RuleListView, "usedBy">[], view: View): SlotView[] {
  const routes = new Set(lists.flatMap((l) => l.usedBy.flatMap((u) => (u.kind === "split" ? [u.split] : []))))
  return view.slots.filter((s) => s.exit.kind === "split" && routes.has(s.exit.split) && s.unifi.client === "present")
}

/** Every split route with a rule on the lists, by its rules' numbers and Exits, and once the VPN Clients on it now or coming back to
 * it. Over more than one list, each rule names its list by its own part. A route's name opens it on this list, its inspector showing
 * it. Each part but the last ends in its dot, so a line that wraps never starts with one. */
export function UsedBy({ lists, view, servers, focus }: { lists: readonly RuleListView[]; view: View; servers: Map<ServerView["id"], ServerView>; focus: RuleListId | null }) {
  const navigate = useNavigate()
  /* On a phone the route opens as it is, its rules in sight, rather than under its inspector pushed over it again. */
  const openRoute = (e: MouseEvent, sr: SplitRouteView) => {
    if (docked("dock") || e.metaKey || e.ctrlKey || e.shiftKey) return
    e.preventDefault()
    void navigate(splitRouteAt(sr.id), { state: { inApp: true } })
  }
  const routes = view.splitRoutes.flatMap((sr) => {
    const rules = sr.rules.flatMap((rule, i) => {
      const list = lists.find((l) => l.id === rule.list)
      return list ? [{ rule, list, n: i + 1 }] : []
    })
    return rules.length > 0 ? [{ sr, rules }] : []
  })
  if (routes.length === 0) return <Quiet className="text-xs">No split route uses {lists.length === 1 ? "this list" : "these lists"} yet</Quiet>
  const many = lists.length > 1
  return (
    <ul className="flex flex-col gap-2">
      {routes.map(({ sr, rules }) => {
        const clients = clientsOn(sr, view.slots)
        return (
          <li key={sr.id} data-slot="used-by-route" className="flex min-w-0 flex-col gap-1 text-xs">
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <TextLink asChild className="font-medium">
                  <Link to={inspecting(splitRouteAt(sr.id), focus ?? rules[0].rule.list)} state={{ inApp: true }} onClick={(e) => openRoute(e, sr)}><LinkWords>{sr.name}</LinkWords></Link>
                </TextLink>
                <span aria-hidden className="text-muted-foreground">·</span>
              </span>
              {rules.map(({ rule, list, n }, i) => (
                <Quiet key={rule.id} className="inline-flex min-h-6 items-center gap-1.5">
                  {many ? `rule ${n} (${shortName(list, sourceOf(list, view.ruleSources))})` : `rule ${n} of ${sr.rules.length}`} → {exitWords(rule.exit, view.groups, view.sources, servers)}
                  {i < rules.length - 1 && <span aria-hidden>·</span>}
                </Quiet>
              ))}
            </span>
            {clients.length > 0 && (
              <span className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-1.5">
                {clients.map(({ slot, reverts }, i) => (
                  <span key={slot.id} className="inline-flex items-center gap-1.5">
                    <TextLink asChild className="gap-1.5">
                      <Link to="/" state={revealing(slot.id)} title={reverts ? `${slot.name} reverts to ${sr.name} after its timed switch` : undefined}>
                        <SlotDot slot={slot} servers={servers} />
                        <LinkWords>{slot.name}</LinkWords>
                        {reverts && <Quiet>(reverts)</Quiet>}
                      </Link>
                    </TextLink>
                    {i < clients.length - 1 && <span aria-hidden>·</span>}
                  </span>
                ))}
              </span>
            )}
          </li>
        )
      })}
    </ul>
  )
}
