import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { ALL_COUNTRIES, COUNTRY_REGIONS, hasRegion, matchedRegion, toggleRegion, type CountryRegion } from "./countries.ts"

const FLAGS = new Set(readdirSync(fileURLToPath(new URL("../../node_modules/circle-flags/flags/", import.meta.url))))
const NAMES = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" })

function region(label: string): CountryRegion {
  const found = COUNTRY_REGIONS.find((r) => r.label === label)
  assert.ok(found, `${label} is offered`)
  return found
}
const [EUROPE, EU, ASIA, MIDDLE_EAST] = ["Europe", "EU", "Asia", "Middle East"].map(region)
const sorted = (codes: readonly string[]) => codes.toSorted()

describe("the countries", () => {
  test("are ISO's 249 and Kosovo, and none of the codes that name no country", () => {
    assert.equal(ALL_COUNTRIES.length, 250)
    assert.ok(ALL_COUNTRIES.includes("XK"))
    for (const code of ["XX", "ZZ", "EU", "UN", "EZ", "XA", "XB", "UK", "SU", "YU", "AN", "IC"]) assert.ok(!ALL_COUNTRIES.includes(code), code)
  })
  for (const [label, codes] of [["ALL_COUNTRIES", ALL_COUNTRIES], ...COUNTRY_REGIONS.map((r) => [r.label, r.codes] as const)] as const) {
    test(`${label}: each code is two capital letters, listed once, with a name and a flag`, () => {
      assert.equal(new Set(codes).size, codes.length)
      for (const code of codes) {
        assert.match(code, /^[A-Z]{2}$/)
        assert.ok(NAMES.of(code), `${code} has a name`)
        assert.ok(FLAGS.has(`${code.toLowerCase()}.svg`), `${code} has a flag`)
      }
    })
  }
})

describe("the regions", () => {
  test("are EU, then the world's parts from Europe on, every one of their countries offered", () => {
    assert.deepEqual(COUNTRY_REGIONS.map((r) => [r.label, r.codes.length]), [["EU", 27], ["Europe", 46], ["North America", 23], ["South America", 12], ["Asia", 27], ["Middle East", 15], ["Oceania", 14], ["Africa", 54]])
    for (const { codes } of COUNTRY_REGIONS) assert.deepEqual(codes.filter((code) => !ALL_COUNTRIES.includes(code)), [])
  })
  test("EU is 27 countries of Europe's, and Europe has more", () => {
    assert.equal(EU.codes.length, 27)
    assert.deepEqual(EU.codes.filter((code) => !EUROPE.codes.includes(code)), [])
    assert.ok(EUROPE.codes.length > EU.codes.length)
  })
  test("but for EU in Europe, no country is in two", () => {
    const codes = COUNTRY_REGIONS.filter((r) => r !== EU).flatMap((r) => r.codes)
    assert.equal(new Set(codes).size, codes.length)
  })
  test("Europe has Kosovo, and Asia is its east and south, the Middle East a region of its own", () => {
    assert.ok(EUROPE.codes.includes("XK"))
    for (const code of ["JP", "IN", "SG", "TW"]) assert.ok(ASIA.codes.includes(code), code)
    for (const code of ["AE", "IL", "TR", "SA"]) assert.deepEqual([MIDDLE_EAST.codes.includes(code), ASIA.codes.includes(code)], [true, false], code)
  })
})

describe("hasRegion", () => {
  test("needs every country of it, whatever else is selected", () => {
    assert.equal(hasRegion(["JP", ...EU.codes], EU), true)
    assert.equal(hasRegion(EU.codes.slice(1), EU), false)
    assert.equal(hasRegion([], EU), false)
    assert.equal(hasRegion(EUROPE.codes, EU), true, "Europe holds EU")
  })
})

describe("toggleRegion", () => {
  test("adds what is missing, each country once, after what was selected", () => {
    const on = toggleRegion(["JP", "DE"], EU)
    assert.deepEqual(on.slice(0, 2), ["JP", "DE"])
    assert.deepEqual(sorted(on), sorted(["JP", ...EU.codes]))
  })
  test("takes a whole region out and leaves the rest", () => {
    assert.deepEqual(toggleRegion(["JP", ...EU.codes, "US"], EU), ["JP", "US"])
    assert.deepEqual(sorted(toggleRegion(EUROPE.codes, EU)), sorted(EUROPE.codes.filter((code) => !EU.codes.includes(code))))
  })
  test("twice over gives back a selection that held none of it", () => {
    for (const r of COUNTRY_REGIONS) assert.deepEqual(toggleRegion(toggleRegion(["KZ", "GE"], r), r), ["KZ", "GE"], r.label)
  })
  test("changes nothing it is given", () => {
    const selected = ["JP", "DE"]
    toggleRegion(selected, EU)
    toggleRegion(selected, ASIA)
    assert.deepEqual(selected, ["JP", "DE"])
    assert.equal(EU.codes.length, 27)
  })
})

describe("matchedRegion", () => {
  test("is the region a selection is exactly, in any order", () => {
    for (const r of COUNTRY_REGIONS) {
      assert.equal(matchedRegion(r.codes), r)
      assert.equal(matchedRegion(r.codes.toReversed()), r)
    }
  })
  test("is null with a country more, a country less, one swapped for another, or none", () => {
    for (const { codes } of COUNTRY_REGIONS) {
      assert.equal(matchedRegion([...codes, "KZ"]), null)
      assert.equal(matchedRegion(codes.slice(1)), null)
      assert.equal(matchedRegion([...codes.slice(1), "KZ"]), null)
      assert.equal(matchedRegion([...codes.slice(1), codes[1]]), null, "one listed twice fills no gap")
    }
    assert.equal(matchedRegion([]), null)
  })
})
