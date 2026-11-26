/** What Add rule list's one field holds, read as Add source's is: text that is one line and an https URL is a list to fetch, and one line
 * that is an http URL, or text that is a Happ or INCY deeplink, is refused. Anything else is pasted, counted by its lines that say something, for the daemon to read or refuse. */
export type RuleText =
  | { kind: "empty" }
  | { kind: "url"; url: string }
  | { kind: "pasted"; entries: number }
  | { kind: "refused"; reason: string }

/** What the page says of a Happ or INCY deeplink where a URL belongs: it pins the lists it names, so it never refreshes. */
export const DEEPLINK_WORDS = "Deeplinks can't auto-update — paste the raw JSON profile URL instead"

/** Whether text is a Happ or INCY deeplink, as internal/rulelist's IsDeeplink reads it. */
export const isDeeplink = (text: string) => /^(happ|incy):\/\//i.test(text.replace(/^\uFEFF/, "").trim())

/** The lines the daemon reads an entry from: none that is blank, a comment, or a YAML payload header. */
const entryLines = (text: string) =>
  text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith("//") && !l.startsWith(";") && !l.startsWith("!") && l.toLowerCase() !== "payload:")

/** Counts entries in a pasted sing-box JSON rule-set, or 1 so the daemon can report a syntax refusal. */
function jsonEntryCount(text: string): number {
  try {
    const parsed = JSON.parse(text) as { rules?: { domain?: string | string[]; domain_suffix?: string | string[]; ip_cidr?: string | string[] }[] }
    if (Array.isArray(parsed?.rules)) {
      let n = 0
      for (const r of parsed.rules) {
        for (const f of [r?.domain, r?.domain_suffix, r?.ip_cidr]) n += Array.isArray(f) ? f.length : typeof f === "string" ? 1 : 0
      }
      if (n > 0) return n
    }
  } catch { /* Let the daemon report the syntax refusal. */ }
  return 1
}

/** How many entries pasted text says it has, before the daemon reads them. */
export const countEntries = (text: string) => {
  const trimmed = text.replace(/^\uFEFF/, "").trim()
  if (trimmed === "") return 0
  if (trimmed.startsWith("{")) return jsonEntryCount(trimmed)
  return entryLines(trimmed).length
}

export function readRuleText(text: string): RuleText {
  const trimmed = text.replace(/^\uFEFF/, "").trim()
  if (isDeeplink(trimmed)) return { kind: "refused", reason: DEEPLINK_WORDS }
  if (trimmed.startsWith("{")) return { kind: "pasted", entries: jsonEntryCount(trimmed) }
  const lines = entryLines(trimmed)
  if (lines.length === 0) return { kind: "empty" }
  if (lines.length === 1) {
    const [line] = lines
    if (/^http:\/\//i.test(line)) return { kind: "refused", reason: "Must start with https://" }
    if (/^https:\/\//i.test(line) && URL.canParse(line) && new URL(line).hostname) return { kind: "url", url: line }
  }
  return { kind: "pasted", entries: lines.length }
}
