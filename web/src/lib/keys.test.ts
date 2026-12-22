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

/** A query of `key` on screen, whose reads the test answers in the order they were asked. */
function shown(t: { after: (fn: () => void) => void }, client: QueryClient, queryKey: readonly unknown[]) {
  const reads: { answer: (value: string) => void; signal: AbortSignal }[] = []
  const observer = new QueryObserver<string>(client, { queryKey, queryFn: ({ signal }) => new Promise((answer) => { reads.push({ answer, signal }) }) })
  t.after(observer.subscribe(() => {}))
  return { reads, data: () => observer.getCurrentResult().data }
}
const settled = () => new Promise((resolve) => setImmediate(resolve))

test("changes that come while a read is out let it land and share one read after it, whatever else is being read", async (t) => {
  const client = new QueryClient()
  const state = shown(t, client, keys.state)
  const settings = shown(t, client, keys.settings)
  const changes = [refreshChanged(client, "state"), refreshChanged(client, "slot"), refreshChanged(client, "state")]
  await settled()
  assert.equal(state.reads.length, 1, "the read out isn't cancelled, and nothing is asked beside it")
  state.reads[0].answer("up")
  await settled()
  assert.equal(state.data(), "up", "it lands, though it may predate the changes")
  assert.equal(state.reads.length, 2, "and one more is asked after it")
  state.reads[1].answer("down")
  await Promise.all(changes)
  assert.equal(state.data(), "down")
  assert.equal(state.reads.length, 2)
  settings.reads[0].answer("kept")
  await settled()
  assert.equal(settings.data(), "kept")
  assert.equal(settings.reads.length, 1)
})

test("a steady run of changes faster than the reads still lands every read", async (t) => {
  const client = new QueryClient()
  const state = shown(t, client, keys.state)
  for (let n = 0; n < 5; n++) {
    void refreshChanged(client, "state")
    void refreshChanged(client, "state")
    state.reads[n].answer(`read ${n}`)
    await settled()
    assert.equal(state.data(), `read ${n}`)
  }
  assert.ok(state.reads.every(({ signal }) => !signal.aborted))
})

test("a gap in the feed cancels the reads out from before it and asks for every read afresh", async (t) => {
  const client = new QueryClient()
  const state = shown(t, client, keys.state)
  const settings = shown(t, client, keys.settings)
  const resync = refreshChanged(client)
  await settled()
  assert.deepEqual([state, settings].map(({ reads }) => reads.map(({ signal }) => signal.aborted)), [[true, false], [true, false]])
  state.reads[1].answer("now")
  settings.reads[1].answer("now")
  await resync
  assert.deepEqual([state.data(), settings.data()], ["now", "now"])
})

test("a hidden page marks the servers a measurement changed and reads them once a change, or the page shown again, asks", async (t) => {
  const client = new QueryClient()
  const servers = shown(t, client, keys.servers)
  servers.reads[0].answer("before")
  await settled()
  const query = client.getQueryCache().find({ queryKey: keys.servers })
  await refreshChanged(client, "analytics", false)
  assert.equal(servers.reads.length, 1, "nothing is read while no one looks")
  assert.equal(query?.isStale(), true, "TanStack reads a stale query again as the page is shown")
  void refreshChanged(client, "catalogue", false)
  assert.equal(servers.reads.length, 2, "servers listed or gone are read at once")
  void refreshChanged(client, "analytics", false)
  servers.reads[1].answer("after")
  await settled()
  assert.equal(servers.reads.length, 2)
  assert.equal(query?.isStale(), true, "a measurement that came during the read keeps it marked")
})

test("a route's change refreshes the state and any destination test, and a list's its catalogs too", () => {
  assert.deepEqual(STALE_BY_KIND.route, [keys.state, keys.anyMatch])
  assert.deepEqual(STALE_BY_KIND.list, [keys.state, keys.anyCatalog, keys.anyMatch])
})
