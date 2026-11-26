import { useState } from "react"
import { Link } from "react-router"
import { CheckIcon, ChevronsUpDownIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { NO_TRAILING_CHECK } from "@/components/exit-menu"
import { NoMatch } from "@/components/page"
import { ListSearch, Menu } from "@/components/pickers"
import { Quiet, Toned } from "@/components/status"
import { compact, listFailureWords } from "@/lib/format"
import type { RuleListId, RuleListView } from "@/lib/schema"
import { listName } from "@/lib/slots"
import { listFailing, REFRESH_FAILING } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** What a list says under its name, when there is more to it than its entries. */
function ListStatus({ list, empty }: { list: RuleListView; empty: boolean }) {
  if (empty) {
    const why = list.origin.kind === "remote" && list.origin.fetch.failureCode ? listFailureWords(list.origin.fetch.failureCode) : "No entries"
    return <Toned tone="bad">{why}</Toned>
  }
  return listFailing(list) ? <Toned tone="warn">{REFRESH_FAILING}</Toned> : null
}

/** A rule's list, picked from every list by name. Lists already used in the slot or carrying zero entries can't be picked.
 * The footer creates a new list in place or jumps to Manage rule lists. */
export function ListPicker({ value, lists, used, label, disabled, invalid = false, className, onChange, onNew }: {
  value: RuleListId | null; lists: readonly RuleListView[]; used: ReadonlySet<RuleListId>; label: string; disabled: boolean; invalid?: boolean; className?: string
  onChange: (list: RuleListId) => void; onNew: () => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [highlighted, setHighlighted] = useState("")
  const toggle = (on: boolean) => { if (!(on && disabled)) setOpen(on) }
  const close = () => { setOpen(false); setSearch("") }
  const taken = (list: RuleListView) => list.id !== value && used.has(list.id)
  /* What can be picked first, and those another rule holds after, each in the order they came. */
  const ordered = lists.toSorted((a, b) => Number(taken(a)) - Number(taken(b)))
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" role="combobox" aria-expanded={open} aria-label={label} aria-disabled={disabled || undefined} aria-invalid={invalid || undefined} className={cn("min-w-0 justify-between font-normal", className)}>
          {value === null ? <Quiet className="truncate">Select rule list</Quiet> : <span className="truncate">{listName(value, lists)}</span>}
          <ChevronsUpDownIcon className="text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={16} className="w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-2rem)] min-w-64 p-0">
        <Menu highlighted={highlighted} onHighlight={setHighlighted}>
          <ListSearch placeholder="Search" value={search} onValueChange={setSearch} />
          <CommandList className="max-h-[min(20rem,calc(var(--radix-popover-content-available-height)-6rem))]">
            {lists.length > 0 && <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>}
            <CommandGroup>
              {ordered.map((list) => {
                const held = taken(list)
                const empty = list.domainCount + list.ipCount === 0
                return (
                  <CommandItem key={list.id} value={list.id} keywords={[list.name]} disabled={held || empty} className={cn(NO_TRAILING_CHECK, "items-start")} onSelect={() => { close(); if (list.id !== value) onChange(list.id) }}>
                    <span className="flex h-[1.625em] w-3.5 shrink-0 items-center">{list.id === value && <CheckIcon className="size-3.5" aria-hidden />}</span>
                    <span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{list.name}</span><ListStatus list={list} empty={empty} /></span>
                    <Quiet className="shrink-0 tabular-nums">{held ? "Used" : compact(list.domainCount + list.ipCount)}</Quiet>
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
          <div className="mt-1 flex items-center justify-between gap-2 border-t p-1">
            <Button type="button" variant="ghost" size="sm" className="min-w-0 flex-1 justify-start font-normal" onClick={() => { close(); onNew() }}><PlusIcon />New rule list…</Button>
            <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground shrink-0 font-normal">
              <Link to="/rule-lists" onClick={close}>Manage</Link>
            </Button>
          </div>
        </Menu>
      </PopoverContent>
    </Popover>
  )
}
