// Lists and routes as the fake stores them, and the sample ones the checks and the demo start from. A slice holds sample entries, which
// a match test reads, and the counts the view shows, which may stand for more than the samples. The default state has none, as Go's has
// none: a check or the preview seeds them with `daemon.set(library(lists, routes))`.
import { hoursAgo } from "./clock.ts"
import { readEntries, skips } from "./entries.ts"
import { auroraServers } from "./fixtures.ts"
import type { Bundle, BundleTag, Entries, FeedList, LeafExit, Library, ManualList, Profile, ProfileBucket, SliceRef, StoredBucket, StoredList, StoredRoute, StoredRule, StoredSlice } from "./types.ts"

/** The default group, every server of Aurora's. */
export const AURORA_GROUP = "all-aurora"

/** One stored slice of a list. */
export const slice = ({ domains = [], ips = [], domainCount, ipCount, skipped = skips(), updatedAt = hoursAgo(1), failure = null }: Partial<StoredSlice> = {}): StoredSlice => ({
  domains, ips, domainCount: domainCount ?? domains.length, ipCount: ipCount ?? ips.length, skipped, updatedAt, failure,
})

/** Pasted text, stored with its text and its whole slice as Go reads the text. */
export const manualList = (id: string, name: string, text = "video.example\n", { updatedAt }: { updatedAt?: string } = {}): ManualList => {
  const read = readEntries(text)
  return { kind: "manual", id, revision: 1, name, text, slices: { "": slice({ ...(!read.refusal && { domains: read.domains, ips: read.ips, skipped: read.skipped }), updatedAt }) } }
}

/** A feed as the fake stores it: its URL beside what its view shows, the catalog of a bundle's tags, a profile's buckets as it last read
 * them, and its slices. */
export const feedList = (id: string, name: string, { fetch = {}, ...rest }: Partial<Omit<FeedList, "kind" | "id" | "name" | "fetch">> & { fetch?: Partial<FeedList["fetch"]> } = {}): FeedList => {
  const read = { outcome: "ok" as const, checkedAt: hoursAgo(1), updatedAt: hoursAgo(1), failures: 0, failureCode: null, retryAfter: null, missingTags: [], ...fetch }
  const workedAt = read.outcome === "failed" || read.outcome === "never" ? read.updatedAt : (read.checkedAt ?? read.updatedAt)
  return {
    kind: "feed", id, revision: 1, name, url: `https://lists.example/${id}`, holds: { kind: "single" }, catalog: [], profile: null, refreshEverySeconds: 21_600, paused: false,
    dueAt: hoursAgo(-5), slices: {}, ...rest, fetch: { workedAt, ...read },
  }
}

/** One rule of a stored route. */
export const rule = (id: string, exit: LeafExit, { inline = [], refs = [] }: { inline?: string[]; refs?: SliceRef[] } = {}): StoredRule => ({ id, inline, refs, exit })
export const routeOf = (id: string, name: string, def: LeafExit, rules: StoredRule[], revision = 1): StoredRoute => ({ id, revision, name, default: def, rules })
/** What `daemon.set` takes to seed lists and routes. */
export const library = (lists: StoredList[] = [], routes: StoredRoute[] = []): Library => ({ lists: new Map(lists.map((l) => [l.id, l])), routes: new Map(routes.map((r) => [r.id, r])) })

const tag = (name: string, domains: number, ips: number, skipped = skips(), entries?: Entries): BundleTag => ({ name, domains, ips, skipped, ...(entries ? { entries } : {}) })
const sites = (...names: string[]): Entries => ({ domains: names.map((n) => `domain:${n}`), ips: [] })
const ranges = (...prefixes: string[]): Entries => ({ domains: [], ips: prefixes })
/** What a geosite.dat and a geoip.dat hold, by their tags in order of name, as Go's inspection gives them, each with sample entries
 * a rule that loads it matches. */
export const GEOSITE: Bundle = { format: "geosite", tags: [
  tag("category-ads-all", 3811, 0, skips({ pattern: 12 }), sites("doubleclick.net", "googlesyndication.com", "ads.example")), tag("google", 2104, 0, skips(), sites("google.com", "googleapis.com", "gstatic.com", "youtube.com")),
  tag("netflix", 86, 0, skips(), sites("netflix.com", "nflxvideo.net")), tag("telegram", 31, 0, skips(), sites("telegram.org", "t.me")),
  tag("youtube", 412, 0, skips({ pattern: 4 }), sites("youtube.com", "youtu.be", "ytimg.com", "googlevideo.com")),
] }
export const GEOIP: Bundle = { format: "geoip", tags: [
  tag("private", 0, 14, skips(), ranges("203.0.113.0/24")), tag("ru", 0, 9340, skips({ ipv6: 2116 }), ranges("77.88.0.0/18", "87.250.224.0/19", "198.51.100.0/24")),
  tag("telegram", 0, 22, skips({ ipv6: 6 }), ranges("149.154.160.0/20", "91.108.4.0/22")),
] }

const BUCKETS: Record<ProfileBucket, Pick<StoredBucket, "cell" | "action" | "kind">> = {
  BlockSites: { cell: "block:domains", action: "block", kind: "domains" }, BlockIp: { cell: "block:ips", action: "block", kind: "ips" },
  ProxySites: { cell: "proxy:domains", action: "proxy", kind: "domains" }, ProxyIp: { cell: "proxy:ips", action: "proxy", kind: "ips" },
  DirectSites: { cell: "direct:domains", action: "direct", kind: "domains" }, DirectIp: { cell: "direct:ips", action: "direct", kind: "ips" },
}
/** The names a profile's slices are stored under. */
export const CELLS = Object.values(BUCKETS).map((b) => b.cell)
/** One bucket of a Happ or INCY routing profile as Go's inspection gives it, with sample entries. */
export const profileBucket = (bucket: ProfileBucket, { domains = 0, ips = 0, skipped = skips(), missing = [], entries }: Partial<Pick<StoredBucket, "domains" | "ips" | "skipped" | "missing" | "entries">> = {}): StoredBucket =>
  ({ bucket, ...BUCKETS[bucket], domains, ips, skipped, missing, ...(entries ? { entries } : {}) })
/** A routing profile, its buckets in the order they match. */
export const PROFILE: Profile = {
  name: "RoscomVPN", defaultExit: "proxy", order: ["block", "proxy", "direct"], routeOrder: "block-proxy-direct", domainStrategy: "IPIfNonMatch", fingerprint: "5f2b0c3a", ignored: ["DnsHosts", "FakeDNS", "UseChunkFiles"],
  buckets: [
    profileBucket("BlockSites", { domains: 743, skipped: skips({ pattern: 12 }), entries: sites("torrent-tracker.example", "malware.example") }),
    profileBucket("ProxySites", { domains: 1906, skipped: skips({ pattern: 3 }), entries: sites("instagram.com", "x.com", "youtube.com") }),
    profileBucket("DirectSites", { domains: 1120, skipped: skips({ pattern: 38, invalid: 2 }), entries: sites("yandex.ru", "vk.com", "gosuslugi.ru") }),
    profileBucket("DirectIp", { ips: 36_912, entries: ranges("77.88.0.0/18", "87.250.224.0/19") }),
  ],
}

/** The slice a rule loads of a bundle's tag, or a profile's bucket is stored as, read whole. */
export const loadedSlice = ({ entries, domains, ips, skipped }: BundleTag | StoredBucket, updatedAt: string) => slice({ ...entries, domainCount: domains, ipCount: ips, skipped, updatedAt })
const slicesOf = ({ tags }: Bundle, names: string[], updatedAt: string) => Object.fromEntries(tags.filter((t) => names.includes(t.name)).map((t) => [t.name, loadedSlice(t, updatedAt)]))

const STREAMING = ["twitch.tv", "hulu.com", "disneyplus.com", "primevideo.com", "hbomax.com", "crunchyroll.com", "vimeo.com", "dazn.com"]

/** A home's library, over the default catalogue unless `exits` says otherwise. Its lists are "geosite" (geosite.dat, tags youtube,
 * google, category-ads-all and anthropic-beta loaded, the last missing upstream), "geoip" (geoip.dat, ru loaded), "roscom" (the
 * RoscomVPN profile), "ads" (Ad feed, a single feed whose reads time out), and "work" (Work tools) and "streaming" (Streaming), both
 * pasted. Its routes are "home" (Home, rules h1–h5, everything else Direct) and "work" (Work, rules w1–w3). */
export function homeLibrary({ exits = {} }: { exits?: Partial<Record<"fast" | "nl" | "us" | "offline", LeafExit>> } = {}): Library {
  const [ams, fra, par] = auroraServers().map((l): LeafExit => ({ kind: "server", server: l.id }))
  const to = { fast: { kind: "group", group: AURORA_GROUP } satisfies LeafExit, nl: ams, us: fra, offline: par, ...exits }
  const DAILY = 86_400
  const geosite = feedList("geosite", "geosite.dat", {
    url: "https://cdn.example/rules/geosite.dat", holds: { kind: "geodat", format: "geosite" }, refreshEverySeconds: DAILY, catalog: GEOSITE.tags, fetch: { checkedAt: hoursAgo(2), updatedAt: hoursAgo(2) },
    slices: {
      ...slicesOf(GEOSITE, ["youtube", "google", "category-ads-all"], hoursAgo(2)),
      "anthropic-beta": slice({ domains: ["domain:anthropic.com"], domainCount: 14, updatedAt: hoursAgo(50), failure: "missing_tag" }),
    },
  })
  const geoip = feedList("geoip", "geoip.dat", {
    url: "https://cdn.example/rules/geoip.dat", holds: { kind: "geodat", format: "geoip" }, refreshEverySeconds: DAILY, catalog: GEOIP.tags, fetch: { checkedAt: hoursAgo(2), updatedAt: hoursAgo(2) },
    slices: slicesOf(GEOIP, ["ru"], hoursAgo(2)),
  })
  const roscom = feedList("roscom", "RoscomVPN", {
    url: "https://routing.example/roscom.json", holds: { kind: "profile", profileName: "RoscomVPN", order: ["block", "proxy", "direct"], defaultExit: "proxy" }, refreshEverySeconds: DAILY,
    profile: PROFILE, fetch: { checkedAt: hoursAgo(0.7), updatedAt: hoursAgo(0.7) }, slices: Object.fromEntries(PROFILE.buckets.map((b) => [b.cell, loadedSlice(b, hoursAgo(0.7))])),
  })
  const ads = feedList("ads", "Ad feed", {
    url: "https://raw.githubusercontent.com/org/lists/main/ads.txt", refreshEverySeconds: 3600,
    fetch: { outcome: "failed", failures: 4, failureCode: "timeout", checkedAt: hoursAgo(0.3), updatedAt: hoursAgo(72), retryAfter: hoursAgo(-0.2) },
    slices: { "": slice({ domains: ["domain:doubleclick.net", "domain:adservice.google.com", "domain:ads.example"], domainCount: 48_210, skipped: skips({ ipv6: 4, pattern: 25, invalid: 2 }), updatedAt: hoursAgo(72) }) },
  })
  const work = manualList("work", "Work tools", "slack.com\nzoom.us\ngithub.com\nnotion.so\nlinear.app\nfigma.com\natlassian.net\nfull:vpn.corp.example\n198.51.100.0/24\n" +
    "okta.com\n1password.com\nmiro.com\nloom.com\ndropbox.com\nbox.com\nasana.com\ntrello.com\nmonday.com\n", { updatedAt: hoursAgo(24 * 6) })
  const streaming = manualList("streaming", "Streaming", ["", "cdn1.", "cdn2."].flatMap((prefix) => STREAMING.map((name) => prefix + name)).join("\n"))
  const home = routeOf("home", "Home", { kind: "direct" }, [
    rule("h1", to.fast, { inline: ["domain:custom.com", "203.0.113.0/24"], refs: [{ source: "geosite", slice: "youtube" }, { source: "roscom", slice: "proxy:domains" }, { source: "work", slice: "" }] }),
    rule("h2", to.nl, { refs: [{ source: "ads", slice: "" }, { source: "geosite", slice: "category-ads-all" }] }),
    rule("h3", to.us, { inline: ["domain:googlevideo.com"], refs: [{ source: "geosite", slice: "google" }, { source: "streaming", slice: "" }] }),
    rule("h4", { kind: "direct" }, { inline: ["198.51.100.0/24", "192.0.2.0/24", "domain:gosuslugi.ru"], refs: [{ source: "geoip", slice: "ru" }, { source: "roscom", slice: "direct:domains" }, { source: "roscom", slice: "direct:ips" }] }),
    rule("h5", to.offline, { inline: ["domain:claude.ai", "domain:anthropic.com"], refs: [{ source: "geosite", slice: "anthropic-beta" }] }),
  ], 4)
  const workRoute = routeOf("work", "Work", { kind: "all" }, [
    rule("w1", to.fast, { refs: [{ source: "work", slice: "" }] }),
    rule("w2", to.nl, { refs: [{ source: "roscom", slice: "block:domains" }] }),
    rule("w3", { kind: "direct" }, { inline: ["domain:intranet.example"] }),
  ], 2)
  return library([geosite, geoip, roscom, ads, work, streaming], [home, workRoute])
}
