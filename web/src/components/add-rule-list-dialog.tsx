import { useEffect, useRef, useState } from "react"
import { RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { Actions, everyOf, Limits, NameField, nameInUse } from "@/components/rule-list-form"
import { NoAnswer, RefreshField, SettingsDialog, TextMark, type Refresh } from "@/components/source-details"
import { Quiet, Toned } from "@/components/status"
import { bundleOf, existingOf, InspectStatus, profileOf, readOf, TagPicker, useInspection, type InspectTarget, type Inspection } from "@/components/tag-picker"
import { actions } from "@/lib/api"
import { counted, DEFAULT_REFRESH } from "@/lib/format"
import { useView } from "@/lib/queries"
import { insertedRules, profilePrefix, type InsertedRule } from "@/lib/rule-profile"
import { bucketOf, bucketOrder, subscriptionHosts, urlName } from "@/lib/rule-sources"
import { pastedName, readRuleText } from "@/lib/rule-text"
import { keptTags, suggestedName, tagKeys } from "@/lib/rule-tags"
import { MAX_SELECTED_TAGS, type RuleListId, type RuleListInput, type RuleListView, type RuleSourceCreated, type RuleSourceId, type RuleSourceInput, type RuleSourceView } from "@/lib/schema"
import { NAME_IN_USE, REQUIRED, refusalWords, type REFUSAL_WORDS } from "@/lib/troubles"
import { noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Action } from "@/lib/write"
import { cn } from "@/lib/utils"

const IN_USE = "Already in this split route"
const PLACEHOLDER = "https://…\nexample.com\n1.1.1.1/32"
const HINT = "Paste an HTTPS URL, or one domain or IPv4 CIDR per line"
/** Words in the status line: cut to one line on a wide screen, to two on a phone. */
const CUT = "min-w-0 sm:truncate max-sm:line-clamp-2 max-sm:whitespace-normal"

/** Add rule list's draft. A name that is null follows what the page suggests of the text, and a bundle list's name what its tags do. */
type AddDraft = { name: string | null; text: string; refresh: Refresh; listName: string | null; tags: readonly string[] }
const BLANK_ADD: AddDraft = { name: null, text: "", refresh: { seconds: DEFAULT_REFRESH, paused: false }, listName: null, tags: [] }

/** The field each of the daemon's refusals of an add is about. */
const ADD_FIELDS: Partial<Record<keyof typeof REFUSAL_WORDS, keyof AddDraft>> = {
  nameMissing: "name", nameTaken: "name", badRefresh: "refresh",
  textMissing: "text", urlMissing: "text", notHttps: "text", badRuleEntry: "text", noUsableEntries: "text", tooManyEntries: "text", tooLarge: "text", unsupportedFormat: "text", fetchFailed: "text",
  budgetExceeded: "text", deeplinkNotSupported: "text", duplicateUrl: "text", formatChanged: "text", missingTag: "tags", badSelection: "tags", notBundle: "tags",
}

/** What Add does with what is typed and read: the write it sends, the step it takes, or why it can't yet. */
type Plan =
  | { readonly kind: "manual" }
  | { readonly kind: "single" }
  | { readonly kind: "next" }
  | { readonly kind: "profile"; readonly lists: number; readonly missing: readonly string[] }
  | { readonly kind: "another"; readonly sourceId: RuleSourceId }
  | { readonly kind: "use"; readonly list: RuleListView }
  | { readonly kind: "taken" }
  | { readonly kind: "inUse" }
  | { readonly kind: "waiting" }
  | { readonly kind: "bundle" }
  | { readonly kind: "into"; readonly sourceId: RuleSourceId }

/** The word on Add for a plan. */
function wordOf(plan: Plan, inserting: boolean): string {
  switch (plan.kind) {
    case "next": return "Next"
    case "profile": return inserting ? `Insert ${counted(plan.lists, "rule")}` : `Add ${counted(plan.lists, "list")}`
    case "another": return "Add another list"
    case "use": return `Use ${plan.list.name}`
    case "bundle": case "into": return "Add list"
    default: return "Add"
  }
}

/** The line under the text that says what it is, as tall whatever it says, so the dialog never jumps: its hint, its read, what the
 * read found, or why it can't be added. On a phone, where there is no hover to read what is cut, it keeps two lines' height. */
function StatusLine({ id, inspection, error, warning, unanswered, typed, inUse, onRetry }: {
  id: string; inspection: Inspection; error: string | null; warning: string | null; unanswered: boolean; typed: ReturnType<typeof readRuleText>; inUse: boolean; onRetry: () => void
}) {
  const line = "flex h-5 min-w-0 items-center gap-2 text-xs max-sm:h-8 max-sm:leading-4"
  if (error !== null) return <FieldError id={`${id}-error`} className={line}><span title={error} className={CUT}>{error}</span></FieldError>
  if (unanswered) return <div className={line}><NoAnswer id={`${id}-no-answer`} /></div>
  if (typed.kind === "url" && inspection.kind === "running") {
    return <span role="status" className={cn(line, "text-muted-foreground gap-1.5")}><Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" />Inspecting…</span>
  }
  if (typed.kind === "url" && inspection.kind === "failed") {
    const words = `Couldn't read the URL: ${inspection.words}`
    return (
      <span role="alert" className={line}>
        <Toned tone="bad" className="min-w-0"><span title={words} className={CUT}>{words}</span></Toned>
        <Button size="xs" variant="outline" className="shrink-0" onClick={onRetry}><RotateCcwIcon />Retry</Button>
      </span>
    )
  }
  if (warning !== null) return <Toned tone="warn" className={line}><span className={CUT}>{warning}</span></Toned>
  const existing = existingOf(inspection)
  if (typed.kind === "url" && existing) return <Toned tone="warn" className={line}><span className={CUT}>{inUse ? IN_USE : `Already added as ${existing.name}`}</span></Toned>
  const read = typed.kind === "url" ? readOf(inspection) : null
  const words = read === null ? (typed.kind === "pasted" ? `Pasted · ${counted(typed.entries, "entry", "entries")}` : HINT)
    : read.format === "single" ? `Single list · ${counted(read.entries.domains + read.entries.ips, "entry", "entries")}`
    : read.format === "profile" ? `Profile · ${read.profile.name.trim() || "Unnamed"} · ${counted(read.profile.buckets.length, "list")}`
    : `Bundle · ${counted(read.tags.length, "tag")}`
  return <span role="status" className={cn(line, "text-muted-foreground")}><span className={CUT}>{words}</span></span>
}

/** One opening of Add rule list, as Add source's: its control is the opening's own, and an Add of what the add with no answer sent is
 * that add. Pasted entries make a list; a URL makes a rule source, its one list, a bundle's first, or a list of each bucket of a
 * profile. A bundle's tags are picked in a second step, the same one `into` opens at to add a list to a bundle stored already.
 *
 * Opened over a split route, `onAdded` hears the list made or picked, and `onInsertRules` the rules a profile's lists become, at most
 * `room` of them. A list another of its rules holds, of `used` but not `current`, is never picked again. Over the rule lists,
 * `onProfile` hears a profile made. */
export function AddRuleList({ opening, initialText = "", into = null, onAdded, onInsertRules, onProfile, room = Infinity, used = new Set(), current = null, onClose }: {
  opening: string; initialText?: string; into?: RuleSourceView | null
  onAdded?: (id: RuleListId) => void; onInsertRules?: (rules: InsertedRule[]) => void; onProfile?: (made: RuleSourceCreated) => void; room?: number
  used?: ReadonlySet<RuleListId>; current?: RuleListId | null; onClose: () => void
}) {
  const view = useView().data
  const lists = view?.ruleLists ?? []
  const [step, setStep] = useState<1 | 2>(into ? 2 : 1)
  /* The stored bundle step 2 adds a list to: the one opened on, or the one the URL turned out to be. */
  const [to, setTo] = useState<RuleSourceId | null>(into?.id ?? null)
  const adding = useControl(actions.addRuleList(opening))
  const [blank] = useState<AddDraft>({ ...BLANK_ADD, text: initialText })
  /* What the toast calls the write, and the body it sends, are read of the draft as it is at the press. */
  const said = { what: "Rule list" }
  const form = useForm<AddDraft, RuleListInput | RuleSourceInput, unknown>({
    action: actions.addRuleList(opening) as Action<RuleListInput | RuleSourceInput, unknown>,
    get what() { return said.what }, blank,
    stored: () => null, body: (d) => body(d), print: () => null, shows: () => true, fieldOf: (reason) => ADD_FIELDS[reason as keyof typeof REFUSAL_WORDS],
  })
  const draft = form.shown
  const edit = form.edit
  const typed = readRuleText(draft.text)
  const url = typed.kind === "url" ? typed.url : null
  const target: InspectTarget | null = step === 2 && to !== null ? { sourceId: to } : url !== null ? { url } : null
  const { inspection, retry } = useInspection(target, (found) => {
    if (found.kind !== "inspection") return
    const kept = keptTags(form.shown.tags, found)
    if (kept !== form.shown.tags) form.edit({ tags: kept })
  })
  const read = readOf(inspection)
  const existing = existingOf(inspection)
  const bundle = bundleOf(inspection)
  const profile = profileOf(inspection)
  const inserting = onInsertRules !== undefined

  const plan: Plan = step === 2 ? (to !== null ? { kind: "into", sourceId: to } : { kind: "bundle" })
    : typed.kind === "pasted" ? { kind: "manual" }
    : typed.kind !== "url" || inspection.kind !== "read" ? { kind: "waiting" }
    : existing !== null ? (existing.holds.kind === "bundle" ? { kind: "another", sourceId: existing.existingSourceId }
      : (() => {
        const list = existing.holds.kind === "single" && onAdded ? lists.find((l) => l.origin.kind === "from" && l.origin.sourceId === existing.existingSourceId) : undefined
        return !list ? { kind: "taken" } : list.id !== current && used.has(list.id) ? { kind: "inUse" } : { kind: "use", list }
      })())
    : read?.format === "single" ? { kind: "single" }
    : read?.format === "profile" ? { kind: "profile", lists: read.profile.buckets.length, missing: read.profile.buckets.flatMap((b) => b.missing) }
    : { kind: "next" }
  const intoSource = to === null ? null : view?.ruleSources.find((s) => s.id === to) ?? into

  const hosts = subscriptionHosts(view?.sources ?? [])
  const suggested = url === null ? pastedName(draft.text) : profile !== null ? profilePrefix(profile, url, hosts) : urlName(url, hosts)
  const name = draft.name ?? suggested
  const listName = draft.listName ?? suggestedName(draft.tags)
  said.what = (plan.kind === "into" || plan.kind === "bundle" ? listName : name).trim() || "Rule list"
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

  /* Once the view holds what this opening's Add made, the page hears of it and the dialog closes. */
  const [landedBefore] = useState(adding.landings)
  const finished = useRef(false)
  useEffect(() => {
    if (finished.current || adding.landings === landedBefore) return
    finished.current = true
    const made = adding.answer
    if (made !== null && "source" in made) {
      if (made.source.holds.kind === "profile") {
        const order = bucketOrder(made.source.holds.order)
        const ordered = made.lists.toSorted((a, b) => order.indexOf(bucketOf(a) ?? "BlockSites") - order.indexOf(bucketOf(b) ?? "BlockSites"))
        if (onInsertRules) onInsertRules(insertedRules(ordered))
        else onProfile?.(made)
      } else if (made.lists[0]) onAdded?.(made.lists[0].id)
    } else if (made !== null) onAdded?.(made.id)
    onClose()
  })

  const refusedAt = (...fields: (string | null)[]) => (form.refusal && fields.includes(form.refusal.field) ? refusalWords(form.refusal) : null)
  const named = plan.kind === "manual" || plan.kind === "single" || plan.kind === "next" || plan.kind === "profile"
  const nameError = !named ? refusedAt("name") : draft.name !== null && name.trim() === "" ? REQUIRED
    : (plan.kind === "manual" || plan.kind === "single") && nameInUse(lists, name, null) ? NAME_IN_USE : refusedAt("name")
  const listNameError = nameInUse(lists, listName, null) ? NAME_IN_USE : null
  const missingWords = plan.kind === "profile" && plan.missing.length > 0 ? `Not in its bundles: ${plan.missing.join(", ")}` : null
  const textError = typed.kind === "refused" ? typed.reason : missingWords ?? refusedAt("text", null)
  const fits = plan.kind !== "profile" || plan.lists <= room
  const tagsReady = draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS && inspection.kind === "read" && bundle !== null
  const can = !out && form.refusal === null && (() => {
    switch (plan.kind) {
      case "manual": case "single": return name.trim() !== "" && nameError === null
      case "next": return name.trim() !== ""
      case "profile": return name.trim() !== "" && fits && missingWords === null
      case "another": case "use": return true
      case "bundle": case "into": return tagsReady && listName.trim() !== "" && listNameError === null
      case "taken": case "inUse": case "waiting": return false
    }
  })()
  const field = useRef<HTMLTextAreaElement>(null)
  const unanswered = noAnswer(form.phase)
  useEffect(() => { if (unanswered && step === 1) field.current?.focus() }, [unanswered, step])
  const f = `add-rule-list-${opening}`
  const close = () => { form.discard(); onClose() }
  const press = () => {
    if (!can) return
    if (plan.kind === "next") return setStep(2)
    if (plan.kind === "another") { setTo(plan.sourceId); return setStep(2) }
    if (plan.kind === "use") { onAdded?.(plan.list.id); return onClose() }
    if (form.retries) form.retry()
    else form.press()
  }
  /* Step 2 of a bundle the URL named, back to its text; of a bundle opened on, nothing comes before it. */
  const back = step === 2 && !into ? () => { setTo(null); setStep(1) } : undefined
  return (
    <SettingsDialog title="Add rule list" description="A URL, or domains and IPs pasted as text" held={out} dirty={form.dirty} onClose={close} className="sm:max-w-lg">
      <div className="flex flex-col gap-4" data-control={actions.addRuleList(opening).control}>
        {step === 1 ? (
          <FieldGroup className="gap-4">
            <Field className="gap-1.5">
              <FieldLabel htmlFor={`${f}-text`}>URL or entries</FieldLabel>
              <InputGroup className="relative">
                <InputGroupTextarea ref={field} id={`${f}-text`} autoFocus className="read-only:text-muted-foreground field-sizing-fixed h-28 min-h-0 overflow-y-auto pr-10 font-mono" value={draft.text} placeholder={PLACEHOLDER} spellCheck={false} readOnly={out}
                  aria-invalid={textError !== null || undefined} aria-describedby={textError !== null ? `${f}-text-error` : unanswered ? `${f}-text-no-answer` : undefined}
                  onChange={(e) => edit({ text: e.target.value, ...(readRuleText(e.target.value).kind === "url" && e.target.value.trim() === url ? {} : { tags: [] }) })} />
                {typed.kind === "url" ? <TextMark kind="url" label="URL" /> : typed.kind === "pasted" ? <TextMark kind="pasted" label={counted(typed.entries, "entry", "entries")} count={typed.entries} /> : null}
              </InputGroup>
              <StatusLine id={`${f}-text`} inspection={inspection} error={textError} unanswered={unanswered} typed={typed} inUse={plan.kind === "inUse"} onRetry={retry}
                warning={fits ? null : `Only ${counted(Math.max(0, room), "more rule")} fit this split route`} />
            </Field>
            <NameField id={`${f}-name`} value={name} disabled={out} error={nameError} onChange={(next) => edit({ name: next })} />
            <RefreshField id={`${f}-refresh`} value={draft.refresh} provider={null} disabled={out || typed.kind !== "url"} refused={refusedAt("refresh")} onChange={(refresh) => edit({ refresh: everyOf(refresh) })} />
          </FieldGroup>
        ) : (
          <FieldGroup className="gap-4">
            <Quiet className="-mt-2 text-xs">{into ? `Pick tags of ${intoSource?.name ?? into.name}` : "2 of 2 · Pick tags"}</Quiet>
            <NameField id={`${f}-list-name`} label="List name" value={listName} disabled={out} error={listNameError ?? refusedAt("listName")} onChange={(next) => edit({ listName: next })} />
            <Field>
              {bundle !== null ? <TagPicker id={`${f}-tags`} bundle={bundle} picked={draft.tags} disabled={out} onChange={(tags) => edit({ tags })} />
                : <div className="flex min-h-60 items-start"><InspectStatus inspection={inspection} onRetry={retry} /></div>}
              {refusedAt("tags") !== null && <FieldError>{refusedAt("tags")}</FieldError>}
              {refusedAt("text") !== null && <FieldError>{refusedAt("text")}</FieldError>}
            </Field>
          </FieldGroup>
        )}
        <Actions word={wordOf(plan, inserting)} busy={out} held={out} can={can} back={back} onPress={press}><Limits /></Actions>
      </div>
    </SettingsDialog>
  )
}
