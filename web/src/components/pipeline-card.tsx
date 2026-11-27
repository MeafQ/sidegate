import type { ReactNode } from "react"
import { AlertCircleIcon, AlertTriangleIcon, ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, ClockIcon, CornerDownRightIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { ExitMenu } from "@/components/exit-menu"
import { ListPicker } from "@/components/list-picker"
import { exitTroubles, useStandings } from "@/components/nav"
import type { Read } from "@/components/page"
import { RouteSegment, useRouteFacts } from "@/components/route-line"
import { listTrouble, sourceOf } from "@/lib/rule-sources"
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

/** What the card's add row says and does. */
export type AddRow = { words: string; disabled: boolean; onPress: () => void }

/** Rule list → Exit, stacked on a phone. On a wider screen the two share the row, with the arrow between them. */
const PAIR = "grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:items-start sm:gap-1.5"
const ARROW = <span className="hidden h-7 items-center sm:flex" aria-hidden><ArrowRightIcon className="text-muted-foreground/60 size-3.5 shrink-0" /></span>
/* A phone's selectors are 36px tall to tap. Remove is size-7 everywhere, with a hit area grown past 36px on a phone. */
const TAP = "h-9 sm:h-7"
const TRAIL = "size-7"
const REMOVE_TARGET = "relative after:absolute max-sm:after:-inset-1.5"
/* Faint enough that the destructive words on it keep their contrast in light mode. */
const FAILED_TINT = "bg-destructive/[0.03] dark:bg-destructive/5"

/** Unbroken 1 → 2 → 3 → Everything else pipeline card shared by edit and create modes. */
export function PipelineCard({ rules, defaultExit, activeSlot, splitRoute, view, servers, list, locked, dirty, flagIncomplete, used, add, onChangeRule, onMoveRule, onRemoveRule, onChangeDefault, onNewList, onEditList, onInsertAll, menuKey, keyOf }: {
  rules: readonly DraftRule[]
  defaultExit: LeafExit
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
  /** The row between the rules and Everything else: Add rule, or Create rule list while no list has entries to match. */
  add: AddRow
  onChangeRule: (key: string, patch: Partial<DraftRule>) => void
  onMoveRule: (i: number, by: -1 | 1) => void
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
  const railBase = "bg-muted/25 flex w-8 sm:w-7 shrink-0 flex-col border-r select-none"
  const railButton = "text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:bg-muted/60 flex h-5 w-full shrink-0 items-center justify-center outline-none transition-colors sm:h-4 disabled:pointer-events-none disabled:opacity-35"
  const defUnchanged = splitRoute !== null && sameExit(splitRoute.default, defaultExit)
  const defRoute = activeSlot ? defaultRoute(activeSlot, view.splitRoutes) : null
  const defBlocked = (defUnchanged && defRoute?.status === "failed") || emptyOwner(defaultExit)
  const defLive = liveOf(defRoute, defUnchanged)
  const defSegment = segmentOf(defaultExit, defLive)
  /* Exit's column: a phone stacks a rule's Exit under its rule list, after a ↳ that says where the match goes. Everything else's
   * rail already shows ↳, so its Exit has none. The live route's segment joins the Exit's end, so every row is one line. The group
   * stands with no segment too, so a change to Block or Direct keeps the Exit's control, and its focus, where it was. */
  const exitColumn = (field: string | undefined, menu: ReactNode, segment: ExitSegment, drawn: ReactNode) => (
    <div className="flex min-w-0 items-center gap-1.5" data-field={field}>
      {field !== undefined && <CornerDownRightIcon className="text-muted-foreground size-3.5 shrink-0 sm:hidden" aria-hidden />}
      <ButtonGroup className="w-full min-w-0 flex-1">{menu}{segment.kind !== "none" && drawn}</ButtonGroup>
    </div>
  )
  return (
    <div className="divide-y overflow-hidden rounded-lg border">
      {rules.length > 0 && (
        <ol aria-label="Rules" className="divide-y">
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
            return (
              <li key={rule.localKey} data-rule={rule.localKey} aria-label={`Rule ${n}`} className={cn("flex", blocked && FAILED_TINT)}>
                {rules.length > 1 ? (
                  <div className={cn(railBase, "justify-center gap-0.5 py-1")}>
                    <button type="button" data-part="up" aria-label={`Move ${named} up`} title="Move up" disabled={locked || i === 0} onClick={() => onMoveRule(i, -1)} className={railButton}>
                      <ChevronUpIcon className="size-3.5 sm:size-3" aria-hidden />
                    </button>
                    <span aria-hidden className={cn("text-center text-[10px] leading-none font-medium tabular-nums", amber ? "text-warning" : "text-muted-foreground")}>{n}</span>
                    <button type="button" data-part="down" aria-label={`Move ${named} down`} title="Move down" disabled={locked || i === rules.length - 1} onClick={() => onMoveRule(i, 1)} className={railButton}>
                      <ChevronDownIcon className="size-3.5 sm:size-3" aria-hidden />
                    </button>
                  </div>
                ) : (
                  <div className={cn(railBase, "items-center justify-center")}>
                    <span aria-hidden className={cn("text-[11px] font-medium tabular-nums", amber ? "text-warning" : "text-muted-foreground")}>{n}</span>
                  </div>
                )}
                <div className="flex min-w-0 flex-1 items-start gap-1.5 p-2 sm:p-2.5">
                  <div className={PAIR}>
                    <div className="flex min-w-0 items-center gap-1.5" data-field="list">
                      <ButtonGroup className="w-full min-w-0 flex-1">
                        <ListPicker value={rule.list} lists={view.ruleLists} sources={view.ruleSources} used={used} label={`Rule list of rule ${n}`} disabled={locked} className={cn("min-w-0 flex-1", TAP)}
                          onChange={(to) => onChangeRule(rule.localKey, { list: to })} onNew={(text) => onNewList(rule.localKey, text)} onInsertAll={(made) => onInsertAll(rule.localKey, made)} />
                        {rule.list !== null && <EditSegment list={view.ruleLists.find((l) => l.id === rule.list)} view={view} pending={!dirty && live?.listPending === true} disabled={locked} onEdit={onEditList} />}
                      </ButtonGroup>
                    </div>
                    {ARROW}
                    {exitColumn("exit",
                      rule.serverOnly ? <ExitMenu {...exitMenu} serverOnly onChange={onExit} /> : <ExitMenu {...exitMenu} onChange={onExit} />,
                      segment, <RouteSegment segment={segment} route={route} menuKey={menuKey(rule.localKey)} keyOf={keyOf} view={view} servers={servers} />)}
                  </div>
                  <Button type="button" data-part="remove" variant="ghost" size="icon" className={cn("text-muted-foreground hover:text-destructive shrink-0 self-center", TRAIL, REMOVE_TARGET)} aria-label={`Remove ${named}`} title="Remove" disabled={locked} onClick={() => onRemoveRule(i)}>
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              </li>
            )
          })}
        </ol>
      )}
      <button type="button" data-add-rule disabled={add.disabled} onClick={add.onPress} className="group/add flex w-full text-left text-xs outline-none disabled:pointer-events-none disabled:opacity-50">
        <span aria-hidden className={railBase} />
        <span className="flex min-w-0 flex-1 items-center gap-1.5 p-2 sm:p-2.5">
          <span className={cn(TAP, "border-foreground/25 text-foreground/75 flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-dashed px-2.5 font-medium transition-colors group-hover/add:border-foreground/45 group-hover/add:bg-muted/50 group-hover/add:text-foreground group-focus-visible/add:border-ring group-focus-visible/add:ring-ring/30 group-focus-visible/add:ring-2")}>
            <PlusIcon className="size-3.5 shrink-0" aria-hidden /><span>{add.words}</span>
          </span>
          <span aria-hidden className={cn("shrink-0", TRAIL)} />
        </span>
      </button>
      <section aria-label="Default" className={cn("bg-muted/20 flex", defBlocked && FAILED_TINT)}>
        <div className={cn(railBase, "items-center justify-center")}>
          <CornerDownRightIcon className="text-muted-foreground size-3.5" aria-hidden />
        </div>
        <div className="flex min-w-0 flex-1 items-start gap-1.5 p-2 sm:p-2.5">
          <div className={PAIR}>
            <span className="text-muted-foreground flex items-center text-xs sm:h-7 sm:px-2">Everything else</span>
            {ARROW}
            {exitColumn(undefined,
              <ExitMenu value={defaultExit} onChange={onChangeDefault} busy={locked} pending={applying(defLive)} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
                label={`Default exit${splitRoute ? ` of ${splitRoute.name}` : ""}`} align="end" factSide="left" className={cn("min-w-0 flex-1", TAP)} />,
              defSegment, <RouteSegment segment={defSegment} route={defLive} menuKey={activeSlot?.id ?? "default"} keyOf={keyOf} view={view} servers={servers} />)}
          </div>
          {/* Remove's place, so every Exit ends at one right edge. */}
          <span aria-hidden className={cn("shrink-0", TRAIL)} />
        </div>
      </section>
    </div>
  )
}

const SEGMENT_TONES = {
  bad: "text-destructive border-destructive/35 bg-destructive/10 hover:bg-destructive/15 hover:text-destructive",
  warn: "text-warning border-warning/35 bg-warning/10 hover:bg-warning/15 hover:text-warning",
  quiet: "text-muted-foreground hover:text-foreground",
} as const

/** The rule list's end of its picker: Edit, opened over the split route, which takes the list's trouble when it has one, or says its
 * update is still to reach the core. */
function EditSegment({ list, view, pending, disabled, onEdit }: { list: RuleListView | undefined; view: View; pending: boolean; disabled: boolean; onEdit: (id: RuleListId) => void }) {
  if (list === undefined) return null
  const trouble = listTrouble(list, sourceOf(list, view.ruleSources))
  const [tone, icon, title] = trouble?.kind === "removed" ? ["bad", AlertCircleIcon, "Removed upstream · Review list"] as const
    : trouble?.kind === "empty" ? ["bad", AlertCircleIcon, "No entries · Edit list"] as const
    : trouble?.kind === "missing" ? [trouble.tone === "bad" ? "bad" : "warn", trouble.tone === "bad" ? AlertCircleIcon : AlertTriangleIcon, `${trouble.words} · Edit tags`] as const
    : trouble?.kind === "failing" ? ["warn", AlertTriangleIcon, "Refresh failing · Review list"] as const
    : pending ? ["quiet", ClockIcon, "Update pending · Edit list"] as const
    : ["quiet", PencilIcon, `Edit ${list.name}`] as const
  const Icon = icon
  return (
    <Button type="button" variant="outline" size="icon" data-part="edit-list" className={cn("size-9 shrink-0 sm:size-7", SEGMENT_TONES[tone])} aria-label={`Edit ${list.name}`} title={title} disabled={disabled}
      onClick={() => onEdit(list.id)}>
      <Icon aria-hidden className="size-3.5" />
    </Button>
  )
}
