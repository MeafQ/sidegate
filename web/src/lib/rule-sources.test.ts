import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import { addressParts, bucketOrder, deleteTakes, entriesOf, isNew, listTrouble, listsOf, maskedUrl, qualifiedName, rolledUp, ruleTrouble, shortName, subscriptionHosts, urlName } from "./rule-sources.ts"
import { listsTrouble } from "./troubles.ts"
import { RuleListView, RuleSourceView, type ProfileBucket } from "./schema.ts"

const wire = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../tests/wire/${name}.json`, import.meta.url), "utf8"))
const SINGLE = RuleSourceView.parse(wire("RuleSourceView.single"))
const BUNDLE = RuleSourceView.parse(wire("RuleSourceView.bundle"))
const PROFILE = RuleSourceView.parse({ ...(wire("RuleSourceView.profile") as object), name: "RoscomVPN" })
const MANUAL = RuleListView.parse(wire("RuleListView.ads"))
const WHOLE = RuleListView.parse(wire("RuleListView.whole"))
const TAGS = RuleListView.parse(wire("RuleListView.tags"))
const BUCKET = RuleListView.parse(wire("RuleListView.bucket"))
const healthy = { updatedAt: "2026-11-04T12:00:00Z", addedAt: null, failureCode: null, missingTags: [], removedUpstream: false }
const ofProfile = (id: string, name: string, bucket: ProfileBucket, rest: Partial<RuleListView> = {}): RuleListView =>
  ({ ...BUCKET, id: id as RuleListView["id"], name, origin: { kind: "from", sourceId: PROFILE.id, pick: { kind: "bucket", bucket } }, state: healthy, ...rest })

describe("Rule lists' entries", () => {
  test("are pasted lists, single URLs by their list and bundles and profiles by their source, all by name", () => {
    const entries = entriesOf([SINGLE, BUNDLE, PROFILE], [MANUAL, WHOLE, TAGS, ofProfile("p1", "RoscomVPN · Block sites", "BlockSites")])
    assert.deepEqual(entries.map((e) => [e.kind, e.kind === "group" ? e.source.name : e.list.name]), [["manual", "ads"], ["single", "Ads"], ["group", "geosite.dat"], ["group", "RoscomVPN"]])
  })
  test("hold a bundle or profile with no list left, for lists yet to come", () => {
    assert.deepEqual(entriesOf([BUNDLE], []).map((e) => e.kind), ["group"])
  })
  test("list a profile's lists in the order its buckets match: every Sites by its actions, then every Ip", () => {
    assert.deepEqual(bucketOrder(["block", "proxy", "direct"]), ["BlockSites", "ProxySites", "DirectSites", "BlockIp", "ProxyIp", "DirectIp"])
    assert.deepEqual(bucketOrder([]), bucketOrder(["block", "proxy", "direct"]), "a profile that says no order matches block, proxy, direct")
    const lists = [ofProfile("a", "RoscomVPN · Direct IPs", "DirectIp"), ofProfile("b", "RoscomVPN · Proxy sites", "ProxySites"), ofProfile("c", "RoscomVPN · Block sites", "BlockSites")]
    assert.deepEqual(listsOf(PROFILE, lists).map((l) => l.id), ["c", "b", "a"])
  })
})

describe("a list's name beside its source", () => {
  test("drops its profile's name under the profile's header, and keeps a name the owner gave it", () => {
    assert.equal(shortName(ofProfile("a", "RoscomVPN · Proxy sites", "ProxySites"), PROFILE), "Proxy sites")
    assert.equal(shortName(ofProfile("a", "Work sites", "ProxySites"), PROFILE), "Work sites")
    assert.equal(shortName(TAGS, BUNDLE), "Streaming", "a bundle's lists are named by the owner")
  })
  test("is led by the profile's name where the profile isn't beside it", () => {
    assert.equal(qualifiedName(ofProfile("a", "RoscomVPN · Proxy sites", "ProxySites"), PROFILE), "RoscomVPN · Proxy sites")
    assert.equal(qualifiedName(ofProfile("a", "Work sites", "ProxySites"), PROFILE), "RoscomVPN · Work sites")
    assert.equal(qualifiedName(TAGS, BUNDLE), "Streaming")
  })
})

describe("a list's trouble", () => {
  test("is its bucket gone, a bundle lacking all or some of its tags, nothing in it, or its source failing, worst first", () => {
    assert.equal(listTrouble(BUCKET, PROFILE)?.kind, "removed")
    assert.deepEqual(listTrouble(TAGS, BUNDLE), { kind: "missing", tone: "warn", tags: ["youtube"], words: "Missing tag: youtube" })
    assert.equal(listTrouble({ ...TAGS, state: { ...healthy, missingTags: ["netflix", "youtube"] } }, BUNDLE)?.words, "All tags missing")
    assert.equal(listTrouble({ ...WHOLE, domainCount: 0, ipCount: 0 }, SINGLE)?.kind, "empty")
    assert.equal(listTrouble(ofProfile("a", "R · P", "ProxySites"), PROFILE)?.kind, "failing", "the profile's last read failed")
    assert.equal(listTrouble(WHOLE, SINGLE), null)
  })
  test("rolls up to its header", () => {
    assert.equal(rolledUp([WHOLE, BUCKET])?.words, "Removed upstream")
    assert.equal(rolledUp([WHOLE]), null)
  })
  test("is no trouble from a paused source's failing read while it has what it cached", () => {
    const paused = { ...PROFILE, paused: true }
    assert.equal(listTrouble(ofProfile("a", "R · P", "ProxySites"), paused), null)
    assert.equal(listTrouble(ofProfile("a", "R · P", "ProxySites"), { ...paused, fetch: { ...paused.fetch, updatedAt: null } })?.kind, "failing", "nothing cached, so the failure stays")
  })
  test("is new for a week after a profile added it, while no rule matches it", () => {
    const added = ofProfile("a", "R · P", "ProxySites", { state: { ...healthy, addedAt: "2026-11-04T12:00:00Z" } })
    assert.equal(isNew(added, Date.parse("2026-11-05T12:00:00Z")), true)
    assert.equal(isNew(added, Date.parse("2026-11-12T12:00:00Z")), false)
    assert.equal(isNew({ ...added, usedBy: [{ kind: "split", split: "s" as never, rule: null }] }, Date.parse("2026-11-05T12:00:00Z")), false)
  })
})

describe("Rule lists' trouble in the sidebar", () => {
  const sidebar = (sources: RuleSourceView[], lists: RuleListView[]) => listsTrouble(sources, lists).map((t) => [t.tone, t.words])
  test("is nothing while every list and source is well", () => {
    assert.deepEqual(sidebar([SINGLE], [WHOLE]), [])
  })
  test("is a failing source's refresh, with no list picked of it too", () => {
    assert.deepEqual(sidebar([PROFILE], []), [["warn", "Refresh failing"]])
  })
  test("is the worst trouble, red before amber, a list's own before a failing refresh at one tone", () => {
    assert.deepEqual(sidebar([SINGLE, BUNDLE], [TAGS]), [["warn", "Missing tag: youtube"]])
    assert.deepEqual(sidebar([PROFILE, BUNDLE], [TAGS, ofProfile("a", "R · P", "ProxySites")]), [["warn", "Missing tag: youtube"]], "Missing tag before Refresh failing")
    assert.deepEqual(sidebar([PROFILE, BUNDLE], [TAGS, BUCKET]), [["bad", "Removed upstream"]], "red before amber")
    assert.deepEqual(sidebar([SINGLE], [{ ...WHOLE, domainCount: 0, ipCount: 0 }]), [["bad", "No entries"]])
  })
})

describe("a split route's rule's mark of its list", () => {
  test("is nothing for a failing source's list that still matches what it cached", () => {
    assert.equal(ruleTrouble(ofProfile("a", "R · P", "ProxySites"), PROFILE), null)
  })
  test("is List unavailable for a failing source's list that never loaded", () => {
    const never = { ...PROFILE, fetch: { ...PROFILE.fetch, updatedAt: null } }
    assert.deepEqual(ruleTrouble(ofProfile("a", "R · P", "ProxySites", { domainCount: 0, ipCount: 0 }), never), { kind: "unavailable", tone: "bad", words: "List unavailable" })
  })
  test("keeps a list's own trouble", () => {
    assert.equal(ruleTrouble(BUCKET, PROFILE)?.kind, "removed")
    assert.equal(ruleTrouble(TAGS, BUNDLE)?.kind, "missing")
  })
})

describe("a source's address", () => {
  test("splits its folders from its file, and says what it hides after a path or a host alone", () => {
    assert.deepEqual(addressParts(SINGLE), { dir: "raw.githubusercontent.com/org/repo/main", file: "/ads.txt" })
    assert.deepEqual(addressParts(BUNDLE), { dir: "cdn.example", file: "/geosite.dat?•••" })
    assert.deepEqual(addressParts(PROFILE), { dir: "sub.provider.example", file: "/•••" })
    assert.equal(maskedUrl(BUNDLE), "https://cdn.example/geosite.dat?•••")
    assert.equal(maskedUrl(PROFILE), "https://sub.provider.example/•••")
  })
})

describe("a list's delete", () => {
  test("takes a single URL's source, and a bundle's on its last list, and no other", () => {
    assert.equal(deleteTakes(WHOLE, [SINGLE], [WHOLE])?.id, SINGLE.id)
    assert.equal(deleteTakes(TAGS, [BUNDLE], [TAGS])?.id, BUNDLE.id)
    assert.equal(deleteTakes(TAGS, [BUNDLE], [TAGS, { ...TAGS, id: "other" as RuleListView["id"] }]), null)
    assert.equal(deleteTakes(MANUAL, [SINGLE], [MANUAL]), null)
  })
})

describe("a URL's suggested name", () => {
  const hosts = subscriptionHosts([{ origin: { kind: "remote", host: "[Aurora.example]" } as never }, { origin: { kind: "manual" } }])
  test("is its file, decoded, or its host", () => {
    assert.equal(urlName("https://cdn.example/v2fly/geosite.dat", hosts), "geosite.dat")
    assert.equal(urlName("https://lists.example/a/Roscom%20VPN.json?x=1", hosts), "Roscom VPN.json")
    assert.equal(urlName("https://lists.example/", hosts), "lists.example")
    assert.equal(urlName("not a url", hosts), "")
  })
  test("on a VPN subscription's host is its host alone, never its path, which may be the subscription's token", () => {
    assert.equal(urlName("https://aurora.example/private-path-token", hosts), "aurora.example")
    assert.equal(urlName("https://AURORA.example./sub/private-path-token.dat", hosts), "aurora.example.")
    const v6Hosts = subscriptionHosts([{ origin: { kind: "remote", host: "[::ffff:8.8.8.8]" } as never }, { origin: { kind: "remote", host: "[2001:db8:0:0::1]" } as never }])
    assert.equal(urlName("https://[::ffff:8.8.8.8]/private-path-token", v6Hosts), "::ffff:808:808")
    assert.equal(urlName("https://[2001:db8::1]/private-path-token", v6Hosts), "2001:db8::1")
  })
})
