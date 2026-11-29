// The page end to end against the fake daemon: `SearchField`, the one search and filter field, on every page that narrows a list
// by it, its keys, where the focus goes, and its sizes under a finger.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { ruleList, ruleView, seedRules, slotView, splitRouteView } from "./fake-daemon.mjs"
import { daemon, open, opened, rowOf, servePage, tile, until } from "./page-harness.mjs"

servePage()

const US = ruleList("us", "US streaming", "video.example\n1.1.1.1/32\n")
const ADS = ruleList("ads", "Ads", "ads.example\n")
const GEO_URL = "https://cdn.example/v2fly/geosite.dat"
const main = (page) => page.locator("[data-slot=main]")
const focused = (locator) => locator.evaluate((el) => el === document.activeElement)
/** A coarse pointer, as a phone's finger. */
const coarse = async (page) => {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
}
/** Its laid-out height, whatever a menu's opening zoom scales it by. */
const heightOf = (locator) => locator.evaluate((el) => el.offsetHeight)
/** The × 's hit area under a finger, and whether every point of its 44px square, and none past `within`, resolves to it. */
const hitArea = (clear, within) => clear.evaluate((el, holder) => {
  const b = el.getBoundingClientRect()
  const after = getComputedStyle(el, "::after")
  const [w, h] = [parseFloat(after.width), parseFloat(after.height)]
  /* Placed from the padding box, inside its border. */
  const left = b.left + el.clientLeft + parseFloat(after.left)
  const top = b.top + b.height / 2 - h / 2
  const box = el.closest(holder)?.getBoundingClientRect()
  const points = [[left + 1, top + 1], [left + w - 1, top + 1], [left + 1, top + h - 1], [left + w - 1, top + h - 1], [b.left + b.width / 2, b.top + b.height / 2]]
  return {
    width: Math.round(w), height: Math.round(h),
    resolves: points.every(([x, y]) => el.contains(document.elementFromPoint(x, y))),
    inside: !box || (left >= box.left && left + w <= box.right),
  }
}, within)

describe("a search field", () => {
  test("collapsible on All servers: Escape empties it and keeps the keys in it, Escape again folds it into Search with the keys on Search", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Frankfurt").waitFor()
      const button = page.getByRole("button", { name: "Search", exact: true })
      await button.click()
      const search = page.getByRole("textbox", { name: "Search servers" })
      assert.ok(await focused(search), "Search opens the field with the keys in it")
      await page.keyboard.type("zz")
      await page.getByText("No match", { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      assert.equal(await search.inputValue(), "", "Escape empties it")
      assert.ok(await focused(search), "and keeps the keys in it, open")
      await page.keyboard.press("Escape")
      await until(() => focused(button), "Escape on the empty field folds it into Search, with the keys on it")
      assert.equal(await search.count(), 0)
    } finally {
      await close()
    }
  })

  test("restored from the address, its × empties it and leaves the field open with the keys in it, never on the body", async () => {
    const { page, close } = await open("servers?q=frank", { width: 1280 })
    try {
      const search = page.getByRole("textbox", { name: "Search servers" })
      await until(async () => (await search.inputValue()) === "frank", "the search restored")
      assert.equal(await focused(search), false, "restored, it takes no keys")
      await page.getByRole("button", { name: "Clear search", exact: true }).click()
      await until(async () => (await search.inputValue()) === "", "× empties it")
      assert.ok(await focused(search), "the keys in the field, which stays open")
      await page.keyboard.type("par")
      await until(async () => (await page.locator("tbody tr").count()) === 1, "typing goes on in it")
    } finally {
      await close()
    }
  })

  test("on Rule lists, No match's Clear gives the keys to Search", async () => {
    daemon.set(seedRules(US, ADS))
    const { page, close } = await open("rule-lists", { width: 1280 })
    try {
      const search = main(page).getByRole("textbox", { name: "Search rule lists" })
      await search.fill("zzzz")
      const line = main(page).locator("[data-slot=table-line]")
      await line.getByRole("button", { name: "Clear", exact: true }).click()
      assert.equal(await search.inputValue(), "")
      assert.ok(await focused(search), "the keys on Search")
    } finally {
      await close()
    }
  })

  test("a bundle's tag filter at 320px wraps Select all and Clear under it, and its × keeps the keys in it", async () => {
    const { page, close } = await open("rule-lists", { width: 320, height: 800 })
    try {
      await main(page).getByRole("button", { name: "Add rule list" }).click()
      const pane = page.getByRole("complementary", { name: "List inspector" })
      await pane.getByRole("textbox", { name: "URL or entries" }).fill(GEO_URL)
      const filter = pane.getByPlaceholder(/^Filter \d+ tags…$/)
      await filter.waitFor()
      const row = filter.locator("xpath=../..")
      const [field, all, clear] = [await filter.locator("xpath=..").boundingBox(), await row.getByRole("button", { name: "Select all" }).boundingBox(), await row.getByRole("button", { name: "Clear", exact: true }).boundingBox()]
      assert.ok(all.y >= field.y + field.height, "Select all on a line of its own under the filter")
      assert.ok(field.width >= 192, `the filter keeps its 12rem: ${field.width}`)
      assert.ok(clear.x + clear.width <= field.x + field.width + 1, "Clear ends at the filter's right edge")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, "no horizontal overflow")
      await filter.fill("net")
      await pane.getByRole("button", { name: "Clear filter" }).click()
      assert.equal(await filter.inputValue(), "")
      assert.ok(await focused(filter), "the keys in the filter")
    } finally {
      await close()
    }
  })

  test("a split route's tester: Enter on Clear test empties it and gives the keys back to it", async () => {
    daemon.set(seedRules(US, ADS))
    const sr = splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "direct" }, rules: [{ id: "r1", list: "us", exit: { kind: "direct" } }] }, ["tv"])
    const splits = new Map([["sr-tv", sr]])
    const tv = { ...slotView("tv", 1, { name: "Apple TV", exit: { kind: "split", split: "sr-tv" }, default: { kind: "direct" }, rules: [ruleView("r1", "us", { kind: "direct" })] }, splits), createdAt: new Date(Date.now() + 60_000).toISOString() }
    daemon.set({ splitRoutes: splits, slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
    const { page, close } = await open("split-routes/sr-tv", { width: 1280 })
    try {
      const query = main(page).getByRole("textbox", { name: "Test a domain or IPv4" })
      await query.fill("video.example")
      await page.keyboard.press("Tab")
      const clear = main(page).getByRole("button", { name: "Clear test" })
      assert.ok(await focused(clear), "one Tab from the field reaches Clear test")
      await page.keyboard.press("Enter")
      assert.equal(await query.inputValue(), "")
      assert.ok(await focused(query), "the keys back in the field")
    } finally {
      await close()
    }
  })

  test("a menu's search has the field's focus ring, and on a coarse pointer stands 36px tall with a 44px × inside the menu", async () => {
    {
      const { page, close } = await open("", { width: 1280 })
      try {
        await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).click()
        const menu = opened(page)
        const search = menu.locator("[cmdk-input]")
        await until(() => focused(search), "the search has the keys")
        const ring = await menu.locator("[data-slot=input-group]").evaluate((el) => getComputedStyle(el).boxShadow)
        assert.notEqual(ring, "none", "the field's ring shows around the search")
      } finally {
        await close()
      }
    }
    const { page, close } = await open("", { width: 390, height: 844, touch: true })
    try {
      await coarse(page)
      await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = opened(page)
      await menu.locator("[cmdk-input]").fill("Block")
      /* Measured where the menu's opening zoom ends. */
      await menu.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      assert.equal(await heightOf(menu.locator("[data-slot=input-group]")), 36, "the search 36px tall")
      const area = await hitArea(menu.getByRole("button", { name: "Clear search" }), "[data-slot=popover-content]")
      assert.ok(area.width >= 44 && area.height >= 44, `the × reaches 44px: ${area.width}×${area.height}`)
      assert.ok(area.resolves, "every corner of it presses the ×")
      assert.ok(area.inside, "within the menu")
    } finally {
      await close()
    }
  })

  test("on a coarse pointer All servers' Search, its field, its × and Filter stand 36px, the × reaching 44px short of its neighbours", async () => {
    const { page, close } = await open("servers", { width: 390, height: 844, touch: true })
    try {
      await coarse(page)
      await rowOf(page, "Frankfurt").waitFor()
      const button = page.getByRole("button", { name: "Search", exact: true })
      assert.equal(await heightOf(button), 36, "Search 36px")
      assert.equal(await heightOf(page.getByRole("button", { name: "Filter", exact: true })), 36, "Filter 36px, as tall as Search")
      await button.click()
      await page.getByRole("textbox", { name: "Search servers" }).fill("fr")
      assert.equal(await heightOf(page.locator("[data-slot=main] [data-slot=input-group]")), 36, "the field 36px")
      const area = await hitArea(page.getByRole("button", { name: "Clear search", exact: true }), "[data-slot=main]")
      assert.ok(area.width >= 44 && area.height >= 44, `the × reaches 44px: ${area.width}×${area.height}`)
      assert.ok(area.resolves && area.inside, "every corner of it presses the ×")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, "no horizontal overflow")
    } finally {
      await close()
    }
  })
})
