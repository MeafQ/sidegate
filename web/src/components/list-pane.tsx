import { useContext, useId, useRef, useState, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { AlertTriangleIcon, ChevronRightIcon, ListPlusIcon, RefreshCwIcon, RotateCcwIcon, SplitIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { DeleteDialog } from "@/components/delete-dialog"
import { Fact } from "@/components/card"
import { GuardShown, InspectLink, presentClients, Section, UsedBy, type RouteContext } from "@/components/inspector"
import { NameEdit } from "@/components/name-edit"
import { ReadFailed, useRead, type FailedRead } from "@/components/page"
import { everyOf, nameInUse } from "@/components/rule-list-form"
import { Address, useSourceRefresh, whyFailed, type SourceRefresh } from "@/components/rule-list"
import { fromProfileRoute, profileLists } from "@/components/rule-pipeline"
import { checkUrl, NoAnswer, RefreshField, UrlReveal, type Refresh } from "@/components/source-details"
import { Quiet, SaveButton, StillSaving, Toned } from "@/components/status"
import { bundleOf, InspectStatus, TagPicker, useInspection } from "@/components/tag-picker"
import { actions, type ItemWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, compact, counted, day, refreshWords } from "@/lib/format"
import { useKeysBack } from "@/lib/focus"
import { useHold, type Inspect } from "@/lib/inspect"
import { serversRead, useRuleListText, useRuleSourceUrl } from "@/lib/queries"
import { bucketLabel } from "@/lib/rule-profile"
import { addressParts, bucketOf, isNew, listsOf, listTrouble, maskedUrl, refreshTroubled, shortName, sourceFailing, sourceOf, tagsOf } from "@/lib/rule-sources"
import { countEntries, DEEPLINK_WORDS, isDeeplink } from "@/lib/rule-text"
import { keptTags, tagKeys } from "@/lib/rule-tags"
import { MAX_SELECTED_TAGS, type RuleListInput, type RuleListView, type RuleSourceUpdate, type RuleSourceView, type ServerView, type View } from "@/lib/schema"
import { listed } from "@/lib/slots"
import { NAME_IN_USE, REQUIRED, refusalWords } from "@/lib/troubles"
import { useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>

/* ───── what every pane says the same way ───── */

/** What kind of list it is, under its name: pasted, a URL's one list, its address's middle cut first, or picked of a bundle or a
 * profile, with its bucket and whether it is new. */
function KindWords({ source, list, now }: { source: RuleSourceView | null; list: RuleListView; now: number }) {
  if (source === null) return "Manual"
  if (source.holds.kind === "single") return <span className="flex min-w-0 gap-1"><span className="shrink-0">URL ·</span><Address source={source} /></span>
  const bucket = source.holds.kind === "profile" ? bucketOf(list) : null
  return [`${source.holds.kind === "bundle" ? "Bundle" : "Profile"} list · ${source.name}`, bucket && bucketLabel(bucket), isNew(list, now) && "New"].filter(Boolean).join(" · ")
}

/** A pane's heading: its name, renamed in place, and what it is under it. */
function Heading({ name, start, refuse, waits, subtitle, onRename }: { name: string; start: string; refuse: (text: string) => string | null; waits: boolean; subtitle: ReactNode; onRename: (name: string) => void }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 px-3 pt-3 pb-1">
      <div data-slot="inspector-heading" className="flex min-h-7 min-w-0 items-center gap-1.5">
        <NameEdit shown={name} start={start} waits={waits} refuse={refuse} lines={2}
          onFinish={(typed) => { const t = typed?.trim(); if (t && t !== name) onRename(t) }} />
      </div>
      <Quiet className="min-w-0 truncate text-[11px] leading-tight">{subtitle}</Quiet>
    </div>
  )
}

/** A trouble at the pane's top: what it is in its colour, what it means, and the press that fixes it. */
function Trouble({ tone, words, children, actions: buttons }: { tone: "warn" | "bad"; words: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div role="note" data-slot="trouble" data-tone={tone}
      className={cn("mx-3 mt-2 flex flex-col gap-2 rounded-md border px-3 py-2 text-xs/relaxed", tone === "bad" ? "border-destructive/30 bg-destructive/5" : "border-warning/35 bg-warning/10")}>
      <span className="flex items-start gap-2">
        <AlertTriangleIcon aria-hidden className={cn("mt-0.5 size-3.5 shrink-0", tone === "bad" ? "text-destructive" : "text-warning")} />
        <span className="min-w-0 [overflow-wrap:anywhere]"><Toned tone={tone} className="font-medium">{words}</Toned>{children && <> · <span className="text-foreground">{children}</span></>}</span>
      </span>
      {buttons && <span className="flex flex-wrap items-center gap-1.5 pl-5.5">{buttons}</span>}
    </div>
  )
}

/** A failing refresh's trouble: why, Retry now, and that a refresh interrupts nothing. */
function RefreshFailing({ refresh }: { refresh: SourceRefresh }) {
  if (!refreshTroubled(refresh.source)) return null
  return (
    <Trouble tone="warn" words={`Refresh failing: ${whyFailed(refresh.source)}`}
      actions={<>
        <Button size="sm" variant="outline" disabled={refresh.running} aria-busy={refresh.running || undefined} onClick={refresh.go}>
          {refresh.running ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <RotateCcwIcon />}Retry now
        </Button>
        <Quiet>Refreshing doesn&apos;t interrupt connections</Quiet>
      </>} />
  )
}

/** What a list matches, and the matching rule that applies to what it holds. */
function Matches({ counts }: { counts: Pick<RuleListView, "domainCount" | "ipCount" | "skipped"> }) {
  const { domainCount, ipCount, skipped } = counts
  const notes = [domainCount > 0 && "Domains match TCP only (UDP 443 blocked)", ipCount > 0 && "IPv4 matches TCP & UDP"].filter(Boolean) as string[]
  return (
    <Section title="Matches">
      <dl className="grid grid-cols-3 gap-2 text-xs">
        {[["Domains", domainCount], ["IPv4 / CIDR", ipCount], ["Skipped", skipped]].map(([name, n]) => (
          <div key={name} className="flex min-w-0 flex-col">
            <dt className="text-muted-foreground truncate text-[11px]">{name}</dt>
            <dd className={cn("font-medium tabular-nums", name === "Skipped" && (n as number) > domainCount + ipCount && "text-warning")}>{compact(n as number)}</dd>
          </div>
        ))}
      </dl>
      {notes.length > 0 && <Quiet className="text-[11px] leading-snug">{notes.join(" · ")}</Quiet>}
    </Section>
  )
}

/** Delete, the interruption it costs, Discard and Save, at the pane's foot, and that a slow Save is still saving. While the guard
 * bar stands at the inspector's top, its Discard and Save are the pane's, and the foot keeps Delete alone. */
function Footer({ clients, interrupting, dirty, out, can, saving, slow, word, onDelete, onDiscard, onSave }: {
  clients: readonly { name: string }[]; interrupting: boolean; dirty: boolean; out: boolean; can: boolean; saving: boolean; slow: boolean; word: string
  onDelete: (() => void) | null; onDiscard: () => void; onSave: () => void
}) {
  const guarded = useContext(GuardShown)
  const open = (dirty || saving) && !guarded
  const saveButton = useRef<HTMLButtonElement>(null)
  const pressed = useKeysBack(out, saveButton)
  if (!open && !onDelete) return null
  return (
    <div data-slot="inspector-footer" className="flex flex-col gap-2 border-t px-3 py-3">
      {open && <FooterNotice clients={clients} interrupting={interrupting} />}
      <div className="flex items-center gap-2">
        {onDelete && <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive -ml-2" disabled={out} onClick={onDelete}><Trash2Icon />Delete</Button>}
        {open && (
          <span role="group" aria-label="Unsaved changes to the list" className="ml-auto flex items-center gap-2">
            <StillSaving slow={slow} />
            <Button variant="outline" size="sm" disabled={out} onClick={onDiscard}>Discard</Button>
            <SaveButton ref={saveButton} size="sm" busy={out} spinning={saving} disabled={!can} onClick={() => { pressed(); onSave() }}>{word}</SaveButton>
          </span>
        )}
      </div>
    </div>
  )
}

/** The footer's notice on one line: one client by name, more by their count, whose card names each, so the Save under it never
 * wraps to a third row. */
function FooterNotice({ clients, interrupting }: { clients: readonly { name: string }[]; interrupting: boolean }) {
  const notice = noticeOf(clients, interrupting)
  if (notice === null) return null
  if (!interrupting || clients.length < 2) return <Quiet className="text-right text-[11px] leading-snug">{notice}</Quiet>
  return (
    <span className="flex justify-end text-[11px] leading-snug">
      <Fact lines={clients.map((c) => ({ words: c.name }))} label={notice} side="top" align="end" level className="text-muted-foreground pointer-coarse:after:-inset-y-2 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:relative justify-center">
        Saving interrupts {clients.length} clients
      </Fact>
    </span>
  )
}

/** "Saving interrupts Apple TV and Living room", or that a rename doesn't, or nothing while no client is on its routes. */
function noticeOf(clients: readonly { name: string }[], interrupting: boolean): string | null {
  if (clients.length === 0) return null
  return interrupting ? `Saving interrupts ${listed(clients.map((c) => c.name))}` : "Renaming doesn't interrupt connections"
}

/** What a pane's Save is called, as its guard bar says it too. */
const SAVE_LIST = "Save list"
const SAVE = "Save"

/** A Save's no answer and its Retry. In the guard bar while it stands, where that Save was pressed; else at the pane's foot. */
export const NoAnswerRetry = ({ status, onRetry, className }: { status: number | null; onRetry: () => void; className?: string }) => (
  <div className={cn("flex items-center gap-2", className)}><NoAnswer status={status} /><Button size="sm" variant="outline" onClick={onRetry}><RotateCcwIcon />Retry</Button></div>
)
/** The pane's foot's no answer, left to the guard bar while it stands. */
function FootNoAnswer({ unheard, status, onRetry }: { unheard: boolean; status: number | null; onRetry: () => void }) {
  const guarded = useContext(GuardShown)
  return unheard && !guarded ? <NoAnswerRetry status={status} onRetry={onRetry} className="px-3 pb-3" /> : null
}

/* ───── a stored source's form, a single URL's list's too ───── */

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

/** When a source was last read, and its Refresh, which the failing refresh's Retry now above stands in for while it shows. */
function FetchSummary({ refresh }: { refresh: SourceRefresh }) {
  const now = useNow()
  const { source, running, go } = refresh
  const { updatedAt } = source.fetch
  return (
    <div className="flex min-h-8 items-center justify-between gap-2">
      <p className="text-muted-foreground min-w-0 text-xs/relaxed">
        {updatedAt === null ? (sourceFailing(source) ? "No snapshot yet" : "Fetching…") : `Updated ${ago(updatedAt, now)}`}
      </p>
      {!refreshTroubled(source) && (
        <Button size="sm" variant="outline" className="shrink-0" disabled={running || (updatedAt === null && !sourceFailing(source))} aria-busy={running || undefined} onClick={go}>
          {running ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <RefreshCwIcon />}Refresh
        </Button>
      )}
    </div>
  )
}

/** A source's settings, the form a single URL's list and a bundle's or profile's pane both hold. */
function useSourceSettings(source: RuleSourceView, view: View, list: RuleListView | null, word: string, notice: (interrupting: boolean) => string | null) {
  const id = useId()
  const form = useForm(sourceForm(source))
  const out = form.phase === "out"
  const draft = form.shown
  const refusedAt = (field: keyof SourceDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const nameError = list !== null && nameInUse(view.ruleLists, draft.name, list.id) ? NAME_IN_USE : refusedAt("name")
  const url = checkUrl(draft.url ?? "")
  const urlBad = draft.url !== null && (url.kind === "invalid" || isDeeplink(draft.url) || (url.kind === "empty" && !source.hasHidden))
  const can = form.dirty && !out && form.refusal === null && nameError === null && draft.name.trim() !== "" && !urlBad
  const save = () => { if (can) { if (form.retries) form.retry(); else form.press() } }
  const interrupting = form.changed.has("url")
  useHold(form.dirty ? { name: source.name, discard: form.discard, save: can ? save : null, busy: out, saving: form.sending && form.way === "save", slow: form.slow, word, notice: notice(interrupting), unheard: form.unheard, failedWith: form.failedWith, retry: form.retry } : null)
  const fields = (
    <>
      <SourceUrlField id={id} source={source} value={draft.url} disabled={out} refused={refusedAt("url")} onType={(next) => form.edit({ url: next })} onKeep={() => form.edit({}, ["url"])} />
      <RefreshField id={`${id}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />
      {(nameError ?? (form.refusal?.field === null ? refusalWords(form.refusal) : null)) && <FieldError>{nameError ?? refusalWords(form.refusal!)}</FieldError>}
    </>
  )
  return { form, out, can, save, fields, interrupting }
}

/* ───── a list ───── */

type ListDraft = { name: string; text: string | null; tags: readonly string[] }
const storedDraft = (list: RuleListView, text: string | null): ListDraft => ({ name: list.name, text, tags: tagsOf(list) })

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
    ownsNoAnswer: true,
  }
}

/** A bundle list's tags as stored, those its bundle lacks marked. */
function StoredTags({ tags, missing }: { tags: readonly string[]; missing: readonly string[] }) {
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

/** A list in the inspector: its name and kind, its trouble with its fix, what it matches, what it holds, its source, the routes
 * that use it, and its Save. A single URL's list is its source's settings. */
export function ListPane({ list, view, route, servers, onSelect }: { list: RuleListView; view: View; route: RouteContext | null; servers: Servers; onSelect: (next: Inspect) => void }) {
  const source = sourceOf(list, view.ruleSources)
  if (source !== null && source.holds.kind === "single") return <SingleListPane list={list} source={source} view={view} servers={servers} />
  return <PickedListPane list={list} source={source} view={view} route={route} servers={servers} onSelect={onSelect} />
}

function PickedListPane({ list, source, view, route, servers, onSelect }: { list: RuleListView; source: RuleSourceView | null; view: View; route: RouteContext | null; servers: Servers; onSelect: (next: Inspect) => void }) {
  const id = useId()
  const now = useNow()
  const manual = list.origin.kind === "manual"
  const textRead = useRuleListText(list.id, list.revision, manual)
  /* The text last read stands while a newer one is, so a conflict's read empties no field. */
  const [text, setText] = useState(textRead.data)
  if (textRead.data !== undefined && textRead.data !== text) setText(textRead.data)
  const form = useForm(listForm(list, text))
  const out = form.phase === "out"
  const draft = form.shown
  const set = (patch: Partial<ListDraft>) => form.edit(patch)
  const refusedAt = (field: keyof ListDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const nameError = nameInUse(view.ruleLists, draft.name, list.id) ? NAME_IN_USE : refusedAt("name")
  const tagged = list.origin.kind === "from" && list.origin.pick.kind === "tags"
  const profiled = source?.holds.kind === "profile"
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
  const save = () => { if (can) { if (form.retries) form.retry(); else form.press() } }
  const discard = () => { form.discard(); setChanging(false) }
  const clients = presentClients([list], view)
  const interrupting = form.changed.has("text") || form.changed.has("tags")
  const notice = noticeOf(clients, interrupting)
  useHold(form.dirty ? { name: list.name, discard, save: can ? save : null, busy: out, saving: form.sending && form.way === "save", slow: form.slow, word: SAVE_LIST, notice, unheard: form.unheard, failedWith: form.failedWith, retry: form.retry } : null)
  const [deleting, setDeleting] = useState(false)
  const serverList = useRead(serversRead)
  const failed: FailedRead | null = text === undefined && textRead.isError ? { error: textRead.error, retry: () => void textRead.refetch(), retrying: textRead.isFetching } : null
  const trouble = listTrouble(list, source)
  const snapshot = list.state?.updatedAt ? day(list.state.updatedAt, now) : null
  const removeMissing = missing.length > 0 && missing.length < draft.tags.length ? () => set({ tags: draft.tags.filter((t) => !missing.includes(t)) }) : null
  const inRoute = route !== null && route.rules.some((r) => r.list === list.id)
  const textError = refusedAt("text")
  const tagsError = refusedAt("tags")
  /* The trouble's own Change tags stands for the section's while it shows. */
  const missingShown = trouble?.kind === "missing"
  return (
    <div className="flex min-w-0 flex-col" data-control={actions.ruleList(list.id).control}>
      <Heading name={draft.name || list.name} start={draft.name} waits={out} subtitle={<KindWords source={source} list={list} now={now} />}
        refuse={(t) => (nameInUse(view.ruleLists, t, list.id) ? NAME_IN_USE : null)} onRename={(name) => set({ name })} />
      {trouble?.kind === "removed" && (
        <Trouble tone="bad" words="Removed upstream" actions={inRoute && route ? <>
          <Button size="sm" variant="outline" disabled={route.locked} onClick={() => route.removeRuleOf(list.id)}>Remove rule</Button>
          <Button size="sm" variant="ghost" disabled={route.locked} onClick={() => route.pickAnother(list.id)}>Pick another</Button>
        </> : undefined}>
          {source?.name ?? "Its profile"} no longer has this list.{snapshot && ` Still matching the ${snapshot} snapshot.`}{!inRoute && " Remove it from split routes below; sidegate deletes it once unused."}
        </Trouble>
      )}
      {missingShown && source !== null && (
        <Trouble tone={trouble.tone} words={trouble.words} actions={<>
          {removeMissing && <Button size="sm" variant="outline" disabled={out} onClick={removeMissing}>Remove missing {missing.length === 1 ? "tag" : "tags"}</Button>}
          {tagged && <Button size="sm" variant="ghost" disabled={out} onClick={() => setChanging(true)}>Change tags</Button>}
        </>}>
          No longer in {source.name}.{snapshot && ` Still matching the ${snapshot} snapshot.`}
        </Trouble>
      )}
      {trouble?.kind === "empty" && <Trouble tone="bad" words="No entries">The list matches nothing.</Trouble>}
      {source !== null && <SourceRefreshTrouble source={source} />}
      <Matches counts={list} />
      {manual && (
        <Section title="Entries" aside={entries !== null && entries > 0 && <Quiet className="text-xs tabular-nums">{counted(entries, "entry", "entries")}</Quiet>}>
          <Field>
            <FieldLabel htmlFor={`${id}-text`} className="sr-only">Entries</FieldLabel>
            {failed ? <ReadFailed {...failed} place="row" />
              : draft.text === null ? <span role="status" aria-label="Loading entries…"><Skeleton className="h-32 w-full rounded-md" /></span> : (
                <InputGroup>
                  <InputGroupTextarea id={`${id}-text`} className="read-only:text-muted-foreground max-h-72 min-h-32 font-mono" value={draft.text} spellCheck={false} readOnly={out}
                    aria-invalid={textError !== null || undefined} aria-describedby={textError !== null ? `${id}-text-error` : undefined} onChange={(e) => set({ text: e.target.value })} />
                </InputGroup>
              )}
            {textError !== null ? <FieldError id={`${id}-text-error`}>{textError}</FieldError> : <Quiet className="text-[11px]">One domain (matches subdomains) or IPv4 CIDR per line</Quiet>}
          </Field>
        </Section>
      )}
      {tagged && source !== null && (
        <Section title="Tags" aside={!changing && !missingShown && <Button size="sm" variant="outline" disabled={out} onClick={() => setChanging(true)}>Change tags</Button>}>
          {changing ? (bundle !== null ? <TagPicker id={`${id}-tags`} bundle={bundle} picked={draft.tags} disabled={out} onChange={(tags) => set({ tags })} /> : <InspectStatus inspection={inspection} onRetry={retry} />)
            : <StoredTags tags={draft.tags} missing={missing} />}
          {tagsError !== null && <FieldError>{tagsError}</FieldError>}
        </Section>
      )}
      {source !== null && (
        <Section title={source.holds.kind === "bundle" ? "Bundle" : "Profile"}>
          <InspectLink to={{ kind: "source", id: source.id }} onSelect={onSelect} className="text-xs">{source.name}</InspectLink>
        </Section>
      )}
      <Section title="Used by"><UsedBy lists={[list]} view={view} servers={servers} focus={list.id} /></Section>
      {form.refusal !== null && form.refusal.field === null && <FieldError className="px-3 pb-2">{refusalWords(form.refusal)}</FieldError>}
      {nameError !== null && <FieldError className="px-3 pb-2">{nameError}</FieldError>}
      <FootNoAnswer unheard={form.unheard} status={form.failedWith} onRetry={form.retry} />
      <Footer clients={clients} interrupting={interrupting} dirty={form.dirty} out={out} can={can} saving={form.sending && form.way === "save"} slow={form.slow} word={SAVE_LIST}
        onDelete={profiled ? null : () => setDeleting(true)} onDiscard={discard} onSave={save} />
      {deleting && <DeleteDialog doomed={{ kind: "ruleList", ruleList: list }} view={view} servers={servers} list={serverList} onClose={() => setDeleting(false)} />}
    </div>
  )
}

/** A picked list's source's failing refresh, with its Retry. */
function SourceRefreshTrouble({ source }: { source: RuleSourceView }) {
  return <RefreshFailing refresh={useSourceRefresh(source)} />
}

/** A single URL's list: its source's settings, its matches and its routes. */
function SingleListPane({ list, source, view, servers }: { list: RuleListView; source: RuleSourceView; view: View; servers: Servers }) {
  const now = useNow()
  const clients = presentClients([list], view)
  const settings = useSourceSettings(source, view, list, SAVE_LIST, (interrupting) => noticeOf(clients, interrupting))
  const refresh = useSourceRefresh(source)
  const [deleting, setDeleting] = useState(false)
  const serverList = useRead(serversRead)
  const { form, out } = settings
  const trouble = listTrouble(list, source)
  return (
    <div className="flex min-w-0 flex-col" data-control={`${actions.ruleSource(source.id).control} ${actions.ruleList(list.id).control}`}>
      <Heading name={form.shown.name || source.name} start={form.shown.name} waits={out} subtitle={<KindWords source={source} list={list} now={now} />}
        refuse={(t) => (nameInUse(view.ruleLists, t, list.id) ? NAME_IN_USE : null)} onRename={(name) => form.edit({ name })} />
      {trouble?.kind === "empty" && <Trouble tone="bad" words="No entries">The list matches nothing.</Trouble>}
      <RefreshFailing refresh={refresh} />
      <Matches counts={list} />
      <Section title="URL & refresh">
        {settings.fields}
        <FetchSummary refresh={refresh} />
      </Section>
      <Section title="Used by"><UsedBy lists={[list]} view={view} servers={servers} focus={list.id} /></Section>
      <FootNoAnswer unheard={form.unheard} status={form.failedWith} onRetry={form.retry} />
      <Footer clients={clients} interrupting={settings.interrupting} dirty={form.dirty} out={out} can={settings.can} saving={form.sending && form.way === "save"} slow={form.slow} word={SAVE_LIST}
        onDelete={() => setDeleting(true)} onDiscard={form.discard} onSave={settings.save} />
      {deleting && <DeleteDialog doomed={{ kind: "ruleList", ruleList: list }} view={view} servers={servers} list={serverList} onClose={() => setDeleting(false)} />}
    </div>
  )
}

/* ───── a bundle or a profile ───── */

const ACTION_WORDS = { block: "Block", proxy: "Proxy", direct: "Direct" } as const

/** A bundle or a profile: its settings, its trouble, its lists, the routes that use them, and for a bundle Add list, for a profile
 * its order and Create split route. */
export function SourcePane({ source, view, servers, onSelect }: { source: RuleSourceView; view: View; servers: Servers; onSelect: (next: Inspect, seed?: string) => void }) {
  const navigate = useNavigate()
  const now = useNow()
  const lists = listsOf(source, view.ruleLists)
  const clients = presentClients(lists, view)
  const settings = useSourceSettings(source, view, null, SAVE, (interrupting) => noticeOf(clients, interrupting))
  const refresh = useSourceRefresh(source)
  const [deleting, setDeleting] = useState(false)
  const [details, setDetails] = useState(false)
  const serverList = useRead(serversRead)
  const { form, out } = settings
  const holds = source.holds
  const profile = holds.kind === "profile" ? holds : null
  const canSplit = profile !== null && profileLists(source, lists).length > 0
  const { inspection, retry } = useInspection(details && profile !== null ? { sourceId: source.id } : null)
  const ignored = inspection.kind === "read" && inspection.found.kind === "inspection" && inspection.found.format === "profile" ? inspection.found.profile.ignored : null
  const { dir, file } = addressParts(source)
  return (
    <div className="flex min-w-0 flex-col" data-control={`${actions.ruleSource(source.id).control} ${actions.refreshRuleSource(source.id).control}`}>
      <Heading name={form.shown.name || source.name} start={form.shown.name} waits={out} subtitle={`${profile ? "Profile" : "Bundle"} · ${dir}${file}`}
        refuse={() => null} onRename={(name) => form.edit({ name })} />
      <RefreshFailing refresh={refresh} />
      {source.fetch.missingTags.length > 0 && !refreshTroubled(source) && <Trouble tone="warn" words={`Missing ${source.fetch.missingTags.length === 1 ? "tag" : "tags"}: ${source.fetch.missingTags.join(", ")}`} />}
      <Section title="Lists" aside={profile === null
        ? <Button size="sm" variant="outline" onClick={() => onSelect({ kind: "new", into: source.id })}><ListPlusIcon />Add list</Button>
        : <Button size="sm" variant="outline" disabled={!canSplit} title={canSplit ? undefined : "No lists in this profile have entries yet"} onClick={() => void navigate(fromProfileRoute(source.id), { state: { inApp: true } })}><SplitIcon />Create split route</Button>}>
        {lists.length === 0 ? <Quiet className="text-xs">No lists yet</Quiet> : (
          <ul className="flex flex-col">
            {lists.map((l) => {
              const t = listTrouble(l, null)
              return (
                <li key={l.id}>
                  <button type="button" className="hover:bg-muted/50 focus-visible:ring-ring/50 flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs outline-none focus-visible:ring-2" onClick={() => onSelect({ kind: "list", id: l.id })}>
                    <span className="min-w-0 flex-1 truncate">{shortName(l, source)}{isNew(l, now) && <Quiet> · New</Quiet>}</span>
                    {t ? <Toned tone={t.tone} className="shrink-0 text-[11px]">{t.words}</Toned> : <Quiet className="shrink-0 tabular-nums">{compact(l.domainCount + l.ipCount)}</Quiet>}
                    <ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </Section>
      {profile !== null && (
        <Section title="Routing order">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Order</dt><dd>{(profile.order.length > 0 ? profile.order : ["block", "proxy", "direct"] as const).map((a) => ACTION_WORDS[a]).join(" → ")}</dd>
            <dt className="text-muted-foreground">Everything else</dt><dd>{ACTION_WORDS[profile.defaultExit]}</dd>
          </dl>
          <Collapsible open={details} onOpenChange={setDetails}>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground -ml-2.5 w-fit font-normal"><ChevronRightIcon className={cn("transition-transform", details && "rotate-90")} aria-hidden />Ignored fields</Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="text-xs">
              {ignored !== null ? <Quiet>{ignored.length > 0 ? ignored.join(", ") : "None"}</Quiet> : <InspectStatus inspection={inspection} onRetry={retry} />}
            </CollapsibleContent>
          </Collapsible>
        </Section>
      )}
      <Section title="URL & refresh">
        {settings.fields}
        <FetchSummary refresh={refresh} />
      </Section>
      <Section title="Used by"><UsedBy lists={lists} view={view} servers={servers} focus={null} /></Section>
      <FootNoAnswer unheard={form.unheard} status={form.failedWith} onRetry={form.retry} />
      <Footer clients={clients} interrupting={settings.interrupting} dirty={form.dirty} out={out} can={settings.can} saving={form.sending && form.way === "save"} slow={form.slow} word={SAVE}
        onDelete={() => setDeleting(true)} onDiscard={form.discard} onSave={settings.save} />
      {deleting && <DeleteDialog doomed={{ kind: "ruleSource", ruleSource: source }} view={view} servers={servers} list={serverList} onClose={() => setDeleting(false)} />}
    </div>
  )
}
