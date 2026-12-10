import { DAY, count, day, span, spanOf, spanSpoken, spanWords, time, weekday } from "./format.ts"
import { t, tp } from "./i18n.ts"
import type { ServerView } from "./schema.ts"

const HOUR = DAY / 24
const WEEK = 7 * DAY

/** How far the daemon trusts a server, as four bars read like phone signal. */
export type Bars = 0 | 1 | 2 | 3 | 4
export const MOST_BARS = 4

/** The daemon's factor is 1 plus the failures it expects of a server per day of use: a quarter for a server nothing is known of,
 * falling as it is seen working and rising with each failure. Each bar halves it. These are starting values, to check against real
 * servers. */
const STEPS: readonly (readonly [Bars, number])[] = [[4, 1 / 16], [3, 1 / 8], [2, 1 / 4], [1, 1]]
export const barsOf = (factor: number): Bars => STEPS.find(([, most]) => factor - 1 <= most)?.[0] ?? 0

/** One line of the bars' card: a muted name and its value, and the sentence a screen reader hears for it. */
type Line = { name: string; value: string; heard: string }

/** How much a server's record says of it: nothing, since it was never checked or not in the week; a little, since it stands where
 * every server starts and was seen working under six hours; or enough to read its bars by. */
export type Confidence = "none" | "low" | "measured"

/** A server's bars, how much stands behind them, its 7-day failure count (null when unchecked), and what they are made from,
 * in the card's order: the week's failures, active time, and last failure. `heard` is the sentence a screen reader hears for the cell. */
export type Stability = { confidence: Confidence; bars: Bars; incidents7d: number | null; lines: Line[]; heard: string }

/** What the mark draws. */
export type StabilityMarked = Pick<Stability, "confidence" | "bars">

/** Plain-language label matching the stability bars scale (`MARKS_NAMED`). */
export function stabilityWord({ confidence, bars }: StabilityMarked): string {
  if (confidence === "none") return t("stability.notChecked")
  if (confidence === "low") return limitedHistory()
  return bars >= 3 ? t("stability.high") : bars === 2 ? t("stability.moderate") : t("stability.low")
}

/** What a server with little on record is called, over its card and in the header's. */
export const limitedHistory = () => t("stability.limitedHistory")

/** The header's card, in the table and over the same column in the Exit menu: the top, the start and the bottom, by their bars, then
 * the two marks that are no level. */
export const MARKS_NAMED: readonly { mark: StabilityMarked; readonly name: string }[] = [
  { mark: { confidence: "measured", bars: 4 }, get name() { return t("stability.high") } },
  { mark: { confidence: "measured", bars: 2 }, get name() { return t("stability.moderate") } },
  { mark: { confidence: "measured", bars: 0 }, get name() { return t("stability.low") } },
  { mark: { confidence: "low", bars: 2 }, get name() { return limitedHistory() } },
  { mark: { confidence: "none", bars: 2 }, get name() { return t("stability.notChecked") } },
]

/** "today 09:20", "Thu 14:10" within the week, "Nov 2, 21:15" before it, in local time. */
export function failedAt(iso: string, now: number): string {
  const at = new Date(iso)
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((midnight(new Date(now)) - midnight(at)) / DAY)
  if (days === 0) return t("format.today", { time: time(iso) })
  if (days > 0 && days < 7) return `${weekday(at)} ${time(iso)}`
  return `${day(iso, now)}, ${time(iso)}`
}

const line = (name: string, value: string, heard: string): Line => ({ name, value, heard })

/** The factor the daemon gives a server it knows nothing of. */
export const STARTING_FACTOR = 1.25

/** Seen working this long, a server's bars are its own and not where every server starts. */
const ENOUGH_SEEN = 6 * HOUR

function confidenceOf(health: ServerView["health"] | null, now: number): Confidence {
  if (!health || health.checkedAt === null || now - Date.parse(health.checkedAt) >= WEEK) return "none"
  const starting = health.incidents7d === 0 && barsOf(health.factor) === barsOf(STARTING_FACTOR)
  return starting && (health.seenWorking7dMs === null || health.seenWorking7dMs < ENOUGH_SEEN) ? "low" : "measured"
}

/** A server's stability, or where every server starts for one the daemon has no record of. */
export function stabilityOf(health: ServerView["health"] | null, now: number): Stability {
  const confidence = confidenceOf(health, now)
  const bars = barsOf(health?.factor ?? STARTING_FACTOR)
  const incidents7d = !health || confidence === "none" ? null : health.incidents7d
  const lines = linesOf(health, confidence, now)
  const level = confidence === "measured" ? [t("stability.level", { bars, max: MOST_BARS })] : confidence === "low" ? [limitedHistory()] : []
  return { confidence, bars, incidents7d, lines, heard: [...level, ...lines.map((l) => l.heard).filter(Boolean)].join(". ") + "." }
}

/** A dash where there is no reading: a server never checked, or not in the week, has no failures or time to count. */
function linesOf(health: ServerView["health"] | null, confidence: Confidence, now: number): Line[] {
  const at = health?.lastFailureAt ? failedAt(health.lastFailureAt, now) : null
  const last = at === null ? [] : [line(t("stability.lastFailure"), at, t("stability.lastFailureHeard", { at }))]
  if (!health || confidence === "none") {
    const never = !health || health.checkedAt === null
    return [line(t("stability.failures7d"), "—", never ? t("stability.notCheckedYet") : t("stability.notChecked7d")), line(t("stability.active7d"), "—", ""), ...last]
  }
  const { seenWorking7dMs: worked, incidents7d: n } = health
  const failuresHeard = n === 0 ? t("stability.noFailureIn7d") : t("stability.failuresIn7d", { failures: tp("count.failure", n, { count: count(n) }) })
  return [
    line(t("stability.failures7d"), count(n), failuresHeard),
    worked === null ? line(t("stability.active7d"), "—", t("stability.activeUnknown"))
      : worked === 0 ? line(t("stability.active7d"), spanWords({ n: 0, unit: "m" }), t("stability.notSeenActive7d"))
      : line(t("stability.active7d"), span(worked), t("stability.activeIn7d", { span: spanSpoken(spanOf(worked)) })),
    ...last,
  ]
}
