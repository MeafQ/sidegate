import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, useBlocker, useLocation, useNavigate, useParams } from "react-router"
import { ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, CornerDownRightIcon, InfoIcon, PlusIcon, RotateCcwIcon, SplitIcon, Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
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
import { LastActive, pingTitle, readingOf, routeOf, RouteState, useRouteFacts } from "@/components/route-line"
import { AddRuleList } from "@/components/rule-list-dialog"
import { RatingDot, ServerName } from "@/components/server"
import { NotFound } from "@/components/slot-board"
import { NoAnswer } from "@/components/source-details"
import { DeleteButton } from "@/components/source-heading"
import { useSplitRouteWrite, type RenameFrom } from "@/components/split-route-write"
import { Pending, Quiet, SlotDot, Toned } from "@/components/status"
import { OpenMenus } from "@/components/switch-menu"
import { actions, newId, type ItemWay } from "@/lib/api"
import { counted } from "@/lib/format"
import { serversRead, stateRead, useServerIndex } from "@/lib/queries"
import type { Exit, LeafExit, RuleId, RuleListId, Selection, ServerView, SlotRuleInput, SlotRuleView, SlotView, SplitRouteInput, SplitRouteView, View } from "@/lib/schema"
import { defaultRoute, exitWords, isOwner, listName, routeLine, ruleRoute, sameExit, splitRouteAt, toRuleInput, type OwnerUsage, type Route } from "@/lib/slots"
import { noServers, splitRouteRefusalWords } from "@/lib/troubles"
import { useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>

/** The most rules a split route takes. */
const MOST_RULES = 32

/** One rule as the page edits it: its list and Exit, null until picked, and its id, null until the daemon names it. `localKey` is the
 * page's alone and stays the rule's through every move, pick and Save, so its row and what is focused in it stay too. */
type DraftRule = { readonly localKey: string; readonly id: RuleId | null; readonly list: RuleListId | null; readonly exit: LeafExit | null }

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
/* A phone's ↳ and its gap, so a rule's live status starts where its Exit combobox does. */
const UNDER_EXIT = "pl-5 sm:pl-0"
/* Faint enough that the destructive words on it keep their contrast in light mode. */
const FAILED_TINT = "bg-destructive/[0.03] dark:bg-destructive/5"

/** Unbroken 1 → 2 → 3 → Everything else pipeline card shared by edit and create modes. */
function PipelineCard({ rules, defaultExit, activeSlot, splitRoute, view, servers, list, locked, dirty, used, add, onChangeRule, onMoveRule, onRemoveRule, onChangeDefault, onNewList, menuKey, keyOf }: {
  rules: readonly DraftRule[]
  defaultExit: LeafExit
  activeSlot: SlotView | null
  splitRoute: SplitRouteView | null
  view: View
  servers: Servers
  list: Read<unknown>
  locked: boolean
  dirty: boolean
  used: ReadonlySet<RuleListId>
  /** The row between the rules and Everything else: Add rule, or Create rule list while no list has entries to match. */
  add: AddRow
  onChangeRule: (key: string, patch: Partial<DraftRule>) => void
  onMoveRule: (i: number, by: -1 | 1) => void
  onRemoveRule: (i: number) => void
  onChangeDefault: (exit: LeafExit) => void
  onNewList: (ruleKey: string) => void
  menuKey: (key: string) => string
  keyOf: (usage: OwnerUsage) => string
}) {
  const { standings } = useStandings()
  const emptyOwner = (exit: Exit) => {
    const troubles = exitTroubles(exit, standings, view.builtIns, servers)
    return troubles !== null && noServers(troubles)
  }
  const railBase = "bg-muted/25 flex w-8 sm:w-7 shrink-0 flex-col border-r select-none"
  const railButton = "text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:bg-muted/60 flex h-5 w-full shrink-0 items-center justify-center outline-none transition-colors sm:h-4 disabled:pointer-events-none disabled:opacity-35"
  const defUnchanged = splitRoute !== null && sameExit(splitRoute.default, defaultExit)
  const defRoute = activeSlot ? defaultRoute(activeSlot, view.splitRoutes) : null
  const defBlocked = (defUnchanged && defRoute?.status === "failed") || emptyOwner(defaultExit)
  /* Exit's column: a phone stacks a rule's Exit under its rule list, after a ↳ that says where the match goes. Everything else's
   * rail already shows ↳, so its Exit has none. The live status stands under the combobox, from its left edge to its right. */
  const exitColumn = (field: string | undefined, menu: ReactNode, status: ReactNode) => (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-1.5" data-field={field}>
        {field !== undefined && <CornerDownRightIcon className="text-muted-foreground size-3.5 shrink-0 sm:hidden" aria-hidden />}
        {menu}
      </div>
      {status}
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
            return (
              <li key={rule.localKey} data-rule={rule.localKey} aria-label={`Rule ${n}`} className={cn("flex", blocked && FAILED_TINT)}>
                {rules.length > 1 ? (
                  <div className={cn(railBase, "justify-center gap-0.5 py-1")}>
                    <button type="button" data-part="up" aria-label={`Move ${named} up`} title="Move up" disabled={locked || i === 0} onClick={() => onMoveRule(i, -1)} className={railButton}>
                      <ChevronUpIcon className="size-3.5 sm:size-3" aria-hidden />
                    </button>
                    <span aria-hidden className={cn("text-center text-[10px] leading-none font-medium tabular-nums", incomplete ? "text-warning" : "text-muted-foreground")}>{n}</span>
                    <button type="button" data-part="down" aria-label={`Move ${named} down`} title="Move down" disabled={locked || i === rules.length - 1} onClick={() => onMoveRule(i, 1)} className={railButton}>
                      <ChevronDownIcon className="size-3.5 sm:size-3" aria-hidden />
                    </button>
                  </div>
                ) : (
                  <div className={cn(railBase, "items-center justify-center")}>
                    <span aria-hidden className={cn("text-[11px] font-medium tabular-nums", incomplete ? "text-warning" : "text-muted-foreground")}>{n}</span>
                  </div>
                )}
                <div className="flex min-w-0 flex-1 items-start gap-1.5 p-2 sm:p-2.5">
                  <div className={PAIR}>
                    <div className="min-w-0" data-field="list">
                      <ListPicker value={rule.list} lists={view.ruleLists} used={used} label={`Rule list of rule ${n}`} disabled={locked} className={cn("w-full", TAP)} onChange={(to) => onChangeRule(rule.localKey, { list: to })} onNew={() => onNewList(rule.localKey)} />
                    </div>
                    {ARROW}
                    {exitColumn("exit",
                      <ExitMenu value={rule.exit} onChange={(exit) => onChangeRule(rule.localKey, { exit })} busy={locked} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
                        label={`Exit of rule ${n}`} align="end" factSide="left" className={cn("min-w-0 flex-1", TAP)} />,
                      !incomplete && (
                        <RouteStatus exit={rule.exit} route={activeSlot && live ? ruleRoute(activeSlot, live) : null} applied={live?.applied ?? null} rule={live} slot={activeSlot} view={view} servers={servers} list={list} dirty={dirty} unchanged={unchanged} menuKey={menuKey(rule.localKey)} keyOf={keyOf} className={UNDER_EXIT} />
                      ))}
                  </div>
                  <Button type="button" data-part="remove" variant="ghost" size="icon" className={cn("text-muted-foreground hover:text-destructive shrink-0 self-center sm:self-start", TRAIL, REMOVE_TARGET)} aria-label={`Remove ${named}`} title="Remove" disabled={locked} onClick={() => onRemoveRule(i)}>
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              </li>
            )
          })}
        </ol>
      )}
      <button type="button" data-add-rule disabled={add.disabled} onClick={add.onPress}
        className="text-muted-foreground hover:text-foreground hover:bg-muted/35 focus-visible:bg-muted/35 focus-visible:text-foreground focus-visible:ring-ring/50 flex w-full text-left text-xs/relaxed transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50">
        <span className={cn(railBase, "items-center justify-center")}><PlusIcon className="size-3.5" aria-hidden /></span>
        <span className="flex min-h-9 items-center px-2.5 sm:min-h-8 sm:px-4.5">{add.words}</span>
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
              <ExitMenu value={defaultExit} onChange={onChangeDefault} busy={locked} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
                label={`Default exit${splitRoute ? ` of ${splitRoute.name}` : ""}`} align="end" factSide="left" className={cn("min-w-0 flex-1", TAP)} />,
              <RouteStatus exit={defaultExit} route={defRoute} applied={activeSlot?.runtime.applied ?? null} slot={activeSlot} view={view} servers={servers} list={list} dirty={dirty} unchanged={defUnchanged} menuKey={activeSlot?.id ?? "default"} keyOf={keyOf} />)}
          </div>
          {/* Remove's place, so every Exit ends at one right edge. */}
          <span aria-hidden className={cn("shrink-0", TRAIL)} />
        </div>
      </section>
    </div>
  )
}

/** Live route status under a rule or Everything else. Shows live server/ping/SwitchLine when a slot uses the split route,
 * or static empty-owner warnings even when idle. Drops self-evident copy ("Direct to WAN", "Traffic dropped", "No failover"). */
function RouteStatus({ exit, route, applied, rule, slot, view, servers, list, dirty, unchanged, menuKey, keyOf, className }: {
  exit: Exit; route: Route | null; applied: Selection | null; rule?: SlotRuleView; slot: SlotView | null; view: View; servers: Servers; list: Read<unknown>; dirty: boolean; unchanged: boolean
  menuKey: string; keyOf: (usage: OwnerUsage) => string; className?: string
}) {
  const factsOf = useRouteFacts(view, servers, list)
  const { standings } = useStandings()
  const isRule = rule !== undefined
  const staticEmpty = (): ReactNode => {
    if (!isOwner(exit)) return null
    const troubles = exitTroubles(exit, standings, view.builtIns, servers)
    if (!troubles || !noServers(troubles)) return null
    const to = routeOf(exit)
    return (
      <>
        <span className="bg-destructive size-2 shrink-0 rounded-full" aria-hidden />
        <Toned tone="bad" className="min-w-0 flex-1 truncate">{isRule ? "No servers · traffic blocked" : "No servers"}</Toned>
        {to && <Button asChild size="sm" variant="outline"><Link to={to}>Open</Link></Button>}
      </>
    )
  }
  const words = (): ReactNode => {
    if (dirty || !slot || !route || slot.unifi.client !== "present") {
      if (dirty && unchanged && slot && route && slot.unifi.client === "present") {
        const line = routeLine(route, factsOf(route))
        if (line.kind === "failed") return <><span className="bg-destructive size-2 shrink-0 rounded-full" aria-hidden /><span className="text-destructive truncate">{isRule ? `${line.reason} · traffic blocked` : line.reason}</span></>
        if (line.kind === "ownerEmpty") return staticEmpty()
        if (line.kind === "on" && isOwner(route.exit)) {
          return (
            <span className="flex min-w-0 flex-1 items-center gap-1.5" title="Save or discard changes to switch servers">
              <span className="flex min-w-0 flex-1"><ServerName id={line.server.id} servers={servers} sources={view.sources} withProvider={false} /></span>
              <Quiet title={route.leavingBy ? undefined : pingTitle(line.server)} className="whitespace-nowrap tabular-nums">{readingOf(route, line.server)}</Quiet>
            </span>
          )
        }
      }
      return staticEmpty()
    }
    const line = routeLine(route, factsOf(route))
    if (isOwner(route.exit)) return <RouteState route={route} line={line} menuKey={menuKey} keyOf={keyOf} view={view} servers={servers} list={list} align="end" factSide="left" isRule={isRule} />
    if (route.pending) return <Pending words="Applying…" value="Applying…" />
    switch (route.exit.kind) {
      case "direct": return applied?.kind === "direct" ? null : <Quiet>—</Quiet>
      case "block": return applied?.kind === "block" ? null : <Quiet>—</Quiet>
      case "server":
        if (line.kind !== "on") return <RouteState route={route} line={line} menuKey={menuKey} keyOf={keyOf} view={view} servers={servers} list={list} isRule={isRule} />
        return (
          <>
            <RatingDot server={line.server} />
            {line.lastKnown && <LastActive label={line.server.label} />}
            <Quiet className="ml-auto whitespace-nowrap tabular-nums">{readingOf(route, line.server)}</Quiet>
          </>
        )
    }
  }
  const said = words()
  const pending = !dirty && rule?.listPending === true
  if (said === null && !pending) return null
  return (
    <div data-slot="rule-line" className={cn("flex min-h-6 items-center gap-1.5", className)}>
      {said}
      {pending && <Quiet className="shrink-0 whitespace-pre">{said ? " · " : ""}Update pending</Quiet>}
    </div>
  )
}

/** Add rule, or Create rule list while no list has entries and no rule stands yet. */
const addRow = (canRule: boolean, out: boolean, count: number, rule: () => void, newList: () => void): AddRow =>
  canRule ? { words: "Add rule", disabled: out || count >= MOST_RULES, onPress: rule } : { words: "Create rule list", disabled: out, onPress: newList }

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
  const [adding, setAdding] = useState<{ opening: string; to: string | null } | null>(null)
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
  const changeRule = (key: string, patch: Partial<DraftRule>) => editRules(rules.map((r) => (r.localKey === key ? { ...r, ...patch } : r)))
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

  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    (form.dirty || saving) && currentLocation.pathname !== nextLocation.pathname)
  const asks = blocker.state === "blocked" && !saving
  useLayoutEffect(() => { if (blocker.state === "blocked" && saving) blocker.reset() }, [blocker, saving])
  const leave = () => {
    form.discard()
    if (blocker.state === "blocked") blocker.proceed()
  }

  const usingSlots = view.slots.filter((s) => s.exit.kind === "split" && s.exit.split === splitRoute.id)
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
    <div ref={setContainerEl} className="flex max-w-2xl flex-col gap-3" data-control={actions.splitRoute(splitRoute.id).control}>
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
        {usingSlots.length > 0 && (
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span>Used by</span>
            {usingSlots.map((slot, i) => (
              <span key={slot.id} className="inline-flex items-center gap-1.5">
                {i > 0 && <span aria-hidden>·</span>}
                <Link to="/" className="text-foreground inline-flex items-center gap-1.5 underline-offset-4 hover:underline">
                  <SlotDot slot={slot} servers={servers} />
                  <span>{slot.name}</span>
                </Link>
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
        <PipelineCard rules={rules} defaultExit={defaultExit} activeSlot={activeSlot} splitRoute={splitRoute} view={view} servers={servers} list={list} locked={out} dirty={form.dirty} used={used}
          onChangeRule={changeRule} onMoveRule={moveRule} onRemoveRule={removeRule} onChangeDefault={(to) => edit({ default: to })}
          add={addRow(anyLists || rules.length > 0, out, rules.length, () => addRule(null), () => setAdding({ opening: newId(), to: null }))}
          onNewList={(key) => setAdding({ opening: newId(), to: key })} menuKey={menuKey} keyOf={usageKey} />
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

      {adding && <AddRuleList key={adding.opening} opening={adding.opening} onAdded={madeList} onClose={() => setAdding(null)} />}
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
  const [adding, setAdding] = useState<{ opening: string; to: string | null } | null>(null)
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const focus = usePipelineFocus(containerEl)

  const made = !out && form.made !== null && view.splitRoutes.some((s) => s.id === form.made) ? form.made : undefined
  useEffect(() => { if (made !== undefined) navigate(splitRouteAt(made), { replace: true }) }, [made, navigate])

  const changeRule = (key: string, patch: Partial<DraftRule>) => form.edit({ rules: rules.map((r) => (r.localKey === key ? { ...r, ...patch } : r)) })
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
    <div ref={setContainerEl} className="flex max-w-2xl flex-col gap-3" data-control={actions.createSplitRoute(opening).control}>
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
        <PipelineCard rules={rules} defaultExit={defaultExit} activeSlot={null} splitRoute={null} view={view} servers={servers} list={list} locked={out} dirty={false} used={used}
          onChangeRule={changeRule} onMoveRule={moveRule} onRemoveRule={removeRule} onChangeDefault={(to) => form.edit({ default: to })}
          add={addRow(anyLists || rules.length > 0, out, rules.length, () => addRule(null), () => setAdding({ opening: newId(), to: null }))}
          onNewList={(key) => setAdding({ opening: newId(), to: key })} menuKey={(k) => k} keyOf={({ slot, rule }) => (rule ? `${slot.id}:${rule.id}` : slot.id)} />
      </OpenMenus>

      {form.refusal !== null && <FieldError>{splitRouteRefusalWords(form.refusal)}</FieldError>}
      {form.unheard && (
        <div className="flex items-center gap-2">
          <NoAnswer />
          <Button size="sm" variant="outline" onClick={form.retry}><RotateCcwIcon />Retry</Button>
        </div>
      )}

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

      {adding && <AddRuleList key={adding.opening} opening={adding.opening} onAdded={madeList} onClose={() => setAdding(null)} />}
    </div>
  )
}

const SplitRouteWaiting = () => (
  <div className="flex max-w-2xl flex-col gap-3">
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
