import { useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent as KeyEvent, type ReactNode, type SyntheticEvent } from "react"
import { flushSync } from "react-dom"
import { Link } from "react-router"
import { BanIcon, CheckIcon, ChevronsUpDownIcon, CircleXIcon, GlobeIcon, InfoIcon, SplitIcon, Undo2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { defaultFilter } from "cmdk"
import { CommandEmpty, CommandGroup, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Flag } from "@/components/flag"
import { NoMatch, ReadFailed, failureOf, type FailedRead, type Read } from "@/components/page"
import { ListSearch, Menu, moves, searchOf } from "@/components/pickers"
import { splitRouteTroubles, useStandings, type Exitable, type Standing } from "@/components/nav"
import { cardLines, GroupDot, RatingDot, STABILITY_HEADER, StabilityMark } from "@/components/server"
import { ageLine, PingFigures, Quiet, RatingMark, Toned, TONE_TEXT } from "@/components/status"
import { Fact, OptionFact, type Held } from "@/components/card"
import { stabilityOf, type Stability } from "@/lib/failures"
import { counted, countryName, holdWords, timeLeft } from "@/lib/format"
import { pingAge, serverStanding, STANDING_WORDS } from "@/lib/health"
import { useNow } from "@/lib/clock"
import { groupState, UNRATED, type Trouble } from "@/lib/troubles"
import { HOLD_SECONDS, isServerExit, type BuiltInExitView, type HoldSeconds, type SlotRevert, type Exit, type GroupView, type LeafExit, type RuleListView, type ServerExit, type ServerView, type SlotView, type SourceView, type SplitRouteView } from "@/lib/schema"
import { exitServers, exitWords, listName, sameExit, type OwnerExit } from "@/lib/slots"
import { cn } from "@/lib/utils"

/* The Servers table's facts, in its order, both against the right edge: a group's dot sums up the rest, with the reason on hover.
 * One width per column, so groups and servers line up. In the menu a phone gets, Ping is the p50 alone, as the table's is on a
 * phone, so a name keeps at least 182px of a 358px menu. Stability is wider where its header has room for its ⓘ. */
const COL = { ping: "w-24 @max-[24rem]/menu:w-12", stability: "w-20 @max-[24rem]/menu:w-16" }
const PING_WIDE = "@max-[24rem]/menu:hidden"
const CELLS = "flex shrink-0 items-center justify-end text-right whitespace-nowrap tabular-nums [&>span]:shrink-0"
/* The item adds its own invisible check after the row, which would push the columns out of line with the headers. */
export const NO_TRAILING_CHECK = "[&>svg:last-child]:hidden"

/** The Exit the route is on: its row in the medium weight beside the violet check, so cmdk's highlight, on the first row as the
 * menu opens, is never taken for it. */
const current = (chosen: boolean, ...classes: Parameters<typeof cn>) => ({ "data-current": chosen || undefined, className: cn(NO_TRAILING_CHECK, chosen && "font-medium", ...classes) })

/** What starts an option: its dot, or Direct's and Block's mark, and on the picked option the check in its place, so the check
 * takes no room of its own from the name. */
function Lead({ chosen, children }: { chosen: boolean; children: ReactNode }) {
  return <span className="flex w-2 shrink-0 justify-center">{chosen ? <CheckIcon className="text-primary size-3.5 shrink-0" aria-hidden /> : children}</span>
}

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

/** Which of the menu's cards is open, held by the menu so one is open at a time. `held` gives a card its state. */
function useOptionCards() {
  const [highlighted, setHighlighted] = useState("")
  const [opened, setOpened] = useState<Opened>(null)
  const held = (card: string): Held => ({
    open: opened?.by === "keys" ? highlighted === card : opened?.card === card,
    onOpenChange: (on) => setOpened((o) => (on ? { by: "trigger", card } : o?.by === "trigger" && o.card === card ? null : o)),
  })
  return { highlighted, setHighlighted, setOpened, held }
}
type OptionCards = ReturnType<typeof useOptionCards>

/** An option's Ping and Stability under one card, in the columns' order, which opens over either cell. The option's words carry
 * the card's sentence. Its tap area is the row's height. */
function Stats({ health, age, stability, hover }: { health: ServerView["health"] | null; age: string | null; stability: Stability; hover: Held }) {
  const lines = [...cardLines(stability), ...(age ? [ageLine(`Ping measured ${age}`, age)] : [])]
  const p50 = health?.pingP50Ms ?? null
  const p95 = health?.pingP95Ms ?? null
  const ping = p50 === null || p95 === null ? "—" : <PingFigures p50={p50} p95={p95} p95ClassName={PING_WIDE} />
  return (
    <OptionFact lines={lines} side="right" {...hover} className={cn(CELLS, "-my-1.5 py-1.5")}>
      <span className={cn(COL.ping, (age !== null || ping === "—") && "text-muted-foreground")}>{ping}</span>
      <span className={cn(COL.stability, "flex justify-end")}><StabilityMark stability={stability} /></span>
      <span className="sr-only">{stability.heard}</span>
    </OptionFact>
  )
}

function ServerStats({ server, now, hover }: { server: ServerView; now: number; hover: Held }) {
  return <Stats health={server.health} age={pingAge(server.health, now)} stability={stabilityOf(server.health, now)} hover={hover} />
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
        <CommandItem key={width} forceMount disabled value={`reading:${width}`} className={NO_TRAILING_CHECK}>
          <Lead chosen={false}><RatingMark rating="none" /></Lead>
          <Skeleton className={cn("h-2 rounded-full", width)} />
          <span className="flex-1" />
          <PendingStats />
        </CommandItem>
      ))}
    </CommandGroup>
  )
}

/** A number its read never brought: the muted cross where the spinner stood, and nothing of its stability, which wasn't read. */
const FailedStats = () => (
  <span className={CELLS}>
    <span className={cn(COL.ping, "text-muted-foreground flex justify-end")}><CircleXIcon aria-hidden className="size-3.5" /></span>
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
    <span className={cn("truncate", muted && "text-muted-foreground")}>{name}</span>
    {held > 0 && <Quiet className="shrink-0 whitespace-pre"> · {held}</Quiet>}
  </span>
)

const ALL: OwnerExit = { kind: "all" }

/** All servers, first under Sources when there are two or more. With none it can't be picked and has no page to open, so it says so alone. */
function AllOption({ all, servers, chosen, stats, onPick, list }: { all: BuiltInExitView; servers: Map<ServerView["id"], ServerView>; chosen: boolean; stats: ReactNode; onPick: () => void; list: Read<unknown> }) {
  const empty = all.resolved.length === 0
  return (
    <CommandItem {...current(chosen, empty && "items-start")} value="all" keywords={[all.name, "all sources"]} disabled={empty} onSelect={onPick}>
      <span className="flex h-[1.625em] shrink-0 items-center"><Lead chosen={chosen}><GroupDot state={groupState(all, list.state === "read" ? servers : null)} said={empty ? ["No servers"] : undefined} /></Lead></span>
      <span className="flex min-w-0 flex-1 flex-col">
        <PoolName name={all.name} held={all.resolved.length} muted={empty} />
        {empty && <Toned tone="bad">No servers</Toned>}
      </span>
      {empty ? null : list.state === "read" ? stats : list.state === "failed" ? <FailedStats /> : <PendingStats />}
    </CommandItem>
  )
}

/** A source or group in the menu, with its dot and, when it can't be picked, its Trouble words on a line of their own under its
 * name, as the list entry has them, so a name is cut only by its own length. An Exit with no servers can't be picked: Open stands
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
  if (standing.dot.kind === "first") {
    return (
      <CommandItem {...current(chosen)} value={row.id} keywords={[row.name]} disabled>
        <Lead chosen={chosen}><GroupDot state={standing.dot} /></Lead>
        <span className="text-muted-foreground min-w-0 flex-1 truncate">{row.name}</span>
        <PendingStats />
      </CommandItem>
    )
  }
  return (
    <CommandItem {...current(chosen, empty && "items-start")} value={row.id} keywords={[row.name]}
      onSelect={() => { if (!empty) onPick() }}>
      <span className="flex h-[1.625em] shrink-0 items-center"><Lead chosen={chosen}><GroupDot state={standing.dot} said={empty ? standing.troubles.map((t) => t.words) : undefined} /></Lead></span>
      <span className="flex min-w-0 flex-1 flex-col">
        <PoolName name={row.name} held={held} muted={empty} />
        {empty && standing.troubles.length > 0 && (
          <span className="text-muted-foreground">{standing.troubles.map((t, i) => <span key={t.kind} className={TONE_TEXT[t.tone]}>{i > 0 && " · "}{t.words}</span>)}</span>
        )}
      </span>
      {empty ? (
        <Button asChild size="sm" variant="outline" className="self-center">
          <Link to={row.to} onClick={(e) => { e.stopPropagation(); onOpen() }}>Open</Link>
        </Button>
      ) : list.state === "read" ? stats : list.state === "failed" ? <FailedStats /> : <PendingStats />}
    </CommandItem>
  )
}

/** What a menu's search matches a server by. */
const optionValue = (server: ServerView) => `server:${server.id}`
const optionKeywords = (server: ServerView, source: string) => [server.label, source, ...(server.country.code ? [countryName(server.country.code), server.country.code] : [])]

/** A server as the menu lists it: its dot, its flag, its name and source on one line, or up to two in the menu a phone gets, the
 * source giving way first and both whole on hover, and what the menu puts at its end, level with the first line. */
function ServerOption({ server, source, chosen = false, children, ...item }: {
  server: ServerView; source: string; chosen?: boolean; children: ReactNode
} & Omit<ComponentProps<typeof CommandItem>, "value" | "keywords" | "children" | "className">) {
  return (
    <CommandItem {...current(chosen, "items-start")} value={optionValue(server)} keywords={optionKeywords(server, source)} {...item}>
      <span className="flex h-[1.625em] shrink-0 items-center gap-2"><Lead chosen={chosen}><RatingDot server={server} /></Lead><Flag code={server.country.code} /></span>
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
      </span>
      {children}
    </CommandItem>
  )
}

/** The read of a menu's list that failed, under its search and outside the list, so cmdk's highlight, filter and groups never
 * meet it: the reason and Retry on one line, whatever the search holds. Retry has the menu's keys (`Menu`). It holds
 * the keys only while it can act: once its read is out, or the read lands and it goes, they are back in the search. Named for
 * what it lists, as a dialog's failed row stands in its named section. */
function FailedList({ what, read: failed }: ListFailure) {
  const row = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = row.current
    const giveBack = () => { if (el?.contains(document.activeElement)) searchOf(el)?.focus() }
    if (failed.retrying) giveBack()
    return giveBack
  }, [failed.retrying])
  return (
    <div ref={row} role="group" aria-label={what} className="flex min-h-9 items-center px-3.5 pt-1">
      <ReadFailed {...failed} place="row" />
    </div>
  )
}

/** The failed read of what a menu lists, and the name of what that is. */
type ListFailure = { what: string; read: FailedRead }

/** A key or a press part that comes to a menu fading out ends there: the menu does nothing with it, and nothing under it hears it. */
const takeNothing = (e: SyntheticEvent<HTMLElement>) => {
  if (e.currentTarget.dataset.state !== "closed") return
  e.preventDefault()
  e.stopPropagation()
}
const CLOSING_TAKES_NOTHING = {
  onKeyDownCapture: takeNothing, onPointerDownCapture: takeNothing, onPointerUpCapture: takeNothing,
  onMouseDownCapture: takeNothing, onMouseUpCapture: takeNothing, onClickCapture: takeNothing,
}

/** A menu's frame: the popover a phone gets 16px in from its edges, the search, the failed read of what it lists if it failed, and
 * the list in what's left of the screen, with one card of its rows open at a time. A tap or a click on that card's face closes it
 * and does nothing else: the card stands outside the menu's frame, and its click would reach its row through React's tree and
 * pick it. Every pick in the menu closes it, and from its first pick the menu takes no other: closed, by a pick or any other way,
 * it fades as every popover does and takes no key or press until it has gone. The popover's own state says the menu is closing,
 * so the rule needs no word from a pick, and a list a pick leaves open, as a filter's checklist, takes its next pick. Opened, the
 * menu has the keys in its search, opened again as it fades too, where the popover, still mounted, gives the focus nothing; its
 * highlight is on the option picked now, scrolled into sight. */
function MenuFrame({ open, search, setSearch, cards, failed = null, align = "start", header, footer, children }: {
  open: boolean; search: string; setSearch: (search: string) => void; cards: OptionCards; failed?: ListFailure | null
  align?: "start" | "end"
  /** A band over the search, in sight whatever the list scrolls to or the search holds. */
  header?: ReactNode
  /** A line under the list, in sight whatever the list scrolls to. */
  footer?: ReactNode
  children: ReactNode
}) {
  const { setOpened, setHighlighted } = cards
  const content = useRef<HTMLDivElement>(null)
  /* On a touch screen the keyboard a focused search brings up would cover the menu, so there the menu itself takes the keys and a
   * tap in the search brings the keyboard. */
  const toSearch = () => {
    if (matchMedia(TOUCH).matches) content.current?.focus({ preventScroll: true })
    else content.current?.querySelector<HTMLElement>("[cmdk-input]")?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    if (!open) return
    toSearch()
    /* It opens on the Exit picked now, highlighted and scrolled to the list's middle, so the reader sees where they are first: a
     * frame on, once cmdk has highlighted its first row. */
    const frame = requestAnimationFrame(() => {
      const row = content.current?.querySelector<HTMLElement>("[cmdk-item][data-current]:not([data-disabled=true])")
      const value = row?.getAttribute("data-value")
      const list = row?.closest<HTMLElement>("[cmdk-list]")
      if (!row || !value || !list) return
      flushSync(() => setHighlighted(value))
      const [at, box] = [row.getBoundingClientRect(), list.getBoundingClientRect()]
      list.scrollTop += at.top - box.top - (box.height - at.height) / 2
    })
    return () => cancelAnimationFrame(frame)
  }, [open, setHighlighted])
  return (
    /* The popover's own first focus would land on the band's first button, Keep on a timed switch, where a held Enter keeps it:
     * the search takes it instead. */
    <PopoverContent ref={content} align={align} collisionPadding={16} className="@container/menu max-h-(--radix-popover-content-available-height) w-[min(32rem,calc(100vw-2rem))] p-0"
      onOpenAutoFocus={(e) => { e.preventDefault(); toSearch() }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        const input = e.currentTarget.querySelector<HTMLInputElement>("[cmdk-input]")
        if (!input) return
        if (moves(e) || (e.key === "Enter" && !e.repeat)) {
          e.preventDefault()
          input.focus({ preventScroll: true })
          input.dispatchEvent(new window.KeyboardEvent("keydown", { key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, bubbles: true, cancelable: true }))
        } else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault()
          input.focus({ preventScroll: true })
          setSearch(search + e.key)
        } else if (e.key === "Backspace" && search !== "") {
          e.preventDefault()
          input.focus({ preventScroll: true })
          setSearch(search.slice(0, -1))
        }
      }}
      {...CLOSING_TAKES_NOTHING}>
      <Menu className="min-h-0" highlighted={cards.highlighted} onHighlight={cards.setHighlighted} onKeyDown={(e) => setOpened(moves(e) ? { by: "keys" } : endKeys)} onPointerMove={() => setOpened(endKeys)} onPointerDown={() => setOpened(endKeys)}
        onClickCapture={(e) => {
          if (e.target instanceof Node && e.currentTarget.contains(e.target)) return
          e.stopPropagation()
          setOpened(null)
        }}>
        {header}
        <ListSearch placeholder="Search" label="Search exits" value={search} onValueChange={setSearch} />
        {failed && <FailedList {...failed} />}
        {/* The frame stands in what's left of the screen, and the list alone gives way, so the band, the search and the footer
         * stay whole however the footer wraps. */}
        <CommandList className="max-h-[min(30rem,75vh)] min-h-0">
          {children}
        </CommandList>
        {footer && <div data-slot="menu-footer" className="mt-1 flex border-t px-1 pt-1 pb-0">{footer}</div>}
      </Menu>
    </PopoverContent>
  )
}

/** The most servers the Exit menu draws before Show all: the first listed, or the best matches of a search. A list no longer than
 * this is drawn whole and filtered by cmdk. */
const MOST_SERVERS = 80

/** The most rules a split route's hover card lists inside the Exit menu. */
const MOST_SPLIT_PREVIEW = 6

/** A split route option in the Exit menu, showing its rule count and fallback exit, with its rules breakdown on hover or highlight. */
function SplitOption({ splitRoute, chosen, trouble, groups, sources, servers, ruleLists, hover, onPick }: {
  splitRoute: SplitRouteView; chosen: boolean; trouble: Trouble | null; groups: GroupView[]; sources: SourceView[]; servers: Map<ServerView["id"], ServerView>; ruleLists: readonly RuleListView[]
  hover: Held; onPick: () => void
}) {
  const defaultWords = exitWords(splitRoute.default, groups, sources, servers)
  const summary = splitRoute.rules.length > 0 ? `${counted(splitRoute.rules.length, "rule")} · ${defaultWords}` : defaultWords
  const troubled = trouble !== null
  const lines = () => [
    ...splitRoute.rules.slice(0, MOST_SPLIT_PREVIEW).map((rule) => {
      const [list, exit] = [listName(rule.list, ruleLists), exitWords(rule.exit, groups, sources, servers)]
      return { words: `${list} → ${exit}`, drawn: <span>{list}<Quiet> → </Quiet>{exit}</span> }
    }),
    ...(splitRoute.rules.length > MOST_SPLIT_PREVIEW ? [{ words: `+ ${splitRoute.rules.length - MOST_SPLIT_PREVIEW} more`, drawn: <Quiet>+ {splitRoute.rules.length - MOST_SPLIT_PREVIEW} more</Quiet> }] : []),
    { words: `Everything else → ${defaultWords}`, drawn: <span><Quiet>Everything else → </Quiet>{defaultWords}</span> },
  ]
  return (
    <CommandItem {...current(chosen)} value={`split:${splitRoute.id}`} keywords={[splitRoute.name, "split", defaultWords]} onSelect={onPick}>
      <Lead chosen={chosen}><SplitIcon className={cn("-mx-0.5 size-3.5", troubled ? "text-destructive" : "text-muted-foreground")} aria-hidden /></Lead>
      <span className="min-w-0 flex-1 truncate">{splitRoute.name}</span>
      <OptionFact lines={lines} side="right" {...hover} className="-my-1.5 flex shrink-0 items-center py-1.5">
        {/* Its trouble in words before the rest, so the red mark is never all that says it. */}
        <Quiet className="shrink-0 tabular-nums">{trouble && <><Toned tone={trouble.tone}>{trouble.words}</Toned> · </>}{summary}</Quiet>
      </OptionFact>
    </CommandItem>
  )
}

/** What the Exit menu lists, for as long as it is on screen: a closed menu works out none of it, and one fading out keeps it. Its
 * reads are the menu's, so opening it reads nothing again. */
function ExitOptions({ value, exclude, pick, close, groups, servers, sources, builtIns, splitRoutes, ruleLists, slots, allowSplit, serverOnly, list, search, cards, exits: { rows, standings }, now }: Pick<ExitMenuProps, "value" | "exclude" | "groups" | "servers" | "sources" | "builtIns" | "list"> & {
  splitRoutes: readonly SplitRouteView[]; ruleLists: readonly RuleListView[]; slots: readonly SlotView[]; allowSplit: boolean; serverOnly: boolean
  pick: (exit: Exit) => void; close: () => void; search: string; cards: OptionCards; exits: Pick<ReturnType<typeof useStandings>, "rows" | "standings">; now: number
}) {
  const { held, setHighlighted } = cards
  const [showAll, setShowAll] = useState(false)
  const listed = useMemo(() => exitServers(servers.values()), [servers])
  const kept = (exit: Exit) => !exclude?.(exit)
  const splitRows = allowSplit ? splitRoutes.filter((sr) => kept({ kind: "split", split: sr.id })) : []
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
        <CommandItem {...current(value?.kind === "direct")} value="direct" keywords={["Direct"]} onSelect={() => pick({ kind: "direct" })}>
          <Lead chosen={value?.kind === "direct"}><GlobeIcon className="text-muted-foreground -mx-0.5" aria-hidden /></Lead>
          <span className="flex-1">Direct</span>
        </CommandItem>
        <CommandItem {...current(value?.kind === "block")} value="block" keywords={["Block"]} onSelect={() => pick({ kind: "block" })}>
          <Lead chosen={value?.kind === "block"}><BanIcon className="text-muted-foreground -mx-0.5" aria-hidden /></Lead>
          <span className="flex-1">Block</span>
        </CommandItem>
      </CommandGroup>}
      {splitRows.length > 0 && (
        <CommandGroup heading="Split routes">
          {splitRows.map((sr) => (
            <SplitOption key={sr.id} splitRoute={sr} chosen={value?.kind === "split" && value.split === sr.id}
              trouble={splitRouteTroubles(sr, { slots, builtIns, groups, sources })[0] ?? null} groups={groups} sources={sources} servers={servers} ruleLists={ruleLists}
              hover={held(`split:${sr.id}`)} onPick={() => pick({ kind: "split", split: sr.id })} />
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
            <CommandItem forceMount value="servers:all" className={cn(NO_TRAILING_CHECK, "text-muted-foreground")} onSelect={() => {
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
  /** Reusable split routes, shown when `allowSplit` is true (slots only, never inside another split route). */
  splitRoutes?: readonly SplitRouteView[]
  /** Rule lists, for split-route hover summaries inside the menu. */
  ruleLists?: readonly RuleListView[]
  /** The slots, whose live rules say which split routes have an exit offline, as the sidebar marks them. */
  slots?: readonly SlotView[]
  /** The server list's read: until it answers its servers are Pending, and once it failed its reason and Retry stand under the search. */
  list: Read<unknown>
  label?: string
  /** Optional placeholder shown when `value` is null. */
  placeholder?: string
  /** The Exits to omit from the menu, as the ones a delete takes with it. */
  exclude?: (exit: Exit) => boolean
  /** Marks the combobox invalid when a field still needs a value. */
  invalid?: boolean
  /** A pick is out: the menu takes no other, and the value stays at full strength, since the line under it is what waits. */
  busy?: boolean
  /** The route is applying the value: a spinner in the chevron's place. */
  pending?: boolean
  align?: "start" | "end"
  /** The trigger's look: an outline button of its own, or `ghost`, flush in a row that draws its own edges. */
  variant?: "outline" | "ghost"
  className?: string
} & (
  /** A slot's menu, which picks a split route too, and on the slot's own tile, for a while too (`timed`). */
  | { allowSplit: true; serverOnly?: false; onChange: (exit: Exit) => void; timed?: Timed }
  /** A split route's rule or default, never another split route. */
  | { allowSplit?: false; serverOnly?: false; onChange: (exit: LeafExit) => void }
  /** A proxy's Exit: through servers alone, never Direct, Block or a split route. */
  | { allowSplit?: false; serverOnly: true; onChange: (exit: ServerExit) => void }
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

/** A screen whose pointer is a finger. */
const TOUCH = "(pointer: coarse)"

/** A held Enter's repeats press nothing: the Enter that opened the menu lands in its search, never on the band's Keep or Revert. */
const noRepeat = (e: KeyEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** The band over a slot's search while a timed switch holds: how long is left, then Keep and Revert, each naming where it leaves
 * the slot, in the order and the words of the timer's card on the tile. */
function TimedBand({ revert, current, back, now, onKeep, onRevertNow }: { revert: SlotRevert; current: string; back: string; now: number; onKeep: () => void; onRevertNow: () => void }) {
  const bandRef = useRef<HTMLDivElement>(null)
  const inBand = useRef(false)
  useLayoutEffect(() => {
    const band = bandRef.current
    const content = band?.closest<HTMLElement>("[data-slot=popover-content]")
    return () => {
      const active = document.activeElement
      if (content && (band?.contains(active) || (inBand.current && (active === null || active === document.body)))) {
        const target = matchMedia(TOUCH).matches ? content : content.querySelector<HTMLElement>("[cmdk-input]")
        target?.focus({ preventScroll: true })
      }
    }
  }, [])
  const left = timeLeft(revert.at, now)
  return (
    <div ref={bandRef} data-slot="timed-band" className="flex h-11 min-w-0 shrink-0 items-center gap-1.5 border-b px-3"
      onFocusCapture={() => { inBand.current = true }}
      onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) inBand.current = false }}>
      <span className="shrink-0 text-xs font-medium whitespace-nowrap tabular-nums" aria-label={`Temporary, reverts in ${left.heard}`}>Temporary · {left.shown} left</span>
      <span className="ml-auto flex min-w-0 items-center gap-1">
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
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 px-1.5 py-0.5 text-xs">
      <Quiet className="shrink-0">Switch for</Quiet>
      <ToggleGroup type="single" variant="outline" size="sm" spacing={0} aria-label="Switch for" value={String(hold)} className="w-fit shrink-0"
        onValueChange={(value) => { const h = HOLDS.find((x) => String(x) === value); if (h !== undefined) onHold(h) }}>
        {HOLDS.map((h) => <ToggleGroupItem key={h} value={String(h)} className={cn("justify-center text-xs tabular-nums", h !== "always" && "min-w-10")}>{holdName(h)}</ToggleGroupItem>)}
      </ToggleGroup>
      {hint && <Quiet className="min-w-0 truncate" title={hint}>{hint}</Quiet>}
    </div>
  )
}

const holdName = (hold: Hold) => (hold === "always" ? "Always" : holdWords(hold))

/** Assigns an Exit: a split route (on slots), a group, a source, All servers, one server, Direct or Block, which a proxy's menu leaves out.
 * A slot's tile passes `timed`: a footer then offers a pick for a while, and a band over the search, while one holds, Keep and the way
 * back. A pick of the Exit a timed switch returns to goes back now; of the Exit it is on, Always keeps it and a hold starts it again. */
export function ExitMenu(props: ExitMenuProps) {
  const { value, groups, servers, sources, builtIns, splitRoutes = [], ruleLists = [], slots = [], allowSplit = false, serverOnly = false, list, label, placeholder = "Select exit", exclude, invalid = false, busy = false, pending = false, align, variant = "outline", className } = props
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const failed = failureOf(list)
  const cards = useOptionCards()
  const { setOpened } = cards
  const exits = useStandings()
  const now = useNow()
  const words = (exit: Exit) => exitWords(exit, groups, sources, servers, splitRoutes)
  const timed = props.allowSplit ? props.timed : undefined
  /* Where a timed pick goes back to: the Exit a switch that holds returns to, or the one the slot is on. */
  const base = timed?.revert?.exit ?? value
  const [hold, setHold] = useState<Hold>("always")
  const toggle = (on: boolean) => {
    if (on && busy) return
    if (on) setHold("always")
    setOpen(on)
    setOpened(null)
  }
  const pick = (exit: Exit) => {
    toggle(false)
    setSearch("")
    if (props.allowSplit && props.timed) {
      const { revert, onPickTimed, onKeep, onRevertNow } = props.timed
      if (revert !== null && sameExit(exit, revert.exit)) return onRevertNow()
      if (value !== null && sameExit(exit, value)) {
        if (revert === null) return
        return hold === "always" ? onKeep() : onPickTimed(exit, hold)
      }
      return hold === "always" ? props.onChange(exit) : onPickTimed(exit, hold)
    }
    if (value !== null && sameExit(exit, value)) return
    if (props.allowSplit) props.onChange(exit)
    else if (props.serverOnly) { if (isServerExit(exit)) props.onChange(exit) }
    else if (exit.kind !== "split") props.onChange(exit)
  }
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Button type="button" variant={variant} role="combobox" aria-expanded={open} aria-label={label} aria-disabled={busy || undefined} aria-invalid={invalid || undefined}
          className={cn("min-w-0 justify-between font-normal", busy && (variant === "outline" ? "cursor-default hover:bg-transparent dark:hover:bg-input/30" : "cursor-default hover:bg-transparent dark:hover:bg-transparent"), className)}>
          <span className="flex min-w-0 items-center gap-1.5">
            {value?.kind === "direct" && <GlobeIcon className="text-muted-foreground" aria-hidden />}
            {value?.kind === "block" && <BanIcon className="text-muted-foreground" aria-hidden />}
            {value?.kind === "split" && <SplitIcon className="text-muted-foreground" aria-hidden />}
            {value?.kind === "server" && servers.get(value.server) && <Flag code={(servers.get(value.server) as ServerView).country.code} />}
            {value === null ? <Quiet className="truncate">{placeholder}</Quiet>
              : value.kind === "server" && list.state === "waiting" ? <Skeleton aria-label="Loading server…" className="h-2 w-20 rounded-full" />
              : value.kind === "server" && !servers.has(value.server) && failed ? <CircleXIcon className="text-muted-foreground" aria-hidden />
              : <span className="truncate">{words(value)}</span>}
          </span>
          {pending ? <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground" /> : <ChevronsUpDownIcon className="text-muted-foreground" aria-hidden />}
        </Button>
      </PopoverTrigger>
      <MenuFrame open={open} search={search} setSearch={setSearch} cards={cards} failed={failed && { what: "Server list", read: failed }} align={align}
        header={timed?.revert && value !== null && <TimedBand revert={timed.revert} current={words(value)} back={words(timed.revert.exit)} now={now} onKeep={() => { toggle(false); timed.onKeep() }} onRevertNow={() => { toggle(false); timed.onRevertNow() }} />}
        footer={timed && <HoldFooter hold={hold} onHold={setHold}
          hint={hold !== "always" && base !== null ? `Pick an exit · then back to ${words(base)}` : null} />}>
        {list.state === "read" && !failed && <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>}
        <ExitOptions value={value} exclude={exclude} pick={pick} close={() => toggle(false)} groups={groups} servers={servers} sources={sources} builtIns={builtIns} splitRoutes={splitRoutes} ruleLists={ruleLists} slots={slots} allowSplit={allowSplit} serverOnly={serverOnly} list={list} search={search} cards={cards} exits={exits} now={now} />
      </MenuFrame>
    </Popover>
  )
}
