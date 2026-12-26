import { useEffect, useRef, useState, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { EyeIcon, EyeOffIcon, LinkIcon, ListIcon } from "lucide-react"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupTextarea } from "@/components/ui/input-group"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { ToggleGroupItem } from "@/components/ui/toggle-group"
import { DraftActions, NoAnswerRetry, useTried } from "@/components/commit"
import { Fold } from "@/components/fold"
import { FormDialog } from "@/components/form-dialog"
import { NAME_REFUSALS, NameEdit } from "@/components/name-edit"
import { failedWords, failureOf, ReadFailed, useRead } from "@/components/page"
import { NumberChoices } from "@/components/pickers"
import { ReplacementImpact } from "@/components/replacement-impact"
import { FaultIcon, Quiet, ToneNote } from "@/components/status"
import { actions, newId, type ItemWay } from "@/lib/api"
import { counted, DEFAULT_REFRESH, refreshWords } from "@/lib/format"
import { t } from "@/lib/i18n"
import { sourceTextRead, useServerIndex, useSourceUrl, useView } from "@/lib/queries"
import { losesGatewayServer } from "@/lib/slots"
import type { SourceId, SourceInput, SourceView, View } from "@/lib/schema"
import { readSourceText } from "@/lib/source-text"
import { USER_AGENTS } from "@/lib/user-agents"
import { nameInUse as nameInUseWords, refusalWords, requiredWords, type REFUSAL_WORDS } from "@/lib/troubles"
import { isPending, noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Form, FormView } from "@/lib/write"
import { cn } from "@/lib/utils"

const REFRESH_CHOICES = [3600, 3 * 3600, 6 * 3600, 12 * 3600, 86_400]
const REFRESH_OFF = "off"
const UA_CUSTOM = "custom"
type Remote = Extract<SourceView["origin"], { kind: "remote" }>

/** Marks the refresh interval a subscription gets by default. */
const DefaultMark = () => <span className="size-1.5 rounded-full bg-current" aria-hidden />

/** The input group centers the mark vertically as the text area grows. */
export function TextMark({ kind, label, count = null }: { kind: "url" | "pasted"; label: string; count?: number | null }) {
  return (
    <span role="img" aria-label={label} title={label} className="text-muted-foreground absolute right-2.5 flex items-center gap-1 text-2xs tabular-nums [&_svg]:size-3.5">
      {kind === "url" ? <LinkIcon aria-hidden /> : <><ListIcon aria-hidden />{count}</>}
    </span>
  )
}

export type UrlCheck = { kind: "empty" } | { kind: "ok"; url: string } | { kind: "invalid"; reason: string }

/** A source URL as typed: surrounding spaces dropped, then an https address with a host, or why not. */
export function checkUrl(text: string): UrlCheck {
  const trimmed = text.trim()
  if (!trimmed) return { kind: "empty" }
  if (!/^https:\/\//i.test(trimmed)) return { kind: "invalid", reason: t("refusal.notHttps") }
  if (!URL.canParse(trimmed) || !new URL(trimmed).hostname) return { kind: "invalid", reason: t("source.noHost") }
  return { kind: "ok", url: trimmed }
}

/** How often a subscription is fetched, one field: zero follows the default, and paused is Off. */
export type Refresh = { seconds: number; paused: boolean }
/** What a subscription's fetching takes, in the Add dialog and in a stored source's settings alike. */
type Fetching = { userAgent: string; splitRealitySni: boolean; refresh: Refresh }

const nameInUse = (view: View | undefined, name: string, self: SourceId | null) =>
  name.trim() !== "" && view?.sources.some((s) => s.id !== self && s.name.trim().toLowerCase() === name.trim().toLowerCase()) === true

/** The refresh interval: the provider's default marked, or else the daemon's fixed 6 h, Off for paused. Zero takes the default, so
 * its button is the one on, and choosing its button takes the default again. */
export function RefreshField({ id, value, provider, disabled, refused = null, onChange }: { id: string; value: Refresh; provider: number | null; disabled: boolean; refused?: string | null; onChange: (refresh: Refresh) => void }) {
  const fallback = provider ?? DEFAULT_REFRESH
  const shown = value.seconds === 0 ? fallback : value.seconds
  const refreshLabel = t("refresh.label")
  return (
    <Field>
      <FieldLabel>{refreshLabel}<Quiet className="inline-flex items-center gap-1 font-normal"><DefaultMark />{t("source.default")}</Quiet></FieldLabel>
      <NumberChoices label={refreshLabel} offered={REFRESH_CHOICES} kept={[fallback, shown]} value={value.paused ? REFRESH_OFF : String(shown)} disabled={disabled}
        invalid={refused !== null} describedBy={refused !== null ? `${id}-error` : undefined}
        word={(s) => <>{refreshWords(s)}{s === fallback && <DefaultMark />}</>}
        title={(s) => (s !== fallback ? undefined : provider !== null ? t("source.defaultProviderTitle") : t("source.default"))}
        onPick={(v) => onChange(v === REFRESH_OFF ? { ...value, paused: true } : { paused: false, seconds: Number(v) === fallback ? 0 : Number(v) })}>
        <ToggleGroupItem className="min-w-10 justify-center px-2" value={REFRESH_OFF} aria-invalid={refused !== null || undefined}>{t("refresh.off")}</ToggleGroupItem>
      </NumberChoices>
      {refused !== null && <FieldError id={`${id}-error`}>{refused}</FieldError>}
    </Field>
  )
}

/** The User-Agent: a known one from the list, or Custom with its own field. */
function UserAgentField({ id, value, disabled, refused = null, onChange }: { id: string; value: string; disabled: boolean; refused?: string | null; onChange: (userAgent: string) => void }) {
  const [custom, setCustom] = useState(false)
  const choice = custom || !USER_AGENTS.includes(value) ? UA_CUSTOM : value
  return (
    <Field>
      <FieldLabel htmlFor={id}>User-Agent</FieldLabel>
      <Select value={choice} disabled={disabled} onValueChange={(v) => { if (v === UA_CUSTOM) { setCustom(true) } else { setCustom(false); onChange(v) } }}>
        <SelectTrigger id={id} aria-label="User-Agent" className={cn("w-full", choice !== UA_CUSTOM && "font-mono")} aria-invalid={(refused !== null && choice !== UA_CUSTOM) || undefined}
          aria-describedby={refused !== null && choice !== UA_CUSTOM ? `${id}-error` : undefined}><SelectValue /></SelectTrigger>
        <SelectContent>
          {USER_AGENTS.map((ua) => <SelectItem key={ua} value={ua} className="font-mono">{ua}</SelectItem>)}
          <SelectItem value={UA_CUSTOM}>{t("source.custom")}</SelectItem>
        </SelectContent>
      </Select>
      {choice === UA_CUSTOM && <Input className="font-mono" aria-label={t("source.customUa")} value={value} placeholder="App/1.0" readOnly={disabled} onChange={(e) => onChange(e.target.value)}
        aria-invalid={refused !== null || undefined} aria-describedby={refused !== null ? `${id}-error` : undefined} />}
      {refused !== null && <FieldError id={`${id}-error`}>{refused}</FieldError>}
    </Field>
  )
}

function RealitySniField({ id, value, disabled, onChange }: { id: string; value: boolean; disabled: boolean; onChange: (splitRealitySni: boolean) => void }) {
  return (
    <Field className="gap-1">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <FieldLabel htmlFor={id}>{t("source.splitRealitySni")}</FieldLabel>
        <Switch id={id} checked={value} disabled={disabled} onCheckedChange={onChange} aria-describedby={`${id}-about`} />
      </div>
      <FieldDescription id={`${id}-about`}>{t("source.splitRealitySniHint")}</FieldDescription>
    </Field>
  )
}

// ───── a stored source ─────

/** A stored source's settings as one form: what its dialog holds, and its name as stored, since a rename from the heading is a
 * single control of its own. Its URL is null while it keeps what is stored, unseen, and the text that replaces it otherwise: fixed
 * as typed, never by a later read. A pasted source's text is its servers as last read, `pasted`, empty until read, and empty text
 * keeps what is stored. */
type SourceDraft = Fetching & { name: string; url: string | null; text: string }

/** A pasted source's servers as one document, and the source's revision it was read at. */
type PastedText = { text: string; revision: number }

const storedDraft = (source: SourceView, pasted?: PastedText): SourceDraft => {
  const remote = source.origin.kind === "remote" ? source.origin : null
  return {
    name: source.nameSet ? source.name : "", url: null, text: pasted?.text ?? "",
    userAgent: remote?.userAgent ?? USER_AGENTS[0], splitRealitySni: remote?.splitRealitySni ?? false, refresh: { seconds: remote?.refreshEverySeconds ?? 0, paused: remote?.paused ?? false },
  }
}

/** A source's conflict names each touched field that moved; a URL and pasted text are never printed. */
function printSource(field: keyof SourceDraft, value: SourceDraft[keyof SourceDraft]): string | null {
  switch (field) {
    case "url": case "text": return null
    case "name": return t("source.printName", { value: value as string })
    case "userAgent": return t("source.printUa", { value: value as string })
    case "splitRealitySni": return value ? t("source.sniSeparate") : t("source.sniMerged")
    case "refresh": {
      const { seconds, paused } = value as Refresh
      return paused ? t("source.printRefreshOff") : seconds === 0 ? t("source.printRefreshDefault") : t("source.printRefresh", { value: refreshWords(seconds) })
    }
  }
}

/** The refusals of a subscription's new URL, fetched and checked before it is stored: each stands under the URL, whatever else
 * the Save changed. */
const URL_REASONS: ReadonlySet<string> = new Set(["fetchFailed", "subscriptionEnded", "reviewExpired", "noUsableServers", "unreadableText", "tooLarge", "subscriptionLimit", "notHttps", "urlMissing", "duplicateUrl"])

/** The field a refusal of a Save stands under: a new URL's check under the URL, a reviewed replacement's impact under none. */
function sourceFieldOf(reason: string, changed: ReadonlySet<keyof SourceDraft>): keyof SourceDraft | undefined {
  if (reason === "replacementImpact") return undefined
  if (changed.has("url") && URL_REASONS.has(reason)) return "url"
  return changed.size === 1 ? [...changed][0] : undefined
}

/** `pasted`: a pasted source's servers as the form shows them, once read, so a Save of text edited over them is refused when another
 * writer changed the servers since, never saved over what it didn't show. */
function sourceForm(source: SourceView, pasted?: PastedText): Form<SourceDraft, SourceInput, SourceView, ItemWay> {
  const kind = source.origin.kind
  return {
    action: actions.source(source.id),
    way: "save",
    what: source.name,
    blank: storedDraft(source, pasted),
    stored: (data) => {
      const stored = (data as View | undefined)?.sources.find((s) => s.id === source.id)
      return stored ? { value: storedDraft(stored, pasted), revision: stored.revision } : null
    },
    pinRevision: pasted?.revision,
    body: (shown) => {
      if (kind === "manual") return { name: shown.name, origin: { kind, text: shown.text.trim() ? shown.text : null } }
      const url = checkUrl(shown.url ?? "")
      return { name: shown.name, origin: { kind, url: url.kind === "ok" ? url.url : null, userAgent: shown.userAgent, splitRealitySni: shown.splitRealitySni, refreshEverySeconds: shown.refresh.seconds, paused: shown.refresh.paused } }
    },
    print: printSource,
    /* The daemon's refusal names no field. The page's draft does: a write that changed one field was refused for it, and stands
     * under it, as a new URL's check does under the URL; one that changed several is a toast, and the form stays as typed. A new
     * URL's impact stands in the dialog, for its confirmation. */
    shows: (refusal, changed) => refusal.reason === "replacementImpact" || sourceFieldOf(refusal.reason, changed) !== undefined,
    fieldOf: sourceFieldOf,
    resentWhy: t("source.changedSinceSave"),
    /* Its no answer is the dialog's line, with its Retry, while the dialog is open. */
    ownsNoAnswer: true,
  }
}

/** A rename's body: the name over the source as stored, every other field kept. */
const renamed = (source: SourceView, name: string): SourceInput => sourceForm(source).body({ ...storedDraft(source), name }, null)

/** A stored source's tab: its heading around its name, which opens the settings, and its table. */
type Tab = {
  /** `held`: a write of the source is out, so its Delete waits. */
  heading: (name: ReactNode, openSettings: () => void, held: boolean) => ReactNode
  below: ReactNode
}

/** The stored URL carries a token, so it is a read of its own, asked only when the reader asks to see it. */
export function UrlReveal({ shown, reveal, read, disabled, onReveal }: { shown: boolean; reveal: boolean; read: Pick<ReturnType<typeof useSourceUrl>, "isError" | "isFetching" | "error" | "refetch">; disabled: boolean; onReveal: (on: boolean) => void }) {
  if (reveal && read.isError && !read.isFetching) {
    const words = failedWords(read.error)
    return (
      <InputGroupButton size="icon-xs" aria-label={t("source.urlRetry", { words })} title={words} disabled={disabled} onClick={() => void read.refetch()}><FaultIcon tone="bad" muted /></InputGroupButton>
    )
  }
  const reading = reveal && read.isFetching
  const toggleLabel = shown ? t("source.hideUrl") : t("source.showUrl")
  return (
    <InputGroupButton size="icon-xs" aria-label={toggleLabel} title={toggleLabel} disabled={reading || disabled} aria-busy={reading || undefined}
      onClick={() => onReveal(!shown)}>
      {reading ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : shown ? <EyeOffIcon /> : <EyeIcon />}
    </InputGroupButton>
  )
}

/** One opening of a source's settings, as its tab keeps it: the control's `saved` count then. */
type Opening = { readonly saved: number }

/** What one opening draws, from the store's form. `unheard`: its Save ended with no answer and is kept, so "Request timed out" and
 * its Retry. `sending`: its Save's attempts are out, unanswered, and nothing closes it, 30 s at most. `waiting`: a write of the source
 * is out and its Save isn't sending, so it is read-only and closes as ever. */
type Drawn = "editing" | "unheard" | "sending" | "waiting"

function drawn(form: FormView<SourceDraft, ItemWay>): Drawn {
  if (form.phase === "out") return form.sending && form.way === "save" ? "sending" : "waiting"
  return form.unheard ? "unheard" : "editing"
}

/** A pasted source's servers as last read, which stand while a newer read is out, so a conflict's read empties no field. Read as
 * its Settings open, and again at each revision of the source. */
function usePastedText(source: SourceView, pasted: boolean) {
  const read = useRead(sourceTextRead(source.id, source.revision, pasted))
  const fresh = read.state === "read" ? { text: read.data, revision: source.revision } : undefined
  const [kept, setKept] = useState(fresh)
  if (fresh !== undefined && (kept === undefined || fresh.text !== kept.text || fresh.revision !== kept.revision)) setKept(fresh)
  return { read: kept, failed: failureOf(read) }
}

/** One opening of a source's settings: the form, and what this opening alone keeps, Advanced, the eye and whether URL text was typed
 * here. A pasted source's servers are read as it opens and shown whole, to edit in place. Its tab draws it only until a Save of its
 * draft lands, so nothing in it runs after that. */
function SourceSettings({ source, onClose }: { source: SourceView; onClose: () => void }) {
  const remote: Remote | null = source.origin.kind === "remote" ? source.origin : null
  const pasted = source.origin.kind === "manual"
  /* The source's revision the eye was turned on at: once the page sees the source change, the eye is off. */
  const [eye, setEye] = useState<number | null>(null)
  const servers = usePastedText(source, pasted)
  const index = useServerIndex()
  const view = useView()
  const form = useForm(sourceForm(source, servers.read))
  const state = drawn(form)
  const out = form.phase === "out"
  const [advanced, setAdvanced] = useState(false)
  /* URL text typed in this opening shows as typed; text kept from an earlier opening is dots until the eye shows it. */
  const [typed, setTyped] = useState(false)
  const draft = form.shown
  const shows = eye === source.revision && !out
  const read = useSourceUrl(source.id, source.revision, remote !== null && shows && draft.url === null)
  const set = (patch: Partial<SourceDraft>) => form.edit(patch)
  const url = checkUrl(draft.url ?? "")
  /* The one field a refused Save changed, where its refusal stands until the next edit. */
  const refusedAt = form.refusal?.field ?? null
  const refusal = (field: keyof SourceDraft) => (refusedAt === field && form.refusal !== null ? refusalWords(form.refusal) : null)
  const urlReason = url.kind === "invalid" ? url.reason : refusal("url")
  /* A new URL whose list would take servers from what uses them: its uses, and Save sends the same reviewed body with the token
   * that confirms it, under a new key. An edit drops the refusal, and its token with it. */
  const impact = form.refusal?.reason === "replacementImpact" ? form.refusal.replacement ?? null : null
  /* The same URL can be checked again after a failed fetch, an ended subscription or an expired review. */
  const refusalHolds = form.refusal !== null && !["fetchFailed", "subscriptionEnded", "reviewExpired"].includes(form.refusal.reason) && impact === null
  const canSave = form.dirty && !out && !refusalHolds
  const noAgent = draft.userAgent.trim() === ""
  const noText = pasted && draft.text.trim() === ""
  const [tried, mark] = useTried(noAgent || noText)
  const agentReason = refusal("userAgent") ?? (tried && noAgent ? requiredWords() : null)
  const textReason = refusal("text") ?? (tried && noText ? requiredWords() : null)
  /* With no edit since a Save got no answer, Save is that Save's Retry: its key, its bytes and the revision it was sent at. */
  const save = () => {
    if (url.kind === "invalid" || noAgent || noText) mark()
    else if (form.retries) form.retry()
    else if (impact !== null) form.press((body) => ({ ...body, confirmReplacement: impact.confirmation }))
    else form.press()
  }
  /* Closing drops what wasn't saved, with the Save's Retry when it had no answer. A rename or Delete out meanwhile is left alone. */
  const close = () => {
    form.discard()
    onClose()
  }
  const shownUrl = draft.url === null ? (shows ? (read.data ?? "") : "") : typed || shows ? draft.url : ""
  /* Emptied, the stored URL is kept and masked again; put back as the eye showed it, it is kept too. */
  const typeUrl = (text: string) => {
    if (text === "") setEye(null)
    if (text === "" || (read.data !== undefined && text === read.data)) return set({ url: null })
    setTyped(true)
    set({ url: text })
  }
  const f = `source-${source.id}`
  return (
    <FormDialog title={t("nav.settings")} description={source.name} described held={state === "sending"} dirty={form.dirty} kept={state !== "editing"} onClose={close}>
      <div className="flex flex-col gap-4">
        <FieldGroup className="gap-4">
          {remote && (
            <>
              <Field>
                <FieldLabel htmlFor={`${f}-url`}>URL</FieldLabel>
                <InputGroup>
                  <InputGroupInput id={`${f}-url`} type="url" className="font-mono" autoComplete="off" value={shownUrl} placeholder={remote.host ? `https://${remote.host}/•••` : "••••••••••••••••"} readOnly={out}
                    aria-invalid={urlReason !== null || undefined} aria-describedby={urlReason !== null ? `${f}-url-error` : undefined}
                    onChange={(e) => typeUrl(e.target.value)} />
                  {(draft.url === null || !typed) && (
                    <InputGroupAddon align="inline-end">
                      <UrlReveal shown={shows} reveal={shows && draft.url === null} read={read} disabled={out} onReveal={(on) => setEye(on ? source.revision : null)} />
                    </InputGroupAddon>
                  )}
                </InputGroup>
                {urlReason !== null && <FieldError id={`${f}-url-error`}>{urlReason}</FieldError>}
              </Field>
              <RefreshField id={`${f}-refresh`} value={draft.refresh} provider={remote.provider.suggestedRefreshSeconds} disabled={out} refused={refusal("refresh")} onChange={(refresh) => set({ refresh })} />
            </>
          )}
          {remote && (
            <Fold label={t("source.advanced")} open={advanced || agentReason !== null} disabled={out} onOpenChange={setAdvanced}>
              <div className="grid gap-4">
                <UserAgentField id={`${f}-ua`} value={draft.userAgent} disabled={out} refused={agentReason} onChange={(userAgent) => set({ userAgent })} />
                <RealitySniField id={`${f}-sni`} value={draft.splitRealitySni} disabled={out} onChange={(splitRealitySni) => set({ splitRealitySni })} />
              </div>
            </Fold>
          )}
          {pasted && (
            <Field>
              <FieldLabel htmlFor={`${f}-text`}>{t("server.tableLabel")}</FieldLabel>
              {servers.failed && <ReadFailed {...servers.failed} place="row" />}
              {servers.read === undefined ? (!servers.failed && <span role="status" aria-label={t("server.loadingServers")}><Skeleton className="h-40 w-full rounded-md" /></span>) : (
                <InputGroup>
                  <InputGroupTextarea id={`${f}-text`} className="read-only:text-muted-foreground max-h-80 min-h-40 font-mono" value={draft.text} placeholder={t("source.pasteLinksOrJson")} spellCheck={false} readOnly={out}
                    aria-invalid={textReason !== null || undefined} aria-describedby={textReason !== null ? `${f}-text-error ${f}-text-about` : `${f}-text-about`}
                    onChange={(e) => set({ text: e.target.value })} />
                </InputGroup>
              )}
              {textReason !== null && <FieldError id={`${f}-text-error`}>{textReason}</FieldError>}
              {form.changed.has("text") && losesGatewayServer(view.data, index, (s) => s.source === source.id) &&
                <ToneNote tone="warn">{t("gateway.editServers")}</ToneNote>}
            </Field>
          )}
        </FieldGroup>
        {impact !== null && <ReplacementImpact id={`${f}-impact`} usedBy={impact.usedBy} view={view.data} />}
        {state === "unheard" && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={form.retry} />}
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
          {pasted && <FieldDescription id={`${f}-text-about`} className="min-w-0 flex-[1_1_10rem] text-xs">{t("source.pastedDescription")}</FieldDescription>}
          <DraftActions closes submit={impact === null} busy={state === "sending"} spinning={form.way === "save"} canSave={canSave} discardLabel={t("commit.cancel")} saveLabel={impact !== null ? t("source.replaceAnyway") : undefined} onSave={save} />
        </div>
      </div>
    </FormDialog>
  )
}

/* The heading's rename is a single control, as a slot's is, whose refusal and conflict are toasts. The source's Delete is a third
 * way into its one write, beside the settings' Save, so each spins only for its own press and waits while another is out. */
function StoredSource({ source, tab }: { source: SourceView; tab: Tab }) {
  const view = useView()
  const rename = useControl(actions.source(source.id), "rename")
  const pressRename = (name: string, canDraw: () => boolean) => rename.press(renamed(source, name), {
    what: source.name, precondition: { kind: "replace", revision: source.revision },
    /* A refused name is its field's to draw while the field can, and otherwise its toast's. */
    shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && canDraw(),
    conflict: (data) => {
      const then = (data as View).sources.find((s) => s.id === source.id)
      if (!then) return null
      return { kind: "control", theirs: then.name, mine: name, again: { pressed: renamed(then, name), precondition: { kind: "replace", revision: then.revision } } }
    },
  })
  const [opening, setOpening] = useState<Opening | null>(null)
  const openSettings = () => setOpening({ saved: rename.saved })
  const base = storedDraft(source)
  const pasted = source.origin.kind === "manual"
  const nameControl = (
    /* A subscription's name may be cleared, to follow its provider's again; pasted servers keep one. */
    <NameEdit lines={3} shown={rename.sent?.name || source.name} start={base.name} placeholder={pasted ? undefined : source.name} pending={isPending(rename.phase) && rename.way === "rename"} waits={isPending(rename.phase)}
      refuse={(text) => (nameInUse(view.data, text, source.id) ? "nameTaken" : null)} refusal={rename.refusal} onCommit={pressRename} />
  )
  return (
    <div className="flex flex-1 flex-col gap-4">
      {tab.heading(nameControl, () => openSettings(), rename.phase === "out")}
      {tab.below}
      {/* An opening a Save of its draft has landed for is drawn no more, so it closes in the render that sees the landing. */}
      {opening !== null && opening.saved === rename.saved && <SourceSettings source={source} onClose={() => setOpening(null)} />}
    </div>
  )
}

/** A source's tab: its heading, then its servers. Its settings open in a dialog. */
export function SourceDetails({ sub, heading, below }: { sub: SourceView; heading: Tab["heading"]; below: Tab["below"] }) {
  return <StoredSource key={sub.id} source={sub} tab={{ heading, below }} />
}

// ───── Add source ─────

/** What Add source holds: the one field, a pasted source's name, and a subscription's fetching under Advanced. */
type AddDraft = Fetching & { text: string; name: string }
const BLANK_ADD: AddDraft = { text: "", name: "", userAgent: USER_AGENTS[0], splitRealitySni: false, refresh: { seconds: 0, paused: false } }

/** The field each of the daemon's refusals of an add is about. */
const ADD_FIELDS: Partial<Record<keyof typeof REFUSAL_WORDS, keyof AddDraft>> = {
  textMissing: "text", urlMissing: "text", notHttps: "text", unreadableText: "text", noUsableServers: "text",
  nameMissing: "name", badUserAgent: "userAgent", badRefresh: "refresh",
}

/** The add as sent: a subscription from one https URL, else the text as pasted. */
function addBody(shown: AddDraft): SourceInput {
  const typed = readSourceText(shown.text)
  if (typed.kind === "url") return { name: "", origin: { kind: "remote", url: typed.url, userAgent: shown.userAgent, splitRealitySni: shown.splitRealitySni, refreshEverySeconds: shown.refresh.seconds, paused: shown.refresh.paused } }
  return { name: shown.name, origin: { kind: "manual", text: shown.text } }
}

/** One opening of Add source. Its control is the opening's own, so its draft, its "Request timed out" and its toast stay with it
 * while the id it adds at, the store's, changes. A key belongs to the whole request as sent: an Add of what the add with no answer sent
 * sends that request under its key, so an add that landed is found, not made twice; an Add of anything else is a new add, at a new
 * id under a new key. Answered, it closes onto the new source or the next onboarding step, and so does the last Add pressed when it lands later,
 * sent again by its toast's Retry or found by a read. An earlier Add that lands is a source of its own, and the dialog stays with
 * the last. */
function AddSource({ opening, onAdded, onClose }: { opening: string; onAdded?: () => boolean; onClose: () => void }) {
  const navigate = useNavigate()
  const view = useView()
  const form = useForm<AddDraft, SourceInput, SourceView>({
    action: actions.addSource(opening), what: t("shell.title.source"), blank: BLANK_ADD,
    stored: () => null, body: addBody, print: () => null, shows: () => true, fieldOf: (reason) => ADD_FIELDS[reason as keyof typeof REFUSAL_WORDS],
    /* Its no answer is the dialog's line, with its Retry, while the dialog is open. */
    ownsNoAnswer: true,
  })
  const out = form.phase === "out"
  const [advanced, setAdvanced] = useState(false)
  const draft = form.shown
  const typed = readSourceText(draft.text)
  const pasted = typed.kind === "pasted"
  const added = !isPending(form.phase) && form.made !== null && view.data?.sources.some((s) => s.id === form.made) === true ? form.made : undefined
  useEffect(() => {
    if (added === undefined) return
    onClose()
    if (onAdded) requestAnimationFrame(() => { if (!onAdded()) navigate(`/sources/${added}`) })
    else navigate(`/sources/${added}`)
  })
  const noText = typed.kind === "empty"
  const noName = pasted && draft.name.trim() === ""
  const noAgent = typed.kind === "url" && draft.userAgent.trim() === ""
  const [tried, mark] = useTried(noText || noName || noAgent)
  const refused = (...fields: (string | null)[]) => (form.refusal && fields.includes(form.refusal.field) ? refusalWords(form.refusal) : null)
  const problem = typed.kind === "refused" ? typed.reason : refused("text", null) ?? (tried && noText ? requiredWords() : null)
  const nameProblem = pasted && nameInUse(view.data, draft.name, null) ? nameInUseWords() : refused("name") ?? (tried && noName ? requiredWords() : null)
  const agentProblem = refused("userAgent") ?? (tried && noAgent ? requiredWords() : null)
  const refreshProblem = refused("refresh")
  const add = () => {
    if (noText || noName || noAgent || problem !== null || nameProblem !== null) mark()
    else form.press()
  }
  /* With no answer the field is the reader's again, in focus. */
  const field = useRef<HTMLTextAreaElement>(null)
  const unanswered = noAnswer(form.phase)
  useEffect(() => { if (unanswered) field.current?.focus() }, [unanswered])
  const f = `add-${opening}`
  return (
    <FormDialog title={t("source.addTitle")} description={t("source.addDescription")} held={out} dirty={form.dirty} givesBack={added === undefined} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4">
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor={`${f}-source`}>{t("source.urlOrServers")}</FieldLabel>
            <InputGroup className="relative">
              <InputGroupTextarea ref={field} id={`${f}-source`} className={cn("read-only:text-muted-foreground max-h-48 pr-10 font-mono", draft.text !== "" && "min-h-0")} value={draft.text} placeholder={"https://…\nvless:// ss:// trojan:// …"} spellCheck={false}
                readOnly={out} aria-invalid={problem !== null || undefined}
                aria-describedby={problem !== null ? `${f}-source-error` : unanswered ? `${f}-no-answer` : undefined}
                onChange={(e) => form.edit({ text: e.target.value })} />
              {typed.kind === "url" ? <TextMark kind="url" label="URL" />
                : typed.kind === "pasted" ? <TextMark kind="pasted" label={typed.links === null ? t("source.pastedText") : counted(typed.links, "link")} count={typed.links} /> : null}
            </InputGroup>
            {problem !== null && <FieldError id={`${f}-source-error`}>{problem}</FieldError>}
            {/* The field keeps the keys while the add is out again, as it does while it waits. */}
            {problem === null && unanswered && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={() => { field.current?.focus(); form.retry() }} />}
          </Field>
          {pasted && (
            <Field className="max-w-60">
              <FieldLabel htmlFor={`${f}-name`}>{t("server.col.name")}</FieldLabel>
              <Input id={`${f}-name`} className="read-only:text-muted-foreground" value={draft.name} readOnly={out} aria-invalid={nameProblem !== null || undefined} aria-describedby={nameProblem !== null ? `${f}-name-error` : undefined}
                onChange={(e) => form.edit({ name: e.target.value })} />
              {nameProblem !== null && <FieldError id={`${f}-name-error`}>{nameProblem}</FieldError>}
            </Field>
          )}
          {typed.kind === "url" && (
            <Fold label={t("source.advanced")} open={advanced || agentProblem !== null || refreshProblem !== null} disabled={out} onOpenChange={setAdvanced}>
              <FieldGroup className="gap-4">
                <div className="grid gap-4">
                  <UserAgentField id={`${f}-ua`} value={draft.userAgent} disabled={out} refused={agentProblem} onChange={(userAgent) => form.edit({ userAgent })} />
                  <RealitySniField id={`${f}-sni`} value={draft.splitRealitySni} disabled={out} onChange={(splitRealitySni) => form.edit({ splitRealitySni })} />
                </div>
                <RefreshField id={`${f}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refreshProblem} onChange={(refresh) => form.edit({ refresh })} />
              </FieldGroup>
            </Fold>
          )}
        </FieldGroup>
        <DraftActions closes busy={out} canSave={form.refusal === null} discardLabel={t("commit.cancel")} saveLabel={t("commit.add")} onSave={add} className="justify-end" />
      </div>
    </FormDialog>
  )
}

/** Adding a source: what opens one, and its dialog. A second can't open meanwhile, since the dialog is modal. */
export function useSourceAdding() {
  const [opening, setOpening] = useState<{ id: string; onAdded?: () => boolean } | null>(null)
  const open = (onAdded?: () => boolean) => setOpening((o) => o ?? { id: newId(), onAdded })
  const dialog = opening !== null && <AddSource key={opening.id} opening={opening.id} onAdded={opening.onAdded} onClose={() => setOpening(null)} />
  return { open, dialog }
}
