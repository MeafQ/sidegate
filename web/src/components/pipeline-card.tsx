import { useRef, type ReactNode } from "react"
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, TouchSensor, useSensor, useSensors, type Announcements, type DragEndEvent, type UniqueIdentifier } from "@dnd-kit/core"
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { AlertCircleIcon, AlertTriangleIcon, ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, ClockIcon, CornerDownRightIcon, EllipsisIcon, GripVerticalIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { ExitMenu } from "@/components/exit-menu"
import { ListPicker } from "@/components/list-picker"
import { exitTroubles, useStandings } from "@/components/nav"
import type { Read } from "@/components/page"
import { RouteSegment, useRouteFacts } from "@/components/route-line"
import { listTrouble, sourceOf, type ListTrouble } from "@/lib/rule-sources"
import type { Exit, LeafExit, RuleId, RuleListId, RuleListView, ServerView, SlotView, SplitRouteView, View } from "@/lib/schema"
import { defaultRoute, exitSegment, listName, ownerOf, routeLine, ruleRoute, sameExit, type ExitSegment, type OwnerUsage, type Route } from "@/lib/slots"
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

/** Rule list → Exit, stacked on a phone. On a wider screen the two share the row, with the arrow between them. */
const PAIR = "grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:items-start sm:gap-1.5"
const ARROW = <span className="hidden h-7 items-center sm:flex" aria-hidden><ArrowRightIcon className="text-muted-foreground/60 size-3.5 shrink-0" /></span>
/* A rule's grip is a strip down its row's whole left edge, against the card's border. Beside it, on a phone, a bar of the rule's number
 * and ⋯ over its rule list and its Exit; wider, the number starts the row and Remove ends it, Everything else keeping their places so
 * every Exit ends at one right edge. */
const RULE = "relative flex items-stretch p-0"
const RULE_BODY = "grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1.5 gap-y-2 p-2 sm:flex sm:items-start sm:p-2.5"
/** The grip strip's width, which Everything else keeps as its own left edge so its columns line up with the rules'. */
const STRIP = "w-7 shrink-0 sm:w-8"
/** The row's number slot: a rule's number, Everything else's ↳, one width on every row. */
const SLOT = "flex h-7 shrink-0 items-center sm:w-5 sm:justify-center"
const RULE_PAIR = "max-sm:col-span-2 max-sm:row-start-2"
const TRAILING = "flex shrink-0 items-center max-sm:col-start-2 max-sm:row-start-1"
/* On a phone the live segment beside an Exit is as wide as what it says, so a ping is never cut. */
const SEGMENT_FITS = "max-sm:[&>:not([role=combobox])]:w-auto max-sm:[&>:not([role=combobox])]:min-w-20"
/* Faint enough that the destructive words on it keep their contrast in light mode. */
const FAILED_TINT = "bg-destructive/[0.03] dark:bg-destructive/5"

/** Unbroken 1 → 2 → 3 → Everything else pipeline card shared by edit and create modes. */
export function PipelineCard({ rules, defaultExit, defaultServerOnly = false, activeSlot, splitRoute, view, servers, list, locked, dirty, flagIncomplete, used, add, onChangeRule, onMoveRule, onRemoveRule, onChangeDefault, onNewList, onEditList, onInsertAll, menuKey, keyOf }: {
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
  menuKey: (key: string) => string
  keyOf: (usage: OwnerUsage) => string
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
    exitSegment(exit, { empty: exit !== null && emptyOwner(exit), line: live && routeLine(live, factsOf(live)), locked: dirty })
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
  const defaultMenu = {
    value: defaultExit, busy: locked, pending: applying(defLive), groups: view.groups, servers, sources: view.sources, builtIns: view.builtIns, list,
    label: `Default exit${splitRoute ? ` of ${splitRoute.name}` : ""}`, align: "end", className: "min-w-0 flex-1",
  } as const
  /* Exit's column: a phone stacks an Exit under its rule list or Everything else, after a ↳ that says where the match goes; wider,
   * the number slot shows Everything else's ↳. The live route's segment joins the Exit's end, so every row is one line. The group
   * stands with no segment too, so a change to Block or Direct keeps the Exit's control, and its focus, where it was. */
  const exitColumn = (field: string | undefined, menu: ReactNode, segment: ExitSegment, drawn: ReactNode) => (
    <div className="flex min-w-0 items-center gap-1.5" data-field={field}>
      <CornerDownRightIcon className="text-muted-foreground size-3.5 shrink-0 sm:hidden" aria-hidden />
      <ButtonGroup className={cn("w-full min-w-0 flex-1", SEGMENT_FITS)}>{menu}{segment.kind !== "none" && drawn}</ButtonGroup>
    </div>
  )
  return (
    <div className="overflow-hidden rounded-lg border">
      {rules.length > 0 && (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={dropped} accessibility={{ announcements }}>
          <SortableContext items={rules.map((r) => r.localKey)} strategy={verticalListSortingStrategy}>
            <ol aria-label="Rules" className="divide-y border-b">
              {rules.map((rule, i) => {
                const n = i + 1
                const stored = splitRoute?.rules.find((r) => r.id === rule.id)
                const live = activeSlot?.rules.find((r) => r.id === rule.id)
                const named = rule.list === null ? `rule ${n}` : `rule ${n}, ${listName(rule.list, view.ruleLists)}`
                const unchanged = stored !== undefined && stored.list === rule.list && rule.exit !== null && sameExit(stored.exit, rule.exit)
                const incomplete = rule.list === null || rule.exit === null
                const blocked = !incomplete && ((unchanged && live?.status === "failed") || (rule.exit !== null && emptyOwner(rule.exit)))
                const route = incomplete ? null : liveOf(activeSlot && live ? ruleRoute(activeSlot, live) : null, unchanged)
                const segment = segmentOf(rule.exit, route)
                /* One ExitMenu either way, so a rule whose list changes keeps its Exit's control. */
                const exitMenu = {
                  value: rule.exit, busy: locked, pending: applying(route), groups: view.groups, servers, sources: view.sources, builtIns: view.builtIns, list,
                  label: `Exit of rule ${n}`, align: "end", className: "min-w-0 flex-1",
                } as const
                const onExit = (exit: LeafExit) => onChangeRule(rule.localKey, { exit })
                const ruleList = rule.list === null ? undefined : view.ruleLists.find((l) => l.id === rule.list)
                const trouble = ruleList ? listTrouble(ruleList, sourceOf(ruleList, view.ruleSources)) : null
                return (
                  <SortableRuleRow key={rule.localKey} rule={rule} n={n} named={named} still={locked || !moves} amber={flagIncomplete && incomplete} className={cn(blocked && FAILED_TINT)}>
                    <div className={cn(PAIR, RULE_PAIR)}>
                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex min-w-0 items-center gap-1.5" data-field="list">
                          <ButtonGroup className="w-full min-w-0 flex-1">
                            <ListPicker value={rule.list} lists={view.ruleLists} sources={view.ruleSources} used={used} label={`Rule list of rule ${n}`} disabled={locked} className="min-w-0 flex-1"
                              onChange={(to) => onChangeRule(rule.localKey, { list: to })} onNew={(text) => onNewList(rule.localKey, text)} onInsertAll={(made) => onInsertAll(rule.localKey, made)} />
                            {ruleList !== undefined && <EditSegment list={ruleList} trouble={trouble} pending={!dirty && live?.listPending === true} disabled={locked} onEdit={onEditList} />}
                          </ButtonGroup>
                        </div>
                        {trouble !== null && <RuleTrouble trouble={trouble} />}
                      </div>
                      {ARROW}
                      {exitColumn("exit",
                        rule.serverOnly ? <ExitMenu {...exitMenu} serverOnly onChange={onExit} /> : <ExitMenu {...exitMenu} onChange={onExit} />,
                        segment, <RouteSegment segment={segment} route={route} menuKey={menuKey(rule.localKey)} keyOf={keyOf} view={view} servers={servers} />)}
                    </div>
                    <div className={TRAILING}>
                      <Button type="button" data-part="remove" variant="ghost" size="icon" className="text-muted-foreground hover:text-destructive max-sm:hidden" aria-label={`Remove ${named}`} title="Remove" disabled={locked} onClick={() => onRemoveRule(i)}>
                        <Trash2Icon />
                      </Button>
                      <RuleActions named={named} locked={locked} first={i === 0} last={i === rules.length - 1}
                        onMove={(by) => onMoveRule(i, i + by, "actions")} onRemove={() => onRemoveRule(i)} />
                    </div>
                  </SortableRuleRow>
                )
              })}
            </ol>
          </SortableContext>
        </DndContext>
      )}
      <Button type="button" variant="ghost" data-add-rule disabled={add.disabled} onClick={add.onPress} className="h-9 w-full justify-center gap-1.5 rounded-none text-muted-foreground hover:text-foreground">
        <PlusIcon aria-hidden />{add.words}
      </Button>
      <section aria-label="Default" className={cn("bg-muted/50 dark:bg-muted/40 flex items-stretch border-t", defBlocked && FAILED_TINT)}>
        <span aria-hidden className={STRIP} />
        <div className="flex min-w-0 flex-1 items-start gap-1.5 p-2 sm:p-2.5">
          <span aria-hidden className={cn(SLOT, "max-sm:hidden")}><CornerDownRightIcon className="text-muted-foreground size-3.5" /></span>
          <div className={PAIR}>
            <span className={cn("flex items-center text-xs sm:h-7 sm:px-2", flagIncomplete && defaultExit === null ? "text-warning" : "text-muted-foreground")}>Everything else</span>
            {ARROW}
            {exitColumn(undefined,
              defaultServerOnly ? <ExitMenu {...defaultMenu} serverOnly onChange={onChangeDefault} /> : <ExitMenu {...defaultMenu} onChange={onChangeDefault} />,
              defSegment, <RouteSegment segment={defSegment} route={defLive} menuKey={activeSlot?.id ?? "default"} keyOf={keyOf} view={view} servers={servers} />)}
          </div>
          <span aria-hidden className="shrink-0 max-sm:hidden sm:w-7" />
        </div>
      </section>
    </div>
  )
}

/** A rule's row, which its grip drags. It moves only up and down, at its own height, and the rules it passes make way for it as it
 * goes. `still`: the grip stands but drags nothing, while the rule is the only one or the page is saving. */
function SortableRuleRow({ rule, n, named, still, amber, className, children }: {
  rule: DraftRule; n: number; named: string; still: boolean; amber: boolean; className?: string; children: ReactNode
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: rule.localKey, disabled: still })
  return (
    <li ref={setNodeRef} data-rule={rule.localKey} aria-label={`Rule ${n}`} style={{ transform: CSS.Transform.toString(transform ? { ...transform, x: 0, scaleX: 1, scaleY: 1 } : null), transition }}
      className={cn(RULE, className, isDragging && "relative z-10 bg-background shadow-md ring-1 ring-border")}>
      <Button ref={setActivatorNodeRef} type="button" variant="ghost" data-part="drag" {...attributes} {...listeners} aria-label={`Reorder ${named}`} title="Drag to reorder" disabled={still}
        className={cn(STRIP, "h-auto self-stretch rounded-none border-0 border-r border-border p-0 text-muted-foreground focus-visible:ring-inset active:not-aria-[haspopup]:translate-y-0",
          still ? "bg-muted/15 opacity-50 cursor-default hover:bg-muted/15" : "bg-muted/25 hover:bg-muted/60 hover:text-foreground cursor-grab touch-none active:cursor-grabbing")}>
        <GripVerticalIcon aria-hidden className="size-3.5" />
      </Button>
      <div className={RULE_BODY}>
        <span className={cn(SLOT, "max-sm:col-start-1 max-sm:row-start-1")}>
          <span className={cn("text-[11px] leading-none font-medium tabular-nums select-none", amber ? "text-warning" : "text-muted-foreground")}><span className="sm:hidden">Rule </span>{n}</span>
        </span>
        {children}
      </div>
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
        <Button type="button" data-part="actions" variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground sm:hidden" aria-label={`Actions for ${named}`} title="Actions" disabled={locked}>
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

const SEGMENT_TONES = {
  bad: "text-destructive bg-destructive/10 hover:bg-destructive/15 hover:text-destructive",
  warn: "text-warning bg-warning/10 hover:bg-warning/15 hover:text-warning",
  quiet: "text-muted-foreground hover:text-foreground",
} as const

/** What a rule's list's trouble says under its picker, so its mark on Edit is never a guess. */
const TROUBLE_WORDS = { removed: "List removed upstream", empty: "List has no entries", failing: "List refresh failing" } as const

function RuleTrouble({ trouble }: { trouble: ListTrouble }) {
  const Icon = trouble.tone === "bad" ? AlertCircleIcon : AlertTriangleIcon
  return (
    <span data-slot="rule-trouble" className={cn("flex min-w-0 items-center gap-1 text-[11px] leading-tight", trouble.tone === "bad" ? "text-destructive" : "text-warning")}>
      <Icon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{trouble.kind === "missing" ? trouble.words : TROUBLE_WORDS[trouble.kind]}</span>
    </span>
  )
}

/** The rule list's end of its picker: Edit, opened over the split route, which takes the list's trouble when it has one, or says its
 * update is still to reach the core. A failing refresh keeps the pencil, as the line under the picker says it. */
function EditSegment({ list, trouble, pending, disabled, onEdit }: { list: RuleListView; trouble: ListTrouble | null; pending: boolean; disabled: boolean; onEdit: (id: RuleListId) => void }) {
  const [tone, icon, title] = trouble?.kind === "removed" ? ["bad", AlertCircleIcon, "Removed upstream · Review list"] as const
    : trouble?.kind === "empty" ? ["bad", AlertCircleIcon, "No entries · Edit list"] as const
    : trouble?.kind === "missing" ? [trouble.tone === "bad" ? "bad" : "warn", trouble.tone === "bad" ? AlertCircleIcon : AlertTriangleIcon, `${trouble.words} · Edit tags`] as const
    : trouble?.kind === "failing" ? ["quiet", PencilIcon, "Refresh failing · Review list"] as const
    : pending ? ["quiet", ClockIcon, "Update pending · Edit list"] as const
    : ["quiet", PencilIcon, `Edit ${list.name}`] as const
  const Icon = icon
  return (
    <Button type="button" variant="outline" size="icon" data-part="edit-list" className={cn("shrink-0", SEGMENT_TONES[tone])} aria-label={`Edit ${list.name}`} title={title} disabled={disabled}
      onClick={() => onEdit(list.id)}>
      <Icon aria-hidden className="size-3.5" />
    </Button>
  )
}
