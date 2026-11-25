import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, useBlocker, useLocation, useNavigate } from "react-router"
import { ArrowDownIcon, ArrowRightIcon, ArrowUpIcon, ChevronDownIcon, InfoIcon, PlusIcon, RotateCcwIcon, SplitIcon, Trash2Icon, XIcon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { Separator } from "@/components/ui/separator"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { ExitMenu } from "@/components/exit-menu"
import { ListPicker } from "@/components/list-picker"
import { OpenMenus } from "@/components/switch-menu"
import { EmptyState, type Read } from "@/components/page"
import { LastActive, pingTitle, readingOf, RouteState, useConnectingGrace, useRouteFacts } from "@/components/route-line"
import { RetryRefresh, useListRefresh } from "@/components/rule-list"
import { AddRuleList } from "@/components/rule-list-dialog"
import { RatingDot, ServerName } from "@/components/server"
import { NoAnswer } from "@/components/source-details"
import { Rows, type Line } from "@/components/card"
import { Pending, Quiet, Toned } from "@/components/status"
import { actions, newId, type SlotEdit, type SlotWay } from "@/lib/api"
import type { Exit, RuleId, RuleListId, RuleListView, Selection, ServerView, SlotId, SlotRuleInput, SlotRuleView, SlotView, View } from "@/lib/schema"
import { clientLine, exitWords, isOwner, listName, routeLine, routesOf, ruleRoute, sameExit, toRuleInput, unestablished, type OwnerUsage, type Route } from "@/lib/slots"
import { CLIENT_TROUBLES, fetchedOf, refusalWords } from "@/lib/troubles"
import { useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { counted } from "@/lib/format"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>

/** The address parameter that names the slot whose rules are open over the board. */
export const RULES_PARAM = "rules"

/** The address of a slot's rules. */
export const rulesAt = (slot: SlotId) => `/?${RULES_PARAM}=${slot}`

/** Opens a slot's rules from inside the app, so closing them goes back to where they were opened. */
export function useOpenRules(): (slot: SlotId) => void {
  const navigate = useNavigate()
  return (slot) => void navigate(rulesAt(slot), { state: { inApp: true } })
}

/** The most rules a slot takes. */
const MOST_RULES = 32

/** One rule as the sheet edits it: its list and Exit, null until picked, and its id, null until the daemon names it. `localKey` is the
 * page's alone and stays the rule's through every move, pick and Save, so its card and what is focused in it stay too. */
type DraftRule = { readonly localKey: string; readonly id: RuleId | null; readonly list: RuleListId | null; readonly exit: Exit | null }

/** A slot's routing as one form. Its name is no field here: it goes as stored, whoever changed it last. */
type RoutingDraft = { name: string; rules: readonly DraftRule[]; exit: Exit }

/** Concise matching rules summary shown in an inline disclosure above the rule list. */
const MATCHING: readonly Line[] = [
  { name: "Order", words: "Rules are checked top to bottom; unmatched traffic uses Default." },
  { name: "Domains & UDP", words: "Domains match HTTPS/HTTP hostnames on TCP (UDP 443 is blocked so browsers fall back to TCP). UDP traffic matches IPv4 rules only." },
  { name: "Offline exits", words: "If one proxy exit goes offline, its traffic blocks instead of falling through. If all exits go offline, the VPN Client closes." },
  { name: "Reconnects", words: "Saving changes or forced failovers reconnect active connections. Remote list refreshes keep them open." },
]

const complete = (rule: DraftRule): rule is DraftRule & { list: RuleListId; exit: Exit } => rule.list !== null && rule.exit !== null

/** The rules a draft sends, once each has its list and its Exit. */
const ruleInputs = (rules: readonly DraftRule[]): SlotRuleInput[] => rules.filter(complete).map(toRuleInput)

/** Whether a rule can match on a list now: the daemon takes none nothing was accepted of. */
const loaded = (list: RuleListView | undefined) => list !== undefined && fetchedOf(list.origin) === "worked"

/** The rules' draft and the keys of the rules on screen. A stored rule's key is its id, but for one added here, which keeps the key it was
 * added under: the Save that lands it lists its slot's rules once each by list, so its list finds it. */
function useRouting(slot: SlotView, view: View, servers: Servers) {
  const [keys, setKeys] = useState<ReadonlyMap<RuleId, string>>(new Map())
  const [drafted, setDrafted] = useState<readonly DraftRule[]>([])
  const added = slot.rules.flatMap((rule) => {
    const draft = keys.has(rule.id) ? undefined : drafted.find((d) => d.id === null && d.list === rule.list)
    return draft ? [[rule.id, draft.localKey] as const] : []
  })
  if (added.length > 0) setKeys(new Map([...keys, ...added]))
  const keyOf = (id: RuleId) => keys.get(id) ?? id
  const draftOf = (of: SlotView): RoutingDraft => ({ name: of.name, exit: of.exit, rules: of.rules.map(({ id, list, exit }) => ({ localKey: keyOf(id), id, list, exit })) })
  const form: Form<RoutingDraft, SlotEdit, SlotView, SlotWay> = {
    action: actions.slot(slot.id),
    way: "sheet",
    what: slot.name,
    blank: draftOf(slot),
    stored: (data) => {
      const stored = (data as View | undefined)?.slots.find((s) => s.id === slot.id)
      return stored ? { value: draftOf(stored), revision: stored.version } : null
    },
    pinRevision: slot.version,
    body: ({ name, exit, rules }) => ({ input: { name, exit, rules: ruleInputs(rules) }, edit: "rules" }),
    print: (field, value) => {
      switch (field) {
        case "name": return null
        case "exit": return `Default ${exitWords(value as Exit, view.groups, view.sources, servers)}`
        case "rules": return counted((value as readonly DraftRule[]).length, "rule")
      }
    },
    shows: () => true,
    resentWhy: "changed since this Save",
  }
  const routing = useForm(form)
  /* Put back by hand, it holds nothing to save, so what is stored next shows as it comes. */
  const edit = (patch: Partial<RoutingDraft>) => {
    if (!routing.unheard && JSON.stringify({ ...routing.shown, ...patch }) === JSON.stringify(draftOf(slot))) routing.discard()
    else routing.edit(patch)
  }
  return {
    ...routing, keyOf, edit,
    editRules: (rules: readonly DraftRule[]) => {
      setDrafted(rules)
      edit({ rules })
    },
  }
}

/** What to focus once the sheet has drawn what a press did: a control of the rule at a key, or Add rule. */
type Focus = { readonly key: string; readonly part: "up" | "down" | "remove" | "list" | "exit" } | "add"

/** A slot's rules and its default Exit, in a sheet over the board, at an address of its own. Its Save is one write of the slot's whole
 * routing over the slot as the reader began editing it, so another writer's change is a conflict, and the sheet stays open on what it
 * saved. While anything is unsaved, leaving asks first, whichever way; while its Save is out nothing leaves and nothing is edited. */
export function RoutingSheet({ slot, view, servers, list }: { slot: SlotView; view: View; servers: Servers; list: Read<unknown> }) {
  const location = useLocation()
  const navigate = useNavigate()
  const form = useRouting(slot, view, servers)
  /* Any write of the slot locks its rules; only the sheet's own Save holds the sheet open and spins. */
  const out = form.phase === "out"
  const saving = out && form.way === "sheet"
  const { rules, exit } = form.shown
  /* A list being made, for the rule at a key or for a new one. */
  const [adding, setAdding] = useState<{ opening: string; to: string | null } | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  const [more, setMore] = useState(false)
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null)
  const syncMore = () => {
    setMore(bodyEl !== null && bodyEl.scrollHeight > bodyEl.clientHeight + 2 && bodyEl.scrollTop + bodyEl.clientHeight < bodyEl.scrollHeight - 2)
  }
  useLayoutEffect(() => {
    if (!bodyEl) return
    const check = () => setMore(bodyEl.scrollHeight > bodyEl.clientHeight + 2 && bodyEl.scrollTop + bodyEl.clientHeight < bodyEl.scrollHeight - 2)
    check()
    const raf = requestAnimationFrame(check)
    const observer = new ResizeObserver(check)
    observer.observe(bodyEl)
    if (bodyEl.firstElementChild) observer.observe(bodyEl.firstElementChild)
    return () => { cancelAnimationFrame(raf); observer.disconnect() }
  }, [bodyEl, rules.length, helpOpen])
  const focus = useRef<Focus | null>(null)
  useLayoutEffect(() => {
    const to = focus.current
    if (to === null || !bodyEl) return
    const card = to === "add" ? null : bodyEl.querySelector<HTMLElement>(`[data-rule="${CSS.escape(to.key)}"]`)
    const at = to === "add" ? bodyEl.querySelector<HTMLElement>("[data-add-rule]")
      : card?.querySelector<HTMLElement>(to.part === "list" || to.part === "exit" ? `[data-field=${to.part}] button` : `[data-part=${to.part}]`)
    if (!at) return
    focus.current = null
    card?.scrollIntoView({ block: "end" })
    at.focus({ preventScroll: card !== null })
  })

  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    (form.dirty || saving) && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search))
  const asks = blocker.state === "blocked" && !saving
  /* Nothing leaves while the Save is out, and nothing is asked: it ends in 30 s. */
  useLayoutEffect(() => { if (blocker.state === "blocked" && saving) blocker.reset() }, [blocker, saving])
  const close = () => {
    if (saving) return
    if ((location.state as { inApp?: boolean } | null)?.inApp) void navigate(-1)
    else void navigate("/", { replace: true })
  }
  const leave = () => {
    form.discard()
    if (blocker.state === "blocked") blocker.proceed()
  }

  const change = (key: string, patch: Partial<DraftRule>) => form.editRules(rules.map((r) => (r.localKey === key ? { ...r, ...patch } : r)))
  const add = (listId: RuleListId | null) => {
    const rule: DraftRule = { localKey: newId(), id: null, list: listId, exit: null }
    focus.current = { key: rule.localKey, part: listId === null ? "list" : "exit" }
    form.editRules([...rules, rule])
  }
  const move = (i: number, by: -1 | 1) => {
    const to = i + by
    const moved = rules.toSpliced(i, 1).toSpliced(to, 0, rules[i])
    const end = by === -1 ? to === 0 : to === rules.length - 1
    focus.current = { key: rules[i].localKey, part: (by === -1) === end ? "down" : "up" }
    form.editRules(moved)
  }
  const remove = (i: number) => {
    const neighbour = rules[i + 1] ?? rules[i - 1]
    focus.current = neighbour ? { key: neighbour.localKey, part: "remove" } : "add"
    form.editRules(rules.toSpliced(i, 1))
  }
  const made = (id: RuleListId) => {
    if (!adding) return
    if (adding.to === null) add(id)
    else {
      focus.current = { key: adding.to, part: "exit" }
      change(adding.to, { list: id })
    }
  }

  const used = new Set(rules.flatMap((r) => r.list ?? []))
  const listOf = (id: RuleListId | null) => view.ruleLists.find((l) => l.id === id)
  const incompleteAt = rules.findIndex((r) => !complete(r))
  const unloadedAt = rules.findIndex((r) => complete(r) && !loaded(listOf(r.list)))
  const can = form.dirty && !out && incompleteAt === -1 && unloadedAt === -1
  const save = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  const menuKey = (key: string) => `${slot.id}:${key}`
  const usageKey = ({ slot: of, rule }: OwnerUsage) => (rule ? menuKey(form.keyOf(rule.id)) : of.id)
  const stay = (e: Event) => { if (saving) e.preventDefault() }
  const anyLists = view.ruleLists.length > 0
  return (
    <>
    <Sheet open onOpenChange={(open) => { if (!open) close() }}>
      <SheetContent side="right" showCloseButton={false} onOpenAutoFocus={(e) => e.preventDefault()} onEscapeKeyDown={stay} onInteractOutside={stay} data-control={actions.slot(slot.id).control}
        className="flex h-dvh flex-col gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        <div className="flex shrink-0 flex-col gap-0.5 border-b px-4 py-3">
          <div className="flex items-start gap-2">
            <SheetTitle className="min-w-0 flex-1 [overflow-wrap:anywhere]">{slot.name}</SheetTitle>
            <Button type="button" variant="ghost" size="icon-sm" className="-mt-0.5 -mr-1 shrink-0" aria-label="Close" disabled={saving} onClick={close}><XIcon /></Button>
          </div>
          <div className="flex items-center justify-between gap-2">
            <SheetDescription>Split routing</SheetDescription>
            <Link to="/rule-lists" className="text-foreground/80 hover:text-foreground inline-flex items-center gap-1 underline-offset-4 hover:underline">
              Manage rule lists
              <ArrowRightIcon className="text-muted-foreground size-3.5" aria-hidden />
            </Link>
          </div>
        </div>
        <OpenMenus>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div ref={setBodyEl} onScroll={syncMore} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 pt-3 pb-6">
              <Warning slot={slot} view={view} />
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <Quiet>First matching rule wins</Quiet>
                  <Button type="button" variant="ghost" size="sm" aria-expanded={helpOpen} className="text-muted-foreground hover:text-foreground h-7 gap-1 px-1.5 font-normal" onClick={() => setHelpOpen((o) => !o)}>
                    <InfoIcon className="size-3.5" aria-hidden />
                    <span>How matching works</span>
                    <ChevronDownIcon className={cn("size-3.5 transition-transform", helpOpen && "rotate-180")} aria-hidden />
                  </Button>
                </div>
                {helpOpen && (
                  <div data-slot="matching-help" className="bg-muted/35 rounded-lg border px-3 py-2.5 text-xs/relaxed">
                    <Rows lines={MATCHING} className="gap-x-4 gap-y-1.5" />
                  </div>
                )}
              </div>
              {rules.length === 0 ? (
                <EmptyState icon={<SplitIcon />} title="No routing rules">
                  <span className="flex flex-col items-center gap-3">
                    <Quiet>Traffic follows the default exit.</Quiet>
                    {anyLists ? <Button data-add-rule variant="outline" size="sm" className="max-sm:h-9" disabled={out} onClick={() => add(null)}><PlusIcon />Add rule</Button>
                      : <Button data-add-rule variant="outline" size="sm" className="max-sm:h-9" disabled={out} onClick={() => setAdding({ opening: newId(), to: null })}><PlusIcon />Create rule list</Button>}
                  </span>
                </EmptyState>
              ) : (
                <>
                  <ol aria-label="Rules" className="flex flex-col gap-2">
                    {rules.map((rule, i) => (
                      <RuleCard key={rule.localKey} rule={rule} at={i} count={rules.length} slot={slot} view={view} servers={servers} list={list} locked={out} dirty={form.dirty} used={used}
                        menuKey={menuKey(rule.localKey)} keyOf={usageKey} onChange={(patch) => change(rule.localKey, patch)} onMove={(by) => move(i, by)} onRemove={() => remove(i)}
                        onNewList={() => setAdding({ opening: newId(), to: rule.localKey })} />
                    ))}
                  </ol>
                  <Button data-add-rule variant="outline" size="sm" className="self-start max-sm:h-9" disabled={out || rules.length >= MOST_RULES} onClick={() => add(null)}><PlusIcon />Add rule</Button>
                </>
              )}
              <Separator />
              <section aria-label="Default" className="flex flex-col gap-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-medium">Default</span>
                  <Quiet>Applies when no rule matches</Quiet>
                </div>
                <ExitMenu value={exit} onChange={(to) => form.edit({ exit: to })} busy={out} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
                  label={`Default exit of ${slot.name}`} align="end" factSide="left" className="w-full max-sm:h-10" />
                <RouteStatus route={slot} applied={slot.runtime.applied} exit={exit} slot={slot} view={view} servers={servers} list={list} dirty={form.dirty} unchanged={sameExit(slot.exit, exit)} menuKey={slot.id} keyOf={usageKey} />
              </section>
              {form.refusal !== null && <FieldError>{refusalWords(form.refusal)}</FieldError>}
              {form.unheard && (
                <div className="flex items-center gap-2">
                  <NoAnswer />
                  <Button size="sm" variant="outline" onClick={form.retry}><RotateCcwIcon />Retry</Button>
                </div>
              )}
            </div>
            {more && <div aria-hidden className="from-popover via-popover/75 pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t to-transparent" />}
          </div>
        </OpenMenus>
        {/* A toast stands over the sheet's corner, where its Save is: Save stands clear of it. */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t px-4 pt-3 pb-[max(0.75rem,var(--toast-cover,0px))]">
          {form.dirty || saving ? (
            <>
              {incompleteAt >= 0 ? (
                <button type="button" className="text-warning mr-auto truncate text-left underline-offset-4 hover:underline"
                  onClick={() => {
                    const rule = rules[incompleteAt]
                    if (!rule || !bodyEl) return
                    const part = rule.list === null ? "list" : "exit"
                    const target = bodyEl.querySelector<HTMLElement>(`[data-rule="${CSS.escape(rule.localKey)}"] [data-field=${part}] button`)
                    target?.scrollIntoView({ behavior: "smooth", block: "center" })
                    target?.focus({ preventScroll: true })
                  }}>
                  Complete rule {incompleteAt + 1} to save
                </button>
              ) : unloadedAt >= 0 ? <Toned tone="warn" className="mr-auto truncate whitespace-normal">Rule {unloadedAt + 1} list not ready</Toned>
                : <Quiet className="mr-auto">Unsaved changes · Saving reconnects active connections</Quiet>}
              <Button variant="outline" className="max-sm:h-10 max-sm:px-3" disabled={out} onClick={form.discard}>Discard</Button>
              <Button className="max-sm:h-10 max-sm:px-3" disabled={!can} aria-busy={saving || undefined} onClick={save}>{saving && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Save</Button>
            </>
          ) : <Button variant="outline" className="max-sm:h-10 max-sm:px-3" onClick={close}>Close</Button>}
        </div>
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
      </SheetContent>
    </Sheet>
    {adding && <AddRuleList key={adding.opening} opening={adding.opening} onAdded={made} onClose={() => setAdding(null)} />}
    </>
  )
}

/** What keeps the whole slot from carrying anything, whichever route: its VPN Client's trouble, every route offline, or a tunnel with no
 * handshake past its grace. */
function Warning({ slot, view }: { slot: SlotView; view: View }) {
  const client = clientLine(slot, view.unifiTrouble)
  const closed = slot.runtime.phase === "closed" && routesOf(slot).every((r) => r.status === "failed")
  const quiet = client === null && !closed && unestablished(slot)
  const connecting = useConnectingGrace(slot.createdAt, quiet)
  const words = (): ReactNode => {
    switch (client?.kind) {
      case "clientDisabled": return <span className="text-warning">VPN Client disabled</span>
      case "clientDeleted": return <span className="text-warning">Deleted</span>
      case "clientTrouble": { const { tone, words: said } = CLIENT_TROUBLES[client.trouble]; return <Toned tone={tone}>{said}</Toned> }
      case "creatingClient": return <Pending words="Creating VPN Client…" value="Creating VPN Client…" />
      case "noClient": return <span className="text-warning">No VPN Client</span>
      case undefined: return closed ? <span className="text-destructive">All exits offline — VPN Client closed (UniFi fallback applies)</span> : quiet && !connecting ? <span className="text-warning">Not connected</span> : null
    }
  }
  const said = words()
  return said && <div role="status" data-slot="routing-warning" className="bg-muted/50 flex min-h-8 items-center rounded-md px-2 py-1">{said}</div>
}

/** One rule: its place, its moves and its Remove over its list and its Exit, and what it does now under them. */
function RuleCard({ rule, at, count, slot, view, servers, list, locked, dirty, used, menuKey, keyOf, onChange, onMove, onRemove, onNewList }: {
  rule: DraftRule; at: number; count: number; slot: SlotView; view: View; servers: Servers; list: Read<unknown>; locked: boolean; dirty: boolean; used: ReadonlySet<RuleListId>
  menuKey: string; keyOf: (usage: OwnerUsage) => string
  onChange: (patch: Partial<DraftRule>) => void; onMove: (by: -1 | 1) => void; onRemove: () => void; onNewList: () => void
}) {
  const n = at + 1
  const stored = slot.rules.find((r) => r.id === rule.id)
  const ruleList = view.ruleLists.find((l) => l.id === rule.list)
  const named = rule.list === null ? `rule ${n}` : `rule ${n}, ${listName(rule.list, view.ruleLists)}`
  const icon = "text-muted-foreground hover:text-foreground min-h-9 min-w-9 sm:min-h-7 sm:min-w-7"
  const unchanged = stored !== undefined && stored.list === rule.list && rule.exit !== null && sameExit(stored.exit, rule.exit)
  const missingList = rule.list === null
  const missingExit = rule.exit === null
  const incomplete = missingList || missingExit
  const blocked = !incomplete && unchanged && stored?.status === "failed"
  return (
    <li data-rule={rule.localKey} aria-label={`Rule ${n}`} className={cn("flex flex-col gap-2 rounded-lg border p-2.5", blocked && "border-destructive/50")}>
      <div className="flex items-center gap-0.5">
        <Quiet className="mr-auto tabular-nums">Rule {n}</Quiet>
        <span className="-mr-1.5 flex items-center gap-0.5">
          <Button type="button" data-part="up" variant="ghost" size="icon" className={icon} aria-label={`Move ${named} up`} title="Move up" disabled={locked || at === 0} onClick={() => onMove(-1)}><ArrowUpIcon /></Button>
          <Button type="button" data-part="down" variant="ghost" size="icon" className={icon} aria-label={`Move ${named} down`} title="Move down" disabled={locked || at === count - 1} onClick={() => onMove(1)}><ArrowDownIcon /></Button>
          <Button type="button" data-part="remove" variant="ghost" size="icon" className={cn(icon, "ml-1.5")} aria-label={`Remove ${named}`} title="Remove" disabled={locked} onClick={onRemove}><Trash2Icon /></Button>
        </span>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1" data-field="list">
          <span className="text-muted-foreground text-[11px]">Rule list</span>
          <ListPicker value={rule.list} lists={view.ruleLists} used={used} label={`Rule list of rule ${n}`} disabled={locked} className={cn("w-full max-sm:h-10", missingList && "border-warning/70")} onChange={(to) => onChange({ list: to })} onNew={onNewList} />
        </div>
        <div className="flex min-w-0 flex-col gap-1" data-field="exit">
          <span className="text-muted-foreground text-[11px]">Exit</span>
          <ExitMenu value={rule.exit} onChange={(exit) => onChange({ exit })} busy={locked} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
            label={`Exit of rule ${n}`} align="end" factSide="left" className={cn("w-full max-sm:h-10", missingExit && "border-warning/70")} />
        </div>
      </div>
      {ruleList && !loaded(ruleList) ? <ListWait list={ruleList} />
        : incomplete ? (
          <div data-slot="rule-line" className="flex min-h-6 items-center gap-1.5">
            <Toned tone="warn" className="whitespace-normal">
              {missingList && missingExit ? "Choose a rule list and exit" : missingList ? "Choose a rule list" : "Choose an exit"}
            </Toned>
          </div>
        ) : <RouteStatus route={stored ? ruleRoute(slot, stored) : null} applied={stored?.applied ?? null} exit={rule.exit} rule={stored} slot={slot} view={view} servers={servers} list={list} dirty={dirty} unchanged={unchanged} menuKey={menuKey} keyOf={keyOf} />}
    </li>
  )
}

/** A rule's list that nothing was accepted of yet, which the daemon takes no rule on. */
function ListWait({ list }: { list: RuleListView }) {
  const refresh = useListRefresh(list)
  return (
    <div data-slot="rule-line" className="flex min-h-6 items-center gap-1.5">
      {fetchedOf(list.origin) === "first" || !refresh ? <Pending words="Fetching list…" value="Fetching list…" />
        : <><Toned tone="bad" className="min-w-0 flex-1 truncate">Initial fetch failed</Toned><RetryRefresh refresh={refresh} /></>}
    </div>
  )
}

/** What a route does now, under its Exit. While dirty, untouched rules keep a read-only status summary (including red offline alerts)
 * so faults never vanish mid-edit, while interactive server switches stay disabled until saved. */
function RouteStatus({ route, applied, exit, rule, slot, view, servers, list, dirty, unchanged, menuKey, keyOf }: {
  route: Route | null; applied: Selection | null; exit: Exit | null; rule?: SlotRuleView; slot: SlotView; view: View; servers: Servers; list: Read<unknown>; dirty: boolean; unchanged: boolean
  menuKey: string; keyOf: (usage: OwnerUsage) => string
}) {
  const factsOf = useRouteFacts(view, servers, list)
  const isRule = rule !== undefined
  const words = (): ReactNode => {
    if (dirty) {
      if (unchanged && route && slot.unifi.client === "present") {
        const line = routeLine(route, factsOf(route))
        if (line.kind === "failed") return <><span className="bg-destructive size-2 shrink-0 rounded-full" aria-hidden /><span className="text-destructive truncate">{isRule ? `${line.reason} · traffic blocked` : line.reason}</span></>
        if (line.kind === "ownerEmpty") return <><span className="bg-destructive size-2 shrink-0 rounded-full" aria-hidden /><Toned tone="bad" className="truncate">{isRule ? "No servers · traffic blocked" : "No servers"}</Toned></>
        if (line.kind === "on" && isOwner(route.exit)) {
          return (
            <span className="flex min-w-0 flex-1 items-center gap-1.5" title="Save or discard changes to switch servers">
              <span className="flex min-w-0 flex-1 items-center gap-1"><Quiet className="shrink-0">via</Quiet><ServerName id={line.server.id} servers={servers} sources={view.sources} withProvider={false} /></span>
              <Quiet title={route.leavingBy ? undefined : pingTitle(line.server)} className="whitespace-nowrap tabular-nums">{readingOf(route, line.server)}</Quiet>
            </span>
          )
        }
      }
      if (exit?.kind === "server") return <Quiet>No failover</Quiet>
      if (exit?.kind === "direct") return <Quiet>Direct to WAN</Quiet>
      if (exit?.kind === "block") return <Quiet>Traffic dropped</Quiet>
      return null
    }
    if (!route || slot.unifi.client !== "present") return null
    const line = routeLine(route, factsOf(route))
    if (isOwner(route.exit)) return <RouteState route={route} line={line} menuKey={menuKey} keyOf={keyOf} view={view} servers={servers} list={list} align="end" factSide="left" isRule={isRule} />
    if (route.pending) return <Pending words="Applying…" value="Applying…" />
    switch (route.exit.kind) {
      case "direct": return <Quiet>{applied?.kind === "direct" ? "Direct to WAN" : "—"}</Quiet>
      case "block": return <Quiet>{applied?.kind === "block" ? "Traffic dropped" : "—"}</Quiet>
      case "server":
        if (line.kind !== "on") return <RouteState route={route} line={line} menuKey={menuKey} view={view} servers={servers} list={list} isRule={isRule} />
        return (
          <>
            <RatingDot server={line.server} />
            {line.lastKnown ? <LastActive label={line.server.label} /> : <Quiet>No failover</Quiet>}
            <Quiet className="ml-auto whitespace-nowrap tabular-nums">{readingOf(route, line.server)}</Quiet>
          </>
        )
    }
  }
  const said = words()
  const pending = !dirty && rule?.listPending === true
  if (said === null && !pending) return null
  return (
    <div data-slot="rule-line" className="flex min-h-6 items-center gap-1.5">
      {said}
      {pending && <Quiet className="shrink-0 whitespace-pre"> · Update pending</Quiet>}
    </div>
  )
}
