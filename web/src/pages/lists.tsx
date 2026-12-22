/* Rulesets: every list and feed in one full-width table, its search finding them by name, kind or tag, or testing a domain or an
 * IPv4 address, whose answer is drawn in the rows themselves. Any number of rows expand in place to what their list holds and what
 * of it is edited.
 *
 * Slots: [Search · + Add]; the table: Name | Used by | Actions; below 40rem of the page's width each row is a 2-row compact card:
 * Row 1 pairs Name and count (mirroring desktop's Name column), Row 2 pairs Used by on the left and actions on the right (wrapping
 * cleanly when narrow), with a single divider only above the expanded detail. A Name is [chevron · kind icon · name] [pencil] [count], a troubled
 * list's kind icon carrying its trouble's dot on its corner and a count of nothing its red mark,
 * a single feed's count underlined in dots where it skipped lines, its card saying how many. An expanded row or card stands on one
 * unified soft ground across desktop and mobile, its detail under it on the same ground. Actions: a feed's outlined
 * Refresh matches Sources (`[↻ 2h ago]`, amber/red when failing, peeking the failure on hover and opening its card on a click), then
 * outlined Create route for a profile and outlined Delete; a pasted list's Delete alone. Expanded rows are stored in `?inspect=` (comma-separated
 * when several are open).
 * Variant predicate: a destination search that is also a ruleset's name filters by the name, saying so over the rows with the
 * destination's Test; a destination search says over the rows how many hold it, lifts and lights them, the slices that hold it under
 * their Name and in Used by what each route does with it, and dims the rest; a destination the daemon refuses says why beside the
 * search, and a test that failed says so, as a route's does. Text filters the rows, and the stored tags or lists it found of a
 * bundle or a profile stand under its Name, its detail opening on that search.
 * Worst-case fit: names and addresses truncate inside their cell, the count never; on a phone a card's lines wrap and its count and
 * actions keep their bar. */
import { Fragment, useCallback, useEffect, useRef, useState, type ComponentProps, type MouseEvent } from "react"
import { useNavigate, useSearchParams } from "react-router"
import { ChevronDownIcon, ChevronRightIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ActionCard, Dotted, HOVER_GROUND, Tip, type Line } from "@/components/card"
import { EntityIcon, UsedBy } from "@/components/entity"
import { DeleteButton, DeleteDialog } from "@/components/delete-dialog"
import { DiscardDialog, LeaveDialog, useLeaveBlocker } from "@/components/discard-dialog"
import { AddListDialog, useListRefresh } from "@/components/list-dialogs"
import { DialogDrafts } from "@/components/form-dialog"
import { ListDetail, type HeldDraft, type HoldDraft } from "@/components/list-detail"
import { foundIn, ListMark, ruleUses, SliceChip, type FoundSlice } from "@/components/list-parts"
import { NAME_REFUSALS, NameEdit } from "@/components/name-edit"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { RefreshControl, RefreshFailureCard } from "@/components/refresh-control"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned, ToneNote } from "@/components/status"
import { actions, newId, testFailedWords } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, compact, count, counted, DEFAULT_REFRESH, spanOf } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import { bucketsOf, countWords, firstReadRuns, kindWords, listNameTaken, listTrouble, looksLikeAddress, looksLikeDestination, profileRules, sourceFailing, usesByRoute, whyFailed } from "@/lib/lists"
import { serversRead, stateRead, useMatch, useServerIndex, useSettled } from "@/lib/queries"
import { MAX_NAME_LENGTH, type FeedView, type ListId, type MatchResponse, type MatchSourceInput, type MatchSourceView, type View } from "@/lib/schema"
import { fromProfileAt, type Use } from "@/lib/slots"
import { useMainWide } from "@/lib/main-width"
import { workedMark } from "@/lib/troubles"
import { isPending, useControl } from "@/lib/use-write"
import { cn } from "@/lib/utils"
import { ascii } from "../../shared/route-entry.ts"

/** What a text search finds a list by itself: its name, its kind and a feed's address. */
const ownWords = (list: MatchSourceView) => [list.name, kindWords(list), ...(list.kind === "feed" ? [list.address] : [])]

/** The most stored slices a text search lists under a Name; its detail holds the rest. */
const SHOWN_HITS = 4

/** One row as the table draws it: the list, what a destination test found in it, the stored slices a text search found of it rather
 * than of its own words, and whether the test leaves it dim. */
type Row = { readonly list: MatchSourceView; readonly found: { slices: FoundSlice[]; uses: Use[] } | null; readonly hits: readonly FoundSlice[]; readonly dim: boolean }

/** What a row does with the page: toggles its detail, asks to delete its list, and which rows are expanded. */
type Opens = { readonly onToggle: (row: Row) => void; readonly onDelete: (list: MatchSourceView) => void; readonly expanded: ReadonlySet<ListId> }

/** What in a row has a press of its own, which a press on the row leaves alone: a control, or the expanded detail. */
const OWN_PRESS = "button, a, input, label, select, textarea, [role=checkbox], [role=button], [data-slot=list-detail]"
/** A press on a row's ground toggles it, as its name does; one that ends a text selection selects. */
const pressesRow = (e: MouseEvent<HTMLElement>) =>
  e.target instanceof Element && e.currentTarget.contains(e.target) && e.target.closest(OWN_PRESS) === null && !window.getSelection()?.toString()

/** What a list holds, beside its name: "18 entries", "6 tags", "4 rulesets", "48.2k domains"; none before a feed's first snapshot. */
function holdsWords(list: MatchSourceView): string | null {
  if (list.kind === "manual") {
    const s = list.slices[0]
    return s ? counted(s.domains + s.ips, "entry", "entries") : null
  }
  if (list.fetch.workedAt === null) return null
  if (list.holds.kind === "geodat") return tp("count.tag", list.holds.tags, { count: count(list.holds.tags) })
  if (list.holds.kind === "profile") return counted(bucketsOf(list).length, "ruleset")
  const s = list.slices[0]
  if (!s) return null
  const domains = tp("count.domain", s.domains, { count: compact(s.domains) })
  const ips = tp("count.ip", s.ips, { count: compact(s.ips) })
  return s.ips === 0 ? domains : s.domains === 0 ? ips : `${domains} · ${ips}`
}

/** What a test or a search found of a list, under its Name: the slices that hold the destination, or the stored ones a text found. */
function Found({ row }: { row: Row }) {
  const { list, found, hits } = row
  if (found !== null) {
    const tags = list.kind === "feed" && list.holds.kind === "geodat" ? list.holds.tags : null
    return (
      <span data-slot="found" className="flex min-w-0 flex-col items-start gap-1 pl-10">
        {found.slices.map((s) => <SliceChip key={s.slice} slice={s} />)}
        {tags !== null && <Quiet className="tabular-nums">{t("lists.tagsHaveIt", { matched: found.slices.length, total: count(tags) })}</Quiet>}
      </span>
    )
  }
  if (hits.length === 0) return null
  return (
    <span data-slot="found" className="flex min-w-0 flex-wrap items-center gap-1 pl-10">
      {hits.slice(0, SHOWN_HITS).map((s) => <SliceChip key={s.slice} slice={s} />)}
      {hits.length > SHOWN_HITS && <Quiet className="tabular-nums">{t("lists.moreHits", { n: hits.length - SHOWN_HITS })}</Quiet>}
    </span>
  )
}

/** The input a rename sends: the name alone, the text, URL and schedule as stored. */
const renamed = (list: MatchSourceView, name: string): MatchSourceInput =>
  (list.kind === "manual" ? { kind: "manual", name } : { kind: "feed", name, refreshEverySeconds: list.refreshEverySeconds, paused: list.paused })

/** A row's name: [chevron · kind icon · name] to expand/collapse, as a press on the row's ground does, then `NameEdit`'s pencil alone,
 * whose field takes the name's place while it is open. A rename's ✓ or Enter commits it; a name the daemon refuses opens the field
 * again on what was sent. A troubled list's kind icon carries its trouble's dot on its corner, as the Menu button carries the list's,
 * so no name moves and the row stays one line. The dot is not heard: the row's failing Refresh or its count of nothing says the
 * trouble. */
function ListName({ list, view, open, detail, onToggle }: { list: MatchSourceView; view: View; open: boolean; detail: string; onToggle: () => void }) {
  const rename = useControl(actions.list(list.id), "rename")
  const pending = isPending(rename.phase)
  /* Its own rename out, not the control's Save or Delete, which only disable the name button. */
  const renamingOut = pending && rename.way === "rename"
  const press = (name: string, canDraw: () => boolean) => rename.press(renamed(list, name), {
    what: list.name, precondition: { kind: "replace", revision: list.revision },
    shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && canDraw(),
  })
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon
  const shown = rename.sent?.name || list.name
  const mono = list.kind === "feed" && list.holds.kind === "geodat"
  return (
    <span className="flex min-w-0 items-center gap-1 has-[[data-editing]]:flex-1">
      <button type="button" aria-label={shown} title={shown} aria-expanded={open} aria-controls={open ? detail : undefined} aria-description={open ? t("lists.collapseDetails") : t("lists.expandDetails")} onClick={onToggle}
        className="tap focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 -ml-1 inline-flex min-h-6 min-w-0 items-center gap-1.5 rounded-md px-1 text-left transition-colors outline-none focus-visible:ring-2">
        <Chevron aria-hidden className="text-muted-foreground group-hover/list-row:text-foreground size-3.5 shrink-0 transition-colors" />
        <ListMark list={list} />
        {/* The field takes the name's place while it is open, the chevron and the icon staying where they are. */}
        <span className={cn("min-w-0 truncate font-medium group-has-[[data-slot=name-edit][data-editing]]/list-name:hidden", mono && "font-mono")}>{shown}</span>
      </button>
      <span className="sr-only">{kindWords(list)}</span>
      <NameEdit trigger="pencil" as="span" mono={mono} maxLength={MAX_NAME_LENGTH}
        shown={shown} start={list.name}
        pending={renamingOut} waits={pending} refusal={rename.refusal}
        refuse={(text) => (listNameTaken(text, view.lists, list.id) ? "nameTaken" : null)} onCommit={press} />
    </span>
  )
}

/** A list's muted count, in the row's own size. A single feed that skipped lines underlines it in dots, and its card says its exact
 * counts and the skipped. */
function HoldsCount({ list, holds }: { list: MatchSourceView; holds: string }) {
  const s = list.kind === "feed" && list.holds.kind === "single" ? list.slices[0] : undefined
  const quiet = "shrink-0 whitespace-nowrap tabular-nums"
  if (s === undefined || s.skipped === 0) return <Quiet className={quiet}>{holds}</Quiet>
  const lines: Line[] = [
    { name: t("lists.domains"), words: count(s.domains) },
    ...(s.ips > 0 ? [{ name: t("lists.ips"), words: count(s.ips) }] : []),
    { name: t("source.skipped"), words: tp("count.line", s.skipped, { count: count(s.skipped) }) },
  ]
  const label = [holds, ...lines.map((l) => `${l.name} ${l.words}`)].join(". ")
  return <ActionCard lines={lines} label={label} className={cn("text-muted-foreground items-center justify-center -mx-1.5 px-1.5 transition-colors hover:text-foreground", HOVER_GROUND, quiet)}><Dotted>{holds}</Dotted></ActionCard>
}

/** What a list holds, in red with its mark where none of it is usable; nothing before a feed's first snapshot. */
function ListCount({ list }: { list: MatchSourceView }) {
  const holds = holdsWords(list)
  if (holds === null) return null
  if (listTrouble(list)?.kind === "empty") return <Toned tone="bad" className="shrink-0 whitespace-nowrap tabular-nums">{holds}</Toned>
  return <HoldsCount list={list} holds={holds} />
}

/** A row's Name: its name, its count beside it in the table (or right-aligned on a mobile card via `alignCount`), and what a search found under it. */
function NameCell({ row, view, opens, detailPrefix, withCount, alignCount = false }: {
  row: Row; view: View; opens: Opens; detailPrefix: string; withCount: boolean; alignCount?: boolean
}) {
  const { list } = row
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span className={cn("group/list-name flex min-w-0 items-center gap-x-3.5 gap-y-2", alignCount ? "@max-[18rem]/main:flex-wrap" : "-my-0.5")}>
        <ListName list={list} view={view} open={opens.expanded.has(list.id)} detail={`${detailPrefix}-${list.id}`} onToggle={() => opens.onToggle(row)} />
        {/* The count makes way while the name is typed, so the field's Save and Cancel never meet it. */}
        {withCount && <span className={cn("flex shrink-0 group-has-[[data-slot=name-edit][data-editing]]/list-name:hidden", alignCount && "ml-auto @max-[18rem]/main:ml-0 @max-[18rem]/main:basis-full")}><ListCount list={list} /></span>}
      </span>
      <Found row={row} />
    </span>
  )
}

/** What a test found the routes do with the list, else the routes that use it. */
const testedUses = (row: Row, test: MatchResponse | null) => (row.found !== null && test !== null && row.found.uses.length > 0 ? row.found.uses : null)

const usesOf = (row: Row, view: View, test: MatchResponse | null): Use[] => testedUses(row, test) ?? ruleUses(usesByRoute(row.list.usedBy, view.routes), view)

/** A feed's Refresh control, matching Sources: healthy `[↻ 2h ago]`, paused `Auto-refresh off [↻]`, and failing amber `[↻ 3d ago]`
 * (or red `[↻]` before any snapshot) opening the failure card with reason, Last worked, Next, and Retry. */
function FeedRefresh({ feed }: { feed: FeedView }) {
  const now = useNow()
  const refresh = useListRefresh(feed)
  const { workedAt } = feed.fetch
  const hasSnapshot = workedAt !== null
  const failing = sourceFailing(feed)
  const autoOff = feed.paused && (hasSnapshot || !failing)
  const first = firstReadRuns(feed)
  const tone = failing && !autoOff ? (hasSnapshot ? "warn" : "bad") : null
  const shown = autoOff || first || workedAt === null ? null : ago(workedAt, now)
  const heard = tone !== null ? (shown !== null ? t("lists.refreshNamedFailingAge", { name: feed.name, age: shown }) : t("lists.refreshNamedFailing", { name: feed.name }))
    : refresh.running || first ? t("lists.refreshingNamed", { name: feed.name })
    : autoOff ? (failing ? t("lists.refreshNamedAutoOffFailed", { name: feed.name }) : t("lists.refreshNamedAutoOff", { name: feed.name }))
    : shown !== null ? t("lists.refreshNamedAge", { name: feed.name, age: shown })
    : t("lists.refreshNamed", { name: feed.name })
  const worked = workedMark(workedAt !== null ? { kind: "at", at: Date.parse(workedAt) } : { kind: "never" }, now)
  const nextIn = spanOf(Math.max(0, Date.parse(feed.dueAt) - now))
  return (
    <span className="inline-flex items-center gap-1.5">
      <RefreshControl
        shown={shown}
        heard={heard}
        tone={tone}
        autoOff={autoOff}
        paused={feed.paused}
        turning={refresh.running || first}
        spinning={refresh.running || first}
        showReduced={refresh.running || first}
        nextIn={nextIn}
        intervalSeconds={feed.refreshEverySeconds || DEFAULT_REFRESH}
        onRefresh={refresh.go}
        failure={failing
          ? <RefreshFailureCard reason={whyFailed(feed)} tone={tone} worked={worked} nextIn={nextIn} paused={feed.paused} pending={refresh.running} spinning={refresh.running} onRetry={refresh.go} />
          : null}
      />
    </span>
  )
}

/** A row's actions: a feed's outlined Refresh, then a profile's outlined Create route and outlined Delete, matching Refresh and
 * Sources' action bar. A pasted list has no schedule, so Delete stands alone. */
function RowActions({ list, onDelete }: { list: MatchSourceView; onDelete: Opens["onDelete"] }) {
  const navigate = useNavigate()
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-x-1.5 gap-y-2">
      {list.kind === "feed" && <FeedRefresh feed={list} />}
      {list.kind === "feed" && list.holds.kind === "profile" && (
        <Tip lines={[{ words: t("lists.createRoute") }]}>
          <Button size="icon" variant="outline" className="shrink-0"
            aria-label={t("lists.createRouteFrom", { name: list.name })} disabled={profileRules(list).length === 0}
            onClick={() => void navigate(fromProfileAt(list.id), { state: { inApp: true } })}><EntityIcon kind="route" /></Button>
        </Tip>
      )}
      <DeleteButton name={list.name} onDelete={() => onDelete(list)} />
    </span>
  )
}

/** A list a destination test found the destination in: the brand's edge and a tint of it, the rest dimmed. */
const HIT_ROW = "data-[hit]:bg-brand/6 data-[hit]:border-brand/50"
const ROW = `${HIT_ROW} data-[dim]:[&>td]:opacity-45`
const CARD = "data-[hit]:border-brand data-[hit]:bg-brand-wash data-[dim]:*:opacity-45"
/** An expanded row's or card's unified soft ground across desktop and mobile; a row a test found keeps the brand's tint instead.
 * The header's button is `aria-expanded`, and its detail may hold one, so the ground stands over the table's own for such rows. */
const OPEN_GROUND = "bg-muted/30 has-aria-expanded:bg-muted/30 dark:bg-muted/20 dark:has-aria-expanded:bg-muted/20"

/** What an expanded row draws under it, the same in the table and in a card. */
type Detail = {
  readonly view: View
  readonly test: MatchResponse | null
  readonly tagQueries: Readonly<Record<ListId, string>>
  readonly openings: Readonly<Record<ListId, number>>
  readonly hold: HoldDraft
}

function RowDetail({ row, detail, idPrefix }: { row: Row; detail: Detail; idPrefix: string }) {
  return (
    <div id={`${idPrefix}-${row.list.id}`}>
      <ListDetail key={detail.openings[row.list.id] ?? 0} list={row.list} view={detail.view} found={row.found?.slices ?? null}
        testedHost={detail.test?.normalized ?? null} tagQuery={detail.tagQueries[row.list.id] ?? ""} hold={detail.hold} />
    </div>
  )
}

/** The table, from 40rem of the page's width: one row a list, each the same height at rest, its cells centred; any expanded row's
 * detail sits directly under it on the same unified soft ground with zero border jump. */
function ListTable({ rows, view, test, opens, detail }: { rows: readonly Row[]; view: View; test: MatchResponse | null; opens: Opens; detail: Detail }) {
  return (
    <div data-slot="lists-table" className="overflow-hidden rounded-lg border">
      <Table className="table-fixed">
        <colgroup><col className="w-[44%]" /><col /><col className="w-60" /></colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>{t("server.col.name")}</TableHead><TableHead>{t("entity.usedBy")}</TableHead>
            <TableHead className="text-right"><span className="sr-only">{t("lists.actionsCol")}</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="[&_tr:last-child]:border-b [&_tr:last-child]:border-b-transparent">
          {rows.map((row) => {
            const open = opens.expanded.has(row.list.id)
            return (
              <Fragment key={row.list.id}>
                <TableRow data-list={row.list.id} data-hit={row.found !== null || undefined} data-dim={row.dim || undefined} data-expanded={open || undefined}
                  onClick={(e) => { if (pressesRow(e)) opens.onToggle(row) }}
                  className={cn("group/list-row h-14 cursor-pointer align-middle has-aria-expanded:bg-transparent", open && [row.found === null && [OPEN_GROUND, "hover:bg-muted/35 dark:hover:bg-muted/25"]], ROW, open && "border-b-transparent")}>
                  <TableCell className="overflow-hidden"><NameCell row={row} view={view} opens={opens} detailPrefix="list-detail" withCount /></TableCell>
                  <TableCell className="min-w-0 overflow-hidden whitespace-normal"><UsedBy uses={usesOf(row, view, test)} /></TableCell>
                  <TableCell className="text-right"><RowActions list={row.list} onDelete={opens.onDelete} /></TableCell>
                </TableRow>
                {open && (
                  <TableRow data-slot="list-detail-row" data-hit={row.found !== null || undefined}
                    className={cn("has-aria-expanded:bg-transparent hover:bg-transparent", row.found === null && [OPEN_GROUND, "hover:bg-muted/30 dark:hover:bg-muted/20"], HIT_ROW)}>
                    <TableCell colSpan={3} className="pt-1 pr-3 pb-4 pl-9 whitespace-normal"><RowDetail row={row} detail={detail} idPrefix="list-detail" /></TableCell>
                  </TableRow>
                )}
              </Fragment>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

/** Below 40rem: each list a 2-row compact card with no mid-card divider — Row 1 pairs [chevron · kind icon · name] [pencil] with its
 * count (mirroring desktop's Name column), Row 2 pairs single-line Used by (collapsing overflowing runs into a popover) on the
 * left with actions on the right, and an expanded card opens its detail below a single divider on the same soft ground as desktop. */
function ListCards({ rows, view, test, opens, detail }: { rows: readonly Row[]; view: View; test: MatchResponse | null; opens: Opens; detail: Detail }) {
  return (
    <ul data-slot="lists-cards" aria-label={t("nav.rulesets")} className="flex flex-col gap-2">
      {rows.map((row) => {
        const open = opens.expanded.has(row.list.id)
        const uses = usesOf(row, view, test)
        return (
          <li key={row.list.id} data-list={row.list.id} data-hit={row.found !== null || undefined} data-dim={row.dim || undefined} data-expanded={open || undefined}
            onClick={(e) => { if (pressesRow(e)) opens.onToggle(row) }}
            className={cn("group/list-row flex cursor-pointer flex-col gap-3 rounded-lg border p-3 transition-colors", open && row.found === null && "bg-muted/30 dark:bg-muted/20 border-foreground/15", CARD)}>
            <NameCell row={row} view={view} opens={opens} detailPrefix="list-card-detail" withCount alignCount />
            <div data-slot="card-meta" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              {uses.length > 0 && <UsedBy labelled dense uses={uses} className="max-w-full flex-1 basis-28" />}
              <span className="ml-auto flex min-w-0 max-w-full items-center"><RowActions list={row.list} onDelete={opens.onDelete} /></span>
            </div>
            {open && <div data-slot="card-detail" className="cursor-auto border-t pt-3"><RowDetail row={row} detail={detail} idPrefix="list-card-detail" /></div>}
          </li>
        )
      })}
    </ul>
  )
}

const ListsWaiting = () => (
  <div className="flex flex-col gap-3" aria-busy aria-label={t("lists.loadingRulesets")}>
    <Skeleton className="h-7 w-full rounded-md" />
    <Skeleton className="h-64 w-full rounded-lg" />
  </div>
)

/** Where a destination test puts a row: one a winning rule takes the destination through, one that holds it, one that doesn't. */
const testRank = ({ found }: Row) => (found === null ? 2 : found.slices.some((s) => s.wins) ? 0 : 1)

/** A destination test's verdict, over the rows: how many lists hold it. */
function TestNote({ host, matched }: { host: string; matched: number }) {
  return (
    <p role="status" data-slot="test-note">
      {matched === 0 ? t("lists.noRulesetMatches") : tp("count.rulesetMatches", matched)} <span className="font-mono">{host}</span>
    </p>
  )
}

/** The line over the rows that says how the search reads them: a test's verdict, or a name filter, with the press that reads the
 * search the other way. */
function SearchLine(props: ComponentProps<"div">) {
  return <div data-slot="search-line" {...props} className="text-muted-foreground -mt-2 flex flex-wrap items-center gap-2 px-1" />
}

/** The expanded row IDs encoded in `?inspect=`, filtered to lists currently in the view. */
function inspectIds(raw: string | null, lists: readonly MatchSourceView[]): Set<ListId> {
  if (!raw) return new Set()
  const byId = new Map<string, ListId>(lists.map((l) => [l.id, l.id]))
  const out = new Set<ListId>()
  for (const part of raw.split(",")) {
    const id = byId.get(part)
    if (id !== undefined) out.add(id)
  }
  return out
}

function Lists({ view }: { view: View }) {
  const servers = useServerIndex()
  const serverList = useRead(serversRead)
  const [search, setSearch] = useState("")
  const searchControl = useRef<HTMLInputElement>(null)
  const [adding, setAdding] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<ListId | null>(null)

  /* Expanded rows live in `?inspect=` (comma-separated when several are open), so deep links open and multiple rows stay open. */
  const [params, setParams] = useSearchParams()
  const inspect = params.get("inspect")
  const expanded = inspectIds(inspect, view.lists)
  const [tagQueries, setTagQueries] = useState<Record<ListId, string>>({})
  const [openings, setOpenings] = useState<Record<ListId, number>>({})
  /* The row a link or Add asked to scroll into view. */
  const reveal = useRef<ListId | null>([...expanded][0] ?? null)
  const drafts = useRef(new Map<ListId, HeldDraft>())
  const resume = useRef<HeldDraft["resume"] | null>(null)
  /* Drawn copy of dirty IDs: a row holding a draft stays in the table whatever filters it, so filtering never drops its draft. */
  const [dirtyIds, setDirtyIds] = useState<ReadonlySet<ListId>>(() => new Set())
  const hold: HoldDraft = useCallback((id, draft) => {
    const had = drafts.current.has(id)
    if (draft === null) {
      if (!had) return
      drafts.current.delete(id)
    } else {
      drafts.current.set(id, draft)
      if (had) return
    }
    setDirtyIds(new Set(drafts.current.keys()))
  }, [])
  const wide = useMainWide(40)
  /* Row awaiting Discard confirmation before collapsing. */
  const [asking, setAsking] = useState<ListId | null>(null)

  const setInspect = (nextIds: Iterable<ListId>) => {
    const list = [...new Set(nextIds)]
    setParams((p) => {
      const next = new URLSearchParams(p)
      if (list.length === 0) next.delete("inspect")
      else next.set("inspect", list.join(","))
      return next
    }, { replace: true })
  }
  const openRow = (id: ListId, tagQuery: string, shows: boolean) => {
    setTagQueries((was) => ({ ...was, [id]: tagQuery }))
    setOpenings((was) => ({ ...was, [id]: (was[id] ?? 0) + 1 }))
    if (shows) reveal.current = id
    setInspect([...expanded, id])
  }
  const closeRow = (id: ListId) => {
    setInspect([...expanded].filter((x) => x !== id))
  }
  useEffect(() => {
    const id = reveal.current
    if (id === null || !expanded.has(id)) return
    reveal.current = null
    const el = [...document.querySelectorAll<HTMLElement>(`tr[data-list="${id}"], li[data-list="${id}"]`)].find((e) => e.getClientRects().length > 0)
    el?.scrollIntoView({ block: "nearest" })
  })
  const { blocker, asks, drafts: heard } = useLeaveBlocker({
    /* Away from the page, or a URL move that drops an expanded row holding a draft (such as clicking Rulesets in the sidebar). */
    leaves: (current, next) => {
      if (drafts.current.size === 0) return false
      if (next.pathname !== current.pathname) return true
      const nextOpen = new Set((new URLSearchParams(next.search).get("inspect") ?? "").split(",").filter(Boolean))
      return [...drafts.current.keys()].some((id) => !nextOpen.has(id))
    },
  })

  const typed = search.trim()
  const text = typed.toLowerCase()
  /* A destination that is also a ruleset's name filters by the name, unless its test was asked for: the search it was asked on. */
  const [forcedTest, setForcedTest] = useState<string | null>(null)
  const typeSearch = (next: string) => {
    setSearch(next)
    setForcedTest(null)
  }
  const canTest = looksLikeDestination(typed)
  const nameHit = text !== "" && view.lists.some((l) => l.name.toLowerCase().includes(text))
  const nameCollision = canTest && nameHit
  const destination = canTest && (!nameCollision || forcedTest === typed)
  const asked = useSettled(destination ? typed.toLowerCase() : "", 300)
  const match = useMatch(destination && asked !== "" ? { query: asked } : null)
  /* An answer stands for the destination it was asked of, never for one typed since. */
  const test = destination && match.data !== undefined && match.data.normalized === ascii(typed.replace(/\.$/, "")) ? match.data : null
  /* A test that failed, refused or unanswered, says why beside the search, as a route's does, and draws nothing on the rows. */
  const failed = destination && match.isError ? testFailedWords(match.error) : null
  /* A destination still settling or on its way draws nothing on the rows until its answer lands. */
  const pending = destination && test === null && !match.isError

  const has = (word: string) => word.toLowerCase().includes(text)
  /* The stored slices a text finds of a list whose own words it doesn't: what puts the list in the rows. */
  const hitsOf = (list: MatchSourceView): FoundSlice[] =>
    (text === "" || ownWords(list).some(has) ? [] : list.slices.filter((s) => has(s.slice)).map((s) => ({ slice: s.slice, count: countWords(s), wins: false })))
  const textHit = (list: MatchSourceView) => text === "" || ownWords(list).some(has) || list.slices.some((s) => has(s.slice))
  const held = (l: MatchSourceView) => dirtyIds.has(l.id)
  const rows: Row[] = view.lists
    .filter((l) => held(l) || destination || textHit(l))
    .map((list) => {
      const found = test === null ? null : foundIn(list, test, view)
      return { list, found, hits: destination ? [] : hitsOf(list), dim: test !== null && found === null && !textHit(list) }
    })
    /* A test's answer leads: the lists a winning rule takes it through, then the rest that hold it, then the dimmed; each by name. */
    .toSorted((a, b) => testRank(a) - testRank(b) || a.list.name.localeCompare(b.list.name))
  /* How many lists hold the answer, said over the rows. */
  const matched = test === null ? null : rows.filter((r) => r.found !== null).length

  /* A bundle opens on the text whose tags put it in the rows; collapsing a dirty row asks first. */
  const onToggle = (row: Row) => {
    if (expanded.has(row.list.id)) {
      if (drafts.current.has(row.list.id)) setAsking(row.list.id)
      else closeRow(row.list.id)
      return
    }
    const query = row.list.kind === "feed" && row.list.holds.kind === "geodat" && row.hits.length > 0 ? typed : ""
    openRow(row.list.id, query, false)
  }
  /* What Add opens: the list's row, expanded and in view without dropping other open rows. */
  const openList = (id: ListId) => openRow(id, "", true)
  const opens: Opens = { onToggle, onDelete: (list) => setDeleting(list.id), expanded }
  const detail: Detail = { view, test, tagQueries, openings, hold }

  const add = () => setAdding(newId())
  const doomed = deleting === null ? undefined : view.lists.find((l) => l.id === deleting)
  const soleDirtyName = dirtyIds.size === 1 ? view.lists.find((l) => dirtyIds.has(l.id))?.name : undefined
  const dialogsDrawn = (
    <>
      {adding !== null && (
        <AddListDialog key={adding} opening={adding} view={view} onClose={() => setAdding(null)} onAdded={(made) => openList(made.id)} onOpenExisting={openList} />
      )}
      {doomed && <DeleteDialog doomed={{ kind: "list", list: doomed }} view={view} servers={servers} list={serverList} onClose={() => setDeleting(null)} />}
      <DiscardDialog open={asking !== null} name={asking !== null ? view.lists.find((l) => l.id === asking)?.name : undefined}
        onOpenChange={(on) => {
          if (!on && asking !== null) {
            resume.current = drafts.current.get(asking)?.resume ?? null
            setAsking(null)
          }
        }}
        onCloseAutoFocus={(e) => { resume.current?.(e); resume.current = null }} onDiscard={() => {
          if (asking !== null) {
            drafts.current.get(asking)?.discard()
            hold(asking, null)
            closeRow(asking)
          }
          setAsking(null)
        }} />
      <LeaveDialog open={asks} name={soleDirtyName} blocker={blocker}
        back={() => [...document.querySelectorAll<HTMLElement>("[data-slot=list-detail] textarea, [data-slot=list-detail] input")].find((e) => e.getClientRects().length > 0) ?? null}
        onDiscard={() => { for (const draft of drafts.current.values()) draft.discard() }} />
    </>
  )

  if (view.lists.length === 0) {
    return (
      <DialogDrafts.Provider value={heard}>
        <div className="min-w-0">
          <EmptyState icon={<EntityIcon kind="rulesets" />} title={t("lists.noRulesets")}>
            <Button onClick={add}><PlusIcon />{t("commit.add")}</Button>
          </EmptyState>
          {dialogsDrawn}
        </div>
      </DialogDrafts.Provider>
    )
  }

  return (
    <DialogDrafts.Provider value={heard}>
      <div className="flex min-w-0 flex-col gap-4">
        <Toolbar>
          <SearchField ref={searchControl} value={search} onValueChange={typeSearch} label={t("lists.searchLabel")} placeholder={t("lists.searchPlaceholder")}
            className="max-w-xl min-w-0 flex-1 basis-32" icon={pending ? <Spinner aria-label={t("server.testing")} className="size-3.5" /> : undefined} />
          <Button className="shrink-0 @row/main:ml-auto" onClick={add}>
            <PlusIcon />{t("commit.add")}
          </Button>
          {failed !== null && <ToneNote tone="warn" role="status" data-slot="test-status" className="basis-full">{failed}</ToneNote>}
        </Toolbar>
        {nameCollision && destination ? (
          <SearchLine>
            {test !== null && matched !== null && <TestNote host={test.normalized} matched={matched} />}
            <Button type="button" size="sm" variant="outline" onClick={() => { setForcedTest(null); searchControl.current?.focus({ preventScroll: true }) }}>
              {t("lists.filterByName")}
            </Button>
          </SearchLine>
        ) : test !== null && matched === 0 && <SearchLine><TestNote host={test.normalized} matched={0} /></SearchLine>}
        {nameCollision && !destination && (
          <SearchLine role="status" data-slot="name-filter-note">
            <span>{t("lists.filteredByName")}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => { setForcedTest(typed); searchControl.current?.focus({ preventScroll: true }) }}>
              {t("lists.testPrefix")}<span className="font-mono">{typed}</span>{t("lists.testAsSuffix", { kind: looksLikeAddress(typed) ? t("lists.testAsIp") : t("lists.testAsDomain") })}
            </Button>
          </SearchLine>
        )}
        {rows.length === 0 ? (
          <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-3 py-1.5">
            <NoMatch onClear={() => { typeSearch(""); searchControl.current?.focus({ preventScroll: true }) }} />
          </div>
        ) : (
          wide ? <ListTable rows={rows} view={view} test={test} opens={opens} detail={detail} />
            : <ListCards rows={rows} view={view} test={test} opens={opens} detail={detail} />
        )}
        {dialogsDrawn}
      </div>
    </DialogDrafts.Provider>
  )
}

/** Every list and feed in one table, at /rulesets. */
export function ListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
