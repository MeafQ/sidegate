import { useState, type ReactNode } from "react"
import { Link } from "react-router"
import { EllipsisIcon, InfoIcon, ListTreeIcon, PencilIcon, PlusIcon, RefreshCwIcon, SearchIcon, Trash2Icon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Fact, type Line } from "@/components/card"
import { DeleteDialog } from "@/components/delete-dialog"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { RefreshButton, RefreshTrouble, useListRefresh, type ListRefresh } from "@/components/rule-list"
import { AddRuleList, EditRuleList } from "@/components/rule-list-dialog"
import { Quiet } from "@/components/status"
import { actions, newId } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, compact, counted, refreshWords, spanOf, spanWords } from "@/lib/format"
import { serversRead, stateRead, useServerIndex } from "@/lib/queries"
import type { RuleListId, RuleListView, View } from "@/lib/schema"
import { splitRouteAt } from "@/lib/slots"
import { bucketLabel } from "@/lib/rule-profile"
import { originWords } from "@/lib/rule-tags"
import { fetchedOf, listFailing } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** The one width the page changes at: past it every column, and under it the name, its entries and a menu. */
const WIDE = "@max-[36rem]/main:hidden"
const NARROW = "@min-[36rem]/main:hidden"

/** How a list's type, status and usage appear under its name: compact type on desktop, full unified metadata on mobile. */
function NameStatus({ list, refresh, slots }: { list: RuleListView; refresh: ListRefresh | null; slots: readonly { name: string }[] }) {
  const now = useNow()
  const used = slots.length > 0 ? `Used by ${slots.map((s) => s.name).join(", ")}` : null
  const origin = originWords(list.origin)
  const kindLabel = <span className={cn("text-muted-foreground max-w-full truncate text-[11px] leading-tight", WIDE)} title={origin.title ?? undefined}>{origin.words}</span>
  if (refresh?.running || (refresh && fetchedOf(list.origin) === "first")) {
    const label = refresh.running ? "Refreshing…" : "Fetching…"
    return (
      <>
        {kindLabel}
        <span className={cn("text-muted-foreground inline-flex max-w-full items-center gap-1 text-[11px] leading-tight", NARROW)}>
          <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-foreground/70 size-3 shrink-0" />
          <span className="truncate">{label}{used ? ` · ${used}` : ""}</span>
        </span>
      </>
    )
  }
  if (refresh && listFailing(list)) {
    const cached = refresh.remote.fetch.updatedAt ? `· cached ${ago(refresh.remote.fetch.updatedAt, now)}` : null
    return (
      <>
        {kindLabel}
        <span className={cn("flex max-w-full flex-col items-start gap-0.5 text-[11px] leading-tight", NARROW)}>
          <span className="flex max-w-full flex-wrap items-center gap-x-1">
            <RefreshTrouble refresh={refresh} inline />
            {cached && <Quiet className="shrink-0">{cached}</Quiet>}
          </span>
          {used && <Quiet className="max-w-full truncate">{used}</Quiet>}
        </span>
      </>
    )
  }
  const when = !refresh ? "Manual" : refresh.remote.fetch.updatedAt ? `Updated ${ago(refresh.remote.fetch.updatedAt, now)}` : null
  const selection = refresh?.remote.selection ?? null
  const picks = selection?.kind === "profileBucket" ? bucketLabel(selection.bucket) : selection?.kind === "geoTags" ? counted(selection.tags.length, "tag") : null
  const meta = [picks, when, used].filter(Boolean).join(" · ")
  return (
    <>
      {kindLabel}
      {meta && <span className={cn("text-muted-foreground max-w-full text-[11px] leading-tight whitespace-normal", NARROW)}>{meta}</span>}
    </>
  )
}

/** How many entries a list matches. Skipped lines are no entries, and are said beside them once they are most of the list. */
function Entries({ list }: { list: RuleListView }) {
  const fetched = fetchedOf(list.origin)
  if (fetched === "first" || fetched === "never") return <Quiet className="block text-right">—</Quiet>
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
        <>
          <span className={cn("inline-flex items-center gap-0.5 whitespace-pre", WIDE)}>
            <Quiet> · </Quiet>
            <span className="text-warning inline-flex items-center gap-1">{compact(skipped)} skipped<InfoIcon className="size-3 shrink-0 opacity-75" aria-hidden /></span>
          </span>
          <span className={cn("text-warning inline-flex items-center gap-1 text-[11px] leading-tight whitespace-nowrap", NARROW)}>
            {compact(skipped)} skipped<InfoIcon className="size-2.5 shrink-0 opacity-75" aria-hidden />
          </span>
        </>
      )}
    </Fact>
  )
}

/** When a fetched list last changed, over a card of its checks, or what its refresh came to. */
function Updated({ list, refresh }: { list: RuleListView; refresh: ListRefresh | null }) {
  const now = useNow()
  if (!refresh) return <Quiet>—</Quiet>
  const { fetch: { checkedAt, updatedAt }, dueAt, paused, refreshEverySeconds } = refresh.remote
  if (fetchedOf(list.origin) === "first") {
    return (
      <span role="status" aria-label="Fetching…" className="text-muted-foreground inline-flex items-center gap-1.5 align-middle">
        <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-foreground/70 size-3.5 shrink-0" />
        <span>Fetching…</span>
      </span>
    )
  }
  if (listFailing(list) || updatedAt === null) {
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

function ListRow({ list, view, onEdit, onDelete }: { list: RuleListView; view: View; onEdit: () => void; onDelete: () => void }) {
  const refresh = useListRefresh(list)
  const splits = view.splitRoutes.filter((sr) => list.usedBy.some((use) => use.kind === "split" && use.split === sr.id))
  const firstFetch = fetchedOf(list.origin) === "first"
  const icon = "text-muted-foreground hover:text-foreground"
  return (
    <TableRow data-control={`${actions.ruleList(list.id).control} ${actions.refreshRuleList(list.id).control}`} className="sm:h-11">
      <TableCell className="max-w-0 py-2">
        <span className="flex min-w-0 flex-col items-start gap-0.5"><span className="max-w-full truncate font-medium" title={list.name}>{list.name}</span><NameStatus list={list} refresh={refresh} slots={splits} /></span>
      </TableCell>
      <TableCell className="py-2 pr-4 pl-3 text-right"><Entries list={list} /></TableCell>
      <TableCell className={cn("py-2", WIDE)}><Updated list={list} refresh={refresh} /></TableCell>
      <TableCell className={cn("py-2 whitespace-normal", WIDE)}>
        {splits.length === 0 ? <Quiet>—</Quiet> : (
          <span className="flex flex-wrap items-baseline">
            {splits.map((sr, i) => (
              <span key={sr.id} className="inline-flex max-w-full items-baseline">
                <Link to={splitRouteAt(sr.id)} state={{ inApp: true }} className="max-w-full truncate underline-offset-4 hover:underline">{sr.name}</Link>
                {i < splits.length - 1 && <Quiet className="mr-1.5">,</Quiet>}
              </span>
            ))}
          </span>
        )}
      </TableCell>
      <TableCell className={cn("py-2", WIDE)}>
        <span className="flex items-center justify-end gap-1">
          {refresh && <RefreshButton name={list.name} refresh={refresh} disabled={firstFetch} />}
          <Button size="icon-xs" variant="ghost" className={icon} aria-label={`Edit ${list.name}`} title="Edit" onClick={onEdit}><PencilIcon className="size-3.5" /></Button>
          <Button size="icon-xs" variant="ghost" className={icon} aria-label={`Delete ${list.name}`} title="Delete" onClick={onDelete}><Trash2Icon className="size-3.5" /></Button>
        </span>
      </TableCell>
      <TableCell className={cn("py-2 text-right", NARROW)}>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" className={icon} aria-label={`More for ${list.name}`} aria-busy={refresh?.running || undefined}>
              {refresh?.running ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <EllipsisIcon />}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {refresh && <DropdownMenuItem disabled={refresh.running || firstFetch} onSelect={refresh.go}><RefreshCwIcon />Refresh</DropdownMenuItem>}
            <DropdownMenuItem onSelect={onEdit}><PencilIcon />Edit</DropdownMenuItem>
            <DropdownMenuItem onSelect={onDelete}><Trash2Icon />Delete</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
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
            <TableHead className="w-44 pr-4 pl-3 text-right @max-[36rem]/main:w-26">Entries</TableHead>
            <TableHead className={cn("w-56", WIDE)}>Updated</TableHead>
            <TableHead className={cn("w-40", WIDE)}>Used by</TableHead>
            <TableHead className={cn("w-24", WIDE)}><span className="sr-only">Actions</span></TableHead>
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

/** What the page has open over its table: a list's settings or its delete, by its id, so it goes with the list; or an add. */
type Open = { readonly kind: "add"; readonly opening: string } | { readonly kind: "edit" | "delete"; readonly id: RuleListId } | null

function Lists({ view }: { view: View }) {
  const [search, setSearch] = useState("")
  const [open, setOpen] = useState<Open>(null)
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const close = () => setOpen(null)
  const add = () => setOpen({ kind: "add", opening: newId() })
  const opened = open === null || open.kind === "add" ? undefined : view.ruleLists.find((l) => l.id === open.id)
  const words = search.trim().toLowerCase()
  const shown = view.ruleLists.filter((l) => l.name.toLowerCase().includes(words)).toSorted((a, b) => a.name.localeCompare(b.name))
  return (
    <>
      {view.ruleLists.length === 0 ? <EmptyState icon={<ListTreeIcon />} title="No rule lists"><Button onClick={add}><PlusIcon />Add rule list</Button></EmptyState> : (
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
              {shown.map((l) => <ListRow key={l.id} list={l} view={view} onEdit={() => setOpen({ kind: "edit", id: l.id })} onDelete={() => setOpen({ kind: "delete", id: l.id })} />)}
            </TableBody>
          </ListTable>
        </div>
      )}
      {open?.kind === "add" && <AddRuleList key={open.opening} opening={open.opening} onClose={close} />}
      {opened && open?.kind === "edit" && <EditRuleList key={opened.id} list={opened} view={view} onClose={close} />}
      {opened && open?.kind === "delete" && <DeleteDialog doomed={{ kind: "ruleList", ruleList: opened }} view={view} servers={servers} list={list} onClose={close} />}
    </>
  )
}

/** Every rule list, what it matches and which slots match on it. */
export function RuleListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
