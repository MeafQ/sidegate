import { MAX_SELECTED_TAGS, type RuleListBundle, type RuleListTag, type RuleSourceRead } from "./schema.ts"

/** The name a tag is matched and stored by, internal/rulelist's TagKey. */
export const tagKey = (name: string) => name.trim().toLowerCase()

/** The tags a write sends of those picked: each by its key, once, sorted, as the daemon stores them. */
export const tagKeys = (picked: readonly string[]): string[] => [...new Set(picked.map(tagKey))].toSorted()

/** The picked tags with `tag` ticked or not. A tick past MAX_SELECTED_TAGS picks nothing more. */
export function toggled(picked: readonly string[], tag: string, on: boolean): string[] {
  const key = tagKey(tag)
  if (!on) return picked.filter((t) => t !== key)
  if (picked.includes(key) || picked.length >= MAX_SELECTED_TAGS) return [...picked]
  return [...picked, key]
}

/** The picked tags a read keeps: those its bundle holds, and none of a URL that holds one list. `picked` itself when it keeps all. */
export function keptTags(picked: readonly string[], found: RuleSourceRead): readonly string[] {
  if (found.format === "single" || found.format === "profile") return picked.length === 0 ? picked : []
  const held = new Set(found.tags.map((t) => tagKey(t.name)))
  return picked.every((t) => held.has(t)) ? picked : picked.filter((t) => held.has(t))
}

/** The picked tags with every one of `shown` ticked too, in their order, up to MAX_SELECTED_TAGS. */
/** Whether every tag shown fits beside those picked, so Select all takes them all rather than some cut off at the cap. */
export const shownFit = (picked: readonly string[], shown: readonly RuleListTag[]) => new Set([...picked, ...shown.map((t) => tagKey(t.name))]).size <= MAX_SELECTED_TAGS

export function withShown(picked: readonly string[], shown: readonly RuleListTag[]): string[] {
  const out = [...picked]
  for (const tag of shown) {
    if (out.length >= MAX_SELECTED_TAGS) break
    const key = tagKey(tag.name)
    if (!out.includes(key)) out.push(key)
  }
  return out
}

/** The tags whose name holds what the filter says, in any casing. */
export const filterTags = (tags: readonly RuleListTag[], words: string): RuleListTag[] => {
  const want = words.trim().toLowerCase()
  return want === "" ? [...tags] : tags.filter((t) => t.name.toLowerCase().includes(want))
}

/** What a bundle's tags hold: domains in a geosite.dat, IPv4 ranges in a geoip.dat. */
export const tagUnit = (format: RuleListBundle["format"]) => (format === "geoip" ? { one: "IP", many: "IPs" } : { one: "domain", many: "domains" })

/** How many entries one tag holds, as its row counts it. */
export const tagEntries = (format: RuleListBundle["format"], tag: RuleListTag) => (format === "geoip" ? tag.ips : tag.domains)

/** The entries the picked tags hold together, at most: a domain two tags hold is one entry of the list. */
export function pickedEntries(bundle: RuleListBundle, picked: readonly string[]): number {
  const keys = new Set(picked)
  return bundle.tags.reduce((n, tag) => (keys.has(tagKey(tag.name)) ? n + tagEntries(bundle.format, tag) : n), 0)
}

/** A name for a list of the picked tags, for a Name the owner hasn't typed: the first tag's, capitalized, and how many more. */
export function suggestedName(picked: readonly string[]): string {
  const [first] = picked
  if (first === undefined) return ""
  const head = first.charAt(0).toUpperCase() + first.slice(1)
  return picked.length > 1 ? `${head} +${picked.length - 1}` : head
}

/** A bundle list's tags as its row says them, cut to `room` characters: "netflix, youtube", or "3 tags". */
export function tagSummary(tags: readonly string[], room = 28): string {
  const all = tags.join(", ")
  return all.length <= room ? all : `${tags.length} tags`
}
