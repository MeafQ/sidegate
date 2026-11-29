import { useLayoutEffect, useRef, useState } from "react"
import { Link } from "react-router"
import { CheckIcon, ChevronRightIcon, ChevronsUpDownIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { NO_TRAILING_CHECK } from "@/components/exit-menu"
import { NoMatch } from "@/components/page"
import { ListSearch, Menu, menuKeyHandOff } from "@/components/pickers"
import { Quiet, Toned } from "@/components/status"
import { compact, counted } from "@/lib/format"
import { listTrouble, listsOf, qualifiedName, shortName, sourceOf } from "@/lib/rule-sources"
import { startsList } from "@/lib/rule-text"
import type { RuleListId, RuleListView, RuleSourceView } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** What a list says under its name, when there is more to it than its entries. */
function ListStatus({ list, source }: { list: RuleListView; source: RuleSourceView | null }) {
  const trouble = listTrouble(list, source)
  return trouble === null ? null : <Toned tone={trouble.tone}>{trouble.words}</Toned>
}

/** The list picked, by its name whole. A profile's list is cut from its start as the row narrows, its profile's name muted, so its
 * own part stays in sight. */
export function ChosenName({ list, source }: { list: RuleListView; source: RuleSourceView | null }) {
  const name = qualifiedName(list, source)
  const own = shortName(list, source)
  const lead = own !== name && name.endsWith(own) ? name.slice(0, name.length - own.length) : ""
  if (lead === "") return <span className="truncate" title={name}>{name}</span>
  return <span className="truncate text-left [direction:rtl]" title={name}><span dir="ltr"><Quiet>{lead}</Quiet>{own}</span></span>
}

/** A rule's list, picked from every list by name: pasted lists and single URLs first, then each bundle and profile, folded under its
 * name until it holds the list picked, as each opening unfolds it, or the search finds one in it, which holds it open: its name folds
 * nothing then, so the fold it had comes back as the search clears. A list another rule holds, one with no entries and, as a new
 * pick, one its profile dropped can't be picked. The footer makes a new list, of what the search says when that could start one, or
 * opens Rule lists. */
export function ListPicker({ value, lists, sources, used, label, disabled, invalid = false, variant = "outline", className, onChange, onNew }: {
  value: RuleListId | null; lists: readonly RuleListView[]; sources: readonly RuleSourceView[]; used: ReadonlySet<RuleListId>; label: string; disabled: boolean; invalid?: boolean
  /** The trigger's look: an outline button of its own, or `ghost`, flush in a row that draws its own edges. */
  variant?: "outline" | "ghost"
  className?: string
  onChange: (list: RuleListId) => void; onNew: (text: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [highlighted, setHighlighted] = useState("")
  const chosen = value === null ? undefined : lists.find((l) => l.id === value)
  const chosenSource = chosen ? sourceOf(chosen, sources) : null
  const held = chosenSource && chosenSource.holds.kind !== "single" ? chosenSource.id : null
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set(held === null ? [] : [held]))
  /* Each opening unfolds the group of the list picked, whatever was folded since. */
  const toggle = (on: boolean) => {
    if (on && disabled) return
    if (on && held !== null && !unfolded.has(held)) setUnfolded(new Set([...unfolded, held]))
    setOpen(on)
  }
  const close = () => { setOpen(false); setSearch("") }
  const content = useRef<HTMLDivElement>(null)
  const toSearch = () => {
    if (matchMedia("(pointer: coarse)").matches) content.current?.focus({ preventScroll: true })
    else content.current?.querySelector<HTMLElement>("[cmdk-input]")?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => { if (open) toSearch() }, [open])
  const taken = (list: RuleListView) => list.id !== value && used.has(list.id)
  const off = (list: RuleListView) => taken(list) || list.domainCount + list.ipCount === 0 || (list.id !== value && list.state?.removedUpstream === true)
  const pick = (list: RuleListView) => { close(); if (list.id !== value) onChange(list.id) }
  const grouped = sources.filter((s) => s.holds.kind !== "single")
  const standalone = lists.filter((l) => {
    const source = sourceOf(l, sources)
    return source === null || source.holds.kind === "single"
  }).toSorted((a, b) => Number(taken(a)) - Number(taken(b)) || a.name.localeCompare(b.name))
  const searching = search.trim() !== ""
  const row = (list: RuleListView, source: RuleSourceView | null, name: string) => (
    <CommandItem key={list.id} value={list.id} keywords={[list.name, ...(source ? [source.name] : [])]} disabled={off(list)} className={cn(NO_TRAILING_CHECK, listTrouble(list, source) === null ? "items-center" : "items-start", source && source.holds.kind !== "single" && "pl-6")}
      onSelect={() => pick(list)}>
      <span className="flex h-[1.625em] w-3.5 shrink-0 items-center">{list.id === value && <CheckIcon className="size-3.5" aria-hidden />}</span>
      <span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{name}</span><ListStatus list={list} source={source} /></span>
      <Quiet className="shrink-0 tabular-nums">{taken(list) ? "Used" : compact(list.domainCount + list.ipCount)}</Quiet>
    </CommandItem>
  )
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Button type="button" variant={variant} role="combobox" aria-expanded={open} aria-label={label} aria-disabled={disabled || undefined} aria-invalid={invalid || undefined} className={cn("min-w-0 justify-between font-normal", className)}>
          {value === null ? <Quiet className="truncate">Select rule list</Quiet> : chosen ? <ChosenName list={chosen} source={chosenSource} /> : <span className="truncate">Removed list</span>}
          <ChevronsUpDownIcon className="text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      {/* On a touch screen the keyboard a focused search brings up would cover the lists, so there the menu takes the keys, as the
          Exit menu does, and a tap in the search brings the keyboard. */}
      <PopoverContent ref={content} align="start" collisionPadding={16} className="w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-2rem)] min-w-64 p-0"
        onOpenAutoFocus={(e) => { e.preventDefault(); toSearch() }}
        onKeyDown={menuKeyHandOff(search, setSearch)}>
        <Menu highlighted={highlighted} onHighlight={setHighlighted}>
          <ListSearch placeholder="Search" label="Search rule lists" value={search} onValueChange={setSearch} />
          <CommandList className="max-h-[min(20rem,calc(var(--radix-popover-content-available-height)-6rem))]">
            {lists.length > 0 && <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>}
            {standalone.length > 0 && <CommandGroup>{standalone.map((l) => row(l, sourceOf(l, sources), l.name))}</CommandGroup>}
            {grouped.map((source) => {
              const mine = listsOf(source, lists)
              if (mine.length === 0) return null
              const shown = searching || unfolded.has(source.id)
              return (
                <CommandGroup key={source.id}>
                  <CommandItem value={`source:${source.id}`} keywords={[source.name, ...mine.map((l) => l.name)]} aria-expanded={shown} className={NO_TRAILING_CHECK}
                    onSelect={() => { if (!searching) setUnfolded((was) => { const next = new Set(was); if (next.has(source.id)) next.delete(source.id); else next.add(source.id); return next }) }}>
                    <ChevronRightIcon aria-hidden className={cn("text-muted-foreground size-3.5 transition-transform", shown && "rotate-90")} />
                    <span className="min-w-0 flex-1 truncate font-medium">{source.name}</span>
                    <Quiet className="shrink-0 tabular-nums">{counted(mine.length, "list")}</Quiet>
                  </CommandItem>
                  {shown && mine.map((l) => row(l, source, shortName(l, source)))}
                </CommandGroup>
              )
            })}
          </CommandList>
          <div className="mt-1 flex items-center justify-between gap-2 border-t p-1">
            <Button type="button" variant="ghost" size="sm" className="min-w-0 flex-1 justify-start font-normal" onClick={() => { const text = startsList(search) ? search.trim() : ""; close(); onNew(text) }}><PlusIcon />New rule list…</Button>
            <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground shrink-0 font-normal">
              <Link to="/rule-lists" onClick={close}>Manage</Link>
            </Button>
          </div>
        </Menu>
      </PopoverContent>
    </Popover>
  )
}
