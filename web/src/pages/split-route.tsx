import { useEffect, useLayoutEffect, useState } from "react"
import { Link, useBlocker, useLocation, useNavigate, useParams } from "react-router"
import { SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { DeleteDialog } from "@/components/delete-dialog"
import { NameEdit } from "@/components/name-edit"
import { Loaded, useRead, type Read } from "@/components/page"
import { complete, PipelineCard, type DraftRule, type Servers } from "@/components/pipeline-card"
import { anyLists, CompleteRule, LeaveDialog, MatchingHelp, MatchingToggle, useRulePipeline, WriteTrouble } from "@/components/rule-pipeline"
import { NotFound } from "@/components/slot-board"
import { DeleteButton } from "@/components/source-heading"
import { useSplitRouteWrite, type RenameFrom } from "@/components/split-route-write"
import { Quiet, SlotDot } from "@/components/status"
import { OpenMenus } from "@/components/switch-menu"
import { actions, newId, type ItemWay } from "@/lib/api"
import { counted } from "@/lib/format"
import { serversRead, stateRead, useServerIndex } from "@/lib/queries"
import type { Exit, LeafExit, RuleId, SlotRuleInput, SplitRouteInput, SplitRouteView, View } from "@/lib/schema"
import { exitWords, splitRouteAt, toRuleInput, type OwnerUsage } from "@/lib/slots"
import { useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"

/** A split route as one form. */
type SplitRouteDraft = { name: string; default: LeafExit; rules: readonly DraftRule[] }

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
  const edit = (patch: Partial<SplitRouteDraft>) => {
    if (!form.unheard && JSON.stringify({ ...form.shown, ...patch }) === JSON.stringify(draftOf(splitRoute))) form.discard()
    else form.edit(patch)
  }
  const { container, card, incompleteAt, toIncomplete, dialogs } = useRulePipeline({ rules, view, locked: out, onRules: (next) => { setDrafted(next); edit({ rules: next }) } })
  const [helpOpen, setHelpOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)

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
  const shownName = form.dirty ? form.shown.name : (renaming ? rename.shown.name : splitRoute.name)

  return (
    <div ref={container} className="flex max-w-3xl flex-col gap-3" data-control={actions.splitRoute(splitRoute.id).control}>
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
          <Button disabled={!canSave} aria-busy={saving || undefined} onClick={save}>{saving && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Save</Button>
        </div>
      )}

      <LeaveDialog open={asks} blocker={blocker} title="Discard changes?" keep="Keep editing" onDiscard={form.discard} />

      {dialogs}
      {deleting && <DeleteDialog doomed={{ kind: "splitRoute", splitRoute }} view={view} servers={servers} list={list} onClose={() => setDeleting(false)} />}
    </div>
  )
}

/** Create mode for a new split route at NEW_SPLIT_ROUTE. */
function NewSplitRoute({ view, servers, list }: { view: View; servers: Servers; list: Read<unknown> }) {
  const navigate = useNavigate()
  const location = useLocation()
  const [free] = useState(() => freeSplitName(view.splitRoutes))
  const [opening] = useState(() => newId())
  const [initialRule] = useState<readonly DraftRule[]>(() => (anyLists(view) ? [{ localKey: newId(), id: null, list: null, exit: null }] : []))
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
  const { container, card, incompleteAt, toIncomplete, dialogs } = useRulePipeline({ rules, view, locked: out, onRules: (next) => form.edit({ rules: next }) })
  const [helpOpen, setHelpOpen] = useState(false)

  const made = !out && form.made !== null && view.splitRoutes.some((s) => s.id === form.made) ? form.made : undefined
  useEffect(() => { if (made !== undefined) navigate(splitRouteAt(made), { replace: true }) }, [made, navigate])

  const typed = typing ?? name
  const edited = typed !== free || defaultExit.kind !== "direct" || rules.length !== initialRule.length || rules.some((r) => r.list !== null || r.exit !== null)
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    edited && !out && nextLocation.pathname !== currentLocation.pathname && nextLocation.pathname !== (form.made ? splitRouteAt(form.made) : ""))
  const cancel = () => {
    if (out) return
    if ((location.state as { inApp?: boolean } | null)?.inApp) void navigate(-1)
    else void navigate("/")
  }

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
    <div ref={container} className="flex max-w-3xl flex-col gap-3" data-control={actions.createSplitRoute(opening).control}>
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
          <MatchingToggle open={helpOpen} onToggle={() => setHelpOpen((o) => !o)} />
        </span>
      </div>

      {helpOpen && <MatchingHelp />}

      <OpenMenus>
        <PipelineCard {...card} defaultExit={defaultExit} activeSlot={null} splitRoute={null} view={view} servers={servers} list={list} dirty={false} flagIncomplete={edited}
          onChangeDefault={(to) => form.edit({ default: to })} menuKey={(k) => k} keyOf={({ slot, rule }) => (rule ? `${slot.id}:${rule.id}` : slot.id)} />
      </OpenMenus>

      <WriteTrouble refusal={form.refusal} unheard={form.unheard} onRetry={form.retry} />

      <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
        {!edited ? null : incompleteAt >= 0 ? <CompleteRule at={incompleteAt} verb="create" onPress={toIncomplete} />
          : rules.length === 0 ? <Quiet className="text-warning mr-auto text-xs">Add at least one rule to create</Quiet> : null}
        <Button variant="outline" disabled={out} onClick={cancel}>Cancel</Button>
        <Button disabled={!canCreate} aria-busy={out || undefined} onClick={create}>{out && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Create</Button>
      </div>

      <LeaveDialog open={blocker.state === "blocked"} blocker={blocker} title={`Discard ${name}?`} keep="Cancel" onDiscard={form.discard} />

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
