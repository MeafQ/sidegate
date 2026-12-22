import { memo, useState, type MouseEvent, type ReactNode } from "react"
import { Link } from "react-router"
import { ChevronDownIcon, CircleDotIcon, FlagIcon, PencilIcon, SquareCheckIcon, type LucideIcon } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Fact, HOVER_GROUND, LinkWords, TextLink, Tip, type Line } from "@/components/card"
import { BoxMark, TickBox } from "@/components/commit"
import { Drawn, type Drawing, type FacetOption } from "@/components/facet"
import { FilterHeader, matchesAmong, type FieldKey, type FieldValue, type FilterField } from "@/components/filter-chips"
import { countryDrawing } from "@/components/flag"
import { offlineStatusLine, RatingFact, stabilityHeader, StabilityCell } from "@/components/server"
import { ServerTest } from "@/components/server-details"
import { CarryGroups, EntityMark, USED_BY_MORE_TRIGGER } from "@/components/entity"
import { placed, type RowPlace } from "@/components/row-window"
import { ageLine, PingFigures, Quiet, RatingMark, Toned } from "@/components/status"
import { ALL_COUNTRIES, COUNTRY_REGIONS, type CountryRegion } from "@/lib/countries"
import { PROTOCOL_WORDS, TRANSPORT_WORDS, countryName, namesTransport } from "@/lib/format"
import { failedAt, stabilityOf } from "@/lib/failures"
import { lastOnlineWords, RATING_WORDS, STANDING_WORDS, pingAge, pingPair, pingSpoken, rate, serverStanding, type Rating, type ServerRating } from "@/lib/health"
import { getLocale, intlLocale, t, tp, type Locale } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import { useMainWide } from "@/lib/main-width"
import { Protocol, type Box as BoxCondition, type ServerView, type SourceView } from "@/lib/schema"
import { carryGroupWords, exitAt, groupCarries, type Carry } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** A press in the Used by or Source cell is its own link's or button's, never the row's, whose press opens the details. */
const ownPress = { onClick: (e: MouseEvent) => e.stopPropagation() }

const MORE_CHEVRON = <ChevronDownIcon aria-hidden className="text-muted-foreground size-3 shrink-0" />

/** Ping column header card explaining the p50 / p95 figure pair (or p50 alone on narrow widths where p95 hides). */
function PingHeaderFact() {
  const wide = useMainWide(49)
  const lines: Line[] = wide
    ? [{ name: "p50", words: t("server.ping.p50Desc") }, { name: "p95", words: t("server.ping.p95Desc") }]
    : [{ name: "p50", words: t("server.ping.p50Desc") }]
  const label = t("server.col.ping")
  return (
    <Fact lines={lines} label={label} side="bottom" align="end" className="inline-flex justify-center align-middle pointer-coarse:ml-0 pointer-coarse:pl-0">
      {label}
    </Fact>
  )
}

/** The Used by cell: a quiet dash when unused, or a compact count trigger (`1 ⌄`, `2 ⌄`) opening the grouped `CarryGroups`
 * popover naming each active exit and what routes or clients ride it on this server. */
function UsedByCell({ carries }: { carries: readonly Carry[] }) {
  const [open, setOpen] = useState(false)
  const groups = groupCarries(carries)
  if (groups.length === 0) return <Quiet>—</Quiet>
  const count = groups.length
  const summary = tp("count.exit", count)
  const label = `${summary}: ${groups.map(carryGroupWords).join(", ")}`
  return (
    <span {...ownPress} className="inline-flex">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" data-slot="used-by-more" aria-label={label}
            className={cn(USED_BY_MORE_TRIGGER, "-my-0.5 inline-flex min-h-6 pointer-coarse:min-h-7 items-center gap-1 tabular-nums")}>
            <span>{count}</span>
            {MORE_CHEVRON}
          </button>
        </PopoverTrigger>
        <PopoverContent side="bottom" align="end" aria-label={t("server.usedByPopover", { summary })} className="w-auto max-w-[min(28rem,calc(100vw-2rem))] gap-1.5">
          <CarryGroups groups={groups} surface="popover" onFollow={() => setOpen(false)} />
        </PopoverContent>
      </Popover>
    </span>
  )
}

/** A server's source, opening its tab, drawn with `LinkWords` solid underline (without repeating the source-kind icon per row;
 * the Source filter dropdown and chips keep the icon). A source no longer listed is its word. */
function SourceCell({ id, sources }: { id: string; sources: readonly SourceView[] }) {
  const source = sources.find((x) => x.id === id)
  if (!source) return <Quiet>{t("filter.removed")}</Quiet>
  const to = exitAt({ kind: "source", source: source.id })
  const drawing = SOURCE.values!.draw(id, { sources, ticked: null })
  return (
    <span {...ownPress} className="flex min-w-0">
      <TextLink asChild className="max-w-full min-w-0 text-muted-foreground hover:text-foreground">
        <Link to={to!} title={source.name}>
          <span data-facet="source" className="inline-flex max-w-full min-w-0 items-center">
            <LinkWords className="min-w-0 truncate">{drawing.words}</LinkWords>
          </span>
        </Link>
      </TextLink>
    </span>
  )
}

/** What a table has beyond its dot, Country, Name, Protocol, Ping, Stability, Used by and Test. A source's own table has no Source,
 * only a group's has boxes, and only a pasted source's has each server's Edit. */
type Shape = { ofSource: boolean; ofGroup: boolean; ofManual: boolean }

/** Dimming for rows a group's rule leaves out. */
const OUTSIDE = "text-muted-foreground"

/** What drawing a value reads: the list's sources by name, and on a group's tab the servers ticked in it. */
export type Names = { sources: readonly SourceView[]; ticked: ReadonlySet<string> | null }

/** One row's box, as the group's `Box` has it for that server. */
type RowBox = { ticked: boolean; waits: "quick" | "slow" | null; dimmed: boolean; control: string }

/** What a row's columns read besides its server. It holds no function and no object that a draw of the page makes anew, so a row
 * draws again only when something it shows moved. */
type Row = {
  sources: readonly SourceView[]
  /** When the page drew, which the Stability cells read. */
  now: number
  /** It sits under its multi-server home config's heading, so its name is its tag alone. */
  underHome: boolean
  /** Its home config holds only this one server, so a generic "proxy" tag adds nothing after its remarks. */
  soleInHome: boolean
  /** The routes it carries, the same array while they say the same. */
  uses: readonly Carry[]
  /** A slot uses it right now through the tab's own source or group. */
  inUse: boolean
  box: RowBox | null
  /** Opens the server's details, from the control the press was on, which takes the keys back when they close. */
  open: (s: ServerView, from: HTMLElement) => void
  tick: (s: ServerView) => void
  /** Opens a pasted server's Edit, from its pencil, which takes the keys back when it closes. */
  edit: (s: ServerView, from: HTMLElement) => void
}

/** One filter. `values` says which a server has and how each is drawn: its column's cells draw with `draw` too, so an option and a
 * chip look like the cell they filter. `offered` lists the values to offer, in order, from the servers an option counts; by default,
 * those they have, by their words, then the rest of `all`. A filter without `values` is a pattern alone. */
type Facet = {
  key: FieldKey
  label: string
  values?: {
    of: (s: ServerView, n: Names) => string[]
    draw: (value: string, n: Names) => Drawing
    offered?: (servers: ServerView[], n: Names) => string[]
    /** Every value there is, in order, so a rule can name one that no server has now. */
    all?: readonly string[]
    presets?: readonly CountryRegion[]
    /** A short set of values, as Status's three, ticked with no search. */
    searched?: false
  }
}

export const STATUSES = ["good", "bad", "none"] as const satisfies readonly ServerRating[]

const COLLATOR: Partial<Record<Locale, Intl.Collator>> = {}
const collator = () => {
  const locale = getLocale()
  return (COLLATOR[locale] ??= new Intl.Collator(intlLocale()))
}

const COUNTRIES_SORTED: Partial<Record<Locale, readonly string[]>> = {}
function sortedCountries(): readonly string[] {
  const locale = getLocale()
  const cached = COUNTRIES_SORTED[locale]
  if (cached) return cached
  const compare = collator().compare
  const sorted = ALL_COUNTRIES.toSorted((a, b) => compare(countryName(a), countryName(b)))
  COUNTRIES_SORTED[locale] = sorted
  return sorted
}

const NAME: Facet = { key: "name", get label() { return t("server.col.name") } }
const STATUS: Facet = { key: "status", get label() { return t("server.col.status") }, values: {
  of: (s) => [rate(s).rating],
  draw: (rating) => ({ words: RATING_WORDS[rating as Rating], mark: <RatingMark rating={rating as Rating} /> }),
  offered: () => [...STATUSES],
  searched: false,
} }
const COUNTRY: Facet = { key: "country", get label() { return t("server.col.country") }, values: {
  of: (s) => (s.country.code ? [s.country.code] : []),
  draw: (code) => countryDrawing(code || null),
  get all() { return sortedCountries() },
  presets: COUNTRY_REGIONS,
} }
const SOURCE: Facet = { key: "source", get label() { return t("server.col.source") }, values: {
  of: (s) => [s.source],
  draw: (id, n) => {
    const origin = n.sources.find((x) => x.id === id)?.origin.kind
    return { words: sourceName(n.sources, id), ...(origin && { mark: <EntityMark kind={origin} /> }) }
  },
  /* Every source, so a group's rule can name one that has no server now. */
  offered: (_, n) => n.sources.map((x) => x.id as string),
} }
const PROTOCOL: Facet = { key: "protocol", get label() { return t("server.col.protocol") }, values: {
  of: (s) => [s.protocol],
  draw: (protocol) => ({ words: PROTOCOL_WORDS[protocol as Protocol] }),
  all: Protocol.options.toSorted((a, b) => PROTOCOL_WORDS[a].localeCompare(PROTOCOL_WORDS[b])),
} }
/** A box's two values, as the box column's filter offers them, each drawn as its box: ticked, or empty. */
const BOX_WORDS: Record<NonNullable<BoxCondition>, string> = {
  get ticked() { return t("server.box.selected") },
  get unticked() { return t("server.box.notSelected") },
}
const boxValue = (ticked: boolean): NonNullable<BoxCondition> => (ticked ? "ticked" : "unticked")

const BOX: Facet = { key: "box", get label() { return t("server.col.selection") }, values: {
  of: (s, n) => (n.ticked ? [boxValue(n.ticked.has(s.id))] : []),
  draw: (value) => ({ words: BOX_WORDS[value as NonNullable<BoxCondition>], mark: <BoxMark ticked={value === "ticked"} /> }),
  offered: () => ["ticked", "unticked"],
} }

/** A filter's values to offer, in order, each with how many servers have it. */
export function tallied({ values }: Facet, servers: ServerView[], n: Names): FacetOption[] {
  if (!values) return NO_OPTIONS
  const counts = new Map<string, number>()
  for (const s of servers) for (const value of new Set(values.of(s, n))) counts.set(value, (counts.get(value) ?? 0) + 1)
  const all = values.all
  const compare = collator().compare
  const offered = values.offered?.(servers, n)
    ?? [...new Set([...[...counts.keys()].toSorted((a, b) => compare(values.draw(a, n).words, values.draw(b, n).words)), ...all ?? []])]
  return offered.map((value) => ({ value, drawing: values.draw(value, n), aside: counts.get(value) ?? 0, other: all !== undefined && !counts.has(value) }))
}

export const NO_OPTIONS: FacetOption[] = []

/** A filter's options: the values to offer, then any the filter holds that isn't one of them. */
export function optionsOf({ values }: Facet, offered: FacetOption[], chosen: string[], n: Names): FacetOption[] {
  if (!values) return NO_OPTIONS
  const kept = chosen.filter((value) => !offered.some((o) => o.value === value))
  return kept.length === 0 ? offered : [...offered, ...kept.map((value) => ({ value, drawing: values.draw(value, n), aside: 0, other: values.all !== undefined }))]
}

/** Whether a server passes a filter that hides. A name pattern passes what the daemon matched, `named`, and everything while it
 * hasn't said. */
export function passes(field: FieldValue, s: ServerView, named: ReadonlySet<string> | null, n: Names): boolean {
  if (field.kind === "pattern") return named === null || named.has(s.id)
  const has = FACET_OF.get(field.key)?.values?.of(s, n) ?? []
  if (field.kind === "one") return field.value === null || has.includes(field.value)
  return matchesAmong(field.value, has)
}

type ColumnKey = "box" | "status" | "country" | "name" | "source" | "protocol" | "ping" | "stability" | "usedBy" | "test" | "edit"

/** One column: whether a table has it, which filters its header opens, and the width below which it hides. No header sorts:
 * each tab has one order, `Order`. A hidden column's filters stay in the chip line's Filter button. A `compact` column's
 * header is `icon` alone, opening its filter, or nothing to see where it has none. `width` is the same on every tab, so a column
 * sits in one place whatever the rows say. A column hides below a width where Name keeps at least 128px. */
export type Column = {
  key: ColumnKey
  label: string
  /** What the header shows for `label` below `@dock`, where the column is narrow. */
  short?: string
  /** What the header's card says, opened by hover, keyboard focus and a tap. */
  about?: Line[]
  has?: (shape: Shape) => boolean
  filters?: Facet[]
  /** The class that hides it below its width. */
  hide?: string
  compact?: { icon?: LucideIcon }
  /** Set on the header. Name's is auto: it takes what the others leave, and truncates, so Ping and Stability stay in sight on a phone. */
  width: string
  head?: string
  cell?: string
  render: (s: ServerView, r: Row) => ReactNode
}

const sourceName = (sources: readonly SourceView[], id: string) => sources.find((x) => x.id === id)?.name ?? t("filter.removed")
/** Draws a value as `facet` does. Every cell of a filterable column goes through here. */
const draw = (facet: Facet, value: string, { sources }: Pick<Row, "sources">, wordsClassName?: string, titled = true) =>
  facet.values && <Drawn facet={facet.key} drawing={facet.values.draw(value, { sources, ticked: null })} wordsClassName={wordsClassName} titled={titled} />

/** The box shows the draft selection. A row dims when the combined filters leave that server out. Its
 * 44px coarse hit area fits the row, which is as tall under a finger. */
function BoxCell({ server, box: { ticked, waits, control }, tick }: { server: ServerView; box: RowBox; tick: (s: ServerView) => void }) {
  return <TickBox ticked={ticked} waits={waits} aria-label={t("server.selectLabel", { name: server.label })} data-control={control} onToggle={() => tick(server)} />
}

/** The dot: a server's rating now, greyed where it is dormant. Its press reaches on toward the flag, and not back over the box. */
function StatusCell({ server, r }: { server: ServerView; r: Row }) {
  return (
    <RatingFact server={server} className={cn("-my-0.5 min-h-6 pointer-coarse:min-h-7 pointer-coarse:after:-right-3", r.box && "pointer-coarse:ml-0 pointer-coarse:pl-0")}>
      <span className={cn("flex", !server.health.current && "opacity-50 grayscale")}>{draw(STATUS, rate(server).rating, r, "sr-only", false)}</span>
    </RatingFact>
  )
}

/** A name as its feed gives it: under a multi-server home's heading, the tag alone; for a single-outbound config with a generic
 * "proxy" tag, the remarks alone; otherwise the remarks with "· tag" muted, as Protocol draws its transport. */
function NameWords({ server, underHome, soleInHome }: { server: ServerView; underHome: boolean; soleInHome: boolean }) {
  const { name, number, label } = server
  const numbered = number === null ? "" : ` ${number}`
  if (underHome && name?.tag) return <>{name.tag}{numbered}</>
  if (soleInHome && name?.remarks && name.tag?.toLowerCase() === "proxy") return <>{name.remarks}{numbered}</>
  if (name?.remarks && name.tag) return <>{name.remarks}<Quiet> · {name.tag}</Quiet>{numbered}</>
  return label
}

/** Whether a server's row says it is offline: its check failed in the last 10 minutes, as its dot says. */
const isOffline = (server: ServerView) => rate(server).rating === "bad"

/** The server's name, which opens its details, its week among them, as a press anywhere on the row does. Under the pointer anywhere
 * on the row it takes the ink, and on itself it takes the rounded hover ground shared by all popup/detail triggers (no solid
 * underline, reserving underlines for page navigation links). */
function NameCell({ server, r }: { server: ServerView; r: Row }) {
  const words = [STANDING_WORDS[serverStanding(server)], server.udp === "failed" ? t("server.udpFailed") : null].filter((w) => w !== null)
  const { underHome, soleInHome } = r
  return (
    <span className="flex min-w-0 items-center gap-2">
      <button type="button" data-slot="server-name" aria-label={underHome ? server.label : undefined} onClick={(e) => r.open(server, e.currentTarget)}
        className={cn(HOVER_GROUND, "group-hover/row:text-foreground hover:text-foreground focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 tap -mx-1 inline-flex min-h-6 max-w-[calc(100%+0.5rem)] min-w-0 items-center rounded-md px-1 text-left transition-colors outline-none")}>
        <span className="block truncate"><NameWords server={server} underHome={underHome} soleInHome={soleInHome} /></span>
      </button>
      {/* The words give way first, down to nothing, so the name keeps a readable width on a phone. */}
      {words.length > 0 && (
        <Quiet className="min-w-0 shrink-[100] truncate [&>*+*]:ml-2">
          {words.map((word) => <span key={word}>{word}</span>)}
        </Quiet>
      )}
    </span>
  )
}

/** A pasted server's Edit: the pencil alone, its word in its card. A press on it opens the Edit and not the row's details. */
function EditCell({ server, edit }: { server: ServerView; edit: Row["edit"] }) {
  return (
    <Tip lines={[{ words: t("commit.edit") }]}>
      <Button size="icon" variant="ghost" aria-label={t("server.editLabel", { name: server.label })} className={cn(HOVER_GROUND, "-my-0.5")} onClick={(e) => edit(server, e.currentTarget)}><PencilIcon /></Button>
    </Tip>
  )
}

/** "25 / 35 ms", and the typical ping alone on narrow screens, against the column's right edge. A ping over a day old is muted,
 * and its card says how old. An offline server's last ping is struck through and opens the shared structured offline rows (`Status`,
 * `Last online`, `Measured`, `Last failure`), matching `ServerFact` and `ExitMenu`. */
function PingCell({ server, now }: { server: ServerView; now: number }) {
  const { health } = server
  const wide = useMainWide(49)
  const age = pingAge(health, now)
  if (health.pingP50Ms === null || health.pingP95Ms === null) return <Quiet>—</Quiet>
  const words = <PingFigures p50={health.pingP50Ms} p95={health.pingP95Ms} p95ClassName={wide ? undefined : "hidden"} />
  const status = offlineStatusLine(server, now)
  if (status !== null) {
    const lastOnline = lastOnlineWords(health, now)
    const measured = age !== null && age !== lastOnline ? age : null
    const lines: Line[] = [
      { name: t("server.col.status"), words: status, drawn: <Toned tone="bad">{status}</Toned> },
      { name: t("server.lastOnline"), words: lastOnline },
      ...(measured ? [{ name: t("server.measured"), words: measured }] : []),
      ...(health.lastFailureAt ? [{ name: t("stability.lastFailure"), words: failedAt(health.lastFailureAt, now) }] : []),
    ]
    const heard = measured
      ? t("server.offlinePingMeasuredLabel", { ping: pingSpoken(health, wide), status, lastOnline, measured })
      : t("server.offlinePingLabel", { ping: pingSpoken(health, wide), status, lastOnline })
    return (
      <Fact lines={lines} heard={heard} className="text-muted-foreground -my-0.5 ml-auto min-h-6 w-fit justify-center pointer-coarse:min-h-7">
        <span aria-hidden className="whitespace-nowrap line-through">{words}</span>
      </Fact>
    )
  }
  if (!age) return <span title={pingPair(health)}>{words}</span>
  return <Fact lines={[ageLine(t("server.measuredAge", { age }), age)]} heard={t("server.measuredLabel", { ping: pingSpoken(health, wide), age })} className="text-muted-foreground -my-0.5 ml-auto min-h-6 w-fit justify-center pointer-coarse:min-h-7"><span aria-hidden className="whitespace-nowrap">{words}</span></Fact>
}

/* Leading compact columns (`box`, `status`, `country`) keep a tight, uniform 14 px mark-to-mark gap into `Name` with consistent
 * column widths across every tab:
 * - Group tab: edge 12 -> box (16, cell 30) -> 14 -> dot (8, cell 28) -> 14 -> flag (16, cell 28) -> 14 -> Name (pl-2).
 * - Servers / Source tab: edge 12 -> dot (8, cell 28) -> 14 -> flag (16, cell 28) -> 14 -> Name (pl-2). */
export const COLUMNS: Column[] = [
  { key: "box", get label() { return t("server.col.selection") }, has: (t) => t.ofGroup, filters: [BOX], compact: { icon: SquareCheckIcon },
    width: "w-8", head: "first:pl-1.5 pr-0 @max-[30rem]/main:first:pl-3",
    /* Its box's tap area reaches past the cell, which clips it as every cell clips its own, 20px out: a cell that clips nothing
     * would draw a tinted row's hairline under itself alone. */
    cell: "pl-3 pr-0 overflow-clip [overflow-clip-margin:1.25rem]", render: (s, r) => r.box && <BoxCell server={s} box={r.box} tick={r.tick} /> },
  { key: "status", get label() { return t("server.col.status") }, filters: [STATUS], compact: { icon: CircleDotIcon },
    width: "w-7", head: "px-0.5 first:pl-0.5 first:pr-0 @max-[30rem]/main:first:pl-3", cell: "pl-[11px] pr-[9px] first:pl-3 first:pr-2",
    render: (s, r) => <StatusCell server={s} r={r} /> },
  /* The flag alone: its country's name is for a screen reader and on hover, and the filter's options and chips add it. */
  { key: "country", get label() { return t("server.col.country") }, filters: [COUNTRY], compact: { icon: FlagIcon },
    width: "w-7", head: "px-0.5 @max-[30rem]/main:pl-1.5", cell: "pl-1.5 pr-1.5",
    render: (s, r) => draw(COUNTRY, s.country.code ?? "", r, "sr-only") },
  { key: "name", get label() { return t("server.col.name") }, filters: [NAME], width: "w-auto", render: (s, r) => <NameCell server={s} r={r} /> },
  { key: "source", get label() { return t("server.col.source") }, has: (t) => !t.ofSource, filters: [SOURCE], hide: "@max-[56rem]/main:hidden", width: "w-28 @min-[60rem]/main:w-36 @min-[68rem]/main:w-44 @min-[78rem]/main:w-52",
    cell: "text-muted-foreground", render: (s, r) => <SourceCell id={s.source} sources={r.sources} /> },
  /* Protocol stays visible across all desktop and tablet widths; only narrow phone widths hide it (still filterable via + Filter). */
  { key: "protocol", get label() { return t("server.col.protocol") }, filters: [PROTOCOL], hide: "@max-[31.375rem]/main:hidden", width: "w-27", head: "pr-1",
    render: (s, r) => <>{draw(PROTOCOL, s.protocol, r)}{!namesTransport(s.protocol, s.transport) && <Quiet> · {TRANSPORT_WORDS[s.transport]}</Quiet>}</> },
  /* Holds a three-digit ping whole at a finger's text size: alone, and with its p95. */
  { key: "ping", get label() { return t("server.col.ping") }, width: "w-28 @max-[49rem]/main:w-18", head: "text-right", cell: "text-right tabular-nums",
    render: (s, r) => <PingCell server={s} now={r.now} /> },
  { key: "stability", get label() { return t("server.col.stability") }, get short() { return t("server.col.stabilityShort") }, get about() { return stabilityHeader() },
    width: "w-18 @dock/main:w-25", head: "text-right pl-0 @max-[39rem]/main:pr-3", cell: "@max-[39rem]/main:pr-3",
    /* Its card opens under the row, lined up with the column's right edge, so the row's Ping beside it stays in sight. */
    render: (s, r) => <StabilityCell stability={stabilityOf(s.health, r.now)} side="bottom" align="end" /> },
  { key: "usedBy", get label() { return t("server.col.usedBy") }, hide: "@max-[39rem]/main:hidden", width: "w-25 @max-[45.5rem]/main:w-30", head: "pl-2 @max-[45.5rem]/main:pr-3", cell: "pl-2 @max-[45.5rem]/main:pr-3",
    render: (_, r) => <UsedByCell carries={r.uses} /> },
  { key: "test", get label() { return t("server.col.test") }, hide: "@max-[45.5rem]/main:hidden", width: "w-30", head: "text-right", render: (s) => serverStanding(s) === "usable" && <ServerTest server={s} /> },
  /* A pasted server's Edit, at every width, where a phone hides Test; 40px fits its 28px icon button with room for its focus ring. Its
   * press stops at the cell's edge, short of Stability's. */
  { key: "edit", get label() { return t("server.col.edit") }, has: (t) => t.ofManual, width: "w-10", head: "text-right px-1 last:pr-2", cell: "text-right px-1 last:pr-2 overflow-visible pointer-coarse:[&_button]:after:left-0", render: (s, r) => s.presence === "present" && <EditCell server={s} edit={r.edit} /> },
]
export const FACET_OF = new Map(COLUMNS.flatMap((c) => c.filters ?? []).map((f) => [f.key, f]))

/** A section's heading, whose words run across the table. A column a narrow screen hides keeps a cell of its own, since spanning it
 * would add a column where it's hidden. So the words span the columns before the first that hides, and run on over the empty
 * cells after them. */
export function HeadingRow({ columns, children, ...place }: { columns: Column[]; children: ReactNode } & RowPlace) {
  const hides = columns.findIndex((col) => col.hide)
  const span = hides === -1 ? columns.length : hides
  return (
    <TableRow {...placed(place)} className="bg-muted/40 hover:bg-muted/40">
      <TableHead scope="rowgroup" colSpan={span} className="h-8 overflow-visible">{children}</TableHead>
      {columns.slice(span).map((col) => <TableCell key={col.key} className={col.hide} />)}
    </TableRow>
  )
}

/** What a column's header holds: its filters, its card, or its words. `fields` is null for a header drawn before its tab is read,
 * which keeps its place and takes no click. */
export function headerOf(col: Column, fields: FilterField[] | null): ReactNode {
  if (col.key === "edit") return <span className="sr-only">{col.label}</span>
  if (col.key === "ping") return <PingHeaderFact />
  const filtered = fields === null ? (col.filters?.length ?? 0) > 0 : fields.length > 0
  if (col.compact) return <><span className="sr-only">{col.label}</span>{filtered && <FilterHeader label={col.label} fields={fields ?? []} icon={col.compact.icon} />}</>
  if (filtered) return <FilterHeader label={col.label} fields={fields ?? []} />
  if (col.about) {
    const { label, short = label } = col
    return (
      <Fact lines={col.about} label={label} side="bottom" align="end" className="inline-flex justify-center align-middle pointer-coarse:ml-0 pointer-coarse:pl-0">
        {short === label ? label : <><span className="@dock/main:hidden">{short}</span><span className="hidden @dock/main:inline">{label}</span></>}
      </Fact>
    )
  }
  return col.label
}

/** The table's frame: its border and its header, the same whether its rows are on their way, failed to read, or here. A `line` in
 * place of the rows runs across the whole frame under the header: the failed read, or "No match" with its Clear at the end. A
 * `foot` runs across it under the rows. `rows` is `rowCountOf` those it has. */
export function ServerTable({ columns, header, rows, line, foot, children }: { columns: Column[]; header: (col: Column) => ReactNode; rows?: number; line?: ReactNode; foot?: ReactNode; children?: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-lg border">
      {/* 17.75rem keeps Name readable at 150% text scale inside table-container's horizontal scroll while staying flush at 320px normal scale. */}
      <Table aria-label={t("server.tableLabel")} aria-rowcount={rows} className="min-w-[17.75rem] table-fixed [&_a]:scroll-my-1 [&_button]:scroll-my-1">
        <TableHeader>
          <TableRow aria-rowindex={rows && 1}>
            {/* As tall as a finger's press, so a header's press never reaches into the first row. */}
            {columns.map((col) => <TableHead key={col.key} className={cn("pointer-coarse:h-tap", col.width, col.head, col.hide)}>{header(col)}</TableHead>)}
          </TableRow>
        </TableHeader>
        {children}
      </Table>
      {/* Under a finger a press in them stays clear of the last row. */}
      {line && <div data-slot="table-line" className="flex min-h-10 items-center border-t px-2 py-1.5 pointer-coarse:py-2">{line}</div>}
      {foot && <div data-slot="table-foot" className="border-t px-2 py-1.5 pointer-coarse:py-2">{foot}</div>}
    </div>
  )
}

/** Rows on their way: each keeps the places of the row it becomes with consistent skeletons across every column. */
export function PendingRows({ columns, count = 3 }: { columns: Column[]; count?: number }) {
  const place: Partial<Record<ColumnKey, ReactNode>> = {
    status: <span className="flex"><RatingMark rating="none" /></span>,
    country: <Skeleton className="size-3.5 rounded-full" />,
    name: <Skeleton className="h-2 w-3/5 rounded-full" />,
    source: <Skeleton className="h-2 w-12 rounded-full" />,
    protocol: <Skeleton className="h-2 w-16 rounded-full" />,
    ping: <span className="flex justify-end"><Skeleton className="h-2 w-10 rounded-full" /></span>,
    stability: <span className="flex justify-end"><Skeleton className="h-2.5 w-[18px] rounded-[2px]" /></span>,
  }
  return (
    <TableBody role="rowgroup" aria-label={t("server.loadingServers")} aria-busy>
      {Array.from({ length: count }, (_, i) => (
        <TableRow key={i} data-slot="pending-row" className="hover:bg-transparent">
          {columns.map((col) => <TableCell key={col.key} className={cn("h-[2.3125rem]", col.cell, col.hide)}>{place[col.key]}</TableCell>)}
        </TableRow>
      ))}
    </TableBody>
  )
}

/** What in a row has a press of its own, which a press on the row leaves alone: a control, or anywhere in the box's cell. */
const OWN_PRESS = "button, a, input, label, select, textarea, [role=checkbox], [role=button], [data-col=box]"

/** One server's row, which draws again when something it shows moves, and not when another row does. A press anywhere on it but
 * a control opens its details, as its name does, and as its hover says; one that ends a text selection selects. An offline row
 * is tinted, in use or not, so it stands out before its dot is read. */
export const ServerRow = memo(function ServerRow({ server, columns, ticked, waits = null, dimmed = false, control = "", rowKey, index, measure, ...read }: { server: ServerView; columns: Column[] } & RowPlace & Omit<Row, "box"> & Partial<RowBox>) {
  useLocale()
  const r: Row = { ...read, box: ticked === undefined ? null : { ticked, waits, dimmed, control } }
  /* A press in a card the row holds lands outside its element, though React bubbles it here. */
  const opens = (e: MouseEvent<HTMLTableRowElement>) => e.target instanceof Element && e.currentTarget.contains(e.target) && e.target.closest(OWN_PRESS) === null && !window.getSelection()?.toString()
  return (
    <TableRow {...placed({ rowKey, index, measure })} data-offline={isOffline(server) || undefined} data-in-use={r.inUse || undefined} onClick={(e) => { if (opens(e)) r.open(server, e.currentTarget) }}
      className={cn("group/row cursor-pointer pointer-coarse:h-tap", isOffline(server) ? "bg-destructive/[0.06] hover:bg-destructive/[0.10] dark:bg-destructive/[0.14] dark:hover:bg-destructive/[0.19]" : r.inUse && "bg-success/15 hover:bg-success/20")}>
      {columns.map((col) => <TableCell key={col.key} data-col={col.key} className={cn("truncate", col.cell, col.hide, col.key !== "box" && dimmed && OUTSIDE)}>{col.render(server, r)}</TableCell>)}
    </TableRow>
  )
})
