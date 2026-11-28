import { createContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { Link } from "react-router"
import { ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ListPane, NoAnswerRetry, SourcePane } from "@/components/list-pane"
import { NewListPane } from "@/components/new-list-pane"
import type { DraftRule } from "@/components/pipeline-card"
import { Quiet, SaveButton, SlotDot, StillSaving } from "@/components/status"
import { exitWords, revealing, splitRouteAt } from "@/lib/slots"
import { docked, HoldProvider, inspecting, NEW_LIST, type Inspect, type PageBlocker } from "@/lib/inspect"
import { focusBack, focusLost, focusQuietly, useKeysBack } from "@/lib/focus"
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
    <div className="@min-[68rem]/main:grid @min-[68rem]/main:grid-cols-[minmax(0,48rem)_25rem] @min-[68rem]/main:items-start @min-[68rem]/main:gap-4">
      <div data-slot="inspected" className={cn("min-w-0", pushed && "@max-[68rem]/main:hidden")}>{main}</div>
      <aside aria-label="List inspector" data-slot="inspector"
        className={cn("min-w-0 @min-[68rem]/main:sticky @min-[68rem]/main:top-0 @min-[68rem]/main:max-h-[calc(100svh-6.5rem)] @min-[68rem]/main:overflow-y-auto @min-[68rem]/main:overscroll-contain", !pushed && "@max-[68rem]/main:hidden")}>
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
  const saveButton = useRef<HTMLButtonElement>(null)
  const pressed = useKeysBack(held?.busy ?? false, saveButton)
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
            <StillSaving slow={held.slow} />
            <Button size="sm" variant="outline" disabled={held.busy} onClick={() => { if (proceeded.current) return; proceeded.current = true; held.discard(); page.blocker.proceed?.() }}>Discard</Button>
            {(held.save !== null || held.saving) && (
              <SaveButton ref={saveButton} size="sm" busy={held.busy} spinning={held.saving} disabled={held.save === null} onClick={() => { pressed(); setSaving(true); held.save?.() }}>
                {held.word}
              </SaveButton>
            )}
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

/** Escape on the inspector pushed over the page is its back bar, as Back is: clean, it closes and the row it was pushed from takes the
 * keys again; holding a draft, its guard bar asks, and Escape again keeps editing. A layer over it, or a field, takes Escape first. */
function useEscapeBack(pushed: boolean, page: PageBlocker, onBack: () => void) {
  const latest = useRef({ page, onBack })
  useEffect(() => { latest.current = { page, onBack } })
  useEffect(() => {
    if (!pushed) return
    const heard = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || docked() || document.querySelector(LAYER)) return
      if (e.target instanceof Element && e.target.closest(EDITABLE)) return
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
 * shows. Pushed on a phone, its first control takes the focus; back, the row it was pushed from takes it again. */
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
      box.current?.querySelector<HTMLElement>("[data-back]")?.focus({ preventScroll: true })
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
        className="bg-card text-card-foreground flex min-w-0 flex-col rounded-lg border">
        <div className="flex items-center border-b px-1 py-1 @min-[68rem]/main:hidden">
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

/** A link that moves the inspector, never the page: a source's lists, a list's source. */
export function InspectLink({ to, onSelect, children, className }: { to: Inspect; onSelect: (next: Inspect) => void; children: ReactNode; className?: string }) {
  return (
    <button type="button" className={cn("group/link text-foreground inline-flex min-h-6 min-w-0 items-center gap-0.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50", className)} onClick={() => onSelect(to)}>
      <span className="decoration-foreground/40 group-hover/link:decoration-foreground truncate underline underline-offset-2">{children}</span>
      <ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
    </button>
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
                <Link to={inspecting(splitRouteAt(sr.id), focus ?? rules[0].rule.list)} state={{ inApp: true }} className={cn(TEXT_LINK, "font-medium")}>
                  <span className="decoration-foreground/40 group-hover/link:decoration-foreground underline underline-offset-2">{sr.name}</span>
                </Link>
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
                    <Link to="/" state={revealing(slot.id)} className={cn(TEXT_LINK, "gap-1.5")} title={reverts ? `${slot.name} reverts to ${sr.name} after its timed switch` : undefined}>
                      <SlotDot slot={slot} servers={servers} />
                      <span className="decoration-foreground/40 group-hover/link:decoration-foreground underline underline-offset-2">{slot.name}</span>
                      {reverts && <Quiet>(reverts)</Quiet>}
                    </Link>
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

/** A link of words alone, as Used by's: 24px tall at least, so a finger or pointer finds it. */
export const TEXT_LINK = "group/link text-foreground inline-flex min-h-6 min-w-0 items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"

/** Which source a list's link names, or null for a pasted list's and a single URL's, which is its own. */
export const parentOf = (list: RuleListView, view: View): RuleSourceId | null => {
  const source = sourceOf(list, view.ruleSources)
  return source !== null && source.holds.kind !== "single" ? source.id : null
}
