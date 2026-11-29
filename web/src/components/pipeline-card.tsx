import { useRef, type ReactNode } from "react"
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, TouchSensor, useSensor, useSensors, type Announcements, type DragEndEvent, type UniqueIdentifier } from "@dnd-kit/core"
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, CornerDownRightIcon, EllipsisIcon, GripVerticalIcon, PanelRightIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { ExitMenu } from "@/components/exit-menu"
import { ListPicker } from "@/components/list-picker"
import { MatchBar, useMatchTest, verdictOf, type Verdict } from "@/components/match-tester"
import type { Read } from "@/components/page"
import { whyFailed } from "@/components/rule-list"
import { RouteSegment, useRouteFacts } from "@/components/route-line"
import { Quiet, TONE_TEXT } from "@/components/status"
import { useNow } from "@/lib/clock"
import { compact, day } from "@/lib/format"
import { refreshTroubled, ruleTrouble, sourceOf, tagsOf } from "@/lib/rule-sources"
import { tagSummary } from "@/lib/rule-tags"
import type { Exit, LeafExit, RuleId, RuleListId, RuleListView, RuleSourceView, ServerView, SlotView, SplitRouteView, View } from "@/lib/schema"
import { defaultRoute, exitSegment, exitWords, listName, ownerOf, routeLine, ruleRoute, sameExit, type ExitSegment, type Route } from "@/lib/slots"
import { cn } from "@/lib/utils"

export type Servers = Map<ServerView["id"], ServerView>

/** The most rules a split route takes. */
export const MOST_RULES = 32

/** One rule as the page edits it: its list and Exit, null until picked, and its id, null until the daemon names it. `localKey` is the
 * page's alone and stays the rule's through every move, pick and Save, so its row and what is focused in it stay too. `serverOnly`:
 * a profile's proxied list put in by an import, whose Exit is a server's until its list changes. */
export type DraftRule = { readonly localKey: string; readonly id: RuleId | null; readonly list: RuleListId | null; readonly exit: LeafExit | null; readonly serverOnly?: boolean }

/** A rule with `patch` on it: a new list is no import's any more. */
export const patched = (rule: DraftRule, patch: Partial<DraftRule>): DraftRule =>
  ({ ...rule, ...patch, serverOnly: patch.list !== undefined && patch.list !== rule.list ? undefined : rule.serverOnly })

export const complete = (rule: DraftRule): rule is DraftRule & { list: RuleListId; exit: LeafExit } => rule.list !== null && rule.exit !== null

/** What to focus once the pipeline has drawn what a press did: a control of the rule at a key, or Add rule. `remove` is whichever of
 * Remove and the phone's ⋯ the screen shows. */
/** Where the keys go after a press: a rule's part, or its list picker opened (`pick`), or Add rule. */
export type Focus = { readonly key: string; readonly part: "drag" | "actions" | "remove" | "list" | "pick" | "exit" } | "add"

/** The control a rule was moved by: its number, or its phone ⋯ menu. */
export type MovedBy = "drag" | "actions"

/** What the card's add row says and does. `full`: the route is at its limit, which the row says in place of Add rule. */
export type AddRow = { words: string; disabled: boolean; full: boolean; onPress: () => void }

/** How a row was chosen for the inspector: a press on its free ground, or the keys coming into it. */
export type Chosen = "press" | "focus"

/* A rule is one flush row of cells: its number, which drags it, its list with what it holds under it, the arrow, its Exit with what
 * its route does now, then Remove. On a phone two tiers: the number, the list and ⋯; then ↳ the Exit with its status. Everything
 * else keeps the columns, its own Exit ending where the rules' do. */
const COLUMNS = "@row/main:grid-cols-[2.25rem_minmax(0,1fr)_1.75rem_minmax(0,1fr)_2.25rem]"
const COLUMNS_STATUS = "@row/main:grid-cols-[2.25rem_minmax(0,1.25fr)_1.75rem_minmax(0,0.85fr)_9rem_2.25rem]"
/** A tier of a phone's row under its first, parted from the one above; wider, one line of the card's columns. */
const TIER = "flex min-h-10 min-w-0 items-stretch border-t border-border/60 @row/main:min-h-9 @row/main:border-t-0"
/** A picker flush in its cell: no box, its ring inside, and on touch no hit area past its edges, since the cell is 40px tall and its
 * neighbours touch it. */
const FLUSH = "h-auto min-h-10 min-w-0 flex-1 rounded-none px-2.5 focus-visible:ring-inset tap-none @row/main:min-h-9"
const ARROW = <span aria-hidden className="hidden items-start justify-center pt-3 @row/main:flex"><ArrowRightIcon className="text-muted-foreground/60 size-3.5" /></span>
const CORNER = <CornerDownRightIcon aria-hidden className="text-muted-foreground ml-2.5 size-3.5 shrink-0 self-center @row/main:hidden" />
/** What a route does now, at its Exit's end, read-only: wider, the status column with its hairline; on a phone as wide as what it
 * says, so a ping is never cut. */
const STATUS = "min-h-10 min-w-20 rounded-none border-0 border-l border-border/60 bg-transparent px-2.5 @row/main:min-h-9 @row/main:w-full @row/main:min-w-0 @row/main:border-border"
/* Faint enough that the destructive words on it keep their contrast in light mode. */
const FAILED_TINT = "bg-destructive/[0.03] dark:bg-destructive/5"
/** The row the inspector shows, its left edge drawn in the primary ink. */
const SELECTED = "bg-muted/35 shadow-[inset_3px_0_0_0_var(--color-primary)] dark:bg-muted/25"
/** The row the docked inspector shows by default, where nothing asked for one: drawn only where the inspector stands beside it. */
const SELECTED_DOCKED = "@dock/main:bg-muted/35 @dock/main:shadow-[inset_3px_0_0_0_var(--color-primary)] @dock/main:dark:bg-muted/25"

/** What a rule's list holds, or its trouble, under its picker. */
function ListLine({ list, source, match }: { list: RuleListView; source: RuleSourceView | null; match: ReactNode | null }) {
  const now = useNow()
  const trouble = ruleTrouble(list, source)
  const failing = trouble === null && source !== null && refreshTroubled(source)
  const words = (() => {
    if (trouble?.kind === "removed") return { tone: trouble.tone, words: `Removed upstream${list.state?.updatedAt ? ` · cached ${day(list.state.updatedAt, now)}` : ""}` }
    if (trouble?.kind === "missing") return { tone: trouble.tone, words: trouble.tags.length === 1 ? `Missing tag: ${trouble.tags[0]}` : trouble.words }
    if (trouble) return { tone: trouble.tone, words: trouble.words }
    if (failing && source) return { tone: "warn" as const, words: `Refresh failing: ${whyFailed(source)}` }
    return null
  })()
  const tags = tagsOf(list)
  /* A tester's mark says which rule a destination takes: the hint gives it the room. */
  const hint = match !== null ? null : list.domainCount > 0 && list.ipCount > 0 ? "Domains: TCP · IPv4: TCP & UDP" : list.domainCount > 0 ? "TCP only" : list.ipCount > 0 ? "IPv4: TCP & UDP" : null
  return (
    <span data-slot="rule-line" className="flex min-w-0 items-center gap-1.5 px-2.5 pb-2 text-[11px] leading-tight @row/main:pb-2">
      {match}
      {words ? <span data-slot="rule-trouble" data-tone={words.tone} className={cn("min-w-0 truncate", TONE_TEXT[words.tone])} title={words.words}>{words.words}</span>
        : <Quiet className="min-w-0 truncate">{[`${compact(list.domainCount + list.ipCount)} ${list.domainCount + list.ipCount === 1 ? "entry" : "entries"}`, tags.length > 0 && tagSummary(tags, 24), hint].filter(Boolean).join(" · ")}</Quiet>}
    </span>
  )
}

/** A row's mark from the match tester: the rule the destination takes, or one a higher rule shadows. */
function matchMark(verdict: Verdict | null, i: number): ReactNode | null {
  if (verdict === null) return null
  if (verdict.winner === i) return <span className="bg-primary text-primary-foreground inline-flex h-4 shrink-0 items-center rounded px-1.5 text-[10px] font-medium">Matched</span>
  if (verdict.shadowed.includes(i)) return <span className="text-muted-foreground inline-flex h-4 shrink-0 items-center rounded border px-1.5 text-[10px]">Shadowed by rule {(verdict.winner ?? 0) + 1}</span>
  return null
}

/** Unbroken 1 → 2 → 3 → Everything else pipeline card shared by edit and create modes, the match tester over it. */
export function PipelineCard({ rules, defaultExit, defaultServerOnly = false, activeSlot, splitRoute, view, servers, list, locked, dirty, flagIncomplete, used, add, selected, defaulted, onChangeRule, onMoveRule, onRemoveRule, onChangeDefault, onNewList, onSelectRule }: {
  rules: readonly DraftRule[]
  /** Null on a new split route whose profile proxies the rest, until its Exit is picked. */
  defaultExit: LeafExit | null
  /** Everything else is a profile's proxy, so its Exit is a server's. */
  defaultServerOnly?: boolean
  activeSlot: SlotView | null
  splitRoute: SplitRouteView | null
  view: View
  servers: Servers
  list: Read<unknown>
  locked: boolean
  dirty: boolean
  /** A rule still to complete has its number in amber: once the reader has edited the form, so a page that opens on one is quiet. */
  flagIncomplete: boolean
  used: ReadonlySet<RuleListId>
  /** The row between the rules and Everything else: Add rule, or the limit it is at. */
  add: AddRow
  /** The rule the inspector shows, by key. */
  selected: string | null
  /** The inspector shows it by default, nothing having asked: only where the inspector is docked does the row say so. */
  defaulted: boolean
  onChangeRule: (key: string, patch: Partial<DraftRule>) => void
  /** A rule from its place to another, dragged by its number or by its phone menu's Move up and Move down. */
  onMoveRule: (from: number, to: number, by: MovedBy) => void
  onRemoveRule: (i: number) => void
  onChangeDefault: (exit: LeafExit) => void
  onNewList: (ruleKey: string, text: string) => void
  onSelectRule: (ruleKey: string, how: Chosen) => void
}) {
  const factsOf = useRouteFacts(view, servers, list)
  const tester = useMatchTest()
  /* An owner is empty by its members, whatever its troubles say: a full pool whose servers all failed is Offline, not empty. */
  const emptyOwner = (exit: Exit) => ownerOf(exit, view)?.view.resolved.length === 0
  /* A route is live while a slot UniFi has carries it as the page shows it: stored, or changed elsewhere on the page. */
  const liveOf = (route: Route | null, unchanged: boolean): Route | null =>
    route !== null && activeSlot?.unifi.client === "present" && (!dirty || unchanged) ? route : null
  const segmentOf = (exit: Exit | null, live: Route | null) =>
    exitSegment(exit, { empty: exit !== null && emptyOwner(exit), line: live && routeLine(live, factsOf(live)) })
  /* A Direct or Block being applied spins in its Exit's chevron. */
  const applying = (live: Route | null) => live !== null && live.pending && (live.exit.kind === "direct" || live.exit.kind === "block")
  const defUnchanged = splitRoute !== null && defaultExit !== null && sameExit(splitRoute.default, defaultExit)
  const defRoute = activeSlot ? defaultRoute(activeSlot, view.splitRoutes) : null
  const defBlocked = (defUnchanged && defRoute?.status === "failed") || (defaultExit !== null && emptyOwner(defaultExit))
  const moves = rules.length > 1
  /* A rule's number drags it, the rules it passes making way as it goes, and keys it: Space or Enter picks it up, ↑ ↓ carry it,
   * Space or Enter drops it, Escape puts it back. */
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const at = (id: UniqueIdentifier) => rules.findIndex((r) => r.localKey === id)
  const dropped = ({ active, over }: DragEndEvent) => {
    const [from, to] = [at(active.id), over ? at(over.id) : -1]
    if (!locked && from >= 0 && to >= 0 && from !== to) onMoveRule(from, to, "drag")
  }
  /* What a screen reader hears of a drag, by the rules' numbers rather than their keys. */
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up rule ${at(active.id) + 1}.`,
    onDragOver: ({ active, over }) => (over ? `Rule ${at(active.id) + 1} is over place ${at(over.id) + 1} of ${rules.length}.` : `Rule ${at(active.id) + 1} is over no place.`),
    onDragEnd: ({ active, over }) => (over ? `Rule ${at(active.id) + 1} dropped at place ${at(over.id) + 1}.` : `Rule ${at(active.id) + 1} dropped.`),
    onDragCancel: ({ active }) => `Rule ${at(active.id) + 1} put back.`,
  }
  const defLive = liveOf(defRoute, defUnchanged)
  const defSegment = segmentOf(defaultExit, defLive)
  const defEdited = splitRoute !== null && defaultExit !== null && !defUnchanged && defaultExit.kind !== "direct" && defaultExit.kind !== "block"
  /* Each rule as its row draws it, so the card knows before it draws one whether any row has a status. */
  const rows = rules.map((rule, i) => {
    const n = i + 1
    const stored = splitRoute?.rules.find((r) => r.id === rule.id)
    const live = activeSlot?.rules.find((r) => r.id === rule.id)
    const unchanged = stored !== undefined && stored.list === rule.list && rule.exit !== null && sameExit(stored.exit, rule.exit)
    const incomplete = rule.list === null || rule.exit === null
    const blocked = !incomplete && ((unchanged && live?.status === "failed") || (rule.exit !== null && emptyOwner(rule.exit)))
    const route = incomplete ? null : liveOf(activeSlot && live ? ruleRoute(activeSlot, live) : null, unchanged)
    const segment = segmentOf(rule.exit, route)
    /* A stored route's rule whose list or Exit the draft changed carries nothing yet: its status says so, in place of a blank, where
     * its Exit has one to show. Direct and Block have none, saved or not. */
    const edited = splitRoute !== null && !incomplete && !unchanged && rule.exit?.kind !== "direct" && rule.exit?.kind !== "block"
    return { rule, n, live, incomplete, blocked: blocked || segment.kind === "offline", route, segment, edited }
  })
  const words = (exit: Exit | null) => (exit === null ? null : exitWords(exit, view.groups, view.sources, servers))
  const verdict = tester.test.kind === "read"
    ? verdictOf(tester.test.found, tester.protocol, rows.map(({ rule, blocked }) => ({ list: rule.list, listName: rule.list === null ? "" : listName(rule.list, view.ruleLists), exit: words(rule.exit), offline: blocked })), words(defaultExit))
    : null
  const hasStatus = defSegment.kind !== "none" || rows.some((r) => r.segment.kind !== "none")
  const columns = cn("@row/main:grid", hasStatus ? COLUMNS_STATUS : COLUMNS)
  const defaultMenu = {
    value: defaultExit, busy: locked, pending: applying(defLive), groups: view.groups, servers, sources: view.sources, builtIns: view.builtIns, list,
    label: `Everything else exit${splitRoute ? ` of ${splitRoute.name}` : ""}`, align: "end", variant: "ghost", className: FLUSH,
  } as const
  /* An Exit and what its route does now, one group whether a status stands or not, so a change to Block or Direct keeps the Exit's
   * control, and its focus, where it was. Wider, the group spans the Exit's and the status column's tracks. */
  const exitCell = (field: string | undefined, menu: ReactNode, segment: ExitSegment, edited = false) => (
    <div data-field={field} role="group" className={cn(TIER, "@row/main:self-start", hasStatus ? "@row/main:col-span-2 @row/main:grid @row/main:grid-cols-subgrid" : "@row/main:col-span-1")}>
      {CORNER}
      {menu}
      {segment.kind !== "none" ? <RouteSegment segment={segment} view={view} servers={servers} className={STATUS} />
        : hasStatus && edited ? <span data-slot="route-segment" data-segment="afterSave" className={cn(STATUS, "text-muted-foreground flex shrink-0 items-center justify-end text-xs/relaxed whitespace-nowrap")}>After save</span>
        : hasStatus && <span aria-hidden className="hidden @row/main:block @row/main:border-l @row/main:border-border" />}
    </div>
  )
  const listOf = (rule: DraftRule) => (rule.list === null ? undefined : view.ruleLists.find((l) => l.id === rule.list))
  return (
    <div className="overflow-hidden rounded-lg border">
      {/* Nothing can match before a rule has a list, so a blank route opens on its rules alone. */}
      {rules.some((r) => r.list !== null) && <MatchBar tester={tester} verdict={verdict} />}
      {rules.length > 0 && (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={dropped} accessibility={{ announcements }}>
          <SortableContext items={rules.map((r) => r.localKey)} strategy={verticalListSortingStrategy}>
            <ol aria-label="Rules" className="divide-y border-b">
              {rows.map(({ rule, n, live, incomplete, blocked, segment, edited }, i) => {
                const named = rule.list === null ? `rule ${n}` : `rule ${n}, ${listName(rule.list, view.ruleLists)}`
                /* One ExitMenu either way, so a rule whose list changes keeps its Exit's control. */
                const exitMenu = {
                  value: rule.exit, busy: locked, pending: applying(rows[i].route), groups: view.groups, servers, sources: view.sources, builtIns: view.builtIns, list,
                  label: `Exit of rule ${n}`, align: "end", variant: "ghost", className: FLUSH,
                } as const
                const onExit = (exit: LeafExit) => onChangeRule(rule.localKey, { exit })
                const ruleList = listOf(rule)
                const match = verdict?.winner === i ? "winner" : verdict?.shadowed.includes(i) ? "shadowed" : undefined
                return (
                  <SortableRuleRow key={rule.localKey} rule={rule} n={n} named={named} still={locked || !moves} warn={flagIncomplete && incomplete} match={match} selected={selected === rule.localKey ? (defaulted ? "docked" : "asked") : null}
                    className={cn(columns, blocked && FAILED_TINT)} onChoose={(how) => onSelectRule(rule.localKey, how)}
                    actions={<RuleActions named={named} listed={rule.list !== null} locked={locked} first={i === 0} last={i === rules.length - 1}
                      onInspect={() => onSelectRule(rule.localKey, "press")} onMove={(by) => onMoveRule(i, i + by, "actions")} onRemove={() => onRemoveRule(i)} />}
                    head={(
                      <div data-field="list" className="flex min-w-0 flex-1 flex-col @row/main:self-start">
                        <ListPicker variant="ghost" value={rule.list} lists={view.ruleLists} sources={view.ruleSources} used={used} label={`Rule list of rule ${n}`} disabled={locked}
                          className={cn(FLUSH, "min-h-9 aria-disabled:cursor-default aria-disabled:hover:bg-transparent @row/main:min-h-9")}
                          onChange={(to) => onChangeRule(rule.localKey, { list: to })} onNew={(text) => onNewList(rule.localKey, text)} />
                        {ruleList ? <ListLine list={ruleList} source={sourceOf(ruleList, view.ruleSources)} match={matchMark(verdict, i)} />
                          : rule.list !== null && <span className="text-muted-foreground px-2.5 pb-2 text-[11px] leading-tight">List removed</span>}
                        {!dirty && live?.listPending === true && <Quiet className="px-2.5 pb-2 text-[11px] leading-tight">Update pending</Quiet>}
                      </div>
                    )}>
                    {ARROW}
                    {exitCell("exit", rule.serverOnly ? <ExitMenu {...exitMenu} serverOnly onChange={onExit} /> : <ExitMenu {...exitMenu} onChange={onExit} />, segment, edited)}
                    <Button type="button" data-part="remove" variant="ghost" aria-label={`Remove ${named}`} title="Remove" disabled={locked} onClick={() => onRemoveRule(i)}
                      className="text-muted-foreground hover:text-destructive hidden h-auto min-h-9 w-full self-stretch rounded-none border-0 border-l border-border focus-visible:ring-inset @row/main:inline-flex">
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </SortableRuleRow>
                )
              })}
            </ol>
          </SortableContext>
        </DndContext>
      )}
      <Button type="button" variant="ghost" data-add-rule disabled={add.disabled} onClick={add.onPress} className="text-muted-foreground hover:text-foreground h-9 w-full justify-center gap-1.5 rounded-none tap-none @row/main:justify-start @row/main:pl-[2.75rem]">
        {/* At the limit it says so, with nothing that offers to add. */}
        {!add.full && <PlusIcon aria-hidden />}{add.words}
      </Button>
      <section aria-label="Default" className={cn("bg-muted/50 dark:bg-muted/40 flex items-stretch border-t", columns, defBlocked && FAILED_TINT)}>
        <span aria-hidden className="hidden items-center justify-center @row/main:flex"><CornerDownRightIcon className="text-muted-foreground size-3.5" /></span>
        <div className="flex min-w-0 flex-1 flex-col @row/main:contents">
          <span className={cn("flex h-8 items-center px-2.5 text-xs @row/main:h-auto @row/main:min-h-9", flagIncomplete && defaultExit === null ? "text-warning" : "text-muted-foreground")}>Everything else</span>
          {ARROW}
          {exitCell(undefined, defaultServerOnly ? <ExitMenu {...defaultMenu} serverOnly onChange={onChangeDefault} /> : <ExitMenu {...defaultMenu} onChange={onChangeDefault} />, defSegment, defEdited)}
          <span aria-hidden className="hidden @row/main:block" />
        </div>
      </section>
    </div>
  )
}

/** A rule's row, which its number drags. It moves only up and down, at its own height, and the rules it passes make way for it as it
 * goes. `still`: the number stands but drags nothing, while the rule is the only one or the page is saving. A press on the row's
 * free ground, or the keys coming into it, choose it for the inspector. */
function SortableRuleRow({ rule, n, named, still, warn, match, selected, className, actions, head, onChoose, children }: {
  rule: DraftRule; n: number; named: string; still: boolean; warn: boolean; match: "winner" | "shadowed" | undefined; selected: "asked" | "docked" | null; className?: string
  actions: ReactNode; head: ReactNode; onChoose: (how: Chosen) => void; children: ReactNode
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: rule.localKey, disabled: still })
  return (
    <li ref={setNodeRef} data-rule={rule.localKey} data-match={match} data-selected={selected ?? undefined} aria-label={`Rule ${n}`} aria-current={selected === "asked" || undefined}
      style={{ transform: CSS.Transform.toString(transform ? { ...transform, x: 0, scaleX: 1, scaleY: 1 } : null), transition }}
      className={cn("group/rule relative flex flex-col p-0 transition-colors @row/main:items-stretch", className, selected === "asked" && SELECTED, selected === "docked" && SELECTED_DOCKED, match === "winner" && "bg-primary/[0.04]", isDragging && "relative z-10 bg-background shadow-md ring-1 ring-border")}
      /* A menu's portal is the row's in React's tree, not in the page's, so only what stands in the row chooses it. */
      onClick={(e) => { if (e.target instanceof Element && e.currentTarget.contains(e.target) && !e.target.closest("button, a, input, [role=combobox], [role=menuitem]")) onChoose("press") }}
      onFocus={(e) => { if (e.currentTarget.contains(e.target)) onChoose("focus") }}>
      <div className="flex min-w-0 items-stretch @row/main:contents">
        <Button ref={setActivatorNodeRef} type="button" variant="ghost" data-part="drag" {...attributes} {...listeners} aria-label={`Reorder ${named}`} title={still ? `Rule ${n}` : "Drag to reorder"} disabled={still}
          className={cn("h-auto min-h-10 w-9 shrink-0 self-stretch rounded-none p-0 text-[11px] font-medium tabular-nums focus-visible:ring-inset active:not-aria-[haspopup]:translate-y-0 tap-none @row/main:min-h-9 @row/main:w-full @row/main:self-start @row/main:pt-0",
            warn ? "text-warning" : "text-muted-foreground", still ? "cursor-default opacity-80 hover:bg-transparent disabled:opacity-80" : "hover:bg-muted/60 hover:text-foreground cursor-grab touch-none active:cursor-grabbing")}>
          {/* Its number at rest; under the pointer on its row, or with the keys on it, the grip that says it drags. The number stays
              drawn, unseen, so the button keeps its size and its words. */}
          {still ? n : (
            <span className="grid place-items-center">
              <span className="col-start-1 row-start-1 transition-opacity group-hover/rule:opacity-0 group-focus-visible/button:opacity-0">{n}</span>
              <GripVerticalIcon aria-hidden className="col-start-1 row-start-1 size-3.5 opacity-0 transition-opacity group-hover/rule:opacity-100 group-focus-visible/button:opacity-100" />
            </span>
          )}
        </Button>
        {head}
        <span className="flex shrink-0 @row/main:hidden">{actions}</span>
      </div>
      {children}
    </li>
  )
}

/** A phone's one press for a rule's own actions, so moving one never needs a drag. What an item does waits for the menu to close, so
 * the focus it then moves to is not taken back by the menu on its way out. */
function RuleActions({ named, listed, locked, first, last, onInspect, onMove, onRemove }: {
  named: string; listed: boolean; locked: boolean; first: boolean; last: boolean; onInspect: () => void; onMove: (by: -1 | 1) => void; onRemove: () => void
}) {
  const chosen = useRef<"inspect" | "up" | "down" | "remove" | null>(null)
  const afterClose = (e: Event) => {
    const was = chosen.current
    chosen.current = null
    if (was === null) return
    e.preventDefault()
    if (was === "inspect") onInspect()
    else if (was === "remove") onRemove()
    else onMove(was === "up" ? -1 : 1)
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" data-part="actions" variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground h-auto min-h-10 w-9 shrink-0 rounded-none focus-visible:ring-inset tap-none" aria-label={`Actions for ${named}`} title="Actions" disabled={locked}>
          <EllipsisIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={afterClose}>
        <DropdownMenuItem onSelect={() => { chosen.current = "inspect" }}>{listed ? <><PanelRightIcon />Inspect list</> : <><PlusIcon />New rule list</>}</DropdownMenuItem>
        <DropdownMenuItem disabled={locked || first} onSelect={() => { chosen.current = "up" }}><ChevronUpIcon />Move up</DropdownMenuItem>
        <DropdownMenuItem disabled={locked || last} onSelect={() => { chosen.current = "down" }}><ChevronDownIcon />Move down</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" disabled={locked} onSelect={() => { chosen.current = "remove" }}><Trash2Icon />Remove</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
