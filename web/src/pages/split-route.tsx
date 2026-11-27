import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Link, useBlocker, useLocation, useNavigate, useParams, useSearchParams } from "react-router"
import { SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { DeleteDialog } from "@/components/delete-dialog"
import { NameEdit } from "@/components/name-edit"
import { Loaded, useRead, type Read } from "@/components/page"
import { ExitMenu } from "@/components/exit-menu"
import { complete, MOST_RULES, PipelineCard, type DraftRule, type Servers } from "@/components/pipeline-card"
import { anyLists, CompleteRule, FROM_PROFILE, LeaveDialog, MatchingHelp, MatchingToggle, profileLists, proxiesWords, useRulePipeline, WriteTrouble } from "@/components/rule-pipeline"
import { NotFound } from "@/components/slot-board"
import { DeleteButton } from "@/components/source-heading"
import { useSplitRouteWrite, type RenameFrom } from "@/components/split-route-write"
import { Quiet, SlotDot } from "@/components/status"
import { OpenMenus } from "@/components/switch-menu"
import { actions, newId, type ItemWay } from "@/lib/api"
import { counted } from "@/lib/format"
import { serversRead, stateRead, useServerIndex } from "@/lib/queries"
import { insertedRules, ruleExit, splitRouteName } from "@/lib/rule-profile"
import type { Exit, LeafExit, RuleId, ServerExit, SlotRuleInput, SplitRouteInput, SplitRouteView, View } from "@/lib/schema"
import { exitWords, splitRouteAt, toRuleInput, type OwnerUsage } from "@/lib/slots"
import { useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"

/** A stored split route's rules and default as one form. Its name is not in the draft: a rename saves at once, a single control of
 * its own, and the form's body sends the name as stored. */
type SplitRouteDraft = { default: LeafExit; rules: readonly DraftRule[] }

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

/** What focus goes back to as a leave is called off: the first of `at` that takes a press, a Save, Create or the name's control. */
const firstEnabled = (...at: (HTMLElement | null | undefined)[]) => at.find((el) => el != null && !el.matches(":disabled, [aria-disabled=true]")) ?? null
const nameControl = (box: HTMLElement | null) => box?.querySelector<HTMLElement>("[data-slot=split-route-heading] :is(input, button)")

/* The heading's row never wraps: a name being typed narrows its field, so the buttons after it keep their place on a phone. */
const HEADING = "flex min-w-0 flex-nowrap items-start justify-between gap-2"
const TITLE = "flex min-h-7 min-w-0 flex-1 items-center gap-2"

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
    body: ({ default: def, rules }) => ({ name: splitRoute.name, default: def, rules: ruleInputs(rules) }),
    print: (field, value) => {
      switch (field) {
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
  const edit = (patch: Partial<SplitRouteDraft>) => {
    if (!form.unheard && JSON.stringify({ ...form.shown, ...patch }) === JSON.stringify(draftOf(splitRoute))) form.discard()
    else form.edit(patch)
  }
  const { container, card, incompleteAt, toIncomplete, dialogs } = useRulePipeline({ rules, view, locked: out, onRules: (next) => { setDrafted(next); edit({ rules: next }) } })
  const [helpOpen, setHelpOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const saveButton = useRef<HTMLButtonElement>(null)

  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    (form.dirty || saving) && currentLocation.pathname !== nextLocation.pathname)
  const asks = blocker.state === "blocked" && !saving
  useLayoutEffect(() => { if (blocker.state === "blocked" && saving) blocker.reset() }, [blocker, saving])

  const isThis = (exit: Exit | undefined) => exit?.kind === "split" && exit.split === splitRoute.id
  const usingSlots = view.slots.filter((s) => isThis(s.exit))
  /* A slot on another Exit for a while, which comes back here when its timed switch ends. */
  const usedBy = [...usingSlots.map((slot) => ({ slot, reverts: false })), ...view.slots.filter((s) => isThis(s.revert?.exit)).map((slot) => ({ slot, reverts: true }))]
  const activeSlot = usingSlots.find((s) => s.unifi.client === "present") ?? usingSlots[0] ?? null
  const canSave = form.dirty && !out && incompleteAt === -1
  const save = () => {
    if (!canSave) return
    if (form.retries) form.retry()
    else form.press()
  }
  const menuKey = (key: string) => `${activeSlot?.id ?? splitRoute.id}:${key}`
  const usageKey = ({ slot: of, rule }: OwnerUsage) => (rule ? menuKey(keyOf(rule.id)) : of.id)
  const shownName = renaming ? rename.shown.name : splitRoute.name

  return (
    <div ref={(el) => { box.current = el; container(el) }} className="flex max-w-3xl flex-col gap-3" data-control={actions.splitRoute(splitRoute.id).control}>
      <div className="flex flex-col gap-1">
        <div data-slot="split-route-heading" className={HEADING}>
          <div className={TITLE}>
            <SplitIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
            <NameEdit shown={shownName} start={shownName} pending={renaming} waits={out}
              refuse={(text) => (isSplitNameTaken(text, view.splitRoutes, splitRoute.id) ? "Name in use" : null)}
              onDraft={(text) => setRenameFrom((from) => (text === null ? null : from ?? { name: splitRoute.name, revision: splitRoute.revision }))}
              /* A rename saves at once, as a group's does, and carries none of the draft's edits along: the draft stays, moved on
               * to the renamed split route as it lands, so Discard puts back only the rules and the default, and Save meets no 412
               * of its own rename. */
              onFinish={(name) => {
                const typed = name?.trim()
                if (!typed || typed === shownName) return
                rename.rename(typed, renameFrom)
              }} />
          </div>
          <span className="flex shrink-0 items-center gap-1">
            <MatchingToggle open={helpOpen} onToggle={() => setHelpOpen((o) => !o)} />
            <DeleteButton name={splitRoute.name} disabled={out} onDelete={() => setDeleting(true)} />
          </span>
        </div>
        {usedBy.length > 0 && (
          <div data-slot="used-by" className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span>Used by</span>
            {usedBy.map(({ slot, reverts }, i) => (
              <span key={slot.id} className="inline-flex items-center gap-1.5">
                {i > 0 && <span aria-hidden>·</span>}
                <Link to="/" className="group/link text-foreground inline-flex items-center gap-1.5" title={reverts ? `${slot.name} reverts to this after its timed switch` : undefined}>
                  <SlotDot slot={slot} servers={servers} />
                  <span className="decoration-foreground/50 group-hover/link:decoration-foreground pb-0.5 underline underline-offset-2">{slot.name}</span>
                </Link>
                {reverts && <span>(reverts)</span>}
              </span>
            ))}
          </div>
        )}
      </div>

      {helpOpen && <MatchingHelp />}

      <OpenMenus>
        <PipelineCard {...card} defaultExit={defaultExit} activeSlot={activeSlot} splitRoute={splitRoute} view={view} servers={servers} list={list} dirty={form.dirty} flagIncomplete
          onChangeDefault={(to) => edit({ default: to })} menuKey={menuKey} keyOf={usageKey} />
      </OpenMenus>

      <WriteTrouble refusal={form.refusal} unheard={form.unheard} onRetry={form.retry} />

      {(form.dirty || saving) && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
          {incompleteAt >= 0 ? <CompleteRule at={incompleteAt} verb="save" onPress={toIncomplete} />
            : usingSlots.length > 0 ? <Quiet className="mr-auto text-xs">Saving reconnects connections</Quiet> : null}
          <Button variant="outline" disabled={out} onClick={form.discard}>Discard</Button>
          <Button ref={saveButton} disabled={!canSave} aria-busy={saving || undefined} onClick={save}>{saving && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Save</Button>
        </div>
      )}

      <LeaveDialog open={asks} blocker={blocker} title="Discard changes?" keep="Keep editing" back={() => firstEnabled(saveButton.current, nameControl(box.current))} onDiscard={form.discard} />

      {dialogs}
      {deleting && <DeleteDialog doomed={{ kind: "splitRoute", splitRoute }} view={view} servers={servers} list={list} onClose={() => setDeleting(false)} />}
    </div>
  )
}

/** A new split route as one form: Everything else's Exit is null while a routing profile it opened of proxies the rest. */
type NewDraft = { name: string; default: LeafExit | null; rules: readonly DraftRule[] }

/** What a new split route opens on: a free name and a rule to pick, or, of a routing profile, its name, a rule of each list it can
 * match on in its order, Block and Direct taken and a proxy's Exit a server's to pick, and its default the same way. `seeded`: it is
 * a profile's, so what is still to pick says so from the start. */
type NewStart = NewDraft & { readonly defaultServerOnly: boolean; readonly seeded: boolean }

function startOf(view: View, from: string | null): NewStart {
  const source = from === null ? undefined : view.ruleSources.find((s) => s.id === from)
  if (source?.holds.kind !== "profile") {
    return { name: freeSplitName(view.splitRoutes), default: { kind: "direct" }, rules: anyLists(view) ? [{ localKey: newId(), id: null, list: null, exit: null }] : [], defaultServerOnly: false, seeded: false }
  }
  const rules = insertedRules(profileLists(source, view.ruleLists)).slice(0, MOST_RULES)
    .map((r): DraftRule => ({ localKey: newId(), id: null, list: r.list, exit: r.exit, serverOnly: r.proxied || undefined }))
  const fallback = ruleExit(source.holds.defaultExit)
  return { name: splitRouteName(source.name, view.splitRoutes), default: fallback, rules, defaultServerOnly: fallback === null, seeded: true }
}

/** What a draft matches and where it goes, to tell an edit from what the page opened on. */
const shapeOf = ({ default: def, rules }: Pick<NewDraft, "default" | "rules">) => JSON.stringify([def, rules.map((r) => [r.list, r.exit])])

/** Over a profile's rules while two or more proxies are still to pick: one server's Exit for all of them, or each its own below. */
function ProxyAll({ words, view, servers, list, busy, onPick }: { words: string; view: View; servers: Servers; list: Read<unknown>; busy: boolean; onPick: (exit: ServerExit) => void }) {
  return (
    <div data-slot="proxy-all" className="bg-muted/35 flex flex-col gap-2 rounded-lg border px-3 py-2 text-xs sm:flex-row sm:items-center sm:gap-3">
      <span className="text-muted-foreground min-w-0 flex-1">{words}</span>
      <ExitMenu serverOnly value={null} onChange={onPick} busy={busy} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
        label="Proxy exit for all" placeholder="Proxy exit for all" align="end" className="h-9 w-full sm:h-7 sm:w-56" />
    </div>
  )
}

/** Create mode for a new split route at NEW_SPLIT_ROUTE, of a routing profile at `?fromProfile=<id>`. */
function NewSplitRoute({ view, servers, list, from }: { view: View; servers: Servers; list: Read<unknown>; from: string | null }) {
  const navigate = useNavigate()
  const location = useLocation()
  const [start] = useState(() => startOf(view, from))
  const [opening] = useState(() => newId())
  const blank: NewDraft = { name: start.name, default: start.default, rules: start.rules }
  const [what, setWhat] = useState(start.name)
  /* The name as typed in its field before Enter or leaving it, null while the field is closed: what Create, leaving and Back go by. */
  const [typing, setTyping] = useState<string | null>(null)
  const formDef: Form<NewDraft, SplitRouteInput, SplitRouteView> = {
    action: actions.createSplitRoute(opening),
    what,
    blank,
    stored: (data, made) => {
      const sr = (data as View | undefined)?.splitRoutes.find((s) => s.id === made)
      return sr ? { value: { name: sr.name, default: sr.default, rules: sr.rules.map(({ id, list: l, exit }) => ({ localKey: id, id, list: l, exit })) }, revision: sr.revision } : null
    },
    body: ({ name, default: def, rules }) => {
      if (def === null) throw new Error("Create waits for Everything else's Exit")
      return { name: name.trim(), default: def, rules: ruleInputs(rules) }
    },
    print: () => null,
    shows: () => true,
  }
  const form = useForm(formDef)
  const out = form.phase === "out"
  const { name, rules, default: defaultExit } = form.shown
  const { container, card, incompleteAt, toIncomplete, dialogs } = useRulePipeline({ rules, view, locked: out, onRules: (next) => form.edit({ rules: next }) })
  const [helpOpen, setHelpOpen] = useState(false)
  const cardBox = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  /* Proxy exit for all goes as its pick fills every proxy, so the focus it had moves on, once its menu has closed. */
  const filled = useRef(false)

  const made = !out && form.made !== null && view.splitRoutes.some((s) => s.id === form.made) ? form.made : undefined
  useEffect(() => { if (made !== undefined) navigate(splitRouteAt(made), { replace: true }) }, [made, navigate])

  const typed = typing ?? name
  const edited = typed !== start.name || shapeOf({ default: defaultExit, rules }) !== shapeOf(start)
  const prompts = edited || start.seeded
  /* A new split route of another profile, or a blank one, is a leave of this one too. */
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    edited && !out && (nextLocation.pathname !== currentLocation.pathname || nextLocation.search !== currentLocation.search) && nextLocation.pathname !== (form.made ? splitRouteAt(form.made) : ""))
  const cancel = () => {
    if (out) return
    if ((location.state as { inApp?: boolean } | null)?.inApp) void navigate(-1)
    else void navigate("/")
  }

  const canCreate = !out && typed.trim() !== "" && !isSplitNameTaken(typed, view.splitRoutes) && rules.length > 0 && incompleteAt === -1 && defaultExit !== null
  const create = () => {
    if (!canCreate) return
    if (typed.trim() !== name) {
      form.edit({ name: typed.trim() })
      setWhat(typed.trim())
    }
    if (form.retries) form.retry()
    else form.press()
  }
  /* The proxies still to pick: a profile's proxied rules with no Exit, and its default while it proxies the rest. */
  const unpicked = proxiesWords(rules, defaultExit === null)
  const proxyAll = (exit: ServerExit) => {
    filled.current = true
    form.edit({ rules: rules.map((r) => (r.serverOnly && r.exit === null ? { ...r, exit } : r)), ...(defaultExit === null ? { default: exit } : {}) })
  }
  const toDefault = () => {
    const target = cardBox.current?.querySelector<HTMLElement>("section[aria-label=Default] [role=combobox]")
    target?.scrollIntoView({ behavior: "smooth", block: "center" })
    target?.focus({ preventScroll: true })
  }
  /* Create once it takes a press, or else the first control still to pick. */
  const toNext = () => {
    if (canCreate) createButton.current?.focus()
    else if (incompleteAt >= 0) toIncomplete()
    else if (defaultExit === null) toDefault()
    else nameControl(box.current)?.focus()
  }
  useEffect(() => {
    if (!filled.current) return
    filled.current = false
    toNext()
  })

  return (
    <div ref={(el) => { box.current = el; container(el) }} className="flex max-w-3xl flex-col gap-3" data-control={actions.createSplitRoute(opening).control}>
      <div data-slot="split-route-heading" className={HEADING}>
        <div className={TITLE}>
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
        </div>
        <span className="flex shrink-0 items-center gap-1">
          <MatchingToggle open={helpOpen} onToggle={() => setHelpOpen((o) => !o)} />
        </span>
      </div>

      {helpOpen && <MatchingHelp />}

      <OpenMenus>
        {unpicked !== null && <ProxyAll words={unpicked} view={view} servers={servers} list={list} busy={out} onPick={proxyAll} />}
        <div ref={cardBox}>
          <PipelineCard {...card} defaultExit={defaultExit} defaultServerOnly={start.defaultServerOnly} activeSlot={null} splitRoute={null} view={view} servers={servers} list={list} dirty={false} flagIncomplete={prompts}
            onChangeDefault={(to) => form.edit({ default: to })} menuKey={(k) => k} keyOf={({ slot, rule }) => (rule ? `${slot.id}:${rule.id}` : slot.id)} />
        </div>
      </OpenMenus>

      <WriteTrouble refusal={form.refusal} unheard={form.unheard} onRetry={form.retry} />

      <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
        {!prompts ? null : incompleteAt >= 0 ? <CompleteRule at={incompleteAt} verb="create" onPress={toIncomplete} />
          : defaultExit === null ? <button type="button" className="text-warning mr-auto truncate text-left underline-offset-4 hover:underline" onClick={toDefault}>Pick Everything else&apos;s exit to create</button>
          : rules.length === 0 ? <Quiet className="text-warning mr-auto text-xs">Add at least one rule to create</Quiet> : null}
        <Button variant="outline" disabled={out} onClick={cancel}>Cancel</Button>
        <Button ref={createButton} disabled={!canCreate} aria-busy={out || undefined} onClick={create}>{out && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Create</Button>
      </div>

      <LeaveDialog open={blocker.state === "blocked"} blocker={blocker} title={`Discard ${name}?`} keep="Cancel" back={() => firstEnabled(createButton.current, nameControl(box.current))} onDiscard={form.discard} />

      {dialogs}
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
  const navigate = useNavigate()
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const splitRoute = view.splitRoutes.find((s) => s.id === id)
  /* A split route that leaves the view, deleted from here or elsewhere, leaves for the Dashboard. What the page last showed says
   * which, so an address that never had one is Not found. */
  const [showed, setShowed] = useState<string | null>(null)
  if (splitRoute && showed !== splitRoute.id) setShowed(splitRoute.id)
  const gone = !splitRoute && showed === id
  useEffect(() => { if (gone) void navigate("/") }, [gone, navigate])
  if (!splitRoute) return gone ? null : <NotFound />
  return <SplitRouteEditor key={splitRoute.id} splitRoute={splitRoute} view={view} servers={servers} list={list} />
}

/* Each profile it opens of is a draft of its own, so a new one of another profile starts over. */
function NewSplitRouteBody({ view }: { view: View }) {
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const from = useSearchParams()[0].get(FROM_PROFILE)
  return <NewSplitRoute key={from ?? ""} view={view} servers={servers} list={list} from={from} />
}

/** A stored split route's page, at /split-routes/:id whatever its id. */
export function SplitRoutePage() {
  return <Loaded query={stateRead} skeleton={<SplitRouteWaiting />}>{(view) => <SplitRouteBody view={view} />}</Loaded>
}

/** A new split route's page, at NEW_SPLIT_ROUTE. */
export function NewSplitRoutePage() {
  return <Loaded query={stateRead} skeleton={<SplitRouteWaiting />}>{(view) => <NewSplitRouteBody view={view} />}</Loaded>
}
