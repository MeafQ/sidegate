/* What Rulesets' table and a list's own page draw alike: a list's kind as an icon, a feed's address, a trouble's line, and the
 * slices and routes a destination test found in a list. */
import type { ReactNode } from "react"
import { Link } from "react-router"
import { AlertTriangleIcon, ListIcon, PackageIcon, RssIcon, TagIcon, type LucideIcon } from "lucide-react"
import { LinkWords, TextLink } from "@/components/card"
import { Quiet, Toned } from "@/components/status"
import { ACTION_WORDS, addressParts, countWords, kindOf, type ListKind } from "@/lib/lists"
import type { FeedView, MatchResponse, MatchSourceView, RouteView, View } from "@/lib/schema"
import { routeAt, ruleAt } from "@/lib/slots"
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

/** A trouble at the top of a list's page: what it is in its colour, what it means, and the press that fixes it at its end. */
export function TroubleBanner({ tone, words, children, fix }: { tone: "warn" | "bad"; words: string; children?: ReactNode; fix?: ReactNode }) {
  return (
    <div role="alert" data-slot="trouble" data-tone={tone}
      className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2", tone === "bad" ? "border-destructive/40 bg-destructive/10" : "border-warning/40 bg-warning/10")}>
      <span className="flex min-w-0 flex-1 basis-56 items-start gap-2">
        <AlertTriangleIcon aria-hidden className={cn("mt-0.5 size-3.5 shrink-0", tone === "bad" ? "text-destructive" : "text-warning")} />
        <span className="min-w-0 flex-1 break-words"><Toned tone={tone} className="font-semibold">{words}</Toned>{children && <> · {children}</>}</span>
      </span>
      {fix && <span className="flex max-w-full shrink-0 flex-wrap items-center gap-x-3 gap-y-2">{fix}</span>}
    </div>
  )
}

/** The rules of one route that use a list, by their numbers from 1. */
export type RouteUse = { readonly route: RouteView; readonly rules: readonly number[] }

/** Where a use opens: its route's page at the first rule it names, opened and scrolled to. */
export const openingAt = ({ route, rules }: RouteUse) => {
  const rule = route.rules[(rules[0] ?? 0) - 1]
  return rule ? ruleAt(route.id, rule.id) : routeAt(route.id)
}

/** "Home", "Work": one line a route by its name, each a link to it at the first rule that uses the list. A long name truncates, and
 * the name is its title. Under a finger the lines stand 44px apart, so one link's hit area never reaches the next. */
export function RouteLinks({ uses }: { uses: readonly RouteUse[] }) {
  if (uses.length === 0) return <Quiet>—</Quiet>
  return (
    <span data-slot="route-links" className="flex max-w-full min-w-0 flex-col items-start gap-1 pointer-coarse:gap-5">
      {uses.map((u) => (
        <TextLink key={u.route.id} asChild className="max-w-full min-w-0">
          <Link to={openingAt(u)} title={u.route.name} className="inline-flex max-w-full min-w-0 items-center">
            <LinkWords className="min-w-0 truncate">{u.route.name}</LinkWords>
          </Link>
        </TextLink>
      ))}
    </span>
  )
}

/** A small red mark beside a tag, a cell or a route: Missing, Removed upstream. */
export const Flag = ({ className, children }: { className?: string; children: ReactNode }) => (
  <span className={cn("bg-destructive/15 text-destructive inline-flex h-5 shrink-0 items-center rounded-sm px-1.5 text-[11px] font-medium", className)}>{children}</span>
)

/** A slice by its own name: a tag, a profile's action or cell in words, or the whole list. */
export function sliceWords(slice: string): string {
  if (slice === "") return "whole list"
  const [action, kind] = slice.split(":")
  if (action === "block" || action === "proxy" || action === "direct") return kind === undefined ? ACTION_WORDS[action] : `${ACTION_WORDS[action]} ${kind === "ips" ? "IPs" : "sites"}`
  return slice
}

/** One matched slice of a list, with its count, and whether a route's winning rule takes the destination through it. */
export type FoundSlice = { readonly slice: string; readonly count: string | null; readonly wins: boolean }
/** A route whose rules refer to the list and hold the destination: whether its winning one is among them, `wins`, or a rule before
 * them all wins, shadowing them; and the first of them, which its link opens at. */
export type FoundUse = { readonly route: RouteView; readonly wins: boolean; readonly rule: RouteView["rules"][number] | null }

export function foundIn(list: MatchSourceView, found: MatchResponse, view: Pick<View, "routes">): { slices: FoundSlice[]; uses: FoundUse[] } | null {
  const mine = found.matchedSlices.filter((s) => s.source === list.id)
  if (mine.length === 0) return null
  const actionOf = (slice: string) => slice.split(":")[0] ?? ""
  const uses: FoundUse[] = found.routes.flatMap((r) => {
    const route = view.routes.find((x) => x.id === r.route)
    if (route === undefined) return []
    const rules = r.matchedRefs.filter((m) => m.source === list.id).map((m) => m.ruleIndex)
    if (rules.length === 0) return []
    const wins = r.winner !== null && rules.includes(r.winner)
    return [{ route, wins, rule: route.rules[wins ? (r.winner as number) : Math.min(...rules)] ?? null }]
  })
  const wins = (slice: string) => found.routes.some((r) => r.matchedRefs.some((m) => m.source === list.id && m.ruleIndex === r.winner && (m.slice === slice || m.slice === actionOf(slice))))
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
    <TextLink asChild data-wins={use.wins || undefined} className={cn("max-w-full min-w-0", use.wins ? "text-foreground font-medium" : "text-muted-foreground")}>
      <Link to={to} title={use.route.name}>
        <LinkWords className="min-w-0 truncate">{use.route.name}</LinkWords>
      </Link>
    </TextLink>
  )
}

/** The routes a destination test found holding it through a list, a line each, 44px apart under a finger as `RouteLinks`' are. */
export function UseLines({ uses }: { uses: readonly FoundUse[] }) {
  return <span data-slot="route-links" className="flex max-w-full min-w-0 flex-col items-start gap-1 pointer-coarse:gap-5">{uses.map((u) => <UseLine key={u.route.id} use={u} />)}</span>
}
