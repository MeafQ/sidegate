/* A route's rule as one card (R1): one row, never opened or closed, its matches a box that opens the rule's match popover. Everything
 * else is a card of the same row, its Exit where every rule's is.
 *
 * Slots: [grip] [n] [match box: every chip wrapping freely, each with its ×, then full-height `+` on the right opening the popover] |
 * [→ Exit, 176px] [what its Exit does now, 112px] [× on a wide page, ⋯ on a phone]. On a phone the matches take the row's width,
 * and the Exit and what it does a line of their own under them, after a ↳, with the ⋯ at its end: what reads first takes the keys
 * first. A chip is the name of a ref or an entry, a troubled one led by its tone's fault mark whose card says why; lit by a
 * destination test, the brand's edge or a firmer one. An entry of the rule's own is pressed to edit it.
 * Variant predicate: a search draws `dim` (it misses), a verdict's `won` (the brand's edge) or `shadowed` (a firmer edge), `down`
 * where the winning Exit is offline; a rule whose own Exit can carry nothing now (`down`) keeps a faint red edge at rest; `still` while the grip moves nothing; `locked` while the route's Save is out;
 * an empty match box or Exit turns from amber to a field error on Save. Held by a
 * drag, a rule lifts on a firmer neutral edge with a shadow, its grip lit, and the others stay as they are.
 * Worst-case fit: every chip shows in full, matched ones and troubled ones first; long names cut with an ellipsis, never the Exit or
 * what it does. */
import { useId, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { useDndContext, type ClientRect, type UniqueIdentifier } from "@dnd-kit/core"
import { useSortable } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, CornerDownRightIcon, EllipsisIcon, GripVerticalIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Field, FieldError } from "@/components/ui/field"
import { Popover } from "@/components/ui/popover"
import { LinkWords, Tip, type Line } from "@/components/card"
import { Chip, CHIP_BRAND, ChipBox } from "@/components/chip-box"
import { RemoveButton } from "@/components/delete-dialog"
import { EntityMark, rulesetKind } from "@/components/entity"
import { FaultIcon, TONE_CHIP, TONE_TEXT } from "@/components/status"
import { itemsOf, type DraftRule, type Item, type RuleVerdict } from "@/components/route-draft"
import { EditEntryMenu, Found, litOf, MatchMenu, withoutItem, type Lit, type Pin } from "@/components/rule-input"
import { focusBack } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { refKindCount } from "@/lib/lists"
import type { MatchSourceView, SliceRef } from "@/lib/schema"
import { listAt } from "@/lib/slots"
import { requiredWords } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** A rule card's layout: narrow (`< 52rem` of `@container/main`) two stacked flex rows so WebKit never caches a stale CSS-grid row
 * height when wrapping chips and `MatchBox` never cramps below ~345px; wide (`@min-[52rem]/main`) one horizontal flex row via
 * `@min-[52rem]/main:contents` on each wrapper, matching `HEADER`. */
/* Give errors a separate grid row so the grip, arrows and actions stay centred on their controls, even for a wrapped error. */
const RULE_BODY = "flex min-h-11 flex-col gap-y-2.5 py-1.5 pr-2 pl-1 @min-[52rem]/main:flex-row @min-[52rem]/main:items-center @min-[52rem]/main:gap-x-2 @min-[52rem]/main:has-[[data-slot=field-error]]:grid @min-[52rem]/main:grid-cols-[auto_minmax(0,1fr)_auto_auto] @min-[52rem]/main:has-[[data-slot=field-error]]:gap-y-1.5"
const RULE_ROW = "flex min-w-0 items-center gap-x-2 gap-y-1.5 @max-[52rem]/main:has-[[data-slot=field-error]]:grid @min-[52rem]/main:contents"
/** Everything else's grid (no wrapping chips): aligns its columns identically with `RULE_BODY` at every width. */
export const HEADER = "grid min-h-11 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2.5 py-1.5 pr-2 pl-1 pointer-coarse:gap-y-3.5 @min-[52rem]/main:grid-cols-[auto_minmax(0,1fr)_auto_auto]"
/** The leading track: the grip with the rule's number under it, 32px, on a narrow page; wider, the number beside the grip, 54px.
 * Everything else's ↳ takes the same, so every match box starts in one line. Under a finger the grip takes the space either side
 * of its track too, 44px from the card's edge to the match box. */
export const LEAD = "flex w-8 shrink-0 flex-col items-center justify-center gap-0.5 @min-[52rem]/main:w-13.5 @min-[52rem]/main:flex-row @min-[52rem]/main:gap-0.5"
/** The matches' track: the row's width beside the grip on a narrow page; wider, the column before the Exit. */
export const MATCHES = "col-span-2 @min-[52rem]/main:col-span-1"
/** The Exit and what it does: column 2 on a narrow page (aligned with the match box, after its ↳ in column 1); wider, a column the
 * matches point into with an →. */
export const RIGHT = "flex min-w-0 items-center gap-2 @max-[22rem]/main:col-span-2 @max-[22rem]/main:flex-wrap has-[[data-slot=field-error]]:grid has-[[data-slot=field-error]]:row-span-2 has-[[data-slot=field-error]]:grid-rows-subgrid grid-cols-[minmax(0,1fr)_auto] @min-[52rem]/main:grid-cols-[auto_auto_auto]"
const EXIT_WIDTH = "w-auto @max-[22rem]/main:basis-24 @min-[52rem]/main:w-44 @min-[52rem]/main:flex-none"
/** What the Exit does now: a flag and `66 / 240 ms` on one line, never cut. Switches to fixed `w-28` at `@row/main` (where p95
 * becomes visible) so Exit picker right edges align across every rule at mid-widths as well as wide. */
export const LATENCY = "flex min-w-22 shrink-0 @max-[24rem]/main:min-w-0 items-center justify-end whitespace-nowrap tabular-nums @row/main:w-28"
/** The controls' track, one icon button, which Everything else keeps empty so its Exit lines up. */
export const CONTROLS = "flex w-7 shrink-0 items-center justify-end"
/** What leads the Exit on a narrow page: a ↳ centred in column 1, straight under the grip and rule number. */
export function NarrowExitLead() {
  return (
    <span aria-hidden data-part="exit-lead" className="flex w-8 shrink-0 items-center justify-center @max-[22rem]/main:hidden @min-[52rem]/main:hidden">
      <CornerDownRightIcon className="text-muted-foreground size-3.5 shrink-0" />
    </span>
  )
}
/** What leads the Exit on a wide page: an → from the matches into the Exit column. */
export function ExitLead() {
  return <ArrowRightIcon aria-hidden className="text-muted-foreground/60 hidden size-3.5 shrink-0 @min-[52rem]/main:block" />
}

/** A card: a destination test draws the winning one with the brand's edge and a tint of it, red where its Exit is offline, a
 * shadowed one with a firmer edge, and dims the rest. */
export const CARD = "bg-card text-card-foreground min-w-0 rounded-lg border shadow-[0_1px_2px_rgb(0_0_0_/_0.04)] dark:shadow-none transition-opacity"
export const WON = "border-brand bg-brand-wash"
export const WON_DOWN = "border-destructive bg-destructive-wash"
export const SHADOWED = "border-foreground/30"
/** A card whose Exit can carry nothing now, Offline or No servers: a faint red edge, beside the segment that says so with its mark. */
export const DOWN = "border-destructive/40"
export const DIM = "opacity-45"
/** A held grip's tip, shut while its rule moves so nothing floats over the rules it passes. */
const SHUT = { open: false, onOpenChange: () => {} }
/** The rule a drag holds, lifted over the rest. */
const HELD = "relative z-20 border-foreground/20 bg-card shadow-md dark:shadow-md"
/** How far from its place a held rule is drawn: with the pointer, and never past the first rule or the last, over the search above or
 * Add rule below. dnd-kit adds the page's scroll to a move after its modifiers, so no modifier can bound it. */
function withinRules(y: number, key: string, rules: readonly DraftRule[], rects: ReadonlyMap<UniqueIdentifier, ClientRect>): number {
  const own = rects.get(key), first = rects.get(rules[0]!.key), last = rects.get(rules.at(-1)!.key)
  return own && first && last ? Math.min(Math.max(y, first.top - own.top), last.bottom - own.bottom) : y
}

export type RuleCue = "warn" | "error" | null

/** Matches and Exits share the same draft hint and describe their own error after a blocked Save or Create. */
export function RuleField({ cue, exit, children }: {
  cue: RuleCue; exit?: boolean
  children: (props: { className: string; field?: { "aria-invalid": true; "aria-describedby": string } }) => ReactNode
}) {
  const errorId = useId()
  return (
    <Field className={cn("min-w-0 flex-1 gap-1.5", exit && EXIT_WIDTH, cue === "error" && "row-span-2 grid grid-rows-subgrid items-center")}>
      {children({
        className: cn("w-full", cue === "warn" && "border-warning/60 dark:border-warning/60"),
        field: cue === "error" ? { "aria-invalid": true, "aria-describedby": errorId } : undefined,
      })}
      {cue === "error" && <FieldError id={errorId}>{requiredWords()}</FieldError>}
    </Field>
  )
}

/** What a search draws on a rule: the words to mark, a destination's verdict, whether the rule misses (`dim`), and whether the
 * winning rule's Exit is offline (`down`). */
export type RuleSearch = { readonly words: string; readonly verdict: RuleVerdict | null; readonly dim: boolean; readonly down: boolean }

export function RuleCard({ rule, n, total, rules, lists, still, locked, needsMatch, search, exit, segment, down, pin, editing, onEditing, onChange, onMoveRef, onRemove, onMove }: {
  rule: DraftRule; n: number; total: number; rules: readonly DraftRule[]; lists: readonly MatchSourceView[]
  still: boolean; locked: boolean
  /** The draft can't be saved for want of a match of this rule's. */
  needsMatch: RuleCue
  search: RuleSearch | null
  /** The rule's Exit picker, an ExitMenu. */
  exit: ReactNode
  /** What the Exit does now, a RouteSegment, or what stands in for one. */
  segment: ReactNode
  /** Its Exit can carry nothing now: Offline, or No servers. */
  down: boolean
  pin: Pin | null
  /** Its match popover is open. */
  editing: boolean
  onEditing: (open: boolean) => void
  onChange: (patch: Partial<Pick<DraftRule, "inline" | "refs">>) => void
  onMoveRef?: (ref: SliceRef, fromIndex: number) => void
  onRemove: () => void
  onMove: (by: -1 | 1) => void
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: rule.key, disabled: still, attributes: { roleDescription: t("route.dnd.role") } })
  const { droppableRects } = useDndContext()
  const named = t("slot.ruleN", { n })
  const verdict = search?.verdict ?? null
  const state = verdict?.state ?? null
  const lit: Lit = state === "won" ? "won" : state === "shadowed" ? "shadowed" : null
  /* The entry of the rule's own its popover edits, by its place, while that is what it opened for. */
  const [entry, setEntry] = useState<number | null>(null)
  if (!editing && entry !== null) setEntry(null)
  const row = useRef<HTMLDivElement>(null)
  const removeItem = (item: Item) => {
    if (locked) return
    onChange(withoutItem(rule, item))
    if (entry === null || item.at === null) return
    if (item.at === entry) onEditing(false)
    else if (item.at < entry) setEntry(entry - 1)
  }
  /* A refusal pinned to the rule as a whole, or to an item of it, said under its row too, so it shows with the popover shut. */
  return (
    <li ref={setNodeRef} data-rule={rule.key} data-match={state ?? undefined} data-dragging={isDragging || undefined} aria-label={t("rule.numbered", { n })}
      style={{ transform: CSS.Transform.toString(transform && { x: 0, y: isDragging ? withinRules(transform.y, rule.key, rules, droppableRects) : transform.y, scaleX: 1, scaleY: 1 }), transition }}
      className={cn(CARD, "outline-none", down && DOWN, state === "won" && (search?.down ? WON_DOWN : WON), state === "shadowed" && SHADOWED, search?.dim && DIM, isDragging && HELD)}>
      <div className={RULE_BODY}>
        <div ref={row} className={cn(RULE_ROW, "grid-cols-[auto_minmax(0,1fr)]")}>
          <span className={LEAD}>
            <Tip lines={[{ words: still ? t("rule.numbered", { n }) : t("rule.dragToReorder") }]} held={isDragging ? SHUT : undefined}>
              <Button ref={setActivatorNodeRef} type="button" variant="ghost" size="icon" data-part="drag" {...attributes} {...listeners} aria-label={t("rule.moveRule", { name: named })}
                aria-disabled={still || undefined}
                className={cn("text-muted-foreground size-8 pointer-coarse:size-8 pointer-coarse:after:-left-[5px] pointer-coarse:after:-right-[9px] active:translate-y-0 @min-[52rem]/main:min-h-8", isDragging && "bg-muted text-foreground", still ? "cursor-default opacity-35 hover:bg-transparent" : "cursor-grab touch-none active:cursor-grabbing")}>
                <GripVerticalIcon aria-hidden />
              </Button>
            </Tip>
            <span aria-hidden data-part="n" className="text-muted-foreground w-5 shrink-0 text-center font-mono text-2xs leading-none font-medium tabular-nums">{n}</span>
          </span>
          <Popover open={editing} onOpenChange={(open) => { if (!open || !locked) onEditing(open) }}>
            <MatchBox needs={needsMatch} rule={rule} n={n} lists={lists} words={search?.words ?? ""} verdict={verdict} lit={lit} locked={locked}
              editing={editing} onEditing={onEditing} entry={entry} onEditEntry={(at) => { setEntry(at); onEditing(true) }} onRemoveItem={removeItem} />
            {editing && entry !== null && <EditEntryMenu key={rule.inline[entry]} rule={rule} at={entry} locked={locked} box={row} onChange={onChange} onClose={() => onEditing(false)} />}
            {editing && entry === null && <MatchMenu rule={rule} at={n - 1} rules={rules} lists={lists} locked={locked} words={search?.words ?? ""} verdict={verdict} lit={lit} pin={pin} onChange={onChange} onMoveRef={onMoveRef} />}
          </Popover>
        </div>
        <div className={cn(RULE_ROW, "grid-cols-[auto_minmax(0,1fr)_auto]")}>
          <NarrowExitLead />
          <div className={cn(RIGHT, "flex-1 @min-[52rem]/main:flex-none")}>
            <ExitLead />
            {exit}
            <span className={LATENCY}>{segment}</span>
          </div>
          <span className={CONTROLS}>
            <RemoveButton name={named} part="remove" disabled={locked} onRemove={onRemove} className="hidden @min-[52rem]/main:inline-flex" />
            <RuleActions named={named} locked={locked} first={n === 1} last={n === total} onMove={onMove} onRemove={onRemove} />
          </span>
        </div>
      </div>
      {pin !== null && <FieldError data-slot="rule-refusal" className="px-3 pb-2 text-2xs leading-tight [overflow-wrap:anywhere]">{pin.words}</FieldError>}
    </li>
  )
}

const CHIP_LIT = {
  won: CHIP_BRAND,
  shadowed: "border-foreground/45 bg-background text-foreground shadow-none dark:border-foreground/45 dark:bg-transparent",
} as const
/** An item as its chip draws it: lit, troubled, or plain, a ruleset led by its kind's mark; a text search's words marked; its × taking
 * it out of the rule. A ruleset's name is a link to it on Rulesets, opened there, beside its ×, never around it. A troubled chip
 * leads with its tone's fault mark instead. A ruleset's card, on hover or the keys on its link or ×, names it and says what kind
 * it is and how much it holds, or, troubled, why and what it still holds; its link and × are described by the same words, so the
 * tint is never the only telling. An entry of the rule's own has no page and no card: a press edits it. */
function MatchChip({ item, meta, lit, words, locked, editing, onEdit, onRemove }: {
  item: Item; meta: string | null; lit: Lit; words: string; locked: boolean; editing: boolean; onEdit?: () => void; onRemove: () => void
}) {
  const trouble = lit ? null : item.trouble
  const why = useId()
  const labelRef = useRef<HTMLSpanElement>(null)
  const manual = item.ref === null
  const to = !manual && item.kind !== "gone" ? listAt(item.ref.source) : null
  const mark = trouble ? <FaultIcon tone={trouble.tone} className="size-3" /> : item.kind !== null && <EntityMark kind={rulesetKind(item.kind)} className="size-3" />
  const labelClass = cn("min-w-0 truncate", item.mono && "font-mono tracking-tight")
  /* Delta-only peek: omit repeating the chip's full label unless the chip text actually truncated. */
  const lines = (): Line[] => {
    const el = labelRef.current
    const cut = el !== null && el.scrollWidth > el.clientWidth + 1
    const detail: Line = trouble
      ? { words: troubleSaid(trouble), drawn: <span className={TONE_TEXT[trouble.tone]}>{troubleSaid(trouble)}</span> }
      : { words: meta ?? "", drawn: <span className="text-muted-foreground">{meta}</span> }
    return cut
      ? [{ words: item.label, drawn: <span className={cn(item.mono && "font-mono")}>{item.label}</span> }, detail]
      : [detail]
  }
  const body = to ? (
    <Link to={to} state={{ inApp: true }} data-part="open-ruleset" aria-label={t("rule.openInRulesets", { label: item.label })} aria-describedby={trouble ? why : undefined}
      className="group/link focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 inline-flex min-w-0 items-center gap-1 self-stretch rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-inset">
      {mark}
      <span ref={labelRef} className={labelClass}>
        <LinkWords className="decoration-current/25 underline-offset-[3px]"><Found text={item.label} query={words} /></LinkWords>
      </span>
    </Link>
  ) : (
    <span className="inline-flex min-w-0 items-center gap-1">
      {mark}
      <span ref={labelRef} className={labelClass}><Found text={item.label} query={words} /></span>
    </span>
  )
  return (
    <Chip label={item.label} manual={manual} locked={locked} editing={editing} onEdit={onEdit} onRemove={onRemove} describedBy={trouble ? why : undefined} data-at={item.at ?? undefined}
      data-lit={lit ?? undefined} data-trouble={trouble?.tone} className={lit ? CHIP_LIT[lit] : trouble ? TONE_CHIP[trouble.tone] : undefined}>
      {manual ? body : <Tip lines={lines}>{body}</Tip>}
      {trouble && <span id={why} className="sr-only">{troubleSaid(trouble)}</span>}
    </Chip>
  )
}

/** A troubled chip's reason, and what the rule still matches of its last snapshot: "Removed from bundle · using cached snapshot (14 domains)". */
const troubleSaid = (trouble: NonNullable<Item["trouble"]>) => (trouble.count === null ? trouble.reason : t("rule.cachedSnapshot", { reason: trouble.reason, count: trouble.count }))

/** The rule's matches: every chip wrapping freely (lit and troubled first, each with its ×), and a full-height `+` button pinned
 * to the right edge that stretches as the box grows. Clicking empty space in the well also opens the match popover, an entry's chip
 * opens it on that entry, while `+` remains the keyboard and assistive trigger. */
function MatchBox({ rule, n, lists, words, verdict, lit, locked, needs, editing, onEditing, entry, onEditEntry, onRemoveItem }: {
  rule: DraftRule; n: number; lists: readonly MatchSourceView[]; words: string; verdict: RuleVerdict | null; lit: Lit; locked: boolean
  /** The draft waits for a match here. */
  needs: RuleCue
  editing: boolean; onEditing: (open: boolean) => void
  /** The entry of the rule's own being edited, by its place. */
  entry: number | null; onEditEntry: (at: number) => void
  onRemoveItem: (item: Item) => void
}) {
  const q = words.trim().toLowerCase()
  const items = itemsOf(rule, lists).map((item) => ({ item, meta: item.ref && refKindCount(item.ref, lists), lit: litOf(item, verdict, lit), found: q !== "" && item.label.toLowerCase().includes(q) }))
  const rank = ({ item, lit, found }: (typeof items)[number]) => (lit || found ? 0 : item.trouble ? 1 : 2)
  const sorted = items.toSorted((a, b) => rank(a) - rank(b))
  return (
    <RuleField cue={needs}>{(props) => (
      <ChipBox {...props} slot="match-box" needs={needs !== null} locked={locked} open={editing} onOpenChange={onEditing}
        empty={t("rule.addPlaceholder")} context={t("rule.numbered", { n })} label={t("rule.addMatchTo", { n })} add={t("rule.addMatch")}>
        {sorted.map(({ item, meta, lit }) => (
          <MatchChip key={item.key} item={item} meta={meta} lit={lit} words={words} locked={locked} editing={item.at !== null && item.at === entry}
            onEdit={item.ref === null ? () => onEditEntry(item.at) : undefined} onRemove={() => onRemoveItem(item)} />
        ))}
      </ChipBox>
    )}</RuleField>
  )
}

/** A phone's one press for a rule's own actions, so moving one never needs a drag. What an item does waits for the menu to close, so
 * the focus it then moves to is not taken back by the menu on its way out. */
function RuleActions({ named, locked, first, last, onMove, onRemove }: {
  named: string; locked: boolean; first: boolean; last: boolean; onMove: (by: -1 | 1) => void; onRemove: () => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const chosen = useRef<"up" | "down" | "remove" | null>(null)
  const afterClose = (e: Event) => {
    const was = chosen.current
    chosen.current = null
    if (was === null) return
    e.preventDefault()
    if (was === "remove") onRemove()
    else {
      onMove(was === "up" ? -1 : 1)
      requestAnimationFrame(() => { if (trigger.current) focusBack(trigger.current, { preventScroll: true }) })
    }
  }
  return (
    <DropdownMenu>
      <Tip lines={[{ words: t("commit.more") }]}>
        <DropdownMenuTrigger asChild>
          <Button ref={trigger} type="button" data-part="actions" variant="ghost" size="icon" className="@min-[52rem]/main:hidden" aria-label={t("commit.moreFor", { name: named })}>
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" onCloseAutoFocus={afterClose}>
        <DropdownMenuItem disabled={locked || first} onSelect={() => { chosen.current = "up" }}><ChevronUpIcon />{t("rule.moveUp")}</DropdownMenuItem>
        <DropdownMenuItem disabled={locked || last} onSelect={() => { chosen.current = "down" }}><ChevronDownIcon />{t("rule.moveDown")}</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" disabled={locked} onSelect={() => { chosen.current = "remove" }}><Trash2Icon />{t("commit.remove")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
