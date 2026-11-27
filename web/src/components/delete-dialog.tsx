import { useState } from "react"
import { ChevronsUpDownIcon, LayersIcon, ServerIcon, SplitIcon } from "lucide-react"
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
import type { Exit, GroupView, RuleListView, RuleSourceView, ServerView, SlotView, SourceView, SplitRouteView, SplitRuleView, View } from "@/lib/schema"
import { deleteTakes } from "@/lib/rule-sources"
import { isPending, useControl } from "@/lib/use-write"
import type { Action, Shown } from "@/lib/write"
import { counted } from "@/lib/format"
import { listName, sameExit } from "@/lib/slots"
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

/** A route that would refuse the delete: a slot directly, or a split route's default (`rule: null`) or rule. */
type Blocking =
  | { readonly kind: "slot"; readonly slot: SlotView }
  | { readonly kind: "split"; readonly splitRoute: SplitRouteView; readonly rule: SplitRuleView | null }

/** The routes the daemon says would refuse it, as the view has them. */
function blockersOf(doomed: Doomed, view: View): Blocking[] {
  if (doomed.kind === "splitRoute") {
    return doomed.splitRoute.usedBy.flatMap((id) => {
      const slot = view.slots.find((s) => s.id === id)
      return slot ? [{ kind: "slot", slot }] : []
    })
  }
  const refs = doomed.kind === "source" ? doomed.source.usedBy : doomed.kind === "group" ? doomed.group.usedBy : doomed.kind === "ruleSource" ? doomed.ruleSource.usedBy : doomed.ruleList.usedBy
  return refs.flatMap((ref): Blocking[] => {
    if (ref.kind === "slot") {
      const slot = view.slots.find((s) => s.id === ref.slot)
      return slot ? [{ kind: "slot", slot }] : []
    }
    const splitRoute = view.splitRoutes.find((s) => s.id === ref.split)
    if (!splitRoute) return []
    if (ref.rule === null) return [{ kind: "split", splitRoute, rule: null }]
    const rule = splitRoute.rules.find((r) => r.id === ref.rule)
    return rule ? [{ kind: "split", splitRoute, rule }] : []
  })
}

/** A blocker's row: its words, and its control under them on a phone and at its end on a wider screen. */
const ROW = "flex flex-col gap-1.5 py-1.5 sm:flex-row sm:items-center sm:gap-2"
const CONTROL = "flex w-full items-center gap-2 sm:w-auto sm:shrink-0"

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

function SlotBlocker({ slot, doomed, view, servers, list }: { slot: SlotView; doomed: Doomed; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useSlotWrite(slot, servers, "repoint")
  const here = write.out === "exit"
  const current = write.shown.exit
  const doomedExit = doomedExitOf(doomed)
  const needsPick = doomedExit !== undefined && sameExit(current, doomedExit)
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <SlotDot slot={slot} servers={servers} />
        <span className="min-w-0 [overflow-wrap:anywhere]">{slot.name}</span>
      </span>
      <span className={CONTROL}>
        <ExitMenu value={needsPick ? null : current} placeholder="Choose new exit" allowSplit splitRoutes={view.splitRoutes} ruleLists={view.ruleLists} slots={view.slots} exclude={doomedExits(doomed, view, servers)}
          onChange={write.pick} busy={write.pending} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
          label={`Exit of ${slot.name}`} className="w-full sm:w-44" />
        <span data-slot="repoint-place" className="flex size-3.5 shrink-0">{here && <Spinner aria-label={`Repointing ${slot.name}`} className="text-muted-foreground size-3.5" />}</span>
      </span>
    </li>
  )
}

function SplitBlocker({ splitRoute, rule, doomed, removes, view, servers, list }: {
  splitRoute: SplitRouteView; rule: SplitRuleView | null; doomed: Doomed; removes: boolean; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>
}) {
  const write = useSplitRouteWrite(splitRoute, servers, "repoint")
  const [acting, setActing] = useState(false)
  if (acting && !write.pending) setActing(false)
  const of = rule ? listName(rule.list, view.ruleLists) : "Everything else"
  const named = `${splitRoute.name} (${of})`
  const here = acting && write.pending
  const current = rule ? write.shown.rules.find((r) => r.id === rule.id)?.exit ?? rule.exit : write.shown.default
  const doomedExit = doomedExitOf(doomed)
  const needsPick = doomedExit !== undefined && sameExit(current, doomedExit)
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <SplitIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]"><span>{splitRoute.name}</span><Quiet> · {of}</Quiet></span>
      </span>
      <span className={CONTROL}>
        {removes && rule ? (
          <Button size="sm" variant="outline" className="max-sm:w-full" aria-label={`Remove rule of ${splitRoute.name}`} disabled={write.pending} aria-busy={here || undefined}
            onClick={() => { setActing(true); write.removeRule(rule.id) }}>
            {here && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Remove rule
          </Button>
        ) : (
          <>
            <ExitMenu value={needsPick ? null : current} placeholder="Choose new exit" exclude={doomedExits(doomed, view, servers)}
              onChange={(exit) => { setActing(true); if (rule) write.pickRule(rule.id, exit); else write.pickDefault(exit) }} busy={write.pending}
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

/** Delete dialog with inline repointing for every slot or split route referencing the doomed source, group, split route or rule list. */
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
  const allSlots = blockers.length > 0 && blockers.every((b) => b.kind === "slot")
  const noun = allRules ? "rule" : allSlots ? "slot" : "route"
  const groups = source ? view.groups.filter((g) => source.removes.includes(g.id)) : []
  const failed = failureOf(useRead(stateRead))
  const deleting = deletingOf(remove, failed)
  const unread = deleting.kind === "reading" || deleting.kind === "failed"
  const blocked = blockers.length > 0 || unread
  const busy = deleting.kind === "out" || deleting.kind === "reading"
  const press = () => remove.press(pressed, { what: name, shows: (refusal) => refusal.code === "referenced" })
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && deleting.kind !== "out") onClose() }}>
      <AlertDialogContent className={cn(blocked && "data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md")}>
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
        </AlertDialogHeader>
        {blocked && (
          <section aria-label="Used by" className="flex min-w-0 flex-col gap-1.5 text-xs/relaxed">
            <Quiet>
              {blockers.length === 0 ? "Used by active routes — checking…"
                : ofList ? `Used by ${counted(blockers.length, "rule")}. Removing a rule saves immediately.`
                : `Used by ${counted(blockers.length, noun)}. Choosing a replacement exit saves immediately.`}
            </Quiet>
            <ul className="-mx-1 flex max-h-60 flex-col overflow-y-auto px-1">
              {blockers.map((b) => b.kind === "slot"
                ? <SlotBlocker key={`slot:${b.slot.id}`} slot={b.slot} doomed={doomed} view={view} servers={servers} list={list} />
                : <SplitBlocker key={`split:${b.splitRoute.id}/${b.rule?.id ?? ""}`} splitRoute={b.splitRoute} rule={b.rule} doomed={doomed} removes={ofList} view={view} servers={servers} list={list} />)}
              {deleting.kind === "failed" ? <li className="flex min-h-10 items-center"><ReadFailed {...deleting.failed} place="row" /></li> : deleting.kind === "reading" && <BlockerWaiting />}
            </ul>
            {blockers.length > 0 && (
              <Quiet className="text-warning pt-0.5">
                {ofList ? `Remove ${counted(blockers.length, "rule")} to enable Delete.` : `Choose a new exit for ${counted(blockers.length, noun)} to enable Delete.`}
              </Quiet>
            )}
          </section>
        )}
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
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting.kind === "out"}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={blockers.length > 0 || isPending(remove.phase)} aria-busy={busy || undefined} onClick={press}>
            {busy && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
