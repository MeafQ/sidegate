/* A list's contents, expanded in place under its row on Rulesets: what it holds and what of it is edited, with no buttons its row
 * already has. An edit holds a draft until its own Discard and Save, which appear only once dirty; the page asks before a collapse or
 * a leave drops it.
 *
 * Slots: a pasted list's [Entries textarea] [Formats & limits · Discard · Save]; a bundle's tags
 * [search · match count while typing] [Tag | Entries | Used by]; a profile's lists [List | Entries | Used by]; and every feed's
 * source bar [URL · Refresh 1h..Off · Discard · Save].
 * Variant predicate: a destination test pins the tags that hold it at the top and tints them, a profile's lists that hold it too; a
 * text search that found tags opens with it in the tag search.
 * Worst-case fit: the tags scroll inside a frame 20rem tall; names truncate in their cells, a failing slice's toned flag wraps under
 * its name; the source bar wraps the refresh choices under the URL, then its Discard and Save. */
import { useEffect, useId, useMemo, useState } from "react"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { DraftActions, NoAnswerRetry } from "@/components/commit"
import { useEditorFocus } from "@/components/discard-dialog"
import { everyOf, Limits } from "@/components/list-dialogs"
import { UsedBy } from "@/components/entity"
import { Flag, ruleUses, sliceTone, type FoundSlice } from "@/components/list-parts"
import { failureOf, NoMatch, ReadFailed, useRead } from "@/components/page"
import { checkUrl, RefreshField, UrlReveal, type Refresh } from "@/components/source-details"
import { SearchField } from "@/components/search-field"
import { Quiet } from "@/components/status"
import { actions, type ItemWay } from "@/lib/api"
import { count, counted, refreshWords, sliceFailureWords } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import { bucketLabel, bucketsOf, countWords, maskedUrl, refUses } from "@/lib/lists"
import { catalogRead, listTextRead, useListUrl } from "@/lib/queries"
import { countEntries, deeplinkWords, isDeeplink } from "@/lib/rule-text"
import type { CatalogTag, FeedView, ListId, MatchSourceInput, MatchSourceView, SliceView, View } from "@/lib/schema"
import { requiredWords, refusalWords } from "@/lib/troubles"
import { useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"

/** A destination test's hit: the brand's tint, as its row's. */
const HIT = "data-[hit]:bg-brand/8"

/** The slices a destination test found, each with whether a winning rule takes the destination through it. */
type Hit = ReadonlyMap<string, boolean>

/** How to discard or resume this particular row when several editors are open. */
export type HeldDraft = { discard: () => void; resume: (e: Event) => void }
export type HoldDraft = (id: ListId, draft: HeldDraft | null) => void

/** A form's draft as the page hears it, each render: held while dirty, released once clean or gone. */
function useHeld(id: ListId, form: { dirty: boolean; discard: () => void }, saving: boolean, hold: HoldDraft) {
  /* A draft whose Save is out is the write's now, not the draft's to drop; a rename or a delete out leaves it the reader's. */
  const { onFocus, resume } = useEditorFocus()
  useEffect(() => { hold(id, form.dirty && !saving ? { discard: form.discard, resume } : null) })
  useEffect(() => () => hold(id, null), [id, hold])
  return onFocus
}

/* ───── a pasted list's entries ───── */

/** Pasted text as last read, which stands while a newer one is read, so a conflict's read empties no field. */
function useListText(list: MatchSourceView) {
  const read = useRead(listTextRead(list.id, list.revision, list.kind === "manual"))
  const fresh = read.state === "read" ? read.data : undefined
  const [text, setText] = useState(fresh)
  if (fresh !== undefined && fresh !== text) setText(fresh)
  return { text, failed: failureOf(read) }
}

/** A pasted list's draft: its text, null until it is read. */
type TextDraft = { text: string | null }

function textForm(list: MatchSourceView, text: { text: string; revision: number } | undefined): Form<TextDraft, MatchSourceInput, MatchSourceView, ItemWay> {
  return {
    action: actions.list(list.id),
    way: "save",
    what: list.name,
    blank: { text: text?.text ?? null },
    stored: (data) => {
      const stored = (data as View | undefined)?.lists.find((l) => l.id === list.id)
      return stored ? { value: { text: text?.text ?? null }, revision: stored.revision } : null
    },
    pinRevision: text?.revision ?? list.revision,
    body: (shown) => ({ kind: "manual", name: list.name, ...(shown.text === null ? {} : { text: shown.text }) }),
    print: () => null,
    shows: () => true,
    fieldOf: () => "text",
    resentWhy: t("source.changedSinceSave"),
    ownsNoAnswer: true,
  }
}

function Entries({ list, hold }: { list: MatchSourceView; hold: HoldDraft }) {
  const id = useId()
  const { text, failed } = useListText(list)
  const form = useForm(textForm(list, text))
  /* Its own Save out, not the control's rename or delete. */
  const saving = form.phase === "out" && form.way === "save"
  const onFocus = useHeld(list.id, form, saving, hold)
  const draft = form.shown.text
  const entries = draft === null ? null : countEntries(draft)
  const refused = form.refusal !== null ? refusalWords(form.refusal) : null
  const can = form.dirty && !saving && form.refusal === null && entries !== 0
  const save = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  return (
    <div data-slot="entries" onFocus={onFocus} className="flex min-w-0 flex-col gap-2" data-control={actions.list(list.id).control}>
      <Field className="gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <FieldLabel htmlFor={`${id}-text`}>{t("lists.entries")}</FieldLabel>
          {/* At rest its row says the count already; an edit's live count, or none, is the detail's own. */}
          {entries !== null && (form.dirty || entries === 0) && <Quiet className="tabular-nums">{counted(entries, "entry", "entries")}</Quiet>}
        </div>
        {failed && <ReadFailed {...failed} place="row" />}
        {draft === null ? (!failed && <span role="status" aria-label={t("lists.loadingEntries")}><Skeleton className="h-40 w-full rounded-md" /></span>) : (
          <InputGroup>
            <InputGroupTextarea id={`${id}-text`} className="read-only:text-muted-foreground max-h-80 min-h-40 font-mono" value={draft} spellCheck={false} readOnly={saving}
              aria-invalid={refused !== null || entries === 0 || undefined} aria-describedby={refused !== null || entries === 0 ? `${id}-text-error` : `${id}-text-hint`}
              onChange={(e) => form.edit({ text: e.target.value })} />
          </InputGroup>
        )}
        {refused !== null || entries === 0 ? <FieldError id={`${id}-text-error`}>{refused ?? t("lists.needsAtLeastOne")}</FieldError>
          : <p id={`${id}-text-hint`} className="text-muted-foreground text-2xs pointer-coarse:text-xs">{t("lists.entryHint")}</p>}
      </Field>
      {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
      <div data-slot="entries-foot" className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        <span className="mr-auto"><Limits manual /></span>
        {(form.dirty || saving) && <DraftActions busy={saving} slow={form.slow} canSave={can} onDiscard={form.discard} onSave={save} />}
      </div>
    </div>
  )
}

/* ───── a feed's URL and schedule ───── */

/** A feed's source as edited in place: its URL, null while it keeps what is stored, unseen, and how often it is read. */
type FeedDraft = { url: string | null; refresh: Refresh }
const feedDraft = (feed: FeedView): FeedDraft => ({ url: null, refresh: { seconds: feed.refreshEverySeconds, paused: feed.paused } })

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
    /* A URL kept as stored is left out, so a schedule alone reads nothing. */
    body: (shown) => {
      const url = checkUrl(shown.url ?? "")
      return { kind: "feed", name: feed.name, ...(url.kind === "ok" ? { url: url.url } : {}), refreshEverySeconds: shown.refresh.seconds, paused: shown.refresh.paused }
    },
    print: (field, value) => {
      if (field !== "refresh") return null
      const { seconds, paused } = value as Refresh
      return paused ? t("source.printRefreshOff") : t("source.printRefresh", { value: refreshWords(seconds) })
    },
    shows: () => true,
    fieldOf: (reason) => (reason === "badRefresh" ? "refresh" : "url"),
    resentWhy: t("source.changedSinceSave"),
    ownsNoAnswer: true,
  }
}

/** A feed's URL: shown as it is when the view hides none of it, else masked until its eye reads it. */
function FeedUrlField({ id, feed, value, disabled, refused, onType, onKeep }: {
  id: string; feed: FeedView; value: string | null; disabled: boolean; refused: string | null; onType: (url: string) => void; onKeep: () => void
}) {
  const plain = feed.hasHidden ? null : `https://${feed.address}`
  const [eye, setEye] = useState<number | null>(null)
  const shows = eye === feed.revision && !disabled
  const read = useListUrl(feed.id, feed.revision, plain === null && shows && value === null)
  const checked = checkUrl(value ?? "")
  const error = value === null ? refused : isDeeplink(value) ? deeplinkWords() : checked.kind === "invalid" ? checked.reason : checked.kind === "empty" && plain !== null ? requiredWords() : refused
  /* A URL in the draft is the reader's own and always shown. */
  const shown = value !== null ? value : plain ?? (shows ? (read.data ?? "") : "")
  const type = (next: string) => {
    if (plain === null && next === "") setEye(null)
    if ((plain === null && next === "") || next === plain || (read.data !== undefined && next === read.data)) return onKeep()
    onType(next)
  }
  return (
    <Field>
      <FieldLabel htmlFor={`${id}-url`}>URL</FieldLabel>
      <InputGroup>
        <InputGroupInput id={`${id}-url`} type="url" className="font-mono" autoComplete="off" spellCheck={false} value={shown} placeholder={plain === null ? maskedUrl(feed) : undefined} readOnly={disabled}
          aria-invalid={error !== null || undefined} aria-describedby={error !== null ? `${id}-url-error` : undefined} onChange={(e) => type(e.target.value)} />
        {plain === null && value === null && (
          <InputGroupAddon align="inline-end">
            <UrlReveal shown={shows} reveal={shows && value === null} read={read} disabled={disabled} onReveal={(on) => setEye(on ? feed.revision : null)} />
          </InputGroupAddon>
        )}
      </InputGroup>
      {error !== null && <FieldError id={`${id}-url-error`}>{error}</FieldError>}
    </Field>
  )
}

/** A feed's URL and how often it is read, saved together by their own Discard and Save, shown once either is edited. A new URL is
 * read before it lands; a schedule alone reads nothing. */
function FeedSource({ feed, hold }: { feed: FeedView; hold: HoldDraft }) {
  const id = useId()
  const form = useForm(feedForm(feed))
  /* Its own Save out, not the control's rename or delete. */
  const saving = form.phase === "out" && form.way === "save"
  const onFocus = useHeld(feed.id, form, saving, hold)
  const draft = form.shown
  const refusedAt = (field: keyof FeedDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const url = checkUrl(draft.url ?? "")
  const urlBad = draft.url !== null && (url.kind === "invalid" || isDeeplink(draft.url) || (url.kind === "empty" && !feed.hasHidden))
  const can = form.dirty && !saving && form.refusal === null && !urlBad
  const save = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  return (
    <div data-slot="feed-source" onFocus={onFocus} className="flex min-w-0 flex-col gap-2" data-control={actions.list(feed.id).control}>
      <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-3">
        <div className="min-w-0 flex-1 basis-64">
          <FeedUrlField id={id} feed={feed} value={draft.url} disabled={saving} refused={refusedAt("url")} onType={(next) => form.edit({ url: next })} onKeep={() => form.edit({}, ["url"])} />
        </div>
        <div className="max-w-full shrink-0">
          <RefreshField id={`${id}-refresh`} value={draft.refresh} provider={null} disabled={saving} refused={refusedAt("refresh")} onChange={(refresh) => form.edit({ refresh: everyOf(refresh) })} />
        </div>
      </div>
      {form.refusal?.field === null && <FieldError>{refusalWords(form.refusal)}</FieldError>}
      {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
      {(form.dirty || saving) && <DraftActions className="justify-end" busy={saving} slow={form.slow} canSave={can} onDiscard={form.discard} onSave={save} />}
    </div>
  )
}

/* ───── a bundle's tags ───── */

/** The most tags the table draws at once: a search narrows a bundle of thousands. */
const SHOWN_TAGS = 200

/** The destination's tags first, those a winning rule takes it through before the rest; then those a rule loaded, then the rest,
 * each by name. */
const tagRank = (t: CatalogTag, hit: Hit) => (hit.has(t.name) ? (hit.get(t.name) ? 0 : 1) : t.loaded ? 2 : 3)

/** A destination test's caption over what it tinted. */
function TestNote({ host, children }: { host: string; children: string }) {
  return <p data-slot="detail-test-note" className="text-muted-foreground">{children} <span className="font-mono">{host}</span></p>
}

function Tags({ list, view, query, hit, testedHost }: { list: FeedView; view: View; query: string; hit: Hit; testedHost: string | null }) {
  const catalog = useRead(catalogRead(list.id, list.revision))
  const [search, setSearch] = useState(query)
  const tags = useMemo(() => (catalog.state === "read" ? catalog.data.tags.toSorted((a, b) => tagRank(a, hit) - tagRank(b, hit) || a.name.localeCompare(b.name)) : []), [catalog, hit])
  const text = search.trim().toLowerCase()
  const found = tags.filter((t) => t.name.toLowerCase().includes(text))
  const shown = found.slice(0, SHOWN_TAGS)
  return (
    <div data-slot="tags" className="flex min-w-0 flex-col gap-2">
      {testedHost !== null && hit.size > 0 && <TestNote host={testedHost}>{t("lists.pinnedMatchesFor")}</TestNote>}
      <div className="flex min-w-0 items-center gap-2">
        <SearchField value={search} onValueChange={setSearch} label={t("lists.searchTags")} placeholder={t("lists.searchTagsPlaceholder")} className="min-w-0 flex-1" />
        {text !== "" && catalog.state === "read" && <Quiet role="status" className="shrink-0 tabular-nums">{tp("count.tagShownOf", tags.length, { shown: count(found.length), count: count(tags.length) })}</Quiet>}
      </div>
      {catalog.state === "failed" ? (
        <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-2 py-1.5"><ReadFailed place="empty" {...catalog} /></div>
      ) : catalog.state === "waiting" ? <span role="status" aria-label={t("lists.loadingTags")}><Skeleton className="h-40 w-full rounded-lg" /></span>
        : shown.length === 0 ? (
          <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-2 py-1.5">{text === "" ? <NoMatch title={t("lists.noTags")} /> : <NoMatch onClear={() => setSearch("")} />}</div>
        ) : (
          <div data-slot="tags-frame" className="max-h-80 overflow-y-auto rounded-lg border">
            <Table className="@row/main:table-fixed">
              <colgroup className="hidden @row/main:table-column-group"><col /><col className="w-28" /><col className="w-[32%]" /></colgroup>
              <TableHeader className="bg-background sticky top-0 z-10"><TableRow><TableHead>{t("lists.col.tag")}</TableHead><TableHead className="text-right">{t("lists.entries")}</TableHead><TableHead>{t("entity.usedBy")}</TableHead></TableRow></TableHeader>
              <TableBody>
                {shown.map((tag) => (
                  <TableRow key={tag.name} data-tag={tag.name} data-hit={hit.has(tag.name) || undefined} className={HIT}>
                    <TableCell className="whitespace-normal">
                      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="min-w-0 truncate font-mono" title={tag.name}>{tag.name}</span>
                        {tag.failure !== null && <Flag tone={sliceTone(tag)}>{sliceFailureWords(tag.failure)}</Flag>}
                      </span>
                    </TableCell>
                    <TableCell className="text-right whitespace-normal tabular-nums @row/main:whitespace-nowrap">
                      {tag.domains + tag.ips > 0 ? countWords(tag) : <Quiet>—</Quiet>}
                    </TableCell>
                    <TableCell className="max-w-36 overflow-hidden whitespace-normal @row/main:max-w-none"><UsedBy uses={ruleUses(refUses({ source: list.id, slice: tag.name }, view.routes), view)} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      {found.length > SHOWN_TAGS && <Quiet className="text-2xs pointer-coarse:text-xs">{t("lists.showingOf", { shown: SHOWN_TAGS, total: count(found.length) })}</Quiet>}
    </div>
  )
}

/* ───── a profile's lists ───── */

/** "743 domains", "36,912 IPs", "12 domains · 3 IPs", "0": a list's entries in their own units. */
function bucketWords({ domains, ips }: Pick<SliceView, "domains" | "ips">): string {
  if (domains === 0 && ips === 0) return "0"
  const words = [domains > 0 && tp("count.domain", domains, { count: count(domains) }), ips > 0 && tp("count.ip", ips, { count: count(ips) })].filter(Boolean)
  return words.join(" · ")
}

function Profile({ list, view, hit, testedHost }: { list: FeedView; view: View; hit: Hit; testedHost: string | null }) {
  const buckets = bucketsOf(list)
  return (
    <div data-slot="profile" className="flex min-w-0 flex-col gap-2">
      {testedHost !== null && hit.size > 0 && <TestNote host={testedHost}>{t("lists.matches")}</TestNote>}
      {buckets.length === 0 ? (
        <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-2 py-1.5"><NoMatch title={t("lists.noRulesetsYet")} /></div>
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table className="@row/main:table-fixed">
            <colgroup className="hidden @row/main:table-column-group"><col /><col className="w-36" /><col className="w-[32%]" /></colgroup>
            <TableHeader><TableRow><TableHead>{t("lists.col.ruleset")}</TableHead><TableHead className="text-right">{t("lists.entries")}</TableHead><TableHead>{t("entity.usedBy")}</TableHead></TableRow></TableHeader>
            <TableBody>
              {buckets.map((b) => (
                <TableRow key={b.slice} data-slice={b.slice} data-hit={hit.has(b.slice) || undefined} className={HIT}>
                  <TableCell className="whitespace-normal">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{bucketLabel(b.slice) ?? b.slice}</span>
                      {b.failure !== null && <Flag tone={sliceTone(b)}>{sliceFailureWords(b.failure)}</Flag>}
                    </span>
                  </TableCell>
                  <TableCell className="text-right whitespace-normal tabular-nums @row/main:whitespace-nowrap">{bucketWords(b)}</TableCell>
                  <TableCell className="max-w-36 overflow-hidden whitespace-normal @row/main:max-w-none"><UsedBy uses={ruleUses(refUses({ source: list.id, slice: b.slice }, view.routes), view)} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}

/* ───── the detail ───── */

/** A list expanded under its row. `found`, the slices a destination test found in it, are pinned and tinted, `testedHost` captioned
 * over them; a bundle's tag search opens on `tagQuery`. `hold` hears its draft. */
export function ListDetail({ list, view, found, testedHost, tagQuery, hold }: {
  list: MatchSourceView; view: View; found: readonly FoundSlice[] | null; testedHost: string | null; tagQuery: string; hold: HoldDraft
}) {
  /* One map while the answer stands, so a bundle of thousands of tags is sorted again only when it changes. */
  const said = JSON.stringify(found?.map((s) => [s.slice, s.wins]) ?? [])
  const hit: Hit = useMemo(() => new Map(JSON.parse(said) as [string, boolean][]), [said])
  if (list.kind === "manual") return <div data-slot="list-detail" data-list={list.id} className="flex min-w-0 flex-col gap-3"><Entries list={list} hold={hold} /></div>
  return (
    <div data-slot="list-detail" data-list={list.id} className="flex min-w-0 flex-col gap-3">
      {list.holds.kind === "geodat" && <Tags list={list} view={view} query={tagQuery} hit={hit} testedHost={testedHost} />}
      {list.holds.kind === "profile" && <Profile list={list} view={view} hit={hit} testedHost={testedHost} />}
      <FeedSource feed={list} hold={hold} />
    </div>
  )
}
