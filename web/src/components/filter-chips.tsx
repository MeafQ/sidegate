import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react"
import { ListFilterIcon, PlusIcon, XIcon, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { ButtonGroup } from "@/components/ui/button-group"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Checklist, Drawn, TickRows, type Drawing, type FacetOption } from "@/components/facet"
import { Toolbar } from "@/components/page"
import { CLOSING_TAKES_NOTHING, menuKeyHandOff, takeKeys } from "@/components/pickers"
import { Quiet } from "@/components/status"
import { hasRegion, matchedRegion, toggleRegion, type CountryRegion } from "@/lib/countries"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** One saved condition. Is any of nothing isn't set. Is none of nothing is, and passes everything. */
export type Among = { not: boolean; values: string[] }
export const NOT_SET: Among = { not: false, values: [] }

/** What a name must match and what it must not. An empty side isn't set. */
export type Pattern = { include: string; exclude: string }

const conditionSet = ({ not, values }: { not: boolean; values: unknown[] }) => not || values.length > 0

/** An editor's search, held by its popover, which empties it as it closes and as its tab changes. */
type Search = { search: string; setSearch: (search: string) => void }

/** Every filter the server table offers. Each opens from its column's header, and all from the chip line's Filter button. `box` is
 * a group's box column: whether each server is ticked in the group. */
export type FieldKey = "name" | "status" | "country" | "source" | "protocol" | "box"
/** What a group's rule can hold. A status is only how a server is now, so no rule saves one. */
export type RuleKey = "name" | "country" | "source" | "protocol" | "box"

type SetValue<K> = { kind: "set"; key: K; value: Among; held?: boolean; onChange: (value: Among) => void }
/** One value or none, as a box condition is. */
type OneValue<K> = { kind: "one"; key: K; value: string | null; held?: boolean; onChange: (value: string | null) => void }
/** `refusal`: why the daemon can't read the pattern, said in its editor, its chips ringed. */
type PatternValue<K> = { kind: "pattern"; key: K; value: Pattern; refusal?: string | null; held?: boolean; onChange: (value: Pattern) => void }
/** A filter as a tab holds it: a set of values, one value, or a pattern pair. The table adds the rest from the column it filters.
 * `held`: it takes no edit now, as a new group's while its create is out, so its header, its chips and their × are disabled. */
export type FieldValue<K extends FieldKey = FieldKey> = SetValue<K> | OneValue<K> | PatternValue<K>

/** A filter as the table offers it: its label, a set's or a one's values drawn as its column's cells draw them, and the sets of
 * values a set's one press picks, `presets`. */
export type FilterField =
  | SetValue<FieldKey> & { label: string; options: FacetOption[]; presets?: readonly CountryRegion[]; searched?: false }
  | OneValue<FieldKey> & { label: string; options: FacetOption[] }
  | PatternValue<FieldKey> & { label: string }

type Side = keyof Pattern
const SIDE_WORDS: Record<Side, string> = {
  get include() { return t("filter.matches") },
  get exclude() { return t("filter.doesntMatch") },
}

/** Is none of nothing excludes nothing, so it says it lets everything through until a value is picked. */
const verbOf = ({ not, values }: Among) => (not
  ? (values.length === 0 ? t("filter.verb.isAny") : values.length === 1 ? t("filter.verb.isNot") : t("filter.verb.isNoneOf"))
  : values.length > 1 ? t("filter.verb.isAnyOf") : t("filter.verb.is"))

function isSet(field: FieldValue): boolean {
  switch (field.kind) {
    case "set": return conditionSet(field.value)
    case "one": return field.value !== null
    case "pattern": return field.value.include !== "" || field.value.exclude !== ""
  }
}
export const anySet = (fields: FieldValue[]) => fields.some(isSet)

/** Unsets every filter that is set. */
export function clearFields(fields: FieldValue[]) {
  for (const field of fields.filter(isSet)) {
    if (field.kind === "set") field.onChange(NOT_SET)
    else if (field.kind === "one") field.onChange(null)
    else field.onChange({ include: "", exclude: "" })
  }
}

/** A set's tick list under "is any of / is none of", and its presets where it has them, which give way to what a search finds, so
 * its matches stand over a phone's keyboard. A short set has no search (`searched`). */
function SetEditor({ field, search, setSearch }: { field: Extract<FilterField, { kind: "set" }> } & Search) {
  const { label } = field
  const counts = new Map(field.options.map((o) => [o.value, typeof o.aside === "number" ? o.aside : 0]))
  const visiblePresets = search !== "" ? [] : (field.presets ?? []).filter((preset) => {
    const active = hasRegion(field.value.values, preset)
    const count = preset.codes.reduce((sum, code) => sum + (counts.get(code) ?? 0), 0)
    return active || count > 0
  })
  const ticks = {
    facet: field.key, label, options: field.options, value: field.value.values, set: conditionSet(field.value),
    onChange: (values: string[]) => field.onChange({ ...field.value, values }), onClear: () => field.onChange(NOT_SET),
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <ToggleGroup type="single" variant="outline" size="sm" spacing={0} aria-label={t("filter.conditionLabel", { label })} value={field.value.not ? "none" : "any"} className="mx-2.5 shrink-0"
        onValueChange={(v) => { if (v) field.onChange({ ...field.value, not: v === "none" }) }}>
        <ToggleGroupItem value="any">{t("filter.verb.isAnyOf")}</ToggleGroupItem>
        <ToggleGroupItem value="none">{t("filter.verb.isNoneOf")}</ToggleGroupItem>
      </ToggleGroup>
      {visiblePresets.length > 0 && (
        <div role="group" aria-label={t("filter.regions")} className="mx-2.5 flex shrink-0 flex-wrap gap-1">
          {visiblePresets.map((preset) => {
            const active = hasRegion(field.value.values, preset)
            return (
              <Button key={preset.label} type="button" size="xs" variant={active ? "secondary" : "outline"} aria-pressed={active} className={cn("h-6 px-2 text-xs font-normal", active && "border-foreground/20 font-medium")}
                onClick={() => field.onChange({ ...field.value, values: toggleRegion(field.value.values, preset) })}>{preset.label}</Button>
            )
          })}
        </div>
      )}
      {field.searched === false ? <TickRows {...ticks} /> : <Checklist {...ticks} search={search} onSearchChange={setSearch} />}
    </div>
  )
}

/** A one-value filter's values, as the box column's Selected and Not selected: one choice of the two, with its count, or neither,
 * which a press on the chosen one goes back to. */
function OneEditor({ field }: { field: Extract<FilterField, { kind: "one" }> }) {
  const first = field.options.find((o) => o.value === field.value) ?? field.options[0]
  return (
    <ToggleGroup type="single" variant="outline" size="sm" spacing={0} aria-label={field.label} value={field.value ?? ""} className="mx-2.5 mb-2.5"
      onValueChange={(v) => field.onChange(v === "" ? null : v)}>
      {field.options.map((o) => <ToggleGroupItem key={o.value} value={o.value} data-picker-focus={o === first || undefined} className="tabular-nums">{o.drawing.words} ({o.aside})</ToggleGroupItem>)}
    </ToggleGroup>
  )
}

/** The two-way toggle every set filter has, matches or doesn't match, above one pattern field. Turning it carries the pattern
 * across; where a saved rule holds both, it shows the other side's own. */
function PatternEditor({ field }: { field: Extract<FilterField, { kind: "pattern" }> }) {
  const { label, value, onChange } = field
  const [side, setSide] = useState<Side>(value.include === "" && value.exclude !== "" ? "exclude" : "include")
  const turn = (to: Side) => {
    if (to === side) return
    setSide(to)
    if (value[to] === "") onChange({ ...value, [to]: value[side], [side]: "" })
  }
  return (
    <div className="flex flex-col gap-2 px-2.5 pb-2.5">
      <ToggleGroup type="single" variant="outline" size="sm" spacing={0} aria-label={t("filter.conditionLabel", { label })} value={side} onValueChange={(v) => { if (v) turn(v as Side) }}>
        <ToggleGroupItem value="include">{SIDE_WORDS.include}</ToggleGroupItem>
        <ToggleGroupItem value="exclude">{SIDE_WORDS.exclude}</ToggleGroupItem>
      </ToggleGroup>
      <Input data-picker-focus className="h-7 font-mono" aria-label={`${label} ${SIDE_WORDS[side]}`} placeholder={t("filter.placeholderRegex")} spellCheck={false}
        aria-invalid={field.refusal ? true : undefined} aria-describedby={field.refusal ? `${field.key}-refused` : undefined}
        value={value[side]} onChange={(e) => onChange({ ...value, [side]: e.target.value })} />
      {field.refusal && <FieldError id={`${field.key}-refused`} className="-mt-1">{field.refusal}</FieldError>}
    </div>
  )
}

/** Filters in one popover, a tab for each when there are several: a column's, or all of a tab's. A tab of its own empties the
 * search. Only an editor's list gives way to a short screen. */
function Editors({ fields, search, setSearch }: { fields: FilterField[] } & Search) {
  const [open, setOpen] = useState<string>(() => (fields.find(isSet) ?? fields[0]).key)
  const field = fields.find((f) => f.key === open) ?? fields[0]
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 pt-2.5">
      {fields.length > 1 && (
        <ToggleGroup type="single" variant="outline" size="sm" spacing={0} aria-label={t("filter.title")} value={field.key} className="mx-2.5 max-w-[calc(100%-1.25rem)] shrink-0" onValueChange={(v) => { if (v) { setOpen(v); setSearch("") } }}>
          {/* A set filter's dot stands under its word, inside the tab, so five tabs fit the popover with any dots. Where they don't, as
            * under large text, each word gives way and is cut, so no tab stands past the popover's edge. */}
          {fields.map((f) => <ToggleGroupItem key={f.key} aria-description={isSet(f) ? t("filter.activeFilter") : undefined} className="relative min-w-0 shrink" value={f.key}><span className="truncate">{f.label}</span>{isSet(f) && <span aria-hidden className="bg-brand absolute bottom-0.5 left-1/2 size-1 -translate-x-1/2 rounded-full" />}</ToggleGroupItem>)}
        </ToggleGroup>
      )}
      {field.kind === "pattern" ? <PatternEditor key={field.key} field={field} /> : field.kind === "one" ? <OneEditor key={field.key} field={field} /> : <SetEditor key={field.key} field={field} search={search} setSearch={setSearch} />}
    </div>
  )
}

/** Where an editor's keys start: its search, its field, its first box or its choice, as a picker's do (`takeKeys`). */
const FIRST_STOP = "[data-picker-focus], [cmdk-input]"

/** A filter's editors in a popover, which keys and presses reach as a picker's do: the editor's first stop takes the keys as it
 * opens, or under a finger its frame, and fading out it takes nothing (`CLOSING_TAKES_NOTHING`). */
function EditorPopover({ fields, open, onOpenChange, children }: { fields: FilterField[]; open?: boolean; onOpenChange?: (open: boolean) => void; children: ReactNode }) {
  const [search, setSearch] = useState("")
  const content = useRef<HTMLDivElement>(null)
  return (
    <Popover open={open} onOpenChange={(on) => { if (!on) setSearch(""); onOpenChange?.(on) }}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent ref={content} align="start" className="w-80 gap-0 overflow-hidden p-0 max-sm:w-[calc(100vw-2rem)]" onOpenAutoFocus={(e) => { e.preventDefault(); takeKeys(content.current, FIRST_STOP) }}
        onKeyDown={menuKeyHandOff(search, setSearch)} {...CLOSING_TAKES_NOTHING}>
        <Editors fields={fields} search={search} setSearch={setSearch} />
      </PopoverContent>
    </Popover>
  )
}

/** A column's header that opens its filters: its label, cut inside its column, or over a narrow column `icon`, then the filter mark
 * every filter header has, both 4px in from the button's edges, and the label as its title. A set filter draws the header as a
 * brand-tinted pill with neutral foreground text, icon, and filter mark so active columns read consistently across icon and text headers, its chip
 * above the table saying what it is. On a page under 30rem a narrow column's header is its icon (badged with a brand dot when active)
 * and opens nothing: the chip line's Filter opens it. */
const ACTIVE_HEADER = "bg-brand-tint text-foreground ring-1 ring-inset ring-brand/45 hover:bg-brand/18 dark:bg-brand/15 dark:ring-brand/50 dark:hover:bg-brand/22"
const ACTIVE_CHIP = "bg-brand-tint border-brand/45 text-foreground hover:bg-brand/18 dark:bg-brand/15 dark:border-brand/50 dark:hover:bg-brand/22"

export function FilterHeader({ label, fields, icon: Icon }: { label: string; fields: FilterField[]; icon?: LucideIcon }) {
  const on = anySet(fields)
  const Mark = Icon ?? ListFilterIcon
  const button = (
    <Button variant="ghost" data-active={on || undefined} aria-description={on ? t("filter.activeFilter") : undefined} className={cn(Icon ? "gap-0 px-[1px] @max-[30rem]/main:hidden" : "-ml-2 max-w-full min-w-0", on ? ACTIVE_HEADER : "text-inherit")} aria-label={t("filter.filterServersBy", { label })} title={Icon ? label : undefined}
      disabled={held(fields)} {...(fields.length === 0 && { "aria-disabled": true, tabIndex: -1 })}>
      {!Icon && <span className="truncate">{label}</span>}<Mark className={cn("size-3.5", on ? "text-foreground" : "text-muted-foreground")} />
      {Icon && <ListFilterIcon aria-hidden className={cn("size-2", on ? "text-foreground" : "text-muted-foreground")} />}
    </Button>
  )
  /* Drawn before the tab is read, it stands where it will and opens nothing. */
  const control = fields.length === 0 ? button : <EditorPopover fields={fields}>{button}</EditorPopover>
  if (!Icon) return control
  return (
    <>
      {control}
      <span aria-hidden data-slot="header-mark" data-active={on || undefined} className="relative flex h-7 w-3.5 items-center @min-[30rem]/main:hidden">
        <Icon className={cn("size-3.5", on ? "text-foreground" : "text-muted-foreground")} />
        {on && <span className="bg-brand absolute top-1 -right-0.5 size-1.5 rounded-full" />}
      </span>
    </>
  )
}

const oneDrawing = (field: Extract<FilterField, { kind: "one" }>): Drawing => {
  const value = field.value ?? ""
  return field.options.find((x) => x.value === value)?.drawing ?? { words: value }
}

/** What a chip says: a pattern as the regex it is, a set as its values drawn, a one as its value's words. */
function readout(field: FilterField, side?: Side): ReactNode {
  if (field.kind === "pattern") return <><span className="text-muted-foreground">{field.label} {SIDE_WORDS[side as Side]}</span> <span className="font-mono">{field.value[side as Side]}</span></>
  if (field.kind === "one") return <Drawn facet={field.key} drawing={oneDrawing(field)} />
  const preset = field.presets && matchedRegion(field.value.values)
  if (preset) return <><span className="text-muted-foreground">{field.label} {verbOf(field.value)}</span> {preset.label}</>
  const chosen = field.value.values.map((v) => <Drawn key={v} facet={field.key} drawing={field.options.find((x) => x.value === v)?.drawing ?? { words: t("filter.removed") }} />)
  return <><span className="text-muted-foreground">{field.label} {verbOf(field.value)}</span> {chosen.length > 2 ? t("filter.nSelected", { n: chosen.length }) : chosen}</>
}

/** Every one of the filters takes no edit now. */
const held = (fields: FilterField[]) => fields.length > 0 && fields.every((f) => f.held === true)

type Chip = { id: string; field: FilterField; side?: Side }
const chipsOf = (field: FilterField): Chip[] => field.kind !== "pattern" ? [{ id: field.key, field }]
  : (["include", "exclude"] as const).map((side) => ({ id: `${field.key}:${side}`, field, side }))
const chipSet = ({ field, side }: Chip) => (side ? field.kind === "pattern" && field.value[side] !== "" : isSet(field))
function cleared({ field, side }: Chip) {
  if (field.kind === "set") field.onChange(NOT_SET)
  else if (field.kind === "one") field.onChange(null)
  else field.onChange({ ...field.value, [side as Side]: "" })
}

/** What ends a chip line, at its right: what acts on the filters, as Save as group, then how many servers they hold or show,
 * which keeps its place there. Wrapped on wide, they stay together at the right; on narrow, the count pins beside Search on
 * row 1 so it never takes a row of its own, while any action stays after the chips. */
export function LineEnd({ count, children }: { count: string | null; children?: ReactNode }) {
  const hasAction = children !== null && children !== undefined && children !== false
  if (count === null && !hasAction) return null
  return (
    <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 @max-row/main:contents">
      {hasAction && <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 @max-row/main:ml-auto">{children}</div>}
      {count !== null && <Quiet className="shrink-0 tabular-nums @max-row/main:-order-2 @max-row/main:-mb-2">{count}</Quiet>}
    </div>
  )
}

/** A server toolbar's Search, Filter button, active filter chips, and `LineEnd` in one flat wrapping flow. On wide (`@row/main`),
 * chips flow beside Search and wrap flush-left beneath it with no stranded Filter button or wasted column; on narrow
 * (`@max-row/main`), Search and the count share row 1 and Filter with its chips wrap below. A chip stays while its editor is
 * open, and a chip wider than the screen is cut before its ×, so every × stays in reach. `filterRef` is Filter's button, which
 * takes the keys when what held them goes. */
export function FilterLine({ search, fields, end, filterRef }: { search: ReactNode; fields: FilterField[]; end?: ReactNode; filterRef?: Ref<HTMLButtonElement> }) {
  const [editing, setEditing] = useState<string | null>(null)
  const chips = fields.flatMap(chipsOf).filter((c) => chipSet(c) || editing === c.id)
  const line = useRef<HTMLDivElement>(null)
  /* A chip that goes with the keys on it or in its editor, by its × or its editor closed on nothing set, gives them to the chip that
   * took its place, else the one before it, else Filter. `keyed` is the chip the keys were last in. */
  const shown = useRef<string[]>([])
  const keyed = useRef<string | null>(null)
  useLayoutEffect(() => {
    const was = shown.current
    shown.current = chips.map((c) => c.id)
    const gone = keyed.current === null ? -1 : was.indexOf(keyed.current)
    const active = document.activeElement
    if (gone === -1 || shown.current.includes(was[gone]) || (active !== null && active !== document.body)) return
    keyed.current = null
    const edits = [...line.current?.querySelectorAll<HTMLElement>("[data-chip-edit]:not(:disabled)") ?? []]
    const to = edits[Math.min(gone, edits.length - 1)] ?? line.current?.querySelector<HTMLElement>("[data-filter-add]:not(:disabled)")
    to?.focus()
  })
  return (
    <Toolbar ref={line} role="group" aria-label={t("filter.filters")} className="@max-row/main:[&>[data-slot=input-group]]:-order-3 @max-row/main:[&>[data-slot=input-group]]:-mb-2" onFocusCapture={() => { keyed.current = null }}>
      {search}
      <span aria-hidden className="hidden @max-row/main:-order-1 @max-row/main:block @max-row/main:h-0 @max-row/main:basis-full" />
      {fields.length === 0 ? <Button ref={filterRef} variant="outline" className="shrink-0" aria-disabled tabIndex={-1}><PlusIcon />{t("filter.title")}</Button> : (
        <EditorPopover fields={fields}>
          <Button ref={filterRef} data-filter-add variant="outline" className="shrink-0" disabled={held(fields)}><PlusIcon />{t("filter.title")}</Button>
        </EditorPopover>
      )}
      {chips.map((chip) => {
        /* A refused chip takes the stock invalid ring, the whole chip, its × too; an active valid chip shares the header's brand tint. */
        const refused = chip.field.kind === "pattern" && chip.field.refusal ? true : undefined
        const active = chipSet(chip) && !refused
        const chipLabel = `${chip.field.label}${chip.side ? ` ${SIDE_WORDS[chip.side]}` : ""}`
        return (
          <ButtonGroup key={chip.id} className="max-w-full min-w-0" onFocus={() => { keyed.current = chip.id }} aria-label={t("filter.chipLabel", { label: chipLabel })}>
            <EditorPopover fields={[chip.field]} open={editing === chip.id} onOpenChange={(on) => setEditing(on ? chip.id : null)}>
              <Button data-chip-edit variant="outline" aria-invalid={refused} disabled={chip.field.held} className={cn("flex max-w-80 min-w-0 shrink items-center gap-1 overflow-hidden font-normal pointer-coarse:h-field", active && ACTIVE_CHIP)} aria-label={chip.field.kind === "one" ? t("filter.editChipOneLabel", { label: chipLabel, value: oneDrawing(chip.field).words }) : t("filter.editChipLabel", { label: chipLabel })}>
                <span className="flex min-w-0 items-center gap-1 truncate">{readout(chip.field, chip.side)}</span>
              </Button>
            </EditorPopover>
            {/* Joined to its chip: on touch its hit area grows up and down, never into the chip's. */}
            <Button variant="outline" size="icon" aria-invalid={refused} disabled={chip.field.held} className={cn("shrink-0 pointer-coarse:size-field pointer-coarse:after:inset-x-0", active && ACTIVE_CHIP)} aria-label={t("filter.removeChipLabel", { label: chipLabel })} onClick={() => { cleared(chip); setEditing(null) }}><XIcon /></Button>
          </ButtonGroup>
        )
      })}
      {end}
    </Toolbar>
  )
}
