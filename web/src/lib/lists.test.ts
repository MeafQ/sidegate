import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import {
  entryKind, entryText, fitName, freeName, kindWords, listTrouble, listsAttention, looksLikeAddress, looksLikeDestination, nameTooLong, pickable, profileDefault, profileRules, refConflict, refCounts,
  refKindCount, refLabel, refLoaded, refMeta, refTrouble, refUses, usesByRoute,
} from "./lists.ts"
import { inlineBytes, parseEntry, splitEntries } from "../../shared/route-entry.ts"
import { MAX_INLINE_BYTES, MAX_NAME_LENGTH, type FeedView, type ListId, type MatchSourceView, type RouteView, type SliceRef } from "./schema.ts"

const read = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../tests/wire/${name}.json`, import.meta.url), "utf8")) as T
const bundle = read<FeedView>("MatchSourceView.bundle")
const profile = read<FeedView>("MatchSourceView.profile")
const single = read<FeedView>("MatchSourceView.single")
const ads = read<MatchSourceView>("MatchSourceView.ads")
const route = read<RouteView>("RouteView.sr-split")
const lists: MatchSourceView[] = [bundle, profile, single, ads]
const ref = (source: string, slice: string): SliceRef => ({ source: source as ListId, slice })

describe("a ref", () => {
  test("is named by its list, a tag after a bundle's name, and a profile's list in words", () => {
    assert.equal(refLabel(ref("ads", ""), lists), "ads")
    assert.equal(refLabel(ref("bundle", "netflix"), lists), "geosite.dat:netflix")
    assert.equal(refLabel(ref("profile", "block:domains"), lists), "Roscom:Block sites")
    assert.equal(refLabel(ref("profile", "proxy:ips"), lists), "Roscom:Proxy IPs")
    assert.equal(refLabel(ref("nowhere", ""), lists), "Removed ruleset")
  })

  test("counts what its slice holds, and nothing before it is loaded", () => {
    assert.deepEqual(refCounts(ref("profile", "proxy:ips"), lists), { domains: 0, ips: 1 })
    assert.deepEqual(refCounts(ref("bundle", "netflix"), lists), { domains: 1, ips: 0 })
    assert.equal(refCounts(ref("bundle", "gone"), lists), null, "a tag no save loaded yet")
    assert.equal(refLoaded(ref("bundle", "gone"), lists), false)
    assert.equal(refMeta(ref("profile", "block:domains"), lists), "Profile · 2")
    assert.equal(refMeta(ref("ads", ""), lists), "Manual · 1")
    assert.equal(refMeta(ref("single", ""), lists), "Feed · 1 + 1 range")
    assert.equal(refKindCount(ref("profile", "block:domains"), lists), "Profile · 2 domains")
    assert.equal(refKindCount(ref("ads", ""), lists), "Manual ruleset · 1 domain")
    assert.equal(refKindCount(ref("single", ""), lists), "Feed · 1 domain, 1 IP range")
  })

  test("says a frozen tag or profile bucket at warn while cached, a gone list at bad, and leaves feed fetch failures to Rulesets", () => {
    assert.deepEqual(refTrouble(ref("bundle", "youtube"), lists), { tone: "warn", words: "Removed from ruleset", reason: "Removed from bundle", meta: "Removed · 1 domain cached", count: "1 domain" })
    assert.deepEqual(refTrouble(ref("profile", "proxy:ips"), lists), { tone: "warn", words: "Removed from ruleset", reason: "Removed from profile", meta: "Removed · 1 IP range cached", count: "1 IP range" })
    assert.equal(refTrouble(ref("profile", "block:domains"), lists), null, "feed refresh failure belongs to Rulesets, not route chips")
    assert.deepEqual(refTrouble(ref("nowhere", ""), lists), { tone: "bad", words: "Removed", reason: "Ruleset removed", meta: "Removed", count: null })
    assert.equal(refTrouble(ref("bundle", "netflix"), lists), null)
  })

  test("can't join a route twice, and two lists of one profile can", () => {
    assert.equal(refConflict(ref("bundle", "netflix"), [ref("bundle", "netflix")]), "inRoute")
    assert.equal(refConflict(ref("profile", "proxy:ips"), [ref("profile", "proxy:domains")]), null)
  })

  test("a profile offers its lists, sites before IPs, and becomes a rule a list that holds entries upstream, Block and Direct taken", () => {
    const both: FeedView = { ...profile, holds: { ...profile.holds, order: ["direct", "block", "proxy"] } as FeedView["holds"], slices: [
      { slice: "proxy:ips", domains: 0, ips: 4, skipped: { ipv6: 0, pattern: 0, invalid: 0 }, updatedAt: "2026-11-04T12:00:00Z", failure: null },
      { slice: "direct:domains", domains: 3, ips: 0, skipped: { ipv6: 0, pattern: 0, invalid: 0 }, updatedAt: "2026-11-04T12:00:00Z", failure: null },
      { slice: "block:domains", domains: 0, ips: 0, skipped: { ipv6: 0, pattern: 0, invalid: 0 }, updatedAt: "2026-11-04T12:00:00Z", failure: null },
      { slice: "direct:ips", domains: 0, ips: 2, skipped: { ipv6: 0, pattern: 0, invalid: 0 }, updatedAt: "2026-11-04T12:00:00Z", failure: null },
    ] }
    assert.deepEqual(pickable(both).map((r) => r.slice), ["direct:domains", "block:domains", "direct:ips", "proxy:ips"])
    assert.deepEqual(profileRules(both).map((r) => [r.refs[0]?.slice, r.exit]), [["direct:domains", { kind: "direct" }], ["direct:ips", { kind: "direct" }], ["proxy:ips", null]])
    assert.deepEqual(profileRules(profile).map((r) => [r.refs[0]?.slice, r.exit]), [["block:domains", { kind: "block" }]], "a list removed upstream makes no rule")
    assert.deepEqual(pickable(ads).map((r) => r.slice), [""])
  })

  test("a profile's Everything else starts as its default, Block and Direct taken, a proxy's Exit the owner's to pick", () => {
    const withDefault = (defaultExit: "block" | "direct" | "proxy"): FeedView => ({ ...profile, holds: { ...profile.holds, defaultExit } as FeedView["holds"] })
    assert.equal(profileDefault(profile), null, "a proxy default waits for the owner's pick, as Direct would send it out the WAN")
    assert.deepEqual(profileDefault(withDefault("block")), { kind: "block" })
    assert.deepEqual(profileDefault(withDefault("direct")), { kind: "direct" })
    assert.deepEqual(profileDefault(bundle), { kind: "direct" }, "a list that is no profile names no default")
  })

  test("a tag its bundle dropped, or a list its profile dropped, is offered no more", () => {
    assert.deepEqual(pickable(bundle).map((r) => r.slice), ["gone", "netflix"], "youtube, removed from the bundle, is left out")
    assert.deepEqual(pickable(profile).map((r) => r.slice), ["block:domains"], "proxy:ips, removed from the profile, is left out")
  })
})

describe("an entry of a rule's own", () => {
  test("is shown without the core's prefix or a single address's /32, and named by what it is", () => {
    assert.equal(entryText("domain:custom.com"), "custom.com")
    assert.equal(entryText("203.0.113.7/32"), "203.0.113.7")
    assert.deepEqual(["domain:a.example", "full:a.example", "203.0.113.7/32", "203.0.113.0/24"].map(entryKind), ["Domain", "Exact domain", "IP", "IP range"])
  })

  test("is read as typed as the daemon reads it, a range overlapping unroutable space private", () => {
    for (const ok of ["example.com", "domain:example.com", "full:a.example", "||ads.example^", "DOMAIN-SUFFIX,x.example", "203.0.113.7", "198.51.100.0/24"]) assert.notEqual(parseEntry(ok).kind, "fault", ok)
    for (const [bad, fault] of [["10.0.0.1", "private"], ["192.168.0.0/16", "private"], ["0.0.0.0/0", "private"], ["2001:db8::1", "ipv6"], ["not an entry", "invalid"], ["localhost", "invalid"]] as const) {
      const typed = parseEntry(bad)
      assert.equal(typed.kind === "fault" && typed.fault, fault, bad)
    }
  })

  test("a paste splits on lines, commas and spaces, each once", () => {
    assert.deepEqual(splitEntries("a.example\nb.example, c.example  a.example"), ["a.example", "b.example", "c.example"])
    assert.deepEqual(splitEntries("DOMAIN,a.example,Proxy\nHOST-SUFFIX, .example, b.example IP-CIDR,203.0.113.7/24,no-resolve;*.example.com"),
      ["DOMAIN,a.example,Proxy", "HOST-SUFFIX, .example", "b.example", "IP-CIDR,203.0.113.7/24,no-resolve", "*.example.com"])
    assert.deepEqual(splitEntries("foo.test,DOMAIN,x.example,HOST,y.example"), ["foo.test", "DOMAIN,x.example", "HOST,y.example"])
  })

  test("uses the daemon's canonical entry and faults", () => {
    for (const [raw, at] of [
      [" DOMAIN , X.Example ,Proxy", "full:x.example"], ["HOST,x.example", "full:x.example"], ["full:X.example", "full:x.example"],
      ["HOST-SUFFIX,.lan", "domain:lan"], ["DOMAIN-SUFFIX,.Example", "domain:example"], ["domain:lan", "domain:lan"], ["+.lan", "domain:lan"],
      ["*.Example.com", "domain:example.com"], [".a.b", "domain:a.b"], ["||a.b^", "domain:a.b"], ["||a.b", "domain:a.b"],
      ["203.0.113.7/24", "203.0.113.0/24"], ["ip-cidr,203.0.113.7/24,proxy", "203.0.113.0/24"], ["198.20.0.1", "198.20.0.1/32"],
      ["Пример.РФ", "domain:xn--e1afmkfd.xn--p1ai"], ["DOMAIN,bücher.example", "full:xn--bcher-kva.example"], ["+.рф", "domain:xn--p1ai"], ["||пример.рф^", "domain:xn--e1afmkfd.xn--p1ai"],
      ["İ.example", "domain:xn--i-9bb.example"], ["*.İ.EXAMPLE", "domain:xn--i-9bb.example"], ["Full:İ.example", "full:xn--i-9bb.example"], ["Xn--I-9BB.example", "domain:xn--i-9bb.example"],
      ["example.ΟΔΟΣ", "domain:example.xn--pxavbq"], ["ẞ.example", "domain:xn--zca.example"], ["例え。jp", "domain:xn--r8jz45g.jp"],
    ]) assert.deepEqual(parseEntry(raw), { kind: at.includes("/") ? "ipv4" : "domain", at }, raw)
    for (const raw of ["full:lan", "*.lan", "domain:x.123", "01.2.3.4", "x.y.", "a_b.test", "-a.test", "a-.test", "a.123", "ip-cidr,x.test",
      "203.0.113.7/08", "1.2.3.4/33", "a.b\nc.d", "||a.b^$dns", "||a.b^^", "domain:1.2.3.4", "a".repeat(64) + ".com",
      "-пример.рф", "пример.рф.", "при мер.рф", "при/мер.рф", "пример@x.рф", "пример.рф:443", "１.2.3.4"]) {
      assert.deepEqual(parseEntry(raw), { kind: "fault", fault: "invalid" }, raw)
    }
    for (const raw of ["198.18.0.1", "198.18.0.0/15", "198.16.0.0/14", "192.0.0.0/8", "8.8.8.8/0", "100.64.0.1", "IP-CIDR,198.19.255.255"]) {
      assert.deepEqual(parseEntry(raw), { kind: "fault", fault: "private" }, raw)
    }
    for (const raw of ["ip-cidr6,anything", "::ffff:1.2.3.4", "2001:db8::/32"]) assert.deepEqual(parseEntry(raw), { kind: "fault", fault: "ipv6" })
  })

  test("counts submitted and canonical bytes with a delimiter after every entry", () => {
    assert.equal(inlineBytes(["ab", "c"]), 5)
    assert.equal(inlineBytes(["é"]), 3)
    const raw = Array.from({ length: 64 }, (_, i) => String(i).padStart(52, "x") + ".example")
    assert.equal(inlineBytes(raw), 3904)
    assert.equal(inlineBytes(raw.map((e) => "domain:" + e)), 4352)
    assert.equal(inlineBytes(["a".repeat(MAX_INLINE_BYTES - 1)]), MAX_INLINE_BYTES)
  })

  test("a search is a destination when it is one domain or address", () => {
    for (const q of ["youtube.com", "oisd.nl", "example.md", "archive.zip", "198.51.100.5", "2001:db8::1", "Пример.рф", "пример.рф.", "例え。jp", "例え。jp。"]) assert.equal(looksLikeDestination(q), true, q)
    for (const q of ["youtube", "例え", "例え。", "work tools", ""]) assert.equal(looksLikeDestination(q), false, q)
  })

  test("a search for a ruleset's file name is words, whatever the case of its extension", () => {
    for (const q of ["geosite.dat", "geoip.dat", "ads.txt", "rules.json", "block.list", "custom.yaml", "GEOSITE.DAT", "ru.geoip.", "geosite。dat"]) assert.equal(looksLikeDestination(q), false, q)
  })

  test("an address is an IPv4 or IPv6 one, a domain none", () => {
    for (const q of ["198.51.100.5", "2001:db8::1", " 10.0.0.1 "]) assert.equal(looksLikeAddress(q), true, q)
    for (const q of ["oisd.nl", "youtube.com", "geosite.dat"]) assert.equal(looksLikeAddress(q), false, q)
  })
})

describe("a list", () => {
  test("names its kind", () => {
    assert.equal(kindWords(bundle), "Feed · bundle")
    assert.equal(kindWords(profile), "Feed · profile")
    assert.equal(kindWords(ads), "Manual")
  })

  test("reports only fetch failures and empty lists on Rulesets, leaving frozen slices to Routes", () => {
    assert.equal(listTrouble(bundle), null)
    assert.deepEqual(listTrouble(profile), { kind: "failing", tone: "warn", words: "Missing tag: geosite:twitch-ads" })
    assert.equal(listTrouble(single), null)
    assert.deepEqual(listsAttention(lists), { count: 1, tone: "warn" })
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
