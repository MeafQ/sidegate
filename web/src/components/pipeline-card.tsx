import { useRef, type ReactNode } from "react"
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, TouchSensor, useSensor, useSensors, type Announcements, type DragEndEvent, type UniqueIdentifier } from "@dnd-kit/core"
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { AlertCircleIcon, AlertTriangleIcon, ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, ClockIcon, CornerDownRightIcon, EllipsisIcon, GripVerticalIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Fact } from "@/components/card"
import { ExitMenu } from "@/components/exit-menu"
import { ListPicker } from "@/components/list-picker"
import { exitTroubles, useStandings } from "@/components/nav"
import type { Read } from "@/components/page"
import { RouteSegment, useRouteFacts } from "@/components/route-line"
import { Quiet, TONE_TEXT } from "@/components/status"
import { listTrouble, sourceOf, type ListTrouble } from "@/lib/rule-sources"
import type { Exit, LeafExit, RuleId, RuleListId, RuleListView, ServerView, SlotView, SplitRouteView, View } from "@/lib/schema"
import { defaultRoute, exitSegment, listName, ownerOf, routeLine, ruleRoute, sameExit, type ExitSegment, type Route } from "@/lib/slots"
import { noServers } from "@/lib/troubles"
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
export type Focus = { readonly key: string; readonly part: "drag" | "actions" | "remove" | "list" | "exit" } | "add"

/** The control a rule was moved by: its grip, or its phone ⋯ menu. */
export type MovedBy = "drag" | "actions"

/** What the card's add row says and does. */
export type AddRow = { words: string; disabled: boolean; onPress: () => void }

/* A rule is one flush row of cells, no box of their own, on a wider screen one line of the card's columns: the grip strip against
 * the card's left edge, the rule's number, its list with its trouble and Edit, the arrow, its Exit with what its route does now,
 * then Remove. Three hairlines part what differs: the grip's, the status column's and Remove's. The status column stands only
 * while some row has a status. On a phone the grip strip runs down the row beside three tiers: the number and ⋯, the list, and
 * ↳ the Exit with its status. Everything else keeps the columns, its own Exit ending where the rules' do. */
const COLUMNS = "sm:grid-cols-[2rem_1.75rem_minmax(0,1fr)_1.75rem_minmax(0,1fr)_2.25rem]"
const COLUMNS_STATUS = "sm:grid-cols-[2rem_1.75rem_minmax(0,1fr)_1.75rem_minmax(0,1fr)_9rem_2.25rem]"
/** The grip strip's width on a phone, which Everything else keeps as its own left edge so its words line up with the rules'. */
const STRIP = "w-7 shrink-0 sm:w-auto"
/** A tier of a phone's row under its first, parted from the one above; wider, one line of the card's columns. */
const TIER = "flex min-h-10 min-w-0 items-stretch border-t border-border/60 sm:min-h-9 sm:border-t-0"
/** A picker flush in its cell: no box, its ring inside. */
const FLUSH = "h-auto min-h-10 min-w-0 flex-1 rounded-none px-2.5 focus-visible:ring-inset sm:min-h-9"
const ARROW = <span aria-hidden className="hidden items-center justify-center sm:flex"><ArrowRightIcon className="text-muted-foreground/60 size-3.5" /></span>
const CORNER = <CornerDownRightIcon aria-hidden className="text-muted-foreground ml-2.5 size-3.5 shrink-0 self-center sm:hidden" />
/** What a route does now, at its Exit's end, read-only: wider, the status column with its hairline; on a phone as wide as what it
 * says, so a ping is never cut. */
const STATUS = "min-h-10 min-w-20 rounded-none border-0 border-l border-border/60 bg-transparent px-2.5 sm:min-h-9 sm:w-full sm:min-w-0 sm:border-border"
/* Faint enough that the destructive words on it keep their contrast in light mode. */
const FAILED_TINT = "bg-destructive/[0.03] dark:bg-destructive/5"

/** Unbroken 1 → 2 → 3 → Everything else pipeline card shared by edit and create modes. */
export function PipelineCard({ rules, defaultExit, defaultServerOnly = false, activeSlot, splitRoute, view, servers, list, locked, dirty, flagIncomplete, used, add, onChangeRule, onMoveRule, onRemoveRule, onChangeDefault, onNewList, onEditList, onInsertAll }: {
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
  onChangeRule: (key: string, patch: Partial<DraftRule>) => void
  /** A rule from its place to another, dragged by its grip or by its phone menu's Move up and Move down. */
  onMoveRule: (from: number, to: number, by: MovedBy) => void
  onRemoveRule: (i: number) => void
  onChangeDefault: (exit: LeafExit) => void
  onNewList: (ruleKey: string, text: string) => void
  onEditList: (id: RuleListId) => void
  onInsertAll: (ruleKey: string, lists: readonly RuleListView[]) => void
}) {
  const { standings } = useStandings()
  const factsOf = useRouteFacts(view, servers, list)
  /* An owner is empty by its members: a full pool whose servers all failed is Offline, not empty. */
  const emptyOwner = (exit: Exit) => {
    const owner = ownerOf(exit, view)
    if (owner) return owner.view.resolved.length === 0
    const troubles = exitTroubles(exit, standings, view.builtIns, servers)
    return troubles !== null && noServers(troubles)
  }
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
  /* A rule's grip drags it, the rules it passes making way as it goes, and keys it: Space or Enter picks it up, ↑ ↓ carry it, Space
   * or Enter drops it, Escape puts it back. */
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
  /* Each rule as its row draws it, so the card knows before it draws one whether any row has a status. */
  const rows = rules.map((rule, i) => {
    const n = i + 1
    const stored = splitRoute?.rules.find((r) => r.id === rule.id)
    const live = activeSlot?.rules.find((r) => r.id === rule.id)
    const unchanged = stored !== undefined && stored.list === rule.list && rule.exit !== null && sameExit(stored.exit, rule.exit)
    const incomplete = rule.list === null || rule.exit === null
    const blocked = !incomplete && ((unchanged && live?.status === "failed") || (rule.exit !== null && emptyOwner(rule.exit)))
    const route = incomplete ? null : liveOf(activeSlot && live ? ruleRoute(activeSlot, live) : null, unchanged)
    return { rule, n, live, incomplete, blocked, route, segment: segmentOf(rule.exit, route) }
  })
  const hasStatus = defSegment.kind !== "none" || rows.some((r) => r.segment.kind !== "none")
  const columns = cn("sm:grid", hasStatus ? COLUMNS_STATUS : COLUMNS)
  const defaultMenu = {
    value: defaultExit, busy: locked, pending: applying(defLive), groups: view.groups, servers, sources: view.sources, builtIns: view.builtIns, list,
    label: `Default exit${splitRoute ? ` of ${splitRoute.name}` : ""}`, align: "end", variant: "ghost", className: FLUSH,
  } as const
  /* An Exit and what its route does now, one group whether a status stands or not, so a change to Block or Direct keeps the Exit's
   * control, and its focus, where it was. Wider, the group spans the Exit's and the status column's tracks. A row with no status of
   * its own keeps the status column's hairline, so the column reads straight down the card. */
  const exitCell = (field: string | undefined, menu: ReactNode, segment: ExitSegment) => (
    <div data-field={field} role="group" className={cn(TIER, hasStatus ? "sm:col-span-2 sm:grid sm:grid-cols-subgrid" : "sm:col-span-1")}>
      {CORNER}
      {menu}
      {segment.kind !== "none" ? <RouteSegment segment={segment} view={view} servers={servers} className={STATUS} />
        : hasStatus && <span aria-hidden className="hidden sm:block sm:border-l sm:border-border" />}
    </div>
  )
  const listOf = (rule: (typeof rules)[number]) => (rule.list === null ? undefined : view.ruleLists.find((l) => l.id === rule.list))
  const troubleOf = (list: RuleListView | undefined) => (list ? listTrouble(list, sourceOf(list, view.ruleSources)) : null)
  /* Where any rule's list has a trouble mark, the others keep its width on a wide page, so every picker's chevron is in one column. */
  const anyTrouble = rules.some((rule) => troubleOf(listOf(rule)) !== null)
  return (
    <div className="overflow-hidden rounded-lg border">
      {rules.length > 0 && (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={dropped} accessibility={{ announcements }}>
          <SortableContext items={rules.map((r) => r.localKey)} strategy={verticalListSortingStrategy}>
            <ol aria-label="Rules" className="divide-y border-b">
              {rows.map(({ rule, n, live, incomplete, blocked, segment }, i) => {
                const named = rule.list === null ? `rule ${n}` : `rule ${n}, ${listName(rule.list, view.ruleLists)}`
                /* One ExitMenu either way, so a rule whose list changes keeps its Exit's control. */
                const exitMenu = {
                  value: rule.exit, busy: locked, pending: applying(rows[i].route), groups: view.groups, servers, sources: view.sources, builtIns: view.builtIns, list,
                  label: `Exit of rule ${n}`, align: "end", variant: "ghost", className: FLUSH,
                } as const
                const onExit = (exit: LeafExit) => onChangeRule(rule.localKey, { exit })
                const ruleList = listOf(rule)
                const trouble = troubleOf(ruleList)
                return (
                  <SortableRuleRow key={rule.localKey} rule={rule} n={n} named={named} still={locked || !moves} className={cn(columns, blocked && FAILED_TINT)}>
                    <div className="flex h-8 min-w-0 items-stretch sm:contents">
                      <span className={cn("flex min-w-0 flex-1 items-center px-2.5 text-[11px] leading-none font-medium tabular-nums select-none sm:justify-center sm:px-0", flagIncomplete && incomplete ? "text-warning" : "text-muted-foreground")}>
                        <span><span className="sm:hidden">Rule </span>{n}</span>
                      </span>
                      <RuleActions named={named} locked={locked} first={i === 0} last={i === rules.length - 1}
                        onMove={(by) => onMoveRule(i, i + by, "actions")} onRemove={() => onRemoveRule(i)} />
                    </div>
                    <div data-field="list" className={TIER}>
                      <ListPicker variant="ghost" value={rule.list} lists={view.ruleLists} sources={view.ruleSources} used={used} label={`Rule list of rule ${n}`} disabled={locked}
                        className={cn(FLUSH, "aria-disabled:cursor-default aria-disabled:hover:bg-transparent")}
                        onChange={(to) => onChangeRule(rule.localKey, { list: to })} onNew={(text) => onNewList(rule.localKey, text)} onInsertAll={(made) => onInsertAll(rule.localKey, made)} />
                      {ruleList !== undefined && trouble !== null && <RuleTrouble list={ruleList} trouble={trouble} />}
                      {ruleList !== undefined && trouble === null && anyTrouble && <span aria-hidden className="hidden w-7 shrink-0 sm:block" />}
                      {ruleList !== undefined && <EditSegment list={ruleList} pending={!dirty && live?.listPending === true} disabled={locked} onEdit={onEditList} />}
                    </div>
                    {ARROW}
                    {exitCell("exit", rule.serverOnly ? <ExitMenu {...exitMenu} serverOnly onChange={onExit} /> : <ExitMenu {...exitMenu} onChange={onExit} />, segment)}
                    <Button type="button" data-part="remove" variant="ghost" aria-label={`Remove ${named}`} title="Remove" disabled={locked} onClick={() => onRemoveRule(i)}
                      className="text-muted-foreground hover:text-destructive hidden h-auto min-h-9 w-full rounded-none border-0 border-l border-border focus-visible:ring-inset sm:inline-flex">
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </SortableRuleRow>
                )
              })}
            </ol>
          </SortableContext>
        </DndContext>
      )}
      <Button type="button" variant="ghost" data-add-rule disabled={add.disabled} onClick={add.onPress} className="text-muted-foreground hover:text-foreground h-9 w-full justify-center gap-1.5 rounded-none sm:justify-start sm:pl-[2.375rem]">
        <PlusIcon aria-hidden />{add.words}
      </Button>
      <section aria-label="Default" className={cn("bg-muted/50 dark:bg-muted/40 flex items-stretch border-t", columns, defBlocked && FAILED_TINT)}>
        <span aria-hidden className={STRIP} />
        <div className="flex min-w-0 flex-1 flex-col sm:contents">
          <span aria-hidden className="hidden items-center justify-center sm:flex"><CornerDownRightIcon className="text-muted-foreground size-3.5" /></span>
          <span className={cn("flex h-8 items-center px-2.5 text-xs sm:h-auto sm:min-h-9", flagIncomplete && defaultExit === null ? "text-warning" : "text-muted-foreground")}>Everything else</span>
          {ARROW}
          {exitCell(undefined, defaultServerOnly ? <ExitMenu {...defaultMenu} serverOnly onChange={onChangeDefault} /> : <ExitMenu {...defaultMenu} onChange={onChangeDefault} />, defSegment)}
          <span aria-hidden className="hidden sm:block" />
        </div>
      </section>
    </div>
  )
}

/** A rule's row, which its grip drags. It moves only up and down, at its own height, and the rules it passes make way for it as it
 * goes. `still`: the grip stands but drags nothing, while the rule is the only one or the page is saving. On a phone the grip strip
 * runs down beside the row's tiers; wider, the tiers' cells are the row's own columns. */
function SortableRuleRow({ rule, n, named, still, className, children }: {
  rule: DraftRule; n: number; named: string; still: boolean; className?: string; children: ReactNode
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: rule.localKey, disabled: still })
  return (
    <li ref={setNodeRef} data-rule={rule.localKey} aria-label={`Rule ${n}`} style={{ transform: CSS.Transform.toString(transform ? { ...transform, x: 0, scaleX: 1, scaleY: 1 } : null), transition }}
      className={cn("relative flex items-stretch p-0", className, isDragging && "relative z-10 bg-background shadow-md ring-1 ring-border")}>
      <Button ref={setActivatorNodeRef} type="button" variant="ghost" data-part="drag" {...attributes} {...listeners} aria-label={`Reorder ${named}`} title="Drag to reorder" disabled={still}
        className={cn(STRIP, "h-auto self-stretch rounded-none border-0 border-r border-border p-0 text-muted-foreground focus-visible:ring-inset active:not-aria-[haspopup]:translate-y-0",
          still ? "bg-muted/15 opacity-50 cursor-default hover:bg-muted/15" : "bg-muted/25 hover:bg-muted/60 hover:text-foreground cursor-grab touch-none active:cursor-grabbing")}>
        <GripVerticalIcon aria-hidden className="size-3.5" />
      </Button>
      <div className="flex min-w-0 flex-1 flex-col sm:contents">{children}</div>
    </li>
  )
}

/** A phone's one press for a rule's own actions, so moving one never needs a drag. What an item does waits for the menu to close, so
 * the focus it then moves to is not taken back by the menu on its way out. */
function RuleActions({ named, locked, first, last, onMove, onRemove }: {
  named: string; locked: boolean; first: boolean; last: boolean; onMove: (by: -1 | 1) => void; onRemove: () => void
}) {
  const chosen = useRef<"up" | "down" | "remove" | null>(null)
  const afterClose = (e: Event) => {
    const was = chosen.current
    chosen.current = null
    if (was === null) return
    e.preventDefault()
    if (was === "remove") onRemove()
    else onMove(was === "up" ? -1 : 1)
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" data-part="actions" variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground h-8 w-9 shrink-0 rounded-none focus-visible:ring-inset sm:hidden" aria-label={`Actions for ${named}`} title="Actions" disabled={locked}>
          <EllipsisIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={afterClose}>
        <DropdownMenuItem disabled={locked || first} onSelect={() => { chosen.current = "up" }}><ChevronUpIcon />Move up</DropdownMenuItem>
        <DropdownMenuItem disabled={locked || last} onSelect={() => { chosen.current = "down" }}><ChevronDownIcon />Move down</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" disabled={locked} onSelect={() => { chosen.current = "remove" }}><Trash2Icon />Remove</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** What a rule's list's trouble is, and what fixes it, as its card says it. */
function troubleWords(list: RuleListView, trouble: ListTrouble): { headline: string; fix: string } {
  switch (trouble.kind) {
    case "failing": return { headline: "Refresh failing", fix: "Its source can't be read. Review the list." }
    case "removed": return { headline: "Removed upstream", fix: "Its profile dropped this list. Pick another list, or remove the rule." }
    case "empty": return { headline: "No entries", fix: "The list matches nothing. Edit it." }
    case "missing": {
      const missing = list.state?.missingTags ?? []
      return { headline: trouble.words, fix: missing.length > 1 ? `${missing.join(", ")}. Edit the list's tags.` : "Edit the list's tags." }
    }
  }
}

/** A rule's list's trouble, its mark beside its picker, so every row keeps one line: its card says what the trouble is and what fixes
 * it, on hover, a tap or the focus. */
function RuleTrouble({ list, trouble }: { list: RuleListView; trouble: ListTrouble }) {
  const { headline, fix } = troubleWords(list, trouble)
  const Icon = trouble.tone === "bad" ? AlertCircleIcon : AlertTriangleIcon
  const lines = [{ words: headline, drawn: <span className={TONE_TEXT[trouble.tone]}>{headline}</span> }, { words: fix, drawn: <Quiet>{fix}</Quiet> }]
  return (
    <Fact asChild lines={lines} label={`${list.name}: ${headline}. ${fix}`}>
      <button type="button" data-slot="rule-trouble" data-tone={trouble.tone}
        className={cn("inline-flex w-7 shrink-0 items-center justify-center rounded-none outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset", TONE_TEXT[trouble.tone])}>
        <Icon aria-hidden className="size-3.5" />
      </button>
    </Fact>
  )
}

/** The rule list's end of its picker: Edit, opened over the split route, which says when its update is still to reach the core. */
function EditSegment({ list, pending, disabled, onEdit }: { list: RuleListView; pending: boolean; disabled: boolean; onEdit: (id: RuleListId) => void }) {
  const Icon = pending ? ClockIcon : PencilIcon
  return (
    <Button type="button" variant="ghost" data-part="edit-list" aria-label={`Edit ${list.name}`} title={pending ? "Update pending · Edit list" : `Edit ${list.name}`} disabled={disabled}
      className="text-muted-foreground hover:text-foreground h-auto min-h-10 w-9 shrink-0 rounded-none focus-visible:ring-inset sm:min-h-9 sm:w-8" onClick={() => onEdit(list.id)}>
      <Icon aria-hidden className="size-3.5" />
    </Button>
  )
}
