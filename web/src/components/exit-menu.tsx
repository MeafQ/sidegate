import { useMemo, useState, type ComponentProps, type KeyboardEvent as KeyEvent, type ReactNode } from "react"
import { Link } from "react-router"
import { BanIcon, GlobeIcon, InfoIcon, Undo2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { defaultFilter } from "cmdk"
import { CommandEmpty, CommandGroup, CommandItem } from "@/components/ui/command"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Flag } from "@/components/flag"
import { NoMatch, ReadFailed, failureOf, type FailedRead, type Read } from "@/components/page"
import { moves, Picker, PickerContent, PickerItem, PickerList, PickerTrigger, usePicker } from "@/components/pickers"
import { useStandings, type Exitable, type Standing } from "@/components/nav"
import { EntityMark } from "@/components/entity"
import { cardLines, GroupDot, offlineStatusLine, RatingDot, STABILITY_HEADER, StabilityMark } from "@/components/server"
import { ageLine, FaultIcon, PingFigures, Quiet, RatingMark, Toned, TONE_TEXT } from "@/components/status"
import { Fact, OptionFact, type Held, type Line } from "@/components/card"
import { stabilityOf, type Stability } from "@/lib/failures"
import { counted, countryName, holdWords, timeLeft } from "@/lib/format"
import { lastOnlineWords, pingAge, pingPair, rate, serverStanding, STANDING_WORDS } from "@/lib/health"
import { useNow } from "@/lib/clock"
import { groupState, UNRATED, worstTrouble, type Trouble } from "@/lib/troubles"
import { HOLD_SECONDS, isServerExit, type BuiltInExitView, type HoldSeconds, type SlotRevert, type Exit, type GroupView, type LeafExit, type MatchSourceView, type RouteView, type ServerExit, type ServerView, type SlotView, type SourceView } from "@/lib/schema"
import { exitServers, exitWords, poolKind, routeTroubles, ruleSummary, sameExit, type OwnerExit } from "@/lib/slots"
import { cn } from "@/lib/utils"

/* The Servers table's facts, in its order, both against the right edge: a group's dot sums up the rest, with the reason on hover.
 * One width per column, so groups and servers line up. In the menu a phone gets, Ping is the p50 alone, as the table's is on a
 * phone, so a name keeps at least 182px of a 358px menu. Stability is wider where its header has room for its ⓘ. */
const COL = { ping: "w-24 @max-[24rem]/menu:w-12", stability: "w-20 @max-[24rem]/menu:w-16" }
const PING_WIDE = "@max-[24rem]/menu:hidden"
const CELLS = "flex shrink-0 items-center justify-end text-right whitespace-nowrap tabular-nums [&>span]:shrink-0"

/** A section's header: its name, and Ping and Stability over their cells. A name that wraps keeps them on its last line. Stability's
 * card, as every option's, opens beside its own trigger, and flips to its left where the screen has no room on its right. */
function Head({ title }: { title: ReactNode }) {
  return (
    <span className="flex items-end">
      <span className="flex-1 self-center">{title}</span>
      <span className={CELLS}>
        <span className={COL.ping}>Ping</span>
        <span className={cn(COL.stability, "flex justify-end")}>
          <Fact lines={STABILITY_HEADER} label="Stability" side="right" tabIndex={-1} className="-my-1.5 flex-row items-center gap-1">
            Stability<InfoIcon aria-hidden className="text-muted-foreground/70 size-3 shrink-0 @max-[24rem]/menu:hidden" />
          </Fact>
        </span>
      </span>
    </span>
  )
}

/** Which of the menu's cards is open and why: the keyboard's, which is the highlighted option's, or the one card its trigger
 * opened, by the pointer, a tap or the focus. One state, so the last of the two to act has the only open card. */
type Opened = { by: "keys" } | { by: "trigger"; card: string } | null
const endKeys = (o: Opened): Opened => (o?.by === "keys" ? null : o)

/** Which of the menu's cards is open, held by the menu so one is open at a time: the picker's highlight and what opened one.
 * `held` gives a card its state. */
function optionCards(highlighted: string, setHighlighted: (row: string) => void, opened: Opened, setOpened: (o: Opened | ((was: Opened) => Opened)) => void) {
  const held = (card: string): Held => ({
    open: opened?.by === "keys" ? highlighted === card : opened?.card === card,
    onOpenChange: (on) => setOpened((o) => (on ? { by: "trigger", card } : o?.by === "trigger" && o.card === card ? null : o)),
  })
  return { highlighted, setHighlighted, setOpened, held }
}
type OptionCards = ReturnType<typeof optionCards>

/** An option's Ping and Stability under one card, in the columns' order, which opens over either cell. Offline servers strike and
 * mute their last ping and show the shared status and last-ping lines in the card, matching `ServerFact` and the Servers table. */
function Stats({ health, age, stability, offlineStatus = null, lastOnline = null, hover }: { health: ServerView["health"] | null; age: string | null; stability: Stability; offlineStatus?: string | null; lastOnline?: string | null; hover: Held }) {
  const offline = offlineStatus !== null
  const p50 = health?.pingP50Ms ?? null
  const p95 = health?.pingP95Ms ?? null
  const hasPing = p50 !== null && p95 !== null
  const pingText = health && hasPing ? pingPair(health) : null
  const lines: Line[] = [
    ...(offlineStatus !== null ? [{ name: "Status", words: offlineStatus, drawn: <Toned tone="bad">{offlineStatus}</Toned> }] : []),
    ...(offline && lastOnline !== null ? [{ name: "Last online", words: lastOnline }] : []),
    ...(offline && pingText !== null ? [{ name: "Last ping", words: pingText, drawn: <span className="text-muted-foreground line-through">{pingText}</span> }] : []),
    ...cardLines(stability),
    ...(age ? [ageLine(`Ping measured ${age}`, age)] : []),
  ]
  const ping = !hasPing ? "—" : <PingFigures p50={p50} p95={p95} p95ClassName={PING_WIDE} />
  return (
    <OptionFact lines={lines} side="right" {...hover} className={cn(CELLS, "-my-1.5 py-1.5")}>
      <span className={cn(COL.ping, (offline || age !== null || ping === "—") && "text-muted-foreground", offline && ping !== "—" && "line-through")}>{ping}</span>
      <span className={cn(COL.stability, "flex justify-end")}><StabilityMark stability={stability} /></span>
      <span className="sr-only">{offlineStatus !== null ? `${offlineStatus}.${lastOnline !== null ? ` Last online ${lastOnline}.` : ""} ${stability.heard}` : stability.heard}</span>
    </OptionFact>
  )
}

function ServerStats({ server, now, hover }: { server: ServerView; now: number; hover: Held }) {
  const offlineStatus = offlineStatusLine(server, now)
  return <Stats health={server.health} age={pingAge(server.health, now)} stability={stabilityOf(server.health, now)} offlineStatus={offlineStatus} lastOnline={offlineStatus !== null ? lastOnlineWords(server.health, now) : null} hover={hover} />
}

/** A group's, source's or All servers' facts are its first choice's. One with no first choice, or with one the page hasn't read, has
 * none. */
function GroupStats({ group, servers, now, hover }: { group: Parameters<typeof groupState>[0]; servers: Map<ServerView["id"], ServerView>; now: number; hover: Held }) {
  const { first } = groupState(group, servers)
  return first ? <ServerStats server={first} now={now} hover={hover} /> : <Dashes />
}

/** A number still to come: a spinner where the ping will stand, and a skeleton where the bars will. */
const PendingStats = () => (
  <span className={CELLS}>
    <span className={cn(COL.ping, "flex justify-end")}><Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5" /></span>
    <span className={cn(COL.stability, "flex justify-end")}><Skeleton className="h-2.5 w-[18px] rounded-[2px]" /></span>
  </span>
)

/** The heading of the servers a route can be put on alone, which no other takes over for. */
const SINGLE_SERVERS = "Single servers · No failover"

/** Server options on their way: each keeps a server row's places, its faint dot, its name's and its numbers'. They stand whatever
 * the search holds, since what it will match isn't known yet. */
function PendingOptions() {
  return (
    <CommandGroup forceMount heading={<Head title={SINGLE_SERVERS} />}>
      {["w-28", "w-20", "w-24"].map((width) => (
        <PickerItem key={width} forceMount disabled value={`reading:${width}`} lead={<RatingMark rating="none" />} aside={<PendingStats />}>
          <Skeleton className={cn("h-2 rounded-full", width)} />
          <span className="flex-1" />
        </PickerItem>
      ))}
    </CommandGroup>
  )
}

/** A number its read never brought: the muted cross where the spinner stood, and nothing of its stability, which wasn't read. */
const FailedStats = () => (
  <span className={CELLS}>
    <span className={cn(COL.ping, "flex justify-end")}><FaultIcon tone="bad" muted /></span>
    <span className={COL.stability} aria-hidden />
  </span>
)

/** No server to have numbers: a dash in Ping, and nothing of Stability, since there is no server to rate. */
const Dashes = () => (
  <span className={CELLS}>
    <Quiet className={COL.ping}>—</Quiet>
    <span className={COL.stability} aria-hidden />
  </span>
)

/** A pool's name, and how many servers it holds beside it, which no long name cuts. */
const PoolName = ({ name, held, muted = false }: { name: string; held: number; muted?: boolean }) => (
  <span className="flex min-w-0">
    <span className={cn("truncate", muted && "text-muted-foreground")} title={name}>{name}</span>
    {held > 0 && <Quiet className="shrink-0 whitespace-pre"> · {held}</Quiet>}
  </span>
)

const ALL: OwnerExit = { kind: "all" }

/** All servers, first under Sources when there are two or more. With none it can't be picked and has no page to open, so it says so alone. */
function AllOption({ all, servers, chosen, stats, onPick, list }: { all: BuiltInExitView; servers: Map<ServerView["id"], ServerView>; chosen: boolean; stats: ReactNode; onPick: () => void; list: Read<unknown> }) {
  const empty = all.resolved.length === 0
  return (
    <PickerItem current={chosen} className={cn(empty && "items-start")} value="all" keywords={[all.name, "all sources"]} disabled={empty} onSelect={onPick}
      lead={<GroupDot state={groupState(all, list.state === "read" ? servers : null)} said={empty ? ["No servers"] : undefined} />}
      aside={empty ? null : list.state === "read" ? stats : list.state === "failed" ? <FailedStats /> : <PendingStats />}>
      <span className="flex min-w-0 flex-1 flex-col">
        <PoolName name={all.name} held={all.resolved.length} muted={empty} />
        {empty && <Toned tone="bad">No servers</Toned>}
      </span>
    </PickerItem>
  )
}

/** A source or group in the menu, with its dot and, while it has any, its Trouble words on a line of their own under its name, as
 * the list entry has them, so a name is cut only by its own length. An Exit with no servers can't be picked: Open stands
 * at its end, a stop of its own, and only it opens the Exit's page, so a stray press or Enter on the row never leaves a draft.
 * A source whose first refresh runs can't be picked either, and is Pending: its faint dot, and a spinner and a skeleton where its
 * numbers will stand. */
function ExitOption({ row, standing, chosen, stats, onPick, onOpen, list }: {
  row: Exitable; standing: Standing; chosen: boolean; stats: ReactNode; onPick: () => void; onOpen: () => void; list: Read<unknown>
}) {
  /* Its servers are the ones the daemon resolves it to, read with the view, whatever its troubles say: a source whose first refresh
   * failed, one that expired, and one whose every server is missing hold none, as one that lists none does. */
  const held = row.kind === "group" ? row.group.resolved.length : row.source.resolved.length
  const empty = held === 0
  const troubled = standing.troubles.length > 0
  if (standing.dot.kind === "first") {
    return (
      <PickerItem current={chosen} value={row.id} keywords={[row.name]} disabled lead={<GroupDot state={standing.dot} />} aside={<PendingStats />}>
        <span className="text-muted-foreground min-w-0 flex-1 truncate">{row.name}</span>
      </PickerItem>
    )
  }
  return (
    <PickerItem current={chosen} className={cn((empty || troubled) && "items-start")} value={row.id} keywords={[row.name]}
      onSelect={() => { if (!empty) onPick() }} lead={<GroupDot state={standing.dot} said={empty ? standing.troubles.map((t) => t.words) : undefined} />}
      aside={empty ? (
        <Button asChild size="sm" variant="outline" className="self-center">
          <Link to={row.to} onClick={(e) => { e.stopPropagation(); onOpen() }}>Open</Link>
        </Button>
      ) : list.state === "read" ? stats : list.state === "failed" ? <FailedStats /> : <PendingStats />}>
      <span className="flex min-w-0 flex-1 flex-col">
        <PoolName name={row.name} held={held} muted={empty} />
        {troubled && (
          <span className="text-muted-foreground">{standing.troubles.map((t, i) => <span key={t.kind} className={TONE_TEXT[t.tone]}>{i > 0 && " · "}{t.words}</span>)}</span>
        )}
      </span>
    </PickerItem>
  )
}

/** What a menu's search matches a server by. */
const optionValue = (server: ServerView) => `server:${server.id}`
const optionKeywords = (server: ServerView, source: string) => [server.label, source, ...(server.country.code ? [countryName(server.country.code), server.country.code] : [])]

/** A server as the menu lists it: its dot, its flag, its name and source on one line, or up to two in the menu a phone gets, the
 * source giving way first and both whole on hover, and what the menu puts at its end, level with the first line. */
function ServerOption({ server, source, chosen = false, children, ...item }: {
  server: ServerView; source: string; chosen?: boolean; children: ReactNode
} & Omit<ComponentProps<typeof PickerItem>, "value" | "keywords" | "children" | "className" | "current" | "lead" | "aside">) {
  const offline = rate(server).rating === "bad"
  return (
    <PickerItem current={chosen} className="items-start" value={optionValue(server)} keywords={optionKeywords(server, source)} lead={<RatingDot server={server} />} aside={children} {...item}>
      <span className="flex h-[1.625em] shrink-0 items-center"><Flag code={server.country.code} /></span>
      {/* The source truncates first, as a provider's name is wider than its server's remarks in a narrow menu. */}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline @max-[24rem]/menu:block @max-[24rem]/menu:line-clamp-2 @max-[24rem]/menu:[overflow-wrap:anywhere]" title={`${server.label} · ${source}`}>
          <span data-slot="option-name" className="min-w-0 shrink-0 @max-[24rem]/menu:shrink">
            {server.name?.remarks && server.name.tag
              ? <>{server.name.remarks}<Quiet> · {server.name.tag}</Quiet>{server.number === null ? "" : ` ${server.number}`}</>
              : server.label}
          </span>
          {/* Cut by overflow alone: truncate's nowrap would drop the space before the dot. */}
          <Quiet className="min-w-0 whitespace-pre @min-[24rem]/menu:overflow-hidden @min-[24rem]/menu:text-ellipsis">{" "}· {source}</Quiet>
        </span>
        {/* Mirrors ExitOption's trouble subline so a selected offline server keeps its red Offline cue even when ✓ stands in its dot's place. */}
        {offline && <Toned tone="bad">Offline</Toned>}
      </span>
    </PickerItem>
  )
}

/** The read of a menu's list that failed, under its search and outside the list, so cmdk's highlight, filter and groups never
 * meet it: the reason and Retry on one line, whatever the search holds. Retry has the menu's keys (`Menu`), which it gives back
 * once its read is out or the read lands and it goes. Named for what it lists, as a dialog's failed row stands in its named
 * section. */
function FailedList({ what, read: failed }: ListFailure) {
  return (
    <div role="group" aria-label={what} className="flex min-h-9 items-center px-3.5 pt-1">
      <ReadFailed {...failed} place="row" />
    </div>
  )
}

/** The failed read of what a menu lists, and the name of what that is. */
type ListFailure = { what: string; read: FailedRead }

/** The most servers the Exit menu draws before Show all: the first listed, or the best matches of a search. A list no longer than
 * this is drawn whole and filtered by cmdk. */
const MOST_SERVERS = 80

/** The most rules a route's hover card lists inside the Exit menu. */
const MOST_ROUTE_PREVIEW = 6

/** A route option in the Exit menu, showing its rule count and fallback exit, with its rules breakdown on hover or highlight. */
function RouteOption({ route, chosen, trouble, groups, sources, servers, lists, hover, onPick }: {
  route: RouteView; chosen: boolean; trouble: Trouble | null; groups: GroupView[]; sources: SourceView[]; servers: Map<ServerView["id"], ServerView>; lists: readonly MatchSourceView[]
  hover: Held; onPick: () => void
}) {
  const defaultWords = exitWords(route.default, groups, sources, servers)
  const summary = route.rules.length > 0 ? `${counted(route.rules.length, "rule")} · ${defaultWords}` : defaultWords
  const lines = () => [
    ...route.rules.slice(0, MOST_ROUTE_PREVIEW).map((rule) => {
      const [list, exit] = [ruleSummary(rule, lists), exitWords(rule.exit, groups, sources, servers)]
      return { words: `${list} → ${exit}`, drawn: <span>{list}<Quiet> → </Quiet>{exit}</span> }
    }),
    ...(route.rules.length > MOST_ROUTE_PREVIEW ? [{ words: `+ ${route.rules.length - MOST_ROUTE_PREVIEW} more`, drawn: <Quiet>+ {route.rules.length - MOST_ROUTE_PREVIEW} more</Quiet> }] : []),
    { words: `Everything else → ${defaultWords}`, drawn: <span><Quiet>Everything else → </Quiet>{defaultWords}</span> },
  ]
  return (
    <PickerItem current={chosen} value={`route:${route.id}`} keywords={[route.name, "route", defaultWords]} onSelect={onPick}
      lead={<EntityMark kind="route" className="-mx-0.5" />}
      aside={(
        /* At most under half the row, cut at its end, so a long default Exit never takes the route's own name. */
        <OptionFact lines={lines} side="right" {...hover} className="-my-1.5 flex max-w-[45%] min-w-0 items-center py-1.5">
          {/* Its trouble in words before the rest, so its mark is never all that says it. */}
          <Quiet className="min-w-0 truncate tabular-nums" title={trouble ? `${trouble.words} · ${summary}` : summary}>{trouble && <><FaultIcon tone={trouble.tone} className="mr-1 inline size-3 align-[-0.125em]" /><Toned tone={trouble.tone}>{trouble.words}</Toned> · </>}{summary}</Quiet>
        </OptionFact>
      )}>
      <span className="min-w-0 flex-1 truncate">{route.name}</span>
    </PickerItem>
  )
}

/** What the Exit menu lists, for as long as it is on screen: a closed menu works out none of it, and one fading out keeps it. Its
 * reads are the menu's, so opening it reads nothing again. */
function ExitOptions({ value, exclude, pick, close, groups, servers, sources, builtIns, routes, lists, slots, allowRoute, serverOnly, list, search, cards, exits: { rows, standings }, now }: Pick<ExitMenuProps, "value" | "exclude" | "groups" | "servers" | "sources" | "builtIns" | "list"> & {
  routes: readonly RouteView[]; lists: readonly MatchSourceView[]; slots: readonly SlotView[]; allowRoute: boolean; serverOnly: boolean
  pick: (exit: Exit) => void; close: () => void; search: string; cards: OptionCards; exits: Pick<ReturnType<typeof useStandings>, "rows" | "standings">; now: number
}) {
  const { held, setHighlighted } = cards
  const [showAll, setShowAll] = useState(false)
  const listed = useMemo(() => exitServers(servers.values()), [servers])
  const kept = (exit: Exit) => !exclude?.(exit)
  const splitRows = allowRoute ? routes.filter((sr) => kept({ kind: "route", route: sr.id })) : []
  const sourceRows = rows.flatMap((r) => (r.kind === "source" && sources.some((x) => x.id === r.source.id) && kept({ kind: "source", source: r.source.id }) ? [r] : []))
  const groupRows = rows.flatMap((r) => (r.kind === "group" && groups.some((g) => g.id === r.group.id) && kept({ kind: "group", group: r.group.id }) ? [r] : []))
  const offered = listed.filter((s) => kept({ kind: "server", server: s.id }))
  /* With one source All servers is that source. Picked, it stays in sight, whatever is left of the sources. */
  const onAll = value?.kind === "all"
  const all = builtIns.find((b) => b.id === "all")
  const allShown = all && kept(ALL) && (onAll || (sources.length >= 2 && all.resolved.length > 0)) ? all : null
  const standingOf = (row: Exitable): Standing => standings.get(row.id) ?? { dot: UNRATED, troubles: [] }
  const sourceName = (s: ServerView) => sources.find((x) => x.id === s.source)?.name ?? "Removed"
  const capped = offered.length > MOST_SERVERS && !showAll
  /* cmdk ranks only what is drawn, so a capped search is ranked here first, by cmdk's own score. */
  const matching = !capped || search === "" ? offered
    : offered.map((s) => ({ s, score: defaultFilter(optionValue(s), search, optionKeywords(s, sourceName(s))) })).filter((x) => x.score > 0).toSorted((a, b) => b.score - a.score).map((x) => x.s)
  const drawn = capped ? matching.slice(0, MOST_SERVERS) : matching
  return (
    <>
      {!serverOnly && <CommandGroup>
        <PickerItem current={value?.kind === "direct"} value="direct" keywords={["Direct"]} onSelect={() => pick({ kind: "direct" })} lead={<GlobeIcon className="text-muted-foreground -mx-0.5" aria-hidden />}>
          <span className="flex-1">Direct</span>
        </PickerItem>
        <PickerItem current={value?.kind === "block"} value="block" keywords={["Block"]} onSelect={() => pick({ kind: "block" })} lead={<BanIcon className="text-muted-foreground -mx-0.5" aria-hidden />}>
          <span className="flex-1">Block</span>
        </PickerItem>
      </CommandGroup>}
      {splitRows.length > 0 && (
        <CommandGroup heading="Routes">
          {splitRows.map((sr) => (
            <RouteOption key={sr.id} route={sr} chosen={value?.kind === "route" && value.route === sr.id}
              trouble={worstTrouble(routeTroubles(sr, { slots, builtIns, groups, sources, lists }))} groups={groups} sources={sources} servers={servers} lists={lists}
              hover={held(`route:${sr.id}`)} onPick={() => pick({ kind: "route", route: sr.id })} />
          ))}
        </CommandGroup>
      )}
      {groupRows.length > 0 && (
        <CommandGroup heading={<Head title="Groups" />}>
          {groupRows.map((row) => (
            <ExitOption key={row.id} row={row} standing={standingOf(row)} chosen={value?.kind === "group" && value.group === row.group.id} onOpen={close} list={list}
              onPick={() => pick({ kind: "group", group: row.group.id })} stats={<GroupStats group={row.group} servers={servers} now={now} hover={held(row.id)} />} />
          ))}
        </CommandGroup>
      )}
      {(allShown || sourceRows.length > 0) && (
        <CommandGroup heading={<Head title="Sources" />}>
          {allShown && (
            <AllOption all={allShown} chosen={onAll} onPick={() => pick(ALL)} list={list} servers={servers} stats={<GroupStats group={allShown} servers={servers} now={now} hover={held("all")} />} />
          )}
          {sourceRows.map((row) => {
            const counted = { ...row.source, resolved: listed.filter((s) => s.source === row.source.id).map((s) => s.id) }
            return <ExitOption key={row.id} row={row} standing={standingOf(row)} chosen={value?.kind === "source" && value.source === row.source.id} onOpen={close} list={list}
              onPick={() => pick({ kind: "source", source: row.source.id })} stats={<GroupStats group={counted} servers={servers} now={now} hover={held(row.id)} />} />
          })}
        </CommandGroup>
      )}
      {list.state === "waiting" && <PendingOptions />}
      {offered.length > 0 && (
        <CommandGroup heading={<Head title={SINGLE_SERVERS} />}>
          {drawn.map((s) => (
            <ServerOption key={s.id} server={s} source={sourceName(s)} chosen={value?.kind === "server" && value.server === s.id} disabled={serverStanding(s) === "unsupported"} onSelect={() => pick({ kind: "server", server: s.id })}>
              {serverStanding(s) !== "usable" ? <Quiet>{STANDING_WORDS[serverStanding(s)]}</Quiet> : (
                <>
                  {s.udp === "failed" && <Quiet className="shrink-0">UDP failed</Quiet>}
                  <ServerStats server={s} now={now} hover={held(optionValue(s))} />
                </>
              )}
            </ServerOption>
          ))}
          {/* Past the search's filter and last whatever the search holds, since it stands for the matches not drawn. Pressed, the
            * highlight goes to the first of them. */}
          {drawn.length < matching.length && (
            <CommandItem forceMount value="servers:all" className="text-muted-foreground" onSelect={() => {
              const next = matching.find((s, i) => i >= MOST_SERVERS && serverStanding(s) !== "unsupported")
              setShowAll(true)
              setHighlighted(next ? optionValue(next) : "")
            }}>
              Show all {matching.length} servers
            </CommandItem>
          )}
        </CommandGroup>
      )}
    </>
  )
}

type ExitMenuProps = {
  /** Null for a route with no Exit yet. */
  value: Exit | null
  groups: GroupView[]
  servers: Map<ServerView["id"], ServerView>
  sources: SourceView[]
  builtIns: readonly BuiltInExitView[]
  /** Reusable routes, shown when `allowRoute` is true (slots only, never inside another route). */
  routes?: readonly RouteView[]
  /** Rulesets, for a route's hover summary inside the menu. */
  lists?: readonly MatchSourceView[]
  /** The slots, whose live rules say which routes have an exit offline, as the sidebar marks them. */
  slots?: readonly SlotView[]
  /** The server list's read: until it answers its servers are Pending, and once it failed its reason and Retry stand under the search. */
  list: Read<unknown>
  label?: string
  /** Optional placeholder shown when `value` is null. */
  placeholder?: string
  /** The Exits to omit from the menu, as the ones a delete takes with it. */
  exclude?: (exit: Exit) => boolean
  /** A pick is out: the menu takes no other, and the value stays at full strength, since the line under it is what waits. */
  busy?: boolean
  /** The route is applying the value: a spinner in the chevron's place. */
  pending?: boolean
  align?: "start" | "end"
  /** The trigger's look: an outline button of its own, or `ghost`, flush in a row that draws its own edges. */
  variant?: "outline" | "ghost"
  /** The card around the menu already says its Exit's fault beside it, as a tile's Offline line does, so the trigger doesn't again. */
  quietTrouble?: boolean
  className?: string
} & (
  /** A slot's menu, which picks a route too, and on the slot's own tile, for a while too (`timed`). */
  | { allowRoute: true; serverOnly?: false; onChange: (exit: Exit) => void; timed?: Timed }
  /** A route's rule or default, never another route. */
  | { allowRoute?: false; serverOnly?: false; onChange: (exit: LeafExit) => void }
  /** A proxy's Exit: through servers alone, never Direct, Block or a route. */
  | { allowRoute?: false; serverOnly: true; onChange: (exit: ServerExit) => void }
)

/** A slot tile's switch for a while: the switch that holds now, if one does, and what a pick, Keep and Revert now send. */
type Timed = {
  revert: SlotRevert | null
  onPickTimed: (exit: Exit, seconds: HoldSeconds) => void
  onKeep: () => void
  onRevertNow: () => void
}

/** How long a pick holds, as the footer offers it: for good, or one of the daemon's holds. */
type Hold = "always" | HoldSeconds
const HOLDS: readonly Hold[] = ["always", ...HOLD_SECONDS]

/** A held Enter's repeats press nothing: the Enter that opened the menu lands in its search, never on the band's Keep or Revert. */
const noRepeat = (e: KeyEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** The band over a slot's search while a timed switch holds: how long is left, then Keep and Revert, each naming where it leaves
 * the slot, in the order and the words of the timer's card on the tile. */
function TimedBand({ revert, current, back, now, onKeep, onRevertNow }: { revert: SlotRevert; current: string; back: string; now: number; onKeep: () => void; onRevertNow: () => void }) {
  const left = timeLeft(revert.at, now)
  /* In the menu a phone gets, Keep and Revert take a line of their own under how long is left, and a line each where they don't fit
   * side by side. */
  return (
    <div data-slot="timed-band" className="flex h-11 min-w-0 shrink-0 items-center gap-1.5 border-b px-3 @max-[24rem]/menu:h-auto @max-[24rem]/menu:flex-col @max-[24rem]/menu:items-stretch @max-[24rem]/menu:py-2">
      <span className="shrink-0 text-xs pointer-coarse:text-sm font-medium whitespace-nowrap tabular-nums" aria-label={`Temporary, reverts in ${left.heard}`}>Temporary · {left.shown} left</span>
      <span className="ml-auto flex min-w-0 items-center gap-1 @max-[24rem]/menu:ml-0 @max-[24rem]/menu:flex-wrap @max-[24rem]/menu:*:flex-auto">
        <Button type="button" size="sm" variant="outline" className="min-w-0" title={`Keep ${current}`} onKeyDown={noRepeat} onClick={onKeep}>
          <span className="truncate">Keep {current}</span>
        </Button>
        <Button type="button" size="sm" variant="secondary" className="min-w-0" title={`Revert to ${back}`} onKeyDown={noRepeat} onClick={onRevertNow}>
          <Undo2Icon aria-hidden /><span className="truncate">Revert to {back}</span>
        </Button>
      </span>
    </div>
  )
}

/** The line under a slot's menu that says how long its next pick holds: Switch for. A hold writes nothing: the pick after it does.
 * `hint` says where a pick for a while goes back to. */
function HoldFooter({ hold, hint = null, onHold }: { hold: Hold; hint?: string | null; onHold: (hold: Hold) => void }) {
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 px-1.5 py-0.5 text-xs pointer-coarse:text-sm">
      <Quiet className="shrink-0">Switch for</Quiet>
      <ToggleGroup type="single" variant="outline" size="sm" spacing={0} aria-label="Switch for" value={String(hold)} className="w-fit shrink-0"
        onValueChange={(value) => { const h = HOLDS.find((x) => String(x) === value); if (h !== undefined) onHold(h) }}>
        {HOLDS.map((h) => <ToggleGroupItem key={h} value={String(h)} className={cn("justify-center text-xs pointer-coarse:text-sm tabular-nums", h !== "always" && "min-w-10")}>{holdName(h)}</ToggleGroupItem>)}
      </ToggleGroup>
      {hint && <Quiet className="min-w-0 truncate" title={hint}>{hint}</Quiet>}
    </div>
  )
}

const holdName = (hold: Hold) => (hold === "always" ? "Always" : holdWords(hold))

/** Assigns an Exit: a route (on slots), a group, a source, All servers, one server, Direct or Block, which a proxy's menu leaves out.
 * A slot's tile passes `timed`: a footer then offers a pick for a while, and a band over the search, while one holds, Keep and the way
 * back. A pick of the Exit a timed switch returns to goes back now; of the Exit it is on, Always keeps it and a hold starts it again. */
export function ExitMenu(props: ExitMenuProps) {
  const { value, groups, servers, sources, routes = [], list, label, placeholder = "Select exit", busy = false, pending = false, variant = "outline", quietTrouble = false, className } = props
  const failed = failureOf(list)
  const exits = useStandings()
  const trouble = exitTrouble(value, props, exits.standings)
  const [opened, setOpened] = useState<Opened>(null)
  const [hold, setHold] = useState<Hold>("always")
  const words = (exit: Exit) => exitWords(exit, groups, sources, servers, routes)
  const pool = value === null ? null : poolKind(value, sources)
  return (
    <Picker busy={busy} onOpenChange={(on) => { if (on) setHold("always"); setOpened(null) }}>
      <PickerTrigger variant={variant} label={label} pending={pending} className={className}>
        <span className="flex min-w-0 items-center gap-1.5">
          {value?.kind === "direct" && <GlobeIcon className="text-muted-foreground" aria-hidden />}
          {value?.kind === "block" && <BanIcon className="text-muted-foreground" aria-hidden />}
          {/* A troubled Exit keeps its kind's muted mark, and its trouble's one mark follows its name, which the trouble's words name on
            * hover, unless the card around it says the fault already. */}
          {value?.kind === "route" && <EntityMark kind="route" />}{pool !== null && <EntityMark kind={pool} />}
          {value?.kind === "server" && servers.get(value.server) && <Flag code={(servers.get(value.server) as ServerView).country.code} />}
          {value === null ? <Quiet className="truncate">{placeholder}</Quiet>
            : value.kind === "server" && list.state === "waiting" ? <Skeleton aria-label="Loading server…" className="h-2 w-20 rounded-full" />
            : value.kind === "server" && !servers.has(value.server) && failed ? <FaultIcon tone="bad" muted />
            : <span className="truncate" title={words(value)}>{words(value)}</span>}
          {trouble !== null && !quietTrouble && <span data-slot="exit-trouble" title={trouble.words} className="flex shrink-0"><FaultIcon tone={trouble.tone} /></span>}
        </span>
      </PickerTrigger>
      <PickerContent floor="32rem" align={props.align}>
        <ExitMenuContent menu={props} exits={exits} opened={opened} setOpened={setOpened} hold={hold} setHold={setHold} words={words} />
      </PickerContent>
    </Picker>
  )
}

/** The trouble of the Exit a menu is on, as the menu's own option for it says it: a route's, a source's or a group's worst, or All
 * servers holding none. A server's state stands in its own dot and segment, so it has none here. */
function exitTrouble(value: Exit | null, { groups, sources, builtIns, routes = [], lists = [], slots = [] }: ExitMenuProps, standings: ReturnType<typeof useStandings>["standings"]): Trouble | null {
  switch (value?.kind) {
    case "route": {
      const route = routes.find((r) => r.id === value.route)
      return route ? worstTrouble(routeTroubles(route, { slots, builtIns, groups, sources, lists })) : null
    }
    case "group": return worstTrouble(standings.get(`group:${value.group}`)?.troubles ?? [])
    case "source": return worstTrouble(standings.get(`source:${value.source}`)?.troubles ?? [])
    case "all": return builtIns.find((b) => b.id === "all")?.resolved.length === 0 ? { kind: "empty", tone: "bad", words: "No servers" } : null
    default: return null
  }
}

/** The Exit menu's popover: the band of a timed switch, the search, the server list's failed read, the options and Switch for.
 * A tap or a click on an option's card's face closes the card and does nothing else: the card stands outside the menu's frame,
 * and its click would reach its row through React's tree and pick it. */
function ExitMenuContent({ menu: props, exits, opened, setOpened, hold, setHold, words }: {
  menu: ExitMenuProps; exits: ReturnType<typeof useStandings>; opened: Opened; setOpened: (o: Opened | ((was: Opened) => Opened)) => void; hold: Hold; setHold: (hold: Hold) => void; words: (exit: Exit) => string
}) {
  const { value, groups, servers, sources, builtIns, routes = [], lists = [], slots = [], allowRoute = false, serverOnly = false, list, exclude } = props
  const { search, highlighted, setHighlighted, setOpen } = usePicker()
  const failed = failureOf(list)
  const cards = optionCards(highlighted, setHighlighted, opened, setOpened)
  const now = useNow()
  const timed = props.allowRoute ? props.timed : undefined
  /* Where a timed pick goes back to: the Exit a switch that holds returns to, or the one the slot is on. */
  const base = timed?.revert?.exit ?? value
  const close = () => setOpen(false)
  const pick = (exit: Exit) => {
    close()
    if (props.allowRoute && props.timed) {
      const { revert, onPickTimed, onKeep, onRevertNow } = props.timed
      if (revert !== null && sameExit(exit, revert.exit)) return onRevertNow()
      if (value !== null && sameExit(exit, value)) {
        if (revert === null) return
        return hold === "always" ? onKeep() : onPickTimed(exit, hold)
      }
      return hold === "always" ? props.onChange(exit) : onPickTimed(exit, hold)
    }
    if (value !== null && sameExit(exit, value)) return
    if (props.allowRoute) props.onChange(exit)
    else if (props.serverOnly) { if (isServerExit(exit)) props.onChange(exit) }
    else if (exit.kind !== "route") props.onChange(exit)
  }
  return (
    <PickerList label="Exits" onKeyDown={(e) => setOpened(moves(e) ? { by: "keys" } : endKeys)} onPointerMove={() => setOpened(endKeys)} onPointerDown={() => setOpened(endKeys)}
      onClickCapture={(e) => {
        if (e.target instanceof Node && e.currentTarget.contains(e.target)) return
        e.stopPropagation()
        setOpened(null)
      }}
      header={timed?.revert && value !== null && <TimedBand revert={timed.revert} current={words(value)} back={words(timed.revert.exit)} now={now} onKeep={() => { close(); timed.onKeep() }} onRevertNow={() => { close(); timed.onRevertNow() }} />}
      failed={failed && <FailedList what="Server list" read={failed} />}
      /* Only a list that has read says no match: while it reads or failed, its waiting or its failure says why a search finds nothing. */
      empty={list.state === "read" && !failed && <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>}
      footer={timed && <HoldFooter hold={hold} onHold={setHold} hint={hold !== "always" && base !== null ? `Pick an exit · then back to ${words(base)}` : null} />}>
      <ExitOptions value={value} exclude={exclude} pick={pick} close={close} groups={groups} servers={servers} sources={sources} builtIns={builtIns} routes={routes} lists={lists} slots={slots} allowRoute={allowRoute} serverOnly={serverOnly} list={list} search={search} cards={cards} exits={exits} now={now} />
    </PickerList>
  )
}
