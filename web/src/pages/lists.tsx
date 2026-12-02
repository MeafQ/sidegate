/* Rulesets: every list and feed in one full-width table, its search finding them by name, kind or tag, or testing a domain or an
 * IPv4 address, whose answer is drawn in the rows themselves.
 *
 * Slots: [Search · Needs attention (N) · + Add ruleset]; the table: Name | Kind | Entries | Status | Used by | Actions; below 40rem
 * of the page's width each row is a card of the same cells.
 * Variant predicate: a destination search lights the rows that hold it, their Entries naming the slices and their Used by what
 * each route does with it, and dims the rest; a destination the daemon refuses says why beside the search. Text filters the rows.
 * Worst-case fit: names and addresses truncate inside their cell; on a phone a card's lines wrap and its actions keep their row. */
import { useRef, useState } from "react"
import { Link } from "react-router"
import { AlertTriangleIcon, EllipsisIcon, ListTreeIcon, PencilIcon, PlusIcon, RefreshCwIcon, Settings2Icon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Toggle } from "@/components/ui/toggle"
import { LinkWords, TextLink, Tip } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { DeleteDialog } from "@/components/delete-dialog"
import { AddListDialog, EditTextDialog, FeedSettingsDialog, useListDialogs, useListRefresh } from "@/components/list-dialogs"
import { foundIn, KindIcon, RouteLinks, SliceChip, UseLines, type FoundSlice, type FoundUse } from "@/components/list-parts"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned } from "@/components/status"
import { ApiError, errorWords, newId } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { DEFAULT_REFRESH, refreshWords } from "@/lib/format"
import { firstReadRuns, freshness, holdsWords, kindWords, listTrouble, looksLikeDestination, usesByRoute } from "@/lib/lists"
import { serversRead, stateRead, useMatch, useServerIndex, useSettled } from "@/lib/queries"
import type { FeedView, MatchResponse, MatchSourceView, View } from "@/lib/schema"
import { listAt } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** What a text search finds a list by: its name, its kind, a feed's address and the slices stored of it, a bundle's tags among them. */
const words = (list: MatchSourceView) => [list.name, kindWords(list), ...(list.kind === "feed" ? [list.address] : []), ...list.slices.map((s) => s.slice)]

/** One row as the table draws it: the list, what a destination test found in it, and whether the test leaves it dim. */
type Row = { readonly list: MatchSourceView; readonly found: { slices: FoundSlice[]; uses: FoundUse[] } | null; readonly dim: boolean }

function Status({ list }: { list: MatchSourceView }) {
  const now = useNow()
  const trouble = listTrouble(list)
  const fresh = freshness(list, now)
  if (trouble === null) return <Quiet>{fresh}</Quiet>
  return (
    <span className="flex min-w-0 flex-col">
      <Toned tone={trouble.tone} className="[overflow-wrap:anywhere]">{trouble.words}</Toned>
      <Quiet>{fresh}</Quiet>
    </span>
  )
}

function Holds({ row }: { row: Row }) {
  const { list, found } = row
  if (found === null) return <span className="tabular-nums">{holdsWords(list)}</span>
  const tags = list.kind === "feed" && list.holds.kind === "geodat" ? list.holds.tags : null
  return (
    <span className="flex min-w-0 flex-col items-start gap-1">
      {found.slices.map((s) => <SliceChip key={s.slice} slice={s} />)}
      {tags !== null && <Quiet className="tabular-nums">{found.slices.length} of {tags.toLocaleString("en-US")} tags have it</Quiet>}
    </span>
  )
}

function UsedBy({ row, view, test }: { row: Row; view: View; test: MatchResponse | null }) {
  if (row.found !== null && test !== null && row.found.uses.length > 0) {
    return <UseLines uses={row.found.uses} />
  }
  return <RouteLinks uses={usesByRoute(row.list.usedBy, view.routes)} />
}

/** A feed's Refresh, as an icon in a row. */
function RowRefresh({ feed }: { feed: FeedView }) {
  const refresh = useListRefresh(feed)
  return (
    <Tip lines={[{ words: "Refresh" }, feed.paused ? { name: "Auto-refresh", words: "Off" } : { name: "Every", words: refreshWords(feed.refreshEverySeconds || DEFAULT_REFRESH) }]}>
      <BusyButton size="icon" variant="ghost" aria-label={`Refresh ${feed.name}`} icon={<RefreshCwIcon />} busy={refresh.running} disabled={firstReadRuns(feed)} onClick={refresh.go} />
    </Tip>
  )
}

function RowActions({ list, onOpen }: { list: MatchSourceView; onOpen: (kind: "text" | "settings" | "delete") => void }) {
  return (
    <span className="inline-flex items-center gap-2">
      {list.kind === "feed" && <RowRefresh feed={list} />}
      <DropdownMenu modal={false}>
        <Tip lines={[{ words: "More" }]}>
          <DropdownMenuTrigger asChild><Button size="icon" variant="ghost" aria-label={`More for ${list.name}`}><EllipsisIcon /></Button></DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent align="end">
          {list.kind === "feed"
            ? <DropdownMenuItem onSelect={() => onOpen("settings")}><Settings2Icon />Settings</DropdownMenuItem>
            : <DropdownMenuItem onSelect={() => onOpen("text")}><PencilIcon />Edit entries</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => onOpen("delete")}><Trash2Icon />Delete</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  )
}

const NameLink = ({ list }: { list: MatchSourceView }) => (
  <span className="flex min-w-0 items-center gap-2">
    <KindIcon list={list} />
    <TextLink asChild className="min-w-0 font-medium">
      <Link to={listAt(list.id)} title={list.name}><LinkWords className={cn("truncate", list.kind === "feed" && list.holds.kind === "geodat" && "font-mono")}>{list.name}</LinkWords></Link>
    </TextLink>
  </span>
)

/** A list a destination test found the destination in: the brand's edge and a tint of it, the rest dimmed. */
const ROW = "data-[hit]:bg-[color-mix(in_oklab,var(--brand)_6%,transparent)] data-[hit]:border-brand/50 data-[dim]:[&>td]:opacity-45"
const CARD = "data-[hit]:border-brand data-[hit]:bg-[color-mix(in_oklab,var(--brand)_5%,var(--card))] data-[dim]:*:opacity-45"

/** The table, from 40rem of the page's width: one row a list. */
function ListTable({ rows, view, test, onOpen }: { rows: readonly Row[]; view: View; test: MatchResponse | null; onOpen: (kind: "text" | "settings" | "delete", list: MatchSourceView) => void }) {
  return (
    <div data-slot="lists-table" className="hidden overflow-hidden rounded-lg border @row/main:block">
      <Table className="table-fixed">
        <colgroup><col className="w-[17%]" /><col className="w-[12%]" /><col className="w-[20%]" /><col className="w-[18%]" /><col /><col className="w-24" /></colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead><TableHead>Kind</TableHead><TableHead>Entries</TableHead><TableHead>Status</TableHead><TableHead>Used by</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.list.id} data-list={row.list.id} data-hit={row.found !== null || undefined} data-dim={row.dim || undefined} className={cn("align-top", ROW)}>
              <TableCell><NameLink list={row.list} /></TableCell>
              <TableCell className="whitespace-normal">{kindWords(row.list)}</TableCell>
              <TableCell className="whitespace-normal"><Holds row={row} /></TableCell>
              <TableCell className="whitespace-normal"><Status list={row.list} /></TableCell>
              <TableCell className="min-w-0 overflow-hidden whitespace-normal"><UsedBy row={row} view={view} test={test} /></TableCell>
              <TableCell className="text-right"><RowActions list={row.list} onOpen={(kind) => onOpen(kind, row.list)} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

/** Below 40rem: each list a card of the table's cells. */
function ListCards({ rows, view, test, onOpen }: { rows: readonly Row[]; view: View; test: MatchResponse | null; onOpen: (kind: "text" | "settings" | "delete", list: MatchSourceView) => void }) {
  const line = "grid grid-cols-[6rem_minmax(0,1fr)] gap-2"
  return (
    <ul data-slot="lists-cards" aria-label="Rulesets" className="flex flex-col gap-2 @row/main:hidden">
      {rows.map((row) => (
        <li key={row.list.id} data-list={row.list.id} data-hit={row.found !== null || undefined} data-dim={row.dim || undefined} className={cn("flex flex-col gap-2 rounded-lg border p-3", CARD)}>
          <div className="flex min-w-0 items-center justify-between gap-2">
            <NameLink list={row.list} />
            <RowActions list={row.list} onOpen={(kind) => onOpen(kind, row.list)} />
          </div>
          <div className={line}><Quiet>Kind</Quiet><span>{kindWords(row.list)}</span></div>
          <div className={line}><Quiet>Entries</Quiet><Holds row={row} /></div>
          <div className={line}><Quiet>Status</Quiet><Status list={row.list} /></div>
          <div className={line}><Quiet>Used by</Quiet><UsedBy row={row} view={view} test={test} /></div>
        </li>
      ))}
    </ul>
  )
}

const ListsWaiting = () => (
  <div className="flex flex-col gap-3" aria-busy aria-label="Loading lists…">
    <Skeleton className="h-7 w-full rounded-md" />
    <Skeleton className="h-64 w-full rounded-lg" />
  </div>
)

function Lists({ view }: { view: View }) {
  const servers = useServerIndex()
  const serverList = useRead(serversRead)
  const [search, setSearch] = useState("")
  const searchControl = useRef<HTMLElement>(null)
  const [attention, setAttention] = useState(false)
  const [adding, setAdding] = useState<string | null>(null)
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
  const textHit = (list: MatchSourceView) => text === "" || words(list).some((w) => w.toLowerCase().includes(text))
  const rows: Row[] = view.lists
    .filter((l) => !attention || listTrouble(l) !== null)
    .filter((l) => destination || textHit(l))
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((list) => {
      const found = test === null ? null : foundIn(list, test, view)
      return { list, found, dim: test !== null && found === null && !textHit(list) }
    })
  /* An answer no list holds says so under the rows, which all dim. */
  const unmatched = test !== null && rows.every((r) => r.found === null) ? test.normalized : null

  const add = () => setAdding(newId())
  const opened = dialogs.drawn === null ? undefined : view.lists.find((l) => l.id === dialogs.drawn?.id)
  const dialogsDrawn = (
    <>
      {adding !== null && <AddListDialog key={adding} opening={adding} view={view} onClose={() => setAdding(null)} />}
      {dialogs.drawn?.kind === "text" && opened && <EditTextDialog list={opened} onClose={dialogs.close} />}
      {dialogs.drawn?.kind === "settings" && opened?.kind === "feed" && <FeedSettingsDialog feed={opened} onClose={dialogs.close} />}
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

  const onOpen = (kind: "text" | "settings" | "delete", list: MatchSourceView) => dialogs.open(kind, list.id)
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
      {rows.length === 0 ? (
        <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-3 py-1.5">
          <NoMatch onClear={() => { setSearch(""); setAttention(false); searchControl.current?.focus({ preventScroll: true }) }} />
        </div>
      ) : (
        <>
          <ListTable rows={rows} view={view} test={test} onOpen={onOpen} />
          <ListCards rows={rows} view={view} test={test} onOpen={onOpen} />
          {unmatched !== null && <p role="status" data-slot="test-note" className="text-muted-foreground -mt-2 px-1 text-xs">No ruleset matches <span className="font-mono">{unmatched}</span></p>}
        </>
      )}
      {dialogsDrawn}
    </div>
  )
}

/** Every list and feed in one table, at /lists. */
export function ListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
