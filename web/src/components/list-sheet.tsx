/* A bundle's or a profile's contents, in a Sheet on the right over Rulesets: Rulesets' table inspector. It reads and acts: Refresh at
 * once, Settings in its dialog over it, so it holds no draft.
 *
 * Slots: the header [kind icon · name · ×] [kind · size · freshness] [Refresh · Settings] [address · next refresh]; the body: the
 * trouble banner with the press that fixes it, then a bundle's tags [search · count] [Tag | Entries | Used by], or a profile's
 * [Create route from profile] [Order · Everything else] and its actions, each with its cells a line.
 * Variant predicate: a bundle searches its tags from its catalog, missing ones first; a destination test pins the tags that hold it at
 * the top, tinted, and a text search that found tags opens with it in the tag search. A profile tints the cells that hold the
 * destination.
 * Worst-case fit: the full width under 32rem, 32rem from there; the header's name truncates short of ×; a tag's Missing wraps under its
 * name, a missing tag's cached count under its count; a cell's count wraps under its name, never into it. */
import { useMemo, useRef, useState, type Ref } from "react"
import { Link, useNavigate } from "react-router"
import { RefreshCwIcon, RotateCcwIcon, Settings2Icon, SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { LinkWords, TextLink } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { useListRefresh } from "@/components/list-dialogs"
import { Address, Flag, KindIcon, openingAt, RouteLinks, TroubleBanner, type FoundSlice, type RouteUse } from "@/components/list-parts"
import { NoMatch, ReadFailed, useRead } from "@/components/page"
import { SearchField } from "@/components/search-field"
import { Quiet } from "@/components/status"
import { useNow } from "@/lib/clock"
import { ago, span } from "@/lib/format"
import { ACTION_WORDS, actionOrder, countWords, firstReadRuns, freshness, kindWords, listTrouble, orderWords, refUses } from "@/lib/lists"
import { catalogRead } from "@/lib/queries"
import type { CatalogTag, FeedView, MatchSourceView, SliceView, View } from "@/lib/schema"
import { fingerPointer, focusBack } from "@/lib/focus"
import { fromProfileAt } from "@/lib/slots"
import { cn } from "@/lib/utils"

const n = (count: number) => count.toLocaleString("en-US")
const many = (count: number, one: string) => `${n(count)} ${count === 1 ? one : `${one}s`}`

/** Whether a list is one Rulesets inspects in its Sheet: a bundle of tags or a profile's cells. */
export const inspectable = (list: MatchSourceView): list is FeedView & { holds: { kind: "geodat" | "profile" } } => list.kind === "feed" && list.holds.kind !== "single"

/** "33 tags", "4 cells": what the inspector holds, as its row's chip says it. */
export function sliceCount(feed: FeedView): string {
  return feed.holds.kind === "geodat" ? many(feed.holds.tags, "tag") : many(feed.slices.length, "cell")
}

/** A destination test's hit in the inspector: the brand's tint, as its row's. */
const HIT = "data-[hit]:bg-[color-mix(in_oklab,var(--brand)_8%,transparent)]"

/* ───── a bundle's tags ───── */

/** The most tags the table draws at once: a search narrows a bundle of thousands. */
const SHOWN_TAGS = 200

/** The slices a destination test found, each with whether a winning rule takes the destination through it. */
type Hit = ReadonlyMap<string, boolean>

/** The destination's tags first, those a winning rule takes it through before the rest; then missing ones, then those a rule loaded,
 * then the rest, each by name. */
const tagRank = (t: CatalogTag, hit: Hit) => (hit.has(t.name) ? (hit.get(t.name) ? 0 : 1) : t.failure !== null ? 2 : t.loaded ? 3 : 4)

/** A destination test's caption over what it tinted. */
function TestNote({ host, children }: { host: string; children: string }) {
  return <p data-slot="sheet-test-note" className="text-muted-foreground text-xs">{children} <span className="font-mono">{host}</span></p>
}

function Tags({ list, view, query, hit, testedHost, searchRef }: { list: FeedView; view: View; query: string; hit: Hit; testedHost: string | null; searchRef: Ref<HTMLElement> }) {
  const catalog = useRead(catalogRead(list.id, list.revision))
  const [search, setSearch] = useState(query)
  const tags = useMemo(() => (catalog.state === "read" ? catalog.data.tags.toSorted((a, b) => tagRank(a, hit) - tagRank(b, hit) || a.name.localeCompare(b.name)) : []), [catalog, hit])
  const text = search.trim().toLowerCase()
  const found = tags.filter((t) => t.name.toLowerCase().includes(text))
  const shown = found.slice(0, SHOWN_TAGS)
  /* A tag the catalog no longer has stays a row, so the count says the live tags and the missing ones apart. */
  const live = catalog.state === "read" ? tags.filter((t) => t.failure === null).length : list.holds.kind === "geodat" ? list.holds.tags : 0
  const missing = catalog.state === "read" ? tags.length - live : 0
  return (
    <div data-slot="tags" className="flex min-w-0 flex-col gap-2">
      {testedHost !== null && hit.size > 0 && <TestNote host={testedHost}>Pinned matches for</TestNote>}
      <div className="flex min-w-0 items-center gap-2">
        <SearchField ref={searchRef} value={search} onValueChange={setSearch} label="Search tags" placeholder="Search tags…" className="min-w-0 flex-1" />
        <Quiet className="shrink-0 tabular-nums">{text === "" ? `${many(live, "tag")}${missing > 0 ? ` · ${n(missing)} missing` : ""}` : `${n(found.length)} of ${many(tags.length, "tag")}`}</Quiet>
      </div>
      {catalog.state === "failed" ? <ReadFailed {...catalog} place="row" />
        : catalog.state === "waiting" ? <span role="status" aria-label="Loading tags…"><Skeleton className="h-48 w-full rounded-lg" /></span>
        : shown.length === 0 ? (
          <div className="flex min-h-10 items-center rounded-lg border px-3">{text === "" ? <Quiet>No tags</Quiet> : <NoMatch onClear={() => setSearch("")} />}</div>
        ) : (
          <div className="overflow-hidden rounded-lg border">
            <Table className="table-fixed">
              <colgroup><col /><col className="w-20" /><col className="w-[32%]" /></colgroup>
              <TableHeader><TableRow><TableHead>Tag</TableHead><TableHead className="text-right">Entries</TableHead><TableHead>Used by</TableHead></TableRow></TableHeader>
              <TableBody>
                {shown.map((t) => (
                  <TableRow key={t.name} data-tag={t.name} data-hit={hit.has(t.name) || undefined} className={HIT}>
                    <TableCell className="whitespace-normal">
                      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className={cn("min-w-0 truncate font-mono", t.failure !== null && "text-destructive")} title={t.name}>{t.name}</span>
                        {t.failure === "missing_tag" && <Flag>Missing</Flag>}
                      </span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {t.failure !== "missing_tag" ? countWords(t)
                        : t.domains + t.ips > 0 ? <Quiet className="inline-flex flex-col items-end leading-tight"><span>{countWords(t)}</span><span className="text-[10px]">cached</span></Quiet>
                        : <Quiet>—</Quiet>}
                    </TableCell>
                    <TableCell className="overflow-hidden whitespace-normal"><RouteLinks uses={refUses({ source: list.id, slice: t.name }, view.routes)} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      {found.length > SHOWN_TAGS && <Quiet className="text-[11px]">Showing {SHOWN_TAGS} of {n(found.length)} · search to narrow</Quiet>}
    </div>
  )
}

/* ───── a profile's actions and cells ───── */

/** "743 domains", "36,912 IPs", "12 domains · 3 IPs", "0": a cell's entries in their own units. */
function cellWords({ domains, ips }: Pick<SliceView, "domains" | "ips">): string {
  if (domains === 0 && ips === 0) return "0"
  const words = [domains > 0 && many(domains, "domain"), ips > 0 && `${n(ips)} ${ips === 1 ? "IP" : "IPs"}`].filter(Boolean)
  return words.join(" · ")
}

/** The rules that refer to one cell itself, apart from those of its action. */
function cellUses(list: FeedView, slice: string, routes: View["routes"]): RouteUse[] {
  return routes.flatMap((route) => {
    const rules = route.rules.flatMap((r, i) => (r.refs.some((x) => x.source === list.id && x.slice === slice) ? [i + 1] : []))
    return rules.length > 0 ? [{ route, rules }] : []
  })
}

function Profile({ list, view, hit, testedHost }: { list: FeedView; view: View; hit: Hit; testedHost: string | null }) {
  const navigate = useNavigate()
  if (list.holds.kind !== "profile") return null
  const { order, defaultExit } = list.holds
  const actions = actionOrder(order).filter((a) => list.slices.some((s) => s.slice.startsWith(`${a}:`)))
  return (
    <div data-slot="profile" className="flex min-w-0 flex-col gap-3">
      <Button variant="outline" className="w-fit" disabled={actions.length === 0} onClick={() => void navigate(fromProfileAt(list.id), { state: { inApp: true } })}><SplitIcon />Create route from profile</Button>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">Order</dt><dd>{orderWords(order)}</dd>
        <dt className="text-muted-foreground">Everything else</dt><dd>{ACTION_WORDS[defaultExit]}</dd>
      </dl>
      {testedHost !== null && hit.size > 0 && <TestNote host={testedHost}>Matches</TestNote>}
      {actions.length === 0 ? <Quiet>No cells yet</Quiet> : (
        <div className="divide-y overflow-hidden rounded-lg border">
          {actions.map((action) => {
            const uses = refUses({ source: list.id, slice: action }, view.routes)
            return (
              <div key={action} data-slice={action} className="flex min-w-0 flex-col gap-1.5 px-3 py-2.5">
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <span className="font-semibold">{ACTION_WORDS[action]}</span>
                  {uses.length > 0 ? <span className="inline-flex min-w-0 items-baseline gap-1.5"><Quiet className="shrink-0">Used by</Quiet><RouteLinks uses={uses} /></span> : <Quiet>Unused</Quiet>}
                </div>
                {list.slices.filter((s) => s.slice.startsWith(`${action}:`)).map((c) => {
                  const own = cellUses(list, c.slice, view.routes)
                  return (
                    <div key={c.slice} data-slice={c.slice} data-hit={hit.has(c.slice) || undefined} className={cn("-mx-1.5 flex min-w-0 flex-col gap-1 rounded-sm px-1.5", HIT)}>
                      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="text-muted-foreground min-w-0 truncate font-mono">{c.slice}</span>
                          {c.failure === "missing_upstream" && <Flag>Removed upstream</Flag>}
                        </span>
                        <span className="shrink-0 tabular-nums">{cellWords(c)}</span>
                      </div>
                      {own.length > 0 && <span className="inline-flex min-w-0 items-baseline gap-1.5 pl-3"><Quiet className="shrink-0">Used by</Quiet><RouteLinks uses={own} /></span>}
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/* ───── its trouble ───── */

/** A list's trouble and the press that fixes it: a failing feed's Retry now and Settings; a missing tag or a cell removed upstream,
 * the route rule that refers to it; a feed that holds nothing, Settings. */
function Trouble({ list, view, onSettings }: { list: FeedView; view: View; onSettings: () => void }) {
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
        {uses.length > 0 ? <>Used by {uses.map((u) => u.route.name).join(" · ")}</> : list.fetch.missingTags.length > 0 ? "Its cells keep what was read before" : "No route uses it"}
      </TroubleBanner>
    )
  }
  if (trouble.kind === "failing") return <FailingBanner feed={list} words={trouble.words} tone={trouble.tone} onSettings={onSettings} />
  return (
    <TroubleBanner tone={trouble.tone} words={trouble.words} fix={<Button variant="outline" onClick={onSettings}><Settings2Icon />Settings</Button>}>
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

/* ───── the Sheet ───── */

function Header({ feed, onSettings }: { feed: FeedView; onSettings: () => void }) {
  const now = useNow()
  const refresh = useListRefresh(feed)
  const due = Date.parse(feed.dueAt) - now
  return (
    <SheetHeader className="gap-2 border-b p-4">
      <div className="flex min-w-0 items-center gap-2 pr-8">
        <KindIcon list={feed} />
        <SheetTitle className={cn("min-w-0 truncate", feed.holds.kind === "geodat" && "font-mono")} title={feed.name}>{feed.name}</SheetTitle>
      </div>
      <SheetDescription>{[kindWords(feed), sliceCount(feed), freshness(feed, now)].join(" · ")}</SheetDescription>
      <div className="flex flex-wrap items-center gap-2">
        <BusyButton variant="outline" icon={<RefreshCwIcon />} busy={refresh.running} disabled={firstReadRuns(feed)} onClick={refresh.go}>Refresh</BusyButton>
        <Button variant="outline" onClick={onSettings}><Settings2Icon />Settings</Button>
      </div>
      <div data-slot="feed-meta" className="text-muted-foreground flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1"><Address feed={feed} /></span>
        <span className="shrink-0">{feed.paused ? "Auto-refresh off" : due <= 0 ? "due now" : `Next in ${span(due)}`}</span>
      </div>
    </SheetHeader>
  )
}

/** The inspector's opening: which list, a count that makes each opening its own (its tag search begins anew), the tag search it
 * opens with, and the control it was opened from, which takes the keys back as it closes. */
export type Inspecting = { readonly id: string; readonly opening: number; readonly tagQuery: string; readonly from: HTMLElement | null }

/** A bundle's or a profile's Sheet. `found`, the slices a destination test found in it, are pinned and tinted, `testedHost` captioned
 * over them. Gone from the view, it closes. It opens on its tag search, or on Close for a profile or under a finger, never on a
 * write; closing, it draws what it last showed until it is gone, and gives the keys back to what opened it. */
export function ListSheet({ feed, inspecting, view, found, testedHost, onClose, onSettings }: {
  feed: FeedView | null; inspecting: Inspecting | null; view: View; found: readonly FoundSlice[] | null; testedHost: string | null; onClose: () => void; onSettings: (feed: FeedView) => void
}) {
  /* One map while the answer stands, so a bundle of thousands of tags is sorted again only when it changes. */
  const said = JSON.stringify(found?.map((s) => [s.slice, s.wins]) ?? [])
  const hit: Hit = useMemo(() => new Map(JSON.parse(said) as [string, boolean][]), [said])
  const open = feed !== null && inspecting !== null
  const [last, setLast] = useState<{ feed: FeedView; inspecting: Inspecting } | null>(null)
  if (open && (last?.feed !== feed || last.inspecting !== inspecting)) setLast({ feed, inspecting })
  const shown = open ? { feed, inspecting } : last
  const content = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLElement>(null)
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      {shown !== null && (
        <SheetContent ref={content} side="right" data-slot="list-sheet" data-list={shown.feed.id} className="gap-0 overflow-hidden p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            if (shown.feed.holds.kind === "geodat" && !fingerPointer() && search.current) search.current.focus({ preventScroll: true })
            else content.current?.querySelector<HTMLElement>("[data-slot=sheet-close]")?.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(e) => {
            const from = last?.inspecting.from
            if (from?.isConnected) { e.preventDefault(); focusBack(from) }
          }}>
          <Header feed={shown.feed} onSettings={() => onSettings(shown.feed)} />
          <div key={`${shown.feed.id}-${shown.inspecting.opening}`} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
            <Trouble list={shown.feed} view={view} onSettings={() => onSettings(shown.feed)} />
            {shown.feed.holds.kind === "geodat"
              ? <Tags list={shown.feed} view={view} query={shown.inspecting.tagQuery} hit={hit} testedHost={testedHost} searchRef={search} />
              : <Profile list={shown.feed} view={view} hit={hit} testedHost={testedHost} />}
          </div>
        </SheetContent>
      )}
    </Sheet>
  )
}
