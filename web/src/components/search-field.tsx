/* A search or filter field: what narrows a list, in a toolbar, a pane, a card or a menu.
 *
 * Slots: [its mark, a magnifier unless `icon` names another] [text] [× while it holds text, or what `hasValue` says it holds];
 * collapsed, one outline button with the mark.
 * Variant predicate: `collapsible` collapses it to its button while it is empty and away from the keys, or disabled; else it is
 * the field. A menu's search is cmdk's input (`renderInput`), which keeps Escape for the menu (`escapeClears`).
 * Worst-case fit: the text scrolls inside the field, as wide as its holder gives; under a finger it stands 36px tall (`h-field`),
 * its button 36px square, and the × reaches 44px tall, never left over the text. */
import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode, type Ref } from "react"
import { SearchIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { cn } from "@/lib/utils"

type Props = Omit<ComponentProps<"input">, "ref" | "type" | "value" | "onChange" | "onKeyDown" | "className" | "disabled" | "placeholder"> & {
  value: string
  onValueChange: (value: string) => void
  /** What the × and Escape do in place of emptying the text, as a test cancels what it ran too. */
  onClear?: () => void
  /** Whether there is something for × and Escape to clear, the text emptied too: a test's answer stands after its text is gone. */
  hasValue?: boolean
  /** Its mark, where a magnifier would say search and it is no search: a destination test's crosshair. */
  icon?: ReactNode
  /** Its name, where the placeholder is a word or a label names the field. */
  label?: string
  placeholder?: string
  clearLabel?: string
  triggerLabel?: string
  collapsible?: boolean
  disabled?: boolean
  /** Escape empties the text, then, collapsible, gives the keys to its button. A menu keeps Escape, which closes it. */
  escapeClears?: boolean
  /** The field's width, never its button's. */
  className?: string
  /** Wraps the text control, as a menu's cmdk input does, keeping its slot. */
  renderInput?: (input: ReactElement) => ReactElement
  /** The control that has the keys: the text, or the button while collapsed. */
  ref?: Ref<HTMLElement>
}

/** Search and filter: the one field every list narrows by. Its × empties the text and leaves the keys in it, wherever the press
 * came from; Escape does the same, and collapsible, Escape on an empty field folds it into its button with the keys on it. Text
 * it is given, as an address restores, opens it without taking the keys. */
export function SearchField({ value, onValueChange, onClear, hasValue, icon = <SearchIcon />, label, placeholder, clearLabel = "Clear search", triggerLabel = "Search", collapsible = false,
  disabled = false, escapeClears = true, className, renderInput = (input) => input, ref, ...props }: Props) {
  const [open, setOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const focusNext = useRef<"input" | "trigger" | null>(null)
  useLayoutEffect(() => {
    const to = focusNext.current
    focusNext.current = null
    if (to) (to === "input" ? input : trigger).current?.focus({ preventScroll: true })
  })
  const point = (el: HTMLElement | null) => {
    if (typeof ref === "function") ref(el)
    else if (ref) ref.current = el
  }
  const clear = () => (onClear ? onClear() : onValueChange(""))
  const held = hasValue ?? value !== ""

  if (collapsible && ((!open && value === "") || disabled)) {
    return (
      <Button ref={(el) => { trigger.current = el; point(el) }} type="button" variant="outline" size="icon" aria-label={triggerLabel} title={triggerLabel}
        disabled={disabled} className="size-7 pointer-coarse:size-field" onClick={() => { focusNext.current = "input"; setOpen(true) }}>
        {icon}
      </Button>
    )
  }
  return (
    <InputGroup data-disabled={disabled ? "true" : undefined} className={cn("h-7 pointer-coarse:h-field", className)}
      onFocus={collapsible ? () => setOpen(true) : undefined}
      onBlur={collapsible ? (e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false) } : undefined}>
      <InputGroupAddon aria-hidden>{icon}</InputGroupAddon>
      {renderInput(
        <InputGroupInput {...props} ref={(el) => { input.current = el; point(el) }} className="h-full" type="text" autoComplete="off" spellCheck={false} aria-label={label}
          placeholder={placeholder} disabled={disabled} value={value} onChange={(e) => onValueChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || !escapeClears || (!held && !collapsible)) return
            e.preventDefault()
            e.stopPropagation()
            if (held) {
              setOpen(true)
              clear()
            } else {
              focusNext.current = "trigger"
              setOpen(false)
            }
          }} />,
      )}
      {held && !disabled && (
        <InputGroupAddon align="inline-end">
          {/* Its ink lifts under the pointer, which reads on any ground. Under a finger 32px, its hit area 44px tall and widened only
           * to the field's edge, never over the text, which keeps every press inside its own box. */}
          <InputGroupButton size="icon-xs" aria-label={clearLabel} className="text-muted-foreground hover:text-foreground pointer-coarse:h-8 pointer-coarse:w-11 pointer-coarse:after:left-0 pointer-coarse:after:-right-1"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setOpen(true)
              input.current?.focus({ preventScroll: true })
              clear()
            }}>
            <XIcon />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  )
}
