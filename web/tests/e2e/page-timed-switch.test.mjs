// The page end to end against the fake daemon: a slot's Exit for a while, its timer on the tile, and the Exit a timed switch
// returns to as a use a delete has to free.
import assert from "node:assert/strict"
import { MAX_NAME_LENGTH } from "../../src/lib/schema.ts"
import { groupView, library, manualList, routeOf, rule, slotView } from "./fake-daemon.mjs"
import { chooseConnection, daemon, describe, newSlot, open, opened, requests, shownWords, test, tile, until } from "./page-harness.mjs"

const HOUR = 3_600_000
const among = (...values) => ({ not: false, values })
/** A group of the servers it ticks. */
const picked = (id, name, ticked) => groupView(id, 1, { name, members: { sources: among(), countries: among(), protocols: among(), include: "", exclude: "", box: "ticked" }, ticked })
const [HOME, US, UK] = [{ kind: "group", group: "home" }, { kind: "group", group: "us" }, { kind: "group", group: "uk" }]
/** EU on Home, beside the groups US and UK. */
const seed = () => daemon.set({
  groups: new Map([["home", picked("home", "Home", ["l-ams"])], ["us", picked("us", "US", ["l-fra"])], ["uk", picked("uk", "UK", ["l-par"])], ["all-aurora", daemon.group("all-aurora")]]),
  slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: HOME })]]),
})
/** EU as another writer leaves it: on `exit` for a while, back to `back` in `hours`. */
const timed = (exit, back, hours = 4) => daemon.changeSlot("eu", { exit, revert: { exit: back, at: new Date(Date.now() + hours * HOUR).toISOString() } })

const exitOf = (page) => tile(page, "EU").getByRole("combobox", { name: "Exit of EU" })
const timer = (page) => tile(page, "EU").locator("[data-slot=timer-segment]")
const holds = (menu) => menu.getByRole("radiogroup", { name: "Switch for" })
const edits = () => requests("PUT", "api/slots/eu").map((r) => JSON.parse(r.body))
const isOn = (exit) => () => daemon.slot("eu").exit.group === exit.group
/** Opens EU's Exit menu, picks how long the switch holds unless that is Always, and picks the option of `value`. */
async function pick(page, value, hold = "Always") {
  await exitOf(page).click()
  const menu = opened(page)
  await menu.locator("[cmdk-list]").waitFor()
  if (hold !== "Always") await holds(menu).getByRole("radio", { name: hold, exact: true }).click()
  await menu.locator(`[cmdk-item][data-value="${value}"]`).click()
  await menu.waitFor({ state: "detached" })
}
const tileHeight = async (page) => (await tile(page, "EU").boundingBox()).height

describe("a timed switch", () => {
  test("the Exit menu of a slot's tile alone offers Switch for, Always each time it opens, and a hold writes nothing and says where the slot then goes back to", async () => {
    seed()
    seedLists()
    const { page, close } = await open("")
    try {
      await exitOf(page).click()
      const menu = opened(page)
      await holds(menu).waitFor()
      assert.deepEqual(await holds(menu).getByRole("radio").allInnerTexts(), ["Always", "1h", "4h", "24h"])
      assert.deepEqual(await holds(menu).getByRole("radio").evaluateAll((items) => items.map((i) => i.offsetHeight)), [24, 24, 24, 24], "the compact height")
      assert.equal(await holds(menu).getByRole("radio", { name: "Always", exact: true }).getAttribute("aria-checked"), "true")
      assert.equal(await menu.getByText("Then back to Home", { exact: true }).isVisible(), false, "Always says nothing of a way back")
      assert.doesNotMatch(await menu.ariaSnapshot(), /then back to/i, "nor to a screen reader")
      const height = () => menu.evaluate((el) => el.offsetHeight)
      const always = await height()
      await holds(menu).getByRole("radio", { name: "4h", exact: true }).click()
      await menu.getByText("Then back to Home", { exact: true }).waitFor()
      assert.equal(await height(), always, "the way back moves nothing")
      assert.equal(edits().length, 0, "a hold alone writes nothing")
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
      await exitOf(page).click()
      await holds(opened(page)).waitFor()
      assert.equal(await holds(opened(page)).getByRole("radio", { name: "Always", exact: true }).getAttribute("aria-checked"), "true", "opened again, Always")
      await page.keyboard.press("Escape")
      await opened(page).waitFor({ state: "detached" })

      await chooseConnection(page, /VPN Client/)
      await newSlot(page).getByRole("combobox", { name: "Exit" }).click()
      await opened(page).locator("[cmdk-list]").waitFor()
      assert.equal(await holds(opened(page)).count(), 0, "a slot being made is made on its Exit for good")
      await page.keyboard.press("Escape")
      await opened(page).waitFor({ state: "detached" })

      await page.goto(daemon.url + "routes/sr-home")
      for (const label of ["Exit of rule 1", "Everything else exit of Streams"]) {
        await page.getByRole("combobox", { name: label }).click()
        await opened(page).locator("[cmdk-list]").waitFor()
        assert.equal(await holds(opened(page)).count(), 0, `${label}: a route's Exits are for good`)
        await page.keyboard.press("Escape")
        await opened(page).waitFor({ state: "detached" })
      }
    } finally {
      await close()
    }
  })

  test("from the search a Tab reaches Always, the arrows move the keys along the holds, Space chooses one, and back in the search Enter switches for it", async () => {
    seed()
    const { page, close } = await open("", { width: 1280 })
    try {
      await exitOf(page).focus()
      await page.keyboard.press("Enter")
      const menu = opened(page)
      await holds(menu).waitFor()
      const checked = () => holds(menu).locator("[aria-checked=true]").innerText()
      const focusedHold = () => holds(menu).evaluate((g) => (g.contains(document.activeElement) ? document.activeElement.textContent : null))
      await page.keyboard.press("Tab")
      assert.equal(await focusedHold(), "Always", "one Tab reaches Always")
      await page.keyboard.press("ArrowRight")
      await until(async () => (await focusedHold()) === "1h", "ArrowRight to 1h")
      await page.keyboard.press("ArrowRight")
      await until(async () => (await focusedHold()) === "4h", "ArrowRight to 4h")
      assert.equal(await checked(), "Always", "an arrow chooses nothing")
      await page.keyboard.press("Space")
      await until(async () => (await checked()) === "4h", "Space chooses 4h")
      await page.keyboard.press("Shift+Tab")
      assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("cmdk-input")), true, "Shift+Tab is back in the search")
      await menu.getByText("Then back to Home", { exact: true }).waitFor()
      assert.equal(await menu.locator("[cmdk-item][data-selected=true]").getAttribute("data-value"), "group:home", "the exit picked now is highlighted again")
      await page.keyboard.press("Home")
      await until(async () => (await menu.locator("[cmdk-item][data-selected=true]").getAttribute("data-value")) === "direct", "Home highlights Direct")
      await page.keyboard.press("Enter")
      await menu.waitFor({ state: "detached" })
      await until(() => edits().length === 1, "Enter switches")
      assert.deepEqual(edits()[0], { kind: "setExit", exit: { kind: "direct" }, duration: { seconds: 14_400 } }, "Direct for 4 hours")
    } finally {
      await close()
    }
  })

  test("a device whose clock is hours off still counts a timed switch down by the gateway's, on the tile, in its menu and where a delete waits on it", async () => {
    seed()
    timed(US, HOME, 4)
    for (const off of [-3, 3]) {
      const { page, close } = await open("", { clock: Date.now() + off * HOUR })
      try {
        await timer(page).waitFor()
        assert.equal(await timer(page).innerText(), "4h left", `${off} h off`)
        await exitOf(page).click()
        assert.equal(await opened(page).locator("[data-slot=timed-band] > span").first().innerText(), "Temporary · 4h left", `${off} h off`)
        await page.goto(`${daemon.url}groups/home`)
        await page.getByRole("button", { name: "Delete Home", exact: true }).click()
        await page.getByRole("alertdialog").getByText("reverts in 4h").waitFor()
      } finally {
        await close()
      }
    }
  })

  test("a 4h switch joins its timer to the Exit in one group, in the tile's three rows, and the timer opens what it is, with Keep and Revert to its way back", async () => {
    seed()
    const { page, close } = await open("")
    try {
      const height = await tileHeight(page)
      await pick(page, "group:us", "4h")
      assert.deepEqual(edits().at(-1), { kind: "setExit", exit: US, duration: { seconds: 14_400 } })
      await timer(page).waitFor()
      assert.equal(await timer(page).innerText(), "4h left")
      const group = tile(page, "EU").locator("[data-slot=button-group]")
      assert.deepEqual(await group.evaluate((g) => [...g.children].map((c) => c.getAttribute("role") ?? c.dataset.slot)), ["combobox", "timer-segment"], "[US | ⏱ 4h left]")
      assert.equal(await timer(page).getAttribute("aria-label"), "Temporary switch: reverts to Home in 4 hours")
      assert.equal(await timer(page).getAttribute("title"), null, "click-only ActionCard carries no native title tooltip")
      assert.equal(await tileHeight(page), height, "the tile keeps its three rows")
      assert.ok(!(await tile(page, "EU").getAttribute("class")).includes("border-dashed"))
      const [exitBox, timerBox] = [await exitOf(page).boundingBox(), await timer(page).boundingBox()]
      assert.equal(timerBox.height, exitBox.height, "one row's height")

      await timer(page).click()
      const card = page.getByRole("dialog", { name: "Temporary switch: reverts to Home in 4 hours" })
      await card.waitFor()
      assert.match(await card.innerText(), /^Temporary\s+US\s+Reverts\s+\d\d:\d\d · in 4h\s+Back to\s+Home\s+Keep US\s+Revert to Home$/)
      await card.getByRole("button", { name: "Keep US" }).waitFor()
      await card.getByRole("button", { name: "Revert to Home" }).click()
      await card.waitFor({ state: "detached" })
      await until(isOn(HOME), "back on Home")
      assert.deepEqual(edits().at(-1), { kind: "revertNow" })
      await timer(page).waitFor({ state: "detached" })
      assert.equal(await tileHeight(page), height)
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Exit of EU", "the timer's keys go to the Exit beside it")

      await pick(page, "group:us", "1h")
      await timer(page).click()
      await page.getByRole("dialog", { name: /^Temporary switch/ }).getByRole("button", { name: "Keep US" }).click()
      await timer(page).waitFor({ state: "detached" })
      assert.deepEqual(edits().at(-1), { kind: "keep" })
      assert.deepEqual([daemon.slot("eu").exit, daemon.slot("eu").revert], [US, null], "on US for good")
    } finally {
      await close()
    }
  })

  test("opened again, the menu says the switch is temporary over its search, with Keep and Revert as the timer's card words them, the keys in the search where a held Enter presses nothing", async () => {
    seed()
    timed(US, HOME)
    const { page, close } = await open("")
    try {
      await timer(page).waitFor()
      await exitOf(page).focus()
      await page.keyboard.down("Enter")
      for (let i = 0; i < 3; i++) await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      const menu = opened(page)
      const band = menu.locator("[data-slot=timed-band]")
      await band.waitFor()
      assert.match(await band.innerText(), /^Temporary · 4h left\s+Keep US\s+Revert to Home$/)
      assert.equal(await band.getByRole("button", { name: "Revert to Home" }).getAttribute("title"), "Revert to Home")
      assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("cmdk-input")), true, "the keys are in the search")
      assert.equal(edits().length, 0, "the held Enter pressed nothing")
      const [bandBox, searchBox] = [await band.boundingBox(), await menu.getByPlaceholder("Search").boundingBox()]
      assert.ok(bandBox.y < searchBox.y, "over the search")
      await band.getByRole("button", { name: "Keep US", exact: true }).click()
      await menu.waitFor({ state: "detached" })
      await timer(page).waitFor({ state: "detached" })
      assert.deepEqual(edits(), [{ kind: "keep" }])

      timed(UK, US)
      await timer(page).waitFor()
      await exitOf(page).click()
      await opened(page).locator("[data-slot=timed-band]").getByRole("button", { name: "Revert to US" }).click()
      await timer(page).waitFor({ state: "detached" })
      assert.deepEqual(edits().at(-1), { kind: "revertNow" })
      await until(isOn(US), "back on US")
    } finally {
      await close()
    }
  })

  test("a second switch on top returns where the first would have; the Exit it is on starts its hold again or, Always, keeps it; the Exit it returns to goes back at once; and a rename keeps it", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await pick(page, "group:us", "4h")
      await until(() => daemon.slot("eu").revert !== null, "US for 4h")
      await pick(page, "group:uk", "1h")
      await until(isOn(UK), "UK for an hour")
      assert.deepEqual(daemon.slot("eu").revert.exit, HOME, "still back to Home")
      await until(async () => (await timer(page).innerText()) === "1h left", "an hour left")

      await pick(page, "group:uk", "4h")
      assert.deepEqual(edits().at(-1), { kind: "setExit", exit: UK, duration: { seconds: 14_400 } }, "the Exit it is on, for a hold, is sent")
      await until(async () => (await timer(page).innerText()) === "4h left", "the hold started again")
      assert.deepEqual(daemon.slot("eu").revert.exit, HOME)

      const named = daemon.slot("eu").revert.at
      await tile(page, "EU").getByRole("button", { name: "Rename EU" }).click()
      await tile(page, "EU").getByRole("textbox", { name: "Name of EU" }).fill("Europe")
      await page.keyboard.press("Enter")
      await until(() => daemon.slot("eu").name === "Europe", "renamed")
      assert.deepEqual(edits().at(-1), { kind: "rename", name: "Europe" })
      assert.deepEqual([daemon.slot("eu").exit, daemon.slot("eu").revert.at], [UK, named], "the switch and its time stay")
      const europe = tile(page, "Europe")
      await europe.locator("[data-slot=timer-segment]").waitFor()

      const exit = europe.getByRole("combobox", { name: "Exit of Europe" })
      const choose = async (value, hold = "Always") => {
        await exit.click()
        const menu = opened(page)
        await menu.locator("[cmdk-list]").waitFor()
        if (hold !== "Always") await holds(menu).getByRole("radio", { name: hold, exact: true }).click()
        await menu.locator(`[cmdk-item][data-value="${value}"]`).click()
        await menu.waitFor({ state: "detached" })
      }
      await choose("group:uk")
      await until(() => daemon.slot("eu").revert === null, "kept")
      assert.deepEqual(edits().at(-1), { kind: "keep" }, "the Exit it is on, Always, is Keep")
      assert.deepEqual(daemon.slot("eu").exit, UK)

      await choose("group:us", "1h")
      await until(() => daemon.slot("eu").revert !== null, "US for an hour, back to UK")
      await choose("group:uk", "24h")
      await until(() => daemon.slot("eu").revert === null, "back on UK")
      assert.deepEqual(edits().at(-1), { kind: "revertNow" }, "the Exit it returns to, whatever the hold, goes back now")
      assert.deepEqual(daemon.slot("eu").exit, UK)
      const sent = edits().length
      await choose("group:uk", "4h")
      assert.equal(edits().length, sent, "the Exit it is on for good, timed, has nothing to send")
    } finally {
      await close()
    }
  })

  test("at its time the switch returns, and the tile is back on its Exit with no timer, the keys kept on the Exit", async () => {
    seed()
    const { page, close } = await open("")
    try {
      const height = await tileHeight(page)
      await pick(page, "group:us", "1h")
      await timer(page).waitFor()
      await timer(page).focus()
      daemon.elapse(HOUR + 1_000)
      await timer(page).waitFor({ state: "detached" })
      assert.equal(await exitOf(page).innerText(), "Home")
      assert.deepEqual([daemon.slot("eu").exit, daemon.slot("eu").revert], [HOME, null])
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Exit of EU")
      assert.equal(await tileHeight(page), height)
    } finally {
      await close()
    }
  })
})

/** A route Streams of one rule, sr-home, which nothing uses yet. */
const seedLists = () => daemon.set(library([manualList("ads", "Ads", "ads.example\n")], [routeOf("sr-home", "Streams", { kind: "direct" }, [rule("r1", { kind: "block" }, { refs: [{ source: "ads", slice: "" }] })])]))

describe("the Exit a timed switch returns to, in a delete", () => {
  const dialogOf = (page) => page.getByRole("alertdialog")
  const deleteOf = (page) => dialogOf(page).getByRole("button", { name: "Delete", exact: true })

  test("a group a slot returns to: its row says so with Keep, which frees it, and Delete takes the group", async () => {
    seed()
    timed(US, HOME)
    const { page, close } = await open("groups/home")
    try {
      await page.getByRole("button", { name: "Delete Home" }).click()
      const usedBy = dialogOf(page).getByRole("region", { name: "Used by" })
      const row = usedBy.getByRole("listitem")
      await row.waitFor()
      assert.match(await row.innerText(), /^EU · reverts in 4h\s+Keep US$/)
      assert.equal(await row.locator("[title]").first().getAttribute("title"), "EU reverts to this after its timed switch")
      assert.match(await usedBy.innerText(), /Used by 1 connection\. Keep the current exit before deleting\. Each change saves immediately\./)
      assert.equal(await deleteOf(page).isDisabled(), true)
      await row.getByRole("button", { name: "Keep US on EU" }).click()
      await usedBy.waitFor({ state: "detached" })
      assert.deepEqual(edits().at(-1), { kind: "keep" })
      await deleteOf(page).click()
      await until(() => daemon.group("home") === undefined, "Home deleted")
    } finally {
      await close()
    }
  })

  test("on a 390 phone a Keep whose Exit's name is too long cuts it with an ellipsis inside the dialog, and pressed spins over it as wide", async () => {
    seed()
    const long = "United States streaming and everything else on the west coast"
    daemon.set({ groups: new Map([...["home", "uk", "all-aurora"].map((id) => [id, daemon.group(id)]), ["us", picked("us", long, ["l-fra"])]]) })
    timed(US, HOME)
    const { page, close } = await open("groups/home", { width: 390, height: 800, touch: true })
    try {
      await page.getByRole("button", { name: "Delete Home" }).click()
      const keep = page.getByRole("alertdialog").getByRole("button", { name: `Keep ${long} on EU` })
      const fit = () => keep.evaluate((el) => {
        const words = el.querySelector(".truncate")
        const [box, dialog] = [el.getBoundingClientRect(), el.closest("[role=alertdialog]").getBoundingClientRect()]
        return { width: box.width, inside: box.left >= dialog.left && box.right <= dialog.right, cut: words.scrollWidth > words.clientWidth, ellipsis: getComputedStyle(words).textOverflow }
      })
      /* Measured once the dialog's own opening has ended. */
      await keep.waitFor()
      await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)))
      const idle = await fit()
      assert.deepEqual(idle, { width: idle.width, inside: true, cut: true, ellipsis: "ellipsis" }, "cut with an ellipsis, inside the dialog")
      let release
      const released = new Promise((r) => { release = r })
      await page.route("**/api/slots/eu", async (r) => { if (r.request().method() !== "GET") await released; await r.continue().catch(() => {}) })
      await keep.click()
      await until(async () => (await keep.getAttribute("aria-busy")) === "true", "the keep out")
      assert.deepEqual(await fit(), idle, "spinning, as wide and still cut")
      release()
      await keep.waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  for (const width of [480, 639]) {
    test(`in Russian at ${width}px a Keep whose Exit's name is as long as a name goes is no wider than an Exit's menu, and leaves the connection's name its room`, async () => {
      seed()
      const long = "Потоковое видео и всё остальное для дома и дачи".padEnd(MAX_NAME_LENGTH, "и")
      daemon.set({ groups: new Map([...["home", "uk", "all-aurora"].map((id) => [id, daemon.group(id)]), ["us", picked("us", long, ["l-fra"])]]) })
      timed(US, HOME)
      const { page, close } = await open("groups/home", { width, height: 830, touch: true, locale: "ru-RU" })
      try {
        await page.getByRole("button", { name: /^Удалить Home/ }).click()
        const dialog = page.getByRole("alertdialog")
        const keep = dialog.getByRole("button", { name: `Оставить «${long}» на EU` })
        await keep.waitFor()
        await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)))
        const fit = await keep.evaluate((el) => {
          const row = el.closest("li")
          const [box, frame, name] = [el, el.closest("[role=alertdialog]"), row.querySelector("[title] > span:last-child")].map((x) => x.getBoundingClientRect())
          return {
            menu: box.width <= 11 * parseFloat(getComputedStyle(document.documentElement).fontSize), inside: box.right <= frame.right, beside: name.right <= box.left,
            lines: Math.round(name.height / parseFloat(getComputedStyle(row).lineHeight)), cut: getComputedStyle(el.querySelector(".truncate")).textOverflow, spills: row.scrollWidth > row.clientWidth,
          }
        })
        assert.deepEqual(fit, { menu: true, inside: true, beside: true, lines: 1, cut: "ellipsis", spills: false })
      } finally {
        await close()
      }
    })
  }

  test("a route a slot returns to says so in its facts, and its delete's row keeps the slot where it is", async () => {
    seed()
    seedLists()
    timed({ kind: "direct" }, { kind: "route", route: "sr-home" })
    const { page, close } = await open("routes/sr-home", { width: 1280 })
    try {
      await page.locator("[data-slot=route-heading]").getByRole("button", { name: "Rename Streams" }).waitFor()
      const line = page.locator("[data-slot=used-by]")
      await line.waitFor()
      assert.equal(await shownWords(line), "Used by EU (reverts)")
      await page.getByRole("button", { name: "Delete Streams" }).click()
      const row = dialogOf(page).getByRole("region", { name: "Used by" }).getByRole("listitem")
      await row.getByRole("button", { name: "Keep Direct on EU" }).click()
      await row.waitFor({ state: "detached" })
      await deleteOf(page).click()
      await until(() => requests("DELETE", "api/routes/sr-home").some((r) => r.status === 200), "Streams deleted")
    } finally {
      await close()
    }
  })

  test("a source a slot is on and returns to is one row: a new Exit for good ends both, and the row says it ends the timed switch", async () => {
    timed({ kind: "server", server: "l-ams" }, { kind: "group", group: "all-aurora" })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = dialogOf(page).getByRole("region", { name: "Used by" })
      const row = usedBy.getByRole("listitem")
      await row.waitFor()
      assert.equal(await row.count(), 1, "one row for the slot")
      assert.match(await row.innerText(), /^EU · on Amsterdam · ends its timed switch/)
      await row.getByRole("combobox", { name: "Exit of EU" }).click()
      await opened(page).locator('[cmdk-item][data-value="direct"]').click()
      await usedBy.waitFor({ state: "detached" })
      assert.deepEqual(edits().at(-1), { kind: "setExit", exit: { kind: "direct" }, duration: "always" })
      assert.deepEqual(daemon.slot("eu").revert, null)
      await deleteOf(page).click()
      await until(() => daemon.source("aurora") === undefined, "Aurora deleted")
    } finally {
      await close()
    }
  })
})

describe("Switch for in a slot's Exit menu", () => {
  test("17. Switch for is a stock toggle group: the arrows move the keys along its holds, Space chooses one, and back in the search Enter switches for that hold", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await exitOf(page).click()
      const choices = holds(opened(page))
      await choices.waitFor()
      const checked = () => choices.locator("[aria-checked=true]").innerText()
      await page.keyboard.type("Direct")
      await choices.getByRole("radio", { name: "Always", exact: true }).focus()
      const at = (hold) => choices.getByRole("radio", { name: hold, exact: true }).evaluate((el) => el === document.activeElement)
      await page.keyboard.press("ArrowRight")
      await until(() => at("1h"), "ArrowRight takes the keys to 1h")
      assert.equal(await checked(), "Always", "and chooses nothing")
      await page.keyboard.press("ArrowRight")
      await until(() => at("4h"), "ArrowRight again takes them to 4h")
      await page.keyboard.press("Space")
      await until(async () => (await checked()) === "4h", "Space chooses 4h")
      await opened(page).locator("[cmdk-input]").focus()
      await page.keyboard.press("Enter")
      await until(() => requests("PUT", "api/slots/eu").length === 1, "Enter switches")
      assert.deepEqual(JSON.parse(requests("PUT", "api/slots/eu")[0].body), { kind: "setExit", exit: { kind: "direct" }, duration: { seconds: 14_400 } }, "for 4 hours, not for good")
    } finally {
      await close()
    }
  })

  test("17. its holds are a compact toggle group, 24px tall, the three lengths one width and Always its own", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await exitOf(page).click()
      const choices = holds(opened(page))
      await choices.waitFor()
      const sizes = await choices.getByRole("radio").evaluateAll((all) => all.map((el) => ({ name: el.textContent, height: el.offsetHeight, width: el.offsetWidth, font: getComputedStyle(el).fontSize })))
      assert.deepEqual(sizes.map((x) => x.name), ["Always", "1h", "4h", "24h"])
      for (const x of sizes) assert.equal(x.height, 24, `${x.name} is 24px tall`)
      for (const x of sizes) assert.equal(x.font, "12px", `${x.name} in text-xs, as the label beside it`)
      assert.equal(new Set(sizes.slice(1).map((x) => x.width)).size, 1, "1h, 4h and 24h are one width")
    } finally {
      await close()
    }
  })
})
