import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { byPlace, feedPlaces } from "./outbound.ts"
import type { LineageId, ServerView, SourceId, SourceView } from "./schema.ts"

const config = (key: string | null, place: number) => ({ key: key as LineageId | null, name: `Config ${key}`, place, servers: key === null ? 0 : 1, skipped: [] })
const source = (id: string, configs: ReturnType<typeof config>[] | null) => ({ id: id as SourceId, feed: configs && { configs } }) as unknown as SourceView
const at = (configKey: string, position: number) => ({ config: `Config ${configKey}`, configKey: configKey as LineageId, tag: "proxy", position })
const server = (id: string, seen: ServerView["seen"], from = "s") => ({ id: id as LineageId, label: id, source: from as SourceId, seen }) as ServerView

describe("feed order", () => {
  const sources = [source("s", [config("b", 2), config("a", 1), config(null, 3)]), source("t", [config("c", 1)]), source("unread", null)]
  const placeOf = feedPlaces(sources)

  test("a server stands at its first place: the config's in the document, then the outbound's", () => {
    assert.deepEqual(placeOf(server("x", [at("b", 1), at("a", 4), at("a", 2)])), [0, 1, 2])
  })

  test("a config its feed doesn't list goes after the rest, and so do a feed not read yet and a source that is gone", () => {
    assert.deepEqual(placeOf(server("x", [at("gone", 7), at("gone", 3)])), [0, Infinity, 3])
    assert.deepEqual(placeOf(server("x", [at("gone", 1), at("b", 9)])), [0, 2, 9])
    assert.deepEqual(placeOf(server("x", [at("a", 1)], "unread")), [2, Infinity, 1])
    assert.deepEqual(placeOf(server("x", [], "deleted")), [Infinity, Infinity, Infinity])
  })

  test("a list orders by source, then first place, and what ties keeps its order", () => {
    const list = [server("late", [at("b", 1)]), server("other", [at("c", 1)], "t"), server("lost", [], "gone"), server("early", [at("a", 3)]), server("lost too", [], "gone")]
    assert.deepEqual(list.toSorted((a, b) => byPlace(placeOf(a), placeOf(b))).map((s) => s.id), ["early", "late", "other", "lost", "lost too"])
  })
})
