import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { useLocation, useNavigate } from "react-router"
import { LifeBuoyIcon, PlusIcon, RefreshCwIcon, UserIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useAdd, useNewGroup } from "@/components/app-shell"
import { BusyButton } from "@/components/commit"
import { ExternalLink } from "@/components/card"
import { DeleteButton, DeleteDialog } from "@/components/delete-dialog"
import { LeaveDialog, useLeaveBlocker } from "@/components/discard-dialog"
import { DialogDrafts } from "@/components/form-dialog"
import { EntityIcon, EntityMark, UsedBy } from "@/components/entity"
import { FilterLine, anySet, type FieldValue, type Pattern } from "@/components/filter-chips"
import { GroupDetails, NEW_GROUP, NewGroupDetails, NO_MEMBERS, type GroupShown } from "@/components/group-form"
import { useExitables, type Exitable } from "@/components/nav"
import { EmptyState, HEADING_STACK, Loaded, Toolbar, type Read } from "@/components/page"
import { COUNT_SEARCH, FILTER_SEARCH, SearchField } from "@/components/search-field"
import { BEST, FEED, ServerBrowser, type Order, type ViewKey } from "@/components/server-browser"
import { COLUMNS, PendingRows, STATUSES, ServerTable, headerOf } from "@/components/server-table"
import { NotFound } from "@/components/no-page"
import { useServerAdding } from "@/components/pasted-servers"
import { SourceDetails } from "@/components/source-details"
import { RefreshFailure, SkippedCount, SourceHeading, useRefresh, type Refreshing, type SkippedFix } from "@/components/source-heading"
import { RatingMark, Toned } from "@/components/status"
import { amongOf, amongText, useKeptInAddress, useOpenedWith } from "@/lib/address"
import { ApiError, errorWords } from "@/lib/api"
import { skippedOf } from "@/lib/feed"
import { counted } from "@/lib/format"
import { t } from "@/lib/i18n"
import { stateRead, useGroupPreview, useSettled, useView } from "@/lib/queries"
import { poolUses } from "@/lib/slots"
import { Protocol, type GroupView, type Members, type ServerView, type SourceId, type SourceView, type View } from "@/lib/schema"
import { dotWords, groupState, isExpired } from "@/lib/troubles"

/** A group's heading, in one line: its neutral entity icon (troubles stand in words directly beside the name), its name and its
 * troubles, then Delete; the connections using this group sit below it. */
function GroupHeader({ group, name, view, servers, onDelete, deleteWaits }: { group: GroupView; name: ReactNode; view: View; servers: Map<ServerView["id"], ServerView>; onDelete: () => void; deleteWaits: boolean }) {
  const state = groupState(group, servers)
  const exit = { kind: "group", group: group.id } as const
  return (
    <div className={HEADING_STACK}>
      {/* Each part stands on the name's 28px line, so a refused name's reason under its field moves none of them. While the name is
       * typed its troubles make way for it, and on a narrow page Delete too, as on a route's heading. */}
      <div data-slot="group-heading" className="group/heading flex min-h-7 min-w-0 items-start gap-2">
        <span role="img" aria-label={dotWords(state)} className="flex h-7 shrink-0 items-center"><EntityMark kind="group" className="size-4" /></span>
        <span className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-0.5">
          {name}
          {state.troubles.map((t) => <Toned key={t.kind} tone={t.tone} className="leading-7 group-has-[[data-editing]]/heading:hidden">{t.words}</Toned>)}
        </span>
        <span className="shrink-0 @max-row/main:group-has-[[data-editing]]/heading:hidden">
          <DeleteButton name={group.name} disabled={deleteWaits} onDelete={onDelete} />
        </span>
      </div>
      <UsedBy labelled uses={poolUses(exit, view, servers)} />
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
  const [countries, setCountries] = useState(() => amongOf(opened(COUNTRY), (v) => /^[a-z]{2}$/i.test(v)))
  const [sources, setSources] = useState(() => amongOf(opened(SOURCE), (v) => view.sources.some((s) => s.id === v)))
  const [protocols, setProtocols] = useState(() => amongOf(opened(PROTOCOL), (v) => Protocol.safeParse(v).success))
  const [search, setSearch] = useState(() => opened(SEARCH) ?? "")
  useKeptInAddress({ [STATUS]: amongText(status), [COUNTRY]: amongText(countries), [SOURCE]: amongText(sources), [PROTOCOL]: amongText(protocols) },
    { [SEARCH]: search || null, [NAME]: name.include || null, [NOT_NAME]: name.exclude || null })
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
  /* Filters that match no server disable Save as group (the adjacent "0 of N servers" count already says why).
   * A Status filter set beside a ruleable filter stays out of the saved group, which says so quietly beside Save as group. */
  const saveAs = (matches: number | null) => {
    if (!anySet(fields.filter((f) => f.key !== "status")) || named.refusal !== null) return null
    const why = matches !== 0 && anySet(fields.filter((f) => f.key === "status")) ? t("servers.statusNotSaved") : null
    return (
      <span className="flex items-center gap-2">
        {/* Nearer the button it is about than the count before it. */}
        {why !== null && <span id={whyId} className="text-muted-foreground pl-2">{why}</span>}
        <BusyButton variant="default" busy={newGroup.creating} disabled={!named.current || matches === 0} aria-describedby={why !== null ? whyId : undefined} onClick={() => newGroup.create(view.groups, rule)}>{t("servers.saveAsGroup")}</BusyButton>
      </span>
    )
  }
  /* While a route takes All servers, what takes it and its switch head the table, as they stand under a group's heading. */
  return (
    <>
      <UsedBy labelled uses={poolUses(ALL, view, index)} />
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
    refusal: typed && preview.state === "failed" ? (preview.error instanceof ApiError ? errorWords(preview.error) : t("servers.previewFailed")) : null,
    current: !typed || answered,
  }
}

/** A source's servers, every one it lists. Search alone narrows them: All servers with "Source is" filters them. Its skipped
 * entries' fix is the provider's support, when it sends one, or Add servers for pasted links. */
function SourceServers({ here, servers, list, view, fix, add }: { here: Extract<Exitable, { kind: "source" }>; servers: ServerView[]; list: Read<unknown>; view: View; fix: SkippedFix | null; add: ReactNode }) {
  return <ServerBrowser pool={servers} list={list} view={view} order={FEED} source={here.source} here={here} skipped={{ ...skippedOf(here.source), fix }} add={add} />
}

type Tab = "all" | "source" | "group"
/** Which tab an address is, known before the view says what it holds. */
const tabOf = (pathname: string): Tab => (pathname.startsWith("/sources/") ? "source" : pathname.startsWith("/groups/") ? "group" : "all")
const columnsOf = (tab: Tab) => COLUMNS.filter((col) => col.has?.({ ofSource: tab === "source", ofGroup: tab === "group", ofManual: false }) ?? true)

/** A tab while the daemon's view is on its way: on a source's or group's tab its heading's faint dot and name's place, then the
 * toolbar and the table's frame drawn, its rows Pending. */
function ServersWaiting({ tab }: { tab: Tab }) {
  const columns = columnsOf(tab)
  const filtered = tab !== "source"
  const search = <SearchField disabled value="" onValueChange={() => {}} label={t("server.searchLabel")} placeholder={t("search.placeholder")} className={filtered ? FILTER_SEARCH : COUNT_SEARCH} />
  const frame = (
    <>
      {filtered ? <FilterLine search={search} fields={[]} /> : <Toolbar>{search}</Toolbar>}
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
 * worked and listed none is the empty block with what fills it: Refresh, or a pasted source's Add server. */
function NoServers({ source, refresh: r, add }: { source: SourceView; refresh: Refreshing | null; add: ReactNode }) {
  if (r?.run.kind === "first") {
    const columns = columnsOf("source")
    return <ServerTable columns={columns} header={(col) => headerOf(col, [])}><PendingRows columns={columns} count={2} /></ServerTable>
  }
  const block = r?.run.kind === "running" && r.run.by === "block"
  const refreshButton = r && <BusyButton variant="outline" icon={<RefreshCwIcon />} busy={r.run.kind !== "idle"} spinning={block} onClick={() => r.go("block")}>{t("refresh.label")}</BusyButton>
  if (r && isExpired(source, r.now)) {
    const { profileUrl, supportUrl } = r.remote.provider
    const link = (href: string, label: string, Icon: typeof UserIcon) => (
      <Button asChild variant="outline"><ExternalLink href={href}><Icon />{label}</ExternalLink></Button>
    )
    return (
      <EmptyState icon={<EntityIcon kind="all" />} title={t("servers.renewSubscription")} className="flex-row flex-wrap justify-center">
        {refreshButton}
        {profileUrl && link(profileUrl, t("source.account"), UserIcon)}
        {supportUrl && link(supportUrl, t("source.support"), LifeBuoyIcon)}
      </EmptyState>
    )
  }
  if (r?.refresh.failing) {
    return (
      <EmptyState>
        <span className="flex w-64 max-w-full flex-col items-center gap-3 [&>div:last-child]:w-full [&>div:last-child]:justify-center">
          <RefreshFailure r={r} way="block" tone={null} />
        </span>
      </EmptyState>
    )
  }
  return (
    <EmptyState icon={<EntityIcon kind="all" />} title={t("common.noServers")}>
      {refreshButton || add}
    </EmptyState>
  )
}

/** What fixes a source's skipped entries: the provider's support, when it sends one, or pasting the fixed links with Add servers,
 * which keeps the servers already there. Replacing them all is the source's Settings alone. */
const skippedFix = ({ origin }: SourceView, addServers: () => void): SkippedFix | null =>
  origin.kind === "manual" ? { kind: "add", open: addServers } : origin.provider.supportUrl ? { kind: "support", href: origin.provider.supportUrl } : null

/** A source's tab: its heading, then its servers, or what stands in their place. Its heading and that place share one refresh. A
 * source that lists none keeps its 0 servers, dotted for the entries it skipped, above that place, since they say why. Its Delete's dialog is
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
  const adding = useServerAdding(here.source)
  const add = here.source.origin.kind === "manual" ? adding.button : null
  const fix = skippedFix(here.source, adding.open)
  return (
    <>
    <SourceDetails sub={here.source}
      heading={(name, openSettings, held) => (
        <SourceHeading source={here.source} servers={read ? here.members : null} refresh={r} name={name} openSettings={openSettings} onDelete={() => setDeleting(true)} deleteWaits={held}
          usage={<UsedBy labelled uses={poolUses(exit, view, index)} />} />
      )}
      below={(
        <div className="flex flex-col gap-3 border-t pt-4">
          {read && servers.length === 0 ? (
            <>
              {skipped.length > 0 && <Toolbar><span className="ml-auto"><SkippedCount count={counted(0, "server")} entries={skipped} withConfig fix={fix} /></span></Toolbar>}
              <NoServers source={here.source} refresh={r} add={add} />
            </>
          )
            : <SourceServers here={here} servers={servers} list={list} view={view} fix={fix} add={add} />}
        </div>
      )} />
    {adding.dialog}
    {deleting && <DeleteDialog doomed={{ kind: "source", source: here.source }} view={view} servers={index} list={list} onClose={() => setDeleting(false)} />}
    </>
  )
}

/** A group's servers under its heading, every one its sources list, each with its box, under the rule's filters. */
function GroupServers({ shown, all, list, view, here }: { shown: GroupShown; all: ServerView[]; list: Read<unknown>; view: View; here?: Exitable }) {
  const { placed } = shown
  const order = useMemo<Order>(() => ({ kind: "group", order: placed.order, placed: (s) => placed.has(s.id) }), [placed])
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

/** A tab with no draft of its own, whose dialogs hold one: a source's Settings, its Add servers, or a pasted server's Edit from its
 * details. A leave of the page while one is unsaved asks first, as a group's tab asks for its rule's edits. */
function DialogsHeld({ children }: { children: ReactNode }) {
  const { blocker, asks, drafts } = useLeaveBlocker({})
  return (
    <DialogDrafts.Provider value={drafts}>
      {children}
      <LeaveDialog open={asks} blocker={blocker} back={() => null} onDiscard={() => {}} />
    </DialogDrafts.Provider>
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
            const addSource = <Button onClick={add}><PlusIcon />{t("source.addTitle")}</Button>
            if (rows.length === 0) return <EmptyState icon={<EntityIcon kind="remote" />} title={t("servers.noSources")}>{addSource}</EmptyState>
            if (list.state === "read" && all.length === 0) return <EmptyState icon={<EntityIcon kind="all" />} title={t("common.noServers")}>{addSource}</EmptyState>
            return <DialogsHeld><AllServers servers={all} list={list} view={data} index={index} /></DialogsHeld>
          }
          if (selected.kind === "source") return <DialogsHeld key={selected.id}><SourceTab here={selected} all={all} list={list} index={index} view={data} /></DialogsHeld>
          return <GroupTab key={selected.id} here={selected} all={all} list={list} index={index} view={data} naming={naming} onNamed={() => navigate(pathname, { replace: true, state: null })} />
        }}
      </Loaded>
    </div>
  )
}
