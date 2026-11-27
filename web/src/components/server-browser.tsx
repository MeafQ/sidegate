import { startTransition, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { SearchIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { TableBody } from "@/components/ui/table"
import { anySet, clearFields, FilterLine, type FieldValue, type FilterField, type RuleKey } from "@/components/filter-chips"
import type { Busy } from "@/components/group-form"
import type { Exitable } from "@/components/nav"
import { NoMatch, ReadFailed, Toolbar, type Read } from "@/components/page"
import { ServerDetails } from "@/components/server-details"
import { COLUMNS, FACET_OF, HeadingRow, NO_OPTIONS, PendingRows, ServerRow, ServerTable, headerOf, optionsOf, passes, sourceName, tallied, type Column, type Names } from "@/components/server-table"
import { SkippedMark, type SkippedFix } from "@/components/source-heading"
import { useCoarseNow } from "@/lib/clock"
import { PROTOCOL_WORDS, TRANSPORT_WORDS, countryName } from "@/lib/format"
import { skippedOf } from "@/lib/feed"
import { RATING_WORDS, STANDING_WORDS, rate, serverStanding } from "@/lib/health"
import { feedOrder } from "@/lib/outbound"
import { groupsByHome, sectionsOf, type Section } from "@/lib/sections"
import type { Exit, ServerView, SlotView, SourceView, View } from "@/lib/schema"
import { carryExit, carryName, defaultRoute, exitWords, listName, routesOf, type Carry } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** Whether an Exit is this source or group. */
const isExit = (row: Exitable, exit: Exit) =>
  row.kind === "source" ? exit.kind === "source" && exit.source === row.source.id : exit.kind === "group" && exit.group === row.group.id

/** The servers routes are on right now through this source or group. */
const inUseThrough = (row: Exitable, slots: SlotView[], splitRoutes: View["splitRoutes"]) =>
  new Set(slots.flatMap((slot) => routesOf(slot, splitRoutes)).flatMap(({ exit, appliedServer }) => (isExit(row, exit) && appliedServer ? [appliedServer] : [])))

/** Which routes a server carries, and through what: a slot by its name, a rule by its slot's and its list's, and the pool a
 * route goes through. Group or source membership alone isn't use. On `here`'s own tab, a route whose Exit is `here` names no pool. */
function carrying(server: ServerView, slots: SlotView[], view: View, here?: Exitable): Carry[] {
  return slots.flatMap((slot) => [{ ...defaultRoute(slot, view.splitRoutes), slot: slot.name, rule: null }, ...slot.rules.map((rule) => ({ ...rule, slot: slot.name, rule: listName(rule.list, view.ruleLists) }))]).flatMap(({ exit, appliedServer, slot, rule }): Carry[] => {
    const words = exitWords(exit, view.groups, view.sources, new Map(), view.splitRoutes)
    if (exit.kind === "server") return exit.server === server.id ? [{ slot, rule, via: null, exit: null }] : []
    if (appliedServer !== server.id) return []
    const gone = (exit.kind === "group" && !view.groups.some((g) => g.id === exit.group)) || (exit.kind === "source" && !view.sources.some((s) => s.id === exit.source))
    const named = !(gone || exit.kind === "direct" || exit.kind === "block" || (here && isExit(here, exit)))
    return [{ slot, rule, via: named ? words : null, exit: words }]
  })
}

/** A row's carries, the same array while they say the same, so a row draws again only when what it carries moved. */
function useKeptCarries(fresh: Map<ServerView["id"], Carry[]>): ReadonlyMap<ServerView["id"], readonly Carry[]> {
  const keep = (was: ReadonlyMap<ServerView["id"], readonly Carry[]>) =>
    new Map([...fresh].map(([id, carries]) => { const old = was.get(id); return [id, old && JSON.stringify(old) === JSON.stringify(carries) ? old : carries] as const }))
  const [kept, setKept] = useState(() => ({ fresh, carries: keep(new Map()) }))
  if (kept.fresh === fresh) return kept.carries
  const carries = keep(kept.carries)
  setKept({ fresh, carries })
  return carries
}

const NO_CARRIES: readonly Carry[] = []

/** What makes a group of the filters, which stands as a button while it takes no press: the surface, dashed edge and muted ink at
 * full strength every filled button that can't act has (index.css), not the half strength that fades an outline one below a
 * readable contrast, its fill held over the outline's dark hover, and its title, which says why, still under the pointer. Its span
 * takes no box, so the button stays an item of the chip line. */
const SAVES_NOT = "contents [&>button:disabled]:pointer-events-auto [&>button:disabled]:cursor-default [&>button:disabled]:opacity-100 [&>button:disabled]:text-muted-foreground [&>button:disabled]:bg-[color-mix(in_oklch,var(--muted)_55%,var(--background))]! [&>button:disabled]:border-dashed [&>button:disabled]:border-[color-mix(in_oklab,var(--border)_90%,var(--foreground)_15%)] [&>button:disabled]:shadow-none"
function SavesNot({ children }: { children: ReactNode }) {
  return <span className={SAVES_NOT}>{children}</span>
}

/** The filters that hide rows and are never saved: All servers'. */
export type ViewKey = "name" | "status" | "country" | "source" | "protocol"

/** What a tab's rule filters do, all alike, so a tab can't mix a filter that hides with one that saves. On All servers they
 * hide rows and nothing saves them, and `end` can make a group of them, given how many servers they match once the list is read. On a group's tab they are its saved rule, the box
 * column's among them: they dim the rows it leaves out, and `end` saves it. Hiding rows there is the search's alone. A source's
 * tab has none. */
type Filters =
  | { kind: "view"; fields: FieldValue<ViewKey>[]; end: (matches: number | null) => ReactNode; named: ReadonlySet<string> | null }
  | { kind: "rule"; fields: FieldValue<RuleKey>[]; end: ReactNode }

/** A group's boxes: whether each server's row stands dimmed, whether it is ticked, whether its box is busy, and the click that
 * ticks or unticks it. */
type Box = { dimmed: (s: ServerView) => boolean; isTicked: (s: ServerView) => boolean; busy: (s: ServerView) => Busy | undefined; tick: (s: ServerView) => void; control: (s: ServerView) => string }

/** Each tab's one order. No header changes it, and nothing saves it. Rows that tie keep feed order. */
export type Order =
  /** All servers: best first by score, a server with no score last. */
  | { kind: "best" }
  /** A group's tab: the members its rule held when it was saved, in the daemon's order, then the rows it leaves out. So neither an
   * edit nor a tick moves a row until the rule is saved. */
  | { kind: "group"; order: ServerView["id"][]; saved: (s: ServerView) => boolean }
  /** A source's tab: feed order, under its config headings where it has them. */
  | { kind: "feed" }
export const BEST: Order = { kind: "best" }
export const FEED: Order = { kind: "feed" }

/** Infinity, a value a row lacks, ties with itself and goes after every number. */
const ascending = (x: number, y: number) => (x === y ? 0 : x - y)

function arranged(rows: ServerView[], order: Order, view: View): ServerView[] {
  const feed = feedOrder(view)
  if (order.kind === "feed") return rows.toSorted(feed)
  const at = new Map(order.kind === "group" ? order.order.map((id, i) => [id, i]) : [])
  const key = (s: ServerView): [number, number] => order.kind === "best" ? [0, s.health.score ?? Infinity]
    : order.saved(s) ? [0, at.get(s.id) ?? Infinity] : [1, 0]
  return rows.toSorted((a, b) => {
    const [x, y] = [key(a), key(b)]
    return ascending(x[0], y[0]) || ascending(x[1], y[1]) || feed(a, b)
  })
}

/** What a row says, as the search reads it, so anything in sight can find it. Only words: a flag is no text to match. */
const searchText = (s: ServerView, sources: readonly SourceView[], uses: readonly Carry[]) => [
  s.label, countryName(s.country.code), s.country.code, PROTOCOL_WORDS[s.protocol], s.protocol, TRANSPORT_WORDS[s.transport], RATING_WORDS[rate(s).rating],
  STANDING_WORDS[serverStanding(s)],
  sources.find((x) => x.id === s.source)?.name, ...s.seen.flatMap((seen) => [seen.config, seen.tag]), ...uses.flatMap((c) => [carryName(c), carryExit(c)]),
].filter((x): x is string => typeof x === "string").join(" ").toLowerCase()

/** The function `fn` last drew with, as one function for as long as the component stands, for a child that draws again only when
 * what it is given moves. */
function useLatest<A extends unknown[]>(fn: ((...args: A) => void) | undefined): (...args: A) => void {
  const latest = useRef(fn)
  useLayoutEffect(() => { latest.current = fn })
  return useCallback((...args: A) => latest.current?.(...args), [])
}

/** Search and the table over some servers, in the tab's `order`, with the filters `filters` holds. The search is a view, never
 * saved. `box` gives a group's tab its box column: the servers not in the group show muted, all but their boxes. On a stored group's
 * tab the servers its saved rule leaves out, and that are out of it now, stand behind one button at the table's end until it is
 * pressed. They all show while a search or Not selected looks among them, and while no other row would. `source` is the source
 * whose servers these are: when some config is home to more than one, its rows group under their home configs. */
export function ServerBrowser({ pool, list, box, view, order, source, here, filters, skipped }: {
  pool: ServerView[]
  /** The server list's read: until it lands the rows are Pending, and a read that failed stands in their place. */
  list: Read<unknown>
  box?: Box
  view: View
  order: Order
  source?: SourceView
  /** The source or group whose tab this is. The rows of the servers slots use through it are tinted, and their names marked. */
  here?: Exitable
  filters?: Filters
  /** The source's refused entries: each config's beside its heading, and the rest, a config's with no heading among them, beside
   * Search. */
  skipped?: ReturnType<typeof skippedOf> & { fix: SkippedFix | null }
}) {
  /* Beside a chip line, search starts as a button, so the line has room for a chip at every width. */
  const compactSearch = filters !== undefined
  const [search, setSearch] = useState("")
  const [searching, setSearching] = useState(false)
  /* The server whose details are open, and what they were opened from: the row's name, which takes the keys back when they close. */
  const [serverOpen, setServerOpen] = useState<{ server: ServerView; from: HTMLElement } | null>(null)
  const openDetails = useCallback((server: ServerView, from: HTMLElement) => {
    setServerOpen({ server, from: from.closest("tr")?.querySelector<HTMLElement>("[data-slot=server-name]") ?? from })
  }, [])
  const [showOthers, setShowOthers] = useState(false)
  /* An empty table's Clear goes with what it cleared, so the keys go to the control that brings it back: Search, or Filter. */
  const searchControl = useRef<HTMLElement>(null)
  const filterButton = useRef<HTMLButtonElement>(null)
  const [refocus, setRefocus] = useState<{ to: "search" | "filter" } | null>(null)
  useLayoutEffect(() => {
    if (refocus === null) return
    ;(refocus.to === "filter" ? filterButton : searchControl).current?.focus({ preventScroll: true })
  }, [refocus])
  const { sources } = view
  /* The ticks as one value, so a draw that moves none leaves what is built from them as it is. */
  const tickedKey = box ? pool.filter(box.isTicked).map((s) => s.id).join("\n") : null
  const names = useMemo<Names>(() => ({ sources, ticked: tickedKey === null ? null : new Set(tickedKey.split("\n")) }), [sources, tickedKey])
  const ordered = useMemo(() => arranged(pool, order, view), [pool, order, view])
  const ofSource = source !== undefined
  const ofGroup = box !== undefined
  const columns = useMemo(() => COLUMNS.filter((col) => col.has?.({ ofSource, ofGroup }) ?? true), [ofSource, ofGroup])
  const filtered = filters !== undefined
  const tallies = useMemo(() => new Map(filtered ? [...FACET_OF.values()].map((facet) => [facet.key, tallied(facet, pool, names)]) : []), [filtered, pool, names])
  const allFields: FilterField[] = (filters?.fields ?? []).map((field: FieldValue) => {
    const facet = FACET_OF.get(field.key) ?? { key: field.key, label: field.key }
    const tally = tallies.get(field.key) ?? NO_OPTIONS
    if (field.kind === "set") return { ...field, label: facet.label, options: optionsOf(facet, tally, field.value.values, names), presets: facet.values?.presets }
    if (field.kind === "one") return { ...field, label: facet.label, options: optionsOf(facet, tally, field.value === null ? [] : [field.value], names) }
    return { ...field, label: facet.label }
  })
  const fieldsOf = (col: Column) => allFields.filter((f) => col.filters?.some((facet) => facet.key === f.key))
  /* Every filter has its column on every tab. The chip line's Filter button holds them all, in the columns' order, so one a narrow
   * screen hides stays in reach. */
  const lineFields = columns.flatMap(fieldsOf)

  const uses = useKeptCarries(useMemo(() => new Map(pool.map((s) => [s.id, carrying(s, view.slots, view, here)])), [pool, view, here]))
  const words = useDeferredValue(search.trim().toLowerCase())
  const found = useMemo(() => {
    /* Each word narrows further. */
    const each = words.split(/\s+/).filter(Boolean)
    return each.length === 0 ? ordered : ordered.filter((s) => { const text = searchText(s, sources, uses.get(s.id) ?? []); return each.every((word) => text.includes(word)) })
  }, [ordered, words, sources, uses])
  /* A rule's filters only dim what they leave out, so its rows stay in sight to be picked. */
  const hiding = filters?.kind === "view" ? filters.fields : []
  const named = filters?.kind === "view" ? filters.named : null
  const filterPasses = (s: ServerView) => hiding.every((field) => passes(field, s, named, names))
  const matched = hiding.length === 0 ? found : found.filter(filterPasses)
  /* A member taken out on this tab keeps its row until the rule is saved, so no row goes from under the press that took it out. */
  const isOther = (s: ServerView) => order.kind === "group" && !order.saved(s) && box?.dimmed(s) === true
  const unticked = filters?.kind === "rule" && filters.fields.some((f) => f.kind === "one" && f.value === "unticked")
  const folds = here?.kind === "group" && list.state === "read" && words === "" && !unticked
  const members = folds ? matched.filter((s) => !isOther(s)) : matched
  const others = members.length === 0 ? 0 : matched.length - members.length
  const shown = others === 0 || showOthers ? matched : members
  /* What an empty table's Clear takes away: what emptied it. A search that empties what the filters show is cleared alone, so the
   * chips stay; filters that hide everything the search finds are; and where each alone empties the table, both are. */
  const emptiedBy = (): { label: string; clear: () => void } | undefined => {
    const searched = search !== ""
    const unsearch = () => { setSearch(""); setRefocus({ to: "search" }) }
    if (!anySet(hiding)) return searched ? { label: "Clear search", clear: unsearch } : undefined
    const unfilter = () => { clearFields(hiding); setRefocus({ to: "filter" }) }
    if (!searched) return { label: "Clear filters", clear: unfilter }
    if (ordered.some(filterPasses)) return { label: "Clear search", clear: unsearch }
    if (found.length > 0) return { label: "Clear filters", clear: unfilter }
    return { label: "Clear search & filters", clear: () => { setSearch(""); unfilter() } }
  }
  const emptied = list.state === "read" && shown.length === 0 ? emptiedBy() : undefined

  /* Mount large tables progressively (60 rows immediately, then +120/frame) so opening 400+ servers paints without stalling the main thread. */
  const INITIAL_ROWS = 60
  const BATCH_ROWS = 120
  const [mounted, setMounted] = useState(INITIAL_ROWS)
  useEffect(() => {
    if (mounted >= shown.length) return
    const raf = requestAnimationFrame(() => startTransition(() => setMounted((n) => Math.min(shown.length, n + BATCH_ROWS))))
    return () => cancelAnimationFrame(raf)
  }, [mounted, shown.length])
  const visible = shown.length > mounted ? shown.slice(0, mounted) : shown

  const now = useCoarseNow()
  /* A tick in a group that held none shows the others still, so the rows it was one of stay where they are. */
  const tick = useLatest(box && ((s: ServerView) => {
    if (folds && members.length === 0) setShowOthers(true)
    box.tick(s)
  }))
  const active = here && inUseThrough(here, view.slots, view.splitRoutes)
  const grouped = useMemo(() => ofSource && groupsByHome(pool), [ofSource, pool])
  const sections = useMemo<Section[] | null>(() => (grouped && source && visible.length > 0 ? sectionsOf(visible, source) : null), [grouped, source, visible])
  const headed = useMemo(() => new Set(grouped && source ? sectionsOf(pool, source).flatMap((s) => (s.heading.kind === "config" ? [s.heading.key as string] : [])) : []), [grouped, source, pool])
  const unheaded = skipped ? [...skipped.loose, ...[...skipped.byConfig].flatMap(([key, entries]) => (headed.has(key) ? [] : entries))] : []
  const row = (server: ServerView) => {
    const busy = box?.busy(server)
    return (
      <ServerRow key={server.id} server={server} columns={columns} sources={sources} now={now} underHome={grouped && server.home !== null} uses={uses.get(server.id) ?? NO_CARRIES} inUse={active?.has(server.id) ?? false}
        ticked={box?.isTicked(server)} waits={busy ? (busy.slow ? "slow" : "quick") : null} dimmed={box?.dimmed(server)} control={box?.control(server)} open={openDetails} tick={tick} />
    )
  }
  return (
    <>
      <Toolbar>
        {compactSearch && !searching && search === "" ? <Button ref={(el) => { searchControl.current = el }} variant="outline" size="icon" aria-label="Search" title="Search" onClick={() => setSearching(true)}><SearchIcon /></Button> : (
          <InputGroup className={cn(compactSearch ? "w-40" : "w-56", "max-sm:w-32")}>
            <InputGroupAddon><SearchIcon /></InputGroupAddon>
            <InputGroupInput ref={(el) => { searchControl.current = el }} placeholder="Search" autoFocus={compactSearch} value={search} onChange={(e) => setSearch(e.target.value)} onBlur={() => setSearching(false)}
              onKeyDown={(e) => { if (e.key === "Escape" && compactSearch) { setSearch(""); e.currentTarget.blur() } }} />
            {search !== "" && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton size="icon-xs" aria-label="Clear search" onMouseDown={(e) => e.preventDefault()} onClick={() => setSearch("")}><XIcon /></InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
        )}
        {unheaded.length > 0 && <SkippedMark entries={unheaded} withConfig fix={skipped?.fix} />}
        {filters && <FilterLine fields={lineFields} filterRef={filterButton} end={filters.kind === "view" ? <SavesNot>{filters.end(list.state === "read" ? ordered.filter(filterPasses).length : null)}</SavesNot> : filters.end} />}
      </Toolbar>
      <ServerTable columns={columns} header={(col) => headerOf(col, fieldsOf(col))}
        line={list.state === "failed" ? <ReadFailed place="row" {...list} />
          : list.state === "read" && shown.length === 0 ? <NoMatch onClear={emptied?.clear} label={emptied?.label} /> : undefined}
        foot={others > 0 && (
          <Button type="button" variant="ghost" aria-expanded={showOthers} className="text-muted-foreground hover:text-foreground w-full justify-start font-normal" onClick={() => setShowOthers(!showOthers)}>
            {showOthers ? "Hide" : "Show"} {others} other {others === 1 ? "server" : "servers"}
          </Button>
        )}>
          {list.state === "waiting" ? <PendingRows columns={columns} />
          : list.state === "failed" || shown.length === 0 ? null
          : sections ? sections.map((section) => (
            <TableBody key={section.heading.kind === "config" ? section.heading.key : "nameOnly"} className="border-t first:border-t-0">
              <HeadingRow columns={columns}>
                {section.heading.kind === "config" ? (
                  <span className="flex items-center gap-1">
                    {section.heading.name || "Unnamed"}
                    {skipped?.byConfig.has(section.heading.key) && <SkippedMark entries={skipped.byConfig.get(section.heading.key) ?? []} fix={skipped.fix} />}
                  </span>
                ) : "Other servers"}
              </HeadingRow>
              {section.rows.map(row)}
            </TableBody>
          )) : (
            <TableBody>{visible.map(row)}</TableBody>
          )}
      </ServerTable>
      {/* Another server's details are an opening of their own, from their own read. */}
      {serverOpen && <ServerDetails key={serverOpen.server.id} server={serverOpen.server} source={sourceName(sources, serverOpen.server.source)} from={serverOpen.from} onClose={() => setServerOpen(null)} />}
    </>
  )
}
