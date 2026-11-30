import { useRef, useState, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { AlertTriangleIcon, CrosshairIcon, ListPlusIcon, ListTreeIcon, PlusIcon, SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Toggle } from "@/components/ui/toggle"
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemPress, ItemTitle } from "@/components/ui/item"
import { useAddRuleList } from "@/components/add-rule-list-dialog"
import { Tip } from "@/components/card"
import { DOCK_GRID, InspectorLayout, libraryDefault, ListInspector, shownRow, stands, type Shown } from "@/components/inspector"
import { MatchBar, useMatchTest, type Verdict } from "@/components/match-tester"
import { EmptyState, Loaded, NoMatch, Toolbar } from "@/components/page"
import { Address, RowBadge } from "@/components/rule-list"
import { fromProfileRoute, profileLists } from "@/components/rule-pipeline"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned } from "@/components/status"
import { useNow } from "@/lib/clock"
import { compact, counted } from "@/lib/format"
import { sameInspect, useInspect, type Inspect } from "@/lib/inspect"
import { stateRead, useServerIndex } from "@/lib/queries"
import { bucketLabel } from "@/lib/rule-profile"
import { bucketOf, entriesOf, isNew, libraryOrder, listsOf, listTrouble, rolledUp, shortName, sourceTrouble, tagsOf, whyFailed, type ListEntry } from "@/lib/rule-sources"
import { tagSummary } from "@/lib/rule-tags"
import type { RuleListId, RuleListView, RuleSourceId, RuleSourceView, View } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** How many split routes use the lists, quietly. */
const usedWords = (lists: readonly RuleListView[]) => {
  const routes = new Set(lists.flatMap((l) => l.usedBy.flatMap((u) => (u.kind === "split" ? [u.split] : []))))
  return routes.size === 0 ? null : `Used by ${counted(routes.size, "route")}`
}

/** A source's address, after Auto-refresh off while it is paused, on what it cached or before its first snapshot. */
const SourceWords = ({ source }: { source: RuleSourceView }) => (
  source.paused ? <span className="flex min-w-0 gap-1"><span className="shrink-0">Auto-refresh off ·</span><Address source={source} /></span> : <Address source={source} />
)

/** One list's row: its name, what it is or its trouble in its colour, and its entries. A press shows it in the inspector. */
function ListRow({ list, source, child, selected, matched, onSelect }: { list: RuleListView; source: RuleSourceView | null; child: boolean; selected: Shown; matched: boolean; onSelect: () => void }) {
  const now = useNow()
  /* Under its source's header a list says its own trouble; the source's failing reads are the header's to say. */
  const trouble = listTrouble(list, source, child)
  const tags = tagsOf(list)
  const sub = trouble !== null ? <Toned tone={trouble.tone} className="whitespace-normal">{trouble.kind === "failing" && source ? `Refresh failing: ${whyFailed(source)}` : trouble.words}</Toned>
    : child ? (tags.length > 0 ? tagSummary(tags) : null)
    : source === null ? "Manual" : <SourceWords source={source} />
  const used = usedWords([list])
  const shown = shownRow(selected)
  return (
    <li data-entry={child ? "child" : "list"} data-list={list.id} data-matched={matched || undefined}>
      <Item asChild size="xs" {...shown} className={cn("px-3", sub && "items-start", child && "pl-7", shown.className)}>
        <button type="button" onClick={onSelect}>
          <ItemContent>
            <ItemTitle>
              <span className="truncate" title={list.name}>{child ? shortName(list, source) : list.name}</span>
              {matched && <RowBadge kind="matched">Matched</RowBadge>}
              {isNew(list, now) && <RowBadge kind="new">New</RowBadge>}
            </ItemTitle>
            {sub && <ItemDescription>{sub}</ItemDescription>}
          </ItemContent>
          <ItemContent>
            <span className="text-foreground">{compact(list.domainCount + list.ipCount)}</span>
            {used && <Quiet>{used}</Quiet>}
          </ItemContent>
        </button>
      </Item>
    </li>
  )
}

/** A bundle's or a profile's section: its header, which shows the source, with its own action, and its lists always under it. Under
 * Needs attention a source in trouble keeps its header over only its lists in trouble, and says how many well ones it hides. */
function SourceSection({ source, lists, shown, filtering, matched, selected, onSelect, onAdd }: {
  source: RuleSourceView; lists: readonly RuleListView[]; shown: readonly RuleListView[]; filtering: boolean; matched: ReadonlySet<RuleListId> | null
  selected: (inspect: Inspect) => Shown; onSelect: (next: Inspect) => void; onAdd: (into: RuleSourceId) => void
}) {
  const navigate = useNavigate()
  const profile = source.holds.kind === "profile" ? source.holds : null
  /* The section is always open, so a list's trouble is said on its own row: the header rolls up only the troubles of lists a search
   * or a filter hides, and keeps the source's own. */
  const trouble = sourceTrouble(source) ?? rolledUp(lists.filter((l) => !shown.some((s) => s.id === l.id)), source)
  const canSplit = profile !== null && profileLists(source, lists).length > 0
  const here = shownRow(selected({ kind: "source", id: source.id }))
  return (
    <section aria-label={source.name} data-entry={profile ? "profile" : "bundle"} className="overflow-hidden rounded-lg border">
      <Item size="xs" variant="muted" {...here} className={cn("items-start rounded-none bg-muted/30 px-3", here.className)}>
        <ItemContent>
          <ItemTitle className="gap-2">
            <ItemPress className="font-semibold" title={source.name} onClick={() => onSelect({ kind: "source", id: source.id })}>{source.name}</ItemPress>
            <RowBadge kind="kind">{profile ? "Profile" : "Bundle"}</RowBadge>
            <Quiet className="shrink-0 text-[11px] font-normal tabular-nums">{counted(lists.length, "list")}</Quiet>
          </ItemTitle>
          <ItemDescription><SourceWords source={source} /></ItemDescription>
          {trouble && <ItemDescription><Toned tone={trouble.tone} className="whitespace-normal"><AlertTriangleIcon aria-hidden className="mr-1 inline size-3 align-[-2px]" />{trouble.words}</Toned></ItemDescription>}
        </ItemContent>
        <ItemActions>
          {profile === null
            ? <Button size="sm" variant="outline" className="font-normal" onClick={() => onAdd(source.id)}><ListPlusIcon />Add list</Button>
            : <Button size="sm" variant="outline" className="font-normal" disabled={!canSplit} title={canSplit ? undefined : "No lists in this profile have entries yet"}
              onClick={() => void navigate(fromProfileRoute(source.id), { state: { inApp: true } })}><SplitIcon />Create split route</Button>}
        </ItemActions>
      </Item>
      {shown.length > 0 ? (
        <ItemGroup asChild>
          <ul className="border-t">
            {shown.map((l) => <ListRow key={l.id} list={l} source={source} child matched={matched?.has(l.id) ?? false} selected={selected({ kind: "list", id: l.id })} onSelect={() => onSelect({ kind: "list", id: l.id })} />)}
          </ul>
        </ItemGroup>
      ) : lists.length === 0 ? <Quiet className="block border-t px-3 py-2 pl-7 text-[11px]">No lists yet</Quiet>
        : filtering && <Quiet className="block border-t px-3 py-2 pl-7 text-[11px]">{counted(lists.length, "healthy list")} hidden</Quiet>}
    </section>
  )
}

/** Whether an entry has a trouble Needs attention keeps: a list's own, or a source's own. */
const troubled = (entry: ListEntry): boolean =>
  entry.kind === "group" ? sourceTrouble(entry.source) !== null || entry.lists.some((l) => listTrouble(l, entry.source, true) !== null)
    : listTrouble(entry.list, entry.kind === "single" ? entry.source : null) !== null

/** What a search finds a list by: its name, a bundle list's tags, and a profile list's bucket. */
const listWords = (list: RuleListView) => {
  const bucket = bucketOf(list)
  return [list.name, ...tagsOf(list), ...(bucket ? [bucketLabel(bucket)] : [])]
}

/** The entries a search finds, by a list's name, tags or bucket, or a source's name or address, a bundle or profile keeping its header
 * over each of its lists it finds; under Needs attention only what is in trouble, a source's well lists hidden under its header; and
 * while a tested destination's matches are asked for, only the lists it matches. */
function searched(entries: readonly ListEntry[], words: string, attention: boolean, only: ReadonlySet<RuleListId> | null): ListEntry[] {
  const has = (texts: readonly string[]) => words === "" || texts.some((text) => text.toLowerCase().includes(words))
  return entries.flatMap((entry): ListEntry[] => {
    if (attention && !troubled(entry)) return []
    if (entry.kind !== "group") {
      if (only !== null && !only.has(entry.list.id)) return []
      const found = entry.kind === "manual" ? listWords(entry.list) : [...listWords(entry.list), entry.source.name, entry.source.address]
      return has(found) ? [entry] : []
    }
    const header = has([entry.source.name, entry.source.address])
    const lists = entry.lists.filter((l) => (!attention || listTrouble(l, entry.source, true) !== null) && (only === null || only.has(l.id)) && (header || has(listWords(l))))
    return (only === null ? header || lists.length > 0 : lists.length > 0) ? [{ ...entry, lists }] : []
  })
}

const ListsWaiting = () => (
  <div className={DOCK_GRID} aria-busy aria-label="Loading rule lists…">
    <div className="flex min-w-0 flex-col gap-3">
      <Skeleton className="h-7 w-56 rounded-md" />
      {["h-24", "h-32"].map((h) => <Skeleton key={h} className={cn("w-full rounded-lg", h)} />)}
    </div>
    <Skeleton className="hidden h-72 w-full rounded-lg @dock/main:block" />
  </div>
)

/** What a tested destination comes to on Rule lists: how many lists it matches. */
const verdictOf = (n: number): Verdict => ({ winner: null, shadowed: [], tone: null, words: n === 0 ? "Matches no rule list" : `Matches ${counted(n, "rule list")}` })

function Lists({ view }: { view: View }) {
  const [search, setSearch] = useState("")
  /* No match's Clear takes itself away: the keys go to Search, which brings it back. */
  const searchControl = useRef<HTMLElement>(null)
  const [attention, setAttention] = useState(false)
  const [testing, setTesting] = useState(false)
  const [onlyMatches, setOnlyMatches] = useState(false)
  const tester = useMatchTest()
  const servers = useServerIndex()
  const { asked, select, back } = useInspect()
  const shownInspect = asked !== null && stands(asked, view) ? asked : libraryDefault(view)
  const choose = (next: Inspect) => { if (!sameInspect(asked, next)) select(next) }
  const add = useAddRuleList({ view, route: null, servers, onLanded: choose })
  const entries = entriesOf(view.ruleSources, view.ruleLists)
  const attentionCount = entries.reduce((n, e) => n + (e.kind === "group" ? Number(sourceTrouble(e.source) !== null) + e.lists.filter((l) => listTrouble(l, e.source, true) !== null).length : Number(troubled(e))), 0)
  /* Needs attention filters only while something needs it, so fixing the last trouble shows every list again, not No match. */
  const filtering = attention && attentionCount > 0
  const matched = tester.test.kind === "read" ? new Set(tester.test.found.lists) : null
  const only = onlyMatches && matched !== null ? matched : null
  const { plain, groups } = libraryOrder(searched(entries, search.trim().toLowerCase(), filtering, only))
  const selected = (inspect: Inspect): Shown => (!sameInspect(shownInspect, inspect) ? null : asked === null ? "docked" : "asked")
  const stopTesting = () => { tester.clear(); setOnlyMatches(false); setTesting(false) }
  let main: ReactNode
  if (entries.length === 0) {
    main = (
      <EmptyState icon={<ListTreeIcon />} title="No rule lists">
        <Button onClick={() => add.open()}><PlusIcon />Add rule list</Button>
      </EmptyState>
    )
  } else {
    main = (
      <div className="flex flex-col gap-3">
        <Toolbar>
          {/* Narrower than a row, Search, Test and Add rule list share the first line, Search taking its room, and the filter has a line
              of its own after a break of no height, drawn up over the break's second gap. The filter stays the toolbar's own child, so
              under a finger it is a field's height. */}
          <SearchField ref={searchControl} value={search} onValueChange={setSearch} label="Search rule lists" placeholder="Search" className="min-w-40 max-w-56 flex-1 @max-row/main:max-w-none @max-row/main:min-w-0" />
          {attentionCount > 0 && (
            <>
              <span aria-hidden className="hidden @max-row/main:order-1 @max-row/main:block @max-row/main:h-0 @max-row/main:basis-full" />
              <Toggle variant="outline" pressed={filtering} onPressedChange={setAttention} className="text-warning font-normal @max-row/main:order-2 @max-row/main:-mt-2">
                <AlertTriangleIcon aria-hidden />Needs attention ({attentionCount})
              </Toggle>
            </>
          )}
          <Tip lines={[{ words: "Test a destination" }]}>
            <Toggle variant="outline" aria-label="Test a destination" pressed={testing} onPressedChange={(on) => (on ? setTesting(true) : stopTesting())} className="aspect-square shrink-0 px-0">
              <CrosshairIcon aria-hidden />
            </Toggle>
          </Tip>
          <Button className="ml-auto shrink-0" onClick={() => add.open()}><PlusIcon />Add rule list</Button>
        </Toolbar>
        {testing && (
          <div className="overflow-hidden rounded-lg border">
            <MatchBar tester={tester} protocols={false} className="border-b-0" verdict={matched === null ? null : verdictOf(matched.size)}
              aside={matched !== null && matched.size > 0 && (
                <Toggle variant="outline" size="sm" pressed={onlyMatches} onPressedChange={setOnlyMatches} className="font-normal">Only matches</Toggle>
              )} />
          </div>
        )}
        {plain.length === 0 && groups.length === 0 && (
          <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-2 py-1.5">
            <NoMatch onClear={() => { setSearch(""); setAttention(false); setOnlyMatches(false); searchControl.current?.focus({ preventScroll: true }) }} />
          </div>
        )}
        {plain.length > 0 && (
          <section aria-label="Lists" data-entry="lists" className="overflow-hidden rounded-lg border">
            <h2 className="bg-muted/30 text-muted-foreground border-b px-3 py-1.5 text-[11px] font-medium">Lists</h2>
            <ItemGroup asChild>
              <ul>
                {plain.map((e) => (
                  <ListRow key={e.list.id} list={e.list} source={e.kind === "single" ? e.source : null} child={false} matched={matched?.has(e.list.id) ?? false}
                    selected={selected({ kind: "list", id: e.list.id })} onSelect={() => choose({ kind: "list", id: e.list.id })} />
                ))}
              </ul>
            </ItemGroup>
          </section>
        )}
        {groups.map((e) => (
          <SourceSection key={e.source.id} source={e.source} lists={listsOf(e.source, view.ruleLists)} shown={e.lists} filtering={filtering} matched={matched}
            selected={selected} onSelect={choose} onAdd={(into) => add.open(into)} />
        ))}
      </div>
    )
  }
  return (
    <>
      <InspectorLayout inspecting={asked !== null} main={main}
        inspector={shownInspect === null ? null : (
          <ListInspector view={view} inspect={shownInspect} route={null} pushed={asked !== null} backLabel="Rule lists" servers={servers}
            onSelect={select} onBack={back} onAdd={(into) => add.open(into)} />
        )} />
      {add.dialog}
    </>
  )
}

/** Every rule list, grouped by the bundle or profile it is picked of, beside the inspector of the one picked. */
export function RuleListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
