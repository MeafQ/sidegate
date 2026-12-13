import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { keys, refreshChanged, STALE_BY_KIND } from "./keys.ts"

/* Every kind internal/daemon's feed sends, read from its `change("kind", …)` calls. */
const daemon = new URL("../../../internal/daemon/", import.meta.url)
const sent = new Set(readdirSync(daemon).filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"))
  .flatMap((f) => [...readFileSync(new URL(f, daemon), "utf8").matchAll(/\bchange\("(\w+)"/g)].map((m) => m[1])))

test("every kind the daemon's feed sends refreshes only the reads it changes, never everything", () => {
  assert.ok(sent.size > 0, "the daemon's kinds are read")
  for (const kind of sent) assert.ok(STALE_BY_KIND[kind], `${kind} has no reads of its own, so it refreshes every read`)
  assert.deepEqual(Object.keys(STALE_BY_KIND).filter((kind) => !sent.has(kind)), [], "the page names no kind the daemon doesn't send")
})

test("WAN changes only refresh the state", () => {
  assert.deepEqual(STALE_BY_KIND.state, [keys.state])
})

test("a WAN event overtakes the first state read without cancelling another read", async (t) => {
  const client = new QueryClient()
  let resolveState!: (value: string) => void
  let resolveSettings!: (value: string) => void
  const first = new Promise<string>((resolve) => { resolveState = resolve })
  const other = new Promise<string>((resolve) => { resolveSettings = resolve })
  let reads = 0
  const view = new QueryObserver(client, { queryKey: keys.state, queryFn: () => ++reads === 1 ? first : Promise.resolve("down") })
  let settingsReads = 0
  const settings = new QueryObserver(client, { queryKey: keys.settings, queryFn: () => { settingsReads++; return other } })
  t.after(view.subscribe(() => {}))
  t.after(settings.subscribe(() => {}))
  const changed = refreshChanged(client, "state")
  resolveState("up")
  resolveSettings("kept")
  await changed
  assert.equal(view.getCurrentResult().data, "down")
  assert.equal(settings.getCurrentResult().data, "kept")
  assert.equal(settingsReads, 1)
})

test("a route's change refreshes the state and any destination test, and a list's its catalogs too", () => {
  assert.deepEqual(STALE_BY_KIND.route, [keys.state, keys.anyMatch])
  assert.deepEqual(STALE_BY_KIND.list, [keys.state, keys.anyCatalog, keys.anyMatch])
})
