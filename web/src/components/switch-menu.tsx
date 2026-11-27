import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react"
import { Link } from "react-router"
import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, ChevronDownIcon, TimerIcon, Undo2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { Popover, PopoverTrigger } from "@/components/ui/popover"
import { Spinner } from "@/components/ui/spinner"
import { NoMatch } from "@/components/page"
import { moves, searchOf } from "@/components/pickers"
import { ServerName } from "@/components/server"
import { Head, HoldFooter, MenuFrame, ServerOption, ServerStats, useOptionCards } from "@/components/exit-menu"
import { TestAnswer } from "@/components/server-details"
import { Tip } from "@/components/card"
import { LAST_KNOWN, Quiet, Toned } from "@/components/status"
import { actions } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { drawnServer, heldPick, listed, ownerOf, ownerUsages, pinHold, poolOnline, switchBand, usageName, usageRoute, type Owner, type OwnerExit, type OwnerUsage, type SwitchBand } from "@/lib/slots"
import { holdWords, ms, wearsOff } from "@/lib/format"
import { pingPair, testWords } from "@/lib/health"
import { useControls } from "@/lib/use-write"
import type { Phase } from "@/lib/write"
import { HOLD_SECONDS, type HoldSeconds, type LineageId, type Preferred, type ProbeResult, type RuleListView, type ServerView, type SlotView, type SourceView, type SplitRouteView, type View } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** The refusals about the owner, not the server picked: their toast names the group or source. */
const OWNER_REFUSALS: ReadonlySet<string> = new Set(["groupGone", "sourceGone", "ownerIdle"])

/** Which line's menu of its owner's servers is open on the board, or in a slot's routing sheet, so every line of that owner there
 * lights with it. A line is named by its slot, and a rule's by its slot and itself. */
type OpenMenu = [string | null, Dispatch<SetStateAction<string | null>>]
const OpenMenuContext = createContext<OpenMenu | null>(null)

export function OpenMenus({ children }: { children: ReactNode }) {
  const open = useState<string | null>(null)
  return <OpenMenuContext.Provider value={open}>{children}</OpenMenuContext.Provider>
}

function useOpenMenu(): OpenMenu {
  const open = useContext(OpenMenuContext)
  if (!open) throw new Error("A server line stands inside OpenMenus")
  return open
}

/** The owner's pick while it holds, gone at its end to the moment rather than at the clock's next half minute. */
function useHeldPick(preferred: Preferred | null, now: number): Preferred | null {
  const [over, setOver] = useState<string | null>(null)
  const held = heldPick(preferred, now)
  const ends = held?.endsAt ?? null
  useEffect(() => {
    if (ends === null) return
    const end = setTimeout(() => setOver(ends), Date.parse(ends) - Date.now())
    return () => clearTimeout(end)
  }, [ends])
  return held && held.endsAt !== over ? held : null
}

/** A route's line by name, unless its holder names its lines another way. */
export const usageKey = ({ slot, rule }: OwnerUsage): string => (rule ? `${slot.id}:${rule.id}` : slot.id)

/** The server a press of the owner is out for, whichever of its lines sent it: its way names the line, then the server or `unpick`. */
export function pressedServer({ phase, way }: { phase: Phase; way: string | null }): LineageId | null {
  const out = phase === "out" && way !== null ? way.slice(way.indexOf(" ") + 1) : null
  return out === null || out === "unpick" ? null : (out as LineageId)
}


/** What the line's control says while a manual pick holds: a pick moves the owner's routes to the server for 1, 4 or 24 hours, and
 * the daemon still moves them off it when it fails. */
const manualTitle = (left: string) => `Manual · ends ${left} (failover stays active)`
const switchFor = (server: string, seconds: HoldSeconds) => `Switch to ${server} for ${holdWords(seconds)} (failover stays active)`
/** What is left of a manual pick, as a timed switch's timer says it: "4h left". */
const manualLeft = (ends: string) => `${ends.replace(/^in /, "")} left`

/** How long the menu's next pick holds as it opens with none holding: the shortest, for a quick way around a blocked or slow server. */
const DEFAULT_HOLD: HoldSeconds = 3600

/** The chevron that says the control opens the owner's servers, or a spinner in its place while the line moves or Back to Auto is out. */
function OpenMark({ spins }: { spins: boolean }) {
  if (spins) return <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5 shrink-0 motion-reduce:animate-none" />
  return <ChevronDownIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
}

/** What is left of a manual pick, as a timed switch's segment says it: the timer and "4h left". The control's label says it whole. */
function ManualLeft({ left }: { left: string }) {
  return (
    <span data-slot="manual-left" aria-hidden className="flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums">
      <TimerIcon className="text-foreground size-3.5 shrink-0" />{left}
    </span>
  )
}

/** Where a server line stands: a tile's whole last row, a segment of a rule's Exit in its button group, or a pool's page heading. */
export type SwitchLook = "row" | "segment" | "heading"

/** What a line draws: its readout, or, given what is left of a manual pick that holds ("4h left"), the readout for that. */
type Readout = ReactNode | ((manual: string | null) => ReactNode)

/** Whatever line of an owner pressed it, the owner's one write: a press of a server, or Back to Auto. `mine` names the line, so
 * its spinner and its Switching are its own. */
function usePoolPress(owner: Owner, servers: Map<LineageId, ServerView>, mine: string) {
  const controls = useControls()
  const action = actions.switchTo(owner.exit)
  const press = controls.shown(action)
  const busy = press.phase === "out"
  const clearing = busy && press.way === `${mine}unpick`
  const waits = busy && !clearing
  return {
    press, clearing, waits,
    /* Half strength is for another line's Back to Auto: a line landed while a press is out takes no press at full strength. */
    dimmed: waits && pressedServer(press) === null,
    /** Presses `server` for `seconds`, and says whether the press went out. */
    choose: (server: LineageId, seconds: HoldSeconds): boolean => controls.press(action, { server, seconds }, {
      what: servers.get(server)?.label ?? owner.view.name, way: mine + server,
      refused: (refusal) => (OWNER_REFUSALS.has(refusal.reason) ? { what: owner.view.name, open: undefined } : undefined),
    }) !== null,
    clear: (held: Preferred) => controls.press(actions.unpick(owner.exit), held, { what: servers.get(held.server)?.label ?? owner.view.name, way: `${mine}unpick` }),
  }
}

/** A route's server line on a group, a source or All servers: one control that opens the owner's servers. On a tile it is the
 * row's whole width, `children` the server's flag, name and ping, then the chevron. While a manual pick holds, the timer and what
 * is left of it stand before the chevron, and `children` drawn for it keeps the name its width. As a `segment` of a rule's Exit it
 * is one outline button, its content and the chevron, and the timer alone while a pick holds. As a pool page's `heading` it is an
 * outline button of its own width. `shows` is what the line says, for its name. One write per owner is out at a time, a press or
 * Back to Auto, whichever line it came from. From a press until its slot lands the line is Switching: the chevron's place spins and
 * the control takes no press, its card says it, and the control stays this one element, so the reader's focus stays on it through
 * the press, the landing and a failure. A held Enter's or Space's repeats open nothing. While Back to Auto is out its line spins
 * in the chevron's place once its menu is closed, and every other line of the owner stands at half strength and takes no press.
 * While one line's menu is open, every control of its owner takes the open one's ground. */
export function SwitchLine({ menuKey, keyOf = usageKey, owner, slots, splitRoutes, ruleLists, servers, sources, shows, lastKnown = false, moving = false, look = "row", className, align, children }: {
  menuKey: string
  /** How this line's neighbours are named, so one's open menu lights this line. */
  keyOf?: (usage: OwnerUsage) => string
  owner: Owner; slots: readonly SlotView[]; splitRoutes?: readonly SplitRouteView[]; ruleLists: readonly RuleListView[]; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]; shows: string
  /** The line shows the server the box draws from the daemon's word alone, which its name and its card say. */
  lastKnown?: boolean
  /** The slot is switching, by the daemon's view or a press of its owner's: `children` is the server it is going to, or its
   * skeleton, and `shows` the sentence that says it. */
  moving?: boolean
  look?: SwitchLook
  className?: string
  align?: "start" | "end"
  children: Readout
}) {
  const now = useNow()
  const [openMenu, setOpenMenu] = useOpenMenu()
  const open = openMenu === menuKey
  const setOpen = (on: boolean) => setOpenMenu((at) => (on ? menuKey : at === menuKey ? null : at))
  const ownerOpen = openMenu !== null && ownerUsages(owner.exit, slots, splitRoutes).some((usage) => keyOf(usage) === openMenu)
  const pick = useHeldPick(owner.view.preferred, now)
  const lineId = useId()
  /* The line's card, which never stands over its open menu: a last known server's, or the Switching to sentence. It ends when a
   * read confirms the server: a card that goes from under the pointer hears no leave, so only a new hover opens it again. */
  const [card, setCard] = useState(false)
  if (card && !lastKnown && !moving) setCard(false)
  /* How many presses this line sent, and how many it had sent when the menu last opened: each press makes the next opening a fresh
   * menu, its search empty and Switch for on its first length, and leaves the menu it closed to fade as it was. */
  const [presses, setPresses] = useState(0)
  const [opened, setOpened] = useState(0)
  const { press, clearing, waits, dimmed, choose: send, clear } = usePoolPress(owner, servers, `${menuKey} `)
  /* The owner's last press's Test, for the minute the store keeps it, and the one the menu draws: the owner's while it is open, and
   * once it closes the one it had, so a menu fading out draws no new answer. */
  const result = press.answer
  const [drawn, setDrawn] = useState(result)
  if (open && drawn !== result) setDrawn(result)

  /* The menu closes at the press, and every line of the owner is Switching to the server from there until its slot lands. The
   * focus goes to the line's control in the same step, so from the press the keys are its own and not the fading menu's. */
  const choose = (server: LineageId, seconds: HoldSeconds) => {
    if (!send(server, seconds)) return
    setPresses((n) => n + 1)
    document.getElementById(lineId)?.focus()
    setOpen(false)
  }
  const noPress = moving || waits
  const spins = moving || (clearing && !open)
  const ends = pick && wearsOff(pick.endsAt, now)
  const left = ends && manualLeft(ends.shown)
  const named = moving ? shows : `${lastKnown ? LAST_KNOWN : "Server"} of ${owner.view.name}: ${shows}`
  const keys = (e: KeyboardEvent) => { if (e.key === " " ? e.repeat || noPress : e.key === "Enter" && e.repeat) e.preventDefault() }
  const readout = typeof children === "function" ? children(left) : children
  const control = (
    <Button id={lineId} type="button" variant={look === "row" ? "ghost" : "outline"} size={look === "heading" ? "sm" : "default"} data-slot="switch-line" data-look={look} data-manual={pick !== null || undefined}
      aria-label={ends ? `${named}. Manual, ends ${ends.heard}` : named} title={moving ? undefined : ends ? `${named} · ${manualTitle(ends.shown)}` : named}
      aria-disabled={noPress || undefined} aria-busy={spins || undefined} onKeyDown={keys}
      className={cn(
        "min-w-0 gap-1.5 font-normal tabular-nums",
        look === "row" && "hover:bg-accent dark:hover:bg-accent -mx-1.5 flex h-auto min-h-7 w-[calc(100%+0.75rem)] items-center justify-start rounded-md px-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring/50",
        look === "segment" && "bg-background hover:bg-accent/50 dark:bg-background dark:hover:bg-accent/50 justify-end px-2",
        look === "heading" && "max-w-full justify-start",
        ownerOpen && "bg-muted dark:bg-muted/50",
        noPress && (look === "row" ? "hover:bg-transparent dark:hover:bg-transparent" : "hover:bg-background dark:hover:bg-background"),
        dimmed && "opacity-50", className)}>
      {readout}
      {left && (look === "segment" ? <TimerIcon aria-hidden className="text-foreground size-3.5 shrink-0" /> : <ManualLeft left={left} />)}
      <OpenMark spins={spins} />
    </Button>
  )
  const tip = { lines: [moving ? { words: shows } : { name: LAST_KNOWN, words: shows }], opens: "hover" as const, held: { open: (lastKnown || moving) && card && !open, onOpenChange: setCard } }
  const onOpenChange = (on: boolean) => {
    /* A press or a tap on a waiting line opens its card, as Pending's does. */
    if (moving) { if (on) setCard(true); return }
    if (!(on && waits)) { setOpen(on); if (on) { setOpened(presses); setCard(false) } }
  }
  const trigger = <Tip {...tip}><PopoverTrigger asChild>{control}</PopoverTrigger></Tip>
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {/* The wrapper stays whether the line moves or not, so its control stays one element and keeps the focus. */}
      {look === "segment" ? trigger : (
        <span role={moving ? "status" : undefined} aria-label={moving ? shows : undefined} className={cn("flex min-w-0 items-center", look === "row" && "flex-1")}>{trigger}</span>
      )}
      <SwitchMenu key={opened} open={open} owner={owner} slots={slots} splitRoutes={splitRoutes} ruleLists={ruleLists} servers={servers} sources={sources} pick={pick} clearing={clearing} result={drawn} now={now}
        align={align ?? (look === "row" ? "start" : "end")} onPick={choose} onClear={clear} onClose={() => setOpen(false)} />
    </Popover>
  )
}

/** The owner's servers inside a popover that has more than them, as a split route's routes on its tile: the menu stands in the
 * popover's place with the way `back` at its top, and Esc takes that way. A press closes the popover by `onPicked`. */
export function PoolPicker({ usage, owner, view, servers, back, onPicked }: {
  usage: OwnerUsage; owner: Owner; view: View; servers: Map<LineageId, ServerView>; back: { label: string; onBack: () => void }; onPicked: () => void
}) {
  const now = useNow()
  const pick = useHeldPick(owner.view.preferred, now)
  const { press, clearing, choose, clear } = usePoolPress(owner, servers, `${usageKey(usage)} `)
  return (
    <SwitchMenu open owner={owner} slots={view.slots} splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} servers={servers} sources={view.sources} pick={pick} clearing={clearing} result={press.answer} now={now}
      align="start" back={back} onPick={(server, seconds) => { if (choose(server, seconds)) onPicked() }} onClear={clear} onClose={onPicked} />
  )
}

/** What a pool's page heading reads on its switch: the server its routes are on, its ping, or the timer while a manual pick holds;
 * Switching to while a press is out; Checking while its routes are checked; or why none carries them. */
function headingReadout(owner: Owner, usages: readonly OwnerUsage[], view: View, servers: Map<LineageId, ServerView>, pressed: LineageId | null) {
  const routes = usages.map((usage) => usageRoute(usage, view.splitRoutes))
  if (pressed !== null) {
    const to = servers.get(pressed)
    const shows = `Switching to ${to?.label ?? "server"}`
    return { shows, moving: true, readout: <Quiet className="flex min-w-0">{to ? <ServerName id={to.id} servers={servers} sources={view.sources} withProvider={false} /> : "Switching…"}</Quiet> }
  }
  const on = routes.flatMap((route) => drawnServer(route) ?? []).map((id) => servers.get(id)).find((s) => s !== undefined)
  if (on) {
    const lastKnown = routes.every((route) => route.appliedServer === null)
    const name = <ServerName id={on.id} servers={servers} sources={view.sources} withProvider={false} />
    const readout = (manual: string | null) => (
      <>
        {lastKnown ? <Quiet className="flex min-w-0">{name}</Quiet> : <span className="flex min-w-0">{name}</span>}
        <Quiet className="shrink-0 whitespace-nowrap">{manual ? ms(on.health.pingP50Ms) : pingPair(on.health)}</Quiet>
      </>
    )
    return { shows: `${on.label} · ${pingPair(on.health)}`, moving: false, lastKnown, readout }
  }
  if (routes.some((route) => route.status === "checking" || route.pending)) return { shows: "Checking…", moving: false, readout: <Quiet>Checking…</Quiet> }
  const { online, of } = poolOnline(owner.view, servers)
  if (of === 0) return { shows: "No servers", moving: false, readout: <Toned tone="bad">No servers</Toned> }
  return { shows: `Offline · ${online} of ${of} online`, moving: false, readout: <><Toned tone="bad">Offline</Toned><Quiet className="whitespace-nowrap">{online} of {of} online</Quiet></> }
}

/** A pool's switch in its page's heading, a group's, a source's or All servers': the same menu of its servers a tile's line opens,
 * on an outline button that reads where its routes are. Nothing while no route takes the pool, since a press would move none. */
export function PoolSwitchControl({ exit, view, servers }: { exit: OwnerExit; view: View; servers: Map<LineageId, ServerView> }) {
  const controls = useControls()
  const owner = ownerOf(exit, view)
  const usages = ownerUsages(exit, view.slots, view.splitRoutes)
  const pressed = owner ? pressedServer(controls.shown(actions.switchTo(owner.exit))) : null
  if (!owner || usages.length === 0) return null
  const { shows, moving, lastKnown = false, readout } = headingReadout(owner, usages, view, servers, pressed)
  return (
    <OpenMenus>
      <span data-slot="pool-switch" className="flex min-w-0">
        <SwitchLine look="heading" menuKey={`heading:${exit.kind}`} owner={owner} slots={view.slots} splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} servers={servers} sources={view.sources}
          shows={shows} moving={moving} lastKnown={lastKnown}>
          {readout}
        </SwitchLine>
      </span>
    </OpenMenus>
  )
}

/** A held Enter's repeats press nothing: Enter clicks a button at its keydown, so a key held from a row's press would switch, and
 * one held on Back to Auto would land on whatever takes the focus after it. */
const noRepeat = (e: KeyboardEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** The band atop the menu, above its search and outside its list, so it never moves and is in sight whatever the list scrolls to or
 * the search holds: the manual pick that holds, or why no server carries the routes. On Auto with a server carrying them there is
 * none, and that server's row says so. On a manual pick, Back to Auto ends it, and once Switch for has a length other than the
 * pick's own, Set to gives the pick that length. */
function Band({ band, hold, reset, servers, sources, now, clearing, onPin, onClear }: {
  band: SwitchBand; hold: HoldSeconds; reset: boolean; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]; now: number; clearing: boolean
  onPin: (server: LineageId) => void; onClear: (pick: Preferred) => void
}) {
  const name = (id: LineageId) => <span className="flex min-w-0">{servers.has(id) ? <ServerName id={id} servers={servers} sources={sources} withProvider={false} /> : <Quiet className="truncate">Unknown server</Quiet>}</span>
  const label = (id: LineageId) => servers.get(id)?.label ?? "the server"
  const dot = <Quiet aria-hidden className="shrink-0">·</Quiet>
  const body = (() => {
    switch (band.kind) {
      case "pinned": {
        const { shown, heard } = wearsOff(band.pick.endsAt, now)
        const server = band.pick.server
        return (
          <>
            <TimerIcon role="img" aria-label="Manual" className="text-foreground size-3.5 shrink-0" />{name(server)}{dot}
            <Quiet className="shrink-0 whitespace-nowrap tabular-nums" aria-label={`ends ${heard}`} title={manualTitle(shown)}>{manualLeft(shown)}</Quiet>
            {/* On a phone Set to and Back to Auto take a line of their own, so the server's name is never cut for them. */}
            <span className="flex shrink-0 items-center gap-1 max-sm:w-full max-sm:justify-end sm:ml-auto sm:w-auto">
              {reset && (
                <Button type="button" size="sm" data-slot="switch-band-pin" className="shrink-0 tabular-nums" title={switchFor(label(server), hold)} disabled={clearing} onKeyDown={noRepeat} onClick={() => onPin(server)}>
                  Set to {holdWords(hold)}
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" className="shrink-0" title="Back to Auto (failover picks the server)" aria-busy={clearing || undefined}
                onKeyDown={noRepeat} onClick={() => { if (!clearing) onClear(band.pick) }}>
                {clearing ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <Undo2Icon aria-hidden className="@max-[24rem]/menu:hidden" />}
                Back to Auto
              </Button>
            </span>
          </>
        )
      }
      case "checking": return <><Quiet className="shrink-0">Auto</Quiet><Quiet className="truncate">Checking…</Quiet></>
      case "empty": return <Toned tone="bad" className="truncate">No servers</Toned>
      case "offline": return <Toned tone="bad" className="truncate">Offline<Quiet> · {band.online} of {band.of} online</Quiet></Toned>
    }
  })()
  return (
    <div data-slot="switch-band" data-band={band.kind}
      className={cn("flex min-w-0 shrink-0 items-center gap-1.5 border-b px-3 outline-none", band.kind === "pinned" ? "min-h-11 py-2 max-sm:flex-wrap max-sm:gap-y-1.5 sm:h-11 sm:flex-nowrap sm:py-0" : "h-11")}>
      {body}
    </div>
  )
}

/** The line under the list that says how long a press of a row switches for, as the band's Set to does. It opens on the manual
 * pick's own length while one holds and on 1h while none does, and Back to Auto leaves it on the length it had. A length writes
 * nothing alone. All servers has no page of its own, so its footer ends in the way to every server. */
function SwitchFooter({ hold, onHold, all, onClose }: { hold: HoldSeconds; onHold: (hold: HoldSeconds) => void; all: boolean; onClose: () => void }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <HoldFooter label="Switch for" holds={HOLD_SECONDS} hold={hold} onHold={onHold} />
      {all && (
        <div className="-mx-1 mt-1 border-t px-1 pt-1">
          <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground w-full justify-between font-normal">
            <Link to="/servers" onClick={onClose}>View servers<ArrowRightIcon aria-hidden /></Link>
          </Button>
        </div>
      )}
    </div>
  )
}

/** The way back atop a menu that stands in another popover's place: "← Split route". */
function BackBar({ label, onBack }: { label: string; onBack: () => void }) {
  return (
    <div data-slot="switch-back" className="flex h-9 min-w-0 shrink-0 items-center border-b px-1">
      <Button type="button" variant="ghost" size="sm" aria-label={`Back to ${label}`} className="min-w-0 font-normal" onKeyDown={noRepeat} onClick={onBack}>
        <ArrowLeftIcon aria-hidden /><span className="truncate">{label}</span>
      </Button>
    </div>
  )
}

/** cmdk's highlight, hidden until the reader moves it, by the keys, the pointer or a search: cmdk puts it on the first row that
 * takes a press as the menu opens, which would read as a row chosen. */
const UNMOVED = "[&_[cmdk-item][data-selected=true]]:bg-transparent"

/** The menu of an owner's servers, in the Exit menu's frame and rows: the band on top while a manual pick holds or no server carries
 * the routes, then its pool in the daemon's order, headed on the line of Ping and Stability by the owner's name and, when a press
 * moves more than one route, every route it moves, and the footer's Switch for under it. The manual server's row leads with the
 * timer, and on Auto the row the routes are on with the check, both in the medium weight, as the Exit menu marks the Exit a route is
 * on. A press on any row, those two included, switches to it for the length Switch for has chosen, as one press of the Exit menu's
 * switches; while Back to Auto is out every row waits. Until the reader moves the highlight, by the keys, a search or the pointer
 * over a row that takes a press, Enter in the search switches nothing. After a failed Test that row's Ping cell is the Test's for
 * its minute, with its reason under the server's name. `back` puts the way back on top, and Esc takes it. */
function SwitchMenu({ open, owner, slots, splitRoutes, ruleLists, servers, sources, pick, clearing, result, now, align, back, onPick, onClear, onClose }: {
  open: boolean; owner: Owner; slots: readonly SlotView[]; splitRoutes?: readonly SplitRouteView[]; ruleLists: readonly RuleListView[]; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]
  pick: Preferred | null; clearing: boolean; result: ProbeResult | null; now: number; align?: "start" | "end"; back?: { label: string; onBack: () => void }
  onPick: (server: LineageId, seconds: HoldSeconds) => void; onClear: (pick: Preferred) => void; onClose: () => void
}) {
  const [search, setSearch] = useState("")
  /* The length the reader chose in Switch for, and whether they have moved the highlight, both forgotten each time the menu opens.
   * A manual pick dropped before its end while the menu is open, by Back to Auto, leaves Switch for on its length, the one the
   * reader saw. */
  const [chosen, setChosen] = useState<HoldSeconds | null>(null)
  const [moved, setMoved] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  const [wasPick, setWasPick] = useState(pick)
  if (wasOpen !== open) {
    setWasOpen(open)
    if (open) { setChosen(null); setMoved(false) }
  }
  if (wasPick?.endsAt !== pick?.endsAt) {
    setWasPick(pick)
    if (open && wasPick && !pick && chosen === null && Date.parse(wasPick.endsAt) > now) setChosen(pinHold(wasPick, now))
  }
  const list = useRef<HTMLDivElement>(null)
  const cards = useOptionCards()
  const usages = ownerUsages(owner.exit, slots, splitRoutes).map((usage) => ({ usage, route: usageRoute(usage, splitRoutes) }))
  /* Every route a press moves, named before the reader picks: a slot's default by the slot, a rule by its slot and its list. */
  const routes = usages.map(({ usage }) => usageName(usage, ruleLists))
  /* In use says what the runtime reports in use. The band is on what the lines draw, a last known server included. */
  const inUse = new Set(usages.flatMap(({ route }) => route.appliedServer ?? []))
  const drawn = new Set(usages.flatMap(({ route }) => drawnServer(route) ?? []))
  const pool = owner.view.order.flatMap((id) => servers.get(id) ?? [])
  const sourceName = (s: ServerView) => sources.find((x) => x.id === s.source)?.name ?? "Removed"
  const on = (id: LineageId) => usages.filter(({ route }) => route.appliedServer === id).map(({ usage }) => usageName(usage, ruleLists)).join(", ")
  const own = pick ? pinHold(pick, now) : DEFAULT_HOLD
  const hold = chosen ?? own
  const band = switchBand({
    pick, serving: pool.find((s) => drawn.has(s.id))?.id ?? null,
    checking: usages.some(({ route }) => route.status === "checking" || route.pending), ...poolOnline(owner.view, servers),
  })
  const shown = moved || search !== ""
  const switchTo = (server: LineageId) => { if (!clearing) onPick(server, hold) }
  /* Back to Auto goes with the pick it ends, and the menu stays open: the keys it had go back to the search, not the page. */
  const manual = band?.kind === "pinned"
  useLayoutEffect(() => {
    if (manual || !open || document.activeElement !== document.body) return
    searchOf(list.current)?.focus({ preventScroll: true })
  }, [manual, open])
  return (
    <MenuFrame open={open} search={search} setSearch={setSearch} cards={cards} align={align}
      header={(back || band) && <>
        {back && <BackBar {...back} />}
        {band && <Band band={band} hold={hold} reset={manual && hold !== own} servers={servers} sources={sources} now={now} clearing={clearing} onPin={switchTo} onClear={onClear} />}
      </>}
      onEscapeKeyDown={back && ((e) => { e.preventDefault(); back.onBack() })}
      onKeyDown={(e) => {
        if (moves(e)) setMoved(true)
        else if (e.key === "Enter" && !shown && e.target instanceof Element && e.target.matches("[cmdk-input]")) e.preventDefault()
      }}
      footer={<SwitchFooter hold={hold} onHold={setChosen} all={owner.exit.kind === "all"} onClose={onClose} />}>
      <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>
      <CommandGroup ref={list} className={cn(!shown && UNMOVED)} onPointerMove={(e) => { if (!moved && e.target instanceof Element && e.target.closest('[cmdk-item]:not([aria-disabled="true"])')) setMoved(true) }}
        heading={<Head title={<><span className="text-foreground">{owner.view.name}</span>{routes.length > 1 && <span data-slot="switch-scope"> · Switches {listed(routes)}</span>}</>} />}>
        {pool.map((s) => {
          const failure = result?.lineage === s.id ? testWords(result) : null
          const answer = failure && result && <span className="flex justify-end"><TestAnswer result={result} carded={false} /></span>
          const manualHere = pick?.server === s.id
          const carries = !manualHere && inUse.has(s.id)
          const said = manualHere ? "Manual" : carries ? `In use: ${on(s.id)}` : null
          const lead = said && (
            <span role="img" aria-label={said} title={said} className="flex">
              {manualHere ? <TimerIcon aria-hidden className="text-foreground size-3.5 shrink-0" /> : <CheckIcon aria-hidden className="text-foreground size-3.5 shrink-0" />}
            </span>
          )
          return (
            <ServerOption key={s.id} server={s} source={sourceName(s)} disabled={clearing} lead={lead} data-manual={manualHere || undefined} data-current={carries || undefined}
              under={failure && <Quiet>{failure.reason}</Quiet>}
              className={cn((manualHere || carries) && "font-medium")} onSelect={() => switchTo(s.id)}>
              {s.udp === "failed" && <Quiet className="shrink-0">UDP failed</Quiet>}
              <ServerStats server={s} now={now} hover={cards.held(`server:${s.id}`)} answer={answer} />
            </ServerOption>
          )
        })}
      </CommandGroup>
    </MenuFrame>
  )
}
