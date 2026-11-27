import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { AlertTriangleIcon, InfoIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Fact } from "@/components/card"
import { ReadFailed, type FailedRead } from "@/components/page"
import { whyFailed } from "@/components/rule-list"
import { checkUrl, NoAnswer, RefreshField, SettingsDialog, TextMark, UrlReveal, type Refresh } from "@/components/source-details"
import { Quiet, Toned } from "@/components/status"
import { bundleOf, existingOf, InspectStatus, profileOf, readOf, TagPicker, useInspection, type InspectTarget, type Inspection } from "@/components/tag-picker"
import { actions, type ItemWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, counted, day, DEFAULT_REFRESH, refreshWords } from "@/lib/format"
import { useRuleListText, useRuleSourceUrl, useView } from "@/lib/queries"
import { bucketLabel, insertedRules, profilePrefix, type InsertedRule } from "@/lib/rule-profile"
import { bucketOf, bucketOrder, listsOf, maskedUrl, sourceFailing, sourceOf, subscriptionHosts, tagsOf, urlName } from "@/lib/rule-sources"
import { countEntries, DEEPLINK_WORDS, isDeeplink, pastedName, readRuleText } from "@/lib/rule-text"
import { keptTags, suggestedName, tagKeys } from "@/lib/rule-tags"
import {
  MAX_SELECTED_TAGS, type RuleListId, type RuleListInput, type RuleListView, type RuleSourceCreated, type RuleSourceId, type RuleSourceInput, type RuleSourceUpdate,
  type RuleSourceView, type View,
} from "@/lib/schema"
import { listed, splitRouteAt } from "@/lib/slots"
import { refusalWords, type REFUSAL_WORDS } from "@/lib/troubles"
import { noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Action, Form, Refusal } from "@/lib/write"
import { cn } from "@/lib/utils"

const NAME_IN_USE = "Name in use"
const IN_USE = "Already in this split route"
const REQUIRED = "Required"
const PLACEHOLDER = "https://…\nexample.com\n1.1.1.1/32"
const HINT = "Paste an HTTPS URL, or one domain or IPv4 CIDR per line"

const nameInUse = (lists: readonly RuleListView[], name: string, self: RuleListId | null) =>
  name.trim() !== "" && lists.some((l) => l.id !== self && l.name.trim().toLowerCase() === name.trim().toLowerCase())

/** What a refusal says under its field: a name that is another list's as the page says it, a URL another source reads by its name. */
const fieldWords = (refusal: Refusal) => (refusal.reason === "nameTaken" ? NAME_IN_USE : refusalWords(refusal))

/** How often a source is fetched, as a number always: a rule source has no provider's interval to follow. */
const everyOf = ({ seconds, paused }: Refresh): Refresh => ({ seconds: seconds || DEFAULT_REFRESH, paused })

/** Supported rule-list formats and their limits. */
const Limits = () => (
  <Fact lines={[
    { name: "Limit", words: "250,000 entries per list" },
    { name: "Formats", words: "Plain, Clash/Mihomo YAML or .mrs, Surge, AdGuard, hosts, sing-box JSON or .srs" },
    { name: "Bundles", words: `geosite.dat, geoip.dat: lists of up to ${MAX_SELECTED_TAGS} tags each, one download for them all` },
    { name: "Profiles", words: "Happ or INCY routing profile JSON: a list of each of its buckets, refreshed together" },
  ]} className="text-muted-foreground hover:text-foreground -my-1.5 w-fit flex-row items-center gap-1">
    <InfoIcon aria-hidden className="text-muted-foreground/70 size-3.5 shrink-0" />
    <span>Format &amp; limits</span>
  </Fact>
)

function NameField({ id, label = "Name", value, disabled, autoFocus = false, error, onChange }: { id: string; label?: string; value: string; disabled: boolean; autoFocus?: boolean; error: string | null; onChange: (name: string) => void }) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input id={id} autoFocus={autoFocus} className="read-only:text-muted-foreground" value={value} readOnly={disabled} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? `${id}-error` : undefined}
        onChange={(e) => onChange(e.target.value)} />
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

/** A dialog's last line. `busy`: its own write is out. `held`: no press closes it. `back`: the step before. */
function Actions({ word, busy, held, can, back, onCancel, onPress, children }: {
  word: string; busy: boolean; held: boolean; can: boolean; back?: () => void; onCancel: () => void; onPress: () => void; children?: ReactNode
}) {
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="mr-auto flex min-w-0 items-center">{children}</span>
      {back && <Button variant="ghost" disabled={held} onClick={back}>Back</Button>}
      <Button variant="outline" disabled={held} onClick={onCancel}>Cancel</Button>
      <Button disabled={!can} aria-busy={busy || undefined} onClick={onPress}>{busy && <Spinner role={undefined} aria-label={undefined} aria-hidden />}{word}</Button>
    </div>
  )
}

// ───── Add rule list ─────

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

/** The one line under the text that says what it is, one line tall whatever it says, so the dialog never jumps: its hint, its read,
 * what the read found, or why it can't be added. */
function StatusLine({ id, inspection, error, warning, unanswered, typed, inUse, onRetry }: {
  id: string; inspection: Inspection; error: string | null; warning: string | null; unanswered: boolean; typed: ReturnType<typeof readRuleText>; inUse: boolean; onRetry: () => void
}) {
  const line = "flex h-5 min-w-0 items-center gap-2 text-xs"
  if (error !== null) return <FieldError id={`${id}-error`} className={cn(line, "[&>*]:truncate")}><span title={error}>{error}</span></FieldError>
  if (unanswered) return <div className={line}><NoAnswer id={`${id}-no-answer`} /></div>
  if (typed.kind === "url" && inspection.kind === "running") {
    return <span role="status" className={cn(line, "text-muted-foreground gap-1.5")}><Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" />Inspecting…</span>
  }
  if (typed.kind === "url" && inspection.kind === "failed") {
    const words = `Couldn't read the URL: ${inspection.words}`
    return (
      <span role="alert" className={line}>
        <Toned tone="bad" className="min-w-0 truncate"><span title={words}>{words}</span></Toned>
        <Button size="xs" variant="outline" className="shrink-0" onClick={onRetry}><RotateCcwIcon />Retry</Button>
      </span>
    )
  }
  if (warning !== null) return <Toned tone="warn" className={cn(line, "truncate")}>{warning}</Toned>
  const existing = existingOf(inspection)
  if (typed.kind === "url" && existing) return <Toned tone="warn" className={cn(line, "truncate")}>{inUse ? IN_USE : `Already added as ${existing.name}`}</Toned>
  const read = typed.kind === "url" ? readOf(inspection) : null
  const words = read === null ? (typed.kind === "pasted" ? `Pasted · ${counted(typed.entries, "entry", "entries")}` : HINT)
    : read.format === "single" ? `Single list · ${counted(read.entries.domains + read.entries.ips, "entry", "entries")}`
    : read.format === "profile" ? `Profile · ${read.profile.name.trim() || "Unnamed"} · ${counted(read.profile.buckets.length, "list")}`
    : `Bundle · ${counted(read.tags.length, "tag")}`
  return <span role="status" className={cn(line, "text-muted-foreground")}><span className="truncate">{words}</span></span>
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

  const refusedAt = (...fields: (string | null)[]) => (form.refusal && fields.includes(form.refusal.field) ? fieldWords(form.refusal) : null)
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
    <SettingsDialog title="Add rule list" description="A URL, or domains and IPs pasted as text" held={out} onClose={close} className="sm:max-w-lg">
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
        <Actions word={wordOf(plan, inserting)} busy={out} held={out} can={can} back={back} onCancel={close} onPress={press}><Limits /></Actions>
      </div>
    </SettingsDialog>
  )
}

// ───── a stored rule source ─────

/** A stored source's settings as one form. Its URL is null while it keeps what is stored. */
type SourceDraft = { name: string; url: string | null; refresh: Refresh }

const sourceDraft = (source: RuleSourceView): SourceDraft => ({ name: source.name, url: null, refresh: { seconds: source.refreshEverySeconds, paused: source.paused } })

function sourceForm(source: RuleSourceView): Form<SourceDraft, RuleSourceUpdate, RuleSourceView, ItemWay> {
  return {
    action: actions.ruleSource(source.id),
    way: "save",
    what: source.name,
    blank: sourceDraft(source),
    stored: (data) => {
      const stored = (data as View | undefined)?.ruleSources.find((s) => s.id === source.id)
      return stored ? { value: sourceDraft(stored), revision: stored.revision } : null
    },
    pinRevision: source.revision,
    body: (shown) => {
      const url = checkUrl(shown.url ?? "")
      return { name: shown.name.trim(), url: url.kind === "ok" ? url.url : null, refreshEverySeconds: shown.refresh.seconds, paused: shown.refresh.paused }
    },
    print: (field, value) => {
      switch (field) {
        case "url": return null
        case "name": return `Name ${value as string}`
        case "refresh": { const { seconds, paused } = value as Refresh; return `Refresh ${paused ? "off" : refreshWords(seconds)}` }
      }
    },
    shows: () => true,
    fieldOf: (reason, changed) => (reason === "nameTaken" || reason === "nameMissing" ? "name" : reason === "badRefresh" ? "refresh" : changed.has("url") ? "url" : changed.size === 1 ? [...changed][0] : "url"),
    resentWhy: "changed since this Save",
  }
}

/** A source's URL: shown as it is when the view hides none of it, and then needed, else masked until its eye reads it. */
function SourceUrlField({ id, source, value, disabled, refused, onType, onKeep }: {
  id: string; source: RuleSourceView; value: string | null; disabled: boolean; refused: string | null; onType: (url: string) => void; onKeep: () => void
}) {
  const plain = source.hasHidden ? null : `https://${source.address}`
  const [eye, setEye] = useState<number | null>(null)
  const [typed, setTyped] = useState(false)
  const shows = eye === source.revision && !disabled
  const read = useRuleSourceUrl(source.id, source.revision, plain === null && shows && value === null)
  const checked = checkUrl(value ?? "")
  const error = value === null ? refused : isDeeplink(value) ? DEEPLINK_WORDS : checked.kind === "invalid" ? checked.reason : checked.kind === "empty" && plain !== null ? REQUIRED : refused
  const shown = value === null ? (plain ?? (shows ? (read.data ?? "") : "")) : typed || shows || plain !== null ? value : ""
  const type = (next: string) => {
    if (plain === null && next === "") setEye(null)
    if ((plain === null && next === "") || next === plain || (read.data !== undefined && next === read.data)) return onKeep()
    setTyped(true)
    onType(next)
  }
  return (
    <Field>
      <FieldLabel htmlFor={`${id}-url`}>URL</FieldLabel>
      <InputGroup>
        <InputGroupInput id={`${id}-url`} type="url" className="font-mono" autoComplete="off" value={shown} placeholder={plain === null ? maskedUrl(source) : undefined} readOnly={disabled}
          aria-invalid={error !== null || undefined} aria-describedby={error !== null ? `${id}-url-error` : undefined} onChange={(e) => type(e.target.value)} />
        {plain === null && (value === null || !typed) && (
          <InputGroupAddon align="inline-end">
            <UrlReveal shown={shows} reveal={shows && value === null} read={read} disabled={disabled} onReveal={(on) => setEye(on ? source.revision : null)} />
          </InputGroupAddon>
        )}
      </InputGroup>
      {error !== null && <FieldError id={`${id}-url-error`}>{error}</FieldError>}
    </Field>
  )
}

/** What a source's last read came to: what it holds now and when, and why its reads fail when they do. */
function FetchSummary({ source, counts }: { source: RuleSourceView; counts: { domains: number; ips: number } | null }) {
  const now = useNow()
  const { updatedAt } = source.fetch
  return (
    <p className="text-muted-foreground text-xs/relaxed">
      {updatedAt === null ? "No snapshot yet" : `${counts === null ? "" : `Active: ${counted(counts.domains, "domain")}, ${counted(counts.ips, "IP")} · `}Updated ${ago(updatedAt, now)}`}
      {sourceFailing(source) && <> · <Toned tone="warn" className="whitespace-normal">{whyFailed(source)}</Toned></>}
    </p>
  )
}

/** The split routes a list's rules are in, by name. */
const splitsOf = (list: Pick<RuleListView, "usedBy">, view: View) =>
  view.splitRoutes.filter((sr) => list.usedBy.some((use) => use.kind === "split" && use.split === sr.id))

/** One opening of a rule source's settings: a bundle's or a profile's, or a single URL's, which is its one list's. A Save of it closes. */
export function EditRuleSource({ source, view, list = null, onClose }: { source: RuleSourceView; view: View; list?: RuleListView | null; onClose: () => void }) {
  const id = useId()
  const form = useForm(sourceForm(source))
  const { saved } = useControl(actions.ruleSource(source.id), "save")
  const [opened] = useState(saved)
  useEffect(() => { if (saved !== opened) onClose() })
  const out = form.phase === "out"
  const draft = form.shown
  const refusedAt = (field: keyof SourceDraft) => (form.refusal?.field === field ? fieldWords(form.refusal) : null)
  const nameError = list !== null && nameInUse(view.ruleLists, draft.name, list.id) ? NAME_IN_USE : refusedAt("name")
  const url = checkUrl(draft.url ?? "")
  /* An empty URL keeps what is stored only where the field hid it; one shown whole is the owner's to fill. */
  const urlBad = draft.url !== null && (url.kind === "invalid" || isDeeplink(draft.url) || (url.kind === "empty" && !source.hasHidden))
  const can = form.dirty && !out && form.refusal === null && nameError === null && draft.name.trim() !== "" && !urlBad
  const save = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  const close = () => { form.discard(); onClose() }
  const title = list !== null ? "Edit rule list" : source.holds.kind === "profile" ? "Profile settings" : "Bundle settings"
  const splits = list !== null ? splitsOf(list, view).map((sr) => sr.name) : [...new Set(listsOf(source, view.ruleLists).flatMap((l) => splitsOf(l, view).map((sr) => sr.name)))]
  return (
    <SettingsDialog title={title} description={source.name} held={form.sending && form.way === "save"} onClose={close} className="sm:max-w-lg">
      <div className="flex flex-col gap-4" data-control={actions.ruleSource(source.id).control}>
        {splits.length > 0 && <Quiet className="-mt-2 text-xs/relaxed [overflow-wrap:anywhere]">Used by {listed(splits)}</Quiet>}
        <FieldGroup className="gap-4">
          <NameField id={`${id}-name`} value={draft.name} disabled={out} error={nameError} onChange={(name) => form.edit({ name })} />
          <SourceUrlField id={id} source={source} value={draft.url} disabled={out} refused={refusedAt("url")} onType={(next) => form.edit({ url: next })} onKeep={() => form.edit({}, ["url"])} />
          <RefreshField id={`${id}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />
          <FetchSummary source={source} counts={list === null ? null : { domains: list.domainCount, ips: list.ipCount }} />
        </FieldGroup>
        {form.refusal !== null && form.refusal.field === null && <FieldError>{fieldWords(form.refusal)}</FieldError>}
        {form.unheard && (
          <div className="flex items-center gap-2">
            <NoAnswer />
            <Button size="sm" variant="outline" onClick={form.retry}><RotateCcwIcon />Retry</Button>
          </div>
        )}
        <Actions word="Save" busy={form.way === "save"} held={form.sending && form.way === "save"} can={can} onCancel={close} onPress={save}><Limits /></Actions>
      </div>
    </SettingsDialog>
  )
}

// ───── a stored rule list ─────

/** A stored list's settings as one form. Its text is null until it is read, and what is stored then: an edit of nothing but the name
 * sends no text. Its tags are a bundle list's. */
type ListDraft = { name: string; text: string | null; tags: readonly string[] }

const storedDraft = (list: RuleListView, text: string | null): ListDraft => ({ name: list.name, text, tags: tagsOf(list) })

/** `text` is the list's text as read, with the revision it is of, so a Save of it names that one and not one the page has seen since. */
function listForm(list: RuleListView, text: { text: string; revision: number } | undefined): Form<ListDraft, RuleListInput, RuleListView, ItemWay> {
  const origin = list.origin
  return {
    action: actions.ruleList(list.id),
    way: "save",
    what: list.name,
    blank: storedDraft(list, text?.text ?? null),
    stored: (data) => {
      const stored = (data as View | undefined)?.ruleLists.find((l) => l.id === list.id)
      return stored ? { value: storedDraft(stored, text?.text ?? null), revision: stored.revision } : null
    },
    pinRevision: text?.revision ?? list.revision,
    body: (shown) => {
      const name = shown.name.trim()
      if (origin.kind === "manual") return { name, origin: { kind: "manual", text: shown.text === (text?.text ?? null) ? null : shown.text } }
      /* What a list picks is the whole of it, so a Save of its name sends it again. */
      const pick = origin.pick.kind === "tags" ? { kind: "tags" as const, tags: tagKeys(shown.tags) } : origin.pick
      return { name, origin: { kind: "from", sourceId: origin.sourceId, pick } }
    },
    print: (field, value) => {
      switch (field) {
        case "text": return null
        case "name": return `Name ${value as string}`
        case "tags": return `Tags ${(value as readonly string[]).join(", ")}`
      }
    },
    shows: () => true,
    fieldOf: (reason, changed) => (reason === "nameTaken" || reason === "nameMissing" ? "name" : reason === "missingTag" || reason === "badSelection" ? "tags"
      : changed.size === 1 ? [...changed][0] : origin.kind === "manual" ? "text" : "tags"),
    resentWhy: "changed since this Save",
  }
}

/** Where a picked list comes from, under its fields: its source, its bucket, and when its entries last changed. */
function FromLine({ list, source }: { list: RuleListView; source: RuleSourceView }) {
  const now = useNow()
  const bucket = bucketOf(list)
  const updatedAt = list.state?.updatedAt ?? null
  return <Quiet className="text-xs/relaxed">{["From " + source.name, bucket && bucketLabel(bucket), updatedAt && `Updated ${ago(updatedAt, now)}`].filter(Boolean).join(" · ")}</Quiet>
}

/** The split routes a list is in, each a link to it, joined as words are. */
function SplitLinks({ list, view }: { list: RuleListView; view: View }) {
  const splits = splitsOf(list, view)
  if (splits.length === 0) return <>its split routes</>
  return (
    <>
      {splits.map((sr, i) => (
        <span key={sr.id}>
          {i > 0 && (i === splits.length - 1 ? " and " : ", ")}
          <Link to={splitRouteAt(sr.id)} state={{ inApp: true }} className="text-foreground underline underline-offset-4">{sr.name}</Link>
        </span>
      ))}
    </>
  )
}

/** An amber notice in a dialog, its icon beside its words. */
const Notice = ({ children }: { children: ReactNode }) => (
  <div role="note" className="border-warning/35 bg-warning/10 text-foreground flex items-start gap-2 rounded-md border px-3 py-2 text-xs/relaxed">
    <AlertTriangleIcon aria-hidden className="text-warning mt-0.5 size-3.5 shrink-0" />
    <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
  </div>
)

/** A bundle list's tags as stored, those its bundle lacks marked, with Change tags, and Remove missing while others remain. */
function StoredTags({ id, tags, missing, disabled, onChange, onRemoveMissing }: {
  id: string; tags: readonly string[]; missing: readonly string[]; disabled: boolean; onChange: () => void; onRemoveMissing: (() => void) | null
}) {
  return (
    <Field>
      <div className="flex items-baseline justify-between gap-2">
        <FieldLabel id={`${id}-label`}>Tags</FieldLabel>
        <span className="flex items-center gap-1.5">
          {onRemoveMissing && <Button size="sm" variant="ghost" disabled={disabled} onClick={onRemoveMissing}>Remove missing {missing.length === 1 ? "tag" : "tags"}</Button>}
          <Button size="sm" variant="outline" disabled={disabled} onClick={onChange}>Change tags</Button>
        </span>
      </div>
      <ul aria-labelledby={`${id}-label`} className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
        {tags.map((tag) => {
          const gone = missing.includes(tag)
          return (
            <li key={tag} data-missing={gone || undefined} title={gone ? "Not in the bundle" : undefined}
              className={cn("inline-flex h-6 max-w-full items-center gap-1 rounded-md border px-2 font-mono text-xs", gone ? "border-warning/35 bg-warning/10 text-warning" : "bg-secondary text-secondary-foreground border-transparent")}>
              {gone && <AlertTriangleIcon aria-hidden className="size-3 shrink-0" />}<span className="truncate">{tag}</span>
            </li>
          )
        })}
      </ul>
    </Field>
  )
}

/** One opening of a stored list's settings, from Rule lists or a split route's rule, which a Save of it closes. Pasted text edits its
 * entries, `focusEntries` putting the caret after them; a bundle's list its tags; a profile's list its name alone. A single URL's list
 * is its source's settings. */
export function EditRuleList({ list, view, focusEntries = false, onClose }: { list: RuleListView; view: View; focusEntries?: boolean; onClose: () => void }) {
  const source = sourceOf(list, view.ruleSources)
  if (source !== null && source.holds.kind === "single") return <EditRuleSource source={source} view={view} list={list} onClose={onClose} />
  return <EditPicked list={list} source={source} view={view} focusEntries={focusEntries} onClose={onClose} />
}

function EditPicked({ list, source, view, focusEntries, onClose }: { list: RuleListView; source: RuleSourceView | null; view: View; focusEntries: boolean; onClose: () => void }) {
  const id = useId()
  const manual = list.origin.kind === "manual"
  const textRead = useRuleListText(list.id, list.revision, manual)
  /* The text last read stands while a newer one is, so a conflict's read empties no field. */
  const [text, setText] = useState(textRead.data)
  if (textRead.data !== undefined && textRead.data !== text) setText(textRead.data)
  const form = useForm(listForm(list, text))
  const { saved } = useControl(actions.ruleList(list.id), "save")
  const [opened] = useState(saved)
  useEffect(() => { if (saved !== opened) onClose() })
  const out = form.phase === "out"
  const draft = form.shown
  const set = (patch: Partial<ListDraft>) => form.edit(patch)
  const refusedAt = (field: keyof ListDraft) => (form.refusal?.field === field ? fieldWords(form.refusal) : null)
  const nameError = nameInUse(view.ruleLists, draft.name, list.id) ? NAME_IN_USE : refusedAt("name")
  const tagged = list.origin.kind === "from" && list.origin.pick.kind === "tags"
  /* Change tags reads the bundle by its source's id, so its URL never reaches the page this way. */
  const [changing, setChanging] = useState(false)
  const { inspection, retry } = useInspection(changing && source !== null ? { sourceId: source.id } : null, (found) => {
    if (found.kind !== "inspection") return
    const kept = keptTags(draft.tags, found)
    if (kept !== draft.tags) set({ tags: kept })
  })
  const bundle = bundleOf(inspection)
  const missing = (list.state?.missingTags ?? []).filter((t) => draft.tags.includes(t))
  const entries = draft.text === null ? null : countEntries(draft.text)
  const can = form.dirty && !out && form.refusal === null && nameError === null && draft.name.trim() !== "" && entries !== 0
    && (!tagged || (draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS && inspection.kind !== "running"))
  const save = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  const close = () => { form.discard(); onClose() }
  const failed: FailedRead | null = text === undefined && textRead.isError ? { error: textRead.error, retry: () => void textRead.refetch(), retrying: textRead.isFetching } : null
  const splits = splitsOf(list, view).map((sr) => sr.name)
  const textError = refusedAt("text")
  const tagsError = refusedAt("tags")
  const snapshot = list.state?.updatedAt ? day(list.state.updatedAt) : null
  const entriesField = useRef<HTMLTextAreaElement>(null)
  const placed = useRef(false)
  useEffect(() => {
    const box = entriesField.current
    if (!focusEntries || placed.current || box === null) return
    placed.current = true
    box.focus()
    box.setSelectionRange(box.value.length, box.value.length)
    box.scrollTop = box.scrollHeight
  })
  return (
    <SettingsDialog title="Edit rule list" description={list.name} held={form.sending && form.way === "save"} onClose={close} className="sm:max-w-lg">
      <div className="flex flex-col gap-4" data-control={actions.ruleList(list.id).control}>
        {splits.length > 0 && <Quiet className="-mt-2 text-xs/relaxed [overflow-wrap:anywhere]">Used by {listed(splits)}{(manual || tagged) && " · Saving reconnects active connections"}</Quiet>}
        {list.state?.removedUpstream && source !== null && (
          <Notice>{source.name} no longer has this list.{snapshot && ` Still matching the ${snapshot} snapshot.`} Remove it from <SplitLinks list={list} view={view} /> to delete it.</Notice>
        )}
        {tagged && missing.length > 0 && source !== null && (
          <Notice>{missing.length === 1 ? `Tag ${missing[0]} is` : `Tags ${missing.join(", ")} are`} no longer in {source.name}.{snapshot && ` Still matching the ${snapshot} snapshot.`}</Notice>
        )}
        <FieldGroup className="gap-4">
          <NameField id={`${id}-name`} value={draft.name} disabled={out} autoFocus={!focusEntries} error={nameError} onChange={(name) => set({ name })} />
          {manual && (
            <Field>
              <div className="flex items-baseline justify-between gap-2">
                <FieldLabel htmlFor={`${id}-text`}>Entries</FieldLabel>
                {entries !== null && entries > 0 && <Quiet className="text-xs tabular-nums">{counted(entries, "entry", "entries")}</Quiet>}
              </div>
              {failed ? <ReadFailed {...failed} place="row" />
                : draft.text === null ? <span role="status" aria-label="Loading entries…"><Skeleton className="h-32 w-full rounded-md" /></span> : (
                  <InputGroup className="relative">
                    <InputGroupTextarea ref={entriesField} id={`${id}-text`} className="read-only:text-muted-foreground max-h-72 min-h-32 font-mono" value={draft.text} spellCheck={false} readOnly={out}
                      aria-invalid={textError !== null || undefined} aria-describedby={textError !== null ? `${id}-text-error` : undefined} onChange={(e) => set({ text: e.target.value })} />
                  </InputGroup>
                )}
              {textError !== null ? <FieldError id={`${id}-text-error`}>{textError}</FieldError>
                : <Quiet className="text-xs">One domain (matches subdomains) or IPv4 CIDR per line</Quiet>}
            </Field>
          )}
          {tagged && (changing ? (
            <Field>
              {bundle !== null ? <TagPicker id={`${id}-tags`} bundle={bundle} picked={draft.tags} disabled={out} onChange={(tags) => set({ tags })} /> : <InspectStatus inspection={inspection} onRetry={retry} />}
              {tagsError !== null && <FieldError>{tagsError}</FieldError>}
            </Field>
          ) : (
            <>
              <StoredTags id={`${id}-tags`} tags={draft.tags} missing={missing} disabled={out} onChange={() => setChanging(true)}
                onRemoveMissing={missing.length > 0 && missing.length < draft.tags.length ? () => set({ tags: draft.tags.filter((t) => !missing.includes(t)) }) : null} />
              {tagsError !== null && <FieldError>{tagsError}</FieldError>}
            </>
          ))}
          {source !== null && <FromLine list={list} source={source} />}
        </FieldGroup>
        {form.unheard && (
          <div className="flex items-center gap-2">
            <NoAnswer />
            <Button size="sm" variant="outline" onClick={form.retry}><RotateCcwIcon />Retry</Button>
          </div>
        )}
        <Actions word="Save" busy={form.way === "save"} held={form.sending && form.way === "save"} can={can} onCancel={close} onPress={save}><Limits /></Actions>
      </div>
    </SettingsDialog>
  )
}
