/* Rulesets' dialogs and the writes it shares: Add (pasted text, or a feed's URL read before it is added), a pasted list's Edit
 * (its name and text), a feed's Settings (its name, URL and schedule), and a feed's Refresh. Each dialog is one opening of a `FormDialog`: its draft stays
 * in it, its Save closes it as it lands.
 *
 * Slots: the fields; the status line under the one box of Add, which says what it read; the Save's no answer with its Retry; the foot:
 * Formats & limits, then Cancel and Save.
 * Variant predicate: Add's name and refresh follow what is typed: pasted text takes a name, a URL a name and its refresh once read; a
 * URL another feed reads already offers to open it.
 * Worst-case fit: 2xl wide at most and the screen less 2rem tall; a status line's failure wraps; on a phone the foot's buttons go under
 * its facts. */
import { useEffect, useId, useRef, useState, type Ref } from "react"
import { ChevronRightIcon, InfoIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Fact } from "@/components/card"
import { DraftActions, NoAnswer, NoAnswerRetry, RetryButton } from "@/components/commit"
import { FormDialog } from "@/components/form-dialog"
import { NAME_REFUSALS } from "@/components/name-edit"
import { failureOf, ReadFailed, useRead } from "@/components/page"
import { checkUrl, RefreshField, TextMark, UrlReveal, type Refresh } from "@/components/source-details"
import { asked, type Asked } from "@/components/source-heading"
import { Quiet, Toned } from "@/components/status"
import { actions, api, ApiError, errorWords, type ItemWay } from "@/lib/api"
import { counted, DEFAULT_REFRESH, refreshWords } from "@/lib/format"
import { fitName, listNameTaken, maskedUrl, nameTooLong, subscriptionHosts, urlName } from "@/lib/lists"
import { listTextRead, useListUrl } from "@/lib/queries"
import { countEntries, DEEPLINK_WORDS, isDeeplink, pastedName, readRuleText } from "@/lib/rule-text"
import { MAX_NAME_LENGTH, type FeedView, type ListId, type ListInspection, type ListRead, type MatchSourceInput, type MatchSourceView, type View } from "@/lib/schema"
import { NAME_IN_USE, NAME_TOO_LONG, REQUIRED, refusalWords, type REFUSAL_WORDS } from "@/lib/troubles"
import { isPending, noAnswer, useControl, useControls, useForm } from "@/lib/use-write"
import type { Action, Form } from "@/lib/write"
import { cn } from "@/lib/utils"

/** How often a feed is read, as a number always: a feed has no provider's interval to follow. */
const everyOf = ({ seconds, paused }: Refresh): Refresh => ({ seconds: seconds || DEFAULT_REFRESH, paused })

/** The write a dialog's Save presses: its Retry while the last had no answer and nothing changed since, else a new Save. */
const saveOf = (form: { retries: boolean; retry: () => void; press: () => void }, can: boolean) => () => {
  if (!can) return
  if (form.retries) form.retry()
  else form.press()
}

/** Formats and limits, as Add says them; a pasted list's editor, `manual`, says only what pasted entries take. */
const Limits = ({ manual = false }: { manual?: boolean }) => (
  <Fact label="Formats & limits" lines={manual ? [
    { name: "Limit", words: "250,000 entries per list" },
    { name: "Format", words: "One domain (matches subdomains) or IPv4 CIDR per line" },
  ] : [
    { name: "Limit", words: "250,000 entries per list" },
    { name: "Formats", words: "Plain, Clash/Mihomo YAML or .mrs, Surge, AdGuard, hosts, sing-box JSON or .srs" },
    { name: "Bundles", words: "geosite.dat, geoip.dat: one feed; a route loads each tag it refers to" },
    { name: "Profiles", words: "Happ or INCY routing profile JSON: one feed of its cells, refreshed together" },
  ]} className="text-muted-foreground hover:text-foreground -my-1.5 w-fit flex-row items-center gap-1">
    <InfoIcon aria-hidden className="text-muted-foreground/70 size-3.5 shrink-0" />
    <span>Formats &amp; limits</span>
  </Fact>
)

function NameField({ id, value, disabled, error, onChange, inputRef }: {
  id: string; value: string; disabled: boolean; error: string | null; onChange: (name: string) => void; inputRef?: Ref<HTMLInputElement>
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>Name</FieldLabel>
      <Input ref={inputRef} id={id} className="read-only:text-muted-foreground" maxLength={MAX_NAME_LENGTH} value={value} readOnly={disabled} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? `${id}-error` : undefined}
        onChange={(e) => onChange(e.target.value)} />
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

/* ───── a feed's refresh ───── */

/** A feed's Refresh, shared by its row, its inspector's header and its trouble's Retry now, so every one shows the one write: running
 * from the press until the daemon has read it since. */
export function useListRefresh(feed: FeedView) {
  const controls = useControls()
  const action = actions.refreshList(feed.id)
  const write = controls.shown(action)
  const [note, setNote] = useState<Asked | null>(null)
  const next = asked(note, { ...write, way: null }, feed.fetch.checkedAt)
  if (next !== note) setNote(next)
  return { running: isPending(write.phase) || next?.kind === "ran", go: () => controls.press(action, undefined, { what: feed.name }) }
}

/* ───── what a URL holds ───── */

/** An inspection as Add shows it: none asked, one out, its failure in words, or what the URL holds. A Retry of a failure keeps its
 * words while it runs, so the failure stays up, its Retry spinning. */
type Inspection = { kind: "idle" } | { kind: "running"; retrying: string | null } | { kind: "failed"; words: string } | { kind: "read"; found: ListInspection }

/** A typed URL is read once the typing stops for this long; a URL typed on cancels the read out. */
const SETTLE_MS = 400

/** What `url` holds, read once per run: a run begins with each new URL and each Retry, and a new run aborts the last. */
function useInspection(url: string | null): { inspection: Inspection; retry: () => void } {
  const [run, setRun] = useState(0)
  const [ranFor, setRanFor] = useState(url)
  if (ranFor !== url) {
    setRanFor(url)
    setRun((n) => n + 1)
  }
  const [result, setResult] = useState<{ run: number; inspection: Inspection } | null>(null)
  const [retried, setRetried] = useState<{ run: number; words: string } | null>(null)
  useEffect(() => {
    if (url === null) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      api.inspectList({ url }, controller.signal).then(
        (found) => { if (!controller.signal.aborted) setResult({ run, inspection: { kind: "read", found } }) },
        (error: unknown) => {
          if (!controller.signal.aborted) setResult({ run, inspection: { kind: "failed", words: error instanceof ApiError ? errorWords(error) : "Inspect failed" } })
        },
      )
    }, SETTLE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [url, run])
  const inspection: Inspection = url === null ? { kind: "idle" } : result?.run === run ? result.inspection : { kind: "running", retrying: retried?.run === run ? retried.words : null }
  const retry = () => {
    setRetried(inspection.kind === "failed" ? { run: run + 1, words: inspection.words } : null)
    setRun(run + 1)
  }
  return { inspection, retry }
}

const readOf = (inspection: Inspection): ListRead | null => (inspection.kind === "read" && inspection.found.kind === "inspection" ? inspection.found : null)
const existingOf = (inspection: Inspection) => (inspection.kind === "read" && inspection.found.kind === "existing" ? inspection.found : null)

/** What a read URL holds, in words. */
function readWords(read: ListRead): string {
  switch (read.format) {
    case "single": return `Single list · ${counted(read.entries.domains + read.entries.ips, "entry", "entries")}`
    case "profile": return `Profile · ${read.profile.name.trim() || "Unnamed"} · ${counted(read.profile.buckets.length, "cell")}`
    default: return `${read.format} bundle · ${counted(read.tags.length, "tag")}`
  }
}

/* ───── Add ───── */

/** A new list's draft. A name that is null follows what the page suggests of the text. */
type AddDraft = { name: string | null; text: string; refresh: Refresh }
const BLANK_ADD: AddDraft = { name: null, text: "", refresh: { seconds: DEFAULT_REFRESH, paused: false } }

/** The field each of the daemon's refusals of an add is about. */
const ADD_FIELDS: Partial<Record<keyof typeof REFUSAL_WORDS, keyof AddDraft>> = {
  nameMissing: "name", nameTooLong: "name", nameTaken: "name", badRefresh: "refresh",
  textMissing: "text", urlMissing: "text", notHttps: "text", badRuleEntry: "text", noUsableEntries: "text", tooManyEntries: "text", tooLarge: "text", unsupportedFormat: "text", fetchFailed: "text",
  budgetExceeded: "text", deeplinkNotSupported: "text", duplicateUrl: "text", formatChanged: "text", missingTag: "text",
}

/** Add ruleset: one box takes a URL or pasted entries, read as it is typed. Pasted text is a list of its own; a URL is one feed,
 * whatever it holds: one list, a `.dat` bundle or a routing profile. Once its add lands, the dialog closes and `onAdded` hears what it
 * made; a URL another feed reads already offers that feed, which `onOpenExisting` opens. */
export function AddListDialog({ opening, view, onClose, onAdded, onOpenExisting }: {
  opening: string; view: View; onClose: () => void; onAdded: (made: MatchSourceView) => void; onOpenExisting: (id: ListId) => void
}) {
  const action = actions.addList(opening)
  const adding = useControl(action)
  /* What the toast names the add by, the name as typed, read at the press. */
  const said = { what: "List" }
  const form = useForm<AddDraft, MatchSourceInput, MatchSourceView>({
    action: action as Action<MatchSourceInput, MatchSourceView>,
    get what() { return said.what }, blank: BLANK_ADD,
    stored: () => null, body: (d) => body(d), print: () => null, shows: () => true,
    fieldOf: (reason) => ADD_FIELDS[reason as keyof typeof REFUSAL_WORDS],
    ownsNoAnswer: true,
  })
  const draft = form.shown
  const typed = readRuleText(draft.text)
  const url = typed.kind === "url" ? typed.url : null
  const { inspection, retry } = useInspection(url)
  const read = url === null ? null : readOf(inspection)
  const existing = url === null ? null : existingOf(inspection)
  const hosts = subscriptionHosts(view.sources)
  const suggested = fitName(url === null ? pastedName(draft.text) : read?.format === "profile" && read.profile.name.trim() !== "" ? read.profile.name.trim() : urlName(url, hosts))
  const name = draft.name ?? suggested
  said.what = name.trim() || "List"
  function body(d: AddDraft): MatchSourceInput {
    const named = (d.name ?? suggested).trim()
    if (url === null) return { kind: "manual", name: named, text: d.text }
    return { kind: "feed", name: named, url, refreshEverySeconds: d.refresh.seconds, paused: d.refresh.paused }
  }
  const out = form.phase === "out"

  /* Once this opening's add lands, the dialog closes onto what it made. */
  const [landedBefore] = useState(adding.landings)
  const finished = useRef(false)
  useEffect(() => {
    if (finished.current || adding.landings === landedBefore) return
    finished.current = true
    const made = adding.answer
    form.discard()
    onClose()
    if (made !== null) onAdded(made)
  })

  const refusedAt = (...fields: (string | null)[]) => (form.refusal && fields.includes(form.refusal.field) ? refusalWords(form.refusal) : null)
  const nameError = draft.name !== null && name.trim() === "" ? REQUIRED : nameTooLong(name) ? NAME_TOO_LONG : listNameTaken(name, view.lists) ? NAME_IN_USE : refusedAt("name")
  const textError = typed.kind === "refused" ? typed.reason : refusedAt("text", null)
  const ready = form.refusal === null && name.trim() !== "" && nameError === null && textError === null
    && (typed.kind === "pasted" || (url !== null && read !== null))
  const can = !out && ready
  const unanswered = noAnswer(form.phase)
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (unanswered) field.current?.focus() }, [unanswered])
  /* A refusal takes Add's keys to the field it is about, as Add stops taking presses. */
  const nameInput = useRef<HTMLInputElement>(null)
  const refusal = form.refusal
  useEffect(() => {
    if (refusal === null) return
    const at = refusal.field === "name" ? nameInput.current : field.current
    at?.focus()
  }, [refusal])
  const f = `add-list-${opening}`
  const press = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }

  const line = "flex min-h-5 min-w-0 items-center gap-2 text-xs"
  const status = (() => {
    if (textError !== null) return <FieldError id={`${f}-text-error`} className={line}><span className="min-w-0 [overflow-wrap:anywhere]">{textError}</span></FieldError>
    if (unanswered) return <div className={line}><NoAnswer id={`${f}-text-no-answer`} status={form.failedWith} /></div>
    if (url !== null && (inspection.kind === "failed" || (inspection.kind === "running" && inspection.retrying !== null))) {
      const words = `Couldn't read the URL: ${inspection.kind === "failed" ? inspection.words : inspection.retrying}`
      return (
        <span role="alert" className={line}>
          <Toned tone="bad" className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{words}</Toned>
          <RetryButton size="xs" busy={inspection.kind === "running"} onClick={retry} />
        </span>
      )
    }
    if (url !== null && inspection.kind === "running") return <span role="status" className={cn(line, "text-muted-foreground gap-1.5")}><Spinner aria-hidden />Reading the URL…</span>
    if (existing !== null) return <Toned tone="warn" className={line}><span className="truncate">Already added as {existing.name}</span></Toned>
    const words = read !== null ? readWords(read) : typed.kind === "pasted" ? `Pasted · ${counted(typed.entries, "entry", "entries")}` : "Paste an HTTPS URL, or one domain or IPv4 CIDR per line"
    return <span role="status" className={cn(line, "text-muted-foreground")}><span className="truncate">{words}</span></span>
  })()

  return (
    <FormDialog title="Add ruleset" description="A URL of a text list, a geosite/geoip bundle, or a routing profile; or entries pasted, one per line" held={out} dirty={form.dirty} onClose={() => { form.discard(); onClose() }}>
      <div data-slot="add-list" className="flex min-w-0 flex-col gap-4" data-control={action.control}>
        <FieldGroup className="gap-4">
          <Field className="gap-1.5">
            <FieldLabel htmlFor={`${f}-text`}>URL or entries</FieldLabel>
            <InputGroup className="relative">
              <InputGroupTextarea ref={field} id={`${f}-text`} className="read-only:text-muted-foreground field-sizing-fixed h-28 min-h-0 overflow-y-auto pr-10 font-mono" value={draft.text}
                placeholder={"https://…\nexample.com\n1.1.1.1/32"} spellCheck={false} readOnly={out}
                aria-invalid={textError !== null || undefined} aria-describedby={textError !== null ? `${f}-text-error` : unanswered ? `${f}-text-no-answer` : undefined}
                onChange={(e) => form.edit({ text: e.target.value })} />
              {typed.kind === "url" ? <TextMark kind="url" label="URL" /> : typed.kind === "pasted" ? <TextMark kind="pasted" label={counted(typed.entries, "entry", "entries")} count={typed.entries} /> : null}
            </InputGroup>
            {status}
          </Field>
          {existing !== null ? (
            <Button size="sm" variant="outline" className="w-fit" onClick={() => { form.discard(); onClose(); onOpenExisting(existing.existingSourceId) }}>
              Open {existing.name}<ChevronRightIcon />
            </Button>
          ) : (
            <>
              <NameField id={`${f}-name`} inputRef={nameInput} value={name} disabled={out} error={nameError} onChange={(next) => form.edit({ name: next })} />
              {url !== null && <RefreshField id={`${f}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />}
            </>
          )}
        </FieldGroup>
        {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
        <div data-slot="add-foot" className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
          <span className="mr-auto"><Limits /></span>
          <DraftActions closes busy={out} slow={form.slow} canSave={can} discardLabel="Cancel" saveLabel="Add" onSave={press} />
        </div>
      </div>
    </FormDialog>
  )
}

/* ───── a pasted list's text ───── */

/** Pasted text as last read, which stands while a newer one is read, so a conflict's read empties no field. */
function useListText(list: MatchSourceView) {
  const read = useRead(listTextRead(list.id, list.revision, list.kind === "manual"))
  const fresh = read.state === "read" ? read.data : undefined
  const [text, setText] = useState(fresh)
  if (fresh !== undefined && fresh !== text) setText(fresh)
  return { text, failed: failureOf(read) }
}

/** A pasted list's draft: its name, and its text, null until it is read. */
type TextDraft = { name: string; text: string | null }

/** What a name field says is wrong before a save: empty, too long, or another list's; then what the daemon refused of it. */
function nameErrorOf(name: string, view: View, id: ListId, refused: string | null): string | null {
  if (name.trim() === "") return REQUIRED
  if (nameTooLong(name)) return NAME_TOO_LONG
  if (listNameTaken(name, view.lists, id)) return NAME_IN_USE
  return refused
}

function textForm(list: MatchSourceView, text: { text: string; revision: number } | undefined): Form<TextDraft, MatchSourceInput, MatchSourceView, ItemWay> {
  return {
    action: actions.list(list.id),
    way: "save",
    what: list.name,
    blank: { name: list.name, text: text?.text ?? null },
    stored: (data) => {
      const stored = (data as View | undefined)?.lists.find((l) => l.id === list.id)
      return stored ? { value: { name: stored.name, text: text?.text ?? null }, revision: stored.revision } : null
    },
    pinRevision: text?.revision ?? list.revision,
    /* A text as stored is left out, so a rename alone sends its name and the daemon keeps the text it has. */
    body: (shown) => (shown.text === null || shown.text === text?.text ? { kind: "manual", name: shown.name.trim() } : { kind: "manual", name: shown.name.trim(), text: shown.text }),
    print: (field, value) => (field === "name" ? `Name ${String(value)}` : null),
    shows: () => true,
    fieldOf: (reason) => (NAME_REFUSALS.has(reason) ? "name" : "text"),
    resentWhy: "changed since this Save",
    ownsNoAnswer: true,
  }
}

/** A pasted list's name and entries, edited whole: one domain or IPv4 CIDR a line, counted as typed. */
export function EditTextDialog({ list, view, onClose }: { list: MatchSourceView; view: View; onClose: () => void }) {
  const id = useId()
  const { text, failed } = useListText(list)
  const form = useForm(textForm(list, text))
  const out = form.phase === "out"
  const draft = form.shown
  const entries = draft.text === null ? null : countEntries(draft.text)
  const refusedAt = (field: keyof TextDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const nameError = nameErrorOf(draft.name, view, list.id, refusedAt("name"))
  const refused = refusedAt("text")
  const can = form.dirty && !out && form.refusal === null && entries !== 0 && nameError === null
  return (
    <FormDialog title="Edit" description={list.name} described held={out && form.sending} dirty={form.dirty} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4" data-control={actions.list(list.id).control}>
        <FieldGroup className="gap-4">
          <NameField id={`${id}-name`} value={draft.name} disabled={out} error={nameError} onChange={(name) => form.edit({ name })} />
          <Field>
            <div className="flex items-baseline justify-between gap-2">
              <FieldLabel htmlFor={`${id}-text`}>Entries</FieldLabel>
              {entries !== null && <Quiet className="text-xs tabular-nums">{counted(entries, "entry", "entries")}</Quiet>}
            </div>
            {failed && <ReadFailed {...failed} place="row" />}
            {draft.text === null ? (!failed && <span role="status" aria-label="Loading entries…"><Skeleton className="h-48 w-full rounded-md" /></span>) : (
              <InputGroup>
                <InputGroupTextarea id={`${id}-text`} className="read-only:text-muted-foreground max-h-96 min-h-48 font-mono" value={draft.text} spellCheck={false} readOnly={out}
                  aria-invalid={refused !== null || entries === 0 || undefined} aria-describedby={refused !== null || entries === 0 ? `${id}-text-error` : undefined}
                  onChange={(e) => form.edit({ text: e.target.value })} />
              </InputGroup>
            )}
            {refused !== null || entries === 0 ? <FieldError id={`${id}-text-error`}>{refused ?? "A list needs at least one entry"}</FieldError>
              : <Quiet className="text-[11px]">One domain (matches subdomains) or IPv4 CIDR per line</Quiet>}
          </Field>
        </FieldGroup>
        {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
          <span className="mr-auto"><Limits manual /></span>
          <DraftActions closes busy={out} slow={form.slow} canSave={can} discardLabel="Cancel" saveLabel="Save" onSave={saveOf(form, can)} />
        </div>
      </div>
    </FormDialog>
  )
}

/* ───── a feed's URL and schedule ───── */

/** A feed's settings: its name, its URL, null while it keeps what is stored, unseen, and how often it is read. */
type FeedDraft = { name: string; url: string | null; refresh: Refresh }
const feedDraft = (feed: FeedView): FeedDraft => ({ name: feed.name, url: null, refresh: { seconds: feed.refreshEverySeconds, paused: feed.paused } })

function feedForm(feed: FeedView): Form<FeedDraft, MatchSourceInput, MatchSourceView, ItemWay> {
  return {
    action: actions.list(feed.id),
    way: "save",
    what: feed.name,
    blank: feedDraft(feed),
    stored: (data) => {
      const stored = (data as View | undefined)?.lists.find((l) => l.id === feed.id)
      return stored?.kind === "feed" ? { value: feedDraft(stored), revision: stored.revision } : null
    },
    pinRevision: feed.revision,
    /* A URL kept as stored is left out, so a rename or a schedule alone reads nothing. */
    body: (shown) => {
      const url = checkUrl(shown.url ?? "")
      return { kind: "feed", name: shown.name.trim(), ...(url.kind === "ok" ? { url: url.url } : {}), refreshEverySeconds: shown.refresh.seconds, paused: shown.refresh.paused }
    },
    print: (field, value) => {
      if (field === "name") return `Name ${String(value)}`
      if (field !== "refresh") return null
      const { seconds, paused } = value as Refresh
      return `Refresh ${paused ? "off" : refreshWords(seconds)}`
    },
    shows: () => true,
    fieldOf: (reason) => (NAME_REFUSALS.has(reason) ? "name" : reason === "badRefresh" ? "refresh" : "url"),
    resentWhy: "changed since this Save",
    ownsNoAnswer: true,
  }
}

/** A feed's URL: shown as it is when the view hides none of it, else masked until its eye reads it. */
function FeedUrlField({ id, feed, value, disabled, refused, onType, onKeep }: {
  id: string; feed: FeedView; value: string | null; disabled: boolean; refused: string | null; onType: (url: string) => void; onKeep: () => void
}) {
  const plain = feed.hasHidden ? null : `https://${feed.address}`
  const [eye, setEye] = useState<number | null>(null)
  const [typed, setTyped] = useState(false)
  const shows = eye === feed.revision && !disabled
  const read = useListUrl(feed.id, feed.revision, plain === null && shows && value === null)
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
        <InputGroupInput id={`${id}-url`} type="url" className="font-mono" autoComplete="off" value={shown} placeholder={plain === null ? maskedUrl(feed) : undefined} readOnly={disabled}
          aria-invalid={error !== null || undefined} aria-describedby={error !== null ? `${id}-url-error` : undefined} onChange={(e) => type(e.target.value)} />
        {plain === null && (value === null || !typed) && (
          <InputGroupAddon align="inline-end">
            <UrlReveal shown={shows} reveal={shows && value === null} read={read} disabled={disabled} onReveal={(on) => setEye(on ? feed.revision : null)} />
          </InputGroupAddon>
        )}
      </InputGroup>
      {error !== null && <FieldError id={`${id}-url-error`}>{error}</FieldError>}
    </Field>
  )
}

/** A feed's name, URL and how often it is read. A new URL is read before it lands; a name or a schedule alone reads nothing. */
export function FeedSettingsDialog({ feed, view, onClose }: { feed: FeedView; view: View; onClose: () => void }) {
  const id = useId()
  const form = useForm(feedForm(feed))
  const out = form.phase === "out"
  const draft = form.shown
  const refusedAt = (field: keyof FeedDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const url = checkUrl(draft.url ?? "")
  const urlBad = draft.url !== null && (url.kind === "invalid" || isDeeplink(draft.url) || (url.kind === "empty" && !feed.hasHidden))
  const nameError = nameErrorOf(draft.name, view, feed.id, refusedAt("name"))
  const can = form.dirty && !out && form.refusal === null && !urlBad && nameError === null
  return (
    <FormDialog title="Settings" description={feed.name} described held={out && form.sending} dirty={form.dirty} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4" data-control={actions.list(feed.id).control}>
        <FieldGroup className="gap-4">
          <NameField id={`${id}-name`} value={draft.name} disabled={out} error={nameError} onChange={(name) => form.edit({ name })} />
          <FeedUrlField id={id} feed={feed} value={draft.url} disabled={out} refused={refusedAt("url")} onType={(next) => form.edit({ url: next })} onKeep={() => form.edit({}, ["url"])} />
          <RefreshField id={`${id}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />
          {form.refusal?.field === null && <FieldError>{refusalWords(form.refusal)}</FieldError>}
        </FieldGroup>
        {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
          <DraftActions closes busy={out} slow={form.slow} canSave={can} discardLabel="Cancel" saveLabel="Save" onSave={saveOf(form, can)} />
        </div>
      </div>
    </FormDialog>
  )
}

/** Which dialog a list's row or inspector has open, and its control's saves then: an opening a Save has landed for is drawn no more, so it
 * closes in the render that sees the landing. */
export type ListOpening = { readonly kind: "edit" | "settings"; readonly id: ListId; readonly saved: number } | { readonly kind: "delete"; readonly id: ListId }

/** The opening of a list's dialogs, kept by the page, with what draws it. */
export function useListDialogs() {
  const controls = useControls()
  const [opening, setOpening] = useState<ListOpening | null>(null)
  const savedOf = (id: ListId) => controls.shown(actions.list(id)).saved
  const drawn = opening !== null && (opening.kind === "delete" || savedOf(opening.id) === opening.saved) ? opening : null
  return {
    drawn,
    open: (kind: "edit" | "settings" | "delete", id: ListId) => setOpening(kind === "delete" ? { kind, id } : { kind, id, saved: savedOf(id) }),
    close: () => setOpening(null),
  }
}
