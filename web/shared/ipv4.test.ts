import assert from "node:assert/strict"
import { test } from "node:test"
import { allowsAll } from "./ipv4.ts"

test("a list takes a whole network by all its subnets, in one entry or several, as Go's CoversAll does", () => {
  for (const [allow, subnets, want] of [
    [[], [], true],
    [["192.168.1.0/24"], [], false],
    [["192.168.1.0/24", "192.168.20.9/32"], ["192.168.1.0/24"], true],
    [["192.168.1.0/24", "192.168.20.9/32"], ["192.168.20.0/24"], false],
    [["192.168.1.0/25", "192.168.1.128/25"], ["192.168.1.0/24"], true],
    [["192.168.1.0/25", "192.168.1.128/26"], ["192.168.1.0/24"], false],
    [["0.0.0.0/0"], ["192.168.1.0/24"], true],
    [["192.168.1.0/24"], ["192.168.1.0/24", "10.0.0.0/24"], false],
  ] as const) assert.equal(allowsAll(allow, subnets), want, `${allow} on ${subnets}`)
})
