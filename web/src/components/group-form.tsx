import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useLocation, useNavigate } from "react-router"
import { DraftActions, DraftBar, NoAnswerRetry } from "@/components/commit"
import { LeaveDialog, useLeaveBlocker } from "@/components/discard-dialog"
import { DialogDrafts } from "@/components/form-dialog"
import { LineEnd, NOT_SET, type Among, type FieldValue, type Pattern, type RuleKey } from "@/components/filter-chips"
import { NAME_REFUSALS, NameEdit } from "@/components/name-edit"
import { Quiet, ToneNote } from "@/components/status"
import { actions, ApiError, errorWords, newId, type ItemWay } from "@/lib/api"
import { counted } from "@/lib/format"
import { t } from "@/lib/i18n"
import { useGroupPreview, useSettled } from "@/lib/queries"
import { bare, conditioned, isMember } from "@/lib/membership"
import { isPending, noAnswer, useControl, useControls, useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { REFUSAL_WORDS } from "@/lib/troubles"
import type { Box, GroupId, GroupInput, GroupView, LineageId, Members, ServerView, UsageRef, View } from "@/lib/schema"

export const NO_MEMBERS: Members = { sources: { not: false, values: [] }, countries: NOT_SET, protocols: { not: false, values: [] }, include: "", exclude: "", box: null }

/** A group as its tab edits it: its name and each filter of its rule, a field each, so a conflict names the filters that moved. A
 * set's values are kept sorted, since their order means nothing. */
type GroupDraft = { name: string; pattern: Pattern; country: Among; source: Among; protocol: Among; box: Box; ticked: LineageId[] }
const sorted = ({ not, values }: Among): Among => ({ not, values: values.toSorted() })
const draftOf = (g: Pick<GroupView, "name" | "members" | "ticked">): GroupDraft => ({
  name: g.name, pattern: { include: g.members.include, exclude: g.members.exclude }, country: sorted(g.members.countries), source: sorted(g.members.sources),
  protocol: sorted(g.members.protocols), box: g.members.box, ticked: g.ticked,
})
const membersOf = (d: GroupDraft): Members => ({
  sources: d.source as Members["sources"], countries: d.country as Members["countries"], protocols: d.protocol as Members["protocols"],
  include: d.pattern.include, exclude: d.pattern.exclude, box: d.box,
})
const groupInput = (draft: GroupDraft): GroupInput => ({ name: draft.name.trim(), members: membersOf(draft), ticked: draft.ticked })
const toggle = (selected: LineageId[], id: LineageId) => selected.includes(id) ? selected.filter((l) => l !== id) : [...selected, id].toSorted()
const BLANK: GroupDraft = draftOf({ name: "", members: NO_MEMBERS, ticked: [] })
/** A filter is named in a conflict by its column, never by its chips. */
const FILTER_WORDS: Record<Exclude<keyof GroupDraft, "name">, string> = {
  get pattern() { return t("group.filter.name") },
  get country() { return t("group.filter.country") },
  get source() { return t("group.filter.source") },
  get protocol() { return t("group.filter.protocol") },
  get box() { return t("group.filter.box") },
  get ticked() { return t("server.col.selection") },
}

/** A group's rule as one form of the write path, over what is stored. Its name is in the form's body as stored: a rename is a
 * single control of its own. */
const groupForm = (id: GroupId, what: string, revision: number): Form<GroupDraft, GroupInput, GroupView, ItemWay> => ({
  action: actions.group(id),
  // A server selection replaces the entire set. Reject concurrent edits before overwriting another tab's choices.
  pinRevision: revision,
  way: "save",
  what,
  blank: BLANK,
  stored: (data) => {
    const group = (data as View | undefined)?.groups.find((g) => g.id === id)
    return group ? { value: draftOf(group), revision: group.revision } : null
  },
  body: groupInput,
  print: (field, value) => (field === "name" ? t("source.printName", { value: value as string }) : FILTER_WORDS[field]),
  shows: () => false,
  ownsNoAnswer: true,
})

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const RULE: Exclude<keyof GroupDraft, "name">[] = ["pattern", "country", "source", "protocol", "box"]

/** A box whose tick is out: whether it has been out a second, when it stands at half strength. */
export type Busy = { readonly slow: boolean }

/** What the table under a group needs: its rule's filters, what ends their line, whether each server's row stands dimmed, whether
 * it is ticked, whether its box is busy, what a click on its box does, and where its rows stand. */
export type GroupShown = {
  fields: FieldValue<RuleKey>[]
  /** How many servers are in, at the chip line's end. */
  end: ReactNode
  /** Outside the group, once anything is chosen: a new group's draft with no condition and no tick dims none. */
  dimmed: (id: ServerView["id"]) => boolean
  isTicked: (id: ServerView["id"]) => boolean
  busy: (id: ServerView["id"]) => Busy | undefined
  tick: (server: ServerView) => void
  /** The control that saves this group. */
  control: (id: ServerView["id"]) => string
  placed: Placed
}

/** Where a group's rows stand: the rows `has` holds first, then the rest in feed order. `order` ranks those first rows: the daemon's
 * order for the rule as saved, or null for a draft's filters, ranked as the daemon would rank them, best score first. Selecting a server holds the rows in place until Save or the next filter edit. */
export type Placed = { has: (id: ServerView["id"]) => boolean; order: GroupView["order"] | null }

/** The rule as saved: its members in the daemon's order, as of its last revision. */
function useSavedPlaced(group: GroupView): Placed {
  const [placed, setPlaced] = useState(() => savedPlaced(group))
  if (placed.revision === group.revision) return placed
  const next = savedPlaced(group)
  setPlaced(next)
  return next
}
const savedPlaced = (group: GroupView) => {
  const members = new Set<string>(group.resolved)
  return { revision: group.revision, has: (id: ServerView["id"]) => members.has(id), order: group.order }
}

/** A draft's rule, what its conditions but the box match, and its ticks. */
type Filtering = { members: Members; matched: ReadonlySet<string>; ticked: ReadonlySet<string> }

/** A draft's filters, while they are edited: the servers they match first, by score, as of the last edit of the filters or the
 * last answer to what they match. A tick alone moves no row, so the ticks are those of that moment. Null while `filter` is. */
function useDraftPlaced(filter: Filtering | null): Placed | null {
  const key = filter && JSON.stringify([filter.members, [...filter.matched].toSorted()])
  const [placed, setPlaced] = useState(() => ({ key, placed: draftPlaced(filter) }))
  if (placed.key === key) return placed.placed
  const next = { key, placed: draftPlaced(filter) }
  setPlaced(next)
  return next.placed
}
const draftPlaced = (filter: Filtering | null): Placed | null => {
  if (filter === null) return null
  const { members, matched, ticked } = filter
  return { has: (id) => isMember(id, matched, members.box, ticked), order: null }
}

/** The gateway may use the group through a route, including one it is due to return to. */
function gatewayUses(group: GroupView, view: View) {
  const host = (use: UsageRef) => use.kind === "gateway" || use.kind === "gatewayRevert"
  return group.usedBy.some((use) => host(use) || (use.kind === "route" && view.routes.some((r) => r.id === use.route && r.usedBy.some(host))))
}

/** A stored group's settings, above its servers. A server is in when every set condition matches it, the box among them. */
export function GroupDetails({ group, view, servers, heading, naming, onNamed, below }: {
  group: GroupView
  view: View
  /** Null until the server list is read, when nothing counts them. */
  servers: ServerView[] | null
  /** `held`: a write of the group is out, so its Delete waits. */
  heading: (name: ReactNode, held: boolean) => ReactNode
  /** Just made, so its name opens ready to type over. */
  naming: boolean
  onNamed: () => void
  below: (shown: GroupShown) => ReactNode
}) {
  const now = view.groups.find((g) => g.id === group.id) ?? group
  const stored = draftOf(now)
  const form = useForm(groupForm(group.id, stored.name, now.revision))
  const out = form.phase === "out"
  const draft = form.shown
  const set = (patch: Partial<GroupDraft>) => form.edit(patch)
  const members = membersOf(draft)
  const filtersChanged = RULE.some((k) => form.changed.has(k))
  /* The rename is a single control, as a slot's is: the name over the group as stored, apart from the rule's draft. On a conflict
   * the name goes back to what is stored, and Keep mine renames over the group as it is then. */
  const rename = useControl(actions.group(group.id), "rename")
  const pressRename = (name: string, canDraw: () => boolean) => rename.press({ name, members: now.members, ticked: now.ticked }, {
    what: stored.name, precondition: { kind: "replace", revision: now.revision },
    /* A refused name is its field's to draw while the field can, and otherwise its toast's. */
    shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && canDraw(),
    conflict: (data) => {
      const then = (data as View).groups.find((g) => g.id === group.id)
      if (!then) return null
      return { kind: "control", theirs: then.name, mine: name, again: { pressed: { name, members: then.members, ticked: then.ticked }, precondition: { kind: "replace", revision: then.revision } } }
    },
  })
  const { refused, matched, current, failed } = useRuleRead(members, group.resolved)
  const forGateway = form.dirty && gatewayUses(now, view)
  const checking = forGateway && !current && !failed
  const canSave = form.dirty && !out && refused === null && !checking
  /* The rename, the rule's Save and the group's Delete are three ways into its one write: each spins only for its own press. */
  const save = () => { if (canSave) form.press() }
  // Work from the complete saved selection, including servers absent from the current page.
  const ticked = new Set(draft.ticked)
  const tick = (server: ServerView) => {
    if (isPending(form.phase)) return
    const next = toggle(draft.ticked, server.id)
    if (form.unheard || !sameJson(next, stored.ticked)) set({ ticked: next })
    else if (filtersChanged) form.edit({}, ["ticked"])
    else form.discard()
  }
  /* Filters edited and not yet saved place their own matches first; as saved, or once discarded, the saved rule's do. */
  const saved = useSavedPlaced(group)
  const placed = useDraftPlaced(filtersChanged ? { members, matched, ticked } : null) ?? saved
  const isIn = (id: ServerView["id"]) => isMember(id, matched, members.box, ticked)
  const emptyForGateway = forGateway && current && servers !== null
    && servers.some((s) => s.presence === "present" && s.supported && now.resolved.includes(s.id))
    && !servers.some((s) => s.presence === "present" && s.supported && isIn(s.id))
  /* Leaving asks about a draft of the selection or the filters. */
  const { blocker, asks, drafts } = useLeaveBlocker({ leaves: (current, next) => form.dirty && !out && next.pathname !== current.pathname })
  const box = useRef<HTMLDivElement>(null)
  const saveButton = () => box.current?.querySelector<HTMLElement>(`[role=group][aria-label="${t("group.unsavedChanges")}"] button:last-child`) ?? null
  /* A pasted server's Edit, from its details in the table, holds the leave as the rule's edits do. */
  return (
    <DialogDrafts.Provider value={drafts}>
      <div ref={box} className="flex flex-1 flex-col gap-4" data-control={actions.group(group.id).control}>
        {heading(
          /* A rename saves at once, like a slot's, and carries none of the rule's edits along. */
          <NameEdit lines={2} shown={rename.sent?.name || stored.name} start={stored.name} autoOpen={naming} pending={isPending(rename.phase) && rename.way === "rename"} waits={isPending(rename.phase)}
            refusal={rename.refusal} onOpenChange={(open) => { if (!open && naming) onNamed() }} onCommit={pressRename} />,
          out,
        )}
        {below({
          dimmed: (id) => !isIn(id), isTicked: (id) => ticked.has(id), busy: () => isPending(form.phase) ? { slow: form.slow || form.phase === "unanswered" } : undefined, tick, placed,
          control: () => actions.group(group.id).control,
          fields: ruleFields(draft, set, refused, out),
          end: <LineEnd count={refused === null && servers !== null ? counted(heldCount(servers, isIn), "server") : null} />,
        })}
        {/* The rule's Discard and Save stand in the page's draft bar, so the chip line above the rows never moves as they come; a
            Save with no answer says so there, with its Retry. */}
        {(form.dirty || out || form.unheard) && (
          <DraftBar status={form.unheard ? <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />
            : checking ? <Quiet>{t("group.gatewayPreview")}</Quiet>
            : forGateway && (failed || servers === null) ? <ToneNote tone="warn">{t("group.gatewayUnknown")}</ToneNote>
            : emptyForGateway ? <ToneNote tone="warn">{t("group.gatewayEmpty")}</ToneNote>
            : <Quiet>{t("group.unsavedChanges")}</Quiet>} actions={(
            <DraftActions label={t("group.unsavedChanges")} busy={out} spinning={form.way === "save"} slow={form.slow} canSave={canSave} onDiscard={form.discard} onSave={save}
              control={actions.group(group.id).control} />
          )} />
        )}
        <LeaveDialog open={asks} blocker={blocker} back={saveButton} onDiscard={form.discard} />
      </div>
    </DialogDrafts.Provider>
  )
}

/** Go alone runs the patterns, so the page asks it which servers the rule's conditions but the box match. A keystroke abandons
 * the read before it. Until Go first answers, `before` stands in for that answer. A pattern Go can't read is the one refusal a
 * rule's field takes: its chips ringed, their editor saying why. A rule with no condition holds no server, so it waits for no
 * answer: the last rule's never stands for it. */
function useRuleRead(members: Members, before: readonly string[]) {
  const asked = useSettled(members)
  const preview = useGroupPreview(asked)
  const none = !conditioned(members)
  const refused = !none && preview.state === "failed" && preview.error instanceof ApiError && preview.error.kind === "validation" ? errorWords(preview.error) : null
  const last = preview.state === "waiting" ? null : preview.matched
  const matched = useMemo(() => new Set<string>(none ? [] : last ?? before), [none, last, before])
  const current = none || (preview.state === "read" && preview.current && sameJson(members, asked))
  return { refused, matched, current, failed: !none && preview.state === "failed" && sameJson(members, asked) }
}

/** A rule's filters, one field each, in the columns' order; `held` while they take no edit. */
const ruleFields = (draft: GroupDraft, set: (patch: Partial<GroupDraft>) => void, refused: string | null, held = false): FieldValue<RuleKey>[] => [
  { kind: "pattern", key: "name", value: draft.pattern, refusal: refused, held, onChange: (pattern) => set({ pattern }) },
  { kind: "set", key: "country", value: draft.country, held, onChange: (value) => set({ country: sorted(value) }) },
  { kind: "set", key: "source", value: draft.source, held, onChange: (value) => set({ source: sorted(value) }) },
  { kind: "set", key: "protocol", value: draft.protocol, held, onChange: (value) => set({ protocol: sorted(value) }) },
  { kind: "one", key: "box", value: draft.box, held, onChange: (box) => set({ box: box as Box }) },
]

/** How many servers the rule holds now, none gone. */
const heldCount = (servers: ServerView[], isIn: (id: ServerView["id"]) => boolean) => servers.filter((s) => s.presence !== "tombstone" && isIn(s.id)).length

/** The address of a new group before its Save. */
export const NEW_GROUP = "/groups/new"

/** A new group's draft: its name, its rule's filters and the servers ticked in it. It lives on the page alone until Save.
 * `byTick`: Box is ticked was set by the first tick, so the last box unticked takes it away while it is the only condition. */
type NewDraft = GroupDraft & { byTick: boolean }

/** A new group as one form of the write path, on the draft's own control. Nothing is stored until Save, which sends the name, the
 * rule and the ticks in one create at an id the store picks; once the view has the group its last Save made, the form reads it as
 * stored. */
const newGroupForm = (opening: string, blank: NewDraft, what: string): Form<NewDraft, GroupInput, GroupView> => ({
  action: actions.createGroup(opening),
  what,
  blank,
  stored: (data, made) => {
    const group = (data as View | undefined)?.groups.find((g) => g.id === made)
    return group ? { value: { ...draftOf(group), byTick: false }, revision: group.revision } : null
  },
  body: groupInput,
  /* A create meets no conflict: a 412 there is the create, landed earlier. */
  print: () => null,
  shows: () => false,
  ownsNoAnswer: true,
})

/** The first "New group" name no group has, nor any of `kept`. */
function freeName(groups: readonly GroupView[], kept: readonly string[] = []) {
  const taken = new Set([...groups.map((g) => g.name), ...kept].map((name) => name.toLowerCase()))
  let name = t("group.newGroup")
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = t("group.newGroupN", { n })
  return name
}

/** A group before its Save: the group's own heading and table, holding nothing stored, so the list and the Exit menu don't have it.
 * Its name opens ready to type over. Its ticks are the draft's, a field of their own as a stored group's are: the first, on a draft
 * with no condition set, sets Box is ticked, since a hand-picked group is that condition alone, and no filter's edit moves a tick.
 * Save, once the draft could hold a server, makes the group in one write and opens its page. After no answer its bar says so with
 * its Retry, and Create sends the same create while the draft holds what it sent; a draft that holds something else makes a new group at an id of its own, as an edited
 * Add source is a new add, and the last Save's group opens. Its buttons are Create and Cancel, as a new route's: Cancel
 * leaves, back where the reader came from in the app or else to All servers. Leaving drops the draft, and asks first once anything
 * was typed or ticked. */
export function NewGroupDetails({ view, servers, heading, below }: {
  view: View
  servers: ServerView[]
  heading: (name: ReactNode) => ReactNode
  below: (shown: GroupShown) => ReactNode
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const [free] = useState(() => freeName(view.groups))
  const [opening] = useState(newId)
  const blank: NewDraft = { ...BLANK, name: free, byTick: false }
  /* Its toasts name the group as typed. */
  const [what, setWhat] = useState(free)
  /* The name as typed in its field before Enter or leaving it, null while the field is closed: what Create and leaving go by. */
  const [typing, setTyping] = useState<string | null>(null)
  const form = useForm(newGroupForm(opening, blank, what))
  const out = form.phase === "out"
  const draft = form.shown
  const typedName = typing ?? draft.name
  const members = membersOf(draft)
  const ticked = new Set<string>(draft.ticked)
  const { refused, matched } = useRuleRead(members, NOTHING_MATCHED)
  const canSave = !out && refused === null && !bare(members, ticked.size) && typedName.trim() !== ""
  const isIn = (id: ServerView["id"]) => isMember(id, matched, members.box, ticked)
  const chosen = conditioned(members) || ticked.size > 0
  /* Once a filter is set, its matches go first, as on a stored group's tab while its filters are edited. Ticks alone, Box is
   * ticked among them when the first tick set it, keep feed order, so no box moves its row. */
  const filtering = conditioned({ ...members, box: draft.byTick ? null : members.box })
  const placed = useDraftPlaced(filtering ? { members, matched, ticked } : null) ?? NOTHING_PLACED
  /* Box is ticked set by a tick goes with the last box unticked while it is the only condition, so the draft is fresh again. One
   * the owner set or changed in Filter stays as set. */
  const tickedAlone = draft.byTick && members.box === "ticked" && !conditioned({ ...members, box: null })
  /* The name, the rule and the ticks go in the create, so the draft takes no edit while it is out: the group it opens holds all
   * the draft showed. */
  const change = (patch: Partial<NewDraft>) => {
    if (!out) form.edit(patch)
  }
  const tick = (server: ServerView) => {
    const on = !ticked.has(server.id)
    const next = toggle(draft.ticked, server.id)
    if (on && ticked.size === 0 && !conditioned(members)) change({ ticked: next, box: "ticked", byTick: true })
    else change(next.length === 0 && tickedAlone ? { ticked: next, box: null, byTick: false } : { ticked: next })
  }
  const edit = (patch: Partial<NewDraft>) => change("box" in patch ? { ...patch, byTick: false } : patch)
  const made = !isPending(form.phase) && form.made !== null && view.groups.some((g) => g.id === form.made) ? form.made : undefined
  useEffect(() => { if (made !== undefined) navigate(`/groups/${made}`, { replace: true }) }, [made, navigate])
  const edited = RULE.some((k) => !sameJson(draft[k], blank[k])) || draft.ticked.length > 0
  /* Leaving asks while the name differs from the one the page opened with, or a filter or a tick is set. */
  const typed = edited || typedName !== free
  /* A landed Save leaves without asking. */
  const { blocker, asks, drafts } = useLeaveBlocker({
    leaves: (current, next) => typed && !out && next.pathname !== current.pathname,
    exempt: (next) => next.pathname === `/groups/${form.made}`,
  })
  /* Cancel leaves as Back would. A leave of an edited draft asks first; one that asks nothing still takes a Retry with it. */
  const cancel = () => {
    if (out) return
    if (!typed) form.discard()
    if ((location.state as { inApp?: boolean } | null)?.inApp) void navigate(-1)
    else void navigate("/servers")
  }
  /* Create takes the name as typed in its open field, as Enter would. */
  const create = () => {
    if (!canSave) return
    const name = typedName.trim()
    if (name !== draft.name) {
      form.edit({ name })
      setWhat(name)
    }
    form.press()
  }
  return (
    <DialogDrafts.Provider value={drafts}>
      <div className="flex flex-1 flex-col gap-4" data-control={actions.createGroup(opening).control}>
        {heading(
          <NameEdit lines={2} shown={draft.name} autoOpen commit="form" waits={out} onDraft={setTyping} onCommit={(name) => { change({ name }); setWhat(name) }} />,
        )}
        {below({
          dimmed: (id) => chosen && !isIn(id), isTicked: (id) => ticked.has(id), busy: () => (out ? CREATING : undefined), tick, placed,
          control: () => actions.createGroup(opening).control,
          fields: ruleFields(draft, edit, refused, out),
          end: <LineEnd count={refused === null ? counted(heldCount(servers, isIn), "server") : null} />,
        })}
        <DraftBar status={form.unheard ? <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />
          : !out && bare(members, ticked.size) ? <ToneNote tone="warn">{REFUSAL_WORDS.ruleMissing}</ToneNote> : null} actions={(
          <DraftActions label={t("group.unsavedChanges")} busy={out} slow={form.slow} canSave={canSave} discardLabel={t("commit.cancel")} saveLabel={t("commit.create")} onDiscard={cancel} onSave={create}
            control={actions.createGroup(opening).control} />
        )} />
        <LeaveDialog open={asks} blocker={blocker} back={() => null} onDiscard={form.discard} />
      </div>
    </DialogDrafts.Provider>
  )
}

const NOTHING_MATCHED: readonly string[] = []
/** A draft's box while its create is out: it takes no tick. */
const CREATING: Busy = { slow: false }
/** A new group's rows before a filter is set: feed order. */
const NOTHING_PLACED: Placed = { has: () => false, order: [] }

/** Save as group: a group of All servers' filters, made at once and named for what's free. One control of the write path, so a
 * second make waits for the first, and the store picks its id. A make pressed again over the filters of the one whose fate is
 * unknown is that make, sent again with the name it was sent with under its key, though another writer has taken the name since.
 * The group of the last make opens once the view has it, unless the user has gone elsewhere since the click: they stay there, and
 * the toast's Open goes to it. The shell owns the one instance, so where the user is when the answer lands is never read by a page
 * that has gone. */
export function useGroupAdding() {
  const { key } = useLocation()
  const here = useRef(key)
  useEffect(() => { here.current = key }, [key])
  /* The names of the makes whose fate was unknown when the next was pressed, which the next default name passes, so two groups
   * made on purpose have two names. */
  const [unsure, setUnsure] = useState<readonly string[]>([])
  const controls = useControls()
  const make = controls.shown(actions.newGroup)
  const create = (groups: readonly GroupView[], members: Members) => {
    const kept = make.kept
    const again = kept !== null && sameJson(kept.members, members)
    const names = kept !== null && !again && noAnswer(make.phase) ? [...unsure, kept.name] : unsure
    const name = again ? kept.name : freeName(groups, names)
    const clicked = here.current
    setUnsure(names)
    controls.press(actions.newGroup, { name, members, ticked: [] }, {
      what: name, precondition: { kind: "create" },
      opens: (made) => ({ route: `/groups/${made}`, here: here.current === clicked, state: { naming: true } }),
    })
  }
  return { create, creating: make.phase === "out" }
}
