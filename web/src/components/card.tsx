/* Facts and their cards: what a word, a mark or a control says past itself, and the words that move the page.
 *
 * Slots: `Fact` [words | mark | box] opening a card of lines; `CutFact` words that open a card only while they are cut; `Tip` a card
 * on a control with its own action; `OptionFact` a fact in a list's option; `ActionCard` a click/tap trigger whose card holds lines and an optional fix; `Dotted` the words of a click
 * card's trigger, as a count whose card says what it leaves out; `Rows` a card's named lines outside a card; `TextLink` words that
 * move the page, their underline `LinkWords`; `ExternalLink` a link out of the app, [words · ↗] or a mark alone.
 * Variant predicate: how a card opens (`Opens`: fact, button, option); `cue`, how a fact is drawn at rest; `level`, a card
 * beside its trigger on a phone too. Cards keep at least 16px clear at the edges of the screen.
 * Worst-case fit: a card is 20rem wide at most and the screen less 2rem, its words wrapping anywhere; a fact's, a link's and an
 * action card's hit area is 44px tall under a finger (`tap`). */
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactElement, type ReactNode } from "react"
import { ExternalLinkIcon } from "lucide-react"
import { Popover as P, Slot } from "radix-ui"
import { useAnchor } from "@/components/ui/floating"
import { focusBack, focusCameBack } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** How a card opens. A fact that does nothing else opens on hover, keyboard focus, click and tap, and clicking/tapping it again,
 * clicking elsewhere or Esc closes it. A button keeps its click, tap and mobile long-press for its own action/OS menu, opening its
 * card on hover or keyboard focus and closing it as soon as the button is pressed. A fact in a list's option, which takes no focus,
 * opens on a mouse's rest, or on the highlight's where its list asks (`OptionFact`): a press or tap on it picks the option and closes
 * its card, held by its list so one option's card is open at a time. */
type Opens = "fact" | "button" | "option"

/** One line of a card: its words, and how it is drawn when that is more than its words, as a legend's marks are. A line with a
 * `name` is a row: a muted name and a plain value, and the card lines its values up in one column, 12px after the names. A name
 * drawn otherwise, as a skipped entry's is, says so in `nameDrawn`. A row's `mark` stands in a 12px place before its name, and
 * where one row has a mark every row keeps the place, so the names line up. */
export type Line = { words: string; drawn?: ReactNode; name?: string; nameDrawn?: ReactNode; mark?: ReactNode }

/** A mark in the 12px place a row or a chart's key keeps before its name, so the names line up with a mark or without one. */
export const MarkSlot = ({ children }: { children?: ReactNode }) => <span aria-hidden className="inline-flex w-3 shrink-0 justify-center">{children}</span>

/** A row's two cells in its grid: the place for a mark where its rows have marks, the muted name, then the plain value. */
function Row({ line, marked }: { line: Line; marked: boolean }) {
  return (
    <span data-slot="row" className="contents">
      <span className={cn("flex items-center gap-1.5 self-start", line.nameDrawn === undefined && "text-muted-foreground")}>{marked && <MarkSlot>{line.mark}</MarkSlot>}{line.nameDrawn ?? line.name}</span>
      <span>{line.drawn ?? line.words}</span>
    </span>
  )
}

const ROWS = "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 tabular-nums"

/** Rows outside a card's lines, as a popover that holds a control draws them: the same grid a card puts its named lines in. */
export function Rows({ lines, className }: { lines: readonly Line[]; className?: string }) {
  const marked = lines.some((l) => l.mark !== undefined)
  return <div data-slot="rows" className={cn(ROWS, "gap-y-1 text-left", className)}>{lines.map((line, i) => <Row key={i} line={line} marked={marked} />)}</div>
}

/** Where a card opens beside what it describes. On a phone there is no beside, so every card opens under it, unless it opens above. */
export type Side = "left" | "right" | "bottom" | "top"
/** Which edge of its trigger a card lines up with: under it, centred unless it says; beside it, its top. */
export type Align = "start" | "center" | "end"

const PHONE_INSET = 16

/** A card's popover parts share a scope of their own, so a card can stand on a control that is another popover's trigger, as a
 * slot's server line is, and the control still opens its own popover. */
const useCardScope = P.createPopoverScope()
type CardScope = ReturnType<typeof useCardScope>

/** A menu whose facts' cards open beside it, and every kind of open menu the page's own cards stay shut under. */
const MENU = "[data-slot=popover-content]"
const OPEN_MENUS = `${MENU}[data-state=open], [data-slot=dropdown-menu-content][data-state=open], [data-slot=select-content][data-state=open]`
/** The gap between a card and what it opens from. */
const CARD_GAP = 4
/** The least width a card opens to the right in. */
const ROOM = 240

type Measurable = { getBoundingClientRect: () => DOMRect }
type Place = { side?: Side; align?: Align; style?: CSSProperties; anchor?: { current: Measurable } }

/** Where a card to the right of a fact opens: level with the fact and no wider than the room there, so it never turns back over the
 * fact's own label, and outside the menu that holds the fact, never over its rows. Without that room it opens under the fact, in a
 * menu against its right edge, clear of the names on the left. */
function toTheRight(trigger: Element | null, wide: boolean): Place {
  if (!trigger) return { side: "right" }
  const menu = trigger.closest(MENU)
  const room = Math.floor(document.documentElement.clientWidth - PHONE_INSET - CARD_GAP - (menu ?? trigger).getBoundingClientRect().right)
  if (!wide || room < ROOM) return menu ? { side: "bottom", align: "end" } : { side: "bottom" }
  const style = { maxWidth: `min(20rem, ${room}px)` }
  if (!menu) return { side: "right", style }
  const at: Measurable & { contextElement: Element } = {
    contextElement: trigger,
    getBoundingClientRect: () => {
      const { x, y, height } = trigger.getBoundingClientRect()
      return new DOMRect(x, y, menu.getBoundingClientRect().right - x, height)
    },
  }
  return { side: "right", align: "start", style, anchor: { current: at } }
}

/** A card, mounted only while it is open, beside its trigger and not around it: a trigger at rest costs no popover, and is the same
 * element, its focus with it, whether its card is open or not. `anchor` is the part of the trigger it stands by, when not the whole. */
function OpenCard({ trigger, anchor = trigger, onOpenChange, hover = false, side, level = false, ...content }: { trigger: { current: Element | null }; anchor?: { current: Element | null }; onOpenChange: (open: boolean) => void; hover?: boolean } & Omit<ComponentProps<typeof CardContent>, "scope" | "style">) {
  const scope = useCardScope(undefined)
  const wide = useWide()
  useAnchor(trigger, true, () => onOpenChange(false), hover)
  /* Measured once an opening: what it stands by stays still while it is open. A `level` card keeps its side at any width. */
  const [{ anchor: at = anchor, ...place }] = useState<Place>(() => (side === "right" && !level ? toTheRight(trigger.current, wide) : { side }))
  return (
    <P.Root {...scope} open onOpenChange={onOpenChange}>
      <P.Anchor {...scope} virtualRef={at as { current: Measurable }} />
      <CardContent scope={scope} updatePositionStrategy={hover ? "optimized" : "always"} level={level} {...content} {...place} />
    </P.Root>
  )
}

/** Whether the screen is wide: one query and one listener for the whole page, however many cards read it, made by the first. */
const WIDE = "(min-width: 768px)"
let wide: MediaQueryList | null = null
let wideNow = false
const wideReaders = new Set<() => void>()
function watchWide() {
  if (wide) return
  wide = window.matchMedia(WIDE)
  const read = () => { wideNow = wide?.matches === true }
  read()
  wide.addEventListener("change", () => {
    read()
    for (const reader of wideReaders) reader()
  })
}
const subscribeWide = (reader: () => void) => {
  wideReaders.add(reader)
  return () => { wideReaders.delete(reader) }
}
const useWide = () => useSyncExternalStore(subscribeWide, () => { watchWide(); return wideNow })

const HOVER_OPEN_MS = 300
const HOVER_CLOSE_MS = 150
const WARM_MS = 300

type OpenedBy = "hover" | "click" | "focus"
type ActiveCard = { id: string; by: OpenedBy; close: () => void }
let activeCard: ActiveCard | null = null
let warmUntil = 0

/** Warm while a hover card is open or within `WARM_MS` of one closing on leave, so moving across adjacent triggers switches at 0ms. */
const isWarm = () => activeCard?.by === "hover" || Date.now() < warmUntil

function activateCard(id: string, by: OpenedBy, close: () => void) {
  if (activeCard && activeCard.id !== id) activeCard.close()
  activeCard = { id, by, close }
  if (by === "hover") warmUntil = Date.now() + WARM_MS
}

function deactivateCard(id: string, keepWarm: boolean) {
  if (activeCard?.id === id) activeCard = null
  warmUntil = keepWarm ? Date.now() + WARM_MS : 0
}

/** Closes whichever hover/focus card is open now, e.g. when a click popover opens. */
export function closeActiveCard() {
  const current = activeCard
  activeCard = null
  warmUntil = 0
  current?.close()
}

/** The press on a card's trigger: none, or a pointer's from pointerdown until click/blur/cancel, so a press's focus isn't taken for the keyboard's. */
type Press = { kind: "none" } | { kind: "down"; by: string }
const NO_PRESS: Press = { kind: "none" }

/** Whether a card is open, when its owner holds it rather than the card. */
export type Held = { open: boolean; onOpenChange: (open: boolean) => void }

function useCard(opens: Opens, held?: Held) {
  const id = useId()
  const [openedBy, setBy] = useState<OpenedBy | null>(null)
  if (held && !held.open && openedBy !== null) setBy(null)
  const open = held?.open ?? openedBy !== null
  const setOpenRef = useRef(held?.onOpenChange)
  const openRef = useRef(open)
  const byRef = useRef<OpenedBy | null>(open ? openedBy : null)
  useLayoutEffect(() => {
    setOpenRef.current = held?.onOpenChange
    openRef.current = open
    byRef.current = open ? openedBy : null
  })
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const hovering = useRef(false)
  const suppressed = useRef(false)
  const press = useRef<Press>(NO_PRESS)
  const clearTimer = () => {
    clearTimeout(timer.current)
    timer.current = undefined
  }
  const forceClose = () => {
    clearTimer()
    openRef.current = false
    byRef.current = null
    setBy(null)
    setOpenRef.current?.(false)
  }
  const commitOpen = (next: boolean, by: OpenedBy, keepWarm = false) => {
    clearTimer()
    openRef.current = next
    byRef.current = next ? by : null
    if (next) activateCard(id, by, forceClose)
    else deactivateCard(id, keepWarm)
    setBy(next ? by : null)
    setOpenRef.current?.(next)
  }
  const trigger = useRef<Element | null>(null)
  const card = useRef<HTMLDivElement>(null)
  const focuses = opens === "fact" || opens === "button"
  useEffect(() => {
    if (open && activeCard?.id !== id) activateCard(id, "focus", forceClose)
  }, [id, open])
  useEffect(() => () => {
    clearTimer()
    if (activeCard?.id === id) activeCard = null
  }, [id])
  const enter = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return
    hovering.current = true
    clearTimer()
    if (suppressed.current) return
    /* Under an open menu only the menu's own cards open: the last in the page is the one on top. */
    const menu = [...document.querySelectorAll(OPEN_MENUS)].at(-1)
    if (menu && !menu.contains(e.currentTarget as Node)) return
    if (openRef.current) {
      if (activeCard?.id === id && activeCard.by === "hover") warmUntil = Date.now() + WARM_MS
      return
    }
    if (isWarm()) {
      commitOpen(true, "hover")
      return
    }
    timer.current = setTimeout(() => {
      timer.current = undefined
      commitOpen(true, "hover")
    }, HOVER_OPEN_MS)
  }
  const leave = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return
    hovering.current = false
    suppressed.current = false
    clearTimer()
    if (!openRef.current || byRef.current !== "hover") return
    timer.current = setTimeout(() => {
      timer.current = undefined
      commitOpen(false, "hover", true)
    }, HOVER_CLOSE_MS)
  }
  const hover = { onPointerEnter: enter, onPointerLeave: leave }
  const onOpenChange = (on: boolean) => {
    if (on) {
      commitOpen(true, "focus")
    } else {
      if (hovering.current) suppressed.current = true
      if (card.current?.contains(document.activeElement) && trigger.current instanceof HTMLElement) focusBack(trigger.current, { preventScroll: true })
      commitOpen(false, "click", false)
    }
  }
  const triggerProps = {
    ref: (el: Element | null) => { trigger.current = el },
    // Scrolling or a live reorder can send pointerenter to a new row under a stationary mouse.
    onPointerMove: (e: PointerEvent) => { if (!hovering.current || (opens === "option" && !openRef.current)) enter(e) },
    onPointerLeave: leave,
    onPointerDown: (e: PointerEvent) => {
      press.current = { kind: "down", by: e.pointerType }
      clearTimer()
      if (opens === "button" || opens === "option") {
        if (e.pointerType === "mouse") suppressed.current = true
        if (openRef.current) commitOpen(false, "click", false)
      }
    },
    onPointerCancel: () => {
      press.current = NO_PRESS
      clearTimer()
    },
    /* The keys coming back from a dialog or menu that closed aren't the reader reaching it, so its card stays shut. */
    onFocus: (e: FocusEvent) => { if (!focusCameBack(e.currentTarget) && focuses && press.current.kind === "none") commitOpen(true, "focus") },
    /* A press in its card, as one that selects its words, takes the focus there and leaves it open. */
    onBlur: (e: FocusEvent) => {
      press.current = NO_PRESS
      if (focuses && openRef.current && !card.current?.contains(e.relatedTarget as Node | null)) commitOpen(false, "focus", false)
    },
    onClick: () => {
      const was = press.current
      press.current = NO_PRESS
      const by = was.kind === "none" ? null : was.by
      if (opens === "option") {
        if (openRef.current) commitOpen(false, "click", false)
        return
      }
      if (opens !== "fact") return
      const next = !openRef.current
      if (by === "mouse") suppressed.current = !next
      commitOpen(next, "click", false)
    },
  }
  const contentProps = {
    ref: card,
    hover: openedBy === "hover" || opens === "option",
    /* A card the mouse opened by passing never takes the press meant for what is under it, nor does an option's, however it opened.
     * One opened by a press or the keys does, so its words can be selected and scrolled. */
    through: openedBy === "hover" || opens === "option",
    ...hover,
    /* A chart is read by its trigger's keys, so a press inside its card keeps focus where it is: off the plot it returns the chart
     * to its week. */
    onPointerDown: (e: PointerEvent) => { if (e.currentTarget.querySelector("[data-slot=chart]")) e.preventDefault() },
    onOpenAutoFocus: (e: Event) => e.preventDefault(),
    onCloseAutoFocus: (e: Event) => e.preventDefault(),
    /* A tap or click on the trigger toggles it, so it mustn't also count as a press elsewhere. */
    onInteractOutside: (e: Event) => { if (trigger.current?.contains(e.target as Node)) e.preventDefault() },
  }
  return { id, open, onOpenChange, trigger, triggerProps, contentProps }
}

/** A card's lines, each in its own row and in the text's colour, the widest fitting the screen and wrapping. Named lines are rows,
 * their names in one muted column and their values in the next. A click card (dialog) is read by a screen reader; a hover/focus
 * card holding only words is not, since its trigger says them, and is a tooltip, so no focus is held in it. */
function CardContent({ scope, lines, side = "bottom", align, level = false, through = false, dialog, className, style, children, ...props }: { scope: CardScope; lines: readonly Line[]; side?: Side; align?: Align; level?: boolean; through?: boolean; dialog?: boolean; children?: ReactNode } & Omit<ComponentProps<typeof P.Content>, "side" | "align">) {
  const beside = useWide() || level
  const named = lines.some((l) => l.name !== undefined)
  const marked = lines.some((l) => l.mark !== undefined)
  const isDialog = dialog ?? Boolean(children)
  return (
    <P.Portal {...scope}>
      <P.Content {...scope} side={side === "top" ? "top" : beside ? side : "bottom"} align={align ?? (side === "bottom" || side === "top" || !beside ? "center" : "start")} sideOffset={CARD_GAP} collisionPadding={PHONE_INSET} aria-hidden={isDialog ? undefined : true}
        role={isDialog && !props["aria-hidden"] ? "dialog" : "tooltip"} data-through={through || undefined} style={through ? { ...style, pointerEvents: "none" } : style}
        className={cn("bg-popover text-popover-foreground border-border ring-foreground/10 dark:ring-foreground/20 data-open:animate-in data-open:fade-in-0 z-50 flex max-h-(--radix-popover-content-available-height) max-w-[min(20rem,calc(100vw-2rem),var(--radix-popover-content-available-width,20rem))] overflow-y-auto overscroll-contain flex-col gap-1 rounded-lg border p-2.5 text-xs/relaxed wrap-anywhere shadow-md ring-1 outline-hidden",
          named && ROWS, className)}
        {...props}>
        {lines.map((line, i) => line.name !== undefined
          ? <Row key={i} line={line} marked={marked} />
          : <span key={i} className={cn(named && "col-span-2")}>{line.drawn ?? line.words}</span>)}
        {children && <span className={cn(named && "col-span-2", "flex flex-col gap-2")}>{children}</span>}
      </P.Content>
    </P.Portal>
  )
}

export type Lines = readonly Line[] | (() => readonly Line[])
const resolveLines = (lines: Lines): readonly Line[] => (typeof lines === "function" ? lines() : lines)

/** A card's lines as one text, each a sentence of its own. */
const spoken = (lines: readonly Line[]) => lines.map((l) => (l.name === undefined ? l.words : `${l.name} ${l.words}`))
  .map((said, i) => (i === lines.length - 1 || /[.?!…]$/.test(said) ? said : `${said}.`)).join(" ")

/** The ground under the pointer on a bare control or a fact, as a ghost button's: a veil of the ink in either theme, so on a row tinted
 * green or red it deepens the tint rather than covering it in grey. */
export const HOVER_GROUND = "hover:bg-foreground/[0.06]"

/** How a fact says it opens a card: bare at rest, on `HOVER_GROUND` under the pointer. Words' and a mark's ground stands out past
 * their own inset, so they stay where the column's other words are: words to both sides, their ink going to the foreground, and a
 * mark, as Stability's bars, to its right, so it ends where the column's words do. A box, a fact that is its own sized box as an icon
 * mark is, takes the ground on itself. */
const FACT_CUE = {
  words: `-mx-1.5 rounded-md px-1.5 py-0.5 transition-colors ${HOVER_GROUND} hover:text-foreground`,
  mark: `-mr-1.5 rounded-md px-1.5 py-0.5 transition-colors ${HOVER_GROUND}`,
  box: `rounded-md transition-colors ${HOVER_GROUND} hover:text-foreground`,
} as const

/** A card's few facts: names over values in three equal columns, and with less room a row each, the values in one column beside the
 * names, or under them on the narrowest phones. Cards that share it line up at every width. */
export const FACT_GRID = "-mx-1.5 grid max-w-4xl grid-cols-[minmax(4rem,max-content)_minmax(0,1fr)] gap-x-3 gap-y-1 @max-[22rem]/main:grid-cols-1 @max-[22rem]/main:gap-y-2 @row/main:grid-cols-3 @row/main:gap-x-1"
/** One of its facts: the name, then the value. */
export const FACT_CELL = "col-span-full grid min-h-7 min-w-0 grid-cols-subgrid content-center items-baseline gap-y-0.5 px-1.5 pointer-coarse:min-h-tap @row/main:col-span-1 @row/main:flex @row/main:flex-col @row/main:items-stretch @row/main:justify-center"

/** A fact in a line of facts whose card says more. It does nothing else, so a click or tap toggles its card, and it is a stop for
 * the keyboard in reading order, unless `tabIndex` takes it out, as a header that repeats down a menu is. Its tap area is 28px tall,
 * 44px under a finger. Each child is its own row, so a run of words and elements goes in one element. `cue` says what it is drawn as
 * at rest (`FACT_CUE`). `asChild` draws it as the one control it holds.
 *
 * A screen reader hears its words, or `label` in their place, as a mark needs, then its card's lines. `heard` is all it hears, where
 * one sentence says the fact and its lines. */
export function Fact({ lines, className, label, heard, side, align, level, through = true, held, onKeyDown, disabled, tabIndex, cue = "words", asChild = false, children }: {
  lines: Lines; className?: string; label?: string; heard?: string; side?: Side; align?: Align
  /** Whether the pointer goes through its card while hover holds it open. False for a card that is itself pointed at, as a chart's is. */
  through?: boolean
  /** Its owner holds whether it is open, as the week's does, which forgets its place when it closes. */
  held?: Held
  onKeyDown?: (e: KeyboardEvent) => void
  /** Its card stands beside it on a phone too, as on a wide screen, for a fact at a line's start whose card would cover what is under it. */
  level?: boolean
  /** A control that can't act now, whose card says why: it stays a stop, so the card opens as any fact's does. */
  disabled?: boolean
  tabIndex?: number
  cue?: keyof typeof FACT_CUE
  asChild?: boolean
  children: ReactNode
}) {
  const { id, open, onOpenChange, trigger, triggerProps, contentProps } = useCard("fact", held)
  /* A name in place of a control's words leaves no room for the lines in them, and a control that is another's has none to give, so
   * there they are its description, drawn nowhere. */
  const about = heard === undefined && (label !== undefined || asChild) ? <span id={id} hidden>{spoken(resolveLines(lines))}</span> : null
  const own = { "aria-label": heard ?? label, "aria-describedby": about ? id : undefined, "aria-disabled": disabled || undefined, tabIndex, onKeyDown, ...triggerProps }
  return (
    <>
      {asChild ? <><Slot.Root className={className} {...own}>{children}</Slot.Root>{about}</> : (
        <button type="button" {...own} className={cn("flex min-h-7 flex-col items-stretch rounded-md text-left outline-none focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 tap", FACT_CUE[cue], className)}>
          {children}
          {about ?? (heard === undefined && <span className="sr-only">. {spoken(resolveLines(lines))}</span>)}
        </button>
      )}
      {open && <OpenCard trigger={trigger} onOpenChange={onOpenChange} lines={resolveLines(lines)} side={side} align={align} level={level} {...contentProps} through={through && contentProps.through} />}
    </>
  )
}

/** Whether the words in the box its ref is on are cut. */
export function useCut() {
  const [cut, setCut] = useState(false)
  const watch = useRef<ResizeObserver>(null)
  /* Measured as it is drawn too, since new words may take the same box. */
  const measure = (el: HTMLElement | null) => {
    watch.current?.disconnect()
    if (!el) return
    watch.current = new ResizeObserver(() => setCut(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1))
    watch.current.observe(el)
  }
  return [cut, measure] as const
}

/** Words in a line that may cut them: plain while they fit, and while they are cut a fact whose card holds them whole, so no card
 * repeats what is in sight. `clamp` is how they are cut. */
export function CutFact({ words, clamp = "truncate", side, align, className }: { words: string; clamp?: string; side?: Side; align?: Align; className?: string }) {
  const [cut, measure] = useCut()
  const text = <span ref={measure} className={cn("min-w-0", clamp)}>{words}</span>
  return cut
    ? <Fact lines={[{ words }]} heard={words} side={side} align={align} className={cn("min-h-6 min-w-0 flex-row items-center py-0", className)}>{text}</Fact>
    : <span className={cn("flex min-w-0 items-center", className)}>{text}</span>
}

/** A card on a control that has its own action: a button's longer name, or what its action will do. Opens on hover or keyboard
 * focus and closes as soon as the control is pressed; touch taps act directly and touch long-press stays native. Its owner can hold
 * whether it is open. `level` places its card as it places a fact's (`Fact`), and `anchor` is its icon, where the control is larger
 * than it looks. */
export function Tip({ lines, held, side, align, level, anchor, children }: {
  lines: Lines; held?: Held; side?: Side; align?: Align; level?: boolean; anchor?: { current: Element | null }
  children: ReactElement
}) {
  const { open, onOpenChange, trigger, triggerProps, contentProps } = useCard("button", held)
  const at = { trigger, anchor, onOpenChange, side, align, level, ...contentProps }
  return (
    <>
      <Slot.Root {...triggerProps}>{children}</Slot.Root>
      {open && <OpenCard {...at} lines={resolveLines(lines)} />}
    </>
  )
}

/** An option card's state, held by its list, and the list's close: the Esc that shuts an open card shuts its list too, as it does
 * with none open, since the card is the top layer and takes the key. */
export type OptionHeld = Held & { onEscape: () => void }

/** A fact in a list's option, whose press or tap picks the option and whose card a mouse's rest opens, and the keys' while the list
 * says their highlight is on it (`highlighted`). The list holds whether its card is open, so only one option's card is open at a
 * time. */
export function OptionFact({ lines, className, side, highlighted = false, children, onEscape, ...held }: { lines: Lines; className?: string; side?: Side; highlighted?: boolean; children: ReactNode } & OptionHeld) {
  const { open, onOpenChange, trigger, triggerProps, contentProps } = useCard("option", held)
  const show = useEffectEvent((on: boolean) => { if (on !== open) onOpenChange(on) })
  /* After a rest as long as the mouse's: a held arrow passes by, and the scroll that brings the option into view closes no card. */
  useEffect(() => {
    if (!highlighted) return
    const rest = setTimeout(() => show(true), HOVER_OPEN_MS)
    return () => {
      clearTimeout(rest)
      show(false)
    }
  }, [highlighted])
  return (
    <>
      <span {...triggerProps} className={className}>{children}</span>
      {open && <OpenCard trigger={trigger} onOpenChange={onOpenChange} lines={resolveLines(lines)} side={side} {...contentProps} onEscapeKeyDown={onEscape} />}
    </>
  )
}

/** A click/tap card that holds lines and an optional action, closed by a second click/tap, a click elsewhere or Esc, or by a press
 * of a link or of a control marked `data-close` in it. Never peeks on hover. A card of one line with an action holds its action at
 * that line's end; a card of several keeps it under them. A screen reader hears it by its trigger's label. Closed, it gives the
 * focus back to its trigger only while nothing else has taken it. */
export function ActionCard({ lines, label, slot, className, cardClassName, side, action, disabled, children }: {
  lines: readonly Line[]; label: string
  /** The trigger's `data-slot`, as a button group reads its buttons by. */
  slot?: string
  className?: string
  /** The open card's own classes, as a card of wide rows takes a wider cap. */
  cardClassName?: string
  side?: Side; action?: ReactNode
  /** A control that can't act now, whose card says why and holds the fix: it still opens its card. */
  disabled?: boolean
  children: ReactNode
}) {
  const [open, setOpenState] = useState(false)
  const setOpen = (on: boolean) => {
    if (on) closeActiveCard()
    setOpenState(on)
  }
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  /* A press or a focus outside the card, which closes it and keeps its own focus. */
  const left = useRef(false)
  const only = action !== undefined && lines.length === 1 ? lines[0] : null
  return (
    <>
      <button ref={trigger} type="button" data-slot={slot} aria-label={label} aria-disabled={disabled || undefined} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} data-state={open ? "open" : "closed"} onClick={() => setOpen(!open)}
        onPointerEnter={(e) => { if (e.pointerType === "mouse") closeActiveCard() }}
        className={cn("tap flex min-h-7 rounded-md outline-none focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80", className)}>{children}</button>
      {/* A link leaves for what it opens, so the card goes with it, as the top bar's stays on every page, and so does a press that ends
        * what the card is of. */}
      {open && (
        <OpenCard trigger={trigger} onOpenChange={setOpen} lines={only ? [] : lines} side={side} dialog id={id} className={cardClassName} aria-label={label} onClick={(e) => { if (e.target instanceof Element && e.target.closest("a, [data-close]")) { if (e.target.closest("a")) left.current = true; setOpen(false) } }}
          onInteractOutside={(e) => {
            left.current = true
            /* A press on the trigger toggles the card, so it mustn't also count as a press elsewhere. */
            if (e.target instanceof Node && trigger.current?.contains(e.target)) e.preventDefault()
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            if (!left.current && (document.activeElement === null || document.activeElement === document.body)) trigger.current?.focus({ preventScroll: true })
            left.current = false
          }}>
          {only ? <span className="flex items-center gap-2">{only.name === undefined ? <span className="min-w-0 flex-1">{only.drawn ?? only.words}</span> : <Rows lines={lines} className="min-w-0 flex-1" />}{action}</span> : action}
        </OpenCard>
      )}
    </>
  )
}

/** A link of words alone: in ink, 24px tall at least, 28px under a finger with a 44px hit area, its focus ring its own. A button that moves something
 * on the page, as a list's source moves the inspector; with `asChild` the router's `Link` it holds. Its words underline in
 * `LinkWords`, so a mark or a muted word beside them in it stays plain. */
export function TextLink({ asChild = false, className, ...props }: ComponentProps<"button"> & { asChild?: boolean }) {
  const own = { "data-slot": "text-link", className: cn("group/link tap text-foreground inline-flex min-h-6 pointer-coarse:min-h-7 min-w-0 items-center rounded-sm text-left outline-none focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80", className), ...props }
  return asChild ? <Slot.Root {...own} /> : <button type="button" {...own} />
}

/** A link out of the app, the app's one: it opens in a new tab with no referrer, and is heard so. With words, its words then the
 * external mark, muted, at their end, the mark heard as "(opens in new tab)" after them; without, a mark alone, `icon` or the
 * external mark, `label` its accessible name (wrap icon-only links in `Tip` for hover labels, never native `title`). A `Button` or
 * a menu's item draws it with `asChild`, which sizes its marks. */
export function ExternalLink({ href, label, icon, children, ...props }: Omit<ComponentProps<"a">, "href" | "target" | "rel" | "title" | "aria-label"> & { href: string; label?: string; icon?: ReactNode }) {
  return (
    <a {...props} href={href} target="_blank" rel="noreferrer" aria-label={label === undefined ? undefined : t("card.opensInNewTabLabel", { label })}>
      {children === undefined ? icon ?? <ExternalLinkIcon aria-hidden /> : (
        <>
          {children}
          {label === undefined
            ? <ExternalLinkIcon role="img" aria-label={t("card.opensInNewTab")} data-slot="external-mark" className="text-muted-foreground ml-auto" />
            : <ExternalLinkIcon aria-hidden data-slot="external-mark" className="text-muted-foreground ml-auto" />}
        </>
      )}
    </a>
  )
}

/** A text link's words, underlined faintly at rest and in full ink under the pointer. Uses `currentColor` so muted, warning, and
 * foreground links all follow the same solid-underline navigation grammar. */
export const LinkWords = ({ ref, className, children }: Pick<ComponentProps<"span">, "ref" | "className" | "children">) =>
  <span ref={ref} className={cn("decoration-current/40 group-hover/link:decoration-current underline underline-offset-2 [text-decoration-skip-ink:auto]", className)}>{children}</span>

/** Words underlined in dots, in a click card's trigger: a count whose card says what it leaves out, as skipped lines, or a trouble
 * whose card holds its fix. */
export const Dotted = ({ children }: { children: ReactNode }) =>
  <span data-slot="dotted" className="decoration-muted-foreground/65 underline decoration-dotted underline-offset-4">{children}</span>
