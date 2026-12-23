import { excludedIPv4, ipv4Prefix } from "./ipv4.ts"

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

/** `text` with its ASCII letters in lower case, as rulelist.lowerASCII: a name's other letters are the browser's mapping's to fold. */
const lowerASCII = (text: string) => text.replace(/[A-Z]+/g, (s) => s.toLowerCase())

/** A name as DNS has it, as in rulelist.ascii: lowercase, and Punycode for each label past ASCII, mapped as the browser maps a URL's
 * host. A name that maps to none comes back as it is, which `hostname` refuses. */
export function ascii(typed: string): string {
  const name = lowerASCII(typed)
  if (/^[\0-\x7f]*$/.test(name) || name.length > 1012 || /[\0-,/:-`{-\x7f]/.test(name) || /(^|\.)-|-(\.|$)/.test(name)) return name
  // Unicode 15.0 URL parsers (such as Node 22's) map U+1E9E (ẞ) to "ss" instead of "ß" (xn--zca).
  const mapped = name.replace(/\u1e9e/g, "ß")
  return URL.canParse(`https://${mapped}/`) ? new URL(`https://${mapped}/`).hostname : name
}

/** The name a destination search asks about, as rulelist.ParseDestination reads one: a trailing dot dropped, whichever dot it was typed as. */
export const destinationName = (query: string): string => ascii(query.trim()).replace(/\.$/, "")

function named(typed: string, prefix: "full:" | "domain:", single = false): Parsed {
  const name = ascii(typed)
  return (single || name.includes(".")) && hostname(name) ? { kind: "domain", at: prefix + name } : invalid
}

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
  if (excludedIPv4(prefix)) return { kind: "fault", fault: "private" }
  return { kind: "ipv4", at: prefix.network }
}

/** rulelist.ParseEntry, shared by the editor, draft matches and demo daemon. */
export function parseEntry(raw: string): Parsed {
  const entry = lowerASCII(raw.trim())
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
