/* The inspector's panes: a rule list's and a bundle's or profile's. A pane reads and acts: its name renames in place at once, its
 * Refresh and Retry now run at once, and what it edits opens in a dialog, so a pane holds no draft of its own.
 *
 * Slots: a bundle's or profile's list's way up to it [source / list]; the heading row [name ✎] [Delete], what it is under it; its
 * troubles, each with its fix; what it holds; its source, how fresh it is, Refresh and Settings; a profile's routing order; a
 * source's lists, with Add list or Create split route; what it matches; what uses it.
 * Variant predicate: a pasted list holds its entries, a bundle list its tags; a list of a bundle or profile links to it, above its
 * name and in its source's block; a profile's list has no Delete, since it goes only as its bucket does; Create split route waits,
 * saying why under it, while no list of its profile has entries.
 * Worst-case fit: 22rem wide; a long name wraps to two lines with its pencil after it, Delete staying at the row's end; a trouble's
 * buttons wrap under its words. */
import { useId, useState, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { AlertTriangleIcon, ChevronRightIcon, ListPlusIcon, PencilIcon, RefreshCwIcon, RotateCcwIcon, Settings2Icon, SplitIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Item, ItemContent, ItemTitle } from "@/components/ui/item"
import { Skeleton } from "@/components/ui/skeleton"
import { DeleteDialog } from "@/components/delete-dialog"
import { LinkWords, TextLink } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { presentClients, Section, UsedBy, type RouteContext } from "@/components/inspector"
import { NAME_REFUSALS, NameEdit } from "@/components/name-edit"
import { ReadFailed, useRead } from "@/components/page"
import { nameInUse } from "@/components/rule-list-form"
import { EditEntriesDialog, EditTagsDialog, RuleSourceSettingsDialog, StoredTags, useListText } from "@/components/rule-list-dialogs"
import { Address, RowBadge, useSourceRefresh } from "@/components/rule-list"
import { fromProfileRoute, profileLists } from "@/components/rule-pipeline"
import { DeleteButton } from "@/components/source-heading"
import { Quiet, Toned } from "@/components/status"
import { actions, type ItemWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { compact, counted, day } from "@/lib/format"
import type { Inspect } from "@/lib/inspect"
import { serversRead } from "@/lib/queries"
import { ACTION_WORDS, bucketLabel, orderWords } from "@/lib/rule-profile"
import { bucketOf, firstReadRuns, freshness, isNew, listsOf, listTrouble, refreshTroubled, shortName, sourceOf, sourceTrouble, tagsOf, whyFailed } from "@/lib/rule-sources"
import type { RuleListInput, RuleListView, RuleSourceId, RuleSourceUpdate, RuleSourceView, ServerView, View } from "@/lib/schema"
import { NAME_IN_USE } from "@/lib/troubles"
import { isPending, useControl, useControls } from "@/lib/use-write"
import type { Action } from "@/lib/write"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>

/* ───── what every pane says the same way ───── */

/** What a rename sends over what is stored: the name, every other field as it is. */
type Renamed<B> = { readonly name: string; readonly revision: number; readonly body: (name: string) => B }

/** A list's rename: the name over its origin as stored, a pasted list's text kept (`null`), a bundle list's tags and a profile list's
 * bucket as they are, so the daemon reads nothing. */
const listRenamed = (list: RuleListView): Renamed<RuleListInput> => ({
  name: list.name, revision: list.revision,
  body: (name) => (list.origin.kind === "manual" ? { name, origin: { kind: "manual", text: null } } : { name, origin: { kind: "from", sourceId: list.origin.sourceId, pick: list.origin.pick } }),
})

/** A source's rename: the name over its URL, kept unseen (`null`), and its schedule as stored, so the daemon reads nothing. */
const sourceRenamed = (source: RuleSourceView): Renamed<RuleSourceUpdate> => ({
  name: source.name, revision: source.revision,
  body: (name) => ({ name, url: null, refreshEverySeconds: source.refreshEverySeconds, paused: source.paused }),
})

/** A heading's rename, a single control that saves at once, as a split route's does. A rename over a name that changed since the
 * field opened is a conflict, whose Keep mine renames over what is stored then; a refused name opens the field again under the
 * heading while it can, and is a toast otherwise. */
function useRename<B>(action: Action<B, unknown, ItemWay>, now: Renamed<B>, then: (data: View) => Renamed<B> | null) {
  const rename = useControl(action, "rename")
  const [from, setFrom] = useState<{ name: string; revision: number } | null>(null)
  const out = isPending(rename.phase)
  return {
    shown: (rename.sent as { name?: string } | null)?.name || now.name,
    pending: out && rename.way === "rename",
    waits: out,
    refusal: rename.refusal,
    onOpenChange: (open: boolean) => setFrom(open ? { name: now.name, revision: now.revision } : null),
    onCommit: (name: string, canDraw: () => boolean) => rename.press(now.body(name), {
      what: now.name, precondition: { kind: "replace", revision: from !== null && from.name !== now.name ? from.revision : now.revision },
      shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && canDraw(),
      conflict: (data) => {
        const stored = then(data as View)
        return stored === null ? null : { kind: "control", theirs: stored.name, mine: name, again: { pressed: stored.body(name), precondition: { kind: "replace", revision: stored.revision } } }
      },
    }),
  }
}
type Rename = ReturnType<typeof useRename>

/** What kind of list it is, under its name: pasted, a URL's one list, or picked of a bundle or a profile, with its bucket where its
 * name no longer says it. */
function KindWords({ source, list }: { source: RuleSourceView | null; list: RuleListView }) {
  if (source === null) return "Manual list"
  if (source.holds.kind === "single") return "Single URL"
  const bucket = source.holds.kind === "profile" ? bucketOf(list) : null
  const said = bucket !== null && shortName(list, source) === bucketLabel(bucket)
  return [`${source.holds.kind === "bundle" ? "Bundle" : "Profile"} list · ${source.name}`, bucket && !said && bucketLabel(bucket)].filter(Boolean).join(" · ")
}

/** A pane's heading: the way up to what holds it (`crumb`), its name, renamed in place at once, Delete at the row's end, and what it
 * is under them. */
function Heading({ rename, refuse, subtitle, badge, crumb, onDelete, deleteName }: {
  rename: Rename; refuse: (text: string) => string | null; subtitle: ReactNode; badge?: ReactNode; crumb?: ReactNode; onDelete: (() => void) | null; deleteName: string
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 px-3 pt-3 pb-1">
      {crumb}
      <div data-slot="inspector-heading" className="group/heading flex min-h-7 min-w-0 items-start justify-between gap-2">
        <span className="flex min-w-0 flex-1 items-start gap-1.5">
          <NameEdit lines={2} shown={rename.shown} pending={rename.pending} waits={rename.waits} refusal={rename.refusal} refuse={refuse}
            onOpenChange={rename.onOpenChange} onCommit={rename.onCommit} />
          {badge && <span className="flex h-7 shrink-0 items-center">{badge}</span>}
        </span>
        {/* A name being typed takes the row, Delete going until it is named. */}
        {onDelete && <span className="shrink-0 group-has-[[data-editing]]/heading:hidden"><DeleteButton name={deleteName} disabled={rename.waits} onDelete={onDelete} /></span>}
      </div>
      <Quiet className="min-w-0 truncate text-[11px] leading-tight">{subtitle}</Quiet>
    </div>
  )
}

/** A trouble at the pane's top: what it is in its colour, what it means, and the press that fixes it. */
function Trouble({ tone, words, children, actions: buttons }: { tone: "warn" | "bad"; words: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div role="note" data-slot="trouble" data-tone={tone}
      className={cn("mx-3 mt-2 flex flex-col gap-2 rounded-md border px-3 py-2 text-xs/relaxed", tone === "bad" ? "border-destructive/30 bg-destructive/5" : "border-warning/35 bg-warning/10")}>
      <span className="flex items-start gap-2">
        <AlertTriangleIcon aria-hidden className={cn("mt-0.5 size-3.5 shrink-0", tone === "bad" ? "text-destructive" : "text-warning")} />
        <span className="min-w-0 [overflow-wrap:anywhere]"><Toned tone={tone} className="font-medium">{words}</Toned>{children && <> · <span className="text-foreground">{children}</span></>}</span>
      </span>
      {buttons && <span className="flex flex-wrap items-center gap-1.5 pl-5.5">{buttons}</span>}
    </div>
  )
}

const SettingsButton = ({ onPress, variant = "outline" }: { onPress: () => void; variant?: "outline" | "ghost" }) =>
  <Button size="sm" variant={variant} onClick={onPress}><Settings2Icon />Settings</Button>

/** A failing refresh's trouble: why, Retry now, that a refresh interrupts nothing, and Settings, where a URL that moved is fixed. */
function RefreshFailing({ source, onSettings }: { source: RuleSourceView; onSettings: () => void }) {
  const refresh = useSourceRefresh(source)
  if (!refreshTroubled(source)) return null
  return (
    <Trouble tone="warn" words={`Refresh failing: ${whyFailed(refresh.source)}`}
      actions={<>
        <BusyButton size="sm" variant="outline" icon={<RotateCcwIcon />} busy={refresh.running} onClick={refresh.go}>Retry now</BusyButton>
        <SettingsButton variant="ghost" onPress={onSettings} />
        <Quiet className="basis-full">Refreshing doesn&apos;t interrupt connections</Quiet>
      </>} />
  )
}

/** A source's own trouble that is no failing refresh: a paused profile whose last read lacked tags. */
function MissingTags({ source }: { source: RuleSourceView }) {
  const trouble = sourceTrouble(source)
  if (trouble?.kind !== "missing") return null
  return <Trouble tone={trouble.tone} words={trouble.words}>Its lists keep what was read before.</Trouble>
}

/** Where a list's or a source's entries come from: its bundle or profile, a press away, or its address; how fresh they are and how
 * often they are read; Refresh, which a failing refresh's Retry now stands in for, and Settings. */
function SourceBlock({ title, source, parent, onSettings }: { title: string; source: RuleSourceView; parent: ReactNode; onSettings: () => void }) {
  const now = useNow()
  const refresh = useSourceRefresh(source)
  return (
    <Section title={title}>
      {parent}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <p data-slot="freshness" className="text-muted-foreground min-w-0 text-xs/relaxed">{freshness(source, now)}</p>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {!refreshTroubled(source) && (
            <BusyButton size="sm" variant="outline" icon={<RefreshCwIcon />} busy={refresh.running} disabled={firstReadRuns(source)} onClick={refresh.go}>Refresh</BusyButton>
          )}
          <SettingsButton onPress={onSettings} />
        </span>
      </div>
    </Section>
  )
}

/** What a list matches, and the matching rule that applies to what it holds. */
function Matches({ counts }: { counts: Pick<RuleListView, "domainCount" | "ipCount" | "skipped"> }) {
  const { domainCount, ipCount, skipped } = counts
  const notes = [domainCount > 0 && "Domains match TCP only (UDP 443 blocked)", ipCount > 0 && "IPv4 matches TCP & UDP"].filter(Boolean) as string[]
  return (
    <Section title="Matches">
      <dl className="grid grid-cols-3 gap-2 text-xs">
        {[["Domains", domainCount], ["IPv4 / CIDR", ipCount], ["Skipped", skipped]].map(([name, n]) => (
          <div key={name} className="flex min-w-0 flex-col">
            <dt className="text-muted-foreground truncate text-[11px]">{name}</dt>
            <dd className={cn("font-medium tabular-nums", name === "Skipped" && (n as number) > domainCount + ipCount && "text-warning")}>{compact(n as number)}</dd>
          </div>
        ))}
      </dl>
      {notes.length > 0 && <Quiet className="text-[11px] leading-snug">{notes.join(" · ")}</Quiet>}
    </Section>
  )
}

/** The lines of a pasted list's preview: its first lines, the rest counted. */
const PREVIEW_LINES = 12

/** A pasted list's entries as stored, read-only: its first lines, and how many more. */
function EntriesPreview({ list }: { list: RuleListView }) {
  const { text, failed } = useListText(list)
  if (failed) return <ReadFailed {...failed} place="row" />
  if (text === undefined) return <span role="status" aria-label="Loading entries…"><Skeleton className="h-20 w-full rounded-md" /></span>
  const lines = text.text.split("\n").filter((l) => l.trim() !== "")
  if (lines.length === 0) return <Quiet className="text-xs">No entries</Quiet>
  return (
    <div data-slot="entries-preview" className="bg-muted/30 flex flex-col gap-0.5 rounded-md border px-2.5 py-2 font-mono text-xs/relaxed">
      <pre aria-label="Entries" className="max-h-48 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{lines.slice(0, PREVIEW_LINES).join("\n")}</pre>
      {lines.length > PREVIEW_LINES && <Quiet className="font-sans text-[11px]">{counted(lines.length - PREVIEW_LINES, "more line")}</Quiet>}
    </div>
  )
}

/** Which dialog a pane has open, and the count of its control's saves then: an opening a Save of its draft has landed for is drawn no
 * more, so it closes in the render that sees the landing. */
type Opening =
  | { readonly kind: "entries"; readonly saved: number }
  | { readonly kind: "tags"; readonly saved: number; readonly initial: readonly string[] | null }
  | { readonly kind: "settings"; readonly saved: number }
  | { readonly kind: "delete" }

/* ───── a list ───── */

type ListProps = { list: RuleListView; view: View; route: RouteContext | null; servers: Servers; onSelect: (next: Inspect) => void }

/** A list in the inspector: its name and kind, its trouble with its fix, what it holds, where it comes from, what it matches and
 * the routes that use it. A single URL's list is its source too: its name is the source's, and its Settings the source's. */
export function ListPane(props: ListProps) {
  const source = sourceOf(props.list, props.view.ruleSources)
  return source?.holds.kind === "single" ? <SingleList {...props} source={source} /> : <PickedList {...props} />
}

/** A single URL's list, renamed as its source is, which names its one list. */
function SingleList({ source, ...props }: ListProps & { source: RuleSourceView }) {
  const rename = useRename(actions.ruleSource(source.id), sourceRenamed(source), (data) => { const s = data.ruleSources.find((x) => x.id === source.id); return s ? sourceRenamed(s) : null })
  return <ListBody {...props} rename={rename} />
}

/** A pasted list, or one of a bundle or profile, renamed as a list. */
function PickedList(props: ListProps) {
  const { list } = props
  const rename = useRename(actions.ruleList(list.id, list.origin), listRenamed(list), (data) => { const l = data.ruleLists.find((x) => x.id === list.id); return l ? listRenamed(l) : null })
  return <ListBody {...props} rename={rename} />
}

function ListBody({ list, view, route, servers, onSelect, rename }: ListProps & { rename: Rename }) {
  const now = useNow()
  const source = sourceOf(list, view.ruleSources)
  const single = source?.holds.kind === "single"
  const controls = useControls()
  const [opening, setOpening] = useState<Opening | null>(null)
  const serverList = useRead(serversRead)
  const listAction = actions.ruleList(list.id, list.origin)
  const savedOf = (kind: "entries" | "tags" | "settings") => (kind === "settings" && source !== null ? controls.shown(actions.ruleSource(source.id)) : controls.shown(listAction)).saved
  const manual = list.origin.kind === "manual"
  const tagged = list.origin.kind === "from" && list.origin.pick.kind === "tags"
  const profiled = source?.holds.kind === "profile"
  const clients = presentClients([list], view)
  const sourceClients = source !== null && !single ? presentClients(listsOf(source, view.ruleLists), view) : clients
  const trouble = listTrouble(list, source)
  const snapshot = list.state?.updatedAt ? day(list.state.updatedAt, now) : null
  const tags = tagsOf(list)
  const missing = (list.state?.missingTags ?? []).filter((t) => tags.includes(t))
  const inRoute = route !== null && route.rules.some((r) => r.list === list.id)
  const open = (kind: "entries" | "tags" | "settings", initial: readonly string[] | null = null) => {
    const saved = savedOf(kind)
    setOpening(kind === "tags" ? { kind, saved, initial } : { kind, saved })
  }
  const drawn = opening !== null && (opening.kind === "delete" || savedOf(opening.kind) === opening.saved) ? opening : null
  const openSettings = () => open("settings")
  const toSource = source !== null && !single ? () => onSelect({ kind: "source", id: source.id }) : null
  const crumb = toSource && source && (
    <nav aria-label="Breadcrumb" data-slot="breadcrumb" className="text-muted-foreground flex min-w-0 items-center gap-1 text-[11px] leading-tight">
      <TextLink className="min-h-5 shrink-0 text-[11px]" onClick={toSource}><LinkWords className="max-w-40 truncate">{source.name}</LinkWords></TextLink>
      <span aria-hidden>/</span>
      <span aria-current="page" className="min-w-0 truncate">{shortName(list, source)}</span>
    </nav>
  )
  const parent = source === null ? null : single ? <span className="text-xs"><Address source={source} /></span> : (
    <TextLink className="gap-0.5 text-xs" onClick={toSource ?? undefined}>
      <LinkWords className="truncate">{source.name}</LinkWords><ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
    </TextLink>
  )
  return (
    <div className="flex min-w-0 flex-col" data-control={single && source ? `${actions.ruleSource(source.id).control} ${listAction.control}` : listAction.control}>
      <Heading rename={rename} deleteName={list.name} crumb={crumb} subtitle={<KindWords source={source} list={list} />} badge={isNew(list, now) ? <RowBadge kind="new">New</RowBadge> : undefined}
        refuse={(t) => (nameInUse(view.ruleLists, t, list.id) ? NAME_IN_USE : null)} onDelete={profiled ? null : () => setOpening({ kind: "delete" })} />
      {trouble?.kind === "removed" && (
        <Trouble tone="bad" words="Removed upstream" actions={inRoute && route ? <>
          <Button size="sm" variant="outline" disabled={route.locked} onClick={() => route.removeRuleOf(list.id)}>Remove rule</Button>
          <Button size="sm" variant="ghost" disabled={route.locked} onClick={() => route.pickAnother(list.id)}>Pick another</Button>
        </> : undefined}>
          {source?.name ?? "Its profile"} no longer has this list.{snapshot && ` Still matching the ${snapshot} snapshot.`}{!inRoute && " Remove it from split routes below; sidegate deletes it once unused."}
        </Trouble>
      )}
      {trouble?.kind === "missing" && source !== null && (
        <Trouble tone={trouble.tone} words={trouble.words} actions={tagged && <>
          {missing.length > 0 && missing.length < tags.length && (
            <Button size="sm" variant="outline" onClick={() => open("tags", tags.filter((t) => !missing.includes(t)))}>Remove missing {missing.length === 1 ? "tag" : "tags"}</Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => open("tags")}>Change tags</Button>
        </>}>
          No longer in {source.name}.{snapshot && ` Still matching the ${snapshot} snapshot.`}
        </Trouble>
      )}
      {trouble?.kind === "empty" && (
        <Trouble tone="bad" words="No entries" actions={manual && <Button size="sm" variant="outline" onClick={() => open("entries")}><PencilIcon />Edit entries</Button>}>
          The list matches nothing.
        </Trouble>
      )}
      {source !== null && <RefreshFailing source={source} onSettings={openSettings} />}
      {manual && (
        <Section title="Entries" aside={<Button size="sm" variant="outline" onClick={() => open("entries")}><PencilIcon />Edit</Button>}>
          <EntriesPreview list={list} />
        </Section>
      )}
      {tagged && source !== null && (
        <Section title="Tags" aside={<Button size="sm" variant="outline" onClick={() => open("tags")}><PencilIcon />Change</Button>}>
          <StoredTags tags={tags} missing={missing} />
        </Section>
      )}
      {source !== null && <SourceBlock title={single ? "Source" : source.holds.kind === "bundle" ? "Bundle" : "Profile"} source={source} parent={parent} onSettings={openSettings} />}
      <Matches counts={list} />
      <Section title="Used by"><UsedBy lists={[list]} view={view} servers={servers} focus={list.id} /></Section>
      {drawn?.kind === "entries" && <EditEntriesDialog list={list} clients={clients} onClose={() => setOpening(null)} />}
      {drawn?.kind === "tags" && source !== null && <EditTagsDialog list={list} source={source} clients={clients} initialTags={drawn.initial} onClose={() => setOpening(null)} />}
      {drawn?.kind === "settings" && source !== null && <RuleSourceSettingsDialog source={source} clients={sourceClients} saveLabel={single ? "Save list" : "Save"} onClose={() => setOpening(null)} />}
      {drawn?.kind === "delete" && <DeleteDialog doomed={{ kind: "ruleList", ruleList: list }} view={view} servers={servers} list={serverList} onClose={() => setOpening(null)} />}
    </div>
  )
}

/* ───── a bundle or a profile ───── */

/** A bundle or a profile: its name, its trouble, where it is read from and how fresh, a profile's routing order, its lists with Add
 * list or Create split route, and the routes that use them. */
export function SourcePane({ source, view, servers, onSelect, onAdd }: {
  source: RuleSourceView; view: View; servers: Servers; onSelect: (next: Inspect) => void; onAdd: (into: RuleSourceId) => void
}) {
  const navigate = useNavigate()
  const now = useNow()
  const action = actions.ruleSource(source.id)
  const rename = useRename(action, sourceRenamed(source), (data) => { const s = data.ruleSources.find((x) => x.id === source.id); return s ? sourceRenamed(s) : null })
  const controls = useControls()
  const [opening, setOpening] = useState<Opening | null>(null)
  const serverList = useRead(serversRead)
  const lists = listsOf(source, view.ruleLists)
  const clients = presentClients(lists, view)
  const profile = source.holds.kind === "profile" ? source.holds : null
  const canSplit = profile !== null && profileLists(source, lists).length > 0
  const openSettings = () => setOpening({ kind: "settings", saved: controls.shown(action).saved })
  const why = useId()
  return (
    <div className="flex min-w-0 flex-col" data-control={`${action.control} ${actions.refreshRuleSource(source.id).control}`}>
      <Heading rename={rename} deleteName={source.name} subtitle={`${profile ? "Profile" : "Bundle"} · ${counted(lists.length, "list")}`}
        refuse={() => null} onDelete={() => setOpening({ kind: "delete" })} />
      <RefreshFailing source={source} onSettings={openSettings} />
      <MissingTags source={source} />
      <SourceBlock title="Source" source={source} parent={<span className="text-xs"><Address source={source} /></span>} onSettings={openSettings} />
      {profile !== null && (
        <Section title="Routing order">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Order</dt><dd>{orderWords(profile.order)}</dd>
            <dt className="text-muted-foreground">Everything else</dt><dd>{ACTION_WORDS[profile.defaultExit]}</dd>
          </dl>
        </Section>
      )}
      <Section title="Lists" aside={profile === null
        ? <Button size="sm" variant="outline" onClick={() => onAdd(source.id)}><ListPlusIcon />Add list</Button>
        /* Waiting, it keeps the keys, so what it waits for is read out as it is reached, and said under it. */
        : <Button size="sm" variant="outline" aria-disabled={!canSplit || undefined} aria-describedby={canSplit ? undefined : why}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onClick={() => { if (canSplit) void navigate(fromProfileRoute(source.id), { state: { inApp: true } }) }}><SplitIcon />Create split route</Button>}>
        {profile !== null && !canSplit && <Quiet className="text-[11px] leading-snug"><span id={why}>No lists in this profile have entries yet</span></Quiet>}
        {lists.length === 0 ? <Quiet className="text-xs">No lists yet</Quiet> : (
          <ul className="flex flex-col">
            {lists.map((l) => {
              const t = listTrouble(l, source, true)
              return (
                <li key={l.id}>
                  <Item asChild size="xs" className="px-1.5 py-1">
                    <button type="button" onClick={() => onSelect({ kind: "list", id: l.id })}>
                      <ItemContent>
                        <ItemTitle className="font-normal"><span className="truncate">{shortName(l, source)}</span>{isNew(l, now) && <RowBadge kind="new">New</RowBadge>}</ItemTitle>
                      </ItemContent>
                      <ItemContent className="flex-row items-center gap-2">
                        {t ? <Toned tone={t.tone}>{t.words}</Toned> : <Quiet>{compact(l.domainCount + l.ipCount)}</Quiet>}
                        <ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                      </ItemContent>
                    </button>
                  </Item>
                </li>
              )
            })}
          </ul>
        )}
      </Section>
      <Section title="Used by"><UsedBy lists={lists} view={view} servers={servers} focus={null} /></Section>
      {opening?.kind === "settings" && controls.shown(action).saved === opening.saved && <RuleSourceSettingsDialog source={source} clients={clients} saveLabel="Save" onClose={() => setOpening(null)} />}
      {opening?.kind === "delete" && <DeleteDialog doomed={{ kind: "ruleSource", ruleSource: source }} view={view} servers={servers} list={serverList} onClose={() => setOpening(null)} />}
    </div>
  )
}
