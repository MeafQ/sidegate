import { useRef, useState, type PointerEvent, type ReactNode } from "react"
import { AlertCircleIcon, AlertTriangleIcon, ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, ClockIcon, CornerDownRightIcon, GripVerticalIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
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

/** What to focus once the pipeline has drawn what a press did: a control of the rule at a key, or Add rule. */
export type Focus = { readonly key: string; readonly part: "up" | "down" | "remove" | "list" | "exit" } | "add"

/** A rule dragged by its grip: where it was, where it goes as the pointer stands, the pointer's travel, and each rule's middle as the
 * drag began, which the dragged rule's middle passes to take another's place. */
type Drag = { readonly from: number; readonly to: number; readonly startY: number; readonly dy: number; readonly mids: readonly number[] }

/** What the card's add row says and does. */
export type AddRow = { words: string; disabled: boolean; onPress: () => void }

/** Rule list → Exit, stacked on a phone. On a wider screen the two share the row, with the arrow between them. */
const PAIR = "grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:items-start sm:gap-1.5"
const ARROW = <span className="hidden h-7 items-center sm:flex" aria-hidden><ArrowRightIcon className="text-muted-foreground/60 size-3.5 shrink-0" /></span>
/* A phone's selectors and a rule's own buttons are 40px tall to tap, and 28px on a wider screen. */
const TAP = "h-10 sm:h-7"
const TRAIL = "size-10 sm:size-7"
/* A rule on a phone is a bar of its number, grip, ↑ ↓ and Remove over its rule list and its Exit, which take the card's whole width.
 * Wider, the number and grip are its rail, and ↑ ↓ and Remove come after its Exit, Everything else keeping their width empty so every
 * Exit ends at one right edge. The rule's own box is `contents` on a phone, so its parts are the rule's grid cells. */
const RULE = "relative grid grid-cols-[auto_minmax(0,1fr)_auto] sm:flex"
const RULE_BODY = "contents sm:flex sm:min-w-0 sm:flex-1 sm:items-start sm:gap-1.5 sm:p-2.5"
const RULE_RAIL = "max-sm:col-start-1 max-sm:row-start-1 max-sm:w-auto max-sm:flex-row max-sm:justify-start max-sm:gap-1 max-sm:self-center max-sm:border-r-0 max-sm:bg-transparent max-sm:py-1 max-sm:pl-2.5"
const RULE_PAIR = "max-sm:col-span-3 max-sm:row-start-2 max-sm:px-2 max-sm:pb-2"
const TRAILING = "flex shrink-0 items-center gap-1 max-sm:gap-2 max-sm:col-start-3 max-sm:row-start-1 max-sm:pt-1 max-sm:pr-2 sm:self-center"
const TRAILING_WIDTH = { moves: "w-22", alone: "w-7" } as const
/* On a phone the live segment beside an Exit is as wide as what it says, so a ping is never cut. */
const SEGMENT_FITS = "max-sm:[&>:not([role=combobox])]:w-auto max-sm:[&>:not([role=combobox])]:min-w-20"
/* Faint enough that the destructive words on it keep their contrast in light mode. */
const FAILED_TINT = "bg-destructive/[0.03] dark:bg-destructive/5"
const MOVE = "text-muted-foreground hover:text-foreground"
const APART = "max-sm:rounded-md! max-sm:border!"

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
  /** A rule from its place to another, by its ↑ ↓ or dragged by its grip. */
  onMoveRule: (from: number, to: number) => void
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
  const railBase = "bg-muted/25 flex w-8 shrink-0 flex-col items-center justify-center border-r select-none"
  const defUnchanged = splitRoute !== null && defaultExit !== null && sameExit(splitRoute.default, defaultExit)
  const defRoute = activeSlot ? defaultRoute(activeSlot, view.splitRoutes) : null
  const defBlocked = (defUnchanged && defRoute?.status === "failed") || (defaultExit !== null && emptyOwner(defaultExit))
  const moves = rules.length > 1
  /* A rule's grip drags it: the pointer is held to the grip, the rule follows it, and a line says where it lands on release. */
  const ruleRows = useRef<HTMLOListElement>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const grab = (i: number, e: PointerEvent<HTMLElement>) => {
    if (locked || !moves || e.button !== 0 || ruleRows.current === null) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    const mids = [...ruleRows.current.children].map((el) => { const box = el.getBoundingClientRect(); return box.top + box.height / 2 })
    setDrag({ from: i, to: i, startY: e.clientY, dy: 0, mids })
  }
  const pull = (e: PointerEvent<HTMLElement>) => setDrag((d) => {
    if (d === null) return d
    const dy = e.clientY - d.startY
    return { ...d, dy, to: d.mids.filter((mid, j) => j !== d.from && mid < d.mids[d.from] + dy).length }
  })
  const drop = () => {
    if (drag !== null && drag.to !== drag.from && !locked) onMoveRule(drag.from, drag.to)
    setDrag(null)
  }
  /* The gap the dragged rule lands in, by the rules' places as they stand: before rule `gap`, or after the last. */
  const gap = drag === null || drag.to === drag.from ? null : drag.to < drag.from ? drag.to : drag.to + 1
  const defLive = liveOf(defRoute, defUnchanged)
  const defSegment = segmentOf(defaultExit, defLive)
  const defaultMenu = {
    value: defaultExit, busy: locked, pending: applying(defLive), groups: view.groups, servers, sources: view.sources, builtIns: view.builtIns, list,
    label: `Default exit${splitRoute ? ` of ${splitRoute.name}` : ""}`, align: "end", factSide: "left", className: cn("min-w-0 flex-1", TAP),
  } as const
  /* Exit's column: a phone stacks an Exit under its rule list or Everything else, after a ↳ that says where the match goes; wider,
   * the rail shows Everything else's ↳. The live route's segment joins the Exit's end, so every row is one line. The group
   * stands with no segment too, so a change to Block or Direct keeps the Exit's control, and its focus, where it was. */
  const exitColumn = (field: string | undefined, menu: ReactNode, segment: ExitSegment, drawn: ReactNode) => (
    <div className="flex min-w-0 items-center gap-1.5" data-field={field}>
      <CornerDownRightIcon className="text-muted-foreground size-3.5 shrink-0 sm:hidden" aria-hidden />
      <ButtonGroup className={cn("w-full min-w-0 flex-1", SEGMENT_FITS)}>{menu}{segment.kind !== "none" && drawn}</ButtonGroup>
    </div>
  )
  return (
    <div className="divide-y overflow-hidden rounded-lg border">
      {rules.length > 0 && (
        <ol ref={ruleRows} aria-label="Rules" className="divide-y">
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
            const amber = flagIncomplete && incomplete
            /* One ExitMenu either way, so a rule whose list changes keeps its Exit's control. */
            const exitMenu = {
              value: rule.exit, busy: locked, pending: applying(route), groups: view.groups, servers, sources: view.sources, builtIns: view.builtIns, list,
              label: `Exit of rule ${n}`, align: "end", factSide: "left", className: cn("min-w-0 flex-1", TAP),
            } as const
            const onExit = (exit: LeafExit) => onChangeRule(rule.localKey, { exit })
            const ruleList = rule.list === null ? undefined : view.ruleLists.find((l) => l.id === rule.list)
            const trouble = ruleList ? listTrouble(ruleList, sourceOf(ruleList, view.ruleSources)) : null
            return (
              <li key={rule.localKey} data-rule={rule.localKey} aria-label={`Rule ${n}`}
                className={cn(RULE, blocked && FAILED_TINT, drag?.from === i && "bg-background ring-ring/40 z-10 shadow-md ring-1",
                  gap === i && "before:bg-primary before:absolute before:inset-x-0 before:-top-px before:z-20 before:h-0.5",
                  gap === rules.length && i === rules.length - 1 && "after:bg-primary after:absolute after:inset-x-0 after:-bottom-px after:z-20 after:h-0.5")}
                style={drag?.from === i ? { transform: `translateY(${drag.dy}px)` } : undefined}>
                <div aria-hidden title={moves && !locked ? "Drag to reorder" : undefined}
                  className={cn(railBase, "gap-0.5", RULE_RAIL, moves && !locked && "cursor-grab touch-none", drag?.from === i && "cursor-grabbing")}
                  onPointerDown={(e) => grab(i, e)} onPointerMove={drag?.from === i ? pull : undefined} onPointerUp={drop} onPointerCancel={() => setDrag(null)}>
                  {moves && <GripVerticalIcon className={cn("text-muted-foreground/70 size-3.5", locked && "opacity-35")} />}
                  <span className={cn("text-[11px] leading-none font-medium tabular-nums", amber ? "text-warning" : "text-muted-foreground")}><span className="sm:hidden">Rule </span>{n}</span>
                </div>
                <div className={RULE_BODY}>
                  <div className={cn(PAIR, RULE_PAIR)}>
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex min-w-0 items-center gap-1.5" data-field="list">
                        <ButtonGroup className="w-full min-w-0 flex-1">
                          <ListPicker value={rule.list} lists={view.ruleLists} sources={view.ruleSources} used={used} label={`Rule list of rule ${n}`} disabled={locked} className={cn("min-w-0 flex-1", TAP)}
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
                    {moves && (
                      /* On a phone ↑ and ↓ stand 8px apart, each in a frame of its own, as Remove stands from them. */
                      <ButtonGroup className="max-sm:gap-2">
                        <Button type="button" data-part="up" variant="outline" size="icon" className={cn(MOVE, TRAIL, APART)} aria-label={`Move ${named} up`} title="Move up" disabled={locked || i === 0} onClick={() => onMoveRule(i, i - 1)}>
                          <ChevronUpIcon aria-hidden />
                        </Button>
                        <Button type="button" data-part="down" variant="outline" size="icon" className={cn(MOVE, TRAIL, APART)} aria-label={`Move ${named} down`} title="Move down" disabled={locked || i === rules.length - 1} onClick={() => onMoveRule(i, i + 1)}>
                          <ChevronDownIcon aria-hidden />
                        </Button>
                      </ButtonGroup>
                    )}
                    <Button type="button" data-part="remove" variant="ghost" size="icon" className={cn("text-muted-foreground hover:text-destructive", TRAIL)} aria-label={`Remove ${named}`} title="Remove" disabled={locked} onClick={() => onRemoveRule(i)}>
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                </div>
              </li>
            )
          })}
        </ol>
      )}
      <button type="button" data-add-rule disabled={add.disabled} onClick={add.onPress} className="group/add flex w-full p-2 text-xs outline-none disabled:pointer-events-none disabled:opacity-50 sm:p-2.5">
        <span className={cn(TAP, "border-foreground/25 text-foreground/75 flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md border border-dashed px-2.5 font-medium transition-colors group-hover/add:border-foreground/45 group-hover/add:bg-muted/50 group-hover/add:text-foreground group-focus-visible/add:border-ring group-focus-visible/add:ring-ring/30 group-focus-visible/add:ring-2")}>
          <PlusIcon className="size-3.5 shrink-0" aria-hidden /><span>{add.words}</span>
        </span>
      </button>
      <section aria-label="Default" className={cn("bg-muted/20 flex", defBlocked && FAILED_TINT)}>
        <div className={cn(railBase, "max-sm:hidden")}>
          <CornerDownRightIcon className="text-muted-foreground size-3.5" aria-hidden />
        </div>
        <div className="flex min-w-0 flex-1 items-start gap-1.5 p-2 sm:p-2.5">
          <div className={PAIR}>
            <span className={cn("flex items-center text-xs sm:h-7 sm:px-2", flagIncomplete && defaultExit === null ? "text-warning" : "text-muted-foreground")}>Everything else</span>
            {ARROW}
            {exitColumn(undefined,
              defaultServerOnly ? <ExitMenu {...defaultMenu} serverOnly onChange={onChangeDefault} /> : <ExitMenu {...defaultMenu} onChange={onChangeDefault} />,
              defSegment, <RouteSegment segment={defSegment} route={defLive} menuKey={activeSlot?.id ?? "default"} keyOf={keyOf} view={view} servers={servers} />)}
          </div>
          <span aria-hidden className={cn("shrink-0 max-sm:hidden", TRAILING_WIDTH[moves ? "moves" : "alone"])} />
        </div>
      </section>
    </div>
  )
}

const SEGMENT_TONES = {
  bad: "text-destructive border-destructive/35 bg-destructive/10 hover:bg-destructive/15 hover:text-destructive",
  warn: "text-warning border-warning/35 bg-warning/10 hover:bg-warning/15 hover:text-warning",
  quiet: "text-muted-foreground hover:text-foreground",
  /* A failing refresh, said in amber under the picker already: Edit keeps its pencil, edged in amber. */
  edge: "text-muted-foreground hover:text-foreground border-warning/50",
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
    : trouble?.kind === "failing" ? ["edge", PencilIcon, "Refresh failing · Review list"] as const
    : pending ? ["quiet", ClockIcon, "Update pending · Edit list"] as const
    : ["quiet", PencilIcon, `Edit ${list.name}`] as const
  const Icon = icon
  return (
    <Button type="button" variant="outline" size="icon" data-part="edit-list" className={cn("size-10 shrink-0 sm:size-7", SEGMENT_TONES[tone])} aria-label={`Edit ${list.name}`} title={title} disabled={disabled}
      onClick={() => onEdit(list.id)}>
      <Icon aria-hidden className="size-3.5" />
    </Button>
  )
}
