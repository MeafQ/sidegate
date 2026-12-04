/* What Rulesets' rows and their expanded detail draw alike: a list's kind as its mark, a feed's address, the routes that use a list,
 * and the slices and routes a destination test found in a list. */
import type { ReactNode } from "react"
import { EntityMark, rulesetKind } from "@/components/entity"
import { FaultIcon, TONE_CHIP } from "@/components/status"
import { addressParts, bucketLabel, countWords, kindOf } from "@/lib/lists"
import type { FeedView, MatchResponse, MatchSourceView, RouteView, View } from "@/lib/schema"
import { routeAt, routeUse, ruleAt, type RouteReading, type Use } from "@/lib/slots"
import type { Tone } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** A list's kind as its mark: pasted, a single feed, a bundle or a profile. */
export const ListMark = ({ list, className }: { list: MatchSourceView; className?: string }) => <EntityMark kind={rulesetKind(kindOf(list))} className={className} />

/** A feed's address, its middle cut on a narrow row: the host and folders, then the file and what is hidden after it. */
export function Address({ feed }: { feed: Pick<FeedView, "address" | "hasHidden"> }) {
  const { dir, file } = addressParts(feed)
  return <span className="flex min-w-0 font-mono" title={`https://${feed.address}`}><span className="truncate">{dir}</span><span className="shrink-0">{file}</span></span>
}

/** The rules of one route that use a list, by their numbers from 1. */
export type RouteUse = { readonly route: RouteView; readonly rules: readonly number[] }

/** Where a use opens: its route's page at the first rule it names, opened and scrolled to. */
const openingAt = ({ route, rules }: RouteUse) => {
  const rule = route.rules[(rules[0] ?? 0) - 1]
  return rule ? ruleAt(route.id, rule.id) : routeAt(route.id)
}

/** The routes that use a list, each leading to its route at the first rule that uses it. */
export const ruleUses = (uses: readonly RouteUse[], view: RouteReading): Use[] => uses.map((u) => routeUse(u.route, view, { to: openingAt(u) }))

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

/** What a destination test found in a list: its slices, and each route whose rules refer to the list and hold the destination, as a
 * Used by names it, `wins` where its winning rule is among them, else a rule before them all wins, shadowing them, leading to the
 * rule that wins or else the first of them. */
export function foundIn(list: MatchSourceView, found: MatchResponse, view: Pick<View, "routes"> & RouteReading): { slices: FoundSlice[]; uses: Use[] } | null {
  const mine = found.matchedSlices.filter((s) => s.source === list.id)
  if (mine.length === 0) return null
  const uses: Use[] = found.routes.flatMap((r): Use[] => {
    const route = view.routes.find((x) => x.id === r.route)
    if (route === undefined) return []
    const rules = r.matchedRefs.filter((m) => m.source === list.id).map((m) => m.ruleIndex)
    if (rules.length === 0) return []
    const wins = r.winner !== null && rules.includes(r.winner)
    const rule = route.rules[wins ? (r.winner as number) : Math.min(...rules)]
    return [routeUse(route, view, { wins, to: rule ? ruleAt(route.id, rule.id) : routeAt(route.id) })]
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
