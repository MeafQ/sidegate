import { entryText, refConflict, refKey, refKind, refLabel, refTrouble, sameRef, typedEntry, type RefKind } from "@/lib/lists"
import type { DraftMatch, LeafExit, MatchResponse, MatchSourceView, RouteInput, RouteRuleInput, RouteView, RuleId, SliceRef } from "@/lib/schema"
import { MAX_INLINE_BYTES, MAX_INLINE_ENTRIES, MAX_REFS } from "@/lib/schema"
import { sameExit } from "@/lib/slots"

/* A route as its page edits it: one document, its name, its rules and its default, saved in one write under one If-Match. */

/** One rule as the page edits it: its own entries as typed, the slices it refers to, and its Exit, null until picked. `key` is the
 * page's alone and stays the rule's through every move and Save, so its card stays too; `id` is the daemon's, null
 * until it names the rule. */
export type DraftRule = { readonly key: string; readonly id: RuleId | null; readonly inline: readonly string[]; readonly refs: readonly SliceRef[]; readonly exit: LeafExit | null }

/** `default` is Everything else's Exit, null until picked: a new route of a profile whose default is a proxy waits for the owner's. */
export type RouteDraft = { readonly name: string; readonly default: LeafExit | null; readonly rules: readonly DraftRule[] }

/** The rule as sent: the daemon names one sent with no id. */
export const ruleInput = (r: DraftRule & { exit: LeafExit }): RouteRuleInput => ({ ...(r.id && { id: r.id }), inline: [...r.inline], refs: [...r.refs], exit: r.exit })

export const bodyOf = (draft: RouteDraft): RouteInput => {
  if (draft.default === null) throw new Error("Save waits for Everything else's Exit")
  return {
    name: draft.name.trim(),
    default: draft.default,
    rules: draft.rules.map((r) => {
      if (r.exit === null) throw new Error("Save waits for every rule's Exit")
      return ruleInput({ ...r, exit: r.exit })
    }),
  }
}

/** What a draft still lacks before it can be saved, the first one down the page: a rule with nothing to match, or with no Exit, or
 * Everything else with no Exit. */
export type Missing = { readonly at: number; readonly what: "matches" | "exit" } | { readonly at: "default"; readonly what: "exit" } | null

/** A rule with nothing to match yet. */
export const matchless = (r: DraftRule) => r.inline.length === 0 && r.refs.length === 0

export function missingOf({ rules, default: fallback }: Pick<RouteDraft, "rules" | "default">): Missing {
  for (const [at, r] of rules.entries()) {
    if (matchless(r)) return { at, what: "matches" }
    if (r.exit === null) return { at, what: "exit" }
  }
  return fallback === null ? { at: "default", what: "exit" } : null
}

/** Whether a rule's own entries are within what one rule holds. */
export const inlineRoom = (inline: readonly string[]) => ({ entries: MAX_INLINE_ENTRIES - inline.length, bytes: MAX_INLINE_BYTES - new TextEncoder().encode(inline.join("\n")).length })
export const refRoom = (refs: readonly SliceRef[]) => MAX_REFS - refs.length

/** A typed entry as the core stores it, so a match test's `matchedInline` finds it: `domain:` before a domain, a single address as its
 * /32, both lower case. Only what `typedEntry` reads as an entry has one. */
export function coreEntry(typed: string): string | null {
  const t = typedEntry(typed)
  if (t.kind === "fault") return null
  const raw = typed.trim().toLowerCase()
  if (raw.startsWith("full:")) return raw
  let bare = raw.replace(/^domain:/, "").replace(/^\|\|(.*)\^$/, "$1").replace(/^\+\./, "")
  const rule = /^(domain-suffix|domain|host-suffix|host|ip-cidr),([^,]+)/.exec(bare)
  if (rule) bare = rule[2] ?? ""
  bare = bare.trim().replace(/\.$/, "")
  if (t.kind === "ipv4") return bare.includes("/") ? bare : `${bare}/32`
  return `domain:${bare}`
}

/** Whether `typed` is the entry a match named, as the core stores it. */
export const sameEntry = (typed: string, stored: string) => typed === stored || coreEntry(typed) === stored || entryText(typed) === entryText(stored)

/** One rule's part in a match test of the draft. */
export type RuleVerdict = {
  readonly state: "won" | "shadowed" | "missed"
  readonly refs: ReadonlySet<string>
  readonly inline: ReadonlySet<number>
  readonly unloaded: ReadonlySet<string>
  readonly faults: ReadonlyMap<number, "invalid" | "private" | "ipv6">
}

/** A match test drawn on the draft's rules: each rule's part, by index, and what Everything else says. */
export type Drawn = { readonly kind: "domain" | "ipv4"; readonly normalized: string; readonly winner: number | null; readonly rules: readonly RuleVerdict[]; readonly earlierOtherKind: readonly number[] }

export function drawnOf(response: MatchResponse, rules: readonly DraftRule[]): Drawn | null {
  const d: DraftMatch | undefined = response.draft
  if (!d) return null
  return {
    kind: response.kind,
    normalized: response.normalized,
    winner: d.winner,
    earlierOtherKind: d.earlierOtherKind,
    rules: rules.map((rule, i) => ({
      state: d.winner === i ? "won" : d.shadowed.includes(i) ? "shadowed" : "missed",
      refs: new Set(d.matchedRefs.filter((m) => m.ruleIndex === i).map(refKey)),
      inline: new Set(rule.inline.flatMap((typed, at) => (d.matchedInline.some((m) => m.ruleIndex === i && sameEntry(typed, m.entry)) ? [at] : []))),
      unloaded: new Set(d.unloadedRefs.filter((m) => m.ruleIndex === i).map(refKey)),
      faults: new Map(d.faults.filter((f) => f.ruleIndex === i).map((f) => [f.entryIndex, f.fault])),
    })),
  }
}

/** A rule's items in words, for its match box and for text search: its refs, troubled first, then its own entries. `ref` names a
 * ref's slice and `kind` what its ruleset is, `at` an entry's place among the rule's own. */
export type Item = { readonly key: string; readonly label: string; readonly mono: boolean; readonly trouble: ReturnType<typeof refTrouble> }
  & ({ readonly ref: SliceRef; readonly kind: RefKind; readonly at: null } | { readonly ref: null; readonly kind: null; readonly at: number })

export function itemsOf(rule: DraftRule, lists: readonly MatchSourceView[]): Item[] {
  const refs = rule.refs.map((ref): Item => {
    const list = lists.find((l) => l.id === ref.source)
    return { key: `ref:${refKey(ref)}`, label: refLabel(ref, lists), mono: list?.kind !== "manual" && ref.slice !== "", trouble: refTrouble(ref, lists), ref, kind: refKind(ref, lists), at: null }
  })
  const rank = (i: Item) => (i.trouble?.tone === "bad" ? 0 : i.trouble ? 1 : 2)
  return [...refs.toSorted((a, b) => rank(a) - rank(b)), ...rule.inline.map((e, at): Item => ({ key: `in:${at}`, label: entryText(e), mono: true, trouble: null, ref: null, kind: null, at }))]
}

/** Whether a rule holds `query` in its words, for text search. */
export const ruleHas = (rule: DraftRule, lists: readonly MatchSourceView[], query: string) => {
  const q = query.trim().toLowerCase()
  return q !== "" && itemsOf(rule, lists).some((i) => i.label.toLowerCase().includes(q))
}

/** Where a ref already stands in the route, as rule `at`'s menu reads it: in that rule, which a pick takes out again, or in another
 * rule, by its number. */
export type Held = { readonly kind: "here" } | { readonly kind: "elsewhere"; readonly n: number }

export function refHeld(ref: SliceRef, rules: readonly DraftRule[], at: number): Held | null {
  if (rules[at]?.refs.some((r) => sameRef(r, ref))) return { kind: "here" }
  const i = rules.findIndex((rule) => refConflict(ref, rule.refs) === "inRoute")
  return i < 0 ? null : { kind: "elsewhere", n: i + 1 }
}

/** Whether a rule is as stored: the same entries, refs and Exit, so its live status stands for it. */
export function unchanged(rule: DraftRule, stored: RouteView | null): boolean {
  const was = stored?.rules.find((r) => r.id === rule.id)
  if (!was || rule.exit === null) return false
  return sameExit(was.exit, rule.exit) && was.refs.length === rule.refs.length && was.refs.every((r, i) => sameRef(r, rule.refs[i] as SliceRef))
    && was.inline.length === rule.inline.length && was.inline.every((e, i) => sameEntry(rule.inline[i] as string, e))
}
