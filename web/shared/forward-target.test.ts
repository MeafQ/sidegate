import assert from "node:assert/strict"
import { test } from "node:test"
import { validForwardTarget } from "./forward-target.ts"

test("forward targets match Go host labels and IPv4 global unicast", () => {
  for (const target of ["NAS", "host.1", "Example-1.test", "192.168.1.5", "0.0.0.1", "240.0.0.1", "a".repeat(63)]) {
    assert.ok(validForwardTarget(target), target)
  }
  for (const target of ["", "0", "1.2.3", "01.2.3.4", "256.0.0.1", "0.0.0.0", "127.0.0.1", "169.254.1.1", "224.1.1.1",
    "255.255.255.255", "::1", "::ffff:192.168.0.1", "a..b", ".test", "test.", "a-", "-a", "a_b", "a".repeat(64), "abc.".repeat(63) + "cd"]) {
    assert.equal(validForwardTarget(target), false, target)
  }
})
