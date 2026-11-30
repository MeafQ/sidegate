import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, useBlocker, useLocation, useNavigate, useParams, useSearchParams, type Location } from "react-router"
import { SplitIcon, Undo2Icon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useAddRuleList } from "@/components/add-rule-list-dialog"
import { LinkWords, TextLink } from "@/components/card"
import { DraftActions } from "@/components/commit"
import { DeleteDialog } from "@/components/delete-dialog"
import { LeaveDialog } from "@/components/discard-dialog"
import { DialogDrafts } from "@/components/form-dialog"
import { clientsOn, InspectorLayout, ListInspector, routeDefault, stands, type RouteContext } from "@/components/inspector"
import { NameEdit } from "@/components/name-edit"
import { HEADING_STACK, Loaded, useRead, type Read } from "@/components/page"
import { complete, MOST_RULES, PipelineCard, type Chosen, type DraftRule, type Servers } from "@/components/pipeline-card"
import { anyLists, CompleteRule, FROM_PROFILE, profileLists, useRulePipeline, WriteTrouble } from "@/components/rule-pipeline"
import { NotFound } from "@/components/slot-board"
import { DeleteButton } from "@/components/source-heading"
import { useSplitRouteWrite, type RenameFrom } from "@/components/split-route-write"
import { Quiet, SlotDot } from "@/components/status"
import { say } from "@/components/toast"
import { actions, newId, type ItemWay } from "@/lib/api"
import { scrollBehavior } from "@/lib/focus"
import { counted } from "@/lib/format"
import { docked, sameInspect, useInspect, type Inspect } from "@/lib/inspect"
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
/* Its icon stands on the name's 28px line, so a refused name's reason under its field moves nothing beside it. */
const TITLE = "flex min-h-7 min-w-0 flex-1 items-start gap-2"
const TITLE_ICON = <span className="flex h-7 shrink-0 items-center"><SplitIcon className="text-muted-foreground size-4" aria-hidden /></span>
/* Save and Discard stay at the bottom of the screen while the rules run on past it, so an unsaved edit is never out of sight. */
const SAVE_BAR = "bg-background sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t py-3"
/* A save's trouble is the bar's first row, over its buttons. */
const BAR_TROUBLE = "basis-full"


/** Says that lists made while drafting a split route stay in Rule lists though the draft goes. */
const ADDED = "split-route:added" as ControlKey
const sayKept = (names: readonly string[]) => {
  if (names.length > 0) say({ id: ADDED, mark: "ok", what: "Added to Rule lists", why: `${listed([...names])} ${names.length === 1 ? "stays" : "stay"} in Rule lists`, muted: null, button: null, stays: false }, () => {})
}

/** The page's one blocker, as a router takes one: a leave of what the page edits, or of what a dialog over it holds, which its Leave
 * dialog asks about. `leaves` says whether a navigation leaves the page's draft; a move of `?inspect=` alone never does. `exempt` is
 * a navigation nothing blocks, as a create's move to what it made. Its `drafts` hears a dialog's draft. */
function useLeaveBlocker({ leaves, exempt = () => false }: { leaves: (current: Location, next: Location) => boolean; exempt?: (next: Location) => boolean }) {
  const [held, setHeld] = useState(false)
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    !exempt(nextLocation) && (leaves(currentLocation, nextLocation) || (held && currentLocation.pathname !== nextLocation.pathname)))
  return { blocker, asks: blocker.state === "blocked", drafts: setHeld }
}

/** What a profile's import inserted into the draft, with Undo, which takes its rules back out of the draft alone, the lists staying in
 * Rule lists. Over the rules, so it is in sight beside the docked inspector and on a phone alike. */
function Inserted({ count, undone, locked, onUndo, onDismiss }: { count: number; undone: boolean; locked: boolean; onUndo: () => void; onDismiss: () => void }) {
  return (
    <div role="status" data-slot="inserted" className="bg-muted/40 flex min-h-9 items-center gap-2 rounded-lg border py-1 pr-1 pl-3 text-xs">
      <span className="min-w-0 flex-1">{undone ? "Insert undone · the lists stay in Rule lists" : `Inserted ${counted(count, "rule")}`}</span>
      {!undone && <Button size="xs" variant="outline" disabled={locked} onClick={onUndo}><Undo2Icon />Undo</Button>}
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" title="Dismiss" className="text-muted-foreground" onClick={onDismiss}><XIcon /></Button>
    </div>
  )
}

/** The split route's side of the docked inspector, shared by its editor and its create page: which rule the inspector shows, the
 * presses that move it, Add rule list over the route, and what both may do to the draft. */
function useRouteInspector({ view, rules, defaultExit, name, path, splitRoute, clients, locked, pipeline }: {
  view: View; rules: readonly DraftRule[]; defaultExit: LeafExit | null; name: string; path: string; splitRoute: SplitRouteView | null
  clients: RouteContext["clients"]; locked: boolean; pipeline: ReturnType<typeof useRulePipeline>
}) {
  const { asked, select, back } = useInspect()
  const [made, setMade] = useState<readonly RuleListId[]>([])
  const [inserted, setInserted] = useState<{ count: number; undone: boolean } | null>(null)
  const shown: Inspect | null = asked !== null && stands(asked, view) ? asked : routeDefault(rules, view)
  const selected = shown?.kind === "list" ? rules.find((r) => r.list === shown.id)?.localKey ?? null : null
  const choose = (key: string, how: Chosen) => {
    if (how === "focus" && !docked()) return
    const rule = rules.find((r) => r.localKey === key)
    if (!rule || rule.list === null) return
    const next: Inspect = { kind: "list", id: rule.list }
    if (!sameInspect(asked, next)) select(next)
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
    removeRuleOf: (id) => { pipeline.route.removeRuleOf(id); if (!docked()) back() },
    pickAnother: (id) => { if (docked()) pipeline.route.pickAnother(id); else { picking.current = id; back() } },
    added: (id) => { note(id); pipeline.route.added(id) },
    insert: (lists, proxy, to) => {
      for (const l of lists) note(l.list)
      const count = pipeline.route.insert(lists, proxy, to)
      if (count !== null) setInserted({ count, undone: false })
      return count
    },
  }
  const servers = useServerIndex()
  /* What Add rule list made shows in the docked inspector; on a phone the route stays in sight, the rule filled. */
  const add = useAddRuleList({ view, route, servers, onLanded: (next) => { if (docked() && !sameInspect(asked, next)) select(next) }, onClosed: () => pipeline.ask(null) })
  const newList = (key: string, text: string) => {
    pipeline.ask(key)
    add.open(null, text)
  }
  /* What the draft took of the lists made here, by name, for the toast its Discard says. */
  const kept = () => made.flatMap((id) => view.ruleLists.filter((l) => l.id === id).map((l) => l.name))
  const inspector = (
    <ListInspector view={view} inspect={shown} route={route} pushed={asked !== null} backLabel={name} servers={servers}
      onSelect={select} onBack={back} onAdd={(into) => add.open(into)} />
  )
  const insertedStrip = inserted !== null && (
    <Inserted count={inserted.count} undone={inserted.undone} locked={locked} onDismiss={() => setInserted(null)}
      onUndo={() => { pipeline.route.undoInsert(); setInserted({ ...inserted, undone: true }) }} />
  )
  return {
    inspecting: asked !== null, selected, defaulted: asked === null, choose, newList, inspector, dialog: add.dialog, insertedStrip, kept,
    forget: () => { setMade([]); setInserted(null) },
  }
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

  /* Only a move off the page leaves the draft: the inspector's moves are the address's search alone. */
  const page = useLeaveBlocker({ leaves: (current, next) => (form.dirty || saving) && current.pathname !== next.pathname })
  const asks = page.asks && !saving
  useLayoutEffect(() => { if (page.asks && saving) page.blocker.reset?.() }, [page.asks, page.blocker, saving])

  const usedBy = clientsOn(splitRoute, view.slots)
  const usingSlots = usedBy.filter((u) => !u.reverts).map((u) => u.slot)
  const present = usingSlots.filter((s) => s.unifi.client === "present")
  const activeSlot = present[0] ?? usingSlots[0] ?? null
  const shownName = renaming ? rename.shown.name : splitRoute.name
  const inspector = useRouteInspector({ view, rules, defaultExit, name: shownName, path: splitRouteAt(splitRoute.id), splitRoute, clients: present, locked: out, pipeline })
  const canSave = form.dirty && !out && pipeline.incompleteAt === -1
  const save = () => {
    if (!canSave) return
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
      <div className={HEADING_STACK}>
        <div data-slot="split-route-heading" className={HEADING}>
          <div className={TITLE}>
            {TITLE_ICON}
            {/* A rename saves at once, as a group's does, and carries none of the draft's edits along: the draft stays, moved on to
              * the renamed split route as it lands, so Discard puts back only the rules and the default, and Save meets no 412 of
              * its own rename. */}
            <NameEdit shown={shownName} pending={renaming} waits={out} refusal={rename.refusal}
              refuse={(text) => (isSplitNameTaken(text, view.splitRoutes, splitRoute.id) ? NAME_IN_USE : null)}
              onOpenChange={(open) => setRenameFrom(open ? { name: splitRoute.name, revision: splitRoute.revision } : null)}
              onCommit={(name, canDraw) => rename.rename(name, renameFrom, canDraw)} />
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
                <TextLink asChild className="gap-1.5">
                  <Link to="/" state={revealing(slot.id)} title={reverts ? `${slot.name} reverts to this after its timed switch` : undefined}>
                    <SlotDot slot={slot} servers={servers} />
                    <LinkWords>{slot.name}</LinkWords>
                  </Link>
                </TextLink>
                {reverts && <span>(reverts)</span>}
                {/* Each name but the last ends in its dot, so a line that wraps never starts with one. */}
                {i < usedBy.length - 1 && <span aria-hidden>·</span>}
              </span>
            ))}
          </div>
        )}
      </div>

      {inspector.insertedStrip}
      <Order />
      <PipelineCard {...pipeline.card} defaultExit={defaultExit} activeSlot={activeSlot} splitRoute={splitRoute} view={view} servers={servers} list={list} dirty={form.dirty} flagIncomplete
        selected={inspector.selected} defaulted={inspector.defaulted} onSelectRule={inspector.choose} onNewList={inspector.newList} onChangeDefault={(to) => edit({ default: to })} />

      {(form.dirty || saving) ? (
        <div className={SAVE_BAR}>
          <WriteTrouble refusal={form.refusal} unheard={form.unheard} failedWith={form.failedWith} rules={rules} view={view} onRetry={form.retry} className={BAR_TROUBLE} />
          {pipeline.incompleteAt >= 0 ? <CompleteRule words={`Complete rule ${pipeline.incompleteAt + 1} to save`} onPress={pipeline.toIncomplete} />
            : present.length > 0 ? <Quiet className="mr-auto text-xs">Saving interrupts {listed(present.map((s) => s.name))}</Quiet> : null}
          <DraftActions saveRef={saveButton} busy={out} spinning={saving} slow={form.slow} canSave={canSave} onDiscard={discard} onSave={save} />
        </div>
      ) : <WriteTrouble refusal={form.refusal} unheard={form.unheard} failedWith={form.failedWith} rules={rules} view={view} onRetry={form.retry} />}

      <LeaveDialog open={asks} name={shownName} blocker={page.blocker} back={() => firstEnabled(saveButton.current, nameControl(box.current))} onDiscard={discard} />
      {deleting && <DeleteDialog doomed={{ kind: "splitRoute", splitRoute }} view={view} servers={servers} list={list} onClose={() => setDeleting(false)} />}
    </div>
  )
  return (
    <DialogDrafts.Provider value={page.drafts}>
      <InspectorLayout inspecting={inspector.inspecting} main={main} inspector={inspector.inspector} />
      {inspector.dialog}
    </DialogDrafts.Provider>
  )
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

  const made = !out && form.made !== null && view.splitRoutes.some((s) => s.id === form.made) ? form.made : undefined
  useEffect(() => { if (made !== undefined) navigate(splitRouteAt(made), { replace: true }) }, [made, navigate])

  const typed = typing ?? name
  const edited = typed !== start.name || shapeOf({ default: defaultExit, rules }) !== shapeOf(start)
  const prompts = edited || start.seeded
  /* A new split route of another profile, or a blank one, is a leave of this one too; the inspector's moves are not. */
  const fromOf = (search: string) => new URLSearchParams(search).get(FROM_PROFILE)
  const page = useLeaveBlocker({
    leaves: (current, next) => edited && !out && (next.pathname !== current.pathname || fromOf(next.search) !== fromOf(current.search)),
    exempt: (next) => form.made !== null && next.pathname === splitRouteAt(form.made),
  })
  const inspector = useRouteInspector({ view, rules, defaultExit, name: typed.trim() || "New split route", path: location.pathname, splitRoute: null, clients: [], locked: out, pipeline })
  const cancel = () => {
    if (out) return
    if ((location.state as { inApp?: boolean } | null)?.inApp) void navigate(-1)
    else void navigate("/")
  }

  const canCreate = !out && typed.trim() !== "" && !isSplitNameTaken(typed, view.splitRoutes) && rules.length > 0 && pipeline.incompleteAt === -1 && defaultExit !== null
  const create = () => {
    if (!canCreate) return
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
          {TITLE_ICON}
          <NameEdit shown={name} autoOpen commit="form" waits={out} refuse={(text) => (isSplitNameTaken(text, view.splitRoutes) ? NAME_IN_USE : null)}
            onDraft={setTyping} onCommit={(next) => { form.edit({ name: next }); setWhat(next) }} />
        </div>
      </div>

      {inspector.insertedStrip}
      <Order />
      <div ref={cardBox}>
        <PipelineCard {...pipeline.card} defaultExit={defaultExit} defaultServerOnly={start.defaultServerOnly} activeSlot={null} splitRoute={null} view={view} servers={servers} list={list} dirty={false} flagIncomplete={prompts}
          selected={inspector.selected} defaulted={inspector.defaulted} onSelectRule={inspector.choose} onNewList={inspector.newList} onChangeDefault={(to) => form.edit({ default: to })} />
      </div>

      <div className={SAVE_BAR}>
        <WriteTrouble refusal={form.refusal} unheard={form.unheard} failedWith={form.failedWith} rules={rules} view={view} onRetry={form.retry} className={BAR_TROUBLE} />
        {!prompts ? null : pipeline.incompleteAt >= 0 ? <CompleteRule words={`Complete rule ${pipeline.incompleteAt + 1} to create`} onPress={pipeline.toIncomplete} />
          : defaultExit === null ? <CompleteRule words="Pick Everything else's exit to create" onPress={toDefault} />
          : rules.length === 0 && view.ruleLists.length > 0 ? <Quiet className="text-warning mr-auto text-xs">Add at least one rule to create</Quiet> : null}
        {/* With no rule list yet, nothing can be picked: why Create waits, from the start. */}
        {view.ruleLists.length === 0 && (!prompts || rules.length === 0) && <Quiet className={prompts ? "text-warning mr-auto text-xs" : "mr-auto text-xs"}>Add a rule list first</Quiet>}
        <DraftActions saveRef={createButton} busy={out} slow={form.slow} canSave={canCreate} discardLabel="Cancel" onDiscard={cancel} saveLabel="Create" onSave={create} />
      </div>

      <LeaveDialog open={page.asks} name={typed.trim() || "New split route"} blocker={page.blocker} back={() => firstEnabled(createButton.current, nameControl(box.current))}
        onDiscard={() => { sayKept(inspector.kept()); form.discard() }} />
    </div>
  )
  return (
    <DialogDrafts.Provider value={page.drafts}>
      <InspectorLayout inspecting={inspector.inspecting} main={main} inspector={inspector.inspector} />
      {inspector.dialog}
    </DialogDrafts.Provider>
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
