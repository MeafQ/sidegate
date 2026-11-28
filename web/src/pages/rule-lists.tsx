import { useState, type ReactNode } from "react"
import { Link, useNavigate } from "react-router"
import { AlertTriangleIcon, ChevronDownIcon, ChevronRightIcon, EllipsisIcon, InfoIcon, ListPlusIcon, ListTreeIcon, PencilIcon, PlusIcon, RefreshCwIcon, SearchIcon, SplitIcon, Trash2Icon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Fact, type Line } from "@/components/card"
import { DeleteDialog } from "@/components/delete-dialog"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { RefreshButton, RefreshTrouble, useSourceRefresh, type SourceRefresh } from "@/components/rule-list"
import { AddRuleList } from "@/components/add-rule-list-dialog"
import { EditRuleList } from "@/components/edit-rule-list-dialog"
import { EditRuleSource } from "@/components/edit-rule-source-dialog"
import { fromProfileRoute, profileLists } from "@/components/rule-pipeline"
import { Quiet, Toned } from "@/components/status"
import { say } from "@/components/toast"
import { actions, newId } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, compact, counted, refreshWords, spanOf, spanWords } from "@/lib/format"
import { serversRead, stateRead, useServerIndex } from "@/lib/queries"
import { addressParts, autoOff, entriesOf, isNew, listsOf, listTrouble, refreshTroubled, rolledUp, shortName, sourceFailing, tagsOf, type ListEntry } from "@/lib/rule-sources"
import { tagSummary } from "@/lib/rule-tags"
import type { RuleListId, RuleListView, RuleSourceCreated, RuleSourceId, RuleSourceView, View } from "@/lib/schema"
import { splitRouteAt } from "@/lib/slots"
import type { ControlKey } from "@/lib/write"
import { cn } from "@/lib/utils"

/** The one width the page changes at: past it every column, and under it the name, its entries and a menu. */
const WIDE = "@max-[36rem]/main:hidden"
const NARROW = "@min-[36rem]/main:hidden"
const ICON = "text-muted-foreground hover:text-foreground"
/** A slot of a row's three actions, the same width filled or not, so Refresh, Edit and Delete line up down the table. */
const SLOT = "size-7"
/** A failing source's row, amber the way Overview's and Servers' failed rows are tinted, so it stands out in a scan. A card or menu
 * open on it holds its hover tint; a header's open fold does not, so an unfolded header keeps its ground. */
const FAILING = "bg-amber-500/[0.11] hover:bg-amber-500/[0.16] has-aria-expanded:bg-amber-500/[0.11] has-aria-expanded:hover:bg-amber-500/[0.16] has-[[aria-expanded=true]:not([data-fold])]:bg-amber-500/[0.16] dark:bg-warning/[0.10] dark:hover:bg-warning/[0.15] dark:has-aria-expanded:bg-warning/[0.10] dark:has-aria-expanded:hover:bg-warning/[0.15] dark:has-[[aria-expanded=true]:not([data-fold])]:bg-warning/[0.15]"
/** A header's ground, a plain row's: its open fold tints it no more than a plain row at rest, a card or menu open on it as one does. */
const HEADER = "has-aria-expanded:bg-transparent has-aria-expanded:hover:bg-muted/50 has-[[aria-expanded=true]:not([data-fold])]:bg-muted/50"

/** A source's address, its middle cut on a narrow row: the host and folders, then the file and what is hidden after it. */
function Address({ source }: { source: RuleSourceView }) {
  const { dir, file } = addressParts(source)
  return <span className="flex min-w-0" title={`https://${source.address}`}><span className="truncate">{dir}</span><span className="shrink-0">{file}</span></span>
}

const Subtitle = ({ children, className }: { children: ReactNode; className?: string }) => (
  <span className={cn("text-muted-foreground flex max-w-full min-w-0 items-baseline text-[11px] leading-tight", className)}>{children}</span>
)

type Counts = Pick<RuleListView, "domainCount" | "ipCount" | "skipped">

/** How many entries a list matches, or a bundle's or profile's lists together. Skipped lines are no entries, and are said beside them
 * once they are most of the list. */
function Entries({ counts, source }: { counts: Counts; source: RuleSourceView | null }) {
  if (source !== null && source.fetch.updatedAt === null && counts.domainCount + counts.ipCount === 0) return <Quiet className="block text-right">—</Quiet>
  const { domainCount, ipCount, skipped } = counts
  const entries = domainCount + ipCount
  const lines: Line[] = [
    { name: "Domains", words: domainCount.toLocaleString("en-US") }, { name: "IPv4 / CIDR", words: ipCount.toLocaleString("en-US") },
    ...(skipped > 0 ? [{ name: "Skipped", words: `${skipped.toLocaleString("en-US")} (unsupported syntax or comments)` }] : []),
  ]
  return (
    <Fact lines={lines} className="-my-1.5 ml-auto w-fit min-w-7 flex-col items-end justify-center tabular-nums sm:flex-row sm:items-center sm:justify-end sm:gap-1">
      <span>{compact(entries)}</span>
      {skipped > entries && (
        <span className={cn("inline-flex items-center gap-0.5 whitespace-pre", WIDE)}>
          <Quiet> · </Quiet>
          <span className="text-warning inline-flex items-center gap-1">{compact(skipped)} skipped<InfoIcon className="size-3 shrink-0 opacity-75" aria-hidden /></span>
        </span>
      )}
    </Fact>
  )
}

/** When a source's lists last changed, over a card of its checks, or what its reads came to: the first still running, or failing,
 * with what is cached under it, so it never runs into the next column. Paused on what it cached it says Auto-refresh off, quietly,
 * failing or not, over the same card: none runs until Refresh is pressed. */
function Updated({ refresh }: { refresh: SourceRefresh }) {
  const now = useNow()
  const { source } = refresh
  const { fetch: { checkedAt, updatedAt }, dueAt, paused, refreshEverySeconds } = source
  if (updatedAt === null && !sourceFailing(source)) {
    return (
      <span role="status" aria-label="Fetching…" className="text-muted-foreground inline-flex items-center gap-1.5 align-middle">
        <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-foreground/70 size-3.5 shrink-0" />
        <span>Fetching…</span>
      </span>
    )
  }
  if (refreshTroubled(source) || updatedAt === null) {
    return (
      <span className="flex min-w-0 flex-col items-start">
        <RefreshTrouble refresh={refresh} />
        {updatedAt !== null && <Quiet className="max-w-full truncate text-[11px] leading-tight">cached {ago(updatedAt, now)}</Quiet>}
      </span>
    )
  }
  const lines: Line[] = [
    { name: "Checked", words: checkedAt ? ago(checkedAt, now) : "—" },
    ...(paused ? [{ name: "Refresh", words: "Off" }]
      : [{ name: "Next", words: `in ${spanWords(spanOf(Math.max(0, Date.parse(dueAt) - now)))}` }, { name: "Refresh", words: `every ${refreshWords(refreshEverySeconds)}` }]),
  ]
  if (autoOff(source)) return <Fact lines={[{ name: "Updated", words: ago(updatedAt, now) }, ...lines]} className="-my-1.5 w-fit justify-center text-muted-foreground">Auto-refresh off</Fact>
  /* Its dots run on under the g of "ago", as under Entries' figures, rather than breaking round it and reading as no underline. */
  return <Fact lines={lines} className="-my-1.5 w-fit justify-center [text-decoration-skip-ink:none]">{ago(updatedAt, now)}</Fact>
}

const splitsOf = (lists: readonly RuleListView[], view: View) =>
  view.splitRoutes.filter((sr) => lists.some((l) => l.usedBy.some((use) => use.kind === "split" && use.split === sr.id)))

function SplitLinks({ splits }: { splits: readonly View["splitRoutes"][number][] }) {
  return splits.map((sr, i) => (
    <span key={sr.id} className="inline-flex max-w-full min-w-0 items-baseline">
      <Link to={splitRouteAt(sr.id)} state={{ inApp: true }} className="group/link inline-flex max-w-full min-w-0">
        <span className="decoration-foreground/50 group-hover/link:decoration-foreground truncate pb-0.5 underline underline-offset-2">{sr.name}</span>
      </Link>
      {i < splits.length - 1 && <Quiet className="mr-1.5">,</Quiet>}
    </span>
  ))
}

/** The split routes a list's rules are in, each a link to it. */
function UsedBy({ lists, view }: { lists: readonly RuleListView[]; view: View }) {
  const splits = splitsOf(lists, view)
  if (splits.length === 0) return <Quiet>—</Quiet>
  return <span className="flex flex-wrap items-baseline"><SplitLinks splits={splits} /></span>
}

/** Used by under a name on a phone, where its column is gone: nothing while no split route matches on the lists. */
function UsedByLine({ lists, view, className }: { lists: readonly RuleListView[]; view: View; className?: string }) {
  const splits = splitsOf(lists, view)
  if (splits.length === 0) return null
  return <Subtitle className={cn("flex-wrap", NARROW, className)}><span className="mr-1 shrink-0">Used by</span><SplitLinks splits={splits} /></Subtitle>
}

/** A row's three actions, each in its slot: Refresh, Edit, Delete, an empty slot where a row has none. */
function ActionSlots({ name, refresh, onEdit, onDelete }: { name: string; refresh: SourceRefresh | null; onEdit: () => void; onDelete: (() => void) | null }) {
  return (
    <span className="ml-auto grid w-fit grid-cols-[repeat(3,1.75rem)] items-center gap-1">
      {refresh ? <RefreshButton name={name} refresh={refresh} disabled={refresh.source.fetch.updatedAt === null && !sourceFailing(refresh.source)} /> : <span className={SLOT} />}
      <Button size="icon" variant="ghost" className={ICON} aria-label={`Edit ${name}`} title="Edit" onClick={onEdit}><PencilIcon className="size-3.5" /></Button>
      {onDelete ? <Button size="icon" variant="ghost" className={ICON} aria-label={`Delete ${name}`} title="Delete" onClick={onDelete}><Trash2Icon className="size-3.5" /></Button> : <span className={SLOT} />}
    </span>
  )
}

/** A row's menu on a phone, in place of its actions. */
function RowMenu({ name, refresh, extra, onEdit, onDelete }: { name: string; refresh: SourceRefresh | null; extra?: ReactNode; onEdit: () => void; onDelete: (() => void) | null }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" className={ICON} aria-label={`More for ${name}`} aria-busy={refresh?.running || undefined}>
          {refresh?.running ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <EllipsisIcon />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {extra}
        {refresh && <DropdownMenuItem disabled={refresh.running} onSelect={refresh.go}><RefreshCwIcon />Refresh</DropdownMenuItem>}
        <DropdownMenuItem onSelect={onEdit}><PencilIcon />Edit</DropdownMenuItem>
        {onDelete && <DropdownMenuItem onSelect={onDelete}><Trash2Icon />Delete</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type Opener = {
  readonly editList: (id: RuleListId) => void
  readonly deleteList: (id: RuleListId) => void
  readonly settings: (id: RuleSourceId) => void
  readonly deleteSource: (id: RuleSourceId) => void
  readonly addTo: (source: RuleSourceView) => void
  readonly split: (id: RuleSourceId) => void
  readonly toggle: (id: RuleSourceId) => void
}

/** A pasted list, or a single URL's list with its source's address, schedule and refresh. */
function PlainRow({ list, source, view, opener }: { list: RuleListView; source: RuleSourceView | null; view: View; opener: Opener }) {
  return source === null ? <PlainCells list={list} source={null} refresh={null} view={view} opener={opener} /> : <SourcedRow list={list} source={source} view={view} opener={opener} />
}

function SourcedRow({ list, source, view, opener }: { list: RuleListView; source: RuleSourceView; view: View; opener: Opener }) {
  const refresh = useSourceRefresh(source)
  return <PlainCells list={list} source={source} refresh={refresh} view={view} opener={opener} />
}

function PlainCells({ list, source, refresh, view, opener }: { list: RuleListView; source: RuleSourceView | null; refresh: SourceRefresh | null; view: View; opener: Opener }) {
  const trouble = listTrouble(list, source)
  const edit = () => opener.editList(list.id)
  const remove = () => opener.deleteList(list.id)
  const controls = [actions.ruleList(list.id).control, ...(source ? [actions.ruleSource(source.id).control, actions.refreshRuleSource(source.id).control] : [])].join(" ")
  return (
    <TableRow data-control={controls} data-entry="list" className={cn("sm:h-11", source !== null && refreshTroubled(source) && FAILING)}>
      <TableCell className="max-w-0 py-2">
        <span className="flex min-w-0 flex-col items-start gap-0.5">
          <span className="max-w-full truncate font-medium" title={list.name}>{list.name}</span>
          {source === null ? <Subtitle>Manual</Subtitle> : <Subtitle><Address source={source} /></Subtitle>}
          {trouble?.kind === "empty" && <Toned tone="bad" className="text-[11px] leading-tight">{trouble.words}</Toned>}
          {refresh && <span className={cn("text-[11px] leading-tight", NARROW)}><Updated refresh={refresh} /></span>}
          <UsedByLine lists={[list]} view={view} />
        </span>
      </TableCell>
      <TableCell className="py-2 pr-4 pl-3 text-right"><Entries counts={list} source={source} /></TableCell>
      <TableCell className={cn("max-w-0 py-2", WIDE)}>{refresh ? <Updated refresh={refresh} /> : <Quiet>—</Quiet>}</TableCell>
      <TableCell className={cn("py-2 whitespace-normal", WIDE)}><UsedBy lists={[list]} view={view} /></TableCell>
      <TableCell className={cn("py-2", WIDE)}><ActionSlots name={list.name} refresh={refresh} onEdit={edit} onDelete={remove} /></TableCell>
      <TableCell className={cn("py-2 text-right", NARROW)}><RowMenu name={list.name} refresh={refresh} onEdit={edit} onDelete={remove} /></TableCell>
    </TableRow>
  )
}

const KIND_WORDS = { bundle: "Bundle", profile: "Profile" } as const

/** A source's lists summed, for its header's Entries. */
const summed = (lists: readonly RuleListView[]): Counts =>
  ({ domainCount: lists.reduce((n, l) => n + l.domainCount, 0), ipCount: lists.reduce((n, l) => n + l.ipCount, 0), skipped: lists.reduce((n, l) => n + l.skipped, 0) })

/* Add list and Create split route say their words where the row has room, and are their icon alone where it hasn't, in full ink
 * either way, so neither reads as disabled. */
const LEAD = "font-normal @max-[60rem]/main:w-7 @max-[60rem]/main:px-0"
const LEAD_WORDS = "@max-[60rem]/main:sr-only"
const NO_SPLIT = "No list of this profile has entries to match yet"

/** A bundle's or a profile's header, on a plain row's ground and from its left edge, over its lists, which it folds: its name with
 * its count of lists beside it, the fold's mark, and what its lists' troubles roll up to, Add list or Create split route, its format
 * and address, its lists' entries together, its schedule, the split routes any
 * of its lists is in, and its actions. A search that finds it holds it open, and its fold does nothing until the search clears. A
 * profile with no list to match on has no split route to make. */
function GroupHeader({ source, lists, view, shown, held, opener }: { source: RuleSourceView; lists: readonly RuleListView[]; view: View; shown: boolean; held: boolean; opener: Opener }) {
  const now = useNow()
  const refresh = useSourceRefresh(source)
  const kind = source.holds.kind === "profile" ? "profile" : "bundle"
  const trouble = rolledUp(lists)
  const fresh = lists.filter((l) => isNew(l, now)).length
  const edit = () => opener.settings(source.id)
  const remove = () => opener.deleteSource(source.id)
  const canSplit = kind === "profile" && profileLists(source, lists).length > 0
  const lead = kind === "bundle"
    ? <Button variant="outline" className={LEAD} title="Add list" onClick={() => opener.addTo(source)}><ListPlusIcon aria-hidden /><span className={LEAD_WORDS}>Add list</span></Button>
    : <Button variant="outline" className={LEAD} title={canSplit ? "Create split route" : NO_SPLIT} disabled={!canSplit} onClick={() => opener.split(source.id)}><SplitIcon aria-hidden /><span className={LEAD_WORDS}>Create split route</span></Button>
  /* On a phone a profile's Create split route is a button under its name, one press as it is wider; the menu says why there is none. */
  const leadItem = kind === "bundle"
    ? <DropdownMenuItem onSelect={() => opener.addTo(source)}><ListPlusIcon />Add list</DropdownMenuItem>
    : !canSplit && <DropdownMenuItem disabled title={NO_SPLIT}><SplitIcon />Create split route</DropdownMenuItem>
  const Chevron = shown ? ChevronDownIcon : ChevronRightIcon
  return (
    <TableRow data-control={`${actions.ruleSource(source.id).control} ${actions.refreshRuleSource(source.id).control}`} data-entry={kind}
      className={cn("sm:h-11", refreshTroubled(source) ? FAILING : HEADER, shown && "border-border/50")}>
      <TableCell className="max-w-0 py-2">
        {/* The fold is both lines, its count of lists the mark beside the name, and the lead stands beside them, never over the
          * address. What a phone adds under them stays outside the fold, so no link or button is inside it. */}
        <span className="flex w-full min-w-0 items-center gap-3">
          <button type="button" data-fold aria-expanded={shown} aria-disabled={held || undefined} title={held ? "Clear the search to fold" : undefined} onClick={() => { if (!held) opener.toggle(source.id) }}
            className="group/toggle focus-visible:ring-ring/50 flex w-full min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md text-left outline-none focus-visible:ring-2">
            <span className="flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 sm:flex-nowrap">
              {/* Name and count stay on one line; below sm a rolled-up trouble wraps to its own line so neither is cut on a phone. */}
              <span className="flex max-w-full min-w-0 items-center gap-2">
                <span className="min-w-0 truncate font-medium sm:min-w-[8ch]" title={source.name}>{source.name}</span>
                <span className="bg-muted/70 text-muted-foreground ring-border/70 group-hover/toggle:bg-muted group-hover/toggle:text-foreground inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] leading-none font-medium tabular-nums ring-1 transition-colors ring-inset">
                  {counted(lists.length, "list")}<Chevron aria-hidden className="size-3" />
                </span>
              </span>
              {trouble !== null ? (
                <Toned tone={trouble.tone} className="inline-flex min-w-0 items-center gap-1 text-[11px] max-sm:basis-full"><AlertTriangleIcon aria-hidden className="size-3 shrink-0" /><span className="sm:truncate" title={trouble.words}>{trouble.words}</span></Toned>
              ) : fresh > 0 && <Quiet className="shrink-0 text-[11px]">· {fresh} new</Quiet>}
            </span>
            <Subtitle><span className="shrink-0 whitespace-pre">{`${KIND_WORDS[kind]} · `}</span><Address source={source} /></Subtitle>
          </button>
          <span className={cn("shrink-0", WIDE)}>{lead}</span>
        </span>
        <span className={cn("flex min-w-0 flex-col items-start gap-0.5", NARROW)}>
          <span className="pt-0.5 text-[11px] leading-tight"><Updated refresh={refresh} /></span>
          <UsedByLine lists={lists} view={view} />
          {canSplit && (
            <span className="pt-1">
              <Button variant="outline" size="sm" className="font-normal" onClick={() => opener.split(source.id)}>
                <SplitIcon aria-hidden />Create split route
              </Button>
            </span>
          )}
        </span>
      </TableCell>
      <TableCell className="py-2 pr-4 pl-3 text-right"><Entries counts={summed(lists)} source={source} /></TableCell>
      <TableCell className={cn("max-w-0 py-2", WIDE)}><Updated refresh={refresh} /></TableCell>
      <TableCell className={cn("py-2 whitespace-normal", WIDE)}><UsedBy lists={lists} view={view} /></TableCell>
      <TableCell className={cn("py-2", WIDE)}><ActionSlots name={source.name} refresh={refresh} onEdit={edit} onDelete={remove} /></TableCell>
      <TableCell className={cn("py-2 text-right", NARROW)}><RowMenu name={source.name} refresh={refresh} extra={leadItem} onEdit={edit} onDelete={remove} /></TableCell>
    </TableRow>
  )
}

/** A list of a bundle or a profile, unfolded under its header on a recessed ground, its name indented under its header's, the
 * lines between a group's lists softer than the one closing it: its short name, which opens it, New
 * while a profile added it lately, and its trouble or, for a bundle's, its tags. Its actions are the list's alone, its header
 * refreshing the source. A profile's list goes only as its bucket does, so it has no Delete. */
function ChildRow({ list, source, last, view, opener }: { list: RuleListView; source: RuleSourceView; last: boolean; view: View; opener: Opener }) {
  const now = useNow()
  const trouble = listTrouble(list, null)
  const tags = tagsOf(list)
  const cached = list.state?.updatedAt ? ` · cached ${ago(list.state.updatedAt, now)}` : ""
  const edit = () => opener.editList(list.id)
  const remove = source.holds.kind === "profile" ? null : () => opener.deleteList(list.id)
  const name = shortName(list, source)
  return (
    <TableRow data-control={actions.ruleList(list.id).control} data-entry="child"
      className={cn("bg-muted/30 hover:bg-muted/45 has-aria-expanded:bg-muted/45 dark:bg-muted/25 dark:hover:bg-muted/40 dark:has-aria-expanded:bg-muted/40 sm:h-11", !last && "border-border/50")}>
      <TableCell className="max-w-0 py-2 first:pl-7">
        <span className="flex min-w-0 flex-col items-start gap-0.5">
          <span className="flex max-w-full min-w-0 items-center gap-1.5">
            <button type="button" className="group/name focus-visible:ring-ring/50 inline-flex min-h-7 max-w-full min-w-0 items-center gap-1 rounded-sm text-left font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
              title={list.name} onClick={edit}>
              <span className="truncate">{name}</span>
              <PencilIcon aria-hidden className="text-muted-foreground size-3 shrink-0 opacity-0 transition-opacity group-hover/name:opacity-100 group-focus-visible/name:opacity-100 @max-[36rem]/main:opacity-70" />
            </button>
            {isNew(list, now) && <span className="bg-secondary text-secondary-foreground inline-flex h-5 shrink-0 items-center rounded-full border px-2 text-[0.625rem] font-medium">New</span>}
          </span>
          {trouble !== null ? (
            <span title={trouble.kind === "missing" ? trouble.tags.join(", ") : undefined} className="max-w-full truncate text-[11px] leading-tight">
              <Toned tone={trouble.tone}>{trouble.words}</Toned>{trouble.kind !== "empty" && <Quiet>{cached}</Quiet>}
            </span>
          ) : tags.length > 0 && <Subtitle><span className="truncate" title={tags.join(", ")}>{tagSummary(tags)}</span></Subtitle>}
          <UsedByLine lists={[list]} view={view} />
        </span>
      </TableCell>
      <TableCell className="py-2 pr-4 pl-3 text-right"><Entries counts={list} source={source} /></TableCell>
      <TableCell className={cn("py-2", WIDE)} />
      <TableCell className={cn("py-2 whitespace-normal", WIDE)}><UsedBy lists={[list]} view={view} /></TableCell>
      <TableCell className={cn("py-2", WIDE)}><ActionSlots name={name} refresh={null} onEdit={edit} onDelete={remove} /></TableCell>
      {/* A profile's list has Edit alone, which its name already is, so it has no menu to hold it. */}
      <TableCell className={cn("py-2 text-right", NARROW)}>{remove && <RowMenu name={name} refresh={null} onEdit={edit} onDelete={remove} />}</TableCell>
    </TableRow>
  )
}

/** The table's frame, the same whether its rows are on their way, gone from a search, or here. */
function ListTable({ line, children }: { line?: ReactNode; children?: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-lg border">
      <Table aria-label="Rule lists" className="table-fixed">
        <TableHeader>
          <TableRow>
            <TableHead className="w-auto">Name</TableHead>
            <TableHead className="w-38 pr-4 pl-3 text-right @max-[36rem]/main:w-24">Entries</TableHead>
            <TableHead className={cn("w-32", WIDE)}>Updated</TableHead>
            <TableHead className={cn("w-32", WIDE)}>Used by</TableHead>
            <TableHead className={cn("w-28", WIDE)}><span className="sr-only">Actions</span></TableHead>
            <TableHead className={cn("w-12", NARROW)}><span className="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        {children}
      </Table>
      {line && <div data-slot="table-line" className="flex min-h-10 items-center border-t px-2 py-1.5">{line}</div>}
    </div>
  )
}

const ListsWaiting = () => (
  <ListTable>
    <TableBody role="rowgroup" aria-label="Loading rule lists…" aria-busy>
      {["w-28", "w-20"].map((width) => <TableRow key={width} className="hover:bg-transparent"><TableCell className="h-9"><Skeleton className={cn("h-2 rounded-full", width)} /></TableCell></TableRow>)}
    </TableBody>
  </ListTable>
)

/** The entries a search finds: by a list's name, or a source's name or address, a bundle or profile keeping its header over each of
 * its lists it finds, and every list when its own name or address matches. */
function searched(entries: readonly ListEntry[], words: string): ListEntry[] {
  if (words === "") return [...entries]
  const has = (text: string) => text.toLowerCase().includes(words)
  return entries.flatMap((entry): ListEntry[] => {
    if (entry.kind === "manual") return has(entry.list.name) ? [entry] : []
    if (entry.kind === "single") return has(entry.list.name) || has(entry.source.name) || has(entry.source.address) ? [entry] : []
    if (has(entry.source.name) || has(entry.source.address)) return [entry]
    const lists = entry.lists.filter((l) => has(l.name))
    return lists.length > 0 ? [{ ...entry, lists }] : []
  })
}

/** What the page has open over its table, by id, so it goes with what it is of. */
type Open =
  | { readonly kind: "add"; readonly opening: string; readonly into: RuleSourceView | null }
  | { readonly kind: "edit" | "delete"; readonly id: RuleListId }
  | { readonly kind: "settings" | "deleteSource"; readonly source: RuleSourceId }
  | null

const ADDED = "rule-lists:added" as ControlKey

function Lists({ view }: { view: View }) {
  const [search, setSearch] = useState("")
  const [open, setOpen] = useState<Open>(null)
  /* The bundles and profiles unfolded, none at first. */
  const [unfolded, setUnfolded] = useState<ReadonlySet<RuleSourceId>>(() => new Set())
  const navigate = useNavigate()
  /* Create split route opens a new split route of the profile, from a toast too, which outlives the page it was said on. */
  const split = (source: RuleSourceId) => void navigate(fromProfileRoute(source), { state: { inApp: true } })
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const close = () => setOpen(null)
  const add = () => setOpen({ kind: "add", opening: newId(), into: null })
  const opener: Opener = {
    editList: (id) => setOpen({ kind: "edit", id }), deleteList: (id) => setOpen({ kind: "delete", id }),
    settings: (source) => setOpen({ kind: "settings", source }), deleteSource: (source) => setOpen({ kind: "deleteSource", source }),
    addTo: (source) => setOpen({ kind: "add", opening: newId(), into: source }), split,
    toggle: (source) => setUnfolded((was) => { const next = new Set(was); if (!next.delete(source)) next.add(source); return next }),
  }
  const profileAdded = (made: RuleSourceCreated) => say({
    id: ADDED, mark: "ok", what: `${made.source.name} added · ${counted(made.lists.length, "list")}`, why: null, muted: null, button: { word: "Create split route" }, stays: true,
  }, () => split(made.source.id))
  const openedList = open?.kind === "edit" || open?.kind === "delete" ? view.ruleLists.find((l) => l.id === open.id) : undefined
  const openedSource = open?.kind === "settings" || open?.kind === "deleteSource" ? view.ruleSources.find((s) => s.id === open.source) : undefined
  const entries = entriesOf(view.ruleSources, view.ruleLists)
  const searching = search.trim() !== ""
  const shown = searched(entries, search.trim().toLowerCase())
  return (
    <>
      {entries.length === 0 ? <EmptyState icon={<ListTreeIcon />} title="No rule lists"><Button onClick={add}><PlusIcon />Add rule list</Button></EmptyState> : (
        <div className="flex flex-col gap-3">
          <Toolbar>
            <InputGroup className="w-56 max-sm:min-w-0 max-sm:flex-1">
              <InputGroupAddon><SearchIcon /></InputGroupAddon>
              <InputGroupInput placeholder="Search" aria-label="Search rule lists" value={search} onChange={(e) => setSearch(e.target.value)} />
              {search !== "" && <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="Clear search" onMouseDown={(e) => e.preventDefault()} onClick={() => setSearch("")}><XIcon /></InputGroupButton></InputGroupAddon>}
            </InputGroup>
            <Button className="ml-auto" onClick={add}><PlusIcon />Add rule list</Button>
          </Toolbar>
          <ListTable line={shown.length === 0 ? <NoMatch onClear={() => setSearch("")} /> : undefined}>
            <TableBody>
              {shown.map((entry) => {
                if (entry.kind !== "group") return <PlainRow key={entry.list.id} list={entry.list} source={entry.kind === "single" ? entry.source : null} view={view} opener={opener} />
                const unfold = searching || unfolded.has(entry.source.id)
                return [
                  <GroupHeader key={`source:${entry.source.id}`} source={entry.source} lists={listsOf(entry.source, view.ruleLists)} view={view} shown={unfold} held={searching} opener={opener} />,
                  ...(unfold ? entry.lists.map((l, i) => <ChildRow key={l.id} list={l} source={entry.source} last={i === entry.lists.length - 1} view={view} opener={opener} />) : []),
                ]
              })}
            </TableBody>
          </ListTable>
        </div>
      )}
      {open?.kind === "add" && <AddRuleList key={open.opening} opening={open.opening} into={open.into} onProfile={profileAdded} onClose={close} />}
      {openedList && open?.kind === "edit" && <EditRuleList key={openedList.id} list={openedList} view={view} onClose={close} />}
      {openedList && open?.kind === "delete" && <DeleteDialog doomed={{ kind: "ruleList", ruleList: openedList }} view={view} servers={servers} list={list} onClose={close} />}
      {openedSource && open?.kind === "settings" && <EditRuleSource key={openedSource.id} source={openedSource} view={view} onClose={close} />}
      {openedSource && open?.kind === "deleteSource" && <DeleteDialog doomed={{ kind: "ruleSource", ruleSource: openedSource }} view={view} servers={servers} list={list} onClose={close} />}
    </>
  )
}

/** Every rule list, grouped by the bundle or profile it is picked of, what it matches and which split routes match on it. */
export function RuleListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
