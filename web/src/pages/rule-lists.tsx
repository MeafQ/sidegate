import { useEffect, useRef, useState } from "react"
import { AlertTriangleIcon, ListTreeIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Toggle } from "@/components/ui/toggle"
import { useAddRuleList } from "@/components/add-rule-list-dialog"
import { DestinationTest } from "@/components/destination-test"
import { LeaveDialog, useLeaveBlocker } from "@/components/discard-dialog"
import { DialogDrafts } from "@/components/form-dialog"
import { LIST_DETAIL_GRID, libraryDefault, ListDetailLayout, ListInspector, stands, type Shown } from "@/components/inspector"
import { liveMatches, listsWatch, shownMatch, useMatchTest } from "@/components/match-tester"
import { EmptyState, Loaded, NoMatch, Toolbar } from "@/components/page"
import { RowBadge } from "@/components/rule-list"
import { listKind, OutlineGroup, OutlineNav, OutlineRail, OutlineRow, PinnedTest, RailNote } from "@/components/rule-library-nav"
import { SearchField } from "@/components/search-field"
import { useNow } from "@/lib/clock"
import { compact, counted } from "@/lib/format"
import { docked, sameInspect, useInspect, withInspect, type Inspect } from "@/lib/inspect"
import { stateRead, useServerIndex } from "@/lib/queries"
import { bucketLabel } from "@/lib/rule-profile"
import { bucketOf, entriesOf, isNew, listsOf, listTrouble, shortName, sourceTrouble, tagsOf, whyFailed, type GroupEntry, type ListEntry, type PlainEntry } from "@/lib/rule-sources"
import type { RuleListView, RuleSourceView, View } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** The address's destination test: `?test=<destination>` while a test stands, `?test` alone while the test is open with none. */
const TEST = "test"

/** `params` with the test it keeps: `value`, or none. */
const withTest = (params: URLSearchParams, value: string | null) => {
  const next = new URLSearchParams(params)
  if (value === null) next.delete(TEST)
  else next.set(TEST, value)
  return next
}
const href = (params: URLSearchParams) => `?${params}`

/** Whether an entry has a trouble Needs attention keeps: a list's own, or a source's own. */
const troubled = (entry: ListEntry): boolean =>
  entry.kind === "group" ? sourceTrouble(entry.source) !== null || entry.lists.some((l) => listTrouble(l, entry.source, true) !== null)
    : listTrouble(entry.list, entry.kind === "single" ? entry.source : null) !== null

/** What a search finds a list by: its name, a bundle list's tags, and a profile list's bucket. */
const listWords = (list: RuleListView) => {
  const bucket = bucketOf(list)
  return [list.name, ...tagsOf(list), ...(bucket ? [bucketLabel(bucket)] : [])]
}

/** A bundle or profile as the outline draws it: the lists it shows, and how many well ones Needs attention hides. */
type FoundGroup = GroupEntry & { readonly hidden: number }

/** The entries a search finds, by a list's name, tags or bucket, or a source's name or address, a bundle or profile keeping its row
 * over each of its lists it finds; under Needs attention only what is in trouble, a source's well lists that the search finds
 * counted under its row. Standalone lists first, then bundles and profiles, each by name. */
function searched(entries: readonly ListEntry[], words: string, attention: boolean): { plain: PlainEntry[]; groups: FoundGroup[] } {
  const has = (texts: readonly string[]) => words === "" || texts.some((text) => text.toLowerCase().includes(words))
  const plain: PlainEntry[] = []
  const groups: FoundGroup[] = []
  for (const entry of entries) {
    if (attention && !troubled(entry)) continue
    if (entry.kind !== "group") {
      if (has(entry.kind === "manual" ? listWords(entry.list) : [...listWords(entry.list), entry.source.name, entry.source.address])) plain.push(entry)
      continue
    }
    const header = has([entry.source.name, entry.source.address])
    const found = entry.lists.filter((l) => header || has(listWords(l)))
    const lists = attention ? found.filter((l) => listTrouble(l, entry.source, true) !== null) : found
    if (header || lists.length > 0) groups.push({ ...entry, lists, hidden: found.length - lists.length })
  }
  return { plain, groups }
}

/** A row's trouble, in words: a single URL's failing refresh says why. */
const troubleOf = (list: RuleListView, source: RuleSourceView | null, child: boolean) => {
  const trouble = listTrouble(list, source, child)
  if (trouble === null) return null
  return { tone: trouble.tone, words: trouble.kind === "failing" && source ? `Refresh failing: ${whyFailed(source)}` : trouble.words }
}

const ListsWaiting = () => (
  <div className={LIST_DETAIL_GRID} aria-busy aria-label="Loading rule lists…">
    <div className="flex min-w-0 flex-col gap-3">
      <Skeleton className="h-7 w-full rounded-md" />
      <Skeleton className="h-9 w-full rounded-md" />
      {["h-24", "h-32"].map((h) => <Skeleton key={h} className={cn("w-full rounded-lg", h)} />)}
    </div>
    <Skeleton className="hidden h-72 w-full rounded-lg @row/main:block" />
  </div>
)

function Lists({ view }: { view: View }) {
  const now = useNow()
  const [search, setSearch] = useState("")
  /* No match's Clear takes itself away: the keys go to Search, which brings it back. */
  const searchControl = useRef<HTMLElement>(null)
  const [attention, setAttention] = useState(false)
  const servers = useServerIndex()
  const { asked, params, select, go, back, replace } = useInspect({ beside: "row", also: TEST })
  const tester = useMatchTest({ watch: listsWatch(view.ruleLists) })
  const entries = entriesOf(view.ruleSources, view.ruleLists)

  /* The test: the open view says it in the address, `?test`, with no list asked for. While one stands, the address keeps what it
   * asked, and its answer's form once read, so a reload tests it again, and a list opened from it keeps it. */
  const testOpen = asked === null && params.has(TEST)
  const asking = params.get(TEST) ?? ""
  const found = shownMatch(tester.test)
  const kept = tester.test.kind === "idle" ? null : tester.test.kind === "read" ? tester.test.found.normalized : tester.sent
  const matched = found === null ? null : new Set(liveMatches(found, view.ruleLists))
  /* Each follows the other as it changes, never as the other does: the address as it asks another test, the test as it asks or
   * reads another destination. */
  const heard = useRef({ asking: "", kept: null as string | null })
  useEffect(() => {
    const was = heard.current
    heard.current = { asking, kept }
    if (asking !== was.asking && asking !== "" && asking !== tester.sent && asking !== found?.normalized) tester.ask(asking)
    else if (kept !== was.kept && kept !== null && params.has(TEST) && asking !== kept) replace(withTest(params, kept))
  })

  /* A list or source the address names that has gone, deleted here or elsewhere: beside the outline the default takes its place, the
   * address clean; pushed over it, back to the outline. */
  const gone = asked !== null && !stands(asked, view)
  const left = useRef(false)
  useEffect(() => {
    if (gone === left.current) return
    left.current = gone
    if (!gone) return
    if (docked("row")) select(null)
    else back()
  })

  const shownInspect = asked !== null && !gone ? asked : testOpen ? null : libraryDefault(view)
  const addressOf = (next: Inspect) => withTest(withInspect(params, next), kept)
  const choose = (next: Inspect) => { if (!sameInspect(asked, next)) go(addressOf(next)) }
  const testAddress = withTest(withInspect(params, null), kept ?? "")
  const clearTest = () => {
    tester.clear()
    if (params.has(TEST)) replace(withTest(params, testOpen ? "" : null))
  }

  /* A dialog's draft holds the page and the address alike, since what the inspector shows holds the dialog; what a dialog itself
   * opens as it lands passes. */
  const passing = useRef(false)
  const page = useLeaveBlocker({ holds: "address", exempt: () => passing.current })
  const add = useAddRuleList({ view, route: null, servers, onLanded: (next) => { passing.current = true; choose(next); passing.current = false } })

  const attentionCount = entries.reduce((n, e) => n + (e.kind === "group" ? Number(sourceTrouble(e.source) !== null) + e.lists.filter((l) => listTrouble(l, e.source, true) !== null).length : Number(troubled(e))), 0)
  /* Needs attention ends as the last trouble does, so one that comes later shows every list until it is asked for again. */
  if (attention && attentionCount === 0) setAttention(false)
  const { plain, groups } = searched(entries, search.trim().toLowerCase(), attention)
  const selected = (inspect: Inspect): Shown => (!sameInspect(shownInspect, inspect) ? null : asked === null ? "docked" : "asked")

  /* Nothing to list: the page alone, with no outline and no inspector beside it. */
  if (entries.length === 0) {
    return (
      <div data-slot="inspected" className="min-w-0">
        <EmptyState icon={<ListTreeIcon />} title="No rule lists">
          <Button onClick={() => add.open()}><PlusIcon />Add rule list</Button>
        </EmptyState>
        {add.dialog}
      </div>
    )
  }

  const listRow = (list: RuleListView, source: RuleSourceView | null, child: boolean) => {
    const at: Inspect = { kind: "list", id: list.id }
    const kind = child ? null : listKind(source)
    const hit = matched?.has(list.id) ?? false
    return (
      <OutlineRow key={list.id} entry={child ? "child" : "list"} list={list.id} matched={hit} to={href(addressOf(at))} shown={selected(at)} onOpen={() => choose(at)}
        mark={kind?.mark} kind={kind?.word} railed={child} name={child ? shortName(list, source) : list.name} title={list.name}
        badges={<>{hit && <RowBadge kind="matched">Matched</RowBadge>}{isNew(list, now) && <RowBadge kind="new">New</RowBadge>}</>}
        count={compact(list.domainCount + list.ipCount)} trouble={troubleOf(list, source, child)} />
    )
  }

  const outline = (
    <div className="flex min-w-0 flex-col gap-3">
      <Toolbar>
        <SearchField ref={searchControl} value={search} onValueChange={setSearch} label="Search rule lists" placeholder="Search" className="min-w-0 flex-1" />
        <Button aria-label="Add rule list" title="Add rule list" className="shrink-0" onClick={() => add.open()}><PlusIcon />Add</Button>
        {attentionCount > 0 && (
          <Toggle variant="outline" pressed={attention} onPressedChange={setAttention} className="data-[state=off]:text-warning basis-full justify-start font-normal">
            <AlertTriangleIcon aria-hidden />Needs attention ({attentionCount})
          </Toggle>
        )}
      </Toolbar>
      <OutlineNav label="Rule lists">
        <PinnedTest to={href(testAddress)} shown={testOpen ? "asked" : null} onOpen={() => go(testAddress)}
          answer={found === null || matched === null ? null : `${found.normalized} · ${counted(matched.size, "list")}`}
          onClear={tester.test.kind === "idle" ? null : clearTest} />
        {plain.length === 0 && groups.length === 0 && (
          <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-2 py-1.5">
            <NoMatch onClear={() => { setSearch(""); setAttention(false); searchControl.current?.focus({ preventScroll: true }) }} />
          </div>
        )}
        {plain.length > 0 && (
          <OutlineGroup label="Standalone lists">
            {plain.map((e) => listRow(e.list, e.kind === "single" ? e.source : null, false))}
          </OutlineGroup>
        )}
        {groups.length > 0 && (
          <OutlineGroup label="Bundles & profiles">
            {groups.map((e) => {
              const at: Inspect = { kind: "source", id: e.source.id }
              const all = listsOf(e.source, view.ruleLists)
              const kind = listKind(e.source)
              return (
                <OutlineRow key={e.source.id} entry={e.source.holds.kind === "profile" ? "profile" : "bundle"} to={href(addressOf(at))} shown={selected(at)} onOpen={() => choose(at)}
                  mark={kind.mark} name={e.source.name} title={e.source.name} strong badges={<RowBadge kind="kind">{kind.word}</RowBadge>}
                  count={counted(all.length, "list")} trouble={sourceTrouble(e.source)}
                  rail={(
                    <OutlineRail label={e.source.name}>
                      {e.lists.map((l) => listRow(l, e.source, true))}
                      {all.length === 0 ? <RailNote>No lists yet</RailNote> : e.hidden > 0 && <RailNote>{counted(e.hidden, "healthy list")} hidden</RailNote>}
                    </OutlineRail>
                  )} />
              )
            })}
          </OutlineGroup>
        )}
      </OutlineNav>
    </div>
  )

  const inspecting = asked !== null || testOpen
  return (
    <DialogDrafts.Provider value={page.drafts}>
      <ListDetailLayout inspecting={inspecting} outline={outline}
        detail={(
          <ListInspector view={view} inspect={shownInspect} route={null} pushed={inspecting} beside="row" backLabel="Rule lists" servers={servers}
            onSelect={choose} onBack={back} onAdd={(into) => add.open(into)}>
            {testOpen ? (
              <DestinationTest tester={tester} view={view} servers={servers} listTo={(id) => href(addressOf({ kind: "list", id }))}
                onOpen={(id) => choose({ kind: "list", id })} onAddSeed={(text) => add.open(null, text)} onClear={clearTest} />
            ) : undefined}
          </ListInspector>
        )} />
      {add.dialog}
      <LeaveDialog open={page.asks} blocker={page.blocker} back={() => null} onDiscard={add.close} />
    </DialogDrafts.Provider>
  )
}

/** Every rule list in an outline, standalone lists and each bundle's and profile's on its rail, and the destination test pinned over
 * them, beside the inspector of the one picked. */
export function RuleListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
