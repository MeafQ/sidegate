import { useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { useNavigate } from "react-router"
import { CheckIcon, ChevronRightIcon, PlusIcon, RotateCcwIcon, Undo2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { ExitMenu } from "@/components/exit-menu"
import { Section, type RouteContext } from "@/components/inspector"
import { useRead } from "@/components/page"
import { everyOf, Limits, NameField, nameInUse } from "@/components/rule-list-form"
import { fromProfileRoute } from "@/components/rule-pipeline"
import { NoAnswer, RefreshField, TextMark, type Refresh } from "@/components/source-details"
import { Quiet, StillSaving, Toned } from "@/components/status"
import { bundleOf, existingOf, InspectStatus, profileOf, readOf, TagPicker, useInspection, type InspectTarget, type Inspection } from "@/components/tag-picker"
import { actions, newId } from "@/lib/api"
import { counted, DEFAULT_REFRESH } from "@/lib/format"
import { focusLost } from "@/lib/focus"
import { useHold, type Inspect } from "@/lib/inspect"
import { serversRead } from "@/lib/queries"
import { bucketCount, bucketLabel, insertedRules, profilePrefix, ruleExit } from "@/lib/rule-profile"
import { bucketOf, bucketOrder, subscriptionHosts, urlName } from "@/lib/rule-sources"
import { pastedName, readRuleText } from "@/lib/rule-text"
import { keptTags, suggestedName, tagKeys } from "@/lib/rule-tags"
import { MAX_SELECTED_TAGS, type ProfileAction, type RuleListInput, type RuleListView, type RuleSourceCreated, type RuleSourceId, type RuleSourceInput, type RuleSourceView, type ServerExit, type ServerView, type View } from "@/lib/schema"
import { exitWords } from "@/lib/slots"
import { NAME_IN_USE, REQUIRED, refusalWords, type REFUSAL_WORDS } from "@/lib/troubles"
import { noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Action } from "@/lib/write"
import { cn } from "@/lib/utils"

const IN_USE = "Already in this split route"
const PLACEHOLDER = "https://…\nexample.com\n1.1.1.1/32"
const HINT = "Paste an HTTPS URL, or one domain or IPv4 CIDR per line"
/** Words in the status line: cut to one line on a wide screen, to two on a phone. */
const CUT = "min-w-0 sm:truncate max-sm:line-clamp-2 max-sm:whitespace-normal"
const ACTION_WORDS: Record<ProfileAction, string> = { block: "Block", proxy: "Proxy", direct: "Direct" }

/** A new list's draft. A name that is null follows what the page suggests of the text, and a bundle list's name what its tags do. */
type AddDraft = { name: string | null; text: string; refresh: Refresh; listName: string | null; tags: readonly string[] }
const BLANK_ADD: AddDraft = { name: null, text: "", refresh: { seconds: DEFAULT_REFRESH, paused: false }, listName: null, tags: [] }

/** The field each of the daemon's refusals of an add is about. */
const ADD_FIELDS: Partial<Record<keyof typeof REFUSAL_WORDS, keyof AddDraft>> = {
  nameMissing: "name", nameTaken: "name", badRefresh: "refresh",
  textMissing: "text", urlMissing: "text", notHttps: "text", badRuleEntry: "text", noUsableEntries: "text", tooManyEntries: "text", tooLarge: "text", unsupportedFormat: "text", fetchFailed: "text",
  budgetExceeded: "text", deeplinkNotSupported: "text", duplicateUrl: "text", formatChanged: "text", missingTag: "tags", badSelection: "tags", notBundle: "tags",
}

/** What Add does with what is typed and read: the write it sends, the pane it moves to, or why it can't yet. */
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

/** What the pane does once its add lands: what was pressed decides it, so the profile's ending is the reader's choice. */
type Then = "insert" | "lists" | "route"

/** The line under the text that says what it is, as tall whatever it says, so the pane never jumps. */
function StatusLine({ id, inspection, error, unanswered, failedWith, typed, inUse, retrying, onRetry }: {
  id: string; inspection: Inspection; error: string | null; unanswered: boolean; failedWith: number | null; typed: ReturnType<typeof readRuleText>; inUse: boolean
  /** The failure a Retry is out for: its line stays, its Retry spinning, so the keys stay on it. */
  retrying: string | null
  onRetry: () => void
}) {
  const line = "flex h-5 min-w-0 items-center gap-2 text-xs max-sm:h-8 max-sm:leading-4"
  if (error !== null) return <FieldError id={`${id}-error`} className={line}><span title={error} className={CUT}>{error}</span></FieldError>
  if (unanswered) return <div className={line}><NoAnswer id={`${id}-no-answer`} status={failedWith} /></div>
  const failed = typed.kind === "url" ? (inspection.kind === "failed" ? inspection.words : inspection.kind === "running" ? retrying : null) : null
  if (failed !== null) {
    const words = `Couldn't read the URL: ${failed}`
    const busy = inspection.kind === "running"
    return (
      <span role="alert" className={cn(line, "h-auto min-h-5 max-sm:h-auto max-sm:min-h-8")}>
        {/* Why a URL couldn't be read is the reader's to fix, so it wraps to a second line rather than being cut. */}
        <Toned tone="bad" className="min-w-0 whitespace-normal"><span title={words} className="line-clamp-2 [overflow-wrap:anywhere]">{words}</span></Toned>
        <Button size="xs" variant="outline" className="shrink-0" aria-disabled={busy || undefined} aria-busy={busy || undefined} onClick={() => { if (!busy) onRetry() }}>
          {busy ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <RotateCcwIcon />}Retry
        </Button>
      </span>
    )
  }
  if (typed.kind === "url" && inspection.kind === "running") {
    return <span role="status" className={cn(line, "text-muted-foreground gap-1.5")}><Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" />Inspecting…</span>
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

/** A new list, or an import, in the inspector: one box for a URL or pasted entries, read as it is typed, and an ending that fits
 * what it is. Pasted entries and a single URL take a name; a bundle its tags and a list name, inline; a routing profile its one
 * mapping, the proxy for its proxied rules and whether Everything else follows it. `into` adds a list to a stored bundle. Its add
 * commits at once, as a list of Rule lists, whatever becomes of the split route beside it. */
export function NewListPane({ into, seed, view, route, servers, onSelect }: {
  into: RuleSourceView | null; seed: string; view: View; route: RouteContext | null; servers: Map<ServerView["id"], ServerView>; onSelect: (next: Inspect, seed?: string) => void
}) {
  const [opening, setOpening] = useState(newId)
  const [done, setDone] = useState<{ made: RuleSourceCreated; inserted: number | null } | null>(null)
  if (done !== null) return <ImportDone made={done.made} inserted={done.inserted} route={route} onSelect={onSelect} onAnother={() => { setDone(null); setOpening(newId()) }} />
  return <NewListForm key={opening} opening={opening} into={into} seed={seed} view={view} route={route} servers={servers} onSelect={onSelect} onImported={(made, inserted) => setDone({ made, inserted })} />
}

/** What an import came to: its lists added, and in a route's inspector the rules it inserted, which Undo takes back out of the draft
 * alone, the lists staying in Rule lists. */
function ImportDone({ made, inserted, route, onSelect, onAnother }: { made: RuleSourceCreated; inserted: number | null; route: RouteContext | null; onSelect: (next: Inspect) => void; onAnother: () => void }) {
  const [undone, setUndone] = useState(false)
  return (
    <div className="flex flex-col">
      <Section title="New rule list">
        <p className="flex items-center gap-2 text-xs"><CheckIcon aria-hidden className="text-success size-3.5 shrink-0" />{made.source.name} added · {counted(made.lists.length, "list")}</p>
        {inserted !== null && route !== null && (
          <div role="status" data-slot="inserted" className="bg-muted/40 flex items-center gap-2 rounded-md border px-3 py-2 text-xs">
            <span className="min-w-0 flex-1">{undone ? "Insert undone · the lists stay in Rule lists" : `Inserted ${counted(inserted, "rule")}`}</span>
            {!undone && <Button size="xs" variant="outline" disabled={route.locked} onClick={() => { route.undoInsert(); setUndone(true) }}><Undo2Icon />Undo</Button>}
          </div>
        )}
        <span className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => onSelect({ kind: "source", id: made.source.id })}>View {made.source.name}<ChevronRightIcon /></Button>
          <Button size="sm" variant="ghost" onClick={onAnother}><PlusIcon />Add another</Button>
        </span>
      </Section>
    </div>
  )
}

function NewListForm({ opening, into, seed, view, route, servers, onSelect, onImported }: {
  opening: string; into: RuleSourceView | null; seed: string; view: View; route: RouteContext | null; servers: Map<ServerView["id"], ServerView>
  onSelect: (next: Inspect, seed?: string) => void; onImported: (made: RuleSourceCreated, inserted: number | null) => void
}) {
  const navigate = useNavigate()
  const serverList = useRead(serversRead)
  const lists = view.ruleLists
  const adding = useControl(actions.addRuleList(opening))
  const [blank] = useState<AddDraft>({ ...BLANK_ADD, text: seed })
  const said = { what: "Rule list" }
  const form = useForm<AddDraft, RuleListInput | RuleSourceInput, unknown>({
    action: actions.addRuleList(opening) as Action<RuleListInput | RuleSourceInput, unknown>,
    get what() { return said.what }, blank,
    stored: () => null, body: (d) => body(d), print: () => null, shows: () => true, fieldOf: (reason) => ADD_FIELDS[reason as keyof typeof REFUSAL_WORDS],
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
  /* A Retry of a failed read keeps its line up while it runs; read at last, the keys go back to the field. */
  const [retrying, setRetrying] = useState<string | null>(null)
  if (retrying !== null && inspection.kind !== "running") setRetrying(null)
  const recovering = useRef(false)
  const retryRead = () => {
    if (inspection.kind === "failed") setRetrying(inspection.words)
    recovering.current = true
    retry()
  }
  const field = useRef<HTMLTextAreaElement>(null)
  const line = useRef<HTMLDivElement>(null)
  /* Before the inspector's own keeper hears the Retry go, so the keys land on the field and not on the heading. */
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

  /* Once the view holds what this opening's Add made, the inspector moves on to it, or the import's ending says what it did. */
  const [landedBefore] = useState(adding.landings)
  const finished = useRef(false)
  useEffect(() => {
    if (finished.current || adding.landings === landedBefore) return
    finished.current = true
    const made = adding.answer
    if (made === null) return
    if (!("source" in made)) {
      route?.added(made.id)
      return onSelect({ kind: "list", id: made.id })
    }
    if (made.source.holds.kind !== "profile") {
      const first = made.lists[0]
      if (!first) return onSelect({ kind: "source", id: made.source.id })
      route?.added(first.id)
      return onSelect({ kind: "list", id: first.id })
    }
    const order = bucketOrder(made.source.holds.order)
    const ordered = made.lists.filter((l) => l.domainCount + l.ipCount > 0).toSorted((a, b) => order.indexOf(bucketOf(a) ?? "BlockSites") - order.indexOf(bucketOf(b) ?? "BlockSites"))
    if (then.current === "route") return void navigate(fromProfileRoute(made.source.id), { state: { inApp: true, proxy, everythingElse } })
    const fallback = ruleExit(made.source.holds.defaultExit) ?? proxy
    if (then.current === "insert" && route !== null) return onImported(made, route.insert(insertedRules(ordered), proxy, everythingElse ? fallback : null))
    onImported(made, null)
  })

  const refusedAt = (...fields: (string | null)[]) => (form.refusal && fields.includes(form.refusal.field) ? refusalWords(form.refusal) : null)
  const named = plan.kind === "manual" || plan.kind === "single" || plan.kind === "profile" || plan.kind === "bundle"
  const nameError = !named ? refusedAt("name") : draft.name !== null && name.trim() === "" ? REQUIRED
    : (plan.kind === "manual" || plan.kind === "single") && nameInUse(lists, name, null) ? NAME_IN_USE : refusedAt("name")
  const listNameError = nameInUse(lists, listName, null) ? NAME_IN_USE : null
  const missingWords = plan.kind === "profile" && plan.missing.length > 0 ? `Missing from profile bundles: ${plan.missing.join(", ")}` : null
  const textError = typed.kind === "refused" ? typed.reason : missingWords ?? refusedAt("text", null)
  const tagsReady = draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS && inspection.kind === "read" && bundle !== null
  const can = !out && form.refusal === null && (() => {
    switch (plan.kind) {
      case "manual": case "single": return name.trim() !== "" && nameError === null
      case "profile": return name.trim() !== "" && missingWords === null
      case "bundle": return name.trim() !== "" && tagsReady && listName.trim() !== "" && listNameError === null
      case "into": return tagsReady && listName.trim() !== "" && listNameError === null
      case "another": case "use": return true
      case "taken": case "inUse": case "waiting": return false
    }
  })()
  /* Shown by default, as an empty page's or route's inspector, the pane names itself in the address once typed in, so the lists it
   * adds, which would make another entry the default, never take it away before it says what came of them. */
  const pinned = useRef(false)
  const pin = () => {
    if (pinned.current) return
    pinned.current = true
    onSelect({ kind: "new", into: into?.id ?? null }, seed)
  }
  const unanswered = noAnswer(form.phase)
  useEffect(() => { if (unanswered) field.current?.focus() }, [unanswered])
  const { release } = useHold(form.dirty && !out ? { name: "the new list", discard: form.discard, save: null, busy: out, saving: false, slow: form.slow, word: "Add", notice: null, unheard: false, failedWith: null, retry: form.retry } : null)
  /* A move the pane makes of its own drops what was typed: it was read already, and the pane it moves to says what came of it. */
  const moveOn = (next: Inspect) => {
    form.discard()
    release()
    onSelect(next)
  }
  const f = `new-list-${opening}`
  const press = (next: Then = "lists") => {
    if (!can) return
    if (plan.kind === "another") return moveOn({ kind: "new", into: plan.sourceId })
    if (plan.kind === "use") { route?.added(plan.list.id); return moveOn({ kind: "list", id: plan.list.id }) }
    then.current = next
    setPressed(next)
    if (form.retries) form.retry()
    else form.press()
  }
  const busy = out
  const spinner = <Spinner role={undefined} aria-label={undefined} aria-hidden />

  return (
    <div data-slot="new-list-pane" className="flex min-w-0 flex-col" data-control={actions.addRuleList(opening).control}>
      <div className="flex flex-col gap-0.5 px-3 pt-3 pb-1">
        <h2 className="text-sm font-semibold">{into ? `Add list to ${into.name}` : "New rule list"}</h2>
        {into && <Quiet className="text-[11px] leading-tight">Pick its tags</Quiet>}
      </div>
      <Section>
        <FieldGroup className="gap-4">
          {into === null && (
            <Field className="gap-1.5">
              <FieldLabel htmlFor={`${f}-text`}>URL or entries</FieldLabel>
              <InputGroup className="relative">
                <InputGroupTextarea ref={field} id={`${f}-text`} className="read-only:text-muted-foreground field-sizing-fixed h-28 min-h-0 overflow-y-auto pr-10 font-mono" value={draft.text} placeholder={PLACEHOLDER} spellCheck={false} readOnly={out}
                  aria-invalid={textError !== null || undefined} aria-describedby={textError !== null ? `${f}-text-error` : unanswered ? `${f}-text-no-answer` : undefined}
                  onChange={(e) => { pin(); edit({ text: e.target.value, ...(readRuleText(e.target.value).kind === "url" && e.target.value.trim() === url ? {} : { tags: [] }) }) }} />
                {typed.kind === "url" ? <TextMark kind="url" label="URL" /> : typed.kind === "pasted" ? <TextMark kind="pasted" label={counted(typed.entries, "entry", "entries")} count={typed.entries} /> : null}
              </InputGroup>
              <div ref={line} className="contents">
                <StatusLine id={`${f}-text`} inspection={inspection} error={textError} unanswered={unanswered} failedWith={form.failedWith} typed={typed} inUse={plan.kind === "inUse"} retrying={retrying} onRetry={retryRead} />
              </div>
            </Field>
          )}
          {plan.kind === "taken" && plan.existing !== null && (
            <Button size="sm" variant="outline" className="w-fit" onClick={() => moveOn(plan.existing!)}>Open {existing?.name}<ChevronRightIcon /></Button>
          )}
          {plan.kind === "inUse" && (
            <Button size="sm" variant="outline" className="w-fit" onClick={() => moveOn({ kind: "list", id: plan.list.id })}>Open {existing?.name}<ChevronRightIcon /></Button>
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
          {tagsOnly && <NameField id={`${f}-list-name`} label="List name" value={listName} disabled={out} error={listNameError ?? refusedAt("listName")} onChange={(next) => edit({ listName: next })} />}
          {plan.kind === "bundle" && <NameField id={`${f}-name`} label="Bundle name" value={name} disabled={out} error={nameError} onChange={(next) => edit({ name: next })} />}
          {plan.kind === "profile" && <NameField id={`${f}-name`} label="Profile name" value={name} disabled={out} error={nameError} onChange={(next) => edit({ name: next })} />}
          {(plan.kind === "single" || plan.kind === "bundle" || plan.kind === "profile" || (typed.kind === "url" && plan.kind === "waiting")) && (
            <RefreshField id={`${f}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => edit({ refresh: everyOf(refresh) })} />
          )}
        </FieldGroup>
      </Section>
      {plan.kind === "profile" && profile !== null && (
        <ProfileMapping profile={profile} route={route} view={view} servers={servers} serverList={serverList} busy={busy} can={can} proxy={proxy} everythingElse={everythingElse}
          then={pressed} slow={form.slow} onProxy={setProxy} onEverythingElse={setEverythingElse} onPress={press} />
      )}
      {form.unheard && <div className="flex items-center gap-2 px-3 pb-3"><NoAnswer status={form.failedWith} /><Button size="sm" variant="outline" onClick={form.retry}><RotateCcwIcon />Retry</Button></div>}
      {plan.kind !== "profile" && (
        <div data-slot="inspector-footer" className="flex flex-wrap items-center gap-2 border-t px-3 py-3">
          <span className="mr-auto flex min-w-0 items-center"><Limits /></span>
          <StillSaving slow={form.slow} />
          {form.dirty && <Button size="sm" variant="outline" disabled={out} onClick={form.discard}>Clear</Button>}
          <Button size="sm" disabled={!can} aria-busy={busy || undefined} onClick={() => press()}>{busy && spinner}
            {plan.kind === "another" ? `Add a list to ${plan.name}` : plan.kind === "use" ? `Use ${plan.list.name}` : tagsOnly ? "Add list" : "Add"}
          </Button>
        </div>
      )}
    </div>
  )
}

/** A routing profile's one import ending: its rules in the order they match, the one proxy its proxied rules and Everything else
 * take, whether Everything else follows the profile, and what the import does: rules inserted into the route beside it, or its
 * lists alone; on Rule lists, a split route made of it, or its lists alone. A route's room is checked before the press. */
function ProfileMapping({ profile, route, view, servers, serverList, busy, can, proxy, everythingElse, then, slow, onProxy, onEverythingElse, onPress }: {
  profile: NonNullable<ReturnType<typeof profileOf>>; route: RouteContext | null; view: View; servers: Map<ServerView["id"], ServerView>; serverList: ReturnType<typeof useRead>
  busy: boolean; can: boolean; proxy: ServerExit | null; everythingElse: boolean; then: Then; slow: boolean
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
  const ready = can && (!proxied || proxy !== null)
  const spinning = (t: Then) => busy && then === t && <Spinner role={undefined} aria-label={undefined} aria-hidden />
  const current = route?.defaultExit ? exitWords(route.defaultExit, view.groups, view.sources, servers) : null
  return (
    <>
      <Section title="Rules in profile order">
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
      </Section>
      <Section title="Proxy exit">
        <ExitMenu serverOnly value={proxy} onChange={onProxy} busy={busy} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={serverList}
          label="Proxy exit" placeholder="Pick the proxy exit" align="start" className="w-full" invalid={false} />
        <label htmlFor={`${id}-else`} className="flex items-start gap-2 text-xs/relaxed">
          <Checkbox id={`${id}-else`} checked={everythingElse} disabled={busy} onCheckedChange={(on) => onEverythingElse(on === true)} className="mt-0.5" />
          <span>Set Everything else to {elseWords} <Quiet>(profile default: {ACTION_WORDS[profile.defaultExit]})</Quiet>{!everythingElse && route !== null && <Quiet className="block">Keep current Everything else{current && ` (${current})`}</Quiet>}</span>
        </label>
        {!fits && route !== null && <Toned tone="warn" className="text-xs">{route.name} has room for {counted(Math.max(0, route.room), "more rule")}; this adds {adds}</Toned>}
        {proxied && proxy === null && <Quiet className="text-[11px]">Pick the proxy exit to {route ? "insert" : "create"} its rules</Quiet>}
      </Section>
      <div data-slot="inspector-footer" className="flex flex-wrap items-center justify-end gap-2 border-t px-3 py-3">
        <span className="mr-auto flex min-w-0 items-center"><Limits /></span>
        <StillSaving slow={slow} />
        {route !== null ? (
          <>
            <Button size="sm" variant="outline" disabled={!can} aria-busy={(busy && then === "lists") || undefined} onClick={() => onPress("lists")}>{spinning("lists")}Add lists only</Button>
            <Button size="sm" disabled={!ready || !fits || route.locked} aria-busy={(busy && then === "insert") || undefined} onClick={() => onPress("insert")}>{spinning("insert")}Insert {counted(adds, "rule")}</Button>
          </>
        ) : (
          <>
            <Button size="sm" variant="outline" disabled={!can} aria-busy={(busy && then === "lists") || undefined} onClick={() => onPress("lists")}>{spinning("lists")}Add {counted(adds, "list")}</Button>
            <Button size="sm" disabled={!ready} aria-busy={(busy && then === "route") || undefined} onClick={() => onPress("route")}>{spinning("route")}Add and create split route</Button>
          </>
        )}
      </div>
    </>
  )
}
