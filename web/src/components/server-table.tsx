import { memo, useState, type MouseEvent, type ReactNode } from "react"
import { Link } from "react-router"
import { ChevronDownIcon, CircleDotIcon, FlagIcon, InfoIcon, PencilIcon, SquareCheckIcon, type LucideIcon } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Fact, HOVER_GROUND, LinkWords, TextLink, Tip, type Held, type Line } from "@/components/card"
import { BoxMark, TickBox } from "@/components/commit"
import { Drawn, type Drawing, type FacetOption } from "@/components/facet"
import { FilterHeader, type FieldKey, type FieldValue, type FilterField } from "@/components/filter-chips"
import { countryDrawing } from "@/components/flag"
import { CarryingMark, offlineStatusLine, STABILITY_HEADER, StabilityCell } from "@/components/server"
import { ServerTest } from "@/components/server-details"
import { ServerStats, useServerWeek } from "@/components/server-stats"
import { CarryLine, EntityMark, NameRun, USED_BY_MORE_TRIGGER, UsedBy } from "@/components/entity"
import { ageLine, DotMark, PingFigures, Quiet, RatingMark, Toned } from "@/components/status"
import { ALL_COUNTRIES, COUNTRY_REGIONS, type CountryRegion } from "@/lib/countries"
import { PROTOCOL_WORDS, TRANSPORT_WORDS, countryName, namesTransport } from "@/lib/format"
import { failedAt, stabilityOf } from "@/lib/failures"
import { lastOnlineWords, RATING_WORDS, STANDING_WORDS, pingAge, pingPair, pingSpoken, rate, serverStanding, type Rating, type ServerRating } from "@/lib/health"
import { useMainWide } from "@/lib/main-width"
import { Protocol, type Box as BoxCondition, type ServerView, type SourceView } from "@/lib/schema"
import { carryCell, carryName, carryUses, exitAt, type Carry } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** A press in the Used by or Source cell is its own link's or button's, never the row's, whose press opens the details. */
const ownPress = { onClick: (e: MouseEvent) => e.stopPropagation() }

const MORE_CHEVRON = <ChevronDownIcon aria-hidden className="text-muted-foreground ml-1 inline size-3 shrink-0 align-middle" />

/** The Used by cell. One route carried: its client and how it reaches the server, as every Used by links them (`UsedBy`), `dense`. More:
 * the first two clients, each after its dot, and how many more routes past them, a button whose popover names every route as links,
 * each with its Exit. The clients wrap as a run's links do (`NameRun`), the count and chevron on the last name's last line, so
 * nothing is cut at the cell's edge. Each dot in the button is decoration: its label says what it shows, then names every route. */
function UsedByCell({ carries }: { carries: readonly Carry[] }) {
  const [open, setOpen] = useState(false)
  const cell = carryCell(carries)
  if (cell === null) return <Quiet>—</Quiet>
  if (carries.length === 1) return <span {...ownPress} className="block min-w-0 whitespace-normal"><UsedBy uses={carryUses(carries[0] as Carry)} wrap dense /></span>
  /* Its dots are drawn, not words, so its label names the clients as their words read. */
  const shown = `${cell.lead.map(({ name }) => name).join(", ")}${cell.more > 0 ? ` +${cell.more}` : ""}`
  const label = `Used by ${shown}, ${carries.length} routes: ${carries.map(carryName).join(", ")}`
  return (
    <span {...ownPress} className="flex min-w-0">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" data-slot="used-by-more" aria-label={label}
            className={cn(USED_BY_MORE_TRIGGER, "-my-1.5 block min-h-7 min-w-0 whitespace-normal")}>
            <NameRun names={cell.lead.map(({ id, name, dot }) => ({ key: id, name, mark: <DotMark look={dot} decorative /> }))} more={cell.more} end={MORE_CHEVRON} />
          </button>
        </PopoverTrigger>
        <PopoverContent side="left" align="start" aria-label={`Used by ${carries.length} routes`} className="w-auto max-w-[min(28rem,calc(100vw-2rem))] gap-1.5">
          <ul className="flex min-w-0 flex-col gap-1.5 pointer-coarse:gap-2.5">
            {carries.map((c, i) => (
              <li key={i} data-slot="carry" className="min-w-0">
                <CarryLine carry={c} onFollow={() => setOpen(false)} />
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </span>
  )
}

/** A server's source, opening its tab, drawn with `SOURCE`'s facet mark and `LinkWords` solid underline so navigation links read
 * apart from hover-card triggers at rest and under the pointer. A source no longer listed is its word. */
function SourceCell({ id, sources }: { id: string; sources: readonly SourceView[] }) {
  const source = sources.find((x) => x.id === id)
  if (!source) return <Quiet>Removed</Quiet>
  const to = exitAt({ kind: "source", source: source.id })
  const drawing = SOURCE.values!.draw(id, { sources, ticked: null })
  return (
    <span {...ownPress} className="flex min-w-0">
      <TextLink asChild className="max-w-full min-w-0 text-muted-foreground hover:text-foreground">
        <Link to={to!} title={source.name}>
          <span data-facet="source" className="inline-flex max-w-full min-w-0 items-center gap-1.5">
            {drawing.mark && <span aria-hidden className="inline-flex shrink-0 items-center">{drawing.mark}</span>}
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
  /** It sits under its home config's heading, so its name is its tag alone. */
  underHome: boolean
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

const NAME: Facet = { key: "name", label: "Name" }
const STATUS: Facet = { key: "status", label: "Status", values: {
  of: (s) => [rate(s).rating],
  draw: (rating) => ({ words: RATING_WORDS[rating as Rating], mark: <RatingMark rating={rating as Rating} /> }),
  offered: () => [...STATUSES],
  searched: false,
} }
const COUNTRY: Facet = { key: "country", label: "Country", values: {
  of: (s) => (s.country.code ? [s.country.code] : []),
  draw: (code) => countryDrawing(code || null),
  all: ALL_COUNTRIES.toSorted((a, b) => countryName(a).localeCompare(countryName(b))),
  presets: COUNTRY_REGIONS,
} }
const SOURCE: Facet = { key: "source", label: "Source", values: {
  of: (s) => [s.source],
  draw: (id, n) => {
    const origin = n.sources.find((x) => x.id === id)?.origin.kind
    return { words: sourceName(n.sources, id), ...(origin && { mark: <EntityMark kind={origin} /> }) }
  },
  /* Every source, so a group's rule can name one that has no server now. */
  offered: (_, n) => n.sources.map((x) => x.id as string),
} }
const PROTOCOL: Facet = { key: "protocol", label: "Protocol", values: {
  of: (s) => [s.protocol],
  draw: (protocol) => ({ words: PROTOCOL_WORDS[protocol as Protocol] }),
  all: Protocol.options.toSorted((a, b) => PROTOCOL_WORDS[a].localeCompare(PROTOCOL_WORDS[b])),
} }
/** A box's two values, as the box column's filter offers them, each drawn as its box: ticked, or empty. */
const BOX_WORDS = { ticked: "Selected", unticked: "Not selected" } as const satisfies Record<NonNullable<BoxCondition>, string>
const boxValue = (ticked: boolean): NonNullable<BoxCondition> => (ticked ? "ticked" : "unticked")

const BOX: Facet = { key: "box", label: "Selection", values: {
  of: (s, n) => (n.ticked ? [boxValue(n.ticked.has(s.id))] : []),
  draw: (value) => ({ words: BOX_WORDS[value as NonNullable<BoxCondition>], mark: <BoxMark ticked={value === "ticked"} /> }),
  offered: () => ["ticked", "unticked"],
} }

/** A filter's values to offer, in order, each with how many servers have it. */
export function tallied({ values }: Facet, servers: ServerView[], n: Names): FacetOption[] {
  if (!values) return NO_OPTIONS
  const counts = new Map<string, number>()
  for (const s of servers) for (const value of new Set(values.of(s, n))) counts.set(value, (counts.get(value) ?? 0) + 1)
  const offered = values.offered?.(servers, n)
    ?? [...new Set([...[...counts.keys()].toSorted((a, b) => values.draw(a, n).words.localeCompare(values.draw(b, n).words)), ...values.all ?? []])]
  return offered.map((value) => ({ value, drawing: values.draw(value, n), aside: counts.get(value) ?? 0, other: values.all !== undefined && !counts.has(value) }))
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
  const { not, values } = field.value
  return values.length === 0 || has.some((v) => values.includes(v)) !== not
}

type ColumnKey = "box" | "status" | "country" | "name" | "source" | "protocol" | "ping" | "stability" | "usedBy" | "test" | "edit"

/** One column: whether a table has it, which filters its header opens, and the width below which it hides. No header sorts:
 * each tab has one order, `Order`. A hidden column's filters stay in the chip line's Filter button. A `compact` column's
 * header is `icon` alone, opening its filter, or nothing to see where it has none. `width` is the same on every tab, so a column
 * sits in one place whatever the rows say. A column hides below a width where Name keeps at least 128px. */
export type Column = {
  key: ColumnKey
  label: string
  /** More of the header, where there's room for it. */
  detail?: string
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

const sourceName = (sources: readonly SourceView[], id: string) => sources.find((x) => x.id === id)?.name ?? "Removed"
/** Draws a value as `facet` does. Every cell of a filterable column goes through here. */
const draw = (facet: Facet, value: string, { sources }: Pick<Row, "sources">, wordsClassName?: string, titled = true) =>
  facet.values && <Drawn facet={facet.key} drawing={facet.values.draw(value, { sources, ticked: null })} wordsClassName={wordsClassName} titled={titled} />

/** The box: a server's tick in the group, saved at once (`TickBox`). It says nothing of membership, which the rows' dimming does. Its
 * 44px coarse hit area fits the row, which is as tall under a finger. */
function BoxCell({ server, box: { ticked, waits, control }, tick }: { server: ServerView; box: RowBox; tick: (s: ServerView) => void }) {
  return <TickBox ticked={ticked} waits={waits} aria-label={`Select ${server.label}`} data-control={control} onToggle={() => tick(server)} />
}

/** The dot: a server's rating now, its word for a screen reader and on hover. A dormant one is greyed, and says how old its last result is. */
function StatusCell({ server, r }: { server: ServerView; r: Row }) {
  const { rating, why } = rate(server)
  return (
    <span role="img" aria-label={RATING_WORDS[rating]} title={[RATING_WORDS[rating], ...why].join(" · ")} className={cn("flex", !server.health.current && "opacity-50 grayscale")}>
      {draw(STATUS, rating, r, "sr-only", false)}
    </span>
  )
}

/** A name as its feed gives it: the home's remarks with "· tag" muted, as Protocol draws its transport, or under the home's heading
 * the tag alone. A name of one part, or none, is the label. */
function NameWords({ server, underHome }: { server: ServerView; underHome: boolean }) {
  const { name, number, label } = server
  const numbered = number === null ? "" : ` ${number}`
  if (underHome && name?.tag) return <>{name.tag}{numbered}</>
  if (name?.remarks && name.tag) return <>{name.remarks}<Quiet> · {name.tag}</Quiet>{numbered}</>
  return label
}

/** A name's card, its server's week. It waits for the week, so it opens at its size, and a week with nothing in it opens none. */
function NameWeekCard({ server, opening, open, draw }: { server: ServerView; opening: number; open: boolean; draw: (content: ReactNode) => ReactNode }) {
  const week = useServerWeek(server, opening)
  return open && week.state !== "loading" && week.state !== "empty" ? draw(<ServerStats server={server} week={week} card />) : null
}

/** Whether a server's row says it is offline: its check failed in the last 10 minutes, as its dot says. */
const isOffline = (server: ServerView) => rate(server).rating === "bad"

/** The server's name, which opens its details as a press anywhere on the row does, and previews the server's week on hover. Under
 * the pointer anywhere on the row it takes the ink, and on itself it takes the rounded hover ground shared by all popup/detail
 * triggers (no solid underline, reserving underlines for page navigation links). */
function NameCell({ server, r }: { server: ServerView; r: Row }) {
  const words = [STANDING_WORDS[serverStanding(server)], server.udp === "failed" ? "UDP failed" : null].filter((w) => w !== null)
  const { underHome } = r
  const [wanted, setWanted] = useState(false)
  /* Reaching the name asks for the week anew, unless its card is open, so what an open card shows stays. A name not reached yet
   * reads no week. */
  const [opening, setOpening] = useState<number | null>(null)
  const held: Held = { open: wanted, onOpenChange: (on) => { if (on && !wanted) setOpening((n) => (n ?? 0) + 1); setWanted(on) } }
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Tip lines={[]} held={held} card={(draw) => opening !== null && <NameWeekCard server={server} opening={opening} open={wanted} draw={draw} />}>
        {/* Its click opens the details, which stand in for the card. */}
        <button type="button" data-slot="server-name" aria-label={underHome ? server.label : undefined} onClick={(e) => { setWanted(false); r.open(server, e.currentTarget) }}
          className={cn(HOVER_GROUND, "group-hover/row:text-foreground hover:text-foreground focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 tap -mx-1 inline-flex min-h-6 max-w-full min-w-0 items-center rounded-md px-1 text-left transition-colors outline-none")}>
          <span className="block truncate"><NameWords server={server} underHome={underHome} /></span>
        </button>
      </Tip>
      {/* After the name, so every row's name stands flush: the row a slot uses now says so by a mark as well as its tint. */}
      {r.inUse && <CarryingMark label="Carrying traffic" />}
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
    <Tip lines={[{ words: "Edit" }]}>
      <Button size="icon" variant="ghost" aria-label={`Edit ${server.label}`} className={cn(HOVER_GROUND, "-my-0.5")} onClick={(e) => edit(server, e.currentTarget)}><PencilIcon /></Button>
    </Tip>
  )
}

/** Ping's p95, and its header's "p50 / p95", show from where its column widens. */
const PING_WIDE = "@max-[49.5rem]/main:hidden"

/** "25 / 35 ms", and the typical ping alone on a phone, against the column's right edge. A ping over a day old is muted, and its
 * card says how old. An offline server's last ping is struck through and opens the shared structured offline rows (`Status`,
 * `Last ping`, `Measured`, `Last failure`), matching `ServerFact` and `ExitMenu`. */
function PingCell({ server, now }: { server: ServerView; now: number }) {
  const { health } = server
  const wide = useMainWide(49.5)
  const age = pingAge(health, now)
  if (health.pingP50Ms === null || health.pingP95Ms === null) return <Quiet>—</Quiet>
  const words = <PingFigures p50={health.pingP50Ms} p95={health.pingP95Ms} p95ClassName={wide ? undefined : "hidden"} />
  const status = offlineStatusLine(server, now)
  if (status !== null) {
    const pingText = pingPair(health)
    const lastOnline = lastOnlineWords(health, now)
    const lines: Line[] = [
      { name: "Status", words: status, drawn: <Toned tone="bad">{status}</Toned> },
      { name: "Last online", words: lastOnline },
      { name: "Last ping", words: pingText, drawn: <span className="text-muted-foreground line-through">{pingText}</span> },
      ...(age ? [ageLine(`Measured ${age}`, age)] : []),
      ...(health.lastFailureAt ? [{ name: "Last failure", words: failedAt(health.lastFailureAt, now) }] : []),
    ]
    return (
      <Fact lines={lines} label={`${pingSpoken(health, wide)}, ${status}, last online ${lastOnline}${age ? `, measured ${age}` : ""}`} className="text-muted-foreground -my-1.5 ml-auto w-fit justify-center">
        <span aria-hidden className="whitespace-nowrap line-through">{words}</span>
      </Fact>
    )
  }
  if (!age) return <span title={pingPair(health)}>{words}</span>
  return <Fact lines={[ageLine(`Measured ${age}`, age)]} label={`${pingSpoken(health, wide)}, measured ${age}`} className="text-muted-foreground -my-1.5 ml-auto w-fit justify-center"><span aria-hidden className="whitespace-nowrap">{words}</span></Fact>
}

/** A compact column's header stands 4px in from its neighbours, and from the table's edge as the table's first column 12px, its
 * 14px icon over the cells' marks on a narrow page, and from a 30rem page 8px, its 32px button, the icon and the chevron every filter
 * header has 4px in from its edges (`FilterHeader`), keeping its icon over the cells' marks. Country's stands 3px in, so a group's
 * tab, with its box column too, still leaves Name 128px. Its widths are one on every tab, so Status is as wide where the box comes first as where it does, while
 * Name keeps its minimum width on the group tab. */
const COMPACT_HEAD = "px-1 @min-[30rem]/main:first:pl-2"
const FIRST_COMPACT = "w-8 @min-[30rem]/main:w-10"

export const COLUMNS: Column[] = [
  { key: "box", label: "Selection", has: (t) => t.ofGroup, filters: [BOX], compact: { icon: SquareCheckIcon }, width: FIRST_COMPACT, head: COMPACT_HEAD,
    /* Its box's tap area reaches past the cell, which clips it as every cell clips its own, 20px out: a cell that clips nothing
     * would draw a tinted row's hairline under itself alone. */
    cell: "overflow-clip [overflow-clip-margin:1.25rem]", render: (s, r) => r.box && <BoxCell server={s} box={r.box} tick={r.tick} /> },
  { key: "status", label: "Status", filters: [STATUS], compact: { icon: CircleDotIcon }, width: FIRST_COMPACT, head: COMPACT_HEAD,
    render: (s, r) => <StatusCell server={s} r={r} /> },
  /* The flag alone: its country's name is for a screen reader and on hover, and the filter's options and chips add it. */
  { key: "country", label: "Country", filters: [COUNTRY], compact: { icon: FlagIcon }, width: "w-7 @min-[30rem]/main:w-9.5", head: "px-1 @min-[30rem]/main:px-0.75", cell: "px-1.5",
    render: (s, r) => draw(COUNTRY, s.country.code ?? "", r, "sr-only") },
  { key: "name", label: "Name", filters: [NAME], width: "w-auto", render: (s, r) => <NameCell server={s} r={r} /> },
  { key: "source", label: "Source", has: (t) => !t.ofSource, filters: [SOURCE], hide: "@max-[45.5rem]/main:hidden", width: "w-28 @min-[54.5rem]/main:w-36 @min-[70rem]/main:w-40",
    cell: "text-muted-foreground", render: (s, r) => <SourceCell id={s.source} sources={r.sources} /> },
  { key: "protocol", label: "Protocol", filters: [PROTOCOL], hide: "@max-[63rem]/main:hidden", width: "w-28",
    render: (s, r) => <>{draw(PROTOCOL, s.protocol, r)}{!namesTransport(s.protocol, s.transport) && <Quiet> · {TRANSPORT_WORDS[s.transport]}</Quiet>}</> },
  { key: "ping", label: "Ping", detail: "p50 / p95", width: "w-26 @max-[49.5rem]/main:w-16", head: "text-right", cell: "text-right tabular-nums",
    render: (s, r) => <PingCell server={s} now={r.now} /> },
  /* Narrow, Stability is 64px so Name keeps 142px at 360px, its header's ground 2px past its words and 4px from Ping, so under a
   * finger its words and focus ring fit the column. The columns after Name keep to what they draw, so at 1280px a config's
   * EDGE-STANDBY name is whole. Where Test hides it is the last column drawn, so it keeps the table's 12px edge, as the last column
   * does, for its header's focus ring and its bars'. */
  { key: "stability", label: "Stability", about: STABILITY_HEADER, width: "w-22 @max-[51.5rem]/main:w-16", head: "text-right @max-[51.5rem]/main:pl-1 @max-[31.5rem]/main:pr-3", cell: "@max-[31.5rem]/main:pr-3",
    /* Its card opens under the row, lined up with the column's right edge, so the row's Ping beside it stays in sight. */
    render: (s, r) => <StabilityCell stability={stabilityOf(s.health, r.now)} side="bottom" align="end" /> },
  { key: "usedBy", label: "Used by", hide: "@max-[38.5rem]/main:hidden", width: "w-28 @min-[54.5rem]/main:w-36 @min-[63.5rem]/main:w-44", head: "pl-3", cell: "pl-3",
    render: (_, r) => <UsedByCell carries={r.uses} /> },
  { key: "test", label: "Test", hide: "@max-[31.5rem]/main:hidden", width: "w-24", head: "text-right", render: (s) => serverStanding(s) === "usable" && <ServerTest server={s} /> },
  /* A pasted server's Edit, at every width, where a phone hides Test; 40px fits its 28px icon button with room for its focus ring. */
  { key: "edit", label: "Edit", has: (t) => t.ofManual, width: "w-10", head: "text-right px-1 last:pr-2", cell: "text-right px-1 last:pr-2 overflow-clip [overflow-clip-margin:0.5rem]", render: (s, r) => s.presence === "present" && <EditCell server={s} edit={r.edit} /> },
]
export const FACET_OF = new Map(COLUMNS.flatMap((c) => c.filters ?? []).map((f) => [f.key, f]))

/** A section's heading, whose words run across the table. A column a narrow screen hides keeps a cell of its own, since spanning it
 * would add a column where it's hidden. So the words span the columns before the first that hides, and run on over the empty
 * cells after them. */
export function HeadingRow({ columns, children }: { columns: Column[]; children: ReactNode }) {
  const hides = columns.findIndex((col) => col.hide)
  const span = hides === -1 ? columns.length : hides
  return (
    <TableRow className="bg-muted/40 hover:bg-muted/40">
      <TableHead scope="rowgroup" colSpan={span} className="h-8 overflow-visible">{children}</TableHead>
      {columns.slice(span).map((col) => <TableCell key={col.key} className={col.hide} />)}
    </TableRow>
  )
}

/** What a column's header holds: its filters, its card, or its words. `fields` is null for a header drawn before its tab is read,
 * which keeps its place and takes no click. */
export function headerOf(col: Column, fields: FilterField[] | null): ReactNode {
  if (col.key === "edit") return <span className="sr-only">{col.label}</span>
  const filtered = fields === null ? (col.filters?.length ?? 0) > 0 : fields.length > 0
  if (col.compact) return <><span className="sr-only">{col.label}</span>{filtered && <FilterHeader label={col.label} fields={fields ?? []} icon={col.compact.icon} />}</>
  if (filtered) return <FilterHeader label={col.label} fields={fields ?? []} />
  if (col.about) {
    return (
      <Fact lines={col.about} label={col.label} side="left" className="inline-flex justify-center align-middle @max-[51.5rem]/main:-mx-0.5 @max-[51.5rem]/main:px-0.5">
        <span className="inline-flex items-center gap-1">{col.label}<InfoIcon aria-hidden className="text-muted-foreground/70 size-3 shrink-0 @max-[51.5rem]/main:hidden" /></span>
      </Fact>
    )
  }
  return <>{col.label}{col.detail && <span className={PING_WIDE}> {col.detail}</span>}</>
}

/** The table's frame: its border and its header, the same whether its rows are on their way, failed to read, or here. A `line` in
 * place of the rows runs across the whole frame under the header: the failed read, or "No match" with its Clear at the end. A
 * `foot` runs across it under the rows. */
export function ServerTable({ columns, header, line, foot, children }: { columns: Column[]; header: (col: Column) => ReactNode; line?: ReactNode; foot?: ReactNode; children?: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-lg border">
      {/* 19rem keeps Name readable at 150% text scale inside table-container's horizontal scroll while staying flush at 360px normal scale. */}
      <Table aria-label="Servers" className="min-w-[19rem] table-fixed [&_a]:scroll-my-1 [&_button]:scroll-my-1">
        <TableHeader>
          <TableRow>
            {/* As tall as a finger's press, so a header's press never reaches into the first row. */}
            {columns.map((col) => <TableHead key={col.key} className={cn("pointer-coarse:h-[42px]", col.width, col.head, col.hide)}>{header(col)}</TableHead>)}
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

/** Rows on their way: each keeps the places of the row it becomes, a faint dot, the flag, the name, a spinner where Ping's number
 * will stand and a skeleton for the bars. */
export function PendingRows({ columns, count = 3 }: { columns: Column[]; count?: number }) {
  const place: Partial<Record<ColumnKey, ReactNode>> = {
    status: <span className="flex"><RatingMark rating="none" /></span>,
    country: <Skeleton className="size-3.5 rounded-full" />,
    name: <Skeleton className="h-2 w-3/5 rounded-full" />,
    source: <Skeleton className="h-2 w-12 rounded-full" />,
    protocol: <Skeleton className="h-2 w-16 rounded-full" />,
    ping: <span className="flex justify-end"><Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5" /></span>,
    stability: <span className="flex justify-end"><Skeleton className="h-2.5 w-[18px] rounded-[2px]" /></span>,
  }
  return (
    <TableBody role="rowgroup" aria-label="Loading servers…" aria-busy>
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
export const ServerRow = memo(function ServerRow({ server, columns, ticked, waits = null, dimmed = false, control = "", ...read }: { server: ServerView; columns: Column[] } & Omit<Row, "box"> & Partial<RowBox>) {
  const r: Row = { ...read, box: ticked === undefined ? null : { ticked, waits, dimmed, control } }
  /* A press in a card the row holds lands outside its element, though React bubbles it here. */
  const opens = (e: MouseEvent<HTMLTableRowElement>) => e.target instanceof Element && e.currentTarget.contains(e.target) && e.target.closest(OWN_PRESS) === null && !window.getSelection()?.toString()
  return (
    <TableRow data-offline={isOffline(server) || undefined} data-in-use={r.inUse || undefined} onClick={(e) => { if (opens(e)) r.open(server, e.currentTarget) }}
      className={cn("group/row cursor-pointer pointer-coarse:h-tap", isOffline(server) ? "bg-destructive/[0.06] hover:bg-destructive/[0.10] dark:bg-destructive/[0.14] dark:hover:bg-destructive/[0.19]" : r.inUse && "bg-success/15 hover:bg-success/20")}>
      {columns.map((col) => <TableCell key={col.key} data-col={col.key} className={cn("truncate", col.cell, col.hide, col.key !== "box" && dimmed && OUTSIDE)}>{col.render(server, r)}</TableCell>)}
    </TableRow>
  )
})
