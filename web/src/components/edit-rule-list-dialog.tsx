import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { AlertTriangleIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { EditRuleSource } from "@/components/edit-rule-source-dialog"
import { ReadFailed, type FailedRead } from "@/components/page"
import { Actions, Limits, NameField, nameInUse, splitsOf, useCloseOnSave } from "@/components/rule-list-form"
import { NAME_IN_USE, refusalWords } from "@/lib/troubles"
import { NoAnswer, SettingsDialog } from "@/components/source-details"
import { Quiet } from "@/components/status"
import { bundleOf, InspectStatus, TagPicker, useInspection } from "@/components/tag-picker"
import { actions, type ItemWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, counted, day } from "@/lib/format"
import { useRuleListText } from "@/lib/queries"
import { bucketLabel } from "@/lib/rule-profile"
import { bucketOf, sourceOf, tagsOf } from "@/lib/rule-sources"
import { countEntries } from "@/lib/rule-text"
import { keptTags, tagKeys } from "@/lib/rule-tags"
import { MAX_SELECTED_TAGS, type RuleListInput, type RuleListView, type RuleSourceView, type View } from "@/lib/schema"
import { listed, splitRouteAt } from "@/lib/slots"
import { useControl, useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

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
  useCloseOnSave(saved, onClose)
  const out = form.phase === "out"
  const draft = form.shown
  const set = (patch: Partial<ListDraft>) => form.edit(patch)
  const refusedAt = (field: keyof ListDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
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
    <SettingsDialog title="Edit rule list" description={list.name} held={form.sending && form.way === "save"} dirty={form.dirty} onClose={close} className="sm:max-w-lg">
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
        <Actions word="Save" busy={form.way === "save"} held={form.sending && form.way === "save"} can={can} onPress={save}><Limits /></Actions>
      </div>
    </SettingsDialog>
  )
}
