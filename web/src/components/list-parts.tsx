/* What Rulesets' rows and their expanded detail draw alike: a list's kind as an icon, a feed's address, and the slices and routes a
 * destination test found in a list. */
import type { ReactNode } from "react"
import { Link } from "react-router"
import { ListIcon, PackageIcon, RssIcon, SplitIcon, TagIcon, type LucideIcon } from "lucide-react"
import { InlineItem, InlineLinks, LinkWords, TextLink } from "@/components/card"
import { FaultIcon, Quiet, TONE_CHIP } from "@/components/status"
import { addressParts, bucketLabel, countWords, kindOf, type ListKind } from "@/lib/lists"
import type { FeedView, MatchResponse, MatchSourceView, RouteView, View } from "@/lib/schema"
import { routeAt, ruleAt } from "@/lib/slots"
import type { Tone } from "@/lib/troubles"
import { cn } from "@/lib/utils"

const ICONS: Record<ListKind, LucideIcon> = { manual: ListIcon, single: RssIcon, geosite: TagIcon, geoip: TagIcon, profile: PackageIcon }

export function KindIcon({ list, className }: { list: MatchSourceView; className?: string }) {
  const Icon = ICONS[kindOf(list)]
  return <Icon aria-hidden className={cn("text-muted-foreground size-3.5 shrink-0", className)} />
}

/** A feed's address, its middle cut on a narrow row: the host and folders, then the file and what is hidden after it. */
export function Address({ feed }: { feed: Pick<FeedView, "address" | "hasHidden"> }) {
  const { dir, file } = addressParts(feed)
  return <span className="flex min-w-0 font-mono" title={`https://${feed.address}`}><span className="truncate">{dir}</span><span className="shrink-0">{file}</span></span>
}

/** The rules of one route that use a list, by their numbers from 1. */
export type RouteUse = { readonly route: RouteView; readonly rules: readonly number[] }

/** Where a use opens: its route's page at the first rule it names, opened and scrolled to. */
export const openingAt = ({ route, rules }: RouteUse) => {
  const rule = route.rules[(rules[0] ?? 0) - 1]
  return rule ? ruleAt(route.id, rule.id) : routeAt(route.id)
}

/** "Home · Work": a route by its name after a route's mark, each a link to it at the first rule that uses the list, wrapping inline with no dot at a
 * line's start or end (`InlineLinks`). A long name truncates, and the name is its title. */
export function RouteLinks({ uses, className }: { uses: readonly RouteUse[]; className?: string }) {
  if (uses.length === 0) return <Quiet>—</Quiet>
  return (
    <InlineLinks slot="route-links" className={className}>
      {uses.map((u) => (
        <InlineItem key={u.route.id}>
          <TextLink asChild className="max-w-full min-w-0 gap-1.5">
            <Link to={openingAt(u)} title={u.route.name} className="inline-flex max-w-full min-w-0 items-center">
              <SplitIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
              <LinkWords className="min-w-0 truncate">{u.route.name}</LinkWords>
            </Link>
          </TextLink>
        </InlineItem>
      ))}
    </InlineLinks>
  )
}

/** A failing tag's or profile bucket's mark inside Rulesets' expanded tables, Removed or No usable entries, tinted and marked as a
 * troubled chip in a route's rule is: amber while it still holds a snapshot, red once it holds nothing. */
export const Flag = ({ tone, className, children }: { tone: Tone; className?: string; children: ReactNode }) => (
  <span data-slot="slice-flag" data-trouble={tone} className={cn("inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border px-1.5 text-[11px] font-medium pointer-coarse:text-xs", TONE_CHIP[tone], className)}>
    <FaultIcon tone={tone} className="size-3" />{children}
  </span>
)

/** A failing slice's tone: amber while it still holds entries from its last snapshot, red once it holds none. */
export const sliceTone = ({ domains, ips }: { domains: number; ips: number }): Tone => (domains + ips > 0 ? "warn" : "bad")

/** A slice by its own name: a tag, a profile's list in words, or the whole ruleset. */
export const sliceWords = (slice: string): string => (slice === "" ? "whole ruleset" : bucketLabel(slice) ?? slice)

/** One matched slice of a list, with its count, and whether a route's winning rule takes the destination through it. */
export type FoundSlice = { readonly slice: string; readonly count: string | null; readonly wins: boolean }
/** A route whose rules refer to the list and hold the destination: whether its winning one is among them, `wins`, or a rule before
 * them all wins, shadowing them; and the first of them, which its link opens at. */
export type FoundUse = { readonly route: RouteView; readonly wins: boolean; readonly rule: RouteView["rules"][number] | null }

export function foundIn(list: MatchSourceView, found: MatchResponse, view: Pick<View, "routes">): { slices: FoundSlice[]; uses: FoundUse[] } | null {
  const mine = found.matchedSlices.filter((s) => s.source === list.id)
  if (mine.length === 0) return null
  const uses: FoundUse[] = found.routes.flatMap((r) => {
    const route = view.routes.find((x) => x.id === r.route)
    if (route === undefined) return []
    const rules = r.matchedRefs.filter((m) => m.source === list.id).map((m) => m.ruleIndex)
    if (rules.length === 0) return []
    const wins = r.winner !== null && rules.includes(r.winner)
    return [{ route, wins, rule: route.rules[wins ? (r.winner as number) : Math.min(...rules)] ?? null }]
  })
  const wins = (slice: string) => found.routes.some((r) => r.matchedRefs.some((m) => m.source === list.id && m.ruleIndex === r.winner && m.slice === slice))
  const slices = mine.map(({ slice }): FoundSlice => {
    const stored = list.slices.find((s) => s.slice === slice)
    return { slice, count: stored ? countWords(stored) : null, wins: wins(slice) }
  })
  return { slices: slices.toSorted((a, b) => Number(b.wins) - Number(a.wins)), uses }
}

/** A matched slice as a chip: the brand's edge where a winning rule takes the destination through it, a soft edge otherwise. */
export function SliceChip({ slice }: { slice: FoundSlice }) {
  return (
    <span data-slot="matched-slice" data-wins={slice.wins || undefined}
      className={cn("inline-flex h-5 max-w-full min-w-0 items-center gap-1.5 rounded-sm border px-1.5 font-mono",
        slice.wins ? "border-brand bg-[color-mix(in_oklab,var(--brand)_12%,transparent)] text-foreground font-medium" : "border-foreground/35 text-muted-foreground")}>
      <span className="truncate">{sliceWords(slice.slice)}</span>
      {slice.count !== null && <span className="shrink-0 tabular-nums">· {slice.count}</span>}
    </span>
  )
}

/** A route that holds the destination through the list, a link to it at the rule that holds it: in full ink where that rule wins,
 * muted where a rule before it does. */
function UseLine({ use }: { use: FoundUse }) {
  const to = use.rule ? ruleAt(use.route.id, use.rule.id) : routeAt(use.route.id)
  return (
    <TextLink asChild data-wins={use.wins || undefined} className={cn("max-w-full min-w-0 gap-1.5", use.wins ? "text-foreground font-medium" : "text-muted-foreground")}>
      <Link to={to} title={use.route.name}>
        <SplitIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
        <LinkWords className="min-w-0 truncate">{use.route.name}</LinkWords>
      </Link>
    </TextLink>
  )
}

/** The routes a destination test found holding it through a list, inline with a `·` between them as `RouteLinks`' are. */
export function UseLines({ uses, className }: { uses: readonly FoundUse[]; className?: string }) {
  return (
    <InlineLinks slot="route-links" className={className}>
      {uses.map((u) => <InlineItem key={u.route.id}><UseLine use={u} /></InlineItem>)}
    </InlineLinks>
  )
}
