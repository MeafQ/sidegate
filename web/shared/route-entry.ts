import { ipv4Prefix } from "./ipv4.ts"

type Parsed =
  | { kind: "domain" | "ipv4"; at: string }
  | { kind: "fault"; fault: "invalid" | "private" | "ipv6" }

const invalid = { kind: "fault", fault: "invalid" } as const
const ipv6 = { kind: "fault", fault: "ipv6" } as const

/** Lowercase RFC 1123 labels with a nonnumeric final label, as in rulelist.hostname. */
export function hostname(name: string): boolean {
  const labels = name.split(".")
  return name.length <= 253 && labels.every((s) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) && !/^\d+$/.test(labels.at(-1)!)
}

function named(name: string, prefix: "full:" | "domain:", single = false): Parsed {
  return (single || name.includes(".")) && hostname(name) ? { kind: "domain", at: prefix + name } : invalid
}

/** Mirrors domain.RoutingExclusions. Compare the common prefix, including when the rule encloses an excluded network. */
const excluded = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
].map((cidr) => ipv4Prefix(cidr)!)

export function isIPv6(entry: string): boolean {
  const [ip, bits, ...extra] = entry.split("/")
  if (!ip.includes(":") || extra.length || (bits !== undefined && (!/^(0|[1-9]\d{0,2})$/.test(bits) || Number(bits) > 128))) return false
  const addr = bits === undefined ? ip.replace(/%.+$/, "") : ip
  return /^[0-9a-f:.]+$/i.test(addr) && URL.canParse(`http://[${addr}]/`)
}

function address(entry: string): Parsed {
  if (entry.includes(":")) return isIPv6(entry) ? ipv6 : invalid
  const prefix = ipv4Prefix(entry)
  if (!prefix) return invalid
  for (const { base, length } of excluded) {
    const size = 2 ** (32 - Math.min(length, prefix.length))
    if (Math.floor(prefix.base / size) === Math.floor(base / size)) return { kind: "fault", fault: "private" }
  }
  return { kind: "ipv4", at: prefix.network }
}

/** rulelist.ParseEntry, shared by the editor, draft matches and demo daemon. */
export function parseEntry(raw: string): Parsed {
  const entry = raw.trim().toLowerCase()
  if (!entry || /[\r\n]/.test(entry)) return invalid
  if (entry.includes(",")) {
    const [rule, value] = entry.split(",", 2).map((s) => s.trim())
    switch (rule) {
      case "domain-suffix": case "host-suffix": return named(value.replace(/^\./, ""), "domain:", true)
      case "domain": case "host": return named(value, "full:")
      case "ip-cidr": return address(value)
      case "ip-cidr6": return ipv6
      default: return invalid
    }
  }
  if (entry.startsWith("||")) return named(entry.slice(2).replace(/\^$/, ""), "domain:")
  if (entry.startsWith("domain:")) return named(entry.slice(7), "domain:", true)
  if (entry.startsWith("full:")) return named(entry.slice(5), "full:")
  if (entry.startsWith("+.")) return named(entry.slice(2), "domain:", true)
  if (entry.includes(":") || /^[\d./]+$/.test(entry)) return address(entry)
  return named(entry.replace(/^\*?\./, ""), "domain:")
}

/** Keep comma rules together, including a trailing policy or no-resolve, before splitting ordinary lists. */
export function splitEntries(text: string): string[] {
  const rule = /(?:(?:domain|host)(?:-suffix)?|ip-cidr6?)[ \t]*,[ \t]*/.source
  const policy = `(?:,[ \\t]*(?!${rule})[\\w-]+(?=[\\s,;]|$))*`
  const tokens = text.match(new RegExp(`${rule}[^\\s,;]*${policy}|[^\\s,;]+`, "gi"))
  return [...new Set(tokens)]
}

const encoder = new TextEncoder()
/** Both the submitted list and the unique canonical list must fit, including a delimiter after the last entry. */
export function inlineBytes(entries: readonly string[]): number {
  return entries.reduce((sum, entry) => sum + encoder.encode(entry).length + 1, 0)
}
