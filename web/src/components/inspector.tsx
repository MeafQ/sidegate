/* The inspector beside a page of rule lists or a split route: the pane of the list, the source or the new list it shows.
 *
 * Slots: on a narrow page its back bar; the guard bar while a move waits on a draft ([Unsaved changes to …] [DraftActions] [×]);
 * then the pane, framed in `Section`s, its footer last. `@container/pane` names the pane's own width for what is in it.
 * Variant predicate: docked beside the page from `@dock` (68rem of the page's content), else pushed over the page while
 * `?inspect=` names something; the guard bar stands while a draft holds a move.
 * Worst-case fit: docked, 25rem wide and the screen tall, scrolling inside itself; a long name in the guard bar wraps anywhere, its
 * buttons going under it.
 * The row the inspector shows, in the page beside it, takes `shownRow`: its tint and its left edge in the primary ink. */
import { createContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { Link } from "react-router"
import { ChevronLeftIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { LinkWords, TextLink } from "@/components/card"
import { DraftActions, NoAnswerRetry } from "@/components/commit"
import { ListPane, SourcePane } from "@/components/list-pane"
import { NewListPane } from "@/components/new-list-pane"
import type { DraftRule } from "@/components/pipeline-card"
import { Quiet, SlotDot } from "@/components/status"
import { exitWords, revealing, splitRouteAt } from "@/lib/slots"
import { docked, HoldProvider, inspecting, NEW_LIST, type Inspect, type PageBlocker } from "@/lib/inspect"
import { fingerPointer, focusBack, focusLost, focusQuietly } from "@/lib/focus"
import type { InsertedRule } from "@/lib/rule-profile"
import { entriesOf, listTrouble, refreshTroubled, ruleTrouble, shortName, sourceOf } from "@/lib/rule-sources"
import type { LeafExit, RuleListId, RuleListView, RuleSourceId, ServerExit, ServerView, SlotView, SplitRouteView, View } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** What the inspector knows of the split route it stands beside: its draft, the clients on it, and the presses that change its
 * rules from the inspector. Null on Rule lists. */
export type RouteContext = {
  readonly name: string
  readonly path: string
  /** The stored split route, null for a new one's draft. */
  readonly splitRoute: SplitRouteView | null
  readonly rules: readonly DraftRule[]
  /** The list of the rule a new list's pane was asked from, which that rule may take again. */
  readonly asking: RuleListId | null
  readonly defaultExit: LeafExit | null
  /** The VPN Clients UniFi has on this route now, whose connections a Save interrupts. */
  readonly clients: readonly SlotView[]
  readonly locked: boolean
  /** How many rules a new list's import may add: what the cap leaves, with the empty rule it fills. */
  readonly room: number
  /** The route already has rules of its own, so an import keeps its Everything else unless asked. */
  readonly populated: boolean
  readonly removeRuleOf: (list: RuleListId) => void
  readonly pickAnother: (list: RuleListId) => void
  /** A list made in the inspector: it fills the rule it was asked for, or a new rule. */
  readonly added: (list: RuleListId) => void
  /** A profile's lists as rules, after the rule it was asked for, with `proxy` the Exit of its proxied ones, and Everything else
   * set to `to` unless it is null. The count inserted, or null when they don't fit. */
  readonly insert: (made: readonly InsertedRule[], proxy: ServerExit | null, to: LeafExit | null) => number | null
  readonly undoInsert: () => void
}

/** How a row stands to the inspector: what it shows because it was asked, what it shows docked by default, or neither. */
export type Shown = "asked" | "docked" | null

/** The row the inspector shows, its left edge drawn in the primary ink. */
const SHOWN = "bg-muted/45 shadow-[inset_3px_0_0_0_var(--color-primary)] dark:bg-muted/30"
/** The row the docked inspector shows by default, nothing having asked: drawn only where the inspector stands beside the page. */
const SHOWN_DOCKED = "@dock/main:bg-muted/45 @dock/main:shadow-[inset_3px_0_0_0_var(--color-primary)] @dock/main:dark:bg-muted/30"

/** The marks of a row the inspector shows: `data-selected`, `aria-current` once asked, which Back gives the keys again, and its
 * tint. A caller with classes of its own puts `className` among them. */
export const shownRow = (shown: Shown) => ({
  "data-selected": shown ?? undefined,
  "aria-current": shown === "asked" || undefined,
  className: shown === "asked" ? SHOWN : shown === "docked" ? SHOWN_DOCKED : undefined,
})

/** Whether the guard bar stands at the inspector's top with its own Discard and Save, so a pane's footer leaves them to it. */
export const GuardShown = createContext(false)

/** The inspector's own frame: a section's title and what it holds, parted from the one above by a hairline, which stands 12px under
 * a pane's trouble. */
export const Section = ({ title, aside, children, className }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) => (
  <section className={cn("flex min-w-0 flex-col gap-2 border-t px-3 py-3 first:border-t-0 [[data-slot=trouble]+&]:mt-3", className)}>
    {(title || aside) && (
      <div className="flex min-h-6 items-center justify-between gap-2">
        {title && <h3 className="text-muted-foreground text-xs font-medium">{title}</h3>}
        {aside}
      </div>
    )}
    {children}
  </section>
)

/** The first list a route's rules have in trouble, else its first rule's, else a new list's pane. */
export function routeDefault(rules: readonly DraftRule[], view: View): Inspect {
  const lists = rules.flatMap((r) => (r.list === null ? [] : view.ruleLists.filter((l) => l.id === r.list)))
  const troubled = lists.find((l) => ruleTrouble(l, sourceOf(l, view.ruleSources)) !== null || listTrouble(l, sourceOf(l, view.ruleSources)) !== null)
  const first = troubled ?? lists[0]
  return first ? { kind: "list", id: first.id } : NEW_LIST
}

/** The first entry of Rule lists in trouble, its list or its source, else the first entry, else a new list's pane. */
export function libraryDefault(view: View): Inspect {
  const entries = entriesOf(view.ruleSources, view.ruleLists)
  const of = (entry: (typeof entries)[number]): Inspect => (entry.kind === "group" ? { kind: "source", id: entry.source.id } : { kind: "list", id: entry.list.id })
  for (const entry of entries) {
    if (entry.kind === "group") {
      if (refreshTroubled(entry.source)) return of(entry)
      const list = entry.lists.find((l) => listTrouble(l, null) !== null)
      if (list) return { kind: "list", id: list.id }
    } else if (listTrouble(entry.list, entry.kind === "single" ? entry.source : null) !== null) return of(entry)
  }
  return entries[0] ? of(entries[0]) : NEW_LIST
}

/** Whether what `inspect` names is still in the view. */
export const stands = (inspect: Inspect, view: View) =>
  inspect.kind === "new" ? inspect.into === null || view.ruleSources.some((s) => s.id === inspect.into)
    : inspect.kind === "list" ? view.ruleLists.some((l) => l.id === inspect.id) : view.ruleSources.some((s) => s.id === inspect.id)

/** The page beside its inspector: two columns once the page is 68rem wide, the inspector docked on the right as the page scrolls.
 * Narrower, the inspector is a page of its own pushed over the page while `?inspect=` names something: the page stays drawn, hidden,
 * so a split route's draft and its focus survive the push. */
export function InspectorLayout({ inspecting: pushed, main, inspector }: { inspecting: boolean; main: ReactNode; inspector: ReactNode }) {
  return (
    <div className="@dock/main:grid @dock/main:grid-cols-[minmax(0,48rem)_25rem] @dock/main:items-start @dock/main:gap-4">
      <div data-slot="inspected" className={cn("min-w-0", pushed && "@max-dock/main:hidden")}>{main}</div>
      <aside aria-label="List inspector" data-slot="inspector"
        className={cn("min-w-0 @dock/main:sticky @dock/main:top-0 @dock/main:max-h-[calc(100svh-6.5rem)] @dock/main:overflow-y-auto @dock/main:overscroll-contain", !pushed && "@max-dock/main:hidden")}>
        {inspector}
      </aside>
    </div>
  )
}

/** The inspector's bar while it holds a draft and its selection, or a leave, waits: Discard lets it go on, Save list saves and then
 * goes on, × stays. */
function GuardBar({ page }: { page: PageBlocker }) {
  const held = page.held.current
  const [saving, setSaving] = useState(false)
  const bar = useRef<HTMLDivElement>(null)
  const proceeded = useRef(false)
  const wasBusy = useRef(false)
  useEffect(() => {
    if (saving && !page.holding && page.blocker.state === "blocked" && !proceeded.current) {
      proceeded.current = true
      page.blocker.proceed()
    } else if (saving && wasBusy.current && !held?.busy && page.holding) {
      setSaving(false)
    }
    wasBusy.current = held?.busy ?? false
  }, [saving, page.holding, page.blocker, held?.busy])
  /* The bar stands at the inspector's top, so it is scrolled into sight as it comes, wherever the pane was scrolled to. */
  useEffect(() => { bar.current?.scrollIntoView({ block: "nearest" }) }, [])
  if (!held) return null
  return (
    <div ref={bar} role="alert" data-slot="inspector-guard" className="bg-card sticky top-0 z-10 px-3 pt-3">
      <div className="border-warning/35 bg-warning/10 flex flex-col gap-1 rounded-md border px-3 py-2 text-xs">
        {/* The name takes a line of its own before it narrows to a word a line beside the buttons, which then go under it. */}
        <span className="flex flex-wrap items-center gap-2">
          <span className="min-w-44 flex-1 [overflow-wrap:anywhere]">Unsaved changes to {held.name}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <DraftActions size="sm" className="gap-1.5" busy={held.busy} spinning={held.saving} slow={held.slow} canSave={held.save !== null} saveLabel={held.word}
              onDiscard={() => { if (proceeded.current) return; proceeded.current = true; held.discard(); page.blocker.proceed?.() }}
              onSave={held.save !== null || held.saving ? () => { setSaving(true); held.save?.() } : undefined} />
            <Button size="icon-sm" variant="ghost" aria-label="Keep editing" title="Keep editing" onClick={() => page.blocker.reset?.()}><XIcon /></Button>
          </span>
        </span>
        {/* A Save pressed here that had no answer says so here, not at the pane's foot. */}
        {held.unheard && !held.busy && <NoAnswerRetry status={held.failedWith} onRetry={held.retry} />}
        {held.notice && <Quiet className="text-[11px] leading-snug">{held.notice}</Quiet>}
      </div>
    </div>
  )
}

/** Keeps the keys in the inspector as what had them goes: a pane that swaps for another, a footer a landed Save takes away. They
 * go to the pane's heading, its rename or else the heading itself, only while they are on nothing, so a press elsewhere keeps its
 * own focus. */
function useFocusStays(box: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const el = box.current
    if (!el) return
    let last: HTMLElement | null = null
    const heard = (e: FocusEvent) => { last = e.target instanceof HTMLElement && el.contains(e.target) ? e.target : null }
    const check = () => {
      if (last === null || last.isConnected || !focusLost()) return
      last = null
      const control = el.querySelector<HTMLElement>("[data-slot=inspector-heading] :is(button, input), [data-slot=new-list-pane] :is(textarea, input)")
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
/** A new list's entries, where the push lands the keys: Escape there is the pane's back bar, as it would be one Tab away. */
const NEW_LIST_ENTRIES = "[data-slot=new-list-pane] textarea"

/** Escape on the inspector pushed over the page is its back bar, as Back is: clean, it closes and the row it was pushed from takes the
 * keys again; holding a draft, its guard bar asks, and Escape again keeps editing. A layer over it, or a field other than a new list's
 * entries, takes Escape first. */
function useEscapeBack(pushed: boolean, page: PageBlocker, onBack: () => void) {
  const latest = useRef({ page, onBack })
  useEffect(() => { latest.current = { page, onBack } })
  useEffect(() => {
    if (!pushed) return
    const heard = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || docked() || document.querySelector(LAYER)) return
      if (e.target instanceof Element && e.target.closest(EDITABLE) && !e.target.closest(NEW_LIST_ENTRIES)) return
      const { page: now, onBack: back } = latest.current
      e.preventDefault()
      if (now.kind === "inspector") now.blocker.reset?.()
      else back()
    }
    document.addEventListener("keydown", heard)
    return () => document.removeEventListener("keydown", heard)
  }, [pushed])
}

/** The docked inspector: on a phone its back bar first, then the guard bar while a move waits on its draft, then the pane of what it
 * shows. Pushed on a phone, its first control takes the focus, or a new list's URL or entries where no keyboard comes up with it;
 * back, the row it was pushed from takes it again. */
export function ListInspector({ view, inspect, route, page, pushed, backLabel, seed, servers, onSelect, onBack }: {
  view: View; inspect: Inspect; route: RouteContext | null; page: PageBlocker; pushed: boolean; backLabel: string; seed: string
  servers: Map<ServerView["id"], ServerView>
  onSelect: (next: Inspect, seed?: string) => void; onBack: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  /* A push takes the focus into the inspector, where the page under it is hidden; its end gives it back to what pushed it. */
  const wasPushed = useRef(pushed)
  useEffect(() => {
    const narrow = box.current !== null && box.current.closest("[data-slot=inspector]")?.getClientRects().length !== 0
      && document.querySelector("[data-slot=inspected]")?.getClientRects().length === 0
    if (pushed && !wasPushed.current && narrow) {
      /* A tap on a row's free ground leaves the keys on the body: the row it chose stands for it, by its first control. */
      const at = document.activeElement
      const row = document.querySelector<HTMLElement>("[data-slot=inspected] [aria-current=true]")
      opener.current = at instanceof HTMLElement && at !== document.body ? at : row?.matches("button") ? row : row?.querySelector<HTMLElement>("button") ?? null
      const text = fingerPointer() ? null : box.current?.querySelector<HTMLElement>(NEW_LIST_ENTRIES)
      const first = text ?? box.current?.querySelector<HTMLElement>("[data-back]")
      first?.focus({ preventScroll: true })
    }
    if (!pushed && wasPushed.current) {
      /* Pushed by its address alone, nothing pushed it: the page's heading takes the keys, never the body. */
      if (opener.current?.isConnected) focusBack(opener.current, { preventScroll: true })
      else if (focusLost()) { const heading = document.querySelector<HTMLElement>("[data-slot=main] h1"); if (heading) focusQuietly(heading) }
    }
    wasPushed.current = pushed
  }, [pushed])
  useFocusStays(box)
  useEscapeBack(pushed, page, onBack)
  const list = inspect.kind === "list" ? view.ruleLists.find((l) => l.id === inspect.id) : undefined
  const source = inspect.kind === "source" ? view.ruleSources.find((s) => s.id === inspect.id) : undefined
  const into = inspect.kind === "new" && inspect.into !== null ? view.ruleSources.find((s) => s.id === inspect.into) ?? null : null
  return (
    <HoldProvider value={page.box}>
      <div ref={box} data-inspect={inspect.kind === "new" ? "new" : inspect.kind === "source" ? `source:${inspect.id}` : inspect.id}
        className="bg-card text-card-foreground @container/pane flex min-w-0 flex-col rounded-lg border">
        <div className="flex items-center border-b px-1 py-1 @dock/main:hidden">
          <Button data-back variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground min-w-0 font-normal" onClick={onBack}>
            <ChevronLeftIcon aria-hidden /><span className="truncate">{backLabel}</span>
          </Button>
        </div>
        {page.kind === "inspector" && <GuardBar page={page} />}
        <GuardShown.Provider value={page.kind === "inspector" && page.held.current !== null}>
        {list ? <ListPane key={list.id} list={list} view={view} route={route} servers={servers} onSelect={onSelect} />
          : source ? <SourcePane key={source.id} source={source} view={view} servers={servers} onSelect={onSelect} />
          : <NewListPane key={inspect.kind === "new" ? `new:${inspect.into ?? ""}:${seed}` : "new"} into={into} seed={seed} view={view} route={route} servers={servers} onSelect={onSelect} />}
        </GuardShown.Provider>
      </div>
    </HoldProvider>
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
                  <Link to={inspecting(splitRouteAt(sr.id), focus ?? rules[0].rule.list)} state={{ inApp: true }}><LinkWords>{sr.name}</LinkWords></Link>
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

/** Which source a list's link names, or null for a pasted list's and a single URL's, which is its own. */
export const parentOf = (list: RuleListView, view: View): RuleSourceId | null => {
  const source = sourceOf(list, view.ruleSources)
  return source !== null && source.holds.kind !== "single" ? source.id : null
}
