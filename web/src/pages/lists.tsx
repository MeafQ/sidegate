/* Rulesets: every list and feed in one full-width table, its search finding them by name, kind or tag, or testing a domain or an
 * IPv4 address, whose answer is drawn in the rows themselves. A bundle's or a profile's contents open in a Sheet on the right.
 *
 * Slots: [Search · Needs attention (N) · + Add ruleset]; the table: Name | Used by | Actions; below 40rem of the page's width each
 * row is a card: its Name, its Used by, and a bar of its freshness and actions. A Name's kind is its icon's hover, its trouble a
 * toned line under it. A bundle's or a profile's Name holds its count chip, `33 tags ›`, which opens it. Actions: a feed's age is
 * its Refresh, `[↻ 2h ago]`, then Create route for a profile, Settings or Edit, and Delete, each its own icon button.
 * Variant predicate: a destination search says over the rows how many hold it, lifts and lights them, the slices that hold it under
 * their Name and in Used by what each route does with it, and dims the rest; a destination the daemon refuses says why beside the search. Text filters the rows, and
 * the stored tags or cells it found of a bundle or a profile stand under its Name, its Sheet opening on that search.
 * Worst-case fit: names and addresses truncate inside their cell, the count chip never; on a phone a card's lines wrap and its actions
 * keep their row. */
import { useRef, useState } from "react"
import { useNavigate } from "react-router"
import { AlertTriangleIcon, ChevronRightIcon, ListTreeIcon, PencilIcon, PlusIcon, RefreshCwIcon, Settings2Icon, SplitIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Toggle } from "@/components/ui/toggle"
import { Tip } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { DeleteDialog } from "@/components/delete-dialog"
import { AddListDialog, EditTextDialog, FeedSettingsDialog, useListDialogs, useListRefresh } from "@/components/list-dialogs"
import { foundIn, KindIcon, RouteLinks, SliceChip, UseLines, type FoundSlice, type FoundUse } from "@/components/list-parts"
import { inspectable, ListSheet, sliceCount, type Inspecting } from "@/components/list-sheet"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned } from "@/components/status"
import { ApiError, errorWords, newId } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, DEFAULT_REFRESH, refreshWords, span } from "@/lib/format"
import { countWords, firstReadRuns, freshness, kindWords, listTrouble, looksLikeDestination, refreshTroubled, usesByRoute, whyFailed } from "@/lib/lists"
import { serversRead, stateRead, useMatch, useServerIndex, useSettled } from "@/lib/queries"
import type { FeedView, ListId, MatchResponse, MatchSourceView, View } from "@/lib/schema"
import { fromProfileAt } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** What a text search finds a list by itself: its name, its kind and a feed's address. */
const ownWords = (list: MatchSourceView) => [list.name, kindWords(list), ...(list.kind === "feed" ? [list.address] : [])]

/** The most stored slices a text search lists under a Name; its Sheet holds the rest. */
const SHOWN_HITS = 4

/** One row as the table draws it: the list, what a destination test found in it, the stored slices a text search found of it rather
 * than of its own words, and whether the test leaves it dim. */
type Row = { readonly list: MatchSourceView; readonly found: { slices: FoundSlice[]; uses: FoundUse[] } | null; readonly hits: readonly FoundSlice[]; readonly dim: boolean }

type Opens = { readonly onOpen: (kind: "edit" | "settings" | "delete", list: MatchSourceView) => void; readonly onInspect: (row: Row, from: HTMLElement) => void; readonly inspected: ListId | null }

/** What a test or a search found of a list, under its Name: the slices that hold the destination, or the stored ones a text found. */
function Found({ row }: { row: Row }) {
  const { list, found, hits } = row
  if (found !== null) {
    const tags = list.kind === "feed" && list.holds.kind === "geodat" ? list.holds.tags : null
    return (
      <span data-slot="found" className="flex min-w-0 flex-col items-start gap-1 pl-5.5">
        {found.slices.map((s) => <SliceChip key={s.slice} slice={s} />)}
        {tags !== null && <Quiet className="tabular-nums">{found.slices.length} of {tags.toLocaleString("en-US")} tags have it</Quiet>}
      </span>
    )
  }
  if (hits.length === 0) return null
  return (
    <span data-slot="found" className="flex min-w-0 flex-wrap items-center gap-1 pl-5.5">
      {hits.slice(0, SHOWN_HITS).map((s) => <SliceChip key={s.slice} slice={s} />)}
      {hits.length > SHOWN_HITS && <Quiet className="tabular-nums">+{hits.length - SHOWN_HITS} more</Quiet>}
    </span>
  )
}

/** A bundle's or a profile's count, `33 tags ›`: the press that opens its Sheet. */
function InspectChip({ feed, open, onInspect }: { feed: FeedView; open: boolean; onInspect: (from: HTMLElement) => void }) {
  const count = sliceCount(feed)
  return (
    <button type="button" data-inspect={feed.id} aria-haspopup="dialog" aria-expanded={open} aria-label={`Inspect ${feed.name} (${count})`} onClick={(e) => onInspect(e.currentTarget)}
      className="tap border-input bg-muted/60 text-foreground hover:bg-muted focus-visible:ring-ring -my-0.5 inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-normal tabular-nums transition-colors focus-visible:ring-2 focus-visible:outline-none">
      <span aria-hidden>{count}</span><ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5" />
    </button>
  )
}

function NameCell({ row, opens }: { row: Row; opens: Opens }) {
  const { list } = row
  const trouble = listTrouble(list)
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span className="flex min-w-0 items-center gap-2">
        <Tip opens="hover" lines={[{ words: kindWords(list) }]}><span className="inline-flex shrink-0 items-center"><KindIcon list={list} /></span></Tip>
        <span className="sr-only">{kindWords(list)}</span>
        <span className={cn("min-w-0 truncate font-medium", list.kind === "feed" && list.holds.kind === "geodat" && "font-mono")} title={list.name}>{list.name}</span>
        {inspectable(list) && <InspectChip feed={list} open={opens.inspected === list.id} onInspect={(from) => opens.onInspect(row, from)} />}
      </span>
      {trouble !== null && (
        <span data-slot="row-trouble" className="-mt-0.5 pl-5.5 text-xs">
          <Toned tone={trouble.tone} className="whitespace-normal [overflow-wrap:anywhere]">
            {trouble.words}{trouble.kind === "failing" && list.kind === "feed" && list.fetch.updatedAt === null ? " · No snapshot yet" : ""}
          </Toned>
        </span>
      )}
      <Found row={row} />
    </span>
  )
}

function UsedBy({ row, view, test }: { row: Row; view: View; test: MatchResponse | null }) {
  if (row.found !== null && test !== null && row.found.uses.length > 0) {
    return <UseLines uses={row.found.uses} />
  }
  return <RouteLinks uses={usesByRoute(row.list.usedBy, view.routes)} />
}

/** A feed's age as its Refresh, `[↻ 2h ago]`, amber or red while its reads fail; its hover says when it next runs, or why it
 * failed. Paused, Auto-refresh off stands beside a Refresh of its sign alone. */
function FeedFreshness({ feed, flush }: { feed: FeedView; flush: boolean }) {
  const now = useNow()
  const refresh = useListRefresh(feed)
  const { updatedAt } = feed.fetch
  const interval = refreshWords(feed.refreshEverySeconds || DEFAULT_REFRESH)
  if (feed.paused) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <Quiet className="whitespace-nowrap">Auto-refresh off</Quiet>
        <Tip lines={[{ words: "Refresh" }, { name: "Auto-refresh", words: "Off" }, ...(updatedAt !== null ? [{ name: "Refreshed", words: ago(updatedAt, now) }] : [])]}>
          <BusyButton size="icon" variant="ghost" aria-label={`Refresh ${feed.name}`} icon={<RefreshCwIcon />} busy={refresh.running} onClick={refresh.go} />
        </Tip>
      </span>
    )
  }
  const failing = refreshTroubled(feed)
  const due = Date.parse(feed.dueAt) - now
  const shown = updatedAt !== null ? ago(updatedAt, now) : null
  const tone = failing ? (updatedAt === null ? "text-destructive" : "text-warning") : "text-muted-foreground hover:text-foreground"
  return (
    <Tip lines={[{ words: "Refresh" }, ...(failing ? [{ name: "Error", words: whyFailed(feed) }] : [{ name: "Next", words: due <= 0 ? "due now" : `in ${span(due)}` }]), { name: "Every", words: interval }]}>
      <BusyButton variant="ghost" size={shown !== null ? "sm" : "icon"} className={cn("font-normal tabular-nums", flush && shown !== null && "-ml-2", tone)} aria-label={`Refresh ${feed.name}`}
        icon={<RefreshCwIcon />} busy={refresh.running} disabled={firstReadRuns(feed)} onClick={refresh.go}>{shown !== null && <span aria-hidden>{shown}</span>}</BusyButton>
    </Tip>
  )
}

/** When a list was last read or edited: a feed's Refresh, or a pasted list's quiet age. `flush`: it starts a card's line, so its
 * sign lines up with the card's other words. */
function RowFreshness({ list, flush = false }: { list: MatchSourceView; flush?: boolean }) {
  const now = useNow()
  if (list.kind === "feed") return <FeedFreshness feed={list} flush={flush} />
  return <Quiet className="whitespace-nowrap">{freshness(list, now)}</Quiet>
}

/** A row's own actions, each an icon button: a profile's Create route, a feed's Settings or a list's Edit, and Delete, last. */
function RowButtons({ list, onOpen }: { list: MatchSourceView; onOpen: Opens["onOpen"] }) {
  const navigate = useNavigate()
  return (
    <span className="inline-flex items-center gap-1.5">
      {list.kind === "feed" && list.holds.kind === "profile" && (
        <Tip lines={[{ words: "Create route" }]}>
          <Button size="icon" variant="ghost" aria-label={`Create route from ${list.name}`} disabled={list.slices.length === 0}
            onClick={() => void navigate(fromProfileAt(list.id), { state: { inApp: true } })}><SplitIcon /></Button>
        </Tip>
      )}
      {list.kind === "feed" ? (
        <Tip lines={[{ words: "Settings" }]}>
          <Button size="icon" variant="ghost" aria-label={`Settings for ${list.name}`} onClick={() => onOpen("settings", list)}><Settings2Icon /></Button>
        </Tip>
      ) : (
        <Tip lines={[{ words: "Edit" }]}>
          <Button size="icon" variant="ghost" aria-label={`Edit ${list.name}`} onClick={() => onOpen("edit", list)}><PencilIcon /></Button>
        </Tip>
      )}
      <Tip lines={[{ words: "Delete" }]}>
        <Button size="icon" variant="ghost" aria-label={`Delete ${list.name}`} onClick={() => onOpen("delete", list)}><Trash2Icon /></Button>
      </Tip>
    </span>
  )
}

/** A list a destination test found the destination in: the brand's edge and a tint of it, the rest dimmed. */
const ROW = "data-[hit]:bg-[color-mix(in_oklab,var(--brand)_6%,transparent)] data-[hit]:border-brand/50 data-[dim]:[&>td]:opacity-45"
const ROW_TROUBLE = {
  bad: "bg-destructive/[0.04] hover:bg-destructive/[0.07] dark:bg-destructive/[0.08] dark:hover:bg-destructive/[0.12]",
  warn: "bg-warning/[0.05] hover:bg-warning/[0.08] dark:bg-warning/[0.08] dark:hover:bg-warning/[0.12]",
} as const
const CARD = "data-[hit]:border-brand data-[hit]:bg-[color-mix(in_oklab,var(--brand)_5%,var(--card))] data-[dim]:*:opacity-45"
const CARD_TROUBLE = {
  bad: "border-destructive/30 bg-destructive/[0.04] dark:bg-destructive/[0.08]",
  warn: "border-warning/35 bg-warning/[0.05] dark:bg-warning/[0.08]",
} as const

/** The table, from 40rem of the page's width: one row a list, each the same height at rest, its cells centred. */
function ListTable({ rows, view, test, opens }: { rows: readonly Row[]; view: View; test: MatchResponse | null; opens: Opens }) {
  return (
    <div data-slot="lists-table" className="hidden overflow-hidden rounded-lg border @row/main:block">
      <Table className="table-fixed">
        <colgroup><col className="w-[44%]" /><col /><col className="w-64" /></colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead><TableHead>Used by</TableHead>
            <TableHead className="text-right"><span className="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const trouble = row.found === null ? listTrouble(row.list) : null
            return (
              <TableRow key={row.list.id} data-list={row.list.id} data-hit={row.found !== null || undefined} data-dim={row.dim || undefined} className={cn("h-14 align-middle", trouble && ROW_TROUBLE[trouble.tone], ROW)}>
                <TableCell className="overflow-hidden"><NameCell row={row} opens={opens} /></TableCell>
                <TableCell className="min-w-0 overflow-hidden whitespace-normal"><UsedBy row={row} view={view} test={test} /></TableCell>
                <TableCell className="text-right">
                  <span className="inline-flex items-center justify-end gap-1.5"><RowFreshness list={row.list} /><RowButtons list={row.list} onOpen={opens.onOpen} /></span>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

/** Below 40rem: each list a card, its Name the card's width, its Used by, then a bar of its freshness and its actions. */
function ListCards({ rows, view, test, opens }: { rows: readonly Row[]; view: View; test: MatchResponse | null; opens: Opens }) {
  return (
    <ul data-slot="lists-cards" aria-label="Rulesets" className="flex flex-col gap-2 @row/main:hidden">
      {rows.map((row) => {
        const trouble = row.found === null ? listTrouble(row.list) : null
        return (
          <li key={row.list.id} data-list={row.list.id} data-hit={row.found !== null || undefined} data-dim={row.dim || undefined} className={cn("flex flex-col gap-2 rounded-lg border p-3", trouble && CARD_TROUBLE[trouble.tone], CARD)}>
            <NameCell row={row} opens={opens} />
            <div className="grid grid-cols-[5rem_minmax(0,1fr)] items-baseline gap-2"><Quiet>Used by</Quiet><UsedBy row={row} view={view} test={test} /></div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
              <RowFreshness list={row.list} flush />
              <RowButtons list={row.list} onOpen={opens.onOpen} />
            </div>
          </li>
        )
      })}
    </ul>
  )
}

const ListsWaiting = () => (
  <div className="flex flex-col gap-3" aria-busy aria-label="Loading lists…">
    <Skeleton className="h-7 w-full rounded-md" />
    <Skeleton className="h-64 w-full rounded-lg" />
  </div>
)

/** Where a destination test puts a row: one a winning rule takes the destination through, one that holds it, one that doesn't. */
const testRank = ({ found }: Row) => (found === null ? 2 : found.slices.some((s) => s.wins) ? 0 : 1)

/** A destination test's verdict, over the rows: how many lists hold it. */
function TestNote({ host, matched }: { host: string; matched: number }) {
  return (
    <p role="status" data-slot="test-note" className="text-muted-foreground -mt-2 px-1 text-xs">
      {matched === 0 ? "No ruleset matches" : matched === 1 ? "1 ruleset matches" : `${matched} rulesets match`} <span className="font-mono">{host}</span>
    </p>
  )
}

function Lists({ view }: { view: View }) {
  const servers = useServerIndex()
  const serverList = useRead(serversRead)
  const [search, setSearch] = useState("")
  const searchControl = useRef<HTMLElement>(null)
  const [attention, setAttention] = useState(false)
  const [adding, setAdding] = useState<string | null>(null)
  const [inspecting, setInspecting] = useState<Inspecting | null>(null)
  const dialogs = useListDialogs()

  const typed = search.trim()
  const destination = looksLikeDestination(typed)
  const asked = useSettled(destination ? typed.toLowerCase() : "", 300)
  const match = useMatch(destination && asked !== "" ? { query: asked } : null)
  /* An answer stands for the destination it was asked of, never for one typed since. */
  const test = destination && match.data !== undefined && match.data.normalized === typed.toLowerCase().replace(/\.$/, "") ? match.data : null
  const refused = destination && match.error instanceof ApiError && match.error.reason !== null ? errorWords(match.error) : null
  /* A destination still settling or on its way draws nothing on the rows until its answer lands. */
  const pending = destination && test === null && !match.isError

  const troubled = view.lists.filter((l) => listTrouble(l) !== null)
  /* Needs attention ends as the last trouble does. */
  if (attention && troubled.length === 0) setAttention(false)
  const text = typed.toLowerCase()
  const has = (word: string) => word.toLowerCase().includes(text)
  /* The stored slices a text finds of a list whose own words it doesn't: what puts the list in the rows. */
  const hitsOf = (list: MatchSourceView): FoundSlice[] =>
    (text === "" || ownWords(list).some(has) ? [] : list.slices.filter((s) => has(s.slice)).map((s) => ({ slice: s.slice, count: countWords(s), wins: false })))
  const textHit = (list: MatchSourceView) => text === "" || ownWords(list).some(has) || list.slices.some((s) => has(s.slice))
  const rows: Row[] = view.lists
    .filter((l) => !attention || listTrouble(l) !== null)
    .filter((l) => destination || textHit(l))
    .map((list) => {
      const found = test === null ? null : foundIn(list, test, view)
      return { list, found, hits: destination ? [] : hitsOf(list), dim: test !== null && found === null && !textHit(list) }
    })
    /* A test's answer leads: the lists a winning rule takes it through, then the rest that hold it, then the dimmed; each by name. */
    .toSorted((a, b) => testRank(a) - testRank(b) || a.list.name.localeCompare(b.list.name))
  /* How many lists hold the answer, said over the rows. */
  const matched = test === null ? null : rows.filter((r) => r.found !== null).length

  /* The Sheet's list, from the view: deleted, it closes. */
  const inspectedList = inspecting === null ? undefined : view.lists.find((l) => l.id === inspecting.id)
  const inspected = inspectedList !== undefined && inspectable(inspectedList) ? inspectedList : null
  const inspect = (id: ListId, from: HTMLElement | null, tagQuery = "") => setInspecting((was) => ({ id, opening: (was?.opening ?? 0) + 1, tagQuery, from }))
  /* A bundle opens on the text whose tags put it in the rows. */
  const onInspect = (row: Row, from: HTMLElement) => inspect(row.list.id, from, row.list.kind === "feed" && row.list.holds.kind === "geodat" && row.hits.length > 0 ? typed : "")
  const onOpen = (kind: "edit" | "settings" | "delete", list: MatchSourceView) => dialogs.open(kind, list.id)
  /* What Add opens: a bundle or a profile in its Sheet, a list in its own dialog. */
  const openList = (list: MatchSourceView, edits: boolean) => {
    if (inspectable(list)) inspect(list.id, null)
    else if (edits) dialogs.open(list.kind === "feed" ? "settings" : "edit", list.id)
  }
  const opens: Opens = { onOpen, onInspect, inspected: inspected?.id ?? null }

  const add = () => setAdding(newId())
  const opened = dialogs.drawn === null ? undefined : view.lists.find((l) => l.id === dialogs.drawn?.id)
  const dialogsDrawn = (
    <>
      {adding !== null && (
        <AddListDialog key={adding} opening={adding} view={view} onClose={() => setAdding(null)} onAdded={(made) => openList(made, false)}
          onOpenExisting={(id) => { const list = view.lists.find((l) => l.id === id); if (list) openList(list, true) }} />
      )}
      <ListSheet feed={inspected} inspecting={inspecting} view={view} found={rows.find((r) => r.list.id === inspected?.id)?.found?.slices ?? null}
        testedHost={test?.normalized ?? null}
        onClose={() => setInspecting(null)} onSettings={(feed) => dialogs.open("settings", feed.id)} />
      {dialogs.drawn?.kind === "edit" && opened?.kind === "manual" && <EditTextDialog list={opened} view={view} onClose={dialogs.close} />}
      {dialogs.drawn?.kind === "settings" && opened?.kind === "feed" && <FeedSettingsDialog feed={opened} view={view} onClose={dialogs.close} />}
      {dialogs.drawn?.kind === "delete" && opened && <DeleteDialog doomed={{ kind: "list", list: opened }} view={view} servers={servers} list={serverList} onClose={dialogs.close} />}
    </>
  )

  if (view.lists.length === 0) {
    return (
      <div className="min-w-0">
        <EmptyState icon={<ListTreeIcon />} title="No rulesets">
          <Button onClick={add}><PlusIcon />Add ruleset</Button>
        </EmptyState>
        {dialogsDrawn}
      </div>
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Toolbar>
        <SearchField ref={searchControl} value={search} onValueChange={setSearch} label="Search rulesets, tags, or test a domain or IP" placeholder="Search rulesets, tags, or test a domain/IP…"
          className="min-w-0 flex-1 basis-60" icon={pending ? <Spinner aria-label="Testing" className="size-3.5" /> : undefined} />
        {troubled.length > 0 && (
          <Toggle variant="outline" pressed={attention} onPressedChange={setAttention} className="shrink-0 font-normal">
            <AlertTriangleIcon aria-hidden className="text-warning" />Needs attention ({troubled.length})
          </Toggle>
        )}
        <Button className="shrink-0" onClick={add}>
          <PlusIcon />Add ruleset
        </Button>
        {refused !== null && <Quiet className="basis-full text-xs" aria-label={`${typed}: ${refused}`}><span role="status">{refused}</span></Quiet>}
      </Toolbar>
      {test !== null && matched !== null && <TestNote host={test.normalized} matched={matched} />}
      {rows.length === 0 ? (
        <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-3 py-1.5">
          <NoMatch onClear={() => { setSearch(""); setAttention(false); searchControl.current?.focus({ preventScroll: true }) }} />
        </div>
      ) : (
        <>
          <ListTable rows={rows} view={view} test={test} opens={opens} />
          <ListCards rows={rows} view={view} test={test} opens={opens} />
        </>
      )}
      {dialogsDrawn}
    </div>
  )
}

/** Every list and feed in one table, at /rulesets. */
export function ListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
