// The page end to end against the fake daemon: `SearchField`, the one search and filter field, on every page that narrows a list
// by it, its keys, where the focus goes, and its sizes under a finger.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { library, manualList, routeOf, rule, slotView } from "./fake-daemon.mjs"
import { daemon, open, opened, rowOf, servePage, tile, until } from "./page-harness.mjs"

servePage()

const US = manualList("us", "US streaming", "video.example\n1.1.1.1/32\n")
const ADS = manualList("ads", "Ads", "ads.example\n")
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
  test("always a field on All servers: Escape empties it and keeps the keys in it, and on an empty field leaves them there", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Frankfurt").waitFor()
      assert.equal(await page.getByRole("button", { name: "Search", exact: true }).count(), 0, "no Search button stands for it")
      const search = page.getByRole("textbox", { name: "Search servers" })
      assert.equal(await search.evaluate((el) => Math.round(el.closest("[data-slot=input-group]").getBoundingClientRect().width)), 224, "as wide as a source's, 14rem")
      await search.click()
      await page.keyboard.type("zz")
      await page.getByText("No servers match", { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      assert.equal(await search.inputValue(), "", "Escape empties it")
      assert.ok(await focused(search), "and keeps the keys in it")
      await page.keyboard.press("Escape")
      assert.ok(await focused(search), "Escape on the empty field leaves the keys in it")
      assert.equal(await search.count(), 1, "the field stays")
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

  test("on Rulesets, No match's Clear gives the keys to Search", async () => {
    daemon.set(library([US, ADS]))
    const { page, close } = await open("rulesets", { width: 1280 })
    try {
      const search = main(page).getByRole("textbox", { name: "Search rulesets, tags, or domain/IP" })
      await search.fill("zzzz")
      const line = main(page).locator("[data-slot=table-line]")
      await line.getByRole("button", { name: "Clear", exact: true }).click()
      assert.equal(await search.inputValue(), "")
      assert.ok(await focused(search), "the keys on Search")
    } finally {
      await close()
    }
  })

  test("a route's search: Enter on Clear search empties it and gives the keys back to it", async () => {
    const { lists, routes } = library([US, ADS], [routeOf("sr-tv", "Home", { kind: "direct" }, [rule("r1", { kind: "direct" }, { refs: [{ source: "us", slice: "" }] })])])
    const tv = { ...slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "sr-tv" } }, routes), createdAt: new Date(Date.now() + 60_000).toISOString() }
    daemon.set({ lists, routes, slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
    const { page, close } = await open("routes/sr-tv", { width: 1280 })
    try {
      const query = main(page).getByRole("textbox", { name: "Search rules or domain/IP" })
      await query.fill("video.example")
      await page.keyboard.press("Tab")
      const clear = main(page).getByRole("button", { name: "Clear search" })
      assert.ok(await focused(clear), "one Tab from the field reaches Clear search")
      await page.keyboard.press("Enter")
      assert.equal(await query.inputValue(), "")
      assert.ok(await focused(query), "the keys back in the field")
    } finally {
      await close()
    }
  })

  test("a menu's search has the field's focus ring, and on a coarse pointer stands 32px tall with a 44px × inside the menu", async () => {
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
      await menu.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      assert.equal(await heightOf(menu.locator("[data-slot=input-group]")), 32, "the search 32px tall")
      const area = await hitArea(menu.getByRole("button", { name: "Clear search" }), "[data-slot=popover-content]")
      assert.ok(area.width >= 44 && area.height >= 44, `the × reaches 44px: ${area.width}×${area.height}`)
      assert.ok(area.resolves, "every corner of it presses the ×")
      assert.ok(area.inside, "within the menu")
    } finally {
      await close()
    }
  })

  test("on a coarse pointer All servers' search field, its × and Filter stand 32px, Search and the count share row 1, and the × reaches 44px short of its neighbours", async () => {
    const { page, close } = await open("servers", { width: 390, height: 844, touch: true })
    try {
      await coarse(page)
      await rowOf(page, "Frankfurt").waitFor()
      const field = page.locator("[data-slot=main] [data-slot=input-group]")
      assert.equal(await heightOf(field), 32, "the field 32px")
      const filter = page.getByRole("button", { name: "Filter", exact: true })
      assert.equal(await heightOf(filter), 32, "Filter 32px, as tall as the field")
      const count = page.getByText(/^\d+ servers?$/)
      const [f, b, c, main] = await Promise.all([field.boundingBox(), filter.boundingBox(), count.boundingBox(), page.locator("[data-slot=main]").boundingBox()])
      assert.ok(b.y >= f.y + f.height, "Filter on the line under the field")
      assert.ok(Math.abs((c.y + c.height / 2) - (f.y + f.height / 2)) < 2 && c.x > f.x + f.width, "the count shares row 1 beside the field")
      assert.ok(c.x + c.width >= main.x + main.width - 16 - 1 && f.width >= 200, `the field and count fill the narrow line: field ${f.width} of ${main.width}`)
      await page.getByRole("textbox", { name: "Search servers" }).fill("fr")
      const area = await hitArea(page.getByRole("button", { name: "Clear search", exact: true }), "[data-slot=main]")
      assert.ok(area.width >= 44 && area.height >= 44, `the × reaches 44px: ${area.width}×${area.height}`)
      assert.ok(area.resolves && area.inside, "every corner of it presses the ×")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, "no horizontal overflow")
    } finally {
      await close()
    }
  })
})
