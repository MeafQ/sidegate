import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router"
import { SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { DeleteDialog } from "@/components/delete-dialog"
import { clientsOn, InspectorLayout, ListInspector, routeDefault, stands, type RouteContext } from "@/components/inspector"
import { NameEdit } from "@/components/name-edit"
import { Loaded, useRead, type Read } from "@/components/page"
import { complete, MOST_RULES, PipelineCard, type Chosen, type DraftRule, type Servers } from "@/components/pipeline-card"
import { anyLists, CompleteRule, FROM_PROFILE, LeaveDialog, profileLists, useRulePipeline, WriteTrouble } from "@/components/rule-pipeline"
import { NotFound } from "@/components/slot-board"
import { DeleteButton } from "@/components/source-heading"
import { useSplitRouteWrite, type RenameFrom } from "@/components/split-route-write"
import { Quiet, SaveButton, SlotDot, StillSaving } from "@/components/status"
import { say } from "@/components/toast"
import { actions, newId, type ItemWay } from "@/lib/api"
import { scrollBehavior, useKeysBack } from "@/lib/focus"
import { counted } from "@/lib/format"
import { docked, NEW_LIST, sameInspect, useInspect, usePageBlocker, type Inspect, type PageBlocker } from "@/lib/inspect"
import { serversRead, stateRead, useServerIndex } from "@/lib/queries"
import { insertedRules, ruleExit, splitRouteName } from "@/lib/rule-profile"
import type { Exit, LeafExit, RuleId, RuleListId, ServerExit, SlotRuleInput, SplitRouteInput, SplitRouteView, View } from "@/lib/schema"
import { exitWords, listed, revealing, splitRouteAt, toRuleInput } from "@/lib/slots"
import { NAME_IN_USE } from "@/lib/troubles"
import { useForm } from "@/lib/use-write"
import type { ControlKey, Form } from "@/lib/write"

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
/* Save and Discard stay at the bottom of the screen while the rules run on past it, so an unsaved edit is never out of sight. */
const SAVE_BAR = "bg-background sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t py-3"
/* A save's trouble is the bar's first row, over its buttons. */
const BAR_TROUBLE = "basis-full"


/** Says that lists made while drafting a split route stay in Rule lists though the draft goes. */
const ADDED = "split-route:added" as ControlKey
const sayKept = (names: readonly string[]) => {
  if (names.length > 0) say({ id: ADDED, mark: "ok", what: "Added to Rule lists", why: `${listed([...names])} ${names.length === 1 ? "stays" : "stay"} in Rule lists`, muted: null, button: null, stays: false }, () => {})
}

/** The split route's side of the docked inspector, shared by its editor and its create page: which rule the inspector shows, the
 * presses that move it, and what the inspector may do to the draft. */
function useRouteInspector({ view, rules, defaultExit, name, path, splitRoute, clients, locked, pipeline, page }: {
  view: View; rules: readonly DraftRule[]; defaultExit: LeafExit | null; name: string; path: string; splitRoute: SplitRouteView | null
  clients: RouteContext["clients"]; locked: boolean; pipeline: ReturnType<typeof useRulePipeline>; page: PageBlocker
}) {
  const { asked, seed, select, back } = useInspect()
  const [made, setMade] = useState<readonly RuleListId[]>([])
  const shown: Inspect = asked !== null && stands(asked, view) ? asked : routeDefault(rules, view)
  const selected = shown.kind === "list" ? rules.find((r) => r.list === shown.id)?.localKey ?? null : shown.kind === "new" ? pipeline.asking : null
  const choose = (key: string, how: Chosen) => {
    if (how === "focus" && (page.holding || !docked())) return
    const rule = rules.find((r) => r.localKey === key)
    if (!rule) return
    pipeline.ask(rule.list === null ? key : null)
    const next: Inspect = rule.list === null ? NEW_LIST : { kind: "list", id: rule.list }
    if (!sameInspect(asked, next)) select(next)
  }
  const newList = (key: string, text: string) => {
    pipeline.ask(key)
    select(NEW_LIST, text)
  }
  const note = (id: RuleListId) => setMade((was) => [...was, id])
  /* On a phone the route is hidden under the inspector, so a fix made in its rules goes back to it first, to show it. */
  const picking = useRef<RuleListId | null>(null)
  useEffect(() => {
    const id = picking.current
    if (id === null || asked !== null) return
    picking.current = null
    pipeline.route.pickAnother(id)
  })
  const route: RouteContext = {
    name, path, splitRoute, rules, defaultExit, clients, locked, room: pipeline.room, populated: (splitRoute?.rules.length ?? 0) > 0,
    asking: rules.find((r) => r.localKey === pipeline.asking)?.list ?? null,
    ...pipeline.route,
    removeRuleOf: (id) => { pipeline.route.removeRuleOf(id); if (!docked()) back() },
    pickAnother: (id) => { if (docked()) pipeline.route.pickAnother(id); else { picking.current = id; back() } },
    added: (id) => { note(id); pipeline.route.added(id) },
    insert: (lists, proxy, to) => {
      for (const l of lists) note(l.list)
      return pipeline.route.insert(lists, proxy, to)
    },
  }
  /* What the draft took of the lists made here, by name, for the toast its Discard says. */
  const kept = () => made.flatMap((id) => view.ruleLists.filter((l) => l.id === id).map((l) => l.name))
  const servers = useServerIndex()
  const inspector = (
    <ListInspector view={view} inspect={shown} route={route} page={page} pushed={asked !== null} backLabel={name} seed={seed} servers={servers}
      onSelect={(next, text) => { if (next.kind !== "new") pipeline.ask(null); select(next, text) }} onBack={back} />
  )
  return { inspecting: asked !== null, selected, defaulted: asked === null, choose, newList, inspector, kept, forget: () => setMade([]) }
}

/** "Checked top to bottom · first match wins", over the pipeline. */
const Order = () => <Quiet className="-mb-1 text-[11px]">Checked top to bottom · first match wins</Quiet>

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
    ownsNoAnswer: true,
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
  const pipeline = useRulePipeline({ rules, defaultExit, locked: out, onRules: (next) => { setDrafted(next); edit({ rules: next }) }, onDefault: (to) => edit({ default: to }) })
  const [deleting, setDeleting] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const saveButton = useRef<HTMLButtonElement>(null)
  const savePressed = useKeysBack(out, saveButton)

  /* Only a move off the page leaves the draft: the inspector's moves are the address's search alone. */
  const page = usePageBlocker({ leaves: (current, next) => (form.dirty || saving) && current.pathname !== next.pathname })
  const asks = page.kind === "leave" && !saving
  useLayoutEffect(() => { if (page.kind === "leave" && saving) page.blocker.reset?.() }, [page.kind, page.blocker, saving])

  const usedBy = clientsOn(splitRoute, view.slots)
  const usingSlots = usedBy.filter((u) => !u.reverts).map((u) => u.slot)
  const present = usingSlots.filter((s) => s.unifi.client === "present")
  const activeSlot = present[0] ?? usingSlots[0] ?? null
  const shownName = renaming ? rename.shown.name : splitRoute.name
  const inspector = useRouteInspector({ view, rules, defaultExit, name: shownName, path: splitRouteAt(splitRoute.id), splitRoute, clients: present, locked: out, pipeline, page })
  const canSave = form.dirty && !out && pipeline.incompleteAt === -1
  const save = () => {
    if (!canSave) return
    savePressed()
    if (form.retries) form.retry()
    else form.press()
  }
  const discard = () => {
    sayKept(inspector.kept())
    inspector.forget()
    form.discard()
  }

  const main = (
    <div ref={(el) => { box.current = el; pipeline.container(el) }} className="flex flex-col gap-3" data-control={actions.splitRoute(splitRoute.id).control}>
      {/* On touch the heading's icon buttons reach 8px under their line, so Used by stands that far below it. */}
      <div className="flex flex-col gap-1 pointer-coarse:gap-2">
        <div data-slot="split-route-heading" className={HEADING}>
          <div className={TITLE}>
            <SplitIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
            <NameEdit shown={shownName} start={shownName} pending={renaming} waits={out}
              refuse={(text) => (isSplitNameTaken(text, view.splitRoutes, splitRoute.id) ? NAME_IN_USE : null)}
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
            <DeleteButton name={splitRoute.name} disabled={out} onDelete={() => setDeleting(true)} />
          </span>
        </div>
        {usedBy.length > 0 && (
          <div data-slot="used-by" className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span>Used by</span>
            {usedBy.map(({ slot, reverts }, i) => (
              <span key={slot.id} className="inline-flex items-center gap-1.5">
                <Link to="/" state={revealing(slot.id)} className="group/link text-foreground inline-flex min-h-6 items-center gap-1.5" title={reverts ? `${slot.name} reverts to this after its timed switch` : undefined}>
                  <SlotDot slot={slot} servers={servers} />
                  <span className="decoration-foreground/50 group-hover/link:decoration-foreground pb-0.5 underline underline-offset-2">{slot.name}</span>
                </Link>
                {reverts && <span>(reverts)</span>}
                {/* Each name but the last ends in its dot, so a line that wraps never starts with one. */}
                {i < usedBy.length - 1 && <span aria-hidden>·</span>}
              </span>
            ))}
          </div>
        )}
      </div>

      <Order />
      <PipelineCard {...pipeline.card} defaultExit={defaultExit} activeSlot={activeSlot} splitRoute={splitRoute} view={view} servers={servers} list={list} dirty={form.dirty} flagIncomplete
        selected={inspector.selected} defaulted={inspector.defaulted} onSelectRule={inspector.choose} onNewList={inspector.newList} onChangeDefault={(to) => edit({ default: to })} />

      {(form.dirty || saving) ? (
        <div className={SAVE_BAR}>
          <WriteTrouble refusal={form.refusal} unheard={form.unheard} failedWith={form.failedWith} rules={rules} view={view} onRetry={form.retry} className={BAR_TROUBLE} />
          {pipeline.incompleteAt >= 0 ? <CompleteRule at={pipeline.incompleteAt} verb="save" onPress={pipeline.toIncomplete} />
            : present.length > 0 ? <Quiet className="mr-auto text-xs">Saving interrupts {listed(present.map((s) => s.name))}</Quiet> : null}
          <StillSaving slow={form.slow} />
          <Button variant="outline" disabled={out} onClick={discard}>Discard</Button>
          <SaveButton ref={saveButton} busy={out} spinning={saving} disabled={!canSave} onClick={save}>Save</SaveButton>
        </div>
      ) : <WriteTrouble refusal={form.refusal} unheard={form.unheard} failedWith={form.failedWith} rules={rules} view={view} onRetry={form.retry} />}

      <LeaveDialog open={asks} name={shownName} blocker={page.blocker} back={() => firstEnabled(saveButton.current, nameControl(box.current))} onDiscard={() => { page.held.current?.discard(); discard() }} />
      {deleting && <DeleteDialog doomed={{ kind: "splitRoute", splitRoute }} view={view} servers={servers} list={list} onClose={() => setDeleting(false)} />}
    </div>
  )
  return <InspectorLayout inspecting={inspector.inspecting} main={main} inspector={inspector.inspector} />
}

/** A new split route as one form: Everything else's Exit is null while a routing profile it opened of proxies the rest. */
type NewDraft = { name: string; default: LeafExit | null; rules: readonly DraftRule[] }

/** What a new split route opens on: a free name and a rule to pick, or, of a routing profile, its name, a rule of each list it can
 * match on in its order, Block and Direct taken and a proxy's Exit a server's to pick, and its default the same way. An import from
 * Rule lists carries the proxy it picked, and whether Everything else follows the profile. `seeded`: it is a profile's, so what is
 * still to pick says so from the start. */
type NewStart = NewDraft & { readonly defaultServerOnly: boolean; readonly seeded: boolean }
type Carried = { readonly proxy?: ServerExit | null; readonly everythingElse?: boolean }

function startOf(view: View, from: string | null, carried: Carried): NewStart {
  const source = from === null ? undefined : view.ruleSources.find((s) => s.id === from)
  if (source?.holds.kind !== "profile") {
    return { name: freeSplitName(view.splitRoutes), default: { kind: "direct" }, rules: anyLists(view) ? [{ localKey: newId(), id: null, list: null, exit: null }] : [], defaultServerOnly: false, seeded: false }
  }
  const proxy = carried.proxy ?? null
  const rules = insertedRules(profileLists(source, view.ruleLists)).slice(0, MOST_RULES)
    .map((r): DraftRule => ({ localKey: newId(), id: null, list: r.list, exit: r.exit ?? (r.proxied ? proxy : null), serverOnly: r.proxied || undefined }))
  const fallback = carried.everythingElse === false ? { kind: "direct" as const } : ruleExit(source.holds.defaultExit) ?? proxy
  return { name: splitRouteName(source.name, view.splitRoutes), default: fallback, rules, defaultServerOnly: ruleExit(source.holds.defaultExit) === null && carried.everythingElse !== false, seeded: true }
}

/** What a draft matches and where it goes, to tell an edit from what the page opened on. */
const shapeOf = ({ default: def, rules }: Pick<NewDraft, "default" | "rules">) => JSON.stringify([def, rules.map((r) => [r.list, r.exit])])

/** Create mode for a new split route at NEW_SPLIT_ROUTE, of a routing profile at `?fromProfile=<id>`. */
function NewSplitRoute({ view, servers, list, from }: { view: View; servers: Servers; list: Read<unknown>; from: string | null }) {
  const navigate = useNavigate()
  const location = useLocation()
  const [start] = useState(() => startOf(view, from, (location.state ?? {}) as Carried))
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
    ownsNoAnswer: true,
  }
  const form = useForm(formDef)
  const out = form.phase === "out"
  const { name, rules, default: defaultExit } = form.shown
  const pipeline = useRulePipeline({ rules, defaultExit, locked: out, onRules: (next) => form.edit({ rules: next }), onDefault: (to) => form.edit({ default: to }) })
  const cardBox = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const createPressed = useKeysBack(out, createButton)

  const made = !out && form.made !== null && view.splitRoutes.some((s) => s.id === form.made) ? form.made : undefined
  useEffect(() => { if (made !== undefined) navigate(splitRouteAt(made), { replace: true }) }, [made, navigate])

  const typed = typing ?? name
  const edited = typed !== start.name || shapeOf({ default: defaultExit, rules }) !== shapeOf(start)
  const prompts = edited || start.seeded
  /* A new split route of another profile, or a blank one, is a leave of this one too; the inspector's moves are not. */
  const fromOf = (search: string) => new URLSearchParams(search).get(FROM_PROFILE)
  const page = usePageBlocker({
    leaves: (current, next) => edited && !out && (next.pathname !== current.pathname || fromOf(next.search) !== fromOf(current.search)),
    exempt: (next) => form.made !== null && next.pathname === splitRouteAt(form.made),
  })
  const inspector = useRouteInspector({ view, rules, defaultExit, name: typed.trim() || "New split route", path: location.pathname, splitRoute: null, clients: [], locked: out, pipeline, page })
  const cancel = () => {
    if (out) return
    if ((location.state as { inApp?: boolean } | null)?.inApp) void navigate(-1)
    else void navigate("/")
  }

  const canCreate = !out && typed.trim() !== "" && !isSplitNameTaken(typed, view.splitRoutes) && rules.length > 0 && pipeline.incompleteAt === -1 && defaultExit !== null
  const create = () => {
    if (!canCreate) return
    createPressed()
    if (typed.trim() !== name) {
      form.edit({ name: typed.trim() })
      setWhat(typed.trim())
    }
    if (form.retries) form.retry()
    else form.press()
  }
  const toDefault = () => {
    const target = cardBox.current?.querySelector<HTMLElement>("section[aria-label=Default] [role=combobox]")
    target?.scrollIntoView({ behavior: scrollBehavior(), block: "center" })
    target?.focus({ preventScroll: true })
  }

  const main: ReactNode = (
    <div ref={(el) => { box.current = el; pipeline.container(el) }} className="flex flex-col gap-3" data-control={actions.createSplitRoute(opening).control}>
      <div data-slot="split-route-heading" className={HEADING}>
        <div className={TITLE}>
          <SplitIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <NameEdit shown={name} start={name} startNaming waits={out}
            refuse={(text) => (isSplitNameTaken(text, view.splitRoutes) ? NAME_IN_USE : null)}
            onDraft={setTyping}
            onFinish={(typedName) => {
              const next = typedName?.trim()
              if (out || !next || next === name) return
              form.edit({ name: next })
              setWhat(next)
            }} />
        </div>
      </div>

      <Order />
      <div ref={cardBox}>
        <PipelineCard {...pipeline.card} defaultExit={defaultExit} defaultServerOnly={start.defaultServerOnly} activeSlot={null} splitRoute={null} view={view} servers={servers} list={list} dirty={false} flagIncomplete={prompts}
          selected={inspector.selected} defaulted={inspector.defaulted} onSelectRule={inspector.choose} onNewList={inspector.newList} onChangeDefault={(to) => form.edit({ default: to })} />
      </div>

      <div className={SAVE_BAR}>
        <WriteTrouble refusal={form.refusal} unheard={form.unheard} failedWith={form.failedWith} rules={rules} view={view} onRetry={form.retry} className={BAR_TROUBLE} />
        {!prompts ? null : pipeline.incompleteAt >= 0 ? <CompleteRule at={pipeline.incompleteAt} verb="create" onPress={pipeline.toIncomplete} />
          : defaultExit === null ? <button type="button" className="text-warning mr-auto truncate text-left underline-offset-4 hover:underline" onClick={toDefault}>Pick Everything else&apos;s exit to create</button>
          : rules.length === 0 && view.ruleLists.length > 0 ? <Quiet className="text-warning mr-auto text-xs">Add at least one rule to create</Quiet> : null}
        {/* With no rule list yet, nothing can be picked: why Create waits, from the start. */}
        {view.ruleLists.length === 0 && (!prompts || rules.length === 0) && <Quiet className={prompts ? "text-warning mr-auto text-xs" : "mr-auto text-xs"}>Add a rule list first</Quiet>}
        <StillSaving slow={form.slow} />
        <Button variant="outline" disabled={out} onClick={cancel}>Cancel</Button>
        <SaveButton ref={createButton} busy={out} disabled={!canCreate} onClick={create}>Create</SaveButton>
      </div>

      <LeaveDialog open={page.kind === "leave"} name={typed.trim() || "New split route"} blocker={page.blocker} back={() => firstEnabled(createButton.current, nameControl(box.current))}
        onDiscard={() => { page.held.current?.discard(); sayKept(inspector.kept()); form.discard() }} />
    </div>
  )
  return <InspectorLayout inspecting={inspector.inspecting} main={main} inspector={inspector.inspector} />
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
