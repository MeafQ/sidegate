import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"
import { Link, useNavigate, useSearchParams } from "react-router"
import { ChevronRightIcon, ChevronsUpDownIcon, ExternalLinkIcon, FileQuestionIcon, PencilIcon, PlusIcon, SplitIcon, Trash2Icon, XIcon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button, buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { ExitMenu } from "@/components/exit-menu"
import { OpenMenus } from "@/components/switch-menu"
import { useNaming } from "@/components/name-edit"
import { EmptyState, useRead, type Read } from "@/components/page"
import { ActionButton, routeOf, RouteState, useConnectingGrace, useRouteFacts } from "@/components/route-line"
import { RoutingSheet, RULES_PARAM, useOpenRules } from "@/components/routing-sheet"
import { UnifiCard } from "@/components/app-shell"
import { Spinner } from "@/components/ui/spinner"
import { Tip } from "@/components/card"
import { Pending, Quiet, RatingMark, SlotDot, Toned } from "@/components/status"
import { actions, UNIFI_SETTINGS, type SlotEdit, type SlotWay } from "@/lib/api"
import { counted, ms } from "@/lib/format"
import { rate } from "@/lib/health"
import { serversRead, useServerIndex, useView } from "@/lib/queries"
import type { ClientTrouble, Exit, RuleId, ServerView, SlotInput, SlotRuleView, SlotView, View } from "@/lib/schema"
import { isPending, useControl, useControls, useUnsaved } from "@/lib/use-write"
import type { Refusal } from "@/lib/write"
import { CLIENT_TROUBLES, refusalWords, UNIFI_TROUBLES } from "@/lib/troubles"
import { boardBoxes, drawnServer, exitWords, isNameTaken, listName, nextSlotName, ruleRoute, slotLine, toRuleInput, type LineFacts } from "@/lib/slots"
import { cn } from "@/lib/utils"


/** A name the page or the daemon refuses as another's. */
const NAME_TAKEN = "Name taken"

/** The reasons the daemon refuses a slot's name for, which its name field draws. */
const NAME_REFUSALS: ReadonlySet<string> = new Set(["nameTaken", "nameMissing"])

/** A slot's name being edited, or shown. The pencil starts it, and so does a taken name's Rename. A name another VPN Client has is
 * refused as it is typed, and one the daemon refuses opens the field again on what was sent, with its reason until the next edit.
 * A refused name keeps the field open, and so does a write of the slot that is out: Enter and leaving the field don't take it. */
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
  const error = text === null ? null : isNameTaken(text, view, slot.id) ? NAME_TAKEN : refused && refusalWords(refused)
  const answer = () => setAnswered(write.refusal)
  return {
    text, error, refused,
    type: (typed: string) => {
      answer()
      if (showing) start(typed, slot.name)
      else type(typed)
    },
    start: () => { answer(); start(slot.name) },
    finish: (keep: boolean) => {
      if (keep && (error !== null || write.out !== null)) return
      answer()
      const typed = finish(keep)?.trim()
      if (!typed || typed === slot.name) return
      setSent(typed)
      write.rename(typed, () => free.current)
    },
  }
}

/** The pencil renames. Enter or leaving saves, Esc doesn't. While a rename is out the name shows what was sent, and the
 * pencil's place holds the spinner. While any write of the slot is out the pencil takes no press, so nothing is typed that its
 * one control would drop. A refused name is ringed, its reason in the tile's `errorId`, and the × beside it, as Esc does, puts the
 * old name back. */
function SlotName({ slot, name, out, rename: { text, error, refused, type, start, finish }, errorId }: { slot: SlotView; name: string; out: SlotOut; rename: ReturnType<typeof useRename>; errorId: string }) {
  const renaming = out === "name"
  const field = useRef<HTMLInputElement>(null)
  /* A refusal comes when it comes, so its field takes the keys only from nothing. */
  useLayoutEffect(() => { if (refused !== null && document.activeElement === document.body) field.current?.focus() }, [refused])
  if (text === null) {
    return (
      <>
        <span className="min-w-0 truncate font-medium">{name}</span>
        <Button size="icon-xs" variant="ghost" className="text-muted-foreground hover:text-foreground shrink-0" aria-label={`Rename ${slot.name}`} title="Rename" disabled={out !== null} aria-busy={renaming || undefined} onClick={start}>
          {renaming ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <PencilIcon />}
        </Button>
      </>
    )
  }
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1">
      <Input ref={field} autoFocus={refused === null} aria-label={`Name of ${slot.name}`} className="h-6 min-w-0 flex-1 px-1.5 font-medium" value={text} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? errorId : undefined}
        onFocus={(e) => e.target.select()} onChange={(e) => type(e.target.value)} onBlur={() => finish(true)}
        onKeyDown={(e) => { if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false) }} />
      {error !== null && (
        <Button size="icon-xs" variant="ghost" className="text-muted-foreground hover:text-foreground shrink-0" aria-label="Cancel" title="Cancel"
          onPointerDown={(e) => e.preventDefault()} onClick={() => finish(false)}><XIcon /></Button>
      )}
    </span>
  )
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
const EXIT_REFUSALS: ReadonlySet<string> = new Set(["groupGone", "groupEmpty", "sourceGone", "sourceEmpty", "builtInEmpty", "serverGone"])

/** The reasons the daemon refuses a slot's rules for (`admitRules`, and what its rules add up to): each is about a rule's list. */
const RULE_REFUSALS: ReadonlySet<string> = new Set(["ruleListGone", "ruleListEmpty", "duplicateRuleList", "tooManyRules", "rulesTooLarge"])

/** What a refusal of `exit` names when it is the Exit's own: the Exit and its page. Any other is about the slot. */
const refusedExit = (reason: string, exit: Exit, view: View | undefined, servers: Map<ServerView["id"], ServerView>) =>
  EXIT_REFUSALS.has(reason) ? { what: exitWords(exit, view?.groups ?? [], view?.sources ?? [], servers), open: routeOf(exit) } : undefined

/** What of a slot is out on its one control: what its write changes, or its delete; null while nothing is. */
type SlotOut = SlotEdit["edit"] | "remove" | null

/** A slot as its PUT sends it. */
const inputOf = (slot: SlotView): SlotInput => ({ name: slot.name, exit: slot.exit, rules: slot.rules.map(toRuleInput) })

/** `mine`, over what is stored now: what `edit` changed of it, and everything else as stored. A rule's edit finds its rule by its id,
 * wherever it stands now. */
function rebuilt(edit: Exclude<SlotEdit["edit"], "rules">, mine: SlotInput, now: SlotView): SlotInput {
  const stored = inputOf(now)
  if (edit === "exit") return { ...stored, exit: mine.exit }
  if (edit === "name") return { ...stored, name: mine.name }
  const kept = mine.rules.find((r) => r.id === edit.rule)
  return { ...stored, rules: stored.rules.flatMap((r) => (r.id !== edit.rule ? [r] : kept ? [{ ...r, exit: kept.exit }] : [])) }
}

/** A slot's one write, its PUT, as its tile and a delete dialog's blocker row press it, each a way of its own: the reader's change over
 * the slot as the page shows it. A conflict names what is stored now and rebuilds the reader's change over it, so Keep mine keeps
 * whatever the other writer changed beside it, another route of the slot included. */
export function useSlotWrite(slot: SlotView, servers: Map<ServerView["id"], ServerView>, way: Extract<SlotWay, "tile" | "repoint">) {
  const write = useControl(actions.slot(slot.id), way)
  const view = useView().data
  const press = (input: SlotInput, edit: Exclude<SlotEdit["edit"], "rules">, shows?: (refusal: Refusal) => boolean) => {
    const rule = typeof edit === "object" ? edit.rule : null
    const ruleOf = (of: SlotInput) => of.rules.find((r) => r.id === rule)
    return write.press({ input, edit }, {
      what: slot.name,
      shows,
      precondition: { kind: "replace", revision: slot.version },
      refused: (refusal) => {
        if (edit === "name") return undefined
        const list = RULE_REFUSALS.has(refusal.reason) ? slot.rules.find((r) => r.id === rule)?.list : undefined
        if (list !== undefined) return { what: listName(list, view?.ruleLists ?? []), open: "/rule-lists" }
        const exit = edit === "exit" ? input.exit : ruleOf(input)?.exit
        return exit && refusedExit(refusal.reason, exit, view, servers)
      },
      conflict: (data) => {
        const { slots, groups, sources, ruleLists } = data as View
        const now = slots.find((s) => s.id === slot.id)
        if (!now) return null
        const words = (exit: Exit) => exitWords(exit, groups, sources, servers)
        const stored = inputOf(now)
        const [theirs, mine] = [ruleOf(stored), ruleOf(input)]
        /* The other writer removed the rule, so nothing of it is left to point elsewhere. */
        if (rule !== null && !theirs) return { kind: "agreed" }
        return {
          kind: "control",
          theirs: edit === "exit" ? words(stored.exit) : edit === "name" ? stored.name : theirs ? `${listName(theirs.list, ruleLists)} → ${words(theirs.exit)}` : "",
          mine: edit === "exit" ? words(input.exit) : edit === "name" ? input.name : mine ? words(mine.exit) : "Remove rule",
          again: { pressed: { input: rebuilt(edit, input, now), edit }, precondition: { kind: "replace", revision: now.version } },
        }
      },
    })
  }
  const stored = inputOf(slot)
  const out: SlotOut = isPending(write.phase) ? write.sent?.edit ?? "remove" : null
  return {
    shown: write.sent?.input ?? stored,
    pending: isPending(write.phase),
    out,
    refusal: write.refusal,
    pick: (exit: Exit) => press({ ...stored, exit }, "exit"),
    /* A refused name is its field's to draw while `draws` says the field can, and otherwise its toast's. */
    rename: (name: string, draws: () => boolean) => press({ ...stored, name }, "name", (refusal) => NAME_REFUSALS.has(refusal.reason) && draws()),
    pickRule: (rule: RuleId, exit: Exit) => press({ ...stored, rules: stored.rules.map((r) => (r.id === rule ? { ...r, exit } : r)) }, { kind: "rule", rule }),
    removeRule: (rule: RuleId) => press({ ...stored, rules: stored.rules.filter((r) => r.id !== rule) }, { kind: "rule", rule }),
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
        <Button size="icon-xs" variant="ghost" className="text-muted-foreground hover:text-foreground max-sm:size-9" aria-label={`Delete ${slot.name}`} title="Delete" disabled={out !== null || held}><Trash2Icon className="size-3.5" /></Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>Delete {slot.name}?</AlertDialogTitle>
          <AlertDialogDescription>Removes the VPN Client from UniFi. Move any Policy Table routes off it first.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={removing} aria-busy={removing || undefined} onClick={remove}>
            {removing && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** A control's tap area on a phone, past its own edges: the icons of a tile's header, and its routing bar. */
const ICON_TARGET = "relative after:absolute max-sm:after:-inset-y-1.5 max-sm:after:-inset-x-1"
const BAR_TARGET = "relative after:absolute max-sm:after:-inset-y-1.5 max-sm:after:inset-x-0"

/** The most rules the bar's card lists. */
const MOST_RULES = 6

/** What a rule's traffic does now, after its Exit in the bar's card: its server's ping, or what stands in its way. Direct and Block say
 * it by their names. */
function RuleNow({ slot, rule, servers }: { slot: SlotView; rule: SlotRuleView; servers: Map<ServerView["id"], ServerView> }) {
  const on = drawnServer(ruleRoute(slot, rule))
  switch (rule.status) {
    case "failed": return <Toned tone="bad">Offline</Toned>
    case "checking": return <Quiet>Checking</Quiet>
    case "serving": return <Quiet className="tabular-nums">{ms((on && servers.get(on)?.health.pingP50Ms) ?? null)}</Quiet>
    case "direct": case "block": return null
  }
}

/** A slot's split-routing footer bar on its tile, always present so every tile keeps the same height and split routing is discoverable.
 * With rules, shows the count and worst trouble over a hover card of what each rule does; with none, invites adding rules. */
function RulesBar({ slot, view, servers }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView> }) {
  const openRules = useOpenRules()
  const { rules } = slot
  const split = rules.length > 0
  const having = (holds: (rule: SlotRuleView) => boolean) => rules.filter(holds).length
  const failed = having((r) => r.status === "failed")
  const bad = having((r) => {
    const on = drawnServer(ruleRoute(slot, r))
    const server = on && servers.get(on)
    return r.status === "serving" && server ? rate(server).rating === "bad" : false
  })
  const button = (
    <Button type="button" variant="ghost" data-slot="rules-bar" aria-label={split ? undefined : `Split routing for ${slot.name}`} onClick={() => openRules(slot.id)}
      className={cn("bg-muted/40 hover:bg-muted dark:bg-muted/35 dark:hover:bg-muted border-border/50 min-h-8 w-full min-w-0 justify-start gap-1.5 border px-2 font-normal sm:min-h-7", BAR_TARGET)}>
      <SplitIcon className="text-muted-foreground size-3.5" aria-hidden />
      {split ? <span>{counted(rules.length, "rule")}</span> : <Quiet>Split routing</Quiet>}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {split && (failed > 0 ? <Toned tone="bad">{counted(failed, "rule")} offline</Toned>
          : bad > 0 ? <Toned tone="bad">{bad} failing</Toned>
          : having((r) => r.pending) > 0 ? <Quiet>Switching…</Quiet>
          : having((r) => r.status === "checking") > 0 ? <Quiet>Checking…</Quiet> : null)}
        <ChevronRightIcon className="text-muted-foreground size-3.5" aria-hidden />
      </span>
    </Button>
  )
  if (!split) return button
  const lines = [
    ...rules.slice(0, MOST_RULES).map((rule) => {
      const [list, exit] = [listName(rule.list, view.ruleLists), exitWords(rule.exit, view.groups, view.sources, servers)]
      return { words: `${list} → ${exit}`, drawn: <span className="flex items-baseline gap-3"><span className="min-w-0 flex-1">{list}<Quiet> → </Quiet>{exit}</span><RuleNow slot={slot} rule={rule} servers={servers} /></span> }
    }),
    ...(rules.length > MOST_RULES ? [{ words: `+ ${rules.length - MOST_RULES} more`, drawn: <Quiet>+ {rules.length - MOST_RULES} more</Quiet> }] : []),
  ]
  return <Tip lines={lines}>{button}</Tip>
}

/** A slot's tile. Every tile uses the same 4-row layout so heights stay identical whether split routing has rules or not. */
function SlotTile({ slot, view, servers, list }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useSlotWrite(slot, servers, "tile")
  const rename = useRename(slot, view, write)
  const errorId = useId()
  const client = useControl(actions.enableClient(slot.id))
  const split = slot.rules.length > 0
  return (
    <Card size="sm" className="min-w-0 gap-2 p-3" role="group" aria-label={slot.name} data-control={`${actions.slot(slot.id).control} ${actions.enableClient(slot.id).control}`}>
      <div className="flex h-6 items-center gap-2">
        <SlotDot slot={slot} servers={servers} />
        <SlotName slot={slot} name={write.shown.name} out={write.out} rename={rename} errorId={errorId} />
        {rename.text === null && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5 max-sm:gap-2">
            <DeleteSlot slot={slot} out={write.out} held={isPending(client.phase)} />
            <Separator orientation="vertical" className="h-3.5 data-vertical:self-center" />
            <a href={UNIFI_SETTINGS} target="_blank" rel="noreferrer" className={cn("text-muted-foreground hover:text-foreground inline-flex size-5 items-center justify-center rounded-sm max-sm:size-9", ICON_TARGET)} aria-label={`Open ${slot.name} in UniFi`} title="Open in UniFi"><ExternalLinkIcon className="size-3.5" aria-hidden /></a>
          </span>
        )}
      </div>
      {rename.error !== null && <FieldError id={errorId}>{rename.error}</FieldError>}
      <ExitMenu value={write.shown.exit} onChange={write.pick} busy={write.pending} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
        label={`Exit of ${slot.name}`} prefix={split ? "Default" : undefined} className="w-full max-sm:h-10" />
      <div data-slot="slot-line" className="flex min-h-6 items-center gap-1.5"><SlotState slot={slot} view={view} servers={servers} list={list} out={write.out} rename={rename.start} /></div>
      <RulesBar slot={slot} view={view} servers={servers} />
    </Card>
  )
}

/** A VPN Client someone else made in UniFi, or ours kept after its slot went. It takes a spot and nothing here touches it. A kept
 * one says in Trouble words what keeps it, which only UniFi can end. */
function OccupiedTile({ name, trouble }: { name: string; trouble: ClientTrouble | null }) {
  return (
    <Card size="sm" className="min-w-0 gap-2 border-dashed p-3 ring-0 sm:min-h-37" role="group" aria-label={name}>
      <div className="flex h-6 items-center gap-2">
        <span className="bg-muted-foreground/40 size-2 shrink-0 rounded-full" aria-hidden />
        <span className="min-w-0 truncate font-medium">{name}</span>
        <a href={UNIFI_SETTINGS} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground ml-auto shrink-0" aria-label={`Open ${name} in UniFi`} title="Open in UniFi"><ExternalLinkIcon className="size-3.5" aria-hidden /></a>
      </div>
      {trouble ? <Toned tone={CLIENT_TROUBLES[trouble].tone} className="truncate">{CLIENT_TROUBLES[trouble].words}</Toned> : <Quiet>Managed in UniFi</Quiet>}
    </Card>
  )
}

/** Matches a slot tile's uniform 4-row height on desktop grids, while staying compact on single-column mobile stacks. */
const ADD_BOX = "bg-transparent text-foreground/70 dark:bg-card/50 border-foreground/20 h-auto min-h-[9.5rem] max-sm:min-h-12 w-full rounded-lg border border-dashed"

/** The board's last box, which creates a slot. While UniFi can make no VPN Client it can't, and its card says why in UniFi's
 * Trouble words. */
function AddBox({ view, servers, list }: { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const trouble = view.unifiTrouble
  if (trouble) {
    return (
      <UnifiCard trouble={trouble} answered={view.unifi.acceptedAt} disabled label={`Add VPN Client: UniFi ${UNIFI_TROUBLES[trouble].words}`}
        className={cn(buttonVariants({ variant: "ghost" }), ADD_BOX, "cursor-not-allowed flex-row items-center opacity-50 hover:bg-muted dark:hover:bg-card")}>
        <span className="flex items-center gap-1"><PlusIcon />Add VPN Client</span>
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
 * the card's Create makes it. The card goes with its slot's landing, with Cancel, × and Escape, and with the box, when UniFi's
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
      <Button ref={box} variant="ghost" className={cn(ADD_BOX, "aria-disabled:pointer-events-none aria-disabled:opacity-50 hover:bg-[color-mix(in_oklch,var(--muted),var(--foreground)_6%)] dark:hover:bg-[color-mix(in_oklch,var(--card),var(--foreground)_8%)]")}
        aria-disabled={creating || undefined} aria-busy={creating || undefined} data-control={actions.newSlot.control} onKeyDown={heldEnter}
        onClick={() => { if (!creating) setAdding({ offered, name: offered, exit: { kind: "block" }, pressedAt: null }) }}>
        {creating ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <PlusIcon />}Add VPN Client
      </Button>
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
    add.press({ name, exit, rules: [] }, {
      what: name, precondition: { kind: "create" }, refused: (refusal) => refusedExit(refusal.reason, exit, view, servers),
      shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && held.current,
    })
  }
  return <NewSlotCard adding={adding} creating={creating} taken={taken} error={taken ? NAME_TAKEN : refused && refusalWords(refused)} edit={(patch) => setAdding({ ...adding, ...patch, pressedAt: null })} cancel={() => setAdding(null)} create={create} view={view} servers={servers} list={list} />
}

/** The new slot's card, in a tile's shape: its name ready to type over where the tile has its name, the `+` in its dot's place, its
 * Exit, and Cancel and Create on its line. A name another VPN Client has is ringed with the reason under it, and Create takes no
 * press. One the daemon refused is too, until the next edit, but Create asks again. Enter in the name creates nothing: Add leaves the
 * keys there, so its second Enter would make a slot. While its create is out the card takes no edit and stays. */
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
    <Card size="sm" className="min-h-[9.5rem] min-w-0 gap-2 p-3" role="group" aria-label="New slot" data-control={actions.newSlot.control} onKeyDown={onKeyDown}>
      <div className="flex h-6 items-center gap-2">
        <PlusIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
        <Input autoFocus aria-label="New slot name" className="h-6 flex-1 px-1.5 font-medium" value={adding.name} readOnly={creating} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? errorId : undefined} onFocus={(e) => e.target.select()} onChange={(e) => edit({ name: e.target.value })} />
        <Button type="button" size="icon-xs" variant="ghost" className="text-muted-foreground hover:text-foreground shrink-0" aria-label="Cancel new slot" title="Cancel" disabled={creating} onClick={cancel}><XIcon className="size-3.5" /></Button>
      </div>
      {error !== null && <FieldError id={errorId}>{error}</FieldError>}
      <ExitMenu value={adding.exit} onChange={(exit) => edit({ exit })} busy={creating} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label="Exit of new slot" className="w-full" />
      <div className="mt-auto flex min-h-6 items-center justify-end gap-1.5">
        <Button type="button" size="sm" variant="outline" disabled={creating} onClick={cancel}>Cancel</Button>
        <Button type="button" size="sm" disabled={creating || taken || adding.name.trim() === ""} aria-busy={creating || undefined} onClick={create}>
          {creating && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Create
        </Button>
      </div>
    </Card>
  )
}

/** The board, and over it the rules of the slot its address names. An address whose slot the view doesn't have is the board's own. */
export function Board({ data }: { data: View }) {
  const list = useRead(serversRead)
  const servers = useServerIndex()
  const [search] = useSearchParams()
  const navigate = useNavigate()
  const board = boardBoxes(data.slots, data.vpnClients)
  const asked = search.get(RULES_PARAM)
  const routed = asked === null ? undefined : data.slots.find((s) => s.id === asked)
  const gone = asked !== null && routed === undefined
  useEffect(() => { if (gone) void navigate("/", { replace: true }) }, [gone, navigate])
  return (
    <>
      <OpenMenus>
        <div className="grid items-start gap-2.5 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" role="list" aria-label="VPN Clients">
          {board.boxes.map((box) => box.kind === "slot"
            ? <SlotTile key={box.slot.id} slot={box.slot} view={data} servers={servers} list={list} />
            : box.kind === "foreign" ? <OccupiedTile key={box.id} name={box.name} trouble={box.trouble} /> : null)}
          {(!data.vpnClients.known || board.free > 0) && <AddBox view={data} servers={servers} list={list} />}
        </div>
      </OpenMenus>
      {routed && <RoutingSheet key={routed.id} slot={routed} view={data} servers={servers} list={list} />}
    </>
  )
}

/** The board while the daemon's view is on its way: boxes in the board's own grid, each with a faint dot, its name's place, the Exit
 * select's frame and chevron with its value's place, and the server line Pending. */
export function BoardWaiting() {
  return (
    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4" aria-label="VPN Clients">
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
