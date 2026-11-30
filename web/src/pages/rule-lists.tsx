import { useRef, useState, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { AlertTriangleIcon, ListPlusIcon, ListTreeIcon, PlusIcon, SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Toggle } from "@/components/ui/toggle"
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemPress, ItemTitle } from "@/components/ui/item"
import { InspectorLayout, libraryDefault, ListInspector, shownRow, stands, type Shown } from "@/components/inspector"
import { EmptyState, Loaded, NoMatch, Toolbar } from "@/components/page"
import { Address, whyFailed } from "@/components/rule-list"
import { fromProfileRoute, profileLists } from "@/components/rule-pipeline"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned } from "@/components/status"
import { useNow } from "@/lib/clock"
import { compact, counted } from "@/lib/format"
import { NEW_LIST, sameInspect, useInspect, usePageBlocker, type Inspect } from "@/lib/inspect"
import { stateRead, useServerIndex } from "@/lib/queries"
import { entriesOf, isNew, listsOf, listTrouble, refreshTroubled, rolledUp, shortName, tagsOf, type ListEntry } from "@/lib/rule-sources"
import { tagSummary } from "@/lib/rule-tags"
import type { RuleListView, RuleSourceView, View } from "@/lib/schema"
import { cn } from "@/lib/utils"

const ACTION_WORDS = { block: "Block", proxy: "Proxy", direct: "Direct" } as const
/** How many split routes use the lists, quietly. */
const usedWords = (lists: readonly RuleListView[]) => {
  const routes = new Set(lists.flatMap((l) => l.usedBy.flatMap((u) => (u.kind === "split" ? [u.split] : []))))
  return routes.size === 0 ? null : `Used by ${counted(routes.size, "route")}`
}

/** One list's row: its name, what it is or its trouble in its colour, and its entries. A press shows it in the inspector. */
function ListRow({ list, source, child, selected, onSelect }: { list: RuleListView; source: RuleSourceView | null; child: boolean; selected: Shown; onSelect: () => void }) {
  const now = useNow()
  const trouble = listTrouble(list, child ? null : source)
  const tags = tagsOf(list)
  const sub = trouble !== null ? <Toned tone={trouble.tone} className="whitespace-normal">{trouble.kind === "failing" && source ? `Refresh failing: ${whyFailed(source)}` : trouble.words}</Toned>
    : child ? (tags.length > 0 ? tagSummary(tags) : null)
    : source === null ? "Manual" : <Address source={source} />
  const used = usedWords([list])
  const shown = shownRow(selected)
  return (
    <li data-entry={child ? "child" : "list"} data-list={list.id}>
      <Item asChild size="xs" {...shown} className={cn("px-3", sub && "items-start", child && "pl-7", shown.className)}>
        <button type="button" onClick={onSelect}>
          <ItemContent>
            <ItemTitle>
              <span className="truncate" title={list.name}>{child ? shortName(list, source) : list.name}</span>
              {isNew(list, now) && <span className="bg-secondary text-secondary-foreground inline-flex h-4 shrink-0 items-center rounded-full border px-1.5 text-[0.625rem] font-medium">New</span>}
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

/** A bundle's or a profile's section: its header, which shows the source, with its own action, and its lists always under it. */
function SourceSection({ source, lists, shown, selected, onSelect }: { source: RuleSourceView; lists: readonly RuleListView[]; shown: readonly RuleListView[]; selected: (inspect: Inspect) => Shown; onSelect: (next: Inspect) => void }) {
  const navigate = useNavigate()
  const profile = source.holds.kind === "profile" ? source.holds : null
  /* The section is always open, so a list's trouble is said on its own row: the header rolls up only the troubles of lists a search
   * or a filter hides, and keeps the source's own. */
  const trouble = refreshTroubled(source) ? { tone: "warn" as const, words: `Refresh failing: ${whyFailed(source)}` } : rolledUp(lists.filter((l) => !shown.some((s) => s.id === l.id)))
  const canSplit = profile !== null && profileLists(source, lists).length > 0
  const here = shownRow(selected({ kind: "source", id: source.id }))
  const order = profile ? (profile.order.length > 0 ? profile.order : ["block", "proxy", "direct"] as const).map((a) => ACTION_WORDS[a]).join(" → ") : null
  return (
    <section aria-label={source.name} data-entry={profile ? "profile" : "bundle"} className="overflow-hidden rounded-lg border">
      <Item size="xs" variant="muted" {...here} className={cn("items-start rounded-none bg-muted/30 px-3", here.className)}>
        <ItemContent>
          <ItemTitle className="gap-2">
            <ItemPress className="font-semibold" title={source.name} onClick={() => onSelect({ kind: "source", id: source.id })}>{source.name}</ItemPress>
            <span className="text-muted-foreground ring-border/70 inline-flex h-4 shrink-0 items-center rounded px-1.5 text-[10px] font-medium ring-1 ring-inset">{profile ? "Profile" : "Bundle"}</span>
            <Quiet className="shrink-0 text-[11px] font-normal tabular-nums">{counted(lists.length, "list")}</Quiet>
          </ItemTitle>
          <ItemDescription><Address source={source} /></ItemDescription>
          {order && <ItemDescription>{order} · Everything else {ACTION_WORDS[profile!.defaultExit]}</ItemDescription>}
          {trouble && <ItemDescription><Toned tone={trouble.tone} className="whitespace-normal"><AlertTriangleIcon aria-hidden className="mr-1 inline size-3 align-[-2px]" />{trouble.words}</Toned></ItemDescription>}
        </ItemContent>
        <ItemActions>
          {profile === null
            ? <Button size="sm" variant="outline" className="font-normal" onClick={() => onSelect({ kind: "new", into: source.id })}><ListPlusIcon />Add list</Button>
            : <Button size="sm" variant="outline" className="font-normal" disabled={!canSplit} title={canSplit ? undefined : "No lists in this profile have entries yet"}
              onClick={() => void navigate(fromProfileRoute(source.id), { state: { inApp: true } })}><SplitIcon />Create split route</Button>}
        </ItemActions>
      </Item>
      {shown.length > 0 ? (
        <ItemGroup asChild>
          <ul className="border-t">
            {shown.map((l) => <ListRow key={l.id} list={l} source={source} child selected={selected({ kind: "list", id: l.id })} onSelect={() => onSelect({ kind: "list", id: l.id })} />)}
          </ul>
        </ItemGroup>
      ) : lists.length === 0 && <Quiet className="block border-t px-3 py-2 pl-7 text-[11px]">No lists yet</Quiet>}
    </section>
  )
}

/** Whether an entry has a trouble Needs attention keeps. */
const troubled = (entry: ListEntry): boolean =>
  entry.kind === "group" ? refreshTroubled(entry.source) || entry.lists.some((l) => listTrouble(l, null) !== null)
    : listTrouble(entry.list, entry.kind === "single" ? entry.source : null) !== null

/** The entries a search finds, by a list's name, or a source's name or address, a bundle or profile keeping its header over each of
 * its lists it finds; and under Needs attention only what is in trouble. */
function searched(entries: readonly ListEntry[], words: string, attention: boolean): ListEntry[] {
  const has = (text: string) => words === "" || text.toLowerCase().includes(words)
  return entries.flatMap((entry): ListEntry[] => {
    if (attention && !troubled(entry)) return []
    if (entry.kind === "manual") return has(entry.list.name) ? [entry] : []
    if (entry.kind === "single") return has(entry.list.name) || has(entry.source.name) || has(entry.source.address) ? [entry] : []
    const lists = entry.lists.filter((l) => (!attention || refreshTroubled(entry.source) || listTrouble(l, null) !== null) && (has(entry.source.name) || has(entry.source.address) || has(l.name)))
    return has(entry.source.name) || has(entry.source.address) || lists.length > 0 ? [{ ...entry, lists }] : []
  })
}

const ListsWaiting = () => (
  <div className="flex max-w-3xl flex-col gap-3" aria-busy aria-label="Loading rule lists…">
    <Skeleton className="h-7 w-56 rounded-md" />
    {["h-24", "h-32"].map((h) => <Skeleton key={h} className={cn("w-full rounded-lg", h)} />)}
  </div>
)

function Lists({ view }: { view: View }) {
  const [search, setSearch] = useState("")
  /* No match's Clear takes itself away: the keys go to Search, which brings it back. */
  const searchControl = useRef<HTMLElement>(null)
  const [attention, setAttention] = useState(false)
  const servers = useServerIndex()
  const { asked, seed, select, back } = useInspect()
  const page = usePageBlocker({ leaves: () => false })
  const shownInspect: Inspect = asked !== null && stands(asked, view) ? asked : libraryDefault(view)
  const entries = entriesOf(view.ruleSources, view.ruleLists)
  const attentionCount = entries.reduce((n, e) => n + (e.kind === "group" ? Number(refreshTroubled(e.source)) + e.lists.filter((l) => listTrouble(l, null) !== null).length : Number(troubled(e))), 0)
  /* Needs attention filters only while something needs it, so fixing the last trouble shows every list again, not No match. */
  const filtering = attention && attentionCount > 0
  const shown = searched(entries, search.trim().toLowerCase(), filtering)
  const plain = shown.filter((e): e is Exclude<ListEntry, { kind: "group" }> => e.kind !== "group")
  const groups = shown.filter((e): e is Extract<ListEntry, { kind: "group" }> => e.kind === "group")
  const choose = (next: Inspect) => { if (!sameInspect(asked, next)) select(next) }
  const selected = (inspect: Inspect): Shown => (!sameInspect(shownInspect, inspect) ? null : asked === null ? "docked" : "asked")
  let main: ReactNode
  if (entries.length === 0) {
    main = (
      <EmptyState icon={<ListTreeIcon />} title="No rule lists">
        <Button className="@dock/main:hidden" onClick={() => select(NEW_LIST)}><PlusIcon />Add rule list</Button>
      </EmptyState>
    )
  } else {
    main = (
      <div className="flex flex-col gap-3">
        <Toolbar>
          {/* Narrower than a row, Search and Add rule list share the first line, Search taking its room, and the filter has a line of
              its own after a break of no height, drawn up over the break's second gap. The filter stays the toolbar's own child, so
              under a finger it is a field's height. */}
          <SearchField ref={searchControl} value={search} onValueChange={setSearch} label="Search rule lists" placeholder="Search" className="w-56 @max-row/main:w-auto @max-row/main:min-w-0 @max-row/main:flex-1" />
          {attentionCount > 0 && (
            <>
              <span aria-hidden className="hidden @max-row/main:order-1 @max-row/main:block @max-row/main:h-0 @max-row/main:basis-full" />
              <Toggle variant="outline" pressed={filtering} onPressedChange={setAttention} className="text-warning font-normal @max-row/main:order-2 @max-row/main:-mt-2">
                <AlertTriangleIcon aria-hidden />Needs attention ({attentionCount})
              </Toggle>
            </>
          )}
          <Button className="ml-auto shrink-0" onClick={() => choose(NEW_LIST)}><PlusIcon />Add rule list</Button>
        </Toolbar>
        {shown.length === 0 && <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-2 py-1.5"><NoMatch onClear={() => { setSearch(""); setAttention(false); searchControl.current?.focus({ preventScroll: true }) }} /></div>}
        {plain.length > 0 && (
          <section aria-label="Lists" data-entry="lists" className="overflow-hidden rounded-lg border">
            <h2 className="bg-muted/30 text-muted-foreground border-b px-3 py-1.5 text-[11px] font-medium">Lists</h2>
            <ItemGroup asChild>
              <ul>
                {plain.map((e) => (
                  <ListRow key={e.list.id} list={e.list} source={e.kind === "single" ? e.source : null} child={false}
                    selected={selected({ kind: "list", id: e.list.id })} onSelect={() => choose({ kind: "list", id: e.list.id })} />
                ))}
              </ul>
            </ItemGroup>
          </section>
        )}
        {groups.map((e) => (
          <SourceSection key={e.source.id} source={e.source} lists={listsOf(e.source, view.ruleLists)} shown={e.lists} selected={selected} onSelect={choose} />
        ))}
      </div>
    )
  }
  return (
    <InspectorLayout inspecting={asked !== null} main={main}
      inspector={<ListInspector view={view} inspect={shownInspect} route={null} page={page} pushed={asked !== null} backLabel="Rule lists" seed={seed} servers={servers} onSelect={select} onBack={back} />} />
  )
}

/** Every rule list, grouped by the bundle or profile it is picked of, beside the inspector of the one picked. */
export function RuleListsPage() {
  return <Loaded query={stateRead} skeleton={<ListsWaiting />}>{(view) => <Lists view={view} />}</Loaded>
}
