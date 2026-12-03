/* Rulesets: every list and feed in one full-width table, its search finding them by name, kind or tag, or testing a domain or an
 * IPv4 address, whose answer is drawn in the rows themselves. A row expands in place to what its list holds and what of it is edited.
 *
 * Slots: [Search · Needs attention (N) · + Add ruleset]; the table: Name | Used by | Actions; below 40rem of the page's width each
 * row is a card: its Name, its Used by, and a bar of its freshness and actions. A Name is [chevron · kind icon · name] [pencil]
 * [count], its trouble a toned line under it. Actions, outlined as a source heading's: a feed's age is its Refresh, `[↻ 2h ago]`,
 * then Create route for a profile, and Delete; a pasted list's quiet age, then Delete. One row is expanded at a time, under it
 * (`?inspect=`): its `ListDetail`.
 * Variant predicate: a destination search says over the rows how many hold it, lifts and lights them, the slices that hold it under
 * their Name and in Used by what each route does with it, and dims the rest; a destination the daemon refuses says why beside the search. Text filters the rows, and
 * the stored tags or lists it found of a bundle or a profile stand under its Name, its detail opening on that search.
 * Worst-case fit: names and addresses truncate inside their cell, the count never; on a phone a card's lines wrap and its actions
 * keep their row. */
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react"
import { useNavigate, useSearchParams } from "react-router"
import { AlertTriangleIcon, ChevronDownIcon, ChevronRightIcon, ListTreeIcon, PencilIcon, PlusIcon, RefreshCwIcon, SplitIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Toggle } from "@/components/ui/toggle"
import { Tip } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { DeleteDialog } from "@/components/delete-dialog"
import { DiscardDialog, LeaveDialog, useLeaveBlocker } from "@/components/discard-dialog"
import { AddListDialog, useListRefresh } from "@/components/list-dialogs"
import { ListDetail } from "@/components/list-detail"
import { foundIn, KindIcon, RouteLinks, SliceChip, UseLines, type FoundSlice, type FoundUse } from "@/components/list-parts"
import { NAME_REFUSALS, NameEdit } from "@/components/name-edit"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned } from "@/components/status"
import { actions, ApiError, errorWords, newId } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, compact, counted, DEFAULT_REFRESH, refreshWords, span } from "@/lib/format"
import { bucketsOf, countWords, firstReadRuns, freshness, kindWords, listNameTaken, listTrouble, looksLikeDestination, profileRules, refreshTroubled, usesByRoute, whyFailed } from "@/lib/lists"
import { serversRead, stateRead, useMatch, useServerIndex, useSettled } from "@/lib/queries"
import { MAX_NAME_LENGTH, type FeedView, type ListId, type MatchResponse, type MatchSourceInput, type MatchSourceView, type View } from "@/lib/schema"
import { fromProfileAt } from "@/lib/slots"
import { focusLost } from "@/lib/focus"
import { NAME_IN_USE } from "@/lib/troubles"
import { isPending, useControl } from "@/lib/use-write"
import { cn } from "@/lib/utils"

/** What a text search finds a list by itself: its name, its kind and a feed's address. */
const ownWords = (list: MatchSourceView) => [list.name, kindWords(list), ...(list.kind === "feed" ? [list.address] : [])]

/** The most stored slices a text search lists under a Name; its detail holds the rest. */
const SHOWN_HITS = 4

/** One row as the table draws it: the list, what a destination test found in it, the stored slices a text search found of it rather
 * than of its own words, and whether the test leaves it dim. */
type Row = { readonly list: MatchSourceView; readonly found: { slices: FoundSlice[]; uses: FoundUse[] } | null; readonly hits: readonly FoundSlice[]; readonly dim: boolean }

/** What a row does with the page: toggles its detail, asks to delete its list, and whether it is the one expanded. */
type Opens = { readonly onToggle: (row: Row) => void; readonly onDelete: (list: MatchSourceView) => void; readonly expanded: ListId | null }

/** What in a row has a press of its own, which a press on the row leaves alone: a control, or the expanded detail. */
const OWN_PRESS = "button, a, input, label, select, textarea, [role=checkbox], [role=button], [data-slot=list-detail]"
/** A press on a row's ground toggles it, as its name does; one that ends a text selection selects. */
const pressesRow = (e: MouseEvent<HTMLElement>) =>
  e.target instanceof Element && e.currentTarget.contains(e.target) && e.target.closest(OWN_PRESS) === null && !window.getSelection()?.toString()

const n = (count: number) => count.toLocaleString("en-US")

/** What a list holds, beside its name: "18 entries", "6 tags", "4 lists", "48.2k domains"; none before a feed's first snapshot. */
function holdsWords(list: MatchSourceView): string | null {
  if (list.kind === "manual") {
    const s = list.slices[0]
    return s ? counted(s.domains + s.ips, "entry", "entries") : null
  }
  if (list.fetch.updatedAt === null) return null
  if (list.holds.kind === "geodat") return `${n(list.holds.tags)} ${list.holds.tags === 1 ? "tag" : "tags"}`
  if (list.holds.kind === "profile") return counted(bucketsOf(list).length, "list")
  const s = list.slices[0]
  if (!s) return null
  const domains = `${compact(s.domains)} ${s.domains === 1 ? "domain" : "domains"}`
  const ips = `${compact(s.ips)} ${s.ips === 1 ? "IP" : "IPs"}`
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
        {tags !== null && <Quiet className="tabular-nums">{found.slices.length} of {tags.toLocaleString("en-US")} tags have it</Quiet>}
      </span>
    )
  }
  if (hits.length === 0) return null
  return (
    <span data-slot="found" className="flex min-w-0 flex-wrap items-center gap-1 pl-10">
      {hits.slice(0, SHOWN_HITS).map((s) => <SliceChip key={s.slice} slice={s} />)}
      {hits.length > SHOWN_HITS && <Quiet className="tabular-nums">+{hits.length - SHOWN_HITS} more</Quiet>}
    </span>
  )
}

/** The input a rename sends: the name alone, the text, URL and schedule as stored. */
const renamed = (list: MatchSourceView, name: string): MatchSourceInput =>
  (list.kind === "manual" ? { kind: "manual", name } : { kind: "feed", name, refreshEverySeconds: list.refreshEverySeconds, paused: list.paused })

/** A row's name: [chevron · kind icon · name], the press that expands it, then its pencil, which swaps it for `NameEdit`'s field in
 * place. The rename commits at once; a name the daemon refuses opens the field again on what was sent. */
function ListName({ list, view, open, detail, onToggle }: { list: MatchSourceView; view: View; open: boolean; detail: string; onToggle: () => void }) {
  const rename = useControl(actions.list(list.id), "rename")
  const [renaming, setRenaming] = useState(false)
  /* The refusal last answered, by Cancel or a commit; one standing from before mounted is drawn as a toast. */
  const [answered, setAnswered] = useState(rename.refusal)
  const pending = isPending(rename.phase)
  /* Its own rename out, not the control's Save or Delete, which only disable the pencil. */
  const renamingOut = pending && rename.way === "rename"
  const refusedName = rename.refusal !== null && rename.refusal !== answered && NAME_REFUSALS.has(rename.refusal.reason)
  const editing = renaming || renamingOut || refusedName
  /* The field gone, on a commit's landing or a Cancel, gives the focus it held back to the pencil. */
  const pencil = useRef<HTMLButtonElement>(null)
  const edited = useRef(false)
  useEffect(() => {
    if (editing) edited.current = true
    else if (edited.current) {
      edited.current = false
      if (focusLost()) pencil.current?.focus({ preventScroll: true })
    }
  }, [editing])
  const press = (name: string, canDraw: () => boolean) => rename.press(renamed(list, name), {
    what: list.name, precondition: { kind: "replace", revision: list.revision },
    shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && canDraw(),
  })
  if (editing) {
    return (
      <span className="flex min-w-0 flex-1 items-center gap-1.5 pl-10">
        <NameEdit as="span" autoOpen={renaming} maxLength={MAX_NAME_LENGTH} shown={rename.sent?.name || list.name} start={list.name}
          pending={renamingOut} waits={pending} refusal={rename.refusal}
          refuse={(text) => (listNameTaken(text, view.lists, list.id) ? NAME_IN_USE : null)} onCommit={press}
          onOpenChange={(on) => { setRenaming(on); if (!on) setAnswered(rename.refusal) }} />
      </span>
    )
  }
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon
  return (
    <span className="flex min-w-0 items-center gap-1">
      <button type="button" aria-expanded={open} aria-controls={open ? detail : undefined} onClick={onToggle}
        className="tap hover:bg-muted/60 dark:hover:bg-muted/50 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 -mx-1 inline-flex min-h-6 min-w-0 items-center gap-1.5 rounded-md px-1 text-left transition-colors outline-none focus-visible:ring-2">
        <Chevron aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
        <KindIcon list={list} />
        <span className={cn("min-w-0 truncate font-medium", list.kind === "feed" && list.holds.kind === "geodat" && "font-mono")} title={list.name}>{list.name}</span>
      </button>
      <span className="sr-only">{kindWords(list)}</span>
      <Tip lines={[{ words: "Rename" }]}>
        <Button ref={pencil} size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-foreground ml-1 shrink-0" aria-label={`Rename ${list.name}`} disabled={pending}
          onClick={() => setRenaming(true)}><PencilIcon /></Button>
      </Tip>
    </span>
  )
}

function NameCell({ row, view, opens, detailPrefix }: { row: Row; view: View; opens: Opens; detailPrefix: string }) {
  const { list } = row
  const trouble = listTrouble(list)
  const count = holdsWords(list)
  return (
    <span className="flex min-w-0 flex-col gap-1">
      {/* The name's 24px controls stand on its 20px line, so a trouble under it keeps the row's height. */}
      <span className="-my-0.5 flex min-w-0 items-center gap-2">
        <ListName list={list} view={view} open={opens.expanded === list.id} detail={`${detailPrefix}-${list.id}`} onToggle={() => opens.onToggle(row)} />
        {count !== null && <Quiet className="shrink-0 text-xs whitespace-nowrap tabular-nums">{count}</Quiet>}
      </span>
      {trouble !== null && (
        <span data-slot="row-trouble" className="-mt-0.5 pl-10 text-xs">
          <Toned tone={trouble.tone} className="whitespace-normal [overflow-wrap:anywhere]">
            {trouble.words}{trouble.kind === "failing" && list.kind === "feed" && list.fetch.updatedAt === null ? " · No snapshot yet" : ""}
          </Toned>
        </span>
      )}
      <Found row={row} />
    </span>
  )
}

/** What a test found the routes do with the list, else the routes that use it. */
const testedUses = (row: Row, test: MatchResponse | null) => (row.found !== null && test !== null && row.found.uses.length > 0 ? row.found.uses : null)

function UsedBy({ row, view, test }: { row: Row; view: View; test: MatchResponse | null }) {
  const tested = testedUses(row, test)
  return tested !== null ? <UseLines uses={tested} /> : <RouteLinks uses={usesByRoute(row.list.usedBy, view.routes)} />
}

/** A feed's age as its outlined Refresh, `[↻ 2h ago]`, amber or red while its reads fail; its hover says when it next runs, or why
 * it failed. Its name says what it does and then the age it shows. Paused, Auto-refresh off stands beside a Refresh of its sign
 * alone. */
function FeedRefresh({ feed }: { feed: FeedView }) {
  const now = useNow()
  const refresh = useListRefresh(feed)
  const { updatedAt } = feed.fetch
  const interval = refreshWords(feed.refreshEverySeconds || DEFAULT_REFRESH)
  if (feed.paused) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <Quiet className="whitespace-nowrap">Auto-refresh off</Quiet>
        <Tip lines={[{ words: "Refresh" }, { name: "Auto-refresh", words: "Off" }, ...(updatedAt !== null ? [{ name: "Refreshed", words: ago(updatedAt, now) }] : [])]}>
          <BusyButton size="icon" variant="outline" aria-label={`Refresh ${feed.name}`} icon={<RefreshCwIcon />} busy={refresh.running} onClick={refresh.go} />
        </Tip>
      </span>
    )
  }
  const failing = refreshTroubled(feed)
  const due = Date.parse(feed.dueAt) - now
  const shown = updatedAt !== null ? ago(updatedAt, now) : null
  const tone = failing ? (updatedAt === null ? "text-destructive" : "text-warning") : undefined
  return (
    <Tip lines={[{ words: "Refresh" }, ...(failing ? [{ name: "Error", words: whyFailed(feed) }] : [{ name: "Next", words: due <= 0 ? "due now" : `in ${span(due)}` }]), { name: "Every", words: interval }]}>
      <BusyButton variant="outline" size={shown !== null ? "default" : "icon"} className={cn("font-normal tabular-nums", tone)} aria-label={shown === null ? `Refresh ${feed.name}` : undefined}
        icon={<RefreshCwIcon />} busy={refresh.running} disabled={firstReadRuns(feed)} onClick={refresh.go}>
        {shown !== null && <><span className="sr-only">Refresh {feed.name}, </span><span>{shown}</span></>}
      </BusyButton>
    </Tip>
  )
}

/** A row's age: a feed's Refresh, or a pasted list's quiet age. */
function RowFreshness({ list }: { list: MatchSourceView }) {
  const now = useNow()
  return list.kind === "feed" ? <FeedRefresh feed={list} /> : <Quiet className="whitespace-nowrap">{freshness(list, now)}</Quiet>
}

/** A row's actions, outlined: its age, then a profile's Create route, and Delete, last. */
function RowActions({ list, onDelete }: { list: MatchSourceView; onDelete: Opens["onDelete"] }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <RowFreshness list={list} />
      <RowButtons list={list} onDelete={onDelete} />
    </span>
  )
}

/** A profile's Create route, and Delete. */
function RowButtons({ list, onDelete }: { list: MatchSourceView; onDelete: Opens["onDelete"] }) {
  const navigate = useNavigate()
  return (
    <span className="inline-flex items-center gap-1.5">
      {list.kind === "feed" && list.holds.kind === "profile" && (
        <Tip lines={[{ words: "Create route" }]}>
          <Button size="icon" variant="outline" aria-label={`Create route from ${list.name}`} disabled={profileRules(list).length === 0}
            onClick={() => void navigate(fromProfileAt(list.id), { state: { inApp: true } })}><SplitIcon /></Button>
        </Tip>
      )}
      <Tip lines={[{ words: "Delete" }]}>
        <Button size="icon" variant="outline" aria-label={`Delete ${list.name}`} onClick={() => onDelete(list)}><Trash2Icon /></Button>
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
/** The expanded row and its detail under it, one tinted surface with the primary's edge. */
const OPEN = "bg-muted/25 hover:bg-muted/25 dark:bg-muted/15 dark:hover:bg-muted/15 [&>td:first-child]:shadow-[inset_3px_0_0_0_var(--color-primary)]"
const CARD = "data-[hit]:border-brand data-[hit]:bg-[color-mix(in_oklab,var(--brand)_5%,var(--card))] data-[dim]:*:opacity-45"
const CARD_TROUBLE = {
  bad: "border-destructive/30 bg-destructive/[0.04] dark:bg-destructive/[0.08]",
  warn: "border-warning/35 bg-warning/[0.05] dark:bg-warning/[0.08]",
} as const

/** What an expanded row draws under it, the same in the table and in a card. */
type Detail = { readonly view: View; readonly test: MatchResponse | null; readonly tagQuery: string; readonly opening: number; readonly hold: (discard: (() => void) | null) => void }

function RowDetail({ row, detail, idPrefix }: { row: Row; detail: Detail; idPrefix: string }) {
  return (
    <div id={`${idPrefix}-${row.list.id}`}>
      <ListDetail key={detail.opening} list={row.list} view={detail.view} found={row.found?.slices ?? null} testedHost={detail.test?.normalized ?? null}
        tagQuery={detail.tagQuery} hold={detail.hold} />
    </div>
  )
}

/** The table, from 40rem of the page's width: one row a list, each the same height at rest, its cells centred; the expanded one's
 * detail a row under it across every column. */
function ListTable({ rows, view, test, opens, detail }: { rows: readonly Row[]; view: View; test: MatchResponse | null; opens: Opens; detail: Detail }) {
  return (
    <div data-slot="lists-table" className="overflow-hidden rounded-lg border">
      <Table className="table-fixed">
        <colgroup><col className="w-[44%]" /><col /><col className="w-60" /></colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead><TableHead>Used by</TableHead>
            <TableHead className="text-right"><span className="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const trouble = row.found === null ? listTrouble(row.list) : null
            const open = opens.expanded === row.list.id
            return (
              <Fragment key={row.list.id}>
                <TableRow data-list={row.list.id} data-hit={row.found !== null || undefined} data-dim={row.dim || undefined} data-expanded={open || undefined}
                  onClick={(e) => { if (pressesRow(e)) opens.onToggle(row) }}
                  className={cn("h-14 cursor-pointer align-middle", trouble && ROW_TROUBLE[trouble.tone], open && ["border-b-0", OPEN], ROW)}>
                  <TableCell className="overflow-hidden"><NameCell row={row} view={view} opens={opens} detailPrefix="list-detail" /></TableCell>
                  <TableCell className="min-w-0 overflow-hidden whitespace-normal"><UsedBy row={row} view={view} test={test} /></TableCell>
                  <TableCell className="text-right"><RowActions list={row.list} onDelete={opens.onDelete} /></TableCell>
                </TableRow>
                {open && (
                  <TableRow data-slot="list-detail-row" className={OPEN}>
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

/** Below 40rem: each list a card, its Name the card's width, its Used by, then a bar of its freshness and its actions, and its
 * detail under them while it is expanded. */
function ListCards({ rows, view, test, opens, detail }: { rows: readonly Row[]; view: View; test: MatchResponse | null; opens: Opens; detail: Detail }) {
  return (
    <ul data-slot="lists-cards" aria-label="Rulesets" className="flex flex-col gap-2">
      {rows.map((row) => {
        const trouble = row.found === null ? listTrouble(row.list) : null
        const open = opens.expanded === row.list.id
        const used = testedUses(row, test) !== null || usesByRoute(row.list.usedBy, view.routes).length > 0
        return (
          <li key={row.list.id} data-list={row.list.id} data-hit={row.found !== null || undefined} data-dim={row.dim || undefined} data-expanded={open || undefined}
            onClick={(e) => { if (pressesRow(e)) opens.onToggle(row) }}
            className={cn("flex cursor-pointer flex-col gap-3 rounded-lg border p-3", trouble && CARD_TROUBLE[trouble.tone], CARD)}>
            <NameCell row={row} view={view} opens={opens} detailPrefix="list-card-detail" />
            {/* Its top padding keeps a route link's hit area clear of the name's controls; none used, no line. */}
            {used && <div className="grid grid-cols-[5rem_minmax(0,1fr)] items-baseline gap-2 pt-1"><Quiet>Used by</Quiet><UsedBy row={row} view={view} test={test} /></div>}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
              <RowFreshness list={row.list} />
              <RowButtons list={row.list} onDelete={opens.onDelete} />
            </div>
            {open && <div className="cursor-auto border-t pt-3"><RowDetail row={row} detail={detail} idPrefix="list-card-detail" /></div>}
          </li>
        )
      })}
    </ul>
  )
}

/** Whether the page's content is 40rem wide or more, as `@row/main` reads it: the table then, else the cards, only one drawn. */
function useWideRow(): boolean {
  const rowAt = () => 40 * parseFloat(getComputedStyle(document.documentElement).fontSize)
  const [wide, setWide] = useState(() => {
    const main = document.getElementById("main-content")
    return main !== null ? main.clientWidth >= rowAt() : window.matchMedia("(min-width: 40rem)").matches
  })
  useLayoutEffect(() => {
    const main = document.getElementById("main-content")
    if (main === null) return
    const measure = () => setWide(main.clientWidth >= rowAt())
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(main)
    return () => resized.disconnect()
  }, [])
  return wide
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

/** A move of the expanded row the page asked about before it drops a draft: the row to expand, null to collapse. */
type Move = { readonly to: ListId | null; readonly tagQuery: string; readonly reveal: boolean }

function Lists({ view }: { view: View }) {
  const servers = useServerIndex()
  const serverList = useRead(serversRead)
  const [search, setSearch] = useState("")
  const searchControl = useRef<HTMLElement>(null)
  const [attention, setAttention] = useState(false)
  const [adding, setAdding] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<ListId | null>(null)

  /* The expanded row is the address's, `?inspect=`, so a link opens it. */
  const [params, setParams] = useSearchParams()
  const inspect = params.get("inspect")
  const expanded = inspect === null ? null : view.lists.find((l) => l.id === inspect)?.id ?? null
  const [opened, setOpened] = useState<{ tagQuery: string; opening: number }>({ tagQuery: "", opening: 0 })
  /* The row a move asked to be scrolled into view, the address's own on arrival. */
  const reveal = useRef<string | null>(inspect)
  /* The expanded detail's draft, as it holds one: how to drop it. */
  const draft = useRef<(() => void) | null>(null)
  /* The same, drawn: a held row stays in the rows whatever filters them, so a filter never drops its draft. */
  const [hasDraft, setHasDraft] = useState(false)
  const hold = useCallback((discard: (() => void) | null) => {
    draft.current = discard
    setHasDraft(discard !== null)
  }, [])
  const wide = useWideRow()
  const [asking, setAsking] = useState<Move | null>(null)

  const move = ({ to, tagQuery, reveal: shows }: Move) => {
    setOpened((was) => ({ tagQuery, opening: was.opening + 1 }))
    if (shows) reveal.current = to
    setParams((p) => {
      const next = new URLSearchParams(p)
      if (to === null) next.delete("inspect")
      else next.set("inspect", to)
      return next
    }, { replace: true })
  }
  /* A move away from a draft asks first. */
  const ask = (m: Move) => {
    if (m.to === expanded) return
    if (draft.current !== null) setAsking(m)
    else move(m)
  }
  useEffect(() => {
    const id = reveal.current
    if (id === null || expanded !== id) return
    reveal.current = null
    const el = [...document.querySelectorAll<HTMLElement>(`tr[data-list="${id}"], li[data-list="${id}"]`)].find((e) => e.getClientRects().length > 0)
    el?.scrollIntoView({ block: "nearest" })
  })
  const { blocker, asks } = useLeaveBlocker({
    /* Away from the page, or to another row of it, as the sidebar's Rulesets or a link's `?inspect=` goes. */
    leaves: (current, next) => draft.current !== null && (next.pathname !== current.pathname || new URLSearchParams(next.search).get("inspect") !== expanded),
  })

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
  const held = (l: MatchSourceView) => hasDraft && l.id === expanded
  const rows: Row[] = view.lists
    .filter((l) => held(l) || !attention || listTrouble(l) !== null)
    .filter((l) => held(l) || destination || textHit(l))
    .map((list) => {
      const found = test === null ? null : foundIn(list, test, view)
      return { list, found, hits: destination ? [] : hitsOf(list), dim: test !== null && found === null && !textHit(list) }
    })
    /* A test's answer leads: the lists a winning rule takes it through, then the rest that hold it, then the dimmed; each by name. */
    .toSorted((a, b) => testRank(a) - testRank(b) || a.list.name.localeCompare(b.list.name))
  /* How many lists hold the answer, said over the rows. */
  const matched = test === null ? null : rows.filter((r) => r.found !== null).length

  /* A bundle opens on the text whose tags put it in the rows. */
  const onToggle = (row: Row) => ask(expanded === row.list.id ? { to: null, tagQuery: "", reveal: false }
    : { to: row.list.id, tagQuery: row.list.kind === "feed" && row.list.holds.kind === "geodat" && row.hits.length > 0 ? typed : "", reveal: false })
  /* What Add opens: the list's row, expanded and in view. */
  const openList = (id: ListId) => ask({ to: id, tagQuery: "", reveal: true })
  const opens: Opens = { onToggle, onDelete: (list) => setDeleting(list.id), expanded }
  const detail: Detail = { view, test, tagQuery: opened.tagQuery, opening: opened.opening, hold }

  const add = () => setAdding(newId())
  const doomed = deleting === null ? undefined : view.lists.find((l) => l.id === deleting)
  const dialogsDrawn = (
    <>
      {adding !== null && (
        <AddListDialog key={adding} opening={adding} view={view} onClose={() => setAdding(null)} onAdded={(made) => openList(made.id)} onOpenExisting={openList} />
      )}
      {doomed && <DeleteDialog doomed={{ kind: "list", list: doomed }} view={view} servers={servers} list={serverList} onClose={() => setDeleting(null)} />}
      <DiscardDialog open={asking !== null} name={view.lists.find((l) => l.id === expanded)?.name} onOpenChange={(on) => { if (!on) setAsking(null) }}
        onCloseAutoFocus={() => {}} onDiscard={() => {
          draft.current?.()
          hold(null)
          if (asking !== null) move(asking)
          setAsking(null)
        }} />
      <LeaveDialog open={asks} name={view.lists.find((l) => l.id === expanded)?.name} blocker={blocker}
        back={() => [...document.querySelectorAll<HTMLElement>("[data-slot=list-detail] textarea, [data-slot=list-detail] input")].find((e) => e.getClientRects().length > 0) ?? null} onDiscard={() => draft.current?.()} />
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
        wide ? <ListTable rows={rows} view={view} test={test} opens={opens} detail={detail} />
          : <ListCards rows={rows} view={view} test={test} opens={opens} detail={detail} />
      )}
      {dialogsDrawn}
    </div>
  )
}

/** Every list and feed in one table, at /rulesets. */
export function ListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
