import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type SyntheticEvent } from "react"
import { Link, useNavigate } from "react-router"
import { BanIcon, CheckIcon, ChevronsUpDownIcon, CircleXIcon, GlobeIcon, InfoIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { defaultFilter, useCommandState } from "cmdk"
import { CommandEmpty, CommandGroup, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Flag } from "@/components/flag"
import { NoMatch, ReadFailed, failureOf, type FailedRead, type Read } from "@/components/page"
import { ListSearch, Menu, moves, searchOf } from "@/components/pickers"
import { useStandings, type Exitable, type Standing } from "@/components/nav"
import { cardLines, GroupDot, RatingDot, STABILITY_HEADER, StabilityMark } from "@/components/server"
import { ageLine, PingFigures, Quiet, RatingMark, Toned, TONE_TEXT } from "@/components/status"
import { besideMenu, Fact, OptionFact, type Held } from "@/components/card"
import { stabilityOf, type Stability } from "@/lib/failures"
import { countryName } from "@/lib/format"
import { pingAge, serverStanding, STANDING_WORDS } from "@/lib/health"
import { useNow } from "@/lib/clock"
import { groupState, noServers, UNRATED } from "@/lib/troubles"
import type { BuiltInExitView, Exit, GroupView, ServerView, SourceView } from "@/lib/schema"
import { exitServers, exitWords, sameExit, type OwnerExit } from "@/lib/slots"
import { cn } from "@/lib/utils"

/* The Servers table's facts, in its order, both against the right edge: a group's dot sums up the rest, with the reason on hover.
 * One width per column, so groups and servers line up. In the menu a phone gets, Ping is the p50 alone, as the table's is on a
 * phone, so a name keeps at least 182px of a 358px menu. */
export const COL = { ping: "w-24 @max-[24rem]/menu:w-12", stability: "w-[4.75rem] @max-[24rem]/menu:w-14" }
const PING_WIDE = "@max-[24rem]/menu:hidden"
export const CELLS = "flex shrink-0 items-center justify-end text-right whitespace-nowrap tabular-nums [&>span]:shrink-0"
/* A card stands beside the menu, level with its option or its section's header, so it covers neither. */
const BESIDE_OPTION = besideMenu("[cmdk-item]")
const BESIDE_HEAD = besideMenu("[cmdk-group-heading]")
const BESIDE_COLUMNS = besideMenu("[data-slot=menu-columns]")
/* The item adds its own invisible check after the row, which would push the columns out of line with the headers. */
export const NO_TRAILING_CHECK = "[&>svg:last-child]:hidden"
/** Highlights the currently selected option distinctly from keyboard/hover focus (`bg-muted`). */
const CHOSEN_ROW = "bg-brand/10 font-medium data-selected:bg-brand/15"

/** What starts an option: its status dot or Direct/Block mark — always kept visible even when selected. */
export function Lead({ children }: { chosen?: boolean; children: ReactNode }) {
  return <span className="flex w-2.5 shrink-0 justify-center">{children}</span>
}

const ChosenMark = () => <CheckIcon className="text-brand ml-1.5 size-3.5 shrink-0" aria-hidden />

/** The side of the menu its cards open on, when there is room beside it: away from what the menu hangs over. */
type FactSide = "left" | "right"
const MenuFactSide = createContext<FactSide>("right")

/** A section's header: its name, and Ping and Stability over their cells. A name that wraps keeps them on its last line. */
export function Head({ title }: { title: ReactNode }) {
  const side = useContext(MenuFactSide)
  return (
    <span className="flex items-end">
      <span className="flex-1 self-center">{title}</span>
      <span className={CELLS}>
        <span className={COL.ping}>Ping<span className={PING_WIDE}> p50 / p95</span></span>
        <Fact lines={STABILITY_HEADER} label="Stability" side={side} beside={BESIDE_HEAD} className={cn(COL.stability, "-my-1.5 shrink-0 flex-row items-center justify-end gap-1")}>
          <InfoIcon aria-hidden className="text-muted-foreground/70 size-3 shrink-0 @max-[24rem]/menu:hidden" />
          <span>Stability</span>
        </Fact>
      </span>
    </span>
  )
}

/** Which of the menu's cards is open and why: the keyboard's, which is the highlighted option's, or the one card its trigger
 * opened, by the pointer, a tap or the focus. One state, so the last of the two to act has the only open card. */
type Opened = { by: "keys" } | { by: "trigger"; card: string } | null
const endKeys = (o: Opened): Opened => (o?.by === "keys" ? null : o)

/** Which of the menu's cards is open, held by the menu so one is open at a time: an option's, or that of a control on an option's
 * foot, as a pick's chip. `held` gives a card its state. */
export function useOptionCards() {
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
 * the card's sentence. Its tap area is the row's height. `answer` stands in the Ping cell in place of the ping: a Test's answer
 * or its spinner. */
function Stats({ health, age, stability, hover, answer }: { health: ServerView["health"] | null; age: string | null; stability: Stability; hover: Held; answer?: ReactNode }) {
  const side = useContext(MenuFactSide)
  const lines = [...cardLines(stability), ...(age ? [ageLine(`Ping measured ${age}`, age)] : [])]
  const p50 = health?.pingP50Ms ?? null
  const p95 = health?.pingP95Ms ?? null
  const ping = answer ?? (p50 === null || p95 === null ? "—" : <PingFigures p50={p50} p95={p95} p95ClassName={PING_WIDE} />)
  return (
    <OptionFact lines={lines} side={side} beside={BESIDE_OPTION} {...hover} className={cn(CELLS, "-my-1.5 py-1.5")}>
      <span className={cn(COL.ping, (age !== null || ping === "—") && "text-muted-foreground")}>{ping}</span>
      <span className={cn(COL.stability, "flex justify-end")}><StabilityMark stability={stability} /></span>
      <span className="sr-only">{stability.heard}</span>
    </OptionFact>
  )
}

export function ServerStats({ server, now, hover, answer }: { server: ServerView; now: number; hover: Held; answer?: ReactNode }) {
  const age = pingAge(server.health, now)
  return <Stats health={server.health} age={answer ? null : age} stability={stabilityOf(server.health, now)} hover={hover} answer={answer} />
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
    <CommandGroup forceMount heading={SINGLE_SERVERS}>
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

/** No server to have numbers: dashes in Ping and Stability so offline pools align cleanly with the legend. */
const Dashes = () => (
  <span className={CELLS}>
    <Quiet className={COL.ping}>—</Quiet>
    <Quiet className={COL.stability}><span aria-hidden>—</span><span className="sr-only">No server</span></Quiet>
  </span>
)

/** A pool's name, and how many servers it holds beside it, which no long name cuts. */
const PoolName = ({ name, held, tag, chosen = false, muted = false }: { name: string; held: number; tag?: string; chosen?: boolean; muted?: boolean }) => (
  <span className="flex min-w-0 items-center">
    <span className={cn("truncate", muted && "text-muted-foreground")}>{name}</span>
    {held > 0 && <Quiet className="shrink-0 whitespace-pre"> · {held}</Quiet>}
    {tag && <span className="bg-muted text-muted-foreground ml-1.5 shrink-0 rounded px-1.5 py-0.5 text-[10px] leading-none">{tag}</span>}
    {chosen && <ChosenMark />}
  </span>
)

const ALL: OwnerExit = { kind: "all" }

/** All servers, its own top-level pool above Groups. With none it can't be picked and has no page to open, so it says so alone. */
function AllOption({ all, servers, chosen, stats, onPick, list }: { all: BuiltInExitView; servers: Map<ServerView["id"], ServerView>; chosen: boolean; stats: ReactNode; onPick: () => void; list: Read<unknown> }) {
  const empty = all.resolved.length === 0
  return (
    <CommandItem className={cn(NO_TRAILING_CHECK, "items-start", chosen && CHOSEN_ROW)} value="all" keywords={[all.name, "all sources"]} disabled={empty} onSelect={onPick}>
      <span className="flex h-5 shrink-0 items-center"><Lead><GroupDot state={groupState(all, list.state === "read" ? servers : null)} /></Lead></span>
      <span className="flex min-w-0 flex-1 flex-col">
        <PoolName name={all.name} held={all.resolved.length} chosen={chosen} muted={empty} />
        {empty ? <Toned tone="bad">No servers</Toned> : <Quiet className="text-[11px] leading-tight">Failover across all sources</Quiet>}
      </span>
      {empty ? null : list.state === "read" ? stats : list.state === "failed" ? <FailedStats /> : <PendingStats />}
    </CommandItem>
  )
}

/** A source or group in the menu, with its dot and, when it can't be picked, its Trouble words on a line of their own under its
 * name, as the list entry has them, so a name is cut only by its own length. An Exit with no servers can't be picked: Open stands
 * at its end, and a press anywhere on it, or Enter, opens its page, as Open does. Open is no stop of its own, since the row is.
 * A source whose first refresh runs can't be picked either, and is Pending: its faint dot, and a spinner and a skeleton where its
 * numbers will stand. */
function ExitOption({ row, standing, chosen, stats, onPick, onOpen, list }: {
  row: Exitable; standing: Standing; chosen: boolean; stats: ReactNode; onPick: () => void; onOpen: () => void; list: Read<unknown>
}) {
  const navigate = useNavigate()
  const held = row.kind === "group" ? row.group.resolved.length : row.source.resolved.length
  /* A source has none when its standing says so, which counts present servers once the server list answers, as the daemon
   * does. A group's are its own rule's, read with the view. */
  const empty = row.kind === "group" ? row.group.resolved.length === 0 : noServers(standing.troubles)
  if (standing.dot.kind === "first") {
    return (
      <CommandItem className={NO_TRAILING_CHECK} value={row.id} keywords={[row.name]} disabled>
        <Lead><GroupDot state={standing.dot} /></Lead>
        <span className="text-muted-foreground min-w-0 flex-1 truncate">{row.name}</span>
        <PendingStats />
      </CommandItem>
    )
  }
  const down = !empty && standing.dot.rating === "bad"
  return (
    <CommandItem className={cn(NO_TRAILING_CHECK, (empty || down) && "items-start", chosen && CHOSEN_ROW)} value={row.id} keywords={[row.name]}
      onSelect={() => { if (!empty) return onPick(); onOpen(); navigate(row.to) }}>
      <span className="flex h-5 shrink-0 items-center"><Lead><GroupDot state={standing.dot} /></Lead></span>
      <span className="flex min-w-0 flex-1 flex-col">
        <PoolName name={row.name} held={held} chosen={chosen} muted={empty} />
        {empty && standing.troubles.length > 0 && (
          <span className="text-muted-foreground">{standing.troubles.map((t, i) => <span key={t.kind} className={TONE_TEXT[t.tone]}>{i > 0 && " · "}{t.words}</span>)}</span>
        )}
        {down && <Toned tone="bad" className="text-[11px] leading-tight">{chosen ? "No server up · traffic blocked" : "No server up · would block traffic"}</Toned>}
      </span>
      {empty ? (
        /* The row's own press opens the page, so Open's click stops before it and the page opens once. */
        <Button asChild size="sm" variant="outline" className="self-center">
          <Link to={row.to} tabIndex={-1} onClick={(e) => { e.stopPropagation(); onOpen() }}>Open</Link>
        </Button>
      ) : down ? <Dashes /> : list.state === "read" ? stats : list.state === "failed" ? <FailedStats /> : <PendingStats />}
    </CommandItem>
  )
}

/** What a menu's search matches a server by. */
const optionValue = (server: ServerView) => `server:${server.id}`
const optionKeywords = (server: ServerView, source: string) => [server.label, source, ...(server.country.code ? [countryName(server.country.code), server.country.code] : [])]

/** A server as a menu lists it: its dot, its flag, a mark before its name where the menu has one,
 * its name and source on one line, or up to two in the menu a phone gets, the source giving way first and both whole on hover, and
 * what the menu puts at its end, level with the first line. */
export function ServerOption({ server, source, chosen = false, mark, badge, under, foot, className, children, ...item }: {
  server: ServerView; source: string; chosen?: boolean; mark?: ReactNode; badge?: ReactNode; under?: ReactNode; foot?: ReactNode; children: ReactNode
} & Omit<ComponentProps<typeof CommandItem>, "value" | "keywords" | "children">) {
  const lead = <><Lead><RatingDot server={server} /></Lead><Flag code={server.country.code} />{mark}</>
  const value = optionValue(server)
  const keywords = optionKeywords(server, source)
  return (
    <>
      <CommandItem className={cn(NO_TRAILING_CHECK, "items-start", chosen && CHOSEN_ROW, className)} value={value} keywords={keywords} {...item}>
        <span className="flex h-5 shrink-0 items-center gap-2">{lead}</span>
        {/* The middle tag truncates before the source name so the provider stays visible. */}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center" title={`${server.label} · ${source}`}>
            <span className="flex min-w-0 items-baseline @max-[24rem]/menu:block @max-[24rem]/menu:line-clamp-2 @max-[24rem]/menu:[overflow-wrap:anywhere]">
              <span data-slot="option-name" className="min-w-0 @min-[24rem]/menu:truncate">
                {server.name?.remarks && server.name.tag
                  ? <>{server.name.remarks}<Quiet> · {server.name.tag}</Quiet>{server.number === null ? "" : ` ${server.number}`}</>
                  : server.label}
              </span>
              <Quiet className="shrink-0 whitespace-pre"> · {source}</Quiet>
            </span>
            {badge}
            {chosen && <ChosenMark />}
          </span>
          {under}
        </span>
        {children}
      </CommandItem>
      {foot && <OptionFoot value={value} keywords={keywords} lead={lead}>{foot}</OptionFoot>}
    </>
  )
}

/** An option's last line, which holds a control: outside the option, so the control is no part of the option's press or of its
 * disabled state, and level with it, from the name's column to the row's end, 4px under its first line. It goes with its option
 * when the search hides it, by cmdk's own filter. */
function OptionFoot({ value, keywords, lead, children }: { value: string; keywords: string[]; lead: ReactNode; children: ReactNode }) {
  const search = useCommandState((state) => state.search)
  if (search && defaultFilter(value, search, keywords) <= 0) return null
  return (
    <div data-slot="option-foot" className="-mt-0.5 flex gap-2 px-2.5 pb-1.5 text-xs/relaxed @max-[24rem]/menu:mt-0">
      <span aria-hidden className="invisible flex shrink-0 gap-2">{lead}</span>
      {children}
    </div>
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
 * menu has the keys in its search, opened again as it fades too, where the popover, still mounted, gives the focus nothing. */
export function MenuFrame({ open, search, setSearch, searchPlaceholder = "Search", header, cards, failed = null, align = "start", factSide = "right", footer, children }: {
  open: boolean; search: string; setSearch: (search: string) => void; searchPlaceholder?: string; header?: ReactNode; cards: OptionCards; failed?: ListFailure | null
  align?: "start" | "end"; factSide?: FactSide
  /** A line under the list, in sight whatever the list scrolls to. */
  footer?: ReactNode
  children: ReactNode
}) {
  const { setOpened } = cards
  const content = useRef<HTMLDivElement>(null)
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null)
  const [more, setMore] = useState(false)
  const syncMore = () => {
    setMore(listEl !== null && listEl.scrollHeight > listEl.clientHeight + 2 && listEl.scrollTop + listEl.clientHeight < listEl.scrollHeight - 2)
  }
  useLayoutEffect(() => {
    if (open) content.current?.querySelector<HTMLElement>("[cmdk-input]")?.focus({ preventScroll: true })
  }, [open])
  useLayoutEffect(() => {
    if (!open || !listEl) return
    const check = () => setMore(listEl.scrollHeight > listEl.clientHeight + 2 && listEl.scrollTop + listEl.clientHeight < listEl.scrollHeight - 2)
    check()
    const raf = requestAnimationFrame(check)
    const observer = new ResizeObserver(check)
    observer.observe(listEl)
    if (listEl.firstElementChild) observer.observe(listEl.firstElementChild)
    return () => { cancelAnimationFrame(raf); observer.disconnect() }
  }, [open, listEl, search])
  useLayoutEffect(() => {
    if (!open || !listEl) return
    listEl.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]')?.scrollIntoView({ block: "nearest" })
  }, [open, listEl])
  return (
    <PopoverContent ref={content} align={align} collisionPadding={24} className="@container/menu w-[min(32rem,calc(100vw-2rem))] p-0" {...CLOSING_TAKES_NOTHING}>
      <Menu highlighted={cards.highlighted} onHighlight={cards.setHighlighted} onKeyDown={(e) => setOpened(moves(e) ? { by: "keys" } : endKeys)} onPointerMove={() => setOpened(endKeys)} onPointerDown={() => setOpened(endKeys)}
        onClickCapture={(e) => {
          if (e.target instanceof Node && e.currentTarget.contains(e.target)) return
          e.stopPropagation()
          setOpened(null)
        }}>
        {header}
        <ListSearch placeholder={searchPlaceholder} value={search} onValueChange={setSearch} />
        {failed && <FailedList {...failed} />}
        {/* What's left of the screen after the search and footer. Cuts mid-row to cue scrolling alongside the bottom fade. */}
        <div className="relative">
          <CommandList ref={setListEl} onScroll={syncMore} className={cn("max-h-[min(30.5rem,calc(var(--radix-popover-content-available-height)-3.5rem))]", footer && "max-h-[min(21.25rem,calc(var(--radix-popover-content-available-height)-7.5rem))]")}>
            <MenuFactSide value={factSide}>{children}</MenuFactSide>
          </CommandList>
          {more && <div aria-hidden className="from-popover via-popover/75 pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t to-transparent" />}
        </div>
        {footer && <div data-slot="menu-footer" className="mt-1 flex border-t pt-1">{footer}</div>}
      </Menu>
    </PopoverContent>
  )
}

/** Sticky Ping / Stability column bar placed inside CommandList below Direct/Block so section headings never repeat it. */
function ColumnBar() {
  const side = useContext(MenuFactSide)
  return (
    <div data-slot="menu-columns" className="bg-popover text-muted-foreground border-border/50 sticky top-0 z-10 flex items-center justify-end border-b px-3.5 pt-1.5 pb-1 text-xs font-medium">
      <span className={CELLS}>
        <span className={COL.ping}>Ping<span className={PING_WIDE}> p50 / p95</span></span>
        <Fact lines={STABILITY_HEADER} label="Stability" side={side} beside={BESIDE_COLUMNS} className={cn(COL.stability, "-my-1.5 shrink-0 flex-row items-center justify-end gap-1")}>
          <InfoIcon aria-hidden className="text-muted-foreground/70 size-3 shrink-0 @max-[24rem]/menu:hidden" />
          <span>Stability</span>
        </Fact>
      </span>
    </div>
  )
}

/** The cmdk data-value of an Exit, so opening ExitMenu highlights the current selection instead of Direct. */
function exitItemValue(exit: Exit | null): string {
  if (!exit) return ""
  switch (exit.kind) {
    case "direct": return "direct"
    case "block": return "block"
    case "all": return "all"
    case "group": return `group:${exit.group}`
    case "source": return `source:${exit.source}`
    case "server": return `server:${exit.server}`
  }
}

/** The most servers the Exit menu draws before Show all: the first listed, or the best matches of a search. A list no longer than
 * this is drawn whole and filtered by cmdk. */
const MOST_SERVERS = 80

/** What the Exit menu lists, for as long as it is on screen: a closed menu works out none of it, and one fading out keeps it. Its
 * reads are the menu's, so opening it reads nothing again. */
function ExitOptions({ value, exclude, pick, close, groups, servers, sources, builtIns, list, search, cards, exits: { rows, standings }, now }: Pick<ExitMenuProps, "value" | "exclude" | "groups" | "servers" | "sources" | "builtIns" | "list"> & {
  pick: (exit: Exit) => void; close: () => void; search: string; cards: OptionCards; exits: Pick<ReturnType<typeof useStandings>, "rows" | "standings">; now: number
}) {
  const { held, setHighlighted } = cards
  const [showAll, setShowAll] = useState(false)
  const listed = useMemo(() => exitServers(servers.values()).toSorted((a, b) => (a.health.score ?? Infinity) - (b.health.score ?? Infinity)), [servers])
  const sourceRows = rows.flatMap((r) => (r.kind === "source" && sources.some((x) => x.id === r.source.id) && !(exclude?.kind === "source" && exclude.source === r.source.id) ? [r] : []))
  const groupRows = rows.flatMap((r) => (r.kind === "group" && groups.some((g) => g.id === r.group.id) && !(exclude?.kind === "group" && exclude.group === r.group.id) ? [r] : []))
  /* With one source All servers is that source. Picked, it stays in sight, whatever is left of the sources. */
  const onAll = value?.kind === "all"
  const all = builtIns.find((b) => b.id === "all")
  const allShown = all && (onAll || (sources.length >= 2 && all.resolved.length > 0)) ? all : null
  const standingOf = (row: Exitable): Standing => standings.get(row.id) ?? { dot: UNRATED, troubles: [] }
  const sourceName = (s: ServerView) => sources.find((x) => x.id === s.source)?.name ?? "Removed"
  const capped = listed.length > MOST_SERVERS && !showAll
  /* cmdk ranks only what is drawn, so a capped search is ranked here first, by cmdk's own score. */
  const matching = !capped || search === "" ? listed
    : listed.map((s) => ({ s, score: defaultFilter(optionValue(s), search, optionKeywords(s, sourceName(s))) })).filter((x) => x.score > 0).toSorted((a, b) => b.score - a.score).map((x) => x.s)
  const drawn = capped ? matching.slice(0, MOST_SERVERS) : matching
  const hasStats = Boolean(allShown || groupRows.length > 0 || sourceRows.length > 0 || listed.length > 0 || list.state === "waiting")
  return (
    <>
      <CommandGroup>
        <CommandItem className={cn(NO_TRAILING_CHECK, value?.kind === "direct" && CHOSEN_ROW)} value="direct" keywords={["Direct"]} onSelect={() => pick({ kind: "direct" })}>
          <Lead><GlobeIcon className="text-muted-foreground -mx-0.5" aria-hidden /></Lead>
          <span className="flex flex-1 items-center">Direct{value?.kind === "direct" && <ChosenMark />}</span>
          <span aria-hidden className="text-muted-foreground shrink-0">Direct to WAN</span>
        </CommandItem>
        <CommandItem className={cn(NO_TRAILING_CHECK, value?.kind === "block" && CHOSEN_ROW)} value="block" keywords={["Block"]} onSelect={() => pick({ kind: "block" })}>
          <Lead><BanIcon className="text-muted-foreground -mx-0.5" aria-hidden /></Lead>
          <span className="flex flex-1 items-center">Block{value?.kind === "block" && <ChosenMark />}</span>
          <span aria-hidden className="text-muted-foreground shrink-0">Drop traffic</span>
        </CommandItem>
      </CommandGroup>
      {hasStats && <ColumnBar />}
      {allShown && (
        <CommandGroup>
          <AllOption all={allShown} chosen={onAll} onPick={() => pick(ALL)} list={list} servers={servers} stats={<GroupStats group={allShown} servers={servers} now={now} hover={held("all")} />} />
        </CommandGroup>
      )}
      {groupRows.length > 0 && (
        <CommandGroup heading="Groups">
          {groupRows.map((row) => (
            <ExitOption key={row.id} row={row} standing={standingOf(row)} chosen={value?.kind === "group" && value.group === row.group.id} onOpen={close} list={list}
              onPick={() => pick({ kind: "group", group: row.group.id })} stats={<GroupStats group={row.group} servers={servers} now={now} hover={held(row.id)} />} />
          ))}
        </CommandGroup>
      )}
      {sourceRows.length > 0 && (
        <CommandGroup heading="Sources">
          {sourceRows.map((row) => {
            const counted = { ...row.source, resolved: listed.filter((s) => s.source === row.source.id).map((s) => s.id) }
            return <ExitOption key={row.id} row={row} standing={standingOf(row)} chosen={value?.kind === "source" && value.source === row.source.id} onOpen={close} list={list}
              onPick={() => pick({ kind: "source", source: row.source.id })} stats={<GroupStats group={counted} servers={servers} now={now} hover={held(row.id)} />} />
          })}
        </CommandGroup>
      )}
      {list.state === "waiting" && <PendingOptions />}
      {listed.length > 0 && (
        <CommandGroup heading={SINGLE_SERVERS}>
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
  onChange: (exit: Exit) => void
  groups: GroupView[]
  servers: Map<ServerView["id"], ServerView>
  sources: SourceView[]
  builtIns: readonly BuiltInExitView[]
  /** The server list's read: until it answers its servers are Pending, and once it failed its reason and Retry stand under the search. */
  list: Read<unknown>
  label?: string
  /** Optional placeholder shown when `value` is null. */
  placeholder?: string
  /** Optional Exit to omit from the menu (for example a group or source being deleted). */
  exclude?: Exit
  /** Quiet inline prefix inside the button (e.g. "Default" on split-routed slot tiles). */
  prefix?: string
  /** A pick is out: the menu takes no other, and the value stays at full strength, since the line under it is what waits. */
  busy?: boolean
  align?: "start" | "end"
  factSide?: FactSide
  className?: string
}

/** Assigns an Exit: a group, a source, All servers, one server, Direct or Block. */
export function ExitMenu({ value, onChange, groups, servers, sources, builtIns, list, label, placeholder = "Select exit", exclude, prefix, busy = false, align, factSide, className }: ExitMenuProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const failed = failureOf(list)
  const cards = useOptionCards()
  const { setOpened, setHighlighted } = cards
  const exits = useStandings()
  const now = useNow()
  const toggle = (on: boolean) => {
    if (on && busy) return
    setOpen(on)
    setOpened(null)
    if (on) setHighlighted(exitItemValue(value))
  }
  const pick = (exit: Exit) => {
    toggle(false)
    setSearch("")
    if (value === null || !sameExit(exit, value)) onChange(exit)
  }
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" role="combobox" aria-expanded={open} aria-label={label} aria-disabled={busy || undefined} className={cn("min-w-0 justify-between font-normal", className)}>
          <span className="flex min-w-0 items-center gap-1.5">
            {prefix && <Quiet className="shrink-0">{prefix} ·</Quiet>}
            {value?.kind === "direct" && <GlobeIcon className="text-muted-foreground" aria-hidden />}
            {value?.kind === "block" && <BanIcon className="text-muted-foreground" aria-hidden />}
            {value?.kind === "server" && servers.get(value.server) && <Flag code={(servers.get(value.server) as ServerView).country.code} />}
            {value === null ? <Quiet className="truncate">{placeholder}</Quiet>
              : value.kind === "server" && list.state === "waiting" ? <Skeleton aria-label="Loading server…" className="h-2 w-20 rounded-full" />
              : value.kind === "server" && !servers.has(value.server) && failed ? <CircleXIcon className="text-muted-foreground" aria-hidden />
              : <span className="truncate">{exitWords(value, groups, sources, servers)}</span>}
          </span>
          <ChevronsUpDownIcon className="text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      <MenuFrame open={open} search={search} setSearch={setSearch} searchPlaceholder="Search exits" cards={cards} failed={failed && { what: "Server list", read: failed }} align={align} factSide={factSide}>
        {list.state === "read" && !failed && <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>}
        <ExitOptions value={value} exclude={exclude} pick={pick} close={() => toggle(false)} groups={groups} servers={servers} sources={sources} builtIns={builtIns} list={list} search={search} cards={cards} exits={exits} now={now} />
      </MenuFrame>
    </Popover>
  )
}
