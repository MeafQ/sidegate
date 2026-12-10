import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react"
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
import { DotMark, FaultIcon, Pending, Quiet, RatingMark, SlotDot, Toned } from "@/components/status"
import { GatewaySettings, isBlock, NewGatewayCard, OsFix, TurnOffGateway } from "@/components/gateway"
import { actions, UNIFI_SETTINGS, type GatewayWay, type SlotWay } from "@/lib/api"
import { focusBack } from "@/lib/focus"
import { counted, holdWords, ms, time, timeLeft } from "@/lib/format"
import { rate, serverStanding } from "@/lib/health"
import { t } from "@/lib/i18n"
import { useNow } from "@/lib/clock"
import { serversRead, useServerIndex, useView } from "@/lib/queries"
import type { ClientTrouble, Exit, GatewayOn, HoldSeconds, ServerView, SlotEdit, SlotRevert, SlotView, View } from "@/lib/schema"
import { isPending, useControl, useControls, useUnsaved } from "@/lib/use-write"
import type { PressHow, Refusal } from "@/lib/write"
import { CLIENT_TROUBLES, nameInUse, refusalWords, UNIFI_TROUBLES } from "@/lib/troubles"
import { boardBoxes, boardOutages, clientLine, drawnServer, exitWords, failedReason, failsOpen, GATEWAY_ID, gatewayDot, gatewayOn, gatewaySlot, gatewayWarns, isNameTaken, lastKnown, nextSlotName, osWaits, outageOf, ownerOf, poolOnline, poolUse, routesOf, sameExit, slotDefaultExit, slotDot, slotLine, routeAt, routeNote, routeNoteWords, routeTone, ruleItems, ruleSummary, unestablished, type LineFacts, type Route } from "@/lib/slots"
import { cn } from "@/lib/utils"


/** A UniFi client tile header's ghost icon button, in the same size and ink as `DeleteButton`'s tile chrome. Under a mouse it takes
 * only the header's 24px; under a finger the header is its 28px, as tall as the name's line and its field, so opening or closing
 * the field moves nothing. */
const TILE_ICON = "text-muted-foreground hover:text-foreground shrink-0 not-pointer-coarse:-my-0.5"

/** A tile's header band, by what the tile is: a VPN Client's, a failed one's, one UniFi manages, or the Gateway services exit's,
 * hatched (index.css's `hatch`), and amber while it wants the owner's eye. */
const BAND = {
  plain: "bg-muted/40 dark:bg-muted/30 border-border",
  failed: "bg-destructive/[0.09] dark:bg-destructive/[0.18] border-destructive/25",
  quiet: "bg-transparent border-border/70",
  hatched: "bg-muted/65 dark:bg-muted/50 hatch border-border",
  warn: "bg-warning/[0.10] dark:bg-warning/[0.15] hatch-warn border-warning/30",
} as const

/** A tile's card: its header band runs edge to edge, and its body holds the rest. */
export const TILE_CARD = "gap-0 p-0"
export const TILE_BODY = "flex flex-1 flex-col gap-2 px-3 py-2.5"

/** A tile's header band: its dot, its name and its icons on a tinted strip over the body, 36px tall as a field's line is. */
export function TileHeader({ band, className, children }: { band: keyof typeof BAND; className?: string; children: ReactNode }) {
  return <div data-slot="tile-header" className={cn("flex min-h-9 items-center gap-2 border-b px-3 py-1.5", BAND[band], className)}>{children}</div>
}

/** A tile's dot. A slot on a server is a dot in its rating's colour, and one that failed a red dot; a slot in any of its grey
 * states, Direct, Block, checking or with no VPN Client, is a ring, so it reads apart from green by its shape as well as its
 * colour, faint while it waits for its first check or its VPN Client. Its words are its label. */
function TileDot({ slot, servers, connecting = false }: { slot: SlotView; servers: Map<ServerView["id"], ServerView>; connecting?: boolean }) {
  const { fill, words, pulse } = slotDot(slot, servers, connecting)
  if (fill.kind === "rated" || (fill.kind === "status" && (fill.status === "serving" || fill.status === "failed"))) return <SlotDot slot={slot} servers={servers} connecting={connecting} />
  const quiet = fill.kind === "noClient" || fill.status === "checking"
  return <span role="img" aria-label={words} title={words} className={cn("size-2 shrink-0 rounded-full border-[1.5px]", quiet ? "border-muted-foreground/40" : "border-muted-foreground", pulse && "motion-safe:animate-pulse")} />
}

/** The tile's last line, in the state `slotLine` names. What UniFi couldn't do stands in Trouble words, with its fix where the page
 * has one, and anything else is the default route's line. */
function SlotState({ slot, view, servers, list, out, connecting, rename, shownExit = slot.exit }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; out: SlotOut; connecting: boolean; rename: () => void; shownExit?: Exit }) {
  /* Enable and Recreate are one control, the VPN Client's, bodiless, so whether its write is out is `pending`. Remove is the
   * slot's own, as its Exit and name are, so it waits on `out` with them. */
  const controls = useControls()
  const client = controls.shown(actions.enableClient(slot.id))
  const press = (action: typeof actions.enableClient) => controls.press(action(slot.id), undefined, { what: slot.name })
  const facts: LineFacts = { ...useRouteFacts(view, servers, list)(slot, out === "exit"), unifiTrouble: view.unifiTrouble, connecting }
  const state = slotLine(slot, facts)
  /* A failed route says its reason in the badge and opens `ServerFact` or `PoolFact` on hover/tap/focus, mirroring active tiles. */
  if (state.kind === "ownerOffline") {
    const owner = ownerOf(state.exit, view)
    const pool = owner && poolOnline(owner.view, servers)
    return (
      <PoolFact exit={state.exit} view={view} servers={servers}>
        <button type="button" data-slot="active-server" className={ACTIVE_ROW}>
          <span className="flex min-w-0 flex-1"><OfflineBadge words={t("rating.bad")} /></span>
          {pool && <>{" "}<Quiet className="shrink-0 whitespace-nowrap tabular-nums">{t("server.onlineRatioText", { online: pool.online, total: pool.of })}</Quiet></>}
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
      return <><Toned tone="warn" className="min-w-0 flex-1 truncate">{t("slot.noClient.disabled")}</Toned><ActionButton pending={isPending(client.phase)} onClick={() => press(actions.enableClient)}>{t("slots.enable")}</ActionButton></>
    case "clientDeleted": {
      /* Remove asks nothing: UniFi already took the client and its routes, so nothing is left to lose. */
      const busy = isPending(client.phase) || out !== null
      return (
        <>
          <Fact lines={[{ words: t("slots.deletedInUnifi") }]} className="text-warning min-w-0 flex-1 flex-row items-center gap-1.5"><span className="truncate">{t("slots.deleted")}</span></Fact>
          <ActionButton pending={isPending(client.phase)} disabled={busy} onClick={() => press(actions.recreateClient)}>{t("slots.recreate")}</ActionButton>
          <ActionButton pending={out === "remove"} disabled={busy} onClick={() => controls.press(actions.deleteSlot(slot.id), undefined, { what: slot.name, way: "delete" })}>{t("commit.remove")}</ActionButton>
        </>
      )
    }
    case "clientTrouble": {
      const { tone, words } = CLIENT_TROUBLES[state.trouble]
      return (
        <>
          <Toned tone={tone} className="min-w-0 flex-1 truncate">{words}</Toned>
          {state.trouble === "nameTaken" && <Button size="sm" variant="outline" disabled={out !== null} onClick={rename}>{t("slots.rename")}</Button>}
        </>
      )
    }
    case "creatingClient": return <Pending words={t("slots.creatingClient")} />
    case "noClient": return <Toned tone="warn" className="min-w-0 truncate">{t("slot.noClient.none")}</Toned>
    case "connecting": {
      const single = shownExit.kind === "server"
      return <Pending words={t("slots.connectingEllipsis")} value={single ? null : state.server ? <ServerName id={state.server.id} servers={servers} sources={view.sources} withProvider={false} /> : undefined} />
    }
    case "notConnected": return <Toned tone="warn" className="min-w-0 truncate">{t("slot.notConnected")}</Toned>
    default: return <RouteState route={slot} line={state} view={view} servers={servers} list={list} single={shownExit.kind === "server"} />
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
  slot.revert === null ? words(slot.exit) : t("slots.backToAt", { current: words(slot.exit), back: words(slot.revert.exit), time: time(slot.revert.at) })

/** What the reader's edit asked for, as a conflict names it: a name, an Exit for good or for a while, a Keep or a Revert now. */
function editWords(edit: SlotEdit, slot: SlotView, words: (exit: Exit) => string): string {
  switch (edit.kind) {
    case "rename": return edit.name
    case "setExit": return edit.duration === "always" ? words(edit.exit) : t("slots.forDuration", { exit: words(edit.exit), duration: holdWords(edit.duration.seconds) })
    case "keep": return t("delete.keepCurrent", { exit: words(slot.exit) })
    case "revertNow": return t("slots.backTo", { exit: words(slot.revert?.exit ?? slot.exit) })
  }
}

/** What an edit of an Exit's owner presses: one edit of what the page shows, `slot`, at its version. A conflict names what is stored
 * now, read by `stored`, and what the reader asked for. Keep mine sends a rename or a pick again; a Keep or a Revert now was of the
 * switch the reader saw, so Keep mine puts it on that Exit for good, whatever happened since. */
function editPress(write: { press: (edit: SlotEdit, how: Omit<PressHow<SlotEdit>, "way">) => void }, slot: SlotView, servers: Map<ServerView["id"], ServerView>, view: View | undefined, stored: (data: View) => SlotView | null, inDialog: boolean) {
  return (edit: SlotEdit, shows?: (refusal: Refusal) => boolean) => write.press(edit, {
    what: slot.name,
    shows,
    precondition: { kind: "replace", revision: slot.version },
    refused: (refusal) => (edit.kind === "setExit" ? refusedExit(refusal.reason, edit.exit, view, servers) : undefined),
    conflict: (data) => {
      const { groups, sources, routes } = data as View
      const now = stored(data as View)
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

/** An Exit's picks, for good or for a while, and its timed switch's Keep and Revert now, as `press` sends them. */
const exitEdits = (press: (edit: SlotEdit) => void) => ({
  pick: (exit: Exit) => press({ kind: "setExit", exit, duration: "always" }),
  pickTimed: (exit: Exit, seconds: HoldSeconds) => press({ kind: "setExit", exit, duration: { seconds } }),
  keep: () => press({ kind: "keep" }),
  revertNow: () => press({ kind: "revertNow" }),
})

/** A slot's one write, its PUT, as its tile and a delete dialog's blocker row press it, each a way of its own: one edit of the slot as
 * the page shows it. */
export function useSlotWrite(slot: SlotView, servers: Map<ServerView["id"], ServerView>, way: Extract<SlotWay, "tile" | "repoint">, inDialog = false) {
  const write = useControl(actions.slot(slot.id), way)
  const view = useView().data
  const press = editPress(write, slot, servers, view, (data) => data.slots.find((s) => s.id === slot.id) ?? null, inDialog)
  const pending = isPending(write.phase)
  /* The slot's delete is out on the same control, and sends no edit. */
  const out: SlotOut = !pending ? null : !write.sent ? "remove" : write.sent.kind === "rename" ? "name" : "exit"
  return {
    shown: editedOf(slot, pending ? write.sent : null),
    pending,
    out,
    refusal: write.refusal,
    ...exitEdits(press),
    /* A refused name is its field's to draw while `draws` says the field can, and otherwise its toast's. */
    rename: (name: string, draws: () => boolean) => press({ kind: "rename", name }, (refusal) => NAME_REFUSALS.has(refusal.reason) && draws()),
  }
}

/** The Gateway services exit's Exit, its PATCH, as its tile and a delete dialog's blocker row press it: a slot's edit but a rename,
 * on the exit's one control, which its apps' boxes and Turn off share. Only an edit out of these is the Exit's: an app's box leaves
 * the Exit as it is. */
export function useGatewayWrite(gateway: GatewayOn, servers: Map<ServerView["id"], ServerView>, way: Extract<GatewayWay, "tile" | "repoint">, inDialog = false) {
  const write = useControl(actions.gatewayEdit, way)
  const view = useView().data
  const slot = gatewaySlot(gateway)
  const press = editPress(write, slot, servers, view, (data) => { const on = gatewayOn(data.gateway); return on && gatewaySlot(on) }, inDialog)
  const out = isPending(write.phase)
  const edit = out && write.sent !== null && "kind" in write.sent ? write.sent : null
  return { slot, shown: editedOf(slot, edit), pending: out, picking: edit !== null && write.way === way, refusal: write.refusal, ...exitEdits(press) }
}

/** The question before a slot's delete: not asked, asked, or answered with its Delete (keeping the control's landings at press
 * so a landed delete holds the dialog open and busy until the tile unmounts with the updated view, while a refusal closes it). */
type DeleteQuestion = { readonly kind: "none" } | { readonly kind: "asked" } | { readonly kind: "answered"; readonly landings: number }

/** Deletes a slot, its VPN Client in UniFi with it, so it asks first. Delete is the slot's own write, Pending on its button; on
 * landing the dialog stays open and busy until the tile unmounts atomically with the view, and on refusal (as while UniFi routes
 * point at the slot) it closes with its toast. It takes no press while any write of the slot or its VPN Client is out. */
function DeleteSlot({ slot, out, held }: { slot: SlotView; out: SlotOut; held: boolean }) {
  const deletion = useControl(actions.deleteSlot(slot.id), "delete")
  const [question, setQuestion] = useState<DeleteQuestion>({ kind: "none" })
  const trigger = useRef<HTMLButtonElement>(null)
  const landed = question.kind === "answered" && deletion.landings > question.landings
  const removing = out === "remove" || landed
  if (question.kind === "answered" && !removing) setQuestion({ kind: "none" })
  const remove = () => {
    setQuestion({ kind: "answered", landings: deletion.landings })
    deletion.press(undefined, { what: slot.name })
  }
  return (
    <>
      <DeleteButton ref={trigger} surface="tile" name={slot.name} disabled={out !== null || held} className="not-pointer-coarse:-my-0.5" onDelete={() => setQuestion({ kind: "asked" })} />
      <AlertDialog open={question.kind !== "none"} onOpenChange={(open) => { if (!removing) setQuestion(open ? { kind: "asked" } : { kind: "none" }) }}>
        <AlertDialogContent onCloseAutoFocus={(e) => { if (trigger.current?.isConnected) { e.preventDefault(); focusBack(trigger.current) } }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("delete.title", { name: slot.name })}</AlertDialogTitle>
            <AlertDialogDescription>{t("slots.deleteDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>{t("commit.cancel")}</AlertDialogCancel>
            <BusyButton variant="destructive" busy={removing} onClick={remove}>{t("commit.delete")}</BusyButton>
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
  if (route.pending) return <Quiet className="whitespace-nowrap">{t("common.switchingEllipsis")}</Quiet>
  if (route.exit.kind === "block" || route.exit.kind === "direct") return null
  switch (route.status) {
    case "failed": {
      const owner = ownerOf(route.exit, view)
      if (owner && owner.view.resolved.length === 0) return <Toned tone="bad" className="whitespace-nowrap">{t("common.noServers")}</Toned>
      const reason = owner && (route.downReason === null || route.downReason === "confirmedDead" || route.downReason === "noUsableServer") ? t("rating.bad") : failedReason(route)
      const note = <Toned tone="bad" className="whitespace-nowrap">{reason}</Toned>
      if (route.exit.kind === "server") {
        const server = servers.get(route.exit.server)
        if (server) return <ServerFact server={server} offline={reason} side="right"><button type="button" data-slot="route-server" className={ROUTE_SERVER_BTN}>{note}</button></ServerFact>
      }
      if (owner) return <PoolFact exit={owner.exit} view={view} servers={servers} reason={reason} side="right"><button type="button" data-slot="route-server" className={ROUTE_SERVER_BTN}>{note}</button></PoolFact>
      return note
    }
    case "checking": return <Quiet>{t("common.checkingEllipsis")}</Quiet>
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
    return <span className="text-muted-foreground flex min-w-0 items-center gap-1.5"><Icon className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{exit.kind === "block" ? t("common.block") : t("common.direct")}</span></span>
  }
  if (exit.kind === "server") return <span className="flex min-w-0"><ServerName id={exit.server} servers={servers} sources={view.sources} withProvider={false} /></span>
  return <UseLink use={poolUse(exit, view)} onFollow={onFollow} />
}

/** One route of a routed slot as its tile's routes name it: a rule by what it matches, or Everything else, with its Exit. */
type RouteRow = { key: string; name: string; items: readonly string[]; route: Route }

function routeRows(slot: SlotView, view: View): RouteRow[] {
  const [def, ...rules] = routesOf(slot, view.routes)
  const stored = slot.exit.kind === "route" ? view.routes.find((r) => r.id === (slot.exit as { route: string }).route) : undefined
  return [
    ...slot.rules.map((rule, i) => {
      const of = stored?.rules.find((r) => r.id === rule.id)
      return { key: rule.id, name: of ? ruleSummary(of, view.lists) : t("slots.removedRuleTitle"), items: of ? ruleItems(of, view.lists) : [], route: rules[i] }
    }),
    { key: "default", name: t("delete.everythingElse"), items: [], route: def },
  ]
}

/** The rows of the tile's routes share one set of columns in a popover 30rem wide (`@container/menu`), as the route's page lines its
 * rules up: the rule's number, its list, the arrow, its Exit and what it does now. Narrower, a route on Block or Direct keeps one
 * line, and any other takes two, its Exit under its list as the page's are. */
const ROUTE_COLUMNS = "@min-[30rem]/menu:grid @min-[30rem]/menu:min-h-9 @min-[30rem]/menu:grid-cols-[1.25rem_minmax(0,1.5fr)_auto_minmax(0,0.9fr)_minmax(5.5rem,max-content)] @min-[30rem]/menu:items-center @min-[30rem]/menu:gap-x-2 @min-[30rem]/menu:px-3 @min-[30rem]/menu:py-2"
const ROUTE_ARROW = "text-muted-foreground/50 size-3 shrink-0 @min-[30rem]/menu:size-3.5"

/** A rule's match summary in `RouteRows`: opens a `Fact` card when multiple items hide behind `+N` or when a single item's label
 * actually truncates; an untruncated single item stays plain text so hovering never pops up identical words. */
function RuleListName({ name, items, fallback }: { name: string; items: readonly string[]; fallback: boolean }) {
  const textRef = useRef<HTMLSpanElement>(null)
  const [cut, setCut] = useState(false)
  const single = items.length === 1
  useLayoutEffect(() => {
    const el = single ? textRef.current : null
    if (!el) return
    const obs = new ResizeObserver(() => setCut(el.scrollWidth > el.clientWidth + 1))
    obs.observe(el)
    return () => obs.disconnect()
  }, [single, name])
  if (items.length > 1) {
    return (
      <span className="flex min-w-0 flex-1">
        <Fact lines={items.map((words) => ({ words }))} label={`${name}: ${items.join(", ")}`} side="bottom" align="start" className="min-h-6 max-w-full min-w-0 flex-row items-center">
          <span className="truncate">{name}</span>
        </Fact>
      </span>
    )
  }
  if (single && cut) {
    return (
      <span className="flex min-w-0 flex-1">
        <Fact lines={[{ words: items[0] }]} label={items[0]} side="bottom" align="start" className="min-h-6 max-w-full min-w-0 flex-row items-center">
          <span ref={textRef} className="truncate">{name}</span>
        </Fact>
      </span>
    )
  }
  return <span ref={single ? textRef : undefined} className={cn("min-w-0 flex-1 truncate", fallback && "text-muted-foreground")}>{name}</span>
}

/** The tile's routes, in the popover its last line opens: the route's name linking to its page, then every rule and Everything else
 * with hover cards for multi-match/truncated rules and live servers plus clickable pool Exits. The list scrolls by the keys too. */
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
            <Link to={routeAt(routeId)} state={{ inApp: true }} onClick={onClose} title={t("slots.openRoute", { name })}>
              <span className="flex min-w-0 items-center gap-2">
                <EntityMark kind="route" tone={stored ? routeTone(stored, view) : null} surface="popover" />
                <span className="truncate">{name}</span>
              </span>
              <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
            </Link>
          </Button>
        ) : (
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2">
            <EntityMark kind="route" tone={stored ? routeTone(stored, view) : null} surface="popover" />
            <span className="truncate font-medium">{name}</span>
          </div>
        )}
      </div>
      <div data-slot="route-rows" role="list" aria-label={t("slots.routesOf", { name: slot.name })} tabIndex={0}
        className="flex max-h-[min(24rem,60vh)] min-h-0 flex-col divide-y overflow-y-auto overscroll-contain focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset">
        {rows.map((row, i) => {
          const fallback = i === rows.length - 1
          const flat = row.route.exit.kind === "block" || row.route.exit.kind === "direct"
          const status = routeNow(row.route, view, servers)
          const mark = fallback
            ? <span className="flex w-4 shrink-0 @min-[30rem]/menu:w-auto"><CornerDownRightIcon className="text-muted-foreground size-3.5" aria-hidden /></span>
            : <span className="text-muted-foreground w-4 shrink-0 text-2xs pointer-coarse:text-xs font-medium tabular-nums @min-[30rem]/menu:w-auto">{i + 1}</span>
          const list = <RuleListName name={row.name} items={row.items} fallback={fallback} />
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

/** Row 3 on a routed tile: VPN Client troubles first; otherwise a clear route summary (rule count + inline status like offline,
 * switching, checking, connecting, or not connected — or fallback exit when healthy) that opens the full per-rule breakdown
 * popover without regressing into a skeleton bar while waiting for the WireGuard handshake. */
function RoutedState({ slot, view, servers, list, out, connecting, rename }: {
  slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; out: SlotOut; connecting: boolean; rename: () => void
}) {
  const splitId = slot.exit.kind === "route" ? slot.exit.route : null
  const client = clientLine(slot, view.unifiTrouble)
  const [open, setOpen] = useState(false)
  const openedByPointer = useRef(false)
  if (out === "exit") return <Pending words={t("common.switchingEllipsis")} />
  if (client !== null || splitId === null) {
    const resolved = { ...slot, exit: slotDefaultExit(slot, view.routes) }
    return <SlotState slot={resolved} view={view} servers={servers} list={list} out={out} connecting={connecting} rename={rename} />
  }
  const routes = routesOf(slot, view.routes)
  const defRoute = routes[0]
  const totalRules = routes.slice(1).length
  const note = routeNote(routes)
  const defExitWords = exitWords(defRoute.exit, view.groups, view.sources, servers)
  const name = view.routes.find((r) => r.id === splitId)?.name ?? t("shell.title.route")
  const words = routeNoteWords(note)
  const defFailed = slot.status === "failed"
  const tunnel = unestablished(slot) ? (connecting ? "connecting" : "notConnected") : null
  const rulesText = counted(totalRules, "rule")
  const healthy = !defFailed && note.kind === "rules" && tunnel === null
  const leftText = totalRules > 0
    ? (healthy ? t("exit.rulesElse", { rules: rulesText, def: defExitWords }) : rulesText)
    : (defFailed ? t("slot.everythingElseOffline") : t("slots.elseDef", { def: defExitWords }))
  const rightText = defFailed
    ? (totalRules > 0 ? t("slots.defaultOffline") : null)
    : note.kind === "offline" || note.kind === "switching" || note.kind === "checking"
      ? words
      : tunnel === "connecting" ? t("slots.connectingEllipsis")
      : tunnel === "notConnected" ? t("slot.notConnected")
      : null
  const rightTone = defFailed || note.kind === "offline" ? "bad"
    : tunnel === "notConnected" && note.kind === "rules" ? "warn"
    : null
  const spoken = [leftText, rightText].filter(Boolean).join(", ")
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" data-slot="route-state"
          aria-label={t("slots.routingStatusFor", { spoken, name: slot.name })}
          onPointerDown={() => { openedByPointer.current = true }}
          onKeyDown={() => { openedByPointer.current = false }}
          className="-mx-1.5 flex h-auto min-h-7 w-[calc(100%+0.75rem)] min-w-0 items-center justify-start gap-1.5 rounded-md px-1.5 text-left font-normal focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80">
          {/* Visible text leads the accessible name (WCAG 2.5.3). */}
          <span aria-hidden className="contents">
            <span className="flex min-w-0 flex-1 items-center">
              {totalRules > 0 ? (
                <span className="min-w-0 truncate tabular-nums">
                  {rulesText}
                  {healthy && <Quiet>{t("slots.elseInline", { def: defExitWords })}</Quiet>}
                </span>
              ) : defFailed ? (
                <Toned tone="bad" className="min-w-0 truncate">{t("slot.everythingElseOffline")}</Toned>
              ) : (
                <Quiet className="truncate">{t("slots.elseDef", { def: defExitWords })}</Quiet>
              )}
            </span>
            {rightText !== null && (
              rightTone !== null
                ? <Toned tone={rightTone} className="shrink-0">{rightText}</Toned>
                : <Quiet className="shrink-0 whitespace-nowrap tabular-nums">{rightText}</Quiet>
            )}
          </span>
          <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="@container/menu w-[min(34rem,calc(100vw-2rem))] gap-0 overflow-hidden p-0"
        onOpenAutoFocus={(e) => {
          /* Skip Radix's programmatic focus on mouse/touch opens so the scrollable list never flashes an unwanted focus ring. */
          if (openedByPointer.current) {
            e.preventDefault()
            openedByPointer.current = false
          }
        }}>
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
    { name: t("slots.temporary"), words: temporary },
    { name: t("slots.reverts"), words: t("slots.revertsAtIn", { at, left: left.shown }) },
    { name: t("slots.backToLabel"), words: back },
  ]
  const keepLabel = t("delete.keepCurrent", { exit: temporary })
  const revertLabel = t("exit.revertTo", { back })
  const action = (
    <span className="flex flex-wrap gap-1.5 border-t pt-2"
      onFocusCapture={() => { inCard.current = true }}
      onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) inCard.current = false }}>
      <Button type="button" size="sm" variant="outline" data-close disabled={busy} className="max-w-full min-w-0" title={keepLabel} onClick={onKeep}><span className="truncate">{keepLabel}</span></Button>
      <Button type="button" size="sm" variant="secondary" data-close disabled={busy} className="max-w-full min-w-0" title={revertLabel} onClick={onRevertNow}>
        <Undo2Icon aria-hidden /><span className="truncate">{revertLabel}</span>
      </Button>
    </span>
  )
  return (
    <ActionCard lines={lines} action={action} slot="timer-segment" label={t("slots.temporarySwitchAria", { back, left: left.heard })}
      className={cn(buttonVariants({ variant: "outline" }), "bg-secondary/75 hover:bg-accent dark:bg-secondary/75 dark:hover:bg-accent text-foreground shrink-0 font-medium tabular-nums")}>
      <TimerIcon className="size-3.5 shrink-0" aria-hidden />
      <span ref={mark}>{t("slots.leftBadge", { left: left.shown })}</span>
      <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
    </ActionCard>
  )
}

/** What a failed slot says at the start of its tile's last line, in the destructive red: plain words matching the tile's red dot
 * and tint, without a redundant fault icon. */
function OfflineBadge({ words }: { words: string }) {
  return (
    <span data-slot="offline-badge" className="text-destructive inline-flex min-w-0 items-center font-medium">
      <span className="truncate">{words}</span>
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
  /* Every wait on the line (creating client, picking, switching, checking) comes before the missing handshake, so one grace timer
   * serves both the status line and the tile dot without resetting on branch transitions. */
  const facts: LineFacts = { ...useRouteFacts(view, servers, list)(slot, write.out === "exit"), unifiTrouble: view.unifiTrouble }
  const waitingForHandshake = split
    ? clientLine(slot, view.unifiTrouble) === null && write.out !== "exit" && !routesOf(slot, view.routes).some((r) => r.pending || r.status === "checking") && unestablished(slot)
    : slotLine(slot, facts).kind === "notConnected"
  const connecting = useConnectingGrace(slot.createdAt, waitingForHandshake)
  /* A tile that is down takes the keys from the sidebar's Dashboard entry and the phone's summary, which bring it into view. */
  const down = outageOf(slot) !== null
  const openRename = () => rename.current?.open()
  return (
    <Card size="sm" data-failed={failed || undefined} data-tile={slot.id} tabIndex={down ? -1 : undefined}
      className={cn("@container/tile min-w-0 scroll-mt-4 outline-none focus:outline-2 focus:outline-offset-2 focus:outline-ring", TILE_CARD, failed && "ring-destructive/45 bg-destructive/[0.05] dark:bg-destructive/[0.14]")} role="group" aria-label={slot.name} data-control={`${actions.slot(slot.id).control} ${actions.enableClient(slot.id).control}`}>
      {/* The dot stays on the name's line while a refused name's reason stands under the field. */}
      <TileHeader band={failed ? "failed" : "plain"} className="group/tile-header items-start">
        <span className="flex h-6 shrink-0 items-center pointer-coarse:h-7"><TileDot slot={slot} servers={servers} connecting={connecting} /></span>
        <NameEdit ref={rename} as="span" shown={write.shown.name} start={slot.name} pending={write.out === "name"} waits={write.out !== null}
          refuse={(text) => (isNameTaken(text, view, slot.id) ? nameInUse() : null)} refusal={write.refusal} onCommit={write.rename} />
        <span className="ml-auto flex shrink-0 items-center gap-1.5 group-has-[[data-slot=name-edit][data-editing]]/tile-header:hidden">
          <DeleteSlot slot={slot} out={write.out} held={isPending(client.phase)} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        {/* One group whether a timed switch holds or not, so arming or ending one keeps the Exit's control, and its focus, in place. */}
        <ButtonGroup className="w-full min-w-0">
          <ExitMenu value={write.shown.exit} onChange={write.pick} allowRoute routes={view.routes} lists={view.lists} slots={view.slots} busy={write.pending} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
            timed={{ revert: slot.revert, onPickTimed: write.pickTimed, onKeep: write.keep, onRevertNow: write.revertNow }}
            label={t("delete.exitOf", { name: slot.name })} quietTrouble={saysDown(slot, view)} className="min-w-0 flex-1" />
          {slot.revert !== null && <TimerSegment slot={slot} revert={slot.revert} view={view} servers={servers} busy={write.pending} onKeep={write.keep} onRevertNow={write.revertNow} />}
        </ButtonGroup>
        <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5">
          {split ? <RoutedState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={connecting} rename={openRename} />
            : <SlotState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={connecting} rename={openRename} shownExit={write.shown.exit} />}
        </div>
      </div>
    </Card>
  )
}

/** The Gateway services exit's dot: a slot's, amber where its Exit carries nothing, since its traffic then fails open to the WAN, and
 * while unifi-core waits. */
function GatewayDot({ gateway, servers }: { gateway: GatewayOn; servers: Map<ServerView["id"], ServerView> }) {
  if (gatewayWarns(gateway)) return <DotMark look={gatewayDot(gateway, servers)} />
  return <TileDot slot={gatewaySlot(gateway)} servers={servers} />
}

/** The Gateway services exit's tile, pinned first on the board and apart from the VPN Clients by its hatched band: it takes none of
 * UniFi's spots, so it has no name to change and nothing of UniFi's. Its settings open from its header, and Turn off sits where a
 * client's Delete does. Its Exit is any but Block, for good or for a while, as a tile's is. Its last line is a client's, unless its
 * Exit is offline, when it says the traffic goes out the WAN, never that it is dropped, or unifi-core waits, with the press that
 * fixes it. Either one turns the tile amber. */
function GatewayTile({ gateway, view, servers, list }: { gateway: GatewayOn; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useGatewayWrite(gateway, servers, "tile")
  const { slot } = write
  const out: SlotOut = write.picking ? "exit" : null
  const open = failsOpen(gateway)
  const waits = osWaits(gateway)
  const warn = open || waits
  const words = write.picking ? null : open ? t("gateway.failOpen") : waits ? t(gateway.osStatus === "missing" ? "gateway.os.missing" : "gateway.os.restartRequired") : null
  return (
    <Card size="sm" data-tile={GATEWAY_ID} data-fails-open={open || undefined} data-warns={warn || undefined} tabIndex={-1} role="group" aria-label={slot.name} data-control={actions.gateway.control}
      className={cn("@container/tile min-w-0 scroll-mt-4 outline-none focus:outline-2 focus:outline-offset-2 focus:outline-ring", TILE_CARD, warn && "ring-warning/45")}>
      <TileHeader band={warn ? "warn" : "hatched"}>
        <span className="flex h-6 shrink-0 items-center pointer-coarse:h-7"><GatewayDot gateway={gateway} servers={servers} /></span>
        <EntityMark kind="gateway" />
        <span className="min-w-0 truncate font-medium" title={slot.name}>{slot.name}</span>
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          <GatewaySettings gateway={gateway} className={TILE_ICON} />
          <TurnOffGateway gateway={gateway} className="not-pointer-coarse:-my-0.5" />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <ButtonGroup className="w-full min-w-0">
          <ExitMenu value={write.shown.exit} onChange={write.pick} allowRoute routes={view.routes} lists={view.lists} slots={view.slots} busy={write.pending} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
            exclude={isBlock} timed={{ revert: slot.revert, onPickTimed: write.pickTimed, onKeep: write.keep, onRevertNow: write.revertNow }}
            label={t("delete.exitOf", { name: slot.name })} quietTrouble={open || saysDown(slot, view)} className="min-w-0 flex-1" />
          {slot.revert !== null && <TimerSegment slot={slot} revert={slot.revert} view={view} servers={servers} busy={write.pending} onKeep={write.keep} onRevertNow={write.revertNow} />}
        </ButtonGroup>
        <div data-slot="slot-line" className={cn("flex min-h-7 items-center gap-1.5", waits && "flex-wrap gap-y-1")}>
          {words !== null ? <Toned tone="warn" className="min-w-0 truncate">{words}</Toned>
            : slot.exit.kind === "route" ? <RoutedState slot={slot} view={view} servers={servers} list={list} out={out} connecting={false} rename={() => {}} />
            : <SlotState slot={slot} view={view} servers={servers} list={list} out={out} connecting={false} rename={() => {}} shownExit={write.shown.exit} />}
          {waits && <OsFix gateway={gateway} className="ml-auto" />}
        </div>
      </div>
    </Card>
  )
}

/** A VPN Client someone else made in UniFi, or ours kept after its slot went. It takes a spot and nothing here touches it, so it
 * rests on a quiet solid edge: the dashed one is Add's alone. A kept one says in Trouble words what keeps it, which only UniFi can end,
 * so its header holds the way to UniFi's settings. */
function OccupiedTile({ name, trouble }: { name: string; trouble: ClientTrouble | null }) {
  return (
    <Card size="sm" className={cn("border-border/70 bg-muted/20 dark:bg-muted/15 min-w-0 border ring-0 @row/main:min-h-28", TILE_CARD)} role="group" aria-label={name}>
      <TileHeader band="quiet">
        <span className="border-muted-foreground/40 size-2 shrink-0 rounded-full border-[1.5px]" aria-hidden />
        <span className="min-w-0 truncate font-medium" title={name}>{name}</span>
        <span className="ml-auto flex shrink-0">
          <Tip lines={[{ words: t("slots.openUnifiSettings") }]}>
            <Button asChild size="icon" variant="ghost" className={TILE_ICON}>
              <ExternalLink href={UNIFI_SETTINGS} label={t("slots.openUnifiSettings")} />
            </Button>
          </Tip>
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        {trouble ? <Toned tone={CLIENT_TROUBLES[trouble].tone} className="truncate">{CLIENT_TROUBLES[trouble].words}</Toned> : <Quiet>{t("slots.managedInUnifi")}</Quiet>}
      </div>
    </Card>
  )
}

/** The Add box, in both themes apart from a VPN Client managed in UniFi beside it: a stronger dashed edge around its regions, each on a
 * muted ground. A press's ring is drawn inside, so the frame's edge never cuts it. */
const ADD_FRAME = "border-muted-foreground/35 flex h-full min-h-29 w-full flex-col overflow-hidden rounded-lg border border-dashed"
const ADD_REGION = "bg-muted/50 text-foreground/70 inline-flex w-full flex-1 items-center justify-center gap-1 text-xs/relaxed pointer-coarse:text-sm/relaxed font-medium [&_svg]:size-4 [&_svg]:shrink-0"
const ADD_PRESS = "hover:bg-muted/80 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-inset"

/** Add Gateway services, while it is off: the Add box's strip under Add client, or the whole box once no client fits. */
function AddGateway({ whole, ref, onPress }: { whole: boolean; ref: Ref<HTMLButtonElement>; onPress: () => void }) {
  return (
    <button ref={ref} type="button" data-control={actions.gateway.control} onKeyDown={heldEnter} onClick={onPress}
      className={cn(ADD_PRESS, "text-muted-foreground hover:text-foreground flex w-full items-center justify-center gap-1.5 text-xs/relaxed pointer-coarse:text-sm/relaxed font-medium",
        whole ? "bg-muted/50 flex-1" : "bg-muted/65 hover:bg-muted/90 border-muted-foreground/35 h-9 shrink-0 border-t border-dashed pointer-coarse:min-h-tap")}>
      <EntityMark kind="gateway" className="text-current" />{t("gateway.add")}
    </button>
  )
}

/** The board's last box: Add client, and under it Add Gateway services while that is off; once no client fits, Add Gateway services
 * alone. With no UniFi API key Add client is the way to add one; while UniFi can make no VPN Client for another reason it can't, and
 * its card says why in UniFi's Trouble words. A press of either writes nothing: the box becomes the new client's or Gateway services'
 * card, in its place. */
function AddBox({ view, servers, list, client, gateway }: { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; client: boolean; gateway: boolean }) {
  const [making, setMaking] = useState(false)
  if (making && !gateway) setMaking(false)
  const offer = useRef<HTMLButtonElement>(null)
  const was = useRef(making)
  useLayoutEffect(() => {
    if (was.current && !making && document.activeElement === document.body) offer.current?.focus({ preventScroll: true })
    was.current = making
  }, [making])
  if (making) return <NewGatewayCard view={view} servers={servers} list={list} onClose={() => setMaking(false)} />
  const strip = gateway ? <AddGateway ref={offer} whole={!client} onPress={() => setMaking(true)} /> : null
  if (!client) return <div className={ADD_FRAME}>{strip}</div>
  const trouble = view.unifiTrouble
  if (trouble === "noKey") {
    return <div className={ADD_FRAME}><Link to={{ pathname: "/settings", hash: UNIFI_PART }} className={cn(ADD_REGION, ADD_PRESS)}><KeyRoundIcon />{t("slots.addApiKey")}</Link>{strip}</div>
  }
  if (trouble) {
    return (
      <div className={ADD_FRAME}>
        <UnifiCard trouble={trouble} answered={view.unifi.acceptedAt} disabled label={t("slots.addClientUnifi", { words: UNIFI_TROUBLES[trouble].words })}
          className={cn(ADD_REGION, "cursor-not-allowed flex-row items-center opacity-50")}>
          <span className="flex items-center gap-1"><PlusIcon />{t("slots.addClient")}</span>
        </UnifiCard>
        {strip}
      </div>
    )
  }
  return <AddSlot view={view} servers={servers} list={list} strip={strip} />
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
function AddSlot({ view, servers, list, strip }: { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; strip: ReactNode }) {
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
      <div className={ADD_FRAME}>
        <button ref={box} type="button" className={cn(ADD_REGION, ADD_PRESS, "aria-disabled:pointer-events-none aria-disabled:opacity-50")}
          aria-disabled={creating || undefined} aria-busy={creating || undefined} data-control={actions.newSlot.control} onKeyDown={heldEnter}
          onClick={() => { if (creating) return; const start = startExit(view, servers); setAdding({ offered, name: offered, start, exit: start, pressedAt: null }) }}>
          {creating ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <PlusIcon />}{t("slots.addClient")}
        </button>
        {strip}
      </div>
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
  return <NewSlotCard adding={adding} creating={creating} slow={add.slow} taken={taken} error={taken ? nameInUse() : refused && refusalWords(refused)} edit={(patch) => setAdding({ ...adding, ...patch, pressedAt: null })} cancel={() => setAdding(null)} create={create} view={view} servers={servers} list={list} />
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
    <Card size="sm" className={cn("min-w-0", TILE_CARD)} role="group" aria-label={t("slots.newClient")} data-control={actions.newSlot.control} onKeyDown={onKeyDown}>
      <TileHeader band="plain">
        <RatingMark rating="none" />
        <Input autoFocus aria-label={t("slots.newClientName")} className="h-6 flex-1 px-1.5 font-medium" value={adding.name} readOnly={creating} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? errorId : undefined} onFocus={(e) => e.target.select()} onChange={(e) => edit({ name: e.target.value })} />
      </TileHeader>
      <div className={TILE_BODY}>
        {error !== null && <FieldError id={errorId}>{error}</FieldError>}
        <ExitMenu value={adding.exit} onChange={(exit) => edit({ exit })} allowRoute routes={view.routes} lists={view.lists} slots={view.slots} busy={creating} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label={t("slots.exitOfNewClient")} className="w-full" />
        <DraftActions size="sm" busy={creating} slow={slow} canSave={!taken && adding.name.trim() !== ""} discardLabel={t("commit.cancel")} saveLabel={t("commit.create")} onDiscard={cancel} onSave={create} className="mt-auto min-h-6 self-end" />
      </div>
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
      <span className="font-medium">{t("slots.clientsOffline", { clients: counted(failed.length, "client") })}</span>
      {failed.map((slot, i) => (
        <span key={slot.id} className="inline-flex min-w-0 items-center">
          <TextLink aria-label={t("slots.showClient", { name: slot.name })} className="text-current font-medium" onClick={() => showTile(slot.id)}>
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
  const recovered = useRecovered(list.state, ({ parent }) => firstControl(parent?.querySelector("[data-slot='vpn-clients']")))
  const servers = useServerIndex()
  const board = boardBoxes(data.slots, data.vpnClients)
  const gateway = gatewayOn(data.gateway)
  const { offline } = boardOutages(data.slots)
  const { known, limit } = data.vpnClients
  /* At UniFi's limit there is no client to add, so its words stand under the board; Gateway services, which takes none of its spots,
   * can still be added while it is off. */
  const full = known && limit > 0 && board.free === 0
  const client = !known || board.free > 0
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
      <ul data-slot="vpn-clients" className={BOARD_GRID} aria-label={t("slots.vpnClients")}>
        {gateway && <li className={BOARD_ITEM}><GatewayTile gateway={gateway} view={data} servers={servers} list={list} /></li>}
        {board.boxes.map((box) => box.kind === "slot"
          ? <li key={box.slot.id} className={BOARD_ITEM}><SlotTile slot={box.slot} view={data} servers={servers} list={list} /></li>
          : box.kind === "foreign" ? <li key={box.id} className={BOARD_ITEM}><OccupiedTile name={box.name} trouble={box.trouble} /></li> : null)}
        {(client || gateway === null) && <li className={BOARD_ITEM}><AddBox view={data} servers={servers} list={list} client={client} gateway={gateway === null} /></li>}
      </ul>
      {full && <p data-slot="client-limit" className="text-muted-foreground">{t("slots.limitReached", { used: board.used, limit })}</p>}
    </>
  )
}

/** The board while the daemon's view is on its way: boxes in the board's own grid, each with a faint dot, its name's place, the Exit
 * select's frame and chevron with its value's place, and the server line Pending. */
export function BoardWaiting() {
  return (
    <div data-slot="vpn-clients" className={BOARD_GRID} aria-label={t("slots.vpnClients")}>
      {["w-20", "w-14"].map((width) => (
        <Card key={width} size="sm" className={cn("min-w-0", TILE_CARD)}>
          <TileHeader band="plain">
            <span className="flex h-6 shrink-0 items-center"><RatingMark rating="none" /></span>
            <Skeleton className={cn("h-2 rounded-full", width)} />
          </TileHeader>
          <div className={TILE_BODY}>
            <span aria-hidden className={cn(buttonVariants({ variant: "outline" }), "w-full min-w-0 justify-between font-normal")}>
              <Skeleton className="h-2 w-1/3 rounded-full" />
              <ChevronsUpDownIcon className="text-muted-foreground" />
            </span>
            <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5"><Pending words={t("slots.loadingClients")} /></div>
          </div>
        </Card>
      ))}
    </div>
  )
}

/** An address the page doesn't have. The top bar names it, so the block holds the mark and the way out. */
export function NotFound() {
  return (
    <EmptyState icon={<FileQuestionIcon aria-label={t("shell.title.notFound")} />} title={t("slots.notFoundTitle")}>
      <Button asChild variant="outline"><Link to="/">{t("slots.backToDashboard")}</Link></Button>
    </EmptyState>
  )
}
