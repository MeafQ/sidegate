import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, useBlocker, useLocation, useNavigate, useParams } from "react-router"
import { AlertCircleIcon, AlertTriangleIcon, ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, ClockIcon, CornerDownRightIcon, InfoIcon, PencilIcon, PlusIcon, RotateCcwIcon, SplitIcon, Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { FieldError } from "@/components/ui/field"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Rows, type Line } from "@/components/card"
import { DeleteDialog } from "@/components/delete-dialog"
import { ExitMenu } from "@/components/exit-menu"
import { ListPicker } from "@/components/list-picker"
import { NameEdit } from "@/components/name-edit"
import { exitTroubles, useStandings } from "@/components/nav"
import { Loaded, useRead, type Read } from "@/components/page"
import { RouteSegment, useRouteFacts } from "@/components/route-line"
import { AddRuleList, EditRuleList } from "@/components/rule-list-dialog"
import { NotFound } from "@/components/slot-board"
import { NoAnswer } from "@/components/source-details"
import { DeleteButton } from "@/components/source-heading"
import { useSplitRouteWrite, type RenameFrom } from "@/components/split-route-write"
import { Quiet, SlotDot } from "@/components/status"
import { OpenMenus } from "@/components/switch-menu"
import { say } from "@/components/toast"
import { actions, newId, type ItemWay } from "@/lib/api"
import { counted } from "@/lib/format"
import { insertedRules, type InsertedRule } from "@/lib/rule-profile"
import { listTrouble, sourceOf } from "@/lib/rule-sources"
import { serversRead, stateRead, useServerIndex } from "@/lib/queries"
import type { Exit, LeafExit, RuleId, RuleListId, RuleListView, ServerView, SlotRuleInput, SlotView, SplitRouteInput, SplitRouteView, View } from "@/lib/schema"
import { defaultRoute, exitSegment, exitWords, listName, ownerOf, routeLine, ruleRoute, sameExit, splitRouteAt, toRuleInput, type ExitSegment, type OwnerUsage, type Route } from "@/lib/slots"
import { noServers, splitRouteRefusalWords } from "@/lib/troubles"
import { useForm } from "@/lib/use-write"
import type { ControlKey, Form } from "@/lib/write"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>

/** The most rules a split route takes. */
const MOST_RULES = 32

/** One rule as the page edits it: its list and Exit, null until picked, and its id, null until the daemon names it. `localKey` is the
 * page's alone and stays the rule's through every move, pick and Save, so its row and what is focused in it stay too. `serverOnly`:
 * a profile's proxied list put in by an import, whose Exit is a server's until its list changes. */
type DraftRule = { readonly localKey: string; readonly id: RuleId | null; readonly list: RuleListId | null; readonly exit: LeafExit | null; readonly serverOnly?: boolean }

/** A rule with `patch` on it: a new list is no import's any more. */
const patched = (rule: DraftRule, patch: Partial<DraftRule>): DraftRule =>
  ({ ...rule, ...patch, serverOnly: patch.list !== undefined && patch.list !== rule.list ? undefined : rule.serverOnly })

/** A split route as one form. */
type SplitRouteDraft = { name: string; default: LeafExit; rules: readonly DraftRule[] }

/** Concise matching summary shown when the header info icon is toggled. */
const MATCHING: readonly Line[] = [
  { name: "Order", words: "First match wins; the rest goes to Everything else." },
  { name: "Domains & UDP", words: "Domains match on TCP; UDP 443 is blocked so browsers fall back. UDP matches IPv4 rules only." },
  { name: "Offline exits", words: "An offline exit blocks its traffic. All offline closes the VPN Client." },
  { name: "Reconnects", words: "Saving rules or exits reconnects slots using this route. Renames and list refreshes don't." },
]

const complete = (rule: DraftRule): rule is DraftRule & { list: RuleListId; exit: LeafExit } => rule.list !== null && rule.exit !== null

/** The rules with an import's at the rule `to`, or after the rest while that rule is gone. `replace`: the first takes that rule's place
 * and keeps its key, with the import's own Exit: a proxied list's is the owner's to pick, never the Exit the rule had. Otherwise they
 * go in after it, and it stays as it is. Null when they no longer fit the cap: the draft then keeps every rule it has. */
function withInserted(rules: readonly DraftRule[], to: string | null, made: readonly InsertedRule[], replace: boolean): DraftRule[] | null {
  const at = to === null ? -1 : rules.findIndex((r) => r.localKey === to)
  const takes = replace && at >= 0
  if (rules.length - (takes ? 1 : 0) + made.length > MOST_RULES) return null
  const fresh = made.map((r, i): DraftRule => {
    const rule = { list: r.list, exit: r.exit, serverOnly: r.proxied || undefined }
    return i === 0 && takes ? { ...rules[at], ...rule } : { localKey: newId(), id: null, ...rule }
  })
  return takes ? rules.toSpliced(at, 1, ...fresh) : at >= 0 ? rules.toSpliced(at + 1, 0, ...fresh) : [...rules, ...fresh]
}

/** Says an import's lists, made now or before, were not inserted, as the split route is full. */
const NO_ROOM = "split-route:no-room" as ControlKey
const sayNoRoom = (made: readonly InsertedRule[], added: boolean) => say({
  id: NO_ROOM, mark: "danger", what: added ? `${counted(made.length, "list")} added to Rule lists` : `${counted(made.length, "list")} not inserted`,
  why: `This split route is at its ${MOST_RULES}-rule limit, so they weren't inserted.`, muted: null, button: null, stays: true,
}, () => {})

/** How many rules a New rule list may insert: what the cap leaves, and the place of the rule it fills. */
const roomFor = (rules: readonly DraftRule[], to: string | null) => MOST_RULES - rules.length + (to === null ? 0 : 1)

/** Where focus goes once an import's rules stand: the first whose Exit is still to pick, or else the first. */
const insertedFocus = (rules: readonly DraftRule[], before: readonly DraftRule[]): Focus | null => {
  const fresh = rules.filter((r) => !before.includes(r))
  const to = fresh.find((r) => r.exit === null) ?? fresh[0]
  return to ? { key: to.localKey, part: "exit" } : null
}
const ruleInputs = (rules: readonly DraftRule[]): SlotRuleInput[] => rules.filter(complete).map(toRuleInput)

/** Whether another split route already holds `name`, in any casing. */
const isSplitNameTaken = (name: string, splitRoutes: readonly SplitRouteView[], except?: SplitRouteView["id"]): boolean => {
  const key = name.trim().toLowerCase()
  return key !== "" && splitRoutes.some((s) => s.id !== except && s.name.trim().toLowerCase() === key)
}
function freeSplitName(splitRoutes: readonly SplitRouteView[]): string {
  const taken = new Set(splitRoutes.map((s) => s.name.toLowerCase()))
  let name = "New split route"
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `New split route ${n}`
  return name
}

/** What to focus once the pipeline has drawn what a press did: a control of the rule at a key, or Add rule. */
type Focus = { readonly key: string; readonly part: "up" | "down" | "remove" | "list" | "exit" } | "add"

/** What the card's add row says and does. */
type AddRow = { words: string; disabled: boolean; onPress: () => void }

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
function PipelineCard({ rules, defaultExit, activeSlot, splitRoute, view, servers, list, locked, dirty, flagIncomplete, used, add, onChangeRule, onMoveRule, onRemoveRule, onChangeDefault, onNewList, onEditList, onInsertAll, menuKey, keyOf }: {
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

/** Add rule, or Create rule list while no list has entries and no rule stands yet. At the cap it says so. */
const addRow = (canRule: boolean, out: boolean, count: number, rule: () => void, newList: () => void): AddRow =>
  !canRule ? { words: "Create rule list", disabled: out, onPress: newList }
    : count >= MOST_RULES ? { words: `${MOST_RULES}-rule limit reached`, disabled: true, onPress: rule }
    : { words: "Add rule", disabled: out, onPress: rule }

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

/** Shared hook for managing focus after rule insertion, reorder, or removal inside a pipeline container. */
function usePipelineFocus(container: HTMLElement | null) {
  const focus = useRef<Focus | null>(null)
  useLayoutEffect(() => {
    const to = focus.current
    if (to === null || !container) return
    const card = to === "add" ? null : container.querySelector<HTMLElement>(`[data-rule="${CSS.escape(to.key)}"]`)
    const at = to === "add" ? container.querySelector<HTMLElement>("[data-add-rule]")
      : card?.querySelector<HTMLElement>(to.part === "list" || to.part === "exit" ? `[data-field=${to.part}] button` : `[data-part=${to.part}]`)
    if (!at) return
    focus.current = null
    card?.scrollIntoView({ block: "nearest" })
    at.focus({ preventScroll: card !== null })
  })
  return (to: Focus) => { focus.current = to }
}

/** Editor for an existing stored split route at /split-routes/:id. */
function SplitRouteEditor({ splitRoute, view, servers, list }: { splitRoute: SplitRouteView; view: View; servers: Servers; list: Read<unknown> }) {
  const [keys, setKeys] = useState<ReadonlyMap<RuleId, string>>(new Map())
  const [drafted, setDrafted] = useState<readonly DraftRule[]>([])
  const added = splitRoute.rules.flatMap((rule) => {
    const draft = keys.has(rule.id) ? undefined : drafted.find((d) => d.id === null && d.list === rule.list)
    return draft ? [[rule.id, draft.localKey] as const] : []
  })
  if (added.length > 0) setKeys(new Map([...keys, ...added]))
  const keyOf = (id: RuleId) => keys.get(id) ?? id
  const draftOf = (sr: SplitRouteView): SplitRouteDraft => ({
    name: sr.name,
    default: sr.default,
    rules: sr.rules.map(({ id, list, exit }) => ({ localKey: keyOf(id), id, list, exit })),
  })
  const formDef: Form<SplitRouteDraft, SplitRouteInput, SplitRouteView, ItemWay> = {
    action: actions.splitRoute(splitRoute.id),
    way: "save",
    what: splitRoute.name,
    blank: draftOf(splitRoute),
    stored: (data) => {
      const stored = (data as View | undefined)?.splitRoutes.find((s) => s.id === splitRoute.id)
      return stored ? { value: draftOf(stored), revision: stored.revision } : null
    },
    body: ({ name, default: def, rules }) => ({ name: name.trim(), default: def, rules: ruleInputs(rules) }),
    print: (field, value) => {
      switch (field) {
        case "name": return `Name ${value as string}`
        case "default": return `Default ${exitWords(value as Exit, view.groups, view.sources, servers)}`
        case "rules": return counted((value as readonly DraftRule[]).length, "rule")
      }
    },
    pinRevision: splitRoute.revision,
    shows: () => true,
    resentWhy: "changed since this Save",
  }
  const form = useForm(formDef)
  const rename = useSplitRouteWrite(splitRoute, servers, "rename")
  /* What the name's field opened over, so a rename meets another writer's made since as a conflict. */
  const [renameFrom, setRenameFrom] = useState<RenameFrom | null>(null)
  const out = form.phase === "out" || rename.pending
  const saving = form.phase === "out" && form.way === "save"
  const renaming = rename.pending && rename.way === "rename"
  const { rules, default: defaultExit } = form.shown

  const [helpOpen, setHelpOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [adding, setAdding] = useState<{ opening: string; to: string | null; text: string } | null>(null)
  const [editing, setEditing] = useState<RuleListId | null>(null)
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const focus = usePipelineFocus(containerEl)

  const edit = (patch: Partial<SplitRouteDraft>) => {
    if (!form.unheard && JSON.stringify({ ...form.shown, ...patch }) === JSON.stringify(draftOf(splitRoute))) form.discard()
    else form.edit(patch)
  }
  const editRules = (next: readonly DraftRule[]) => {
    setDrafted(next)
    edit({ rules: next })
  }
  const changeRule = (key: string, patch: Partial<DraftRule>) => editRules(rules.map((r) => (r.localKey === key ? patched(r, patch) : r)))
  const addRule = (listId: RuleListId | null) => {
    const rule: DraftRule = { localKey: newId(), id: null, list: listId, exit: null }
    focus({ key: rule.localKey, part: listId === null ? "list" : "exit" })
    editRules([...rules, rule])
  }
  const moveRule = (i: number, by: -1 | 1) => {
    const to = i + by
    const moved = rules.toSpliced(i, 1).toSpliced(to, 0, rules[i])
    const end = by === -1 ? to === 0 : to === rules.length - 1
    focus({ key: rules[i].localKey, part: (by === -1) === end ? "down" : "up" })
    editRules(moved)
  }
  const removeRule = (i: number) => {
    const neighbour = rules[i + 1] ?? rules[i - 1]
    focus(neighbour ? { key: neighbour.localKey, part: "remove" } : "add")
    editRules(rules.toSpliced(i, 1))
  }
  const madeList = (id: RuleListId) => {
    if (!adding) return
    if (adding.to === null) addRule(id)
    else {
      focus({ key: adding.to, part: "exit" })
      changeRule(adding.to, { list: id })
    }
  }
  const insertAt = (at: string | null, made: readonly InsertedRule[], replace: boolean, added: boolean) => {
    const next = withInserted(rules, at, made, replace)
    if (next === null) return sayNoRoom(made, added)
    const to = insertedFocus(next, rules)
    if (to) focus(to)
    editRules(next)
  }
  const insertRules = (made: readonly InsertedRule[]) => { if (adding) insertAt(adding.to, made, true, true) }
  /* Add all fills an empty rule, and goes in after one with a list, which it keeps. */
  const insertAll = (key: string, made: readonly RuleListView[]) => insertAt(key, insertedRules(made), rules.find((r) => r.localKey === key)?.list === null, false)

  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    (form.dirty || saving) && currentLocation.pathname !== nextLocation.pathname)
  const asks = blocker.state === "blocked" && !saving
  useLayoutEffect(() => { if (blocker.state === "blocked" && saving) blocker.reset() }, [blocker, saving])
  const leave = () => {
    form.discard()
    if (blocker.state === "blocked") blocker.proceed()
  }

  const isThis = (exit: Exit | undefined) => exit?.kind === "split" && exit.split === splitRoute.id
  const usingSlots = view.slots.filter((s) => isThis(s.exit))
  /* A slot on another Exit for a while, which comes back here when its timed switch ends. */
  const usedBy = [...usingSlots.map((slot) => ({ slot, reverts: false })), ...view.slots.filter((s) => isThis(s.revert?.exit)).map((slot) => ({ slot, reverts: true }))]
  const activeSlot = usingSlots.find((s) => s.unifi.client === "present") ?? usingSlots[0] ?? null
  const used = new Set(rules.flatMap((r) => r.list ?? []))
  const incompleteAt = rules.findIndex((r) => !complete(r))
  const canSave = form.dirty && !out && incompleteAt === -1
  const save = () => {
    if (!canSave) return
    if (form.retries) form.retry()
    else form.press()
  }
  const menuKey = (key: string) => `${activeSlot?.id ?? splitRoute.id}:${key}`
  const usageKey = ({ slot: of, rule }: OwnerUsage) => (rule ? menuKey(keyOf(rule.id)) : of.id)
  const anyLists = view.ruleLists.some((l) => l.domainCount + l.ipCount > 0)
  const shownName = form.dirty ? form.shown.name : (renaming ? rename.shown.name : splitRoute.name)

  return (
    <div ref={setContainerEl} className="flex max-w-3xl flex-col gap-3" data-control={actions.splitRoute(splitRoute.id).control}>
      <div className="flex flex-col gap-1">
        <div data-slot="split-route-heading" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <SplitIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <NameEdit shown={shownName} start={shownName} pending={renaming} waits={out}
            refuse={(text) => (isSplitNameTaken(text, view.splitRoutes, splitRoute.id) ? "Name in use" : null)}
            onDraft={(text) => setRenameFrom((from) => (text === null ? null : from ?? { name: splitRoute.name, revision: splitRoute.revision }))}
            onFinish={(name) => {
              const typed = name?.trim()
              if (!typed || typed === shownName) return
              if (form.dirty) edit({ name: typed })
              else rename.rename(typed, renameFrom)
            }} />
          <span className="ml-auto flex shrink-0 items-center gap-1">
            <Button type="button" variant="ghost" size="icon-sm" aria-label="How matching works" title="How matching works" aria-expanded={helpOpen}
              className={cn("text-muted-foreground hover:text-foreground", helpOpen && "bg-muted text-foreground")} onClick={() => setHelpOpen((o) => !o)}>
              <InfoIcon className="size-3.5" />
            </Button>
            <DeleteButton name={splitRoute.name} disabled={out} onDelete={() => setDeleting(true)} />
          </span>
        </div>
        {usedBy.length > 0 && (
          <div data-slot="used-by" className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span>Used by</span>
            {usedBy.map(({ slot, reverts }, i) => (
              <span key={slot.id} className="inline-flex items-center gap-1.5">
                {i > 0 && <span aria-hidden>·</span>}
                <Link to="/" className="text-foreground inline-flex items-center gap-1.5 underline-offset-4 hover:underline" title={reverts ? `${slot.name} reverts to this after its timed switch` : undefined}>
                  <SlotDot slot={slot} servers={servers} />
                  <span>{slot.name}</span>
                </Link>
                {reverts && <span>(reverts)</span>}
              </span>
            ))}
          </div>
        )}
      </div>

      {helpOpen && (
        <div data-slot="matching-help" className="bg-muted/35 rounded-lg border px-3 py-2.5 text-xs/relaxed">
          <Rows lines={MATCHING} className="gap-x-4 gap-y-1.5" />
        </div>
      )}

      <OpenMenus>
        <PipelineCard rules={rules} defaultExit={defaultExit} activeSlot={activeSlot} splitRoute={splitRoute} view={view} servers={servers} list={list} locked={out} dirty={form.dirty} flagIncomplete used={used}
          onChangeRule={changeRule} onMoveRule={moveRule} onRemoveRule={removeRule} onChangeDefault={(to) => edit({ default: to })}
          add={addRow(anyLists || rules.length > 0, out, rules.length, () => addRule(null), () => setAdding({ opening: newId(), to: null, text: "" }))}
          onNewList={(key, text) => setAdding({ opening: newId(), to: key, text })} onEditList={setEditing} onInsertAll={insertAll} menuKey={menuKey} keyOf={usageKey} />
      </OpenMenus>

      {form.refusal !== null && <FieldError>{splitRouteRefusalWords(form.refusal)}</FieldError>}
      {form.unheard && (
        <div className="flex items-center gap-2">
          <NoAnswer />
          <Button size="sm" variant="outline" onClick={form.retry}><RotateCcwIcon />Retry</Button>
        </div>
      )}

      {(form.dirty || saving) && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
          {incompleteAt >= 0 ? (
            <button type="button" className="text-warning mr-auto truncate text-left underline-offset-4 hover:underline"
              onClick={() => {
                const rule = rules[incompleteAt]
                if (!rule || !containerEl) return
                const part = rule.list === null ? "list" : "exit"
                const target = containerEl.querySelector<HTMLElement>(`[data-rule="${CSS.escape(rule.localKey)}"] [data-field=${part}] button`)
                target?.scrollIntoView({ behavior: "smooth", block: "center" })
                target?.focus({ preventScroll: true })
              }}>
              Complete rule {incompleteAt + 1} to save
            </button>
          ) : usingSlots.length > 0 ? <Quiet className="mr-auto text-xs">Saving reconnects connections</Quiet> : null}
          <Button variant="outline" disabled={out} onClick={form.discard}>Discard</Button>
          <Button disabled={!canSave} aria-busy={saving || undefined} onClick={save}>{saving && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Save</Button>
        </div>
      )}

      <AlertDialog open={asks} onOpenChange={(open) => { if (!open && blocker.state === "blocked") blocker.reset() }}>
        <AlertDialogContent>
          <AlertDialogHeader className="place-items-start text-left">
            <AlertDialogTitle>Discard changes?</AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <Button variant="destructive" onClick={leave}>Discard</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {adding && <AddRuleList key={adding.opening} opening={adding.opening} initialText={adding.text} onAdded={madeList} onInsertRules={insertRules} room={roomFor(rules, adding.to)}
        used={used} current={rules.find((r) => r.localKey === adding.to)?.list ?? null} onClose={() => setAdding(null)} />}
      {editing !== null && view.ruleLists.some((l) => l.id === editing) && <EditRuleList key={editing} list={view.ruleLists.find((l) => l.id === editing)!} view={view} focusEntries onClose={() => setEditing(null)} />}
      {deleting && <DeleteDialog doomed={{ kind: "splitRoute", splitRoute }} view={view} servers={servers} list={list} onClose={() => setDeleting(false)} />}
    </div>
  )
}

/** Create mode for a new split route at NEW_SPLIT_ROUTE. */
function NewSplitRoute({ view, servers, list }: { view: View; servers: Servers; list: Read<unknown> }) {
  const navigate = useNavigate()
  const location = useLocation()
  const anyLists = view.ruleLists.some((l) => l.domainCount + l.ipCount > 0)
  const [free] = useState(() => freeSplitName(view.splitRoutes))
  const [opening] = useState(() => newId())
  const [initialRule] = useState<readonly DraftRule[]>(() => (anyLists ? [{ localKey: newId(), id: null, list: null, exit: null }] : []))
  const blank: SplitRouteDraft = { name: free, default: { kind: "direct" }, rules: initialRule }
  const [what, setWhat] = useState(free)
  /* The name as typed in its field before Enter or leaving it, null while the field is closed: what Create, leaving and Back go by. */
  const [typing, setTyping] = useState<string | null>(null)
  const formDef: Form<SplitRouteDraft, SplitRouteInput, SplitRouteView> = {
    action: actions.createSplitRoute(opening),
    what,
    blank,
    stored: (data, made) => {
      const sr = (data as View | undefined)?.splitRoutes.find((s) => s.id === made)
      return sr ? { value: { name: sr.name, default: sr.default, rules: sr.rules.map(({ id, list: l, exit }) => ({ localKey: id, id, list: l, exit })) }, revision: sr.revision } : null
    },
    body: ({ name, default: def, rules }) => ({ name: name.trim(), default: def, rules: ruleInputs(rules) }),
    print: () => null,
    shows: () => true,
  }
  const form = useForm(formDef)
  const out = form.phase === "out"
  const { name, rules, default: defaultExit } = form.shown

  const [helpOpen, setHelpOpen] = useState(false)
  const [adding, setAdding] = useState<{ opening: string; to: string | null; text: string } | null>(null)
  const [editing, setEditing] = useState<RuleListId | null>(null)
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const focus = usePipelineFocus(containerEl)

  const made = !out && form.made !== null && view.splitRoutes.some((s) => s.id === form.made) ? form.made : undefined
  useEffect(() => { if (made !== undefined) navigate(splitRouteAt(made), { replace: true }) }, [made, navigate])

  const changeRule = (key: string, patch: Partial<DraftRule>) => form.edit({ rules: rules.map((r) => (r.localKey === key ? patched(r, patch) : r)) })
  const addRule = (listId: RuleListId | null) => {
    const rule: DraftRule = { localKey: newId(), id: null, list: listId, exit: null }
    focus({ key: rule.localKey, part: listId === null ? "list" : "exit" })
    form.edit({ rules: [...rules, rule] })
  }
  const moveRule = (i: number, by: -1 | 1) => {
    const to = i + by
    const moved = rules.toSpliced(i, 1).toSpliced(to, 0, rules[i])
    const end = by === -1 ? to === 0 : to === rules.length - 1
    focus({ key: rules[i].localKey, part: (by === -1) === end ? "down" : "up" })
    form.edit({ rules: moved })
  }
  const removeRule = (i: number) => {
    const neighbour = rules[i + 1] ?? rules[i - 1]
    focus(neighbour ? { key: neighbour.localKey, part: "remove" } : "add")
    form.edit({ rules: rules.toSpliced(i, 1) })
  }
  const madeList = (id: RuleListId) => {
    if (!adding) return
    if (adding.to === null) addRule(id)
    else {
      focus({ key: adding.to, part: "exit" })
      changeRule(adding.to, { list: id })
    }
  }
  const insertAt = (at: string | null, made: readonly InsertedRule[], replace: boolean, added: boolean) => {
    const next = withInserted(rules, at, made, replace)
    if (next === null) return sayNoRoom(made, added)
    const to = insertedFocus(next, rules)
    if (to) focus(to)
    form.edit({ rules: next })
  }
  const insertRules = (made: readonly InsertedRule[]) => { if (adding) insertAt(adding.to, made, true, true) }
  /* Add all fills an empty rule, and goes in after one with a list, which it keeps. */
  const insertAll = (key: string, made: readonly RuleListView[]) => insertAt(key, insertedRules(made), rules.find((r) => r.localKey === key)?.list === null, false)

  const typed = typing ?? name
  const edited = typed !== free || defaultExit.kind !== "direct" || rules.length !== initialRule.length || rules.some((r) => r.list !== null || r.exit !== null)
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    edited && !out && nextLocation.pathname !== currentLocation.pathname && nextLocation.pathname !== (form.made ? splitRouteAt(form.made) : ""))
  const leave = () => {
    form.discard()
    if (blocker.state === "blocked") blocker.proceed()
  }
  const cancel = () => {
    if (out) return
    if ((location.state as { inApp?: boolean } | null)?.inApp) void navigate(-1)
    else void navigate("/")
  }

  const used = new Set(rules.flatMap((r) => r.list ?? []))
  const incompleteAt = rules.findIndex((r) => !complete(r))
  const canCreate = !out && typed.trim() !== "" && !isSplitNameTaken(typed, view.splitRoutes) && rules.length > 0 && incompleteAt === -1
  const create = () => {
    if (!canCreate) return
    if (typed.trim() !== name) {
      form.edit({ name: typed.trim() })
      setWhat(typed.trim())
    }
    if (form.retries) form.retry()
    else form.press()
  }

  return (
    <div ref={setContainerEl} className="flex max-w-3xl flex-col gap-3" data-control={actions.createSplitRoute(opening).control}>
      <div data-slot="split-route-heading" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <SplitIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
        <NameEdit shown={name} start={name} startNaming waits={out}
          refuse={(text) => (isSplitNameTaken(text, view.splitRoutes) ? "Name in use" : null)}
          onDraft={setTyping}
          onFinish={(typedName) => {
            const typed = typedName?.trim()
            if (out || !typed || typed === name) return
            form.edit({ name: typed })
            setWhat(typed)
          }} />
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="How matching works" title="How matching works" aria-expanded={helpOpen}
            className={cn("text-muted-foreground hover:text-foreground", helpOpen && "bg-muted text-foreground")} onClick={() => setHelpOpen((o) => !o)}>
            <InfoIcon className="size-3.5" />
          </Button>
        </span>
      </div>

      {helpOpen && (
        <div data-slot="matching-help" className="bg-muted/35 rounded-lg border px-3 py-2.5 text-xs/relaxed">
          <Rows lines={MATCHING} className="gap-x-4 gap-y-1.5" />
        </div>
      )}

      <OpenMenus>
        <PipelineCard rules={rules} defaultExit={defaultExit} activeSlot={null} splitRoute={null} view={view} servers={servers} list={list} locked={out} dirty={false} flagIncomplete={edited} used={used}
          onChangeRule={changeRule} onMoveRule={moveRule} onRemoveRule={removeRule} onChangeDefault={(to) => form.edit({ default: to })}
          add={addRow(anyLists || rules.length > 0, out, rules.length, () => addRule(null), () => setAdding({ opening: newId(), to: null, text: "" }))}
          onNewList={(key, text) => setAdding({ opening: newId(), to: key, text })} onEditList={setEditing} onInsertAll={insertAll} menuKey={(k) => k} keyOf={({ slot, rule }) => (rule ? `${slot.id}:${rule.id}` : slot.id)} />
      </OpenMenus>

      {form.refusal !== null && <FieldError>{splitRouteRefusalWords(form.refusal)}</FieldError>}
      {form.unheard && (
        <div className="flex items-center gap-2">
          <NoAnswer />
          <Button size="sm" variant="outline" onClick={form.retry}><RotateCcwIcon />Retry</Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
        {!edited ? null : incompleteAt >= 0 ? (
          <button type="button" className="text-warning mr-auto truncate text-left underline-offset-4 hover:underline"
            onClick={() => {
              const rule = rules[incompleteAt]
              if (!rule || !containerEl) return
              const part = rule.list === null ? "list" : "exit"
              const target = containerEl.querySelector<HTMLElement>(`[data-rule="${CSS.escape(rule.localKey)}"] [data-field=${part}] button`)
              target?.scrollIntoView({ behavior: "smooth", block: "center" })
              target?.focus({ preventScroll: true })
            }}>
            Complete rule {incompleteAt + 1} to create
          </button>
        ) : rules.length === 0 ? <Quiet className="text-warning mr-auto text-xs">Add at least one rule to create</Quiet> : null}
        <Button variant="outline" disabled={out} onClick={cancel}>Cancel</Button>
        <Button disabled={!canCreate} aria-busy={out || undefined} onClick={create}>{out && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Create</Button>
      </div>

      <AlertDialog open={blocker.state === "blocked"} onOpenChange={(open) => { if (!open && blocker.state === "blocked") blocker.reset() }}>
        <AlertDialogContent>
          <AlertDialogHeader className="place-items-start text-left">
            <AlertDialogTitle>Discard {name}?</AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button variant="destructive" onClick={leave}>Discard</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {adding && <AddRuleList key={adding.opening} opening={adding.opening} initialText={adding.text} onAdded={madeList} onInsertRules={insertRules} room={roomFor(rules, adding.to)}
        used={used} current={rules.find((r) => r.localKey === adding.to)?.list ?? null} onClose={() => setAdding(null)} />}
      {editing !== null && view.ruleLists.some((l) => l.id === editing) && <EditRuleList key={editing} list={view.ruleLists.find((l) => l.id === editing)!} view={view} focusEntries onClose={() => setEditing(null)} />}
    </div>
  )
}

const SplitRouteWaiting = () => (
  <div className="flex max-w-3xl flex-col gap-3">
    <Skeleton className="h-6 w-40 rounded-md" />
    <Skeleton className="h-36 w-full rounded-lg" />
  </div>
)

function SplitRouteBody({ view }: { view: View }) {
  const { id } = useParams()
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const splitRoute = view.splitRoutes.find((s) => s.id === id)
  if (!splitRoute) return <NotFound />
  return <SplitRouteEditor key={splitRoute.id} splitRoute={splitRoute} view={view} servers={servers} list={list} />
}

function NewSplitRouteBody({ view }: { view: View }) {
  const servers = useServerIndex()
  const list = useRead(serversRead)
  return <NewSplitRoute view={view} servers={servers} list={list} />
}

/** A stored split route's page, at /split-routes/:id whatever its id. */
export function SplitRoutePage() {
  return <Loaded query={stateRead} skeleton={<SplitRouteWaiting />}>{(view) => <SplitRouteBody view={view} />}</Loaded>
}

/** A new split route's page, at NEW_SPLIT_ROUTE. */
export function NewSplitRoutePage() {
  return <Loaded query={stateRead} skeleton={<SplitRouteWaiting />}>{(view) => <NewSplitRouteBody view={view} />}</Loaded>
}
