// The page end to end against the fake daemon: the searchable pickers, the Exit menu, the rule list picker and a filter's editor,
// as one grammar: a fresh session each opening, the current row first, a short screen's list alone giving way, and the keys kept.
import assert from "node:assert/strict"
import { MAX_NAME_LENGTH } from "../../src/lib/schema.ts"
import { groupView, library, manualList, routeOf, rule, slotView } from "./fake-daemon.mjs"
import { daemon, describe, highlightOf, open, opened, openFilter, rowOf, tableOf, test, tile, until } from "./page-harness.mjs"

const HOUR = 3_600_000
const among = (...values) => ({ not: false, values })
const picked = (id, name, ticked) => groupView(id, 1, { name, members: { sources: among(), countries: among(), protocols: among(), include: "", exclude: "", box: "ticked" }, ticked })
const activeLabel = (page) => page.evaluate(() => {
  const el = document.activeElement
  return el?.matches("[data-slot=popover-content]") ? "popover-content" : el?.getAttribute("aria-label") ?? el?.textContent?.trim()
})
const coarse = async (page, context) => {
  const cdp = await context.newCDPSession(page)
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
}
/** A route Home with one rule on US streaming, beside Ads. */
const seedRoute = () => daemon.set(library([manualList("us", "US streaming", "video.example\n"), manualList("ads", "Ads", "ads.example\n")],
  [routeOf("home", "Home", { kind: "direct" }, [rule("r1", { kind: "block" }, { refs: [{ source: "us", slice: "" }] })])]))

describe("a picker", () => {
  test("a rule's Exit menu opens fresh however it closed: Escape or a press outside leaves no search, and the highlight is back on the current row", async () => {
    seedRoute()
    const { page, close } = await open("routes/home")
    try {
      for (const name of ["Exit of rule 1"]) {
        const trigger = page.getByRole("combobox", { name, exact: true })
        for (const shut of ["Escape", "a press outside"]) {
          await trigger.click()
          const menu = opened(page)
          const current = await menu.locator("[cmdk-item][data-current]").getAttribute("data-value")
          await until(async () => (await highlightOf(menu)).drawn[0] === current, `${name}: it opens on the current row`)
          await page.keyboard.type("zzz")
          await until(async () => (await highlightOf(menu)).drawn.length === 0, `${name}: the search leaves no row`)
          if (shut === "Escape") await page.keyboard.press("Escape")
          else await page.mouse.click(5, 5)
          await menu.waitFor({ state: "detached" })
          await trigger.click()
          assert.equal(await opened(page).locator("[cmdk-input]").inputValue(), "", `${name}, after ${shut}: no search left`)
          await until(async () => (await highlightOf(opened(page))).drawn[0] === current, `${name}, after ${shut}: the current row highlighted again`)
          await page.keyboard.press("Escape")
          await opened(page).waitFor({ state: "detached" })
        }
      }
    } finally {
      await close()
    }
  })

  test("on a 360 px phone a timed switch's band stacks Keep and Revert under how long is left, each named whole", async () => {
    daemon.set({ groups: new Map([["media", picked("media", "Home media", ["l-ams"])], ["office", picked("office", "Office VPN", ["l-fra"])], ["all-aurora", daemon.group("all-aurora")]]) })
    daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "group", group: "media" } })]]) })
    daemon.changeSlot("eu", { exit: { kind: "group", group: "media" }, revert: { exit: { kind: "group", group: "office" }, at: new Date(Date.now() + 4 * HOUR).toISOString() } })
    const { page, context, close } = await open("", { width: 360, height: 740, touch: true })
    try {
      await coarse(page, context)
      await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).click()
      const band = opened(page).locator("[data-slot=timed-band]")
      await band.waitFor()
      const look = await band.evaluate((el) => {
        const [left, ...buttons] = [el.firstElementChild, ...el.querySelectorAll("button")]
        return {
          height: el.getBoundingClientRect().height,
          below: buttons.every((b) => b.getBoundingClientRect().top >= left.getBoundingClientRect().bottom),
          cut: buttons.map((b) => b.querySelector(".truncate")).filter((s) => s.scrollWidth > s.clientWidth).map((s) => s.textContent),
        }
      })
      assert.ok(look.height > 44, `the band takes two lines: ${look.height}`)
      assert.ok(look.below, "Keep and Revert stand under how long is left")
      assert.deepEqual(look.cut, [], "Keep Home media and Revert to Office VPN are whole")
    } finally {
      await close()
    }
  })

  test("a timed switch between long names keeps Keep and Revert inside the wide menu, and a hold's hint names the way back whole, in Russian on a desktop and a tablet", async () => {
    const [media, office] = ["Home media and living room", "Office VPN, second floor"]
    daemon.set({ groups: new Map([["media", picked("media", media, ["l-ams"])], ["office", picked("office", office, ["l-fra"])], ["all-aurora", daemon.group("all-aurora")]]) })
    daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "group", group: "media" } })]]) })
    daemon.changeSlot("eu", { exit: { kind: "group", group: "media" }, revert: { exit: { kind: "group", group: "office" }, at: new Date(Date.now() + 4 * HOUR).toISOString() } })
    for (const [width, touch] of [[1280, false], [768, true]]) {
      const { page, close } = await open("", { width, height: 900, touch, locale: "ru-RU" })
      try {
        await page.locator("[data-tile=eu] [role=combobox]").click()
        const menu = opened(page)
        const band = menu.locator("[data-slot=timed-band]")
        await band.waitFor()
        const height = () => menu.evaluate((el) => el.offsetHeight)
        const always = await height()
        await menu.getByRole("radio", { name: "1ч", exact: true }).click()
        const hint = menu.getByText(`Затем вернётся «${office}»`, { exact: true })
        await hint.waitFor()
        const whole = (el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1
        assert.ok(await hint.evaluate(whole), `${width} px: the hint is whole`)
        assert.equal(await height(), always, `${width} px: and takes no room of its own`)
        const past = await band.evaluate((el) => {
          const edge = el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight)
          return [...el.querySelectorAll("button")].map((b) => [b.innerText, b.getBoundingClientRect().right <= edge + 0.5, b.querySelector(".truncate").scrollWidth <= b.querySelector(".truncate").clientWidth])
        })
        assert.deepEqual(past, [[`Оставить «${media}»`, true, true], [`Вернуть «${office}»`, true, true]], `${width} px: inside the band, and whole`)
      } finally {
        await close()
      }
    }
  })

  for (const [width, touch] of [[1280, false], [768, true], [360, true]]) test(`choosing a hold keeps the menu's height with the longest exit name, at ${width}px`, async () => {
    for (const name of ["Office VPN, second floor and the meeting rooms".padEnd(MAX_NAME_LENGTH, "x"), "Ш".repeat(MAX_NAME_LENGTH)]) {
      daemon.set({ groups: new Map([["office", picked("office", name, ["l-fra"])]]), slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "group", group: "office" } })]]) })
      const { page, close } = await open("", { width, height: 900, touch, locale: "ru-RU" })
      try {
        await page.locator("[data-tile=eu] [role=combobox]").click()
        const menu = opened(page)
        const hint = menu.getByText(`Затем вернётся «${name}»`, { exact: true })
        const hold = (word) => menu.getByRole("radio", { name: word, exact: true }).click()
        const heights = () => menu.evaluate((el) => [el.offsetHeight, el.querySelector("[data-slot=menu-footer]").offsetHeight])
        await hint.waitFor({ state: "hidden" })
        const always = await heights()
        await hold("24ч")
        await hint.waitFor()
        assert.deepEqual(await heights(), always, "24h")
        assert.ok(await hint.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1), "the name is whole")
        if (name.startsWith("Ш") && width > 360) assert.ok(await hint.evaluate((el) => el.offsetHeight >= 2.9 * parseFloat(getComputedStyle(el).lineHeight)), "in three lines or more")
        await hold("Всегда")
        await hint.waitFor({ state: "hidden" })
        assert.deepEqual(await heights(), always, "and back")
      } finally {
        await close()
      }
    }
  })

  test("after a Switch for hold is picked, a typed letter goes to the Exit menu's search while the arrows still move along the holds", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = opened(page)
      const holds = menu.getByRole("radiogroup", { name: "Switch for" })
      await holds.getByRole("radio", { name: "1h", exact: true }).click()
      await page.keyboard.press("ArrowRight")
      await until(async () => (await activeLabel(page)) === "4h", "the arrows move along the holds")
      await page.keyboard.type("fra")
      const search = menu.locator("[cmdk-input]")
      await until(async () => (await search.inputValue()) === "fra", "the letters land in the search")
      assert.ok(await search.evaluate((el) => el === document.activeElement), "and the keys with them")
      assert.equal(await holds.locator('[aria-checked="true"]').innerText(), "1h", "the hold stays")
    } finally {
      await close()
    }
  })

  test("on a 390 × 640 phone Country's editor fits the screen, its list alone scrolling, takes the keys in its frame, hides its regions while it searches, and offers Clear filter on is none of with nothing ticked", async () => {
    const { page, context, close } = await open("servers", { width: 390, height: 640, touch: true })
    try {
      await coarse(page, context)
      await rowOf(page, "Paris").waitFor()
      await page.getByRole("button", { name: "Filter", exact: true }).click()
      const dialog = page.getByRole("dialog")
      await dialog.waitFor()
      assert.equal(await activeLabel(page), "popover-content", "under a finger the frame takes the keys, so no keyboard comes up")
      await dialog.getByRole("tab", { name: "Country", exact: true }).click()
      const search = dialog.getByRole("combobox", { name: "Search country" })
      await search.waitFor()
      const fit = await dialog.evaluate((el) => {
        const list = el.querySelector("[cmdk-list]")
        return { bottom: el.getBoundingClientRect().bottom, screen: innerHeight, scrolls: list.scrollHeight > list.clientHeight }
      })
      assert.ok(fit.bottom <= fit.screen, `the editor ends inside the screen: ${JSON.stringify(fit)}`)
      assert.ok(fit.scrolls, "its list scrolls in what is left")
      const regions = dialog.getByRole("group", { name: "Regions" })
      await regions.waitFor()
      await search.tap()
      await page.keyboard.type("ger")
      await regions.waitFor({ state: "detached" })
      await dialog.getByRole("option", { name: /^Germany/ }).waitFor()
      await search.fill("")
      await regions.waitFor()
      assert.equal(await dialog.getByRole("button", { name: "Clear filter", exact: true }).count(), 0, "nothing set, nothing to clear")
      await dialog.getByRole("radio", { name: "is none of" }).click()
      await dialog.getByRole("button", { name: "Clear filter", exact: true }).click()
      await until(async () => (await dialog.getByRole("radio", { name: "is any of" }).getAttribute("aria-checked")) === "true", "Clear filter unsets is none of")
      await dialog.getByRole("button", { name: "Clear filter", exact: true }).waitFor({ state: "detached" })
      assert.equal(await activeLabel(page), "popover-content", "its keys go back to the frame as it goes")
    } finally {
      await close()
    }
  })

  test("a chip that goes with the keys gives them to the chip after it, and the last one to Filter, by its × or by its editor closed on nothing set", async () => {
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Paris").waitFor()
      await (await openFilter(page, "Status")).getByRole("checkbox", { name: /^Online/ }).click()
      await page.keyboard.press("Escape")
      await (await openFilter(page, "Country")).getByRole("option", { name: /^Germany/ }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
      assert.deepEqual((await tableOf(page)).chips.map((c) => c.split(" ")[0]), ["Status", "Country"])
      await page.getByRole("button", { name: "Remove Status filter", exact: true }).click()
      await until(async () => (await activeLabel(page)) === "Edit Country filter", "the × gives the keys to the chip after it")
      await page.keyboard.press("Enter")
      const editor = page.getByRole("dialog")
      await editor.getByRole("button", { name: "Clear filter", exact: true }).click()
      await page.keyboard.press("Escape")
      await editor.waitFor({ state: "detached" })
      await until(async () => (await activeLabel(page)) === "Filter", "the last chip gives them to Filter")
      assert.deepEqual((await tableOf(page)).chips, [], "no chip left")
    } finally {
      await close()
    }
  })

  test("Selection is one choice of two from the keys: it opens on its first choice, an arrow moves along them, Space chooses one and Space again unsets it", async () => {
    const { page, close } = await open("groups/all-aurora")
    try {
      await rowOf(page, "Paris").waitFor()
      const dialog = await openFilter(page, "Selection")
      await until(async () => /^Selected \(\d+\)$/.test(await activeLabel(page)), "the keys on its first choice")
      await page.keyboard.press("ArrowRight")
      await until(async () => /^Not selected \(\d+\)$/.test(await activeLabel(page)), "an arrow moves to the other choice")
      await page.keyboard.press("Space")
      await until(async () => (await tableOf(page)).chips[0] === "☐ Not selected", "Space chooses it")
      await page.keyboard.press("Space")
      await until(async () => (await tableOf(page)).chips.every((c) => !/^(☑|☐) /.test(c)), "Space again unsets it")
      assert.equal(await dialog.getByRole("combobox").count(), 0, "no search")
    } finally {
      await close()
    }
  })

  test("Status has no search: its first box takes the keys, the arrows move along its three, and Space or Enter ticks one", async () => {
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Paris").waitFor()
      const dialog = await openFilter(page, "Status")
      const box = (name) => dialog.getByRole("checkbox", { name: new RegExp(`^${name}`) })
      await until(() => box("Online").evaluate((el) => el === document.activeElement), "the first box has the keys")
      assert.equal(await dialog.getByRole("combobox").count(), 0, "no search for three values")
      await page.keyboard.press("ArrowDown")
      assert.ok(await box("Offline").evaluate((el) => el === document.activeElement), "an arrow moves to the next box")
      await page.keyboard.press("Space")
      await until(async () => (await box("Offline").getAttribute("aria-checked")) === "true", "Space ticks it")
      await page.keyboard.press("ArrowDown")
      await page.keyboard.press("Enter")
      await until(async () => (await box("Unchecked").getAttribute("aria-checked")) === "true", "Enter ticks it")
      await page.keyboard.press("ArrowUp")
      await page.keyboard.press("ArrowUp")
      assert.ok(await box("Online").evaluate((el) => el === document.activeElement), "the arrows go back up to the first")
      await dialog.getByRole("button", { name: "Clear filter", exact: true }).waitFor()
    } finally {
      await close()
    }
  })
})
