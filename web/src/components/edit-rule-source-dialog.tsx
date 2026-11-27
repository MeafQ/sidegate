import { useId, useState } from "react"
import { RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Actions, everyOf, Limits, NameField, nameInUse, splitsOf, useCloseOnSave } from "@/components/rule-list-form"
import { NAME_IN_USE, REQUIRED, refusalWords } from "@/lib/troubles"
import { whyFailed } from "@/components/rule-list"
import { checkUrl, NoAnswer, RefreshField, SettingsDialog, UrlReveal, type Refresh } from "@/components/source-details"
import { Quiet, Toned } from "@/components/status"
import { actions, type ItemWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, counted, refreshWords } from "@/lib/format"
import { useRuleSourceUrl } from "@/lib/queries"
import { listsOf, maskedUrl, sourceFailing } from "@/lib/rule-sources"
import { DEEPLINK_WORDS, isDeeplink } from "@/lib/rule-text"
import type { RuleListView, RuleSourceUpdate, RuleSourceView, View } from "@/lib/schema"
import { listed } from "@/lib/slots"
import { useControl, useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"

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

/** One opening of a rule source's settings: a bundle's or a profile's, or a single URL's, which is its one list's. A Save of it closes. */
export function EditRuleSource({ source, view, list = null, onClose }: { source: RuleSourceView; view: View; list?: RuleListView | null; onClose: () => void }) {
  const id = useId()
  const form = useForm(sourceForm(source))
  const { saved } = useControl(actions.ruleSource(source.id), "save")
  useCloseOnSave(saved, onClose)
  const out = form.phase === "out"
  const draft = form.shown
  const refusedAt = (field: keyof SourceDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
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
    <SettingsDialog title={title} description={source.name} held={form.sending && form.way === "save"} dirty={form.dirty} onClose={close} className="sm:max-w-lg">
      <div className="flex flex-col gap-4" data-control={actions.ruleSource(source.id).control}>
        {splits.length > 0 && <Quiet className="-mt-2 text-xs/relaxed [overflow-wrap:anywhere]">Used by {listed(splits)}</Quiet>}
        <FieldGroup className="gap-4">
          <NameField id={`${id}-name`} value={draft.name} disabled={out} error={nameError} onChange={(name) => form.edit({ name })} />
          <SourceUrlField id={id} source={source} value={draft.url} disabled={out} refused={refusedAt("url")} onType={(next) => form.edit({ url: next })} onKeep={() => form.edit({}, ["url"])} />
          <RefreshField id={`${id}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />
          <FetchSummary source={source} counts={list === null ? null : { domains: list.domainCount, ips: list.ipCount }} />
        </FieldGroup>
        {form.refusal !== null && form.refusal.field === null && <FieldError>{refusalWords(form.refusal)}</FieldError>}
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
