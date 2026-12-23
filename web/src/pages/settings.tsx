import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { useLocation } from "react-router"
import { EyeIcon, EyeOffIcon, InfoIcon, RouterIcon, Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Switch } from "@/components/ui/switch"
import { ExternalLink, Fact, Tip } from "@/components/card"
import { BusyButton, DraftActions, NoAnswerRetry, StillSaving } from "@/components/commit"
import { giveFocusBack } from "@/components/delete-dialog"
import { LeaveDialog, useLeaveBlocker } from "@/components/discard-dialog"
import { DialogDrafts } from "@/components/form-dialog"
import { BLOCK_GAP, ReadFailed, Unread, firstControl, useRead, useRecovered, type Read } from "@/components/page"
import { UNIFI_PART } from "@/components/app-shell"
import { DialogMedia } from "@/components/manifest"
import { NumberChoices } from "@/components/pickers"
import { ResourcesCard } from "@/components/resources"
import { Quiet, TONE_TEXT, Toned } from "@/components/status"
import { SidegateVersion, UpdatesCard, VersionLine, VersionWaiting } from "@/components/update"
import { UNIFI_SETTINGS, actions } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { fingerPointer, focusLost, usable, useKeysBack } from "@/lib/focus"
import { ago, every } from "@/lib/format"
import { t } from "@/lib/i18n"
import { settingsRead, stateRead } from "@/lib/queries"
import type { HostCapabilities, Settings, SettingsView, UpdatePreferences, View } from "@/lib/schema"
import { isFeatureUnsupported, missingWords } from "@/lib/slots"
import { UNIFI_TROUBLES, isVpnClient, unifiStanding, type UnifiStanding } from "@/lib/troubles"
import { isPending, noAnswer, useControl, useControlOwningNoAnswer, useForm, useUnsaved } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

/** Reports whether an editor holds a draft a leave would drop, and how to drop it. */
type OnDraft = (discard: (() => void) | null) => void

// ───── UniFi ─────

/** What the heading's router says: UniFi's trouble in its colour, green once UniFi answered the key, faint before anything is known. */
function routerTone(standing: UnifiStanding | null): string {
  if (standing?.kind === "trouble") return TONE_TEXT[UNIFI_TROUBLES[standing.trouble].tone]
  return standing?.kind === "answered" ? "text-success" : "text-muted-foreground/40"
}

/** The card's top line, as a slot box's: the router where the box has its dot, the name, UniFi's trouble in its colour, and Open in
 * UniFi at the end. While the key has worked since the daemon started, the trouble's words open a card with when it last did. */
function UnifiHeading({ state }: { state: Read<View> }) {
  const now = useNow()
  const view = state.state === "read" ? state.data : undefined
  const standing = view ? unifiStanding(view) : null
  const trouble = standing?.kind === "trouble" ? UNIFI_TROUBLES[standing.trouble] : null
  const lastWorked = standing?.kind === "trouble" ? standing.lastWorked : null
  return (
    <div data-slot="unifi-heading" className="flex min-h-6 min-w-0 flex-wrap items-center gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <RouterIcon aria-hidden className={cn("size-4 shrink-0", routerTone(standing))} />
        <CardTitle>UniFi</CardTitle>
      </div>
      {state.state === "failed" && <Unread words={t("settings.unavailable")} />}
      {standing?.kind === "optional" && <Quiet>{UNIFI_TROUBLES.noKey.words}</Quiet>}
      {trouble && (lastWorked
        ? <Fact lines={[{ name: t("refresh.lastWorked"), words: ago(lastWorked, now) }]} side="right" level className="-my-0.5 justify-center"><Toned tone={trouble.tone}>{trouble.words}</Toned></Fact>
        : <Toned tone={trouble.tone}>{trouble.words}</Toned>)}
      {/* The green router says it in words too, so the state never rests on colour alone. */}
      {standing?.kind === "answered" && <span className="text-success">{t("settings.connected")}</span>}
      <Tip lines={[{ words: t("slots.openUnifiSettings") }]}>
        <Button asChild size="icon" variant="ghost" className="text-muted-foreground hover:text-foreground -my-1 -mr-1.5 ml-auto">
          <ExternalLink href={UNIFI_SETTINGS} label={t("slots.openUnifiSettings")} />
        </Button>
      </Tip>
    </div>
  )
}

const KEY_FIELD = "unifi-key"
/** Where a recovered state read's Retry hands its keys: the key field, but not under a finger, whose keyboard it would bring up. */
const keyFieldBack = () => (fingerPointer() ? null : document.getElementById(KEY_FIELD))
/** The refusals the key's field draws itself: UniFi refused the key it was sent, or didn't answer its try. */
const KEY_REFUSALS = new Set(["keyRefused", "notAnswering"])

/** The ask over the stored key's Remove: closed, open, or pressed and waiting for the view. */
type RemoveAsk = "open" | "pressed" | null

/** Removes the stored key, which can't be read back, so it asks first, saying what stops with it. The ask is busy until the view has
 * no key, which takes `trigger` with it, so the keys go to the key's field then; a failure closes it with its toast. */
function RemoveKey({ view, asked, onAsked, trigger }: { view: View; asked: RemoveAsk; onAsked: (asked: RemoveAsk) => void; trigger: RefObject<HTMLButtonElement | null> }) {
  const write = useControl(actions.removeUnifiKey, "remove")
  const removing = asked === "pressed" && isPending(write.phase)
  useLayoutEffect(() => { if (asked === "pressed" && !removing) onAsked(null) }, [asked, removing, onAsked])
  const remove = () => {
    onAsked("pressed")
    write.press(undefined, { what: t("settings.apiKey") })
  }
  return (
    <AlertDialog open={asked !== null} onOpenChange={(open) => { if (!removing) onAsked(open ? "open" : null) }}>
      <AlertDialogContent onCloseAutoFocus={(e) => { e.preventDefault(); giveFocusBack(trigger.current ?? keyFieldBack()) }}>
        <AlertDialogHeader>
          <DialogMedia tone="bad"><Trash2Icon aria-hidden /></DialogMedia>
          <AlertDialogTitle>{t("settings.removeApiKeyTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("settings.removeApiKeyDesc")}{view.slots.some(isVpnClient) && ` ${t("settings.removeApiKeyClients")}`}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={removing}>{t("commit.cancel")}</AlertDialogCancel>
          <BusyButton variant="destructive" busy={removing} data-control={actions.removeUnifiKey.control} onClick={remove}>{t("commit.remove")}</BusyButton>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** The field that replaces the key. It is write-only: a stored key is the placeholder's dots, since no route returns it, and a typed
 * or pasted key stays masked by default. The field's end holds a stored key's Remove while it is empty, and the reveal toggle while
 * it isn't. It stops at 320px, Discard and Save after it (`EDITOR_ROW`). The daemon tries it on UniFi before storing it: a refusal keeps the text, in the
 * invalid field, until it changes or is discarded; UniFi's silence is this press's amber line, and Save tries again. */
/** The key field's text: as typed, or as the last press sent it while the field still holds it, with the control's landings before
 * that press, so a landing since empties the field. */
type KeyDraft = { readonly kind: "typed"; readonly text: string } | { readonly kind: "sent"; readonly text: string; readonly landings: number }

function KeyField({ view, onDraft }: { view: View | undefined; onDraft: OnDraft }) {
  /* Its no answer is the line under the field, with its Retry, while Settings is open; left first, the toast says it. */
  const write = useControlOwningNoAnswer(actions.unifiKey, "save")
  const [draft, setDraft] = useState<KeyDraft>({ kind: "typed", text: "" })
  const [shownAt, setShownAt] = useState<number | null>(null)
  const [removal, setRemoval] = useState<RemoveAsk>(null)
  const remove = useRef<HTMLButtonElement>(null)
  /* Its Remove is out over the page, in an ask of its own. */
  const pending = isPending(write.phase) && write.way === "save"
  const reason = pending ? null : write.refusal?.reason ?? null
  /* A save that landed empties the field back to the dots. Any other ending keeps the text, a refusal only a toast says included. */
  const landed = draft.kind === "sent" && write.landings > draft.landings
  const text = landed ? "" : draft.text
  const revealed = shownAt === write.landings && text !== ""
  useUnsaved(text.trim() !== "")
  /* The field holds the key its last press sent until it is typed over or a landing empties it: only then are that key's refusal
   * and UniFi's silence over it lines under the field. */
  const holds = draft.kind === "sent" && !landed
  /* A leave asks first over a key typed and not out; while it is out, or after its no answer, the toast takes it on. */
  const leaves = text.trim() !== "" && !pending && !(holds && write.phase === "lost")
  useEffect(() => {
    onDraft(leaves ? () => { setDraft({ kind: "typed", text: "" }); setShownAt(null) } : null)
    return () => onDraft(null)
  }, [leaves, onDraft])
  const refused = reason === "keyRefused" && holds
  const silent = reason === "notAnswering" && holds
  const line = refused || silent ? `${KEY_FIELD}-line` : write.phase === "lost" ? `${KEY_FIELD}-no-answer` : undefined
  const stored = view !== undefined && view.unifiTrouble !== "noKey"
  /* A refusal is the field's to draw only while the field that pressed is mounted and holds the key sent, when it comes and when
   * the view has caught up with it: a toast's Retry may send it after another was typed, or Settings may be left while the view
   * catches up, and then it is the toast's. */
  const now = useRef<KeyDraft | null>(draft)
  useLayoutEffect(() => {
    now.current = draft
    return () => { now.current = null }
  })
  /* Save keeps the keys while its write is out. A landed key empties the field and takes Save away, and a refused one disables it
   * until the field changes, so either way the keys that pressed it go to the field. */
  const field = useRef<HTMLInputElement>(null)
  const save = useRef<HTMLButtonElement>(null)
  const pressed = useKeysBack(pending, save)
  useEffect(() => {
    if ((landed || refused) && (focusLost() || document.activeElement === save.current)) field.current?.focus({ preventScroll: true })
  }, [landed, refused])
  const discard = () => {
    setDraft({ kind: "typed", text: "" })
    setShownAt(null)
    field.current?.focus({ preventScroll: true })
  }
  const press = () => {
    const sent = text
    setDraft({ kind: "sent", text: sent, landings: write.landings })
    write.press(sent.trim(), {
      what: t("settings.apiKey"),
      shows: (refusal) => KEY_REFUSALS.has(refusal.reason) && field.current?.isConnected === true && now.current?.kind === "sent" && now.current.text === sent,
    })
  }
  const toggleKeyLabel = revealed ? t("settings.hideApiKey") : t("settings.showApiKey")
  return (
    <Field>
      <FieldLabel htmlFor={KEY_FIELD}>{t("settings.apiKey")}</FieldLabel>
      <div className={EDITOR_ROW}>
        <InputGroup className={cn("max-w-80 min-w-0 flex-[1_1_12rem]", pending && "text-muted-foreground")}>
          <InputGroupInput ref={field} id={KEY_FIELD} type={revealed ? "text" : "password"} autoComplete="new-password" autoCapitalize="off" spellCheck={false} className="font-mono"
            placeholder={stored ? "••••••••••••••••" : undefined} value={text} readOnly={pending}
            aria-invalid={refused || undefined} aria-describedby={line ? `${KEY_FIELD}-help ${line}` : `${KEY_FIELD}-help`}
            onChange={(e) => { if (e.target.value === "") setShownAt(null); setDraft({ kind: "typed", text: e.target.value }) }}
            onKeyDown={(e) => {
              /* Enter saves while Save would: a key to send, none out, and not the one refused. The keys stay in the field. */
              if (e.key !== "Enter" || e.repeat || e.nativeEvent.isComposing || pending || refused || text.trim() === "") return
              e.preventDefault()
              press()
            }} />
          {text !== "" ? (
            <InputGroupAddon align="inline-end">
              <InputGroupButton size="icon-xs" aria-label={toggleKeyLabel} title={toggleKeyLabel}
                aria-pressed={revealed} disabled={pending} className="text-muted-foreground hover:text-foreground"
                onMouseDown={(e) => e.preventDefault()} onClick={() => setShownAt((v) => (v === write.landings ? null : write.landings))}>
                {revealed ? <EyeOffIcon /> : <EyeIcon />}
              </InputGroupButton>
            </InputGroupAddon>
          ) : stored && !pending && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton ref={remove} aria-label={t("settings.removeApiKey")} aria-haspopup="dialog"
                className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/20" onClick={() => setRemoval("open")}>
                {t("commit.remove")}
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        {view && <RemoveKey view={view} asked={removal} onAsked={setRemoval} trigger={remove} />}
        {/* Discard and Save stand while there is a key to save, as every editor's do while it holds an edit. */}
        {(pending || text.trim() !== "") && (
          <>
            <DraftActions label={t("settings.apiKeyChanges")} saveRef={save} busy={pending} canSave={!refused} control={actions.unifiKey.control} onSave={press}
              onDiscard={text.trim() !== "" ? discard : undefined} />
            <StillSaving slow={pending && write.slow} />
          </>
        )}
      </div>
      <FieldDescription id={`${KEY_FIELD}-help`}>
        {t("settings.apiKeyHelp")}
      </FieldDescription>
      {refused && <FieldError id={line}>{UNIFI_TROUBLES.keyRefused.words}</FieldError>}
      {silent && <FieldError id={line} className={TONE_TEXT.warn}>{UNIFI_TROUBLES.notAnswering.words}</FieldError>}
      {/* Save keeps the keys while the write is out, falling back to the field when Save is hidden (field cleared). */}
      {line === `${KEY_FIELD}-no-answer` && <NoAnswerRetry id={line} status={write.failedWith} onRetry={() => { (save.current ?? field.current)?.focus({ preventScroll: true }); pressed(); write.retry() }} />}
    </Field>
  )
}

function UnifiPart({ state, onDraft }: { state: Read<View>; onDraft: OnDraft }) {
  const view = state.state === "read" ? state.data : undefined
  const benefits = t("settings.apiKeyBenefits")
  return (
    <Card>
      <CardHeader>
        <UnifiHeading state={state} />
        {view && (
          <CardDescription data-slot="unifi-about" className="pr-8 text-balance">
            {isFeatureUnsupported(view.host.capabilities.vpnClient) ? t("settings.apiKeyOptional") : t("settings.apiKeyRequired")}
            <Fact heard={benefits} lines={[{ words: benefits }]} cue="box" side="bottom" align="start"
              className="text-muted-foreground -my-1.5 ml-1 inline-flex size-7 items-center justify-center align-middle">
              <InfoIcon aria-hidden className="size-3.5" />
            </Fact>
          </CardDescription>
        )}
      </CardHeader>
      <CardContent><KeyField view={view} onDraft={onDraft} /></CardContent>
    </Card>
  )
}

// ───── Analytics ─────

/** How long analytics are kept, in days, as a source's Refresh offers its intervals. */
const RETENTION_CHOICES = [7, 30, 90, 365]
const retentionWord = (days: number) => (days === 365 ? `1${t("format.unitShort.y")}` : every(days * 86_400))

type Retention = { days: number }

/** The settings as one form of the write path: Retention's pick over what is stored. A pick doesn't save by itself, since a slip
 * from 1y to 7d would prune what is kept. */
const SETTINGS: Form<Retention, Settings, SettingsView> = {
  action: actions.settings,
  /* Named for what it saves, as the API key's and Check for updates' toasts are. */
  get what() { return t("settings.retention") },
  blank: { days: 30 },
  stored: (data) => {
    const settings = data as SettingsView | undefined
    return settings === undefined ? null : { value: { days: settings.analyticsRetentionDays }, revision: settings.revision }
  },
  body: (shown) => ({ analyticsRetentionDays: shown.days }),
  print: (_, value) => retentionWord(value),
  shows: () => false,
  /* Its no answer is the line under Retention, with its Retry, while Settings is open; left first, the toast says it. */
  ownsNoAnswer: true,
}

/** A control, then Discard while it holds a draft, then Save, as every editor orders them, on one line where they fit. Discard and
 * Save drop together, 16px under the control so under a finger their 44px hit areas never meet. Still saving… comes last, where it
 * moves none of them. */
const EDITOR_ROW = "flex flex-wrap items-center gap-x-2 gap-y-4"

/** The card around Retention, its heading and label kept whatever the settings' read shows. */
function AnalyticsCard({ under, choices, children }: { under?: ReactNode; choices: ReactNode; children?: ReactNode }) {
  return (
    <Card>
      <CardHeader><CardTitle>{t("settings.analytics")}</CardTitle></CardHeader>
      <CardContent>
        <Field>
          <FieldLabel>{t("settings.retention")}</FieldLabel>
          <div className={EDITOR_ROW}>{choices}{children}</div>
          {under}
        </Field>
      </CardContent>
    </Card>
  )
}

/** Retention's choices over what is stored, which stays a choice whatever is picked. While the pick differs from it, Discard and Save
 * stand: Discard takes the pick back to it, and gives the keys to the choice it took the pick back to. */
function AnalyticsForm({ onDraft }: { onDraft: OnDraft }) {
  const form = useForm(SETTINGS)
  const settings = useRead(settingsRead)
  const saved = settings.state === "read" ? settings.data.analyticsRetentionDays : null
  const out = form.phase === "out"
  /* A leave asks first over a pick not out; while it is out, or after its no answer, the toast takes it on. */
  const leaves = form.dirty && !out && !noAnswer(form.phase)
  const { discard } = form
  useEffect(() => {
    onDraft(leaves ? discard : null)
    return () => onDraft(null)
  })
  const choices = useRef<HTMLDivElement>(null)
  const save = useRef<HTMLButtonElement>(null)
  const pressed = useKeysBack(out, save)
  const refocus = useRef(false)
  const focusSave = useRef(false)
  const wasOut = useRef(false)
  useLayoutEffect(() => {
    if (focusSave.current && save.current) {
      focusSave.current = false
      save.current.focus({ preventScroll: true })
    }
    const ended = wasOut.current && !out
    wasOut.current = out
    if (refocus.current || (ended && !form.dirty && (focusLost() || document.activeElement === save.current))) {
      refocus.current = false
      choices.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus({ preventScroll: true })
    }
  })
  const lost = noAnswer(form.phase)
  const prunes = saved !== null && form.shown.days < saved
  return (
    <AnalyticsCard under={<>
      {lost && <NoAnswerRetry id={RETENTION_NO_ANSWER} status={form.failedWith} onRetry={() => { if (save.current) save.current.focus(); else focusSave.current = true; pressed(); form.retry() }} />}
      {/* A shorter retention prunes what is kept as it lands: said before Save, not after. */}
      {prunes && <p id={RETENTION_PRUNE} role="status" className={TONE_TEXT.warn}>{t("settings.pruneWarning", { span: retentionWord(form.shown.days) })}</p>}
    </>} choices={
      <div ref={choices} className="contents">
        <NumberChoices label={t("settings.retention")} offered={RETENTION_CHOICES} kept={[form.shown.days, saved]} value={String(form.shown.days)} disabled={out}
          word={retentionWord} describedBy={[lost && RETENTION_NO_ANSWER, prunes && RETENTION_PRUNE].filter(Boolean).join(" ") || undefined}
          onPick={(v) => form.edit({ days: Number(v) })} />
      </div>
    }>
      {(form.dirty || out) && (
        <>
          <DraftActions label={t("settings.retentionChanges")} saveRef={save} busy={out} canSave control={actions.settings.control} onSave={form.press}
            onDiscard={form.dirty ? () => { refocus.current = true; form.discard() } : undefined} />
          <StillSaving slow={out && form.slow} />
        </>
      )}
    </AnalyticsCard>
  )
}

const RETENTION_PRUNE = "retention-prune"
const RETENTION_NO_ANSWER = "retention-no-answer"

/** Retention as the settings' read has it: while it is on its way, the choices drawn, taking no press; a failed read where they
 * stand, under the card's heading, whose Retry hands its keys to the pick as the read lands; then the form. */
function Analytics({ onDraft }: { onDraft: OnDraft }) {
  const settings = useRead(settingsRead)
  const recovered = useRecovered(settings.state, () => firstControl(document.querySelector(`[data-slot=main] [role=radiogroup][aria-label="${t("settings.retention")}"]`)))
  if (settings.state === "read") return <AnalyticsForm onDraft={onDraft} />
  if (settings.state === "failed") return <AnalyticsCard choices={<div className="contents" {...recovered}><ReadFailed place="row" {...settings} /></div>} />
  return <AnalyticsCard choices={<NumberChoices label={t("settings.retention")} offered={RETENTION_CHOICES} kept={[]} value="" disabled word={retentionWord} onPick={() => {}} />} />
}

// ───── About ─────

const versionWord = (version: string) => `v${version}`

/** Xray as About shows it: the release's version not read; the running core's not read, since no core runs or its read hasn't
 * answered; the release running; or another version running, an older one an upgrade left. */
type Core = { kind: "unknown" } | { kind: "runningUnknown" } | { kind: "same"; version: string } | { kind: "older"; running: string; version: string }

function coreOf({ version, running }: View["core"]): Core {
  if (version === null) return { kind: "unknown" }
  if (running === null) return { kind: "runningUnknown" }
  return running === version ? { kind: "same", version } : { kind: "older", running, version }
}

/** Changes to the check schedule and channel take effect together. Only committed settings feed the update watcher. */
const UPDATE_SWITCHES = {
  checkForUpdates: { id: "check-for-updates", label: () => t("settings.automaticChecks"), about: null },
  releaseCandidates: { id: "release-candidates", label: () => t("settings.releaseCandidates"), about: () => t("settings.releaseCandidatesAbout") },
} as const
type Preference = keyof UpdatePreferences

const PREFERENCES: Form<UpdatePreferences, UpdatePreferences, SettingsView> = {
  action: actions.updatePreferences,
  get what() { return t("update.title") },
  blank: { checkForUpdates: false, releaseCandidates: false },
  stored: (data) => {
    if (!data) return null
    const { revision, checkForUpdates, releaseCandidates } = data as SettingsView
    return { value: { checkForUpdates, releaseCandidates }, revision }
  },
  body: (shown) => shown,
  print: (field) => UPDATE_SWITCHES[field].label(),
  shows: () => false,
  ownsNoAnswer: true,
}

function UpdateSettings({ onDraft }: { onDraft: OnDraft }) {
  const read = useRead(settingsRead)
  const stored = read.state === "read" ? read.data : null
  const form = useForm(PREFERENCES)
  const out = form.phase === "out"
  const lost = noAnswer(form.phase)
  const save = useRef<HTMLButtonElement>(null)
  const last = useRef<HTMLButtonElement | null>(null)
  const wasOut = useRef(false)
  const { discard } = form
  useEffect(() => {
    onDraft(form.dirty && !out && !form.retries ? discard : null)
    return () => onDraft(null)
  })
  useLayoutEffect(() => {
    if (wasOut.current && !out && !form.dirty && focusLost()) last.current?.focus({ preventScroll: true })
    wasOut.current = out
  })
  const row = (field: Preference) => {
    const { id, label, about } = UPDATE_SWITCHES[field]
    const help = about?.()
    return (
      <Field orientation="horizontal" className="min-h-7 items-center justify-between gap-3">
        <div className="min-w-0">
          <FieldLabel htmlFor={id} className="inline font-normal wrap-anywhere">{label()}</FieldLabel>
          {help && (
            <Fact heard={help} lines={[{ words: help }]} cue="box" className="text-muted-foreground -my-1.5 ml-2 inline-flex size-7 items-center justify-center align-middle">
              <InfoIcon aria-hidden className="size-3.5" />
              <span hidden id={`${id}-about`}>{help}</span>
            </Fact>
          )}
        </div>
        <Switch id={id} aria-describedby={help ? `${id}-about` : undefined} checked={form.shown[field]} disabled={!stored}
          aria-disabled={out || undefined} onCheckedChange={(value) => {
            if (out || !stored) return
            last.current = document.querySelector<HTMLButtonElement>(`#${id}`)
            // After a lost Save, even a return to the old value is a new edit.
            // Retry may still land the opposite value.
            if (value === stored[field] && !lost) form.edit({}, [field])
            else form.edit({ [field]: value })
          }} />
      </Field>
    )
  }
  return (
    <>
      {row("checkForUpdates")}
      {row("releaseCandidates")}
      {lost && <NoAnswerRetry status={form.failedWith} onRetry={() => { save.current?.focus(); form.retry() }} />}
      {(form.dirty || out) && (
        <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-rows">
          <DraftActions label={t("settings.updateChanges")} saveRef={save} busy={out} canSave={!!stored} control={actions.updatePreferences.control}
            onSave={form.press} onDiscard={() => { discard(); last.current?.focus({ preventScroll: true }) }} />
          <StillSaving slow={out && form.slow} />
        </div>
      )}
    </>
  )
}

/** Xray and the version that runs, always plain. An older core is its version, an arrow, and the release's muted, the value known
 * but not in effect, with nothing offered for it. A version not read is the muted dash alone, as is a state read that failed. */
function XrayFact({ state }: { state: Read<View> }) {
  if (state.state === "failed") return <Unread words={t("settings.unavailable")} />
  if (state.state === "waiting") return <VersionWaiting />
  const core = coreOf(state.data.core)
  if (core.kind === "unknown") return <Quiet><span aria-hidden>—</span><span className="sr-only">{t("settings.versionUnknown")}</span></Quiet>
  if (core.kind === "runningUnknown") return <Quiet><span aria-hidden>—</span><span className="sr-only">{t("settings.runningVersionUnknown")}</span></Quiet>
  if (core.kind === "same") return <span className="tabular-nums">{versionWord(core.version)}</span>
  return <VersionLine running={versionWord(core.running)} next={versionWord(core.version)} heard={t("settings.releaseShips")} />
}

type Limit = { key: string; name: string; detail: string | null }

/** What the host can't do, each with what it lacks, and what its probe couldn't tell, each with the probe's error. */
function capabilityLimits(caps: HostCapabilities): { unsupported: Limit[]; unverified: Limit[] } {
  const features = [
    { key: "base", name: t("settings.base"), feature: caps.base },
    { key: "policyRouting", name: t("settings.policyRouting"), feature: caps.policyRouting },
    { key: "network", name: t("connections.smartDns"), feature: caps.network },
    { key: "vpnClient", name: t("connections.vpnClient"), feature: caps.vpnClient },
    { key: "gateway", name: t("gateway.title"), feature: caps.gateway },
  ].filter(({ feature }) => !feature.supported)
  return {
    unsupported: features.filter(({ feature }) => isFeatureUnsupported(feature)).map(({ feature, ...row }) => ({ ...row, detail: missingWords(feature) })),
    unverified: features.filter(({ feature }) => !isFeatureUnsupported(feature)).map(({ feature, ...row }) => ({ ...row, detail: feature.missing?.join(", ") || null })),
  }
}

/** A titled run of the host's limits in About, nothing while it has none. What each lacks lines up beside the names, or stands
 * under its own on a phone. */
function Limits({ title, rows, slot }: { title: string; rows: readonly Limit[]; slot: string }) {
  if (rows.length === 0) return null
  return (
    <div className="border-border/60 mt-1 flex flex-col gap-1.5 border-t pt-2" data-slot={slot}>
      <Quiet>{title}</Quiet>
      <div className="grid gap-x-4 gap-y-1.5 @min-[30rem]/main:grid-cols-[auto_minmax(0,1fr)]">
        {rows.map(({ key, name, detail }) => (
          <div key={key} data-feature={key} className="col-span-full grid grid-cols-subgrid items-baseline text-sm">
            <span>{name}</span>
            {detail !== null && <span className="text-muted-foreground font-mono text-xs wrap-anywhere">{detail}</span>}
          </div>
        ))}
      </div>
    </div>
  )
}

/** One of About's facts: its value beside its name, in a column all values share, or under it on the narrowest phones and where the
 * facts stand in a row. */
function AboutFact({ name, slot, children }: { name: string; slot?: string; children: ReactNode }) {
  return (
    <div data-slot={slot} className="col-span-full grid min-w-0 grid-cols-subgrid px-1.5 @row/main:col-span-1 @row/main:block">
      <dt><Quiet>{name}</Quiet></dt>
      <dd className="min-w-0 wrap-anywhere tabular-nums">{children}</dd>
    </div>
  )
}

/** The facts in a row stand in the same three columns as Resources' totals, in the card above. */
function About({ state }: { state: Read<View> }) {
  const caps = state.state === "read" ? state.data.host.capabilities : null
  const kernel = caps?.kernel ? (caps.iptablesBackend ? `${caps.kernel} · ${caps.iptablesBackend}` : caps.kernel) : null
  const limits = caps && capabilityLimits(caps)
  return (
    <Card>
      <CardHeader><CardTitle>{t("settings.about")}</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-2">
        <dl className="-mx-1.5 grid max-w-4xl grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 @max-[22rem]/main:grid-cols-1 @row/main:grid-cols-3 @row/main:gap-x-1">
          <AboutFact name="sidegate"><SidegateVersion /></AboutFact>
          <AboutFact name="Xray"><XrayFact state={state} /></AboutFact>
          {kernel && <AboutFact name={t("settings.kernel")} slot="host-kernel">{kernel}</AboutFact>}
        </dl>
        {limits && <Limits title={t("settings.unsupported")} rows={limits.unsupported} slot="host-capabilities" />}
        {limits && <Limits title={t("settings.unverified")} rows={limits.unverified} slot="host-unverified" />}
      </CardContent>
    </Card>
  )
}

/** Settings' cards' parts, as their addresses name them. */
const PARTS = { analytics: "analytics", updates: "updates", resources: "resources", about: "about" } as const

/** A card's part of Settings, which its address (`/settings#id`) leads to, the page's top inset above it once there. A card that
 * draws nothing, as Updates on a development build, leaves no part and no gap. */
function SettingsPart({ id, children }: { id: string; children: ReactNode }) {
  return <div id={id} className="scroll-mt-(--page-y) empty:hidden">{children}</div>
}

/** On a cold load of `/settings#id`, the shell scrolls to the part before the cards above it have read and grown. Keep the part
 * at the top through that growth, until the owner first touches the page. */
function useLinkedPartHeld() {
  const { hash } = useLocation()
  useEffect(() => {
    const part = hash && document.getElementById(hash.slice(1))
    const stack = part && part.parentElement
    if (!stack) return
    const observer = new ResizeObserver(() => { if (part.getClientRects().length) part.scrollIntoView({ block: "start" }) })
    const events = new AbortController()
    const stop = () => {
      observer.disconnect()
      events.abort()
    }
    for (const event of ["pointerdown", "wheel", "keydown", "touchstart"]) {
      window.addEventListener(event, stop, { capture: true, passive: true, signal: events.signal })
    }
    observer.observe(stack)
    return stop
  }, [hash])
}

/** Keep editing falls back to a visible Save in the section that has a draft. */
const SAVES = [actions.unifiKey.control, actions.settings.control, actions.updatePreferences.control].map((c) => `[data-slot=main] button[data-control="${c}"]`).join(", ")

/** Settings' one leave guard, over the key typed, Retention and Updates: Discard drops them, Keep editing goes back to the field or
 * choice last in, or else a Save. */
export function SettingsPage() {
  const state = useRead(stateRead)
  /* The state read's failure stands once, over the parts it leaves at a dash, UniFi's and Xray's; its Retry hands the keys to the
   * key field as the read lands. */
  const recovered = useRecovered(state.state, keyFieldBack)
  const drafts = useRef<Record<"key" | "retention" | "updates", (() => void) | null>>({ key: null, retention: null, updates: null })
  const onKey = useCallback<OnDraft>((discard) => { drafts.current.key = discard }, [])
  const onRetention = useCallback<OnDraft>((discard) => { drafts.current.retention = discard }, [])
  const onUpdates = useCallback<OnDraft>((discard) => { drafts.current.updates = discard }, [])
  const { blocker, asks, drafts: names } = useLeaveBlocker({ leaves: (current, next) => Object.values(drafts.current).some((discard) => discard !== null) && next.pathname !== current.pathname })
  const saves = () => [...document.querySelectorAll<HTMLElement>(SAVES)].find(usable) ?? null
  useLinkedPartHeld()
  return (
    <DialogDrafts.Provider value={names}>
      {state.state === "failed" && <div className="contents" {...recovered}><ReadFailed {...state} /></div>}
      <div className={cn("flex min-w-0 flex-col", BLOCK_GAP)}>
        <SettingsPart id={UNIFI_PART}><UnifiPart state={state} onDraft={onKey} /></SettingsPart>
        <SettingsPart id={PARTS.analytics}><Analytics onDraft={onRetention} /></SettingsPart>
        <SettingsPart id={PARTS.updates}><UpdatesCard switches={<UpdateSettings onDraft={onUpdates} />} /></SettingsPart>
        <SettingsPart id={PARTS.resources}><ResourcesCard /></SettingsPart>
        <SettingsPart id={PARTS.about}><About state={state} /></SettingsPart>
      </div>
      <LeaveDialog open={asks} blocker={blocker} back={saves} onDiscard={() => { for (const discard of Object.values(drafts.current)) discard?.() }} />
    </DialogDrafts.Provider>
  )
}
