import { useEffect, useState, type ReactNode } from "react"
import { Link, useNavigate, useSearchParams } from "react-router"
import { AlertTriangleIcon, EllipsisIcon, InfoIcon, ListPlusIcon, ListTreeIcon, PencilIcon, PlusIcon, RefreshCwIcon, SearchIcon, SplitIcon, Trash2Icon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Fact, type Line } from "@/components/card"
import { DeleteDialog } from "@/components/delete-dialog"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { CreateSplitRouteFromProfile } from "@/components/profile-split-route"
import { RefreshButton, RefreshTrouble, useSourceRefresh, type SourceRefresh } from "@/components/rule-list"
import { AddRuleList } from "@/components/add-rule-list-dialog"
import { EditRuleList } from "@/components/edit-rule-list-dialog"
import { EditRuleSource } from "@/components/edit-rule-source-dialog"
import { Quiet, Toned } from "@/components/status"
import { say } from "@/components/toast"
import { actions, newId } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, compact, counted, day, refreshWords, spanOf, spanWords } from "@/lib/format"
import { serversRead, stateRead, useServerIndex } from "@/lib/queries"
import { addressParts, entriesOf, isNew, listTrouble, rolledUp, shortName, sourceFailing, tagsOf, type ListEntry } from "@/lib/rule-sources"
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
const SLOT = "size-6"

/** A source's address, its middle cut on a narrow row: the host and folders, then the file and what is hidden after it. */
function Address({ source }: { source: RuleSourceView }) {
  const { dir, file } = addressParts(source)
  return <span className="flex min-w-0" title={`https://${source.address}`}><span className="truncate">{dir}</span><span className="shrink-0">{file}</span></span>
}

const Subtitle = ({ children, className }: { children: ReactNode; className?: string }) => (
  <span className={cn("text-muted-foreground flex max-w-full min-w-0 items-baseline text-[11px] leading-tight", className)}>{children}</span>
)

/** How many entries a list matches. Skipped lines are no entries, and are said beside them once they are most of the list. */
function Entries({ list, source }: { list: RuleListView; source: RuleSourceView | null }) {
  if (source !== null && source.fetch.updatedAt === null && list.domainCount + list.ipCount === 0) return <Quiet className="block text-right">—</Quiet>
  const { domainCount, ipCount, skipped } = list
  const entries = domainCount + ipCount
  const lines: Line[] = [
    { name: "Domains", words: domainCount.toLocaleString("en-US") }, { name: "IPv4 / CIDR", words: ipCount.toLocaleString("en-US") },
    ...(skipped > 0 ? [{ name: "Skipped", words: `${skipped.toLocaleString("en-US")} (unsupported syntax or comments)` }] : []),
  ]
  return (
    <Fact lines={lines} className="-my-1.5 ml-auto w-fit flex-col items-end justify-center tabular-nums sm:flex-row sm:items-center sm:gap-1">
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

/** When a source's lists last changed, over a card of its checks, or what its reads came to: the first still running, or failing. */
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
  if (sourceFailing(source) || updatedAt === null) {
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap">
        <RefreshTrouble refresh={refresh} />
        {updatedAt !== null && <Quiet>· cached {ago(updatedAt, now)}</Quiet>}
      </span>
    )
  }
  const lines: Line[] = [
    { name: "Checked", words: checkedAt ? ago(checkedAt, now) : "—" },
    ...(paused ? [{ name: "Refresh", words: "Off" }]
      : [{ name: "Next", words: `in ${spanWords(spanOf(Math.max(0, Date.parse(dueAt) - now)))}` }, { name: "Refresh", words: `every ${refreshWords(refreshEverySeconds)}` }]),
  ]
  return <Fact lines={lines} className="-my-1.5 w-fit justify-center">{ago(updatedAt, now)}</Fact>
}

/** The split routes a list's rules are in, each a link to it. */
function UsedBy({ lists, view }: { lists: readonly RuleListView[]; view: View }) {
  const splits = view.splitRoutes.filter((sr) => lists.some((l) => l.usedBy.some((use) => use.kind === "split" && use.split === sr.id)))
  if (splits.length === 0) return <Quiet>—</Quiet>
  return (
    <span className="flex flex-wrap items-baseline">
      {splits.map((sr, i) => (
        <span key={sr.id} className="inline-flex max-w-full items-baseline">
          <Link to={splitRouteAt(sr.id)} state={{ inApp: true }} className="max-w-full truncate underline-offset-4 hover:underline">{sr.name}</Link>
          {i < splits.length - 1 && <Quiet className="mr-1.5">,</Quiet>}
        </span>
      ))}
    </span>
  )
}

/** A row's three actions, each in its slot: Refresh, Edit, Delete, an empty slot where a row has none. */
function ActionSlots({ name, refresh, onEdit, onDelete }: { name: string; refresh: SourceRefresh | null; onEdit: () => void; onDelete: (() => void) | null }) {
  return (
    <span className="ml-auto grid w-fit grid-cols-[repeat(3,1.5rem)] items-center gap-1">
      {refresh ? <RefreshButton name={name} refresh={refresh} disabled={refresh.source.fetch.updatedAt === null && !sourceFailing(refresh.source)} /> : <span className={SLOT} />}
      <Button size="icon-xs" variant="ghost" className={ICON} aria-label={`Edit ${name}`} title="Edit" onClick={onEdit}><PencilIcon className="size-3.5" /></Button>
      {onDelete ? <Button size="icon-xs" variant="ghost" className={ICON} aria-label={`Delete ${name}`} title="Delete" onClick={onDelete}><Trash2Icon className="size-3.5" /></Button> : <span className={SLOT} />}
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
    <TableRow data-control={controls} data-entry="list" className="sm:h-11">
      <TableCell className="max-w-0 py-2">
        <span className="flex min-w-0 flex-col items-start gap-0.5">
          <span className="max-w-full truncate font-medium" title={list.name}>{list.name}</span>
          {source === null ? <Subtitle>Manual</Subtitle> : <Subtitle><Address source={source} /></Subtitle>}
          {trouble?.kind === "empty" && <Toned tone="bad" className="text-[11px] leading-tight">{trouble.words}</Toned>}
          {refresh && <span className={cn("text-[11px] leading-tight", NARROW)}><Updated refresh={refresh} /></span>}
        </span>
      </TableCell>
      <TableCell className="py-2 pr-4 pl-3 text-right"><Entries list={list} source={source} /></TableCell>
      <TableCell className={cn("py-2", WIDE)}>{refresh ? <Updated refresh={refresh} /> : <Quiet>—</Quiet>}</TableCell>
      <TableCell className={cn("py-2 whitespace-normal", WIDE)}><UsedBy lists={[list]} view={view} /></TableCell>
      <TableCell className={cn("py-2", WIDE)}><ActionSlots name={list.name} refresh={refresh} onEdit={edit} onDelete={remove} /></TableCell>
      <TableCell className={cn("py-2 text-right", NARROW)}><RowMenu name={list.name} refresh={refresh} onEdit={edit} onDelete={remove} /></TableCell>
    </TableRow>
  )
}

const KIND_WORDS = { bundle: "Bundle", profile: "Profile" } as const

/** A bundle's or a profile's header, tinted, over its lists: its name and what its lists' troubles roll up to, its format, count and
 * address, its schedule, and Add list or Create split route before its actions. */
function GroupHeader({ source, lists, opener }: { source: RuleSourceView; lists: readonly RuleListView[]; opener: Opener }) {
  const now = useNow()
  const refresh = useSourceRefresh(source)
  const kind = source.holds.kind === "profile" ? "profile" : "bundle"
  const trouble = rolledUp(lists)
  const fresh = lists.filter((l) => isNew(l, now)).length
  const edit = () => opener.settings(source.id)
  const remove = () => opener.deleteSource(source.id)
  const lead = kind === "bundle"
    ? <Button size="sm" variant="outline" className="h-7" onClick={() => opener.addTo(source)}><ListPlusIcon />Add list</Button>
    : <Button size="sm" variant="outline" className="h-7" disabled={lists.length === 0} onClick={() => opener.split(source.id)}><SplitIcon />Create split route</Button>
  const leadItem = kind === "bundle"
    ? <DropdownMenuItem onSelect={() => opener.addTo(source)}><ListPlusIcon />Add list</DropdownMenuItem>
    : <DropdownMenuItem disabled={lists.length === 0} onSelect={() => opener.split(source.id)}><SplitIcon />Create split route</DropdownMenuItem>
  return (
    <TableRow data-control={`${actions.ruleSource(source.id).control} ${actions.refreshRuleSource(source.id).control}`} data-entry={kind} className="bg-muted/45 hover:bg-muted/45 dark:bg-muted/40 sm:h-11">
      <TableCell className="max-w-0 py-2">
        <span className="flex min-w-0 flex-col items-start gap-0.5">
          <span className="flex max-w-full min-w-0 items-center gap-1.5">
            <span className="truncate font-semibold" title={source.name}>{source.name}</span>
            {trouble !== null ? (
              <Toned tone={trouble.tone} className="inline-flex shrink-0 items-center gap-1 text-[11px]"><AlertTriangleIcon aria-hidden className="size-3" />{trouble.words}</Toned>
            ) : fresh > 0 && <Quiet className="shrink-0 text-[11px]">· {fresh} new</Quiet>}
          </span>
          <Subtitle><span className="shrink-0 whitespace-pre">{`${KIND_WORDS[kind]} · ${counted(lists.length, "list")} · `}</span><Address source={source} /></Subtitle>
          <span className={cn("text-[11px] leading-tight", NARROW)}><Updated refresh={refresh} /></span>
        </span>
      </TableCell>
      <TableCell className="py-2 pr-4 pl-3" />
      <TableCell className={cn("py-2", WIDE)}><Updated refresh={refresh} /></TableCell>
      <TableCell colSpan={2} className={cn("py-2", WIDE)}>
        <span className="flex items-center justify-end gap-2">{lead}<ActionSlots name={source.name} refresh={refresh} onEdit={edit} onDelete={remove} /></span>
      </TableCell>
      <TableCell className={cn("py-2 text-right", NARROW)}><RowMenu name={source.name} refresh={refresh} extra={leadItem} onEdit={edit} onDelete={remove} /></TableCell>
    </TableRow>
  )
}

/** A list of a bundle or a profile, under its header with a guide to its left: its short name, New while a profile added it lately,
 * and its trouble or, for a bundle's, its tags. A profile's list goes only as its bucket does, so it has no Delete. */
function ChildRow({ list, source, view, opener }: { list: RuleListView; source: RuleSourceView; view: View; opener: Opener }) {
  const now = useNow()
  const trouble = listTrouble(list, null)
  const tags = tagsOf(list)
  const cached = list.state?.updatedAt ? ` · cached ${day(list.state.updatedAt, now)}` : ""
  const edit = () => opener.editList(list.id)
  const remove = source.holds.kind === "profile" ? null : () => opener.deleteList(list.id)
  const name = shortName(list, source)
  return (
    <TableRow data-control={actions.ruleList(list.id).control} data-entry="child" className="sm:h-11">
      <TableCell className="max-w-0 py-0 pl-4">
        <span className="border-border/80 flex min-w-0 flex-col items-start justify-center gap-0.5 border-l-2 py-2 pl-3">
          <span className="flex max-w-full min-w-0 items-center gap-1.5">
            <span className="truncate font-medium" title={list.name}>{name}</span>
            {isNew(list, now) && <span className="bg-secondary text-secondary-foreground inline-flex h-4.5 shrink-0 items-center rounded-full border px-1.5 text-[10px] font-medium">New</span>}
          </span>
          {trouble !== null ? (
            <span title={trouble.kind === "missing" ? trouble.tags.join(", ") : undefined} className="max-w-full truncate text-[11px] leading-tight">
              <Toned tone={trouble.tone}>{trouble.words}</Toned>{trouble.kind !== "empty" && <Quiet>{cached}</Quiet>}
            </span>
          ) : tags.length > 0 && <Subtitle><span className="truncate" title={tags.join(", ")}>{tagSummary(tags)}</span></Subtitle>}
        </span>
      </TableCell>
      <TableCell className="py-2 pr-4 pl-3 text-right"><Entries list={list} source={source} /></TableCell>
      <TableCell className={cn("py-2", WIDE)} />
      <TableCell className={cn("py-2 whitespace-normal", WIDE)}><UsedBy lists={[list]} view={view} /></TableCell>
      <TableCell className={cn("py-2", WIDE)}><ActionSlots name={name} refresh={null} onEdit={edit} onDelete={remove} /></TableCell>
      <TableCell className={cn("py-2 text-right", NARROW)}><RowMenu name={name} refresh={null} onEdit={edit} onDelete={remove} /></TableCell>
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
            <TableHead className="w-36 pr-4 pl-3 text-right @max-[36rem]/main:w-24">Entries</TableHead>
            <TableHead className={cn("w-48", WIDE)}>Updated</TableHead>
            <TableHead className={cn("w-40", WIDE)}>Used by</TableHead>
            <TableHead className={cn("w-26", WIDE)}><span className="sr-only">Actions</span></TableHead>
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
  | { readonly kind: "settings" | "deleteSource" | "split"; readonly source: RuleSourceId }
  | null

const ADDED = "rule-lists:added" as ControlKey
/** The search that opens Create split route of a profile, by its source's id: a toast's, which outlives the page it was said on. */
const CREATE_SPLIT = "createSplit"

function Lists({ view }: { view: View }) {
  const [search, setSearch] = useState("")
  const [open, setOpen] = useState<Open>(null)
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const close = () => setOpen(null)
  const add = () => setOpen({ kind: "add", opening: newId(), into: null })
  const opener: Opener = {
    editList: (id) => setOpen({ kind: "edit", id }), deleteList: (id) => setOpen({ kind: "delete", id }),
    settings: (source) => setOpen({ kind: "settings", source }), deleteSource: (source) => setOpen({ kind: "deleteSource", source }),
    addTo: (source) => setOpen({ kind: "add", opening: newId(), into: source }), split: (source) => setOpen({ kind: "split", source }),
  }
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const profileAdded = (made: RuleSourceCreated) => say({
    id: ADDED, mark: "ok", what: `${made.source.name} added · ${counted(made.lists.length, "list")}`, why: null, muted: null, button: { word: "Create split route" }, stays: true,
  }, () => void navigate({ pathname: "/rule-lists", search: `?${new URLSearchParams({ [CREATE_SPLIT]: made.source.id })}` }))
  /* Create split route opens of the profile asked for while it stands, and the search is cleared either way. */
  const asked = params.get(CREATE_SPLIT)
  const [answered, setAnswered] = useState<string | null>(null)
  if (asked !== answered) {
    setAnswered(asked)
    const source = view.ruleSources.find((s) => s.id === asked)
    if (source) setOpen({ kind: "split", source: source.id })
  }
  useEffect(() => {
    if (asked !== null) setParams((was) => { const next = new URLSearchParams(was); next.delete(CREATE_SPLIT); return next }, { replace: true })
  }, [asked, setParams])
  const openedList = open?.kind === "edit" || open?.kind === "delete" ? view.ruleLists.find((l) => l.id === open.id) : undefined
  const openedSource = open?.kind === "settings" || open?.kind === "deleteSource" || open?.kind === "split" ? view.ruleSources.find((s) => s.id === open.source) : undefined
  const entries = entriesOf(view.ruleSources, view.ruleLists)
  const shown = searched(entries, search.trim().toLowerCase())
  return (
    <>
      {entries.length === 0 ? <EmptyState icon={<ListTreeIcon />} title="No rule lists"><Button onClick={add}><PlusIcon />Add rule list</Button></EmptyState> : (
        <div className="flex flex-col gap-3">
          <Toolbar>
            <InputGroup className="w-56 max-sm:min-w-0 max-sm:flex-1">
              <InputGroupAddon><SearchIcon /></InputGroupAddon>
              <InputGroupInput placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
              {search !== "" && <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="Clear search" onMouseDown={(e) => e.preventDefault()} onClick={() => setSearch("")}><XIcon /></InputGroupButton></InputGroupAddon>}
            </InputGroup>
            <Button className="ml-auto" onClick={add}><PlusIcon />Add rule list</Button>
          </Toolbar>
          <ListTable line={shown.length === 0 ? <NoMatch onClear={() => setSearch("")} /> : undefined}>
            <TableBody>
              {shown.map((entry) => entry.kind === "group" ? [
                <GroupHeader key={`source:${entry.source.id}`} source={entry.source} lists={entry.lists} opener={opener} />,
                ...entry.lists.map((l) => <ChildRow key={l.id} list={l} source={entry.source} view={view} opener={opener} />),
              ] : <PlainRow key={entry.list.id} list={entry.list} source={entry.kind === "single" ? entry.source : null} view={view} opener={opener} />)}
            </TableBody>
          </ListTable>
        </div>
      )}
      {open?.kind === "add" && <AddRuleList key={open.opening} opening={open.opening} into={open.into} onProfile={profileAdded} onClose={close} />}
      {openedList && open?.kind === "edit" && <EditRuleList key={openedList.id} list={openedList} view={view} onClose={close} />}
      {openedList && open?.kind === "delete" && <DeleteDialog doomed={{ kind: "ruleList", ruleList: openedList }} view={view} servers={servers} list={list} onClose={close} />}
      {openedSource && open?.kind === "settings" && <EditRuleSource key={openedSource.id} source={openedSource} view={view} onClose={close} />}
      {openedSource && open?.kind === "deleteSource" && <DeleteDialog doomed={{ kind: "ruleSource", ruleSource: openedSource }} view={view} servers={servers} list={list} onClose={close} />}
      {openedSource && open?.kind === "split" && <CreateSplitRouteFromProfile key={openedSource.id} source={openedSource} view={view} onClose={close} />}
    </>
  )
}

/** Every rule list, grouped by the bundle or profile it is picked of, what it matches and which split routes match on it. */
export function RuleListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
