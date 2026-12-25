// api/match: which of the stored routes' rules, and a draft's, a destination meets.
import { parseEntry } from "../shared/route-entry.ts"
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import { destinationIn, destinationOf, isDomainEntry } from "./entries.ts"
import { on, type Endpoint, type Handler } from "./exchange.ts"
import { bytewise } from "./go.ts"
import { inIdOrder } from "./members.ts"
import { invalid, UNFORMED } from "./refusals.ts"
import { sliceAt, validSlice } from "./routes.ts"
import type { DraftMatch, MatchResponse, RouteMatch, StoredRule } from "./types.ts"

const MATCH = { query: "string", draft: { pointer: { rules: [{ id: "string", inline: ["string"], refs: [{ source: "string", slice: "string" }] }] } } } as const

const match: Handler = ({ s }, r) => {
  const input = r.read(MATCH)
  if (!input) return r.fail(UNFORMED)
  const dest = destinationOf(input.query)
  if (dest.refusal) return r.fail(dest.refusal)
  const { draft } = input
  if (draft && (!draft.rules || draft.rules.length > LIMITS.maxRules)) return r.fail(invalid("malformed", `A draft's rules is a list of at most ${LIMITS.maxRules}.`))
  /* As Go's verdictOf: each rule's entries, then what it refers to, the first to match winning. */
  const verdictOf = (rules: Pick<StoredRule, "inline" | "refs">[]): Omit<RouteMatch, "route" | "revision"> => {
    const v: Omit<RouteMatch, "route" | "revision"> = { winner: null, shadowed: [], earlierOtherKind: [], matchedRefs: [], matchedInline: [] }
    rules.forEach((x, ruleIndex) => {
      let [matched, other] = [false, false]
      for (const entry of x.inline) {
        const domain = isDomainEntry(entry)
        if (destinationIn(dest, domain ? { domains: [entry], ips: [] } : { domains: [], ips: [entry] })) {
          matched = true
          v.matchedInline.push({ ruleIndex, entry })
        }
        other ||= (dest.kind === "domain") !== domain
      }
      for (const { source, slice } of x.refs) {
        const sl = sliceAt(s, { source, slice })
        if (!sl) continue
        other ||= (dest.kind === "domain" ? sl.ipCount : sl.domainCount) > 0
        if (destinationIn(dest, sl)) {
          matched = true
          v.matchedRefs.push({ ruleIndex, source, slice })
        }
      }
      if (matched && v.winner === null) v.winner = ruleIndex
      else if (matched) v.shadowed.push(ruleIndex)
      if (other && v.winner === null) v.earlierOtherKind.push(ruleIndex)
    })
    return v
  }
  const slices = [...s.lists.values()].flatMap((l) => Object.entries(l.slices).map(([slice, sl]) => ({ source: l.id, slice, sl })))
    .toSorted((a, b) => bytewise(a.source, b.source) || bytewise(a.slice, b.slice))
  const out: MatchResponse = {
    kind: dest.kind, normalized: dest.normalized,
    matchedSlices: slices.filter(({ sl }) => destinationIn(dest, sl)).map(({ source, slice }) => ({ source, slice })),
    routes: inIdOrder(s.routes.values()).map((x) => ({ route: x.id, revision: x.revision, ...verdictOf(x.rules) })),
  }
  if (!draft?.rules) return r.json<MatchResponse>(200, out)
  const unloadedRefs: DraftMatch["unloadedRefs"] = []
  const faults: DraftMatch["faults"] = []
  const rules = draft.rules.map((x, ruleIndex) => {
    const inline: string[] = []
    for (const [entryIndex, entry] of (x.inline ?? []).entries()) {
      const read = parseEntry(entry)
      if (read.kind === "fault") faults.push({ ruleIndex, entryIndex, entry, fault: read.fault })
      else inline.push(read.at)
    }
    const refs = x.refs ?? []
    for (const ref of refs) {
      const l = s.lists.get(ref.source)
      if (!l || !validSlice(l, ref.slice) || !l.slices[ref.slice]) unloadedRefs.push({ ruleIndex, ...ref })
    }
    return { inline, refs }
  })
  r.json<MatchResponse>(200, { ...out, draft: { ...verdictOf(rules), unloadedRefs, faults } })
}

export const MATCHES: Endpoint[] = [on("POST", "api/match", match)]
