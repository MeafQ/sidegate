import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type RefObject, type SetStateAction } from "react"
import { Link } from "react-router"
import { ArrowRightIcon, PinIcon, PinOffIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { Popover, PopoverAnchor, PopoverTrigger } from "@/components/ui/popover"
import { Spinner } from "@/components/ui/spinner"
import { NoMatch } from "@/components/page"
import { searchOf } from "@/components/pickers"
import { CarryingMark, ServerName } from "@/components/server"
import { Head, MenuFrame, ServerOption, ServerStats, useOptionCards } from "@/components/exit-menu"
import { TestAnswer } from "@/components/server-details"
import { Tip } from "@/components/card"
import { LAST_KNOWN, Quiet, Toned } from "@/components/status"
import { actions } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { drawnServer, heldPick, listed, ownerUsages, poolOnline, slotNames, switchBand, switchRow, usageName, usageRoute, type Owner, type OwnerUsage, type SwitchBand } from "@/lib/slots"
import { wearsOff } from "@/lib/format"
import { pingPair, testWords } from "@/lib/health"
import { useControls } from "@/lib/use-write"
import type { Phase } from "@/lib/write"
import type { LineageId, Preferred, ProbeResult, RuleListView, ServerView, SlotView, SourceView, SplitRouteView } from "@/lib/schema"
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


/** What a pin says while none holds, and while one does: a pin moves the owner's routes to the server for a day, and the daemon
 * still moves them off it when it fails. */
const PIN_TITLE = "Pin server for 24 h (failover stays active)"
const PIN_LABEL = "Pin server for 24 h"
const pinnedTitle = (left: string) => `Pinned · ends ${left} (failover stays active)`

/** A pin's tap area on a phone, past its own edges. */
const PIN_TARGET = "relative after:absolute max-sm:after:-inset-y-1.5 max-sm:after:-inset-x-1"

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
   * menu, its search empty and nothing staged, and leaves the menu it closed to fade as it was. */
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
  const choose = (server: LineageId) => {
    const key = controls.press(action, server, {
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
    <Button id={lineId} type="button" size="icon-xs" variant="ghost" data-slot="switch-pin" aria-label={pinLabel} title={pinTitle} {...states} onKeyDown={keys}
      className={cn("size-6 shrink-0", PIN_TARGET, pick ? "text-foreground" : "text-muted-foreground hover:text-foreground hover:bg-muted", ownerOpen && "bg-muted dark:bg-muted/50", noPress && "hover:bg-transparent dark:hover:bg-transparent", dimmed && "opacity-50")}>
      <PinMark pinned={pick !== null} spins={spins} />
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

/** The band atop the menu, above its search and outside its list, so it never moves and is in sight whatever the list scrolls to or
 * the search holds: what the owner is on, Auto or a pin, and a server picked in the list, which waits there for Pin 24 h. */
function Band({ band, servers, sources, now, clearing, pin, root, onPin, onCancel, onClear }: {
  band: SwitchBand; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]; now: number; clearing: boolean
  pin: RefObject<HTMLButtonElement | null>; root: RefObject<HTMLDivElement | null>; onPin: () => void; onCancel: () => void; onClear: (pick: Preferred) => void
}) {
  const name = (id: LineageId) => <span className="flex min-w-0">{servers.has(id) ? <ServerName id={id} servers={servers} sources={sources} withProvider={false} /> : <Quiet className="truncate">Unknown server</Quiet>}</span>
  const pinned = <PinIcon aria-label="Pinned" className="text-foreground size-3.5 shrink-0 fill-current" />
  const to = <ArrowRightIcon aria-label="to" className="text-muted-foreground size-3.5 shrink-0" />
  const staging = (
    <span className="ml-auto flex shrink-0 items-center gap-1">
      <Button ref={pin} type="button" size="sm" title={PIN_TITLE} onKeyDown={noRepeat} onClick={onPin}>Pin 24 h</Button>
      <Button type="button" size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-foreground" aria-label="Cancel" title="Cancel" onClick={onCancel}><XIcon aria-hidden /></Button>
    </span>
  )
  const ping = (id: LineageId) => {
    const server = servers.get(id)
    return server && <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{pingPair(server.health)}</Quiet>
  }
  const body = (() => {
    switch (band.kind) {
      case "stagedAuto": return <><Quiet className="shrink-0">Auto</Quiet>{to}{name(band.candidate)}{staging}</>
      case "stagedPinned": return <>{pinned}{name(band.pick.server)}{to}{name(band.candidate)}{staging}</>
      case "pinned": {
        const { shown, heard } = wearsOff(band.pick.endsAt, now)
        return (
          <>
            {pinned}{name(band.pick.server)}
            <Quiet className="shrink-0 whitespace-nowrap tabular-nums" aria-label={`ends ${heard}`} title={pinnedTitle(shown)}>{shown.replace(/^in /, "")}</Quiet>
            <Button type="button" size="icon-sm" variant="outline" className="text-muted-foreground hover:text-foreground ml-auto shrink-0" aria-label="Return to auto" title="Return to auto" aria-busy={clearing || undefined}
              onKeyDown={noRepeat} onClick={() => { if (!clearing) onClear(band.pick) }}>
              {clearing ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <PinOffIcon aria-hidden />}
            </Button>
          </>
        )
      }
      case "auto": return <><Quiet className="shrink-0">Auto</Quiet>{name(band.serving)}<span className="ml-auto flex shrink-0">{ping(band.serving)}</span></>
      case "checking": return <><Quiet className="shrink-0">Auto</Quiet><Quiet className="truncate">Checking…</Quiet></>
      case "empty": return <Toned tone="bad" className="truncate">No servers</Toned>
      case "offline": return <Toned tone="bad" className="truncate">Offline<Quiet> · {band.online} of {band.of} online</Quiet></Toned>
    }
  })()
  return <div ref={root} data-slot="switch-band" data-band={band.kind} className="flex h-11 min-w-0 shrink-0 items-center gap-1.5 border-b px-3">{body}</div>
}

/** The menu of an owner's servers, in the Exit menu's frame and rows: the band on top, then its pool in the daemon's order, headed
 * on the line of Ping and Stability by the owner's name and, when two or more slots follow it, every slot a pin moves. All servers
 * has no page of its own, so its menu ends in the way to every server. The row the slots are on has the violet dot, whose seat
 * every row keeps so no name moves, and takes no press. A press on another row stages it in the band, and Pin 24 h there, or a
 * second press on the row, pins it. Esc takes the staged server back before it closes the menu. After a failed Test that row's
 * Ping cell is the Test's for its minute, with its reason under the server's name. */
function SwitchMenu({ open, owner, slots, splitRoutes, ruleLists, servers, sources, pick, clearing, result, now, align, factSide, onPick, onClear, onClose }: {
  open: boolean; owner: Owner; slots: readonly SlotView[]; splitRoutes?: readonly SplitRouteView[]; ruleLists: readonly RuleListView[]; servers: Map<LineageId, ServerView>; sources: Pick<SourceView, "id" | "name">[]
  pick: Preferred | null; clearing: boolean; result: ProbeResult | null; now: number; align?: "start" | "end"; factSide?: "left" | "right"; onPick: (server: LineageId) => void; onClear: (pick: Preferred) => void; onClose: () => void
}) {
  const [search, setSearch] = useState("")
  const [staged, setStaged] = useState<LineageId | null>(null)
  /* A menu closed, by Esc, a press outside or anything else, opens again with nothing staged. */
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) {
    setWasOpen(open)
    if (!open) setStaged(null)
  }
  const pin = useRef<HTMLButtonElement>(null)
  const bandRoot = useRef<HTMLDivElement>(null)
  const cards = useOptionCards()
  const usages = ownerUsages(owner.exit, slots, splitRoutes).map((usage) => ({ usage, route: usageRoute(usage, splitRoutes) }))
  const followers = slotNames(usages.map((u) => u.usage))
  /* The violet mark says what the runtime reports in use. A row is kept on what the lines draw, a last known server included. */
  const inUse = new Set(usages.flatMap(({ route }) => route.appliedServer ?? []))
  const drawn = new Set(usages.flatMap(({ route }) => drawnServer(route) ?? []))
  const pool = owner.view.order.flatMap((id) => servers.get(id) ?? [])
  const sourceName = (s: ServerView) => sources.find((x) => x.id === s.source)?.name ?? "Removed"
  const on = (id: LineageId) => usages.filter(({ route }) => route.appliedServer === id).map(({ usage }) => usageName(usage, ruleLists)).join(", ")
  const shown = staged !== null && !clearing && pool.some((s) => s.id === staged && !drawn.has(s.id)) ? staged : null
  const band = switchBand({
    pick, staged: shown, serving: pool.find((s) => drawn.has(s.id))?.id ?? null,
    checking: usages.some(({ route }) => route.status === "checking" || route.pending), ...poolOnline(owner.view, servers),
  })
  useLayoutEffect(() => { if (shown !== null) pin.current?.focus({ preventScroll: true }) }, [shown])
  /* Return to auto goes with the pin it ends, and the menu stays open: the keys it had go back to the search, not the page. */
  const pinned = band.kind === "pinned"
  useLayoutEffect(() => {
    if (!pinned && open && document.activeElement === document.body) searchOf(bandRoot.current)?.focus({ preventScroll: true })
  }, [pinned, open])
  /* The keys go back to the search as the staged server goes, since its band's buttons go with it. */
  const unstage = () => {
    searchOf(pin.current)?.focus({ preventScroll: true })
    setStaged(null)
  }
  return (
    <MenuFrame open={open} search={search} setSearch={setSearch} cards={cards} align={align} factSide={factSide}
      header={<Band band={band} servers={servers} sources={sources} now={now} clearing={clearing} pin={pin} root={bandRoot} onPin={() => { if (shown !== null) onPick(shown) }} onCancel={unstage} onClear={onClear} />}
      onEscapeKeyDown={(e) => { if (shown === null) return; e.preventDefault(); unstage() }}
      footer={owner.exit.kind === "all" && (
        <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground w-full justify-between font-normal">
          <Link to="/servers" onClick={onClose}>View servers<ArrowRightIcon aria-hidden /></Link>
        </Button>
      )}>
      <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>
      <CommandGroup heading={<Head title={<><span className="text-foreground">{owner.view.name}</span>{followers.length > 1 && ` · ${listed(followers)}`}</>} />}>
        {pool.map((s) => {
          const row = switchRow(s.id, { inUse: drawn, clearing })
          const failure = result?.lineage === s.id ? testWords(result) : null
          const answer = failure && result && <span className="flex justify-end"><TestAnswer result={result} carded={false} /></span>
          const mark = inUse.has(s.id) ? <CarryingMark label={`In use: ${on(s.id)}`} /> : <span aria-hidden className="size-1.5 shrink-0" />
          return (
            <ServerOption key={s.id} server={s} source={sourceName(s)} mark={mark} under={failure && <Quiet>{failure.reason}</Quiet>} disabled={row !== "open"} className={cn(row === "kept" && KEPT, shown === s.id && "bg-muted/60")}
              onSelect={() => (shown === s.id ? onPick(s.id) : setStaged(s.id))}>
              {s.udp === "failed" && <Quiet className="shrink-0">UDP failed</Quiet>}
              <ServerStats server={s} now={now} hover={cards.held(`server:${s.id}`)} answer={answer} />
            </ServerOption>
          )
        })}
      </CommandGroup>
    </MenuFrame>
  )
}
