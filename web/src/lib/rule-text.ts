/** What Add rule list's one field holds, read as Add source's is: text that is one line and an https URL is a list to fetch, and one line
 * that is an http URL is refused. Anything else is pasted, counted by its lines that say something, for the daemon to read or refuse. */
export type RuleText =
  | { kind: "empty" }
  | { kind: "url"; url: string }
  | { kind: "pasted"; entries: number }
  | { kind: "refused"; reason: string }

/** The lines the daemon reads an entry from: none that is blank or a comment. */
const entryLines = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith("//"))

/** How many entries pasted text says it has, before the daemon reads them. */
export const countEntries = (text: string) => entryLines(text).length

export function readRuleText(text: string): RuleText {
  const lines = entryLines(text)
  if (lines.length === 0) return { kind: "empty" }
  if (lines.length === 1) {
    const [line] = lines
    if (/^http:\/\//i.test(line)) return { kind: "refused", reason: "Must start with https://" }
    if (/^https:\/\//i.test(line) && URL.canParse(line) && new URL(line).hostname) return { kind: "url", url: line }
  }
  return { kind: "pasted", entries: lines.length }
}
