import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { InfoIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Fact } from "@/components/card"
import { ExitMenu } from "@/components/exit-menu"
import { BucketPicker, bundleOf, InspectStatus, ProfilePicker, profileOf, TagPicker, useInspection, type InspectTarget, type Inspection } from "@/components/tag-picker"
import { ReadFailed, useRead, type FailedRead } from "@/components/page"
import { checkUrl, NoAnswer, RefreshField, SettingsDialog, TextMark, UrlReveal, type Refresh } from "@/components/source-details"
import { Quiet, Toned } from "@/components/status"
import { actions, type ItemWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, counted, DEFAULT_REFRESH, listFailureWords, refreshWords } from "@/lib/format"
import { serversRead, useRuleListText, useRuleListUrl, useServerIndex, useView } from "@/lib/queries"
import { MAX_SELECTED_TAGS, type ProfileBucket, type ProfileImportInput, type RuleListId, type RuleListInput, type RuleListSelection, type RuleListView, type ServerExit, type View } from "@/lib/schema"
import {
  bucketLabel, importBody, insertedRules, keptBucket, keptPicks, listNames, pickedBucket, profileFound, profilePrefix, proxies, selectableBuckets, splitRouteName, type InsertedRule,
} from "@/lib/rule-profile"
import { countEntries, DEEPLINK_WORDS, isDeeplink, readRuleText } from "@/lib/rule-text"
import { inspectsAtOnce, keptTags, pickedTags, selectionOf, suggestedName } from "@/lib/rule-tags"
import { exitWords, listed, splitRouteAt } from "@/lib/slots"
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
    { name: "Profiles", words: "Happ or INCY routing profile JSON: each of its lists, as a split route too" },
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

/** The reasons a write is refused for over what it picks of a URL that holds many lists, shown under them. */
const TAG_REASONS = ["selectionRequired", "selectionNotSupported", "missingTag", "badSelection"]

/** What is picked of a list's URL: its inspection while it runs or failed, `picker` once read, and a refusal of what it picks. */
function Picks({ id, inspection, picker, error, onRetry }: { id: string; inspection: Inspection; picker: ReactNode | null; error: string | null; onRetry: () => void }) {
  if (picker === null && inspection.kind !== "running" && inspection.kind !== "failed" && error === null) return null
  return (
    <Field>
      {picker ?? <InspectStatus inspection={inspection} onRetry={onRetry} />}
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

/** The selection a stored list's write sends of its draft: its bucket, or the tags picked, or null. */
const selectionFor = ({ tags, bucket }: { tags: readonly string[]; bucket: ProfileBucket | null }): RuleListSelection =>
  (bucket !== null ? { kind: "profileBucket", bucket } : selectionOf(tags))

// ───── Add rule list ─────

/** `tags` are the keys of the tags picked of the URL's bundle, none for a URL that holds one list. */
type AddDraft = { name: string; text: string; refresh: Refresh; tags: readonly string[] }
const BLANK_ADD: AddDraft = { name: "", text: "", refresh: { seconds: DEFAULT_REFRESH, paused: false }, tags: [] }

/** The field each of the daemon's refusals of an add is about. */
const ADD_FIELDS: Partial<Record<keyof typeof REFUSAL_WORDS, keyof AddDraft>> = {
  nameMissing: "name", nameTaken: "name", badRefresh: "refresh",
  textMissing: "text", urlMissing: "text", notHttps: "text", badRuleEntry: "text", noUsableEntries: "text", tooManyEntries: "text", tooLarge: "text", unsupportedFormat: "text", fetchFailed: "text",
  budgetExceeded: "text", deeplinkNotSupported: "text", selectionRequired: "tags", selectionNotSupported: "tags", missingTag: "tags", badSelection: "tags",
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

/** A Name the owner hasn't typed follows what is picked, the tags or the profile: `auto` is the one the page last put there. */
function useSuggestedName(name: string): { follow: (next: string) => { name?: string } } {
  const [auto, setAuto] = useState("")
  return {
    follow: (next) => {
      if (name.trim() !== "" && name !== auto) return {}
      setAuto(next)
      return { name: next }
    },
  }
}

/** Whether a split route already holds `name`, in any casing. */
const splitNameTaken = (view: View | undefined, name: string) =>
  name.trim() !== "" && (view?.splitRoutes ?? []).some((sr) => sr.name.trim().toLowerCase() === name.trim().toLowerCase())

/** A profile's import, beside the checklist: the split route it makes, in Add rule list opened over the lists. */
function SplitRouteFields({ id, on, name, nameError, proxy, proxyExit, defaultWords, disabled, view, onToggle, onName, onProxy }: {
  id: string; on: boolean; name: string; nameError: string | null; proxy: boolean; proxyExit: ServerExit | null; defaultWords: string; disabled: boolean; view: View | undefined
  onToggle: (on: boolean) => void; onName: (name: string) => void; onProxy: (exit: ServerExit) => void
}) {
  const servers = useServerIndex()
  const list = useRead(serversRead)
  return (
    <div className="flex flex-col gap-3">
      <label className="flex w-fit cursor-pointer items-center gap-2 text-sm font-medium">
        <Checkbox checked={on} disabled={disabled} onCheckedChange={(checked) => onToggle(checked === true)} />Create split route
      </label>
      {on && (
        <div className="flex flex-col gap-3 border-l-2 pl-3">
          <NameField id={`${id}-split-name`} label="Split route name" value={name} disabled={disabled} error={nameError} onChange={onName} />
          {proxy && view && (
            <Field>
              <FieldLabel id={`${id}-proxy-label`}>Proxy goes to</FieldLabel>
              <ExitMenu serverOnly value={proxyExit} onChange={onProxy} busy={disabled} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
                label="Proxy goes to" placeholder="Select proxy exit" align="start" className="w-full" />
            </Field>
          )}
          <Quiet className="text-xs">Everything else → {defaultWords}</Quiet>
        </div>
      )}
    </div>
  )
}

/** One opening of Add rule list, as Add source's: its control is the opening's own, and an Add of what the add with no answer sent is
 * that add. Once the view has the list its last Add made it says so, `onAdded`, and closes.
 *
 * A routing profile's URL is a checklist of its buckets instead, imported in one write. Opened over the rule lists, the import may make a
 * split route of them too, which it then opens. Opened over a split route's draft, `onInsertRules` hears the rules its lists become, at
 * most `room` of them, and no split route is made. */
export function AddRuleList({ opening, onAdded, onInsertRules, room = Infinity, onClose }: {
  opening: string; onAdded?: (id: RuleListId) => void; onInsertRules?: (rules: InsertedRule[]) => void; room?: number; onClose: () => void
}) {
  const view = useView().data
  const lists = view?.ruleLists ?? []
  const form = useForm<AddDraft, RuleListInput, RuleListView>({
    action: actions.addRuleList(opening), what: "Rule list", blank: BLANK_ADD,
    stored: () => null, body: addBody, print: () => null, shows: () => true, fieldOf: (reason) => ADD_FIELDS[reason as keyof typeof REFUSAL_WORDS],
  })
  const importing = useControl(actions.importProfile(opening))
  const out = form.phase === "out" || importing.phase === "out"
  const draft = form.shown
  const typed = readRuleText(draft.text)
  const url = typed.kind === "url" ? typed.url : null
  /* A URL whose file may hold many lists is read at once; any other is read once the daemon says it holds them. */
  const [asked, setAsked] = useState<string | null>(null)
  if (form.refusal?.reason === "selectionRequired" && url !== null && asked !== url) setAsked(url)
  const target: InspectTarget | null = url !== null && (inspectsAtOnce(url) || asked === url) ? { url } : null
  const named = useSuggestedName(draft.name)
  const pick = (tags: readonly string[]) => form.edit({ tags, ...named.follow(suggestedName(tags)) })
  /* The buckets ticked of a profile, null while they are its default: every one a list can be made of. */
  const [picks, setPicks] = useState<readonly ProfileBucket[] | null>(null)
  /* A read keeps no pick its bundle doesn't hold, and a profile's read ticks its buckets anew and names its lists. */
  const { inspection, retry } = useInspection(target, (found) => {
    const read = profileFound(found)
    if (read !== null) {
      setPicks(null)
      form.edit({ tags: [], ...named.follow(profilePrefix(read, url)) })
      return
    }
    const kept = keptTags(draft.tags, found)
    if (kept !== draft.tags) pick(kept)
  })
  const bundle = bundleOf(inspection)
  const profile = profileOf(inspection)
  const added = out || form.made === null ? undefined : lists.find((l) => l.id === form.made)?.id
  useEffect(() => {
    if (added === undefined) return
    onAdded?.(added)
    onClose()
  })

  /* A profile's import: its picks, their names, and the split route it makes over the rule lists. */
  const inserting = onInsertRules !== undefined
  const picked = profile === null ? [] : keptPicks(profile, picks ?? selectableBuckets(profile))
  const [splitOn, setSplitOn] = useState<boolean | null>(null)
  const makesSplit = !inserting && (splitOn ?? picked.length >= 2)
  const [splitTyped, setSplitTyped] = useState<string | null>(null)
  const splitName = splitTyped ?? splitRouteName(draft.name || "Profile", view?.splitRoutes ?? [])
  const [proxyExit, setProxyExit] = useState<ServerExit | null>(null)
  const proxied = profile !== null && makesSplit && proxies(profile, picked)
  const servers = useServerIndex()
  const proxyWords = proxyExit === null || view === undefined ? null : exitWords(proxyExit, view.groups, view.sources, servers)
  /* What the import's last press sent, and what it was made of. While that write has no answer and nothing it was made of is edited,
   * a press sends it again as it was, under its key: the lists it may have made would otherwise rename what this one makes. */
  const [sent, setSent] = useState<{ of: string; body: ProfileImportInput } | null>(null)
  const madeOf = JSON.stringify([draft.name, draft.text, draft.refresh, picked, makesSplit, splitTyped, proxyExit])
  const replay = sent !== null && sent.of === madeOf && noAnswer(importing.phase) ? sent.body : null
  const names = listNames(draft.name, picked, lists)
  const imports = replay ?? (profile === null || url === null ? null
    : importBody({ url, refresh: draft.refresh, profile, picked, names, splitRoute: makesSplit ? { name: splitName, proxyExit } : null }))
  const importRefusal = importing.refusal !== null && sent !== null && JSON.stringify(sent.body) === JSON.stringify(imports) ? importing.refusal : null
  const [importsBefore] = useState(importing.landings)
  const imported = importing.landings !== importsBefore ? importing.answer : null
  const navigate = useNavigate()
  const finished = useRef(false)
  useEffect(() => {
    if (imported === null || finished.current) return
    finished.current = true
    form.discard()
    if (onInsertRules) onInsertRules(insertedRules(imported.lists))
    else if (imported.splitRoute !== null) void navigate(splitRouteAt(imported.splitRoute.id), { state: { inApp: true } })
    onClose()
  })

  const refusedAt = (...fields: (string | null)[]) => (form.refusal && fields.includes(form.refusal.field) ? fieldWords(form.refusal) : null)
  const nameError = profile !== null ? (draft.name.trim() === "" ? "Required" : null) : nameInUse(lists, draft.name, null) ? NAME_IN_USE : refusedAt("name")
  const textError = typed.kind === "refused" ? typed.reason : refusedAt("text", null)
  const tagsError = profile !== null ? null : refusedAt("tags")
  const splitError = replay !== null ? null : splitNameTaken(view, splitName) ? NAME_IN_USE : splitName.trim() === "" ? "Required" : null
  const fits = picked.length <= room
  /* While its read is out, a URL's tags or buckets aren't known, so no Add goes without them. */
  const tagsReady = inspection.kind !== "running" && (bundle === null || (draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS))
  const can = profile !== null
    ? !out && inspection.kind === "read" && imports !== null && picked.length > 0 && nameError === null && fits && (!makesSplit || splitError === null) && (!proxied || proxyExit !== null)
    : !out && form.refusal === null && nameError === null && draft.name.trim() !== "" && (typed.kind === "url" ? tagsReady : typed.kind === "pasted")
  const field = useRef<HTMLTextAreaElement>(null)
  const unanswered = noAnswer(form.phase) || noAnswer(importing.phase)
  useEffect(() => { if (unanswered) field.current?.focus() }, [unanswered])
  const f = `add-rule-list-${opening}`
  const close = () => { form.discard(); onClose() }
  const press = () => {
    if (!can) return
    if (imports === null) return form.press()
    setSent({ of: madeOf, body: imports })
    importing.press(imports, { what: draft.name.trim(), shows: () => true })
  }
  const word = profile === null ? "Add" : inserting ? `Insert ${counted(picked.length, "rule")}` : makesSplit ? "Create split route" : `Add ${counted(picked.length, "list")}`
  const picker = bundle !== null ? <TagPicker id={`${f}-tags`} bundle={bundle} picked={draft.tags} disabled={out} onChange={pick} />
    : profile !== null ? <ProfilePicker id={`${f}-profile`} profile={profile} title={profilePrefix(profile, url)} picked={picked} disabled={out} proxy={proxyWords} onChange={setPicks} />
    : null
  return (
    <SettingsDialog title="Add rule list" description="A URL, or domains and IPs pasted as text" held={out} onClose={close} className="sm:max-w-lg">
      <div className="flex flex-col gap-4" data-control={`${actions.addRuleList(opening).control} ${actions.importProfile(opening).control}`}>
        <FieldGroup className="gap-4">
          <NameField id={`${f}-name`} label={profile !== null ? "Name prefix" : "Name"} autoFocus value={draft.name} disabled={out} error={nameError} onChange={(name) => form.edit({ name })} />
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
          {url !== null && <Picks id={`${f}-tags`} inspection={inspection} picker={picker} error={tagsError} onRetry={retry} />}
          {typed.kind === "url" && <RefreshField id={`${f}-refresh`} value={draft.refresh} provider={null} disabled={out} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />}
          {profile !== null && !inserting && (
            <SplitRouteFields id={f} on={makesSplit} name={replay?.splitRoute?.name ?? splitName} nameError={splitError} proxy={proxied} proxyExit={proxyExit} disabled={out} view={view}
              defaultWords={profile.defaultExit === "proxy" ? (proxyWords ?? "Proxy exit") : profile.defaultExit === "block" ? "Block" : "Direct"}
              onToggle={setSplitOn} onName={setSplitTyped} onProxy={setProxyExit} />
          )}
          {profile !== null && !fits && <Toned tone="warn" className="text-xs whitespace-normal">Only {counted(Math.max(0, room), "more rule")} fit this split route</Toned>}
          {importRefusal !== null && <FieldError>{fieldWords(importRefusal)}</FieldError>}
        </FieldGroup>
        <Actions word={word} busy={out} held={out} can={can} onCancel={close} onPress={press}><Limits /></Actions>
      </div>
    </SettingsDialog>
  )
}

// ───── a stored rule list ─────

/** A stored list's settings as one form. Its URL is null while it keeps what is stored, unseen. Its text is null until it is read, and
 * what is stored then: an edit of nothing but the name sends neither. It picks tags of a bundle, or a profile's bucket, or neither. */
type ListDraft = { name: string; url: string | null; text: string | null; refresh: Refresh; tags: readonly string[]; bucket: ProfileBucket | null }

const storedTags = (list: RuleListView) => (list.origin.kind === "remote" ? pickedTags(list.origin.selection) : [])

const storedDraft = (list: RuleListView, text: string | null): ListDraft => ({
  name: list.name, url: null, text,
  refresh: list.origin.kind === "remote" ? { seconds: list.origin.refreshEverySeconds, paused: list.origin.paused } : BLANK_ADD.refresh,
  tags: storedTags(list),
  bucket: pickedBucket(list),
})

/** A conflict names each touched field that moved; a URL and pasted text are never printed. */
function printList(field: keyof ListDraft, value: ListDraft[keyof ListDraft]): string | null {
  switch (field) {
    case "url": case "text": return null
    case "name": return `Name ${value as string}`
    case "refresh": { const { seconds, paused } = value as Refresh; return `Refresh ${paused ? "off" : refreshWords(seconds)}` }
    case "tags": { const tags = value as readonly string[]; return tags.length === 0 ? "No tags" : `Tags ${tags.join(", ")}` }
    case "bucket": { const bucket = value as ProfileBucket | null; return bucket === null ? "No bucket" : `Bucket ${bucketLabel(bucket)}` }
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
      /* The selection is the whole of it: a Save that keeps the tags or the bucket sends them again. */
      return { name, origin: { kind, url: url.kind === "ok" ? url.url : null, refreshEverySeconds: shown.refresh.seconds, paused: shown.refresh.paused, selection: selectionFor(shown) } }
    },
    print: printList,
    shows: () => true,
    fieldOf: (reason, changed) => (reason === "nameTaken" || reason === "nameMissing" ? "name" : reason === "badRefresh" ? "refresh"
      : TAG_REASONS.includes(reason) ? (changed.has("bucket") || (!changed.has("tags") && pickedBucket(list) !== null) ? "bucket" : "tags")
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

/** The profile's bucket a stored list tracks, before the profile is read again to change it. */
function PickedBucket({ id, bucket, disabled, onChange }: { id: string; bucket: ProfileBucket; disabled: boolean; onChange: () => void }) {
  return (
    <Field>
      <div className="flex items-baseline justify-between gap-2">
        <FieldLabel id={`${id}-label`}>Bucket</FieldLabel>
        <Button size="sm" variant="outline" disabled={disabled} onClick={onChange}>Change bucket</Button>
      </div>
      <span aria-labelledby={`${id}-label`} className="bg-secondary text-secondary-foreground inline-flex h-6 w-fit items-center rounded-md px-2 text-xs">{bucketLabel(bucket)}</span>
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
  const urlError = draft.url !== null && isDeeplink(draft.url) ? DEEPLINK_WORDS : url.kind === "invalid" ? url.reason : refusedAt("url")
  const shownUrl = draft.url === null ? (shows ? (urlRead.data ?? "") : "") : typed || shows ? draft.url : ""
  /* Emptied, the stored URL is kept and masked again, with its tags or bucket as stored, whatever another writer stores there since;
   * put back as the eye showed it, it is kept too. A new URL picks nothing until what it holds is read. */
  const typeUrl = (value: string) => {
    if (value === "") setEye(null)
    if (value === "" || (urlRead.data !== undefined && value === urlRead.data)) return form.edit({ url: null }, ["tags", "bucket"])
    setTyped(true)
    set({ url: value, tags: [], bucket: null })
  }
  /* What a URL holds is read of a new URL whose file may hold many lists, of one the daemon says holds them, or on Change tags or
   * Change bucket; the stored URL is read by the list's id, so it never reaches the page this way. */
  const newUrl = draft.url !== null && url.kind === "ok" ? url.url : null
  const [changing, setChanging] = useState(false)
  if (form.refusal?.reason === "selectionRequired" && !changing) setChanging(true)
  const target: InspectTarget | null = remote === null ? null
    : newUrl !== null ? (changing || inspectsAtOnce(newUrl) ? { url: newUrl } : null)
    : changing ? { listId: list.id } : null
  /* A read keeps no pick the URL doesn't hold now, so a stored URL that came to hold one list drops its tags or bucket, and one that
   * came to hold another kind of many has them picked anew. */
  const { inspection, retry } = useInspection(target, (found) => {
    const kept = keptTags(draft.tags, found)
    const bucket = keptBucket(draft.bucket, found)
    if (kept !== draft.tags || bucket !== draft.bucket) set({ tags: kept, bucket })
  })
  const bundle = bundleOf(inspection)
  const profile = profileOf(inspection)
  const read = inspection.kind === "read" ? inspection.found.format : null
  const single = read === "single"
  const stored = storedTags(list).length > 0 || pickedBucket(list) !== null
  const picks = bundle !== null || (read === null && draft.url === null && storedTags(list).length > 0)
  const picksBucket = profile !== null || (read === null && draft.url === null && pickedBucket(list) !== null)
  /* A stored URL that came to hold many lists has nothing to keep: they are picked here, not typed again with the URL. */
  const unpicked = draft.url === null && draft.tags.length === 0 && draft.bucket === null && remote?.fetch.failureCode === "selection_required"
  const tagsError = refusedAt("tags") ?? refusedAt("bucket")
  const entries = draft.text === null ? null : countEntries(draft.text)
  const can = form.dirty && !out && form.refusal === null && nameError === null && draft.name.trim() !== "" && url.kind !== "invalid" && urlError === null && entries !== 0
    && inspection.kind !== "running" && (!picks || (draft.tags.length > 0 && draft.tags.length <= MAX_SELECTED_TAGS)) && (!picksBucket || draft.bucket !== null)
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
              {target !== null || tagsError !== null ? (
                <Picks id={`${id}-tags`} inspection={inspection} error={tagsError} onRetry={retry}
                  picker={bundle !== null ? <TagPicker id={`${id}-tags`} bundle={bundle} picked={draft.tags} disabled={out} onChange={(tags) => set({ tags })} />
                    : profile !== null ? <BucketPicker id={`${id}-bucket`} profile={profile} picked={draft.bucket} disabled={out} onChange={(bucket) => set({ bucket })} />
                    : null} />
              ) : draft.bucket !== null ? <PickedBucket id={`${id}-bucket`} bucket={draft.bucket} disabled={out} onChange={() => setChanging(true)} />
                : (draft.tags.length > 0 || unpicked) && <PickedTags id={`${id}-tags`} tags={draft.tags} disabled={out} onChange={() => setChanging(true)} />}
              {single && <Quiet className="text-xs">{draft.url === null && stored ? "This URL is now a single list" : "This URL holds one list, so it has no tags to pick"}</Quiet>}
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
