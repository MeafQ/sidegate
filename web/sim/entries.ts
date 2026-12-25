// Pasted rule text and match-test destinations, as Go's rulelist reads them.
import { ipv4Bits } from "../shared/ipv4.ts"
import { destinationName, hostname, isIPv6, parseEntry } from "../shared/route-entry.ts"
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import { byteLength } from "./go.ts"
import { DEEPLINK, invalid } from "./refusals.ts"
import type { Entries, OrRefusal, Skipped } from "./types.ts"

/** What a list's read left out, by why. */
export const skips = ({ ipv6 = 0, pattern = 0, invalid = 0 }: Partial<Skipped> = {}): Skipped => ({ ipv6, pattern, invalid })
export const isDomainEntry = (entry: string) => entry.startsWith("domain:") || entry.startsWith("full:")
/** Go's rulelist.IsDeeplink: a Happ or INCY deeplink. */
export const isDeeplink = (text: string) => /^(happ|incy):\/\//i.test(text.replace(/^\uFEFF/, "").trim())

/** Pasted text as Go reads it: each entry once, or why it is refused. */
export function readEntries(text: string): OrRefusal<Entries & { skipped: Skipped }> {
  if (byteLength(text) > LIMITS.maxManualRuleBytes) return { refusal: invalid("tooLarge", "Too large.") }
  if (isDeeplink(text)) return { refusal: DEEPLINK }
  if (text.includes("\0") || text.startsWith("\x28\xb5\x2f\xfd") || (text.length >= 4 && text.startsWith("SRS") && text.charCodeAt(3) >= 1 && text.charCodeAt(3) <= 5)) {
    return { refusal: invalid("unsupportedFormat", "Binary rule-sets (.mrs/.srs) are not supported. Use a text or JSON rule-set.") }
  }
  const [domains, ips] = [new Set<string>(), new Set<string>()]
  let ipv6 = 0
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim()
    if (line.startsWith("#") || line.startsWith("//")) continue
    const entry = line.replace(/[ \t]#.*$/, "").trim().toLowerCase()
    if (entry === "") continue
    const read = parseEntry(entry)
    if (read.kind !== "fault") (read.kind === "domain" ? domains : ips).add(read.at)
    else if (read.fault === "ipv6") ipv6++
    else {
      const why = `${read.fault === "private" ? "Private IP range" : "Invalid entry"} on line ${i + 1}`
      return { refusal: invalid("badRuleEntry", `${why}.`, { detail: why, line: i + 1, fault: read.fault }) }
    }
  }
  if (domains.size + ips.size === 0) return { refusal: invalid("noUsableEntries", "No domains or IPs.") }
  if (domains.size + ips.size > LIMITS.maxRuleEntries) return { refusal: invalid("tooManyEntries", "Too many entries.") }
  return { domains: [...domains], ips: [...ips], skipped: skips({ ipv6 }) }
}

/** A match test's destination: a host name, or an IPv4 address with its bits. */
export type Destination = { normalized: string } & ({ kind: "domain" } | { kind: "ipv4"; bits: number })

/** Go's rulelist.ParseDestination: a host name or a public IPv4 address as a match test types it, or its refusal. */
export function destinationOf(query: string): OrRefusal<Destination> {
  const addr = query.trim().replace(/\.$/, "").replace(/^\[+|\]+$/g, "")
  const bits = ipv4Bits(addr)
  if (bits !== null) {
    const read = parseEntry(addr)
    return read.kind === "fault" && read.fault === "private" ? { refusal: invalid("privateDestination", "Private IP addresses aren't matched by lists.") } : { kind: "ipv4", normalized: addr, bits }
  }
  if (isIPv6(addr) && !addr.includes("/")) return { refusal: invalid("ipv6Destination", "IPv6 is not supported.") }
  const host = destinationName(query)
  return hostname(host) ? { kind: "domain", normalized: host } : { refusal: invalid("badDestination", "Enter a domain or IPv4 address.") }
}

/** Whether a list's entries match a destination, as Go's Destination.MatchedBy reads them. */
export function destinationIn(dest: Destination, { domains, ips }: Entries): boolean {
  if (dest.kind === "domain") {
    return domains.some((entry) => (entry.startsWith("full:") ? entry.slice(5) === dest.normalized
      : entry.startsWith("domain:") && (dest.normalized === entry.slice(7) || dest.normalized.endsWith(`.${entry.slice(7)}`))))
  }
  return ips.some((entry) => {
    const [addr, length] = entry.split("/")
    const base = ipv4Bits(addr) ?? 0
    const size = 2 ** (32 - Number(length))
    return dest.bits >= base - (base % size) && dest.bits < base - (base % size) + size
  })
}
