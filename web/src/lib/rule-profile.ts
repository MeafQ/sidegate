import { compact } from "./format.ts"
import type { LeafExit, ProfileAction, ProfileBucket, ProfileBucketInfo, ProfileImportInput, ProfileInspection, RuleListInspection, RuleListView, ServerExit, SplitRouteView } from "./schema.ts"

/* A Happ or INCY routing profile's buckets as the page shows and picks them: each one a list, and together, in the profile's order,
 * the rules of a split route. */

const LABELS: Record<ProfileBucket, string> = {
  BlockSites: "Block sites", BlockIp: "Block IPs", ProxySites: "Proxy sites", ProxyIp: "Proxy IPs", DirectSites: "Direct sites", DirectIp: "Direct IPs",
}

/** "Proxy sites": a bucket as the page names it. */
export const bucketLabel = (bucket: ProfileBucket) => LABELS[bucket]

/** What a profile does with what a bucket matches, by its field's name, as internal/domain's ProfileBucket.Action reads it. */
export const bucketAction = (bucket: ProfileBucket): ProfileAction => (bucket.startsWith("Block") ? "block" : bucket.startsWith("Proxy") ? "proxy" : "direct")

/** "743 domains", "36.9k IPv4": what a bucket holds, in its own unit. */
export function bucketCount({ kind, domains, ips }: Pick<ProfileBucketInfo, "kind" | "domains" | "ips">): string {
  if (kind === "ips") return `${compact(ips)} IPv4`
  return `${compact(domains)} ${domains === 1 ? "domain" : "domains"}`
}

/** Whether a list can be made of a bucket: its bundle holds every tag it names, and it holds an entry. */
export const selectable = (info: ProfileBucketInfo) => info.missing.length === 0 && info.domains + info.ips > 0

/** The buckets a profile's checklist ticks as it opens: every one a list can be made of, so a whole import is one press. */
export const selectableBuckets = (profile: ProfileInspection): ProfileBucket[] => profile.buckets.filter(selectable).map((b) => b.bucket)

/** The picks a profile keeps: those it lists and a list can be made of, in its order. */
export const keptPicks = (profile: ProfileInspection, picked: readonly ProfileBucket[]): ProfileBucket[] =>
  profile.buckets.filter((b) => selectable(b) && picked.includes(b.bucket)).map((b) => b.bucket)

/** The routing profile an inspection found, or null. */
export const profileFound = (found: RuleListInspection): ProfileInspection | null => (found.format === "profile" ? found.profile : null)

/** The bucket a stored list picks, or null. */
export const pickedBucket = (list: Pick<RuleListView, "origin">): ProfileBucket | null =>
  (list.origin.kind === "remote" && list.origin.selection?.kind === "profileBucket" ? list.origin.selection.bucket : null)

/** The bucket a fresh read keeps: the one picked, while the profile still lists it and a list can be made of it, and none of a URL that
 * holds no profile. `bucket` itself when it keeps it. */
export function keptBucket(bucket: ProfileBucket | null, found: RuleListInspection): ProfileBucket | null {
  if (bucket === null) return null
  const profile = profileFound(found)
  return profile !== null && profile.buckets.some((b) => b.bucket === bucket && selectable(b)) ? bucket : null
}

/** What a profile's lists are named by: its own name, or its file's, or "Profile". */
export function profilePrefix(profile: ProfileInspection, url: string | null): string {
  const named = profile.name.trim()
  if (named !== "") return named
  const file = url !== null && URL.canParse(url) ? decoded(new URL(url).pathname.split("/").at(-1) ?? "").replace(/\.json$/i, "").trim() : ""
  return file || "Profile"
}

/** A path segment decoded, or as it stands where its escapes are no UTF-8, as "%FF" is. */
function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** `name`, or the first of "name 2", "name 3", … that none of `taken` holds, in any casing. */
export function freeName(name: string, taken: Iterable<string>): string {
  const keys = new Set([...taken].map((t) => t.trim().toLowerCase()))
  let free = name
  for (let n = 2; keys.has(free.trim().toLowerCase()); n++) free = `${name} ${n}`
  return free
}

/** Each picked bucket's list name, "RoscomVPN · Block sites", free of every list's name and of each other's. */
export function listNames(prefix: string, picked: readonly ProfileBucket[], lists: readonly Pick<RuleListView, "name">[]): Map<ProfileBucket, string> {
  const taken = lists.map((l) => l.name)
  const out = new Map<ProfileBucket, string>()
  for (const bucket of picked) {
    const name = freeName(`${prefix.trim()} · ${bucketLabel(bucket)}`, taken)
    taken.push(name)
    out.set(bucket, name)
  }
  return out
}

/** A split route's name for a profile's import, free of every split route's. */
export const splitRouteName = (prefix: string, splitRoutes: readonly Pick<SplitRouteView, "name">[]) => freeName(prefix.trim(), splitRoutes.map((s) => s.name))

/** Whether an import's split route sends something to a proxy: a picked bucket's or what no bucket matches. */
export const proxies = (profile: ProfileInspection, picked: readonly ProfileBucket[]) => profile.defaultExit === "proxy" || picked.some((b) => bucketAction(b) === "proxy")

/** The Exit a rule of a bucket of `action` takes as it is inserted: Block and Direct are themselves, and a proxy is the owner's to pick. */
export const ruleExit = (action: ProfileAction): LeafExit | null => (action === "block" ? { kind: "block" } : action === "direct" ? { kind: "direct" } : null)

/** What the picked buckets skip of their entries, and the profile's fields never applied: what the import leaves out. */
export function leftOut(profile: ProfileInspection, picked: readonly ProfileBucket[]): { skipped: number; ignored: readonly string[]; buckets: ProfileBucketInfo[] } {
  const buckets = profile.buckets.filter((b) => picked.includes(b.bucket) && b.skipped > 0)
  return { skipped: buckets.reduce((n, b) => n + b.skipped, 0), ignored: profile.ignored, buckets }
}

/** POST api/rule-lists/import-profile's body: each picked bucket's list in the profile's order, and the split route when one is made. */
export function importBody({ url, refresh, profile, picked, names, splitRoute }: {
  url: string
  refresh: { seconds: number; paused: boolean }
  profile: ProfileInspection
  picked: readonly ProfileBucket[]
  names: ReadonlyMap<ProfileBucket, string>
  splitRoute: { name: string; proxyExit: ServerExit | null } | null
}): ProfileImportInput {
  const lists = profile.buckets.filter((b) => picked.includes(b.bucket)).map(({ bucket }) => ({ name: names.get(bucket) ?? bucketLabel(bucket), bucket }))
  return {
    url, refreshEverySeconds: refresh.seconds, paused: refresh.paused, lists,
    splitRoute: splitRoute && { name: splitRoute.name.trim(), proxyExit: proxies(profile, picked) ? splitRoute.proxyExit : null },
  }
}

/** A rule an import's list becomes in a split route's draft. */
export type InsertedRule = { readonly list: RuleListView["id"]; readonly exit: LeafExit | null }

/** The rules an import's lists become in a split route's draft, in the order they match: Block and Direct taken, a proxy left to pick. */
export const insertedRules = (lists: readonly RuleListView[]): InsertedRule[] =>
  lists.map((l) => {
    const bucket = pickedBucket(l)
    return { list: l.id, exit: bucket === null ? null : ruleExit(bucketAction(bucket)) }
  })
