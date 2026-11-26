import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import {
  bucketAction, bucketCount, bucketLabel, freeName, importBody, insertedRules, keptBucket, keptPicks, leftOut, listNames, profilePrefix, proxies, selectableBuckets, splitRouteName,
} from "./rule-profile.ts"
import { isServerExit, ProfileBucket, ProfileImportInput, RuleListInput, RuleListInspection, RuleListView, type ProfileInspection, type SplitRouteId } from "./schema.ts"

const wire = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../tests/wire/${name}.json`, import.meta.url), "utf8"))
const found = RuleListInspection.parse(wire("RuleListInspection.profile"))
const profile = (found as Extract<typeof found, { format: "profile" }>).profile

describe("a routing profile's buckets", () => {
  test("each has words, an action by its field and a count in its own unit", () => {
    assert.deepEqual(ProfileBucket.options.map(bucketLabel), ["Block sites", "Block IPs", "Proxy sites", "Proxy IPs", "Direct sites", "Direct IPs"])
    assert.deepEqual(ProfileBucket.options.map(bucketAction), ["block", "block", "proxy", "proxy", "direct", "direct"])
    assert.equal(bucketCount({ kind: "domains", domains: 743, ips: 0 }), "743 domains")
    assert.equal(bucketCount({ kind: "domains", domains: 1, ips: 0 }), "1 domain")
    assert.equal(bucketCount({ kind: "ips", domains: 0, ips: 36_912 }), "36.9k IPv4")
  })
  test("start ticked but for one whose bundle lacks a tag, and a pick keeps only what can be a list", () => {
    assert.deepEqual(selectableBuckets(profile), ["BlockSites", "DirectSites", "DirectIp"], "ProxySites lacks geosite:twitch-ads")
    assert.deepEqual(keptPicks(profile, ["DirectIp", "ProxySites", "BlockSites", "ProxyIp"]), ["BlockSites", "DirectIp"], "in the profile's order")
  })
  test("a stored bucket is kept by a fresh read that still lists it whole, and by nothing else", () => {
    assert.equal(keptBucket("DirectIp", found), "DirectIp")
    assert.equal(keptBucket("ProxySites", found), null, "its tag is missing now")
    assert.equal(keptBucket("ProxyIp", found), null, "the profile no longer has it")
    assert.equal(keptBucket("DirectIp", { format: "single", entries: { domains: 1, ips: 0, skipped: 0 } }), null, "the URL holds one list now")
    assert.equal(keptBucket(null, found), null)
  })
  test("say what the picked ones skip and what the profile ignores", () => {
    const out = leftOut(profile, ["BlockSites", "DirectIp"])
    assert.deepEqual([out.skipped, out.ignored, out.buckets.map((b) => b.bucket)], [30, ["DnsHosts", "FakeDNS", "UseChunkFiles"], ["BlockSites", "DirectIp"]])
  })
  test("proxy when a picked bucket does or the profile's default does", () => {
    assert.equal(proxies(profile, ["BlockSites"]), true, "the default is proxy")
    const direct: ProfileInspection = { ...profile, defaultExit: "direct" }
    assert.equal(proxies(direct, ["BlockSites", "DirectIp"]), false)
    assert.equal(proxies(direct, ["ProxySites"]), true)
  })
})

describe("an import's names", () => {
  test("follow the profile's name, or its file's, and stay free of every list's and of each other's", () => {
    assert.equal(profilePrefix(profile, null), "RoscomVPN")
    assert.equal(profilePrefix({ ...profile, name: " " }, "https://lists.example/path/Roscom%20VPN.json?x=1"), "Roscom VPN")
    assert.equal(profilePrefix({ ...profile, name: "" }, null), "Profile")
    assert.equal(profilePrefix({ ...profile, name: "" }, "https://lists.example/%FF.json"), "%FF", "an escape that is no UTF-8 stays as typed")
    assert.equal(profilePrefix({ ...profile, name: "" }, "https://lists.example/%E2%82.json"), "%E2%82")
    assert.equal(profilePrefix({ ...profile, name: "" }, "https://lists.example/.json"), "Profile")
    assert.equal(freeName("Home", ["home", "Home 2"]), "Home 3")
    const names = listNames("RoscomVPN", ["BlockSites", "DirectIp"], [{ name: "roscomvpn · block sites" }])
    assert.deepEqual([...names.values()], ["RoscomVPN · Block sites 2", "RoscomVPN · Direct IPs"])
    assert.equal(splitRouteName("RoscomVPN ", [{ name: "RoscomVPN" }]), "RoscomVPN 2")
  })
})

describe("an import's write", () => {
  const names = listNames("R", ["DirectIp", "BlockSites"], [])
  test("sends the picked buckets in the profile's order, and a split route's Exit only when it proxies", () => {
    const body = importBody({ url: "https://lists.example/r.json", refresh: { seconds: 86_400, paused: false }, profile, picked: ["DirectIp", "BlockSites"], names, splitRoute: { name: " R ", proxyExit: { kind: "all" } } })
    assert.equal(ProfileImportInput.safeParse(body).success, true)
    assert.deepEqual(body.lists, [{ name: "R · Block sites", bucket: "BlockSites" }, { name: "R · Direct IPs", bucket: "DirectIp" }])
    assert.deepEqual(body.splitRoute, { name: "R", proxyExit: { kind: "all" } })
    const direct = importBody({ url: "https://lists.example/r.json", refresh: { seconds: 0, paused: true }, profile: { ...profile, defaultExit: "direct" }, picked: ["BlockSites"], names, splitRoute: { name: "R", proxyExit: { kind: "all" } } })
    assert.deepEqual(direct.splitRoute, { name: "R", proxyExit: null }, "nothing proxied, so no Exit to proxy to")
    assert.equal(importBody({ url: "https://lists.example/r.json", refresh: { seconds: 0, paused: false }, profile, picked: ["BlockSites"], names, splitRoute: null }).splitRoute, null)
  })
  test("proxies through servers alone: Direct, Block and a split route are no proxy's Exit", () => {
    const body = (proxyExit: unknown) => ({ url: "https://lists.example/r.json", refreshEverySeconds: 0, paused: false, lists: [{ name: "R", bucket: "ProxySites" }], splitRoute: { name: "R", proxyExit } })
    for (const exit of [{ kind: "all" }, { kind: "group", group: "g" }, { kind: "source", source: "s" }, { kind: "server", server: "l" }, null]) assert.equal(ProfileImportInput.safeParse(body(exit)).success, true, JSON.stringify(exit))
    for (const exit of [{ kind: "direct" }, { kind: "block" }, { kind: "split", split: "home" }]) assert.equal(ProfileImportInput.safeParse(body(exit)).success, false, exit.kind)
    assert.deepEqual((["all", "direct", "block", "split"] as const).map((kind) => isServerExit(kind === "split" ? { kind, split: "home" as SplitRouteId } : { kind })), [true, false, false, false])
  })
  test("its lists become rules that block and go direct as their buckets do, and leave a proxy to pick", () => {
    const view = RuleListView.parse(wire("RuleListView.profile"))
    const as = (bucket: ProfileBucket) => ({ ...view, id: bucket as RuleListView["id"], origin: { ...view.origin, selection: { kind: "profileBucket" as const, bucket } } }) as RuleListView
    assert.deepEqual(insertedRules([as("BlockSites"), as("ProxyIp"), as("DirectSites")]).map((r) => r.exit), [{ kind: "block" }, null, { kind: "direct" }])
  })
  test("a stored list picks one valid bucket, and no tags beside it", () => {
    const input = RuleListInput.parse(wire("RuleListInput.profileBucket"))
    assert.deepEqual(input.origin.kind === "remote" && input.origin.selection, { kind: "profileBucket", bucket: "BlockSites" })
    const origin = { kind: "remote", url: null, refreshEverySeconds: 0, paused: false }
    assert.equal(RuleListInput.safeParse({ name: "L", origin: { ...origin, selection: { kind: "profileBucket", bucket: "Nope" } } }).success, false)
    assert.equal(RuleListInput.safeParse({ name: "L", origin: { ...origin, selection: { kind: "profileBucket", bucket: "BlockIp", tags: ["x"] } } }).success, false)
  })
})
