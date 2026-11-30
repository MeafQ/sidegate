import { compact } from "./format.ts"
import { bucketOf, urlParts } from "./rule-sources.ts"
import type { LeafExit, ProfileAction, ProfileBucket, ProfileBucketInfo, ProfileInspection, RuleListView, ServerExit, SplitRouteView } from "./schema.ts"

/* A Happ or INCY routing profile's buckets as the page shows and picks them: each one a list, and together, in the profile's order,
 * the rules of a split route. */

const LABELS: Record<ProfileBucket, string> = {
  BlockSites: "Block sites", BlockIp: "Block IPs", ProxySites: "Proxy sites", ProxyIp: "Proxy IPs", DirectSites: "Direct sites", DirectIp: "Direct IPs",
}

/** "Proxy sites": a bucket as the page names it. */
export const bucketLabel = (bucket: ProfileBucket) => LABELS[bucket]

/** What a profile does with what a bucket matches, in words. */
export const ACTION_WORDS: Record<ProfileAction, string> = { block: "Block", proxy: "Proxy", direct: "Direct" }

/** "Block → Proxy → Direct": the order a profile's actions match in, block-proxy-direct where it says none. */
export const orderWords = (order: readonly ProfileAction[]) => (order.length > 0 ? order : (["block", "proxy", "direct"] as const)).map((a) => ACTION_WORDS[a]).join(" → ")

/** What a profile does with what a bucket matches, by its field's name, as internal/domain's ProfileBucket.Action reads it. */
export const bucketAction = (bucket: ProfileBucket): ProfileAction => (bucket.startsWith("Block") ? "block" : bucket.startsWith("Proxy") ? "proxy" : "direct")

/** "743 domains", "36.9k IPv4": what a bucket holds, in its own unit. */
export function bucketCount({ kind, domains, ips }: Pick<ProfileBucketInfo, "kind" | "domains" | "ips">): string {
  if (kind === "ips") return `${compact(ips)} IPv4`
  return `${compact(domains)} ${domains === 1 ? "domain" : "domains"}`
}

/** What a profile's lists are named by: its own name, or its file's, or "Profile". On a host a VPN subscription is fetched from, whose
 * path may be its token, its host in place of its file. */
export function profilePrefix(profile: ProfileInspection, url: string | null, hosts: ReadonlySet<string>): string {
  const named = profile.name.trim()
  if (named !== "") return named
  const parts = url === null ? null : urlParts(url, hosts)
  if (parts?.hidden) return parts.host
  return parts?.file.replace(/\.json$/i, "").trim() || "Profile"
}

/** `name`, or the first of "name 2", "name 3", … that none of `taken` holds, in any casing. */
export function freeName(name: string, taken: Iterable<string>): string {
  const keys = new Set([...taken].map((t) => t.trim().toLowerCase()))
  let free = name
  for (let n = 2; keys.has(free.trim().toLowerCase()); n++) free = `${name} ${n}`
  return free
}

/** A split route's name for a profile's import, free of every split route's. */
export const splitRouteName = (prefix: string, splitRoutes: readonly Pick<SplitRouteView, "name">[]) => freeName(prefix.trim(), splitRoutes.map((s) => s.name))

/** The Exit a rule of a bucket of `action` takes as it is inserted: Block and Direct are themselves, and a proxy is the owner's to pick. */
export const ruleExit = (action: ProfileAction): LeafExit | null => (action === "block" ? { kind: "block" } : action === "direct" ? { kind: "direct" } : null)

/** A rule a profile's list becomes in a split route's draft. `proxied`: its bucket's proxy, whose Exit is a server's. */
export type InsertedRule = { readonly list: RuleListView["id"]; readonly exit: LeafExit | null; readonly proxied: boolean }

/** The rules a profile's lists become in a split route's draft, in the order given: Block and Direct taken, a proxy left to pick. */
export const insertedRules = (lists: readonly RuleListView[]): InsertedRule[] =>
  lists.map((l) => {
    const bucket = bucketOf(l)
    const action = bucket === null ? null : bucketAction(bucket)
    return { list: l.id, exit: action === null ? null : ruleExit(action), proxied: action === "proxy" }
  })

/** Where a profile's rule goes in a split route made of it: Block and Direct as they are, a proxy to `proxy`. Null while that is
 * still to pick. */
export const profileExit = (action: ProfileAction, proxy: ServerExit | null): LeafExit | null => ruleExit(action) ?? proxy
