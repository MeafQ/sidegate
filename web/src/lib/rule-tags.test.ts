import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { filterTags, inspectsAtOnce, keptTags, originWords, pickedEntries, selectionOf, suggestedName, toggled, withShown } from "./rule-tags.ts"
import { MAX_SELECTED_TAGS, RuleListInput, RuleListInspection, RuleListView, type RuleListBundle } from "./schema.ts"
import { refusalWords, REFUSAL_WORDS } from "./troubles.ts"

const tag = (name: string, domains = 0, ips = 0, skipped = 0) => ({ name, domains, ips, skipped })
const SITE: RuleListBundle = { format: "geosite", tags: [tag("google", 900), tag("netflix", 120, 0, 3), tag("youtube", 401)] }
const many = (n: number) => Array.from({ length: n }, (_, i) => tag(`t${String(i).padStart(3, "0")}`, 1))

describe("a URL read at once", () => {
  test("is known by its .dat or .json file, whatever its query or casing, and nothing else is", () => {
    assert.equal(inspectsAtOnce("https://cdn.example/v2fly/geosite.dat"), true)
    assert.equal(inspectsAtOnce("https://cdn.example/GEOIP.DAT?token=x"), true)
    assert.equal(inspectsAtOnce("https://lists.example/RoscomVPN.JSON?t=1"), true, "a routing profile's file")
    assert.equal(inspectsAtOnce("https://cdn.example/list.txt"), false)
    assert.equal(inspectsAtOnce("https://cdn.example/a?file=geosite.dat"), false, "a query naming a .dat is no bundle's file")
    assert.equal(inspectsAtOnce("geosite.dat"), false, "no URL")
  })
})

describe("picking tags", () => {
  test("ticks a tag once, by its key, and unticks it", () => {
    assert.deepEqual(toggled([], "YouTube", true), ["youtube"])
    assert.deepEqual(toggled(["youtube"], "youtube", true), ["youtube"])
    assert.deepEqual(toggled(["youtube", "netflix"], "youtube", false), ["netflix"])
  })
  test("picks no more than the daemon takes, one by one or all shown at once", () => {
    const full = many(MAX_SELECTED_TAGS).map((t) => t.name)
    assert.deepEqual(toggled(full, "one-more", true), full)
    assert.equal(withShown([], many(100)).length, MAX_SELECTED_TAGS)
    assert.deepEqual(withShown(["t001"], many(3)), ["t001", "t000", "t002"], "keeps what was picked first")
  })
  test("keeps of a fresh read only the picks its bundle holds, none of one list, and the same picks when it holds them all", () => {
    const picked = ["youtube", "netflix"]
    assert.equal(keptTags(picked, SITE), picked, "the same picks, so no edit")
    assert.deepEqual(keptTags(picked, { format: "geosite", tags: [tag("netflix", 120)] }), ["netflix"])
    assert.deepEqual(keptTags(["youtube"], { format: "geosite", tags: [tag("YouTube", 1)] }), ["youtube"], "by the tag's key")
    assert.deepEqual(keptTags(picked, { format: "single", entries: { domains: 3, ips: 0, skipped: 0 } }), [])
    const profile = { name: "R", defaultExit: "direct", routeOrder: "block-proxy-direct", domainStrategy: "", fingerprint: "f", ignored: [], buckets: [] } as const
    assert.deepEqual(keptTags(picked, { format: "profile", profile: { ...profile, ignored: [], buckets: [] } }), [], "a profile has buckets, no tags")
  })
  test("filters by any part of the name in any casing", () => {
    assert.deepEqual(filterTags(SITE.tags, " TUB ").map((t) => t.name), ["youtube"])
    assert.equal(filterTags(SITE.tags, "").length, 3)
  })
  test("adds up what the picked tags hold, by the bundle's kind", () => {
    assert.equal(pickedEntries(SITE, ["youtube", "netflix"]), 521)
    assert.equal(pickedEntries({ format: "geoip", tags: [tag("cn", 9, 7000)] }, ["cn"]), 7000)
  })
  test("sends a selection sorted, in lower case and once each, or null for none", () => {
    assert.deepEqual(selectionOf(["youtube", "Netflix", "netflix"]), { kind: "geoTags", tags: ["netflix", "youtube"] })
    assert.equal(selectionOf([]), null)
  })
  test("suggests a name of the first tag and how many more", () => {
    assert.deepEqual([suggestedName([]), suggestedName(["youtube"]), suggestedName(["youtube", "netflix", "google"])], ["", "Youtube", "Youtube +2"])
  })
})

describe("a list's origin under its name", () => {
  const remote = (tags: string[] | null) => ({ kind: "remote" as const, refreshEverySeconds: 3600, paused: false, selection: tags && { kind: "geoTags" as const, tags },
    fetch: { checkedAt: null, updatedAt: null, failures: 0, failureCode: null }, dueAt: "2026-11-04T12:00:00Z" })
  test("names a profile's bucket by its words", () => {
    assert.deepEqual(originWords({ ...remote(null), selection: { kind: "profileBucket", bucket: "ProxySites" } }), { words: "Remote · Proxy sites", title: null })
  })
  test("names its tags while they fit, counts them past that, and gives every one in its title", () => {
    assert.deepEqual(originWords({ kind: "manual" }), { words: "Manual", title: null })
    assert.deepEqual(originWords(remote(null)), { words: "Remote", title: null })
    assert.deepEqual(originWords(remote(["netflix", "youtube"])), { words: "Remote · netflix, youtube", title: "netflix, youtube" })
    const long = ["category-ads-all", "category-porn", "google"]
    assert.deepEqual(originWords(remote(long)), { words: "Remote · 3 tags", title: long.join(", ") })
  })
})

describe("the wire of a bundle", () => {
  const view = {
    id: "yt", revision: 1, name: "YouTube", domainCount: 401, ipCount: 0, skipped: 0, usedBy: [],
    origin: { kind: "remote", refreshEverySeconds: 21_600, paused: false, selection: { kind: "geoTags", tags: ["youtube"] }, fetch: { checkedAt: null, updatedAt: null, failures: 0, failureCode: "missing_tag" }, dueAt: "2026-11-04T12:00:00Z" },
  }
  test("a remote list's view carries its selection, null or of 1 to 64 tags", () => {
    assert.equal(RuleListView.safeParse(view).success, true)
    assert.equal(RuleListView.safeParse({ ...view, origin: { ...view.origin, selection: null } }).success, true)
    assert.equal(RuleListView.safeParse({ ...view, origin: { ...view.origin, selection: { kind: "geoTags", tags: [] } } }).success, false)
    assert.equal(RuleListView.safeParse({ ...view, origin: { ...view.origin, selection: { kind: "geoTags", tags: many(65).map((t) => t.name) } } }).success, false)
    const { selection: _, ...without } = view.origin
    assert.equal(RuleListView.safeParse({ ...view, origin: without }).success, false, "a view always says it")
  })
  test("a remote write may send it, and pasted text never", () => {
    const origin = { kind: "remote", url: "https://cdn.example/geosite.dat", refreshEverySeconds: 0, paused: false }
    assert.equal(RuleListInput.safeParse({ name: "YT", origin: { ...origin, selection: { kind: "geoTags", tags: ["youtube"] } } }).success, true)
    assert.equal(RuleListInput.safeParse({ name: "YT", origin }).success, true)
    assert.equal(RuleListInput.safeParse({ name: "YT", origin: { kind: "manual", text: "a.example", selection: null } }).success, false)
  })
  test("an inspection is one list's counts or a bundle's tags", () => {
    assert.deepEqual(RuleListInspection.parse({ format: "single", entries: { domains: 3, ips: 1, skipped: 0 } }), { format: "single", entries: { domains: 3, ips: 1, skipped: 0 } })
    assert.deepEqual(RuleListInspection.parse({ format: "geoip" }), { format: "geoip", tags: [] }, "an empty bundle's tags are left out")
    assert.equal(RuleListInspection.safeParse({ format: "geosite", tags: SITE.tags }).success, true)
    assert.equal(RuleListInspection.safeParse({ format: "single", tags: [] }).success, false)
  })
  test("a refusal over tags says which, and a missing tag names each", () => {
    assert.equal(refusalWords({ reason: "missingTag", detail: "netflix, youtube", message: "…" }), "Not in the bundle: netflix, youtube")
    assert.equal(refusalWords({ reason: "missingTag", detail: null, message: "…" }), REFUSAL_WORDS.missingTag)
    assert.equal(refusalWords({ reason: "selectionRequired", detail: null, message: "…" }), "Pick tags from this bundle")
  })
})
