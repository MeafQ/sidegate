import assert from "node:assert/strict"
import { test } from "node:test"
import { drawnOf } from "./route-draft.ts"

test("a draft highlights only the matched canonical entries", () => {
  const inline = ["DOMAIN,x.example", "*.x.example", "IP-CIDR,203.0.113.7/24", "203.0.113.7", "domain:lan"]
  const rules = [{ key: "1", id: null, refs: [], inline, exit: null }]
  for (const [index, entry] of ["full:x.example", "domain:x.example", "203.0.113.0/24", "203.0.113.7/32", "domain:lan"].entries()) {
    const drawn = drawnOf({
      kind: entry.includes("/") ? "ipv4" : "domain", normalized: entry, routes: [], matchedSlices: [],
      draft: { winner: 0, matchedInline: [{ ruleIndex: 0, entry }], shadowed: [], earlierOtherKind: [], matchedRefs: [], unloadedRefs: [], faults: [] },
    }, rules)
    assert.deepEqual(drawn?.rules[0].inline, new Set([index]), entry)
  }
})
