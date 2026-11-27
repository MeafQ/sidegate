import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type RefObject, type SetStateAction } from "react"
import { Link } from "react-router"
import { ArrowRightIcon, CheckIcon, PinIcon, PinOffIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { Popover, PopoverAnchor, PopoverTrigger } from "@/components/ui/popover"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { NoMatch } from "@/components/page"
import { CHOSEN, moves, searchOf } from "@/components/pickers"
import { ServerName } from "@/components/server"
import { Head, MenuFrame, ServerOption, ServerStats, stepHold, useOptionCards } from "@/components/exit-menu"
import { TestAnswer } from "@/components/server-details"
import { Tip } from "@/components/card"
import { LAST_KNOWN, Quiet, Toned } from "@/components/status"
import { actions } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { drawnServer, heldPick, listed, ownerUsages, pinHold, poolOnline, slotNames, switchBand, switchRow, usageName, usageRoute, type Owner, type OwnerUsage, type SwitchBand } from "@/lib/slots"
import { holdWords, ms, wearsOff } from "@/lib/format"
import { pingPair, testWords } from "@/lib/health"
import { useControls } from "@/lib/use-write"
import type { Phase } from "@/lib/write"
import { HOLD_SECONDS, type HoldSeconds, type LineageId, type Preferred, type ProbeResult, type RuleListView, type ServerView, type SlotView, type SourceView, type SplitRouteView } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** The refusals about the owner, not the server picked: their toast names the group or source. */
const OWNER_REFUSALS: ReadonlySet<string> = new Set(["groupGone", "sourceGone", "ownerIdle"])

/** The row the slots are on takes no press and stands at full strength with no hover ground. */
const KEPT = "data-[disabled=true]:pointer-events-auto data-[disabled=true]:opacity-100 data-[disabled=true]:data-selected:bg-transparent"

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
const usageKey = ({ slot, rule }: OwnerUsage): string => (rule ? `${slot.id}:${rule.id}` : slot.id)

/** The server a press of the owner is out for, whichever of its lines sent it: its way names the line, then the server or `unpick`. */
export function pressedServer({ phase, way }: { phase: Phase; way: string | null }): LineageId | null {
  const out = phase === "out" && way !== null ? way.slice(way.indexOf(" ") + 1) : null
  return out === null || out === "unpick" ? null : (out as LineageId)
}


/** What a pin says while none holds, and while one does: a pin moves the owner's routes to the server for 1, 4 or 24 hours, and
 * the daemon still moves them off it when it fails. */
const PIN_TITLE = "Pin server (failover stays active)"
const PIN_LABEL = "Pin server"
const pinnedTitle = (left: string) => `Pinned · ends ${left} (failover stays active)`
const pinFor = (server: string, seconds: HoldSeconds) => `Pin ${server} for ${holdWords(seconds)} (failover stays active)`
/** What is left of a pin, as a timed switch's timer says it: "4h left". */
const pinLeft = (ends: string) => `${ends.replace(/^in /, "")} left`

/** How long the menu's next pin holds as it opens with no pin: the longest. */
const DEFAULT_HOLD: HoldSeconds = 86400

/** The pin, outlined and muted on Auto, filled in the text's colour while a pin holds; a spinner in its place while the line moves
 * or the pin's Unpin is out. */
function PinMark({ pinned, spins }: { pinned: boolean; spins: boolean }) {
  if (spins) return <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5 motion-reduce:animate-none" />
  return <PinIcon aria-hidden className={cn("size-3.5", pinned && "fill-current")} />
}

/** A route's server line on a group, a source or All servers. On a tile it is a quiet readout, `children`, the server's flag, name
 * and ping, and the pin at its end is the one control: it opens the owner's servers, which hang under the whole line. As a
 * `segment` of a rule's Exit it is one outline button that opens them, `children` its content and the pin after it. `shows` is what
 * the line says, for its name. One write per owner is out at a time, a press or Unpin, whichever line it came from. From a press
 * until its slot lands the line is Switching: the pin's place spins and takes no press, its card says it, and the control stays
 * this one element, so the reader's focus stays on it through the press, the landing and a failure. A held Enter's or Space's
 * repeats open nothing. While Unpin is out its line spins in the pin's place once its menu is closed, and every other line of the
 * owner stands at half strength and takes no press. While one line's menu is open, every control of its owner takes the open
 * one's ground. */
export function SwitchLine({ menuKey, keyOf = usageKey, owner, slots, splitRoutes, ruleLists, servers, sources, shows, lastKnown = false, moving = false, segment, align, factSide, children }: {
  menuKey: string
  /** How this line's neighbours are named, so one's open menu lights this line. */
  keyOf?: (usage: OwnerUsage) => string
  owner: Owner; slots: readonly SlotView[]; splitRoutes?: readonly SplitRouteView[]; ruleLists: readonly RuleListView[]; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]; shows: string
  /** The line shows the server the box draws from the daemon's word alone, which its name and its card say. */
  lastKnown?: boolean
  /** The slot is switching, by the daemon's view or a press of its owner's: `children` is the server it is going to, or its
   * skeleton, and `shows` the sentence that says it. */
  moving?: boolean
  /** The line is a segment of a rule's Exit, in its button group. */
  segment?: { className?: string }
  align?: "start" | "end"
  factSide?: "left" | "right"
  children: ReactNode
}) {
  const now = useNow()
  const controls = useControls()
  const action = actions.switchTo(owner.exit)
  const press = controls.shown(action)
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
   * menu, its search empty and Pin for on its first length, and leaves the menu it closed to fade as it was. */
  const [presses, setPresses] = useState(0)
  const [opened, setOpened] = useState(0)
  /* The owner's last press's Test, for the minute the store keeps it, and the one the menu draws: the owner's while it is open, and
   * once it closes the one it had, so a menu fading out draws no new answer. */
  const result = press.answer
  const [drawn, setDrawn] = useState(result)
  if (open && drawn !== result) setDrawn(result)
  const mine = `${menuKey} `
  const busy = press.phase === "out"
  const clearing = busy && press.way === `${mine}unpick`
  const waits = busy && !clearing
  /* Half strength is for another line's Unpin: a line landed while a press is out takes no press at full strength. */
  const dimmed = waits && pressedServer(press) === null

  /* The menu closes at the press, and every line of the owner is Switching to the server from there until its slot lands. The
   * focus goes to the line's control in the same step, so from the press the keys are its own and not the fading menu's. */
  const choose = (server: LineageId, seconds: HoldSeconds) => {
    const key = controls.press(action, { server, seconds }, {
      what: servers.get(server)?.label ?? owner.view.name, way: mine + server,
      refused: (refusal) => (OWNER_REFUSALS.has(refusal.reason) ? { what: owner.view.name, open: undefined } : undefined),
    })
    if (key === null) return
    setPresses((n) => n + 1)
    document.getElementById(lineId)?.focus()
    setOpen(false)
  }
  const clear = (held: Preferred) => controls.press(actions.unpick(owner.exit), held, { what: servers.get(held.server)?.label ?? owner.view.name, way: `${mine}unpick` })
  const noPress = moving || waits
  const spins = moving || (clearing && !open)
  const ends = pick && wearsOff(pick.endsAt, now)
  const pinTitle = ends ? pinnedTitle(ends.shown) : PIN_TITLE
  const pinLabel = ends ? `Pinned, ends ${ends.heard}` : PIN_LABEL
  const named = moving ? shows : `${lastKnown ? LAST_KNOWN : "Server"} of ${owner.view.name}: ${shows}`
  const keys = (e: KeyboardEvent) => { if (e.key === " " ? e.repeat || noPress : e.key === "Enter" && e.repeat) e.preventDefault() }
  const states = { "aria-pressed": pick !== null, "aria-disabled": noPress || undefined, "aria-busy": spins || undefined }
  const control = segment ? (
    <Button id={lineId} type="button" variant="outline" data-slot="switch-line" aria-label={`${named}. ${pinLabel}`} title={`${named} · ${pinTitle}`} {...states} onKeyDown={keys}
      className={cn("bg-background hover:bg-accent/50 dark:bg-background dark:hover:bg-accent/50 min-w-0 justify-end gap-1.5 px-2 font-normal tabular-nums", ownerOpen && "bg-muted dark:bg-muted/50", noPress && "hover:bg-background dark:hover:bg-background", dimmed && "opacity-50", segment.className)}>
      {children}
      <span className={cn("flex shrink-0", pick ? "text-foreground" : "text-muted-foreground")}><PinMark pinned={pick !== null} spins={spins} /></span>
    </Button>
  ) : (
    <Button id={lineId} type="button" size={ends ? "default" : "icon"} variant="ghost" data-slot="switch-pin" aria-label={pinLabel} title={pinTitle} {...states} onKeyDown={keys}
      className={cn("shrink-0", ends ? "max-sm:min-h-10 max-sm:min-w-10 tabular-nums" : "max-sm:size-10", "hover:bg-accent hover:text-foreground dark:hover:bg-accent", pick ? "text-foreground" : "text-muted-foreground", ownerOpen && "bg-muted dark:bg-muted/50", noPress && "hover:bg-transparent dark:hover:bg-transparent", dimmed && "opacity-50")}>
      <PinMark pinned={pick !== null} spins={spins} />
      {/* What is left of the pin beside it, as a timed switch's timer says it; the label says it whole. */}
      {ends && <span data-slot="pin-left" aria-hidden>{pinLeft(ends.shown)}</span>}
    </Button>
  )
  const tip = { lines: [moving ? { words: shows } : { name: LAST_KNOWN, words: shows }], opens: "hover" as const, held: { open: (lastKnown || moving) && card && !open, onOpenChange: setCard } }
  const menu = (
    <SwitchMenu key={opened} open={open} owner={owner} slots={slots} splitRoutes={splitRoutes} ruleLists={ruleLists} servers={servers} sources={sources} pick={pick} clearing={clearing} result={drawn} now={now}
      align={align ?? (segment ? "end" : "start")} factSide={factSide} onPick={choose} onClear={clear} onClose={() => setOpen(false)} />
  )
  const onOpenChange = (on: boolean) => {
    /* A press or a tap on a waiting line opens its card, as Pending's does. */
    if (moving) { if (on) setCard(true); return }
    if (!(on && waits)) { setOpen(on); if (on) { setOpened(presses); setCard(false) } }
  }
  if (segment) {
    return (
      <Popover open={open} onOpenChange={onOpenChange}>
        <Tip {...tip}><PopoverTrigger asChild>{control}</PopoverTrigger></Tip>
        {menu}
      </Popover>
    )
  }
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>
        <span role={moving ? "status" : undefined} aria-label={moving ? shows : undefined} className="flex min-w-0 flex-1 items-center gap-1.5">
          <Tip {...tip}>
            <span data-slot="switch-line" title={moving ? undefined : named} className={cn("flex min-h-6 min-w-0 flex-1 items-center gap-1.5", dimmed && "opacity-50")}>{children}</span>
          </Tip>
          <PopoverTrigger asChild>{control}</PopoverTrigger>
        </span>
      </PopoverAnchor>
      {menu}
    </Popover>
  )
}

/** A held Enter's repeats press nothing: Enter clicks a button at its keydown, so a key held from a row's press would pin, and
 * one held on Return to auto would land on whatever takes the focus after it. */
const noRepeat = (e: KeyboardEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** The pinned server's tag in the list, on a line of its own under its name and source, so the pin reads in the list as well as in
 * the band and never takes width from the name. */
function PinnedTag() {
  return (
    <span data-slot="pinned-tag" className="bg-muted text-foreground inline-flex h-5 w-fit shrink-0 items-center gap-1 rounded-full px-2 text-[0.625rem] font-medium">
      <PinIcon aria-hidden className="size-3 fill-current" />Pinned
    </span>
  )
}

/** The tag of the row the slots are on now, beside Pinned under its name, in muted words: the row's green dot already says the
 * server is up, so a second green mark beside it would read as one more dot. Its name says which routes it carries. */
function InUseTag({ label }: { label: string }) {
  return (
    <span role="img" data-slot="in-use-tag" aria-label={label} title={label} className="text-muted-foreground inline-flex h-5 w-fit shrink-0 items-center gap-1 rounded-full border px-2 text-[0.625rem] font-medium">
      <CheckIcon aria-hidden className="size-3" />In use
    </span>
  )
}

/** The band atop the menu, above its search and outside its list, so it never moves and is in sight whatever the list scrolls to or
 * the search holds: what the owner is on, Auto or a pin. On Auto, Pin pins the server the routes are on where it is, for the length
 * Pin for has chosen. On a pin, Return to auto ends it, and once Pin for has a length other than the pin's own, Set to gives the pin
 * that length. A Return to auto pressed by touch gives the keys to Auto's Pin, a button, so no keyboard rises over the list; `root`
 * holds them where the band has no Pin. */
function Band({ band, hold, reset, servers, sources, now, clearing, root, onPin, onClear, onClearPress }: {
  band: SwitchBand; hold: HoldSeconds; reset: boolean; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]; now: number; clearing: boolean
  root: RefObject<HTMLDivElement | null>; onPin: (server: LineageId) => void; onClear: (pick: Preferred) => void; onClearPress: (by: string) => void
}) {
  const name = (id: LineageId) => <span className="flex min-w-0">{servers.has(id) ? <ServerName id={id} servers={servers} sources={sources} withProvider={false} /> : <Quiet className="truncate">Unknown server</Quiet>}</span>
  const label = (id: LineageId) => servers.get(id)?.label ?? "the server"
  const dot = <Quiet aria-hidden className="shrink-0">·</Quiet>
  const ping = (id: LineageId) => {
    const server = servers.get(id)
    /* On a phone the typical ping alone, so the server's name keeps its width. */
    return server && (
      <Quiet className="shrink-0 whitespace-nowrap tabular-nums" title={pingPair(server.health)}>
        <span className="max-sm:hidden">{pingPair(server.health)}</span><span className="sm:hidden">{ms(server.health.pingP50Ms)}</span>
      </Quiet>
    )
  }
  const body = (() => {
    switch (band.kind) {
      case "pinned": {
        const { shown, heard } = wearsOff(band.pick.endsAt, now)
        const server = band.pick.server
        return (
          <>
            <PinIcon aria-label="Pinned" className="text-foreground size-3.5 shrink-0 fill-current" />{name(server)}{dot}
            <Quiet className="shrink-0 whitespace-nowrap tabular-nums" aria-label={`ends ${heard}`} title={pinnedTitle(shown)}>{pinLeft(shown)}</Quiet>
            {/* On a phone Set to and Return to auto take a line of their own, so the server's name is never cut for them. */}
            <span className="flex shrink-0 items-center gap-1 max-sm:w-full max-sm:justify-end max-sm:gap-2 sm:ml-auto sm:w-auto">
              {reset && (
                <Button type="button" size="sm" data-slot="switch-band-pin" className="shrink-0 tabular-nums" title={pinFor(label(server), hold)} disabled={clearing} onKeyDown={noRepeat} onClick={() => onPin(server)}>
                  Set to {holdWords(hold)}
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" className="shrink-0" title="Return to auto (failover picks the server)" aria-busy={clearing || undefined}
                onPointerDown={(e) => onClearPress(e.pointerType)} onKeyDown={(e) => { onClearPress("keys"); noRepeat(e) }} onClick={() => { if (!clearing) onClear(band.pick) }}>
                {clearing ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <PinOffIcon aria-hidden className="@max-[24rem]/menu:hidden" />}
                Return to auto
              </Button>
            </span>
          </>
        )
      }
      case "auto": return (
        <>
          <Quiet className="shrink-0">Auto</Quiet>{dot}{name(band.serving)}
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {ping(band.serving)}
            <Button type="button" size="sm" variant="outline" data-slot="switch-band-pin" className="shrink-0 tabular-nums" title={pinFor(label(band.serving), hold)} onKeyDown={noRepeat} onClick={() => onPin(band.serving)}>
              Pin {holdWords(hold)}
            </Button>
          </span>
        </>
      )
      case "checking": return <><Quiet className="shrink-0">Auto</Quiet><Quiet className="truncate">Checking…</Quiet></>
      case "empty": return <Toned tone="bad" className="truncate">No servers</Toned>
      case "offline": return <Toned tone="bad" className="truncate">Offline<Quiet> · {band.online} of {band.of} online</Quiet></Toned>
    }
  })()
  return (
    <div ref={root} tabIndex={-1} data-slot="switch-band" data-band={band.kind}
      className={cn("flex min-w-0 shrink-0 items-center gap-1.5 border-b px-3 outline-none", band.kind === "pinned" ? "min-h-11 py-2 max-sm:flex-wrap max-sm:gap-y-1.5 sm:h-11 sm:flex-nowrap sm:py-0" : "h-11")}>
      {body}
    </div>
  )
}

/** The line under the list that says how long a pin holds, and beside it that a press of a row pins it for that long, as the band's
 * Pin and Set to do. It opens on the pin's own length while one holds and on 24h while none does, and Return to auto leaves it on
 * the length it had. A length writes nothing alone. All servers has no page of its own, so its footer ends in the way to every
 * server. */
function PinFooter({ hold, onHold, all, onClose }: { hold: HoldSeconds; onHold: (hold: HoldSeconds) => void; all: boolean; onClose: () => void }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-1.5 py-0.5 text-xs">
        <Quiet className="shrink-0">Pin for</Quiet>
        <ToggleGroup type="single" variant="outline" spacing={0} aria-label="Pin for" value={String(hold)} className="grid shrink-0 auto-cols-fr grid-flow-col"
          onValueChange={(value) => { const seconds = HOLD_SECONDS.find((s) => String(s) === value); if (seconds) onHold(seconds) }}>
          {/* The arrows choose the length they reach, as a radio group's do. */}
          {HOLD_SECONDS.map((h) => <ToggleGroupItem key={h} value={String(h)} className={cn(CHOSEN, "px-3 tabular-nums")} onKeyDown={stepHold} onFocus={() => onHold(h)}>{holdWords(h)}</ToggleGroupItem>)}
        </ToggleGroup>
        <Quiet className="min-w-0">Pick a server · pins for {holdWords(hold)}</Quiet>
      </div>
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

/** cmdk's highlight, hidden until the reader moves it, by the keys, the pointer or a search: cmdk puts it on the first row that
 * takes a press as the menu opens, which would read as a row chosen. */
const UNMOVED = "[&_[cmdk-item][data-selected=true]]:bg-transparent"

/** The menu of an owner's servers, in the Exit menu's frame and rows: the band on top, then its pool in the daemon's order, headed
 * on the line of Ping and Stability by the owner's name and, when two or more slots follow it, every slot a pin moves, and the
 * footer's Pin for under it. The row the slots are on is tagged In use, and it and the pinned server's row, tagged Pinned, take no
 * press: the band pins them. A press on any other row pins it for the length Pin
 * for has chosen, as one press of the Exit menu's switches. Until the reader moves the highlight, by the keys, a search or the pointer
 * over a row that takes a press, Enter in the search pins nothing.
 * After a failed Test that row's Ping cell is the Test's for its minute, with its reason under the server's name. */
function SwitchMenu({ open, owner, slots, splitRoutes, ruleLists, servers, sources, pick, clearing, result, now, align, factSide, onPick, onClear, onClose }: {
  open: boolean; owner: Owner; slots: readonly SlotView[]; splitRoutes?: readonly SplitRouteView[]; ruleLists: readonly RuleListView[]; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]
  pick: Preferred | null; clearing: boolean; result: ProbeResult | null; now: number; align?: "start" | "end"; factSide?: "left" | "right"; onPick: (server: LineageId, seconds: HoldSeconds) => void; onClear: (pick: Preferred) => void; onClose: () => void
}) {
  const [search, setSearch] = useState("")
  /* The length the reader chose in Pin for, and whether they have moved the highlight, both forgotten each time the menu opens. A
   * pin dropped before its end while the menu is open, by Return to auto, leaves Pin for on its length, the one the reader saw. */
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
  const bandRoot = useRef<HTMLDivElement>(null)
  /* How the last Return to auto was pressed: by touch the keys go to the band's Pin as it ends, so no keyboard rises over the list. */
  const clearedBy = useRef("keys")
  const cards = useOptionCards()
  const usages = ownerUsages(owner.exit, slots, splitRoutes).map((usage) => ({ usage, route: usageRoute(usage, splitRoutes) }))
  const followers = slotNames(usages.map((u) => u.usage))
  /* In use says what the runtime reports in use. A row is kept on what the lines draw, a last known server included. */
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
  const pinIt = (server: LineageId) => { if (!clearing) onPick(server, hold) }
  /* Return to auto goes with the pin it ends, and the menu stays open: the keys it had go back to the search, not the page, or to
   * the band after a touch. */
  const pinned = band.kind === "pinned"
  useLayoutEffect(() => {
    if (pinned || !open || document.activeElement !== document.body) return
    const touched = clearedBy.current === "touch" || clearedBy.current === "pen"
    const to = touched ? bandRoot.current?.querySelector<HTMLElement>("[data-slot=switch-band-pin]") ?? bandRoot.current : searchOf(bandRoot.current)
    to?.focus({ preventScroll: true })
  }, [pinned, open])
  return (
    <MenuFrame open={open} search={search} setSearch={setSearch} cards={cards} align={align} factSide={factSide}
      header={<Band band={band} hold={hold} reset={pinned && hold !== own} servers={servers} sources={sources} now={now} clearing={clearing} root={bandRoot} onPin={pinIt} onClear={onClear} onClearPress={(by) => { clearedBy.current = by }} />}
      onKeyDown={(e) => {
        if (moves(e)) setMoved(true)
        else if (e.key === "Enter" && !shown && e.target instanceof Element && e.target.matches("[cmdk-input]")) e.preventDefault()
      }}
      footer={<PinFooter hold={hold} onHold={setChosen} all={owner.exit.kind === "all"} onClose={onClose} />}>
      <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>
      <CommandGroup className={cn(!shown && UNMOVED)} onPointerMove={(e) => { if (!moved && e.target instanceof Element && e.target.closest('[cmdk-item]:not([aria-disabled="true"])')) setMoved(true) }}
        heading={<Head title={<><span className="text-foreground">{owner.view.name}</span>{followers.length > 1 && ` · ${listed(followers)}`}</>} />}>
        {pool.map((s) => {
          const row = switchRow(s.id, { inUse: drawn, pick, clearing })
          const failure = result?.lineage === s.id ? testWords(result) : null
          const answer = failure && result && <span className="flex justify-end"><TestAnswer result={result} carded={false} /></span>
          const pinnedHere = pick?.server === s.id
          const carries = inUse.has(s.id)
          return (
            <ServerOption key={s.id} server={s} source={sourceName(s)} disabled={row !== "open"} data-pinned={pinnedHere || undefined}
              under={(pinnedHere || carries || failure) && <>
                {(pinnedHere || carries) && <span className="flex flex-wrap gap-1">{pinnedHere && <PinnedTag />}{carries && <InUseTag label={`In use: ${on(s.id)}`} />}</span>}
                {failure && <Quiet>{failure.reason}</Quiet>}
              </>}
              className={cn(row === "kept" && KEPT)} onSelect={() => pinIt(s.id)}>
              {s.udp === "failed" && <Quiet className="shrink-0">UDP failed</Quiet>}
              <ServerStats server={s} now={now} hover={cards.held(`server:${s.id}`)} answer={answer} />
            </ServerOption>
          )
        })}
      </CommandGroup>
    </MenuFrame>
  )
}
