import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"
import { Link, useLocation } from "react-router"
import { ArrowRightIcon, BanIcon, ChevronDownIcon, ChevronRightIcon, ChevronsUpDownIcon, CornerDownRightIcon, FileQuestionIcon, GlobeIcon, KeyRoundIcon, PlusIcon, TimerIcon, Undo2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button, buttonVariants } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { Card } from "@/components/ui/card"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { ExitMenu } from "@/components/exit-menu"
import { NAME_REFUSALS, NameEdit, type NameEditHandle } from "@/components/name-edit"
import { BusyButton, DraftActions } from "@/components/commit"
import { DeleteButton } from "@/components/delete-dialog"
import { EmptyState, ReadFailed, firstControl, useRead, useRecovered, type Read } from "@/components/page"
import { ActionButton, ACTIVE_ROW, routeOf, RouteState, useConnectingGrace, useRouteFacts } from "@/components/route-line"
import { UNIFI_PART, UnifiCard } from "@/components/app-shell"
import { showTile } from "@/components/nav"
import { PoolFact, ServerFact, ServerName } from "@/components/server"
import { Flag } from "@/components/flag"
import { Spinner } from "@/components/ui/spinner"
import { ActionCard, ExternalLink, Fact, HOVER_GROUND, LinkWords, TextLink, Tip, type Line } from "@/components/card"
import { EntityMark, UseLink } from "@/components/entity"
import { FaultIcon, MarkIcon, Pending, Quiet, RatingMark, SlotDot, ToneNote } from "@/components/status"
import { actions, UNIFI_SETTINGS, type SlotWay } from "@/lib/api"
import { focusBack } from "@/lib/focus"
import { counted, holdWords, ms, time, timeLeft } from "@/lib/format"
import { rate, serverStanding } from "@/lib/health"
import { useNow } from "@/lib/clock"
import { serversRead, useServerIndex, useView } from "@/lib/queries"
import type { ClientTrouble, Exit, HoldSeconds, ServerView, SlotEdit, SlotRevert, SlotView, View } from "@/lib/schema"
import { isPending, useControl, useControls, useUnsaved } from "@/lib/use-write"
import type { Refusal } from "@/lib/write"
import { CLIENT_TROUBLES, NAME_IN_USE, refusalWords, UNIFI_TROUBLES } from "@/lib/troubles"
import { boardBoxes, boardOutages, clientLine, drawnServer, exitWords, failedReason, isNameTaken, lastKnown, nextSlotName, outageOf, ownerOf, poolKind, poolOnline, poolUse, routesOf, sameExit, slotDefaultExit, slotDot, slotLine, routeAt, routeNote, routeNoteWords, routeTone, ruleItems, ruleSummary, unestablished, type LineFacts, type Route } from "@/lib/slots"
import { cn } from "@/lib/utils"


/** A UniFi client tile header's ghost icon button, in the same size and ink as `DeleteButton`'s tile chrome. Under a mouse it takes
 * only the header's 24px; under a finger the header is its 28px, as tall as the name's line and its field, so opening or closing
 * the field moves nothing. */
const TILE_ICON = "text-muted-foreground hover:text-foreground shrink-0 not-pointer-coarse:-my-0.5"

/** A tile's dot. A slot on a server is a dot in its rating's colour, and one that failed a red dot; a slot in any of its grey
 * states, Direct, Block, checking or with no VPN Client, is a ring, so it reads apart from green by its shape as well as its
 * colour, faint while it waits for its first check or its VPN Client. Its words are its label. */
function TileDot({ slot, servers }: { slot: SlotView; servers: Map<ServerView["id"], ServerView> }) {
  const { fill, words, pulse } = slotDot(slot, servers)
  if (fill.kind === "rated" || (fill.kind === "status" && (fill.status === "serving" || fill.status === "failed"))) return <SlotDot slot={slot} servers={servers} />
  const quiet = fill.kind === "noClient" || fill.status === "checking"
  return <span role="img" aria-label={words} title={words} className={cn("size-2 shrink-0 rounded-full border-[1.5px]", quiet ? "border-muted-foreground/40" : "border-muted-foreground", pulse && "motion-safe:animate-pulse")} />
}

/** The tile's last line, in the state `slotLine` names. What UniFi couldn't do stands in Trouble words, with its fix where the page
 * has one, and anything else is the default route's line. */
function SlotState({ slot, view, servers, list, out, rename }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; out: SlotOut; rename: () => void }) {
  /* Enable and Recreate are one control, the VPN Client's, bodiless, so whether its write is out is `pending`. Remove is the
   * slot's own, as its Exit and name are, so it waits on `out` with them. */
  const controls = useControls()
  const client = controls.shown(actions.enableClient(slot.id))
  const press = (action: typeof actions.enableClient) => controls.press(action(slot.id), undefined, { what: slot.name })
  const facts: LineFacts = { ...useRouteFacts(view, servers, list)(slot, out === "exit"), unifiTrouble: view.unifiTrouble }
  /* Every wait on the line, a pick or a move or a check, comes before the missing handshake, so the grace starts as the last one ends. */
  const connecting = useConnectingGrace(slot.createdAt, slotLine(slot, facts).kind === "notConnected")
  const state = slotLine(slot, { ...facts, connecting })
  /* A failed route says its reason in the badge and opens `ServerFact` or `PoolFact` on hover/tap/focus, mirroring active tiles. */
  if (state.kind === "ownerOffline") {
    const owner = ownerOf(state.exit, view)
    const pool = owner && poolOnline(owner.view, servers)
    return (
      <PoolFact exit={state.exit} view={view} servers={servers}>
        <button type="button" data-slot="active-server" className={ACTIVE_ROW}>
          <span className="flex min-w-0 flex-1"><OfflineBadge words="Offline" /></span>
          {pool && <>{" "}<Quiet className="shrink-0 whitespace-nowrap tabular-nums">{pool.online} of {pool.of} online</Quiet></>}
        </button>
      </PoolFact>
    )
  }
  if (state.kind === "failed") {
    const server = slot.exit.kind === "server" ? servers.get(slot.exit.server) : undefined
    if (server) {
      return (
        <ServerFact server={server} offline={state.reason}>
          <button type="button" data-slot="active-server" className={ACTIVE_ROW}>
            <span className="flex min-w-0 flex-1"><OfflineBadge words={state.reason} /></span>
          </button>
        </ServerFact>
      )
    }
    return <span className="flex min-w-0 flex-1"><OfflineBadge words={state.reason} /></span>
  }
  switch (state.kind) {
    case "clientDisabled":
      return <><span className="text-warning inline-flex min-w-0 flex-1 items-center gap-1.5"><MarkIcon mark="off" /><span className="truncate">VPN Client disabled</span></span><ActionButton pending={isPending(client.phase)} onClick={() => press(actions.enableClient)}>Enable</ActionButton></>
    case "clientDeleted": {
      /* Remove asks nothing: UniFi already took the client and its routes, so nothing is left to lose. */
      const busy = isPending(client.phase) || out !== null
      return (
        <>
          <Fact lines={[{ words: "Deleted in UniFi, with its routes" }]} className="text-warning min-w-0 flex-1 flex-row items-center gap-1.5"><FaultIcon tone="warn" /><span className="truncate">Deleted</span></Fact>
          <ActionButton pending={isPending(client.phase)} disabled={busy} onClick={() => press(actions.recreateClient)}>Recreate</ActionButton>
          <ActionButton pending={out === "remove"} disabled={busy} onClick={() => controls.press(actions.deleteSlot(slot.id), undefined, { what: slot.name, way: "delete" })}>Remove</ActionButton>
        </>
      )
    }
    case "clientTrouble": {
      const { tone, words } = CLIENT_TROUBLES[state.trouble]
      return (
        <>
          <ToneNote tone={tone} className="flex-1"><span className="truncate">{words}</span></ToneNote>
          {state.trouble === "nameTaken" && <Button size="sm" variant="outline" disabled={out !== null} onClick={rename}>Rename</Button>}
        </>
      )
    }
    case "creatingClient": return <Pending words="Creating VPN Client…" />
    case "noClient": return <ToneNote tone="warn"><span className="truncate">No VPN Client</span></ToneNote>
    case "connecting": return <Pending words="Connecting…" />
    case "notConnected": return <ToneNote tone="warn"><span className="truncate">Not connected</span></ToneNote>
    default: return <RouteState route={slot} line={state} view={view} servers={servers} list={list} />
  }
}

/** The reasons the daemon refuses a picked Exit for (`admitExit` in internal/daemon/commands.go): each is about the Exit, not the slot. */
const EXIT_REFUSALS: ReadonlySet<string> = new Set(["groupGone", "groupEmpty", "sourceGone", "sourceEmpty", "routeGone", "builtInEmpty", "serverGone"])

/** What a refusal of `exit` names when it is the Exit's own: the Exit and its page. Any other is about the slot. */
const refusedExit = (reason: string, exit: Exit, view: View | undefined, servers: Map<ServerView["id"], ServerView>) =>
  EXIT_REFUSALS.has(reason) ? { what: exitWords(exit, view?.groups ?? [], view?.sources ?? [], servers, view?.routes), open: routeOf(exit) } : undefined

/** What of a slot is out on its one control: its name, its Exit (a pick, a Keep or a Revert now), or its delete; null while nothing is. */
type SlotOut = "name" | "exit" | "remove" | null

/** The name and Exit `edit` leaves `slot` on, as the tile shows them while it is out. */
function editedOf(slot: SlotView, edit: SlotEdit | null): { name: string; exit: Exit } {
  const stored = { name: slot.name, exit: slot.exit }
  if (!edit) return stored
  switch (edit.kind) {
    case "rename": return { ...stored, name: edit.name }
    case "setExit": return { ...stored, exit: edit.exit }
    case "keep": return stored
    case "revertNow": return { ...stored, exit: slot.revert?.exit ?? slot.exit }
  }
}

/** A slot's Exit as a conflict names it: with its timed switch's way back, when it has one. */
const heldWords = (slot: SlotView, words: (exit: Exit) => string) =>
  slot.revert === null ? words(slot.exit) : `${words(slot.exit)}, back to ${words(slot.revert.exit)} at ${time(slot.revert.at)}`

/** What the reader's edit asked for, as a conflict names it: a name, an Exit for good or for a while, a Keep or a Revert now. */
function editWords(edit: SlotEdit, slot: SlotView, words: (exit: Exit) => string): string {
  switch (edit.kind) {
    case "rename": return edit.name
    case "setExit": return edit.duration === "always" ? words(edit.exit) : `${words(edit.exit)} for ${holdWords(edit.duration.seconds)}`
    case "keep": return `Keep ${words(slot.exit)}`
    case "revertNow": return `Back to ${words(slot.revert?.exit ?? slot.exit)}`
  }
}

/** A slot's one write, its PUT, as its tile and a delete dialog's blocker row press it, each a way of its own: one edit of the slot as
 * the page shows it. A conflict names what is stored now and what the reader asked for. Keep mine sends a rename or a pick again; a
 * Keep or a Revert now was of the switch the reader saw, so Keep mine puts the slot on that Exit for good, whatever happened since. */
export function useSlotWrite(slot: SlotView, servers: Map<ServerView["id"], ServerView>, way: Extract<SlotWay, "tile" | "repoint">, inDialog = false) {
  const write = useControl(actions.slot(slot.id), way)
  const view = useView().data
  const press = (edit: SlotEdit, shows?: (refusal: Refusal) => boolean) => {
    return write.press(edit, {
      what: slot.name,
      shows,
      precondition: { kind: "replace", revision: slot.version },
      refused: (refusal) => (edit.kind === "setExit" ? refusedExit(refusal.reason, edit.exit, view, servers) : undefined),
      conflict: (data) => {
        const { slots, groups, sources, routes } = data as View
        const now = slots.find((s) => s.id === slot.id)
        if (!now) return null
        if (edit.kind === "keep" && now.revert === null && sameExit(now.exit, slot.exit)) return { kind: "agreed" }
        const words = (exit: Exit) => exitWords(exit, groups, sources, servers, routes)
        if (inDialog) return { kind: "form", stored: now.name !== slot.name ? now.name : heldWords(now, words) }
        const again: SlotEdit = edit.kind === "keep" || edit.kind === "revertNow" ? { kind: "setExit", exit: editedOf(slot, edit).exit, duration: "always" } : edit
        return {
          kind: "control",
          theirs: edit.kind === "rename" ? now.name : heldWords(now, words),
          mine: editWords(edit, slot, words),
          again: { pressed: again, precondition: { kind: "replace", revision: now.version } },
        }
      },
    })
  }
  const pending = isPending(write.phase)
  /* The slot's delete is out on the same control, and sends no edit. */
  const out: SlotOut = !pending ? null : !write.sent ? "remove" : write.sent.kind === "rename" ? "name" : "exit"
  return {
    shown: editedOf(slot, pending ? write.sent : null),
    pending,
    out,
    refusal: write.refusal,
    pick: (exit: Exit) => press({ kind: "setExit", exit, duration: "always" }),
    pickTimed: (exit: Exit, seconds: HoldSeconds) => press({ kind: "setExit", exit, duration: { seconds } }),
    keep: () => press({ kind: "keep" }),
    revertNow: () => press({ kind: "revertNow" }),
    /* A refused name is its field's to draw while `draws` says the field can, and otherwise its toast's. */
    rename: (name: string, draws: () => boolean) => press({ kind: "rename", name }, (refusal) => NAME_REFUSALS.has(refusal.reason) && draws()),
  }
}

/** The question before a slot's delete: not asked, asked, or answered with its Delete, which keeps it open until the write ends. */
type DeleteQuestion = "none" | "asked" | "answered"

/** Deletes a slot, its VPN Client in UniFi with it, so it asks first. Delete is the slot's own write, Pending on its button, and the
 * dialog closes once it ends, however it ended: a landing takes the tile, and a refusal, as while UniFi routes point at the slot, is
 * its toast. It takes no press while any write of the slot or its VPN Client is out. */
function DeleteSlot({ slot, out, held }: { slot: SlotView; out: SlotOut; held: boolean }) {
  const controls = useControls()
  const [question, setQuestion] = useState<DeleteQuestion>("none")
  const trigger = useRef<HTMLButtonElement>(null)
  const removing = out === "remove"
  if (question === "answered" && !removing) setQuestion("none")
  const remove = () => {
    controls.press(actions.deleteSlot(slot.id), undefined, { what: slot.name, way: "delete" })
    setQuestion("answered")
  }
  return (
    <>
      <DeleteButton ref={trigger} surface="tile" name={slot.name} disabled={out !== null || held} className="not-pointer-coarse:-my-0.5" onDelete={() => setQuestion("asked")} />
      <AlertDialog open={question !== "none"} onOpenChange={(open) => { if (!removing) setQuestion(open ? "asked" : "none") }}>
        <AlertDialogContent onCloseAutoFocus={(e) => { if (trigger.current?.isConnected) { e.preventDefault(); focusBack(trigger.current) } }}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {slot.name}?</AlertDialogTitle>
            <AlertDialogDescription>Removes the VPN Client from UniFi. Move any Policy Table routes off it first.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
            <BusyButton variant="destructive" busy={removing} onClick={remove}>Delete</BusyButton>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

const ROUTE_SERVER_BTN = cn("-mx-1.5 inline-flex min-h-6 items-center gap-1.5 rounded-md px-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 focus-visible:ring-inset", HOVER_GROUND)

/** What a route of a route does now, at its row's end, as the route's page shows it: Switching while it moves; on a
 * pool, the flag and ping of the server it is on (opening `ServerFact`); on a server, its ping (`ServerFact`); or
 * Offline (opening `ServerFact` or `PoolFact`), No servers, or Checking. Block and Direct have nothing here. */
function routeNow(route: Route, view: View, servers: Map<ServerView["id"], ServerView>) {
  if (route.pending) return <Quiet className="whitespace-nowrap">Switching…</Quiet>
  if (route.exit.kind === "block" || route.exit.kind === "direct") return null
  switch (route.status) {
    case "failed": {
      const owner = ownerOf(route.exit, view)
      if (owner && owner.view.resolved.length === 0) return <ToneNote tone="bad" className="whitespace-nowrap">No servers</ToneNote>
      const reason = owner && (route.downReason === null || route.downReason === "confirmedDead" || route.downReason === "noUsableServer") ? "Offline" : failedReason(route)
      const note = <ToneNote tone="bad" className="whitespace-nowrap">{reason}</ToneNote>
      if (route.exit.kind === "server") {
        const server = servers.get(route.exit.server)
        if (server) return <ServerFact server={server} offline={reason} side="right"><button type="button" data-slot="route-server" className={ROUTE_SERVER_BTN}>{note}</button></ServerFact>
      }
      if (owner) return <PoolFact exit={owner.exit} view={view} servers={servers} reason={reason} side="right"><button type="button" data-slot="route-server" className={ROUTE_SERVER_BTN}>{note}</button></PoolFact>
      return note
    }
    case "checking": return <Quiet>Checking…</Quiet>
    case "serving": {
      const on = drawnServer(route)
      const server = on === null ? undefined : servers.get(on)
      const ping = <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{ms(server?.health.pingP50Ms ?? null)}</Quiet>
      if (!server) return ping
      return (
        <ServerFact server={server} lastKnown={lastKnown(route)} compact side="right">
          <button type="button" data-slot="route-server" className={ROUTE_SERVER_BTN}>
            <span aria-hidden className="contents">
              {route.exit.kind !== "server" && <Flag code={server.country.code} titled={false} />}
              {ping}
            </span>
          </button>
        </ServerFact>
      )
    }
    default: return null
  }
}

/** A route's Exit as the route's page draws it: Block and Direct with their marks, a server by its flag and name, a pool as its
 * clickable `UseLink`. */
function RouteExit({ route, view, servers, onFollow }: { route: Route; view: View; servers: Map<ServerView["id"], ServerView>; onFollow: () => void }) {
  const { exit } = route
  if (exit.kind === "block" || exit.kind === "direct") {
    const Icon = exit.kind === "block" ? BanIcon : GlobeIcon
    return <span className="text-muted-foreground flex min-w-0 items-center gap-1.5"><Icon className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{exit.kind === "block" ? "Block" : "Direct"}</span></span>
  }
  if (exit.kind === "server") return <span className="flex min-w-0"><ServerName id={exit.server} servers={servers} sources={view.sources} withProvider={false} /></span>
  return <UseLink use={poolUse(exit, view)} onFollow={onFollow} />
}

/** A pool as an Exit, its mark before its name: a group's, a source's, All servers'. */
function PoolWords({ exit, view, servers, className }: { exit: Exit; view: View; servers: Map<ServerView["id"], ServerView>; className?: string }) {
  const kind = poolKind(exit, view.sources)
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {kind !== null && <EntityMark kind={kind} />}
      <span className="truncate">{exitWords(exit, view.groups, view.sources, servers)}</span>
    </span>
  )
}

/** Where a route's Everything else goes now, at the start of its tile's line: Direct, Block, the server it is on with its flag,
 * the Exit while no server is drawn, or Everything else offline. */
function DefaultExit({ slot, route, view, servers }: { slot: SlotView; route: Route; view: View; servers: Map<ServerView["id"], ServerView> }) {
  if (slot.status === "failed") return <OfflineBadge words="Everything else offline" />
  if (route.exit.kind === "direct") return <span className="flex min-w-0 items-center gap-1.5"><GlobeIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden /><span className="truncate">Direct</span></span>
  if (route.exit.kind === "block") return <span className="flex min-w-0 items-center gap-1.5"><BanIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden /><span className="truncate">Block</span></span>
  const on = drawnServer(route)
  if (on && servers.has(on)) return <span className="flex min-w-0"><ServerName id={on} servers={servers} sources={view.sources} withProvider={false} /></span>
  return <PoolWords exit={route.exit} view={view} servers={servers} className="text-muted-foreground" />
}

/** One route of a routed slot as its tile's routes name it: a rule by what it matches, or Everything else, with its Exit. */
type RouteRow = { key: string; name: string; items: readonly string[]; route: Route }

function routeRows(slot: SlotView, view: View): RouteRow[] {
  const [def, ...rules] = routesOf(slot, view.routes)
  const stored = slot.exit.kind === "route" ? view.routes.find((r) => r.id === (slot.exit as { route: string }).route) : undefined
  return [
    ...slot.rules.map((rule, i) => {
      const of = stored?.rules.find((r) => r.id === rule.id)
      return { key: rule.id, name: of ? ruleSummary(of, view.lists) : "Removed rule", items: of ? ruleItems(of, view.lists) : [], route: rules[i] }
    }),
    { key: "default", name: "Everything else", items: [], route: def },
  ]
}

/** The rows of the tile's routes share one set of columns in a popover 30rem wide (`@container/menu`), as the route's page lines its
 * rules up: the rule's number, its list, the arrow, its Exit and what it does now. Narrower, a route on Block or Direct keeps one
 * line, and any other takes two, its Exit under its list as the page's are. */
const ROUTE_COLUMNS = "@min-[30rem]/menu:grid @min-[30rem]/menu:min-h-9 @min-[30rem]/menu:grid-cols-[1.25rem_minmax(0,1.5fr)_auto_minmax(0,0.9fr)_minmax(5.5rem,max-content)] @min-[30rem]/menu:items-center @min-[30rem]/menu:gap-x-2 @min-[30rem]/menu:px-3 @min-[30rem]/menu:py-2"
const ROUTE_ARROW = "text-muted-foreground/50 size-3 shrink-0 @min-[30rem]/menu:size-3.5"

/** The tile's routes, in the popover its last line opens: the route's name linking to its page, then every rule and Everything else
 * with hover cards for full match lists and live servers plus clickable pool Exits. The list scrolls by the keys too. */
function RouteRows({ slot, rows, name, view, servers, onClose }: {
  slot: SlotView; rows: readonly RouteRow[]; name: string; view: View; servers: Map<ServerView["id"], ServerView>; onClose: () => void
}) {
  const routeId = slot.exit.kind === "route" ? slot.exit.route : null
  const stored = view.routes.find((r) => r.id === routeId)
  return (
    <>
      <div className="flex min-w-0 shrink-0 border-b p-1">
        {routeId ? (
          <Button asChild variant="ghost" size="sm" className="h-8 w-full min-w-0 justify-between gap-2 px-2 font-medium">
            <Link to={routeAt(routeId)} state={{ inApp: true }} onClick={onClose} title={`Open ${name}`}>
              <span className="flex min-w-0 items-center gap-2">
                <EntityMark kind="route" tone={stored ? routeTone(stored, view) : null} />
                <span className="truncate">{name}</span>
              </span>
              <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
            </Link>
          </Button>
        ) : (
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2">
            <EntityMark kind="route" tone={stored ? routeTone(stored, view) : null} />
            <span className="truncate font-medium">{name}</span>
          </div>
        )}
      </div>
      <div data-slot="route-rows" role="list" aria-label={`Routes of ${slot.name}`} tabIndex={0}
        className="flex max-h-[min(24rem,60vh)] min-h-0 flex-col divide-y overflow-y-auto overscroll-contain focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset">
        {rows.map((row, i) => {
          const fallback = i === rows.length - 1
          const flat = row.route.exit.kind === "block" || row.route.exit.kind === "direct"
          const status = routeNow(row.route, view, servers)
          const mark = fallback
            ? <span className="flex w-4 shrink-0 @min-[30rem]/menu:w-auto"><CornerDownRightIcon className="text-muted-foreground size-3.5" aria-hidden /></span>
            : <span className="text-muted-foreground w-4 shrink-0 text-2xs pointer-coarse:text-xs font-medium tabular-nums @min-[30rem]/menu:w-auto">{i + 1}</span>
          const list = row.items.length > 0 ? (
            <span className="flex min-w-0 flex-1">
              <Fact lines={row.items.map((words) => ({ words }))} label={row.items.length > 1 ? `${row.name}: ${row.items.join(", ")}` : row.items.join(", ")} side="bottom" align="start" className="min-h-6 max-w-full min-w-0 flex-row items-center">
                <span className="truncate">{row.name}</span>
              </Fact>
            </span>
          ) : (
            <span className={cn("min-w-0 flex-1 truncate", fallback && "text-muted-foreground")}>{row.name}</span>
          )
          const end = status !== null && <span className="ml-auto flex shrink-0 items-center gap-1.5 @min-[30rem]/menu:ml-0 @min-[30rem]/menu:justify-end">{status}</span>
          const body = flat ? (
            <>
              {mark}{list}<ArrowRightIcon aria-hidden className={ROUTE_ARROW} />
              <span className="flex shrink-0 @min-[30rem]/menu:min-w-0"><RouteExit route={row.route} view={view} servers={servers} onFollow={onClose} /></span>
              {end}
            </>
          ) : (
            <>
              <span className="flex min-w-0 items-center gap-2 @min-[30rem]/menu:contents">{mark}{list}</span>
              <span className="flex min-w-0 items-center gap-2 @min-[30rem]/menu:contents">
                <CornerDownRightIcon className="text-muted-foreground/60 ml-1 size-3.5 shrink-0 @min-[30rem]/menu:hidden" aria-hidden />
                <ArrowRightIcon aria-hidden className={cn(ROUTE_ARROW, "@max-[30rem]/menu:hidden")} />
                <span className="flex min-w-0 flex-1"><RouteExit route={row.route} view={view} servers={servers} onFollow={onClose} /></span>
                {end}
              </span>
            </>
          )
          return (
            <div key={row.key} role="listitem" data-slot="route-row" data-route={row.key}
              className={cn("w-full min-w-0 text-left", ROUTE_COLUMNS, flat ? "flex min-h-10 items-center gap-2 px-3 py-2" : "flex flex-col gap-1 px-3 py-2", fallback && "bg-muted/20")}>
              {body}
            </div>
          )
        })}
      </div>
    </>
  )
}

/** Row 3 on a routed tile: VPN Client troubles first; otherwise where Everything else goes, and at the end how many rules,
 * how many are offline, or Switching or Checking. It is one control that opens the route's routes on the board. */
function RoutedState({ slot, view, servers, list, out, rename }: {
  slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; out: SlotOut; rename: () => void
}) {
  const splitId = slot.exit.kind === "route" ? slot.exit.route : null
  const client = clientLine(slot, view.unifiTrouble)
  const quiet = client === null && unestablished(slot)
  const connecting = useConnectingGrace(slot.createdAt, quiet)
  const [open, setOpen] = useState(false)
  if (out === "exit") return <Pending words="Switching…" />
  if (client !== null || quiet || connecting || splitId === null) {
    const resolved = { ...slot, exit: slotDefaultExit(slot, view.routes) }
    return <SlotState slot={resolved} view={view} servers={servers} list={list} out={out} rename={rename} />
  }
  const routes = routesOf(slot, view.routes)
  const defRoute = routes[0]
  const note = routeNote(routes)
  const defExitWords = exitWords(defRoute.exit, view.groups, view.sources, servers)
  const name = view.routes.find((r) => r.id === splitId)?.name ?? "Route"
  const words = routeNoteWords(note)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" data-slot="route-state"
          aria-label={`Routing status for ${slot.name}: ${slot.status === "failed" ? "Everything else offline" : defExitWords}, ${words}`}
          className="-mx-1.5 flex h-auto min-h-7 w-[calc(100%+0.75rem)] min-w-0 items-center justify-start gap-1.5 rounded-md px-1.5 text-left font-normal focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80">
          {/* Its label says where Everything else goes and the rules' note, so what it draws is not heard. */}
          <span aria-hidden className="contents">
            <span className="flex min-w-0 flex-1">
              <DefaultExit slot={slot} route={defRoute} view={view} servers={servers} />
            </span>
            {note.kind === "offline" ? <ToneNote tone="bad" className="shrink-0 whitespace-nowrap">{words}</ToneNote> : <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{words}</Quiet>}
          </span>
          <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="@container/menu w-[min(34rem,calc(100vw-2rem))] gap-0 overflow-hidden p-0">
        <RouteRows slot={slot} rows={routeRows(slot, view)} name={name} view={view} servers={servers} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

/** A timed switch's end, joined to the Exit's control: how long is left, and a press opens what it is, when it goes back and where,
 * with Keep and Revert in the order and the words of the Exit menu's band. Gone with its switch while it has the keys, it leaves
 * them on the Exit beside it. */
function TimerSegment({ slot, revert, view, servers, busy, onKeep, onRevertNow }: {
  slot: SlotView; revert: SlotRevert; view: View; servers: Map<ServerView["id"], ServerView>; busy: boolean; onKeep: () => void; onRevertNow: () => void
}) {
  const now = useNow()
  const mark = useRef<HTMLSpanElement>(null)
  const inCard = useRef(false)
  useLayoutEffect(() => {
    const button = mark.current?.closest("button")
    const combobox = button?.closest("[data-slot=button-group]")?.querySelector<HTMLElement>("[role=combobox]")
    return () => {
      if (combobox && (document.activeElement === button || inCard.current)) {
        combobox.focus({ preventScroll: true })
      }
    }
  }, [])
  const words = (exit: Exit) => exitWords(exit, view.groups, view.sources, servers, view.routes)
  const [temporary, back, at] = [words(slot.exit), words(revert.exit), time(revert.at)]
  const left = timeLeft(revert.at, now)
  const lines: Line[] = [
    { name: "Temporary", words: temporary },
    { name: "Reverts", words: `${at} · in ${left.shown}` },
    { name: "Back to", words: back },
  ]
  const action = (
    <span className="flex flex-wrap gap-1.5 border-t pt-2"
      onFocusCapture={() => { inCard.current = true }}
      onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) inCard.current = false }}>
      <Button type="button" size="sm" variant="outline" data-close disabled={busy} className="max-w-full min-w-0" title={`Keep ${temporary}`} onClick={onKeep}><span className="truncate">Keep {temporary}</span></Button>
      <Button type="button" size="sm" variant="secondary" data-close disabled={busy} className="max-w-full min-w-0" title={`Revert to ${back}`} onClick={onRevertNow}>
        <Undo2Icon aria-hidden /><span className="truncate">Revert to {back}</span>
      </Button>
    </span>
  )
  return (
    <ActionCard lines={lines} action={action} slot="timer-segment" label={`Temporary switch: reverts to ${back} in ${left.heard}`}
      className={cn(buttonVariants({ variant: "outline" }), "bg-secondary/75 hover:bg-accent dark:bg-secondary/75 dark:hover:bg-accent text-foreground shrink-0 font-medium tabular-nums")}>
      <TimerIcon className="size-3.5 shrink-0" aria-hidden />
      <span ref={mark}>{left.shown} left</span>
      <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
    </ActionCard>
  )
}

/** What a failed slot says at the start of its tile's last line, in the destructive red: its reason, with its mark, in place of the
 * line's plain words, so the header keeps its width for the name. */
function OfflineBadge({ words }: { words: string }) {
  return (
    <span data-slot="offline-badge" className="text-destructive inline-flex min-w-0 items-center gap-1 font-medium">
      <FaultIcon tone="bad" className="size-3" /><span className="truncate">{words}</span>
    </span>
  )
}

/** Whether a tile's last line already says its Exit is down, Offline or No servers with its mark, so the Exit above doesn't say it
 * again: the slot's own route or one of its rules failed, while no VPN Client trouble takes the line. */
const saysDown = (slot: SlotView, view: View) => clientLine(slot, view.unifiTrouble) === null && routesOf(slot, view.routes).some((r) => r.status === "failed")

/** A slot's tile. Every tile keeps the exact same compact 3-row height and honest ExitMenu whether plain or routed. A failed
 * slot's tile is red at its edge and faintly in its ground, with its Offline badge on its last line, so it stands out from the board at a glance. */
function SlotTile({ slot, view, servers, list }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useSlotWrite(slot, servers, "tile")
  const rename = useRef<NameEditHandle>(null)
  const client = useControl(actions.enableClient(slot.id))
  const split = slot.exit.kind === "route"
  const failed = slot.status === "failed"
  /* A tile that is down takes the keys from the sidebar's Dashboard entry and the phone's summary, which bring it into view. */
  const down = outageOf(slot) !== null
  const openRename = () => rename.current?.open()
  return (
    <Card size="sm" data-failed={failed || undefined} data-tile={slot.id} tabIndex={down ? -1 : undefined}
      className={cn("@container/tile min-w-0 scroll-mt-4 gap-2 p-3 outline-none focus:outline-2 focus:outline-offset-2 focus:outline-ring", failed && "ring-destructive/45 bg-destructive/[0.05] dark:bg-destructive/[0.14]")} role="group" aria-label={slot.name} data-control={`${actions.slot(slot.id).control} ${actions.enableClient(slot.id).control}`}>
      {/* The dot stays on the name's line while a refused name's reason stands under the field. */}
      <div className="group/tile-header flex min-h-6 items-start gap-2">
        <span className="flex h-6 shrink-0 items-center pointer-coarse:h-7"><TileDot slot={slot} servers={servers} /></span>
        <NameEdit ref={rename} as="span" shown={write.shown.name} start={slot.name} pending={write.out === "name"} waits={write.out !== null}
          refuse={(text) => (isNameTaken(text, view, slot.id) ? NAME_IN_USE : null)} refusal={write.refusal} onCommit={write.rename} />
        <span className="ml-auto flex shrink-0 items-center gap-1.5 group-has-[[data-slot=name-edit][data-editing]]/tile-header:hidden">
          <DeleteSlot slot={slot} out={write.out} held={isPending(client.phase)} />
        </span>
      </div>
      {/* One group whether a timed switch holds or not, so arming or ending one keeps the Exit's control, and its focus, in place. */}
      <ButtonGroup className="w-full min-w-0">
        <ExitMenu value={write.shown.exit} onChange={write.pick} allowRoute routes={view.routes} lists={view.lists} slots={view.slots} busy={write.pending} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
          timed={{ revert: slot.revert, onPickTimed: write.pickTimed, onKeep: write.keep, onRevertNow: write.revertNow }}
          label={`Exit of ${slot.name}`} quietTrouble={saysDown(slot, view)} className="min-w-0 flex-1" />
        {slot.revert !== null && <TimerSegment slot={slot} revert={slot.revert} view={view} servers={servers} busy={write.pending} onKeep={write.keep} onRevertNow={write.revertNow} />}
      </ButtonGroup>
      <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5">
        {split ? <RoutedState slot={slot} view={view} servers={servers} list={list} out={write.out} rename={openRename} />
          : <SlotState slot={slot} view={view} servers={servers} list={list} out={write.out} rename={openRename} />}
      </div>
    </Card>
  )
}

/** A VPN Client someone else made in UniFi, or ours kept after its slot went. It takes a spot and nothing here touches it, so it
 * rests on a quiet solid edge: the dashed one is Add's alone. A kept one says in Trouble words what keeps it, which only UniFi can end,
 * so its header holds the way to UniFi's settings. */
function OccupiedTile({ name, trouble }: { name: string; trouble: ClientTrouble | null }) {
  return (
    <Card size="sm" className="border-border/70 bg-muted/20 dark:bg-muted/15 min-w-0 gap-2 border p-3 ring-0 @row/main:min-h-28" role="group" aria-label={name}>
      <div className="flex min-h-6 items-center gap-2">
        <span className="border-muted-foreground/40 size-2 shrink-0 rounded-full border-[1.5px]" aria-hidden />
        <span className="min-w-0 truncate font-medium" title={name}>{name}</span>
        <span className="ml-auto flex shrink-0">
          <Tip lines={[{ words: "Open UniFi settings" }]}>
            <Button asChild size="icon" variant="ghost" className={TILE_ICON}>
              <ExternalLink href={UNIFI_SETTINGS} label="Open UniFi settings" />
            </Button>
          </Tip>
        </span>
      </div>
      {trouble ? <ToneNote tone={CLIENT_TROUBLES[trouble].tone}><span className="truncate">{CLIENT_TROUBLES[trouble].words}</span></ToneNote> : <Quiet>Managed in UniFi</Quiet>}
    </Card>
  )
}

/** The Add box, in both themes apart from a VPN Client managed in UniFi beside it: a muted ground and a stronger dashed edge. */
const ADD_BOX = "bg-muted/50 text-foreground/70 border-muted-foreground/35 inline-flex h-full min-h-29 w-full items-center justify-center gap-1 rounded-lg border border-dashed text-xs/relaxed pointer-coarse:text-sm/relaxed font-medium [&_svg]:size-4 [&_svg]:shrink-0"

/** The board's last box, which creates a slot. With no UniFi API key it is the way to add one; while UniFi can make no VPN Client for
 * another reason it can't, and its card says why in UniFi's Trouble words. */
function AddBox({ view, servers, list }: { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const trouble = view.unifiTrouble
  if (trouble === "noKey") {
    return <Link to={{ pathname: "/settings", hash: UNIFI_PART }} className={cn(ADD_BOX, "hover:bg-muted/80 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 transition-colors outline-none focus-visible:ring-2")}><KeyRoundIcon />Add API key</Link>
  }
  if (trouble) {
    return (
      <UnifiCard trouble={trouble} answered={view.unifi.acceptedAt} disabled label={`Add client: UniFi ${UNIFI_TROUBLES[trouble].words}`}
        className={cn(ADD_BOX, "cursor-not-allowed flex-row items-center opacity-50")}>
        <span className="flex items-center gap-1"><PlusIcon />Add client</span>
      </UnifiCard>
    )
  }
  return <AddSlot view={view} servers={servers} list={list} />
}

/** A held Enter presses nothing again: one held on Cancel would open the card anew. */
const heldEnter = (e: KeyboardEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** A slot being made, which the page alone holds until Create: its name and Exit, the name it opened with, and, once Create was
 * pressed, how many creates of the board had landed by then. An edit takes the press back: the create that lands then is another's. */
type AddingSlot = { readonly offered: string; readonly name: string; readonly start: Exit; readonly exit: Exit; readonly pressedAt: number | null }

/** The Exit a new slot starts on: the first source with a server that works now, so a first client carries traffic as made, or
 * Block while none has one. */
function startExit(view: View, servers: Map<ServerView["id"], ServerView>): Exit {
  const all = [...servers.values()]
  const working = view.sources.find((source) => all.some((s) => s.source === source.id && serverStanding(s) === "usable" && rate(s).rating !== "bad"))
  return working ? { kind: "source", source: working.id } : { kind: "block" }
}

/** Add makes a VPN Client on the gateway, so a press of it writes nothing: the box becomes the new slot's card, in its place, and
 * the card's Create makes it. The card goes with its slot's landing, with Cancel and Escape, and with the box, when UniFi's
 * trouble takes its place or no VPN Client is left free. Gone, it leaves the keys on the box, unless something else has them. */
function AddSlot({ view, servers, list }: { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  /* Each Create makes a slot at an id of its own, the store's, so one after a create that landed is a second slot, never a 412. */
  const add = useControl(actions.newSlot)
  const creating = isPending(add.phase)
  const [adding, setAdding] = useState<AddingSlot | null>(null)
  if (adding !== null && adding.pressedAt !== null && add.landings > adding.pressedAt) setAdding(null)
  const box = useRef<HTMLButtonElement>(null)
  const open = adding !== null
  const was = useRef(open)
  useLayoutEffect(() => {
    if (was.current && !open && document.activeElement === document.body) box.current?.focus({ preventScroll: true })
    was.current = open
  }, [open])
  /* A refused name is the card's to draw while it holds what Create sent. */
  const held = useRef(false)
  useLayoutEffect(() => {
    held.current = adding !== null && adding.pressedAt !== null
    return () => { held.current = false }
  }, [adding])
  if (adding === null) {
    const offered = nextSlotName(view.slots, view.vpnClients)
    return (
      <button ref={box} type="button" className={cn(ADD_BOX, "hover:bg-muted/80 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 transition-colors outline-none select-none focus-visible:ring-2 aria-disabled:pointer-events-none aria-disabled:opacity-50")}
        aria-disabled={creating || undefined} aria-busy={creating || undefined} data-control={actions.newSlot.control} onKeyDown={heldEnter}
        onClick={() => { if (creating) return; const start = startExit(view, servers); setAdding({ offered, name: offered, start, exit: start, pressedAt: null }) }}>
        {creating ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <PlusIcon />}Add client
      </button>
    )
  }
  /* The create that lands lists the slot under the name the card still holds, which then is its own. */
  const taken = !creating && isNameTaken(adding.name, view)
  const refused = creating || adding.pressedAt === null ? null : add.refusal
  const create = () => {
    const name = adding.name.trim()
    const { exit } = adding
    if (creating || taken || name === "") return
    setAdding({ ...adding, pressedAt: add.landings })
    add.press({ name, exit }, {
      what: name, precondition: { kind: "create" }, refused: (refusal) => refusedExit(refusal.reason, exit, view, servers),
      shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && held.current,
    })
  }
  return <NewSlotCard adding={adding} creating={creating} slow={add.slow} taken={taken} error={taken ? NAME_IN_USE : refused && refusalWords(refused)} edit={(patch) => setAdding({ ...adding, ...patch, pressedAt: null })} cancel={() => setAdding(null)} create={create} view={view} servers={servers} list={list} />
}

/** The new slot's card, in a tile's shape: a muted dot in the status dot's place, its name ready to type over where the tile has its
 * name, its Exit, and Cancel and Create on its line (`DraftActions`), Still saving… before them while the create is slow. A name
 * another VPN Client has is ringed with the reason under it, and Create takes no press. One the daemon refused is too, until the next edit, but Create asks again. Enter in the name creates nothing: Add
 * leaves the keys there, so its second Enter would make a slot. While its create is out the card takes no edit and stays. */
function NewSlotCard({ adding, creating, slow, taken, error, edit, cancel, create, view, servers, list }: {
  adding: AddingSlot; creating: boolean; slow: boolean; taken: boolean; error: string | null; edit: (patch: Pick<AddingSlot, "name"> | Pick<AddingSlot, "exit">) => void; cancel: () => void; create: () => void
  view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>
}) {
  const errorId = useId()
  useUnsaved(adding.name !== adding.offered || !sameExit(adding.exit, adding.start))
  /* The Exit menu is the card's by React's tree alone, so its keys come here too: its Escape closes the menu. */
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!(e.target instanceof Node && e.currentTarget.contains(e.target))) return
    heldEnter(e)
    if (e.key === "Escape" && !creating) cancel()
  }
  return (
    <Card size="sm" className="min-w-0 gap-2 p-3" role="group" aria-label="New client" data-control={actions.newSlot.control} onKeyDown={onKeyDown}>
      <div className="flex h-6 items-center gap-2">
        <RatingMark rating="none" />
        <Input autoFocus aria-label="New client name" className="h-6 flex-1 px-1.5 font-medium" value={adding.name} readOnly={creating} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? errorId : undefined} onFocus={(e) => e.target.select()} onChange={(e) => edit({ name: e.target.value })} />
      </div>
      {error !== null && <FieldError id={errorId}>{error}</FieldError>}
      <ExitMenu value={adding.exit} onChange={(exit) => edit({ exit })} allowRoute routes={view.routes} lists={view.lists} slots={view.slots} busy={creating} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label="Exit of new client" className="w-full" />
      <DraftActions size="sm" busy={creating} slow={slow} canSave={!taken && adding.name.trim() !== ""} discardLabel="Cancel" saveLabel="Create" onDiscard={cancel} onSave={create} className="min-h-6 self-end" />
    </Card>
  )
}

/** The board's grid: as many columns as fit a tile 17rem wide, so a server's name, its ping and the chevron end uncut: three at 1280px,
 * one on a phone. */
const BOARD_GRID = "grid grid-cols-[repeat(auto-fill,minmax(min(17rem,100%),1fr))] gap-2"
/** A box's item in the board's list: the box fills its cell, as tall as the tallest in its row. */
const BOARD_ITEM = "flex min-w-0 *:min-w-0 *:flex-1"

/** Above the board while any slot is offline, only while the sidebar is folded into the Menu (`nav-beside:`, the shell's fact, not
 * the page's width), so it is seen before any tile there: how many, and each by its name, whose press shows its tile. While the
 * sidebar stands, its Dashboard entry says the same, so the fault is told once and the board never moves when a client goes down. The tiles keep their
 * order. Its red, the destructive token drawn a quarter of the way to the ink, reads 6:1 on its tint in both themes. */
function OfflineSummary({ failed }: { failed: readonly SlotView[] }) {
  return (
    <div data-slot="offline-summary" className="border-destructive/35 bg-destructive/[0.06] dark:bg-destructive/[0.12] text-destructive-strong flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg border px-3 py-1.5 text-xs/relaxed pointer-coarse:text-sm/relaxed nav-beside:hidden">
      <FaultIcon tone="bad" />
      <span className="font-medium">{counted(failed.length, "client")} offline:</span>
      {failed.map((slot, i) => (
        <span key={slot.id} className="inline-flex min-w-0 items-center">
          <TextLink aria-label={`Show ${slot.name}`} className="text-current font-medium" onClick={() => showTile(slot.id)}>
            <LinkWords className="truncate">{slot.name}</LinkWords>
          </TextLink>
          {i < failed.length - 1 && <span aria-hidden>,</span>}
        </span>
      ))}
    </div>
  )
}

/** The board of VPN Clients. A server list whose read failed with nothing to show stands once over the tiles, its Retry handing the
 * keys to the board's first control as it lands, and leaves each tile's server at a dash. */
export function Board({ data }: { data: View }) {
  const list = useRead(serversRead)
  const recovered = useRecovered(list.state, ({ parent }) => firstControl(parent?.querySelector("[aria-label='VPN Clients']")))
  const servers = useServerIndex()
  const board = boardBoxes(data.slots, data.vpnClients)
  const { offline } = boardOutages(data.slots)
  const { known, limit } = data.vpnClients
  /* At UniFi's limit there is no box to add with, so its words stand under the board in its place. */
  const full = known && limit > 0 && board.free === 0
  /* A link that names a client, as a pool's Used by does, brings its tile into view once the page has opened at its top. */
  const { key, state } = useLocation() as { key: string; state: { revealSlot?: SlotView["id"] } | null }
  const reveal = state?.revealSlot
  useEffect(() => {
    if (!reveal) return
    const frame = requestAnimationFrame(() => showTile(reveal))
    return () => cancelAnimationFrame(frame)
  }, [key, reveal])
  return (
    <>
      {offline.length > 0 && <OfflineSummary failed={offline} />}
      {list.state === "failed" && <div className="contents" {...recovered}><ReadFailed {...list} /></div>}
      <ul className={BOARD_GRID} aria-label="VPN Clients">
        {board.boxes.map((box) => box.kind === "slot"
          ? <li key={box.slot.id} className={BOARD_ITEM}><SlotTile slot={box.slot} view={data} servers={servers} list={list} /></li>
          : box.kind === "foreign" ? <li key={box.id} className={BOARD_ITEM}><OccupiedTile name={box.name} trouble={box.trouble} /></li> : null)}
        {(!known || board.free > 0) && <li className={BOARD_ITEM}><AddBox view={data} servers={servers} list={list} /></li>}
      </ul>
      {full && <p data-slot="client-limit" className="text-muted-foreground">UniFi VPN Client limit reached ({board.used} of {limit}).</p>}
    </>
  )
}

/** The board while the daemon's view is on its way: boxes in the board's own grid, each with a faint dot, its name's place, the Exit
 * select's frame and chevron with its value's place, and the server line Pending. */
export function BoardWaiting() {
  return (
    <div className={BOARD_GRID} aria-label="VPN Clients">
      {["w-20", "w-14"].map((width) => (
        <Card key={width} size="sm" className="min-w-0 gap-2 p-3">
          <div className="flex h-6 items-center gap-2">
            <RatingMark rating="none" />
            <Skeleton className={cn("h-2 rounded-full", width)} />
          </div>
          <span aria-hidden className={cn(buttonVariants({ variant: "outline" }), "w-full min-w-0 justify-between font-normal")}>
            <Skeleton className="h-2 w-1/3 rounded-full" />
            <ChevronsUpDownIcon className="text-muted-foreground" />
          </span>
          <div data-slot="slot-line" className="flex h-7 items-center gap-1.5"><Pending words="Loading VPN Clients…" /></div>
        </Card>
      ))}
    </div>
  )
}

/** An address the page doesn't have. The top bar names it, so the block holds the mark and the way out. */
export function NotFound() {
  return (
    <EmptyState icon={<FileQuestionIcon aria-label="Not found" />} title="This page doesn't exist or was removed.">
      <Button asChild variant="outline"><Link to="/">Back to Dashboard</Link></Button>
    </EmptyState>
  )
}
