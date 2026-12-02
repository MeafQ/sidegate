import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import {
  entryKind, entryText, fitName, freeName, freshness, holdsWords, inlineBytes, kindWords, listTrouble, listsAttention, looksLikeDestination, nameTooLong, pickable, profileRules, refConflict, refCounts,
  refLabel, refLoaded, refMeta, refTrouble, refUses, splitEntries, typedEntry, usesByRoute,
} from "./lists.ts"
import { MAX_NAME_LENGTH, type FeedView, type ListId, type MatchSourceView, type RouteView, type SliceRef } from "./schema.ts"

const read = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../tests/wire/${name}.json`, import.meta.url), "utf8")) as T
const bundle = read<FeedView>("MatchSourceView.bundle")
const profile = read<FeedView>("MatchSourceView.profile")
const single = read<FeedView>("MatchSourceView.single")
const ads = read<MatchSourceView>("MatchSourceView.ads")
const route = read<RouteView>("RouteView.sr-split")
const lists: MatchSourceView[] = [bundle, profile, single, ads]
const ref = (source: string, slice: string): SliceRef => ({ source: source as ListId, slice })

describe("a ref", () => {
  test("is named by its list, a tag after a bundle's name, and a profile's action or cell in words", () => {
    assert.equal(refLabel(ref("ads", ""), lists), "ads")
    assert.equal(refLabel(ref("bundle", "netflix"), lists), "geosite.dat:netflix")
    assert.equal(refLabel(ref("profile", "proxy"), lists), "Roscom:Proxy")
    assert.equal(refLabel(ref("profile", "block:domains"), lists), "Roscom:Block sites")
    assert.equal(refLabel(ref("profile", "proxy:ips"), lists), "Roscom:Proxy IPs")
    assert.equal(refLabel(ref("nowhere", ""), lists), "Removed list")
  })

  test("counts what its slices hold, a profile's action its cells together, and nothing before it is loaded", () => {
    assert.deepEqual(refCounts(ref("profile", "proxy"), lists), { domains: 0, ips: 1 })
    assert.deepEqual(refCounts(ref("bundle", "netflix"), lists), { domains: 1, ips: 0 })
    assert.equal(refCounts(ref("bundle", "gone"), lists), null, "a tag no save loaded yet")
    assert.equal(refLoaded(ref("bundle", "gone"), lists), false)
    assert.equal(refMeta(ref("profile", "block"), lists), "Profile · 2")
    assert.equal(refMeta(ref("ads", ""), lists), "List · 1")
    assert.equal(refMeta(ref("single", ""), lists), "Feed · 1 + 1 range")
  })

  test("says a missing tag, a cell gone upstream, a failing feed and a gone list", () => {
    assert.deepEqual(refTrouble(ref("bundle", "youtube"), lists), { tone: "bad", words: "Missing" })
    assert.deepEqual(refTrouble(ref("profile", "proxy:ips"), lists), { tone: "bad", words: "Removed upstream" })
    assert.deepEqual(refTrouble(ref("profile", "block:domains"), lists), { tone: "warn", words: "Missing tag: geosite:twitch-ads" })
    assert.deepEqual(refTrouble(ref("nowhere", ""), lists), { tone: "bad", words: "Gone" })
    assert.equal(refTrouble(ref("bundle", "netflix"), lists), null)
  })

  test("can't join a route twice, nor a profile's action beside one of its own cells", () => {
    assert.equal(refConflict(ref("bundle", "netflix"), [ref("bundle", "netflix")]), "inRoute")
    assert.equal(refConflict(ref("profile", "proxy:ips"), [ref("profile", "proxy")]), "actionAndCell")
    assert.equal(refConflict(ref("profile", "proxy"), [ref("profile", "proxy:ips")]), "actionAndCell")
    assert.equal(refConflict(ref("profile", "block"), [ref("profile", "proxy:ips")]), null)
  })

  test("a profile offers its actions in its order, then its cells, and becomes a rule each, Block and Direct taken", () => {
    assert.deepEqual(pickable(profile).map((r) => r.slice), ["block", "proxy", "block:domains", "proxy:ips"])
    assert.deepEqual(profileRules(profile).map((r) => [r.refs[0]?.slice, r.exit]), [["block", { kind: "block" }], ["proxy", null]])
    assert.deepEqual(pickable(ads).map((r) => r.slice), [""])
  })
})

describe("an entry of a rule's own", () => {
  test("is shown without the core's prefix or a single address's /32, and named by what it is", () => {
    assert.equal(entryText("domain:custom.com"), "custom.com")
    assert.equal(entryText("203.0.113.7/32"), "203.0.113.7")
    assert.deepEqual(["domain:a.example", "full:a.example", "203.0.113.7/32", "203.0.113.0/24"].map(entryKind), ["Domain", "Exact domain", "IP", "IP range"])
  })

  test("is read as typed as the daemon reads it, a range overlapping unroutable space private", () => {
    for (const ok of ["example.com", "domain:example.com", "full:a.example", "||ads.example^", "DOMAIN-SUFFIX,x.example", "203.0.113.7", "198.51.100.0/24"]) assert.notEqual(typedEntry(ok).kind, "fault", ok)
    for (const [bad, fault] of [["10.0.0.1", "private"], ["192.168.0.0/16", "private"], ["0.0.0.0/0", "private"], ["2001:db8::1", "ipv6"], ["not an entry", "invalid"], ["localhost", "invalid"]] as const) {
      const typed = typedEntry(bad)
      assert.equal(typed.kind === "fault" && typed.fault, fault, bad)
    }
  })

  test("a paste splits on lines, commas and spaces, each once", () => {
    assert.deepEqual(splitEntries("a.example\nb.example, c.example  a.example"), ["a.example", "b.example", "c.example"])
    assert.equal(inlineBytes(["ab", "c"]), 4)
  })

  test("a search is a destination when it is one domain or address", () => {
    for (const q of ["youtube.com", "198.51.100.5", "2001:db8::1"]) assert.equal(looksLikeDestination(q), true, q)
    for (const q of ["youtube", "work tools", ""]) assert.equal(looksLikeDestination(q), false, q)
  })
})

describe("a list", () => {
  test("names its kind and what it holds", () => {
    assert.equal(kindWords(bundle), "Feed · bundle")
    assert.equal(kindWords(profile), "Feed · profile")
    assert.equal(kindWords(ads), "Manual")
    assert.equal(holdsWords(bundle), "3 tags · 3 loaded")
    assert.equal(holdsWords(profile), "2 cells · Block, Proxy")
    assert.equal(holdsWords(single), "1 + 1 range")
  })

  test("says its worst trouble, a missing tag before a failing read", () => {
    assert.equal(listTrouble(bundle)?.words, "Missing tag: youtube")
    assert.equal(listTrouble(profile)?.words, "Removed upstream: proxy:ips")
    assert.equal(listTrouble(single), null)
    assert.deepEqual(listsAttention(lists), { count: 2, tone: "bad" })
  })

  test("says its freshness", () => {
    const now = Date.parse("2026-11-04T13:00:00Z")
    assert.equal(freshness(single, now), "Refreshed 2h ago")
    assert.equal(freshness({ ...single, paused: true }, now), "Auto-refresh off · Refreshed 2h ago")
    assert.equal(freshness(ads, now), "Edited 1h ago")
  })

  test("is used by each route once, by its rules' numbers", () => {
    assert.deepEqual(usesByRoute(ads.usedBy, [route]).map((u) => [u.route.name, u.rules]), [["split", [3]]])
    assert.deepEqual(refUses(ref("ads", ""), [route]).map((u) => u.rules), [[3]])
  })

  test("caps route and ruleset names to MAX_NAME_LENGTH", () => {
    const exact = "a".repeat(MAX_NAME_LENGTH)
    assert.equal(nameTooLong(exact), false)
    assert.equal(nameTooLong(`${exact}b`), true)
    assert.equal(fitName(`  ${exact}bbb  `), exact)
    assert.equal([...freeName(`${exact}bbb`, [exact])].length <= MAX_NAME_LENGTH, true)
    assert.equal(freeName(exact, [exact]), `${"a".repeat(MAX_NAME_LENGTH - 2)} 2`)
  })
})
