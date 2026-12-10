// End-to-end checks for EN/RU language toggle, browser locale detection, live switching, and Russian layout fit.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, server, slotView, source } from "./fake-daemon.mjs"
import { daemon, open, rowOf, servePage, until } from "./page-harness.mjs"

servePage()

function seedFull() {
  daemon.set({
    catalogue: [
      server("de", "Germany", "DE", 28, { source: "acme" }),
      server("nl", "Netherlands", "NL", 42, { source: "acme" }),
    ],
    sources: new Map([["acme", { ...source(2), id: "acme", name: "Acme", order: ["de", "nl"] }]]),
    groups: new Map([["mine", { ...groupView("mine", 1, { name: "Fast EU", members: { sources: { not: false, values: [] }, countries: { not: false, values: [] }, protocols: { not: false, values: [] }, include: "", exclude: "", box: "ticked" }, ticked: ["de"] }), resolved: ["de"], order: ["de"], firstChoice: "de" }]]),
    slots: new Map([["eu", slotView("eu", 2, { name: "EU", exit: { kind: "source", source: "acme" }, appliedServer: "de", server: "de" })]]),
    latest: "v0.2.0",
  })
}

describe("EN/RU localization and header polish", () => {
  test("the language dropdown switches EN -> RU -> EN live, updates html lang, and persists across reload", async () => {
    seedFull()
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Germany").waitFor()
      const trigger = page.locator("[data-slot=locale-toggle]")
      const sidebar = page.getByRole("navigation")
      assert.equal(await page.evaluate(() => document.documentElement.lang), "en")
      assert.match(await sidebar.innerText(), /All servers/)

      // Switch to Russian via dropdown (including memoized ServerRow cells)
      await trigger.click()
      const ruItem = page.getByRole("menuitemradio", { name: /Русский/ })
      await ruItem.waitFor()
      assert.equal(await page.getByRole("menuitemradio", { name: /English/ }).getAttribute("aria-checked"), "true")
      await ruItem.click()
      await until(async () => (await page.evaluate(() => document.documentElement.lang)) === "ru", "html lang=ru")
      assert.match(await sidebar.innerText(), /Все серверы/)
      assert.match(await page.locator("thead").innerText(), /Пинг/)
      assert.match(await page.locator("thead").innerText(), /Используется/)
      assert.match(await rowOf(page, "Germany").innerText(), /мс/)
      assert.match(await page.locator("main").innerText(), /2 сервера/)
      assert.equal(await page.evaluate(() => localStorage.getItem("sidegate-locale")), "ru")

      // Reload preserves Russian
      await page.reload()
      await rowOf(page, "Germany").waitFor()
      assert.equal(await page.evaluate(() => document.documentElement.lang), "ru")
      assert.match(await sidebar.innerText(), /Все серверы/)

      // Switch back to English via dropdown
      await trigger.click()
      assert.equal(await page.getByRole("menuitemradio", { name: /Русский/ }).getAttribute("aria-checked"), "true")
      await page.getByRole("menuitemradio", { name: /English/ }).click()
      await until(async () => (await page.evaluate(() => document.documentElement.lang)) === "en", "html lang=en")
      assert.match(await sidebar.innerText(), /All servers/)
      assert.match(await rowOf(page, "Germany").innerText(), /ms/)
      assert.equal(await page.evaluate(() => localStorage.getItem("sidegate-locale")), "en")
    } finally {
      await close()
    }
  })

  test("switching language updates Settings and Dashboard body content immediately without reloading", async () => {
    seedFull()
    const { page, close } = await open("settings")
    try {
      const content = page.locator("[data-scroller]")
      const trigger = page.locator("[data-slot=locale-toggle]")
      await until(async () => /Gateway services/.test(await content.innerText()), "EN settings")
      assert.match(await content.innerText(), /Updates/)

      await trigger.click()
      await page.getByRole("menuitemradio", { name: /Русский/ }).click()
      await until(async () => /Службы шлюза/.test(await content.innerText()), "RU settings live")
      assert.match(await content.innerText(), /Обновления/)

      // Switch back to English on Dashboard
      await page.getByRole("link", { name: /^Обзор$/ }).click()
      await until(async () => /Добавить клиента/.test(await content.innerText()), "RU dashboard")
      await trigger.click()
      await page.getByRole("menuitemradio", { name: /English/ }).click()
      await until(async () => /Add client/.test(await content.innerText()), "EN dashboard live")
    } finally {
      await close()
    }
  })

  test("browser locale ru-RU auto-selects Russian when localStorage is empty", async () => {
    seedFull()
    const { page, close } = await open("", { locale: "ru-RU" })
    try {
      await until(async () => (await page.evaluate(() => document.documentElement.lang)) === "ru", "auto ru")
      assert.match(await page.getByRole("navigation").innerText(), /Обзор/)
      assert.match(await page.locator("main").innerText(), /Добавить клиента/)
      await page.locator("[data-slot=locale-toggle]").click()
      assert.equal(await page.getByRole("menuitemradio", { name: /Русский/ }).getAttribute("aria-checked"), "true")
    } finally {
      await close()
    }
  })

  test("Update icon uses brand purple and group selection chip renders checkbox + localized word without clipping or overflow", async () => {
    seedFull()
    const { page, close } = await open("groups/mine", { locale: "ru-RU", width: 1280 })
    try {
      await rowOf(page, "Germany").waitFor()
      // Update icon is colored in brand purple
      const updateIcon = page.locator("[data-slot=update-mark]").first()
      await updateIcon.waitFor()
      assert.match((await updateIcon.getAttribute("class")) ?? "", /\btext-brand\b/)

      // Selection chip shows checkbox icon + "Выбранные" without "Выбор ..." prefix
      const chip = page.locator("[data-chip-edit]").first()
      await chip.waitFor()
      assert.equal((await chip.innerText()).trim(), "Выбранные")

      // Key pages fit at desktop (1280) and mobile (390) with zero horizontal overflow or clipped table headers
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 })
        for (const path of ["", "servers", "groups/mine", "rulesets", "events", "settings"]) {
          await page.goto(daemon.url + path)
          await page.locator("main").waitFor()
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
          assert.ok(overflow <= 1, `${path || "/"} at ${width}px overflowed by ${overflow}px`)
          const clipped = await page.evaluate(() =>
            [...document.querySelectorAll("thead th")]
              .filter((th) => th.clientWidth > 0)
              .flatMap((th) => {
                const span = th.querySelector(".truncate")
                if (th.scrollWidth > th.clientWidth + 1) return [`${th.textContent?.trim()} (${th.scrollWidth} > ${th.clientWidth})`]
                if (span && span.clientWidth > 0 && span.scrollWidth > span.clientWidth) return [`${th.textContent?.trim()} span (${span.scrollWidth} > ${span.clientWidth})`]
                return []
              }),
          )
          assert.deepEqual(clipped, [], `${path || "/"} at ${width}px clipped headers`)
        }
      }
    } finally {
      await close()
    }
  })
})
