import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import { bucketAction, bucketCount, bucketLabel, freeName, insertedRules, profileExit, profilePrefix, splitRouteName } from "./rule-profile.ts"
import { ProfileBucket, RuleListView, RuleSourceInspection } from "./schema.ts"

const wire = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../tests/wire/${name}.json`, import.meta.url), "utf8"))
const found = RuleSourceInspection.parse(wire("RuleSourceInspection.profile"))
const profile = (found as Extract<typeof found, { format: "profile" }>).profile

describe("a routing profile's buckets", () => {
  test("each has words, an action by its field and a count in its own unit", () => {
    assert.deepEqual(ProfileBucket.options.map(bucketLabel), ["Block sites", "Block IPs", "Proxy sites", "Proxy IPs", "Direct sites", "Direct IPs"])
    assert.deepEqual(ProfileBucket.options.map(bucketAction), ["block", "block", "proxy", "proxy", "direct", "direct"])
    assert.equal(bucketCount({ kind: "domains", domains: 743, ips: 0 }), "743 domains")
    assert.equal(bucketCount({ kind: "domains", domains: 1, ips: 0 }), "1 domain")
    assert.equal(bucketCount({ kind: "ips", domains: 0, ips: 36_912 }), "36.9k IPv4")
  })
  test("its name is the profile's, or its file's, or Profile", () => {
    const none = new Set<string>()
    assert.equal(profilePrefix(profile, null, none), "RoscomVPN")
    assert.equal(profilePrefix({ ...profile, name: " " }, "https://lists.example/path/Roscom%20VPN.json?x=1", none), "Roscom VPN")
    assert.equal(profilePrefix({ ...profile, name: "" }, null, none), "Profile")
    assert.equal(profilePrefix({ ...profile, name: "" }, "https://lists.example/%FF.json", none), "%FF", "an escape that is no UTF-8 stays as typed")
    assert.equal(profilePrefix({ ...profile, name: "" }, "https://lists.example/.json", none), "Profile")
  })
  test("on a VPN subscription's host its name is never of the URL's path, which may be its token", () => {
    const hosts = new Set(["aurora.example"])
    assert.equal(profilePrefix({ ...profile, name: "" }, "https://Aurora.example/private-path-token", hosts), "aurora.example")
    assert.equal(profilePrefix(profile, "https://aurora.example/private-path-token", hosts), "RoscomVPN", "the profile's own name is no part of its URL")
    assert.equal(freeName("Home", ["home", "Home 2"]), "Home 3")
    assert.equal(splitRouteName("RoscomVPN ", [{ name: "RoscomVPN" }]), "RoscomVPN 2")
  })
})

describe("a profile's lists as rules", () => {
  const view = RuleListView.parse(wire("RuleListView.bucket"))
  const as = (bucket: ProfileBucket) => ({ ...view, id: bucket as RuleListView["id"], origin: { kind: "from" as const, sourceId: view.origin.kind === "from" ? view.origin.sourceId : view.id as never, pick: { kind: "bucket" as const, bucket } } })
  test("block and go direct as their buckets do, and leave a proxy to pick", () => {
    assert.deepEqual(insertedRules([as("BlockSites"), as("ProxyIp"), as("DirectSites")]).map((r) => r.exit), [{ kind: "block" }, null, { kind: "direct" }])
    assert.deepEqual(insertedRules([as("BlockSites"), as("ProxyIp"), as("DirectSites")]).map((r) => r.proxied), [false, true, false], "a proxy's Exit is a server's")
  })
  test("in a split route made of them, a proxy goes to the Exit picked for it", () => {
    assert.deepEqual(profileExit("proxy", { kind: "all" }), { kind: "all" })
    assert.equal(profileExit("proxy", null), null)
    assert.deepEqual(profileExit("block", { kind: "all" }), { kind: "block" })
  })
})
