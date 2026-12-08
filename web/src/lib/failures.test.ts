process.env.TZ = "Asia/Tokyo"

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { barsOf, failedAt, MARKS_NAMED, STARTING_FACTOR, stabilityOf, stabilityWord } from "./failures.ts"
import type { ServerView } from "./schema.ts"

const [MIN, HOUR, DAY] = [60_000, 3_600_000, 86_400_000]
/** Friday 13 November 2026, 12:00 in Tokyo. */
const NOW = Date.parse("2026-11-13T03:00:00Z")
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const THURSDAY = "2026-11-12T05:10:00Z"

const health = (patch: Partial<ServerView["health"]> = {}): ServerView["health"] => ({
  verdict: "succeeded", checkedAt: ago(5 * MIN), pingAt: ago(5 * MIN), current: true, pingP50Ms: 40, pingP95Ms: 56, newConnectionP50Ms: 120,
  newConnectionP95Ms: 200, score: 42, factor: 1.04, incidents7d: 0, seenDays: 5, seenWorking7dMs: 7 * DAY, lastOnlineAt: ago(5 * MIN), lastFailureAt: null, firstSeenAt: ago(30 * DAY),
  ...patch,
})
const of = (patch: Partial<ServerView["health"]> = {}) => stabilityOf(health(patch), NOW)
const words = (patch: Partial<ServerView["health"]> = {}) => of(patch).lines.map((l) => `${l.name} ${l.value}`)

describe("a server's stability", () => {
  test("halves the failures the daemon expects per day of use for each bar: four at a sixteenth or under, none above one a day", () => {
    assert.deepEqual([1, 1.0625, 1.07, 1.125, 1.13, 1.25, 1.26, 2, 2.01].map(barsOf), [4, 4, 3, 3, 2, 2, 1, 1, 0])
  })
  test("starts where every server starts, two of four, for one the daemon knows nothing of or has no record of", () => {
    assert.equal(of({ factor: 1.25, checkedAt: null }).bars, 2)
    assert.deepEqual(stabilityOf(null, NOW), {
      confidence: "none", bars: 2, incidents7d: null, lines: [{ name: "Failures (7d)", value: "—", heard: "Stability not checked yet" }, { name: "Active (7d)", value: "—", heard: "" }], heard: "Stability not checked yet.",
    })
    assert.equal(stabilityWord({ confidence: "measured", bars: 4 }), "High")
    assert.equal(stabilityWord({ confidence: "measured", bars: 3 }), "High")
    assert.equal(stabilityWord({ confidence: "measured", bars: 2 }), "Moderate")
    assert.equal(stabilityWord({ confidence: "measured", bars: 1 }), "Low")
    assert.equal(stabilityWord({ confidence: "measured", bars: 0 }), "Low")
    assert.equal(stabilityWord({ confidence: "low", bars: 2 }), "Limited history")
    assert.equal(stabilityWord({ confidence: "none", bars: 2 }), "Not checked")
  })
  test("its card is the week's failures, active time and last failure, with explicit 7d scope", () => {
    assert.deepEqual(words(), ["Failures (7d) 0", "Active (7d) 7d"])
    assert.deepEqual(words({ seenWorking7dMs: 2 * DAY }), ["Failures (7d) 0", "Active (7d) 2d"])
    assert.deepEqual(words({ seenWorking7dMs: 12 * HOUR }), ["Failures (7d) 0", "Active (7d) 12h"])
    assert.deepEqual(words({ seenWorking7dMs: 20 * MIN }), ["Failures (7d) 0", "Active (7d) 20m"])
    assert.deepEqual(words({ incidents7d: 3, lastFailureAt: THURSDAY }), ["Failures (7d) 3", "Active (7d) 7d", "Last failure Thu 14:10"])
    assert.deepEqual(words({ lastFailureAt: "2026-11-06T12:15:00Z" }), ["Failures (7d) 0", "Active (7d) 7d", "Last failure Nov 6, 21:15"])
    assert.deepEqual(words({ incidents7d: 1204 }), ["Failures (7d) 1,204", "Active (7d) 7d"])
  })
  test("a dash where there is no reading: never checked, not checked in the week, or no time given; zero when none was seen", () => {
    assert.deepEqual(words({ incidents7d: 4, seenWorking7dMs: 0, lastFailureAt: "2026-11-13T00:12:00Z" }), ["Failures (7d) 4", "Active (7d) 0m", "Last failure today 09:12"])
    assert.deepEqual(words({ incidents7d: 2, seenWorking7dMs: null }), ["Failures (7d) 2", "Active (7d) —"])
    assert.deepEqual(words({ checkedAt: null }), ["Failures (7d) —", "Active (7d) —"])
    assert.deepEqual(words({ checkedAt: ago(7 * DAY), lastFailureAt: "2026-11-02T12:15:00Z" }), ["Failures (7d) —", "Active (7d) —", "Last failure Nov 2, 21:15"])
    assert.deepEqual(words({ checkedAt: ago(7 * DAY - MIN) }), ["Failures (7d) 0", "Active (7d) 7d"], "checked within the week")
  })
  test("a screen reader hears its level and its card, with no unit against a number", () => {
    assert.equal(of({ factor: 1.1, seenWorking7dMs: 2 * DAY }).heard, "Stability 3 of 4. No failure in the last 7 days. Active 2 days in the last 7 days.")
    assert.equal(of({ factor: 3, checkedAt: ago(8 * DAY) }).heard, "Stability not checked in the last 7 days.")
    assert.equal(of({ seenWorking7dMs: 0 }).heard, "Stability 4 of 4. No failure in the last 7 days. Not seen active in the last 7 days.")
    assert.equal(of({ incidents7d: 2, seenWorking7dMs: null, lastFailureAt: THURSDAY }).heard, "Stability 4 of 4. 2 failures in the last 7 days. Active time not known. Last failure Thu 14:10.")
  })
  test("the last failure is in local time: today, a weekday within the week, a date before it, with its year more than 12 months back", () => {
    assert.equal(failedAt("2026-11-13T00:20:00Z", NOW), "today 09:20")
    assert.equal(failedAt(THURSDAY, NOW), "Thu 14:10")
    assert.equal(failedAt("2026-11-07T01:00:00Z", NOW), "Sat 10:00")
    assert.equal(failedAt("2026-11-06T14:59:00Z", NOW), "Nov 6, 23:59", "the same weekday a week back is a date")
    assert.equal(failedAt("2026-11-02T12:15:00Z", NOW), "Nov 2, 21:15")
    assert.equal(failedAt("2025-11-13T03:00:00Z", NOW), "Nov 13, 12:00", "12 months back to the minute keeps no year")
    assert.equal(failedAt("2025-11-12T03:00:00Z", NOW), "Nov 12, 2025, 12:00")
  })
})

describe("how much stands behind a server's bars", () => {
  const START = { factor: STARTING_FACTOR, incidents7d: 0 } as const
  test("nothing, never checked or not in the week, whatever its factor, with its last failure kept", () => {
    assert.equal(stabilityOf(null, NOW).confidence, "none")
    for (const factor of [1, STARTING_FACTOR, 3]) {
      assert.equal(of({ factor, checkedAt: null }).confidence, "none")
      assert.equal(of({ factor, checkedAt: ago(7 * DAY) }).confidence, "none", "a week to the minute")
      assert.notEqual(of({ factor, checkedAt: ago(7 * DAY - MIN) }).confidence, "none")
    }
    assert.equal(of({ checkedAt: null }).heard, "Stability not checked yet.")
    assert.equal(of({ checkedAt: null, lastFailureAt: THURSDAY }).heard, "Stability not checked yet. Last failure Thu 14:10.")
    assert.equal(of({ checkedAt: ago(7 * DAY), lastFailureAt: "2026-11-02T12:15:00Z" }).heard, "Stability not checked in the last 7 days. Last failure Nov 2, 21:15.")
  })
  test("a little, at the bars every server starts with, no failure in the week and seen working under six hours or for no time known", () => {
    for (const seenWorking7dMs of [null, 0, MIN, 6 * HOUR - 1]) assert.equal(of({ ...START, seenWorking7dMs }).confidence, "low", String(seenWorking7dMs))
    assert.equal(of({ ...START, seenWorking7dMs: 6 * HOUR }).confidence, "measured", "six hours is enough")
    assert.equal(of({ ...START, incidents7d: 1, seenWorking7dMs: 0 }).confidence, "measured", "a failure is something to go by")
    assert.equal(of({ ...START, factor: 1.1, seenWorking7dMs: 0 }).confidence, "measured", "past where it started")
    assert.equal(of({ ...START, factor: 1.3, seenWorking7dMs: 0 }).confidence, "measured")
  })
  test("is pinned to the factor the daemon starts every server at, two bars of four", () => {
    assert.equal(STARTING_FACTOR, 1.25)
    assert.equal(barsOf(STARTING_FACTOR), 2)
  })
  test("limited history is heard once, with its last failure from before the week, and isn't a line of its card's rows", () => {
    assert.equal(of({ ...START, seenWorking7dMs: 2 * HOUR }).heard, "Limited history. No failure in the last 7 days. Active 2 hours in the last 7 days.")
    assert.equal(of({ ...START, seenWorking7dMs: 0 }).heard, "Limited history. No failure in the last 7 days. Not seen active in the last 7 days.")
    assert.equal(of({ ...START, seenWorking7dMs: null, lastFailureAt: "2026-11-02T12:15:00Z" }).heard, "Limited history. No failure in the last 7 days. Active time not known. Last failure Nov 2, 21:15.")
    assert.deepEqual(words({ ...START, seenWorking7dMs: 2 * HOUR }), ["Failures (7d) 0", "Active (7d) 2h"])
    assert.deepEqual(words({ ...START, seenWorking7dMs: null, lastFailureAt: "2026-11-02T12:15:00Z" }), ["Failures (7d) 0", "Active (7d) —", "Last failure Nov 2, 21:15"])
  })
  test("the header names each mark", () => {
    assert.deepEqual(MARKS_NAMED.map(({ mark, name }) => `${mark.confidence} ${mark.bars} ${name}`), ["measured 4 High", "measured 2 Moderate", "measured 0 Low", "low 2 Limited history", "none 2 Not checked"])
  })
})
