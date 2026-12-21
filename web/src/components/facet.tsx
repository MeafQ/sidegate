import { Fragment, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { defaultFilter } from "cmdk"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { CommandEmpty, CommandGroup, CommandSeparator } from "@/components/ui/command"
import { NoMatch } from "@/components/page"
import { PickerItem, PickerList } from "@/components/pickers"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** How a value looks wherever it shows: a table cell, a filter's option, a chip. Its words also sort and search it. */
export type Drawing = { words: string; mark?: ReactNode }

/** A value as its drawing says, inline so its text reads as one line. `wordsClassName` can hide the words from the eye, as a narrow
 * column does, and never from a screen reader. The gap before the words goes with them, so a mark alone fits a column its size. */
export function Drawn({ facet, drawing, wordsClassName, titled = true }: { facet: string; drawing: Drawing; wordsClassName?: string; titled?: boolean }) {
  return (
    <span data-facet={facet} className={drawing.mark ? "inline-flex max-w-full min-w-0 items-center" : "min-w-0 truncate"} title={titled ? drawing.words : undefined}>
      {drawing.mark && <span aria-hidden className="inline-flex shrink-0 items-center">{drawing.mark}</span>}
      <span className={cn(drawing.mark && "ml-1.5", wordsClassName ?? (drawing.mark ? "min-w-0 truncate" : undefined))}>{drawing.words}</span>
    </span>
  )
}

/** One value a filter offers, drawn as its column draws it, and what it says at its right: how many of the list's rows have it, or a
 * server's ping. `other`: nothing in the list has it, so it stands after those something has. */
export type FacetOption = { value: string; drawing: Drawing; aside: ReactNode; other?: boolean; keywords?: string[] }

const rowOf = (o: FacetOption) => `${o.drawing.words} ${o.value}`

/** What a search finds, best first. cmdk's own filter moves the rows as it ranks them and never puts them back. */
const found = (options: FacetOption[], search: string) =>
  options.map((o) => ({ o, score: defaultFilter(rowOf(o), search, o.keywords) })).filter((x) => x.score > 0).toSorted((a, b) => b.score - a.score).map((x) => x.o)

/** A filter's footer, while it is set, whatever it ticks: Is none of nothing is set too. */
function ClearFilter({ onClear }: { onClear: () => void }) {
  return <Button variant="ghost" className="w-full shrink-0" onClick={onClear}>{t("filter.clearFilter")}</Button>
}

/** A set's tick list: its search, and a stock checkbox per value. A search nothing matches is a muted "No match" with no button,
 * since the search's × empties it; and while the search holds text the footer's Clear filter is hidden, so it never stands under
 * "No match". The search is its holder's, which hides what stands over the list while it searches. */
export function Checklist({ facet, label, options, value, onChange, set, onClear, search, onSearchChange }: {
  facet: string; label: string; options: FacetOption[]; value: string[]; onChange: (value: string[]) => void
  /** The filter is set, so the footer offers Clear filter. */
  set: boolean; onClear: () => void
  search: string; onSearchChange: (search: string) => void
}) {
  const [highlighted, setHighlighted] = useState("")
  const list = useRef<HTMLDivElement>(null)
  /* From the top each time, with no row highlighted until cmdk takes the first, or it scrolls to the last search's. */
  const searchFor = (text: string) => {
    onSearchChange(text)
    setHighlighted("")
    if (list.current) list.current.scrollTop = 0
  }
  const sections = (search === "" ? [options.filter((o) => !o.other), options.filter((o) => o.other)] : [found(options, search)]).filter((s) => s.length > 0)
  return (
    <PickerList label={label} shouldFilter={false} search={search} onSearchChange={searchFor} highlighted={highlighted} onHighlight={setHighlighted} listRef={list}
      empty={<CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch compact /></CommandEmpty>}
      footer={set && search === "" && <ClearFilter onClear={onClear} />}>
      {sections.map((section, i) => (
        <Fragment key={i}>
          {i > 0 && <CommandSeparator />}
          <CommandGroup>
            {section.map((o) => {
              const on = value.includes(o.value)
              return (
                <PickerItem key={o.value} value={rowOf(o)} checked={on} className={cn(o.other && !on && "text-muted-foreground")}
                  onSelect={() => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])}
                  aside={<span className="text-muted-foreground ml-auto pl-3 tabular-nums">{o.aside}</span>}>
                  <Drawn facet={facet} drawing={o.drawing} />
                </PickerItem>
              )
            })}
          </CommandGroup>
        </Fragment>
      ))}
    </PickerList>
  )
}

/** A short set's values with no search, as Status's three: a stock checkbox per row with its words and its count, reached by Tab
 * or the arrows and ticked by Space or Enter, or a press anywhere on its row. The first box is the editor's first stop. */
export function TickRows({ facet, label, options, value, onChange, set, onClear }: {
  facet: string; label: string; options: FacetOption[]; value: string[]; onChange: (value: string[]) => void; set: boolean; onClear: () => void
}) {
  const step = (e: KeyboardEvent<HTMLDivElement>) => {
    const boxes = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=checkbox]")]
    const at = boxes.findIndex((box) => box === document.activeElement)
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: boxes.length - 1 }[e.key]
    if (at === -1 || to === undefined) return
    e.preventDefault()
    boxes[Math.max(0, Math.min(boxes.length - 1, to))]?.focus()
  }
  return (
    <div className="flex flex-col">
      <div role="group" aria-label={label} className="flex flex-col p-1" onKeyDown={step}>
        {options.map((o, i) => {
          const on = value.includes(o.value)
          const toggle = () => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])
          return (
            <label key={o.value} className={cn("hover:bg-muted flex min-h-7 cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 text-xs/relaxed pointer-coarse:text-sm/relaxed select-none pointer-coarse:min-h-tap", o.other && !on && "text-muted-foreground")}>
              <Checkbox checked={on} data-picker-focus={i === 0 || undefined} onCheckedChange={toggle} onKeyDown={(e) => { if (e.key === "Enter" && !e.repeat) { e.preventDefault(); toggle() } }} />
              <Drawn facet={facet} drawing={o.drawing} />
              <span className="text-muted-foreground ml-auto pl-3 tabular-nums">{o.aside}</span>
            </label>
          )
        })}
      </div>
      {set && <div className="flex border-t p-1"><ClearFilter onClear={onClear} /></div>}
    </div>
  )
}
