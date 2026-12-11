/* A route's rule as one card (R1): one row, never opened or closed, its matches a box that opens the rule's match popover. Everything
 * else is a card of the same row, its Exit where every rule's is.
 *
 * Slots: [grip] [n] [match box: every chip wrapping freely, each with its ×, then full-height `+` on the right opening the popover] |
 * [→ Exit, 176px] [what its Exit does now, 112px] [× on a wide page, ⋯ on a phone]. On a phone the matches take the row's width,
 * and the Exit and what it does a line of their own under them, after a ↳, with the ⋯ at its end: what reads first takes the keys
 * first. A chip is the name of a ref or an entry, a troubled one led by its tone's fault mark whose card says why; lit by a
 * destination test, the brand's edge or a firmer one.
 * Variant predicate: a search draws `dim` (it misses), a verdict's `won` (the brand's edge) or `shadowed` (a firmer edge), `down`
 * where the winning Exit is offline; a rule whose own Exit can carry nothing now (`down`) keeps a faint red edge at rest; `still` while the grip moves nothing; `locked` while the route's Save is out;
 * `needsMatch` while the draft can't be saved for want of this rule's match, an amber solid edge on its empty match box. Held by a
 * drag, a rule lifts on a firmer neutral edge with a shadow, its grip lit, and the others stay as they are.
 * Worst-case fit: every chip shows in full, matched ones and troubled ones first; long names cut with an ellipsis, never the Exit or
 * what it does. */
import { useId, useLayoutEffect, useRef, type ComponentProps, type ReactNode, type Ref } from "react"
import { Link } from "react-router"
import { useSortable } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, CornerDownRightIcon, EllipsisIcon, GripVerticalIcon, ListPlusIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { FieldError } from "@/components/ui/field"
import { Popover, PopoverAnchor, PopoverTrigger } from "@/components/ui/popover"
import { LinkWords, Tip, type Line } from "@/components/card"
import { RemoveButton } from "@/components/delete-dialog"
import { EntityMark, rulesetKind } from "@/components/entity"
import { FaultIcon, TONE_CHIP, TONE_TEXT } from "@/components/status"
import { itemsOf, type DraftRule, type Item, type RuleVerdict } from "@/components/route-draft"
import { Found, litOf, MatchMenu, withoutItem, type Lit, type Pin } from "@/components/rule-input"
import { focusBack } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { refKindCount } from "@/lib/lists"
import type { MatchSourceView, SliceRef } from "@/lib/schema"
import { listAt } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** A rule card's layout: narrow (`< 52rem` of `@container/main`) two stacked flex rows so WebKit never caches a stale CSS-grid row
 * height when wrapping chips and `MatchBox` never cramps below ~345px; wide (`@min-[52rem]/main`) one horizontal flex row via
 * `@min-[52rem]/main:contents` on each wrapper, matching `HEADER`. */
const RULE_BODY = "flex min-h-11 flex-col gap-y-2.5 py-1.5 pr-2 pl-1 @min-[52rem]/main:flex-row @min-[52rem]/main:items-center @min-[52rem]/main:gap-x-2"
const RULE_ROW = "flex min-w-0 items-center gap-x-2 @min-[52rem]/main:contents"
/** Everything else's grid (no wrapping chips): aligns its columns identically with `RULE_BODY` at every width. */
export const HEADER = "grid min-h-11 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2.5 py-1.5 pr-2 pl-1 @min-[52rem]/main:grid-cols-[auto_minmax(0,1fr)_auto_auto]"
/** The leading track: the grip with the rule's number under it, 32px, on a narrow page; wider, the number beside the grip, 54px.
 * Everything else's ↳ takes the same, so every match box starts in one line. */
export const LEAD = "flex w-8 shrink-0 flex-col items-center justify-center gap-0.5 @min-[52rem]/main:w-13.5 @min-[52rem]/main:flex-row @min-[52rem]/main:gap-0.5"
/** The matches' track: the row's width beside the grip on a narrow page; wider, the column before the Exit. */
export const MATCHES = "col-span-2 @min-[52rem]/main:col-span-1"
/** The Exit and what it does: column 2 on a narrow page (aligned with the match box, after its ↳ in column 1); wider, a column the
 * matches point into with an →. */
export const RIGHT = "flex min-w-0 items-center gap-2"
export const EXIT_WIDTH = "min-w-0 flex-1 @min-[52rem]/main:w-44 @min-[52rem]/main:flex-none"
/** What the Exit does now: a flag and `66 / 240 ms` on one line, never cut. Switches to fixed `w-28` at `@row/main` (where p95
 * becomes visible) so Exit picker right edges align across every rule at mid-widths as well as wide. */
export const LATENCY = "flex min-w-22 shrink-0 items-center justify-end whitespace-nowrap tabular-nums @row/main:w-28"
/** The controls' track, one icon button, which Everything else keeps empty so its Exit lines up. */
export const CONTROLS = "flex w-7 shrink-0 items-center justify-end"
/** What leads the Exit on a narrow page: a ↳ centred in column 1, straight under the grip and rule number. */
export function NarrowExitLead() {
  return (
    <span aria-hidden data-part="exit-lead" className="flex w-8 shrink-0 items-center justify-center @min-[52rem]/main:hidden">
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
/** An empty match box the draft waits for: the solid warning edge its unset Exit and every other incomplete control wear. */
const NEEDS = "border-warning/60 dark:border-warning/60"

/** What a search draws on a rule: the words to mark, a destination's verdict, whether the rule misses (`dim`), and whether the
 * winning rule's Exit is offline (`down`). */
export type RuleSearch = { readonly words: string; readonly verdict: RuleVerdict | null; readonly dim: boolean; readonly down: boolean }

export function RuleCard({ rule, n, total, rules, lists, still, locked, needsMatch, search, exit, segment, down, pin, editing, onEditing, onChange, onMoveRef, onRemove, onMove }: {
  rule: DraftRule; n: number; total: number; rules: readonly DraftRule[]; lists: readonly MatchSourceView[]
  still: boolean; locked: boolean
  /** The draft can't be saved for want of a match of this rule's. */
  needsMatch: boolean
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
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: rule.key, disabled: still })
  const named = t("slot.ruleN", { n })
  const verdict = search?.verdict ?? null
  const state = verdict?.state ?? null
  const lit: Lit = state === "won" ? "won" : state === "shadowed" ? "shadowed" : null
  /* A refusal pinned to the rule as a whole, or to an item of it, said under its row too, so it shows with the popover shut. */
  return (
    <li ref={setNodeRef} data-rule={rule.key} data-match={state ?? undefined} data-dragging={isDragging || undefined} aria-label={t("rule.numbered", { n })}
      style={{ transform: CSS.Transform.toString(transform ? { ...transform, x: 0, scaleX: 1, scaleY: 1 } : null), transition }}
      className={cn(CARD, "outline-none", down && DOWN, state === "won" && (search?.down ? WON_DOWN : WON), state === "shadowed" && SHADOWED, search?.dim && DIM, isDragging && HELD)}>
      <div className={RULE_BODY}>
        <div className={RULE_ROW}>
          <span className={LEAD}>
            <Tip lines={[{ words: still ? t("rule.numbered", { n }) : t("rule.dragToReorder") }]} held={isDragging ? SHUT : undefined}>
              <Button ref={setActivatorNodeRef} type="button" variant="ghost" size="icon" data-part="drag" {...attributes} {...listeners} aria-label={t("rule.moveRule", { name: named })}
                aria-disabled={still || undefined}
                className={cn("text-muted-foreground tap-none size-8 pointer-coarse:size-8 active:translate-y-0 @min-[52rem]/main:min-h-10", isDragging && "bg-muted text-foreground", still ? "cursor-default opacity-35 hover:bg-transparent" : "cursor-grab touch-none active:cursor-grabbing")}>
                <GripVerticalIcon aria-hidden />
              </Button>
            </Tip>
            <span aria-hidden data-part="n" className="text-muted-foreground w-5 shrink-0 text-center font-mono text-2xs leading-none pointer-coarse:text-xs font-medium tabular-nums">{n}</span>
          </span>
          <Popover open={editing} onOpenChange={(open) => { if (!open || !locked) onEditing(open) }}>
            <PopoverAnchor asChild>
              <MatchBox className="min-w-0 flex-1" needs={needsMatch} rule={rule} n={n} lists={lists} words={search?.words ?? ""} verdict={verdict} lit={lit} locked={locked}
                editing={editing} onEditing={onEditing}
                onRemoveItem={(item) => { if (!locked) onChange(withoutItem(rule, item)) }} />
            </PopoverAnchor>
            {editing && <MatchMenu rule={rule} at={n - 1} rules={rules} lists={lists} locked={locked} words={search?.words ?? ""} verdict={verdict} lit={lit} pin={pin} onChange={onChange} onMoveRef={onMoveRef} />}
          </Popover>
        </div>
        <div className={RULE_ROW}>
          <NarrowExitLead />
          <div className={cn(RIGHT, "flex-1 @min-[52rem]/main:flex-none")}>
            <ExitLead />
            <div className={EXIT_WIDTH}>{exit}</div>
            <span className={LATENCY}>{segment}</span>
          </div>
          <span className={CONTROLS}>
            <RemoveButton name={named} part="remove" disabled={locked} onRemove={onRemove} className="hidden @min-[52rem]/main:inline-flex" />
            <RuleActions named={named} locked={locked} first={n === 1} last={n === total} onEdit={() => onEditing(true)} onMove={onMove} onRemove={onRemove} />
          </span>
        </div>
      </div>
      {pin !== null && <FieldError data-slot="rule-refusal" className="px-3 pb-2 text-2xs pointer-coarse:text-xs leading-tight [overflow-wrap:anywhere]">{pin.words}</FieldError>}
    </li>
  )
}

/** Chips and their × remove button: 24px tall on a pointer, 30px under a finger (holding a 24px × inset 3px from every border, with an
 * expanded hit area), capped at 18rem wide. In a light theme a chip is a white pill raised in the box's grey well; in a dark one, a muted fill. A lit or
 * troubled chip mixes its tint into the page's ground, so its words keep their contrast in either theme. */
const CHIP = "inline-flex h-6 max-w-[min(100%,18rem)] min-w-0 shrink-0 cursor-default items-center gap-1 rounded-[5px] border border-border/80 bg-background shadow-[0_1px_1px_rgb(0_0_0_/_0.04)] pl-2 pr-0.5 text-2xs pointer-coarse:text-xs font-medium pointer-coarse:h-7.5 dark:border-transparent dark:bg-muted dark:shadow-none"
/** Manual literal domain/CIDR chips: recessed dashed outline token pill, visually distinct from elevated linked ruleset chips. */
const CHIP_MANUAL = "border-dashed border-foreground/22 bg-transparent shadow-none dark:border-foreground/25 dark:bg-transparent"
const CHIP_LIT = {
  won: "border-brand bg-brand-tint text-foreground shadow-none dark:border-brand dark:bg-brand/12",
  shadowed: "border-foreground/45 bg-background text-foreground shadow-none dark:border-foreground/45 dark:bg-transparent",
} as const
const REMOVE = "relative inline-flex size-[18px] shrink-0 items-center justify-center rounded-[3px] transition-colors after:absolute after:-inset-1 after:content-[''] pointer-coarse:size-6"
const CHIPS = "flex w-full min-w-0 flex-wrap gap-1.5"

/** An item as its chip draws it: lit, troubled, or plain, a ruleset led by its kind's mark; a text search's words marked; its × taking
 * it out of the rule. A ruleset's name is a link to it on Rulesets, opened there, beside its ×, never around it. A troubled chip
 * leads with its tone's fault mark instead. A ruleset's card, on hover or the keys on its link or ×, names it and says what kind
 * it is and how much it holds, or, troubled, why and what it still holds; its link and × are described by the same words, so the
 * tint is never the only telling. An entry of the rule's own has no page and no card: its title is its whole. */
function Chip({ item, meta, lit, words, locked, onRemove }: { item: Item; meta: string | null; lit: Lit; words: string; locked: boolean; onRemove: () => void }) {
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
      className="group/link focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 inline-flex min-w-0 items-center gap-1 self-stretch rounded-[3px] outline-none focus-visible:ring-2 focus-visible:ring-inset">
      {mark}
      <span ref={labelRef} className={labelClass}>
        <LinkWords className="decoration-current/25 underline-offset-[3px]"><Found text={item.label} query={words} /></LinkWords>
      </span>
    </Link>
  ) : (
    <span className="inline-flex min-w-0 items-center gap-1" title={manual ? item.label : undefined}>
      {mark}
      <span ref={labelRef} className={labelClass}><Found text={item.label} query={words} /></span>
    </span>
  )
  const removeButton = (
    <button type="button" data-part="remove-match" aria-label={t("rule.removeMatch", { label: item.label })} aria-describedby={trouble ? why : undefined} disabled={locked} onClick={onRemove}
      className={cn(REMOVE,
        trouble ? "text-current/70 hover:bg-current/15 hover:text-current" : "text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
        "focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50")}>
      <XIcon aria-hidden className="size-3 pointer-coarse:size-3.5" />
    </button>
  )
  return (
    <span data-chip data-manual={manual || undefined} data-lit={lit ?? undefined} data-trouble={trouble?.tone}
      className={cn(CHIP, lit ? CHIP_LIT[lit] : trouble ? TONE_CHIP[trouble.tone] : manual && CHIP_MANUAL)}>
      {manual ? body : <Tip lines={lines}>{body}</Tip>}
      {trouble && <span id={why} className="sr-only">{troubleSaid(trouble)}</span>}
      {trouble ? removeButton : <Tip lines={[{ words: t("commit.remove") }]}>{removeButton}</Tip>}
    </span>
  )
}

/** A troubled chip's reason, and what the rule still matches of its last snapshot: "Removed from bundle · using cached snapshot (14 domains)". */
const troubleSaid = (trouble: NonNullable<Item["trouble"]>) => (trouble.count === null ? trouble.reason : t("rule.cachedSnapshot", { reason: trouble.reason, count: trouble.count }))

/** The rule's matches: every chip wrapping freely (lit and troubled first, each with its ×), and a full-height `+` button pinned
 * to the right edge that stretches as the box grows. Clicking empty space in the well also opens the match popover (clicking a
 * chip does not), while `+` remains the keyboard and assistive trigger. */
function MatchBox({ rule, n, lists, words, verdict, lit, locked, needs, editing, onEditing, onRemoveItem, ref, className, ...anchor }: {
  rule: DraftRule; n: number; lists: readonly MatchSourceView[]; words: string; verdict: RuleVerdict | null; lit: Lit; locked: boolean
  /** The draft waits for a match here. */
  needs: boolean
  editing: boolean; onEditing: (open: boolean) => void
  onRemoveItem: (item: Item) => void
  ref?: Ref<HTMLDivElement>
} & ComponentProps<"div">) {
  const q = words.trim().toLowerCase()
  const items = itemsOf(rule, lists).map((item) => ({ item, meta: item.ref && refKindCount(item.ref, lists), lit: litOf(item, verdict, lit), found: q !== "" && item.label.toLowerCase().includes(q) }))
  const rank = ({ item, lit, found }: (typeof items)[number]) => (lit || found ? 0 : item.trouble ? 1 : 2)
  const sorted = items.toSorted((a, b) => rank(a) - rank(b))
  const root = useRef<HTMLDivElement | null>(null)
  const chips = useRef<HTMLDivElement>(null)
  /* Remember whether the popover was already open on pointerdown so clicking empty space closes it cleanly instead of reopening. */
  const openOnDown = useRef(false)
  const inEmptyWell = (target: EventTarget | null) => target instanceof Element && target.closest("[data-chip]") === null
  /* A removed chip's × had the keys: the × now in its place takes them, else the one before it, else the box's `+` button. */
  const refocus = useRef<number | null>(null)
  useLayoutEffect(() => {
    const was = refocus.current
    if (was === null) return
    refocus.current = null
    const removes = [...(chips.current?.querySelectorAll<HTMLElement>("[data-part=remove-match]") ?? [])]
    const to = removes[Math.min(was, removes.length - 1)] ?? root.current?.querySelector<HTMLElement>("[data-part=matches]")
    to?.focus({ preventScroll: true })
  })
  const remove = (item: Item, place: number) => {
    if (locked) return
    if (chips.current?.contains(document.activeElement)) refocus.current = place
    onRemoveItem(item)
  }
  return (
    <div ref={(el) => { root.current = el; if (typeof ref === "function") ref(el); else if (ref) ref.current = el }} {...anchor} data-slot="match-box" data-needs={needs || undefined}
      className={cn("bg-foreground/[0.045] border-transparent hover:bg-foreground/[0.06] focus-within:border-ring/60 dark:bg-background/50 dark:border-border dark:hover:bg-background/50 dark:focus-within:border-ring/60 flex min-h-10 pointer-coarse:min-h-11 w-full min-w-0 items-stretch overflow-hidden rounded-md border transition-colors", needs && NEEDS, className)}>
      {sorted.length === 0 ? (
        <PopoverTrigger asChild>
          <button type="button" data-part="matches" aria-label={t("rule.matchesOf", { n })} aria-disabled={locked || undefined}
            className="tap-none text-muted-foreground hover:bg-foreground/[0.04] dark:hover:bg-muted/40 hover:text-foreground focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 flex w-full min-w-0 items-center justify-between gap-2 pl-2.5 pr-2.5 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset aria-disabled:cursor-default">
            <span className="truncate">{t("rule.addPlaceholder")}</span>
            <PlusIcon aria-hidden className="size-3.5 shrink-0" />
          </button>
        </PopoverTrigger>
      ) : (
        <>
          <div data-slot="match-well"
            onPointerDown={() => { openOnDown.current = editing }}
            onClick={(e) => {
              const wasOpen = openOnDown.current
              openOnDown.current = false
              if (locked || wasOpen || !inEmptyWell(e.target) || window.getSelection()?.toString()) return
              onEditing(true)
            }}
            className={cn("flex min-w-0 flex-1 items-center px-1.5 py-1.5", !locked && "cursor-text")}>
            <div ref={chips} data-slot="chips" className={CHIPS}>
              {sorted.map(({ item, meta, lit }, place) => <Chip key={item.key} item={item} meta={meta} lit={lit} words={words} locked={locked} onRemove={() => remove(item, place)} />)}
            </div>
          </div>
          <Tip lines={[{ words: t("rule.addMatch") }]}>
            <PopoverTrigger asChild>
              <button type="button" data-part="matches" aria-label={t("rule.addMatchTo", { n })}
                aria-disabled={locked || undefined}
                className="tap-none border-foreground/[0.08] text-muted-foreground hover:bg-foreground/[0.06] dark:border-border/60 dark:hover:bg-muted/80 hover:text-foreground focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 flex w-8 shrink-0 items-center justify-center self-stretch border-l transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset aria-disabled:cursor-default pointer-coarse:w-10">
                <PlusIcon aria-hidden className="size-4" />
              </button>
            </PopoverTrigger>
          </Tip>
        </>
      )}
    </div>
  )
}

/** A phone's one press for a rule's own actions, so moving one never needs a drag. What an item does waits for the menu to close, so
 * the focus it then moves to is not taken back by the menu on its way out. */
function RuleActions({ named, locked, first, last, onEdit, onMove, onRemove }: {
  named: string; locked: boolean; first: boolean; last: boolean; onEdit: () => void; onMove: (by: -1 | 1) => void; onRemove: () => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const chosen = useRef<"edit" | "up" | "down" | "remove" | null>(null)
  const afterClose = (e: Event) => {
    const was = chosen.current
    chosen.current = null
    if (was === null) return
    e.preventDefault()
    if (was === "edit") onEdit()
    else if (was === "remove") onRemove()
    else {
      onMove(was === "up" ? -1 : 1)
      requestAnimationFrame(() => { if (trigger.current) focusBack(trigger.current, { preventScroll: true }) })
    }
  }
  return (
    <DropdownMenu>
      <Tip lines={[{ words: t("commit.more") }]}>
        <DropdownMenuTrigger asChild>
          <Button ref={trigger} type="button" data-part="actions" variant="ghost" size="icon" className="@min-[52rem]/main:hidden" aria-label={t("rule.moreFor", { name: named })}>
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" onCloseAutoFocus={afterClose}>
        <DropdownMenuItem disabled={locked} onSelect={() => { chosen.current = "edit" }}><ListPlusIcon />{t("rule.editMatches")}</DropdownMenuItem>
        <DropdownMenuItem disabled={locked || first} onSelect={() => { chosen.current = "up" }}><ChevronUpIcon />{t("rule.moveUp")}</DropdownMenuItem>
        <DropdownMenuItem disabled={locked || last} onSelect={() => { chosen.current = "down" }}><ChevronDownIcon />{t("rule.moveDown")}</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" disabled={locked} onSelect={() => { chosen.current = "remove" }}><Trash2Icon />{t("commit.remove")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
