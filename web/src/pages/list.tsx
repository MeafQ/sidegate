/* A list's own page, at /rulesets/:id: its name, renamed in place at once, and Delete; its trouble with the press that fixes it; what it
 * holds beside where it comes from and what uses it. It reads and acts: what it edits opens in a dialog, so it holds no draft.
 *
 * Slots: [name ✎ · kind and size · Delete]; the trouble banner [words · what it touches · fix]; from 40rem of the page's width two
 * columns: what it holds by kind | Source card, Used by card.
 * Variant predicate: pasted text holds its entries and Edit; a single feed its counts; a `.dat` bundle its tags, searched, from its
 * catalog; a profile its actions and cells, and Create route from profile. Pasted text's Source card says when it was edited.
 * Worst-case fit: one column under 40rem, the side cards under what it holds; a long name wraps to two lines; tag names truncate. */
import { useEffect, useMemo, useRef, useState } from "react"
import { Link, useNavigate, useParams } from "react-router"
import { PencilIcon, RefreshCwIcon, RotateCcwIcon, Settings2Icon, SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { LinkWords, TextLink } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { DeleteDialog } from "@/components/delete-dialog"
import { EditTextDialog, FeedSettingsDialog, useListDialogs, useListRefresh, useListRename, useListText } from "@/components/list-dialogs"
import { Address, Flag, openingAt, RouteLinks, TroubleBanner, type RouteUse } from "@/components/list-parts"
import { NameEdit } from "@/components/name-edit"
import { Loaded, NoMatch, ReadFailed, useRead } from "@/components/page"
import { SearchField } from "@/components/search-field"
import { NotFound } from "@/components/slot-board"
import { DeleteButton } from "@/components/source-heading"
import { Quiet, Toned } from "@/components/status"
import { actions } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, counted, span } from "@/lib/format"
import { ACTION_WORDS, actionOrder, countWords, firstReadRuns, freshness, holdsWords, kindWords, listNameTaken, listTrouble, nameTooLong, orderWords, refreshTroubled, refUses, usesByRoute } from "@/lib/lists"
import { catalogRead, serversRead, stateRead, useServerIndex } from "@/lib/queries"
import { MAX_NAME_LENGTH, type CatalogTag, type FeedView, type MatchSourceView, type View } from "@/lib/schema"
import { fromProfileAt, LISTS } from "@/lib/slots"
import { NAME_IN_USE, NAME_TOO_LONG } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/* ───── what it holds ───── */

/** A missing tag's count as last read: "cached" under it in a narrow column, after it from 40rem. */
const Cached = ({ words }: { words: string }) => (
  <Quiet className="inline-flex flex-col items-end leading-tight @row/main:flex-row @row/main:gap-1">
    <span>{words}</span><span className="text-[10px] @row/main:text-xs"><span className="hidden @row/main:inline">· </span>cached</span>
  </Quiet>
)

const PREVIEW_LINES = 12

/** Pasted text's entries as stored: its first lines, the rest counted, and Edit. */
function Entries({ list, onEdit }: { list: MatchSourceView; onEdit: () => void }) {
  const { text, failed } = useListText(list)
  const lines = text?.text.split("\n").filter((l) => l.trim() !== "") ?? []
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-xs">Entries</CardTitle>
        <CardAction><Button variant="outline" onClick={onEdit}><PencilIcon />Edit entries</Button></CardAction>
      </CardHeader>
      <CardContent>
        {failed ? <ReadFailed {...failed} place="row" />
          : text === undefined ? <span role="status" aria-label="Loading entries…"><Skeleton className="h-24 w-full rounded-md" /></span>
          : lines.length === 0 ? <Quiet>No entries</Quiet> : (
            <div data-slot="entries-preview" className="bg-muted/40 flex flex-col gap-0.5 rounded-md px-2.5 py-2 font-mono text-xs/relaxed">
              <pre aria-label="Entries" className="max-h-72 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{lines.slice(0, PREVIEW_LINES).join("\n")}</pre>
              {lines.length > PREVIEW_LINES && <Quiet className="font-sans text-[11px]">{counted(lines.length - PREVIEW_LINES, "more line")}</Quiet>}
            </div>
          )}
      </CardContent>
    </Card>
  )
}

/** A single feed's counts. */
function Counts({ list }: { list: MatchSourceView }) {
  const whole = list.slices.find((s) => s.slice === "")
  const facts: [string, number | null][] = [["Domains", whole?.domains ?? null], ["IPv4 / CIDR", whole?.ips ?? null], ["Skipped", whole?.skipped ?? null]]
  return (
    <Card size="sm">
      <CardHeader><CardTitle className="text-xs">Matches</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-2">
        <dl className="grid grid-cols-3 gap-2">
          {facts.map(([name, n]) => (
            <div key={name} className="flex min-w-0 flex-col">
              <dt className="text-muted-foreground truncate text-[11px]">{name}</dt>
              <dd className="text-sm font-medium tabular-nums">{n === null ? "—" : n.toLocaleString("en-US")}</dd>
            </div>
          ))}
        </dl>
        <Quiet className="text-[11px]">Domains match TCP only (UDP 443 blocked) · IPv4 matches TCP &amp; UDP</Quiet>
      </CardContent>
    </Card>
  )
}

/** The most tags the table draws at once: a search narrows a bundle of thousands. */
const SHOWN_TAGS = 200

/** Missing first, then those a rule loaded, then the rest, each by name. */
const tagRank = (t: CatalogTag) => (t.failure !== null ? 0 : t.loaded ? 1 : 2)

/** A `.dat` bundle's tags from its catalog, searched, each with its entries and the rules that refer to it. */
function Tags({ list, view }: { list: FeedView; view: View }) {
  const catalog = useRead(catalogRead(list.id, list.revision))
  const [search, setSearch] = useState("")
  const tags = useMemo(() => (catalog.state === "read" ? catalog.data.tags.toSorted((a, b) => tagRank(a) - tagRank(b) || a.name.localeCompare(b.name)) : []), [catalog])
  const text = search.trim().toLowerCase()
  const found = tags.filter((t) => t.name.toLowerCase().includes(text))
  const shown = found.slice(0, SHOWN_TAGS)
  /* A tag the catalog no longer has stays a row, so the count says the live tags and the missing ones apart. */
  const live = catalog.state === "read" ? tags.filter((t) => t.failure === null).length : list.holds.kind === "geodat" ? list.holds.tags : 0
  const missing = catalog.state === "read" ? tags.length - live : 0
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <SearchField value={search} onValueChange={setSearch} label="Search tags" placeholder="Search tags…" className="w-full max-w-xl min-w-0 flex-1" />
        <Quiet className="shrink-0 tabular-nums">{text === "" ? `${counted(live, "tag")}${missing > 0 ? ` · ${missing.toLocaleString("en-US")} missing` : ""}` : `${found.length.toLocaleString("en-US")} of ${counted(tags.length, "tag")}`}</Quiet>
      </div>
      {catalog.state === "failed" ? <ReadFailed {...catalog} place="row" />
        : catalog.state === "waiting" ? <span role="status" aria-label="Loading tags…"><Skeleton className="h-48 w-full rounded-lg" /></span>
        : shown.length === 0 ? (
          <div className="flex min-h-10 items-center rounded-lg border px-3">{text === "" ? <Quiet>No tags</Quiet> : <NoMatch onClear={() => setSearch("")} />}</div>
        ) : (
          <div className="overflow-hidden rounded-lg border">
            <Table className="table-fixed">
              <colgroup><col /><col className="w-20 @row/main:w-28" /><col className="w-[34%] @row/main:w-[38%]" /></colgroup>
              <TableHeader><TableRow><TableHead>Tag</TableHead><TableHead className="text-right">Entries</TableHead><TableHead>Used by</TableHead></TableRow></TableHeader>
              <TableBody>
                {shown.map((t) => (
                  <TableRow key={t.name} data-tag={t.name}>
                    <TableCell>
                      <span className="flex min-w-0 items-center gap-2">
                        <span className={cn("truncate font-mono", t.failure !== null && "text-destructive")} title={t.name}>{t.name}</span>
                        {t.failure === "missing_tag" && <Flag>Missing</Flag>}
                      </span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{t.failure !== "missing_tag" ? countWords(t) : t.domains + t.ips > 0 ? <Cached words={countWords(t)} /> : <Quiet>—</Quiet>}</TableCell>
                    <TableCell className="overflow-hidden whitespace-normal"><RouteLinks uses={refUses({ source: list.id, slice: t.name }, view.routes)} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      {found.length > SHOWN_TAGS && <Quiet className="text-[11px]">Showing {SHOWN_TAGS} of {found.length.toLocaleString("en-US")} · search to narrow</Quiet>}
    </div>
  )
}

/** A profile's actions in the order they match, each with its cells, the rules that refer to it, and Create route from profile. */
function Profile({ list, view }: { list: FeedView; view: View }) {
  const navigate = useNavigate()
  if (list.holds.kind !== "profile") return null
  const { order, defaultExit } = list.holds
  const actions = actionOrder(order).filter((a) => list.slices.some((s) => s.slice.startsWith(`${a}:`)))
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-xs">Actions</CardTitle>
        <CardAction>
          <Button variant="outline" disabled={actions.length === 0} onClick={() => void navigate(fromProfileAt(list.id), { state: { inApp: true } })}><SplitIcon />Create route from profile</Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="text-muted-foreground">Order</dt><dd>{orderWords(order)}</dd>
          <dt className="text-muted-foreground">Everything else</dt><dd>{ACTION_WORDS[defaultExit]}</dd>
        </dl>
        {actions.length === 0 ? <Quiet>No cells yet</Quiet> : (
          <div className="overflow-hidden rounded-lg border">
            <Table className="table-fixed">
              <colgroup><col /><col className="w-24" /><col className="w-24" /><col className="w-[34%]" /></colgroup>
              <TableHeader><TableRow><TableHead>Action / cell</TableHead><TableHead className="text-right">Domains</TableHead><TableHead className="text-right">IPs</TableHead><TableHead>Used by</TableHead></TableRow></TableHeader>
              <TableBody>
                {actions.flatMap((action) => {
                  const cells = list.slices.filter((s) => s.slice.startsWith(`${action}:`))
                  const sum = (k: "domains" | "ips") => cells.reduce((n, c) => n + c[k], 0).toLocaleString("en-US")
                  return [
                    <TableRow key={action} data-slice={action}>
                      <TableCell className="font-medium">{ACTION_WORDS[action]}</TableCell>
                      <TableCell className="text-right tabular-nums">{sum("domains")}</TableCell>
                      <TableCell className="text-right tabular-nums">{sum("ips")}</TableCell>
                      <TableCell className="whitespace-normal"><RouteLinks uses={refUses({ source: list.id, slice: action }, view.routes)} /></TableCell>
                    </TableRow>,
                    ...cells.map((c) => (
                      <TableRow key={c.slice} data-slice={c.slice}>
                        <TableCell className="pl-7">
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="text-muted-foreground font-mono">{c.slice}</span>
                            {c.failure === "missing_upstream" && <Flag>Removed upstream</Flag>}
                          </span>
                        </TableCell>
                        <TableCell className="text-muted-foreground text-right tabular-nums">{c.domains.toLocaleString("en-US")}</TableCell>
                        <TableCell className="text-muted-foreground text-right tabular-nums">{c.ips.toLocaleString("en-US")}</TableCell>
                        <TableCell className="whitespace-normal"><RouteLinks uses={refUses({ source: list.id, slice: c.slice }, view.routes)} /></TableCell>
                      </TableRow>
                    )),
                  ]
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/* ───── where it comes from, and what uses it ───── */

function SourceCard({ list, onSettings }: { list: MatchSourceView; onSettings: () => void }) {
  const now = useNow()
  if (list.kind === "manual") {
    return (
      <Card size="sm">
        <CardHeader>
          <CardTitle className="text-xs">Source</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-2 gap-y-0.5">
            <dt className="text-muted-foreground">Kind</dt><dd>Pasted text</dd>
            <dt className="text-muted-foreground">Edited</dt><dd>{freshness(list, now).replace(/^Edited /, "")}</dd>
            <dt className="text-muted-foreground">Size</dt><dd className="tabular-nums">{holdsWords(list)}</dd>
          </dl>
        </CardContent>
      </Card>
    )
  }
  return <FeedCard feed={list} onSettings={onSettings} />
}

function FeedCard({ feed, onSettings }: { feed: FeedView; onSettings: () => void }) {
  const now = useNow()
  const refresh = useListRefresh(feed)
  const { checkedAt, outcome } = feed.fetch
  const due = Date.parse(feed.dueAt) - now
  return (
    <Card size="sm" data-slot="source-card">
      <CardHeader>
        <CardTitle className="text-xs">Source</CardTitle>
        <CardAction className="flex items-center gap-2">
          <BusyButton variant="outline" icon={<RefreshCwIcon />} busy={refresh.running} disabled={firstReadRuns(feed)} onClick={refresh.go}>Refresh</BusyButton>
          <Button variant="outline" onClick={onSettings}><Settings2Icon />Settings</Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-2 gap-y-0.5">
          <dt className="text-muted-foreground">URL</dt><dd className="min-w-0"><Address feed={feed} /></dd>
          <dt className="text-muted-foreground">Refreshed</dt>
          <dd>{checkedAt === null ? "Never" : ago(checkedAt, now)}{checkedAt !== null && <> · {refreshTroubled(feed) || outcome === "failed" ? <Toned tone="warn">Failed</Toned> : outcome === "partial" ? <Toned tone="warn">Partial</Toned> : <span className="text-success">OK</span>}</>}</dd>
          <dt className="text-muted-foreground">Next</dt>
          <dd>{feed.paused ? "Auto-refresh off" : due <= 0 ? "due now" : `in ${span(due)}`}</dd>
          <dt className="text-muted-foreground">Size</dt><dd className="tabular-nums">{holdsWords(feed)}</dd>
        </dl>
      </CardContent>
    </Card>
  )
}

function UsedByCard({ list, view }: { list: MatchSourceView; view: View }) {
  const uses = usesByRoute(list.usedBy, view.routes)
  const troubled = new Set(list.slices.filter((s) => s.failure !== null).map((s) => s.slice))
  return (
    <Card size="sm" data-slot="used-by">
      <CardHeader><CardTitle className="text-xs">Used by</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-1">
        {uses.length === 0 ? <Quiet>No route uses it</Quiet> : uses.map((use) => {
          const { route, rules } = use
          const broken = route.rules.filter((r, i) => rules.includes(i + 1) && r.refs.some((x) => x.source === list.id && troubled.has(x.slice))).length
          /* Each row 40px over a 4px gap, so a link's 44px hit area never reaches the next row's. */
          return (
            <div key={route.id} className="flex min-h-10 min-w-0 items-center gap-2 py-1">
              <SplitIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
              <TextLink asChild className="min-w-0"><Link to={openingAt(use)} title={route.name}><LinkWords className="truncate">{route.name}</LinkWords></Link></TextLink>
              {broken > 0 && <Flag className="ml-auto">{broken} missing</Flag>}
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

/* ───── the page ───── */

/** A list's trouble and the press that fixes it: a failing feed's Retry now and Settings; a missing tag or a cell removed upstream,
 * the route rule that refers to it; pasted text with nothing in it, Edit. */
function Trouble({ list, view, onSettings, onEdit }: { list: MatchSourceView; view: View; onSettings: () => void; onEdit: () => void }) {
  const trouble = listTrouble(list)
  if (trouble === null) return null
  if (trouble.kind === "missing" || trouble.kind === "removed") {
    /* One use a route: its rules of every troubled slice together, each route with its own Open. */
    const byRoute = new Map<string, RouteUse>()
    for (const u of trouble.slices.flatMap((slice) => refUses({ source: list.id, slice }, view.routes))) {
      const had = byRoute.get(u.route.id)?.rules ?? []
      byRoute.set(u.route.id, { route: u.route, rules: [...new Set([...had, ...u.rules])].toSorted((x, y) => x - y) })
    }
    const uses = [...byRoute.values()]
    return (
      <TroubleBanner tone={trouble.tone} words={trouble.words}
        fix={uses.length > 0 && uses.map((u) => (
          <TextLink key={u.route.id} asChild className="max-w-44"><Link to={openingAt(u)} title={`Open ${u.route.name}`}><LinkWords className="min-w-0 truncate">Open {u.route.name} →</LinkWords></Link></TextLink>
        ))}>
        {uses.length > 0 ? <>Used by {uses.map((u) => u.route.name).join(" · ")}</> : list.kind === "feed" && list.fetch.missingTags.length > 0 ? "Its cells keep what was read before" : "No route uses it"}
      </TroubleBanner>
    )
  }
  if (trouble.kind === "failing" && list.kind === "feed") return <FailingBanner feed={list} words={trouble.words} tone={trouble.tone} onSettings={onSettings} />
  return (
    <TroubleBanner tone={trouble.tone} words={trouble.words} fix={list.kind === "manual"
      ? <Button variant="outline" onClick={onEdit}><PencilIcon />Edit entries</Button>
      : <Button variant="outline" onClick={onSettings}><Settings2Icon />Settings</Button>}>
      It matches nothing
    </TroubleBanner>
  )
}

function FailingBanner({ feed, words, tone, onSettings }: { feed: FeedView; words: string; tone: "warn" | "bad"; onSettings: () => void }) {
  const now = useNow()
  const refresh = useListRefresh(feed)
  const kept = feed.fetch.updatedAt
  return (
    <TroubleBanner tone={tone} words={`Refresh failing: ${words}`}
      fix={<>
        <BusyButton variant="outline" icon={<RotateCcwIcon />} busy={refresh.running} onClick={refresh.go}>Retry now</BusyButton>
        <Button variant="ghost" onClick={onSettings}><Settings2Icon />Settings</Button>
      </>}>
      {kept === null ? "Nothing read yet" : `Matching what it read ${ago(kept, now)}`}
    </TroubleBanner>
  )
}

function ListBody({ list, view }: { list: MatchSourceView; view: View }) {
  const servers = useServerIndex()
  const serverList = useRead(serversRead)
  const rename = useListRename(list)
  const dialogs = useListDialogs()
  const openSettings = () => dialogs.open("settings", list.id)
  const openText = () => dialogs.open("text", list.id)
  const geodat = list.kind === "feed" && list.holds.kind === "geodat"
  const facts = [kindWords(list), list.kind === "feed" && list.holds.kind === "geodat" ? counted(list.holds.tags, "tag") : holdsWords(list)].join(" · ")
  return (
    <div className="flex min-w-0 flex-col gap-4" data-control={list.kind === "feed" ? `${actions.list(list.id).control} ${actions.refreshList(list.id).control}` : actions.list(list.id).control}>
      <div data-slot="list-heading" className="group/heading flex min-h-7 min-w-0 items-start justify-between gap-2">
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span className={cn("min-w-0 max-w-[min(100%,24rem)]", geodat && "font-mono")}>
            <NameEdit lines={2} maxLength={MAX_NAME_LENGTH} shown={rename.shown} pending={rename.pending} waits={rename.waits} refusal={rename.refusal}
              refuse={(text) => (nameTooLong(text) ? NAME_TOO_LONG : listNameTaken(text, view.lists, list.id) ? NAME_IN_USE : null)} onOpenChange={rename.onOpenChange} onCommit={rename.onCommit} />
          </span>
          <Quiet className="group-has-[[data-editing]]/heading:hidden">{facts}</Quiet>
        </span>
        <span className="shrink-0 group-has-[[data-editing]]/heading:hidden"><DeleteButton name={list.name} disabled={rename.waits} onDelete={() => dialogs.open("delete", list.id)} /></span>
      </div>
      <Trouble list={list} view={view} onSettings={openSettings} onEdit={openText} />
      <div className="flex min-w-0 flex-col gap-4 @row/main:grid @row/main:grid-cols-[minmax(0,1fr)_20rem] @row/main:items-start">
        <div className="flex min-w-0 flex-col gap-2">
          {list.kind === "manual" ? <Entries list={list} onEdit={openText} />
            : list.holds.kind === "geodat" ? <Tags list={list} view={view} />
            : list.holds.kind === "profile" ? <Profile list={list} view={view} />
            : <Counts list={list} />}
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <SourceCard list={list} onSettings={openSettings} />
          <UsedByCard list={list} view={view} />
        </div>
      </div>
      {dialogs.drawn?.kind === "text" && <EditTextDialog list={list} onClose={dialogs.close} />}
      {dialogs.drawn?.kind === "settings" && list.kind === "feed" && <FeedSettingsDialog feed={list} onClose={dialogs.close} />}
      {dialogs.drawn?.kind === "delete" && <DeleteDialog doomed={{ kind: "list", list }} view={view} servers={servers} list={serverList} onClose={dialogs.close} />}
    </div>
  )
}

const ListWaiting = () => (
  <div className="flex flex-col gap-4" aria-busy aria-label="Loading list…">
    <Skeleton className="h-7 w-48 rounded-md" />
    <div className="flex flex-col gap-4 @row/main:grid @row/main:grid-cols-[minmax(0,1fr)_20rem]">
      <Skeleton className="h-48 w-full rounded-lg" />
      <Skeleton className="h-32 w-full rounded-lg" />
    </div>
  </div>
)

function ListAt({ view }: { view: View }) {
  const { id } = useParams()
  const navigate = useNavigate()
  const list = view.lists.find((l) => l.id === id)
  /* A list that leaves the view, deleted from here or elsewhere, leaves for Rulesets. What the page last showed says which, so an
   * address that never had one is Not found. */
  const [showed, setShowed] = useState<string | null>(null)
  if (list && showed !== list.id) setShowed(list.id)
  const gone = !list && showed === id
  const left = useRef(false)
  useEffect(() => {
    if (!gone || left.current) return
    left.current = true
    void navigate(LISTS, { replace: true })
  }, [gone, navigate])
  if (!list) return gone ? null : <NotFound />
  return <ListBody key={list.id} list={list} view={view} />
}

/** A list's own page, at /rulesets/:id. */
export function ListPage() {
  return <Loaded query={stateRead} skeleton={<ListWaiting />}>{(view) => <ListAt view={view} />}</Loaded>
}
