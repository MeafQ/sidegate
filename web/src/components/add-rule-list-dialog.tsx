/* Add rule list: one dialog for every way a list comes, opened from Rule lists, a bundle's Add list, a rule's New rule list… and a
 * split route's empty inspector. One box takes a URL or pasted entries, read as it is typed, and the dialog's ending fits what it
 * is: pasted entries and a single URL take a name; a bundle its tags and a list name; a routing profile its one mapping, the proxy
 * for its proxied rules and whether Everything else follows it. `into` adds a list to a stored bundle. Its add commits at once, as
 * a list of Rule lists, whatever becomes of the split route it was opened over.
 *
 * Slots: the box and its status line; a URL added already's Open, Use or Add a list to; the name, tags, list name and refresh as
 * the plan needs; a profile's rules and its proxy; the no answer and its Retry; the foot: Formats & limits, the gateway's entries
 * against its cap, then Cancel and the plan's Add.
 * Variant predicate: the plan, of what is typed and read (`Plan`); a profile's foot has its two endings for Cancel's Add.
 * Worst-case fit: 2xl wide at most and the screen less 2rem tall, scrolling inside itself; a status line's failure or missing tags
 * wrap; on a phone the foot's buttons go under its facts. */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { ChevronRightIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { BusyButton, DraftActions, NoAnswer, NoAnswerRetry, RetryButton, StillSaving } from "@/components/commit"
import { ExitMenu } from "@/components/exit-menu"
import { FormDialog } from "@/components/form-dialog"
import type { RouteContext } from "@/components/inspector"
import { useRead } from "@/components/page"
import { everyOf, Limits, NameField, nameInUse } from "@/components/rule-list-form"
import { fromProfileRoute } from "@/components/rule-pipeline"
import { RefreshField, TextMark, type Refresh } from "@/components/source-details"
import { Quiet, Toned } from "@/components/status"
import { bundleOf, existingOf, Inspecting, inspectFailure, InspectStatus, profileOf, readOf, TagPicker, useInspection, type InspectTarget, type Inspection } from "@/components/tag-picker"
import { actions, newId } from "@/lib/api"
import { compact, counted, DEFAULT_REFRESH } from "@/lib/format"
import { focusLost } from "@/lib/focus"
import type { Inspect } from "@/lib/inspect"
import { serversRead } from "@/lib/queries"
import { ACTION_WORDS, bucketCount, bucketLabel, insertedRules, profilePrefix, ruleExit } from "@/lib/rule-profile"
import { bucketOf, bucketOrder, subscriptionHosts, urlName } from "@/lib/rule-sources"
import { pastedName, readRuleText } from "@/lib/rule-text"
import { keptTags, suggestedName, tagKeys } from "@/lib/rule-tags"
import { MAX_SELECTED_TAGS, MAX_TOTAL_ENTRIES, type RuleListInput, type RuleListView, type RuleSourceId, type RuleSourceInput, type RuleSourceView, type ServerExit, type ServerView, type View } from "@/lib/schema"
import { exitWords } from "@/lib/slots"
import { NAME_IN_USE, REQUIRED, refusalWords, type REFUSAL_WORDS } from "@/lib/troubles"
import { noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Action } from "@/lib/write"
import { cn } from "@/lib/utils"

const IN_USE = "Already in this split route"
const PLACEHOLDER = "https://…\nexample.com\n1.1.1.1/32"
const HINT = "Paste an HTTPS URL, or one domain or IPv4 CIDR per line"
/** Words in the status line: cut to one line in a wide dialog, to two in a narrow one. */
const CUT = "min-w-0 @row/add:truncate @max-row/add:line-clamp-2 @max-row/add:whitespace-normal"

/** A new list's draft. A name that is null follows what the page suggests of the text, and a bundle list's name what its tags do. */
type AddDraft = { name: string | null; text: string; refresh: Refresh; listName: string | null; tags: readonly string[] }
const BLANK_ADD: AddDraft = { name: null, text: "", refresh: { seconds: DEFAULT_REFRESH, paused: false }, listName: null, tags: [] }

/** The field each of the daemon's refusals of an add is about. A refused name is the list name's where the list is a bundle's. */
const ADD_FIELDS: Partial<Record<keyof typeof REFUSAL_WORDS, keyof AddDraft>> = {
  nameMissing: "name", nameTaken: "name", badRefresh: "refresh",
  textMissing: "text", urlMissing: "text", notHttps: "text", badRuleEntry: "text", noUsableEntries: "text", tooManyEntries: "text", tooLarge: "text", unsupportedFormat: "text", fetchFailed: "text",
  budgetExceeded: "text", deeplinkNotSupported: "text", duplicateUrl: "text", formatChanged: "text", missingTag: "tags", badSelection: "tags", notBundle: "tags",
}

/** What Add does with what is typed and read: the write it sends, what it opens, or why it can't yet. */
type Plan =
  | { readonly kind: "manual" }
  | { readonly kind: "single" }
  | { readonly kind: "bundle" }
  | { readonly kind: "profile"; readonly lists: number; readonly missing: readonly string[] }
  | { readonly kind: "into"; readonly sourceId: RuleSourceId }
  | { readonly kind: "another"; readonly sourceId: RuleSourceId; readonly name: string }
  | { readonly kind: "use"; readonly list: RuleListView }
  | { readonly kind: "taken"; readonly existing: Inspect | null }
  | { readonly kind: "inUse"; readonly list: RuleListView }
  | { readonly kind: "waiting" }

/** What the dialog does once its add lands: what was pressed decides it, so the profile's ending is the reader's choice. */
type Then = "insert" | "lists" | "route"

/** The line under the text that says what it is, as tall whatever it says, so the dialog never jumps; what is wrong wraps rather
 * than being cut, as it is the reader's to fix. */
function StatusLine({ id, inspection, error, unanswered, failedWith, typed, inUse, onRetry }: {
  id: string; inspection: Inspection; error: string | null; unanswered: boolean; failedWith: number | null; typed: ReturnType<typeof readRuleText>; inUse: boolean
  onRetry: () => void
}) {
  const line = "flex h-5 min-w-0 items-center gap-2 text-xs @max-row/add:h-8 @max-row/add:leading-4"
  const wraps = "h-auto min-h-5 @max-row/add:h-auto @max-row/add:min-h-8"
  if (error !== null) return <FieldError id={`${id}-error`} className={cn(line, wraps)}><span className="min-w-0 [overflow-wrap:anywhere]">{error}</span></FieldError>
  if (unanswered) return <div className={line}><NoAnswer id={`${id}-no-answer`} status={failedWith} /></div>
  /* A failure's line stays while its Retry is out, its Retry spinning, so the keys stay on it. */
  const failed = typed.kind === "url" ? inspectFailure(inspection) : null
  if (failed !== null) {
    const words = `Couldn't read the URL: ${failed}`
    return (
      <span role="alert" className={cn(line, wraps)}>
        {/* Why a URL couldn't be read is the reader's to fix, so it wraps to a second line rather than being cut. */}
        <Toned tone="bad" className="min-w-0 whitespace-normal"><span title={words} className="line-clamp-2 [overflow-wrap:anywhere]">{words}</span></Toned>
        <RetryButton size="xs" busy={inspection.kind === "running"} onClick={onRetry} />
      </span>
    )
  }
  if (typed.kind === "url" && inspection.kind === "running") {
    return <Inspecting className={cn(line, "gap-1.5")} />
  }
  const existing = existingOf(inspection)
  if (typed.kind === "url" && existing) return <Toned tone="warn" className={line}><span className={CUT}>{inUse ? IN_USE : `Already added as ${existing.name}`}</span></Toned>
  const read = typed.kind === "url" ? readOf(inspection) : null
  const words = read === null ? (typed.kind === "pasted" ? `Pasted · ${counted(typed.entries, "entry", "entries")}` : HINT)
    : read.format === "single" ? `Single list · ${counted(read.entries.domains + read.entries.ips, "entry", "entries")}`
    : read.format === "profile" ? `Profile · ${read.profile.name.trim() || "Unnamed"} · ${counted(read.profile.buckets.length, "list")}`
    : `Bundle · ${counted(read.tags.length, "tag")}`
  return <span role="status" className={cn(line, "text-muted-foreground")}><span className={CUT}>{words}</span></span>
}

/** Where Add rule list was opened: into a stored bundle, or for a new list, with what a rule's search started it with. */
type Opening = { readonly key: string; readonly into: RuleSourceId | null; readonly seed: string }

/** Add rule list and what opens it. `onLanded` hears what an add made, or a URL added already's list, for the inspector to show; a
 * close drops what was typed. `onClosed` hears every close. */
export function useAddRuleList({ view, route, servers, onLanded, onClosed }: {
  view: View; route: RouteContext | null; servers: Map<ServerView["id"], ServerView>; onLanded: (next: Inspect) => void; onClosed?: () => void
}) {
  const [opening, setOpening] = useState<Opening | null>(null)
  const open = (into: RuleSourceId | null = null, seed = "") => setOpening({ key: newId(), into, seed })
  const close = () => { setOpening(null); onClosed?.() }
  const into = opening?.into != null ? view.ruleSources.find((s) => s.id === opening.into) ?? null : null
  const dialog = opening !== null && (opening.into === null || into !== null) && (
    <AddRuleListDialog key={opening.key} opening={opening.key} into={into} seed={opening.seed} view={view} route={route} servers={servers}
      onLanded={(next) => { close(); onLanded(next) }} onInto={(id) => open(id)} onClose={close} />
  )
  return { open, close, dialog, opened: opening !== null }
}

function AddRuleListDialog({ opening, into, seed, view, route, servers, onLanded, onInto, onClose }: {
  opening: string; into: RuleSourceView | null; seed: string; view: View; route: RouteContext | null; servers: Map<ServerView["id"], ServerView>
  onLanded: (next: Inspect) => void; onInto: (bundle: RuleSourceId) => void; onClose: () => void
}) {
  const navigate = useNavigate()
  const serverList = useRead(serversRead)
  const lists = view.ruleLists
  const adding = useControl(actions.addRuleList(opening))
  const [blank] = useState<AddDraft>({ ...BLANK_ADD, text: seed })
  const said: { what: string; listNamed: boolean } = { what: "Rule list", listNamed: false }
  const form = useForm<AddDraft, RuleListInput | RuleSourceInput, unknown>({
    action: actions.addRuleList(opening) as Action<RuleListInput | RuleSourceInput, unknown>,
    get what() { return said.what }, blank,
    stored: () => null, body: (d) => body(d), print: () => null, shows: () => true,
    fieldOf: (reason) => ((reason === "nameTaken" || reason === "nameMissing") && said.listNamed ? "listName" : ADD_FIELDS[reason as keyof typeof REFUSAL_WORDS]),
    ownsNoAnswer: true,
  })
  const draft = form.shown
  const edit = form.edit
  const typed = readRuleText(draft.text)
  const url = typed.kind === "url" ? typed.url : null
  const target: InspectTarget | null = into !== null ? { sourceId: into.id } : url !== null ? { url } : null
  const { inspection, retry } = useInspection(target, (found) => {
    if (found.kind !== "inspection") return
    const kept = keptTags(form.shown.tags, found)
    if (kept !== form.shown.tags) form.edit({ tags: kept })
  })
  /* A Retry of a failed read keeps its line up while it runs (`useInspection`); read at last, the keys go back to the field. */
  const recovering = useRef(false)
  const retryRead = () => {
    recovering.current = true
    retry()
  }
  const field = useRef<HTMLTextAreaElement>(null)
  const line = useRef<HTMLDivElement>(null)
  /* As the Retry's read lands, before anything else hears its line go, so the keys land on the field. */
  useLayoutEffect(() => {
    if (!recovering.current || inspection.kind === "running") return
    recovering.current = false
    if (inspection.kind !== "failed" && (focusLost() || line.current?.contains(document.activeElement))) field.current?.focus({ preventScroll: true })
  }, [inspection.kind])
  const read = readOf(inspection)
  const existing = existingOf(inspection)
  const bundle = bundleOf(inspection)
  const profile = profileOf(inspection)
  const used = new Set(route?.rules.flatMap((r) => r.list ?? []) ?? [])

  const plan: Plan = into !== null ? { kind: "into", sourceId: into.id }
    : typed.kind === "pasted" ? { kind: "manual" }
    : typed.kind !== "url" || inspection.kind !== "read" ? { kind: "waiting" }
    : existing !== null ? (existing.holds.kind === "bundle" ? { kind: "another", sourceId: existing.existingSourceId, name: existing.name }
      : (() => {
        const list = existing.holds.kind === "single" ? lists.find((l) => l.origin.kind === "from" && l.origin.sourceId === existing.existingSourceId) : undefined
        if (list && route !== null) return list.id !== route.asking && used.has(list.id) ? { kind: "inUse", list } : { kind: "use", list }
        return { kind: "taken", existing: list ? { kind: "list", id: list.id } : { kind: "source", id: existing.existingSourceId } }
      })())
    : read?.format === "single" ? { kind: "single" }
    : read?.format === "profile" ? { kind: "profile", lists: read.profile.buckets.length, missing: read.profile.buckets.flatMap((b) => b.missing) }
    : { kind: "bundle" }

  const hosts = subscriptionHosts(view.sources)
  const suggested = url === null ? pastedName(draft.text) : profile !== null ? profilePrefix(profile, url, hosts) : urlName(url, hosts)
  const name = draft.name ?? suggested
  const listName = draft.listName ?? suggestedName(draft.tags)
  const tagsOnly = plan.kind === "into" || plan.kind === "bundle"
  said.what = (plan.kind === "into" ? listName : name).trim() || "Rule list"
  said.listNamed = tagsOnly
  function body(d: AddDraft): RuleListInput | RuleSourceInput {
    const sourceName = (d.name ?? suggested).trim()
    const tags = tagKeys(d.tags)
    if (plan.kind === "manual") return { name: sourceName, origin: { kind: "manual", text: d.text } }
    if (plan.kind === "into") return { name: (d.listName ?? suggestedName(d.tags)).trim(), origin: { kind: "from", sourceId: plan.sourceId, pick: { kind: "tags", tags } } }
    const every = { name: sourceName, url: url ?? "", refreshEverySeconds: d.refresh.seconds, paused: d.refresh.paused }
    if (plan.kind === "bundle") return { ...every, initial: { kind: "bundle", listName: (d.listName ?? suggestedName(d.tags)).trim(), tags } }
    return { ...every, initial: { kind: plan.kind === "profile" ? "profile" : "single" } }
  }
  const out = form.phase === "out"

  /* The profile's one mapping: the proxy for its proxied rules, and whether Everything else follows the profile. */
  const [proxy, setProxy] = useState<ServerExit | null>(null)
  const [everythingElse, setEverythingElse] = useState(() => route === null || !route.populated)
  const then = useRef<Then>("lists")
  const [pressed, setPressed] = useState<Then>("lists")

  /* Once the view holds what this opening's Add made, the dialog closes onto it: the list made, a bundle's first list, or a profile
   * as its ending says, its rules inserted into the route, or a new split route of it. */
  const [landedBefore] = useState(adding.landings)
  const finished = useRef(false)
  useEffect(() => {
    if (finished.current || adding.landings === landedBefore) return
    finished.current = true
    const made = adding.answer
    if (made === null) return
    form.discard()
    if (!("source" in made)) {
      route?.added(made.id)
      return onLanded({ kind: "list", id: made.id })
    }
    if (made.source.holds.kind !== "profile") {
      const first = made.lists[0]
      if (!first) return onLanded({ kind: "source", id: made.source.id })
      route?.added(first.id)
      return onLanded({ kind: "list", id: first.id })
    }
    const order = bucketOrder(made.source.holds.order)
    const ordered = made.lists.filter((l) => l.domainCount + l.ipCount > 0).toSorted((a, b) => order.indexOf(bucketOf(a) ?? "BlockSites") - order.indexOf(bucketOf(b) ?? "BlockSites"))
    if (then.current === "route") {
      onClose()
      return void navigate(fromProfileRoute(made.source.id), { state: { inApp: true, proxy, everythingElse } })
    }
    const fallback = ruleExit(made.source.holds.defaultExit) ?? proxy
    if (then.current === "insert" && route !== null) route.insert(insertedRules(ordered), proxy, everythingElse ? fallback : null)
    onLanded({ kind: "source", id: made.source.id })
  })

  const refusedAt = (...fields: (string | null)[]) => (form.refusal && fields.includes(form.refusal.field) ? refusalWords(form.refusal) : null)
  const named = plan.kind === "manual" || plan.kind === "single" || plan.kind === "profile" || plan.kind === "bundle"
  const nameError = !named ? refusedAt("name") : draft.name !== null && name.trim() === "" ? REQUIRED
    : (plan.kind === "manual" || plan.kind === "single") && nameInUse(lists, name, null) ? NAME_IN_USE : refusedAt("name")
  const listNameError = draft.listName !== null && listName.trim() === "" ? REQUIRED : nameInUse(lists, listName, null) ? NAME_IN_USE : refusedAt("listName")
  const missingWords = plan.kind === "profile" && plan.missing.length > 0 ? `Missing from profile bundles: ${plan.missing.join(", ")}` : null
  const textError = typed.kind === "refused" ? typed.reason : missingWords ?? refusedAt("text", null)
  const tagsReady = draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS && inspection.kind === "read" && bundle !== null
  /* What the press would send is ready, apart from whether a write of it is out. */
  const ready = form.refusal === null && (() => {
    switch (plan.kind) {
      case "manual": case "single": return name.trim() !== "" && nameError === null
      case "profile": return name.trim() !== "" && missingWords === null
      case "bundle": return name.trim() !== "" && tagsReady && listName.trim() !== "" && listNameError === null
      case "into": return tagsReady && listName.trim() !== "" && listNameError === null
      case "another": case "use": return true
      case "taken": case "inUse": case "waiting": return false
    }
  })()
  const can = !out && ready
  const unanswered = noAnswer(form.phase)
  useEffect(() => { if (unanswered) field.current?.focus() }, [unanswered])
  /* A URL added already moves on of its own: what was typed was read already, and what it opens says what came of it. */
  const moveOn = (next: Inspect) => {
    form.discard()
    onLanded(next)
  }
  const f = `add-rule-list-${opening}`
  const press = (next: Then = "lists") => {
    if (!can) return
    if (plan.kind === "another") { form.discard(); return onInto(plan.sourceId) }
    if (plan.kind === "use") { route?.added(plan.list.id); return moveOn({ kind: "list", id: plan.list.id }) }
    then.current = next
    setPressed(next)
    if (form.retries) form.retry()
    else form.press()
  }

  const total = view.ruleLists.reduce((n, l) => n + l.domainCount + l.ipCount, 0)
  const foot = (
    <span className="mr-auto flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <Limits />
      <span data-slot="entry-budget" title="Entries every rule list on the gateway holds together, against its cap"
        className={cn("text-xs tabular-nums", total >= MAX_TOTAL_ENTRIES * 0.9 ? "text-warning" : "text-muted-foreground")}>
        {compact(total)} of {compact(MAX_TOTAL_ENTRIES)} entries
      </span>
    </span>
  )

  return (
    <FormDialog title={into ? `Add list to ${into.name}` : "Add rule list"} description={into ? "Pick its tags" : "A URL, or entries pasted one a line"} described={into !== null}
      held={out} dirty={form.dirty} onClose={() => { form.discard(); onClose() }}>
      <div data-slot="add-rule-list" className="@container/add flex min-w-0 flex-col gap-4" data-control={actions.addRuleList(opening).control}>
        <FieldGroup className="gap-4">
          {into === null && (
            <Field className="gap-1.5">
              <FieldLabel htmlFor={`${f}-text`}>URL or entries</FieldLabel>
              <InputGroup className="relative">
                <InputGroupTextarea ref={field} id={`${f}-text`} className="read-only:text-muted-foreground field-sizing-fixed h-28 min-h-0 overflow-y-auto pr-10 font-mono" value={draft.text} placeholder={PLACEHOLDER} spellCheck={false} readOnly={out}
                  aria-invalid={textError !== null || undefined} aria-describedby={textError !== null ? `${f}-text-error` : unanswered ? `${f}-text-no-answer` : undefined}
                  onChange={(e) => edit({ text: e.target.value, ...(readRuleText(e.target.value).kind === "url" && e.target.value.trim() === url ? {} : { tags: [] }) })} />
                {typed.kind === "url" ? <TextMark kind="url" label="URL" /> : typed.kind === "pasted" ? <TextMark kind="pasted" label={counted(typed.entries, "entry", "entries")} count={typed.entries} /> : null}
              </InputGroup>
              <div ref={line} className="contents">
                <StatusLine id={`${f}-text`} inspection={inspection} error={textError} unanswered={unanswered} failedWith={form.failedWith} typed={typed} inUse={plan.kind === "inUse"} onRetry={retryRead} />
              </div>
            </Field>
          )}
          {(plan.kind === "taken" || plan.kind === "inUse") && (
            <Button size="sm" variant="outline" className="w-fit" onClick={() => moveOn(plan.kind === "taken" ? plan.existing! : { kind: "list", id: plan.list.id })}>Open {existing?.name}<ChevronRightIcon /></Button>
          )}
          {(plan.kind === "manual" || plan.kind === "single" || plan.kind === "waiting") && (
            <NameField id={`${f}-name`} value={name} disabled={out} error={nameError} onChange={(next) => edit({ name: next })} />
          )}
          {tagsOnly && (
            <Field>
              {bundle !== null ? <TagPicker id={`${f}-tags`} bundle={bundle} picked={draft.tags} disabled={out} onChange={(tags) => edit({ tags })} />
                : <InspectStatus inspection={inspection} onRetry={retry} />}
              {refusedAt("tags") !== null && <FieldError>{refusedAt("tags")}</FieldError>}
              {plan.kind === "into" && refusedAt("text") !== null && <FieldError>{refusedAt("text")}</FieldError>}
            </Field>
          )}
          {tagsOnly && <NameField id={`${f}-list-name`} label="List name" value={listName} disabled={out} error={listNameError} onChange={(next) => edit({ listName: next })} />}
          {plan.kind === "bundle" && <NameField id={`${f}-name`} label="Bundle name" value={name} disabled={out} error={nameError} onChange={(next) => edit({ name: next })} />}
          {plan.kind === "profile" && <NameField id={`${f}-name`} label="Profile name" value={name} disabled={out} error={nameError} onChange={(next) => edit({ name: next })} />}
          {(plan.kind === "single" || plan.kind === "bundle" || plan.kind === "profile" || (typed.kind === "url" && plan.kind === "waiting")) && (
            <RefreshField id={`${f}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => edit({ refresh: everyOf(refresh) })} />
          )}
        </FieldGroup>
        {plan.kind === "profile" && profile !== null && (
          <ProfileMapping profile={profile} route={route} view={view} servers={servers} serverList={serverList} busy={out} ready={ready} proxy={proxy} everythingElse={everythingElse}
            then={pressed} slow={form.slow} foot={foot} onProxy={setProxy} onEverythingElse={setEverythingElse} onPress={press} />
        )}
        {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
        {plan.kind !== "profile" && (
          <div data-slot="add-foot" className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
            {foot}
            <DraftActions closes busy={out} slow={form.slow} canSave={can} discardLabel="Cancel" onSave={() => press()}
              saveLabel={plan.kind === "another" ? `Add a list to ${plan.name}` : plan.kind === "use" ? `Use ${plan.list.name}` : tagsOnly ? "Add list" : "Add"} />
          </div>
        )}
      </div>
    </FormDialog>
  )
}

/** A block of the dialog under its title. */
const Block = ({ title, children }: { title: string; children: ReactNode }) => (
  <section aria-label={title} className="flex min-w-0 flex-col gap-2">
    <h3 className="text-muted-foreground text-xs font-medium">{title}</h3>
    {children}
  </section>
)

/** A routing profile's one import ending: its rules in the order they match, the one proxy its proxied rules and Everything else
 * take, whether Everything else follows the profile, and what the import does: rules inserted into the route beside it, or its
 * lists alone; on Rule lists, a split route made of it, or its lists alone. A route's room is checked before the press. */
function ProfileMapping({ profile, route, view, servers, serverList, busy, ready, proxy, everythingElse, then, slow, foot, onProxy, onEverythingElse, onPress }: {
  profile: NonNullable<ReturnType<typeof profileOf>>; route: RouteContext | null; view: View; servers: Map<ServerView["id"], ServerView>; serverList: ReturnType<typeof useRead>
  busy: boolean; ready: boolean; proxy: ServerExit | null; everythingElse: boolean; then: Then; slow: boolean; foot: ReactNode
  onProxy: (exit: ServerExit) => void; onEverythingElse: (on: boolean) => void; onPress: (then: Then) => void
}) {
  const id = useId()
  const buckets = profile.buckets.filter((b) => b.domains + b.ips > 0)
  const proxied = buckets.some((b) => b.action === "proxy") || (everythingElse && profile.defaultExit === "proxy")
  const proxyName = proxy === null ? "the proxy" : exitWords(proxy, view.groups, view.sources, servers)
  const fallback = ruleExit(profile.defaultExit)
  const elseWords = fallback === null ? proxyName : ACTION_WORDS[profile.defaultExit]
  const adds = buckets.length
  const fits = route === null || adds <= route.room
  const proxyReady = ready && (!proxied || proxy !== null)
  /* Each ending's button is busy while either is out; only the pressed one spins. */
  const ending = (t: Then) => ({ size: "sm", busy, spinning: busy && then === t, onClick: () => onPress(t) }) as const
  const current = route?.defaultExit ? exitWords(route.defaultExit, view.groups, view.sources, servers) : null
  return (
    <>
      <Block title="Rules in profile order">
        <ol aria-label="Profile rules" className="flex flex-col divide-y rounded-md border text-xs">
          {buckets.map((b, i) => (
            <li key={b.bucket} className="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
              <span className="text-muted-foreground w-4 shrink-0 text-[11px] tabular-nums">{i + 1}</span>
              <span className="min-w-0 flex-1 truncate">{bucketLabel(b.bucket)}<Quiet> · {bucketCount(b)}</Quiet></span>
              <span className={cn("shrink-0", b.action === "proxy" && proxy === null && "text-warning")}>→ {b.action === "proxy" ? proxyName : ACTION_WORDS[b.action]}</span>
            </li>
          ))}
          <li className="bg-muted/40 flex items-center gap-2 px-2.5 py-1.5">
            <span className="w-4 shrink-0" />
            <span className="text-muted-foreground min-w-0 flex-1">Everything else</span>
            <span className="shrink-0">→ {everythingElse || route === null ? elseWords : current ?? "kept"}</span>
          </li>
        </ol>
      </Block>
      <Block title="Proxy exit">
        <ExitMenu serverOnly value={proxy} onChange={onProxy} busy={busy} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={serverList}
          label="Proxy exit" placeholder="Select proxy exit" align="start" className="w-full" />
        <label htmlFor={`${id}-else`} className="flex items-start gap-2 text-xs/relaxed">
          <Checkbox id={`${id}-else`} checked={everythingElse} disabled={busy} onCheckedChange={(on) => onEverythingElse(on === true)} className="mt-0.5" />
          <span>Set Everything else to {elseWords} <Quiet>(profile default: {ACTION_WORDS[profile.defaultExit]})</Quiet>{!everythingElse && route !== null && <Quiet className="block">Keep current Everything else{current && ` (${current})`}</Quiet>}</span>
        </label>
        {!fits && route !== null && <Toned tone="warn" className="text-xs">{route.name} has room for {counted(Math.max(0, route.room), "more rule")}; this adds {adds}</Toned>}
        {proxied && proxy === null && <Quiet className="text-[11px]">Pick the proxy exit to {route ? "insert" : "create"} its rules</Quiet>}
      </Block>
      <div data-slot="add-foot" className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        {foot}
        <StillSaving slow={slow} />
        {route !== null ? (
          <>
            <BusyButton {...ending("lists")} variant="outline" disabled={!ready}>Add lists only</BusyButton>
            <BusyButton {...ending("insert")} disabled={!proxyReady || !fits || route.locked}>Insert {counted(adds, "rule")}</BusyButton>
          </>
        ) : (
          <>
            <BusyButton {...ending("lists")} variant="outline" disabled={!ready}>Add {counted(adds, "list")}</BusyButton>
            <BusyButton {...ending("route")} disabled={!proxyReady}>Add and create split route</BusyButton>
          </>
        )}
      </div>
    </>
  )
}
