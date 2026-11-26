import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { InfoIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Fact } from "@/components/card"
import { bundleOf, InspectStatus, TagPicker, useInspection, type InspectTarget, type Inspection } from "@/components/tag-picker"
import { ReadFailed, type FailedRead } from "@/components/page"
import { checkUrl, NoAnswer, RefreshField, SettingsDialog, TextMark, UrlReveal, type Refresh } from "@/components/source-details"
import { Quiet, Toned } from "@/components/status"
import { actions, type ItemWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, counted, DEFAULT_REFRESH, listFailureWords, refreshWords } from "@/lib/format"
import { useRuleListText, useRuleListUrl, useView } from "@/lib/queries"
import { MAX_SELECTED_TAGS, type RuleListBundle, type RuleListId, type RuleListInput, type RuleListView, type View } from "@/lib/schema"
import { countEntries, readRuleText } from "@/lib/rule-text"
import { keptTags, looksLikeBundle, selectionOf, suggestedName } from "@/lib/rule-tags"
import { listed } from "@/lib/slots"
import { refusalWords, type REFUSAL_WORDS } from "@/lib/troubles"
import { noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Form, Refusal } from "@/lib/write"

const NAME_IN_USE = "Name in use"
const PLACEHOLDER = "https://…\nexample.com\n1.1.1.1/32"

const nameInUse = (lists: readonly RuleListView[], name: string, self: RuleListId | null) =>
  name.trim() !== "" && lists.some((l) => l.id !== self && l.name.trim().toLowerCase() === name.trim().toLowerCase())

/** What a refusal says under its field: a name that is another list's as the page says it. */
const fieldWords = (refusal: Refusal) => (refusal.reason === "nameTaken" ? NAME_IN_USE : refusalWords(refusal))

/** How often a list is fetched, as a number always: a rule list has no provider's interval to follow. */
const everyOf = ({ seconds, paused }: Refresh): Refresh => ({ seconds: seconds || DEFAULT_REFRESH, paused })

/** Supported rule-list formats and per-list limits. */
const Limits = () => (
  <Fact lines={[
    { name: "Limit", words: "250,000 entries" },
    { name: "Formats", words: "Plain, Clash/Mihomo YAML or .mrs, Surge, AdGuard, hosts, sing-box JSON or .srs" },
    { name: "Bundles", words: `geosite.dat, geoip.dat: pick up to ${MAX_SELECTED_TAGS} tags` },
  ]} className="text-muted-foreground hover:text-foreground -my-1.5 w-fit flex-row items-center gap-1">
    <InfoIcon aria-hidden className="text-muted-foreground/70 size-3.5 shrink-0" />
    <span>Format &amp; limits</span>
  </Fact>
)

function NameField({ id, value, disabled, autoFocus = false, error, onChange }: { id: string; value: string; disabled: boolean; autoFocus?: boolean; error: string | null; onChange: (name: string) => void }) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>Name</FieldLabel>
      <Input id={id} autoFocus={autoFocus} className="read-only:text-muted-foreground" value={value} readOnly={disabled} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? `${id}-error` : undefined}
        onChange={(e) => onChange(e.target.value)} />
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

/** A dialog's last line. `busy`: its own write is out. `held`: no press closes it. */
function Actions({ word, busy, held, can, onCancel, onPress, children }: { word: string; busy: boolean; held: boolean; can: boolean; onCancel: () => void; onPress: () => void; children?: ReactNode }) {
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="mr-auto flex min-w-0 items-center">{children}</span>
      <Button variant="outline" disabled={held} onClick={onCancel}>Cancel</Button>
      <Button disabled={!can} aria-busy={busy || undefined} onClick={onPress}>{busy && <Spinner role={undefined} aria-label={undefined} aria-hidden />}{word}</Button>
    </div>
  )
}

/** The reasons a write is refused for over its tags, shown under them. */
const TAG_REASONS = ["selectionRequired", "selectionNotSupported", "missingTag", "badSelection"]

/** A bundle's tags under a list's URL: its inspection while it runs or failed, the picker once read, and a refusal of the tags. */
function Tags({ id, inspection, bundle, picked, disabled, error, onRetry, onPick }: {
  id: string; inspection: Inspection; bundle: RuleListBundle | null; picked: readonly string[]; disabled: boolean; error: string | null; onRetry: () => void; onPick: (picked: string[]) => void
}) {
  if (bundle === null && inspection.kind !== "running" && inspection.kind !== "failed" && error === null) return null
  return (
    <Field>
      {bundle !== null ? <TagPicker id={id} bundle={bundle} picked={picked} disabled={disabled} onChange={onPick} /> : <InspectStatus inspection={inspection} onRetry={onRetry} />}
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

// ───── Add rule list ─────

/** `tags` are the keys of the tags picked of the URL's bundle, none for a URL that holds one list. */
type AddDraft = { name: string; text: string; refresh: Refresh; tags: readonly string[] }
const BLANK_ADD: AddDraft = { name: "", text: "", refresh: { seconds: DEFAULT_REFRESH, paused: false }, tags: [] }

/** The field each of the daemon's refusals of an add is about. */
const ADD_FIELDS: Partial<Record<keyof typeof REFUSAL_WORDS, keyof AddDraft>> = {
  nameMissing: "name", nameTaken: "name", badRefresh: "refresh",
  textMissing: "text", urlMissing: "text", notHttps: "text", badRuleEntry: "text", noUsableEntries: "text", tooManyEntries: "text", tooLarge: "text", unsupportedFormat: "text", fetchFailed: "text",
  budgetExceeded: "text", selectionRequired: "tags", selectionNotSupported: "tags", missingTag: "tags", badSelection: "tags",
}

function addBody({ name, text, refresh, tags }: AddDraft): RuleListInput {
  const typed = readRuleText(text)
  return {
    name: name.trim(),
    origin: typed.kind === "url" ? { kind: "remote", url: typed.url, refreshEverySeconds: refresh.seconds, paused: refresh.paused, selection: selectionOf(tags) } : { kind: "manual", text },
  }
}

/** The URL a draft's text is, or null for pasted entries. */
const urlOf = (text: string) => {
  const typed = readRuleText(text)
  return typed.kind === "url" ? typed.url : null
}

/** A Name the owner hasn't typed follows the tags picked: `auto` is the one the page last put there. */
function useSuggestedName(name: string): { patch: (tags: readonly string[]) => { name?: string } } {
  const [auto, setAuto] = useState("")
  return {
    patch: (tags) => {
      if (name.trim() !== "" && name !== auto) return {}
      const next = suggestedName(tags)
      setAuto(next)
      return { name: next }
    },
  }
}

/** One opening of Add rule list, as Add source's: its control is the opening's own, and an Add of what the add with no answer sent is
 * that add. Once the view has the list its last Add made it says so, `onAdded`, and closes. */
export function AddRuleList({ opening, onAdded, onClose }: { opening: string; onAdded?: (id: RuleListId) => void; onClose: () => void }) {
  const view = useView().data
  const lists = view?.ruleLists ?? []
  const form = useForm<AddDraft, RuleListInput, RuleListView>({
    action: actions.addRuleList(opening), what: "Rule list", blank: BLANK_ADD,
    stored: () => null, body: addBody, print: () => null, shows: () => true, fieldOf: (reason) => ADD_FIELDS[reason as keyof typeof REFUSAL_WORDS],
  })
  const out = form.phase === "out"
  const draft = form.shown
  const typed = readRuleText(draft.text)
  const url = typed.kind === "url" ? typed.url : null
  /* A URL whose file is a bundle is read at once; any other is read once the daemon says it holds one. */
  const [asked, setAsked] = useState<string | null>(null)
  if (form.refusal?.reason === "selectionRequired" && url !== null && asked !== url) setAsked(url)
  const target: InspectTarget | null = url !== null && (looksLikeBundle(url) || asked === url) ? { url } : null
  const named = useSuggestedName(draft.name)
  const pick = (tags: readonly string[]) => form.edit({ tags, ...named.patch(tags) })
  /* A read keeps no pick its bundle doesn't hold. */
  const { inspection, retry } = useInspection(target, (found) => {
    const kept = keptTags(draft.tags, found)
    if (kept !== draft.tags) pick(kept)
  })
  const bundle = bundleOf(inspection)
  const added = out || form.made === null ? undefined : lists.find((l) => l.id === form.made)?.id
  useEffect(() => {
    if (added === undefined) return
    onAdded?.(added)
    onClose()
  })
  const refusedAt = (...fields: (string | null)[]) => (form.refusal && fields.includes(form.refusal.field) ? fieldWords(form.refusal) : null)
  const nameError = nameInUse(lists, draft.name, null) ? NAME_IN_USE : refusedAt("name")
  const textError = typed.kind === "refused" ? typed.reason : refusedAt("text", null)
  const tagsError = refusedAt("tags")
  /* While its read is out, a URL's tags aren't known, so no Add goes without them. */
  const tagsReady = inspection.kind !== "running" && (bundle === null || (draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS))
  const can = !out && form.refusal === null && nameError === null && draft.name.trim() !== "" && (typed.kind === "url" ? tagsReady : typed.kind === "pasted")
  const field = useRef<HTMLTextAreaElement>(null)
  const unanswered = noAnswer(form.phase)
  useEffect(() => { if (unanswered) field.current?.focus() }, [unanswered])
  const f = `add-rule-list-${opening}`
  const close = () => { form.discard(); onClose() }
  return (
    <SettingsDialog title="Add rule list" description="A URL, or domains and IPs pasted as text" held={out} onClose={close} className="sm:max-w-lg">
      <div className="flex flex-col gap-4" data-control={actions.addRuleList(opening).control}>
        <FieldGroup className="gap-4">
          <NameField id={`${f}-name`} autoFocus value={draft.name} disabled={out} error={nameError} onChange={(name) => form.edit({ name })} />
          <Field>
            <FieldLabel htmlFor={`${f}-text`}>URL or entries</FieldLabel>
            <InputGroup className="relative">
              <InputGroupTextarea ref={field} id={`${f}-text`} className="read-only:text-muted-foreground max-h-48 min-h-20 pr-10 font-mono" value={draft.text} placeholder={PLACEHOLDER} spellCheck={false} readOnly={out}
                aria-invalid={textError !== null || undefined} aria-describedby={textError !== null ? `${f}-text-error` : unanswered ? `${f}-no-answer` : undefined}
                onChange={(e) => form.edit(urlOf(e.target.value) === url ? { text: e.target.value } : { text: e.target.value, tags: [] })} />
              {typed.kind === "url" ? <TextMark kind="url" label="URL" /> : typed.kind === "pasted" ? <TextMark kind="pasted" label={counted(typed.entries, "entry", "entries")} count={typed.entries} /> : null}
            </InputGroup>
            {textError !== null ? <FieldError id={`${f}-text-error`}>{textError}</FieldError>
              : unanswered ? <NoAnswer id={`${f}-no-answer`} />
              : <Quiet className="text-xs">Paste an HTTPS URL, or one domain or IPv4 CIDR per line</Quiet>}
          </Field>
          {url !== null && <Tags id={`${f}-tags`} inspection={inspection} bundle={bundle} picked={draft.tags} disabled={out} error={tagsError} onRetry={retry} onPick={pick} />}
          {typed.kind === "url" && <RefreshField id={`${f}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />}
        </FieldGroup>
        <Actions word="Add" busy={out} held={out} can={can} onCancel={close} onPress={() => { if (can) form.press() }}><Limits /></Actions>
      </div>
    </SettingsDialog>
  )
}

// ───── a stored rule list ─────

/** A stored list's settings as one form. Its URL is null while it keeps what is stored, unseen. Its text is null until it is read, and
 * what is stored then: an edit of nothing but the name sends neither. */
type ListDraft = { name: string; url: string | null; text: string | null; refresh: Refresh; tags: readonly string[] }

const storedTags = (list: RuleListView) => (list.origin.kind === "remote" ? (list.origin.selection?.tags ?? []) : [])

const storedDraft = (list: RuleListView, text: string | null): ListDraft => ({
  name: list.name, url: null, text,
  refresh: list.origin.kind === "remote" ? { seconds: list.origin.refreshEverySeconds, paused: list.origin.paused } : BLANK_ADD.refresh,
  tags: storedTags(list),
})

/** A conflict names each touched field that moved; a URL and pasted text are never printed. */
function printList(field: keyof ListDraft, value: ListDraft[keyof ListDraft]): string | null {
  switch (field) {
    case "url": case "text": return null
    case "name": return `Name ${value as string}`
    case "refresh": { const { seconds, paused } = value as Refresh; return `Refresh ${paused ? "off" : refreshWords(seconds)}` }
    case "tags": { const tags = value as readonly string[]; return tags.length === 0 ? "No tags" : `Tags ${tags.join(", ")}` }
  }
}

/** `text` is the list's text as read, with the revision it is of, so a Save of it names that one and not one the page has seen since. */
function listForm(list: RuleListView, text: { text: string; revision: number } | undefined): Form<ListDraft, RuleListInput, RuleListView, ItemWay> {
  const kind = list.origin.kind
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
      if (kind === "manual") return { name, origin: { kind, text: shown.text === (text?.text ?? null) ? null : shown.text } }
      const url = checkUrl(shown.url ?? "")
      /* The selection is the whole of it: a Save that keeps the tags sends them again. */
      return { name, origin: { kind, url: url.kind === "ok" ? url.url : null, refreshEverySeconds: shown.refresh.seconds, paused: shown.refresh.paused, selection: selectionOf(shown.tags) } }
    },
    print: printList,
    shows: () => true,
    fieldOf: (reason, changed) => (reason === "nameTaken" || reason === "nameMissing" ? "name" : reason === "badRefresh" ? "refresh" : TAG_REASONS.includes(reason) ? "tags"
      : changed.size === 1 ? [...changed][0] : kind === "manual" ? "text" : "url"),
    resentWhy: "changed since this Save",
  }
}

/** The tags a stored list picks, before they are read again to change: none, for a list whose URL came to hold a bundle. */
function PickedTags({ id, tags, disabled, onChange }: { id: string; tags: readonly string[]; disabled: boolean; onChange: () => void }) {
  return (
    <Field>
      <div className="flex items-baseline justify-between gap-2">
        <FieldLabel id={`${id}-label`}>Tags</FieldLabel>
        <Button size="sm" variant="outline" disabled={disabled} onClick={onChange}>{tags.length === 0 ? "Pick tags" : "Change tags"}</Button>
      </div>
      {tags.length === 0 ? <Quiet className="text-xs">This URL now holds tagged lists</Quiet> : (
        <ul aria-labelledby={`${id}-label`} className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
          {tags.map((tag) => <li key={tag} className="bg-secondary text-secondary-foreground inline-flex h-6 max-w-full items-center rounded-md px-2 font-mono text-xs"><span className="truncate">{tag}</span></li>)}
        </ul>
      )}
    </Field>
  )
}

/** What a fetched list matches now, whatever its last refresh came to. */
function Snapshot({ list, remote }: { list: RuleListView; remote: Extract<RuleListView["origin"], { kind: "remote" }> }) {
  const now = useNow()
  const { updatedAt, failures, failureCode } = remote.fetch
  return (
    <p className="text-muted-foreground text-xs/relaxed">
      {updatedAt === null ? "No active snapshot yet" : `Active: ${counted(list.domainCount, "domain")}, ${counted(list.ipCount, "IP")} · Updated ${ago(updatedAt, now)}`}
      {failures > 0 && <> · <Toned tone="warn" className="whitespace-normal">{failureCode ? listFailureWords(failureCode) : "Failed"}</Toned></>}
    </p>
  )
}

/** One opening of a stored list's settings, which a Save of it closes. Its draft is of the list as the opening read it, so another
 * writer's change since is a conflict. */
export function EditRuleList({ list, view, onClose }: { list: RuleListView; view: View; onClose: () => void }) {
  const id = useId()
  const remote = list.origin.kind === "remote" ? list.origin : null
  const textRead = useRuleListText(list.id, list.revision, remote === null)
  /* The text last read stands while a newer one is, so a conflict's read empties no field. */
  const [text, setText] = useState(textRead.data)
  if (textRead.data !== undefined && textRead.data !== text) setText(textRead.data)
  const form = useForm(listForm(list, text))
  const { saved } = useControl(actions.ruleList(list.id), "save")
  const [opened] = useState(saved)
  const landed = saved !== opened
  useEffect(() => { if (landed) onClose() })
  const out = form.phase === "out"
  const draft = form.shown
  const set = (patch: Partial<ListDraft>) => form.edit(patch)
  const refusedAt = (field: keyof ListDraft) => (form.refusal?.field === field ? fieldWords(form.refusal) : null)
  const nameError = nameInUse(view.ruleLists, draft.name, list.id) ? NAME_IN_USE : refusedAt("name")
  const [eye, setEye] = useState<number | null>(null)
  const [typed, setTyped] = useState(false)
  const shows = eye === list.revision && !out
  const urlRead = useRuleListUrl(list.id, list.revision, remote !== null && shows && draft.url === null)
  const url = checkUrl(draft.url ?? "")
  const urlError = url.kind === "invalid" ? url.reason : refusedAt("url")
  const shownUrl = draft.url === null ? (shows ? (urlRead.data ?? "") : "") : typed || shows ? draft.url : ""
  /* Emptied, the stored URL is kept and masked again, with its tags as stored, whatever another writer stores there since; put back
   * as the eye showed it, it is kept too. A new URL picks no tags until its own are read. */
  const typeUrl = (value: string) => {
    if (value === "") setEye(null)
    if (value === "" || (urlRead.data !== undefined && value === urlRead.data)) return form.edit({ url: null }, ["tags"])
    setTyped(true)
    set({ url: value, tags: [] })
  }
  /* The tags are read of a new URL whose file is a bundle, of one the daemon says holds one, or on Change tags; the stored URL is
   * read by the list's id, so it never reaches the page this way. */
  const newUrl = draft.url !== null && url.kind === "ok" ? url.url : null
  const [changing, setChanging] = useState(false)
  if (form.refusal?.reason === "selectionRequired" && !changing) setChanging(true)
  const target: InspectTarget | null = remote === null ? null
    : newUrl !== null ? (changing || looksLikeBundle(newUrl) ? { url: newUrl } : null)
    : changing ? { listId: list.id } : null
  /* A read keeps no pick its bundle doesn't hold, so a stored URL that now holds one list drops its tags. */
  const { inspection, retry } = useInspection(target, (found) => {
    const kept = keptTags(draft.tags, found)
    if (kept !== draft.tags) set({ tags: kept })
  })
  const bundle = bundleOf(inspection)
  const single = inspection.kind === "read" && inspection.found.format === "single"
  const picks = bundle !== null || (!single && draft.url === null && storedTags(list).length > 0)
  /* A stored URL that came to hold a bundle has no tags to keep: they are picked here, not typed again with the URL. */
  const unpicked = draft.url === null && draft.tags.length === 0 && remote?.fetch.failureCode === "selection_required"
  const tagsError = refusedAt("tags")
  const entries = draft.text === null ? null : countEntries(draft.text)
  const can = form.dirty && !out && form.refusal === null && nameError === null && draft.name.trim() !== "" && url.kind !== "invalid" && entries !== 0
    && inspection.kind !== "running" && (!picks || (draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS))
  /* With no edit since a Save got no answer, Save is that Save's Retry. */
  const save = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  const close = () => { form.discard(); onClose() }
  const failed: FailedRead | null = text === undefined && textRead.isError ? { error: textRead.error, retry: () => void textRead.refetch(), retrying: textRead.isFetching } : null
  const usedBy = [...new Set(list.usedBy.flatMap((use) => (use.kind === "split" ? view.splitRoutes.filter((sr) => sr.id === use.split).map((sr) => sr.name) : [])))]
  const textError = refusedAt("text")
  return (
    <SettingsDialog title="Edit rule list" description={list.name} held={form.sending && form.way === "save"} onClose={close} className="sm:max-w-lg">
      <div className="flex flex-col gap-4" data-control={actions.ruleList(list.id).control}>
        {usedBy.length > 0 && <Quiet className="-mt-2 text-xs/relaxed [overflow-wrap:anywhere]">Used by {listed(usedBy)}{remote === null && " · Saving reconnects active connections"}</Quiet>}
        <FieldGroup className="gap-4">
          <NameField id={`${id}-name`} value={draft.name} disabled={out} error={nameError} onChange={(name) => set({ name })} />
          {remote && (
            <>
              <Field>
                <FieldLabel htmlFor={`${id}-url`}>URL</FieldLabel>
                <InputGroup>
                  <InputGroupInput id={`${id}-url`} type="url" className="font-mono" autoComplete="off" value={shownUrl} placeholder="••••••••••••••••" readOnly={out}
                    aria-invalid={urlError !== null || undefined} aria-describedby={urlError !== null ? `${id}-url-error` : undefined} onChange={(e) => typeUrl(e.target.value)} />
                  {(draft.url === null || !typed) && (
                    <InputGroupAddon align="inline-end">
                      <UrlReveal shown={shows} reveal={shows && draft.url === null} read={urlRead} disabled={out} onReveal={(on) => setEye(on ? list.revision : null)} />
                    </InputGroupAddon>
                  )}
                </InputGroup>
                {urlError !== null && <FieldError id={`${id}-url-error`}>{urlError}</FieldError>}
              </Field>
              {target !== null || tagsError !== null ? <Tags id={`${id}-tags`} inspection={inspection} bundle={bundle} picked={draft.tags} disabled={out} error={tagsError} onRetry={retry} onPick={(tags) => set({ tags })} />
                : (draft.tags.length > 0 || unpicked) && <PickedTags id={`${id}-tags`} tags={draft.tags} disabled={out} onChange={() => setChanging(true)} />}
              {single && <Quiet className="text-xs">{draft.url === null && storedTags(list).length > 0 ? "This URL is now a single list" : "This URL holds one list, so it has no tags to pick"}</Quiet>}
              <RefreshField id={`${id}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => set({ refresh: everyOf(refresh) })} />
              <Snapshot list={list} remote={remote} />
            </>
          )}
          {remote === null && (
            <Field>
              <div className="flex items-baseline justify-between gap-2">
                <FieldLabel htmlFor={`${id}-text`}>Entries</FieldLabel>
                {entries !== null && entries > 0 && <Quiet className="text-xs tabular-nums">{counted(entries, "entry", "entries")}</Quiet>}
              </div>
              {failed ? <ReadFailed {...failed} place="row" />
                : draft.text === null ? <span role="status" aria-label="Loading entries…"><Skeleton className="h-32 w-full rounded-md" /></span> : (
                  <InputGroup className="relative">
                    <InputGroupTextarea id={`${id}-text`} className="read-only:text-muted-foreground max-h-72 min-h-32 font-mono" value={draft.text} spellCheck={false} readOnly={out}
                      aria-invalid={textError !== null || undefined} aria-describedby={textError !== null ? `${id}-text-error` : undefined} onChange={(e) => set({ text: e.target.value })} />
                  </InputGroup>
                )}
              {textError !== null ? <FieldError id={`${id}-text-error`}>{textError}</FieldError>
                : <Quiet className="text-xs">One domain (matches subdomains) or IPv4 CIDR per line</Quiet>}
            </Field>
          )}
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
