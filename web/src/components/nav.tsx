import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { Link, useLocation, useNavigate } from "react-router"
import { ActivityIcon, ChevronDownIcon, LayersIcon, LayoutDashboardIcon, ListTreeIcon, PlusIcon, ServerIcon, SettingsIcon, SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Item, ItemContent, ItemMedia, ItemTitle } from "@/components/ui/item"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { NEW_GROUP } from "@/components/group-form"
import { boardOutages, NEW_SPLIT_ROUTE, ownerOf, splitRouteAt } from "@/lib/slots"
import { GroupDot } from "@/components/server"
import { FailedMark, failureOf, useRead } from "@/components/page"
import { useWeekRead } from "@/components/source-heading"
import { Quiet, RatingMark, TONE_TEXT } from "@/components/status"
import { UpdateMark } from "@/components/update"
import { useNow } from "@/lib/clock"
import type { Rating } from "@/lib/health"
import { groupState, listsTrouble, saysEmpty, standingOf, UNRATED, weekOf, type Dot, type Tone, type Trouble } from "@/lib/troubles"
import { serversRead, stateRead, useOffered, useServerIndex, useView } from "@/lib/queries"
import type { AnalyticsBucket, Exit, GroupView, ServerView, SlotView, SourceView, SplitRouteView } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** What a slot can point at and holds servers: a whole subscription, or a set picked across them. */
export type Exitable =
  | { kind: "source"; id: string; to: string; name: string; source: SourceView; members: ServerView[]; resolved: ServerView["id"][] }
  | { kind: "group"; id: string; to: string; name: string; group: GroupView; members: ServerView[]; resolved: ServerView["id"][] }

/** Every source and group with the servers each holds now, as the list and the page both see them. */
export function useExitables() {
  const view = useView()
  const list = useRead(serversRead)
  const index = useServerIndex()
  const listed = list.state === "read" ? list.data : undefined
  const all = useMemo(() => (listed ?? []).filter((s) => s.presence !== "tombstone"), [listed])
  const rows = useMemo<Exitable[]>(() => [
    ...(view.data?.sources ?? []).map((source): Exitable => {
      const members = all.filter((s) => s.source === source.id)
      return { kind: "source", id: `source:${source.id}`, to: `/sources/${source.id}`, name: source.name, source, members, resolved: members.map((s) => s.id) }
    }),
    ...(view.data?.groups ?? []).map((group): Exitable => ({ kind: "group", id: `group:${group.id}`, to: `/groups/${group.id}`, name: group.name, group, resolved: group.resolved, members: group.resolved.flatMap((id) => { const s = index.get(id); return s ? [s] : [] }) })),
  ], [view.data, all, index])
  return { all, rows, index, list }
}

/** The mark, in the brand colour. web/public/favicon.svg is the same drawing in the same colours. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden fill="currentColor" className={cn("text-brand", className)}>
      <path d="M10 4h12a6 6 0 0 1 6 6v4h-8a6 6 0 0 0-6 6v8h-4a6 6 0 0 1-6-6V10a6 6 0 0 1 6-6Z" />
      <path d="M20 20h8v2a6 6 0 0 1-6 6h-2Z" />
    </svg>
  )
}

/** A source's or group's dot and the troubles its entry names, as its heading draws them, from the same week's read. */
export type Standing = { dot: Dot; troubles: Trouble[] }

function standing(row: Exitable, servers: Map<ServerView["id"], ServerView> | null, week: { buckets: readonly AnalyticsBucket[]; at: number } | null, now: number): Standing {
  if (row.kind === "source") return standingOf(row.source, servers && row.members, week ? weekOf(week.buckets, row.source, week.at).failovers : null, now)
  const { rating, why, troubles } = groupState(row.group, servers)
  return { dot: { kind: "rated", rating, why }, troubles }
}

/** Every source's and group's standing, by its row's id, from one read of the week: the list, the Menu button and the Exit menu
 * draw this one result. */
export function useStandings() {
  const exitables = useExitables()
  const now = useNow()
  const week = useWeekRead().answer
  const { rows, index, list } = exitables
  /* An entry's servers are the server list's, so until it answers no source or group reads as having none. */
  const read = list.state === "read"
  const standings = useMemo(() => new Map(rows.map((row) => [row.id, standing(row, read ? index : null, week, now)])), [rows, index, read, week, now])
  return { ...exitables, standings }
}

/** A trouble's tone as a dot's colour. */
const TONE_RATING = { bad: "bad", warn: "unstable" } as const satisfies Record<Tone, Rating>

/** Rule lists' trouble, as its entry in the list says it. */
export function useListsTrouble(): Trouble[] {
  const view = useView()
  return listsTrouble(view.data?.ruleSources ?? [], view.data?.ruleLists ?? [])
}

/** The Dashboard's trouble, how many of its clients are down, or none, and the first of them on the board, offline before degraded. */
export function useBoardTrouble(): { troubles: Trouble[]; first: SlotView | null } {
  const view = useView()
  const { offline, degraded, trouble } = boardOutages(view.data?.slots ?? [])
  return { troubles: trouble ? [{ kind: "clients", ...trouble }] : [], first: offline[0] ?? degraded[0] ?? null }
}

/** Brings a down slot's tile into view and gives it the keys, its ring showing where it is. */
export function showTile(id: SlotView["id"]) {
  const tile = document.querySelector<HTMLElement>(`[data-tile="${CSS.escape(id)}"]`)
  if (!tile) return
  tile.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "nearest" })
  tile.focus({ preventScroll: true })
}

/** The list's worst dot, Rule lists' and the Dashboard's troubles among them, red before amber, or null while nothing in it is in
 * trouble. */
export function worstOf(standings: Map<string, Standing>, troubles: readonly Trouble[]): Extract<Rating, "bad" | "unstable"> | null {
  const ratings = [...[...standings.values()].map((s) => s.dot.rating), ...troubles.map((t) => TONE_RATING[t.tone])]
  return ratings.includes("bad") ? "bad" : ratings.includes("unstable") ? "unstable" : null
}

/** An entry's count: a number, a spinner while it is still to come, or the muted dash once the read that brings it failed. */
type Count = number | "pending" | "failed"

/** The page's own entry, apart from a hovered one beside it, whose fill is about a third as strong (`HOVER`): its full fill, hovered
 * too, and its name in medium weight. */
const AT = "bg-sidebar-accent text-sidebar-accent-foreground [a]:hover:bg-sidebar-accent dark:[a]:hover:bg-sidebar-accent"
const HOVER = "[a]:hover:bg-sidebar-accent/35 dark:[a]:hover:bg-sidebar-accent/35"

/** One entry in the list. Under its name, only in trouble, its troubles in words in their colours with no mark, in the heading's
 * order. Each wraps whole, and a muted " ·" ends the line it parts. `aside` is a control in the count's place, outside the link,
 * as a failed read's mark is. `offered` is the release a newer one's mark names there. */
function ListItem({ to, label, count, media, troubles = [], at, rating, aside, offered, onClick }: { to: string; label: ReactNode; count?: Count; media?: ReactNode; troubles?: readonly Trouble[]; at: boolean; rating?: Rating; aside?: ReactNode; offered?: string; onClick?: (e: MouseEvent) => void }) {
  const item = (
    <Item asChild size="xs" data-rating={rating} className={cn("relative scroll-mt-6", HOVER, at && AT)}>
      <Link to={to} aria-current={at ? "page" : undefined} onClick={onClick}>
        {media && <ItemMedia className="h-[1.625em] self-start [&_svg:not([class*='size-'])]:size-3.5">{media}</ItemMedia>}
        <ItemContent className="min-w-0 gap-1">
          <ItemTitle className="w-full min-w-0 justify-between gap-2 font-normal">
            <span className={cn("truncate", at && "font-medium")}>{label}</span>
            {aside ? <span aria-hidden className="size-3.5 shrink-0" /> : count === "pending" ? <CountSpinner /> : count !== undefined && <Quiet className="shrink-0 tabular-nums">{count === "failed" ? "—" : count}</Quiet>}
            {offered !== undefined && <UpdateMark version={offered} />}
          </ItemTitle>
          {troubles.length > 0 && (
            <span data-slot="troubles" className="text-muted-foreground">
              {troubles.map((t, i) => (
                <Fragment key={t.kind}>
                  {i > 0 && " "}
                  <span className="whitespace-nowrap"><span className={TONE_TEXT[t.tone]}>{t.words}</span>{i < troubles.length - 1 && " ·"}</span>
                </Fragment>
              ))}
            </span>
          )}
        </ItemContent>
      </Link>
    </Item>
  )
  if (!aside) return item
  return <div data-slot="card-row" className="relative">{item}<span className="absolute top-0.5 right-1 flex">{aside}</span></div>
}

const CountSpinner = () => <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3 shrink-0" />

/** The list while the daemon's view is on its way: All servers and the Sources heading drawn, entries in the shape they arrive in,
 * a faint dot and their name's place, and Add. Once that read has failed nothing waits: All servers' count is the muted dash, and
 * the page says why. */
function ListWaiting({ failed }: { failed: boolean }) {
  return (
    <>
      <ListItem to="/servers" at={false} label="All servers" count={failed ? "failed" : "pending"} media={<ServerIcon />} />
      {!failed && (
        <div className="flex flex-col gap-0.5">
          <Quiet className="px-2 pb-1">Sources</Quiet>
          {["w-20", "w-28", "w-16"].map((width) => (
            <div key={width} data-slot="list-waiting" className="flex h-[2.125rem] items-center gap-2 px-2">
              <RatingMark rating="none" />
              <Skeleton className={cn("h-2 rounded-full", width)} />
            </div>
          ))}
        </div>
      )}
      <Button variant="outline" className="w-full" disabled><PlusIcon />Add<ChevronDownIcon /></Button>
    </>
  )
}

/** How far the list's edge fades. */
const FADE_PX = 32

/** Fades the list's edge where more of it lies past, so no heading stands over nothing. `clear` scrolls a row out of the fade, so
 * a row whose card is open keeps its ink. */
function useFadedEdges() {
  const ref = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ top: false, bottom: false })
  useEffect(() => {
    const viewport = ref.current?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")
    if (!viewport) return
    const measure = () => {
      const { scrollTop, scrollHeight, clientHeight } = viewport
      setEdges({ top: scrollTop > 1, bottom: scrollHeight - scrollTop - clientHeight > 1 })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
    viewport.addEventListener("scroll", measure, { passive: true })
    return () => { observer.disconnect(); viewport.removeEventListener("scroll", measure) }
  }, [])
  const top = edges.top ? `transparent, #000 ${FADE_PX}px` : "#000"
  const bottom = edges.bottom ? `#000 calc(100% - ${FADE_PX}px), transparent` : "#000"
  const clear = (row: Element) => {
    const viewport = ref.current?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")
    if (!viewport) return
    const [r, v] = [row.getBoundingClientRect(), viewport.getBoundingClientRect()]
    const above = r.top - (v.top + FADE_PX)
    const below = r.bottom - (v.bottom - FADE_PX)
    if (above < 0) viewport.scrollTop += above
    else if (below > 0) viewport.scrollTop += below
  }
  return { ref, mask: `linear-gradient(to bottom, ${top}, ${bottom})`, clear }
}

/** Troubles of a split route in the sidebar: an offline exit on a slot using it, or an exit whose pool has no servers, by the
 * servers it resolves to, whatever its troubles say. */
export function splitRouteTroubles(sr: SplitRouteView, view: Parameters<typeof ownerOf>[1] & { slots: readonly SlotView[] }): Trouble[] {
  const using = view.slots.filter((s) => s.exit.kind === "split" && s.exit.split === sr.id)
  if (using.some((s) => s.status === "failed" || s.rules.some((r) => r.status === "failed"))) {
    return [{ kind: "servers", tone: "bad", words: "Exit offline" }]
  }
  const exits: Exit[] = [sr.default, ...sr.rules.map((r) => r.exit)]
  if (exits.some((e) => ownerOf(e, view)?.view.resolved.length === 0)) return [{ kind: "empty", tone: "bad", words: "No servers" }]
  return []
}

/** The whole app's list: the dashboard, then every source, group and split route, then the pages about the daemon itself. `reveal` opens it at
 * the first entry whose dot has that colour, as the Menu button's dot promises. Under Dashboard stand how many of its clients are
 * down; where the list stands beside the page (`beside`), a press of it there brings the first of them into view, so one below the
 * fold is a press away and nothing above the board moves it. */
export function Nav({ onAdd, reveal = null, beside = false }: { onAdd: () => void; reveal?: Rating | null; beside?: boolean }) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const view = useView()
  const offered = useOffered()
  const viewFailed = useRead(stateRead).state === "failed"
  const { all, rows, standings, list: servers } = useStandings()
  const lists = useListsTrouble()
  const board = useBoardTrouble()
  const listFailed = failureOf(servers)
  /* Until the server list lands every count waits alike, and once its read failed none does. */
  const listed = (n: number): Count => (servers.state === "read" ? n : servers.state === "failed" ? "failed" : "pending")
  /* Opened only once the menu has closed, since an open menu holds focus and the new draft's name needs it. */
  const draftTo = useRef<string | null>(null)
  const { ref: list, mask, clear } = useFadedEdges()
  const read = view.data !== undefined
  /* An entry's dot is its own once the server list is read. Until then, and while that read has failed, the list opens at its
   * top, where All servers says why every count is a dash. */
  const revealed = servers.state === "read" ? reveal : null
  useEffect(() => {
    if (revealed && read) list.current?.querySelector(`[data-rating=${revealed}]`)?.scrollIntoView({ block: "start" })
  }, [revealed, read, list])
  const sources = rows.filter((r) => r.kind === "source")
  const groups = rows.filter((r) => r.kind === "group")
  const splitRoutes = view.data?.splitRoutes ?? []
  const draftActive = pathname === NEW_GROUP || pathname === NEW_SPLIT_ROUTE
  const section = (title: string, list: Exitable[]) => list.length > 0 && (
    <div className="flex flex-col gap-0.5">
      <Quiet className="px-2 pb-1">{title}</Quiet>
      {list.map((row) => {
        const { dot, troubles } = standings.get(row.id) ?? { dot: UNRATED, troubles: [] }
        /* "No servers", and what stands for it, already says the count. */
        const count = dot.kind === "first" && servers.state !== "failed" ? "pending" : saysEmpty(troubles) ? undefined : listed(row.members.length)
        const media = <span className="inline-flex size-3.5 shrink-0 items-center justify-center"><GroupDot state={dot} said={troubles.map((t) => t.words)} /></span>
        return <ListItem key={row.id} to={row.to} at={pathname === row.to} label={row.name} count={count} media={media} troubles={troubles} rating={dot.rating} />
      })}
    </div>
  )
  return (
    <nav aria-label="Main" className="flex h-full min-h-0 flex-col gap-3 p-2 text-xs/relaxed">
      <Link to="/" className="flex items-center gap-2 px-2 pt-1.5 pb-1">
        <Logo className="size-7 shrink-0" />
        <span className="truncate text-base font-semibold">sidegate</span>
      </Link>
      <ListItem to="/" at={pathname === "/"} label="Dashboard" media={<LayoutDashboardIcon />} troubles={board.troubles} rating={board.troubles[0] && TONE_RATING[board.troubles[0].tone]}
        onClick={(e) => { if (beside && pathname === "/" && board.first) { e.preventDefault(); showTile(board.first.id) } }} />
      {/* The scrollbar floats over the list and takes no room, so a row here is as wide as Dashboard. The margin and padding leave
          room for a focused entry's ring, and the block display lets a long name be cut where the scroller's table would grow. */}
      <ScrollArea ref={list} style={{ ["--edges" as string]: mask }} className="-mx-2 -my-1 min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]]:[mask-image:var(--edges)] [&_[data-slot=scroll-area-viewport]>div]:block!">
        <div className="flex flex-col gap-3 px-2 py-1" onClick={(e) => { const row = e.target instanceof Element && e.target.closest("[data-slot=card-row]"); if (row) clear(row) }}>
          {!view.data ? <ListWaiting failed={viewFailed} /> : (
            <>
              {/* The server list's failed read stands on All servers too, since a phone's sheet covers the page that says it. */}
              <ListItem to="/servers" at={pathname === "/servers"} label="All servers" count={listed(all.length)} media={<ServerIcon />}
                aside={listFailed && <FailedMark failed={listFailed} what="All servers" className="px-1.5" />} />
              {section("Sources", sources)}
              {section("Groups", groups)}
              {splitRoutes.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  <Quiet className="px-2 pb-1">Split routes</Quiet>
                  {splitRoutes.map((sr) => {
                    const to = splitRouteAt(sr.id)
                    const troubles = splitRouteTroubles(sr, view.data)
                    const rating = troubles.length > 0 ? "bad" : undefined
                    return <ListItem key={sr.id} to={to} at={pathname === to} label={sr.name} count={sr.rules.length || undefined} media={<SplitIcon className={cn(rating === "bad" && "text-destructive")} />} troubles={troubles} rating={rating} />
                  })}
                </div>
              )}
              {/* A new group's or split route's draft has no entry of its own until it is saved, so Add stands for it. */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" aria-current={draftActive ? "page" : undefined} className={cn("w-full", draftActive && "border-transparent bg-muted dark:bg-muted")}><PlusIcon />Add<ChevronDownIcon /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" onCloseAutoFocus={(e) => { if (draftTo.current) { e.preventDefault(); navigate(draftTo.current, { state: { inApp: true } }) } draftTo.current = null }}>
                  <DropdownMenuItem onSelect={onAdd}><PlusIcon />Source</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => { draftTo.current = NEW_GROUP }}><LayersIcon />Group</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => { draftTo.current = NEW_SPLIT_ROUTE }}><SplitIcon />Split route</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )}
        </div>
      </ScrollArea>
      <div className="flex flex-col gap-0.5">
        <ListItem to="/rule-lists" at={pathname === "/rule-lists"} label="Rule lists" count={view.data?.ruleLists.length || undefined} media={<ListTreeIcon />} troubles={lists} rating={lists[0] && TONE_RATING[lists[0].tone]} />
        <ListItem to="/events" at={pathname === "/events"} label="Events" media={<ActivityIcon />} />
        <ListItem to="/settings" at={pathname === "/settings"} label="Settings" media={<SettingsIcon />} offered={offered?.version} />
      </div>
    </nav>
  )
}
