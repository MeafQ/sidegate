/* The dialogs that edit a stored rule list or rule source from the inspector: a pasted list's entries, a bundle list's tags, and a
 * source's URL and refresh. Each is one opening of a `FormDialog`: its draft stays in it, its Save closes it as it lands.
 *
 * Slots: the fields; then the Save's no answer with its Retry; then a row of what a Save interrupts and Cancel and Save.
 * Variant predicate: none; what a Save interrupts shows only while the draft changes what the routes match and a client is on one.
 * Worst-case fit: 2xl wide at most; on a phone the interruption goes over Cancel and Save, and a long client list is its count, whose
 * card names each. */
import { useEffect, useId, useRef, useState } from "react"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { AlertTriangleIcon } from "lucide-react"
import { Fact } from "@/components/card"
import { DraftActions, NoAnswerRetry } from "@/components/commit"
import { FormDialog } from "@/components/form-dialog"
import { failureOf, ReadFailed, useRead } from "@/components/page"
import { everyOf } from "@/components/rule-list-form"
import { checkUrl, RefreshField, UrlReveal, type Refresh } from "@/components/source-details"
import { Quiet } from "@/components/status"
import { bundleOf, InspectStatus, TagPicker, useInspection } from "@/components/tag-picker"
import { actions, type ItemWay } from "@/lib/api"
import { counted, refreshWords } from "@/lib/format"
import { ruleListTextRead, useRuleSourceUrl } from "@/lib/queries"
import { maskedUrl, tagsOf } from "@/lib/rule-sources"
import { countEntries, DEEPLINK_WORDS, isDeeplink } from "@/lib/rule-text"
import { keptTags, tagKeys } from "@/lib/rule-tags"
import { MAX_SELECTED_TAGS, type RuleListInput, type RuleListView, type RuleSourceUpdate, type RuleSourceView, type View } from "@/lib/schema"
import { listed } from "@/lib/slots"
import { REQUIRED, refusalWords } from "@/lib/troubles"
import { useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

type Client = { readonly name: string }

/** "Saving interrupts Apple TV", or for more than one their count, whose card names each. Nothing while the draft changes nothing
 * the routes match, or no client is on them. */
function InterruptNotice({ clients, interrupting }: { clients: readonly Client[]; interrupting: boolean }) {
  if (!interrupting || clients.length === 0) return null
  const words = `Saving interrupts ${listed(clients.map((c) => c.name))}`
  if (clients.length < 2) return <Quiet className="text-xs/relaxed">{words}</Quiet>
  return (
    <Fact lines={clients.map((c) => ({ words: c.name }))} label={words} side="top" align="start" level className="text-muted-foreground w-fit text-xs/relaxed">
      Saving interrupts {clients.length} clients
    </Fact>
  )
}

/** A dialog's foot: what a Save interrupts, then Cancel and Save, which go under it on a phone. */
function DialogFoot({ clients, interrupting, busy, slow, canSave, saveLabel, onSave }: {
  clients: readonly Client[]; interrupting: boolean; busy: boolean; slow: boolean; canSave: boolean; saveLabel: string; onSave: () => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
      <span className="mr-auto min-w-0"><InterruptNotice clients={clients} interrupting={interrupting} /></span>
      <DraftActions closes busy={busy} slow={slow} canSave={canSave} discardLabel="Cancel" saveLabel={saveLabel} onSave={onSave} />
    </div>
  )
}

/** The write a dialog's Save presses: its Retry while the last had no answer and nothing changed since, else a new Save. */
const saveOf = (form: { retries: boolean; retry: () => void; press: () => void }, can: boolean) => () => {
  if (!can) return
  if (form.retries) form.retry()
  else form.press()
}

/* ───── a stored list's form ───── */

/** A stored list's draft: a pasted list's text, null until it is read, and a bundle list's tags. Its name is the heading's, a rename
 * of its own, so the body sends the name as stored. */
type ListDraft = { text: string | null; tags: readonly string[] }
const storedDraft = (list: RuleListView, text: string | null): ListDraft => ({ text, tags: tagsOf(list) })

function listForm(list: RuleListView, text: { text: string; revision: number } | undefined): Form<ListDraft, RuleListInput, RuleListView, ItemWay> {
  const origin = list.origin
  return {
    action: actions.ruleList(list.id, origin),
    way: "save",
    what: list.name,
    blank: storedDraft(list, text?.text ?? null),
    stored: (data) => {
      const stored = (data as View | undefined)?.ruleLists.find((l) => l.id === list.id)
      return stored ? { value: storedDraft(stored, text?.text ?? null), revision: stored.revision } : null
    },
    pinRevision: text?.revision ?? list.revision,
    body: (shown) => {
      if (origin.kind === "manual") return { name: list.name, origin: { kind: "manual", text: shown.text === (text?.text ?? null) ? null : shown.text } }
      const pick = origin.pick.kind === "tags" ? { kind: "tags" as const, tags: tagKeys(shown.tags) } : origin.pick
      return { name: list.name, origin: { kind: "from", sourceId: origin.sourceId, pick } }
    },
    print: (field, value) => (field === "tags" ? `Tags ${(value as readonly string[]).join(", ")}` : null),
    shows: () => true,
    fieldOf: (reason, changed) => (reason === "missingTag" || reason === "badSelection" ? "tags" : changed.size === 1 ? [...changed][0] : origin.kind === "manual" ? "text" : "tags"),
    resentWhy: "changed since this Save",
    ownsNoAnswer: true,
  }
}

/** A pasted list's text as last read, which stands while a newer one is read, so a conflict's read empties no field. A failed read
 * shows whether or not a text was read before it. */
export function useListText(list: RuleListView) {
  const manual = list.origin.kind === "manual"
  const read = useRead(ruleListTextRead(list.id, list.revision, manual))
  const fresh = read.state === "read" ? read.data : undefined
  const [text, setText] = useState(fresh)
  if (fresh !== undefined && fresh !== text) setText(fresh)
  return { text, failed: failureOf(read) }
}

/** A pasted list's entries, edited whole: one domain or IPv4 CIDR a line, counted as typed. */
export function EditEntriesDialog({ list, clients, onClose }: { list: RuleListView; clients: readonly Client[]; onClose: () => void }) {
  const id = useId()
  const { text, failed } = useListText(list)
  const form = useForm(listForm(list, text))
  const out = form.phase === "out"
  const draft = form.shown
  const entries = draft.text === null ? null : countEntries(draft.text)
  const refused = form.refusal !== null ? refusalWords(form.refusal) : null
  const can = form.dirty && !out && form.refusal === null && entries !== 0
  return (
    <FormDialog title="Edit entries" description={list.name} described held={out && form.sending} dirty={form.dirty} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4">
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
        {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
        <DialogFoot clients={clients} interrupting={form.changed.has("text")} busy={out} slow={form.slow} canSave={can} saveLabel="Save list" onSave={saveOf(form, can)} />
      </div>
    </FormDialog>
  )
}

/** A bundle list's tags as stored, those its bundle lacks marked. */
export function StoredTags({ tags, missing }: { tags: readonly string[]; missing: readonly string[] }) {
  return (
    <ul aria-label="Tags" className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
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
  )
}

/** A bundle list's tags, picked of the bundle as it reads now. `initialTags` opens it on a draft of its own, as Remove missing tags
 * does, the tags the bundle lacks taken off and the Save ready. Until the bundle is read the tags as stored show; a Save waits for the
 * read, which drops whatever the bundle no longer has. */
export function EditTagsDialog({ list, source, clients, initialTags, onClose }: {
  list: RuleListView; source: RuleSourceView; clients: readonly Client[]; initialTags: readonly string[] | null; onClose: () => void
}) {
  const id = useId()
  const form = useForm(listForm(list, undefined))
  const out = form.phase === "out"
  const draft = form.shown
  const seeded = useRef(false)
  useEffect(() => {
    if (seeded.current) return
    seeded.current = true
    if (initialTags !== null) form.edit({ tags: initialTags })
  })
  const { inspection, retry } = useInspection({ sourceId: source.id }, (found) => {
    if (found.kind !== "inspection") return
    const kept = keptTags(form.shown.tags, found)
    if (kept !== form.shown.tags) form.edit({ tags: kept })
  })
  const bundle = bundleOf(inspection)
  const missing = (list.state?.missingTags ?? []).filter((t) => draft.tags.includes(t))
  const refused = form.refusal !== null ? refusalWords(form.refusal) : null
  const can = form.dirty && !out && form.refusal === null && draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS && inspection.kind !== "running"
  return (
    <FormDialog title="Change tags" description={`${list.name} · ${source.name}`} described held={out && form.sending} dirty={form.dirty} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4">
        <Field>
          {bundle !== null ? <TagPicker id={`${id}-tags`} bundle={bundle} picked={draft.tags} disabled={out} onChange={(tags) => form.edit({ tags })} /> : (
            <div className="flex flex-col gap-2">
              <FieldLabel>Tags</FieldLabel>
              <StoredTags tags={draft.tags} missing={missing} />
              <InspectStatus inspection={inspection} onRetry={retry} />
            </div>
          )}
          {refused !== null && <FieldError>{refused}</FieldError>}
        </Field>
        {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
        <DialogFoot clients={clients} interrupting={form.changed.has("tags")} busy={out} slow={form.slow} canSave={can} saveLabel="Save list" onSave={saveOf(form, can)} />
      </div>
    </FormDialog>
  )
}

/* ───── a stored source's URL and refresh ───── */

/** A source's settings: its URL, null while it keeps what is stored, unseen, and how often it is read. Its name is the heading's. */
type SourceDraft = { url: string | null; refresh: Refresh }
const sourceDraft = (source: RuleSourceView): SourceDraft => ({ url: null, refresh: { seconds: source.refreshEverySeconds, paused: source.paused } })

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
      return { name: source.name, url: url.kind === "ok" ? url.url : null, refreshEverySeconds: shown.refresh.seconds, paused: shown.refresh.paused }
    },
    print: (field, value) => {
      if (field !== "refresh") return null
      const { seconds, paused } = value as Refresh
      return `Refresh ${paused ? "off" : refreshWords(seconds)}`
    },
    shows: () => true,
    fieldOf: (reason, changed) => (reason === "badRefresh" ? "refresh" : changed.has("url") ? "url" : changed.size === 1 ? [...changed][0] : "url"),
    resentWhy: "changed since this Save",
    ownsNoAnswer: true,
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

/** A single URL's, a bundle's or a profile's URL and how often it is read. A new URL is read before it lands and interrupts the
 * clients on routes that use its lists; a schedule alone interrupts nothing and says nothing of it. */
export function RuleSourceSettingsDialog({ source, clients, saveLabel, onClose }: { source: RuleSourceView; clients: readonly Client[]; saveLabel: string; onClose: () => void }) {
  const id = useId()
  const form = useForm(sourceForm(source))
  const out = form.phase === "out"
  const draft = form.shown
  const refusedAt = (field: keyof SourceDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const url = checkUrl(draft.url ?? "")
  const urlBad = draft.url !== null && (url.kind === "invalid" || isDeeplink(draft.url) || (url.kind === "empty" && !source.hasHidden))
  const can = form.dirty && !out && form.refusal === null && !urlBad
  return (
    <FormDialog title="Settings" description={source.name} described held={out && form.sending} dirty={form.dirty} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4">
        <FieldGroup className="gap-4">
          <SourceUrlField id={id} source={source} value={draft.url} disabled={out} refused={refusedAt("url")} onType={(next) => form.edit({ url: next })} onKeep={() => form.edit({}, ["url"])} />
          <RefreshField id={`${id}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />
          {form.refusal?.field === null && <FieldError>{refusalWords(form.refusal)}</FieldError>}
        </FieldGroup>
        {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
        <DialogFoot clients={clients} interrupting={form.changed.has("url")} busy={out} slow={form.slow} canSave={can} saveLabel={saveLabel} onSave={saveOf(form, can)} />
      </div>
    </FormDialog>
  )
}
