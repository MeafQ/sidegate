/* A picker: a button that opens a searchable list in a popover, the one grammar of the Exit menu, the rule list picker and a
 * filter's tick list; with a list's search and its keys (`Menu`, `ListSearch`), and a choice of numbers (`NumberChoices`).
 *
 * Slots: `PickerTrigger` is [value, cut to its width] [spinner while `pending` | chevrons]. `PickerContent` holds one `PickerList`:
 * [header 0..1] [search 0..1] [failed read 0..1] [list 1] [footer 0..1]. A `PickerItem` is [lead 0..1, the check on the current row]
 * [words] [aside 0..1].
 * Variant predicate: `variant` is outline, a button of its own, or ghost, flush in a row that draws its own edges; `busy` refuses
 * to open and keeps the keys (`aria-disabled`, never `disabled`), with no hover or pointer that says it would; `floor` is the
 * popover's least width, 32rem for an Exit, 28rem for a network and its clients, 20rem for a rule list. Under a finger the popover's frame takes the keys as it opens,
 * so no keyboard comes up until the search is tapped (`takeKeys`). Each opening starts with an empty search and highlights the
 * current row in the middle of the list.
 * Worst-case fit: the popover is as wide as its trigger and its floor, at most the screen less 16px a side, and no taller than
 * the room on the side of its trigger it opens on, the roomier once there is little below (`useRoomySide`): the list alone shrinks and scrolls, its header, search, failed read and footer whole. */
import { createContext, useContext, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref, type SyntheticEvent } from "react"
import { flushSync } from "react-dom"
import { Command as CommandPrimitive } from "cmdk"
import { ChevronsUpDownIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Command, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useRoomySide } from "@/components/ui/floating"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ReadFailed, type FailedRead } from "@/components/page"
import { SearchField } from "@/components/search-field"
import { fingerPointer } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** A choice of numbers as one outline toggle group, as a source's Refresh and Settings' Retention are: each offered value a button
 * in order, and a value it doesn't offer, such as a provider's 2 hours or a retention set by hand, a button of its own in order
 * while it is `kept`. `children` are buttons after the numbers, such as Refresh's Off. The group is as wide as its buttons. */
export function NumberChoices({ label, offered, kept, value, word, title, disabled, invalid = false, describedBy, onPick, children }: {
  label: string; offered: readonly number[]; kept: readonly (number | null)[]; value: string
  word: (n: number) => ReactNode; title?: (n: number) => string | undefined
  disabled: boolean; invalid?: boolean; describedBy?: string; onPick: (value: string) => void; children?: ReactNode
}) {
  const choices = [...new Set([...offered, ...kept.filter((n): n is number => n !== null && n > 0)])].toSorted((a, b) => a - b)
  return (
    <ToggleGroup type="single" variant="outline" spacing={0} aria-label={label} disabled={disabled} value={value} className="w-fit! flex-wrap pointer-coarse:gap-y-3"
      aria-invalid={invalid || undefined} aria-describedby={describedBy} onValueChange={(v) => { if (v) onPick(v) }}>
      {choices.map((n) => (
        <ToggleGroupItem key={n} className="min-w-10 justify-center gap-1 px-2 tabular-nums" value={String(n)} aria-invalid={invalid || undefined} title={title?.(n)}>{word(n)}</ToggleGroupItem>
      ))}
      {children}
    </ToggleGroup>
  )
}

/** The keys that move cmdk's highlight. */
const moves = (e: KeyboardEvent) => ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) || (e.ctrlKey && ["n", "p", "j", "k"].includes(e.key))

/** Hands keys pressed on a popover's frame — as on a touch screen where the search stays unfocused until tapped — on to its cmdk
 * search, so a hardware keyboard still moves the highlight, picks on Enter and types into Search. */
export function menuKeyHandOff(search: string, setSearch: (next: string) => void) {
  return (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return
    const input = e.currentTarget.querySelector<HTMLInputElement>("[cmdk-input]")
    if (!input) return
    if (moves(e) || (e.key === "Enter" && !e.repeat)) {
      e.preventDefault()
      input.focus({ preventScroll: true })
      input.dispatchEvent(new window.KeyboardEvent("keydown", { key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, bubbles: true, cancelable: true }))
    } else if (typed(e)) {
      e.preventDefault()
      input.focus({ preventScroll: true })
      setSearch(search + e.key)
    } else if (e.key === "Backspace" && search !== "") {
      e.preventDefault()
      input.focus({ preventScroll: true })
      setSearch(search.slice(0, -1))
    }
  }
}

/** Gives a popover's keys to where they start, as it opens or when the control that held them goes: under a finger its frame, so
 * the keyboard a focused field brings up covers nothing until the field is tapped, and `menuKeyHandOff` hands the frame's keys on
 * to its search. With `focusSearch`, an entry field is ready to type into on touch too. Otherwise `first`, its search unless an editor names its own first control, or the frame where it has none. */
export function takeKeys(content: HTMLElement | null, first = "[cmdk-input]", focusSearch = false) {
  if (!content) return
  const to = !focusSearch && fingerPointer() ? content : (content.querySelector<HTMLElement>(first) ?? content)
  to.focus({ preventScroll: true })
}

/** Gives a popover's keys to the entry it edits, under a finger too, its text selected so typing replaces it. */
export function takeEntry(content: HTMLElement | null) {
  const input = content?.querySelector("input")
  input?.focus({ preventScroll: true })
  input?.select()
}

/** A key or a press part that comes to a popover fading out ends there: it does nothing with it, and nothing under it hears it.
 * Open, it takes them all, so a list a pick leaves open, as a filter's, takes its next pick. */
const takeNothing = (e: SyntheticEvent<HTMLElement>) => {
  if (e.currentTarget.dataset.state !== "closed") return
  e.preventDefault()
  e.stopPropagation()
}
export const CLOSING_TAKES_NOTHING = {
  onKeyDownCapture: takeNothing, onPointerDownCapture: takeNothing, onPointerUpCapture: takeNothing,
  onMouseDownCapture: takeNothing, onMouseUpCapture: takeNothing, onClickCapture: takeNothing,
}

/** A key that types a character, which a menu's control hands on to its search. */
const typed = (e: KeyboardEvent) => e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey

/** The rows cmdk's highlight moves over. */
const ROWS = '[cmdk-item=""]:not([aria-disabled="true"])'

/** cmdk's own stops, where its keys act. Whatever else takes the focus in a menu is one of its controls. */
const CMDK = "[cmdk-input], [cmdk-list]"

/** What a press lands on: the nearest of these around it, a control, or cmdk's root or list, which take a focus by their tabindex. */
const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex], [contenteditable]"

/** What a press in a menu lands on: a control without the focus, which takes it, or nothing that may, so the focus stays where it
 * was, as it does on a control that has it. cmdk's list and root would take the focus from a press anywhere else, and a disabled
 * control takes none. A press in a text field is the field's, which also places its caret; one a control has cancelled, as the
 * search's × does to keep the focus in the search, stays cancelled; and one in a card the menu holds lands outside it. */
function pressed(e: MouseEvent<HTMLElement>) {
  if (!(e.target instanceof Element) || !e.currentTarget.contains(e.target) || e.defaultPrevented) return null
  const control = e.target.closest(FOCUSABLE)
  if (control?.matches("input, textarea")) return null
  if (control instanceof HTMLElement && !control.matches("[cmdk-root], [cmdk-list], :disabled") && control !== document.activeElement) return control
  e.preventDefault()
  return null
}

/** How a key that moves the highlight goes on from a control to the search: the row cmdk steps from, so that a step reaches the
 * nearest row that way, the last before the control for a step down, the first after it for a step up, "" for none; and the key,
 * which for a step up from below every row is End. A step with no row that way goes nowhere, and a jump to an end needs no row
 * to start from. */
function handOff(e: KeyboardEvent, control: Element, rows: Element[]) {
  if (e.metaKey || e.key === "Home" || e.key === "End") return { from: "", key: e.key }
  const after = rows.findIndex((r) => control.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING)
  const valueOf = (row: Element | undefined) => row?.getAttribute("data-value") ?? ""
  if (e.key === "ArrowUp" || (e.ctrlKey && ["p", "k"].includes(e.key))) {
    return after === -1 ? { from: "", key: "End" } : after === 0 ? null : { from: valueOf(rows[after]), key: e.key }
  }
  return after === -1 ? null : { from: valueOf(rows[after - 1]), key: e.key }
}

/** The id of the row a menu highlights, which its search names its active option. */
const Active = createContext<string | undefined>(undefined)

/** A list built on cmdk, whose holder keeps the row it highlights, and which owns the keys of every control in it, whatever the
 * control: a header's Stability, the search's ×, a failed read's Retry, a pick's Clear, a row's Open link, a footer's hold. A
 * control's Enter and Space are its own and never reach cmdk, which would pick the highlighted row. A held Enter's repeats pick
 * nothing, wherever the first press moved the focus. Focused, a control takes the highlight from the rows, so it is the one thing
 * that looks chosen, and the search gets it back when the focus does. A key that moves the highlight goes on to the search, as if
 * pressed there, from the control's place among the rows, and one that types a character goes on to the search with it
 * (`onType`). A control that goes, or turns disabled or busy (`aria-disabled`), with the keys on it, as a Retry once its read is
 * out, gives them back where the menu's keys start (`takeKeys`), naming no row. The row the holder keeps is the one record of the highlight: cmdk draws it and Enter picks
 * the drawn row, and the search names it, since cmdk's own name for its active option misses a highlight set from outside and
 * one it sets itself as the search changes. A press puts the focus on the control it lands on, and anywhere else leaves it where
 * it was (`pressed`), so the search and the controls are the only places the keys can be: cmdk's list and root would take it,
 * and pick on Enter with a stale name for the row, or none. A control takes the focus as a press gives it, with no ring until a
 * key is used, but WebKit focuses no button a press lands on and gives the focus to cmdk's list, from where the menu moves it on
 * to the control. `label` names the search. */
export function Menu({ highlighted, onHighlight, onType, children, ...props }: Omit<ComponentProps<typeof Command>, "value" | "onValueChange" | "onMouseDown" | "onFocus"> & {
  highlighted: string; onHighlight: (row: string) => void; onType?: (character: string) => void
}) {
  const held = useRef("")
  const pressedOn = useRef<HTMLElement | null>(null)
  const list = useRef<HTMLDivElement>(null)
  /** The control the keys are on, which gives them back if it goes. */
  const keyed = useRef<HTMLElement | null>(null)
  const [active, setActive] = useState<string>()
  /* Read again with the rows the holder passes, since a row's element comes and goes with them. */
  useLayoutEffect(() => setActive(highlighted ? list.current?.querySelector(`[cmdk-item][data-value="${CSS.escape(highlighted)}"]`)?.id : undefined), [highlighted, children])
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const watch = new MutationObserver((records) => {
      const was = keyed.current
      const wentBusy = records.some((r) => r.type === "attributes" && r.target === was && (r.attributeName === "disabled" ? r.oldValue !== null : r.oldValue === "true"))
      if (!was || (was.isConnected && !was.matches(":disabled, [aria-disabled=true]") && !wentBusy)) return
      keyed.current = null
      const active = document.activeElement
      const content = el.closest<HTMLElement>("[data-slot=popover-content]")
      if ((active !== null && active !== document.body && active !== was) || content?.dataset.state === "closed") return
      /* What the control did, as a Retry's read, stands for the row it took the highlight from, so none comes back. */
      held.current = ""
      takeKeys(content ?? el)
    })
    watch.observe(el, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ["disabled", "aria-disabled"] })
    return () => watch.disconnect()
  }, [])
  return (
    <Command value={highlighted} onValueChange={onHighlight} {...props} onMouseDown={(e) => { pressedOn.current = pressed(e) }}
      onFocus={(e) => { if (e.target.matches("[cmdk-root], [cmdk-list]")) pressedOn.current?.focus() }}>
      <div ref={list} className="contents"
        onFocus={(e) => {
          keyed.current = e.target.matches(CMDK) ? null : e.target
          if (e.target.matches("[cmdk-input]")) {
            const row = held.current && e.currentTarget.querySelector(`${ROWS}[data-value="${CSS.escape(held.current)}"]`)
            if (row && highlighted === "") onHighlight(held.current)
            held.current = ""
          } else if (!e.target.matches(CMDK)) {
            if (highlighted !== "") held.current = highlighted
            onHighlight("")
          }
        }}
        onBlur={(e) => { if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) keyed.current = null }}
        onKeyDown={(e) => {
          if (!(e.target instanceof Element)) return
          if (e.target.matches(CMDK)) {
            if (e.key === "Enter" && e.repeat) e.preventDefault()
            return
          }
          if (e.key === "Enter" || e.key === " ") {
            e.stopPropagation()
            return
          }
          const search = e.currentTarget.querySelector<HTMLElement>("[cmdk-input]")
          if (!search) return
          if (onType && typed(e) && !e.target.matches("input, textarea, [contenteditable]")) {
            e.preventDefault()
            e.stopPropagation()
            search.focus()
            onType(e.key)
            return
          }
          if (!moves(e)) return
          e.preventDefault()
          e.stopPropagation()
          const step = handOff(e, e.target, [...e.currentTarget.querySelectorAll(ROWS)])
          held.current = ""
          /* Drawn before cmdk reads which row it steps from. */
          flushSync(() => onHighlight(step?.from ?? ""))
          search.focus()
          if (step) search.dispatchEvent(new window.KeyboardEvent("keydown", { key: step.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, bubbles: true, cancelable: true }))
        }}>
        <Active value={active}>{children}</Active>
      </div>
    </Command>
  )
}

/** A list's search: `SearchField` as cmdk's input, which names the option the menu highlights (`Menu`). Escape is the menu's, which
 * closes it. `label` is its name, which says what it searches where the placeholder is a word. */
export function ListSearch({ value, onValueChange, placeholder, label, icon }: { value: string; onValueChange: (value: string) => void; placeholder: string; label: string; icon?: ReactNode }) {
  const active = useContext(Active)
  /* Under a finger 2px under the field, so the ×'s 44px hit area ends above the list's first row. */
  return (
    <div data-slot="command-input-wrapper" className="p-1 pb-0 pointer-coarse:pb-0.5">
      <SearchField value={value} onValueChange={onValueChange} label={label} placeholder={placeholder} icon={icon} escapeClears={false} aria-activedescendant={active}
        renderInput={(input) => <CommandPrimitive.Input asChild value={value}>{input}</CommandPrimitive.Input>} />
    </div>
  )
}

/** What a picker is doing while it is open: its search and the row it highlights, both reset on opening. */
type Session = {
  open: boolean; setOpen: (open: boolean) => void; busy: boolean
  search: string; setSearch: (search: string) => void; highlighted: string; setHighlighted: (row: string) => void
}
const PickerSession = createContext<Session | null>(null)

/** The picker around a part of it: its open state, its search and its highlight, and `setOpen(false)` to finish picking. */
export function usePicker() {
  const session = useContext(PickerSession)
  if (!session) throw new Error("usePicker outside a Picker")
  return session
}

/** A picker's popover and its session. `busy`, a pick is out: it opens no more. `onOpenChange` hears each change it makes. */
export function Picker({ modal = false, busy = false, onOpenChange, children }: {
  /** In forms the first press outside only dismisses the picker. Toolbar filters can switch in one press. */
  modal?: boolean; busy?: boolean; onOpenChange?: (open: boolean) => void; children: ReactNode
}) {
  const [open, setShown] = useState(false)
  const [search, setSearch] = useState("")
  const [highlighted, setHighlighted] = useState("")
  const setOpen = (on: boolean) => {
    if (on && busy) return
    // Clearing the search while fading makes cmdk refocus this input over the next picker's search.
    if (on) {
      setSearch("")
      setHighlighted("")
    }
    setShown(on)
    onOpenChange?.(on)
  }
  return (
    <Popover modal={modal} open={open} onOpenChange={setOpen}>
      <PickerSession value={{ open, setOpen, busy, search, setSearch, highlighted, setHighlighted }}>{children}</PickerSession>
    </Popover>
  )
}

/** A picker's button: what it holds, cut to its width, and its chevrons, or a spinner while the value is `pending`. Busy, it keeps
 * the keys and shows no hover, as a disabled button would, in either look and theme. `disabled` is for a value that can't change at all. */
export function PickerTrigger({ variant = "outline", label, pending = false, className, children, ...field }: {
  /** An outline button of its own, or `ghost`, flush in a row that draws its own edges. */
  variant?: "outline" | "ghost"; label?: string; pending?: boolean; className?: string; children: ReactNode
  /* A form field's wiring to its label and its error. */
} & Pick<ComponentProps<"button">, "id" | "disabled" | "aria-invalid" | "aria-describedby">) {
  const { open, busy } = usePicker()
  return (
    <PopoverTrigger asChild>
      <Button {...field} type="button" variant={variant} role="combobox" aria-expanded={open} aria-label={label} aria-disabled={busy || undefined}
        className={cn("min-w-0 justify-between font-normal aria-disabled:cursor-default aria-disabled:hover:bg-transparent", variant === "outline" ? "dark:aria-disabled:hover:bg-input/30" : "dark:aria-disabled:hover:bg-transparent", className)}>
        {children}
        {pending ? <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground" /> : <ChevronsUpDownIcon className="text-muted-foreground" aria-hidden />}
      </Button>
    </PopoverTrigger>
  )
}

/** A popover's least width, as wide as its trigger if that is wider: an Exit's, whose rows hold Ping and Stability, a network's, whose
 * bar and its scale need it, and a rule list's, which a phone gets whole. */
const FLOOR = {
  "20rem": "w-[min(max(var(--radix-popover-trigger-width),20rem),calc(100vw-2rem))] max-sm:w-[calc(100vw-2rem)]",
  "28rem": "w-[min(max(var(--radix-popover-trigger-width),28rem),calc(100vw-2rem))]",
  "32rem": "w-[min(max(var(--radix-popover-trigger-width),32rem),calc(100vw-2rem))]",
} as const

/** A picker's popover. Opened, it has the keys where `takeKeys` puts them, again if it opens as it fades out, where the popover,
 * still mounted, gives the focus nothing; and its highlight is on the current row, scrolled to the list's middle, so the reader
 * sees where they are first. Its own first focus would land on a header's first button, as a timed switch's Keep, where a held
 * Enter keeps it. Closed, it fades and takes no key or press until it has gone (`CLOSING_TAKES_NOTHING`). */
export function PickerContent({ label, floor, align = "start", focusSearch = false, edits = false, onCloseAutoFocus, children }: {
  label: string; floor: keyof typeof FLOOR; align?: "start" | "end"; focusSearch?: boolean
  /** It opens on an entry to edit (`takeEntry`). */
  edits?: boolean; onCloseAutoFocus?: (e: Event) => void; children: ReactNode
}) {
  const { open, search, setSearch, setHighlighted } = usePicker()
  const content = useRef<HTMLDivElement>(null)
  const place = useRoomySide(open)
  useLayoutEffect(() => {
    if (!open) return
    if (edits) takeEntry(content.current)
    else takeKeys(content.current, "[cmdk-input]", focusSearch)
    /* A frame on, once cmdk has highlighted its first row. */
    const frame = requestAnimationFrame(() => {
      const row = content.current?.querySelector<HTMLElement>("[cmdk-item][data-current]:not([data-disabled=true])")
      const value = row?.getAttribute("data-value")
      const list = row?.closest<HTMLElement>("[cmdk-list]")
      if (!row || !value || !list) return
      flushSync(() => setHighlighted(value))
      const [at, box] = [row.getBoundingClientRect(), list.getBoundingClientRect()]
      list.scrollTop += at.top - box.top - (box.height - at.height) / 2
    })
    return () => cancelAnimationFrame(frame)
  }, [open, setHighlighted, focusSearch, edits])
  return (
    <PopoverContent ref={content} aria-label={label} align={align} {...place} className={cn("@container/menu overflow-hidden p-0", FLOOR[floor])}
      onOpenAutoFocus={(e) => { e.preventDefault(); if (edits) takeEntry(content.current); else takeKeys(content.current, "[cmdk-input]", focusSearch) }}
      onCloseAutoFocus={onCloseAutoFocus}
      onKeyDown={menuKeyHandOff(search, setSearch)}
      {...CLOSING_TAKES_NOTHING}>
      {children}
    </PopoverContent>
  )
}

/** The read of a menu's list that failed, under its search and outside the list, so cmdk's highlight, filter and groups never
 * meet it: the reason and Retry on one line, whatever the search holds. Retry has the menu's keys (`Menu`), which it gives back
 * once its read is out or the read lands and it goes. Named for what it lists, as a dialog's failed row stands in its named
 * section, and in sight too (`named`) in a menu of several lists that can fail. */
export function FailedList({ what, read: failed, named }: ListFailure & { named?: boolean }) {
  return (
    <div role="group" aria-label={what} className="flex min-h-9 items-center px-3.5 pt-1">
      <ReadFailed {...failed} what={named ? what : undefined} place="row" />
    </div>
  )
}

/** The failed read of what a menu lists, and the name of what that is. */
type ListFailure = { what: string; read: FailedRead }

/** A picker's list: a band over the search, the search, the failed read of what it lists, the list, and a line under it. The list
 * alone gives way to a short screen, so the rest stays whole however the footer wraps. `label` is what it lists, which names the
 * list, and the search after it. Inside a `Picker` it keeps the picker's search and highlight; a list of its own, as a filter's,
 * passes them. `empty` stands in the list before its rows, as cmdk's No match. */
export function PickerList({ label, placeholder = t("search.placeholder"), icon, header, failed, empty, footer, listRef, search: ownSearch, onSearchChange, highlighted: ownHighlight, onHighlight, children, className, ...props }:
  Omit<ComponentProps<typeof Menu>, "label" | "highlighted" | "onHighlight" | "onType"> & {
    label: string; placeholder?: string
    /** The search's mark, where it holds an entry to edit. */
    icon?: ReactNode
    /** In sight whatever the list scrolls to or the search holds. */
    header?: ReactNode; failed?: ReactNode; empty?: ReactNode; footer?: ReactNode
    listRef?: Ref<HTMLDivElement>
    search?: string; onSearchChange?: (search: string) => void; highlighted?: string; onHighlight?: (row: string) => void
  }) {
  const session = useContext(PickerSession)
  const search = ownSearch ?? session?.search ?? ""
  const setSearch = onSearchChange ?? session?.setSearch ?? (() => {})
  const searchLabel = t("picker.searchLabel", { label: label.toLowerCase() })
  return (
    <Menu label={searchLabel} className={cn("min-h-0 flex-1", className)} highlighted={ownHighlight ?? session?.highlighted ?? ""} onHighlight={onHighlight ?? session?.setHighlighted ?? (() => {})}
      onType={(character) => setSearch(search + character)} {...props}>
      {header}
      <ListSearch placeholder={placeholder} icon={icon} label={searchLabel} value={search} onValueChange={setSearch} />
      {failed}
      <CommandList ref={listRef} label={label} className="max-h-[30rem] min-h-0 flex-1">
        {empty}
        {children}
      </CommandList>
      {footer && <div data-slot="menu-footer" className="mt-1 flex shrink-0 items-center gap-2 border-t px-1 pt-1">{footer}</div>}
    </Menu>
  )
}

/** A picker's row. Single-select rows pass `current` (marked with a leading accent bar + subtle fill, no trailing check);
 * multi-select rows pass `checked` (marked with a leading checkbox). `lead` stays visible on the left (entity icon or server
 * status dot) and `aside` stands at its end, or, where the row `wraps`, under the name once both don't fit one line. */
export function PickerItem({ current, checked, lead, aside, wraps, className, children, ...props }: ComponentProps<typeof CommandItem> & {
  current?: boolean; checked?: boolean; lead?: ReactNode; aside?: ReactNode; wraps?: boolean
}) {
  const active = checked ?? current
  return (
    <CommandItem
      aria-checked={checked}
      aria-current={current || undefined}
      data-current={active || undefined}
      className={cn(
        current && "bg-muted/60 font-medium before:bg-foreground before:absolute before:inset-y-1.5 before:left-0.5 before:w-0.5 before:rounded-full",
        className
      )}
      {...props}
    >
      {checked !== undefined && (
        <Checkbox checked={checked} tabIndex={-1} aria-hidden className="pointer-events-none" />
      )}
      {lead !== undefined && (
        <span className="flex h-[1.625em] w-4 shrink-0 items-center justify-center">{lead}</span>
      )}
      {wraps
        ? <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 wrap-anywhere">{children}{aside}</span>
        : <>{children}{aside}</>}
    </CommandItem>
  )
}
