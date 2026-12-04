/* Facts and their cards: what a word, a mark or a control says past itself, and the words that move the page.
 *
 * Slots: `Fact` [words | mark | box] opening a card of lines; `Tip` a card on a control with its own action; `OptionFact` a fact in
 * a list's option; `ActionCard` a trigger whose card holds one fix, its lines peeking on hover with `peek`; `Dotted` a count in a fact or an action card's trigger whose card
 * says what it leaves out; `Rows` a card's named lines outside a card; `TextLink` words
 * that move the page, their underline `LinkWords`.
 * Variant predicate: how a card opens (`Opens`: fact, button, hover, option); `cue`, how a fact is drawn at rest; `level`, a card
 * beside its trigger on a phone too. On a phone every other card opens under its trigger, 16px in from the screen's edge.
 * Worst-case fit: a card is 20rem wide at most and the screen less 2rem, its words wrapping anywhere; a fact's, a link's and an
 * action card's hit area is 44px tall under a finger (`tap`). */
import { cloneElement, useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentProps, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactElement, type ReactNode } from "react"
import { Popover as P, Slot } from "radix-ui"
import { focusCameBack } from "@/lib/focus"
import { cn } from "@/lib/utils"

/** How a card opens. A fact that does nothing else opens on hover, keyboard focus and a tap, and a second tap, a tap elsewhere or
 * Esc closes it. A button keeps its click and tap for its action, and opens its card on hover, keyboard focus or a long press. A
 * mark opens on hover alone, since what it says is in words beside it. A fact in a list's option, which takes no focus and whose
 * click picks the option, opens on hover and on a tap, which then doesn't pick, and its list holds whether it is open, so that
 * the list shows one option's card at a time and opens the highlighted option's for the keyboard. */
type Opens = "fact" | "button" | "hover" | "option"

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
/** Which edge of what it describes a card lines up with on a wide screen: under it, centred unless it says; beside it, its top. */
export type Align = "start" | "center" | "end"

/** On a phone a card stands under its trigger, 16px in from the edge of the screen the trigger is nearer, whatever its place in its
 * row: anchored there with no width, a card opening from it is pushed back in by the 16px it keeps from the edge. */
const PHONE_INSET = 16
const underOnPhone = (trigger: Element): DOMRect => {
  const t = trigger.getBoundingClientRect()
  const screen = document.documentElement.clientWidth
  return new DOMRect(t.x + t.width / 2 < screen / 2 ? PHONE_INSET : screen - PHONE_INSET, t.y, 0, t.height)
}

/** A card's popover parts share a scope of their own, so a card can stand on a control that is another popover's trigger, as a
 * slot's server line is, and the control still opens its own popover. */
const useCardScope = P.createPopoverScope()
type CardScope = ReturnType<typeof useCardScope>

/** A card, mounted only while it is open, beside its trigger and not around it: a trigger at rest costs no popover, and is the same
 * element, its focus with it, whether its card is open or not. The anchor is its trigger, and on a phone the screen's width at the
 * trigger's line. */
function OpenCard({ trigger, onOpenChange, ...content }: { trigger: { current: Element | null }; onOpenChange: (open: boolean) => void } & Omit<ComponentProps<typeof CardContent>, "scope">) {
  const scope = useCardScope(undefined)
  const isWide = useWide()
  const measured = isWide || content.level ? trigger as { current: Element } : { current: { getBoundingClientRect: () => (trigger.current ? underOnPhone(trigger.current) : new DOMRect()) } }
  return (
    <P.Root {...scope} open onOpenChange={onOpenChange}>
      <P.Anchor {...scope} virtualRef={measured} />
      <CardContent scope={scope} {...content} />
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
const LONG_PRESS_MS = 500

/** The press on a card's trigger: none; a pointer's, from its pointerdown until its click, or the blur after a press with none,
 * since a tap's focus and click can come frames after its pointerup; or a pointer's held long enough to open a button's card, whose
 * click then isn't the button's. A new press, a cancelled one or a click ends what came before; a blur ends a press, not a hold. */
type Press = { kind: "none" } | { kind: "down"; by: string } | { kind: "held"; by: string }

/** What the card's one timer will do: open it once a mouse has rested on the trigger or the card, close it once the mouse has
 * left them, or hold a press that lasts as a long press. A new one replaces what was due. */
type Due = "open" | "close" | "hold" | null
const DUE_MS = { open: HOVER_OPEN_MS, close: HOVER_CLOSE_MS, hold: LONG_PRESS_MS } as const

/** The pointer on a card: its press, and what is due. A mouse's enter and leave set what is due and restart its time, so a mouse
 * still moving over an option opens nothing; a long press's down does the same. `fire` is the time running out. */
type Pointer = { press: Press; due: Due }
type PointerStep = { type: "enter" } | { type: "leave" } | { type: "down"; by: string; long: boolean } | { type: "up" } | { type: "fire" } | { type: "cancel" } | { type: "blur" } | { type: "end" }

const NO_PRESS: Press = { kind: "none" }
const RESTING: Pointer = { press: NO_PRESS, due: null }

function moved({ press, due }: Pointer, e: PointerStep): Pointer {
  switch (e.type) {
    case "enter": return { press, due: "open" }
    case "leave": return { press, due: "close" }
    case "down": return { press: { kind: "down", by: e.by }, due: e.long ? "hold" : due }
    case "up": return press.kind === "held" ? { press, due } : { press, due: null }
    case "fire": return { press: due === "hold" && press.kind === "down" ? { kind: "held", by: press.by } : press, due: null }
    case "cancel": return RESTING
    case "blur": return { press: press.kind === "held" ? press : NO_PRESS, due }
    case "end": return { press: NO_PRESS, due }
  }
}

/** The steps that start what they make due over again. */
const restarts = (e: PointerStep) => e.type === "enter" || e.type === "leave" || (e.type === "down" && e.long)

/** Whether a card is open, when its owner holds it rather than the card. */
export type Held = { open: boolean; onOpenChange: (open: boolean) => void }

function useCard(opens: Opens, held?: Held) {
  const [own, setOwn] = useState(false)
  const open = held?.open ?? own
  const setOpen = held?.onOpenChange ?? setOwn
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  /** The pointer on the card, so a press's focus and click aren't taken for the keyboard's. */
  const pointer = useRef<Pointer>(RESTING)
  const step = (e: PointerStep) => {
    const was = pointer.current.due
    pointer.current = moved(pointer.current, e)
    const { due } = pointer.current
    if (due === was && !restarts(e)) return
    clearTimeout(timer.current)
    if (due) timer.current = setTimeout(() => { step({ type: "fire" }); setOpen(due !== "close") }, DUE_MS[due])
  }
  const trigger = useRef<Element | null>(null)
  const focuses = opens === "fact" || opens === "button"
  useEffect(() => () => clearTimeout(timer.current), [])
  const enter = (e: PointerEvent) => { if (e.pointerType === "mouse") step({ type: "enter" }) }
  const hover = {
    onPointerEnter: enter,
    onPointerLeave: (e: PointerEvent) => { if (e.pointerType === "mouse") step({ type: "leave" }) },
  }
  const triggerProps = {
    ref: (el: Element | null) => { trigger.current = el },
    ...hover,
    /* A key scrolls an option's list under a mouse at rest, which enters cells without the user moving it, so only a move opens. */
    ...(opens === "option" && { onPointerEnter: undefined, onPointerMove: (e: PointerEvent) => { if (!open) enter(e) } }),
    onPointerDown: (e: PointerEvent) => step({ type: "down", by: e.pointerType, long: opens === "button" && e.pointerType !== "mouse" }),
    onPointerUp: () => { if (opens === "button") step({ type: "up" }) },
    onPointerCancel: () => step({ type: "cancel" }),
    onContextMenu: (e: MouseEvent) => { if (opens === "button" && (pointer.current.press.kind === "none" || pointer.current.press.by !== "mouse")) e.preventDefault() },
    /* The keys coming back from a dialog or menu that closed aren't the reader reaching it, so its card stays shut. */
    onFocus: (e: FocusEvent) => { if (!focusCameBack(e.currentTarget) && focuses && pointer.current.press.kind === "none") setOpen(true) },
    onBlur: () => {
      step({ type: "blur" })
      if (focuses) setOpen(false)
    },
    /** A long press opened the card, so the click that ends it isn't the button's. */
    onClick: (e: MouseEvent, action?: (e: MouseEvent) => void) => {
      const was = pointer.current.press
      step({ type: "end" })
      if (was.kind === "held") {
        e.preventDefault()
        return
      }
      const by = was.kind === "none" ? null : was.by
      action?.(e)
      if (opens === "option" && by !== "mouse") {
        e.stopPropagation()
        setOpen(!open)
      }
      if (opens !== "fact") return
      if (by === "mouse") setOpen(true)
      else setOpen(!open)
    },
  }
  const contentProps = {
    ...hover,
    /* A card closes when its trigger loses focus, so a press inside one that holds a chart keeps focus where it is: off the plot
     * it returns the chart to its week, and the card stays. */
    onPointerDown: (e: PointerEvent) => { if (e.currentTarget.querySelector("[data-slot=chart]")) e.preventDefault() },
    onOpenAutoFocus: (e: Event) => e.preventDefault(),
    onCloseAutoFocus: (e: Event) => e.preventDefault(),
    /* A tap on the trigger toggles it, so it mustn't also count as a tap elsewhere. */
    onInteractOutside: (e: Event) => { if (trigger.current?.contains(e.target as Node)) e.preventDefault() },
  }
  return { open, setOpen, trigger, triggerProps, contentProps }
}

/** A card's lines, each in its own row and in the text's colour, the widest fitting the screen and wrapping. Named lines are rows,
 * their names in one muted column and their values in the next. A card that holds a control is read by a screen reader, a dialog;
 * one that holds only words is not, since its trigger says them, and is a tooltip, so no focus is held in it. */
function CardContent({ scope, lines, side = "bottom", align, level = false, className, children, ...props }: { scope: CardScope; lines: readonly Line[]; side?: Side; align?: Align; level?: boolean; children?: ReactNode } & Omit<ComponentProps<typeof P.Content>, "side" | "align">) {
  const beside = useWide() || level
  const named = lines.some((l) => l.name !== undefined)
  const marked = lines.some((l) => l.mark !== undefined)
  return (
    <P.Portal {...scope}>
      <P.Content {...scope} side={side === "top" ? "top" : beside ? side : "bottom"} align={beside ? (align ?? (side === "bottom" || side === "top" ? "center" : "start")) : side === "top" ? (align ?? "start") : "start"} sideOffset={4} collisionPadding={PHONE_INSET} aria-hidden={children ? undefined : true}
        role={children && !props["aria-hidden"] ? "dialog" : "tooltip"}
        className={cn("bg-popover text-popover-foreground border-border ring-foreground/10 dark:ring-foreground/20 data-open:animate-in z-50 flex max-w-[min(20rem,calc(100vw-2rem))] flex-col gap-1 rounded-lg border p-2.5 text-xs/relaxed pointer-coarse:text-sm/relaxed wrap-anywhere shadow-md ring-1 outline-hidden",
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

const spoken = (lines: readonly Line[]) => lines.map((l) => (l.name === undefined ? l.words : `${l.name} ${l.words}`)).join(". ")

/** How a fact says it opens a card: bare at rest, on the muted ground under the pointer. Words' and a mark's ground stands out past
 * their own inset, so they stay where the column's other words are: words to both sides, their ink going to the foreground, and a
 * mark, as Stability's bars, to its right, so it ends where the column's words do. A box, a fact that is its own sized box as an icon
 * mark is, takes the ground on itself. */
const FACT_CUE = {
  words: "-mx-1.5 rounded-md px-1.5 py-0.5 transition-colors hover:bg-muted dark:hover:bg-muted/50 hover:text-foreground",
  mark: "-mr-1.5 rounded-md px-1.5 py-0.5 transition-colors hover:bg-muted dark:hover:bg-muted/50",
  box: "rounded-md transition-colors hover:bg-muted dark:hover:bg-muted/50 hover:text-foreground",
} as const

/** A fact in a line of facts whose card says more. It does nothing else, so a tap opens its card, and it is a stop for the keyboard
 * in reading order, unless `tabIndex` takes it out, as a header that repeats down a menu is. A screen reader hears its words and its
 * card's lines. Its tap area is 28px tall, 44px under a finger. Each child is its own row, so a run of words and elements goes in one element. `cue` says
 * what it is drawn as at rest (`FACT_CUE`). `asChild` draws it as the one control it holds, as a chip's word is drawn, named by
 * `label`. */
export function Fact({ lines, className, label, side, align, level, held, onKeyDown, disabled, tabIndex, cue = "words", asChild = false, children }: {
  lines: Lines; className?: string; label?: string; side?: Side; align?: Align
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
  const { open, setOpen, trigger, triggerProps, contentProps } = useCard("fact", held)
  const own = { "aria-label": label, "aria-disabled": disabled || undefined, tabIndex, onKeyDown, ...triggerProps }
  return (
    <>
      {asChild ? <Slot.Root className={className} {...own}>{children}</Slot.Root> : (
        <button type="button" {...own} className={cn("flex min-h-7 flex-col items-stretch rounded-md text-left outline-none focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 tap", FACT_CUE[cue], className)}>
          {children}
          {!label && <span className="sr-only">. {spoken(resolveLines(lines))}</span>}
        </button>
      )}
      {open && <OpenCard trigger={trigger} onOpenChange={setOpen} lines={resolveLines(lines)} side={side} align={align} level={level} {...contentProps} />}
    </>
  )
}

/** A card on a control that has its own action: a button's longer name, or what its action will do. Its owner can hold whether it
 * is open, and draw more than lines in it, as a server name's week does: `card` is given what draws the card around its content, and
 * says itself when it stands. That content sets its own width, and the card is as wide as it and no wider than the screen less
 * 32px. `level` places its card as it places a fact's (`Fact`). */
export function Tip({ lines, opens = "button", held, side, level, card, children }: {
  lines: Lines; opens?: "button" | "hover"; held?: Held; side?: Side; level?: boolean; card?: (draw: (content: ReactNode) => ReactNode) => ReactNode
  children: ReactElement<{ onClick?: (e: MouseEvent) => void }>
}) {
  const { open, setOpen, trigger, triggerProps, contentProps } = useCard(opens, held)
  const action = children.props.onClick
  const at = { trigger, onOpenChange: setOpen, side, level, ...contentProps }
  return (
    <>
      <Slot.Root {...triggerProps} onClick={(e: MouseEvent) => triggerProps.onClick(e, action)}>{cloneElement(children, { onClick: undefined })}</Slot.Root>
      {card ? card((content) => <OpenCard {...at} lines={resolveLines(lines)} aria-hidden className="max-w-[calc(100vw-2rem)]">{content}</OpenCard>) : open && <OpenCard {...at} lines={resolveLines(lines)} />}
    </>
  )
}

/** A fact in a list's option, whose click picks the option. The list holds whether its card is open, since the keyboard's
 * highlight, not focus, opens it, and only one option's card is open at a time. */
export function OptionFact({ lines, className, side, children, ...held }: { lines: Lines; className?: string; side?: Side; children: ReactNode } & Held) {
  const { open, setOpen, trigger, triggerProps, contentProps } = useCard("option", held)
  return (
    <>
      <span {...triggerProps} className={className}>{children}</span>
      {open && <OpenCard trigger={trigger} onOpenChange={setOpen} lines={resolveLines(lines)} side={side} {...contentProps} />}
    </>
  )
}

/** A card that holds an action, opened by a click on what it describes, and closed by a second click, a click elsewhere or Esc, or
 * by a press of a link or of a control marked `data-close` in it. A card of one line holds its action at that line's end; a card of
 * several keeps it under them. A screen reader hears it by its trigger's label. Closed, it gives the focus back to its trigger only
 * while nothing else has taken it. With `peek`, a mouse resting on the trigger shows its lines alone, and a click pins them with the
 * action; the peek never stands over the card. */
export function ActionCard({ lines, label, title, slot, className, side, action, disabled, peek = false, children }: {
  lines: readonly Line[]; label: string; title?: string
  /** The trigger's `data-slot`, as a button group reads its buttons by. */
  slot?: string
  className?: string; side?: Side; action: ReactNode
  /** A control that can't act now, whose card says why and holds the fix: it still opens its card. */
  disabled?: boolean
  peek?: boolean
  children: ReactNode
}) {
  const [open, setOpenState] = useState(false)
  const peeked = useCard("hover")
  const setOpen = (on: boolean) => { setOpenState(on); peeked.setOpen(false) }
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  /* A press or a focus outside the card, which closes it and keeps its own focus. */
  const left = useRef(false)
  const only = lines.length === 1 ? lines[0] : null
  return (
    <>
      <button ref={trigger} type="button" data-slot={slot} title={title} aria-label={label} aria-disabled={disabled || undefined} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} data-state={open ? "open" : "closed"} onClick={() => setOpen(!open)}
        onPointerEnter={peek ? peeked.triggerProps.onPointerEnter : undefined} onPointerLeave={peek ? peeked.triggerProps.onPointerLeave : undefined}
        className={cn("tap flex min-h-7 rounded-md outline-none focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80", className)}>{children}</button>
      {peek && peeked.open && !open && <OpenCard trigger={trigger} onOpenChange={peeked.setOpen} lines={lines} side={side} {...peeked.contentProps} />}
      {/* A link leaves for what it opens, so the card goes with it, as the top bar's stays on every page, and so does a press that ends
        * what the card is of. */}
      {open && (
        <OpenCard trigger={trigger} onOpenChange={setOpen} lines={only ? [] : lines} side={side} id={id} aria-label={label} onClick={(e) => { if (e.target instanceof Element && e.target.closest("a, [data-close]")) { if (e.target.closest("a")) left.current = true; setOpen(false) } }}
          onInteractOutside={(e) => {
            left.current = true
            /* A press on the trigger toggles the card, so it mustn't also count as a press elsewhere. */
            if (e.target instanceof Node && trigger.current?.contains(e.target)) e.preventDefault()
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            if (!left.current && (document.activeElement === null || document.activeElement === document.body)) trigger.current?.focus()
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

/** A text link's words, underlined faintly at rest and in ink under the pointer. */
export const LinkWords = ({ className, children }: { className?: string; children: ReactNode }) =>
  <span className={cn("decoration-foreground/40 group-hover/link:decoration-foreground underline underline-offset-2", className)}>{children}</span>

/** Links that wrap inline, a `·` between two that share a line and none at a line's start or end, as a route's Used by runs: "Home ·
 * Work". Each `InlineItem` draws its dot in the 16px before it, and the run starts 16px to the left, past the 4px its clip keeps for
 * a focus ring, so the dot that would start a line is always cut, at any text size. It clips sideways only, so a link's 44px hit
 * area under a finger stays whole above and below it. Under a finger wrapped lines stand 10px apart: a 28px link's hit area reaches 8px
 * past it, short of the next line's link, so no press lands on a neighbour. */
export function InlineLinks({ slot, className, children }: { slot?: string; className?: string; children: ReactNode }) {
  return (
    <span data-slot={slot} data-inline-links className={cn("-mx-1 block max-w-full min-w-0 overflow-x-clip px-1", className)}>
      <span className="-ml-4 flex flex-wrap items-center gap-y-1 pointer-coarse:gap-y-2.5">{children}</span>
    </span>
  )
}

/** "Used by" before a run of `InlineLinks`, as tall as a `TextLink` so it stands level with the run's first line. */
export const UsedByLabel = ({ className }: { className?: string }) => <span className={cn("flex min-h-6 shrink-0 items-center pointer-coarse:min-h-7", className)}>Used by</span>

/** One of `InlineLinks`' items: its dot, then what it holds, kept on one line, its link cut where the run is narrower. The dot is
 * drawn, not text, so a copy, a find on the page and a screen reader meet the names alone. */
export const InlineItem = ({ className, children }: { className?: string; children: ReactNode }) => (
  <span data-inline-item className={cn("before:text-muted-foreground inline-flex max-w-full min-w-0 items-center before:inline-flex before:w-4 before:shrink-0 before:justify-center before:content-['·'_/_'']", className)}>
    {children}
  </span>
)

/** A count underlined in dots, in a fact or an action card's trigger: its card says what the count leaves out, as skipped lines. */
export const Dotted = ({ children }: { children: ReactNode }) =>
  <span data-slot="dotted" className="decoration-muted-foreground/65 underline decoration-dotted underline-offset-4">{children}</span>
