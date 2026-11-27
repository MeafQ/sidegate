import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"
import { Link } from "react-router"
import { ArrowRightIcon, BanIcon, ChevronDownIcon, ChevronRightIcon, ChevronsUpDownIcon, CircleAlertIcon, CornerDownRightIcon, ExternalLinkIcon, FileQuestionIcon, GlobeIcon, PencilIcon, PlusIcon, SplitIcon, TimerIcon, Trash2Icon, Undo2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button, buttonVariants } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { Card } from "@/components/ui/card"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { ExitMenu } from "@/components/exit-menu"
import { OpenMenus, PoolPicker, SwitchLine, usageKey } from "@/components/switch-menu"
import { NAME_REQUIRED, RenameButtons, useNaming } from "@/components/name-edit"
import { EmptyState, useRead, type Read } from "@/components/page"
import { ActionButton, routeOf, RouteState, useConnectingGrace, useRouteFacts } from "@/components/route-line"
import { UnifiCard } from "@/components/app-shell"
import { ServerName } from "@/components/server"
import { Flag } from "@/components/flag"
import { Spinner } from "@/components/ui/spinner"
import { ActionCard, type Line } from "@/components/card"
import { Pending, Quiet, RatingMark, SlotDot, Toned } from "@/components/status"
import { actions, UNIFI_SETTINGS, type SlotWay } from "@/lib/api"
import { counted, holdWords, ms, time, timeLeft } from "@/lib/format"
import { useNow } from "@/lib/clock"
import { serversRead, useServerIndex, useView } from "@/lib/queries"
import type { ClientTrouble, Exit, HoldSeconds, ServerView, SlotEdit, SlotRevert, SlotView, View } from "@/lib/schema"
import { isPending, useControl, useControls, useUnsaved } from "@/lib/use-write"
import type { Refusal } from "@/lib/write"
import { CLIENT_TROUBLES, refusalWords, UNIFI_TROUBLES } from "@/lib/troubles"
import { boardBoxes, clientLine, drawnServer, exitWords, heldPick, isNameTaken, listName, nextSlotName, ownerOf, poolOnline, routesOf, sameExit, slotDefaultExit, slotDot, slotLine, splitNote, splitNoteWords, splitRouteAt, unestablished, type LineFacts, type Owner, type OwnerUsage, type Route } from "@/lib/slots"
import { cn } from "@/lib/utils"


/** A name the page or the daemon refuses as another's. */
const NAME_TAKEN = "Name taken"

/** The reasons the daemon refuses a slot's name for, which its name field draws. */
const NAME_REFUSALS: ReadonlySet<string> = new Set(["nameTaken", "nameMissing"])

/** A slot's name being edited, or shown. The pencil starts it, and so does a taken name's Rename. A name another VPN Client has is
 * refused as it is typed, and one the daemon refuses opens the field again on what was sent, with its reason until the next edit.
 * A refused name keeps the field open, and so does an empty one or a write of the slot that is out: Enter and leaving the field
 * don't take it. `finish` says whether the field closed. */
function useRename(slot: SlotView, view: View, write: ReturnType<typeof useSlotWrite>) {
  const { naming, type, start, finish } = useNaming(null)
  const [sent, setSent] = useState("")
  /* The last refusal the reader has answered, by an edit or Cancel. One from before the tile came was drawn or said then. */
  const [answered, setAnswered] = useState(write.refusal)
  const showing = naming.kind === "showing"
  const refused = showing && !write.pending && write.refusal !== answered ? write.refusal : null
  useUnsaved(refused !== null)
  /* Whether a refusal can have the field: the tile is on the page and nothing is being typed there. */
  const free = useRef(false)
  useLayoutEffect(() => {
    free.current = showing
    return () => { free.current = false }
  }, [showing])
  const text = naming.kind === "naming" ? naming.text : refused !== null ? sent : null
  const error = text === null ? null : text.trim() === "" ? NAME_REQUIRED : isNameTaken(text, view, slot.id) ? NAME_TAKEN : refused && refusalWords(refused)
  const answer = () => setAnswered(write.refusal)
  return {
    text, error, refused,
    type: (typed: string) => {
      answer()
      if (showing) start(typed, slot.name)
      else type(typed)
    },
    start: () => { answer(); start(slot.name) },
    finish: (keep: boolean): boolean => {
      if (keep && (error !== null || write.out !== null)) return false
      answer()
      const typed = finish(keep)?.trim()
      if (typed && typed !== slot.name) {
        setSent(typed)
        write.rename(typed, () => free.current)
      }
      return true
    },
  }
}

/** A tile header's icon button: Rename, Delete and Open in UniFi alike, in one size and ink. On a wider screen it takes only the
 * header's 24px; on a phone the header is its 40px, as tall as the name's field, so opening or closing the field moves nothing. */
const TILE_ICON = "text-muted-foreground hover:text-foreground shrink-0 sm:-my-0.5"

/** The pencil renames. Enter, the ✓ or leaving saves, Esc or the × doesn't. While a rename is out the name shows what was sent,
 * and the pencil's place holds the spinner. While any write of the slot is out the pencil takes no press, so nothing is typed that
 * its one control would drop, but it stays a stop. A refused or empty name is ringed, its reason in the tile's `errorId`. Closed
 * from its keys or its buttons, the field gives the focus back to the pencil, so the keys stay where they were. */
function SlotName({ slot, name, out, rename: { text, error, refused, type, start, finish }, errorId }: { slot: SlotView; name: string; out: SlotOut; rename: ReturnType<typeof useRename>; errorId: string }) {
  const renaming = out === "name"
  const field = useRef<HTMLInputElement>(null)
  const pencil = useRef<HTMLButtonElement>(null)
  /* The field closed from its keys or its buttons, not by the focus leaving it, so the focus goes back to the pencil. */
  const refocus = useRef(false)
  const naming = text !== null
  useEffect(() => {
    if (!naming && refocus.current) pencil.current?.focus()
    refocus.current = false
  }, [naming])
  const close = (keep: boolean) => { if (finish(keep)) refocus.current = true }
  /* A refusal comes when it comes, so its field takes the keys only from nothing. */
  useLayoutEffect(() => { if (refused !== null && document.activeElement === document.body) field.current?.focus() }, [refused])
  if (text === null) {
    const held = out !== null
    return (
      <>
        <span className="min-w-0 truncate font-medium">{name}</span>
        <Button ref={pencil} size="icon" variant="ghost" className={cn(TILE_ICON, "aria-disabled:hover:text-muted-foreground aria-disabled:cursor-default aria-disabled:hover:bg-transparent aria-disabled:not-aria-busy:opacity-50")} aria-label={`Rename ${slot.name}`} title="Rename"
          aria-disabled={held || undefined} aria-busy={renaming || undefined} onClick={() => { if (!held) start() }} onKeyDown={heldEnter}>
          {renaming ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <PencilIcon />}
        </Button>
      </>
    )
  }
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) finish(true) }}>
      <Input ref={field} autoFocus={refused === null} aria-label={`Name of ${slot.name}`} className="h-6 min-w-0 flex-1 px-1.5 font-medium" value={text} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? errorId : undefined}
        onFocus={(e) => e.target.select()} onChange={(e) => type(e.target.value)}
        onKeyDown={(e) => {
          /* The Enter's own press goes no further, or it would land on the pencil that has the focus back by then. */
          if (e.key === "Enter") { e.preventDefault(); close(true) }
          if (e.key === "Escape") close(false)
        }} />
      <RenameButtons refused={error !== null} onSave={() => close(true)} onCancel={() => close(false)} />
    </span>
  )
}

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
  /* A failed route says its reason in the badge, and a pool's line still opens its servers, so a pick can bring one back. */
  if (state.kind === "failed" || state.kind === "ownerOffline") {
    const words = state.kind === "failed" ? state.reason : "Offline"
    const owner = ownerOf(slot.exit, view)
    if (!owner) return <OfflineBadge words={words} />
    const pool = state.kind === "ownerOffline" ? poolOnline(owner.view, servers) : null
    return (
      <SwitchLine menuKey={slot.id} owner={owner} slots={view.slots} splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} servers={servers} sources={view.sources}
        shows={pool ? `${words} · ${pool.online} of ${pool.of} online` : words}>
        <span className="flex min-w-0 flex-1"><OfflineBadge words={words} /></span>
        {pool && <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{pool.online} of {pool.of} online</Quiet>}
      </SwitchLine>
    )
  }
  switch (state.kind) {
    case "clientDisabled":
      return <><span className="text-warning min-w-0 flex-1 truncate">VPN Client disabled</span><ActionButton pending={isPending(client.phase)} onClick={() => press(actions.enableClient)}>Enable</ActionButton></>
    case "clientDeleted": {
      /* Remove asks nothing: UniFi already took the client and its routes, so nothing is left to lose. */
      const busy = isPending(client.phase) || out !== null
      return (
        <>
          <span className="text-warning min-w-0 flex-1 truncate" title="Deleted in UniFi, with its routes">Deleted</span>
          <ActionButton pending={isPending(client.phase)} disabled={busy} onClick={() => press(actions.recreateClient)}>Recreate</ActionButton>
          <ActionButton pending={out === "remove"} disabled={busy} onClick={() => controls.press(actions.deleteSlot(slot.id), undefined, { what: slot.name, way: "delete" })}>Remove</ActionButton>
        </>
      )
    }
    case "clientTrouble": {
      const { tone, words } = CLIENT_TROUBLES[state.trouble]
      return (
        <>
          <Toned tone={tone} className="min-w-0 flex-1 truncate">{words}</Toned>
          {state.trouble === "nameTaken" && <Button size="sm" variant="outline" disabled={out !== null} onClick={rename}>Rename</Button>}
        </>
      )
    }
    case "creatingClient": return <Pending words="Creating VPN Client…" />
    case "noClient": return <span className="text-warning truncate">No VPN Client</span>
    case "connecting": return <Pending words="Connecting…" />
    case "notConnected": return <span className="text-warning truncate">Not connected</span>
    default: return <RouteState route={slot} line={state} menuKey={slot.id} view={view} servers={servers} list={list} />
  }
}

/** The reasons the daemon refuses a picked Exit for (`admitExit` in internal/daemon/commands.go): each is about the Exit, not the slot. */
const EXIT_REFUSALS: ReadonlySet<string> = new Set(["groupGone", "groupEmpty", "sourceGone", "sourceEmpty", "splitRouteGone", "builtInEmpty", "serverGone"])

/** What a refusal of `exit` names when it is the Exit's own: the Exit and its page. Any other is about the slot. */
const refusedExit = (reason: string, exit: Exit, view: View | undefined, servers: Map<ServerView["id"], ServerView>) =>
  EXIT_REFUSALS.has(reason) ? { what: exitWords(exit, view?.groups ?? [], view?.sources ?? [], servers, view?.splitRoutes), open: routeOf(exit) } : undefined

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
        const { slots, groups, sources, splitRoutes } = data as View
        const now = slots.find((s) => s.id === slot.id)
        if (!now) return null
        if (edit.kind === "keep" && now.revert === null && sameExit(now.exit, slot.exit)) return { kind: "agreed" }
        const words = (exit: Exit) => exitWords(exit, groups, sources, servers, splitRoutes)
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
  const removing = out === "remove"
  if (question === "answered" && !removing) setQuestion("none")
  const remove = () => {
    controls.press(actions.deleteSlot(slot.id), undefined, { what: slot.name, way: "delete" })
    setQuestion("answered")
  }
  return (
    <AlertDialog open={question !== "none"} onOpenChange={(open) => { if (!removing) setQuestion(open ? "asked" : "none") }}>
      <AlertDialogTrigger asChild>
        <Button size="icon" variant="ghost" className={TILE_ICON} aria-label={`Delete ${slot.name}`} title="Delete" disabled={out !== null || held}><Trash2Icon /></Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>Delete {slot.name}?</AlertDialogTitle>
          <AlertDialogDescription>Removes the VPN Client from UniFi. Move any Policy Table routes off it first.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-col sm:flex-row">
          <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={removing} aria-busy={removing || undefined} onClick={remove}>
            {removing && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** What a route of a split route does now, at its row's end, as the split route's page shows it: Switching while it moves; on a
 * pool, the flag and ping of the server it is on and, while a manual pick of the pool holds, what is left of it; on a server, its
 * ping; or Offline or Checking. Block and Direct say no more than their Exit does, so they have nothing here. */
function routeNow(route: Route, owner: Owner | null, servers: Map<ServerView["id"], ServerView>, now: number, waits: boolean) {
  if (waits || route.pending) return <Quiet className="whitespace-nowrap">Switching…</Quiet>
  if (route.exit.kind === "block" || route.exit.kind === "direct") return null
  switch (route.status) {
    case "failed": return <Toned tone="bad">Offline</Toned>
    case "checking": return <Quiet>Checking…</Quiet>
    case "serving": {
      const on = drawnServer(route)
      const server = on === null ? undefined : servers.get(on)
      const pick = owner && heldPick(owner.view.preferred, now)
      return (
        <>
          {server && route.exit.kind !== "server" && <Flag code={server.country.code} />}
          <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{ms(server?.health.pingP50Ms ?? null)}</Quiet>
          {pick && (
            <span data-slot="manual-left" className="text-foreground inline-flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums">
              <TimerIcon aria-hidden className="size-3.5 shrink-0" />{timeLeft(pick.endsAt, now).shown} left
            </span>
          )}
        </>
      )
    }
    default: return null
  }
}

/** A route's row in words, for its title and a screen reader: its Exit, then the server it is on with its ping and what is left of a
 * manual pick, or what stands in its way. */
function routeWords(route: Route, owner: Owner | null, exit: string, servers: Map<ServerView["id"], ServerView>, now: number, waits: boolean) {
  if (waits || route.pending) return `${exit} · Switching…`
  if (route.status === "failed") return `${exit} · Offline`
  if (route.status === "checking") return `${exit} · Checking…`
  if (route.status !== "serving") return exit
  const on = drawnServer(route)
  const server = on === null ? undefined : servers.get(on)
  const pick = owner && heldPick(owner.view.preferred, now)
  return [exit, route.exit.kind !== "server" && server?.label, ms(server?.health.pingP50Ms ?? null), pick && `Manual, ${timeLeft(pick.endsAt, now).shown} left`].filter(Boolean).join(" · ")
}

/** A route's Exit as the split route's page draws it: Block and Direct with their marks, a server by its flag and name, a pool by its name. */
function RouteExit({ route, view, servers }: { route: Route; view: View; servers: Map<ServerView["id"], ServerView> }) {
  const { exit } = route
  if (exit.kind === "block" || exit.kind === "direct") {
    const Icon = exit.kind === "block" ? BanIcon : GlobeIcon
    return <span className="text-muted-foreground flex min-w-0 items-center gap-1.5"><Icon className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{exit.kind === "block" ? "Block" : "Direct"}</span></span>
  }
  if (exit.kind === "server") return <span className="flex min-w-0"><ServerName id={exit.server} servers={servers} sources={view.sources} withProvider={false} /></span>
  return <span className="text-foreground min-w-0 truncate">{exitWords(exit, view.groups, view.sources, servers)}</span>
}

/** Where a split route's Everything else goes now, at the start of its tile's line: Direct, Block, the server it is on with its flag,
 * the Exit while no server is drawn, or Default offline. */
function DefaultExit({ slot, route, view, servers }: { slot: SlotView; route: Route; view: View; servers: Map<ServerView["id"], ServerView> }) {
  if (slot.status === "failed") return <OfflineBadge words="Default offline" />
  if (route.exit.kind === "direct") return <span className="flex min-w-0 items-center gap-1.5"><GlobeIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden /><span className="truncate">Direct</span></span>
  if (route.exit.kind === "block") return <span className="flex min-w-0 items-center gap-1.5"><BanIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden /><span className="truncate">Block</span></span>
  const on = drawnServer(route)
  if (on && servers.has(on)) return <span className="flex min-w-0"><ServerName id={on} servers={servers} sources={view.sources} withProvider={false} /></span>
  return <Quiet className="min-w-0 truncate">{exitWords(route.exit, view.groups, view.sources, servers)}</Quiet>
}

/** One route of a split-routed slot as its tile's routes name it: a rule by its list, Everything else, each with its Exit, its usage
 * (the one a press of its pool moves, named as the pool's menu names it) and the pool it can switch, when its Exit is a pool with servers. */
type SplitRow = { key: string; name: string; route: Route; usage: OwnerUsage; owner: Owner | null }

function splitRows(slot: SlotView, view: View): SplitRow[] {
  const [def, ...rules] = routesOf(slot, view.splitRoutes)
  const pool = (route: Route) => { const owner = ownerOf(route.exit, view); return owner && owner.view.resolved.length > 0 ? owner : null }
  return [
    ...slot.rules.map((rule, i) => ({ key: usageKey({ slot, rule }), name: listName(rule.list, view.ruleLists), route: rules[i], usage: { slot, rule }, owner: pool(rules[i]) })),
    { key: usageKey({ slot }), name: "Everything else", route: def, usage: { slot }, owner: pool(def) },
  ]
}

/** The rows of the tile's routes share one set of columns on a wide screen, as the split route's page lines its rules up: the rule's
 * number, its list, the arrow, its Exit and what it does now. On a phone a route on Block or Direct keeps one line, and any other
 * takes two, its Exit under its list as the page's are. */
const ROUTE_COLUMNS = "sm:grid sm:min-h-9 sm:grid-cols-[1.25rem_minmax(0,0.85fr)_auto_minmax(0,1fr)_minmax(8.75rem,max-content)] sm:items-center sm:gap-x-2 sm:px-3 sm:py-2"
const ROUTE_ARROW = "text-muted-foreground/50 size-3 shrink-0 sm:size-3.5"

/** The tile's split routes, in the popover its last line opens: the split route's name, then every rule and Everything else as its
 * page lists them, each with its Exit and what it does now. A route on a pool with servers is a press that opens that pool's servers
 * in the popover's place; any other is read-only. The way to the split route's page ends it. */
function SplitRoutes({ slot, rows, name, view, servers, now, onDrill, onClose }: {
  slot: SlotView; rows: readonly SplitRow[]; name: string; view: View; servers: Map<ServerView["id"], ServerView>; now: number; onDrill: (key: string) => void; onClose: () => void
}) {
  const controls = useControls()
  const splitId = slot.exit.kind === "split" ? slot.exit.split : null
  return (
    <>
      <div className="flex h-9 min-w-0 shrink-0 items-center gap-2 border-b px-3">
        <SplitIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
        <span className="truncate font-medium">{name}</span>
      </div>
      <div data-slot="split-routes" role="list" aria-label={`Routes of ${slot.name}`} className="flex max-h-[min(24rem,60vh)] min-h-0 flex-col divide-y overflow-y-auto overscroll-contain">
        {rows.map((row, i) => {
          const exit = exitWords(row.route.exit, view.groups, view.sources, servers, view.splitRoutes)
          const waits = row.owner !== null && controls.shown(actions.switchTo(row.owner.exit)).phase === "out"
          const fallback = i === rows.length - 1
          const flat = row.route.exit.kind === "block" || row.route.exit.kind === "direct"
          const status = routeNow(row.route, row.owner, servers, now, waits)
          const mark = fallback
            ? <span className="flex w-4 shrink-0 sm:w-auto"><CornerDownRightIcon className="text-muted-foreground size-3.5" aria-hidden /></span>
            : <span className="text-muted-foreground w-4 shrink-0 text-[11px] font-medium tabular-nums sm:w-auto">{i + 1}</span>
          const list = <span className={cn("min-w-0 flex-1 truncate", fallback && "text-muted-foreground")}>{row.name}</span>
          const end = (status !== null || row.owner) && (
            <span className="ml-auto flex shrink-0 items-center gap-1.5 sm:ml-0 sm:justify-end">
              {status}
              {row.owner && <ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />}
            </span>
          )
          const body = flat ? (
            <>
              {mark}{list}<ArrowRightIcon aria-hidden className={ROUTE_ARROW} />
              <span className="flex shrink-0 sm:min-w-0"><RouteExit route={row.route} view={view} servers={servers} /></span>
              {end}
            </>
          ) : (
            <>
              <span className="flex min-w-0 items-center gap-2 sm:contents">{mark}{list}</span>
              <span className="flex min-w-0 items-center gap-2 sm:contents">
                <CornerDownRightIcon className="text-muted-foreground/60 ml-1 size-3.5 shrink-0 sm:hidden" aria-hidden />
                <ArrowRightIcon aria-hidden className={cn(ROUTE_ARROW, "max-sm:hidden")} />
                <span className="flex min-w-0 flex-1"><RouteExit route={row.route} view={view} servers={servers} /></span>
                {end}
              </span>
            </>
          )
          const rowClass = cn("w-full min-w-0 text-left", ROUTE_COLUMNS, flat ? "flex min-h-10 items-center gap-2 px-3 py-2" : "flex flex-col gap-1 px-3 py-2", fallback && "bg-muted/20")
          if (!row.owner) return <div key={row.key} role="listitem" data-slot="split-route-row" data-route={row.key} title={routeWords(row.route, null, exit, servers, now, false)} className={rowClass}>{body}</div>
          const words = routeWords(row.route, row.owner, exit, servers, now, waits)
          return (
            <div key={row.key} role="listitem" className="flex">
              <button type="button" data-slot="split-route-row" data-route={row.key} title={words} aria-label={`${row.name} → ${words}: switch server`} aria-disabled={waits || undefined}
                className={cn(rowClass, "hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:ring-ring/50 min-h-11 outline-none focus-visible:ring-2 focus-visible:ring-inset aria-disabled:hover:bg-transparent")}
                onKeyDown={heldEnter} onClick={() => { if (!waits) onDrill(row.key) }}>
                {body}
              </button>
            </div>
          )
        })}
      </div>
      {splitId && (
        <div className="flex border-t p-1">
          <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground w-full justify-between font-normal">
            <Link to={splitRouteAt(splitId)} state={{ inApp: true }} onClick={onClose}>Edit split route<ChevronRightIcon aria-hidden /></Link>
          </Button>
        </div>
      )}
    </>
  )
}

/** Row 3 on a split-routed tile: VPN Client troubles first; otherwise where Everything else goes, and at the end how many rules,
 * how many are offline, or Switching or Checking. It is one control, as a pool's line is, that opens the split route's routes on the
 * board; a route on a pool opens that pool's servers in the same popover, with the way back to the routes at its top, and a press
 * there switches and closes it. */
function SplitState({ slot, view, servers, list, out, rename }: {
  slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; out: SlotOut; rename: () => void
}) {
  const now = useNow()
  const splitId = slot.exit.kind === "split" ? slot.exit.split : null
  const client = clientLine(slot, view.unifiTrouble)
  const quiet = client === null && unestablished(slot)
  const connecting = useConnectingGrace(slot.createdAt, quiet)
  const [open, setOpen] = useState(false)
  /* The route whose pool's servers stand in the popover's place, and the one whose row takes the keys back when the reader returns. */
  const [drill, setDrill] = useState<string | null>(null)
  const back = useRef<string | null>(null)
  /* Whether the routes give their place to a pool's servers, read as they go: the popover stays open then. */
  const drilling = useRef(false)
  const content = useRef<HTMLDivElement>(null)
  if (out === "exit") return <Pending words="Switching…" />
  if (client !== null || quiet || connecting || splitId === null) {
    const resolved = { ...slot, exit: slotDefaultExit(slot, view.splitRoutes) }
    return <SlotState slot={resolved} view={view} servers={servers} list={list} out={out} rename={rename} />
  }
  const routes = routesOf(slot, view.splitRoutes)
  const defRoute = routes[0]
  const note = splitNote(routes)
  const defExitWords = exitWords(defRoute.exit, view.groups, view.sources, servers)
  const name = view.splitRoutes.find((r) => r.id === splitId)?.name ?? "Split route"
  const rows = splitRows(slot, view)
  const drilled = rows.find((row) => row.key === drill && row.owner !== null)
  const words = splitNoteWords(note)
  const toggle = (on: boolean) => { setOpen(on); if (!on) setDrill(null) }
  const returnTo = () => { back.current = drill; setDrill(null) }
  const drillTo = (key: string) => { drilling.current = true; setDrill(key) }
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" data-slot="split-state"
          aria-label={`Routing status for ${slot.name}: ${slot.status === "failed" ? "Default offline" : defExitWords}, ${words}`}
          className="-mx-1.5 flex h-auto min-h-7 w-[calc(100%+0.75rem)] min-w-0 items-center justify-start gap-1.5 rounded-md px-1.5 text-left font-normal focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="flex min-w-0 flex-1">
            <DefaultExit slot={slot} route={defRoute} view={view} servers={servers} />
          </span>
          {note.kind === "offline" ? <Toned tone="bad" className="shrink-0">{words}</Toned> : <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{words}</Quiet>}
          <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
        </Button>
      </PopoverTrigger>
      {drilled?.owner ? (
        <PoolPicker usage={drilled.usage} owner={drilled.owner} view={view} servers={servers} back={{ label: name, onBack: returnTo }} onPicked={() => toggle(false)} />
      ) : (
        <PopoverContent ref={content} align="start" collisionPadding={16} className="@container/menu max-h-(--radix-popover-content-available-height) w-[min(31rem,calc(100vw-2rem))] gap-0 overflow-hidden p-0"
          onOpenAutoFocus={(e) => {
            drilling.current = false
            const from = back.current
            back.current = null
            if (from === null) return
            /* Back from a pool's servers: the keys go to its row, once the servers' popover has given them up. */
            e.preventDefault()
            setTimeout(() => content.current?.querySelector<HTMLElement>(`[data-route="${CSS.escape(from)}"]`)?.focus())
          }}
          /* Into a pool's servers, the popover stays open: the keys go to its search, not back to the tile. */
          onCloseAutoFocus={(e) => { if (drilling.current) e.preventDefault() }}>
          <SplitRoutes slot={slot} rows={rows} name={name} view={view} servers={servers} now={now} onDrill={drillTo} onClose={() => toggle(false)} />
        </PopoverContent>
      )}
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
  const words = (exit: Exit) => exitWords(exit, view.groups, view.sources, servers, view.splitRoutes)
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
    <ActionCard lines={lines} action={action} slot="timer-segment" label={`Temporary switch: reverts to ${back} in ${left.heard}`} title={`Reverts to ${back} at ${at}`}
      className={cn(buttonVariants({ variant: "outline" }), "bg-secondary/75 hover:bg-accent dark:bg-secondary/75 dark:hover:bg-accent text-foreground shrink-0 font-medium tabular-nums")}>
      <TimerIcon className="size-3.5 shrink-0" aria-hidden />
      <span ref={mark}>{left.shown} left</span>
      <ChevronDownIcon className="text-muted-foreground size-3 shrink-0" aria-hidden />
    </ActionCard>
  )
}

/** A tile's link to UniFi's VPN Clients, as its other header buttons are drawn. */
function OpenInUnifi({ name }: { name: string }) {
  return (
    <Button asChild size="icon" variant="ghost" className={TILE_ICON}>
      <a href={UNIFI_SETTINGS} target="_blank" rel="noreferrer" aria-label={`Open ${name} in UniFi`} title="Open in UniFi"><ExternalLinkIcon aria-hidden /></a>
    </Button>
  )
}

/** What a failed slot says at the start of its tile's last line, in the destructive red: its reason, with its mark, in place of the
 * line's plain words, so the header keeps its width for the name. */
function OfflineBadge({ words }: { words: string }) {
  return (
    <span data-slot="offline-badge" className="text-destructive inline-flex min-w-0 items-center gap-1 font-medium">
      <CircleAlertIcon aria-hidden className="size-3 shrink-0" /><span className="truncate">{words}</span>
    </span>
  )
}

/** A slot's tile. Every tile keeps the exact same compact 3-row height and honest ExitMenu whether plain or split-routed. A failed
 * slot's tile is red at its edge and faintly in its ground, with its Offline badge on its last line, so it stands out from the board at a glance. */
function SlotTile({ slot, view, servers, list }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useSlotWrite(slot, servers, "tile")
  const rename = useRename(slot, view, write)
  const errorId = useId()
  const client = useControl(actions.enableClient(slot.id))
  const split = slot.exit.kind === "split"
  const failed = slot.status === "failed"
  return (
    <Card size="sm" data-failed={failed || undefined} data-tile={slot.id} tabIndex={failed ? -1 : undefined}
      className={cn("min-w-0 scroll-mt-4 gap-2 p-3 outline-none", failed && "ring-destructive/45 bg-destructive/[0.04] dark:bg-destructive/[0.08] focus:outline-2 focus:outline-offset-2 focus:outline-ring")} role="group" aria-label={slot.name} data-control={`${actions.slot(slot.id).control} ${actions.enableClient(slot.id).control}`}>
      <div className="flex min-h-6 items-center gap-2">
        <TileDot slot={slot} servers={servers} />
        <SlotName slot={slot} name={write.shown.name} out={write.out} rename={rename} errorId={errorId} />
        {rename.text === null && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <DeleteSlot slot={slot} out={write.out} held={isPending(client.phase)} />
            <OpenInUnifi name={slot.name} />
          </span>
        )}
      </div>
      {rename.error !== null && <FieldError id={errorId}>{rename.error}</FieldError>}
      {/* One group whether a timed switch holds or not, so arming or ending one keeps the Exit's control, and its focus, in place. */}
      <ButtonGroup className="w-full min-w-0">
        <ExitMenu value={write.shown.exit} onChange={write.pick} allowSplit splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} slots={view.slots} busy={write.pending} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
          timed={{ revert: slot.revert, onPickTimed: write.pickTimed, onKeep: write.keep, onRevertNow: write.revertNow }}
          label={`Exit of ${slot.name}`} className="min-w-0 flex-1" />
        {slot.revert !== null && <TimerSegment slot={slot} revert={slot.revert} view={view} servers={servers} busy={write.pending} onKeep={write.keep} onRevertNow={write.revertNow} />}
      </ButtonGroup>
      <div data-slot="slot-line" className="flex min-h-6 items-center gap-1.5">
        {split ? <SplitState slot={slot} view={view} servers={servers} list={list} out={write.out} rename={rename.start} />
          : <SlotState slot={slot} view={view} servers={servers} list={list} out={write.out} rename={rename.start} />}
      </div>
    </Card>
  )
}

/** A VPN Client someone else made in UniFi, or ours kept after its slot went. It takes a spot and nothing here touches it, so it
 * rests on a quiet solid edge: the dashed one is Add's alone. A kept one says in Trouble words what keeps it, which only UniFi can end. */
function OccupiedTile({ name, trouble }: { name: string; trouble: ClientTrouble | null }) {
  return (
    <Card size="sm" className="border-border/70 bg-muted/20 dark:bg-muted/15 min-h-28 min-w-0 gap-2 border p-3 ring-0" role="group" aria-label={name}>
      <div className="flex min-h-6 items-center gap-2">
        <span className="border-muted-foreground/40 size-2 shrink-0 rounded-full border-[1.5px]" aria-hidden />
        <span className="min-w-0 truncate font-medium">{name}</span>
        <span className="ml-auto flex shrink-0"><OpenInUnifi name={name} /></span>
      </div>
      {trouble ? <Toned tone={CLIENT_TROUBLES[trouble].tone} className="truncate">{CLIENT_TROUBLES[trouble].words}</Toned> : <Quiet>Managed in UniFi</Quiet>}
    </Card>
  )
}

/** The Add box, in both themes apart from a VPN Client managed in UniFi beside it: a muted ground and a stronger dashed edge. */
const ADD_BOX = "bg-muted/50 text-foreground/70 border-muted-foreground/35 inline-flex h-full min-h-29 w-full items-center justify-center gap-1 rounded-lg border border-dashed text-xs/relaxed font-medium [&_svg]:size-4 [&_svg]:shrink-0"

/** The board's last box, which creates a slot. While UniFi can make no VPN Client it can't, and its card says why in UniFi's
 * Trouble words. */
function AddBox({ view, servers, list }: { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const trouble = view.unifiTrouble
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
type AddingSlot = { readonly offered: string; readonly name: string; readonly exit: Exit; readonly pressedAt: number | null }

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
      <button ref={box} type="button" className={cn(ADD_BOX, "hover:bg-muted/80 focus-visible:ring-ring/50 transition-colors outline-none select-none focus-visible:ring-2 aria-disabled:pointer-events-none aria-disabled:opacity-50")}
        aria-disabled={creating || undefined} aria-busy={creating || undefined} data-control={actions.newSlot.control} onKeyDown={heldEnter}
        onClick={() => { if (!creating) setAdding({ offered, name: offered, exit: { kind: "block" }, pressedAt: null }) }}>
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
  return <NewSlotCard adding={adding} creating={creating} taken={taken} error={taken ? NAME_TAKEN : refused && refusalWords(refused)} edit={(patch) => setAdding({ ...adding, ...patch, pressedAt: null })} cancel={() => setAdding(null)} create={create} view={view} servers={servers} list={list} />
}

/** The new slot's card, in a tile's shape: a muted dot in the status dot's place, its name ready to type over where the tile has its
 * name, its Exit, and Cancel and Create on its line. A name another VPN Client has is ringed with the reason under it, and Create
 * takes no press. One the daemon refused is too, until the next edit, but Create asks again. Enter in the name creates nothing: Add
 * leaves the keys there, so its second Enter would make a slot. While its create is out the card takes no edit and stays. */
function NewSlotCard({ adding, creating, taken, error, edit, cancel, create, view, servers, list }: {
  adding: AddingSlot; creating: boolean; taken: boolean; error: string | null; edit: (patch: Pick<AddingSlot, "name"> | Pick<AddingSlot, "exit">) => void; cancel: () => void; create: () => void
  view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>
}) {
  const errorId = useId()
  useUnsaved(adding.name !== adding.offered || adding.exit.kind !== "block")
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
      <ExitMenu value={adding.exit} onChange={(exit) => edit({ exit })} allowSplit splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} slots={view.slots} busy={creating} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label="Exit of new client" className="w-full" />
      <div className="flex min-h-6 items-center justify-end gap-1.5">
        <Button type="button" size="sm" variant="outline" disabled={creating} onClick={cancel}>Cancel</Button>
        <Button type="button" size="sm" disabled={creating || taken || adding.name.trim() === ""} aria-busy={creating || undefined} onClick={create}>
          {creating && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Create
        </Button>
      </div>
    </Card>
  )
}

/** The board's grid: as many columns as fit a tile 17rem wide, so a server's name, its ping and the chevron end uncut: three at 1280px,
 * one on a phone. */
const BOARD_GRID = "grid grid-cols-[repeat(auto-fill,minmax(min(17rem,100%),1fr))] gap-2"

/** Brings a failed slot's tile into view and gives it the keys, its ring showing where it is. */
function showTile(id: SlotView["id"]) {
  const tile = document.querySelector<HTMLElement>(`[data-tile="${CSS.escape(id)}"]`)
  if (!tile) return
  tile.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "nearest" })
  tile.focus({ preventScroll: true })
}

/** Above the board while any slot is offline, so it is seen before any tile: how many, and each by its name, whose press shows its
 * tile. The tiles keep their order. Its red reads 6:1 on its tint in both themes. */
function OfflineSummary({ failed }: { failed: readonly SlotView[] }) {
  return (
    <div data-slot="offline-summary" className="border-destructive/35 bg-destructive/[0.06] dark:bg-destructive/[0.12] flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg border px-3 py-1.5 text-xs/relaxed text-red-800 dark:text-red-200">
      <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="font-medium">{counted(failed.length, "client")} offline:</span>
      {failed.map((slot, i) => (
        <span key={slot.id} className="inline-flex min-w-0 items-center">
          <button type="button" aria-label={`Show ${slot.name}`} className="decoration-current/50 hover:decoration-current min-w-0 truncate rounded-sm font-medium underline underline-offset-2 transition-colors"
            onClick={() => showTile(slot.id)}>{slot.name}</button>
          {i < failed.length - 1 && <span aria-hidden>,</span>}
        </span>
      ))}
    </div>
  )
}

/** The board of VPN Clients. */
export function Board({ data }: { data: View }) {
  const list = useRead(serversRead)
  const servers = useServerIndex()
  const board = boardBoxes(data.slots, data.vpnClients)
  const failed = data.slots.filter((s) => s.status === "failed")
  return (
    <OpenMenus>
      {failed.length > 0 && <OfflineSummary failed={failed} />}
      <div className={BOARD_GRID} role="list" aria-label="VPN Clients">
        {board.boxes.map((box) => box.kind === "slot"
          ? <SlotTile key={box.slot.id} slot={box.slot} view={data} servers={servers} list={list} />
          : box.kind === "foreign" ? <OccupiedTile key={box.id} name={box.name} trouble={box.trouble} /> : null)}
        {(!data.vpnClients.known || board.free > 0) && <AddBox view={data} servers={servers} list={list} />}
      </div>
    </OpenMenus>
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
          <div data-slot="slot-line" className="flex h-6 items-center gap-1.5"><Pending words="Loading VPN Clients…" /></div>
        </Card>
      ))}
    </div>
  )
}

/** An address the page doesn't have. The top bar names it, so the block holds the mark and the way out. */
export function NotFound() {
  return (
    <EmptyState icon={<FileQuestionIcon aria-label="Not found" />}>
      <Button asChild variant="outline"><Link to="/">Dashboard</Link></Button>
    </EmptyState>
  )
}
