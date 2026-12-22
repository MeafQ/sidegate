// The page end to end against the fake daemon: `NameEdit`, the one name renamed in place, on every page that has one: a VPN
// Client's tile, a group and a source. Its press, its width, what it hides beside it on
// a phone, a refusal's field, and its presses under a finger.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { homeLibrary } from "./fake-daemon.mjs"
import { daemon, draftGroup, headingOf, holdWrites, linesOf, open, requests, saveBar, seedTroubled, servePage, tile, until } from "./page-harness.mjs"

servePage()

const main = (page) => page.locator("[data-slot=main]")
const createButton = (page) => saveBar(page).getByRole("button", { name: "Create", exact: true })

/** Each place a name is renamed in: where it opens, the row its name stands on, and the name. */
const PLACES = [
  { what: "a VPN Client's tile", path: "", name: "EU", put: "api/slots/eu", row: (page) => tile(page, "EU").locator("[data-slot=name-edit]").locator("xpath=.."), seed: () => {} },
  { what: "a group", path: "groups/all-aurora", name: "All Aurora", put: "api/groups/all-aurora", row: (page) => main(page).locator("[data-slot=group-heading]"), seed: () => {} },
  /* A pasted source has no provider name to fall back to. */
  { what: "a source", path: "sources/pasted", name: "Pasted", put: "api/sources/pasted", row: (page) => headingOf(page).locator("> div").first(), seed: seedTroubled },
]

/** A press on the page away from the name, its field and its buttons: the main column's left margin, a tap under a finger. */
async function pressAway(page, touch) {
  const box = await main(page).boundingBox()
  const [x, y] = [box.x + 4, Math.max(box.y, 0) + 80]
  if (touch) await page.touchscreen.tap(x, y)
  else await page.mouse.click(x, y)
}

const focusedIn = (field) => field.evaluate((el) => el === document.activeElement)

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

  for (const place of PLACES) {
    for (const touch of [false, true]) {
      const how = touch ? "a tap" : "a click"
      test(`${how} away from ${place.what}'s field closes it as it opened, and keeps a draft open, unsent, with its ✓ and ×`, async () => {
        place.seed()
        const { page, close } = await open(place.path, touch ? { width: 390, height: 844, touch } : { width: 1440 })
        try {
          const name = place.row(page).getByRole("button", { name: `Rename ${place.name}`, exact: true })
          await name.click()
          const field = place.row(page).getByRole("textbox", { name: `Name of ${place.name}` })
          await field.waitFor()
          await pressAway(page, touch)
          await until(async () => (await field.count()) === 0, "nothing typed: the field closes")
          await name.click()
          await field.fill("Renamed")
          await pressAway(page, touch)
          await until(async () => !(await focusedIn(field)), "the keys leave the field")
          assert.equal(await field.inputValue(), "Renamed", "the draft stays in its field")
          assert.equal(await place.row(page).getByRole("button", { name: "Save name" }).isVisible(), true, "its ✓")
          assert.equal(await place.row(page).getByRole("button", { name: "Cancel", exact: true }).isVisible(), true, "its ×")
          await page.waitForTimeout(300)
          assert.equal(requests("PUT", place.put).length, 0, "nothing sent")
          await place.row(page).getByRole("button", { name: "Cancel", exact: true }).click()
          await until(async () => (await field.count()) === 0, "× closes it")
          assert.equal(await name.isVisible(), true, "on the name as stored")
          assert.equal(requests("PUT", place.put).length, 0, "nothing sent")
        } finally {
          await close()
        }
      })
    }

    test(`${place.what}'s blank rename stays neutral, and Enter or a blur closes it on the old name without a write`, async () => {
      place.seed()
      const { page, close } = await open(place.path, { width: 1440 })
      try {
        await place.row(page).getByRole("button", { name: `Rename ${place.name}`, exact: true }).click()
        const field = place.row(page).getByRole("textbox", { name: `Name of ${place.name}` })
        const rename = place.row(page).getByRole("button", { name: `Rename ${place.name}`, exact: true })
        const before = await place.row(page).boundingBox()
        await field.fill("")
        assert.equal(await field.getAttribute("placeholder"), "Name")
        assert.equal(await field.getAttribute("aria-invalid"), null)
        assert.equal(await place.row(page).getByRole("alert").count(), 0)
        assert.equal(await place.row(page).getByRole("button", { name: "Save name" }).isDisabled(), true)
        assert.deepEqual(await place.row(page).boundingBox(), before)
        await field.press("Enter")
        await until(() => focusedIn(rename), "the old name, with the keys back")
        await rename.click()
        await field.fill("")
        await field.press("Tab")
        assert.equal(await focusedIn(place.row(page).getByRole("button", { name: "Cancel", exact: true })), true)
        await pressAway(page, false)
        await rename.waitFor()
        assert.equal(await field.count(), 0)
        assert.equal(requests("PUT", place.put).length, 0, "nothing sent")
      } finally {
        await close()
      }
    })

    test(`${place.what}'s ✓ and Enter save the name, which a reload reads back`, async () => {
      place.seed()
      const { page, close } = await open(place.path, { width: 1440 })
      try {
        await place.row(page).getByRole("button", { name: `Rename ${place.name}`, exact: true }).click()
        await place.row(page).getByRole("textbox", { name: `Name of ${place.name}` }).fill("Renamed")
        await place.row(page).getByRole("button", { name: "Save name" }).click()
        const saved = main(page).getByRole("button", { name: "Rename Renamed", exact: true })
        await saved.waitFor()
        await until(() => requests("PUT", place.put).length === 1, "✓ sends the rename")
        await saved.click()
        const field = main(page).getByRole("textbox", { name: "Name of Renamed" })
        await field.fill("Named again")
        await field.press("Enter")
        await main(page).getByRole("button", { name: "Rename Named again", exact: true }).waitFor()
        await until(() => requests("PUT", place.put).length === 2, "Enter sends the rename")
        await page.reload()
        await main(page).getByRole("button", { name: "Rename Named again", exact: true }).waitFor()
      } finally {
        await close()
      }
    })
  }

  /* A heading of several lines draws its words itself, measured to fit beside the mark after them, whichever mark that is. */
  for (const [what, path, name, put, seed] of [
    ["a source's", "sources/pasted", "Pasted", "**/api/sources/pasted", seedTroubled],
    ["a route's", "routes/home", "Home", "**/api/routes/home", () => daemon.set(homeLibrary())],
  ]) {
    for (const how of ["Enter", "✓"]) {
      test(`${what} heading of several lines shows the name sent by ${how} while its write is out and once it lands, no reload`, async () => {
        seed()
        const { page, close } = await open(path, { width: 1440 })
        try {
          const door = holdWrites(page, put)
          await door.install()
          await main(page).getByRole("button", { name: `Rename ${name}`, exact: true }).click()
          const field = main(page).getByRole("textbox", { name: `Name of ${name}` })
          await field.fill("Renamed")
          if (how === "Enter") await field.press("Enter")
          else await main(page).getByRole("button", { name: "Save name" }).click()
          const named = main(page).getByRole("button", { name: "Rename Renamed", exact: true })
          await named.waitFor()
          assert.equal(await named.getAttribute("aria-busy"), "true", "the write is out")
          assert.equal((await named.innerText()).trim(), "Renamed", "the name shows while its write is out")
          await door.release()
          await until(async () => (await named.getAttribute("aria-busy")) === null, "the write lands")
          assert.equal((await named.innerText()).trim(), "Renamed", "the name shows once its write lands")
          assert.ok((await named.boundingBox()).width > 40, "the name takes its width")
        } finally {
          await close()
        }
      })
    }
  }

  test("a tile's name the daemon refuses stays open on what was sent past a click away, and Esc closes it, nothing more sent", async () => {
    const { page, close } = await open("", { width: 1440 })
    try {
      await page.route("**/api/slots/eu", (r) => r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "nameTaken", message: "Name taken" }) }), { times: 1 })
      await tile(page, "EU").getByRole("button", { name: "Rename EU" }).click()
      await tile(page, "EU").getByRole("textbox", { name: "Name of EU" }).fill("US")
      await page.keyboard.press("Enter")
      const field = main(page).getByRole("textbox", { name: /^Name of / })
      await field.waitFor()
      await main(page).getByRole("alert").waitFor()
      assert.equal(await field.inputValue(), "US", "open again on what was sent")
      await pressAway(page, false)
      await page.waitForTimeout(200)
      assert.equal(await field.count(), 1, "a click away leaves it open")
      assert.equal(await field.inputValue(), "US")
      await field.press("Escape")
      await tile(page, "EU").getByRole("button", { name: "Rename EU" }).waitFor()
      assert.equal(await field.count(), 0)
      assert.equal(daemon.slot("eu").name, "EU", "the name as stored")
    } finally {
      await close()
    }
  })

  test("a longer server refusal stays below the field with the submitted name intact", async () => {
    const { page, close } = await open("")
    try {
      await page.route("**/api/slots/eu", (route) => route.fulfill({
        status: 422, headers: { "Sidegate-Revision": "1" },
        json: { kind: "validation", reason: "nameTooLong", message: "Name too long" },
      }), { times: 1 })
      const box = tile(page, "EU")
      await box.getByRole("button", { name: "Rename EU" }).click()
      const field = box.getByRole("textbox", { name: "Name of EU" })
      /* As long as the field takes, for a daemon that takes less. */
      const long = "x".repeat(48)
      await field.fill(long)
      await field.press("Enter")
      const error = box.getByRole("alert")
      assert.equal(await error.innerText(), "At most 48 characters")
      assert.equal(await field.inputValue(), long)
      assert.equal(await field.getAttribute("aria-describedby"), await error.getAttribute("id"))
      const input = await field.boundingBox()
      assert.ok((await error.boundingBox()).y >= input.y + input.height)
      await field.fill("Europe")
      assert.equal(await error.count(), 0)
    } finally {
      await close()
    }
  })

  test("a new group's name, a form's, keeps its draft when a click leaves it, sending nothing until Create", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await draftGroup(page)
      await page.getByRole("checkbox", { name: "Select Frankfurt", exact: true }).click()
      await main(page).getByRole("button", { name: "Rename New group" }).click()
      const field = main(page).getByRole("textbox", { name: "Name of New group" })
      await field.fill("Kept draft")
      await page.locator("[data-slot=main] h1").first().click()
      await main(page).getByRole("button", { name: "Rename Kept draft" }).waitFor()
      assert.equal(daemon.log().filter((r) => r.method === "PUT" && r.path.includes("api/groups/")).length, 0, "nothing sent")
      await createButton(page).click()
      await until(() => daemon.groups().some((g) => g.name === "Kept draft"), "Create makes it under the draft's name")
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

  test("a group's long name stands between its icon and Delete, its trouble under it, and on a narrow page both make way for its field", async () => {
    const name = "Streaming and work servers across Western Europe with failover"
    daemon.set({ groups: new Map([["all-aurora", { ...daemon.group("all-aurora"), name, moves7d: 15 }]]) })
    const { page, close } = await open("groups/all-aurora", { width: 390, touch: true })
    try {
      const heading = main(page).locator("[data-slot=group-heading]")
      const [rename, remove, trouble] = [heading.getByRole("button", { name: `Rename ${name}` }), heading.getByRole("button", { name: `Delete ${name}` }), heading.getByText("15 failovers in 7d", { exact: true })]
      await trouble.waitFor()
      for (const width of [390, 768]) {
        await page.setViewportSize({ width, height: 844 })
        assert.deepEqual(await linesOf({ icon: heading.getByRole("img").first(), name: rename, Delete: remove, trouble }), ["icon · name · Delete", "trouble"], `${width} px`)
      }
      await rename.click()
      await heading.getByRole("textbox").waitFor()
      for (const width of [390, 768]) {
        await page.setViewportSize({ width, height: 844 })
        assert.deepEqual([await trouble.isVisible(), await remove.isVisible(), (await pressesOf(heading)).overlaps], [false, false, []], `${width} px: the field, its ✓ and × alone`)
      }
      await page.setViewportSize({ width: 1440, height: 844 })
      assert.deepEqual([await trouble.isVisible(), await remove.isVisible()], [false, true], "Delete stays where there is room")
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
      await pressAway(page, false)
      assert.equal(await field.getAttribute("aria-invalid"), "true")
      assert.equal(await main(page).locator("[data-slot=name-edit]").getByRole("alert").innerText(), "Required")
      await field.fill("Fast EU")
      assert.equal(await createButton(page).isEnabled(), true)
      await createButton(page).click()
      await until(() => daemon.groups().some((g) => g.name === "Fast EU"), "made under the name as typed")
    } finally {
      await close()
    }
  })

  test("clearing a subscription override keeps a draft until Save restores the provider name", async () => {
    await daemon.renameSource("aurora", "My subscription")
    const { page, close } = await open("sources/aurora")
    try {
      const heading = headingOf(page)
      await heading.getByRole("button", { name: "Rename My subscription" }).click()
      const field = heading.getByRole("textbox", { name: "Name of My subscription" })
      await field.fill("")
      await pressAway(page, false)
      assert.equal(await field.inputValue(), "")
      assert.equal(await field.getAttribute("aria-invalid"), null)
      assert.equal(requests("PUT", "api/sources/aurora").length, 0)
      await heading.getByRole("button", { name: "Save name" }).click()
      await heading.getByRole("button", { name: "Rename Aurora" }).waitFor()
      assert.equal(daemon.source("aurora").nameSet, false)
      assert.equal(requests("PUT", "api/sources/aurora").length, 1)
    } finally {
      await close()
    }
  })

  test("a pasted source's whitespace-only rename stays neutral, and Enter restores the original", async () => {
    seedTroubled()
    const { page, close } = await open("sources/pasted", { width: 1280 })
    try {
      const heading = headingOf(page)
      await heading.getByRole("button", { name: "Rename Pasted" }).click()
      const field = heading.getByRole("textbox", { name: "Name of Pasted" })
      await field.fill("  ")
      assert.equal(await heading.getByRole("alert").count(), 0)
      assert.equal(await field.getAttribute("aria-invalid"), null)
      await field.press("Enter")
      await heading.getByRole("button", { name: "Rename Pasted" }).waitFor()
      assert.equal(requests("PUT", "api/sources/pasted").length, 0, "nothing sent")
    } finally {
      await close()
    }
  })

  for (const place of PLACES) {
    test(`on a 360 px phone no press on ${place.what}'s name line overlaps the next, at rest or being named, and none is under 24px`, async () => {
      place.seed()
      const { page, close } = await open(place.path, { width: 360, touch: true })
      try {
        const name = place.row(page).getByRole("button", { name: `Rename ${place.name}`, exact: true })
        await name.waitFor()
        const rest = await pressesOf(place.row(page))
        assert.deepEqual([rest.overlaps, rest.small], [[], []], `at rest: ${rest.names.join(", ")}`)
        await name.click()
        const field = place.row(page).getByRole("textbox", { name: `Name of ${place.name}` })
        await field.fill("")
        assert.equal(await place.row(page).getByRole("alert").count(), 0)
        const named = await pressesOf(place.row(page))
        assert.ok(named.names.includes("Save name") && named.names.includes("Cancel"), named.names.join(", "))
        assert.deepEqual([named.overlaps, named.small], [[], []], `being named: ${named.names.join(", ")}`)
        assert.ok((await field.boundingBox()).width >= 128, "the field keeps room to type")
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll")
        await pressAway(page, true)
        await name.waitFor()
        assert.equal(requests("PUT", place.put).length, 0)
      } finally {
        await close()
      }
    })
  }
})
