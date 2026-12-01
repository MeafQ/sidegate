// The page end to end against the fake daemon: `NameEdit`, the one name renamed in place, on every page that has one: a VPN
// Client's tile, a group, a split route, a source and the list inspector's pane. Its press, its width, what it hides beside it on
// a phone, a refusal's field, and its presses under a finger.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { ruleList, seedRules, slotView, splitRouteView } from "./fake-daemon.mjs"
import { daemon, draftGroup, headingOf, open, requests, saveBar, seedTroubled, servePage, tile, toast, until } from "./page-harness.mjs"

servePage()

const US = ruleList("us", "US streaming", "video.example\n1.1.1.1/32\n")
const main = (page) => page.locator("[data-slot=main]")
const inspector = (page) => page.getByRole("complementary", { name: "List inspector" })
const createButton = (page) => saveBar(page).getByRole("button", { name: "Create", exact: true })

/** Apple TV on the split route Home, beside EU. */
const seedSplit = () => {
  daemon.set(seedRules(US))
  const splits = new Map([["sr-tv", splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "direct" }, rules: [] }, ["tv"])]])
  const tv = slotView("tv", 1, { name: "Apple TV", exit: { kind: "split", split: "sr-tv" }, default: { kind: "direct" }, rules: [] }, splits)
  daemon.set({ splitRoutes: splits, slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
}

/** Shows US streaming in the list inspector, by its row. */
const inspectUs = async (page) => {
  await page.locator("[data-slot=inspected] li[data-list]").filter({ hasText: "US streaming" }).getByRole("link").first().click()
  await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
}

/** Each place a name is renamed in: where it opens, the row its name stands on, and the name. */
const PLACES = [
  { what: "a VPN Client's tile", path: "", name: "EU", row: (page) => tile(page, "EU").locator("[data-slot=name-edit]").locator("xpath=.."), seed: () => {} },
  { what: "a group", path: "groups/all-aurora", name: "All Aurora", row: (page) => main(page).locator("[data-slot=group-heading]"), seed: () => {} },
  { what: "a split route", path: "split-routes/sr-tv", name: "Home", row: (page) => main(page).locator("[data-slot=split-route-heading]"), seed: seedSplit },
  /* Pasted, so an empty name is refused, as a subscription's isn't. */
  { what: "a source", path: "sources/pasted", name: "Pasted", row: (page) => headingOf(page).locator("> div").first(), seed: seedTroubled },
  { what: "the list inspector", path: "rule-lists", name: "US streaming", row: (page) => inspector(page).locator("[data-slot=inspector-heading]"), seed: () => daemon.set(seedRules(US)), then: inspectUs },
]

/** The presses on a row: each one's own box, and its hit area under a finger, its `tap` square where it has one; and those that
 * overlap, their boxes or, on one line, their hit areas, or stand under 24px. A line's hit area reaching into the gap over the
 * next line is the tap's own: the later press takes the point. */
const pressesOf = (row) => row.evaluate((el) => {
  const shown = [...el.querySelectorAll("button, input, a, [role=combobox]")].filter((c) => c.getClientRects().length > 0 && getComputedStyle(c).visibility !== "hidden")
  const hits = shown.map((c) => {
    const b = c.getBoundingClientRect()
    const after = getComputedStyle(c, "::after")
    const name = c.getAttribute("aria-label") ?? c.textContent.trim()
    const own = { l: b.left, r: b.right, t: b.top, b: b.bottom }
    if (after.position !== "absolute") return { name, own, hit: own, w: b.width, h: b.height }
    const [w, h] = [parseFloat(after.width), parseFloat(after.height)]
    const left = b.left + c.clientLeft + parseFloat(after.left)
    const top = b.top + b.height / 2 - h / 2
    return { name, own, hit: { l: Math.min(b.left, left), r: Math.max(b.right, left + w), t: Math.min(b.top, top), b: Math.max(b.bottom, top + h) }, w: b.width, h: b.height }
  })
  const across = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0.5
  const down = (a, b) => Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.5
  const overlaps = []
  for (let i = 0; i < hits.length; i++) {
    for (let j = i + 1; j < hits.length; j++) {
      const [a, b] = [hits[i], hits[j]]
      const boxes = across(a.own, b.own) && down(a.own, b.own)
      const line = down(a.own, b.own) && across(a.hit, b.hit) && down(a.hit, b.hit)
      if (boxes || line) overlaps.push(`${a.name} × ${b.name}`)
    }
  }
  return { names: hits.map((h) => h.name), overlaps, small: hits.filter((h) => h.w < 23.5 || h.h < 23.5).map((h) => `${h.name} ${Math.round(h.w)}×${Math.round(h.h)}`) }
})

describe("a name renamed in place", () => {
  for (const place of PLACES) {
    test(`a click on ${place.what}'s name itself, not only its pencil, opens its field, and Esc closes it with the keys back on the name`, async () => {
      place.seed()
      const { page, close } = await open(place.path, { width: 1440 })
      try {
        await place.then?.(page)
        const name = place.row(page).getByRole("button", { name: `Rename ${place.name}`, exact: true })
        const box = await name.boundingBox()
        await page.mouse.click(box.x + 4, box.y + box.height / 2)
        const field = place.row(page).getByRole("textbox", { name: `Name of ${place.name}` })
        await field.waitFor()
        assert.equal(await field.evaluate((el) => el === document.activeElement), true, "the keys in the field")
        await field.press("Escape")
        await until(() => name.evaluate((el) => el === document.activeElement), "Esc gives the keys back to the name")
        assert.equal(await field.count(), 0)
      } finally {
        await close()
      }
    })
  }

  test("in the inspector docked beside a split route the field fills its pane, as wide as it is, and beside Rule lists' outline, a pane a page wide, it is a page heading's 18rem", async () => {
    seedSplit()
    daemon.set({ splitRoutes: new Map([["sr-tv", splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "direct" }, rules: [{ id: "r1", list: "us", exit: { kind: "block" } }] }, ["tv"])]]) })
    const { page, close } = await open("split-routes/sr-tv", { width: 1440 })
    try {
      const pane = inspector(page).locator("[data-inspect]")
      await inspector(page).getByRole("button", { name: "Rename US streaming" }).click()
      const field = inspector(page).getByRole("textbox", { name: "Name of US streaming" })
      await field.waitFor()
      const [f, p] = [await field.boundingBox(), await pane.boundingBox()]
      assert.ok(f.width > 260 && f.width > p.width - 100, `the field fills the pane: ${f.width} of ${p.width}`)
      await page.goto(`${daemon.url}rule-lists`)
      await inspectUs(page)
      await inspector(page).getByRole("button", { name: "Rename US streaming" }).click()
      await field.waitFor()
      const row = await field.locator("xpath=ancestor::*[@data-slot='name-edit'][1]").boundingBox()
      assert.equal(Math.round(row.width), 288, "a heading's 18rem")
    } finally {
      await close()
    }
  })

  test("on a 360 px phone a source's field takes its heading's line, Refresh and More hidden while it is open", async () => {
    const { page, close } = await open("sources/aurora", { width: 360, touch: true })
    try {
      const heading = headingOf(page)
      const refresh = heading.getByRole("button", { name: /^Refresh/ })
      const more = heading.getByRole("button", { name: "More for Aurora" })
      await refresh.waitFor()
      assert.deepEqual([await refresh.isVisible(), await more.isVisible()], [true, true], "at rest beside the name")
      await heading.getByRole("button", { name: "Rename Aurora" }).click()
      const field = heading.getByRole("textbox", { name: "Name of Aurora" })
      await field.waitFor()
      assert.deepEqual([await refresh.isVisible(), await more.isVisible()], [false, false], "hidden while the field is open")
      const width = (await field.boundingBox()).width
      assert.ok(width >= 160, `room to type: ${width}`)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll")
      await field.press("Escape")
      await refresh.waitFor()
      assert.equal(await more.isVisible(), true, "back once it closes")
    } finally {
      await close()
    }
  })

  test("a group made by Save as group opens its name with its ✓ and ×", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await page.locator("thead").getByRole("button", { name: "Filter servers by Country", exact: true }).click()
      await page.getByRole("dialog").getByRole("option").first().click()
      await page.keyboard.press("Escape")
      await page.getByRole("button", { name: "Save as group" }).click()
      const heading = main(page).locator("[data-slot=group-heading]")
      const field = heading.getByRole("textbox", { name: "Name of New group" })
      await field.waitFor()
      assert.equal(await heading.getByRole("button", { name: "Save name" }).isVisible(), true, "its ✓")
      assert.equal(await heading.getByRole("button", { name: "Cancel", exact: true }).isVisible(), true, "its ×")
      await field.fill("Mine")
      await heading.getByRole("button", { name: "Save name" }).click()
      await heading.getByRole("button", { name: "Rename Mine" }).waitFor()
    } finally {
      await close()
    }
  })

  test("a new group's Create takes no press while its open name is empty, and creates under the name as typed", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await draftGroup(page)
      await page.getByRole("checkbox", { name: "Select Frankfurt", exact: true }).click()
      await until(() => createButton(page).isEnabled(), "a ticked server, Create can make the group")
      await main(page).getByRole("button", { name: "Rename New group" }).click()
      const field = main(page).getByRole("textbox", { name: "Name of New group" })
      await field.fill("")
      assert.equal(await createButton(page).isDisabled(), true, "an empty name, as typed, holds Create back")
      await field.fill("Fast EU")
      assert.equal(await createButton(page).isEnabled(), true)
      await createButton(page).click()
      await until(() => daemon.groups().some((g) => g.name === "Fast EU"), "made under the name as typed")
    } finally {
      await close()
    }
  })

  test("a pasted source's empty name is Required, the field open, where a subscription's goes back to its provider's", async () => {
    seedTroubled()
    const { page, close } = await open("sources/pasted", { width: 1280 })
    try {
      const heading = headingOf(page)
      await heading.getByRole("button", { name: "Rename Pasted" }).click()
      const field = heading.getByRole("textbox", { name: "Name of Pasted" })
      await field.fill("  ")
      await field.press("Enter")
      assert.equal(await heading.getByRole("alert").innerText(), "Required")
      assert.equal(await field.getAttribute("aria-invalid"), "true")
      assert.equal(await field.inputValue(), "  ", "the field stays open")
      await field.press("Escape")
      await heading.getByRole("button", { name: "Rename Pasted" }).waitFor()
      assert.equal(requests("PUT", "api/sources/pasted").length, 0, "nothing sent")
    } finally {
      await close()
    }
  })

  test("a split route's rename the daemon refuses as taken opens the field again on what was sent, Name in use under it and no toast, until the next edit, which saves", async () => {
    seedSplit()
    const { page, close } = await open("split-routes/sr-tv", { width: 1280 })
    try {
      const heading = main(page).locator("[data-slot=split-route-heading]")
      await page.route("**/api/split-routes/sr-tv", (r) => (r.request().method() !== "PUT" ? r.continue()
        : r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "nameTaken", message: "That name is already in use." }) })), { times: 1 })
      await heading.getByRole("button", { name: "Rename Home" }).click()
      const field = heading.getByRole("textbox", { name: "Name of Home" })
      await field.fill("Office")
      await field.press("Enter")
      const error = heading.getByRole("alert")
      await error.waitFor()
      assert.deepEqual([await error.innerText(), await field.inputValue(), await field.getAttribute("aria-invalid")], ["Name in use", "Office", "true"])
      assert.equal(await page.locator("[data-sonner-toast]").count(), 0, "said once, in the field")
      assert.equal(await toast(page, "name in use").count(), 0)
      await field.fill("Office 2")
      assert.equal(await error.count(), 0, "the next edit ends it")
      await field.press("Enter")
      await until(() => daemon.splitRoute("sr-tv").name === "Office 2", "the rename lands")
    } finally {
      await close()
    }
  })

  for (const place of PLACES) {
    test(`on a 360 px phone no press on ${place.what}'s name line overlaps the next, at rest or being named, and none is under 24px`, async () => {
      place.seed()
      const { page, close } = await open(place.path, { width: 360, touch: true })
      try {
        await place.then?.(page)
        const name = place.row(page).getByRole("button", { name: `Rename ${place.name}`, exact: true })
        await name.waitFor()
        const rest = await pressesOf(place.row(page))
        assert.deepEqual([rest.overlaps, rest.small], [[], []], `at rest: ${rest.names.join(", ")}`)
        await name.click()
        const field = place.row(page).getByRole("textbox", { name: `Name of ${place.name}` })
        await field.fill("")
        await place.row(page).getByRole("alert").waitFor()
        const named = await pressesOf(place.row(page))
        assert.ok(named.names.includes("Save name") && named.names.includes("Cancel"), named.names.join(", "))
        assert.deepEqual([named.overlaps, named.small], [[], []], `being named: ${named.names.join(", ")}`)
        assert.ok((await field.boundingBox()).width >= 128, "the field keeps room to type")
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll")
      } finally {
        await close()
      }
    })
  }
})
