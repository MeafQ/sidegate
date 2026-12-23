import { Fragment, useMemo, useRef, type ReactNode } from "react"
import { Link, useLocation, useNavigate } from "react-router"
import { ActivityIcon, HistoryIcon, ChevronDownIcon, MegaphoneIcon, PlusIcon, SettingsIcon } from "lucide-react"
import { Tip } from "@/components/card"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Item, ItemContent, ItemMedia, ItemTitle } from "@/components/ui/item"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { NEW_GROUP } from "@/components/group-form"
import { useFadedEdges } from "@/lib/faded-edges"
import { boardOutages, LISTS, NEW_ROUTE, referencedServers, routeAt, routeTroubles } from "@/lib/slots"
import { useRead } from "@/components/page"
import { useWeekRead } from "@/components/source-heading"
import { EntityIcon } from "@/components/entity"
import { Quiet, RatingMark, TONE_TEXT } from "@/components/status"
import { UpdateMark } from "@/components/update"
import { useNow } from "@/lib/clock"
import type { Rating } from "@/lib/health"
import { t } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import { useIsRecording } from "@/lib/use-recording"
import { announcementOf, groupState, listsTrouble, saysEmpty, sidebarTroubles, standingOf, UNRATED, weekOf, worstTrouble, type Dot, type Tone, type Trouble, type Week } from "@/lib/troubles"
import { focusQuietly, scrollBehavior } from "@/lib/focus"
import { serversRead, stateRead, useOffered, useServerIndex, useView } from "@/lib/queries"
import type { GroupView, ServerView, SlotView, SourceView } from "@/lib/schema"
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
function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden fill="currentColor" className={cn("text-brand", className)}>
      <path d="M10 4h12a6 6 0 0 1 6 6v4h-8a6 6 0 0 0-6 6v8h-4a6 6 0 0 1-6-6V10a6 6 0 0 1 6-6Z" />
      <path d="M20 20h8v2a6 6 0 0 1-6 6h-2Z" />
    </svg>
  )
}

/** A source's or group's dot and the troubles its entry names, as its heading draws them, from the same week's read. */
export type Standing = { dot: Dot; troubles: Trouble[] }

function standing(row: Exitable, servers: Map<ServerView["id"], ServerView> | null, week: Week | null, now: number): Standing {
  if (row.kind === "source") return standingOf(row.source, servers && row.members, week, now)
  const { rating, why, troubles } = groupState(row.group, servers)
  return { dot: { kind: "rated", rating, why }, troubles }
}

/** Every source's and group's standing, by its row's id, from one read of the week: the list, the Menu button and the Exit menu
 * draw this one result. */
export function useStandings() {
  const [locale] = useLocale()
  const exitables = useExitables()
  const now = useNow()
  const week = useWeekRead().answer
  const { rows, index, list } = exitables
  /* An entry's servers are the server list's, so until it answers no source or group reads as having none. */
  const read = list.state === "read"
  const buckets = week?.buckets ?? null
  const at = week?.at ?? 0
  const standings = useMemo(() => {
    void locale
    const weeks = buckets ? new Map(rows.filter((r) => r.kind === "source").map((r) => [r.id, weekOf(buckets, r.source, at)])) : null
    return new Map(rows.map((row) => [row.id, standing(row, read ? index : null, weeks?.get(row.id) ?? null, now)]))
  }, [rows, index, read, buckets, at, now, locale])
  return { ...exitables, standings }
}

/** A trouble's tone as a dot's colour. */
const TONE_RATING = { bad: "bad", warn: "unstable" } as const satisfies Record<Tone, Rating>

/** The worst trouble's tone for a nav icon's corner status dot, or null while calm. */
const troubleTone = (troubles: readonly Trouble[]): Tone | null => worstTrouble(troubles)?.tone ?? null

/** An entry's rating, for the Menu's reveal: its worst trouble's. */
const troubleRating = (troubles: readonly Trouble[]) => { const t = worstTrouble(troubles); return t ? TONE_RATING[t.tone] : undefined }

/** Rulesets' trouble, as its entry in the list says it. */
export function useListsTrouble(): Trouble[] {
  const view = useView()
  return listsTrouble(view.data?.lists ?? [])
}

/** The Dashboard's trouble: how many of its clients are down, or none. */
export function useBoardTrouble(): Trouble[] {
  const view = useView()
  const { trouble } = boardOutages(view.data?.slots ?? [])
  return trouble ? [{ kind: "clients", ...trouble }] : []
}

/** Brings a down slot's tile into view and gives it the keys, its ring showing where it is. */
export function showTile(id: SlotView["id"]) {
  const tile = document.querySelector<HTMLElement>(`[data-tile="${CSS.escape(id)}"]`)
  if (!tile) return
  tile.scrollIntoView({ behavior: scrollBehavior(), block: "center" })
  focusQuietly(tile)
}

/** The list's worst dot, Rulesets' and the Dashboard's troubles among them, red before amber, or null while nothing in it is in
 * trouble. */
export function worstOf(standings: Map<string, Standing>, troubles: readonly Trouble[]): Extract<Rating, "bad" | "unstable"> | null {
  const ratings = [...[...standings.values()].map((s) => s.dot.rating), ...troubles.map((t) => TONE_RATING[t.tone])]
  return ratings.includes("bad") ? "bad" : ratings.includes("unstable") ? "unstable" : null
}

/** An entry's count: a number, a spinner while it is still to come, or the muted dash once the read that brings it failed. */
type Count = number | "pending" | "failed"

/** The page's own entry, apart from a hovered one beside it, whose fill is three fifths as strong (`HOVER`): its full fill, hovered
 * too, and its name in medium weight. */
const AT = "bg-sidebar-accent text-sidebar-accent-foreground [a]:hover:bg-sidebar-accent dark:[a]:hover:bg-sidebar-accent"
const HOVER = "[a]:hover:bg-sidebar-accent/60 dark:[a]:hover:bg-sidebar-accent/60"

/** An entry's mark, a line of its name tall, so a second line of troubles hangs under the name. */
const MEDIA = "h-[1.625em] self-start [&_svg:not([class*='size-'])]:size-3.5"

/** An unread provider announcement cue on a source's sidebar row: a bare muted megaphone beside the name, apart from its count,
 * so it never reads as the count's unit nor collides with red/amber outage dots. Mirrors `UpdateMark`: `role="img"` + `aria-label`, no native `title` inside the nav link. */
const AnnouncementMark = () => (
  <span data-slot="announcement-mark" role="img" aria-label={t("nav.newProviderMessage")} className="text-muted-foreground inline-flex shrink-0 items-center">
    <MegaphoneIcon aria-hidden className="size-3.5" />
  </span>
)

/** One entry in the list. Under its name, only in trouble, its troubles in words in their colours with no mark, in the heading's
 * order. Each wraps whole, and a muted " ·" ends the line it parts. A count whose read failed is a quiet dash. `notice` marks an unread provider message. */
function ListItem({ to, label, count, media, aside, troubles = [], at, rating, notice = false, className }: { to: string; label: ReactNode; count?: Count; media?: ReactNode; aside?: ReactNode; troubles?: readonly Trouble[]; at: boolean; rating?: Rating; notice?: boolean; className?: string }) {
  return (
    <Item asChild size="xs" data-rating={rating} className={cn("relative scroll-mt-6", HOVER, at && AT, className)}>
      <Link to={to} aria-current={at ? "page" : undefined}>
        {media && <ItemMedia className={MEDIA}>{media}</ItemMedia>}
        <ItemContent className="gap-1">
          <ItemTitle className="font-normal">
            <span className={cn("truncate", at && "font-medium")} title={typeof label === "string" ? label : undefined}>{label}</span>
            {notice && <AnnouncementMark />}
            {(count !== undefined || aside) && (
              <span className="ml-auto flex shrink-0 items-center gap-1.5">
                {aside}
                {count !== undefined && (count === "pending" ? <CountSpinner /> : <Quiet className="shrink-0 tabular-nums">{count === "failed" ? "—" : count}</Quiet>)}
              </span>
            )}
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
}

const CountSpinner = () => <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3 shrink-0" />

/** The list while the daemon's view is on its way: All servers and the Sources heading drawn, entries in the shape they arrive in,
 * a faint dot and their name's place, and Add. Once that read has failed nothing waits: All servers' count is the muted dash, and
 * the page says why. */
function ListWaiting({ failed }: { failed: boolean }) {
  return (
    <>
      <ListItem to="/servers" at={false} label={t("nav.allServers")} count={failed ? "failed" : "pending"} media={<EntityIcon kind="all" />} />
      {!failed && (
        <div className="flex flex-col gap-0.5">
          <Quiet className="px-2 pb-1">{t("nav.sources")}</Quiet>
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

/** The whole app's list: the dashboard, then every source, group and route, then the pages about the daemon itself. */
export function Nav({ onAdd }: { onAdd: () => void }) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const view = useView()
  const offered = useOffered()
  const viewFailed = useRead(stateRead).state === "failed"
  const { all, rows, standings, list: servers } = useStandings()
  const lists = useListsTrouble()
  const board = useBoardTrouble()
  const recording = useIsRecording()
  /* Until the server list lands every count waits alike, and once its read failed none does. */
  const listed = (n: number): Count => (servers.state === "read" ? n : servers.state === "failed" ? "failed" : "pending")
  /* Opened only once the menu has closed, since an open menu holds focus and the new draft's name needs it. */
  const draftTo = useRef<string | null>(null)
  const { ref: list, mask } = useFadedEdges<HTMLDivElement>((root) => root.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]"))
  const sources = rows.filter((r) => r.kind === "source")
  const groups = rows.filter((r) => r.kind === "group")
  const routes = view.data?.routes ?? []
  const listsAt = pathname === LISTS
  const section = (title: string, list: Exitable[]) => list.length > 0 && (
    <div className="flex flex-col gap-0.5">
      <Quiet className="px-2 pb-1">{title}</Quiet>
      {list.map((row) => {
        const { dot, troubles } = standings.get(row.id) ?? { dot: UNRATED, troubles: [] }
        /* "No servers", and what stands for it, already says the count. */
        const count = dot.kind === "first" && servers.state !== "failed" ? "pending" : saysEmpty(troubles) ? undefined : listed(row.members.length)
        const iconKind = row.kind === "group" ? "group" : row.source.origin.kind === "remote" ? "remote" : "manual"
        const media = <EntityIcon kind={iconKind} tone={dot.kind === "first" ? null : troubleTone(troubles)} surface="sidebar" className={cn(dot.kind === "first" && "text-muted-foreground/50 motion-safe:animate-pulse")} />
        const notice = row.kind === "source" && announcementOf(row.source).kind === "unread"
        return <ListItem key={row.id} to={row.to} at={pathname === row.to} label={row.name} count={count} media={media} troubles={sidebarTroubles(troubles)} rating={troubleRating(troubles)} notice={notice} />
      })}
    </div>
  )
  return (
    <nav aria-label={t("nav.main")} className="flex h-full min-h-0 flex-col gap-3 p-2 text-xs/relaxed">
      <Link to="/" className="pointer-coarse:w-fit focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 flex items-center gap-2 rounded-md px-2 pt-1.5 pb-1 outline-none focus-visible:ring-2 focus-visible:ring-inset">
        <Logo className="size-7 shrink-0" />
        <span className="truncate text-base font-semibold">sidegate</span>
      </Link>
      <ListItem to="/" at={pathname === "/"} label={t("nav.dashboard")} media={<EntityIcon kind="dashboard" tone={troubleTone(board)} surface="sidebar" />} troubles={sidebarTroubles(board)} rating={troubleRating(board)} />
      {/* The scrollbar floats over the list and takes no room, so a row here is as wide as Dashboard. The margin and padding leave
          room for a focused entry's ring, and the block display lets a long name be cut where the scroller's table would grow. */}
      <ScrollArea ref={list} style={{ ["--edges" as string]: mask }} className="-mx-2 -my-1 min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]]:[mask-image:var(--edges)] [&_[data-slot=scroll-area-viewport]>div]:block!">
        <div className="flex flex-col gap-3 px-2 py-1">
          {!view.data ? <ListWaiting failed={viewFailed} /> : (
            <>
              <ListItem to="/servers" at={pathname === "/servers"} label={t("nav.allServers")} count={listed(all.length)} media={<EntityIcon kind="all" />} />
              {section(t("nav.sources"), sources)}
              {section(t("nav.groups"), groups)}
              {routes.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  <Quiet className="px-2 pb-1">{t("nav.routes")}</Quiet>
                  {routes.map((sr) => {
                    const to = routeAt(sr.id)
                    const troubles = routeTroubles(sr, view.data)
                    return <ListItem key={sr.id} to={to} at={pathname === to} label={sr.name} count={sr.rules.length || undefined} media={<EntityIcon kind="route" tone={troubleTone(troubles)} surface="sidebar" />} troubles={sidebarTroubles(troubles)} rating={troubleRating(troubles)} />
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </ScrollArea>
      {/* Add stands under the list, never scrolled away. It is a menu trigger, not a page link, so it never highlights as current. */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" disabled={!view.data} className="w-full"><PlusIcon />{t("nav.add")}<ChevronDownIcon /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" onCloseAutoFocus={(e) => { if (draftTo.current) { e.preventDefault(); navigate(draftTo.current, { state: { inApp: true } }) } draftTo.current = null }}>
          <DropdownMenuItem onSelect={onAdd}><PlusIcon />{t("nav.addSource")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { draftTo.current = NEW_GROUP }}><EntityIcon kind="group" />{t("nav.addGroup")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { draftTo.current = NEW_ROUTE }}><EntityIcon kind="route" />{t("nav.addRoute")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="flex flex-col gap-0.5">
        <ListItem to={LISTS} at={listsAt} label={t("nav.rulesets")} count={view.data?.lists.length || undefined} media={<EntityIcon kind="rulesets" tone={troubleTone(lists)} surface="sidebar" />} troubles={sidebarTroubles(lists)} rating={troubleRating(lists)} />
        <ListItem to="/traffic" at={pathname === "/traffic"} label={t("nav.traffic")} media={<ActivityIcon />}
          aside={recording && <span data-slot="recording-dot" role="img" aria-label={t("traffic.recordingActive")} className="bg-destructive size-2 shrink-0 rounded-full motion-safe:animate-pulse" />} />
        <ListItem to="/events" at={pathname === "/events"} label={t("nav.events")} media={<HistoryIcon />} />
        <div className="group/settings relative flex items-stretch">
          <ListItem
            to="/settings"
            at={pathname === "/settings"}
            label={t("nav.settings")}
            media={<SettingsIcon />}
            className={cn(
              "min-w-0 flex-1",
              pathname !== "/settings" && "group-hover/settings:bg-sidebar-accent/60 dark:group-hover/settings:bg-sidebar-accent/60",
              offered && "pr-12 pointer-coarse:pr-13",
            )}
          />
          {offered && (
            <Tip lines={[{ words: `${t("nav.updateAvailable")} · ${offered.version}` }]} side="right">
              <Link
                to="/settings#updates"
                aria-label={`${t("nav.updateAvailable")} · ${offered.version}`}
                className="hover:bg-foreground/[0.06] dark:hover:bg-foreground/10 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 absolute inset-y-0 right-0 flex min-w-11 items-center justify-center rounded-md px-3 transition-colors duration-100 outline-none pointer-coarse:min-w-12 focus-visible:ring-2 focus-visible:ring-inset"
              >
                <UpdateMark version={offered.version} />
              </Link>
            </Tip>
          )}
        </div>
      </div>
    </nav>
  )
}
