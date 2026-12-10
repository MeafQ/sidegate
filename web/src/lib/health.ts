import { ago, DAY, ms, msPair } from "./format.ts"
import { t } from "./i18n.ts"
import type { ProbeResult, ServerView } from "./schema.ts"

/** A server is never Unstable: that is a group's or source's trouble, its failovers. */
export type ServerRating = "good" | "bad" | "none"
export type Rating = ServerRating | "unstable"

export const RATING_WORDS: Record<Rating, string> = {
  get good() { return t("rating.good") },
  get unstable() { return t("rating.unstable") },
  get bad() { return t("rating.bad") },
  get none() { return t("rating.none") },
}

/** What is true of a server now, for its dot, the Health filter and a slot serving on it: a pass in the last 10 minutes is good,
 * a failure in them bad, and anything else isn't rated, since a green dot on a server nothing probed lately would claim what nobody measured.
 * Missing and Unsupported are words beside the name, not dots. Its week is incidents7d's and factor's, not the dot's. */
export function rate({ health }: Pick<ServerView, "health">): { rating: ServerRating; why: string[] } {
  const { current, verdict, checkedAt } = health
  if (current && verdict === "succeeded") return { rating: "good", why: [] }
  if (current && verdict === "failed") return { rating: "bad", why: [] }
  return { rating: "none", why: checkedAt ? [t("rating.lastChecked", { ago: ago(checkedAt) })] : [] }
}

/** A failed Test in words: its Dot's rating, its word and the reason its card holds. A pass is its ping and has none. */
export function testWords(result: ProbeResult): { rating: ServerRating; words: string; reason: string } | null {
  if (result.verdict === "succeeded") return null
  return result.verdict === "failed"
    ? { rating: "bad", words: t("rating.testFailed"), reason: t("rating.noResponse") }
    : { rating: "none", words: t("rating.notRun"), reason: t("rating.noRoute") }
}

/** What a server can be to a slot, the first of these that holds: one Xray can't run, which no Exit takes; gone from its source's
 * feed, missing for now or for good, a tombstone that no list shows; or usable. A missing server Xray can't run is Unsupported
 * wherever it is named, since that is why nothing takes it. Its dot is `rate`'s, whatever its standing. */
export type ServerStanding = "unsupported" | "missing" | "tombstone" | "usable"

export const serverStanding = ({ presence, supported }: Pick<ServerView, "presence" | "supported">): ServerStanding =>
  !supported ? "unsupported" : presence === "present" ? "usable" : presence

/** A standing's word beside a server's name, where it has one. */
export const STANDING_WORDS: Record<ServerStanding, string | null> = {
  get unsupported() { return t("standing.unsupported") },
  get missing() { return t("standing.missing") },
  get tombstone() { return t("standing.missing") },
  usable: null,
}

/** "50 / 90 ms": typical and bad-case ping. */
export const pingPair = ({ pingP50Ms, pingP95Ms }: ServerView["health"]): string => msPair(pingP50Ms, pingP95Ms)

/** Ping as a screen reader hears it: "50 / 90 ms" when both figures show, or "50 ms, p95 90 ms" when p95 is hidden so the visible
 * "50 ms" stays part of the accessible name. */
export const pingSpoken = ({ pingP50Ms: p50, pingP95Ms: p95 }: ServerView["health"], wide: boolean): string =>
  (p50 === null || p95 === null ? "—" : wide ? msPair(p50, p95) : t("format.pingSpoken", { p50: ms(p50), p95: ms(p95) }))

/** "12d ago" when the record's pings are over a day old, since a dormant server's ping is a memory. */
export const pingAge = ({ pingP50Ms, pingAt }: ServerView["health"], now = Date.now()): string | null =>
  pingP50Ms !== null && pingAt && now - Date.parse(pingAt) > DAY ? ago(pingAt, now) : null

/** When a server last passed a check (ping or heartbeat): "3d ago", "just now", or "Never". */
export const lastOnlineWords = ({ lastOnlineAt }: Pick<ServerView["health"], "lastOnlineAt">, now = Date.now()): string =>
  lastOnlineAt ? ago(lastOnlineAt, now) : t("common.never")
