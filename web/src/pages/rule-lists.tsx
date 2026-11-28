import { useState, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { AlertTriangleIcon, ListPlusIcon, ListTreeIcon, PlusIcon, SearchIcon, SplitIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Toggle } from "@/components/ui/toggle"
import { InspectorLayout, libraryDefault, ListInspector, stands } from "@/components/inspector"
import { EmptyState, Loaded, NoMatch, Toolbar } from "@/components/page"
import { Address, whyFailed } from "@/components/rule-list"
import { fromProfileRoute, profileLists } from "@/components/rule-pipeline"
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
/** The entry the inspector shows, its left edge drawn in the primary ink. */
const SELECTED = "bg-muted/45 shadow-[inset_3px_0_0_0_var(--color-primary)] dark:bg-muted/30"
/** The entry the docked inspector shows by default, nothing having asked: drawn only where the inspector stands beside the list. */
const SELECTED_DOCKED = "@min-[68rem]/main:bg-muted/45 @min-[68rem]/main:shadow-[inset_3px_0_0_0_var(--color-primary)] @min-[68rem]/main:dark:bg-muted/30"
type Selected = "asked" | "docked" | null
const selectedClass = (selected: Selected) => (selected === "asked" ? SELECTED : selected === "docked" ? SELECTED_DOCKED : null)
const ROW = "hover:bg-muted/40 focus-visible:ring-ring/50 flex w-full min-w-0 items-start gap-3 px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"

/** How many split routes use the lists, quietly. */
const usedWords = (lists: readonly RuleListView[]) => {
  const routes = new Set(lists.flatMap((l) => l.usedBy.flatMap((u) => (u.kind === "split" ? [u.split] : []))))
  return routes.size === 0 ? null : `Used by ${counted(routes.size, "route")}`
}

/** One list's row: its name, what it is or its trouble in its colour, and its entries. A press shows it in the inspector. */
function ListRow({ list, source, child, selected, onSelect }: { list: RuleListView; source: RuleSourceView | null; child: boolean; selected: Selected; onSelect: () => void }) {
  const now = useNow()
  const trouble = listTrouble(list, child ? null : source)
  const tags = tagsOf(list)
  const sub = trouble !== null ? <Toned tone={trouble.tone}>{trouble.kind === "failing" && source ? `Refresh failing: ${whyFailed(source)}` : trouble.words}</Toned>
    : child ? (tags.length > 0 ? <span className="truncate">{tagSummary(tags)}</span> : null)
    : source === null ? "Manual" : <Address source={source} />
  const used = usedWords([list])
  return (
    <li data-entry={child ? "child" : "list"} data-list={list.id}>
      <button type="button" aria-current={selected === "asked" || undefined} className={cn(ROW, child && "pl-7", selectedClass(selected))} onClick={onSelect}>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-medium" title={list.name}>{child ? shortName(list, source) : list.name}</span>
            {isNew(list, now) && <span className="bg-secondary text-secondary-foreground inline-flex h-4 shrink-0 items-center rounded-full border px-1.5 text-[0.625rem] font-medium">New</span>}
          </span>
          {sub && <span className="text-muted-foreground flex min-w-0 text-[11px] leading-tight">{sub}</span>}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-0.5 text-[11px] leading-tight">
          <span className="text-foreground tabular-nums">{compact(list.domainCount + list.ipCount)}</span>
          {used && <Quiet>{used}</Quiet>}
        </span>
      </button>
    </li>
  )
}

/** A bundle's or a profile's section: its header, which shows the source, with its own action, and its lists always under it. */
function SourceSection({ source, lists, shown, selected, onSelect }: { source: RuleSourceView; lists: readonly RuleListView[]; shown: readonly RuleListView[]; selected: (inspect: Inspect) => Selected; onSelect: (next: Inspect) => void }) {
  const navigate = useNavigate()
  const profile = source.holds.kind === "profile" ? source.holds : null
  /* The section is always open, so a list's trouble is said on its own row: the header rolls up only the troubles of lists a search
   * or a filter hides, and keeps the source's own. */
  const trouble = refreshTroubled(source) ? { tone: "warn" as const, words: `Refresh failing: ${whyFailed(source)}` } : rolledUp(lists.filter((l) => !shown.some((s) => s.id === l.id)))
  const canSplit = profile !== null && profileLists(source, lists).length > 0
  const here = selected({ kind: "source", id: source.id })
  const order = profile ? (profile.order.length > 0 ? profile.order : ["block", "proxy", "direct"] as const).map((a) => ACTION_WORDS[a]).join(" → ") : null
  return (
    <section aria-label={source.name} data-entry={profile ? "profile" : "bundle"} className="overflow-hidden rounded-lg border">
      <div className={cn("bg-muted/30 flex min-w-0 items-start gap-2 pr-2", selectedClass(here))}>
        <button type="button" aria-current={here === "asked" || undefined} className={cn(ROW, "hover:bg-muted/60 flex-1")} onClick={() => onSelect({ kind: "source", id: source.id })}>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-xs font-semibold" title={source.name}>{source.name}</span>
              <span className="text-muted-foreground ring-border/70 inline-flex h-4 shrink-0 items-center rounded px-1.5 text-[10px] font-medium ring-1 ring-inset">{profile ? "Profile" : "Bundle"}</span>
              <Quiet className="shrink-0 text-[11px] tabular-nums">{counted(lists.length, "list")}</Quiet>
            </span>
            <span className="text-muted-foreground flex min-w-0 text-[11px] leading-tight"><Address source={source} /></span>
            {order && <Quiet className="text-[11px] leading-tight">{order} · Everything else {ACTION_WORDS[profile!.defaultExit]}</Quiet>}
            {trouble && <Toned tone={trouble.tone} className="inline-flex min-w-0 items-center gap-1 text-[11px] leading-tight"><AlertTriangleIcon aria-hidden className="size-3 shrink-0" /><span className="truncate">{trouble.words}</span></Toned>}
          </span>
        </button>
        <span className="shrink-0 pt-1.5">
          {profile === null
            ? <Button size="sm" variant="outline" className="font-normal" onClick={() => onSelect({ kind: "new", into: source.id })}><ListPlusIcon />Add list</Button>
            : <Button size="sm" variant="outline" className="font-normal" disabled={!canSplit} title={canSplit ? undefined : "No lists in this profile have entries yet"}
              onClick={() => void navigate(fromProfileRoute(source.id), { state: { inApp: true } })}><SplitIcon />Create split route</Button>}
        </span>
      </div>
      {shown.length > 0 ? (
        <ul className="divide-border/60 divide-y border-t">
          {shown.map((l) => <ListRow key={l.id} list={l} source={source} child selected={selected({ kind: "list", id: l.id })} onSelect={() => onSelect({ kind: "list", id: l.id })} />)}
        </ul>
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
  const selected = (inspect: Inspect): Selected => (!sameInspect(shownInspect, inspect) ? null : asked === null ? "docked" : "asked")
  let main: ReactNode
  if (entries.length === 0) {
    main = (
      <EmptyState icon={<ListTreeIcon />} title="No rule lists">
        <Button className="@min-[68rem]/main:hidden" onClick={() => select(NEW_LIST)}><PlusIcon />Add rule list</Button>
      </EmptyState>
    )
  } else {
    main = (
      <div className="flex flex-col gap-3">
        <Toolbar>
          {/* On a phone Search and Add rule list share the first row, Search taking its room, and the filter has a row of its own. */}
          <InputGroup className="w-56 max-sm:w-auto max-sm:min-w-0 max-sm:flex-1 pointer-coarse:h-9">
            <InputGroupAddon><SearchIcon /></InputGroupAddon>
            <InputGroupInput placeholder="Search" aria-label="Search rule lists" value={search} onChange={(e) => setSearch(e.target.value)} />
            {search !== "" && <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="Clear search" onMouseDown={(e) => e.preventDefault()} onClick={() => setSearch("")}><XIcon /></InputGroupButton></InputGroupAddon>}
          </InputGroup>
          {attentionCount > 0 && (
            <span className="flex max-sm:order-last max-sm:basis-full">
              <Toggle variant="outline" size="sm" pressed={filtering} onPressedChange={setAttention} className="text-warning font-normal">
                <AlertTriangleIcon aria-hidden />Needs attention ({attentionCount})
              </Toggle>
            </span>
          )}
          <Button className="ml-auto shrink-0 pointer-coarse:h-9" onClick={() => choose(NEW_LIST)}><PlusIcon />Add rule list</Button>
        </Toolbar>
        {shown.length === 0 && <div data-slot="table-line" className="flex min-h-10 items-center rounded-lg border px-2 py-1.5"><NoMatch onClear={() => { setSearch(""); setAttention(false) }} /></div>}
        {plain.length > 0 && (
          <section aria-label="Lists" data-entry="lists" className="overflow-hidden rounded-lg border">
            <h2 className="bg-muted/30 text-muted-foreground border-b px-3 py-1.5 text-[11px] font-medium">Lists</h2>
            <ul className="divide-border/60 divide-y">
              {plain.map((e) => (
                <ListRow key={e.list.id} list={e.list} source={e.kind === "single" ? e.source : null} child={false}
                  selected={selected({ kind: "list", id: e.list.id })} onSelect={() => choose({ kind: "list", id: e.list.id })} />
              ))}
            </ul>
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
