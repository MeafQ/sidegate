import { Fragment, useEffect, useMemo, useRef, type MouseEvent, type ReactNode } from "react"
import { Link, useLocation, useNavigate } from "react-router"
import { ActivityIcon, ChevronDownIcon, LayersIcon, LayoutDashboardIcon, ListTreeIcon, PlusIcon, ServerIcon, SettingsIcon, SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Item, ItemContent, ItemMedia, ItemTitle } from "@/components/ui/item"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { NEW_GROUP } from "@/components/group-form"
import { useFadedEdges } from "@/lib/faded-edges"
import { boardOutages, LISTS, NEW_ROUTE, ownerOf, referencedServers, routeAt } from "@/lib/slots"
import { GroupDot } from "@/components/server"
import { FailedMark, failureOf, useRead } from "@/components/page"
import { useWeekRead } from "@/components/source-heading"
import { Quiet, RatingMark, TONE_TEXT } from "@/components/status"
import { UpdateMark } from "@/components/update"
import { useNow } from "@/lib/clock"
import type { Rating } from "@/lib/health"
import { groupState, listsTrouble, saysEmpty, standingOf, UNRATED, weekOf, worstTrouble, type Dot, type Tone, type Trouble } from "@/lib/troubles"
import { refTrouble } from "@/lib/lists"
import { scrollBehavior } from "@/lib/focus"
import { serversRead, stateRead, useOffered, useServerIndex, useView } from "@/lib/queries"
import type { AnalyticsBucket, Exit, GroupView, MatchSourceView, RouteView, ServerView, SlotView, SourceView } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** What a slot can point at and holds servers: a whole subscription, or a set picked across them. */
export type Exitable =
  | { kind: "source"; id: string; to: string; name: string; source: SourceView; members: ServerView[]; resolved: ServerView["id"][] }
  | { kind: "group"; id: string; to: string; name: string; group: GroupView; members: ServerView[]; resolved: ServerView["id"][] }

/** Every source and group with the servers each holds now, as the list and the page both see them: present ones, and missing ones the
 * owner still names (`referencedServers`). */
export function useExitables() {
  const view = useView()
  const list = useRead(serversRead)
  const index = useServerIndex()
  const listed = list.state === "read" ? list.data : undefined
  /* A missing server stays in sight only while the owner names it somewhere, so it can be repointed. */
  const all = useMemo(() => {
    const referenced = view.data ? referencedServers(view.data) : new Set<ServerView["id"]>()
    return (listed ?? []).filter((s) => s.presence === "present" || (s.presence === "missing" && referenced.has(s.id)))
  }, [listed, view.data])
  const kept = useMemo(() => new Set(all.map((s) => s.id)), [all])
  const rows = useMemo<Exitable[]>(() => [
    ...(view.data?.sources ?? []).map((source): Exitable => {
      const members = all.filter((s) => s.source === source.id)
      return { kind: "source", id: `source:${source.id}`, to: `/sources/${source.id}`, name: source.name, source, members, resolved: members.map((s) => s.id) }
    }),
    ...(view.data?.groups ?? []).map((group): Exitable => ({ kind: "group", id: `group:${group.id}`, to: `/groups/${group.id}`, name: group.name, group, resolved: group.resolved, members: group.resolved.flatMap((id) => { const s = index.get(id); return s && kept.has(id) ? [s] : [] }) })),
  ], [view.data, all, kept, index])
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

/** A page's entry icon in its worst trouble's colour, as the dot beside a source's or group's name is: Dashboard's, Routes' and
 * Rulesets' alike. Its troubles' words under its name say what the colour means. */
const troubleTint = (troubles: readonly Trouble[]) => { const t = worstTrouble(troubles); return t ? TONE_TEXT[t.tone] : undefined }

/** An entry's rating, for the Menu's reveal: its worst trouble's. */
const troubleRating = (troubles: readonly Trouble[]) => { const t = worstTrouble(troubles); return t ? TONE_RATING[t.tone] : undefined }

/** Rulesets' trouble, as its entry in the list says it. */
export function useListsTrouble(): Trouble[] {
  const view = useView()
  return listsTrouble(view.data?.lists ?? [])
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
  tile.scrollIntoView({ behavior: scrollBehavior(), block: "nearest" })
  tile.focus({ preventScroll: true })
}

/** The list's worst dot, Rulesets' and the Dashboard's troubles among them, red before amber, or null while nothing in it is in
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

/** An entry's mark, a line of its name tall, so a second line of troubles hangs under the name. */
const MEDIA = "h-[1.625em] self-start [&_svg:not([class*='size-'])]:size-3.5"

/** One entry in the list. Under its name, only in trouble, its troubles in words in their colours with no mark, in the heading's
 * order. Each wraps whole, and a muted " ·" ends the line it parts. `aside` is a control in the count's place, outside the link,
 * as a failed read's mark is. `offered` is the release a newer one's mark names there. */
function ListItem({ to, label, count, media, troubles = [], at, rating, aside, offered, onClick }: { to: string; label: ReactNode; count?: Count; media?: ReactNode; troubles?: readonly Trouble[]; at: boolean; rating?: Rating; aside?: ReactNode; offered?: string; onClick?: (e: MouseEvent) => void }) {
  const item = (
    <Item asChild size="xs" data-rating={rating} className={cn("relative scroll-mt-6", HOVER, at && AT)}>
      <Link to={to} aria-current={at ? "page" : undefined} onClick={onClick}>
        {media && <ItemMedia className={MEDIA}>{media}</ItemMedia>}
        <ItemContent className="gap-1">
          <ItemTitle className="justify-between gap-2 font-normal">
            <span className={cn("truncate", at && "font-medium")} title={typeof label === "string" ? label : undefined}>{label}</span>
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
  return <div data-slot="card-row" className="relative">{item}<span className="absolute inset-y-0 right-1 flex items-center">{aside}</span></div>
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
            <Item key={width} size="xs" data-slot="list-waiting" aria-hidden>
              <ItemMedia className={MEDIA}><RatingMark rating="none" /></ItemMedia>
              <Skeleton className={cn("h-2 rounded-full", width)} />
            </Item>
          ))}
        </div>
      )}
    </>
  )
}

/** Troubles of a route in the sidebar and heading: an offline exit on a slot using it, an exit whose pool has no servers, or a rule
 * whose ruleset slice is frozen or gone. */
export function routeTroubles(sr: RouteView, view: Parameters<typeof ownerOf>[1] & { slots: readonly SlotView[]; lists?: readonly MatchSourceView[] }): Trouble[] {
  const using = view.slots.filter((s) => s.exit.kind === "route" && s.exit.route === sr.id)
  if (using.some((s) => s.status === "failed" || s.rules.some((r) => r.status === "failed"))) {
    return [{ kind: "servers", tone: "bad", words: "Exit offline" }]
  }
  const exits: Exit[] = [sr.default, ...sr.rules.map((r) => r.exit)]
  if (exits.some((e) => ownerOf(e, view)?.view.resolved.length === 0)) return [{ kind: "empty", tone: "bad", words: "No servers" }]
  if (view.lists) {
    const refs = sr.rules.flatMap((r) => r.refs.flatMap((ref) => { const t = refTrouble(ref, view.lists!); return t ? [t] : [] }))
    if (refs.length > 0) {
      const tone: Tone = refs.some((t) => t.tone === "bad") ? "bad" : "warn"
      const words = refs.length === 1 ? refs[0]!.words : `${refs.length} rulesets need attention`
      return [{ kind: "lists", tone, words }]
    }
  }
  return []
}

/** The whole app's list: the dashboard, then every source, group and route, then the pages about the daemon itself. `reveal` opens it at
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
  const { ref: list, root: listRoot, mask, clear } = useFadedEdges<HTMLDivElement>((root) => root.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]"))
  const read = view.data !== undefined
  /* An entry's dot is its own once the server list is read. Until then, and while that read has failed, the list opens at its
   * top, where All servers says why every count is a dash. */
  const revealed = servers.state === "read" ? reveal : null
  useEffect(() => {
    if (revealed && read) listRoot?.querySelector(`[data-rating=${revealed}]`)?.scrollIntoView({ block: "start" })
  }, [revealed, read, listRoot])
  const sources = rows.filter((r) => r.kind === "source")
  const groups = rows.filter((r) => r.kind === "group")
  const routes = view.data?.routes ?? []
  const draftActive = pathname === NEW_GROUP || pathname === NEW_ROUTE
  const listsAt = pathname === LISTS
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
    <nav aria-label="Main" className="flex h-full min-h-0 flex-col gap-3 p-2 text-xs/relaxed pointer-coarse:text-sm/relaxed">
      <Link to="/" className="focus-visible:ring-ring flex items-center gap-2 rounded-md px-2 pt-1.5 pb-1 outline-none focus-visible:ring-2 focus-visible:ring-inset">
        <Logo className="size-7 shrink-0" />
        <span className="truncate text-base font-semibold">sidegate</span>
      </Link>
      <ListItem to="/" at={pathname === "/"} label="Dashboard" media={<LayoutDashboardIcon className={troubleTint(board.troubles)} />} troubles={board.troubles} rating={troubleRating(board.troubles)}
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
              {routes.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  <Quiet className="px-2 pb-1">Routes</Quiet>
                  {routes.map((sr) => {
                    const to = routeAt(sr.id)
                    const troubles = routeTroubles(sr, view.data)
                    return <ListItem key={sr.id} to={to} at={pathname === to} label={sr.name} count={sr.rules.length || undefined} media={<SplitIcon className={troubleTint(troubles)} />} troubles={troubles} rating={troubleRating(troubles)} />
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </ScrollArea>
      {/* Add stands under the list, never scrolled away: a new group's or route's draft has no entry of its own until it is saved, so
          Add stands for it. */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" disabled={!view.data} aria-current={draftActive ? "page" : undefined} className={cn("w-full", draftActive && "border-transparent bg-muted dark:bg-muted")}><PlusIcon />Add<ChevronDownIcon /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" onCloseAutoFocus={(e) => { if (draftTo.current) { e.preventDefault(); navigate(draftTo.current, { state: { inApp: true } }) } draftTo.current = null }}>
          <DropdownMenuItem onSelect={onAdd}><PlusIcon />Source</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { draftTo.current = NEW_GROUP }}><LayersIcon />Group</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { draftTo.current = NEW_ROUTE }}><SplitIcon />Route</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="flex flex-col gap-0.5">
        <ListItem to={LISTS} at={listsAt} label="Rulesets" count={view.data?.lists.length || undefined} media={<ListTreeIcon className={troubleTint(lists)} />} troubles={lists} rating={troubleRating(lists)} />
        <ListItem to="/events" at={pathname === "/events"} label="Events" media={<ActivityIcon />} />
        <ListItem to="/settings" at={pathname === "/settings"} label="Settings" media={<SettingsIcon />} offered={offered?.version} />
      </div>
    </nav>
  )
}
