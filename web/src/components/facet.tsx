import { Fragment, useLayoutEffect, useState, type ReactNode } from "react"
import { defaultFilter } from "cmdk"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { CommandEmpty, CommandGroup, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command"
import { Separator } from "@/components/ui/separator"
import { NoMatch } from "@/components/page"
import { ListSearch, Menu } from "@/components/pickers"
import { cn } from "@/lib/utils"

/** How a value looks wherever it shows: a table cell, a filter's option, a chip. Its words also sort and search it. */
export type Drawing = { words: string; mark?: ReactNode }

/** A value as its drawing says, inline so its text reads as one line. `wordsClassName` can hide the words from the eye, as a narrow
 * column does, and never from a screen reader. The gap before the words goes with them, so a mark alone fits a column its size. */
export function Drawn({ facet, drawing, wordsClassName }: { facet: string; drawing: Drawing; wordsClassName?: string }) {
  return (
    <span data-facet={facet} className="min-w-0 truncate" title={drawing.words}>
      {drawing.mark && <span aria-hidden className="inline-flex items-center align-middle">{drawing.mark}</span>}
      <span className={cn(drawing.mark && "ml-1.5", wordsClassName)}>{drawing.words}</span>
    </span>
  )
}

/** One value a filter offers, drawn as its column draws it, and what it says at its right: how many of the list's rows have it, or a
 * server's ping. `other`: nothing in the list has it, so it stands after those something has. */
export type FacetOption = { value: string; drawing: Drawing; aside: ReactNode; other?: boolean }

const rowOf = (o: FacetOption) => `${o.drawing.words} ${o.value}`

/** What a search finds, best first. cmdk's own filter moves the rows as it ranks them and never puts them back. */
const found = (options: FacetOption[], search: string) =>
  options.map((o) => ({ o, score: defaultFilter(rowOf(o), search) })).filter((x) => x.score > 0).toSorted((a, b) => b.score - a.score).map((x) => x.o)

/** A set's tick list, a stock checkbox per value, with its search where `searched`. A search nothing matches is a muted "No match"
 * with no button, since the search's × empties it; and while the search holds text the footer's Clear, which unpicks the values, is
 * hidden, so it never stands under "No match". */
export function Checklist({ facet, label, searchPlaceholder, options, value, onChange, onClear, searched = true }: {
  facet: string; label: string; searchPlaceholder?: string; options: FacetOption[]; value: string[]; onChange: (value: string[]) => void; onClear?: () => void; searched?: boolean
}) {
  const [search, setSearch] = useState("")
  const [highlighted, setHighlighted] = useState("")
  const [more, setMore] = useState(false)
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null)
  const syncMore = () => {
    setMore(listEl !== null && listEl.scrollHeight > listEl.clientHeight + 14 && listEl.scrollTop + listEl.clientHeight < listEl.scrollHeight - 14)
  }
  useLayoutEffect(() => {
    if (!listEl) return
    const check = () => setMore(listEl.scrollHeight > listEl.clientHeight + 14 && listEl.scrollTop + listEl.clientHeight < listEl.scrollHeight - 14)
    check()
    const raf = requestAnimationFrame(check)
    const observer = new ResizeObserver(check)
    observer.observe(listEl)
    if (listEl.firstElementChild) observer.observe(listEl.firstElementChild)
    return () => { cancelAnimationFrame(raf); observer.disconnect() }
  }, [listEl, search, options.length])
  /* From the top each time, with no row highlighted until cmdk takes the first, or it scrolls to the last search's. */
  const searchFor = (text: string) => {
    setSearch(text)
    setHighlighted("")
    listEl?.scrollTo({ top: 0 })
  }
  const sections = (search === "" ? [options.filter((o) => !o.other), options.filter((o) => o.other)] : [found(options, search)]).filter((s) => s.length > 0)
  return (
    <Menu shouldFilter={false} highlighted={highlighted} onHighlight={setHighlighted}>
      {searched && <ListSearch placeholder={searchPlaceholder ?? label} value={search} onValueChange={searchFor} />}
      {/* What's left of the screen after the search and Clear. Sized so the "No servers" group header and first rows stay clear of the bottom edge. */}
      <div className="relative">
        <CommandList ref={setListEl} onScroll={syncMore} className="max-h-[min(22rem,calc(var(--radix-popover-content-available-height)-6rem))] pb-2">
          <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>
          {sections.map((section, i) => (
            <Fragment key={i}>
              {i > 0 && <CommandSeparator />}
              <CommandGroup heading={i > 0 ? "No servers" : undefined}>
                {section.map((o) => {
                  const on = value.includes(o.value)
                  return (
                    <CommandItem key={o.value} value={rowOf(o)} aria-checked={on} className={cn("[&>svg:last-child]:hidden", o.other && !on && "text-muted-foreground")}
                      onSelect={() => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])}>
                      <Checkbox checked={on} tabIndex={-1} aria-hidden className="pointer-events-none" />
                      <Drawn facet={facet} drawing={o.drawing} />
                      <span className="text-muted-foreground ml-auto pl-3 tabular-nums">{o.aside}</span>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            </Fragment>
          ))}
        </CommandList>
        {more && <div aria-hidden className="from-popover via-popover/75 pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t to-transparent" />}
      </div>
      {value.length > 0 && search === "" && (
        <>
          <Separator className="my-1" />
          <Button variant="ghost" className="w-full shrink-0" onClick={() => { onChange([]); onClear?.() }}>Clear</Button>
        </>
      )}
    </Menu>
  )
}
