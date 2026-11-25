import { useState } from "react"
import { ChevronsUpDownIcon, LayersIcon, ServerIcon, SplitIcon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button, buttonVariants } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ExitMenu } from "@/components/exit-menu"
import { ReadFailed, failureOf, useRead, type FailedRead, type Read } from "@/components/page"
import { useSlotWrite } from "@/components/slot-board"
import { Quiet, RatingMark, Signed, SlotDot } from "@/components/status"
import { actions, type ItemWay } from "@/lib/api"
import { stateRead } from "@/lib/queries"
import type { Exit, GroupView, RuleListView, ServerView, SlotRuleView, SlotView, SourceView, View } from "@/lib/schema"
import { isPending, useControl } from "@/lib/use-write"
import type { Shown } from "@/lib/write"
import { counted } from "@/lib/format"
import { listName, sameExit } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** What a delete is of: a source, a group or a rule list, as the view has it now. */
export type Doomed =
  | { readonly kind: "source"; readonly source: SourceView }
  | { readonly kind: "group"; readonly group: GroupView }
  | { readonly kind: "ruleList"; readonly ruleList: RuleListView }

const itemOf = (doomed: Doomed): SourceView | GroupView | RuleListView => (doomed.kind === "source" ? doomed.source : doomed.kind === "group" ? doomed.group : doomed.ruleList)

function deleteOf(doomed: Doomed) {
  switch (doomed.kind) {
    case "source": return actions.deleteSource(doomed.source.id)
    case "group": return actions.deleteGroup(doomed.group.id)
    case "ruleList": return actions.deleteRuleList(doomed.ruleList.id)
  }
}

/** A route that would refuse the delete: a slot's default, or the rule it names. */
type Blocking = { readonly slot: SlotView; readonly rule: SlotRuleView | null }

/** The routes the daemon says would refuse it, as the view has them. */
const blockersOf = (doomed: Doomed, view: View): Blocking[] => itemOf(doomed).usedBy.flatMap(({ slot: id, rule: ruleId }) => {
  const slot = view.slots.find((s) => s.id === id)
  if (!slot) return []
  const rule = ruleId === null ? null : slot.rules.find((r) => r.id === ruleId)
  return rule === undefined ? [] : [{ slot, rule }]
})

/** A blocker's row: its words, and its control under them on a phone and at its end on a wider screen. */
const ROW = "flex flex-col gap-1.5 py-1.5 sm:flex-row sm:items-center sm:gap-2"
const CONTROL = "flex w-full items-center gap-2 sm:w-auto sm:shrink-0"

/** A route that would refuse the delete, with its own Exit select, so the reader repoints it here; a rule of a doomed list has Remove rule
 * in its place. Either is the slot's own write: while it is out its spinner stands in the place every row keeps at its control's end,
 * or in Remove rule itself, so nothing moves, and the slot's every control takes no other press; once the view has the route elsewhere
 * the daemon no longer lists it, and the row leaves. */
const doomedExitOf = (doomed: Doomed): Exit | undefined => (doomed.kind === "group" ? { kind: "group", group: doomed.group.id } : doomed.kind === "source" ? { kind: "source", source: doomed.source.id } : undefined)

function Blocker({ blocking: { slot, rule }, doomed, removes, view, servers, list, onAct }: { blocking: Blocking; doomed: Doomed; removes: boolean; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onAct: () => void }) {
  const write = useSlotWrite(slot, servers, "repoint")
  const of = rule ? listName(rule.list, view.ruleLists) : "Default"
  const named = rule ? `${slot.name} (${of})` : slot.name
  const { out } = write
  const here = rule ? typeof out === "object" && out?.rule === rule.id : out === "exit"
  const current = rule ? write.shown.rules.find((r) => r.id === rule.id)?.exit ?? rule.exit : write.shown.exit
  const doomedExit = doomedExitOf(doomed)
  const needsPick = doomedExit !== undefined && sameExit(current, doomedExit)
  return (
    <li className={ROW}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {rule ? <SplitIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden /> : <SlotDot slot={slot} servers={servers} />}
        <span className="min-w-0 [overflow-wrap:anywhere]"><span>{slot.name}</span><Quiet> · {of}</Quiet></span>
      </span>
      <span className={CONTROL}>
        {removes && rule ? (
          <Button size="sm" variant="outline" className="max-sm:h-10 max-sm:w-full" aria-label={`Remove rule of ${slot.name}`} disabled={write.pending} aria-busy={here || undefined} onClick={() => { onAct(); write.removeRule(rule.id) }}>
            {here && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Remove rule
          </Button>
        ) : (
          <>
            <ExitMenu value={needsPick ? null : current} placeholder="Choose new exit" exclude={doomedExit} onChange={(exit) => { onAct(); if (rule) write.pickRule(rule.id, exit); else write.pick(exit) }} busy={write.pending}
              groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label={`Exit of ${named}`} className="border-warning/70 w-full max-sm:h-10 sm:w-44" />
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

/** This dialog's Delete, apart from the item's other ways in. `out`: its press is out, and nothing closes the dialog. `reading`: the
 * daemon refused it as referenced, and the view is read to the revision it refused at, to show the slot that uses the item;
 * `failed`: that read failed. `idle`: none of these. */
type Deleting = { readonly kind: "idle" | "out" | "reading" } | { readonly kind: "failed"; readonly failed: FailedRead }

const deletingOf = (remove: Pick<Shown<void, unknown, ItemWay>, "phase" | "way" | "refusal">, failed: FailedRead | null): Deleting => {
  if (!isPending(remove.phase) || remove.way !== "delete") return { kind: "idle" }
  if (remove.refusal?.code !== "referenced") return { kind: "out" }
  return failed ? { kind: "failed", failed } : { kind: "reading" }
}

/** Rule 9's delete: every route the daemon would refuse it for is a row under a muted "Used by", with its Exit there to repoint, or for a
 * rule list its rule there to remove; Delete enables once none is left. A source's delete says under a muted "Removes" what goes with it: its servers as a count,
 * and the groups by name. Delete is the item's own write, Pending on its button, and the dialog stays until it is
 * answered; a refusal for a slot that came to use it in the meantime is that slot's row, with no toast. The write stays Pending
 * on that refusal until the view reaches the revision the daemon refused at, and until then the slot isn't in the view: its row
 * is a skeleton while the view is read, or the read that failed with its Retry. */
export function DeleteDialog({ doomed, view, servers, list, onClose }: {
  doomed: Doomed
  view: View
  servers: Map<ServerView["id"], ServerView>
  /** The server list's read, which names the servers a blocker's Exit menu lists. */
  list: Read<unknown>
  onClose: () => void
}) {
  const [touched, setTouched] = useState(false)
  const source = doomed.kind === "source" ? doomed.source : null
  const { name } = itemOf(doomed)
  const remove = useControl(deleteOf(doomed), "delete")
  const blockers = blockersOf(doomed, view)
  const ofList = doomed.kind === "ruleList"
  const allRules = blockers.length > 0 && blockers.every((b) => b.rule !== null)
  const noun = allRules ? "rule" : "route"
  const groups = source ? view.groups.filter((g) => source.removes.includes(g.id)) : []
  const failed = failureOf(useRead(stateRead))
  /* Delete is one way into the item's one write, beside its rename and Save: only its own press spins here. */
  const deleting = deletingOf(remove, failed)
  const unread = deleting.kind === "reading" || deleting.kind === "failed"
  const blocked = blockers.length > 0 || unread
  const busy = deleting.kind === "out" || deleting.kind === "reading"
  const press = () => remove.press(undefined, { what: name, shows: (refusal) => refusal.code === "referenced" })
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
                : ofList ? `Used by ${counted(blockers.length, "rule")}. Removing a rule saves immediately and reconnects active connections.`
                : `Used by ${counted(blockers.length, noun)}. Each replacement exit applies immediately and reconnects active connections.`}
            </Quiet>
            {/* The margin and padding leave room for a focused control's ring. */}
            <ul className="-mx-1 flex max-h-60 flex-col overflow-y-auto px-1">
              {blockers.map((blocking) => <Blocker key={`${blocking.slot.id}/${blocking.rule?.id ?? ""}`} blocking={blocking} doomed={doomed} removes={ofList} view={view} servers={servers} list={list} onAct={() => setTouched(true)} />)}
              {deleting.kind === "failed" ? <li className="flex min-h-10 items-center"><ReadFailed {...deleting.failed} place="row" /></li> : deleting.kind === "reading" && <BlockerWaiting />}
            </ul>
            {blockers.length > 0 && (
              <Quiet className="text-warning pt-0.5">
                {ofList ? `Remove ${counted(blockers.length, "rule")} to enable Delete.` : `Choose a new exit for ${counted(blockers.length, noun)} to enable Delete.`}
              </Quiet>
            )}
          </section>
        )}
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
          <AlertDialogCancel className="max-sm:h-10" disabled={deleting.kind === "out"}>{blocked || touched ? "Close" : "Cancel"}</AlertDialogCancel>
          <Button variant="destructive" className="max-sm:h-10" disabled={blockers.length > 0 || isPending(remove.phase)} aria-busy={busy || undefined} onClick={press}>
            {busy && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
