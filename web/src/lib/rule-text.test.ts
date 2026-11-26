import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { countEntries, readRuleText } from "./rule-text.ts"

describe("Add rule list's one field", () => {
  test("is a URL when it is one https line, its space dropped", () => {
    assert.deepEqual(readRuleText("  https://lists.example/a.txt\n"), { kind: "url", url: "https://lists.example/a.txt" })
  })
  test("refuses one http line, and takes no URL for one among entries, which the daemon refuses by its line", () => {
    assert.deepEqual(readRuleText("http://lists.example/a"), { kind: "refused", reason: "Must start with https://" })
    assert.deepEqual(readRuleText("https://lists.example/a\nexample.com"), { kind: "pasted", entries: 2 })
    assert.deepEqual(readRuleText("https://"), { kind: "pasted", entries: 1 })
  })
  test("counts the lines that say something", () => {
    assert.deepEqual(readRuleText("# video\n! adguard\n; semi\npayload:\nexample.com\r\n\n// more\n1.1.1.1/32"), { kind: "pasted", entries: 2 })
    assert.equal(countEntries("# nothing"), 0)
    assert.deepEqual(readRuleText("\n # nothing\n"), { kind: "empty" })
    assert.deepEqual(readRuleText('{"version":2,"rules":[{"domain_suffix":["a.com","b.com"],"ip_cidr":"1.1.1.0/24"}]}'), { kind: "pasted", entries: 3 })
  })
})
