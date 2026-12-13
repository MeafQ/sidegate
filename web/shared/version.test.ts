import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { above, parseRelease } from "./version.ts"

const table = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../internal/version/testdata/${name}`, import.meta.url), "utf8")) as T

test("About and the demo daemon take the same tags as the updater", () => {
  for (const { tag, release } of table<{ tag: string; release: boolean }[]>("release-tags.json")) {
    const parsed = parseRelease(tag)
    assert.equal(parsed !== null, release, JSON.stringify(tag))
    if (parsed) assert.equal(parsed.candidate !== null, tag.includes("-rc."), JSON.stringify(tag))
  }
  assert.deepEqual(parseRelease("v0.4.0-rc.12"), { core: [0, 4, 0], candidate: 12 })
  assert.deepEqual(parseRelease("v0.4.0"), { core: [0, 4, 0], candidate: null })
})

test("releases order as the updater orders them", () => {
  const order = table<string[]>("ascending.json")
  assert.ok(order.length > 1)
  for (const [i, a] of order.entries()) {
    for (const [j, b] of order.entries()) assert.equal(above(a, b), i > j, `above(${a}, ${b})`)
  }
  assert.ok(!above("v0.10.0", "dev-1234"))
  assert.ok(!above("dev-1234", "v0.10.0"))
})
