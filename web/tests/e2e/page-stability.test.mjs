// The page end to end against the fake daemon: the Stability column, and the reference feed's servers and columns.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { acme, failureStates, groupView, source } from "./fake-daemon.mjs"
import {
  servePage, card, daemon, ENGINES, headingOf, open, openFilter, refreshButton, requests, rowOf, shownWords, toneOf, until,
} from "./page-harness.mjs"

servePage()

describe("the Stability column", () => {
  const LAST = /^Last failure (today|Mon|Tue|Wed|Thu|Fri|Sat|Sun|[A-Z][a-z]{2} \d{1,2},) \d\d:\d\d$/
  /** Each state's lit bars, none for the dash of one not checked, and what a screen reader hears of its card, in the card's order. */
  const CELLS = {
    "Germany · proxy": [4, ["No failure in 7d", "Seen working 7d"]],
    "Netherlands · proxy": [3, ["1 failure in 7d", "Seen working 7d", LAST]],
    "Netherlands · proxy-2": [2, ["2 failures in 7d", "Seen working 7d", LAST]],
    "Finland · proxy": [1, ["4 failures in 7d", "Seen working 7d", LAST]],
    "Finland · proxy-2": [1, ["9 failures in 7d", "Seen working 7d", LAST]],
    "Sweden · proxy": [0, ["23 failures in 7d", "Seen working 7d", LAST]],
    "Poland · proxy": [2, ["No failure in 7d", "Seen working 7h"]],
    "Lithuania · proxy": [1, ["1 failure in 7d", "Seen working 12h", LAST]],
    "Latvia · proxy": [1, ["3 failures in 7d", "Seen working 3d", LAST]],
    "Iceland · proxy": [1, ["1 failure in 7d", "Seen working 2d", LAST]],
    "Norway · proxy": [0, ["No failure in 7d", "Not seen working in 7d", LAST]],
    "Estonia · proxy": [null, ["Not checked yet"]],
    "Ireland · proxy": [null, ["Not checked in 7d", LAST]],
    "Denmark · proxy": [0, ["1,200 failures in 7d", "Seen working 7d", LAST]],
    "Czechia · proxy": [2, ["No failure in 7d", "Seen working 20h"]],
    "Austria · proxy": [1, ["2 failures in 7d", "Time seen working not known", LAST]],
  }
  const UNITS = { m: "minute", h: "hour", d: "day" }
  const spoken = (line) => (line instanceof RegExp ? line.source.slice(1, -1)
    : line.replace(/ in 7d$/, " in the last 7 days").replace(/(\d+)(m|h|d)$/, (_, n, u) => `${n} ${UNITS[u]}${n === "1" ? "" : "s"}`).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  /** The sentence a screen reader hears for a state's cell. */
  const heard = (label) => {
    const [lit, lines] = CELLS[label]
    const said = lines.map(spoken).join("\\. ")
    return new RegExp(lit === null ? `^Stability ${said.charAt(0).toLowerCase()}${said.slice(1)}\\.$` : `^Stability ${lit} of 4\\. ${said}\\.$`)
  }
  /** What a state's card shows for each sentence heard: a name and its value. */
  const shownOf = (line) => line instanceof RegExp ? [line]
    : line === "Not checked yet" || line === "Not checked in 7d" ? ["Failures —", "Seen working —"]
    : line === "No failure in 7d" ? ["Failures 0"]
    : /^[\d,]+ failures? in 7d$/.test(line) ? [`Failures ${line.split(" ")[0]}`]
    : line === "Not seen working in 7d" ? ["Seen working 0m"]
    : line === "Time seen working not known" ? ["Seen working —"]
    : [line]
  const shown = (label) => CELLS[label][1].flatMap(shownOf)
  /** A card's lines, each name joined to its value, as the card's grid shows them side by side. */
  const paired = (lines) => lines.reduce((out, l, i) => (i % 2 === 0 ? [...out, l] : [...out.slice(0, -1), `${out.at(-1)} ${l}`]), [])
  /** The first line of a state's card. */
  const first = (label) => shown(label)[0]
  const seed = () => daemon.set({ catalogue: failureStates().map((x) => x.server) })
  /** Where an element's words or marks end, wherever its box does. */
  const right = (locator) => locator.evaluate((el) => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect().right })
  const menuOption = (page) => (label) => page.getByRole("dialog").getByRole("option").filter({ hasText: `${label} · Aurora` })
  /** The lit bars of a row's or an option's cell, and their right edge. */
  const bars = (within) => within.locator("[data-slot=bars]").evaluate((el) => ({ lit: el.dataset.lit === undefined ? null : Number(el.dataset.lit), right: el.getBoundingClientRect().right }))
  /** Opens the Exit menu and waits for it to finish zooming in, so what it measures is where it rests. */
  const openMenu = async (page) => {
    await page.goto(daemon.url)
    await page.getByRole("combobox", { name: "Exit of EU" }).click()
    await menuOption(page)("Estonia · proxy").waitFor()
    await until(() => page.getByRole("dialog").evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "the menu to settle")
    return page.getByRole("dialog")
  }
  /** The tone of every empty cell's dash in a row or an option. */
  const dashTones = (within) => within.getByText("—", { exact: true }).evaluateAll((els) => els.map((el) => {
    const probe = document.createElement("span")
    probe.style.color = "var(--muted-foreground)"
    document.body.append(probe)
    const muted = getComputedStyle(probe).color
    probe.remove()
    return getComputedStyle(el).color === muted ? "muted" : "plain"
  }))

  for (const [width, theme] of [[360, "dark"], [768, "light"], [1280, "dark"]]) {
    test(`17. at ${width} px, ${theme}, each state reads as written in the table and the Exit menu, Ping and the bars against the right edge`, async () => {
      seed()
      const { page, close } = await open("servers", { width, theme })
      try {
        await rowOf(page, "Estonia · proxy").waitFor()
        const head = (name) => page.locator("thead th").filter({ hasText: name })
        const [stabilityRight, pingRight] = [await right(head("Stability").getByRole("button")), await right(head("Ping"))]
        for (const [label, [lit]] of Object.entries(CELLS)) {
          const cell = await bars(rowOf(page, label))
          assert.equal(cell.lit, lit, `${theme} table: ${label}'s bars`)
          assert.ok(Math.abs(cell.right - stabilityRight) <= 1, `${theme} table: ${label}'s bars end at the header's right edge, ${cell.right} and ${stabilityRight}`)
          assert.equal(await rowOf(page, label).getByRole("button", { name: heard(label) }).count(), 1, `${theme}: a screen reader hears ${label}'s cell as its level and its card`)
        }
        assert.ok(Math.abs((await right(rowOf(page, "Germany · proxy").locator("td").nth(5))) - pingRight) <= 1, `${theme}: Ping ends at its header's right edge`)
        assert.deepEqual(await dashTones(rowOf(page, "Estonia · proxy")), ["muted", "muted", "muted"], `${theme}: Ping's and Used by's empty dashes are muted, and Stability's`)

        const list = await openMenu(page)
        const heading = list.locator("[cmdk-group-heading]").filter({ hasText: "Single servers" })
        assert.match(await heading.innerText(), /^Single servers · No failover\s*Ping\s*Stability$/, "a header line over the cells")
        const menuRight = await right(heading.locator('button[aria-label="Stability"]'))
        const menuPingRight = await right(heading.getByText("Ping", { exact: true }))
        for (const [label, [lit]] of Object.entries(CELLS)) {
          const cell = await bars(menuOption(page)(label))
          assert.equal(cell.lit, lit, `${theme} menu: ${label}'s bars`)
          assert.ok(Math.abs(cell.right - menuRight) <= 1, `${theme} menu: ${label}'s bars end at the header's right edge`)
          const named = list.getByRole("option", { name: new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} · Aurora.*${heard(label).source.slice(1)}`) })
          assert.equal(await named.count(), 1, `${theme}: in the menu a screen reader hears ${label}'s cell`)
        }
        assert.ok(Math.abs((await right(menuOption(page)("Germany · proxy").getByText("40 / 56 ms", { exact: true }))) - menuPingRight) <= 1, `${theme} menu: Ping ends at its header's right edge`)
        assert.deepEqual(await dashTones(menuOption(page)("Estonia · proxy")), ["muted", "muted"], `${theme}: in the menu Ping's empty dash is muted, and Stability's`)
        const group = await list.getByRole("option").filter({ hasText: "All Aurora" }).evaluate((el) => [el.textContent, el.querySelector("[data-slot=bars]") === null])
        assert.deepEqual([group[0].endsWith("—"), group[1]], [true, true], `${theme}: a pool whose first choice the page hasn't read has no stability to say: ${group}`)
      } finally {
        await close()
      }
    })
  }

  test("17. the bars are the text's colour, never a trouble's, with lit and unlit at least 3:1 apart in both themes, on a plain row and the highlighted option", async () => {
    for (const theme of ["dark", "light"]) {
      seed()
      const { page, close } = await open("servers", { width: 1280, theme })
      /** The contrast between a cell's lit and unlit bars, each blended over what is behind it, and whether the lit one is the text's colour. */
      const contrast = (within) => within.locator("[data-slot=bars]").evaluate((el) => {
        const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
        const rgb = (colour) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data.slice(0, 3)] }
        let behind = el
        while (behind && ["rgba(0, 0, 0, 0)", "transparent"].includes(getComputedStyle(behind).backgroundColor)) behind = behind.parentElement
        const back = rgb(getComputedStyle(behind ?? document.body).backgroundColor)
        const [lit, unlit] = [el.children[0], el.children[3]]
        const shown = (bar) => { const c = rgb(getComputedStyle(bar).backgroundColor); const a = Number(getComputedStyle(bar).opacity); return c.map((v, i) => v * a + back[i] * (1 - a)) }
        const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
        const [a, b] = [lum(shown(lit)), lum(shown(unlit))]
        return { ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), text: getComputedStyle(lit).backgroundColor === getComputedStyle(el).color }
      })
      try {
        const row = rowOf(page, "Lithuania · proxy")
        await row.waitFor()
        const plain = await contrast(row)
        assert.ok(plain.ratio >= 3, `${theme} table: lit and unlit ${plain.ratio.toFixed(2)}:1`)
        assert.ok(plain.text, `${theme} table: a lit bar is the text's colour`)
        await openMenu(page)
        await page.getByPlaceholder("Search").fill("Lithuania")
        const option = menuOption(page)("Lithuania · proxy")
        await option.hover()
        await until(async () => (await option.getAttribute("data-selected")) === "true", "the option is highlighted")
        const selected = await contrast(option)
        assert.ok(selected.ratio >= 3, `${theme} highlighted option: lit and unlit ${selected.ratio.toFixed(2)}:1`)
        assert.ok(selected.text, `${theme} highlighted option: a lit bar is the text's colour`)
      } finally {
        await close()
      }
    }
  })

  test("17. a cell's card gives the week's failures, the time seen working and the last failure as names and values, by pointer and by keyboard, and every server has one", async () => {
    seed()
    const { page, close } = await open("servers", { width: 1280 })
    const cardLines = async () => paired((await card(page).innerText()).split("\n").map((l) => l.trim()).filter(Boolean))
    const matches = (lines, want) => lines.length === want.length && want.every((w, i) => (w instanceof RegExp ? w.test(lines[i]) : w === lines[i]))
    try {
      await rowOf(page, "Estonia · proxy").waitFor()
      for (const label of Object.keys(CELLS)) {
        const want = shown(label)
        const cell = rowOf(page, label).getByRole("button", { name: /^Stability / })
        if (label === "Lithuania · proxy") await cell.hover()
        else await cell.focus()
        await until(async () => matches(await cardLines().catch(() => []), want), `${label}'s card`)
        assert.ok((await cardLines()).every((l) => !l.endsWith(".")), `${label}: no full stop`)
        await cell.blur()
        await page.mouse.move(0, 0)
        await until(async () => !(await card(page).isVisible().catch(() => false)), `${label}'s card closes`)
      }
      const name = rowOf(page, "Lithuania · proxy").getByRole("button", { name: "Lithuania · proxy", exact: true })
      await name.focus()
      await page.keyboard.press("Tab")
      assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Aurora", "Tab moves from the name to its source link")
      await page.keyboard.press("Tab")
      assert.match(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), heard("Lithuania · proxy"), "Tab moves from the source link to the Stability cell")
      await until(async () => (await cardLines().catch(() => []))[0] === first("Lithuania · proxy"), "keyboard focus opens the card")
    } finally {
      await close()
    }
  })

  test("17. a ping over a day old is muted, and its card says how old", async () => {
    seed()
    const health = (x) => x.server.health
    daemon.set({ catalogue: failureStates().map((x) => (x.server.id === "f-de" ? { ...x.server, health: { ...health(x), pingAt: new Date(Date.now() - 12 * 864e5).toISOString() } } : x.server)) })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const ping = rowOf(page, "Germany · proxy").getByRole("button", { name: /^40 \/ 56 ms, measured 12d ago$/ })
      const pingBox = await ping.boundingBox()
      assert.ok(pingBox.height <= 30, `aged ping stays on one line, not wrapped vertically (${pingBox.height}px)`)
      await ping.focus()
      await until(async () => (await card(page).innerText().catch(() => "")) === "12d ago", "its card")
      assert.equal(await card(page).locator("svg.lucide-history").count(), 1, "the age beside the history sign")
      assert.equal(await toneOf(ping), "muted")
      await openMenu(page)
      await page.getByPlaceholder("Search").fill("Germany")
      await menuOption(page)("Germany · proxy").locator("[data-slot=bars]").hover()
      await until(async () => (await menuCardLines(page)).at(-1) === "12d ago", "in the Exit menu the old ping's age ends the option's card")
    } finally {
      await close()
    }
  })

  /** The Stability header in the table, and over the same column in the Exit menu's Servers section, whose heading cmdk hides from
   * a screen reader, so it is found by its label. */
  const headers = (page) => ({
    table: page.locator("thead").getByRole("button", { name: "Stability", exact: true }),
    menu: page.getByRole("dialog").locator("[cmdk-group-heading]").filter({ hasText: "Single servers" }).locator('button[aria-label="Stability"]'),
  })
  const HEADER_CARD = /^High\nModerate\nLow\nLimited history\n—\n?Not checked$/
  const headerCard = (page) => page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Moderate" })

  test("17. the Stability header's card names the top, the start and the bottom by their bars, then the two marks that are no level, and nothing else, opened by the mouse and the keyboard in the table and by the mouse in the Exit menu, whose headers are no stop for Tab", async () => {
    seed()
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const { table } = headers(page)
      await table.hover()
      await until(() => headerCard(page).isVisible().catch(() => false), "the mouse opens the table header's card")
      assert.match(await headerCard(page).innerText(), HEADER_CARD)
      assert.deepEqual(await headerCard(page).locator("[data-slot=bars]").evaluateAll((els) => els.map((el) => Number(el.dataset.lit))), [4, 2, 0, 2, NaN], "the top, the start and the bottom with their bars, then little on record and none")
      await page.mouse.move(0, 0)
      await until(async () => !(await headerCard(page).isVisible().catch(() => false)), "it closes")
      await table.focus()
      await until(() => headerCard(page).isVisible().catch(() => false), "keyboard focus opens it")
      await table.blur()

      await openMenu(page)
      const { menu } = headers(page)
      await menu.hover()
      await until(() => headerCard(page).isVisible().catch(() => false), "the mouse opens the menu header's card")
      await page.mouse.move(0, 0)
      await until(async () => !(await headerCard(page).isVisible().catch(() => false)), "it closes")
      assert.equal(await menu.getAttribute("tabindex"), "-1", "a menu header's Stability is no stop: each row's card says the same")
      assert.ok(await page.getByRole("listbox").isVisible(), "the menu stays open")
    } finally {
      await close()
    }
  })

  test("17. at 360 px a tap opens the Stability header's card in the table and the Exit menu, and a second tap closes it", async () => {
    seed()
    const { page, close } = await open("servers", { width: 360, touch: true })
    try {
      const { table } = headers(page)
      await table.tap()
      await until(() => headerCard(page).isVisible().catch(() => false), "a tap opens the table header's card")
      const fit = await headerCard(page).evaluate((el) => el.firstElementChild.getBoundingClientRect())
      assert.ok(fit.width <= Math.min(320, 328) + 0.5 && fit.left >= 0 && fit.right <= 360, `the card fits: ${JSON.stringify(fit)}`)
      await table.tap()
      await until(async () => !(await headerCard(page).isVisible().catch(() => false)), "a second tap closes it")
      await openMenu(page)
      const { menu } = headers(page)
      await menu.tap()
      await until(() => headerCard(page).isVisible().catch(() => false), "a tap opens the menu header's card")
      assert.ok(await page.getByRole("listbox").isVisible(), "the menu stays open")
      assert.equal(requests("PUT", "api/slots/eu").length, 0, "the tap picks nothing")
      await menu.tap()
      await until(async () => !(await headerCard(page).isVisible().catch(() => false)), "a second tap closes it")
    } finally {
      await close()
    }
  })

  test("17. on a phone a tap opens a cell's card and a second tap or a tap elsewhere closes it, and the cell's tap area is 44 px tall, as its row is", async () => {
    seed()
    const { page, close } = await open("servers", { width: 360, touch: true })
    const opened = () => card(page).isVisible().catch(() => false)
    try {
      const cell = rowOf(page, "Lithuania · proxy").getByRole("button", { name: /^Stability / })
      await cell.waitFor()
      assert.ok((await cell.boundingBox()).height >= 28, "its bars' button is 28 px tall")
      const reach = await cell.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const x = r.left + r.width / 2
        const owns = (y) => { const hit = document.elementFromPoint(x, y); return hit !== null && (hit === el || el.contains(hit)) }
        let top = r.top + r.height / 2, bottom = top
        while (owns(top - 1)) top--
        while (owns(bottom + 1)) bottom++
        return bottom - top + 1
      })
      assert.ok(reach >= 44, `its tap area is 44 px tall under a finger: ${reach}`)
      assert.equal(await page.locator("tbody tr").first().evaluate((tr) => tr.getBoundingClientRect().height), 44, "a row as tall as the finger's tap area, no taller")
      await cell.tap()
      await until(async () => (await opened()) && paired((await card(page).innerText()).split("\n").filter(Boolean)).join("|").startsWith("Failures 1|Seen working 12h|"), "a tap opens the card")
      await cell.tap()
      await until(async () => !(await opened()), "a second tap closes it")
      await cell.tap()
      await until(opened, "a tap opens it again")
      await page.getByRole("heading", { name: "All servers" }).tap()
      await until(async () => !(await opened()), "a tap elsewhere closes it")
    } finally {
      await close()
    }
  })

  test("17. in the 358 px menu a phone gets, a name keeps the drawing's 182 px, since the picked option's check stands where its dot stands and takes no room of its own", async () => {
    const LONG = "Northwind Networks Premium Unlimited"
    daemon.set({ sources: new Map([["aurora", { ...daemon.source("aurora"), name: LONG }]]) })
    const { page, close } = await open("", { width: 390 })
    try {
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      const option = menu.locator("[data-value='source:aurora']")
      await option.waitFor()
      await until(() => menu.evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "the menu to settle")
      assert.equal(Math.round((await menu.boundingBox()).width), 358, "the menu a phone gets")
      const name = option.getByText(LONG, { exact: true })
      const kept = (await name.locator("xpath=..").boundingBox()).width
      assert.ok(kept >= 182, `the name, with its count, keeps ${kept}px`)
      const picked = menu.getByRole("option", { name: "All Aurora" })
      assert.equal(await picked.getByRole("img").count(), 0, "the picked option's check stands in its dot's place")
      const dot = await option.getByRole("img").first().boundingBox()
      const check = await picked.locator("svg.lucide-check").first().boundingBox()
      assert.ok(Math.abs(dot.x + dot.width / 2 - (check.x + check.width / 2)) < 1, "the check's centre is a dot's")
      const servers = await menu.locator("[data-slot=option-name]").all()
      assert.ok(servers.length > 0, "the menu lists servers")
      for (const words of servers) assert.ok(await words.evaluate((el) => el.scrollWidth <= el.clientWidth), `a server's name is cut by the source after it: ${await words.innerText()}`)
    } finally {
      await close()
    }
  })

  /** A card the menu opened, which isn't the menu itself. */
  const menuCard = (page) => page.locator("[data-radix-popper-content-wrapper]").filter({ hasNot: page.getByRole("listbox") })
  const menuCardLines = async (page) => paired((await menuCard(page).innerText().catch(() => "")).split("\n").map((l) => l.trim()).filter(Boolean))

  test("17. in the Exit menu on a phone a tap on an option's Ping or bars opens its card and picks nothing, a second tap closes it, and a tap elsewhere on the row picks the server", async () => {
    seed()
    const { page, close } = await open("", { width: 360, touch: true })
    try {
      await openMenu(page)
      const option = menuOption(page)("Lithuania · proxy")
      for (const cell of [option.locator("[data-slot=bars]"), option.getByText("36 / 50 ms", { exact: true })]) {
        await cell.tap()
        await until(async () => (await menuCardLines(page))[0] === first("Lithuania · proxy"), "a tap on either cell opens the option's card")
        assert.ok(await page.getByRole("listbox").isVisible(), "the menu stays open")
        assert.equal(requests("PUT", "api/slots/eu").length, 0, "the tap picks nothing")
        await cell.tap()
        await until(async () => (await menuCard(page).count()) === 0, "a second tap closes it")
      }
      await option.getByText("Lithuania · proxy · Aurora", { exact: true }).tap()
      const put = await until(() => requests("PUT", "api/slots/eu")[0], "a tap on the name picks the server")
      assert.deepEqual(JSON.parse(put.body).exit, { kind: "server", server: "f-lt" })
    } finally {
      await close()
    }
  })

  for (const engine of ENGINES) {
    test(`17. in the Exit menu on a phone, in ${engine}, a tap on an option's card closes it and does nothing else, and with the card open the first tap on another option's name picks that server and the first tap on an empty group's Open opens its page`, async () => {
      seed()
      const among = (values) => ({ not: false, values })
      const nothing = groupView("none", 1, { name: "Nothing", members: { sources: among([]), countries: among(["ZZ"]), protocols: among([]), include: "", exclude: "", box: null } })
      daemon.set({ groups: new Map([...daemon.groups().map((g) => [g.id, g]), ["none", nothing]]) })
      const { page, close } = await open("", { width: 360, touch: true, engine })
      const opensCard = async () => {
        await menuOption(page)("Lithuania · proxy").locator("[data-slot=bars]").tap()
        await until(async () => (await menuCardLines(page))[0] === first("Lithuania · proxy"), "a tap on the bars opens the option's card")
      }
      /** A point on another server option's name, clear of the open card, and that server. */
      const onAnotherName = () => page.getByRole("listbox").evaluate((list) => {
        for (const option of list.querySelectorAll("[cmdk-item]")) {
          const name = option.querySelector("[data-slot=option-name]")
          if (!name || name.textContent === "Lithuania · proxy") continue
          const r = name.getBoundingClientRect()
          const [x, y] = [r.left + 4, r.top + r.height / 2]
          if (option.contains(document.elementFromPoint(x, y))) return { x, y, server: option.getAttribute("data-value").replace(/^server:/, "") }
        }
        return null
      })
      try {
        await openMenu(page)
        await opensCard()
        const card = await menuCard(page).locator("[data-side]").first().boundingBox()
        await page.touchscreen.tap(card.x + 8, card.y + card.height / 2)
        await until(async () => (await menuCard(page).count()) === 0, "a tap on the card closes it")
        await page.waitForTimeout(300)
        assert.equal(requests("PUT", "api/slots/eu").length, 0, "the tap on the card picked nothing")
        assert.ok(await page.getByRole("listbox").isVisible(), "the menu stays open")
        await opensCard()
        await page.getByRole("dialog").locator('[data-value="group:none"]').getByRole("link", { name: "Open" }).tap()
        await page.waitForURL(/\/groups\/none$/, { timeout: 2_000 })
        assert.equal(requests("PUT", "api/slots/eu").length, 0, "Open picked nothing")
        await openMenu(page)
        await opensCard()
        const at = await onAnotherName()
        assert.ok(at, "another server's name clear of the card")
        await page.touchscreen.tap(at.x, at.y)
        const put = await until(() => requests("PUT", "api/slots/eu")[0], "the first tap on another name, the card open, to pick that server", 2_000)
        assert.deepEqual(JSON.parse(put.body).exit, { kind: "server", server: at.server })
      } finally {
        await close()
      }
    })
  }

  test("17. in the Exit menu at 1280 px the option the arrow keys highlight shows its card, and Enter still picks it", async () => {
    seed()
    const { page, close } = await open("", { width: 1280 })
    const highlighted = () => page.getByRole("dialog").locator("[cmdk-item][data-selected=true]").innerText().then((s) => s.replace(/\s+/g, " "))
    try {
      await openMenu(page)
      const search = page.getByPlaceholder("Search")
      await search.pressSequentially("proxy-2")
      assert.match(await highlighted(), /proxy-2 · Aurora/, "typing highlights an option")
      assert.equal(await menuCard(page).count(), 0, "typing opens no card")
      await search.fill("proxy")
      for (let i = 0; !(await highlighted()).includes("Lithuania · proxy"); i++) {
        assert.ok(i < 30, "the arrow keys reach Lithuania")
        await page.keyboard.press("ArrowDown")
      }
      await until(async () => (await menuCardLines(page))[0] === first("Lithuania · proxy"), "the highlighted option shows its card")
      await page.keyboard.press("ArrowDown")
      await until(async () => (await menuCardLines(page))[0] !== first("Lithuania · proxy") && (await menuCard(page).count()) === 1, "the card follows the highlight")
      await page.keyboard.press("ArrowUp")
      await until(async () => (await menuCardLines(page))[0] === first("Lithuania · proxy"), "and comes back with it")
      await page.keyboard.press("Enter")
      const put = await until(() => requests("PUT", "api/slots/eu")[0], "Enter picks the server")
      assert.deepEqual(JSON.parse(put.body).exit, { kind: "server", server: "f-lt" })
    } finally {
      await close()
    }
  })

  /** The menu's open cards: each one's first line, and whether that line is in front, not under another card. */
  const menuCards = (page) => page.evaluate(() => [...document.querySelectorAll("[data-radix-popper-content-wrapper]")]
    .filter((wrapper) => !wrapper.querySelector("[role=listbox]"))
    .map((wrapper) => {
      /* A named line is its name and its value, two cells of the card's grid. */
      const first = wrapper.querySelector(":is([role=dialog], [role=tooltip]) > span")
      const cells = first.children.length > 0 ? [...first.children] : [first]
      const box = cells[0].getBoundingClientRect()
      return { first: cells.map((c) => c.textContent).join(" "), inFront: wrapper.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)) }
    }))
  /** Long enough for a hover's delay to open a card that was going to open. */
  const HOVER_SETTLES_MS = 1000

  test("17. in the Exit menu at 360 px a key that moves the highlight from under the mouse shows only the highlighted option's card", async () => {
    seed()
    const { page, close } = await open("", { width: 360 })
    const highlighted = () => page.getByRole("dialog").locator("[cmdk-item][data-selected=true]").innerText().then((s) => s.replace(/\s+/g, " "))
    try {
      await openMenu(page)
      await page.getByPlaceholder("Search").pressSequentially("proxy")
      await menuOption(page)("Lithuania · proxy").locator("[data-slot=bars]").hover()
      await until(async () => (await menuCards(page))[0]?.first === first("Lithuania · proxy"), "the mouse opens Lithuania's card")
      await page.keyboard.press("End")
      await until(async () => (await highlighted()).includes("Austria · proxy"), "End highlights Austria")
      await page.waitForTimeout(HOVER_SETTLES_MS)
      const cards = await menuCards(page)
      assert.ok(cards.length === 1 && cards[0].first === first("Austria · proxy") && cards[0].inFront, `only the highlighted option's card is open: ${JSON.stringify(cards)}`)
      await page.keyboard.press("Enter")
      const put = await until(() => requests("PUT", "api/slots/eu")[0], "Enter picks the server")
      assert.deepEqual(JSON.parse(put.body).exit, { kind: "server", server: "f-at" })
    } finally {
      await close()
    }
  })

  test("17. in the Exit menu a mouse hover over another option's cells closes the card the arrow keys opened", async () => {
    seed()
    const { page, close } = await open("", { width: 1280 })
    const highlighted = () => page.getByRole("dialog").locator("[cmdk-item][data-selected=true]").innerText().then((s) => s.replace(/\s+/g, " "))
    try {
      await openMenu(page)
      await page.getByPlaceholder("Search").pressSequentially("proxy")
      for (let i = 0; !(await highlighted()).includes("Lithuania · proxy"); i++) {
        assert.ok(i < 30, "the arrow keys reach Lithuania")
        await page.keyboard.press("ArrowDown")
      }
      await until(async () => (await menuCards(page))[0]?.first === first("Lithuania · proxy"), "the highlighted option shows its card")
      await menuOption(page)("Latvia · proxy").locator("[data-slot=bars]").hover()
      await until(async () => (await menuCards(page))[0]?.first === first("Latvia · proxy"), "the mouse opens Latvia's card")
      await page.waitForTimeout(HOVER_SETTLES_MS)
      assert.deepEqual(await menuCards(page), [{ first: first("Latvia · proxy"), inFront: true }], "only the hovered option's card is open")
    } finally {
      await close()
    }
  })
})

describe("the reference feed", () => {
  const column = (page, n) => page.locator(`tbody tr:not(:has(> th)) td:nth-child(${n})`).allInnerTexts()
  const row = rowOf

  test("17. each config of the feed is keyed as Go keys a new one, by the least server ID among its roots no earlier config took", () => {
    const { servers, source: lw } = acme()
    assert.deepEqual(lw.feed.configs.map((c) => c.key), ["lw-node1", "lw-node10", "lw-node11", "lw-node12", "lw-node2", "lw-node3"])
    for (const s of servers) for (const seen of s.seen) assert.ok(lw.feed.configs.some((c) => c.key === seen.configKey && c.name === seen.config), `${s.id} in ${seen.config}`)
    for (const s of servers) assert.equal(lw.feed.configs.find((c) => c.key === s.home)?.name, s.name.remarks, `${s.label}'s home`)
  })

  test("17. a source's tab shows its 12 servers as 6 configs of 2 in feed order, each heading its server count, each row its tag alone, with no Outbound and no Source", async () => {
    daemon.addAcme()
    const { page, close } = await open("sources/acme")
    try {
      await row(page, "USA · proxy").waitFor()
      const shown = await page.locator("tbody").evaluateAll((bodies) => bodies.map((b) => [b.querySelector("th[scope=rowgroup]")?.innerText.trim(),
        [...b.querySelectorAll("tr:not(:has(> th))")].map((tr) => tr.cells[2].innerText.trim())]))
      assert.deepEqual(shown, ["Germany", "Netherlands", "Sweden", "Bulgaria", "USA", "Romania"].map((c) => [`${c}\n2 servers`, ["proxy", "EDGE-STANDBY"]]),
        "the configs in feed order, each row its tag alone, as its config lists them, though the first config lists some EDGE-STANDBY first and every proxy scores better")
      assert.equal(await page.getByRole("checkbox").count(), 0, "no ticks")
      const headers = (await page.locator("thead th").allInnerTexts()).map((h) => h.trim())
      assert.ok(!headers.some((h) => /^(Outbound|Source)/.test(h)), `no Outbound and no Source: ${headers}`)
    } finally {
      await close()
    }
  })

  test("17. a source's tab with no config headings lists its servers in feed order, not best first", async () => {
    const config = (key, name, place) => ({ key, name, place, servers: 1, skipped: [] })
    daemon.set({ sources: new Map([["aurora", { ...source(1), feed: { configs: [config("l-par", "Paris", 1), config("l-ams", "Amsterdam", 2), config("l-fra", "Frankfurt", 3)] } }]]) })
    const { page, close } = await open("sources/aurora")
    try {
      await row(page, "Paris").waitFor()
      assert.equal(await page.locator("th[scope=rowgroup]").count(), 0, "a flat list")
      assert.deepEqual((await column(page, 3)).map((x) => x.trim()), ["Paris", "Amsterdam", "Frankfurt"], "by config place, though Frankfurt scores best and the catalogue lists Amsterdam first")
    } finally {
      await close()
    }
  })

  test("17. a source whose configs are each home to one server lists full names, and other tables show the tag muted", async () => {
    daemon.addAcme()
    const { page, close } = await open("sources/aurora")
    try {
      await row(page, "Amsterdam").waitFor()
      assert.equal(await page.locator("th[scope=rowgroup]").count(), 0, "a flat list")
      for (const tab of ["servers", "sources/acme"]) {
        await page.goto(daemon.url + tab)
        const name = page.getByRole("button", { name: "Sweden · proxy", exact: true })
        await name.waitFor()
        const tag = await name.evaluate((el) => [...el.querySelectorAll("*")].find((x) => x.textContent.trim() === "· proxy")?.className ?? "")
        if (tab === "servers") assert.match(tag, /text-muted-foreground/, "the tag is muted after the config's remarks")
        else assert.equal(await name.innerText(), "proxy", "under its config the row is its tag alone")
      }
    } finally {
      await close()
    }
  })

  test("17. the Test column is named in its header, as the details name their Test button", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const header = page.locator("thead th").last()
      await header.waitFor()
      assert.equal((await header.innerText()).trim(), "Test")
    } finally {
      await close()
    }
  })

  test("17. from 360 to 1600 px every column but Name has one width on All servers, a group's tab and both kinds of source's tab, each header button lies in its column, and a column that hides shows from one content width up without leaving a group's Name under 128px", async () => {
    daemon.addAcme()
    const among = (values) => ({ not: false, values })
    daemon.set({ groups: new Map([["lw", groupView("lw", 1, { name: "Acme", members: { sources: among(["acme"]), countries: among([]), protocols: among([]), include: ".", exclude: "", box: null } }, [], daemon.catalogue())]]) })
    const TABS = { "servers": "Amsterdam", "groups/lw": "USA · proxy", "sources/acme": "USA · proxy", "sources/aurora": "Amsterdam" }
    const SAME = ["Status", "Country", "Source", "Protocol", "Ping", "Stability", "Used by", "Test"]
    const HIDES = ["Source", "Protocol", "Used by", "Test"]
    const WIDTHS = Array.from({ length: 125 }, (_, i) => 360 + i * 10)
    const headers = () => [...document.querySelectorAll("thead th")].filter((th) => th.offsetWidth > 0).map((th) => {
      const column = th.getBoundingClientRect()
      const astray = [...th.querySelectorAll("button")].filter((b) => b.offsetWidth > 0).flatMap((b) => {
        const box = b.getBoundingClientRect()
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest("button")
        return [
          ...(box.left < column.left - 0.5 || box.right > column.right + 0.5 ? [`${b.ariaLabel} spans ${box.left}-${box.right} in ${column.left}-${column.right}`] : []),
          ...(hit === b ? [] : [`the centre of ${b.ariaLabel} is ${hit?.ariaLabel ?? "no button"}`]),
        ]
      })
      return { label: th.textContent.trim(), width: column.width, astray }
    })
    const main = () => document.querySelector("[data-slot=main] > div:last-child").getBoundingClientRect().width
    const { page, close } = await open("servers", { width: WIDTHS[0] })
    const failures = []
    const widths = new Map(WIDTHS.map((w) => [w, new Map()]))
    /* For each tab and column that hides, the content widths where it shows and where it doesn't. */
    const seen = new Map()
    try {
      for (const [tab, name] of Object.entries(TABS)) {
        await page.setViewportSize({ width: WIDTHS[0], height: 900 })
        await page.goto(daemon.url + tab)
        await page.getByRole("button", { name, exact: true }).first().waitFor()
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 })
          const shown = await page.evaluate(headers)
          for (const { label, astray } of shown) for (const why of astray) failures.push(`${tab} at ${width} px, ${label}: ${why}`)
          const of = (label) => shown.find((h) => h.label.startsWith(label))
          const kept = ["Status", "Country", "Name", "Ping", "Stability"]
          for (const label of kept) if (!of(label)) failures.push(`${tab} at ${width} px hides ${label}`)
          for (const label of SAME) if (of(label)) widths.get(width).set(label, [...(widths.get(width).get(label) ?? []), `${tab} ${of(label).width}`])
          const content = await page.evaluate(main)
          for (const label of HIDES) seen.set(`${tab} ${label}`, [...(seen.get(`${tab} ${label}`) ?? []), [content, Boolean(of(label))]])
          if (tab.startsWith("groups/") && HIDES.some(of) && of("Name").width < 128) failures.push(`${tab} at ${width} px shows ${HIDES.filter(of)} and leaves Name ${of("Name").width}px`)
          if (width === WIDTHS.at(-1)) for (const label of HIDES) if (!of(label) && !(label === "Source" && tab.startsWith("sources/"))) failures.push(`${tab} at ${width} px hides ${label}`)
        }
      }
    } finally {
      await close()
    }
    for (const [width, columns] of widths) for (const [label, tabs] of columns) {
      if (new Set(tabs.map((t) => t.split(" ")[1])).size > 1) failures.push(`${label} at ${width} px: ${tabs.join(", ")}`)
    }
    for (const [what, at] of seen) {
      const from = Math.min(...at.filter(([, shows]) => shows).map(([content]) => content))
      const hidden = at.filter(([content, shows]) => !shows && content >= from)
      if (hidden.length) failures.push(`${what} shows from ${from}px of content but hides at ${hidden.map(([content]) => content)}`)
    }
    assert.deepEqual(failures, [])
  })

  test("17. no source lists an outbound or the feed's make-up, and a server's dialog lists no config and writes nothing of how it is named, and draws its country as the table does, with where it came from in its card", async () => {
    daemon.addAcme()
    const { servers } = acme()
    const { page, close } = await open("sources/acme")
    try {
      await row(page, "USA · proxy").waitFor()
      await refreshButton(page).focus()
      await until(async () => /^Next in \d+(m|h) Refresh every \d+(m|h|d)$/.test((await card(page).innerText().catch(() => "")).replace(/\s+/g, " ").trim()), "Refresh's card is when it runs next and how often")
      assert.doesNotMatch(await page.locator("main").innerText(), /Helper|freedom|blackhole|dials through/, "no helper or hop is listed")
      assert.equal(await page.getByRole("button", { name: /skipped/ }).count(), 0, "helpers aren't skipped entries")
      await page.keyboard.press("Escape")
      for (const [name, country] of [["Sweden · proxy", "Sweden"], ["Sweden · EDGE-STANDBY", "Sweden"], ["Bulgaria · proxy", "Bulgaria"]]) {
        await page.getByRole("button", { name, exact: true }).click()
        const dialog = page.getByRole("dialog")
        const words = await dialog.innerText()
        assert.doesNotMatch(words, /Named from|(^|\n)(Name|Config|Outbound)\s/, `${name}'s details write nothing of how it is named`)
        assert.ok(servers.find((x) => x.label === name).seen.length > 1, `${name} sits in more than one config`)
        assert.doesNotMatch(words, /Configs/, `${name}: the details list no config, since the name says its home`)
        assert.equal(await dialog.getByRole("listitem").count(), 0, `${name}: no config is listed`)
        assert.match(words, /\nTest\nCountry\n/, `${name}: Country leads the details, right under the title's line`)
        const where = dialog.getByRole("button", { name: `${country}: From the tag's flag`, exact: true })
        assert.equal(await shownWords(where), country, `${name}: its country's name beside its flag, where it came from not written`)
        assert.equal(await where.locator("img").count(), 1, `${name}: the flag`)
        await where.focus()
        await until(async () => (await card(page).innerText().catch(() => "")) === "From the tag's flag", `${name}: where it came from is in the country's card`)
        await page.keyboard.press("Escape")
        await card(page).waitFor({ state: "detached" })
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "detached" })
      }
      assert.doesNotMatch(await headingOf(page).innerText(), /kept|keeps|default/i)
    } finally {
      await close()
    }
  })

  test("17. every filter's options and chips draw a value as its column's cells do, but Country's cell is its flag alone, left of the name, where its options and chips add the name", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    /* Each value drawn under `selector`: its filter, its words and whether they're in sight, its mark, and an option's count. */
    const drawn = (selector) => page.evaluate((sel) => [...document.querySelectorAll(`${sel} [data-facet]`)].map((el) => ({
      facet: el.dataset.facet, words: el.lastElementChild.textContent, shown: el.lastElementChild.getBoundingClientRect().width > 1, mark: el.querySelector(":scope > [aria-hidden]")?.innerHTML ?? "",
      /* A searched list's value is an option; a short one's, as Status's, a box's label. */
      count: el.closest("[role=option], label")?.querySelector(":scope > .tabular-nums").textContent ?? null,
      ticked: (el.closest("[role=option]") ?? el.closest("label")?.querySelector("[role=checkbox]"))?.ariaChecked === "true",
    })), selector)
    try {
      for (const [tab, facets] of [["servers", ["status", "country", "source", "protocol"]], ["sources/acme", []]]) {
        await page.goto(daemon.url + tab)
        await row(page, "USA · proxy").waitFor()
        const flags = await page.locator("tbody tr:not(:has(> th))").evaluateAll((trs) => trs.map((tr) => {
          const [flag, ...more] = tr.querySelectorAll("img")
          const name = tr.querySelector("td button[type=button]")
          return { more: more.length, gap: name.getBoundingClientRect().left - flag.getBoundingClientRect().right, alt: flag.alt, title: flag.title }
        }))
        assert.ok(flags.every((f) => f.more === 0 && f.gap >= 0 && f.gap < 24), `${tab}: one flag a row, directly left of its name: ${JSON.stringify(flags)}`)
        assert.ok(flags.every((f) => f.alt && f.alt === f.title), `${tab}: a flag names its country on hover`)
        const nameAt = await page.locator("thead th").evaluateAll((ths) => ths.findIndex((th) => th.textContent.trim().startsWith("Name")) + 1)
        const names = await column(page, nameAt)
        assert.ok(names.length > 0 && names.every((n) => !/[\u{1F1E6}-\u{1F1FF}]/u.test(n)), `${tab}: no flag in a name, ${names}`)
        const cells = await drawn("tbody")
        const countries = cells.filter((c) => c.facet === "country")
        assert.ok(countries.length === flags.length && countries.every((c) => !c.shown && c.words), `${tab}: a Country cell shows no word, and keeps its name for a screen reader`)
        const looks = new Map()
        for (const { facet, words, mark } of cells) looks.set(`${facet} ${words}`, [...new Set([...(looks.get(`${facet} ${words}`) ?? []), mark])])
        for (const [value, marks] of looks) assert.equal(marks.length, 1, `${tab}: every cell draws ${value} alike`)
        const same = (where) => ({ facet, words, mark }) => assert.deepEqual(looks.get(`${facet} ${words}`), [mark], `${tab}: ${where} draws ${facet} ${words} as its cells do`)
        const offered = new Set()
        for (const header of await page.getByRole("button", { name: /^Filter servers by / }).all()) {
          if (!(await header.isVisible())) continue
          await header.click()
          const dialog = page.getByRole("dialog")
          const tabs = await dialog.locator('[aria-label="Filter"]').getByRole("radio").all()
          for (const filter of tabs.length ? tabs : [null]) {
            await filter?.click()
            const options = (await drawn("[role=dialog] :is([role=option], label)")).filter((o) => o.count !== "0")
            options.forEach(({ facet, words, mark }) => same("an option")({ facet, words, mark }))
            assert.ok(options.every((o) => o.shown), `${tab}: an option shows its words`)
            const pick = options.find((o) => !o.ticked)
            if (!pick) continue
            offered.add(pick.facet)
            await dialog.locator("[role=option], label").filter({ has: page.locator(`[data-facet=${pick.facet}]`) }).filter({ hasText: pick.words }).first().click()
          }
          await page.keyboard.press("Escape")
          await dialog.waitFor({ state: "detached" })
        }
        assert.deepEqual([...offered].toSorted(), facets.toSorted(), `${tab}: every filterable column offers its values`)
        const chips = await drawn('[aria-label="Filters"]')
        chips.forEach(({ facet, words, mark }) => same("a chip")({ facet, words, mark }))
        assert.ok(chips.every((c) => c.shown), `${tab}: a chip shows its words`)
        assert.deepEqual([...new Set(chips.map((c) => c.facet))].toSorted(), facets.toSorted(), `${tab}: a chip for each filter set`)
      }
    } finally {
      await close()
    }
  })

  test("17. All servers and a group's tab start their chip line with Filter at 360, 768 and 1280 px, which opens all of the tab's filters in its columns' order, and the headers keep theirs", async () => {
    daemon.addAcme()
    const among = (values) => ({ not: false, values })
    daemon.set({ groups: new Map([["lw", groupView("lw", 1, { name: "Acme", members: { sources: among(["acme"]), countries: among([]), protocols: among([]), include: "", exclude: "", box: null } }, [], daemon.catalogue())]]) })
    for (const width of [360, 768, 1280]) {
      for (const [tab, labels] of [["servers", ["Status", "Country", "Name", "Source", "Protocol"]], ["groups/lw", ["Selection", "Country", "Name", "Source", "Protocol"]]]) {
        const { page, close } = await open(tab, { width })
        try {
          await row(page, "USA · proxy").waitFor()
          const button = page.getByRole("button", { name: "Filter", exact: true })
          assert.ok(await button.isVisible(), `${tab} at ${width} px: Filter in sight`)
          const [at, line] = [await button.boundingBox(), await page.getByRole("group", { name: "Filters", exact: true }).boundingBox()]
          assert.ok(at.x >= line.x - 0.5 && at.x + at.width <= line.x + line.width + 0.5, `${tab} at ${width} px: Filter stands in the filter line`)
          if (tab === "groups/lw") {
            const firstChip = await page.locator('[aria-label="Filters"] > [aria-label$=" filter"]').first().boundingBox()
            assert.ok(at.x + at.width <= firstChip.x && Math.abs(at.y + at.height / 2 - (firstChip.y + firstChip.height / 2)) < 2, `${tab} at ${width} px: Filter starts the chip line`)
          }
          await button.click()
          const dialog = page.getByRole("dialog")
          assert.deepEqual((await dialog.locator('[aria-label="Filter"]').getByRole("radio").allInnerTexts()).map((x) => x.trim()), labels, `${tab} at ${width} px: every filter the tab has`)
          const box = await dialog.boundingBox()
          assert.ok(box.x >= 0 && box.x + box.width <= width, `${tab} at ${width} px: the popover fits the screen`)
          await page.keyboard.press("Escape")
          await dialog.waitFor({ state: "detached" })
          /* On a phone a compact header is its icon alone, and Filter, over the table, opens its filter. */
          assert.equal(await page.locator("thead").getByRole("button", { name: "Filter servers by Country", exact: true }).isVisible(), width >= 640, `${tab} at ${width} px: Country's header ${width >= 640 ? "still opens" : "leaves to Filter"} its filter`)
          assert.equal(await page.getByRole("button", { name: /^Filter servers by / }).evaluateAll((bs) => bs.filter((b) => !b.closest("thead")).length), 0, `${tab} at ${width} px: no column's filter is offered outside its header`)
        } finally {
          await close()
        }
      }
    }
  })

  test("17. at 360 and 390 px the chips wrap and every chip's × is inside the screen: a group's five saved filters, and Country beside an open search that matches nothing; each can be removed", async () => {
    daemon.addAcme()
    const among = (values) => ({ not: false, values })
    const members = { sources: among(["acme"]), countries: among(["DE", "NL"]), protocols: among(["vless"]), include: "an", exclude: "EDGE", box: null }
    daemon.set({ groups: new Map([["lw", groupView("lw", 1, { name: "Acme", members }, [], daemon.catalogue())]]) })
    const inReach = async (page, at) => {
      const line = page.getByRole("group", { name: "Filters", exact: true })
      const boxes = await line.getByRole("button", { name: /^Remove / }).evaluateAll((bs) => bs.map((b) => { const r = b.getBoundingClientRect(); return [r.left, r.right, innerWidth] }))
      assert.ok(boxes.length > 0, at)
      assert.ok(boxes.every(([left, right, screen]) => left >= 0 && right <= screen), `every × inside the screen, ${at}: ${JSON.stringify(boxes)}`)
      assert.ok(await line.evaluate((el) => el.scrollWidth <= el.clientWidth), `the line hides nothing sideways, ${at}`)
      assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), `the page doesn't scroll sideways, ${at}`)
    }
    for (const width of [360, 390]) {
      const { page, close } = await open("groups/lw", { width })
      try {
        await rowOf(page, "Germany · proxy").waitFor()
        const removes = page.getByRole("group", { name: "Filters", exact: true }).getByRole("button", { name: /^Remove / })
        assert.equal(await removes.count(), 5)
        await inReach(page, `a group's five filters at ${width} px`)
        for (let left = 5; left > 0; left--) {
          await removes.first().click()
          await until(async () => (await removes.count()) === left - 1, `${left - 1} chips left`)
        }
      } finally {
        await close()
      }
      const all = await open("servers", { width })
      try {
        await rowOf(all.page, "Amsterdam").waitFor()
        await openFilter(all.page, "Country")
        await all.page.getByRole("dialog").getByRole("option", { name: /Germany/ }).click()
        await all.page.keyboard.press("Escape")
        await all.page.getByRole("textbox", { name: "Search servers" }).fill("zzzz")
        await all.page.getByText("No match", { exact: true }).waitFor()
        await inReach(all.page, `Country beside an open search at ${width} px`)
      } finally {
        await all.close()
      }
    }
  })

  test("17. a source's tab has search and no filter, its headers plain words but Stability's card, at 360 and 1280 px", async () => {
    daemon.addAcme()
    const swiss = new Set(["lw-node9", "lw-node10"])
    daemon.set({ catalogue: daemon.catalogue().map((l) => (swiss.has(l.id) ? { ...l, country: { code: "CH", source: "rule" } } : l)) })
    for (const width of [360, 1280]) {
      const { page, close } = await open("sources/acme", { width })
      try {
        await row(page, "USA · proxy").waitFor()
        assert.equal(await page.getByRole("button", { name: /^Filter servers by / }).count(), 0, `${width} px: no header opens a filter`)
        assert.equal(await page.getByRole("button", { name: "Filter", exact: true }).count(), 0, `${width} px: no Filter button`)
        assert.equal(await page.getByRole("group", { name: "Filters", exact: true }).count(), 0, `${width} px: no chip line`)
        assert.deepEqual(await page.locator("thead button").evaluateAll((bs) => bs.map((b) => b.ariaLabel)), ["Stability"], `${width} px: every header is plain words but Failed 7 d's hover`)
        for (const header of ["Name", "Ping", "Stability"]) assert.ok(await page.locator("thead th", { hasText: header }).isVisible(), `${width} px: ${header}`)
        assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), `${width} px: no sideways scrolling`)
        await page.getByPlaceholder("Search").fill("switzerland")
        await until(async () => (await page.locator("tbody tr:not(:has(> th))").count()) === 2, `${width} px: search finds the two servers a rule puts in Switzerland, which no name or tag says`)
        assert.equal(requests("PUT", "api/sources/acme").length, 0)
      } finally {
        await close()
      }
    }
  })

  test("17. a source's tab with no row in sight keeps its header widths, at 1280 and 390 px", async () => {
    daemon.addAcme()
    const headers = (page) => page.locator("thead th").evaluateAll((ths) => ths.filter((th) => th.offsetWidth > 0).map((th) => [th.textContent.trim(), th.getBoundingClientRect().width]))
    for (const width of [1280, 390]) {
      const { page, close } = await open("sources/acme", { width })
      try {
        await row(page, "USA · proxy").waitFor()
        const before = await headers(page)
        await page.getByPlaceholder("Search").fill("no-such-name")
        await page.getByText("No match", { exact: true }).waitFor()
        assert.deepEqual(await headers(page), before, `${width} px: every header keeps its width with no row in sight`)
      } finally {
        await close()
      }
    }
  })
})
