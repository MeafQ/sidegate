import { Fragment, useCallback, useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { TableBody } from "@/components/ui/table"
import { anySet, clearFields, FilterLine, LineEnd, type FieldValue, type FilterField, type RuleKey } from "@/components/filter-chips"
import type { Busy } from "@/components/group-form"
import type { Exitable } from "@/components/nav"
import { NoMatch, ReadFailed, Toolbar, type Read } from "@/components/page"
import { EditServer } from "@/components/pasted-servers"
import { RowGap, rowCountOf, useRowFocus, useRowWindow, type RowPlace } from "@/components/row-window"
import { COUNT_SEARCH, FILTER_SEARCH, SearchField, searchMatcher } from "@/components/search-field"
import { ServerDetails } from "@/components/server-details"
import { COLUMNS, FACET_OF, HeadingRow, NO_OPTIONS, PendingRows, ServerRow, ServerTable, headerOf, optionsOf, passes, tallied, type Column, type Names } from "@/components/server-table"
import { SkippedCount, type SkippedFix } from "@/components/source-heading"
import { useCoarseNow } from "@/lib/clock"
import { fingerPointer } from "@/lib/focus"
import { PROTOCOL_WORDS, TRANSPORT_WORDS, countryName, counted } from "@/lib/format"
import { skippedOf, skippedWords } from "@/lib/feed"
import { RATING_WORDS, STANDING_WORDS, rate, serverStanding } from "@/lib/health"
import { t, tp } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import { byPlace, feedPlaces } from "@/lib/outbound"
import { useServerIndex } from "@/lib/queries"
import { multiHomes, sectionsOf, type Section } from "@/lib/sections"
import type { Exit, ServerView, SlotView, SourceView, View } from "@/lib/schema"
import { carryExit, carryName, defaultRoute, poolUse, routesOf, routeUse, ruleNumber, slotUse, type Carry } from "@/lib/slots"

/** Whether an Exit is this source or group. */
const isExit = (row: Exitable, exit: Exit) =>
  row.kind === "source" ? exit.kind === "source" && exit.source === row.source.id : exit.kind === "group" && exit.group === row.group.id

/** The servers routes are on right now through this source or group. */
const inUseThrough = (row: Exitable, slots: SlotView[], routes: View["routes"]) =>
  new Set(slots.flatMap((slot) => routesOf(slot, routes)).flatMap(({ exit, appliedServer }) => (isExit(row, exit) && appliedServer ? [appliedServer] : [])))

/** Which routes each server carries, and through what: each by its client, and how it reaches the server, the route it is on with its
 * rule's place, else the pool it goes through, with its kind. Group or source membership alone isn't use, and a server that carries
 * nothing has no entry. */
function carriesOf(view: Pick<View, "slots" | "routes" | "groups" | "sources" | "lists" | "host" | "builtIns">, index: Map<ServerView["id"], ServerView>): Map<ServerView["id"], Carry[]> {
  const carries = new Map<ServerView["id"], Carry[]>()
  for (const slot of view.slots) {
    const client = slotUse(slot, view, index) as Carry["client"]
    const own = slot.exit
    const stored = own.kind === "route" ? view.routes.find((r) => r.id === own.route) : undefined
    for (const { exit, appliedServer, rule } of [{ ...defaultRoute(slot, view.routes), rule: null }, ...slot.rules.map((rule) => ({ ...rule, rule }))]) {
      const server = exit.kind === "server" ? exit.server : appliedServer
      if (!server) continue
      const route = stored ? routeUse(stored, view, { rule: rule && { id: rule.id, n: ruleNumber(slot.rules, rule.id) } }) : null
      const gone = (exit.kind === "group" && !view.groups.some((g) => g.id === exit.group)) || (exit.kind === "source" && !view.sources.some((s) => s.id === exit.source))
      const via = exit.kind === "server" || gone ? null : poolUse(exit, view)
      const carry: Carry = { client, how: route ?? (exit.kind === "group" ? via : null), via }
      const others = carries.get(server)
      if (others) others.push(carry)
      else carries.set(server, [carry])
    }
  }
  return carries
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

/** The filters that hide rows and are never saved: All servers'. */
export type ViewKey = "name" | "status" | "country" | "source" | "protocol"

/** What a tab's rule filters do, all alike, so a tab can't mix a filter that hides with one that saves. On All servers they
 * hide rows and nothing saves them, and `end` can make a group of them, given how many servers they match once the list is read,
 * before the line's count of the servers shown. On a group's tab they are its saved rule, the box
 * column's among them: they dim the rows it leaves out, and `end` saves it. Hiding rows there is the search's alone. A source's
 * tab has none. */
type Filters =
  | { kind: "view"; fields: FieldValue<ViewKey>[]; end: (matches: number | null) => ReactNode; named: ReadonlySet<string> | null; search: { value: string; onChange: (search: string) => void } }
  | { kind: "rule"; fields: FieldValue<RuleKey>[]; end: ReactNode }

/** A group's boxes: whether each server's row stands dimmed, whether it is ticked, whether its box is busy, and the click that
 * ticks or unticks it. */
type Box = { dimmed: (s: ServerView) => boolean; isTicked: (s: ServerView) => boolean; busy: (s: ServerView) => Busy | undefined; tick: (s: ServerView) => void; control: (s: ServerView) => string }

/** Each tab's one order. No header changes it, and nothing saves it. Rows that tie keep feed order. */
export type Order =
  /** All servers: best first by score, a server with no score after those with one, and one whose checks fail last. */
  | { kind: "best" }
  /** A group's tab: the rows `placed` holds first, then the rest in feed order. Those are the members its rule held when it was saved,
   * in the daemon's `order`; while its filters are edited and unsaved, or on a new group once a filter is set, those they matched
   * at their last edit, `order` null, best first as All servers. So a tick never moves a row. */
  | { kind: "group"; order: ServerView["id"][] | null; placed: (s: ServerView) => boolean }
  /** A source's tab: feed order, under its config headings where it has them. */
  | { kind: "feed" }

export const BEST: Order = { kind: "best" }
export const FEED: Order = { kind: "feed" }

/** The rows in `order`, each one's place in it worked out once, and by feed order where they tie. */
function arranged(rows: ServerView[], order: Order, sources: readonly SourceView[]): ServerView[] {
  const feed = feedPlaces(sources)
  const at = order.kind === "group" && order.order ? new Map(order.order.map((id, i) => [id, i])) : null
  /* As the daemon ranks a pool: a server whose checks fail after every other, then by score. */
  const best = (s: ServerView) => [s.health.verdict === "failed" ? 1 : 0, s.health.score ?? Infinity]
  const lead = (s: ServerView) => order.kind === "feed" ? [] : order.kind === "best" ? best(s)
    : order.placed(s) ? (at ? [0, at.get(s.id) ?? Infinity] : [0, ...best(s)]) : [1]
  return rows.map((server) => ({ server, place: [...lead(server), ...feed(server)] })).toSorted((a, b) => byPlace(a.place, b.place)).map(({ server }) => server)
}

/** What a row says, as the search reads it, so anything in sight can find it. Only words: a flag is no text to match. */
const searchText = (s: ServerView, sources: readonly SourceView[], uses: readonly Carry[]) => [
  s.label, countryName(s.country.code), s.country.code, PROTOCOL_WORDS[s.protocol], s.protocol, TRANSPORT_WORDS[s.transport], RATING_WORDS[rate(s).rating],
  STANDING_WORDS[serverStanding(s)],
  sources.find((x) => x.id === s.source)?.name, ...s.seen.flatMap((seen) => [seen.config, seen.tag]), ...uses.flatMap((c) => [carryName(c), carryExit(c)]),
].filter((x): x is string => typeof x === "string").join(" ")

/** The function `fn` last drew with, as one function for as long as the component stands, for a child that draws again only when
 * what it is given moves. */
function useLatest<A extends unknown[]>(fn: ((...args: A) => void) | undefined): (...args: A) => void {
  const latest = useRef(fn)
  useLayoutEffect(() => { latest.current = fn })
  return useCallback((...args: A) => latest.current?.(...args), [])
}

/** A row's usual height in rem, as its cells give it: a finger's is as tall as its press. */
const ROW = fingerPointer() ? 2.75 : 2.3125

/** The table's rows, each section's under its heading where it has one, those near the screen alone once there are many. `keep` names
 * the servers something is open on. */
function Rows({ sections, keep, heading, row }: {
  sections: readonly { heading: Section["heading"] | null; rows: readonly ServerView[] }[]
  keep: readonly (string | undefined)[]
  heading: (section: Section, place: RowPlace) => ReactNode
  row: (server: ServerView, place: RowPlace) => ReactNode
}) {
  /* Every row in one line, headings among them, each with its section. */
  const lines = useMemo(() => sections.flatMap(({ heading, rows }, section): { key: string; section: number; server: ServerView | null }[] => [
    ...(heading ? [{ key: heading.kind === "config" ? `config:${heading.key}` : heading.kind, section, server: null }] : []),
    ...rows.map((server) => ({ key: server.id, section, server })),
  ]), [sections])
  const starts = useMemo(() => sections.map((_, section) => lines.findIndex((line) => line.section === section)), [sections, lines])
  const focus = useRowFocus()
  const { body, style, drawn } = useRowWindow(useMemo(() => lines.map(({ key }) => key), [lines]), { height: ROW, keep: [focus.key, ...keep], headOf: (at) => starts[lines[at].section] })
  return sections.map((section, at) => {
    const here = drawn.filter(({ index }) => lines[index].section === at)
    return here.length > 0 && (
      <TableBody key={section.heading ? lines[starts[at]].key : "rows"} ref={at === 0 ? body : undefined} style={style} className={section.heading ? "border-t first:border-t-0" : undefined} onFocus={focus.onFocus} onBlur={focus.onBlur}>
        {here.map(({ index, above, place }) => {
          const { server } = lines[index]
          return (
            <Fragment key={place.rowKey}>
              {above > 0 && <RowGap height={above} />}
              {server ? row(server, place) : heading(section as Section, place)}
            </Fragment>
          )
        })}
      </TableBody>
    )
  })
}

/** Search and the table over some servers, in the tab's `order`, with the filters `filters` holds. The search is a view, never
 * saved. `box` gives a group's tab its box column: the servers not in the group show muted, all but their boxes. On a stored group's
 * tab the servers its order doesn't place first, its saved rule's or its unsaved filters', and that are out of it now, stand behind
 * one button at the table's end until it is pressed. They all show while a search or Not selected looks among them, and while no
 * other row would. `source` is the source whose servers these are: when some config is home to more than one, its rows group under
 * their home configs. */
export function ServerBrowser({ pool, list, box, view, order, source, here, filters, skipped, add }: {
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
  /** The source's refused entries: each config's on its heading's server count, and the rest, a config's with no heading among
   * them, on the server count beside Search. */
  skipped?: ReturnType<typeof skippedOf> & { fix: SkippedFix | null }
  /** A pasted source's Add, at the toolbar's end after its server count. */
  add?: ReactNode
}) {
  const [locale] = useLocale()
  /* All servers holds its search with its filters, where the address keeps them; a tab's own is its own. */
  const own = useState("")
  const [search, setSearch] = filters?.kind === "view" ? [filters.search.value, filters.search.onChange] : own
  /* The server whose details are open, and what they were opened from: the row's name, which takes the keys back when they close.
   * The details show the server as the pool has it now, so an Edit that lands shows at once; one the pool no longer has closes them. */
  const [serverOpen, setServerOpen] = useState<{ id: ServerView["id"]; from: HTMLElement } | null>(null)
  const openDetails = useCallback((server: ServerView, from: HTMLElement) => {
    setServerOpen({ id: server.id, from: from.closest("tr")?.querySelector<HTMLElement>("[data-slot=server-name]") ?? from })
  }, [])
  const detailed = serverOpen === null ? undefined : pool.find((s) => s.id === serverOpen.id)
  if (serverOpen !== null && detailed === undefined) setServerOpen(null)
  /* The pasted server whose Edit is open, as the pool has it now: removed, it closes with its row. */
  const [editing, setEditing] = useState<{ id: ServerView["id"]; from: HTMLElement } | null>(null)
  const edit = useCallback((server: ServerView, from: HTMLElement) => setEditing({ id: server.id, from }), [setEditing])
  const edited = editing === null ? undefined : pool.find((s) => s.id === editing.id)
  if (editing !== null && edited === undefined) setEditing(null)
  const [showOthers, setShowOthers] = useState(false)
  const [heldOpenFor, setHeldOpenFor] = useState<Order | null>(null)
  const expanded = showOthers || heldOpenFor === order
  /* An empty table's Clear goes with what it cleared, so the keys go to the control that brings it back: Search, or Filter. */
  const searchControl = useRef<HTMLInputElement>(null)
  const filterButton = useRef<HTMLButtonElement>(null)
  const [refocus, setRefocus] = useState<{ to: "search" | "filter" } | null>(null)
  useLayoutEffect(() => {
    if (refocus === null) return
    ;(refocus.to === "filter" ? filterButton : searchControl).current?.focus({ preventScroll: true })
  }, [refocus])
  /* Each read of the view brings a new one, so what is worked out from it once names the parts it reads. */
  const { slots, routes, groups, sources, lists, host, builtIns } = view
  /* The ticks as one value, so a draw that moves none leaves what is built from them as it is. */
  const tickedKey = box ? pool.filter(box.isTicked).map((s) => s.id).join("\n") : null
  const names = useMemo<Names>(() => ({ sources, ticked: tickedKey === null ? null : new Set(tickedKey.split("\n")) }), [sources, tickedKey])
  const ordered = useMemo(() => arranged(pool, order, sources), [pool, order, sources])
  const ofSource = source !== undefined
  const ofGroup = box !== undefined
  const ofManual = source?.origin.kind === "manual"
  const columns = useMemo(() => COLUMNS.filter((col) => col.has?.({ ofSource, ofGroup, ofManual }) ?? true), [ofSource, ofGroup, ofManual])
  const filtered = filters !== undefined
  const tallies = useMemo(() => {
    void locale
    return new Map(filtered ? [...FACET_OF.values()].map((facet) => [facet.key, tallied(facet, pool, names)]) : [])
  }, [filtered, pool, names, locale])
  const allFields: FilterField[] = (filters?.fields ?? []).map((field: FieldValue) => {
    const facet = FACET_OF.get(field.key) ?? { key: field.key, label: field.key }
    const tally = tallies.get(field.key) ?? NO_OPTIONS
    if (field.kind === "set") return { ...field, label: facet.label, options: optionsOf(facet, tally, field.value.values, names), presets: facet.values?.presets, searched: facet.values?.searched }
    if (field.kind === "one") return { ...field, label: facet.label, options: optionsOf(facet, tally, field.value === null ? [] : [field.value], names) }
    return { ...field, label: facet.label }
  })
  const fieldsOf = (col: Column) => allFields.filter((f) => col.filters?.some((facet) => facet.key === f.key))
  /* Every filter has its column on every tab. The chip line's Filter button holds them all, in the columns' order, so one a narrow
   * screen hides stays in reach. */
  const lineFields = columns.flatMap(fieldsOf)

  const index = useServerIndex()
  const uses = useKeptCarries(useMemo(() => carriesOf({ slots, routes, groups, sources, lists, host, builtIns }, index), [slots, routes, groups, sources, lists, host, builtIns, index]))
  const words = useDeferredValue(search.trim().toLowerCase())
  const found = useMemo(() => {
    void locale
    const matches = searchMatcher(words)
    return matches ? ordered.filter((s) => matches(searchText(s, sources, uses.get(s.id) ?? []))) : ordered
  }, [ordered, words, sources, uses, locale])
  /* A rule's filters only dim what they leave out, so its rows stay in sight to be picked. */
  const hiding = filters?.kind === "view" ? filters.fields : []
  const named = filters?.kind === "view" ? filters.named : null
  const filterPasses = (s: ServerView) => hiding.every((field) => passes(field, s, named, names))
  const matched = hiding.length === 0 ? found : found.filter(filterPasses)
  /* A row placed first keeps its place, dimmed, until the rule or its filters move, so no row goes from under the press that took it
   * out. */
  const isOther = (s: ServerView) => order.kind === "group" && !order.placed(s) && box?.dimmed(s) === true
  const unticked = filters?.kind === "rule" && filters.fields.some((f) => f.kind === "one" && f.value === "unticked")
  const folds = here?.kind === "group" && list.state === "read" && words === "" && !unticked
  const members = folds ? matched.filter((s) => !isOther(s)) : matched
  const others = members.length === 0 ? 0 : matched.length - members.length
  const shown = others === 0 || expanded ? matched : members
  /* What an empty table's Clear takes away: what emptied it. A search that empties what the filters show is cleared alone, so the
   * chips stay; filters that hide everything the search finds are; and where each alone empties the table, both are. */
  const emptiedBy = (): { label: string; clear: () => void } | undefined => {
    const searched = search !== ""
    const unsearch = () => { setSearch(""); setRefocus({ to: "search" }) }
    if (!anySet(hiding)) return searched ? { label: t("server.clearSearch"), clear: unsearch } : undefined
    const unfilter = () => { clearFields(hiding); setRefocus({ to: "filter" }) }
    if (!searched) return { label: t("server.clearFilters"), clear: unfilter }
    if (ordered.some(filterPasses)) return { label: t("server.clearSearch"), clear: unsearch }
    if (found.length > 0) return { label: t("server.clearFilters"), clear: unfilter }
    return { label: t("server.clearBoth"), clear: () => { setSearch(""); unfilter() } }
  }
  const emptied = list.state === "read" && shown.length === 0 ? emptiedBy() : undefined

  const now = useCoarseNow()
  /* A tick in a group that held none holds the others open for this order, so the rows it was one of stay where they are while ticking,
   * and re-fold once the rule is saved or changed. */
  const tick = useLatest(box && ((s: ServerView) => {
    if (folds && members.length === 0) setHeldOpenFor(order)
    box.tick(s)
  }))
  const active = here && inUseThrough(here, slots, routes)
  const multi = useMemo(() => multiHomes(pool), [pool])
  const grouped = ofSource && multi.size > 0
  const sections = useMemo(() => (grouped && source ? sectionsOf(shown, source, multi) : [{ heading: null, rows: shown }]), [grouped, source, shown, multi])
  /* Each config heading's servers, all of them whatever the search shows. */
  const headed = useMemo(() => new Map(grouped && source ? sectionsOf(pool, source, multi).flatMap((s) => (s.heading.kind === "config" ? [[s.heading.key as string, s.rows.length] as const] : [])) : []), [grouped, source, pool, multi])
  const unheaded = skipped ? [...skipped.loose, ...[...skipped.byConfig].flatMap(([key, entries]) => (headed.has(key) ? [] : entries))] : []
  const row = (server: ServerView, place: RowPlace) => {
    const busy = box?.busy(server)
    const inMulti = server.home !== null && multi.has(server.home)
    return (
      <ServerRow {...place} server={server} columns={columns} sources={sources} now={now} underHome={grouped && inMulti} soleInHome={server.home !== null && !inMulti} uses={uses.get(server.id) ?? NO_CARRIES} inUse={active?.has(server.id) ?? false}
        ticked={box?.isTicked(server)} waits={busy ? (busy.slow ? "slow" : "quick") : null} dimmed={box?.dimmed(server)} control={box?.control(server)} open={openDetails} tick={tick} edit={edit} />
    )
  }
  const heading = (section: Section, place: RowPlace) => (
    <HeadingRow {...place} columns={columns}>
      {section.heading.kind === "config" ? (
        <span className="flex items-center gap-2">
          {section.heading.name || t("feed.unnamed")}
          <span className="font-normal"><SkippedCount count={counted(headed.get(section.heading.key) ?? section.rows.length, "server")} entries={skipped?.byConfig.get(section.heading.key) ?? []} fix={skipped?.fix} /></span>
        </span>
      ) : t("server.otherServers")}
    </HeadingRow>
  )
  const counts = list.state !== "read" ? null : words === "" && !anySet(hiding) ? counted(pool.length, "server") : tp("count.serverShownOf", pool.length, { shown: shown.length })
  const searchField = <SearchField ref={searchControl} value={search} onValueChange={setSearch} label={t("server.searchLabel")} placeholder={t("search.placeholder")} className={filters ? FILTER_SEARCH : COUNT_SEARCH} />
  return (
    <>
      {filters ? (
        <FilterLine search={searchField} fields={lineFields} filterRef={filterButton} end={filters.kind === "view" ? (
          <LineEnd count={counts}>
            {filters.end(list.state === "read" ? ordered.filter(filterPasses).length : null)}
          </LineEnd>
        ) : filters.end} />
      ) : (
        <Toolbar>
          {searchField}
          {/* A source's count stands at the toolbar's end, as a group's and All servers' do, before its Add. */}
          {ofSource && (
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {(list.state === "read" || unheaded.length > 0) && (
                <SkippedCount count={counts ?? skippedWords(unheaded.length)} entries={unheaded} withConfig fix={skipped?.fix} />
              )}
              {/* A count that opens a card names every skipped entry, so what a search leaves is said apart from it. */}
              <span role="status" className="sr-only">{words === "" ? null : counts}</span>
              {add}
            </span>
          )}
        </Toolbar>
      )}
      <ServerTable columns={columns} header={(col) => headerOf(col, fieldsOf(col))} rows={rowCountOf(shown.length + (grouped ? sections.length : 0))}
        line={list.state === "failed" ? <ReadFailed place="empty" {...list} />
          : list.state === "read" && shown.length === 0 ? <NoMatch title={t("server.noServersMatch")} onClear={emptied?.clear} label={emptied?.label} /> : undefined}
        foot={others > 0 && (
          <Button type="button" variant="ghost" aria-expanded={expanded} multiline className="text-muted-foreground hover:text-foreground w-full justify-start py-0.5 text-left font-normal" onClick={() => { setShowOthers(!expanded); setHeldOpenFor(null) }}>
            {expanded ? tp("count.otherServerHide", others) : tp("count.otherServerShow", others)}
          </Button>
        )}>
          {list.state === "waiting" ? <PendingRows columns={columns} />
          : list.state === "failed" || shown.length === 0 ? null
          : <Rows sections={sections} keep={[serverOpen?.id, editing?.id]} heading={heading} row={row} />}
      </ServerTable>
      {/* Another server's details are an opening of their own, from their own read. */}
      {serverOpen && detailed && <ServerDetails key={detailed.id} server={detailed} source={sources.find((x) => x.id === detailed.source) ?? null} carries={uses.get(detailed.id) ?? NO_CARRIES} from={serverOpen.from} onClose={() => setServerOpen(null)} />}
      {source && editing && edited && <EditServer key={edited.id} source={source} server={edited} from={editing.from} onClose={() => setEditing(null)} />}
    </>
  )
}
