import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { filterTags, keptTags, pickedEntries, shownFit, suggestedName, tagKeys, tagSummary, toggled, withShown } from "./rule-tags.ts"
import { MAX_SELECTED_TAGS, RuleListInput, RuleListView, RuleSourceInspection, type RuleListBundle } from "./schema.ts"
import { refusalWords, REFUSAL_WORDS } from "./troubles.ts"

const tag = (name: string, domains = 0, ips = 0, skipped = 0) => ({ name, domains, ips, skipped })
const SITE: RuleListBundle = { kind: "inspection", format: "geosite", tags: [tag("google", 900), tag("netflix", 120, 0, 3), tag("youtube", 401)] }
const many = (n: number) => Array.from({ length: n }, (_, i) => tag(`t${String(i).padStart(3, "0")}`, 1))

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
    assert.equal(shownFit([], many(100)), false, "a hundred shown never fit, so Select all doesn't offer to cut them")
    assert.equal(shownFit(["t000"], many(MAX_SELECTED_TAGS)), true, "one picked already among them")
    assert.equal(shownFit(["other"], many(MAX_SELECTED_TAGS)), false)
  })
  test("keeps of a fresh read only the picks its bundle holds, none of one list, and the same picks when it holds them all", () => {
    const picked = ["youtube", "netflix"]
    assert.equal(keptTags(picked, SITE), picked, "the same picks, so no edit")
    assert.deepEqual(keptTags(picked, { kind: "inspection", format: "geosite", tags: [tag("netflix", 120)] }), ["netflix"])
    assert.deepEqual(keptTags(["youtube"], { kind: "inspection", format: "geosite", tags: [tag("YouTube", 1)] }), ["youtube"], "by the tag's key")
    assert.deepEqual(keptTags(picked, { kind: "inspection", format: "single", entries: { domains: 3, ips: 0, skipped: 0 } }), [])
  })
  test("filters by any part of the name in any casing", () => {
    assert.deepEqual(filterTags(SITE.tags, " TUB ").map((t) => t.name), ["youtube"])
    assert.equal(filterTags(SITE.tags, "").length, 3)
  })
  test("adds up what the picked tags hold, by the bundle's kind", () => {
    assert.equal(pickedEntries(SITE, ["youtube", "netflix"]), 521)
    assert.equal(pickedEntries({ kind: "inspection", format: "geoip", tags: [tag("cn", 9, 7000)] }, ["cn"]), 7000)
  })
  test("sends tags sorted, in lower case and once each", () => {
    assert.deepEqual(tagKeys(["youtube", "Netflix", "netflix"]), ["netflix", "youtube"])
  })
  test("suggests a name of the first tag and how many more", () => {
    assert.deepEqual([suggestedName([]), suggestedName(["youtube"]), suggestedName(["youtube", "netflix", "google"])], ["", "Youtube", "Youtube +2"])
  })
  test("names its tags while they fit under a list's name, and counts them past that", () => {
    assert.equal(tagSummary(["netflix", "youtube"]), "netflix, youtube")
    assert.equal(tagSummary(["category-ads-all", "category-porn", "google"]), "3 tags")
  })
})

describe("the wire of a bundle", () => {
  const view = {
    id: "yt", revision: 1, name: "YouTube", domainCount: 401, ipCount: 0, skipped: 0, usedBy: [],
    origin: { kind: "from", sourceId: "bundle", pick: { kind: "tags", tags: ["youtube"] } },
    state: { updatedAt: null, addedAt: null, failureCode: "missing_tag", missingTags: ["youtube"], removedUpstream: false },
  }
  test("a list picks 1 to 64 tags of its bundle", () => {
    assert.equal(RuleListView.safeParse(view).success, true)
    assert.equal(RuleListView.safeParse({ ...view, origin: { ...view.origin, pick: { kind: "tags", tags: [] } } }).success, false)
    assert.equal(RuleListView.safeParse({ ...view, origin: { ...view.origin, pick: { kind: "tags", tags: many(65).map((t) => t.name) } } }).success, false)
    assert.equal(RuleListView.safeParse({ ...view, state: undefined }).success, false, "a view always says its state")
  })
  test("a write picks of a source, and pasted text never does", () => {
    const origin = { kind: "from", sourceId: "bundle", pick: { kind: "tags", tags: ["youtube"] } }
    assert.equal(RuleListInput.safeParse({ name: "YT", origin }).success, true)
    assert.equal(RuleListInput.safeParse({ name: "YT", origin: { kind: "manual", text: "a.example", pick: null } }).success, false)
  })
  test("an inspection is a stored source's name, one list's counts or a bundle's tags", () => {
    assert.deepEqual(RuleSourceInspection.parse({ kind: "inspection", format: "geoip" }), { kind: "inspection", format: "geoip", tags: [] }, "an empty bundle's tags are left out")
    assert.equal(RuleSourceInspection.safeParse({ kind: "inspection", format: "single", tags: [] }).success, false)
    assert.equal(RuleSourceInspection.safeParse({ kind: "existing", existingSourceId: "s", name: "Ads", holds: { kind: "single" } }).success, true)
  })
  test("a refusal over tags says which, and a URL another source reads names it", () => {
    assert.equal(refusalWords({ reason: "missingTag", detail: "netflix, youtube", message: "…" }), "Not in the bundle: netflix, youtube")
    assert.equal(refusalWords({ reason: "missingTag", detail: null, message: "…" }), REFUSAL_WORDS.missingTag)
    assert.equal(refusalWords({ reason: "duplicateUrl", detail: null, message: "…", existing: { name: "Ads" } }), "Already added as Ads")
    assert.equal(refusalWords({ reason: "duplicateUrl", detail: null, message: "…" }), REFUSAL_WORDS.duplicateUrl)
  })
})
