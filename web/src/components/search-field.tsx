/* A search or filter field: what narrows a list, in a toolbar, a pane, a card or a menu.
 *
 * Slots: [its mark, a magnifier unless `icon` names another] [text] [× while it holds text, or what `hasValue` says it holds].
 * Variant predicate: a menu's search is cmdk's input (`renderInput`), which keeps Escape for the menu (`escapeClears`); else it is
 * the field.
 * Worst-case fit: the text scrolls inside the field, as wide as its holder gives; under a finger it stands 32px tall,
 * and the × reaches 44px tall, never left over the text. */
import { useRef, type ComponentProps, type ReactElement, type ReactNode, type Ref } from "react"
import { SearchIcon, XIcon } from "lucide-react"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { t } from "@/lib/i18n"

/** Search with a count after it and no Filter. */
export const COUNT_SEARCH = "w-56 @max-row/main:w-auto @max-row/main:min-w-0 @max-row/main:flex-1"
/** Search before Filter, as wide as the page's width alone says, so a chip that comes or goes never moves Filter under its open
 * popover. On a phone it fills the row it shares with the count. */
export const FILTER_SEARCH = "min-w-0 flex-[1_1_8rem] @min-[30rem]/main:flex-[0_0_clamp(8rem,30cqi_-_5rem,14rem)]"

/** Every word must occur somewhere in the same row. Skip building row text for an empty search. */
export function searchMatcher(query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return null
  return (text: string) => {
    const lower = text.toLowerCase()
    return words.every((word) => lower.includes(word))
  }
}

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
  disabled?: boolean
  /** Escape empties the text. A menu keeps Escape, which closes it. */
  escapeClears?: boolean
  /** The field's width. */
  className?: string
  /** Wraps the text control, as a menu's cmdk input does, keeping its slot. */
  renderInput?: (input: ReactElement) => ReactElement
  /** The text control. */
  ref?: Ref<HTMLInputElement>
}

/** Search and filter: the one field every list narrows by. Its × empties the text and leaves the keys in it, wherever the press
 * came from; Escape does the same. */
export function SearchField({ value, onValueChange, onClear, hasValue, icon = <SearchIcon />, label, placeholder, clearLabel = t("search.clear"),
  disabled = false, escapeClears = true, className, renderInput = (input) => input, ref, ...props }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const point = (el: HTMLInputElement | null) => {
    input.current = el
    if (typeof ref === "function") ref(el)
    else if (ref) ref.current = el
  }
  const clear = () => (onClear ? onClear() : onValueChange(""))
  const held = hasValue ?? value !== ""

  return (
    <InputGroup data-disabled={disabled ? "true" : undefined} className={className}>
      <InputGroupAddon aria-hidden>{icon}</InputGroupAddon>
      {renderInput(
        <InputGroupInput {...props} ref={point} className="h-full" type="text" autoComplete="off" spellCheck={false} aria-label={label}
          placeholder={placeholder} disabled={disabled} value={value} onChange={(e) => onValueChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || !escapeClears || !held) return
            e.preventDefault()
            e.stopPropagation()
            clear()
          }} />,
      )}
      {held && !disabled && (
        <InputGroupAddon align="inline-end">
          {/* Its ink lifts under the pointer, which reads on any ground. Under a finger 28px, its hit area 44px tall and widened only
           * to the field's edge, never over the text, which keeps every press inside its own box. */}
          <InputGroupButton size="icon-xs" aria-label={clearLabel} className="text-muted-foreground hover:text-foreground pointer-coarse:h-7 pointer-coarse:w-11 pointer-coarse:after:left-0 pointer-coarse:after:-right-1"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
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
