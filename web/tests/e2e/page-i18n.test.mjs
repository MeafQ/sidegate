// End-to-end checks for EN/RU language toggle, browser locale detection, live switching, and Russian layout fit.
import assert from "node:assert/strict"
import fs from "node:fs"
import { describe, test } from "node:test"
import { groupView, homeLibrary, library, server, slotView, source } from "./fake-daemon.mjs"
import { daemon, open, opened, rowOf, servePage, until } from "./page-harness.mjs"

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
  test("the client picker explains dynamic IPs in Russian", async () => {
    const { page, close } = await open("", { locale: "ru-RU" })
    try {
      await page.getByRole("button", { name: "Добавить подключение" }).click()
      await page.getByRole("menuitem", { name: /Прокси/ }).click()
      await page.getByRole("button", { name: "Разрешённые клиенты" }).click()
      for (const text of ["Статический IP", "Не в сети", "Динамический IP", "IP может меняться"]) {
        await opened(page).getByText(text).first().waitFor()
      }
      await opened(page).getByRole("option", { name: /NAS/ }).click()
      assert.equal((await page.locator("[data-slot=allow-box] [data-chip]").innerText()).replace(/\s+/g, " "), "NAS 192.168.1.20")
    } finally { await close() }
  })

  test("a new connection's name and the notifications' region are in Russian, and a VPN Client's name, which UniFi gets, is not", async () => {
    const { page, close } = await open("", { locale: "ru-RU" })
    try {
      await page.getByRole("region", { name: /^Уведомления/ }).waitFor({ state: "attached" })
      for (const [kind, name] of [[/^Сеть/, "Сеть 1"], [/^Прокси/, "Прокси 1"], [/^Проброс порта/, "Проброс порта 1"], [/^VPN-клиент/, "Client 1"]]) {
        await page.getByRole("button", { name: "Добавить подключение", exact: true }).click()
        await page.getByRole("menuitem", { name: kind }).click()
        const dialog = page.getByRole("dialog")
        assert.equal(await dialog.getByRole("textbox", { name: "Имя", exact: true }).inputValue(), name)
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "detached" })
      }
    } finally { await close() }
  })

  test("a pasted line and a URL the daemon refuses say why in Russian", async () => {
    const { page, close } = await open("rulesets", { locale: "ru-RU" })
    try {
      await page.getByRole("main").getByRole("button", { name: "Добавить", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Добавить список правил" })
      const entries = dialog.getByLabel("URL или записи")
      await entries.fill("example.com\n10.0.0.1")
      await dialog.getByRole("button", { name: "Добавить", exact: true }).click()
      await dialog.getByText("Частный IP-диапазон в строке 2", { exact: true }).waitFor()
      for (const [code, words] of [["timeout", "Тайм-аут"], ["http_404", "HTTP 404"], ["network", "Ошибка подключения"]]) {
        daemon.set({ listFetchAnswer: code })
        await entries.fill(`https://lists.example/${code}`)
        await dialog.getByText(`Не удалось прочитать URL: ${words}`, { exact: true }).waitFor()
      }
    } finally { await close() }
  })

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
      await until(async () => /Analytics/.test(await content.innerText()), "EN settings")
      assert.match(await content.innerText(), /Updates/)

      await trigger.click()
      await page.getByRole("menuitemradio", { name: /Русский/ }).click()
      await until(async () => /Аналитика/.test(await content.innerText()), "RU settings live")
      assert.match(await content.innerText(), /Обновления/)

      // Switch back to English on Dashboard
      await page.getByRole("link", { name: /^Обзор$/ }).click()
      await until(async () => /Добавить подключение/.test(await content.innerText()), "RU dashboard")
      await trigger.click()
      await page.getByRole("menuitemradio", { name: /English/ }).click()
      await until(async () => /Add connection/.test(await content.innerText()), "EN dashboard live")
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
      assert.match(await page.locator("main").innerText(), /Добавить подключение/)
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

  test("PWA assets serve cleanly, theme-color tracks light/dark, and mobile touch controls keep uniform height with unclipped Russian layouts", async () => {
    const home = homeLibrary()
    daemon.set({
      ...library([...home.lists.values()], [...home.routes.values()]),
      catalogue: [
        server("de", "Финляндия | TCP", "FI", 76, { source: "acme" }),
        server("nl", "Нидерланды", "NL", 85, { source: "acme" }),
      ],
      sources: new Map([["acme", { ...source(2), id: "acme", name: "LastdepVPN", order: ["de", "nl"] }]]),
      groups: new Map([["def", { ...groupView("def", 1, { name: "Default", members: { sources: { not: false, values: [] }, countries: { not: false, values: [] }, protocols: { not: false, values: [] }, include: "", exclude: "", box: null }, ticked: [] }), resolved: ["de", "nl"], order: ["de", "nl"], firstChoice: "de" }]]),
      slots: new Map([["eu", slotView("eu", 1, { name: "UniFi OS", exit: { kind: "group", group: "def" }, appliedServer: "de", server: "de" })]]),
    })
    const manifest = await fetch(daemon.url + "manifest.webmanifest")
    assert.equal(manifest.status, 200)
    assert.equal(manifest.headers.get("content-type"), "application/manifest+json")
    const parsed = await manifest.json()
    assert.equal(parsed.display, "standalone")
    const icon = await fetch(daemon.url + "apple-touch-icon.png")
    assert.equal(icon.status, 200)
    assert.equal(icon.headers.get("content-type"), "image/png")
    const png = fs.readFileSync(new URL("../../public/apple-touch-icon.png", import.meta.url))
    assert.deepEqual(Buffer.from(await icon.arrayBuffer()), png, "the served icon is public/'s")

    for (const [width, height] of [[390, 844], [430, 932]]) {
      const { page, close } = await open("", { locale: "ru-RU", width, height, touch: true, theme: "dark" })
      try {
        await until(async () => (await page.evaluate(() => document.querySelector("meta[name=theme-color]")?.getAttribute("content"))) === "#0a0a0a", "dark theme-color")
        const href = await page.evaluate(() => document.querySelector("link[rel=apple-touch-icon]")?.getAttribute("href") ?? "")
        const inline = "data:image/png;base64,"
        assert.ok(href.startsWith(inline), `the home-screen icon is inlined: ${href.slice(0, 40)}`)
        assert.deepEqual(Buffer.from(href.slice(inline.length), "base64"), png, "the inlined icon is public/'s")
        const trigger = page.locator("[role=combobox]").first()
        await trigger.waitFor()
        await trigger.tap()
        await page.locator("[cmdk-list]").waitFor()
        await until(() => page.locator("[data-slot=popover-content]").evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "popover zoom settles")
        const menu = await page.evaluate(() => {
          const trig = Math.round(document.querySelector("[role=combobox]")?.getBoundingClientRect().height ?? 0)
          const search = Math.round(document.querySelector("[data-slot=popover-content] [data-slot=input-group]")?.getBoundingClientRect().height ?? 0)
          const hold = Math.round(document.querySelector("[data-slot=menu-footer] [data-slot=toggle-group-item]")?.getBoundingClientRect().height ?? 0)
          const gaps = [...document.querySelectorAll("[cmdk-group-heading]")].flatMap((h) => {
            const spans = h.querySelectorAll("span > span > span")
            return spans.length >= 2 ? [Math.round(spans[1].getBoundingClientRect().left - spans[0].getBoundingClientRect().right)] : []
          })
          return { trig, search, hold, gaps }
        })
        assert.ok(Math.abs(menu.trig - menu.search) <= 1, `trigger (${menu.trig}) matches search (${menu.search}) at ${width}px`)
        assert.ok(Math.abs(menu.hold - menu.search) <= 1, `hold toggle (${menu.hold}) matches search (${menu.search}) at ${width}px`)
        assert.ok(menu.gaps.length > 0 && menu.gaps.every((g) => g >= 6), `Ping/Stability header gap at ${width}px: ${JSON.stringify(menu.gaps)}`)

        await page.goto(daemon.url + "rulesets?inspect=roscom")
        await page.locator("[data-slot=profile]").waitFor()
        const clipped = await page.evaluate(() =>
          [...document.querySelectorAll("[data-slot=profile] thead th")]
            .filter((th) => th.scrollWidth > th.clientWidth + 1)
            .map((th) => th.textContent?.trim()),
        )
        assert.deepEqual(clipped, [], `expanded Russian profile headers clipped at ${width}px`)
      } finally {
        await close()
      }
    }
    const { page: lightPage, close: closeLight } = await open("", { locale: "ru-RU", width: 390, height: 844, touch: true, theme: "light" })
    try {
      await until(async () => (await lightPage.evaluate(() => document.querySelector("meta[name=theme-color]")?.getAttribute("content"))) === "#ffffff", "light theme-color")
    } finally {
      await closeLight()
    }
  })
})
