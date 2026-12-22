/* What Rulesets' rows and their expanded detail draw alike: a list's kind as its mark, a feed's address, the routes that use a list,
 * and the slices and routes a destination test found in a list. */
import type { ReactNode } from "react"
import { ActionCard, Dotted, HOVER_GROUND, type Line } from "@/components/card"
import { EntityMark, rulesetKind } from "@/components/entity"
import { FaultIcon, Quiet, TONE_CHIP } from "@/components/status"
import { count } from "@/lib/format"
import { t } from "@/lib/i18n"
import { bucketLabel, countWords, kindOf } from "@/lib/lists"
import type { MatchResponse, MatchSourceView, RouteView, SliceView, View } from "@/lib/schema"
import { routeAt, routeUse, ruleAt, type RouteReading, type Use } from "@/lib/slots"
import type { Tone } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** A list's kind as its mark: pasted, a single feed, a bundle or a profile. */
export const ListMark = ({ list, className }: { list: MatchSourceView; className?: string }) => <EntityMark kind={rulesetKind(kindOf(list))} className={className} />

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
  <span data-slot="slice-flag" data-trouble={tone} className={cn("inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border px-1.5 text-2xs font-medium", TONE_CHIP[tone], className)}>
    <FaultIcon tone={tone} className="size-3" />{children}
  </span>
)

/** A ruleset card's stack: its name over its uses and actions, far enough apart that no press reaches the other line's. */
export const CARD_STACK = "flex flex-col gap-3 pointer-coarse:gap-4"

/** A failing slice's tone: amber while it still holds entries from its last snapshot, red once it holds none. */
export const sliceTone = ({ domains, ips }: { domains: number; ips: number }): Tone => (domains + ips > 0 ? "warn" : "bad")

/** What a slice holds, in `words`. One that skipped entries underlines them in dots, and its card says the exact counts and why each
 * was skipped. It stands in a flex line, no taller than its words. */
export function HeldCount({ held: { domains, ips, skipped }, words }: { held: Pick<SliceView, "domains" | "ips" | "skipped">; words: string }) {
  const why = ([["lists.skippedIPv6", skipped.ipv6], ["lists.skippedPattern", skipped.pattern], ["lists.skippedInvalid", skipped.invalid]] as const).filter(([, n]) => n > 0)
  if (why.length === 0) return words
  const lines: Line[] = [
    ...(domains > 0 ? [{ name: t("lists.domains"), words: count(domains) }] : []),
    ...(ips > 0 ? [{ name: t("lists.ips"), words: count(ips) }] : []),
    { name: t("source.skipped"), words: count(skipped.ipv6 + skipped.pattern + skipped.invalid) },
    ...why.map(([key, n]) => ({ name: t(key), nameDrawn: <Quiet className="pl-3">{t(key)}</Quiet>, words: count(n) })),
  ]
  return (
    <ActionCard lines={lines} label={[words, ...lines.map((l) => `${l.name} ${l.words}`)].join(". ")} className={cn("-m-1.5 items-center px-1.5 transition-colors hover:text-foreground", HOVER_GROUND)}>
      <Dotted>{words}</Dotted>
    </ActionCard>
  )
}

/** A slice by its own name: a tag, a profile's list in words, or the whole ruleset. */
const sliceWords = (slice: string): string => (slice === "" ? t("lists.wholeRuleset") : bucketLabel(slice) ?? slice)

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
        slice.wins ? "border-brand bg-brand/12 text-foreground font-medium" : "border-foreground/35 text-muted-foreground")}>
      <span className="truncate">{sliceWords(slice.slice)}</span>
      {slice.count !== null && <span className="shrink-0 tabular-nums">· {slice.count}</span>}
    </span>
  )
}
