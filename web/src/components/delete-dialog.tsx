/* The one Delete ask for a source, a group, a split route, a rule list or a bundle or profile, with what it takes: every slot and
 * split route that names it, each repointed inline before the delete can go.
 *
 * Slots: title naming what goes, then a row per blocker (its name, its Exit menu, the line saying where its traffic goes), then
 * Cancel or Close and Delete.
 * Variant predicate: blockers left decide Delete's state; once a row's fix saved, Cancel reads Close; a write out holds the dialog.
 * Worst-case fit: the screen less 2rem tall, the blockers' list scrolling with faded edges; a long name wraps anywhere. */
import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { ArrowRightIcon, CheckIcon, ChevronsUpDownIcon, LayersIcon, ServerIcon, SplitIcon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button, buttonVariants } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ExitMenu } from "@/components/exit-menu"
import { ReadFailed, failureOf, useRead, type FailedRead, type Read } from "@/components/page"
import { useSlotWrite } from "@/components/slot-board"
import { useSplitRouteWrite } from "@/components/split-route-write"
import { Quiet, RatingMark, Signed, SlotDot } from "@/components/status"
import { actions, type ItemWay } from "@/lib/api"
import { stateRead } from "@/lib/queries"
import type { Exit, GroupView, RuleListView, RuleSourceView, ServerView, SlotView, SourceView, SplitRouteView, SplitRuleView, UsageRef, View } from "@/lib/schema"
import { deleteTakes } from "@/lib/rule-sources"
import { isPending, useControl } from "@/lib/use-write"
import type { Action, Shown } from "@/lib/write"
import { useNow } from "@/lib/clock"
import { useFadedEdges } from "@/lib/faded-edges"
import { focusBack, openerOf } from "@/lib/focus"
import { counted, timeLeft } from "@/lib/format"
import { exitWords, listed, listName, sameExit } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** What a delete is of: a source, a group, a split route, a rule list or a bundle or profile with its lists, as the view has it now. */
export type Doomed =
  | { readonly kind: "source"; readonly source: SourceView }
  | { readonly kind: "group"; readonly group: GroupView }
  | { readonly kind: "splitRoute"; readonly splitRoute: SplitRouteView }
  | { readonly kind: "ruleList"; readonly ruleList: RuleListView }
  | { readonly kind: "ruleSource"; readonly ruleSource: RuleSourceView }

const nameOf = (doomed: Doomed): string => {
  switch (doomed.kind) {
    case "source": return doomed.source.name
    case "group": return doomed.group.name
    case "splitRoute": return doomed.splitRoute.name
    case "ruleList": return doomed.ruleList.name
    case "ruleSource": return doomed.ruleSource.name
  }
}

/** The delete's action, and what its press sends: a list that takes its source with it names that source's revision. */
function deleteOf(doomed: Doomed, view: View): { action: Action<unknown, unknown, ItemWay>; pressed: unknown } {
  switch (doomed.kind) {
    case "source": return { action: actions.deleteSource(doomed.source.id) as Action<unknown, unknown, ItemWay>, pressed: undefined }
    case "group": return { action: actions.deleteGroup(doomed.group.id) as Action<unknown, unknown, ItemWay>, pressed: undefined }
    case "splitRoute": return { action: actions.deleteSplitRoute(doomed.splitRoute.id) as Action<unknown, unknown, ItemWay>, pressed: undefined }
    case "ruleSource": return { action: actions.deleteRuleSource(doomed.ruleSource.id) as Action<unknown, unknown, ItemWay>, pressed: undefined }
    case "ruleList": return {
      action: actions.deleteRuleList(doomed.ruleList.id) as Action<unknown, unknown, ItemWay>,
      pressed: deleteTakes(doomed.ruleList, view.ruleSources, view.ruleLists)?.revision ?? null,
    }
  }
}

/** What a list's delete takes with it: a single URL's, its URL; a bundle's last, the bundle. */
function takesWords(doomed: Doomed, view: View): string | null {
  if (doomed.kind !== "ruleList") return null
  const source = deleteTakes(doomed.ruleList, view.ruleSources, view.ruleLists)
  if (source === null) return null
  return source.holds.kind === "single" ? "Its URL is deleted with it." : `This is the last list of ${source.name}, so the bundle is deleted with it.`
}

/** A route that would refuse the delete: a slot on it, a slot on another Exit whose timed switch returns to it, or a split route's
 * default (`rule: null`) or rule. A slot on it whose switch also returns to it is one row: a new Exit for good ends both. */
type Blocking =
  | { readonly kind: "slot"; readonly slot: SlotView }
  | { readonly kind: "slotRevert"; readonly slot: SlotView }
  | { readonly kind: "split"; readonly splitRoute: SplitRouteView; readonly rule: SplitRuleView | null }

const usedByOf = (doomed: Doomed): readonly UsageRef[] => {
  switch (doomed.kind) {
    case "source": return doomed.source.usedBy
    case "group": return doomed.group.usedBy
    case "splitRoute": return doomed.splitRoute.usedBy
    case "ruleSource": return doomed.ruleSource.usedBy
    case "ruleList": return doomed.ruleList.usedBy
  }
}

/** The routes the daemon says would refuse it, as the view has them. */
function blockersOf(doomed: Doomed, view: View): Blocking[] {
  const refs = usedByOf(doomed)
  const on = new Set(refs.flatMap((ref) => (ref.kind === "slot" ? [ref.slot] : [])))
  return refs.flatMap((ref): Blocking[] => {
    switch (ref.kind) {
      case "slot": case "slotRevert": {
        const slot = view.slots.find((s) => s.id === ref.slot)
        if (!slot || (ref.kind === "slotRevert" && on.has(ref.slot))) return []
        return [{ kind: ref.kind, slot }]
      }
      case "split": {
        const splitRoute = view.splitRoutes.find((s) => s.id === ref.split)
        if (!splitRoute) return []
        if (ref.rule === null) return [{ kind: "split", splitRoute, rule: null }]
        const rule = splitRoute.rules.find((r) => r.id === ref.rule)
        return rule ? [{ kind: "split", splitRoute, rule }] : []
      }
    }
  })
}

/** A blocker's row's key, which outlives the view that drew it. */
const keyOf = (b: Blocking) => b.kind === "split" ? `split:${b.splitRoute.id}/${b.rule?.id ?? ""}` : `${b.kind}:${b.slot.id}`

/** A blocker the reader fixed, as the view has it now: its name, and the Exit its traffic goes to now, or null for a rule removed,
 * or a slot or split route gone from the view, deleted elsewhere, whose old Exit it no longer goes to. */
function movedOf(b: Blocking, view: View, servers: Map<ServerView["id"], ServerView>): { name: string; to: string | null } {
  const words = (exit: Exit) => exitWords(exit, view.groups, view.sources, servers, view.splitRoutes)
  if (b.kind !== "split") {
    const slot = view.slots.find((s) => s.id === b.slot.id)
    return { name: slot?.name ?? b.slot.name, to: slot ? words(slot.exit) : null }
  }
  const splitRoute = view.splitRoutes.find((s) => s.id === b.splitRoute.id)
  const routeName = splitRoute?.name ?? b.splitRoute.name
  if (b.rule === null) return { name: `${routeName} (Everything else)`, to: splitRoute ? words(splitRoute.default) : null }
  const ruleId = b.rule.id
  const rule = splitRoute?.rules.find((r) => r.id === ruleId)
  return { name: `${routeName} (${listName(b.rule.list, view.ruleLists)})`, to: rule ? words(rule.exit) : null }
}

/** A route the reader moved off the doomed item: a tick, its name, and where its traffic goes now, or that its rule is removed. */
function MovedLine({ name, to }: { name: string; to: string | null }) {
  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1.5">
      <CheckIcon aria-hidden className="text-success size-3.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {name}
        {to === null ? " removed" : <>{" "}<ArrowRightIcon aria-label="to" className="inline size-3 align-[-1px]" />{" "}<span className="text-foreground">{to}</span></>}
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
      <span aria-hidden className={cn(CONTROL, "invisible")}><span className={cn("w-full sm:w-44", low ? "h-6" : "h-7")} /><span className="size-3.5 shrink-0" /></span>
    </li>
  )
}

const doomedExitOf = (doomed: Doomed): Exit | undefined => {
  switch (doomed.kind) {
    case "group": return { kind: "group", group: doomed.group.id }
    case "source": return { kind: "source", source: doomed.source.id }
    case "splitRoute": return { kind: "split", split: doomed.splitRoute.id }
    case "ruleList": case "ruleSource": return undefined
  }
}

/** The Exits a delete takes with it, which a blocker's replacement can't be: the doomed group or split route, or a source with its
 * servers, the groups it removes, and All servers when it holds the last of them. */
function doomedExits(doomed: Doomed, view: View, servers: Map<ServerView["id"], ServerView>): ((exit: Exit) => boolean) | undefined {
  switch (doomed.kind) {
    case "group": return (exit) => exit.kind === "group" && exit.group === doomed.group.id
    case "splitRoute": return (exit) => exit.kind === "split" && exit.split === doomed.splitRoute.id
    case "ruleList": case "ruleSource": return undefined
    case "source": {
      const { id, removes, resolved } = doomed.source
      const lastOfAll = view.builtIns.find((b) => b.id === "all")?.resolved.every((s) => resolved.includes(s)) ?? false
      return (exit) => {
        switch (exit.kind) {
          case "source": return exit.source === id
          case "group": return removes.includes(exit.group)
          case "server": return servers.get(exit.server)?.source === id
          case "all": return lastOfAll
          default: return false
        }
      }
    }
  }
}

function SlotBlocker({ slot, doomed, view, servers, list, onPress }: { slot: SlotView; doomed: Doomed; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onPress: () => void }) {
  const write = useSlotWrite(slot, servers, "repoint")
  const here = write.out === "exit"
  const current = write.shown.exit
  const doomedExit = doomedExitOf(doomed)
  const needsPick = doomedExit !== undefined && sameExit(current, doomedExit)
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <SlotDot slot={slot} servers={servers} />
        {/* A new Exit is for good, so it ends a timed switch, and with it any way back to what is deleted. */}
        <span className="min-w-0 [overflow-wrap:anywhere]"><span>{slot.name}</span>{slot.revert !== null && <Quiet> · ends its timed switch</Quiet>}</span>
      </span>
      <span className={CONTROL}>
        <ExitMenu value={needsPick ? null : current} placeholder="Select new exit" allowSplit splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} slots={view.slots} exclude={doomedExits(doomed, view, servers)}
          onChange={(exit) => { onPress(); write.pick(exit) }} busy={write.pending} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
          label={`Exit of ${slot.name}`} className="w-full sm:w-44" />
        <span data-slot="repoint-place" className="flex size-3.5 shrink-0">{here && <Spinner aria-label={`Repointing ${slot.name}`} className="text-muted-foreground size-3.5" />}</span>
      </span>
    </li>
  )
}

/** A slot whose timed switch returns to what is deleted: Keep puts it on the Exit it is on now for good, so nothing goes back there. */
function RevertBlocker({ slot, view, servers, onPress }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; onPress: () => void }) {
  const write = useSlotWrite(slot, servers, "repoint", true)
  const now = useNow()
  const here = write.out === "exit"
  const current = exitWords(write.shown.exit, view.groups, view.sources, servers, view.splitRoutes)
  const left = slot.revert && timeLeft(slot.revert.at, now)
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2" title={`${slot.name} reverts to this after its timed switch`}>
        <SlotDot slot={slot} servers={servers} />
        <span className="min-w-0 [overflow-wrap:anywhere]"><span>{slot.name}</span>{left && <Quiet> · reverts in {left.shown}</Quiet>}</span>
      </span>
      <span className={CONTROL}>
        <Button size="sm" variant="outline" className="min-w-0 max-sm:w-full" aria-label={`Keep ${current} on ${slot.name}`} disabled={write.pending} aria-busy={here || undefined} onClick={() => { onPress(); write.keep() }}>
          {here && <Spinner role={undefined} aria-label={undefined} aria-hidden />}<span className="truncate">Keep {current}</span>
        </Button>
      </span>
    </li>
  )
}

/** A split route's rule or Everything else in the way. `twice`: another row is of the same split route, so its Remove names its rule. */
function SplitBlocker({ splitRoute, rule, doomed, removes, view, servers, list, onPress, twice }: {
  splitRoute: SplitRouteView; rule: SplitRuleView | null; doomed: Doomed; removes: boolean; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onPress: () => void
  twice: boolean
}) {
  const write = useSplitRouteWrite(splitRoute, servers, "repoint")
  const [acting, setActing] = useState(false)
  if (acting && !write.pending) setActing(false)
  const of = rule ? listName(rule.list, view.ruleLists) : "Everything else"
  const named = `${splitRoute.name} (${of})`
  /* A list's own rows would each repeat its name: they say which rule it is and where it goes instead. */
  const at = rule ? splitRoute.rules.findIndex((r) => r.id === rule.id) : -1
  const shown = removes && rule ? `rule ${at + 1} → ${exitWords(rule.exit, view.groups, view.sources, servers, view.splitRoutes)}` : of
  const here = acting && write.pending
  const current = rule ? write.shown.rules.find((r) => r.id === rule.id)?.exit ?? rule.exit : write.shown.default
  const doomedExit = doomedExitOf(doomed)
  const needsPick = doomedExit !== undefined && sameExit(current, doomedExit)
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <SplitIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]"><span>{splitRoute.name}</span><Quiet> · {shown}</Quiet></span>
      </span>
      <span className={CONTROL}>
        {removes && rule ? (
          <Button size="sm" variant="outline" className="max-sm:w-full" aria-label={twice ? `Remove rule ${at + 1} of ${splitRoute.name}` : `Remove rule of ${splitRoute.name}`} disabled={write.pending} aria-busy={here || undefined}
            onClick={() => { setActing(true); onPress(); write.removeRule(rule.id) }}>
            {here && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Remove rule
          </Button>
        ) : (
          <>
            <ExitMenu value={needsPick ? null : current} placeholder="Select new exit" exclude={doomedExits(doomed, view, servers)}
              onChange={(exit) => { setActing(true); onPress(); if (rule) write.pickRule(rule.id, exit); else write.pickDefault(exit) }} busy={write.pending}
              groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
              label={`Exit of ${named}`} className="w-full sm:w-44" />
            <span data-slot="repoint-place" className="flex size-3.5 shrink-0">{here && <Spinner aria-label={`Repointing ${named}`} className="text-muted-foreground size-3.5" />}</span>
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
          <ChevronsUpDownIcon className="text-muted-foreground opacity-50" />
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

/** Delete dialog with inline repointing for every slot or split route referencing the doomed source, group, split route or rule list.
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
  const { action, pressed } = deleteOf(doomed, view)
  const remove = useControl(action, "delete")
  const blockers = blockersOf(doomed, view)
  const ofList = doomed.kind === "ruleList" || doomed.kind === "ruleSource"
  const takes = takesWords(doomed, view)
  const allRules = blockers.length > 0 && blockers.every((b) => b.kind === "split" && b.rule !== null)
  const allSlots = blockers.length > 0 && blockers.every((b) => b.kind !== "split")
  const noun = allRules ? "rule" : allSlots ? "client" : "route"
  const reverts = blockers.filter((b) => b.kind === "slotRevert").length
  const fix = reverts === 0 ? { saves: "Choosing a replacement exit", enables: "Choose a new exit for" }
    : reverts === blockers.length ? { saves: "Keeping the current exit", enables: "Keep the current exit of" }
    : { saves: "Choosing a replacement exit or keeping the current exit", enables: "Choose a new exit or keep the current exit for" }
  const groups = source ? view.groups.filter((g) => source.removes.includes(g.id)) : []
  /* A split route's fix saves it at once, which interrupts the VPN Clients UniFi has on it now. */
  const routes = new Set(blockers.flatMap((b) => (b.kind === "split" ? [b.splitRoute.id] : [])))
  const interrupted = view.slots.filter((s) => s.exit.kind === "split" && routes.has(s.exit.split) && s.unifi.client === "present").map((s) => s.name)
  const interrupts = interrupted.length > 0 ? ` and interrupts ${listed(interrupted)}` : ""
  const failed = failureOf(useRead(stateRead))
  const deleting = deletingOf(remove, failed)
  const unread = deleting.kind === "reading" || deleting.kind === "failed"
  const blocked = blockers.length > 0 || unread
  const busy = deleting.kind === "out" || deleting.kind === "reading"
  const press = () => remove.press(pressed, { what: name, shows: (refusal) => refusal.code === "referenced" })
  const [fixing, setFixing] = useState<ReadonlyMap<string, Blocking>>(new Map())
  const [saved, setSaved] = useState(false)
  const keys = new Set(blockers.map(keyOf))
  const moved = [...fixing].filter(([key]) => !keys.has(key)).map(([key, b]) => ({ key, ...movedOf(b, view, servers) }))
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
        <AlertDialogHeader className="shrink-0 place-items-start text-left">
          <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
        </AlertDialogHeader>
        {blocked && (
          <section aria-label="Used by" className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 text-xs/relaxed">
            {/* One line says what is in the way, its fix, that a fix saves at once, and what that interrupts. */}
            <Quiet className="shrink-0">
              {blockers.length === 0 ? "Used by active routes — checking…"
                : ofList ? `Used by ${counted(blockers.length, "rule")}. Remove ${blockers.length === 1 ? "it" : "them"} to enable Delete; removing a rule saves immediately${interrupts}.`
                : `Used by ${counted(blockers.length, noun)}. ${fix.enables} ${blockers.length === 1 ? "this" : "each"} ${noun} to enable Delete; ${fix.saves.toLowerCase()} saves immediately${interrupts}.`}
            </Quiet>
            {/* As tall as a split route tile's routes at most, shrinking on short screens so Delete stays visible; edges fade past the fold and keyboard focus clears the fade. */}
            <ul ref={listRef} style={{ maskImage: fadeMask }}
              onFocus={(e) => { if (e.target.matches(":focus-visible")) fadeClear(e.target.closest("li") ?? e.target) }}
              className="-mx-1 flex min-h-24 max-h-[min(24rem,60svh)] flex-1 flex-col overflow-y-auto px-1">
              {order.map((key) => {
                const b = live.get(key)
                if (b === undefined) {
                  const m = movedByKey.get(key)
                  const was = fixing.get(key)
                  return m && was ? <MovedRow key={key} name={m.name} to={m.to} low={was.kind === "slotRevert" || (ofList && was.kind === "split" && was.rule !== null)} /> : null
                }
                return b.kind === "slot" ? <SlotBlocker key={key} slot={b.slot} doomed={doomed} view={view} servers={servers} list={list} onPress={fixes(b)} />
                  : b.kind === "slotRevert" ? <RevertBlocker key={key} slot={b.slot} view={view} servers={servers} onPress={fixes(b)} />
                  : <SplitBlocker key={key} splitRoute={b.splitRoute} rule={b.rule} doomed={doomed} removes={ofList} view={view} servers={servers} list={list} onPress={fixes(b)}
                    twice={blockers.filter((o) => o.kind === "split" && o.splitRoute.id === b.splitRoute.id).length > 1} />
              })}
              {deleting.kind === "failed" ? <li className="flex min-h-10 items-center"><ReadFailed {...deleting.failed} place="row" /></li> : deleting.kind === "reading" && <BlockerWaiting />}
            </ul>
          </section>
        )}
        {!blocked && moved.length > 0 && <section aria-label="Moved" className="text-xs/relaxed"><Moved moved={moved} /></section>}
        {!blocked && takes !== null && <Quiet className="text-xs/relaxed">{takes}</Quiet>}
        {!blocked && doomed.kind === "ruleSource" && <Quiet className="text-xs/relaxed">Its lists and its URL are deleted with it.</Quiet>}
        {!blocked && source && (
          <section aria-label="Removes" className="flex flex-col gap-1 text-xs/relaxed">
            <Quiet>Removes</Quiet>
            <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Signed icon={ServerIcon}><span aria-label={`${source.stored} servers`}>{source.stored}</span></Signed>
              {groups.map((g) => <Signed key={g.id} icon={LayersIcon}>{g.name}</Signed>)}
            </span>
          </section>
        )}
        <AlertDialogFooter className="shrink-0 flex-col sm:flex-row">
          <AlertDialogCancel ref={closeRef} disabled={deleting.kind === "out"}>{saved ? "Close" : "Cancel"}</AlertDialogCancel>
          <Button variant="destructive" disabled={blockers.length > 0 || isPending(remove.phase)} aria-busy={busy || undefined} onClick={press}>
            {busy && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
