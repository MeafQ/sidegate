// What Go's standard library and the daemon's small helpers do with text, as the fake needs them done alike.
import { ipv4Prefix } from "../shared/ipv4.ts"

export const UTF8 = new TextEncoder()
export const byteLength = (text: string) => UTF8.encode(text).byteLength
/** Go's order of strings. */
export const bytewise = (a: string, b: string) => {
  const x = UTF8.encode(a)
  const y = UTF8.encode(b)
  for (let i = 0, n = Math.min(x.length, y.length); i < n; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return x.length - y.length
}

/** Go's nameKey: a name as two names are compared. */
export const nameKey = (name: string) => name.trim().toLowerCase()

/** An IPv4 prefix as Go's netip.ParsePrefix reads it, already masked. */
export const maskedPrefix = (entry: string) => ipv4Prefix(entry)?.network === entry

/** Go's CanonicalURL of an https URL with no user info, or null: one URL however it is written. */
export const canonicalUrl = (raw: string) => {
  const text = raw.trim()
  if (!URL.canParse(text)) return null
  const u = new URL(text)
  if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return null
  const path = u.pathname || "/"
  return { key: `https://${u.host}${path}${u.search}`, host: u.hostname.replace(/^\[|\]$/g, ""), authority: u.host, address: path === "/" ? u.host : u.host + path, hasQuery: u.search !== "" }
}

/** What Go says of a pattern RE2 can't compile, cut to its cause as the daemon cuts it, for the patterns the checks type; null for one
 * it reads. JavaScript's lookaround and backreferences don't compile there. */
export function patternCause(p: string): string | null {
  if (/\(\?[=!]/.test(p)) return "lookahead not supported"
  if (/\(\?<[=!]/.test(p)) return "lookbehind not supported"
  if (/\\[1-9]/.test(p)) return "invalid escape"
  try { new RegExp(p) } catch (e) {
    const said = String((e as Error).message)
    return /Unterminated character class/.test(said) ? "missing closing ]" : /Unterminated group/.test(said) ? "missing closing )"
      : /Unmatched '\)'/.test(said) ? "unexpected )" : /Nothing to repeat/.test(said) ? "nothing to repeat" : "unsupported syntax"
  }
  return null
}
