import { Link } from "react-router"
import { PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { NoMatch } from "@/components/page"
import { Picker, PickerContent, PickerItem, PickerList, PickerTrigger, usePicker } from "@/components/pickers"
import { Quiet, Toned } from "@/components/status"
import { compact, counted } from "@/lib/format"
import { listTrouble, listsOf, qualifiedName, shortName, sourceOf } from "@/lib/rule-sources"
import { startsList } from "@/lib/rule-text"
import type { RuleListId, RuleListView, RuleSourceView } from "@/lib/schema"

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

/** A rule's list, picked from every list by name: pasted lists and single URLs first, then each bundle's and profile's under its
 * name, as the Exit menu's sections stand. A list another rule holds, one with no entries and, as a new pick, one its profile
 * dropped can't be picked. The footer makes a new list, of what the search says when that could start one, or opens Rule lists.
 * `disabled`: the rule takes no edit now, so the picker opens no more. */
export function ListPicker({ value, lists, sources, used, label, disabled, variant = "outline", className, onChange, onNew }: {
  value: RuleListId | null; lists: readonly RuleListView[]; sources: readonly RuleSourceView[]; used: ReadonlySet<RuleListId>; label: string; disabled: boolean
  /** The trigger's look: an outline button of its own, or `ghost`, flush in a row that draws its own edges. */
  variant?: "outline" | "ghost"
  className?: string
  onChange: (list: RuleListId) => void; onNew: (text: string) => void
}) {
  const chosen = value === null ? undefined : lists.find((l) => l.id === value)
  return (
    <Picker busy={disabled}>
      <PickerTrigger variant={variant} label={label} className={className}>
        {value === null ? <Quiet className="truncate">Select rule list</Quiet> : chosen ? <ChosenName list={chosen} source={sourceOf(chosen, sources)} /> : <span className="truncate">Removed list</span>}
      </PickerTrigger>
      <ListOptions value={value} lists={lists} sources={sources} used={used} onChange={onChange} onNew={onNew} />
    </Picker>
  )
}

/** The rule list picker's popover: its search, the lists, and its footer. With no list at all, it says so over the footer. */
function ListOptions({ value, lists, sources, used, onChange, onNew }: Pick<Parameters<typeof ListPicker>[0], "value" | "lists" | "sources" | "used" | "onChange" | "onNew">) {
  const { search, setOpen } = usePicker()
  const close = () => setOpen(false)
  const taken = (list: RuleListView) => list.id !== value && used.has(list.id)
  const off = (list: RuleListView) => taken(list) || list.domainCount + list.ipCount === 0 || (list.id !== value && list.state?.removedUpstream === true)
  const pick = (list: RuleListView) => { close(); if (list.id !== value) onChange(list.id) }
  const grouped = sources.filter((s) => s.holds.kind !== "single")
  const standalone = lists.filter((l) => {
    const source = sourceOf(l, sources)
    return source === null || source.holds.kind === "single"
  }).toSorted((a, b) => Number(taken(a)) - Number(taken(b)) || a.name.localeCompare(b.name))
  const row = (list: RuleListView, source: RuleSourceView | null, name: string) => (
    <PickerItem key={list.id} current={list.id === value} value={list.id} keywords={[list.name, ...(source ? [source.name] : [])]} disabled={off(list)}
      className={listTrouble(list, source) === null ? "items-center" : "items-start"} onSelect={() => pick(list)}
      aside={<Quiet className="shrink-0 tabular-nums">{taken(list) ? "Used" : compact(list.domainCount + list.ipCount)}</Quiet>}>
      <span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{name}</span><ListStatus list={list} source={source} /></span>
    </PickerItem>
  )
  return (
    <PickerContent floor="20rem">
      <PickerList label="Rule lists"
        empty={lists.length === 0 ? <Quiet className="block px-2.5 py-2 text-xs">No rule lists yet</Quiet> : <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch /></CommandEmpty>}
        footer={(
          <>
            <Button type="button" variant="ghost" size="sm" className="min-w-0 flex-1 justify-start font-normal" onClick={() => { const text = startsList(search) ? search.trim() : ""; close(); onNew(text) }}><PlusIcon />New rule list…</Button>
            <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground shrink-0 font-normal">
              <Link to="/rule-lists" onClick={close}>Rule lists</Link>
            </Button>
          </>
        )}>
        {standalone.length > 0 && <CommandGroup>{standalone.map((l) => row(l, sourceOf(l, sources), l.name))}</CommandGroup>}
        {grouped.map((source) => {
          const mine = listsOf(source, lists)
          if (mine.length === 0) return null
          return (
            <CommandGroup key={source.id} heading={<span className="flex items-baseline gap-2"><span className="min-w-0 flex-1 truncate">{source.name}</span><span className="shrink-0 font-normal tabular-nums">{counted(mine.length, "list")}</span></span>}>
              {mine.map((l) => row(l, source, shortName(l, source)))}
            </CommandGroup>
          )
        })}
      </PickerList>
    </PickerContent>
  )
}
