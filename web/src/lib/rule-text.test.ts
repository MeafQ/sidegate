import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { countEntries, DEEPLINK_WORDS, isDeeplink, readRuleText } from "./rule-text.ts"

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
  test("refuses a Happ or INCY deeplink at once, whatever its case, and takes none for an https URL that names one", () => {
    for (const text of ["happ://routing/onadd/eyJOYW1lIjoiUiJ9", " INCY://routing/add/x\n", "\uFEFFhapp://x"]) {
      assert.deepEqual(readRuleText(text), { kind: "refused", reason: DEEPLINK_WORDS }, text)
      assert.equal(isDeeplink(text), true, text)
    }
    assert.equal(isDeeplink("https://lists.example/happ://x"), false)
    assert.deepEqual(readRuleText("https://lists.example/roscom.json"), { kind: "url", url: "https://lists.example/roscom.json" })
  })
})
