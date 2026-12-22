import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { countEntries, deeplinkWords, isDeeplink, pastedName, readRuleText, startsList } from "./rule-text.ts"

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
      assert.deepEqual(readRuleText(text), { kind: "refused", reason: deeplinkWords() }, text)
      assert.equal(isDeeplink(text), true, text)
    }
    assert.equal(isDeeplink("https://lists.example/happ://x"), false)
    assert.deepEqual(readRuleText("https://lists.example/roscom.json"), { kind: "url", url: "https://lists.example/roscom.json" })
  })
})

describe("pasted entries' name", () => {
  test("is the first entry's host or range, its syntax dropped, and how many more", () => {
    assert.equal(pastedName("example.com"), "example.com")
    assert.equal(pastedName("example.com\nb.example\n1.1.1.1/32"), "example.com +2")
    assert.equal(pastedName("# ads\n||ads.example^\n"), "ads.example")
    assert.equal(pastedName("DOMAIN-SUFFIX,video.example"), "video.example")
    assert.equal(pastedName("0.0.0.0 tracker.example"), "tracker.example")
    assert.equal(pastedName("payload:\n  - '+.cdn.example'"), "cdn.example")
    assert.equal(pastedName('{"rules":[]}'), "", "a rule-set has no first entry to name")
  })
})

describe("a search that could start a list", () => {
  test("is a URL, a domain or an IPv4 range, and nothing else", () => {
    for (const text of ["example.com", " 1.1.1.0/24 ", "https://lists.example/ads.txt", "full:video.example", "Пример.рф", "例え。jp", "||例え。jp^", "WWW.example.com"]) assert.equal(startsList(text), true, text)
    for (const text of ["", "stream", "two words.example", "http://lists.example/a"]) assert.equal(startsList(text), false, text)
  })
})
