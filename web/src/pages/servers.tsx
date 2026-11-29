import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { useLocation, useNavigate } from "react-router"
import { ArrowUpRightIcon, ClipboardPasteIcon, LifeBuoyIcon, PlusIcon, RefreshCwIcon, RssIcon, SearchIcon, ServerIcon, UserIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { useAdd, useNewGroup } from "@/components/app-shell"
import { DeleteDialog } from "@/components/delete-dialog"
import { FilterLine, anySet, type FieldValue, type Pattern } from "@/components/filter-chips"
import { GroupDetails, NEW_GROUP, NewGroupDetails, NO_MEMBERS, type GroupShown } from "@/components/group-form"
import { useExitables, type Exitable } from "@/components/nav"
import { EmptyState, Loaded, Toolbar, type Read } from "@/components/page"
import { GroupDot } from "@/components/server"
import { BEST, FEED, ServerBrowser, type Order, type ViewKey } from "@/components/server-browser"
import { COLUMNS, PendingRows, STATUSES, ServerTable, headerOf } from "@/components/server-table"
import { NotFound } from "@/components/slot-board"
import { PoolUsage } from "@/components/pool-usage"
import { SourceDetails } from "@/components/source-details"
import { DeleteButton, RefreshFailure, SkippedMark, SourceHeading, useRefresh, type Refreshing, type SkippedFix } from "@/components/source-heading"
import { RatingMark, Toned } from "@/components/status"
import { amongOf, amongText, useKeptInAddress, useOpenedWith } from "@/lib/address"
import { ApiError, errorWords } from "@/lib/api"
import { skippedOf } from "@/lib/feed"
import { stateRead, useGroupPreview, useSettled, useView } from "@/lib/queries"
import { Protocol, type GroupView, type Members, type ServerView, type SourceId, type SourceView, type View } from "@/lib/schema"
import { groupState, isExpired } from "@/lib/troubles"

/** A group's heading, in one line: its dot, its name and its troubles in their words and colours, as a source's heading, then
 * Delete; under it, while any route takes the group, what takes it and its switch. The table below shows each server's dot and
 * ping. A group has no week, so its failover trouble stands alone. Its Delete waits while another write of the group is out
 * (`deleteWaits`). */
function GroupHeader({ group, name, view, servers, onDelete, deleteWaits }: { group: GroupView; name: ReactNode; view: View; servers: Map<ServerView["id"], ServerView>; onDelete: () => void; deleteWaits: boolean }) {
  const state = groupState(group, servers)
  const exit = { kind: "group", group: group.id } as const
  /* On touch the heading's icon buttons reach 8px under their line, so what takes the group stands that far below it. */
  return (
    <div className="flex min-w-0 flex-col gap-1 pointer-coarse:gap-2">
      <div data-slot="group-heading" className="flex min-w-0 flex-wrap items-center gap-x-2">
        <GroupDot state={state} said={state.troubles.map((t) => t.words)} card />
        {name}
        {state.troubles.map((t) => <Toned key={t.kind} tone={t.tone} className="ml-3">{t.words}</Toned>)}
        <span className="ml-auto shrink-0">
          <DeleteButton name={group.name} disabled={deleteWaits} onDelete={onDelete} />
        </span>
      </div>
      <PoolUsage exit={exit} view={view} servers={servers} />
    </div>
  )
}

/** Every server, with filters that only hide. While one a rule can hold is set, the chip line ends in Save as group, which makes a
 * group of those conditions and opens it to be named. Status stays behind, since no rule holds one, and says so beside it. */
function AllServers({ servers, list, view, index }: { servers: ServerView[]; list: Read<unknown>; view: View; index: Map<ServerView["id"], ServerView> }) {
  const newGroup = useNewGroup()
  const whyId = useId()
  /* The filters and the search are kept in the address: what it names that the page has no value for is left unset. */
  const opened = useOpenedWith()
  const [name, setName] = useState<Pattern>(() => ({ include: opened(NAME) ?? "", exclude: opened(NOT_NAME) ?? "" }))
  const named = useNamed(name)
  const [status, setStatus] = useState(() => amongOf(opened(STATUS), (v) => (STATUSES as readonly string[]).includes(v)))
  const [countries, setCountries] = useState(() => amongOf(opened(COUNTRY), (v) => /^[a-z]{0,3}$/i.test(v)))
  const [sources, setSources] = useState(() => amongOf(opened(SOURCE), (v) => view.sources.some((s) => s.id === v)))
  const [protocols, setProtocols] = useState(() => amongOf(opened(PROTOCOL), (v) => Protocol.safeParse(v).success))
  const [search, setSearch] = useState(() => opened(SEARCH) ?? "")
  useKeptInAddress({
    [SEARCH]: search === "" ? null : search, [NAME]: name.include === "" ? null : name.include, [NOT_NAME]: name.exclude === "" ? null : name.exclude,
    [STATUS]: amongText(status), [COUNTRY]: amongText(countries), [SOURCE]: amongText(sources), [PROTOCOL]: amongText(protocols),
  })
  const fields: FieldValue<ViewKey>[] = [
    { kind: "pattern", key: "name", value: name, refusal: named.refusal, onChange: setName },
    { kind: "set", key: "status", value: status, onChange: setStatus },
    { kind: "set", key: "country", value: countries, onChange: setCountries },
    { kind: "set", key: "source", value: sources, onChange: setSources },
    { kind: "set", key: "protocol", value: protocols, onChange: setProtocols },
  ]
  const rule: Members = {
    sources: { not: sources.not, values: sources.values as SourceId[] }, countries, protocols: { not: protocols.not, values: protocols.values as Protocol[] },
    include: name.include, exclude: name.exclude, box: null,
  }
  /* A pattern Go refuses makes no group: its chip is ringed, its editor says why, and the line's end is empty. */
  /* Filters that match no server make no group: Save as group stands, and says why it takes no press in quiet words beside it.
   * A Status set beside them is left out of the group, which says so in the same place. */
  const saveAs = (matches: number | null) => {
    if (!anySet(fields.filter((f) => f.key !== "status")) || named.refusal !== null) return null
    const why = matches === 0 ? "No servers match" : anySet(fields.filter((f) => f.key === "status")) ? "Status isn't saved" : null
    return (
      <span className="ml-auto flex items-center gap-2">
        {why !== null && <span id={whyId} className="text-muted-foreground">{why}</span>}
        <Button variant="outline" disabled={newGroup.creating || !named.current || matches === 0} aria-describedby={why !== null ? whyId : undefined} onClick={() => newGroup.create(view.groups, rule)}>Save as group</Button>
      </span>
    )
  }
  /* While a route takes All servers, what takes it and its switch head the table, as they stand under a group's heading. */
  return (
    <>
      <PoolUsage exit={ALL} view={view} servers={index} />
      <ServerBrowser pool={servers} list={list} view={view} order={BEST} filters={{ kind: "view", fields, end: saveAs, named: named.matched, search: { value: search, onChange: setSearch } }} />
    </>
  )
}

/** All servers' search params: its search, its name pattern's two sides, and each set filter. */
const SEARCH = "q"
const NAME = "name"
const NOT_NAME = "notName"
const STATUS = "status"
const COUNTRY = "country"
const SOURCE = "source"
const PROTOCOL = "protocol"

/** All servers as an Exit. */
const ALL = { kind: "all" } as const

/** Which servers a name pattern matches, as the daemon reads it, so the rows it leaves are those a group saved from it holds.
 * The last answer stays while the next is read. `matched` is null while no pattern is set, before the first answer, and while
 * the daemon refuses the pattern. `current` says the answer shown is for the pattern as typed, over the rows on screen. */
function useNamed(name: Pattern) {
  const asked = useSettled(name)
  const set = asked.include !== "" || asked.exclude !== ""
  const preview = useGroupPreview({ ...NO_MEMBERS, include: asked.include, exclude: asked.exclude }, set)
  const read = preview.state === "read" ? preview.matched : null
  const matched = useMemo(() => (read ? new Set<string>(read) : null), [read])
  const typed = name.include !== "" || name.exclude !== ""
  const answered = asked.include === name.include && asked.exclude === name.exclude && preview.state === "read" && preview.current
  return {
    matched: typed && set ? matched : null,
    refusal: typed && preview.state === "failed" ? (preview.error instanceof ApiError ? errorWords(preview.error) : "Preview failed") : null,
    current: !typed || answered,
  }
}

/** A source's servers, every one it lists. Search alone narrows them: All servers with "Source is" filters them. Its skipped
 * entries' fix is the provider's support, when it sends one, or the pasted links. */
function SourceServers({ here, servers, list, view, pasteAgain }: { here: Extract<Exitable, { kind: "source" }>; servers: ServerView[]; list: Read<unknown>; view: View; pasteAgain: () => void }) {
  const fix = skippedFix(here.source, pasteAgain)
  return <ServerBrowser pool={servers} list={list} view={view} order={FEED} source={here.source} here={here} skipped={{ ...skippedOf(here.source), fix }} />
}

type Tab = "all" | "source" | "group"
/** Which tab an address is, known before the view says what it holds. */
const tabOf = (pathname: string): Tab => (pathname.startsWith("/sources/") ? "source" : pathname.startsWith("/groups/") ? "group" : "all")
const columnsOf = (tab: Tab) => COLUMNS.filter((col) => col.has?.({ ofSource: tab === "source", ofGroup: tab === "group" }) ?? true)

/** A tab while the daemon's view is on its way: on a source's or group's tab its heading's faint dot and name's place, then the
 * toolbar and the table's frame drawn, its rows Pending. */
function ServersWaiting({ tab }: { tab: Tab }) {
  const columns = columnsOf(tab)
  const filtered = tab !== "source"
  const frame = (
    <>
      <Toolbar>
        {filtered ? <Button variant="outline" size="icon" aria-label="Search" aria-disabled tabIndex={-1}><SearchIcon /></Button> : (
          <InputGroup className="w-56 max-sm:w-32 pointer-coarse:h-9" data-disabled>
            <InputGroupAddon><SearchIcon /></InputGroupAddon>
            <InputGroupInput placeholder="Search" aria-label="Search servers" disabled />
          </InputGroup>
        )}
        {filtered && <FilterLine fields={[]} />}
      </Toolbar>
      <ServerTable columns={columns} header={(col) => headerOf(col, filtered ? null : [])}><PendingRows columns={columns} /></ServerTable>
    </>
  )
  if (tab === "all") return frame
  return (
    <div className="flex flex-1 flex-col gap-4">
      <span className="flex h-9 items-center gap-2"><RatingMark rating="none" /><Skeleton className="h-2.5 w-32 rounded-full" /></span>
      <div className="flex flex-col gap-3 border-t pt-4">{frame}</div>
    </div>
  )
}

/** A source that lists no servers, in its table's place. Its first refresh running is waiting: the table's rows Pending. An expired
 * subscription's heading says Expired, so its place asks for the renewal calmly, with Refresh and the provider's Account and
 * Support. A refresh that failed is the failure's own rows, its User-Agents and Retry, as Refresh's card holds them. One that
 * worked and listed none is the empty block with what fills it: Refresh, or pasting the links again. */
function NoServers({ source, refresh: r, pasteAgain }: { source: SourceView; refresh: Refreshing | null; pasteAgain: () => void }) {
  if (r?.run.kind === "first") {
    const columns = columnsOf("source")
    return <ServerTable columns={columns} header={(col) => headerOf(col, [])}><PendingRows columns={columns} count={2} /></ServerTable>
  }
  const block = r?.run.kind === "running" && r.run.by === "block"
  const refreshButton = r && <Button variant="outline" disabled={r.run.kind !== "idle"} aria-busy={block || undefined} onClick={() => r.go("block")}>{block ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <RefreshCwIcon />}Refresh</Button>
  if (r && isExpired(source, r.now)) {
    const { profileUrl, supportUrl } = r.remote.provider
    const link = (href: string, label: string, Icon: typeof UserIcon) => (
      <Button asChild variant="outline"><a href={href} target="_blank" rel="noreferrer"><Icon />{label}<ArrowUpRightIcon className="text-muted-foreground" aria-label="Opens in new tab" /></a></Button>
    )
    return (
      <EmptyState icon={<ServerIcon />} title="Renew the subscription, then refresh." className="flex-row flex-wrap justify-center">
        {refreshButton}
        {profileUrl && link(profileUrl, "Account", UserIcon)}
        {supportUrl && link(supportUrl, "Support", LifeBuoyIcon)}
      </EmptyState>
    )
  }
  if (r?.refresh.failing) {
    return (
      <EmptyState>
        <span className="flex w-64 max-w-full flex-col items-center gap-3 [&>div:last-child]:w-full [&>div:last-child]:justify-center">
          <RefreshFailure r={r} way="block" />
        </span>
      </EmptyState>
    )
  }
  return (
    <EmptyState icon={<ServerIcon />} title="No servers">
      {refreshButton || <Button variant="outline" onClick={pasteAgain}><ClipboardPasteIcon />Paste again</Button>}
    </EmptyState>
  )
}

/** What fixes a source's skipped entries: the provider's support, when it sends one, or pasting the links again. */
const skippedFix = ({ origin }: SourceView, pasteAgain: () => void): SkippedFix | null =>
  origin.kind === "manual" ? { kind: "paste", open: pasteAgain } : origin.provider.supportUrl ? { kind: "support", href: origin.provider.supportUrl } : null

/** A source's tab: its heading, then its servers, or what stands in their place. Its heading and that place share one refresh. A
 * source that lists none keeps the mark of the entries it skipped above that place, since they say why. Its Delete's dialog is
 * the tab's own, so it goes with the tab. */
function SourceTab({ here, all, list, index, view }: { here: Extract<Exitable, { kind: "source" }>; all: ServerView[]; list: Read<ServerView[]>; index: Map<ServerView["id"], ServerView>; view: View }) {
  const [deleting, setDeleting] = useState(false)
  const r = useRefresh(here.source)
  const read = list.state === "read"
  const { id } = here.source
  const exit = { kind: "source", source: id } as const
  const servers = useMemo(() => all.filter((s) => s.source === id), [all, id])
  const { loose, byConfig } = skippedOf(here.source)
  const skipped = [...loose, ...[...byConfig.values()].flat()]
  return (
    <>
    <SourceDetails sub={here.source}
      heading={(name, openSettings, held) => (
        <SourceHeading source={here.source} servers={read ? here.members : null} refresh={r} name={name} openSettings={openSettings} onDelete={() => setDeleting(true)} deleteWaits={held}
          usage={<PoolUsage exit={exit} view={view} servers={index} />} />
      )}
      below={(_, pasteAgain) => (
        <div className="flex flex-col gap-3 border-t pt-4">
          {read && servers.length === 0 ? (
            <>
              {skipped.length > 0 && <Toolbar><SkippedMark entries={skipped} withConfig fix={skippedFix(here.source, pasteAgain)} /></Toolbar>}
              <NoServers source={here.source} refresh={r} pasteAgain={pasteAgain} />
            </>
          )
            : <SourceServers here={here} servers={servers} list={list} view={view} pasteAgain={pasteAgain} />}
        </div>
      )} />
    {deleting && <DeleteDialog doomed={{ kind: "source", source: here.source }} view={view} servers={index} list={list} onClose={() => setDeleting(false)} />}
    </>
  )
}

/** A group's servers under its heading, every one its sources list, each with its box, under the rule's filters. */
function GroupServers({ shown, all, list, view, here }: { shown: GroupShown; all: ServerView[]; list: Read<unknown>; view: View; here?: Exitable }) {
  const { placed } = shown
  const order = useMemo<Order>(() => ({ kind: "group", order: placed.order, saved: (s) => placed.members.has(s.id) }), [placed])
  return (
    <div className="flex flex-col gap-3 border-t pt-4">
      <ServerBrowser pool={all} list={list} view={view} order={order} here={here}
        box={{ dimmed: (s) => shown.dimmed(s.id), isTicked: (s) => shown.isTicked(s.id), busy: (s) => shown.busy(s.id), tick: shown.tick, control: (s) => shown.control(s.id) }} filters={{ kind: "rule", fields: shown.fields, end: shown.end }} />
    </div>
  )
}

/** A group's tab: its heading and its servers. Its Delete's dialog is the tab's own, so it goes with the tab. */
function GroupTab({ here, all, list, index, view, naming, onNamed }: {
  here: Extract<Exitable, { kind: "group" }>; all: ServerView[]; list: Read<ServerView[]>; index: Map<ServerView["id"], ServerView>; view: View; naming: boolean; onNamed: () => void
}) {
  const [deleting, setDeleting] = useState(false)
  return (
    <>
      <GroupDetails group={here.group} view={view} servers={list.state === "read" ? list.data : null} naming={naming} onNamed={onNamed} heading={(name, held) => <GroupHeader group={here.group} name={name} view={view} servers={index} onDelete={() => setDeleting(true)} deleteWaits={held} />}
        below={(shown) => <GroupServers shown={shown} all={all} list={list} view={view} here={here} />} />
      {deleting && <DeleteDialog doomed={{ kind: "group", group: here.group }} view={view} servers={index} list={list} onClose={() => setDeleting(false)} />}
    </>
  )
}

/** A new group's tab before its Save: its name, then every server with its box, as a group's tab has them. */
function NewGroupTab({ all, list, view }: { all: ServerView[]; list: Read<ServerView[]>; view: View }) {
  return (
    <NewGroupDetails view={view} servers={list.state === "read" ? list.data : []} heading={(name) => <div data-slot="group-heading" className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-2">{name}</div>}
      below={(shown) => <GroupServers shown={shown} all={all} list={list} view={view} />} />
  )
}

/** The servers of whatever the list has open: everything, one source, or one group. Each server shows once in any list. */
export function ServersPage() {
  const { pathname, state } = useLocation()
  const navigate = useNavigate()
  const add = useAdd()
  const view = useView()
  const { all, rows, index, list } = useExitables()
  const selected = rows.find((r) => r.to === pathname)
  /* A tab whose item has left the view, deleted from here or elsewhere, leaves for All servers. The last render says what the
   * tab showed, so an address that never had an item is Not found. */
  const showed = useRef<string | null>(null)
  useEffect(() => {
    const was = showed.current
    showed.current = selected ? pathname : null
    if (!selected && was === pathname && view.data) navigate("/servers")
  })
  /* A group made from the list arrives with its name ready to type. */
  const naming = (state as { naming?: boolean } | null)?.naming === true

  return (
    <div className="flex flex-1 flex-col gap-3">
      <Loaded query={stateRead} skeleton={<ServersWaiting tab={tabOf(pathname)} />}>
        {(data) => {
          if (pathname === NEW_GROUP) return <NewGroupTab all={all} list={list} view={data} />
          if (pathname !== "/servers" && !selected) return <NotFound />
          if (!selected) {
            if (rows.length === 0) return <EmptyState icon={<RssIcon />} title="No sources"><Button onClick={add}><PlusIcon />Add source</Button></EmptyState>
            if (list.state === "read" && all.length === 0) return <EmptyState icon={<ServerIcon />} title="No servers" />
            return <AllServers servers={all} list={list} view={data} index={index} />
          }
          if (selected.kind === "source") return <SourceTab key={selected.id} here={selected} all={all} list={list} index={index} view={data} />
          return <GroupTab key={selected.id} here={selected} all={all} list={list} index={index} view={data} naming={naming} onNamed={() => navigate(pathname, { replace: true, state: null })} />
        }}
      </Loaded>
    </div>
  )
}
