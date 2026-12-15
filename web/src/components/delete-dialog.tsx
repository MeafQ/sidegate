/* The one Delete ask for a source, a group, a route or a list, with what it takes: every slot and route rule that names it, each
 * repointed inline before the delete can go.
 *
 * Slots: title naming what goes, then a row per blocker (its name, its Exit menu, the line saying where its traffic goes), then
 * Cancel or Close and Delete.
 * Variant predicate: blockers left decide Delete's state; once a row's fix saved, Cancel reads Close; a write out holds the dialog.
 * Worst-case fit: the screen less 2rem tall, the blockers' list scrolling with faded edges; a long name wraps anywhere. */
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react"
import { ArrowRightIcon, CheckIcon, ChevronsUpDownIcon, ServerIcon, Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button, buttonVariants } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Tip } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { ExitMenu } from "@/components/exit-menu"
import { ReadFailed, failureOf, useRead, type FailedRead, type Read } from "@/components/page"
import { useGatewayWrite, useSlotWrite } from "@/components/slot-write"
import { useTrialLeft } from "@/components/trial"
import { isBlock } from "@/components/gateway"
import { useRouteRepoint } from "@/components/route-repoint"
import { EntityMark } from "@/components/entity"
import { DialogMedia, Manifest, ManifestRow } from "@/components/manifest"
import { DotMark, Quiet, RatingMark, SlotDot, ToneNote } from "@/components/status"
import { actions, type ItemWay } from "@/lib/api"
import { stateRead } from "@/lib/queries"
import type { Exit, GroupView, MatchSourceView, RouteRuleView, RouteView, ServerView, SlotView, SourceView, UsageRef, View } from "@/lib/schema"
import { isPending, useControl } from "@/lib/use-write"
import type { Action, Shown } from "@/lib/write"
import { useNow } from "@/lib/clock"
import { useFadedEdges } from "@/lib/faded-edges"
import { focusBack, openerOf } from "@/lib/focus"
import { listed, timeLeft } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import { exitWords, gatewayDot, gatewayOf, isGateway, losesGatewayServer, onlyRoutesOf, routeTone, ruleWords, type GatewayOn } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** A Delete icon button, plain at rest with a subtle red hover, whose card names it: outlined in headings and action bars, ghost on compact client tiles. */
export function DeleteButton({ name, surface = "bar", disabled = false, tip, label, className, ref, onDelete }: {
  name: string; surface?: "bar" | "tile"; disabled?: boolean; tip?: string; label?: string; className?: string; ref?: Ref<HTMLButtonElement>; onDelete: () => void
}) {
  const ghost = surface === "tile"
  return (
    <Tip lines={[{ words: tip ?? t("commit.delete") }]}>
      <Button ref={ref} size="icon" variant={ghost ? "ghost" : "outline"} aria-label={label ?? t("delete.buttonLabel", { name })} aria-haspopup="dialog" disabled={disabled}
        className={cn(
          ghost
            ? "text-muted-foreground hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/20 shrink-0"
            : "hover:border-destructive/30 hover:bg-destructive/10 hover:text-destructive dark:hover:border-destructive/40 dark:hover:bg-destructive/20",
          className,
        )} onClick={onDelete}>
        <Trash2Icon />
      </Button>
    </Tip>
  )
}

/** An immediate draft-remove icon button (no confirmation dialog), sharing `DeleteButton`'s ghost Trash mark and subtle red hover. */
export function RemoveButton({ name, disabled = false, className, onRemove, part }: {
  name: string; disabled?: boolean; className?: string; onRemove: () => void; part?: string
}) {
  return (
    <Tip lines={[{ words: t("commit.remove") }]}>
      <Button type="button" size="icon" variant="ghost" data-part={part} aria-label={t("delete.removeButtonLabel", { name })} disabled={disabled}
        className={cn("text-muted-foreground hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/20 shrink-0", className)} onClick={onRemove}>
        <Trash2Icon />
      </Button>
    </Tip>
  )
}

/** What a delete is of: a source, a group, a route or a list, as the view has it now. */
export type Doomed =
  | { readonly kind: "source"; readonly source: SourceView }
  | { readonly kind: "group"; readonly group: GroupView }
  | { readonly kind: "route"; readonly route: RouteView }
  | { readonly kind: "list"; readonly list: MatchSourceView }

const nameOf = (doomed: Doomed): string => {
  switch (doomed.kind) {
    case "source": return doomed.source.name
    case "group": return doomed.group.name
    case "route": return doomed.route.name
    case "list": return doomed.list.name
  }
}

/** The delete's action. */
function deleteOf(doomed: Doomed): Action<unknown, unknown, ItemWay> {
  switch (doomed.kind) {
    case "source": return actions.deleteSource(doomed.source.id) as Action<unknown, unknown, ItemWay>
    case "group": return actions.deleteGroup(doomed.group.id) as Action<unknown, unknown, ItemWay>
    case "route": return actions.deleteRoute(doomed.route.id) as Action<unknown, unknown, ItemWay>
    case "list": return actions.deleteList(doomed.list.id) as Action<unknown, unknown, ItemWay>
  }
}

/** What a list's delete takes with it: a feed's URL, and every slice stored of it. */
const takesWords = (doomed: Doomed): string | null =>
  (doomed.kind !== "list" ? null : doomed.list.kind === "feed" ? t("delete.listTakes") : null)

/** A route that would refuse the delete: a slot on it, a slot on another Exit whose timed switch returns to it, or a route's default
 * (`rule: null`) or rule. A slot on it whose switch also returns to it is one row: a new Exit for good ends both. */
type Blocking =
  | { readonly kind: "slot"; readonly slot: SlotView }
  | { readonly kind: "slotRevert"; readonly slot: SlotView }
  | { readonly kind: "gateway"; readonly gateway: GatewayOn }
  | { readonly kind: "gatewayRevert"; readonly gateway: GatewayOn }
  | { readonly kind: "route"; readonly route: RouteView; readonly rule: RouteRuleView | null }

const usedByOf = (doomed: Doomed): readonly UsageRef[] => {
  switch (doomed.kind) {
    case "source": return doomed.source.usedBy
    case "group": return doomed.group.usedBy
    case "route": return doomed.route.usedBy
    case "list": return doomed.list.usedBy
  }
}

/** The routes the daemon says would refuse it, as the view has them. */
function blockersOf(doomed: Doomed, view: View): Blocking[] {
  const refs = usedByOf(doomed)
  const on = new Set(refs.flatMap((ref) => (ref.kind === "slot" ? [ref.slot] : [])))
  const gateway = gatewayOf(view)
  return refs.flatMap((ref): Blocking[] => {
    switch (ref.kind) {
      case "gateway": return gateway ? [{ kind: "gateway", gateway }] : []
      case "gatewayRevert": return gateway && !refs.some((r) => r.kind === "gateway") ? [{ kind: "gatewayRevert", gateway }] : []
      case "slot": case "slotRevert": {
        const slot = view.slots.find((s) => s.id === ref.slot)
        /* The Gateway services exit is its own row, which its own refs name. */
        if (!slot || isGateway(slot) || (ref.kind === "slotRevert" && on.has(ref.slot))) return []
        return [{ kind: ref.kind, slot }]
      }
      case "route": {
        const route = view.routes.find((s) => s.id === ref.route)
        if (!route) return []
        if (ref.rule === null) return [{ kind: "route", route, rule: null }]
        const rule = route.rules.find((r) => r.id === ref.rule)
        return rule ? [{ kind: "route", route, rule }] : []
      }
    }
  })
}

/** A blocker's row's key, which outlives the view that drew it. */
const keyOf = (b: Blocking) => b.kind === "route" ? `route:${b.route.id}/${b.rule?.id ?? ""}` : b.kind === "gateway" || b.kind === "gatewayRevert" ? b.kind : `${b.kind}:${b.slot.id}`

/** A blocker the reader fixed, as the view has it now: its name, and the Exit its traffic goes to now, or null for a rule removed,
 * or a slot or route gone from the view, deleted elsewhere, whose old Exit it no longer goes to. A rule a list's delete took the
 * list out of says where it goes still, or that it is removed. */
function movedOf(b: Blocking, doomed: Doomed, view: View, servers: Map<ServerView["id"], ServerView>): { name: string; to: string | null } {
  const words = (exit: Exit) => exitWords(exit, view.groups, view.sources, servers, view.routes)
  if (b.kind === "gateway" || b.kind === "gatewayRevert") {
    const gateway = gatewayOf(view)
    return { name: t("gateway.title"), to: gateway ? words(gateway.exit) : null }
  }
  if (b.kind !== "route") {
    const slot = view.slots.find((s) => s.id === b.slot.id)
    return { name: slot?.name ?? b.slot.name, to: slot ? words(slot.exit) : null }
  }
  const route = view.routes.find((s) => s.id === b.route.id)
  const routeName = route?.name ?? b.route.name
  if (b.rule === null) return { name: `${routeName} · ${t("delete.everythingElse")}`, to: route ? words(route.default) : null }
  const ruleId = b.rule.id
  const rule = route?.rules.find((r) => r.id === ruleId)
  const name = `${routeName} · ${ruleWords(b.route.rules, ruleId)}`
  if (doomed.kind === "list" && rule) return { name: t("delete.withoutList", { name, list: doomed.list.name }), to: words(rule.exit) }
  return { name, to: rule ? words(rule.exit) : null }
}

/** A route the reader moved off the doomed item: a tick, its name, and where its traffic goes now, or that its rule is removed. */
function MovedLine({ name, to }: { name: string; to: string | null }) {
  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1.5">
      <CheckIcon aria-hidden className="text-success size-3.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {name}
        {to === null ? t("delete.removedSuffix") : <>{" "}<ArrowRightIcon aria-label={t("delete.toArrow")} className="inline size-3 align-[-1px]" />{" "}<span className="text-foreground">{to}</span></>}
      </span>
    </span>
  )
}

/** What the reader moved off the doomed item while the dialog is open, a line each, once no row is left to fix. */
function Moved({ moved }: { moved: readonly { key: string; name: string; to: string | null }[] }) {
  return (
    <div data-slot="repointed" className="flex flex-col gap-0.5">
      {moved.map(({ key, name, to }) => <MovedLine key={key} name={name} to={to} />)}
    </div>
  )
}

/** A blocker's row: its words, and its control under them on a phone and at its end on a wider screen. */
const ROW = "flex flex-col gap-1.5 py-1.5 sm:flex-row sm:items-center sm:gap-2"
const CONTROL = "flex w-full items-center gap-2 sm:w-auto sm:shrink-0"

/** A row the reader fixed while others are still to fix, where it stood: its moved line, over the room its control took, so no row
 * under it moves. Keep and Remove rule are 24px, an Exit's menu 28px. */
function MovedRow({ name, to, low }: { name: string; to: string | null; low: boolean }) {
  return (
    <li data-slot="repointed" className={ROW}>
      <span className="flex min-w-0 flex-1 items-center"><MovedLine name={name} to={to} /></span>
      <span aria-hidden className={cn(CONTROL, "invisible")}><span className={cn("w-full sm:w-44", low ? "h-6 pointer-coarse:h-7" : "h-7 pointer-coarse:h-8")} /><span className="size-3.5 shrink-0" /></span>
    </li>
  )
}

/** The Exits a delete takes with it, which a blocker's replacement can't be: the doomed group or route, or a source with its
 * servers, the groups it removes, and All servers when it holds the last of them. */
function doomedExits(doomed: Doomed, view: View, servers: Map<ServerView["id"], ServerView>): ((exit: Exit) => boolean) | undefined {
  switch (doomed.kind) {
    case "group": return (exit) => exit.kind === "group" && exit.group === doomed.group.id
    case "route": return (exit) => exit.kind === "route" && exit.route === doomed.route.id
    case "list": return undefined
    case "source": {
      const { id, removes, resolved } = doomed.source
      const lastOfAll = view.builtIns.find((b) => b.id === "all")?.resolved.every((s) => resolved.includes(s)) ?? false
      return (exit) => {
        switch (exit.kind) {
          case "source": return exit.source === id
          case "group": {
            if (removes.includes(exit.group)) return true
            const group = view.groups.find((g) => g.id === exit.group)
            return group !== undefined && group.resolved.length > 0 && group.resolved.every((s) => resolved.includes(s))
          }
          case "server": return servers.get(exit.server)?.source === id
          case "all": return lastOfAll
          default: return false
        }
      }
    }
  }
}

/** An Exit's owner's write, as a blocker's row presses it: what it shows, whether it is out, and whether this row pressed it. */
type RowWrite = { readonly shown: { readonly exit: Exit }; readonly pending: boolean; readonly here: boolean; readonly pick: (exit: Exit) => void; readonly keep: () => void }

function SlotBlocker({ slot, doomed, view, servers, list, onPress }: { slot: SlotView; doomed: Doomed; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onPress: () => void }) {
  const write = useSlotWrite(slot, servers, "repoint")
  return <SlotRow slot={slot} write={{ ...write, here: write.out === "exit" }} exclude={doomedExits(doomed, view, servers)} dot={<SlotDot slot={slot} servers={servers} />} doomed={doomed} view={view} servers={servers} list={list} onPress={onPress} />
}

/** The Gateway services exit on what is deleted: its new Exit is any but Block, as its own menu's is. */
function GatewayBlocker({ gateway, doomed, view, servers, list, onPress }: { gateway: GatewayOn; doomed: Doomed; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onPress: () => void }) {
  const write = useGatewayWrite(gateway, servers, "repoint", !!gateway.revert?.trial)
  if (gateway.revert?.trial) {
    const back = exitWords(gateway.revert.exit, view.groups, view.sources, servers, view.routes)
    return (
      <li className={ROW}>
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <DotMark look={gatewayDot(gateway, servers)} />{gateway.name}
        </span>
        <BusyButton size="sm" variant="outline" className="min-w-0 max-sm:w-full" busy={write.pending} spinning={write.picking}
          onClick={() => { onPress(); write.revertNow() }}>
          <span className="block truncate">{t("exit.revertTo", { back })}</span>
        </BusyButton>
      </li>
    )
  }
  const doomedExit = doomedExits(doomed, view, servers)
  return <SlotRow slot={write.slot} write={{ ...write, here: write.picking }} exclude={(exit) => isBlock(exit) || doomedExit?.(exit) === true} dot={<DotMark look={gatewayDot(gateway, servers)} />} doomed={doomed} view={view} servers={servers} list={list} onPress={onPress} />
}

function SlotRow({ slot, write, exclude, dot, doomed, view, servers, list, onPress }: {
  slot: SlotView; write: RowWrite; exclude: ((exit: Exit) => boolean) | undefined; dot: ReactNode; doomed: Doomed; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onPress: () => void
}) {
  const { here } = write
  const current = write.shown.exit
  const needsPick = exclude !== undefined && exclude(current)
  const via = doomed.kind === "source" && slot.exit.kind !== "source" ? exitWords(slot.exit, view.groups, view.sources, servers, view.routes) : null
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {dot}
        {/* A new Exit is for good, so it ends a timed switch, and with it any way back to what is deleted. */}
        <span className="min-w-0 [overflow-wrap:anywhere]"><span>{slot.name}</span>{via && <Quiet> · {t("delete.onVia", { via })}</Quiet>}{slot.revert !== null && <Quiet> · {t("delete.endsTimedSwitch")}</Quiet>}</span>
      </span>
      <span className={CONTROL}>
        <ExitMenu value={needsPick ? null : current} placeholder={t("delete.selectNewExit")} allowRoute routes={view.routes} lists={view.lists} slots={view.slots} exclude={exclude} onlyRoutes={onlyRoutesOf(slot)}
          onChange={(exit) => { onPress(); write.pick(exit) }} busy={write.pending} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
          label={t("delete.exitOf", { name: slot.name })} className="w-full sm:w-44" />
        <span data-slot="repoint-place" className="flex size-3.5 shrink-0">{here && <Spinner aria-label={t("delete.repointing", { name: slot.name })} className="text-muted-foreground size-3.5" />}</span>
      </span>
    </li>
  )
}

/** A slot whose timed switch returns to what is deleted: Keep puts it on the Exit it is on now for good, so nothing goes back there. */
function RevertBlocker({ slot, view, servers, onPress }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; onPress: () => void }) {
  const write = useSlotWrite(slot, servers, "repoint", true)
  return <RevertRow slot={slot} write={{ ...write, here: write.out === "exit" }} dot={<SlotDot slot={slot} servers={servers} />} view={view} servers={servers} onPress={onPress} />
}

/** The Gateway services exit whose timed switch returns to what is deleted: Keep, as a slot's. */
function GatewayRevertBlocker({ gateway, view, servers, onPress }: { gateway: GatewayOn; view: View; servers: Map<ServerView["id"], ServerView>; onPress: () => void }) {
  const write = useGatewayWrite(gateway, servers, "repoint", true)
  return <RevertRow slot={write.slot} write={{ ...write, here: write.picking }} dot={<DotMark look={gatewayDot(gateway, servers)} />} view={view} servers={servers} onPress={onPress} />
}

function RevertRow({ slot, write, dot, view, servers, onPress }: { slot: SlotView; write: RowWrite; dot: ReactNode; view: View; servers: Map<ServerView["id"], ServerView>; onPress: () => void }) {
  const now = useNow()
  const { here } = write
  const current = exitWords(write.shown.exit, view.groups, view.sources, servers, view.routes)
  const left = useTrialLeft(slot.revert) ?? (slot.revert && timeLeft(slot.revert.at, now))
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2" title={t("delete.revertsTitle", { name: slot.name })}>
        {dot}
        <span className="min-w-0 [overflow-wrap:anywhere]"><span>{slot.name}</span>{left && <Quiet> · {t("delete.revertsIn", { left: left.shown })}</Quiet>}</span>
      </span>
      <span className={CONTROL}>
        <BusyButton size="sm" variant="outline" className="min-w-0 max-sm:w-full" aria-label={t("delete.keepCurrentOn", { exit: current, name: slot.name })} busy={write.pending} spinning={here} onClick={() => { onPress(); write.keep() }}>
          <span className="block truncate">{t("delete.keepCurrent", { exit: current })}</span>
        </BusyButton>
      </span>
    </li>
  )
}

/** A route's rule or Everything else in the way. A list's delete takes the list out of the rule, and the rule with it when nothing of
 * its own is left; anything else's picks the rule's Exit anew. */
function RouteBlocker({ route, rule, doomed, view, servers, list, onPress }: {
  route: RouteView; rule: RouteRuleView | null; doomed: Doomed; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onPress: () => void
}) {
  const write = useRouteRepoint(route, servers)
  const [acting, setActing] = useState(false)
  if (acting && !write.pending) setActing(false)
  const at = rule ? route.rules.findIndex((r) => r.id === rule.id) : -1
  const of = rule ? t("slot.ruleN", { n: at + 1 }) : t("delete.everythingElse")
  const named = `${route.name} (${of})`
  const unref = doomed.kind === "list" && rule !== null ? doomed.list.id : null
  const via = rule && doomed.kind === "source" && rule.exit.kind === "server" ? ` (${exitWords(rule.exit, view.groups, view.sources, servers, view.routes)})` : ""
  const shown = rule ? `${of}${via}` : of
  const here = acting && write.pending
  const current = rule ? write.shown.rules.find((r) => r.id === rule.id)?.exit ?? rule.exit : write.shown.default
  const exclude = doomedExits(doomed, view, servers)
  const needsPick = exclude !== undefined && exclude(current)
  const takes = unref !== null && rule !== null && write.takesRule(rule.id, unref)
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <EntityMark kind="route" tone={routeTone(route, view)} />
        <span className="min-w-0 [overflow-wrap:anywhere]"><span>{route.name}</span><Quiet> · {shown}</Quiet></span>
      </span>
      <span className={CONTROL}>
        {unref !== null && rule ? (
          <BusyButton size="sm" variant="outline" className="max-sm:w-full" aria-label={takes ? t("delete.removeRuleOf", { n: at + 1, route: route.name }) : t("delete.removeFromRuleOf", { n: at + 1, route: route.name })} busy={write.pending} spinning={here}
            onClick={() => { setActing(true); onPress(); write.unref(rule.id, unref) }}>{takes ? t("delete.removeRule") : t("delete.removeFromRule")}</BusyButton>
        ) : (
          <>
            <ExitMenu value={needsPick ? null : current} placeholder={t("delete.selectNewExit")} exclude={exclude}
              onChange={(exit) => { setActing(true); onPress(); if (rule) write.pickRule(rule.id, exit); else write.pickDefault(exit) }} busy={write.pending}
              groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
              label={t("delete.exitOf", { name: named })} className="w-full sm:w-44" />
            <span data-slot="repoint-place" className="flex size-3.5 shrink-0">{here && <Spinner aria-label={t("delete.repointing", { name: named })} className="text-muted-foreground size-3.5" />}</span>
          </>
        )}
      </span>
    </li>
  )
}

/** A blocker the page is still reading: the faint dot, the name's place, and the select's frame and chevron around its value's. */
function BlockerWaiting() {
  return (
    <li className={ROW}>
      <span className="flex min-h-5 min-w-0 flex-1 items-center gap-2"><RatingMark rating="none" /><Skeleton className="h-2 w-16 rounded-full" /></span>
      <span aria-hidden className={CONTROL}>
        <span className={cn(buttonVariants({ variant: "outline" }), "pointer-events-none w-full min-w-0 justify-between font-normal sm:w-40")}>
          <Skeleton className="h-2 w-24 rounded-full" />
          <ChevronsUpDownIcon className="text-muted-foreground" />
        </span>
        <span className="size-3.5 shrink-0" />
      </span>
    </li>
  )
}

/** This dialog's Delete, apart from the item's other ways in. */
type Deleting = { readonly kind: "idle" | "out" | "reading" } | { readonly kind: "failed"; readonly failed: FailedRead }

const deletingOf = (remove: Pick<Shown<void, unknown, ItemWay>, "phase" | "way" | "refusal">, failed: FailedRead | null): Deleting => {
  if (!isPending(remove.phase) || remove.way !== "delete") return { kind: "idle" }
  if (remove.refusal?.code !== "referenced") return { kind: "out" }
  return failed ? { kind: "failed", failed } : { kind: "reading" }
}

/** Where the focus goes as the dialog closes: back to what had it as the dialog opened, or, once that went with what was deleted, to
 * the page's heading, so the keys stay on the page. */
function giveFocusBack(opener: HTMLElement | null) {
  if (opener?.isConnected) {
    focusBack(opener)
    return
  }
  const heading = document.querySelector<HTMLElement>("[data-slot=main] h1")
  if (!heading) return
  if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1
  heading.focus({ preventScroll: true })
}

/** The first control of the rows still to fix that takes a press: a Choose new exit, a Keep, a Remove rule, none whose write is out. */
const FIRST_FIX = ':is([role=combobox], button):not(:disabled, [aria-disabled="true"])'

/** Where the keys go once a row they were in is gone, its fix saved: to the next row's control, so the reader fixes on down the
 * list, or with none left to Close, so a key's press never deletes by itself: Delete is one Tab on. The keys go only from nothing,
 * the page or the dialog's own frame, where its focus trap leaves them once a pressed control is disabled, so a row that goes while
 * the reader is elsewhere moves nothing. */
function useNextFix(keys: readonly string[]) {
  const rows = useRef<HTMLUListElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const was = useRef(keys)
  useLayoutEffect(() => {
    const gone = was.current.some((key) => !keys.includes(key))
    was.current = keys
    const at = document.activeElement
    if (!gone || (at !== null && at !== document.body && at.getAttribute("role") !== "alertdialog")) return
    const next = rows.current?.querySelector<HTMLElement>(`li ${FIRST_FIX}`) ?? close.current
    next?.focus()
  })
  return [rows, close] as const
}

/** Delete dialog with inline repointing for every slot or route referencing the doomed source, group, route or list.
 * Once a row the reader pressed is gone, its fix saved, the dialog's way out is Close: Cancel would say it undoes what saved, and the
 * row's line says where its traffic goes now, in the place the row stood while others are still to fix, or on its own once none is. It is opened by a press
 * elsewhere, with no trigger of its own, so it keeps what had the focus then, a menu's trigger for an item of a menu, and gives the
 * focus back to it. */
export function DeleteDialog({ doomed, view, servers, list, onClose }: {
  doomed: Doomed
  view: View
  servers: Map<ServerView["id"], ServerView>
  /** The server list's read, which names the servers a blocker's Exit menu lists. */
  list: Read<unknown>
  onClose: () => void
}) {
  const source = doomed.kind === "source" ? doomed.source : null
  const name = nameOf(doomed)
  const remove = useControl(deleteOf(doomed), "delete")
  const blockers = blockersOf(doomed, view)
  const ofList = doomed.kind === "list"
  const takes = takesWords(doomed)
  const slots = blockers.filter((b) => b.kind !== "route").length
  const routeBlockers = blockers.filter((b) => b.kind === "route")
  const allRules = routeBlockers.every((b) => b.rule !== null)
  const usedBy = slots > 0 && routeBlockers.length > 0
    ? t("delete.andJoin", { a: tp("count.connection", slots), b: tp(allRules ? "count.rule" : "count.route", routeBlockers.length) })
    : tp(slots > 0 ? "count.connection" : allRules ? "count.rule" : "count.route", blockers.length)
  const reverts = blockers.filter((b) => b.kind === "slotRevert" || b.kind === "gatewayRevert").length
  const fix = ofList ? t("delete.fixList")
    : blockers.some((b) => b.kind === "gateway" && b.gateway.revert?.trial) ? t("trial.endFirst")
    : reverts === 0 ? t("delete.fixChoose")
    : reverts === blockers.length ? t("delete.fixKeep")
    : t("delete.fixBoth")
  const groups = source ? view.groups.filter((g) => source.removes.includes(g.id)) : []
  /* A route's fix saves it at once, which interrupts the VPN Clients UniFi has on it now. */
  const routes = new Set(blockers.flatMap((b) => (b.kind === "route" ? [b.route.id] : [])))
  const interrupted = view.slots.filter((s) => !isGateway(s) && s.exit.kind === "route" && routes.has(s.exit.route) && (s.unifi === undefined || s.unifi.client === "present")).map((s) => s.name)
  const interrupts = interrupted.length > 0 ? t("delete.interrupts", { names: listed(interrupted) }) : ""
  const [pressedAt, setPressedAt] = useState<number | null>(null)
  const landed = pressedAt !== null && remove.landings > pressedAt
  const failed = failureOf(useRead(stateRead))
  const deleting: Deleting = landed ? { kind: "out" } : deletingOf(remove, failed)
  const unread = deleting.kind === "reading" || deleting.kind === "failed"
  const blocked = blockers.length > 0 || unread
  const busy = deleting.kind === "out" || deleting.kind === "reading"
  const press = () => {
    setPressedAt(remove.landings)
    remove.press(undefined, { what: name, shows: (refusal) => refusal.code === "referenced" })
  }
  const [fixing, setFixing] = useState<ReadonlyMap<string, Blocking>>(new Map())
  const [saved, setSaved] = useState(false)
  const keys = new Set(blockers.map(keyOf))
  const moved = [...fixing].filter(([key]) => !keys.has(key)).map(([key, b]) => ({ key, ...movedOf(b, doomed, view, servers) }))
  /* Every row in the place it first stood, a fixed one too, so the rows still to fix never move up. */
  const [order, setOrder] = useState<readonly string[]>(() => [...keys])
  const added = [...keys].filter((key) => !order.includes(key))
  if (added.length > 0) setOrder([...order, ...added])
  const live = new Map(blockers.map((b) => [keyOf(b), b]))
  const movedByKey = new Map(moved.map((m) => [m.key, m]))
  if (!saved && moved.length > 0) setSaved(true)
  const fixes = (b: Blocking) => () => setFixing((was) => new Map(was).set(keyOf(b), b))
  const [rowsRef, closeRef] = useNextFix(blockers.map(keyOf))
  const { ref: fadeRef, mask: fadeMask, clear: fadeClear } = useFadedEdges<HTMLUListElement>((ul) => ul)
  const listRef = useCallback((ul: HTMLUListElement | null) => {
    rowsRef.current = ul
    fadeRef(ul)
  }, [rowsRef, fadeRef])
  const [opener] = useState(openerOf)
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && deleting.kind !== "out") onClose() }}>
      <AlertDialogContent className={cn("flex flex-col", (blocked || moved.length > 0) && "data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md")}
        onCloseAutoFocus={(e) => { e.preventDefault(); giveFocusBack(opener) }}>
        <AlertDialogHeader className="shrink-0">
          <DialogMedia tone="bad"><Trash2Icon aria-hidden /></DialogMedia>
          <AlertDialogTitle>{t("delete.title", { name })}</AlertDialogTitle>
          {!blocked && takes !== null && <AlertDialogDescription>{takes}</AlertDialogDescription>}
        </AlertDialogHeader>
        {blocked && (
          <section aria-label={t("delete.usedBySection")} className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 text-xs/relaxed">
            {/* One line says what is in the way, its fix, that a fix saves at once, and what that interrupts. */}
            <Quiet className="shrink-0">
              {blockers.length === 0 ? t("delete.checkingActiveRoutes")
                : t("delete.inUse", { usedBy, fix, interrupts })}
            </Quiet>
            {/* As tall as a routed tile's routes at most, shrinking on short screens so Delete stays visible; edges fade past the fold and keyboard focus clears the fade. */}
            <ul ref={listRef} style={{ maskImage: fadeMask }}
              onFocus={(e) => { if (e.target.matches(":focus-visible")) fadeClear(e.target.closest("li") ?? e.target) }}
              className="-mx-1 flex min-h-24 max-h-[min(24rem,60svh)] flex-1 flex-col overflow-y-auto px-1">
              {order.map((key) => {
                const b = live.get(key)
                if (b === undefined) {
                  const m = movedByKey.get(key)
                  const was = fixing.get(key)
                  return m && was ? <MovedRow key={key} name={m.name} to={m.to} low={was.kind === "slotRevert" || was.kind === "gatewayRevert" || (ofList && was.kind === "route" && was.rule !== null)} /> : null
                }
                return b.kind === "slot" ? <SlotBlocker key={key} slot={b.slot} doomed={doomed} view={view} servers={servers} list={list} onPress={fixes(b)} />
                  : b.kind === "slotRevert" ? <RevertBlocker key={key} slot={b.slot} view={view} servers={servers} onPress={fixes(b)} />
                  : b.kind === "gateway" ? <GatewayBlocker key={key} gateway={b.gateway} doomed={doomed} view={view} servers={servers} list={list} onPress={fixes(b)} />
                  : b.kind === "gatewayRevert" ? <GatewayRevertBlocker key={key} gateway={b.gateway} view={view} servers={servers} onPress={fixes(b)} />
                  : <RouteBlocker key={key} route={b.route} rule={b.rule} doomed={doomed} view={view} servers={servers} list={list} onPress={fixes(b)} />
              })}
              {deleting.kind === "failed" ? <li className="flex min-h-10 items-center"><ReadFailed {...deleting.failed} place="row" /></li> : deleting.kind === "reading" && <BlockerWaiting />}
            </ul>
          </section>
        )}
        {!blocked && moved.length > 0 && <section aria-label={t("delete.movedSection")} className="text-xs/relaxed"><Moved moved={moved} /></section>}
        {!blocked && source && (
          <section aria-label={t("delete.removesSection")} className="flex flex-col gap-2 text-xs/relaxed">
            <Manifest slot="delete-manifest">
              <ManifestRow
                left={<><ServerIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" /><span>{t("server.tableLabel")}</span></>}
                right={<span className="text-muted-foreground" aria-label={tp("count.server", source.stored)}>{source.stored}</span>}
              />
              {groups.map((g) => (
                <ManifestRow
                  key={g.id}
                  left={<><EntityMark kind="group" className="size-3.5" /><span className="truncate">{g.name}</span></>}
                  right={<span className="text-muted-foreground">{t("shell.title.group")}</span>}
                />
              ))}
            </Manifest>
            {losesGatewayServer(view, servers, (s) => s.source === source.id) && <ToneNote tone="warn">{t("gateway.lastServer")}</ToneNote>}
          </section>
        )}
        <AlertDialogFooter className="shrink-0">
          <AlertDialogCancel ref={closeRef} disabled={deleting.kind === "out"}>{saved ? t("commit.close") : t("commit.cancel")}</AlertDialogCancel>
          <BusyButton variant="destructive" busy={isPending(remove.phase) || landed} spinning={busy} disabled={blockers.length > 0} onClick={press}>{t("commit.delete")}</BusyButton>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
