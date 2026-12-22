/* The Traffic table's frame, sortable column headers, quiet state lines and loading skeleton rows, matching `ServerTable`'s geometry
 * and touch targets. Columns read left-to-right as the flow: Source → Destination → Exit, then Hits, Last seen and Transferred.
 * Which columns stand on their own is the page's `TrafficLayout`, measured on the table's own pane. */
import type { ReactNode } from "react"
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

export type SortColumn = "source" | "destination" | "hits" | "lastSeen" | "transferred"
export type SortDir = "asc" | "desc"
export type SortState = { by: SortColumn; dir: SortDir }

export type TrafficLayout = {
  /** Who the Source column names: each row's client and connection while every row shows (`source`), only its client while one
   * connection that has LAN clients does (`client`), only its connection while one client's traffic shows (`slot`), and nobody
   * where every row shares the one answer (`null`, both filters set or UniFi OS). */
  readonly who: "source" | "client" | "slot" | null
  /** Source in a column of its own before Destination; narrower, folded under Destination. */
  readonly showSource: boolean
  /** Exit in a column of its own after Destination; narrower, folded under Destination. */
  readonly showExit: boolean
  /** Hits in a column of its own; narrower, under Last seen. */
  readonly showHits: boolean
  readonly showTransferred: boolean
}

/** Column widths: each header label fits its column in English and Russian, at 12px and at 14px touch. Exit widens as the pane
 * grows so split-route rule labels (`geosite.dat:…`) aren't cut next to spare space. */
const WIDTH = {
  source: "w-40",
  exit: "w-56 @min-[59rem]/main:w-64 @min-[68rem]/main:w-72",
  hits: "w-28 pointer-coarse:w-32",
  lastSeen: "w-26 pointer-coarse:w-30",
  transferred: "w-28 pointer-coarse:w-32",
} as const
/** The line between the toolbar and the table: what is recorded, and its info, which under a finger reaches 8px past the line. */
export const META_LINE = "text-muted-foreground flex min-h-7 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 pointer-coarse:mt-2 pointer-coarse:mb-0.5"
/** The rule under a row's server, a step under it on a finger's screen so it stays whole. */
export const MATCH_WORDS = "text-muted-foreground text-xs pointer-coarse:text-2xs"
/** A touch header's height, matching `ServerTable`'s. */
const TOUCH_HEAD = "pointer-coarse:h-tap"

function SortHead({ label, column, sort, onSort, right = false, className }: {
  label: string; column: SortColumn; sort: SortState; onSort: (col: SortColumn) => void; right?: boolean; className?: string
}) {
  const active = sort.by === column
  const Icon = active ? (sort.dir === "asc" ? ArrowUpIcon : ArrowDownIcon) : ArrowUpDownIcon
  return (
    <TableHead aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : undefined} className={cn(TOUCH_HEAD, right && "text-right", className)}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-sort={column}
        data-active={active || undefined}
        onClick={() => onSort(column)}
        className={cn("gap-1 px-2 font-medium", right ? "-mr-2 ml-auto" : "-ml-2", active ? "text-foreground" : "text-inherit hover:text-foreground")}
      >
        <span>{label}</span>
        <Icon aria-hidden className={cn("size-3.5 shrink-0", active ? "text-foreground" : "opacity-45")} />
      </Button>
    </TableHead>
  )
}

/** The Source column's label: Source for all traffic, Client for one connection, Connection for one client. */
function sourceLabel(who: NonNullable<TrafficLayout["who"]>): string {
  if (who === "client") return t("traffic.client")
  if (who === "slot") return t("traffic.connection")
  return t("traffic.source")
}

/** Persistent bordered table frame with responsive column headers, matching `ServerTable` across loading, empty, failed, and populated
 * states. `rows` is `rowCountOf` those it has. `line` stands under the headers in place of rows. */
export function TrafficTable({ layout, sort, onSort, rows, line, children }: {
  layout: TrafficLayout; sort: SortState; onSort: (col: SortColumn) => void; rows?: number; line?: ReactNode; children?: ReactNode
}) {
  const { who, showSource, showExit, showHits, showTransferred } = layout
  return (
    <div className="overflow-hidden rounded-lg border">
      <Table aria-label={t("traffic.title")} aria-rowcount={rows} className="min-w-[16.75rem] table-fixed [&_a]:scroll-my-1 [&_button]:scroll-my-1">
        <TableHeader>
          <TableRow aria-rowindex={rows && 1}>
            {showSource && who !== null && <SortHead label={sourceLabel(who)} column="source" sort={sort} onSort={onSort} className={WIDTH.source} />}
            <SortHead label={t("traffic.destination")} column="destination" sort={sort} onSort={onSort} className="w-auto" />
            {showExit && <TableHead className={cn(WIDTH.exit, TOUCH_HEAD)}>{t("traffic.exit")}</TableHead>}
            {showHits && <SortHead label={t("traffic.hits")} column="hits" sort={sort} onSort={onSort} right className={cn(WIDTH.hits, "pl-1")} />}
            <SortHead label={t("traffic.lastSeen")} column="lastSeen" sort={sort} onSort={onSort} right className={cn(WIDTH.lastSeen, "pl-1")} />
            {showTransferred && <SortHead label={t("traffic.byTransferred")} column="transferred" sort={sort} onSort={onSort} right className={cn(WIDTH.transferred, "pl-1")} />}
          </TableRow>
        </TableHeader>
        {children}
      </Table>
      {line && (
        <div data-slot="table-line" className="flex min-h-10 items-center justify-center px-2 py-1.5 pointer-coarse:py-2">
          {line}
        </div>
      )}
    </div>
  )
}

/** A recording with nothing to show yet, in one quiet line under the headers. */
export function TrafficCalm({ title }: { title: string }) {
  return (
    <Empty className="flex-none border-0 px-4 py-6">
      <EmptyHeader>
        <EmptyTitle className="text-muted-foreground text-xs/relaxed font-normal">{title}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  )
}

/** Column-aligned skeleton rows while the first read is in flight. */
export function TrafficPendingRows({ layout, count = 3 }: { layout: TrafficLayout; count?: number }) {
  const { who, showSource, showExit, showHits, showTransferred } = layout
  const right = (
    <div className="flex flex-col items-end gap-1.5">
      <Skeleton className="h-2.5 w-12 rounded-full" />
      <Skeleton className="h-2 w-8 rounded-full" />
    </div>
  )
  return (
    <TableBody role="rowgroup" aria-label={t("traffic.title")} aria-busy>
      {Array.from({ length: count }, (_, i) => (
        <TableRow key={i} data-slot="pending-row" className="hover:bg-transparent">
          {showSource && who !== null && <TableCell><Skeleton className="h-2.5 w-20 rounded-full" /></TableCell>}
          <TableCell className="h-[3.25rem]">
            <div className="flex flex-col gap-1.5">
              <Skeleton className="h-2.5 w-3/5 rounded-full" />
              <Skeleton className="h-2 w-12 rounded-full" />
            </div>
          </TableCell>
          {showExit && <TableCell><Skeleton className="h-2.5 w-28 rounded-full" /></TableCell>}
          {showHits && <TableCell className="text-right"><Skeleton className="ml-auto h-2.5 w-8 rounded-full" /></TableCell>}
          <TableCell className="text-right">{right}</TableCell>
          {showTransferred && <TableCell className="text-right"><Skeleton className="ml-auto h-2.5 w-12 rounded-full" /></TableCell>}
        </TableRow>
      ))}
    </TableBody>
  )
}
