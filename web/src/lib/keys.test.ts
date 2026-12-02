import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { keys, STALE_BY_KIND } from "./keys.ts"

/* Every kind internal/daemon's feed sends, read from its `change("kind", …)` calls. */
const daemon = new URL("../../../internal/daemon/", import.meta.url)
const sent = new Set(readdirSync(daemon).filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"))
  .flatMap((f) => [...readFileSync(new URL(f, daemon), "utf8").matchAll(/\bchange\("(\w+)"/g)].map((m) => m[1])))

test("every kind the daemon's feed sends refreshes only the reads it changes, never everything", () => {
  assert.ok(sent.size > 0, "the daemon's kinds are read")
  for (const kind of sent) assert.ok(STALE_BY_KIND[kind], `${kind} has no reads of its own, so it refreshes every read`)
  assert.deepEqual(Object.keys(STALE_BY_KIND).filter((kind) => !sent.has(kind)), [], "the page names no kind the daemon doesn't send")
})

test("a route's change refreshes the state and any destination test, and a list's its catalogs too", () => {
  assert.deepEqual(STALE_BY_KIND.route, [keys.state, keys.anyMatch])
  assert.deepEqual(STALE_BY_KIND.list, [keys.state, keys.anyCatalog, keys.anyMatch])
})
